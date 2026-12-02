import { afterEach, describe, expect, test } from "vitest";
import { addListener, currentTurn, isOpen, removeListener, type TurnInfo, turn } from "../src/turn.js";

const values = { tenantRef: "t", conversationId: "c" };
const seen: string[] = [];
const listener = {
  turnOpened: (info: TurnInfo) => seen.push(`open ${info.id}`),
  turnClosed: (info: TurnInfo) => seen.push(`close ${info.id}`),
};
afterEach(() => {
  removeListener(listener);
  seen.length = 0;
});

describe("turn values never throw into the app", () => {
  test.each([
    [
      { tenantRef: " team_editorial ", conversationId: "thread-1", user: " ada@acme.example " },
      ["team_editorial", "thread-1", "ada@acme.example"],
    ],
    [{ tenantRef: " ", conversationId: "c" }, ["", "c", null]],
    [{ tenantRef: null, conversationId: "c" }, ["", "c", null]],
    [{ tenantRef: undefined, conversationId: "c" }, ["", "c", null]],
    [{ tenantRef: "t", conversationId: "" }, ["t", "", null]],
    [{ tenantRef: "t", conversationId: "c", user: "  " }, ["t", "c", null]],
    [{ tenantRef: "t", conversationId: 42 }, ["t", "42", null]],
    [{ tenantRef: "t", conversationId: 12345678901234567890n, user: 7 }, ["t", "12345678901234567890", "7"]],
    [{ tenantRef: "t", conversationId: 1e21 }, ["t", "1000000000000000000000", null]],
    // A value of another type, such as a whole model object, counts as missing
    [{ tenantRef: "t", conversationId: { id: 1 } }, ["t", "", null]],
    [{ tenantRef: "t", conversationId: true }, ["t", "", null]],
    [{ tenantRef: "t", conversationId: 1.5 }, ["t", "", null]],
    [{ tenantRef: "t", conversationId: Number.NaN }, ["t", "", null]],
    [{ tenantRef: "t", conversationId: Symbol("x") }, ["t", "", null]],
  ])("%o", async (input, expected) => {
    const info = await turn(input as never, (sent) => sent);
    expect([info.tenantRef, info.conversationId, info.user]).toEqual(expected);
  });

  test("a missing values object counts as missing values", async () => {
    const info = await turn(undefined as never, (sent) => sent);
    expect([info.tenantRef, info.conversationId]).toEqual(["", ""]);
  });
});

test("the callback's result passes through", async () => {
  expect(await turn(values, async () => 42)).toBe(42);
  expect(turn(values, () => "sync")).toBe("sync");
});

test("the callback's error passes through unchanged", async () => {
  const error = new Error("app error");
  await expect(
    turn(values, async () => {
      throw error;
    }),
  ).rejects.toBe(error);
  expect(() =>
    turn(values, () => {
      throw error;
    }),
  ).toThrow(error);
});

test("the turn is current inside the callback and after an await, and not outside", async () => {
  expect(currentTurn()).toBeUndefined();
  await turn(values, async (sent) => {
    expect(currentTurn()).toBe(sent);
    await new Promise((resolve) => setTimeout(resolve, 1));
    expect(currentTurn()).toBe(sent);
  });
  expect(currentTurn()).toBeUndefined();
});

test("concurrent turns do not see each other's values", async () => {
  const run = (conversationId: string) =>
    turn({ tenantRef: "t", conversationId }, async () => {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
      return currentTurn()?.conversationId;
    });
  expect(await Promise.all(["a", "b", "c", "d"].map(run))).toEqual(["a", "b", "c", "d"]);
});

test("a nested turn is current inside it, and the outer one after", async () => {
  await turn({ tenantRef: "t", conversationId: "outer" }, async (outer) => {
    await turn({ tenantRef: "t", conversationId: "inner" }, async (inner) => {
      expect(currentTurn()).toBe(inner);
    });
    expect(currentTurn()).toBe(outer);
  });
});

test("a block is open until its callback settles", async () => {
  let release = () => {};
  let sent: TurnInfo | undefined;
  const running = turn(values, async (info) => {
    sent = info;
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  expect(sent && isOpen(sent)).toBe(true);
  release();
  await running;
  expect(sent && isOpen(sent)).toBe(false);
});

test("listeners hear each block open and close, also when it fails", async () => {
  addListener(listener);
  const first = await turn(values, async (sent) => sent);
  await turn(values, async () => {
    throw new Error("x");
  }).catch(() => {});
  expect(seen).toEqual([`open ${first.id}`, `close ${first.id}`, `open ${first.id + 1}`, `close ${first.id + 1}`]);
});

test("a listener that throws never reaches the app", async () => {
  const broken = {
    turnOpened: () => {
      throw new Error("listener");
    },
    turnClosed: () => {
      throw new Error("listener");
    },
  };
  addListener(broken);
  try {
    expect(await turn(values, async () => "ok")).toBe("ok");
  } finally {
    removeListener(broken);
  }
});

test("each turn gets a new id", async () => {
  const a = await turn(values, (sent) => sent);
  const b = await turn(values, (sent) => sent);
  expect(b.id).toBeGreaterThan(a.id);
});
