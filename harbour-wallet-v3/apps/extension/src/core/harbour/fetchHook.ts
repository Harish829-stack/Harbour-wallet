// Makes the Harbour API look like an ordinary JSON-RPC endpoint to the rest of the wallet. rpc.ts hands out
// `${HB_API_URL}/v1/rpc/<chain>` for Harbour networks; this wrapper signs those requests with the device key and turns
// `eth_sendRawTransaction` into POST /v1/tx/<chain>/broadcast (sender checks, tracking, idempotency, friendly errors).
// viem clients, the activity engine, gas quotes and dApp calls therefore all use the backend without changes.
import { HB_API_URL, familyOfBackend } from './config';
import { signedRequest, broadcastTx, setRawFetch, HarbourApiError } from './client';
import { keccak256 } from 'viem';
import { b58decode, b58encode, b64ToBytes } from '../provider/base58';

const PREFIX = `${HB_API_URL}/v1/rpc/`;
const GW_PREFIX = `${HB_API_URL}/v1/gw/`;
const SERVICE_PREFIXES = [`${HB_API_URL}/v1/swap/`, `${HB_API_URL}/v1/earn/`]; // backend swap / earn services: signed like the gateway
let onBroadcast: ((chain: string, hash: string) => void) | null = null;
/** Called after the API accepted a broadcast (the service worker refreshes its realtime subscriptions). */
export const setBroadcastListener = (f: (chain: string, hash: string) => void): void => { onBroadcast = f; };
/** Same upstream for a send flow (nonce -> estimate -> broadcast): one session id per chain per minute. */
export const sessionFor = (chain: string): string => `${chain}-${Math.floor(Date.now() / 60_000)}`;
const rpcReply = (id: unknown, body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, ...body }), { status, headers: { 'Content-Type': 'application/json' } });

// ---------- networks the backend does not serve ----------
// A backend can run with fewer networks than the build knows (ENABLED_CHAINS). It answers 404 `unknown_chain` for the others; without
// this, every gas quote / balance / dApp read on such a network failed (8 failed eth_gasPrice per Trending visit in the 2026-11-19
// capture). The first refusal marks the network for a while and the same JSON-RPC request is sent to its public endpoints instead.
export const UNSERVED_RETRY_MS = 10 * 60_000;
const unserved = new Map<string, number>();
export const isUnserved = (chain: string, now = Date.now()): boolean => { const t = unserved.get(chain); if (t === undefined) return false; if (now < t) return true; unserved.delete(chain); return false; };
export const markUnserved = (chain: string, now = Date.now()): void => { unserved.set(chain, now + UNSERVED_RETRY_MS); persistUnserved(); };
export const resetUnservedForTests = (): void => { unserved.clear(); };
// The MV3 service worker is stopped after ~30 s idle, which emptied the map and re-sent the refused request on every wake (763 gateway 404s
// and 70 RPC 404s in a day on the 2026-12-09 Railway logs). The marks are kept in session storage (cleared when the browser closes).
const UNSERVED_KEY = 'hb:unserved:v1';
const sessionArea = (): any => (globalThis as any).chrome?.storage?.session;
function persistUnserved(): void {
  try { const a = sessionArea(); if (a) void a.set({ [UNSERVED_KEY]: Object.fromEntries(unserved) }).catch(() => {}); } catch { /* best effort */ }
}
async function hydrateUnserved(): Promise<void> {
  try {
    const a = sessionArea(); if (!a) return;
    const saved = (await a.get(UNSERVED_KEY))?.[UNSERVED_KEY];
    const now = Date.now();
    if (saved && typeof saved === 'object') for (const [k, t] of Object.entries(saved)) if (typeof t === 'number' && t > now && !unserved.has(k)) unserved.set(k, t);
  } catch { /* best effort */ }
}
// Gateway paths the backend refused with 404 `unavailable` (provider not configured or network not enabled there, e.g. /alchemy/1/rpc with
// ENABLED_CHAINS=sepolia,base-sepolia). Callers already fall back to public endpoints on a non-2xx; this only stops re-asking.
const gwKey = (url: string): string => `gw:${url.slice(HB_API_URL.length).split(/[?#]/)[0]}`;
const gwRefused = (): Response => new Response(JSON.stringify({ error: { code: 'unavailable', message: 'This service is not available.', retryable: false } }), { status: 404, headers: { 'Content-Type': 'application/json' } });
/** Public JSON-RPC endpoints of a backend chain name (registered by the runtime; empty = no fallback). Never Harbour API URLs. */
let publicRpcOf: (chain: string) => string[] = () => [];
export const setPublicRpcResolver = (f: (chain: string) => string[]): void => { publicRpcOf = f; };
type Send = (url: string, init: RequestInit) => Promise<Response>;
async function viaPublic(chain: string, body: string, id: unknown, send: Send, signal?: AbortSignal): Promise<Response> {
  for (const url of publicRpcOf(chain).filter((u) => !u.startsWith(PREFIX))) {
    try {
      const res = await send(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: signal ?? AbortSignal.timeout(15_000) });
      if (res.ok) return res;
    } catch (e) { if (signal?.aborted) throw e; }
  }
  return rpcReply(id, { error: { code: -32000, message: 'This network is not available right now. Please try again later.', data: { harbour: 'unknown_chain' } } });
}

