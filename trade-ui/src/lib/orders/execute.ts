import { orderAction, orderWire, cancelAction, cancelByCloidAction, batchModifyAction, trailingStopAction, updateLeverageAction, updateIsolatedMarginAction, type Grouping, type Retracement, type Tif } from '$lib/exchange/actions';
import { BATCH, UNCONFIRMED, batches, sendAction, sendCancels, ExchangeError, statusError, unproven, type Signer, type Status } from '$lib/exchange/send';
import { applyStatuses, changed, entryOf, ledger, markError, markOwnCancel, markUnknown, newCloid, notFound, track, unsettled, waitAck, type Entry, type OrderKind } from '$lib/exchange/ledger.svelte';
import { accountName, onAccount, refreshAgentExpiry, session, signer, viewAddress } from '$lib/session/session.svelte';
import { asset, dexOf, isSpot, kindOf, listed, meta, nameOf, noPosition, quoteOf } from '$lib/market/meta.svelte';
import { market } from '$lib/market/market.svelte';
import { bbo } from '$lib/market/book.svelte';
import { LAST_ANSWER_MS } from '$lib/transport/clock';
import { orderInfo } from '$lib/transport/info';
import { TransportError, noAnswer, socket } from '$lib/transport/ws.svelte';
import { inventory, positionOf } from '$lib/account/inventory.svelte';
import { filledSizeOf, fillEvents, fills } from '$lib/account/fills.svelte';
import { dropOrders, isCancelled, isTrailing, openCount, openOrders, unlisted, type OpenOrder } from '$lib/account/orders.svelte';
import { grow, near, reprove, spotFree } from '$lib/account/spotPending';
import { settings, type Sizing } from '$lib/settings/settings.svelte';
import { MAX_OPEN, MAX_SCALE, MIN_NOTIONAL, roundSz, tickSize } from '$lib/signing/wire';
import { fmtIn, fmtNum, fmtPx, fmtSz } from '$lib/util/format';
import { arr, num, str } from '$lib/util/parse';
import { ui } from '$lib/ui/state.svelte';
import { sideOf, toast } from '$lib/ui/toast.svelte';
import { markOf, maxSize } from './size';
import { marketDraft, type Draft } from './market';
import { limitDraft, bestPx } from './limit';
import { tpslDrafts } from './tpsl';
import { triggerDraft } from './trigger';
import { chases } from './chase.svelte';
import { sweep } from './sweep.svelte';
import { closing, ticket } from './ticket.svelte';

const isLimit = (d: Draft): d is Draft & { type: { tif: string } } => 'tif' in d.type;
const side = (isBuy: boolean) => (isBuy ? 'BUY' : 'SELL');
// Without an account there is nothing to load, and signing refuses anyway.
const unloaded = (loaded: boolean) => !!viewAddress() && !loaded;

export function assertOrdersLoaded() {
  if (unloaded(openOrders.loaded)) throw new Error('open orders not loaded yet');
}

export function assertPositionsLoaded() {
  if (unloaded(inventory.loaded)) throw new Error('positions not loaded yet');
}

export function assertSpotLoaded() {
  if (unloaded(inventory.spotLoaded)) throw new Error('spot balances not loaded yet');
}

export const REDUCE_SPOT = 'Reduce Only is for perp positions: spot has none';
export const TRIGGER_SPOT = 'Stop/Take and TP/SL are perps-only here';
export function assertPerp(coin: string) {
  if (isSpot(coin)) throw new Error(`${nameOf(coin)} is spot: no position to close — sell from the ticket`);
}
/** What an order is paid in: USDC on perps, the quote on spot. HL's minimum is 10 of it. */
export const quoteIn = (coin: string) => (isSpot(coin) ? quoteOf(coin) : 'USDC');
/** A value under the minimum, cut to cents so it never reads as the minimum itself. */
export const underMin = (coin: string, value: number) => fmtIn(Math.floor(value * 100 + 1e-6) / 100, quoteIn(coin));
export const minLabel = (coin: string) => (quoteIn(coin) === 'USDC' ? `$${MIN_NOTIONAL}` : `${MIN_NOTIONAL} ${quoteIn(coin)}`);

/** Why a ladder of `n` would leave no room for closes, or ''. Three or fewer may be a bracket, and an account already past HL's base limit has a higher one: a small ladder there is left to HL. */
export function overRoom(n: number): string {
  if (n <= 3) return '';
  const { open, unsure } = openCount();
  if (n <= BATCH && open + unsure >= MAX_OPEN) return '';
  const room = Math.max(0, MAX_SCALE - open - unsure);
  return n > room ? `only ${room} more orders fit: ${MAX_OPEN - MAX_SCALE} of Hyperliquid's ${MAX_OPEN} stay free for closes and stops${unsure ? `, and ${unsure} just sent are unconfirmed` : ''}` : '';
}

/** Every order path (place, moveOrder, the chase's checks) comes through here, so spot refusals live here too. */
export function validate(coin: string, drafts: Draft[]) {
  if (!drafts.length) throw new Error('nothing to place');
  const spot = isSpot(coin);
  if (spot && drafts.some((d) => d.reduceOnly)) throw new Error(REDUCE_SPOT);
  if (spot && drafts.some((d) => 'trigger' in d.type)) throw new Error(TRIGGER_SPOT);
  drafts.forEach((d, i) => {
    const tag = drafts.length > 1 ? ` (order ${i + 1})` : '';
    if (!(d.sz > 0)) throw new Error(`size rounds to 0${tag}`);
    if (!d.reduceOnly && d.px * d.sz < MIN_NOTIONAL) throw new Error(`below ${minLabel(coin)} minimum${tag}: ${underMin(coin, d.px * d.sz)}`);
  });
  if (drafts.length > BATCH) assertOrdersLoaded();
  const over = overRoom(drafts.length);
  if (over) throw new Error(over);
  const tifs = new Set(drafts.filter(isLimit).map((d) => d.type.tif));
  if (tifs.has('Alo') && tifs.size > 1) throw new Error('ALO orders are never batched with IOC/GTC');
  if (spot) return assertSpotLoaded();
  // Reduce-only drafts never add exposure; a trigger entry that is not reduce-only opens it like a limit.
  const opening = drafts.filter((d) => !d.reduceOnly);
  if (opening.length) assertPositionsLoaded();
  const szi = positionOf(coin)?.szi ?? 0;
  // HL lets a market order through to its own cap check; a resting or limit-trigger order that adds exposure is refused here, as HL's UI does.
  const resting = (d: Draft) => ('tif' in d.type ? d.type.tif !== 'Ioc' : !d.type.trigger.isMarket);
  // Summed over the batch: orders that each fit inside the position can still flip it together. A float sum of an exact ladder can land a hair over.
  const placed = opening.filter(resting);
  const increases = placed.some((d) => Math.sign(szi) !== (d.isBuy ? -1 : 1)) || placed.reduce((s, d) => s + d.sz, 0) > Math.abs(szi) * (1 + 1e-12);
  if (meta.capped.has(coin) && increases) throw new Error(`${coin} is at open-interest cap: only reduce-only orders`);
}

const CAP_REJECTS: [RegExp, (coin: string) => string][] = [
  [/open interest is capped/i, (c) => `${c} is at its open-interest cap: only orders that reduce a position are accepted`],
  [/more aggressive than oracle while at open interest cap/i, (c) => `${c} is at its open-interest cap: the price may not be more aggressive than the oracle`],
  [/open interest too quickly/i, (c) => `${c} open interest is rising too fast: try again shortly`]
];
/** HL's open-interest rejects, reworded with the coin; anything else as HL said it. */
export const readable = (coin: string, error: string) => CAP_REJECTS.find(([re]) => re.test(error))?.[1](coin) ?? error;

/** What went wrong with one order, or null once it fills or rests. A zero-fill cancel inside the report window is the exchange's, as this tab's cancels come after a resting ack. */
function problem(coin: string, e: Entry): string | null {
  if (e.state === 'canceled' && e.ownCancel === 'move') return null;
  // A 'canceled' push can beat the ack of a partly filled IOC; the ack's fill size still counts.
  const filled = e.state === 'filled' ? (e.filledSz ?? e.sz) : e.state === 'canceled' ? (e.filledSz ?? 0) : 0;
  const at = e.avgPx ? ` @ ${e.avgPx}` : '';
  if (filled > 0 && filled < e.sz - 1e-9) return `only ${filled} filled${at}, rest cancelled`;
  if (filled > 0 || e.state === 'resting' || e.state === 'pending') return null;
  if (e.state === 'canceled') return e.ownCancel ? null : readable(coin, e.error ?? 'canceled by Hyperliquid');
  if (e.state === 'error') return readable(coin, e.error ?? '');
  const part = e.filledSz ? `${e.filledSz} filled so far${at}; ` : '';
  return e.stale ? `still unknown — ${part}not resent; check Open Orders and Fills` : `unconfirmed — ${part}checking, don't resend${e.error ? ` (${e.error})` : ''}`;
}

/** The exits refused while their entry went through ('SL 78000'), or '': that position has no such protection. */
export const enteredBare = (entries: Entry[]) => entries.some((e) => !e.exit && !e.reduceOnly && (e.state === 'filled' || e.state === 'resting' || !!e.filledSz))
  ? entries.filter((e) => e.exit && e.state === 'error').map((e) => `${e.exit?.toUpperCase()} ${e.triggerPx}`).join(' and ')
  : '';

