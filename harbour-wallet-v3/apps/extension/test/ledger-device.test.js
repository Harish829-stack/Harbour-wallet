// Provider audit LED-01: the Ledger module on Ledger's Device Management Kit (popup/ledger/device.ts), without hardware.
// A fake DMK answers device actions with what a device would return; everything else (signers, PSBT, formats) is the real code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1';
import { privateKeyToAccount } from 'viem/accounts';
import { serializeTransaction, recoverTransactionAddress, keccak256 } from 'viem';
import { Transaction, payments, networks } from 'bitcoinjs-lib';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = await build({ entryPoints: [join(root, 'src/popup/ledger/device.ts')], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', define: { 'import.meta.env': '{}' }, banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } });
const file = join(root, 'node_modules/.cache/harbour-ledger-test/device.mjs'); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, out.outputFiles[0].text);
const L = await import(pathToFileURL(file).href);

/** A DMK whose device actions complete with the given outputs, in order. */
const noLog = { info() {}, debug() {}, warn() {}, error() {}, log() {} };
const fakeDmk = (outputs) => { const calls = []; return { calls, getLoggerFactory: () => () => noLog, getDeviceSessionState: () => ({ subscribe: () => ({ unsubscribe() {} }) }), executeDeviceAction: ({ deviceAction }) => { calls.push(deviceAction?.constructor?.name); const o = outputs.shift(); const err = o instanceof Error;
  return { cancel() {}, observable: { subscribe: (sub) => { queueMicrotask(() => sub.next(err ? { status: 'error', error: o } : { status: 'completed', output: o })); return { unsubscribe() {} }; } } }; } }; };

test('LED-01: BIP-84 paths split into account / change / index; anything else is refused', () => {
  assert.deepEqual(L.splitBtcPath("84'/0'/0'/0/0"), { account: "84'/0'/0'", change: 0, index: 0 });
  assert.deepEqual(L.splitBtcPath("m/84'/0'/2'/1/7"), { account: "84'/0'/2'", change: 1, index: 7 });
  for (const bad of ["44'/0'/0'/0/0", "84'/0'/0'", "84'/0'/0'/2/0", "84'/0/0'/0/0"]) assert.throws(() => L.splitBtcPath(bad));
});

test('LED-01: the public key is read from an extended key with its checksum verified (BIP-32 test vector 1, chain m)', () => {
  const xpub = 'xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8';
  assert.equal(Buffer.from(L.xpubPublicKey(xpub)).toString('hex'), '0339a36013301597daef41fbe593a02cc513d0b55527ec2df1050e2e8ff49c85c2');
  assert.throws(() => L.xpubPublicKey(xpub.slice(0, -1) + (xpub.endsWith('8') ? '9' : '8')), /extended public key/);
});

test('LED-01: Ethereum signing returns {r,s,v} the background accepts, and the signature recovers to the account', async () => {
  const acct = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');   // Hardhat test key #1
  const tx = { type: 'eip1559', chainId: 11155111, nonce: 3, to: '0x000000000000000000000000000000000000dEaD', value: 10n ** 15n, gas: 21000n, maxFeePerGas: 3n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n };
  const unsigned = serializeTransaction(tx);
  const sig = await acct.sign({ hash: keccak256(unsigned) });
  const r = '0x' + sig.slice(2, 66), s = '0x' + sig.slice(66, 130), v = parseInt(sig.slice(130), 16);
  const dmk = fakeDmk([{ r, s, v }]);
  const got = await L.ethSign({ dmk, sessionId: 's1' }, "44'/60'/0'/0/0", unsigned);
  assert.match(got.r, /^[0-9a-f]{64}$/); assert.match(got.s, /^[0-9a-f]{64}$/); assert.match(got.v, /^[0-9a-f]+$/);
  // what chainSend.ledgerSendSubmit does with it
  const vv = BigInt('0x' + got.v); const raw = serializeTransaction(tx, { r: '0x' + got.r, s: '0x' + got.s, yParity: Number((vv >= 27n ? vv - 27n : vv) % 2n) });
  assert.equal((await recoverTransactionAddress({ serializedTransaction: raw })).toLowerCase(), acct.address.toLowerCase());
  assert.ok(dmk.calls.length === 1);
});

test('LED-01: addresses from the device (EVM, Solana, Bitcoin) and a malformed Solana answer refused', async () => {
  assert.equal(await L.ethAddress({ dmk: fakeDmk([{ publicKey: '04', address: '0x000000000000000000000000000000000000dEaD' }]), sessionId: 's' }, "44'/60'/0'/0/0"), '0x000000000000000000000000000000000000dEaD');
  assert.equal(await L.solAddress({ dmk: fakeDmk(['7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs']), sessionId: 's' }, "44'/501'/0'"), '7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs');
  await assert.rejects(L.solAddress({ dmk: fakeDmk(['not-base58!']), sessionId: 's' }, "44'/501'/0'"));
  assert.equal(await L.btcAddress({ dmk: fakeDmk([{ address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' }]), sessionId: 's' }, "84'/0'/0'/0/0"), 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq');
});

test('LED-01: the Bitcoin PSBT carries prev tx, spent output and key origin; signs, finalises and pays exactly the prepared outputs', () => {
  const priv = secp256k1.utils.randomPrivateKey(); const pubkey = Buffer.from(secp256k1.getPublicKey(priv, true));
  const ours = payments.p2wpkh({ pubkey, network: networks.bitcoin }).output;
  const prev = new Transaction(); prev.version = 2; prev.addInput(Buffer.alloc(32, 7), 0); prev.addOutput(ours, 100_000);
  const to = payments.p2wpkh({ hash: Buffer.alloc(20, 9), network: networks.bitcoin }).output.toString('hex');
  const outputs = [{ value: '30000', script: to }, { value: '68590', script: ours.toString('hex') }];
  const fingerprint = Uint8Array.from([0xde, 0xad, 0xbe, 0xef]);
  const psbt = L.buildBtcPsbt([{ prevHex: prev.toHex(), vout: 0 }], outputs, { fingerprint, pubkey, path: "84'/0'/0'/0/0" });
  const inp = psbt.data.inputs[0];
  assert.ok(inp.nonWitnessUtxo && inp.witnessUtxo, 'both utxo forms present'); assert.equal(inp.witnessUtxo.value, 100_000);
  assert.equal(inp.bip32Derivation[0].path, "m/84'/0'/0'/0/0"); assert.equal(Buffer.from(inp.bip32Derivation[0].masterFingerprint).toString('hex'), 'deadbeef');
  // sign as the device would, finalise, extract: a valid spend that pays exactly the prepared outputs
  psbt.signInput(0, { publicKey: pubkey, sign: (h) => Buffer.from(secp256k1.sign(h, priv, { lowS: true }).toCompactRawBytes()) });
  psbt.finalizeAllInputs(); const tx = psbt.extractTransaction();
  assert.deepEqual(tx.outs.map((o) => [String(o.value), o.script.toString('hex')]), outputs.map((o) => [o.value, o.script]));
  assert.equal(tx.ins[0].hash.reverse().toString('hex'), prev.getId());
  // an input paid to someone else is not this Ledger's: refused before anything reaches the device
  const other = new Transaction(); other.addInput(Buffer.alloc(32, 1), 0); other.addOutput(Buffer.from(to, 'hex'), 50_000);
  assert.throws(() => L.buildBtcPsbt([{ prevHex: other.toHex(), vout: 0 }], outputs, { fingerprint, pubkey, path: "84'/0'/0'/0/0" }), /does not belong/);
});

test('LED-01: DMK errors become the same friendly messages; a device action that never answers times out', async () => {
  assert.match(L.ledgerError({ _tag: 'RefusedByUserDAError' }), /rejected/);
  assert.match(L.ledgerError({ _tag: 'UnknownDeviceExchangeError', errorCode: '6985' }), /rejected/);
  assert.match(L.ledgerError({ _tag: 'DeviceLockedError' }), /Unlock/);
  assert.match(L.ledgerError({ _tag: 'UnsupportedApplicationDAError' }), /right app/);
  assert.match(L.ledgerError({ errorCode: '6a80' }), /blind signing/);
  assert.match(L.ledgerError({ _tag: 'NoAccessibleDeviceError' }), /No Ledger selected/);
  assert.match(L.ledgerError({ name: 'LedgerNotPaired' }), /Plug in/);
  await assert.rejects(L.ethAddress({ dmk: fakeDmk([Object.assign(new Error('x'), { _tag: 'RefusedByUserDAError' })]), sessionId: 's' }, "44'/60'/0'/0/0"), (e) => e._tag === 'RefusedByUserDAError');
  let cancelled = false;
  await assert.rejects(L.runAction({ observable: { subscribe: () => ({ unsubscribe() {} }) }, cancel: () => { cancelled = true; } }, 50), (e) => e.name === 'LedgerTimeout');
  assert.equal(cancelled, true);
});

test('LED-01: btcSign wires fingerprint -> extended key -> PSBT -> device signature and returns bare signed hex', async () => {
  const { sha256 } = await import('@noble/hashes/sha256');
  const { Psbt } = await import('bitcoinjs-lib');
  const priv = secp256k1.utils.randomPrivateKey(); const pubkey = Buffer.from(secp256k1.getPublicKey(priv, true));
  // xpub for that key (version xpub, depth 5, any parent/child/chaincode), base58check
  const body = Buffer.concat([Buffer.from('0488b21e', 'hex'), Buffer.from([5]), Buffer.alloc(4, 1), Buffer.alloc(4), Buffer.alloc(32, 2), pubkey]);
  const full = Buffer.concat([body, Buffer.from(sha256(sha256(body))).subarray(0, 4)]);
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'; let n = BigInt('0x' + full.toString('hex')); let xpub = ''; while (n > 0n) { xpub = A[Number(n % 58n)] + xpub; n /= 58n; }
  const ours = payments.p2wpkh({ pubkey, network: networks.bitcoin }).output;
  const prev = new Transaction(); prev.addInput(Buffer.alloc(32, 3), 0); prev.addOutput(ours, 80_000);
  const outputs = [{ value: '50000', script: payments.p2wpkh({ hash: Buffer.alloc(20, 4) }).output.toString('hex') }, { value: '28000', script: ours.toString('hex') }];
  let seenPsbt = null;
  const signedHex = 'ab'.repeat(120);
  const dmk = fakeDmk([{ masterFingerprint: Uint8Array.from([1, 2, 3, 4]) }, { extendedPublicKey: xpub }, '0x' + signedHex]);
  const exec = dmk.executeDeviceAction; dmk.executeDeviceAction = (a) => { const psbt = a?.deviceAction?.input?.psbt; if (psbt) seenPsbt = psbt; return exec(a); };
  const got = await L.btcSign({ dmk, sessionId: 's' }, "84'/0'/0'/0/0", [{ prevHex: prev.toHex(), vout: 0 }], outputs);
  assert.equal(got, signedHex, '0x stripped: the background expects bare hex');
  assert.ok(seenPsbt, 'a PSBT was handed to the device');
  const p = Psbt.fromBase64(String(seenPsbt));
  assert.equal(Buffer.from(p.data.inputs[0].bip32Derivation[0].pubkey).toString('hex'), pubkey.toString('hex'));
  assert.equal(p.txOutputs.length, 2); assert.equal(p.txOutputs[0].value, 50000);
});
