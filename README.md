# Emet SDK for TypeScript

[![npm](https://img.shields.io/npm/v/emet-sdk)](https://www.npmjs.com/package/emet-sdk)
[![CI](https://github.com/FUSEis/emet-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/FUSEis/emet-ts/actions/workflows/ci.yml)
[![License](https://img.shields.io/npm/l/emet-sdk)](https://github.com/FUSEis/emet-ts/blob/main/LICENSE)

[Emet](https://emet.so) checks the claims an AI agent makes against the evidence behind them: the tool results and data the agent actually received. `emet-sdk` sends your agent's turns to Emet from the OpenTelemetry GenAI spans your framework already emits. There is no second instrumentation to maintain.

It reads the spans of the [AI SDK](https://ai-sdk.dev) 7 with `@ai-sdk/otel`, and of any framework that follows the OpenTelemetry GenAI conventions. It runs on Node.js 22 or later, in long-lived servers and in serverless functions.

> Early release. The API may change before 1.0; every change is in the [changelog](https://github.com/FUSEis/emet-ts/blob/main/CHANGELOG.md).

## Quick start

You need an Emet account, a key for a development Application, and the External ID of the Team your users belong to.

```sh
npm install emet-sdk @opentelemetry/api @opentelemetry/sdk-trace-node @ai-sdk/otel
```

Pass Emet's span processor to your tracer provider, next to any other processors you already have. In Next.js this goes in `instrumentation.ts`, for the Node.js runtime:

```ts
import { OpenTelemetry } from "@ai-sdk/otel";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { registerTelemetry } from "ai";
import { configure, writeDeliveryFile } from "emet-sdk";

const provider = new NodeTracerProvider({
  spanProcessors: [
    configure({ serviceName: "support-agent", onDelivery: writeDeliveryFile(".emet/last-delivery.json") }),
    // ...your other processors, unchanged
  ],
});
provider.register();
registerTelemetry(new OpenTelemetry());
```

Then wrap each turn of your agent in `turn()`:

```ts
import { generateText } from "ai";
import { flush, turn } from "emet-sdk";
import { after } from "next/server";

export async function POST(request: Request) {
  const user = await currentUser(request);
  const { message, threadId } = await request.json();
  // Take these from your server's own auth and storage, never from the request body
  const thread = await threads.getForUser(user, threadId);
  // Sends the turn once the response is complete, before a serverless function is frozen
  after(() => flush());
  return turn({ tenantRef: user.teamExternalId, conversationId: thread.id, user: user.email }, async () => {
    const result = await generateText({ model, tools, prompt: message });
    return Response.json({ text: result.text });
  });
}
```

Set `EMET_APPLICATION_KEY` in the app's environment. In production that is your host's secret settings; locally, load your `.env` the way your app already does, for example Next.js's own `.env.local`. Without the key, the app logs "Emet is off" once and runs as before.

`writeDeliveryFile` saves each turn's result for `emet-cli check --last`, and writes only when its folder exists. `emet-cli login` creates `.emet/` and adds it to `.gitignore`; if you are not using the CLI, run `mkdir .emet` locally and ignore it yourself. A deployed app without the folder writes nothing.

[`examples/nextjs-ai-sdk`](https://github.com/FUSEis/emet-ts/tree/main/examples/nextjs-ai-sdk) is a small app set up this way, which runs without a model key.

### Streaming

A turn is finished once `turn()`'s callback has returned and every span started inside it has ended. A stream returned from the callback keeps its spans open until it has been read, so the whole turn is sent, however long after the route returns:

```ts
import { streamText } from "ai";
import { flush, turn } from "emet-sdk";
import { after } from "next/server";

export async function POST(request: Request) {
  const user = await currentUser(request);
  const { message, threadId } = await request.json();
  const thread = await threads.getForUser(user, threadId);
  after(() => flush());
  return turn({ tenantRef: user.teamExternalId, conversationId: thread.id, user: user.email }, () =>
    streamText({ model, tools, prompt: message }).toUIMessageStreamResponse(),
  );
}
```

Start the model call inside the callback: only spans that start there belong to the turn.

### Send context from the prompt as evidence

Emet checks an answer against the tool results and retrieved documents in its conversation, never against the prompt. When a conversation has none, Emet still takes the turn but cannot check it: the delivery result has `no_evidence` set and the SDK logs a warning. If your agent's tools are instrumented, that is all it needs. If its context sits in the prompt instead, send that context as a retrieval span inside `turn()`:

```ts
import { trace } from "@opentelemetry/api";
import { generateText } from "ai";
import { turn } from "emet-sdk";

const tracer = trace.getTracer("my-app");
const policyText = "Refunds are accepted within 30 days.";

await turn({ tenantRef: user.teamExternalId, conversationId: thread.id, user: user.email }, async () => {
  const documents = [{ id: "policy-12", content: policyText }];
  tracer
    .startSpan("retrieval", {
      attributes: {
        "gen_ai.operation.name": "retrieval",
        "gen_ai.retrieval.documents": JSON.stringify(documents),
      },
    })
    .end();
  return generateText({ model, tools, system: policyText, prompt: message });
});
```

The span carries the documents and needs no body. They are sent as text, unlike the system prompt, after the same secret redaction as everything else.

### Serverless and shutdown

Turns are sent in the background, after the request that finished them. A long-lived server needs nothing more. A serverless function can be frozen as soon as its response is sent, so call `flush()` where the platform waits for it: in Next.js, `after(() => flush())` as above; elsewhere, `await flush()` before the handler returns. A process stopped by a signal should `await flush()` in its own shutdown handler; the SDK installs none.

### Read the report back

Emet checks each turn after it arrives. To act on the result in your app, keep what `turn()` gives your callback and ask for the report once the callback has finished:

```ts
import { generateText } from "ai";
import { report, turn } from "emet-sdk";

const { sent, text } = await turn(
  { tenantRef: user.teamExternalId, conversationId: thread.id, user: user.email },
  async (sent) => ({ sent, text: (await generateText({ model, tools, prompt: message })).text }),
);

const result = await report(sent, { timeoutMs: 30_000 });
if (result.flagged) {
  console.warn(`Emet flagged a turn: trace ${result.trace}`);
  return HELD_REPLY; // or show the answer with its disputed claims marked
}
return Response.json({ text });
```

The call waits until the turn is sent, then asks Emet, waiting as long as Emet says between asks. It stops at `timeoutMs` and starts no request after that. A request that starts with less than a second left is given one second, so a call can resolve up to a second late. It never rejects: every outcome, a network error included, is a result with a `status`.

`timeoutMs: 0` never waits. The turn is sent in the background, so right after the callback finishes the call answers `not_ready` with the reason `still_sending`, without asking Emet. Give the call a timeout of a few seconds there, and keep `timeoutMs: 0` for a trace id, where it asks once.

| `status` | Meaning |
| --- | --- |
| `ready` | The report is in `document`. |
| `not_ready` | Emet had not finished within your timeout. Ask again later with `result.trace`. With the reason `still_sending` the turn had not been sent yet and there is no trace: ask again with what `turn()` gave you. |
| `not_assessed` | Emet does not check this Application's turns automatically. |
| `failed` | The check ended in error. |
| `not_found` | Emet has no such trace, or this key may not read it. |
| `refused` | Emet refused the key. |
| `rate_limited` | The Application is over its limit of report reads. |
| `not_sent` | The turn did not reach Emet, so there is nothing to ask about. `reason` says why, such as `no_spans`, `queue_full` or `emet_off`. |
| `unavailable` | Emet could not be reached or answered with an error. `reason` is `timeout`, `unreachable`, `server_error` or `unexpected_response`. |

`result.flagged` is true only for a finished report in which Emet disputed a claim. `result.document` is the report exactly as Emet returned it:

```ts
interface Claim {
  verdict: string;
  reason: string;
  correction: string;
  ranges: { kind: string; start: number; end: number }[];
}
const document = result.document as { answer: { text: string | null }; claims: Claim[] } | null;
const answer = document?.answer.text;
if (document && answer != null) {
  for (const claim of document.claims) {
    if (claim.verdict === "disputed") {
      const passages = claim.ranges.filter((r) => r.kind === "passage").map((r) => sliceCodePoints(answer, r));
      console.log(passages, claim.reason, claim.correction);
    }
  }
}

/** Ranges count code points, as Python does, not UTF-16 units as String.slice() does. */
function sliceCodePoints(text: string, { start, end }: { start: number; end: number }) {
  return Array.from(text).slice(start, end).join("");
}
```

- `document.report.status` is `flagged`, `clarified`, `clear`, `unchecked`, or `nothing` when the answer stated no claims to check. `status_text` is the label to show.
- Each claim has a `verdict` (`verified`, `imprecise`, `disputed` or `unchecked`), a `reason` under a disputed claim, a `clarification` under an imprecise one, and a `correction` once Emet has verified one.
- `ranges` are offsets into `answer.text`, counted in Unicode code points. A `passage` is where the claim is stated and a `figure` is the number inside it. `answer.text` is null, and `ranges` empty, when the stored answer no longer matches the one Emet checked.
- Every text in the document is untrusted plain text: your user's answer, and reasons a model wrote after reading tool results. Escape it, and never render it as HTML or Markdown.
- The document has a `version`, and Emet may add fields to it. Read the fields you need and ignore the rest.

To read a report later, from a job or another request, store the `trace` of the turn's delivery result and pass it instead: `report(trace, { timeoutMs: 0 })`. `onDelivery` runs inside the SDK's send queue, so hand the id on from there; a `report()` called inside it resolves `unavailable` at once.

[`emet-cli`](https://github.com/FUSEis/emet-py/blob/main/cli/README.md) can do this setup with your coding agent, and tells you whether a turn reached Emet whole.

## How it works

- **Adds, never replaces.** `configure()` returns one span processor for your own tracer provider. It never creates, registers or replaces a provider. Any other exporter keeps receiving the same spans, with the same sampling.
- **Opt in per turn.** Only spans that start inside `turn()` are sent. Other agents, HTTP calls and database queries are not.
- **Nothing written onto your spans.** The tenant, conversation and user stay inside the SDK, in its own `AsyncLocalStorage`. They never reach your other exporters, and never travel to downstream services as baggage.
- **Never in your way.** Turns are built and sent in the background, after the request that finished them, and nothing that goes wrong while tracing or sending throws into your app.

[DESIGN.md](https://github.com/FUSEis/emet-ts/blob/main/DESIGN.md) has the details: how a turn is collected, built into Emet's envelope, split and sent.

## What is sent, and what never leaves

Emet needs the content of a turn to check it: the user's question, each model call's messages, and each tool call's arguments and result. Before anything leaves the process:

- **Secrets are redacted** from every string: keys and tokens of common providers (OpenAI, Anthropic, AWS, GitHub, GitLab, Slack, Stripe, Google, npm), bearer tokens, JWTs, passwords in URLs, assignments such as `DB_PASSWORD=...`, values under keys such as `password` or `api_key`, and your Emet key itself. Redaction is best effort; tell us about a pattern it misses.
- **The system prompt** travels as a SHA-256 hash, never as text. Context you send as a retrieval span is sent as text.
- **Images and files** sent inline are replaced by their type, size and digest.
- **Errors** carry their message, never the stack trace.
- **Span attributes** are limited to an allowlist of GenAI fields; anything else a framework records is dropped.

The user you pass to `turn()`, usually their email, is stored on the trace so Emet can show usage per person.

### Masking your own data before it is sent

When your agent handles data that must not leave your infrastructure, such as client names or customer records, pass `redaction` to `configure()`. Every rule runs inside your process, in the background, before anything is sent.

```ts
import { configure, Redaction } from "emet-sdk";

configure({
  redaction: new Redaction({
    hide: ["tool_results"], // withhold whole categories
    hideTools: ["crm_lookup"], // or every call to one tool
    terms: {
      acme: ["Acme", "Acme Corp"], // each client, with its aliases
      globex: ["Globex", "Globex Inc"],
    },
    patterns: { client_id: /CL-\d{6}/ }, // your own regular expressions
    pii: ["email"], // built-in patterns
    fields: ["account_number"], // JSON keys whose values are always masked
    mask: async (envelope) => envelope, // your own function, run last
  }),
});
```

- **`hide`** withholds `tool_arguments`, `tool_results`, `retrieval_documents`, `user_messages` (what the user typed) or `user` (the user passed to `turn()`). Each value becomes a marker such as `[HIDDEN:tool_result]`, in the tool's own span and in every copy inside the model's messages, so the turn shows the evidence was withheld on purpose. A hidden tool's error message is replaced by `[HIDDEN:tool_error]`, because it often quotes the arguments, and hiding `user_messages` also hides a retrieval or memory query. Documents your app pastes into the prompt itself are part of the model's messages, so `retrieval_documents` reaches only the copy you send as a retrieval span: use `terms`, `patterns` or `pii` for the rest. Claims that rest on hidden evidence cannot be checked.
- **`hideTools`** does the same for every call to the tools you name, and leaves other tools alone.
- **`terms`** gives each client its own stable placeholder, such as `Client_3f9a02c1d4e5`, so Emet can still tell when an answer gives one client's number to another. Matching ignores case, and an alias without accents also matches the accented spelling (`Nestle` matches `Nestlé`, but an alias `Rosé` leaves the word `rose` alone). A name is a whole word: `Acmeco` is left alone, while `acme_spend`, `Acme2026`, `acme-prod`, `ops@acme.example` and `Acme/Globex` have each name replaced and the rest kept. The words of an alias may be joined by spaces, `-`, `_`, `.` or `%20` within one token, never across a sentence break. Placeholders are keyed with a secret of at least 32 bytes, passed as `key` or set in `EMET_REDACTION_KEY`, so they stay the same across turns and processes, and the same in the Python SDK. Keep the key secret: with a short client list, anyone holding it could test guesses. `redaction.reveal(text)` puts the real names back into text that comes from Emet, such as a report's answer; a report's `ranges` are offsets into the text before that.
- **`patterns`** and **`pii`** replace matches with `[REDACTED:<name>]`. `pii` has one built-in pattern, `email`. Phone numbers, card numbers and people's names take too many forms for one pattern to catch them without also masking metrics and ids: match your own formats with `patterns`, or call a detector from `mask`. Numbers stored as JSON numbers are masked only when the rules replace every digit. A pattern is an ordinary JavaScript regular expression, so `\d` is an ASCII digit, and it runs on your app's event loop, so avoid one that backtracks heavily.
- **`fields`** masks the value under each named key, whatever it holds, including inside a tool result sent as a JSON string. Rules run on the decoded JSON, and an escape such as `\n` in other text counts as a word break, so escapes do not hide a name from them.
- **`mask`** receives the turn after every other rule and returns, or resolves to, what may be sent. If it fails, takes longer than 30 seconds, or returns something other than the turn, the turn is skipped as `mask_failed` and never sent unmasked.

Numbers, dates and metric names are left alone, because Emet checks them. The same rules also run on the conversation id, the session id and the resource, such as `serviceName`; a masked id gets a keyed hash of the real one, so two conversations never merge into one. **The `tenantRef` is sent as given**, because Emet matches it to a Team: do not put a client's name in it. The agent's answer goes through `terms`, `patterns`, `pii` and `fields`, but is never hidden: it is what Emet checks. Each turn tells Emet which rules ran, by name, and how often, and how many of the `hideTools` it called (`emet.masking`), never what they matched.

A security team can switch on hiding without a code change: `EMET_HIDE_TOOL_ARGUMENTS`, `EMET_HIDE_TOOL_RESULTS`, `EMET_HIDE_RETRIEVAL_DOCUMENTS`, `EMET_HIDE_USER_MESSAGES` and `EMET_HIDE_USER` set to `true` add to what the code hides, and never remove from it. An unknown `EMET_HIDE_*` name, or a value other than `true`, `false`, `1`, `0`, `yes`, `no`, `on` or `off`, logs an error and turns Emet off, so a typo never sends what it meant to hide and never stops your app.

## Reference

| | |
| --- | --- |
| `configure(options?): SpanProcessor` | Returns Emet's span processor, to pass to your tracer provider. The first call that turns Emet on sets it up; later calls return the same processor. `serviceName` names the app in Emet. `onDelivery` receives each turn's delivery result. `endpoint` takes only production or a localhost address, and any other value throws `TypeError` at startup; without one, the SDK uses `EMET_ENDPOINT`, then production. `redaction` masks your own data before it is sent. Without a key, or with an `EMET_ENDPOINT` it cannot use, it logs one line and returns a processor that does nothing. |
| `new Redaction({ hide, hideTools, terms, patterns, pii, fields, mask, key })` | The masking rules, described under [Masking your own data before it is sent](#masking-your-own-data-before-it-is-sent). A rule that cannot work, such as `terms` without a key or a pattern that does not compile, throws `TypeError` when it is created. `placeholder(name)` is what is sent for a term, `placeholderNames` maps each placeholder to its name, and `reveal(text)` puts the names back. |
| `turn(values, fn)` | Runs `fn` as one turn of your agent and returns what `fn` returns. `values` is `{ tenantRef, conversationId, user? }`: `tenantRef` is the External ID of the Team in Emet, `conversationId` is your app's own thread id, and `user` is who asked. Each takes a string, a number or a bigint, such as `thread.id` from your database; a value of any other type counts as missing. An empty or missing `tenantRef` or `conversationId` never throws: `fn` runs as usual and the turn is reported as skipped. An error `fn` throws passes through unchanged. `fn` receives `sent`, the turn's handle for `report()`. |
| `report(turn, { timeoutMs }): Promise<ReportResult>` | Waits up to `timeoutMs` for Emet's report on a turn. `turn` is the `sent` handle, asked after `fn` has finished, or the `trace` of a delivery result. It never rejects. |
| `ReportResult` | `status`, `reason`, `trace` (Emet's id of the trace), `document` (the report as returned, or `null`) and `flagged`. |
| `flush(timeoutMs = 10_000): Promise<boolean>` | Resolves once every finished turn is sent; `false` when the timeout ran out first. Await it before a serverless function's response is complete or before a process exits. |
| `writeDeliveryFile(path)` | An `onDelivery` callback that saves the latest result to a file, for `emet-cli check --last`. Its folder must exist; it is never created for you. Write errors are ignored. |
| `EMET_APPLICATION_KEY` | The key, read from the environment when `configure()` runs. |
| `EMET_REDACTION_KEY` | The secret `terms` placeholders are keyed with, when `Redaction` is given no `key`. |
| `EMET_HIDE_*` | Hiding a security team can add without a code change; see above. |
| `EMET_ENDPOINT` | A localhost address to send to instead of production, for testing against Emet on your machine. `emet-cli login --endpoint` sets it. A value outside production and localhost turns Emet off, with one log line. |

**The delivery result** reports each turn as `sent`, `stopped` or `skipped`, with the reason, the trace and conversation ids, span and batch counts, whether the turn matched a Team (`unattributed`) or arrived after Emet closed it (`late`), whether its conversation has anything to check the answer against (`no_evidence`), and any tools Emet found missing arguments or results. Its keys are the Python SDK's, in snake case. A turn is **captured** when it was sent whole, attributed, on time and with no gaps; `no_evidence` does not change that. The result never holds the key, the tenant, the user or any content.

## Compatibility

| | Supported |
| --- | --- |
| Node.js | 22 or later. Not the Edge runtime or browsers. |
| OpenTelemetry | `@opentelemetry/api` 1.9 or later, `@opentelemetry/sdk-trace-base` 2.x |
| AI SDK | `ai` 7 with `@ai-sdk/otel` 1.x |
| Module format | ES modules. `require()` works on Node.js 22.12 or later. |

## Contributing and security

See [CONTRIBUTING.md](https://github.com/FUSEis/emet-ts/blob/main/CONTRIBUTING.md) for development and releases, and [SECURITY.md](https://github.com/FUSEis/emet-ts/blob/main/SECURITY.md) to report a vulnerability privately.

## License

[Apache-2.0](https://github.com/FUSEis/emet-ts/blob/main/LICENSE)