/** One error toast per group, updated in place, and none when every order went through; a stale or 'not found' order can still settle from a feed. A batch (scale, bracket) says how many failed and why, each reason once. */
function report(coin: string, entries: Entry[], group: string, head: string) {
  const show = () => {
    const bad = entries.map((e) => [e, problem(coin, e)] as const).filter((x): x is readonly [Entry, string] => x[1] !== null);
    const why = new Map<string, number>();
    // A failed exit is named, so a missing stop-loss is never hidden behind the entry's side.
    // Definite failures first, then the stop-loss, so no other leg's text can push one out of the shown reasons.
    const rank = (e: Entry) => 2 * +(e.state === 'unknown') + +(e.exit !== 'sl');
    for (const [e, p] of bad.toSorted(([a], [b]) => rank(a) - rank(b))) {
      const k = e.exit ? `${e.exit.toUpperCase()} ${e.triggerPx}: ${p}` : p;
      why.set(k, (why.get(k) ?? 0) + 1);
    }
    const reasons = [...why].slice(0, 2).map(([p, n]) => (n > 1 && why.size > 1 ? `${p} (×${n})` : p)).join(' · ') + (why.size > 2 ? ` · +${why.size - 2} more` : '');
    const text = !bad.length ? null : entries.length === 1 ? `${side(bad[0][0].isBuy)} ${bad[0][0].sz} ${nameOf(coin)}: ${reasons}` : `${head} · ${bad.length} of ${entries.length}: ${reasons}`;
    toast.order(group, text, sideOf(entries[0].isBuy), entries.some(unsettled) || !!enteredBare(entries), bad.filter(([e]) => e.state !== 'unknown').map(([, p]) => p).join());
    return entries.some((e) => unsettled(e) || notFound(e));
  };
  if (!show()) return;
  let queued = false;
  const off = changed.on((e) => {
    if (!entries.some((x) => entryOf(x.cloid))) return off();
    if (e.group !== group || queued) return;
    // One feed push can settle a whole ladder.
    queued = true;
    queueMicrotask(() => ((queued = false), show() || off()));
  });
}

let checkingKey: Promise<void> | undefined;
export function failure(e: unknown): string {
  if (!(e instanceof ExchangeError)) return (e as Error).message;
  // A key replaced or expired on Hyperliquid fails every order; re-checking it drops it and offers Enable trading.
  if (e.possibleSigFault) checkingKey ??= refreshAgentExpiry().catch((err) => toast.error(err.message)).finally(() => (checkingKey = undefined));
  return e.possibleSigFault ? `${e.message} (possible signature or agent fault)` : e.message;
}

/** Nobody answered, so it may have run and is not called failed. */
const silent = (e: unknown) => unproven(e) && (e as ExchangeError).kind !== 'limited';
export const cancelFailure = (e: unknown) => (silent(e) ? `cancel not confirmed: ${failure(e)}. Check Open orders` : `cancel failed: ${failure(e)}`);

/** A spot sell never goes past the free base, nor the quote buys hold (px × sz) past the free quote: under portfolio margin HL would borrow the rest. */
export function spotFunds(coin: string, drafts: Pick<Draft, 'isBuy' | 'px' | 'sz'>[]) {
  const a = asset(coin);
  const quote = quoteOf(coin);
  const sell = drafts.filter((d) => !d.isBuy).reduce((t, d) => t + d.sz, 0);
  const cost = drafts.filter((d) => d.isBuy).reduce((t, d) => t + d.px * d.sz, 0);
  const [free, cash] = [spotFree(a.base), spotFree(quote)];
  if (sell > 0 && sell > free * (1 + 1e-12) + 1e-12) throw new Error(`only ${fmtSz(Math.max(0, free))} ${a.base} free to sell`);
  if (cost > 0 && cost > cash + 1e-6) throw new Error(`only ${fmtNum(Math.max(0, cash), 2)} ${quote} free to buy`);
}

export const reduceNeeds = (isBuy: boolean) => `Reduce Only ${isBuy ? 'buy' : 'sell'} requires a ${isBuy ? 'short' : 'long'} position`;
/** Says why a % of the balance came to nothing, when nothing is free. */
export function assertFree(coin: string, isBuy: boolean, s: Sizing, px?: number) {
  if (ticket.reduceOnly) assertPositionsLoaded();
  if (s.unit !== 'pct' || (s.basis !== 'balance' && !ticket.reduceOnly) || !(s.value > 0) || roundSz(maxSize(coin, isBuy, undefined, undefined, px), asset(coin).szDecimals) > 0) return;
  if (isSpot(coin)) return spotFunds(coin, [{ isBuy, px: 1, sz: Infinity }]);
  throw new Error(ticket.reduceOnly ? reduceNeeds(isBuy) : `no margin available to ${isBuy ? 'buy' : 'sell'} ${nameOf(coin)}`);
}

export function precheck(coin: string, drafts: Draft[]) {
  validate(coin, drafts);
  if (isSpot(coin)) spotFunds(coin, drafts);
}

export async function place(kind: OrderKind, coin: string, drafts: Draft[], grouping: Grouping = 'na', cloid?: string): Promise<Entry[]> {
  precheck(coin, drafts);
  const s = signer();
  const a = asset(coin);
  const group = newCloid();
  const specs = drafts.map((d, i) => ({ ...d, asset: a.index, cloid: (!i && cloid) || newCloid() }));
  track(specs.map((x) => ({ cloid: x.cloid, coin, asset: a.index, isBuy: x.isBuy, sz: x.sz, px: x.px, reduceOnly: x.reduceOnly, trigger: !isLimit(x), ioc: isLimit(x) && x.type.tif === 'Ioc', exit: x.reduceOnly && 'trigger' in x.type ? x.type.trigger.tpsl : undefined, triggerPx: 'trigger' in x.type ? x.type.trigger.triggerPx : undefined, kind, group })));
  const lead = drafts[0];
  // A bracket's reduce-only legs are its exits; its entry may itself be a trigger.
  const counted = grouping === 'na' ? drafts : drafts.filter((d) => !d.reduceOnly);
  const total = Number(counted.reduce((t, d) => t + d.sz, 0).toPrecision(10));
  const entries = ledger.entries.filter((e) => e.group === group);
  const tell = () => report(coin, entries, group, `${side(lead.isBuy)} ${total} ${nameOf(coin)} · ${kind}${drafts.length > 1 ? ` ×${drafts.length}` : ''}`);
  const parts = batches(specs);
  // A refused part is told at once, not after one that nobody answers.
  if (parts.length > 1) tell();
  await Promise.all(parts.map(async (part) => {
    const cloids = part.map((x) => x.cloid);
    try {
      applyStatuses(cloids, await sendAction(s, orderAction(part.map(orderWire), grouping)));
      reprove();
    } catch (e) {
      (unproven(e) ? markUnknown : markError)(cloids, failure(e));
    }
  }));
  // A refused chase order is told once, by the chase itself when it stops.
  if (parts.length === 1 && (kind !== 'chase' || entries[0].state !== 'error')) tell();
  return entries;
}

/** The selected coin's live BBO on the aggressor side, when under 3 s old. */
export const freshRef = (coin: string, isBuy: boolean): number | undefined =>
  coin === market.coin && bbo.bid > 0 && bbo.ask > 0 && Date.now() - bbo.seen < 3000 ? (isBuy ? bbo.ask : bbo.bid) : undefined;

class EmptySide extends Error {}
/** The best bid or ask, from one l2Book read. */
async function touchPx(coin: string, bid: boolean): Promise<number> {
  const side = (await orderInfo<any>({ type: 'l2Book', coin }))?.levels?.[bid ? 0 : 1];
  if (side?.length === 0) throw new EmptySide(`no ${bid ? 'bids' : 'asks'} in the book right now: nothing sent`);
  const px = Number(side?.[0]?.px);
  if (!(px > 0)) throw new Error(`no price for ${coin}`);
  return px;
}

/** Aggressor-side reference: live BBO for the selected coin, else that side of a fresh book read. The mid would leave an IOC short of the touch on a wide spread. */
export const aggressorRef = async (coin: string, isBuy: boolean): Promise<number> => freshRef(coin, isBuy) ?? touchPx(coin, !isBuy);

/** The same for a reduce-only close, which goes at the live mark when the book cannot be read: better than not at all. */
export async function closeRef(coin: string, isBuy: boolean): Promise<number> {
  const asked = Date.now();
  return aggressorRef(coin, isBuy).catch((e) => {
    // A read gives up after 5 s, so a longer one slept through, and the mark is from before.
    if (e instanceof EmptySide || Date.now() - asked > 8000) throw e;
    // The socket had just died under the read: this one and the close go over REST.
    if (!socket.live) {
      if (e instanceof TransportError && e.kind === 'timeout') return touchPx(coin, !isBuy);
      throw e;
    }
    try { return markOf(coin); } catch { throw e; }
  });
}

const cancelable = (c: string) => {
  const e = entryOf(c);
  // A chase or chart-drag modify can leave its cloid 'canceled' in the ledger while the modified order rests.
  return e?.state === 'resting' || e?.state === 'unknown' || e?.state === 'pending' || (e?.kind === 'chase' && e.state === 'canceled') || openOrders.list.some((o) => o.cloid === c);
};
const lost = (error: string) => error.startsWith(UNCONFIRMED);
const lostText = (errors: string[]) => `${errors.length} cancel(s) ${errors[0]}. Check Open orders`;

