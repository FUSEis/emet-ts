/**
 * Records the ai_sdk_* span fixtures: real AI SDK turns on its mock model, through @ai-sdk/otel and a real
 * OpenTelemetry provider. Ids are numbered and clocks replaced by their order, so recording twice gives the same
 * files. Every value is synthetic. Run with `npm run fixtures:record`, then `npm run fixtures:update` for the
 * envelopes they build.
 */
import { writeFileSync } from "node:fs";
import { OpenTelemetry } from "@ai-sdk/otel";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { generateText, registerTelemetry, simulateReadableStream, stepCountIs, streamText, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";

const FIXTURES = new URL("../tests/fixtures/", import.meta.url);
const BASE_TIME = 1_800_000_000_000_000_000n;
// A synthetic PNG header, repeated: long enough to be treated as media, never a real image
const IMAGE = "iVBORw0K".repeat(8);
const TURN = { tenant_ref: "team_editorial", conversation_id: "thread-1", user: "ada@acme.example" };
const RESPONSE = { id: "resp-1", timestamp: new Date("2027-01-15T10:00:00Z"), modelId: "mock-model" };

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({
  resource: resourceFromAttributes({ "service.name": "support-agent" }),
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
provider.register();
registerTelemetry(new OpenTelemetry());

const usage = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: output, text: output, reasoning: undefined },
});
const toolCall = (id: string, name: string, input: unknown) => ({
  content: [{ type: "tool-call" as const, toolCallId: id, toolName: name, input: JSON.stringify(input) }],
  finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
  usage: usage(120, 18),
  response: RESPONSE,
  warnings: [],
});
const answer = (text: string) => ({
  content: [{ type: "text" as const, text }],
  finishReason: { unified: "stop" as const, raw: "end_turn" },
  usage: usage(240, 32),
  response: RESPONSE,
  warnings: [],
});
/** A model that answers each call with the next reply. */
const scripted = (...replies: ReturnType<typeof answer | typeof toolCall>[]) => {
  let call = 0;
  return new MockLanguageModelV4({ doGenerate: async () => replies[call++] ?? answer("") });
};

const getSpend = tool({
  description: "Spend on a channel this month",
  inputSchema: z.object({ channel: z.string() }),
  execute: async ({ channel }) => ({
    channel,
    spend: 48210.55,
    currency: "USD",
    // A secret the tool should never have returned: the envelope must redact it
    config: "ANTHROPIC_API_KEY=sk-ant-a1a1a1a1a1a1a1a1a1a1a1a1",
  }),
});
const getDaily = tool({
  description: "Daily spend on a channel",
  inputSchema: z.object({ channel: z.string() }),
  // Typed, since a function that only throws would make the tool's output never
  execute: async (): Promise<{ days: number[] }> => {
    throw new Error("ConnectionError: the spend database did not answer");
  },
});
const messages = [
  {
    role: "user" as const,
    content: [
      { type: "text" as const, text: "What did we spend on paid search?" },
      { type: "file" as const, mediaType: "image/png", data: IMAGE },
    ],
  },
];

async function toolTurn() {
  await generateText({
    model: scripted(
      toolCall("call-1", "getSpend", { channel: "paid_search" }),
      answer("We spent $48,210.55 on paid search."),
    ),
    system: "You answer spend questions. Be brief.",
    tools: { getSpend },
    stopWhen: stepCountIs(3),
    messages,
  });
}

async function failedTool() {
  await generateText({
    model: scripted(
      toolCall("call-1", "getDaily", { channel: "paid_search" }),
      answer("I could not read the daily spend."),
    ),
    system: "You answer spend questions. Be brief.",
    tools: { getDaily },
    stopWhen: stepCountIs(3),
    prompt: "How did paid search do each day?",
  });
}

async function streamedTurn() {
  const result = streamText({
    model: new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [
            { type: "response-metadata", ...RESPONSE },
            { type: "text-start", id: "text-1" },
            { type: "text-delta", id: "text-1", delta: "Paid search " },
            { type: "text-delta", id: "text-1", delta: "is up 4%." },
            { type: "text-end", id: "text-1" },
            { type: "finish", finishReason: { unified: "stop", raw: "end_turn" }, usage: usage(90, 7) },
          ],
        }),
      }),
    }),
    system: "You answer spend questions. Be brief.",
    prompt: "How is paid search trending?",
  });
  await result.text;
}

