import { feeFor } from '$lib/account/fees.svelte';
import { inventory, positionOf, type Position } from '$lib/account/inventory.svelte';
import { isTrailing, openOrders, type OpenOrder } from '$lib/account/orders.svelte';
import { bbo } from '$lib/market/book.svelte';
import { market } from '$lib/market/market.svelte';
import { dexOf, meta, symOf, type Asset } from '$lib/market/meta.svelte';
import { ledger } from '$lib/exchange/ledger.svelte';
import { chases } from '$lib/orders/chase.svelte';
import { exitsOf, liveOid, moving } from '$lib/orders/execute';
import { fillTicket, unusable } from '$lib/orders/fillTicket';
import { markOf } from '$lib/orders/size';
import { ticket } from '$lib/orders/ticket.svelte';
import { RELINK, session, viewAddress } from '$lib/session/session.svelte';
import { cutPx, roundSz, tickSize } from '$lib/signing/wire';
import { net } from '$lib/transport/network';
import { socket } from '$lib/transport/ws.svelte';
import { ui } from '$lib/ui/state.svelte';
import { fmtAddr, fmtNum, fmtPx, fmtSz } from '$lib/util/format';
import { load, note } from '$lib/util/storage';
import { agent, askedAbout, type Choice, type Mark, type Seen } from './agent.svelte';

type Kind<K extends Choice['kind']> = Extract<Choice, { kind: K }>;
/** Why a choice cannot run: a few words beside it, and the sentence in its tooltip. */
type Why = [short: string, sentence: string];
export type Part = { text: string; tone?: 'buy' | 'sell' };
/** One choice as the page shows it. Label, amounts, checks and `open` all come from the same fields, so a button cannot say one thing and do another. `fills`: whether its limit would trade now; `filled`: the order form holds it; `keep`: `done` is final and outlives a reload. */
export type View = { label: string; beside: Part[]; fills?: boolean; warn: string[]; title: string; off?: Why; done?: string; filled?: boolean; keep?: boolean; open: () => void; orders?: OpenOrder[] };
type Ctx = { coin: string; seen: Seen; a: Asset; mark: number; p?: Position; sent: (text: string) => void };
type Leg = { name: string; px: number };
/** A choice that is over and was not done: no row shows it. */
const OVER: View = { label: '', beside: [], warn: [], title: '', open: () => {} };

export const HOUR = 3_600_000;
const sideOf = (szi: number) => (szi > 0 ? 'long' : 'short');
const money = (n: number): Part => ({ text: `${n < 0 ? '−' : '+'}$${fmtNum(Math.abs(n), Math.abs(n) < 10 ? 2 : 0)}`, tone: n < 0 ? 'sell' : 'buy' });
const joined = (parts: Part[]) => parts.flatMap((p, i) => (i ? [{ text: ' · ' }, p] : [p]));
/** The price as Hyperliquid takes it, so the button names what is sent. */
const cut = (px: number | undefined, a: Asset) => (px ? Number(cutPx(String(px), a)) : 0);
const show = (px: number, a: Asset) => fmtPx(px, a.szDecimals);
/** What closing sz of the position at px makes, before the closing fee. */
const result = ({ p }: Ctx, sz: number, px: number) => (px - p!.entryPx) * Math.sign(p!.szi) * sz;
/** A limit at px would trade now; undefined at market. */
const crosses = (coin: string, buy: boolean, px: number, mark: number) => {
  const touch = (coin === market.coin && (buy ? bbo.ask : bbo.bid)) || mark;
  return px ? (buy ? px >= touch : px <= touch) : undefined;
};

const resized = ({ coin, seen, p }: Ctx) => (p && p.szi !== seen.szi ? [`Now ${fmtSz(Math.abs(p.szi))} ${symOf(coin)}`] : []);
const was = (x: Ctx) => (resized(x).length ? ` The position was ${fmtSz(Math.abs(x.seen.szi))}.` : '');
function position({ seen, p }: Ctx): Why | undefined {
  if (!p?.szi) return ['Position closed', 'The position this was for is closed.'];
  if (Math.sign(p.szi) !== Math.sign(seen.szi)) return [`Now ${sideOf(p.szi)}`, `You are ${sideOf(p.szi)} now; this was for another position.`];
}
/** Price at a stop or target already, or within a tick, where Hyperliquid would trigger it at once. */
const reached = (long: boolean, { name, px }: Leg, price: number, a: Asset) => (((name === 'TP') === long) ? px <= price : px >= price) || Math.abs(px - price) < tickSize(price, a) / 2;
function past(long: boolean, legs: Leg[], { mark, a }: Ctx): Why | undefined {
  if (!mark) return;
  const gone = legs.find((l) => reached(long, l, mark, a));
  return gone && [`Past ${gone.name}`, `Price is ${show(mark, a)}, past the ${gone.name} at ${show(gone.px, a)}.`];
}

