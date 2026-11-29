# Intent: slots

## Purpose

Defines the slot grid of the llmvitals dashboard: one card per slot from
`GET /slots`, showing the per-slot state (GEN/IDLE), a live per-slot tok/s
computed from `next_token[0].n_decoded` deltas, a generation progress bar,
context usage %, and the per-request sampling params while a task is
active. This is milestone M3; later milestones (04 sparklines, 05
request log) build on the per-slot state map introduced here.

## Behavior and rules

### Slot count and the grid

- The grid renders one card per slot: the ids `0 .. total_slots − 1` from
  `/props.total_slots`, plus any slot id observed in `/slots` beyond that
  range (tolerance for servers that disagree). Until `/props` has
  succeeded, the grid covers the ids seen in `/slots`.
- A slot id that is **not present in the latest `/slots` response**
  renders as an **IDLE placeholder** card — its state is unknown, and the
  placeholder shows the idle values (`IDLE`, `—` for rates, 0 % bars),
  never an error and never a crash.
- If `total_slots` shrinks (e.g. model hot-swap), stale cards are
  removed on the next render.

### Per-slot state machine (idle → active → idle)

- A slot is **active** when `is_processing === true`; everything else is
  **idle**.
- **Idle guard:** `next_token` exists *only while a
  task runs*; idle slots carry just `id` / `is_processing` /
  `speculative` / `n_ctx`. All `next_token` access is guarded (optional
  chaining), so the idle shape never throws and never renders NaN.
- While active, per-slot values are derived from `next_token[0]`:
  - **Live tok/s** = (n_decoded_now − n_decoded_prev) / Δt, where prev is
    the slot's last *active* sample. The **first active sample has no
    prior value → the rate is unknown and renders `—`** (never 0, never
    NaN). A negative delta (task restarted between polls) clamps to 0.
  - **Progress %** = `n_decoded / (n_decoded + n_remain)` × 100; a zero
    denominator → unknown (`—`), never a division error.
  - **Context usage %** = `(n_decoded + n_prompt_tokens) / n_ctx` × 100;
    `n_ctx` missing or ≤ 0 → unknown (`—`).
  - **Sampling params:** while active, the card shows a fixed subset of
    the per-request `params` that exist in the sample — `temperature`,
    `top_k`, `top_p`, `min_p`, `n_predict`, `seed`. Fields that are
    absent are **omitted, never rendered as 0**. While idle, the params
    line is empty.
- On the active → idle transition the slot's timing state is reset so
  the next task starts fresh (first sample again renders `—`).

### Per-slot state map (foundation for 04/05)

- Per-slot state lives in a map on `state.slots` keyed by slot id, with
  at least `{prevDecoded, prevTime, tps, active, startTime}` plus the
  last derived values (`progressPct`, `ctxPct`, `params`). M4
  (sparklines) and M5 (request log: duration & speed from the
  active→idle transition) build on this map; changes to its shape should
  stay additive.

### Aggregate gen tok/s supersession (see intents/metrics.md)

- While **any** slot is active, the aggregate "gen tok/s" server card
  shows the **sum of the active slots' live per-slot rates** (a slot
  without a rate yet contributes 0). When **no** slot is active, the
  card falls back to the `predicted_tokens_seconds` gauge. This
  supersedes M2's gauge-only display.

### Polling and error behavior

- `/slots` is polled on the `poll` cadence (default 1000 ms; see
  `intents/config.md`), alongside `/health` and `/metrics`.
- **Error behavior:** a failed `/slots` fetch (network error or non-2xx)
  keeps the last-rendered slot cards, does not throw, and does not touch
  the online/offline badge or the server metric cards. Polling
  continues; the next successful sample updates the grid.

### Testability

- The derivations are pure functions exposed on `window.llmvitals`:
  `slotTpsRate(prevDecoded, nDecoded, dtSec)`,
  `slotProgressPct(nDecoded, nRemain)`, `slotContextPct(nDecoded,
  nPromptTokens, nCtx)`, `aggregateGenTps(activeRates, gauge)`.
- `tickSlots(now)` accepts an **injectable timestamp** (ms since epoch)
  so tests can place samples exactly N seconds apart; the interval
  callback is exposed verbatim (`timers.fireSlots`) and the slot timer
  is registered at the `poll` cadence.
- Slot cards have stable element ids (`slot-card-{id}`,
  `slot-state-{id}`, `slot-tps-{id}`, `slot-progress-{id}`,
  `slot-ctx-{id}`, `slot-params-{id}`) so tests can assert on them.

## Non-goals

- No per-slot sparklines or aggregate charts yet (M4).
- No completed-request log: the active→idle transition is captured in
  the state map but not rendered as a log entry (M5).
- No queued/deferred per-slot detail beyond M2's `requests_deferred`
  card; no `--slots-debug` prompt/generated text rendering.
