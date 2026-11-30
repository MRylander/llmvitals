# Intent: speculative decoding stats (M7)

## Purpose

Defines the speculative-decoding section of the llmvitals dashboard:
which `/metrics` counters it consumes, when the section is visible, and
how its values are computed. Also carries the M7 polish rule for the
gen tok/s threshold colors on the existing server card.

## Behavior and rules

### Counters consumed

- `llamacpp:spec_decode_num_draft_tokens_total` — draft tokens generated.
- `llamacpp:spec_decode_num_accepted_tokens_total` — draft tokens accepted.
- `llamacpp:spec_decode_num_drafts_total` — verification steps.
- `llamacpp:spec_decode_num_accepted_tokens_per_pos_total{position=N}` —
  per-position accepted counts, **only present when the server uses
  speculative decoding**; consumed only when present.

### Visibility rule

The speculative section is **absent from the DOM** — not merely hidden or
empty — while all three counters are 0 (or unknown, i.e. before the first
successful `/metrics` sample). It appears as soon as any counter is
non-zero and is removed again if a later sample reports all zeros. A
failed `/metrics` fetch keeps the last section state (same error
behavior as `intents/metrics.md`).

### Formulas

Computed client-side from the cumulative counter values of the most
recent successful sample; the pure functions are exposed on
`window.llmvitals` (`specAcceptPct`, `specMeanLen`,
`perPositionAccepted`):

- **Acceptance rate** = `accepted / draft_tokens × 100` (percent).
- **Mean acceptance length** = `1 + accepted / drafts`.
- A **zero denominator** (draft_tokens ≤ 0, or drafts ≤ 0) is unknown
  and renders `--`, never a division by zero.
- Per-position values are rendered in ascending position order
  (e.g. `pos 0: 60 · pos 1: 30`) only when the server provides the
  per-position series; with none present the per-position line is empty.

### Gen tok/s threshold colors (M7 polish)

A pure function (`genTpsColorClass`, value → color class) is applied to
the aggregate gen tok/s value on the existing "gen tok/s" card
(`intents/metrics.md`): **> 40** → green, **> 15** → amber,
**otherwise** red. Boundaries: exactly 40 → amber, exactly 15 → red
(per "green > 40, amber > 15"). An unknown (non-finite) value carries no
color class. The thresholds are display styling only; no data, state, or
polling behavior changes.

## Non-goals

- No per-slot speculative data (`/slots` carries a `speculative` flag,
  but per-slot spec stats are out of scope).
- No historical/spec charts; the section shows current values only.
