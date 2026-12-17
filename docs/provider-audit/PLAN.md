# Provider Audit — PLAN (source of truth)

- Branch: `audit/provider-audit` (from `feat/onramper` @ eeb884a)
- Scope: `harbour-wallet-v3/apps/extension` + `harbour-wallet-v3/apps/backend`
- Started: 2026-12-17
- Status: **Phase 2 — running all providers in sequence (user approved 2026-12-17)**
- Rules: testnets/sandboxes/forks/mocks only; no real keys; ask before touching key-management/signing code or making breaking upgrades; nothing marked passed without evidence.

## Phase 1 — Provider inventory, ranked by risk

Risk = what a malicious, compromised or buggy provider can do to funds or data.
"Signs" = provider output becomes (part of) something the user signs.

| # | Provider(s) | Where (main files) | Signs? | Can affect | Risk |
|---|---|---|---|---|---|
| 1 | Swap aggregators: Uniswap Trading API, LI.FI, Jupiter, Relay, THORChain (thornode / Liquify) | backend `internal/swapsvc/*` (incl. `guard.go`, `tx.go`); extension `background/swapService.ts`, `core/swap/*` | Yes — calldata, to, value, approvals, memo | Funds (recipient, router, amount, approval size, chain) | Critical |
| 2 | Smart accounts: MetaMask smart-accounts-kit / delegation-core / delegation-abis + Pimlico bundler & paymaster | extension `core/smartAccount/{kit,guard,send,permissionDelegation}.ts`, `background/smartAccountService.ts` | Yes — EIP-7702 authorization, UserOps, delegations | Whole account (delegate swap), gas, sponsorship | Critical (signing code → ask before changes) |
| 3 | WalletConnect / Reown WalletKit | extension `background/walletconnect/{kit,bridge}.ts` | Yes — relays dApp sign requests | Funds via malicious dApp requests, session hijack | Critical |
| 4 | Earn / staking: Aave v3 API (GraphQL tx builder), Lido & Rocket Pool APR, EVM/Tezos/Cosmos staking, validator lists | backend `internal/earnsvc/earnsvc.go`; extension `core/staking/*`, `background/handlers/earn.ts` | Yes — deposit/withdraw/stake txs | Funds (pool/validator address, amount) | High |
| 5 | Hardware wallets: Ledger hw-app-eth / -btc / -solana, hw-transport-webhid | extension `popup/ledger/device.ts` | Yes — device signing | Funds (what is shown vs. signed) | High (signing code → ask before changes) |
| 6 | Perps & predictions: Hyperliquid, Polymarket (CLOB/Gamma/Data APIs) | extension `core/perps/hyperliquid.ts`, `core/predictions/polymarket.ts`, `kit/providers/*`, handlers | Yes — EIP-712 order/action signing | Funds on venue, approvals | High (confirm live vs. UI-only first) |
| 7 | RPC layer: Alchemy, Infura, QuickNode, Chainstack, Helius, public RPCs (backend gateway); direct RPCs in extension (Ankr, 1RPC, Dwellir, polkadot.io, fastnear, etc.) | backend `adapters/rpc/*`, `internal/gateway`, `cmd/rpc-gateway`; extension `core/rpc.ts`, `background/provider/rpc.ts`, `core/chains/*` | Indirect — nonce, gas, chainId, balances, broadcast | Stuck/duplicated txs, wrong chain, fake balances | High |
| 8 | Risk & simulation: Alchemy simulateAssetChanges; GoPlus (address/token/approval security) | backend `adapters/risk/alchemy`; extension `kit/providers/goplus.ts`, `kit/clients/securityClient.ts`, `core/approvals.ts` | Feeds the "what you sign" preview | Hiding a drain; false "safe" | High |
| 9 | Name resolution: ENS (via RPC), SNS (Bonfida proxy) | backend + extension token/name modules (to confirm) | Yes — resolves recipient | Funds sent to wrong address | High (scope to confirm) |
| 10 | Onramper (buy/sell): quotes, signed checkout URL, webhooks | backend `internal/onramper/{client,signer,jcs,webhook}.go`; extension `background/rampsWatch.ts` | Signs checkout URL (backend key); sell = user send | Wrong destination wallet, forged order status | High |
| 11 | Non-EVM chain SDKs & indexers: Trust wallet-core, Sui, Aptos, TON (+toncenter), Polkadot, Tron (trongrid), Tezos (tzkt), Algorand, Filecoin, Stellar, UTXO (mempool/blockstream), Solana (devnet RPC) | extension `core/chains/send/*`, `core/chains/adapters/*` | Yes — tx building per chain | Funds on those chains | Medium-High (most chains not enabled now; Solana Devnet is) |
| 12 | Indexer: Alchemy transfers/NFTs + Alchemy webhooks | backend `adapters/sources/alchemy/{alchemy,webhooks}.go`, `cmd/webhook-ingest` | No | History/balances shown, address poisoning in history | Medium |
| 13 | Prices & market data: CoinGecko, GeckoTerminal, DefiLlama, Alchemy prices | backend `adapters/prices/*`, `internal/prices`; extension `core/priceService.ts`, `core/marketData.ts`, `kit/providers/defillama.ts` | No | Fiat values on confirm screens, stale prices | Medium |
| 14 | Notifications: FCM / Web Push | backend `adapters/notify/webpush` | No | Phishing-style push content, privacy | Low |
| 15 | Static assets & links: trustwallet/assets (GitHub raw), explorers, validator websites | extension config/assets | No | Spoofed token logos/links | Low |

