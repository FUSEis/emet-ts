/** An offline model for the demo: it reads the question, calls the spend tool, and answers from the tool's result. */
import { MockLanguageModelV4 } from "ai/test";

const CHANNELS: Record<string, string> = { search: "paid_search", social: "social", display: "display" };
const usage = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: output, text: output, reasoning: undefined },
});

type Prompt = { role: string; content: string | { type: string; text?: string; output?: unknown }[] }[];

function answer(prompt: Prompt) {
  const last = prompt.at(-1);
  const returned = last?.role === "tool" && Array.isArray(last.content) ? last.content[0] : undefined;
  if (returned) {
    const output = (returned.output as { value?: { channel?: string; spend?: number } } | undefined)?.value;
    const text =
      output?.spend !== undefined
        ? `Last month's ${String(output.channel).replace("_", " ")} spend was $${output.spend.toLocaleString("en-US", { minimumFractionDigits: 2 })}.`
        : "I could not find that channel.";
    return {
      content: [{ type: "text" as const, text }],
      finishReason: { unified: "stop" as const, raw: "stop" },
      usage: usage(180, 16),
      warnings: [],
    };
  }
  const question = prompt
    .filter((message) => message.role === "user")
    .flatMap((message) =>
      typeof message.content === "string" ? [message.content] : message.content.map((p) => p.text ?? ""),
    )
    .join(" ")
    .toLowerCase();
  const channel = Object.entries(CHANNELS).find(([word]) => question.includes(word))?.[1] ?? "paid_search";
  return {
    content: [
      {
        type: "tool-call" as const,
        toolCallId: `call-${Date.now()}`,
        toolName: "getSpend",
        input: JSON.stringify({ channel }),
      },
    ],
    finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
    usage: usage(120, 12),
    warnings: [],
  };
}

export const scriptedModel = () =>
  new MockLanguageModelV4({
    provider: "scripted",
    modelId: "scripted-demo-model",
    doGenerate: async ({ prompt }) => answer(prompt as unknown as Prompt),
  });
