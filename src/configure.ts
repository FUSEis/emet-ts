/** configure(): the span processor the app passes to its own tracer provider, and the pipeline behind it. */
import type { Context } from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { captured, type DeliveryResult, newResult } from "./delivery.js";
import { buildEnvelope, type Envelope, TurnSkipped } from "./envelope.js";
import { isObject } from "./json.js";
import { log } from "./log.js";
import { fromEnvironment, type Redaction } from "./masking.js";
import { EmetSpanProcessor } from "./processor.js";
import { SendQueue } from "./queue.js";
import { type ReportResult, Reports, reportResult } from "./report.js";
import { shared } from "./shared.js";
import { DEFAULT_ENDPOINT, ENDPOINT_VARIABLE, resolveEndpoint, Sender } from "./transport.js";
import { addListener, type CapturedTurn, removeListener, type TurnInfo } from "./turn.js";

export const KEY_VARIABLE = "EMET_APPLICATION_KEY";
const OFF_MESSAGE = `Emet is off: ${KEY_VARIABLE} is not set. Create a key for your Application in Emet and set it.`;
const NO_EVIDENCE =
  "its conversation has no tool result or retrieved document, so Emet cannot check it. If the agent calls tools, " +
  "check they emit execute_tool spans; if its context is in the prompt, send it as a retrieval span: " +
  "https://github.com/FUSEis/emet-ts#send-context-from-the-prompt-as-evidence";
export const DEFAULT_FLUSH_MS = 10_000;
// One mask() that never settles would hold up every turn behind it
export const MASK_TIMEOUT_MS = 30_000;

export interface ConfigureOptions {
  /** Names the app in Emet */
  serviceName?: string;
  /** Receives each turn's delivery result, after it is sent */
  onDelivery?: (result: DeliveryResult) => void;
  /** For testing against Emet on this machine; without it, EMET_ENDPOINT is used, then production */
  endpoint?: string;
  /** Masks your own data before it is sent, on top of the secret redaction every turn gets */
  redaction?: Redaction;
}

/** What turns go through once Emet is on. */
interface Active {
  processor: EmetSpanProcessor;
  queue: SendQueue;
  reports: Reports;
}

const state = shared("configure", () => ({
  active: undefined as Active | undefined,
  saidOff: false,
  saidBadEndpoint: false,
}));

/** The processor handed out while Emet is off: it does nothing, so the app's setup does not change shape. */
class OffProcessor implements SpanProcessor {
  onStart(_span: Span, _context: Context): void {}
  onEnd(_span: ReadableSpan): void {}
  async forceFlush(): Promise<void> {}
  async shutdown(): Promise<void> {}
}

class Pipeline {
  private lastOutcome = "";
  private readonly secrets: readonly string[];

  constructor(
    private readonly sender: Sender,
    private readonly origin: string,
    key: string,
    private readonly serviceName: string | undefined,
    private readonly onDelivery: ((result: DeliveryResult) => void) | undefined,
    private readonly settled: (turnId: number, result: DeliveryResult | null) => void,
    private readonly redaction: Redaction | undefined,
  ) {
    const maskingKey = redaction?.key?.toString("utf8");
    this.secrets = maskingKey ? [key, maskingKey] : [key];
  }

  handle = async (turn: CapturedTurn): Promise<DeliveryResult> => {
    let result: DeliveryResult | null = null;
    try {
      result = await this.send(turn);
      return result;
    } finally {
      // Also when sending threw, so report() is not left waiting for this turn
      this.settled(turn.info.id, result);
    }
  };

  private async send(turn: CapturedTurn): Promise<DeliveryResult> {
    let envelope: Envelope;
    try {
      envelope = buildEnvelope(turn, this.secrets, this.redaction, this.serviceName);
    } catch (error) {
      if (error instanceof TurnSkipped) return newResult("skipped", error.reason);
      throw error;
    }
    if (this.redaction?.mask) {
      const masked = await this.masked(envelope, this.redaction.mask);
      if (!masked) return newResult("skipped", "mask_failed");
      envelope = masked;
    }
    return this.sender.send(envelope);
  }

