<script lang="ts">
  import { isTouch } from '$lib/ui/touch';
  import { feeFor } from '$lib/account/fees.svelte';
  import { tick, untrack } from 'svelte';
  import { markOf, positionOf } from '$lib/account/inventory.svelte';
  import { asset, symOf } from '$lib/market/meta.svelte';
  import { bbo, watchBbo } from '$lib/market/book.svelte';
  import { market } from '$lib/market/market.svelte';
  import { closePart, underMin } from '$lib/orders/execute';
  import type { Tif } from '$lib/exchange/actions';
  import { MIN_NOTIONAL, cutPx, cutSz, roundPx, roundSz } from '$lib/signing/wire';
  import { fmtNum, fmtSz, fmtUsd, fundingAmount } from '$lib/util/format';
  import { toast } from '$lib/ui/toast.svelte';
  import { confirming, dialogKeys } from '$lib/ui/state.svelte';
  import Coin from '../Coin.svelte';
  import Dialog from './Dialog.svelte';
  import Field from './Field.svelte';
  import SizeSlider from './SizeSlider.svelte';
  import Menu, { menus } from './Menu.svelte';

  const props: { coin: string; limit: boolean; pct?: number; px?: number; sent?: () => void } = $props();
  const { coin, limit, sent, ...given } = untrack(() => ({ ...props }));
  const t = asset(coin);
  const d = t.szDecimals;
  const p = $derived(positionOf(coin));
  const held = $derived(Math.abs(p?.szi ?? 0));
  const long = $derived((p?.szi ?? 0) > 0);
  let pct = $state(given.pct ?? 100);
  let sizeText = $state(untrack(() => String(roundSz((Math.abs(positionOf(coin)?.szi ?? 0) * pct) / 100, d))));
  /** The size came from a percent, so it follows the position; a typed size stays. */
  let byPct = true;
  const opened = untrack(() => long);
  const initialTop = untrack(() => coin === market.coin ? { bid: bbo.bid, ask: bbo.ask, at: bbo.seen } : { bid: 0, ask: 0, at: 0 });
  let pxText = $state(limit && given.px ? cutPx(String(given.px), t) : limit && initialTop.bid > 0 && initialTop.ask > 0 ? String(roundPx((initialTop.bid + initialTop.ask) / 2, t, (positionOf(coin)?.szi ?? 0) < 0)) : '');
  let tif = $state<Tif>('Gtc');
  const tifs = [
    { value: 'Gtc', label: 'GTC', testid: 'close-tif-gtc', description: 'Good till cancelled. Unfilled quantity stays open until filled or cancelled.' },
    { value: 'Alo', label: 'ALO', testid: 'close-tif-alo', description: 'Add liquidity only. Post-only: cancelled if it would execute immediately.' },
    { value: 'Ioc', label: 'IOC', testid: 'close-tif-ioc', description: 'Immediate or cancel. Cancels any quantity that cannot fill immediately.' }
  ];
  let top = $state(initialTop);
  const sending = confirming(() => error, () => closePart(coin, sz, limit ? px : undefined, limit ? undefined : fresh(), undefined, tif).then((made) => {
    if (made.some((e) => e.state === 'resting' || e.state === 'filled')) sent?.();
    return !made.length || made.some((e) => e.state !== 'error');
  }), () => !held || long !== opened);

  // A close buys back a short: the mid rounds toward the close's own side, so it never crosses.
  const mid = () => roundPx((top.bid + top.ask) / 2, t, !long);
  const best = () => (long ? top.ask : top.bid);
  /** The price the dialog filled in itself, and whether the box waits for one, from a quote no older than `due`: as on the ticket, an old one is never sent after a minute or more away. */
  let auto = untrack(() => (given.px ? '' : pxText)), waits = untrack(() => limit && !pxText), due = 0, quoted = Date.now();
  let left = { at: globalThis.document?.hidden ? Date.now() : Infinity, quoted };
  function onVisibility() {
    if (document.hidden) return void (left = { at: Date.now(), quoted });
    const away = Date.now() - left.at;
    if (away < 60_000 || !auto || pxText !== auto || sending.busy) return;
    pxText = auto = '';
    waits = true;
    due = left.quoted + away / 2;
  }
  $effect(() =>
    untrack(() =>
      watchBbo(coin, (b) => {
        top = { bid: b.bid, ask: b.ask, at: Date.now() };
        quoted = b.time;
        if (!waits || b.time < due || !(b.bid > 0 && b.ask > 0)) return;
        waits = false;
        if (!pxText) pxText = auto = String(mid());
      })
    )
  );
  // HL pushes a bbo only when it changes: a quiet book leaves the market close to its own book read.
  const fresh = () => (top.bid > 0 && top.ask > 0 && Date.now() - top.at < 3000 ? (long ? top.bid : top.ask) : undefined);

  const typed = $derived(Number(sizeText));
  const sz = $derived(roundSz(typed || 0, d));
  const typedPx = $derived(Number(pxText));
  const px = $derived(limit ? (typedPx > 0 ? roundPx(typedPx, t, !long) : NaN) : p ? markOf(p) : NaN);
  const error = $derived(
    !(typed > 0) ? 'Enter a size.'
    : !(sz > 0) ? `Size rounds to 0 at ${d} decimals.`
    : typed > held + 1e-12 ? `More than the ${fmtSz(held, d)} position.`
    : !(px > 0) ? (limit ? 'Enter a price.' : 'No mark price yet.')
    : sz < held && sz * px < MIN_NOTIONAL ? `Below HL's $${MIN_NOTIONAL} minimum: ${underMin(coin, sz * px)}.`
    : ''
  );
  const pnl = $derived(p && px > 0 ? sz * (px - p.entryPx) * (long ? 1 : -1) : NaN);

  const makerOnly = $derived(limit && tif === 'Alo');
  const rate = $derived(feeFor(coin));
  const feeAt = (r: number) => (sz > 0 && px > 0 ? sz * px * r : NaN);
  const cost = (n: number) => fundingAmount(n).replace('+', '');
  const setPct = (v: number) => ((byPct = true), (pct = v), (sizeText = String(roundSz((held * v) / 100, d))));
  const share = () => (held ? Math.min(100, Math.round((typed / held) * 100)) : 0);
  const syncPct = (e: Event) => (e.target as HTMLElement).dataset.testid === 'close-size' && ((byPct = false), (pct = share()));
  $effect(() => {
    void held;
    const el = document.activeElement as HTMLInputElement | null, inSize = el?.dataset.testid === 'close-size';
    // With the caret in it, the figure is being edited: it stays while it fits. Selected whole, it follows, still selected, so the next key replaces it.
    if (inSize && el!.selectionEnd! - el!.selectionStart! < el!.value.length && Number(el!.value) <= held) byPct = false;
    untrack(() => (byPct ? setPct(pct) : (pct = share())));
    if (byPct && inSize) void tick().then(() => el!.select());
  });
  const setPx = (f: () => number) => (e: MouseEvent) => {
    (e.currentTarget as HTMLElement).blur();
    if (top.bid > 0 && top.ask > 0) (pxText = String(f())), (auto = '');
    else toast.error(`no ${coin} book yet`);
  };

  $effect(() => {
    // On touch, focusing would raise the keyboard over the confirm button.
    const el = isTouch() ? null : document.querySelector<HTMLInputElement>('[data-testid="close-size"]');
    el?.focus();
    el?.select();
  });
  dialogKeys(sending.confirm, sending.close, (e) => e.repeat || menus.open > 0);
  const help = $derived(`Closed size × (${limit ? 'price' : 'mark'} − entry), before fees, funding and slippage. After the ${makerOnly ? 'maker' : 'taker'} fee: ${fmtUsd(pnl - feeAt(makerOnly ? rate.maker : rate.taker))}.${makerOnly ? ' Maker only (ALO), reduce-only: HL refuses a price that would fill at once.' : limit ? ` ${tif.toUpperCase()}, reduce-only. ${tif === 'Gtc' ? 'Unfilled quantity stays open; an immediate fill pays taker fees.' : 'Unfilled quantity is cancelled.'}` : ''}`);
