// ============================================================================
// OmniFlow — Rebalance engine (pure, $0, offline).
//
// Given the *current* allocation by asset class (base-currency values) and a
// *target* allocation (weights that may sum to anything; the engine
// normalises to 100%), it produces the trades needed to get back to target.
// A trade is expressed as target-units-per-symbol when possible; at this
// layer (no price needed for the math) we express it as a value delta per
// asset class, plus the specific buy/sell list per symbol.
// ============================================================================

import type { InvestmentHolding, QuoteSnapshot } from '../domain/types';

export type AssetClass = 'equity' | 'etf' | 'crypto' | 'cash' | 'other';

export interface CurrentSizing {
  total: number;
  byClass: Record<string, number>; // class -> current base value
}

export interface RebalanceOrder {
  symbol: string;
  /** base-currency value to trade (+ buy, - sell). */
  delta: number;
  direction: 'buy' | 'sell' | 'hold';
  /** current weight and target weight (0..1). */
  currentWeight: number;
  targetWeight: number;
}

export interface RebalancePlan {
  /** 0..1+ — how far off target the current allocation is (sum |Δweight|/2
   *  normalised); > `toleranceBand` means a rebalance is worthwhile. */
  drift: number;
  orders: RebalanceOrder[];
  /** Sum of |delta| across orders — total turnover value. */
  turnover: number;
}

/**
 * Value each symbol in base currency (live quote overrides stored price),
 * grouped by asset class.
 */
export function sizeByClass(
  holdings: InvestmentHolding[],
  quotes: Record<string, QuoteSnapshot>,
  toBase: (amount: number, from: string) => number,
): CurrentSizing {
  const bySymbol = new Map<string, number>();
  const byClass: Record<string, number> = {};
  let total = 0;
  for (const h of holdings) {
    const q = quotes[h.symbol];
    const priceBase = q ? toBase(q.price, q.currency) : (h.currentPriceBase ?? 0);
    if (!Number.isFinite(priceBase) || !Number.isFinite(h.units)) continue;
    const v = priceBase * h.units;
    total += v;
    bySymbol.set(h.symbol, (bySymbol.get(h.symbol) ?? 0) + v);
    const cls: string = (h.assetClass as string) || 'other';
    byClass[cls] = (byClass[cls] ?? 0) + v;
  }
  return { total, byClass };
}

/**
 * Compute a rebalance plan. `target` maps asset class -> weight (sum need not
 * be 1; normalised internally). Symbols are spread proportionally within
 * their class so the *class* drift is removed. Orders are per-symbol value
 * deltas.
 *
 * `toleranceBand` (default 0.05 = 5% drift) gates whether any trades are
 * emitted: if the aggregate drift is below the band, all orders are 'hold'.
 */
export function planRebalance(
  holdings: InvestmentHolding[],
  quotes: Record<string, QuoteSnapshot>,
  target: Record<string, number>,
  toBase: (amount: number, from: string) => number,
  toleranceBand = 0.05,
): RebalancePlan {
  const sizing = sizeByClass(holdings, quotes, toBase);
  const total = sizing.total;
  if (total <= 0 || Object.keys(target).length === 0) {
    return { drift: 0, orders: [], turnover: 0 };
  }

  // Normalise target to weights summing to 1.
  const weightSum = Object.values(target).reduce((s, w) => s + (Number.isFinite(w) ? w : 0), 0);
  if (!(weightSum > 0)) return { drift: 0, orders: [], turnover: 0 };
  const targetW: Record<string, number> = {};
  for (const [cls, w] of Object.entries(target)) {
    targetW[cls] = (Number.isFinite(w) ? w : 0) / weightSum;
  }

  // Drift = 0.5 * sum over classes |currentW - targetW|.
  let drift = 0;
  for (const cls of new Set([...Object.keys(targetW), ...Object.keys(sizing.byClass)])) {
    const curW = (sizing.byClass[cls] ?? 0) / total;
    const tarW = targetW[cls] ?? 0;
    drift += Math.abs(curW - tarW);
  }
  drift /= 2;

  // Build per-symbol orders: within each class, scale each symbol to its
  // share of the class's target value.
  const orders: RebalanceOrder[] = [];
  let turnover = 0;
  const rebalance = drift >= toleranceBand;

  for (const h of holdings) {
    const cls = (h.assetClass as string) || 'other';
    const q = quotes[h.symbol];
    const priceBase = q ? toBase(q.price, q.currency) : (h.currentPriceBase ?? 0);
    if (!Number.isFinite(priceBase) || !Number.isFinite(h.units)) continue;
    const currentVal = priceBase * h.units;
    const currentWeight = currentVal / total;
    // Target value for this symbol = class target share * (symbol's share of
    // its class's current value) so relative proportions within the class hold.
    const classNow = sizing.byClass[cls] ?? 0;
    const symbolShareOfClass = classNow > 0 ? currentVal / classNow : 0;
    const targetVal = (targetW[cls] ?? 0) * total * symbolShareOfClass;
    const targetWeight = targetVal / total;
    const delta = rebalance ? targetVal - currentVal : 0;
    if (Math.abs(delta) < 1e-6) {
      orders.push({ symbol: h.symbol, delta: 0, direction: 'hold', currentWeight, targetWeight });
      continue;
    }
    const direction = delta > 0 ? 'buy' : 'sell';
    orders.push({ symbol: h.symbol, delta, direction, currentWeight, targetWeight });
    turnover += Math.abs(delta);
  }

  return { drift, orders, turnover };
}

