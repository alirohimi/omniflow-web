// ============================================================================
// Settings — preferences, BYOK LLM keys, security, data, danger zone.
// ============================================================================

import { useEffect, useState } from 'react';
import { useVaultStore } from '../store/store';
import { useLiveData } from '../hooks/useLiveData';
import { useAuthStore } from '../auth/AuthProvider';
import { CURRENCIES } from '../domain/enums';
import { ThemedSelect } from '../components/ThemedSelect';
import type { LLMProvider } from '../domain/types';
import type { MemberRow, VaultSyncRow } from '../services/admin';
import { downloadCsv, expensesToCsv, holdingsToCsv } from '../services/exportCsv';
import { pnlToCsv, type ToBase } from '../insights';
import { fxService } from '../services';
import { fingerprintSecret } from '../security/vault';
import { probeLlm, type ProbeResult } from '../lib/llmProbe';

/**
 * Client-facing model label. There is exactly ONE AI config: the admin-set
 * platform default. Every user — admin or not — uses it. No per-user BYOK,
 * no per-user lock. Surface a neutral label so the backend provider/vendor
 * is never revealed in the target user's UI.
 */
function genericModelName(_model?: string): string {
  return 'AI Assistant';
}

export function SettingsView() {
  const store = useVaultStore();
  const auth = useAuthStore();
  const live = useLiveData();
  const { vault } = store;
  if (!vault) return null;

  const [msg, setMsg] = useState<string | null>(null);

  // change-password form
  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNext, setPwNext] = useState('');
  const [pwNext2, setPwNext2] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [pwMsg, setPwMsg] = useState<string | null>(null);

  // Danger zone: two-tap armed confirmation. No native dialog — iOS standalone
  // PWAs silently swallow window.confirm(), which made this button a no-op in
  // the installed app. Mirrors the DelButton armed-destructive pattern.
  const [eraseArmed, setEraseArmed] = useState(false);
  const [wipeArmed, setWipeArmed] = useState(false);
  const [dangerBusy, setDangerBusy] = useState(false);
  const [dangerMsg, setDangerMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!eraseArmed) return;
    const t = window.setTimeout(() => setEraseArmed(false), 2500);
    return () => window.clearTimeout(t);
  }, [eraseArmed]);
  useEffect(() => {
    if (!wipeArmed) return;
    const t = window.setTimeout(() => setWipeArmed(false), 2500);
    return () => window.clearTimeout(t);
  }, [wipeArmed]);

  // ---- admin: single shared AI model + member directory. Only the 0003
  // platform-default row matters; there is no per-user BYOK or per-user
  // lock. ----
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [vaultSync, setVaultSync] = useState<VaultSyncRow[]>([]);
  const [adminIds, setAdminIds] = useState<string[]>([]);
  const [adminMsg, setAdminMsg] = useState<string | null>(null);
  // Platform-default LLM (0003 migration) — the one and only AI config.
  const [defProvider, setDefProvider] = useState<LLMProvider>(store.defaultLlm?.provider ?? 'none');
  const [defKey, setDefKey] = useState('');
  const [defModel, setDefModel] = useState('');
  // 'openai-compat' only: the endpoint's base URL (e.g. https://openrouter.ai/api/v1).
  const [defBaseUrl, setDefBaseUrl] = useState('');
  // Platform-level reasoning effort — the coach + all AI surfaces follow it.
  const [defThinking, setDefThinking] = useState<'low' | 'medium' | 'high'>('medium');
  // A key already sits in the platform-default row; show it masked so the
  // admin does not re-type it and can read the active model.
  const [defKeyMasked, setDefKeyMasked] = useState(false);
  const [defKeyVisible, setDefKeyVisible] = useState(false);
  const [defBusy, setDefBusy] = useState(false);
  // "Test key" probe — pings the active LLM config (typed values, or the
  // stored key when the field is left blank) with a one-token call so the
  // admin can see WHY a coach/categorizer call would fail (relay down,
  // quota, invalid model) instead of silently falling back to the
  // on-device rule engine.
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ProbeResult | null>(null);

  // Re-sync the provider/model inputs when the saved row changes (e.g. right
  // after a successful save, or on first mount when a default already exists).
  // The key itself is never auto-filled — only a masked indicator is shown —
  // so the raw secret stays out of the visible input.
  useEffect(() => {
    const def = store.defaultLlm;
    if (!def) return;
    setDefProvider(def.provider);
    setDefModel(def.model ?? '');
    setDefBaseUrl(def.base_url ?? '');
    setDefThinking(def.thinking === 'low' || def.thinking === 'high' ? def.thinking : 'medium');
    setDefKeyMasked(def.provider !== 'none' && !!def.api_key);
  }, [store.defaultLlm]);

  const runKeyTest = async () => {
    // Resolve the config to test: typed values win; a blank key falls back
    // to the stored platform-default key so the probe always tests what the
    // coach would actually use.
    const keySource = defKey.trim() || (store.defaultLlm && store.defaultLlm.provider !== 'none' ? store.defaultLlm.api_key : '');
    if (defProvider === 'none' || !keySource) {
      setTestResult({ ok: false, detail: defProvider === 'none' ? 'Provider is set to None (on-device rules) — nothing to test.' : 'Enter an API key (or set one as the platform default) to test.' });
      return;
    }
    setTesting(true);
    setTestResult(null);
    const result = await probeLlm({
      provider: defProvider,
      apiKey: keySource,
      model: defModel.trim() || undefined,
      baseUrl: defBaseUrl.trim() || (store.defaultLlm?.base_url || undefined),
      thinking: defThinking,
    });
    setTestResult(result);
    setTesting(false);
  };

  const myUserId = auth.user?.id ?? '';

  const refreshAdmin = async () => {
    if (!store.isAdminUser || !auth.cloudAvailable || !auth.user) return;
    const [ms, vs, ids] = await Promise.all([
      store.adminMembers(),
      store.adminVaultSync(),
      store.adminIds(),
    ]);
    setMembers(ms);
    setVaultSync(vs);
    setAdminIds(ids);
  };

  useEffect(() => {
    void refreshAdmin();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store.isAdminUser, auth.cloudAvailable, auth.user?.id]);

  const saveDefaultLlm = async () => {
    setDefBusy(true);
    setAdminMsg(null);
    const k = defKey.trim();
    if (defProvider === 'none') {
      const ok = await store.adminSetLlmDefault('none', '', '', '');
      setDefBusy(false);
      if (ok) {
        setAdminMsg('AI model cleared - everyone now uses the free on-device rule engine.');
        void refreshAdmin();
      } else setAdminMsg('Could not update - you may not be an admin, or the 0003 migration has not been applied yet.');
      return;
    }
    if (!k) {
      // No key typed: fall back to the already-stored key (if any) so the
      // admin can edit the model without re-entering the secret.
      const existing = store.defaultLlm && store.defaultLlm.provider !== 'none' ? store.defaultLlm.api_key : '';
      if (!existing) {
        setDefBusy(false);
        setAdminMsg('An API key is required to set the AI model.');
        return;
      }
      // Re-save with the existing key unchanged (fingerprint it, keep it verbatim).
      const existingFinger = store.defaultLlm!.key_finger || (await fingerprintSecret(existing).catch(() => ''));
      const okReuse = await store.adminSetLlmDefault(defProvider, existing, defModel.trim(), existingFinger, defBaseUrl.trim(), defThinking);
      setDefBusy(false);
      if (okReuse) {
        setAdminMsg(
          `AI model saved (${defProvider}) - kept the existing stored key (key …${existingFinger}). ` +
          'Every user now runs on it.',
        );
        setDefKey('');
        setDefKeyMasked(false);
        void refreshAdmin();
      } else setAdminMsg('Could not update - you may not be an admin, or the 0003 migration has not been applied yet.');
      return;
    }
    const finger = await fingerprintSecret(k);
    const ok = await store.adminSetLlmDefault(defProvider, k, defModel.trim(), finger, defBaseUrl.trim(), defThinking);
    setDefBusy(false);
    if (ok) {
      setAdminMsg(
        `AI model saved: ${defProvider}${defModel.trim() ? ' (' + defModel.trim() + ')' : ''} (key …${finger}). ` +
        'It applies to every user automatically - there is no per-user key or model override.',
      );
      setDefKey('');
      setDefKeyMasked(false); // the re-sync effect will re-set it to true once store.defaultLlm refreshes
      void refreshAdmin();
    } else setAdminMsg('Could not update - you may not be an admin, or the 0003 migration has not been applied yet.');
  };

  const prefs = vault.prefs;

  const changePw = async () => {
    if (pwNext !== pwNext2) {
      setPwMsg('New passwords do not match.');
      return;
    }
    setPwBusy(true);
    setPwMsg(null);
    try {
      await store.changePassword(pwCurrent, pwNext);
      setPwCurrent('');
      setPwNext('');
      setPwNext2('');
      setPwMsg('Password changed. The vault was re-encrypted under the new key.');
    } catch (e) {
      setPwMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setPwBusy(false);
    }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <div className="page-badge">
            <span className="dot" /> AES-256-GCM Encrypted Vault
          </div>
          <h1 className="page-title">Settings &amp; Security</h1>
          <p className="page-sub">
            Manage base currency, cloud sync, encryption keys, CSV exports, and AI configuration.
          </p>
        </div>
      </div>

      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20, minWidth: 0 }}>
          <div className="card" style={{ marginBottom: 0 }}>
            <h2 style={{ margin: '0 0 12px', fontSize: 16 }}>Preferences</h2>
            <label className="field"><span>Display name</span>
              <input value={prefs.displayName} onChange={(e) => store.setPrefs({ displayName: e.target.value })} />
            </label>
            <label className="field"><span>Base currency (all totals convert to this)</span>
              <ThemedSelect
                value={prefs.baseCurrency}
                onChange={(v: string) => store.setPrefs({ baseCurrency: v })}
                options={CURRENCIES.map((c) => ({ value: c.code, label: `${c.code} — ${c.name}` }))}
                aria-label="Base currency"
              />
            </label>
            <div className="list" style={{ marginTop: 12 }}>
              <label className="row">
                <span>Auto-categorize new expenses (AI engine)</span>
                <span className="switch">
                  <input type="checkbox" checked={prefs.autoCategorize} onChange={(e) => store.setPrefs({ autoCategorize: e.target.checked })} />
                  <span className="track" aria-hidden="true" />
                </span>
              </label>
              <label className="row">
                <span>Advisor rules (overspend, concentration, pace)</span>
                <span className="switch">
                  <input type="checkbox" checked={prefs.advisorRules} onChange={(e) => store.setPrefs({ advisorRules: e.target.checked })} />
                  <span className="track" aria-hidden="true" />
                </span>
              </label>
            </div>
          </div>

          <div className="card" style={{ marginBottom: 0 }}>
            <h2 style={{ margin: '0 0 12px', fontSize: 16 }}>AI Assistant</h2>
            {store.llmConfig ? (
              <div className="notice" style={{ borderColor: 'var(--ok, #2e7d32)' }}>
                <div className="small" style={{ fontWeight: 600, marginBottom: 6 }}>
                  {store.isAdminUser ? 'AI engine (admin-managed)' : 'AI engine'}
                </div>
                <p className="muted small" style={{ margin: 0, marginBottom: 10 }}>
                  {store.isAdminUser
                    ? 'The AI model below is the single platform default you manage in the admin section. Every user — including you — runs on it. There is no per-user key or model override.'
                    : 'The AI model is set centrally by your administrator. You do not configure it - your expenses are categorized automatically.'}
                </p>
                <div className="list">
                  {store.isAdminUser ? (
                    <>
                      <div className="row"><span>Provider</span><span className="badge">{store.llmConfig.provider}</span></div>
                      {store.llmConfig.model && (
                        <div className="row"><span>Model</span><span className="muted small">{store.llmConfig.model}</span></div>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="row"><span>Provider</span><span className="badge">Managed</span></div>
                      <div className="row"><span>Model</span><span className="muted small">{genericModelName()}</span></div>
                    </>
                  )}
                </div>
              </div>
            ) : (
              <p className="muted small" style={{ margin: 0 }}>
                No AI model is configured yet, so OmniFlow categorizes with the free
                on-device rule engine. An administrator can set the shared model in the
                admin section below - no per-user setup is needed.
              </p>
            )}
            {store.error && (
              <div className="card" style={{ marginTop: 10, borderColor: 'var(--bad)' }}>
                <div className="small" style={{ color: 'var(--bad)' }}>{store.error}</div>
                <button className="btn ghost sm" style={{ marginTop: 6 }} onClick={() => store.retrySync()}>
                  Retry cloud save
                </button>
              </div>
            )}
          </div>

          <div className="card" style={{ marginBottom: 0 }}>
            <h2 style={{ margin: '0 0 12px', fontSize: 16 }}>Data &amp; Export</h2>
            <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
              <button className="btn ghost sm" onClick={() => store.lock()}>Lock vault now</button>
              <button
                className="btn ghost sm"
                onClick={() => downloadCsv('omniflow-expenses.csv', expensesToCsv(vault.expenses))}
              >
                Export expenses CSV
              </button>
              <button
                className="btn ghost sm"
                onClick={() => downloadCsv('omniflow-investments.csv', holdingsToCsv(vault.holdings, vault.accounts))}
              >
                Export investments CSV
              </button>
              {vault.disposals && vault.disposals.length > 0 && store.entitlements.has('csv-export-pnl') && (
                <button
                  className="btn ghost sm"
                  onClick={() => {
                    const base = vault.prefs.baseCurrency;
                    const disposals = vault.disposals ?? [];
                    const toBase: ToBase = (amt, from) => {
                      if (from === base) return amt;
                      if (!live.fx) return amt;
                      try { return fxService.toBase(amt, from, live.fx); }
                      catch { return amt; }
                    };
                    downloadCsv('omniflow-pnl.csv', pnlToCsv(disposals, toBase, base));
                  }}
                >
                  Export P&amp;L CSV
                </button>
              )}
            </div>
            <p className="muted small" style={{ marginTop: 10, marginBottom: 0 }}>
              {vault.expenses.length} expenses · {vault.holdings.length} holdings · {vault.accounts.length} accounts · updated {new Date(vault.updatedAt).toLocaleString()}
            </p>
          </div>

          <div className="card" style={{ marginBottom: 0 }}>
            <h2 style={{ margin: '0 0 10px', fontSize: 16 }}>Plan</h2>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <div className="title">
                  {store.tier === 'pro' ? 'Pro' : 'Free'}
                  {store.tier === 'pro' ? <span className="chip sm ok" style={{ marginLeft: 8 }}>Active</span> : null}
                </div>
                <div className="meta muted small">
                  {store.tier === 'pro'
                    ? 'All Pro features unlocked.'
                    : 'Upgrade for LLM coach, P&L export, rebalance alerts, and more.'}
                </div>
              </div>
              {store.tier !== 'pro' ? (
                <button className="btn sm">Upgrade to Pro</button>
              ) : null}
            </div>
          </div>

          <div className="card" style={{ marginBottom: 0 }}>
            <h2 style={{ margin: '0 0 8px', fontSize: 16 }}>Security Architecture</h2>
            <p className="muted small" style={{ margin: 0 }}>
              Everything is encrypted at rest with AES-256-GCM using a key derived
              from your password (PBKDF2, 210k iterations). Only the ciphertext
              is written to the database; your password and decrypted data never
              leave this device. A wrong password fails to decrypt — there is
              no bypass and no recovery.
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 20, minWidth: 0 }}>
          <div className="card" style={{ marginBottom: 0 }}>
            <h2 style={{ margin: '0 0 12px', fontSize: 16 }}>Account &amp; Sync</h2>
            {auth.cloudAvailable ? (
              auth.user ? (
                <>
                  <div className="list">
                    <div className="row">
                      <span>Signed in</span>
                      <span className="muted small">{auth.user.email}</span>
                    </div>
                    <div className="row">
                      <span>Vault sync</span>
                      <span className="badge">
                        {store.syncState === 'synced' ? 'synced' : store.syncState === 'error' ? 'error' : store.syncState}
                      </span>
                    </div>
                  </div>
                  <p className="muted small" style={{ marginTop: 8 }}>
                    Your encrypted vault is stored in the database under this
                    {auth.user.user_metadata?.display_name
                      ? ` ${auth.user.user_metadata.display_name}'s`
                      : ''}{' '}
                    account ({auth.user.email}). Only ciphertext is stored.
                  </p>
                  <button className="btn ghost sm" style={{ marginTop: 8 }} onClick={() => void auth.signOut()}>
                    Sign out
                  </button>
                </>
              ) : (
                <p className="muted small" style={{ margin: 0 }}>
                  Not signed in. Sign in or create an account at the top of the
                  app to load your vault from the database.
                </p>
              )
            ) : (
              <p className="muted small" style={{ margin: 0 }}>
                Database is not configured. Build the app with{' '}
                <code>VITE_SUPABASE_URL</code> and <code>VITE_SUPABASE_ANON_KEY</code>{' '}
                to store your encrypted vault in the shared database. Without it
                the vault exists only in this session and is lost on reload.
              </p>
            )}
          </div>

          {auth.cloudAvailable && auth.user && (
            <div className="card" style={{ marginBottom: 0 }}>
              <h2 style={{ margin: '0 0 8px', fontSize: 16 }}>Change Password</h2>
              <p className="muted small">
                Your password is the vault key. Changing it re-encrypts the whole
                vault under the new key, so the two can never get out of sync.
                At least 6 characters, must differ from the current one.
              </p>
              <label className="field"><span>Current password</span>
                <input type="password" value={pwCurrent} onChange={(e) => setPwCurrent(e.target.value)} placeholder="••••••••" autoComplete="current-password" />
              </label>
              <label className="field"><span>New password</span>
                <input type="password" value={pwNext} onChange={(e) => setPwNext(e.target.value)} placeholder="min 6 characters" autoComplete="new-password" />
              </label>
              <label className="field"><span>Confirm new password</span>
                <input type="password" value={pwNext2} onChange={(e) => setPwNext2(e.target.value)} placeholder="repeat new password" autoComplete="new-password" />
              </label>
              <button
                className="btn sm"
                style={{ marginTop: 10 }}
                disabled={pwBusy || !pwCurrent || !pwNext || !pwNext2}
                onClick={() => void changePw()}
              >
                {pwBusy ? 'Re-encrypting…' : 'Change password'}
              </button>
              {pwMsg && <div className="small muted" style={{ marginTop: 8 }}>{pwMsg}</div>}
            </div>
          )}

          <div className="card" style={{ marginBottom: 0, borderColor: 'color-mix(in srgb, var(--bad) 25%, var(--card-border))' }}>
            <h2 style={{ margin: '0 0 12px', fontSize: 16, color: 'var(--bad)' }}>Danger Zone</h2>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, alignItems: 'flex-start' }}>
              <div>
                <button
                  className={`btn danger sm${eraseArmed ? ' active' : ''}`}
                  disabled={dangerBusy}
                  onClick={() => {
                    if (eraseArmed) {
                      setEraseArmed(false);
                      setDangerBusy(true);
                      setDangerMsg(null);
                      void store.eraseAll().finally(() => setDangerBusy(false));
                    } else {
                      setEraseArmed(true);
                    }
                  }}
                  style={eraseArmed ? { background: 'var(--bad)', color: '#fff', borderColor: 'var(--bad)' } : undefined}
                >
                  {eraseArmed ? 'Tap again to erase everything' : 'Erase all data'}
                </button>
                {!eraseArmed && (
                  <div className="small muted" style={{ marginTop: 6 }}>
                    Removes the vault, portfolio, and sync row from this device. No undo.
                  </div>
                )}
              </div>

              <div>
                <button
                  className={`btn danger sm${wipeArmed ? ' active' : ''}`}
                  disabled={dangerBusy}
                  onClick={() => {
                    if (wipeArmed) {
                      setWipeArmed(false);
                      setDangerBusy(true);
                      setDangerMsg(null);
                      void store
                        .wipeVault()
                        .then(() => setDangerMsg('All data cleared.'))
                        .catch(() => setDangerMsg('Reset failed — please try again.'))
                        .finally(() => setDangerBusy(false));
                    } else {
                      setWipeArmed(true);
                    }
                  }}
                >
                  {dangerBusy ? 'Clearing data…' : wipeArmed ? 'Tap again to reset all data (stay signed in)' : 'Reset all data'}
                </button>
                {!wipeArmed && (
                  <div className="small muted" style={{ marginTop: 6 }}>
                    Wipes accounts, holdings, contributions, budgets, and goals but
                    keeps you signed in. Use this when the portfolio won&apos;t empty
                    after deleting accounts.
                  </div>
                )}
              </div>
              {dangerMsg && <div className="small muted">{dangerMsg}</div>}
            </div>
          </div>
        </div>
      </div>

      {store.isAdminUser && auth.cloudAvailable && auth.user && (
        <section style={{ marginTop: 24, paddingTop: 24, borderTop: '1px solid var(--line)' }} aria-label="Admin AI model control">
          <div className="row" style={{ marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
            <div>
              <div className="page-badge" style={{ marginBottom: 6 }}>
                <span className="dot" /> Admin Console
              </div>
              <h2 style={{ margin: 0, fontSize: 20, fontWeight: 800 }}>AI Model Control</h2>
              <p className="small muted" style={{ margin: '4px 0 0' }}>
                Shared platform AI engine for all users ({auth.user.email}). Clearing it falls back to free on-device rules.
              </p>
            </div>
            <span className={`chip sm${store.defaultLlm && store.defaultLlm.provider !== 'none' ? ' ok' : ''}`}>
              {store.defaultLlm && store.defaultLlm.provider !== 'none'
                ? `Active: ${store.defaultLlm.provider}${store.defaultLlm.model ? ` · ${store.defaultLlm.model}` : ''}`
                : 'On-Device Rules (free)'}
            </span>
          </div>

          <div className="grid-2" style={{ alignItems: 'start' }}>
            {/* Left: Provider, API Key, Gemini/Model Presets, Save & Test */}
            <div className="card">
              <div className="row" style={{ marginBottom: 12 }}>
                <h2 style={{ margin: 0, fontSize: 16 }}>Platform AI Provider</h2>
                {defKeyMasked && defProvider !== 'none' && (
                  <span className="chip sm ok">Key Stored · …{(store.defaultLlm?.key_finger ?? '').slice(-8)}</span>
                )}
              </div>

              <label className="field"><span>Provider</span>
                <ThemedSelect
                  value={defProvider}
                  onChange={(v: string) => {
                    const next = v as LLMProvider;
                    setDefProvider(next);
                    setTestResult(null);
                    if (next === 'gemini' && !defModel.startsWith('gemini-')) setDefModel('gemini-2.5-flash');
                    else if (next === 'openai' && !defModel.startsWith('gpt-')) setDefModel('gpt-4o-mini');
                    else if (next === 'anthropic' && !defModel.startsWith('claude-')) setDefModel('claude-sonnet-4-20250514');
                    else if (next === 'adacode' && !defModel.startsWith('adacode-')) setDefModel('adacode-3.0-flash');
                    else if (next === 'openai-compat') setTestResult(null);
                  }}
                  options={[
                    { value: 'none', label: 'None (on-device rules)' },
                    { value: 'gemini', label: 'Google Gemini API (AI Studio)' },
                    { value: 'openai', label: 'OpenAI' },
                    { value: 'anthropic', label: 'Anthropic' },
                    { value: 'adacode', label: 'adaCode' },
                    { value: 'openai-compat', label: 'OpenAI Compatible (custom endpoint)' },
                  ]}
                  aria-label="LLM provider"
                />
              </label>

              {defProvider !== 'none' && (
                <>
                  {defProvider === 'openai-compat' && (
                    <label className="field">
                      <span>Base URL (OpenAI-compatible endpoint)</span>
                      <input
                        value={defBaseUrl}
                        onChange={(e) => setDefBaseUrl(e.target.value)}
                        placeholder="https://openrouter.ai/api/v1"
                        autoComplete="off"
                      />
                      <span className="muted small" style={{ marginTop: 4 }}>
                        Works with OpenRouter, Groq, DeepSeek, LM Studio, Ollama, vLLM — any
                        server exposing <code>/chat/completions</code>. A bare host gets
                        <code> /v1</code> appended automatically.
                      </span>
                    </label>
                  )}
                  <label className="field">
                    <span>
                      {defProvider === 'gemini' ? 'Gemini API Key (AI Studio)' : 'API Key'}
                    </span>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <input
                        type={defKeyVisible ? 'text' : 'password'}
                        value={defKey}
                        onChange={(e) => setDefKey(e.target.value)}
                        placeholder={
                          defKeyMasked
                            ? 'Already stored — leave blank to keep'
                            : defProvider === 'gemini'
                              ? 'AIza… or AQ…'
                              : defProvider === 'anthropic'
                                ? 'sk-ant-…'
                                : 'sk-…'
                        }
                        autoComplete="off"
                        style={{ flex: 1, minWidth: 0 }}
                      />
                      <button
                        type="button"
                        className="btn ghost sm"
                        onClick={() => setDefKeyVisible((v) => !v)}
                        style={{ flex: 'none' }}
                      >
                        {defKeyVisible ? 'Hide' : 'Show'}
                      </button>
                    </div>
                  </label>

                  <label className="field"><span>Thinking mode</span>
                    <ThemedSelect
                      value={defThinking}
                      onChange={(v: string) => setDefThinking(v as 'low' | 'medium' | 'high')}
                      options={[
                        { value: 'low', label: 'Low — fast, concise, answer-first' },
                        { value: 'medium', label: 'Medium — balanced reasoning (recommended)' },
                        { value: 'high', label: 'High — deepest reasoning, slower' },
                      ]}
                      aria-label="Thinking mode"
                    />
                    <span className="muted small" style={{ marginTop: 4 }}>
                      Applies to every AI surface — the coach, auto-categorizer, and
                      screenshot sync — mapped to each provider's native thinking control.
                    </span>
                  </label>

                  <label className="field"><span>Model</span>
                    <input
                      value={defModel}
                      onChange={(e) => setDefModel(e.target.value)}
                      placeholder={
                        defProvider === 'gemini'
                          ? 'gemini-2.5-flash'
                          : defProvider === 'openai'
                            ? 'gpt-4o-mini'
                            : defProvider === 'anthropic'
                              ? 'claude-sonnet-4-20250514'
                              : defProvider === 'adacode'
                                ? 'adacode-3.0-flash'
                                : 'provider-specific, e.g. meta-llama/llama-3.3-70b-instruct'
                      }
                    />
                  </label>

                  {(() => {
                    const presets: Record<string, { id: string; label: string }[]> = {
                      gemini: [
                        { id: 'gemini-2.5-flash', label: '2.5 Flash (Recommended)' },
                        { id: 'gemini-2.5-pro', label: '2.5 Pro' },
                        { id: 'gemini-2.0-flash', label: '2.0 Flash' },
                      ],
                      openai: [
                        { id: 'gpt-4o-mini', label: 'gpt-4o-mini' },
                        { id: 'gpt-4.1-mini', label: 'gpt-4.1-mini' },
                        { id: 'gpt-4o', label: 'gpt-4o' },
                      ],
                      anthropic: [
                        { id: 'claude-sonnet-4-20250514', label: 'Claude Sonnet 4' },
                        { id: 'claude-3-5-haiku-latest', label: 'Claude 3.5 Haiku' },
                      ],
                      adacode: [
                        { id: 'adacode-3.0-flash', label: 'adacode-3.0-flash' },
                      ],
                    };
                    const list = presets[defProvider] ?? [];
                    if (list.length === 0) return null;
                    return (
                      <div className="preset-chips" style={{ marginTop: 8 }}>
                        {list.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            className={`preset-btn${defModel.trim() === p.id ? ' on' : ''}`}
                            onClick={() => setDefModel(p.id)}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                    );
                  })()}
                </>
              )}

              <div className="row" style={{ marginTop: 14, gap: 8, flexWrap: 'wrap' }}>
                <button
                  className="btn sm"
                  style={{ flex: 1 }}
                  disabled={defBusy || (defProvider !== 'none' && !defKey.trim() && !defKeyMasked)}
                  onClick={() => void saveDefaultLlm()}
                >
                  {defBusy ? 'Saving…' : defProvider === 'none' ? 'Clear AI Model' : 'Save AI Model'}
                </button>
                {defProvider !== 'none' && (
                  <button
                    className="btn ghost sm"
                    disabled={testing || (!defKey.trim() && !defKeyMasked)}
                    onClick={() => void runKeyTest()}
                  >
                    {testing ? 'Testing…' : 'Test Connection'}
                  </button>
                )}
              </div>

              {(testResult || adminMsg) && (
                <div
                  className="subpanel"
                  style={{
                    marginTop: 12,
                    borderColor: testResult
                      ? (testResult.ok ? 'var(--good)' : 'var(--bad)')
                      : 'var(--line)',
                  }}
                >
                  {testResult && (
                    <div
                      className="small"
                      style={{
                        color: testResult.ok ? 'var(--good)' : 'var(--bad)',
                        fontWeight: 600,
                      }}
                    >
                      {testResult.ok
                        ? 'Connection verified — AI Coach & auto-categorizer are ready.'
                        : `Connection failed: ${testResult.detail}`}
                    </div>
                  )}
                  {adminMsg && (
                    <div className="small muted" style={{ marginTop: testResult ? 6 : 0 }}>
                      {adminMsg}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Right: Registered Users & Vault Sync */}
            <div className="card">
              <div className="row" style={{ marginBottom: 12 }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 16 }}>Users &amp; Vault Sync</h2>
                  <div className="small muted">{members.length} registered {members.length === 1 ? 'account' : 'accounts'}</div>
                </div>
                <button type="button" className="btn ghost sm" onClick={() => void refreshAdmin()}>
                  Refresh
                </button>
              </div>

              {members.length === 0 ? (
                <div className="empty">No members registered yet.</div>
              ) : (
                <div className="list" style={{ marginTop: 0 }}>
                  {members.map((m) => {
                    const isThisAdmin = adminIds.includes(m.user_id);
                    const isSelf = m.user_id === myUserId;
                    const syncRow = vaultSync.find((v) => v.user_id === m.user_id);
                    return (
                      <div key={m.user_id} className="item">
                        <div className="grow" style={{ minWidth: 0 }}>
                          <div className="title" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span>{m.display_name || m.email}</span>
                            {isThisAdmin && <span className="chip sm ok">admin</span>}
                            {isSelf && <span className="chip sm">you</span>}
                          </div>
                          <div className="meta" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {m.email}
                            {syncRow ? ` · synced ${new Date(syncRow.updated_at).toLocaleDateString()}` : ' · no vault yet'}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </section>
      )}
    </>
  );
}