  /** What the customer's function returned, or null when the turn must not be sent. */
  private async masked(envelope: Envelope, mask: NonNullable<Redaction["mask"]>): Promise<Envelope | null> {
    // Read first: the function may change the envelope it is given
    const keys = Object.keys(envelope);
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_resolve, reject) => {
        const error = Object.assign(new Error("mask timed out"), { name: "TimeoutError" });
        timer = setTimeout(() => reject(error), MASK_TIMEOUT_MS);
      });
      const masked: unknown = await Promise.race([mask(envelope), late]);
      if (isObject(masked) && Array.isArray(masked.spans) && keys.every((key) => key in masked)) {
        return masked as unknown as Envelope;
      }
      log.warn("Emet's mask function did not return the envelope; the turn was not sent");
    } catch (error) {
      // Only the kind of error: its message may hold the data being masked
      const name = error instanceof Error ? error.name : typeof error;
      log.warn(`Emet's mask function failed with ${name}; the turn was not sent`);
    } finally {
      clearTimeout(timer);
    }
    return null;
  }

  deliver = (result: DeliveryResult): void => {
    const outcome = JSON.stringify([
      result.status,
      result.reason,
      result.code,
      result.unattributed,
      result.late || result.late_after_retry,
      result.gaps,
      result.no_evidence,
    ]);
    if (outcome !== this.lastOutcome) {
      this.lastOutcome = outcome;
      this.log(result);
    }
    if (!this.onDelivery) return;
    try {
      this.onDelivery(result);
    } catch (error) {
      log.error("Emet's onDelivery callback failed", error);
    }
  };

  private log(result: DeliveryResult): void {
    const { trace_id: traceId, reason } = result;
    if (result.status === "skipped") {
      log.warn(`Emet skipped a turn: ${reason}`);
    } else if (result.status === "stopped") {
      log.warn(`Emet stopped sending turn ${traceId}: ${result.code ? `${reason} (${result.code})` : reason}`);
    } else if (captured(result) && !result.no_evidence) {
      log.info(`Emet captured turn ${traceId}. It shows under AI usage: ${this.origin}/ai-usage`);
    } else {
      const problems = [
        ...(result.unattributed ? ["tenant_ref matched no Team"] : []),
        ...(result.late || result.late_after_retry ? ["it arrived after the trace closed"] : []),
        ...Object.entries(result.gaps)
          .filter(([, names]) => names.length)
          .map(([key, names]) => `${key}: ${names.join(", ")}`),
        ...(result.no_evidence ? [NO_EVIDENCE] : []),
      ];
      log.warn(`Emet received turn ${traceId}, but ${problems.join("; ")}`);
    }
  }
}

/**
 * Returns Emet's span processor, to pass to the app's tracer provider next to its other processors.
 *
 * Reads the key from EMET_APPLICATION_KEY. Without it, or with an EMET_ENDPOINT that is not production or localhost,
 * it logs once and returns a processor that does nothing. The first call that turns Emet on sets it up; later calls
 * return the same processor. An explicit endpoint that is not production or localhost throws TypeError, as a typo in
 * code should. redaction masks what leaves the process; the EMET_HIDE_* variables can add hiding to it, and one that
 * cannot be read turns Emet off rather than send what it meant to hide.
 */