## Versions (verified 2026-12-17 from registry.npmjs.org `/latest`)

| Package | Current | Latest stable | Note |
|---|---|---|---|
| viem | 2.31.4 | 2.58.14 | minor; check advisories |
| @reown/walletkit | 1.6.0 | 1.7.0 | minor |
| @walletconnect/core, /utils | 2.25.0 | 2.26.2 | minor |
| @metamask/smart-accounts-kit | 2.0.0 | 2.0.0 | current |
| @metamask/delegation-core | 3.0.0 | 3.0.0 | current |
| @metamask/delegation-abis | 2.0.0 | 2.0.0 | current |
| @ledgerhq/hw-app-eth | 7.11.0 | 7.15.0 | minor |
| @ledgerhq/hw-app-btc | 11.6.0 | 13.0.0 | **2 majors behind** |
| @ledgerhq/hw-app-solana | 7.12.0 | 7.13.0 | minor |
| @ledgerhq/hw-transport-webhid | 6.36.0 | 6.36.0 | **npm marks it no longer maintained**; Ledger points to its device-management kit |
| @trustwallet/wallet-core | 4.8.2 | 4.11.2 | minor |
| @mysten/sui | 1.45.2 | 3.2.0 | **2 majors behind** |
| @aptos-labs/ts-sdk | 1.39.0 | 8.0.2 | **many majors behind** |
| @ton/ton / @ton/core | 15.3.1 / 0.60.1 | 16.3.0 / 0.63.1 | major / minor |
| @polkadot/api | 16.5.6 | 17.0.2 | major |
| @noble/curves / @noble/hashes | 1.6.0 / 1.5.0 | 2.5.0 / 2.5.0 | major (crypto primitives → ask before upgrading) |
| @nktkas/hyperliquid (dev) | — | 0.33.3 | dev dependency only |
| Go modules (chi, pgx, nats, go-redis, x/crypto, websocket, secp256k1) | see go.mod | **Unverified** — Go proxy not reachable from this session | Will check with `govulncheck` in Phase 2 |
| Go toolchain | 1.26.10 | Unverified | |

