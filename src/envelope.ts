/** Builds Emet's v1 envelope from a captured turn's GenAI spans, following the OpenTelemetry GenAI conventions. */
import { createHash } from "node:crypto";
import { type Attributes, type AttributeValue, type HrTime, SpanStatusCode } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { bounded, CONVERSATION_ID_MAX, codePoints, head, identifier, SPAN_ID_MAX, TRACE_ID_MAX } from "./ids.js";
import { isObject, parseJson, pythonDumps, utf8Length } from "./json.js";
import { cleanText, mediaDescriptor, pythonRstrip, Scrubber } from "./redact.js";
import type { CapturedTurn } from "./turn.js";
import { VERSION } from "./version.js";

export const SEMCONV_VERSION = "emet-genai-1";
export const SDK_NAME = "emet-sdk-js";
const OPERATION = "gen_ai.operation.name";
// Operations whose span can stand for the whole turn
const TURN_OPERATIONS = new Set(["invoke_agent", "invoke_workflow"]);

export const OPERATION_KINDS: Readonly<Record<string, string>> = {
  invoke_workflow: "workflow",
  create_agent: "agent",
  invoke_agent: "agent",
  plan: "plan",
  chat: "model",
  generate_content: "model",
  text_completion: "model",
  fetch_response: "model",
  execute_tool: "tool",
  retrieval: "retrieval",
  search_memory: "memory",
  create_memory: "memory",
  update_memory: "memory",
  upsert_memory: "memory",
  delete_memory: "memory",
  create_memory_store: "memory",
  delete_memory_store: "memory",
  embeddings: "embedding",
  // The AI SDK's step span, which Emet's mapping files under step; emet-py has no line for it yet
  agent_step: "step",
};

// Attributes copied onto the span's attributes; everything else, such as a framework's own message dumps, is dropped
const ATTRIBUTE_PREFIXES = ["gen_ai.agent.", "gen_ai.request.", "gen_ai.output.type", "gen_ai.data_source.", "server."];
const ATTRIBUTE_TEXT_MAX = 1024;
const ATTRIBUTES_MAX_BYTES = 16384;
const MEDIA_PART_TYPES = new Set(["blob", "binary", "file", "image"]);
const MAX_TOKENS = 2_147_483_647;
// Where an error message turns into a stack trace: Python's, and a JavaScript stack's first frame
const STACK_STARTS = ["Traceback (most recent call last)", "\n    at "];

export interface EnvelopeSpan {
  span_id: string;
  parent_span_id: string;
  name: string;
  kind: string;
  operation?: string;
  status: "ok" | "error";
  started_at: string;
  ended_at: string;
  model_name?: string;
  provider?: string;
  tool_name?: string;
  tool_call_id?: string;
  response_id?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  finish_reason?: string;
  error_type?: string;
  error_message?: string;
  is_final_output?: boolean;
  attributes?: Record<string, unknown>;
  payload?: Record<string, unknown>;
}

export interface Envelope {
  tenant_ref: string;
  conversation_id: string;
  trace_id: string;
  enduser_ref: string;
  session_ref?: string;
  ingestion_mode: "sdk";
  semconv_version: string;
  resource: Record<string, string>;
  spans: EnvelopeSpan[];
  end: boolean;
}

/** The turn has nothing Emet can take; reason goes in the delivery result. */
export class TurnSkipped extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "TurnSkipped";
  }
}

