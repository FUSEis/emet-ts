/**
 * A bundler may load the SDK twice in one process: Next.js puts one copy in its instrumentation bundle and another
 * in each route's. A turn() from one copy must reach the processor configure() returned from the other.
 */
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { afterEach, expect, test, vi } from "vitest";
import type { DeliveryResult } from "../src/delivery.js";
import { KEY, stubEmet } from "./support/emet.js";

type Sdk = typeof import("../src/index.js") & typeof import("../src/configure.js");

/** A fresh copy of the SDK's modules, as a second bundle would hold. */
async function copy(): Promise<Sdk> {
  vi.resetModules();
  return { ...(await import("../src/index.js")), ...(await import("../src/configure.js")) };
}

let provider: BasicTracerProvider | undefined;
afterEach(async () => {
  await provider?.shutdown();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a turn from one copy of the SDK is sent by the processor of another", async () => {
  vi.stubEnv("EMET_APPLICATION_KEY", KEY);
  vi.stubEnv("EMET_ENDPOINT", undefined);
  vi.spyOn(console, "info").mockImplementation(() => {});
  const posts = stubEmet();
  const results: DeliveryResult[] = [];

  const instrumentation = await copy();
  const route = await copy();
  expect(route.turn).not.toBe(instrumentation.turn);

  provider = new BasicTracerProvider({
    spanProcessors: [instrumentation.configure({ onDelivery: (result) => results.push(result) })],
  });
  const tracer = provider.getTracer("test");
  const sent = await route.turn({ tenantRef: "team", conversationId: "thread-1" }, async (handle) => {
    tracer.startSpan("chat", { attributes: { "gen_ai.operation.name": "chat" } }).end();
    return handle;
  });
  // flush() from the route's copy waits for the queue the instrumentation's copy runs
  expect(await route.flush(5000)).toBe(true);
  expect(posts).toHaveLength(1);
  expect(results.map((r) => r.status)).toEqual(["sent"]);
  // and configure() from the route's copy returns the same processor
  expect(route.configure()).toBe(instrumentation.configure());
  expect((await route.report(sent, { timeoutMs: 0 })).reason).not.toBe("emet_off");
  route.resetForTests();
});