REST API versions in use: Uniswap Trading API v1, LI.FI v1, Jupiter Swap v1, Relay (unversioned), THORNode, Aave v3 GraphQL, Lido v1, Onramper (prod + staging), GoPlus v1/v2, Hyperliquid info/exchange, Polymarket CLOB/Gamma/Data, CoinGecko v3, GeckoTerminal v2.

## Notes before Phase 2
- Earlier audits exist (project docs `swap-earn-security-audit-2026-11-26`, `smart-accounts-threat-model`, `official-sdk-audit-2026-11-18`, `polymarket-signing-verification`, `SECURITY_FINDINGS.md`). Each provider step starts by reading them so fixed issues are re-verified, not re-found.
- Secret files at repo root (`harbour-keys.env`, Firebase admin JSON, `onramper_private.pem`, key JSONs) are git-ignored and untracked; they will not be read.
- Upgrades marked major or touching signing/crypto (Ledger, noble, smart-accounts) need your OK before they happen.

## Per-provider status

| # | Provider | Status | Findings | Commit |
|---|---|---|---|---|
| 1 | Swap aggregators | done | SWP-01 (Med, fixed), SWP-02 (Med, decision), SWP-03 (Low, fixed), SWP-04 (Info) | see git log |
| 2 | Smart accounts + Pimlico | done | none new; SUP-01 (deps) | — |
| 3 | WalletConnect / Reown | done | WC-01 (Med, fixed), WC-02 (Low, approval) | see git log |
| 4 | Earn / staking | not started | — | — |
| 5 | Ledger | not started | — | — |
| 6 | Perps & predictions | not started | — | — |
| 7 | RPC layer | not started | — | — |
| 8 | Risk & simulation | not started | — | — |
| 9 | Name resolution | not started | — | — |
| 10 | Onramper | not started | — | — |
| 11 | Non-EVM chains | not started | — | — |
| 12 | Indexer | not started | — | — |
| 13 | Prices | not started | — | — |
| 14 | Notifications | not started | — | — |
| 15 | Static assets | not started | — | — |

## Findings

### Provider 1 — Swap aggregators (2026-12-17)
Re-verified the 2026-11-26 audit fixes (H1–H5, M1–M9) are still in code: LI.FI Diamond pinned per chain, calldata receiver/min-out decoded, exact approvals pinned to the sell amount in `acceptRoute`, Relay order-id recompute, THORChain memo floor, Solana program allowlist + token-delta dry run, worker-held routes with one-time confirm ids.

| ID | Sev | Finding | Status | Evidence |
|---|---|---|---|---|
| SWP-01 | Medium | The "RPC cannot simulate" exception (≤ $250) was sized by the backend quote's `fromAmountUsd`. On Harbour networks the RPC is the backend too (`core/rpc.ts` `rpcUrlList`), so one compromised backend could skip simulation for any amount. | **Fixed**: cap also needs Harbour's own valuation (`independentSaleUsdCents`: curated stablecoin at $1, or native coin × CoinGecko fetched directly); missing/over cap → `not_verified`. | `test/qa/swap-flow.test.js` "SWP-01" (failed before, passes after) |
| SWP-02 | Medium | Swap settings offer "unlimited allowance". Both LI.FI exploits (2022, Jul 2024, ~$11.6M) drained only wallets with infinite approval to the Diamond; LI.FI itself defaults to exact approvals. Default is off in Harbour. | **Decision needed**: remove the option, or keep it with a per-router warning. | li.fi incident report; revoke.cash/exploits/lifi-2024 |
| SWP-03 | Low | THORChain vault quorum counted Harbour's own gateway as one of two "independent" sources, and used `thornode.ninerealms.com`, which Nine Realms is retiring (redirects; Harbour never follows redirects). | **Fixed**: public nodes = Liquify + `thornode.thorchain.network` (dev.thorchain.org list); gateway still asked but never counts. Backend fallback host updated too. | `test/swap-providers.test.js` "SWP-03" (failed before, passes after). Backend: string change, **Go tests not run** (no Go module proxy in this session). |
| SWP-04 | Info | Jupiter: `api.jup.ag/swap/v1` with `x-api-key` matches current docs; `lite-api` retirement postponed. Liquify asks clients to send `x-client-id` for higher limits. | No change. | dev.jup.ag/portal/migrate-from-lite-api; dev.thorchain.org connecting page |

