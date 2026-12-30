import { tick } from 'svelte';
import { selectCoin } from '$lib/market/market.svelte';
import { kindOf, listed, listState, meta } from '$lib/market/meta.svelte';
import { persist, settings } from '$lib/settings/settings.svelte';
import { cutPx, roundSz } from '$lib/signing/wire';
import { chartCmd } from '$lib/ui/Chart.svelte';
import { pinExits } from '$lib/ui/order/OrderPanel.svelte';
import { ui } from '$lib/ui/state.svelte';
import { phone } from '$lib/ui/touch';
import { inZen } from '$lib/ui/zen';
import { autoPx, ticket } from './ticket.svelte';

type Terms = { coin: string; side: 'buy' | 'sell'; kind: 'market' | 'limit'; px: number | null; size: number; unit: 'coin' | 'usd'; tp: number | null; sl: number | null };

/** Why the ticket cannot take this market now, or ''. */
export function unusable(coin: string): string {
  if (meta.byName.get(coin)?.isDelisted) return `${coin} is delisted`;
  if (listed(coin)) return '';
  if (!meta.loaded) return 'The market list has not loaded yet';
  const k = kindOf(coin), s = listState(k);
  if (k !== 'perp' && s !== 'on') return `${coin} needs ${k === 'hip3' ? 'HIP-3' : 'spot'} markets, which are ${s === 'off' ? 'off' : 'still loading'}`;
  return `${coin} is not a listed market`;
}

const text = (n: number | null) => (n === null ? '' : String(n));

/** Puts an entry the AI described into the order form; nothing is sent. */
export async function fillTicket(s: Terms) {
  selectCoin(s.coin);
  // The order panel clears typed prices on a coin switch; that runs on this tick, so the ticket is filled after it.
  await tick();
  const tpsl = s.tp !== null || s.sl !== null;
  const a = meta.byName.get(s.coin), px = (n: number | null) => cutPx(text(n), a);
  const size = s.unit === 'coin' ? roundSz(s.size, a?.szDecimals ?? 8) : Math.floor(s.size * 100) / 100;
  pinExits();
  Object.assign(ticket, { kind: s.kind, isBuy: s.side === 'buy', ...(s.px !== null && { px: px(s.px) }), size, unit: s.unit, reduceOnly: false, tpsl, tp: px(s.tp), sl: px(s.sl) });
  if (s.px !== null) autoPx.text = '';
  if (s.kind === 'limit') ticket.tif = 'Gtc';
  settings.display.minimized.trade = false;
  if (phone.current) settings.display.phoneTab = 'trade';
  if (ui.overlay === 'copilot') ui.overlay = null;
  if (inZen()) settings.display.zenOpen.order = true;
  if (ui.chartFull) chartCmd('fullscreen');
  persist();
}
