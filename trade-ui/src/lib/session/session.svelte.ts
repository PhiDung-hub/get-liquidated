import { untrack } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';
import { clickedWallet, discoverWallets, selectedWallet, parseAccounts, rememberWallet, walletChoices, wallets, type WalletProvider } from './wallet.svelte';
import { ENDPOINTS, net, type Network } from '$lib/transport/network';
import { info } from '$lib/transport/info';
import { timedOut, TransportError } from '$lib/transport/ws.svelte';
import { load, save } from '$lib/util/storage';
import { addressOf, hexToKey, keyToHex, newKey, parseWalletSignature, signDigest } from '$lib/signing/keys';
import { approveAgentTypedData, type ApproveAgentAction } from '$lib/signing/userSigned';
import { l1Digest } from '$lib/signing/l1';
import { ZERO_ADDRESS } from '$lib/signing/eip712';
import { noopAction } from '$lib/exchange/actions';
import { sendUserSigned, type Signer, unproven } from '$lib/exchange/send';
import { nextNonce } from '$lib/exchange/nonce';
import type { LinkPayload } from '$lib/session/link';
import { fmtAddr } from '$lib/util/format';
import { toast } from '$lib/ui/toast.svelte';
import { modal, ui } from '$lib/ui/state.svelte';
import { busy, cutting } from '$lib/orders/chase.svelte';
import { sweep } from '$lib/orders/sweep.svelte';
import { queued } from '$lib/hotkeys/armed.svelte';
import { forgetWaiting } from '$lib/orders/waiting.svelte';
import { closing, firing, placing } from '$lib/orders/ticket.svelte';
import { forgetSizes, useSizes } from '$lib/settings/settings.svelte';

type StoredAgent = { key: string; address: string };
export type ExtraAgent = { name: string; address: string; validUntil: number | null };
export const AGENT_NAME = 'trade-ui';
export const PHONE_AGENT_NAME = 'trade-ui-phone';
const AGENT_TTL_MS = 90 * 86_400_000;
export const RELINK = "this phone's key is no longer approved — make a new link on the desktop";

export const session = $state({
  master: null as string | null,
  watch: null as string | null,
  agent: null as { address: string; validUntil: number | null } | null,
  holdsSigner: false,
  readOnlyReason: '',
  linked: false,
  /** Keys this page had approved, so the Devices list reads again. */
  approvals: 0
});

let agentKey: Uint8Array | null = null;
/** Bumped on every account change, so an await that resolves after one leaves the new account alone. */
let gen = 0;
const storeKey = (master: string, n: Network = net.current) => `trade-ui:agent:${n}:${master}`;
const storedAgent = (master: string, n?: Network) => load<StoredAgent | null>(storeKey(master, n), null);
const linkedKey = (n: Network) => `trade-ui:linked:${n}`;
const ADDR = /^0x[0-9a-f]{40}$/;
export const viewAddress = () => session.master ?? session.watch;
const hourly = createSubscriber((update) => {
  const timer = setInterval(update, 3_600_000);
  return () => clearInterval(timer);
});
/** Whole days left on the trading key, kept current in a tab left open for days. */
export function agentDays(): number | null {
  hourly();
  const until = session.agent?.validUntil;
  return until ? Math.max(0, Math.floor((until - Date.now()) / 86_400_000)) : null;
}

export type Account = { address: string; label: string };
type SavedAccounts = { active?: unknown; list?: unknown };
const accountsKey = `trade-ui:accounts:${net.current}`;
const parseList = (s: SavedAccounts) => (Array.isArray(s.list) ? s.list : [])
  .filter((a): a is Account => typeof a?.address === 'string' && ADDR.test(a.address) && typeof a.label === 'string');
