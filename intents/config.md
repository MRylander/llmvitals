# Intent: config

## Purpose

Defines how the page is configured via URL parameters: which server to
talk to and how often to poll it. This is the only configuration surface
in M1.

## Behavior and rules

- The page reads its configuration from URL query parameters on load:
  - `server` — the base URL of the llama-server, default
    `http://localhost:8080`. Every fetch the page makes
    (`/health`, `/props`, and all later endpoints) is relative to this
    base.
  - `poll` — the health-check interval in milliseconds, default `1000`.
- **Precedence:** URL parameters override the defaults. When a parameter
  is absent, the default applies.
- **Validation — `poll`:** the value must parse to a finite, positive
  number. Anything else (missing, empty, non-numeric, zero, negative,
  non-finite) falls back to the 1000 ms default.
- **Validation — `server`:** the value must parse as an *absolute* URL
  with an `http:` or `https:` scheme. Anything else (missing, relative
  or schemeless strings like `localhost:8080`, unparseable input,
  non-http(s) schemes) falls back to the default. A root path is
  normalized away, so `http://host:8080/` and `http://host:8080` are
  equivalent bases.
- Invalid values never throw: the page always starts with a valid
  configuration.

## Non-goals

- No `hw`, `slots`, or other parameters yet — they land with the milestones that need them.
- No in-page settings UI and no `localStorage` persistence — URL params
  only for now.
