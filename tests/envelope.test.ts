import { writeFileSync } from "node:fs";
import { SpanStatusCode } from "@opentelemetry/api";
import { describe, expect, test } from "vitest";
import { buildEnvelope, type Envelope, type EnvelopeSpan, TurnSkipped } from "../src/envelope.js";
import { identifier } from "../src/ids.js";
import { VERSION } from "../src/version.js";
import { fixturePath, loadFixture, readFixture } from "./support/fixtures.js";
import { op, span, turnOf } from "./support/spans.js";

// The name and version emet-py recorded the fixtures with, so a release leaves their bytes, and Emet's copies, unchanged
const PYTHON_SDK = { name: "emet-sdk", version: "0.1.0.dev0" };

const fromFixture = (name: string): Envelope => {
  const { turn, spans } = loadFixture(name);
  return buildEnvelope({ info: { id: 1, ...turn }, spans, droppedSpans: 0, skipped: "" });
};
const toolTurn = () => fromFixture("pydantic_ai_tool_turn");
const byName = (envelope: Envelope): Record<string, EnvelopeSpan> =>
  Object.fromEntries(envelope.spans.map((s) => [s.name, s]));
const output = (text: string) => JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: text }] }]);
const skipReason = (build: () => unknown): string => {
  try {
    build();
  } catch (error) {
    if (error instanceof TurnSkipped) return error.reason;
    throw error;
  }
  return "";
};

describe("the Python fixtures", () => {
  test.each(["pydantic_ai_tool_turn", "pydantic_ai_failed_tool"])("%s builds its envelope", (name) => {
    const envelope = fromFixture(name);
    expect(envelope.resource["telemetry.sdk.name"]).toBe("emet-sdk-js");
    expect(envelope.resource["telemetry.sdk.version"]).toBe(VERSION);
    envelope.resource["telemetry.sdk.name"] = PYTHON_SDK.name;
    envelope.resource["telemetry.sdk.version"] = PYTHON_SDK.version;
    expect(JSON.parse(JSON.stringify(envelope))).toEqual(readFixture(name, "envelope"));
  });
});

// This SDK's own fixtures, recorded by scripts/record-fixtures.ts. `npm run fixtures:update` rewrites the envelopes
const AI_SDK_FIXTURES = ["ai_sdk_tool_turn", "ai_sdk_failed_tool", "ai_sdk_streamed_turn"];

describe("the AI SDK fixtures", () => {
  test.each(AI_SDK_FIXTURES)("%s builds its envelope", (name) => {
    // The version changes with every release; the fixture pins the shape, not the release
    const envelope = fromFixture(name);
    expect(envelope.resource["telemetry.sdk.version"]).toBe(VERSION);
    envelope.resource["telemetry.sdk.version"] = "0.0.0";
    const built = JSON.parse(JSON.stringify(envelope));
    if (process.env.UPDATE_FIXTURES) {
      writeFileSync(fixturePath(`${name}.envelope.json`), `${JSON.stringify(built, null, 2)}\n`);
    }
    expect(built).toEqual(readFixture(name, "envelope"));
  });

  test.each(AI_SDK_FIXTURES)("%s puts no span on unknown", (name) => {
    expect(fromFixture(name).spans.filter((s) => s.kind === "unknown")).toEqual([]);
  });

  test("the tool turn's secret and image never reach the envelope", () => {
    const text = JSON.stringify(fromFixture("ai_sdk_tool_turn"));
    expect(text).not.toContain("sk-ant-");
    expect(text).not.toContain("iVBORw0K");
    expect(text).toContain("We spent $48,210.55 on paid search.");
  });

  test("the failed tool keeps its error, cut at the JavaScript stack", () => {
    const tool = fromFixture("ai_sdk_failed_tool").spans.find((s) => s.kind === "tool");
    expect(tool?.status).toBe("error");
    expect(JSON.stringify(tool)).toContain("ConnectionError: the spend database did not answer");
    expect(JSON.stringify(tool)).not.toContain("tools/spend.ts");
  });

  test("the streamed turn is a turn, a step and a model call", () => {
    expect(fromFixture("ai_sdk_streamed_turn").spans.map((s) => s.kind)).toEqual(["turn", "step", "model"]);
  });
});