/** A linked phone keeps its own list of linked accounts; before 1.2.9 it held just the one address. */
function linkedAccounts(n: Network = net.current): SavedAccounts | null {
  const v = load<unknown>(linkedKey(n), null);
  const saved = typeof v === 'string' ? { active: v, list: [{ address: v, label: '' }] } : (v as SavedAccounts | null);
  return saved && typeof saved === 'object' && parseList(saved).length ? saved : null;
}
const savedAccounts = load<SavedAccounts>(accountsKey, {});
export const accounts = $state({ list: parseList(savedAccounts) });
/** This tab's own account, so a reload keeps it whichever account another tab chose last. */
const tabKey = `trade-ui:active:${net.current}`;
function tabAccount() {
  try { return sessionStorage.getItem(tabKey); } catch { return null; }
}
function saveTabAccount(address: string | null) {
  try { sessionStorage.setItem(tabKey, address ?? ''); } catch (e) { console.warn(`storage: could not save ${tabKey}`, e); }
}
function saveAccounts() {
  save(session.linked ? linkedKey(net.current) : accountsKey, { active: session.master, list: accounts.list });
  saveTabAccount(session.master);
}
const listed = (address: string) => accounts.list.some((a) => a.address === address);
function addAccount(address: string) {
  const a = address.toLowerCase();
  if (!listed(a)) accounts.list = [...accounts.list, { address: a, label: '' }];
  if (offer?.address === a) dropOffer();
  return a;
}
export const accountName = (address: string) => accounts.list.find((a) => a.address === address)?.label || fmtAddr(address);
/** For a notice that stays up over an account switch: with several accounts it names its own. */
export const onAccount = (address = session.master) => (address && accounts.list.length > 1 ? ` on ${accountName(address)}` : '');
export function renameAccount(address: string, label: string) {
  accounts.list = accounts.list.map((a) => (a.address === address ? { ...a, label: label.trim().slice(0, 24) } : a));
  saveAccounts();
}
/**
 * A wallet account keeps its saved agent key, so adding it back trades again without a new approval; a linked account's
 * phone key goes with it, as only a new link brings it back. Its sizes are forgotten.
 */
export function removeAccount(address: string) {
  if (address === session.master) throw new Error('switch to another account before removing this one');
  accounts.list = accounts.list.filter((a) => a.address !== address);
  if (session.linked) save(storeKey(address), null);
  saveAccounts();
  forgetSizes(address);
  forgetWaiting(address);
}
/** Storage keys of every agent key saved on this network, also of accounts taken off the list. */
const savedKeys = () => { try { return Object.keys(localStorage).filter((k) => k.startsWith(storeKey(''))); } catch { return []; } };
export const savedAgent = (master: string) => storedAgent(master)?.address ?? null;

/**
 * Asks the browser not to evict the key (Safari grants it to Home Screen apps, Chrome to installed or much-used sites);
 * false when the browser would not store it (full, blocked or private storage).
 */
function storeAgent(master: string, agent: StoredAgent, n: Network = net.current) {
  save(storeKey(master, n), agent);
  navigator.storage?.persist?.().catch((e) => console.warn('storage: could not ask to persist', e));
  return storedAgent(master, n)?.address === agent.address;
}

const SIGNER_ELSEWHERE = 'read-only: another tab holds the signer';
let claim: AbortController | null = null;
let visible = $state(true);

/** Resolves once this page holds the signer or waits in line behind the page that does; aborting the claim gives it up. */
function claimSigner(): Promise<void> {
  if (claim) return Promise.resolve();
  if (!globalThis.navigator?.locks) return Promise.resolve(void (session.readOnlyReason = 'read-only: needs a secure context to hold the signer'));
  const c = (claim = new AbortController());
  const name = `trade-ui-signer:${net.current}`;
  const hold = (lock: Lock | null) => {
    if (!lock || c.signal.aborted) return;
    Object.assign(session, { holdsSigner: true, readOnlyReason: '' });
    return new Promise<void>((release) => c.signal.addEventListener('abort', () => release()));
  };
  return new Promise((done) => {
    const firstTry = (lock: Lock | null) => {
      done();
      if (lock && !c.signal.aborted && session.agent) adoptStored();
      if (lock || c.signal.aborted) return hold(lock);
      session.readOnlyReason = SIGNER_ELSEWHERE;
      navigator.locks.request(name, { signal: c.signal }, (lock) => (lock && !c.signal.aborted && adoptStored(), hold(lock))).catch(() => {});
    };
    navigator.locks.request(name, { ifAvailable: true }, firstTry).catch((e) => done(void (session.readOnlyReason = `read-only: ${e.message}`)));
  });
}

