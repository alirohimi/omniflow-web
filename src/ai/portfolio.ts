// ============================================================================
// OmniFlow — Portfolio aggregation (platform-agnostic, Module C).
//
// Computes per-account, per-asset-class, and total portfolio value in the
// user's base currency, plus weighted cost basis and net return. Works on
// live quotes (when available) or the last-stored manual prices, so it
// degrades gracefully offline.
// ============================================================================

import type {
  InvestmentAccount,
  InvestmentHolding,
  QuoteSnapshot,
  AssetClass,
} from '../domain/types';
import { currencyInfo } from '../domain/enums';
import { autoTrackDrift } from '../insights/autotrack';

export interface HoldingLine {
  holding: InvestmentHolding;
  quote: QuoteSnapshot | undefined;
  valueBase: number;      // value in base currency
  valueLocal: number;     // value in holding currency
  costBase: number;       // cost basis in base currency
  currency: string;       // currency the price is in
  ok: boolean;            // false when this row contributed 0 (corrupt/missing rate)
}

export interface AccountLine {
  account: InvestmentAccount;
  lines: HoldingLine[];
  valueBase: number;
  valueLocal: number;
  costBase: number;
  returnPct: number | null;
  /** P&L against the user's INITIAL DEPOSIT (account.initialDepositBase) when
   *  one is set — the real "did my money grow?" number. `pnlBase` is the
   *  absolute change; null when no deposit is recorded. */
  depositBase: number | null;
  pnlBase: number | null;
  depositReturnPct: number | null;
}

export interface PortfolioSummary {
  baseCurrency: string;
  totalValueBase: number;
  totalCostBase: number;
  totalReturnPct: number | null;
  byAssetClass: { assetClass: AssetClass; valueBase: number; pct: number }[];
  byAccount: AccountLine[];
  liveQuoteCount: number;
  staleQuoteCount: number;
  /** Rows that contributed 0 (corrupt data or missing FX rate) — excluded
   *  from totals so the KPI panel never shows NaN/Infinity. */
  uncounted: number;
}

/** Best-effort price in base currency for a holding, given a live quote (or
 *  not) and a base-rate table (units of base per 1 of currency).
 *
 *  NaN-proof by construction: a corrupt row (undefined price/units from a
 *  legacy vault) or a missing FX rate (e.g. offline approximations not
 *  covering the pair) must contribute 0 to the total and be flagged with
 *  `ok: false` — never poison the whole aggregate. */
export function valueInBase(
  h: InvestmentHolding,
  quote: QuoteSnapshot | undefined,
  base: string,
  rates: (code: string) => number,
): { valueBase: number; valueLocal: number; costBase: number; ok: boolean } {
  // Cash / money-market funds trade at par: the unit IS the value, so a
  // missing live quote or stored price must default to 1 (par) — NOT 0 —
  // or a "MYR 1,500 cash" row would silently read as RM0 (the "cash input
  // off" bug). Every other asset class with a missing price contributes 0.
  const isPar = h.assetClass === 'cash' || h.assetClass === 'mmf';
  const rawPrice = quote?.price ?? h.currentPriceLocal;
  const priceLocal = Number.isFinite(rawPrice) ? rawPrice : isPar ? 1 : 0;
  // Par rows are ALWAYS denominated in the holding's own currency — the "price"
  // is the par unit (1.0), not a market quote. batch() dedupes quotes by
  // symbol, so a USD-account "CASH" line can clobber the shared CASH quote
  // and carry currency:'USD'; using the quote's currency would then convert
  // a MYR cash row at the USD rate (the 4000 MYR -> RM16350 bug). Non-par
  // rows still take the quote's currency (the live quote knows it).
  const cur = isPar ? h.holdingCurrency : (quote?.currency ?? h.holdingCurrency);
  const toBaseRaw = cur === base ? 1 : rates(cur);
  const toBase = Number.isFinite(toBaseRaw) ? toBaseRaw : 0;
  const units = Number.isFinite(h.units) ? h.units : 0;
  const entry = Number.isFinite(h.averageEntryPrice) ? h.averageEntryPrice : 0;
  // Valid when the row has real units, a usable FX rate, and (unless par) a
  // positive price. Par rows are always valid so long as units + rate exist.
  const ok = units > 0 && toBase > 0 && priceLocal > 0;
  const valueLocal = priceLocal * units;
  const valueBase = valueLocal * toBase;
  const costBase = entry * units * toBase;
  return { valueBase, valueLocal, costBase, ok };
}

