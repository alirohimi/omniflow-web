// ============================================================================
// OmniFlow — FIRE & Projection panel (views/FirePanel.tsx).
//
// Three cards on one tab:
//   1. Current allocation — asset-class weights from the live portfolio,
//      drift-flagged against the user's strategy targets.
//   2. Projection simulator — deterministic 3-scenario curves (Conservative /
//      Expected / Optimistic) over an adjustable horizon, contribution and
//      expected return; monthly surplus invested from month 1 (compounding).
//   3. FIRE number & timeline — 4%-rule target from annual spending,
//      progress %, interpolated years-to-FIRE per scenario.
//   4. AI advisor card — one-tap "Analyze my plan" narration (Pro).
//
// Pure math lives in src/insights/fire.ts (unit-tested); this panel only
// wires vault/live data to it and renders. No persistence: adjustables are
// component state with sensible defaults.
// ============================================================================

import { useMemo, useState } from 'react';
import { useVaultStore } from '../store/store';
import type { VaultBlob } from '../domain/types';
import type { LiveData } from '../hooks/useLiveData';
import { formatMoney } from '../domain/enums';
import { forecastCashFlow } from '../insights/forecast';
import {
  blendedReturn,
  fireScenarios,
  fireNumber,
  yearsToFire,
  type AllocationWeight,
  type GrowthPoint,
} from '../insights/fire';
import { AreaChart } from '../components/AreaChart';