test("the header comes from turn and the resource", () => {
  const envelope = toolTurn();
  expect(envelope.tenant_ref).toBe("team_editorial");
  // Not the UUID Pydantic AI put on the spans
  expect(envelope.conversation_id).toBe("thread-1");
  expect(envelope.enduser_ref).toBe("ada@acme.example");
  expect([envelope.ingestion_mode, envelope.semconv_version, envelope.end]).toEqual(["sdk", "emet-genai-1", true]);
  expect(envelope.resource["service.name"]).toBe("support-agent");
});

test("the agent span is the turn and holds no payload", () => {
  const [root, ...rest] = toolTurn().spans;
  expect([root?.kind, root?.operation, root?.parent_span_id]).toEqual(["turn", "invoke_agent", ""]);
  expect(root).not.toHaveProperty("payload");
  expect(rest.every((s) => s.parent_span_id === root?.span_id)).toBe(true);
});

test("tool payloads", () => {
  const spans = byName(toolTurn());
  expect(spans["execute_tool get_spend"]?.payload).toEqual({
    arguments: { channel: "a" },
    result: { spend: 48210.55, currency: "USD", channel: "a" },
  });
  // A non-object result travels as its JSON string, and so does a null result
  expect(spans["execute_tool get_daily"]?.payload?.result).toBe("[6800,7100,6950]");
  expect(spans["execute_tool mark_reviewed"]?.payload?.result).toBe("null");
});

test("secrets are redacted and counted", () => {
  const envelope = toolTurn();
  const text = JSON.stringify(envelope);
  expect(text).not.toContain("hunter2");
  expect(text).not.toContain("sk-ant-");
  expect(envelope.spans[0]?.attributes?.["emet.redactions"]).toBeGreaterThanOrEqual(2);
});

test("the system prompt travels as a hash", () => {
  const envelope = toolTurn();
  const model = envelope.spans.find((s) => s.kind === "model");
  const text = JSON.stringify(envelope);
  expect(text).not.toContain("You answer spend questions.");
  expect(text).not.toContain("Be brief.");
  const parts = model?.payload?.system_instructions as { type: string; name: string; content: string }[];
  expect(parts).toHaveLength(1);
  expect([parts[0]?.type, parts[0]?.name, parts[0]?.content.length]).toEqual(["prompt_hash", "sha256", 64]);
  const input = model?.payload?.input_messages as { role: string }[];
  expect(input.every((m) => m.role !== "system")).toBe(true);
});

test("an image becomes a descriptor", () => {
  const model = toolTurn().spans.find((s) => s.kind === "model");
  const input = model?.payload?.input_messages as { parts: { type: string; content: string }[] }[];
  const blob = input.flatMap((m) => m.parts).find((p) => p.type === "blob");
  expect(blob?.content.startsWith("[image/png not sent: 48 bytes, sha256 ")).toBe(true);
});

test("tool responses inside messages are named response", () => {
  const models = toolTurn().spans.filter((s) => s.kind === "model");
  const input = models.at(-1)?.payload?.input_messages as { parts: Record<string, unknown>[] }[];
  const responses = input.flatMap((m) => m.parts).filter((p) => p.type === "tool_call_response");
  expect(responses.every((p) => !("result" in p))).toBe(true);
  // Pydantic AI leaves the outcome out when a tool returned None
  expect(responses.map((p) => "response" in p)).toEqual([true, true, false, true]);
});

test("the last model call is the final output", () => {
  const models = toolTurn().spans.filter((s) => s.kind === "model");
  expect(models.map((m) => m.is_final_output ?? false)).toEqual([false, true]);
});

test("framework attributes are dropped", () => {
  const text = JSON.stringify(toolTurn());
  for (const dropped of [
    "pydantic_ai.all_messages",
    "logfire.",
    "model_request_parameters",
    "gen_ai.conversation.id",
  ]) {
    expect(text).not.toContain(dropped);
  }
});

