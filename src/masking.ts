/** Customer-side masking: rules set in configure({ redaction }) and applied before a turn leaves the process. */
import { createHmac } from "node:crypto";
import type { Envelope } from "./envelope.js";
import { byCodePoint } from "./ids.js";
import { pythonDumps, utf8Length } from "./json.js";
import { PLACEHOLDER_PREFIX, WORD } from "./redact.js";
import { normal, strict, strip, TermMatcher } from "./terms.js";

export const REDACTION_KEY_VARIABLE = "EMET_REDACTION_KEY";
const HIDE_VARIABLE_PREFIX = "EMET_HIDE_";
const MIN_KEY_BYTES = 32;
const MANIFEST_VERSION = 1;
// Emet refuses a span whose attributes pass 16 KiB, and the manifest travels on one
const MANIFEST_MAX_BYTES = 12_288;

export const HIDE_CATEGORIES = [
  "tool_arguments",
  "tool_results",
  "retrieval_documents",
  "user_messages",
  "user",
] as const;
export type HideCategory = (typeof HIDE_CATEGORIES)[number];
export const HIDE_PLACEHOLDERS = {
  tool_arguments: "[HIDDEN:tool_arguments]",
  tool_results: "[HIDDEN:tool_result]",
  retrieval_documents: "[HIDDEN:retrieval_documents]",
  user_messages: "[HIDDEN:user_message]",
} as const;
export const HIDDEN_TOOL_ERROR = "[HIDDEN:tool_error]";
const TRUE = new Set(["1", "true", "yes", "on"]);
const FALSE = new Set(["", "0", "false", "no", "off"]);

const PII_PATTERNS = {
  email: new RegExp(
    String.raw`(?<![\p{L}\p{N}_.%+\-])[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}(?!${WORD})`,
    "gu",
  ),
} as const;
export type PiiPattern = keyof typeof PII_PATTERNS;
const PII_NAMES = Object.keys(PII_PATTERNS) as PiiPattern[];

export interface RedactionOptions {
  /** Categories to withhold: each value becomes a marker such as [HIDDEN:tool_result] */
  hide?: Iterable<HideCategory>;
  /** Names of tools whose arguments, results and errors are withheld, wherever they appear */
  hideTools?: Iterable<string>;
  /** Each client's name with its aliases. Every client gets its own stable placeholder. Needs a key */
  terms?: Readonly<Record<string, Iterable<string>>>;
  /** Your own regular expressions by name. A match becomes [REDACTED:name]; the names are sent, the patterns never */
  patterns?: Readonly<Record<string, RegExp | string>>;
  /** Built-in personal data patterns */
  pii?: Iterable<PiiPattern>;
  /** JSON keys whose values are always masked, in any case */
  fields?: Iterable<string>;
  /** Your own function, run last on the turn about to be sent. If it fails, the turn is skipped, never sent unmasked */
  mask?: (envelope: Envelope) => Envelope | Promise<Envelope>;
  /** The secret of at least 32 bytes that placeholders are keyed with. Without it, EMET_REDACTION_KEY is used */
  key?: string | Uint8Array;
}

export type Counts = Map<string, number>;

export function add(counts: Counts, name: string, count = 1): void {
  if (count) counts.set(name, (counts.get(name) ?? 0) + count);
}

/** Masking rules applied inside your process before a turn is sent. See the README for each option. */
export class Redaction {
  /** Categories this object withholds; the EMET_HIDE_* variables add theirs in configure(), on a copy */
  readonly hide: ReadonlySet<string>;
  readonly hideTools: ReadonlySet<string>;
  /** @internal */
  readonly mask: RedactionOptions["mask"];
  /** @internal */
  readonly key: Buffer | undefined;
  private readonly patterns: ReadonlyMap<string, RegExp>;
  private readonly pii: readonly PiiPattern[];
  private readonly fields: ReadonlySet<string>;
  // Normalized alias to placeholder, and placeholder to the name shown to people
  private readonly placeholders = new Map<string, string>();
  private readonly display = new Map<string, string>();
  private readonly accented = new Map<string, Set<string>>();
  private readonly terms: TermMatcher | undefined;

