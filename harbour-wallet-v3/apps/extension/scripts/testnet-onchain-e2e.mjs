// On-chain TESTNET check of Harbour's provider integrations, using the SAME production code the wallet runs: the send engine
// (EVM + Solana), the testnet Swap (Uniswap Trading API, with every pre-sign check) and Earn (Aave V3) flows, the smart account
// (scripts/p5-e2e.mjs) and a live WalletConnect session (Reown relay + Verify). Refuses anything that is not Sepolia, Base Sepolia
// or Solana Devnet. Never prints a key or a secret.
//
//   AUDIT_ENV_FILE=<file with AUDIT_MNEMONIC=...>  [UNISWAP_API_KEY=...] [WC_PROJECT_ID=...] [PIMLICO_API_KEY=... PIMLICO_SPONSORSHIP_POLICY_ID=...] [OUT=<dir>] [SKIP=wc,aa,...] \
//     node scripts/testnet-onchain-e2e.mjs
//
// Harbour-served networks are reached through public RPCs here (the service worker's device-signed fetch hook is not present in
// node); the Harbour RPC proxy itself is checked separately by the backend's hbdevice tool. Exit code 0 only if every check passes.
process.env.DO_NOT_TRACK = '1';
import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createPublicClient, http, formatEther, formatUnits, decodeFunctionData, erc20Abi, zeroAddress, getAddress, recoverMessageAddress, toHex } from 'viem';
import { sepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import pkg from '@trustwallet/wallet-core';

const root = fileURLToPath(new URL('../', import.meta.url));
const SKIP = new Set((process.env.SKIP ?? '').split(',').filter(Boolean));
const RPC = { sepolia: process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com', 'base-sepolia': process.env.BASE_SEPOLIA_RPC_URL ?? 'https://base-sepolia-rpc.publicnode.com', 'solana-devnet': process.env.SOLANA_DEVNET_RPC_URL ?? 'https://api.devnet.solana.com' };
// Harbour's API RPC URLs -> public endpoints of the same network (see header). Anything else on localhost is refused.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url instanceof Request ? url.url : url); const m = u.match(/^https?:\/\/localhost:8080\/v1\/rpc\/([a-z0-9-]+)/);
  if (m) { const net = m[1]; if (!RPC[net]) throw new Error(`refusing ${net}: not a test network`); return realFetch(RPC[net], init); }
  if (/^https?:\/\/localhost/.test(u)) throw new Error('no Harbour API in this check');
  return realFetch(url, init);
};

const out = await build({
  stdin: { contents: `export * from './core/chains/send/index'; export { chainByEvmId, TESTNET_CHAINS } from './core/chains/index'; export { SOLANA_DEVNET } from './core/chains/testnets';
export { prepareEvm, signEvmTx, broadcastEvm } from './core/chains/send/evm';
export { prepareSwap, setUniswapBackend, prepareWrap } from './integrations/testnet-defi/uniswap'; export { prepareEarn, listEarnAssets, reserve } from './integrations/testnet-defi/aave';
export { SEPOLIA } from './integrations/testnet-defi/config';
export { sendOperation } from './core/smartAccount/send'; export { signUserOp } from './core/smartAccount/kit'; export { ENTRYPOINT_V07 } from './core/smartAccount/constants'; export { evmAccountFromBytes } from './core/provider/evmAccount';`, resolveDir: join(root, 'src'), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', external: ['@trustwallet/wallet-core'], define: { 'import.meta.env': '{}' }, banner: { js: `import { createRequire as __cr } from 'node:module'; const require = __cr(${JSON.stringify(import.meta.url)});` },
});
const file = join(root, 'node_modules/.cache/harbour-onchain-e2e/bundle.mjs'); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, out.outputFiles[0].text);
const S = await import(pathToFileURL(file).href);

const results = []; const txs = {};
const check = (name, ok, note = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? '  (' + note + ')' : ''}`); };
const short = (e) => String(e?.shortMessage ?? e?.message ?? e).split('\n')[0].slice(0, 160);
const step = async (name, f) => { try { await f(); } catch (e) { check(name, false, short(e)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- keys (wallet-core, the same derivation the wallet uses; nothing is printed) ----------
const readEnv = (f) => Object.fromEntries(readFileSync(f, 'utf8').split('\n').filter((l) => /^[A-Z0-9_]+=/.test(l)).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2')]; }));
const audit = readEnv(process.env.AUDIT_ENV_FILE ?? join(root, '../../../.env.audit-testnet'));
if (!audit.AUDIT_MNEMONIC) { console.error('AUDIT_MNEMONIC missing'); process.exit(2); }
const core = await pkg.initWasm();
const hd = core.HDWallet.createWithMnemonic(audit.AUDIT_MNEMONIC, '');
const keyOf = (coin) => { const pk = hd.getKeyForCoin(coin); return { key: new Uint8Array(pk.data()), address: core.CoinTypeExt.deriveAddress(coin, pk) }; };
const evm = keyOf(core.CoinType.ethereum); const sol = keyOf(core.CoinType.solana); hd.delete();
if (audit.AUDIT_EVM_ADDRESS && evm.address.toLowerCase() !== audit.AUDIT_EVM_ADDRESS.toLowerCase()) throw new Error('EVM address mismatch');
if (audit.AUDIT_SOLANA_ADDRESS && sol.address !== audit.AUDIT_SOLANA_ADDRESS) throw new Error('Solana address mismatch');
const evmPk = toHex(evm.key); const account = privateKeyToAccount(evmPk);
const env = { core, fetch: globalThis.fetch };

const SEP = S.chainByEvmId(11155111) ?? S.TESTNET_CHAINS.find((c) => c.evmChainId === 11155111);
const BSEP = S.chainByEvmId(84532) ?? S.TESTNET_CHAINS.find((c) => c.evmChainId === 84532);
const SOL = S.SOLANA_DEVNET;
const pubs = { [SEP.id]: createPublicClient({ chain: sepolia, transport: http(RPC.sepolia, { timeout: 30_000 }) }), [BSEP.id]: createPublicClient({ transport: http(RPC['base-sepolia'], { timeout: 30_000 }) }) };
if ((await pubs[SEP.id].getChainId()) !== 11155111 || (await pubs[BSEP.id].getChainId()) !== 84532) { console.error('Refusing: RPC is not the expected testnet.'); process.exit(2); }
const solRpc = async (method, params) => (await (await realFetch(RPC['solana-devnet'], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
if ((await solRpc('getGenesisHash', [])) !== 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG') { console.error('Refusing: Solana RPC is not devnet.'); process.exit(2); }

const balances = async (tag) => {
  const [a, b, c] = await Promise.all([pubs[SEP.id].getBalance({ address: evm.address }), pubs[BSEP.id].getBalance({ address: evm.address }), solRpc('getBalance', [sol.address, { commitment: 'confirmed' }])]);
  console.log(`${tag}: Sepolia ${formatEther(a)} ETH | Base Sepolia ${formatEther(b)} ETH | Solana Devnet ${formatUnits(BigInt(c.value), 9)} SOL`);
  return { sep: a, bsep: b, sol: BigInt(c.value) };
};
const start = await balances('balances before');
check('wallet funded on all three networks', start.sep > 0n && start.bsep > 0n && start.sol > 0n);

// ---------- 1. sends through the send engine (quote -> policy -> sign -> broadcast -> status) ----------
const waitStatus = async (chain, hash, from) => { for (let i = 0; i < 60; i++) { const s = await S.txStatus(env, chain, hash, from); if (s.state === 'confirmed' || s.state === 'failed') return s; await sleep(3000); } return { state: 'timeout' }; };
const sendNative = async (chain, from, key, amount, label) => step(label, async () => {
  const p = { chain, from, to: from, amount, asset: { kind: 'native', decimals: chain.decimals, symbol: chain.symbol } };
  const q = await S.familyOf(chain).quote(env, p);
  const codes = q.issues.map((i) => i.code);
  const r = await S.signAndBroadcast(env, p, key, q, 'average');
  txs[label] = r.hash; const s = await waitStatus(chain, r.hash, from);
  check(label, s.state === 'confirmed', `${r.hash}; issues=[${codes}]`);
});
if (!SKIP.has('send')) {
  await sendNative(SEP, evm.address, evm.key, 10n ** 14n, 'send: Sepolia 0.0001 ETH (self)');
  await sendNative(BSEP, evm.address, evm.key, 10n ** 14n, 'send: Base Sepolia 0.0001 ETH (self)');
  await sendNative(SOL, sol.address, sol.key, 1_000_000n, 'send: Solana Devnet 0.001 SOL (self)');
}

// ---------- 2. testnet Swap (Uniswap Trading API) and Earn (Aave V3) on Sepolia ----------
// Same three calls, headers and bodies as the backend's swapsvc.UniswapPrepare (apps/backend/internal/swapsvc/uniswap.go).
const UNI = 'https://trade-api.gateway.uniswap.org/v1';
const uniHeaders = { 'content-type': 'application/json', 'x-api-key': process.env.UNISWAP_API_KEY ?? '', 'x-universal-router-version': '2.1.2', 'x-permit2-disabled': 'true' };
const uniPost = async (path, body) => { const r = await realFetch(UNI + path, { method: 'POST', headers: uniHeaders, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`uniswap ${path} ${r.status} ${j?.errorCode ?? ''}`); return j; };
const uniswapLikeBackend = async (b) => {
  const q = await uniPost('/quote', { type: 'EXACT_INPUT', amount: b.amount, tokenInChainId: b.chainId, tokenOutChainId: b.chainId, tokenIn: b.tokenIn, tokenOut: b.tokenOut, swapper: b.swapper, slippageTolerance: b.slippageBps / 100, routingPreference: 'BEST_PRICE', permitAmount: 'EXACT' });
  const outp = { routing: q.routing, quote: q.quote, isTokenApprovalApplicable: q.isTokenApprovalApplicable };
  if (b.tokenIn.toLowerCase() !== zeroAddress && q.isTokenApprovalApplicable !== false) { const a = await uniPost('/check_approval', { walletAddress: b.swapper, amount: b.amount, token: b.tokenIn, chainId: b.chainId, tokenOut: b.tokenOut, tokenOutChainId: b.chainId }); outp.approval = a.approval ?? undefined; outp.cancel = a.cancel ?? undefined; }
  const s = await uniPost('/swap', { quote: q.quote, deadline: b.deadline }); outp.swap = s.swap ?? s.swapTransaction; return outp;
};
const client = pubs[SEP.id];
const execCalls = async (label, prepared) => {
  for (const [i, c] of prepared.calls.entries()) {
    const prep = await S.prepareEvm(env, SEP, evm.address, { to: c.to, value: c.value, data: c.data }, 300_000n);
    if (prep.estimateError) throw new Error(`${c.label}: simulation failed, nothing signed (${prep.estimateError.slice(0, 100)})`);
    const built = await S.signEvmTx(SEP, evm.key, evm.address, prep.ctx, 'average', { to: c.to, value: c.value, data: c.data, gas: (prep.ctx.gas * 12n) / 10n });
    const hash = await S.broadcastEvm(env, SEP, built.raw);
    const rc = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
    txs[`${label} #${i + 1} ${c.label}`] = hash;
    if (rc.status !== 'success') throw new Error(`${c.label} reverted (${hash})`);
  }
};
// Aave stores scaled balances (amount / liquidity index, rounded), so a round trip can lose a few wei.
const aaveDust = (x) => x / 10n ** 12n + 10n;
const approveAmount = (calls) => calls.filter((c) => c.data?.startsWith('0x095ea7b3')).map((c) => decodeFunctionData({ abi: erc20Abi, data: c.data }).args[1]);

