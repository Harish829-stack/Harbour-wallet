// The generated Harbour chain list (src/core/harbour/chainList.gen.ts, from backend/config/chains.yaml) must agree with the extension's chain registry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const load = async (rel) => {
  const out = await build({ entryPoints: [fileURLToPath(new URL(rel, import.meta.url))], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', define: { 'import.meta.env': '{}' } });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
};
const { HARBOUR_CHAINS, INDEXED_CHAINS, isIndexedChain, isHarbourChain, isClientChain, CLIENT_CHAIN_IDS, harbourRpcUrl, harbourRpcUrlFor, evmIdOfBackend, familyOfBackend } = await load('../src/core/harbour/config.ts');
const { chainById, DEFAULT_HOME_CHAINS, ENABLED_CHAINS, ALL_CHAINS } = await load('../src/core/chains/index.ts');

test('every Harbour chain is a registry chain of the same family; EVM ones carry the same EVM chain id', () => {
  const evm = HARBOUR_CHAINS.filter((c) => c.family === 'evm');
  for (const c of HARBOUR_CHAINS) {
    const r = chainById(c.id);
    assert.ok(r, `${c.id} missing from the registry`); assert.equal(c.backend, c.id);
    assert.equal(r.kind, c.family, c.id);
    if (c.family === 'evm') assert.equal(r.evmChainId, c.evmChainId, c.id);
    else { assert.equal(c.evmChainId, 0, c.id); assert.equal(c.indexed, false, `${c.id}: non-EVM networks are RPC-proxy only`); }
  }
  assert.equal(new Set(evm.map((c) => c.evmChainId)).size, evm.length, 'duplicate EVM chain id');
});
test('Solana mainnet and devnet are Harbour networks served by the RPC proxy', () => {
  for (const id of ['solana', 'solana-devnet']) {
    assert.ok(isHarbourChain(id) && !isClientChain(id), id); assert.equal(familyOfBackend(id), 'solana'); assert.equal(evmIdOfBackend(id), undefined);
    assert.match(harbourRpcUrlFor(id), new RegExp(`/v1/rpc/${id}$`));
  }
  assert.equal(chainById('solana-devnet').testnet, true); assert.equal(chainById('solana-devnet').ct, 'solana');
});
test('all 54 EVM mainnets in the registry are served, plus the testnets', () => {
  const evmMainnets = ALL_CHAINS.filter((c) => c.kind === 'evm');
  for (const c of evmMainnets) assert.ok(isHarbourChain(c.id), `${c.id} not served`);
  assert.ok(isHarbourChain('sepolia') && isHarbourChain('base-sepolia'));
  assert.ok(ENABLED_CHAINS.length >= evmMainnets.length);
});
test('indexed chains get history/NFTs from the backend; the rest are RPC-only; every chain has an RPC proxy URL', () => {
  assert.ok(INDEXED_CHAINS.length >= 10 && isIndexedChain('ethereum') && isIndexedChain('polygon') && !isIndexedChain('classic'));
  for (const c of HARBOUR_CHAINS) assert.match(c.family === 'evm' ? harbourRpcUrl(c.evmChainId) : harbourRpcUrlFor(c.id), new RegExp(`/v1/rpc/${c.backend}$`));
});
test('the default home is a small set of popular, served mainnets', () => {
  assert.ok(DEFAULT_HOME_CHAINS.length >= 5 && DEFAULT_HOME_CHAINS.length <= 10);
  for (const id of DEFAULT_HOME_CHAINS) assert.ok((isHarbourChain(id) || isClientChain(id)) && !chainById(id).testnet, id);
});
test('every non-EVM registry chain is offered (reached directly unless the backend serves it, as Solana)', () => {
  const nonEvm = ALL_CHAINS.filter((c) => c.kind !== 'evm');
  const viaBackend = nonEvm.filter((c) => isHarbourChain(c.id));
  assert.deepEqual(viaBackend.map((c) => c.id), ['solana']);
  assert.equal(CLIENT_CHAIN_IDS.length, nonEvm.length - viaBackend.length);
  for (const c of nonEvm) assert.ok(isClientChain(c.id) !== isHarbourChain(c.id), c.id);
  assert.ok(ENABLED_CHAINS.length >= ALL_CHAINS.length);
});