function exits(c: Kind<'exits'>, x: Ctx): View {
  const { coin, a, p, seen, mark } = x, held = Math.abs(p?.szi ?? 0), long = seen.szi > 0;
  const legs = (['SL', 'TP'] as const).map((name) => ({ name, px: cut(name === 'SL' ? c.sl : c.tp, a), rests: exitsOf(coin, long, name === 'TP') })).filter((l) => l.px);
  const left = legs.filter((l) => !l.rests.some((o) => o.triggerPx === l.px));
  if (!mark && left.length) return OVER;
  const verb = (l: (typeof legs)[number]) => (l.rests.length ? 'Move' : 'Set');
  const words = left.map((l, i) => `${!i ? `${verb(l)} ` : verb(l) === verb(left[0]) ? '' : `${verb(l).toLowerCase()} `}${l.name}${l.rests.length ? ' to' : ''} ${show(l.px, a)}`);
  /** How much its orders at that price, or the one it would move, close; size 0 is the whole position. */
  const covers = (l: (typeof legs)[number]) => {
    const there = l.rests.filter((o) => o.triggerPx === l.px), own = there.length || l.rests.length > 1 ? there : l.rests;
    return own.length && own.every((o) => o.sz) ? Math.min(held, Number(own.reduce((sum, o) => sum + o.sz, 0).toFixed(8))) : held;
  };
  const beside = p ? joined(left.map((l) => money(result(x, covers(l), l.px) - covers(l) * l.px * feeFor(coin).taker))) : [];
  const many = left.find((l) => l.rests.length > 1), sl = left.find((l) => l.name === 'SL');
  return {
    label: words.join(' · '), beside,
    warn: [...legs.filter((l) => covers(l) < held).map((l) => `${l.name} covers ${fmtSz(covers(l))} of ${fmtSz(held)}`), ...resized(x)],
    done: legs.length > left.length && !left.length && !position(x) ? legs.map((l) => `${l.name} ${show(l.px, a)}`).join(' · ') : undefined,
    title: `After fees, before funding and slippage.${was(x)}`,
    off: position(x) ?? past(long, left, x)
      ?? (sl && p?.liqPx && (long ? sl.px <= p.liqPx : sl.px >= p.liqPx) ? ['Beyond liquidation', `The stop at ${show(sl.px, a)} is beyond liquidation at ${show(p.liqPx, a)}.`] : undefined)
      ?? (many && [`${many.rests.length} ${many.name} orders`, `${many.rests.length} ${many.name} orders: drag each one's label on the chart, or cancel one in Open orders.`]),
    open: () => (ui.overlay = { kind: 'positionTpsl', coin, focus: left[0].name, tp: left.find((l) => l.name === 'TP')?.px, sl: left.find((l) => l.name === 'SL')?.px })
  };
}

function close(c: Kind<'close'>, x: Ctx): View {
  const { coin, a, p, mark, sent } = x, held = Math.abs(p?.szi ?? 0), sz = roundSz((held * c.pct) / 100, a.szDecimals), px = cut(c.px, a);
  return {
    label: `Close ${c.pct === 100 ? 'all' : `${c.pct}%`}${px ? ` at ${show(px, a)}` : ''}`,
    beside: p ? [money(result(x, sz, px || mark))] : [],
    fills: crosses(coin, x.seen.szi < 0, px, mark),
    warn: resized(x),
    title: `Before the closing fee, funding and slippage.${was(x)}`,
    off: position(x) ?? (sz ? undefined : ['Too small', `The size rounds to 0 ${symOf(coin)}.`]),
    open: () => (ui.overlay = { kind: 'close', coin, limit: !!px, pct: c.pct, px: px || undefined, sent: () => sent('Close sent') })
  };
}