test("a failed tool keeps its arguments and loses its stack trace", () => {
  const envelope = fromFixture("pydantic_ai_failed_tool");
  const tool = byName(envelope)["execute_tool broken"];
  expect(tool?.status).toBe("error");
  expect(tool?.payload).toHaveProperty("arguments");
  expect(tool?.payload).not.toHaveProperty("result");
  expect(tool?.error_type).toBe("ConnectionError");
  expect(tool?.error_message).not.toContain("hunter2");
  expect(JSON.stringify(envelope)).not.toContain("Traceback");
  // A Team External ID with spaces is sent as is; a conversation id Emet would refuse is hashed
  expect(envelope.tenant_ref).toBe("Team Editorial");
  expect(envelope.conversation_id).toBe(identifier("thread #42/ü", 255));
  expect(envelope.enduser_ref).toBe("");
});

test("spans without a GenAI marker are dropped and skipped over", () => {
  const envelope = buildEnvelope(
    turnOf([
      span(1, null, "POST /chat", {}, { start: 0, end: 10 }),
      span(2, 1, "invoke_agent", op("invoke_agent"), { start: 1, end: 9 }),
      span(3, 2, "db query", {}, { start: 2, end: 3 }),
      span(4, 3, "chat", op("chat"), { start: 2, end: 3 }),
    ]),
  );
  expect(envelope.spans.map((s) => [s.name, s.parent_span_id])).toEqual([
    ["invoke_agent", ""],
    ["chat", "0000000000000002"],
  ]);
});

test("several agent runs fold into one turn", () => {
  const [first, second] = buildEnvelope(
    turnOf([
      span(1, null, "invoke_agent first", op("invoke_agent"), { start: 0, end: 5 }),
      span(2, null, "invoke_agent second", op("invoke_agent"), { start: 6, end: 9 }),
    ]),
  ).spans;
  expect([first?.kind, second?.kind, second?.parent_span_id]).toEqual(["turn", "agent", first?.span_id]);
  // The turn spans the earliest start and the latest end
  expect((first?.started_at ?? "") < (second?.started_at ?? "")).toBe(true);
  expect(first?.ended_at).toBe(second?.ended_at);
});

test("a retrieval opened before the agent leaves the agent as the turn", () => {
  const documents = JSON.stringify([{ id: "policy", content: `Refunds within 30 days. sk-ant-${"ab12".repeat(6)}` }]);
  const envelope = buildEnvelope(
    turnOf([
      span(1, null, "retrieval", op("retrieval", { "gen_ai.retrieval.documents": documents }), { start: 0, end: 1 }),
      span(2, null, "invoke_agent", op("invoke_agent", { "session.id": "s-1" }), { start: 2, end: 9 }),
      span(3, 2, "chat", op("chat"), { start: 3, end: 8 }),
    ]),
  );
  const { invoke_agent: agent, retrieval } = byName(envelope);
  expect(envelope.session_ref).toBe("s-1");
  expect(envelope.trace_id.endsWith(`-${agent?.span_id}`)).toBe(true);
  expect([agent?.kind, retrieval?.kind, retrieval?.parent_span_id]).toEqual(["turn", "retrieval", agent?.span_id]);
  expect(retrieval?.payload?.documents).toMatchObject([{ id: "policy" }]);
  expect(agent?.attributes?.["emet.redactions"]).toBe(1);
  expect(retrieval?.attributes ?? {}).not.toHaveProperty("emet.redactions");
});