/** What the newest fill on `coin` left open, or 0 once it is 10 s old: the fill feed can be ahead of the position feed. */
function leftBy(coin: string): number {
  const last = fills.list.find((f) => f.coin === coin);
  if (!last || Date.now() - last.time > 10_000) return 0;
  // One order's parts share a millisecond in no sure order: the last is the one no other part started from.
  const parts = fills.list.filter((f) => f.coin === coin && f.time === last.time).map((f) => ({ was: f.startPosition ?? 0, now: (f.startPosition ?? 0) + (f.side === 'B' ? f.sz : -f.sz) }));
  const end = parts.find((p) => !parts.some((x) => x !== p && Math.abs(x.was - p.now) < 1e-9))?.now ?? 0;
  return Math.abs(end) > 1e-9 ? end : 0;
}
type Part = Pick<OpenOrder, 'coin' | 'side' | 'oid' | 'sz' | 'origSz' | 'tp' | 'sl'> & { user?: string | null };
/** What filled of it, before and after any move, which gives an order a new oid. */
function got(o: Part): number {
  const now = liveOid(o.oid);
  const oids = [now, ...[...movedTo.keys()].filter((was) => liveOid(was) === now)];
  return Math.max(o.origSz - o.sz, oids.reduce((t, oid) => t + filledSizeOf({ coin: o.coin, oid }), 0));
}

/** An order about to be cancelled: its open-order row, or what this tab sent while the feed does not list it. */
function partOf({ oid, cloid }: { oid?: number; cloid?: string }): Part[] {
  const user = viewAddress();
  // The feed can still list a moved order under its old oid.
  const live = oid && liveOid(oid);
  const row = openOrders.list.find((o) => liveOid(o.oid) === live || (!!cloid && o.cloid === cloid));
  const e = !row && cloid ? entryOf(cloid) : undefined;
  if (!e?.oid || e.reduceOnly || e.kind === 'scale') return row ? [{ ...row, user }] : [];
  const exit = (kind: 'tp' | 'sl') => ledger.entries.find((x) => x.group === e.group && x.exit === kind)?.px;
  return [{ coin: e.coin, side: e.isBuy ? 'B' : 'A', oid: e.oid, sz: e.sz, origSz: e.sz, tp: exit('tp'), sl: exit('sl'), user }];
}

/** HL cancels a part-filled order's TP/SL with it, and can hold the fill back for some 5 s. `rows` are read before the cancel. */
function watchBare(rows: Part[]) {
  let left = rows.filter((o) => o.tp || o.sl);
  const look = () => {
    if (viewAddress() !== left[0]?.user) return;
    // One not told yet is looked at again: its row can show the fill before the position does.
    const told = tellBare(left.filter((o) => got(o) > 0));
    left = left.filter((o) => !told.includes(o));
  };
  look();
  if (left.length) setTimeout(fillEvents.on(look), 10_000);
}

/** Silent while other exits of the kind that went still cover the position. */
function tellBare(rows: Part[]): Part[] {
  const bare = rows.filter((o) => {
    const [isBuy, szi] = [o.side === 'B', sizeShown(o.coin)], held = Math.abs(szi);
    const listed = openOrders.list.filter((x) => x.coin === o.coin && x.reduceOnly && (x.side === 'B') !== isBuy && x.orderType.includes(o.sl ? 'Stop' : 'Take Profit'));
    // An entry's own exits count once it has filled whole.
    const waits = (e: Entry) => ledger.entries.some((x) => x.group === e.group && !x.reduceOnly && x.state !== 'filled');
    const sent = unlisted().filter((e) => e.coin === o.coin && e.reduceOnly && e.isBuy !== isBuy && e.exit === (o.sl ? 'sl' : 'tp') && !waits(e));
    // A size of 0 is the whole position's.
    const covered = [...listed, ...sent].reduce((t, x) => t + (x.sz || held), 0);
    return (isBuy ? szi > 0 : szi < 0) && covered < held * (1 - 1e-9);
  });
  if (!bare.length) return bare;
  const what = bare.map((o) => `${fmtSz(got(o), meta.byName.get(o.coin)?.szDecimals)} ${nameOf(o.coin)}`).join(', ');
  const user = viewAddress()!;
  const tell = () => toast.sticky(`${what} had filled${onAccount(user)}. Hyperliquid cancelled its TP/SL with the rest of the order: check your TP/SL`, { label: 'Add TP/SL', run: () => {
    if (viewAddress() === user) return void (ui.overlay = { kind: 'positionTpsl', coin: bare[0].coin, focus: 'SL' });
    tell();
    toast.error(`Switch to ${accountName(user)} first`);
  } });
  tell();
  return bare;
}

const filledFirst = (n: number) => toast.error(`${n} order(s) filled before the cancel. Check Positions`, undefined, true);
/** Sent with an entry: the stop or target of one that fills, and cancelled by HL with one that rests. */
export const exitOfEntry = (e: Entry) => !!e.reduceOnly && ledger.entries.some((x) => x.group === e.group && !x.reduceOnly);
const landing = new Set<string>();
/** HL answers 'never placed' for an order still on its way, whose own cancel can even run first. One that comes to rest after all is cancelled then; `sweep.late` keeps the signer till it settles. True if any can rest. */
export function cancelIfLands(coin: string, cloids: string[]): boolean {
  const late = cloids.map(entryOf).filter((e): e is Entry => !!e && unsettled(e) && !e.stale && !exitOfEntry(e));
  const settled = async () => {
    const done = late.filter((e) => landing.has(e.cloid) && (!unsettled(e) || e.stale));
    done.forEach((e) => landing.delete(e.cloid));
    const [filled, resting] = (['filled', 'resting'] as const).map((s) => done.filter((e) => e.state === s));
    const lost = done.length && !late.some((e) => landing.has(e.cloid)) ? late.filter((e) => e.state === 'unknown') : [];
    if (filled.length) filledFirst(filled.length);
    if (lost.length) toast.sticky(`${nameOf(coin)}: ${lost.length} order(s)${onAccount(lost[0].user)} never confirmed, so not cancelled. Check Open orders`);
    if (resting.length) await cancelCloids(coin, resting.map((e) => e.cloid), true);
  };
  for (const { cloid } of late.filter((e) => !landing.has(e.cloid))) {
    landing.add(cloid);
    sweep.late++;
    // The ledger's checks always end it. A limit here would run out first on a phone back from a long sleep.
    void waitAck(cloid, 2 ** 31 - 1).then(settled).finally(() => sweep.late--);
  }
  return late.some((e) => !e.ioc);
}

/** `rest`: the others of its group are being cancelled already. */
export async function cancelCloids(coin: string, cloids: string[], rest = false, everything = false): Promise<unknown> {
  const pending = (c: string) => entryOf(c)?.state === 'pending';
  const waiting = cloids.filter(pending);
  if (waiting.length && cloids.length > BATCH) {
    // Batch by batch, as they were sent: one nobody answers must not hold back the ones that rest.
    const ready = cloids.filter((c) => !pending(c) && cancelable(c));
    const parts = batches(cloids).map((p) => p.filter(pending)).filter((p) => p.length);
    return Promise.all([ready.length && cancelCloids(coin, ready), ...parts.map((p) => cancelCloids(coin, p, parts.length > 1 || ready.length > 0))]);
  }
  // A cancel can execute before a same-moment GTC/IOC placement; wait for each ack first.
  await Promise.allSettled(waiting.map((c) => waitAck(c)));
  const live = cloids.filter(cancelable);
  const first = waiting.filter((c) => entryOf(c)?.state === 'filled').length;
  if (first) filledFirst(first);
  if (!live.length) return rest || !!first || toast.error('nothing live to cancel');
  const a = asset(coin);
  const parts = live.map((cloid) => partOf({ cloid }));
  markOwnCancel(live, true);
  try {
    const statuses = await sendCancels(signer(), live, (part) => cancelByCloidAction(part.map((cloid) => ({ asset: a.index, cloid }))), (part) => dropOrders(part.flatMap((c) => entryOf(c)?.oid ?? []).flatMap((oid) => [oid, liveOid(oid)])));
    const answers = statuses.map(statusError);
    const exit = (c: string) => !!entryOf(c)?.reduceOnly;
    const entryGone = live.some((c, i) => !answers[i] && !exit(c));
    if (!everything) watchBare(parts.filter((_, i) => !answers[i]).flat());
    markOwnCancel(live.filter((_, i) => answers[i] && !lost(answers[i])), false);
    // An error answer proves nothing about an unconfirmed order (it may have filled); reconcile settles those.
    applyStatuses(live, statuses.map((st) => (statusError(st) ? undefined : st)) as Status[]);
    // Filled between its ack and the cancel: HL answers 'never placed, already canceled, or filled'.
    // An entry takes its exits with it, so theirs find nothing left.
    const errors = answers.filter((e, i) => e !== null && !(entryGone && exit(live[i]) && BENIGN_CANCEL.test(e))) as string[];
    const unsure = errors.filter(lost);
    const err = errors.find((e) => !BENIGN_CANCEL.test(e) && !lost(e));
    const late = cancelIfLands(coin, live.filter((_, i) => BENIGN_CANCEL.test(answers[i] ?? '')));
    if (unsure.length) toast.error(lostText(unsure), undefined, true);
    if (err) toast.error(`cancel failed: ${err}`, undefined, true);
    else if (unsure.length) return;
    else if (late) toast.error('not confirmed yet: it may have filled. If it comes to rest it will be cancelled', undefined, true);
    else if (errors.length === statuses.length) toast.error('nothing live to cancel: it filled or was already cancelled. Check Positions', undefined, true);
    else if (errors.length) toast.error(`${errors.length} order(s) already cancelled or filled. Check Positions`);
  } catch (e) {
    if (!unproven(e)) markOwnCancel(live, false);
    toast.error(cancelFailure(e), undefined, true);
  }
}

