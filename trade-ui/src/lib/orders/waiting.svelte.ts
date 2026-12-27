import { untrack } from 'svelte';
import { inventory, positionOf } from '$lib/account/inventory.svelte';
import type { Grouping } from '$lib/exchange/actions';
import { newCloid, unsettled } from '$lib/exchange/ledger.svelte';
import { MS, barOffset, barStart, candleSnapshot, ivLabel, type Interval } from '$lib/market/candles';
import { asset, dexOf, isSpot, meta, nameOf } from '$lib/market/meta.svelte';
import { accountName, session, signer } from '$lib/session/session.svelte';
import { expiry, lastHeard, serverNow } from '$lib/transport/clock';
import { orderInfo } from '$lib/transport/info';
import { net } from '$lib/transport/network';
import { socket } from '$lib/transport/ws.svelte';
import { fmtPx } from '$lib/util/format';
import { load, save } from '$lib/util/storage';
import { sideOf, toast } from '$lib/ui/toast.svelte';
import { ui } from '$lib/ui/state.svelte';
import { place, precheck } from './execute';
import type { Draft } from './market';
import { sweep } from './sweep.svelte';
import { firing } from './ticket.svelte';

/** An order this browser sends once a candle closes past `level`; Hyperliquid has no such trigger. `id` is the cloid it goes out under. */
export interface Waiting {
  id: string; user: string; coin: string; drafts: Draft[]; grouping: Grouping; interval: Interval; above: boolean; level: number; t: number;
  /** Start of the first candle not judged yet. */
  from: number;
  state: 'waiting' | 'sending' | 'failed' | 'missed';
  /** Hyperliquid refuses the sent order from then on. */
  until?: number;
  /** Its position was seen open, for one that only closes. */
  held?: boolean;
  note?: string;
}

/** A candle's last trade can reach the feed half a second after its close; a read this long after has it. */
const SETTLE_MS = 1500;
/** An order that could not go out this soon after the close is given up: the price has moved on. */
const LATE_MS = 30_000;
const LOST_MS = 5000;
/** A close short of the level counts only in a read this long after it, should the candle have come later than usual. */
const SURE_MS = 5000;

const prefix = () => `trade-ui:waiting:${net.current}:`;
const isWaiting = (o: Waiting | null): o is Waiting => !!o?.id && !!o.user && !!MS[o.interval] && Number.isFinite(o.level) && Number.isFinite(o.from) && Array.isArray(o.drafts) && o.drafts.length > 0;
function saved(id: string) {
  const o = load<Waiting | null>(prefix() + id, null);
  return isWaiting(o) ? o : null;
}
function readAll() {
  try {
    return Object.keys(localStorage).filter((k) => k.startsWith(prefix())).map((k) => saved(k.slice(prefix().length))).filter(isWaiting).sort((a, b) => b.t - a.t);
  } catch { return []; }
}
const all = $state({ list: [] as Waiting[] });
const refresh = () => void (all.list = readAll());

/** True once the browser holds exactly `o`: a full storage drops a write without an error. */
function write(o: Waiting) {
  save(prefix() + o.id, o);
  refresh();
  return JSON.stringify(saved(o.id)) === JSON.stringify(o);
}
function forget(id: string) {
  try { localStorage.removeItem(prefix() + id); } catch (e) { console.warn('storage: could not remove a waiting order', e); }
  refresh();
}
/** Another tab or a Cancel may have moved the order on since `o` was read. */
const same = (o: Waiting) => { const s = saved(o.id); return s?.state === o.state && s.from === o.from; };
const update = (o: Waiting, patch: Partial<Waiting>) => same(o) && write({ ...saved(o.id)!, ...patch });

export const buys = (o: Waiting) => o.drafts[0].isBuy;
export const closeAt = (o: Waiting) => barOffset(o.from, MS[o.interval]);
/** This account's, the finished ones that say why included. */
export const waitingRows = () => all.list.filter((o) => o.user === session.master);
export const waitingOrders = () => waitingRows().filter((o) => o.state === 'waiting');

