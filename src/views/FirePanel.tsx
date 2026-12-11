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

import { useMemo } from 'react';
import { useVaultStore } from '../store/store';
import type { VaultBlob } from '../domain/types';
import type { LiveData } from '../hooks/useLiveData';
import { formatMoney } from '../domain/enums';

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
    </div>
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
