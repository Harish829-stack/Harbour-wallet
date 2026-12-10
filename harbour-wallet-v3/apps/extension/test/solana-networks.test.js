// Solana mainnet + devnet: per-network RPC lists, the backend's ENABLED_CHAINS switch (served -> Harbour RPC proxy, not served -> the
// network's public endpoints, like the EVM networks), sendTransaction signature checks, and the cluster names dApps use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const out = await build({
  stdin: { contents: `export * from './harbour/device'; export * from './harbour/client'; export * from './harbour/fetchHook'; export * from './harbour/config';
    export * from './rpc'; export { publicRpcForBackend } from './chains/rpcUrls'; export { chainById, ENABLED_CHAINS } from './chains/index';
    export { normalizeSolTx } from './provider/methods'; export { mapRequest, negotiate, SOLANA_DEVNET_CAIP, SOLANA_MAINNET_CAIP } from './walletconnect';
    export { b58encode } from './provider/base58'; export { STAKING_ASSETS } from './staking/registry'; export { TOKEN_CHAINS, validTokenAddress } from './chains/adapters/tokens';`,
  resolveDir: fileURLToPath(new URL('../src/core/', import.meta.url)), sourcefile: 'entry.ts', loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', define: { 'import.meta.env': JSON.stringify({ VITE_HB_API_URL: 'https://api.test' }) },
});
const M = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const DEVNET = 'https://api.devnet.solana.com';

test('each Solana network has its own RPC list: the Harbour proxy, and public endpoints of that cluster only', () => {
  assert.deepEqual(M.solanaRpcUrls('solana'), ['https://api.test/v1/rpc/solana']);
  assert.deepEqual(M.solanaRpcUrls('solana-devnet'), ['https://api.test/v1/rpc/solana-devnet']);
  assert.deepEqual(M.solanaRpcUrls(), M.solanaRpcUrls('solana'), 'no network = mainnet (every older caller)');
  const dev = M.solanaPublicRpcUrls('solana-devnet'); const main = M.solanaPublicRpcUrls('solana');
  assert.ok(dev.includes(DEVNET)); assert.ok(!dev.some((u) => /mainnet|helius|publicnode\.com$|solana-rpc/.test(u)), dev.join());
  assert.ok(!main.includes(DEVNET)); assert.ok(main.includes('https://api.mainnet-beta.solana.com'));
  assert.deepEqual(M.publicRpcForBackend('solana-devnet'), dev); assert.deepEqual(M.publicRpcForBackend('solana'), main);
});

test('registry: devnet is a Solana test network with the mainnet address, no price, tokens and staking but not in the Earn list', () => {
  const d = M.chainById('solana-devnet');
  assert.equal(d.kind, 'solana'); assert.equal(d.ct, 'solana'); assert.equal(d.testnet, true); assert.equal(d.cg, undefined);
  assert.ok(M.ENABLED_CHAINS.some((c) => c.id === 'solana-devnet'));
  assert.equal(M.TOKEN_CHAINS['solana-devnet'], 'SPL'); assert.ok(M.validTokenAddress('solana-devnet', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'));
  assert.ok(M.STAKING_ASSETS.some((a) => a.chainId === 'solana-devnet' && a.family === 'solana'));
});

test('cluster names: Wallet Standard and CAIP-2 map to mainnet/devnet; testnet and unknown are refused', () => {
  for (const [c, n] of [['solana:mainnet', 'solana'], ['solana:devnet', 'solana-devnet'], [M.SOLANA_DEVNET_CAIP, 'solana-devnet'], [M.SOLANA_MAINNET_CAIP, 'solana'], ['solana:testnet', null], ['eip155:1', null], [7, null]])
    assert.equal(M.solanaNetworkFromChain(c), n, String(c));
  const tx = Buffer.alloc(120, 1).toString('base64');
  assert.equal(M.normalizeSolTx({ transaction: tx, chain: 'solana:devnet' }).network, 'solana-devnet');
  assert.equal(M.normalizeSolTx({ transaction: tx }).network, undefined);
  assert.throws(() => M.normalizeSolTx({ transaction: tx, chain: 'solana:testnet' }), /not available/);
});

test('WalletConnect offers devnet next to mainnet and labels devnet requests', () => {
  const A = { solana: '11111111111111111111111111111112' };
  const n = M.negotiate({ optionalNamespaces: { solana: { chains: [M.SOLANA_DEVNET_CAIP], methods: ['solana_signTransaction'], events: [] } } }, A, []);
  assert.equal(n.ok, true); assert.deepEqual(n.namespaces.solana.accounts, [`${M.SOLANA_DEVNET_CAIP}:${A.solana}`]);
  const m = M.mapRequest({ chainId: M.SOLANA_DEVNET_CAIP, request: { method: 'solana_signTransaction', params: { transaction: 'AQID' } } }, [M.SOLANA_DEVNET_CAIP], ['solana_signTransaction']);
  assert.equal(m.params.chain, M.SOLANA_DEVNET_CAIP);
});

// A wire transaction: 1 signature, then message bytes.
const SIG = Uint8Array.from({ length: 64 }, (_, i) => i + 1);
const TX = Buffer.concat([Buffer.from([1]), Buffer.from(SIG), Buffer.from([0x80, 1, 0, 1, 2, 3])]).toString('base64');
const OWN = () => M.b58encode(SIG);

function rig(handler) {
  let mem; M.setDeviceStorage({ load: async () => mem, save: async (v) => { mem = v; }, forget: async () => { mem = undefined; } });
  const calls = [];
  const base = async (url, init = {}) => {
    url = String(url); const body = typeof init.body === 'string' ? init.body : init.body ? new TextDecoder().decode(init.body) : ''; calls.push({ url, body });
    init = { ...init, body };
    if (url.endsWith('/v1/devices/challenge')) return json({ challenge: 'c', difficulty: 4 });
    if (url.endsWith('/v1/devices')) return json({ device_id: '11111111-1111-1111-1111-111111111111' }, 201);
    return handler(url, init);
  };
  M.resetUnservedForTests(); M.setRawFetch(base); M.setPublicRpcResolver(M.publicRpcForBackend);
  return { f: M.makeHarbourFetch(base), calls };
}
const post = (f, chain, body) => f(`https://api.test/v1/rpc/${chain}`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 3, ...body }) }).then((r) => r.json());

