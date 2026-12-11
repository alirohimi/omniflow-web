# FIRE & Projection Planner — Design Doc

Date: 2026-12-10 · Status: approved by owner (deterministic-scenarios approach)

## Intent & why

The user wants to understand where their portfolio stands today and where it is
going: a single view that (1) analyses current portfolio allocation, (2)
simulates long-term growth over an adjustable horizon (e.g. 10–15 years) with
adjustable assumptions, (3) computes their FIRE number via the 4% rule and how
long until they reach it, and (4) explains it all through the existing AI
advisor. OmniFlow is a zero-cost, client-side PWA — everything here is pure
math + one optional LLM call, no backend.

## Goals

1. **Allocation analysis** — asset-class donut/bar, per-account breakdown,
   drift flags vs. the user's strategy targets, headline value/invested/P&L.
2. **Projection simulator** — adjustable horizon (5–30 yr), adjustable
   expected return (default blended from the user's *actual* allocation),
   monthly contribution (auto-filled from surplus), three deterministic
   scenario curves (Conservative / Expected / Optimistic) + end-value cards.
3. **FIRE number & timeline** — target = annual spending × (12 / withdrawal
   rate %); progress %; years-to-FIRE solved from the expected-rate curve, per
   scenario. Friendly prompt when spending data is missing.
4. **AI advisor card** — one-tap "Analyze my plan" narration (allocation
   health, drift, whether surplus + horizon reaches FIRE, highest-leverage
   change) via the existing `coachAsk` pipeline; falls back gracefully when
   no LLM is configured.

## Non-goals / anti-goals

- No Monte Carlo, no historical backtesting, no tax modeling, no sell
  recommendations, no external data dependencies, no new tables/migrations.

## Constraints (from the codebase)

- Client-side only; vault data (accounts/holdings/expenses/salary) decrypted
  in memory; charts via the existing area-chart component; Pro-tier gating via
  `store.entitlements` where the app already gates advanced insights.
- Reuse, do not duplicate: `buildPortfolio()` (allocation + P&L),
  `rebalance.ts` (`sizeByClass`, target gap), `forecast.ts` (salary-authoritative
  monthly income + trailing spending rates), `coachAsk` + `LLMConfig.thinking`
  (AI narration), `AutoInvestPanel` pattern (panel structure/UI conventions).

## Approach (decided)

Deterministic scenarios — chosen over Monte Carlo for instant, explainable
output. Three lines: Conservative = expected − 2pp, Expected, Optimistic =
expected + 2pp (floored at 0.5%).

## The parts of the how, as decided

- **Pure engine** `src/insights/fire.ts` (unit-tested like `forecast.ts`):
  - `blendedReturn(weights, perClassReturns)` — allocation-weighted return.
  - `projectGrowth(startValue, monthlyContribution, annualReturnPct, years)`
    → monthly-stepped series (yearly points for chart) + end value.
  - `fireNumber(annualSpendBase, withdrawalRatePct)` = annualSpend × 100/rate
    (rate 4 → ×25).
  - `yearsToFire(series, target)` → first point crossing the target (null =
    not within horizon), per scenario; also interpolates fractional years.
  - Inputs: allocation weights + per-class returns (editable overrides),
    start value = portfolio total, contribution default = `monthlyIncome −
    monthlyExpenses` from `forecast.ts` (floored at 0, editable), annual
    spend = `monthlyExpenses × 12` (editable), withdrawal rate default 4%
    (slider 3–5%).
- **Panel** `src/views/FirePanel.tsx`, mounted as a new subtab
  "FIRE & Projection" in InvestmentsView's Manage Portfolio subtabs (next to
  "Reserve, Goals & Auto-Invest"). Follows AutoInvestPanel conventions:
  cards, sliders, ThemedSelect, existing chart component, toasts.
- **AI card**: builds a compact prompt from allocation summary + projection
  results (not the raw ledger), calls the coach pipeline, renders in prose
  (same conventions as coach replies). One retry, graceful fallback message
  when LLM unavailable. Button disabled when data is insufficient.
- **Gating (owner-decided)**: the FIRE tab and the simulator/allocation/FIRE
  math are **free for everyone**. Only the AI advisor card is Pro-gated
  (existing `llm-coach` entitlement): free users see the card with a locked
  preview + upgrade hint, Pro users get the one-tap narration. Add no new
  entitlement key — reuse `llm-coach`.
- **Contribution assumption (owner-decided)**: the monthly surplus is invested
  from month 1 and compounds (standard FIRE convention).
- **Persistence**: none initially (adjustables are local component state with
  sensible defaults); no vault schema change.

## Left to the builder

- Exact chart component invocation & responsive layout details.
- Copy/text of AI prompt and helper strings.
- Whether the subtab label reads "FIRE & Projection" (yes, unless it clips on
  mobile — then "FIRE").
- Number formatting via the app's existing money helpers only.
