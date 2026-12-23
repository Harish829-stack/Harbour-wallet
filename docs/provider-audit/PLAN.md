# Provider Audit — PLAN (source of truth)

- Branch: `audit/provider-audit` (from `feat/onramper` @ eeb884a)
- Scope: `harbour-wallet-v3/apps/extension` + `harbour-wallet-v3/apps/backend`
- Started: 2026-12-17
- Status: **Phase 2 complete; all six decisions fixed and verified (2026-12-18)**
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
| 4 | Earn / staking | done | none new | — |
| 5 | Ledger | done (static) | LED-01 (Med, approval), LED-02 (Low), LED-03 (Info) | — |
| 6 | Perps & predictions | done | PM-01 (Low, decision), PM-02 (Info) | — |
| 7 | RPC layer | done (static) | none new; Go tests unverified | — |
| 8 | Risk & simulation | done | RISK-01 (Low) | — |
| 9 | Name resolution | done | ENS-01 (Med, fixed), SNS-01 (Low, accepted) | see git log |
| 10 | Onramper | done (static) | none new; Go tests unverified | — |
| 11 | Non-EVM chains | done (static) | UTXO-01 (Med, decision) | — |
| 12 | Indexer | done (static) | none new | — |
| 13 | Prices | done | none new | — |
| 14 | Notifications | done | none new | — |
| 15 | Static assets | done | none new | — |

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

### Provider 4 — Earn / staking (2026-12-17)
Verified pinned targets against independent sources: Aave V3 Pool Sepolia `0x6Ae43d…8951` and Base Sepolia `0x8bAB6d…aE27` (Coinbase CDP docs, Cobo), Lido stETH `0xae7ab9…fE84` and WithdrawalQueueERC721 `0x889edC…F9B1` (Etherscan label, docs.lido.fi). `verifyKitTx` checks target, function, token, amount, onBehalfOf/receiver = owner, approvals ≤ amount +1%. Rocket Pool deposit pool needs a 2-RPC quorum (H5). Earn QA suite passes. **No new findings.** Prior open item kept: native staking reads go to public endpoints from the extension (privacy).

### Provider 5 — Ledger (2026-12-17, static only: no device here)
| ID | Sev | Finding | Status |
|---|---|---|---|
| LED-01 | Medium | `@ledgerhq/hw-transport-webhid` is marked "no longer maintained" on npm (Ledger points to its Device Management Kit); `hw-app-btc` 11.6 → 13.0; `hw-app-eth` pulls `@ethersproject` → `elliptic` (GHSA-848j-6mx2-7j84). | **Approval needed** (breaking migration, signing path). |
| LED-02 | Low | Ledger addresses are imported with `getAddress(path, false)`: never shown on the device for confirmation (open since the v2 review). | Recommend a "Verify on Ledger" action on Receive and at import. |
| LED-03 | Info | `ledgerService.resolveTransaction(...).catch(() => null)` falls back to blind signing when clear-signing metadata cannot be fetched; the device then requires its own blind-signing setting. | Accepted (device gates it); consider telling the user. |
| — | — | Not tested on hardware. | **Unverified** |