export interface DeploymentHoldingInput {
  id: string;
  accountId: string;
  accountName: string;
  symbol: string;
  assetClass: string;
  valueBase: number;
}

export interface CapitalDeploymentBucket {
  key: string;
  currentBase: number;
  currentPct: number;
  targetPct: number;
  addBase: number;
  addSharePct: number;
  postBase: number;
  postPct: number;
  holdings: Array<{
    id: string;
    accountId: string;
    accountName: string;
    symbol: string;
    assetClass: string;
    currentBase: number;
    addBase: number;
    postBase: number;
  }>;
}

export interface CapitalDeploymentAccount {
  accountId: string;
  accountName: string;
  currentBase: number;
  addBase: number;
  postBase: number;
  currentPct: number;
  postPct: number;
  items: Array<{
    holdingId: string;
    symbol: string;
    bucketKey: string;
    addBase: number;
  }>;
}

export interface CapitalDeploymentPlan {
  totalCurrentBase: number;
  totalAddBase: number;
  totalPostBase: number;
  buckets: CapitalDeploymentBucket[];
  byAccount: CapitalDeploymentAccount[];
  addByHolding: Record<string, number>;
  addByAccount: Record<string, number>;
  addByClass: Record<string, number>;
}

const EQUITY_CLASSES = new Set(['equity-us', 'equity-local', 'etf', 'equity']);
const CASH_CLASSES = new Set(['cash', 'mmf']);
const GOLD_SYMBOLS = new Set([
  'GLD', 'GLDM', 'IAU', 'IAUM', 'SGOL', 'PHYS', 'BAR', 'AAAU', 'OUNZ', 'GC=F', 'XAU', 'GOLD',
]);

/**
 * Resolves a holding's effective asset class for allocation & rebalancing.
 * Specifically catches physical/ETF gold tickers (e.g. `GLDM`, `GLD`, `IAU`)
 * inside multi-asset robo portfolios (like StashAway Monthly Portfolio) when
 * stored under a generic `equity-us` / `etf` / `other` class tag.
 */
export function effectiveAssetClass(symbol: string, assetClass: string): string {
  const sym = (symbol || '').trim().toUpperCase().replace(/\s+US$/, '');
  if (GOLD_SYMBOLS.has(sym) && (EQUITY_CLASSES.has(assetClass) || assetClass === 'other' || !assetClass)) {
    return 'gold';
  }
  return assetClass;
}

function resolveTargetBucketKey(assetClass: string, targetKeys: string[]): string | null {
  if (targetKeys.includes(assetClass)) return assetClass;
  if (EQUITY_CLASSES.has(assetClass)) {
    if (targetKeys.includes('equity')) return 'equity';
    const eqKeys = targetKeys.filter((k) => EQUITY_CLASSES.has(k));
    if (eqKeys.length === 1) return eqKeys[0];
  }
  if (CASH_CLASSES.has(assetClass)) {
    if (targetKeys.includes('cash')) return 'cash';
    const cashKeys = targetKeys.filter((k) => CASH_CLASSES.has(k));
    if (cashKeys.length === 1) return cashKeys[0];
  }
  return null;
}

/**
 * Water-filling fresh-capital deployment planner (no sells).
 * Computes how to allocate `newCapitalBase` across target strategy buckets
 * (e.g. 80% Equities / 15% Gold / 5% Crypto) so that underweight buckets fill
 * up toward target weights in exact proportion, then rolls additions down to
 * matching holdings (`CSPX`, `GLD`, `BTC`) and destination accounts (`StashAway`,
 * `HATA`).
 */
