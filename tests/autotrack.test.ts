// ============================================================================
// OmniFlow — tests for insights/autotrack.ts (StashAway auto-track drift
// memory) and its integration with buildPortfolio's allocation sleeves:
//   (1) recording samples: same-day replace, cap, invalid-sample guards;
//   (2) drift estimation: <2 samples → no correction, systematic drift is
//       corrected forward, deposit changes/outliers are skipped, clamps hold;
//   (3) input sanity verdicts;
//   (4) buildPortfolio scales allocation sleeves by the drift factor.
// ============================================================================

import { describe, expect, it } from 'vitest';
import {
  recordAutoTrackSample,
  autoTrackDrift,
  calibrationSanity,
  AUTOTRACK_MAX_SAMPLES,
} from '../src/insights/autotrack';
import { buildPortfolio } from '../src/ai/portfolio';
import type { AutoTrackSample, InvestmentAccount, InvestmentHolding } from '../src/domain/types';

const DAY = 86_400_000;

const sample = (over: Partial<AutoTrackSample>): AutoTrackSample => ({
  at: 0,
  brokerValueBase: 10_000,
  predictedValueBase: 10_000,
  depositBase: 10_000,
  ...over,
});

const accOf = (over: Partial<InvestmentAccount>): InvestmentAccount => ({
  id: 'a1',
  platformName: 'StashAway',
  accountType: 'robo',
  baseCurrencyValue: 0,
  lastUpdated: 0,
  ...over,
});

const sleeve = (over: Partial<InvestmentHolding>): InvestmentHolding => ({
  id: 's1',
  accountId: 'a1',
  symbol: '^GSPC',
  assetClass: 'equity-us',
  holdingCurrency: 'MYR',
  units: 100,
  averageEntryPrice: 1,
  currentPriceLocal: 1,
  currentPriceBase: 1,
  isAllocation: true,
  allocationPct: 100,
  refPrice: 5000,
  ...over,
} as InvestmentHolding);

describe('recordAutoTrackSample', () => {
  it('appends and sorts by time', () => {
    const h = recordAutoTrackSample([sample({ at: 2 * DAY })], sample({ at: 1 * DAY }));
    expect(h.map((s) => s.at)).toEqual([DAY, 2 * DAY]);
  });

  it('replaces a sample from the same UTC day (re-sync, no duplicates)', () => {
    const h = recordAutoTrackSample([sample({ at: DAY, brokerValueBase: 9_999 })], sample({ at: DAY + 3600_000, brokerValueBase: 10_500 }));
    expect(h.length).toBe(1);
    expect(h[0].brokerValueBase).toBe(10_500);
  });

  it('caps history at the tail and drops invalid samples', () => {
    let h: AutoTrackSample[] = [];
    for (let i = 0; i < AUTOTRACK_MAX_SAMPLES + 5; i++) h = recordAutoTrackSample(h, sample({ at: (i + 1) * DAY }));
    expect(h.length).toBe(AUTOTRACK_MAX_SAMPLES);
    expect(h[0].at).toBe(6 * DAY); // oldest five dropped
    expect(recordAutoTrackSample(h, sample({ at: 0 })).length).toBe(AUTOTRACK_MAX_SAMPLES); // invalid at ignored
    expect(recordAutoTrackSample(h, sample({ brokerValueBase: 0 })).length).toBe(AUTOTRACK_MAX_SAMPLES);
  });
});