test('backend serves devnet: reads and sendTransaction go through the signed proxy; a different signature is refused', async () => {
  let sendResult = OWN();
  const { f, calls } = rig(async (url, init) => {
    const b = JSON.parse(init.body);
    if (url === 'https://api.test/v1/rpc/solana-devnet') return json({ jsonrpc: '2.0', id: b.id, result: b.method === 'sendTransaction' ? sendResult : { context: { slot: 1 }, value: 42 } });
    return json({}, 500);
  });
  assert.equal((await post(f, 'solana-devnet', { method: 'getBalance', params: ['x'] })).result.value, 42);
  assert.ok(!calls.some((c) => c.url.startsWith(DEVNET)), 'no public call while the backend serves the network');
  assert.equal((await post(f, 'solana-devnet', { method: 'sendTransaction', params: [TX, { encoding: 'base64' }] })).result, OWN());
  sendResult = 'SomeOtherSignature';
  assert.match((await post(f, 'solana-devnet', { method: 'sendTransaction', params: [TX, { encoding: 'base64' }] })).error.message, /could not confirm/);
  const bad = await post(f, 'solana-devnet', { method: 'sendTransaction', params: ['@@', { encoding: 'base64' }] });
  assert.equal(bad.error.code, -32602);
});

test('backend does not serve devnet (not in ENABLED_CHAINS): the same request is answered by the devnet public endpoint, and remembered', async () => {
  let proxied = 0;
  const { f, calls } = rig(async (url, init) => {
    if (url.startsWith('https://api.test/v1/rpc/')) { proxied++; return json({ error: { code: 'unknown_chain', message: "This network isn't supported." } }, 404); }
    if (url === DEVNET) { const b = JSON.parse(init.body); return json({ jsonrpc: '2.0', id: b.id, result: { context: { slot: 2 }, value: 7 } }); }
    return json({}, 500);
  });
  assert.equal((await post(f, 'solana-devnet', { method: 'getBalance', params: ['x'] })).result.value, 7);
  assert.equal((await post(f, 'solana-devnet', { method: 'getBalance', params: ['x'] })).result.value, 7);
  assert.equal(proxied, 1, 'the refusal is remembered: the second read goes straight to the public endpoint');
  assert.ok(!calls.some((c) => /mainnet/.test(c.url)), 'never a mainnet endpoint for a devnet request');
});

test('backend unreachable: Solana reads fall back to public endpoints, sends do not', async () => {
  const { f, calls } = rig(async (url, init) => {
    if (url.startsWith('https://api.test/v1/rpc/')) throw new TypeError('fetch failed');
    if (url === DEVNET) { const b = JSON.parse(init.body); return json({ jsonrpc: '2.0', id: b.id, result: b.method === 'sendTransaction' ? OWN() : 5 }); }
    return json({}, 500);
  });
  assert.equal((await post(f, 'solana-devnet', { method: 'getSlot', params: [] })).result, 5);
  const n = calls.filter((c) => c.url === DEVNET).length;
  const sent = await post(f, 'solana-devnet', { method: 'sendTransaction', params: [TX, { encoding: 'base64' }] });
  assert.ok(sent.error); assert.equal(calls.filter((c) => c.url === DEVNET).length, n, 'a send is not repeated elsewhere after a transport failure');
});

test('solanaTxSignature reads the first signature (base64 and default base58)', () => {
  assert.equal(M.solanaTxSignature([TX, { encoding: 'base64' }]), OWN());
  assert.equal(M.solanaTxSignature([M.b58encode(Buffer.from(TX, 'base64'))]), OWN());
  for (const p of [[], [1], ['AAAA', { encoding: 'base64' }], [TX, { encoding: 'hex' }]]) assert.equal(M.solanaTxSignature(p), null, JSON.stringify(p));
});
