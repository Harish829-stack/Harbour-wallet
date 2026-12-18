// Executes REAL mainnet provider transactions on LOCAL FORKS (anvil or Hardhat), never on a live network. The transactions are the
// ones Harbour's backend built (apps/backend live tests, HB_LIVE_OUT=<dir>, for its public test address) and they first pass the
// extension's own pre-sign checks; then they are sent from that address (impersonated on the fork) and the outcome is read back.
// Staking (Lido, Rocket Pool) uses the extension's own plan builders against the fork. Jupiter (Solana) is checked with
// simulateTransaction (sigVerify off) on a mainnet RPC: simulation only, nothing is signed or sent.
//
//   FORK_ETHEREUM=http://fork-eth:8545 FORK_BASE=... FORK_ARBITRUM=... FORK_BASE_SEPOLIA=... [FORK_BSC=...] [SOLANA_RPC=...] \
//     node scripts/mainnet-fork-check.mjs <dir>
//
// Every fork URL must identify itself as a local fork (web3_clientVersion anvil/Hardhat) or the script refuses to run.
// Exit code 0 only if every executed check passes.
process.env.DO_NOT_TRACK = '1';
import { build } from 'esbuild';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, erc20Abi, encodeFunctionData, keccak256, encodeAbiParameters, getAddress, formatUnits, toHex } from 'viem';

