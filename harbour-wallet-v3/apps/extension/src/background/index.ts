import { logError } from '../core/logger';
import { sanitizeResult } from '../core/errors';
import { uiSafe, findSecretField } from '../core/uiSafe';
import { featureEnabled } from '../core/harbour/policy';
import { installFailoverFetch } from '../kit/failoverFetch';
import { installHarbourFetch, setPublicRpcResolver } from '../core/harbour/fetchHook';
import { publicRpcForBackend } from '../core/chains/rpcUrls';
installHarbourFetch(); // Harbour networks: sign requests to the API's RPC proxy, route broadcasts to /v1/tx (must be the innermost wrapper)
setPublicRpcResolver(publicRpcForBackend); // networks the backend does not serve fall back to their public endpoints
installFailoverFetch(); // RPC failover, circuit breaking and retry for every JSON-RPC call made from the service worker
// Harbour Wallet background service worker entry. Boot, then route every popup message through the kernel event registry.
import './globalShims';
import browser from 'webextension-polyfill';
import { getCore } from '../core/walletCore';
import { migrateSecretsToSecureStore } from '../core/storage';
import { VaultService } from '../core/vaultService';
import { isInternalWalletSender } from './accessPolicy';
import { loadSettings, applySidePanel, LOCK_ALARM } from './settingsService';
import { registerEvents, dispatchEvent, stripExternalFlags } from './kernel/events';
import { bootWith, queue } from './kernel/boot';
import { runMigrations } from './store/migrations';
import { hydrateStore, store, actions } from './store';
import { applyRemoteConfig } from './handlers/kitEvents';
import { servePort } from './kernel/port';
import { syncStore, initStoreFromVault } from './store/sync';
import { buildCtx } from './modules/shared';
import { handlers as walletEvents } from './modules/wallet';
import { handlers as marketEvents } from './modules/market';
import { handlers as swapEvents } from './modules/swap';
import { handlers as tokenEvents } from './modules/tokens';
import { handlers as settingsCoreEvents } from './modules/settingsCore';
import { allExtraHandlers } from './handlers';
import { ACTIVITY_ALARM, pollActivity, syncRemotePush, wireNotifications } from './notify';
import { ACTIVITY_PENDING_ALARM, startActivityRecording, reconcilePendingActivity } from './activityRuntime';
import { RAMPS_ALARM, pollRampOrders } from './rampsWatch'; // buy/sell checkout tab watcher + order polling
import { initProviderBackground, initWalletConnectBackground } from './provider/index';
import { scheduleAddressSync, syncAddresses, wireRealtime, wirePushEvents, reconnectRealtime } from './harbour';
import { setBroadcastListener } from '../core/harbour/fetchHook'; // dApp provider (content-script ports, approval window, inpage registration)

startActivityRecording(); // record every EVM transaction this wallet broadcasts (pending row now, settled from the receipt later)
const CONFIG_ALARM = 'harbour:remote-config';
const ONBOARDING_URL = 'src/popup/index.html#/onboarding'; // RE §3.0: full-page onboarding

browser.runtime.onInstalled.addListener((d) => {
  if (d.reason === 'install') browser.tabs.create({ url: browser.runtime.getURL(ONBOARDING_URL) }).catch(() => {});
});
// Auto-lock: the alarm fires `lockTimeInMinutes` after the last activity ping; it drops the session keys.
// Unlock keys live in storage.session: pin it to trusted extension contexts so content scripts can never read it, even if the default changes.
// I-01 (adversarial review 2026-12-22): both calls used to swallow every failure, so a browser that refused them left the storage open to
// content scripts with no trace. A refusal is now logged as a security event (the keys themselves are in IndexedDB either way, PT-11).
const restrictArea = (area: 'session' | 'local') => {
  try {
    const f = (chrome.storage[area] as any)?.setAccessLevel;
    if (typeof f !== 'function') { logError(`security: storage.${area}.setAccessLevel is unavailable; content scripts may reach storage.${area}`, null); return; }
    void Promise.resolve(f.call(chrome.storage[area], { accessLevel: 'TRUSTED_CONTEXTS' })).catch((e: unknown) => logError(`security: storage.${area} could not be restricted to extension pages`, e));
  } catch (e) { logError(`security: storage.${area} could not be restricted to extension pages`, e); }
};
restrictArea('session');
// A4: storage.local defaults to TRUSTED_AND_UNTRUSTED_CONTEXTS, so a content script (a compromised page context's bridge) could read or rewrite
// the settings, permissions, pending-approval queue and vault metadata kept there. Pin it to extension pages and the worker only. Nothing in
// content.ts / inpage touches storage (they talk to the worker by message), so this removes an attack surface and costs no feature.
restrictArea('local');
browser.alarms.create(CONFIG_ALARM, { periodInMinutes: 360 });
browser.alarms.onAlarm.addListener(async (a) => {
  if (a.name === CONFIG_ALARM) { void applyRemoteConfig(); void syncRemotePush(vaultState); void syncAddresses(vaultState); return; }
  if (a.name === ACTIVITY_ALARM) { void pollActivity(vaultState).catch((e) => logError('activity poll', e)); return; }
  if (a.name === ACTIVITY_PENDING_ALARM) { void reconcilePendingActivity(); return; }
  if (a.name === RAMPS_ALARM) { void pollRampOrders(); return; }
  if (a.name !== LOCK_ALARM) return;
  try { await new VaultService(await getCore()).lock(); } catch { /* already locked */ }
  store.dispatch(actions.wallet.patch({ unlocked: false }));
});
// Lock as soon as the operating system locks the screen (not only after the auto-lock timeout).
try {
  chrome.idle?.onStateChanged?.addListener(async (state) => {
    if (state !== 'locked') return;
    try { await new VaultService(await getCore()).lock(); } catch { /* already locked */ }
    store.dispatch(actions.wallet.patch({ unlocked: false }));
  });
} catch { /* idle API unavailable */ }
void loadSettings().then((st) => applySidePanel(st.preferSidePanel)).catch(() => {});
// Public account metadata (addresses) for the notification watcher; readable while the wallet is locked.
async function vaultState(): Promise<any> { return new VaultService(await getCore()).getState(); }
wireNotifications(vaultState);
// Harbour backend: Web Push display, realtime while a wallet UI is open, and a fresh realtime token after each send
// (it adds the new transaction's channel).
wirePushEvents();
wireRealtime();
setBroadcastListener(() => { void reconnectRealtime(); });

