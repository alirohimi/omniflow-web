// ============================================================================
// OmniFlow — AI Vision Broker / StashAway Screenshot Sync (ai/brokerSync.ts).
//
// Sends a screenshot from StashAway / Moomoo / HATA / broker app to the active
// vision-capable LLM (Gemini / adaCode / OpenAI) and extracts per-account
// Current Value, Profit/Loss, Annual Yield (% p.a.), and Currency so the
// user can calibrate & sync all accounts in one tap without typing manually.
// ============================================================================

import { callLLM, type LLMConfig } from './categorize';

export interface ParsedBrokerAccountRow {
  matchedAccountId: string | null;
  matchedAccountName: string;
  extractedName: string;
  currentValueBase: number;
  pnlBase: number | null;
  annualYieldPct: number | null;
  currency: string;
}

const STOP_WORDS = new Set(['months', 'month', 'emergency', 'funds', 'fund', 'account', 'portfolio', 'portofolio', 'stashaway']);

function scoreNameMatch(extracted: string, candidate: string): number {
  const a = extracted.toLowerCase().trim();
  const b = candidate.toLowerCase().trim();
  if (!a || !b) return 0;
  if (a === b) return 100;
  if (b.includes(a) || a.includes(b)) return 80;
  const tokA = a.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  const tokB = b.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  let score = 0;
  for (const t of tokA) {
    if (tokB.includes(t)) score += STOP_WORDS.has(t) ? 5 : 25;
  }
  // Special domain hints for common StashAway nicknames
  if ((a.includes('3.40') || a.includes('simple')) && b.includes('simple')) score += 40;
  if ((a.includes('usd') && a.includes('cash')) && (b.includes('usd') && b.includes('yield'))) score += 45;
  if ((a.includes('monthly')) && (b.includes('monthly'))) score += 45;
  if (a.includes('4') && b.includes('simple')) score += 15;
  if (a.includes('2') && b.includes('usd')) score += 15;
  return score;
}

export function matchBrokerAccount<T extends { id: string; platformName: string }>(
  extractedName: string,
  accounts: T[],
): T | null {
  let best: T | null = null;
  let bestScore = 0;
  for (const acc of accounts) {
    const s = scoreNameMatch(extractedName, acc.platformName);
    if (s > bestScore) {
      bestScore = s;
      best = acc;
    }
  }
  return bestScore >= 20 ? best : null;
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const m = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return m ? m[1].trim() : trimmed;
}

export async function parseBrokerScreenshot(
  cfg: LLMConfig,
  imageDataUrl: string,
  accounts: Array<{ id: string; platformName: string }>,
  baseCurrency: string,
): Promise<ParsedBrokerAccountRow[]> {
  const accountList = accounts.map((a) => `- "${a.platformName}"`).join('\n');
  const sys =
    'You extract structured portfolio balances from brokerage app screenshots (e.g. StashAway, HATA, IBKR). Return strict JSON only.';
  const prompt = [
    `Extract every portfolio/account card visible in this screenshot. Base display currency is ${baseCurrency}.`,
    accountList ? `Known OmniFlow accounts:\n${accountList}` : '',
    'Return ONLY JSON matching this exact shape:',
    '{"accounts":[{"accountName":"exact label on screen","matchedKnownName":"closest name from Known OmniFlow accounts or empty string","currentValueBase":47171.40,"pnlBase":-2151.99,"annualYieldPct":3.40,"currency":"MYR"}]}',
    'Rules:',
    '- Preserve negative sign on negative P&L (e.g. -RM2,151.99 -> -2151.99, +RM1,208.16 -> 1208.16).',
    '- If an annual yield rate like "3.40% p.a." is shown for a portfolio, put 3.40 in annualYieldPct; otherwise null.',
    '- Use "USD" in currency if the portfolio is USD Cash Yield / USD-denominated cash fund, else "MYR" (or displayed currency).',
    '- Do NOT include total/header summary numbers (like overall RM78,852.36) as an account row.',
  ]
    .filter(Boolean)
    .join('\n');

  const raw = await callLLM(cfg, sys, prompt, [imageDataUrl], true, 700);
  const cleaned = stripJsonFences(raw);
  const parsed = JSON.parse(cleaned) as { accounts?: unknown[] };
  if (!parsed || !Array.isArray(parsed.accounts)) return [];

  const out: ParsedBrokerAccountRow[] = [];
  for (const item of parsed.accounts) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const val = typeof r.currentValueBase === 'number' ? r.currentValueBase : Number(r.currentValueBase);
    if (!Number.isFinite(val) || val <= 0) continue;
    const rawName = String(r.accountName ?? '').trim();
    const hintName = String(r.matchedKnownName ?? '').trim();
    const matched =
      (hintName ? accounts.find((a) => a.platformName.toLowerCase() === hintName.toLowerCase()) : null) ??
      matchBrokerAccount(hintName || rawName, accounts) ??
      matchBrokerAccount(rawName, accounts);
    const pnlRaw = r.pnlBase == null ? null : Number(r.pnlBase);
    const yieldRaw = r.annualYieldPct == null ? null : Number(r.annualYieldPct);
    const cur = typeof r.currency === 'string' && r.currency.trim() ? r.currency.trim().toUpperCase() : baseCurrency;
    out.push({
      matchedAccountId: matched?.id ?? null,
      matchedAccountName: matched?.platformName ?? rawName,
      extractedName: rawName,
      currentValueBase: Math.round(val * 100) / 100,
      pnlBase: pnlRaw != null && Number.isFinite(pnlRaw) ? Math.round(pnlRaw * 100) / 100 : null,
      annualYieldPct: yieldRaw != null && Number.isFinite(yieldRaw) && yieldRaw > 0 ? yieldRaw : null,
      currency: cur,
    });
  }
  return out;
}
