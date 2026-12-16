/** Finds the customer's names in text, whatever their case, accents and joins, as emet-py's regular expression does. */
import { codePoints } from "./ids.js";
import { SPACE_CHARS, WORD } from "./redact.js";

// Python's [^\W\d_]: a letter, or a number that is not a decimal digit
const LETTER = /^[\p{L}\p{Nl}\p{No}]/u;
const DIGIT = /^\p{Nd}/u;
const WORD_CHARACTER = new RegExp(`^${WORD}`, "u");
const GAP_TEXT = new RegExp(`(?:[${SPACE_CHARS}\\-_.]|%20)+`, "gu");
// biome-ignore lint/suspicious/noControlCharactersInRegex: the whole ASCII range
const ASCII = /^[\x00-\x7f]*$/;

const EDGE_SPACES = new RegExp(`^[${SPACE_CHARS}]+|[${SPACE_CHARS}]+$`, "gu");
export const strip = (text: string): string => text.replace(EDGE_SPACES, "");
const characterAt = (text: string, index: number): string => {
  const point = text.codePointAt(index);
  return point === undefined ? "" : String.fromCodePoint(point);
};

const MARK = /^\p{M}$/u;
const combining = new Map<string, boolean>();

/**
 * Python's unicodedata.combining(c) != 0. JavaScript has no such property, but normalization sorts marks by it:
 * a mark of class 0 stays after U+0345, whose class is the highest there is, and any other moves in front of it.
 */
function isCombining(character: string): boolean {
  if (character < "\u0300" || !MARK.test(character)) return false;
  let found = combining.get(character);
  if (found === undefined) {
    found = `aͅ${character}`.normalize("NFD").endsWith("ͅ");
    combining.set(character, found);
  }
  return found;
}

// Where uppercasing and then lowercasing is not Python's casefold(): the dotless i, which has no fold of its own, and
// the capital sharp s, which is its own uppercase
const CASEFOLD_EXCEPTIONS = new Map([
  ["\u0131", "\u0131"],
  ["\u1e9e", "ss"],
]);

/** Python's str.casefold() for one character. Uppercasing first turns ß into ss and ſ into s. */
const casefold = (character: string): string =>
  CASEFOLD_EXCEPTIONS.get(character) ?? character.toUpperCase().toLowerCase();

const folds = new Map<string, string>();

/** One character with its case and accents folded. */
function foldCharacter(character: string): string {
  let fold = folds.get(character);
  if (fold === undefined) {
    fold = Array.from(casefold(character).normalize("NFKD"))
      .filter((c) => !isCombining(c))
      .join("")
      .replaceAll("ı", "i")
      .replaceAll("’", "'");
    folds.set(character, fold);
  }
  return fold;
}

const words = (text: string): string => text.replace(GAP_TEXT, " ").replace(/^ | $/g, "");

/** A name as it is matched: case and accents folded, its words joined by single spaces. */
export const normal = (name: string): string => words(Array.from(name, foldCharacter).join(""));

/** Like normal(), but keeps accents. */
export const strict = (name: string): string =>
  words(Array.from(name, casefold).join("").normalize("NFC").replaceAll("’", "'"));

/** Text folded for matching and, unless it is ASCII, where each folded unit's character starts and ends in it. */
function foldedWithOffsets(text: string): { folded: string; starts?: number[]; ends?: number[] } {
  if (ASCII.test(text)) return { folded: text.toLowerCase() };
  const starts: number[] = [];
  const ends: number[] = [];
  let folded = "";
  let position = 0;
  for (const character of text) {
    const fold = foldCharacter(character);
    const end = position + character.length;
    for (let unit = 0; unit < fold.length; unit++) {
      starts.push(position);
      ends.push(end);
    }
    folded += fold;
    position = end;
  }
  return { folded, starts, ends };
}

interface Alias {
  words: readonly string[];
  rank: number;
  /** A name that starts or ends with a digit is not part of a longer number */
  digitBefore: boolean;
  digitAfter: boolean;
}

