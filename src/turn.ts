/** The turn() block: who and what a turn belongs to, carried in the SDK's own AsyncLocalStorage. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { log } from "./log.js";
import { shared } from "./shared.js";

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

/** An id from the app's own database: a string, an integer, or a bigint. */
export type Id = string | number | bigint;

export interface TurnValues {
  /** The External ID of the Team in Emet the turn belongs to */
  tenantRef: Id;
  /** The app's own id of the thread, such as thread.id from its database */
  conversationId: Id;
  /** Who asked, usually their email */
  user?: Id | null | undefined;
}

export interface TurnListener {
  turnOpened(info: TurnInfo): void;
  turnClosed(info: TurnInfo): void;
}

const state = shared("turn", () => ({
  // The SDK's own store, not OpenTelemetry context or baggage: it works without a context manager and never leaves
  // the process
  storage: new AsyncLocalStorage<TurnInfo>(),
  lastId: 0,
  // Ids of the turn() blocks still open. The store cannot tell: work started inside a block keeps it after it closes
  open: new Set<number>(),
  // The processor registers here, so it knows when a block closes even if no span is still open
  listeners: [] as TurnListener[],
}));

export const currentTurn = (): TurnInfo | undefined => state.storage.getStore();
export const isOpen = (info: TurnInfo): boolean => state.open.has(info.id);
export const addListener = (listener: TurnListener): void => {
  state.listeners.push(listener);
};
export const removeListener = (listener: TurnListener): void => {
  const index = state.listeners.indexOf(listener);
  if (index >= 0) state.listeners.splice(index, 1);
};

/** Only the types Id names; any other value, such as a whole model object, counts as missing so the turn is skipped. */
function text(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "bigint") return value.toString();
  // BigInt() writes every digit, where String() would switch to an exponent past 1e21
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value).toString();
  return "";
}

function notify(event: "turnOpened" | "turnClosed", info: TurnInfo): void {
  // A copy, so a listener that adds or removes one does not change this round
  for (const listener of [...state.listeners]) {
    try {
      listener[event](info);
    } catch (error) {
      log.error("Emet failed to track a turn", error);
    }
  }
}

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  typeof (value as { then?: unknown }).then === "function";

/**
 * Runs fn as one turn of your agent and returns what it returns. Only spans started inside it are sent to Emet.
 *
 * Take every value from your server's own auth and storage, never from the request body. An empty or missing
 * tenantRef or conversationId never throws: fn runs as usual and the turn is reported as skipped. An error fn throws
 * passes through unchanged. fn receives the turn, which report() takes once fn has finished.
 */
export function turn<T>(values: TurnValues, fn: (sent: TurnInfo) => T): T {
  let info: TurnInfo;
  try {
    const user = text(values?.user);
    info = Object.freeze({
      id: ++state.lastId,
      tenantRef: text(values?.tenantRef),
      conversationId: text(values?.conversationId),
      user: user || null,
    });
  } catch (error) {
    log.error("Emet failed to read a turn's values", error);
    info = Object.freeze({ id: ++state.lastId, tenantRef: "", conversationId: "", user: null });
  }
  notify("turnOpened", info);
  state.open.add(info.id);
  const close = () => {
    state.open.delete(info.id);
    notify("turnClosed", info);
  };
  let result: T;
  try {
    result = state.storage.run(info, fn, info);
  } catch (error) {
    close();
    throw error;
  }
  if (!isThenable(result)) {
    close();
    return result;
  }
  return Promise.resolve(result).finally(close) as T;
}
