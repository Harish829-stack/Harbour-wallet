import React, { useEffect, useState } from 'react';
import browser from 'webextension-polyfill';
import { T } from './theme';
import { Biometrics, biometricAvailability, isUserCancel, workerChallenge, type PasskeyProof } from '../core/passkey';
import { RevealGate } from './wallet/revealGate';

type Bg = (m: any) => Promise<any>;

// A browser popup / side panel closes the moment the OS biometric sheet takes focus, which kills the WebAuthn call.
// TW therefore runs every biometric step in a full tab (unlock.js: `isPopup ? open(UNLOCK+"?biometrics=true")`).
export async function isPopupContext(): Promise<boolean> {
  try { return !(await browser.tabs.getCurrent()); } catch { return true; }
}
export async function openInTab(query: string): Promise<void> {
  await browser.tabs.create({ url: browser.runtime.getURL('src/popup/index.html') + query });
}

export function useBiometricAvailability(): { available: boolean; name: string } {
  const [s, setS] = useState({ available: false, name: 'Biometrics' });
  useEffect(() => { let dead = false; void biometricAvailability().then((r) => { if (!dead) setS(r); }); return () => { dead = true; }; }, []);
  return s;
}

export interface PasskeyStatus { enabled: boolean; credentialId: string | null; isPasswordGenerated: boolean; legacy?: boolean; needsReenrol?: boolean }
export async function loadPasskeyStatus(bg: Bg): Promise<PasskeyStatus> {
  try { const r = await bg({ type: 'passkeyStatus' }); if (r?.ok) return { enabled: !!r.enabled, credentialId: r.credentialId ?? null, isPasswordGenerated: !!r.isPasswordGenerated, legacy: !!r.legacy, needsReenrol: !!r.needsReenrol }; } catch { /* fall through */ }
  return { enabled: false, credentialId: null, isPasswordGenerated: false };
}

// Authenticator -> secret -> background unlock. Resolves { ok:false, cancelled:true } when the user dismisses the prompt.
// HW-2026-001: `legacy` (pre-PRF seal) is only honoured by the background for password-less wallets, so they can add a password.
export async function biometricUnlock(bg: Bg, credentialId: string, legacy = false): Promise<{ ok: true } | { ok: false; error: string; cancelled?: boolean }> {
  try {
    const b = new Biometrics(); const { secret, proof } = legacy ? { ...(await b.legacyLogin(credentialId)), proof: undefined } : await b.login(credentialId, await workerChallenge(bg));
    const r = await bg({ type: 'passkeyUnlock', secret, proof });
    return r?.ok ? { ok: true } : { ok: false, error: r?.error || 'Biometric unlock failed' };
  } catch (e: any) {
    if (isUserCancel(e)) return { ok: false, error: '', cancelled: true };
    return { ok: false, error: e?.message || 'Biometrics failed' };
  }
}

export type EnrollStage = 'idle' | 'register' | 'verify' | 'save' | 'done';
// Register + verify a new credential (TW: SetBiometrics). The caller seals it with `passkeyEnroll` once the wallet exists.
/** What the worker needs to seal AND later verify the credential (L-01): the PRF secret, the credential's public key, and its first assertion over a worker challenge. */
export interface Enrolment { secret: string; credentialId: string; publicKey: string; alg: number; proof: PasskeyProof }
export async function registerBiometrics(onStage: (s: EnrollStage) => void, bg: Bg): Promise<Enrolment> {
  const b = new Biometrics();
  onStage('register');
  const made = await b.create();
  onStage('verify');
  const { secret, proof } = await b.verify({ credential: made.credential }, await workerChallenge(bg));
  return { secret, credentialId: made.credentialId, publicKey: made.publicKey, alg: made.alg, proof };
}

// PT-01: turning biometrics on needs the password first (checked by the worker; asked for here BEFORE the OS biometric sheet so the
// user never registers a credential that then cannot be saved). Onboarding already holds a fresh password grant and skips the prompt.
export const BiometricEnroll: React.FC<{ bg: Bg; name: string; onDone: () => void; onBack?: () => void }> = (props) => {
  const { bg } = props; const [authed, setAuthed] = useState<boolean | null>(null);
  useEffect(() => { void bg({ type: 'reauthStatus', purpose: 'manage', method: 'password' }).then((r) => setAuthed(!!r?.valid)).catch(() => setAuthed(false)); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (authed === null) return null;
  if (!authed) return <div style={{ padding: 20, maxWidth: 420, margin: '0 auto' }}><RevealGate bg={bg} purpose="manage" passwordOnly message={`turn on ${props.name}`} onGranted={() => setAuthed(true)} onCancel={props.onBack ?? props.onDone}/></div>;
  return <BiometricEnrollInner {...props}/>;
};
const BiometricEnrollInner: React.FC<{ bg: Bg; name: string; onDone: () => void; onBack?: () => void }> = ({ bg, name, onDone, onBack }) => {
  const [stage, setStage] = useState<EnrollStage>('idle'); const [err, setErr] = useState('');
  const busy = stage !== 'idle' && stage !== 'done';
  const label = { idle: `Set up ${name}`, register: 'Registering…', verify: 'Verifying…', save: 'Saving…', done: 'Done' }[stage];
  const run = async () => {
    setErr('');
    try {
      const enrolment = await registerBiometrics(setStage, bg);
      setStage('save');
      const r = await bg({ type: 'passkeyEnroll', ...enrolment });
      if (!r?.ok) throw new Error(r?.error === 'LOCKED' ? 'Unlock Harbour first.' : r?.error === 'AUTH_REQUIRED' ? 'Your password confirmation expired. Go back and try again.' : r?.error || 'Could not save biometrics');
      setStage('done'); setTimeout(onDone, 900);
    } catch (e: any) { setStage('idle'); if (!isUserCancel(e)) setErr(e?.message || 'Biometrics failed'); }
  };
  const step = (n: number, text: string) => { const idx = { idle: 0, register: 0, verify: 1, save: 2, done: 3 }[stage]; const on = idx > n; return <div style={{ display: 'flex', gap: 10, alignItems: 'center', color: on ? T.accent : T.sub, fontWeight: 600, marginTop: 8 }}><span style={{ width: 18, height: 18, borderRadius: 999, border: `2px solid ${on ? T.accent : T.border}`, background: on ? T.accent : 'transparent' }} />{text}</div>; };
  return (
    <div style={{ padding: 20, maxWidth: 420, margin: '0 auto' }} data-testid="biometric-enroll">
      {onBack && <button type="button" onClick={onBack} style={{ border: 'none', background: 'none', color: T.sub, cursor: 'pointer', padding: 0, marginBottom: 12 }}>‹ Back</button>}
      <h2 style={{ margin: '8px 0 4px' }}>Biometric authentication</h2>
      <div style={{ color: T.sub, marginBottom: 18 }}>A secure and simple way to unlock your wallet with {name}. Your password stays required as a fallback.</div>
      {busy && <div>{step(0, 'Register biometrics')}{step(1, 'Verify biometrics')}{step(2, 'Save')}</div>}
      {err && <div role="alert" style={{ color: T.error, fontSize: 13, margin: '12px 0' }}>{err}</div>}
      <button type="button" data-testid="biometric-enroll-btn" disabled={busy || stage === 'done'} onClick={run}
        style={{ width: '100%', padding: '14px 16px', borderRadius: 999, border: 'none', background: busy ? T.bgAlt : T.accent, color: busy ? T.sub : '#fff', fontWeight: 700, fontSize: 15, cursor: busy ? 'not-allowed' : 'pointer', marginTop: 16 }}>{label}</button>
    </div>
  );
};