/** The tab that held the signer may have approved a new key meanwhile; trade on it rather than ask for another approval. */
function adoptStored() {
  const stored = session.master && storedAgent(session.master);
  if (!stored || stored.address === session.agent?.address) return;
  agentKey = hexToKey(stored.key);
  session.agent = { address: stored.address, validUntil: null };
  warmUp();
  recheckAgent();
}

function dropSigner() {
  claim?.abort();
  claim = null;
  Object.assign(session, { holdsSigner: false, readOnlyReason: session.master ? 'read-only: in the background' : '' });
}

/** Another tab disconnected this browser: this one still holds the key in memory, until nothing it started is in flight. */
let left = $state(false);
/** A page in the background hands the signer on once nothing it started is in flight, so another tab or the installed app can trade. */
export const inFlight = () => busy() || placing.busy || closing.n > 0 || sweep.busy || sweep.late > 0 || queued();
const syncSigner = () => (session.master && (visible || inFlight() || cutting() || firing.n > 0) ? claimSigner() : dropSigner());

const walletAccounts = async (provider = wallet()) => parseAccounts(await provider.request({ method: 'eth_accounts' }));
export const wallet = selectedWallet;
/** Opens the wallet's prompt: eth_accounts is empty both while it is locked and when this site has no permission there. */
async function askAccount(provider: WalletProvider) {
  const [account] = parseAccounts(await provider.request({ method: 'eth_requestAccounts' }).catch((e) => {
    throw e?.code === 4001 ? new Error('Cancelled in your wallet') : e?.code === -32002 ? new Error('Open your wallet and finish the pending request') : e;
  }));
  if (!account) throw new Error('Unlock your wallet and try again');
  return account;
}
let walletPending = $state(false);
/** The account the wallet was on when this page last followed or kept it, with that wallet's id: an unlock reports the same one again, which is no switch. */
let walletAt: string | null = null;
const walletAtKey = 'trade-ui:wallet-at';
const atWallet = (account: string) => `${wallets.selected} ${account}`;
const setWalletAt = (account: string | null) => void (walletAt = account && atWallet(account));
/** Only a quick reload keeps it: in a tab reopened later the wallet may have moved unseen, and its next real switch must not be taken for an unlock. */
function keepWalletAt() {
  try {
    const [at, left] = JSON.parse(sessionStorage.getItem(walletAtKey) ?? '[]');
    sessionStorage.removeItem(walletAtKey);
    if (typeof at === 'string' && Math.abs(Date.now() - left) < 30_000) walletAt = at;
  } catch (e) { console.warn(`storage: could not read ${walletAtKey}`, e); }
  addEventListener('pagehide', () => {
    try { sessionStorage.setItem(walletAtKey, JSON.stringify([walletAt, Date.now()])); } catch (e) { console.warn(`storage: could not save ${walletAtKey}`, e); }
  });
}
/** These sheets show one account's positions or leverage and confirm on Enter, so a wallet switch waits until they close. */
const sheetOpen = () => ui.overlay === 'sweep' || ui.overlay === 'leverage' || ui.overlay === 'margin' || modal()?.kind === 'leverage';
const walletBlocked = () => inFlight() || walletPending || sheetOpen();
export const walletReady = () => !walletBlocked();

const startAccount = (saved: SavedAccounts) => [tabAccount(), saved.active].find((a): a is string => typeof a === 'string' && listed(a));

