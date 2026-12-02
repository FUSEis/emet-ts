import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type DeliveryResult, newResult } from "../src/delivery.js";
import { canonicalUuid, Reports, reportResult } from "../src/report.js";
import type { Reply } from "../src/transport.js";
import { type TurnInfo, turn } from "../src/turn.js";
import { VERSION } from "../src/version.js";
import { timeoutError } from "./support/http.js";

const KEY = "emet_test_key_not_real";
const TRACE = "11111111-1111-1111-1111-111111111111";
const URL = `https://app.emet.so/api/v1/traces/${TRACE}/report/`;

/** An annotated answer as Emet returns it, with every value synthetic. */
function document(status = "flagged", extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    report: {
      id: "R-1",
      uuid: "33333333-3333-3333-3333-333333333333",
      revision: 1,
      status,
      status_text: status,
      checked_at: "2026-11-18T10:00:00+00:00",
      digest: "d".repeat(64),
    },
    trace_id: "abc-root",
    conversation_id: "thread-1",
    environment: "",
    answer: { text: "Spend was $40.", sha256: "a".repeat(64) },
    counts: { claims: 1, verified: 0, clarified: 0, disputed: 1, corrected: 0, unchecked: 0 },
    claims: [
      {
        id: "44444444-4444-4444-4444-444444444444",
        sequence: 1,
        text: "Spend was $40.",
        verdict: "disputed",
        verdict_text: "Disputed",
        reason: "The tool returned 30.",
        clarification: "",
        correction: "",
        ranges: [
          { kind: "passage", start: 0, end: 14 },
          { kind: "figure", start: 10, end: 13 },
        ],
      },
    ],
    ...extra,
  };
}

const ready = (status = "flagged", extra: Record<string, unknown> = {}): Reply => ({
  status: 200,
  headers: { "cache-control": "no-store" },
  body: JSON.stringify(document(status, extra)),
});
const pending = (retryAfter: string | null = "5"): Reply => ({
  status: 202,
  headers: retryAfter === null ? {} : { "retry-after": retryAfter },
  body: '{"status": "pending", "retry_after": 5}',
});
const failure = (status: number, code = ""): Reply => ({
  status,
  headers: {},
  body: JSON.stringify(code ? { error: "x", code, status_code: status } : {}),
});
const reply = (status: number, body: string): Reply => ({ status, headers: {}, body });
const info = (id = 7): TurnInfo => ({ id, tenantRef: "team", conversationId: "thread-1", user: null });
const sent = (trace = TRACE): DeliveryResult => ({ ...newResult("sent", "", "abc-root"), trace });
const unreachable = () => new TypeError("fetch failed");

type Step = Reply | Error | ((emet: FakeEmet) => Reply);

/** Answers each read with the next scripted step, the last one forever, and keeps a clock that only moves when told. */
class FakeEmet {
  now = 0;
  urls: string[] = [];
  headers: Record<string, string>[] = [];
  timeouts: number[] = [];
  slept: number[] = [];
  onSleep: () => void = () => {};

  constructor(private readonly steps: Step[]) {}

  get = async (url: string, headers: Record<string, string>, timeoutMs: number): Promise<Reply> => {
    this.urls.push(url);
    this.headers.push(headers);
    this.timeouts.push(timeoutMs);
    const step = (this.steps.length > 1 ? this.steps.shift() : this.steps[0]) as Step;
    if (step instanceof Error) {
      if (step.name === "TimeoutError") this.now += timeoutMs;
      throw step;
    }
    return typeof step === "function" ? step(this) : step;
  };

  sleep = async (ms: number): Promise<void> => {
    this.slept.push(ms);
    this.now += ms;
    this.onSleep();
  };

  reports(options: { maxRemembered?: number } = {}): Reports {
    return new Reports("https://app.emet.so", KEY, {
      get: this.get,
      clock: () => this.now,
      sleep: this.sleep,
      ...options,
    });
  }
}

let warn: { mock: { calls: unknown[][] } };
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());
const warnings = () => warn.mock.calls.map((call) => String(call[0]));

