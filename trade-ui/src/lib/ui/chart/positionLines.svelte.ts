import { LineStyle, type IPriceLine, type ISeriesApi, type ISeriesPrimitive, type LineWidth, type Time } from 'lightweight-charts';
import { untrack } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import { liqDist, positionOf, type Position } from '$lib/account/inventory.svelte';
import { isTrailing, openOrders, type OpenOrder } from '$lib/account/orders.svelte';
import { bbo } from '$lib/market/book.svelte';
import { market } from '$lib/market/market.svelte';
import { meta, quoteOf } from '$lib/market/meta.svelte';
import { cancelOpenOrder, chaseOwning } from '$lib/orders/chase.svelte';
import { addPositionExit, closePosition, exitsOf, moveOrder, moveRefusal, openSize, plainTrigger, positionExitForDrag } from '$lib/orders/execute';
import { sweep } from '$lib/orders/sweep.svelte';
import { closing } from '$lib/orders/ticket.svelte';
import { editable, editOrder } from '$lib/ui/order/EditOrderModal.svelte';
import { session, viewAddress } from '$lib/session/session.svelte';
import { ui } from '$lib/ui/state.svelte';
import { settings } from '$lib/settings/settings.svelte';
import { priceDecimals, tickSize } from '$lib/signing/wire';
import { net } from '$lib/transport/network';
import { socket } from '$lib/transport/ws.svelte';
import { toast } from '$lib/ui/toast.svelte';
import { phone, watchBack } from '$lib/ui/touch';
import { fmtIn, fmtPct, fmtPx, fmtSz, fmtUsdShort, fundingAmount, pxDecimals } from '$lib/util/format';
import { load, save } from '$lib/util/storage';
import { aiView } from './aiMarks.svelte';
import { extremes, type Pt } from './extremes.svelte';
import { narrow } from './measure.svelte';
import { css, onTheme } from './theme.svelte';

type Kind = 'position' | 'liq' | 'order' | 'exit' | 'mfe' | 'mae';
interface Line { key: string; kind: Kind; price: number; parts: string[]; buy: boolean; name?: string; o?: OpenOrder; sz?: number; tag?: boolean; est?: string; pnl?: number; gain?: number; why?: string; hint?: string; px?: string; gone?: boolean }
interface Tag { key: string; price: number; under: boolean; y: number; left: number; w: number; over?: boolean }
interface Label extends Line, Tag { x: boolean; drag: boolean; hold: boolean; busy: boolean; group: string; cap: number; over: boolean; named: boolean }
interface Row { key: string; o: OpenOrder; cells: string[]; filled: number; projected: number; pnl?: number; phase: 'close' | 'flip' | 'add' | 'open'; x: boolean; busy: boolean; under: boolean; gone?: boolean }
interface Group extends Tag { buy: boolean; wide: number; label: string; text: string; members: string[]; rows: Row[]; up: boolean; room: number; vx: number; vy: number; span: number }
export interface Box { top: number; bot: number; left: number; w: number; t?: Tag; hit?: boolean }
interface Held { coin: string; key: string; from: number; px: number; ghost: IPriceLine; sent: boolean; why: string; end: () => void; positionContext?: string; exit?: ReturnType<typeof positionExitForDrag>; finger?: Finger }
/** A drag by finger: the account and, for its label or a TP or SL, the position it was made for, its label as last shown, whether its price ever moved, and, once it waits for the strip, the kind of exit a position's label sets and that kind's orders as they were; done once Hyperliquid accepted it; aim when a press held on the candles made it (see aim), by mouse too. */
interface Finger { account: string; aim?: boolean; position?: string; line?: Line; moved: boolean; wait: boolean; sz?: number; tp?: boolean; exits?: string; done: boolean }
type Strip = { at: 'drag' | 'wait'; l: Line; why: string; state: string; sent: boolean; verb: string; act: (send: boolean) => void } | { at: 'tip'; text: string };
const PAD = 8;
/** With more labels than this only those in the pane are drawn. */
const MANY = 60;
const GAP = 4;
export const SETTLE = 400;
const GRAB = 4;
const DEAD = 4;
const HOLD = 3000;
const LIFT = 300;
const AIM = 2000;
const SWIPE = 10;
const EDGE = 32;
const LOW = 100;
const STALE = 3000;
const USED = 'trade-ui:finger-drag';
// The library's type allows whole widths only, but it draws floor(width × pixel ratio) device pixels.
const MOVING = 1.5 as number as LineWidth;
const chased = (o?: OpenOrder) => !!o?.cloid && !!chaseOwning(o.coin, o.side === 'B', o.cloid);
const quiet = (l: Line) => l.kind === 'mfe' || l.kind === 'mae';
export const signed = (v: number) => ((r) => `${r >= 0 ? '+' : ''}${fmtUsdShort(r)}`)(Math.round(v * 100) / 100 || 0);
// lightweight-charts floors a price to the axis precision, so an averaged entry or a liquidation price is rounded first.
const round = (px: number, dec = 0) => Number(px.toFixed(pxDecimals(px, dec)));

/** Each line's label, centred on its line in the price pane (see follow): y and left in chart pixels, y -1 off the price pane; x when it has a ✕, busy while that ✕'s cancel is in flight or confirmed, under while a later label, the legend or the open group list overlaps it; cap the width an MFE or MAE label clips at off home (0: max), over while one is drawn over the legend's text; named while an order's label also shows its price, because the scale rounds it or a like order's line is under a label's height away. priced on the % scale, which shows no prices, so the orders' labels do. moving from a finger's lift until SETTLE after its change ends, when only its own label takes touches; strip what the chart's strip says of it, or a hint. */
export const lineLabels = $state({ shown: [] as Label[], groups: [] as Group[], open: '', size: 0, max: 0, priced: false, moving: false, strip: null as Strip | null, at: null as null | { y: number; right: number; pnl: number; text: string } });
// Measured widths of group labels by text, so a group can be placed by its longest label while it shows the short one.
const labelW = new Map<string, number>();
const widthKey = (label: string) => `${lineLabels.size}|${label}`;
export function measured(g: { w: number; label: string }, w: number) {
  g.w = w;
  if (labelW.size > 500) labelW.clear();
  if (w) labelW.set(widthKey(g.label), w);
}
export const toggleGroup = (key: string) => (lineLabels.open = lineLabels.open === key ? '' : key);
// Oids in flight or confirmed cancelled; an oid is never reused, so a confirmed one stays disabled until its order leaves the feed.
export const cancelling = new SvelteSet<number>();

/** The position label's ✕: the whole chart position at market, as `c` sends it. */
export async function closeLine(coin: string) {
  closing.n++;
  try { await closePosition(coin, 'market'); }
  catch (e) { toast.error((e as Error).message); }
  finally { closing.n--; }
}

/** A modify rests the order under a new oid and keeps its cloid. */
export const orderKey = (o: OpenOrder) => o.cloid ?? o.oid;
let kept = $state.raw<{ user: string | null; list: OpenOrder[] }>({ user: null, list: [] });
let releaseKept: ReturnType<typeof setTimeout> | undefined;
/** Orders cancelled here, whose rows stay, faded, until 2 s after the last Cancel, so a run of presses meets the rows it is aimed at. */
export const keptOrders = () => (kept.user === viewAddress() ? kept.list : []);
/** An order's own Cancel, on its chart line or its Open orders row. */
export function cancelLine(o: OpenOrder) {
  const user = viewAddress();
  kept = { user, list: [...keptOrders().filter((k) => orderKey(k) !== orderKey(o)), o] };
  clearTimeout(releaseKept);
  releaseKept = setTimeout(() => (kept = { user, list: [] }), 2000);
  cancelling.add(o.oid);
  sweep.late++;
  cancelOpenOrder(o)
    .catch((err) => (toast.error(err?.message || 'failed'), false))
    .then((ok) => ok || cancelling.delete(o.oid))
    .finally(() => sweep.late--);
}

/** What the position would have made at px, and how far px is from its entry. */
function gainAt(p: Position, px: number) {
  const pnl = Math.round((px - p.entryPx) * p.szi * 100) / 100;
  return { pnl, text: `${signed(pnl)}${p.entryPx > 0 ? ` (${fmtPct((px - p.entryPx) / p.entryPx)})` : ''}` };
}

const words = (...parts: (string | false)[]) => parts.filter(Boolean).join(' ');

function orderLine(o: OpenOrder, p: Position | undefined, dec: number | undefined, price = o.isTrigger ? o.triggerPx : o.limitPx): Line {
  const reduces = !!p && ((o.side === 'B') !== p.szi > 0 || o.reduceOnly);
  // A position TP/SL rests with size 0: it closes the whole position.
  const sz = o.sz || Math.abs(p?.szi ?? 0);
  const kind = !o.isTrigger ? '' : o.orderType.startsWith('Take') ? 'TP' : reduces ? 'SL' : 'Stop';
  // An order on the other side of the position shows its close PnL before fees.
  const pnl = p && (o.side === 'B') !== p.szi > 0 ? Math.round((price - p.entryPx) * Math.sign(p.szi) * Math.min(sz, Math.abs(p.szi)) * 100) / 100 : undefined;
  const estimate = pnl === undefined ? '' : signed(pnl);
  const move = o.isTrigger && estimate && p && p.entryPx > 0 ? fmtPct((price - p.entryPx) / p.entryPx) : '';
  const est = move ? `${estimate} (${move})` : estimate;
  const px = fmtPx(price, dec, meta.byName.get(o.coin)?.spot);
  // The label's colour tells the side and the price scale the price.
  const parts = [words(kind, lineLabels.priced && px), est, fmtSz(sz, dec)].filter(Boolean);
  const hint = words(o.side === 'B' ? 'Buy' : 'Sell', kind, px) + (move && p ? `\nPnL before fees\t${estimate}\nFrom entry ${fmtPx(p.entryPx, dec)}\t${move}` : '');
  return { key: `o${o.oid}`, kind: 'order', price, parts, buy: o.side === 'B', name: kind || (o.side === 'B' ? 'Buy' : 'Sell'), o, sz, tag: !o.isTrigger, est, pnl, hint, px };
}

