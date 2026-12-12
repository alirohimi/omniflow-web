// ============================================================================
// Investments — Executive Portfolio Allocation, Rebalancer & Account CRUD.
// Clean 4-KPI header, Capital Rebalancer simulator, interactive Donut/Pie +
// Inspector card, Complete Portfolio Breakdown table, and tabbed Management.
// ============================================================================

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useVaultStore } from '../store/store';
import { useLiveData } from '../hooks/useLiveData';
import { useToast } from '../components/Toast';
import { DelButton } from '../components/DelButton';
import { Disclosure } from '../components/Disclosure';
import { Modal } from '../components/Sheet';
import { EmergencyPanel } from './EmergencyPanel';
import { SavingsGoalsPanel } from './SavingsGoalsPanel';
import { AutoInvestPanel, ContributionPanel } from './AutoInvestPanel';
import { FirePanel } from './FirePanel';
import { AllocationPie, colorForClass, type PieSlice } from '../components/AllocationPie';
import { fxService, marketDataService } from '../services';
import { classReferenceSymbol } from '../services/marketData';
import { computeCapitalDeployment, computeEmergency, effectiveAssetClass, predictedBrokerValueBase, portfolioPnl } from '../insights';
import { recordAutoTrackSample, calibrationSanity, autoTrackDrift } from '../insights/autotrack';
import { calibrateAccountNavFactor, calibrateRoboSleeves, planDepositHoldingSync, valueInBase } from '../ai/portfolio';
import { parseBrokerScreenshot } from '../ai/brokerSync';
import type { AccountLine } from '../ai/portfolio';
import { CURRENCIES, currencyInfo, EMERGENCY_DEFAULT, FAMED_STRATEGIES, formatMoney } from '../domain/enums';
import { ThemedSelect } from '../components/ThemedSelect';
import { IRefresh, IPlus, IPencil, IDots, ICheck } from '../icons';
import type { InvestmentAccount, InvestmentHolding } from '../domain/types';

const ASSET_CLASSES = ['equity-us', 'equity-local', 'etf', 'crypto', 'gold', 'cash', 'mmf'] as const;
const CLASS_LABEL: Record<string, string> = {
  'equity-us': 'Global Equities',
  'equity-local': 'Local Equities',
  etf: 'ETFs / Index',
  crypto: 'Crypto',
  gold: 'Gold',
  cash: 'Cash',
  mmf: 'Money Market',
  equity: 'Equities',
  bond: 'Bonds',
  international: 'International',
};
const PAR_CLASSES: InvestmentHolding['assetClass'][] = ['cash', 'mmf'];
const isParClass = (c: InvestmentHolding['assetClass']) => PAR_CLASSES.includes(c);

const parSymbolFor = (c: InvestmentHolding['assetClass']) =>
  c === 'cash' ? 'CASH' : c === 'mmf' ? 'MMF' : c.toUpperCase();

/** Task 018: price the UNSEEDED non-par sleeves of one account (refPrice ≤ 1,
 *  no usable live quote at sync time) from the asset-class reference ticker,
 *  so a sync-time calibration sees them as MARKET sleeves — not silent par
 *  cash, which is what made `calibrateRoboSleeves` inflate `k` and skew every
 *  refPrice by a constant factor (the "huge error" vs. StashAway).
 *
 *  One class ticker fetch per asset class (cached in the map). Returns
 *  holdingId → { price, currency, fxRate } where `price` is in `currency`
 *  (the ticker's native quote currency, exactly like the creation flow's
 *  `fetchSleeveQuote`) and `fxRate` is base-per-quote (1 when in base), so
 *  the caller can seed the calibration input — and later `refPrice` +
 *  `refFxRate` — in one consistent unit system. Skipped (stays 0/absent)
 *  when the fetch fails or the FX rate is unavailable: the sleeve keeps its
 *  flat value until a live quote lands, same as the existing auto-heal. */
async function healUnseededSleeves(
  sleeves: InvestmentHolding[],
  rates: Awaited<ReturnType<typeof fxService.latest>> | null,
  base: string,
): Promise<Map<string, { price: number; currency: string; fxRate: number }>> {
  const out = new Map<string, { price: number; currency: string; fxRate: number }>();
  const byClass = new Map<InvestmentHolding['assetClass'], { price: number; currency: string } | null>();
  for (const s of sleeves) {
    if (!s.isAllocation || isParClass(s.assetClass)) continue;
    if (Number.isFinite(s.refPrice) && (s.refPrice ?? 0) > 1) continue;
    if (!byClass.has(s.assetClass)) {
      const sym = classReferenceSymbol(s.assetClass);
      const q = await marketDataService.quote({
        id: '__ref__', accountId: '', symbol: sym,
        assetClass: s.assetClass,
        holdingCurrency: base, units: 1, averageEntryPrice: 1,
        currentPriceLocal: 0, currentPriceBase: 0,
      }).catch(() => null);
      byClass.set(
        s.assetClass,
        q && Number.isFinite(q.price) && q.price > 0
          ? { price: q.price, currency: q.currency || base }
          : null,
      );
    }
    const ref = byClass.get(s.assetClass);
    if (!ref) continue;
    const fx = ref.currency === base ? 1 : (rates ? fxService.toBase(1, ref.currency, rates) : 0);
    if (Number.isFinite(fx) && fx > 0) {
      out.set(s.id, { price: ref.price, currency: ref.currency, fxRate: fx });
    }
  }
  return out;
}

type PortfolioSection = 'satellite' | 'cash' | 'more';
const sectionForType = (t: InvestmentAccount['accountType']): PortfolioSection =>
  t === 'robo' ? 'satellite' : t === 'cash' ? 'cash' : 'more';
const SECTION_META: Record<PortfolioSection, { title: string; subtitle: string }> = {
  satellite: { title: 'Satellite', subtitle: 'Robo-advisor & target strategies' },
  cash: { title: 'Cash & Reserves', subtitle: 'Liquid cash & money market' },
  more: { title: 'Direct Brokers & Crypto', subtitle: 'Equities, ETFs & digital assets' },
};

const BUCKET_PALETTE = ['#4f46e5', '#f59e0b', '#10b981', '#06b6d4', '#8b5cf6', '#ec4899', '#64748b'];

function DailyChangePill({ delta, base }: { delta: number | null; base: string }) {
  if (delta == null) return null;
  if (delta === 0) return <span className="pill-flat" title="No change since yesterday">—</span>;
  const up = delta > 0;
  return (
    <span className={`pill-daily ${up ? 'up' : 'down'}`}>
      {up ? '▲' : '▼'} {up ? '+' : '−'}{formatMoney(Math.abs(delta), base)}
      <span className="pill-sub"> today</span>
    </span>
  );
}

