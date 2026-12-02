/** The turn() block: who and what a turn belongs to. */
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";

/** The values a turn() block was given, plus an id unique within the process. */
export interface TurnInfo {
  readonly id: number;
  readonly tenantRef: string;
  readonly conversationId: string;
  readonly user: string | null;
}

/**
 * A finished turn: the turn() values and every span that started inside the block.
 * skipped names why a turn was given up before it finished; it then reaches the delivery result and nothing else.
 */
export interface CapturedTurn {
  readonly info: TurnInfo;
  readonly spans: readonly ReadableSpan[];
  readonly droppedSpans: number;
  readonly skipped: string;
}
