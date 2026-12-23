// A software WebAuthn authenticator for tests (adversarial review L-01): real keys (ES256 / EdDSA / RS256), real signatures over
// authenticatorData || SHA-256(clientDataJSON), a real rpIdHash and UP/UV flags, so the worker's verifier (src/core/webauthn.ts) is
// exercised end to end. The PRF output is an HMAC of the salt under a per-credential key, like CTAP2 hmac-secret.
import { createHash, createHmac, randomBytes } from 'node:crypto';

const subtle = globalThis.crypto.subtle;
export const b64url = (u) => Buffer.from(u).toString('base64url');
const hex = (u) => Buffer.from(u).toString('hex');
const sha256 = (u) => new Uint8Array(createHash('sha256').update(Buffer.from(u)).digest());
const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };

/** IEEE P1363 r||s -> ASN.1 DER, the encoding real authenticators return for ES256. */
export function p1363ToDer(sig) {
  const int = (b) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; let v = b.subarray(i); if (v[0] & 0x80) v = concat(Uint8Array.of(0), v); return concat(Uint8Array.of(0x02, v.length), v); };
  const body = concat(int(sig.subarray(0, 32)), int(sig.subarray(32)));
  return concat(Uint8Array.of(0x30, body.length), body);
}

const ALGS = {
  [-7]: { gen: { name: 'ECDSA', namedCurve: 'P-256' }, sign: { name: 'ECDSA', hash: 'SHA-256' } },
  [-8]: { gen: { name: 'Ed25519' }, sign: { name: 'Ed25519' } },
  [-257]: { gen: { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, sign: { name: 'RSASSA-PKCS1-v1_5' } },
};

export async function softAuthenticator({ rpId = 'test', alg = -7, prfKey = 'prf-key-1' } = {}) {
  const a = ALGS[alg]; const kp = await subtle.generateKey(a.gen, true, ['sign', 'verify']);
  const spki = new Uint8Array(await subtle.exportKey('spki', kp.publicKey));
  const rawId = new Uint8Array(randomBytes(16)); const credentialId = hex(rawId);
  const prf = (salt) => new Uint8Array(createHmac('sha256', prfKey).update(Buffer.from(salt)).digest());
  async function assertion(challengeB64, o = {}) {
    const clientDataJSON = new TextEncoder().encode(JSON.stringify({ type: o.type ?? 'webauthn.get', challenge: challengeB64, origin: o.origin ?? `chrome-extension://${rpId}`, crossOrigin: o.crossOrigin ?? false }));
    const authenticatorData = concat(sha256(o.rpId ?? rpId), Uint8Array.of(o.flags ?? 0x05), Uint8Array.of(0, 0, 0, 7));
    let signature = new Uint8Array(await subtle.sign(a.sign, kp.privateKey, concat(authenticatorData, sha256(clientDataJSON))));
    if (alg === -7) signature = p1363ToDer(signature);
    return { rawId, clientDataJSON, authenticatorData, signature };
  }
  return {
    credentialId, rawId, publicKey: hex(spki), alg, prf,
    /** The JSON proof the popup sends to the worker. */
    async proof(challengeB64, o = {}) {
      const r = await assertion(challengeB64, o);
      return { credentialId: o.credentialId ?? credentialId, authenticatorData: b64url(r.authenticatorData), clientDataJSON: b64url(r.clientDataJSON), signature: b64url(o.signature ?? r.signature) };
    },
    /** navigator.credentials-shaped API for the popup-side Biometrics class. */
    credentials: {
      async create(o) { return { rawId: rawId.buffer, response: { getTransports: () => ['internal'], getPublicKey: () => spki.buffer, getPublicKeyAlgorithm: () => alg }, getClientExtensionResults: () => ({ prf: { enabled: !!o.publicKey.extensions?.prf } }) }; },
      async get(o) {
        const r = await assertion(b64url(new Uint8Array(o.publicKey.challenge)));
        const salt = o.publicKey.extensions?.prf?.eval?.first;
        return { rawId: rawId.buffer, response: { clientDataJSON: r.clientDataJSON.buffer, authenticatorData: r.authenticatorData.buffer, signature: r.signature.buffer }, getClientExtensionResults: () => (salt ? { prf: { results: { first: prf(salt).buffer } } } : {}) };
      },
    },
  };
}

/** Worker message fields for an enrolment: PRF secret, public key, and the first assertion over the worker's challenge. */
export async function enrolment(auth, challenge, secret) {
  return { secret, credentialId: auth.credentialId, publicKey: auth.publicKey, alg: auth.alg, proof: await auth.proof(challenge) };
}
