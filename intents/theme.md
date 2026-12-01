# Intent: theme

## Purpose

Defines the page's visual themes: the four available options, how the
theme is chosen (settings bar, URL parameter, `localStorage`), how the
`system` option follows the OS light/dark preference, and how the theme
is applied to the page.

## Behavior and rules

- **Four options:** `system` (the default — follows the OS preference,
  see below), `dark`, `light`, and `mainframe` (dark, technical: sharp
  corners, mono numerals, grid background). The settings-bar select
  shows the labels **dark**, **light**, **mainframe**, **system** —
  label and value coincide for every option.
- **Application:** the effective theme is applied as a `data-theme`
  attribute on the `<html>` element, and the attribute always holds a
  *concrete* theme name (`dark`, `light`, or `mainframe`) — never
  `system`. The base `:root` token block *is* the `dark` theme;
  `light` and `mainframe` override the tokens via
  `:root[data-theme='...']` blocks. The page's colors, surfaces, chart
  line/grid colors, corner radii, and background image are all CSS
  custom properties (tokens) — component CSS only ever references
  tokens.
- **System resolution:** the `system` option resolves to a concrete
  theme at apply time from the OS preference
  (`prefers-color-scheme`): dark preference → `dark`, light preference
  → `light`. If the preference is undetectable — no `window.matchMedia`,
  or neither the dark nor the light query matches — the resolved theme
  is `dark`. If both queries match (a contradictory environment),
  `dark` wins (it is checked first).
- **Live-follow:** while the effective theme is `system`, the page
  listens for OS preference changes and re-applies the resolved theme
  when they fire. Choosing a concrete theme detaches the listeners;
  re-selecting `system` re-attaches them.
- **Selection follows the config precedence**
  (`intents/config.md`): **URL param `?theme=` > `localStorage`
  (`llmvitals.config.theme`) > default `system`**, decided per value.
- **Validation:** the value must be exactly one of the four option
  names. Anything else (missing, empty, unknown, non-string, wrong
  case — including the pre-rename names `aurora` and `porcelain`) falls
  through to the next lower level; invalid values never throw — the
  page always has a valid theme.
- **Settings bar:** a `theme` `<select>` with the four options and the
  labels above. It is pre-filled with the effective theme on load
  (a `system` setting shows "system", not the currently resolved
  theme). On change the value is validated, applied **immediately**
  (no save click needed for a theme change), and persisted with the
  rest of the config. An invalid value (a tampered select) is ignored
  — the current theme is kept and the select is reset to it.
- **Persistence:** the theme is stored inside the same
  `llmvitals.config` JSON object as `server`, `hw`, and `pollMs` (see
  `intents/config.md`). A corrupted stored value is treated as absent.
- **Charts and sparklines** are stroked with the theme's `--chart-line`
  and `--chart-grid` colors, read from the computed style at draw time.
  Changing the theme (including a live re-apply from an OS preference
  change) re-draws the existing charts (aggregate charts, slot
  sparklines, and hardware sparklines) in the new colors.
- **Theme-specific presentation** that is not a plain token (e.g. the
  gradient title for dark/light, mono numerals and wider section
  letter-spacing for mainframe) lives in the theme's CSS block and is
  part of the theme, not a separate setting.

## Non-goals

- No auto-detection of the system preference except through the
  `system` option, which is the first-visit default: once the user
  chooses a concrete theme, the OS preference is no longer consulted.
- No user-defined or per-section themes, no theme marketplace, no
  per-element color overrides.
- No animations or transitions tied to theme changes.
