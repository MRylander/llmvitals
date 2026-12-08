# Intent: history persistence

## Purpose

Defines how the llmvitals dashboard persists its history in the browser:
a declining-granularity series of aggregated samples per **(server,
model)** pair, so a page refresh does not reset the stats. This intent
specifies the storage layout, the tier table, the bucket shapes, and the
pure aggregation rules — uniform rollup, retention trim, LRU eviction,
and counter-delta clamping — plus the I/O and page wiring that
persists and restores the series, the persisted request log, and the
populated history views (the "last 24 h" summary and the "last 4
weeks" daily table).

## Behavior and rules

### Storage layout (localStorage)

- Storage backend: **`localStorage`** — synchronous, natively available
  in jsdom (no new test stub surface), and small enough for this data.
  IndexedDB is not used.
- `llmvitals.hist.index` — the **manifest**: an array of
  `{id, server, model, lastSeen}` entries, one per stored series.
  `lastSeen` is the timestamp (ms since epoch) of the series' newest
  sample.
- `llmvitals.hist.<id>` — one **series payload**:
  `{server, model, lastSeen, tiers: {s1: [], m1: [], m5: [], day: []},
  log: [], lastSeq: 0}`.
  - `server` is the normalized server URL (as produced by
    `normalizeServer` — see `intents/config.md`); `model` is the model
    alias (an empty alias is legal — a server polled without a model
    name).
  - `tiers` holds the bucket arrays, one per tier (below).
  - `log` is the persisted completed-request log — the last 25 entries,
    oldest → newest (see `intents/request-log.md`) — and `lastSeq` is
    the monotonic per-series request sequence, restored on load so row
    ids never repeat. A fresh series persists `log: []` and
    `lastSeq: 0`.
- Series are segmented per (server, model) pair so different models can
  be compared later; the comparison UI itself is out of scope here.

### Tiers

| Tier  | Key   | Retention                  | Cap | Contents                    |
|-------|-------|----------------------------|-----|-----------------------------|
| 1 s   | `s1`  | 5 min                      | 300 | `{t, g, s, dg, dp, rq}`     |
| 1 min | `m1`  | 55 min                     | 55  | `{t, gs, gc, gm, sm, dg, dp, rq}` |
| 5 min | `m5`  | 24 h 05 m                  | 289 | same shape as `m1`          |
| daily | `day` | 28 days (complete days only) | 28  | same shape as `m1`          |

**Field legend:**

- `t` = bucket start (**epoch seconds**).
- `g` = gen tok/s; `s` = active-slot count — both only on `s1` records.
- `gs` / `gc` = sum / count of gen-tok/s samples observed in the
  window; `gm` = max gen tok/s; `sm` = max active-slot count.
- `dg` / `dp` = Δgen / Δprompt tokens over the window, each clamped to
  ≥ 0 (`histCounterDelta`) so a server restart (counters reset to 0) is
  safe.
- `rq` = completed requests in the window.

### Average-speed semantics

- **Total tokens generated** over a window = Σ `dg` — exact and
  counter-based, independent of sampling density.
- **Average gen speed** over a window = Σ `gs` / Σ `gc` — the speed
  *while generating*. Idle seconds are never sampled (a null gen rate is
  never stored, same rule as the session charts —
  `intents/history.md`), so this is **not** tokens per wall-clock
  second; it has the same semantics as the session charts' `avg:`
  label. A window with `gc = 0` has unknown average speed (`--`) —
  never a division by zero, never NaN.
- **Peak** over a window = max `gm`; **requests** = Σ `rq`.

### The 1 s record and uniform rollup

- A `s1` record is written **only when a gen rate is observed** (null
  rates are never stored).
- A 1 s record *is* a bucket with `gs = g`, `gc = 1`, `gm = g`,
  `sm = s` — so **one uniform rollup function** works at every level.
- Rollup aggregates the buckets of **one completed window** into one
  bucket at the coarser level:

  ```
  gs = Σgs    gc = Σgc    gm = max(gm)
  sm = max(sm)            dg = Σdg    dp = Σdp    rq = Σrq
  ```

  The result's `t` is the start of the coarser window (epoch seconds),
  supplied by the caller; the function only sums, it does not group.
  Additive fields (`gs`, `gc`, `dg`, `dp`, `rq`) sum; max fields
  (`gm`, `sm`) take the maximum. The same function covers
  `s1 → m1`, `m1 → m5`, and `m5 → day`.
- **Partial windows are legal**: `gc` reflects the observed samples
  only (a window that was generating for 40 of 60 seconds has
  `gc = 40`).
- **Empty input returns `null`** — a rollup never produces a
  zero-count bucket.
- Rollup is **idempotent-safe**: rolling `s1 → m1` and then
  `m1 → m5` over the same samples yields the same buckets as rolling
  the samples directly into 5-min buckets (sums and maxima are
  associative and commutative).

### Trim (retention)

Trim drops buckets outside each tier's retention, given a `now`
timestamp in **ms as an argument** (never read from the clock):

- For each tier, `startOfWindow(now)` = `now` floored to the tier's
  window boundary (for `day`: the local start of day, i.e. local
  midnight).
- **`s1` / `m1` / `m5`:** keep buckets with
  `t ≥ startOfWindow(now) − (cap − 1) · window` — at most `cap`
  buckets, including the (possibly partial) current window.
- **`day`:** keep **complete days only** —
  `t ≥ startOfDay(now) − 27 days` **and** `t < startOfDay(now)`.
  Today's daily aggregate is **synthesized at render time** from that
  day's `m5` + `m1` + `s1`; only complete days are ever persisted, so
  a bucket for today is dropped even if one exists. The 4-week view is
  therefore always 27 complete days + a live synthesized current day.
  **Day-bucket exactness:** `m5` retention (24 h 05 m) exceeds a day
  by just enough that, at the first persist at or after local
  midnight, all 288 `m5` windows of the day that just ended are still
  retained. The trim cutoff aligns to the 5-min window with a
  `(cap − 1) · window` offset: at midnight, cap 289 puts the cutoff
  exactly on the completed day's first window (00:00), which is kept
  until 00:05. The roll-up re-runs while the fine tier still fully
  covers the window, so that first persist re-rolls the day bucket
  from all 288 windows — the persisted daily bucket carries the day's
  exact totals. Cap 288 would not suffice: its midnight cutoff is
  00:05, trimming the day's first window before the first
  post-midnight persist, and the bucket would then freeze with 287
  windows (a 1/288 undercount). The 15 s persist throttle is
  comfortably inside the 5-min margin, so a running page always
  catches the exact re-roll.
- Trim **never mutates its input** and returns a new series object:
  new tier arrays, with the other payload fields (`server`, `model`,
  `lastSeen`, `log`, `lastSeq`) passed through unchanged.

### LRU eviction

- Across all stored series, evict to stay under **25 series** and/or
  **3 MB** (3 × 1024 × 1024 bytes) total payload size. Both caps are
  named constants.
- Eviction order: **oldest `lastSeen` first**; ties break by manifest
  position (the earlier entry goes first). The **active series is
  never evicted** — its key is passed as `protectKey`; if it is the
  only candidate left, eviction stops even if a cap is still exceeded
  (the series cap then degrades to best-effort for the session).
- Eviction is a **pure decision**: it takes the manifest, a size map
  (series id → payload size in bytes; missing ids count as 0), and the
  protected key, and returns the **ids to delete**. The storage slice
  performs the actual `localStorage` deletions.
- **Sizing rationale:** a series at full retention is ≈ 42 KB
  (`s1` ≈ 13 KB, `m1` ≈ 4 KB, `m5` ≈ 20 KB, `day` ≈ 2 KB,
  `log` ≈ 3 KB), so the 25-series cap is ≈ 1 MB — well inside the
  typical 5 MB `localStorage` quota, with headroom for log growth and
  the other `llmvitals.*` keys.

### I/O and wiring

The page holds the current series in memory in `state.hist.series`
(`{key, server, model, lastSeen, dirty, tiers}`) plus persist
bookkeeping on `state.hist`: `lastPersistMs` (the timestamp of the
last persist) and `persistDisabled` (a session flag set when storage
fails). `state.histDeltas` holds the per-poll counter deltas produced
by `/metrics` and consumed by the next history sample.

**1 s records in storage.** A persisted `s1` record carries the
unified bucket shape `{t, gs, gc, gm, sm, dg, dp, rq}` with
`gc = 1`, `gs = gm = g` (the observed gen rate) and `sm = s` (the
active-slot count) — the "a 1 s record *is* a bucket" rule made
concrete, so the same record both seeds the charts and feeds the
uniform rollup. The tier table's `s1` contents column lists the
*semantic* fields (`g`, `s`); in storage they appear as `gs`/`gm`
and `sm`.

**Counter-delta source.** Each successful `/metrics` tick computes
`histCounterDelta` of `llamacpp:tokens_predicted_total` and
`llamacpp:prompt_tokens_total` against the previous tick's values and
stashes the pair on `state.histDeltas` — `null` until the first
delta. The next persisted sample consumes it once (reset to
`null`); a sample that runs before the `/metrics` tick of the same
second carries the previous second's deltas — a ≤1 s lag,
acceptable. A sample whose delta is `null` stores `0` for that field
(the bucket skips it — never negative, never NaN).

**Sample rule.** On each successful `/slots` tick, when a gen rate is
observed **and** the identity is known (a series exists), the page
appends a 1 s record to the in-memory `s1`, sets the series
`lastSeen`, and marks the series dirty. `rq` counts the completions
detected in that tick (the existing active→idle transitions). The
session chart buffers keep working exactly as before. Samples before
the identity is known are dropped (the identity line shows "—" until
then anyway).

**Persist (roll up → trim → evict → write).** A persist rolls up the
windows of the in-memory series (completed and open alike — see the
per-window rule below), trims by retention, evicts if over the LRU
caps, then writes the series payload and the manifest. A window is
complete once its end is at or before the persist timestamp (for
`day`: once that day's local midnight has passed). The roll-up is a **projection, not a consumption**: fine
buckets stay in their own tier until that tier's retention trims
them (which is why `s1` keeps 5 min of 1 s data and `m1` keeps 55
min of 1 min data even after their coarser buckets exist — a sample
therefore appears in `s1` *and* in the `m1` bucket it rolled into
while both retain it). Per window, the coarser bucket is re-rolled
while the window is still open **or** the fine tier still fully
covers the window (window start at or after the fine tier's trim
cutoff); once that coverage is gone, a completed window is frozen if
its coarser bucket exists (re-rolling the surviving subset would
only lose data) and rolled once from what survives otherwise
(partial windows are legal). Because the roll-up runs at persist
time against the in-memory series, a closed browser never loses a
completed window whose fine buckets it stored: the first persist
after a reload re-rolls them. A persist replaces the in-memory
series with its rolled-and-trimmed form (same data within retention,
coarser tiers filled in) and writes the payload shape
`{server, model, lastSeen, tiers, log, lastSeq}` — `log` is the live
completed-request log (capped at 25, oldest → newest) and `lastSeq`
its sequence counter (`intents/request-log.md`).

**Throttle.** At most one persist per `HIST_PERSIST_INTERVAL_MS`
(15 000 ms). A persist is *attempted* on every `/slots` tick that
left the series dirty, but the write is skipped while inside the
throttle window. The first persist of a session (no persist yet) is
immediate. The clock is the tick's timestamp — the same injectable
pattern the ticks use (no `Date.now()` in the tick path).

**Flush triggers.** `pagehide` and `visibilitychange` → `hidden`
flush the dirty series immediately, even inside the throttle window
(wall-clock timestamp). A **model hot-swap** — a `/props` tick whose
`(server, model)` key differs from the active series — first
finalizes (flushes) the outgoing series, then loads (or creates) the
incoming one. A change of the configured server takes effect on the
next identity (`/props`) tick, the same way.

**Manifest upsert.** A persist upserts the active series' entry
`{id, server, model, lastSeen}` in the manifest, with `id` =
`histSeriesKey(server, model)` (the series' storage-key suffix) and
`lastSeen` = the series' newest sample. The eviction decision (the
pure `histEvict`) runs *before* the manifest write, so the written
manifest already excludes evicted ids; evicted payloads are removed
from storage.

**Restore on load.** When the identity is first known, the series
matching `histSeriesKey(config.server, identity.modelName)` is
loaded from storage and the session chart buffers are **seeded**
with the last ≤ `CHART_CAP` (90) `s1` records: `gs` → gen chart,
`sm` → slot chart. A series with no `s1` records (or no stored
series at all) leaves the buffers empty — a fresh session chart. A
stored series is marked dirty on load, so its first persist
re-rolls/re-trims what was stored (see persist above). The
series' persisted request log (≤ 25 entries) and sequence counter
load back into the session state as well, so restored entries render
like live ones and new completions continue the sequence (see
`intents/request-log.md` "Persistence").

**Failure behavior.**
- All storage access goes through the page's safe-storage helpers
  (try/catch; a storage that throws degrades to non-persistent, never
  an error).
- A persist whose write throws (quota, private mode) sets
  `persistDisabled`: no further persist attempts this session; the
  page keeps running and the charts keep updating from memory.
- Corrupted or unknown-shape values are dropped and treated as
  absent: a bad-JSON or wrong-shape series payload starts a fresh
  series for that key (the next persist overwrites the corrupted
  payload); a bad-JSON manifest or a manifest that is not an array of
  `{id, ...}` entries is treated as empty. Nothing crashes.
- **Two tabs on the same series: last-write-wins** — no merge
  (documented v1 limitation).

### Error behavior

- All aggregation functions are total: bad or missing inputs (missing
  fields, empty bucket lists, null or non-finite timestamps or
  counters) degrade to `null` or clamped values — never NaN, never a
  throw.

### Testability

- Pure functions and named constants are exposed on
  `window.llmvitals`:
  - `HIST_TIERS` — `{s1, m1, m5, day}` → `{windowMs, cap}` (the tier
    table above; retention = `cap · windowMs`).
  - `HIST_SERIES_CAP` — 25.
  - `HIST_SIZE_CAP_BYTES` — 3 × 1024 × 1024.
  - `histSeriesKey(server, model)` — the stable key string for a
    series: the normalized server URL (a trailing slash is stripped
    defensively) joined with the model alias by `|`. An empty model
    alias is legal (the key ends with `|`).
  - `histRollup(buckets, t)` — the uniform rollup above; `null` for
    empty input.
  - `histTrim(series, nowMs)` — the retention trim above.
  - `histEvict(manifest, sizes, protectKey, [seriesCap], [sizeCapBytes])`
    — the LRU decision above; the two caps default to the named
    constants.
  - `histCounterDelta(prev, next)` — `max(0, next − prev)`; `null`
    when either input is `null` or non-finite (first sample or a
    counter reset are both safe).
  - I/O and wiring ("I/O and wiring" above):
    - `HIST_PERSIST_INTERVAL_MS` — the 15 000 ms persist throttle.
    - `HIST_INDEX_KEY` — the manifest storage key
      (`llmvitals.hist.index`).
    - `histSeriesStorageKey(id)` — the series storage key for a
      series id (`llmvitals.hist.<id>`).
    - `flushHist([nowMs])` — persist the dirty active series now,
      bypassing the throttle (wall clock when no timestamp is given);
      a no-op while clean or persist-disabled.
    - `state.hist` — `{series, lastPersistMs, persistDisabled}` — and
      `state.histDeltas` — the per-poll counter deltas.
  - Tests seed storage with `createPage({ storage })` (jsdom
    `localStorage` needs no stub) and observe the persisted JSON by
    reading the storage keys back; write counts come from replacing
    `window.localStorage` with a plain-object shim that records
    `setItem` calls per key (jsdom's `Storage` object cannot shadow
    its own methods, so wrapping `setItem` in place does not work). The 25 h integration test drives `tickMetrics` +
    `tickSlots` with injectable timestamps (1 s cadence for the
    `s1`→`m1` roll-up, coarser steps for the long tail).
  - UI ("UI (24 h + 4 weeks)"):
    - `histWindowStats(tiers, windowStartMs, nowMs)` — the window
      stats over the fine tiers, pure (timestamps as arguments);
      returns `{any, dg, rq, gs, gc, gm}` (`gm` is `null` when no
      bucket contributes).
    - `histDailyRows(tiers, nowMs)` — the daily-table rows (newest
      first), pure.
    - `renderPersistedHistory(nowMs)` — renders both views from the
      active series; a page with no identity (no series) renders the
      empty state without error.
    - Element ids: `hist-24h` (summary container),
      `hist-24h-{tokens|avg|requests|peak}`, `hist-weeks` (table
      container), `hist-weeks-table`, `hist-weeks-body`,
      `hist-weeks-empty` (the placeholder row), and `hist-day-<YYYY-MM-DD>`
      (one row per rendered day, local date).
- Every function takes timestamps as arguments: **no `Date.now()`, no
  `localStorage`, no DOM** inside them. Unit tests call them directly
  through the `window.llmvitals` surface
  (`test/history-persistence.test.js`).

### UI (24 h + 4 weeks)

The history section (`intents/history.md`) gains two populated views,
rendered from the active series' tiers **after** the two session
charts: a **"last 24 h" summary line** (four cards) and a **"last
4 weeks" daily table**. Both are text/table views — no new canvas,
no time axis.

**24 h window stats (`histWindowStats`).** The window is
`[now − 24 h, now]`. It aggregates the buckets of the **fine tiers**
(`s1`, `m1`, `m5`) that **overlap** the window — a bucket overlaps
when its start is at or before `now` and its end (start + its tier's
window) is after `now − 24 h`. A bucket's data is always at or before
`now` (samples are written at tick time), so the tick's own fresh
sample (a bucket starting exactly at `now`) is inside the window.
Partial buckets at the window's edges are included whole — they are
real aggregates of real samples; the window is never prorated. The `day` tier is not used for the 24 h stats
(complete days only, and today is never in it).

**Each bucket is counted exactly once — in the finest tier that
retains it.** The roll-up is a projection ("I/O and wiring"), so the
same sample sits in `s1` *and* in the `m1` bucket it rolled into —
and in the `m5` bucket too — while the finer tiers retain it. Summing
every tier's buckets would therefore multiply-count. The rule:

- an `s1` bucket always counts (it is the finest tier);
- a coarser bucket (`m1` or `m5`) counts **only when it lies fully
  outside the finer tier's retention** — its end is at or before the
  finer tier's trim cutoff (the same `startOfWindow(now) − (cap − 1) ·
  window` formula `histTrim` uses, evaluated at the same `now`);
- the single coarser bucket straddling that cutoff is dropped from the
  coarser tier: the part of it the finer tier retains is counted from
  the finer tier, and the part outside is lost — at most one bucket
  per tier boundary (≤ 1 min for `m1`, ≤ 5 min for `m5`). The total
  is thus exact except for that bounded boundary sliver, and a coarser
  bucket is never double-counted.

Fields (the "Average-speed semantics" rules, applied to the window's
buckets): **tokens generated** = Σ `dg`; **requests** = Σ `rq`;
**average gen speed** = Σ `gs` / Σ `gc` (`gc = 0` → unknown);
**peak gen speed** = max `gm`. The result is `{any, dg, rq, gs, gc,
gm}`: `any` is `false` when no bucket overlaps the window (or when
there is no series at all).

**Daily table rows (`histDailyRows`).** The 4-week view is at most
28 rows, newest first:

- **today** — synthesized at render time with the same window stats
  over `[local start of day, now]` from the fine tiers ("Trim": only
  complete days are persisted, so today's aggregate lives in
  `m5`/`m1`/`s1`); it updates as new samples arrive;
- then the **complete days** from the `day` tier, newest first, at
  most **27** (the stored 28th-oldest day is not shown). A day bucket
  exists only if that day had data (the rollup never emits an empty
  bucket), so days without data are omitted, not zero-filled.

**Rendering and empty states.** `renderPersistedHistory(nowMs)` is
invoked on load (startup, and again when the identity is first known
and the series restored), and on every successful `/slots` sample
(the recompute is at most a few hundred bucket iterations — cheap at
1 Hz). Timestamps come from the tick (injectable) or the wall clock
outside ticks; the function itself takes `nowMs` as an argument.

- Values use the page's usual formatting (`formatValue`); average and
  peak carry a ` tok/s` suffix when known.
- **No data in the 24 h window** (or no series): all four summary
  values render `--`; the labels stay visible. Never `NaN`, never
  `0`, never stale text.
- **No daily rows at all**: the table body holds a single placeholder
  row (`hist-weeks-empty`) containing one `--` cell spanning all
  four columns. It is replaced whenever any row renders.
- Dates render as local calendar dates (`toLocaleDateString`).
- The views never throw: missing or malformed buckets (non-numeric
  `t`, missing fields) are skipped.

**Layout.** The summary line is a `.cards` grid (the generic card
grid — it collapses to a single column at ≤ 719 px like every other
card grid). The table reuses the request-log table styling. Both sit
inside the history section, after the chart grid and before the
sparklines; the containers carry `aria-label`s ("last 24 hours",
"last 4 weeks").

## Non-goals

- No IndexedDB (the size does not need it; it would cost an async
  wrapper plus a jsdom stub surface).
- No cross-model comparison UI (the storage layout supports it; it is
  a separate effort).
- No per-poll writes: persistence is throttled (at most once per 15 s)
  plus a `pagehide`/`visibilitychange` flush — see "I/O and wiring".
- No multi-tab merge: two tabs on the same series are
  last-write-wins (documented v1 limitation).
- No new charts: the 24 h summary and the 4-week table are text/table
  views over the stored tiers; the session charts keep their existing
  contract (`intents/history.md`).
- No time-range selection on the views: the windows are fixed (24 h,
  4 weeks) and always end at "now".
