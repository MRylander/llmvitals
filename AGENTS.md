# AGENTS.md — llmvitals

## Overview

llmvitals is a hosted, web-based monitoring dashboard. A user opens a
public URL in their browser and sees the live status of their locally
running `llama-server`. llama.cpp is the first and only supported backend
for this build; the name and metric model are backend-neutral by design.

## The three pillars

This repository is operated on three pillars: **intent**, **tests**, and
**implementation**.

- **Intent** describes what the code should do: behaviors, API contracts,
  and important business rules.
- **Tests** enforce that the code does what the intent says.
- **Implementation** is the code that does the work.

When there is a conflict, **the intent wins**: a failing test or diverging
implementation is a signal that the test or the code is wrong. If you
believe the intent itself is stale or wrong, raise it and update the
intent first — never silently override the intent, and never silently
override a test.

## Intents and documentation

- Intent lives in intent files under `intents/`: one file per intent,
  named after the area it covers (e.g. `intents/auth.md`). In large or
  complex areas, `intents/` may grow into a nested structure with
  subdirectories as needed.
- `INTENTS.md` at the repo root serves as the lookup directory: a list of
  every intent file with a one-line summary of what it covers. Its
  purpose is efficient lookup — finding the right intent quickly, and
  loading only the context relevant to the task at hand rather than
  every intent. Keep it in sync.
- Every public API and every important business rule should have an
  intent. When you find an area that does not have one, add it.
- Intent files are simple and easy for humans to understand and review.
  Each states: **Purpose** — what the area does; **Behavior and rules** —
  what it must do, including error behavior and edge cases where they
  matter; **Non-goals** — what it does *not* do, when that clarifies
  scope.

## Working agreement

Every task in this repository follows:

1. **Understand** what is being asked before touching anything.
2. **Orient** — start by reading `AGENTS.md` and `INTENTS.md` before any
   further investigation into the current state of the repository, so
   that any change becomes a cohesive part of the whole.
3. **Propose** — describe your understanding of what needs to be done and
   how you propose to accomplish it. Incorporate the user's feedback
   before implementing.
4. **Implement** — only after the user gives the go-ahead:
   a. First, update or create the intent describing the desired behavior
      — any behavioral change MUST be documented in an intent before it
      is implemented.
   b. Write tests for that behavior (test-driven development), run them,
      and confirm they fail before changing any code. A test that passes
      before the change is not validating the new behavior — fix the test
      until it fails for the right reason.
   c. Implement until the new tests pass.
5. **Verify** — all behaviors are covered by tests, and all tests pass,
   including pre-existing ones: a change must not break an existing test
   unless it implements an explicit, documented behavioral change.
   Linting and code style checks pass as well.
6. **Keep docs in sync** — if the work changed structure or behavior,
   update the relevant intent files, the `INTENTS.md` index, and the
   structure section of `AGENTS.md` in the same change.

When planning and implementing, consider edge cases and boundary
conditions, input validation, error handling, and security concerns;
tests should cover these where feasible.

## Command hygiene

Run every command with a reasonable timeout — 60–120 s for quick checks,
300–600 s for `npm install` / `npm test`, and an explicitly configured
duration for long waits (e.g. `bb thread wait`). A hung command is killed
and investigated; never block indefinitely.

## Repository structure

The dashboard itself is a single static file, `index.html` (HTML + CSS
+ vanilla JS, no build step — see `intents/architecture.md`); it is
deployed as-is. Everything else is test tooling (devDependencies only):

