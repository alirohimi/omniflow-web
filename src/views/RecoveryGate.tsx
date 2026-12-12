// ============================================================================
// RecoveryGate — set a new password after the "Forgot password?" recovery
// email link lands (Task 019).
//
// Shown while `auth.pendingRecovery` is armed: the PASSWORD_RECOVERY event
// fires when the recovery link's ?code= is exchanged on load
// (detectSessionInUrl in services/supabase.ts). Steps:
//   1. Set the new account password (GoTrue updateUser). It immediately
//      becomes the in-memory vault key.
//   2. Reconcile the vault under the new key:
//        - 'unlocked'  -> old key happened to match, or a device handle opened
//                         it. Done.
//        - 'creating'  -> no vault row existed for this account yet: create a
//                         fresh one under the new key. Done.
//        - 'locked'    -> the row exists but was encrypted under the OLD
//                         password; the new key cannot open it (zero-trust:
//                         no server-side recovery). Offer an explicit, two-tap
//                         "erase and start fresh" (wipe the row + new vault).
//        - 'unavailable' -> DB unreachable; retry when back online.
//
// Zero-trust consequence, stated plainly to the user: once you set a new
// password you can only keep your existing data if that new key happens to
// open it (it won't, since it was made under the old key). The only escape
// from truly-forgotten-data is to erase it — irreversible by design.
// ============================================================================

import { useState, type FormEvent } from 'react';
import { useAuthStore } from '../auth/AuthProvider';
import { useVaultStore } from '../store/store';
import { ILock, IShield } from '../icons';

type Stage = 'set' | 'reconcile';
type ReconcileResult = 'idle' | 'escape' | 'unavailable';

export function RecoveryGate({ onDone }: { onDone: () => void }) {
  const auth = useAuthStore();
  const store = useVaultStore();

  const [stage, setStage] = useState<Stage>('set');
  const [result, setResult] = useState<ReconcileResult>('idle');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [eraseArmed, setEraseArmed] = useState(false);

  const finish = () => {
    onDone();
  };

  // Run one reconcile attempt against the vault store and branch on the
  // resulting status. The store's own auto-flow mirrors this (it also reacts
  // to the in-memory key), so these calls are safe to re-run.
  const attemptReconcile = async () => {
    const st = await store.unlock(pw);
    if (st === 'unlocked') {
      finish();
      return;
    }
    if (st === 'creating') {
      // No vault row yet under this account — create a fresh one under the
      // new key, then we're in.
      await store.createVault(pw);
      finish();
      return;
    }
    if (st === 'unavailable') {
      setStage('reconcile');
      setResult('unavailable');
      return;
    }
    // 'locked': the row exists but the new key cannot open it (it was made
    // under the old password). Zero-trust: the only escape is erase+recreate.
    setStage('reconcile');
    setResult('escape');
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    if (pw.length < 6) {
      setErr('Password must be at least 6 characters.');
      return;
    }
    if (pw2 !== pw) {
      setErr('Passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      // Step 1: set the new auth password (and the in-memory vault key).
      await auth.resetAccountPassword(pw);
      // Step 2: reconcile the vault under the new key.
      await attemptReconcile();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setBusy(false);
    }
  };

  // Step 3 (escape): two-tap armed wipe of the unrecoverable row, then a
  // fresh vault under the current password (same pattern as the Settings
  // danger zone).
  const startFresh = async () => {
    if (!eraseArmed) {
      setEraseArmed(true);
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await store.eraseAll();
      await store.createVault(pw);
      finish();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setBusy(false);
      setEraseArmed(false);
    }
  };

  // ------------------------------------------------------------------
  // Stage 1: set the new password.
  // ------------------------------------------------------------------
  if (stage === 'set') {
    return (
      <div className="gate">
        <div className="panel">
          <div className="emblem"><IShield size={40} /></div>
          <h1>Set a new password</h1>
          <p>
            You requested a password reset. Pick a new password — it doubles
            as your vault key, so your data stays encrypted on-device.
          </p>
          <form onSubmit={submit} noValidate>
            <label className="field">
              <span>New password</span>
              <input
                type="password"
                value={pw}
                onChange={(e) => setPw(e.target.value)}
                placeholder="min 6 characters"
                autoFocus
                autoComplete="new-password"
              />
            </label>
            <label className="field">
              <span>Confirm new password</span>
              <input
                type="password"
                value={pw2}
                onChange={(e) => setPw2(e.target.value)}
                placeholder="repeat it"
                autoComplete="new-password"
              />
            </label>
            <button className="btn" style={{ width: '100%', marginTop: 8 }} disabled={busy} type="submit">
              {busy ? 'Saving…' : 'Set password'}
            </button>
          </form>
          <div className="err">{err ?? ''}</div>
          <button className="link" style={{ display: 'block', margin: '12px auto 0' }} onClick={() => void auth.signOut()}>
            Not you? Sign out
          </button>
        </div>
      </div>
    );
  }

  // ------------------------------------------------------------------
  // Stage 2/3: reconcile result (unrecoverable-data escape, or DB retry).
  // ------------------------------------------------------------------
  return (
    <div className="gate">
      <div className="panel">
        <div className="emblem"><ILock size={40} /></div>

        {result === 'unavailable' ? (
          <>
            <h1>Can't reach your data</h1>
            <p>
              Your new password is saved, but we couldn't finish checking your
              vault — the data store is unreachable. Retry when you're back
              online.
            </p>
            <button className="btn" style={{ width: '100%', marginTop: 8 }} disabled={busy} onClick={() => void attemptReconcile()}>
              {busy ? 'Checking…' : 'Try again'}
            </button>
          </>
        ) : (
          <>
            <h1>Old data can't be opened</h1>
            <p>
              Your previous data was encrypted with your old password and
              cannot be recovered with the new one — by design, no copy of the
              key exists on our servers. You can erase it and start with a
              fresh, empty vault. This is permanent.
            </p>
            <button
              className={`btn danger sm${eraseArmed ? ' active' : ''}`}
              style={{ width: '100%', marginTop: 8 }}
              disabled={busy}
              onClick={() => void startFresh()}
            >
              {busy
                ? 'Erasing…'
                : eraseArmed
                  ? 'Tap again to erase everything (irreversible)'
                  : 'Erase old data and start fresh'}
            </button>
          </>
        )}

        <div className="err">{err ?? ''}</div>

        <p className="muted small" style={{ marginTop: 14 }}>
          <IShield size={13} /> Erasing is permanent: your old ciphertext was
          keyed to your previous password and cannot be recovered.
        </p>
      </div>
    </div>
  );
}
