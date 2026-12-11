# FIRE Panel UI Redesign — Design Doc (short)

Date: 2026-12-11 · Status: approved (choices made visually in the brainstorm companion)

## Intent

The FIRE & Projection panel works but reads flat/ugly. Restyle it to a modern
fintech standard ("Glass Hero") — visual only, zero behavior change.

## Owner's visual choices (picked from browser mockups)

1. **Glass Hero** — gradient FIRE-number hero with progress bar + glass stat
   cards, as the top card.
2. **Segmented Capsule** allocation — one horizontal gradient capsule split by
   weight, value rows beneath (with per-holding symbols where available).
3. **Scenario Fan** chart — three labeled curves (conservative dashed slate,
   expected solid indigo, optimistic dashed green) over a soft gradient fill.

## Design

- Visual-only restyle of `src/views/FirePanel.tsx` + `src/theme.css`.
- Hero card: FIRE number (4% label), big gradient text, rounded progress bar,
  "% funded · ~N yrs" line; glass stat cards for scenario end-values.
- Allocation capsule: flex divs with gradient fills per class; rows list
  `label · symbols · value` (symbols from holdings where present).
- Scenario Fan: custom inline SVG (Catmull-Rom-style smooth curves like
  AreaChart), dashed conservative/optimistic, solid expected, labeled.
- Sliders: accent tracks + tabular-nums chips (polish).
- Logic, engine, tests, gating: untouched. Engine tests must stay green.

## Non-goals

No new dependencies, no logic changes, no changes to other panels.
