// ============================================================================
// OmniFlow — regression tests for the 2026-10-08 "cash inputs off" +
// blank-portfolio bugs:
//   (1) a cash/MMF row with no stored price must value at PAR (1), not 0;
//   (2) a corrupt row with an unknown FX currency must be uncounted (0),
//       never NaN — the aggregate must survive;
//   (3) live quotes override corrupt/missing stored prices;
//   (4) buildPortfolio totals stay finite and flag uncounted rows.
// ============================================================================

import { describe, expect, it } from 'vitest';
import { valueInBase, buildPortfolio, calibrateRoboSleeves, calibrateAccountNavFactor, planDepositHoldingSync } from '../src/ai/portfolio';
import { effectiveBrokerValueBase } from '../src/insights/autoinvest';
import { matchBrokerAccount } from '../src/ai/brokerSync';
import { fxService } from '../src/services/fx';
import type { RatesForBase } from '../src/services/fx';
import type { InvestmentAccount, InvestmentHolding, QuoteSnapshot } from '../src/domain/types';

/** 1 base = rates[code] code. toBase(1, code) = 1 / rates[code]. */
const myrFx = (usdRate: number): RatesForBase => ({
  base: 'MYR',
  rates: { MYR: 1, USD: 1 / usdRate },
  asOf: 0,
  source: 'offline',
});
/** NaN-guarded rate function: unknown currencies contribute 0, never NaN. */
const ratesOf = (fx: RatesForBase) => (code: string): number => {
  const r = fxService.toBase(1, code, fx);
  return Number.isFinite(r) ? r : 0;
};

const holding = (over: Partial<InvestmentHolding>): InvestmentHolding => ({
  id: 'h1',
  accountId: 'a1',
  symbol: 'CASH',
  assetClass: 'cash',
  holdingCurrency: 'MYR',
  units: 1500,
  averageEntryPrice: 1,
  ...over,
} as InvestmentHolding);

describe('valueInBase — par + corrupt handling', () => {
  it('a cash row with NO stored price values at par (1), not 0', () => {
    const h = holding({ currentPriceLocal: undefined });
    const fx = myrFx(4.3);
    const { valueBase, ok, costBase } = valueInBase(h, undefined, 'MYR', ratesOf(fx));
    expect(ok).toBe(true);
    expect(valueBase).toBe(1500); // 1500 units x par 1 x rate 1
    expect(costBase).toBe(1500);
  });

  it('a foreign-currency cash row converts its par amount', () => {
    const h = holding({ symbol: 'CASH', holdingCurrency: 'USD', units: 100 });
    const fx = myrFx(4.3);
    const { valueBase, ok } = valueInBase(h, undefined, 'MYR', ratesOf(fx));
    expect(ok).toBe(true);
    expect(valueBase).toBeCloseTo(430, 6); // 100 x 1 x 4.3
  });

  it('a corrupt equity row with an unknown FX currency is uncounted, not NaN', () => {
    const h = holding({
      symbol: 'GHOST',
      assetClass: 'equity-local',
      holdingCurrency: 'XYZ',
      units: 3,
      averageEntryPrice: 0,
      currentPriceLocal: undefined,
    });
    const fx = myrFx(4.3);
    const { valueBase, ok } = valueInBase(h, undefined, 'MYR', ratesOf(fx));
    expect(ok).toBe(false);
    expect(valueBase).toBe(0);
    expect(Number.isNaN(valueBase)).toBe(false);
  });

  it('a live quote overrides a corrupt/missing stored price', () => {
    const h = holding({
      symbol: 'AAPL',
      assetClass: 'equity-us',
      holdingCurrency: 'USD',
      units: 5,
      averageEntryPrice: 180,
      currentPriceLocal: undefined,
    });
    const quote: QuoteSnapshot = {
      symbol: 'AAPL',
      assetClass: 'equity-us',
      price: 200,
      currency: 'USD',
      asOf: Date.now(),
      source: 'yahoo',
    };
    const fx = myrFx(4.0);
    const { valueBase, ok, costBase } = valueInBase(h, quote, 'MYR', ratesOf(fx));
    expect(ok).toBe(true);
    expect(valueBase).toBe(4000); // 200 x 5 x 4.0
    expect(costBase).toBe(3600); // 180 x 5 x 4.0
  });

  it('a clobbered USD CASH quote does NOT affect a MYR par cash row', () => {
    // Reproduces the exact bug from the 2026-10-10 screenshot: batch() dedupes
    // by symbol, so a USD-account CASH line clobbers the shared "CASH" quote
    // with currency:'USD'. The par fix in valueInBase ensures a MYR cash row
    // still values at the MYR rate (1.0), not the USD rate (~4.087x).
    const h = holding({
      id: 'h-myr-cash',
      symbol: 'CASH',
      assetClass: 'cash',
      holdingCurrency: 'MYR',
      units: 4000,
      averageEntryPrice: 1,
      currentPriceLocal: undefined,
    });
    const clobberedQuote: QuoteSnapshot = {
      symbol: 'CASH',
      assetClass: 'cash',
      price: 1,
      currency: 'USD', // clobbered — NOT this row's currency
      asOf: Date.now(),
      source: 'manual',
    };
    const fx = myrFx(4.087);
    const { valueBase, ok } = valueInBase(h, clobberedQuote, 'MYR', ratesOf(fx));
    expect(ok).toBe(true);
    // 4000 MYR x 1 par x 1.0 (MYR->MYR) = 4000, NOT 4000 x 4.087 = 16348
    expect(valueBase).toBe(4000);
  });
});