if (!SKIP.has('defi')) {
  S.setUniswapBackend(uniswapLikeBackend);
  const deadline = () => Math.floor(Date.now() / 1000) + 600;
  await step('wrap/unwrap 0.0005 test ETH', async () => {
    await execCalls('wrap', await S.prepareWrap(client, evm.address, 5n * 10n ** 14n, 'wrap'));
    await execCalls('unwrap', await S.prepareWrap(client, evm.address, 5n * 10n ** 14n, 'unwrap'));
    check('wrap/unwrap 0.0005 test ETH', true);
  });
  // Live negative checks: Uniswap's real answer, tampered, must be refused before anything is signed.
  if (process.env.UNISWAP_API_KEY) await step('swap pre-sign checks refuse tampered answers', async () => {
    const usdc = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238'; const amt = 10n ** 15n;
    const tamper = async (f) => { S.setUniswapBackend(async (b) => f(await uniswapLikeBackend(b))); try { await S.prepareSwap(client, evm.address, zeroAddress, usdc, amt, 100, deadline()); return 'accepted'; } catch (e) { return short(e); } finally { S.setUniswapBackend(uniswapLikeBackend); } };
    const r1 = await tamper((p) => ({ ...p, swap: { ...p.swap, to: '0x000000000000000000000000000000000000dEaD' } }));
    const r2 = await tamper((p) => ({ ...p, quote: { ...p.quote, output: { ...p.quote.output, minimumAmount: '1' } } }));
    const r3 = await tamper((p) => ({ ...p, swap: { ...p.swap, value: '0x' + (amt * 2n).toString(16) } }));
    console.log(`      router swapped -> ${r1}\n      minimum lowered -> ${r2}\n      value doubled -> ${r3}`);
    check('swap pre-sign checks refuse tampered answers', ![r1, r2, r3].includes('accepted'));
  });
  if (!process.env.UNISWAP_API_KEY) check('Uniswap swap (UNISWAP_API_KEY not set)', false);
  else await step('swap + earn round trip', async () => {
    // Pick a token Uniswap can route to that Aave also lists (so the same token proves Earn), else Circle USDC for the swap only.
    const reserves = (await S.listEarnAssets(client, evm.address)).map((a) => a.address);
    const candidates = [...reserves, '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238'];
    let token, prepared; const amountIn = 2n * 10n ** 15n;
    for (const t of candidates) { try { prepared = await S.prepareSwap(client, evm.address, zeroAddress, t, amountIn, 100, deadline()); token = t; break; } catch { /* no route */ } }
    if (!token) throw new Error('Uniswap has no Sepolia route from ETH to any candidate token right now');
    const sym = prepared.review.outputSymbol; console.log(`      swap route ETH -> ${sym} (${token}); expected ${prepared.review.expectedOutput}, minimum ${prepared.review.minimumOutput}`);
    await execCalls('swap ETH->token', prepared);
    const got = await client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [evm.address] });
    check(`swap: 0.002 ETH -> ${sym} via Uniswap Universal Router`, got >= BigInt(prepared.review.minimumOutput), `received ${got}`);
    let back = got;
    if (reserves.some((r) => r.toLowerCase() === token.toLowerCase())) {
      const sup = await S.prepareEarn(client, evm.address, token, got, 'supply');
      check('earn: supply approval is exactly the amount (never unlimited)', approveAmount(sup.calls).every((a) => a === got));
      await execCalls('aave supply', sup);
      const after = await S.reserve(client, token, evm.address);
      check(`earn: supplied ${sym} to Aave V3`, BigInt(after.supplied) >= got - aaveDust(got), `aToken balance ${after.supplied}`);
      const wd = await S.prepareEarn(client, evm.address, token, BigInt(after.supplied), 'withdraw');
      await execCalls('aave withdraw', wd);
      back = await client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [evm.address] });
      check(`earn: withdrew ${sym} from Aave V3`, back >= got - aaveDust(got), `balance ${back}`);
    } else console.log('      (swap token is not an Aave reserve; Earn round trip skipped)');
    try {
      const rev = await S.prepareSwap(client, evm.address, token, zeroAddress, back, 100, deadline());
      check('swap back: token approval is exactly the input (never unlimited)', approveAmount(rev.calls).every((a) => a === back));
      await execCalls('swap token->ETH', rev);
      check(`swap back: ${sym} -> ETH via the Uniswap proxy`, true);
    } catch (e) { check(`swap back: ${sym} -> ETH`, false, short(e)); }
  });
}

