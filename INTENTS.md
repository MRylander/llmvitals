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
  canvas chart contract (y-scale, gridlines, current-value labels).
- [`intents/request-log.md`](intents/request-log.md) — the M5
  completed-request log: active→idle transition detection, entry
  fields and the start/first-decoded/completion timing model (gen vs
  prompt phases, unobservable phases render `--`), last-20 retention,
  newest-first rendering.
- [`intents/hardware.md`](intents/hardware.md) — the M6 hardware
  section: GPU/CPU/RAM/disk cards + sparklines consuming the `/hw` JSON
  contract (linked, not copied), the detection state machine (2 s fast
  poll → 5 s steady poll, 3 failures back to not-detected, `localStorage`
  persistence), null → `--` rendering, `gpus: []` hiding only the GPU
  cards, and the "not detected" pill with a placeholder download pointer.
- [`intents/config.md`](intents/config.md) — URL-parameter configuration:
  `server` (default `http://localhost:8080`), `hw` (default
  `http://localhost:8083`), and `poll` (default 1000 ms), with validation
  rules and fallbacks to defaults.
