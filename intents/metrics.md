# Intent: metrics

## Purpose

Defines the server-level metric model of the llmvitals dashboard: how
`GET /metrics` (Prometheus text) is parsed, how rates are computed from
counter deltas, and what the server metric cards show. This is
milestone M2; later milestones (slots, charts, request log, hardware)
build on the same parser and state.

## Behavior and rules

### Metric model

The page consumes a subset of the llama.cpp `/metrics` catalog. Whether a
metric is a **gauge** (current value, read directly) or a **counter**
(cumulative since server start, read via deltas) is fixed by the
catalog:

| Metric | Kind | Used for |
|---|---|---|
| `llamacpp:predicted_tokens_seconds` | gauge | gen tok/s card (smoothed — lags) |
| `llamacpp:prompt_tokens_seconds` | gauge | prompt tok/s card |
| `llamacpp:requests_processing` | gauge | busy slots card |
| `llamacpp:requests_deferred` | gauge | queued sub-line of the busy slots card |
| `llamacpp:tokens_predicted_total` | counter | total generated tokens + tokens/min |
| `llamacpp:prompt_tokens_total` | counter | total prompt tokens + tokens/min |
| `llamacpp:n_decode_total` | counter | decode calls card |

**Supersession (M3, see `intents/slots.md`):** the aggregate gen tok/s
is the **sum of the live per-slot rates while any slot is active**, and
falls back to the smoothed `predicted_tokens_seconds` gauge **when no
slot is active**. The gauge still feeds the card as that fallback (and
is the only source until `/slots` reports an active slot); the per-slot
rate math itself lives in `intents/slots.md`.

### Prometheus parser

- The parser is a **pure function** (string in → metric-name → number map
  out) and must be unit-testable without a DOM or a server.
- It splits the input into lines. Blank lines and `#` comment lines
  (`# HELP` / `# TYPE`) are skipped.
- A data line is `name value` or `name{labels} value`. The label block is
  accepted but ignored; if a metric name appears more than once (e.g.
  one series per label set), the **first** value wins.
- Only finite numeric values are kept (integers, decimals, scientific
  notation; `NaN` / `+Inf` do not match and are skipped).
- **Tolerance:** malformed lines are silently skipped — the parser never
  throws. Unknown metric names are never hard-failed (llama.cpp evolves);
  the parsed map simply carries whatever parsed, and the page reads only
  the names it knows.

### Counters and rates

- Counters reset on server restart, so rates are computed from **deltas
  between consecutive samples**, never from absolute values.
- A negative delta (counter reset, clock going backwards) is **clamped to
  0** — no rendered rate may ever be negative.
- tokens/min = (Δcounter / Δt) × 60, for `tokens_predicted_total` and
  `prompt_tokens_total`.
- Until a second sample exists (or a counter is missing), the rate is
  unknown and rendered as `—`.

### Server metric cards

Rendered in a "Server" card section: gen tok/s (M3-superseded — see
above), prompt tok/s, **busy slots** with a queued sub-line, total
generated tokens with a tok/min sub-line, total prompt tokens with a
tok/min sub-line, and decode calls.

- **Labeling rule:** `requests_processing` counts
  busy *slots*, not requests — the card must be labeled "busy slots",
  never "requests". `requests_deferred` is shown as "queued".
- Values come from the most recent successful sample; a rate that is
  unknown renders as `—`.

### Polling and error behavior

- `/metrics` is polled on the `poll` cadence (default 1000 ms; see
  `intents/config.md`).
- **Error behavior:** a failed `/metrics` fetch (network error or
  non-2xx) keeps the last-rendered values, does not throw, and does not
  touch the online/offline badge. Polling continues; the next successful
  sample updates the cards.

### Testability

- The parser, the counter-rate function, and the metrics tick are plain
  functions exposed on `window.llmvitals` (`parsePrometheus`,
  `counterRate`, `tickMetrics`, `timers.fireMetrics`) so the jsdom
  harness can unit-test the pure functions and drive ticks deterministically
  without real timers.
- `tickMetrics(now)` accepts an **injectable timestamp** (ms since epoch)
  so tests can place samples exactly N seconds apart; the interval
  callback invokes it without one (current wall clock).

## Non-goals

- No per-slot metrics (M3, `intents/slots.md`), no charts,
  request log, or hardware data — later milestones (M4–M6).
- No history/peak tracking yet (M4 adds rolling history).
- No in-page settings; config comes from `intents/config.md`.
