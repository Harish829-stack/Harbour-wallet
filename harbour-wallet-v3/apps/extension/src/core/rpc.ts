// Per-chain JSON-RPC endpoints. The URL lists live in src/config/rpcEndpoints.json (not in components).
// Order for a chain: user override, VITE_RPC_<chainId> (comma-separated list allowed), the keyed gateway, then the public providers in the config file.
// RE note (§7): Trust Wallet routes RPC through its own NaaS gateway; Harbour uses the gateway plus direct public RPC with automatic failover (kit/failoverFetch.ts).
import endpoints from '../config/rpcEndpoints.json';
import { chainByEvmId, chainById } from './chains/index';
const CONFIG_EVM = endpoints.evm as Record<string, string[]>;
/** Public fallback RPC URLs from the config file for an EVM chain (empty when the chain is not configured). */
// Falls back to the chain registry's own public RPCs (testnets such as Base Sepolia have no entry in the config file).
export const configRpcs = (chainId: number): string[] => CONFIG_EVM[String(chainId)] ?? chainByEvmId(chainId)?.rpcs ?? [];
const envList = (v: unknown): string[] => (typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter((x) => /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1))/.test(x)) : []);

import { rpcOverride } from './networkRegistry';
import { GATEWAY_URL } from '../kit/endpoints';
// Chains the gateway proxies through its server-held Alchemy key (see gateway/worker.ts ALCHEMY_HOSTS).
export const GATEWAY_EVM_CHAINS = new Set([1, 56, 137, 42161, 8453, 10]);
export const gatewayRpc = (chainId: number): string | undefined => (GATEWAY_URL && GATEWAY_EVM_CHAINS.has(chainId) ? `${GATEWAY_URL}/alchemy/${chainId}/rpc` : undefined);
export function rpcUrl(chainId: number): string | undefined { return rpcUrlList(chainId)[0]; }

import { harbourRpcUrl, harbourRpcUrlFor } from './harbour/config';
/** Ordered RPC URLs for a chain: user override, env, the gateway (keyed Alchemy), then the configured public providers.
 *  Harbour networks use only the Harbour API's RPC proxy (it fails over between providers itself). */
export function rpcUrlList(chainId: number): string[] {
  const hb = harbourRpcUrl(chainId); if (hb) return [hb];
  const out: string[] = [];
  const o = rpcOverride(chainId); if (o) out.push(o);
  out.push(...envList((import.meta as any).env?.[`VITE_RPC_${chainId}`]));
  const gw = gatewayRpc(chainId); if (gw) out.push(gw);
  out.push(...configRpcs(chainId));
  return [...new Set(out)];
}

// ---------- Solana (mainnet and devnet) ----------
export { SOLANA_NETWORKS, isSolanaNetwork, solanaNetworkOf, SOLANA_STANDARD_CHAIN, SOLANA_CAIP2, solanaNetworkFromChain, type SolanaNetwork } from './solanaNetwork';
import { solanaNetworkOf } from './solanaNetwork';
/** Public Solana JSON-RPC endpoints of a network, primary first: env override (VITE_RPC_SOLANA / VITE_RPC_SOLANA_DEVNET, comma-separated),
 *  the backend's keyed Helius proxy (mainnet only), then the configured public providers and the registry's endpoints.
 *  Used directly while the Harbour backend does not serve the network (fetchHook.ts falls back to these). */
export function solanaPublicRpcUrls(network: string = 'solana'): string[] {
  const net = solanaNetworkOf(network); const env = (import.meta as any).env ?? {};
  const out = envList(net === 'solana' ? env.VITE_RPC_SOLANA : env.VITE_RPC_SOLANA_DEVNET);
  if (net === 'solana' && GATEWAY_URL) out.push(`${GATEWAY_URL}/helius/rpc`);
  out.push(...((net === 'solana' ? endpoints.solana : (endpoints as any).solanaDevnet ?? []) as string[]));
  out.push(...(chainById(net)?.endpoints ?? []));
  return [...new Set(out)];
}
/** Ordered Solana JSON-RPC URLs for a network. When the build lists it as a Harbour network (chains.yaml), only the API's RPC proxy: the
 *  backend fails over between its own providers, and when it does not serve the network (ENABLED_CHAINS) fetchHook.ts answers from
 *  solanaPublicRpcUrls instead, exactly like the EVM networks. Otherwise the public list. */
export function solanaRpcUrls(network: string = 'solana'): string[] {
  const net = solanaNetworkOf(network);
  const hb = harbourRpcUrlFor(net); if (hb) return [hb];
  return solanaPublicRpcUrls(net);
}
export const solanaRpcUrl = (network: string = 'solana'): string => solanaRpcUrls(network)[0];
/** One JSON-RPC call on a Solana network (through the same URL list every Solana read uses). */
export async function solanaRpcCall(network: string, method: string, params: unknown[], timeoutMs = 20_000): Promise<any> {
  const res = await fetch(solanaRpcUrl(network), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs), credentials: 'omit' });
  const j: any = await res.json().catch(() => null);
  if (!j) throw new Error(`Solana RPC error (HTTP ${res.status})`);
  if (j.error) throw new Error(String(j.error.message ?? 'Solana RPC error').slice(0, 300));
  return j.result;
}
// MEV-protected broadcast endpoints (TW "Best price execution" / "MEV protection" setting).
// How TW itself implements this is UNKNOWN (it submits through its own backend); Harbour broadcasts
// through public private-mempool RPCs where they exist and falls back to the normal RPC elsewhere.
const PROTECTED_RPC = endpoints.protected as Record<string, string>;
export const protectedRpcUrl = (chainId: number): string | undefined => PROTECTED_RPC[String(chainId)];
