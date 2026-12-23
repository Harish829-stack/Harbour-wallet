// Builds the JSON "view" of a pending request for the approval window: everything the user needs to decide, computed in the background
// (RPC reads, calldata decoding, simulation, fee estimates, risk checks). The UI only renders it; amounts are strings (JSON-safe).
import { formatUnits } from 'viem';
import { DEFAULT_EVM_CHAIN } from '../../core/harbour/policy';
import type { PendingRequest, PermissionStore, KV } from '../../core/provider/store';
import { decodeCalldata, flattenCalls, decodeString, encodeBalanceCall, isUnlimited, SEL, type DecodedCall } from '../../core/provider/decode';
import { summarizeTypedData } from '../../core/provider/typed';
import { parseSiwe, siweIssues } from '../../core/provider/siwe';
import { hasHiddenChars, visibleDeep } from '../../core/provider/displayText';
import { parseSiws, siwsIssues } from '../../core/provider/siws';
import { describeSolTx, parseSolTx, resolveLookupTables } from '../../core/provider/solanaTx';
import { simulateSolTx, solAccountData } from '../../core/provider/solSim';
import { MULTI_CHAINS } from '../../core/provider/multi';
import { b64ToBytes } from '../../core/provider/base58';
import { baseOrigin, displayHost, hostnameOf, isInsecureOrigin, isPunycodeHost, isWcKey } from '../../core/provider/origin';
import { negotiate, summarizeProposal } from '../../core/walletconnect';
import { siteRisk, addressRisk } from '../../core/provider/phishing';
import { readSimulation, simulateParams, NATIVE_PSEUDO } from '../../core/provider/simulate';
import { checkAddress } from '../../kit/clients/securityClient';
import { bytesToHex, hexToBytes, tryUtf8, type TxRequest } from '../../core/provider/methods';
import { feePresets, maxFeeOf, type FeePresets } from './fees';
import type { EvmNetwork } from './networks';
import type { RpcCall } from './rpc';
import type { Signer } from './service';
import { codeKind } from '../../core/evmCode';
import { chainByEvmId } from '../../core/chains/index';

/** L-03: a site-supplied network whose chain ID belongs to a chain Harbour knows (but does not ship) is compared with that chain's real
 *  name and symbol, so a look-alike network for a real-value chain is called out before it is added. */
export function knownChainCheck(chainId: number, network: { name?: string; symbol?: string }): { knownChain: { name: string; symbol: string; testnet: boolean } | null; mismatch: boolean } {
  const k = chainByEvmId(chainId); if (!k) return { knownChain: null, mismatch: false };
  const mismatch = String(network.symbol ?? '').trim().toUpperCase() !== String(k.symbol ?? '').trim().toUpperCase();
  return { knownChain: { name: k.name, symbol: k.symbol, testnet: !!k.testnet }, mismatch };
}

export interface ViewDeps { perms: PermissionStore; rpc: RpcCall; networks: { list(): EvmNetwork[]; get(id: number): EvmNetwork | undefined }; signer: Signer; kv: KV; fetch?: typeof fetch; tokenMeta(chainId: number, addr: string): Promise<{ symbol: string; name: string; decimals: number } | null>; probeChainId(url: string): Promise<number>; solRpc?: (method: string, params: unknown[], network?: 'solana' | 'solana-devnet') => Promise<any>;
  /** Fallback asset-change preview from the Harbour backend (null when unsupported for the chain). */
  simulate?: (chainId: number, tx: { from: string; to?: string; value: string; data?: string; gas?: string }) => Promise<import('../../core/harbour/client').SimResponse | null> }
