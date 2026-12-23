// Background half of biometric unlock (TW: PasskeyService, storage key "passkey:vault").
// TW encrypts the wallet's derived password under a key derived from the passkey secret; Harbour does the same with the
// derived vault keys, so the user's password is never stored. Only someone holding the authenticator (and passing its
// user verification) can recover the 32-byte secret and therefore these keys.
import * as passworder from './passworder';
import { local, session, KEYS } from './storage';
import { SECRET_HEX, PRF_SCHEME } from './passkey';
import { verifyAssertion, proofChallenge, bytesToB64url, SUPPORTED_ALGS, type PasskeyKey } from './webauthn';

// HW-2026-001: `scheme: 'prf-v1'` seals are keyed by the authenticator's PRF output. A seal without it is LEGACY: it was keyed
// by the WebAuthn user handle, which is not a secret, so anyone with a copy of storage could open it without the authenticator.
//  * legacy + the wallet has a password: the seal is deleted (on biometric attempt or password unlock); the user turns
//    biometrics on again from Settings, which needs PRF.
//  * legacy + password-less wallet (older builds): one legacy biometric unlock is still allowed so the user can add a
//    password (the only way back in); adding the password deletes the legacy seal.
// L-01: `publicKey` (SPKI hex) + `alg` (COSE) let the worker verify a fresh WebAuthn assertion. Seals enrolled before 2026-12-23 have none:
// they still unlock, but cannot vouch for a sensitive step (reveal, approvals, authenticator changes) until biometrics are set up again.
export interface PasskeyMeta { credentialId: string; isPasswordGenerated: boolean; createdAt: number; scheme?: typeof PRF_SCHEME; legacy?: boolean; publicKey?: string; alg?: number }
interface Sealed { passwordKey: string; unlockKey: string }

export async function passkeyMeta(): Promise<PasskeyMeta | null> {
  const m = await local.get<PasskeyMeta>(KEYS.PASSKEY); const v = await local.get<string>(KEYS.PASSKEY_VAULT);
  return m && typeof m.credentialId === 'string' && v ? { ...m, legacy: m.scheme !== PRF_SCHEME } : null;
}

/** Drops a legacy (user-handle) seal on a wallet that has a password. Returns true if one was removed. */
export async function dropLegacyPasskey(): Promise<boolean> {
  const m = await passkeyMeta();
  if (!m?.legacy || m.isPasswordGenerated) return false;
  await removePasskey(); return true;
}

// Seal the CURRENT session's unlock material (wallet must be unlocked) under the PRF-derived passkey secret.
export async function enrollPasskey(secret: string, credentialId: string, isPasswordGenerated = false, key?: PasskeyKey): Promise<void> {
  if (!SECRET_HEX.test(secret)) throw new Error('INVALID_PASSKEY_SECRET');
  if (!/^[0-9a-f]+$/i.test(credentialId) || credentialId.length > 2048) throw new Error('INVALID_PASSKEY_ID');
  const passwordKey = await session.get<string>(KEYS.PASSWORD); const unlockKey = await session.get<string>(KEYS.UNLOCK);
  if (!passwordKey || !unlockKey) throw new Error('FORBIDDEN_REQUEST');
  const sealed: Sealed = { passwordKey, unlockKey };
  await local.set(KEYS.PASSKEY_VAULT, await passworder.encrypt(secret, sealed));
  await local.set(KEYS.PASSKEY, { credentialId, isPasswordGenerated, createdAt: Date.now(), scheme: PRF_SCHEME, ...(key ? { publicKey: key.publicKey.toLowerCase(), alg: key.alg } : {}) } satisfies PasskeyMeta);
}

export async function removePasskey(): Promise<void> { await local.remove(KEYS.PASSKEY); await local.remove(KEYS.PASSKEY_VAULT); }

// Recover the unlock material. `checkVault` must prove the keys really open the vault before they become the session.
export async function unlockWithPasskey(secret: string, checkVault: (unlockKey: string) => Promise<void>): Promise<void> {
  if (!SECRET_HEX.test(secret)) throw new Error('INVALID_PASSKEY_SECRET');
  const meta = await passkeyMeta();
  if (meta?.legacy && !meta.isPasswordGenerated) { await removePasskey(); throw new Error(LEGACY_MSG); }
  const blob = await local.get<string>(KEYS.PASSKEY_VAULT);
  if (!blob) throw new Error('BIOMETRICS_NOT_SET_UP');
  let sealed: Sealed;
  try { sealed = await passworder.decrypt<Sealed>(secret, blob); } catch { throw new Error('Biometric verification failed'); }
  if (!sealed?.passwordKey || !sealed?.unlockKey) throw new Error('Biometric verification failed');
  try { await checkVault(sealed.unlockKey); } catch { throw new Error('Biometric unlock is out of date. Unlock with your password and set it up again.'); }
  await session.set(KEYS.PASSWORD, sealed.passwordKey);
  await session.set(KEYS.UNLOCK, sealed.unlockKey);
}