/** The TP or SL a position-label drag would place or move to px. */
function exitLine(p: Position, px: number, dec: number | undefined, existing?: OpenOrder, tp = p.szi > 0 === px > (market.ctx?.markPx ?? p.entryPx)): Line {
  const long = p.szi > 0;
  const o = { coin: p.coin, side: long ? 'A' : 'B', isTrigger: true, orderType: tp ? 'Take Profit Market' : 'Stop Market', reduceOnly: true, sz: 0, limitPx: px, triggerPx: px, tif: null } as OpenOrder;
  return { ...orderLine(existing ?? o, p, dec, px), key: 'exit', kind: 'exit', o: undefined };
}

/** The best (MFE) and worst (MAE) PnL since the position opened, at the price it was seen, as a share of the largest cost basis held by then, with R against the SL nearest the entry while that SL risks a loss. */
function extremeLines(p: Position, dec: number | undefined): Line[] {
  const side = Math.sign(p.szi);
  const { mfe, mae } = extremes;
  if (!settings.chart.indicators.extremes.on || !extremes.key.startsWith(`${p.coin}:${side}:`) || !mfe || !mae) return [];
  const away = (o: OpenOrder) => Math.abs(o.triggerPx - p.entryPx);
  const sl = openOrders.list.filter((o) => o.coin === p.coin && o.isTrigger && o.reduceOnly && o.orderType.startsWith('Stop') && (o.side === 'B') !== side > 0).sort((a, b) => away(a) - away(b))[0];
  const risk = sl ? Math.abs(p.szi) * (p.entryPx - sl.triggerPx) * side : 0;
  const since = extremes.mode === 'since' ? ` · since ${new Date(extremes.since).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}` : '';
  const line = (kind: 'mfe' | 'mae', at: Pt): Line => {
    const r = risk > 0 ? ` · ${(Math.round((at.v / risk) * 10) / 10 || 0).toFixed(1)}R` : '';
    // The price and $ never clip; the rest does.
    const parts = [`${kind.toUpperCase()} ${fmtPx(at.px, dec)} · ${signed(at.v)}`, `(${fmtPct(at.v / at.base, 1)})${r}${since}${extremes.candles ? '' : ' · live'}`];
    return { key: kind, kind, price: round(at.px, dec), parts, buy: kind === 'mfe', pnl: at.v };
  };
  return [line('mfe', mfe), line('mae', mae)];
}

/** The side of the entry the mark is on, for the position line's colour. Apart from the lines, so a price frame redraws them only when it flips. */
const gain = $derived.by(() => {
  const p = positionOf(market.coin), mark = market.ctx?.markPx;
  return p ? Math.sign(mark ? (mark - p.entryPx) * Math.sign(p.szi) : p.uPnl) : 0;
});

/** The coin's lines, resting limits' tags first (they sit under every other label); a held drag shows its order's label at the held price, or for the position the exit it would place, with why that would be refused in place of its PnL. By finger the order's own label stays and the moving one says only what and where, as the strip has the rest. */
function linesFor(coin: string, held?: Held | null): Line[] {
  const dec = meta.byName.get(coin)?.szDecimals;
  const found = positionOf(coin);
  const p = found?.szi ? found : undefined;
  const mouse = held?.finger ? undefined : held;
  const at = (o: OpenOrder) => (mouse?.key === `o${o.oid}` ? mouse.px : undefined);
  const dragged = held?.key === 'position' ? 'exit' : held?.key;
  const refused = (l: Line): Line => (!mouse?.why || l.key !== dragged ? l : { ...l, parts: [...l.parts.slice(0, -1).filter((x) => x !== l.est), mouse.why, l.parts.at(-1)!], est: '', pnl: undefined, hint: undefined, why: mouse.why });
  const all = openOrders.list.filter((o) => o.coin === coin && !isTrailing(o)).map((o) => refused(orderLine(o, p, dec, at(o)))).sort((a, b) => b.price - a.price);
  const [tags, orders] = [all.filter((l) => l.tag), all.filter((l) => !l.tag)];
  const moved = held?.finger && openOrders.list.find((o) => `o${o.oid}` === held.key);
  const drawn = moved ? [orderLine({ ...moved, sz: openSize(moved) || moved.sz }, p, dec, held!.px)] : p && held?.key === 'position' ? [refused(exitLine(p, held.px, dec, held.exit?.order, held.finger?.tp))] : [];
  const exit = mouse ? drawn : drawn.map((l): Line => ({ ...l, key: 'exit', kind: 'exit', o: undefined, tag: false, parts: [`${l.name} ${l.px}`] }));
  if (!p) return [...tags, ...orders, ...exit];
  const pos: Line = { key: 'position', kind: 'position', price: round(p.entryPx, dec), parts: [`PnL ${fmtUsdShort(p.uPnl)}`, fmtSz(p.szi, dec)], hint: `Funding since open\t${fundingAmount(-p.fundingSinceOpen)}`, buy: p.szi > 0, pnl: p.uPnl, gain };
  const liq: Line[] = [];
  if (p.liqPx && p.liqPx > 0) {
    const price = `Liq ${fmtPx(p.liqPx, dec)}`;
    const distance = liqDist(p);
    const pnl = p.entryPx > 0 ? (p.liqPx - p.entryPx) * p.szi : NaN;
    const quote = quoteOf(p.coin);
    const amount = Number.isFinite(pnl) ? quote === 'USDC' ? fmtUsdShort(pnl) : fmtIn(pnl, quote) : '';
    const hint = amount ? `PnL if filled here\t${fmtIn(pnl, quote)}\nThe mark triggers it, and the fill can be worse. No liquidation fee, but a backstop liquidation takes the maintenance margin.` : undefined;
    liq.push({ key: 'liq', kind: 'liq', price: round(p.liqPx, dec), parts: amount ? [price, amount, `· ${distance}`] : [`${price} · ${distance}`], buy: false, est: amount, pnl, hint });
  }
  return [...tags, pos, ...liq, ...orders, ...exit, ...extremeLines(p, dec)];
}

/** Same-side resting limits (never a trigger, a chase's order or the one being dragged) whose lines at y, on the pane or past its edge, chain closer than h px (1.25 h within a group already), in runs of 3 or more. */
function clusters(list: Label[], h: number, y: (t: Label) => number | null, held?: string): Label[][] {
  const out: Label[][] = [];
  const at = new Map(list.map((t) => [t, y(t)]));
  const free = list.filter((t) => t.kind === 'order' && t.o && !t.o.isTrigger && !chased(t.o) && t.key !== held && at.get(t) !== null);
  for (const buy of [true, false]) {
    let run: Label[] = [];
    const flush = () => (run.length >= 3 && run.some((t) => !t.gone) && out.push(run), (run = []));
    for (const t of free.filter((t) => t.buy === buy).sort((a, b) => at.get(a)! - at.get(b)!)) {
      const prev = run.at(-1);
      if (prev && at.get(t)! - at.get(prev)! >= (t.group && t.group === prev.group ? h * 1.25 : h)) flush();
      run.push(t);
    }
    flush();
  }
  return out;
}

const byFill = (buy: boolean) => (a: Line, b: Line) => (buy ? b.price - a.price : a.price - b.price);

/** What each of these resting limits does to the position once those before it, from the market outward, have filled. */
function rowsOf(fills: Label[], coin: string, dec: number | undefined): Map<string, Row> {
  const p = positionOf(coin);
  const spot = meta.byName.get(coin)?.spot;
  const row = (t: Label, effect: Pick<Row, 'filled' | 'projected' | 'pnl' | 'phase'>, transition: string[]): [string, Row] =>
    [t.key, { key: t.key, o: t.o!, cells: [fmtPx(t.o!.limitPx, dec, spot), fmtSz(t.sz ?? 0, dec), ...transition], ...effect, x: t.x, busy: t.busy, under: true, gone: t.gone }];
  let position = p?.szi ?? 0;
  return new Map(fills.map((t) => {
    if (t.gone) return row(t, { projected: position, filled: 0, phase: 'close', pnl: undefined }, spot ? [] : ['']);
    // Spot has no position: a row only adds to what this group has filled.
    if (spot) {
      position = Number((position + (t.sz ?? 0)).toFixed(8));
      return row(t, { projected: position, filled: t.sz ?? 0, phase: 'close', pnl: undefined }, []);
    }
    const direction = t.buy ? 1 : -1;
    const opposing = position * direction < 0;
    const quantity = t.o!.reduceOnly ? opposing ? Math.min(t.sz ?? 0, Math.abs(position)) : 0 : t.sz ?? 0;
    const closed = opposing ? Math.min(quantity, Math.abs(position)) : 0;
    const opened = quantity - closed;
    // What this fill closes after the rows before it: the entry stays put while a position shrinks.
    const pnl = closed > 0 ? Math.round((t.o!.limitPx - p!.entryPx) * Math.sign(position) * closed * 100) / 100 : undefined;
    const phase: Row['phase'] = opened > 0 ? closed > 0 || position === 0 && !!p?.szi && Math.sign(p.szi) !== direction ? 'flip' : position === 0 ? 'open' : 'add' : 'close';
    position = Number((position + direction * quantity).toFixed(8));
    const transition = opened > 0 ? `${phase === 'flip' ? 'Flip to' : phase === 'open' ? 'Open' : 'Add to'} ${t.buy ? 'long' : 'short'} ${fmtSz(opened, dec)}` : '';
    return row(t, { projected: position, filled: quantity, phase, pnl }, [transition]);
  }));
}

