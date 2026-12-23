// Worker-side WebAuthn assertion check (adversarial review 2026-12-22, L-01).
//
// Before this, the popup generated the WebAuthn challenge, checked it itself and sent the worker only the PRF secret. The PRF salt is a
// constant, so that secret is the same on every use: whoever read it once from a page could replay it forever, and "confirm with
// biometrics" proved nothing about the user being present. Now the WORKER issues a single-use challenge, and accepts a biometric step
// only with an assertion signed by the enrolled credential over that challenge (W3C WebAuthn Level 3, §7.2 "Verifying an Authentication
// Assertion": type, challenge, origin, rpIdHash, UP and UV flags, signature over authenticatorData || SHA-256(clientDataJSON)).
// The credential's public key is captured at enrolment (AuthenticatorAttestationResponse.getPublicKey(), SubjectPublicKeyInfo DER).
export interface PasskeyProof { credentialId: string; authenticatorData: string; clientDataJSON: string; signature: string }
export interface PasskeyKey { publicKey: string; alg: number }
/** COSE algorithms Harbour enrols with (core/passkey.ts pubKeyCredParams): ES256, EdDSA, RS256. */
export const SUPPORTED_ALGS = [-7, -8, -257] as const;

export class PasskeyProofError extends Error { constructor(public reason: string) { super('Biometric verification failed'); this.name = 'PasskeyProofError'; } }
const fail = (reason: string): never => { throw new PasskeyProofError(reason); };

export function b64urlToBytes(s: unknown, max = 16_384): Uint8Array {
  if (typeof s !== 'string' || s.length > max || !/^[A-Za-z0-9_-]*={0,2}$/.test(s)) fail('encoding');
  const b = (s as string).replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b + '='.repeat((4 - (b.length % 4)) % 4)), (c) => c.charCodeAt(0));
}
export const bytesToB64url = (u: Uint8Array): string => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'); };
export const hexToBytes = (h: unknown): Uint8Array => { if (typeof h !== 'string' || h.length > 4096 || h.length % 2 || !/^[0-9a-f]*$/i.test(h)) fail('hex'); return Uint8Array.from((h as string).match(/../g) ?? [], (x) => parseInt(x, 16)); };
const sha256 = async (b: Uint8Array): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** ASN.1 DER ECDSA signature -> IEEE P1363 r||s (what WebCrypto verifies). Authenticators return DER for ES256. */
export function derToP1363(der: Uint8Array, size = 32): Uint8Array {
  let i = 0; const take = () => { if (i >= der.length) fail('der'); return der[i++]; };
  if (take() !== 0x30) fail('der');
  let len = take(); if (len & 0x80) { const n = len & 0x7f; if (n !== 1) fail('der'); len = take(); }
  if (len !== der.length - i) fail('der');
  const int = (): Uint8Array => {
    if (take() !== 0x02) fail('der'); const n = take(); if (n < 1 || n > size + 1 || i + n > der.length) fail('der');
    let v = der.subarray(i, i + n); i += n; while (v.length > size && v[0] === 0) v = v.subarray(1); if (v.length > size) fail('der');
    const out = new Uint8Array(size); out.set(v, size - v.length); return out;
  };
  const r = int(); const s = int(); if (i !== der.length) fail('der');
  const out = new Uint8Array(size * 2); out.set(r, 0); out.set(s, size); return out;
}

async function verifySignature(key: PasskeyKey, data: Uint8Array, sig: Uint8Array): Promise<boolean> {
  const spki = hexToBytes(key.publicKey);
  try {
    if (key.alg === -7) {
      const k = await crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, derToP1363(sig), data);
    }
    if (key.alg === -8) {
      const k = await crypto.subtle.importKey('spki', spki, { name: 'Ed25519' }, false, ['verify']);
      return await crypto.subtle.verify({ name: 'Ed25519' }, k, sig, data);
    }
    if (key.alg === -257) {
      const k = await crypto.subtle.importKey('spki', spki, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
      return await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, k, sig, data);
    }
  } catch (e) { if (e instanceof PasskeyProofError) throw e; return false; }
  return fail('alg');
}

/** Checks a WebAuthn get() assertion; throws PasskeyProofError (message "Biometric verification failed") on any mismatch. */
export async function verifyAssertion(proof: unknown, o: { key: PasskeyKey; credentialId: string; challenge: string; rpId: string; origin: string }): Promise<void> {
  const p = proof as PasskeyProof;
  if (!p || typeof p !== 'object') fail('missing');
  if (typeof p.credentialId !== 'string' || p.credentialId.toLowerCase() !== o.credentialId.toLowerCase()) fail('credential');
  if (!(SUPPORTED_ALGS as readonly number[]).includes(o.key.alg)) fail('alg');
  const clientData = b64urlToBytes(p.clientDataJSON);
  let cd: any; try { cd = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clientData)); } catch { fail('clientData'); }
  if (cd?.type !== 'webauthn.get') fail('type');
  if (typeof cd.challenge !== 'string' || cd.challenge !== o.challenge) fail('challenge');
  if (cd.origin !== o.origin) fail('origin');
  if (cd.crossOrigin === true) fail('crossOrigin');
  const authData = b64urlToBytes(p.authenticatorData);
  if (authData.length < 37) fail('authData');
  if (!equal(authData.subarray(0, 32), await sha256(new TextEncoder().encode(o.rpId)))) fail('rpId');
  const flags = authData[32];
  if (!(flags & 0x01)) fail('userPresent');
  if (!(flags & 0x04)) fail('userVerified');
  const signed = new Uint8Array(authData.length + 32); signed.set(authData, 0); signed.set(await sha256(clientData), authData.length);
  if (!(await verifySignature(o.key, signed, b64urlToBytes(p.signature)))) fail('signature');
}

/** The challenge a proof claims to answer (read before verification so the worker can consume exactly that single-use challenge). */
export function proofChallenge(proof: unknown): string | null {
  try { const cd = JSON.parse(new TextDecoder().decode(b64urlToBytes((proof as PasskeyProof)?.clientDataJSON))); return typeof cd?.challenge === 'string' ? cd.challenge : null; } catch { return null; }
}
