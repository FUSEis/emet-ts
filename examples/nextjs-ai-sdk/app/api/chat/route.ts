import { generateText, stepCountIs, tool } from "ai";
import { flush, turn } from "emet-sdk";
import { after } from "next/server";
import { z } from "zod";
import { CHANNEL_SPEND, DAILY_SPEND, USERS } from "@/lib/data";
import { scriptedModel } from "@/lib/scripted-model";

// An offline model that calls the spend tool and answers from it. Swap in a real model, such as openai("gpt-5")
const model = scriptedModel();

const tools = {
  getSpend: tool({
    description: "Returns last month's spend for a channel: paid_search, social or display.",
    inputSchema: z.object({ channel: z.string() }),
    execute: async ({ channel }) => ({ channel, currency: "USD", spend: CHANNEL_SPEND[channel] ?? 0 }),
  }),
  getDailySpend: tool({
    description: "Returns the last seven days of spend for a channel.",
    inputSchema: z.object({ channel: z.string() }),
    execute: async ({ channel }) => DAILY_SPEND[channel] ?? [],
  }),
};

/**
 * Stands in for real auth. A real app checks a session or token here; this demo trusts the header and only looks the
 * user up in its own records, so never copy it as an auth pattern.
 */
function currentUser(request: Request) {
  const email = request.headers.get("x-demo-user") ?? "";
  const user = USERS[email];
  return user ? { email, team: user.team } : undefined;
}

export async function POST(request: Request) {
  const user = currentUser(request);
  if (!user) return Response.json({ detail: "unknown user" }, { status: 401 });
  const { message, thread_id: threadId } = (await request.json()) as { message: string; thread_id: string };

  // Runs once the response has been sent, before the function may be frozen: sends the finished turn
  after(() => flush());
  // Every value comes from the server: the Team from its own records, the user from auth, the thread from its store
  return turn({ tenantRef: user.team, conversationId: threadId, user: user.email }, async () => {
    const result = await generateText({
      model,
      system: "You answer questions about marketing spend. Use the tools; never guess a number.",
      tools,
      stopWhen: stepCountIs(3),
      prompt: message,
    });
    return Response.json({ answer: result.text });
  });
}
