import { ticketText } from '$lib/ui/order/OrderPanel.svelte';
import { market } from '$lib/market/market.svelte';
import { bbo } from '$lib/market/book.svelte';
import { dexOf, isSpot, meta, nameOf } from '$lib/market/meta.svelte';
import { lastGroup, ledger, unsettled, type Entry } from '$lib/exchange/ledger.svelte';
import { BATCH } from '$lib/exchange/send';
import { balanceOf, nextFeed, positionOf } from '$lib/account/inventory.svelte';
import { fills } from '$lib/account/fills.svelte';
import { isCancelled, openOrders } from '$lib/account/orders.svelte';
import { balanceOn, landed, positionsOn, screenShort } from '$lib/orders/execute';
import { socket } from '$lib/transport/ws.svelte';
import { viewAddress } from '$lib/session/session.svelte';
import { toast } from '$lib/ui/toast.svelte';
import { enter, ui } from '$lib/ui/state.svelte';
import { ticket } from '$lib/orders/ticket.svelte';
import { isTouch, isTyping, openDialog } from '$lib/ui/touch';
import { MODIFIER_CODES, ACTIONS, SIDE, altGr, bindingsFor, codeOf, keyLabel, dropShadowed, lookup, type ActionDef, type ActionId } from './keymap';
import { armed, touch, queues, clearQueued, type Barrier, type Queued } from './armed.svelte';
import { HANDLERS, SIZED, scaleFromTicket } from './actions';
import { settings } from '$lib/settings/settings.svelte';
import { menus } from '$lib/ui/order/Menu.svelte';

const DOUBLE_MS = 500;
const SWITCH_GUARD_MS = 500;
const STALE_BBO_MS = 3000;
const QUEUE_CAP = 8;
const CATCH_UP_MS = 2000;
// HL's ~5 s hold on a fill, the feeds' 2 s refresh cap, and slack.
const FILL_MS = 10_000;
let searchPrefixAt = 0;

const help = ACTIONS.find((a) => a.id === 'help')!;
const escape = ACTIONS.find((a) => a.id === 'escape')!;
const placeTicketAction = ACTIONS.find((a) => a.id === 'placeTicket')!;
const LISTS = new Set<typeof ui.overlay>(['picker', 'compare', 'quick', 'indicators', 'help']);
// What an open dialog or menu leaves to the page's own keys: these open, close or arm something.
const OVER = new Set<ActionId>(['help', 'picker', 'arm', 'settings', 'indicators', 'escape']);
const CHATS = '.annotation-chat, .copilot, [data-testid="chart-copilot"]';
let chat: Element | null = null;
const noteChat = (e: Event) => void (chat = e.target instanceof Element ? e.target.closest(CHATS) : null);
/** Where letters typed after opening, pressing or focusing a chat go, as they are a message and `c` closes a position even disarmed. A Co-pilot with no box, such as one reconnecting, swallows them. */
const chatBox = () => !chat?.isConnected ? null : chat.querySelector('textarea')
  ?? document.querySelector<HTMLElement>('.copilot textarea, .copilot [data-testid="ai-pair-code"]') ?? document.querySelector<HTMLElement>('.copilot');
