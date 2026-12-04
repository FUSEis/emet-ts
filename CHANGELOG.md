# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
