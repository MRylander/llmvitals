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
  metric cards (incl. the "busy slots" labeling rule), and error
  behavior.
- [`intents/config.md`](intents/config.md) — URL-parameter configuration:
  `server` (default `http://localhost:8080`) and `poll` (default 1000 ms),
  with validation rules and fallbacks to defaults.
