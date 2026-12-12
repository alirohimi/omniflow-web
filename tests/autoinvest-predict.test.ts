// ============================================================================
// OmniFlow — Task 018: auto-predicted broker value + P&L match fix.
//
// `predictedBrokerValueBase` extends `effectiveBrokerValueBase` with the
// learned per-day drift (autotrack.autoTrackDrift) so a StashAway account
// keeps tracking the broker BETWEEN syncs instead of freezing at the last
// manually-synced value. One sync = exact 1:1 (factor 1, legacy behaviour);
// two+ usable syncs = forward projection with the clamped caps.
//
// Pure engine tests — no DOM, no network.
// ============================================================================

import { describe, it, expect } from 'vitest';
import {
  predictedBrokerValueBase,
  effectiveBrokerValueBase,
  portfolioPnl,
} from '../src/insights/autoinvest';
import type { AutoTrackSample, InvestmentAccount } from '../src/domain/types';
import type { PortfolioSummary, AccountLine } from '../src/ai/portfolio';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

function accOf(over: Partial<InvestmentAccount>): InvestmentAccount {
  return {
    id: 'a1',
    platformName: 'StashAway',
    accountType: 'robo',
    baseCurrencyValue: 0,
    lastUpdated: NOW,
    ...over,
  };
}

function sample(over: Partial<AutoTrackSample>): AutoTrackSample {
  return {
    at: NOW,
    brokerValueBase: 10_000,
    predictedValueBase: 10_000,
    depositBase: 10_000,
    ...over,
  };
}

/** Two samples whose broker grew by exactly `logRate` per day vs. a flat
 *  tracker → autoTrackDrift measures `logRate` as the median per-day drift. */
function driftHistory(logRate: number, daysBetween = 7): AutoTrackSample[] {
  const at0 = NOW - daysBetween * DAY;
  const growth = Math.exp(logRate * daysBetween);
  return [
    sample({ at: at0, brokerValueBase: 10_000, predictedValueBase: 10_000, depositBase: 10_000 }),
    sample({ at: NOW, brokerValueBase: 10_000 * growth, predictedValueBase: 10_000, depositBase: 10_000 }),
  ];
}

function fakeSummary(accounts: Array<{ id: string; value: number; cost: number }>): PortfolioSummary {
  const byAccount: AccountLine[] = accounts.map((a) => {
    const inv: InvestmentAccount = {
      id: a.id, platformName: a.id, accountType: 'robo',
      baseCurrencyValue: a.value, lastUpdated: NOW,
    };
    return {
      account: inv, lines: [], valueBase: a.value, valueLocal: a.value,
      costBase: a.cost, returnPct: a.cost > 0 ? ((a.value - a.cost) / a.cost) * 100 : null,
      depositBase: null, pnlBase: null, depositReturnPct: null,
    };
  });
  return {
    baseCurrency: 'MYR',
    totalValueBase: accounts.reduce((s, a) => s + a.value, 0),
    totalCostBase: accounts.reduce((s, a) => s + a.cost, 0),
    totalReturnPct: null,
    byAssetClass: [], byAccount, liveQuoteCount: 0, staleQuoteCount: 0, uncounted: 0,
  };
}

