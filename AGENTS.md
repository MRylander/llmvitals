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
  every intent file with a short summary of what it covers. Its purpose is
  efficient lookup — finding the right intent quickly, and loading only
  the context relevant to the task at hand rather than every intent. Keep
  it in sync.
- Every public API and every important business rule should have an
  intent. When you find an area that does not have one, add it.
- Intent files are simple and easy for humans to understand and review.
  Each states: **Purpose** — what the area does; **Behavior and rules** —
  what it must do, including error behavior and edge cases where they
  matter; **Non-goals** — what it does *not* do, when that clarifies
  scope.
- How intent files and their index entries are written (so an entry is
  enough to decide whether to pull the full intent into context, without
  duplicating its specifics) lives in `intents/writing-intents.md` —
  read it when creating or editing an intent.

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

## Git workflow

Work happens on feature branches in git worktrees — never directly on
`main`, unless the user explicitly asks for work on `main`. Each feature
or fix gets its own branch, checked out in its own worktree, so several
features can progress concurrently without interfering with each other
or with `main`:

- **One branch + worktree per feature.** Cut a short, descriptive branch
  from the latest `main` (e.g. `feat/slot-filters`,
  `fix/history-rollup`) and check it out in `.worktrees/<branch>`:
  `git fetch origin && git worktree add .worktrees/<branch> -b <branch>
  origin/main`. Worktrees live under the git-ignored `.worktrees/`
  directory in the repo root.
- **Each worktree is a full checkout.** Install dependencies there
  (`npm install`) before running `npm test` or `npm run lint`;
  `node_modules/` is not shared between worktrees.
- **Keep the branch current.** Rebase or merge `main` into the feature
  branch as needed, so the final merge stays clean.
- **Squash-merge when ready.** Once the feature is verified (tests and
  lint pass in its worktree), merge it to `main` as a single squashed
  commit with a descriptive message — via `git merge --squash` or a
  squash-merged pull request. `main` stays linear: one commit per merged
  feature.
- **Clean up.** After merging, remove the worktree
  (`git worktree remove .worktrees/<branch>`) and delete the branch;
  run `git worktree prune` to clear stale entries.

Agent environments that create worktrees automatically (e.g. bb's
git-worktree plugin) follow the same rules: work on the per-thread
branch, never on `main` directly.

## Repository structure

The dashboard itself is a single static file, `index.html` (HTML + CSS
+ vanilla JS, no build step — see `intents/architecture.md`); it is
deployed as-is. Everything else is test tooling (devDependencies only):

- `index.html` — the entire dashboard in a single static file (HTML +
  CSS + vanilla JS, one inline `<script>` block, no build step; see
  `intents/architecture.md`), deployed as-is. Its current sections —
  connectivity (status badge, identity line, wall clock), server
  metrics, slot grid, history charts, persisted history (last-24-h
  summary line, last-4-weeks daily table —
  `intents/history-persistence.md`), request log, hardware cards,
  speculative decoding, the settings bar, and the theme system — are
  each specified by their own intent file; see `INTENTS.md` for the
  index and `intents/` for the details. Keep this bullet a short
  orientation only: section behavior belongs in the intents, not here.
- `package.json` — scripts only: `test` (lint first, then
  `node --test test/`), `lint` (ESLint on the *extracted* page
  script), `mock-server` (standalone mock llama-server). No build
  script; devDependencies only (jsdom, eslint); Node ≥ 18.
- `test/` — tests for `index.html` via jsdom: one file per intent
  area, named after it (`bootstrap.test.js` validates the harness,
  fixtures, and the static page layout; `connectivity`, `metrics`,
  `slots`, `history`, `history-persistence`, `request-log`,
  `hardware`, `speculative`, `config`, and `theme` test their matching
  intent in `intents/`; see `INTENTS.md`). Tests drive the page through
  the `window.llmvitals`
  API (state, config, tick functions, `stop()`) instead of real
  timers, and page-created timers are unref'd so open jsdom windows can
  never block process exit. `test/helpers/page.js` loads the real
  `index.html`, installs a fetch stub (map of URL → canned
  response/rejection), a recording canvas 2D-context stub, and an
  optional `matchMedia` stub (jsdom has none; used by the
  `system`-theme tests) before the page script runs, and captures page
  errors (never swallows them). `test/helpers/mock-llama-server.js`
  serves canned, contract-shaped `/health`, `/props`, `/metrics`,
  `/slots` responses (plus an additive `/hw` hardware-monitor contract
  route, see `intents/hardware.md`) with per-endpoint overrides.
- `eslint.config.js` — minimal flat config (browser env) for the
  extracted page script, reusing the same extractor as the tests.
- `AGENTS.md` — this file: the operating philosophy, conventions, and
  working agreement for anyone (human or agent) working in this repo.
- `INTENTS.md` — lookup directory of the intent files.
- `intents/` — intent files: what the code is supposed to do, plus
  `writing-intents.md`, the conventions for writing intents and their
  index entries.
- `CLAUDE.md`, `.cursorrules`, `.github/copilot-instructions.md`,
  `GEMINI.md` — thin pointer files that direct other coding tools to this
  file; never duplicate this file's content there.
- `LICENSE` — Apache-2.0.
- `.gitignore` — ignores `.vscode/`, `node_modules/`, `.worktrees/`
  (per-feature git worktrees — see the Git workflow section), and
  `local-planning/` (private planning docs, intentionally kept out of
  the repo). The `local-planning/` entry must not be removed — it is
  what keeps the planning docs untracked.