/** The id of a signed Solana transaction is its first signature (sendTransaction params: [tx, { encoding }], base58 by default). */
export function solanaTxSignature(params: unknown): string | null {
  try {
    const p = params as any[]; if (!Array.isArray(p) || typeof p[0] !== 'string') return null;
    const enc = p[1]?.encoding ?? 'base58';
    const raw = enc === 'base64' ? b64ToBytes(p[0]) : enc === 'base58' ? b58decode(p[0]) : null; if (!raw || !raw.length) return null;
    let n = 0, off = 0; for (let shift = 0; off < raw.length && off < 3; shift += 7) { const c = raw[off++]; n |= (c & 0x7f) << shift; if (!(c & 0x80)) break; }
    return n >= 1 && raw.length >= off + 64 * n ? b58encode(raw.subarray(off, off + 64)) : null;
  } catch { return null; }
}

/** Solana networks served by the API: sendTransaction goes through the RPC proxy (rpc-gateway broadcasts it to several upstreams); the
 *  answer must be the transaction's own signature. Reads that the API cannot answer (unreachable, every upstream down) are retried on the
 *  network's public endpoints, as the extension did before Solana was a Harbour network. */
async function solanaRpc(chain: string, body: string, parsed: any, signal: AbortSignal | undefined, send: Send | undefined): Promise<Response> {
  const isSend = !!parsed && !Array.isArray(parsed) && parsed.method === 'sendTransaction';
  const own = isSend ? solanaTxSignature(parsed.params) : null;
  if (isSend && !own) return rpcReply(parsed.id, { error: { code: -32602, message: 'Invalid transaction.', data: { harbour: 'bad_request' } } });
  try {
    const res = await signedRequest('POST', `/v1/rpc/${chain}`, body, { 'X-HB-Session': sessionFor(chain) }, signal);
    if (res.status === 404 || !res.ok) {
      const b = await res.clone().json().catch(() => ({}));
      if (send && res.status === 404 && b?.error?.code === 'unknown_chain') { markUnserved(chain); return viaPublic(chain, body, parsed?.id, send, signal); }
      if (res.status === 429) return res;
      if (send && !isSend) return viaPublic(chain, body, parsed?.id, send, signal);
      return rpcReply(parsed?.id, { error: { code: -32000, message: b?.error?.message ?? 'Network busy, please try again.', data: { harbour: 'upstream' } } });
    }
    const j: any = await res.clone().json().catch(() => null);
    if (isSend) {
      if (typeof j?.result === 'string' && j.result !== own) return rpcReply(parsed.id, { error: { code: -32000, message: 'Harbour could not confirm this transaction. Check your activity before trying again.', data: { harbour: 'bad_hash' } } });
      return res;
    }
    // Every backend upstream failed (rpc-gateway's -32098): the public endpoints may still answer a read.
    const gwDown = (r: any) => r?.error?.code === -32098;
    if (send && (Array.isArray(j) ? j.some(gwDown) : gwDown(j))) return viaPublic(chain, body, parsed?.id, send, signal);
    return res;
  } catch (e: any) {
    if (signal?.aborted) throw e;
    if (send && !isSend) return viaPublic(chain, body, parsed?.id, send, signal);
    return rpcReply(parsed?.id, { error: { code: -32000, message: e instanceof HarbourApiError ? e.message : 'Network busy, please try again.', data: { harbour: 'upstream' } } });
  }
}

