/** A stand-in for Emet behind the real fetch path: records each post and answers it. */
import { vi } from "vitest";

export const KEY = "emet_test_key_not_real";

export interface Posted {
  url: string;
  headers: Record<string, string>;
  batch: Record<string, unknown> & { spans: Record<string, unknown>[] };
}

type Answer = (batch: Posted["batch"]) => { status: number; body: unknown };
export type ReadAnswer = { status: number; body: unknown } | Error;

/**
 * Replaces the global fetch. With no answers, accepts every batch onto one trace. Report reads (GET) are recorded in
 * reads and answered from readAnswers.
 */
export function stubEmet(
  answers: Answer[] = [],
  {
    readAnswers = [],
    reads = [],
    trace = "t-uuid",
  }: { readAnswers?: ReadAnswer[]; reads?: Posted[]; trace?: string } = {},
): Posted[] {
  const posts: Posted[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.method === "GET") {
      reads.push({ url, headers: init.headers as Record<string, string>, batch: { spans: [] } });
      const read = readAnswers.shift() ?? { status: 500, body: {} };
      if (read instanceof Error) throw read;
      return new Response(JSON.stringify(read.body), { status: read.status });
    }
    const batch = JSON.parse(String(init.body)) as Posted["batch"];
    posts.push({ url, headers: init.headers as Record<string, string>, batch });
    const answer =
      answers.shift() ??
      (() => ({
        status: 202,
        body: { trace, conversation: "c-uuid", accepted: batch.spans.length, gaps: {} },
      }));
    const { status, body } = answer(batch);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
  return posts;
}
