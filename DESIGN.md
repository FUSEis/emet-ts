# Design

How `emet-sdk` turns an agent's OpenTelemetry spans into what Emet receives, and why it is built this way. The modules named below are in `src/`. It is the TypeScript counterpart of [emet-py](https://github.com/FUSEis/emet-py), and sends the same envelope: where the two differ, this document says why.

## From spans to a turn

```
your app ── turn() ──┐
                     ▼
  TracerProvider ── EmetSpanProcessor ── finished turn ── send queue ── envelope ── batches ── Emet
       │              (processor.ts)                       (queue.ts)  (envelope.ts) (transport.ts)
       └── your other processors, unchanged
```

1. **`turn()`** (`turn.ts`) runs the app's callback inside the SDK's own `AsyncLocalStorage`, holding the turn's values: the tenant, the conversation and the user. Not an OpenTelemetry context key: the store works whether or not the app registered a context manager. Not baggage either, which would be forwarded to every downstream service.
2. **The processor** (`processor.ts`) is the `SpanProcessor` that `configure()` returns, for the app to pass to its own provider. OpenTelemetry JS 2.x has no `addSpanProcessor`, so the SDK never touches the provider. On each span's start the processor reads the store. Spans started outside a `turn()` are ignored, and the processor never writes anything onto a span, so other processors see exactly what they saw before.
3. **A turn is finished** once its `turn()` callback has settled and every span started inside it has ended; a span that outlives the callback, such as a stream the route returns, keeps the turn open. The processor acts on a settled callback one macrotask later, because a framework may start its first span a few microtasks after the call: `streamText()` returns at once. Live turns are capped in number (1000), size (2000 spans) and age (10 minutes), and a turn given up on is reported, not silently dropped.
4. **The send queue** (`queue.ts`) builds and sends turns one at a time, in order, on a later tick than the one that finished the turn, so the app's request only hands the turn over. There is no thread: the queue runs on the event loop and every step of a send is asynchronous.
5. **One state per process** (`shared.ts`). A bundler may load the SDK more than once: Next.js puts one copy in its instrumentation bundle and another in each route's. The turn store, the open turns and the configured pipeline therefore live on `globalThis`, under a versioned `Symbol.for` key, as OpenTelemetry's API keeps its own.

## From a turn to an envelope

`envelope.ts` maps the GenAI spans onto Emet's v1 envelope, following the OpenTelemetry GenAI semantic conventions. It is a port of emet-py's `_envelope.py`, and builds the same bytes from the same spans.

- **Only GenAI spans are kept**: those with a `gen_ai.operation.name`. A kept span whose parent was dropped reattaches to its nearest kept ancestor.
- **The agent span becomes the turn**, even when another span, such as a retrieval, was opened before it. When the top of the tree is a bare model or tool call, a synthetic turn span is added above it, so its content is kept. The turn runs from the first span's start to the last span's end.
- **The AI SDK's step span** (`gen_ai.operation.name: agent_step`) lands on the kind `step`.
- **The final output** is the last model call that finished normally with text and no tool call.
- **The conversation id comes from `turn()`**, never from the spans.
- **Identifiers** outside Emet's charset are sent as a readable prefix and a hash, so two distinct ids never collide. Lengths count Unicode code points, as Python does.
- **Redaction** (`redact.ts`) runs over every string the envelope carries, as the README describes, and counts what it replaced. Its patterns are Python's, with `\b`, `\s` and `\d` rewritten to match what they match in Python's Unicode regular expressions.
- **Masking** (`masking.ts`, `hiding.ts`, `terms.ts`) is the customer's own rules, off unless `configure()` is given a `Redaction` or an `EMET_HIDE_*` variable is set. Hiding replaces a value before it is read into the payload; the other rules run on every string after the secret patterns, on decoded JSON where a string holds some. Names are looked up by their first word rather than with one expression over all of them, so thousands of names do not hold up the event loop. The turn span carries a manifest, `emet.masking`, of which rules ran; its own attributes make room for it, because Emet refuses a span with more than 16 KiB of them. The customer's `mask` function runs last, and a turn it fails on is never sent.
- **Errors** keep their message and lose their stack: a status message is cut at a Python traceback or at the first line of a JavaScript stack.
- **Python's bytes.** Sizes are measured as Python's `json.dumps` writes a value, floats included, and an integer past 2^53 in a tool result keeps every digit.

The mapping is pinned by fixtures (`tests/fixtures/`). The `pydantic_ai_*` files are byte-identical copies of emet-py's, checked by digest, and must build the envelope emet-py builds. The `ai_sdk_*` files are recorded from real AI SDK runs on its mock model by `scripts/record-fixtures.ts`.

