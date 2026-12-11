# FIRE & Projection Planner — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A "FIRE & Projection" subtab in Manage Portfolio: current allocation analysis, a deterministic 3-scenario growth simulator (adjustable horizon/return/contribution), the 4%-rule FIRE number with years-to-FIRE, and a Pro-gated AI advisor card.

**Architecture:** Pure math engine `src/insights/fire.ts` (TDD, exported via the insights barrel), one new view `src/views/FirePanel.tsx` following the AutoInvestPanel conventions, mounted as a fourth `manageTab` branch in InvestmentsView. AI narration reuses `coachAsk` with `llm-coach` gating; no schema changes.

**Tech Stack:** React 18 + TypeScript, pure-SVG `AreaChart` component, Vitest, existing insights/ai modules. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-10-fire-projection-design.md` (approved; owner decisions: tab free for everyone, AI card Pro-gated via `llm-coach`, surplus invested monthly and compounding).

## Global Constraints

- Client-side only; no new npm dependencies; no DB migration.
- All money in base currency via existing helpers: `formatMoney(v, code)` from `../domain/enums`, `fmtBase(v, code)` from `src/ai/portfolio.ts`.
- Reuse, never duplicate: `buildPortfolio`, `forecastCashFlow`, `sizeByClass`, `coachAsk`, `AreaChart`.
- Panel UI conventions follow `AutoInvestPanel` (card classes, `ThemedSelect`, `useToast`, sliders styled like existing range inputs).
- Follow the codebase's existing comment style (banner header + rationale comments) and TS strictness (no `any`).
- Run `npx vitest run tests/fire.test.ts` after Task 1 tasks; full `npx vitest run` at the end; `npx tsc -p tsconfig.app.json --noEmit` must be clean before every commit.

## File Structure

- `src/insights/fire.ts` (NEW) — pure engine: weights → blended return; growth projection; FIRE number; years-to-FIRE. No React, no vault imports.
- `tests/fire.test.ts` (NEW) — engine unit tests.
- `src/insights/index.ts` — add `export * from './fire';`
- `src/views/FirePanel.tsx` (NEW) — the panel: allocation, simulator, FIRE block, AI card.
- `src/views/InvestmentsView.tsx` — extend `manageTab` union with `'fire'`, add the subtab button, render `<FirePanel vault live />`.
- `src/theme.css` — panel styles following existing card patterns (small addition at end).

---

## Task 1 — Pure engine `src/insights/fire.ts` + tests (TDD)

**Files:** create `src/insights/fire.ts`, `tests/fire.test.ts`; edit `src/insights/index.ts` (append `export * from './fire';`).

**Interfaces (exact):**

```ts
export interface AllocationWeight { assetClass: string; weightPct: number; }

/** Default nominal annual return assumptions per asset class, percent. */
export const FIRE_RETURN_DEFAULTS: Record<string, number> = {
  'equity-us': 7, 'equity-local': 7, etf: 7, gold: 4,
  crypto: 15, cash: 3, mmf: 3, other: 5,
};

/** Allocation-weighted nominal annual return, percent. Zero-weight classes
 *  are ignored; empty/all-zero weights → 5 (a neutral "balanced" fallback). */
export function blendedReturn(weights: AllocationWeight[], overrides?: Record<string, number>): number;

export interface GrowthPoint { /** epoch ms */ at: number; /** end-of-year value, base currency */ value: number; }
export interface GrowthSeries { points: GrowthPoint[]; endValue: number; }

/** Monthly compounding: monthlyRate = (1+annual)^(1/12) − 1;
 *  value_m = value_{m-1} × (1+monthlyRate) + contribution, contribution added
 *  at the END of each month, m = 1..years×12. `points` holds ONE point per
 *  year (end of year y, at = now + y×31_536_000_000). points[0] is the end of
 *  year 1 — the start value itself is NOT a point. `now` defaults to
 *  Date.now(); the parameter exists for tests. */
export function projectGrowth(
  startValueBase: number, monthlyContributionBase: number,
  annualReturnPct: number, years: number, now?: number,
): GrowthSeries;

export interface FireScenarios { conservative: GrowthSeries; expected: GrowthSeries; optimistic: GrowthSeries; }
/** Conservative = expected − 2pp, Optimistic = expected + 2pp, both floored at 0.5. */
export function fireScenarios(
  startValueBase: number, monthlyContributionBase: number,
  expectedReturnPct: number, years: number, now?: number,
): FireScenarios;

