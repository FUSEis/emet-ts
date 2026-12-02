# Intent: Emet SDK for TypeScript

**Status:** Confirmed 2026-12-02. Ticket: EM-387.

**Sources:** the Python SDK, [FUSEis/emet-py](https://github.com/FUSEis/emet-py) (README, DESIGN.md), and in [FUSEis/emet](https://github.com/FUSEis/emet): `docs/wiki/decisions/client-libraries.md`, `docs/wiki/decisions/otel-mapping.md`, `docs/integration/vercel-ai-sdk.md`.

## Statement of intent

- **Outcome:** A TypeScript SDK that is the counterpart of emet-py: an OpenTelemetry span processor that reads GenAI-shaped spans, collects only what starts inside `turn()`, and sends the same v1 envelope with the same redaction, batching, stop rule and delivery result. Surface: `turn()`, the processor the app registers with its own provider, `report()`, `flush()`, `onDelivery`, `writeDeliveryFile()`.
- **User:** External customers running agents on the Vercel AI SDK 7 (`@ai-sdk/otel`), on Node.js, both long-lived servers and serverless functions such as Next.js on Vercel. Not FUSE's BFF, which keeps its own exporter.
- **Why now:** `client-libraries.md` commits to a TypeScript SDK that follows the same design, and the Vercel AI SDK reference exporter stays in the customer guide only until it ships. Until then TypeScript customers build their own exporter.
- **Success:** 0.1.0 published on npm from a public `FUSEis/emet-ts`, with:
  1. emet-py's recorded span fixtures (`pydantic_ai_tool_turn`, `pydantic_ai_failed_tool`) producing byte-identical envelopes in TypeScript.
  2. Its own fixtures, recorded from real AI SDK 7 runs on an offline mock model, with the envelope each must build. Every value synthetic.
  3. A Next.js + AI SDK 7 example app sending a real turn to a development Application that `emet-cli check --last` reports as captured: sent in full, attributed, none late, no gaps.
- **Constraint:** Follow the decided design rather than reinvent it:
  - Adds, never replaces: the app's other exporters and sampling are untouched.
  - Nothing written onto spans or baggage; turn values travel in `AsyncLocalStorage`.
  - Nothing throws into the app, `turn()` included.
  - No host-specific dependencies. Serverless uses an explicit `flush()`, for example inside Next.js `after()`.
  - The endpoint is production or localhost only.
  - OpenTelemetry JS 2.x removed `addSpanProcessor`, so the app passes Emet's processor to its own provider setup.
- **Out of scope:**
  - The AI SDK 6 legacy `ai.*` span shape.
  - The edge runtime and browsers.
  - A TypeScript CLI. TS users use the existing Python `emet-cli`, which reads the delivery file.
  - Framework-callback integrations and an OTLP receiver (both rejected in `client-libraries.md`).
  - Migrating FUSE's BFF onto this SDK.
  - Follow-up changes in `FUSEis/emet`: the customer guide update and the contract test pinning the new fixtures.

## Standing assumptions

- **Publishing:** the release is prepared here, but the npm publish is triggered or explicitly approved by the maintainer.
- **Package name:** `emet-sdk` on npm, matching PyPI, if the name is available. Otherwise the name is chosen together.

## How the answers were reached

| Question | Answer |
| --- | --- |
| Which span shape must v1 read? | GenAI shape only (AI SDK 7 / `@ai-sdk/otel`). FUSE's BFF is not the first adopter. |
| Which runtimes? | Node.js only, long-lived and serverless. Sending is an in-process async queue with an explicit `flush()`. Edge is out. |
| How much of the Python surface? | The full SDK surface including `report()` (one async function), plus one Next.js example. No new CLI. |
| What is "done"? | 0.1.0 on npm with the three checks under Success. |
