import { readFileSync } from "node:fs";
import { SpanStatusCode } from "@opentelemetry/api";
import { afterEach, describe, expect, test, vi } from "vitest";
import { buildEnvelope, type Envelope } from "../src/envelope.js";
import { parseJson, pythonDumps, utf8Length } from "../src/json.js";
import { fromEnvironment, type HideCategory, Redaction, type RedactionOptions } from "../src/masking.js";
import { Scrubber } from "../src/redact.js";
import { fixturePath, loadFixture } from "./support/fixtures.js";
import { op, span, turnOf } from "./support/spans.js";

const KEY = "k".repeat(32);
const TERMS = { acme: ["Acme", "Acme Corp", "ACME"], globex: ["Globex", "Globex Inc"] };
const masked = (text: string, rules: RedactionOptions) => new Redaction({ key: KEY, ...rules }).text(text, new Map());
const fromFixture = (name: string, redaction?: Redaction, serviceName?: string): Envelope => {
  const { turn, spans } = loadFixture(name);
  return buildEnvelope({ info: { id: 1, ...turn }, spans, droppedSpans: 0, skipped: "" }, [], redaction, serviceName);
};
const toolTurn = (rules?: RedactionOptions) =>
  fromFixture("pydantic_ai_tool_turn", rules && new Redaction({ key: KEY, ...rules }));
type Manifest = { counts: Record<string, number>; rules: string[]; hidden: string[] } & Record<string, unknown>;
const manifestOf = (envelope: Envelope) =>
  envelope.spans.find((s) => s.kind === "turn")?.attributes?.["emet.masking"] as Manifest;

afterEach(() => vi.unstubAllEnvs());

// Recorded from emet-py by scripts/record-vectors.py, so every expected value is Python's own output
interface Case<T> {
  rules: string;
  in: T;
  out: T;
  counts: Record<string, number>;
}
type PythonRules = Omit<RedactionOptions, "hideTools"> & { hide_tools?: string[] };
const vectors = parseJson(readFileSync(fixturePath("masking_vectors.json"), "utf8")) as {
  key: string;
  service_name: string;
  rules: Record<string, PythonRules>;
  placeholders: Record<string, Record<string, string>>;
  text: Case<string>[];
  scrub: (Case<unknown> & { redactions: number })[];
  envelopes: { rules: string; fixture: string; envelope: Envelope }[];
};
const pythonRules = (name: string): Redaction => {
  const { hide_tools: hideTools = [], ...rules } = vectors.rules[name] ?? {};
  return new Redaction({ ...rules, hideTools, key: vectors.key });
};

describe("matches Python", () => {
  test("there are vectors of every kind", () => {
    expect(vectors.text.length).toBeGreaterThan(70);
    expect(vectors.scrub.length).toBeGreaterThan(15);
    expect(vectors.envelopes.length).toBeGreaterThanOrEqual(12);
  });

  test.each(Object.keys(vectors.placeholders))("the placeholders of %s", (name) => {
    expect(pythonRules(name).placeholderNames).toEqual(vectors.placeholders[name]);
  });

  test.each(vectors.text)("text $in with $rules", ({ rules, in: text, out, counts }) => {
    const seen = new Map<string, number>();
    expect(pythonRules(rules).text(text, seen)).toBe(out);
    expect(Object.fromEntries(seen)).toEqual(counts);
  });

  test.each(vectors.scrub)("value $in with $rules", ({ rules, in: value, out, counts, redactions }) => {
    const scrub = new Scrubber([], pythonRules(rules));
    expect(pythonDumps(scrub.value(value))).toBe(pythonDumps(out));
    expect(Object.fromEntries(scrub.counts)).toEqual(counts);
    expect(scrub.redactions).toBe(redactions);
  });

  test.each(vectors.envelopes)("the envelope of $fixture with $rules", ({ rules, fixture, envelope }) => {
    const built = fromFixture(fixture, pythonRules(rules), vectors.service_name);
    delete built.resource["telemetry.sdk.name"];
    delete built.resource["telemetry.sdk.version"];
    expect(JSON.parse(JSON.stringify(built))).toEqual(JSON.parse(JSON.stringify(envelope)));
  });
});

