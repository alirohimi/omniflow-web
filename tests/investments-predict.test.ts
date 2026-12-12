// ============================================================================
// OmniFlow — Task 018: StashAway auto-prediction UI + sync wiring
// (source-reading convention, like investments-layout.test.ts).
//
// Pins the InvestmentsView contract that makes auto-prediction work end-to-end:
//   1. the fallback sync path (accounts that can't calibrate) records an
//      auto-track sample, so drift learning starts for EVERY synced account
//      — not just the ones that can calibrate;
//   2. unseeded non-par sleeves (refPrice ≤ 1, no live quote at sync time)
//      get a class reference price before calibration, so they're priced as
//      market — not silently as par cash (the "huge error" bug);
//   3. the displayed "now" numbers + cost-basis seed use the PREDICTED
//      broker value (learned drift), so the UI shows what P&L actually uses
//      (hero-consistency principle);
//   4. an "auto-predict" chip makes the prediction visible to the user,
//      replacing the daily re-paste ritual.
// ============================================================================

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(new URL(import.meta.url)));
const invSrc = readFileSync(join(here, '..', 'src', 'views', 'InvestmentsView.tsx'), 'utf8');

describe('InvestmentsView — auto-prediction sync wiring (Task 018)', () => {
  it('the fallback sync path records an auto-track sample (drift learns for every account)', () => {
    // Two recordAutoTrackSample calls already exist (sleeve-calib + navFactor
    // paths). The fallback branch — where uncalibratable accounts land —
    // must record a third one, early in the branch.
    expect(invSrc).toMatch(/if \(!didCalibrate\) \{[\s\S]{0,400}recordAutoTrackSample\(/);
    expect((invSrc.match(/recordAutoTrackSample\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it('heals unseeded sleeves with a class reference price before calibration', () => {
    // A non-par sleeve created offline (refPrice ≤ 1) with no live quote at
    // sync time must be priced via referencePriceFor (cached per asset
    // class), NOT treated as par cash by calibrateRoboSleeves.
    expect(invSrc).toContain('healUnseededSleeves');
    expect(invSrc).toMatch(/const healedRefs = await healUnseededSleeves\(/);
  });

  it('the cost-basis "Current value" seed + dep-modal "now" display use the predicted value', () => {
    // Both user-facing "what is it worth TODAY" numbers must equal what
    // portfolioPnl computes (predictedBrokerValueBase), so the P&L hero and
    // the per-account displays never disagree.
    expect(invSrc).toMatch(/const effBroker = predictedBrokerValueBase\(a, Date\.now\(\), rateFn\);/);
    expect(invSrc).toContain('formatMoney(predictedBrokerValueBase(');
  });

  it('shows an "auto-predict" chip with the learned per-day rate when 2+ usable samples exist', () => {
    expect(invSrc).toContain('auto-predict');
    // The chip rate comes from the drift estimate, not a hard-coded number.
    expect(invSrc).toMatch(/perDayLogDrift/);
  });
});