const nanos = ([seconds, nanoseconds]: [number, number]) => BigInt(seconds) * 1_000_000_000n + BigInt(nanoseconds);

// Measured, so different on every run: written as a fixed value
const MEASURED = /\.duration$|\.time_to_first_chunk$|\.time_per_output_chunk$/;
// A JavaScript stack names this machine's paths: written as a synthetic one, which still exercises the stack cut
const STACK = "Error: ConnectionError: the spend database did not answer\n    at execute (tools/spend.ts:12:11)";

/**
 * Spans with ids numbered and clocks replaced by their order, as emet-py's dump_spans writes them. Spans are walked
 * parent first, siblings by start time then name, and each start and end takes the next tick of a 1 ms clock: real
 * clocks tie and jitter between runs, the nesting and the order of siblings do not.
 */
function dumpSpans(spans: ReadableSpan[]) {
  const children = new Map<string | undefined, ReadableSpan[]>();
  const known = new Set(spans.map((span) => span.spanContext().spanId));
  for (const span of spans) {
    const parent = span.parentSpanContext?.spanId;
    const key = parent && known.has(parent) ? parent : undefined;
    children.set(key, [...(children.get(key) ?? []), span]);
  }
  const ordered: ReadableSpan[] = [];
  const clock = new Map<ReadableSpan, [bigint, bigint]>();
  let tick = 0n;
  const visit = (parent: string | undefined) => {
    const group = (children.get(parent) ?? []).sort((a, b) => {
      const byStart = nanos(a.startTime) - nanos(b.startTime);
      return byStart ? (byStart < 0n ? -1 : 1) : a.name < b.name ? -1 : 1;
    });
    for (const span of group) {
      ordered.push(span);
      const start = BASE_TIME + tick++ * 1_000_000n;
      visit(span.spanContext().spanId);
      clock.set(span, [start, BASE_TIME + tick++ * 1_000_000n]);
    }
  };
  visit(undefined);
  const ids = new Map(ordered.map((span, index) => [span.spanContext().spanId, index + 1]));
  return ordered.map((span) => {
    const parent = span.parentSpanContext?.spanId;
    return {
      name: span.name,
      span_id: ids.get(span.spanContext().spanId),
      parent_span_id: parent ? (ids.get(parent) ?? null) : null,
      start_time: `@@${clock.get(span)?.[0]}@@`,
      end_time: `@@${clock.get(span)?.[1]}@@`,
      status: { code: ["UNSET", "OK", "ERROR"][span.status.code], description: span.status.message ?? null },
      attributes: synthetic(span.attributes),
      events: span.events.map((event) => ({ name: event.name, attributes: synthetic(event.attributes ?? {}) })),
      resource: sorted(span.resource.attributes),
    };
  });
}

function synthetic(attributes: object) {
  const out = sorted(attributes);
  for (const key of Object.keys(out)) {
    if (MEASURED.test(key)) out[key] = 0.001;
    if (key === "exception.stacktrace") out[key] = STACK;
  }
  return out;
}

const sorted = (record: object): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)));

for (const [name, run] of [
  ["ai_sdk_tool_turn", toolTurn],
  ["ai_sdk_failed_tool", failedTool],
  ["ai_sdk_streamed_turn", streamedTurn],
] as const) {
  exporter.reset();
  await run();
  const turn =
    name === "ai_sdk_failed_tool" ? { tenant_ref: TURN.tenant_ref, conversation_id: TURN.conversation_id } : TURN;
  // Times are nanosecond integers past 2^53, written as bare numbers as emet-py writes them
  const text = JSON.stringify({ spans: dumpSpans(exporter.getFinishedSpans()), turn }, null, 2).replace(
    /"@@(\d+)@@"/g,
    "$1",
  );
  writeFileSync(new URL(`${name}.spans.json`, FIXTURES), `${text}\n`);
}
await provider.shutdown();