  constructor(options: RedactionOptions = {}) {
    this.hide = new Set(known(options.hide, "hide", "tool_results", HIDE_CATEGORIES, "hide categories"));
    this.hideTools = new Set(names(options.hideTools, "hideTools", "crm_lookup"));
    const pii = known(options.pii, "pii", "email", PII_NAMES, "pii patterns");
    this.pii = PII_NAMES.filter((name) => pii.includes(name));
    this.patterns = new Map(Object.entries(options.patterns ?? {}).map(([name, rule]) => [name, globalRegex(rule)]));
    this.fields = new Set(names(options.fields, "fields", "account_number").map((field) => field.toLowerCase()));
    if (options.mask !== undefined && typeof options.mask !== "function") throw new TypeError("mask takes a function.");
    this.mask = options.mask;
    const key = options.key ?? ((process.env[REDACTION_KEY_VARIABLE] ?? "").trim() || undefined);
    this.key = typeof key === "string" ? Buffer.from(key, "utf8") : key && Buffer.from(key);
    const terms = Object.entries(options.terms ?? {});
    if (terms.length) this.terms = this.compileTerms(terms);
    const largest = new Map([...this.rules(), "secret", "secret_field", "field"].map((name) => [name, 1e9]));
    if (utf8Length(pythonDumps(this.manifest(largest))) > MANIFEST_MAX_BYTES) {
      throw new TypeError("The pattern names are too long or too many: they are sent with each turn. Shorten them.");
    }
  }

  private compileTerms(terms: [string, Iterable<string>][]): TermMatcher {
    const { key } = this;
    if (!key || key.length < MIN_KEY_BYTES) {
      throw new TypeError(
        `terms needs a key of at least ${MIN_KEY_BYTES} bytes, passed as key or set in ${REDACTION_KEY_VARIABLE}. ` +
          "Keep it secret: anyone holding it can test guesses against the placeholders.",
      );
    }
    const owners = new Map<string, string>();
    const plain = new Set<string>();
    for (const [name, aliases] of terms) {
      const spelled = [name, ...names(aliases, `terms[${JSON.stringify(name)}]`, name)].map(strip).filter(Boolean);
      const [first, second] = spelled;
      if (first === undefined) throw new TypeError("A term needs a name or an alias that is not blank.");
      const placeholder =
        PLACEHOLDER_PREFIX + createHmac("sha256", key).update(name.toLowerCase(), "utf8").digest("hex").slice(0, 12);
      if (this.display.has(placeholder)) {
        throw new TypeError(`Two terms share a placeholder: ${JSON.stringify(name)}. Rename one of them.`);
      }
      this.display.set(placeholder, second ?? first);
      for (const spelling of spelled) {
        const alias = normal(spelling);
        if (!alias) continue;
        const owner = owners.get(alias) ?? name;
        if (owner !== name) {
          throw new TypeError(
            `The alias ${JSON.stringify(alias)} belongs to both ${JSON.stringify(owner)} and ${JSON.stringify(name)}.`,
          );
        }
        owners.set(alias, name);
        this.placeholders.set(alias, placeholder);
        const exact = strict(spelling);
        if (exact === alias) plain.add(alias);
        else this.accented.set(alias, (this.accented.get(alias) ?? new Set()).add(exact));
      }
    }
    for (const alias of plain) this.accented.delete(alias);
    return new TermMatcher(this.placeholders.keys());
  }

  /** Each placeholder and the name it stands for, to show real names in your own app. */
  get placeholderNames(): Record<string, string> {
    return Object.fromEntries(this.display);
  }

  /** The placeholder sent for a term or any of its aliases, or undefined when it is not a term. */
  placeholder(name: string): string | undefined {
    return this.placeholders.get(normal(name));
  }

  /** Puts the real names back into text that came from Emet, such as a report's answer. */
  reveal(text: string): string {
    let out = text;
    for (const [placeholder, name] of this.display) out = out.replaceAll(placeholder, () => name);
    return out;
  }

  /** @internal */
  hides(category: HideCategory): boolean {
    return this.hide.has(category);
  }

  /** @internal */
  masksField(key: string): boolean {
    return this.fields.has(key.toLowerCase());
  }

  /** @internal These rules with more categories hidden; this object is left as it was. */
  hiding(categories: Iterable<HideCategory>): Redaction {
    const combined = Object.create(Redaction.prototype) as Redaction;
    return Object.assign(combined, this, { hide: new Set([...this.hide, ...categories]) });
  }

  /** @internal Applies the customer's patterns, the built-in personal data patterns, then the terms. */
  text(text: string, counts: Counts): string {
    let out = text;
    const rules: Iterable<readonly [string, RegExp]>[] = [
      this.patterns,
      this.pii.map((name) => [name, PII_PATTERNS[name]] as const),
    ];
    for (const group of rules) {
      for (const [name, rule] of group) {
        out = out.replace(rule, () => {
          add(counts, name);
          return `[REDACTED:${name}]`;
        });
      }
    }
    return this.terms ? this.swapTerms(out, this.terms, counts) : out;
  }

