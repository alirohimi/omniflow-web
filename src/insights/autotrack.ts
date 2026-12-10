// ============================================================================
// OmniFlow — StashAway auto-track calibration memory (insights/autotrack.ts).
//
// The robo auto-tracker pins `refPrice` at each sync so the tracked value
// matches the broker 1:1 on THAT day, then scales with live ticker + FX
// moves. Between syncs the tracker can drift from the broker's own daily
// fund NAV (index-tracking error, fees, small FX-model differences), so the
// tracked P&L slowly wanders off the number the user sees in StashAway.
//
// Fix: remember every synced value together with what the tracker PREDICTED
// at that same moment. Each consecutive pair measures one interval of drift:
//     drift = (broker growth) / (tracker growth)  over the interval
// The median per-day log-drift becomes a forward correction applied in
// buildPortfolio — so the more values the user feeds in, the tighter the
// tracker hugs the broker. ONE sample = no correction (exact 1:1 matching,
// same behaviour as the original one-shot calibration).
//
// Robustness ("minimal error" guarantees):
//   * intervals where the net deposit changed are skipped (money in/out is
//     not drift), as are intervals where the prediction was unknown;
//   * per-day drift is clamped to ±0.5%/day and any single interval with an
//     implausible jump is discarded as a typo/market shock;
//   * the median (not the mean) rejects one bad interval out of many;
//   * the final correction factor is capped at ±6% so it can never distort
//     the portfolio hero total.
// ============================================================================

import type { AutoTrackSample } from '../domain/types';

/** History cap: 24 samples (~3+ weeks of daily syncs) keeps vault blobs small. */
export const AUTOTRACK_MAX_SAMPLES = 24;

/** Append a calibration sample. Same-UTC-day samples replace (re-syncing the
 *  same day updates, not duplicates); sorted by time; capped at the tail. */
export function recordAutoTrackSample(
  history: AutoTrackSample[] | undefined,
  sample: AutoTrackSample,
): AutoTrackSample[] {
  if (!Number.isFinite(sample.at) || sample.at <= 0) return history ?? [];
  if (!(sample.brokerValueBase > 0)) return history ?? [];
  const dayKey = (t: number) => Math.floor(t / 86_400_000);
  const kept = (history ?? [])
    .filter((s) => s && Number.isFinite(s.at) && s.at > 0 && Number.isFinite(s.brokerValueBase) && s.brokerValueBase > 0)
    .filter((s) => dayKey(s.at) !== dayKey(sample.at));
  kept.push({
    at: sample.at,
    brokerValueBase: sample.brokerValueBase,
    predictedValueBase: Number.isFinite(sample.predictedValueBase) && sample.predictedValueBase > 0 ? sample.predictedValueBase : 0,
    depositBase: Number.isFinite(sample.depositBase) && sample.depositBase > 0 ? sample.depositBase : 0,
  });
  kept.sort((a, b) => a.at - b.at);
  return kept.slice(-AUTOTRACK_MAX_SAMPLES);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return NaN;
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

export interface AutoTrackDrift {
  /** Multiply the live-tracked value by this to land closer to the broker.
   *  Exactly 1 when unknown (fewer than 2 usable samples). */
  factor: number;
  /** Median per-day log drift used to build the factor (0 when unknown). */
  perDayLogDrift: number;
  /** Number of interval measurements that survived the guards. */
  intervals: number;
}

const MAX_PER_DAY_LOG_DRIFT = 0.005;   // 0.5%/day — beyond this is deposits/typos, not drift
const MAX_TOTAL_LOG_FACTOR = 0.06;     // the correction never bends the value more than ±6%
const MAX_INTERVAL_DAYS = 92;          // a quarter-old interval is too stale to be informative
const MAX_INTERVAL_LOG_DRIFT = 0.5;    // one interval moving >~65% is a shock, not drift

/**
 * Estimate the tracker's systematic drift vs. the broker and return the
 * forward correction factor to apply today.
 *
 * Pure & stateless: takes the account's `calibHistory` and "now" so it is
 * trivially unit-testable. Fewer than 2 usable samples → factor 1 (one
 * input still gives exact 1:1 matching, no correction).
 */
export function autoTrackDrift(
  history: AutoTrackSample[] | undefined,
  nowMs: number,
): AutoTrackDrift {
  const samples = (history ?? [])
    .filter((s) =>
      s && Number.isFinite(s.at) && s.at > 0 &&
      Number.isFinite(s.brokerValueBase) && s.brokerValueBase > 0,
    )
    .sort((a, b) => a.at - b.at);

  const perDayLogDrifts: number[] = [];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    // The prediction must be known at BOTH ends to measure tracker growth.
    if (!(a.predictedValueBase > 0) || !(b.predictedValueBase > 0)) continue;
    // Money moved in/out during the interval → ratio is polluted, skip.
    if (!(a.depositBase > 0) || a.depositBase !== b.depositBase) continue;
    const days = (b.at - a.at) / 86_400_000;
    if (days < 0.5 || days > MAX_INTERVAL_DAYS) continue;
    // drift = broker growth ÷ tracker growth over the same interval.
    const drift =
      (b.brokerValueBase / a.brokerValueBase) /
      (b.predictedValueBase / a.predictedValueBase);
    const logDrift = Math.log(drift);
    if (!Number.isFinite(logDrift) || Math.abs(logDrift) > MAX_INTERVAL_LOG_DRIFT) continue;
    perDayLogDrifts.push(
      Math.max(-MAX_PER_DAY_LOG_DRIFT, Math.min(MAX_PER_DAY_LOG_DRIFT, logDrift / days)),
    );
  }

  if (perDayLogDrifts.length === 0) return { factor: 1, perDayLogDrift: 0, intervals: 0 };

  const mu = median(perDayLogDrifts);
  const last = samples[samples.length - 1];
  const daysSince = Math.max(0, (nowMs - last.at) / 86_400_000);
  const raw = mu * Math.min(daysSince, MAX_INTERVAL_DAYS);
  const clamped = Math.max(-MAX_TOTAL_LOG_FACTOR, Math.min(MAX_TOTAL_LOG_FACTOR, raw));
  return {
    factor: Math.exp(clamped),
    perDayLogDrift: mu,
    intervals: perDayLogDrifts.length,
  };
}

// ---------------------------------------------------------------------------
// Input sanity check — "minimal error" guard at the moment the user types a
// value. Compares the entered broker value against the tracker's current
// prediction so typos/stale screenshots are flagged BEFORE they are baked
// into the calibration.// ---------------------------------------------------------------------------

export const CALIBRATION_REVIEW_THRESHOLD_PCT = 15;

export interface CalibrationSanity {
  deviationPct: number;
  verdict: 'ok' | 'review';
}

export function calibrationSanity(
  brokerValueBase: number,
  predictedValueBase: number,
): CalibrationSanity {
  if (!(predictedValueBase > 0) || !(brokerValueBase > 0)) {
    return { deviationPct: 0, verdict: 'ok' };
  }
  const deviationPct = (Math.abs(brokerValueBase - predictedValueBase) / predictedValueBase) * 100;
  return {
    deviationPct,
    verdict: deviationPct <= CALIBRATION_REVIEW_THRESHOLD_PCT ? 'ok' : 'review',
  };
}
