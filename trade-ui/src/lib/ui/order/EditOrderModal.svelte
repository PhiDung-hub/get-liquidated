<script module lang="ts">
  import { chaseOwning } from '$lib/orders/chase.svelte';
  import { isTrailing, openOrders, type OpenOrder } from '$lib/account/orders.svelte';
  import { listed, notListed } from '$lib/market/meta.svelte';
  import { closer, dialogKeys, ui } from '$lib/ui/state.svelte';
  import { toast } from '$lib/ui/toast.svelte';

  /** A resting GTC or ALO limit that no running chase owns. */
  export const editable = (o: OpenOrder) => !o.isTrigger && !isTrailing(o) && (o.tif === 'Gtc' || o.tif === 'Alo') && !(o.cloid && chaseOwning(o.coin, o.side === 'B', o.cloid));
  export function editOrder(o: OpenOrder) {
    if (!listed(o.coin)) return void toast.error(notListed(o.coin));
    ui.overlay = { kind: 'editOrder', oid: o.oid };
  }
</script>

<script lang="ts">
  import { isTouch } from '$lib/ui/touch';
  import { untrack } from 'svelte';
  import { positionOf } from '$lib/account/inventory.svelte';
  import { asset, nameOf, symOf } from '$lib/market/meta.svelte';
  import { bbo, watchBbo } from '$lib/market/book.svelte';
  import { market } from '$lib/market/market.svelte';
  import { minLabel, moveOrder, openSize, pastExit, quoteIn, spotGrowth, underMin } from '$lib/orders/execute';
  import { MIN_NOTIONAL, cutPx, cutSz, roundPx, roundSz } from '$lib/signing/wire';
  import { fmtIn, fmtPx, fmtSz } from '$lib/util/format';
  import Coin from '../Coin.svelte';
  import Dialog from './Dialog.svelte';
  import Field from './Field.svelte';

  const props: { order: OpenOrder } = $props();
  const first = untrack(() => props.order);
  const { coin } = first;
  const isBuy = first.side === 'B';
  const t = asset(coin);
  const d = t.szDecimals;
  const order = $derived(openOrders.list.find((o) => o.oid === first.oid));
  let pxText = $state(String(first.limitPx));
  /** The size the box last followed: it follows fills until another is typed. */
  let seen = $state(first.sz);
  let sizeText = $state(String(first.sz));
  let top = $state(untrack(() => (coin === market.coin ? { bid: bbo.bid, ask: bbo.ask } : { bid: 0, ask: 0 })));
  let busy = $state(false);

  const close = closer();
  $effect(() => {
    if (!order && !busy) close();
  });
  $effect(() => untrack(() => watchBbo(coin, (b) => (top = { bid: b.bid, ask: b.ask }))));

  const px = $derived(Number(pxText) > 0 ? roundPx(Number(pxText), t, isBuy) : NaN);
  const sz = $derived(roundSz(Number(sizeText) || 0, d));
  const held = $derived(Math.abs(positionOf(coin)?.szi ?? 0));
  const no = $derived(order ? pastExit(order, px) || spotGrowth(order, px, sz) : '');
  const left = $derived(order ? roundSz(openSize(order), d) : 0);
  $effect(() => {
    if (busy || !(left > 0) || left === seen || sizeText !== String(seen)) return;
    // Never under the cursor: the next key would land in another number.
    if (document.activeElement?.matches('[data-testid="edit-size"]')) return;
    sizeText = String(left);
    seen = left;
  });
  const error = $derived(
    !order ? 'The order has left the book.'
    : left !== seen ? `Its size is now ${fmtSz(left, d)}: close and reopen to edit it.`
    : !(px > 0) ? 'Enter a price.'
    : !(Number(sizeText) > 0) ? 'Enter a size.'
    : !(sz > 0) ? `Size rounds to 0 at ${d} decimals.`
    : !(top.bid > 0 && top.ask > 0) ? `No ${nameOf(coin)} book yet.`
    : isBuy && px >= top.ask ? `A buy at or above the ask (${fmtPx(top.ask, d, t.spot)}) would fill.`
    : !isBuy && px <= top.bid ? `A sell at or below the bid (${fmtPx(top.bid, d, t.spot)}) would fill.`
    : order.reduceOnly && sz > held + 1e-12 ? `Reduce-only: more than the ${fmtSz(held, d)} position.`
    : (!order.reduceOnly || sz < held) && sz * px < MIN_NOTIONAL ? `Below HL's ${minLabel(coin)} minimum: ${underMin(coin, sz * px)}.`
    : no ? no
    : px === order.limitPx && sz === left ? 'No change.'
    : ''
  );

  async function confirm() {
    if (error || busy || !order) return;
    busy = true;
    try {
      if (await moveOrder(order, px, sz, top)) return close();
    } catch (e) {
      toast.error((e as Error).message);
    }
    busy = false;
  }

  $effect(() => {
    // On touch, focusing would raise the keyboard over the confirm button.
    const el = isTouch() ? null : document.querySelector<HTMLInputElement>('[data-testid="edit-price"]');
    el?.focus();
    el?.select();
  });
  dialogKeys(confirm, close);
</script>

<Dialog id="edit" aria-label="Edit order" sell={!isBuy} {busy} locked={false} blocked={busy ? 'Submission in progress.' : error} {close} {confirm}>
  <h3>Edit · <Coin {coin} /> <span class:buy={isBuy} class:sell={!isBuy}>{isBuy ? 'Buy' : 'Sell'}</span> <span class="dim">{first.tif}{first.reduceOnly ? ' · reduce-only' : ''}</span></h3>
  <Field label="Price" bind:value={pxText} cut={(v) => cutPx(v, t)} grouped near={(top.bid + top.ask) / 2 || first.limitPx} testid="edit-price" placeholder="0" />
  <Field label="Size" bind:value={sizeText} cut={(v) => cutSz(v, d)} testid="edit-size" placeholder="0">
    {#snippet suffix()}{symOf(coin)}{/snippet}
  </Field>
  <p class="dim">Was {fmtSz(seen, d)} at {fmtPx(first.limitPx, d, t.spot)}. Same side, TIF and reduce-only; one modify, nothing sent before Confirm.</p>
  {#if error}<p class="err" data-testid="edit-error">{error}</p>{/if}
  <p data-testid="edit-summary"><span class:buy={isBuy} class:sell={!isBuy}>{isBuy ? 'Buy' : 'Sell'}</span> {fmtSz(sz)} {symOf(coin)}{px > 0 ? ` at ${px} · ${fmtIn(sz * px, quoteIn(coin))}` : ''}</p>
</Dialog>