describe("reading a report", () => {
  test("a finished report comes back as Emet sent it", async () => {
    const emet = new FakeEmet([ready("flagged", { added_later: { by: "Emet" } })]);
    const result = await emet.reports().read(TRACE, 30_000);
    expect([result.status, result.reason, result.trace]).toEqual(["ready", "", TRACE]);
    // The document is not re-modelled, so a field Emet adds later is kept
    expect(result.document).toEqual(document("flagged", { added_later: { by: "Emet" } }));
    expect(result.flagged).toBe(true);
    expect(emet.urls).toEqual([URL]);
    expect(emet.headers[0]).toEqual({
      Authorization: `Bearer ${KEY}`,
      Accept: "application/json",
      "User-Agent": `emet-sdk-js/${VERSION}`,
    });
    expect(emet.slept).toEqual([]);
  });

  // The last one is a status this SDK has never heard of: Emet may add one
  test.each(["clarified", "clear", "unchecked", "nothing", "added_later"])(
    "only a flagged report reads flagged: %s",
    async (status) => {
      const result = await new FakeEmet([ready(status)]).reports().read(TRACE, 30_000);
      expect([result.status, result.flagged]).toEqual(["ready", false]);
    },
  );

  test.each([{ report: "flagged" }, { report: { status: ["flagged"] } }, { version: 2 }])(
    "flagged is false for a document it cannot read: %j",
    (body) => {
      expect(reportResult("ready", "", "", body).flagged).toBe(false);
      expect(reportResult("not_ready").flagged).toBe(false);
    },
  );

  test("it waits as long as Emet asks, then returns the report", async () => {
    const emet = new FakeEmet([pending("5"), pending("7"), ready()]);
    const result = await emet.reports().read(TRACE, 60_000);
    expect([result.status, result.flagged]).toEqual(["ready", true]);
    expect(emet.slept).toEqual([5000, 7000]);
    expect(emet.urls).toHaveLength(3);
  });

  test.each([
    [null, 5000],
    ["soon", 5000],
    ["nan", 5000],
    ["0", 1000],
    ["-3", 1000],
    ["2.5", 2500],
    // A date without a zone names no moment
    ["Wed, 21 Oct 2015 07:28:00 -0000", 5000],
  ])("an odd retry-after (%j) still gives a sane wait", async (header, waited) => {
    const emet = new FakeEmet([pending(header), ready()]);
    expect((await emet.reports().read(TRACE, 60_000)).status).toBe("ready");
    expect(emet.slept).toEqual([waited]);
  });

  test("a retry-after given as a date is waited for", async () => {
    const later = new Date(Date.now() + 30_000).toUTCString();
    const emet = new FakeEmet([pending(later), ready()]);
    expect((await emet.reports().read(TRACE, 60_000)).status).toBe("ready");
    expect(emet.slept[0]).toBeGreaterThan(25_000);
    expect(emet.slept[0]).toBeLessThanOrEqual(30_000);
  });

  test("a retry-after date already past waits the least", async () => {
    const emet = new FakeEmet([pending("Wed, 21 Oct 2015 07:28:00 GMT"), ready()]);
    expect((await emet.reports().read(TRACE, 60_000)).status).toBe("ready");
    expect(emet.slept).toEqual([1000]);
  });

  test("it stops at the caller's budget", async () => {
    const emet = new FakeEmet([pending("5")]);
    const result = await emet.reports().read(TRACE, 12_000);
    expect([result.status, result.reason, result.trace, result.document]).toEqual(["not_ready", "", TRACE, null]);
    // Asked at 0, 5 and 10 seconds; the next wait would end past 12
    expect(emet.slept).toEqual([5000, 5000]);
    expect(emet.urls).toHaveLength(3);
    expect(emet.now).toBe(10_000);
  });

  test.each([0, -5, Number.NaN])("no budget (%s) asks once", async (timeout) => {
    const emet = new FakeEmet([pending("5")]);
    expect((await emet.reports().read(TRACE, timeout)).status).toBe("not_ready");
    expect([emet.urls.length, emet.slept, emet.timeouts]).toEqual([1, [], [1000]]);
  });

  test.each([
    [failure(404, "not_assessed"), "not_assessed", ""],
    [failure(404, "failed"), "failed", ""],
    [failure(404, "not_found"), "not_found", ""],
    [failure(404), "not_found", ""],
    [failure(404, "elsewhere"), "not_found", "elsewhere"],
    [failure(403, "authentication_failed"), "refused", "authentication_failed"],
    [failure(401), "refused", ""],
    [failure(429, "throttled"), "rate_limited", ""],
    [failure(302), "unavailable", "unexpected_response"],
    [failure(400, "invalid"), "unavailable", "unexpected_response"],
    [reply(200, "not json"), "unavailable", "unexpected_response"],
    [reply(200, "[1, 2]"), "unavailable", "unexpected_response"],
    [reply(200, "�"), "unavailable", "unexpected_response"],
    // A 200 that is no report, such as a proxy's own page, must not read as a clear turn
    [reply(200, '{"ok": true}'), "unavailable", "unexpected_response"],
    [reply(200, '{"status": "pending"}'), "unavailable", "unexpected_response"],
    [reply(200, '{"report": "flagged"}'), "unavailable", "unexpected_response"],
    [reply(200, '{"report": {"status": 3}}'), "unavailable", "unexpected_response"],
    [reply(200, '{"report": {"status": ""}}'), "unavailable", "unexpected_response"],
  ])("every other answer is a plain result: %j", async (answer, status, reason) => {
    const emet = new FakeEmet([answer]);
    const result = await emet.reports().read(TRACE, 60_000);
    expect([result.status, result.reason, result.trace]).toEqual([status, reason, TRACE]);
    expect([result.document, result.flagged]).toEqual([null, false]);
    expect([emet.urls.length, emet.slept]).toEqual([1, []]);
  });

  test.each([
    ["server errors", [failure(500), failure(503)], "server_error", 2],
    ["timeouts", [timeoutError(), timeoutError()], "timeout", 2],
    ["refused", [unreachable()], "unreachable", 1],
  ] as const)("a network or server error is a result, not an exception: %s", async (_name, steps, reason, asked) => {
    const emet = new FakeEmet([...steps, ready()]);
    const result = await emet.reports().read(TRACE, 60_000);
    expect([result.status, result.reason, result.trace]).toEqual(["unavailable", reason, TRACE]);
    expect(emet.urls).toHaveLength(asked);
  });

  test("one retry recovers a server error or a timeout", async () => {
    const emet = new FakeEmet([failure(502), pending("5"), timeoutError(), ready()]);
    expect((await emet.reports().read(TRACE, 60_000)).status).toBe("ready");
    expect(emet.slept).toEqual([500, 5000]);
    // Each request gets at most 8 seconds
    expect(emet.timeouts).toEqual([8000, 8000, 8000, 8000]);
  });

  test("no retry when the budget is spent", async () => {
    const emet = new FakeEmet([
      (fake) => {
        fake.now += 9500;
        return failure(500);
      },
      ready(),
    ]);
    const result = await emet.reports().read(TRACE, 10_000);
    expect([result.status, result.reason, emet.urls.length]).toEqual(["unavailable", "server_error", 1]);
  });

  test("a request never gets more time than the budget has left", async () => {
    const emet = new FakeEmet([pending("5"), ready()]);
    await emet.reports().read(TRACE, 7000);
    expect(emet.timeouts).toEqual([7000, 2000]);
  });

  test.each([
    [5000, [5000]],
    [5500, [5500]],
    [6000, [6000, 1000]],
  ])("no request starts with under a second of budget left: %s", async (budget, timeouts) => {
    const emet = new FakeEmet([pending("5")]);
    const result = await emet.reports().read(TRACE, budget);
    expect([result.status, result.trace]).toEqual(["not_ready", TRACE]);
    // A wait that would leave the next request less than a second is not started
    expect(emet.timeouts).toEqual(timeouts);
    expect(emet.now).toBeLessThanOrEqual(budget);
  });

  test("a budget under a second still asks once and gives the request a second", async () => {
    const emet = new FakeEmet([ready()]);
    expect((await emet.reports().read(TRACE, 200)).status).toBe("ready");
    expect(emet.timeouts).toEqual([1000]);
  });

  test("a timeout that is not a number is refused", async () => {
    await expect(new FakeEmet([ready()]).reports().read(TRACE, "soon" as never)).rejects.toThrow(TypeError);
  });

  test("an error that is not the network's passes up, for report() to catch", async () => {
    await expect(new FakeEmet([new Error("boom")]).reports().read(TRACE, 0)).rejects.toThrow("boom");
  });
});