- `index.html` — the entire dashboard: one file, one inline
  `<script>` block. Currently the M1 skeleton (see
  `intents/connectivity.md`) plus the M2 server metric section (see
  `intents/metrics.md`): status badge driven by `/health` polling,
  identity line (model / build / total slots) from `/props` with a 60 s
  hot-swap refresh, wall clock, `?server=` / `?poll=` / `?hw=`
  URL-param config,
  a server card grid (gen/prompt tok/s, busy slots + queued, totals
  + tokens/min, decode calls) fed by a tolerant Prometheus parser and
  counter-reset-safe delta math over `/metrics` polling, a slot
  grid (one card per slot from `/slots`: GEN/IDLE state, live tok/s
  from `n_decoded` deltas, progress + context bars, per-request params,
  IDLE placeholders for slots missing from `/slots`; the aggregate gen
  tok/s card is superseded by the sum of live per-slot rates, see
  `intents/slots.md`), the M4 history section (see
  `intents/history.md`): capped rolling buffers (90 chart / 30
  sparkline) for aggregate gen tok/s and active-slot count, data-driven
  canvas line charts with gridlines, current/peak/avg labels, and
  per-slot tok/s sparklines, the M5 request log + composites (see
  `intents/request-log.md` and `intents/metrics.md`): a completed-
  request table (time, slot, tokens, duration, avg gen speed, prompt
  speed) driven by active→idle slot transitions with last-20
  retention and newest-first rows, plus server cards for the KV-cache
  prompt hit rate and all-time average gen/prompt tok/s computed from
  the cumulative counters, and the M6 hardware section (see
  `intents/hardware.md`): GPU/CPU/RAM/disk cards with sparklines fed by
  a 2 s → 5 s `/hw` poll (null → `--`), an auto-hide detection state
  machine with `localStorage` persistence, and an always-visible
  "not detected" pill with a placeholder download pointer, the M7
  speculative-decoding section (see `intents/speculative.md`): visible
  only when the spec counters are non-zero, with acceptance rate, mean
  acceptance length, and per-position values, gen-tok/s threshold
  colors (> 40 green / > 15 amber / else red), a responsive single-
  column breakpoint, and the in-page settings bar (server/hw/poll/theme,
  `localStorage` persistence, see `intents/config.md`), plus the M8 theme
  system (see `intents/theme.md`): four theme options (`system`
  default — follows the OS light/dark preference, undetectable →
  `dark`; `dark`, `light`, `mainframe` tech) applied as a `data-theme`
  attribute
  with CSS custom-property tokens (colors, surfaces, chart line/grid
  colors, radii, background image), chosen via the settings-bar theme
  select (apply immediately + persist) or `?theme=` with the config
  precedence, and theme-aware chart/sparkline stroke colors re-drawn on
  theme change.
- `package.json` — scripts only: `test` (lint first, then
  `node --test test/`), `lint` (ESLint on the *extracted* page
  script), `mock-server` (standalone mock llama-server). No build
  script; devDependencies only (jsdom, eslint); Node ≥ 18.
- `test/` — tests for `index.html` via jsdom, one numbered file per
  milestone (`00-bootstrap.test.js` validates the harness and fixtures,
  `01-connectivity.test.js` the M1 connectivity behavior,
  `02-metrics.test.js` the M2 parser and metric cards,
  `03-slots.test.js` the M3 slot grid,
  `04-history.test.js` the M4 history buffers and charts,
  `05-request-log.test.js` the M5 request log and composites,
  `06-hardware.test.js` the M6 hardware cards and detection,
  `07-spec-settings.test.js` the M7 speculative stats, threshold
  colors, settings bar, and config precedence,
  `08-theme.test.js` the M8 theme system: the four options (three token
  sets + `system` resolution and live follow), default + `?theme=` +
  `localStorage` precedence, the settings-bar select (apply immediately
  + persist, invalid values ignored), and theme-aware chart line/grid
  stroke colors). Page-created
  timers are unref'd so open jsdom windows can never block process
  exit, and the page exposes a `window.llmvitals` API (state, config,
  tick functions, `stop()`) so tests drive ticks without real timers.
  `test/helpers/page.js` loads the real `index.html`, installs a fetch
  stub (map of URL → canned response/rejection), a recording canvas
  2D-context stub, and an optional `matchMedia` stub (jsdom has none;
  used by the `system`-theme tests) before the page script runs, and
  captures page errors (never swallows them). `test/helpers/mock-llama-server.js`
  serves canned,
  contract-shaped `/health`, `/props`, `/metrics`, `/slots` responses
  (plus an additive `/hw` hardware-monitor contract route, see
  `intents/hardware.md`) with per-endpoint overrides.
- `eslint.config.js` — minimal flat config (browser env) for the
  extracted page script, reusing the same extractor as the tests.
- `AGENTS.md` — this file: the operating philosophy, conventions, and
  working agreement for anyone (human or agent) working in this repo.
- `INTENTS.md` — lookup directory of the intent files.
- `intents/` — intent files: what the code is supposed to do.
- `CLAUDE.md`, `.cursorrules`, `.github/copilot-instructions.md`,
  `GEMINI.md` — thin pointer files that direct other coding tools to this
  file; never duplicate this file's content there.
- `LICENSE` — Apache-2.0.
- `.gitignore` — ignores `.vscode/`, `node_modules/`, and
  `local-planning/` (private planning docs, intentionally kept out of
  the repo). The `local-planning/` entry must not be removed — it is
  what keeps the planning docs untracked.
