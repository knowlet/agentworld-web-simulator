# Bound System One provider responses before JSON parsing

Base: e6608465fe7b07b1324836c5fad5f8dc31186e3c.

The generator/choice-chat POST path already caps response bodies at 2,000,000
bytes, but the direct System One evaluator called Response.json() without a byte
limit. A valid response with a large ignored extra field was accepted, allowing
unbounded buffering/parsing before schema validation.

Both paths now use that same reader. It counts streamed bytes, not Content-Length
or characters, and copies accepted bytes into one buffer of at most 2,000,000
bytes. Empty chunks are skipped, and a chunk that would exceed the cap is not
copied. cancel() is started and its rejection is handled, but it is not awaited,
so a cancel that stays pending cannot hang the caller and a rejected cancel
cannot replace the size error. The reader lock is released before that error
propagates.

A direct System One body that fails to read after HTTP 200 throws
`ProviderError` with reason `invalid System One response`. The server returns
that to clients as `jev: invalid System One response`, the same failure
`res.json()` produced. Choice validation, successful-call metrics, and failures
that occur before a response are unchanged. The generator path keeps its own
error strings. No request-input or dependency changes are included (separate
PRs #5/#6).

Offline tests use injected synthetic responses, never a real provider:
- Oversized valid JSON with absent or false-small Content-Length is rejected and
  cancel is started. Both cases were accepted on the unmodified base.
- A cancel that never settles, and a cancel that rejects, still report the size
  error.
- Valid JSON exactly at the limit succeeds.
- Multibyte UTF-8 exceeds the byte cap even with fewer characters.
- Malformed JSON and empty responses remain failures.
- A stream error after HTTP 200 is an invalid System One response.
- Accepted one-byte and zero-byte views do not keep their backing buffers alive.

The reader's buffer stays within the cap. A transport can still allocate an
oversized individual chunk before handing that chunk to the reader.
No live model/API/secret is used, and no workflow or deployment change is made.
