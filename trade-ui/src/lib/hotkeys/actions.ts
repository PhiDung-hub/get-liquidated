import { tick } from 'svelte';
import { market, selectCoin } from '$lib/market/market.svelte';
import { isSpot, listed, notListed, meta, nameOf } from '$lib/market/meta.svelte';
import { bbo } from '$lib/market/book.svelte';
import { positionOf } from '$lib/account/inventory.svelte';
import { lastGroup } from '$lib/exchange/ledger.svelte';
import { settings, persist, type HotkeyType } from '$lib/settings/settings.svelte';
import { marketBuyPx, resolveSize, refPx } from '$lib/orders/size';
import { limitDraft, bestPx } from '$lib/orders/limit';
import { scaleAvg, scaleDrafts, scaleRange } from '$lib/orders/scale';
import { marketEntry, withExits } from '$lib/orders/entry';
import { assertFree, place, cancelCloids, closePosition, closeAll, assertPerp, assertPositionsLoaded, precheck, reduceNeeds, sizeShown, REDUCE_SPOT } from '$lib/orders/execute';
import { startChase, stopChase, chaseHolding, capFromPct } from '$lib/orders/chase.svelte';
import { openSweep, stopThenCancel } from '$lib/orders/sweep.svelte';
import { buys, removeWaiting, waitingOrders } from '$lib/orders/waiting.svelte';
import { ticket, nudgeSize } from '$lib/orders/ticket.svelte';
import { ui, openSettings } from '$lib/ui/state.svelte';
import { inZen, setZen, toggleZenPart } from '$lib/ui/zen';
import { chartCmd } from '$lib/ui/Chart.svelte';
import { menus } from '$lib/ui/order/Menu.svelte';
import { placeTicket, ticketOpen } from '$lib/ui/order/OrderPanel.svelte';
import { cycleAccount } from '$lib/ui/AccountSwitch.svelte';
import { escapeChart } from '$lib/ui/chart/tools.svelte';
import { armTool } from '$lib/ui/chart/drawings.svelte';
import { sideOf, toast } from '$lib/ui/toast.svelte';
import { askBlocked } from '$lib/agent/agent.svelte';
import { INTERVALS } from '$lib/market/candles';
import { topChips } from '$lib/market/views.svelte';
import { setArmed, armed } from './armed.svelte';
import type { ActionId } from './keymap';

const coin = () => market.coin;
/** `held` is the signed position the exchange reported, when the key was given one; otherwise the feed's. `px` is the order's price (on spot, the price a buy holds its quote at). A USDC size buys that much at `at`, or at the mid. */
const size = (isBuy: boolean, t: HotkeyType, held?: number, px?: number, at?: number) => {
  const own = settings.hotkeySizes[t];
  const s = at && own.unit === 'usd' ? { ...own, value: own.value / at, unit: 'coin' as const } : own;
  const sz = resolveSize(coin(), isBuy, s, held, px);
  if (sz > 0) return sz;
  if (s.basis === 'position' && s.unit === 'pct' && !(held ?? positionOf(coin())?.szi)) throw new Error(`no ${coin()} position to size ${s.value}% of`);
  assertFree(coin(), isBuy, s, px);
  if (held !== undefined && s.unit === 'pct' && ticket.reduceOnly && !(isBuy ? held < 0 : held > 0)) throw new Error(reduceNeeds(isBuy));
  throw new Error(`${t} size resolves to 0 — set it in Settings › Execution`);
};

/** The order keys that size themselves from a hotkey type. */
export const SIZED: Partial<Record<ActionId, HotkeyType>> = {
  buyMkt: 'market', sellMkt: 'market', bidAlo: 'alo', askAlo: 'alo', chaseBuy: 'chase', chaseSell: 'chase', scaleBuy: 'scale', scaleSell: 'scale'
};

function cycleFavourite(dir: 1 | -1) {
  const favs = settings.display.superstar ? topChips() : [...new Set([...settings.superstars, ...settings.favourites])];
  if (!favs.length) return;
  // Off the list, } goes to the first favourite and { to the last.
  const i = favs.includes(coin()) ? favs.indexOf(coin()) : dir > 0 ? -1 : favs.length;
  selectCoin(favs[(i + dir + favs.length) % favs.length]);
}

function starFavourite() {
  const c = coin();
  const on = settings.favourites.includes(c);
  settings.favourites = on ? settings.favourites.filter((f) => f !== c) : [...settings.favourites, c];
  persist();
}

