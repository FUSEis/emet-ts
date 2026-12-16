# Parity with emet-py's tests

Every test in emet-py's `test_turn`, `test_envelope`, `test_transport`, `test_delivery`, `test_worker`, `test_report` and `test_configure` (at commit 2618e0b) has a counterpart here, under the same name where the behavior is the same, except the ones below. Each has a reason it does not apply to the JavaScript SDK.

The SDK tests emet-py added in #33 (commit db2bad1) are ported too, and so is `test_masking` with the masking tests of `test_configure` from #30 (commit 87e646e). `tests/fixtures/masking_vectors.json` holds what emet-py itself returns for the texts, values and whole envelopes those tests cover and more; some ported tests are only there, as vectors.

| emet-py test | Why it has no counterpart |
|---|---|
| `test_turn`: `test_turn_as_a_decorator`, `test_turn_as_an_async_decorator` | `turn()` takes a callback; there is no decorator form. The callback's sync and async returns are tested in `tests/turn.test.ts`. |
| `test_turn`: `test_an_int_enum_is_sent_as_its_number` | JavaScript has no `IntEnum`. A numeric enum member is a number, tested as one. |
| `test_turn`: `test_an_integer_past_the_digit_limit_is_skipped_not_raised` | JavaScript has no limit on the digits of an integer turned into a string, so there is no error to keep from the app. A bigint of any size is sent as its digits. |
| `test_turn`: `test_force_flush_reports_a_turn_in_progress` | OpenTelemetry JS's `forceFlush()` resolves with no value, so it cannot report a turn in progress. It resolves at once (`tests/processor.test.ts`). |
| `test_worker`: `test_turns_are_handled_in_order_off_the_calling_thread` | There is no thread. Ported as "turns are handled in order, off the call that submitted them". |
| `test_worker`: `test_a_forked_child_starts_clean` | Node has no `fork()` that copies a running process. |
| `test_worker`: `test_a_turn_finishing_during_shutdown_is_dropped` | No thread is started, so none can be refused at interpreter shutdown. |
| `test_configure`: the six provider tests (`creates_an_sdk_provider…`, `adds_to_the_apps_provider…`, `uses_the_provider_another_thread_set_first`, `a_provider_that_cannot_take…`, `a_provider_that_refuses…`, `a_provider_that_wraps_the_sdk_works`) | OpenTelemetry JS 2.x removed `addSpanProcessor`. `configure()` returns the processor for the app to pass to its own provider, and never reads, creates or replaces one. |
| `test_configure`: `test_report_on_a_turn_dropped_while_the_app_exits_does_not_wait` | As for the worker: no thread, no `app_exiting`. |
| `test_configure`: `test_areport_reads_back_the_turn_the_block_sent` | There is one `report()`, and it is asynchronous. |
| `test_report`: `test_the_async_read_*` (five tests) and `test_the_async_budget_starts_before_a_thread_is_free` | As above. Python's `areport()` runs each request on a thread; `report()` here awaits `fetch` on the event loop, so there is no thread to wait for. |
| `test_report`: `test_an_open_block_is_seen_from_another_thread` | No threads. The open-block rule is tested from inside the callback and from work that outlives it. |
| `test_report`: `test_the_trace_id_is_sent_in_one_form` with a `UUID` object | JavaScript has no UUID type; every string form Python's `UUID()` reads is tested. |
| `test_report`: `test_the_retry_after_header_is_read_in_any_case` | `fetch` gives header names in lower case, and the transport keeps them so. Tested where it happens: `tests/transport.test.ts`, "gets with headers and never follows a redirect", reads a `Retry-After` header sent in mixed case. |
| `test_transport` and `test_report`: the `urllib.error.URLError`, `ConnectionResetError` and `http.client.IncompleteRead` cases | These are urllib's failures. The same outcomes are tested with `fetch`'s: a `TimeoutError`, an undici connect timeout, and the `TypeError` it rejects with when a connection fails or closes mid-response. |
| `test_masking`: the float in `test_floats_escaped_strings_and_numeric_terms_are_masked` | JavaScript reads `4111111111111111.0` as an integer, so a pattern that ends in `\.0` has nothing to match. The escaped string and the numeric term are tested. |