export async function initSession() {
  const u = new URLSearchParams(location.search).get('user');
  if (u && /^0x[0-9a-fA-F]{40}$/.test(u)) session.watch = u.toLowerCase();
  discoverWallets(followWallet);
  if (session.watch) return;
  keepWalletAt();
  const linked = linkedAccounts();
  if (linked) {
    session.linked = true;
    accounts.list = parseList(linked);
    return useMaster(startAccount(linked) ?? accounts.list[0].address);
  }
  const active = startAccount(savedAccounts);
  if (active) return useMaster(active);
  const [account] = await walletAccounts().catch(() => []);
  if (!account || (accounts.list.length && !listed(account))) return;
  rememberWallet();
  setWalletAt(account);
  return useMaster(addAccount(account));
}

let deferred: { accounts: string[]; drop: () => void } | null = null;
/** Set while the wallet is locked: the switch that was waiting then, or ''. */
let lockedOn: string | null = null;
let offer: { address: string; drop: () => void } | null = null;
function dropOffer() {
  offer?.drop();
  offer = null;
}
/** Takes away the notice of a switch made out of view, which holds until this page changes account again. */
let dropMoved = () => {};

/** Lists the account the wallet switched to and trades on it, only once Connect is clicked; while busy it is listed and followed once idle. */
async function connectOffered(account: string) {
  if (!walletBlocked() || !session.master) {
    setWalletAt(account);
    return useMaster(addAccount(account));
  }
  setWalletAt(null);
  const done = listed(account) ? 'Not switched to' : 'Added';
  addAccount(account);
  saveAccounts();
  deferred?.drop();
  deferred = { accounts: [account], drop: toast.sticky(`${done} ${fmtAddr(account)} — finish or stop your chases on ${fmtAddr(session.master)} to follow it`) };
}

/**
 * While chases or orders are in flight the agent keeps signing for the current account, so the switch waits for them.
 * A locked wallet reports no account; the agent needs no wallet, so the session stays. An account not in the list
 * joins it only from Connect.
 */
function followWallet(value: unknown) {
  let accounts: string[];
  try { accounts = parseAccounts(value); } catch (e) { toast.error((e as Error).message); return; }
  const [account] = accounts;
  const before = lockedOn;
  lockedOn = account ? null : deferred?.accounts[0] ?? before ?? '';
  if (account && !deferred && offer?.address === account) return;
  deferred?.drop();
  deferred = null;
  dropOffer();
  if (!account || !session.master || session.linked) return;
  if (account === session.master) return setWalletAt(account);
  if (walletAt === atWallet(account)) return;
  // An unlock on an account this page never saw the wallet on may be no switch at all, so ask. Once seen, the next unlock there says nothing.
  if (before !== null && before !== account && !walletAt && listed(account)) {
    if (visible) setWalletAt(account);
    const run = () => void connectOffered(account).catch((e) => toast.error(e.message));
    offer = { address: account, drop: toast.sticky(`Your wallet is on ${fmtAddr(account)} — orders still go to ${fmtAddr(session.master)}`, { label: 'Switch', run }) };
    return;
  }
  setWalletAt(null);
  if (walletBlocked()) {
    deferred = { accounts, drop: toast.sticky(`Wallet switched to ${fmtAddr(account)} — ${sheetOpen() ? 'close the open dialog' : `finish or stop your chases on ${fmtAddr(session.master)}`} to ${listed(account) ? 'follow' : 'connect'} it`) };
    return;
  }
  if (!listed(account)) {
    const run = () => void connectOffered(account).catch((e) => toast.error(e.message));
    offer = { address: account, drop: toast.sticky(`Wallet switched to ${fmtAddr(account)}, not in your accounts — orders still go to ${fmtAddr(session.master)}`, { label: 'Connect', run }) };
    return;
  }
  // The wallet, not this page, moved the account: the next order goes to it, so say so.
  const text = `Wallet switched to ${fmtAddr(account)}: orders now go to this account`;
  setWalletAt(account);
  useMaster(addAccount(account)).catch((e) => toast.error(e.message));
  if (visible) toast.info(text);
  else dropMoved = toast.sticky(text);
}

