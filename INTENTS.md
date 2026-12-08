# INTENTS.md

Lookup directory of the intent files for this repository. Each entry says
what the intent covers so you can decide whether to pull the full file
into context — the specifics live in the files, not here. Keep this index
in sync with `intents/`; see `intents/writing-intents.md` for how entries
and intent files are written.

## Index

- [`intents/project.md`](intents/project.md) — what llmvitals is: the
  hosted monitoring dashboard, its backend-neutral design, and hosting
  constraints. Read before any scope question.
- [`intents/architecture.md`](intents/architecture.md) — the structural
  constraints: the single-file no-build page, the file-size standard, and
  the testability rules (stubbed fetch/canvas, injectable intervals, mock
  llama-server). Read before any change to `index.html` or the test
  harness.
- [`intents/connectivity.md`](intents/connectivity.md) — how the page
  talks to a llama-server: the online/offline badge, the identity line
  with hot-swap refresh, the wall clock, and offline error behavior.
  Read before changing polling or error handling for `/health`/`/props`.
- [`intents/metrics.md`](intents/metrics.md) — the server metric model:
  which `/metrics` values are consumed, the tolerant Prometheus parser,
  counter-reset-safe rate math, the server cards, and the workload
  composites. Read before changing metric parsing, cards, or rate math.
- [`intents/slots.md`](intents/slots.md) — the slot grid: the per-slot
  GEN/IDLE state machine, live per-slot tok/s, progress and context
  usage, per-request sampling params, and the slot-state map later
  features build on. Read before changing `/slots` handling or the slot
  cards.
- [`intents/history.md`](intents/history.md) — session history and
  charts: the rolling buffers, session peak/average semantics, and the
  data-driven canvas chart contract reused by sparklines. Read before
  changing chart drawing, buffers, or their labels.
- [`intents/request-log.md`](intents/request-log.md) — the
  completed-request log: active→idle detection, the entry timing model
  (gen vs prompt speeds), retention and rendering, and per-series
  persistence. Read before changing how completions are detected or the
  log renders.
- [`intents/history-persistence.md`](intents/history-persistence.md)
  — browser-side history persistence in `localStorage`, segmented per
  (server, model), so a refresh does not reset stats: the tier table,
  bucket shapes and aggregation rules (rollup, trim, LRU eviction),
  the persist/restore wiring, the persisted request log, and the
  "last 24 h" summary and "last 4 weeks" daily table. Read this before
  changing what is stored, how it is aggregated, or the persisted views.
- [`intents/hardware.md`](intents/hardware.md) — the hardware section:
  the `/hw` JSON contract, the detection state machine with its
  `localStorage` flag, the GPU/CPU/RAM/disk cards and sparklines, and the
  not-detected pill. Read before changing `/hw` consumption or hardware
  rendering.
- [`intents/speculative.md`](intents/speculative.md) — the
  speculative-decoding section: the spec counters consumed, the DOM
  visibility rule, the acceptance-rate and acceptance-length formulas,
  and the gen tok/s threshold colors. Read before changing spec stats or
  those colors.
- [`intents/config.md`](intents/config.md) — configuration: the URL
  params, the in-page settings bar, validation rules, and the precedence
  URL > `localStorage` > default. Read before adding or changing a config
  value.
- [`intents/theme.md`](intents/theme.md) — the visual themes: the four
  options, `system` preference resolution and live-follow, how a theme is
  applied and persisted, and theme-aware chart colors. Read before
  changing themes or the theme select.
- [`intents/writing-intents.md`](intents/writing-intents.md) — how
  intent files and their index entries are written and kept in sync.
  Read when creating or editing an intent.
