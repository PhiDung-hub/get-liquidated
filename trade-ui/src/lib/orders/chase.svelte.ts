import { batchModifyAction, cancelByCloidAction, orderWire } from '$lib/exchange/actions';
import { ExchangeError, sendAction, statusError, unproven, type Signer, type Status } from '$lib/exchange/send';
import { applyOrderUpdate, applyStatuses, entryOf, ledger, markOwnCancel, newCloid, unsettled, waitAck } from '$lib/exchange/ledger.svelte';
import { signer, viewAddress } from '$lib/session/session.svelte';
import { age, expired, expiry } from '$lib/transport/clock';
import { orderInfo } from '$lib/transport/info';
import { socket } from '$lib/transport/ws.svelte';
import { asset, nameOf, quoteOf } from '$lib/market/meta.svelte';
import { market } from '$lib/market/market.svelte';
import { bbo, watchBbo } from '$lib/market/book.svelte';
import { filledSizeOf, fillEvents, fills } from '$lib/account/fills.svelte';
import { freeOf, nextFeed } from '$lib/account/inventory.svelte';
import { openOrders, type OpenOrder } from '$lib/account/orders.svelte';
import { MIN_NOTIONAL, roundPx, roundSz, tickSize } from '$lib/signing/wire';
import { settings } from '$lib/settings/settings.svelte';
import { sideOf, toast } from '$lib/ui/toast.svelte';
import { BENIGN_CANCEL, aggressorRef, cancelFailure, cancelIfLands, cancelOrders, closeRef, failure, freshRef, minLabel, moved, place, readable, replaced, spotGrowth, validate } from './execute';
import { grow, reprove, spotFree, unshown } from '$lib/account/spotPending';
import { limitDraft } from './limit';
import { marketDraft } from './market';

export interface Chase {
  id: string; coin: string; isBuy: boolean; sz: number; cap: number; deadline: number | null; onStop: 'rest' | 'market';
  reduceOnly: boolean; cloid: string; oids: number[]; filled: number; px: number; state: 'chasing' | 'stopping' | 'stopped'; reason: string;
  /** The size the live order was sent with. */
  live: number;
  /** The live order may differ from what orderStatus shows, so no market leg may size from it. */
  uncertain?: boolean;
  /** A flatten or cancel-all came: no market leg, and the live order goes too, as theirs may name one a modify in flight replaced. */
  abort?: boolean;
  /** The exchange answered 'success' to this chase's own cancel. */
  cleared?: boolean;
  /** When it became 'stopped'. */
  ended?: number;
  /** Stopped less than 10 s ago: a late fill may still have to cut the order it left. */
  watched?: boolean;
}
type Book = { bid: number; ask: number; time: number };
type OrderState = { status: string; sz: number; origSz: number; px: number; oid: number };
/** `net` is the socket's reconnect count when the order was last read, `seen` when `last` came; `left` is what the exchange last said an oid has open; `reading` while `op` only reads the order. */
type Runtime = { offs: (() => void)[]; op: Promise<unknown> | null; reading?: boolean; lastModify: number; last: Book; net: number; seen: number; left?: { oid: number; sz: number }; gaps: number; timer?: ReturnType<typeof setTimeout> };

export const chases = $state({ list: [] as Chase[] });
// The chase runtime and the ledger live in memory, so a reload or account switch would orphan their orders. A stale entry is no longer checked, so it no longer blocks.
export const busy = () => chases.list.some((c) => c.state !== 'stopped') || ledger.entries.some((x) => unsettled(x) && !x.stale);
/** Only a repriced order can still be too big, so only one of those keeps the signer after its chase stopped. */
export const cutting = () => chases.list.some((c) => c.watched && c.oids.length > 1 && !c.cleared && openOrders.list.some((o) => o.cloid === c.cloid));
const runtime = new Map<string, Runtime>();
const stops = new Map<string, Promise<void>>();
const belowMin = (coin: string) => `remainder below ${minLabel(coin)} minimum`;
const MODIFY_UNKNOWN = 'modify outcome unknown';
const PLACEMENT_UNKNOWN = 'placement unconfirmed';
// Stops that cancel whatever is live under the cloid.
const CANCELS = new Set(['cancelled', MODIFY_UNKNOWN, PLACEMENT_UNKNOWN]);