export const resumeWallet = () => deferred && followWallet(deferred.accounts);

/** Ends a ?user= view, in the address too: a reload would bring the other account back. */
export function stopWatching() {
  session.watch = null;
  const url = new URL(location.href);
  if (!url.searchParams.has('user')) return;
  url.searchParams.delete('user');
  try { history.replaceState(history.state, '', url); } catch (e) { console.warn('could not strip ?user= from the address bar', e); }
}

export async function connectWallet() {
  if (walletBlocked()) throw new Error('Wait for pending wallet requests, orders and chases before connecting');
  const provider = clickedWallet();
  walletPending = true;
  try {
    const a = await askAccount(provider);
    rememberWallet();
    if (inFlight()) throw new Error('Wait for pending orders before switching account');
    session.linked = false;
    save(linkedKey(net.current), null);
    stopWatching();
    setWalletAt(a);
    await useMaster(addAccount(a));
  } finally { walletPending = false; }
}

/** Asks the wallet to pick accounts where it can (MetaMask's account chooser), then lists and switches to its current one once idle. */
export async function addWalletAccount(refusal: () => string) {
  if (walletBlocked()) throw new Error('Wait for pending wallet requests, orders and chases before adding an account');
  const provider = clickedWallet();
  walletPending = true;
  try {
    const before = session.master;
    await provider
      .request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] })
      .catch((e) => {
        if (e?.code === 4001) throw new Error('Cancelled in your wallet');
      });
    const account = await askAccount(provider);
    rememberWallet();
    if (account === before) return void toast.error(`Your wallet is still on ${fmtAddr(before)} — switch it to the new account, then Add account`);
    if (account === session.master) return;
    if (listed(account)) throw new Error(`Your wallet is on ${fmtAddr(account)}, already in the list — switch it to the new account, or pick ${fmtAddr(account)} from the list`);
    addAccount(account);
    saveAccounts();
    const why = refusal();
    if (why) throw new Error(`Added ${fmtAddr(account)} to the list; ${why}`);
    setWalletAt(account);
    await useMaster(account);
  } finally { walletPending = false; }
}

export async function useMaster(address: string) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error('Invalid account address');
  dropOffer();
  dropMoved();
  if (lockedOn) lockedOn = '';
  const g = ++gen;
  agentKey = null;
  session.agent = null;
  session.master = address.toLowerCase();
  useSizes(session.master);
  saveAccounts();
  await syncSigner();
  if (g !== gen) return;
  const stored = storedAgent(session.master);
  agentKey = stored ? hexToKey(stored.key) : null;
  session.agent = stored ? { address: stored.address, validUntil: null } : null;
  if (!stored) return;
  warmUp();
  await refreshAgentExpiry().catch((e) => {
    if (e instanceof TransportError) void doubtAgent();
    throw e;
  });
}

// First secp256k1 sign pays ~40ms of table setup; do it before the first real order, then warm msgpack, keccak and the JIT in idle time. Nothing is sent and no nonce is used.
function warmUp() {
  const key = agentKey;
  if (!key) return;
  const sign = () => signDigest(l1Digest(noopAction(), 0, net.isMainnet), key);
  setTimeout(() => {
    sign();
    (globalThis.requestIdleCallback ?? setTimeout)(() => {
      for (let i = 0; i < 4; i++) sign();
    });
  }, 3000);
}

export async function refreshAgentExpiry() {
  const { master, agent } = session;
  if (!master || !agent) return;
  const g = gen;
  const agents = await info<ExtraAgent[]>({ type: 'extraAgents', user: master });
  if (g !== gen || session.agent?.address !== agent.address) return;
  if (!Array.isArray(agents)) throw new Error('Could not check the trading key: Hyperliquid sent no agent list — it is kept');
  const mine = agents.find((a) => String(a?.address).toLowerCase() === agent.address);
  if (mine) return void (agent.validUntil = mine.validUntil);
  // Another page may have stored the key that replaced this one: move to it, never clear it.
  adoptStored();
  if (session.agent?.address !== agent.address) return;
  save(storeKey(master), null);
  agentKey = null;
  session.agent = null;
  throw new Error(session.linked ? RELINK : 'Stored agent is no longer approved on the exchange — enable trading again');
}

