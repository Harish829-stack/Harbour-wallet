// Adversarial review 2026-12-22 (project doc claude/adversarial-review-2026-12-22.md): L-02 typed-data truncation and access-field
// detection, L-03 site-added networks for real chain IDs and custom-network transactions. C-01, M-01 and L-04 are covered in
// provider.test.js; L-01 in passkey.test.js and pentest-regressions.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const out = await build({ stdin: { contents: `export { buildView, knownChainCheck } from './background/provider/view'; export { summarizeTypedData } from './core/provider/typed'; export { derToP1363 } from './core/webauthn'; export { chainByEvmId } from './core/chains/index';`, resolveDir: src, sourcefile: 'entry.ts', loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent' });
const M = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);

const DOMAIN = { name: 'App', version: '1', chainId: 1, verifyingContract: '0x' + 'cc'.repeat(20) };
const td = (types, primaryType, message) => ({ types: { EIP712Domain: [], ...types }, primaryType, domain: DOMAIN, message });

// ---------------------------------------------------------------- L-02
test('L-02: a short message is shown whole and gets no truncation warning', () => {
  const s = M.summarizeTypedData(td({ Note: [{ name: 'text', type: 'string' }] }, 'Note', { text: 'hello' }));
  assert.deepEqual(s.warnings, []); assert.equal(s.tree[0].value, 'hello');
});
test('L-02: every display limit now marks the view as truncated (long array, long string, deep nesting, node budget, Permit2 batch)', () => {
  const arr = M.summarizeTypedData(td({ Batch: [{ name: 'items', type: 'address[]' }] }, 'Batch', { items: Array.from({ length: 51 }, () => '0x' + '11'.repeat(20)) }));
  assert.ok(arr.warnings.includes('truncated'), 'item 51 of an array');
  const str = M.summarizeTypedData(td({ Note: [{ name: 'text', type: 'string' }] }, 'Note', { text: 'x'.repeat(601) }));
  assert.ok(str.warnings.includes('truncated'), 'string over 600 characters');
  const types = {}; for (let i = 0; i < 11; i++) types[`L${i}`] = [{ name: 'next', type: `L${i + 1}` }, { name: 'v', type: 'uint256' }]; types.L11 = [{ name: 'v', type: 'uint256' }];
  let msg = { v: 1 }; for (let i = 10; i >= 0; i--) msg = { next: msg, v: i };
  assert.ok(M.summarizeTypedData(td(types, 'L0', msg)).warnings.includes('truncated'), 'nesting deeper than 8');
  const wide = { Wide: Array.from({ length: 64 }, (_, i) => ({ name: `f${i}`, type: 'Inner' })), Inner: Array.from({ length: 10 }, (_, i) => ({ name: `g${i}`, type: 'uint256' })) };
  const wm = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`f${i}`, Object.fromEntries(Array.from({ length: 10 }, (_, j) => [`g${j}`, j]))]));
  assert.ok(M.summarizeTypedData(td(wide, 'Wide', wm)).warnings.includes('truncated'), 'more than 500 nodes');
  const details = Array.from({ length: 21 }, () => ({ token: '0x' + '22'.repeat(20), amount: '1', expiration: '0', nonce: '0' }));
  assert.ok(M.summarizeTypedData(td({ PermitBatch: [{ name: 'details', type: 'PermitDetails[]' }, { name: 'spender', type: 'address' }], PermitDetails: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }] }, 'PermitBatch', { details, spender: '0x' + '33'.repeat(20) })).warnings.includes('truncated'), 'Permit2 batch of 21');
});
test('L-02: a message naming a spender / operator / delegate is flagged whatever its type is called; known approvals keep their own warning', () => {
  const custom = M.summarizeTypedData(td({ Grant: [{ name: 'operator', type: 'address' }, { name: 'until', type: 'uint256' }] }, 'Grant', { operator: '0x' + '44'.repeat(20), until: 1 }));
  assert.ok(custom.warnings.includes('grantsAccess'));
  const nested = M.summarizeTypedData(td({ Wrap: [{ name: 'inner', type: 'In' }], In: [{ name: 'spender', type: 'address' }] }, 'Wrap', { inner: { spender: '0x' + '55'.repeat(20) } }));
  assert.ok(nested.warnings.includes('grantsAccess'), 'one level down');
  const permit = M.summarizeTypedData(td({ Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] }, 'Permit', { owner: '0x' + '66'.repeat(20), spender: '0x' + '77'.repeat(20), value: '5', nonce: '0', deadline: '0' }));
  assert.ok(permit.warnings.includes('permit') && !permit.warnings.includes('grantsAccess'));
  const plain = M.summarizeTypedData(td({ Login: [{ name: 'user', type: 'address' }, { name: 'nonce', type: 'uint256' }] }, 'Login', { user: '0x' + '88'.repeat(20), nonce: 1 }));
  assert.deepEqual(plain.warnings, []);
});

