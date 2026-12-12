# Container-Owned Card Spacing (Approach A)

**Date:** 2026-12-12
**Goal:** Make `.card` a zero-margin element and let the stacking container
(grid / flex `gap`) own all inter-card spacing. Removes the block-flow-era
`margin` + `.card + .card` + context-specific zeroing overrides that produce
inconsistent 20/32/44px gaps across Dashboard, Settings, Fire, and
Investments views.

## Root cause
`.card { margin: 12px 0 }` (theme.css:1188) + `.card + .card { margin-top: 12px }`
(:1192) predate the gap containers the app now uses. Margins do **not**
collapse inside grid/flex, so a card's inherited 12px margin adds on top of the
container's `gap`:

| Stack | Container gap | Current effective gap | After (gap owns it) |
|---|---|---|---|
| `.fire-panel` cards | 16 | 44 / 44 / 28 (inline 16 + inherited 12) | **16 uniform** |
| Dashboard / Settings flex columns | 20 | 20 / 32 alternating | **20 uniform** |
| Investments tools-tab (grid-2 > div > card) | 16 | 12px margins inside 16 gap | **16 grid gap + 28px section overlines** |

Commit `5071e12` papered over the drift with zeroing selectors
(`.grid-2 > .card, .grid-12 > .card, .grid-12 > div > .card { margin: 0 }`)
that missed `.fire-panel > .card`, `.grid-2 > div > .card`, and inline
`marginBottom` overrides. Approach A deletes the whole patch layer: **cards
never carry outer margins; the container owns the rhythm.**

## Files
- `src/theme.css` — the single source of truth for card + disclosure spacing.
  Core rules, zeroing overrides, and mobile media query all live here.
- `src/views/*.tsx` — strip the ~31 inline card-margin overrides; set the one
  deliberate standalone-card exception (the InvestmentsView banner).
- `tests/*` — **no changes.** Verified by grep: no test pins `.card` margins,
  `.card + .card`, or the zeroing selectors. `expenses-layout.test.ts` pins
  `.section-title` / `.hist-sort` / `.hist-filters` / 44px touch targets /
  render order only; `disclosure.test.ts` pins the toggle min-height, chevron,
  and `pointer:fine` rule only.

## Invariant the plan preserves
After the change, no `.card` element has a nonzero outer margin unless it is a
**standalone block-flow card** not sitting in a gap container. Every card that
*does* sit in a grid/flex gap container must have `margin: 0` (by the new base
rule, after the inline overrides are stripped).


---

## Task 1 — `theme.css`: make `.card` zero-margin and drop the patch layer

**Files:** `src/theme.css`

Five edits, all in `theme.css`:

**1a.** Base card rule (line 1188): `margin: 12px 0;` → `margin: 0;`

**1b.** Delete the adjacent-sibling rule (line 1192) entirely:
```
.card + .card { margin-top: 12px; }
```

**1c.** Delete both zeroing-override lines:
- line 458: `.grid-2 > .card, .grid-12 > .card, .grid-12 > div > .card { margin: 0; }`
- line 1659 (inside `@media (max-width: 480px)`): same selector text

**1d.** Mobile media query (line 1657): `.card { padding: 16px; margin: 10px 0; }` → `.card { padding: 16px; }`

**1e. (disclosure normalization)** After the base `.disclosure { margin: 12px 0; }`
rule (line 1204), add a grid-scoped zero so the two grid-level disclosures in
the Investments "add" tab ride the container gap instead of 12px + 16px gap:
```
.grid-2 > .disclosure, .grid-12 > .disclosure { margin: 0; }
```
The 5 in-card disclosures (`.card > .disclosure` in Emergency, SavingsGoals,
AutoInvest) keep the 12px inner margin — they are inner spacing, not stacking.

**Verification (Task 1):** `npx vitest run` passes unchanged (no pin breaks),
and `grep -n 'card + .card' src/theme.css` returns nothing; the only remaining
`grid-2 >` line is the new `.grid-2 > .disclosure` rule.

**Commit:** `style: cards own no outer margin; container gap owns card spacing`

---

## Task 2 — Strip inline card-margin overrides in the 5 gap-container views

**Files:** `DashboardView.tsx`, `SettingsView.tsx`, `ExpensesView.tsx`,
`FirePanel.tsx`, `InvestmentsView.tsx` (5 files; Emergency, SavingsGoals,
AutoInvest panels have **no** inline card margins — nothing to strip).

The base `.card` margin is now `0`, so any inline `style={{ marginBottom: 0 }}`
/ `{{ margin: 0 }}` on a card is a no-op that obscures intent — remove it and
let the base rule + container gap do the work. Any card still carrying a
**nonzero** inline margin inside a gap container is the bug: drive it to `0`.

**2a. DashboardView.tsx** — 10 sites, `style={{ marginBottom: 0 }}` → drop the
whole `style` attribute (these cards set nothing else): lines
344, 381, 424, 449, 454, 468, 497, 521, 544, 558.
```
<div className="card" style={{ marginBottom: 0 }}>   →   <div className="card">
```
(449/454 are `card ai-summary-card` — still drop the `style`; the accent border
comes from the `ai-summary-card` class, not the inline style.)

