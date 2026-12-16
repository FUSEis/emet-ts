/** JSON read and written as emet-py reads and writes it, where the bytes reach Emet. */

declare global {
  interface JSON {
    rawJSON(text: string): object;
    isRawJSON(value: unknown): boolean;
  }
}

const INTEGER = /^-?\d+$/;
type Reviver = (key: string, value: unknown, context?: { source?: string }) => unknown;

// An integer past 2^53 keeps its digits, as Python's int does: a rounded account id is evidence that never existed
const keepDigits: Reviver = (_key, value, context) =>
  typeof value === "number" && !Number.isSafeInteger(value) && context?.source && INTEGER.test(context.source)
    ? JSON.rawJSON(context.source)
    : value;

/** Returns what a JSON string encodes, or undefined when it is not JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text, keepDigits as (key: string, value: unknown) => unknown);
  } catch {
    return undefined;
  }
}

export const isRawJson = (value: unknown): boolean => JSON.isRawJSON(value);

/** A JSON object: not an array, not null, not a kept integer. Python's isinstance(value, dict). */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isRawJson(value);
}

/** Python's repr() of a float, which json.dumps writes: scientific below 1e-4 and from 1e16. */
function pythonFloat(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
  const size = Math.abs(value);
  if (size === 0 || (size >= 1e-4 && size < 1e16)) {
    // JavaScript cannot tell 5 from 5.0, so an integer is written as Python writes an int
    return String(value);
  }
  const [mantissa, exponent = "0"] = value.toExponential().split("e");
  const sign = exponent.startsWith("-") ? "-" : "+";
  return `${mantissa}e${sign}${exponent.replace(/^[-+]/, "").padStart(2, "0")}`;
}

/** Python's json.dumps(value, ensure_ascii=False, default=str), with its default ", " and ": " separators. */
export function pythonDumps(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return pythonFloat(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (isRawJson(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pythonDumps).join(", ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${pythonDumps(item)}`);
    return `{${entries.join(", ")}}`;
  }
  return JSON.stringify(String(value));
}

/** Python's str() of a decoded JSON value, for the scalars an id can be. */
export function pythonStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "True" : "False";
  return pythonDumps(value);
}

/** The UTF-8 length of text, as Python's len(text.encode("utf-8")) counts it. */
export const utf8Length = (text: string): number => Buffer.byteLength(text, "utf8");
