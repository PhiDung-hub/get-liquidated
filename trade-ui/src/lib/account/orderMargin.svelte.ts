import { assetData } from './assetData.svelte';
import { positionOf } from './inventory.svelte';
import { isTrailing, type OpenOrder } from './orders.svelte';
import { isSpot, meta, quoteOf } from '$lib/market/meta.svelte';
import { market } from '$lib/market/market.svelte';

export type OrderMargin = {
  value: number | null;
  quote: string;
  kind: 'estimate' | 'none' | 'conditional' | 'spot' | 'unknown';
  note: string;
  leverage?: number;
};

export function orderMargin(order: OpenOrder): OrderMargin {
  const quote = quoteOf(order.coin);
  if (isSpot(order.coin)) return { value: null, quote, kind: 'spot', note: 'Spot orders hold tokens, not margin.' };
  if (order.reduceOnly) return { value: 0, quote, kind: 'none', note: 'Reduce-only: needs no margin.' };
  if (order.isTrigger || isTrailing(order)) return { value: null, quote, kind: 'conditional', note: 'No margin until it triggers.' };

  const leverage = (market.coin === order.coin && assetData.coin === order.coin ? assetData.leverage : null) ?? positionOf(order.coin)?.leverage;
  if (!leverage || !Number.isFinite(leverage.value) || leverage.value <= 0) return { value: null, quote, kind: 'unknown', note: 'Leverage not loaded. Select the market to load it.' };
  const mark = meta.ctxs.get(order.coin)?.markPx;
  if (typeof mark !== 'number' || !Number.isFinite(mark) || mark <= 0 || !Number.isFinite(order.sz) || order.sz < 0) return { value: null, quote, kind: 'unknown', note: 'No mark price or size to estimate from.' };
  const value = order.sz * mark / leverage.value;
  if (!Number.isFinite(value)) return { value: null, quote, kind: 'unknown', note: 'Could not be estimated.' };
  return {
    value, quote, kind: 'estimate', leverage: leverage.value,
    note: `Estimate: value left ÷ ${leverage.value}× ${leverage.type} leverage. Hyperliquid may reserve a different amount.`
  };
}
