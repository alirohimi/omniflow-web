// ============================================================================
// OmniFlow — FIRE & projection engine (pure, $0, offline).
//
// Deterministic long-horizon projection behind the FIRE & Projection panel:
//   * blendedReturn  — the user's ACTUAL allocation weighted by per-class
//     nominal return assumptions, so the default expected return reflects
//     what they hold, not a generic figure.
//   * projectGrowth  — monthly compounding with the monthly surplus invested
//     from month 1 (owner decision); one point per year for the chart.
//   * fireNumber     — the 4% rule: target = annual spend × 100/rate.
//   * yearsToFire    — first crossing of the target on a growth series,
//     linearly interpolated between yearly points.
//   * fireScenarios  — Conservative (−2pp) / Expected / Optimistic (+2pp).
//
// Pure & stateless: no app imports, `now` injectable, trivially testable.
// ============================================================================

export interface AllocationWeight {
  assetClass: string;
  /** 0–100 (need not sum to exactly 100; normalized internally). */
  weightPct: number;
}

/** Default nominal annual return assumptions per asset class, percent.
 *  Long-run, after-inflation-ish planning figures — deliberately moderate. */
export const FIRE_RETURN_DEFAULTS: Record<string, number> = {
  'equity-us': 7,
  'equity-local': 7,
  etf: 7,
  gold: 4,
  crypto: 15,
  cash: 3,
  mmf: 3,
  other: 5,
};

/** Allocation-weighted nominal annual return, percent. Zero-weight classes
 *  are ignored; empty/all-zero weights → 5 (a neutral "balanced" fallback). */
export function blendedReturn(
  weights: AllocationWeight[],
  overrides?: Record<string, number>,
): number {
  let total = 0;
  let acc = 0;
  for (const w of weights) {
    if (!(w.weightPct > 0)) continue;
    const rate = overrides?.[w.assetClass] ?? FIRE_RETURN_DEFAULTS[w.assetClass] ?? 5;
    acc += w.weightPct * rate;
    total += w.weightPct;
  }
  if (!(total > 0)) return 5;
  return acc / total;
}

export interface GrowthPoint {
  /** epoch ms at the end of the projection year. */
  at: number;
  /** end-of-year value, base currency. */
  value: number;
}

export interface GrowthSeries {
  points: GrowthPoint[];
  endValue: number;
}

const YEAR_MS = 31_536_000_000; // 365d — a planning year, leap-agnostic

/**
 * Monthly compounding: monthlyRate = (1+annual)^(1/12) − 1;
 * value_m = value_{m-1} × (1+monthlyRate) + contribution, contribution added
 * at the END of each month, m = 1..years×12 (owner decision: surplus is
 * invested from month 1 and compounds). Emits ONE point per year — end of
 * year y at now + y×YEAR_MS. points[0] is the end of year 1; the start value
 * itself is NOT a point. `now` defaults to Date.now() (injectable for tests).
 */
export function projectGrowth(
  startValueBase: number,
  monthlyContributionBase: number,
  annualReturnPct: number,
  years: number,
  now: number = Date.now(),
): GrowthSeries {
  const nYears = Math.max(1, Math.floor(years));
  const monthlyRate = Math.pow(1 + annualReturnPct / 100, 1 / 12) - 1;
  const start = Number.isFinite(startValueBase) && startValueBase > 0 ? startValueBase : 0;
  const contribution =
    Number.isFinite(monthlyContributionBase) && monthlyContributionBase > 0 ? monthlyContributionBase : 0;

  const points: GrowthPoint[] = [];
  let value = start;
  for (let m = 1; m <= nYears * 12; m++) {
    value = value * (1 + monthlyRate) + contribution;
    if (m % 12 === 0) {
      points.push({ at: now + (m / 12) * YEAR_MS, value });
    }
  }
  return { points, endValue: points.length > 0 ? points[points.length - 1].value : start };
}

export interface FireScenarios {
  conservative: GrowthSeries;
  expected: GrowthSeries;
  optimistic: GrowthSeries;
}

/** Conservative = expected − 2pp, Optimistic = expected + 2pp, both floored
 *  at 0.5% so a low expected return can never project NEGATIVE growth. */
export function fireScenarios(
  startValueBase: number,
  monthlyContributionBase: number,
  expectedReturnPct: number,
  years: number,
  now: number = Date.now(),
): FireScenarios {
  const expected = Number.isFinite(expectedReturnPct) ? expectedReturnPct : 5;
  const conservative = Math.max(0.5, expected - 2);
  const optimistic = Math.max(0.5, expected + 2);
  return {
    conservative: projectGrowth(startValueBase, monthlyContributionBase, conservative, years, now),
    expected: projectGrowth(startValueBase, monthlyContributionBase, expected, years, now),
    optimistic: projectGrowth(startValueBase, monthlyContributionBase, optimistic, years, now),
  };
}

/**
 * FIRE target via the 4% rule: target = annual spend × 100 / withdrawalRate
 * (rate 4 → ×25; 3% → ×33.3; 5% → ×20). Returns 0 when annualSpend <= 0 —
 * the panel shows a "set your expenses" hint instead of a fake number.
 */
export function fireNumber(annualSpendBase: number, withdrawalRatePct: number): number {
  if (!(annualSpendBase > 0) || !(withdrawalRatePct > 0)) return 0;
  return (annualSpendBase * 100) / withdrawalRatePct;
}

// ---------------------------------------------------------------------------
// Visual helpers — capsule segments + scenario-fan SVG paths (pure, tested).
// ---------------------------------------------------------------------------

const CAPSULE_COLORS = ['#818cf8', '#38bdf8', '#4ade80', '#fbbf24', '#f472b6'];

export interface CapsuleSegment {
  assetClass: string;
  pct: number;
  color: string;
}

