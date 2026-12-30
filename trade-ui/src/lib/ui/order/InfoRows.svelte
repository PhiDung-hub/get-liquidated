<script lang="ts">
  import { market } from '$lib/market/market.svelte';
  import { isSpot, meta, quoteOf } from '$lib/market/meta.svelte';
  import { bbo } from '$lib/market/book.svelte';
  import { assetData } from '$lib/account/assetData.svelte';
  import { liqDist, liqDistance, markOf, positionOf } from '$lib/account/inventory.svelte';
  import { phone } from '$lib/ui/touch';
  import { fees, feeFor } from '$lib/account/fees.svelte';
  import { settings } from '$lib/settings/settings.svelte';
  import { estFill } from '$lib/orders/size';
  import type { Draft } from '$lib/orders/market';
  import { ticket, type TicketKind } from '$lib/orders/ticket.svelte';
  import { fmtFee, fmtNum, fmtPx } from '$lib/util/format';

  let { kind, isBuy, sz, px, ladder }: { kind: TicketKind; isBuy: boolean; sz: number; px: number; ladder: Draft[] } = $props();

  type Row = { label: string; value: string; short?: string; testid?: string; struck?: string; note?: string; far?: { text: string; tone: string }; tone?: string };
  const coin = $derived(market.coin);
  const szDec = $derived(meta.byName.get(coin)?.szDecimals ?? 0);
  const spot = $derived(isSpot(coin));
  const lev = $derived(assetData.coin === coin ? assetData.leverage : null);
  const pos = $derived(positionOf(coin));
  const value = $derived(kind === 'scale' ? ladder.reduce((t, d) => t + d.px * d.sz, 0) : sz * px);
  const usdc = (n: number) => `${fmtNum(n, 2)} ${quoteOf(coin)}`;
  const pct = (r: number, d: number) => `${(r * 100).toFixed(d)}%`;
  const rates = (f: { taker: number; maker: number }) => `${pct(f.taker, 4)} / ${pct(f.maker, 4)}`;
  const fee = $derived(feeFor(coin));
  const na = (ok: boolean, f: () => string) => (sz > 0 && ok ? f() : 'N/A');

  const far = $derived.by(() => {
    const d = pos?.szi && pos.liqPx && phone.current ? liqDistance(pos) : NaN;
    return d <= 10 ? { text: `(${pos!.liqPx! < markOf(pos!) ? '-' : '+'}${liqDist(pos!)})`, tone: d < 0.003 ? 'sell' : d < 0.01 ? 'warn' : 'dim' } : undefined;
  });
  const slippage = $derived.by(() => {
    const mid = (bbo.bid + bbo.ask) / 2;
    const est = kind === 'market' && sz > 0 ? estFill(isBuy, sz) : null;
    return [est && mid > 0 ? pct(Math.abs(est / mid - 1), 4) : '—', pct(settings.market.slippage, 2)];
  });

  /** Taker where the order fills at once, maker where it rests, and both (as the rates above) where it can end either way. */
  const cost = $derived.by((): Pick<Row, 'value' | 'tone'> => {
    if (!(sz > 0 && value > 0)) return { value: 'N/A' };
    if (kind === 'stopLimit' || kind === 'takeLimit' || kind === 'candle' || kind === 'chase') return { value: `${fmtFee(value * fee.taker)} / ${fmtFee(value * fee.maker)}`, tone: 'sell' };
    const now = (at: number) => (kind !== 'limit' && kind !== 'scale') || ticket.tif === 'Ioc' || (ticket.tif !== 'Alo' && (isBuy ? bbo.ask > 0 && at >= bbo.ask : at <= bbo.bid));
    const usd = (kind === 'scale' ? ladder : [{ px, sz }]).reduce((t, d) => t + d.px * d.sz * (now(d.px) ? fee.taker : fee.maker), 0);
    return { value: fmtFee(usd), tone: usd < 0 ? 'buy' : usd > 0 ? 'sell' : 'dim' };
  });

  const rows = $derived.by((): Row[] => [
    ...(kind === 'scale'
      ? [
          { label: 'Start', value: na(ladder.length > 0, () => fmtPx(ladder[0].px, szDec, spot)) },
          { label: 'End', value: na(ladder.length > 0, () => fmtPx(ladder[ladder.length - 1].px, szDec, spot)) }
        ]
      : spot ? [] : [{ label: phone.current ? 'Liq. Price' : 'Current Liq. Price', value: pos?.szi && pos.liqPx ? fmtPx(pos.liqPx, szDec) : 'N/A', far }]),
    { label: 'Order Value', value: na(value > 0, () => usdc(value)), testid: 'panel-value' },
    ...(spot ? [] : [{ label: 'Margin Required', value: na(value > 0 && !!lev, () => usdc(ticket.reduceOnly ? 0 : value / lev!.value)) }]),
    ...(kind === 'market' ? [{ label: 'Slippage', value: `Est: ${slippage[0]} / Max: ${slippage[1]}`, short: `${slippage[0]} / ${slippage[1]}` }] : []),
    // HL discounts some non-USDC spot quotes, and its pair discounts are not in userFees.
    { label: 'Fees', value: rates(fee), testid: 'panel-fees', ...(fee.scaled ? { struck: rates(fees), note: 'est.' } : spot && quoteOf(coin) !== 'USDC' ? { note: 'est.' } : {}) },
    { label: 'Est. Fee', testid: 'panel-fee', ...cost }
  ]);
</script>

<div class="info">
  {#each rows as r (r.label)}
    <div class="row" class:far={r.far}><span class="dim">{r.label}</span><span class="v" data-testid={r.testid} title={r.short && r.value}>{#if r.struck}<s class="dim" data-testid="panel-fees-base">{r.struck}</s>{' '}{/if}{#if r.short}<span class="full">{r.value}</span><span class="short">{r.short}</span>{:else}<span class={r.tone}>{r.value}</span>{/if}{#if r.note}{' '}<span class="dim">{r.note}</span>{/if}{#if r.far}{' '}<span class={r.far.tone} data-testid="panel-liq-distance">{r.far.text}</span>{/if}</span></div>
  {/each}
</div>

<style>
  .info { display: grid; gap: 10px; font-size: var(--fs); font-variant-numeric: tabular-nums; }
  .row { display: flex; justify-content: space-between; gap: 8px; line-height: calc(var(--fs) * 1.25); }
  .v { color: var(--bright); text-align: right; }
  /* A distance that does not fit wraps out of sight. */
  .far > .dim { flex: none; }
  .far > .v { height: calc(var(--fs) * 1.25); overflow: hidden; }
  .short { display: none; }
  .warn { color: var(--warn-text); }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .info { grid-template-columns: repeat(auto-fit, minmax(min(100%, 17em), 1fr)); gap: 1px 16px; }
    .full { display: none; }
    .short { display: inline; }
  }
</style>
