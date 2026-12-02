/** Reads a turn's report back from Emet: the document once the check has finished, or a plain reason. */
import type { DeliveryResult } from "./delivery.js";
import { isObject } from "./json.js";
import { log } from "./log.js";
import {
  ATTEMPT_TIMEOUT_MS,
  checkEndpoint,
  fetchGet,
  type Get,
  isTimeout,
  MIN_ATTEMPT_MS,
  parseObject,
  type Reply,
  retryAfterSeconds,
  SERVER_ERROR_WAIT_MS,
  text,
  USER_AGENT,
  wait,
} from "./transport.js";
import { isOpen, type TurnInfo } from "./turn.js";

// Used when a 202 names no wait it can be read as
const DEFAULT_RETRY_AFTER_MS = 5000;
// A zero wait would ask in a tight loop
const MIN_RETRY_AFTER_MS = 1000;
// How often a turn still being sent is looked for
const SENDING_POLL_MS = 50;
export const MAX_REMEMBERED_TURNS = 1000;
const MISSES = new Set(["not_assessed", "failed", "not_found"]);
// Logged, since they need someone's attention
const PROBLEMS = new Set(["refused", "rate_limited", "unavailable"]);

export type ReportStatus =
  | "ready"
  | "not_ready"
  | "not_assessed"
  | "failed"
  | "not_found"
  | "refused"
  | "rate_limited"
  | "not_sent"
  | "unavailable";

/** What asking Emet for a turn's report gave. Only a ready result has a document. */
export interface ReportResult {
  status: ReportStatus;
  /** Says more where there is more to say */
  reason: string;
  /** Emet's id of the trace, to ask again later */
  trace: string;
  /** The report as Emet returned it, not re-modelled, so fields Emet adds later are kept */
  document: Record<string, unknown> | null;
  /** Whether Emet disputed a claim in the answer. False for every result without a document. */
  flagged: boolean;
}

export function reportResult(
  status: ReportStatus,
  reason = "",
  trace = "",
  document: Record<string, unknown> | null = null,
): ReportResult {
  const report = document?.report;
  const flagged = isObject(report) && report.status === "flagged";
  return { status, reason, trace, document, flagged };
}

/** A trace id in its one form, read as Python's uuid.UUID() reads it; undefined when it is not one. */
export function canonicalUuid(value: string): string | undefined {
  let hex = value
    .trim()
    .replace(/^urn:/i, "")
    .replace(/^uuid:/i, "");
  hex = hex.replace(/^\{+|\}+$/g, "").replaceAll("-", "");
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return undefined;
  hex = hex.toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const isTurnInfo = (value: unknown): value is TurnInfo =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as TurnInfo).id === "number" &&
  typeof (value as TurnInfo).tenantRef === "string";

export interface ReportsOptions {
  get: Get;
  /** Milliseconds from a monotonic clock */
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  maxRemembered: number;
}

/** Asks Emet for reports, and remembers the trace each sent turn landed on. */
export class Reports {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly options: ReportsOptions;
  // Insertion order is age: the oldest is dropped first
  readonly sent = new Map<number, [trace: string, reason: string]>();
  private lastProblem = "";

  constructor(endpoint: string, key: string, options: Partial<ReportsOptions> = {}) {
    this.url = `${checkEndpoint(endpoint)}/api/v1/traces/`;
    this.headers = { Authorization: `Bearer ${key}`, Accept: "application/json", "User-Agent": USER_AGENT };
    this.options = {
      get: fetchGet,
      clock: () => performance.now(),
      sleep: wait,
      maxRemembered: MAX_REMEMBERED_TURNS,
      ...options,
    };
  }

  /** Remembers what sending a turn gave: Emet's trace id, or why there is none. null means sending failed. */
  record(turnId: number, delivery: DeliveryResult | null): void {
    const trace = delivery ? String(delivery.trace) : "";
    const reason = trace ? "" : (delivery ? String(delivery.reason) : "sdk_error") || "no_trace";
    this.sent.delete(turnId);
    this.sent.set(turnId, [trace, reason]);
    for (const oldest of this.sent.keys()) {
      if (this.sent.size <= this.options.maxRemembered) break;
      this.sent.delete(oldest);
    }
  }

