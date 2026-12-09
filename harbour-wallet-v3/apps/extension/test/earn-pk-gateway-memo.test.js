// Fixes from the 2026-12-09 Railway log review: Earn for imported private-key wallets, and gateway paths the backend refuses
// (404 `unavailable`) are not asked again on every service-worker wake. Mocked fetch only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const load = async (contents) => {
  const out = await build({ stdin: { contents, resolveDir: src, sourcefile: 'entry.ts', loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
    banner: { js: `import { createRequire as __cr } from 'node:module'; const require = __cr(${JSON.stringify(import.meta.url)});` }, define: { 'import.meta.env': JSON.stringify({ VITE_HB_API_URL: 'https://api.test' }) } });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// earnKeys pulls in the wallet state module, which loads webextension-polyfill: give it a minimal extension runtime.
globalThis.chrome ??= { runtime: { id: 'test' } };

test('Earn: seed phrase and imported private key are available; hardware and watch-only are not', async () => {
  const K = await load(`export { earnAvailability, earnChainAllowed } from './background/handlers/earnKeys'; export { chainById } from './core/chains/index';`);
  const info = (walletType, addresses = {}) => ({ walletId: 'w', walletType, derivationIndex: 0, addresses });
  assert.equal(K.earnAvailability(info('mnemonic')).available, true);
  assert.equal(K.earnAvailability(info('privateKey')).available, true);
  assert.equal(K.earnAvailability(info('ledger')).reason, 'hardware');
  assert.equal(K.earnAvailability(info('watch')).reason, 'unsupported_wallet');
  assert.equal(K.earnAvailability(null).reason, 'no_wallet');
  // An imported EVM key gets the EVM staking networks only; a seed phrase gets all of them.
  const evmKey = info('privateKey', { ethereum: '0x' + '11'.repeat(20) });
  assert.equal(K.earnChainAllowed(evmKey, K.chainById('ethereum')), true);
  assert.equal(K.earnChainAllowed(evmKey, K.chainById('smartchain')), true);
  assert.equal(K.earnChainAllowed(evmKey, K.chainById('solana')), false);
  assert.equal(K.earnChainAllowed(evmKey, K.chainById('cosmos')), false);
  assert.equal(K.earnChainAllowed(info('mnemonic'), K.chainById('solana')), true);
});

test('gateway: a 404 `unavailable` path is not asked again; other 404s and other paths still are', async () => {
  const H = await load(`export * from './core/harbour/device'; export * from './core/harbour/client'; export * from './core/harbour/fetchHook';`);
  let mem; H.setDeviceStorage({ load: async () => mem, save: async (v) => { mem = v; }, forget: async () => { mem = undefined; } });
  H.resetUnservedForTests();
  const seen = [];
  const base = async (url) => {
    if (url.endsWith('/v1/devices/challenge')) return json({ challenge: 'c', difficulty: 4 });
    if (url.endsWith('/v1/devices')) return json({ device_id: '11111111-1111-1111-1111-111111111111' }, 201);
    seen.push(new URL(url).pathname);
    if (url.includes('/v1/gw/alchemy/1/rpc')) return json({ error: { code: 'unavailable', message: 'This service is not available.' } }, 404);
    if (url.includes('/v1/gw/nope')) return json({ error: { code: 'not_found', message: 'Not available.' } }, 404);
    return json({ ok: true });
  };
  H.setRawFetch(base);
  const f = H.makeHarbourFetch(base);
  const rpc = { method: 'POST', body: '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber"}' };
  assert.equal((await f('https://api.test/v1/gw/alchemy/1/rpc', rpc)).status, 404);
  const r2 = await f('https://api.test/v1/gw/alchemy/1/rpc', rpc);
  assert.equal(r2.status, 404); assert.equal((await r2.json()).error.code, 'unavailable');
  assert.equal(seen.filter((p) => p === '/v1/gw/alchemy/1/rpc').length, 1, 'the refused path is sent once');
  await f('https://api.test/v1/gw/nope'); await f('https://api.test/v1/gw/nope');
  assert.equal(seen.filter((p) => p === '/v1/gw/nope').length, 2, 'not_found is not remembered');
  assert.equal((await f('https://api.test/v1/gw/alchemy/8453/rpc', rpc)).status, 200);
  H.resetUnservedForTests();
});