export async function harbourRpc(chain: string, body: string, signal?: AbortSignal, send?: Send): Promise<Response> {
  let parsed: any; try { parsed = JSON.parse(body); } catch { parsed = null; }
  if (familyOfBackend(chain) === 'solana') return solanaRpc(chain, body, parsed, signal, send);
  if (parsed && !Array.isArray(parsed) && parsed.method === 'eth_sendRawTransaction' && typeof parsed.params?.[0] === 'string') {
    try {
      const r = await broadcastTx(chain, parsed.params[0], sessionFor(chain));
      // The hash of a signed transaction is keccak256 of its bytes: never accept a different one from the server.
      const own = keccak256(parsed.params[0] as `0x${string}`);
      if (String(r.tx_hash).toLowerCase() !== own.toLowerCase()) throw new HarbourApiError(0, 'bad_hash', 'Harbour could not confirm this transaction. Check your activity before trying again.', false);
      try { onBroadcast?.(chain, r.tx_hash); } catch { /* listeners never affect the send */ }
      return rpcReply(parsed.id, { result: r.tx_hash });
    } catch (e) {
      if (send && e instanceof HarbourApiError && e.code === 'unknown_chain') { markUnserved(chain); return viaPublic(chain, body, parsed.id, send, signal); }
      // JSON-RPC error with the API's plain-language message (viem surfaces `message` / `shortMessage`).
      const code = e instanceof HarbourApiError ? e.code : 'network_busy';
      const message = e instanceof Error ? e.message : 'Network busy, please try again.';
      return rpcReply(parsed.id, { error: { code: -32000, message, data: { harbour: code } } });
    }
  }
  try {
    const res = await signedRequest('POST', `/v1/rpc/${chain}`, body, { 'X-HB-Session': sessionFor(chain) }, signal);
    if (res.ok || res.status === 429) return res; // 429 already carries a JSON-RPC error body
    const b = await res.json().catch(() => ({}));
    if (send && res.status === 404 && b?.error?.code === 'unknown_chain') { markUnserved(chain); return viaPublic(chain, body, parsed?.id, send, signal); }
    return rpcReply(parsed?.id, { error: { code: -32000, message: b?.error?.message ?? 'Network busy, please try again.', data: { harbour: 'upstream' } } });
  } catch (e: any) {
    if (signal?.aborted) throw e;
    return rpcReply(parsed?.id, { error: { code: -32000, message: e instanceof HarbourApiError ? e.message : 'Network busy, please try again.', data: { harbour: 'upstream' } } });
  }
}

/** A call to the backend's third-party gateway (swap quotes, market data, explorer history, ...): signed with the device key.
 *  The API answers with its own friendly error body when the gateway or an upstream is down. */
export async function harbourGateway(url: string, init: RequestInit | undefined, base: typeof fetch): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = init?.body == null ? undefined : typeof init.body === 'string' ? init.body : null;
  if (body === null || (method !== 'GET' && method !== 'POST')) return base(url, init); // unsupported shape: let it fail visibly
  const accept = new Headers(init?.headers).get('accept');
  const key = gwKey(url);
  if (isUnserved(key)) return gwRefused();
  try {
    const res = await signedRequest(method, url.slice(HB_API_URL.length), body, accept ? { accept } : {}, init?.signal ?? undefined);
    if (res.status === 404) {
      const code = await res.clone().json().then((b: any) => b?.error?.code).catch(() => undefined);
      if (code === 'unavailable') markUnserved(key);
    }
    return res;
  }
  catch (e: any) {
    if (init?.signal?.aborted) throw e;
    return new Response(JSON.stringify({ error: { code: 'unavailable', message: e instanceof HarbourApiError ? e.message : 'This service is temporarily unavailable. Please try again.', retryable: true } }), { status: 503, headers: { 'Content-Type': 'application/json' } });
  }
}

/** Wraps fetch so requests to the Harbour RPC proxy and gateway are signed. Everything else passes through untouched. */
export function makeHarbourFetch(base: typeof fetch): typeof fetch {
  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(GW_PREFIX) || SERVICE_PREFIXES.some((p) => url.startsWith(p))) return harbourGateway(url, init ?? (input instanceof Request ? { method: input.method, headers: input.headers } : undefined), base);
    if (!url.startsWith(PREFIX)) return base(input, init);
    const chain = url.slice(PREFIX.length).split(/[/?#]/)[0];
    if (!familyOfBackend(chain) || (init?.method ?? 'GET').toUpperCase() !== 'POST' || typeof init?.body !== 'string') return base(input, init);
    // Public endpoints go through this same wrapper, so a keyed gateway endpoint among them is still signed.
    const send: Send = (u, i) => wrapped(u, i);
    if (isUnserved(chain)) { let id: unknown = null; try { id = JSON.parse(init.body)?.id ?? null; } catch { /* batch or invalid: null id */ } return viaPublic(chain, init.body, id, send, init.signal ?? undefined); }
    return harbourRpc(chain, init.body, init.signal ?? undefined, send);
  }) as typeof fetch;
  return wrapped;
}

let installed = false;
/** Call first thing in the service worker, before any other fetch wrapper. */
export function installHarbourFetch(): void {
  if (installed) return; installed = true;
  void hydrateUnserved();
  const base = globalThis.fetch.bind(globalThis);
  setRawFetch(base);
  globalThis.fetch = makeHarbourFetch(base);
}