describe("turns Emet cannot take are skipped with a reason", () => {
  test("a turn with no GenAI span", () => {
    expect(skipReason(() => buildEnvelope(turnOf([span(1, null, "POST /chat")])))).toBe("no_genai_spans");
  });
  test("an overlong tenant_ref", () => {
    const turn = turnOf([span(1, null, "chat", op("chat"))], { tenantRef: "x".repeat(256) });
    expect(skipReason(() => buildEnvelope(turn))).toBe("tenant_ref_too_long");
  });
  test("a turn without a tenant", () => {
    const turn = turnOf([span(1, null, "chat", op("chat"))], { tenantRef: "" });
    expect(skipReason(() => buildEnvelope(turn))).toBe("missing_turn_value");
  });
  test("a turn without a conversation", () => {
    const turn = turnOf([span(1, null, "chat", op("chat"))], { conversationId: "" });
    expect(skipReason(() => buildEnvelope(turn))).toBe("missing_turn_value");
  });
  test("a turn with no spans", () => {
    expect(skipReason(() => buildEnvelope(turnOf([])))).toBe("no_spans");
  });
  test("a turn the processor gave up keeps its reason", () => {
    const turn = { ...turnOf([span(1, null, "chat", op("chat"))]), spans: [], skipped: "span_never_ended" };
    expect(skipReason(() => buildEnvelope(turn))).toBe("span_never_ended");
  });
  test("a turn over the span cap", () => {
    const turn = { ...turnOf([span(1, null, "chat", op("chat"))]), droppedSpans: 1 };
    expect(skipReason(() => buildEnvelope(turn))).toBe("state_cap");
  });
});

test("a bare model call keeps its payload under a turn of its own", () => {
  const envelope = buildEnvelope(
    turnOf([span(1, null, "chat", op("chat", { "gen_ai.output.messages": output("Hi") }))]),
  );
  const [turn, model] = envelope.spans;
  expect([turn?.span_id, turn?.kind, turn?.name]).toEqual(["turn.0000000000000001", "turn", "emet.turn"]);
  expect([model?.parent_span_id, model?.kind, model?.is_final_output]).toEqual([turn?.span_id, "model", true]);
  expect(model?.payload?.output_messages).toBeTruthy();
});

test("a synthetic turn takes the error status of a failed top-level call", () => {
  const envelope = buildEnvelope(
    turnOf([span(1, null, "chat", op("chat"), { status: SpanStatusCode.ERROR, message: "boom" })]),
  );
  expect(envelope.spans[0]?.status).toBe("error");
});

test("the turn lasts until its last call ends", () => {
  const envelope = buildEnvelope(
    turnOf([
      span(1, null, "agent", op("invoke_agent"), { start: 0, end: 5 }),
      span(2, 1, "chat", op("chat"), { start: 1, end: 8 }),
    ]),
  );
  expect(envelope.spans[0]?.ended_at).toBe(envelope.spans[1]?.ended_at);
});

test("a failed model call is not the final output", () => {
  const envelope = buildEnvelope(
    turnOf([
      span(1, null, "agent", op("invoke_agent")),
      span(2, 1, "chat", op("chat", { "gen_ai.output.messages": output("Partial") }), { status: SpanStatusCode.ERROR }),
    ]),
  );
  expect(envelope.spans[1]).not.toHaveProperty("is_final_output");
});

test("a model call that asked for a tool is not the final output", () => {
  const calls = JSON.stringify([
    {
      role: "assistant",
      parts: [
        { type: "text", content: "Let me check" },
        { type: "tool_call", name: "t" },
      ],
    },
  ]);
  const envelope = buildEnvelope(
    turnOf([
      span(1, null, "agent", op("invoke_agent")),
      span(2, 1, "chat", op("chat", { "gen_ai.output.messages": calls })),
    ]),
  );
  expect(envelope.spans[1]).not.toHaveProperty("is_final_output");
});

test("the final output uses exact end times", () => {
  const attributes = op("chat", { "gen_ai.output.messages": output("Hi") });
  const envelope = buildEnvelope(
    turnOf([
      span(1, null, "agent", op("invoke_agent")),
      span(2, 1, "chat a", attributes, { start: 1, end: 2 }),
      // Same microsecond, a few nanoseconds apart
      span(3, 1, "chat b", attributes, { start: 1, end: 2, endNanos: 5 }),
    ]),
  );
  expect(envelope.spans.slice(1).map((s) => s.is_final_output ?? false)).toEqual([false, true]);
});