/** Split allocation weights into colored capsule segments (width = pct).
 *  Zero-pct classes are dropped; colors cycle through the palette. */
export function capsuleSegments(weights: AllocationWeight[]): CapsuleSegment[] {
  const out: CapsuleSegment[] = [];
  let i = 0;
  for (const w of weights) {
    if (!(w.weightPct > 0)) continue;
    out.push({ assetClass: w.assetClass, pct: w.weightPct, color: CAPSULE_COLORS[i % CAPSULE_COLORS.length] });
    i++;
  }
  return out;
}

/** Scale a series into width×height (6px bottom/right pad) and return a
 *  smooth Catmull-Rom → cubic-bezier path. <2 points → '' (chart hidden). */
export function fanPath(
  points: { at: number; value: number }[],
  width: number,
  height: number,
): string {
  return fanRaw(points, width, height, false);
}

/** fanPath closed to the bottom corners — the gradient-fill area shape. */
export function fanArea(
  points: { at: number; value: number }[],
  width: number,
  height: number,
): string {
  return fanRaw(points, width, height, true);
}

function fanRaw(
  points: { at: number; value: number }[],
  width: number,
  height: number,
  close: boolean,
): string {
  if (points.length < 2) return '';
  const xs = points.map((p) => p.at);
  const vs = points.map((p) => p.value);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const vMin = Math.min(...vs);
  const vMax = Math.max(...vs);
  const spanX = Math.max(1e-9, xMax - xMin);
  const spanY = Math.max(1e-9, vMax - vMin);
  const pad = 6;
  const w = Math.max(10, width - pad);
  const h = Math.max(10, height - pad);
  const xy = points.map((p) => ({
    x: ((p.at - xMin) / spanX) * w,
    y: h - ((p.value - vMin) / spanY) * h,
  }));
  if (xy.length === 2) {
    const d = `M${xy[0].x.toFixed(1)},${xy[0].y.toFixed(1)} L${xy[1].x.toFixed(1)},${xy[1].y.toFixed(1)}`;
    return close ? `${d} L${w},${h} L0,${h} Z` : d;
  }
  // Catmull-Rom → cubic bezier through every point.
  let d = `M${xy[0].x.toFixed(1)},${xy[0].y.toFixed(1)}`;
  for (let i = 0; i < xy.length - 1; i++) {
    const p0 = xy[Math.max(0, i - 1)];
    const p1 = xy[i];
    const p2 = xy[i + 1];
    const p3 = xy[Math.min(xy.length - 1, i + 2)];
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
  }
  return close ? `${d} L${w},${h} L0,${h} Z` : d;
}

export interface FirePlanQuestionArgs {
  /** money formatter from the caller (keeps this module app-import-free). */
  fmt: (v: number) => string;
  totalValue: number;
  weightsText: string;
  contribution: number;
  expectedReturnPct: number;
  years: number;
  annualSpend: number;
  withdrawalRatePct: number;
  conservative: GrowthSeries;
  expected: GrowthSeries;
  optimistic: GrowthSeries;
}

const yrs = (v: number | null): string => (v != null ? `${v.toFixed(1)} yrs` : 'not within horizon');

/**
 * The AI advisor's self-contained question: embeds the USER-S CONFIGURED plan
 * (their years, contribution, spend, withdrawal rate — not hardcoded values)
 * and labels the scenarios correctly (optimistic = best case, conservative =
 * worst case). No spending data → asks about allocation + growth only.
 */
export function buildFirePlanQuestion(a: FirePlanQuestionArgs): string {
  const m = a.fmt;
  const parts =
    `Analyze my FIRE plan: portfolio ${m(a.totalValue)} (${a.weightsText}); ` +
    `investing ${m(a.contribution)}/mo at ${a.expectedReturnPct.toFixed(1)}%/yr for ${a.years} years → ` +
    `conservative ${m(a.conservative.endValue)}, expected ${m(a.expected.endValue)}, ` +
    `optimistic ${m(a.optimistic.endValue)}. `;
  if (!(a.annualSpend > 0) || !(a.withdrawalRatePct > 0)) {
    return (
      parts +
      'No spending data yet, so no FIRE number can be computed. ' +
      'What are the biggest risks and the single highest-leverage change? Answer in flowing prose.'
    );
  }
  const target = fireNumber(a.annualSpend, a.withdrawalRatePct);
  const yO = yearsToFire(a.optimistic.points, target);
  const yE = yearsToFire(a.expected.points, target);
  const yC = yearsToFire(a.conservative.points, target);
  return (
    parts +
    `FIRE target ${m(target)} (${a.withdrawalRatePct.toFixed(0)}% rule on ${m(a.annualSpend)}/yr spend): ` +
    `best case ${yrs(yO)}, expected ${yrs(yE)}, worst case ${yrs(yC)}. ` +
    'What are the biggest risks and the single highest-leverage change? Answer in flowing prose.'
  );
}

export function yearsToFire(
  points: GrowthPoint[],
  target: number,
  now: number = Date.now(),
): number | null {
  void now; // kept for call-site symmetry / future anchored epochs
  if (!(target > 0) || points.length === 0) return null;
  if (points[0].value >= target) return 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const cur = points[i];
    if (cur.value >= target && prev.value < target) {
      const year = i + (target - prev.value) / (cur.value - prev.value);
      return year;
    }
  }
  return null;
}

/**
 * Parse + clamp a number-field value for the FIRE advisor inputs. Empty or
 * non-numeric input falls back to `fallback` (a sane default) so clearing a
 * field never pushes NaN/0 into the engine.
 */
export function clampNum(raw: string, fallback: number, min: number, max: number): number {
  const t = String(raw).trim();
  if (t === '') return fallback; // empty field → restore the sensible default
  const v = Number(t);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}