describe("trace ids", () => {
  test.each([TRACE.toUpperCase(), `  ${TRACE} `, TRACE.replaceAll("-", ""), `{${TRACE}}`, `urn:uuid:${TRACE}`])(
    "the trace id is sent in one form: %s",
    async (trace) => {
      const emet = new FakeEmet([ready()]);
      expect((await emet.reports().read(trace, 0)).trace).toBe(TRACE);
      expect(emet.urls).toEqual([URL]);
    },
  );

  test.each([
    ["", "not_sent", "no_trace"],
    [null, "not_sent", "no_trace"],
    [7, "not_sent", "no_trace"],
    ["abc-root", "not_found", ""],
    [`${TRACE}/../../users`, "not_found", ""],
  ])("a value that is no trace id never reaches Emet: %j", async (trace, status, reason) => {
    const emet = new FakeEmet([ready()]);
    const result = await emet.reports().read(trace, 30_000);
    expect([result.status, result.reason, emet.urls]).toEqual([status, reason, []]);
  });

  test("canonicalUuid refuses what Python's UUID() refuses", () => {
    expect(canonicalUuid(`${TRACE}0`)).toBeUndefined();
    expect(canonicalUuid("g".repeat(32))).toBeUndefined();
  });
});

describe("turns", () => {
  test("a turn reads the trace its send landed on", async () => {
    const emet = new FakeEmet([ready()]);
    const reports = emet.reports();
    reports.record(7, sent());
    const result = await reports.read(info(), 30_000);
    expect([result.status, result.trace, emet.urls]).toEqual(["ready", TRACE, [URL]]);
  });

  test("it waits for a turn that is still being sent", async () => {
    const emet = new FakeEmet([ready()]);
    const reports = emet.reports();
    emet.onSleep = () => {
      if (emet.slept.length === 3) reports.record(7, sent());
    };
    expect((await reports.read(info(), 30_000)).status).toBe("ready");
    expect(emet.slept).toEqual([50, 50, 50]);
  });

  test("a turn never sent in time is not ready", async () => {
    const emet = new FakeEmet([ready()]);
    const result = await emet.reports().read(info(), 200);
    expect([result.status, result.reason, result.trace]).toEqual(["not_ready", "still_sending", ""]);
    expect(emet.urls).toEqual([]);
    expect(emet.now).toBeCloseTo(200);
  });

  test("a last wait shorter than the poll still finds the turn", async () => {
    const emet = new FakeEmet([ready()]);
    const reports = emet.reports();
    emet.onSleep = () => {
      if (emet.slept.length === 2) reports.record(7, sent());
    };
    const result = await reports.read(info(), 80);
    expect(emet.slept).toEqual([50, 30]);
    // The budget is spent, so nothing is asked, but the caller gets the trace to ask about later
    expect([result.status, result.reason, result.trace, emet.urls]).toEqual(["not_ready", "", TRACE, []]);
  });

  test("a turn sent with budget left is asked about", async () => {
    const emet = new FakeEmet([ready()]);
    const reports = emet.reports();
    emet.onSleep = () => reports.record(7, sent());
    expect((await reports.read(info(), 80)).status).toBe("ready");
    expect(emet.slept).toEqual([50]);
  });

  test.each([
    [newResult("skipped", "no_spans"), "not_sent", "no_spans"],
    [newResult("stopped", "http_4xx"), "not_sent", "http_4xx"],
    [null, "not_sent", "sdk_error"],
    [sent(""), "not_sent", "no_trace"],
    [sent("t-uuid"), "not_found", ""],
  ])("a turn that left no trace says why: %#", async (delivery, status, reason) => {
    const emet = new FakeEmet([ready()]);
    const reports = emet.reports();
    reports.record(7, delivery);
    const result = await reports.read(info(), 30_000);
    expect([result.status, result.reason, emet.urls, emet.slept]).toEqual([status, reason, [], []]);
  });

  test("a turn stopped part way is still asked about", async () => {
    const emet = new FakeEmet([failure(404, "not_assessed")]);
    const reports = emet.reports();
    reports.record(7, { ...newResult("stopped", "timeout"), trace: TRACE });
    expect((await reports.read(info(), 30_000)).status).toBe("not_assessed");
  });

  test("asking inside the turn callback answers at once", async () => {
    const emet = new FakeEmet([ready()]);
    const reports = emet.reports();
    const result = await turn({ tenantRef: "team", conversationId: "thread-1" }, (sentTurn) =>
      reports.read(sentTurn, 30_000),
    );
    expect([result.status, result.reason, emet.slept, emet.urls]).toEqual(["not_sent", "turn_still_open", [], []]);
  });

  test("work started inside a callback does not see it open after it closed", async () => {
    const emet = new FakeEmet([ready()]);
    const reports = emet.reports();
    let close = () => {};
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    let later: Promise<unknown> = Promise.resolve();
    const handle = await turn({ tenantRef: "team", conversationId: "thread-1" }, async (sentTurn) => {
      // The work keeps the turn as its current one, after the callback has finished
      later = closed.then(() => reports.read(sentTurn, 0));
      return sentTurn;
    });
    close();
    const result = (await later) as Awaited<ReturnType<Reports["read"]>>;
    expect([result.status, result.reason]).toEqual(["not_ready", "still_sending"]);
    reports.record(handle.id, sent());
    expect((await reports.read(handle, 0)).status).toBe("ready");
  });

  test("a callback that threw is closed too", async () => {
    const reports = new FakeEmet([ready()]).reports();
    let handle: TurnInfo | undefined;
    await expect(
      turn({ tenantRef: "team", conversationId: "thread-1" }, async (sentTurn) => {
        handle = sentTurn;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect((await reports.read(handle, 0)).reason).toBe("still_sending");
  });

  test("only the latest turns are remembered", async () => {
    const emet = new FakeEmet([ready()]);
    const reports = emet.reports({ maxRemembered: 2 });
    for (const id of [1, 2, 3]) reports.record(id, sent());
    expect([...reports.sent.keys()]).toEqual([2, 3]);
    expect((await reports.read(info(1), 0)).reason).toBe("still_sending");
    expect((await reports.read(info(3), 0)).status).toBe("ready");
  });
});

describe("logging", () => {
  test("a problem is logged when it changes, and never with the key", async () => {
    const emet = new FakeEmet([
      failure(403, "authentication_failed"),
      failure(403, "authentication_failed"),
      ready(),
      failure(429),
      failure(429),
    ]);
    const reports = emet.reports();
    const statuses: string[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await reports.read(TRACE, 0)).status);
    expect(statuses).toEqual(["refused", "refused", "ready", "rate_limited", "rate_limited"]);
    expect(warnings()).toEqual([
      "Emet could not return a report: refused (authentication_failed)",
      "Emet could not return a report: rate_limited",
    ]);
    // Nothing from the document is logged either
    expect(warnings().join("\n")).not.toMatch(new RegExp(`${KEY}|Spend`));
  });

  test("a problem that returns after a good read is logged again", async () => {
    const reports = new FakeEmet([failure(429), ready(), failure(429)]).reports();
    for (let i = 0; i < 3; i++) await reports.read(TRACE, 0);
    expect(warnings().filter((line) => line.includes("rate_limited"))).toHaveLength(2);
  });

  test("an outcome that is no fault is not logged", async () => {
    const reports = new FakeEmet([
      pending(),
      failure(404, "not_assessed"),
      failure(404, "failed"),
      failure(404, "not_found"),
    ]).reports();
    for (let i = 0; i < 4; i++) await reports.read(TRACE, 0);
    expect(warnings()).toEqual([]);
  });
});