const lastPress = new Map<string, number>();
const GLOBAL = new Set<ActionId>(['cancelAll', 'flatten', 'closeAll', 'closeAllAlo']);
/** A Close all not answered yet: an entry pressed after it waits, so the close takes only what was open before. */
let closingAll: Promise<unknown> | undefined;
/** An entry never goes out longer than this after its press. */
const ENTRY_MS = 3000;
const isEntry = (a: ActionDef) => a.gate === 'X' && a.id !== 'closeLimit';
// These read positions, open orders or the last placement, so they start once everything pressed before them on the coin has settled; so does a key sized at a % of the position, as every % is with Reduce Only on.
// Cancels wait only for the acks ahead of them: x and Alt+B/S add what was acked but is not listed yet, and z cancels by cloid.
const CANCELS = new Set<ActionId>(['cancelMarket', 'cancelBuys', 'cancelSells', 'cancelLast']);
// Keys that only leave an order resting.
const RESTS = new Set<ActionId>(['bidAlo', 'askAlo', 'chaseBuy', 'chaseSell', 'scaleBuy', 'scaleSell']);
const SIZED_BARRIERS = new Set<ActionId>(['close', 'closeLimit', 'chaseBuy', 'chaseSell']);
const ofPosition = (a: ActionDef) => {
  const t = SIZED[a.id];
  return !!t && settings.hotkeySizes[t].unit === 'pct' && (settings.hotkeySizes[t].basis === 'position' || (ticket.reduceOnly && !isSpot(market.coin)));
};
// A close and a key sized at a % of the position size from the position read when it succeeds, not the feed.
const fromRead = (a: ActionDef) =>
  a.id === 'close' || a.id === 'closeLimit' || (ofPosition(a) && SIZED[a.id] !== 'chase' && !(SIZED[a.id] === 'scale' && scaleFromTicket(a.id === 'scaleBuy')));
// On spot these are refused before any read: there is no position to close or size from.
const spotRefused = (a: ActionDef) => isSpot(market.coin) && (a.id === 'close' || a.id === 'closeLimit' || ofPosition(a));
/** The one press ahead is a scale of several batches, all in the ledger: its cancel takes each batch once it is acked, so one nobody answers holds nothing back. */
function scaleGoing(): boolean {
  const ahead = queues.get(market.coin) ?? [];
  if (ahead.length !== 1 || !(SIZED[ahead[0].a.id] === 'scale' || ahead[0].a.id === 'placeTicket')) return false;
  const group = lastGroup(market.coin);
  // `since`: not an older one, while the scale ahead still waits to be sent.
  return group.length > BATCH && group[0].kind === 'scale' && group[0].t >= (since.get(market.coin) ?? 0) && group.some((e) => e.state === 'pending');
}
const barrierOf = (a: ActionDef): Barrier =>
  CANCELS.has(a.id) ? (scaleGoing() ? null : 'acked') : spotRefused(a) ? null : fromRead(a) ? 'read' : SIZED_BARRIERS.has(a.id) || (a.id === 'placeTicket' && ticket.kind === 'chase') || ofPosition(a) ? 'sized' : null;

// `since` is when the coin's queue last started from empty.
const since = new Map<string, number>();

const inTicket = (t: EventTarget | null) => t instanceof HTMLInputElement && isTyping(t) && !!t.closest('[data-testid="panel"]');
/** A focused select swallows letters (and type-ahead would change its value) and a ticket box takes only numbers, so say why an R or X key did nothing. */
function swallowed(e: KeyboardEvent) {
  const box = inTicket(e.target);
  const a = lookup(codeOf(e), e.shiftKey, box && e.altKey);
  if (!a || a.gate === 'A' || !(box ? /^(Key|F\d)/.test(codeOf(e)) : e.target instanceof HTMLSelectElement)) return;
  e.preventDefault();
  toast.error(box ? `focus is in the ticket: press Esc first (${a.label})` : `focus is in a form field (${a.label})`, SIDE[a.id]);
}