export const capFromPct = (isBuy: boolean, ref: number, pct: number) => ref * (1 + ((isBuy ? 1 : -1) * pct) / 100);
const beyondCap = (c: { isBuy: boolean; cap: number }, px: number) => (c.isBuy ? px > c.cap : px < c.cap);
const best = (c: { isBuy: boolean }, b: Book) => (c.isBuy ? b.bid : b.ask);
const throttleMs = () => Math.max(500, settings.chase.throttleMs || 2000);
// Subtracting a sum of fills leaves float noise that would floor a lot away.
const lots = (c: Chase, x: number) => roundSz(Number(x.toFixed(8)), asset(c.coin).szDecimals);
const remaining = (c: Chase) => lots(c, c.sz - c.filled);
/** Read once, off the reactive chase: every fill asks this of every chase of the session. */
const filledOf = (c: Chase) => {
  const { cloid } = c, oids = new Set(c.oids);
  return fills.list.reduce((s, f) => s + (f.cloid === cloid || oids.has(f.oid) ? f.sz : 0), 0);
};
/** A reprice is sized by the fills seen so far, so one that raced it leaves an order that would fill past the size asked. */
const excess = (c: Chase) => lots(c, c.live - filledSizeOf({ coin: c.coin, oid: c.oids.at(-1)! }) - Math.max(0, remaining(c))) > 0;
const marketsOnStop = (c: Chase, reason: string) =>
  c.onStop === 'market' && (reason === 'cap' || reason === 'timeout' || (reason === belowMin(c.coin) && c.reduceOnly));

async function readBook(coin: string): Promise<Book | null> {
  const r = await orderInfo<any>({ type: 'l2Book', coin }).catch(() => null);
  const px = (side: number) => Number(r?.levels?.[side]?.[0]?.px ?? 0);
  return r?.levels ? { bid: px(0), ask: px(1), time: Number(r.time) || Date.now() } : null;
}

/** HL sends no bbo on subscribe, only the next change, so the book is read beside it. */
const firstBbo = (coin: string) => {
  const cached = coin === market.coin && bbo.bid > 0 && bbo.ask > 0 && Date.now() - bbo.seen < 3000;
  if (cached) return Promise.resolve({ bid: bbo.bid, ask: bbo.ask, time: bbo.time });
  return new Promise<Book>((resolve, reject) => {
    const timer = setTimeout(() => (off(), reject(new Error(`no ${nameOf(coin)} book within 3s`))), 3000);
    const take = (b: Book | null) => {
      if (!(b && b.bid > 0 && b.ask > 0)) return;
      clearTimeout(timer);
      off();
      resolve(b);
    };
    const off = watchBbo(coin, take);
    void readBook(coin).then(take);
  });
};

async function orderState(oid: string | number): Promise<OrderState | null> {
  const r = await orderInfo<any>({ type: 'orderStatus', user: viewAddress(), oid }).catch(() => null);
  if (r?.status !== 'order') return null;
  const o = r.order.order;
  return { status: String(r.order.status), sz: Number(o.sz), origSz: Number(o.origSz), px: Number(o.limitPx), oid: Number(o.oid) };
}

/** By cloid first, which also finds an order a timed-out modify created. A closed record for some other oid is checked against the oid we last chased, so a stale record never leads to a second live order. */
async function chasedOrder(c: Chase): Promise<OrderState | null> {
  const byCloid = await orderState(c.cloid);
  const lastOid = c.oids.at(-1);
  if (!byCloid || byCloid.status === 'open' || byCloid.status === 'filled' || lastOid === undefined || byCloid.oid === lastOid) return byCloid;
  return orderState(lastOid);
}

/** Why an ALO at px for sz may not go out, or ''. validate() runs only inside place(), so modifies check here; HL rejects a resting order under $10 even when reduce-only. */
function blocked(c: Chase, px: number, sz: number): string {
  try {
    const d = limitDraft(c.coin, c.isBuy, px, sz, 'Alo', c.reduceOnly);
    if (d.px * d.sz < MIN_NOTIONAL) return belowMin(c.coin);
    validate(c.coin, [d]);
    return '';
  } catch (e) {
    return (e as Error).message;
  }
}

