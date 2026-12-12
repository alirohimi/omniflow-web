// ============================================================================
// OmniFlow — auto-invest settlement + portfolio P&L engine (pure, offline).
//
// Two jobs:
//   1. `dueAutoInvests` / `advanceNextDue` — which standing plans owe a
//      contribution right now, and how to push their nextDue forward by one
//      period after a cycle is settled (catch-up caps at one cycle, so a long
//      offline gap never multi-logs; the plan keeps its cadence).
//   2. `portfolioPnl` — the user-facing "did my money grow?" answer: total
//      live value vs total recorded invested capital (manual initial
//      deposits + the contribution ledger), with per-account detail.
// ============================================================================

import type {
  AutoInvest,
  AutoInvestPeriod,
  Contribution,
  InvestmentAccount,
} from '../domain/types';
import type { AccountLine, PortfolioSummary } from '../ai/portfolio';
import { autoTrackDrift } from './autotrack';

const PERIOD_MS: Record<AutoInvestPeriod, number> = {
  weekly: 7 * 86_400_000,
  monthly: 30.4 * 86_400_000,
  quarterly: 91.3 * 86_400_000,
  yearly: 365.25 * 86_400_000,
};

/** Active plans whose next cycle is due now or overdue (oldest first). */
export function dueAutoInvests(plans: AutoInvest[], now: number): AutoInvest[] {
  // A cycle is "due" when its nextDue is in the past, or when it lands today
  // (any hour) — i.e. due at 00:00 of nextDue's calendar day.
  const dayStart = (ms: number) => {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  return plans
    .filter((p) => p.active !== false)
    .filter((p) => dayStart(p.nextDue) <= dayStart(now))
    .sort((a, b) => a.nextDue - b.nextDue);
}

/** Advance a settled plan's nextDue by one period.
 *  Catch-up cap: if the app was closed for several cycles, only ONE cycle
 *  advances past `now` — never log N contributions for N missed months.
 *  (If nextDue+period is still in the past, we jump to the FIRST cycle that
 *  lands at/after `now`, i.e. we catch up but only settle one contribution
 *  per app-load, and the *next* app load settles the one after that.) */
export function advanceNextDue(plan: AutoInvest, now: number): number {
  const step = PERIOD_MS[plan.period];
  if (!Number.isFinite(step) || step <= 0) return plan.nextDue + step || now + step;
  let next = plan.nextDue + step;
  // Jump by full steps until we're just past `now` — at most one "catch-up"
  // per load, so the plan keeps its cadence without multiplying entries.
  while (next <= now) next += step;
  return next;
}

/** How many full periods between `from` and `to` (for display "x cycles overdue"). */
export function periodsBetween(period: AutoInvestPeriod, from: number, to: number): number {
  const step = PERIOD_MS[period];
  if (to <= from || !Number.isFinite(step)) return 0;
  return Math.min(99, Math.floor((to - from) / step));
}

export interface PnlAccount {
  account: InvestmentAccount;
  valueBase: number;
  capitalBase: number;
  pnlBase: number | null;
  returnPct: number | null;
  /** P&L measured against this account's own cost basis (sum of holdings'
   *  entry costs) — shows each account's gain/loss separately. */
  costBase: number;
  costPnlBase: number | null;
  costReturnPct: number | null;
}

export interface PortfolioPnl {
  totalValueBase: number;
  totalCapitalBase: number;
  totalPnlBase: number | null;
  totalReturnPct: number | null;
  /** P&L against TOTAL COST BASIS (sum of every holding's entry cost) — the
   *  number that matches a broker like StashAway 1:1 (total value − total
   *  invested cost, across all purchases). Primary "am I up or down?" figure. */
  totalCostBase: number;
  totalCostPnlBase: number | null;
  totalCostReturnPct: number | null;
  /** Accounts that have any recorded capital (manual or via contributions). */
  accounts: PnlAccount[];
  /** Count of accounts still missing a recorded initial balance. */
  missingCapitalCount: number;
  /** Count of accounts with live value but no entry cost recorded — these
   *  drag the cost-basis P&L toward 0 and are the usual cause of a false
   *  "breakeven" reading. */
  missingCostBasisCount: number;
}

/**
 * Aggregate P&L: live value (from the portfolio summary) vs total recorded
 * invested capital. `initialDepositBase` is cumulative — it holds the user's
 *  manually-recorded starting balance AND every settled contribution (the
 *  store bumps it on each addContribution), so the ledger never double-counts.
 *
 *  Live quote is the single source of truth for account value. The previous
 *  brokerValueBase override (a manual pasted number) was removed because it
 *  could silently mask a real loss by overriding the live value.
 */
/** Effective broker-synced value for an account, compounding any recorded
 *  annual yield (e.g. StashAway Simple 3.40% p.a.) daily from `brokerValueAt`
 *  and scaling by live FX when `brokerCurrency` differs from base.
 *
 *  `driftFactor` (default 1) multiplies in the learned auto-track drift —
 *  how much faster/slower the broker's own NAV moves vs. our live-ticker
 *  model, measured from the account's sync history. See
 *  `predictedBrokerValueBase` for the drift-enabled variant. */
export function effectiveBrokerValueBase(
  acc: InvestmentAccount,
  now: number = Date.now(),
  rateToBase?: (currency: string) => number,
  driftFactor = 1,
): number | null {
  const baseVal = acc.brokerValueBase;
  if (!(typeof baseVal === 'number' && Number.isFinite(baseVal) && baseVal > 0)) return null;
  let factor = 1;
  if (
    typeof acc.annualYieldPct === 'number' &&
    Number.isFinite(acc.annualYieldPct) &&
    acc.annualYieldPct > 0 &&
    typeof acc.brokerValueAt === 'number' &&
    Number.isFinite(acc.brokerValueAt) &&
    acc.brokerValueAt > 0
  ) {
    const elapsedDays = Math.max(0, (now - acc.brokerValueAt) / 86_400_000);
    factor *= Math.pow(1 + acc.annualYieldPct / 100, elapsedDays / 365);
  }
  if (
    acc.brokerCurrency &&
    rateToBase &&
    typeof acc.brokerRefFxRate === 'number' &&
    Number.isFinite(acc.brokerRefFxRate) &&
    acc.brokerRefFxRate > 0
  ) {
    const curFx = rateToBase(acc.brokerCurrency);
    if (Number.isFinite(curFx) && curFx > 0) {
      factor *= curFx / acc.brokerRefFxRate;
    }
  }
  // Learned drift: multiplicative, guarded exactly like the other terms — a
  // missing/NaN/stale factor degrades to the frozen value, never breaks it.
  if (typeof driftFactor === 'number' && Number.isFinite(driftFactor) && driftFactor > 0) {
    factor *= driftFactor;
  }
  return baseVal * factor;
}

/**
 * The broker value projected FORWARD to `now` using the account's learned
 * auto-track drift — the "auto-predict" path. A StashAway account that was
 * synced days ago would otherwise report a FROZEN number while the broker's
 * own NAV keeps moving; the learned median per-day drift (from
 * `calibHistory`, clamped in autotrack) closes that gap without needing the
 * user to re-paste the value daily.
 *
 * Guarantees:
 *  * no `calibHistory` / <2 usable samples → factor 1 (legacy frozen
 *    behaviour, byte-identical to `effectiveBrokerValueBase`);
 *  * caps inherited from autoTrackDrift: ±0.5%/day, ±6% total, frozen past
 *    92 days without a sync;
 *  * deposit changes between syncs void the interval (money in/out is not
 *    drift) — projection still anchors on the last sync value. */
export function predictedBrokerValueBase(
  acc: InvestmentAccount,
  now: number = Date.now(),
  rateToBase?: (currency: string) => number,
): number | null {
  if (!(typeof acc.brokerValueBase === 'number' && Number.isFinite(acc.brokerValueBase) && acc.brokerValueBase > 0)) {
    return null;
  }
  const drift = autoTrackDrift(acc.calibHistory, now);
  return effectiveBrokerValueBase(acc, now, rateToBase, drift.factor);
}

export function portfolioPnl(
  summary: PortfolioSummary,
  accounts: InvestmentAccount[],
  contributions: Contribution[],
  options?: { now?: number; rateToBase?: (currency: string) => number },
): PortfolioPnl {
  const now = options?.now ?? Date.now();
  // Per-account capital from contributions only matters for accounts whose
  // manual initialDepositBase is missing but who received settled cycles.
  const capFromContribs = new Map<string, number>();
  for (const c of contributions ?? []) {
    if (!Number.isFinite(c.amountBase)) continue;
    capFromContribs.set(c.accountId, (capFromContribs.get(c.accountId) ?? 0) + c.amountBase);
  }

  // Capital is read from the vault's `accounts` array (source of truth), not
  // from the summary's account objects — so the P&L is always measured
  // against the current vault state even if the summary was built earlier.
  const accById = new Map<string, InvestmentAccount>();
  for (const a of accounts ?? []) accById.set(a.id, a);

  const lines: PnlAccount[] = (summary?.byAccount ?? []).map((l: AccountLine) => {
    const acc = accById.get(l.account.id) ?? l.account;
    // Live quote is the source of truth for the account value, UNLESS the
    // user has recorded the broker's own current value for this account
    // (brokerValueBase). The broker value is authoritative: it matches the
    // app the user actually reconciles against (StashAway), and it stays
    // exact even when our live quote / FX rate / fund-NAV prices drift.
    const quoteValue = Number.isFinite(l.valueBase) ? l.valueBase : 0;
    // An account with zero holdings AND zero live quote value has no active
    // assets — a leftover brokerValueBase or initialDepositBase must NOT
    // conjure up a ghost portfolio value (or a fake -100% loss) after the
    // user deleted all holdings. Note: unit-test fakeSummary fixtures pass
    // lines: [] with valueBase > 0, so checking BOTH keeps those working.
    const hasAssets = (l.lines?.length ?? 0) > 0 || quoteValue > 0;
    // Predicted = broker value at last sync, projected forward by the learned
    // auto-track drift (factor 1 when no usable history → legacy frozen value,
    // so old vaults are byte-identical). null → fall back to the live quote.
    const brokerValue = hasAssets ? predictedBrokerValueBase(acc, now, options?.rateToBase) : null;
    const valueBase = hasAssets ? (brokerValue ?? quoteValue) : 0;
    let capitalBase =
      Number.isFinite(acc.initialDepositBase) && (acc.initialDepositBase ?? 0) > 0
        ? acc.initialDepositBase!
        : 0;
    // Fall back to the ledger when no manual balance was recorded.
    if (capitalBase === 0) capitalBase = capFromContribs.get(acc.id) ?? 0;
    const hasCapital = hasAssets && capitalBase > 0;
    // Per-account P&L is measured against the same total cost basis the
    // summary computes, so each account shows its own gain/loss — a user
    // with StashAway down and a 401k up sees both, not a blended 0.00%.
    const accCost = Number.isFinite(l.costBase) ? l.costBase : 0;
    const hasCost = hasAssets && accCost > 0;
    const costPnlBase = hasCost ? valueBase - accCost : null;
    const costReturnPct = hasCost ? ((valueBase - accCost) / accCost) * 100 : null;
    return {
      account: acc,
      valueBase,
      capitalBase,
      pnlBase: hasCapital ? valueBase - capitalBase : null,
      returnPct: hasCapital ? ((valueBase - capitalBase) / capitalBase) * 100 : null,
      costBase: accCost,
      costPnlBase,
      costReturnPct,
    };
  });

  // Aggregate totals EXCLUDE sub-view accounts (sleeves already contained in
  // another account, e.g. StashAway "Monthly" inside "Simple"). They still
  // appear in `lines` for the per-account display, but summing them again
  // double-counts the money and inflates the hero total.
  const countable = lines.filter((l) => !l.account.isSubView);
  const withCapital = countable.filter((l) => l.pnlBase != null);
  const totalValueBase = withCapital.length > 0
    ? withCapital.reduce((s, l) => s + l.valueBase, 0)
    : 0;
  const totalCapitalBase = withCapital.reduce((s, l) => s + l.capitalBase, 0);
  const totalPnlBase = totalCapitalBase > 0 ? totalValueBase - totalCapitalBase : null;
  const totalReturnPct = totalCapitalBase > 0 ? (totalPnlBase! / totalCapitalBase) * 100 : null;
  const missingCapitalCount = countable.filter((l) => l.pnlBase == null && l.valueBase > 0).length;

  // P&L against TOTAL COST BASIS — matches a broker (StashAway) 1:1: total
  // value minus the sum of every holding's entry cost. This is the
  // FALLBACK figure, shown only when no account has a recorded initial
  // deposit / broker value. `summary` carries totalCostBase + totalValueBase
  // across ALL holdings. Where the user has set a broker value per account,
  // the primary P&L (totalPnlBase above) already uses it, so this fallback
  // rarely renders.
  const totalCostBase = Number.isFinite(summary.totalCostBase) ? summary.totalCostBase : 0;
  const costValueBase = Number.isFinite(summary.totalValueBase) ? summary.totalValueBase : 0;
  const totalCostPnlBase = totalCostBase > 0 ? costValueBase - totalCostBase : null;
  const totalCostReturnPct = totalCostBase > 0 ? (costValueBase - totalCostBase) / totalCostBase * 100 : null;
  const missingCostBasisCount = countable.filter((l) => l.costBase <= 0 && l.valueBase > 0).length;

  return {
    totalValueBase,
    totalCapitalBase,
    totalPnlBase,
    totalReturnPct,
    totalCostBase,
    totalCostPnlBase,
    totalCostReturnPct,
    accounts: lines,
    missingCapitalCount,
    missingCostBasisCount,
  };
}

/** Total per-period amount of active plans (for the "investing $X/mo" display). */
export function autoInvestMonthlyTotal(plans: AutoInvest[]): number {
  let total = 0;
  for (const p of plans ?? []) {
    if (p.active === false) continue;
    if (!Number.isFinite(p.baseAmount)) continue;
    const factor =
      p.period === 'weekly' ? 4.345 : p.period === 'monthly' ? 1
        : p.period === 'quarterly' ? 1 / 3 : p.period === 'yearly' ? 1 / 12 : 1;
    total += p.baseAmount * factor;
  }
  return Number.isFinite(total) ? total : 0;
}
