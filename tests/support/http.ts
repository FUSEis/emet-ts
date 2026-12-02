/** A scripted Emet for transport tests, and a real local HTTP server for the fetch paths. */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Reply, Sender } from "../../src/transport.js";

export const KEY = "emet_test_key_not_real";

export function accepted(spans: number, extra: Record<string, unknown> = {}): Reply {
  const body = {
    trace: "11111111-1111-1111-1111-111111111111",
    conversation: "22222222-2222-2222-2222-222222222222",
    accepted: spans,
    late: false,
    unattributed: false,
    gaps: { missing_tool_arguments: [], missing_tool_results: [], conflicting_final_outputs: [] },
    ...extra,
  };
  return { status: 202, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export function failure(status: number, code = "", headers: Record<string, string> = {}): Reply {
  const body = code ? { error: "x", code, status_code: status, details: {} } : {};
  return { status, headers, body: JSON.stringify(body) };
}

export const timeoutError = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

type Step = Reply | Error | ((emet: FakeEmet, batch: Record<string, unknown>) => Reply);

/** Answers each post with the next scripted step, and keeps a clock that only moves when told. */
export class FakeEmet {
  now = 0;
  posts: Record<string, unknown>[] = [];
  timeouts: number[] = [];
  headers: Record<string, string>[] = [];
  slept: number[] = [];

  constructor(private readonly steps: Step[] = []) {}

  post = async (url: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<Reply> => {
    if (url !== "https://app.emet.so/api/v1/traces/") throw new Error(`unexpected url ${url}`);
    const batch = JSON.parse(body) as Record<string, unknown>;
    this.posts.push(batch);
    this.timeouts.push(timeoutMs);
    this.headers.push(headers);
    const step = this.steps.shift() ?? accepted((batch.spans as unknown[]).length);
    if (step instanceof Error) {
      if (step.name === "TimeoutError") this.now += timeoutMs;
      throw step;
    }
    return typeof step === "function" ? step(this, batch) : step;
  };

  sleep = async (ms: number): Promise<void> => {
    this.slept.push(ms);
    this.now += ms;
  };

  sender(): Sender {
    return new Sender("https://app.emet.so", KEY, { post: this.post, clock: () => this.now, sleep: this.sleep });
  }
}

export interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A real HTTP server on this machine that answers each request with the next scripted answer. */
export async function localEmet(): Promise<{
  origin: string;
  answers: [number, Record<string, string>, string][];
  seen: Seen[];
  close: () => Promise<void>;
}> {
  const answers: [number, Record<string, string>, string][] = [];
  const seen: Seen[] = [];
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      seen.push({ method: request.method ?? "", path: request.url ?? "", headers: request.headers, body });
      const [status, headers, answer] = answers.shift() ?? [500, {}, ""];
      // Status 0 never answers, for timeouts
      if (status === 0) return;
      response.writeHead(status, headers);
      response.end(answer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    answers,
    seen,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A port nothing listens on. */
export async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
