import { MediaQuery } from 'svelte/reactivity';

/** The phone layout: up to 900px wide, or a phone held sideways, which can be wider. The stylesheets repeat this condition. */
export const phone = new MediaQuery('(max-width: 900px), (pointer: coarse) and (max-height: 500px)');
export const isTouch = (): boolean => matchMedia('(pointer: coarse)').matches && !matchMedia('(pointer: fine)').matches;

type Watcher = { onclose: () => void; destroy(): void };
/** Android Chrome gives Back to the newest CloseWatcher, not to the history, where it could leave the site. Calls `close` once on Back, unless ended first by the function it returns. */
export function watchBack(close: () => void) {
  const { CloseWatcher } = window as { CloseWatcher?: new () => Watcher };
  if (!CloseWatcher || !isTouch()) return () => {};
  const watcher = Object.assign(new CloseWatcher(), { onclose: close });
  return () => watcher.destroy();
}

const TEXT_INPUTS = new Set(['text', 'number', 'search', 'email', 'password', 'tel', 'url', 'range', 'date', 'time']);

export const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement &&
  (t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || (t instanceof HTMLInputElement && TEXT_INPUTS.has(t.type)));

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

let pressed: EventTarget[] = [];
/** Panel buttons blur themselves on click, so Tab from body starts where the last press was (its first part still on the page: a picked menu option is gone). */
export const notePress = (e: PointerEvent) => {
  const near = !!last && e.timeStamp - last.timeStamp < 350 && Math.hypot(e.clientX - last.clientX, e.clientY - last.clientY) < (e.pointerType === 'mouse' ? 10 : 40);
  const button = e.target instanceof Element && e.target.closest('button');
  if (!near) since = e.timeStamp;
  second = near && e.timeStamp - since < 500 && (second || !button || !pressed.includes(button));
  last = e;
  pressed = e.composedPath();
  const r = button && button.getBoundingClientRect();
  // Within 1 px is on it: a button at a fractional position owns the whole pixel row it starts in.
  beside = !!r && (e.clientX < r.left - 1 || e.clientX > r.right + 1 || e.clientY < r.top - 1 || e.clientY > r.bottom + 1);
  fresh = true;
  addEventListener('click', used, { capture: true, once: true });
  keepTap(e);
};
let beside = false;
let fresh = false;
let last: PointerEvent | undefined;
/** The latest press came right after one that hit something else at this spot, such as a list option or a dialog that then closed. */
let second = false;
/** When the run of quick presses at one spot began: past a double or triple click, tapping on means the button. */
let since = 0;
const used = () => void setTimeout(() => (fresh = false));
/** Phones hand a button taps that landed a few px beside it: Safari its click, Chrome the press too. A click no press was seen for counts. */
export const pressedOn = (el: Element) => !fresh || (!beside && !second && pressed.includes(el));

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
  const at = active && active !== document.body ? active : pressed.find((t): t is Element => t instanceof Element && t.isConnected);
  const panel = at?.closest('[data-testid=panel]');
  if (panel) step(e, all(panel, 'input:not([type=checkbox])'), at);
}
