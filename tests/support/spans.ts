/** Hand-built spans for tests, shaped as Python's tests build them. */
import { type Attributes, SpanKind, SpanStatusCode, TraceFlags } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { ReadableSpan, TimedEvent } from "@opentelemetry/sdk-trace-base";
import type { CapturedTurn } from "../../src/turn.js";

export const BASE_SECONDS = 1_800_000_000;
const TRACE_ID = "00000000000000000000000000000001";
const id = (n: number) => n.toString(16).padStart(16, "0");

export interface SpanOptions {
  start?: number;
  end?: number;
  /** Nanoseconds added to the end, for ties inside one microsecond */
  endNanos?: number;
  status?: SpanStatusCode;
  message?: string;
  events?: TimedEvent[];
  resource?: Attributes;
}

/** A finished span; start and end are milliseconds after BASE_SECONDS. */
export function span(
  spanId: number,
  parent: number | null,
  name: string,
  attributes: Attributes = {},
  options: SpanOptions = {},
): ReadableSpan {
  const {
    start = 0,
    end = 1,
    endNanos = 0,
    status = SpanStatusCode.UNSET,
    message,
    events = [],
    resource = {},
  } = options;
  const context = { traceId: TRACE_ID, spanId: id(spanId), traceFlags: TraceFlags.SAMPLED };
  return {
    name,
    kind: SpanKind.INTERNAL,
    spanContext: () => context,
    ...(parent ? { parentSpanContext: { traceId: TRACE_ID, spanId: id(parent), traceFlags: TraceFlags.SAMPLED } } : {}),
    startTime: [BASE_SECONDS, start * 1_000_000],
    endTime: [BASE_SECONDS, end * 1_000_000 + endNanos],
    status: message === undefined ? { code: status } : { code: status, message },
    attributes,
    links: [],
    events,
    duration: [0, 0],
    ended: true,
    resource: resourceFromAttributes(resource),
    instrumentationScope: { name: "test" },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}

export function turnOf(
  spans: ReadableSpan[],
  { tenantRef = "t", user = null as string | null, conversationId = "c" } = {},
): CapturedTurn {
  return { info: { id: 1, tenantRef, conversationId, user }, spans, droppedSpans: 0, skipped: "" };
}

export const op = (name: string, extra: Attributes = {}): Attributes => ({ "gen_ai.operation.name": name, ...extra });
