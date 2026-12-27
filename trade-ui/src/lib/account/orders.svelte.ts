import { applyOrderUpdate, ledger, seen, unsettled, type Entry } from '$lib/exchange/ledger.svelte';
import { emitter } from '$lib/util/emitter';
import { viewAddress } from '$lib/session/session.svelte';
import { filledSizeOf, type Fill } from './fills.svelte';
import { fed } from './inventory.svelte';
import { arr, num, str } from '$lib/util/parse';
import { dexOf } from '$lib/market/meta.svelte';

export interface OpenOrder {
  coin: string; side: 'B' | 'A'; limitPx: number; sz: number; origSz: number; origSzKnown?: boolean; oid: number; cloid?: string; timestamp: number;
  reduceOnly: boolean; isTrigger: boolean; triggerPx: number; orderType: string; tif: string | null; triggerCondition: string;
  /** Trigger prices of the TP and SL a resting entry carries until it fills, and their sizes. */
  tp?: number; sl?: number; tpSz?: number; slSz?: number;
}
/** `at` is when the feed last pushed. */
export const openOrders = new (class {
  // Raw: each push replaces the whole list, and an account may hold 1,000 orders.
  list = $state.raw<OpenOrder[]>([]);
  loaded = $state(false);
  at = $state(0);
})();

/** Orders acked as resting that the open-order feed does not list yet: acked since its last push (long ago while the socket is down), or in the last 2 s, as a push can come after an ack it was read before. */
export function unlisted(): Entry[] {
  const since = Math.min(openOrders.at, Date.now() - 2000);
  const fresh = ledger.entries.filter((e) => e.state === 'resting' && e.oid !== undefined && !cancelled.has(e.oid) && (e.movedAt ?? e.t) >= since);
  if (!fresh.length) return fresh;
  const known = new Set<number | string | undefined>(openOrders.list.flatMap((o) => (o.cloid ? [o.oid, o.cloid] : [o.oid])));
  return fresh.filter((e) => !known.has(e.oid) && !known.has(e.cloid));
}
/** The orders that hold a place in HL's limit, and those sent that may. */
export const openCount = () => ({ open: openOrders.list.length + unlisted().length, unsure: ledger.entries.filter((e) => unsettled(e) && !e.stale).length });

const openByOid = $derived(new Map(openOrders.list.map((o) => [o.oid, o])));
const placed = $derived.by(() => {
  const user = viewAddress();
  return new Map<number | string, Entry>(ledger.entries.filter((e) => e.user === user).reverse().map((e) => [e.oid ?? e.cloid, e]));
});

export function fillProgress(f: Fill) {
  const o = openByOid.get(f.oid), e = placed.get(f.oid) ?? placed.get(f.cloid ?? '');
  const order = o && o.coin === f.coin && o.side === f.side ? o : undefined;
  const entry = e && e.coin === f.coin && e.isBuy === (f.side === 'B') ? e : undefined;
  const total = (order?.origSzKnown && order.origSz > 0 && order.origSz >= order.sz ? order.origSz : undefined) ?? entry?.sz;
  if (!(total !== undefined && total > 0)) return null;
  const filled = Math.min(total, Math.max(filledSizeOf(f), entry?.filledSz ?? 0, order ? total - order.sz : 0));
  const remaining = Math.max(0, total - filled);
  const terminal = entry && (entry.state === 'filled' || entry.state === 'canceled' || entry.state === 'error');
  const working = !terminal && (!!order || entry?.state === 'resting' || (!!entry && unsettled(entry) && !entry.ioc));
  return { total, filled, remaining, working, partial: remaining > Math.max(1e-9, total * 1e-9) };
}

/** Never throws: an odd child must not drop the feed. */
function child(o: any, type: 'Take Profit' | 'Stop', field: 'triggerPx' | 'sz') {
  const n = Array.isArray(o.children) ? Number(o.children.find((c: any) => String(c?.orderType).startsWith(type))?.[field]) : NaN;
  return n > 0 && n < Infinity ? n : undefined;
}
const order = (o: any): OpenOrder => ({
  coin: str(o.coin, 'coin'), side: o.side === 'B' ? 'B' : 'A', limitPx: num(o.limitPx, 'limitPx'), sz: num(o.sz, 'sz'),
  origSz: num(o.origSz ?? o.sz, 'origSz'), origSzKnown: o.origSz != null, oid: num(o.oid, 'oid'), cloid: o.cloid ?? undefined, timestamp: num(o.timestamp, 'timestamp'),
  reduceOnly: !!o.reduceOnly, isTrigger: !!o.isTrigger, triggerPx: Number(o.triggerPx ?? 0), orderType: o.orderType ?? 'Limit', tif: o.tif ?? null,
  triggerCondition: o.triggerCondition ?? '', tp: child(o, 'Take Profit', 'triggerPx'), sl: child(o, 'Stop', 'triggerPx'), tpSz: child(o, 'Take Profit', 'sz'), slSz: child(o, 'Stop', 'sz')
});
/** The row already listed when nothing about it changed: a push lists every order again, and each new object would be drawn anew. */
function kept(o: any): OpenOrder {
  const now = order(o), was = openByOid.get(now.oid);
  return was && (Object.keys(now) as (keyof OpenOrder)[]).every((k) => Object.is(was[k], now[k])) ? was : now;
}
/** By type, never isTrigger: what a live row carries there is unknown. Not an SL: its trigger moves, and it can neither be moved nor edited. */
export const isTrailing = (o: { oid: number; orderType?: string }) => o.orderType === 'Trailing Stop Market';