export function arm(order: Pick<Waiting, 'coin' | 'drafts' | 'grouping' | 'interval' | 'above' | 'level'>) {
  signer();
  if (expiry() === null) throw new Error('No prices from Hyperliquid yet: try again in a moment');
  const what = JSON.stringify([order.coin, order.interval, order.above, order.level, order.drafts]);
  if (waitingOrders().some((o) => Date.now() - o.t < 2000 && JSON.stringify([o.coin, o.interval, o.above, o.level, o.drafts]) === what)) throw new Error('Already waiting: this order was just added');
  const o: Waiting = { ...order, id: newCloid(), user: session.master!, t: Date.now(), from: barStart(serverNow(), MS[order.interval]), state: 'waiting' };
  if (!write(o)) {
    forget(o.id);
    throw new Error('This browser would not store the order, so it is not waiting: free up site storage, then try again');
  }
  toast.info(`${titleOf(o)} waits for a ${ivLabel(o.interval)} close ${o.above ? 'above' : 'below'} ${pxOf(o, o.level)}. Keep this app open.`, sideOf(buys(o)));
}
const pxOf = (o: Waiting, px: number) => fmtPx(px, meta.byName.get(o.coin)?.szDecimals ?? 0, isSpot(o.coin));
const titleOf = (o: Waiting) => `${buys(o) ? 'Buy' : 'Sell'} ${o.drafts[0].sz} ${nameOf(o.coin)} at ${pxOf(o, o.drafts[0].px)}`;

/** Takes back what has not been sent, and says how many. */
export function dropWaiting(pick: (o: Waiting) => boolean): number {
  const gone = waitingOrders().filter((o) => pick(o) && same(o));
  gone.forEach((o) => forget(o.id));
  return gone.length;
}
/** A row's Cancel or Dismiss. */
export function removeWaiting(o: Waiting) {
  if (saved(o.id)?.state === 'sending') throw new Error('Already sent: cancel it in Open Orders');
  forget(o.id);
}
/** The key of `user` (of every account without one) is gone from this browser, so nothing can send these. */
export function forgetWaiting(user?: string) {
  const gone = readAll().filter((o) => !user || o.user === user);
  gone.forEach((o) => forget(o.id));
  const n = gone.filter((o) => o.state === 'waiting').length;
  if (n) toast.info(`${n} candle-close order${n > 1 ? 's' : ''} removed`);
}
/** One that only closes goes with the position it was seen to close, or it would close the coin's next one. */
function followPositions(pushed: boolean) {
  for (const o of waitingOrders()) {
    if (!o.drafts[0].reduceOnly || !inventory.dexStates.some((d) => d.dex === dexOf(o.coin))) continue;
    const szi = positionOf(o.coin)?.szi ?? 0;
    const closes = buys(o) ? szi < 0 : szi > 0;
    if (closes === !!o.held) continue;
    if (closes) update(o, { held: true });
    // Another tab may have seen a position this one has yet to hear of.
    else if (pushed && dropWaiting((x) => x.id === o.id)) toast.info(`${titleOf(o)}: candle-close order cancelled, its position is closed`, sideOf(buys(o)));
  }
}

function end(o: Waiting, state: 'failed' | 'missed', note: string) {
  if (!same(o)) return;
  // A full storage still lets a key go.
  if (!write({ ...o, state, note })) forget(o.id);
  toast.error(`${titleOf(o)}: ${note}`, sideOf(buys(o)));
}

function notReady(o: Waiting) {
  if (session.master !== o.user) return 'another account was in front';
  if (!session.holdsSigner || !session.agent) return session.readOnlyReason || 'trading was not enabled';
  if (!socket.live || expiry() === null) return 'there was no connection';
  if (ui.overlay === 'sweep' || sweep.busy) return 'Cancel All or Flatten was open';
  try { asset(o.coin); precheck(o.coin, o.drafts); } catch (e) { return (e as Error).message; }
  return '';
}