describe("terms", () => {
  test("each client gets its own stable placeholder", () => {
    const redaction = new Redaction({ terms: TERMS, key: KEY });
    const acme = redaction.placeholder("acme");
    expect(acme).toMatch(/^Client_[0-9a-f]{12}$/);
    expect(redaction.placeholder("globex")).not.toBe(acme);
    expect(redaction.placeholder("Initech")).toBeUndefined();
    // Same key, new process: the same placeholder, so turns of one conversation agree
    expect(new Redaction({ terms: TERMS, key: KEY }).placeholder("Acme")).toBe(acme);
    expect(new Redaction({ terms: TERMS, key: Buffer.from(KEY) }).placeholder("Acme")).toBe(acme);
    expect(new Redaction({ terms: TERMS, key: "x".repeat(32) }).placeholder("Acme")).not.toBe(acme);
  });

  test("a client swap stays visible", () => {
    const redaction = new Redaction({ terms: TERMS, key: KEY });
    const [acme, globex] = [redaction.placeholder("acme"), redaction.placeholder("globex")];
    expect(redaction.text("Acme CTR 2.1%, Globex CTR 3.4%", new Map())).toBe(`${acme} CTR 2.1%, ${globex} CTR 3.4%`);
    expect(redaction.text("Globex's CTR was 2.1%", new Map())).toBe(`${globex}'s CTR was 2.1%`);
  });

  test("an accented alias leaves the plain word alone", () => {
    // Accents fold one way: alias Nestle matches Nestlé, but alias Rosé never turns "rose" into a client
    expect(masked("CTR rose 12% and Rosé spend", { terms: { r: ["Rosé"] } })).toMatch(/^CTR rose 12% and Client_/);
  });

  test("reveal puts the display names back", () => {
    const redaction = new Redaction({ terms: { ...TERMS, cash: ["$& Co"] }, key: KEY });
    const sent = redaction.text("Acme's CTR increased by 14% last month", new Map());
    expect(redaction.reveal(`Verified: ${sent}`)).toBe("Verified: Acme's CTR increased by 14% last month");
    expect(redaction.reveal(`${redaction.placeholder("cash")}`)).toBe("$& Co");
    expect(Object.values(redaction.placeholderNames)).toEqual(["Acme", "Globex", "$& Co"]);
  });

  test("the key can come from the environment", () => {
    vi.stubEnv("EMET_REDACTION_KEY", ` ${KEY} `);
    expect(new Redaction({ terms: TERMS }).placeholder("acme")).toBe(
      new Redaction({ terms: TERMS, key: KEY }).placeholder("acme"),
    );
  });
});

describe("a bad rule throws at startup", () => {
  test.each<[RedactionOptions, string]>([
    [{ terms: TERMS }, "terms needs a key"],
    [{ terms: TERMS, key: "short" }, "terms needs a key"],
    [{ terms: { a: ["Shared"], b: ["shared"] }, key: KEY }, "belongs to both"],
    [{ terms: { A: ["x"], a: ["y"] }, key: KEY }, "share a placeholder"],
    [{ terms: { " ": [""] }, key: KEY }, "not blank"],
    [{ hide: ["everything" as HideCategory] }, "Unknown hide"],
    [{ pii: ["phone" as "email"] }, "Unknown pii"],
    [{ patterns: { bad: "(" } }, "does not compile"],
    [{ mask: "no" as never }, "mask takes a function"],
    [{ patterns: { ["x".repeat(7000)]: "a" } }, "too long or too many"],
  ])("%j", (rules, message) => {
    vi.stubEnv("EMET_REDACTION_KEY", undefined);
    expect(() => new Redaction(rules)).toThrow(TypeError);
    expect(() => new Redaction(rules)).toThrow(message);
  });

  test.each([
    { hideTools: "crm_lookup" },
    { fields: "ssn" },
    { pii: "email" },
    { hide: "tool_results" },
    { terms: { acme: "Acme" }, key: KEY },
    { hideTools: [1] },
  ])("a single string where a list belongs: %j", (rules) => {
    expect(() => new Redaction(rules as never)).toThrow("takes a list");
  });
});

