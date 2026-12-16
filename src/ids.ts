/** Identifiers Emet accepts: letters, digits and _ . : - only, within a length limit. */
import { createHash } from "node:crypto";

export const SPAN_ID_MAX = 64;
export const TRACE_ID_MAX = 128;
export const CONVERSATION_ID_MAX = 255;

const VALID = /^(?!\.+$)[A-Za-z0-9_.:-]+$/;
// The u flag makes a character outside the basic plane one match, as Python counts it
const DISALLOWED = /[^A-Za-z0-9_.:-]/gu;
const HASH_LENGTH = 16;
// The shape of a hashed id; a raw id already in that shape is hashed too, so it can never equal another's
const HASHED = /:[0-9a-f]{16}$/;
const LONE_SURROGATE = /\p{Surrogate}/gu;

/** The first `count` code points of text; never splits a surrogate pair. */
export function head(text: string, count: number): string {
  if (text.length <= count) return text;
  return Array.from(text).slice(0, Math.max(0, count)).join("");
}

/** Python's sorted() order: by code point, where JavaScript's default compares UTF-16 units. */
export const byCodePoint = (a: string, b: string): number => {
  const left = Array.from(a);
  const right = Array.from(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const diff = (left[i]?.codePointAt(0) ?? 0) - (right[i]?.codePointAt(0) ?? 0);
    if (diff) return diff;
  }
  return left.length - right.length;
};

/** The length of text in code points, as Python's len() counts it. */
export function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/** The first 16 hex of the SHA-256 of text's UTF-8 bytes, a lone surrogate counted as "?", as Python's replace does. */
export function digest16(text: string): string {
  return createHash("sha256").update(text.replace(LONE_SURROGATE, "?"), "utf8").digest("hex").slice(0, HASH_LENGTH);
}

/**
 * Returns the id unchanged when Emet accepts it, otherwise a readable prefix and a hash of the raw id.
 * Two different raw ids never map to the same value, and one raw id always maps to the same value.
 */
export function identifier(raw: string, limit: number): string {
  if (codePoints(raw) <= limit && VALID.test(raw) && !HASHED.test(raw)) return raw;
  return `${head(raw.replace(DISALLOWED, "_"), limit - HASH_LENGTH - 1)}:${digest16(raw)}`;
}

/** Returns a free-text ref within the limit, hashing the rest of an overlong one so two never collide. */
export function bounded(raw: string, limit: number): string {
  if (codePoints(raw) <= limit) return raw;
  return `${head(raw, limit - HASH_LENGTH - 1)}:${digest16(raw)}`;
}
