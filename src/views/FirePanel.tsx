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
  buildFirePlanQuestion,
  capsuleSegments,
  fanPath,
  fanArea,
  fireScenarios,
  fireNumber,
  yearsToFire,
  clampNum,
  type AllocationWeight,
  type FireScenarios,
} from '../insights/fire';
import { AreaChart } from '../components/AreaChart';
import { coachAsk, type CoachContext } from '../ai/coach';
import Markdown from '../components/Markdown';
import { useToast } from '../components/Toast';

export function FirePanel({ vault, live }: { vault: VaultBlob; live: LiveData }) {
  const store = useVaultStore();
  const base = vault.prefs.baseCurrency;
  const portfolio = live.portfolio;
  const now = Date.now();

  // Cash-flow inputs: salary-authoritative income and trailing spending —
  // the same rates the Home forecast trusts (DashboardView pattern). Hooks
  // run unconditionally (before the data guard) per the rules of hooks.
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

  const weights: AllocationWeight[] = useMemo(
    () => (portfolio?.byAssetClass ?? []).map((row) => ({ assetClass: row.assetClass, weightPct: row.pct })),
    [portfolio],
  );

  // Simulator adjustables (component state only — no persistence). The
  // expected return is seeded ONCE from the user's actual allocation blend.
  const [years, setYears] = useState(15);
  const [expectedReturn, setExpectedReturn] = useState(() =>
    weights.length > 0 ? blendedReturn(weights) : 6,
  );
  const [contribution, setContribution] = useState(() =>
    Math.max(0, Math.round(cash.monthlyIncome - cash.monthlyExpenses)),
  );
  const [annualSpend, setAnnualSpend] = useState(() => Math.round(cash.monthlyExpenses * 12));
  const annualSpendFallback = useMemo(() => Math.round(cash.monthlyExpenses * 12), []);
  const [withdrawalRate, setWithdrawalRate] = useState(4);

  const totalValue = portfolio?.totalValueBase ?? 0;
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

  // Data guard: the planner needs holdings to mean anything.
  if (vault.accounts.length === 0 || portfolio == null || portfolio.totalValueBase <= 0) {
    return (
      <div className="card" style={{ marginBottom: 0 }}>
        <h2 style={{ margin: '0 0 10px', fontSize: 16 }}>FIRE &amp; Projection</h2>
        <p className="muted small" style={{ margin: 0 }}>
          Add a portfolio first — the planner needs your holdings to project anything.
        </p>
      </div>
    );
  }

  const totalInvested = portfolio.totalCostBase;
  const pnl = portfolio.totalReturnPct;

  return (
    <div className="fire-panel">
      <AllocationCard
        byAssetClass={portfolio.byAssetClass}
        holdings={vault.holdings}
        symbolValue={live.portfolio?.byAccount
          ?.flatMap((acc) => acc.lines.map((l) => ({ symbol: l.holding.symbol, value: l.valueBase })))
          .reduce<Record<string, number>>((map, { symbol, value }) => {
            map[symbol] = (map[symbol] ?? 0) + value;
            return map;
          }, {}) ?? {}}
        totalValue={totalValue}
        totalInvested={totalInvested}
        pnl={pnl}
        base={base}
      />
      <SimulatorCard
        base={base}
        years={years} setYears={setYears}
        expectedReturn={expectedReturn} setExpectedReturn={setExpectedReturn}
        contribution={contribution} setContribution={setContribution}
        scenarios={scenarios}
      />
      <FireCardBlock
        base={base}
        annualSpend={annualSpend} setAnnualSpend={setAnnualSpend}
        annualSpendFallback={annualSpendFallback}
        withdrawalRate={withdrawalRate} setWithdrawalRate={setWithdrawalRate}
        target={target}
        progressPct={progressPct}
        yConservative={yConservative}
        yExpected={yExpected}
        yOptimistic={yOptimistic}
        contribution={contribution}
      />
      <AiAdvisorCard
        vault={vault}
        live={live}
        base={base}
        totalValue={totalValue}
        weightsText={[...portfolio.byAssetClass]
          .sort((a, b) => b.pct - a.pct)
          .slice(0, 4)
          .map((row) => `${row.assetClass} ${row.pct.toFixed(0)}%`)
          .join(', ')}
        plan={{ contribution, expectedReturnPct: expectedReturn, years, annualSpend, withdrawalRatePct: withdrawalRate }}
        scenarios={scenarios}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4. AI advisor card — one-tap narration of the plan (Pro via llm-coach)
// ---------------------------------------------------------------------------

function AiAdvisorCard({
  vault,
  live,
  base,
  totalValue,
  weightsText,
  plan,
  scenarios,
}: {
  vault: VaultBlob;
  live: LiveData;
  base: string;
  totalValue: number;
  weightsText: string;
  plan: {
    contribution: number;
    expectedReturnPct: number;
    years: number;
    annualSpend: number;
    withdrawalRatePct: number;
  };
  scenarios: FireScenarios;
}) {
  const store = useVaultStore();
  const { toast } = useToast();
  const llmAllowed = store.entitlements.has('llm-coach');
  const [pending, setPending] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);

  // Same grounded context the coach uses (not the raw ledger).
  const ctx: CoachContext = useMemo(
    () => ({
      expenses: vault.expenses,
      accounts: vault.accounts,
      holdings: vault.holdings,
      quotes: live.quotes,
      prefs: vault.prefs,
      portfolio: live.portfolio,
      categories: store.categories,
      emergency: vault.emergency,
      fx: live.fx,
    }),
    [vault, live.quotes, live.portfolio, live.fx, store.categories],
  );

  const analyze = async () => {
    if (pending) return;
    setPending(true);
    try {
      // The question embeds the USER-S CONFIGURED sliders (years, contribution,
      // spend, withdrawal rate) via the tested builder — never hardcoded values.
      const question = buildFirePlanQuestion({
        fmt: (v: number) => formatMoney(v, base),
        totalValue,
        weightsText,
        contribution: plan.contribution,
        expectedReturnPct: plan.expectedReturnPct,
        years: plan.years,
        annualSpend: plan.annualSpend,
        withdrawalRatePct: plan.withdrawalRatePct,
        conservative: scenarios.conservative,
        expected: scenarios.expected,
        optimistic: scenarios.optimistic,
      });
      const thinking = (store.llmConfig?.thinking ?? 'medium') !== 'low';
      const ans = await coachAsk(question, ctx, store.llmConfig, [], [], thinking, undefined, { skipActionValidation: true });
      setAnswer(ans.text);
      if (ans.degraded) {
        toast('Advisor key call failed — answered with the on-device rule engine.', 'err');
      }
    } catch (e) {
      setAnswer(`I could not produce an answer just now (${e instanceof Error ? e.message : 'unknown error'}). Try again in a moment.`);
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="card" style={{ marginBottom: 0 }}>
      <h2 style={{ margin: '0 0 10px', fontSize: 16 }}>AI advisor</h2>
      {llmAllowed ? (
        <>
          <button type="button" className="btn sm" disabled={pending} onClick={() => void analyze()}>
            {pending ? 'Analyzing…' : 'Analyze my plan'}
          </button>
          {pending && (
            <div className="gem-thinking" style={{ marginTop: 8 }}>
              <span className="gem-dots" aria-hidden="true"><i /><i /><i /></span>
              <span>Reading your plan…</span>
            </div>
          )}
          {answer && (
            <div className="gem-ai-prose" style={{ marginTop: 10 }}>
              <Markdown text={answer} className="md" />
            </div>
          )}
        </>
      ) : (
        <>
          <p className="muted small" style={{ margin: '0 0 8px' }}>
            🔒 One-tap AI analysis of your allocation, projection and FIRE timeline.
          </p>
          <p className="muted small" style={{ margin: 0 }}>
            Upgrade to Pro in Settings to unlock the AI advisor.
          </p>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Projection simulator + 3. FIRE number & timeline
// ---------------------------------------------------------------------------

function SimulatorCard({
  base,
  years,
  setYears,
  expectedReturn,
  setExpectedReturn,
  contribution,
  setContribution,
  scenarios,
}: {
  base: string;
  years: number;
  setYears: (v: number) => void;
  expectedReturn: number;
  setExpectedReturn: (v: number) => void;
  contribution: number;
  setContribution: (v: number) => void;
  scenarios: FireScenarios;
}) {
  const fmt = (v: number) => formatMoney(v, base);

  return (
    <>
      <div className="card" style={{ marginBottom: 16 }}>
        <h2 style={{ margin: '0 0 10px', fontSize: 16 }}>Projection simulator</h2>

        <div className="fire-slider-row">
          <span className="muted small" style={{ minWidth: 110 }}>Horizon</span>
          <input type="number" inputMode="numeric" min={1} max={50} placeholder="15" value={years || ''}
            onChange={(e) => setYears(clampNum(e.target.value, 15, 1, 50))} aria-label="Years" className="fire-num-input" />
          <span className="muted small">years</span>
        </div>
        <div className="fire-slider-row">
          <span className="muted small" style={{ minWidth: 110 }}>Expected return</span>
          <input type="number" inputMode="decimal" min={0.5} max={30} step={0.5} placeholder="e.g. 7" value={expectedReturn || ''}
            onChange={(e) => setExpectedReturn(clampNum(e.target.value, 6, 0.5, 30))} aria-label="Expected annual return" className="fire-num-input" />
          <span className="muted small">% / yr</span>
        </div>
        <div className="fire-slider-row">
          <span className="muted small" style={{ minWidth: 110 }}>Invest / month</span>
          <input
            type="number"
            inputMode="decimal"
            min={0}
            step={50}
            value={contribution}
            onChange={(e) => setContribution(Math.max(0, Number(e.target.value) || 0))}
            aria-label="Monthly contribution"
            className="fire-num-input"
          />
        </div>

        <ScenarioFan scenarios={scenarios} base={base} years={years} />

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
    </>
  );
}

// ---------------------------------------------------------------------------
// 1. Current allocation
// ---------------------------------------------------------------------------

function AllocationCard({
  byAssetClass,
  holdings,
  symbolValue,
  totalValue,
  totalInvested,
  pnl,
  base,
}: {
  byAssetClass: { assetClass: string; valueBase: number; pct: number }[];
  holdings: { assetClass: string; symbol: string; valueBase?: number }[];
  /** holding symbol → base-currency value (from the live portfolio lines) —
   *  used to rank which symbols get shown when a class holds many. */
  symbolValue: Record<string, number>;
  totalValue: number;
  totalInvested: number;
  pnl: number | null;
  base: string;
}) {
  const segments = capsuleSegments(byAssetClass.map((row) => ({ assetClass: row.assetClass, weightPct: row.pct })));
  const symbolsFor = (assetClass: string): string => {
    // Rank by VALUE (not insertion order) so the biggest holdings are always
    // visible; truncate at 3 with a "+N" marker (CSPX-cut-off bug).
    const inClass = [...new Set(holdings.filter((h) => h.assetClass === assetClass).map((h) => h.symbol))];
    inClass.sort((a, b) => (symbolValue[b] ?? 0) - (symbolValue[a] ?? 0));
    if (inClass.length === 0) return '';
    const top = inClass.slice(0, 3).join(', ');
    return inClass.length > 3 ? `${top} +${inClass.length - 3}` : top;
  };

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <h2 style={{ margin: '0 0 10px', fontSize: 16 }}>Current allocation</h2>
      <div className="row" style={{ gap: 14, flexWrap: 'wrap', marginBottom: 12 }}>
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
      <div className="fire-capsule">
        {segments.map((seg) => (
          <div key={seg.assetClass} className="fire-capsule-seg" style={{ width: `${seg.pct}%`, background: `linear-gradient(90deg, ${seg.color}, ${seg.color}cc)` }}>
            {seg.pct >= 12 && <span>{Math.round(seg.pct)}%</span>}
          </div>
        ))}
      </div>
      <div className="fire-alloc-rows">
        {byAssetClass.map((row) => {
          const seg = segments.find((s) => s.assetClass === row.assetClass);
          const symbols = symbolsFor(row.assetClass);
          return (
            <div key={row.assetClass} className="fire-alloc-row">
              <div className="fire-alloc-head">
                <span style={{ fontWeight: 600 }}>
                  {seg && <span style={{ color: seg.color, marginRight: 6 }}>●</span>}
                  {row.assetClass}{symbols ? <span className="muted small"> · {symbols}</span> : null}
                </span>
                <span className="muted small">{row.pct.toFixed(1)}% · {formatMoney(row.valueBase, base)}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Scenario Fan — three labeled curves over a soft gradient (approved design)
// ---------------------------------------------------------------------------

function ScenarioFan({
  scenarios,
  base,
  years,
}: {
  scenarios: FireScenarios;
  base: string;
  years: number;
}) {
  const fmt = (v: number) => formatMoney(v, base);
  const W = 280;
  const H = 120;
  if (scenarios.expected.points.length < 2) {
    return <div className="placeholder" style={{ marginTop: 10 }}>Not enough data to draw a projection.</div>;
  }
  return (
    <div style={{ marginTop: 10 }}>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'auto' }} aria-label="Growth projection fan">
        <defs>
          <linearGradient id="fire-fan-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#6366f1" stopOpacity=".38" />
            <stop offset="1" stopColor="#6366f1" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={fanArea(scenarios.expected.points, W, H)} fill="url(#fire-fan-fill)" />
        <path d={fanPath(scenarios.conservative.points, W, H)} fill="none" stroke="#475569" strokeWidth="1.6" strokeDasharray="4 3" />
        <path d={fanPath(scenarios.expected.points, W, H)} fill="none" stroke="#818cf8" strokeWidth="2.5" />
        <path d={fanPath(scenarios.optimistic.points, W, H)} fill="none" stroke="#4ade80" strokeWidth="1.6" strokeDasharray="4 3" />
      </svg>
      <div className="fire-fan-legend">
        <span><i style={{ background: '#475569' }} /> Conservative · {fmt(scenarios.conservative.endValue)}</span>
        <span><i style={{ background: '#818cf8' }} /> Expected · {fmt(scenarios.expected.endValue)}</span>
        <span><i style={{ background: '#4ade80' }} /> Optimistic · {fmt(scenarios.optimistic.endValue)}</span>
      </div>
      <div className="muted small" style={{ marginTop: 4, paddingLeft: 2 }}>
        {years}-year horizon · monthly compounding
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
  annualSpendFallback,
  withdrawalRate,
  setWithdrawalRate,
  target,
  progressPct,
  yConservative,
  yExpected,
  yOptimistic,
  contribution,
}: {
  base: string;
  annualSpend: number;
  setAnnualSpend: (v: number) => void;
  annualSpendFallback: number;
  withdrawalRate: number;
  setWithdrawalRate: (v: number) => void;
  target: number;
  progressPct: number;
  yConservative: number | null;
  yExpected: number | null;
  yOptimistic: number | null;
  contribution: number;
}) {
  const fmt = (v: number) => formatMoney(v, base);
  return (
    <div className="card" style={{ marginBottom: 0 }}>
      <h2 style={{ margin: '0 0 10px', fontSize: 16 }}>FIRE number &amp; timeline</h2>

      <div className="fire-slider-row">
        <span className="muted small" style={{ minWidth: 110 }}>Annual spending</span>
        <input type="number" inputMode="decimal" min={0} step={500} placeholder="e.g. 48,000" value={annualSpend || ''}
          onChange={(e) => setAnnualSpend(clampNum(e.target.value, annualSpendFallback, 0, 5_000_000))} aria-label="Annual spending" className="fire-num-input" />
        <span className="muted small">/ yr</span>
      </div>
      <div className="fire-slider-row">
        <span className="muted small" style={{ minWidth: 110 }}>Withdrawal rate</span>
        <input type="number" inputMode="decimal" min={1} max={10} step={0.5} placeholder="4" value={withdrawalRate || ''}
          onChange={(e) => setWithdrawalRate(clampNum(e.target.value, 4, 1, 10))} aria-label="Withdrawal rate" className="fire-num-input" />
        <span className="muted small">%</span>
      </div>

      {target > 0 ? (
        <>
          <div className="fire-hero">
            <div className="fire-hero-label">FIRE NUMBER · {withdrawalRate.toFixed(1)}% RULE</div>
            <div className="fire-hero-number">{fmt(target)}</div>
            <div className="fire-progress-track" aria-hidden="true">
              <div className="fire-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
            <div className="fire-hero-sub">
              {progressPct.toFixed(1)}% funded
              {yExpected != null && <> · <b>~{yExpected.toFixed(1)} yrs</b> at {fmt(contribution)}/mo</>}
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
