import { generateText, stepCountIs } from "ai";
import { afterAll, beforeEach, expect, test, vi } from "vitest";
import { captured, type DeliveryResult } from "../src/delivery.js";
import { configure, flush, turn } from "../src/index.js";
import { registerApp, weather, weatherModel } from "./support/ai.js";
import { KEY, stubEmet } from "./support/emet.js";

vi.stubEnv("EMET_APPLICATION_KEY", KEY);
vi.stubEnv("EMET_ENDPOINT", undefined);
const results: DeliveryResult[] = [];
const app = registerApp([configure({ serviceName: "support-agent", onDelivery: (r) => results.push(r) })]);
beforeEach(() => {
  results.length = 0;
  app.other.reset();
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterAll(() => app.provider.shutdown());

test("a generateText turn reaches Emet whole and is captured", async () => {
  const posts = stubEmet();
  const text = await turn(
    { tenantRef: "team_editorial", conversationId: "thread-1", user: "ada@acme.example" },
    async () => {
      const result = await generateText({
        model: weatherModel(),
        tools: { weather },
        stopWhen: stepCountIs(3),
        prompt: "What is the weather in Oslo?",
      });
      return result.text;
    },
  );
  expect(text).toBe("It is 4 degrees in Oslo.");
  expect(await flush(5000)).toBe(true);

  const [post, ...more] = posts;
  expect(more).toEqual([]);
  const batch = post?.batch as Record<string, unknown> & { spans: { kind: string; name: string }[] };
  expect([batch.tenant_ref, batch.conversation_id, batch.enduser_ref, batch.end]).toEqual([
    "team_editorial",
    "thread-1",
    "ada@acme.example",
    true,
  ]);
  expect((batch.resource as Record<string, unknown>)["service.name"]).toBe("support-agent");
  expect(batch.spans.map((s) => s.kind).sort()).toEqual(["model", "model", "step", "step", "tool", "turn"]);
  // The turn span travels last, so Emet seals the trace once everything has landed
  expect(batch.spans.at(-1)?.kind).toBe("turn");
  expect(results).toHaveLength(1);
  expect(captured(results[0] as DeliveryResult)).toBe(true);
});

test("spans outside a turn are not sent, and the app's other exporter sees every span", async () => {
  const posts = stubEmet();
  await generateText({ model: weatherModel(), tools: { weather }, stopWhen: stepCountIs(3), prompt: "Oslo?" });
  expect(await flush(5000)).toBe(true);
  expect(posts).toEqual([]);
  expect(app.other.getFinishedSpans()).toHaveLength(6);
});
