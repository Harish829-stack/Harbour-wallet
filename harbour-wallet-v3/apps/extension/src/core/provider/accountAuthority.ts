// Adversarial review 2026-12-22, C-01: a site must never obtain a signature that is AUTHORITY over one of this wallet's own accounts.
//
// Harbour's smart account (EIP-7702 -> MetaMask EIP7702StatelessDeleGator) accepts two plain EIP-712 signatures made with the account's
// ordinary key as full authority:
//   * `PackedUserOperation` in the delegate's own domain (name EIP7702StatelessDeleGator, verifyingContract = the account): anyone holding
//     it can submit that user operation to the EntryPoint, with whatever callData it carries;
//   * `Delegation` in the DelegationManager domain with the account as delegator: with authority ROOT and no caveats the delegate can
//     redeem it to run any call as the account.
// Harbour signs both itself (core/smartAccount/kit.ts, permissionDelegation.ts) through its own audited flows, never through the dApp
// provider. The generic eth_signTypedData path would produce byte-identical signatures for a site, so it refuses them outright, as
// MetaMask's signature controller does ("External signature requests cannot sign delegations for internal accounts").
// A third, broader rule refuses any typed data whose EIP-712 domain IS one of the wallet's accounts: for a delegated EOA that domain
// belongs to the account's own contract code, so a signature in it is an instruction to the account itself.
import { ERR, ProviderError } from './errors';
import { DELEGATION_MANAGER } from '../smartAccount/constants';

export interface TypedDataShape { primaryType?: unknown; domain?: any; message?: any }

const lc = (v: unknown): string => (typeof v === 'string' ? v.toLowerCase() : '');
const DELEGATE_DOMAIN = 'EIP7702StatelessDeleGator';
const DELEGATION_DOMAIN = 'DelegationManager';
export const ACCOUNT_AUTHORITY_MESSAGE = 'Sites cannot ask Harbour to sign away control of your account. Harbour refused this signature request.';

/** Why the request is refused, or null when it is an ordinary signature. Pure: unit-tested without a wallet. */
export function accountAuthorityReason(td: TypedDataShape, ownAddresses: readonly string[]): 'delegation' | 'userOperation' | 'accountDomain' | null {
  const own = new Set(ownAddresses.map(lc).filter(Boolean));
  const domain = td?.domain && typeof td.domain === 'object' ? td.domain : {};
  const message = td?.message && typeof td.message === 'object' ? td.message : {};
  const primaryType = typeof td?.primaryType === 'string' ? td.primaryType : '';
  const verifying = lc(domain.verifyingContract);
  if (primaryType === 'Delegation' && (own.has(lc(message.delegator)) || verifying === lc(DELEGATION_MANAGER) || domain.name === DELEGATION_DOMAIN)) return 'delegation';
  if (primaryType === 'PackedUserOperation' || domain.name === DELEGATE_DOMAIN) return 'userOperation';
  if (verifying && own.has(verifying)) return 'accountDomain';
  return null;
}

/** Throws EIP-1193 4100 for a typed-data request that would hand a site authority over one of `ownAddresses`. */
export function refuseAccountAuthority(td: TypedDataShape, ownAddresses: readonly string[]): void {
  if (accountAuthorityReason(td, ownAddresses)) throw new ProviderError(ERR.UNAUTHORIZED, ACCOUNT_AUTHORITY_MESSAGE);
}
