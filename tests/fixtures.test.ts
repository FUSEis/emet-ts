import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { SpanStatusCode } from "@opentelemetry/api";
import { describe, expect, test } from "vitest";
import { FIXED_TRACE_ID, fixturePath, loadFixture } from "./support/fixtures.js";

// emet-py's fixtures at commit 2618e0b (2026-12-01). Emet pins the same envelope bytes in
// apps/api/tests/fixtures/emet_sdk_*.json. These files are copies: rerecord them in emet-py, never here.
const PYTHON_FIXTURES: Record<string, string> = {
  "pydantic_ai_failed_tool.envelope.json": "175b7c4e0f4ea75d89e3957a152c09b14a606cd3d6df2e0edf5dc1e761399560",
  "pydantic_ai_failed_tool.spans.json": "62dc7c654bf987de2112d25cb9992cb0866a7b787beb05b870fe662319d4d20d",
  "pydantic_ai_tool_turn.envelope.json": "799507ad9a11682be047e2b68c296f65601bd91424330f9f3075a2cfc6d8bc94",
  "pydantic_ai_tool_turn.spans.json": "54333f15cb15d22711f0a2ebcdf119b13e37762ac93b7c50f5f218598ff31cb1",
};

describe("the Python fixtures", () => {
  test.each(Object.entries(PYTHON_FIXTURES))("%s is a byte-identical copy of emet-py's", (name, digest) => {
    expect(
      createHash("sha256")
        .update(readFileSync(fixturePath(name)))
        .digest("hex"),
    ).toBe(digest);
  });
});

describe("the fixture loader", () => {
  test("rebuilds the turn values", () => {
    expect(loadFixture("pydantic_ai_tool_turn").turn).toEqual({
      tenantRef: "team_editorial",
      conversationId: "thread-1",
      user: "ada@acme.example",
    });
    expect(loadFixture("pydantic_ai_failed_tool").turn.user).toBeNull();
  });

  test("reads nanosecond times past 2^53 without loss", () => {
    const [first, , third] = loadFixture("pydantic_ai_tool_turn").spans;
    // 1800000000000000000 and 1800000000003000000 in the file
    expect(first?.startTime).toEqual([1_800_000_000, 0]);
    expect(third?.startTime).toEqual([1_800_000_000, 3_000_000]);
  });

  test("numbers span ids and parents in the fixture's order, under one trace", () => {
    const [root, child] = loadFixture("pydantic_ai_tool_turn").spans;
    expect(root?.spanContext()).toMatchObject({ traceId: FIXED_TRACE_ID, spanId: "0000000000000001" });
    expect(root?.parentSpanContext).toBeUndefined();
    expect(child?.parentSpanContext?.spanId).toBe("0000000000000001");
  });

  test("keeps attributes, events, status and resource", () => {
    const [root] = loadFixture("pydantic_ai_failed_tool").spans;
    expect(root?.attributes["gen_ai.operation.name"]).toBe("invoke_agent");
    expect(root?.status.code).toBe(SpanStatusCode.ERROR);
    expect(root?.status.message).toContain("ConnectionError");
    expect(root?.events[0]?.name).toBe("exception");
    expect(root?.events[0]?.attributes?.["exception.type"]).toBe("ConnectionError");
    expect(root?.resource.attributes["service.name"]).toBe("support-agent");
  });
});