const ACTIVATE = new Set(['Enter', 'NumpadEnter', 'Space']);
/** The control the keyboard is on. When it is removed or switched off by itself, the Enter meant for it arrives on the page, where it is Place ticket. */
let control: Element | null = null;
let forget: ReturnType<typeof setTimeout> | undefined;
const gone = () => !!control && control !== document.activeElement;
function noteFocus({ target: t }: FocusEvent) {
  clearTimeout(forget);
  control = t instanceof Element && t.matches(':focus-visible') ? t : null;
}
/** Any other key: pressed elsewhere it gives Enter back to the page, and a control it closed itself, as Esc does a dialog, is not missed. */
const keyOver = (e: KeyboardEvent) => void (e.target === control ? (forget = setTimeout(() => gone() && (control = null))) : (control = null));
const EDITS = /^(Backspace|Delete|Home|End|Period|NumpadDecimal|Arrow\w+)$/;
/** Enter or Space that something else used, or a pick in a select that blurs itself, can leave focus on the page, where the next press would be Place ticket. That press does nothing until a plain key or a pointer press. A key typed in a dialog's field holds it too, as the dialog can close by itself before the Enter meant for it, and a correction key that lands on the page then keeps the hold. */
function noteKey(e: KeyboardEvent) {
  const used = ACTIVATE.has(e.code) ? e.target !== document.body || menus.open || !!ui.overlay || gone() : e.target instanceof HTMLSelectElement || (gone() && EDITS.test(e.code));
  if (!ACTIVATE.has(e.code) && !e.ctrlKey && !e.metaKey && !MODIFIER_CODES.test(e.code)) keyOver(e);
  if (used) enter.held = true;
  else if (!ACTIVATE.has(e.code) && !e.ctrlKey && !e.metaKey && !MODIFIER_CODES.test(e.code)) enter.held = ui.overlay ? isTyping(e.target) && e.code !== 'Escape' : enter.held && EDITS.test(e.code);
}
const clearKeyUsed = () => void ([enter.held, control] = [false, null]);
// A select's open popup keeps its keys from the page, so only the pick shows.
const noteChange = (e: Event) => void (e.target instanceof HTMLSelectElement && (enter.held = true));

function resolve(e: KeyboardEvent): ActionDef | undefined {
  if (e.code === 'Escape' && isTyping(e.target)) return escape;
  // In an order-panel text box, the Place ticket key places as it does on the page; numpad Enter counts as Enter.
  if (inTicket(e.target))
    return lookup(e.code === 'NumpadEnter' ? 'Enter' : codeOf(e), e.shiftKey, e.altKey) === placeTicketAction ? placeTicketAction : void swallowed(e);
  if (isTyping(e.target)) return void swallowed(e);
  // Enter and Space belong to a focused button or link; only on the page itself are they hotkeys.
  if (ACTIVATE.has(e.code) && e.target instanceof Element && e.target !== document.body) return;
  if (ACTIVATE.has(e.code) && enter.held) {
    const a = lookup(codeOf(e), e.shiftKey, e.altKey);
    if (a?.gate !== 'X') return a;
    return void toast.error(blocked(a) ?? `click the page first (${a.label})`, SIDE[a.id]);
  }
  if (e.key === '?' && !e.altKey) return help;
  return lookup(codeOf(e), e.shiftKey, e.altKey);
}

function confirmDouble(a: ActionDef): boolean {
  const now = Date.now();
  const prev = lastPress.get(a.id) ?? 0;
  lastPress.set(a.id, now);
  if (now - prev <= DOUBLE_MS) return lastPress.delete(a.id), true;
  toast.info(`${a.label}: press again to confirm`, SIDE[a.id]);
  return false;
}

/** Returns why an order-sending press must not run, or null. */
function blocked(a: ActionDef, queued = false): string | null {
  if (a.gate === 'A') return null;
  // Cancel All leaves a close pressed before it in the queue.
  if (ui.overlay && !(queued && a.id === 'close' && ui.overlay === 'sweep')) return 'close the overlay first';
  if (menus.open) return 'close the menu first';
  if (a.gate === 'X' && !armed.on) {
    const keys = bindingsFor('arm').map(keyLabel).join(' / ');
    return `disarmed — ${keys ? `press ${inTicket(document.activeElement) ? 'Esc, then ' : ''}${keys} to arm` : 'set an Arm key in Settings › Hotkeys'} (${a.label})`;
  }
  if (a.gate === 'X' && Date.now() - market.switchedAt < SWITCH_GUARD_MS) return 'market just switched';
  if (a.gate === 'X' && Date.now() - bbo.seen > STALE_BBO_MS) return 'book is stale (>3s)';
  return null;
}