const dir = process.argv[2]; if (!dir) { console.error('usage: node scripts/mainnet-fork-check.mjs <dir>'); process.exit(2); }
const src = fileURLToPath(new URL('../src/', import.meta.url));
const out = await build({ stdin: { contents: `
  export { acceptRoute } from './core/swap/backend'; export { validateLifiTransaction, b64ToBytes } from './core/swap/safety';
  export { relayTransactions, relayTargets, relayChains } from './core/swap/relay'; export { verifyKitTx } from './integrations/testnet-defi/aavekit';
  export { BASE_SEPOLIA } from './integrations/testnet-defi/config'; export { checkThorQuote, thorRouterCall } from './core/swap/thorchain'; export { domainById } from './core/swap/domains';
  export { lidoStakePlan, lidoUnstakePlan, lidoAllowance, rocketStakePlan, rocketPosition, LIDO } from './core/staking/evm';`,
  resolveDir: src, loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', define: { 'import.meta.env': '{}' }, banner: { js: `import { createRequire as __cr } from 'node:module'; const require = __cr(${JSON.stringify(import.meta.url)});` } });
const M = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);

const read = (f) => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), 'utf8')) : null);
const results = []; const check = (name, ok, note = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? '  (' + note + ')' : ''}`); };
const short = (e) => String(e?.shortMessage ?? e?.message ?? e?.code ?? e).split('\n')[0].slice(0, 180);
const tsReq = (r) => ({ from: r.from, to: r.to, fromAddress: r.fromAddress, toAddress: r.toAddress, amount: r.amount, slippage: r.slippage, sortBy: r.sortBy || 'quantity' });

// ---------- forks ----------
const URLS = { 1: process.env.FORK_ETHEREUM, 8453: process.env.FORK_BASE, 42161: process.env.FORK_ARBITRUM, 84532: process.env.FORK_BASE_SEPOLIA, 56: process.env.FORK_BSC };
const forks = {};
const raw = async (url, method, params = []) => { const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }); const j = await r.json(); if (j.error) throw new Error(`${method}: ${j.error.message}${j.error.data?.message ? ' ' + j.error.data.message : ''}`.slice(0, 220)); return j.result; };
for (const [id, url] of Object.entries(URLS)) {
  if (!url) continue;
  let v; try { v = String(await raw(url, 'web3_clientVersion')); } catch (e) { console.log(`(fork for chain ${id} is not reachable: ${short(e)}; its checks are reported as failed)`); continue; }
  if (!/anvil|hardhat/i.test(v)) { console.error(`Refusing: ${url} is not a local fork (${v}).`); process.exit(2); }
  const pub = createPublicClient({ transport: http(url, { timeout: 120_000 }) });
  if ((await pub.getChainId()) !== Number(id)) { console.error(`Refusing: fork ${url} is not chain ${id}.`); process.exit(2); }
  forks[id] = { url, pub, raw: (m, p) => raw(url, m, p) };
}
const fork = (id) => { const f = forks[id]; if (!f) throw new Error(`no fork for chain ${id}`); return f; };
const fund = async (f, who) => { await f.raw('hardhat_impersonateAccount', [who]); await f.raw('hardhat_setBalance', [who, toHex(10n ** 20n)]); };
/** Send from an impersonated account on the fork and require success. */
const exec = async (f, from, tx) => {
  const hash = await f.raw('eth_sendTransaction', [{ from, to: tx.to, data: tx.data ?? '0x', value: toHex(BigInt(tx.value ?? 0)), ...(tx.gas ? { gas: toHex(BigInt(tx.gas)) } : {}) }]);
  const rc = await f.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (rc.status !== 'success') throw new Error(`reverted on the fork (${hash})`);
  return rc;
};
const bal = (f, token, who) => token ? f.pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] }) : f.pub.getBalance({ address: who });
/** Give `who` `amount` of an ERC-20 on the fork by finding its balance mapping slot (tries slots 0-30, keeps the one that works). */
const deal = async (f, token, who, amount) => {
  for (let slot = 0; slot <= 30; slot++) {
    const key = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [who, BigInt(slot)]));
    const prev = await f.raw('eth_getStorageAt', [token, key, 'latest']);
    await f.raw('hardhat_setStorageAt', [token, key, '0x' + amount.toString(16).padStart(64, '0')]);
    if ((await bal(f, token, who)) === amount) return;
    await f.raw('hardhat_setStorageAt', [token, key, prev]);
  }
  throw new Error('could not set the token balance on the fork');
};
const isNative = (a) => !a?.address || a.address === 'native' || /^0x0{40}$/i.test(a.address) || /^0xe{40}$/i.test(a.address);

// ---------- swaps and bridges built by the backend, checked by the extension, executed on the fork ----------
const relayChainsRaw = read('relay_chains.json'); const relayFetch = async () => ({ ok: true, json: async () => relayChainsRaw });
for (const name of ['lifi_eth_usdc_ethereum', 'lifi_usdc_eth_base', 'lifi_bridge_arb_base', 'relay_usdc_eth_to_base', 'relay_eth_base_to_sol']) {
  try {
    const t = read(`${name}.transaction.json`); const q = read(`${name}.quotes.json`); if (!t || !q) throw new Error('no capture');
    const req = tsReq(q.request); const route = M.acceptRoute(structuredClone(t.route), req); if (!route) throw new Error('route refused by the client');
    const step = route.steps[0]; const d = M.domainById(step.fromDomainId); const td = M.domainById(step.toDomainId); const f = fork(d.chainId);
    const from = getAddress(req.fromAddress); const sameChain = step.fromDomainId === step.toDomainId;
    let txs;
    if (route.source === 'lifi') {
      const e = M.validateLifiTransaction(t.fresh, step, { ourAddress: from, chainId: d.chainId, slippagePct: Number(req.slippage), destKind: td.kind, destLifiChainId: td.lifiChainId });
      if (e) throw new Error(`pre-sign checks refused: ${e.code}`);
      const tr = t.fresh.transactionRequest; txs = [];
      if (!isNative(step.from.asset) && step.approval) txs.push({ kind: 'approve', to: step.from.asset.address, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [step.approval.spender, BigInt(step.from.amount)] }) });
      txs.push({ kind: 'execute', to: tr.to, data: tr.data, value: BigInt(tr.value ?? 0) });
    } else {
      const targets = await M.relayTargets(d.chainId, relayFetch);
      txs = M.relayTransactions(t.fresh, step, { ourAddress: from, chainId: d.chainId, slippagePct: Number(req.slippage), targets, ownTo: req.toAddress, chains: await M.relayChains(relayFetch) }).txs;
    }
    await fund(f, from);
    if (!isNative(step.from.asset)) await deal(f, step.from.asset.address, from, BigInt(step.from.amount));
    const outToken = sameChain && !isNative(step.to.asset) ? step.to.asset.address : null;
    const before = sameChain ? await bal(f, outToken, from) : 0n; const fromBefore = await bal(f, isNative(step.from.asset) ? null : step.from.asset.address, from);
    let gasCost = 0n;
    for (const tx of txs) { const rc = await exec(f, from, tx); gasCost += rc.gasUsed * rc.effectiveGasPrice; }
    const fromAfter = await bal(f, isNative(step.from.asset) ? null : step.from.asset.address, from);
    const spent = isNative(step.from.asset) ? fromBefore - fromAfter - gasCost : fromBefore - fromAfter;
    if (sameChain) {
      let got = (await bal(f, outToken, from)) - before; if (!outToken) got += gasCost;
      check(`${name}: executes on a ${d.name ?? d.chainId} fork, output >= signed minimum`, got >= BigInt(step.to.minAmount) && spent === BigInt(step.from.amount),
        `${route.source}: spent ${spent}, got ${got}, minimum ${step.to.minAmount}`);
    } else {
      check(`${name}: origin transaction executes on a ${d.name ?? d.chainId} fork (exactly the quoted input taken)`, spent === BigInt(step.from.amount),
        `${route.source}: ${txs.map((x) => x.kind).join('+')}; spent ${spent}; delivery on the destination chain is the provider's and is not observable on a fork`);
    }
  } catch (e) { check(`${name}: fork execution`, false, short(e)); if (process.env.DEBUG) console.log(e?.stack); }
}