export function buildPortfolio(
  accounts: InvestmentAccount[],
  holdings: InvestmentHolding[],
  quotes: Record<string, QuoteSnapshot>,
  base: string,
  rates: (code: string) => number,
  nowMs: number = Date.now(),
): PortfolioSummary {
  // Index accounts by id so allocation lines can reach their net deposit & NAV factor.
  const depositById = new Map<string, number>();
  const navFactorById = new Map<string, number>();
  // Auto-track drift correction: with 2+ calibration samples on file, the
  // tracker's systematic drift vs. the broker is corrected forward (see
  // insights/autotrack.ts). One sample / none → factor 1 (no correction).
  const driftById = new Map<string, number>();
  for (const a of accounts) {
    const d = typeof a.initialDepositBase === 'number' && Number.isFinite(a.initialDepositBase) && a.initialDepositBase > 0
      ? a.initialDepositBase : 0;
    if (d > 0) depositById.set(a.id, d);
    if (typeof a.navFactor === 'number' && Number.isFinite(a.navFactor) && a.navFactor > 0) {
      navFactorById.set(a.id, a.navFactor);
    }
    const drift = autoTrackDrift(a.calibHistory, nowMs);
    if (drift.factor !== 1) driftById.set(a.id, drift.factor);
  }
  const lines: HoldingLine[] = holdings.map((h) => {
    const q = quotes[h.symbol];
    // Allocation sleeve: value = pct/100 × netDeposit × (livePrice / refPrice).
    // The slice scales with how the REAL ticker has moved since it was set —
    // this is what makes a StashAway-style allocation track auto-rebalance.
    if (h.isAllocation && Number.isFinite(h.allocationPct) && (h.allocationPct ?? 0) > 0) {
      const deposit = depositById.get(h.accountId) ?? 0;
      const isPar = h.assetClass === 'cash' || h.assetClass === 'mmf';
      // Non-par sleeves created while offline used to store exact refPrice: 1;
      // treat exact 1 (without refFxRate) as unseeded so a live quote never
      // scales a slice by 786x, while preserving calibrated prices <= 1.
      const rawRef = Number.isFinite(h.refPrice) && (h.refPrice ?? 0) > 0 ? h.refPrice! : 0;
      const unseededFallback = !isPar && rawRef === 1 && !(h.refFxRate && h.refFxRate > 0);
      const ref = unseededFallback ? 0 : rawRef;
      const live = q && Number.isFinite(q.price) && q.price > 0 ? q.price : ref; // offline -> flat
      const scale = ref > 0 ? live / ref : 1; // no ref -> value = the slice (flat)
      const quoteCur = isPar ? h.holdingCurrency : (q?.currency ?? h.holdingCurrency);
      const curFxRaw = quoteCur === base ? 1 : rates(quoteCur);
      const curFx = Number.isFinite(curFxRaw) && curFxRaw > 0 ? curFxRaw : 0;
      const fxScale = (h.refFxRate && h.refFxRate > 0 && curFx > 0) ? (curFx / h.refFxRate) : 1;
      const drift = driftById.get(h.accountId) ?? 1;
      const valueBase = ((h.allocationPct ?? 0) / 100) * deposit * scale * fxScale * drift;
      // valueBase is authoritative (totals + P&L are base-currency). Local is
      // only a display hint for these sleeves — mirror valueBase when the
      // holding currency IS the base, else it's shown "—" by the UI anyway.
      const valueLocal = h.holdingCurrency === base ? valueBase : 0;
      const ok = valueBase > 0;
      return { holding: h, quote: q, valueBase, valueLocal, costBase: 0, currency: q?.currency ?? h.holdingCurrency, ok };
    }
    const isPar = h.assetClass === 'cash' || h.assetClass === 'mmf';
    const { valueBase, valueLocal, costBase, ok } = valueInBase(h, q, base, rates);
    const navScale = !isPar ? (navFactorById.get(h.accountId) ?? 1) : 1;
    // Task 018: unit-based (navFactor) lines get the SAME learned auto-track
    // drift correction as allocation sleeves — so a StashAway account that
    // was calibrated to track its live quotes keeps hugging the broker
    // BETWEEN syncs. Par lines stay flat (cash doesn't track a ticker).
    const driftScale = !isPar ? (driftById.get(h.accountId) ?? 1) : 1;
    const scale = navScale * driftScale;
    return {
      holding: h,
      quote: q,
      valueBase: valueBase * scale,
      valueLocal: valueLocal * scale,
      costBase,
      currency: q?.currency ?? h.holdingCurrency,
      ok,
    };
  });

  const byAssetMap = new Map<AssetClass, number>();
  for (const l of lines) byAssetMap.set(l.holding.assetClass, (byAssetMap.get(l.holding.assetClass) ?? 0) + l.valueBase);

  // O(n) per-account grouping: one pass into a Map keyed by accountId,
  // instead of a per-account `.filter()` over all lines (was O(accounts ×
  // holdings) — stalling at 50 accounts × 500 holdings).
  const linesByAccount = new Map<string, HoldingLine[]>();
  for (const l of lines) {
    const key = l.holding.accountId;
    const bucket = linesByAccount.get(key);
    if (bucket) bucket.push(l);
    else linesByAccount.set(key, [l]);
  }

  const byAccount: AccountLine[] = accounts.map((acc) => {
    const accLines = linesByAccount.get(acc.id) ?? [];
    const valueBase = accLines.reduce((s, l) => s + l.valueBase, 0);
    const valueLocal = accLines.reduce((s, l) => s + l.valueLocal, 0);
    const costBase = accLines.reduce((s, l) => s + l.costBase, 0);
    const returnPct = costBase > 0 ? ((valueBase - costBase) / costBase) * 100 : null;
    const depositBase =
      typeof acc.initialDepositBase === 'number' && Number.isFinite(acc.initialDepositBase) && acc.initialDepositBase > 0
        ? acc.initialDepositBase
        : null;
    const pnlBase = depositBase != null ? valueBase - depositBase : null;
    const depositReturnPct = depositBase != null ? ((valueBase - depositBase) / depositBase) * 100 : null;
    return { account: acc, lines: accLines, valueBase, valueLocal, costBase, returnPct, depositBase, pnlBase, depositReturnPct };
  });

  const totalValueBase = lines.reduce((s, l) => s + l.valueBase, 0);
  const totalCostBase = lines.reduce((s, l) => s + l.costBase, 0);
  const totalReturnPct = totalCostBase > 0 ? ((totalValueBase - totalCostBase) / totalCostBase) * 100 : null;

  const byAssetClass = [...byAssetMap.entries()]
    .map(([assetClass, valueBase]) => ({
      assetClass,
      valueBase,
      pct: totalValueBase > 0 ? (valueBase / totalValueBase) * 100 : 0,
    }))
    .sort((a, b) => b.valueBase - a.valueBase);

  const liveQuoteCount = lines.filter(
    (l) => (l.quote?.source === 'coingecko' || l.quote?.source === 'yahoo'),
  ).length;
  const staleQuoteCount = lines.length - liveQuoteCount;
  const uncounted = lines.filter((l) => !l.ok).length;

  return {
    baseCurrency: base,
    totalValueBase,
    totalCostBase,
    totalReturnPct,
    byAssetClass,
    byAccount,
    liveQuoteCount,
    staleQuoteCount,
    uncounted,
  };
}