describe('buildPortfolio — offline with corrupt holdings', () => {
  it('counts healthy rows, flags corrupt ones, totals stay finite', () => {
    const fx = myrFx(4.0);
    const healthy = holding({
      symbol: 'AAPL',
      assetClass: 'equity-us',
      holdingCurrency: 'USD',
      units: 5,
      averageEntryPrice: 180,
      currentPriceLocal: 200,
      currentPriceBase: 800,
    });
    const corruptCash = holding({
      id: 'h2',
      symbol: 'CASH',
      assetClass: 'cash',
      holdingCurrency: 'MYR',
      units: 1500,
      averageEntryPrice: 1,
      currentPriceLocal: undefined, // legacy corrupt row: par heal must kick in
      currentPriceBase: undefined,
    });
    const corruptEquity = holding({
      id: 'h3',
      symbol: 'GHOST',
      assetClass: 'equity-local',
      holdingCurrency: 'XYZ',
      units: 3,
      averageEntryPrice: 0,
      currentPriceLocal: undefined,
      currentPriceBase: undefined,
    });
    const p = buildPortfolio([], [healthy, corruptCash, corruptEquity], {}, 'MYR', ratesOf(fx));
    // healthy: 200 x 5 x 4.0 = 4000; corrupt cash (par, MYR): 1500; corrupt
    // equity: 0 (uncounted).
    expect(p.totalValueBase).toBe(5500);
    expect(Number.isFinite(p.totalValueBase)).toBe(true);
    expect(p.uncounted).toBe(1);
    expect(p.liveQuoteCount).toBe(0);
    expect(p.staleQuoteCount).toBe(3);
    // per-account lines are untouched with zero accounts — totals still sound
    expect(p.byAccount).toHaveLength(0);
  });
});

