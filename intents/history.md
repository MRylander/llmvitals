# Intent: history

## Purpose

Defines the M4 history + charts of the llmvitals dashboard: rolling,
capped history for the aggregate gen tok/s and the active-slot count,
per-slot tok/s sparklines, and the canvas line charts that render them
with gridlines, a current-value label, and session peak/average labels.
Later milestones (M6 hardware sparklines) reuse the same chart contract.

## Behavior and rules

### What is tracked and when

- **History is sampled once per successful `/slots` poll** (the slots
  tick, at the `poll` cadence — see `intents/config.md`), after the
  per-slot state has been updated:
  - **Aggregate gen tok/s** — the same value the "gen tok/s" server card
    shows (`intents/slots.md` supersession: sum of the active slots'
    live per-slot rates while any slot is active, the
    `predicted_tokens_seconds` gauge otherwise). A null value (no gauge
    and no active slots) is **not** pushed.
  - **Active-slot count** — the number of slots in the per-slot state
    map with `active === true`.
- **Per-slot sparklines** live in the per-slot state map from M3 as an
  additive field (`state.slots[id].tpsHist`). A sparkline buffer grows
  **only while the slot is active and a live per-slot rate is known**
  (the first active sample has no rate, so it never starts a
  sparkline). On the **active → idle transition the buffer is
  reset** so the next task's sparkline starts fresh. Idle slots'
  buffers never grow.

### Caps

- The chart buffers (aggregate gen tok/s, active-slot count) are capped
  at **`CHART_CAP` = 90** samples; the per-slot sparkline buffers at
  **`SPARKLINE_CAP` = 30**. Both caps are named constants (exposed for
  tests), not magic numbers.
- Buffers are plain arrays: push newest, **evict the oldest** once past
  the cap. Only finite numbers are ever pushed.

### Peak and average (session)

- **Peak** = the maximum of the chart buffer as currently held (the
  session window, at most 90 samples); **average** = its arithmetic
  mean. Both are rendered per chart (gen tok/s and active-slot count).
  This is the *session* peak/average; all-time averages are a later
  milestone (M5 composites) and are not computed here.

### The chart contract (data-driven drawing)

- Drawing is **purely data-driven**: the series is mapped to 2D-context
  calls by a single function, `drawLineChart(ctx, series, width, height,
  grid)`, so tests can assert on the recorded draw calls from the 00
  harness canvas stub (see `intents/architecture.md`). No pixels, no
  timing, no state reads inside the drawing function.
- Every draw starts with `clearRect(0, 0, width, height)`.
- **Empty series: nothing else is drawn** — no gridlines, no line, no
  `stroke`. The canvas is simply cleared; the labels carry the state.
- **Grid** (`grid` true; used by the two aggregate charts, not by
  sparklines): 3 horizontal lines at the quarter heights
  (¼, ½, ¾ of `height`), each its own path and `stroke`.
- **Line:** one point per finite sample, evenly spaced across the full
  width (first at x = 0, last at x = `width`; a single sample sits at
  the left edge); y comes from the y-scale (below). One path: `moveTo`
  the first point, `lineTo` each subsequent point, one final `stroke`.
  Non-finite values are skipped, never drawn, never crashed on.
- **The y-scale** is a separately testable pure function,
  `yScale(series, height)` → `{ max, toY }`, where `max` is the series
  maximum and `toY(v) = height − (v / max) · height` (v = 0 maps to the
  bottom, v = max to the top). An all-zero or empty series uses a
  **fixed max of 1** so the mapping is defined and **never NaN or a
  division by zero**.

### Labels

- Each aggregate chart shows a **current-value label** (the newest
  sample, inline in the chart title), plus **peak** and **average**.
  Peak and average are rendered with an inline label — `peak: 45.2`,
  `avg: 38.7` — so every number on the card states what it is. All
  three render `--` when the buffer is empty or the value is unknown —
  never `NaN`, `0`, or stale text — with the `peak:` / `avg:` labels
  still visible in that state (`peak: --`). Known values are rendered
  with the page's usual value formatting (intents/metrics.md).
- Sparklines carry no labels; the slot card above them already shows
  the live rate.

### Sparklines

- One sparkline per known slot (the same id set as the slot grid:
  `0 .. total_slots − 1` plus ids observed in `/slots`). A sparkline
  with an empty buffer draws nothing (cleared canvas) and does not
  error.

### Error behavior

- Rendering history and charts never throws: bad or missing data
  (non-finite values, empty buffers, missing canvases) degrades to
  cleared charts and `--` labels.
- A failed `/slots` poll samples nothing and leaves the existing
  buffers and charts untouched.

### Testability

- Pure functions are exposed on `window.llmvitals`: `CHART_CAP`,
  `SPARKLINE_CAP`, `pushCapped(buffer, value, cap)`,
  `yScale(series, height)`, `seriesPeak(series)`, `seriesAvg(series)`,
  `drawLineChart(ctx, series, width, height, grid)`, and
  `renderHistory()`.
- The history buffers live on `state.history`
  (`{ genTps: [], activeSlots: [] }`); the per-slot buffers on
  `state.slots[id].tpsHist`. Tests seed the state directly and drive
  `renderHistory()`; chart drawing is asserted on the recorded
  2D-context calls.
- Chart canvases have stable ids: `chart-gen-canvas`,
  `chart-slots-canvas`, `spark-slot-{id}`. Label elements:
  `chart-{gen|slots}-{current|peak|avg}`.

## Non-goals

- No time axis, no tick labels or legends on the charts (values are
  labels, not axes).
- No all-time (server-lifetime) peak/average — M5 composites
  (`intents/metrics.md`).
- No interactivity (hover, zoom, pause); charts redraw from the
  buffer on every sample.
- No hardware sparklines yet (M6).
