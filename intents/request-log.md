# Intent: request log

## Purpose

Defines the completed-request log of the llmvitals dashboard: how a
finished request is detected from slot state, what each log entry
contains, the timing model behind the per-request speeds, and how long
entries are kept. This is milestone M5; it builds on the per-slot state
map introduced in `intents/slots.md`. The workload-accounting composites
that ship with this milestone (cache hit rate, all-time averages) live in
`intents/metrics.md`.

## Behavior and rules

### Completion detection (active → idle transition)

- A request **completes** when a slot observed **active** (`is_processing
  === true`) in the previous successful `/slots` poll is observed
  **idle** in the current one. That is the only way a log entry is
  created — nothing else (a slot never seen active, a slot still active
  at page load, a failed fetch) ever emits an entry.
- A slot that is active in the current poll but was never observed active
  previously does **not** emit a completion entry (there is no observed
  start).
- A failed `/slots` fetch (network error or non-2xx) neither creates
  entries nor resets timing state; the next successful poll continues as
  if nothing happened.

### Entry fields and the timing model

The page records, per active slot:

- **request start** = the timestamp of the slot's **first active
  observation** (the existing `startTime` from `intents/slots.md`).
- **first decoded token time** (`firstDecodedTime`) = the timestamp of
  the first active sample in which `n_decoded` exceeds 0. If
  `n_decoded` returns to 0 while the slot stays active (task restarted
  between polls), the marker is cleared and re-armed for the restart.
- **completion time** = the timestamp of the first idle observation
  after the active run.
- **prompt token count** = the last finite `n_prompt_tokens` observed
  while the slot was active (idle slots do not carry the field, so the
  completion sample itself is not the source).

A completed-request log entry contains: completion **time**, **slot id**,
**tokens** (the final `n_decoded` of the active run), **duration**
(completion − start), **average gen speed** and **prompt speed**:

- **Prompt phase** ≈ start → first decoded token; **gen phase** ≈
  first decoded token → completion.
- **Prompt speed** = `n_prompt_tokens / (firstDecodedTime − start)`.
- **Average gen speed** = `tokens / (completion − firstDecodedTime)`.
- **A phase that is unobservable renders `--` rather than guessing:**
  if `n_decoded` never exceeded 0 during the run (no
  `firstDecodedTime`), or a phase's duration collapses to zero (e.g. the
  whole request happened inside one poll gap), that speed is unknown
  (`--`) — never a division by zero, never NaN, never 0.
- **Duration** = completion − start; if either timestamp is missing it
  renders `--`.

### Retention and rendering

- The log keeps the **last 25 entries** (named cap, not a magic number);
  older entries are evicted oldest-first.
- Rows render **newest-first** in a table: time (local clock time), slot
  id, tokens, duration (seconds), average gen speed (tok/s), prompt speed
  (tok/s). Unknown values render `--`.
- Log entries have stable element ids (`log-row-{seq}`) where seq is a
  per-entry monotonically increasing sequence number, so eviction never
  renames a surviving row.

### Persistence

- The log persists **per (server, model) series** inside the series
  payload `llmvitals.hist.<id>` (`intents/history-persistence.md`):
  `log` — the last 25 entries, oldest → newest — and `lastSeq` — the
  current sequence number. It rides the same throttled persist cycle
  and flush triggers as the tiers; a new entry marks the series dirty,
  so the next persist or flush writes it (no separate write path).
- **Restored on load:** when the series' identity is (re)known, the
  persisted `log` (capped at 25) and `lastSeq` load back into the
  session state. Restored entries render exactly like live ones
  (newest-first, same `--` rules). Switching models switches the
  visible log; each series keeps its own last 25.
- **The sequence continues across reloads:** a completion after a
  restore gets `lastSeq + 1` — row ids (`log-row-{seq}`) stay unique
  per series forever; `lastSeq` is never reset to 0.
- **At-most-once:** a persist is throttled (≤ once / 15 s); a
  completion that lands inside the throttle window is lost if the page
  is killed before the next persist or the `pagehide`/hidden flush
  fires. A completion is never written twice.

### Interaction with the slot state machine

- The completion record is captured **before** the slot's timing state is
  reset for the next task; all additions to the per-slot state map
  (`firstDecodedTime`, last-seen prompt token count) are additive —
  existing fields keep their meaning (`intents/slots.md`).

### Testability

- The derivations are pure functions exposed on `window.llmvitals`
  (`completionStats`, `cacheHitPct`, `allTimeRate` — the latter two per
  `intents/metrics.md`), unit-testable without a DOM.
- The log is driven through `tickSlots(now)` with injectable timestamps;
  entries are observable on `state.requestLog` (oldest → newest) and in
  the rendered table (newest → first). No test waits for a real tick.

## Non-goals

- No per-request text (`--slots-debug` prompt/generated content), no
  per-request parameter echo, no log export/filtering, no sound or
  notification on completion.
- No composites here — cache hit rate and all-time averages are defined
  in `intents/metrics.md`.