test("a status description never carries a traceback", () => {
  const failed = span(2, 1, "execute_tool t", op("execute_tool"), {
    start: 0,
    end: 0,
    status: SpanStatusCode.ERROR,
    message: "boom\nTraceback (most recent call last):\n  File x",
  });
  const envelope = buildEnvelope(turnOf([span(1, null, "agent", op("invoke_agent")), failed]));
  expect(envelope.spans[1]?.error_message).toBe("boom");
});

test("a JavaScript stack never travels either", () => {
  const failed = span(2, 1, "execute_tool t", op("execute_tool"), {
    status: SpanStatusCode.ERROR,
    events: [
      {
        name: "exception",
        time: [BASE, 0],
        attributes: {
          "exception.type": "TypeError",
          "exception.message": "fetch failed\n    at fetch (node:internal/deps/undici:1:1)",
          "exception.stacktrace": "TypeError: fetch failed\n    at /srv/app/tools.ts:12:3",
        },
      },
    ],
  });
  const envelope = buildEnvelope(turnOf([span(1, null, "agent", op("invoke_agent")), failed]));
  expect([envelope.spans[1]?.error_type, envelope.spans[1]?.error_message]).toEqual(["TypeError", "fetch failed"]);
  expect(JSON.stringify(envelope)).not.toContain("/srv/app");
});

test("plain-text system instructions are hashed", () => {
  const envelope = buildEnvelope(
    turnOf([span(1, null, "chat", op("chat", { "gen_ai.system_instructions": "Be brief." }))]),
  );
  const instructions = envelope.spans[1]?.payload?.system_instructions as { type: string }[];
  expect(instructions[0]?.type).toBe("prompt_hash");
  expect(JSON.stringify(envelope)).not.toContain("Be brief.");
});

test("metadata strings are redacted", () => {
  const secret = `sk-ant-${"cd34".repeat(6)}`;
  const attributes = op("chat", { "gen_ai.response.finish_reasons": [secret], "session.id": secret });
  const envelope = buildEnvelope(turnOf([span(1, null, "chat", attributes)]));
  expect(JSON.stringify(envelope)).not.toContain(secret);
});

test("values under sensitive keys are redacted", () => {
  const result = JSON.stringify({ password: "correcthorsebatterystaple", max_tokens: 5, user: "ada" });
  const envelope = buildEnvelope(
    turnOf([
      span(1, null, "agent", op("invoke_agent")),
      span(2, 1, "execute_tool t", op("execute_tool", { "gen_ai.tool.call.result": result })),
    ]),
  );
  expect(envelope.spans[1]?.payload?.result).toEqual({
    password: "[REDACTED:secret_field]",
    max_tokens: 5,
    user: "ada",
  });
});

test("an overlong session ref is hashed", () => {
  const envelope = buildEnvelope(turnOf([span(1, null, "chat", op("chat", { "session.id": "s".repeat(300) }))]));
  expect(envelope.session_ref).toHaveLength(255);
  expect(envelope.session_ref).not.toBe("s".repeat(255));
});

test("an overlong user is left out", () => {
  const envelope = buildEnvelope(turnOf([span(1, null, "chat", op("chat"))], { user: "x".repeat(256) }));
  expect(envelope.enduser_ref).toBe("");
});

test("model columns and a non-stop finish", () => {
  const attributes = op("chat", {
    "gen_ai.request.model": "gpt-x",
    "gen_ai.provider.name": "openai",
    "gen_ai.usage.input_tokens": 12,
    "gen_ai.usage.output_tokens": -1,
    "gen_ai.usage.cache_read.input_tokens": 4,
    "gen_ai.response.finish_reasons": ["length"],
    "gen_ai.response.id": "resp_1",
    "gen_ai.request.temperature": 0.2,
    "gen_ai.output.messages": output("Hi"),
  });
  const envelope = buildEnvelope(turnOf([span(1, null, "agent", op("invoke_agent")), span(2, 1, "chat", attributes)]));
  const model = envelope.spans[1];
  expect([model?.model_name, model?.provider, model?.input_tokens, model?.cache_read_tokens]).toEqual([
    "gpt-x",
    "openai",
    12,
    4,
  ]);
  expect(model).not.toHaveProperty("output_tokens");
  expect([model?.finish_reason, model?.response_id]).toEqual(["length", "resp_1"]);
  expect(model?.attributes).toEqual({ "gen_ai.request.model": "gpt-x", "gen_ai.request.temperature": 0.2 });
  expect(model).not.toHaveProperty("is_final_output");
});