export const BENIGN_CANCEL = /already canceled|never placed/i;

// A modify rests the order under a new oid, while the feed can list the old one for seconds.
const movedTo = new Map<number, number>();
export function moved(was: number | undefined, now: number) {
  if (was === undefined || was === now) return;
  // The answer to an older move can come after the next move's, whose link stays; a link back to `was` would close a cycle.
  movedTo.delete(was);
  if (liveOid(now) === was) movedTo.delete(now);
  movedTo.set(was, now);
}
/** Moves HL has not answered yet, by the oid they replace; `quick` is over after 5 s at most, and `late` from then on. */
export const moving = new Map<number, { done: Promise<void>; quick: Promise<void>; late: boolean }>();
export function liveOid(oid: number): number {
  while (movedTo.has(oid)) oid = movedTo.get(oid)!;
  return oid;
}
/** Also while HL has not answered the move. */
export const replaced = (oid: number) => moving.has(oid) || movedTo.has(oid);

/** Toasts the outcome unless `quiet`; either way returns how many the exchange confirmed cancelled and the first real failure. `everything`: the stops were asked to go too. */
export async function cancelOrders(all: { coin: string; oid: number; cloid?: string }[], quiet = false, everything = quiet): Promise<{ n: number; error: string }> {
  const say = (f: (t: string) => void, t: string) => void (quiet || f(t));
  if (all.length && !meta.loaded) return say(toast.error, 'cancel failed: market list not loaded'), { n: 0, error: 'market list not loaded' };
  const list = all.filter((o) => listed(o.coin));
  const off = all.map((o) => o.coin).filter((c) => !listed(c));
  const hip3 = off.filter((c) => kindOf(c) === 'hip3').length;
  const spot = off.filter((c) => kindOf(c) === 'spot').length;
  // A main perp only the saved list has yet; any other coin is one this app never lists, such as an outcome market.
  const loading = off.filter((c) => kindOf(c) === 'perp' && meta.byName.has(c)).length;
  const other = off.length - hip3 - spot - loading;
  const missed = [
    hip3 ? `${hip3} HIP-3 order(s) not cancelled: ${meta.hip3 === 'off' ? 'HIP-3 markets off' : 'market not listed'}` : '',
    spot ? `${spot} spot order(s) not cancelled: ${meta.spotState === 'off' ? 'spot markets off' : 'market list loading'}` : '',
    loading ? `${loading} order(s) not cancelled: market list loading` : '',
    other ? `${other} order(s) not cancelled: market not listed here, cancel on Hyperliquid` : ''
  ].filter(Boolean).join(' · ');
  if (missed) say(toast.error, missed);
  if (!list.length) return missed || say(toast.error, 'no orders to cancel'), { n: 0, error: missed };
  // An order still being moved has its new oid only once HL answers; the others do not wait for it.
  const underway = (o: { oid: number }) => moving.get(liveOid(o.oid))?.quick;
  const tried = new Map<{ oid: number }, number>();
  const oidNow = (o: { oid: number }) => (tried.set(o, liveOid(o.oid)), tried.get(o)!);
  const held = list.filter(underway);
  const sent = [...list.filter((o) => !underway(o)), ...held];
  const own = (part: typeof list, on: boolean) => markOwnCancel(part.flatMap((o) => o.cloid ?? []), on);
  const parts = everything ? [] : sent.map(partOf);
  own(sent, true);
  try {
    const cancel = async (part: typeof list) => (part.length ? sendCancels(signer(), part, (some) => cancelAction(some.map((o) => ({ a: asset(o.coin).index, o: oidNow(o) }))), (some) => dropOrders(some.flatMap((o) => [o.oid, tried.get(o)!]))) : []);
    const late = Promise.all(held.map(underway)).then(() => cancel(held));
    const answered = (await Promise.all([cancel(sent.slice(0, sent.length - held.length)), late])).flat().map(statusError);
    // An earlier press here cancelled it.
    const statuses = answered.map((s, i) => (BENIGN_CANCEL.test(s ?? '') && isCancelled(tried.get(sent[i])!) ? null : s));
    // Another device's chase or edit may have re-placed it a moment ago: the cloid still names the order when that oid is gone.
    const again = sent.map((_, i) => i).filter((i) => sent[i].cloid && BENIGN_CANCEL.test(statuses[i] ?? ''));
    const byCloid = async () => sendCancels(signer(), again, (part) => cancelByCloidAction(part.map((i) => ({ asset: asset(sent[i].coin).index, cloid: sent[i].cloid! }))));
    const second = again.length ? await byCloid().catch((e) => again.map(() => ({ error: `${unproven(e) ? `${UNCONFIRMED}: ` : ''}${failure(e)}` }))) : [];
    second.forEach((s, k) => (statuses[again[k]] = statusError(s)));
    watchBare(parts.filter((_, i) => !statuses[i] && !(answered[i] && isCancelled(tried.get(sent[i])!))).flat());
    own(sent.filter((_, i) => statuses[i] && !lost(statuses[i]) && !BENIGN_CANCEL.test(statuses[i])), false);
    // Its move had run, unanswered until now or still: the order rests under an oid only that answer names. With a cloid, the refusal above says nothing rests.
    const behind = sent.filter((o, i) => !o.cloid && BENIGN_CANCEL.test(statuses[i] ?? '') && (moving.has(tried.get(o)!) || liveOid(o.oid) !== tried.get(o)));
    if (behind.length) toast.info(`${behind.length} order(s) still being moved: cancelled once Hyperliquid answers`);
    const follow = async (o: (typeof sent)[number]) => {
      await moving.get(tried.get(o)!)?.done;
      if (liveOid(o.oid) !== tried.get(o)) await cancelOrders([o], false, everything);
      else toast.error(`${nameOf(o.coin)} order not cancelled: its move was refused or never answered. Check Open orders and Positions`);
    };
    for (const o of behind) sweep.late++, void follow(o).finally(() => sweep.late--);
    const answers = statuses.filter(Boolean) as string[];
    const unsure = answers.filter(lost), errors = answers.filter((e) => !BENIGN_CANCEL.test(e) && !lost(e));
    const gone = answers.length - errors.length - unsure.length - behind.length, n = list.length - answers.length;
    const bad = [errors.length ? `${errors.length} cancel(s) failed: ${errors[0]}` : '', unsure.length ? lostText(unsure) : ''].filter(Boolean).join(' · ');
    if (bad) say(toast.error, bad);
    if (gone) say(toast.error, `${gone} order(s) already cancelled or filled. Check Positions`);
    const error = [bad, missed].filter(Boolean).join(' · ');
    return { n, error };
  } catch (e) {
    if (!unproven(e)) own(sent, false);
    const why = cancelFailure(e);
    say(toast.error, why);
    return { n: 0, error: [why, missed].filter(Boolean).join(' · ') };
  }
}

export const cancelEverything = () => cancelOrders(openOrders.list);

/** By cloid: the signed size the newest close was to leave, null once its failure is told. */
const watched = new Map<string, number | null>();
const marketsOut = () => ledger.entries.filter((e) => e.ioc && !e.reduceOnly && unsettled(e) && !e.stale);
/** A market entry unanswered when a close began can fill behind it, and nothing can cancel it: named if its coin then holds more than the close was to leave (`left`). */
function watchLate(out: Entry[], left: (coin: string) => number | null = () => 0) {
  for (const { cloid, coin, user } of out) {
    const seen = watched.has(cloid);
    watched.set(cloid, left(coin));
    if (!seen) void waitAck(cloid, 2 ** 31 - 1).then(async (e) => {
      if (e.state !== 'filled') return;
      const held = viewAddress() === user ? await positionsOn([dexOf(coin)]).catch(() => null) : null;
      const now = held?.get(coin) ?? 0, most = watched.get(cloid) ?? null;
      if (most === null || (held && now * most >= 0 && Math.abs(now) <= Math.abs(most) + 1e-9)) return;
      toast.sticky(`${nameOf(coin)}: a market order filled late${onAccount(user)}. Check Positions`);
    }).finally(() => watched.delete(cloid));
  }
}

/** `held` is the signed position, the feed's unless the exchange just reported it. */
export async function closePosition(coin: string, mode: 'market' | 'limit', ref?: number, held: number | undefined = sizeShown(coin) || undefined): Promise<Entry[]> {
  assertPerp(coin);
  if (held === undefined) {
    assertPositionsLoaded();
    if (!socket.live) throw new Error(`could not read the ${coin} position from Hyperliquid: try again`);
  }
  const out = marketsOut().filter((e) => e.coin === coin);
  if (!held) {
    watchLate(out);
    throw new Error(`no ${coin} position`);
  }
  if (mode === 'limit' && coin !== market.coin) throw new Error(`select ${coin} to close at limit`);
  const sent = await closePart(coin, Math.abs(held), mode === 'limit' ? bestPx(held < 0) : undefined, ref, held, 'Alo');
  watchLate(out, () => (mode === 'limit' ? held : 0));
  return sent;
}