export function configure(options: ConfigureOptions = {}): SpanProcessor {
  const { endpoint, serviceName, onDelivery } = options;
  // An explicit bad endpoint throws here, before anything is installed
  let [origin, source] = endpoint === undefined ? [DEFAULT_ENDPOINT, ""] : resolveEndpoint(endpoint, undefined);
  if (state.active) return state.active.processor;
  let redaction: Redaction | undefined;
  try {
    redaction = fromEnvironment(options.redaction);
  } catch (error) {
    log.error(`Emet is off: ${(error as Error).message}`);
    return new OffProcessor();
  }
  try {
    if (endpoint === undefined) {
      try {
        [origin, source] = resolveEndpoint(undefined, process.env[ENDPOINT_VARIABLE]);
      } catch {
        // The value is not logged: a URL can carry credentials
        if (!state.saidBadEndpoint) {
          state.saidBadEndpoint = true;
          log.error(
            `Emet is off: ${ENDPOINT_VARIABLE} is not https://app.emet.so or a localhost address. ` +
              "Unset it, or set it to your local Emet, such as http://localhost:8000.",
          );
        }
        return new OffProcessor();
      }
    }
    const key = (process.env[KEY_VARIABLE] ?? "").trim();
    if (!key) {
      if (!state.saidOff) {
        state.saidOff = true;
        log.warn(OFF_MESSAGE);
      }
      return new OffProcessor();
    }
    const reports = new Reports(origin, key);
    // Every turn's result is recorded once known, sent or not, so report() never waits for a turn that is gone
    const settled = (turnId: number, result: DeliveryResult | null) => reports.record(turnId, result);
    const pipeline = new Pipeline(new Sender(origin, key), origin, key, serviceName, onDelivery, settled, redaction);
    const queue = new SendQueue(pipeline.handle, pipeline.deliver);
    const processor = new EmetSpanProcessor({
      onTurn: (turn) => {
        const dropped = queue.submit(turn);
        if (dropped) settled(turn.info.id, newResult("skipped", dropped));
      },
    });
    addListener(processor);
    state.active = { processor, queue, reports };
    if (origin !== DEFAULT_ENDPOINT) {
      // A local endpoint left in a deployed app would lose every turn as unreachable
      log.warn(`Emet sends turns to ${origin}, not production (set by ${source}). Remove it to send to production.`);
    }
    return processor;
  } catch (error) {
    log.error("Emet is off: it failed to set up", error);
    return new OffProcessor();
  }
}

/**
 * Resolves true once every finished turn has been sent, or false when the timeout ran out first. Await it before a
 * serverless function's response is complete, for example in Next.js after(), or before a process exits. A turn whose
 * turn() block or spans are still open is not finished yet.
 */
export async function flush(timeoutMs: number = DEFAULT_FLUSH_MS): Promise<boolean> {
  try {
    const { active } = state;
    if (!active) return true;
    // A block that has just closed hands its turn on one macrotask later; wait that out so the turn is in the queue
    while (active.processor.closingTurns) await new Promise((resolve) => setImmediate(resolve));
    return await active.queue.flush(timeoutMs);
  } catch (error) {
    log.error("Emet failed to flush", error);
    return false;
  }
}

export interface ReportOptions {
  /** How long to wait for the report, in milliseconds. 0 never waits: it asks once. */
  timeoutMs: number;
}

/**
 * Waits up to timeoutMs for Emet's report on a turn and resolves with it, or with the reason there is none.
 *
 * turn is what the turn() callback received, asked after the callback has finished, or the trace id from a delivery
 * result. Emet says when to ask again while it is still checking. No request starts once the timeout has passed; one
 * started with under a second left gets one second. Never rejects: a network or server error is a result too. Check
 * result.flagged, and read result.document for the answer and its claims.
 */
export async function report(turn: TurnInfo | string, options: ReportOptions): Promise<ReportResult> {
  try {
    const { active } = state;
    if (!active) return reportResult("not_sent", "emet_off");
    // Called from onDelivery: waiting here would hold up every turn still to be sent
    if (active.queue.inDelivery()) return reportResult("unavailable", "sdk_thread");
    return await active.reports.read(turn, options?.timeoutMs);
  } catch (error) {
    log.error("Emet failed to read a report", error);
    return reportResult("unavailable", "sdk_error");
  }
}

/** Forgets the configured state. Tests only. */
export function resetForTests(): void {
  if (state.active) removeListener(state.active.processor);
  state.active = undefined;
  state.saidOff = false;
  state.saidBadEndpoint = false;
}
