# Writing and updating intents

How to write an intent file, how to write its `INTENTS.md` index entry,
and how to keep both in sync. Read this when creating or editing an
intent; otherwise `AGENTS.md` and `INTENTS.md` are enough.

## Intent files

An intent file states what the code is *supposed* to do — behaviors,
contracts, and business rules — not how it does it. It is the source of
truth that tests enforce and implementation follows; when they conflict,
the intent wins (`AGENTS.md`).

Structure — three sections, in this order:

- **Purpose** — what the area does, in two or three sentences. Say what
  it is *for*, not which functions implement it.
- **Behavior and rules** — what it must do, including error behavior and
  edge cases where they matter. Sub-sections (`###`) for distinct
  sub-areas. Prefer concrete, checkable statements (a formula, a cap, a
  rendering rule) over prose.
- **Non-goals** — what it does *not* do, when that clarifies scope.
  Skip the section when nothing needs saying.

Rules:

- Keep it reviewable by a human: short sentences, no implementation
  walkthrough. Code details (function names, DOM ids, state shapes)
  belong here only when they are the contract tests rely on.
- Cross-reference sibling intents by path instead of restating them.
- Update the file in the same change as the behavior it describes, and
  keep its `INTENTS.md` entry in sync.
- When you find an area without an intent, add one.

## Index entries (`INTENTS.md`)

An index entry exists so an agent can decide whether to pull the full
intent into context — not to replace it. Write it as:

- **What the area is** — one short phrase (e.g. "browser-side history
  persistence in `localStorage`, segmented per (server, model)").
- **Why it matters / when to read it** — the payoff or the trigger
  (e.g. "so a refresh does not reset stats"; "Read this before changing
  what is stored").
- **The area map** — a comma-separated list of the sub-areas covered,
  naming the concepts an agent would search for, not their values.

Do **not** repeat specifics in an entry: numbers, caps, thresholds, key
names, formulas, and rule details live in the intent file itself. An
entry that duplicates the file's contents bloats every read of the
directory for no routing value. Keep an entry to a few lines — roughly
the length of the existing entries — and add no entry for a file that
does not exist.

## Keeping it in sync

- A behavior change updates the intent file *first*, then the code
  (`AGENTS.md` working agreement, step 4a).
- If the change alters what an area covers, update its index entry in
  the same commit.
- If the change adds or removes an intent file, update the index and
  the structure bullet in `AGENTS.md` in the same commit.