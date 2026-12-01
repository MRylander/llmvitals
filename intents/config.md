# Intent: config

## Purpose

Defines how the page is configured: which llama-server to talk to, which
hardware monitor to talk to, and how often to poll the server. Config comes
from URL parameters (M1) and the in-page settings bar (M7), persisted to
`localStorage`.

## Behavior and rules

- The page reads its configuration from URL query parameters on load:
  - `server` — the base URL of the llama-server, default
    `http://localhost:8080`. Every fetch the page makes
    (`/health`, `/props`, and all later endpoints) is relative to this
    base.
  - `poll` — the health-check interval in milliseconds, default `1000`.
  - `hw` — the base URL of the local hardware monitor app (M6, see
    `intents/hardware.md`), default `http://localhost:8083`. The `/hw`
    poll is relative to this base. Validated exactly like `server`
    (absolute URL with an `http:`/`https:` scheme; root path normalized
    away).
  - `theme` — the visual theme, default `system`. Must be exactly one
    of `dark`, `light`, `mainframe`, `system`; anything else falls
    through to the next lower level (see `intents/theme.md`).
- **Precedence (M7):** **URL param > `localStorage` > default**, decided
  per value. When a URL param is absent or invalid, a valid stored value
  applies; otherwise the default applies. Invalid values never throw —
  the page always starts with a valid configuration, and invalid stored
  values fall through to the next (lower) level.
- **Validation — `poll`:** the value must parse to a finite, positive
  number. Anything else (missing, empty, non-numeric, zero, negative,
  non-finite) falls back to the 1000 ms default.
- **Validation — `hw`:** the same rules as `server` — anything that does
  not parse as an absolute `http(s)` URL falls back to the default.
- **Validation — `server`:** the value must parse as an *absolute* URL
  with an `http:` or `https:` scheme. Anything else (missing, relative
  or schemeless strings like `localhost:8080`, unparseable input,
  non-http(s) schemes) falls back to the default. A root path is
  normalized away, so `http://host:8080/` and `http://host:8080` are
  equivalent bases.
- Invalid values never throw: the page always starts with a valid
  configuration.

### The settings bar (M7)

- The page shows a settings bar with four controls — **server**, **hw**,
  **poll** (ms), and a **theme** select — plus a save button. On load
  the controls are pre-filled with the *effective* configuration (after
  the precedence above), so what the user sees is what the page
  actually uses.
- **On save:** each input is validated with the same rules as the URL
  params above. A valid value is applied **immediately**: server/hw take
  effect on the next fetch, and a new poll value re-creates the
  health/metrics/slots intervals at the new cadence. An invalid input is
  ignored — the current value is kept, and the invalid input is not
  persisted (saving never throws).
- **Theme:** the theme select is applied and persisted **immediately on
  change** — no save click is needed for a theme change (see
  `intents/theme.md`).
- **Persistence:** after a save (or a theme change), the full resulting
  configuration (`server`, `hw`, `pollMs`, `theme`) is persisted to
  `localStorage` under the key `llmvitals.config` as a JSON object. A
  corrupted (unparseable or non-object) stored value is treated as
  absent.
- `localStorage` access is behind try/catch like the rest of the page:
  a storage that throws degrades to non-persistent configuration, never
  an error.

## Non-goals

- No `slots` or other parameters yet — they land with the milestones that need them.
- The settings bar persists only the four values above; the one other
  `localStorage` key (`llmvitals.hw`, the hardware enabled-state flag)
  is owned by `intents/hardware.md`.
- No settings UI for the chart caps, section layout, or anything else.
