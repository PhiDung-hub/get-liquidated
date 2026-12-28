import { MediaQuery } from 'svelte/reactivity';
import { commaPoint } from '$lib/signing/wire';

/** The phone layout: up to 900px wide, or a phone held sideways, which can be wider. The stylesheets repeat this condition. */
export const phone = new MediaQuery('(max-width: 900px), (pointer: coarse) and (max-height: 500px)');
/** An unfolded phone: the market's stats and the pinned markets each keep a place in its header, so nothing there folds. */
export const roomy = new MediaQuery('(min-width: 600px) and (max-width: 900px) and (min-height: 501px)');
export const isTouch = (): boolean => matchMedia('(pointer: coarse)').matches && !matchMedia('(pointer: fine)').matches;

type Watcher = { onclose: () => void; destroy(): void };
/** Android Chrome gives Back to the newest CloseWatcher, not to the history, where it could leave the site. Calls `close` once on Back, unless ended first by the function it returns. */
export function watchBack(close: () => void) {
  const { CloseWatcher } = window as { CloseWatcher?: new () => Watcher };
  if (!CloseWatcher || !isTouch()) return () => {};
  const watcher = Object.assign(new CloseWatcher(), { onclose: close });
  return () => watcher.destroy();
}

/** Tells a finger reading a chart inside a page that scrolls from one scrolling past it: a sideways drag or a tap reads, an up or down drag runs `clear`. */
export function chartTouch(clear: () => void) {
  let touch: { x: number; y: number; horizontal: boolean } | undefined;
  const stop = () => {
    touch = undefined;
    clear();
  };
  function reads(event: PointerEvent) {
    if (event.type === 'pointerdown') {
      touch = { x: event.clientX, y: event.clientY, horizontal: false };
      return false;
    }
    if (!touch) return false;
    if (event.type === 'pointerup') {
      touch = undefined;
      return true;
    }
    if (touch.horizontal) return true;
    const dx = Math.abs(event.clientX - touch.x), dy = Math.abs(event.clientY - touch.y);
    if (Math.max(dx, dy) < 6) return false;
    if (dy > dx) {
      stop();
      return false;
    }
    touch.horizontal = true;
    return true;
  }
  return { reads, stop };
}

/** Pulls a bottom sheet down by its title: far enough, or with a flick, it calls `close`, which may refuse; otherwise it goes back. It never confirms. */
export const pullSheet = (close: () => void, off: () => boolean) => (root: HTMLElement) => {
  let from: { x: number; y: number; sheet: HTMLElement; pulled: number; trail: { at: number; y: number }[] } | null = null;
  const back = () => {
    const sheet = from?.sheet, moved = from?.pulled;
    from = null;
    if (!sheet || !moved) return;
    sheet.style.transform = '';
    sheet.animate([{ transform: `translateY(${moved}px)` }, { transform: 'none' }], 150);
  };
  const start = (e: TouchEvent) => {
    back();
    const on = e.target as Element, sheet = on.closest<HTMLElement>('[data-sheet]');
    if (!sheet || e.touches.length !== 1 || sheet.scrollTop > 0 || off() || on.closest('button, input, abbr, [data-help]') || !on.closest('h3, header')) return;
    const { clientX: x, clientY: y } = e.touches[0];
    from = { x, y, sheet, pulled: 0, trail: [{ at: e.timeStamp, y }] };
  };
  const move = (e: TouchEvent) => {
    if (!from) return;
    if (e.touches.length !== 1) return back();
    const { clientX, clientY } = e.touches[0], x = Math.abs(clientX - from.x), y = clientY - from.y;
    if (!from.pulled && (y < 12 || y <= x)) return void (Math.max(x, -y) >= 12 && (from = null));
    from.pulled = Math.max(1, y);
    from.trail = [...from.trail.filter((t) => e.timeStamp - t.at < 100), { at: e.timeStamp, y: clientY }];
    from.sheet.style.transform = `translateY(${from.pulled}px)`;
  };
  const end = (e: TouchEvent) => {
    if (!from) return;
    const { sheet, pulled, trail } = from, recent = trail.filter((t) => e.timeStamp - t.at < 100);
    const speed = recent.length > 1 ? (recent.at(-1)!.y - recent[0].y) / (e.timeStamp - recent[0].at) : 0;
    if (pulled >= Math.max(80, sheet.offsetHeight / 4) || (pulled >= 40 && speed >= 0.5)) close();
    // Refused, or not far enough.
    setTimeout(() => sheet.isConnected && back());
  };
  root.addEventListener('touchstart', start, { passive: true });
  root.addEventListener('touchmove', move, { passive: true });
  root.addEventListener('touchend', end);
  root.addEventListener('touchcancel', back);
  return () => {
    root.removeEventListener('touchstart', start);
    root.removeEventListener('touchmove', move);
    root.removeEventListener('touchend', end);
    root.removeEventListener('touchcancel', back);
  };
};

