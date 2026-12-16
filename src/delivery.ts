/** The delivery result: what happened to one turn, for onDelivery and `emet-cli check --last`. */
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const SCHEMA_VERSION = 1;
export const GAP_KEYS = ["missing_tool_arguments", "missing_tool_results", "conflicting_final_outputs"] as const;
export type GapKey = (typeof GAP_KEYS)[number];

/**
 * What happened to one turn. The keys are snake_case because emet-cli reads this as a file, as it reads Python's.
 * It never holds the key, the tenant, the conversation id, the user, or any request or response body.
 */
export interface DeliveryResult {
  schema_version: number;
  written_at: string;
  /** sent, stopped or skipped */
  status: "sent" | "stopped" | "skipped";
  reason: string;
  code: string;
  trace_id: string;
  /** Emet's id of the trace, once Emet has named it */
  trace: string;
  conversation: string;
  accepted: number;
  batches_sent: number;
  batches_not_sent: number;
  unattributed: boolean;
  late: boolean;
  late_after_retry: boolean;
  /** The conversation has no tool result or retrieved document, so Emet cannot check its answers */
  no_evidence: boolean;
  /** The tools whose evidence Emet expected and did not get */
  gaps: Record<GapKey, string[]>;
}

/** Python's datetime.isoformat(timespec="seconds") in UTC */
function writtenAt(now: Date): string {
  return `${now.toISOString().slice(0, 19)}+00:00`;
}

/** Every result has the same keys, whatever its status. */
export function newResult(status: DeliveryResult["status"], reason = "", traceId = ""): DeliveryResult {
  return {
    schema_version: SCHEMA_VERSION,
    written_at: writtenAt(new Date()),
    status,
    reason,
    code: "",
    trace_id: traceId,
    trace: "",
    conversation: "",
    accepted: 0,
    batches_sent: 0,
    batches_not_sent: 0,
    unattributed: false,
    late: false,
    late_after_retry: false,
    no_evidence: false,
    gaps: { missing_tool_arguments: [], missing_tool_results: [], conflicting_final_outputs: [] },
  };
}

/** Whether Emet took the whole turn, attributed to a Team, on time, with no gaps. */
export function captured(result: DeliveryResult): boolean {
  return (
    result.status === "sent" &&
    !(result.late || result.late_after_retry || result.unattributed) &&
    !GAP_KEYS.some((key) => result.gaps[key].length > 0)
  );
}

/**
 * Returns an onDelivery callback that writes each result to path, for `emet-cli check --last`.
 *
 * The path is resolved now, against the working directory. Its folder must exist and is never created here, so a
 * deployed app without it writes nothing. Write errors are ignored.
 */
export function writeDeliveryFile(path: string): (result: DeliveryResult) => void {
  const target = resolve(path);
  return (result) => {
    let temp = "";
    try {
      // A folder of its own, so the temp file's name cannot be guessed; it sits beside the target to rename atomically
      temp = mkdtempSync(join(dirname(target), ".emet-"));
      const file = join(temp, "delivery.json");
      writeFileSync(file, JSON.stringify(result, null, 2), "utf8");
      renameSync(file, target);
    } catch {
      // A missing folder or a full disk: the app is not told
    } finally {
      if (temp) rmSync(temp, { recursive: true, force: true });
    }
  };
}
