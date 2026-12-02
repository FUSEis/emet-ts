/** The span processor: collects the spans of each turn() block and hands the finished turn on. */
import type { Context } from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { log } from "./log.js";
import { type CapturedTurn, currentTurn, type TurnInfo, type TurnListener } from "./turn.js";

export const MAX_LIVE_TURNS = 1000;
export const MAX_SPANS_PER_TURN = 2000;
// A turn with a span that never ends is given up after this long
export const TURN_TTL_MS = 600_000;

export interface ProcessorOptions {
  onTurn: (turn: CapturedTurn) => void;
  maxLiveTurns: number;
  maxSpansPerTurn: number;
  /** Milliseconds from a monotonic clock */
  clock: () => number;
}

interface Live {
  info: TurnInfo;
  openedAt: number;
  spans: ReadableSpan[];
  openSpans: Set<string>;
  blockClosed: boolean;
  droppedSpans: number;
}

const keyOf = (span: ReadableSpan | Span): string => {
  const { traceId, spanId } = span.spanContext();
  return `${traceId}:${spanId}`;
};

/**
 * Collects turn spans without touching them, so other processors see exactly what they saw before.
 *
 * A turn is finished once its turn() block has closed and every span started inside it has ended. Spans started
 * outside any turn() block are ignored.
 */
export class EmetSpanProcessor implements SpanProcessor, TurnListener {
  private readonly options: ProcessorOptions;
  private live = new Map<number, Live>();
  private spanTurns = new Map<string, number>();
  private closing = 0;

  constructor(options: Partial<ProcessorOptions> & Pick<ProcessorOptions, "onTurn">) {
    this.options = {
      maxLiveTurns: MAX_LIVE_TURNS,
      maxSpansPerTurn: MAX_SPANS_PER_TURN,
      clock: () => performance.now(),
      ...options,
    };
  }

  turnOpened(info: TurnInfo): void {
    const now = this.options.clock();
    const givenUp = this.evictStale(now);
    if (this.live.size >= this.options.maxLiveTurns) {
      log.warn(`Emet skipped a turn: ${this.options.maxLiveTurns} turns are already in progress`);
      givenUp.push({ info, spans: [], droppedSpans: 0, skipped: "state_cap" });
    } else {
      this.live.set(info.id, {
        info,
        openedAt: now,
        spans: [],
        openSpans: new Set(),
        blockClosed: false,
        droppedSpans: 0,
      });
    }
    for (const captured of givenUp) this.emit(captured);
  }

  turnClosed(info: TurnInfo): void {
    const live = this.live.get(info.id);
    if (!live) return;
    // A framework may start its first span a few microtasks after the call that starts it: streamText() returns at
    // once. So the close is acted on one macrotask later, and spans started in the turn until then still join it
    this.closing++;
    setImmediate(() => {
      this.closing--;
      // Given up, or dropped at shutdown, in the meantime
      if (this.live.get(info.id) !== live) return;
      live.blockClosed = true;
      this.emit(this.popIfDone(live));
    });
  }

  /** Whether a closed block waits on its grace macrotask; flush() waits that out before it waits for the queue. */
  get closingTurns(): number {
    return this.closing;
  }

  onStart(span: Span, _parentContext: Context): void {
    try {
      const info = currentTurn();
      const live = info && this.live.get(info.id);
      if (!info || !live) return;
      const key = keyOf(span);
      live.openSpans.add(key);
      this.spanTurns.set(key, info.id);
    } catch (error) {
      log.error("Emet failed to track a span", error);
    }
  }

  onEnd(span: ReadableSpan): void {
    try {
      const key = keyOf(span);
      const turnId = this.spanTurns.get(key);
      if (turnId === undefined) return;
      this.spanTurns.delete(key);
      const live = this.live.get(turnId);
      if (!live) return;
      live.openSpans.delete(key);
      if (live.spans.length < this.options.maxSpansPerTurn) live.spans.push(span);
      else live.droppedSpans++;
      this.emit(this.popIfDone(live));
    } catch (error) {
      log.error("Emet failed to collect a span", error);
    }
  }

  async shutdown(): Promise<void> {
    const dropped = this.live.size;
    this.live.clear();
    this.spanTurns.clear();
    if (dropped) log.warn(`Emet dropped ${dropped} turns still in progress at shutdown`);
  }

  /** Turns are handed on as they finish; one still in progress cannot be handed on yet, so there is nothing to wait for. */
  async forceFlush(): Promise<void> {}

  private popIfDone(live: Live): CapturedTurn | undefined {
    if (!live.blockClosed || live.openSpans.size) return undefined;
    this.live.delete(live.info.id);
    if (live.droppedSpans) {
      log.warn(`Emet dropped ${live.droppedSpans} spans from a turn over ${this.options.maxSpansPerTurn} spans`);
    }
    return { info: live.info, spans: live.spans, droppedSpans: live.droppedSpans, skipped: "" };
  }

  private evictStale(now: number): CapturedTurn[] {
    const stale = [...this.live.values()].filter((live) => now - live.openedAt > TURN_TTL_MS);
    for (const live of stale) {
      this.live.delete(live.info.id);
      for (const key of live.openSpans) this.spanTurns.delete(key);
      log.warn(`Emet gave up on a turn still open after ${TURN_TTL_MS / 1000} seconds`);
    }
    return stale.map((live) => ({ info: live.info, spans: [], droppedSpans: 0, skipped: "span_never_ended" }));
  }

  private emit(captured: CapturedTurn | undefined): void {
    if (!captured) return;
    try {
      this.options.onTurn(captured);
    } catch (error) {
      log.error("Emet failed to hand on a turn", error);
    }
  }
}