/** Returns the envelope for one turn, or throws TurnSkipped when it has nothing Emet can take. */
export function buildEnvelope(captured: CapturedTurn, secrets: readonly string[] = []): Envelope {
  const { info } = captured;
  if (captured.skipped) throw new TurnSkipped(captured.skipped);
  if (!info.tenantRef || !info.conversationId) throw new TurnSkipped("missing_turn_value");
  // Sampled out, or no instrumented agent ran inside turn()
  if (captured.spans.length === 0) throw new TurnSkipped("no_spans");
  if (codePoints(info.tenantRef) > 255) throw new TurnSkipped("tenant_ref_too_long");
  // The turn's own root may be among the dropped spans, so the tree cannot be trusted
  if (captured.droppedSpans) throw new TurnSkipped("state_cap");

  const spans = [...captured.spans].sort(
    (a, b) => compareBig(nanos(a.startTime), nanos(b.startTime)) || compare(spanId(a), spanId(b)),
  );
  const candidates = spans.filter((s) => typeof s.attributes[OPERATION] === "string");
  const [first] = candidates;
  if (!first) throw new TurnSkipped("no_genai_spans");
  const candidateIds = new Set(candidates.map(spanId));
  const parents = new Map(spans.map((s) => [spanId(s), parentId(s)]));
  const candidateParent = (span: ReadableSpan): string => {
    let parent = parents.get(spanId(span)) ?? "";
    while (parent && !candidateIds.has(parent)) parent = parents.get(parent) ?? "";
    return parent;
  };

  const tops = candidates.filter((s) => !candidateParent(s));
  // A span opened before the agent, such as a retrieval, must not take the turn's place
  const root = tops.find((s) => TURN_OPERATIONS.has(String(s.attributes[OPERATION]))) ?? tops[0] ?? first;
  const startedAt = isoTime(earliest(candidates.map((s) => nanos(s.startTime))));
  const endedAt = isoTime(latest(candidates.map(endNanos)));
  const scrub = new Scrubber(secrets);
  const out: EnvelopeSpan[] = [];
  let rootId = spanId(root);
  if (!TURN_OPERATIONS.has(String(root.attributes[OPERATION]))) {
    // A bare model or tool call keeps its payload, under a turn span of its own
    rootId = `turn.${spanId(root)}`;
    out.push({
      span_id: rootId,
      parent_span_id: "",
      name: "emet.turn",
      kind: "turn",
      status: tops.some((s) => s.status.code === SpanStatusCode.ERROR) ? "error" : "ok",
      started_at: startedAt,
      ended_at: endedAt,
    });
  }
  for (const span of candidates) {
    const entry = toEntry(span, scrub);
    if (entry.span_id === rootId) {
      Object.assign(entry, { kind: "turn", started_at: startedAt, ended_at: endedAt });
      delete entry.payload;
    } else {
      entry.parent_span_id = candidateParent(span) || rootId;
    }
    out.push(entry);
  }
  markFinalOutput(out, new Map(candidates.map((s) => [spanId(s), endNanos(s)])));
  const turnEntry = out.find((entry) => entry.span_id === rootId);
  if (scrub.redactions && turnEntry) {
    turnEntry.attributes = { ...turnEntry.attributes, "emet.redactions": scrub.redactions };
  }

  const envelope: Envelope = {
    tenant_ref: info.tenantRef,
    conversation_id: identifier(info.conversationId, CONVERSATION_ID_MAX),
    trace_id: identifier(`${root.spanContext().traceId}-${rootId}`, TRACE_ID_MAX),
    enduser_ref: info.user && codePoints(info.user) <= 255 ? info.user : "",
    ingestion_mode: "sdk",
    semconv_version: SEMCONV_VERSION,
    resource: new Scrubber(secrets).value(resource(root)) as Record<string, string>,
    spans: out,
    end: true,
  };
  const session = root.attributes["session.id"];
  if (typeof session === "string" && session) {
    envelope.session_ref = new Scrubber(secrets).text(bounded(session, 255));
  }
  return envelope;
}

// Math.min and Math.max do not take bigints
const earliest = (values: bigint[]): bigint => values.reduce((a, b) => (compareBig(b, a) < 0 ? b : a));
const latest = (values: bigint[]): bigint => values.reduce((a, b) => (compareBig(b, a) > 0 ? b : a));
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compareBig = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);
const nanos = ([seconds, nanoseconds]: HrTime): bigint => BigInt(seconds) * 1_000_000_000n + BigInt(nanoseconds);
const spanId = (span: ReadableSpan): string => identifier(span.spanContext().spanId, SPAN_ID_MAX);
const parentId = (span: ReadableSpan): string => span.parentSpanContext?.spanId ?? "";
// A span with no end time ends when it started, as Python's end_time or start_time
const endNanos = (span: ReadableSpan): bigint => nanos(span.endTime) || nanos(span.startTime);