/** FIRE target = annual spend × 100 / withdrawalRate (rate 4 → ×25).
 *  Returns 0 when annualSpend <= 0. */
export function fireNumber(annualSpendBase: number, withdrawalRatePct: number): number;

/** Fractional years until the series first reaches `target`, linearly
 *  interpolated between the two bracketing yearly points; null when the
 *  series never reaches it. `now` anchors the epoch math only. */
export function yearsToFire(points: GrowthPoint[], target: number, now?: number): number | null;
```

**Steps:**
- [ ] Write `tests/fire.test.ts` covering: blendedReturn weighting + empty fallback + override; projectGrowth hand-check (start 100 000, contribution 500, 5% → assert 12-month value within 0.5% of an independently computed literal); point count = years; fireNumber(48000, 4) === 1 200 000; fireNumber guards (spend ≤ 0 → 0); yearsToFire exact crossing + interpolation + null-when-never; fireScenarios ordering (conservative < expected < optimistic end values for positive returns).
- [ ] Run `npx vitest run tests/fire.test.ts` — must FAIL (module missing).
- [ ] Implement `src/insights/fire.ts` minimal, no app imports.
- [ ] Run `npx vitest run tests/fire.test.ts` — PASS. `npx tsc -p tsconfig.app.json --noEmit` — clean.
- [ ] Commit: `feat(insights): deterministic FIRE & projection engine`.

---

## Task 2 — Panel skeleton + "FIRE & Projection" subtab

**Files:** create `src/views/FirePanel.tsx`; edit `src/views/InvestmentsView.tsx`.

**Interfaces:**
- `InvestmentsView`: `manageTab` state type becomes `'accounts' | 'add' | 'tools' | 'fire'`; add a subtab button labelled `FIRE & Projection` after the tools button; render branch `{manageTab === 'fire' && <FirePanel vault={vault} live={live} />}` (pass the same `live`/`vault` objects the file already holds).
- `FirePanel` props: `{ vault: VaultBlob; live: LiveData }` — copy the exact type expressions other panels receive in InvestmentsView (grep `AutoInvestPanel fx=` for the `live` shape; `VaultBlob` is the vault type imported in InvestmentsView).

**Panel skeleton contents (this task):**
- Banner header comment; `useVaultStore` for `entitlements` + base currency read from `vault.prefs.baseCurrency`.
- **Allocation card**: from `live.portfolio` (`PortfolioSummary`): render `byAssetClass` rows (class label + % + `formatMoney(valueBase, base)`) with a horizontal bar per class (div width = pct, no new chart). Headline row: total value, total invested, P&L if present.
- **Data guard**: when `vault.accounts.length === 0` or portfolio total is 0, render an empty-state card ("Add a portfolio first — the planner needs your holdings.") and skip the rest.
- CSS: `.fire-*` block appended to `src/theme.css` (rows, bars, sliders) matching the existing card idiom.

**Steps:**
- [ ] Add subtab + union + branch in InvestmentsView; create FirePanel with allocation card + empty state; add CSS.
- [ ] `npx tsc -p tsconfig.app.json --noEmit` clean; `npx vitest run` still green.
- [ ] Commit: `feat(fire): FIRE & Projection subtab with allocation analysis`.

---

## Task 3 — Projection simulator + FIRE block (wires Task 1 engine)

**Files:** edit `src/views/FirePanel.tsx`.

**Interfaces / decisions:**
- Inputs via `useMemo` from `forecastCashFlow(0, 1, vault.expenses, vault.recurring, base, Date.now(), vault.salary ?? null)` → `{ monthlyIncome, monthlyExpenses, salarySet }` (import from `../insights`; `vault.recurring` may be undefined — normalize `?? undefined`; see DashboardView.tsx:88 for the working call pattern).
- Local state only (no persistence): `years` (default 15, slider 5–30), `expectedReturn` (default = `blendedReturn(weights, undefined)` from the live weights, seeded once then editable), `monthlyContribution` (default `Math.max(0, monthlyIncome − monthlyExpenses)`, editable), `annualSpend` (default `monthlyExpenses × 12`, editable), `withdrawalRate` (default 4, slider 3–5 step 0.5).
- Sliders: `<input type="range">` + numeric readouts via `formatMoney(v, base)`. Per-class return overrides are a future idea — the single blended slider satisfies "adjustable expected return".
- **Projection card**: `fireScenarios(portfolio.totalValueBase, monthlyContribution, expectedReturn, years)`; render the **expected** curve in one `AreaChart` (`points={expected.points}`, `fmt={(v) => formatMoney(v, base)}`, `fmtDate={(at) => String(new Date(at).getFullYear())}`, `height={180}`) plus three end-value cards (Conservative / Expected / Optimistic: `formatMoney(series.endValue, base)` + each scenario's annual %).
- **FIRE card**: `target = fireNumber(annualSpend, withdrawalRate)`; progress % = `totalValueBase / target × 100` (cap display at 100); `yearsToFire(expected.points, target)` (+ conservative/optimistic variants, shown as "best case / expected / worst case"). When `target === 0` (no expense data), render the hint: "Set your salary & a few expenses (Home tab) so the 4% number reflects reality." and skip the timeline.

**Steps:**
- [ ] Wire inputs + sliders + projection card + FIRE card per above.
- [ ] `npx tsc -p tsconfig.app.json --noEmit` clean; `npx vitest run` green.
- [ ] Commit: `feat(fire): scenario simulator, FIRE number & years-to-FIRE timeline`.

---

## Task 4 — AI advisor card (Pro-gated via `llm-coach`)

**Files:** edit `src/views/FirePanel.tsx`.

**Interfaces / decisions:**
- Gate: `const llmAllowed = store.entitlements.has('llm-coach');` — same pattern as CoachView.tsx:326.
- Pro: card with an **"Analyze my plan"** button. Free: same card with a 🔒 preview line + the app's standard upgrade hint (copy the hint idiom from CoachView/SettingsView).
- Question string (self-contained, embeds): top-4 allocation classes with %, portfolio total, monthly contribution, annual spend, expected return, years, FIRE target, per-scenario years-to-FIRE — e.g. `"Analyze my FIRE plan: portfolio RM 153,500 (equities 62%, gold 20%, cash 18%); investing RM 2,000/mo at 6.8%/yr for 15 years → conservative RM 421k, expected RM 466k, optimistic RM 513k. FIRE target RM 960k (4% rule on RM 38.4k/yr spend): reached in 14.2 yrs expected / 12.9 best / never worst. What are the biggest risks and the single highest-leverage change?"`
- Call: `coachAsk(question, ctx, llm, [], [], thinking)` where `ctx` is assembled exactly the way CoachView assembles its `CoachContext` (copy that block, sourcing from `vault`/`live`); `llm = llmAllowed ? store.llmConfig : null`; `thinking = (store.llmConfig?.thinking ?? 'medium') !== 'low'`.
- Render: prose via `<Markdown text={answer.text} className="md" />` (import `../components/Markdown`); pending state reuses the `.gem-thinking` dots idiom; on `answer.degraded` toast `Advisor key call failed — answered with the on-device rule engine.` exactly as CoachView does.
- Button disabled while pending or when the Task 2 data guard is active.

**Steps:**
- [ ] Add the AI card (gate, button, call, prose render, fallback toast).
- [ ] `npx tsc -p tsconfig.app.json --noEmit` clean; `npx vitest run` green.
- [ ] Commit: `feat(fire): one-tap AI analysis of allocation & FIRE plan (Pro)`.

---

## Task 5 — Full verification + deploy

**Steps:**
- [ ] `npx vitest run` — all green (the pre-existing `store-extended` device-handle localStorage flake, if it appears, is known and unrelated).
- [ ] `npx tsc -p tsconfig.app.json --noEmit` — clean.
- [ ] `npm run build` — succeeds.
- [ ] Manual check via `npx vite preview`: portfolio → FIRE & Projection tab; sliders change numbers; FIRE timeline appears with expense data; AI card gates correctly.
- [ ] Commit stragglers; push `main` to trigger the Pages deploy; verify the live bundle contains the new feature markers.

## Review Focus

- **Compounding off-by-one:** contribution at END of month; points[0] is end of year 1, NOT the start value — yearsToFire interpolation depends on it (Task 1 tests).
- **Zero/empty data:** no expenses (annualSpend 0 → hint, no timeline), no holdings (empty state), zero weights (blendedReturn fallback 5) — each guarded/tested (Tasks 1–3).
- **Withdrawal-rate extremes:** 3% → spend × 33.3, 5% → × 20 — assert via fireNumber (Task 1).
- **Gating:** free user sees tab + math + locked AI card; Pro user gets narration (Task 4, verify in preview Task 5).
- **Scenario floor:** at very low expected returns (e.g. 1%), conservative must clamp to 0.5, not go negative (Task 1 test).