/** Nobody asked for this check, so a connection that is not back yet says nothing: the key is kept. */
const recheckAgent = () => refreshAgentExpiry().catch((e) => { if (!(e instanceof TransportError)) toast.error(e.message); });

/** The key in use may be dead: a renewal nobody answered may have run, or the check at load found no connection. Better told now than when a close is refused. Asked until two answers list it, as a renewal can run after the first. */
async function doubtAgent() {
  const mine = session.agent?.address;
  if (!mine || doubted.has(mine)) return;
  doubted.add(mine);
  for (let listed = 0, wait = 0; session.agent?.address === mine && listed < 2; wait = Math.min(wait + 5000, 60_000)) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    // An approval on its way may already have replaced it.
    if (!walletPending) await refreshAgentExpiry().then(() => listed++, (e) => { if (!session.agent && !walletPending) toast.error(e.message); });
  }
  doubted.delete(mine);
}
const doubted = new Set<string>();

/**
 * Follows the page into and out of view for the signer. A page back in view takes a key another tab approved meanwhile,
 * and a phone checks its key at once, so a revoke from the desktop shows before its next order is refused. It also
 * follows the account list other pages save, as every save writes this page's whole list back.
 */
export function startRecheck() {
  const seen = () => (visible = document.visibilityState === 'visible');
  const check = () => {
    if (!seen()) return;
    adoptStored();
    if (session.linked) recheckAgent();
  };
  const follow = (e: StorageEvent) => {
    // The approval ended in another tab after this one took the signer.
    if (session.master && !session.agent && e.key === storeKey(session.master)) return adoptStored();
    if (e.key !== (session.linked ? linkedKey(net.current) : accountsKey)) return;
    const next = session.linked ? linkedAccounts() : load<SavedAccounts | null>(accountsKey, null);
    const list = next ? parseList(next) : [];
    // A phone's Disconnect clears the key before the list; a wallet that takes over an account keeps its key.
    const dropped = session.linked && !!session.master && !storedAgent(session.master) && !list.some((a) => a.address === session.master);
    if (!next && !dropped) return;
    accounts.list = list;
    // Only Disconnect saves no active account: a removal keeps its own tab's.
    left = dropped || (!!session.master && !session.linked && (next as SavedAccounts).active === null && !list.length);
  };
  seen();
  addEventListener('storage', follow);
  document.addEventListener('visibilitychange', check);
  addEventListener('pagehide', seen);
  addEventListener('pageshow', seen);
  const stop = $effect.root(() => {
    $effect(() => void syncSigner());
    $effect(() => { if (left && !inFlight()) untrack(() => void disconnect()); });
  });
  return () => {
    stop();
    removeEventListener('storage', follow);
    document.removeEventListener('visibilitychange', check);
    removeEventListener('pagehide', seen);
    removeEventListener('pageshow', seen);
  };
}

