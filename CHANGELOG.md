# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `configure({ redaction: new Redaction({ ... }) })` masks your own data inside your process before a turn is sent, as in the Python SDK: `hide` withholds tool arguments, tool results, retrieval documents, the user's messages or the user; `hideTools` withholds every call to named tools; `terms` gives each client a stable placeholder keyed with your secret, the same one the Python SDK gives; `patterns`, `pii` and `fields` mask by regular expression, the built-in email pattern or JSON key; and `mask` runs your own function last, sync or async. A turn whose `mask` function fails is skipped as `mask_failed`, never sent unmasked.
- The `EMET_HIDE_*` variables add hiding without a code change, and `EMET_REDACTION_KEY` holds the key for `terms`. A hiding variable that is unknown, or not true or false, turns Emet off.
- A turn sent with `redaction` carries `emet.masking`: which rules ran and how often, never what they matched. With no `redaction`, what is sent is unchanged.
- Delivery results carry `no_evidence`, as Emet reports it: true when the turn's conversation has no tool result or retrieved document, so Emet cannot check its answers. The SDK logs it with the turn's other problems. What counts as captured is unchanged. An Emet that does not report it leaves it false.
- The README shows how to send context that lives in the prompt as a retrieval span.

### Fixed

- A span opened inside `turn()` before the agent, such as a retrieval span, no longer takes the agent's place as the turn: the agent span stays the root, with its `session.id`.

## [0.1.0] - 2026-12-04

### Added

- The first release of the Emet SDK for TypeScript, the counterpart of the [Python SDK](https://github.com/FUSEis/emet-py). It reads the OpenTelemetry GenAI spans of the AI SDK 7 with `@ai-sdk/otel`, and of any framework that follows the GenAI conventions, and sends each turn to Emet in the same envelope the Python SDK sends.
- `configure()` returns Emet's span processor, for your own tracer provider. Without `EMET_APPLICATION_KEY` it logs "Emet is off" once and returns a processor that does nothing.
- `turn(values, fn)` runs one turn of your agent with its tenant, conversation and user. A stream returned from `fn` keeps the turn open until it has been read.
- `flush()` resolves once every finished turn is sent, for serverless functions, for example in Next.js `after()`.
- `report()` reads Emet's report on a turn back into your app. It never rejects.
- `writeDeliveryFile()` saves each turn's delivery result for `emet-cli check --last`.
- A Next.js example in `examples/nextjs-ai-sdk`.

[Unreleased]: https://github.com/FUSEis/emet-ts/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/FUSEis/emet-ts/releases/tag/v0.1.0