/** Places a fresh ALO; returns '' once it rests, else the stop reason. */
async function placeResting(c: Chase, px: number, sz: number): Promise<string> {
  if (c.state !== 'chasing' || c.abort) return c.reason || 'stopped';
  const [sent] = await place('chase', c.coin, [limitDraft(c.coin, c.isBuy, px, sz, 'Alo', c.reduceOnly)]);
  c.cloid = sent.cloid;
  // An unconfirmed placement stops and cancels by cloid; it must never start chasing or resend.
  const e = sent.state === 'pending' ? await waitAck(sent.cloid, 20_000).catch(() => sent) : sent;
  if (e.oid !== undefined) c.oids.push(e.oid);
  c.px = e.px;
  c.live = e.sz;
  c.filled = filledOf(c);
  if (e.state === 'resting') return '';
  if (e.state === 'unknown' || e.state === 'pending') return (c.uncertain = true), PLACEMENT_UNKNOWN;
  return e.state === 'filled' ? 'filled' : `placement ${e.state}: ${readable(c.coin, e.error ?? 'no detail')}`;
}

export async function startChase(p: { coin: string; isBuy: boolean; sz: number; cap: number; timeoutSec: number; onStop: 'rest' | 'market'; reduceOnly: boolean }): Promise<Chase> {
  if (!(p.cap > 0)) throw new Error(`invalid chase cap ${p.cap}`);
  // Listed before the book wait, so a flatten or cancel-all during it stops this chase too.
  chases.list = [...chases.list, {
    id: newCloid(), coin: p.coin, isBuy: p.isBuy, sz: p.sz, cap: p.cap, onStop: p.onStop, reduceOnly: p.reduceOnly,
    deadline: p.timeoutSec > 0 ? Date.now() + p.timeoutSec * 1000 : null, cloid: '', oids: [], filled: 0, px: 0, live: 0, state: 'chasing', reason: ''
  }];
  const c = chases.list[chases.list.length - 1];
  const rt: Runtime = { offs: [], op: null, lastModify: Date.now(), last: { bid: 0, ask: 0, time: 0 }, net: socket.reconnects, seen: socket.reconnects, gaps: socket.gaps };
  runtime.set(c.id, rt);
  const op = firstPlacement(c, rt);
  rt.op = op;
  let why: string;
  try {
    why = await op;
  } catch (e) {
    await stopChase(c.id, (e as Error).message);
    throw e;
  } finally {
    rt.op = null;
  }
  if (why) await stopChase(c.id, why);
  if (c.state === 'chasing') watch(c, rt);
  return c;
}

async function firstPx(c: Chase, rt: Runtime): Promise<number> {
  rt.last = await firstBbo(c.coin);
  const px = best(c, rt.last);
  if (beyondCap(c, px)) throw new Error(`best ${px} is already beyond cap ${c.cap}`);
  rt.lastModify = Date.now();
  return px;
}

/** Refused as post-only because the price moved on the way, nothing rests: it is placed again at the new best, a few times at most as x and Alt+B/S wait for it. */
const crossed = (why: string) => /^placement error: .*immediately matched/i.test(why);
const PLACEMENTS = 4;

async function firstPlacement(c: Chase, rt: Runtime): Promise<string> {
  let was = 0, why = '';
  for (let n = 0; n < PLACEMENTS; n++) {
    const px = await firstPx(c, rt);
    if (px === was) break;
    why = await placeResting(c, (was = px), c.sz);
    if (!crossed(why)) break;
  }
  return why;
}

function watch(c: Chase, rt: Runtime) {
  rt.offs.push(() => clearTimeout(rt.timer));
  rt.offs.push(watchBbo(c.coin, (x) => quoted(c, rt, x), () => void requote(c, rt)));
  if (c.deadline) {
    const t = setTimeout(() => expire(c), c.deadline - Date.now());
    rt.offs.push(() => clearTimeout(t));
  }
  const onHidden = () => void (document.hidden && stopChase(c.id, 'tab hidden'));
  document.addEventListener('visibilitychange', onHidden);
  rt.offs.push(() => document.removeEventListener('visibilitychange', onHidden));
  onHidden();
  // The book moved on while the first order was being acknowledged, and only a further change is pushed.
  if (rt.net === socket.reconnects && c.coin === market.coin && bbo.bid > 0 && bbo.ask > 0) quoted(c, rt, { bid: bbo.bid, ask: bbo.ask, time: bbo.time });
  else void requote(c, rt);
}

const quoted = (c: Chase, rt: Runtime, x: Book) => ((rt.last = x), (rt.seen = socket.reconnects), onBbo(c, rt));

