# Intent: hardware

## Purpose

Defines the M6 hardware section of the llmvitals dashboard: GPU (multi-GPU),
CPU, RAM, and disk cards with sparklines, consuming the `/hw` JSON contract
of the local hardware monitor app; the detection state machine that shows
the section when the app is running and auto-hides it when it is not; and
the always-visible "hardware: not detected" pill with a placeholder pointer
to the (future) download.

## Behavior and rules

### The `/hw` contract

- The page polls `GET {hw}/hw` against the base URL from the `hw`
  configuration (see `intents/config.md`, default
  `http://localhost:8083`). The page is a **pure consumer** of the
  contract below — it does not run or define the hardware monitor app.
- Contract (field names are exact):
  - `gpus` — **always an array** (one entry per GPU), each entry:
    `name`, `util` %, `temp` °C, `power` W, `power_limit` W, `fan` %,
    `clock_gpu` MHz, `clock_mem` MHz, `vram_used` / `vram_total` /
    `vram_free` MiB
  - `cpu` — `percent` %, `freq_mhz` MHz, `cores_physical`,
    `cores_logical`
  - `ram` — `used_gb` GB, `total_gb` GB, `percent` %
  - `disk` — `path`, `used_gb` GB, `total_gb` GB, `percent` %
- Units are percent 0–100, °C, W, MHz, MiB, GB, and an unavailable
  value is `null`.
- A response that is not ok, does not parse as JSON, or is not an object
  with a `gpus` array is treated exactly like a failed poll (below).

### Detection state machine

- **States:** `not-detected` and `enabled`. The page starts
  `not-detected` — the section is hidden until the first success.
- **Cadence:** while `not-detected` the page polls every **2000 ms**
  (`HW_FAST_MS`, fast); while `enabled` it polls every **5000 ms**
  (`HW_STEADY_MS`, steady). Both are named constants, exposed for tests.
  On page load, if the persisted enabled flag is present (below), the
  page starts at the steady cadence instead of the fast one (the
  decision is a pure function of the stored flag, `initialHwInterval`).
- **First success** → `enabled`: the section is shown, the pill switches
  to "enabled", and the enabled state is persisted to `localStorage`
  (key `llmvitals.hw`, value `1`).
- **Failures:** every failed poll (fetch rejection, non-2xx, unparseable
  or contract-malformed body) increments a consecutive-failure counter.
  While `enabled`, fewer than **3** consecutive failures keep the section
  visible with the last-known values (same tolerance as every other
  section — see the other intents). **3 consecutive failures**
  (`HW_FAILURE_LIMIT`, named constant) → `not-detected`: the section is
  hidden, the pill switches to "not detected", the persisted flag is
  removed, and polling returns to the fast cadence. Any success resets
  the counter to 0.
- `localStorage` access is wrapped in try/catch: a storage that throws
  (e.g. privacy mode) degrades to non-persistent detection, never a
  page error.

### Cards

- **GPU cards:** one card per entry of `gpus`, rendered in order. A card
  shows: GPU name (index fallback when the name is missing), utilization
  %, temperature °C, power draw / limit W, fan %, core / memory clocks
  MHz, and VRAM used / total MiB, plus a utilization bar and an
  utilization sparkline. `gpus: []` hides **only the GPU cards**; the
  CPU, RAM, and disk cards still render.
- **CPU card:** utilization %, frequency MHz, physical / logical cores.
- **RAM card:** used / total GB, utilization %.
- **Disk card:** system-partition path, used / total GB, utilization %.
- **Unavailable values render `--`** — a `null` field (e.g. `fan`,
  `clock_gpu`, on a GPU where the sensor is unavailable) renders `--`
  for just that value. No value in the DOM is ever `NaN`; a missing
  sub-object (e.g. no `cpu`) renders that card's values as `--`.
  (Never crash on unavailable sensor values — the app side maps them
  to `null`; the page side maps `null` to `--`).
- Numbers are rendered with the page's usual value formatting
  (`intents/metrics.md` `formatValue`).

### Sparklines

- The hardware sparklines reuse the M4 chart contract
  (`intents/history.md`): `drawLineChart` with no grid, capped at
  `SPARKLINE_CAP` (30) via `pushCapped`, one sample per successful `/hw`
  poll.
- Sampled series: per-GPU utilization %, CPU %, RAM %, disk %. `null`
  values are not sampled. The per-GPU buffers are re-created (reset)
  when the GPU count changes between polls.

### The pill and the placeholder download pointer

- The pill is in the top bar and is **always visible** (it is the only
  trace of the hardware section while it is hidden): "hardware: not
  detected" while `not-detected`, "hardware: enabled" while `enabled`.
- While `not-detected` the pill is accompanied by a **placeholder**
  "download" link pointing at the project's release page. The full
  download flow — OS detection from the user agent, instructions
  overlay, per-OS artifact links — is **out of scope** (it needs real
  release artifacts).

### Testability

- The hardware surface on `window.llmvitals`: `tickHw()`,
  `renderHardware()`, and the named constants `HW_FAST_MS`,
  `HW_STEADY_MS`, `HW_FAILURE_LIMIT`, plus the pure
  `initialHwInterval(storedFlag)` → ms.
- Stable DOM ids: `hw-pill`, `hw-download`, `hardware-section`,
  `hw-gpu-grid`, `hw-gpu-{i}-util|temp|power|fan|clock|vram` (and
  `hw-gpu-{i}-util-fill`, `hw-gpu-{i}-spark`), `hw-cpu-percent|freq|cores`
  (+ `hw-cpu-spark`), `hw-ram-percent|used` (+ `hw-ram-spark`),
  `hw-disk-percent|used|path` (+ `hw-disk-spark`).
- The `hw` state lives on `state.hardware`
  (`{ detected, failures, data, spark }`), so tests can inspect it and
  drive `tickHw()` without real timers.

## Non-goals

- No hardware monitor app, no `/hw` server, no CORS — that is a
  separate future project.
- No download-flow UX: no OS detection, no instructions overlay, no
  per-OS artifact links (it needs real release artifacts).
- No AMD (`rocm-smi`) or other GPU backends beyond what the contract
  already allows (a later phase).
- No per-GPU temperature/power sparklines — utilization only.
- No hardware history charts beyond the 30-sample sparklines.