function order(c: Kind<'order'>, x: Ctx): View {
  const { coin, a, p, mark, seen } = x, buy = c.side === 'buy', size = roundSz(c.size, a.szDecimals), [px, sl, tp] = [cut(c.px, a), cut(c.sl, a), cut(c.tp, a)];
  const legs: Leg[] = [{ name: 'SL', px: sl }, { name: 'TP', px: tp }].filter((l) => l.px), kind = px ? 'limit' : 'market';
  const placed = ledger.entries.filter((e) => e.t >= seen.at && e.coin === coin && e.kind === kind && e.isBuy === buy && e.sz === size && (!px || e.px === px) && e.state !== 'error');
  if (!mark && !placed.length) return OVER;
  const wrong = px ? legs.find((l) => reached(buy, l, px, a)) : undefined;
  // An entry away from price can have a target price was past all along: only one it passed since the answer is over.
  const ahead = legs.filter((l) => !px || l.name === 'SL' || !reached(buy, l, seen.px, a));
  // From flat, a position is the first part of the same plan.
  const flipped = !!seen.szi && Math.sign(p?.szi ?? 0) !== Math.sign(seen.szi);
  return {
    label: `${buy ? 'Buy' : 'Sell'} ${fmtSz(size)} ${px ? `at ${show(px, a)}` : 'at market'}`,
    beside: legs.length ? [{ text: legs.map((l) => `${l.name} ${show(l.px, a)}`).join(' · ') }] : [],
    fills: mark ? crosses(coin, buy, px, mark) : undefined, warn: placed.length ? [] : resized(x),
    title: `Fills the ticket. ${p?.szi ? 'Adds to your' : 'Opens a'} ${buy ? 'long' : 'short'}.`,
    done: placed.length ? 'Order sent' : undefined, keep: placed.some((e) => e.state === 'resting' || e.state === 'filled'),
    filled: market.coin === coin && ticket.kind === kind && ticket.isBuy === buy && ticket.unit === 'coin' && ticket.size === size
      && (!px || Number(ticket.px) === px) && Number(ticket.tpsl && ticket.sl) === sl && Number(ticket.tpsl && ticket.tp) === tp,
    off: (flipped ? (p?.szi ? position(x) : ['Position closed', 'The position this was for is closed.']) : undefined)
      ?? (p?.szi && buy !== p.szi > 0 ? [`Now ${sideOf(p.szi)}`, `You are ${sideOf(p.szi)}: close it with Close instead.`] : undefined)
      ?? (wrong && ['Bad price', `The ${wrong.name} at ${show(wrong.px, a)} is on the wrong side of ${show(px, a)}.`])
      ?? (size > 0 ? past(buy, ahead, x) : ['Too small', `The size rounds to 0 ${symOf(coin)}.`]),
    open: () => void fillTicket({ coin, side: c.side, kind, px: px || null, size, unit: 'coin', tp: tp || null, sl: sl || null })
  };
}