/** Python's isoformat(timespec="microseconds") of the time, with Z: nanoseconds are truncated, never rounded. */
function isoTime(value: bigint): string {
  const micros = value / 1000n;
  const seconds = micros / 1_000_000n;
  const fraction = (micros % 1_000_000n).toString().padStart(6, "0");
  return `${new Date(Number(seconds) * 1000).toISOString().slice(0, 19)}.${fraction}Z`;
}

/** Python truthiness, for the `a or b` fallbacks emet-py uses. */
const truthy = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
};
const either = (a: unknown, b: unknown): unknown => (truthy(a) ? a : b);
const text = (value: unknown, limit: number): string => (typeof value === "string" ? head(value, limit) : "");

function tokens(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return undefined;
  return Math.min(value, MAX_TOKENS);
}

function toEntry(span: ReadableSpan, scrub: Scrubber): EnvelopeSpan {
  const attrs = span.attributes;
  const operation = String(attrs[OPERATION]);
  const kind = OPERATION_KINDS[operation] ?? "unknown";
  const entry: EnvelopeSpan = {
    span_id: spanId(span),
    parent_span_id: "",
    name: head(scrub.text(span.name), 255),
    kind,
    operation: head(scrub.text(operation), 32),
    status: span.status.code === SpanStatusCode.ERROR ? "error" : "ok",
    started_at: isoTime(nanos(span.startTime)),
    ended_at: isoTime(endNanos(span)),
  };
  const columns = {
    model_name: text(either(attrs["gen_ai.response.model"], attrs["gen_ai.request.model"]), 255),
    provider: text(either(attrs["gen_ai.provider.name"], attrs["gen_ai.system"]), 100),
    tool_name: text(attrs["gen_ai.tool.name"], 255),
    tool_call_id: text(attrs["gen_ai.tool.call.id"], 255),
    response_id: text(attrs["gen_ai.response.id"], 255),
  };
  for (const [key, value] of Object.entries(columns)) {
    if (value) entry[key as keyof typeof columns] = scrub.text(value);
  }
  if (kind === "model") {
    const counts = [
      ["input_tokens", "gen_ai.usage.input_tokens"],
      ["output_tokens", "gen_ai.usage.output_tokens"],
      ["cache_read_tokens", "gen_ai.usage.cache_read.input_tokens"],
      ["cache_write_tokens", "gen_ai.usage.cache_creation.input_tokens"],
    ] as const;
    for (const [key, attribute] of counts) {
      const count = tokens(attrs[attribute]);
      if (count !== undefined) entry[key] = count;
    }
    // Python indexes a string too, so a lone string's first character is what it reads
    const reasons = attrs["gen_ai.response.finish_reasons"];
    const reason =
      typeof reasons === "string" ? Array.from(reasons)[0] : Array.isArray(reasons) ? reasons[0] : undefined;
    if (typeof reason === "string") entry.finish_reason = head(scrub.text(reason), 32);
  }
  Object.assign(entry, errorOf(span, scrub));
  const attributes = keptAttributes(attrs, scrub);
  if (Object.keys(attributes).length) entry.attributes = attributes;
  const payload = payloadOf(kind, attrs, scrub);
  if (Object.keys(payload).length) entry.payload = payload;
  return entry;
}

function errorOf(span: ReadableSpan, scrub: Scrubber): { error_type?: string; error_message?: string } {
  if (span.status.code !== SpanStatusCode.ERROR) return {};
  const event = span.events.find((e) => e.name === "exception");
  const eventAttrs: Attributes = event?.attributes ?? {};
  const errorType = text(either(eventAttrs["exception.type"], span.attributes["error.type"]), 64);
  // The stack trace is never sent: it names files and local variables
  let message = text(either(eventAttrs["exception.message"], span.status.message), 10000);
  for (const marker of STACK_STARTS) message = message.split(marker)[0] ?? "";
  message = pythonRstrip(message);
  const result: { error_type?: string; error_message?: string } = {};
  if (errorType) result.error_type = scrub.text(errorType);
  if (message) result.error_message = scrub.text(message);
  return result;
}