/** Entry at market or ALO on the coin selected at the press, bracketed with TP/SL when the ticket has it on. */
async function entry(kind: 'market' | 'limit', isBuy: boolean, held?: number) {
  const c = coin();
  const sz = kind === 'market' ? size(isBuy, 'market', held, isSpot(c) ? marketBuyPx(c) : undefined) : size(isBuy, 'alo', held, isSpot(c) ? undefined : bestPx(isBuy));
  const d = kind === 'market' ? await marketEntry(c, isBuy, sz) : limitDraft(c, isBuy, bestPx(isBuy), sz, 'Alo', ticket.reduceOnly);
  if (coin() !== c) throw new Error(`market switched from ${nameOf(c)}, nothing sent`);
  return place(kind, c, ...withExits(c, isBuy, kind, d));
}

const chaseCap = (isBuy: boolean) => capFromPct(isBuy, refPx(coin()), settings.chase.capPct);
const chase = (isBuy: boolean, sz: number, reduceOnly: boolean) =>
  startChase({
    coin: coin(), isBuy, sz, reduceOnly, cap: chaseCap(isBuy),
    timeoutSec: settings.chase.timeoutSec, onStop: settings.chase.onStop
  });

/** The keys that rest several orders or follow the price carry no exits, whatever the ticket shows. */
function bare(what: string) {
  if (!isSpot(coin()) && !ticket.reduceOnly && ticket.tpsl && (ticket.tp || ticket.sl)) toast.error(`${what} sent without the ticket's TP/SL`, undefined, true);
}
async function chaseKey(isBuy: boolean, sz: number) {
  precheck(coin(), [limitDraft(coin(), isBuy, bestPx(isBuy), sz, 'Alo', ticket.reduceOnly)]);
  const c = await chase(isBuy, sz, ticket.reduceOnly);
  if (c.oids.length) bare('Chase');
}

/** A sized Scale ticket on the key's side is placed as staged, with its own size and range; otherwise the key uses its hotkey size. */
export const scaleFromTicket = (isBuy: boolean) => ticket.kind === 'scale' && ticket.isBuy === isBuy && ticket.size > 0 && ticketOpen();

/** The ticket's size box, unless a fullscreen chart, Zen Mode or a folded panel hides it. */
const sizeBox = () => {
  const el = document.querySelector<HTMLInputElement>('[data-testid="panel-size"]');
  return !ui.chartFull && el?.getClientRects().length ? el : null;
};
function shownSize(): HTMLInputElement {
  const el = sizeBox();
  if (!el) throw new Error('open the order panel first');
  return el;
}
async function placeShown() {
  shownSize();
  await placeTicket();
}

async function scale(isBuy: boolean, held?: number) {
  if (scaleFromTicket(isBuy)) return placeShown();
  const ref = isBuy ? bbo.bid : bbo.ask;
  const { count, skew, shape, rangePct, offsetPct } = settings.scale;
  const ladder = { ...scaleRange(isBuy, ref, rangePct, offsetPct), count, skew, shape };
  const avg = scaleAvg(ladder);
  const totalSz = size(isBuy, 'scale', held, isSpot(coin()) ? undefined : avg, avg);
  const sent = await place('scale', coin(), scaleDrafts({ coin: coin(), isBuy, ...ladder, totalSz, reduceOnly: ticket.reduceOnly }));
  if (sent.some((e) => e.state !== 'error')) bare('Scale');
}

/** A live chase is stopped (it cancels its own order); a stopped chase's resting order or any other group is cancelled by cloid. An entry goes alone: Hyperliquid cancels an unfilled one's TP/SL with it, and a filled one's guard the position. */
function cancelLast() {
  const group = lastGroup(coin()), waits = waitingOrders().find((o) => o.coin === coin());
  if (waits && waits.t > (group[0]?.t ?? 0)) {
    removeWaiting(waits);
    return void toast.info('1 candle-close order cancelled', sideOf(buys(waits)));
  }
  if (!group.length) throw new Error(`nothing placed on ${nameOf(coin())} yet`);
  const c = chaseHolding(coin(), group[0].isBuy, group[0].cloid);
  const entries = group.filter((e) => !e.reduceOnly);
  if (!c) return cancelCloids(coin(), (entries.length ? entries : group).map((e) => e.cloid));
  const done = stopChase(c.id, 'cancelled', true);
  // Once its order is gone nothing more goes out, so the next key need not wait for its last read.
  return c.cleared ? undefined : done;
}

async function cancelSide(isBuy: boolean) {
  const here = coin();
  if (!(await stopThenCancel((c) => c === here, false, isBuy))) toast.error(`no ${isBuy ? 'buy' : 'sell'} orders on ${nameOf(here)}`, sideOf(isBuy));
}

function closeLimit(held?: number) {
  assertPerp(coin());
  if (settings.closeMode === 'limit') return closePosition(coin(), 'limit', undefined, held);
  assertPositionsLoaded();
  const szi = held ?? sizeShown(coin());
  if (!szi) throw new Error(`no ${coin()} position`);
  return chase(szi < 0, Math.abs(szi), true);
}