async function walletApprove(master: string, agentAddress: string, agentName: string, verify?: () => Promise<void>) {
  const network = net.current;
  const generation = gen;
  const unchanged = () => {
    if (gen !== generation || net.current !== network || session.master !== master || session.linked) throw new Error('Account or network changed — try again');
  };
  if (walletPending) throw new Error('Open your wallet and finish the pending request');
  const provider = clickedWallet();
  const parked = deferred;
  walletPending = true;
  try {
    const account = (await walletAccounts(provider))[0] ?? (await askAccount(provider));
    unchanged();
    if (account !== master) {
      // This prompt may have moved the wallet: the approval was for this account, so the page stays on it.
      if (deferred !== parked) {
        deferred?.drop();
        deferred = null;
      }
      throw new Error(`Your wallet is on ${fmtAddr(account)} — switch it to ${fmtAddr(master)} and try again`);
    }
    rememberWallet();
    setWalletAt(account);
    const chainId = (await provider.request({ method: 'eth_chainId' })) as string;
    unchanged();
    const action: ApproveAgentAction = {
      type: 'approveAgent', hyperliquidChain: net.isMainnet ? 'Mainnet' : 'Testnet', signatureChainId: chainId,
      agentAddress, agentName, nonce: Date.now()
    };
    const raw = (await provider
      .request({ method: 'eth_signTypedData_v4', params: [master, JSON.stringify(approveAgentTypedData(action))] })
      .catch((e) => {
        throw e?.code === 4001 ? new Error('Approval cancelled in your wallet') : e;
      })) as string;
    unchanged();
    await verify?.();
    unchanged();
    await sendUserSigned(action, parseWalletSignature(raw));
  } finally { walletPending = false; }
}

export async function enableTrading() {
  const master = session.master;
  if (!master) throw new Error('Connect a wallet first');
  if (!session.holdsSigner) throw new Error(session.readOnlyReason);
  // A running chase keeps signing with the key it started on, which the new one replaces.
  const idle = async () => {
    if (session.agent && inFlight()) throw new Error('Wait for chases, queued keys and orders in flight before renewing the key');
  };
  await idle();
  const g = gen;
  const key = newKey();
  const address = addressOf(key);
  const validUntil = Date.now() + AGENT_TTL_MS;
  await walletApprove(master, address, `${AGENT_NAME} valid_until ${validUntil}`, idle).catch((e) => {
    if (unproven(e)) void doubtAgent();
    throw e;
  });
  // Disconnected while the approval was on its way: its key must not be stored after all.
  if (!session.master) return;
  const kept = storeAgent(master, { key: keyToHex(key), address });
  if (g !== gen) return;
  agentKey = key;
  session.agent = { address, validUntil };
  session.approvals++;
  warmUp();
  if (!kept) toast.error('This browser would not store the trading key — it trades in this tab until you close or reload it; free up site storage, then enable trading again');
}

export function signer(): Signer {
  if (!session.holdsSigner) throw new Error(session.readOnlyReason || 'Connect a wallet first');
  if (!agentKey || !session.agent) throw new Error(session.linked ? RELINK : 'Enable trading first (approve the trade-ui agent)');
  const agent = session.agent.address;
  return { key: agentKey, isMainnet: net.isMainnet, nextNonce: () => nextNonce(agent) };
}

/**
 * A fresh key per phone, approved by the wallet under one name, so a new link replaces the account's previous phone and
 * Hyperliquid expires the key itself. The desktop's own agent is untouched and the phone key is never stored here.
 */
export async function approvePhone(): Promise<LinkPayload> {
  const master = session.master;
  if (!master || session.linked || !session.holdsSigner) throw new Error(session.readOnlyReason || 'Connect a wallet first');
  const key = newKey();
  const agentAddr = addressOf(key);
  await walletApprove(master, agentAddr, `${PHONE_AGENT_NAME} valid_until ${Date.now() + AGENT_TTL_MS}`);
  session.approvals++;
  return { net: net.current, master, agentKey: keyToHex(key), agentAddr, ts: Date.now() };
}