/** Python's sorted() order: by code point, where JavaScript's default compares UTF-16 units. */
const byCodePoint = (a: string, b: string): number => {
  const left = Array.from(a);
  const right = Array.from(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const diff = (left[i]?.codePointAt(0) ?? 0) - (right[i]?.codePointAt(0) ?? 0);
    if (diff) return diff;
  }
  return left.length - right.length;
};

function keptAttributes(attrs: Attributes, scrub: Scrubber): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const key of Object.keys(attrs).sort(byCodePoint)) {
    if (!ATTRIBUTE_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    const value: AttributeValue | undefined = attrs[key];
    if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") kept[key] = value;
    else if (Array.isArray(value)) kept[key] = [...value];
  }
  // Redact before clipping, so a clipped secret still matches its pattern
  const scrubbed = scrub.value(kept) as Record<string, unknown>;
  const clip = (value: unknown) => (typeof value === "string" ? head(value, ATTRIBUTE_TEXT_MAX) : value);
  const clipped: Record<string, unknown> = Object.fromEntries(
    Object.entries(scrubbed).map(([key, value]) => [key, Array.isArray(value) ? value.map(clip) : clip(value)]),
  );
  while (Object.keys(clipped).length && utf8Length(pythonDumps(clipped)) > ATTRIBUTES_MAX_BYTES) {
    let largest = "";
    let size = -1;
    for (const [key, value] of Object.entries(clipped)) {
      const length = codePoints(pythonDumps(value));
      if (length > size) [largest, size] = [key, length];
    }
    delete clipped[largest];
  }
  return clipped;
}

/** Returns a JSON attribute as the value it encodes, or the raw value when it is not JSON. */
function decode(value: unknown): unknown {
  if (typeof value === "string") {
    const decoded = parseJson(value);
    return decoded === undefined ? value : decoded;
  }
  return Array.isArray(value) ? [...value] : value;
}

/** An object stays an object; anything else travels as its JSON string, as Emet requires. */
function objectOrString(value: unknown): unknown {
  if (typeof value === "string") {
    const decoded = decode(value);
    return isObject(decoded) ? decoded : value;
  }
  if (isObject(value) || value === null || value === undefined) return value ?? null;
  return pythonDumps(value);
}

function payloadOf(kind: string, attrs: Attributes, scrub: Scrubber): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (kind === "tool") {
    for (const [key, attribute] of [
      ["arguments", "gen_ai.tool.call.arguments"],
      ["result", "gen_ai.tool.call.result"],
    ] as const) {
      if (attrs[attribute] !== undefined) payload[key] = objectOrString(attrs[attribute]);
    }
  } else if (kind === "model") {
    const systemTexts: string[] = [];
    for (const [key, attribute] of [
      ["input_messages", "gen_ai.input.messages"],
      ["output_messages", "gen_ai.output.messages"],
    ] as const) {
      let messages = toMessages(decode(attrs[attribute]));
      if (messages === null) continue;
      if (key === "input_messages") {
        systemTexts.push(...messages.filter((m) => m.role === "system").flatMap((m) => partTexts(m.parts)));
        messages = messages.filter((m) => m.role !== "system");
      }
      payload[key] = messages;
    }
    systemTexts.push(...partTexts(decode(attrs["gen_ai.system_instructions"])));
    if (systemTexts.length) {
      const digest = createHash("sha256")
        .update(cleanText(systemTexts.join("\n\n")), "utf8")
        .digest("hex");
      payload.system_instructions = [{ type: "prompt_hash", name: "sha256", content: digest }];
    }
    const definitions = decode(attrs["gen_ai.tool.definitions"]);
    if (Array.isArray(definitions)) payload.tool_definitions = definitions.filter(isObject);
  } else if (kind === "retrieval" || kind === "memory") {
    const prefix = kind === "retrieval" ? "gen_ai.retrieval." : "gen_ai.memory.";
    const query = attrs[`${prefix}query.text`];
    if (typeof query === "string") payload.query = query;
    const items = decode(attrs[kind === "retrieval" ? `${prefix}documents` : `${prefix}records`]);
    if (Array.isArray(items)) payload[kind === "retrieval" ? "documents" : "records"] = items;
  }
  return scrub.value(payload) as Record<string, unknown>;
}

