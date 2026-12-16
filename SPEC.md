# Spec: Emet SDK for TypeScript

**Status:** Approved 2026-12-02. Ticket: EM-387. Intent: [docs/intent/emet-ts-sdk.md](docs/intent/emet-ts-sdk.md).

**Reference implementation:** [FUSEis/emet-py](https://github.com/FUSEis/emet-py) at 0.1.x (`src/emet_sdk/`, `DESIGN.md`). Where this spec is silent, the Python SDK's behavior is the spec. Where the two disagree, this spec says so under [Differences from the Python SDK](#differences-from-the-python-sdk).

**Design decisions it follows:** `docs/wiki/decisions/client-libraries.md` and `docs/wiki/decisions/otel-mapping.md` in [FUSEis/emet](https://github.com/FUSEis/emet).

## Objective

Build `emet-sdk` for npm: the TypeScript counterpart of the Python SDK. It sends an AI agent's turns to Emet from the OpenTelemetry GenAI spans the agent framework already emits, so Emet can check the agent's claims against the evidence it received.

**User:** a developer whose agent runs on the Vercel AI SDK 7 with `@ai-sdk/otel`, on Node.js, on a long-lived server or in serverless functions such as Next.js on Vercel.

**What the developer does:**

1. Passes Emet's span processor to their own tracer provider, next to their other exporters.
2. Wraps each agent turn in `turn()`, with the tenant, conversation and user from their own auth and storage.
3. In serverless, awaits `flush()` after the response, for example inside Next.js `after()`.
4. Optionally reads Emet's report back with `report()`.

**What the SDK guarantees:**

- **Adds, never replaces.** Other exporters receive the same spans with the same sampling. The SDK writes nothing onto spans and nothing into baggage.
- **Opt in per turn.** Only spans started inside `turn()` are collected.
- **Never in the way.** Nothing the SDK does throws into the app, `turn()` included. Without a key it logs "Emet is off" once and does nothing.
- **The same wire format as Python.** Same v1 envelope, redaction, identifiers, batching, stop rule and delivery result.

### Assumptions

These are choices I made where the intent was silent. Correct any of them.

1. **Package:** `emet-sdk` on npm (free as of 2026-12-02), repository `FUSEis/emet-ts`, license Apache-2.0, as emet-py.
2. **Node.js 22 or later.** `@ai-sdk/otel` itself requires Node 22.
3. **ESM only**, with type declarations. Node 22 can `require()` an ES module, so CommonJS apps still load it.
4. **No runtime dependencies.** Peer dependencies: `@opentelemetry/api` (1.9 or later) and `@opentelemetry/sdk-trace-base` (2.x). HTTP uses the built-in `fetch`; hashing uses `node:crypto`.
5. **OpenTelemetry JS 2.x only.** 1.x is not supported.
6. **Time arguments are milliseconds** and named so (`timeoutMs`), the JavaScript convention. Python takes seconds.
7. **Tooling:** npm, TypeScript 7 in strict mode, `tsc` for the build, Vitest for tests, Biome for lint and format.
8. **The delivery result keeps Python's snake_case keys**, because it is a file format `emet-cli` reads. The rest of the public API is camelCase.

## Public API

```ts
import { configure, turn, report, flush, writeDeliveryFile } from "emet-sdk";
```

| | |
| --- | --- |
| `configure(options?): SpanProcessor` | Returns the span processor to pass to the app's tracer provider. Options: `serviceName`, `onDelivery`, `endpoint`. The first call sets Emet up; later calls return the same processor. Without `EMET_APPLICATION_KEY`, or with an invalid `EMET_ENDPOINT`, it logs once and returns a processor that does nothing. An invalid explicit `endpoint` throws `TypeError` at startup, since it is a typo in code. |
| `turn(values, fn): Promise<T>` | Runs `fn` as one turn and returns what it returns. `values` is `{ tenantRef, conversationId, user? }`; each takes a string, a number or a bigint. `fn` receives `sent`, the handle `report()` accepts. An empty or missing `tenantRef` or `conversationId` never throws: `fn` runs as usual and the turn is reported as skipped with `missing_turn_value`. An error thrown by `fn` passes through unchanged. |
| `report(turn, { timeoutMs }): Promise<ReportResult>` | Waits up to `timeoutMs` for Emet's report. `turn` is the `sent` handle, asked after the block has closed, or a trace id. Never rejects: every outcome is a result with a `status`. |
| `flush(timeoutMs = 10_000): Promise<boolean>` | Resolves once every finished turn is sent; `false` when the timeout ran out first. |
| `writeDeliveryFile(path)` | An `onDelivery` callback that saves the latest result to a file, atomically. Its folder must exist and is never created. Write errors are ignored. |
| `ReportResult` | `status`, `reason`, `trace`, `document` (the report as Emet returned it, or `null`) and `flagged`. Statuses as in the Python README. |
| `DeliveryResult` | The Python SDK's result, key for key: `schema_version` 1, `status` (`sent`, `stopped`, `skipped`), `reason`, `code`, `trace_id`, `trace`, `conversation`, counts, `unattributed`, `late`, `late_after_retry`, `no_evidence`, `gaps`. |

**Environment:** `EMET_APPLICATION_KEY` (required to send), `EMET_ENDPOINT` (optional; production or a localhost address only).

### Quick start the README must support

```ts
// instrumentation.ts: once, at startup
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { OpenTelemetry } from "@ai-sdk/otel";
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

```ts
// app/api/chat/route.ts
import { after } from "next/server";
import { flush, turn } from "emet-sdk";

export async function POST(request: Request) {
  const user = await currentUser(request);
  const { threadId, message } = await request.json();
  const thread = await threads.getForUser(user, threadId);
  after(() => flush());
  return turn({ tenantRef: user.teamExternalId, conversationId: thread.id, user: user.email }, async () => {
    const result = await generateText({ model, tools, prompt: message });
    return Response.json({ text: result.text });
  });
}
```

## Design

```
your app ── turn() ──┐  (AsyncLocalStorage)
                     ▼
  TracerProvider ── EmetSpanProcessor ── finished turn ── send queue ── envelope ── batches ── Emet
       │              (processor.ts)                       (queue.ts)  (envelope.ts) (transport.ts)
       └── your other processors, unchanged
```

### Modules

Each mirrors a Python module, so a change to one SDK is easy to carry to the other.

| Module | Python | Responsibility |
| --- | --- | --- |
| `turn.ts` | `_turn.py` | `turn()`, the turn's values in an `AsyncLocalStorage`, the set of open blocks. |
| `processor.ts` | `_processor.py` | Collects each turn's spans. Caps: 1000 live turns, 2000 spans per turn, 10 minutes. |
| `ids.ts` | `_ids.py` | Identifiers Emet accepts: unchanged, or a readable prefix and 16 hex of SHA-256. |
| `redact.ts` | `_redact.py` | Secret patterns, sensitive keys, media descriptors, text cleanup. |
| `masking.ts`, `terms.ts` | `_masking.py` | The customer's masking rules, the manifest and the `EMET_HIDE_*` variables; finding names in text. |
| `hiding.ts` | `_hiding.py` | Withholding tool data and user text in every copy a turn carries. |
| `envelope.ts` | `_envelope.py` | GenAI spans to the v1 envelope. |
| `transport.ts` | `_transport.py` | Endpoint check, batching, ordered sending, retries, the stop rule. |
| `delivery.ts` | `_delivery.py` | The delivery result, `captured()`, `writeDeliveryFile()`. |
| `queue.ts` | `_worker.py` | Sends turns in order, one at a time, off the request path. Cap: 1000 queued turns. |
| `report.ts` | `_report.py` | `GET /api/v1/traces/{trace}/report/`, the wait loop, the last 1000 turns' traces. |
| `configure.ts` | `_configure.py` | Wires the above; logging; process state. |
| `index.ts` | `__init__.py` | The public exports only. |

### Differences from the Python SDK

- **Provider setup.** OpenTelemetry JS 2.x removed `addSpanProcessor`, so `configure()` returns the processor and the app passes it to its provider. The SDK never creates or registers a provider.
- **Turn values travel in the SDK's own `AsyncLocalStorage`**, not an OpenTelemetry context key. It works whether or not the app registered a context manager, and stays in the process. The processor reads it in `onStart`.
- **`turn()` takes a callback.** JavaScript has no `with` block, and `AsyncLocalStorage.run` needs a function. There is no decorator form.
- **No thread.** Turns are built and sent by an async queue on the event loop. Building starts on a later tick than the one that ended the turn, so the request that finished the turn does not pay for it.
- **No fork handling, no exit hook with a deadline.** Pending requests keep a Node process alive until they finish, so a normal exit loses nothing. A process stopped by a signal, and a serverless function frozen after its response, must `await flush()`. The SDK installs no signal handlers.
- **One `report()`**, asynchronous. Called from inside `onDelivery`, it answers `unavailable` with `sdk_thread`, as Python does, so a callback cannot hold up the queue.
- **The AI SDK's step span is mapped.** `@ai-sdk/otel` 1.0 marks step spans with `gen_ai.operation.name: "agent_step"`, which is not in the Python table and would land on `unknown`. This SDK maps it to `step`, the kind `otel-mapping.md` assigns to the AI SDK 7 step. See Decided.
- **Stack traces.** Python cuts an error message at `Traceback (most recent call last)`. This SDK also cuts at the first line of a JavaScript stack (a newline followed by `    at `).
- **Masking.** `mask` may be asynchronous, and is given up after 30 seconds. `patterns` takes JavaScript regular expressions, with their own `\d`, `\w` and `$`. A float that holds a whole number reads as an integer, so a pattern never sees its `.0`. The turn span's attributes make room for the manifest, and pattern names too long for it are refused at startup; in emet-py the manifest can take the span past Emet's limit.
- **`User-Agent` and SDK name** are `emet-sdk-js`. See Decided.

### Parity hazards

Places where a direct port silently produces different bytes. Each needs a test.

- **String length.** Python counts and slices code points; JavaScript counts UTF-16 units. Every limit (255, 1024, 10000, identifier prefixes) counts code points and never splits a surrogate pair.
- **Byte sizes** are UTF-8 lengths of compact JSON, as in Python (`ensure_ascii=False`, no spaces).
- **Timestamps** are ISO 8601 with exactly six fractional digits and `Z`, truncated from nanoseconds. OpenTelemetry JS gives `[seconds, nanoseconds]` pairs; they never pass through a floating-point number.
- **Fixture times exceed 2^53.** The Python fixtures hold nanosecond integers near 1.8e18, which `JSON.parse` rounds. The fixture loader reads them without loss.
- **Regular expressions.** Python's `\A`, `\Z`, inline `(?i)` and Unicode-aware `\s` and `\b` are translated deliberately, and the Python redaction vectors run unchanged.
- **Lone surrogates and NUL** are cleaned as Python cleans them.
- **Non-finite numbers** become `null`.
- **Key order** does not matter on the wire. Fixture comparison uses sorted keys.

## Tech Stack

- **Language:** TypeScript 7.0, `strict`, plus `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`.
- **Runtime:** Node.js 22, 24 and 26.
- **Peer dependencies:** `@opentelemetry/api` >=1.9 <2, `@opentelemetry/sdk-trace-base` ^2.0.
- **Dev dependencies, pinned exactly:** `typescript`, `vitest` 5, `@vitest/coverage-v8`, `@biomejs/biome`, `@types/node`, `ai` 7, `@ai-sdk/otel` 1, `@opentelemetry/sdk-trace-node` 2.
- **Example app:** Next.js with AI SDK 7, in `examples/`, with its own `package.json`.

## Commands

```sh
npm ci                        # install
npm run build                 # tsc -p tsconfig.build.json  → dist/
npm test                      # vitest run --coverage
npm run test:watch            # vitest
npm run lint                  # biome check .
npm run lint:fix              # biome check --write .
npm run typecheck             # tsc --noEmit
npm run fixtures:record       # record spans from real AI SDK runs on the mock model
npm run fixtures:update       # rewrite expected envelopes from the code; review the diff
npm run check                 # lint + typecheck + test + build, what CI runs
npm pack --dry-run            # list what would be published
```

## Project Structure

```
src/                     SDK source, one file per module above
tests/                   Vitest tests, one file per module: envelope.test.ts, transport.test.ts, ...
tests/fixtures/          *.spans.json and *.envelope.json
  pydantic_ai_*.json     byte-identical copies from emet-py, pinned by SHA-256
  ai_sdk_*.json          recorded here from AI SDK 7; this repository owns them
tests/support/           fixture loader, fake HTTP, fake clock
scripts/record-fixtures.ts   records the ai_sdk_* span fixtures
examples/nextjs-ai-sdk/  the example app: one chat route, a scripted mock model, a page
docs/intent/             the confirmed intent
.github/workflows/       ci.yml, release.yml
README.md  DESIGN.md  CHANGELOG.md  CONTRIBUTING.md  SECURITY.md  LICENSE  SPEC.md
```

## Code Style

Small pure functions, named for what they return; module constants in upper case; comments say why, in one line; no classes where a function will do; untyped data enters as `unknown` and is narrowed, never cast.

```ts
// ids.ts
import { createHash } from "node:crypto";

export const SPAN_ID_MAX = 64;
const HASH_LENGTH = 16;
const VALID = /^(?!\.+$)[A-Za-z0-9_.:-]+$/;
const DISALLOWED = /[^A-Za-z0-9_.:-]/g;
// The shape of a hashed id; a raw id already in that shape is hashed too, so it can never equal another's
const HASHED = /:[0-9a-f]{16}$/;

/** Returns the id unchanged when Emet accepts it, otherwise a readable prefix and a hash of the raw id. */
export function identifier(raw: string, limit: number): string {
  const points = Array.from(raw);
  if (points.length <= limit && VALID.test(raw) && !HASHED.test(raw)) return raw;
  const digest = createHash("sha256").update(raw, "utf8").digest("hex").slice(0, HASH_LENGTH);
  const prefix = Array.from(raw.replace(DISALLOWED, "_")).slice(0, limit - HASH_LENGTH - 1).join("");
  return `${prefix}:${digest}`;
}
```

- **Formatting:** Biome, 120 columns, double quotes, semicolons.
- **Naming:** camelCase functions and variables, PascalCase types, UPPER_CASE constants, one-word lower-case file names matching the Python module.
- **Errors:** every public entry point and every processor hook catches everything and logs. Internal functions throw normally.
- **Logging:** `console.warn` and `console.error` with an `Emet` prefix, each distinct message once per outcome change, as Python does. Never log the key, the tenant, the user, content, or an endpoint value.
- **Tests read as sentences:** `test("a failed tool keeps its arguments and loses its stack trace", ...)`.

## Testing Strategy

- **Framework:** Vitest, tests in `tests/`, no network. HTTP, the clock and sleeping are injected, as in Python's `Sender` and `Reports`.
- **Coverage:** 90% of lines and branches, enforced in CI, as emet-py.
- **Levels:**
  - **Unit**, per module. The Python test names in `tests/test_*.py` are the checklist; each ported test keeps its name.
  - **Cross-language parity.** Each `pydantic_ai_*.spans.json` is loaded into OpenTelemetry JS `ReadableSpan` objects and must build its `*.envelope.json` exactly, with the SDK name and version pinned to the fixture's values. The copies are checked against emet-py's SHA-256 digests.
  - **Own fixtures.** `ai_sdk_*.spans.json` are recorded from real `generateText` and `streamText` runs against the AI SDK's mock model, with ids numbered and clocks replaced by their order, as Python's `dump_spans` does. Planned turns: a tool turn with an image and a secret-bearing tool result; a failed tool; a streamed turn. Every value synthetic.
  - **Integration.** A real provider, the real `@ai-sdk/otel`, `turn()`, and a fake Emet endpoint: asserts the batches posted and the delivery result. Covers `generateText`, `streamText`, concurrent turns, and a second processor receiving untouched spans.
  - **Package.** `npm pack`, install the tarball in a clean folder, import it from ESM and from CommonJS, and check the reported version.
  - **README.** Code blocks in the README are type-checked.
- **CI matrix:** Node 22, 24, 26; a `lowest` job on the oldest peer dependency versions accepted; a `latest` job, not required, on the newest `ai`, `@ai-sdk/otel` and OpenTelemetry.
- **Manual, once before release:** the example app against a development Application, then `emet-cli check --last`.

## Boundaries

**Always**

- Run `npm run check` before every commit.
- Write the test first for every behavior ported from Python, and keep the Python test's name.
- Keep fixtures synthetic: no real keys, prompts, tool results or traces.
- Update `CHANGELOG.md` under Unreleased when behavior or the data sent changes.
- Update this spec first when a decision changes.

**Ask first**

- Adding any runtime dependency, or a new peer dependency.
- Any change to what is sent: envelope fields, redaction patterns, the attribute allowlist, limits. It needs the matching change in emet-py and in Emet's contract tests.
- Changing the public API in this spec.
- Changes to CI or release workflows after they are first agreed.
- Creating the GitHub repository, pushing, tagging, or anything that publishes.
- Sending a turn to any real Emet endpoint, production or development.

**Never**

- Publish to npm without the maintainer's explicit approval of that release.
- Write onto spans or baggage, replace a provider, or change sampling.
- Throw into the app from `turn()`, the processor, the queue or `report()`.
- Send to an origin other than `https://app.emet.so` or localhost, or follow a redirect.
- Log or store the key, or put it in a delivery result.
- Commit secrets, or a fixture captured from a real app.
- Weaken a test, a lint rule or the coverage threshold to get to green.
- Edit the `pydantic_ai_*` fixtures: they are copies.

## Success Criteria

1. **Parity:** both `pydantic_ai_*` fixtures build their envelopes exactly, and their files match emet-py's digests.
2. **Own fixtures:** at least three `ai_sdk_*` fixtures recorded from real AI SDK 7 runs on the mock model, each with its expected envelope, none landing a span on `unknown`.
3. **Behavior:** every test in emet-py's `test_turn`, `test_envelope`, `test_transport`, `test_delivery`, `test_worker`, `test_report` and `test_configure` has a ported counterpart or a written reason it does not apply.
4. **Streaming:** a `streamText` turn started inside `turn()` is sent whole, with the README's documented pattern.
5. **Isolation:** in the integration test, a second span processor sees identical spans with and without Emet, and nothing in baggage.
6. **Never throws:** tests inject failures into the processor, the envelope builder, the transport and `onDelivery`, and the app's call still returns its own result.
7. **Quality gates:** `npm run check` passes on Node 22, 24 and 26 with coverage at 90% or more.
8. **Package:** the tarball installs clean, imports from ESM and CommonJS, has no runtime dependencies, and holds only `dist/`, `README.md`, `LICENSE` and `CHANGELOG.md`.
9. **A real turn:** the Next.js example sends one turn to a development Application and the delivery result is captured: `status` `sent`, attributed, not late, no gaps. Confirmed with `emet-cli check --last` if it runs in a project without Python code; see Open Questions.
10. **Docs:** `README.md` (quick start, streaming, serverless, reading a report, what is sent, reference) and `DESIGN.md`, mirroring emet-py's.
11. **Release ready:** `release.yml` builds once from a `v*` tag on `main`, checks the tag against the version, and publishes with provenance through npm trusted publishing after approval in a `release` environment. Version 0.1.0 is published once the maintainer approves.

## Decided

- **`agent_step` maps to `step`** in this SDK. The same line goes into emet-py as a follow-up there.
- **This SDK names itself `emet-sdk-js`** in `telemetry.sdk.name` and the `User-Agent`. To confirm before release: nothing in Emet branches on the exact name `emet-sdk`.
- **Time arguments are milliseconds**, named `timeoutMs`.
- **`cache_write_1h_tokens` is not sent**, as in Python.
- **`turn(values, fn)` holds for streaming** (spike, 2026-12-02, `ai` 7.0.187 and `@ai-sdk/otel` 1.0.187, a real `NodeTracerProvider`, the mock model, one tool call over two steps). The SDK's `AsyncLocalStorage` value was visible in `onStart` for all six spans (`invoke_agent`, two `agent_step`, two `chat`, `execute_tool`) in each case:
  - `generateText` awaited inside `fn`: no span open when `fn` returned.
  - `streamText` with its text awaited inside `fn`: no span open when `fn` returned.
  - `streamText` returned from `fn` as a `Response` and read afterwards: the `invoke_agent` span was open when `fn` returned, and the spans started after it still carried the turn. The processor's rule, that a turn is finished once its block has closed and every span started in it has ended, therefore collects the whole turn. No API change is needed.
- **A closed block is acted on one macrotask later** (found 2026-12-02, building the example). The spike's callbacks were `async`. With a synchronous callback, as in `turn(values, () => streamText(...).toUIMessageStreamResponse())`, the block closed before `streamText()` started its first span a microtask later, so the turn went out empty. `generateText()` starts its first span four microtasks after the call. The processor now waits one macrotask (`setImmediate`) after a callback settles before it treats the block as closed, and `flush()` waits that out. `report()` still sees the block closed at once. Nothing in the API or the data sent changes.
- **The SDK's state is shared across copies of it in one process** (found the same day). Next.js bundles the SDK once with the instrumentation that calls `configure()` and again with each route that calls `turn()`; with module variables, no turn reached the processor. The state lives on `globalThis` under `Symbol.for("emet-sdk.shared.v1")`.

## Open Questions

1. **`emet-cli check --last` in a TypeScript project.** `check` scans Python files and dependency files for its setup findings. It has not been run in a folder without them. If `--last` refuses or reports misleading setup problems, success criterion 9 falls back to reading the delivery file, and the CLI fix is a follow-up in emet-py.
2. **Who creates `FUSEis/emet-ts` and configures npm trusted publishing?** Both need organization rights. Until then this is a local repository.