describe("patterns", () => {
  test("a generator of rules is read once", () => {
    const hide = (function* () {
      yield "user" as const;
      yield "tool_results" as const;
    })();
    expect([...new Redaction({ hide }).hide]).toEqual(["user", "tool_results"]);
  });

  test("customer patterns run first and are counted", () => {
    const counts = new Map<string, number>();
    const redaction = new Redaction({ patterns: { client_id: /cl-\d{6}/i }, pii: ["email"] });
    expect(redaction.text("CL-123456 and cl-654321, ada@acme.example", counts)).toBe(
      "[REDACTED:client_id] and [REDACTED:client_id], [REDACTED:email]",
    );
    expect(Object.fromEntries(counts)).toEqual({ client_id: 2, email: 1 });
  });

  test("a sticky or used regular expression still finds every match and is left as it was", () => {
    const rule = /\d+/gy;
    rule.lastIndex = 3;
    expect(masked("a 1 b 22", { patterns: { n: rule } })).toBe("a [REDACTED:n] b [REDACTED:n]");
    expect(rule.lastIndex).toBe(3);
  });

  test("a pattern's name is never read as a replacement", () => {
    expect(masked("a 1", { patterns: { "$&": /\d/ } })).toBe("a [REDACTED:$&]");
  });
});

/** The envelope minus the agent's answer, which is never hidden. The fixture's model answers by echoing its tools. */
function withoutTheAnswer(envelope: Envelope): string {
  return JSON.stringify(
    envelope.spans.map((s) => (s.is_final_output ? { ...s, payload: { ...s.payload, output_messages: [] } } : s)),
  );
}
const agent = () => span(1, null, "agent", op("invoke_agent"));
const toolSpan = (result: string, extra = {}) =>
  span(
    2,
    1,
    "tool",
    op("execute_tool", {
      "gen_ai.tool.name": "crm_lookup",
      "gen_ai.tool.call.arguments": "{}",
      "gen_ai.tool.call.result": result,
      ...extra,
    }),
  );
const build = (spans: Parameters<typeof turnOf>[0], rules: RedactionOptions, turn = {}) =>
  buildEnvelope(turnOf(spans, turn), [], new Redaction({ key: KEY, ...rules }));

