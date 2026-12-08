# INTENTS.md

Lookup directory of the intent files for this repository. One line per
intent: the file, and what it covers. Keep this index in sync with
`intents/`.

## Index

- [`intents/project.md`](intents/project.md) — the llmvitals project:
  purpose, scope, and constraints.
- [`intents/architecture.md`](intents/architecture.md) — the single-file,
  no-framework, no-build constraint, line budget, and the testability
  rules (stubbed fetch/canvas, injectable intervals, mock llama-server).
- [`intents/connectivity.md`](intents/connectivity.md) — how the page talks
  to a llama-server: online/offline badge from `/health` polling, the
  identity line (model, build, slots) from `/props` with 60 s hot-swap
  refresh, wall clock, and offline error behavior.
- [`intents/metrics.md`](intents/metrics.md) — the M2 metric model: which
  llama.cpp `/metrics` gauges/counters are consumed, the tolerant
  Prometheus parser rules, counter-reset-safe rate math, the server
  metric cards (incl. the "busy slots" labeling rule), the aggregate
  gen tok/s supersession (sum of live per-slot rates, gauge fallback),
  the M5 workload-accounting composites (cache hit rate, all-time
  average gen/prompt speeds; zero denominators render `--`), and error
  behavior.
- [`intents/slots.md`](intents/slots.md) — the M3 slot grid: per-slot
  GEN/IDLE state machine, live per-slot tok/s from `n_decoded` deltas,
  progress % and context usage %, per-request sampling params, the
  idle-shape guard, slot count from `/props.total_slots` (with IDLE
  placeholders), and error behavior.
- [`intents/history.md`](intents/history.md) — the M4 history +
  charts: rolling capped buffers (90 chart / 30 sparkline) for
  aggregate gen tok/s and active-slot count, per-slot tok/s
  sparklines, session peak/average semantics, and the data-driven
  canvas chart contract (y-scale, gridlines, labeled current/peak/avg).
- [`intents/request-log.md`](intents/request-log.md) — the M5
  completed-request log: active→idle transition detection, entry
  fields and the start/first-decoded/completion timing model (gen vs
  prompt phases, unobservable phases render `--`), last-25 retention,
  newest-first rendering, per-series persistence in the history payload
  (restored on load, the row-id sequence continues across reloads).
- [`intents/history-persistence.md`](intents/history-persistence.md)
  — persisting history per (server, model) in `localStorage`: the
  storage layout (`llmvitals.hist.index` manifest + per-series
  payloads), the declining-granularity tier table (5 min of 1 s, 55 min
  of 1 min, 24 h 05 m of 5 min, 28 complete days), the bucket field legend
  and average-speed semantics (Σgs/Σgc is speed while generating; Σdg
  is exact), the uniform rollup (partial windows, empty → null), the
  retention trim (complete days only, today synthesized at render),
  LRU eviction (25 series / 3 MB, active series protected), the I/O
  and page wiring (1 s sample per successful `/slots` tick with
  counter deltas from `/metrics`, roll-up/trim/evict at persist time,
  ≤1 persist / 15 s plus `pagehide`/`visibilitychange` flush, restore
  + chart seeding on load, model hot-swap), and the populated views:
  the "last 24 h" summary line and the "last 4 weeks" daily table
  (27 complete days + today synthesized; each bucket counted once in
  the finest tier retaining it); quota/corruption degrade to
  non-persistent, never a crash.
- [`intents/hardware.md`](intents/hardware.md) — the M6 hardware
  section: GPU/CPU/RAM/disk cards + sparklines consuming the `/hw` JSON
  contract (linked, not copied), the detection state machine (2 s fast
  poll → 5 s steady poll, 3 failures back to not-detected, `localStorage`
  persistence), null → `--` rendering, `gpus: []` hiding only the GPU
  cards, and the "not detected" pill with a placeholder download pointer.
- [`intents/speculative.md`](intents/speculative.md) — the M7
  speculative-decoding section: the spec counters consumed, the
  visibility rule (section absent from the DOM while all counters are
  0), acceptance rate and mean acceptance length (zero denominators
  render `--`), per-position values only when present, and the gen
  tok/s threshold colors (> 40 green, > 15 amber, else red).
- [`intents/config.md`](intents/config.md) — configuration: URL params
  (`server`, `hw`, `poll`, `theme`) and the M7 in-page settings bar
  (validate + apply immediately + persist to `localStorage`), with
  validation rules and the full precedence URL param > `localStorage` >
  default.
- [`intents/theme.md`](intents/theme.md) — the visual themes (`system`
  default, follows the OS light/dark preference with `dark` as the
  undetectable fallback; `dark`, `light`, `mainframe` tech): applied as
  a `data-theme` attribute with CSS custom-property tokens, chosen via
  the settings-bar select (apply immediately + persist) or `?theme=`
  with config precedence, and theme-aware chart line/grid colors.