export function computeCapitalDeployment(
  holdings: DeploymentHoldingInput[],
  targetWeights: Record<string, number>,
  newCapitalBase: number,
): CapitalDeploymentPlan | null {
  const entries = Object.entries(targetWeights)
    .filter(([, w]) => Number.isFinite(w) && w > 0);
  const weightSum = entries.reduce((s, [, w]) => s + w, 0);
  if (!(weightSum > 0)) return null;

  const normalized = entries.map(([key, w]) => ({ key, weight: w / weightSum }));
  const targetKeys = normalized.map((n) => n.key);

  const bucketCurrent = new Map<string, number>(targetKeys.map((k) => [k, 0]));
  const bucketHoldings = new Map<string, DeploymentHoldingInput[]>(targetKeys.map((k) => [k, []]));
  let totalCurrentBase = 0;

  for (const h of holdings) {
    const val = Number.isFinite(h.valueBase) && h.valueBase > 0 ? h.valueBase : 0;
    totalCurrentBase += val;
    const effCls = effectiveAssetClass(h.symbol, h.assetClass);
    const bKey = resolveTargetBucketKey(effCls, targetKeys);
    if (!bKey) continue;
    bucketCurrent.set(bKey, (bucketCurrent.get(bKey) ?? 0) + val);
    bucketHoldings.get(bKey)!.push({ ...h, assetClass: effCls, valueBase: val });
  }

  const addAmount = Number.isFinite(newCapitalBase) && newCapitalBase > 0 ? newCapitalBase : 0;
  const totalPostBase = totalCurrentBase + addAmount;

  // Piecewise-linear water-filling across target buckets sorted by current / weight
  const addForBucket = new Map<string, number>(targetKeys.map((k) => [k, 0]));
  if (addAmount > 0) {
    const sorted = normalized
      .map((b) => ({
        key: b.key,
        weight: b.weight,
        current: bucketCurrent.get(b.key) ?? 0,
        ratio: (bucketCurrent.get(b.key) ?? 0) / b.weight,
      }))
      .sort((a, b) => a.ratio - b.ratio);

    let remaining = addAmount;
    let activeWeight = 0;
    let waterLevel = sorted[0].ratio;

    for (let i = 0; i < sorted.length; i++) {
      activeWeight += sorted[i].weight;
      waterLevel = sorted[i].ratio;
      const nextRatio = i + 1 < sorted.length ? sorted[i + 1].ratio : Infinity;
      const neededToNext = Number.isFinite(nextRatio) ? activeWeight * (nextRatio - waterLevel) : Infinity;
      if (remaining <= neededToNext + 1e-9) {
        waterLevel += remaining / activeWeight;
        remaining = 0;
        break;
      }
      remaining -= neededToNext;
      waterLevel = nextRatio;
    }

    for (const item of sorted) {
      const rawAdd = Math.max(0, item.weight * waterLevel - item.current);
      addForBucket.set(item.key, rawAdd < 1e-9 ? 0 : rawAdd);
    }
  }

  const addByHolding: Record<string, number> = {};
  const addByAccount: Record<string, number> = {};
  const addByClass: Record<string, number> = {};
  const accountMap = new Map<string, CapitalDeploymentAccount>();

  for (const h of holdings) {
    const val = Number.isFinite(h.valueBase) && h.valueBase > 0 ? h.valueBase : 0;
    if (!accountMap.has(h.accountId)) {
      accountMap.set(h.accountId, {
        accountId: h.accountId,
        accountName: h.accountName,
        currentBase: 0,
        addBase: 0,
        postBase: 0,
        currentPct: 0,
        postPct: 0,
        items: [],
      });
    }
    accountMap.get(h.accountId)!.currentBase += val;
  }

  const buckets: CapitalDeploymentBucket[] = normalized.map(({ key, weight }) => {
    const cur = bucketCurrent.get(key) ?? 0;
    const add = addForBucket.get(key) ?? 0;
    const post = cur + add;
    const hs = bucketHoldings.get(key) ?? [];
    const hsTotal = hs.reduce((s, x) => s + x.valueBase, 0);

    const mappedHoldings = hs.map((h) => {
      const share = hsTotal > 0 ? h.valueBase / hsTotal : hs.length > 0 ? 1 / hs.length : 0;
      const hAdd = add * share;
      if (hAdd > 0) {
        addByHolding[h.id] = (addByHolding[h.id] ?? 0) + hAdd;
        addByAccount[h.accountId] = (addByAccount[h.accountId] ?? 0) + hAdd;
        addByClass[h.assetClass] = (addByClass[h.assetClass] ?? 0) + hAdd;
      }
      const acc = accountMap.get(h.accountId);
      if (acc) {
        acc.addBase += hAdd;
        acc.items.push({
          holdingId: h.id,
          symbol: h.symbol,
          bucketKey: key,
          addBase: hAdd,
        });
      }
      return {
        id: h.id,
        accountId: h.accountId,
        accountName: h.accountName,
        symbol: h.symbol,
        assetClass: h.assetClass,
        currentBase: h.valueBase,
        addBase: hAdd,
        postBase: h.valueBase + hAdd,
      };
    });

    return {
      key,
      currentBase: cur,
      currentPct: totalCurrentBase > 0 ? (cur / totalCurrentBase) * 100 : 0,
      targetPct: weight * 100,
      addBase: add,
      addSharePct: addAmount > 0 ? (add / addAmount) * 100 : 0,
      postBase: post,
      postPct: totalPostBase > 0 ? (post / totalPostBase) * 100 : 0,
      holdings: mappedHoldings,
    };
  });

  const byAccount = [...accountMap.values()]
    .map((a) => ({
      ...a,
      postBase: a.currentBase + a.addBase,
      currentPct: totalCurrentBase > 0 ? (a.currentBase / totalCurrentBase) * 100 : 0,
      postPct: totalPostBase > 0 ? ((a.currentBase + a.addBase) / totalPostBase) * 100 : 0,
    }))
    .sort((a, b) => b.addBase - a.addBase || b.postBase - a.postBase);

  return {
    totalCurrentBase,
    totalAddBase: addAmount,
    totalPostBase,
    buckets,
    byAccount,
    addByHolding,
    addByAccount,
    addByClass,
  };
}
