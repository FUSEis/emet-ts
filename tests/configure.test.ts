import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { configure, flush, report, resetForTests } from "../src/configure.js";
import { captured, type DeliveryResult } from "../src/delivery.js";
import { turn } from "../src/turn.js";
import { KEY, type Posted, stubEmet } from "./support/emet.js";

type Spy = { mock: { calls: unknown[][] } };
let info: Spy;
let warn: Spy;
let error: Spy;
let providers: BasicTracerProvider[] = [];

beforeEach(() => {
  vi.stubEnv("EMET_APPLICATION_KEY", KEY);
  vi.stubEnv("EMET_ENDPOINT", undefined);
  info = vi.spyOn(console, "info").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  error = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  resetForTests();
  await Promise.all(providers.map((p) => p.shutdown()));
  providers = [];
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const logged = () =>
  [info, warn, error].flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(" "))).join("\n");

/** An app's own provider with Emet's processor in it. */
function tracerWith(options: Parameters<typeof configure>[0] = {}) {
  const provider = new BasicTracerProvider({ spanProcessors: [configure(options)] });
  providers.push(provider);
  return provider.getTracer("test");
}

function chatTurn(tracer: ReturnType<typeof tracerWith>, content = "hi") {
  const attributes = {
    "gen_ai.operation.name": "chat",
    "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content }] }]),
  };
  return turn({ tenantRef: "team", conversationId: "thread-1", user: "ada@acme.example" }, async () => {
    tracer.startSpan("chat", { attributes }).end();
  });
}

test("a configured app sends its turns and reports them", async () => {
  const posts = stubEmet();
  const results: DeliveryResult[] = [];
  const tracer = tracerWith({ serviceName: "support-agent", onDelivery: (r) => results.push(r) });
  await chatTurn(tracer, `my key is ${KEY}`);
  await chatTurn(tracer);
  expect(await flush(5000)).toBe(true);
  const [first] = posts;
  expect(first?.url).toBe("https://app.emet.so/api/v1/traces/");
  expect(first?.headers.Authorization).toBe(`Bearer ${KEY}`);
  const batch = first?.batch as unknown as { resource: Record<string, unknown> } & Record<string, unknown>;
  expect([batch.tenant_ref, batch.enduser_ref, batch.resource["service.name"]]).toEqual([
    "team",
    "ada@acme.example",
    "support-agent",
  ]);
  // The key is a secret like any other, wherever the app put it
  expect(JSON.stringify(batch)).not.toContain(KEY);
  expect(results.map((r) => [r.status, r.trace, r.accepted])).toEqual([
    ["sent", "t-uuid", 2],
    ["sent", "t-uuid", 2],
  ]);
  // One line for the first turn, none for a repeat of the same outcome
  expect(logged().match(/Emet captured turn/g)).toHaveLength(1);
  expect(logged()).not.toContain(KEY);
});

test("calling it again returns the same processor", () => {
  expect(configure()).toBe(configure({ serviceName: "other" }));
});

test("without a key Emet is off and says so once", async () => {
  vi.stubEnv("EMET_APPLICATION_KEY", " ");
  const posts = stubEmet();
  const tracer = tracerWith();
  configure();
  await chatTurn(tracer);
  expect(logged().match(/Emet is off: EMET_APPLICATION_KEY is not set/g)).toHaveLength(1);
  expect(posts).toEqual([]);
  expect(await flush(1000)).toBe(true);
});

test("a skipped turn is reported, not sent", async () => {
  const posts = stubEmet();
  const results: DeliveryResult[] = [];
  tracerWith({ onDelivery: (r) => results.push(r) });
  await turn({ tenantRef: "team", conversationId: "thread-1" }, async () => {});
  expect(await flush(5000)).toBe(true);
  expect(results.map((r) => [r.status, r.reason])).toEqual([["skipped", "no_spans"]]);
  expect(posts).toEqual([]);
  expect(logged()).toContain("Emet skipped a turn: no_spans");
});

test("a turn missing its values is skipped and the app's result still returns", async () => {
  stubEmet();
  const results: DeliveryResult[] = [];
  const tracer = tracerWith({ onDelivery: (r) => results.push(r) });
  const answer = await turn({ tenantRef: "", conversationId: "thread-1" }, async () => {
    tracer.startSpan("chat").end();
    return "ok";
  });
  expect(answer).toBe("ok");
  await flush(5000);
  expect(results.map((r) => [r.status, r.reason])).toEqual([["skipped", "missing_turn_value"]]);
});