export const LEGACY_MSG = 'Biometric unlock was upgraded for security. Unlock with your password, then turn biometrics on again in Settings.';

// Re-authentication (no session change): the secret must open the sealed blob AND the unlock key inside must match the live
// session, i.e. it is the same wallet the user is looking at. Legacy seals are refused unless `allowLegacy` (add-password only).
export async function verifyPasskeySecret(secret: string, opts: { allowLegacy?: boolean } = {}): Promise<void> {
  if (!SECRET_HEX.test(secret)) throw new Error('INVALID_PASSKEY_SECRET');
  const meta = await passkeyMeta();
  if (meta?.legacy && !opts.allowLegacy) throw new Error(LEGACY_MSG);
  const blob = await local.get<string>(KEYS.PASSKEY_VAULT);
  if (!blob) throw new Error('BIOMETRICS_NOT_SET_UP');
  let sealed: Sealed;
  try { sealed = await passworder.decrypt<Sealed>(secret, blob); } catch { throw new Error('Biometric verification failed'); }
  const live = await session.get<string>(KEYS.UNLOCK);
  if (!live || sealed?.unlockKey !== live) throw new Error('Biometric verification failed');
}

// ---------------------------------------------------------------- L-01: user presence, verified in the worker
const CHALLENGE_KEY = 'wallet:passkeyChallenge';
const CHALLENGE_TTL_MS = 2 * 60_000;
export const REENROL_MSG = 'Biometrics need to be set up again before they can confirm this. Use your password now, then turn biometrics off and on again in Settings › Security.';
/** The relying party the extension's WebAuthn calls use: rp.id = the extension id, origin = its chrome-extension:// origin. */
export function passkeyRp(): { rpId: string; origin: string } {
  const id = String((globalThis as any).chrome?.runtime?.id ?? '');
  if (!id) throw new Error('Biometric verification failed');
  return { rpId: id, origin: `chrome-extension://${id}` };
}
/** A fresh single-use challenge for the next WebAuthn ceremony (2 minutes). Issuing a new one replaces the previous one. */
export async function issuePasskeyChallenge(): Promise<string> {
  const challenge = bytesToB64url(crypto.getRandomValues(new Uint8Array(32)));
  await session.set(CHALLENGE_KEY, { challenge, exp: Date.now() + CHALLENGE_TTL_MS });
  return challenge;
}
let challengeQueue: Promise<unknown> = Promise.resolve();
/** True once: the stored challenge is removed whether or not it matched (a failed attempt needs a new ceremony). */
function consumeChallenge(challenge: string | null): Promise<boolean> {
  const run = challengeQueue.then(async () => {
    const c = await session.get<{ challenge: string; exp: number }>(CHALLENGE_KEY); await session.remove(CHALLENGE_KEY);
    return !!challenge && !!c && c.challenge === challenge && c.exp >= Date.now();
  });
  challengeQueue = run.then(() => undefined, () => undefined);
  return run;
}
async function checkProof(proof: unknown, key: PasskeyKey, credentialId: string): Promise<void> {
  if (!(await consumeChallenge(proofChallenge(proof)))) throw new Error('Biometric confirmation expired. Try again.');
  try { await verifyAssertion(proof, { key, credentialId, challenge: proofChallenge(proof)!, ...passkeyRp() }); }
  catch { throw new Error('Biometric verification failed'); }
}
export const validKey = (k: unknown): k is PasskeyKey => !!k && typeof (k as any).publicKey === 'string' && /^[0-9a-f]{40,2048}$/i.test((k as any).publicKey) && (SUPPORTED_ALGS as readonly number[]).includes((k as any).alg);
/** Enrolment: the credential that produced the PRF secret must also sign the worker's challenge with the public key being saved. */
export async function verifyEnrolmentProof(proof: unknown, credentialId: string, key: unknown): Promise<PasskeyKey> {
  if (!validKey(key)) throw new Error('This browser did not provide the biometric public key. Update Chrome and try again.');
  await checkProof(proof, key, credentialId);
  return { publicKey: key.publicKey.toLowerCase(), alg: key.alg };
}
/** A sensitive step confirmed with biometrics: a fresh assertion by the ENROLLED credential over the worker's challenge. */
export async function verifyPasskeyPresence(proof: unknown): Promise<void> {
  const meta = await passkeyMeta(); if (!meta) throw new Error('BIOMETRICS_NOT_SET_UP');
  if (meta.legacy) throw new Error(LEGACY_MSG);
  if (!validKey({ publicKey: meta.publicKey, alg: meta.alg })) throw new Error(REENROL_MSG);
  await checkProof(proof, { publicKey: meta.publicKey!, alg: meta.alg! }, meta.credentialId);
}
/** Whether the enrolled credential can be verified in the worker (false for seals made before L-01). */
export const presenceVerifiable = (m: PasskeyMeta | null): boolean => !!m && !m.legacy && validKey({ publicKey: m.publicKey, alg: m.alg });
