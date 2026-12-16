/** hide and hideTools: withholds tool data and the user's text in every copy a turn carries. */
import { isObject, pythonStr } from "./json.js";
import { add, type Counts, HIDE_PLACEHOLDERS, type Redaction } from "./masking.js";

export type Message = Record<string, unknown>;
type Hideable = keyof typeof HIDE_PLACEHOLDERS;

export const countHidden = (counts: Counts, category: string): void => add(counts, `hidden:${category}`);
const objects = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isObject) : []);
const idOf = (value: unknown): string => (value ? pythonStr(value) : "");

/** The hiding rules, plus the hidden tools and call ids seen in one turn. */
export class Hiding {
  /** Hidden tools that ran in this turn */
  readonly tools = new Set<string>();
  private readonly calls = new Set<string>();

  constructor(readonly redaction: Redaction) {}

  private named(name: unknown): name is string {
    return typeof name === "string" && this.redaction.hideTools.has(name);
  }

  seeTool(name: unknown, callId: unknown): void {
    if (!this.named(name)) return;
    this.tools.add(name);
    const id = idOf(callId);
    if (id) this.calls.add(id);
  }

  seeMessages(messages: readonly Message[]): void {
    for (const message of messages) {
      for (const part of objects(message.parts)) {
        if (part.type === "tool_call" && part.id) this.seeTool(part.name, part.id);
      }
      for (const call of objects(message.tool_calls)) {
        if (isObject(call.function) && call.id) this.seeTool(call.function.name, call.id);
      }
    }
  }

  /** Whether hideTools names this tool, or the tool this call id belongs to. */
  tool(name: unknown, callId: unknown): boolean {
    return this.named(name) || this.calls.has(idOf(callId));
  }

  /** Whether a tool's error message is hidden: it often quotes the arguments or the result. */
  toolData(name: unknown, callId: unknown): boolean {
    return this.tool(name, callId) || this.redaction.hides("tool_results") || this.redaction.hides("tool_arguments");
  }

  /** Hides tool calls, tool results and the user's text inside model messages, in every known shape. */
  messages(messages: readonly Message[], counts: Counts): void {
    const hides = (category: Hideable) => this.redaction.hides(category);
    const hide = (container: Record<string, unknown>, key: string, category: Hideable) => {
      container[key] = HIDE_PLACEHOLDERS[category];
      countHidden(counts, category);
    };
    for (const message of messages) {
      const { role } = message;
      if (message.content) {
        if (role === "user" && hides("user_messages")) hide(message, "content", "user_messages");
        else if (
          (role === "tool" || role === "function") &&
          (hides("tool_results") || this.tool(message.name, message.tool_call_id))
        ) {
          hide(message, "content", "tool_results");
        }
      }
      const legacy = message.function_call ? [{ function: message.function_call }] : [];
      for (const call of [...objects(message.tool_calls), ...legacy] as Record<string, unknown>[]) {
        const called = call.function;
        if (isObject(called) && "arguments" in called) {
          if (hides("tool_arguments") || this.tool(called.name, call.id)) hide(called, "arguments", "tool_arguments");
        }
      }
      for (const part of objects(message.parts)) {
        const kind = part.type;
        const wholeTool = this.tool(part.name, part.id);
        const hideResult = wholeTool || hides("tool_results");
        const text = (kind === "text" || kind === undefined || kind === null) && Boolean(part.content);
        if (kind === "tool_call" && "arguments" in part && (wholeTool || hides("tool_arguments"))) {
          hide(part, "arguments", "tool_arguments");
        } else if (kind === "tool_call_response" && "response" in part && hideResult) {
          hide(part, "response", "tool_results");
        } else if (text && role === "user" && hides("user_messages")) {
          hide(part, "content", "user_messages");
        } else if (text && role === "tool" && hideResult) {
          hide(part, "content", "tool_results");
        }
      }
    }
  }
}
