/** The AI SDK wired as an app wires it: a real Node provider, @ai-sdk/otel, and a mock model with one tool call. */
import { OpenTelemetry } from "@ai-sdk/otel";
import { InMemorySpanExporter, SimpleSpanProcessor, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { registerTelemetry, simulateReadableStream, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";

const usage = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: output, text: output, reasoning: undefined },
});

/** Registers a global provider holding the given processors and another exporter, as an app that already exports. */
export function registerApp(processors: SpanProcessor[]) {
  const other = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({ spanProcessors: [...processors, new SimpleSpanProcessor(other)] });
  provider.register();
  registerTelemetry(new OpenTelemetry());
  return { provider, other };
}

/** A model that asks for the weather, then answers from the tool's result. */
export function weatherModel() {
  let call = 0;
  return new MockLanguageModelV4({
    doGenerate: async () =>
      call++ === 0
        ? {
            content: [
              { type: "tool-call", toolCallId: "call-1", toolName: "weather", input: JSON.stringify({ city: "Oslo" }) },
            ],
            finishReason: { unified: "tool-calls", raw: undefined },
            usage: usage(12, 5),
            warnings: [],
          }
        : {
            content: [{ type: "text", text: "It is 4 degrees in Oslo." }],
            finishReason: { unified: "stop", raw: undefined },
            usage: usage(30, 9),
            warnings: [],
          },
  });
}

export const weather = tool({
  description: "The weather in a city",
  inputSchema: z.object({ city: z.string() }),
  execute: async ({ city }) => ({ city, celsius: 4 }),
});

/** A model that streams a short answer. */
export function streamingModel() {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunkDelayInMs: 1,
        chunks: [
          { type: "text-start", id: "text-1" },
          { type: "text-delta", id: "text-1", delta: "Paid search " },
          { type: "text-delta", id: "text-1", delta: "is up 4%." },
          { type: "text-end", id: "text-1" },
          { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: usage(90, 7) },
        ],
      }),
    }),
  });
}