/** After a reconnect the book is read, unless a quote comes first. */
async function requote(c: Chase, rt: Runtime) {
  const net = socket.reconnects;
  while (c.state === 'chasing' && rt.seen !== net && socket.reconnects === net) {
    const b = await readBook(c.coin);
    if (rt.seen === net || socket.reconnects !== net) return;
    if (b) return quoted(c, rt, b);
    await new Promise((done) => setTimeout(done, 2000));
  }
}

/** Timers stop while the computer sleeps, and a market leg must not go out hours late at whatever the price is by then. */
function expire(c: Chase) {
  const asleep = Date.now() - c.deadline! > 5000;
  void stopChase(c.id, !asleep ? 'timeout' : `timed out while asleep${c.onStop === 'market' ? ', market leg skipped' : ''}`);
}

/** HL pushes bbo only on change: a move swallowed by the throttle or an in-flight modify is re-checked from rt.last, not left waiting for a push. */
function recheck(c: Chase, rt: Runtime, ms: number) {
  if (rt.timer || c.state !== 'chasing') return;
  rt.timer = setTimeout(() => ((rt.timer = undefined), onBbo(c, rt)), ms);
}

// A modify's own cancel names the previous oid, so 'canceled' on the oid we chase is someone else's cancel.
function cancelledElsewhere(c: Chase) {
  const e = entryOf(c.cloid);
  return e?.state === 'canceled' && e.oid !== undefined && e.oid === c.oids.at(-1);
}

/** A cap passed during a sleep or a long outage is like a timeout then: the market order would go out late, at whatever the price is by now. */
const capped = (c: Chase, rt: Runtime) => void stopChase(c.id, c.onStop === 'market' && rt.gaps !== socket.gaps ? 'cap passed while asleep or offline, market leg skipped' : 'cap');

/** HL never replays an order update missed while the socket was down, so the order is read once after a reconnect. */
function reread(c: Chase, rt: Runtime) {
  if (rt.op) return;
  rt.net = socket.reconnects;
  rt.reading = true;
  rt.op = chasedOrder(c)
    .then((o) => o && ((rt.left = o), applyOrderUpdate(c.cloid, o.status, o.oid, o)))
    .finally(() => ((rt.op = null), (rt.reading = false), onBbo(c, rt)));
}

function onBbo(c: Chase, rt: Runtime) {
  const target = best(c, rt.last);
  if (c.state !== 'chasing' || !(target > 0)) return;
  if (c.deadline && Date.now() >= c.deadline) return expire(c);
  // The price and the feeds are from before the drop until the first quote after it.
  if (socket.state !== 'open' || rt.seen !== socket.reconnects) return;
  if (rt.net !== socket.reconnects) return reread(c, rt);
  if (beyondCap(c, target)) return capped(c, rt);
  // One sent before a sleep can still be waiting to be read after it.
  if (age(rt.last.time) < 60_000) rt.gaps = socket.gaps;
  if (rt.op) return;
  if (cancelledElsewhere(c)) return void stopChase(c.id, 'cancelled elsewhere');
  const a = asset(c.coin);
  if (Math.abs(target - c.px) < tickSize(c.px, a) / 2 && !excess(c)) return;
  const wait = rt.lastModify + throttleMs() - Date.now();
  if (wait > 0) return recheck(c, rt, wait);
  rt.lastModify = Date.now();
  rt.op = modify(c, rt, roundPx(target, a, c.isBuy))
    .catch((e: Error) => void stopChase(c.id, e.message))
    .finally(() => ((rt.op = null), onBbo(c, rt)));
}

