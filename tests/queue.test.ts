import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type DeliveryResult, newResult } from "../src/delivery.js";
import { SendQueue } from "../src/queue.js";
import type { CapturedTurn } from "../src/turn.js";

const turnOf = (conversationId: string): CapturedTurn => ({
  info: { id: 1, tenantRef: "t", conversationId, user: null },
  spans: [],
  droppedSpans: 0,
  skipped: "",
});
type Spy = { mock: { calls: unknown[][] } };
let warn: Spy;
let error: Spy;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  error = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());
const logged = (spy: Spy) => spy.mock.calls.map((call) => String(call[0])).join("\n");
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

test("turns are handled in order, off the call that submitted them", async () => {
  const delivered: DeliveryResult[] = [];
  const order: string[] = [];
  const queue = new SendQueue(
    async (captured) => {
      order.push(`handle ${captured.info.conversationId}`);
      return newResult("sent", "", captured.info.conversationId);
    },
    (result) => delivered.push(result),
  );
  for (const name of ["a", "b", "c"]) queue.submit(turnOf(name));
  order.push("submitted");
  expect(await queue.flush(5000)).toBe(true);
  expect(delivered.map((r) => r.trace_id)).toEqual(["a", "b", "c"]);
  // Nothing is built or sent on the tick that finished the turn
  expect(order[0]).toBe("submitted");
});

test("one turn is sent at a time", async () => {
  let running = 0;
  let most = 0;
  const queue = new SendQueue(
    async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running--;
      return newResult("sent");
    },
    () => {},
  );
  for (const name of ["a", "b", "c"]) queue.submit(turnOf(name));
  await queue.flush(5000);
  expect(most).toBe(1);
});

test("flush gives up at its timeout", async () => {
  const slow = gate();
  const queue = new SendQueue(
    async () => {
      await slow.opened;
      return null;
    },
    () => {},
  );
  queue.submit(turnOf("slow"));
  expect(await queue.flush(20)).toBe(false);
  slow.open();
  expect(await queue.flush(5000)).toBe(true);
});

test("flush with nothing to send resolves true at once", async () => {
  expect(
    await new SendQueue(
      async () => null,
      () => {},
    ).flush(0),
  ).toBe(true);
});

test("a failing turn does not stop the queue", async () => {
  const delivered: DeliveryResult[] = [];
  const queue = new SendQueue(
    async (captured) => {
      if (captured.info.conversationId === "bad") throw new Error("boom");
      return newResult("sent");
    },
    (result) => delivered.push(result),
  );
  queue.submit(turnOf("bad"));
  queue.submit(turnOf("good"));
  expect(await queue.flush(5000)).toBe(true);
  expect(delivered.map((r) => [r.status, r.reason])).toEqual([
    ["stopped", "sdk_error"],
    ["sent", ""],
  ]);
  expect(logged(error)).toContain("failed to send a turn");
});

test("a failing delivery does not stop the queue", async () => {
  const delivered: string[] = [];
  const queue = new SendQueue(
    async (captured) => newResult("sent", "", captured.info.conversationId),
    (result) => {
      if (result.trace_id === "a") throw new Error("boom");
      delivered.push(result.trace_id);
    },
  );
  queue.submit(turnOf("a"));
  queue.submit(turnOf("b"));
  expect(await queue.flush(5000)).toBe(true);
  expect(delivered).toEqual(["b"]);
  expect(logged(error)).toContain("failed to report a turn");
});

test("a full queue drops new turns", async () => {
  const busy = gate();
  const handled: string[] = [];
  const queue = new SendQueue(
    async (captured) => {
      await busy.opened;
      handled.push(captured.info.conversationId);
      return null;
    },
    () => {},
    { maxQueued: 1 },
  );
  queue.submit(turnOf("busy"));
  // Let the queue take the first turn
  await new Promise((resolve) => setImmediate(resolve));
  expect(queue.submit(turnOf("queued"))).toBe("");
  expect(queue.submit(turnOf("dropped"))).toBe("queue_full");
  busy.open();
  expect(await queue.flush(5000)).toBe(true);
  expect(handled).toEqual(["busy", "queued"]);
  expect(logged(warn)).toContain("dropped a turn");
});

test("flush from onDelivery returns at once", async () => {
  const answers: Promise<boolean>[] = [];
  const queue: SendQueue = new SendQueue(
    async () => newResult("sent"),
    () => {
      answers.push(queue.flush(5000));
      expect(queue.inDelivery()).toBe(true);
    },
  );
  queue.submit(turnOf("a"));
  expect(await queue.flush(5000)).toBe(true);
  expect(await Promise.all(answers)).toEqual([false]);
  expect(queue.inDelivery()).toBe(false);
});