test("a failing onDelivery is caught", async () => {
  stubEmet();
  const tracer = tracerWith({
    onDelivery: () => {
      throw new Error("boom");
    },
  });
  await chatTurn(tracer);
  expect(await flush(5000)).toBe(true);
  expect(logged()).toContain("onDelivery callback failed");
});

test("problems are logged when the outcome changes", async () => {
  const accepted = (body: unknown) => () => ({ status: 202, body });
  stubEmet([
    accepted({ accepted: 2, unattributed: true, late: true, gaps: { missing_tool_results: ["x"] } }),
    accepted({ accepted: 2, unattributed: true, late: true, gaps: { missing_tool_results: ["y"] } }),
    () => ({ status: 403, body: { code: "permission_denied" } }),
  ]);
  const tracer = tracerWith();
  await chatTurn(tracer);
  await chatTurn(tracer);
  await chatTurn(tracer);
  expect(await flush(5000)).toBe(true);
  expect(logged()).toContain("tenant_ref matched no Team; it arrived after the trace closed; missing_tool_results: x");
  expect(logged()).toContain("missing_tool_results: y");
  expect(logged()).toContain("stopped sending turn");
  expect(logged()).toContain("http_4xx (permission_denied)");
});

test("a conversation without evidence is logged with both fixes", async () => {
  const answer = () => ({ status: 202, body: { accepted: 2, gaps: {}, no_evidence: true } });
  stubEmet([answer, answer]);
  const results: DeliveryResult[] = [];
  const tracer = tracerWith({ onDelivery: (r) => results.push(r) });
  await chatTurn(tracer);
  await chatTurn(tracer);
  expect(await flush(5000)).toBe(true);
  expect(results.map((r) => [r.no_evidence, captured(r)])).toEqual([
    [true, true],
    [true, true],
  ]);
  // Logged when the outcome changes, like any other problem
  expect(logged().match(/cannot check it/g)).toHaveLength(1);
  expect(logged()).toContain("execute_tool");
  expect(logged()).toContain("retrieval span");
  expect(logged()).not.toContain("Emet captured turn");
});