function positionExit(kind: 'TP' | 'SL') {
  const c = coin();
  assertPerp(c);
  assertPositionsLoaded();
  if (!positionOf(c)?.szi) throw new Error(`no ${c} position`);
  if (!listed(c)) throw new Error(notListed(c));
  ui.overlay = { kind: 'positionTpsl', coin: c, focus: kind };
}

async function focusSize() {
  // Run from Help, the page first lets go of any field as the overlay closes.
  await tick();
  const el = shownSize();
  el.focus();
  el.select();
}

const interval = (i: number) => () => { settings.chart.interval = INTERVALS[i]; persist(); };

export const HANDLERS: Record<ActionId, (held?: number) => unknown> = {
  help: () => (ui.overlay = ui.overlay === 'help' ? null : 'help'),
  settings: () => (ui.overlay === 'settings' ? (ui.overlay = null) : openSettings(ui.settingsTab)),
  arm: () => setArmed(!armed.on),
  picker: () => (ui.overlay = 'picker'),
  prevFav: () => cycleFavourite(-1),
  nextFav: () => cycleFavourite(1),
  starFav: starFavourite,
  sizeDown: () => nudgeSize(-1, meta.byName.get(coin())?.szDecimals ?? 8),
  sizeUp: () => nudgeSize(1, meta.byName.get(coin())?.szDecimals ?? 8),
  focusSize,
  reduceToggle: () => {
    if (isSpot(coin())) throw new Error(REDUCE_SPOT);
    const exits = ticket.tpsl;
    ticket.reduceOnly = !ticket.reduceOnly;
    if (!sizeBox()) toast.info(`Reduce Only ${ticket.reduceOnly ? 'on' : 'off'}${ticket.reduceOnly && exits ? ', TP/SL off' : ''}`);
  },
  escape: () => {
    const el = document.activeElement as HTMLElement | null;
    if (menus.close) menus.close();
    else {
      if (!ui.overlay && (!el || el === document.body) && !escapeChart() && inZen()) setZen(false);
      ui.overlay = null;
    }
    el?.blur();
  },
  cancelMarket: () => {
    const here = coin();
    return stopThenCancel((c) => c === here, false);
  },
  cancelBuys: () => cancelSide(true),
  cancelSells: () => cancelSide(false),
  cancelLast,
  cancelAll: () => openSweep('cancel'),
  positionTp: () => positionExit('TP'),
  positionSl: () => positionExit('SL'),
  close: (held) => closePosition(coin(), 'market', undefined, held),
  closeAll: () => closeAll('market'),
  flatten: () => openSweep('flatten'),
  buyMkt: (held) => entry('market', true, held),
  sellMkt: (held) => entry('market', false, held),
  bidAlo: (held) => entry('limit', true, held),
  askAlo: (held) => entry('limit', false, held),
  chaseBuy: () => chaseKey(true, size(true, 'chase', undefined, chaseCap(true))),
  chaseSell: () => chaseKey(false, size(false, 'chase')),
  scaleBuy: (held) => scale(true, held),
  scaleSell: (held) => scale(false, held),
  closeLimit,
  closeAllAlo: () => closeAll('limit'),
  placeTicket: placeShown,
  chartUp: () => chartCmd('up'),
  chartDown: () => chartCmd('down'),
  chartReset: () => chartCmd('reset'),
  chartBack: () => chartCmd('back'),
  chartForward: () => chartCmd('forward'),
  chartZoomIn: () => chartCmd('zoomIn'),
  chartZoomOut: () => chartCmd('zoomOut'),
  chartZoomInBoth: () => chartCmd('zoomInBoth'),
  chartZoomOutBoth: () => chartCmd('zoomOutBoth'),
  chartLog: () => chartCmd('log'),
  chartPercent: () => chartCmd('percent'),
  chartInvert: () => chartCmd('invert'),
  toggleFills: () => { settings.chart.indicators.fills.on = !settings.chart.indicators.fills.on; persist(); },
  zen: () => setZen(!inZen()),
  chartFull: () => chartCmd('fullscreen'),
  toggleOrder: () => toggleZenPart('order'),
  togglePositions: () => toggleZenPart('positions'),
  toggleBook: () => toggleZenPart('book'),
  cycleAccount: () => cycleAccount(),
  drawH: () => armTool('h'),
  drawV: () => armTool('v'),
  drawTrend: () => armTool('trend'),
  drawFib: () => armTool('fib'),
  askAi: () => (askBlocked() ? toast.error(askBlocked()) : armTool('ask')),
  indicators: () => chartCmd('indicators'),
  interval1: interval(0), interval2: interval(1), interval3: interval(2), interval4: interval(3),
  interval5: interval(4), interval6: interval(5), interval7: interval(6), interval8: interval(7)
};