function partTexts(parts: unknown): string[] {
  if (typeof parts === "string") return [parts];
  if (!Array.isArray(parts)) return [];
  return parts
    .filter(isObject)
    .filter((p) => (p.type === "text" || p.type === undefined || p.type === null) && typeof p.content === "string")
    .map((p) => p.content as string);
}

type Message = Record<string, unknown>;

/** Returns the messages in the shape Emet validates, or null when the attribute holds no list. */
function toMessages(raw: unknown): Message[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter(isObject).map((message) => {
    const out: Message = Object.fromEntries(
      Object.entries(message).filter(([key]) => key !== "role" && key !== "parts" && key !== "finish_reason"),
    );
    if (typeof message.role === "string") out.role = message.role;
    if (typeof message.finish_reason === "string") out.finish_reason = message.finish_reason;
    if (Array.isArray(message.parts)) out.parts = message.parts.filter(isObject).map(toPart);
    return out;
  });
}

function toPart(raw: Record<string, unknown>): Record<string, unknown> {
  const part: Record<string, unknown> = { ...raw };
  const kind = part.type;
  // Pydantic AI names the outcome result; the convention, and Emet, read response
  if (kind === "tool_call_response" && !("response" in part) && "result" in part) {
    part.response = part.result;
    delete part.result;
  }
  for (const key of ["arguments", "response"]) {
    if (key in part) part[key] = objectOrString(part[key]);
  }
  if (typeof kind === "string" && MEDIA_PART_TYPES.has(kind) && typeof part.content === "string") {
    const media = either(either(part.mime_type, part.media_type), kind);
    part.content = mediaDescriptor(String(media), part.content);
  }
  for (const key of ["type", "content", "name", "role"]) {
    const value = part[key];
    if (key in part && value !== null && value !== undefined && typeof value !== "string")
      part[key] = pythonDumps(value);
  }
  if ("id" in part && part.id !== null && part.id !== undefined) part.id = pythonStr(part.id);
  return part;
}

/** Python's str() of a decoded JSON value, for the scalars an id can be. */
function pythonStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "True" : "False";
  return pythonDumps(value);
}

/** Marks the turn's last model call as the final output when it succeeded and answered in text. */
function markFinalOutput(spans: EnvelopeSpan[], ends: Map<string, bigint>): void {
  let last: EnvelopeSpan | undefined;
  for (const span of spans) {
    if (span.kind !== "model") continue;
    if (last === undefined || (ends.get(span.span_id) ?? 0n) > (ends.get(last.span_id) ?? 0n)) last = span;
  }
  if (last?.status !== "ok" || (last.finish_reason ?? "stop") !== "stop") return;
  const messages = (last.payload?.output_messages ?? []) as Message[];
  const parts = messages.flatMap((m) => (Array.isArray(m.parts) ? (m.parts as Record<string, unknown>[]) : []));
  if (parts.some((p) => p.type === "tool_call")) return;
  if (parts.some((p) => (p.type === "text" || p.type === undefined || p.type === null) && truthy(p.content))) {
    last.is_final_output = true;
  }
}

function resource(span: ReadableSpan): Record<string, string> {
  const attrs = span.resource.attributes;
  const out: Record<string, string> = {};
  for (const key of ["service.name", "service.version", "deployment.environment.name"]) {
    const value = attrs[key];
    if (typeof value === "string" && value) out[key] = head(value, 255);
  }
  out["telemetry.sdk.name"] = SDK_NAME;
  out["telemetry.sdk.version"] = VERSION;
  return out;
}