// Every handler becomes a named INTERNAL_ event with the shared wallet context. Order of precedence: first registration wins (duplicates throw).
const withCtx = (map: Record<string, (m: any, c: any) => any>) =>
  Object.fromEntries(Object.entries(map).map(([name, h]) => [name, async (m: any, c: any) => h(m, await buildCtx(c.sender))]));
for (const m of [walletEvents, marketEvents, ...(featureEnabled('swap') ? [swapEvents] : []), tokenEvents, settingsCoreEvents, allExtraHandlers()]) registerEvents('INTERNAL', withCtx(m as any));

// Boot: pre-migrations, wasm core, post-migrations, queue replay. Messages wait on this.
const ready = bootWith([
  { name: 'secure-store', run: async () => { await migrateSecretsToSecureStore().catch((e) => logError('secure store migration', e)); } }, // PT-11: key material out of chrome.storage.local
  { name: 'pre-migrations', run: () => runMigrations('pre') },
  { name: 'core', run: () => getCore() },
  { name: 'post-migrations', run: () => runMigrations('post') },
  { name: 'store', run: async () => { await hydrateStore(); await initStoreFromVault(); } },
  { name: 'queue', run: () => queue.drain() },
  { name: 'config', run: async () => { void applyRemoteConfig(); } }, // refresh in the background; never blocks boot
]);
ready.catch((e) => logError('boot failed', e));

// Messages that can add or remove wallet addresses (or unlock, which lets a pending sync run).
const WALLET_CHANGES = new Set(['createWallet', 'unlock', 'passkeyUnlock', 'addAccount', 'addWallet', 'removeWallet', 'qrSyncImport', 'qrImportAll', 'importComplete', 'switchWallet', 'switchAccount', 'markBackedUp']);
async function handleRequest(raw: unknown, sender: any): Promise<any> {
  if (!isInternalWalletSender(sender, browser.runtime.id)) return { ok: false, error: 'UNAUTHORIZED' };
  if (!raw || typeof raw !== 'object' || typeof (raw as any).type !== 'string') return { ok: false, error: 'INVALID_REQUEST' };
  try { await ready; } catch { return { ok: false, error: 'BOOT_FAILED' }; }
  const msg = stripExternalFlags(raw as { type: string });
  const hit = await dispatchEvent('INTERNAL', msg.type, msg, { sender });
  const result = hit !== undefined ? hit : { error: 'unknown_message' };
  syncStore(msg, result);
  if (WALLET_CHANGES.has(msg.type) && (result as any)?.ok !== false) scheduleAddressSync(vaultState); // keep the backend's tracked set in step
  const field = findSecretField(result);
  if (field) logError(`blocked secret field "${field}" in the response to ${msg.type}`, null); // dumb-UI rule: key material never reaches an extension page
  return uiSafe(sanitizeResult(result)); // raw failures (HTTP codes, fetch errors) become plain sentences; codes like LOCKED pass through
}
browser.runtime.onMessage.addListener((raw: unknown, sender: any) => handleRequest(raw, sender));
servePort(handleRequest);
initProviderBackground();
if (featureEnabled('walletconnect')) initWalletConnectBackground(); // relay connection only when WalletConnect is enabled (core/harbour/policy.ts)
self.addEventListener('unhandledrejection', (e) => { logError('unhandled rejection', (e as PromiseRejectionEvent).reason); });
