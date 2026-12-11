# FIRE Panel UI Redesign — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restyle the FIRE & Projection panel into the approved "Glass Hero + Segmented Capsule + Scenario Fan" look — visual only, zero behavior change.

**Architecture:** Rewrite the JSX inside `FirePanel.tsx` (same state, props and engine calls — the lifted-state structure from the previous plan stays) and replace the `fire-*` CSS block in `theme.css`. New small pure helpers live in `fire.ts` (capsule segment + SVG path builders) so they are unit-testable.

**Tech Stack:** React 18 + TS, inline SVG (no chart lib), CSS.

**Spec:** `docs/superpowers/specs/2026-12-11-fire-panel-ui-redesign.md`

## Global Constraints

- Zero behavior/logic changes: state, props, engine calls, gating stay exactly as-is; `tests/fire.test.ts` (20 tests) must stay green.
- No new dependencies; no new DB columns; money via `formatMoney`.
- Colors from the app's dark theme (`#020617` canvas, indigo `#818cf8`/`#6366f1`, sky `#38bdf8`, green `#4ade80`, slate text `#94a3b8`).
- `npx tsc -p tsconfig.app.json --noEmit` clean before each commit.

## File Structure

- `src/insights/fire.ts` — add two tiny pure helpers (testable): `capsuleSegments(weights)` and `fanPaths(points, w, h)`.
- `tests/fire.test.ts` — tests for the two helpers.
- `src/views/FirePanel.tsx` — restyled JSX using the helpers.
- `src/theme.css` — new `fire-` styles replacing the old block.

---

## Task 1 — Pure helpers + tests (TDD)

**Interfaces (exact):**

```ts
export interface CapsuleSegment { assetClass: string; pct: number; color: string; }
/** Split weights into capsule segments; colors cycle through
 *  ['#818cf8', '#38bdf8', '#4ade80', '#fbbf24', '#f472b6']. Widths are pct
 *  of 100 (already normalized by the caller). Zero-pct classes dropped. */
export function capsuleSegments(weights: AllocationWeight[]): CapsuleSegment[];

/** Smooth SVG path (Catmull-Rom → cubic bezier) through points, scaled to
 *  width×height with a 6px bottom/right pad. points: GrowthPoint[];
 *  x = epoch scaled over [min,max], y = value scaled over [min,max]. */
export function fanPath(points: { at: number; value: number }[], width: number, height: number): string;

/** Area variant of fanPath, closed to the bottom edge (for the gradient fill). */
export function fanArea(points: { at: number; value: number }[], width: number, height: number): string;
```

**Steps:**
- [ ] Tests: capsuleSegments ordering/colors/pct normalization (60/20/20 → widths 60/20/20; zero-pct dropped); fanPath starts/ends on scaled coords and is smooth (contains 'C'); fanArea closes via 'L w,h L 0,h Z'.
- [ ] RED → implement → GREEN (`npx vitest run tests/fire.test.ts`, 20→~25 tests). TSC clean.
- [ ] Commit: `feat(fire): capsule + scenario-fan svg helpers`.

---

## Task 2 — Restyle FirePanel JSX + CSS (Glass Hero / Capsule / Fan)

**Markup decisions (exact):**
- **Hero card** (replaces plain FIRE card): centered gradient panel; label `FIRE NUMBER · {rate}% RULE`; gradient-clipped big number; progress track; subtitle `{progressPct}% funded · ~{years} yrs at {fmt(contribution)}/mo` (yExpected used when not null; hide the yrs span when null).
- **Glass stat cards**: Expected (15-yr equivalent = the chart's expected end value), Optimistic (green), Conservative — same as now but glass styling.
- **Allocation capsule**: `capsuleSegments(weights)` → flex divs with `width: pct%` and per-segment gradient; rows under: `● {class} · {symbols} · {value}` (symbols from `vault.holdings` grouped by `effectiveAssetClass`, top symbol per class, else omit).
- **Scenario Fan**: one inline SVG `viewBox 0 0 280 120` — three `fanPath` curves (conservative `#475569` dashed 4-3, expected `#818cf8` solid 2.5, optimistic `#4ade80` dashed 4-3) + `fanArea` under the expected curve with gradient; tiny text labels; legend row under with end values.
- **Sliders**: keep, restyle via CSS only.

**Steps:**
- [ ] Replace FirePanel JSX per above; swap old `fire-*` CSS for the new block (hero, capsule, fan, slider polish).
- [ ] `npx tsc -p tsconfig.app.json --noEmit` clean; `npx vitest run tests/fire.test.ts` green.
- [ ] `npm run build`; preview + eyeball; commit: `feat(fire): Glass Hero / capsule / scenario-fan redesign`.

## Review Focus

- Capsule widths must sum ≤100 even with rounding (CSS flex handles remainder).
- fanPath with <2 points must return '' (chart hidden) — no NaN in path.
- Hero must render when target=0 (hint state) without NaN progress bar.