  async read(turn: unknown, timeoutMs: number): Promise<ReportResult> {
    if (typeof timeoutMs !== "number") throw new TypeError("report()'s timeoutMs is a number of milliseconds");
    const { clock, sleep } = this.options;
    // A negative or NaN budget is no budget: it asks once
    const once = !(timeoutMs > 0);
    const deadline = clock() + (once ? 0 : timeoutMs);
    let found = this.trace(turn);
    while (found === undefined) {
      const left = deadline - clock();
      if (left <= 0) return this.noted(reportResult("not_ready", "still_sending"));
      await sleep(Math.min(SENDING_POLL_MS, left));
      found = this.trace(turn);
    }
    if (typeof found !== "string") return this.noted(found);
    // The budget went on waiting for the send. Without a budget, it still asks once
    if (!once && clock() >= deadline) return this.noted(reportResult("not_ready", "", found));
    for (;;) {
      const answer = await this.ask(found, deadline);
      if (typeof answer !== "number") return this.noted(answer);
      // The next request needs MIN_ATTEMPT_MS left after the wait, so it never runs past the deadline
      if (clock() + answer + MIN_ATTEMPT_MS > deadline) return this.noted(reportResult("not_ready", "", found));
      await sleep(answer);
    }
  }

  /** The trace to ask about, a result when there is none, or undefined while the turn is still being sent. */
  private trace(turn: unknown): ReportResult | string | undefined {
    let trace: string;
    if (isTurnInfo(turn)) {
      const sent = this.sent.get(turn.id);
      if (!sent) {
        // The turn is only sent once its block has closed
        return isOpen(turn) ? reportResult("not_sent", "turn_still_open") : undefined;
      }
      const [sentTrace, reason] = sent;
      if (!sentTrace) return reportResult("not_sent", reason);
      trace = sentTrace;
    } else {
      trace = typeof turn === "string" ? turn.trim() : "";
      if (!trace) return reportResult("not_sent", "no_trace");
    }
    // The id goes into the URL path, so only a real UUID gets there
    return canonicalUuid(trace) ?? reportResult("not_found");
  }

  /** Asks once, with one retry on a timeout or a server error. Returns the result, or the milliseconds to wait. */
  private async ask(trace: string, deadline: number): Promise<ReportResult | number> {
    const { get, clock, sleep } = this.options;
    const url = `${this.url}${trace}/report/`;
    let reason = "";
    for (const attempt of [1, 2]) {
      // Only a call's first request can have under MIN_ATTEMPT_MS left; it gets that much, to ask at all
      const timeout = Math.max(MIN_ATTEMPT_MS, Math.min(ATTEMPT_TIMEOUT_MS, deadline - clock()));
      let pause = 0;
      let reply: Reply | undefined;
      try {
        reply = await get(url, this.headers, timeout);
      } catch (error) {
        if (isTimeout(error)) reason = "timeout";
        // fetch rejects with TypeError when the connection fails or closes mid-response
        else if (error instanceof TypeError) return reportResult("unavailable", "unreachable", trace);
        else throw error;
      }
      if (reply) {
        if (reply.status < 500) return answer(reply, trace);
        reason = "server_error";
        pause = SERVER_ERROR_WAIT_MS;
      }
      if (attempt === 2 || deadline - clock() - pause < MIN_ATTEMPT_MS) break;
      if (pause) await sleep(pause);
    }
    return reportResult("unavailable", reason, trace);
  }

  private noted(result: ReportResult): ReportResult {
    const problem = PROBLEMS.has(result.status) ? `${result.status}:${result.reason}` : "";
    if (problem && problem !== this.lastProblem) {
      const detail = result.reason ? `${result.status} (${result.reason})` : result.status;
      log.warn(`Emet could not return a report: ${detail}`);
    }
    // A problem that comes back after a good read is said again
    this.lastProblem = problem;
    return result;
  }
}

/** Maps one reply below 500 to a result, or to the milliseconds a 202 asks to wait. */
function answer(reply: Reply, trace: string): ReportResult | number {
  const body = parseObject(reply.body);
  const code = text(body.code);
  if (reply.status === 200) {
    const report = body.report;
    const status = isObject(report) ? report.status : undefined;
    // A 200 that is no report, such as a proxy's own page, must not read as a clear turn
    if (typeof status !== "string" || !status) return reportResult("unavailable", "unexpected_response", trace);
    return reportResult("ready", "", trace, body);
  }
  if (reply.status === 202) {
    const seconds = retryAfterSeconds(reply.headers["retry-after"] ?? "");
    // Not a wait so short the loop spins
    return Number.isNaN(seconds) ? DEFAULT_RETRY_AFTER_MS : Math.max(MIN_RETRY_AFTER_MS, seconds * 1000);
  }
  if (reply.status === 404) {
    // A 404 without one of Emet's codes, such as an Emet too old to have the endpoint, reads not_found
    return MISSES.has(code) ? reportResult(code as ReportStatus, "", trace) : reportResult("not_found", code, trace);
  }
  if (reply.status === 401 || reply.status === 403) return reportResult("refused", code, trace);
  if (reply.status === 429) return reportResult("rate_limited", "", trace);
  return reportResult("unavailable", "unexpected_response", trace);
}
