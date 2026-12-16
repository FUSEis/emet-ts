/** Sends one turn's envelope to Emet in ordered batches and reports what happened. */
import { type DeliveryResult, GAP_KEYS, newResult } from "./delivery.js";
import type { Envelope, EnvelopeSpan } from "./envelope.js";
import { isObject, utf8Length } from "./json.js";
import { VERSION } from "./version.js";

export const DEFAULT_ENDPOINT = "https://app.emet.so";
// Set by `emet-cli login --endpoint` for an Emet on this machine
export const ENDPOINT_VARIABLE = "EMET_ENDPOINT";
export const TRACES_PATH = "/api/v1/traces/";
export const USER_AGENT = `emet-sdk-js/${VERSION}`;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const BATCH_MAX_SPANS = 200;
export const BATCH_MAX_BYTES = 4 * 1024 * 1024;
export const ATTEMPT_TIMEOUT_MS = 8000;
// Each batch must start inside Emet's 30 s idle seal, which runs from the previous batch's arrival
const BATCH_BUDGET_MS = 15_000;
const MAX_RETRY_AFTER_MS = 5000;
export const SERVER_ERROR_WAIT_MS = 500;
export const MIN_ATTEMPT_MS = 1000;

export interface Reply {
  status: number;
  /** Header names in lower case */
  headers: Record<string, string>;
  body: string;
}

export type Post = (url: string, headers: Record<string, string>, body: string, timeoutMs: number) => Promise<Reply>;
export type Get = (url: string, headers: Record<string, string>, timeoutMs: number) => Promise<Reply>;

/** Returns the endpoint's origin. Only production and this machine are allowed; anything else throws TypeError. */
export function checkEndpoint(url: string): string {
  const text = url.trim();
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new TypeError(`Emet's endpoint is an origin such as ${DEFAULT_ENDPOINT}, not ${JSON.stringify(url)}`);
  }
  // The origin exactly as written, so a path, a query, credentials or an explicit default port are all refused
  const origin = `${parsed.protocol}//${parsed.host}`;
  if (text !== origin && text !== `${origin}/`) {
    throw new TypeError(`Emet's endpoint is an origin such as ${DEFAULT_ENDPOINT}, not ${JSON.stringify(url)}`);
  }
  if (origin === DEFAULT_ENDPOINT) return origin;
  if ((parsed.protocol === "http:" || parsed.protocol === "https:") && LOCAL_HOSTS.has(parsed.hostname)) return origin;
  throw new TypeError(`Emet's endpoint must be ${DEFAULT_ENDPOINT} or a localhost address, not ${JSON.stringify(url)}`);
}

/**
 * Returns the origin turns go to and what chose it: the explicit argument, then the configured value, then
 * production. Throws TypeError when the chosen value is not production or a localhost address.
 */
export function resolveEndpoint(explicit: string | undefined, configured: string | undefined): [string, string] {
  if (explicit !== undefined) return [checkEndpoint(explicit), "the endpoint argument"];
  if (configured?.trim()) return [checkEndpoint(configured), ENDPOINT_VARIABLE];
  return [DEFAULT_ENDPOINT, "the default"];
}

export interface Batch extends Omit<Envelope, "spans" | "end"> {
  spans: EnvelopeSpan[];
  end: boolean;
}

/** Splits a turn into batches, never clipping a span. The turn span and end travel in the last batch. */
export function split(envelope: Envelope, { maxSpans = BATCH_MAX_SPANS, maxBytes = BATCH_MAX_BYTES } = {}): Batch[] {
  const { spans, end: _end, ...header } = envelope;
  // Emet seals a trace as soon as its turn span lands, so it goes last
  const ordered = [...spans.filter((s) => s.kind !== "turn"), ...spans.filter((s) => s.kind === "turn")];
  // Every batch repeats the header, so it counts against each one
  const base = utf8Length(JSON.stringify({ ...header, spans: [], end: false }));
  const groups: EnvelopeSpan[][] = [[]];
  let size = base;
  for (const span of ordered) {
    const spanBytes = utf8Length(JSON.stringify(span)) + 1;
    let current = groups.at(-1) as EnvelopeSpan[];
    if (current.length && (current.length >= maxSpans || size + spanBytes > maxBytes)) {
      current = [];
      groups.push(current);
      size = base;
    }
    current.push(span);
    size += spanBytes;
  }
  return groups.map((group, index) => ({ ...header, spans: group, end: index === groups.length - 1 }));
}

async function request(
  method: "GET" | "POST",
  url: string,
  headers: Record<string, string>,
  body: string | undefined,
  timeoutMs: number,
): Promise<Reply> {
  // checkEndpoint has limited url to https://app.emet.so or localhost. A redirect would carry the key elsewhere
  const response = await fetch(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    redirect: "manual",
    // AbortSignal.timeout() takes whole milliseconds only, and budgets come from a fractional clock
    signal: AbortSignal.timeout(Math.ceil(timeoutMs)),
  });
  const replyHeaders: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    replyHeaders[name.toLowerCase()] = value;
  });
  return { status: response.status, headers: replyHeaders, body: await response.text() };
}

export const fetchPost: Post = (url, headers, body, timeoutMs) => request("POST", url, headers, body, timeoutMs);
export const fetchGet: Get = (url, headers, timeoutMs) => request("GET", url, headers, undefined, timeoutMs);

/** Whether a failed fetch ran out of time, rather than failing to connect. */
export function isTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT";
}

interface Outcome {
  body?: Record<string, unknown>;
  reason?: string;
  code?: string;
  retried?: boolean;
}

export interface SenderOptions {
  post: Post;
  /** Milliseconds from a monotonic clock */
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  maxSpans: number;
  maxBytes: number;
}