const SIDES = { B: 'buy', A: 'sell' } as const;
/** The open order an answer's id stands for now: a running chase places its own again under a new id. */
function openAs(oid: number) {
  const chase = chases.list.find((c) => c.state !== 'stopped' && c.oids.includes(oid));
  return openOrders.list.find((o) => o.oid === oid || (!!chase?.cloid && o.cloid === chase.cloid));
}
/** Moved, and the order it became still rests or is being placed. */
const movedOnly = (oid: number) => moving.has(liveOid(oid)) || (liveOid(oid) !== oid && openOrders.list.some((o) => o.oid === liveOid(oid)));
function cancel(c: Kind<'cancel'>, { coin, a, p }: Ctx): View {
  const known = c.oids.map(openAs), lost = c.oids.filter((_, i) => !known[i]), moved = lost.filter(movedOnly).length, gone = lost.length - moved;
  // A stop, a take profit or another market's order is never cancelled from here.
  const orders = [...new Set(known)].filter((o) => o !== undefined).filter((o) => o.coin === coin && !o.isTrigger && !isTrailing(o)).sort((x, y) => y.limitPx - x.limitPx);
  const prices = orders.map((o) => o.limitPx), [low, high] = [Math.min(...prices), Math.max(...prices)];
  const what = orders.every((o) => o.side === orders[0].side) ? SIDES[orders[0]?.side] : 'order', opening = new Set(orders.filter((o) => !o.reduceOnly).map((o) => o.side));
  const way = opening.size === 1 && sideOf(opening.has('B') ? 1 : -1), total = orders.reduce((sum, o) => sum + o.sz, 0);
  const effect = !opening.size ? ' Reduce-only.' : !way || !p?.szi ? '' : sideOf(p.szi) === way ? ` Adds to your ${way}.` : ` Can open a ${way} once you are flat.`;
  return {
    label: orders.length ? `Cancel ${orders.length} ${what}${orders.length === 1 ? '' : 's'}` : '', orders,
    beside: orders.length ? [{ text: low === high ? show(low, a) : `${show(low, a)}–${show(high, a)}` }] : [],
    warn: [...(moved ? [`${moved} moved`] : []), ...(gone ? [`${gone} already gone`] : []), ...(opening.size && !p?.szi ? [`Would open ${way ? `a ${way}` : 'positions'}`] : [])],
    title: [`${fmtSz(total)} ${symOf(coin)}.${effect}`, ...orders.slice(0, 12).map((o) => `${o.side === 'B' ? 'Buy' : 'Sell'} ${fmtSz(o.sz)} ${symOf(coin)} at ${show(o.limitPx, a)}`)].join('\n'),
    off: orders.length ? undefined : moved ? ['Moved', 'Moved since this answer: see Open orders.'] : ['Already gone', 'Already filled or cancelled.'],
    open: () => {}
  };
}

const theirs = (seen: Seen) => seen.account.toLowerCase() !== viewAddress()?.toLowerCase();
const known = () => inventory.loaded && openOrders.loaded && meta.loaded;
/** Why nothing for this account and market can run now. */
function blocked(coin: string, seen: Seen): Why | undefined {
  if (theirs(seen)) return ['Other account', `For account ${fmtAddr(seen.account)}.`];
  if (!session.master) return ['Watch-only', 'Watch-only view: connect this wallet to trade.'];
  if (session.readOnlyReason) return ['Read-only', `${session.readOnlyReason}.`];
  if (!session.agent || !session.holdsSigner) return ['Trading off', session.linked ? `${RELINK}.` : 'Enable trading first.'];
  if (!net.isMainnet) return ['Other network', 'This answer is for mainnet.'];
  if (!known() || inventory.broken.includes(dexOf(coin))) return ['Loading…', 'Loading your account.'];
  if (!socket.live) return ['Loading…', 'Reconnecting to Hyperliquid.'];
  const a = meta.byName.get(coin), why = unusable(coin);
  if (why) return a && !a.isDelisted ? ['Loading…', 'Loading the market list.'] : [a ? 'Delisted' : 'Not listed', `${why}.`];
}

/** What a choice says and does now. Nothing here sends: a click opens a filled dialog or fills the order form, and a cancel asks once more. One that is not `live` shows only whether it was done, and reads no price for it: a log can hold hundreds. */
export function view(c: Choice, coin: string, seen: Seen, sent: (text: string) => void, live = true): View {
  const off = blocked(coin, seen), a = meta.byName.get(coin);
  let mark = 0;
  try { if (live) mark = markOf(coin); } catch { /* not in yet: said below */ }
  if (!live && (!a || !known() || theirs(seen) || c.kind === 'close' || c.kind === 'cancel')) return OVER;
  if (!a || (live && !mark) || !known() || theirs(seen)) return { label: plain(c), beside: [], warn: [], title: '', off: off ?? ['Loading…', 'No price yet.'], open: () => {} };
  const { px, sl, tp } = c as { px?: number; sl?: number; tp?: number };
  if ([px, sl, tp].some((n) => n && !cut(n, a))) return { label: plain(c), beside: [], warn: [], title: '', off: off ?? ['Bad price', `Below the smallest price step of ${symOf(coin)}.`], open: () => {} };
  const x: Ctx = { coin, seen, a, mark, p: positionOf(coin), sent };
  const v = c.kind === 'exits' ? exits(c, x) : c.kind === 'close' ? close(c, x) : c.kind === 'order' ? order(c, x) : cancel(c, x);
  return { ...v, label: v.label || plain(c), title: `${c.recommended ? 'Recommended. ' : ''}${v.title}`, off: off ?? v.off };
}
/** A choice whose account or market cannot be read: what it was, without figures that need them. */
const plain = (c: Choice) => (c.kind === 'exits' ? `Set ${[c.sl && `SL ${fmtSz(c.sl)}`, c.tp && `TP ${fmtSz(c.tp)}`].filter(Boolean).join(' · ')}` : c.kind === 'close' ? `Close ${c.pct === 100 ? 'all' : `${c.pct}%`}` : c.kind === 'order' ? `${c.side === 'buy' ? 'Buy' : 'Sell'} ${fmtSz(c.size)}` : `Cancel ${c.oids.length} order${c.oids.length === 1 ? '' : 's'}`);

