<script lang="ts">
  import { untrack } from 'svelte';
  import { feeFor } from '$lib/account/fees.svelte';
  import { assetData } from '$lib/account/assetData.svelte';
  import { markOf, positionOf } from '$lib/account/inventory.svelte';
  import { openOrders } from '$lib/account/orders.svelte';
  import { asset, meta, quoteOf, symOf } from '$lib/market/meta.svelte';
  import { watchBbo } from '$lib/market/book.svelte';
  import { reversePosition } from '$lib/orders/execute';
  import { settings } from '$lib/settings/settings.svelte';
  import { viewAddress } from '$lib/session/session.svelte';
  import { MIN_NOTIONAL, roundSz } from '$lib/signing/wire';
  import { net } from '$lib/transport/network';
  import { fmtSz, fmtUsd } from '$lib/util/format';
  import { confirming, dialogKeys } from '$lib/ui/state.svelte';
  import Coin from '../Coin.svelte';
  import Dialog from './Dialog.svelte';

  const props: { coin: string } = $props();
  const coin = untrack(() => props.coin);
  const d = asset(coin).szDecimals;
  const opened = untrack(() => positionOf(coin)?.szi ?? 0);
  const owner = untrack(() => viewAddress());
  const network = untrack(() => net.current);
  const p = $derived(positionOf(coin));
  const szi = $derived(p?.szi ?? 0);
  const long = $derived(szi > 0);
  const held = $derived(Math.abs(szi));
  const sz = $derived(roundSz(2 * held, d));
  const px = $derived(p ? markOf(p) : NaN);
  const orders = $derived(openOrders.list.filter((o) => o.coin === coin).length);
  const short = $derived(assetData.coin === coin && sz > assetData.maxTradeSzs[long ? 1 : 0]);
  const error = $derived(
    !(px > 0) ? 'No mark price yet.'
    : sz * px < MIN_NOTIONAL ? `Below HL's $${MIN_NOTIONAL} minimum: ${fmtUsd(sz * px)}.`
    : meta.capped.has(coin) ? `${coin} is at its open-interest cap: HL refuses a flip.`
    : ''
  );
  let top = $state({ bid: 0, ask: 0, at: 0 });
  const sending = confirming(() => error, () => reversePosition(coin, szi, fresh()));

  $effect(() => {
    if (Math.sign(szi) !== Math.sign(opened) || viewAddress() !== owner || net.current !== network) sending.close();
  });
  $effect(() => untrack(() => watchBbo(coin, (b) => (top = { bid: b.bid, ask: b.ask, at: Date.now() }))));
  const fresh = () => (top.bid > 0 && top.ask > 0 && Date.now() - top.at < 3000 ? (long ? top.bid : top.ask) : undefined);

  dialogKeys(sending.confirm, sending.close);
  const help = $derived(`Close your position and open a position with the same size in the opposite direction. Max slippage ${(settings.market.slippage * 100).toFixed(2)}%. Est. taker fee: ${sz * px > 0 ? `${(sz * px * feeFor(coin).taker).toFixed(4)} ${quoteOf(coin)}` : '—'}.`);
</script>

<Dialog id="reverse" aria-label="Reverse Position" sell={long} {...sending}>
  <h3 data-testid="reverse-title">Reverse Position · <Coin {coin} /> <span class:buy={long} class:sell={!long}>{long ? 'long' : 'short'}</span> {fmtSz(held, d)}</h3>
  <div class="rows">
    <div><abbr class="dim" data-testid="reverse-help" title={help}>Ending position</abbr><span class:buy={!long} class:sell={long}>{long ? 'short' : 'long'} {fmtSz(sz - held, d)}</span></div>
  </div>
  {#if orders}<p class="warn" data-testid="reverse-exits">{orders} open {orders === 1 ? 'order stays' : 'orders stay'} after the flip: set your exits again.</p>{/if}
  {#if short}<p class="warn" data-testid="reverse-margin">{sz} {symOf(coin)} is more than the margin may allow: HL can refuse it.</p>{/if}
  {#if error}<p class="err" data-testid="reverse-error">{error}</p>{/if}
  <p data-testid="reverse-summary">Reverse · <span class:buy={!long} class:sell={long}>{long ? 'Sell' : 'Buy'}</span> {sz} {symOf(coin)} at market</p>
</Dialog>

<style>
  .rows { display: flex; flex-direction: column; gap: 6px; }
  .rows div { display: flex; justify-content: space-between; gap: 12px; font-variant-numeric: tabular-nums; }
</style>
