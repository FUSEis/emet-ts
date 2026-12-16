# Contributing

Thanks for helping. Bug reports, redaction patterns and fixes are welcome.

## Before you start

- **Security issues** go through private reporting, never a public issue. See [SECURITY.md](SECURITY.md).
- **Larger changes**, such as a new framework or a change to what the SDK sends, start as an issue so we can agree on the shape first. The envelope is shared with the [Python SDK](https://github.com/FUSEis/emet-py): a change to it starts there.
- **Never paste real data**: no Emet keys, prompts, tool results or traces from a real app, in issues, pull requests or fixtures.

## Development

You need Node.js 22 or later.

```sh
npm install
npm run check   # lint, type-check, tests with coverage, build
```

`npm test` runs the tests alone, `npm run lint:fix` formats. CI runs the tests on Node.js 22, 24 and 26, on the oldest OpenTelemetry the package accepts, and on the newest AI SDK, with coverage at 90% or more.

## Fixtures

`tests/fixtures` holds two kinds of spans-in, envelope-out fixtures. Every value in them is synthetic, the secrets included.

- **`pydantic_ai_*`** are byte-identical copies of the Python SDK's fixtures, checked by digest. Never edit them here: rerecord them in emet-py and copy them over.
- **`ai_sdk_*`** are recorded from real AI SDK runs on its mock model. To change what the SDK sends, rerecord and rebuild them, then review the diff:

```sh
npm run fixtures:record && npm run fixtures:update
```

Recording twice gives the same files: ids are numbered, and clocks follow the order of the spans.

`redaction_vectors.json` and `masking_vectors.json` hold what the Python SDK returns for the same inputs, so the two SDKs redact alike. Never edit an expected value: change an input, in `masking_inputs.json` or the first column of `redaction_vectors.json`, and record them again from a checkout of emet-py, which the masking file names by commit:

```sh
uv run --project ../emet-py python scripts/record-vectors.py ../emet-py
```

## Pull requests

- One change per pull request, with tests.
- Update `CHANGELOG.md` under Unreleased when behavior or the data sent changes.
- Pull requests are squash merged once CI passes and a maintainer approves.

## Releasing

Maintainers release from `main`.

1. In a pull request, set the version in `package.json` and `src/version.ts`, and move the changelog's Unreleased entries under the new version.
2. Once it has merged, tag the merge commit `vX.Y.Z` and push the tag. Only repository admins can create release tags.
3. The release workflow checks that the tag is on `main` and matches the version, builds and packs once, tests the package in a clean folder, and waits for a maintainer's approval in the `release` environment. It then publishes to npm through trusted publishing, with provenance.
