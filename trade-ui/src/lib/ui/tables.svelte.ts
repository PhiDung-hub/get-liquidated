import { MediaQuery, SvelteSet } from 'svelte/reactivity';
import { market, selectCoin } from '$lib/market/market.svelte';
import { listed, meta } from '$lib/market/meta.svelte';
import { openSweep, type SweepKind } from '$lib/orders/sweep.svelte';
import { persist, settings } from '$lib/settings/settings.svelte';
import { toast } from './toast.svelte';

/** Cards instead of tables: phones, including one held sideways wider than the 900px phone layout. */
export const cards = new MediaQuery('(max-width: 900px), (pointer: coarse) and (max-height: 500px)');

/** A ticker tap: the chart and ticket follow, and a phone comes back to the top, off the Account tab, which shows no market. */
export function openMarket(coin: string) {
  if (!listed(coin)) return toast.error(`${coin} is not in the market list yet`);
  selectCoin(coin);
  const phone = document.querySelector('[data-testid="phone"]');
  if (!phone) return;
  if (settings.display.phoneTab === 'account') (settings.display.phoneTab = 'market'), persist();
  phone.scrollTo({ top: 0 });
}

export type AccountSide = 'all' | 'long' | 'short';
/** The open tab's Expand All, while it has cards to open. */
export const cardFold = $state({ open: false, run: null as (() => void) | null });
/** Phone cards opened by a tap; a module-level set keeps them across tab switches. */
export class Folds<K> extends SvelteSet<K> {
  toggle(key: K) {
    if (!this.delete(key)) this.add(key);
  }
  /** Offers Expand All for `keys` while the calling component is mounted. */
  offer(keys: () => K[]) {
    const allOpen = $derived(cards.current && keys().length > 1 ? keys().every((k) => this.has(k)) : null);
    $effect(() => {
      if (allOpen === null) return;
      cardFold.open = allOpen;
      cardFold.run = () => (allOpen ? this.clear() : keys().forEach((k) => this.add(k)));
      return () => void (cardFold.run = null);
    });
  }
}

export const szDecimals = (coin: string) => meta.byName.get(coin)?.szDecimals;

export const accountView = $state({ coin: '', side: 'all' as AccountSide });
// 'active' follows the chart's coin, as Hyperliquid's Active filter does.
const filterCoin = () => (accountView.coin === 'active' ? market.coin : accountView.coin);
export const inFilter = (coin: string, long?: boolean) => {
  const selected = filterCoin();
  return (!selected || coin === selected) && (accountView.side === 'all' || long === undefined || long === (accountView.side === 'long'));
};
/** `filtered`: Cancel All takes the tab's coin and side filter as it stands, with no checklist. */
export function sweepOf(e: MouseEvent, kind: SweepKind, filtered = false) {
  (e.currentTarget as HTMLElement).blur();
  try {
    openSweep(kind, filtered ? { coin: filterCoin(), isBuy: accountView.side === 'all' ? undefined : accountView.side === 'long' } : null);
  } catch (err) {
    toast.error((err as Error).message);
  }
}

export type Column<T> = { key: string; label: string; value: (r: T) => string | number | null; title?: string };
/** Header-click sorting: a first click ascends (time descends), a second flips; empty values sort last either way. */
export class Sorter<T> {
  key = $state('');
  desc = $state(true);
  constructor(readonly columns: Column<T>[], key: string, private tie: (a: T, b: T) => number = () => 0) {
    this.key = key;
  }
  toggle(key: string) {
    this.desc = this.key === key ? !this.desc : key === 'time';
    this.key = key;
  }
  sort(rows: T[], key = this.key, desc = this.desc): T[] {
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