/** When a tap last brought the lists under the finger. */
export const listJump = { at: -Infinity };
/** A clear sideways swipe calls `go` with 1 (to the left, the next) or -1. For 400 ms after it, or after a jump to the lists, a tap was aimed at what was there before: `missed` tells whether to drop it. */
export const swipeSteps = (go: (by: 1 | -1) => boolean, missed: (e: MouseEvent) => boolean) => (el: HTMLElement) => {
  // The ticket and the chart move under the finger too.
  const area = el.closest<HTMLElement>('[data-testid=phone]') ?? el;
  // Safari on iPhones may move a Touch it handed out before, so only its numbers are kept.
  let from: { x: number; y: number } | null = null, own = false, early = false;
  const start = (e: TouchEvent) => {
    const t = e.touches[0], on = e.target as Element;
    from = !phone.current || e.touches.length !== 1 || t.clientX < 32 || t.clientX > innerWidth - 32 || on.closest('input, select, textarea, [role=slider], [role=menu], [role=listbox]') ? null : { x: t.clientX, y: t.clientY };
  };
  const end = (e: TouchEvent) => {
    const t = e.changedTouches[0], x = from ? t.clientX - from.x : 0, y = from ? Math.abs(t.clientY - from.y) : 0;
    from = null;
    if (Math.abs(x) <= 60 || Math.abs(x) <= 2 * y) return;
    own = true;
    if (go(x < 0 ? 1 : -1)) listJump.at = e.timeStamp;
  };
  const stop = () => (from = null);
  const press = (e: PointerEvent) => void ([own, early] = [false, e.timeStamp - listJump.at < 400]);
  const click = (e: MouseEvent) => {
    if (!e.detail || !(own || (early && missed(e)))) return;
    e.stopPropagation();
    e.preventDefault();
  };
  el.addEventListener('touchstart', start, { passive: true });
  el.addEventListener('touchend', end);
  el.addEventListener('touchcancel', stop);
  area.addEventListener('pointerdown', press, true);
  area.addEventListener('click', click, true);
  return () => {
    el.removeEventListener('touchstart', start);
    el.removeEventListener('touchend', end);
    el.removeEventListener('touchcancel', stop);
    area.removeEventListener('pointerdown', press, true);
    area.removeEventListener('click', click, true);
  };
};

const TEXT_INPUTS = new Set(['text', 'number', 'search', 'email', 'password', 'tel', 'url', 'range', 'date', 'time']);

export const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement &&
  (t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || (t instanceof HTMLInputElement && TEXT_INPUTS.has(t.type)));

/** A wheel over a focused number box would change its value instead of scrolling. `to` takes the focus. */
export function unwheel(e: Event, to?: HTMLElement) {
  if (e.target !== document.activeElement || !(e.target instanceof HTMLInputElement) || e.target.type !== 'number') return;
  if (to) to.focus();
  else e.target.blur();
}
/** The ticket takes a comma as the decimal point; a number box that takes decimals in an English browser drops it, and 0,5 would become 5. Safari tells of it only by the key, an Android keyboard only by the input. */
export function comma(e: KeyboardEvent | InputEvent) {
  if ('key' in e ? e.key !== ',' || e.altKey || e.ctrlKey || e.metaKey : e.data !== ',') return;
  if (!(e.target instanceof HTMLInputElement) || e.target.type !== 'number' || commaPoint() || Number.isInteger(Number(e.target.step))) return;
  e.preventDefault();
  document.execCommand('insertText', false, '.');
}

/** Steps through `stops` in order and wraps; from anywhere else it goes to the nearest stop after (Shift: before) the focus. */
function step(e: KeyboardEvent, stops: HTMLElement[], at: Element = document.activeElement ?? document.body) {
  const list = stops.filter((el) => !(el as HTMLInputElement).disabled && el.tabIndex >= 0 && el.getClientRects().length > 0);
  if (!list.length) return;
  e.preventDefault();
  const back = e.shiftKey;
  const i = list.indexOf(at as HTMLElement);
  const ahead = (el: HTMLElement) => !!(at.compareDocumentPosition(el) & (back ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING));
  const next = i >= 0 ? list.at((i + (back ? -1 : 1)) % list.length)! : ((back ? list.findLast(ahead) : list.find(ahead)) ?? list.at(back ? -1 : 0)!);
  next.focus();
  // Safari leaves a field behind the ticket's sticky button there.
  next.scrollIntoView({ block: 'nearest' });
  if (next instanceof HTMLInputElement) next.select();
}

