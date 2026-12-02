import { expect, test } from "vitest";
import { isObject, isRawJson, parseJson, pythonDumps, utf8Length } from "../src/json.js";

// Python's json.dumps output for each value, from Python 3.14
test.each([
  [0.1, "0.1"],
  [1.5, "1.5"],
  [0.0001, "0.0001"],
  [0.00001, "1e-05"],
  [1.5e-7, "1.5e-07"],
  [-2.5e-5, "-2.5e-05"],
  [123456.789, "123456.789"],
  [1e15 + 0.5, "1000000000000000.5"],
  [3e-310, "3e-310"],
  [5e-324, "5e-324"],
  [-0.00012, "-0.00012"],
  [Number.NaN, "NaN"],
  [Number.POSITIVE_INFINITY, "Infinity"],
  [Number.NEGATIVE_INFINITY, "-Infinity"],
  // JavaScript cannot tell an int from a float, so an integer is written as Python writes an int
  [42, "42"],
  [-0, "0"],
  // A number this large that was not kept as digits started as a float
  [1e16, "1e+16"],
  [1.5e17, "1.5e+17"],
  [1e300, "1e+300"],
])("pythonDumps(%d) is %s", (value, expected) => {
  expect(pythonDumps(value)).toBe(expected);
});

test("pythonDumps writes Python's default separators and keeps non-ASCII text", () => {
  expect(pythonDumps({ a: [1, "x", true, null], b: { c: "é\n" } })).toBe(
    '{"a": [1, "x", true, null], "b": {"c": "é\\n"}}',
  );
  expect(pythonDumps(undefined)).toBe("null");
  expect(pythonDumps(10n)).toBe('"10"');
});

test("an integer past 2^53 keeps every digit through a parse and a dump", () => {
  const value = parseJson('{"id": 12345678901234567890, "small": 5, "big_float": 1e300}') as Record<string, unknown>;
  expect(isRawJson(value.id)).toBe(true);
  expect(JSON.stringify(value)).toBe('{"id":12345678901234567890,"small":5,"big_float":1e+300}');
  expect(pythonDumps(value)).toBe('{"id": 12345678901234567890, "small": 5, "big_float": 1e+300}');
  expect(isObject(value.id)).toBe(false);
});

test("text that is not JSON parses to undefined", () => {
  expect(parseJson("not json")).toBeUndefined();
  expect(parseJson("")).toBeUndefined();
  expect(parseJson('"text"')).toBe("text");
});

test("isObject is Python's isinstance(value, dict)", () => {
  expect(isObject({})).toBe(true);
  expect(isObject([])).toBe(false);
  expect(isObject(null)).toBe(false);
  expect(isObject("x")).toBe(false);
});

test("utf8Length counts bytes", () => {
  expect(utf8Length("é😀")).toBe(6);
});