Tests (Linux copy, fresh `npm ci`): unit 760/762 and QA 315/319. All 6 failures are fixture-path issues from running outside the repo (`research/`, `qa/FEATURE_INVENTORY.md`) and were present before the change.

### Provider 2 — Smart accounts: MetaMask kit + Pimlico (2026-12-17)
Verified: delegate `0x63c0c19a…e32b` = MetaMask EIP7702StatelessDeleGator (GoPlus/Etherscan reference); EntryPoint v0.7 pinned; authorizations bound to the exact chain id (never 0) and the pinned target; no dApp-facing method can request a 7702 authorization (industry guidance: GoPlus, MetaMask); `wallet_sendCalls` cannot call DelegationManager/enforcers; paymaster allowlisted; gas/fee caps; callData never taken from provider replies. Kit 2.0.0 / delegation-core 3.0.0 / delegation-abis 2.0.0 = latest on npm. 71/71 smart-account tests pass (tampered paymaster, gas over caps, foreign delegate, chain-0 auth, replaced callData, fake receipts). **No findings; no code change.**

### Supply chain (npm audit, all extension providers)
| ID | Sev | Finding | Status |
|---|---|---|---|
| SUP-01 | Medium | 27 advisories (5 high, 0 critical), all DoS or low-severity: `viem` 2.31.4 (`ws` GHSA-37g9-w4hg-h9qr, `abitype`/`zod`) fixed in viem 2.58.14; Ledger `hw-app-eth` → `@ethersproject` → `elliptic` (GHSA-848j-6mx2-7j84); `@metamask/utils` → `uuid` (GHSA-w5hq-g745-h8pq); `semver` ReDoS via Ledger. `zod`/`picomatch` already in `audit-exceptions.json`. | **Approval needed**: viem 2.31.4 → 2.58.14 (minor, but viem does all EVM signing); Ledger items handled under provider 5. |

### Provider 3 — WalletConnect / Reown WalletKit (2026-12-17)
Verified: proposals need an https origin; blocklisted sites refused; Verify `isScam` refused; `INVALID`/`UNKNOWN` shown as dangerous with a warning; `session_authenticate` refused; every request is bound to the session's approved chains and methods (CAIP-27, SIG-11) and to a live connection; key material lives in extension-origin IndexedDB.

| ID | Sev | Finding | Status | Evidence |
|---|---|---|---|---|
| WC-01 | Medium | Session **requests** ignored Verify (`isScam`) and the Harbour blocklist. Reown says Verify covers proposals and requests. The provider service's own blocklist check compared the `#walletconnect`-suffixed key, so a site blocklisted after connecting could still ask for signatures over WalletConnect. | **Fixed** in `background/walletconnect/bridge.ts` `onRequest`: refuse on `isScam`, or when the plain or suffixed origin is blocklisted. | `test/walletconnect.test.js` two "WC-01" tests (fail before, pass after); WC tests 21/21 |
| WC-02 | Low | `@reown/walletkit` 1.6.0 → 1.7.0 and `@walletconnect/core`/`utils` 2.25.0 → 2.26.2 available (minor). | **Approval needed** (dependency upgrade). | npm registry |

## Decisions
- 2026-12-17: audit runs on branch `audit/provider-audit` (user request).
- 2026-12-17: plan file kept at repo-root `docs/provider-audit/PLAN.md` as the command specifies (other project docs live in `documentation/`).

## Next step
Wait for approval of the ranking, then start Provider 1 (swap aggregators).