/** `sz` of the position: a reduce-only limit at `px` (GTC by default), else reduce-only IOC at the aggressor reference ± slippage. */
export async function closePart(coin: string, sz: number, px?: number, ref?: number, held = positionOf(coin)?.szi ?? 0, tif: Tif = 'Gtc'): Promise<Entry[]> {
  assertPerp(coin);
  if (!held) throw new Error(`no ${coin} position`);
  if (sz > Math.abs(held) + 1e-12) throw new Error(`more than the ${Math.abs(held)} ${coin} position`);
  const isBuy = held < 0;
  if (px !== undefined) return place('close', coin, [limitDraft(coin, isBuy, px, sz, tif, true)]);
  return closeAtMarket(coin, Math.sign(held) * sz, ref ?? (await closeRef(coin, isBuy)));
}

const closeAtMarket = (coin: string, szi: number, ref: number) =>
  place('close', coin, [marketDraft(coin, szi < 0, Math.abs(szi), ref, { slippage: settings.market.slippage, reduceOnly: true })]);

const onDex = (dex: string) => (dex ? { dex } : {});
const dexesOf = (coins: string[]) => [...new Set(coins.map(dexOf))];

/** A spot token's total straight from the exchange; the socket balances can lag a fill that just landed. */
export async function balanceOn(token: string): Promise<number> {
  const s = await orderInfo<any>({ type: 'spotClearinghouseState', user: viewAddress() });
  return num(arr<any>(s.balances, 'balances').find((b) => b?.coin === token)?.total ?? 0, 'total');
}

/** Sizes straight from the exchange, one clearinghouseState per dex; the socket inventory can lag a fill that just landed. */
export async function positionsOn(dexes: string[]): Promise<Map<string, number>> {
  const states = await Promise.all(dexes.map((dex) => orderInfo<any>({ type: 'clearinghouseState', user: viewAddress(), ...onDex(dex) })));
  const sizes = states.flatMap((s) => arr<any>(s.assetPositions, 'assetPositions').map((ap) => [str(ap.position?.coin, 'coin'), num(ap.position?.szi, 'szi')] as const));
  return new Map(sizes.filter(([, szi]) => szi !== 0));
}

/** Whether the screen may show less than `coin` holds, or the other side: no live socket, or an entry of the last 10 s that the position feed does not show yet. */
export function screenShort(coin: string): boolean {
  const recent = Date.now() - 10_000;
  const fed = fills.list.filter((f) => f.coin === coin && f.time >= recent);
  const entered = (e: Entry) => ((e.state === 'filled' || (e.filledSz ?? 0) > 0) && (e.movedAt ?? e.t) >= recent && !fed.some((f) => f.oid === e.oid)) || (e.ioc && unsettled(e) && !e.stale);
  const opened = (f: (typeof fed)[number]) => f.startPosition === null || (f.side === 'B' ? f.startPosition + f.sz : f.sz - f.startPosition) > 1e-9;
  if (!socket.live || ledger.entries.some((e) => e.coin === coin && !e.reduceOnly && entered(e))) return true;
  return fed.some(opened) && Math.abs((positionOf(coin)?.szi ?? 0) - leftBy(coin)) > 1e-9;
}

/** Of the size on screen and what the newest fill left, two on one side give the larger: a reduce-only close may be too large, not too small. */
export function sizeShown(coin: string): number {
  const row = positionOf(coin)?.szi ?? 0, recent = Date.now() - 10_000;
  const near = (fills.list.find((f) => f.coin === coin)?.time ?? 0) >= recent;
  // This tab's own fills can be newer than the last one listed; a reprice gives an order a new oid and keeps its cloid.
  const unlisted = (e: Entry) => Math.max(0, (e.filledSz ?? e.sz) - fills.list.reduce((t, f) => (f.oid === e.oid || (f.cloid && f.cloid === e.cloid) ? t + f.sz : t), 0));
  const own = near ? ledger.entries.filter((e) => e.coin === coin && (e.state === 'filled' || e.filledSz) && (e.movedAt ?? e.t) >= recent) : [];
  const left = +own.reduce((t, e) => t + (e.isBuy ? 1 : -1) * unlisted(e), leftBy(coin)).toFixed(8);
  return row * left > 0 && Math.abs(row) > Math.abs(left) ? row : left || row;
}

/** `coin`'s market entries still unanswered, once each is answered or after 2 s: one can open or add to a position that no read shows yet. */
export async function landed(coin: string): Promise<Entry[]> {
  const sent = ledger.entries.filter((e) => e.coin === coin && e.ioc && !e.reduceOnly && unsettled(e) && !e.stale);
  const out = sent.filter((e) => e.state === 'pending');
  if (out.length) await Promise.race([Promise.allSettled(out.map((e) => waitAck(e.cloid))), sleep(2000)]);
  return sent;
}

/** What each coin holds, for a reduce-only close: the exchange's answer, or the size on screen once that is refused or 2 s late. Where the screen may be short, or lists nothing, only a refusal lets it stand in. `unread`: coins whose read was refused; `shown`: what stood in for a late answer. */
function heldNow(dexes: string[]) {
  const readDex = (dex: string) => positionsOn([dex]).catch((e) => e as Error);
  const reads = dexes.map(readDex);
  const unread: string[] = [], shown = new Map<string, number>();
  const sizeOf = async (coin: string): Promise<number> => {
    const read = (await landed(coin)).length ? readDex(dexOf(coin)) : reads[dexes.indexOf(dexOf(coin))];
    const soon = await Promise.race([read, sleep(2000)]), here = positionOf(coin)?.szi;
    if (!soon && here && !screenShort(coin)) return shown.set(coin, here), here;
    const answer = soon ?? (await read);
    if (answer instanceof Map) return answer.get(coin) ?? 0;
    const best = sizeShown(coin);
    if (!best) throw new Error(`could not read its position: ${(answer as Error).message}`);
    return unread.push(coin), best;
  };
  return { reads, sizeOf, unread, shown };
}

/** An order that may still land can change the position after the read below. The caller's own send is one of `closing`. */
function assertSettled(coin: string) {
  if (closing.n > 1) throw new Error('Another send is still in flight: nothing sent, wait for it to finish');
  if (ledger.entries.some((e) => e.coin === coin && unsettled(e) && !e.stale)) throw new Error(`${coin} has an unconfirmed order: nothing sent, wait for it to settle`);
}

/** Signed: a finished flip leaves the same absolute size, and the card's side must be the one sent. */
async function assertHeld(coin: string, shown: number) {
  const szi = (await positionsOn([dexOf(coin)]).catch((e) => { throw new Error(`could not read the ${coin} position: ${(e as Error).message}`); })).get(coin) ?? 0;
  if (!szi || szi !== shown) throw new Error(`${coin} position changed: ${szi || 'none'} now, ${shown} shown. Nothing sent`);
}

/** One market order of twice the position, not reduce-only, the last read right before it: a stale size here would open a new position. */
export async function reversePosition(coin: string, shown: number, ref?: number): Promise<Entry[]> {
  assertPerp(coin);
  assertSettled(coin);
  if (chases.list.some((c) => c.coin === coin && c.state !== 'stopped')) throw new Error(`${coin} has a running chase: stop it first`);
  if (meta.capped.has(coin)) throw new Error(`${coin} is at open-interest cap: HL refuses a flip`);
  const isBuy = shown < 0;
  const px = ref ?? (await aggressorRef(coin, isBuy));
  await assertHeld(coin, shown);
  return place('market', coin, [marketDraft(coin, isBuy, 2 * Math.abs(shown), px, { slippage: settings.market.slippage, reduceOnly: false })]);
}

/** A reduce-only trailing stop, sent as HL's own action: no cloid, so no ledger entry, and an unproven send is never retried. Resolves once HL took it or it is unproven; throws when nothing was placed. */
export async function placeTrailing(coin: string, shown: number, sz: number, retracement: Retracement, activationPx: number | null) {
  assertPerp(coin);
  assertSettled(coin);
  await assertHeld(coin, shown);
  if (!(sz > 0) || sz > Math.abs(shown)) throw new Error(`size must be within the ${Math.abs(shown)} ${coin} position`);
  const isBuy = shown < 0;
  const what = `${side(isBuy)} ${sz} ${nameOf(coin)} trailing stop`;
  const had = new Set(openOrders.list.map((o) => o.oid));
  const user = viewAddress();
  let st;
  try {
    const sent = once(`trailing ${coin}`, async () => sendAction(signer(), trailingStopAction(asset(coin).index, isBuy, sz, retracement, activationPx), LAST_ANSWER_MS));
    [st] = await soon(sent, (r) => {
      const no = r.status === 'rejected' ? (unproven(r.reason) ? '' : failure(r.reason)) : r.value[0] === undefined ? null : statusError(r.value[0]);
      if (no) toast.error(`${what} refused: ${readable(coin, no)}`, sideOf(isBuy));
      else if (no === null) toast.info(`${what} placed after all`, sideOf(isBuy));
    });
  } catch (e) {
    if (!unproven(e)) throw new Error(`${what} refused: ${readable(coin, failure(e))}`);
    return toast.error(`${what} not confirmed (${failure(e)}): wait 10 s, then check Open orders before retrying`, sideOf(isBuy));
  }
  const err = st === undefined ? null : statusError(st);
  if (err) throw new Error(`${what} refused: ${readable(coin, err)}`);
  void (async () => {
    const end = Date.now() + 5000;
    while (viewAddress() === user && !openOrders.list.some((o) => o.coin === coin && isTrailing(o) && !had.has(o.oid))) {
      if (Date.now() >= end) return toast.error(`${what}: no row in Open orders yet, check before retrying`, sideOf(isBuy));
      await sleep(250);
    }
  })();
}