describe('predictedBrokerValueBase', () => {
  it('returns null when no broker value was recorded', () => {
    expect(predictedBrokerValueBase(accOf({}), NOW, () => 1)).toBeNull();
    expect(predictedBrokerValueBase(accOf({ brokerValueBase: 0 }), NOW, () => 1)).toBeNull();
    expect(predictedBrokerValueBase(accOf({ brokerValueBase: 10_000 }), NOW, () => 1)).toBeCloseTo(10_000, 6);
  });

  it('factors 1 (frozen value) with fewer than 2 usable samples — legacy no-op', () => {
    const one = accOf({
      brokerValueBase: 10_000,
      brokerValueAt: NOW - DAY,
      calibHistory: [sample({ at: NOW - DAY, brokerValueBase: 10_000, predictedValueBase: 0 })],
    });
    // 30 days after the (single) sync: no drift learned → value stays frozen.
    expect(predictedBrokerValueBase(one, NOW - DAY + 30 * DAY, () => 1)).toBe(10_000);
    expect(predictedBrokerValueBase(accOf({ brokerValueBase: 10_000 }), NOW + 30 * DAY, () => 1)).toBe(10_000);
  });

  it('projects forward with learned drift (2 samples, +0.5%/day, 7 days out)', () => {
    const acc = accOf({
      brokerValueBase: 10_355.98, // = broker value at last sync
      calibHistory: driftHistory(0.005, 7),
    });
    const out = predictedBrokerValueBase(acc, NOW + 7 * DAY, () => 1);
    // last sync (NOW) + 7 more days of 0.5%/day → 10,355.98 * exp(0.035).
    expect(out).toBeCloseTo(10_355.98 * Math.exp(0.005 * 7), 2);
  });

  it('caps the correction at ±6% no matter the gap since last sync', () => {
    const acc = accOf({
      brokerValueBase: 10_000,
      calibHistory: driftHistory(0.005, 7),
    });
    // 400 days after last sync: raw = 0.005*92 = 0.46 → clamped to 0.06.
    const out = predictedBrokerValueBase(acc, NOW + 400 * DAY, () => 1)!;
    expect(out).toBeCloseTo(10_000 * Math.exp(0.06), 2);
    expect(out / 10_000).toBeLessThanOrEqual(Math.exp(0.06) + 1e-9);
  });

  it('skips intervals where the deposit changed (money in/out is not drift)', () => {
    const at0 = NOW - 7 * DAY;
    const acc = accOf({
      brokerValueBase: 15_000,
      calibHistory: [
        sample({ at: at0, brokerValueBase: 10_000, predictedValueBase: 10_000, depositBase: 10_000 }),
        sample({ at: NOW, brokerValueBase: 15_000, predictedValueBase: 10_000, depositBase: 15_000 }),
      ],
    });
    // Different deposits → interval discarded → factor 1 → frozen value.
    expect(predictedBrokerValueBase(acc, NOW + 7 * DAY, () => 1)).toBe(15_000);
  });

  it('still compounds annual yield + FX (drift multiplies, not replaces)', () => {
    const acc = accOf({
      brokerValueBase: 10_000,
      brokerValueAt: NOW,
      brokerCurrency: 'USD',
      brokerRefFxRate: 4,
      annualYieldPct: 3.4,
      calibHistory: driftHistory(0.005, 7),
    });
    const at7 = NOW + 7 * DAY; // 7 days: raw drift 0.035 < 0.06 cap → unclamped
    const frozen = effectiveBrokerValueBase(acc, at7, () => 4.12)!; // yield + FX, no drift
    const out = predictedBrokerValueBase(acc, at7, () => 4.12)!;
    expect(out).toBeCloseTo(frozen * Math.exp(0.005 * 7), 2);
  });
});

describe('portfolioPnl (prediction integration)', () => {
  it('uses the predicted broker value for broker-pinned accounts (7-day gap)', () => {
    const acc = accOf({
      id: 'acc-1',
      initialDepositBase: 6_000,
      brokerValueBase: 10_355.98,
      calibHistory: driftHistory(0.005, 7),
    });
    const summary = fakeSummary([{ id: 'acc-1', value: 39_643.51, cost: 0 }]);
    const pnl = portfolioPnl(summary, [acc], [], { now: NOW + 7 * DAY });
    const line = pnl.accounts.find((l) => l.account.id === 'acc-1')!;
    const expected = 10_355.98 * Math.exp(0.005 * 7);
    expect(line.valueBase).toBeCloseTo(expected, 2);
    expect(pnl.totalPnlBase).toBeCloseTo(expected - 6_000, 2);
  });

  it('legacy vault (no calibHistory) keeps the exact frozen behaviour', () => {
    const acc = accOf({
      id: 'acc-1',
      initialDepositBase: 6_000,
      brokerValueBase: 37_827.57,
    });
    const summary = fakeSummary([{ id: 'acc-1', value: 39_643.51, cost: 0 }]);
    const pnl = portfolioPnl(summary, [acc], [], { now: NOW + 90 * DAY });
    expect(pnl.accounts[0].valueBase).toBe(37_827.57);
    expect(pnl.totalPnlBase).toBeCloseTo(37_827.57 - 6_000, 4);
  });

  it('empty-account guard: stale broker value + history still yields 0 (no ghost)', () => {
    const acc = accOf({
      id: 'acc-empty',
      initialDepositBase: 25_000,
      brokerValueBase: 47_148.78,
      calibHistory: driftHistory(0.005, 7),
    });
    const summary = fakeSummary([{ id: 'acc-empty', value: 0, cost: 0 }]);
    const pnl = portfolioPnl(summary, [acc], [], { now: NOW + 30 * DAY });
    expect(pnl.totalValueBase).toBe(0);
    expect(pnl.totalPnlBase).toBeNull();
    expect(pnl.accounts[0].valueBase).toBe(0);
    expect(pnl.accounts[0].pnlBase).toBeNull();
  });
});
