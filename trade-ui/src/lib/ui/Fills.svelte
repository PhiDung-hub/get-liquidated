<script module lang="ts">
  import { cards, Folds, inFilter, Sorter, szDecimals as dec } from './tables.svelte';
  const folds = new Folds<string>();
</script>

<script lang="ts">
  import { asGroup, entrySizeOf, fills, groupFills, netPnl, REPRICED_MS, type Fill, type FillGroup } from '$lib/account/fills.svelte';
  import { fillProgress, openOrders } from '$lib/account/orders.svelte';
  import { ledger } from '$lib/exchange/ledger.svelte';
  import { isSpot, quoteOf } from '$lib/market/meta.svelte';
  import { fmtNum, fmtPx, fmtSz, fmtTime, fmtUsd, fmtWhen } from '$lib/util/format';
  import { settings } from '$lib/settings/settings.svelte';
  import CardSort from './CardSort.svelte';
  import Coin from './Coin.svelte';
  import Pepe from './Pepe.svelte';
  import { play } from './Fx.svelte';
  import SortHead from './SortHead.svelte';

  const px = (f: Fill, p: number) => fmtPx(p, dec(f.coin), isSpot(f.coin));
  const liqNote = (f: Fill) => f.backstop
    ? `This was a backstop liquidation that triggered when the mark price hit ${px(f, f.liqMarkPx!)} and was unable to be liquidated against the book. This position was taken over by the protocol at a clearance price of ${px(f, f.px)}.`
    : `The liquidation was sent to the book when the mark price reached ${px(f, f.liqMarkPx!)}. The order executed at ${px(f, f.px)}.`;
  const IMPROVED = "This fill price was more favorable to you than the price chart at that time, because your order provided liquidity to another user's liquidation.";
  const liqLabel = (f: Fill) => f.dir.startsWith('Liquidated ') ? ['Backstop Liquidation', f.dir.slice(11)] : f.liquidation ? ['Market Order Liquidation', f.dir] : null;
  const known = (v: number) => (Number.isFinite(v) ? v : null);
  const sorter = new Sorter<FillGroup>([
    { key: 'time', label: 'Time (UTC)', value: (f) => f.time },
    { key: 'coin', label: 'Coin', value: (f) => f.coin },
    { key: 'dir', label: 'Direction', value: (f) => f.dir },
    { key: 'entry', label: 'Entry', value: (f) => known(f.entry), title: 'What an opening order paid, or the average entry of the size a close took off' },
    { key: 'exit', label: 'Exit', value: (f) => known(f.exit), title: 'What a close got' },
    { key: 'size', label: 'Size', value: (f) => f.sz },
    { key: 'value', label: 'Value', value: (f) => f.value },
    { key: 'fee', label: 'Fee', value: (f) => f.fee },
    { key: 'pnl', label: 'PnL (net of fee)', value: (f) => f.pnl, title: 'Net of fees; a fee paid in the coin is valued at the fill price' }
  ], 'time', (a, b) => b.time - a.time);
  const shown = $derived(fills.list.filter((f) => inFilter(f.coin, f.side === 'B')));
  const orders = $derived(groupFills(shown));
  const rows = $derived(sorter.sort(orders).slice(0, 500));
  const placed = $derived(new Map(ledger.entries.map((e) => [e.cloid, e])));
  const resting = $derived(new Map(openOrders.list.map((o) => [`${o.coin}:${o.side}:${o.cloid}`, o])));
  const net = $derived(shown.reduce((s, f) => s + netPnl(f), 0));

  folds.offer(() => rows.map((f) => f.id));
  const split = (f: FillGroup) => f.parts.map((p) => asGroup([p]));
  const roleOf = (f: FillGroup) => (f.parts.every((p) => p.crossed === f.crossed) ? (f.crossed ? 'taker' : 'maker') : 'mixed');
  const feesOf = (f: FillGroup) => [...new Set(f.parts.map((p) => p.feeToken))].map((token) => {
    const fee = f.parts.reduce((s, p) => s + (p.feeToken === token ? p.fee : 0), 0);
    return `${token === 'USDC' ? fmtNum(fee, 4) : fmtSz(fee)} ${token}`;
  }).join(' + ');
  /** A repriced order rests under a new oid at the size it was last sent with, so its earlier fills count on both sides. Once it is gone, only a chase's own entry still holds the full size. */
  function progressOf(f: FillGroup) {
    if (!f.parts.some((x) => entrySizeOf(x) > 0)) return null;
    const p = fillProgress(f), o = f.cloid ? resting.get(`${f.coin}:${f.side}:${f.cloid}`) : undefined, sent = placed.get(f.cloid ?? '');
    const live = o && (o.oid === f.oid || o.timestamp - f.time < REPRICED_MS) ? o : undefined;
    const asked = sent?.kind === 'chase' ? sent.sz : 0;
    if (f.parts.every((x) => x.oid === (live ?? f).oid) && (live || !asked)) return p?.partial ? p : null;
    const remaining = !live ? asked - f.sz : live.oid === f.oid && p ? p.remaining : live.sz;
    return remaining > f.sz * 1e-9 ? { filled: f.sz, total: f.sz + remaining, remaining, working: !!live || !!p?.working } : null;
  }

  const CARD_STEP = 50;
  let cardsShown = $state(CARD_STEP);

  const CARD_H = 320;
  let liq = $state<{ f: FillGroup; x: number; y: number; above: boolean } | null>(null);
  let card = $state<HTMLDivElement>();
  const showLiq = (f: FillGroup, el: Element) => {
    if (!settings.display.lol) return;
    const r = el.getBoundingClientRect();
    const above = r.top > CARD_H + 8;
    if (liq?.f.id !== f.id) play('liquidated');
    liq = { f, x: r.left + r.width / 2, y: above ? r.top - 6 : r.bottom + 6, above };
  };
  const tapLiq = (e: PointerEvent, f: FillGroup) => {
    const marker = e.pointerType === 'touch' && (e.target as Element).closest('[data-testid=liq-marker]');
    if (!marker || !f.liquidation) return;
    if (liq?.f.id === f.id) liq = null;
    else showLiq(f, marker);
  };
  const left = $derived.by(() => {
    if (!liq || !card) return liq?.x ?? 0;
    const w = card.offsetWidth;
    return Math.min(Math.max(8, liq.x - w / 2), innerWidth - w - 8);
  });
  $effect(() => {
    if (!liq) return;
    const hide = () => (liq = null);
    const away = (e: PointerEvent) => !(e.target as Element | null)?.closest?.('[data-testid=liq-marker]') && hide();
    document.addEventListener('pointerdown', away);
    addEventListener('scroll', hide, true);
    return () => {
      document.removeEventListener('pointerdown', away);
      removeEventListener('scroll', hide, true);
    };
  });
