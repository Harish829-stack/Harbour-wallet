// Ledger over WebHID through Ledger's Device Management Kit (DMK). Extension pages only: WebHID is not available in the service worker.
// Loaded lazily by the screens that need it. The device shows and confirms every transaction; Harbour only passes it the unsigned
// transaction and reads back the signature. The background re-checks every result (EVM: recovered signer = account; BTC: outputs
// = the prepared outputs), so a wrong answer here fails closed.
//
// Provider audit LED-01 (2026-12-18): LedgerJS (hw-transport-webhid / hw-app-*) is deprecated; Ledger requires DMK, and LedgerJS
// stops working with the Ethereum app's EIP-712 signing from September 2026
// (developers.ledger.com/docs/device-interaction/dmk-ts/integration/migrations/ledgerjs-to-dmk).
import './bufferShim'; // Buffer global for bitcoinjs-lib (must evaluate first)
import { DeviceManagementKitBuilder, DeviceActionStatus, type DeviceManagementKit, type DeviceSessionId, type DiscoveredDevice } from '@ledgerhq/device-management-kit';
import { webHidTransportFactory, webHidIdentifier } from '@ledgerhq/device-transport-kit-web-hid';
import { SignerEthBuilder } from '@ledgerhq/device-signer-kit-ethereum';
import { SignerSolanaBuilder } from '@ledgerhq/device-signer-kit-solana';
import { SignerBtcBuilder, DefaultWallet, DefaultDescriptorTemplate } from '@ledgerhq/device-signer-kit-bitcoin';
import { Psbt, Transaction, networks, payments } from 'bitcoinjs-lib';
import { sha256 } from '@noble/hashes/sha256';

/** An open device session. */
export interface Transport { dmk: DeviceManagementKit; sessionId: DeviceSessionId }

/**
 * Optional Ledger partner token (Ledger's clear-signing partner program). Without it Ethereum signing still works, with basic
 * clear signing only and no Ledger Transaction Checks.
 */
const ORIGIN_TOKEN: string | undefined = ((import.meta as any).env?.VITE_HB_LEDGER_ORIGIN_TOKEN as string | undefined) || undefined;

let kit: DeviceManagementKit | null = null;
const dmk = (): DeviceManagementKit => (kit ??= new DeviceManagementKitBuilder().addTransport(webHidTransportFactory).build());

export const supported = () => typeof navigator !== 'undefined' && !!(navigator as any).hid;

/** First value of an observable-like source, or a timeout. */
function first<T>(src: { subscribe: (o: { next: (v: T) => void; error: (e: unknown) => void }) => { unsubscribe: () => void } }, ms: number, accept: (v: T) => boolean = () => true): Promise<T | null> {
  return new Promise((resolve, reject) => {
    let done = false; let sub: { unsubscribe: () => void } | null = null;
    const end = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); queueMicrotask(() => sub?.unsubscribe()); fn(); };
    const timer = setTimeout(() => end(() => resolve(null)), ms);
    sub = src.subscribe({ next: (v) => { if (accept(v)) end(() => resolve(v)); }, error: (e) => end(() => reject(e)) });
    if (done) sub.unsubscribe();
  });
}

/**
 * Reuse a device the user already granted; otherwise show Chrome's device chooser (needs a click).
 * `chooser: false` (the toolbar popup): the chooser is never opened there, because the popup closes when the OS/Chrome picker takes focus
 * and the WebHID request dies with it. Pairing happens once in a full tab (Add wallet > Connect your Ledger), as MetaMask and Rabby do.
 */
export async function open(request = false, opts: { chooser?: boolean } = {}): Promise<Transport> {
  if (!supported()) throw new Error('This browser does not support WebHID. Use Chrome or Edge on desktop.');
  const k = dmk();
  if (!request) {
    const granted = await first<DiscoveredDevice[]>(k.listenToAvailableDevices({ transport: webHidIdentifier }), 1500, (list) => list.length > 0).catch(() => null);
    if (granted?.length) return { dmk: k, sessionId: await k.connect({ device: granted[0] }) };
  }
  if (opts.chooser === false) throw Object.assign(new Error('Ledger not paired'), { name: 'LedgerNotPaired' });
  // startDiscovering opens Chrome's WebHID chooser; the first device the user picks is used
  const picked = await first<DiscoveredDevice>(k.startDiscovering({ transport: webHidIdentifier }), 120_000);
  await k.stopDiscovering().catch(() => {});
  if (!picked) throw Object.assign(new Error('No device selected'), { name: 'NotFoundError' });
  return { dmk: k, sessionId: await k.connect({ device: picked }) };
}