describe('autoTrackDrift', () => {
  it('returns NO correction with fewer than 2 usable samples (one input = exact 1:1)', () => {
    expect(autoTrackDrift(undefined, 0).factor).toBe(1);
    expect(autoTrackDrift([], 0).factor).toBe(1);
    expect(autoTrackDrift([sample({ at: DAY })], 5 * DAY).factor).toBe(1);
    // First sample's prediction was unknown (account creation) → no interval.
    expect(autoTrackDrift([sample({ at: DAY, predictedValueBase: 0 }), sample({ at: 5 * DAY })], 5 * DAY).factor).toBe(1);
  });

  it('corrects systematic under-tracking forward (tracker lags broker 0.2%/day)', () => {
    // Daily syncs: the broker grows 0.2%/day while the tracker stays flat.
    const history: AutoTrackSample[] = [];
    for (let i = 0; i < 5; i++) {
      history.push(sample({
        at: (i + 1) * DAY,
        brokerValueBase: 10_000 * Math.pow(1.002, i + 1),
        predictedValueBase: 10_000,
      }));
    }
    const last = history[history.length - 1];
    const d = autoTrackDrift(history, last.at + DAY);
    expect(d.intervals).toBe(4);
    expect(d.perDayLogDrift).toBeGreaterThan(0.001);
    // One day since the last sync → the correction should be ~+0.2%.
    expect(d.factor).toBeGreaterThan(1.0015);
    expect(d.factor).toBeLessThan(1.0025);
  });

  it('skips intervals where the net deposit changed (money in/out is not drift)', () => {
    const history = [
      sample({ at: 1 * DAY, brokerValueBase: 10_000, predictedValueBase: 9_000, depositBase: 10_000 }),
      sample({ at: 5 * DAY, brokerValueBase: 20_000, predictedValueBase: 20_000, depositBase: 19_000 }), // deposit topped up
      sample({ at: 9 * DAY, brokerValueBase: 20_300, predictedValueBase: 20_200, depositBase: 19_000 }),
    ];
    expect(autoTrackDrift(history, 9 * DAY).intervals).toBe(1); // only the 2nd→3rd pair is usable
  });

  it('uses the MEDIAN — one wild interval does not poison the estimate', () => {
    const history = [
      sample({ at: 1 * DAY, brokerValueBase: 10_000, predictedValueBase: 10_000, depositBase: 10_000 }),
      sample({ at: 11 * DAY, brokerValueBase: 10_100, predictedValueBase: 10_090, depositBase: 10_000 }), // ~+0.01%/day
      sample({ at: 21 * DAY, brokerValueBase: 10_200, predictedValueBase: 10_180, depositBase: 10_000 }), // ~+0.02%/day
      sample({ at: 31 * DAY, brokerValueBase: 19_900, predictedValueBase: 10_270, depositBase: 10_000 }), // huge jump — typo/shock
    ];
    const d = autoTrackDrift(history, 31 * DAY);
    expect(d.perDayLogDrift).toBeLessThan(0.0005); // median, not the mean
    expect(d.factor).toBe(1); // zero days since the last sync → no forward correction yet
  });

  it('clamps the correction factor to ±6% no matter what', () => {
    const history = [
      sample({ at: 1 * DAY, brokerValueBase: 10_000, predictedValueBase: 10_000, depositBase: 10_000 }),
      sample({ at: 91 * DAY, brokerValueBase: 10_300, predictedValueBase: 9_500, depositBase: 10_000 }), // ~0.35%/day
    ];
    const d = autoTrackDrift(history, 1 * DAY + 400 * DAY);
    expect(d.factor).toBeLessThanOrEqual(Math.exp(0.06) + 1e-9);
  });
});

describe('calibrationSanity', () => {
  it('flags a typo-sized value before it is baked into the calibration', () => {
    expect(calibrationSanity(10_100, 10_000).verdict).toBe('ok');
    expect(calibrationSanity(12_000, 10_000).verdict).toBe('review');
    expect(calibrationSanity(12_000, 10_000).deviationPct).toBeCloseTo(20, 6);
    expect(calibrationSanity(1_000, 0).verdict).toBe('ok'); // nothing to compare yet
  });
});

