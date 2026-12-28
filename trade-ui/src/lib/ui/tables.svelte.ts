import { SvelteSet } from 'svelte/reactivity';
import { market, selectCoin } from '$lib/market/market.svelte';
import { listed, notListed, meta } from '$lib/market/meta.svelte';
import { openSweep, type SweepKind } from '$lib/orders/sweep.svelte';
import type { BottomTab } from './state.svelte';
import { toast } from './toast.svelte';
import { phone } from './touch';

/** Cards instead of tables, on the phone layout. */
export const cards = phone;

/** A ticker tap: the chart and ticket follow, and a phone comes back to the top. */
export function openMarket(coin: string) {
  if (!listed(coin)) return toast.error(notListed(coin));
  selectCoin(coin);
  document.querySelector('[data-testid="phone"]')?.scrollTo({ top: 0 });
}

export type AccountSide = 'all' | 'long' | 'short';
/** The open tab's Expand All, while it has cards to open. */
export const cardFold = $state({ open: false, run: null as (() => void) | null });
/** Phone cards a tap opened, or folded in a list that starts open; a module-level set keeps them across tab switches. */
export class Folds<K> extends SvelteSet<K> {
  constructor(private startsOpen = false) {
    super();
  }
  isOpen = (key: K) => this.has(key) !== this.startsOpen;
  toggle(key: K) {
    if (!this.delete(key)) this.add(key);
  }
  /** Offers Expand All for `keys` while the calling component is mounted. */
  offer(keys: () => K[]) {
    const allOpen = $derived(cards.current && keys().length > 1 ? keys().every(this.isOpen) : null);
    $effect(() => {
      if (allOpen === null) return;
      cardFold.open = allOpen;
      cardFold.run = () => (allOpen !== this.startsOpen ? this.clear() : keys().forEach((k) => this.add(k)));
      return () => void (cardFold.run = null);
    });
  }
}

const PAGE = 60;
/** Draws a long list a page at a time, the next as its end comes near: hundreds of rows take a phone seconds. */
export class Paged {
  n = $state(PAGE);
  more = (end: Element) => {
    const near = new IntersectionObserver((seen) => seen.some((s) => s.isIntersecting) && (this.n += PAGE), { scrollMargin: '800px' } as IntersectionObserverInit);
    near.observe(end);
    return () => near.disconnect();
  };
}

export const szDecimals = (coin: string) => meta.byName.get(coin)?.szDecimals;

const view = () => ({ coin: '', side: 'all' as AccountSide });
/** Each list's own filter. */
export const accountViews = $state<Record<BottomTab, ReturnType<typeof view>>>({ positions: view(), balances: view(), orders: view(), fills: view(), funding: view() });
// 'active' follows the chart's coin, as Hyperliquid's Active filter does.
const filterCoin = (tab: BottomTab) => (accountViews[tab].coin === 'active' ? market.coin : accountViews[tab].coin);
export const inFilter = (tab: BottomTab, coin: string, long?: boolean) => {
  const selected = filterCoin(tab);
  const { side } = accountViews[tab];
  return (!selected || coin === selected) && (side === 'all' || long === undefined || long === (side === 'long'));
};
/** `filtered`: Cancel All takes the orders' coin and side filter as it stands, with no checklist. */
export function sweepOf(e: MouseEvent, kind: SweepKind, filtered = false) {
  (e.currentTarget as HTMLElement).blur();
  const { side } = accountViews.orders;
  try {
    openSweep(kind, filtered ? { coin: filterCoin('orders'), isBuy: side === 'all' ? undefined : side === 'long' } : null);
  } catch (err) {
    toast.error((err as Error).message);
  }
}

export type Column<T> = { key: string; label: string; value: (r: T) => string | number | null; title?: string; fixed?: boolean };
/** Header-click sorting: a first click ascends (time and value descend), a second flips, a third goes back to the list's own order; empty values sort last either way. */
export class Sorter<T> {
  key = $state('');
  desc = $state(true);
  constructor(readonly columns: Column<T>[], public own: string, private tie: (a: T, b: T) => number = () => 0) {
    this.key = own;
  }
  toggle(key: string) {
    const first = key === 'time' || key === 'value';
    if (this.key === key && this.desc !== first) return void (this.key = '');
    this.desc = this.key === key ? !first : first;
    this.key = key;
  }
  sort(rows: T[], key = this.key || this.own, desc = !this.key || this.desc): T[] {
    const value = this.columns.find((c) => c.key === key)?.value;
    if (!value) return rows;
    return [...rows].sort((a, b) => {
      const x = value(a), y = value(b);
      if (x === null || y === null) return x === y ? this.tie(a, b) : x === null ? 1 : -1;
      const order = typeof x === 'string' && typeof y === 'string' ? x.localeCompare(y) : Number(x) - Number(y);
      return (desc ? -order : order) || this.tie(a, b);
    });
  }
}