test("retrieval and memory payloads", () => {
  const envelope = buildEnvelope(
    turnOf([
      span(1, null, "agent", op("invoke_agent")),
      span(
        2,
        1,
        "retrieval",
        op("retrieval", { "gen_ai.retrieval.query.text": "spend", "gen_ai.retrieval.documents": '[{"id": "d1"}]' }),
      ),
      span(3, 1, "memory", op("search_memory", { "gen_ai.memory.query.text": "q" })),
    ]),
  );
  const [, retrieval, memory] = envelope.spans;
  expect(retrieval?.payload).toEqual({ query: "spend", documents: [{ id: "d1" }] });
  expect([memory?.kind, memory?.operation, memory?.payload]).toEqual(["memory", "search_memory", { query: "q" }]);
});

test("attributes are kept under the size limit", () => {
  const extra = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`gen_ai.request.k${i}`, "x".repeat(1024)]));
  const envelope = buildEnvelope(turnOf([span(1, null, "chat", op("chat", extra))]));
  const kept = envelope.spans[1]?.attributes ?? {};
  expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThanOrEqual(16384);
  expect(Object.values(kept).every((v) => String(v).length <= 1024)).toBe(true);
});

test("the AI SDK's step span lands on step", () => {
  const envelope = buildEnvelope(
    turnOf([span(1, null, "invoke_agent", op("invoke_agent")), span(2, 1, "step 1", op("agent_step"))]),
  );
  expect([envelope.spans[1]?.kind, envelope.spans[1]?.operation]).toEqual(["step", "agent_step"]);
});

test("an unknown operation lands on unknown rather than being dropped", () => {
  const envelope = buildEnvelope(
    turnOf([span(1, null, "invoke_agent", op("invoke_agent")), span(2, 1, "rerank", op("rerank"))]),
  );
  expect(envelope.spans[1]?.kind).toBe("unknown");
});

test("an integer past 2^53 in a tool result keeps every digit", () => {
  const result = '{"account_id": 12345678901234567890, "spend": 1.5}';
  const envelope = buildEnvelope(
    turnOf([
      span(1, null, "agent", op("invoke_agent")),
      span(2, 1, "execute_tool t", op("execute_tool", { "gen_ai.tool.call.result": result })),
    ]),
  );
  expect(JSON.stringify(envelope.spans[1]?.payload?.result)).toBe('{"account_id":12345678901234567890,"spend":1.5}');
});

test("array arguments travel as the JSON string Python would write", () => {
  const envelope = buildEnvelope(
    turnOf([
      span(1, null, "agent", op("invoke_agent")),
      span(2, 1, "execute_tool t", op("execute_tool", { "gen_ai.tool.call.arguments": ["a", "b"] })),
    ]),
  );
  expect(envelope.spans[1]?.payload?.arguments).toBe('["a", "b"]');
});

const BASE = 1_800_000_000;

