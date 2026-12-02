/** A local tracer provider with the Emet processor next to another exporter, as in an app that already exports. */
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { EmetSpanProcessor, type ProcessorOptions } from "../../src/processor.js";
import { addListener, type CapturedTurn, removeListener } from "../../src/turn.js";

export interface Harness {
  provider: BasicTracerProvider;
  tracer: ReturnType<BasicTracerProvider["getTracer"]>;
  processor: EmetSpanProcessor;
  other: InMemorySpanExporter;
  turns: CapturedTurn[];
  close: () => Promise<void>;
}

export function harness(options: Partial<ProcessorOptions> = {}): Harness {
  const turns: CapturedTurn[] = [];
  const processor = new EmetSpanProcessor({ onTurn: (turn) => turns.push(turn), ...options });
  const other = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [processor, new SimpleSpanProcessor(other)] });
  addListener(processor);
  return {
    provider,
    tracer: provider.getTracer("test"),
    processor,
    other,
    turns,
    close: async () => {
      removeListener(processor);
      await provider.shutdown();
    },
  };
}

export const names = (captured: CapturedTurn | undefined): string[] =>
  [...(captured?.spans ?? [])].map((span: ReadableSpan) => span.name).sort();