export const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Posts batches one at a time and stops at the first one Emet did not accept. */
export class Sender {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly options: SenderOptions;

  constructor(endpoint: string, key: string, options: Partial<SenderOptions> = {}) {
    this.url = checkEndpoint(endpoint) + TRACES_PATH;
    this.headers = {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    };
    this.options = {
      post: fetchPost,
      clock: () => performance.now(),
      sleep: wait,
      maxSpans: BATCH_MAX_SPANS,
      maxBytes: BATCH_MAX_BYTES,
      ...options,
    };
  }

  async send(envelope: Envelope): Promise<DeliveryResult> {
    const batches = split(envelope, this.options);
    // GenAI tool spans are named "execute_tool <tool>"; gaps name the tool
    const names = new Map(
      envelope.spans.map((s) => [
        s.span_id,
        s.kind === "tool" && s.name.startsWith("execute_tool ") ? s.name.slice("execute_tool ".length) : s.name,
      ]),
    );
    const result = newResult("sent", "", envelope.trace_id);
    for (const [index, batch] of batches.entries()) {
      const outcome = await this.sendBatch(batch);
      if (!outcome.body) {
        Object.assign(result, { status: "stopped", reason: outcome.reason ?? "", code: outcome.code ?? "" });
        result.batches_not_sent = batches.length - index;
        break;
      }
      const body = outcome.body;
      const last = index === batches.length - 1;
      result.batches_sent++;
      result.accepted += integer(body.accepted);
      result.trace ||= text(body.trace);
      result.conversation ||= text(body.conversation);
      result.unattributed ||= body.unattributed === true;
      if (body.late === true) {
        // The first attempt at the last batch most likely sealed the trace itself
        if (last && outcome.retried) result.late_after_retry = true;
        else result.late = true;
      }
      // Emet counts every batch stored so far, so the last answer covers the turn
      if (last) result.no_evidence = body.no_evidence === true;
      const gaps = isObject(body.gaps) ? body.gaps : {};
      for (const key of GAP_KEYS) {
        const ids = gaps[key];
        for (const id of Array.isArray(ids) ? ids : []) {
          const name = names.get(String(id)) || String(id);
          if (!result.gaps[key].includes(name)) result.gaps[key].push(name);
        }
      }
    }
    return result;
  }

  private async sendBatch(batch: Batch): Promise<Outcome> {
    const { post, clock, sleep } = this.options;
    const body = JSON.stringify(batch);
    const started = clock();
    let reason = "";
    for (const attempt of [1, 2]) {
      // A retry only starts with at least MIN_ATTEMPT_MS left, checked below
      const timeout = Math.max(MIN_ATTEMPT_MS, Math.min(ATTEMPT_TIMEOUT_MS, BATCH_BUDGET_MS - (clock() - started)));
      let pause = 0;
      let reply: Reply;
      try {
        reply = await post(this.url, this.headers, body, timeout);
      } catch (error) {
        if (!isTimeout(error)) return { reason: "unreachable" };
        reason = "timeout";
        reply = { status: 0, headers: {}, body: "" };
      }
      if (reply.status === 202) return { body: parseObject(reply.body), retried: attempt === 2 };
      if (reply.status === 429) {
        reason = "rate_limited";
        pause = retryAfterMs(reply.headers);
        if (pause > MAX_RETRY_AFTER_MS) return { reason };
      } else if (reply.status >= 500) {
        reason = "server_error";
        pause = SERVER_ERROR_WAIT_MS;
      } else if (reply.status === 413) {
        return { reason: "span_too_large" };
      } else if (reply.status >= 400) {
        return { reason: "http_4xx", code: text(parseObject(reply.body).code) };
      } else if (reply.status !== 0) {
        return { reason: "unexpected_response" };
      }
      if (attempt === 2 || BATCH_BUDGET_MS - (clock() - started) - pause < MIN_ATTEMPT_MS) return { reason };
      if (pause) await sleep(pause);
    }
    /* v8 ignore next */
    return { reason };
  }
}

export function parseObject(body: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body);
    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}

function retryAfterMs(headers: Record<string, string>): number {
  const value = (headers["retry-after"] ?? "").trim();
  if (!value) return 1000;
  const seconds = retryAfterSeconds(value);
  // A wait that cannot be read is not retried
  return Number.isNaN(seconds) ? Number.POSITIVE_INFINITY : seconds * 1000;
}

// Python's float(): decimals, exponents, underscores between digits, inf and infinity, any case
const PYTHON_FLOAT = /^[+-]?((\d(_?\d)*)?\.?(\d(_?\d)*)?([eE][+-]?\d(_?\d)*)?|inf|infinity|nan)$/i;
// An HTTP date names its zone; -0000 is RFC 5322's "zone unknown"
const DATE_ZONE = /(\b(GMT|UT|UTC)|[+-](?!0000)\d{4})$/i;

/** The wait in seconds a Retry-After value names, given as seconds or as an HTTP date. NaN when it is neither. */
export function retryAfterSeconds(value: string): number {
  const trimmed = value.trim();
  if (/\d|inf|nan/i.test(trimmed) && PYTHON_FLOAT.test(trimmed)) {
    const seconds = Number(trimmed.replaceAll("_", "").replace(/inf(inity)?$/i, "Infinity"));
    return Number.isNaN(seconds) ? Number.NaN : Math.max(0, seconds);
  }
  const when = DATE_ZONE.test(trimmed) ? Date.parse(trimmed) : Number.NaN;
  return Number.isNaN(when) ? Number.NaN : Math.max(0, (when - Date.now()) / 1000);
}

export const integer = (value: unknown): number => (typeof value === "number" && Number.isInteger(value) ? value : 0);
export const text = (value: unknown): string => (typeof value === "string" ? value : "");