/** Marked as sent before it goes, so a reload in between can only ask about it, never send it twice. */
async function send(o: Waiting) {
  const sent: Waiting = { ...o, state: 'sending', until: expiry()! };
  if (!update(o, sent)) return false;
  try {
    const [entry, ...exits] = await place('candle', o.coin, o.drafts, o.grouping, o.id);
    // place() has told a refusal already, so the row only keeps it.
    if (entry.state === 'error') return update(sent, { state: 'failed', note: `not placed: ${entry.error ?? 'refused'}` }), true;
    if (unsettled(entry)) return true;
    const bad = exits.find((e) => e.state === 'error');
    if (bad) update(sent, { state: 'failed', note: `placed, but its ${(bad.exit ?? 'exit').toUpperCase()} was refused: ${bad.error ?? 'no reason given'}` });
    else forget(o.id);
  } catch (e) {
    end(sent, 'failed', `not placed: ${(e as Error).message}`);
  }
  return true;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Reads the candles closed since the last look. One past the level sends the order, or gives it up when it closed too long ago. */
async function judge(o: Waiting) {
  const step = MS[o.interval], now = lastHeard() - SETTLE_MS;
  const bars = await candleSnapshot(o.coin, o.interval, o.from, Math.max(Date.now(), serverNow()), orderInfo);
  const hit = bars.find((b) => b.time >= o.from && b.volume > 0 && barOffset(b.time, step) <= now && (o.above ? b.close > o.level : b.close < o.level));
  const sure = barStart(now, step) + SURE_MS - now;
  if (!hit) return sure > 0 ? pause(sure) : void update(o, { from: barStart(now, step) });
  const closed = barOffset(hit.time, step);
  let why = 'this app was not open or could not reach Hyperliquid in time';
  firing.n++;
  try {
    while (same(o) && serverNow() - closed <= LATE_MS) {
      why = notReady(o);
      if (!why && (await send(o))) return;
      why ||= 'this browser would not store it';
      await pause(250);
    }
  } finally { firing.n--; }
  end(o, 'missed', `the ${ivLabel(o.interval)} candle closed at ${pxOf(o, hit.close)}, but ${why}. Nothing was placed`);
}

/** Sent by a page that never heard the answer. */
async function lookUp(o: Waiting) {
  const r = await orderInfo<any>({ type: 'orderStatus', user: o.user, oid: o.id });
  const status = r?.order?.status;
  if (r?.status === 'unknownOid') return end(o, 'failed', 'not placed: Hyperliquid never got it');
  if (r?.status !== 'order') throw new Error('orderStatus returned an invalid status');
  if (/rejected$/i.test(status)) return end(o, 'failed', `not placed: ${status}`);
  if (!['open', 'filled', 'canceled'].includes(status)) return end(o, 'failed', `placed, then ended by Hyperliquid: ${status}`);
  if (same(o)) forget(o.id);
}

const running = new Set<string>();
function look() {
  const heard = lastHeard();
  // One that only closes goes first: after an entry the other way it would find nothing left to close.
  for (const o of [...waitingRows()].sort((a, b) => +b.drafts[0].reduceOnly - +a.drafts[0].reduceOnly)) {
    const work = o.state === 'waiting' && heard >= closeAt(o) + SETTLE_MS ? judge : o.state === 'sending' && heard > (o.until ?? 0) + LOST_MS ? lookUp : null;
    if (!work || running.has(o.id)) continue;
    running.add(o.id);
    work(o).catch(async (e) => {
      console.warn('waiting order: will look again', e);
      await pause(2000);
    }).finally(() => running.delete(o.id));
  }
}

export function startWaiting() {
  refresh();
  const follow = (e: StorageEvent) => { if (!e.key || e.key.startsWith(prefix())) refresh(); };
  addEventListener('storage', follow);
  let was: string | null = null;
  const stop = $effect.root(() => {
    const on = $derived(waitingRows().some((o) => o.state === 'waiting' || o.state === 'sending'));
    $effect(() => {
      if (!on) return;
      // A hidden tab's timers can run a minute late, its socket frames do not; BTC's quotes never stop.
      const timer = setInterval(look, 1000);
      const off = untrack(() => socket.subscribe({ type: 'bbo', coin: 'BTC' }, look));
      // Browsers do not freeze a hidden tab that holds a lock.
      const awake = new AbortController();
      navigator.locks?.request('trade-ui-waiting', { mode: 'shared' }, () => new Promise<void>((done) => awake.signal.addEventListener('abort', () => done()))).catch(() => {});
      return () => (clearInterval(timer), off(), awake.abort());
    });
    let judged = inventory.positions;
    $effect(() => {
      const { positions, loaded } = inventory;
      void waitingRows();
      if (!session.master || !loaded) return;
      untrack(() => followPositions(positions !== judged));
      judged = positions;
    });
    $effect(() => {
      const master = session.master;
      const left = was && was !== master ? untrack(() => all.list.filter((o) => o.user === was && o.state === 'waiting').length) : 0;
      if (left) toast.info(`${left} candle-close order${left > 1 ? 's' : ''} on ${accountName(was!)} will not be placed until you switch back`);
      was = master;
    });
  });
  return () => (stop(), removeEventListener('storage', follow));
}