describe('buildPortfolio — deposit P&L (starting-capital tracking)', () => {
  const acc = (over: Partial<InvestmentAccount>): InvestmentAccount => ({
    id: 'a1',
    platformName: 'Luno',
    accountType: 'crypto',
    baseCurrencyValue: 0,
    lastUpdated: 0,
    ...over,
  } as InvestmentAccount);

  it('computes pnlBase + depositReturnPct against the recorded capital', () => {
    const fx = myrFx(4.0);
    const a = acc({ initialDepositBase: 4000 });
    const h = holding({
      accountId: 'a1',
      symbol: 'AAPL',
      assetClass: 'equity-us',
      holdingCurrency: 'USD',
      units: 5,
      averageEntryPrice: 180,
      currentPriceLocal: 200,
      currentPriceBase: 800,
    });
    const p = buildPortfolio([a], [h], {}, 'MYR', ratesOf(fx));
    const line = p.byAccount[0];
    // value = 200 x 5 x 4.0 = 4000; deposit 4000 -> pnl 0
    expect(line.valueBase).toBe(4000);
    expect(line.depositBase).toBe(4000);
    expect(line.pnlBase).toBe(0);
    expect(line.depositReturnPct).toBe(0);
  });

  it('deposit beats cost basis as the P&L reference', () => {
    const fx = myrFx(4.0);
    const a = acc({ initialDepositBase: 3000 });
    const h = holding({
      accountId: 'a1',
      symbol: 'AAPL',
      assetClass: 'equity-us',
      holdingCurrency: 'USD',
      units: 5,
      averageEntryPrice: 180, // cost = 3600 (x4 = 14400 base) but deposit is 3000
      currentPriceLocal: 200, // value = 4000 base
      currentPriceBase: 800,
    });
    const p = buildPortfolio([a], [h], {}, 'MYR', ratesOf(fx));
    const line = p.byAccount[0];
    expect(line.valueBase).toBe(4000);
    expect(line.depositBase).toBe(3000);
    expect(line.pnlBase).toBe(1000); // 4000 - 3000
    expect(line.depositReturnPct).toBe((1000 / 3000) * 100);
  });

  it('accounts without a deposit report null P&L fields', () => {
    const fx = myrFx(4.0);
    const a = acc({}); // no initialDepositBase
    const h = holding({ accountId: 'a1', currentPriceLocal: 200, currentPriceBase: 800 });
    const p = buildPortfolio([a], [h], {}, 'MYR', ratesOf(fx));
    const line = p.byAccount[0];
    expect(line.depositBase).toBeNull();
    expect(line.pnlBase).toBeNull();
    expect(line.depositReturnPct).toBeNull();
  });
});

