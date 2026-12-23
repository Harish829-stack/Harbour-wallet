// Biometric (passkey) support, mirroring the Trust Wallet extension 26.41.0 (REA: chunks/biometrics-CO4_TFG1.js,
// useAvailableBiometricName-lo1nd3PA.js, useAuthenticateWithBiometrics-BLIwCDAo.js).
//
// Design recovered from the bundle [certain]:
//  * WebAuthn resident credential. rp.id = this page's hostname (the extension id), user.id = 32 random bytes,
//    pubKeyCredParams ES256/RS256/EdDSA, resident key required, userVerification "preferred" on create, "required" on get.
//  * TW used the 32 random user.id bytes as the secret (returned as `userHandle`). HW-2026-001: the user handle is NOT a
//    secret (it is stored in clear by the authenticator and returned without proof of key possession), so Harbour instead
//    derives the secret from the WebAuthn PRF extension (CTAP2 hmac-secret): a 32-byte HMAC computed INSIDE the
//    authenticator from a per-credential key, released only after user verification. No PRF support = no biometrics.
//  * Credentials sealed with the old userHandle scheme are "legacy": see passkeyService (they must be re-enrolled).
//  * Challenge is a fresh random 32 bytes; the assertion's clientDataJSON.challenge must equal it (base64url).
//  * Create is followed by an immediate verify (get) that must produce the PRF secret before biometrics are turned on.
export const toHex = (b: ArrayBuffer | Uint8Array): string => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
export const fromHex = (h: string): Uint8Array => {
  if (!/^([0-9a-f]{2})*$/i.test(h)) throw new Error('Invalid hex');
  return Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
};
const chunkedBinary = (u: Uint8Array): string => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return s; };
export const b64url = (b: ArrayBuffer | Uint8Array): string => btoa(chunkedBinary(b instanceof Uint8Array ? b : new Uint8Array(b))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
export const SECRET_HEX = /^[0-9a-f]{64}$/;

/** L-01: what the worker verifies (core/webauthn.ts): the assertion over ITS challenge, signed by the enrolled credential. */
export interface PasskeyProof { credentialId: string; authenticatorData: string; clientDataJSON: string; signature: string }
const proofOf = (res: any): PasskeyProof => ({ credentialId: toHex(res.rawId), authenticatorData: b64url(res.response.authenticatorData), clientDataJSON: b64url(res.response.clientDataJSON), signature: b64url(res.response.signature) });
const fromB64url = (s: string): Uint8Array => { const b = s.replace(/-/g, '+').replace(/_/g, '/'); return Uint8Array.from(atob(b + '='.repeat((4 - (b.length % 4)) % 4)), (c) => c.charCodeAt(0)); };

/** A single-use challenge from the worker (`passkeyChallenge`, L-01): the worker, not the page, decides what the authenticator signs. */
export async function workerChallenge(bg: (m: any) => Promise<any>): Promise<string> {
  const r = await bg({ type: 'passkeyChallenge' }).catch(() => null);
  if (!r?.ok || typeof r.challenge !== 'string') throw new BiometricsError('Biometrics are unavailable right now. Use your password.', 'no_challenge');
  return r.challenge;
}

export class BiometricsError extends Error { constructor(message: string, public code: string) { super(message); this.name = 'BiometricsError'; } }

// User cancelled / timed out / dismissed the OS prompt: not worth a scary error message.
export const isUserCancel = (e: unknown): boolean => {
  const x = e as { name?: string; message?: string } | undefined;
  const name = x?.name ?? ''; const msg = String(x?.message ?? '').toLowerCase();
  return ['AbortError', 'NotAllowedError', 'TimeoutError'].includes(name) || ['cancel', 'abort', 'timeout', 'timed out', 'not allowed'].some((m) => msg.includes(m));
};

export interface CredentialsLike { create(o: any): Promise<any>; get(o: any): Promise<any> }
const random32 = () => crypto.getRandomValues(new Uint8Array(32));

/** PRF input. Not secret: it only domain-separates Harbour's use of the credential's PRF key. */
export const PRF_SALT = new TextEncoder().encode('harbour-wallet/biometric-unlock/prf-v1').slice(0, 32);
export const PRF_SCHEME = 'prf-v1' as const;
const prfOf = (res: any): Uint8Array | null => {
  const first = res?.getClientExtensionResults?.()?.prf?.results?.first;
  if (!first) return null;
  const b = first instanceof Uint8Array ? first : new Uint8Array(first instanceof ArrayBuffer ? first : (first.buffer ?? first));
  return b.length === 32 ? b : null;
};
const prfMissing = () => new BiometricsError('This device cannot protect your wallet with biometrics (no WebAuthn PRF support). Use your password.', 'prf_unsupported');

export class Biometrics {
  static abortController: AbortController | null = null;
  constructor(private credentials: CredentialsLike = navigator.credentials as unknown as CredentialsLike, private rpId: string = typeof location !== 'undefined' ? location.hostname : '') {}

  private challengeMatches(challenge: Uint8Array, cred: any): boolean {
    try { return b64url(challenge) === JSON.parse(new TextDecoder().decode(cred.response.clientDataJSON)).challenge; } catch { return false; }
  }

  /** `publicKey` (SPKI hex) and `alg` (COSE) are saved by the worker so it can verify later assertions itself (L-01). */
  async create(): Promise<{ credentialId: string; credential: any; publicKey: string; alg: number }> {
    const credential = await this.credentials.create({ publicKey: {
      challenge: random32(),
      rp: { name: 'Harbour-Wallet-Extension', id: this.rpId },
      user: { id: random32(), name: 'Harbour-Wallet-Extension', displayName: 'Harbour Wallet' }, // random, not a secret
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }, { type: 'public-key', alg: -8 }],
      // PT-01: "biometrics" means THIS device's built-in authenticator (Touch ID, Windows Hello face/fingerprint/PIN, Android screen
      // lock). A roaming key or another phone cannot be enrolled; devices without one keep password-only unlock.
      authenticatorSelection: { authenticatorAttachment: 'platform', requireResidentKey: true, residentKey: 'required', userVerification: 'required' },
      hints: ['client-device'],
      extensions: { prf: {} },
      timeout: 60_000,
    } });
    if (!credential) throw new BiometricsError('Failed to create credential', 'create_failed');
    if (credential.getClientExtensionResults?.()?.prf?.enabled !== true) throw prfMissing();
    const spki = credential.response?.getPublicKey?.(); const alg = credential.response?.getPublicKeyAlgorithm?.();
    if (!spki || typeof alg !== 'number') throw new BiometricsError('This browser did not provide the biometric public key. Update Chrome and try again.', 'no_public_key');
    return { credentialId: toHex(credential.rawId), credential, publicKey: toHex(spki), alg };
  }

  /** `challenge` (base64url) comes from the worker (`passkeyChallenge`); the worker checks the returned proof, so the page's own check below is only a UX guard. */
  private async assert(allow: Uint8Array | ArrayBuffer, transports?: string[], signal?: AbortSignal, workerChallenge?: string): Promise<{ secret: string; proof: PasskeyProof }> {
    const challenge = workerChallenge ? fromB64url(workerChallenge) : random32();
    const res = await this.credentials.get({ publicKey: { challenge, allowCredentials: [{ id: allow, type: 'public-key', ...(transports ? { transports } : {}) }], userVerification: 'required', timeout: 60_000, extensions: { prf: { eval: { first: PRF_SALT } } } }, ...(signal ? { signal } : {}) });
    if (!res) throw new BiometricsError('Auth error.', 'no_result');
    if (!this.challengeMatches(challenge, res)) throw new BiometricsError('Invalid challenge.', 'bad_challenge');
    const out = prfOf(res); if (!out) throw prfMissing();
    try { return { secret: toHex(out), proof: proofOf(res) }; } finally { out.fill(0); }
  }

  /** Confirms the fresh credential evaluates PRF and returns the derived secret (to seal the vault keys under). */
  async verify({ credential }: { credential: any }, challenge?: string): Promise<{ secret: string; proof: PasskeyProof }> {
    return this.assert(credential.rawId, credential.response?.getTransports?.(), undefined, challenge);
  }

  async login(credentialIdHex: string, challenge?: string): Promise<{ secret: string; proof: PasskeyProof }> {
    Biometrics.abortController?.abort();
    const ac = new AbortController(); Biometrics.abortController = ac;
    return this.assert(fromHex(credentialIdHex), undefined, ac.signal, challenge);
  }

  /** Legacy (pre-PRF) credential: returns the user handle. Only used to let a password-less legacy wallet add a password. */
  async legacyLogin(credentialIdHex: string): Promise<{ secret: string }> {
    const challenge = random32();
    const res = await this.credentials.get({ publicKey: { challenge, allowCredentials: [{ id: fromHex(credentialIdHex), type: 'public-key' }], userVerification: 'required', timeout: 60_000 } });
    const handle = res?.response?.userHandle;
    if (!handle) throw new BiometricsError('Lost secret.', 'no_user_handle');
    if (!this.challengeMatches(challenge, res)) throw new BiometricsError('Invalid challenge.', 'bad_challenge');
    return { secret: toHex(handle) };
  }
}