// One part per feed: a single ALL_DEXS feed, or one per dex when HL refuses it. Each push replaces its own part.
const parts = new Map<string, OpenOrder[]>();
let feeds = 1;
/** Oids Hyperliquid said it cancelled: a list it sends seconds later can still hold them. */
const cancelled = new Set<number>();
export const isCancelled = (oid: number) => cancelled.has(oid);
export function dropOrders(oids: number[]) {
  for (const oid of oids) cancelled.add(oid);
  if (openOrders.list.some((o) => cancelled.has(o.oid))) openOrders.list = openOrders.list.filter((o) => !cancelled.has(o.oid));
}

export function resetOrders() {
  parts.clear();
  feeds = 1;
  Object.assign(openOrders, { list: [], loaded: false });
}
/** One feed per dex from here on. What is listed stays until each answers: the switch can come in the middle of an outage. */
export function splitOrders(dexes: string[]) {
  parts.clear();
  feeds = dexes.length;
  if (openOrders.loaded) for (const dex of dexes) parts.set(dex, openOrders.list.filter((o) => dexOf(o.coin) === dex));
  listOrders();
}

export function applyOpenOrders(d: any) {
  parts.set(feeds === 1 ? '' : String(d.dex ?? ''), arr<any>(d.orders, 'orders').map(kept));
  openOrders.at = Date.now();
  listOrders();
}
/** One dex read over REST; the others stay as they are. `at` stays too, so that an order on another dex is still known to be unlisted. */
export function mergeOpenOrders(dex: string, orders: any) {
  const [part, rows] = [feeds === 1 ? '' : dex, arr<any>(orders, 'orders').map(kept)];
  // No feed would ever take these rows away again.
  if (!parts.has(part)) return;
  parts.set(part, [...rows, ...(parts.get(part) ?? []).filter((o) => dexOf(o.coin) !== dex)]);
  listOrders();
}
function listOrders() {
  // By oid: a row listed twice would stop the tables from drawing.
  const list = [...new Map([...parts.values()].flat().filter((o) => !cancelled.has(o.oid)).map((o) => [o.oid, o])).values()];
  const same = list.length === openOrders.list.length && list.every((o, i) => o === openOrders.list[i]);
  Object.assign(openOrders, { ...(!same && { list }), loaded: parts.size >= feeds });
  seen(openOrders.list);
  fed();
}

export interface Lost { coin: string; isBuy: boolean; sz: number; oid: number; cloid?: string; type: string; status: string }
/** Resting orders Hyperliquid itself gave up: no margin, an open-interest cap, a stop refused at its trigger, or the rest of a stop or target that part-filled ('filled', `sz` unfilled). */
export const lostOrders = emitter<Lost[]>();
const LOST = /^(margin|openInterestCap)Canceled$|(?<!^reduceOnly)Rejected$/;

export function applyOrderUpdates(d: any[]) {
  const lost: Lost[] = [];
  for (const u of d) {
    const [status, oid, cloid] = [str(u.status, 'status'), num(u.order?.oid, 'oid'), u.order?.cloid ?? undefined];
    const listed = openByOid.get(oid);
    const cut = status === 'filled' && Number(u.order.sz) > 0 && !!listed?.reduceOnly && /^(Stop|Take|Trailing)/.test(listed.orderType);
    if (cut || LOST.test(status) && (listed || ledger.entries.some((e) => e.oid === oid && e.state === 'resting')))
      lost.push({ coin: u.order.coin, isBuy: u.order.side === 'B', sz: Number(u.order.sz), oid, cloid, type: listed?.orderType ?? 'Limit', status });
    applyOrderUpdate(cloid, status, oid, u.order);
  }
  if (lost.length) lostOrders.emit(lost);
  fed();
}