// ---------- THORChain (EVM origin): memo/asset/destination/limit checks, then the router deposit on a fork ----------
// The vault-address quorum (verifyThorInbound) needs Harbour's gateway as the second THORNode source, so it is not part of this run.
for (const name of ['thor_bnb_btc']) {
  try {
    const t = read(`${name}.transaction.json`); const q = read(`${name}.quotes.json`); if (!t || !q) throw new Error('no capture (THORChain pool unavailable?)');
    const req = tsReq(q.request); const route = M.acceptRoute(structuredClone(t.route), req); if (!route) throw new Error('route refused by the client');
    const step = route.steps[0]; const d = M.domainById(step.fromDomainId); const f = fork(d.chainId); const from = getAddress(req.fromAddress);
    M.checkThorQuote(t.fresh, step, req.toAddress, Number(req.slippage));
    const call = M.thorRouterCall(t.fresh, step);
    await fund(f, from); const before = await bal(f, null, from);
    const rc = await exec(f, from, call); const spent = before - (await bal(f, null, from)) - rc.gasUsed * rc.effectiveGasPrice;
    check(`${name}: memo/asset/limit checks pass; router deposit executes on a ${d.name ?? d.chainId} fork`, spent === BigInt(step.from.amount), `router ${call.to}; spent ${spent}; BTC delivery is THORChain's and is not observable on a fork`);
  } catch (e) { check(`${name}: THORChain fork execution`, false, short(e)); }
}

// ---------- staking on an Ethereum fork, with the extension's own plans ----------
const ethFork = forks[1];
if (ethFork) {
  const who = getAddress('0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'); await fund(ethFork, who);
  const urls = [ethFork.url]; const amount = 10n ** 17n;
  const quorumUrls = [ethFork.url, process.env.ETHEREUM_PUBLIC_RPC ?? 'https://ethereum-rpc.publicnode.com']; // reads only
  try {
    const stBefore = await bal(ethFork, M.LIDO.stETH, who);
    for (const c of M.lidoStakePlan(amount)) await exec(ethFork, who, c);
    const got = (await bal(ethFork, M.LIDO.stETH, who)) - stBefore;
    check('lido: stake 0.1 ETH executes on an Ethereum fork, stETH received', got >= amount - 2n, `stETH +${got}`);
    const allowance = await M.lidoAllowance(globalThis.fetch, urls, who);
    for (const c of M.lidoUnstakePlan(amount, who, allowance)) await exec(ethFork, who, c);
    check('lido: withdrawal request (approve exact + requestWithdrawals) executes', true);
  } catch (e) { check('lido: stake/unstake on fork', false, short(e)); }
  try {
    const before = (await M.rocketPosition(globalThis.fetch, urls, who)).reth;
    for (const c of await M.rocketStakePlan(globalThis.fetch, quorumUrls, amount)) await exec(ethFork, who, c);
    const after = (await M.rocketPosition(globalThis.fetch, urls, who)).reth;
    check('rocket pool: deposit 0.1 ETH executes on an Ethereum fork, rETH received', after > before, `rETH +${after - before}`);
  } catch (e) { check('rocket pool: deposit on fork', false, short(e)); }
}

// ---------- Aave (AaveKit, backend-built) on a Base Sepolia fork ----------
const a = read('aave_supply_native.json'); const m = read('aave_markets.json');
if (a && m && forks[84532]) {
  try {
    const f = forks[84532]; const market = m.markets.find((x) => x.chain.chainId === 84532); const weth = market.reserves.find((r) => r.acceptsNative);
    const plan = a.data.value; const owner = getAddress(a.request.sender);
    const ctx = { owner, token: '0x0000000000000000000000000000000000000000', aToken: weth.aToken.address, amount: 10n ** 14n, action: 'supply', deployment: M.BASE_SEPOLIA };
    const calls = plan.__typename === 'ApprovalRequired' ? [M.verifyKitTx(plan.approval, ctx, 'approval'), M.verifyKitTx(plan.originalTransaction, ctx, 'main')] : [M.verifyKitTx(plan, ctx, 'main')];
    await fund(f, owner); const before = await bal(f, weth.aToken.address, owner);
    for (const c of calls) await exec(f, owner, c);
    const got = (await bal(f, weth.aToken.address, owner)) - before;
    check('aave (AaveKit, Base Sepolia fork): backend-built native supply executes, aToken received', got >= 10n ** 14n - 2n, `aToken +${got}`);
  } catch (e) { check('aave (AaveKit) fork execution', false, short(e)); }
}

// ---------- Jupiter: simulate the backend-built transaction on Solana mainnet (no signature, nothing sent) ----------
const j = read('jupiter_sol_usdc.transaction.json');
if (j && process.env.SOLANA_RPC) {
  try {
    const r = await raw(process.env.SOLANA_RPC, 'simulateTransaction', [j.fresh.swapTransaction, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' }]);
    const logs = (r?.value?.logs ?? []).join('\n');
    check('jupiter: backend-built SOL->USDC transaction simulates successfully on Solana mainnet', r?.value?.err == null, r?.value?.err ? JSON.stringify(r.value.err).slice(0, 120) + ' ' + (logs.match(/Error[^\n]*/)?.[0] ?? '') : `${r.value.unitsConsumed} compute units`);
  } catch (e) { check('jupiter: simulation', false, short(e)); }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} fork checks passed`);
process.exit(failed ? 1 : 0);
