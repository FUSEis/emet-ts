/** A stand-in for Emet behind the real fetch path: records each post and answers it. */
import { vi } from "vitest";

export const KEY = "emet_test_key_not_real";

export interface Posted {
  url: string;
  headers: Record<string, string>;
  batch: Record<string, unknown> & { spans: Record<string, unknown>[] };
}

type Answer = (batch: Posted["batch"]) => { status: number; body: unknown };

/** Replaces the global fetch. With no answers, accepts every batch onto one trace. */
export function stubEmet(answers: Answer[] = []): Posted[] {
  const posts: Posted[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const batch = JSON.parse(String(init.body)) as Posted["batch"];
    posts.push({ url, headers: init.headers as Record<string, string>, batch });
    const answer =
      answers.shift() ??
      (() => ({
        status: 202,
        body: { trace: "t-uuid", conversation: "c-uuid", accepted: batch.spans.length, gaps: {} },
      }));
    const { status, body } = answer(batch);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
  return posts;
}