export function InvestmentsView() {
  const store = useVaultStore();
  const live = useLiveData();
  const { toast } = useToast();
  const { vault } = store;
  if (!vault) return null;
  const base = vault.prefs.baseCurrency;

  // ---- Display & Simulator controls (mirroring reference UI) ----
  const [displayCur, setDisplayCur] = useState<string>(base);
  useEffect(() => { setDisplayCur(base); }, [base]);

  const displayCurrencies = useMemo(() => {
    const candidates = [base, 'USD', 'MYR', 'IDR', 'SGD'];
    const uniq: string[] = [];
    for (const c of candidates) {
      if (!uniq.includes(c)) uniq.push(c);
      if (uniq.length === 3) break;
    }
    return uniq;
  }, [base]);

  const convertFromBase = (amountBase: number, targetCur: string): number => {
    if (targetCur === base || !live.fx) return amountBase;
    try {
      const oneTargetInBase = fxService.toBase(1, targetCur, live.fx);
      return oneTargetInBase > 0 ? amountBase / oneTargetInBase : amountBase;
    } catch {
      return amountBase;
    }
  };
  const fmtDisplay = (amountBase: number) =>
    formatMoney(convertFromBase(amountBase, displayCur), displayCur);

  const [chartMode, setChartMode] = useState<'donut' | 'pie'>('donut');
  const [activePie, setActivePie] = useState<'account' | 'class' | 'holding'>('account');
  const [excludeReserve, setExcludeReserve] = useState(false);
  const [selectedSlice, setSelectedSlice] = useState<string | null>(null);
  const [manageTab, setManageTab] = useState<'accounts' | 'add' | 'tools' | 'fire'>('accounts');

  // Rebalancer simulator (aligned with active Target Strategy & assets)
  const [deployEnabled, setDeployEnabled] = useState(false);
  const [newCapitalStr, setNewCapitalStr] = useState('5000');
  const newCapitalBase = useMemo(() => {
    const n = parseFloat(newCapitalStr);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }, [newCapitalStr]);

  // ---- Account + Holding form state ----
  const [platform, setPlatform] = useState('');
  const [acctType, setAcctType] = useState<InvestmentAccount['accountType']>('broker');
  const [deposit, setDeposit] = useState('');
  const [roboCurrentStart, setRoboCurrentStart] = useState('');
  const [accountId, setAccountId] = useState('');
  const [symbol, setSymbol] = useState('');
  const [assetClass, setAssetClass] = useState<InvestmentHolding['assetClass']>('equity-us');
  const [holdCur, setHoldCur] = useState(base);
  const [units, setUnits] = useState('');
  const [entry, setEntry] = useState('');
  const [amount, setAmount] = useState('');
  const [roboSleevePct, setRoboSleevePct] = useState('');
  const [editHolding, setEditHolding] = useState<InvestmentHolding | null>(null);
  const parMode = isParClass(assetClass);

  // Auto-select a sensible target account for Step 2 when accounts exist and
  // no valid target is chosen yet (prefer non-robo accounts, since StashAway
  // portfolios already create their sleeves in Step 1).
  useEffect(() => {
    if (vault.accounts.length === 0) return;
    if (accountId && vault.accounts.some((a) => a.id === accountId)) return;
    const preferred = vault.accounts.find((a) => a.accountType !== 'robo') ?? vault.accounts[0];
    if (preferred) setAccountId(preferred.id);
  }, [vault.accounts, accountId]);

  const [saRefs, setSaRefs] = useState<Record<string, number>>({});
  const [roboRows, setRoboRows] = useState<{ assetClass: InvestmentHolding['assetClass']; pct: string; ticker: string }[]>([
    { assetClass: 'equity-us', pct: '60', ticker: '' },
    { assetClass: 'gold', pct: '20', ticker: '' },
    { assetClass: 'cash', pct: '20', ticker: '' },
  ]);
  const isRobo = acctType === 'robo';
  /**
   * Seed the reference price for a sleeve.
   * When the row has a custom ticker the quote engine fetches THAT instrument
   * (so refPrice anchors to CSPX, GLD, QQQ, etc., not the broad index).
   * Cache key is `TICKER` when set, or `assetClass` otherwise, so changing
   * the ticker field triggers a fresh fetch and overwrites the stale ref.
   */
  const seedRoboRefs = async (rows: { assetClass: string; ticker: string }[]) => {
    await Promise.all(
      rows.map(async (r) => {
        const cacheKey = (r.ticker && r.ticker.trim()) ? r.ticker.trim().toUpperCase() : r.assetClass;
        if (saRefs[cacheKey] && saRefs[cacheKey] > 0) return;
        try {
          let p = 0;
          if (r.ticker && r.ticker.trim()) {
            // Build a synthetic holding so the existing quote() routing handles
            // crypto (CoinGecko) vs equity/ETF/gold (Yahoo) automatically.
            const q = await marketDataService.quote({
              id: '__ref__', accountId: '', symbol: r.ticker.trim().toUpperCase(),
              assetClass: r.assetClass as InvestmentHolding['assetClass'],
              holdingCurrency: base, units: 1, averageEntryPrice: 1,
              currentPriceLocal: 0, currentPriceBase: 0,
            });
            p = Number.isFinite(q.price) && q.price > 0 ? q.price : 0;
          } else {
            p = await marketDataService.referencePriceFor(r.assetClass, base);
          }
          if (p > 0) setSaRefs((prev) => ({ ...prev, [cacheKey]: p }));
        } catch { /* offline */ }
      }),
    );
  };
  useEffect(() => {
    if (isRobo) void seedRoboRefs(roboRows.map((r) => ({ assetClass: r.assetClass, ticker: r.ticker })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRobo]);

  const pickAssetClass = (c: InvestmentHolding['assetClass']) => {
    setAssetClass(c);
    if (isParClass(c)) setSymbol(parSymbolFor(c));
  };

  // ---- Live portfolio computations ----
  const accLines = useMemo(() => {
    const m = new Map<string, AccountLine>();
    if (live.portfolio) for (const a of live.portfolio.byAccount) m.set(a.account.id, a);
    return m;
  }, [live.portfolio]);

  const dailyChange = useMemo(() => {
    const m = new Map<string, number | null>();
    const hist = vault.accountHistory ?? {};
    for (const [accId, pts] of Object.entries(hist)) {
      if (pts.length < 2) { m.set(accId, null); continue; }
      const today = pts[pts.length - 1];
      const yesterday = pts[pts.length - 2];
      m.set(accId, today.valueBase - yesterday.valueBase);
    }
    return m;
  }, [vault.accountHistory]);

  const lastCaptured = useRef<string>('');
  useEffect(() => {
    if (!live.portfolio) return;
    const values: Record<string, number> = {};
    for (const line of live.portfolio.byAccount) {
      values[line.account.id] = Math.round(line.valueBase * 100) / 100;
    }
    const sig = JSON.stringify(values);
    if (sig === lastCaptured.current) return;
    lastCaptured.current = sig;
    store.captureAccountValues(values);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live.portfolio]);

  // Auto-heal non-par allocation sleeves created while offline (refPrice <= 1):
  // once a live quote lands, anchor refPrice + refFxRate so future market
  // and FX moves calculate P&L automatically without needing to recreate.
  useEffect(() => {
    for (const h of vault.holdings) {
      if (!h.isAllocation || isParClass(h.assetClass)) continue;
      if (Number.isFinite(h.refPrice) && (h.refPrice ?? 0) > 1) continue;
      const q = live.quotes[h.symbol];
      if (q && (q.source === 'yahoo' || q.source === 'coingecko') && Number.isFinite(q.price) && q.price > 1) {
        const curFx = q.currency === base ? 1 : (live.fx ? fxService.toBase(1, q.currency, live.fx) : 0);
        store.updateHolding(h.id, {
          refPrice: q.price,
          ...(q.currency !== base && curFx > 0 ? { refFxRate: curFx } : {}),
        });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live.quotes, live.fx, vault.holdings]);

  const pnl = useMemo(() => {
    if (!live.portfolio) return null;
    return portfolioPnl(live.portfolio, vault.accounts, vault.contributions ?? [], {
      rateToBase: (c) => (live.fx ? fxService.toBase(1, c, live.fx) : c === base ? 1 : 0),
    });
  }, [live.portfolio, live.fx, base, vault.accounts, vault.contributions]);

  const reservedIds = useMemo(
    () => new Set((vault.emergency?.items ?? []).filter((i) => i.kind === 'account' && i.accountId).map((i) => i.accountId!)),
    [vault.emergency],
  );

  const emRes = useMemo(
    () =>
      computeEmergency({
        emergency: vault.emergency ?? EMERGENCY_DEFAULT,
        expenses: vault.expenses,
        accounts: vault.accounts,
        portfolio: live.portfolio,
        fx: live.fx,
        base,
        now: Date.now(),
      }),
    [vault, live.portfolio, live.fx, base],
  );

  // De-duplicated account lines (non-sleeve) for KPIs, breakdown table, and rebalancer
  const accountRows = useMemo(() => {
    const lines = pnl?.accounts ?? [];
    return lines
      .filter((l) => !l.account.isSubView)
      .map((l, idx) => {
        const isEmergency = reservedIds.has(l.account.id) || l.account.accountType === 'cash';
        const deposit = l.capitalBase > 0 ? l.capitalBase : l.costBase;
        const val = l.valueBase;
        const profit = deposit > 0 ? val - deposit : null;
        const retPct = deposit > 0 && profit != null ? (profit / deposit) * 100 : null;
        return {
          account: l.account,
          isEmergency,
          brokerLocked: Number.isFinite(l.account.brokerValueBase) && (l.account.brokerValueBase ?? 0) > 0,
          depositBase: deposit,
          valueBase: val,
          pnlBase: profit,
          retPct,
          color: BUCKET_PALETTE[idx % BUCKET_PALETTE.length],
        };
      });
  }, [pnl, reservedIds]);

  const brokerLockedAccounts = useMemo(
    () =>
      vault.accounts.filter((a) => {
        if (a.isSubView) return false;
        if (!Number.isFinite(a.brokerValueBase) || (a.brokerValueBase ?? 0) <= 0) return false;
        const liveLine = live.portfolio?.byAccount.find((l) => l.account.id === a.id);
        // Only warn on accounts holding live-quoted assets (equity/etf/gold/crypto);
        // cash/MMF accounts rely on brokerValueBase for accrued interest/FX.
        return (liveLine?.lines ?? []).some((l) => !isParClass(l.holding.assetClass));
      }),
    [vault.accounts, live.portfolio],
  );
  const subViewAccounts = useMemo(
    () => vault.accounts.filter((a) => Boolean(a.isSubView)),
    [vault.accounts],
  );
  const clearAllBrokerLocks = () => {
    for (const a of brokerLockedAccounts) store.updateAccount(a.id, { brokerValueBase: undefined });
    toast('Switched all locked accounts back to live market quotes.', 'ok');
  };
  const includeAllSubViews = () => {
    for (const a of subViewAccounts) store.updateAccount(a.id, { isSubView: undefined });
    toast('Included all accounts in Portfolio & Net Worth totals.', 'ok');
  };

  const investRows = useMemo(() => accountRows.filter((r) => !r.isEmergency), [accountRows]);
  const emergencyRows = useMemo(() => accountRows.filter((r) => r.isEmergency), [accountRows]);
  const emergencyAccountIds = useMemo(
    () => new Set(emergencyRows.map((r) => r.account.id)),
    [emergencyRows],
  );
  const subViewAccountIds = useMemo(
    () => new Set(subViewAccounts.map((a) => a.id)),
    [subViewAccounts],
  );

  // Active target allocation weights (shared across Rebalancer, Target Strategy & Coach)
  const activeStrategyKey = vault.prefs.coachStrategy ?? '60-40';
  const activeStrategyMeta = FAMED_STRATEGIES[activeStrategyKey as keyof typeof FAMED_STRATEGIES] ?? null;
  const activeTargetWeights = useMemo<Record<string, number>>(() => {
    if (activeStrategyKey === 'custom') {
      const clean: Record<string, number> = {};
      for (const [cls, w] of Object.entries(vault.prefs.targetAllocation ?? {})) {
        if (typeof w === 'number' && Number.isFinite(w) && w > 0) clean[cls] = w;
      }
      return clean;
    }
    return activeStrategyMeta ? { ...activeStrategyMeta.allocation } : {};
  }, [activeStrategyKey, activeStrategyMeta, vault.prefs.targetAllocation]);

  // Multi-asset fresh-capital rebalancer aligned with Target Strategy (e.g. 80/15/5 across CSPX, GLD, BTC)
  const rebalancerPlan = useMemo(() => {
    if (investRows.length === 0) return null;
    const inputs: Array<{
      id: string;
      accountId: string;
      accountName: string;
      symbol: string;
      assetClass: string;
      valueBase: number;
    }> = [];
    for (const r of investRows) {
      const accHoldings = vault.holdings.filter((h) => h.accountId === r.account.id);
      if (accHoldings.length === 0) continue;
      const line = accLines.get(r.account.id);
      const rawPerHolding = accHoldings.map((h) => {
        const found = line?.lines.find((x) => x.holding.id === h.id);
        if (found) return found.ok ? found.valueBase : 0;
        const q = live.quotes[h.symbol];
        const rBase = live.fx ? fxService.toBase(1, h.holdingCurrency, live.fx) : (h.holdingCurrency === base ? 1 : 0);
        const res = valueInBase(h, q, base, (c) => (live.fx ? fxService.toBase(1, c, live.fx) : c === base ? 1 : 0) || rBase);
        return res.ok ? res.valueBase : 0;
      });
      const rawSum = rawPerHolding.reduce((s, v) => s + v, 0);
      const scale = rawSum > 0 && r.valueBase > 0 ? r.valueBase / rawSum : 1;
      accHoldings.forEach((h, i) => {
        inputs.push({
          id: h.id,
          accountId: r.account.id,
          accountName: r.account.platformName,
          symbol: h.symbol,
          assetClass: h.assetClass,
          valueBase: rawPerHolding[i] * scale,
        });
      });
    }
    return computeCapitalDeployment(inputs, activeTargetWeights, newCapitalBase);
  }, [investRows, vault.holdings, accLines, live.quotes, live.fx, base, activeTargetWeights, newCapitalBase]);

  const deployDeltaFor = (accId: string): number => {
    if (!deployEnabled || !rebalancerPlan) return 0;
    return rebalancerPlan.addByAccount[accId] ?? 0;
  };
  const deployDeltaForHolding = (holdingId: string): number => {
    if (!deployEnabled || !rebalancerPlan) return 0;
    return rebalancerPlan.addByHolding[holdingId] ?? 0;
  };

  // Totals (include simulated new capital when switch is ON)
  const simAddTotal =
    deployEnabled && rebalancerPlan
      ? Object.values(rebalancerPlan.addByAccount).reduce((s, v) => s + v, 0)
      : 0;
  const totalCurrentBase = useMemo(
    () => accountRows.reduce((s, r) => s + r.valueBase, 0) + simAddTotal,
    [accountRows, simAddTotal],
  );
  const totalDepositBase = useMemo(
    () => accountRows.reduce((s, r) => s + r.depositBase, 0) + simAddTotal,
    [accountRows, simAddTotal],
  );
  const totalPnlBase = totalDepositBase > 0 ? totalCurrentBase - totalDepositBase : null;
  const totalPnlPct = totalDepositBase > 0 && totalPnlBase != null ? (totalPnlBase / totalDepositBase) * 100 : null;

  const investTotalBase = useMemo(
    () => investRows.reduce((s, r) => s + r.valueBase, 0) + simAddTotal,
    [investRows, simAddTotal],
  );
  const emergencyTotalBase = useMemo(
    () => emergencyRows.reduce((s, r) => s + r.valueBase, 0),
    [emergencyRows],
  );
  const emergencyRatioBase = emRes.reserve;
  const splitDenom = investTotalBase + emergencyRatioBase;
  const investSharePct = splitDenom > 0 ? (investTotalBase / splitDenom) * 100 : 0;
  const emergencySharePct = splitDenom > 0 ? 100 - investSharePct : 0;

  // Pie slices for AllocationPie
  const rateToBase = (code: string): number =>
    live.fx ? fxService.toBase(1, code, live.fx) : code === base ? 1 : 0;

  const visibleAccountRows = useMemo(
    () => (excludeReserve ? investRows : accountRows),
    [excludeReserve, investRows, accountRows],
  );

  // Allocation-aware holding value lookup (respects StashAway calibrated sleeves).
  const holdingValueBase = (h: InvestmentHolding): number => {
    const accLine = accLines.get(h.accountId);
    const found = accLine?.lines.find((l) => l.holding.id === h.id);
    if (found) return found.ok ? found.valueBase : 0;
    const q = live.quotes[h.symbol];
    const { valueBase, ok } = valueInBase(h, q, base, rateToBase);
    return ok ? valueBase : 0;
  };

  // Actual investments-only allocation % by asset class (and broad strategy buckets)
  // for live "Actual vs Target" drift comparison in Target Strategy.
  const actualClassMix = useMemo(() => {
    const byCls: Record<string, number> = {};
    let total = 0;
    for (const h of vault.holdings) {
      if (emergencyAccountIds.has(h.accountId) || subViewAccountIds.has(h.accountId)) continue;
      const v = holdingValueBase(h) + deployDeltaForHolding(h.id);
      if (v <= 0) continue;
      const cls = effectiveAssetClass(h.symbol, h.assetClass);
      byCls[cls] = (byCls[cls] ?? 0) + v;
      total += v;
    }
    const equityTargetKeys = Object.keys(activeTargetWeights).filter((k) =>
      k === 'equity' || k === 'equity-us' || k === 'equity-local' || k === 'etf',
    );
    const cashTargetKeys = Object.keys(activeTargetWeights).filter((k) => k === 'cash' || k === 'mmf');
    const pct = (c: string): number => {
      if (total <= 0) return 0;
      if (c === 'equity' || ((c === 'equity-us' || c === 'equity-local' || c === 'etf') && equityTargetKeys.length === 1)) {
        return (((byCls['equity-us'] ?? 0) + (byCls['equity-local'] ?? 0) + (byCls['etf'] ?? 0)) / total) * 100;
      }
      if (c === 'cash' || (c === 'mmf' && cashTargetKeys.length === 1)) {
        return (((byCls['cash'] ?? 0) + (byCls['mmf'] ?? 0)) / total) * 100;
      }
      return ((byCls[c] ?? 0) / total) * 100;
    };
    return { total, pct, byCls };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault.holdings, emergencyAccountIds, subViewAccountIds, accLines, live.quotes, live.fx, base, deployEnabled, rebalancerPlan, activeTargetWeights]);

  const pieSlices = useMemo<PieSlice[]>(() => {
    if (activePie === 'account') {
      return visibleAccountRows
        .map((r) => ({
          key: r.account.id,
          label: r.account.platformName,
          valueBase: r.valueBase + deployDeltaFor(r.account.id),
          color: r.color,
        }))
        .filter((s) => s.valueBase > 0);
    }
    const filteredHoldings = vault.holdings.filter(
      (h) => !subViewAccountIds.has(h.accountId) && (!excludeReserve || !emergencyAccountIds.has(h.accountId)),
    );
    if (activePie === 'holding') {
      return filteredHoldings
        .map((h) => ({
          key: h.id,
          label: h.symbol,
          valueBase: holdingValueBase(h) + deployDeltaForHolding(h.id),
          color: colorForClass(effectiveAssetClass(h.symbol, h.assetClass), 0),
        }))
        .filter((s) => s.valueBase > 0);
    }
    const byClass = new Map<string, { valueBase: number; sub: { label: string; valueBase: number }[] }>();
    for (const h of filteredHoldings) {
      const v = holdingValueBase(h) + deployDeltaForHolding(h.id);
      const cls = effectiveAssetClass(h.symbol, h.assetClass);
      const row = byClass.get(cls) ?? { valueBase: 0, sub: [] };
      row.valueBase += v;
      row.sub.push({ label: h.symbol, valueBase: v });
      byClass.set(cls, row);
    }
    return [...byClass.entries()]
      .filter(([, v]) => v.valueBase > 0)
      .map(([cls, v]) => ({
        key: cls,
        label: CLASS_LABEL[cls] ?? cls,
        valueBase: v.valueBase,
        color: colorForClass(cls, 0),
        sub: v.sub,
      }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePie, excludeReserve, visibleAccountRows, emergencyAccountIds, subViewAccountIds, vault.holdings, accLines, live.quotes, live.fx, base, deployEnabled, rebalancerPlan]);

  const totalPieValue = useMemo(() => pieSlices.reduce((s, x) => s + x.valueBase, 0), [pieSlices]);

  // Selected slice details for Inspector card
  const inspector = useMemo(() => {
    const slice = selectedSlice ? pieSlices.find((s) => s.key === selectedSlice) ?? null : null;
    if (!slice) {
      const scopeVal = excludeReserve ? investTotalBase : totalCurrentBase;
      const scopeDep = excludeReserve
        ? investRows.reduce((s, r) => s + r.depositBase + deployDeltaFor(r.account.id), 0)
        : totalDepositBase;
      const scopePnl = scopeDep > 0 ? scopeVal - scopeDep : null;
      const scopeRet = scopeDep > 0 && scopePnl != null ? (scopePnl / scopeDep) * 100 : null;
      return {
        tag: excludeReserve ? 'Portfolio Only (No Reserve)' : 'Overall View',
        title: `${excludeReserve ? 'Investment Portfolio' : 'Combined Portfolio'} (${visibleAccountRows.length} ${visibleAccountRows.length === 1 ? 'Bucket' : 'Buckets'})`,
        subtitle: vault.holdings.length > 0
          ? `${vault.holdings.length} holdings across ${vault.accounts.length} accounts`
          : 'No holdings tracked yet',
        sharePct: totalPieValue > 0 ? 100 : 0,
        valueBase: scopeVal,
        depositBase: scopeDep,
        pnlBase: scopePnl,
        retPct: scopeRet,
      };
    }
    const accRow = activePie === 'account' ? visibleAccountRows.find((r) => r.account.id === slice.key) : null;
    const val = slice.valueBase;
    const dep = accRow ? accRow.depositBase + deployDeltaFor(accRow.account.id) : 0;
    const profit = dep > 0 ? val - dep : null;
    const ret = dep > 0 && profit != null ? (profit / dep) * 100 : null;
    return {
      tag: accRow ? (accRow.isEmergency ? 'Emergency Buffer' : 'Investment Account') : activePie === 'holding' ? 'Holding' : 'Asset Class',
      title: slice.label,
      subtitle: accRow ? accRow.account.accountType : `${((val / (totalPieValue || 1)) * 100).toFixed(1)}% of ${excludeReserve ? 'investments' : 'portfolio'}`,
      sharePct: totalPieValue > 0 ? (val / totalPieValue) * 100 : 0,
      valueBase: val,
      depositBase: dep,
      pnlBase: profit,
      retPct: ret,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSlice, pieSlices, activePie, excludeReserve, visibleAccountRows, investRows, investTotalBase, totalPieValue, totalCurrentBase, totalDepositBase, totalPnlBase, totalPnlPct, vault.holdings.length, vault.accounts.length]);

  const otherCurrenciesLine = (amountBase: number) => {
    const others = ['USD', 'MYR', 'EUR', 'SGD', 'IDR'].filter((c) => c !== displayCur).slice(0, 2);
    return others.map((c) => `${formatMoney(convertFromBase(amountBase, c), c)} ${c}`).join(' • ');
  };

  // ---- CRUD handlers ----
  const fetchSleeveQuote = async (
    assetClassName: InvestmentHolding['assetClass'],
    tickerStr: string,
  ): Promise<{ price: number; currency: string }> => {
    const cleanTicker = tickerStr.trim().toUpperCase();
    try {
      if (cleanTicker) {
        const q = await marketDataService.quote({
          id: '__ref__', accountId: '', symbol: cleanTicker,
          assetClass: assetClassName,
          holdingCurrency: base, units: 1, averageEntryPrice: 1,
          currentPriceLocal: 0, currentPriceBase: 0,
        });
        return {
          price: Number.isFinite(q.price) && q.price > 0 ? q.price : 0,
          currency: q.currency || base,
        };
      }
      const p = await marketDataService.referencePriceFor(assetClassName, base);
      return { price: p, currency: base };
    } catch {
      return { price: 0, currency: base };
    }
  };

  const addAccount = async () => {
    const name = platform.trim();
    if (!name) return;
    const d = parseFloat(deposit);
    const depositOk = Number.isFinite(d) && d > 0;
    const curStart = parseFloat(roboCurrentStart);
    const curStartOk = Number.isFinite(curStart) && curStart > 0;
    if (isRobo) {
      const validRows = roboRows.filter((r) => Number.isFinite(parseFloat(r.pct)) && parseFloat(r.pct) > 0);
      if (validRows.length === 0) {
        toast('Pick at least one asset to allocate to');
        return;
      }
      const rates = live.fx ?? (await fxService.latest(base).catch(() => null));
      const rawSleeves = await Promise.all(
        validRows.map(async (r, idx) => {
          const cleanTicker = r.ticker.trim().toUpperCase();
          const cacheKey = cleanTicker || r.assetClass;
          let ref = saRefs[cacheKey] || 0;
          let quoteCur = base;
          if (!isParClass(r.assetClass)) {
            const q = await fetchSleeveQuote(r.assetClass, cleanTicker);
            if (q.price > 0) {
              ref = q.price;
              quoteCur = q.currency;
              setSaRefs((prev) => ({ ...prev, [cacheKey]: q.price }));
            }
          }
          const curFx = quoteCur === base ? 1 : (rates ? fxService.toBase(1, quoteCur, rates) : 0);
          return {
            id: `tmp-${idx}`,
            assetClass: r.assetClass,
            allocationPct: parseFloat(r.pct),
            refPrice: ref,
            refFxRate: quoteCur !== base && Number.isFinite(curFx) && curFx > 0 ? curFx : undefined,
            quoteCurrency: quoteCur,
            curFxRate: Number.isFinite(curFx) ? curFx : 0,
            ticker: cleanTicker || undefined,
          };
        }),
      );
      if (depositOk && curStartOk) {
        const patches = calibrateRoboSleeves(
          rawSleeves.map((s) => ({
            id: s.id,
            assetClass: s.assetClass,
            allocationPct: s.allocationPct,
            livePrice: s.refPrice,
            refPrice: s.refPrice,
            quoteCurrency: s.quoteCurrency,
            curFxRate: s.curFxRate,
          })),
          d,
          curStart,
          base,
        );
        if (patches) {
          const byId = new Map(patches.map((p) => [p.id, p]));
          for (const s of rawSleeves) {
            const p = byId.get(s.id);
            if (p) {
              s.refPrice = p.refPrice;
              s.refFxRate = p.refFxRate;
            }
          }
        }
      }
      const sleeves = rawSleeves.map(({ assetClass: ac, allocationPct, refPrice, refFxRate, ticker }) => ({
        assetClass: ac,
        allocationPct,
        refPrice,
        refFxRate,
        ticker,
      }));
      const id = store.addAllocationPortfolio({
        platformName: name,
        netDepositBase: depositOk ? d : 0,
        holdingCurrency: base,
        sleeves,
      });
      if (depositOk && curStartOk) {
        // Seed the auto-track memory so the NEXT synced StashAway value can
        // start measuring (and correcting) tracker drift. predictedValueBase
        // is 0 here — the model had no value before creation.
        store.updateAccount(id, {
          calibHistory: recordAutoTrackSample(undefined, {
            at: Date.now(),
            brokerValueBase: curStart,
            predictedValueBase: 0,
            depositBase: d,
          }),
        });
      }
      setAccountId(id);
      setPlatform('');
      setDeposit('');
      setRoboCurrentStart('');
      toast(
        depositOk && curStartOk
          ? `Created & calibrated ${name} to ${formatMoney(curStart, base)} — future moves track live prices`
          : `Created ${name} — ${sleeves.length} asset${sleeves.length > 1 ? 's' : ''} tracking live prices`,
      );
      return;
    }
    const id = store.addAccount({
      platformName: name,
      accountType: acctType,
    });
    setAccountId(id);
    setPlatform('');
    setDeposit('');
    toast(`Account "${name}" created and set as target`);
  };

  const toReserve = (id: string) => {
    const acc = vault.accounts.find((a) => a.id === id);
    if (!acc) return;
    store.addEmergencyItem({
      kind: 'account',
      name: acc.platformName,
      currency: base,
      accountId: id,
      createdAt: Date.now(),
    });
    toast(`"${acc.platformName}" added to the emergency reserve.`);
  };

  const unReserve = (id: string) => {
    const removed = (vault.emergency?.items ?? []).filter(
      (i) => i.kind === 'account' && i.accountId === id,
    );
    if (removed.length === 0) return;
    for (const item of removed) store.deleteEmergencyItem(item.id);
    toast(`Removed "${vault.accounts.find((a) => a.id === id)?.platformName ?? 'account'}" from the reserve.`);
  };

  const addHolding = async () => {
    const par = isParClass(assetClass);
    const am = parseFloat(amount);
    if (par && (!accountId || !isFinite(am) || am <= 0)) return;
    const u = parseFloat(units);
    const e = parseFloat(entry);
    if (!par && (!accountId || !symbol.trim() || !isFinite(u) || u <= 0)) return;
    const finalUnits = par ? am : u;
    const finalEntry = par ? 1 : e;
    const finalSymbol = (par ? parSymbolFor(assetClass) : symbol.trim()).toUpperCase();
    let local = par ? 1 : e || 0;
    let priceBase = local;
    try {
      const rates = await fxService.latest(base);
      if (holdCur !== base) {
        const r = fxService.toBase(1, holdCur, rates);
        priceBase = Number.isFinite(r) ? local * r : 0;
      }
    } catch { /* offline */ }
    store.addHolding({
      accountId,
      symbol: finalSymbol,
      assetClass,
      holdingCurrency: holdCur,
      units: finalUnits,
      averageEntryPrice: finalEntry,
      currentPriceLocal: local || undefined,
      currentPriceBase: priceBase || undefined,
    });
    const addedAcct = vault.accounts.find((a) => a.id === accountId);
    if (addedAcct && Number.isFinite(addedAcct.brokerValueBase) && (addedAcct.brokerValueBase ?? 0) > 0) {
      store.updateAccount(addedAcct.id, { brokerValueBase: undefined });
    }
    setSymbol(''); setUnits(''); setEntry(''); setAmount('');
    toast(`Added ${finalSymbol} to target account`);
  };

  const targetAcct = vault.accounts.find((a) => a.id === accountId) ?? null;
  const targetIsRobo = targetAcct?.accountType === 'robo';

  const addRoboSleeve = async () => {
    const pct = parseFloat(roboSleevePct);
    if (!accountId || !Number.isFinite(pct) || pct <= 0) {
      toast('Enter an allocation % greater than 0.', 'err');
      return;
    }
    const cleanTicker = symbol.trim().toUpperCase();
    const sym = cleanTicker || classReferenceSymbol(assetClass);
    const par = isParClass(assetClass);
    let ref = par ? 1 : 0;
    let refFxRate: number | undefined;
    if (!par) {
      const rates = live.fx ?? (await fxService.latest(base).catch(() => null));
      const q = await fetchSleeveQuote(assetClass, cleanTicker);
      if (q.price > 0) {
        ref = q.price;
        const curFx = q.currency === base ? 1 : (rates ? fxService.toBase(1, q.currency, rates) : 0);
        if (q.currency !== base && Number.isFinite(curFx) && curFx > 0) refFxRate = curFx;
      }
    }
    const dep = targetAcct?.initialDepositBase ?? 0;
    const sliceBase = (pct / 100) * dep;
    store.addHolding({
      accountId,
      symbol: sym,
      assetClass,
      holdingCurrency: base,
      units: sliceBase,
      averageEntryPrice: 1,
      currentPriceLocal: 1,
      currentPriceBase: 1,
      isAllocation: true,
      allocationPct: pct,
      refPrice: ref,
      ...(refFxRate ? { refFxRate } : {}),
    });
    if (targetAcct && Number.isFinite(targetAcct.brokerValueBase) && (targetAcct.brokerValueBase ?? 0) > 0) {
      store.updateAccount(targetAcct.id, { brokerValueBase: undefined });
    }
    setSymbol('');
    setRoboSleevePct('');
    toast(`Added ${sym} (${pct}%) sleeve to ${targetAcct!.platformName}`);
  };

  // ---- Modals state ----
  const [mSymbol, setMSymbol] = useState('');
  const [mClass, setMClass] = useState<InvestmentHolding['assetClass']>('equity-us');
  const [mCur, setMCur] = useState(base);
  const [mUnits, setMUnits] = useState('');
  const [mEntry, setMEntry] = useState('');
  const [mAmount, setMAmount] = useState('');
  const [mValue, setMValue] = useState('');
  const [mIsRobo, setMIsRobo] = useState(false);
  const [mIsAlloc, setMIsAlloc] = useState(false);
  const [mAllocPct, setMAllocPct] = useState('');
  const mPar = isParClass(mClass);

  const openEdit = (h: InvestmentHolding) => {
    setMSymbol(h.symbol);
    setMClass(h.assetClass);
    setMCur(h.holdingCurrency);
    const acct = vault.accounts.find((a) => a.id === h.accountId);
    const isAlloc = Boolean(h.isAllocation);
    const robo = !isAlloc && acct?.accountType === 'robo' && !isParClass(h.assetClass);
    setMIsAlloc(isAlloc);
    setMIsRobo(robo);
    if (isAlloc) {
      setMAllocPct(String(h.allocationPct ?? 0));
    } else if (robo) {
      const v = (Number.isFinite(h.currentPriceLocal) ? h.currentPriceLocal : h.averageEntryPrice) * (Number.isFinite(h.units) ? h.units : 1);
      setMValue(String(Math.round(v * 100) / 100));
    } else if (isParClass(h.assetClass)) {
      setMAmount(String(h.units));
    } else {
      setMUnits(String(h.units));
      setMEntry(String(h.averageEntryPrice));
    }
    setEditHolding(h);
  };
  const closeEdit = () => setEditHolding(null);

  const [depOpen, setDepOpen] = useState(false);
  const [depFocusId, setDepFocusId] = useState<string | null>(null);
  const [depDrafts, setDepDrafts] = useState<Record<string, string>>({});
  const [depAddDrafts, setDepAddDrafts] = useState<Record<string, string>>({});
  const [depSyncHoldings, setDepSyncHoldings] = useState<Record<string, boolean>>({});
  const openDeposit = (focusAccountId?: string) => {
    const seeds: Record<string, string> = {};
    const addSeeds: Record<string, string> = {};
    const syncSeeds: Record<string, boolean> = {};
    for (const a of vault.accounts) {
      const line = live.portfolio?.byAccount.find((l) => l.account.id === a.id);
      const curDep =
        typeof a.initialDepositBase === 'number' && Number.isFinite(a.initialDepositBase) && a.initialDepositBase > 0
          ? Math.round(a.initialDepositBase * 100) / 100
          : (line && line.costBase > 0 ? Math.round(line.costBase * 100) / 100 : null);
      seeds[a.id] = curDep != null ? String(curDep) : '';
      addSeeds[a.id] = '';
      syncSeeds[a.id] = (line?.lines.length ?? 0) > 0;
    }
    setDepDrafts(seeds);
    setDepAddDrafts(addSeeds);
    setDepSyncHoldings(syncSeeds);
    setDepFocusId(focusAccountId ?? null);
    setDepOpen(true);
  };

  const saveDeposits = () => {
    const rateFn = (c: string) => (live.fx ? fxService.toBase(1, c, live.fx) : c === base ? 1 : 0);
    const now = Date.now();
    let updatedAccounts = 0;
    let updatedHoldings = 0;

    for (const a of vault.accounts) {
      const raw = (depDrafts[a.id] ?? '').trim();
      const parsed = parseFloat(raw);
      const line = live.portfolio?.byAccount.find((l) => l.account.id === a.id);
      const oldDep =
        typeof a.initialDepositBase === 'number' && Number.isFinite(a.initialDepositBase) && a.initialDepositBase > 0
          ? a.initialDepositBase
          : (line?.costBase ?? 0);

      if (raw === '') {
        if (a.initialDepositBase != null) {
          store.updateAccount(a.id, { initialDepositBase: undefined });
          updatedAccounts++;
        }
        continue;
      }
      if (!Number.isFinite(parsed) || parsed <= 0) continue;

      const changed = Math.abs(parsed - oldDep) >= 0.005;
      if (!changed && a.initialDepositBase === parsed) continue;

      const patch: Partial<InvestmentAccount> = { initialDepositBase: parsed };
      const shouldSync = depSyncHoldings[a.id] !== false;
      if (shouldSync && line && Math.abs(parsed - oldDep) >= 0.005) {
        const effBroker = predictedBrokerValueBase(a, now, rateFn); // Task 018: drift-projected
        const plan = planDepositHoldingSync({
          account: a,
          lines: line.lines,
          oldDepositBase: oldDep,
          newDepositBase: parsed,
          baseCurrency: base,
          rates: rateFn,
          effectiveAccountValueBase: effBroker,
        });
        if (plan) {
          for (const hp of plan.holdingPatches) {
            store.updateHolding(hp.id, {
              ...(hp.units !== undefined ? { units: hp.units } : {}),
              ...(hp.averageEntryPrice !== undefined ? { averageEntryPrice: hp.averageEntryPrice } : {}),
              ...(hp.refPrice !== undefined ? { refPrice: hp.refPrice } : {}),
              ...(hp.refFxRate !== undefined ? { refFxRate: hp.refFxRate } : {}),
            });
            updatedHoldings++;
          }
          if (plan.nextBrokerValueBase !== undefined) {
            patch.brokerValueBase = plan.nextBrokerValueBase;
            patch.brokerValueAt = now;
          }
        }
      }
      store.updateAccount(a.id, patch);
      updatedAccounts++;
    }

    setDepOpen(false);
    if (updatedHoldings > 0) {
      toast(`Saved · updated ${updatedAccounts} account${updatedAccounts === 1 ? '' : 's'} & ${updatedHoldings} holding${updatedHoldings === 1 ? '' : 's'}.`, 'ok');
    } else if (updatedAccounts > 0) {
      toast(`Saved amount put in for ${updatedAccounts} account${updatedAccounts === 1 ? '' : 's'}.`, 'ok');
    }
  };

  const [costOpen, setCostOpen] = useState(false);
  const [costDrafts, setCostDrafts] = useState<Record<string, string>>({});
  const [brokerValueDrafts, setBrokerValueDrafts] = useState<Record<string, string>>({});
  const [pnlDrafts, setPnlDrafts] = useState<Record<string, string>>({});
  const [yieldDrafts, setYieldDrafts] = useState<Record<string, string>>({});
  const [brokerCurDrafts, setBrokerCurDrafts] = useState<Record<string, string>>({});
  const [aiScanning, setAiScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState<string | null>(null);
  const openCostBasis = () => {
    const seeds: Record<string, string> = {};
    const brokerSeeds: Record<string, string> = {};
    const pnlSeeds: Record<string, string> = {};
    const ySeeds: Record<string, string> = {};
    const cSeeds: Record<string, string> = {};
    const rateFn = (c: string) => (live.fx ? fxService.toBase(1, c, live.fx) : c === base ? 1 : 0);
    for (const a of vault.accounts) {
      const contribs = (vault.contributions ?? []).reduce((s, c) => c.accountId === a.id ? s + (Number.isFinite(c.amountBase) ? c.amountBase : 0) : s, 0);
      const preferred =
        (Number.isFinite(a.initialDepositBase) && (a.initialDepositBase ?? 0) > 0 ? a.initialDepositBase! : null)
        ?? (contribs > 0 ? contribs : null)
        ?? null;
      const line = live.portfolio?.byAccount.find((l) => l.account.id === a.id);
      const depVal = preferred != null
        ? Math.round(preferred * 100) / 100
        : (line && line.costBase > 0 ? Math.round(line.costBase * 100) / 100 : null);
      seeds[a.id] = depVal != null ? String(depVal) : '';
      const effBroker = predictedBrokerValueBase(a, Date.now(), rateFn); // Task 018: drift-projected
      brokerSeeds[a.id] = effBroker != null ? String(Math.round(effBroker * 100) / 100) : '';
      const curVal = effBroker ?? (line?.valueBase ?? 0);
      pnlSeeds[a.id] = depVal != null && curVal > 0
        ? String(Math.round((curVal - depVal) * 100) / 100)
        : '';
      ySeeds[a.id] = typeof a.annualYieldPct === 'number' && a.annualYieldPct > 0 ? String(a.annualYieldPct) : '';
      cSeeds[a.id] = a.brokerCurrency || (a.platformName.toLowerCase().includes('usd') ? 'USD' : base);
    }
    setCostDrafts(seeds);
    setBrokerValueDrafts(brokerSeeds);
    setPnlDrafts(pnlSeeds);
    setYieldDrafts(ySeeds);
    setBrokerCurDrafts(cSeeds);
    setScanMsg(null);
    setCostOpen(true);
  };

  const scanBrokerImageFile = async (file: File) => {
    const cfg = store.llmConfig;
    if (!cfg) {
      toast('Configure an AI provider in Settings -> AI Model Control first.', 'err');
      return;
    }
    setAiScanning(true);
    setScanMsg('AI reading portfolio balances & yields from screenshot…');
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result ?? ''));
        fr.onerror = () => reject(new Error('Could not read image'));
        fr.readAsDataURL(file);
      });
      const rows = await parseBrokerScreenshot(cfg, dataUrl, vault.accounts, base);
      const matched = rows.filter((r) => r.matchedAccountId);
      if (matched.length === 0) {
        setScanMsg('No matching portfolio cards recognized — check account names or enter manually.');
        return;
      }
      setBrokerValueDrafts((prev) => {
        const next = { ...prev };
        for (const r of matched) next[r.matchedAccountId!] = String(r.currentValueBase);
        return next;
      });
      setPnlDrafts((prev) => {
        const next = { ...prev };
        for (const r of matched) if (r.pnlBase != null) next[r.matchedAccountId!] = String(r.pnlBase);
        return next;
      });
      setCostDrafts((prev) => {
        const next = { ...prev };
        for (const r of matched) {
          if (r.pnlBase != null) {
            const dep = Math.round((r.currentValueBase - r.pnlBase) * 100) / 100;
            if (dep > 0) next[r.matchedAccountId!] = String(dep);
          }
        }
        return next;
      });
      setYieldDrafts((prev) => {
        const next = { ...prev };
        for (const r of matched) if (r.annualYieldPct != null) next[r.matchedAccountId!] = String(r.annualYieldPct);
        return next;
      });
      setBrokerCurDrafts((prev) => {
        const next = { ...prev };
        for (const r of matched) if (r.currency) next[r.matchedAccountId!] = r.currency;
        return next;
      });
      setScanMsg(`AI synced ${matched.length} account${matched.length === 1 ? '' : 's'} — review & click Save to enable daily auto-tracking.`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setScanMsg(`AI scan failed: ${msg}`);
    } finally {
      setAiScanning(false);
    }
  };

  const saveCostBasis = async () => {
    let touched = 0;
    let brokerSet = 0;
    let calibrated = 0;
    const now = Date.now();
    const rates = live.fx ?? (await fxService.latest(base).catch(() => null));
    for (const a of vault.accounts) {
      const raw = (costDrafts[a.id] ?? '').trim();
      const totalInvested = parseFloat(raw);
      const braw = (brokerValueDrafts[a.id] ?? '').trim();
      const brokerVal = parseFloat(braw);
      const yraw = (yieldDrafts[a.id] ?? '').trim();
      const yieldVal = parseFloat(yraw);
      const curCode = (brokerCurDrafts[a.id] ?? base).trim().toUpperCase() || base;
      const patch: Partial<InvestmentAccount> = {};
      const depositValid = raw !== '' && Number.isFinite(totalInvested) && totalInvested > 0;
      const acctAllocSleeves = a.accountType === 'robo'
        ? vault.holdings.filter((h) => h.accountId === a.id && h.isAllocation)
        : [];
      const line = live.portfolio?.byAccount.find((l) => l.account.id === a.id);
      let didCalibrate = false;

      if (braw !== '' && Number.isFinite(brokerVal) && brokerVal > 0 && acctAllocSleeves.length > 0) {
        const depositForCalib = depositValid ? totalInvested : (a.initialDepositBase ?? 0);
        if (depositForCalib > 0) {
          const needBatch = acctAllocSleeves.some((s) => !isParClass(s.assetClass) && !(live.quotes[s.symbol]?.price > 0));
          const freshQuotes = needBatch ? await marketDataService.batch(acctAllocSleeves).catch(() => ({} as typeof live.quotes)) : {};
          const mergedQuotes = { ...live.quotes, ...freshQuotes };
          // Task 018: unseeded sleeves (offline creation, refPrice <= 1) get
          // the class-ticker price NOW, so calibration sees them as market —
          // not par — and k doesn't inflate by their slice.
          const healedRefs = await healUnseededSleeves(acctAllocSleeves, rates, base);
          const patches = calibrateRoboSleeves(
            acctAllocSleeves.map((s) => {
              const q = mergedQuotes[s.symbol];
              const healed = healedRefs.get(s.id);
              const qCur = isParClass(s.assetClass) ? s.holdingCurrency : (q?.currency ?? s.holdingCurrency);
              const curFx = qCur === base ? 1 : (rates ? fxService.toBase(1, qCur, rates) : 0);
              const live = Number.isFinite(q?.price) && (q?.price ?? 0) > 0 ? q!.price : (healed?.price ?? 0);
              const liveCur = Number.isFinite(q?.price) && (q?.price ?? 0) > 0 ? qCur : (healed?.currency ?? qCur);
              const liveFx = Number.isFinite(q?.price) && (q?.price ?? 0) > 0
                ? (Number.isFinite(curFx) ? curFx : 0)
                : (healed?.fxRate ?? 0);
              return {
                id: s.id,
                assetClass: s.assetClass,
                allocationPct: s.allocationPct ?? 0,
                livePrice: live,
                refPrice: Number.isFinite(s.refPrice) && (s.refPrice ?? 0) > 1 ? s.refPrice! : 0,
                quoteCurrency: liveCur,
                curFxRate: liveFx,
              };
            }),
            depositForCalib,
            brokerVal,
            base,
          );
          if (patches) {
            for (const p of patches) {
              store.updateHolding(p.id, { refPrice: p.refPrice, refFxRate: p.refFxRate });
            }
            if (a.brokerValueBase != null) patch.brokerValueBase = undefined;
            if (a.navFactor != null) patch.navFactor = undefined;
            didCalibrate = true;
            calibrated++;
            // Auto-track memory: remember what the broker shows vs. what the
            // tracker predicted at this moment. Each extra sync sharpens the
            // drift estimate; the FIRST sync alone still matches 1:1 exactly.
            patch.calibHistory = recordAutoTrackSample(a.calibHistory, {
              at: now,
              brokerValueBase: brokerVal,
              predictedValueBase: line?.valueBase ?? 0,
              depositBase: depositForCalib,
            });
            const sanity = calibrationSanity(brokerVal, line?.valueBase ?? 0);
            if (sanity.verdict === 'review') {
              toast(`Heads-up: "${a.platformName}" value is ${sanity.deviationPct.toFixed(0)}% off the tracked value — double-check the amount.`, 'warn');
            }
          }
        }
      }

      if (!didCalibrate && a.accountType === 'robo' && braw !== '' && Number.isFinite(brokerVal) && brokerVal > 0 && line) {
        const factor = calibrateAccountNavFactor(line.lines, a.navFactor, brokerVal);
        if (factor != null) {
          patch.navFactor = factor;
          if (a.brokerValueBase != null) patch.brokerValueBase = undefined;
          didCalibrate = true;
          calibrated++;
          // Same auto-track memory for unit-based (navFactor) robo accounts.
          patch.calibHistory = recordAutoTrackSample(a.calibHistory, {
            at: now,
            brokerValueBase: brokerVal,
            predictedValueBase: line.valueBase,
            depositBase: depositValid ? totalInvested : (a.initialDepositBase ?? 0),
          });
        }
      }

      if (!didCalibrate) {
        if (braw !== '' && Number.isFinite(brokerVal) && brokerVal > 0) {
          patch.brokerValueBase = brokerVal;
          patch.brokerValueAt = now;
          // Task 018: drift memory for EVERY synced account — not just calibratable ones.
          patch.calibHistory = recordAutoTrackSample(a.calibHistory, {
            at: now,
            brokerValueBase: brokerVal,
            predictedValueBase: line?.valueBase ?? 0,
            depositBase: depositValid ? totalInvested : (a.initialDepositBase ?? 0),
          });
          patch.annualYieldPct = Number.isFinite(yieldVal) && yieldVal > 0 ? yieldVal : undefined;
          if (curCode !== base) {
            const fxNow = rates ? fxService.toBase(1, curCode, rates) : 0;
            patch.brokerCurrency = curCode;
            patch.brokerRefFxRate = Number.isFinite(fxNow) && fxNow > 0 ? fxNow : undefined;
          } else {
            if (a.brokerCurrency != null) patch.brokerCurrency = undefined;
          }
          brokerSet++;
        } else if (a.brokerValueBase != null) {
          patch.brokerValueBase = undefined;
        }
      }

      if (depositValid) {
        const acctValue = braw !== '' && Number.isFinite(brokerVal) && brokerVal > 0
          ? brokerVal
          : (line?.valueBase ?? 0);
        if (acctValue > 0 && totalInvested > acctValue * 1.05) {
          toast(`Heads-up: "${a.platformName}" total invested exceeds its value by ${(totalInvested / acctValue).toFixed(1)}×.`, 'warn');
        }
        patch.initialDepositBase = totalInvested;
        const distributable = (line?.lines ?? []).filter(
          (l) => !l.holding.isAllocation && !isParClass(l.holding.assetClass) && l.valueBase > 0 && Number.isFinite(l.holding.units) && l.holding.units > 0,
        );
        const totalDistValue = distributable.reduce((s, l) => s + l.valueBase, 0);
        if (totalDistValue > 0) {
          for (const l of distributable) {
            const shareBase = (l.valueBase / totalDistValue) * totalInvested;
            const h = l.holding;
            const toCur = h.holdingCurrency === base ? 1 : (live.fx ? fxService.toBase(1, h.holdingCurrency, live.fx) : NaN);
            const shareLocal = Number.isFinite(toCur) && toCur > 0 ? shareBase / toCur : 0;
            const entryPerUnit = h.units > 0 ? shareLocal / h.units : 0;
            if (Number.isFinite(entryPerUnit) && entryPerUnit > 0) {
              store.updateHolding(h.id, { averageEntryPrice: Math.round(entryPerUnit * 100) / 100 });
              touched++;
            }
          }
        }
      }
      if (Object.keys(patch).length > 0) store.updateAccount(a.id, patch);
    }
    setCostOpen(false);
    const bits: string[] = [];
    if (calibrated > 0) bits.push(`calibrated ${calibrated} StashAway portfolio${calibrated === 1 ? '' : 's'} (auto-tracks live)`);
    if (brokerSet > 0) bits.push(`${brokerSet} broker account${brokerSet === 1 ? '' : 's'} synced`);
    if (touched > 0) bits.push(`${touched} holding${touched === 1 ? '' : 's'}`);
    toast(bits.length > 0 ? `Saved · ${bits.join(', ')}` : 'Cost basis saved');
  };

  useEffect(() => {
    if (!depOpen || !depFocusId) return;
    const el = document.querySelector(`[data-dep-focus="1"] .dep-input`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      (el as HTMLElement).focus();
    }
  }, [depOpen, depFocusId]);

  const saveHoldingEdit = async () => {
    const h = editHolding;
    if (!h) return;
    const par = isParClass(mClass);
    if (mIsAlloc) {
      const pct = parseFloat(mAllocPct);
      if (!Number.isFinite(pct) || pct <= 0) { toast('Allocation % must be positive.', 'err'); return; }
      const newSym = mSymbol.trim().toUpperCase() || classReferenceSymbol(mClass);
      const patch: Partial<Omit<InvestmentHolding, 'id'>> = {
        symbol: newSym,
        assetClass: mClass,
        allocationPct: pct,
      };
      if (newSym !== h.symbol || mClass !== h.assetClass) {
        if (par) {
          patch.refPrice = 1;
          patch.refFxRate = undefined;
        } else {
          const rates = live.fx ?? (await fxService.latest(base).catch(() => null));
          const q = await fetchSleeveQuote(mClass, mSymbol.trim());
          if (q.price > 0) {
            patch.refPrice = q.price;
            const curFx = q.currency === base ? 1 : (rates ? fxService.toBase(1, q.currency, rates) : 0);
            patch.refFxRate = q.currency !== base && Number.isFinite(curFx) && curFx > 0 ? curFx : undefined;
          }
        }
      }
      store.updateHolding(h.id, patch);
      const editAcct = vault.accounts.find((a) => a.id === h.accountId);
      if (editAcct && Number.isFinite(editAcct.brokerValueBase) && (editAcct.brokerValueBase ?? 0) > 0) {
        store.updateAccount(editAcct.id, { brokerValueBase: undefined });
      }
      closeEdit();
      toast(`Updated ${newSym} (${pct}%)`);
      return;
    }
    if (mIsRobo) {
      const v = parseFloat(mValue);
      if (!isFinite(v) || v <= 0) { toast('Enter how much it is worth.', 'err'); return; }
      let priceBase = v;
      try {
        const rates = await fxService.latest(base);
        if (mCur !== base) { const r = fxService.toBase(1, mCur, rates); priceBase = Number.isFinite(r) ? v * r : v; }
      } catch { /* offline */ }
      store.updateHolding(h.id, {
        accountId: h.accountId,
        symbol: mSymbol.trim().toUpperCase() || h.symbol,
        assetClass: mClass,
        holdingCurrency: mCur,
        units: 1,
        averageEntryPrice: v,
        currentPriceLocal: v,
        currentPriceBase: priceBase,
      });
      const editAcct = vault.accounts.find((a) => a.id === h.accountId);
      if (editAcct && Number.isFinite(editAcct.brokerValueBase) && (editAcct.brokerValueBase ?? 0) > 0) {
        store.updateAccount(editAcct.id, { brokerValueBase: undefined });
      }
      closeEdit();
      toast(`Updated ${mSymbol.trim().toUpperCase() || h.symbol}`);
      return;
    }
    const am = parseFloat(mAmount);
    const u = parseFloat(mUnits);
    const e = parseFloat(mEntry);
    if (par && (!isFinite(am) || am <= 0)) { toast('Amount must be positive.', 'err'); return; }
    if (!par && (!mSymbol.trim() || !isFinite(u) || u <= 0)) { toast('Symbol and units required.', 'err'); return; }
    const finalUnits = par ? am : u;
    const finalEntry = par ? 1 : e;
    const finalSymbol = (par ? parSymbolFor(mClass) : mSymbol.trim()).toUpperCase();
    let local = par ? 1 : e || 0;
    let priceBase = local;
    try {
      const rates = await fxService.latest(base);
      if (mCur !== base) {
        const r = fxService.toBase(1, mCur, rates);
        priceBase = Number.isFinite(r) ? local * r : 0;
      }
    } catch { /* offline */ }
    store.updateHolding(h.id, {
      accountId: h.accountId,
      symbol: finalSymbol,
      assetClass: mClass,
      holdingCurrency: mCur,
      units: finalUnits,
      averageEntryPrice: finalEntry,
      currentPriceLocal: local || undefined,
      currentPriceBase: priceBase || undefined,
    });
    const editAcct = vault.accounts.find((a) => a.id === h.accountId);
    if (editAcct && Number.isFinite(editAcct.brokerValueBase) && (editAcct.brokerValueBase ?? 0) > 0) {
      store.updateAccount(editAcct.id, { brokerValueBase: undefined });
    }
    closeEdit();
    toast(`Updated ${finalSymbol}`);
  };

  const removeAccount = (id: string) => {
    const acc = vault.accounts.find((a) => a.id === id);
    const count = vault.holdings.filter((h) => h.accountId === id).length;
    store.deleteAccount(id);
    if (accountId === id) setAccountId('');
    toast(`Deleted "${acc?.platformName ?? 'account'}"` + (count > 0 ? ` and ${count} holding${count === 1 ? '' : 's'}` : ''));
  };

  const grouped = useMemo(() => {
    const byPlat = new Map<string, InvestmentHolding[]>();
    for (const h of vault.holdings) {
      const acc = vault.accounts.find((a) => a.id === h.accountId);
      const key = acc?.platformName ?? 'Unassigned';
      byPlat.set(key, [...(byPlat.get(key) ?? []), h]);
    }
    return byPlat;
  }, [vault.holdings, vault.accounts]);

  const manageRef = useRef<HTMLDivElement>(null);
  const jumpToAdd = () => {
    setManageTab('add');
    manageRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const usdToBase = live.fx ? fxService.toBase(1, 'USD', live.fx) : null;
  const baseToIdr = live.fx ? convertFromBase(1, 'IDR') : null;

  return (
    <>
      {/* ==================== PAGE HEADER & CONTROLS ==================== */}
      <div className="page-head">
        <div>
          <div className="page-badge">
            <span className="dot" />
            <span>{vault.prefs.displayName ? `${vault.prefs.displayName}'s Portfolio` : 'Personal Portfolio'}</span>
            <span>•</span>
            <span>{vault.holdings.length} holdings · {vault.accounts.length} accounts</span>
            {deployEnabled && rebalancerPlan && (
              <span className="chip sm ok" style={{ marginLeft: 4 }}>+{formatMoney(newCapitalBase, base)} Active</span>
            )}
          </div>
          <h1 className="page-title">Portfolio Allocation &amp; Rebalancer</h1>
          <p className="page-sub">
            Unified view of your investments, emergency buffer, P&amp;L, and capital deployment.
          </p>
        </div>

        <div className="page-controls">
          <div className="seg" role="group" aria-label="Display currency">
            {displayCurrencies.map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={displayCur === c}
                onClick={() => setDisplayCur(c)}
              >
                {c} ({currencyInfo(c).symbol})
              </button>
            ))}
          </div>
          <div className="seg" role="group" aria-label="Chart mode">
            <button type="button" aria-pressed={chartMode === 'donut'} onClick={() => setChartMode('donut')}>Donut</button>
            <button type="button" aria-pressed={chartMode === 'pie'} onClick={() => setChartMode('pie')}>Pie</button>
          </div>
          <button className="btn ghost sm" onClick={live.refresh} disabled={live.loading}>
            <IRefresh size={15} /> {live.loading ? 'Refreshing…' : 'Refresh'}
          </button>
          <button className="btn sm" onClick={jumpToAdd}>
            <IPlus size={15} /> Add Account / Holding
          </button>
        </div>
      </div>

      {/* ==================== FX RATES INLINE BAR ==================== */}
      <div className="fx-bar">
        <div className="fx-bar-title">
          <span className="fx-bar-dot" />
          <span>{live.fxSource === 'offline' ? 'FX Snapshot (Offline Fallback):' : 'Live FX Rates:'}</span>
        </div>
        <div className="fx-bar-pills">
          {usdToBase != null && Number.isFinite(usdToBase) && base !== 'USD' && (
            <span className="fx-chip">1 USD = <strong>{usdToBase.toFixed(4)}</strong> {base}</span>
          )}
          {baseToIdr != null && Number.isFinite(baseToIdr) && base !== 'IDR' && (
            <span className="fx-chip">1 {base} = <strong className="pos">{baseToIdr.toFixed(2)}</strong> IDR</span>
          )}
          <span className="fx-chip">Live quotes: <strong>{live.portfolio?.liveQuoteCount ?? 0}</strong></span>
          {vault.accounts.length > 0 && (
            <button type="button" className="btn ghost sm" onClick={() => openCostBasis()}>
              Match Broker Value
            </button>
          )}
        </div>
      </div>

      {/* ==================== OVERRIDE / SLEEVE RECONCILIATION BANNER ==================== */}
      {(brokerLockedAccounts.length > 0 || subViewAccounts.length > 0) && (
        <div
          className="card"
          role="region"
          aria-label="Valuation overrides active"
          style={{
            marginBottom: 16,
            padding: '12px 16px',
            borderColor: 'color-mix(in srgb, var(--warn) 45%, var(--line))',
            background: 'color-mix(in srgb, var(--warn) 8%, var(--card))',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ flex: '1 1 300px', minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
              Static valuation overrides are active
            </div>
            <div className="small muted" style={{ marginTop: 3, lineHeight: 1.45 }}>
              {brokerLockedAccounts.length > 0 && (
                <span>
                  {brokerLockedAccounts.length} {brokerLockedAccounts.length === 1 ? 'account is' : 'accounts are'} locked to manual Broker Values ({brokerLockedAccounts.map((a) => a.platformName).join(', ')}).{' '}
                </span>
              )}
              {subViewAccounts.length > 0 && (
                <span>
                  {subViewAccounts.length} {subViewAccounts.length === 1 ? 'account is' : 'accounts are'} marked as a duplicate sleeve and excluded from totals ({subViewAccounts.map((a) => a.platformName).join(', ')}).{' '}
                </span>
              )}
              {live.portfolio && (
                <span>
                  Live un-locked sum across all accounts: <strong>{fmtDisplay(live.portfolio.totalValueBase)}</strong>.
                </span>
              )}
            </div>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {brokerLockedAccounts.length > 0 && (
              <button type="button" className="btn sm" onClick={clearAllBrokerLocks}>
                Use Live Market Values
              </button>
            )}
            {subViewAccounts.length > 0 && (
              <button type="button" className="btn ghost sm" onClick={includeAllSubViews}>
                Include All in Totals
              </button>
            )}
          </div>
        </div>
      )}

      {/* ==================== 4 TOP KPI CARDS ==================== */}
      <section className="kpi-grid-4" aria-label="Portfolio KPI Summary">
        <div className="kpi-card">
          <div className="kpi-card-top">
            <p className="kpi-card-lbl">Total Portfolio Value</p>
            <span className="kpi-tag">{deployEnabled && rebalancerPlan ? 'Projected' : 'Current'}</span>
          </div>
          <p className="kpi-card-val">{fmtDisplay(totalCurrentBase)}</p>
          <p className="kpi-card-sub">{otherCurrenciesLine(totalCurrentBase)}</p>
        </div>

        <div className="kpi-card">
          <div className="kpi-card-top">
            <p className="kpi-card-lbl">Total Net Deposits</p>
          </div>
          <p className="kpi-card-val">{fmtDisplay(totalDepositBase)}</p>
          <p className="kpi-card-sub">{otherCurrenciesLine(totalDepositBase)}</p>
        </div>

        <div className="kpi-card">
          <div className="kpi-card-top">
            <p className="kpi-card-lbl">Total Net Profit / Loss</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <p
              className="kpi-card-val"
              style={{
                marginTop: 0,
                color: totalPnlBase == null ? 'var(--muted)' : totalPnlBase >= 0 ? 'var(--good)' : 'var(--bad)',
              }}
            >
              {totalPnlBase != null
                ? `${totalPnlBase >= 0 ? '+' : '−'}${fmtDisplay(Math.abs(totalPnlBase))}`
                : '—'}
            </p>
            {totalPnlPct != null && (
              <span className={`kpi-pct-pill ${totalPnlPct >= 0 ? 'up' : 'down'}`}>
                {totalPnlPct >= 0 ? '+' : '−'}{Math.abs(totalPnlPct).toFixed(2)}%
              </span>
            )}
          </div>
          <p className="kpi-card-sub">
            {totalPnlBase != null ? otherCurrenciesLine(totalPnlBase) : 'Add holdings & deposits to track P&L'}
          </p>
        </div>

        <div className="kpi-card">
          <div className="kpi-card-top">
            <p className="kpi-card-lbl">Investments vs. Emergency</p>
          </div>
          <p className="kpi-card-val" style={{ color: 'var(--good)' }}>
            {splitDenom > 0 ? `${investSharePct.toFixed(1)}% / ${emergencySharePct.toFixed(1)}%` : '0% / 0%'}
          </p>
          <p className="kpi-card-sub">
            Emergency Buffer: {fmtDisplay(emergencyRatioBase)}
          </p>
        </div>
      </section>

      {/* ==================== CAPITAL DEPLOYMENT REBALANCER ==================== */}
      {investRows.length > 0 && (() => {
        const hasEq = actualClassMix.pct('equity') > 0;
        const hasGold = (actualClassMix.byCls['gold'] ?? 0) > 0;
        const hasCrypto = (actualClassMix.byCls['crypto'] ?? 0) > 0;
        const hasBond = (actualClassMix.byCls['bond'] ?? 0) > 0;
        const suggest80155 = activeStrategyKey === '60-40' && hasEq && hasGold && hasCrypto && !hasBond;
        const activeStratLabel = activeStrategyKey === 'custom'
          ? 'My Own Targets'
          : (activeStrategyMeta?.name ?? 'Target Strategy');

        return (
          <section className="rebalancer-card" aria-label="New Investment Rebalancer">
            <div className="rebalancer-bar" />
            <div className="rebalancer-head">
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <h2 style={{ margin: 0, fontSize: 18, fontWeight: 800 }}>New Investment Rebalancer</h2>
                  <span className="kpi-tag">{deployEnabled && rebalancerPlan ? 'Simulation Active' : 'Preview Only'}</span>
                </div>
                <p className="small muted" style={{ margin: '4px 0 0' }}>
                  Allocates fresh capital toward <strong>{activeStratLabel}</strong> across your investment assets &amp; accounts.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={deployEnabled && !!rebalancerPlan}
                className="switch-pill"
                disabled={!rebalancerPlan}
                onClick={() => setDeployEnabled((v) => !v)}
              >
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 700 }}>Simulate Deploying Capital</div>
                  <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                    {deployEnabled && rebalancerPlan
                      ? `ON — Previewing +${fmtDisplay(rebalancerPlan.totalAddBase)}`
                      : 'OFF — Showing current snapshot'}
                  </div>
                </div>
                <span className="switch-track"><span className="switch-thumb" /></span>
              </button>
            </div>

            {suggest80155 && (
              <div
                className="subpanel"
                style={{
                  marginBottom: 14,
                  padding: '10px 14px',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  borderColor: 'color-mix(in srgb, var(--accent) 45%, var(--line))',
                  background: 'var(--accent-soft)',
                }}
              >
                <span className="small">
                  Detected Equities + Gold + Crypto in your portfolio, while Target Strategy is still <strong>60/40</strong>.
                </span>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    store.setPrefs({ coachStrategy: '80-15-5' });
                    toast('Aligned Rebalancer & Target Strategy to 80/15/5 (Equities · Gold · Crypto).', 'ok');
                  }}
                >
                  Align to 80/15/5
                </button>
              </div>
            )}

            <div className="rebalancer-body">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div className="subpanel">
                  <label className="small muted" style={{ fontWeight: 700, display: 'block', marginBottom: 6 }}>
                    NEW CAPITAL ({base})
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={100}
                    value={newCapitalStr}
                    onChange={(e) => setNewCapitalStr(e.target.value)}
                    aria-label="New capital to deploy"
                  />
                </div>

                <div>
                  <div className="row small" style={{ marginBottom: 8 }}>
                    <span className="muted" style={{ fontWeight: 700 }}>TARGET STRATEGY</span>
                    <strong style={{ color: 'var(--accent)' }}>{activeStratLabel}</strong>
                  </div>
                  <div className="preset-chips">
                    {[
                      { label: '80/15/5 (Eq · Gold · BTC)', k: '80-15-5' },
                      { label: 'Crypto Tilt (85/10/5)', k: 'crypto-tilt' },
                      { label: 'All-Equity (90/10)', k: 'all-equity' },
                      { label: '60/40 Balanced', k: '60-40' },
                      { label: 'My Own Targets', k: 'custom' },
                    ].map((p) => (
                      <button
                        key={p.k}
                        type="button"
                        className={`preset-btn${activeStrategyKey === p.k ? ' on' : ''}`}
                        onClick={() => store.setPrefs({ coachStrategy: p.k })}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>

                {rebalancerPlan && rebalancerPlan.buckets.length > 0 && (
                  <div className="subpanel" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <span className="small muted" style={{ fontWeight: 700 }}>ALLOCATION PLAN BY TARGET CLASS</span>
                    {rebalancerPlan.buckets.map((b, i) => {
                      const col = BUCKET_PALETTE[i % BUCKET_PALETTE.length];
                      const syms = b.holdings.map((h) => h.symbol).filter((v, idx, arr) => arr.indexOf(v) === idx);
                      return (
                        <div key={b.key} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                          <div className="row" style={{ gap: 8 }}>
                            <span style={{ fontSize: 12.5, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <span className="legend-dot" style={{ background: col }} />
                              {CLASS_LABEL[b.key] ?? b.key}
                              {syms.length > 0 && (
                                <span className="muted" style={{ fontWeight: 500 }}>({syms.join(', ')})</span>
                              )}
                            </span>
                            <span className="font-display" style={{ fontSize: 13.5, fontWeight: 800, color: b.addBase > 0 ? col : 'var(--muted)' }}>
                              {b.addBase > 0 ? `+${fmtDisplay(b.addBase)}` : fmtDisplay(0)}
                            </span>
                          </div>
                          <div className="small muted" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5 }}>
                            <span>
                              Target {b.targetPct.toFixed(0)}% · Now {b.currentPct.toFixed(1)}%
                              {newCapitalBase > 0 ? ` → Post ${b.postPct.toFixed(1)}%` : ''}
                            </span>
                            <span>
                              {b.holdings.length === 0 ? 'No holding mapped' : `New ${fmtDisplay(b.postBase)}`}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {rebalancerPlan ? (
                <div className="grid-2" style={{ alignContent: 'start' }}>
                  {rebalancerPlan.byAccount.map((acc, idx) => {
                    const accentCol = idx === 0 ? 'var(--accent)' : idx === 1 ? 'var(--warn)' : 'var(--good)';
                    const softBg = idx === 0 ? 'var(--accent-soft)' : idx === 1 ? 'var(--warn-soft)' : 'var(--surface-2)';
                    const activeItems = acc.items.filter((it) => it.addBase > 0.005 || acc.items.length > 0);
                    return (
                      <div
                        key={acc.accountId}
                        className="subpanel"
                        style={{
                          borderColor: `color-mix(in srgb, ${accentCol} 35%, var(--line))`,
                          background: softBg,
                        }}
                      >
                        <div className="row">
                          <span style={{ fontSize: 12.5, fontWeight: 700, color: accentCol }}>
                            Add to {acc.accountName}
                          </span>
                          <span className="chip sm">
                            {newCapitalBase > 0 ? `${((acc.addBase / newCapitalBase) * 100).toFixed(1)}%` : '0%'}
                          </span>
                        </div>
                        <div className="font-display" style={{ fontSize: 24, fontWeight: 800, marginTop: 8, color: accentCol }}>
                          {fmtDisplay(acc.addBase)}
                        </div>
                        {activeItems.length > 0 && (
                          <div className="small" style={{ marginTop: 6, color: 'var(--text-2)', lineHeight: 1.4 }}>
                            {activeItems.map((it) => `${it.symbol}: ${fmtDisplay(it.addBase)}`).join(' · ')}
                          </div>
                        )}
                        <div className="small muted" style={{ marginTop: 4 }}>
                          New Value: {fmtDisplay(acc.postBase)} ({acc.postPct.toFixed(1)}%)
                        </div>
                      </div>
                    );
                  })}
                  {rebalancerPlan.buckets
                    .filter((b) => b.holdings.length === 0 && b.addBase > 0.005)
                    .map((b) => (
                      <div
                        key={`unassigned-${b.key}`}
                        className="subpanel"
                        style={{ borderColor: 'color-mix(in srgb, var(--warn) 35%, var(--line))' }}
                      >
                        <div className="row">
                          <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--warn)' }}>
                            Unassigned · {CLASS_LABEL[b.key] ?? b.key}
                          </span>
                          <span className="chip sm">
                            {newCapitalBase > 0 ? `${((b.addBase / newCapitalBase) * 100).toFixed(1)}%` : '0%'}
                          </span>
                        </div>
                        <div className="font-display" style={{ fontSize: 24, fontWeight: 800, marginTop: 8, color: 'var(--warn)' }}>
                          {fmtDisplay(b.addBase)}
                        </div>
                        <div className="small muted" style={{ marginTop: 6 }}>
                          Add or tag a {CLASS_LABEL[b.key] ?? b.key} holding in an account to assign this deposit.
                        </div>
                      </div>
                    ))}
                </div>
              ) : (
                <div className="subpanel" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 140 }}>
                  <div className="small muted" style={{ textAlign: 'center' }}>
                    {activeStrategyKey === 'custom'
                      ? 'Set your % weights in Target Strategy below (e.g. 80% Equities, 15% Gold, 5% Crypto) to compute your deposit split.'
                      : 'Select a target strategy preset on the left to calculate your deposit split.'}
                  </div>
                </div>
              )}
            </div>
          </section>
        );
      })()}

      {/* ==================== MAIN 2-COL GRID: ALLOCATION + INSPECTOR ==================== */}
      <div className="grid-12">
        <section className="card" style={{ margin: 0 }}>
          <div className="row" style={{ marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h2 style={{ margin: 0 }}>Asset Allocation</h2>
              <div className="small muted">
                {activePie === 'account' ? 'By Account Bucket' : activePie === 'class' ? 'By Asset Class' : 'By Individual Holding'}
                {excludeReserve ? ' · Portfolio Only (No Reserve)' : ' · Incl. Reserve'}
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <div className="seg" role="tablist" aria-label="Allocation view">
                <button type="button" aria-pressed={activePie === 'account'} onClick={() => { setActivePie('account'); setSelectedSlice(null); }}>By Account</button>
                <button type="button" aria-pressed={activePie === 'class'} onClick={() => { setActivePie('class'); setSelectedSlice(null); }}>By Class</button>
                <button type="button" aria-pressed={activePie === 'holding'} onClick={() => { setActivePie('holding'); setSelectedSlice(null); }}>By Holding</button>
              </div>
              <button
                type="button"
                className={`chip sm${excludeReserve ? ' on' : ''}`}
                aria-pressed={excludeReserve}
                onClick={() => { setExcludeReserve((v) => !v); setSelectedSlice(null); }}
                title="Hide emergency reserve & cash accounts to view investment portfolio allocation only"
                style={{ cursor: 'pointer', minHeight: 34 }}
              >
                {excludeReserve ? '✓ Portfolio Only' : 'Exclude Reserve'}
              </button>
            </div>
          </div>

          <AllocationPie
            slices={pieSlices}
            total={totalPieValue}
            base={base}
            mode={chartMode}
            selectedKey={selectedSlice}
            onSelect={setSelectedSlice}
            formatValue={fmtDisplay}
            title={activePie === 'account' ? 'buckets' : activePie === 'class' ? 'classes' : 'holdings'}
          />
        </section>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Selected Asset / Overall Detail Inspector */}
          <section className="card" style={{ margin: 0 }}>
            <div className="row" style={{ alignItems: 'flex-start', marginBottom: 14 }}>
              <div>
                <span className="kpi-tag">{inspector.tag}</span>
                <h2 style={{ margin: '8px 0 2px', fontSize: 20, fontWeight: 800 }}>{inspector.title}</h2>
                <div className="small muted">{inspector.subtitle}</div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div className="small muted">Value Share</div>
                <div className="font-display" style={{ fontSize: 24, fontWeight: 800 }}>
                  {inspector.sharePct.toFixed(2)}%
                </div>
              </div>
            </div>

            <dl className="detail-dl">
              <div className="detail-dl-row">
                <dt>Current Value</dt>
                <dd>{fmtDisplay(inspector.valueBase)}</dd>
              </div>
              <div className="detail-dl-row">
                <dt>Net Deposits (Cost Basis)</dt>
                <dd>{inspector.depositBase > 0 ? fmtDisplay(inspector.depositBase) : '—'}</dd>
              </div>
              <div className="detail-dl-row">
                <dt>Net Profit / Loss</dt>
                <dd style={{ color: inspector.pnlBase == null ? 'var(--muted)' : inspector.pnlBase >= 0 ? 'var(--good)' : 'var(--bad)' }}>
                  {inspector.pnlBase != null
                    ? `${inspector.pnlBase >= 0 ? '+' : '−'}${fmtDisplay(Math.abs(inspector.pnlBase))}${inspector.retPct != null ? ` (${inspector.retPct >= 0 ? '+' : '−'}${Math.abs(inspector.retPct).toFixed(2)}%)` : ''}`
                    : '—'}
                </dd>
              </div>
              <div className="detail-dl-row" style={{ paddingTop: 10, borderTop: '1px solid var(--line)', fontSize: 12 }}>
                <dt>Other Currencies</dt>
                <dd style={{ fontWeight: 600, color: 'var(--text-2)' }}>{otherCurrenciesLine(inspector.valueBase)}</dd>
              </div>
            </dl>
          </section>

          {/* Best-practice Target Strategy Card: visual mix bar, Actual vs Target drift, & validated custom editor */}
          <section className="card" style={{ margin: 0 }}>
            <div className="row" style={{ marginBottom: 10, gap: 10, flexWrap: 'wrap' }}>
              <div>
                <h2 style={{ margin: 0 }}>Target Strategy</h2>
                <div className="small muted">Benchmark for portfolio &amp; AI Coach</div>
              </div>
              <div style={{ minWidth: 190 }}>
                <ThemedSelect
                  value={vault.prefs.coachStrategy ?? '60-40'}
                  onChange={(v: string) => store.setPrefs({ coachStrategy: v })}
                  options={Object.values(FAMED_STRATEGIES).map((s) => ({ value: s.key, label: s.name }))}
                  aria-label="Portfolio strategy"
                />
              </div>
            </div>
            {(() => {
              const key = vault.prefs.coachStrategy ?? '60-40';
              const strat = FAMED_STRATEGIES[key as keyof typeof FAMED_STRATEGIES];
              if (!strat) return null;
              const custom = vault.prefs.targetAllocation ?? {};
              const rawEntries = key === 'custom'
                ? ASSET_CLASSES.map((cls) => [cls, (custom[cls] ?? 0) as number] as const).filter(([, w]) => w > 0)
                : Object.entries(strat.allocation);
              const weightSum = rawEntries.reduce((s, [, w]) => s + w, 0);
              const totalPct = Math.round(weightSum * 100);
              const PAL = ['#4f46e5', '#10b981', '#f59e0b', '#06b6d4', '#8b5cf6', '#ec4899', '#64748b'];

              return (
                <>
                  <p className="small muted" style={{ margin: '0 0 12px' }}>{strat.blurb}</p>

                  {/* Visual stacked target allocation bar */}
                  {rawEntries.length > 0 && weightSum > 0 && (
                    <div
                      style={{
                        display: 'flex',
                        height: 8,
                        borderRadius: 999,
                        overflow: 'hidden',
                        gap: 2,
                        marginBottom: 14,
                        background: 'var(--bg-2)',
                      }}
                      aria-label="Target allocation bar"
                    >
                      {rawEntries.map(([cls, w], i) => (
                        <div
                          key={cls}
                          title={`${CLASS_LABEL[cls] ?? cls}: ${Math.round((w / weightSum) * 100)}%`}
                          style={{
                            width: `${(w / weightSum) * 100}%`,
                            background: PAL[i % PAL.length],
                          }}
                        />
                      ))}
                    </div>
                  )}

                  {/* Actual vs Target drift breakdown (investments excluding reserve) */}
                  {rawEntries.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      {rawEntries.map(([cls, w], i) => {
                        const targetPct = weightSum > 0 ? (w / weightSum) * 100 : 0;
                        const actualPct = actualClassMix.total > 0 ? actualClassMix.pct(cls) : null;
                        const drift = actualPct != null ? actualPct - targetPct : null;
                        return (
                          <div key={cls} className="subpanel" style={{ padding: '10px 12px' }}>
                            <div className="row" style={{ marginBottom: 4 }}>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 13, fontWeight: 650 }}>
                                <span className="legend-dot" style={{ background: PAL[i % PAL.length] }} />
                                {CLASS_LABEL[cls] ?? cls}
                              </span>
                              <span className="small" style={{ fontVariantNumeric: 'tabular-nums' }}>
                                {actualPct != null ? (
                                  <>
                                    <strong>{actualPct.toFixed(1)}%</strong>
                                    <span className="muted"> / {targetPct.toFixed(0)}%</span>
                                    {drift != null && Math.abs(drift) >= 0.5 && (
                                      <span style={{ marginLeft: 6, color: Math.abs(drift) > 10 ? 'var(--warn)' : 'var(--muted)', fontWeight: 600 }}>
                                        ({drift > 0 ? '+' : ''}{drift.toFixed(1)}%)
                                      </span>
                                    )}
                                  </>
                                ) : (
                                  <strong>{targetPct.toFixed(0)}%</strong>
                                )}
                              </span>
                            </div>
                            <div className="bar" style={{ height: 5 }}>
                              <i
                                style={{
                                  width: `${Math.min(100, actualPct ?? targetPct)}%`,
                                  background: PAL[i % PAL.length],
                                }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Custom Target Editor */}
                  {key === 'custom' && (
                    <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
                      <div className="row" style={{ marginBottom: 10 }}>
                        <span className="small muted" style={{ fontWeight: 700 }}>CUSTOM WEIGHTS</span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span className={`chip sm${totalPct === 100 ? ' ok' : ''}`}>
                            Total: {totalPct}%{totalPct === 100 ? ' ✓' : ''}
                          </span>
                          {totalPct > 0 && totalPct !== 100 && (
                            <button
                              type="button"
                              className="btn ghost sm"
                              style={{ minHeight: 28, padding: '2px 10px', fontSize: 12 }}
                              onClick={() => {
                                const norm: Record<string, number> = {};
                                for (const cls of ASSET_CLASSES) {
                                  const w = (custom[cls] ?? 0) as number;
                                  if (w > 0) norm[cls] = Math.round((w / weightSum) * 100) / 100;
                                }
                                store.setPrefs({ targetAllocation: norm });
                              }}
                            >
                              Normalize 100%
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="grid-2" style={{ gap: 10 }}>
                        {ASSET_CLASSES.map((cls) => {
                          const cur = Math.round(((custom[cls] ?? 0) as number) * 100);
                          return (
                            <label key={cls} className="field" style={{ margin: 0 }}>
                              <span>{CLASS_LABEL[cls] ?? cls} (%)</span>
                              <input
                                type="number"
                                min={0}
                                max={100}
                                value={cur === 0 ? '' : cur}
                                placeholder="0"
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  const v = raw === '' ? undefined : Number(raw) / 100;
                                  const next = { ...custom };
                                  if (v === undefined || Number.isNaN(v)) delete next[cls];
                                  else next[cls] = Math.max(0, Math.min(1, v));
                                  store.setPrefs({ targetAllocation: next });
                                }}
                              />
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              );
            })()}
          </section>
        </div>
      </div>

      {/* ==================== COMPLETE PORTFOLIO BREAKDOWN TABLE ==================== */}
      {accountRows.length > 0 && (
        <section className="pf-table-card" aria-label="Complete Portfolio Breakdown">
          <div className="pf-table-head">
            <div>
              <h2 style={{ margin: 0, fontSize: 17, fontWeight: 800 }}>Complete Portfolio Breakdown</h2>
              <div className="small muted">
                {deployEnabled && rebalancerPlan ? 'Projected post-deployment snapshot' : 'Current live valuation across Investments & Emergency Buffer'}
              </div>
            </div>
            <span className="kpi-tag">Currency: {displayCur} ({currencyInfo(displayCur).symbol})</span>
          </div>

          <div className="pf-table-wrap">
            <table className="pf-table">
              <thead>
                <tr>
                  <th>Asset / Bucket</th>
                  <th className="num">Net Deposits</th>
                  <th className="num">Current Value</th>
                  <th className="num">Profit / Loss</th>
                  <th className="num">Return %</th>
                  <th className="num">Allocation %</th>
                </tr>
              </thead>
              <tbody>
                {[
                  { label: 'Subtotal: Investments', rows: investRows },
                  { label: 'Subtotal: Emergency Buffer', rows: emergencyRows },
                ].map((group) => {
                  if (group.rows.length === 0) return null;
                  const subDep = group.rows.reduce((s, r) => s + r.depositBase + deployDeltaFor(r.account.id), 0);
                  const subVal = group.rows.reduce((s, r) => s + r.valueBase + deployDeltaFor(r.account.id), 0);
                  const subPnl = subDep > 0 ? subVal - subDep : null;
                  const subRet = subDep > 0 && subPnl != null ? (subPnl / subDep) * 100 : null;
                  const subAlloc = totalCurrentBase > 0 ? (subVal / totalCurrentBase) * 100 : 0;
                  return (
                    <>
                      {group.rows.map((r) => {
                        const dAdd = deployDeltaFor(r.account.id);
                        const val = r.valueBase + dAdd;
                        const dep = r.depositBase + dAdd;
                        const profit = dep > 0 ? val - dep : null;
                        const ret = dep > 0 && profit != null ? (profit / dep) * 100 : null;
                        const alloc = totalCurrentBase > 0 ? (val / totalCurrentBase) * 100 : 0;
                        return (
                          <tr
                            key={r.account.id}
                            onClick={() => { setActivePie('account'); setSelectedSlice(r.account.id); }}
                            style={{ cursor: 'pointer' }}
                          >
                            <td>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                                <span className="legend-dot" style={{ background: r.color }} />
                                <div>
                                  <div style={{ fontWeight: 650 }}>{r.account.platformName}</div>
                                  <div className="small muted">
                                    {r.account.accountType}
                                    {r.brokerLocked && (
                                      <span style={{ marginLeft: 6, color: 'var(--warn)', fontWeight: 600 }}>· broker lock</span>
                                    )}
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td className="num muted">{dep > 0 ? fmtDisplay(dep) : '—'}</td>
                            <td className="num" style={{ fontWeight: 700 }}>{fmtDisplay(val)}</td>
                            <td className="num" style={{ color: profit == null ? 'var(--muted)' : profit >= 0 ? 'var(--good)' : 'var(--bad)', fontWeight: 650 }}>
                              {profit != null ? `${profit >= 0 ? '+' : '−'}${fmtDisplay(Math.abs(profit))}` : '—'}
                            </td>
                            <td className="num" style={{ color: ret == null ? 'var(--muted)' : ret >= 0 ? 'var(--good)' : 'var(--bad)', fontWeight: 650 }}>
                              {ret != null ? `${ret >= 0 ? '+' : '−'}${Math.abs(ret).toFixed(2)}%` : '—'}
                            </td>
                            <td className="num" style={{ fontWeight: 700 }}>{alloc.toFixed(2)}%</td>
                          </tr>
                        );
                      })}
                      <tr key={group.label} className="sub-row">
                        <td style={{ fontSize: 11.5, textTransform: 'uppercase', letterSpacing: '0.5px', color: 'var(--muted)' }}>{group.label}</td>
                        <td className="num">{subDep > 0 ? fmtDisplay(subDep) : '—'}</td>
                        <td className="num">{fmtDisplay(subVal)}</td>
                        <td className="num" style={{ color: subPnl == null ? 'var(--muted)' : subPnl >= 0 ? 'var(--good)' : 'var(--bad)' }}>
                          {subPnl != null ? `${subPnl >= 0 ? '+' : '−'}${fmtDisplay(Math.abs(subPnl))}` : '—'}
                        </td>
                        <td className="num" style={{ color: subRet == null ? 'var(--muted)' : subRet >= 0 ? 'var(--good)' : 'var(--bad)' }}>
                          {subRet != null ? `${subRet >= 0 ? '+' : '−'}${Math.abs(subRet).toFixed(2)}%` : '—'}
                        </td>
                        <td className="num" style={{ color: 'var(--accent)' }}>{subAlloc.toFixed(2)}%</td>
                      </tr>
                    </>
                  );
                })}
                <tr className="grand-row">
                  <td style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: '0.6px' }}>Grand Total ({accountRows.length} Buckets)</td>
                  <td className="num">{totalDepositBase > 0 ? fmtDisplay(totalDepositBase) : '—'}</td>
                  <td className="num">{fmtDisplay(totalCurrentBase)}</td>
                  <td className="num" style={{ color: totalPnlBase == null ? 'var(--muted)' : totalPnlBase >= 0 ? 'var(--good)' : 'var(--bad)' }}>
                    {totalPnlBase != null ? `${totalPnlBase >= 0 ? '+' : '−'}${fmtDisplay(Math.abs(totalPnlBase))}` : '—'}
                  </td>
                  <td className="num" style={{ color: totalPnlPct == null ? 'var(--muted)' : totalPnlPct >= 0 ? 'var(--good)' : 'var(--bad)' }}>
                    {totalPnlPct != null ? `${totalPnlPct >= 0 ? '+' : '−'}${Math.abs(totalPnlPct).toFixed(2)}%` : '—'}
                  </td>
                  <td className="num">{totalCurrentBase > 0 ? '100.00%' : '0.00%'}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* ==================== MANAGE PORTFOLIO (CLEAN TABBED WORKSPACE) ==================== */}
      <div ref={manageRef}>
        <div className="row" style={{ margin: '24px 0 12px', flexWrap: 'wrap', gap: 10 }}>
          <h2 className="section-title" style={{ margin: 0 }}>Manage Portfolio</h2>
          <div className="subtabs" role="tablist" aria-label="Manage portfolio tabs">
            <button type="button" className={manageTab === 'accounts' ? 'on' : ''} onClick={() => setManageTab('accounts')}>
              Accounts &amp; Holdings ({vault.accounts.length})
            </button>
            <button type="button" className={manageTab === 'add' ? 'on' : ''} onClick={() => setManageTab('add')}>
              + Add Account / Holding
            </button>
            <button type="button" className={manageTab === 'tools' ? 'on' : ''} onClick={() => setManageTab('tools')}>
              Reserve, Goals &amp; Auto-Invest
            </button>
            <button type="button" className={manageTab === 'fire' ? 'on' : ''} onClick={() => setManageTab('fire')}>
              FIRE &amp; Projection
            </button>
          </div>
        </div>

        {manageTab === 'add' && (
          <div className="grid-2">
            <Disclosure id="accounts" title="1. New Account" defaultOpen>
              <div className="card" style={{ margin: 0 }}>
                <h2 className="disclosure-desktop-title">1. New Account</h2>
                <p className="small muted" style={{ margin: '0 0 10px' }}>
                  {isRobo
                    ? 'All-in-one setup: creates the account AND its target allocation sleeves together.'
                    : 'Creates the account first — then add individual stocks, crypto, or cash holdings in Step 2.'}
                </p>
                <div className="row small" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
                  {[
                    { name: 'StashAway', type: 'robo' as const },
                    { name: 'Hata', type: 'crypto' as const },
                    { name: 'Luno', type: 'crypto' as const },
                    { name: 'IBKR', type: 'broker' as const },
                    { name: 'Moomoo', type: 'broker' as const },
                    { name: 'Cash', type: 'cash' as const },
                  ].map((p) => (
                    <button
                      key={p.name}
                      type="button"
                      className={`chip sm${platform.toLowerCase() === p.name.toLowerCase() && acctType === p.type ? ' on' : ''}`}
                      onClick={() => { setPlatform(p.name); setAcctType(p.type); }}
                    >
                      + {p.name}
                    </button>
                  ))}
                </div>
                <div className="cols">
                  <label className="field"><span>Where is it?</span>
                    <input value={platform} onChange={(e) => setPlatform(e.target.value)} placeholder="StashAway, Luno, IBKR…" />
                  </label>
                  <label className="field"><span>Type</span>
                    <ThemedSelect
                      value={acctType}
                      onChange={(v: string) => setAcctType(v as typeof acctType)}
                      options={[
                        { value: 'robo', label: 'Robo-advisor (StashAway)' },
                        { value: 'broker', label: 'Broker' },
                        { value: 'crypto', label: 'Crypto wallet' },
                        { value: 'cash', label: 'Cash / MMF' },
                        { value: 'other', label: 'Other' },
                      ]}
                      aria-label="Account type"
                    />
                  </label>
                  {isRobo && (
                    <>
                      <label className="field"><span>Put in ({base})</span>
                        <input type="number" inputMode="decimal" value={deposit} onChange={(e) => setDeposit(e.target.value)} placeholder="e.g. 15000" />
                      </label>
                      <label className="field"><span>Current value ({base}) (optional)</span>
                        <input type="number" inputMode="decimal" value={roboCurrentStart} onChange={(e) => setRoboCurrentStart(e.target.value)} placeholder="Match StashAway today" />
                      </label>
                    </>
                  )}
                </div>
                {isRobo && (
                  <div className="field" style={{ marginTop: 10 }}>
                    <span>Assets &amp; allocation %</span>
                    {roboRows.map((r, i) => {
                      const cacheKey = (r.ticker && r.ticker.trim()) ? r.ticker.trim().toUpperCase() : r.assetClass;
                      const liveRef = saRefs[cacheKey];
                      return (
                        <div key={i} style={{ marginBottom: 10, padding: '10px 12px', background: 'var(--surface-2)', borderRadius: 10, border: '1px solid var(--line)' }}>
                          <div className="row" style={{ gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
                            <div style={{ flex: '1 1 140px', minWidth: 0 }}>
                              <ThemedSelect
                                value={r.assetClass}
                                onChange={(v: string) => {
                                  setRoboRows((prev) => prev.map((row, j) => (j === i ? { ...row, assetClass: v as typeof r.assetClass } : row)));
                                  void seedRoboRefs([{ assetClass: v, ticker: r.ticker }]);
                                }}
                                options={[
                                  { value: 'equity-us', label: 'Global equities' },
                                  { value: 'equity-local', label: 'Local equities' },
                                  { value: 'etf', label: 'ETF / index fund' },
                                  { value: 'gold', label: 'Gold' },
                                  { value: 'crypto', label: 'Crypto' },
                                  { value: 'cash', label: 'Cash / MMF' },
                                  { value: 'mmf', label: 'Money market' },
                                ]}
                                aria-label="Asset class"
                              />
                            </div>
                            <input
                              type="number"
                              value={r.pct}
                              onChange={(e) => setRoboRows((prev) => prev.map((row, j) => (j === i ? { ...row, pct: e.target.value } : row)))}
                              style={{ width: 68, textAlign: 'right' }}
                              aria-label="Allocation percent"
                              placeholder="%"
                            />
                            <button
                              type="button"
                              className="btn ghost sm"
                              aria-label="Remove sleeve"
                              onClick={() => setRoboRows((prev) => prev.filter((_, j) => j !== i))}
                              disabled={roboRows.length <= 1}
                            >✕</button>
                          </div>
                          {/* Ticker row — optional. When set, live quotes track this exact instrument */}
                          <div className="row" style={{ gap: 6, alignItems: 'center' }}>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <input
                                value={r.ticker}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setRoboRows((prev) => prev.map((row, j) => (j === i ? { ...row, ticker: val } : row)));
                                }}
                                onBlur={() => {
                                  if (r.ticker.trim()) void seedRoboRefs([{ assetClass: r.assetClass, ticker: r.ticker }]);
                                }}
                                placeholder="Ticker (optional) — e.g. CSPX, GLD, QQQ"
                                style={{ width: '100%', fontSize: 12 }}
                                aria-label="Ticker symbol"
                              />
                            </div>
                            {liveRef && liveRef > 0 && (
                              <span className="chip sm ok" style={{ fontSize: 11, whiteSpace: 'nowrap' }}>
                                ref {liveRef.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                              </span>
                            )}
                          </div>
                          {r.ticker.trim() && (
                            <div className="small muted" style={{ marginTop: 4, fontSize: 11 }}>
                              P&L will auto-calculate using live <strong>{r.ticker.trim().toUpperCase()}</strong> price
                            </div>
                          )}
                        </div>
                      );
                    })}
                    <button type="button" className="btn ghost sm" onClick={() => setRoboRows((prev) => [...prev, { assetClass: 'equity-us', pct: '0', ticker: '' }])}>
                      <IPlus size={14} /> Add sleeve
                    </button>
                  </div>
                )}
                <button className="btn sm" style={{ width: '100%', marginTop: 12 }} onClick={() => void addAccount()}>
                  <IPlus size={15} /> {isRobo ? 'Create portfolio & sleeves' : 'Create account'}
                </button>
              </div>
            </Disclosure>

            <Disclosure id="add-holding" title="2. Add Holding to Account" defaultOpen>
              <div className="card" style={{ margin: 0 }}>
                <h2 className="disclosure-desktop-title">2. Add Holding to Account</h2>
                {vault.accounts.length === 0 ? (
                  <div className="empty">
                    Create an account in Step 1 first — then add individual stocks, ETFs, crypto, or cash holdings here.
                  </div>
                ) : (
                  <>
                    <label className="field"><span>Target Account</span>
                      <ThemedSelect
                        value={accountId}
                        onChange={(v: string) => setAccountId(v)}
                        options={vault.accounts.map((a) => ({
                          value: a.id,
                          label: `${a.platformName}${a.accountType === 'robo' ? ' (Robo)' : ''}`,
                        }))}
                        placeholder="Select an account…"
                        aria-label="Target account"
                      />
                    </label>
                    {targetIsRobo ? (
                      <>
                        <p className="small muted" style={{ margin: '0 0 10px' }}>
                          <strong>{targetAcct?.platformName}</strong> already tracks the allocation sleeves set in Step 1. Add another % sleeve below only if you want to expand its mix.
                        </p>
                        <div className="cols">
                          <label className="field"><span>Asset class</span>
                            <ThemedSelect
                              value={assetClass}
                              onChange={(v: string) => pickAssetClass(v as typeof assetClass)}
                              options={[
                                { value: 'equity-us', label: 'Global equities' },
                                { value: 'equity-local', label: 'Local equities' },
                                { value: 'etf', label: 'ETF / index fund' },
                                { value: 'gold', label: 'Gold' },
                                { value: 'crypto', label: 'Crypto' },
                                { value: 'cash', label: 'Cash / MMF' },
                                { value: 'mmf', label: 'Money market' },
                              ]}
                              aria-label="What is it?"
                            />
                          </label>
                          <label className="field"><span>Allocation %</span>
                            <input type="number" inputMode="decimal" value={roboSleevePct} onChange={(e) => setRoboSleevePct(e.target.value)} placeholder="e.g. 15" />
                          </label>
                          <label className="field"><span>Ticker (optional)</span>
                            <input value={symbol} onChange={(e) => setSymbol(e.target.value)} placeholder="CSPX, GLD, QQQ" />
                          </label>
                        </div>
                        <button className="btn sm" style={{ width: '100%', marginTop: 12 }} disabled={!accountId} onClick={() => void addRoboSleeve()}>
                          <IPlus size={15} /> Add sleeve to {targetAcct?.platformName}
                        </button>
                      </>
                    ) : (
                      <>
                        <p className="small muted" style={{ margin: '0 0 10px' }}>
                          Add an individual stock, ETF, crypto coin, or cash balance to <strong>{targetAcct?.platformName ?? 'your account'}</strong>.
                        </p>
                        <div className="cols">
                          <label className="field"><span>Symbol</span>
                            <input value={symbol} onChange={(e) => setSymbol(e.target.value)} disabled={parMode} placeholder={parMode ? 'auto (par)' : 'AAPL / BTC / 1155.KL'} />
                          </label>
                          <label className="field"><span>Asset class</span>
                            <ThemedSelect value={assetClass} onChange={(v: string) => pickAssetClass(v as typeof assetClass)} options={ASSET_CLASSES.map((c) => ({ value: c, label: c }))} aria-label="What is it?" />
                          </label>
                          {parMode ? (
                            <label className="field"><span>Amount ({holdCur})</span>
                              <input type="number" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="4000" />
                            </label>
                          ) : (
                            <>
                              <label className="field"><span>Units</span>
                                <input type="number" inputMode="decimal" value={units} onChange={(e) => setUnits(e.target.value)} placeholder="10" />
                              </label>
                              <label className="field"><span>Avg buy price</span>
                                <input type="number" inputMode="decimal" value={entry} onChange={(e) => setEntry(e.target.value)} placeholder="12.40" />
                              </label>
                            </>
                          )}
                          <label className="field"><span>Currency</span>
                            <ThemedSelect value={holdCur} onChange={(v: string) => setHoldCur(v)} options={CURRENCIES.map((c) => ({ value: c.code, label: c.code }))} aria-label="Currency" />
                          </label>
                        </div>
                        <button className="btn sm" style={{ width: '100%', marginTop: 12 }} disabled={!accountId} onClick={() => void addHolding()}>
                          <IPlus size={15} /> Add holding to {targetAcct?.platformName ?? 'account'}
                        </button>
                      </>
                    )}
                  </>
                )}
              </div>
            </Disclosure>
          </div>
        )}

        {manageTab === 'accounts' && (
          <div className="grid-2">
            <div className="card" style={{ margin: 0 }}>
              <div className="row" style={{ marginBottom: 8 }}>
                <h2 style={{ margin: 0 }}>Your Accounts ({vault.accounts.length})</h2>
                <button className="btn ghost sm" onClick={() => setManageTab('add')}>+ New Account</button>
              </div>
              {vault.accounts.length === 0 ? (
                <div className="empty">No accounts yet — switch to "+ Add Account / Holding" to create one.</div>
              ) : (
                <div>
                  {(Object.keys(SECTION_META) as PortfolioSection[]).map((section) => {
                    const sectionAccounts = vault.accounts.filter((a) => sectionForType(a.accountType) === section);
                    if (sectionAccounts.length === 0) return null;
                    const meta = SECTION_META[section];
                    return (
                      <div key={section} className="pf-section">
                        <div className="pf-section-head">
                          <div>
                            <div className="pf-section-title">{meta.title}</div>
                            <div className="pf-section-sub">{meta.subtitle}</div>
                          </div>
                        </div>
                        {sectionAccounts.map((a) => {
                          const holdings = vault.holdings.filter((h) => h.accountId === a.id).length;
                          const isTarget = a.id === accountId;
                          const line = accLines.get(a.id);
                          const hasDeposit = typeof a.initialDepositBase === 'number' && a.initialDepositBase > 0;
                          const reserved = reservedIds.has(a.id);
                          const effCost = line ? (line.depositBase ?? (line.costBase > 0 ? line.costBase : null)) : null;
                          const effPnl = line && effCost != null && line.valueBase > 0 ? (line.pnlBase ?? line.valueBase - effCost) : null;
                          const effRet = effPnl != null && effCost && effCost > 0 ? (effPnl / effCost) * 100 : null;
                          const pnlGood = effPnl != null && effPnl >= 0;
                          const pnlBad = effPnl != null && effPnl < 0;
                          return (
                            <div className="acc-card" key={a.id}>
                              <div className="acc-head">
                                <div className="acc-name grow">
                                  {a.platformName}
                                  {isTarget && (
                                    <button className="chip sm on" aria-pressed onClick={() => setAccountId(a.id)} title="Holding form target">
                                      <ICheck size={12} /> target
                                    </button>
                                  )}
                                  {reserved && (
                                    <button className="chip sm ok" aria-pressed title="Remove from emergency reserve" onClick={() => unReserve(a.id)}>
                                      in reserve
                                    </button>
                                  )}
                                  {a.isSubView && (
                                    <button
                                      type="button"
                                      className="chip sm"
                                      style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }}
                                      title="Excluded from Portfolio & Net Worth totals — click to include"
                                      onClick={() => {
                                        store.updateAccount(a.id, { isSubView: undefined });
                                        toast(`"${a.platformName}" included in totals.`, 'ok');
                                      }}
                                    >
                                      excluded (sleeve) ✕
                                    </button>
                                  )}
                                </div>
                                <MenuButton
                                  items={[
                                    { label: reserved ? 'Remove from reserve' : 'Add to reserve', icon: ICheck, onClick: () => (reserved ? unReserve(a.id) : toReserve(a.id)) },
                                    {
                                      label: a.isSubView ? 'Include in totals' : 'Exclude as sleeve',
                                      icon: ICheck,
                                      onClick: () => {
                                        const nextSub = !a.isSubView;
                                        store.updateAccount(a.id, { isSubView: nextSub ? true : undefined });
                                        toast(nextSub ? `"${a.platformName}" excluded as sleeve.` : `"${a.platformName}" included in totals.`, 'ok');
                                      },
                                    },
                                    { label: 'Add holding to this account', icon: ICheck, hide: isTarget, onClick: () => { setAccountId(a.id); setManageTab('add'); } },
                                    { label: 'Edit amount put in', icon: IPlus, onClick: () => openDeposit(a.id) },
                                    {
                                      label: a.accountType === 'robo' ? 'Sync StashAway value & P&L' : 'Use broker value',
                                      icon: IPlus,
                                      onClick: () => openCostBasis(),
                                    },
                                    { label: 'Delete account', danger: true, onClick: () => removeAccount(a.id) },
                                  ]}
                                />
                              </div>
                              <div className="acc-value">
                                {line && line.valueBase > 0 ? (
                                  <span className="val">
                                    {formatMoney(line.valueBase, base)}
                                    {Number.isFinite(a.brokerValueBase) && (a.brokerValueBase ?? 0) > 0 && (
                                      <>
                                        <span style={{ marginLeft: 6, fontSize: 11, color: 'var(--warn)' }}>broker</span>
                                        <button
                                          type="button"
                                          className="chip sm"
                                          aria-label={`Clear broker value for ${a.platformName}`}
                                          onClick={() => {
                                            store.updateAccount(a.id, { brokerValueBase: undefined });
                                            toast(`${a.platformName}: broker value cleared.`, 'ok');
                                          }}
                                          style={{ marginLeft: 4, cursor: 'pointer' }}
                                        >
                                          ✕
                                        </button>
                                      </>
                                    )}
                                  </span>
                                ) : (
                                  <span className="muted">—</span>
                                )}
                                {effPnl != null && effRet != null && (
                                  <span className={`ret ${pnlGood ? 'pos' : pnlBad ? 'neg' : ''}`}>
                                    {effPnl >= 0 ? '+' : ''}{formatMoney(effPnl, base)} ({effRet >= 0 ? '+' : ''}{effRet.toFixed(1)}%)
                                  </span>
                                )}
                                {(() => {
                                  const autoPredictRate = autoTrackDrift(a.calibHistory, Date.now());
                                  if (autoPredictRate.intervals < 2) return null;
                                  const pctPerDay = (Math.exp(autoPredictRate.perDayLogDrift) - 1) * 100;
                                  const shown = Math.abs(pctPerDay) < 0.05 ? '<0.05' : Math.abs(pctPerDay).toFixed(2);
                                  return (
                                    <span
                                      className="chip sm"
                                      style={{ borderColor: 'color-mix(in srgb, var(--accent) 45%, var(--line))', color: 'var(--accent)' }}
                                      title={`OmniFlow learned this account's broker drift (${autoPredictRate.intervals} measurements) — values auto-project between syncs`}
                                    >
                                      auto-predict {shown}%/day
                                    </span>
                                  );
                                })()}
                              </div>
                              <div className="acc-daily">
                                <DailyChangePill delta={dailyChange.get(a.id) ?? null} base={base} />
                              </div>
                              <div className="acc-foot">
                                <span className="muted small">
                                  {a.accountType === 'robo' ? 'Robo-advisor' : a.accountType}
                                  {holdings > 0 ? ` · ${holdings} ${holdings === 1 ? 'asset' : 'assets'}` : ' · 0 assets'}
                                </span>
                                <button
                                  className={`dep-edit${hasDeposit || (line?.costBase ?? 0) > 0 ? '' : ' empty'}`}
                                  onClick={() => openDeposit(a.id)}
                                >
                                  {hasDeposit ? (
                                    <>
                                      <span className="val">Put in {formatMoney(a.initialDepositBase!, base)}</span>
                                      <IPencil size={13} />
                                    </>
                                  ) : (line?.costBase ?? 0) > 0 ? (
                                    <>
                                      <span className="val">Cost basis {formatMoney(line!.costBase, base)}</span>
                                      <IPencil size={13} />
                                    </>
                                  ) : (
                                    <>
                                      How much have you put in?
                                      <IPlus size={13} />
                                    </>
                                  )}
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="card" style={{ margin: 0 }}>
              <div className="row" style={{ marginBottom: 8 }}>
                <h2 style={{ margin: 0 }}>Holdings ({vault.holdings.length})</h2>
                <button className="btn ghost sm" onClick={() => setManageTab('add')}>+ Add Holding</button>
              </div>
              {vault.holdings.length === 0 ? (
                <div className="empty">No holdings yet — add one under "+ Add Account / Holding".</div>
              ) : (
                [...grouped.entries()].map(([plat, holds]) => (
                  <div key={plat} style={{ marginTop: 12 }}>
                    <div className="small muted" style={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 6 }}>
                      {plat}
                    </div>
                    <div className="list" style={{ marginTop: 0 }}>
                      {holds.map((h) => {
                        const q = live.quotes[h.symbol];
                        const par = isParClass(h.assetClass);
                        if (h.isAllocation) {
                          const acct = vault.accounts.find((a) => a.id === h.accountId);
                          const accLine = accLines.get(h.accountId);
                          const sleeveLine = accLine?.lines.find((l) => l.holding.id === h.id);
                          const val = sleeveLine?.valueBase ?? 0;
                          const sliceCost = ((h.allocationPct ?? 0) / 100) * (acct?.initialDepositBase ?? 0);
                          const hasSlicePnl = !par && sliceCost > 0 && val > 0;
                          const profit = hasSlicePnl ? val - sliceCost : 0;
                          const ret = hasSlicePnl ? (profit / sliceCost) * 100 : 0;
                          const ok = sleeveLine ? sleeveLine.ok : val > 0;
                          return (
                            <div className="item" key={h.id}>
                              <div className="grow">
                                <div className="title">
                                  {h.symbol}{' '}
                                  <span className="muted small">
                                    · {(h.allocationPct ?? 0).toFixed(1)}%
                                    {!par && q && q.price > 0 ? ` · ${q.currency} ${q.price.toLocaleString(undefined, { maximumFractionDigits: 2 })}` : ''}
                                  </span>
                                </div>
                                <div className="meta">
                                  {hasSlicePnl && (
                                    <span className={profit >= 0 ? 'pos' : 'neg'}>
                                      {profit >= 0 ? '+' : ''}{formatMoney(profit, base)} ({ret >= 0 ? '+' : ''}{ret.toFixed(1)}%)
                                    </span>
                                  )}
                                  {!ok && ' · awaiting price'}
                                </div>
                              </div>
                              <div className="amt">{ok ? formatMoney(val, base) : '—'}</div>
                              <button className="edit" aria-label={`Edit ${h.symbol}`} onClick={() => openEdit(h)}>
                                <IPencil size={15} />
                              </button>
                              <DelButton
                                label={`Delete ${h.symbol}`}
                                onConfirm={() => {
                                  store.deleteHolding(h.id);
                                  if (editHolding?.id === h.id) closeEdit();
                                  toast(`Deleted ${h.symbol}`);
                                }}
                              />
                            </div>
                          );
                        }
                        const { valueBase: val, costBase: cost, ok } = valueInBase(h, q, base, rateToBase);
                        const ret = ok && cost > 0 ? ((val - cost) / cost) * 100 : 0;
                        const profit = ok && cost > 0 ? val - cost : 0;
                        const showVal = ok ? formatMoney(val, base) : '—';
                        return (
                          <div className="item" key={h.id}>
                            <div className="grow">
                              <div className="title">{h.symbol} <span className="muted small">× {Number.isFinite(h.units) ? h.units : '—'}</span></div>
                              <div className="meta">
                                {!par && cost > 0 && (
                                  <span className={profit >= 0 ? 'pos' : 'neg'}>
                                    {profit >= 0 ? '+' : ''}{formatMoney(profit, base)} ({ret >= 0 ? '+' : ''}{ret.toFixed(1)}%)
                                  </span>
                                )}
                                {!ok && ' · awaiting price'}
                              </div>
                            </div>
                            <div className="amt">{showVal}</div>
                            <button className="edit" aria-label={`Edit ${h.symbol}`} onClick={() => openEdit(h)}>
                              <IPencil size={15} />
                            </button>
                            <DelButton
                              label={`Delete ${h.symbol}`}
                              onConfirm={() => {
                                store.deleteHolding(h.id);
                                if (editHolding?.id === h.id) closeEdit();
                                toast(`Deleted ${h.symbol}`);
                              }}
                            />
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {manageTab === 'fire' && (
          <FirePanel vault={vault} live={live} />
        )}

        {manageTab === 'tools' && (
          <div className="grid-2">
            <div>
              <h3 className="section-title" style={{ marginTop: 0 }}>Emergency Reserve</h3>
              <EmergencyPanel />
              <h3 className="section-title">Savings Goals</h3>
              <SavingsGoalsPanel />
            </div>
            <div>
              <h3 className="section-title" style={{ marginTop: 0 }}>Money In (Contributions)</h3>
              <ContributionPanel fx={live.fx} />
              {vault.autoInvests && vault.autoInvests.length > 0 && (
                <>
                  <h3 className="section-title">Auto-Invest</h3>
                  <AutoInvestPanel fx={live.fx} />
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ==================== MODALS ==================== */}
      {editHolding && (
        <Modal title={`Edit ${editHolding.symbol} ${mIsAlloc ? 'sleeve' : 'holding'}`} onClose={closeEdit}>
          <div className="cols">
            <label className="field"><span>{mIsAlloc ? 'Ticker (optional)' : 'Symbol'}</span>
              <input value={mSymbol} onChange={(e) => setMSymbol(e.target.value)} disabled={(!mIsAlloc && mPar) || mIsRobo} placeholder={mIsAlloc ? 'CSPX, GLD, QQQ' : undefined} />
            </label>
            <label className="field"><span>Asset class</span>
              <ThemedSelect
                value={mClass}
                onChange={(v: string) => {
                  const c = v as InvestmentHolding['assetClass'];
                  setMClass(c);
                  if (!mIsAlloc && isParClass(c)) setMSymbol(parSymbolFor(c));
                }}
                options={ASSET_CLASSES.map((c) => ({ value: c, label: c }))}
                aria-label="What is it?"
              />
            </label>
            {mIsAlloc ? (
              <label className="field"><span>Allocation %</span>
                <input type="number" inputMode="decimal" value={mAllocPct} onChange={(e) => setMAllocPct(e.target.value)} />
              </label>
            ) : mIsRobo ? (
              <label className="field"><span>Worth ({mCur})</span>
                <input type="number" inputMode="decimal" value={mValue} onChange={(e) => setMValue(e.target.value)} />
              </label>
            ) : mPar ? (
              <label className="field"><span>Amount ({mCur})</span>
                <input type="number" inputMode="decimal" value={mAmount} onChange={(e) => setMAmount(e.target.value)} />
              </label>
            ) : (
              <>
                <label className="field"><span>Units</span>
                  <input type="number" inputMode="decimal" value={mUnits} onChange={(e) => setMUnits(e.target.value)} />
                </label>
                <label className="field"><span>Buy price</span>
                  <input type="number" inputMode="decimal" value={mEntry} onChange={(e) => setMEntry(e.target.value)} />
                </label>
              </>
            )}
            {!mIsAlloc && (
              <label className="field"><span>Currency</span>
                <ThemedSelect value={mCur} onChange={(v: string) => setMCur(v)} options={CURRENCIES.map((c) => ({ value: c.code, label: c.code }))} aria-label="Currency" />
              </label>
            )}
          </div>
          <div className="row" style={{ marginTop: 14, gap: 10 }}>
            <button className="btn ghost sm" style={{ flex: 1 }} onClick={closeEdit}>Cancel</button>
            <button className="btn sm" style={{ flex: 1 }} onClick={() => void saveHoldingEdit()}>Save changes</button>
          </div>
        </Modal>
      )}

      {depOpen && (
        <Modal title="How much have you put in?" onClose={() => setDepOpen(false)}>
          <p className="small muted" style={{ marginTop: 0 }}>
            Add a top-up or edit your total put in. OmniFlow automatically updates the holdings &amp; units inside the account so your portfolio value stays accurate.
          </p>
          <div className="list" style={{ marginTop: 8 }}>
            {vault.accounts.map((a) => {
              const line = live.portfolio?.byAccount.find((l) => l.account.id === a.id);
              const oldDep =
                typeof a.initialDepositBase === 'number' && Number.isFinite(a.initialDepositBase) && a.initialDepositBase > 0
                  ? a.initialDepositBase
                  : (line?.costBase ?? 0);
              const raw = (depDrafts[a.id] ?? '').trim();
              const parsed = parseFloat(raw);
              const newDep = raw !== '' && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
              const rateFn = (c: string) => (live.fx ? fxService.toBase(1, c, live.fx) : c === base ? 1 : 0);
              const syncPreview = newDep != null && line && Math.abs(newDep - oldDep) >= 0.005
                ? planDepositHoldingSync({
                    account: a,
                    lines: line.lines,
                    oldDepositBase: oldDep,
                    newDepositBase: newDep,
                    baseCurrency: base,
                    rates: rateFn,
                    effectiveAccountValueBase: predictedBrokerValueBase(a, Date.now(), rateFn), // Task 018: drift-projected
                  })
                : null;
              const isFocused = a.id === depFocusId;
              return (
                <div
                  className="subpanel"
                  key={a.id}
                  data-dep-focus={isFocused ? '1' : undefined}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    borderColor: isFocused ? 'color-mix(in srgb, var(--accent) 55%, var(--line))' : undefined,
                  }}
                >
                  <div className="row" style={{ gap: 8 }}>
                    <div style={{ fontWeight: 700 }}>{a.platformName}</div>
                    <span className="small muted">
                      {a.accountType}
                      {line && line.valueBase > 0 ? ` · now ${formatMoney(predictedBrokerValueBase(a, Date.now(), rateFn) ?? line.valueBase, base)}` : ''}
                    </span>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 8 }}>
                    <label className="field" style={{ margin: 0 }}>
                      <span>+ Top-up / Withdraw ({base})</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        value={depAddDrafts[a.id] ?? ''}
                        onChange={(e) => {
                          const addStr = e.target.value;
                          setDepAddDrafts((d) => ({ ...d, [a.id]: addStr }));
                          const addNum = parseFloat(addStr.trim());
                          if (addStr.trim() === '') {
                            setDepDrafts((d) => ({ ...d, [a.id]: oldDep > 0 ? String(Math.round(oldDep * 100) / 100) : '' }));
                          } else if (Number.isFinite(addNum)) {
                            const nextTotal = Math.max(0, Math.round((oldDep + addNum) * 100) / 100);
                            setDepDrafts((d) => ({ ...d, [a.id]: nextTotal > 0 ? String(nextTotal) : '' }));
                          }
                        }}
                        placeholder="e.g. 2000 or -500"
                      />
                    </label>
                    <label className="field" style={{ margin: 0 }}>
                      <span>Total put in ({base})</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        className={`dep-input${isFocused ? ' focus' : ''}`}
                        value={depDrafts[a.id] ?? ''}
                        onChange={(e) => {
                          const v = e.target.value;
                          setDepDrafts((d) => ({ ...d, [a.id]: v }));
                          const p = parseFloat(v.trim());
                          if (v.trim() !== '' && Number.isFinite(p) && oldDep >= 0) {
                            const delta = Math.round((p - oldDep) * 100) / 100;
                            setDepAddDrafts((d) => ({ ...d, [a.id]: delta !== 0 ? String(delta) : '' }));
                          } else {
                            setDepAddDrafts((d) => ({ ...d, [a.id]: '' }));
                          }
                        }}
                        placeholder={base}
                        aria-label={`Starting capital for ${a.platformName}`}
                      />
                    </label>
                  </div>
                  {syncPreview && (
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-2)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={depSyncHoldings[a.id] !== false}
                        onChange={(e) => setDepSyncHoldings((s) => ({ ...s, [a.id]: e.target.checked }))}
                        style={{ width: 'auto', margin: 0 }}
                      />
                      <span>
                        Also update holdings automatically: <strong style={{ color: 'var(--accent)' }}>{syncPreview.summaryText}</strong>
                      </span>
                    </label>
                  )}
                </div>
              );
            })}
          </div>
          <div className="row" style={{ marginTop: 14, gap: 8 }}>
            <button className="btn sm" style={{ flex: 1 }} onClick={saveDeposits}>Save</button>
            <button className="btn ghost sm" onClick={() => setDepOpen(false)}>Cancel</button>
          </div>
        </Modal>
      )}

      {costOpen && (
        <Modal title="Sync with Broker / StashAway" onClose={() => setCostOpen(false)}>
          <p className="small muted" style={{ marginTop: 0 }}>
            Sync once via screenshot or numbers: market portfolios calibrate to track live quotes &amp; FX daily, while cash/MMF accounts compound their annual yield daily automatically.
          </p>
          <div
            className="subpanel"
            style={{
              marginBottom: 12,
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              borderColor: 'color-mix(in srgb, var(--accent) 40%, var(--line))',
              background: 'var(--accent-soft)',
            }}
          >
            <div style={{ flex: '1 1 200px', minWidth: 0 }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--accent)' }}>
                AI Auto-Fill from Screenshot
              </div>
              <div className="small muted" style={{ fontSize: 11.5 }}>
                {scanMsg ?? 'Upload a StashAway / HATA screenshot and AI fills Value, P&L & APY automatically.'}
              </div>
            </div>
            <label className="btn sm" style={{ cursor: aiScanning ? 'wait' : 'pointer', opacity: aiScanning ? 0.7 : 1 }}>
              {aiScanning ? 'Scanning…' : 'Scan Screenshot'}
              <input
                type="file"
                accept="image/*"
                disabled={aiScanning}
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void scanBrokerImageFile(f);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          <div className="list" style={{ marginTop: 8 }}>
            {vault.accounts.map((a) => {
              const line = live.portfolio?.byAccount.find((l) => l.account.id === a.id);
              const liveValue = line?.valueBase ?? 0;
              const valStr = brokerValueDrafts[a.id] ?? '';
              const activeVal = (() => {
                const parsed = parseFloat(valStr.trim());
                return valStr.trim() !== '' && Number.isFinite(parsed) && parsed > 0 ? parsed : liveValue;
              })();
              const hasParOnly = line ? line.lines.every((l) => isParClass(l.holding.assetClass)) : a.accountType === 'cash';
              return (
                <div key={a.id} className="subpanel" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="row" style={{ gap: 8 }}>
                    <div style={{ fontWeight: 700 }}>
                      {a.platformName} <span className="small muted">· live {formatMoney(liveValue, base)}</span>
                    </div>
                    {a.navFactor && a.navFactor > 0 && (
                      <span className="chip sm ok">Auto-tracks live</span>
                    )}
                    {a.annualYieldPct && a.annualYieldPct > 0 && (
                      <span className="chip sm ok">+{a.annualYieldPct}% p.a. auto</span>
                    )}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 8 }}>
                    <label className="field" style={{ margin: 0 }}>
                      <span>Current value ({base})</span>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <input
                          type="number"
                          inputMode="decimal"
                          value={valStr}
                          onChange={(e) => {
                            const v = e.target.value;
                            setBrokerValueDrafts((d) => ({ ...d, [a.id]: v }));
                            const bNum = parseFloat(v.trim());
                            const effectiveVal = v.trim() !== '' && Number.isFinite(bNum) && bNum > 0 ? bNum : liveValue;
                            const cNum = parseFloat((costDrafts[a.id] ?? '').trim());
                            if (Number.isFinite(cNum) && cNum > 0 && effectiveVal > 0) {
                              const nextPnl = Math.round((effectiveVal - cNum) * 100) / 100;
                              setPnlDrafts((d) => ({ ...d, [a.id]: String(nextPnl) }));
                            }
                          }}
                          placeholder={liveValue > 0 ? `Live: ${Math.round(liveValue * 100) / 100}` : 'e.g. 47171.40'}
                          style={{ flex: 1, minWidth: 0 }}
                        />
                        {valStr.trim() !== '' && (
                          <button
                            type="button"
                            className="btn ghost sm"
                            onClick={() => {
                              setBrokerValueDrafts((d) => ({ ...d, [a.id]: '' }));
                              const cNum = parseFloat((costDrafts[a.id] ?? '').trim());
                              if (Number.isFinite(cNum) && cNum > 0 && liveValue > 0) {
                                const nextPnl = Math.round((liveValue - cNum) * 100) / 100;
                                setPnlDrafts((d) => ({ ...d, [a.id]: String(nextPnl) }));
                              }
                            }}
                            title="Clear manual broker value override and track live quotes"
                          >
                            Live
                          </button>
                        )}
                      </div>
                    </label>
                    <label className="field" style={{ margin: 0 }}>
                      <span>Broker P&amp;L ({base})</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        value={pnlDrafts[a.id] ?? ''}
                        onChange={(e) => {
                          const v = e.target.value;
                          setPnlDrafts((d) => ({ ...d, [a.id]: v }));
                          const pNum = parseFloat(v.trim());
                          if (v.trim() !== '' && Number.isFinite(pNum) && activeVal > 0) {
                            const nextCost = Math.round((activeVal - pNum) * 100) / 100;
                            if (nextCost > 0) setCostDrafts((d) => ({ ...d, [a.id]: String(nextCost) }));
                          }
                        }}
                        placeholder="e.g. -2151.99"
                      />
                    </label>
                    <label className="field" style={{ margin: 0 }}>
                      <span>Total invested ({base})</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        value={costDrafts[a.id] ?? ''}
                        onChange={(e) => {
                          const v = e.target.value;
                          setCostDrafts((d) => ({ ...d, [a.id]: v }));
                          const cNum = parseFloat(v.trim());
                          if (v.trim() !== '' && Number.isFinite(cNum) && cNum > 0 && activeVal > 0) {
                            const nextPnl = Math.round((activeVal - cNum) * 100) / 100;
                            setPnlDrafts((d) => ({ ...d, [a.id]: String(nextPnl) }));
                          }
                        }}
                        placeholder="auto from Value − P&L"
                      />
                    </label>
                    {hasParOnly && (
                      <>
                        <label className="field" style={{ margin: 0 }}>
                          <span>Daily Yield (% p.a.)</span>
                          <input
                            type="number"
                            inputMode="decimal"
                            step="0.01"
                            value={yieldDrafts[a.id] ?? ''}
                            onChange={(e) => setYieldDrafts((d) => ({ ...d, [a.id]: e.target.value }))}
                            placeholder="e.g. 3.40"
                          />
                        </label>
                        <label className="field" style={{ margin: 0 }}>
                          <span>Underlying Cur</span>
                          <ThemedSelect
                            value={brokerCurDrafts[a.id] ?? base}
                            onChange={(v: string) => setBrokerCurDrafts((d) => ({ ...d, [a.id]: v }))}
                            options={CURRENCIES.map((c) => ({ value: c.code, label: c.code }))}
                            aria-label={`Underlying currency for ${a.platformName}`}
                          />
                        </label>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="row" style={{ marginTop: 14, gap: 8 }}>
            <button className="btn sm" style={{ flex: 1 }} onClick={() => void saveCostBasis()}>Save</button>
            <button className="btn ghost sm" onClick={() => setCostOpen(false)}>Cancel</button>
          </div>
        </Modal>
      )}
    </>
  );
}

function MenuButton({ items }: {
  items: {
    label: string;
    icon?: (p: { size?: number }) => ReactNode;
    danger?: boolean;
    hide?: boolean;
    onClick: () => void;
  }[];
}) {
  const [open, setOpen] = useState(false);
  const [armed, setArmed] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number>(0);
  const visible = items.filter((i) => !i.hide);

  useEffect(() => {
    if (!open) return;
    const close = () => { setOpen(false); setArmed(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', onKey);
      window.clearTimeout(timer.current);
    };
  }, [open]);

  const fire = (i: (typeof items)[0]) => {
    if (i.danger) {
      if (armed === i.label) {
        setOpen(false);
        setArmed(null);
        i.onClick();
        return;
      }
      setArmed(i.label);
      timer.current = window.setTimeout(() => setArmed(null), 2500);
      return;
    }
    setOpen(false);
    i.onClick();
  };

  return (
    <div className="acc-menu" ref={rootRef} onPointerDown={(e) => e.stopPropagation()}>
      <button className="menu-toggle" aria-label="Account actions" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <IDots size={18} />
      </button>
      {open && visible.length > 0 && (
        <div className="menu-pop" role="menu">
          {visible.map((i) => {
            const Icon = i.icon;
            const armedNow = armed === i.label;
            return (
              <button
                key={i.label}
                role="menuitem"
                className={`menu-item${i.danger ? ' danger' : ''}${armedNow ? ' armed' : ''}`}
                onClick={() => fire(i)}
              >
                {Icon && <Icon size={15} />}
                {i.danger && armedNow ? 'Tap again to confirm' : i.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