**2b. SettingsView.tsx** — 7 sites of `style={{ marginBottom: 0 }}` → drop the
`style`: lines 235, 266, 311, 351, 371, 384, 429.
- Line 457: `style={{ marginBottom: 0, borderColor: 'color-mix(in srgb, var(--bad) 25%, var(--card-border))' }}`
  → keep only `style={{ borderColor: 'color-mix(in srgb, var(--bad) 25%, var(--card-border))' }}`.
- Line 302 (nested AI-assistant error card): **do NOT touch** — it sets
  `marginTop: 10` (a deliberate inner offset), not `marginBottom`.

**2c. ExpensesView.tsx** — line 585: `style={{ marginBottom: 0 }}` → drop `style`.

**2d. FirePanel.tsx** — 5 sites:
- lines 100, 246, 518: `style={{ marginBottom: 0 }}` → drop `style`.
- lines 306, 391: `style={{ marginBottom: 16 }}` → drop `style` (the
  `.fire-panel` `gap: 16px` now owns the spacing; the 16 was doubling it).

**2e. InvestmentsView.tsx** — 7 sites of `style={{ margin: 0 }}` → drop `style`:
lines 1737, 1779, 1819, 2116, 2258, 2355, 2511.

**Verification (Task 2):** `npx vitest run` passes. Confirm no stray inline
card margins remain: `grep -rn 'className="card' src/views/*.tsx | grep 'style={{'`
returns **only** the two deliberate exceptions from Task 3
(SettingsView:302 `marginTop: 10` + the InvestmentsView banner), nothing else.

**Commit:** `refactor: remove inline card-margin overrides; container gap now owns spacing`


---

## Task 3 — Set the two standalone block-flow exceptions

These two cards do **not** sit in a gap container, so they need an explicit
margin to keep their spacing after the base `.card` margin is zeroed.

**3a. InvestmentsView.tsx override banner (~line 1396)** — the "Valuation
overrides active" reconciliation banner is a standalone block-flow `.card`
rendered between `.fx-bar` and the KPI grid. It currently sets inline
`marginBottom: 16` (inside a large multi-line `style` object). Replace that
`marginBottom: 16` with a full `margin: '12px 0 16px'` so it keeps 12px top
(space below `.fx-bar`) + 16px bottom (space above the KPI grid). Keep every
other property in that style object: `padding`, `borderColor`, `background`,
`display`, `flexWrap`, `alignItems`, `justifyContent`, `gap`.

**3b. ErrorBoundary.tsx (line 47)** — **leave as-is.** It already sets an
explicit inline `margin: '12px'` and is a standalone block-flow alert card, so
the base-margin change does not affect it. Note it here so a reviewer does not
"clean it up" into a no-op.

**Verification (Task 3):** `npx vitest run` passes; the banner and error
boundary both retain their outer spacing (confirmed visually in Task 4).

**Commit:** `fix: give standalone block-flow cards explicit outer margins`

---

## Task 4 — Verify: full suite + build + visual spot-check

Run in order:
1. `npx vitest run` — the **entire** suite must be green.
2. `npm run build` — clean type-check + bundle.
3. `npm run dev`, then spot-check the four highest-risk surfaces:
   - **FirePanel** (Investments → FIRE & Projection): 4 cards in `.fire-panel`
     now show a uniform **16px** gap (was 44/44/28).
   - **Settings** (2-column grid): both flex columns show a uniform **20px**
     gap (was alternating 20/32).
   - **Investments tools tab** (`grid-2 > div > .card`): cards ride the
     **16px** grid gap; section overlines keep their **28px** top. **Add tab**:
     the two grid-level disclosures now ride the 16px gap (was 28px).
   - **Mobile (≤480px):** cards use 16px padding with no doubled margin.

**Done criterion:** all tests green, build clean, and the four surfaces show
single container-owned gaps with no alternating or doubled spacing.

---

## Review Focus
- **Atomic pairing of Tasks 1 + 2:** zeroing the base margin while leaving
  `marginBottom: 16` on FirePanel:306/391 still doubles the `.fire-panel` gap.
  Both must land in the same review window. A reviewer should not merge Task 1
  alone.
- **In-card vs grid-level disclosure:** Task 1e zeroes only
  `.grid-2 > .disclosure, .grid-12 > .disclosure`. Confirm the 5 in-card
  disclosures (`.card > .disclosure`) still render their 12px inner margin.
- **SettingsView:302 nested error card:** must keep `marginTop: 10` (inner
  offset, not stacking). It is the only `marginTop` on a card in the codebase.
- **Standalone cards:** the InvestmentsView banner (3a) is a block-flow card
  between two elements, so it needs its explicit `margin: '12px 0 16px'`.
  The FirePanel empty-state (Task 2d, line 100) is block-flow but renders at
  the **bottom** of the manage workspace: its former 12px top margin collapses
  with the manage-header's 12px bottom margin, so stripping its inline style is
  visually identical. It only needs an explicit margin later if content is
  ever added below it.