// ---------- 3. smart account (EIP-7702 + delegation limits + revoke), existing P5 end-to-end on Base Sepolia ----------
if (!SKIP.has('aa')) {
  const r = spawnSync(process.execPath, [join(root, 'scripts/p5-e2e.mjs')], { env: { ...process.env, RPC_URL: RPC['base-sepolia'], OWNER_PK: evmPk, CHAIN: 'base-sepolia' }, encoding: 'utf8', timeout: 900_000 });
  const lines = (r.stdout + r.stderr).split('\n').filter((l) => /^(PASS|FAIL)|chain |balance|error/i.test(l));
  for (const l of lines) console.log('      ' + l.slice(0, 200));
  check('smart account: p5-e2e on Base Sepolia (7702 upgrade, scoped permissions, revoke)', r.status === 0, `${lines.filter((l) => l.startsWith('PASS')).length} sub-checks passed`);
}

// ---------- 5. Pimlico bundler + paymaster: one sponsored and one user-paid operation through sendOperation (all guard checks) ----------
// Same request the gateway forwards (apps/backend/internal/api/gateway.go): Pimlico v2 RPC, sponsorship policy pinned as the context.
// Needs the account to run the pinned delegate on Base Sepolia (step 3 leaves it enabled).
if (!SKIP.has('pm') && process.env.PIMLICO_API_KEY) await step('pimlico', async () => {
  const chainId = 84532; const pub = pubs[BSEP.id]; const policy = process.env.PIMLICO_SPONSORSHIP_POLICY_ID ?? '';
  let id = 0;
  const bundler = async (method, params) => {
    if (method === 'pm_sponsorUserOperation' && policy) params = [params[0], params[1], { sponsorshipPolicyId: policy }];
    const r = await realFetch(`https://api.pimlico.io/v2/${chainId}/rpc?apikey=${encodeURIComponent(process.env.PIMLICO_API_KEY)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const j = await r.json();
    if (j?.error) { const msg = String(j.error.message ?? 'bundler error').slice(0, 160); if (method === 'pm_sponsorUserOperation') sponsorError = msg; throw new Error(msg); }
    return j.result;
  };
  let sponsorError = '';
  const epAbi = [{ type: 'function', name: 'getNonce', stateMutability: 'view', inputs: [{ name: 'sender', type: 'address' }, { name: 'key', type: 'uint192' }], outputs: [{ type: 'uint256' }] }];
  const deps = { chainId, account: getAddress(evm.address), getCode: () => pub.getCode({ address: evm.address }),
    readNonce: () => pub.readContract({ address: S.ENTRYPOINT_V07, abi: epAbi, functionName: 'getNonce', args: [evm.address, 0n] }), bundler,
    signUserOp: (op) => S.signUserOp(op, chainId, S.evmAccountFromBytes(evm.key)), getTxReceipt: (h) => pub.getTransactionReceipt({ hash: h }) };
  const calls = [{ to: '0x000000000000000000000000000000000000dEaD', value: '0x1', data: '0x' }];
  const before = await pub.getBalance({ address: evm.address });
  const a = await S.sendOperation(deps, { calls, sponsor: true }, 180_000); txs['pimlico sponsored'] = a.txHash;
  const mid = await pub.getBalance({ address: evm.address });
  check('pimlico: sponsored operation included (paymaster paid the gas)', a.sponsored && before - mid === 1n, `${a.txHash}; sponsored=${a.sponsored}; account paid ${before - mid} wei${sponsorError ? '; Pimlico refused sponsorship: ' + sponsorError : ''}`);
  const b = await S.sendOperation(deps, { calls, sponsor: false }, 180_000); txs['pimlico user-paid'] = b.txHash;
  const after = await pub.getBalance({ address: evm.address });
  check('pimlico: user-paid operation included (fee within the signed cap)', !b.sponsored && mid - after > 1n && mid - after - 1n <= b.maxFeeWei, `${b.txHash}; fee ${mid - after - 1n} wei, cap ${b.maxFeeWei}`);
});

// ---------- 4. WalletConnect: real Reown relay session, Verify context, personal_sign ----------
if (!SKIP.has('wc') && process.env.WC_PROJECT_ID) await step('walletconnect', async () => {
  const { Core } = await import('@walletconnect/core'); const { WalletKit } = await import('@reown/walletkit'); const { buildApprovedNamespaces } = await import('@walletconnect/utils');
  const scm = await import('@walletconnect/sign-client'); const SignClient = scm.SignClient ?? scm.default?.SignClient ?? scm.default?.default ?? scm.default;
  const projectId = process.env.WC_PROJECT_ID; const meta = (n) => ({ name: n, description: 'Harbour provider audit', url: 'https://harbour.local', icons: [] });
  const wallet = await WalletKit.init({ core: new Core({ projectId, customStoragePrefix: 'wallet' }), metadata: meta('Harbour audit wallet') });
  const dapp = await SignClient.init({ projectId, metadata: meta('Harbour audit dApp'), customStoragePrefix: 'dapp' });
  let verify;
  wallet.on('session_proposal', async ({ id, params, verifyContext }) => {
    verify = verifyContext?.verified;
    const namespaces = buildApprovedNamespaces({ proposal: params, supportedNamespaces: { eip155: { chains: ['eip155:11155111'], methods: ['personal_sign'], events: ['accountsChanged', 'chainChanged'], accounts: [`eip155:11155111:${evm.address}`] } } });
    await wallet.approveSession({ id, namespaces });
  });
  wallet.on('session_request', async ({ id, topic, params }) => {
    const [msg, addr] = params.request.params; const ok = getAddress(addr) === getAddress(evm.address);
    await wallet.respondSessionRequest({ topic, response: ok ? { id, jsonrpc: '2.0', result: await account.signMessage({ message: { raw: msg } }) } : { id, jsonrpc: '2.0', error: { code: 4001, message: 'rejected' } } });
  });
  const { uri, approval } = await dapp.connect({ optionalNamespaces: { eip155: { chains: ['eip155:11155111'], methods: ['personal_sign'], events: ['accountsChanged'] } } });
  await wallet.pair({ uri });
  const session = await Promise.race([approval(), sleep(45_000).then(() => { throw new Error('session approval timed out'); })]);
  check('walletconnect: session over the Reown relay', !!session?.topic);
  check('walletconnect: Verify context delivered (not flagged as scam)', !!verify && verify.isScam !== true, `validation=${verify?.validation}`);
  const message = 'Harbour provider audit ' + new Date().toISOString();
  const sig = await dapp.request({ topic: session.topic, chainId: 'eip155:11155111', request: { method: 'personal_sign', params: [toHex(message), evm.address] } });
  check('walletconnect: personal_sign round trip verifies', getAddress(await recoverMessageAddress({ message, signature: sig })) === getAddress(evm.address));
  await dapp.disconnect({ topic: session.topic, reason: { code: 6000, message: 'done' } }).catch(() => {});
});

evm.key.fill(0); sol.key.fill(0);
await balances('balances after');
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
if (process.env.OUT) writeFileSync(join(process.env.OUT, 'onchain-e2e.json'), JSON.stringify({ date: new Date().toISOString(), address: { evm: evm.address, solana: sol.address }, results, txs }, null, 1));
process.exit(failed ? 1 : 0);