/** A chase fill can land after flatten's re-check; say so rather than report flat. */
export async function warnIfNotFlat(coins: string[]) {
  const left = await positionsOn(dexesOf(coins)).catch(() => null);
  if (!left) return void toast.error('could not re-check positions after chase stops — check Positions');
  const still = coins.filter((c) => left.has(c));
  if (still.length) toast.error(`not flat on ${still.join(', ')} after chase stops — flatten again`);
}

const fullyFilled = (e: Entry) => e.state === 'filled' && (e.filledSz ?? 0) >= e.sz - 1e-9;
function whyNot(r: PromiseSettledResult<Entry[]>) {
  if (r.status === 'rejected') return (r.reason as Error)?.message || 'failed';
  const e = r.value.find((e) => !fullyFilled(e));
  return !e ? '' : (e.error ?? (e.filledSz ? `only ${e.filledSz} filled` : 'not filled'));
}

/** Closes the chosen coins first, then cancels their orders only where the exchange confirms them flat: cancelling first would strip stop-losses if a close then fails. `orders` is read after a dex's closes, with its coins that are flat and those that could not be checked. `stopped`: the caller already stopped or cancelled something, so nothing left to do is no error. */
export async function flattenCoins(coins: string[], orders: (flat: string[], unsure: string[]) => { coin: string; oid: number; cloid?: string; reduceOnly: boolean }[] = () => openOrders.list, stopped = false) {
  if (!inventory.loaded) throw new Error('positions not loaded yet');
  assertOrdersLoaded();
  const dexes = dexesOf(coins);
  const { sizeOf } = heldNow(dexes);
  const out = marketsOut().filter((e) => coins.includes(e.coin));
  const closed: string[] = [], unsure: string[] = [], failed = new Map<string, string>(), errors: string[] = [];
  let cancelled = 0, kept = 0;
  // Each dex runs on its own from close to cancel: a wait for another would leave its check out of date.
  await Promise.all(dexes.map(async (dex) => {
    const own = coins.filter((c) => dexOf(c) === dex);
    const held: string[] = [];
    const results = await Promise.allSettled(own.map(async (c) => {
      const szi = await sizeOf(c);
      if (!szi) return [];
      held.push(c);
      return closeAtMarket(c, szi, await closeRef(c, szi < 0));
    }));
    const newest = (c: string) => fills.list.find((f) => f.coin === c)?.tid;
    const before = own.map(newest);
    const left = await positionsOn([dex]).catch(() => null);
    for (const [i, c] of own.entries()) {
      const why = whyNot(results[i]);
      // A coin still holding size (a close that did not fill, or a fill after it, even while the answer was on its way) keeps its orders.
      if (left ? left.has(c) || (newest(c) !== before[i] && leftBy(c)) : why && (positionOf(c) || screenShort(c))) failed.set(c, why || 'still open');
      else if (!left) unsure.push(c);
      else if (held.includes(c)) closed.push(c);
    }
    const done = own.filter((c) => !failed.has(c));
    const resting = orders(left ? done : [], left ? [] : done).filter((o) => done.includes(o.coin));
    // Unchecked, a coin may be open again: its entries go, as they could only add to it. Its stops stay, and so does an entry with a TP/SL, which would take that along.
    const going = left ? resting : resting.filter((o) => !o.reduceOnly && !partOf(o).some((p) => p.tp || p.sl));
    kept += resting.length - going.length;
    const cancel = await cancelOrders(going, true);
    cancelled += cancel.n;
    if (cancel.error) errors.push(cancel.error);
  }));
  watchLate(out, (c) => (failed.has(c) ? null : 0));
  const named = (some: string[]) => coins.filter((c) => some.includes(c)).join(', ');
  const parts = [
    closed.length ? `closed ${named(closed)}` : '',
    cancelled ? `cancelled ${cancelled} order(s)` : '',
    failed.size ? `not flat on ${coins.filter((c) => failed.has(c)).map((c) => `${c} (${readable(c, failed.get(c)!)})`).join(', ')} — their orders left in place` : '',
    unsure.length ? `could not check ${named(unsure)}, see Positions${kept ? ' — stops and orders with a TP/SL left in place' : ''}` : '',
    ...errors
  ].filter(Boolean);
  if (failed.size || unsure.length || errors.length || (!parts.length && !stopped)) toast.error(`Flatten: ${parts.join(' · ') || 'nothing to do'}`);
}

/** The best price on the passive side for a reduce-only ALO: this market's live book, else one l2Book read. */
const passivePx = async (coin: string, isBuy: boolean): Promise<number> => (coin === market.coin ? bestPx(isBuy) : touchPx(coin, isBuy));

/** Perp coins this tab may hold before the position feed lists them: their last fill, or market order not answered yet, was an entry. Only for a list the exchange's own positions then cut down. */
export function justOpened(): string[] {
  const last = new Map<string, Entry>();
  for (const e of ledger.entries) {
    const moved = e.state === 'filled' || e.filledSz ? Date.now() - (e.movedAt ?? e.t) < 10_000 : e.ioc && unsettled(e) && !e.stale;
    if (moved && e.user === session.master && !noPosition(e.coin) && !last.has(e.coin)) last.set(e.coin, e);
  }
  const left = [...new Set(fills.list.slice(0, 200).map((f) => f.coin))].filter((c) => !noPosition(c) && leftBy(c));
  return [...[...last.values()].filter((e) => !e.reduceOnly).map((e) => e.coin), ...left];
}

/** Every perp position closed at once as `c` (market) or Shift+C (reduce-only ALO at its best price) would close it; orders are left alone. */
export async function closeAll(mode: 'market' | 'limit') {
  if (!inventory.loaded) throw new Error('positions not loaded yet');
  const live = socket.live;
  const coins = [...new Set([...inventory.positions.filter((p) => p.szi !== 0 && !isSpot(p.coin)).map((p) => p.coin), ...justOpened()])];
  if (live && !coins.length) return void toast.error('no positions to close');
  closing.n++;
  const out = marketsOut().filter((e) => !isSpot(e.coin)), left = new Map<string, number | null>();
  try {
    // With no live socket an order may have filled unseen, so whatever the dexes in use list is closed too.
    const dexes = live ? dexesOf(coins) : [...new Set(['', ...dexesOf([...coins, ...openOrders.list.map((o) => o.coin)])])];
    const { reads, sizeOf, unread, shown } = heldNow(dexes);
    /** True once sent, false with nothing held, else why not. */
    const shut = async (c: string): Promise<boolean | string> => {
      try {
        const szi = await sizeOf(c);
        if (mode === 'limit') left.set(c, szi);
        if (szi) await closePart(c, Math.abs(szi), mode === 'limit' ? await passivePx(c, szi < 0) : undefined, undefined, szi, 'Alo');
        return szi !== 0;
      } catch (e) {
        left.set(c, null);
        return (e as Error)?.message || 'failed';
      }
    };
    const closes = new Map(coins.map((c) => [c, shut(c)]));
    const answers = live ? [] : await Promise.all(reads);
    for (const c of answers.flatMap((r) => (r instanceof Map ? [...r.keys()] : []))) if (!closes.has(c)) closes.set(c, shut(c));
    const lost = dexes.filter((_, i) => answers[i] instanceof Error);
    const missed = lost.length ? `could not read ${lost.map((d) => d || 'the main markets').join(', ')}: try again` : '';
    const open = (await Promise.all([...closes].map(async ([c, done]) => [c, await done] as const))).filter(([, done]) => done);
    watchLate(out, (c) => (left.has(c) ? left.get(c)! : 0));
    if (!open.length) return void toast.error(missed || 'no positions to close');
    for (const [c, done] of open) if (done === true && shown.has(c)) void reads[dexes.indexOf(dexOf(c))].then((late) => {
      const sent = shown.get(c)!, now = late instanceof Map ? (late.get(c) ?? 0) : null;
      if (now === null) toast.error(`could not read ${nameOf(c)}: check Positions`);
      else if (Math.abs(now) > Math.abs(sent) + 1e-9 || now * sent < 0) toast.error(`${nameOf(c)}: Hyperliquid reported ${fmtSz(now)}, a close for ${fmtSz(Math.abs(sent))} was sent. Check Positions`);
    });
    const blind = unread.length ? `could not read ${unread.map(nameOf).join(', ')}: check Positions` : '';
    const failed = open.flatMap(([c, done]) => (typeof done === 'string' ? [[c, done] as const] : []));
    const sent = open.length - failed.length;
    const head = `Close all ${mode === 'market' ? 'at market' : 'with ALO'}: ${sent} of ${open.length} sent`;
    const refused = failed.length ? `failed ${failed.map(([c, why]) => `${nameOf(c)} (${readable(c, why)})`).join(', ')}` : '';
    if (refused || missed || blind) toast.error([head, refused, missed, blind].filter(Boolean).join(' · '));
  } finally {
    closing.n--;
  }
}

