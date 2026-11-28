<!--
How to use this file
--------------------
Share this single file. To initialize a repo (new or existing), save it
as repo-init.md at the repo root and paste everything below this comment
as the first message to your coding agent (Claude Code, Codex, pi, etc.)
in that repo. It bootstraps AGENTS.md and INTENTS.md and installs a
working philosophy that every future session inherits through AGENTS.md.
-->

Let's set up this repository so that every session — this one and future
ones — works from a shared, documented understanding of what the code is
supposed to do.

## The three pillars

We operate this repository on three pillars: **intent**, **tests**, and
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

- Intent lives in intent files under an `intents/` directory at the repo
  root: one file per intent, named after the area it covers (e.g.
  `intents/auth.md`). In large or complex repos, `intents/` may grow into
  a nested structure with subdirectories as needed (e.g.
  `intents/api/auth.md`).
- `INTENTS.md` at the repo root serves as the lookup directory: a list of
  every intent file with a one-line summary of what it covers. Its
  purpose is efficient lookup — finding the right intent quickly, and
  loading only the context relevant to the task at hand rather than
  every intent. Keep it in sync.
- Every public API and every important business rule should have an
  intent. When you find an area that does not have one, add it.

Keep intent files simple and easy for humans to understand and review.
Each should state:

1. **Purpose** — what the area does.
2. **Behavior and rules** — what it must do, including error behavior and
   edge cases where they matter.
3. **Non-goals** — what it does *not* do, when that clarifies scope.

## Working agreement

These rules apply to every task in this repository:

1. **Understand** what is being asked before touching anything.
2. **Orient** — start by reading `AGENTS.md` and `INTENTS.md` before any
   further investigation into the current state of the repository, so that
   any change becomes a cohesive part of the whole.
3. **Propose** — describe your understanding of what needs to be done and
   how you propose to accomplish it. Incorporate the user's feedback
   before implementing.
4. **Implement** — only after the user gives the go-ahead:
   a. First, update or create the intent describing the desired behavior
      — any behavioral change MUST be documented in an intent before it is
      implemented.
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

## Bootstrap (this session)

1. Save this file as `repo-init.md` at the repo root, if it is not
   already there.
2. Create `AGENTS.md` at the repo root (if it already exists, extend it
   rather than overwrite it). It should contain:
   - A short overview of what this repository is and does.
   - The three-pillar philosophy, the intents conventions, and the working
     agreement from this prompt, so future sessions inherit them.
   - A **repository structure** section documenting the basic structure
     and architectural patterns of this repository — important data
     models, schemas, and code patterns. Start it with what exists today
     (even if minimal) and grow it as the repository grows.
   - A pointer to `INTENTS.md`.
   - For a new or blank repository: a reference to `repo-init.md` with an
     instruction to revisit it as part of each task, until the repository
     has grown enough to develop on its own — then the reference can be
     removed.
3. Create thin pointer files for common coding tools that do not read
   `AGENTS.md` natively (e.g. `CLAUDE.md`, `.cursorrules` or
   `.cursor/rules/`, `.github/copilot-instructions.md`, `GEMINI.md`).
   Each should contain only a short instruction to read and follow
   `AGENTS.md` as the canonical repository context — never duplicate its
   content there, and never treat a pointer file as a second source of
   truth.
4. Create the `intents/` directory and the `INTENTS.md` index.
5. Seed the initial intents:
   - If the repository already contains code, derive intents from the
     existing behavior, starting with public APIs and important business
     rules.
   - If the repository is new, create a seed intent capturing the
     project's purpose, scope, and known constraints from the plan or our
     conversation.
6. Before moving on, show me the files you created so I can review them.