describe('buildPortfolio — drift correction on allocation sleeves', () => {
  const rates = () => 1; // everything in base currency

  it('does NOT correct with a single sample (one input stays exact)', () => {
    const acc = accOf({
      initialDepositBase: 10_000,
      calibHistory: [sample({ at: 10 * DAY, brokerValueBase: 10_000, predictedValueBase: 10_000, depositBase: 10_000 })],
    });
    const p = buildPortfolio([acc], [sleeve({ refPrice: 5_000 })], {}, 'MYR', rates, 11 * DAY);
    expect(p.totalValueBase).toBeCloseTo(10_000, 4);
  });

  it('scales the sleeve value by the drift factor when history shows systematic lag', () => {
    const history = [
      sample({ at: 1 * DAY, brokerValueBase: 10_000, predictedValueBase: 10_000, depositBase: 10_000 }),
      sample({ at: 11 * DAY, brokerValueBase: 10_100, predictedValueBase: 10_050, depositBase: 10_000 }),
    ];
    const acc = accOf({ initialDepositBase: 10_000, calibHistory: history });
    const p = buildPortfolio([acc], [sleeve({ refPrice: 5_000 })], {}, 'MYR', rates, 12 * DAY);
    const base = 10_000; // pct 100 × deposit × scale 1 × fx 1
    expect(p.totalValueBase).toBeGreaterThan(base);
    expect(p.totalValueBase).toBeLessThan(base * 1.01); // correction is small & bounded
  });
});

describe('buildPortfolio — drift correction on navFactor (unit-based) lines', () => {
  const rates = () => 1; // everything in base currency
  // A plain (non-allocation) holding: 1,000 units × price 10.00 = 10,000 base.
  const navHolding = (over: Partial<InvestmentHolding> = {}) => ({
    id: 'h1',
    accountId: 'a1',
    symbol: 'VTSAX',
    assetClass: 'equity-us',
    holdingCurrency: 'MYR',
    units: 1_000,
    averageEntryPrice: 10,
    currentPriceLocal: 10,
    currentPriceBase: 10_000,
    isAllocation: false,
    ...over,
  } as InvestmentHolding);

  it('scales a navFactor account\'s NON-par line by the drift factor (Task 018)', () => {
    const history = [
      sample({ at: 1 * DAY, brokerValueBase: 10_000, predictedValueBase: 10_000, depositBase: 10_000 }),
      sample({ at: 11 * DAY, brokerValueBase: 10_100, predictedValueBase: 10_050, depositBase: 10_000 }),
    ];
    const acc = accOf({ navFactor: 1.2, calibHistory: history });
    const p = buildPortfolio([acc], [navHolding()], {}, 'MYR', rates, 12 * DAY);
    const unscaled = 10_000 * 1.2;
    expect(p.totalValueBase).toBeGreaterThan(unscaled); // drift pushed it up
    expect(p.totalValueBase).toBeLessThan(unscaled * 1.01); // …but bounded (<+1%)
  });

  it('leaves par (cash) lines flat even when the account has drift history', () => {
    const history = [
      sample({ at: 1 * DAY, brokerValueBase: 10_000, predictedValueBase: 10_000, depositBase: 10_000 }),
      sample({ at: 11 * DAY, brokerValueBase: 10_100, predictedValueBase: 10_050, depositBase: 10_000 }),
    ];
    const acc = accOf({ navFactor: 1.2, calibHistory: history });
    const cash = navHolding({ id: 'h2', symbol: 'CASH', assetClass: 'cash', units: 1_000, currentPriceLocal: 1 });
    const p = buildPortfolio([acc], [cash], {}, 'MYR', rates, 12 * DAY);
    // Par: price defaults to 1 (par unit) and par lines are NEVER navFactor- or
    // drift-scaled (flat by design — cash doesn't track a ticker).
    expect(p.totalValueBase).toBeCloseTo(1_000, 4);
  });

  it('no history → factor 1: navFactor scaling only (regression, no change)', () => {
    const acc = accOf({ navFactor: 1.2 });
    const p = buildPortfolio([acc], [navHolding()], {}, 'MYR', rates, 12 * DAY);
    expect(p.totalValueBase).toBeCloseTo(10_000 * 1.2, 4);
  });
});