describe('buildPortfolio — StashAway-style allocation sleeves', () => {
  const fx = myrFx(4.0);
  const accOf = (over: Partial<InvestmentAccount>): InvestmentAccount => ({
    id: 'a1',
    platformName: 'StashAway',
    accountType: 'robo',
    baseCurrencyValue: 0,
    lastUpdated: 0,
    ...over,
  } as InvestmentAccount);
  const sleeve = (over: Partial<InvestmentHolding>): InvestmentHolding => ({
    id: 's1',
    accountId: 'a1',
    symbol: '^GSPC',
    assetClass: 'equity-us',
    holdingCurrency: 'MYR',
    units: 100,
    averageEntryPrice: 1, // pinned — P&L uses net deposit, not entry
    currentPriceLocal: 1,
    currentPriceBase: 1,
    ...over,
  } as InvestmentHolding);

  it('sleeve value = pct/100 x netDeposit x (liveTicker / refPrice)', () => {
    // 60% sleeve of a 10000 deposit, refPrice 5000, live ticker 5200 -> scale 1.04
    const a = accOf({ initialDepositBase: 10000 });
    const h = sleeve({
      isAllocation: true,
      allocationPct: 60,
      refPrice: 5000,
    });
    const quotes: Record<string, QuoteSnapshot> = {
      '^GSPC': { symbol: '^GSPC', assetClass: 'equity-us', price: 5200, currency: 'MYR', asOf: 0, source: 'yahoo' },
    };
    const p = buildPortfolio([a], [h], quotes, 'MYR', ratesOf(fx));
    expect(p.byAccount[0].valueBase).toBeCloseTo(0.6 * 10000 * (5200 / 5000)); // 6240
    expect(p.totalValueBase).toBeCloseTo(6240);
  });

  it('sleeve stays flat when offline (no live quote -> ref fallback)', () => {
    const a = accOf({ initialDepositBase: 10000 });
    const h = sleeve({ isAllocation: true, allocationPct: 60, refPrice: 5000 });
    // No quotes map -> live falls back to refPrice -> scale 1 -> value = slice
    const p = buildPortfolio([a], [h], {}, 'MYR', ratesOf(fx));
    expect(p.byAccount[0].valueBase).toBe(6000); // 0.6 x 10000, flat
  });

  it('sleeve P&L = value - netDeposit (account level), not entry x units', () => {
    const a = accOf({ initialDepositBase: 10000 });
    const h = sleeve({ isAllocation: true, allocationPct: 60, refPrice: 5000 });
    const quotes: Record<string, QuoteSnapshot> = {
      '^GSPC': { symbol: '^GSPC', assetClass: 'equity-us', price: 5200, currency: 'MYR', asOf: 0, source: 'yahoo' },
    };
    const p = buildPortfolio([a], [h], quotes, 'MYR', ratesOf(fx));
    const line = p.byAccount[0];
    // sleeve value 6240 vs the account's net deposit 10000 -> -3760.
    // This is the P&L rule that landed: sleeve P&L is measured against the
    // account's net deposit (what the user put in), NEVER entry(1) x units,
    // which would falsely read near-zero.
    expect(line.valueBase).toBeCloseTo(6240);
    expect(line.pnlBase).toBeCloseTo(6240 - 10000); // -3760
    expect(line.pnlBase).not.toBeCloseTo(0); // proves it is NOT entry x units
  });

  it('valueInBase does NOT scale the sleeve (the hero bug this test locks)', () => {
    // A naive valueInBase loop reads units(100) x priceLocal(1) = 100 base,
    // missing the net-deposit slice entirely. buildPortfolio gives 6000 flat.
    const h = sleeve({ isAllocation: true, allocationPct: 60, refPrice: 5000, units: 100 });
    const viaInBase = valueInBase(h, undefined, 'MYR', ratesOf(fx));
    const a = accOf({ initialDepositBase: 10000 });
    const viaBuild = buildPortfolio([a], [h], {}, 'MYR', ratesOf(fx));
    expect(viaBuild.byAccount[0].valueBase).toBe(6000);
    expect(viaInBase.valueBase).not.toBe(6000);
  });

  it('custom ticker sleeves auto-calculate total value & P&L from live quotes', () => {
    const a = accOf({ initialDepositBase: 10000 });
    const s1 = sleeve({ id: 's1', symbol: 'CSPX', assetClass: 'etf', isAllocation: true, allocationPct: 70, refPrice: 500 });
    const s2 = sleeve({ id: 's2', symbol: 'GLDM', assetClass: 'gold', isAllocation: true, allocationPct: 20, refPrice: 200 });
    const s3 = sleeve({ id: 's3', symbol: 'CASH', assetClass: 'cash', isAllocation: true, allocationPct: 10, refPrice: 1 });
    const quotes: Record<string, QuoteSnapshot> = {
      CSPX: { symbol: 'CSPX', assetClass: 'etf', price: 550, currency: 'USD', asOf: 0, source: 'yahoo' },
      GLDM: { symbol: 'GLDM', assetClass: 'gold', price: 210, currency: 'USD', asOf: 0, source: 'yahoo' },
    };
    const p = buildPortfolio([a], [s1, s2, s3], quotes, 'MYR', ratesOf(fx));
    // 7000 * 1.10 + 2000 * 1.05 + 1000 * 1.0 = 7700 + 2100 + 1000 = 10800 -> +800 P&L
    expect(p.byAccount[0].valueBase).toBeCloseTo(10800);
    expect(p.byAccount[0].pnlBase).toBeCloseTo(800);
  });

  it('treats unseeded refPrice=1 on non-par sleeves as flat instead of scaling by 786x', () => {
    const a = accOf({ initialDepositBase: 10000 });
    const s1 = sleeve({ id: 's1', symbol: 'CSPX LN', assetClass: 'etf', isAllocation: true, allocationPct: 100, refPrice: 1 });
    const quotes: Record<string, QuoteSnapshot> = {
      'CSPX LN': { symbol: 'CSPX LN', assetClass: 'etf', price: 786.42, currency: 'USD', asOf: 0, source: 'yahoo' },
    };
    const p = buildPortfolio([a], [s1], quotes, 'MYR', ratesOf(fx));
    expect(p.byAccount[0].valueBase).toBe(10000);
    expect(p.byAccount[0].pnlBase).toBe(0);
  });

  it('one-time StashAway calibration matches today 1:1 and auto-tracks tomorrow ticker + FX moves', () => {
    const deposit = 49_323.39;
    const brokerToday = 53_500.0;
    const a = accOf({ initialDepositBase: deposit });
    const s1 = sleeve({ id: 's1', symbol: 'CSPX LN', assetClass: 'etf', isAllocation: true, allocationPct: 93.07 });
    const s2 = sleeve({ id: 's2', symbol: 'GLDM', assetClass: 'gold', isAllocation: true, allocationPct: 5.96 });
    const s3 = sleeve({ id: 's3', symbol: 'USD', assetClass: 'cash', isAllocation: true, allocationPct: 0.97, refPrice: 1 });

    const fxToday = myrFx(4.45);
    const quotesToday: Record<string, QuoteSnapshot> = {
      'CSPX LN': { symbol: 'CSPX LN', assetClass: 'etf', price: 786.42, currency: 'USD', asOf: 0, source: 'yahoo' },
      GLDM: { symbol: 'GLDM', assetClass: 'gold', price: 3668.5, currency: 'USD', asOf: 0, source: 'yahoo' },
    };

    const patches = calibrateRoboSleeves(
      [
        { id: 's1', assetClass: 'etf', allocationPct: 93.07, livePrice: 786.42, refPrice: 0, quoteCurrency: 'USD', curFxRate: 4.45 },
        { id: 's2', assetClass: 'gold', allocationPct: 5.96, livePrice: 3668.5, refPrice: 0, quoteCurrency: 'USD', curFxRate: 4.45 },
        { id: 's3', assetClass: 'cash', allocationPct: 0.97, livePrice: 1, refPrice: 1, quoteCurrency: 'MYR', curFxRate: 1 },
      ],
      deposit,
      brokerToday,
      'MYR',
    );
    expect(patches).not.toBeNull();
    const byId = new Map(patches!.map((p) => [p.id, p]));
    const cs = [s1, s2, s3].map((h) => {
      const p = byId.get(h.id);
      return p ? { ...h, refPrice: p.refPrice, refFxRate: p.refFxRate } : h;
    });

    // Today: total value matches StashAway's RM 53,500.00 to the exact cent.
    const todaySum = buildPortfolio([a], cs, quotesToday, 'MYR', ratesOf(fxToday));
    expect(todaySum.byAccount[0].valueBase).toBeCloseTo(brokerToday, 2);
    expect(todaySum.byAccount[0].pnlBase).toBeCloseTo(brokerToday - deposit, 2);

    // Tomorrow: CSPX +2%, Gold -1%, USD/MYR +1% (4.45 -> 4.4945).
    const fxTomorrow = myrFx(4.4945);
    const quotesTomorrow: Record<string, QuoteSnapshot> = {
      'CSPX LN': { symbol: 'CSPX LN', assetClass: 'etf', price: 786.42 * 1.02, currency: 'USD', asOf: 1, source: 'yahoo' },
      GLDM: { symbol: 'GLDM', assetClass: 'gold', price: 3668.5 * 0.99, currency: 'USD', asOf: 1, source: 'yahoo' },
    };
    const tomorrowSum = buildPortfolio([a], cs, quotesTomorrow, 'MYR', ratesOf(fxTomorrow));
    const cspxToday = todaySum.byAccount[0].lines[0].valueBase;
    const goldToday = todaySum.byAccount[0].lines[1].valueBase;
    const cashToday = todaySum.byAccount[0].lines[2].valueBase;
    const expectedTomorrow = cspxToday * 1.02 * 1.01 + goldToday * 0.99 * 1.01 + cashToday;
    expect(tomorrowSum.byAccount[0].valueBase).toBeCloseTo(expectedTomorrow, 2);
  });

  it('calibrateRoboSleeves returns null if targetValue <= par cash slice', () => {
    const patches = calibrateRoboSleeves(
      [
        { id: 's1', assetClass: 'etf', allocationPct: 80, livePrice: 500, refPrice: 0, quoteCurrency: 'USD', curFxRate: 4 },
        { id: 's2', assetClass: 'cash', allocationPct: 20, livePrice: 1, refPrice: 1, quoteCurrency: 'MYR', curFxRate: 1 },
      ],
      10000,
      1500, // <= 2000 par cash slice
      'MYR',
    );
    expect(patches).toBeNull();
  });

  it('calibrateAccountNavFactor keeps unit-based StashAway aligned today and moving live daily', () => {
    const acc: InvestmentAccount = {
      id: 'acc-monthly',
      platformName: 'Stashaway Monthly Portofolio',
      accountType: 'robo',
      baseCurrencyValue: 0,
      lastUpdated: 0,
      initialDepositBase: 49_323.39,
    };
    const cspx: InvestmentHolding = {
      id: 'h1', accountId: 'acc-monthly', symbol: 'CSPX', assetClass: 'equity-us',
      holdingCurrency: 'USD', units: 1.5, averageEntryPrice: 5000, currentPriceLocal: 5600, currentPriceBase: 23072,
    };
    const gldm: InvestmentHolding = {
      id: 'h2', accountId: 'acc-monthly', symbol: 'GLDM', assetClass: 'gold',
      holdingCurrency: 'USD', units: 0.7, averageEntryPrice: 3400, currentPriceLocal: 3600, currentPriceBase: 14832,
    };
    const cash: InvestmentHolding = {
      id: 'h3', accountId: 'acc-monthly', symbol: 'CASH', assetClass: 'cash',
      holdingCurrency: 'MYR', units: 475.81, averageEntryPrice: 1, currentPriceLocal: 1, currentPriceBase: 1,
    };
    const fx = myrFx(4.12);
    const qToday: Record<string, QuoteSnapshot> = {
      CSPX: { symbol: 'CSPX', assetClass: 'equity-us', price: 5600, currency: 'USD', asOf: 0, source: 'yahoo' },
      GLDM: { symbol: 'GLDM', assetClass: 'gold', price: 3600, currency: 'USD', asOf: 0, source: 'yahoo' },
    };
    const raw = buildPortfolio([acc], [cspx, gldm, cash], qToday, 'MYR', ratesOf(fx));
    const navFactor = calibrateAccountNavFactor(raw.byAccount[0].lines, acc.navFactor, 47_171.40)!;
    expect(navFactor).toBeGreaterThan(1);
    const calibrated = buildPortfolio([{ ...acc, navFactor }], [cspx, gldm, cash], qToday, 'MYR', ratesOf(fx));
    expect(calibrated.byAccount[0].valueBase).toBeCloseTo(47_171.40, 2);

    // Next day: CSPX +2% -> portfolio moves automatically without static broker override
    const qTomorrow: Record<string, QuoteSnapshot> = {
      CSPX: { symbol: 'CSPX', assetClass: 'equity-us', price: 5600 * 1.02, currency: 'USD', asOf: 1, source: 'yahoo' },
      GLDM: qToday.GLDM,
    };
    const nextDay = buildPortfolio([{ ...acc, navFactor }], [cspx, gldm, cash], qTomorrow, 'MYR', ratesOf(fx));
    expect(nextDay.byAccount[0].valueBase).toBeGreaterThan(47_171.40);
  });

  it('effectiveBrokerValueBase compounds daily APY and scales by live FX automatically', () => {
    const t0 = 1_700_000_000_000;
    const t30 = t0 + 30 * 86_400_000;
    const simpleAcc: InvestmentAccount = {
      id: 's', platformName: 'Stashaway Simple', accountType: 'robo', baseCurrencyValue: 0, lastUpdated: t0,
      brokerValueBase: 26_420.38, brokerValueAt: t0, annualYieldPct: 3.40,
    };
    const v30 = effectiveBrokerValueBase(simpleAcc, t30)!;
    expect(v30).toBeCloseTo(26_420.38 * Math.pow(1.034, 30 / 365), 2);

    const usdYieldAcc: InvestmentAccount = {
      id: 'u', platformName: '2 Months Emergency Funds (USD Cash Yield)', accountType: 'robo', baseCurrencyValue: 0, lastUpdated: t0,
      brokerValueBase: 5_260.58, brokerValueAt: t0, annualYieldPct: 4.0, brokerCurrency: 'USD', brokerRefFxRate: 4.12,
    };
    const vFxUp = effectiveBrokerValueBase(usdYieldAcc, t30, (c) => (c === 'USD' ? 4.20 : 1))!;
    expect(vFxUp).toBeCloseTo(5_260.58 * Math.pow(1.04, 30 / 365) * (4.20 / 4.12), 2);
  });

  it('matchBrokerAccount maps StashAway portfolio labels cleanly', () => {
    const accounts = [
      { id: '1', platformName: 'Stashaway Monthly Portofolio' },
      { id: '2', platformName: 'Stashaway Simple' },
      { id: '3', platformName: 'Stahsaway USD Cash Yield' },
    ];
    expect(matchBrokerAccount('Monthly Portofolio', accounts)?.id).toBe('1');
    expect(matchBrokerAccount('4 Months Emergency Funds (Earning 3.40% p.a.)', accounts)?.id).toBe('2');
    expect(matchBrokerAccount('2 Months Emergency Funds (USD Cash Yield)', accounts)?.id).toBe('3');
  });

  it('planDepositHoldingSync adds new units and adjusts weighted entry price when Put in increases on HATA BTC', () => {
    const hata: InvestmentAccount = {
      id: 'acc-hata',
      platformName: 'HATA',
      accountType: 'crypto',
      baseCurrencyValue: 0,
      lastUpdated: 0,
      initialDepositBase: 9_049.87,
    };
    const btc: InvestmentHolding = {
      id: 'h-btc',
      accountId: 'acc-hata',
      symbol: 'BTCMYR',
      assetClass: 'crypto',
      holdingCurrency: 'MYR',
      units: 0.025,
      averageEntryPrice: 361_994.8,
      currentPriceLocal: 234_319.2,
      currentPriceBase: 234_319.2,
    };
    const q: Record<string, QuoteSnapshot> = {
      BTCMYR: { symbol: 'BTCMYR', assetClass: 'crypto', price: 234_319.2, currency: 'MYR', asOf: 0, source: 'coingecko' },
    };
    const before = buildPortfolio([hata], [btc], q, 'MYR', ratesOf(myrFx(4.12)));
    const plan = planDepositHoldingSync({
      account: hata,
      lines: before.byAccount[0].lines,
      oldDepositBase: 9_049.87,
      newDepositBase: 11_049.87,
      baseCurrency: 'MYR',
      rates: ratesOf(myrFx(4.12)),
    })!;
    expect(plan).not.toBeNull();
    expect(plan.holdingPatches).toHaveLength(1);
    const updatedBtc = { ...btc, ...plan.holdingPatches[0] };
    expect(updatedBtc.units).toBeGreaterThan(btc.units);
    const after = buildPortfolio([{ ...hata, initialDepositBase: 11_049.87 }], [updatedBtc], q, 'MYR', ratesOf(myrFx(4.12)));
    expect(after.byAccount[0].valueBase).toBeCloseTo(before.byAccount[0].valueBase + 2_000, 1);
    expect(after.byAccount[0].pnlBase!).toBeCloseTo(before.byAccount[0].pnlBase!, 1);
  });
});
