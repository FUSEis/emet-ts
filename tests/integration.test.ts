/**
 * The SDK as an app runs it: a real Node provider, the real @ai-sdk/otel, turn(), and a stand-in Emet behind fetch.
 * Covers the spec's success criteria 4 (streaming), 5 (isolation) and 6 (never throws).
 */
import { OpenTelemetry } from "@ai-sdk/otel";
import { type Context, propagation, type Span } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { generateText, stepCountIs, streamText } from "ai";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import { captured, type DeliveryResult } from "../src/delivery.js";
import { configure, flush, turn } from "../src/index.js";
import { registerApp, streamingModel, weather, weatherModel } from "./support/ai.js";
import { KEY, type Posted, stubEmet } from "./support/emet.js";

vi.stubEnv("EMET_APPLICATION_KEY", KEY);
vi.stubEnv("EMET_ENDPOINT", undefined);

/** Records the baggage each span starts with, to show Emet puts nothing there. */
const baggageSeen: unknown[] = [];
const baggageWatch: SpanProcessor = {
  onStart: (_span: Span, parent: Context) => void baggageSeen.push(propagation.getBaggage(parent)),
  onEnd: () => {},
  forceFlush: async () => {},
  shutdown: async () => {},
};

const results: DeliveryResult[] = [];
let onDelivery: (result: DeliveryResult) => void = (result) => results.push(result);
const emet = configure({ serviceName: "support-agent", onDelivery: (result) => onDelivery(result) });
const app = registerApp([emet, baggageWatch]);

// The same app without Emet: a provider of its own that the AI SDK reaches through a per-call integration
const bare = new InMemorySpanExporter();
const bareProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(bare)] });
const withoutEmet = { integrations: [new OpenTelemetry({ tracer: bareProvider.getTracer("ai") })] };

const TURN = { tenantRef: "team_editorial", conversationId: "thread-1", user: "ada@acme.example" };
const ask = (telemetry?: typeof withoutEmet) =>
  generateText({
    model: weatherModel(),
    tools: { weather },
    stopWhen: stepCountIs(3),
    prompt: "What is the weather in Oslo?",
    ...(telemetry ? { telemetry } : {}),
  });