describe("the envelope", () => {
  test("no redaction builds exactly what it built before", () => {
    expect(JSON.stringify(toolTurn())).not.toContain("emet.masking");
  });

  test("a masked turn sends none of the listed values", () => {
    const text = withoutTheAnswer(toolTurn({ hide: ["tool_results"], terms: { acme: ["Acme"] }, pii: ["email"] }));
    for (const value of ["48210.55", "6800", "acme", "ada@"]) expect(text.toLowerCase()).not.toContain(value);
    expect(text).toContain("[HIDDEN:tool_result]");
  });

  test.each(["ai_sdk_tool_turn", "ai_sdk_failed_tool"])("%s: hidden tool data is gone from every span", (name) => {
    const plain = fromFixture(name);
    const tools = plain.spans.filter((s) => s.kind === "tool");
    expect(tools.length).toBeGreaterThan(0);
    for (const rules of [
      { hide: ["tool_arguments", "tool_results"] as const },
      { hideTools: tools.map((t) => t.tool_name ?? "") },
    ]) {
      const hidden = fromFixture(name, new Redaction(rules));
      const payloads = hidden.spans.filter((s) => s.kind === "tool").map((s) => Object.values(s.payload ?? {}));
      expect(payloads.flat().every((value) => String(value).startsWith("[HIDDEN:"))).toBe(true);
      const parts = hidden.spans
        .flatMap((s) => [s.payload?.input_messages, s.payload?.output_messages])
        .flatMap((messages) => (messages ?? []) as { parts?: Record<string, unknown>[] }[])
        .flatMap((message) => message.parts ?? []);
      const data = parts.flatMap((p) => [
        ...(p.type === "tool_call" ? [p.arguments] : []),
        ...(p.type === "tool_call_response" ? [p.response] : []),
      ]);
      expect(data.length).toBeGreaterThan(0);
      expect(data.every((value) => String(value).startsWith("[HIDDEN:"))).toBe(true);
      for (const tool of hidden.spans.filter((s) => s.error_message)) {
        expect(tool.error_message).toBe("[HIDDEN:tool_error]");
      }
    }
  });

  test("hideTools hides one tool everywhere and nothing else", () => {
    const envelope = toolTurn({ hideTools: ["get_spend", "never_called"] });
    const text = withoutTheAnswer(envelope);
    expect(text).not.toContain("48210.55");
    // get_daily is untouched
    expect(text).toContain("6800");
    expect(envelope.spans.find((s) => s.tool_name === "get_spend")?.payload).toEqual({
      arguments: "[HIDDEN:tool_arguments]",
      result: "[HIDDEN:tool_result]",
    });
    // The tools that ran, not the ones configured
    expect(manifestOf(envelope).hidden_tools).toBe(1);
  });

  test("hiding user messages and the user", () => {
    const envelope = toolTurn({ hide: ["user_messages", "user"] });
    expect(JSON.stringify(envelope)).not.toContain("What did we spend on paid search?");
    expect(JSON.stringify(envelope)).toContain("[HIDDEN:user_message]");
    expect(envelope.enduser_ref).toBe("");
  });

  test("the user goes through the same rules and is counted", () => {
    const envelope = toolTurn({ pii: ["email"] });
    expect(envelope.enduser_ref).toBe("[REDACTED:email]");
    expect(manifestOf(envelope).counts.email).toBeGreaterThanOrEqual(1);
  });

  test("the manifest says what ran and never names a client", () => {
    const envelope = toolTurn({ hide: ["tool_results"], terms: TERMS, pii: ["email"] });
    const manifest = manifestOf(envelope);
    expect(manifest).toMatchObject({
      version: 1,
      hidden: ["tool_results"],
      rules: ["email", "term"],
      placeholder_prefix: "Client_",
    });
    expect(manifest.counts["hidden:tool_results"]).toBeGreaterThanOrEqual(1);
    expect(manifest.counts.secret).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(manifest).toLowerCase()).not.toContain("acme");
  });

  test("the manifest never takes the turn span over the size Emet accepts", () => {
    const attributes = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => [`gen_ai.agent.f${i}`, "x".repeat(1000)]),
    );
    const envelope = build([span(1, null, "agent", op("invoke_agent", attributes))], { terms: TERMS, pii: ["email"] });
    const sent = envelope.spans[0]?.attributes ?? {};
    expect(utf8Length(JSON.stringify(sent))).toBeLessThanOrEqual(16_384);
    expect(sent).toHaveProperty("emet.masking");
    expect(Object.keys(sent).length).toBeGreaterThan(14);
  });

  test("hidden retrieval documents and memory records keep a valid shape", () => {
    const documents = JSON.stringify([{ id: "d1", content: "Acme renewal terms" }]);
    const envelope = build(
      [
        agent(),
        span(2, 1, "search", op("retrieval", { "gen_ai.retrieval.documents": documents })),
        span(3, 1, "recall", op("search_memory", { "gen_ai.memory.records": documents })),
      ],
      { hide: ["retrieval_documents"] },
    );
    expect(envelope.spans[1]?.payload?.documents).toEqual(["[HIDDEN:retrieval_documents]"]);
    expect(envelope.spans[2]?.payload?.records).toEqual([{ content: "[HIDDEN:retrieval_documents]" }]);
    expect(JSON.stringify(envelope)).not.toContain("Acme");
  });

  test.each([true, false])("rules see through JSON escapes in list results (ASCII only: %s)", (ascii) => {
    let result = JSON.stringify(["Notes:\nAcme renewed\n4111111111111111\n+14155552671", "Société Générale"]);
    if (ascii) result = result.replaceAll("é", "\\u00e9");
    const envelope = build([agent(), toolSpan(result)], {
      terms: { acme: ["Acme"], sg: ["Société Générale"] },
      patterns: { card: /\d{16}/, phone: /\+\d{11}/ },
    });
    const sent = JSON.stringify(envelope);
    for (const leaked of ["Acme", "4111", "4155552671", "Soci", "u00e9"]) expect(sent).not.toContain(leaked);
    expect(JSON.parse(String(envelope.spans[1]?.payload?.result))[0]).toMatch(/^Notes:\nClient_/);
  });

  test("a JSON result no rule touches is sent byte for byte", () => {
    const result = '[{"spend": 0.10, "cpm": 1E3}]';
    expect(build([agent(), toolSpan(result)], { pii: ["email"] }).spans[1]?.payload?.result).toBe(result);
  });

  test("numbers are masked only when a rule matches all of them", () => {
    const numbers = JSON.stringify({ account: 12345678, card: 4111111111111111, spend: 48210, long: 123456789 });
    const whole = build([agent(), toolSpan(numbers)], { patterns: { acct: /\b\d{8}\b/, card: /^4\d{15}$/ } });
    expect(whole.spans[1]?.payload?.result).toEqual({
      account: "[REDACTED:acct]",
      card: "[REDACTED:card]",
      spend: 48210,
      long: 123456789,
    });
    // A rule that matches part of a number leaves it whole
    const part = build([agent(), toolSpan('{"n": 48210}')], { patterns: { acct: /\d{4}/ } });
    expect(part.spans[1]?.payload?.result).toEqual({ n: 48210 });
    const term = build([agent(), toolSpan('{"client": 3141}')], { terms: { pi: ["3141"] } });
    expect(term.spans[1]?.payload?.result).toEqual({ client: expect.stringMatching(/^Client_/) });
  });

  test("a masked field's key is masked in its marker too", () => {
    const envelope = build([agent(), toolSpan('{"acme_ssn": "123"}')], {
      terms: { acme: ["Acme"] },
      fields: ["acme_ssn"],
    });
    expect(JSON.stringify(envelope).toLowerCase()).not.toContain("acme");
  });

  test.each<RedactionOptions>([{ hideTools: ["broken"] }, { hide: ["tool_results"] }, { hide: ["tool_arguments"] }])(
    "a hidden tool's error message is hidden and its type kept: %j",
    (rules) => {
      const envelope = fromFixture("pydantic_ai_failed_tool", new Redaction(rules));
      const tool = envelope.spans.find((s) => s.kind === "tool");
      expect([tool?.error_message, tool?.error_type]).toEqual(["[HIDDEN:tool_error]", "ConnectionError"]);
      expect(JSON.stringify(envelope)).not.toContain("postgres");
    },
  );

  test("a visible tool's error message is still sent", () => {
    const envelope = fromFixture("pydantic_ai_failed_tool", new Redaction({ pii: ["email"] }));
    expect(envelope.spans.find((s) => s.kind === "tool")?.error_message).toContain("postgres");
  });

  test("a hidden tool's error is hidden on its ancestors only", () => {
    const failed = (id: number, parent: number | null, name: string, tool: string, message: string) =>
      span(id, parent, name, tool ? op("execute_tool", { "gen_ai.tool.name": tool }) : op("invoke_agent"), {
        status: SpanStatusCode.ERROR,
        message,
      });
    const envelope = build(
      [
        failed(1, null, "agent", "", "agent failed: LookupError('CRM row:\\nBob')"),
        failed(2, 1, "crm", "crm_lookup", "CRM row:\nBob"),
        failed(3, 1, "spend", "get_spend", "Campaign 2291 Not found"),
      ],
      { hideTools: ["crm_lookup"] },
    );
    expect(Object.fromEntries(envelope.spans.map((s) => [s.name, s.error_message]))).toEqual({
      agent: "[HIDDEN:tool_error]",
      crm: "[HIDDEN:tool_error]",
      spend: "Campaign 2291 Not found",
    });
  });

  test("OpenAI-shaped and legacy tool calls and responses are hidden", () => {
    const messages = JSON.stringify([
      {
        role: "assistant",
        tool_calls: [null, { id: "c1", function: { name: "crm_lookup", arguments: "SECRET-ARG" } }],
      },
      { role: "function", name: "crm_lookup", content: "SECRET-FN" },
      { role: "assistant", function_call: { name: "crm_lookup", arguments: "SECRET-LEGACY" } },
      { role: "tool", tool_call_id: "c1", content: "SECRET-RESPONSE" },
      { role: "tool", tool_call_id: "c2", content: "another tool's result" },
    ]);
    const spans = [agent(), span(2, 1, "chat", op("chat", { "gen_ai.input.messages": messages }))];
    const sent = JSON.stringify(build(spans, { hideTools: ["crm_lookup"] }));
    expect(sent).not.toContain("SECRET");
    expect(sent).toContain("another tool's result");
  });

  test("hiding user messages hides the retrieval query and old message shapes", () => {
    const messages = JSON.stringify([
      { role: "user", content: "USERSECRET" },
      { role: "tool", content: "TOOLSECRET" },
      { role: "tool", parts: [{ type: "text", content: "PARTSECRET" }] },
    ]);
    const envelope = build(
      [
        agent(),
        span(2, 1, "search", op("retrieval", { "gen_ai.retrieval.query.text": "my SECRET question" })),
        span(3, 1, "chat", op("chat", { "gen_ai.input.messages": messages })),
      ],
      { hide: ["user_messages", "tool_results"] },
    );
    expect(JSON.stringify(envelope)).not.toContain("SECRET");
    expect(envelope.spans[1]?.payload?.query).toBe("[HIDDEN:user_message]");
  });
});