/**
 * Finds every alias in a text, the longest first where several start. One expression over thousands of names tries
 * each of them at every position, which would hold up the app's event loop, so names are looked up by their first word.
 */
export class TermMatcher {
  private readonly byFirstWord = new Map<string, Alias[]>();
  private readonly firstCharacters = new Set<string>();
  private readonly lengths: readonly number[];

  /** aliases are normal() forms. */
  constructor(aliases: Iterable<string>) {
    const ordered = [...aliases].sort((a, b) => codePoints(b) - codePoints(a));
    for (const [rank, alias] of ordered.entries()) {
      const words = alias.split(" ");
      const word = words[0] ?? "";
      const entry = { words, rank, digitBefore: DIGIT.test(alias), digitAfter: DIGIT.test(characterBefore(alias)) };
      const group = this.byFirstWord.get(word);
      if (group) group.push(entry);
      else this.byFirstWord.set(word, [entry]);
      this.firstCharacters.add(word.charAt(0));
    }
    this.lengths = [...new Set([...this.byFirstWord.keys()].map((word) => word.length))];
  }

  /** Where each name starts and ends in text, in order and never overlapping. */
  *find(text: string): Generator<[start: number, end: number]> {
    const { folded, starts, ends } = foldedWithOffsets(text);
    for (let position = 0; position < folded.length; ) {
      const end = this.matchAt(folded, position);
      if (end === undefined) {
        position++;
        continue;
      }
      if (starts && ends) yield [starts[position] ?? 0, withMarks(text, ends[end - 1] ?? text.length)];
      else yield [position, end];
      position = end;
    }
  }

  /** Where the longest name that starts at position ends, or undefined when none does. */
  private matchAt(folded: string, position: number): number | undefined {
    if (!this.firstCharacters.has(folded.charAt(position))) return undefined;
    const before = characterBefore(folded, position);
    // A name starts after anything but a letter, or after an escape such as \n left in text that is not JSON
    const escaped = folded.charAt(position - 2) === "\\" && "nrtbf".includes(before);
    if (before && LETTER.test(before) && !escaped) return undefined;
    let best: { end: number; rank: number } | undefined;
    for (const length of this.lengths) {
      for (const alias of this.byFirstWord.get(folded.slice(position, position + length)) ?? []) {
        // Each group is in order of rank, so its first match is its best
        if (best && alias.rank > best.rank) break;
        if (alias.digitBefore && DIGIT.test(before)) continue;
        const end = endOf(alias, folded, position);
        if (end === undefined) continue;
        best = { end, rank: alias.rank };
        break;
      }
    }
    return best?.end;
  }
}

function endOf(alias: Alias, folded: string, position: number): number | undefined {
  let end = position;
  for (const [index, word] of alias.words.entries()) {
    if (index) {
      const next = pastGap(folded, end);
      if (next === end) return undefined;
      end = next;
    }
    if (!folded.startsWith(word, end)) return undefined;
    end += word.length;
  }
  const after = characterAt(folded, end);
  return LETTER.test(after) || (alias.digitAfter && DIGIT.test(after)) ? undefined : end;
}

/** Past what may join the words of a name inside one token. A dot joins only when a word follows: never a sentence. */
function pastGap(folded: string, position: number): number {
  let end = position;
  for (;;) {
    const character = folded.charAt(end);
    if (character && " \t-_".includes(character)) end++;
    else if (folded.startsWith("%20", end)) end += 3;
    else if (character === "." && WORD_CHARACTER.test(characterAt(folded, end + 1))) end++;
    else return end;
  }
}

/** The character that ends at index, whole when it is a surrogate pair. */
function characterBefore(text: string, index = text.length): string {
  const pair = text.slice(Math.max(0, index - 2), index);
  return (pair.codePointAt(0) ?? 0) > 0xffff ? pair : pair.slice(-1);
}

/** The end of a name, past accents written as their own characters after its last letter. */
function withMarks(text: string, end: number): number {
  let last = end;
  for (let next = characterAt(text, last); next && isCombining(next); next = characterAt(text, last)) {
    last += next.length;
  }
  return last;
}
