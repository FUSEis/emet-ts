import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { captured, newResult, writeDeliveryFile } from "../src/delivery.js";

const startDir = process.cwd();
afterEach(() => process.chdir(startDir));
const tempDir = () => mkdtempSync(join(tmpdir(), "emet-delivery-"));

test("every result has the same keys", () => {
  // emet-cli reads these with .get: adding one is fine, removing or renaming one is a schema_version bump
  const keys = [
    "schema_version",
    "written_at",
    "status",
    "reason",
    "code",
    "trace_id",
    "trace",
    "conversation",
    "accepted",
    "batches_sent",
    "batches_not_sent",
    "unattributed",
    "late",
    "late_after_retry",
    "no_evidence",
    "gaps",
  ].sort();
  expect(Object.keys(newResult("sent")).sort()).toEqual(keys);
  expect(Object.keys(newResult("skipped", "no_spans")).sort()).toEqual(keys);
  expect(newResult("sent").schema_version).toBe(1);
  expect(Object.keys(newResult("sent").gaps)).toEqual([
    "missing_tool_arguments",
    "missing_tool_results",
    "conflicting_final_outputs",
  ]);
});

test("written_at is in Python's isoformat, to the second", () => {
  expect(newResult("sent").written_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
});

test("captured means whole, attributed and without gaps", () => {
  expect(captured(newResult("sent"))).toBe(true);
  expect(captured(newResult("stopped", "timeout"))).toBe(false);
  expect(captured({ ...newResult("sent"), unattributed: true })).toBe(false);
  expect(captured({ ...newResult("sent"), late: true })).toBe(false);
  expect(captured({ ...newResult("sent"), late_after_retry: true })).toBe(false);
  const result = newResult("sent");
  result.gaps.missing_tool_results.push("get_spend");
  expect(captured(result)).toBe(false);
});

test("the delivery file is replaced whole", () => {
  const dir = tempDir();
  process.chdir(dir);
  mkdirSync(".emet");
  // The path is resolved when the callback is made, against the working directory
  const write = writeDeliveryFile(".emet/last-delivery.json");
  process.chdir("/");
  write(newResult("sent", "", "first"));
  write(newResult("skipped", "no_spans"));
  const target = join(dir, ".emet", "last-delivery.json");
  expect(JSON.parse(readFileSync(target, "utf8")).reason).toBe("no_spans");
  expect(readdirSync(join(dir, ".emet"))).toEqual(["last-delivery.json"]);
});

test("a missing folder is not created or thrown", () => {
  const dir = tempDir();
  writeDeliveryFile(join(dir, "missing", "last-delivery.json"))(newResult("sent"));
  expect(readdirSync(dir)).toEqual([]);
});

test("a failed write leaves no temp file", () => {
  const dir = tempDir();
  // A rename over a folder that holds a file fails
  mkdirSync(join(dir, "last-delivery.json"));
  mkdirSync(join(dir, "last-delivery.json", "inside"));
  writeDeliveryFile(join(dir, "last-delivery.json"))(newResult("sent"));
  expect(readdirSync(dir)).toEqual(["last-delivery.json"]);
});