export async function revokeDevice(device: ExtraAgent) {
  const master = session.master;
  const network = net.current;
  const generation = gen;
  if (!master || session.linked || !session.holdsSigner) throw new Error(session.readOnlyReason || 'Connect the source wallet to remove devices');
  if (walletBlocked()) throw new Error('Wait for pending wallet requests, orders and chases before removing a device');
  const name = device.name;
  const address = device.address.toLowerCase();
  if (!ADDR.test(address) || address === ZERO_ADDRESS || typeof name !== 'string' || !name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('Invalid device');
  if (address === session.agent?.address.toLowerCase()) throw new Error('You cannot remove this device from itself');
  const verify = async () => {
    if (gen !== generation || net.current !== network || session.master !== master || session.linked || !session.holdsSigner) throw new Error('Account or network changed — refresh Devices');
    const devices = await info<ExtraAgent[]>({ type: 'extraAgents', user: master });
    if (!Array.isArray(devices)) throw new Error('Devices could not be verified');
    const matches = devices.filter((d) => d.name === name);
    if (matches.length !== 1 || matches[0].address.toLowerCase() !== address) throw new Error('Device approval changed — refresh Devices before removing it');
  };
  await verify();
  await walletApprove(master, ZERO_ADDRESS, name, verify);
}

/** Over REST to the payload's own network: the socket only talks to the network this page loaded with. */
async function agentsOn(n: Network, user: string): Promise<{ address: string }[]> {
  const res = await fetch(ENDPOINTS[n].http + '/info', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'extraAgents', user }), signal: AbortSignal.timeout(5000)
  }).catch((e) => {
    throw new Error(timedOut(e) ? 'Hyperliquid did not answer in time — tap Link to try again' : `Could not reach Hyperliquid (${e.message}) — tap Link to try again`);
  });
  if (!res.ok) throw new Error(res.status === 429 ? 'Hyperliquid is rate limiting — wait a moment, then tap Link again' : `Hyperliquid answered ${res.status} — tap Link to try again`);
  const agents = await res.json().catch(() => null);
  if (!Array.isArray(agents)) throw new Error('Hyperliquid sent no agent list — tap Link to try again');
  return agents;
}

/** Stores a phone-link agent beside the phone's other linked accounts, then reloads so initSession switches to it. */
export async function adoptLinked(p: LinkPayload): Promise<void> {
  if (p.net !== net.current) throw new Error(`this link is for ${p.net}; this app trades ${net.current} only`);
  if (addressOf(hexToKey(p.agentKey)) !== p.agentAddr) throw new Error('malformed link');
  const list = parseList(linkedAccounts(p.net) ?? {});
  const known = list.some((a) => a.address === p.master);
  // A wallet browser trades with its own agent, which a phone key must never overwrite.
  const own = !known && storedAgent(p.master, p.net);
  if (own || (!session.linked && session.master)) throw new Error('this browser already trades with a wallet; disconnect it first');
  if (walletChoices().some((c) => c.id === wallets.selected) && (await walletAccounts()).length) throw new Error('your wallet is still connected to this site; disconnect the site in your wallet, then tap Link again');
  const agents = await agentsOn(p.net, p.master);
  if (!agents.some((a) => String(a?.address).toLowerCase() === p.agentAddr)) throw new Error('this phone key is no longer approved — make a new link on the desktop');
  if (!storeAgent(p.master, { key: p.agentKey, address: p.agentAddr }, p.net)) throw new Error('This browser would not store the phone key — free up site storage or leave private browsing, then tap Link again');
  save(linkedKey(p.net), { active: p.master, list: known ? list : [...list, { address: p.master, label: '' }] });
  saveTabAccount(p.master);
  stopWatching();
  location.reload();
}

/** A linked phone forgets the current account's key and moves to its next linked account, if it has one; a wallet browser forgets every account and key. */
export async function disconnect() {
  const master = session.master;
  const rest = session.linked ? accounts.list.filter((a) => a.address !== master) : [];
  if (!session.linked) for (const k of savedKeys()) save(k, null);
  forgetWaiting(session.linked && master ? master : undefined);
  left = false;
  dropOffer();
  dropMoved();
  gen++;
  if (master) save(storeKey(master), null);
  agentKey = null;
  if (rest.length) {
    accounts.list = rest;
    return useMaster(rest[0].address);
  }
  save(linkedKey(net.current), null);
  setWalletAt(null);
  accounts.list = session.linked ? parseList(load<SavedAccounts>(accountsKey, {})) : [];
  Object.assign(session, { master: null, agent: null, linked: false });
  useSizes(null);
  saveAccounts();
  dropSigner();
}