describe("messages are normalized as Python normalizes them", () => {
  const HELLO = "sha256 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824]";
  const messages = [
    {
      role: "user",
      extra: "kept",
      parts: [
        { type: "text", content: { a: 1 } },
        { type: "image", content: "aGVsbG8=", mime_type: "image/png" },
        { type: "file", content: "aGVsbG8=", media_type: "application/pdf" },
        { type: "blob", content: "aGVsbG8=" },
        { type: "tool_call", id: 7, name: "t", arguments: '{"x": 1}' },
        { type: "tool_call", id: true, arguments: [1, 2] },
        "not a part",
        { type: "tool_call_response", id: "c1", result: "[1]" },
      ],
    },
    "not a message",
    { role: 5, parts: "nope" },
    { role: "system", parts: [{ type: "text", content: "Secret instructions" }] },
  ];
  const model = () =>
    buildEnvelope(
      turnOf([
        span(1, null, "agent", op("invoke_agent")),
        span(2, 1, "chat", op("chat", { "gen_ai.input.messages": JSON.stringify(messages) })),
      ]),
    ).spans[1];

  test("parts", () => {
    const input = model()?.payload?.input_messages as Record<string, unknown>[];
    expect(input).toEqual([
      {
        extra: "kept",
        role: "user",
        parts: [
          { type: "text", content: '{"a": 1}' },
          { type: "image", content: `[image/png not sent: 5 bytes, ${HELLO}`, mime_type: "image/png" },
          { type: "file", content: `[application/pdf not sent: 5 bytes, ${HELLO}`, media_type: "application/pdf" },
          { type: "blob", content: `[blob not sent: 5 bytes, ${HELLO}` },
          { type: "tool_call", id: "7", name: "t", arguments: { x: 1 } },
          { type: "tool_call", id: "True", arguments: "[1, 2]" },
          { type: "tool_call_response", id: "c1", response: "[1]" },
        ],
      },
      {},
    ]);
  });

  test("a system message is hashed and left out", () => {
    const payload = model()?.payload;
    expect(JSON.stringify(payload)).not.toContain("Secret instructions");
    expect(payload?.system_instructions).toHaveLength(1);
  });
});

test("a finish reason given as one string is read as Python indexes it", () => {
  const attributes = op("chat", { "gen_ai.response.finish_reasons": "stop" });
  expect(buildEnvelope(turnOf([span(1, null, "chat", attributes)])).spans[1]?.finish_reason).toBe("s");
});

test("an error without an exception event uses error.type and the status message", () => {
  const failed = span(2, 1, "chat", op("chat", { "error.type": "RateLimit" }), {
    status: SpanStatusCode.ERROR,
    message: "slow down  ",
  });
  const entry = buildEnvelope(turnOf([span(1, null, "agent", op("invoke_agent")), failed])).spans[1];
  expect([entry?.error_type, entry?.error_message]).toEqual(["RateLimit", "slow down"]);
});

test("cache writes, capped token counts and tool definitions", () => {
  const attributes = op("chat", {
    "gen_ai.usage.cache_creation.input_tokens": 3,
    "gen_ai.usage.input_tokens": 3_000_000_000,
    "gen_ai.usage.output_tokens": 1.5,
    "gen_ai.tool.definitions": '[{"type": "function", "name": "t"}, 5]',
  });
  const entry = buildEnvelope(turnOf([span(1, null, "chat", attributes)])).spans[1];
  expect([entry?.cache_write_tokens, entry?.input_tokens]).toEqual([3, 2_147_483_647]);
  expect(entry).not.toHaveProperty("output_tokens");
  expect(entry?.payload?.tool_definitions).toEqual([{ type: "function", name: "t" }]);
});

test("memory records", () => {
  const attributes = op("search_memory", { "gen_ai.memory.records": '[{"id": "r1"}]' });
  const entry = buildEnvelope(turnOf([span(1, null, "agent", op("invoke_agent")), span(2, 1, "m", attributes)]))
    .spans[1];
  expect(entry?.payload).toEqual({ records: [{ id: "r1" }] });
});

test("allowed attributes keep arrays and booleans, others are dropped", () => {
  const attributes = op("chat", {
    "gen_ai.request.stop_sequences": ["END"],
    "gen_ai.request.stream": true,
    "server.port": 443,
    "http.url": "https://example.test",
  });
  expect(buildEnvelope(turnOf([span(1, null, "chat", attributes)])).spans[1]?.attributes).toEqual({
    "gen_ai.request.stop_sequences": ["END"],
    "gen_ai.request.stream": true,
    "server.port": 443,
  });
});

test("a tool span with neither arguments nor a result has no payload", () => {
  const entry = buildEnvelope(
    turnOf([span(1, null, "agent", op("invoke_agent")), span(2, 1, "execute_tool t", op("execute_tool"))]),
  ).spans[1];
  expect(entry).not.toHaveProperty("payload");
});