describe("ids and the resource", () => {
  const session = (id: string) =>
    build([span(1, null, "agent", op("invoke_agent", { "session.id": id }))], { pii: ["email"] });

  test("a long masked session keeps its hash and counts once", () => {
    const first = session(`bob@example.com ${"x".repeat(300)}1`).session_ref ?? "";
    expect(first).not.toBe(session(`bob@example.com ${"x".repeat(300)}2`).session_ref);
    expect(first.length).toBeLessThanOrEqual(255);
    expect(manifestOf(session("bob@example.com")).counts.email).toBe(1);
  });

  test("masked ids stay distinct", () => {
    const id = (conversationId: string) =>
      build([agent()], { pii: ["email"], patterns: { order: /\d{6,}/ } }, { conversationId }).conversation_id;
    expect(id("bob@example.com")).not.toBe(id("alice@example.org"));
    expect(id("1234567")).not.toBe(id("7654321"));
    expect(id("1234567")).toBe(id("1234567"));
    expect(id("bob@example.com")).not.toContain("example");
    expect(id("1234567")).not.toContain("1234567");
  });

  test("ids and the resource go through the same rules", () => {
    const rules = { terms: { acme: ["Acme"] }, pii: ["email"] as const };
    const acme = new Redaction({ key: KEY, ...rules }).placeholder("acme");
    const resource = {
      // The name crosses the 255 character cut
      "service.version": `${"x".repeat(245)} bob@example.com`,
      "deployment.environment.name": "acme-prod",
    };
    const root = span(1, null, "agent", op("invoke_agent", { "session.id": "bob@example.com acme-session-1" }), {
      resource,
    });
    const envelope = build([root], rules, { conversationId: "acme-thread-42" });
    expect(envelope.session_ref?.startsWith(`[REDACTED:email] ${acme}-session-1:`)).toBe(true);
    expect(envelope.conversation_id.startsWith(`${acme}-thread-42:`)).toBe(true);
    expect(envelope.resource["deployment.environment.name"]).toBe(`${acme}-prod`);
    expect(JSON.stringify(envelope).toLowerCase()).not.toMatch(/acme|bob@/);
  });
});