/** Runs a DMK device action to completion: its output, or its error thrown. */
export function runAction<O>(a: { observable: { subscribe: (o: any) => { unsubscribe: () => void } }; cancel?: () => void }, ms = 300_000): Promise<O> {
  return new Promise((resolve, reject) => {
    let sub: { unsubscribe: () => void } | null = null; let done = false;
    const end = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); queueMicrotask(() => sub?.unsubscribe()); fn(); };
    const timer = setTimeout(() => end(() => { a.cancel?.(); reject(Object.assign(new Error('The Ledger did not answer in time.'), { name: 'LedgerTimeout' })); }), ms);
    sub = a.observable.subscribe({
      next: (s: any) => {
        if (s?.status === DeviceActionStatus.Completed) end(() => resolve(s.output as O));
        else if (s?.status === DeviceActionStatus.Error) end(() => reject(s.error ?? new Error('Ledger error')));
        else if (s?.status === DeviceActionStatus.Stopped) end(() => reject(Object.assign(new Error('Request cancelled'), { name: 'LedgerStopped' })));
      },
      error: (e: unknown) => end(() => reject(e)),
    });
    if (done) sub.unsubscribe();
  });
}

/** Friendly text for the usual device states (locked, wrong app, user rejected). Works for DMK errors (`_tag`, `errorCode`) and plain errors. */
export function ledgerError(e: any): string {
  const tag = String(e?._tag ?? e?.name ?? ''); const msg = String(e?.message ?? e?.originalError?.message ?? '');
  const code = String(e?.errorCode ?? e?.statusCode ?? e?.status ?? '').toLowerCase().replace(/^0x/, '');
  if (tag === 'RefusedByUserDAError' || code === '6985' || /denied|rejected|refused/i.test(msg)) return 'You rejected the request on your Ledger.';
  if (tag === 'DeviceLockedError' || code === '5515' || /locked/i.test(msg)) return 'Unlock your Ledger with its PIN and try again.';
  if (code === '6a80' || /blind signing/i.test(msg)) return 'Enable blind signing in the Ethereum app settings on your Ledger for this transaction.';
  if (tag === 'UnsupportedApplicationDAError' || /^(6e00|6d00|6511)$/.test(code) || /CLA_NOT_SUPPORTED|INS_NOT_SUPPORTED|app/i.test(msg)) return 'Open the right app on your Ledger (Ethereum, Bitcoin or Solana) and try again.';
  if (e?.name === 'LedgerNotPaired') return 'Plug in and unlock your Ledger. If it still is not found, connect it once from Add wallet › Connect your Ledger (it opens in a tab), then try again.';
  if (e?.name === 'NotFoundError' || tag === 'NoAccessibleDeviceError' || /No device selected/i.test(msg)) return 'No Ledger selected.';
  if (e?.name === 'LedgerTimeout') return 'The Ledger did not answer in time. Check it is unlocked and try again.';
  return (msg || 'Ledger error').slice(0, 200);
}

const eth = (t: Transport) => new SignerEthBuilder({ dmk: t.dmk, sessionId: t.sessionId, ...(ORIGIN_TOKEN ? { originToken: ORIGIN_TOKEN } : {}) }).build();
const sol = (t: Transport) => new SignerSolanaBuilder({ dmk: t.dmk, sessionId: t.sessionId, ...(ORIGIN_TOKEN ? { originToken: ORIGIN_TOKEN } : {}) }).build();
const btc = (t: Transport) => new SignerBtcBuilder({ dmk: t.dmk, sessionId: t.sessionId }).build();

