import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TURN_TTL_MS } from "../src/processor.js";
import { turn } from "../src/turn.js";
import { type Harness, harness, names } from "./support/harness.js";

let h: Harness;
type Spy = { mock: { calls: unknown[][] } };
let warn: Spy;
let error: Spy;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  error = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await h?.close();
  vi.restoreAllMocks();
});
/** Lets the processor act on blocks that have closed: it waits one macrotask for spans started as they closed. */
const settle = () => new Promise((resolve) => setImmediate(resolve));
/** turn(), then the macrotask the processor waits before it acts on the close. */
async function settled<T>(...args: Parameters<typeof turn<T>>): Promise<Awaited<T>> {
  const result = await turn(...args);
  await settle();
  return result;
}
const logged = (spy: Spy) => spy.mock.calls.map((call) => String(call[0])).join("\n");

test("spans outside a turn are ignored", () => {
  h = harness();
  h.tracer.startSpan("chat").end();
  expect(h.turns).toEqual([]);
});

test("a turn collects its spans with its values", async () => {
  h = harness();
  await settled({ tenantRef: " team_editorial ", conversationId: "thread-1", user: " ada@acme.example " }, async () => {
    const agent = h.tracer.startSpan("invoke_agent");
    h.tracer.startSpan("chat").end();
    agent.end();
  });
  const [captured] = h.turns;
  expect(names(captured)).toEqual(["chat", "invoke_agent"]);
  expect([captured?.info.tenantRef, captured?.info.conversationId, captured?.info.user]).toEqual([
    "team_editorial",
    "thread-1",
    "ada@acme.example",
  ]);
});

test("the processor never writes attributes", async () => {
  h = harness();
  await settled({ tenantRef: "team_editorial", conversationId: "thread-1", user: "ada@acme.example" }, async () => {
    h.tracer.startSpan("chat", { attributes: { "gen_ai.operation.name": "chat" } }).end();
  });
  const [span] = h.other.getFinishedSpans();
  expect(span?.attributes).toEqual({ "gen_ai.operation.name": "chat" });
});

test("a span that outlives the block holds the turn open", async () => {
  h = harness();
  const late = await settled({ tenantRef: "t", conversationId: "c" }, async () => h.tracer.startSpan("background"));
  expect(h.turns).toEqual([]);
  late.end();
  expect(names(h.turns[0])).toEqual(["background"]);
});

test("a span started after the block, from work begun inside it, joins the turn", async () => {
  h = harness();
  let resume = () => {};
  const waiting = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let later: Promise<void> = Promise.resolve();
  await settled({ tenantRef: "t", conversationId: "c" }, async () => {
    const agent = h.tracer.startSpan("invoke_agent");
    // A stream returned from the route and read after it: its spans start once the block has closed
    later = waiting.then(() => {
      h.tracer.startSpan("chat").end();
      agent.end();
    });
  });
  expect(h.turns).toEqual([]);
  resume();
  await later;
  expect(names(h.turns[0])).toEqual(["chat", "invoke_agent"]);
});

test("a block with no spans hands on an empty turn", async () => {
  h = harness();
  await settled({ tenantRef: "t", conversationId: "c" }, async () => {});
  expect(h.turns).toHaveLength(1);
  expect(h.turns[0]?.spans).toEqual([]);
});

test("two turns in one request stay apart", async () => {
  h = harness();
  const request = h.tracer.startSpan("POST /chat");
  await settled({ tenantRef: "t", conversationId: "c1" }, async () => h.tracer.startSpan("first").end());
  await settled({ tenantRef: "t", conversationId: "c2" }, async () => h.tracer.startSpan("second").end());
  request.end();
  expect(h.turns.map((t) => [t.info.conversationId, names(t)])).toEqual([
    ["c1", ["first"]],
    ["c2", ["second"]],
  ]);
});

test("concurrent turns stay apart", async () => {
  h = harness();
  const run = (id: string) =>
    turn({ tenantRef: "t", conversationId: id }, async () => {
      const span = h.tracer.startSpan(id);
      await new Promise((resolve) => setTimeout(resolve, 2));
      span.end();
    });
  await Promise.all([run("a"), run("b")]);
  await settle();
  expect(h.turns.map((t) => [t.info.conversationId, names(t)]).sort()).toEqual([
    ["a", ["a"]],
    ["b", ["b"]],
  ]);
});