async function modify(c: Chase, rt: Runtime, px: number) {
  let s: Signer;
  try {
    s = signer();
  } catch {
    return void stopChase(c.id, 'signer lost');
  }
  // The fill feed can lag; the exchange's open size for this cloid caps the modify.
  const open = openOrders.list.find((o) => o.cloid === c.cloid);
  const sz = Math.min(remaining(c), open?.sz ?? Infinity, rt.left?.oid === c.oids.at(-1) ? rt.left!.sz : Infinity);
  if (!(sz > 0)) return void stopChase(c.id, 'filled');
  const short = spotGrowth({ coin: c.coin, side: c.isBuy ? 'B' : 'A', limitPx: c.px, sz }, px, sz);
  if (short && unshown(c.cloid)) return;
  const why = blocked(c, px, sz) || short;
  if (why) return void stopChase(c.id, why);
  const wire = orderWire({ asset: asset(c.coin).index, isBuy: c.isBuy, px, sz, reduceOnly: c.reduceOnly, type: { tif: 'Alo' }, cloid: c.cloid });
  const done = grow(c.coin, c.isBuy, { cloid: c.cloid, oid: c.oids.at(-1), px: c.px, sz }, px, sz);
  const until = expiry();
  try {
    const [st] = await sendAction(s, batchModifyAction([{ oid: c.cloid, order: wire }]));
    if (typeof st === 'object' && 'resting' in st) return void (done(st.resting.oid), reprove(), adopt(c, { px, origSz: sz, oid: st.resting.oid }), excess(c) && (rt.lastModify = 0));
    if (typeof st === 'object' && 'filled' in st) return void (done(st.filled.oid), reprove(), stopChase(c.id, 'filled'));
    const err = statusError(st);
    if (err) done(false);
    await (err ? resync(c, rt, err) : unsure(c, rt, until));
  } catch (e) {
    const refused = e instanceof ExchangeError && e.layer === 'status';
    if (refused) done(false);
    if (refused && (e as ExchangeError).possibleSigFault) return void stopChase(c.id, failure(e));
    await (refused ? resync(c, rt, (e as Error).message) : unsure(c, rt, until));
  }
}

const adopt = (c: Chase, o: Pick<OrderState, 'px' | 'origSz' | 'oid'>) => void (moved(c.oids.at(-1), o.oid), (c.px = o.px), (c.live = o.origSz), c.oids.includes(o.oid) || c.oids.push(o.oid));

/** Told to the ledger too, so the close keys know of the position before the feeds show it. */
function filled(c: Chase, o: OrderState) {
  applyOrderUpdate(c.cloid, o.status, o.oid, o);
  void stopChase(c.id, 'filled');
}

/** After a definite rejection the modify placed nothing new, but its cancel half may have run. Ask, never resend blind. */
async function resync(c: Chase, rt: Runtime, why: string) {
  const o = await chasedOrder(c);
  if (!o) return void stopChase(c.id, `lost track of order: ${why}`);
  if (o.status === 'filled') return filled(c, o);
  if (o.status === 'open') return (rt.left = o), adopt(c, o);
  if (/cannot modify/i.test(why)) return void stopChase(c.id, 'cancelled elsewhere');
  if (c.state === 'chasing') await replace(c, rt, why, o.sz);
}

/** A stop that cancels first: the cancel also ends a modify still on its way. */
const cancelsFirst = (c: Chase) => c.abort || (c.state !== 'chasing' && (CANCELS.has(c.reason) || marketsOnStop(c, c.reason)));
/** A modify that may have landed can rest under an oid orderStatus by cloid does not show, so never re-place beside it. While the old order is open the modify can still run: only a read begun after it expired is the last word. A cancel need not wait for these reads. */
async function unsure(c: Chase, rt: Runtime, until: number | null) {
  const [was, since] = [c.oids.at(-1), performance.now()];
  const past = (ms: number) => performance.now() - since > ms;
  rt.reading = true;
  try {
    for (;;) {
      const final = cancelsFirst(c) || past(20_000) || (until === null ? past(7000) : expired(until, socket.state === 'open'));
      const reached = socket.live;
      const o = await orderState(c.cloid);
      if (o?.status === 'filled') return filled(c, o);
      if (o?.status === 'open' && (final || o.oid !== was)) return (rt.left = o), adopt(c, o);
      // With the connection down a failed read says nothing, and a cancel would be lost too.
      if ((final && (o || reached || cancelsFirst(c))) || (o && o.status !== 'open')) break;
      await new Promise((r) => setTimeout(r, final ? 2000 : 500));
    }
  } finally {
    rt.reading = false;
  }
  c.uncertain = true;
  void stopChase(c.id, MODIFY_UNKNOWN);
}

