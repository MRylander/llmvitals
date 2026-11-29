# Intent: connectivity

## Purpose

Defines how the page talks to a llama-server: the online/offline status
badge, the server identity line (model, build, total slots), and the wall
clock. This is milestone M1 — the skeleton every later milestone builds on.

## Behavior and rules

### Status badge (`GET {server}/health`)

- The page polls `GET {server}/health` every `poll` milliseconds
  (default 1000 ms; see `intents/config.md`) and renders an online/offline
  badge from the result.
- A response with HTTP status 2xx means **online**. Anything else — a
  network error, no response, or a non-2xx status — means **offline**.
- **Error behavior:** a failed health check must never throw or crash the
  page. It renders the offline badge, keeps the last-known identity
  values, and polling continues; the next successful health check flips
  the badge back to online.

### Identity line (`GET {server}/props`)

- The identity line shows the model name, llama.cpp build info, and total
  slot count, from `GET {server}/props`.
- The model name comes from `props.model_alias` — never from a
  `llamacpp:model` metric (removed upstream).
- Build info is rendered from `props.build_info` (version, backend);
  total slots from `props.total_slots`.
- `/props` is fetched once at page start and re-fetched on a fixed
  60-second refresh interval.
- **Hot-swap:** if a refresh returns a changed `model_alias` (the user
  swapped the loaded model), the displayed identity updates.
- **Error behavior:** a failed `/props` fetch (any error, or non-2xx)
  keeps the last-known identity values, does not throw, and does not
  change the online/offline badge. The next successful refresh updates
  the identity again.

### Wall clock

- The page shows the local wall-clock time, updated every second
  (independent of the health poll interval).

### Testability

- The polling/state logic lives in plain functions (one tick per
  endpoint plus the clock update) driven by `setInterval` with the
  configured delays. The page exposes its state, config, tick
  functions, timer delays, and a `stop()` on `window.llmvitals` so the
  jsdom harness can drive ticks deterministically without waiting for
  real timers. The callback registered on the props interval is exposed
  verbatim (`timers.fireProps`) so tests can simulate a 60 s tick
  firing.

## Non-goals

- No in-page settings bar or `localStorage` persistence yet (URL params
  only; see `intents/config.md` — the settings bar lands
  with later polish work).
- No metrics, slots, charts, or request log — those are later
  milestones building on this skeleton.
- No reconnect/backoff logic: the page simply keeps polling at the
  configured cadence.
