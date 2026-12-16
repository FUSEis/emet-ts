import { afterEach, describe, expect, test } from "vitest";
import { newResult } from "../src/delivery.js";
import type { Envelope, EnvelopeSpan } from "../src/envelope.js";
import { checkEndpoint, fetchGet, fetchPost, resolveEndpoint, Sender, split } from "../src/transport.js";
import { VERSION } from "../src/version.js";
import { accepted, closedPort, FakeEmet, failure, KEY, localEmet, timeoutError } from "./support/http.js";

function envelope(spans = 3, payload = "x"): Envelope {
  const out = [{ span_id: "root", parent_span_id: "", name: "agent", kind: "turn" }] as EnvelopeSpan[];
  for (let i = 0; i < spans - 1; i++) {
    out.push({ span_id: `s${i}`, parent_span_id: "root", name: `tool${i}`, kind: "tool", payload } as never);
  }
  return {
    tenant_ref: "team_editorial",
    conversation_id: "thread-1",
    trace_id: "abc-root",
    enduser_ref: "",
    ingestion_mode: "sdk",
    semconv_version: "emet-genai-1",
    resource: { "service.name": "support-agent" },
    spans: out,
    end: true,
  };
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

describe("the endpoint", () => {
  test("production and localhost are the only endpoints", () => {
    expect(checkEndpoint("https://app.emet.so/")).toBe("https://app.emet.so");
    expect(checkEndpoint(" https://app.emet.so ")).toBe("https://app.emet.so");
    expect(checkEndpoint("http://localhost:8000")).toBe("http://localhost:8000");
    expect(checkEndpoint("http://127.0.0.1:8000/")).toBe("http://127.0.0.1:8000");
    expect(checkEndpoint("http://[::1]:8000")).toBe("http://[::1]:8000");
    for (const bad of [
      "http://app.emet.so",
      "https://app.emet.so.evil.example",
      "https://example.com",
      "https://app.emet.so/api/v1/traces/",
      "https://user:pw@app.emet.so",
      "https://app.emet.so?x=1",
      "https://app.emet.so#x",
      "https://app.emet.so:443",
      "ftp://localhost",
      "http://localhost:abc",
      "http://localhost:99999",
      "not a url",
    ]) {
      expect(() => checkEndpoint(bad), bad).toThrow(TypeError);
    }
  });

  test.each([
    [undefined, undefined, ["https://app.emet.so", "the default"]],
    [undefined, "  ", ["https://app.emet.so", "the default"]],
    [undefined, "http://localhost:8000/", ["http://localhost:8000", "EMET_ENDPOINT"]],
    ["https://app.emet.so", "http://localhost:8000", ["https://app.emet.so", "the endpoint argument"]],
  ])("resolveEndpoint(%j, %j) picks the argument, then the variable, then production", (explicit, configured, out) => {
    expect(resolveEndpoint(explicit, configured)).toEqual(out);
  });

  test("resolveEndpoint refuses what checkEndpoint refuses", () => {
    expect(() => resolveEndpoint(undefined, "https://staging.emet.so")).toThrow(TypeError);
    expect(() => resolveEndpoint("", undefined)).toThrow(TypeError);
  });
});

describe("batches", () => {
  test("a small turn is one batch", () => {
    const [batch, ...rest] = split(envelope(3));
    expect(rest).toEqual([]);
    expect(batch?.end).toBe(true);
    expect(batch?.spans.map((s) => s.span_id)).toEqual(["s0", "s1", "root"]);
  });

  test("a large turn splits in order with the turn span and end last", () => {
    const batches = split(envelope(450));
    expect(batches.map((b) => b.spans.length)).toEqual([200, 200, 50]);
    expect(batches.map((b) => b.end)).toEqual([false, false, true]);
    expect(batches.at(-1)?.spans.at(-1)?.kind).toBe("turn");
    expect(batches.every((b) => b.trace_id === "abc-root" && b.resource["service.name"] === "support-agent")).toBe(
      true,
    );
    const ids = batches.flatMap((b) => b.spans.map((s) => s.span_id));
    expect(ids).toEqual([...Array.from({ length: 449 }, (_, i) => `s${i}`), "root"]);
  });

  test("batches stay under the byte limit and a huge span travels whole", () => {
    const turn = envelope(4, "y".repeat(400));
    (turn.spans[2] as { payload: unknown }).payload = "z".repeat(5000);
    const batches = split(turn, { maxBytes: 1000 });
    expect(batches.map((b) => b.spans.map((s) => s.span_id))).toEqual([["s0"], ["s1"], ["s2", "root"]]);
    expect(batches[1]?.spans[0]?.payload).toBe("z".repeat(5000));
  });

  test("the repeated header counts against each batch", () => {
    const turn = envelope(5, "y".repeat(100));
    turn.resource = { "service.name": "z".repeat(900) };
    const { spans: _spans, ...header } = turn;
    // Exactly the header, with no spans, and two spans; the header alone is over 1000 bytes
    const limit = bytes({ ...header, spans: [], end: false }) + 2 * (bytes(turn.spans[1]) + 1);
    const batches = split(turn, { maxBytes: limit });
    // Counting only spans would have fit more than two per batch
    expect(batches.map((b) => b.spans.length)).toEqual([2, 2, 1]);
    expect(batches.every((b) => bytes(b) <= limit)).toBe(true);
  });

  test("bytes are counted in UTF-8", () => {
    const turn = envelope(3, "é".repeat(300));
    // Each span is about 650 bytes in UTF-8 but 350 characters: only one fits beside the header
    expect(split(turn, { maxBytes: 1000 }).map((b) => b.spans.length)).toEqual([1, 2]);
  });
});

describe("sending", () => {
  test("a sent turn reports what Emet took", async () => {
    const emet = new FakeEmet();
    const result = await emet.sender().send(envelope(3));
    expect(result).toEqual({
      ...newResult("sent", "", "abc-root"),
      written_at: result.written_at,
      trace: "11111111-1111-1111-1111-111111111111",
      conversation: "22222222-2222-2222-2222-222222222222",
      accepted: 3,
      batches_sent: 1,
    });
    expect(emet.headers[0]).toEqual({
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": `emet-sdk-js/${VERSION}`,
    });
    expect(emet.timeouts).toEqual([8000]);
  });

  test("gaps name the tools across batches", async () => {
    const turn = envelope(4);
    (turn.spans[1] as { name: string }).name = "execute_tool tool0";
    const gaps = { missing_tool_arguments: ["s0"], missing_tool_results: [], conflicting_final_outputs: [] };
    const later = {
      missing_tool_arguments: ["s0", "s2"],
      missing_tool_results: ["unknown"],
      conflicting_final_outputs: [],
    };
    const emet = new FakeEmet([accepted(2, { gaps }), accepted(2, { gaps: later, unattributed: true })]);
    const sender = new Sender("https://app.emet.so", KEY, {
      post: emet.post,
      clock: () => emet.now,
      sleep: emet.sleep,
      maxSpans: 2,
    });
    const result = await sender.send(turn);
    expect(result.gaps).toEqual({
      missing_tool_arguments: ["tool0", "tool2"],
      missing_tool_results: ["unknown"],
      conflicting_final_outputs: [],
    });
    expect([result.accepted, result.batches_sent, result.unattributed]).toEqual([4, 2, true]);
  });

  test("a late batch is recorded and the rest still go", async () => {
    const emet = new FakeEmet([accepted(1), accepted(1, { late: true }), accepted(1)]);
    const sender = new Sender("https://app.emet.so", KEY, {
      post: emet.post,
      clock: () => emet.now,
      sleep: emet.sleep,
      maxSpans: 1,
    });
    const result = await sender.send(envelope(3));
    expect([result.status, result.batches_sent, result.late, result.late_after_retry]).toEqual([
      "sent",
      3,
      true,
      false,
    ]);
  });

  test("a retried last batch answering late is probably captured", async () => {
    const emet = new FakeEmet([timeoutError(), accepted(3, { late: true })]);
    const result = await emet.sender().send(envelope(3));
    expect([result.status, result.late, result.late_after_retry]).toEqual(["sent", false, true]);
    // The retry fits in what is left of the 15 s budget
    expect(emet.timeouts).toEqual([8000, 7000]);
  });

  test("no_evidence is read from the last batch", async () => {
    const emet = new FakeEmet([accepted(2, { no_evidence: true }), accepted(2, { no_evidence: false })]);
    const sender = new Sender("https://app.emet.so", KEY, { post: emet.post, maxSpans: 2 });
    expect((await sender.send(envelope(4))).no_evidence).toBe(false);
    const single = new FakeEmet([accepted(2, { no_evidence: true })]);
    expect((await single.sender().send(envelope(2))).no_evidence).toBe(true);
  });

  test("no_evidence is false when Emet does not say or the turn stopped", async () => {
    expect((await new FakeEmet([accepted(2)]).sender().send(envelope(2))).no_evidence).toBe(false);
    const refused = new FakeEmet([failure(401, "invalid_key")]);
    expect((await refused.sender().send(envelope(2))).no_evidence).toBe(false);
  });

  test("the first refused batch stops the turn", async () => {
    const emet = new FakeEmet([accepted(1), failure(400, "invalid")]);
    const sender = new Sender("https://app.emet.so", KEY, {
      post: emet.post,
      clock: () => emet.now,
      sleep: emet.sleep,
      maxSpans: 1,
    });
    const result = await sender.send(envelope(3));
    expect([result.status, result.reason, result.code]).toEqual(["stopped", "http_4xx", "invalid"]);
    expect([result.batches_sent, result.batches_not_sent, result.accepted]).toEqual([1, 2, 1]);
    expect(emet.posts).toHaveLength(2);
  });

  const unreachable = () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    });
  const connectTimeout = () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("Connect Timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
    });

  test.each([
    ["403", [failure(403, "authentication_failed")], "http_4xx", "authentication_failed", 1],
    ["404", [failure(404)], "http_4xx", "", 1],
    ["413", [failure(413, "request_too_large")], "span_too_large", "", 1],
    ["302", [failure(302, "", { location: "https://elsewhere.example" })], "unexpected_response", "", 1],
    ["500, 503", [failure(500), failure(503)], "server_error", "", 2],
    ["timeouts", [timeoutError(), timeoutError()], "timeout", "", 2],
    ["connect timeouts", [connectTimeout(), timeoutError()], "timeout", "", 2],
    ["refused", [unreachable()], "unreachable", "", 1],
    ["reset", [new TypeError("terminated")], "unreachable", "", 1],
    ["long rate limit", [failure(429, "", { "retry-after": "3600" })], "rate_limited", "", 1],
    [
      "rate limit to a date",
      [failure(429, "", { "retry-after": "Wed, 21 Oct 2099 07:28:00 GMT" })],
      "rate_limited",
      "",
      1,
    ],
    ["unreadable rate limit", [failure(429, "", { "retry-after": "soon" })], "rate_limited", "", 1],
    [
      "two short rate limits",
      [failure(429, "", { "retry-after": "2" }), failure(429, "", { "retry-after": "2" })],
      "rate_limited",
      "",
      2,
    ],
  ] as const)("failures stop with a reason: %s", async (_name, steps, reason, code, posts) => {
    const emet = new FakeEmet([...steps]);
    const result = await emet.sender().send(envelope(3));
    expect([result.status, result.reason, result.code]).toEqual(["stopped", reason, code]);
    expect([emet.posts.length, result.batches_not_sent]).toEqual([posts, 1]);
  });

  test("one retry recovers a server error or a short rate limit", async () => {
    const emet = new FakeEmet([failure(502), accepted(3), failure(429, "", { "retry-after": "2" }), accepted(3)]);
    const sender = emet.sender();
    expect((await sender.send(envelope(3))).status).toBe("sent");
    expect((await sender.send(envelope(3))).status).toBe("sent");
    expect(emet.slept).toEqual([500, 2000]);
  });

  test("a rate limit with no wait named is retried after a second", async () => {
    const emet = new FakeEmet([failure(429), accepted(3)]);
    expect((await emet.sender().send(envelope(3))).status).toBe("sent");
    expect(emet.slept).toEqual([1000]);
  });

  test("no retry when the budget is spent", async () => {
    const emet = new FakeEmet([
      (fake) => {
        fake.now += 14_500;
        return failure(500);
      },
    ]);
    const result = await emet.sender().send(envelope(3));
    expect([result.reason, emet.posts.length]).toEqual(["server_error", 1]);
  });

  test("a 202 with an odd body still counts as sent", async () => {
    const emet = new FakeEmet([{ status: 202, headers: {}, body: "not json" }]);
    const result = await emet.sender().send(envelope(3));
    expect([result.status, result.batches_sent, result.accepted, result.trace]).toEqual(["sent", 1, 0, ""]);
  });

  test("a retry-after date a moment away is waited for", async () => {
    const soon = new Date(Date.now() + 3000).toUTCString();
    const emet = new FakeEmet([failure(429, "", { "retry-after": soon }), accepted(3)]);
    expect((await emet.sender().send(envelope(3))).status).toBe("sent");
    expect(emet.slept[0]).toBeGreaterThan(0);
    expect(emet.slept[0]).toBeLessThanOrEqual(3000);
  });
});