/** Format a value in base currency for display. */
export function fmtBase(value: number, base: string): string {
  const sym = currencyInfo(base).symbol;
  return `${sym}${value.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

export interface SleeveCalibrationInput {
  id: string;
  assetClass: AssetClass;
  allocationPct: number;
  livePrice: number;
  refPrice: number;
  quoteCurrency: string;
  curFxRate: number;
}

export interface CalibratedSleevePatch {
  id: string;
  refPrice: number;
  refFxRate?: number;
}

/**
 * One-time StashAway calibration: solves per-sleeve `refPrice = livePrice / k`
 * (and captures `refFxRate`) so that buildPortfolio() matches `targetValueBase`
 * today AND automatically tracks tomorrow's ticker + FX moves without needing
 * daily manual broker updates. Cash/MMF sleeves stay flat at par (1.0).
 */
export function calibrateRoboSleeves(
  sleeves: SleeveCalibrationInput[],
  depositBase: number,
  targetValueBase: number,
  baseCurrency: string,
): CalibratedSleevePatch[] | null {
  if (!(depositBase > 0) || !(targetValueBase > 0)) return null;
  let parBase = 0;
  let marketBase = 0;
  for (const s of sleeves) {
    if (!(s.allocationPct > 0)) continue;
    const isPar = s.assetClass === 'cash' || s.assetClass === 'mmf';
    const slice = (s.allocationPct / 100) * depositBase;
    const price = s.livePrice > 0 ? s.livePrice : s.refPrice;
    if (isPar || !(price > 0)) {
      parBase += slice;
    } else {
      marketBase += slice;
    }
  }
  const remaining = targetValueBase - parBase;
  if (!(marketBase > 0) || !(remaining > 0)) return null;
  const k = remaining / marketBase;

  const patches: CalibratedSleevePatch[] = [];
  for (const s of sleeves) {
    if (!(s.allocationPct > 0)) continue;
    const isPar = s.assetClass === 'cash' || s.assetClass === 'mmf';
    if (isPar) continue;
    const price = s.livePrice > 0 ? s.livePrice : s.refPrice;
    if (!(price > 0)) continue;
    const newRef = price / k;
    if (!Number.isFinite(newRef) || !(newRef > 0)) continue;
    patches.push({
      id: s.id,
      refPrice: newRef,
      refFxRate: s.quoteCurrency !== baseCurrency && s.curFxRate > 0 ? s.curFxRate : undefined,
    });
  }
  return patches.length > 0 ? patches : null;
}

/**
 * Calibrate a unit-based robo portfolio (e.g. CSPX + GLDM + CASH where
 * `isAllocation` is false): solves a single multiplier `navFactor` applied to
 * non-cash holdings so today matches `targetValueBase` 1:1 while live ticker
 * & FX quotes keep moving it automatically every day.
 */
export function calibrateAccountNavFactor(
  lines: HoldingLine[],
  existingNavFactor: number | undefined,
  targetValueBase: number,
): number | null {
  if (!(targetValueBase > 0) || lines.length === 0) return null;
  const curScale = typeof existingNavFactor === 'number' && Number.isFinite(existingNavFactor) && existingNavFactor > 0
    ? existingNavFactor
    : 1;
  let parBase = 0;
  let unscaledMarketBase = 0;
  for (const l of lines) {
    if (!l.ok || !(l.valueBase > 0)) continue;
    const isPar = l.holding.assetClass === 'cash' || l.holding.assetClass === 'mmf';
    if (isPar) parBase += l.valueBase;
    else unscaledMarketBase += l.valueBase / curScale;
  }
  const targetMarket = targetValueBase - parBase;
  if (!(unscaledMarketBase > 0) || !(targetMarket > 0)) return null;
  const nextFactor = targetMarket / unscaledMarketBase;
  return Number.isFinite(nextFactor) && nextFactor > 0 ? nextFactor : null;
}

export interface DepositSyncHoldingPatch {
  id: string;
  units?: number;
  averageEntryPrice?: number;
  refPrice?: number;
  refFxRate?: number;
}

export interface DepositSyncPlan {
  holdingPatches: DepositSyncHoldingPatch[];
  nextBrokerValueBase?: number;
  summaryText: string;
}

/**
 * When a user changes an account's `Put in` (net deposit) amount by
 * `delta = newDepositBase - oldDepositBase`, compute the matching updates to
 * the holdings inside that account so units, weighted average entry price,
 * robo sleeves, and cash reserves stay in sync with the new money put in.
 */
export function planDepositHoldingSync(args: {
  account: InvestmentAccount;
  lines: HoldingLine[];
  oldDepositBase: number;
  newDepositBase: number;
  baseCurrency: string;
  rates: (code: string) => number;
  effectiveAccountValueBase?: number | null;
}): DepositSyncPlan | null {
  const { account, lines, oldDepositBase, newDepositBase, baseCurrency, rates, effectiveAccountValueBase } = args;
  const deltaBase = newDepositBase - oldDepositBase;
  if (!Number.isFinite(deltaBase) || Math.abs(deltaBase) < 0.005) return null;
  if (lines.length === 0) {
    if (typeof account.brokerValueBase === 'number' && Number.isFinite(account.brokerValueBase) && account.brokerValueBase > 0) {
      const curB = effectiveAccountValueBase && effectiveAccountValueBase > 0 ? effectiveAccountValueBase : account.brokerValueBase;
      const nextB = curB + deltaBase;
      if (nextB > 0) {
        return {
          holdingPatches: [],
          nextBrokerValueBase: Math.round(nextB * 100) / 100,
          summaryText: `Sync balance by ${deltaBase >= 0 ? '+' : ''}${Math.round(deltaBase * 100) / 100} ${baseCurrency}`,
        };
      }
    }
    return null;
  }

  const holdingPatches: DepositSyncHoldingPatch[] = [];
  const summaryParts: string[] = [];

  const hasAlloc = account.accountType === 'robo' && lines.some((l) => l.holding.isAllocation);
  if (hasAlloc) {
    for (const l of lines) {
      const h = l.holding;
      if (!h.isAllocation) continue;
      const weight = (h.allocationPct ?? 0) / 100;
      if (!(weight > 0)) continue;
      const isPar = h.assetClass === 'cash' || h.assetClass === 'mmf';
      const newUnits = Math.max(0, Math.round(weight * newDepositBase * 100) / 100);
      if (isPar) {
        holdingPatches.push({ id: h.id, units: newUnits });
        summaryParts.push(`${h.symbol} ${deltaBase >= 0 ? '+' : ''}${Math.round(weight * deltaBase * 100) / 100}`);
        continue;
      }
      const oldSliceVal = l.valueBase > 0 ? l.valueBase : weight * Math.max(0, oldDepositBase);
      const newSliceVal = Math.max(0.01, oldSliceVal + weight * deltaBase);
      const qCur = l.quote?.currency ?? h.holdingCurrency;
      const curFxRaw = qCur === baseCurrency ? 1 : rates(qCur);
      const curFx = Number.isFinite(curFxRaw) && curFxRaw > 0 ? curFxRaw : 1;
      const refFx = h.refFxRate && h.refFxRate > 0 ? h.refFxRate : (qCur !== baseCurrency ? curFx : undefined);
      const fxScale = refFx && refFx > 0 ? curFx / refFx : 1;
      const livePrice =
        l.quote && Number.isFinite(l.quote.price) && l.quote.price > 0
          ? l.quote.price
          : (Number.isFinite(h.refPrice) && (h.refPrice ?? 0) > 1 ? h.refPrice! : 0);
      const patch: DepositSyncHoldingPatch = { id: h.id, units: newUnits };
      if (livePrice > 0) {
        patch.refPrice = livePrice * fxScale * ((weight * newDepositBase) / newSliceVal);
        if (refFx) patch.refFxRate = refFx;
      }
      holdingPatches.push(patch);
      summaryParts.push(`${h.symbol} ${deltaBase >= 0 ? '+' : ''}${Math.round(weight * deltaBase * 100) / 100}`);
    }
  } else {
    const totalVal = lines.reduce((s, l) => s + (l.ok && l.valueBase > 0 ? l.valueBase : 0), 0);
    const navScale =
      typeof account.navFactor === 'number' && Number.isFinite(account.navFactor) && account.navFactor > 0
        ? account.navFactor
        : 1;
    for (const l of lines) {
      const h = l.holding;
      const weight = totalVal > 0 ? ((l.ok && l.valueBase > 0 ? l.valueBase : 0) / totalVal) : (1 / lines.length);
      if (!(weight > 0)) continue;
      const shareBase = deltaBase * weight;
      const isPar = h.assetClass === 'cash' || h.assetClass === 'mmf';
      const cur = isPar ? h.holdingCurrency : (l.quote?.currency ?? h.holdingCurrency);
      const toBaseRaw = cur === baseCurrency ? 1 : rates(cur);
      const toBase = Number.isFinite(toBaseRaw) && toBaseRaw > 0 ? toBaseRaw : 1;
      const shareLocal = shareBase / toBase;
      const unitPriceLocal = isPar
        ? 1
        : (l.quote?.price && l.quote.price > 0
            ? l.quote.price
            : (Number.isFinite(h.currentPriceLocal) && h.currentPriceLocal > 0
                ? h.currentPriceLocal
                : (l.ok && h.units > 0 && l.valueLocal > 0
                    ? l.valueLocal / (h.units * navScale)
                    : (Number.isFinite(h.averageEntryPrice) && h.averageEntryPrice > 0 ? h.averageEntryPrice : 0))));
      if (!(unitPriceLocal > 0)) continue;
      const effPriceLocal = unitPriceLocal * (isPar ? 1 : navScale);
      const addUnits = shareLocal / effPriceLocal;
      const rawNextUnits = Math.max(0, h.units + addUnits);
      const decimals = isPar ? 2 : h.assetClass === 'crypto' ? 8 : 6;
      const roundMul = Math.pow(10, decimals);
      const nextUnits = Math.round(rawNextUnits * roundMul) / roundMul;
      const patch: DepositSyncHoldingPatch = { id: h.id, units: nextUnits };
      if (!isPar && deltaBase > 0 && h.units >= 0 && nextUnits > 0) {
        const oldEntry = Number.isFinite(h.averageEntryPrice) && h.averageEntryPrice > 0 ? h.averageEntryPrice : unitPriceLocal;
        const oldCostLocal = Math.max(0, h.units) * oldEntry;
        const addedCostLocal = Math.max(0, addUnits) * effPriceLocal;
        const nextEntry = (oldCostLocal + addedCostLocal) / nextUnits;
        if (Number.isFinite(nextEntry) && nextEntry > 0) {
          patch.averageEntryPrice = Math.round(nextEntry * 10000) / 10000;
        }
      }
      holdingPatches.push(patch);
      const unitTxt = isPar
        ? `${shareBase >= 0 ? '+' : ''}${Math.round(shareBase * 100) / 100} ${h.symbol}`
        : `${addUnits >= 0 ? '+' : ''}${Math.abs(addUnits) >= 1 ? addUnits.toFixed(2) : addUnits.toFixed(4)} ${h.symbol}`;
      summaryParts.push(unitTxt);
    }
  }

  let nextBrokerValueBase: number | undefined;
  if (typeof account.brokerValueBase === 'number' && Number.isFinite(account.brokerValueBase) && account.brokerValueBase > 0) {
    const curB = effectiveAccountValueBase && effectiveAccountValueBase > 0 ? effectiveAccountValueBase : account.brokerValueBase;
    const nextB = curB + deltaBase;
    if (nextB > 0) nextBrokerValueBase = Math.round(nextB * 100) / 100;
  }

  if (holdingPatches.length === 0 && nextBrokerValueBase === undefined) return null;
  return {
    holdingPatches,
    nextBrokerValueBase,
    summaryText: summaryParts.join(' · ') || `Update holdings (${deltaBase >= 0 ? '+' : ''}${Math.round(deltaBase * 100) / 100} ${baseCurrency})`,
  };
}

export const __test = { valueInBase, buildPortfolio };
