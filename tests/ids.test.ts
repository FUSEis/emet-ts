import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { bounded, identifier } from "../src/ids.js";

const sha16 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

test("identifiers", () => {
  expect(identifier("thread-1", 255)).toBe("thread-1");
  const hashed = identifier("thread #1", 255);
  expect(hashed.startsWith("thread__1:")).toBe(true);
  expect(hashed).toHaveLength("thread__1:".length + 16);
  // Two raw ids that sanitize alike stay apart, and one raw id always maps the same
  expect(identifier("a b", 64)).not.toBe(identifier("a/b", 64));
  expect(identifier("a b", 64)).toBe(identifier("a b", 64));
  expect(identifier("x".repeat(300), 64)).toHaveLength(64);
  expect(identifier("...", 64).startsWith("...:")).toBe(true);
  // A raw id already shaped like a hashed one is hashed as well, so it can never equal another id's hash
  expect(identifier(`a_b:${"0".repeat(16)}`, 64)).not.toBe(`a_b:${"0".repeat(16)}`);
});

test("an identifier hashes the raw id's UTF-8 bytes", () => {
  expect(identifier("thread #42/ü", 255)).toBe(`thread__42__:${sha16("thread #42/ü")}`);
});

test("a character outside the basic plane counts and is replaced as one", () => {
  expect(identifier("a😀b", 255)).toBe(`a_b:${sha16("a😀b")}`);
  const prefix = identifier(`${"😀".repeat(100)}`, 64).split(":")[0] ?? "";
  expect(prefix).toBe("_".repeat(64 - 17));
});

test("a free-text ref within the limit is unchanged", () => {
  expect(bounded("session one", 255)).toBe("session one");
});

test("an overlong free-text ref keeps its start and hashes the whole", () => {
  const value = bounded("s".repeat(300), 255);
  expect(value).toHaveLength(255);
  expect(value).toBe(`${"s".repeat(255 - 17)}:${sha16("s".repeat(300))}`);
});

test("limits count code points and never split a surrogate pair", () => {
  const raw = "😀".repeat(300);
  const value = bounded(raw, 255);
  expect(Array.from(value)).toHaveLength(255);
  expect(value.startsWith("😀".repeat(238))).toBe(true);
  expect(bounded("😀".repeat(255), 255)).toBe("😀".repeat(255));
});

test("a lone surrogate is hashed as a question mark, as Python's replace does", () => {
  const raw = `${"s".repeat(300)}\ud800`;
  expect(bounded(raw, 255).endsWith(`:${sha16(`${"s".repeat(300)}?`)}`)).toBe(true);
});