const all = (root: Element, sel: string) => [...root.querySelectorAll<HTMLElement>(sel)];

export function tabNavigation(e: KeyboardEvent) {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const root = e.currentTarget as HTMLElement;
  const tabs = all(root, '[role=tab]').filter(el => !(el as HTMLButtonElement).disabled);
  const current = tabs.indexOf(document.activeElement as HTMLElement);
  if (current < 0 || !tabs.length) return;
  const index = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (current + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  e.preventDefault();
  e.stopPropagation();
  tabs[index].focus();
  tabs[index].click();
}

/** The open dialog a key belongs to. The annotation chat and chart coach are aria-modal="false" panels beside the page, not over it. */
export const openDialog = () => document.querySelector('[role=dialog][aria-modal=true]') ?? document.querySelector('[role=dialog]:not([aria-modal=false])');

/** `second`: it came right after one that hit something else at this spot, such as a list option or a dialog that then closed. `since`: when that run of quick presses began. */
interface Press { id: number; at: number; x: number; y: number; since: number; path: EventTarget[]; beside: boolean; second: boolean }
/** The latest first. On a busy page two quick taps overlap: the second finger is down before the first one's click arrives. */
let presses: Press[] = [];
/** A right or middle press would focus the button, whose next Enter then presses it. */
export const noFocus = (e: MouseEvent) => void (e.button && (e.target as Element).closest?.('button') && e.preventDefault());
export const notePress = (e: PointerEvent) => {
  const [was] = presses, { timeStamp: at, clientX: x, clientY: y } = e;
  const near = !!was && at - was.at < 350 && Math.hypot(x - was.x, y - was.y) < (e.pointerType === 'mouse' ? 10 : 40);
  const since = near ? was.since : at;
  const button = e.target instanceof Element && e.target.closest('button');
  const r = button && button.getBoundingClientRect();
  presses = [{
    id: e.pointerId, at, x, y, since, path: e.composedPath(),
    // Within 1 px is on it: a button at a fractional position owns the whole pixel row it starts in.
    beside: !!r && (x < r.left - 1 || x > r.right + 1 || y < r.top - 1 || y > r.bottom + 1),
    // Past a double or triple click, tapping on means the button.
    second: near && at - since < 500 && (was.second || !button || !was.path.includes(button))
  }, ...presses.slice(0, 9)];
  keepTap(e);
};
/** Phones hand a button taps that landed a few px beside it: Safari its click, Chrome the press too. A click no press led to (a key, a screen reader) counts. One pressed before `since`, when the button came to where it is, was aimed at what was there. */
export function pressedOn(e: MouseEvent, since = 0) {
  const press = pressOf(e);
  return !press || (press.at >= since && !press.beside && !press.second && press.path.includes(e.currentTarget!));
}

/** The finger landed beside the button that got its tap. */
export function pressedBeside(e: MouseEvent) {
  const press = pressOf(e), row = (e.currentTarget as Element).closest<HTMLElement>('[data-row]');
  // A repriced order is drawn anew under the finger, with the same `data-row`.
  return !!press && (press.beside || !press.path.some((t) => t instanceof Element && t.matches('.cancel')) || (!!row && !pressedRow(e, row)));
}

/** The press behind a click, or none for a click no press led to. */
function pressOf(e: MouseEvent) {
  const { pointerId, pointerType } = e as PointerEvent;
  if (!e.detail || !e.isTrusted || pointerType === '') return;
  // 1 is always the mouse, and some WebKit builds give it to a finger's click.
  return presses.find((p) => p.id !== 1 && p.id === pointerId) ?? presses[0];
}
/** The press began on this row, which an edit may have drawn anew under the same `data-row`. */
export function pressedRow(e: MouseEvent, row: HTMLElement) {
  const press = pressOf(e);
  return !press || press.path.some((t) => t === row || (t instanceof HTMLElement && !!t.dataset.row && t.dataset.row === row.dataset.row));
}

const GLIDE_MS = 180, AIM_MS = 250;
/** Folding something near the end of the page, or a shorter list from its tabs and filters, shortens it, and the browser would drop the rest by as much at once. After a fold that space closes over GLIDE_MS; under a shorter list it stays until it is scrolled away, so its tabs stay under the finger. What slides under a finger ignores a press until it has been still for AIM_MS. */
export function holdEnd(page: HTMLElement) {
  let hold = 0, glide = 0, settled = 0;
  // A folded Market tab fits the screen: the space would only squeeze its chart.
  const fits = () => !!page.querySelector('.market.full:not([hidden])');
  const set = (px: number) => page.style.setProperty('--hold', `${(hold = Math.max(0, Math.round(px)))}px`);
  const spend = () => hold && set(hold - (page.scrollHeight - page.clientHeight - page.scrollTop));
  const close = () => {
    const from = hold, start = performance.now();
    settled = start + GLIDE_MS + AIM_MS;
    const step = (now: number) => {
      const left = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : Math.max(0, 1 - (now - start) / GLIDE_MS);
      set(Math.min(hold, from * left ** 2));
      glide = hold ? requestAnimationFrame(step) : 0;
    };
    glide = requestAnimationFrame(step);
  };
  const click = (e: MouseEvent) => {
    const on = e.target as Element, button = on.closest('button'), top = page.scrollTop;
    if (button && !button.matches('[aria-expanded], [data-testid^=account-tab-], [data-testid^=account-filter-]')) {
      if ((pressOf(e)?.at ?? settled) < settled) e.stopPropagation();
      return;
    }
    if (!button && !on.closest('.card')) return;
    const closing = glide, folds = !button || button.matches('[aria-expanded]');
    cancelAnimationFrame(glide);
    glide = settled = 0;
    // Before the next paint, once the fold is done.
    requestAnimationFrame(() => {
      if (fits()) return set(0);
      const shorter = page.scrollTop < top;
      if (shorter) {
        set(hold + top + page.clientHeight);
        page.scrollTop = top;
      }
      spend();
      if (folds && (shorter || closing) && hold) close();
    });
  };
  set(0);
  page.addEventListener('click', click, true);
  page.addEventListener('scroll', spend, { passive: true });
  return () => {
    cancelAnimationFrame(glide);
    page.removeEventListener('click', click, true);
    page.removeEventListener('scroll', spend);
  };
}

/** For a dialog's mousedown: the second press of a double click that opened it would take the focus from the field to type in. */
export const heldFocus = (e: MouseEvent, opened: number) => performance.now() - opened < 350 && e.preventDefault();

/** The second tap of a double tap that began on anything but `own` buttons, such as the market list or a sheet that then closed. */
export function strayTap(e: MouseEvent, own: string) {
  const press = presses.find((p) => p.id !== 1 && p.id === (e as PointerEvent).pointerId) ?? presses[0];
  const first = press?.second && presses.find((p) => p.at === press.since);
  return e.isTrusted && !!e.detail && !!first && !first.path.some((t) => t instanceof Element && t.matches(own));
}

let kept: Element | null = null;
const keep = () => {};
/** Safari on a phone hands a tap on anything without a click listener of its own, or on a disabled button, to a button up to 13 px away, such as another order's ✕. So what a finger touches gets one until the next press; a lasting one would shrink the reach of small buttons. */
function keepTap(e: PointerEvent) {
  kept?.removeEventListener('click', keep);
  kept = null;
  // Around Place Order the search has to see every neighbour, or it finds only that button.
  if (e.pointerType === 'mouse' || !(e.target instanceof Element) || e.target.querySelector('[data-testid=panel-submit]')) return;
  const off = e.target.closest(':disabled');
  kept = off ? off.parentElement : e.target.closest('button, a, input, select, textarea, label') ? null : e.target;
  kept?.addEventListener('click', keep);
}

/** Tab stays inside an open dialog (its fields, then its buttons) and, in the order panel, moves between its typed fields only. */
export function tabStops(e: KeyboardEvent) {
  if (e.key !== 'Tab' || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
  const dialog = openDialog();
  if (dialog) return step(e, [...all(dialog, 'input, select, textarea, a[href]'), ...all(dialog, 'button')]);
  const active = document.activeElement;
  // Panel buttons blur themselves on click, so Tab from body starts where the last press was (its first part still on the page: a picked menu option is gone).
  const at = active && active !== document.body ? active : presses[0]?.path.find((t): t is Element => t instanceof Element && t.isConnected);
  const panel = at?.closest('[data-testid=panel]');
  if (panel) step(e, all(panel, 'input:not([type=checkbox])'), at);
}