let posts: Posted[];
beforeEach(() => {
  results.length = 0;
  baggageSeen.length = 0;
  onDelivery = (result) => results.push(result);
  app.other.reset();
  bare.reset();
  posts = stubEmet();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(async () => {
  await app.provider.shutdown();
  await bareProvider.shutdown();
});

type Batch = Posted["batch"] & { conversation_id: string; spans: { kind: string; name: string }[] };
const batches = () => posts.map((post) => post.batch as Batch);

describe("generateText", () => {
  test("a turn reaches Emet whole and is captured", async () => {
    const text = await turn(TURN, async () => (await ask()).text);
    expect(text).toBe("It is 4 degrees in Oslo.");
    expect(await flush(5000)).toBe(true);
    const [batch, ...more] = batches();
    expect(more).toEqual([]);
    expect([batch?.tenant_ref, batch?.conversation_id, batch?.enduser_ref, batch?.end]).toEqual([
      "team_editorial",
      "thread-1",
      "ada@acme.example",
      true,
    ]);
    expect((batch?.resource as Record<string, unknown> | undefined)?.["service.name"]).toBe("support-agent");
    expect(batch?.spans.map((s) => s.kind).sort()).toEqual(["model", "model", "step", "step", "tool", "turn"]);
    // The turn span travels last, so Emet seals the trace once everything has landed
    expect(batch?.spans.at(-1)?.kind).toBe("turn");
    expect(results).toHaveLength(1);
    expect(captured(results[0] as DeliveryResult)).toBe(true);
  });

  test("spans outside a turn are not sent", async () => {
    await ask();
    expect(await flush(5000)).toBe(true);
    expect(posts).toEqual([]);
    expect(app.other.getFinishedSpans()).toHaveLength(6);
  });

  test("concurrent turns stay apart", async () => {
    const conversations = ["thread-a", "thread-b", "thread-c"];
    await Promise.all(conversations.map((conversationId) => turn({ ...TURN, conversationId }, () => ask())));
    expect(await flush(5000)).toBe(true);
    expect(
      batches()
        .map((b) => [b.conversation_id, b.spans.length])
        .sort(),
    ).toEqual(conversations.map((id) => [id, 6]));
    // Each turn is its own trace
    expect(new Set(batches().map((b) => b.trace_id)).size).toBe(3);
  });
});

describe("streamText", () => {
  test("a stream read inside turn() is sent whole", async () => {
    const text = await turn(TURN, async () => {
      const result = streamText({ model: streamingModel(), prompt: "How is paid search trending?" });
      return await result.text;
    });
    expect(text).toBe("Paid search is up 4%.");
    expect(await flush(5000)).toBe(true);
    expect(
      batches()[0]
        ?.spans.map((s) => s.kind)
        .sort(),
    ).toEqual(["model", "step", "turn"]);
  });

  test("a stream returned from turn() as a Response and read afterwards is sent whole", async () => {
    // The README's pattern for a route handler: the response streams after turn() has returned
    const response = await turn(TURN, () =>
      streamText({ model: streamingModel(), prompt: "How is paid search trending?" }).toUIMessageStreamResponse(),
    );
    // Nothing is finished while the stream is unread
    expect(await flush(50)).toBe(true);
    expect(posts).toEqual([]);
    const body = await response.text();
    expect(body).toContain('"delta":"Paid search "');
    expect(body).toContain('"delta":"is up 4%."');
    await vi.waitFor(async () => {
      expect(await flush(5000)).toBe(true);
      expect(posts).toHaveLength(1);
    });
    const [batch] = batches();
    expect(batch?.spans.map((s) => s.kind).sort()).toEqual(["model", "step", "turn"]);
    expect(captured(results[0] as DeliveryResult)).toBe(true);
  });
});

describe("isolation", () => {
  /** What another exporter can see of a span, without ids, clocks and the AI SDK's random response ids, which differ between any two runs. */
  const shape = (spans: readonly ReadableSpan[]) => {
    const index = new Map(spans.map((span, i) => [span.spanContext().spanId, i]));
    return spans
      .map((span) => ({
        name: span.name,
        parent: index.has(span.parentSpanContext?.spanId ?? "")
          ? spans[index.get(span.parentSpanContext?.spanId ?? "") as number]?.name
          : null,
        status: span.status,
        attributes: Object.fromEntries(
          Object.entries(span.attributes).filter(
            ([key]) => !/duration|time_to_first_chunk|time_per_output_chunk|response\.id$/.test(key),
          ),
        ),
        events: span.events.map((event) => event.name),
      }))
      .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  };

  test("another exporter sees the same spans with and without Emet", async () => {
    await turn(TURN, () => ask());
    await ask(withoutEmet);
    expect(bare.getFinishedSpans()).toHaveLength(6);
    expect(shape(app.other.getFinishedSpans())).toEqual(shape(bare.getFinishedSpans()));
  });

  test("Emet puts nothing in baggage", async () => {
    const inside = await turn(TURN, async () => {
      await ask();
      return propagation.getActiveBaggage();
    });
    expect(inside).toBeUndefined();
    expect(baggageSeen).toHaveLength(6);
    expect(baggageSeen.every((baggage) => baggage === undefined)).toBe(true);
  });
});

describe("never throws into the app", () => {
  test("a failing processor: the app's call still returns its result", async () => {
    const broken = {
      spanContext: () => {
        throw new Error("boom");
      },
    } as unknown as Span & ReadableSpan;
    const text = await turn(TURN, async () => {
      emet.onStart(broken as never, {} as Context);
      emet.onEnd(broken);
      return (await ask()).text;
    });
    expect(text).toBe("It is 4 degrees in Oslo.");
    expect(await flush(5000)).toBe(true);
    expect(captured(results[0] as DeliveryResult)).toBe(true);
  });

  test("a failing envelope builder: the app's call returns and the next turn is sent", async () => {
    const tracer = app.provider.getTracer("app");
    const text = await turn(TURN, async () => {
      const span = tracer.startSpan("chat", { attributes: { "gen_ai.operation.name": "chat" } });
      Object.defineProperty((span as unknown as { attributes: object }).attributes, "gen_ai.operation.name", {
        enumerable: true,
        get() {
          throw new Error("boom");
        },
      });
      span.end();
      return (await ask()).text;
    });
    expect(text).toBe("It is 4 degrees in Oslo.");
    await turn(TURN, () => ask());
    expect(await flush(5000)).toBe(true);
    expect(results.map((r) => [r.status, r.reason])).toEqual([
      ["stopped", "sdk_error"],
      ["sent", ""],
    ]);
  });

  test("a failing transport: the app's call returns and the turn is stopped", async () => {
    vi.stubGlobal("fetch", () => {
      // Thrown at once, not as a rejected promise, and not an Error
      throw "boom";
    });
    const text = await turn(TURN, async () => (await ask()).text);
    expect(text).toBe("It is 4 degrees in Oslo.");
    expect(await flush(5000)).toBe(true);
    expect(results.map((r) => [r.status, r.reason])).toEqual([["stopped", "unreachable"]]);
  });

  test("a failing onDelivery: the app's call returns and the next turn is reported", async () => {
    onDelivery = () => {
      throw new Error("boom");
    };
    expect(await turn(TURN, async () => (await ask()).text)).toBe("It is 4 degrees in Oslo.");
    expect(await flush(5000)).toBe(true);
    onDelivery = (result) => results.push(result);
    await turn(TURN, () => ask());
    expect(await flush(5000)).toBe(true);
    expect(results).toHaveLength(1);
    expect(posts).toHaveLength(2);
  });

  test("an error thrown by the app's own code passes through unchanged", async () => {
    const error = new Error("the app's own failure");
    await expect(
      turn(TURN, async () => {
        await ask();
        throw error;
      }),
    ).rejects.toBe(error);
    expect(await flush(5000)).toBe(true);
    // The turn's spans had all ended, so it is still sent
    expect(posts).toHaveLength(1);
  });
});
