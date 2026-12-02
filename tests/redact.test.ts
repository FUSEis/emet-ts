import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { BASE64_RUN, cleanText, mediaDescriptor, redact, Scrubber, SENSITIVE_KEY } from "../src/redact.js";

// Generated from emet-py's _redact.py on the same inputs, so every expected value is Python's own output
const vectors = JSON.parse(readFileSync(new URL("fixtures/redaction_vectors.json", import.meta.url), "utf8")) as {
  redact: [string, string, number][];
  redact_with_key: [string, string, number][];
  clean: [string, string][];
  media: [string, string, string][];
  keys: [string, boolean][];
  base64_run: [string, boolean][];
  scrub: { in: Record<string, unknown>; out: unknown; count: number };
};
const EMET_KEY = "ab12CD34.0123456789abcdefABCDEF0123456789";

test.each([
  [`token sk-ant-${"ab12".repeat(6)}`, "anthropic_key"],
  ["AKIAABCDEFGHIJKLMNOP", "aws_access_key"],
  ["Authorization: Bearer abcdefghijklmnop1234", "bearer_token"],
  ["postgres://user:pw@host/db", "url_password"],
  ["API_KEY=abc123def456ghi789", "secret_assignment"],
  [EMET_KEY, "emet_key"],
])("redaction vectors: %s", (text, kind) => {
  const [redacted, count] = redact(text);
  expect(redacted).toContain(`[REDACTED:${kind}]`);
  expect(count).toBe(1);
});

describe("matches Python", () => {
  test.each(vectors.redact)("redact(%j)", (text, expected, count) => {
    expect(redact(text)).toEqual([expected, count]);
  });

  test.each(vectors.redact_with_key)("redact(%j) with the Emet key as a secret", (text, expected, count) => {
    expect(redact(text, [EMET_KEY])).toEqual([expected, count]);
  });

  test.each(vectors.clean)("cleanText(%j)", (text, expected) => {
    expect(cleanText(text)).toBe(expected);
  });

  test.each(vectors.media)("mediaDescriptor(%j, %j)", (mediaType, data, expected) => {
    expect(mediaDescriptor(mediaType, data)).toBe(expected);
  });

  test.each(vectors.keys)("the key %j is sensitive: %s", (key, sensitive) => {
    expect(SENSITIVE_KEY.test(key)).toBe(sensitive);
  });

  test.each(vectors.base64_run.map(([text, run], index) => [index, text, run] as const))(
    "base64 run vector %i",
    (_index, text, run) => {
      expect(BASE64_RUN.test(text)).toBe(run);
    },
  );

  test("the scrubber redacts keys, values under sensitive keys and file content, and counts", () => {
    const input = structuredClone(vectors.scrub.in) as { nested: Record<string, unknown>[] };
    const first = input.nested[0];
    if (first) first.n = Number.POSITIVE_INFINITY;
    const scrub = new Scrubber([EMET_KEY]);
    expect(scrub.value(input)).toEqual(vectors.scrub.out);
    expect(scrub.redactions).toBe(vectors.scrub.count);
  });
});

test("media is described by its decoded bytes", () => {
  expect(mediaDescriptor("image/png", "aGVs\nbG8=")).toBe(mediaDescriptor("image/png", "aGVsbG8="));
  expect(mediaDescriptor("image/png", "aGVsbG8=")).toContain("5 bytes");
});

test("the Emet key is redacted even where no pattern would find it", () => {
  expect(redact("key=short.secret", ["short.secret"])).toEqual(["key=[REDACTED:emet_key]", 1]);
});

test("the scrubber leaves numbers, booleans and null alone and turns NaN into null", () => {
  const scrub = new Scrubber();
  expect(scrub.value([1, true, null, Number.NaN, -2.5])).toEqual([1, true, null, null, -2.5]);
  expect(scrub.redactions).toBe(0);
});