describe("over HTTP", () => {
  let server: Awaited<ReturnType<typeof localEmet>> | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  test("sends to a local Emet", async () => {
    server = await localEmet();
    server.answers.push([202, { "Content-Type": "application/json" }, accepted(3).body]);
    const result = await new Sender(server.origin, KEY).send(envelope(3));
    expect([result.status, result.accepted]).toEqual(["sent", 3]);
    const [seen] = server.seen;
    expect([seen?.method, seen?.path]).toEqual(["POST", "/api/v1/traces/"]);
    expect(seen?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(seen?.body ?? "{}").trace_id).toBe("abc-root");
  });

  test("reads an error body and never follows a redirect", async () => {
    server = await localEmet();
    server.answers.push([403, {}, JSON.stringify({ code: "permission_denied" })]);
    server.answers.push([307, { Location: `${server.origin}/elsewhere/` }, ""]);
    const url = `${server.origin}/api/v1/traces/`;
    expect(JSON.parse((await fetchPost(url, {}, "{}", 5000)).body).code).toBe("permission_denied");
    expect((await fetchPost(url, {}, "{}", 5000)).status).toBe(307);
    expect(server.seen.map((s) => s.path)).toEqual(["/api/v1/traces/", "/api/v1/traces/"]);
  });

  test("gets with headers and never follows a redirect", async () => {
    server = await localEmet();
    server.answers.push([202, { "Retry-After": "5" }, '{"status": "pending"}']);
    server.answers.push([307, { Location: `${server.origin}/elsewhere/` }, ""]);
    const url = `${server.origin}/api/v1/traces/abc/report/`;
    const first = await fetchGet(url, { Authorization: `Bearer ${KEY}` }, 5000);
    expect([first.status, first.headers["retry-after"], first.body]).toEqual([202, "5", '{"status": "pending"}']);
    expect((await fetchGet(url, {}, 5000)).status).toBe(307);
    expect(server.seen.map((s) => [s.method, s.path])).toEqual([
      ["GET", "/api/v1/traces/abc/report/"],
      ["GET", "/api/v1/traces/abc/report/"],
    ]);
    expect(server.seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  test("a fractional timeout is accepted", async () => {
    server = await localEmet();
    server.answers.push([202, {}, "{}"]);
    expect((await fetchGet(`${server.origin}/api/v1/traces/`, {}, 4999.47)).status).toBe(202);
  });

  test("an unreachable local Emet stops the turn", async () => {
    const result = await new Sender(`http://127.0.0.1:${await closedPort()}`, KEY).send(envelope(3));
    expect([result.status, result.reason]).toEqual(["stopped", "unreachable"]);
  });

  test("a request that outlives its timeout fails as a timeout", async () => {
    server = await localEmet();
    server.answers.push([0, {}, ""]);
    const failed = await fetchPost(`${server.origin}/api/v1/traces/`, {}, "{}", 200).catch((e: Error) => e);
    expect((failed as Error).name).toBe("TimeoutError");
  });
});