/** What was sent from a choice, by message id and index; live orders alone say whether an exit is set. */
const USED = 'trade-ui:ai-used', LEVELS = 'trade-ui:ai-levels';
type Used = Record<string, { at: number; text: string }>;
export const used = $state({ list: load<Used>(USED, {}) ?? {} });
export function use(key: string, text: string) {
  note(USED, key, { at: Date.now(), text }, 100);
  reload();
}
/** Another tab may have acted on the same answer. */
export const reload = () => void (used.list = load<Used>(USED, {}) ?? {});
/** The cancel waiting for its second click. Shared, so arming one drops another and Esc drops it before it closes anything. */
export const armed = $state({ key: '' });

/** A price getliq 0.9.4 drew in answer to a question, as the exit it can be. Decided once, as it arrives: a level price has crossed since is off, never turned into the other exit. */
export type Level = Seen & { turn: number; sl?: number; tp?: number };
export const levels = $state({ list: load<Record<string, Level>>(LEVELS, {}) ?? {} });
const ARRIVED_MS = 60_000, AFTER_REPLY_MS = 10_000;
function levelOf(m: Mark): Level | undefined {
  const p = positionOf(m.coin), account = viewAddress();
  if (m.type !== 'level' || !m.a || !p?.szi || !account || !(m.tone === 'invalidation' || /\b(sl|tp)\b|stop|target/i.test(m.label))) return;
  const thread = agent.chats.find((c) => {
    const q = c.mark.coin === m.coin && askedAbout(c.mark.id), reply = q && c.messages.find((r) => r.role === 'assistant' && r.created >= q.at);
    return q && q.account === account && m.created >= q.at && m.created <= (reply ? reply.created + AFTER_REPLY_MS : Infinity);
  });
  const mark = thread && markOf(m.coin);
  return mark ? { account, szi: p.szi, px: mark, at: Date.now(), turn: askedAbout(thread.mark.id).at, [(m.a > mark) === p.szi > 0 ? 'tp' : 'sl']: m.a } : undefined;
}
/** Keeps what each new level can be. */
export function noteLevels() {
  for (const m of agent.marks) {
    if (m.author === 'user' || levels.list[m.id] || Date.now() - m.created > ARRIVED_MS) continue;
    let level: Level | undefined;
    try { level = levelOf(m); } catch { /* no price yet: asked again when it comes */ }
    if (!level) continue;
    note(LEVELS, m.id, level, 50);
    levels.list = load<Record<string, Level>>(LEVELS, {});
  }
}

const turns = $derived.by(() => {
  const at = new Map<string, number>();
  const see = (coin: string, t: number) => void (t > (at.get(coin) ?? 0) && at.set(coin, t));
  for (const { mark, messages } of agent.chats) for (const m of messages) if (m.choices) see(mark.coin, m.created);
  for (const m of agent.marks) if (levels.list[m.id]) see(m.coin, levels.list[m.id].turn);
  return at;
});
const answers = (coin: string) => agent.chats.filter((c) => c.mark.coin === coin).flatMap((c) => c.messages.filter((m) => m.choices));
/** When the newest advice on this coin was given: anything older no longer acts. */
export const newestOf = (coin: string) => turns.get(coin) ?? 0;
/** An answer already offers this level's price, so its own row would repeat it. */
export const offered = (mark: Mark) => mark.type === 'level' && answers(mark.coin).some((m) => m.choices!.some((c) => c.kind === 'exits' && [c.sl, c.tp].includes(mark.a!)));