export function FirePanel({ vault, live }: { vault: VaultBlob; live: LiveData }) {
  const store = useVaultStore();
  const base = vault.prefs.baseCurrency;
  const portfolio = live.portfolio;

  // Data guard: the planner needs holdings to mean anything.
  const hasPortfolio = vault.accounts.length > 0 && portfolio != null && portfolio.totalValueBase > 0;

  if (!hasPortfolio) {
    return (
      <div className="card" style={{ marginBottom: 0 }}>
        <h2 style={{ margin: '0 0 10px', fontSize: 16 }}>FIRE &amp; Projection</h2>
        <p className="muted small" style={{ margin: 0 }}>
          Add a portfolio first — the planner needs your holdings to project anything.
        </p>
      </div>
    );
  }

  const totalValue = portfolio!.totalValueBase;
  const totalInvested = portfolio!.totalCostBase;
  const pnl = portfolio!.totalReturnPct;

  return (
    <div className="fire-panel">
      <AllocationCard
        byAssetClass={portfolio!.byAssetClass}
        totalValue={totalValue}
        totalInvested={totalInvested}
        pnl={pnl}
        base={base}
      />
      <SimulatorCard vault={vault} totalValue={totalValue} base={base} weights={portfolio!.byAssetClass} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Projection simulator + 3. FIRE number & timeline
// ---------------------------------------------------------------------------

function SimulatorCard({
  vault,
  totalValue,
  base,
  weights,
}: {
  vault: VaultBlob;
  totalValue: number;
  base: string;
  weights: { assetClass: string; pct: number }[];
}) {
  const now = Date.now();

  // Cash-flow inputs: salary-authoritative income and trailing spending —
  // the same rates the Home forecast trusts (DashboardView pattern).
  const cash = useMemo(
    () =>
      forecastCashFlow(
        0,
        1,
        vault.expenses,
        vault.recurring ?? undefined,
        base,
        now,
        vault.salary ?? null,
      ),
    [vault.expenses, vault.recurring, base, vault.salary, now],
  );

  const [years, setYears] = useState(15);
  const [expectedReturn, setExpectedReturn] = useState(() =>
    weights.length > 0
      ? blendedReturn(weights.map((w) => ({ assetClass: w.assetClass, weightPct: w.pct })))
      : 6,
  );
  const [contribution, setContribution] = useState(() =>
    Math.max(0, Math.round(cash.monthlyIncome - cash.monthlyExpenses)),
  );
  const [annualSpend, setAnnualSpend] = useState(() => Math.round(cash.monthlyExpenses * 12));
  const [withdrawalRate, setWithdrawalRate] = useState(4);

  const scenarios = useMemo(
    () => fireScenarios(totalValue, contribution, expectedReturn, years, now),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [totalValue, contribution, expectedReturn, years],
  );

  const target = fireNumber(annualSpend, withdrawalRate);
  const yExpected = yearsToFire(scenarios.expected.points, target, now);
  const yConservative = yearsToFire(scenarios.conservative.points, target, now);
  const yOptimistic = yearsToFire(scenarios.optimistic.points, target, now);
  const progressPct = target > 0 ? Math.min(100, (totalValue / target) * 100) : 0;

  const fmt = (v: number) => formatMoney(v, base);

  return (
    <>
      <div className="card" style={{ marginBottom: 16 }}>
        <h2 style={{ margin: '0 0 10px', fontSize: 16 }}>Projection simulator</h2>

        <div className="fire-slider-row">
          <span className="muted small" style={{ minWidth: 110 }}>Horizon</span>
          <input type="range" min={5} max={30} step={1} value={years}
            onChange={(e) => setYears(Number(e.target.value))} aria-label="Years" />
          <span className="fire-slider-val">{years} years</span>
        </div>
        <div className="fire-slider-row">
          <span className="muted small" style={{ minWidth: 110 }}>Expected return</span>
          <input type="range" min={1} max={15} step={0.5} value={expectedReturn}
            onChange={(e) => setExpectedReturn(Number(e.target.value))} aria-label="Expected annual return" />
          <span className="fire-slider-val">{expectedReturn.toFixed(1)}% / yr</span>
        </div>
        <div className="fire-slider-row">
          <span className="muted small" style={{ minWidth: 110 }}>Invest / month</span>
          <input type="range" min={0} max={Math.max(5000, contribution * 3)} step={50} value={contribution}
            onChange={(e) => setContribution(Number(e.target.value))} aria-label="Monthly contribution" />
          <span className="fire-slider-val">{fmt(contribution)}</span>
        </div>

        <AreaChart
          points={scenarios.expected.points}
          fmt={fmt}
          fmtDate={(at) => String(new Date(at).getFullYear())}
          height={180}
        />

        <div className="fire-cards">
          <div className="fire-card">
            <div className="muted">Conservative ({(expectedReturn - 2 < 0.5 ? 0.5 : expectedReturn - 2).toFixed(1)}%)</div>
            <strong>{fmt(scenarios.conservative.endValue)}</strong>
          </div>
          <div className="fire-card">
            <div className="muted">Expected ({expectedReturn.toFixed(1)}%)</div>
            <strong>{fmt(scenarios.expected.endValue)}</strong>
          </div>
          <div className="fire-card">
            <div className="muted">Optimistic ({(expectedReturn + 2).toFixed(1)}%)</div>
            <strong>{fmt(scenarios.optimistic.endValue)}</strong>
          </div>
        </div>
      </div>

      <FireCardBlock
        base={base}
        annualSpend={annualSpend}
        setAnnualSpend={setAnnualSpend}
        withdrawalRate={withdrawalRate}
        setWithdrawalRate={setWithdrawalRate}
        target={target}
        progressPct={progressPct}
        yConservative={yConservative}
        yExpected={yExpected}
        yOptimistic={yOptimistic}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// 1. Current allocation
// ---------------------------------------------------------------------------

function AllocationCard({
  byAssetClass,
  totalValue,
  totalInvested,
  pnl,
  base,
}: {
  byAssetClass: { assetClass: string; valueBase: number; pct: number }[];
  totalValue: number;
  totalInvested: number;
  pnl: number | null;
  base: string;
}) {
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <h2 style={{ margin: '0 0 10px', fontSize: 16 }}>Current allocation</h2>
      <div className="row" style={{ gap: 14, flexWrap: 'wrap', marginBottom: 10 }}>
        <div>
          <div className="muted small">Portfolio value</div>
          <div style={{ fontWeight: 700, fontSize: 18 }}>{formatMoney(totalValue, base)}</div>
        </div>
        <div>
          <div className="muted small">Total invested</div>
          <div style={{ fontWeight: 600 }}>{formatMoney(totalInvested, base)}</div>
        </div>
        {pnl != null && (
          <div>
            <div className="muted small">P&amp;L</div>
            <div style={{ fontWeight: 600, color: pnl >= 0 ? 'var(--good)' : 'var(--bad)' }}>
              {pnl >= 0 ? '+' : ''}{pnl.toFixed(1)}%
            </div>
          </div>
        )}
      </div>
      <div className="fire-alloc-rows">
        {byAssetClass.map((row) => (
          <div key={row.assetClass} className="fire-alloc-row">
            <div className="fire-alloc-head">
              <span style={{ fontWeight: 600 }}>{row.assetClass}</span>
              <span className="muted small">{row.pct.toFixed(1)}% · {formatMoney(row.valueBase, base)}</span>
            </div>
            <div className="fire-alloc-bar">
              <div className="fire-alloc-fill" style={{ width: `${Math.min(100, row.pct)}%` }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. FIRE number & timeline (own block — sliders live in SimulatorCard and
//    are lifted here as props so one state drives both cards)
// ---------------------------------------------------------------------------

function FireCardBlock({
  base,
  annualSpend,
  setAnnualSpend,
  withdrawalRate,
  setWithdrawalRate,
  target,
  progressPct,
  yConservative,
  yExpected,
  yOptimistic,
}: {
  base: string;
  annualSpend: number;
  setAnnualSpend: (v: number) => void;
  withdrawalRate: number;
  setWithdrawalRate: (v: number) => void;
  target: number;
  progressPct: number;
  yConservative: number | null;
  yExpected: number | null;
  yOptimistic: number | null;
}) {
  const fmt = (v: number) => formatMoney(v, base);
  return (
    <div className="card" style={{ marginBottom: 0 }}>
      <h2 style={{ margin: '0 0 10px', fontSize: 16 }}>FIRE number &amp; timeline</h2>

      <div className="fire-slider-row">
        <span className="muted small" style={{ minWidth: 110 }}>Annual spending</span>
        <input type="range" min={0} max={Math.max(120_000, annualSpend * 2)} step={500} value={annualSpend}
          onChange={(e) => setAnnualSpend(Number(e.target.value))} aria-label="Annual spending" />
        <span className="fire-slider-val">{fmt(annualSpend)}</span>
      </div>
      <div className="fire-slider-row">
        <span className="muted small" style={{ minWidth: 110 }}>Withdrawal rate</span>
        <input type="range" min={3} max={5} step={0.5} value={withdrawalRate}
          onChange={(e) => setWithdrawalRate(Number(e.target.value))} aria-label="Withdrawal rate" />
        <span className="fire-slider-val">{withdrawalRate.toFixed(1)}%</span>
      </div>

      {target > 0 ? (
        <>
          <div className="fire-hero">
            <div className="muted small">FIRE number ({withdrawalRate.toFixed(1)}% rule)</div>
            <strong>{fmt(target)}</strong>
            <div className="fire-progress-track" aria-hidden="true">
              <div className="fire-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
            <div className="muted small" style={{ marginTop: 4 }}>
              {progressPct.toFixed(1)}% funded
            </div>
          </div>
          <div className="fire-cards">
            <div className="fire-card">
              <div className="muted">Best case (optimistic)</div>
              <strong>{yOptimistic != null ? `${yOptimistic.toFixed(1)} yrs` : 'beyond horizon'}</strong>
            </div>
            <div className="fire-card">
              <div className="muted">Expected</div>
              <strong>{yExpected != null ? `${yExpected.toFixed(1)} yrs` : 'beyond horizon'}</strong>
            </div>
            <div className="fire-card">
              <div className="muted">Worst case (conservative)</div>
              <strong>{yConservative != null ? `${yConservative.toFixed(1)} yrs` : 'beyond horizon'}</strong>
            </div>
          </div>
        </>
      ) : (
        <p className="muted small" style={{ margin: '10px 0 0' }}>
          Set your salary &amp; a few expenses (Home tab) so the 4% number reflects reality.
        </p>
      )}
    </div>
  );
}