async function replace(c: Chase, rt: Runtime, why: string, unfilled: number, n = 1): Promise<void> {
  if (!(rt.last.bid > 0 && rt.last.ask > 0)) return void stopChase(c.id, `no book to re-place after: ${why}`);
  const px = best(c, rt.last);
  if (beyondCap(c, px)) return capped(c, rt);
  // Our fill feed can lag the exchange's own record; size from whichever says less is left.
  const sz = Math.min(remaining(c), unfilled);
  const blockedWhy = blocked(c, px, sz);
  if (blockedWhy) return void stopChase(c.id, blockedWhy);
  const reason = await placeResting(c, px, sz).catch((e: Error) => e.message);
  if (n < PLACEMENTS && crossed(reason) && best(c, rt.last) !== px) return replace(c, rt, why, unfilled, n + 1);
  if (reason) void stopChase(c.id, reason === 'filled' || reason === PLACEMENT_UNKNOWN ? reason : `re-place failed after ${why}: ${reason}`);
}

/** The user moved or resized the order a stop left resting, here or on another device: its size is theirs. */
const edited = (c: Chase) => replaced(c.oids.at(-1)!) || fills.list.some((f) => f.cloid === c.cloid && !c.oids.includes(f.oid));

function onFills(c: Chase) {
  c.filled = filledOf(c);
  if (c.state === 'chasing' && remaining(c) <= 0) return void stopChase(c.id, 'filled');
  const rt = runtime.get(c.id);
  if (!rt || !excess(c)) return;
  // The order is now known to be too big: one resize goes out without waiting for the throttle.
  rt.lastModify = 0;
  if (c.state === 'chasing') return onBbo(c, rt);
  if (c.state === 'stopped' && !c.cleared && openOrders.list.some((o) => o.cloid === c.cloid && c.oids.includes(o.oid)) && !edited(c)) void ending(c, () => trim(c, rt));
}
// Stopped ones too: the fill can come after the update that stopped the chase.
fillEvents.on(() => chases.list.forEach(onFills));

const named = (c: Chase) => `chase ${c.isBuy ? 'buy' : 'sell'} ${nameOf(c.coin)}`;

/** Always sends: after a modify the ledger state of a chase cloid is not authoritative. True once the exchange answered, so nothing rests under the cloid. `quiet` when another follows. */
async function cancelOwn(c: Chase, quiet = false): Promise<boolean> {
  if (!c.cloid) return false;
  const e = entryOf(c.cloid), landing = !!e && unsettled(e);
  markOwnCancel([c.cloid], true);
  try {
    const [st] = await sendAction(signer(), cancelByCloidAction([{ asset: asset(c.coin).index, cloid: c.cloid }]));
    if (statusError(st)) markOwnCancel([c.cloid], false);
    // An error answer proves nothing about an unconfirmed order: reconcile settles it.
    applyStatuses([c.cloid], [statusError(st) ? undefined : st] as Status[]);
    if (st === 'success') c.cleared = true;
    const err = statusError(st);
    // The order can come to rest behind its own cancel, before that is answered.
    if (err && BENIGN_CANCEL.test(err) && landing && e.state === 'resting') return cancelOwn(c, quiet);
    if (err && BENIGN_CANCEL.test(err)) cancelIfLands(c.coin, [c.cloid]);
    else if (err && !quiet) toast.error(`${named(c)} cancel: ${err}`, sideOf(c.isBuy));
    return st !== undefined;
  } catch (e) {
    if (!unproven(e)) markOwnCancel([c.cloid], false);
    if (!quiet) toast.error(`${named(c)} ${cancelFailure(e)}`, sideOf(c.isBuy));
    return false;
  }
}

/** What a chase's orders had filled beyond what the feed shows by now. */
const unseen = (c: Chase, olds: (OrderState | null)[]) => olds.reduce((t, o) => t + (o && o.status !== 'open' ? Math.max(0, o.origSz - o.sz - filledSizeOf({ coin: c.coin, oid: o.oid })) : 0), 0);

/** The market orders chases ended with: several can end at once on one coin, and none is the trader's newer order. */
const rests = new Set<string>();

