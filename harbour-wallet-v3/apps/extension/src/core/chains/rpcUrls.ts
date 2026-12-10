import type { ChainInfo } from './types';
import { rpcOverride } from '../networkRegistry';
import { gatewayRpc, configRpcs, solanaPublicRpcUrls } from '../rpc';
import { harbourRpcUrl, evmIdOfBackend, familyOfBackend, chainIdOfBackend } from '../harbour/config';
import { chainByEvmId } from './index';
/** Ordered JSON-RPC URLs for an EVM chain: user override / custom network first, then env override, then the registry's public list. */
export function getRpcUrls(chain: ChainInfo): string[] {
  const id = chain.evmChainId;
  const hb = id != null ? harbourRpcUrl(id) : undefined; if (hb) return [hb]; // Harbour networks: the API's RPC proxy only
  return getPublicRpcUrls(chain);
}
/** The registry's public endpoints (override, env, gateway, public list). Wallet reads never use them for Harbour networks;
 *  a dApp's read-only calls fall back to them only when the Harbour API cannot answer (background/provider/rpc.ts). */
export function getPublicRpcUrls(chain: ChainInfo): string[] {
  const id = chain.evmChainId;
  const out: string[] = [];
  if (id != null) {
    const o = rpcOverride(id); if (o) out.push(o);
    const env = (import.meta as any).env?.[`VITE_RPC_${id}`]; if (typeof env === 'string') for (const u of env.split(',').map((x) => x.trim())) if (/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1))/.test(u) && !out.includes(u)) out.push(u);
  }
  const gw = id != null ? gatewayRpc(id) : undefined; if (gw && !out.includes(gw)) out.push(gw); // keyed Alchemy via the gateway, ahead of the public list
  for (const u of [...(chain.rpcs ?? []), ...(id != null ? configRpcs(id) : [])]) if (!out.includes(u)) out.push(u);
  return out;
}
/** Public endpoints for a backend chain name: where Harbour RPC calls go while the backend does not serve that network (fetchHook.ts). */
export const publicRpcForBackend = (backend: string): string[] => {
  if (familyOfBackend(backend) === 'solana') { const id = chainIdOfBackend(backend); return id ? solanaPublicRpcUrls(id) : []; }
  const c = chainByEvmId(evmIdOfBackend(backend)); return c ? getPublicRpcUrls(c) : [];
};