  private swapTerms(text: string, terms: TermMatcher, counts: Counts): string {
    let out = "";
    let last = 0;
    for (const [start, end] of terms.find(text)) {
      const placeholder = this.owner(text.slice(start, end));
      if (placeholder === undefined) continue;
      out += text.slice(last, start) + placeholder;
      last = end;
      add(counts, "term");
    }
    return out + text.slice(last);
  }

  /** The placeholder for matched text, undefined when an accented alias's accents are missing. Never throws. */
  private owner(matched: string): string | undefined {
    const alias = normal(matched);
    const forms = this.accented.get(alias);
    if (forms && !forms.has(strict(matched))) return undefined;
    return this.placeholders.get(alias) ?? "[REDACTED:term]";
  }

  private rules(): string[] {
    return [...this.patterns.keys(), ...this.pii, ...(this.terms ? ["term"] : [])].sort(byCodePoint);
  }

  /** @internal What ran on this turn, for Emet to say which checks masking weakened. Never names a term. */
  manifest(counts: Counts, hiddenTools = 0): Record<string, unknown> {
    return {
      version: MANIFEST_VERSION,
      hidden: [...this.hide].sort(byCodePoint),
      hidden_tools: hiddenTools,
      rules: this.rules(),
      fields: this.fields.size,
      counts: Object.fromEntries([...counts].sort(([a], [b]) => byCodePoint(a, b))),
      ...(this.terms ? { placeholder_prefix: PLACEHOLDER_PREFIX } : {}),
      ...(this.mask ? { mask: true } : {}),
    };
  }
}

/** A copy that finds every match: the caller's object keeps its flags and its lastIndex. */
function globalRegex(rule: RegExp | string): RegExp {
  try {
    // Sticky would stop at the first gap between matches
    if (rule instanceof RegExp) return new RegExp(rule.source, `${rule.flags.replace(/[gy]/g, "")}g`);
    return new RegExp(rule, "gu");
  } catch (error) {
    throw new TypeError(`A redaction pattern does not compile: ${(error as Error).message}`);
  }
}

/** A list of names; a bare string would be read one character at a time and mask nothing. */
function names(value: Iterable<string> | undefined, option: string, example: string): string[] {
  if (value === undefined) return [];
  if (typeof value !== "object" || value === null || !(Symbol.iterator in value)) {
    throw new TypeError(`${option} takes a list, such as [${JSON.stringify(example)}].`);
  }
  const list = [...value];
  if (!list.every((name) => typeof name === "string")) throw new TypeError(`${option} takes a list of strings.`);
  return list;
}

function known<T extends string>(
  value: Iterable<string> | undefined,
  option: string,
  example: string,
  allowed: readonly T[],
  what: string,
): T[] {
  const chosen = names(value, option, example);
  const unknown = chosen.filter((name) => !(allowed as readonly string[]).includes(name));
  if (unknown.length) throw new TypeError(`Unknown ${what}: ${unknown.join(", ")}. Use ${allowed.join(", ")}.`);
  return chosen as T[];
}

/**
 * Adds the EMET_HIDE_* switches. The environment can only add hiding, never remove what code hides.
 *
 * An unknown EMET_HIDE_* name, or a value that is neither true nor false, throws, so a typo never silently sends what
 * it meant to hide.
 */
export function fromEnvironment(code: Redaction | undefined): Redaction | undefined {
  const variables = new Map(HIDE_CATEGORIES.map((c) => [HIDE_VARIABLE_PREFIX + c.toUpperCase(), c]));
  for (const variable of Object.keys(process.env).sort()) {
    if (variable.startsWith(HIDE_VARIABLE_PREFIX) && !variables.has(variable)) {
      throw new TypeError(`${variable} is not a hiding variable; they are ${[...variables.keys()].sort().join(", ")}.`);
    }
  }
  const hidden: HideCategory[] = [];
  for (const [variable, category] of variables) {
    const value = (process.env[variable] ?? "").trim().toLowerCase();
    if (TRUE.has(value)) hidden.push(category);
    else if (!FALSE.has(value)) throw new TypeError(`${variable} must be true or false, not ${JSON.stringify(value)}.`);
  }
  if (!hidden.length) return code;
  return code ? code.hiding(hidden) : new Redaction({ hide: hidden });
}