/** Markets only what the exchange confirms is no longer resting, so a cancel that did not land never doubles the position. */
async function marketRest(c: Chase) {
  if (c.uncertain) return void (await cancelOwn(c), toast.error(`${named(c)}: order state unconfirmed, market leg skipped`, sideOf(c.isBuy)));
  if (!c.reduceOnly && remaining(c) * c.px < MIN_NOTIONAL) {
    const gone = excess(c) && (await cancelOwn(c));
    return toast.error(`${named(c)}: ${belowMin(c.coin)}, order ${gone ? 'cancelled' : 'left resting'}`, sideOf(c.isBuy));
  }
  const quote = quoteOf(c.coin), before = freeOf(quote);
  const newest = () => ledger.entries.find((e) => e.coin === c.coin && !rests.has(e.group))?.group;
  const since = Date.now(), last = newest();
  // orderStatus can show a stale record beside a modified order it does not list; only a cancel answer proves the cloid is clear.
  const cleared = await cancelOwn(c);
  // Off the chart coin the price read runs beside orderStatus; the size still comes only from orderStatus.
  const price = () => (c.reduceOnly ? closeRef : aggressorRef)(c.coin, c.isBuy);
  let early = cleared && freshRef(c.coin, c.isBuy) === undefined ? price() : null;
  early?.catch(() => {});
  // Beside it the orders it replaced in the last 5 s or more: HL can report a fill that late.
  const read = () => Promise.all([chasedOrder(c), ...c.oids.slice(-12, -1).map(orderState)]);
  let [o, ...olds] = cleared ? await read() : [null];
  // The order is gone, so one refused or early read must not leave the rest unsent; the price is then read again too.
  if (c.cleared && !c.abort && (!o || o.status === 'open')) toast.error(`${named(c)}: order cancelled, reading what filled before the rest goes to market. Stop it in Open orders`, sideOf(c.isBuy));
  for (; c.cleared && (!o || o.status === 'open') && !c.abort && Date.now() - since < 8000; early = null) {
    await new Promise((r) => setTimeout(r, 1000));
    [o, ...olds] = await read();
  }
  if (c.abort) return;
  if (!o || o.status === 'open') return toast.error(`${named(c)}: ${c.cleared ? 'order cancelled, but its fills could not be read: rest not sent. Check Positions' : 'cancel not confirmed, market leg skipped'}`, sideOf(c.isBuy));
  if (o.status !== 'filled' && !c.cleared) return toast.error(`${named(c)}: order was already cancelled, market leg skipped`, sideOf(c.isBuy));
  const sz = o.status === 'filled' ? 0 : Math.min(lots(c, remaining(c) - unseen(c, [...olds, o])), o.sz);
  if (!(sz > 0)) return;
  const ref = await (early ?? price()).catch((e) => { throw new Error(`order cancelled, rest not sent: ${(e as Error).message}`); });
  const d = marketDraft(c.coin, c.isBuy, sz, ref, { slippage: settings.market.slippage, reduceOnly: c.reduceOnly });
  // On spot the balance still shows the cancelled order's hold until the next push.
  const held = () => spotGrowth({ coin: c.coin, side: c.isBuy ? 'B' : 'A', limitPx: 0, sz: 0 }, d.px, sz);
  // A buy of the whole balance never fits at the market price, so its wait ends once the hold is back and its own order no longer counted, and it buys what that covers.
  const back = () => c.isBuy && !unshown(c.cloid) && freeOf(quote) - before > (c.px * o.sz) / 2;
  for (const end = Date.now() + 3000; !c.abort && Date.now() < end && held() && !back(); ) await Promise.race([nextFeed(), new Promise((r) => setTimeout(r, 100))]);
  if (c.abort) return;
  // Late, as after a sleep, or beside a newer order, the rest is no longer what was asked for.
  const why = Date.now() - since > 15_000 ? 'too much time passed' : newest() !== last ? `another ${nameOf(c.coin)} order was placed meanwhile` : '';
  if (why) return toast.error(`${named(c)}: order cancelled, rest not sent: ${why}. Check Positions`, sideOf(c.isBuy));
  // Under half, the hold is not back: the whole size is then refused, saying what is free.
  const fit = c.isBuy && held() ? roundSz(Math.max(0, spotFree(quote)) / d.px, asset(c.coin).szDecimals) : sz;
  const sent = place('market', c.coin, [{ ...d, sz: fit < sz / 2 ? sz : fit }]);
  // place() has already listed it.
  const own = newest();
  if (own && own !== last) rests.add(own);
  await sent;
}

/** 'stopping' while `work` runs, so a cancel-all reaches the chase and waits for it. */
function ending(c: Chase, work: () => Promise<void>): Promise<void> {
  c.state = 'stopping';
  const done = work().finally(() => ((c.state = 'stopped'), (c.ended = Date.now()), stops.delete(c.id)));
  stops.set(c.id, done);
  return done;
}