const netView = (n: EvmNetwork) => ({ chainId: n.chainId, id: n.id, name: n.name, symbol: n.symbol, testnet: n.testnet, custom: n.custom, explorer: n.explorer ?? null });
const callView = (c: DecodedCall): any => JSON.parse(JSON.stringify(c, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
const MAX_UINT = (1n << 256n) - 1n;

/** The approval screen's view of a pending request. Every string in it is passed through `visibleDeep`, so invisible or text-reordering
 *  characters a site put in a message, typed-data value, title, token or network name are drawn as visible escapes (display only:
 *  signing uses the stored request, never this view). */
export async function buildView(p: PendingRequest, d: ViewDeps): Promise<any> { return visibleDeep(await buildRawView(p, d)); }
async function buildRawView(p: PendingRequest, d: ViewDeps): Promise<any> {
  const host = displayHost(p.origin);
  let risk: { level: string } = await siteRisk(p.origin, d.kv, d.fetch ?? fetch).catch(() => ({ level: 'unavailable' as const }));
  let riskOrigin = p.origin;
  // PT-10: an embedded frame is judged by its top page too (a flagged page must not borrow a clean dApp iframe).
  if (risk.level !== 'high' && !p.isTopFrame && p.topOrigin && p.topOrigin !== p.origin) {
    const top = await siteRisk(p.topOrigin, d.kv, d.fetch ?? fetch).catch(() => ({ level: 'unavailable' as const }));
    if (top.level === 'high') { risk = top; riskOrigin = p.topOrigin; }
  }
  const base: any = {
    // PT-06: a WalletConnect permission key is shown as the address the peer declared, labelled as WalletConnect.
    id: p.id, kind: p.kind, ns: p.ns, method: p.method, origin: baseOrigin(p.origin), via: isWcKey(p.origin) ? 'walletconnect' : 'injected', host, title: p.title || host, icon: p.icon ?? null, topOrigin: p.topOrigin, embedded: !p.isTopFrame, createdAt: p.createdAt,
    site: { risk: risk.level, riskOrigin, insecure: isInsecureOrigin(p.origin), lookalike: isPunycodeHost(hostnameOf(p.origin)) },
  };
  const conn = await d.perms.get(p.origin); const chainId = (p.binding?.scoped ? p.binding.chainId : conn?.chainId) ?? DEFAULT_EVM_CHAIN; const net = d.networks.get(chainId);
  base.chain = net ? netView(net) : { chainId, name: `Chain ${chainId}`, symbol: '', testnet: false, custom: false, explorer: null };
  // The site moved the wallet to this request's network just before asking (HW-2026-005): say so on the approval screen.
  const sf = p.params?.switchedFrom; if (typeof sf === 'number') { const from = d.networks.get(sf); base.switchedFrom = from ? netView(from) : { chainId: sf, name: `Chain ${sf}` }; }
  base.account = conn ? { name: conn.accountName, evm: conn.evmAddress ?? null, solana: conn.solanaAddress ?? null, multi: Object.fromEntries(Object.entries(conn.others ?? {}).map(([k, v]) => [k, v.address])), walletName: conn.walletName } : null;
  if (p.ns === 'multi') { const cid = p.params?.chain as string; base.chain = { id: cid, chainId: cid, name: MULTI_CHAINS[cid]?.name ?? cid, symbol: '', testnet: false, custom: false, explorer: null }; }
  switch (p.kind) {
    case 'connect': case 'permissions': case 'solConnect': case 'multiConnect': {
      const w = await d.signer.accounts();
      return { ...base, multiChain: p.kind === 'multiConnect' ? p.params.chain : undefined, walletName: w?.walletName ?? '', accounts: (w?.accounts ?? []).map((a) => ({ index: a.index, name: a.name, evm: a.evm ?? null, solana: a.solana ?? null, multi: a.multi ?? {} })), activeAccount: w?.activeAccount ?? 0,
        lockedIndex: conn && w && conn.walletId === w.walletId ? conn.accountIndex : null, networks: d.networks.list().map(netView), selectedChainId: chainId, requested: p.ns };
    }
    case 'wcSession': {
      const w = await d.signer.accounts(); const active = w?.accounts[conn && w && conn.walletId === w.walletId ? conn.accountIndex : w.activeAccount ?? 0] ?? w?.accounts[0];
      const nets = d.networks.list(); const proposal = p.params.proposal ?? {};
      // Preview for each account: which of the requested networks/methods Harbour would grant (the decision is re-negotiated on approval).
      const preview = (w?.accounts ?? []).map((a) => { const r = negotiate(proposal, { evm: a.evm, solana: a.solana }, nets.map((n) => n.chainId)); return { index: a.index, ok: r.ok, error: r.ok ? null : r.message, chains: r.ok ? Object.values(r.namespaces).flatMap((n) => n.chains) : [], methods: r.ok ? Array.from(new Set(Object.values(r.namespaces).flatMap((n) => n.methods))) : [] }; });
      void active;
      return { ...base, walletName: w?.walletName ?? '', accounts: (w?.accounts ?? []).map((a) => ({ index: a.index, name: a.name, evm: a.evm ?? null, solana: a.solana ?? null })), activeAccount: w?.activeAccount ?? 0,
        lockedIndex: conn && w && conn.walletId === w.walletId ? conn.accountIndex : null, networks: [], selectedChainId: chainId, requested: 'walletconnect',
        wc: { declaredUrl: p.params.declaredUrl ?? null, description: p.params.description ?? null, requested: summarizeProposal(proposal), verify: p.params.verify ?? null, preview, networkNames: Object.fromEntries(nets.map((n) => [`eip155:${n.chainId}`, n.name])) } };
    }
    case 'sign': {
      const n = p.params; const siwe = n.utf8 ? parseSiwe(n.utf8) : null;
      return { ...base, message: { utf8: n.utf8, hex: n.bytesHex, bytes: (n.bytesHex.length - 2) / 2, rawHash: n.rawHash, ethSign: n.method === 'eth_sign', hidden: !!n.utf8 && hasHiddenChars(n.utf8) },
        siwe: siwe ? { ...siwe, issues: siweIssues(siwe, { host, address: n.address, chainId }) } : null };
    }
    case 'typed': { const td = p.params.typedData; return { ...base, typed: summarizeTypedData(td), typedData: td, signer: p.params.address }; }
    case 'switchChain': { const to = d.networks.get(p.params.chainId); return { ...base, from: base.chain, to: to ? netView(to) : { chainId: p.params.chainId, name: `Chain ${p.params.chainId}`, symbol: '' } }; }
    case 'addChain': {
      const { chainId: id, network } = p.params;
      const existing = d.networks.get(id);
      if (existing) return { ...base, alreadyAdded: true, network: netView(existing) };
      // The site picked this RPC URL: do not contact it until the user approves (the check runs in the approve step).
      const check = { ok: true, deferred: true };
      const kc = knownChainCheck(id, network ?? {});
      return { ...base, known: false, network: { chainId: id, ...network }, rpcCheck: check, knownChain: kc.knownChain, ...(kc.mismatch ? { warnings: ['knownChainMismatch'] } : {}) };
    }
    case 'watchAsset': {
      const { asset, chainId: cid } = p.params; const meta = await d.tokenMeta(cid, asset.address);
      return { ...base, chain: d.networks.get(cid) ? netView(d.networks.get(cid)!) : base.chain, token: { address: asset.address, ...(meta ?? { symbol: '', name: '', decimals: 0 }), verified: !!meta, requestedSymbol: asset.symbol ?? null, requestedDecimals: asset.decimals ?? null, image: asset.image ?? null } };
    }
    case 'tx': return { ...base, ...(await txView(p, d)) };
    case 'calls': {
      const { n, chainId: cid } = p.params as { n: { from: string; calls: Array<{ to: string; value: string; data: string }> }; chainId: number }; const net = d.networks.get(cid);
      const detail: Record<string, string> = { Network: net?.name ?? String(cid), Calls: `${n.calls.length} in one atomic batch (all succeed or none run)`, Fee: `Free for your first smart-account transaction. Otherwise paid from your account, up to the network maximum` };
      const r = await callsView(n, cid, net, d); Object.assign(detail, r.detail);
      return { ...base, chain: net ? netView(net) : base.chain, multi: { kind: 'calls', types: [], detail }, warnings: r.warnings };
    }
    case 'grant': {
      const { p: g, chainId: cid } = p.params as { p: { sessionKey: string; type: string; allowance: string; token: string | null; expiry: number }; chainId: number }; const net = d.networks.get(cid);
      const meta = g.token ? await d.tokenMeta(cid, g.token) : null;
      const amount = g.token ? `${formatUnits(BigInt(g.allowance), meta?.decimals ?? 18)} ${meta?.symbol ?? 'tokens (unverified token)'}` : `${formatUnits(BigInt(g.allowance), net?.decimals ?? 18)} ${net?.symbol ?? ''}`.trimEnd();
      const detail: Record<string, string> = {
        Network: net?.name ?? String(cid), 'Session key': g.sessionKey, 'Can spend (in total)': amount, ...(g.token ? { Token: g.token } : {}),
        'Expires': new Date(g.expiry * 1000).toUTCString(), 'Limits': 'Enforced on-chain. The site can never spend more than this, after the expiry, or anything else. Revoke any time in Settings.',
      };
      return { ...base, chain: net ? netView(net) : base.chain, multi: { kind: 'grant', types: [], detail } };
    }
    case 'multiSign': { const s = p.params.summary; return { ...base, multi: s, ...(s.kind === 'message' ? { message: { utf8: s.text ?? null, hex: s.hex, bytes: (s.hex.length - 2) / 2 } } : {}) }; }
    case 'solSignMessage': {
      const bytes = b64ToBytes(p.params.messageB64); const text = tryUtf8(bytes);
      const siws = text ? parseSiws(text) : null;
      return { ...base, message: { utf8: text, hex: bytesToHex(bytes), bytes: bytes.length, hidden: !!text && hasHiddenChars(text) }, siwe: siws ? { ...siws, issues: siwsIssues(siws, { host, address: conn?.solanaAddress ?? '' }) } : null };
    }
    case 'solSignTx': case 'solSignAll': case 'solSignSend': {
      const me = conn?.solanaAddress ?? ''; const net = p.params.network === 'solana-devnet' ? 'solana-devnet' as const : 'solana' as const;
      const txs = await Promise.all((p.params.transactions as string[]).map(async (t) => {
        try {
          const bytes = b64ToBytes(t); let tx = parseSolTx(bytes); const sr = d.solRpc; const rpc = sr ? (m: string, ps: unknown[]) => sr(m, ps, net) : undefined; // simulate on the request's cluster
          if (rpc) tx = await resolveLookupTables(tx, (a) => solAccountData(rpc, a));
          const v: any = { ok: true, ...describeSolTx(bytes, me, tx) };
          if (rpc && me) {
            const sim = await simulateSolTx(rpc, bytes, me, tx);
            v.simulation = { ok: sim.ok, error: sim.error ?? null, solDelta: sim.solDelta === undefined ? null : sim.solDelta.toString(),
              tokenChanges: (sim.tokenChanges ?? []).map((c) => ({ ...c, formatted: c.decimals == null ? c.amount : formatUnits(BigInt(c.amount), c.decimals) })), tokensChecked: !!sim.tokensChecked };
            if (!sim.ok && !v.warnings.includes('simulationFailed')) v.warnings = [...v.warnings, 'simulationFailed'];
            for (const w of sim.tokenWarnings ?? []) if (!v.warnings.includes(w)) v.warnings = [...v.warnings, w];
          }
          return v;
        } catch { return { ok: false }; }
      }));
      // Drainer patterns found by simulation are lifted to the request level so the approval needs the high-risk acknowledgement.
      const crit = [...new Set(txs.flatMap((t: any) => (t.warnings ?? []).filter((w: string) => w === 'tokenOwnerChanged' || w === 'tokenDelegated')))];
      return { ...base, solTransactions: txs, send: p.kind === 'solSignSend', solNetwork: { id: net, name: net === 'solana-devnet' ? 'Solana Devnet' : 'Solana', testnet: net === 'solana-devnet' }, ...(crit.length ? { warnings: [...new Set([...((base as any).warnings ?? []), ...crit])] } : {}) };
    }
  }
  return base;
}

/** wallet_sendCalls approval (finding: batches must not be less visible than single transactions). Every call is decoded and described with the
 *  parties and the amount, and gets the same warnings a single transaction would: unlimited / excessive approvals, approvals hidden inside a
 *  multicall, collection-wide approvals, Permit2, flagged addresses and flagged spenders. A call that cannot be decoded is a high-risk "blind" call
 *  (a batch is not simulated here). */
async function callsView(n: { from: string; calls: Array<{ to: string; value: string; data: string }> }, chainId: number, net: EvmNetwork | undefined, d: ViewDeps): Promise<{ detail: Record<string, string>; warnings: string[] }> {
  const warnings = new Set<string>(); const detail: Record<string, string> = {}; const sym = net?.symbol ?? ''; const dec = net?.decimals ?? 18;
  const risk = new Map<string, Promise<boolean>>();
  const flagged = (a: string) => { const k = a.toLowerCase(); if (!risk.has(k)) risk.set(k, (async () => !!(await checkAddress(chainId, a).catch(() => null))?.risky || (await addressRisk(a, d.kv, d.fetch ?? fetch).catch(() => null)) === 'scam')()); return risk.get(k)!; };
  const amountOf = async (token: string, amt: bigint) => {
    const meta = await d.tokenMeta(chainId, token).catch(() => null);
    return { meta, text: isUnlimited(amt) ? `UNLIMITED ${meta?.symbol ?? 'tokens'}` : meta ? `${formatUnits(amt, meta.decimals)} ${meta.symbol}` : `${amt.toString()} units of an unverified token` };
  };
  const spenderCheck = async (a: string) => { if (await flagged(a)) warnings.add('maliciousSpender'); };
  const lines = await Promise.all(n.calls.map(async (c) => {
    const v = BigInt(c.value); const dc: DecodedCall | null = c.data === '0x' ? null : decodeCalldata(c.data);
    const sends = v > 0n ? ` · sends ${formatUnits(v, dec)} ${sym}`.trimEnd() : '';
    if (await flagged(c.to)) warnings.add('maliciousAddress');
    if (!dc) return `Send to ${c.to}${sends}`;
    switch (dc.kind) {
      case 'approve': {
        const a = await amountOf(c.to, dc.amount);
        if (dc.decrease) return `Lower the allowance of ${dc.spender} on token ${c.to}${sends}`;
        if (isUnlimited(dc.amount)) warnings.add('unlimitedApproval');
        else if (a.meta) { try { const bal = BigInt(await d.rpc(chainId, 'eth_call', [{ to: c.to, data: encodeBalanceCall(n.from) }, 'latest'])); if (dc.amount > bal * 10n && dc.amount > 0n) warnings.add('excessiveApproval'); } catch { /* balance unavailable */ } }
        if (dc.increase) warnings.add('increaseAllowance');
        if (v > 0n) warnings.add('approvalNativeValue');
        await spenderCheck(dc.spender);
        return `Approve ${dc.spender} to spend ${a.text} (token ${c.to})${sends}`;
      }
      case 'permit': { const a = await amountOf(c.to, dc.value); if (isUnlimited(dc.value)) warnings.add('unlimitedApproval'); await spenderCheck(dc.spender); return `Permit ${dc.spender} to spend ${a.text} of ${dc.owner} (token ${c.to})${sends}`; }
      case 'setApprovalForAll': { warnings.add(dc.approved ? 'setApprovalForAll' : 'revokeApprovalForAll'); if (dc.approved) await spenderCheck(dc.operator); return `${dc.approved ? 'Give' : 'Remove'} ${dc.operator} access to EVERY item of collection ${c.to}${sends}`; }
      case 'permit2Approve': { warnings.add('permit2Approve'); if (isUnlimited(dc.amount)) warnings.add('unlimitedAllowance'); await spenderCheck(dc.spender); const a = await amountOf(dc.token, dc.amount); return `Permit2: let ${dc.spender} spend ${a.text} (token ${dc.token})${sends}`; }
      case 'transfer': { const a = await amountOf(c.to, dc.amount); warnings.add('tokenTransfer'); return `Send ${a.text} to ${dc.to} (token ${c.to})${sends}`; }
      case 'transferFrom': { warnings.add('tokenTransfer'); const a = dc.standard === 'erc20' ? (await amountOf(c.to, dc.amountOrId)).text : `item #${dc.amountOrId.toString()}`; return `Move ${a} from ${dc.from} to ${dc.to} (contract ${c.to})${sends}`; }
      case 'nftTransfer': warnings.add('tokenTransfer'); return `Move NFT #${dc.id.toString()}${dc.amount !== undefined ? ` x${dc.amount.toString()}` : ''} from ${dc.from} to ${dc.to} (collection ${c.to})${sends}`;
      case 'lend': { warnings.add('tokenTransfer'); if (dc.beneficiary.toLowerCase() !== n.from.toLowerCase()) warnings.add('lendOtherAccount'); const a = await amountOf(dc.asset, dc.amount); return `Lending pool ${c.to}: ${dc.action} ${a.text} for ${dc.beneficiary}${sends}`; }
      case 'wrap': return `${dc.fn === 'deposit' ? 'Wrap' : 'Unwrap'} ${dc.amount !== undefined ? dc.amount.toString() : (v > 0n ? formatUnits(v, dec) : '')} via ${c.to}${sends}`;
      case 'multicall': {
        const inner = flattenCalls(dc); if (dc.truncated || inner.some((x) => x.kind === 'unknown')) warnings.add('unknownInner');
        const found: string[] = [];
        for (const x of inner) {
          if (x.kind === 'permit2Approve') { warnings.add('permit2Approve'); if (isUnlimited(x.amount)) warnings.add('unlimitedAllowance'); await spenderCheck(x.spender); found.push(`Permit2 for ${x.spender}`); }
          if ((x.kind === 'approve' || x.kind === 'permit') && !(x as any).decrease) { warnings.add('hiddenApproval'); if (isUnlimited(x.kind === 'approve' ? x.amount : x.value)) warnings.add('unlimitedApproval'); await spenderCheck(x.spender); found.push(`approval for ${x.spender}`); }
          if (x.kind === 'setApprovalForAll' && x.approved) { warnings.add('hiddenApproval'); await spenderCheck(x.operator); found.push(`access to every item for ${x.operator}`); }
        }
        return `Bundle of ${dc.calls.length} calls to ${c.to}${found.length ? `, including ${found.join('; ')}` : ''}${sends}`;
      }
      default: warnings.add('unknownCall'); warnings.add('blindCall'); return `UNRECOGNISED call to ${c.to} · function ${c.data.slice(0, 10)} · ${(c.data.length - 2) / 2} bytes${sends}`;
    }
  }));
  lines.forEach((l, i) => { detail[`Call ${i + 1}`] = l; });
  return { detail, warnings: [...warnings] };
}

async function txView(p: PendingRequest, d: ViewDeps) {
  const { tx, chainId } = p.params as { tx: TxRequest; chainId: number }; const net = d.networks.get(chainId)!; const warnings = new Set<string>();
  const decoded = decodeCalldata(tx.data); const value = BigInt(tx.value);
  const out: any = { from: tx.from, to: tx.to ?? null, value: value.toString(), valueFormatted: formatUnits(value, net.decimals), symbol: net.symbol, data: tx.data, dataBytes: (tx.data.length - 2) / 2, call: callView(decoded), dappGas: tx.gas ?? null, nonce: tx.nonce ? Number(BigInt(tx.nonce)).toString() : null, network: netView(net) };
  if (!tx.to) warnings.add('contractCreation');
  if (tx.to && /^0x0{40}$/i.test(tx.to)) warnings.add('zeroAddress');
  if (tx.nonce) warnings.add('customNonce');
  // L-03: on a network the user or a site added, the balances, simulation and token names below come from that network's own RPC.
  if (net.custom) warnings.add('customNetwork');
  // contract?
  // EIP-7702 smart accounts are wallets: not "a contract", but calling them with data is legitimate (no data-to-wallet warning).
  let isContract: boolean | null = null; let delegated = false;
  if (tx.to) { try { const k = codeKind(await d.rpc(chainId, 'eth_getCode', [tx.to, 'latest'])); isContract = k === 'unknown' ? null : k === 'contract'; delegated = k === 'delegated'; } catch { isContract = null; } }
  out.toIsContract = isContract;
  // lending pool calls (Aave-style): show the asset and amount, and warn when the position belongs to someone else
  if (decoded.kind === 'lend') {
    const meta = await d.tokenMeta(chainId, decoded.asset).catch(() => null);
    out.token = meta ? { address: decoded.asset, ...meta } : { address: decoded.asset, symbol: '', name: '', decimals: 0, unknown: true };
    out.tokenAmount = { raw: decoded.amount.toString(), formatted: meta ? formatUnits(decoded.amount, meta.decimals) : null, unlimited: decoded.amount >= (1n << 255n) };
    if (decoded.beneficiary.toLowerCase() !== tx.from.toLowerCase()) warnings.add('lendOtherAccount');
  }
  // token context for ERC-20 style calls
  if (tx.to && (decoded.kind === 'transfer' || decoded.kind === 'approve' || decoded.kind === 'transferFrom' || decoded.kind === 'permit')) {
    const meta = await d.tokenMeta(chainId, tx.to); out.token = meta ? { address: tx.to, ...meta } : { address: tx.to, symbol: '', name: '', decimals: 0, unknown: true };
    const amt = decoded.kind === 'transfer' ? decoded.amount : decoded.kind === 'approve' ? decoded.amount : decoded.kind === 'permit' ? decoded.value : decoded.amountOrId;
    out.tokenAmount = { raw: amt.toString(), formatted: meta ? formatUnits(amt, meta.decimals) : null, unlimited: isUnlimited(amt) };
    if (decoded.kind === 'approve' && !decoded.decrease && !decoded.increase && meta) {
      out.limitEditable = true;
      try { out.tokenBalance = BigInt(await d.rpc(chainId, 'eth_call', [{ to: tx.to, data: encodeBalanceCall(tx.from) }, 'latest'])).toString(); } catch { /* balance unavailable */ }
    }
    if (decoded.kind === 'approve' && !decoded.decrease) {
      if (isUnlimited(amt)) warnings.add('unlimitedApproval');
      else if (meta) { try { const bal = BigInt(await d.rpc(chainId, 'eth_call', [{ to: tx.to, data: encodeBalanceCall(tx.from) }, 'latest'])); if (amt > bal * 10n && amt > 0n) warnings.add('excessiveApproval'); } catch { /* balance unavailable */ } }
      if (decoded.increase) warnings.add('increaseAllowance');
      if (value > 0n) warnings.add('approvalNativeValue');
    }
    if (decoded.kind === 'transfer' || decoded.kind === 'transferFrom') warnings.add('tokenTransfer');
    if (decoded.kind === 'transfer' && tx.to.toLowerCase() === decoded.to.toLowerCase()) warnings.add('toTokenContract');
  }
  { const inner = flattenCalls(decoded);
    if (decoded.kind === 'multicall') { if (decoded.truncated || inner.some((x) => x.kind === 'unknown')) warnings.add('unknownInner'); }
    for (const x of inner) {
      if (x.kind === 'permit2Approve') { warnings.add('permit2Approve'); if (isUnlimited(x.amount)) warnings.add('unlimitedAllowance'); }
      if (decoded.kind === 'multicall' && (x.kind === 'approve' || x.kind === 'permit') && !(x as any).decrease) warnings.add('hiddenApproval');
      if (decoded.kind === 'multicall' && x.kind === 'setApprovalForAll' && x.approved) warnings.add('hiddenApproval');
    } }
  if (decoded.kind === 'setApprovalForAll') warnings.add(decoded.approved ? 'setApprovalForAll' : 'revokeApprovalForAll');
  if (decoded.kind === 'unknown' && isContract === false && !delegated) warnings.add('dataToEoa');
  if (decoded.kind === 'unknown' && !(isContract === false && !delegated)) warnings.add('unknownCall');
  // balance, gas, fees
  let balance: bigint | null = null; try { balance = BigInt(await d.rpc(chainId, 'eth_getBalance', [tx.from, 'latest'])); } catch { /* unavailable */ }
  out.balance = balance === null ? null : balance.toString();
  let gas: bigint | null = tx.gas ? BigInt(tx.gas) : null; let sim: { ok: boolean; error?: string } = { ok: true };
  try { const est = BigInt(await d.rpc(chainId, 'eth_estimateGas', [{ from: tx.from, ...(tx.to ? { to: tx.to } : {}), value: tx.value, data: tx.data }])); out.gasEstimate = est.toString(); if (gas === null) gas = est + est / 5n; }
  catch (e: any) { sim = { ok: false, error: String(e?.message ?? 'Simulation failed').slice(0, 200) }; warnings.add('simulationFailed'); }
  out.simulation = sim; out.gasLimit = gas === null ? null : gas.toString();
  // asset-change preview (eth_simulateV1 + traceTransfers) and address reputation (GoPlus) for the target and any approval spender
  const [simV1, toRisk, spenderRisk] = await Promise.all([
    d.rpc(chainId, 'eth_simulateV1', simulateParams({ from: tx.from, to: tx.to ?? undefined, value: tx.value, data: tx.data, gas: tx.gas })).then((r) => readSimulation(r, tx.from)).catch(() => null),
    tx.to ? checkAddress(chainId, tx.to).catch(() => null) : Promise.resolve(null),
    (decoded.kind === 'approve' || decoded.kind === 'setApprovalForAll' || decoded.kind === 'permit') && (decoded as any).spender ? checkAddress(chainId, (decoded as any).spender).catch(() => null)
      : decoded.kind === 'setApprovalForAll' && (decoded as any).operator ? checkAddress(chainId, (decoded as any).operator).catch(() => null) : Promise.resolve(null),
  ]);
  // Fallback when the RPC has no eth_simulateV1: the backend's provider simulation (Alchemy simulateAssetChanges where configured).
  const backendSim = !simV1 && d.simulate ? await d.simulate(chainId, { from: tx.from, ...(tx.to ? { to: tx.to } : {}), value: tx.value, ...(tx.data && tx.data !== '0x' ? { data: tx.data } : {}), ...(tx.gas ? { gas: tx.gas } : {}) }).catch(() => null) : null;
  if (!simV1 && backendSim?.mode === 'full') {
    const me = tx.from.toLowerCase(); const net2 = new Map<string, { amount: bigint; c: any }>();
    for (const c of backendSim.changes ?? []) {
      if (c.change_type !== 'transfer' || !/^\d+$/.test(c.amount_raw ?? '')) continue;
      const sign = c.to === me ? 1n : c.from === me ? -1n : 0n; if (!sign) continue;
      const key = c.kind === 'nft' || c.kind === 'multi' ? `${c.asset}:${c.token_id ?? ''}` : c.asset; const cur = net2.get(key) ?? { amount: 0n, c };
      cur.amount += sign * BigInt(c.amount_raw); net2.set(key, cur);
    }
    out.assetChanges = [...net2.values()].filter((x) => x.amount !== 0n).slice(0, 12).map(({ amount, c }) => {
      const abs = amount < 0n ? -amount : amount; const native = c.asset === 'native';
      return { token: native ? NATIVE_PSEUDO : c.asset, amount: abs.toString(), direction: amount < 0n ? 'out' : 'in', kind: native ? 'native' : c.kind === 'token' ? 'erc20' : 'nft',
        symbol: native ? net.symbol : c.symbol ?? '', decimals: native ? net.decimals : null, formatted: native ? formatUnits(abs, net.decimals) : c.amount && amount === BigInt(c.amount_raw) * (amount < 0n ? -1n : 1n) ? c.amount : abs.toString() };
    });
    if (!backendSim.success) warnings.add('simulationFailed');
  } else if (simV1) {
    out.assetChanges = await Promise.all(simV1.changes.slice(0, 12).map(async (ch) => {
      if (ch.kind === 'native' || ch.token === NATIVE_PSEUDO) return { ...ch, symbol: net.symbol, decimals: net.decimals, formatted: formatUnits(BigInt(ch.amount), net.decimals) };
      const meta = ch.kind === 'erc20' ? await d.tokenMeta(chainId, ch.token).catch(() => null) : null;
      return { ...ch, symbol: meta?.symbol ?? (ch.kind === 'nft' ? 'NFT' : ''), decimals: meta?.decimals ?? 0, formatted: meta ? formatUnits(BigInt(ch.amount), meta.decimals) : ch.amount };
    }));
    if (!simV1.ok) warnings.add('simulationFailed');
  } else if (tx.data && tx.data !== '0x') {
    // A3: no balance-change preview means the user is approving blind. That is a warning in its own right, and a high-risk one
    // (extra acknowledgement) when native value leaves the account or the call is not one we can decode.
    out.simulationUnavailable = true; warnings.add('simulationUnavailable');
    if (value > 0n || decoded.kind === 'unknown') warnings.add('blindCall');
  }
  if (toRisk?.risky || (tx.to && (await addressRisk(tx.to, d.kv, d.fetch ?? fetch)) === 'scam')) { warnings.add('maliciousAddress'); out.addressFlags = toRisk?.flags ?? ['scamsniffer']; }
  if (spenderRisk?.risky) { warnings.add('maliciousSpender'); out.spenderFlags = spenderRisk.flags; }
  let fees: FeePresets | null = null; try { fees = await feePresets(chainId, d.rpc); } catch { fees = null; }
  out.fees = fees && { eip1559: fees.eip1559, presets: Object.fromEntries(Object.entries(fees.presets).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([a, b]) => [a, (b as bigint).toString()]))])) };
  if (fees && gas !== null) {
    // Finding 26: every fee line is computed from the wallet's own preset. A site's gasPrice / maxFeePerGas is never what is signed (see
    // evmSendTransaction), so it must not be what the screen shows either.
    const level = 'average';
    const per = maxFeeOf(fees.presets.average);
    out.defaultFeeLevel = level; out.estimatedFee = (gas * per).toString(); out.estimatedFeeFormatted = formatUnits(gas * per, net.decimals);
    if (balance !== null && value + gas * per > balance) warnings.add('insufficientFunds');
  } else if (balance !== null && value > balance) warnings.add('insufficientFunds');
  out.warnings = [...warnings];
  void SEL; void decodeString; void MAX_UINT; void hexToBytes;
  return out;
}