describe("the environment", () => {
  test("adds hiding and never removes it", () => {
    vi.stubEnv("EMET_HIDE_TOOL_RESULTS", "true");
    vi.stubEnv("EMET_HIDE_USER", "no");
    expect([...(fromEnvironment(undefined)?.hide ?? [])]).toEqual(["tool_results"]);
    const code = new Redaction({ hide: ["tool_arguments"], terms: TERMS, key: KEY });
    const combined = fromEnvironment(code);
    expect([...(combined?.hide ?? [])]).toEqual(["tool_arguments", "tool_results"]);
    expect(combined?.text("Acme", new Map())).toBe(code.placeholder("acme"));
    // The caller's rules are left as they were
    expect([...code.hide]).toEqual(["tool_arguments"]);
    vi.stubEnv("EMET_HIDE_TOOL_RESULTS", undefined);
    expect(fromEnvironment(undefined)).toBeUndefined();
    expect(fromEnvironment(code)).toBe(code);
  });

  test.each(["enabled", "ture", "y", "maybe"])("a hiding variable set to %s throws", (value) => {
    vi.stubEnv("EMET_HIDE_TOOL_RESULTS", value);
    expect(() => fromEnvironment(undefined)).toThrow("EMET_HIDE_TOOL_RESULTS must be true or false");
  });

  test("an unknown hiding variable throws", () => {
    vi.stubEnv("EMET_HIDE_TOOL_RESULT", "true");
    expect(() => fromEnvironment(undefined)).toThrow("EMET_HIDE_TOOL_RESULT is not a hiding variable");
  });
});