/** BIP-84 path "84'/0'/0'/c/i" -> account path, change and index (the DMK Bitcoin signer works on wallet policies). */
export function splitBtcPath(path: string): { account: string; change: number; index: number } {
  const p = path.replace(/^m\//, '').split('/');
  if (p.length !== 5 || !/^84'$/.test(p[0]) || !/^\d+'$/.test(p[1]) || !/^\d+'$/.test(p[2]) || !/^[01]$/.test(p[3]) || !/^\d+$/.test(p[4])) throw new Error('Unsupported Bitcoin path');
  return { account: p.slice(0, 3).join('/'), change: Number(p[3]), index: Number(p[4]) };
}
const nativeSegwit = (account: string) => new DefaultWallet(account, DefaultDescriptorTemplate.NATIVE_SEGWIT);

export async function ethAddress(t: Transport, path: string): Promise<string> {
  return (await runAction<{ address: string }>(eth(t).getAddress(path, { checkOnDevice: false }))).address;
}
export async function btcAddress(t: Transport, path: string): Promise<string> {
  const { account, change, index } = splitBtcPath(path);
  return (await runAction<{ address: string }>(btc(t).getWalletAddress(nativeSegwit(account), index, { checkOnDevice: false, change: change === 1 }))).address;
}
export async function solAddress(t: Transport, path: string): Promise<string> {
  const a = await runAction<string>(sol(t).getAddress(path, { checkOnDevice: false }));
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) throw new Error('The Ledger returned an invalid Solana address');
  return a;
}

/** Signs a serialized unsigned EVM tx (0x...). The DMK resolves clear-signing metadata itself and falls back to blind signing. */
export async function ethSign(t: Transport, path: string, unsignedTx: string): Promise<{ r: string; s: string; v: string }> {
  const hex = unsignedTx.replace(/^0x/, ''); if (!/^([0-9a-fA-F]{2})+$/.test(hex)) throw new Error('Invalid transaction');
  const sig = await runAction<{ r: string; s: string; v: number }>(eth(t).signTransaction(path, Uint8Array.from(Buffer.from(hex, 'hex'))));
  // same shape the background expects (it recovers the signer and compares it to the account before broadcasting)
  return { r: sig.r.replace(/^0x/, ''), s: sig.s.replace(/^0x/, ''), v: sig.v.toString(16) };
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(s: string): Uint8Array {
  let n = 0n; for (const c of s) { const i = B58.indexOf(c); if (i < 0) throw new Error('bad base58'); n = n * 58n + BigInt(i); }
  const out: number[] = []; while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; }
  for (const c of s) { if (c !== '1') break; out.unshift(0); }
  return Uint8Array.from(out);
}
/** Compressed public key from a BIP-32 extended key (checksum verified). */
export function xpubPublicKey(xpub: string): Uint8Array {
  const b = b58decode(xpub); if (b.length !== 82) throw new Error('Invalid extended public key');
  const body = b.slice(0, 78); const sum = sha256(sha256(body)).slice(0, 4);
  if (!sum.every((x, i) => x === b[78 + i])) throw new Error('Invalid extended public key');
  const key = body.slice(45, 78); if (key[0] !== 2 && key[0] !== 3) throw new Error('Invalid extended public key');
  return key;
}

/**
 * PSBT (BIP-174) for a native-segwit spend from one address: every input carries the full previous transaction, the spent output and
 * the key's BIP-32 origin, so the device can verify amounts and recognise the inputs as its own. Pure, for tests.
 */
export function buildBtcPsbt(inputs: Array<{ prevHex: string; vout: number }>, outputs: Array<{ value: string; script: string }>, origin: { fingerprint: Uint8Array; pubkey: Uint8Array; path: string }): Psbt {
  const ours = payments.p2wpkh({ pubkey: Buffer.from(origin.pubkey), network: networks.bitcoin }).output!;
  const psbt = new Psbt({ network: networks.bitcoin });
  for (const i of inputs) {
    const prev = Transaction.fromHex(i.prevHex); const spent = prev.outs[i.vout]; if (!spent) throw new Error('Unknown input');
    // the input must be paid to the device's own key: otherwise the prepared transaction does not belong to this Ledger
    if (!Buffer.from(spent.script).equals(ours)) throw new Error('An input does not belong to this Ledger account');
    psbt.addInput({ hash: prev.getId(), index: i.vout, sequence: 0xffffffff, nonWitnessUtxo: Buffer.from(i.prevHex, 'hex'), witnessUtxo: { script: Buffer.from(spent.script), value: spent.value },
      bip32Derivation: [{ masterFingerprint: Buffer.from(origin.fingerprint), pubkey: Buffer.from(origin.pubkey), path: `m/${origin.path.replace(/^m\//, '')}` }] });
  }
  for (const o of outputs) psbt.addOutput({ script: Buffer.from(o.script, 'hex'), value: Number(BigInt(o.value)) });
  return psbt;
}

/** Signs a native-segwit spend: inputs are previous transactions + output index; outputs are exactly the prepared ones. Returns the signed tx hex. */
export async function btcSign(t: Transport, path: string, inputs: Array<{ prevHex: string; vout: number }>, outputs: Array<{ value: string; script: string }>): Promise<string> {
  const { account } = splitBtcPath(path); const s = btc(t);
  const fp = await runAction<{ masterFingerprint: Uint8Array }>(s.getMasterFingerprint());
  const xpub = await runAction<{ extendedPublicKey: string }>(s.getExtendedPublicKey(path.replace(/^m\//, ''), { checkOnDevice: false }));
  const psbt = buildBtcPsbt(inputs, outputs, { fingerprint: fp.masterFingerprint, pubkey: xpubPublicKey(xpub.extendedPublicKey), path });
  const signed = await runAction<string>(s.signTransaction(nativeSegwit(account), psbt.toBase64()));
  return String(signed).replace(/^0x/, '');
}
export async function close(t: Transport | null | undefined) { try { if (t) await t.dmk.disconnect({ sessionId: t.sessionId }); } catch { /* already closed */ } }