/** Anchor the tag at the nearest visible order and list the run in fill order, from the market outward. `rowsBy` gives a side's rows. */
function groupOf(run: Label[], coin: string, dec: number | undefined, paneHeight: number, labelHeight: number, rowsBy: (buy: boolean) => Map<string, Row>): Group {
  const rows = [...run].sort(byFill(run[0].buy));
  const inset = Math.min(labelHeight, paneHeight) / 2;
  const at = rows.find((t) => t.y >= inset && t.y <= paneHeight - inset) ?? rows.find((t) => t.y >= 0) ?? rows[0];
  // If only an edge order is visible, keep the full group button inside the price pane.
  const y = at.y < 0 ? at.y : Math.max(inset, Math.min(at.y, paneHeight - inset));
  const spot = meta.byName.get(coin)?.spot;
  const effects = spot ? rowsOf(rows, coin, dec) : rowsBy(at.buy);
  const live = rows.filter((t) => !t.gone);
  const first = live[0].price, last = live.at(-1)!.price;
  const lo = fmtPx(Math.min(first, last), dec, spot), hi = fmtPx(Math.max(first, last), dec, spot);
  const range = `×${live.length} · ${lo === hi ? lo : `${lo}–${hi}`}`;
  return { key: `g${at.key}`, price: at.price, buy: at.buy, label: range, text: `${at.buy ? 'Buy' : 'Sell'} ${range}`, members: run.map((t) => t.key), rows: rows.map((t) => effects.get(t.key)!), under: false, y, left: PAD, w: 0, wide: 0, up: false, room: 0, vx: 0, vy: 0, span: 0 };
}

export const meets = (a: Box, gap: number) => (b: Box) => a.top < b.bot && b.top < a.bot && a.left < b.left + b.w + gap && b.left < a.left + a.w + gap;

/** The legend's text items in chart pixels, hit when one is or holds a control. */
export function legendBoxes(el: HTMLElement): Box[] {
  const o = el.getBoundingClientRect();
  return [...el.querySelectorAll('.legends .ohlc > *, .legends .ind > *')].map((n) => {
    const r = n.getBoundingClientRect();
    return { top: r.top - o.top, bot: r.bottom - o.top, left: r.left - o.left, w: r.width, hit: n.matches('button, summary') || !!n.querySelector('button, summary') };
  });
}

/** Puts each label on its line at home, stepping right past each box it meets; one that no longer fits goes back home (or to `back`), on top, and the labels it covers there lose their ✕. Returns the boxes placed. */
function place(list: Tag[], placed: Box[], h: number, home: number, fits: (x: number, t: Tag) => boolean, back = (_: Tag) => home): Box[] {
  for (const t of list) {
    const a: Box = { top: t.y - h / 2, bot: t.y + h / 2, left: home, w: t.w, t };
    for (let hit = placed.find(meets(a, GAP)); hit && t.y >= 0; hit = placed.find(meets(a, GAP))) a.left = hit.left + hit.w + GAP;
    a.left = fits(a.left, t) ? a.left : back(t);
    [t.left, t.under] = [a.left, placed.some((b) => !b.t && meets(a, 0)(b))];
    if (t.y < 0) continue;
    placed.filter(meets(a, 0)).forEach((b) => b.t && (b.t.under = true));
    placed.push(a);
  }
  return placed;
}

/** Where a label w wide on line y, h tall, first meets none of bs, from home rightwards. */
function slot(y: number, w: number, h: number, home: number, bs: Box[]) {
  const a: Box = { top: y - h / 2, bot: y + h / 2, left: home, w };
  for (let hit = bs.find(meets(a, GAP)); hit; hit = bs.find(meets(a, GAP))) a.left = hit.left + hit.w + GAP;
  return a.left;
}

/** A line for each group's label, taken in turn, and the total cost: one that place would lay over a label already placed (a phone often has no room for two side by side) moves to the nearest free line in the pane under the legend, if it can on its own orders' side of the position's label and of the groups placed (below for a buy's when `down`), and past the other labels where that is near. */
function stack(groups: Group[], position: Box[], others: Box[], text: Box[], h: number, home: number, room: number, top: number, bottom: number, down: boolean) {
  const placed = [...position];
  const ys = new Map<Group, number>();
  let cost = 0;
  for (const g of groups.filter((g) => g.y >= 0)) {
    const lean = g.buy === down ? h : -h;
    const own = g.y + lean / 2;
    const at = (y: number): Box => {
      const left = slot(y, g.w, h, home, [...text, ...placed]);
      return { top: y - h / 2, bot: y + h / 2, left: left + g.w <= room ? left : home, w: g.w };
    };
    const fits = (y: number) => !placed.some(meets(at(y), 0));
    const inside = (y: number) => y >= Math.min(g.y, top + h / 2) && y <= bottom - h / 2;
    const passed = (y: number) => [...ys.values()].filter((b) => (y - b) * lean < 0).length;
    const crossed = (y: number) => position.filter((b) => y - h / 2 < b.top !== own - h / 2 < b.top).length;
    const far = (y: number) => Math.abs(y - own) + 6 * h * (passed(y) + crossed(y) + Number([...ys.values()].includes(y))) + (others.some(meets(at(y), 0)) ? 2.5 * h : 0);
    const free = fits(g.y) && !passed(g.y) ? [{ y: g.y, far: 0 }] : [...placed, ...others].flatMap((b) => [b.top - h / 2, b.bot + h / 2]).filter((y) => inside(y) && fits(y)).map((y) => ({ y, far: far(y) }));
    const best = free.sort((a, b) => a.far - b.far)[0] ?? { y: g.y, far: 9 * h };
    cost += best.far;
    ys.set(g, best.y);
    placed.push(at(best.y));
  }
  return { ys, cost };
}

