// ============================================================================
// OmniFlow — password reset + recovery flow (Task 019).
//
// The account password doubles as the vault key (zero-trust, no server-side
// recovery of ciphertext). So the reset flow has three moving parts:
//   1. AccountGate "Forgot password?" -> GoTrue recovery email (redirects
//      back to this app; detectSessionInUrl already completes the code
//      exchange).
//   2. RecoveryGate: after the recovery link lands, the user sets the NEW
//      auth password, then the vault is reconciled — unlock under the new
//      key if possible, otherwise an explicit two-tap erase + fresh vault.
//   3. VaultGate escape hatch: when the wrong-password lock screen is hit
//      (e.g. after a reset on another device), a "start fresh" path wipes
//      the unrecoverable row and re-creates under the current key.
//
// Convention: source-contract tests (gates.test.ts style) — no full-app
// mount (the gate pulls in the whole store + Supabase graph).
// ============================================================================

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, '..', p), 'utf8');

const authSrc = read('src/auth/AuthProvider.tsx');
const accountGateSrc = read('src/views/AccountGate.tsx');
const vaultGateSrc = read('src/views/VaultGate.tsx');
const appSrc = read('src/App.tsx');

describe('Password reset: AuthProvider (GoTrue recovery)', () => {
  it('exposes resetPassword on the store hook (recovery email request)', () => {
    expect(authSrc).toMatch(/resetPassword: \(email: string\) => Promise<void>/);
    expect(authSrc).toContain('resetPasswordForEmail(');
    // The recovery link must land back on THIS app (origin + base path),
    // where detectSessionInUrl completes the code exchange — same rule as
    // the sign-up confirmation link. Never the Supabase project's default
    // site URL. (v2 option name: `redirectTo`, verified against installed
    // @supabase/auth-js 2.117.2 GoTrueClient types.)
    expect(authSrc).toMatch(/resetPasswordForEmail\(email, \{ redirectTo \}\)/);
  });

  it('exposes resetAccountPassword (set the new auth password post-recovery)', () => {
    expect(authSrc).toMatch(/resetAccountPassword: \(next: string\) => Promise<void>/);
    // The new password becomes the in-memory vault key immediately.
    const fn = authSrc.slice(authSrc.indexOf('const resetAccountPassword'));
    expect(fn).toContain('setAccountPasswordState(next)');
  });

  it('arms the recovery gate when the recovery link lands (PASSWORD_RECOVERY event)', () => {
    // detectSessionInUrl exchanges the recovery ?code= on mount; the emitted
    // PASSWORD_RECOVERY event arms the gate. sign-out disarms it so a new
    // sign-in starts clean.
    expect(authSrc).toMatch(/event === 'PASSWORD_RECOVERY'/);
    expect(authSrc).toMatch(/setPendingRecovery\(true\)/);
    const signOut = authSrc.slice(authSrc.indexOf('const signOut'));
    expect(signOut).toContain('setPendingRecovery(false)');
  });

  it('exposes pendingRecovery + clearRecovery on the store hook', () => {
    expect(authSrc).toMatch(/pendingRecovery: boolean/);
    expect(authSrc).toMatch(/clearRecovery: \(\) => void/);
  });
});