export async function setLeverage(coin: string, isCross: boolean, leverage: number) {
  try {
    // One that lands late would undo a newer one.
    await once(`leverage ${coin}`, async () => sendAction(signer(), updateLeverageAction(asset(coin).index, isCross, leverage)), silent);
  } catch (e) {
    toast.error(silent(e) ? `leverage not confirmed: ${failure(e)}. Wait 10 s, then confirm again` : `leverage update failed: ${failure(e)}`);
    throw e;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** When the trader is told that Hyperliquid has not answered. */
const QUICK_MS = 5000;
/** An action's answer. With none in 5 s it throws, and `late` gets the outcome once it comes. */
function soon<T>(sent: Promise<T>, late: (r: PromiseSettledResult<T>) => void): Promise<T> {
  let slow = false;
  void Promise.allSettled([sent]).then(([r]) => slow && late(r));
  return Promise.race([sent, sleep(QUICK_MS).then(() => { slow = true; throw new ExchangeError('transport', 'timeout', noAnswer(QUICK_MS)); })]);
}

const last = new Map<string, number>();
/** One at a time per key, for an action that would run twice and that nothing on the account tells apart: after an unproven answer the next waits until this one can no longer run. */
async function once<T>(what: string, send: () => Promise<T>, doubt = unproven): Promise<T> {
  const key = `${session.master} ${what}`;
  if ((last.get(key) ?? 0) > Date.now()) throw new Error('the one before may still land, wait 10 s');
  last.set(key, Date.now() + LAST_ANSWER_MS);
  try {
    const r = await send();
    last.delete(key);
    return r;
  } catch (e) {
    if (!doubt(e)) last.delete(key);
    throw e;
  }
}

/** One updateIsolatedMargin; a dropped or errored post is not proof it was refused, so that toast says to check before retrying. */
export async function adjustMargin(coin: string, isBuy: boolean, usd: number) {
  const ntli = Math.round(usd * 1e6);
  if (!ntli) throw new Error('margin amount rounds to $0');
  const what = `${coin} margin ${usd > 0 ? '+' : '−'}$${fmtNum(Math.abs(usd), 2)}`;
  try {
    const sent = once(`margin ${coin}`, async () => sendAction(signer(), updateIsolatedMarginAction(asset(coin).index, isBuy, ntli), LAST_ANSWER_MS));
    await soon(sent, (r) => {
      if (r.status === 'fulfilled') toast.info(`${what} went through after all`);
      else if (!unproven(r.reason)) toast.error(`${what} failed: ${failure(r.reason)}`);
    });
  } catch (e) {
    toast.error(unproven(e) ? `${what} not confirmed (${failure(e)}): wait 10 s, then check Margin before retrying` : `${what} failed: ${failure(e)}`);
    throw e;
  }
}

const TIFS = new Set(['Gtc', 'Alo', 'Ioc']);

/** Why a resting spot order may not become px × sz, or ''. Its own hold is already out of `free`, so only what it adds must be free: base for a sell, quote (px × sz) for a buy. */
export function spotGrowth(o: Pick<OpenOrder, 'coin' | 'side' | 'limitPx' | 'sz'>, px: number, sz: number): string {
  const isBuy = o.side === 'B';
  const more = isBuy ? px * sz - o.limitPx * o.sz : sz - o.sz;
  if (!isSpot(o.coin) || !(more > 0)) return '';
  try {
    spotFunds(o.coin, [isBuy ? { isBuy, px: 1, sz: more } : { isBuy, px: o.limitPx, sz: more }]);
    return '';
  } catch (e) {
    return (e as Error).message;
  }
}

/** Why px is no entry for an order that carries a TP or SL, or ''. Hyperliquid keeps them when the order moves, so past one the fill would close at once. */
export function pastExit(o: OpenOrder, px: number): string {
  const dir = o.side === 'B' ? 1 : -1;
  const sl = !!o.sl && dir * (px - o.sl) <= 0;
  const exit = sl ? o.sl : o.tp && dir * (o.tp - px) <= 0 ? o.tp : undefined;
  return exit && px !== o.limitPx ? `past its ${sl ? 'SL' : 'TP'} ${fmtPx(exit, asset(o.coin).szDecimals)}: cancel the order and place it again` : '';
}

/** A dragged or edited order at px and sz: same side, TIF and reduce-only; a trigger keeps its kind and a limit trigger its limit's offset. A limit that would cross the book (the chart coin's, unless one is given), or a trigger on the wrong side of mark, is refused. */
function movedDraft(o: OpenOrder, px: number, sz: number, book?: { bid: number; ask: number }): Draft {
  if (isTrailing(o)) throw new Error('a trailing stop cannot be moved: cancel it and place another');
  const isBuy = o.side === 'B';
  if (o.isTrigger) {
    const isMarket = o.orderType.endsWith('Market');
    const kind = `${o.orderType.startsWith('Take') ? 'take' : 'stop'}${isMarket ? 'Market' : 'Limit'}` as const;
    const d = triggerDraft(o.coin, isBuy, kind, px, isMarket ? null : o.limitPx + px - o.triggerPx, sz, o.reduceOnly, 'Gtc');
    if (!o.reduceOnly) validate(o.coin, [d]);
    return d;
  }
  if (!TIFS.has(o.tif ?? '')) throw new Error(`a ${o.orderType} order cannot be moved`);
  const b = book ?? (o.coin === market.coin ? bbo : undefined);
  if (!b || !(b.bid > 0 && b.ask > 0)) throw new Error('no book yet');
  if (isBuy ? px >= b.ask : px <= b.bid) throw new Error(`a ${isBuy ? 'buy at or above the ask' : 'sell at or below the bid'} would fill: not moved`);
  const d = limitDraft(o.coin, isBuy, px, sz, o.tif as Tif, o.reduceOnly);
  validate(o.coin, [d]);
  const no = pastExit(o, d.px) || spotGrowth(o, d.px, d.sz);
  if (no) throw new Error(no);
  return d;
}

/** Why moving o to px would be refused before anything is sent, or ''. */
export function moveRefusal(o: OpenOrder, px: number): string {
  try {
    movedDraft(o, px, o.sz);
    return '';
  } catch (e) {
    return (e as Error).message;
  }
}

/** HL runs a modify as a cancel, then a placement: refused with this, the original is gone. Any other refusal comes before the cancel. */
const ORIGINAL_GONE = /^Error placing new order during modify:\s*/;
/** An order's size less what filled: its row can trail the fill feed, and a modify at the old size would trade the filled part again. */
export const openSize = (o: OpenOrder) => (o.origSzKnown && !o.isTrigger ? Math.min(o.sz, roundSz(Number((o.origSz - filledSizeOf(o)).toFixed(8)), meta.byName.get(o.coin)?.szDecimals ?? 0)) : o.sz);

/** One batchModify of a resting order to px (and sz); the outcome toasts, an answer after 5 s too. True when HL accepted it within those. */
export async function moveOrder(o: OpenOrder, px: number, sz = o.sz, book?: { bid: number; ask: number }): Promise<boolean> {
  const d = movedDraft(o, px, sz, book);
  const held = wholeTp(o, sz) ? await replaceTp(o, px) : undefined;
  if (typeof held === 'boolean') return held;
  const what = `${side(d.isBuy)} ${d.sz || 'position'} ${nameOf(o.coin)}`;
  let slow = false;
  const sent = sendMove(o, d, what, () => slow);
  hold(o.oid, sent);
  return soon(sent, (r) => r.status === 'fulfilled' && r.value && toast.info(`${what} moved after all`, sideOf(d.isBuy))).catch((e) => {
    slow = true;
    toast.error(`${what} move not confirmed: ${failure(e)}: check Open orders`, sideOf(d.isBuy));
    return false;
  });
}

/** The position's only TP, set to cover all of it or more. */
const wholeTp = (o: OpenOrder, sz: number): boolean => {
  const szi = positionOf(o.coin)?.szi ?? 0;
  return o.reduceOnly && o.orderType === 'Take Profit Market' && szi * (o.side === 'A' ? 1 : -1) > 0 && (!sz || sz >= Math.abs(szi)) && exitsOf(o.coin, szi > 0, true).length === 1;
};
/** A batchModify has no grouping, so it can leave a fixed size where the TP followed the position. The new TP goes first, so there is never none; undefined when HL refused it, which leaves the move. */
async function replaceTp(o: OpenOrder, px: number): Promise<boolean | undefined> {
  const szi = positionOf(o.coin)!.szi;
  const [e] = await place('tpsl', o.coin, tpslDrafts(o.coin, szi > 0, Math.abs(szi), px, null, settings.tpsl.slippage), 'positionTpsl');
  if (e.state === 'error') return undefined;
  if (e.state !== 'resting' && e.state !== 'filled') return false;
  const { error } = await cancelOrders([o], true);
  if (error) toast.sticky(`${nameOf(o.coin)}: the new TP is set, but the old one at ${fmtPx(o.triggerPx, asset(o.coin).szDecimals)} may still be open (${error}). Check Open orders`);
  return true;
}

/** Cancels of the order wait for its move, 5 s at most. */
function hold(oid: number, sent: Promise<unknown>) {
  // A second move of the same oid can be refused before the first is answered.
  const done: Promise<void> = Promise.allSettled([sent, moving.get(oid)?.done]).then(() => void (moving.get(oid) === entry && moving.delete(oid)));
  const entry = { done, quick: Promise.race([done, sleep(QUICK_MS)]).then(() => void (entry.late = true)), late: false };
  moving.set(oid, entry);
}
const modifyTo = (o: OpenOrder, oid: number, d: Draft) => batchModifyAction([{ oid, order: orderWire({ ...d, asset: asset(o.coin).index, cloid: o.cloid }) }]);
/** `parts`: the order as it was, for the TP/SL that went with it. */
function tellGone(o: OpenOrder, sz: number, px: number, err: string, parts: Part[]) {
  const { szDecimals } = asset(o.coin);
  toast.sticky(`${side(o.side === 'B')} ${sz ? fmtSz(sz, szDecimals) : 'position'} ${nameOf(o.coin)} at ${fmtPx(px, szDecimals, isSpot(o.coin))} is cancelled${onAccount()}: Hyperliquid refused the changed order (${readable(o.coin, err.replace(ORIGINAL_GONE, ''))})`);
  watchBare(parts);
}

/** `sweep.late` keeps the signer until the answer, and until an order that filled on the way is cut. */
async function sendMove(o: OpenOrder, d: Draft, what: string, slow: () => boolean): Promise<boolean> {
  const done = grow(o.coin, d.isBuy, { oid: o.oid, cloid: o.cloid, px: o.limitPx, sz: o.sz }, d.px, d.sz);
  const parts = partOf(o);
  const open = openSize(o), user = viewAddress()!;
  sweep.late++;
  try {
    const s = signer();
    // The old order ends as 'canceled', which its placement, if still unanswered, would report.
    if (o.cloid) markOwnCancel([o.cloid], 'move');
    const [st] = await sendAction(s, modifyTo(o, o.oid, d), LAST_ANSWER_MS);
    const err = st === undefined ? 'no status' : statusError(st);
    if (err && ORIGINAL_GONE.test(err)) return done(false), tellGone(o, o.sz, o.isTrigger ? o.triggerPx : o.limitPx, err, parts), false;
    if (err) return st !== undefined && done(false), toast.error(`${what} not moved: ${readable(o.coin, err)}`, sideOf(d.isBuy)), false;
    if (typeof st !== 'object' || 'error' in st) return true;
    const { oid } = 'resting' in st ? st.resting : st.filled;
    done(oid);
    reprove();
    moved(o.oid, oid);
    if (!o.isTrigger) sweep.late++, void cutMoved({ s, user, parts }, o, d, open, oid).catch(() => {}).finally(() => sweep.late--);
    return true;
  } catch (e) {
    const unsure = unproven(e);
    if (unsure) void lostMove(user, o, open, done);
    else done(false);
    if (!unsure || !slow()) toast.error(`${what} ${unsure ? 'move not confirmed' : 'not moved'}: ${failure(e)}${unsure ? ': check Open orders' : ''}`, sideOf(d.isBuy));
    return false;
  } finally {
    sweep.late--;
  }
}

const statusOf = (user: string, oid: number) => orderInfo<any>({ type: 'orderStatus', user, oid }).then((r) => (r?.status === 'order' ? r.order : null), () => null);
/** What an order had left when a move replaced it, or null after 10 s without an answer. HL moves no filled order, so 0 is none. */
async function leftOf(user: string, oid: number): Promise<number | null> {
  const until = Date.now() + 12_000;
  for (const wait of [0, 500, 1500, 3000, 5000]) {
    await sleep(wait);
    if (Date.now() > until) break;
    const r = await statusOf(user, oid);
    if (r && r.status !== 'open') return Number(r.order.sz) || null;
  }
  return null;
}
const lotsOf = (coin: string, x: number) => roundSz(Math.max(0, Number(x.toFixed(8))), asset(coin).szDecimals);
const filledOnTheWay = (o: OpenOrder, extra: number) => `${fmtSz(extra, asset(o.coin).szDecimals)} ${nameOf(o.coin)} of your ${o.side === 'B' ? 'buy' : 'sell'} filled before it moved`;

/** A move whose answer was lost can still have run, and nothing names the order it made. */
async function lostMove(user: string, o: OpenOrder, open: number, done: (oid: false) => void) {
  const r = await statusOf(user, o.oid);
  if (r?.status === 'open' && near(Number(r.order.limitPx), o.limitPx) && near(Number(r.order.sz), o.sz)) done(false);
  const left = o.isTrigger ? null : await leftOf(user, o.oid);
  const extra = left === null ? 0 : lotsOf(o.coin, open - left);
  await moving.get(o.oid)?.done;
  if (extra && !movedTo.has(o.oid)) toast.sticky(`${filledOnTheWay(o, extra)}${onAccount(user)}: if it rests at the new price it is that much too big. Check Open orders`);
}

/** HL starts a moved order afresh at the size sent, so what of the old one filled on the way, or was not yet reported (HL can hold a fill back for some 5 s), would trade twice. `open`: its size as known when the move left. */
async function cutMoved(by: { s: Signer; user: string; parts: Part[] }, o: OpenOrder, d: Draft, open: number, oid: number): Promise<void> {
  const { szDecimals } = asset(o.coin);
  const left = (await leftOf(by.user, o.oid)) ?? openSize(o);
  const extra = lotsOf(o.coin, open - left);
  if (!extra) return;
  const now = lotsOf(o.coin, d.sz - filledSizeOf({ coin: o.coin, oid }));
  const rest = lotsOf(o.coin, now - extra);
  const told = filledOnTheWay(o, extra);
  const over = (why: string) => void toast.sticky(`${told}${onAccount(by.user)}: ${why}`);
  if (!now) return over('the changed order then filled whole, that much more than you asked for. Check Positions');
  if (replaced(oid)) return over('it was moved again meanwhile. Check its size in Open orders');
  if (!rest || d.px * rest < MIN_NOTIONAL) {
    if (by.parts.some((p) => p.tp || p.sl)) return over('it is that much too big, and cancelling it would cancel its TP/SL too. Check Open orders');
    over(`the rest${rest ? `, under the ${minLabel(o.coin)} minimum,` : ''} is being cancelled`);
    return void (await cancelOrders([{ ...o, oid }]));
  }
  const cut = { ...d, sz: rest };
  const sent = sendAction(by.s, modifyTo(o, oid, cut), LAST_ANSWER_MS);
  hold(oid, sent);
  const st = await sent.then(([st]) => st, (e: Error) => ({ error: failure(e) }));
  const err = st === undefined ? 'no status' : statusError(st);
  if (err && ORIGINAL_GONE.test(err)) return tellGone(o, now, d.px, err, by.parts);
  if (err && /cannot modify/i.test(err)) return over('it then filled, moved or was cancelled before the rest could be cut. Check Open orders and Positions');
  if (typeof st !== 'object' || 'error' in st) return over(`the rest may not be cut (${err ?? 'no answer'}). Check Open orders and Positions`);
  const next = 'resting' in st ? st.resting.oid : st.filled.oid;
  moved(oid, next);
  toast.info(`${told}: the rest is cut to ${fmtSz(rest, szDecimals)}`);
  return cutMoved(by, { ...o, oid, sz: d.sz, origSz: d.sz, origSzKnown: true }, cut, now, next);
}

/** The reduce-only TPs or SLs of a long or short in `coin`, but for trailing stops. */
export const exitsOf = (coin: string, long: boolean, tp: boolean) =>
  openOrders.list.filter((o) => o.coin === coin && o.isTrigger && !isTrailing(o) && o.reduceOnly && o.side === (long ? 'A' : 'B') && o.orderType.startsWith('Take') === tp);

function positionExitAt(coin: string, px: number) {
  assertPositionsLoaded();
  assertOrdersLoaded();
  const p = positionOf(coin);
  if (!p?.szi) throw new Error(`no ${coin} position`);
  const mark = markOf(coin);
  if (Math.abs(px - mark) < tickSize(mark, asset(coin)) / 2) throw new Error('TP/SL at mark: not placed');
  const long = p.szi > 0;
  const tp = long ? px > mark : px < mark;
  return { p, long, tp, orders: exitsOf(coin, long, tp) };
}

/** What stays behind when an exit closes the position: a trigger on its side that is not reduce-only. */
export function plainTrigger(coin: string): string {
  const long = (positionOf(coin)?.szi ?? 0) > 0;
  const o = openOrders.list.find((o) => o.coin === coin && o.isTrigger && !isTrailing(o) && !o.reduceOnly && o.side === (long ? 'A' : 'B'));
  return o ? `The ${o.orderType.startsWith('Take') ? 'take' : 'stop'} order at ${fmtPx(o.triggerPx, asset(coin).szDecimals)} is not reduce-only: it stays when an exit closes the position, and can then open a ${long ? 'short' : 'long'}.` : '';
}

/** A position drag can move a single matching reduce-only exit or add an exit when none exists. */
export function positionExitForDrag(coin: string, px: number) {
  const { long, tp, orders } = positionExitAt(coin, px);
  const kind = tp ? 'TP' : 'SL';
  const order = orders.at(0);
  if (orders.length > 1) throw new Error(`Multiple ${kind} orders: drag each one's label on the chart, or cancel one in Open orders`);
  if (order) movedDraft(order, px, order.sz);
  return { tp, order, side: long ? 'A' : 'B' };
}

/** A TP (px on the profit side of mark) or SL, a reduce-only trigger market for the whole position or for `sz` of it; refused while the position has one of that kind. */
export async function addPositionExit(coin: string, px: number, sz?: number): Promise<boolean> {
  const { p, long, tp, orders } = positionExitAt(coin, px);
  if (orders.length) throw new Error(`${coin} already has ${tp ? 'a TP' : 'an SL'}: drag that one`);
  if (sz && ledger.entries.some((e) => e.kind === 'tpsl' && e.coin === coin && e.exit === (tp ? 'tp' : 'sl') && unsettled(e) && Date.now() - e.t < LAST_ANSWER_MS)) throw new Error(`the last ${coin} ${tp ? 'TP' : 'SL'} may still land: wait 10 s, then check Open orders`);
  const drafts = tpslDrafts(coin, long, sz ?? Math.abs(p.szi), tp ? px : null, tp ? null : px, settings.tpsl.slippage);
  // An unknown (dropped or 429'd post) is not an accepted exit. A sized exit stands alone; a whole-position one follows the position.
  return (await place('tpsl', coin, drafts, sz ? 'na' : 'positionTpsl')).every((e) => e.state === 'resting' || e.state === 'filled');
}
