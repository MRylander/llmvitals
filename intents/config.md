# Intent: config

## Purpose

Defines how the page is configured via URL parameters: which llama-server
to talk to, which hardware monitor to talk to, and how often to poll the
server.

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
- **Precedence:** URL parameters override the defaults. When a parameter
  is absent, the default applies.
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

## Non-goals

- No `slots` or other parameters yet — they land with the milestones that need them.
- No in-page settings UI. The one `localStorage` exception is the
  hardware enabled-state flag owned by `intents/hardware.md`; the
  configuration itself remains URL params only.