</script>

<svelte:document onvisibilitychange={onVisibility} />

<Dialog id="close" aria-label="{limit ? 'Limit' : 'Market'} Close" data-kind={limit ? 'limit' : 'market'} oninput={syncPct} sell={long} {...sending}>
  <h3 data-testid="close-title">{limit ? 'Limit' : 'Market'} Close · <Coin {coin} /> <span class:buy={long} class:sell={!long}>{long ? 'long' : 'short'}</span> {fmtSz(held, d)}</h3>
  {#if limit}
    <Field label="Price" bind:value={pxText} cut={(v) => cutPx(v, t)} grouped near={p ? markOf(p) : 0} testid="close-price" placeholder="0">
      {#snippet suffix()}
        <button class="pick" data-testid="close-mid" onclick={setPx(mid)}>Mid</button>
        {#if tif === 'Alo'}<button class="pick" data-testid="close-best" title="Best maker price: the {long ? 'ask' : 'bid'}" onclick={setPx(best)}>Best</button>{/if}
        <span class="tif" title="Time in force"><Menu testid="close-tif" ariaLabel="Close order time in force" value={tif} options={tifs} onpick={(v) => tif = v as Tif} /></span>
      {/snippet}
    </Field>
  {/if}
  <Field label="Size" bind:value={sizeText} cut={(v) => cutSz(v, d)} testid="close-size" placeholder="0">
    {#snippet suffix()}{symOf(coin)}{/snippet}
  </Field>
  <SizeSlider id="close" bind:pct onpct={setPct} />
  <div class="chips">
    {#each [25, 50, 75, 100] as v (v)}
      <button aria-pressed={pct === v} data-testid="close-chip-{v}" onclick={(e) => ((e.currentTarget as HTMLElement).blur(), setPct(v))}>{v}%</button>
    {/each}
  </div>
  <div class="rows">
    <p data-testid="close-summary">Close · <span class:buy={!long} class:sell={long}>{long ? 'Sell' : 'Buy'}</span> {fmtSz(sz)} {symOf(coin)}{limit ? (px > 0 ? ` at ${px}` : '') : ' at market'}</p>
    <span class="est"><abbr class="dim" data-testid="close-help" title={help}>PnL</abbr> <span data-testid="close-pnl" class:buy={pnl > 0} class:sell={pnl < 0}>{fmtUsd(pnl)}</span></span>
    <p class="fee dim" data-testid="close-fee"><abbr title="Closing fee at your current rates: maker {fmtNum(rate.maker * 100, 4)}% when the order rests first, taker {fmtNum(rate.taker * 100, 4)}% when it fills at once.">Fee</abbr>
      <span><span class:on={limit && tif !== 'Ioc'}>Maker {cost(feeAt(rate.maker))}</span> · <span class:on={!makerOnly}>Taker {cost(feeAt(rate.taker))}</span></span></p>
  </div>
  {#if error}<p class="err" data-testid="close-error">{error}</p>{/if}
</Dialog>

<style>
  .pick { background: none; color: var(--accent); padding: 0 2px; }
  .tif { display: inline-flex; align-self: stretch; margin-left: 10px; color: var(--text); }
  .chips { display: grid; grid-template-columns: repeat(4, 1fr); }
  .chips button { min-height: 28px; padding: 0; background: none; color: var(--dim); }
  .chips button[aria-pressed='true'] { color: var(--accent); font-weight: 600; }
  .rows { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; font-variant-numeric: tabular-nums; }
  .est { white-space: nowrap; }
  .fee { display: flex; flex-basis: 100%; justify-content: space-between; gap: 12px; }
  .fee .on { color: var(--text); }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    :global(.modal[data-testid='close-modal'][role='dialog'][data-sheet]) { right: 0; bottom: var(--clear); left: 0; padding: 10px 0 8px; gap: 8px; border-width: 1px 0 0; border-radius: var(--radius) var(--radius) 0 0; }
    :global(.modal[data-testid='close-modal'] > :not(.ui-field, .x)) { padding-inline: 8px; }
    :global(.modal[data-testid='close-modal'] > .ui-field) { border-inline: 0; border-radius: 0; padding-inline: 8px; }
    :global(.modal[data-testid='close-modal'] > .x) { top: 6px; right: 4px; }
    :global(.modal[data-testid='close-modal'] > h3) { margin: 0 40px 0 0; font-size: calc(var(--fs) * 1.143); line-height: 28px; }
    .chips button { min-height: 32px; }
  }
</style>
