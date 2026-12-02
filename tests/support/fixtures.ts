/** Spans-in, envelope-out fixtures: serialized spans with numbered ids and ordered clocks, and the envelope they build. */
import { readFileSync } from "node:fs";
import { type Attributes, type HrTime, SpanKind, SpanStatusCode, TraceFlags } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";

export const FIXTURES = new URL("../fixtures/", import.meta.url);
export const FIXED_TRACE_ID = "0af7651916cd43dd8448eb211c80319c";

export interface FixtureTurn {
  tenantRef: string;
  conversationId: string;
  user: string | null;
}

interface SpanRecord {
  name: string;
  span_id: number;
  parent_span_id: number | null;
  start_time: string;
  end_time: string;
  status: { code: "UNSET" | "OK" | "ERROR"; description: string | null };
  attributes: Attributes;
  events: { name: string; attributes: Attributes }[];
  resource: Attributes;
}

export const fixturePath = (name: string) => new URL(name, FIXTURES);

/** Nanoseconds since the epoch, as a decimal string, to OpenTelemetry's [seconds, nanoseconds]. */
export function hrTime(nanoseconds: string | bigint): HrTime {
  const value = BigInt(nanoseconds);
  return [Number(value / 1_000_000_000n), Number(value % 1_000_000_000n)];
}

const spanId = (n: number) => n.toString(16).padStart(16, "0");
const STATUS = { UNSET: SpanStatusCode.UNSET, OK: SpanStatusCode.OK, ERROR: SpanStatusCode.ERROR };

/** Reads a *.spans.json fixture. Its times are nanosecond integers past 2^53, so they are read as strings. */
export function loadFixture(name: string): { turn: FixtureTurn; spans: ReadableSpan[] } {
  const text = readFileSync(fixturePath(`${name}.spans.json`), "utf8").replace(
    /("(?:start|end)_time":\s*)(\d+)/g,
    '$1"$2"',
  );
  const data = JSON.parse(text) as {
    turn: { tenant_ref: string; conversation_id: string; user?: string };
    spans: SpanRecord[];
  };
  const turn = {
    tenantRef: data.turn.tenant_ref,
    conversationId: data.turn.conversation_id,
    user: data.turn.user ?? null,
  };
  return { turn, spans: data.spans.map(toSpan) };
}

function toSpan(record: SpanRecord): ReadableSpan {
  const context = { traceId: FIXED_TRACE_ID, spanId: spanId(record.span_id), traceFlags: TraceFlags.SAMPLED };
  const startTime = hrTime(record.start_time);
  const endTime = hrTime(record.end_time);
  const status = record.status.description
    ? { code: STATUS[record.status.code], message: record.status.description }
    : { code: STATUS[record.status.code] };
  return {
    name: record.name,
    kind: SpanKind.INTERNAL,
    spanContext: () => context,
    ...(record.parent_span_id
      ? {
          parentSpanContext: {
            traceId: FIXED_TRACE_ID,
            spanId: spanId(record.parent_span_id),
            traceFlags: TraceFlags.SAMPLED,
          },
        }
      : {}),
    startTime,
    endTime,
    status,
    attributes: record.attributes,
    links: [],
    events: record.events.map((event) => ({ name: event.name, attributes: event.attributes, time: startTime })),
    duration: [0, 0],
    ended: true,
    resource: resourceFromAttributes(record.resource),
    instrumentationScope: { name: "fixture" },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}

/** Reads a fixture file as JSON, such as the envelope a spans fixture must build. */
export function readFixture(name: string, suffix: string): unknown {
  return JSON.parse(readFileSync(fixturePath(`${name}.${suffix}.json`), "utf8"));
}