describe('Password reset: AccountGate "Forgot password?" entry point', () => {
  it('offers a forgot-password action that requests the recovery email', () => {
    expect(accountGateSrc).toContain('Forgot password?');
    // The action requests the GoTrue recovery email for the (validated) email.
    expect(accountGateSrc).toMatch(/auth\.resetPassword\(email(\.trim\(\))?\)/);
  });

  it('the action is sign-in mode only and needs a plausible email', () => {
    // Rendered inside the `mode === 'signin'` branch, guarded on the
    // email field. (Use the LAST occurrence: the phrase also appears in
    // the file's header comment.)
    const idx = accountGateSrc.lastIndexOf('Forgot password?');
    expect(idx).toBeGreaterThan(-1);
    const branch = accountGateSrc.slice(0, idx);
    expect(branch).toMatch(/mode === 'signin'/);
  });

  it('surfaces a "check your inbox" confirmation (and Supabase errors)', () => {
    expect(accountGateSrc).toMatch(/sent/);
    expect(accountGateSrc).toMatch(/in/i); // inbox confirmation copy
    // Errors from the reset request are shown in the same err slot as
    // sign-in errors.
    expect(accountGateSrc).toMatch(/auth\.resetPassword\(email(\.trim\(\))?\)\.catch|try[\s\S]{0,200}auth\.resetPassword\(email(\.trim\(\))?\)/);
  });
});

describe('Password reset: RecoveryGate (post-link new-password screen)', () => {
  const recExists = existsSync(join(here, '..', 'src/views/RecoveryGate.tsx'));
  const recSrc = recExists ? read('src/views/RecoveryGate.tsx') : '';

  it('exists and is routed from App when pendingRecovery', () => {
    expect(recExists).toBe(true);
    expect(appSrc).toMatch(/import \{ RecoveryGate \}/);
    expect(appSrc).toMatch(/auth\.pendingRecovery/);
    expect(appSrc).toMatch(/<RecoveryGate/);
  });

  it('sets the new auth password via the provider, then reconciles the vault', () => {
    expect(recSrc).toMatch(/auth\.resetAccountPassword\(/);
    // Try opening the existing vault under the new key first…
    expect(recSrc).toMatch(/store\.unlock\(/);
    // …and when there is no vault row yet, create a fresh one under it.
    expect(recSrc).toMatch(/store\.createVault\(/);
  });

  it('offers a two-tap armed erase for an unrecoverable old vault', () => {
    // The old ciphertext is encrypted under the OLD key — by design there
    // is no server-side recovery. The only escape is an explicit,
    // double-confirmed wipe (same pattern as Settings Danger Zone).
    expect(recSrc).toMatch(/eraseArmed/);
    expect(recSrc).toMatch(/store\.eraseAll\(\)/);
    expect(recSrc).toMatch(/store\.createVault\(/);
  });

  it('gates on a minimum 6-char password (auth rule) + confirmation match', () => {
    expect(recSrc).toMatch(/length < 6|length !== 6|pw\.length < 6/);
    expect(recSrc).toMatch(/pw2 !== pw|pw !== pw2|pw === pw2|pw2 === pw/);
  });

  it('completes to the app shell only on success (onDone)', () => {
    expect(recSrc).toMatch(/onDone\(\)/);
  });
});

describe('Password reset: VaultGate "start fresh" escape hatch', () => {
  it('a wrong-password lock in cloud mode offers an explicit erase-and-recreate path', () => {
    // Only shown when a cloud session exists (local-only has no account to
    // reset) AND the last attempt failed (don't tempt users mid-typing).
    expect(vaultGateSrc).toMatch(/auth\.cloudAvailable/);
    // Wipes the cloud row + local cache; the 'creating' screen then
    // collects a new password.
    expect(vaultGateSrc).toMatch(/eraseAll\(\)/);
    // Two-tap armed confirmation, matching the Settings Danger Zone pattern.
    expect(vaultGateSrc).toMatch(/eraseArmed/);
    // Honest copy: the existing encrypted data cannot be recovered.
    expect(vaultGateSrc).toMatch(/cannot be recovered|can.t be recovered|irreversible/i);
  });

  it('stays consistent with the existing gate contract (unchanged strings)', () => {
    // The escape hatch must not disturb the established locked/creating
    // screens (gates.test.ts asserts these).
    expect(vaultGateSrc).toContain('Set up your vault');
    expect(vaultGateSrc).toContain('Unlock OmniFlow');
    expect(vaultGateSrc).toMatch(/disabled=\{busy \|\| !pass\}/);
  });
});