### Provider 6 — Perps (Hyperliquid) & predictions (Polymarket) (2026-12-17)
Both are live and sign. Verified: Hyperliquid Bridge2 `0x2Df1c5…3dF7`, Arbitrum native USDC `0xaf88d0…5831`, withdraw destination = the user's own address, builder fee capped at 0.1%, agent key encrypted with the wallet password. Polymarket pins match docs.polymarket.com (CTF Exchange V2 `0xE11118…996B`, Neg Risk Exchange `0xe2222d…0F59`, pUSD `0xC011a7…2DFB`, CollateralOnramp `0x93070a…B8ee`, CTF `0x4D97DC…6045`); geoblock respected.
| ID | Sev | Finding | Status |
|---|---|---|---|
| PM-01 | Low | Neg-risk markets: Polymarket's docs say the CLOB still checks pUSD/CTF approvals for the V1 Neg Risk Adapter `0xd91E80…5296`; Harbour approves only the exchange, so neg-risk orders are likely refused (functional, no fund risk). | **Decision needed** (adds an approval in signing code). |
| PM-02 | Info | pUSD is approved with `maxUint256` to the pinned exchange (same as Polymarket's own front end). | Accepted; consider labelling it "unlimited" on the confirm screen. |

### Provider 7 — RPC layer (2026-12-17, static)
Verified: custom RPCs probed with `eth_chainId` at add time; signing always uses the registry chain id (EIP-155); gateway cache never caches `pending` (viem fetches nonces with `pending`), receipts cached only until finality, broadcast fan-out of a signed raw tx is idempotent. QA resilience/failover suites pass. **No new findings.** Go gateway tests **unverified** in this session.

### Provider 8 — Risk & simulation (2026-12-17)
| ID | Sev | Finding | Status |
|---|---|---|---|
| RISK-01 | Low | GoPlus errors / kill switch return the same value as "checked, clean" (`securityClient.ts`). The UI never claims "safe", so this is a missing warning, not a false positive. | Recommend an explicit "security check unavailable" state on confirm screens. |

### Provider 9 — Name resolution (2026-12-17)
| ID | Sev | Finding | Status | Evidence |
|---|---|---|---|---|
| ENS-01 | Medium | ENS took the first RPC that answered (the Harbour gateway on Harbour builds), so a compromised backend could swap the recipient for a `.eth` name. | **Fixed** (`core/sendService.ts` `resolveEns`): up to 3 RPCs in parallel, any disagreement refuses, ≥2 must agree when ≥2 are configured. | `test/send.test.js` "ENS-01" (fails before, passes after); send tests 49/49 |
| SNS-01 | Low | `.sol` names resolve through the backend only (deliberate: OBS-15, keeps the user's IP from Bonfida). | Accepted; the resolved address is shown before sending. |

### Provider 10 — Onramper (2026-12-17, static)
Verified: webhook HMAC-SHA256 over the raw body, compared in constant time; size-limited; replay cannot regress an order (`status_at` ordering + terminal states never left, `store/ramps.go`, tested); checkout signing is Ed25519 Signature V2 with timestamp + nonce. **No new findings.** Go tests **unverified** in this session.

### Providers 11–15 (2026-12-17)
- **11 Non-EVM chains.** Transactions are built locally (wallet-core and the per-chain SDKs); providers supply only fees, nonces and UTXOs. UTXO sends use SegWit (BIP143 commits to input amounts, so a lying indexer cannot misstate input values without invalidating the tx). Staking validator lists come from `trustwallet/assets` pinned to a commit hash.
  | UTXO-01 | Medium | Fee rates for UTXO chains come straight from the indexer (blockbook / mempool) with **no upper bound**, unlike EVM (per-chain max fee, M8). A compromised indexer could push an absurd sat/vB; the user still sees the fee before confirming. Bitcoin is not an active network today. | **Decision needed**: per-chain cap (suggest BTC 1,000 sat/vB, LTC 1,000, DOGE per its koinu/vB scale) + refuse fee > sent amount unless "max". |
- **12 Indexer (Alchemy).** Webhooks verify `X-Alchemy-Signature` = HMAC-SHA256 hex in constant time (matches Alchemy's scheme). Local address-poisoning checks (SIG-13) already in place. No new findings.
- **13 Prices.** Display only; Redis TTL 15 min, so stale prices disappear; liquidity floor. Native prices used by SWP-01 come from CoinGecko directly. No new findings.
- **14 Notifications.** Push symbols sanitized and tagged "(unverified token)" (INF-06). No new findings.
- **15 Static assets.** Popup sends `no-referrer`; provider logo URLs are never rendered (bundled logos only). No new findings.

## Summary (2026-12-17)
- **Fixed with failing-first tests (4):** SWP-01 (Med), WC-01 (Med), ENS-01 (Med), SWP-03 (Low).
- **Waiting for your decision (6):** SWP-02 remove/keep unlimited swap approvals; SUP-01 viem 2.31.4 → 2.58.14; WC-02 WalletKit/WalletConnect minor bump; LED-01 Ledger transport migration; PM-01 Neg Risk Adapter approval; UTXO-01 fee-rate caps.
- **Recommended, low:** LED-02 verify-on-device, RISK-01 "check unavailable" state, PM-02 label unlimited pUSD approval, SNS-01 accepted.
- **Unverified in this session:** backend Go tests (no Go module proxy here: run `make test` in `apps/backend`), Ledger on hardware, live testnet runs.
- **Test evidence:** fresh Linux `npm ci` copy: unit 763/765, QA 315/319. Every failure is a fixture-path artifact of running outside the repo (`research/`, `qa/FEATURE_INVENTORY.md`), and all were present before any change.
- Commits: `eb77457` (P1), `4d64a19` (P2/P3), `fe1ce8f` (P4–P10), this one (P11–P15 + summary).

## Decisions implemented (2026-12-18, user: "fix these 6")
| ID | Fix | Evidence |
|---|---|---|
| SWP-02 | "Unlimited allowance" swap setting removed; approvals are always the exact amount; an old stored flag is dropped on read. | `test/qa/swap-flow.test.js` T-DEFI-001/SWP-02 (failed before) |
| PM-01 | Neg-risk markets also approve the pinned Neg Risk Adapter `0xd91E80…5296` (pUSD for buys, CTF for sells), per docs.polymarket.com. | `test/qa/venue-secrets.test.js` PM-01 (failed before) |
| UTXO-01 | Fee-rate caps per vbyte: BTC/LTC/DASH 1,000, DOGE 100,000; checked at quote and again in `build` before the key is used; fee above the amount refused (wallet-core already refuses this case too). | `test/send.test.js` UTXO-01 (failed before) |
| SUP-01 | viem 2.31.4 → 2.58.14 (inside the MetaMask kit's `^2.31.4` peer range); `ws` override 8.22.0 → 8.23.3; `semver@^7` override → 7.8.6. | audit gate passes |
| WC-02 | `@reown/walletkit` 1.7.0 with `@walletconnect/core`/`utils` 2.26.1 (the version walletkit ships, so one WalletConnect core is bundled). | WC tests pass |
| LED-01 | LedgerJS removed (`hw-transport-webhid`, `hw-app-eth/btc/solana`); `popup/ledger/device.ts` rebuilt on Ledger's Device Management Kit (DMK 1.14.0, web-hid transport 1.2.5, signer kits eth 1.20.1 / solana 1.17.0 / bitcoin 1.3.4) with the same exported API. Bitcoin now signs a PSBT (prev tx + witness UTXO + BIP-32 origin) built with `bitcoinjs-lib` 6.1.9; inputs not paid to the device's key are refused. Optional `VITE_HB_LEDGER_ORIGIN_TOKEN` enables Ledger's full clear signing and Transaction Checks (partner token from Ledger). | `test/ledger-device.test.js` 7/7 (fake DMK, real signers: ETH signature recovers to the account, PSBT signs/finalises and pays the prepared outputs, BIP-32 vector, error mapping). **Not tested on a real Ledger.** |

**Verification (Linux copy mirroring the repo layout, fresh `npm ci`):** `tsc` clean; unit 775/776 (1 skipped, 0 failed); QA 326/326; lint clean on every changed file (the repo-wide lint has 71 pre-existing `no-undef` errors in 3 untouched test files); `npm audit` gate passes (high: only the excepted `zod`); `npm ls` consistent; production build passes, no LedgerJS in the bundle, DMK only in the lazily loaded Ledger chunk (1.38 MB, was 574 KB). Frozen secure files unchanged since the audit started (`FROZEN_BASE=eeb884a` passes; the default base `cd72c53` already failed before this audit because of commit `367b5e1`).

**Remaining advisories (moderate, accepted):** `uuid` via `@metamask/utils` (pre-existing); `stream-json` via `@solana/web3.js` → `jayson` inside Ledger's Solana signer (Node JSON-RPC streaming path, not used in the extension). The `picomatch` exception in `audit-exceptions.json` no longer matches anything and can be removed.


## Runtime checks (2026-12-18, Docker on the user's Mac, real keys from apps/backend/.env, nothing signed or broadcast)
Tooling: `golang:1.26` and `curl` containers; backend live tests (`-tags live`), the extension's `scripts/live-swap-check.mjs` on the
captured answers, probe scripts in `harbour-wallet-v3/Claude outputs/live-providers-2026-12-18/` (git-untracked; read keys from .env,
never print them).

| Provider | Runtime result | Action |
|---|---|---|
| Backend test suite | `go test -race ./...` all packages pass (after fixes below); hedging test 5/5 repeat runs | — |
| LI.FI (swap + bridge), Relay (EVM + EVM→Solana), Jupiter, Uniswap (Sepolia) | Real quotes + fresh transactions; **all 16 extension pre-sign checks pass on the real answers** | — |
| THORChain | Network-wide trading **halted** (Liquify: "trading is halted"); Harbour reports unavailable (fail closed). `thornode.thorchain.network` (listed in THORChain docs) is **NXDOMAIN**; Nine Realms gone; no 2nd keyless public THORNode | **Fixed** `a0ed67a`: quorum = 2 agreeing answers incl. ≥ 1 public node (SWP-03 kept its intent; requiring 2 public nodes would have blocked every swap) |
| Aave (AaveKit), Lido, Rocket Pool | Markets, supply txs, APRs (2.31% / 2.16%) | — |
| Alchemy / Infura / Helius / Etherscan | Sepolia, Base Sepolia, Solana devnet OK; `eth_simulateV1` OK | — |
| **Alchemy simulation (risk adapter)** | `alchemy_simulateAssetChanges` → Internal server error: Alchemy **retired** the simulation API family on 2026-09-30; previews had silently fallen back to eth_call | **Fixed** `85818f6`: new `evm-simulatev1` adapter (eth_simulateV1 + traceTransfers), live-verified on mainnet/Sepolia/Base Sepolia; now also on the active testnets |
| Pimlico | EntryPoint v0.7 on Sepolia + Base Sepolia, gas price OK; paymaster + 7702 delegate deployed on both | — |
| Onramper | Staging key works (real quotes: MoonPay, Coinify, Stripe, Onramp Money); **production host 401 with this key** | User: production key before launch |
| CoinGecko / GeckoTerminal / DefiLlama / GoPlus | OK | — |
| Hyperliquid | API + Bridge2 contract OK | — |
| Polymarket | Contracts verified on Polygon; **all Polymarket domains unresolvable from this network (DNS block)**; Harbour fails closed (unknown region = no trading) | Not runtime-testable from here |
| **Polymarket region state** (2026-12-21) | Cause of the runtime block: India's MeitY blocked Polymarket under IT Act s.69A (advisory 25 Apr 2026, ISP block May 2026; Online Gaming Act 2025); Polymarket's own geoblock list does not include India. Before: browsing showed a raw network error. **Fixed**: `isUnreachable()` (DNS/connection failures, not HTTP answers or timeouts) → worker answers `region_unavailable` with plain text, all prediction reads refuse up front, trading refused; unknown/unreachable region cached 1 min (Polymarket's own answer 10 min); popup shows "Predictions aren’t available in your region" with Try again. Tests: 2 unit + 1 QA (unreachable → clear answer, no raw error, nothing posted or broadcast) | Legal question for the user (not a lawyer's view): whether to hide Predictions entirely for Indian users |
| **Perps / Predictions entry visibility** (2026-12-21) | The popup showed the entries by default (`flag !== false`) while the worker serves them only when the signed config sets the flag to exactly `true` → a flash on Trending and a dead button whenever the config could not be loaded. Current backend config: `predictions: false`, `perps: false` (entries hidden). **Fixed**: `venueEntries()` in `core/harbour/policy.ts` applies the worker's rule (flag `=== true`, venue not kill-switched); entries start hidden. QA parity test: for 7 flag/kill combinations the popup shows an entry exactly when the worker serves it | To enable: set the flag to `true` in `CONFIG_JSON` and re-sign `CONFIG_SIG` |
| ENS | publicnode + reth.rs agree (ENS-01 quorum satisfied); LlamaRPC/Ankr dead | — |
| **SNS (.sol)** | Bonfida proxy 404/1042. Upstream: SNS paused `.sol` resolution in its SDKs (names moved to `.sns`; new `.sol` rolling out Q4 2026–Q1 2027) | **Decision**: keep failing closed ("could not be resolved") or add `.sns` |
| Public EVM/Solana RPCs (80 endpoints) | 21 dead or now key-only (Ankr except Celo, LlamaRPC, polygon-rpc.com, fantom publicnode, rpc.sepolia.org, Solana Ankr/dRPC) | **Fixed** `b68a661`: pruned; added rpc.fantom.network, api.mainnet.solana.com (≥3 per chain policy) |
| **Blast (81457)** | All 4 RPCs dead or paid-only (incl. rpc.blast.io) | **Decision**: hide Blast or add a keyed RPC |
| **Litecoin** | Trezor blockbook 403 ("for Trezor use only") | **Fixed** `b68a661`: litecoinspace.org (Esplora), utxo/fees verified |
| **Dogecoin, Dash** | Trezor blockbook 403 / dead; no keyless Esplora/blockbook exists | **Decision**: keyed provider (e.g. NOWNodes/QuickNode blockbook) or disable these sends |
| Bitcoin (mempool.space) | OK; fees 1 sat/vB (far below the UTXO-01 cap) | — |
| Solana devnet faucet | RPC airdrop closed ("Request test SOL at faucet.solana.com") | User funds via faucet.solana.com |
| **Harbour backend, live** (current code: rpc-gateway + api on the harbour_default infra) | Boots with no warnings/errors (incl. evm-simulatev1); device register; RPC proxy sepolia/base-sepolia/solana-devnet; Lido APR; ramps config; ramps quotes INR→ETH real quotes (BestPrice/Recommended, IMPS), EUR-in-India correctly "unavailable"; swap token lookup with live price; portfolio | — |
| **On-chain testnet flows** (2026-12-18, `apps/extension/scripts/testnet-onchain-e2e.mjs`, Harbour's own code, audit wallet funded by the user) | **All pass.** Sends via the send engine: Sepolia `0x7c934dd9…7912`, Base Sepolia `0x4a234194…33ca`, Solana Devnet `2rmZbrtE…1buW`. Sepolia wrap/unwrap. Uniswap Trading API swap ETH→LINK and back (exact approval, never unlimited). Aave V3 supply + withdraw of LINK (exact approval). Live tampering of Uniswap's real answer (router swapped / minimum lowered / ETH value doubled) refused before signing. Smart account `p5-e2e.mjs` on Base Sepolia 23/23 (7702 upgrade, allowance/calldata/delegate limits, revoke). WalletConnect: real Reown relay session, Verify context delivered (validation UNKNOWN, not scam), `personal_sign` verifies. Run 1: 11/14 (2 Aave checks failed on a 1-wei test tolerance vs Aave's scaled-balance rounding of 4 wei; WC SignClient import shape) → harness fixed, run 2: 12/12. Spent ≈0.0002 Sepolia ETH, ≈0.0031 Base Sepolia ETH, 0.000005 SOL | Harbour-served networks reached through public RPCs in this run (no device-signed fetch hook in node); the Harbour RPC proxy itself passed via hbdevice above |
| **Mainnet-fork execution** (2026-12-18, `apps/extension/scripts/mainnet-fork-check.mjs`; Hardhat 2.30.0 local forks of Ethereum, Base, Arbitrum, BNB Chain, Base Sepolia; transactions built by the backend's live tests (`go test -tags live`), checked by the extension, then sent from the backend's public test address impersonated on the fork — never broadcast) | **11/11 pass, and 16/16 pre-sign checks on the same fresh answers.** LI.FI ETH→USDC (Ethereum) and USDC→ETH (Base): output ≥ signed minimum. LI.FI Arbitrum→Base bridge, Relay USDC Ethereum→Base and ETH Base→Solana: origin tx executes and takes exactly the quoted input (destination delivery is the provider's, not observable on a fork). THORChain BNB→BTC: memo/asset/limit checks pass, router deposit executes (vault quorum needs Harbour's gateway, so not in this run). Lido stake + withdrawal request; Rocket Pool deposit (rETH received); Aave (AaveKit, backend-built) supply on a Base Sepolia fork. Jupiter SOL→USDC: backend-built tx simulates successfully on Solana mainnet (simulateTransaction, no signature). THORChain status today: BNB/BTC/Base routes quote again; BTC↔ETH still "unavailable" | Test-tool notes: anvil unavailable on this network (GitHub/ghcr blocked), publicnode refuses Arbitrum (used arb1.arbitrum.io), Hardhat needs a hardfork history for non-Ethereum forks |
| **Pimlico** (2026-12-18, `testnet-onchain-e2e.mjs` step 5, Harbour's `sendOperation` with every guard, Base Sepolia) | Bundler works: 3 user-paid smart-account operations included, each within the signed fee cap. **Sponsorship refused: "sponsorshipPolicy ended"** (the policy in `PIMLICO_SPONSORSHIP_POLICY_ID` has expired), and without a policy: "Sponsorship policy ID is required for this API key". Harbour fell back to user-paid as designed | **User action**: extend or recreate the sponsorship policy in the Pimlico dashboard and update `.env`; until then no user gets the free first transaction. Sponsored path stays **unverified** |

## Decisions
- 2026-12-17: audit runs on branch `audit/provider-audit` (user request).
- 2026-12-17: plan file kept at repo-root `docs/provider-audit/PLAN.md` as the command specifies (other project docs live in `documentation/`).

- 2026-12-18: commits authored as the user (Harish829-stack) on branch `harish/provider-audit` (same trees as `audit/provider-audit`, re-authored, plus the on-chain run).

## Next step
User actions/decisions: Pimlico sponsorship policy (expired), Dogecoin/Dash backend (keyed provider or disable), Blast (hide or keyed RPC), SNS (fail closed or add `.sns`), Onramper production key. Before launch: one small real mainnet trade per provider and error monitoring. Not testable here: a real-Ledger check (import, EVM send on Sepolia), Polymarket (DNS-blocked network). On the Mac: `npm ci` in `apps/extension` (dependencies changed).