/** Draws the chart coin's position, liquidation and resting-order lines on `series` and keeps each one's label on its line, packed from the left so candles stay clear, left of x `newest()` (the newest bars) when that leaves over half the pane; kick() makes them follow a price scale change. Mirrors them into el's data-lines, and the position's MFE and MAE lines into data-extremes. `scale` turns the price scale's auto-scale back on, or widens it a little at its top or bottom. */
export function positionLines(series: ISeriesApi<'Candlestick'>, el: HTMLElement, newest: () => number | null, inset: () => number, legendBottom: () => number, ceiling: () => number, scale: { auto: () => void; widen: (top: boolean) => void; point: (e: MouseEvent) => void; /** Whether a finger's crosshair stays once it lifts, which also keeps the chart from panning. */ pin: (on: boolean) => void }) {
  const orderBadge = (side: string, panel: string) => {
    const channels = [1, 3, 5].map((i) => {
      const background = parseInt(panel.slice(i, i + 2), 16);
      const foreground = parseInt(side.slice(i, i + 2), 16);
      return Math.round(background + (foreground - background) * 0.28);
    });
    return `rgb(${channels.join(', ')})`;
  };
  const palette = () => {
    const buy = css('--buy'), sell = css('--sell'), panel = css('--panel');
    return { buy, sell, neutral: css('--dim'), bright: css('--bright'), orderBuy: orderBadge(buy, panel), orderSell: orderBadge(sell, panel) };
  };
  let color = palette();
  let drawn = new Map<string, { line: IPriceLine; l: Line }>();
  let held: Held | null = null;
  const ghostColor = (l: Line, why = '') => (l.buy !== (l.kind === 'position') ? color.buy : color.sell) + (why ? '50' : '');
  const style = (l: Line, groupedOrder = false, end = false) => {
    const gain = l.gain ?? 0;
    const base = l.kind === 'position' ? gain > 0 ? color.buy : gain < 0 ? color.sell : color.neutral : l.buy ? color.buy : color.sell;
    const order = l.kind === 'order';
    const alpha = order || (held?.finger && l.kind === 'position') ? '30' : l.kind === 'position' ? '99' : quiet(l) ? '60' : '';
    return {
      color: base + alpha,
      axisLabelVisible: !quiet(l) && (!groupedOrder || end),
      axisLabelColor: order ? l.buy ? color.orderBuy : color.orderSell : '',
      axisLabelTextColor: order ? color.bright : ''
    };
  };
  // Only a group's lowest and highest orders keep an axis label.
  // Plain, as each frame moves hundreds of them; the ones to draw are copied to lineLabels.shown.
  let labels = $state.raw<Label[]>([]);
  let from: Label[] = [];
  const readWidths = () => from.forEach((t, i) => (t.w = lineLabels.shown[i].w));
  const showLabels = () => {
    // A held label stays though it leaves the pane: its finger's events go to it.
    const next = labels.filter((t) => !t.group && !t.gone && (t.y >= 0 || labels.length <= MANY || (held && from.some((f) => f.key === t.key))));
    if (next.length !== from.length || next.some((t, i) => t !== from[i])) {
      const was = new Map(from.map((t, i) => [t, lineLabels.shown[i]]));
      lineLabels.shown = next.map((t) => was.get(t) ?? { ...t });
      from = next;
    }
    next.forEach(({ y, left, under, over, cap, named }, i) => Object.assign(lineLabels.shown[i], { y, left, under, over, cap, named }));
  };
  let sig = '';
  // Each side's rows, worked out once per relabel: a frame that only moves the labels takes them as they are.
  let sides = new Map<boolean, Map<string, Row>>();
  let rowsSig = '';
  const rowsBy = (buy: boolean) => {
    if (!sides.size) {
      const limits = labels.filter((t) => t.kind === 'order' && t.o && !t.o.isTrigger);
      sides = new Map([true, false].map((b) => [b, rowsOf(limits.filter((t) => t.buy === b).sort((x, y) => (b ? y.o!.limitPx - x.o!.limitPx : x.o!.limitPx - y.o!.limitPx)), market.coin, meta.byName.get(market.coin)?.szDecimals)]));
      rowsSig = sigOf([...sides.values()].flatMap((rows) => [...rows.values()]));
    }
    return sides.get(buy)!;
  };
  const sigOf = (rows: Row[]) => JSON.stringify(rows.map((r) => [r.key, r.cells, r.filled, r.projected, r.pnl, r.phase, r.x, r.busy, r.gone]));
  let grouped = new Set<string>();
  let ends = new Set<string>();
  const restyle = () => drawn.forEach((d, key) => d.line.applyOptions(style(d.l, grouped.has(key), ends.has(key))));
  const regroup = (next: Group[]) => {
    const s = JSON.stringify([meta.byName.get(market.coin)?.spot ? next.map((g) => sigOf(g.rows)) : rowsSig, next.map((g) => [g.key, g.label, g.text, g.members])]);
    if (s === sig) return next.forEach((g, i) => (lineLabels.groups[i].y = g.y));
    sig = s;
    grouped = new Set(next.flatMap((g) => g.members));
    ends = new Set(next.flatMap((g) => {
      const byPx = labels.filter((t) => t.group === g.key && !t.gone).sort((a, b) => a.price - b.price);
      return [byPx[0]?.key, byPx.at(-1)?.key].filter((k) => k !== undefined);
    }));
    restyle();
    const was = lineLabels.groups.find((g) => g.key === lineLabels.open);
    // An open list stays open while its group lives on, under a new anchor too; it closes once the group dissolves.
    if (was) lineLabels.open = next.find((g) => g.key === was.key || g.members.some((k) => was.members.includes(k)))?.key ?? '';
    lineLabels.groups = next;
  };
  const yOf = (price: number) => {
    const y = series.priceToCoordinate(price);
    return y === null || y < 0 || y > series.getPane().getHeight() ? -1 : Math.round(y);
  };
  const listBox = (g: Group | undefined, h: number): Box | undefined => {
    const r = g && el.querySelector('[data-testid=group-list]')?.getBoundingClientRect();
    if (!g || !r) return;
    const top = g.up ? g.y - h / 2 - r.height : g.y + h / 2;
    return { top, bot: top + r.height, left: g.left, w: r.width };
  };
  // Every label starts at the left and steps right only past what is already on its line.
  // An MFE or MAE label then steps right of the legend text and the other labels by its price and $ (head), clipping the rest at the room; where its head does not fit there it steps past the legend's controls only and draws over its text.
  // A label anything but an MFE or MAE label overlaps loses its ✕.
  // A ✕ that just became clear or moved (new label, or the one above or beside it went away) stays inert for SETTLE ms, so a double tap cannot cancel the order beneath.
  const clear = new Map<string, { at: number; left: number; y: number }>();
  let rowClear = new Map<string, number>();
  // Read on a resize, as a layout read in a frame is forced. tableW is the chart's own table, which can be a pixel short of el (the phone trims el past its edge).
  const table = el.querySelector('table');
  let width = el.clientWidth;
  let tableW = table?.clientWidth ?? width;
  // What placing reads besides the labels themselves; a frame where none of it moved and nothing is settling skips follow.
  const inputs = () => {
    const r = series.priceScale().getVisibleRange();
    const { mode, invertScale } = series.priceScale().options();
    return `${mode},${invertScale},${axisDigits()},${r?.from},${r?.to},${series.getPane().getHeight()},${width},${tableW},${series.priceScale().width()},${newest()},${inset()},${legendBottom()},${lineLabels.size},${lineLabels.shown.map((t) => t.w)},${lineLabels.groups.map((g) => g.w)}`;
  };
  const axisDigits = () => ((f) => ('precision' in f ? f.precision : undefined))(series.options().priceFormat);
  let seen = '';
  let banded = false;
  let solid: Box[] = [];
  let cross: number | null = null;
  /** The position's PnL at the crosshair's price, on its line beside the price scale, left of any label there; gone while a change is held, and where it has no room. */
  const hover = () => {
    const p = cross === null || held || !settings.chart.indicators.positions.on ? undefined : positionOf(market.coin);
    const px = p?.szi ? snap(cross!) : null;
    if (px === null) return void (lineLabels.at = null);
    const h = lineLabels.size, at = gainAt(p!, px);
    // Measured by its letters: 0.6 of the font, itself 0.92 of h / 1.4.
    const w = at.text.length * h * 0.4 + 8;
    const ai = aiView.labels.filter((l) => l.y >= 0).map((l) => ({ top: l.y - aiView.height / 2, bot: l.y + aiView.height / 2, left: l.left, w: l.w }));
    const boxes = [...solid, ...ai, ...(cross! - h / 2 < legendBottom() ? legendBoxes(el) : [])];
    const a: Box = { top: cross! - h / 2, bot: cross! + h / 2, left: tableW - series.priceScale().width() - GAP - w, w };
    for (let hit = boxes.find(meets(a, GAP)); hit; hit = boxes.find(meets(a, GAP))) a.left = hit.left - GAP - w;
    lineLabels.at = a.left < PAD + inset() ? null : { ...at, y: Math.round(cross!), right: a.left + w };
  };
  const follow = () => {
    seen = inputs();
    readWidths();
    const now = performance.now();
    const pane = tableW - series.priceScale().width();
    const lw = inset();
    const room = Math.min(pane, lw + Math.max((pane - lw) / 2, newest() ?? 0));
    const h = lineLabels.size;
    // A left label too wide for the pane even at home is clipped (its close PnL first) rather than run over the price axis.
    lineLabels.max = pane - PAD - lw - GAP;
    const paneH = series.getPane().getHeight();
    for (const t of labels) t.y = yOf(t.price);
    const dec = meta.byName.get(market.coin)?.szDecimals;
    const home = PAD + lw;
    // Keyed as Chart.svelte keys the group's element, which keeps its measured width under a new anchor.
    const widths = new Map(lineLabels.groups.map((g) => [g.rows[0].key, g]));
    const groups = clusters(labels, h, (t) => series.priceToCoordinate(t.price), held?.key).map((run) => groupOf(run, market.coin, dec, paneH, h, rowsBy));
    for (const g of groups) {
      const was = widths.get(g.rows[0].key);
      g.w = g.wide = labelW.get(widthKey(g.label)) ?? (was?.wide || 0);
    }
    // Each side from the market outward, so a group moved off its line pushes the next one on.
    groups.sort((a, b) => Number(b.buy) - Number(a.buy) || (a.buy ? b.price - a.price : a.price - b.price));
    const member = new Map(groups.flatMap((g) => g.members.map((k) => [k, g.key] as const)));
    for (const t of labels) t.group = member.get(t.key) ?? '';
    // The one under a finger is drawn over the others, which stay where they are.
    const lifted = held?.finger && labels.find((t) => t.kind === 'exit');
    if (lifted) Object.assign(lifted, { left: home, y: Math.max(h / 2, Math.min(series.priceToCoordinate(lifted.price) ?? 0, paneH - h / 2)) });
    const single = labels.filter((t) => !t.group && !t.gone && t !== lifted);
    const digits = axisDigits();
    const close = new Set<Label>();
    // The price scale's tags show only a side's colour, and overlapping ones are pushed up to two labels off their lines; sorted, so only neighbours are compared.
    const orders = labels.filter((t) => t.o).map((t) => ({ t, y: series.priceToCoordinate(t.price) ?? NaN, named: t.named, buy: Number(t.buy) })).filter((o) => o.y === o.y).sort((a, b) => a.buy - b.buy || a.y - b.y);
    orders.forEach((b, i) => {
      const a = orders[i - 1];
      if (a?.buy !== b.buy || b.y - a.y >= h * (a.named && b.named ? 2.5 : 2.25)) return;
      close.add(a.t).add(b.t);
    });
    const dragged = held?.finger ? undefined : held?.key === 'position' ? 'exit' : held?.key;
    for (const t of labels) t.named = !!t.px && (t.key === dragged || close.has(t) || (digits !== undefined && Number(t.price.toFixed(digits)) !== t.price));
    const boxes = (on: (t: Label) => boolean): Box[] => single.filter((t) => t.y >= 0 && on(t)).map((t) => ({ top: t.y - h / 2, bot: t.y + h / 2, left: home, w: t.w }));
    const [position, others] = [boxes((t) => t.kind === 'position'), boxes((t) => t.kind !== 'position' && !quiet(t))];
    // Legend text sits only above the price pane's first labels and under its bottom edge (the volume legend), so it is measured only when a label is there.
    banded = [...single, ...groups].some((t) => t.y >= 0 && (t.y - h / 2 < legendBottom() || t.y + h / 2 > paneH));
    const text = banded ? legendBoxes(el) : [];
    for (const b of position) {
      const left = slot(b.top + h / 2, b.w, h, home, text);
      if (left + b.w <= room) b.left = left;
    }
    const down = !series.priceScale().options().invertScale;
    // The side placed first can take the only room the other had (at a pane edge, or beside the entry), so both turns are tried.
    const arrange = () => {
      const turns = [down, !down].map((buy) => stack([...groups.filter((g) => g.buy === buy), ...groups.filter((g) => g.buy !== buy)], position, others, text, h, home, room, ceiling(), paneH, down));
      return turns[Number(turns[1].cost < turns[0].cost)].ys;
    };
    // A label on a group's line needs room beside it (9 heights where a phone clips it, see below), or it would cover the group's ▸: the group then drops its price range.
    const needs = (t: Label) => (phone.current && t.est ? Math.min(t.w, 9 * h) : t.w);
    const crowded = (g: Group, y: number) => single.some((t) => t.y >= 0 && !quiet(t) && t.kind !== 'position' && Math.abs(t.y - y) < h && home + g.w + GAP + needs(t) > pane - GAP);
    let ys = arrange();
    for (let tight: Group[]; (tight = groups.filter((g) => g.label.includes(' ') && crowded(g, ys.get(g) ?? Infinity))).length; ys = arrange()) {
      for (const g of tight) {
        g.label = g.label.split(' ')[0];
        g.w = labelW.get(widthKey(g.label)) ?? g.wide * 0.4;
      }
    }
    ys.forEach((y, g) => (g.y = y));
    regroup(groups);
    // On a phone a label on a group's line clips its close PnL to the room beside the group's tag, which it would else cover; with under 9 heights left its other parts would run over the axis.
    for (const t of single.filter((t) => t.o)) {
      const g = phone.current && t.est ? lineLabels.groups.find((g) => g.y >= 0 && Math.abs(g.y - t.y) < h) : undefined;
      const beside = g ? pane - GAP - home - g.w - GAP : 0;
      t.cap = beside >= 9 * h ? beside : 0;
    }
    const docked = place([...single.filter((t) => t.kind === 'position'), ...lineLabels.groups], [...text], h, home, (x, t) => x + t.w <= room).filter((b) => b.t);
    // Liquidation and trigger labels take their slots before resting limits; a crowded line may step past room (the newest bars), never onto the price axis. One that fits nowhere ends at that axis, so its ✕ stays clear of the position's label, which is drawn over it.
    const rest = single.filter((t) => !quiet(t) && t.kind !== 'position');
    const lefts = place([...rest.filter((t) => !t.tag), ...rest.filter((t) => t.tag)], [...text, ...docked], h, home, (x, t) => x + t.w <= pane - GAP, (t) => Math.max(home, pane - GAP - t.w)).filter((b) => b.t);
    const headOf = (t: Label) => (el.querySelector<HTMLElement>(`.tag.quiet[data-key="${t.key}"] > span`)?.offsetWidth ?? 0) + 2;
    const near = [...lefts];
    for (const t of single.filter(quiet)) {
      const head = headOf(t);
      const end = pane - GAP;
      const all = [...text, ...near];
      const past = slot(t.y, head, h, home, all);
      const over = past === home || past + head <= Math.min(room, end) ? null : slot(t.y, head, h, home, [...text.filter((b) => b.hit), ...near]);
      const x = over === null ? past : over + head <= end ? over : null;
      // Its clipped rest stops short of the first box right of it on its line (over the legend, of its controls and the other labels only).
      const wall = Math.min(end, ...(over === null ? all : all.filter((b) => b.hit || b.t)).filter((b) => b.left >= (x ?? home) && b.top < t.y + h / 2 && t.y - h / 2 < b.bot).map((b) => b.left - GAP));
      const cap = x === null ? 0 : Math.max(head, Math.min(over !== null ? Math.max(room, x + head) : x === home ? Infinity : room, wall) - x);
      Object.assign(t, { left: x ?? home, under: x === null, over: x !== null && over !== null, cap });
      if (t.y >= 0) near.push({ top: t.y - h / 2, bot: t.y + h / 2, left: t.left, w: t.w || head, t });
    }
    // One a hold left waits among the others, so it steps past them until a finger lifts it.
    if (lifted && held?.finger?.aim) {
      const left = slot(lifted.y, lifted.w, h, home, near);
      if (left + lifted.w <= pane - GAP) lifted.left = left;
    }
    solid = near;
    hover();
    // An open list sits below its label, or above it in the lower half of the window, and covers the labels under it. It is drawn in the top layer, so it runs past the pane to the window's edge: vx, vy, span and room are in window pixels.
    const open = lineLabels.groups.find((g) => g.key === lineLabels.open);
    if (open && !phone.current) {
      const r = el.getBoundingClientRect(), y = r.top + open.y, up = y > innerHeight / 2, vx = r.left + open.left;
      Object.assign(open, { up, vx, vy: up ? y - h / 2 : y + h / 2, span: Math.max(0, innerWidth - vx - PAD), room: Math.max(h, (up ? y : innerHeight - y) - h / 2 - PAD) });
    }
    const cover = [listBox(open, h), open && { top: open.y - h / 2, bot: open.y + h / 2, left: open.left, w: open.w }].filter((b) => !!b);
    // On a phone the open list is a sheet over the whole screen, so every label is covered.
    const sheet = !!open && phone.current;
    for (const t of labels) {
      if (sheet || cover.some(meets({ top: t.y - h / 2, bot: t.y + h / 2, left: t.left, w: t.w }, 0))) t.under = true;
      const c = clear.get(t.key);
      if (t.under || t.y < 0 || t.group || quiet(t)) clear.delete(t.key);
      else if (!c || Math.abs(c.left - t.left) > GAP || Math.abs(c.y - t.y) > GAP) clear.set(t.key, { at: now, left: t.left, y: t.y });
      if (now - (clear.get(t.key)?.at ?? -SETTLE) < SETTLE) (t.under = true), wait(now + SETTLE);
    }
    // A row's ✕ is inert for SETTLE ms after the list opens, flips or gains or loses a row (an upward list is pinned at its bottom, a scrolled one may clamp), or the row moves.
    const rows = new Map<string, number>();
    open?.rows.forEach((r, i) => {
      const k = `${open.key}:${open.up}:${open.rows.length}:${r.key}:${i}`;
      rows.set(k, rowClear.get(k) ?? now);
      r.under = now - rows.get(k)! < SETTLE;
      if (r.under) wait(now + SETTLE);
    });
    rowClear = rows;
    showLabels();
  };
  // No event covers every price scale move (axis drag, wheel, mode, resize, autoscale), so after each kick or pointer event labels follow every frame until nothing has moved for three.
  let raf = 0;
  let still = 0;
  let due = 0;
  const wait = (t: number) => (due = Math.max(due, t));
  const loop = () => {
    raf = 0;
    // A hidden chart (phone tabs) has no width, and its tags never measure, which would keep the loop waiting.
    if (!labels.length || !width) return;
    const moved = inputs() !== seen;
    still = moved ? 0 : still + 1;
    // Once more after `due`, or a frozen page leaves a settled label's ✕ hidden.
    const pending = due > 0;
    if (moved || banded || lineLabels.open || pending) (due = 0), follow();
    if (still < 3 || due) raf = requestAnimationFrame(loop);
  };
  const wake = () => {
    still = 0;
    raf ||= requestAnimationFrame(loop);
  };
  const kick = () => {
    if (!width) return;
    lineLabels.size = Math.round(parseFloat(getComputedStyle(el).getPropertyValue('--fs')) * 1.4);
    wake();
  };
  const pointer = ['pointermove', 'pointerleave', 'wheel'];
  for (const type of pointer) el.addEventListener(type, wake, { passive: true });
  const resized = new ResizeObserver(() => ((width = el.clientWidth), (tableW = table?.clientWidth ?? width), kick(), check()));
  resized.observe(el);
  if (table) resized.observe(table);
  series.subscribeDataChanged(kick);

  const trade = () => !!session.agent && session.holdsSigner;
  // By mouse; on phones and touch screens a finger has its own way (see grab).
  const movable = () => trade() && !narrow.current;
  const moves = (l: Line) => trade() && (l.kind === 'position' || (l.kind === 'order' && !chased(l.o)));
  /** The rows an open list keeps for orders just cancelled. */
  const goneLines = (): Line[] => {
    const open = lineLabels.open, list = keptOrders();
    if (!open || !list.length) return [];
    const members = untrack(() => lineLabels.groups.find((g) => g.key === open)?.members ?? []);
    const live = new Set(openOrders.list.map(orderKey));
    return list.filter((o) => members.includes(`o${o.oid}`) && !live.has(orderKey(o))).map((o) => ({ ...orderLine(o, positionOf(o.coin), meta.byName.get(o.coin)?.szDecimals), gone: true }));
  };
  const relabel = () => {
    const w = untrack(() => (readWidths(), new Map(labels.map((t) => [t.key, t]))));
    const want = settings.chart.indicators.positions.on ? [...linesFor(market.coin, held), ...goneLines()] : [];
    const busy = (l: Line) => (l.kind === 'position' && closing.n > 0) || (!!l.o && (!!l.gone || cancelling.has(l.o.oid) || (!!held?.sent && (held.key === l.key || held.exit?.order?.oid === l.o.oid))));
    labels = want.map((l) => ({ ...l, x: (!!l.o || l.kind === 'position') && trade(), drag: !l.gone && movable() && moves(l), hold: moves(l) || l.kind === 'exit', busy: busy(l), under: false, y: -1, left: PAD, w: w.get(l.key)?.w ?? 0, group: w.get(l.key)?.group ?? '', cap: 0, over: false, named: w.get(l.key)?.named ?? false }));
    sides.clear();
    if (held?.finger) lineLabels.strip = stripOf(held, held.finger, want.find((l) => l.kind === 'exit'));
    untrack(follow);
    untrack(kick);
  };

  // A dragged label and its ghost line follow the pointer, snapped to the coin's tick; Esc or a release at the same price sends nothing. After an accepted move the ghost stays until the feed shows the order moved, or HOLD ms.
  const show = () => ((el.dataset.drag = held ? JSON.stringify({ key: held.key, px: held.px, sent: held.sent, why: held.why }) : ''), relabel());
  const release = () => {
    if (!held) return;
    const { finger, ghost, end } = held;
    end();
    series.removePriceLine(ghost);
    held = null;
    if (finger) {
      lineLabels.strip = null;
      setTimeout(() => (lineLabels.moving = !!held?.finger && !held.finger.aim), SETTLE);
      autoscale();
      restyle();
    }
    show();
  };
  const tickOf = () => meta.byName.get(market.coin) ?? { szDecimals: 0, spot: false };
  const snap = (y: number) => {
    const px = series.coordinateToPrice(y);
    return px && px > 0 ? Number(px.toFixed(priceDecimals(px, tickOf()))) : null;
  };
  const near = (y: number) => labels.filter((t) => t.o && t.drag && !t.group && t.y >= 0 && Math.abs(t.y - y) <= GRAB).sort((a, b) => Math.abs(a.y - y) - Math.abs(b.y - y))[0];
  /** The press's y in the price pane, or null off it. */
  const paneYOf = (e: MouseEvent) => {
    const r = el.getBoundingClientRect();
    const [x, y] = [e.clientX - r.left, e.clientY - r.top];
    return x >= inset() && x < el.clientWidth - series.priceScale().width() && y >= 0 && y < series.getPane().getHeight() ? y : null;
  };
  const labelAt = (e: MouseEvent): Label | undefined => {
    const tag = (e.target as Element).closest<HTMLElement>('.tag');
    if (tag) return labels.find((t) => t.key === tag.dataset.key);
    const y = paneYOf(e);
    return y === null ? undefined : near(y);
  };
  // The plot shows ns-resize where a press grabs an order's line, and all over it while a drag is held.
  // 'top': on 'normal' a study line crossing the order line (a later series) wins the hover, though the press still grabs the order; the tools' primitive, attached first, still wins ties as its press does.
  const cursor: ISeriesPrimitive<Time> = { hitTest: (_x, y) => ((held ? !held.sent && !held.finger : near(y)) ? { externalId: 'order-line', zOrder: 'top', cursorStyle: 'ns-resize' } : null) };
  series.attachPrimitive(cursor);
  /** Its side, not its size: an exit placed here covers what is held when it is sent, so a fill does not end the drag. */
  const positionContext = (coin: string) => JSON.stringify([viewAddress(), net.current, Math.sign(positionOf(coin)?.szi ?? 0)]);
  const planExit = (h: Held) => {
    if (h.positionContext !== positionContext(h.coin)) throw new Error('Position or account changed: drag again');
    return positionExitForDrag(h.coin, h.px);
  };
  const unmoved = (h: Held) => Math.abs(h.px - h.from) < Math.min(tickSize(h.from, tickOf()), tickSize(h.px, tickOf())) / 2;
  const orderOf = (h: Held) => openOrders.list.find((o) => `o${o.oid}` === h.key);
  /** Why the held price would be refused, or ''; for a position it also finds the exit to place or move. */
  const refusal = (h: Held): string => {
    const o = orderOf(h);
    if (h.positionContext === undefined) return o ? moveRefusal(o, h.px) : '';
    h.exit = undefined;
    try { h.exit = planExit(h); }
    catch (err) { return (err as Error).message; }
    return '';
  };

  const account = () => `${net.current}:${viewAddress()}`;
  const exitsAs = (h: Held, tp: boolean) => JSON.stringify(exitsOf(h.coin, (positionOf(h.coin)?.szi ?? 0) > 0, tp));
  const stripOf = (h: Held, f: Finger, l = f.line): Strip | null => {
    f.line = l;
    if (!l) return null;
    const exit = l.name === 'TP' || l.name === 'SL' ? ` ${l.name}` : '';
    return { at: f.wait ? 'wait' : 'drag', l, why: h.why, state: f.done ? 'Sent' : h.sent ? 'Sending…' : 'Not sent', sent: h.sent, verb: (f.exits === '[]' ? 'Set' : 'Move') + exit, act };
  };
  /** Why a finger's change is over: '' if only the market changed, undefined while it can still be sent. */
  const lost = (h: Held, f: Finger): string | undefined => {
    if (h.coin !== market.coin) return '';
    // One a hold made may only have been a look at a candle, so it goes without a word.
    if (document.hidden) return f.aim ? '' : 'the app was left';
    if (!width) return f.aim ? '' : 'the chart was left';
    if (f.account !== account()) return 'account changed';
    if (!trade()) return 'trading ended in this tab';
    if (!settings.chart.indicators.positions.on) return 'the order lines were turned off';
    if (f.position !== undefined && f.position !== positionContext(h.coin)) return 'position changed';
    const o = orderOf(h);
    if (h.positionContext === undefined && (!o || chased(o) || (!o.isTrigger && !(openSize(o) > 0)))) return 'the order was filled, cancelled or moved';
    if (f.exits !== undefined && f.exits !== exitsAs(h, f.tp!)) return `${f.tp ? 'TP' : 'SL'} orders changed`;
  };
  /** While it waits, the connection, the book and the kind of exit it was let go as count too. */
  const doubt = (h: Held, f: Finger): string => {
    if (f.wait && socket.state !== 'open') return 'reconnecting to Hyperliquid';
    if (f.wait && Date.now() - bbo.seen > STALE) return 'book is stale (>3s)';
    const why = refusal(h);
    if (f.tp === undefined || !h.exit || h.exit.tp === f.tp) return why;
    h.exit = undefined;
    return `the mark passed it: ${f.tp ? 'a TP here is now an SL' : 'an SL here is now a TP'}`;
  };
  const lose = (why: string) => {
    const l = held?.finger?.line;
    if (l && why) toast.error(`${l.name} ${l.px} not sent: ${why}`);
    release();
  };
  /** A finger's change against the feeds as they are now: dropped by name once what it was made for has changed, held back while it would be refused. */
  const check = () => {
    const h = held, f = h?.finger;
    if (!h || !f || h.sent) return;
    const over = lost(h, f);
    const why = over === undefined ? doubt(h, f) : '';
    untrack(() => {
      if (over !== undefined) return lose(over);
      const o = orderOf(h), sz = o && openSize(o);
      if (why === h.why && sz === f.sz) return;
      [h.why, f.sz] = [why, sz];
      if (f.line) h.ghost.applyOptions({ color: ghostColor(f.line, why) });
      show();
    });
  };
  /** The strip's buttons. */
  const act = (send: boolean) => {
    const h = held;
    if (!h?.finger?.wait || h.sent) return;
    if (!send) return release();
    check();
    if (held === h && !h.why) drop();
  };
  let hint: ReturnType<typeof setTimeout> | undefined;
  const tip = (text: string) => {
    lineLabels.strip = { at: 'tip', text };
    clearTimeout(hint);
    hint = setTimeout(() => lineLabels.strip?.at === 'tip' && (lineLabels.strip = null), 3000);
  };

  // A finger holds the scale still. One it widened stays so until the change ends, or its line would leave the pane.
  let scaled: '' | 'auto' | 'wide' = '';
  const freeze = () => {
    if (!series.priceScale().options().autoScale) return;
    series.priceScale().setAutoScale(false);
    scaled = 'auto';
  };
  const autoscale = () => {
    if (scaled) scale.auto();
    scaled = '';
  };
  /** The finger let go: an order or exit back at its own price, or a position whose label never moved, is as before; any other change waits. */
  const rest = () => {
    const h = held!, f = h.finger!;
    h.end();
    if (h.positionContext === undefined ? unmoved(h) : !f.moved || h.exit?.order?.triggerPx === h.px) return release();
    f.wait = true;
    if (h.positionContext !== undefined) f.exits = exitsAs(h, (f.tp = f.line?.name === 'TP'));
    if (scaled === 'auto') autoscale();
    h.ghost.applyOptions({ lineStyle: LineStyle.Dashed });
    show();
  };
  // The element a lifted touch began on. Its moves and its end are kept from the browser, which would swallow the next tap after a quick release, and click what is then under the finger; heard there too, as the touches of an element that left the page no longer reach the chart.
  let taken: EventTarget | null = null;
  const keep = (e: Event) => {
    if (e.target !== taken) return;
    if (e.cancelable) e.preventDefault();
    if (e.type !== 'touchmove') taken = null;
  };
  const noMenu = (e: Event) => taken && e.preventDefault();
  const TOUCH = ['touchmove', 'touchend', 'touchcancel'];
  for (const type of TOUCH) el.addEventListener(type, keep, { passive: false });
  el.addEventListener('contextmenu', noMenu);

  const drop = () => {
    const h = held!;
    const t = labels.find((l) => l.key === h.key);
    if (!t || (!h.finger && (h.why || unmoved(h)))) return release();
    if (!h.finger && yOf(h.px) < 0) return toast.error('released off the chart: order not moved'), release();
    if (socket.state !== 'open') return toast.error('reconnecting to Hyperliquid: order not moved'), release();
    let o = t.o;
    if (h.positionContext !== undefined) {
      try {
        const exit = planExit(h);
        if (!h.exit || exit.tp !== h.exit.tp || JSON.stringify(exit.order) !== JSON.stringify(h.exit.order))
          throw new Error('Exit orders changed: drag again');
        o = exit.order;
        if (o && h.px === o.triggerPx) return release();
      } catch (err) {
        toast.error((err as Error).message);
        return release();
      }
    }
    if (o) o = { ...o, sz: openSize(o) };
    if (o && !o.isTrigger && !(o.sz > 0)) return toast.error('order already filled: not moved'), release();
    h.sent = true;
    show();
    const plain = o ? '' : plainTrigger(h.coin);
    (o ? moveOrder(o, h.px) : addPositionExit(h.coin, h.px))
      .catch((err) => (toast.error(err?.message || 'failed'), false))
      .then((ok) => {
        if (ok && plain) toast.info(plain);
        if (ok && h.finger) (h.finger.done = true), save(USED, true), held === h && show();
        return ok ? setTimeout(() => held === h && release(), HOLD) : held === h && release();
      });
  };
  /** A clicked label opens its editor: a resting limit's Edit, or the position TP/SL sheet at a reduce-only TP or SL that closes the position. */
  const edit = (o: OpenOrder) => {
    if (editable(o)) return editOrder(o);
    const closes = (positionOf(o.coin)?.szi ?? 0) * (o.side === 'A' ? 1 : -1) > 0;
    if (o.isTrigger && o.reduceOnly && !isTrailing(o) && closes) ui.overlay = { kind: 'positionTpsl', coin: o.coin, focus: o.orderType.startsWith('Take') ? 'TP' : 'SL' };
  };
  /** Claims a left press on a draggable label (not its ✕) or within GRAB px of a draggable order's line; it drags once the pointer travels DEAD px, mostly vertically. A finger drags a label it held LIFT ms, or one that waits at once, and its change then waits for the strip's button. */
  const grab = (e: MouseEvent, finger = false): boolean => {
    if (finger) taken = null;
    const on = e.button === 0 && !e.shiftKey ? labelAt(e) : undefined;
    // A click on a resting limit's tag, with no drag, opens it for editing, unless the tag is still settling, like its ✕.
    const onTag = !!on && !!(e.target as Element).closest('.tag') && performance.now() - (clear.get(on.key)?.at ?? -SETTLE) >= SETTLE;
    if (on && on.kind !== 'exit') unaim();
    const again = finger && held?.finger?.wait ? held : null;
    // Read again: letting go of a hold's offer makes the labels draggable.
    const t = on && (!held || again) ? labelAt(e) : undefined;
    const low = series.getPane().getHeight() < LOW;
    if (!t || !(again ? !low && !again.sent && t.kind === 'exit' : finger ? moves(t) : t.drag)) return false;
    const coin = market.coin;
    const context = t.kind === 'position' ? positionContext(coin) : undefined;
    // The line moves by the pointer's travel, so a grab off-centre neither jumps it nor moves it on a release back at the press.
    const paneY = (y: number) => (finger ? Math.max(0, Math.min(y, series.getPane().getHeight())) : y);
    const offset = (m: MouseEvent) => paneY(series.priceToCoordinate(t.price) ?? t.y) - m.clientY;
    let y0 = offset(e);
    let last = e;
    const lift = (by?: Finger) => {
      const ghost = series.createPriceLine({ price: t.price, title: '', color: ghostColor(t), lineWidth: by ? MOVING : 1, lineStyle: by ? LineStyle.Solid : LineStyle.Dashed, axisLabelVisible: true });
      held = { coin, key: t.key, from: t.price, px: t.price, ghost, sent: false, why: '', end, positionContext: context, finger: by };
      return true;
    };
    // A click with a jitter, or a sideways pan started on a line, moves nothing.
    const start = (m: MouseEvent) => {
      if (finger) return hold();
      const [dx, dy] = [Math.abs(m.clientX - e.clientX), Math.abs(m.clientY - e.clientY)];
      if (Math.max(dx, dy) < DEAD) return false;
      if (dx > dy || coin !== market.coin) return cancel(), false;
      return lift();
    };
    const own = () => {
      taken = e.target;
      for (const type of TOUCH) taken!.addEventListener(type, keep, { passive: false });
    };
    let barred = false;
    /** The hold is over: the label is lifted, unless it left meanwhile or the pane is too low to aim in. */
    const hold = () => {
      if (barred) return false;
      clearTimeout(timer);
      own();
      if (low) tip('Open full screen to move orders');
      barred = low || !!held || coin !== market.coin || !labels.some((l) => l.key === t.key && !l.group);
      if (barred) return false;
      navigator.vibrate?.(10);
      y0 = offset(last);
      lift({ account: account(), position: context ?? (t.name === 'TP' || t.name === 'SL' ? positionContext(coin) : undefined), moved: false, wait: false, done: false });
      lineLabels.moving = true;
      freeze();
      restyle();
      show();
      return true;
    };
    // By event time, as a busy page can run the timer before the moves and the release that came first.
    const early = (m: MouseEvent) => finger && !again && m.timeStamp - e.timeStamp < LIFT;
    /** It was a tap or a swipe after all. A tap goes back to the browser; a swipe stays with its label, as lifted touches do. */
    const undo = () => {
      cancel();
      taken = null;
      lineLabels.moving = false;
    };
    const other = (m: MouseEvent) => (m as PointerEvent).pointerId !== (e as PointerEvent).pointerId;
    const swiped = (m: MouseEvent) => early(m) && Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) >= SWIPE;
    const move = (m: MouseEvent) => {
      if (finger ? other(m) || (held && !held.finger) : held?.finger) return;
      if (!finger && !(m.buttons & 1)) return cancel();
      // A busy page gets its moves merged into one, stamped as the last.
      if (swiped(m) || (finger && (m as PointerEvent).getCoalescedEvents?.().some(swiped))) return undo(), own();
      if (early(m)) return void (last = m);
      if (again && last === e && Math.abs(m.clientY - e.clientY) < DEAD) return;
      const px = held || start(m) ? snap(paneY(y0 + m.clientY)) : null;
      last = m;
      if (!held || px === null) return;
      held.px = px;
      if (held.finger) held.finger.moved ||= !unmoved(held);
      held.why = refusal(held);
      held.ghost.applyOptions({ price: px, color: ghostColor(t, held.why) });
      show();
    };
    // Within EDGE of the pane's top or bottom, once moved that way, the scale widens there a little each frame, but on a 120 Hz screen every other, and the line stays under the finger.
    const top = finger ? el.getBoundingClientRect().top : 0;
    let next = 0;
    const creep = (now: number) => {
      if (signal.aborted) return;
      requestAnimationFrame(creep);
      if (now < next) return;
      next = now + 12;
      const [y, by] = [last.clientY - top, last.clientY - e.clientY];
      const up = y < EDGE && by <= -SWIPE;
      if (!held?.finger || !(up || (y > series.getPane().getHeight() - EDGE && by >= SWIPE))) return;
      if (scaled) scaled = 'wide';
      scale.widen(up);
      move(last);
    };
    const cancel = () => (end(), release());
    const key = (k: KeyboardEvent) => k.code === 'Escape' && (k.preventDefault(), k.stopPropagation(), cancel());
    const up = (m: MouseEvent) => (held?.finger ? end() : m.button ? cancel() : (end(), held ? drop() : onTag && t.o && edit(t.o)));
    const letGo = (m: MouseEvent) => {
      if (other(m)) return;
      if (!early(m)) return void (end(), (held?.finger || hold()) && rest());
      undo();
      if (!load(USED, false) && !(e.target as Element).closest('button')) tip(low ? 'Open full screen to move orders' : t.o ? 'Hold, then drag to move this order' : 'Hold, then drag up or down to set TP or SL');
    };
    const over = new AbortController();
    const { signal } = over;
    const timer = finger && !again ? setTimeout(hold, e.timeStamp + LIFT - performance.now()) : 0;
    const end = () => (clearTimeout(timer), over.abort());
    window.addEventListener(finger ? 'pointermove' : 'mousemove', move as EventListener, { signal });
    window.addEventListener(finger ? 'pointerup' : 'mouseup', (finger ? letGo : up) as EventListener, { signal });
    window.addEventListener('keydown', key, { capture: true, signal });
    // A release outside the window is never seen, so a later click there must not send.
    window.addEventListener('blur', cancel, { signal });
    // The browser keeps the Esc that leaves full screen, and its right-click menu keeps both releases.
    document.addEventListener('fullscreenchange', cancel, { signal });
    if (!finger) {
      window.addEventListener('contextmenu', cancel, { signal });
      return true;
    }
    // A second finger, a touch the browser took and a turn of the phone all drop it.
    for (const type of ['pointerdown', 'pointercancel']) window.addEventListener(type, cancel, { capture: true, signal });
    matchMedia('(orientation: portrait)').addEventListener('change', cancel, { signal });
    requestAnimationFrame(creep);
    if (!again) return true;
    own();
    Object.assign(again, { end, finger: { ...again.finger, aim: false, wait: false, tp: undefined, exits: undefined } });
    again.ghost.applyOptions({ lineStyle: LineStyle.Solid });
    lineLabels.moving = true;
    freeze();
    show();
    return true;
  };

  /** Leaves the TP or SL px would set waiting in the strip, in place of one an earlier hold made; true once it waits. */
  const offer = (y: number | null) => {
    if (y === null) return false;
    const t = labels.find((l) => l.kind === 'position');
    const px = snap(y);
    if (px === null || !t || !trade() || series.getPane().getHeight() < LOW || (held && (!held.finger?.aim || held.sent))) return false;
    release();
    const coin = market.coin, context = positionContext(coin);
    const ghost = series.createPriceLine({ price: px, title: '', color: ghostColor(t), lineWidth: MOVING, axisLabelVisible: true });
    held = { coin, key: t.key, from: t.price, px, ghost, sent: false, why: '', end: () => {}, positionContext: context, finger: { account: account(), aim: true, position: context, moved: true, wait: false, done: false } };
    held.why = refusal(held);
    ghost.applyOptions({ color: ghostColor(t, held.why) });
    restyle();
    show();
    rest();
    check();
    return true;
  };
  /** Drops what a hold made, unless it was sent. */
  const unaim = () => void (held?.finger?.aim && !held.sent && release());
  /** A press on the candles that no tool, label or line took. Held still for AIM ms, it offers a TP or SL at its price: by mouse at once, by finger as it lifts, at the crosshair it held and may have slid since. One that moves sooner only reads the candles or pans. A tap or click on any pane drops the offer. */
  let endAim = () => {};
  const aim = (e: MouseEvent, finger = false) => {
    if (e.button || e.shiftKey || !(e.target as Element).closest('.tv-lightweight-charts')) return;
    const inside = paneYOf(e) !== null;
    if (finger) scale.pin(true);
    // lightweight-charts slides a crosshair an earlier hold pinned from where it is, so it is brought to the finger first.
    if (finger && inside && cross !== null && positionOf(market.coin)?.szi) (scale.point(e), (cross = paneYOf(e)), hover());
    const over = new AbortController();
    const { signal } = over;
    let still = true, aimed = false;
    const end = () => (clearTimeout(timer), over.abort());
    endAim = end;
    const timer = !inside ? 0 : setTimeout(() => {
      if (!finger) return offer(cross), void (still = !held?.finger?.aim);
      if (!labels.some((l) => l.kind === 'position') || !trade()) return;
      if (series.getPane().getHeight() < LOW) return tip('Open full screen to set TP or SL');
      aimed = true;
      unaim();
      scale.pin(false);
      navigator.vibrate?.(10);
      tip('Slide to a price, then lift to set TP or SL');
    }, AIM);
    const move = (m: MouseEvent) => {
      if (Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < (finger || !still ? SWIPE : DEAD)) return;
      // By mouse it is a pan, which takes back what this press offered.
      if (!finger) return end(), void (still || unaim());
      // By event time, as a busy page can run the timer after the moves that came first.
      if (!aimed || m.timeStamp - e.timeStamp < AIM) return end(), void (aimed && (lineLabels.strip = null));
    };
    const up = (m: MouseEvent) => {
      end();
      if (!finger ? still : still && m.timeStamp - e.timeStamp < LIFT) return unaim();
      if (aimed) offer(cross);
    };
    window.addEventListener(finger ? 'pointermove' : 'mousemove', move as EventListener, { signal });
    window.addEventListener(finger ? 'pointerup' : 'mouseup', up as EventListener, { signal });
    window.addEventListener('blur', end, { signal });
    if (finger) for (const type of ['pointerdown', 'pointercancel']) window.addEventListener(type, () => (end(), aimed && (lineLabels.strip = null)), { capture: true, signal });
  };

  /** A double tap or click on the candles offers one at once; false where none can be set. */
  const tap = (e: MouseEvent) => (endAim(), offer(paneYOf(e)) || !!held);

  const off = $effect.root(() => {
    onTheme(() => {
      color = palette();
      restyle();
      el.dataset.entryPriceColor = drawn.get('position')?.line.options().color ?? '';
      const line = held && labels.find((l) => l.key === held!.key);
      if (line) held!.ghost.applyOptions({ color: ghostColor(line, held!.why) });
    });
    $effect(() => {
      const want = settings.chart.indicators.positions.on ? linesFor(market.coin) : [];
      drawn.forEach((d) => series.removePriceLine(d.line));
      drawn = new Map(want.map((l) => [l.key, { l, line: series.createPriceLine({ price: l.price, title: '', lineWidth: 1, lineStyle: quiet(l) ? LineStyle.Dotted : LineStyle.Dashed, ...style(l, grouped.has(l.key), ends.has(l.key)) }) }]));
      el.dataset.entryPriceColor = drawn.get('position')?.line.options().color ?? '';
      const data = (ls: Line[]) => JSON.stringify(ls.map((l) => ({ key: l.key, kind: l.kind, price: l.price, title: l.parts.join(quiet(l) ? ' ' : ' | ') })));
      el.dataset.lines = data(want.filter((l) => !quiet(l)));
      el.dataset.extremes = data(want.filter(quiet));
      void settings.display.fs;
      lineLabels.size = Math.round(parseFloat(getComputedStyle(el).getPropertyValue('--fs')) * 1.4);
      relabel();
      // A sent move ends once the feed shows it; a drag whose order left the feed, or that may no longer drag, is dropped unsent.
      const h = held;
      const now = h && want.find((l) => l.key === h.key);
      const exit = h?.exit;
      const exitShown = h?.sent && exit && want.some(({ o }) => o?.isTrigger && o.reduceOnly && !isTrailing(o) && o.side === exit.side && o.triggerPx === h.px && o.orderType.startsWith('Take') === exit.tp);
      if (h && (h.sent || !h.finger) && (!(h.finger ? trade() : movable()) || h.coin !== market.coin || !now || (h.positionContext !== undefined && h.positionContext !== positionContext(h.coin)) || (h.sent && (exit ? exitShown : now.price === h.px)))) {
        if (!h.sent) toast.error('order changed: drag cancelled, nothing sent');
        untrack(release);
      }
    });
    // A finger's change is checked on every update it depends on and as the book goes stale; Esc, Back and leaving the app drop it.
    const phase = $derived(lineLabels.strip?.at ?? 'tip');
    const live = $derived(phase !== 'tip');
    $effect(() => {
      if (phase === 'tip') return;
      check();
      const timer = setTimeout(check, bbo.seen + STALE + 1 - Date.now());
      return () => clearTimeout(timer);
    });
    $effect(() => {
      if (!live) return;
      const back = () => void (held?.sent || release());
      const key = (k: KeyboardEvent) => k.code === 'Escape' && !ui.overlay && (k.preventDefault(), k.stopPropagation(), back());
      const unwatch = watchBack(back);
      window.addEventListener('keydown', key, true);
      document.addEventListener('visibilitychange', check);
      return () => {
        unwatch();
        window.removeEventListener('keydown', key, true);
        document.removeEventListener('visibilitychange', check);
      };
    });
    // Esc (once no overlay takes it) or a press outside the group's label and list closes the list.
    $effect(() => {
      const at = lineLabels.open;
      untrack(() => (follow(), kick()));
      if (!at) return;
      const close = () => (lineLabels.open = '');
      const key = (k: KeyboardEvent) => k.code === 'Escape' && !ui.overlay && (k.preventDefault(), k.stopPropagation(), close());
      const press = (e: PointerEvent) => (e.target as Element).closest?.(`[data-testid=line-group][data-key="${at}"], [data-testid=group-list][data-key="${at}"], [data-testid=group-scrim]`) || close();
      const closed = new AbortController();
      const { signal } = closed;
      window.addEventListener('keydown', key, { capture: true, signal });
      window.addEventListener('pointerdown', press, { capture: true, signal });
      window.addEventListener('resize', kick, { signal });
      window.addEventListener('scroll', kick, { capture: true, signal });
      return () => closed.abort();
    });
  });
  return {
    kick,
    grab,
    tap,
    aim,
    /** The crosshair's y in the price pane, null off it. */
    cross: (y: number | null) => ((cross = y), hover()),
    off: () => {
      if (held?.finger && !held.finger.aim && !held.sent) lose('the chart was left');
      release();
      clearTimeout(hint);
      Object.assign(lineLabels, { moving: false, strip: null, at: null });
      for (const type of TOUCH) el.removeEventListener(type, keep);
      el.removeEventListener('contextmenu', noMenu);
      series.detachPrimitive(cursor);
      off();
      cancelAnimationFrame(raf);
      resized.disconnect();
      series.unsubscribeDataChanged(kick);
      for (const type of pointer) el.removeEventListener(type, wake);
      labels = from = lineLabels.shown = [];
      lineLabels.groups = [];
      lineLabels.open = '';
    }
  };
}
