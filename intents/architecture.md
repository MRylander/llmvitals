# Intent: architecture

## Purpose

Defines the structural constraints of the llmvitals dashboard: what the
shipped page is made of, how it is deployed, and how it stays testable
without a build step. Every milestone and every change to `index.html`
must respect this intent.

## Behavior and rules

### The shipped page

- The entire dashboard lives in **one file**: `index.html` — HTML + CSS +
  vanilla JS, no framework, no build step, no bundler, no transpilation.
  It is deployed to any static web host and runs in the user's browser.
- `index.html` must stay a **reasonable size** — small enough to keep
  in context comfortably and reviewable by hand. There is **no numeric
  line target**: a hard budget would just be amended every time a
  feature lands, which is the churn this rule avoids. Instead, growth
  is judged against this standard, and if a feature would make the file
  unreasonably large, the intent must be revised first (e.g. the
  feature is dropped or split) — never silently exceeded.
- No `npm run build` or any other build script exists; the only
  scripts in `package.json` are `test` (lint first, then
  `node --test test/`), `lint`, and `mock-server`.
- Tooling (jsdom, eslint) lives in **devDependencies only** and is used
  exclusively by `test/`, `npm run lint`, and `npm run mock-server`.
  Nothing from `node_modules/` is bundled, imported, or referenced by
  the page. The page ships as-is.

### The page's script block

- `index.html` contains a `<main>` element and a single inline
  `<script>` block that holds all page JavaScript. Tests and the linter
  operate on the *extracted* script content, not the HTML.

### Layout

- Metric/slot/hardware cards sit in a shared auto-fill card grid
  (`repeat(auto-fill, minmax(150px, 1fr))`). At 719px and below (the
  `max-width: 719px` media query) every card grid collapses to a single
  column and the settings inputs go full width.
- The history section's two aggregate charts use their own two-column
  grid (`.charts`: `1fr 1fr`) instead of the generic card grid, and the
  chart canvases are sized to fit their cards at any width (`width: 100%`
  with the aspect ratio preserved) — a chart must never overflow its
  card.

### Testability rules

The page has no framework and no build, so it is tested by loading the
real `index.html` in a jsdom document (`test/helpers/page.js`) and the
"server" is a canned-response fixture (`test/helpers/mock-llama-server.js`)
matching the llama.cpp endpoint contract. The rules that keep this
possible:

- **Pure functions where possible.** Computations (rate deltas,
  percentages, clamping, metric parsing) must be plain functions with
  explicit inputs and outputs so tests can call them directly without a
  DOM or a server.
- **Injectable poll intervals.** The page must read its polling interval
  from configuration (URL params / settings / localStorage) rather than
  hard-coding timers, and tests must be able to control or fake time
  (e.g. via jsdom `pretendToBeVisual` / injected intervals) — no test
  may wait for a real 1000 ms tick.
- **Stubbed fetch.** All server access goes through the global
  `fetch` with absolute or relative URLs, so tests replace
  `window.fetch` with a stub (map of URL → canned response or rejection).
  No `XMLHttpRequest`, no service worker, no `new EventSource`.
- **Stubbed canvas.** All charting draws through the 2D context obtained
  from a `<canvas>` element. jsdom has no canvas implementation, so the
  page helper installs a *recording* 2D-context stub (fillRect, stroke,
  lineTo, moveTo, fillText, beginPath, clearRect, ...) before page
  scripts run; chart tests assert on the recorded draw calls instead of
  pixels. Page code must not depend on canvas-specific capabilities
  (e.g. it must not call `getContext("2d")` and use WebGL features).
- **Stubbed matchMedia.** jsdom has no `window.matchMedia`; the page
  helper accepts a test-provided stub installed before the page script
  runs (like the fetch stub) so the `system` theme's preference
  resolution and live-follow can be tested (see `intents/theme.md`).
  Page code must treat a missing `matchMedia` as "undetectable"
  (fall back to `dark`), never as an error.
- **Errors are not swallowed.** The page harness must surface
  uncaught page-script errors and rejected page promises as test
  failures. Tests that stub `fetch` to reject must observe the failure.

### Mock llama-server

- `test/helpers/mock-llama-server.js` serves `/health`, `/props`,
  `/metrics`, and `/slots` with canned responses in the exact shapes
  the dashboard consumes (see the endpoint intents). It is used
  in-process by tests and standalone via `npm run mock-server`.
- It supports per-endpoint response overrides so later milestones can
  serve active slots, counter values, etc., without editing the fixture
  defaults.

## Non-goals

- No server-side rendering, no proxy/tunnel: the page talks directly to
  the user's local llama-server from the browser.
- No framework, no module system in the page (single plain `<script>`),
  no TypeScript, no CSS preprocessor.
- No production dependencies of any kind.