// ---------------------------------------------------------------- L-03
test('L-03: a site network for a chain Harbour knows is compared with the real chain; a symbol mismatch is called out', () => {
  const real = M.chainByEvmId(56); assert.ok(real, 'BNB Smart Chain is in the registry');
  assert.deepEqual(M.knownChainCheck(56, { name: 'Binance', symbol: real.symbol }), { knownChain: { name: real.name, symbol: real.symbol, testnet: !!real.testnet }, mismatch: false });
  assert.equal(M.knownChainCheck(56, { name: real.name, symbol: 'ETH' }).mismatch, true);
  assert.deepEqual(M.knownChainCheck(987654321, { symbol: 'X' }), { knownChain: null, mismatch: false });
});
const ME = '0x1111111111111111111111111111111111111111';
const custom = { chainId: 777777, name: 'Site Chain', symbol: 'SITE', decimals: 18, testnet: false, custom: true, explorer: null };
const deps = { perms: { get: async () => ({ chainId: 777777, accountName: 'A', evmAddress: ME, others: {} }) }, networks: { list: () => [custom], get: (id) => (id === 777777 ? custom : undefined) },
  signer: { accounts: async () => null }, kv: { get: async () => undefined, set: async () => {} }, fetch: async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => '' }),
  tokenMeta: async () => null, probeChainId: async () => 1, rpc: async (_c, m) => (m === 'eth_getCode' ? '0x' : m === 'eth_getBalance' ? '0xde0b6b3a7640000' : m === 'eth_estimateGas' ? '0x5208' : (() => { throw new Error('unavailable'); })()) };
test('L-03: the add-network approval names the real chain and flags a look-alike', async () => {
  const v = await M.buildView({ id: 'a1', kind: 'addChain', ns: 'evm', method: 'wallet_addEthereumChain', origin: 'https://dapp.example', isTopFrame: true, params: { chainId: 56, known: false, network: { name: 'BNB Smart Chain', rpcUrl: 'https://rpc.evil.example', symbol: 'ETH', explorerUrl: '' } } }, deps);
  assert.equal(v.knownChain.symbol, M.chainByEvmId(56).symbol); assert.deepEqual(v.warnings, ['knownChainMismatch']);
  const ok = await M.buildView({ id: 'a2', kind: 'addChain', ns: 'evm', method: 'wallet_addEthereumChain', origin: 'https://dapp.example', isTopFrame: true, params: { chainId: 987654321, known: false, network: { name: 'New L2', rpcUrl: 'https://rpc.new.example', symbol: 'NEW', explorerUrl: '' } } }, deps);
  assert.equal(ok.knownChain, null); assert.equal(ok.warnings, undefined);
});
test('L-03: a transaction on a custom network says its preview comes from that network\'s own RPC (forces the acknowledgement)', async () => {
  const v = await M.buildView({ id: 't1', kind: 'tx', ns: 'evm', method: 'eth_sendTransaction', origin: 'https://dapp.example', isTopFrame: true, params: { chainId: 777777, tx: { from: ME, to: '0x' + '22'.repeat(20), value: '0x1', data: '0x' } } }, deps);
  assert.ok(v.warnings.includes('customNetwork'));
});

// ---------------------------------------------------------------- L-01 helper
test('L-01: DER -> P1363 handles short and padded integers and rejects malformed input', () => {
  const der = Uint8Array.from([0x30, 0x08, 0x02, 0x02, 0x00, 0x80, 0x02, 0x02, 0x01, 0x02]);
  const raw = M.derToP1363(der); assert.equal(raw.length, 64); assert.equal(raw[31], 0x80); assert.equal(raw[62], 0x01); assert.equal(raw[63], 0x02);
  for (const bad of [[0x31, 0x00], [0x30, 0x05, 0x02, 0x01, 0x01], [0x30, 0x03, 0x02, 0x01, 0x01], Array.from({ length: 40 }, () => 0x30)]) assert.throws(() => M.derToP1363(Uint8Array.from(bad)), /Biometric verification failed/);
});
