export type Side = 'buy' | 'sell';
export const sideOf = (isBuy: boolean): Side => (isBuy ? 'buy' : 'sell');
export interface Toast { id: number; kind: 'info' | 'error'; text: string; side?: Side; action?: { label: string; run: () => void }; key?: string; onDismiss?: () => void; stays: boolean }
export const toasts = $state({ list: [] as Toast[] });
let next = 1;
const timers = new Map<number, { ms: number; timer?: ReturnType<typeof setTimeout> }>();
const dismissed = new Map<string, string>();

function drop(id: number) {
  clearTimeout(timers.get(id)?.timer);
  timers.delete(id);
  toasts.list = toasts.list.filter((x) => x.id !== id);
}

/** Its time runs only while the page is seen, and starts over on the way back. */
function arm(id: number, ms: number) {
  clearTimeout(timers.get(id)?.timer);
  timers.set(id, { ms, timer: document.hidden ? undefined : setTimeout(() => drop(id), ms) });
}
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => timers.forEach(({ ms }, id) => arm(id, ms)));

/** The cap counts timed toasts and drops plain notices before errors; persistent warnings take no room from a new failure and stay until dismissed or their cause clears. */
function capped(list: Toast[]) {
  const plain = (t: Toast) => t.kind === 'info' && !t.action;
  for (;;) {
    const timed = list.filter((t) => timers.has(t.id));
    const out = timed.find(plain) ?? (plain(list.at(-1)!) ? undefined : timed[0]);
    if (timed.length < 4 || !out) return list;
    clearTimeout(timers.get(out.id)?.timer);
    timers.delete(out.id);
    list.splice(list.indexOf(out), 1);
  }
}

/** A `key` already shown is replaced in place, its timer re-armed. */
function push(kind: Toast['kind'], text: string, side?: Side, ms: number | null = kind === 'error' ? 8000 : 4000, action?: Toast['action'], key?: string, onDismiss?: () => void) {
  const old = key ? toasts.list.find((t) => t.key === key) : undefined;
  const id = old?.id ?? next++;
  const t = { id, kind, text, side, action, key, onDismiss, stays: ms === null };
  toasts.list = old ? toasts.list.map((x) => (x.id === id ? t : x)) : capped([...toasts.list, t]);
  clearTimeout(timers.get(id)?.timer);
  timers.delete(id);
  if (ms !== null) arm(id, ms);
  return () => drop(id);
}

/** `info` covers confirmed entry fills and prompts (confirm a key, opted-in mentor advice). Other successes stay in the tables and chart. `side` colours that side's first word (buy/bid or sell/ask) in the text. */
export const toast = {
  dismiss: (id: number) => {
    const t = toasts.list.find((x) => x.id === id);
    drop(id);
    t?.onDismiss?.();
  },
  info: (t: string, side?: Side) => void push('info', t, side),
  /** With `once`, the same text already on screen is renewed, not repeated. */
  error: (t: string, side?: Side, once = false) => void push('error', t, side, undefined, undefined, once ? t : undefined),
  /** No expiry; removed by the returned function, the dismiss control or its action. */
  sticky: (t: string, action?: Toast['action']) => push('info', t, undefined, null, action),
  /** Its button runs once and drops the toast. With `key`, asking again renews the one on screen. */
  act: (kind: Toast['kind'], t: string, label: string, run: () => void, key?: string) => void push(kind, t, undefined, 8000, { label, run }, key),
  /** One error toast per order group, updated in place (kept while `sticky`); Dismiss holds while it stays sticky with the same `definite` failures. Once the group has no error its toast goes. */
  order: (key: string, error: string | null, side: Side, sticky = false, definite = '') => {
    const seen = dismissed.get(key);
    if (!sticky) dismissed.delete(key);
    if (error && seen === definite) return;
    if (error) return void push('error', error, side, sticky ? null : 8000, undefined, key, sticky ? () => void dismissed.set(key, definite) : undefined);
    const old = toasts.list.find((t) => t.key === key);
    if (old) drop(old.id);
  }
};