## Sending

`transport.ts` sends one turn at a time, as emet-py does.

- **Batches** hold at most 200 spans or 4 MiB and never clip a span; a larger span travels alone. The turn span and `end: true` go only in the last batch, because Emet closes a trace as soon as its turn span arrives.
- **Order and the stop rule.** Batches go in order. The first one Emet does not accept stops the turn: sending the rest would only add to a trace Emet will close incomplete. A batch Emet calls `late` is recorded and the rest still go.
- **Retries.** One per batch, on a timeout, a server error, or a rate limit asking to wait 5 seconds or less, inside a 15-second budget per batch, so each batch reaches Emet before its 30-second idle close. Retrying is safe: Emet ignores spans it already stored.
- **Where it goes.** The `endpoint` option, else `EMET_ENDPOINT`, else production, each checked by one function. Only `https://app.emet.so` or localhost, with the key as a bearer token and redirects refused, so the key cannot be carried anywhere else. Node's built-in `fetch` only: the package has no runtime dependencies.

## The delivery result

`delivery.ts` gives every turn one result with a fixed set of keys, the Python SDK's, in snake case: `sent`, `stopped` or `skipped`, the reason, the trace and conversation, counts, `no_evidence`, and the gaps Emet reported, named by tool. Every judgement in it comes from Emet's answers, so the SDK keeps no copy of Emet's rules; `no_evidence` is read from the last batch's answer, which counts the whole turn. It defines **captured**: sent whole, attributed to a Team, on time, with no gaps. Adding a key is not a `schema_version` bump, since `emet-cli` tolerates missing and unknown keys; removing, renaming or changing the meaning of one is. `emet-cli check --last` reads it from the file `writeDeliveryFile()` saves, written to a temporary file in the same folder and renamed, so a reader never sees half a file. The result never holds the key, the tenant, the user or any content.

## Reading a report back

`report.ts` asks Emet what it found in a turn the app sent: `GET /api/v1/traces/{trace}/report/`, with the same key.

- **The trace id comes from the send.** Emet names the trace in its answer to each batch. The SDK remembers it for the latest 1000 turns, keyed by the turn's id in the process, so `report(sent)` needs no lookup. A turn that was skipped or stopped before Emet named a trace answers `not_sent` with the delivery's reason. So does a turn the queue dropped, so the read does not wait out its budget for a send that will never happen.
- **An open callback is tracked, not inferred.** Asking inside the `turn()` callback answers `not_sent` at once. The SDK keeps the ids of the open callbacks for this. The store cannot tell: work started inside a callback keeps the turn as its current one after the callback has finished.
- **Emet sets the pace, the caller sets the budget.** A `202` carries `Retry-After`, and the SDK waits that long, at least one second, before it asks again. Waiting for the turn to be sent counts against the same budget. It never starts a wait that would leave the next request less than one second, so no request runs past the timeout. The one exception is a call's first request with under a second left, a timeout of 0 included: it gets one second, since a request cannot run in none.
- **Retries.** One per read, on a timeout or a server error, as for a batch. A refused key and a rate limit end the call at once: asking again would not help the first and would deepen the second.
- **The document is not re-modelled.** `ReportResult.document` is the JSON object Emet returned, so a field Emet adds reaches the app without an SDK release. The one check is that a `200` holds a `report` with a `status`, of any value; anything else is `unavailable`, so a page from a proxy never reads as a clear turn. `flagged` is the one reading the SDK does for the app.
- **Never inside `onDelivery`.** `report()` called there resolves at once, because waiting would hold up every turn still to be sent.
- **Only a UUID reaches the URL.** The trace id is parsed before it is put in the path, whether the app passed it or Emet returned it.

## Choices we did not make

- **Stamping turn values onto spans or baggage.** Every other exporter in the app would receive the tenant and the user's email.
- **Creating or registering a tracer provider.** The app owns its provider, its sampling and its other processors; `configure()` returns one more processor for it.
- **Framework callbacks.** One adapter per framework and version, where GenAI spans give one mapping for all of them.
- **Signal handlers or an exit hook.** Pending requests keep a Node process alive until they finish, so a normal exit loses nothing. Handling `SIGTERM` is the app's decision; it can `await flush()` there.
- **Reading `.env` inside the SDK.** A library reaching into the filesystem for configuration surprises the app that owns it; the key comes from the environment, which the app controls.
- **A new transport such as OTLP.** Emet's JSON envelope needs no collector and no extra dependency.