// ---- which biometric does this device offer (TW: detectBiometricCapabilities / getPrimaryBiometricMethod)
export type Platform = 'macos' | 'windows' | 'linux' | 'unknown';
export const detectPlatform = (ua: string = typeof navigator !== 'undefined' ? navigator.userAgent : ''): Platform => {
  const u = ua.toLowerCase();
  return u.includes('mac os') || u.includes('macintosh') ? 'macos' : u.includes('windows') ? 'windows' : u.includes('linux') ? 'linux' : 'unknown';
};
export const BIOMETRIC_NAME: Record<Platform, string> = { macos: 'Touch ID', windows: 'Windows Hello', linux: 'Fingerprint', unknown: 'Passkey' };
export async function biometricAvailability(ua?: string, pk: any = typeof PublicKeyCredential !== 'undefined' ? PublicKeyCredential : undefined): Promise<{ available: boolean; name: string }> {
  const platform = detectPlatform(ua);
  if (!pk || typeof navigator === 'undefined' || !navigator.credentials) return { available: false, name: BIOMETRIC_NAME[platform] };
  let ok = false;
  try { ok = !!(await pk.isUserVerifyingPlatformAuthenticatorAvailable?.()); } catch { ok = false; }
  return { available: ok, name: ok ? BIOMETRIC_NAME[platform] : 'Biometrics' };
}
