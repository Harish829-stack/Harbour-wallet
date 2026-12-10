// Solana networks (clusters) Harbour knows, and their names in the Wallet Standard and CAIP-2. Pure: no imports, so the dApp provider,
// WalletConnect policy and tests can use it without pulling in the RPC configuration (core/rpc.ts re-exports everything here).
/** Solana networks this build knows. `solana` is mainnet-beta; `solana-devnet` is the test cluster (core/chains/testnets.ts). */
export type SolanaNetwork = 'solana' | 'solana-devnet';
export const SOLANA_NETWORKS: readonly SolanaNetwork[] = ['solana', 'solana-devnet'];
export const isSolanaNetwork = (id: unknown): id is SolanaNetwork => id === 'solana' || id === 'solana-devnet';
/** Registry id of a Solana network: anything that is not explicitly devnet is mainnet (the historical default of every caller). */
export const solanaNetworkOf = (id?: string | null): SolanaNetwork => (id === 'solana-devnet' ? 'solana-devnet' : 'solana');
/** Wallet Standard / CAIP-2 names (https://github.com/solana-labs/wallet-standard, ChainAgnostic namespaces/solana). */
export const SOLANA_STANDARD_CHAIN: Record<SolanaNetwork, string> = { solana: 'solana:mainnet', 'solana-devnet': 'solana:devnet' };
export const SOLANA_CAIP2: Record<SolanaNetwork, string> = { solana: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'solana-devnet': 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1' };
/** 'solana:devnet' / CAIP-2 devnet id -> 'solana-devnet'; mainnet names -> 'solana'; anything else (testnet, unknown) -> null. */
export function solanaNetworkFromChain(chain: unknown): SolanaNetwork | null {
  if (typeof chain !== 'string') return null;
  for (const n of SOLANA_NETWORKS) if (chain === SOLANA_STANDARD_CHAIN[n] || chain === SOLANA_CAIP2[n] || chain === n) return n;
  return chain === 'solana:mainnet-beta' ? 'solana' : null;
}