test("a nested turn takes its own spans", async () => {
  h = harness();
  await settled({ tenantRef: "t", conversationId: "outer" }, async () => {
    const outer = h.tracer.startSpan("outer");
    await settled({ tenantRef: "t", conversationId: "inner" }, async () => h.tracer.startSpan("inner").end());
    outer.end();
  });
  expect(h.turns.map((t) => [t.info.conversationId, names(t)])).toEqual([
    ["inner", ["inner"]],
    ["outer", ["outer"]],
  ]);
});

test("a failing handler is logged, not thrown", async () => {
  h = harness({
    onTurn: () => {
      throw new Error("boom");
    },
  });
  await settled({ tenantRef: "t", conversationId: "c" }, async () => h.tracer.startSpan("chat").end());
  expect(logged(error)).toContain("Emet failed to hand on a turn");
});

test("spans over the cap are dropped", async () => {
  h = harness({ maxSpansPerTurn: 2 });
  await settled({ tenantRef: "t", conversationId: "c" }, async () => {
    for (const name of ["a", "b", "c"]) h.tracer.startSpan(name).end();
  });
  const [captured] = h.turns;
  expect([captured?.spans.length, captured?.droppedSpans]).toEqual([2, 1]);
  expect(logged(warn)).toContain("dropped 1 spans");
});

test("a turn over the live cap is skipped", async () => {
  h = harness({ maxLiveTurns: 0 });
  await settled({ tenantRef: "t", conversationId: "c" }, async () => h.tracer.startSpan("chat").end());
  expect(h.turns.map((t) => [t.spans, t.skipped])).toEqual([[[], "state_cap"]]);
  expect(logged(warn)).toContain("turns are already in progress");
});

test("a stale turn is given up", async () => {
  let now = 1_000_000;
  h = harness({ clock: () => now });
  const stuck = await settled({ tenantRef: "t", conversationId: "stuck" }, async () =>
    h.tracer.startSpan("never ends"),
  );
  now += TURN_TTL_MS + 1;
  await settled({ tenantRef: "t", conversationId: "next" }, async () => h.tracer.startSpan("chat").end());
  stuck.end();
  expect(h.turns.map((t) => [t.info.conversationId, t.skipped])).toEqual([
    ["stuck", "span_never_ended"],
    ["next", ""],
  ]);
  expect(logged(warn)).toContain("gave up on a turn");
});

test("shutdown drops turns in progress", async () => {
  h = harness();
  const span = await settled({ tenantRef: "t", conversationId: "c" }, async () => h.tracer.startSpan("open"));
  await h.processor.shutdown();
  span.end();
  expect(h.turns).toEqual([]);
  expect(logged(warn)).toContain("dropped 1 turns still in progress");
});

test("force flush resolves at once: a turn in progress cannot be handed on yet", async () => {
  h = harness();
  await expect(h.processor.forceFlush()).resolves.toBeUndefined();
});

test("a turn whose block closes twice is handed on once", async () => {
  h = harness();
  const sent = await settled({ tenantRef: "t", conversationId: "c" }, async (info) => info);
  h.processor.turnClosed(sent);
  await settle();
  expect(h.turns).toHaveLength(1);
});

test("a span started a few microtasks after a synchronous callback returns joins the turn", async () => {
  // streamText() returns at once and starts its first span a microtask later
  h = harness();
  turn({ tenantRef: "t", conversationId: "c" }, () => {
    void Promise.resolve()
      .then(() => Promise.resolve())
      .then(() => h.tracer.startSpan("late").end());
  });
  expect(h.turns).toEqual([]);
  await settle();
  expect(names(h.turns[0])).toEqual(["late"]);
});

test("a block's close is not acted on once the processor has shut down", async () => {
  h = harness();
  turn({ tenantRef: "t", conversationId: "c" }, () => {});
  await h.processor.shutdown();
  await settle();
  expect(h.turns).toEqual([]);
});