async function run(a: ActionDef, held?: number) {
  try {
    await HANDLERS[a.id](held);
  } catch (err) {
    toast.error(`${a.label}: ${(err as Error).message}`, SIDE[a.id]);
  }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Waits, at most 2s, until the feeds show what the coin's queue did and anything acked on it in the last 2s: each resting order listed and, after a fill, the size the exchange reports. With `read`, a size the exchange reported is returned at once instead. */
async function caughtUp(coin: string, read: boolean, closing: boolean, sent: Entry[]): Promise<number | undefined> {
  const from = since.get(coin) ?? 0, recent = Date.now() - CATCH_UP_MS;
  const done = ledger.entries.filter((e) => e.coin === coin && (e.t >= from || (e.movedAt ?? e.t) >= recent));
  // An order placed elsewhere or before a reload is not in the ledger, so the fill feed counts too; with no live socket neither can tell.
  const hit = (e: Entry) => e.state === 'filled' || (e.filledSz ?? 0) > 0;
  const own = done.some(hit), unsure = sent.some(unsettled);
  // For a close, one the fill feed has not listed yet counts longer than the 2s.
  const unfed = (e: Entry) => e.coin === coin && (e.movedAt ?? e.t) >= Date.now() - FILL_MS && !fills.list.some((f) => f.oid === e.oid);
  const late = closing && !own && ledger.entries.some((e) => hit(e) && unfed(e));
  const fed = (fills.list.find((f) => f.coin === coin)?.time ?? 0) >= Date.now() - FILL_MS;
  // On spot the size is the base token's balance.
  const base = meta.byName.get(coin)?.spot ? meta.byName.get(coin)!.base : '';
  const szi = () => (base ? balanceOf(base) : (positionOf(coin)?.szi ?? 0)), was = szi();
  // Nothing on screen to close: ask before saying so.
  const filled = own || unsure || late || !socket.live || fed || (closing && !was);
  // A refused read (a 429) leaves only the feed: wait, up to the cap, for it to move. When only the fill feed asked, the feed may already show it, so a slow or refused read never holds the key.
  const reported = () => (base ? balanceOn(base) : positionsOn([dexOf(coin)]).then((m) => m.get(coin) ?? 0));
  const asked = filled ? reported().then((n) => n, () => undefined) : null;
  let want: number | null | undefined = asked && ((await Promise.race([asked, sleep(CATCH_UP_MS)])) as number | undefined ?? null);
  // Only the answer can tell after this tab's own fill, or with no live socket and nothing on screen. A close may go at the screen's size unless that may be short, as it is reduce-only.
  // Refused with no live socket, the feed cannot move either: the size on screen is all there is.
  if (asked && want === null && (closing && was ? (own || fed || !(late || unsure)) && screenShort(coin) : own || late || (!socket.live && !was))) want = (await asked) ?? (socket.live || !was ? undefined : null);
  if (read && typeof want === 'number') return want;
  const sized = () => want === null || (want === undefined ? szi() !== was : Math.abs(szi() - want) < 1e-9);
  const listed = () => done.every((e) => e.state !== 'resting' || !e.oid || isCancelled(e.oid) || openOrders.list.some((o) => o.oid === e.oid));
  // Wakes on each feed push; the 50ms fallback covers what no push announces (a ledger reconcile).
  for (const end = Date.now() + CATCH_UP_MS; !(sized() && listed()) && Date.now() < end; ) await Promise.race([nextFeed(), sleep(Math.min(50, end - Date.now()))]);
}

/** A plain press starts at once unless a barrier is ahead of it; a barrier starts only at the head. */
function pump(coin: string) {
  for (const [i, q] of (queues.get(coin) ?? []).entries()) {
    if (q.barrier && i > 0) return;
    if (!q.started) void start(q);
    if (q.barrier) return;
  }
}

/** What an order key reads: a sized key reads its own size and the ticket's exit and reduce-only fields. */
function uses(a: ActionDef): string {
  const t = SIZED[a.id];
  if (!t || (t === 'scale' && scaleFromTicket(a.id === 'scaleBuy'))) return JSON.stringify([ticket, ticketText()]);
  const { reduceOnly, tpsl, tp, sl } = ticket;
  return JSON.stringify({ size: settings.hotkeySizes[t], reduceOnly, tpsl, tp, sl });
}
const changed = (q: Queued) => q.a.gate === 'X' && q.ticket !== uses(q.a);

async function start(q: Queued) {
  q.started = true;
  const late = !!closingAll && q.a.gate === 'X' && (await Promise.race([closingAll.then(() => false), sleep(Math.max(0, q.at + ENTRY_MS - Date.now())).then(() => true)]));
  const closing = q.a.id === 'close' || q.a.id === 'closeLimit';
  // A market order sent by a click is in no queue.
  const sent = closing || ofPosition(q.a) ? await landed(q.coin) : [];
  const held = q.barrier === 'read' || q.barrier === 'sized' ? await caughtUp(q.coin, q.barrier === 'read', closing, sent) : undefined;
  if (!queues.get(q.coin)?.includes(q)) return pump(q.coin);
  q.running = true;
  const why = q.coin !== market.coin ? 'market switched' : q.user !== viewAddress() ? 'account switched' : changed(q) ? 'ticket changed' : late ? 'Close all is not answered yet' : isEntry(q.a) && Date.now() - q.at > ENTRY_MS ? 'it waited over 3 s' : blocked(q.a, true);
  if (why) toast.error(`${q.a.label} dropped: ${why}${q.kept ? '. Its stop is cancelled too' : ''}`, SIDE[q.a.id]);
  else await run(q.a, held);
  const rest = (queues.get(q.coin) ?? []).filter((x) => x !== q);
  if (rest.length) queues.set(q.coin, rest);
  else queues.delete(q.coin);
  pump(q.coin);
}

function enqueue(a: ActionDef) {
  const coin = market.coin;
  const q = queues.get(coin) ?? [];
  if (q.length >= QUEUE_CAP) return void toast.error(`${nameOf(coin)}: ${QUEUE_CAP} actions already queued (${a.label})`);
  if (!q.length) since.set(coin, Date.now());
  const press: Queued = { a, coin, user: viewAddress(), ticket: uses(a), barrier: barrierOf(a), at: Date.now(), started: false, running: false };
  queues.set(coin, [...q, press]);
  // Past a scale that is itself a barrier, which stops pump().
  if (CANCELS.has(a.id) && !press.barrier) void start(press);
  pump(coin);
  if (isEntry(a) && !press.started) setTimeout(() => expire(coin, press), ENTRY_MS);
}
function expire(coin: string, press: Queued) {
  const q = queues.get(coin);
  if (press.started || !q?.includes(press)) return;
  queues.set(coin, q.filter((x) => x !== press));
  toast.error(`${press.a.label} dropped: the key before it has not finished`, SIDE[press.a.id]);
}

export function activateAction(a: ActionDef): boolean {
  touch();
  const why = blocked(a);
  if (why) { toast.error(why, SIDE[a.id]); return false; }
  if (a.double && !confirmDouble(a)) return false;
  if (a === escape) clearQueued();
  // One not sent yet would go out only for this key to cancel it, and hold the cancel up.
  if (CANCELS.has(a.id) && a.id !== 'cancelLast') clearQueued((q) => q.coin === market.coin && RESTS.has(q.a.id) && (!SIDE[a.id] || SIDE[q.a.id] === SIDE[a.id]));
  if (a.id === 'closeAll' || a.id === 'closeAllAlo') {
    clearQueued((q) => q.a.gate === 'X');
    const going = (closingAll = Promise.all([closingAll, run(a)]).then(() => void (closingAll === going && (closingAll = undefined))));
  } else if (a.gate === 'A' || GLOBAL.has(a.id)) void run(a);
  else enqueue(a);
  return true;
}

function onKeyDown(e: KeyboardEvent) {
  const prefixAt = searchPrefixAt;
  searchPrefixAt = 0;
  if (e.key === 'Escape') chat = null;
  if (isTouch() || e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.defaultPrevented) return;
  // A click in a list or a chat can leave its box without focus; what is typed next still belongs there.
  if (!isTyping(e.target) && !e.altKey && (e.key.length === 1 || e.key === 'Backspace') && e.key !== ' ') {
    if (LISTS.has(ui.overlay) && !(ui.overlay === 'help' && e.key === '?')) return openDialog()?.querySelector('input')?.focus();
    const box = !ui.overlay && !menus.open && chatBox();
    if (box) return box.focus();
  }
  // Meant for the draft in the box, not for the ticket; the next one sends it.
  if (e.key === 'Enter' && e.target === document.body && !ui.overlay && !menus.open) {
    const box = chatBox();
    if (box instanceof HTMLTextAreaElement && box.value) return e.preventDefault(), box.focus();
  }
  if (altGr(e)) {
    const meant = !isTyping(e.target) && lookup(codeOf(e) || e.code, e.shiftKey, true);
    if (meant) toast.error(`${meant.label} not run: use the left Alt key`);
    return;
  }
  if (!isTyping(e.target) && !e.altKey && !e.shiftKey) {
    if (!ui.overlay && !menus.open && !lookup(codeOf(e), false, false) && /^[0-9]$/.test(e.key)) {
      e.preventDefault();
      ui.intervalInput = e.key;
      ui.overlay = 'interval';
      return;
    }
    if (e.key === ';' && !lookup(codeOf(e), false, false)) {
      searchPrefixAt = Date.now();
      e.preventDefault();
      return;
    }
    if (e.key === 'r' && prefixAt && Date.now() - prefixAt < 1500) {
      e.preventDefault();
      ui.overlay = 'help';
      document.querySelector<HTMLInputElement>('[data-testid="function-search"]')?.focus();
      return;
    }
  }
  // An Alt combo no binding claims stays the browser's or the OS's.
  if (e.altKey && ((isTyping(e.target) && !inTicket(e.target)) || !lookup(codeOf(e), e.shiftKey, true))) return;
  const a = resolve(e);
  // Alt+1 to Alt+8 would switch the browser's tab on Linux.
  if (e.altKey) e.preventDefault();
  if (!a || ((ui.overlay || (menus.open && !e.altKey)) && a.gate === 'A' && !OVER.has(a.id))) return;
  e.preventDefault();
  activateAction(a);
}

function confirmActiveForm(e: KeyboardEvent) {
  if (e.defaultPrevented || (e.code !== 'Enter' && e.code !== 'NumpadEnter')) return;
  if (e.target instanceof Element && e.target.closest('[aria-modal=false]')) return;
  const dialog = openDialog();
  const button = dialog?.querySelector<HTMLButtonElement>('button[aria-keyshortcuts="Enter"]');
  if (!button || menus.open) return;
  const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
  if (plain && !e.repeat && !e.isComposing && e.target instanceof HTMLButtonElement && e.target !== button) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (!plain || e.repeat || e.isComposing) return;
  const invalid = [...dialog!.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')].find((field) => !field.validity.valid);
  if (invalid) {
    invalid.focus();
    toast.error(invalid.validationMessage);
    return;
  }
  if (button.disabled) {
    toast.error(button.dataset.confirmError || 'Complete the required fields before confirming.');
    return;
  }
  enter.held = true;
  button.click();
}

export function startHotkeys(): () => void {
  dropShadowed();
  window.addEventListener('keydown', noteKey, true);
  window.addEventListener('keydown', confirmActiveForm, true);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('pointerdown', clearKeyUsed, true);
  window.addEventListener('pointerdown', noteChat, true);
  window.addEventListener('focusin', noteChat, true);
  window.addEventListener('focusin', noteFocus, true);
  window.addEventListener('drop', noteChat, true);
  window.addEventListener('change', noteChange, true);
  return () => {
    searchPrefixAt = 0;
    window.removeEventListener('keydown', confirmActiveForm, true);
    window.removeEventListener('keydown', noteKey, true);
    window.removeEventListener('pointerdown', clearKeyUsed, true);
    window.removeEventListener('pointerdown', noteChat, true);
    window.removeEventListener('focusin', noteChat, true);
    window.removeEventListener('focusin', noteFocus, true);
    window.removeEventListener('drop', noteChat, true);
    window.removeEventListener('change', noteChange, true);
    window.removeEventListener('keydown', onKeyDown);
  };
}