</script>

{#if cards.current}
  <div class="bar">
    <abbr class="dim" data-testid="fills-help" title="{fills.seeded ? '~77 days kept by Hyperliquid. ' : ''}TWAP slice fills are not listed. Net of fees.">{fills.seeded ? `${shown.length} fills` : 'loading history…'}</abbr>
    <CardSort {sorter} name="fills" />
    <span class="num" class:buy={net >= 0} class:sell={net < 0}>{fmtUsd(net)}</span>
  </div>
{:else}
  <div class="bar">
    <span class="dim">{fills.seeded ? `${shown.length} fills · ~77 days kept by Hyperliquid` : 'loading history…'}</span>
    <span class="num" class:buy={net >= 0} class:sell={net < 0}>total: {fmtUsd(net)} net of fee</span>
    <span class="dim">TWAP slice fills are not listed.</span>
  </div>
{/if}
{#snippet dir(f: Fill)}{@const label = liqLabel(f)}{#if label}<span class="liq" class:hover={settings.display.lol && f.liquidation} data-testid="liq-marker">{label[0]}</span>: {label[1]}{:else}{f.dir}{#if f.priceImproved}{' '}<abbr data-testid="price-improved" title={IMPROVED}>(Price Improved)</abbr>{/if}{/if}{/snippet}
{#snippet paid(f: Fill, shown: number)}{#if f.liquidation && f.liqMarkPx !== null}<abbr data-testid="liq-price" data-help-numbers title={liqNote(f)}>{px(f, shown)}</abbr>{:else}{px(f, shown)}{/if}{/snippet}
{#snippet price(f: Fill, shown: number)}<span data-testid="fill-price">{@render paid(f, shown)}</span>{/snippet}
{#snippet entry(f: FillGroup)}{#if Number.isNaN(f.exit)}{@render price(f, f.entry)}{:else}<span data-testid="fill-entry">{Number.isNaN(f.entry) ? '—' : px(f, f.entry)}</span>{/if}{/snippet}
{#snippet exit(f: FillGroup)}{#if Number.isNaN(f.exit)}—{:else}{@render price(f, f.exit)}{/if}{/snippet}
{#snippet value(f: Fill, v: number)}{isSpot(f.coin) ? `${fmtNum(v, 2)} ${quoteOf(f.coin)}` : fmtUsd(v)}{/snippet}
{#snippet progress(p: NonNullable<ReturnType<typeof progressOf>>, coin: string)}<span class="partial">Partial fill</span> <span class="num">{fmtSz(p.filled, dec(coin))} / {fmtSz(p.total, dec(coin))}</span>{/snippet}

{#if !rows.length}
  <p class="dim" data-testid="account-empty">{!fills.seeded ? 'Loading fills…' : fills.list.length ? 'No fills match the filter.' : 'No fills.'}</p>
{:else if cards.current}
  <div class="cards trading-rows">
    {#each rows.slice(0, cardsShown) as f (f.id)}
      {@const open = folds.has(f.id)}
      {@const partial = progressOf(f)}
      {@const opening = Number.isNaN(f.exit)}
      {@const many = f.parts.length > 1}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div class="card fill" class:open data-testid="fill-row" onclick={(e) => !(e.target as Element).closest(settings.display.lol ? 'button, abbr, [data-testid=liq-marker]' : 'button, abbr') && folds.toggle(f.id)} onpointerenter={(e) => f.liquidation && e.pointerType !== 'touch' && showLiq(f, e.currentTarget)} onpointerleave={(e) => e.pointerType !== 'touch' && liq?.f.id === f.id && (liq = null)} onpointerup={(e) => tapLiq(e, f)}>
        <div class="head">
          <span class="fill-identity"><Coin coin={f.coin} /> <b class:buy={f.side === 'B'} class:sell={f.side === 'A'}>{@render dir(f)}</b>{#if many} <span class="dim" data-testid="fill-count">{f.parts.length} fills</span>{/if}</span>
          <span class="net">
            <span class="num" title="Closed PnL, net of fees" data-testid="fill-pnl" class:buy={f.pnl >= 0} class:sell={f.pnl < 0}>{fmtUsd(f.pnl)}</span>
            <button class="chevron" data-testid="fill-expand" aria-expanded={open} aria-label="{open ? 'Hide' : 'Show'} fill details" onclick={() => folds.toggle(f.id)}>{open ? '▴' : '▾'}</button>
          </span>
        </div>
        <div class="cols" data-testid="fill-summary">
          <div class="field"><span class="label" class:on={sorter.key === 'size'}>Size</span><span class="value num" class:buy={f.side === 'B'} class:sell={f.side === 'A'} data-testid="fill-size">{fmtSz(f.sz, dec(f.coin))}</span></div>
          <div class="field"><span class="label" class:on={sorter.key === 'entry'}>{opening && many ? 'Avg. entry' : 'Entry'}</span><span class="num" class:value={!Number.isNaN(f.entry)} class:dim={Number.isNaN(f.entry)}>{@render entry(f)}</span></div>
          <div class="field"><span class="label" class:on={sorter.key === 'exit'}>{!opening && many && !f.liquidation ? 'Avg. exit' : 'Exit'}</span><span class="num" class:value={!opening} class:dim={opening}>{@render exit(f)}</span></div>
          <div class="field"><span class="label" class:on={sorter.key === 'time'}>Time</span><span class="num dim" title="{fmtTime(f.time)} UTC">{fmtWhen(f.time)}</span></div>
          {#if open && many}
            {#each split(f) as p (p.tid)}
              <span class="part num" data-testid="fill-part">{fmtSz(p.sz, dec(f.coin))}</span>
              <span class="part num">{Number.isNaN(p.exit) ? px(p, p.entry) : ''}</span>
              <span class="part num">{#if !Number.isNaN(p.exit)}{@render paid(p, p.exit)}{/if}</span>
              <span class="part num" title="{fmtTime(p.time)} UTC">{fmtTime(p.time).slice(0, 5) === fmtTime(f.time).slice(0, 5) ? fmtTime(p.time).slice(6) : fmtWhen(p.time)}</span>
            {/each}
          {/if}
        </div>
        {#if partial}<div class="fill-progress" data-testid="fill-progress">{@render progress(partial, f.coin)}</div>{/if}
        {#if open}
          <dl class="fill-details" data-testid="fill-details">
            {#if !many}<div><dt>Time (UTC)</dt><dd class="num">{fmtTime(f.time)}</dd></div>{/if}
            <div><dt>Trade value</dt><dd class="num quote">{@render value(f, f.value)}</dd></div>
            <div><dt>Fee</dt><dd class="num">{feesOf(f)}</dd></div>
            <div><dt>Role</dt><dd>{roleOf(f)}</dd></div>
            {#if partial}<div><dt>{partial.working ? 'Remaining' : 'Unfilled'}</dt><dd class="num" data-testid="fill-remaining">{fmtSz(partial.remaining, dec(f.coin))}</dd></div>{/if}
          </dl>
        {/if}
      </div>
    {/each}
    {#if rows.length > cardsShown}<button class="more" data-testid="fills-more" onclick={() => (cardsShown += CARD_STEP)}>Show more</button>{/if}
  </div>
{:else}
  <table class="fills-table">
    <colgroup>
      <col style:width="11%" />
      <col style:width="8%" />
      <col style:width="20%" />
      <col style:width="8%" />
      <col style:width="8%" />
      <col style:width="9%" />
      <col style:width="8%" />
      <col style:width="9%" />
      <col style:width="10%" />
      <col style:width="5%" />
      <col style:width="4%" />
    </colgroup>
    <thead><tr><SortHead {sorter} /><th>Type</th><th>Role</th></tr></thead>
    <tbody>
      {#each rows as f (f.id)}
        {@const partial = progressOf(f)}
        {@const open = f.parts.length > 1 && folds.has(f.id)}
        <tr data-testid="fill-row" onpointerenter={(e) => f.liquidation && e.pointerType !== 'touch' && showLiq(f, e.currentTarget)} onpointerleave={(e) => e.pointerType !== 'touch' && liq?.f.id === f.id && (liq = null)} onpointerup={(e) => tapLiq(e, f)}>
          <td class="num dim">{fmtTime(f.time)}</td>
          <td class="fill-coin"><Coin coin={f.coin} /></td>
          <td class="direction" class:buy={f.side === 'B'} class:sell={f.side === 'A'}>{@render dir(f)}{#if f.parts.length > 1}{' '}<button class="count" data-testid="fill-expand" aria-expanded={open} onclick={(e) => (e.detail && e.currentTarget.blur(), folds.toggle(f.id))}>{f.parts.length} fills {open ? '▴' : '▾'}</button>{/if}{#if partial}{' · '}{@render progress(partial, f.coin)}{/if}</td>
          <td class="num">{@render entry(f)}</td>
          <td class="num">{@render exit(f)}</td>
          <td class="num">{fmtSz(f.sz, dec(f.coin))}</td>
          <td class="num quote">{@render value(f, f.value)}</td>
          <td class="num dim quote">{feesOf(f)}</td>
          <td class="num" class:buy={f.pnl >= 0} class:sell={f.pnl < 0}>{fmtUsd(f.pnl)}</td>
          <td class="dim fill-type">{placed.get(f.cloid ?? '')?.kind ?? '—'}</td>
          <td class="dim">{roleOf(f)}</td>
        </tr>
        {#if open}
          {#each split(f) as p (p.tid)}
            <tr class="part" data-testid="fill-part">
              <td class="num">{fmtTime(p.time)}</td>
              <td></td>
              <td>{p.dir === f.dir ? '' : p.dir}{#if p.priceImproved}{' '}<abbr title={IMPROVED}>(Price Improved)</abbr>{/if}</td>
              <td class="num">{Number.isNaN(p.exit) ? px(p, p.entry) : ''}</td>
              <td class="num">{#if !Number.isNaN(p.exit)}{@render paid(p, p.exit)}{/if}</td>
              <td class="num">{fmtSz(p.sz, dec(p.coin))}</td>
              <td class="num quote">{@render value(p, p.value)}</td>
              <td class="num quote">{feesOf(p)}</td>
              <td class="num">{fmtUsd(p.pnl)}</td>
              <td></td>
              <td>{roleOf(p)}</td>
            </tr>
          {/each}
        {/if}
      {/each}
    </tbody>
  </table>
{/if}
{#if liq}
  {@const f = liq.f}
  <div bind:this={card} class="liq-card" class:above={liq.above} role="tooltip" data-testid="liq-card" style:left="{left}px" style:top="{liq.y}px">
    <Pepe kind="liq" />
    <b class="sell">LIQUIDATED</b>
    <span class="loss"><Coin coin={f.coin} /> <b class="num" data-testid="liq-card-pnl">{fmtUsd(f.pnl)}</b></span>
  </div>
{/if}

<style>
  .fills-table { table-layout: fixed; min-width: 100em; }
  .fill-coin, .direction, .fill-type, .quote { white-space: normal; }
  .fill-coin, .direction, .fill-type { overflow-wrap: anywhere; }
  .bar { display: flex; gap: 14px; align-items: center; padding: 6px 8px; font-size: max(8px, calc(var(--fs) * 0.917)); flex-wrap: wrap; }
  p { padding: 12px; }
  .bar:has(abbr) { justify-content: space-between; gap: 2px 6px; padding-block: 2px; }
  .more { align-self: center; padding: 4px 10px; background: none; color: var(--dim); }
  .fill { gap: 2px; cursor: pointer; -webkit-tap-highlight-color: transparent; }
  .fill .head { flex-wrap: wrap; align-items: center; gap: 4px 12px; }
  .fill-identity { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; }
  .net { display: flex; flex: none; align-items: baseline; gap: 6px; margin-left: auto; }
  .card.fill .cols { grid-template-columns: repeat(4, minmax(min-content, 1fr)); font-size: min(var(--fs), 4cqi); }
  .cols > :nth-child(4n) { align-items: flex-end; text-align: right; white-space: nowrap; }
  .part { color: var(--dim); }
  .cols .part { padding-top: 4px; }
  td .count { min-height: 0; padding: 0 3px; background: none; color: var(--dim); }
  td .count:hover { color: var(--bright); }
  .fill-details dt { color: var(--dim); font-size: max(10px, calc(var(--fs) * 0.857)); font-weight: 400; }
  .fill-details dd { color: var(--bright); font-weight: 500; }
  .fill-progress { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 12px; padding: 4px 0; color: var(--bright); font-size: max(10px, calc(var(--fs) * 0.857)); }
  .partial { color: var(--warn); }
  .direction .num { white-space: nowrap; }
  .fill-details { display: grid; gap: 10px; margin: 4px 0 2px; padding-top: 10px; border-top: 1px solid var(--line); }
  .fill-details > div { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); align-items: baseline; gap: 16px; }
  .fill-details dd { margin: 0; text-align: right; overflow-wrap: anywhere; }
  .fill .chevron { min-width: 0; min-height: 0; padding: 0; background: none; color: var(--dim); }
  .liq { color: var(--sell-text); font-weight: 600; }
  .liq.hover { cursor: pointer; text-decoration: underline dashed; text-underline-offset: 3px; }
  .liq-card {
    position: fixed; z-index: 50; display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 8px 10px; max-width: calc(100vw - 16px);
    background: var(--panel); color: var(--text); border: 1px solid color-mix(in srgb, var(--sell) 55%, var(--line)); border-radius: var(--radius); box-shadow: 0 6px 20px color-mix(in srgb, #000 40%, transparent);
    font-size: max(8px, calc(var(--fs) * 0.95)); text-align: center; pointer-events: none;
  }
  .liq-card.above { transform: translateY(-100%); }
  .liq-card > b { margin-top: 4px; letter-spacing: 0.12em; }
  .loss { display: flex; align-items: baseline; gap: 10px; color: var(--bright); font-weight: 600; font-size: calc(var(--fs) * 1.2); }
  .loss b { color: var(--sell); font: 700 36px/1.1 var(--mono); text-shadow: 0 0 14px color-mix(in srgb, var(--sell) 55%, #5a0010); }
  :global(:root[data-theme='paper']) .loss b { text-shadow: none; }
</style>