/** Cancels beside an unanswered reprice, which keeps the cloid, so this reaches whichever order is live. */
const cancelEarly = (c: Chase, rt?: Runtime) => (rt?.op && !rt.reading && c.cloid && !c.cleared ? cancelOwn(c, true) : undefined);

/** Marks the chase stopping and tears it down at once; the promise settles after its cleanup. `abort` vetoes a market leg still to come, also on a chase already stopping. `now` cancels beside an unanswered reprice; off when the caller cancels the order itself. */
export function stopChase(id: string, reason: string, abort = false, now = abort): Promise<void> {
  const c = chases.list.find((x) => x.id === id);
  if (!c) return Promise.resolve();
  if (abort) c.abort = true;
  const rt = runtime.get(id);
  if (c.state !== 'chasing') return void (now && c.state === 'stopping' && cancelEarly(c, rt)), stops.get(id) ?? Promise.resolve();
  c.reason = reason;
  // HL can hold a fill back for some 5 s, so one that raced the last reprice can show after the stop.
  c.watched = true;
  setTimeout(() => (runtime.delete(id), (c.watched = false)), 10_000);
  rt?.offs.forEach((off) => off());
  return ending(c, () => cleanup(c, rt, reason, now));
}

/** An order a stop leaves resting is cut to what is left, again if a fill raced the cut, else cancelled. */
async function trim(c: Chase, rt: Runtime) {
  for (let was: number | undefined; excess(c) && was !== c.oids.at(-1) && !c.abort && !c.uncertain && !blocked(c, c.px, remaining(c)); ) {
    was = c.oids.at(-1);
    await modify(c, rt, c.px);
  }
  if (c.abort || c.uncertain || excess(c)) await cancelOwn(c);
}

async function cleanup(c: Chase, rt: Runtime | undefined, reason: string, now: boolean) {
  const early = now ? cancelEarly(c, rt) : undefined;
  // Let an in-flight placement or modify land first, so c.cloid names the order that is actually live.
  if (!(rt?.reading && CANCELS.has(reason))) await rt?.op?.catch(() => {});
  if (early) await early;
  if (reason !== 'filled' && reason !== 'cancelled') toast.error(`${named(c)} stopped: ${reason}`, sideOf(c.isBuy));
  try {
    if (CANCELS.has(reason) || c.abort || (reason === 'filled' && excess(c))) c.cleared || (await cancelOwn(c));
    else if (marketsOnStop(c, reason) && cancelledElsewhere(c)) toast.error(`${named(c)}: cancelled elsewhere, market leg skipped`, sideOf(c.isBuy));
    else if (marketsOnStop(c, reason)) await marketRest(c);
    else if (rt && reason !== 'cancelled elsewhere' && excess(c)) await trim(c, rt);
  } catch (e) {
    toast.error(`${named(c)}: ${(e as Error).message}`, sideOf(c.isBuy));
  }
}

/** The live chase behind a chase-kind order. c.cloid is set only after place() returns; the ledger knows a chase cloid from before it is sent. */
export function chaseOwning(coin: string, isBuy: boolean, cloid: string): Chase | undefined {
  const owner = chases.list.find((c) => c.cloid === cloid);
  if (owner || entryOf(cloid)?.kind !== 'chase') return owner?.state === 'chasing' ? owner : undefined;
  // Only chases still in their placement window; a stopped 'rest' chase leaves a chase-kind order behind.
  const placing = chases.list.filter((c) => c.state === 'chasing' && c.coin === coin && c.isBuy === isBuy && !openOrders.list.some((x) => x.cloid === c.cloid));
  return placing.length === 1 ? placing[0] : undefined;
}

/** The chase still working an order: a running one would re-place it, and a stopping one can be cutting it to a new oid or about to send its rest to market. */
export const chaseHolding = (coin: string, isBuy: boolean, cloid: string) => chaseOwning(coin, isBuy, cloid) ?? chases.list.find((x) => x.state === 'stopping' && x.cloid === cloid);

/** One open order's Cancel, left to the chase that holds it. True when the exchange confirmed it. */
export async function cancelOpenOrder(o: OpenOrder): Promise<boolean> {
  const c = o.cloid ? chaseHolding(o.coin, o.side === 'B', o.cloid) : undefined;
  if (c) return stopChase(c.id, 'cancelled', true).then(() => !!c.cleared);
  const r = await cancelOrders([o]);
  return r.n > 0 && !r.error;
}