test("a failure while building a turn is reported as sdk_error and the queue goes on", async () => {
  stubEmet();
  const results: DeliveryResult[] = [];
  const tracer = tracerWith({ onDelivery: (r) => results.push(r) });
  // An attribute whose getter throws breaks the envelope builder, not the app
  await turn({ tenantRef: "team", conversationId: "thread-1" }, async () => {
    const span = tracer.startSpan("chat", { attributes: { "gen_ai.operation.name": "chat" } });
    Object.defineProperty((span as unknown as { attributes: object }).attributes, "gen_ai.operation.name", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    span.end();
  });
  await chatTurn(tracer);
  expect(await flush(5000)).toBe(true);
  expect(results.map((r) => [r.status, r.reason])).toEqual([
    ["stopped", "sdk_error"],
    ["sent", ""],
  ]);
});

test("an endpoint other than production or localhost is refused", () => {
  expect(() => configure({ endpoint: "https://example.com" })).toThrow(/localhost/);
});

test("an explicit bad endpoint throws even after setup", () => {
  configure();
  expect(() => configure({ endpoint: "https://example.com" })).toThrow(TypeError);
});

test("EMET_ENDPOINT points the app at a local Emet", async () => {
  const posts = stubEmet();
  vi.stubEnv("EMET_ENDPOINT", "http://localhost:8000");
  await chatTurn(tracerWith());
  expect(await flush(5000)).toBe(true);
  expect(posts.map((p) => p.url)).toEqual(["http://localhost:8000/api/v1/traces/"]);
});

test("an explicit endpoint wins over EMET_ENDPOINT", async () => {
  const posts = stubEmet();
  vi.stubEnv("EMET_ENDPOINT", "http://localhost:8000");
  await chatTurn(tracerWith({ endpoint: "https://app.emet.so" }));
  expect(await flush(5000)).toBe(true);
  expect(posts[0]?.url).toBe("https://app.emet.so/api/v1/traces/");
});

test("a disallowed EMET_ENDPOINT turns Emet off", async () => {
  const posts = stubEmet();
  vi.stubEnv("EMET_ENDPOINT", "https://user:token@example.com");
  const tracer = tracerWith();
  configure();
  await chatTurn(tracer);
  expect(posts).toEqual([]);
  expect(
    logged().match(/Emet is off: EMET_ENDPOINT is not https:\/\/app.emet.so or a localhost address/g),
  ).toHaveLength(1);
  // The value is never logged: a URL can carry credentials
  expect(logged()).not.toMatch(/token|example\.com/);
  expect(logged()).not.toContain(KEY);
});

test("a bad EMET_ENDPOINT after setup leaves Emet on", () => {
  const processor = configure();
  vi.stubEnv("EMET_ENDPOINT", "https://example.com");
  expect(configure()).toBe(processor);
  expect(logged()).not.toContain("Emet is off");
});

test("a non-production endpoint is said at startup", () => {
  vi.stubEnv("EMET_ENDPOINT", "http://localhost:8000");
  configure();
  expect(logged()).toContain("Emet sends turns to http://localhost:8000, not production (set by EMET_ENDPOINT)");
});

test("an explicit local endpoint is said at startup", () => {
  configure({ endpoint: "http://localhost:8000" });
  expect(logged()).toContain("not production (set by the endpoint argument). Remove it to send to production.");
});

test("production needs no startup line", () => {
  configure();
  expect(logged()).not.toContain("not production");
});

test.each(["", "  "])("a blank EMET_ENDPOINT (%j) means production", async (blank) => {
  const posts = stubEmet();
  vi.stubEnv("EMET_ENDPOINT", blank);
  await chatTurn(tracerWith());
  expect(await flush(5000)).toBe(true);
  expect(posts[0]?.url).toBe("https://app.emet.so/api/v1/traces/");
  expect(logged()).not.toContain("not production");
});

test("an unreachable Emet stops the turn without reaching the app", async () => {
  vi.stubGlobal("fetch", async () => {
    throw new TypeError("fetch failed");
  });
  const results: DeliveryResult[] = [];
  const answer = await chatTurn(tracerWith({ onDelivery: (r) => results.push(r) }));
  expect(answer).toBeUndefined();
  await flush(5000);
  expect(results.map((r) => [r.status, r.reason])).toEqual([["stopped", "unreachable"]]);
});

test("flush with Emet off resolves true", async () => {
  expect(await flush()).toBe(true);
});

describe("report()", () => {
  const TRACE = "11111111-1111-1111-1111-111111111111";
  const FLAGGED_REPORT = { version: 1, report: { status: "flagged" }, claims: [] };
  const chat = (tracer: ReturnType<typeof tracerWith>) =>
    turn({ tenantRef: "team", conversationId: "thread-1" }, async (sent) => {
      tracer.startSpan("chat", { attributes: { "gen_ai.operation.name": "chat" } }).end();
      return sent;
    });

  test("reads back the turn the callback sent", async () => {
    const reads: Posted[] = [];
    const posts = stubEmet([], { trace: TRACE, reads, readAnswers: [{ status: 200, body: FLAGGED_REPORT }] });
    const sent = await chat(tracerWith());
    expect(await flush(5000)).toBe(true);
    const result = await report(sent, { timeoutMs: 5000 });
    expect(result).toEqual({ status: "ready", reason: "", trace: TRACE, document: FLAGGED_REPORT, flagged: true });
    const [read, ...more] = reads;
    expect(more).toEqual([]);
    expect(read?.url).toBe(`https://app.emet.so/api/v1/traces/${TRACE}/report/`);
    expect(read?.headers.Authorization).toBe(`Bearer ${KEY}`);
    // The trace id came from the send, with no second lookup
    expect(posts).toHaveLength(1);
  });

  test("takes the trace id of a delivery result", async () => {
    const results: DeliveryResult[] = [];
    stubEmet([], { trace: TRACE, readAnswers: [{ status: 404, body: { code: "not_assessed" } }] });
    await chat(tracerWith({ onDelivery: (r) => results.push(r) }));
    expect(await flush(5000)).toBe(true);
    const result = await report(results[0]?.trace ?? "", { timeoutMs: 0 });
    expect([result.status, result.trace, result.flagged]).toEqual(["not_assessed", TRACE, false]);
  });

  test("on a skipped turn says it was not sent", async () => {
    const reads: Posted[] = [];
    stubEmet([], { reads });
    tracerWith();
    const sent = await turn({ tenantRef: "team", conversationId: "thread-1" }, async (handle) => handle);
    expect(await flush(5000)).toBe(true);
    const result = await report(sent, { timeoutMs: 5000 });
    expect([result.status, result.reason, reads]).toEqual(["not_sent", "no_spans", []]);
  });

  test("on a turn the SDK failed to send does not wait", async () => {
    stubEmet();
    const tracer = tracerWith();
    const sent = await turn({ tenantRef: "team", conversationId: "thread-1" }, async (handle) => {
      const span = tracer.startSpan("chat");
      Object.defineProperty((span as unknown as { attributes: object }).attributes, "gen_ai.operation.name", {
        enumerable: true,
        get() {
          throw new Error("boom");
        },
      });
      span.end();
      return handle;
    });
    expect(await flush(5000)).toBe(true);
    // The failed turn is on record, so report() answers without waiting out its budget
    const result = await report(sent, { timeoutMs: 0 });
    expect([result.status, result.reason]).toEqual(["not_sent", "sdk_error"]);
  });

  test("on a turn dropped at a full queue does not wait", async () => {
    // The first send never answers, so every later turn waits in the queue until it is full
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reads: Posted[] = [];
    stubEmet([], { reads });
    const accept = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      await held;
      return accept(url, init);
    });
    const tracer = tracerWith();
    const one = () =>
      turn({ tenantRef: "team", conversationId: "thread-1" }, async (handle) => {
        tracer.startSpan("chat", { attributes: { "gen_ai.operation.name": "chat" } }).end();
        return handle;
      });
    // The processor hands each closed turn on one macrotask later, as a server between requests
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    await one();
    // Let the queue take the first turn, so the next thousand fill it
    await settle();
    await settle();
    for (let i = 0; i < 1000; i++) {
      await one();
      await settle();
    }
    const dropped = await one();
    await settle();
    const result = await report(dropped, { timeoutMs: 0 });
    expect([result.status, result.reason, reads]).toEqual(["not_sent", "queue_full", []]);
    expect(logged()).toContain("Emet dropped a turn: 1000 turns are already waiting to be sent");
    release();
    expect(await flush(10_000)).toBe(true);
  });

  test("without a key says Emet is off", async () => {
    vi.stubEnv("EMET_APPLICATION_KEY", "");
    const reads: Posted[] = [];
    stubEmet([], { reads });
    tracerWith();
    const sent = await turn({ tenantRef: "team", conversationId: "thread-1" }, async (handle) => handle);
    const off = { status: "not_sent", reason: "emet_off", trace: "", document: null, flagged: false };
    expect(await report(sent, { timeoutMs: 5000 })).toEqual(off);
    expect(await report(TRACE, { timeoutMs: 5000 })).toEqual(off);
    expect(reads).toEqual([]);
  });

  test("never rejects into the app", async () => {
    stubEmet([], { readAnswers: [new Error("boom")] });
    configure();
    const broken = { status: "unavailable", reason: "sdk_error", trace: "", document: null, flagged: false };
    expect(await report(TRACE, { timeoutMs: 5000 })).toEqual(broken);
    expect(await report(TRACE, { timeoutMs: "soon" as never })).toEqual(broken);
    expect(await report(TRACE, undefined as never)).toEqual(broken);
    expect(logged().match(/Emet failed to read a report/g)).toHaveLength(3);
    expect(logged()).not.toContain(KEY);
  });

  test("refuses to wait inside onDelivery", async () => {
    const reads: Posted[] = [];
    stubEmet([], { trace: TRACE, reads });
    const seen: Promise<unknown>[] = [];
    await chat(tracerWith({ onDelivery: (result) => seen.push(report(result.trace, { timeoutMs: 30_000 })) }));
    expect(await flush(5000)).toBe(true);
    expect(await Promise.all(seen)).toEqual([
      { status: "unavailable", reason: "sdk_thread", trace: "", document: null, flagged: false },
    ]);
    expect(reads).toEqual([]);
  });
});
