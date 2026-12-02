/**
 * Secret redaction and cleanup applied to every string Emet receives. Patterns match emet-py's, which match the ones
 * Emet uses elsewhere. Python's \b, \s and \d are Unicode-aware and JavaScript's are not, so they are spelled out.
 */
import { createHash } from "node:crypto";
import { isRawJson } from "./json.js";

// Python's \w in a str pattern: letters, numbers and the underscore
const WORD = String.raw`[\p{L}\p{N}_]`;
// Python's \b: a word character on exactly one side
const B = `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`;
// Python's \s: what str.isspace() accepts
const SPACE_CHARS = String.raw`\t\n\v\f\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`;
const S = `[${SPACE_CHARS}]`;
const SPACES = new RegExp(`${S}+`, "gu");
const EDGE_SPACES = new RegExp(`^${S}+|${S}+$`, "gu");
const TRAILING_SPACES = new RegExp(`${S}+$`, "u");

/** Python's str.rstrip(): drops trailing whitespace as str.isspace() defines it. */
export const pythonRstrip = (text: string): string => text.replace(TRAILING_SPACES, "");

const pattern = (source: string, flags = "") => new RegExp(source, `gu${flags}`);

type SecretPattern = readonly [kind: string, pattern: RegExp, keep: number];

export const EMET_KEY = pattern(String.raw`${B}[A-Za-z0-9]{8}\.[A-Za-z0-9]{32}${B}`);
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  [
    "private_key",
    pattern(String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`),
    0,
  ],
  ["anthropic_key", pattern(String.raw`${B}sk-ant-[A-Za-z0-9_\-]{20,}`), 0],
  ["openai_key", pattern(String.raw`${B}sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_\-]{32,}`), 0],
  ["aws_access_key", pattern(`${B}(?:AKIA|ASIA)[0-9A-Z]{16}${B}`), 0],
  ["github_token", pattern(`${B}(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})${B}`), 0],
  ["gitlab_token", pattern(String.raw`${B}glpat-[A-Za-z0-9_\-]{20,}`), 0],
  ["slack_token", pattern(String.raw`${B}xox[abprs]-[A-Za-z0-9\-]{10,}`), 0],
  ["slack_webhook", pattern(String.raw`https://hooks\.slack\.com/services/[A-Za-z0-9/]+`), 0],
  ["stripe_key", pattern(`${B}[rs]k_(?:live|test)_[A-Za-z0-9]{16,}`), 0],
  ["google_api_key", pattern(String.raw`${B}AIza[0-9A-Za-z_\-]{35}${B}`), 0],
  ["npm_token", pattern(`${B}npm_[A-Za-z0-9]{36}${B}`), 0],
  ["jwt", pattern(String.raw`${B}eyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}`), 0],
  ["emet_key", EMET_KEY, 0],
  ["bearer_token", pattern(String.raw`(${B}bearer${S}+)[A-Za-z0-9._~+/=\-]{16,}`, "i"), 1],
  ["url_password", pattern(String.raw`([a-z][a-z0-9+.\-]*://[^/${SPACE_CHARS}:@]+:)[^/${SPACE_CHARS}@]+(?=@)`), 1],
  // NAME=value where the name says secret. The value needs a digit and must not be a call or subscript
  [
    "secret_assignment",
    pattern(
      `(${B}[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Z0-9_]*${S}*[:=]${S}*["']?)` +
        String.raw`(?=[A-Za-z0-9_\-./+=]*\p{Nd})[A-Za-z0-9_\-./+=]{12,}(?![A-Za-z0-9_\-./+=(\[])`,
      "i",
    ),
    1,
  ],
];

// A string value under a key named like this is a credential, whatever it looks like. [^\n] is Python's dot
export const SENSITIVE_KEY =
  /^(?:[^\n]*[_.-])?(?:password|passwd|secret|token|api_?key|access_?key|private_?key|authorization|credentials?)$/iu;

// A long run of base64 characters mixing cases and digits is file content, not text
export const BASE64_RUN = new RegExp(
  String.raw`^(?=[^a-z]*[a-z])(?=[^A-Z]*[A-Z])(?=[^0-9]*[0-9])[A-Za-z0-9+/\r\n]{4096,}={0,2}${S}*$`,
  "u",
);
const LONE_SURROGATE = /\p{Surrogate}/gu;
const BASE64_TEXT = /^([A-Za-z0-9+/]*)(={0,2})$/;

/** Returns the text with secrets replaced by [REDACTED:kind], and how many were replaced. */
export function redact(text: string, secrets: readonly string[] = []): [string, number] {
  let count = 0;
  let out = text;
  for (const secret of secrets) {
    if (secret && out.includes(secret)) {
      const parts = out.split(secret);
      count += parts.length - 1;
      out = parts.join("[REDACTED:emet_key]");
    }
  }
  for (const [kind, regex, keep] of SECRET_PATTERNS) {
    out = out.replace(regex, (...match: unknown[]) => {
      count++;
      return `${keep ? String(match[keep]) : ""}[REDACTED:${kind}]`;
    });
  }
  return [out, count];
}

/** Drops NUL characters and replaces lone surrogates, both of which Emet rejects. */
export function cleanText(text: string): string {
  return text.replaceAll("\0", "").replace(LONE_SURROGATE, "\ufffd");
}

/** Decodes base64 as Python's b64decode(validate=True) does, or returns null where it would raise. */
function strictBase64(data: string): Buffer | null {
  const match = BASE64_TEXT.exec(data);
  if (!match) return null;
  const length = match[1]?.length ?? 0;
  const padding = match[2]?.length ?? 0;
  const valid = length % 4 === 0 ? padding === 0 : length % 4 === 4 - padding && padding > 0;
  return valid ? Buffer.from(data, "base64") : null;
}

/** Describes inline file content by type, size and digest instead of sending it. */
export function mediaDescriptor(mediaType: string, data: string): string {
  const raw = strictBase64(data.replace(SPACES, "")) ?? Buffer.from(cleanText(data), "utf8");
  const digest = createHash("sha256").update(raw).digest("hex");
  return `[${mediaType || "binary"} not sent: ${raw.length} bytes, sha256 ${digest}]`;
}

/** Redacts and cleans every string, counting redactions. */
export class Scrubber {
  redactions = 0;

  constructor(private readonly secrets: readonly string[] = []) {}

  text(text: string): string {
    if (BASE64_RUN.test(text)) return mediaDescriptor("base64", text.replace(EDGE_SPACES, ""));
    const [out, count] = redact(cleanText(text), this.secrets);
    this.redactions += count;
    return out;
  }

  /** Every string, keys included; a non-empty string under a sensitive key whatever it holds; non-finite numbers. */
  value(value: unknown): unknown {
    if (typeof value === "string") return this.text(value);
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (Array.isArray(value)) return value.map((item) => this.value(item));
    // An integer kept with all its digits is a number, not an object
    if (isRawJson(value)) return value;
    if (value !== null && typeof value === "object") {
      // fromEntries defines own properties, so a key such as __proto__ stays data
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => {
          if (typeof item === "string" && item && SENSITIVE_KEY.test(key)) {
            this.redactions++;
            return [this.text(key), "[REDACTED:secret_field]"];
          }
          return [this.text(key), this.value(item)];
        }),
      );
    }
    return value;
  }
}
