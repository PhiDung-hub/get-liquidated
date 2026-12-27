<script module lang="ts">
  import { ADL, asGroup, bookedPnl, entrySizeOf, fills, groupFills, REPRICED_MS, type Fill, type FillGroup } from '$lib/account/fills.svelte';
  import { cards, Folds, inFilter, Sorter, szDecimals as dec } from './tables.svelte';
  const folds = new Folds<string>();
  const known = (v: number) => (Number.isFinite(v) ? v : null);
  const sorter = new Sorter<FillGroup>([
    { key: 'time', label: 'Time (UTC)', value: (f) => f.time },
    { key: 'coin', label: 'Coin', value: (f) => f.coin, fixed: true },
    { key: 'dir', label: 'Direction', value: (f) => f.dir },
    { key: 'entry', label: 'Entry', value: (f) => known(f.entry), fixed: true, title: 'What an opening order paid, or the average entry of the size a close took off' },
    { key: 'exit', label: 'Exit', value: (f) => known(f.exit), fixed: true, title: 'What a close got' },
    { key: 'size', label: 'Size', value: (f) => f.sz, fixed: true },
    { key: 'pnl', label: 'PnL (net of fee)', value: (f) => f.pnl, title: 'Net of fees; a fee paid in the coin is valued at the fill price' },
    { key: 'value', label: 'Value', value: (f) => f.value },
    { key: 'fee', label: 'Fee', value: (f) => f.fee }
  ], 'time', (a, b) => b.time - a.time);
</script>

<script lang="ts">
  import { fillProgress, openOrders } from '$lib/account/orders.svelte';
  import { ledger } from '$lib/exchange/ledger.svelte';
  import { isSpot, quoteOf } from '$lib/market/meta.svelte';
  import { fmtNum, fmtPx, fmtSz, fmtTime, fmtUsd, fmtWhen } from '$lib/util/format';
  import CardSort from './CardSort.svelte';
  import Coin from './Coin.svelte';
  import SortHead from './SortHead.svelte';

  const px = (f: Fill, p: number) => fmtPx(p, dec(f.coin), isSpot(f.coin));
  const liqNote = (f: Fill) => f.backstop
    ? `This was a backstop liquidation that triggered when the mark price hit ${px(f, f.liqMarkPx!)} and was unable to be liquidated against the book. This position was taken over by the protocol at a clearance price of ${px(f, f.px)}.`
    : `The liquidation was sent to the book when the mark price reached ${px(f, f.liqMarkPx!)}. The order executed at ${px(f, f.px)}.`;
  const IMPROVED = "This fill price was more favorable to you than the price chart at that time, because your order provided liquidity to another user's liquidation.";
  const DELEVERAGED = 'Hyperliquid closed this position against a liquidated trader when the book could not take the liquidation. None of your orders were involved.';
  const liqLabel = (f: Fill) => f.dir.startsWith('Liquidated ') ? ['Backstop Liquidation', f.dir.slice(11)] : f.liquidation ? ['Market Order Liquidation', f.dir] : null;
  const shown = $derived(fills.list.filter((f) => inFilter('fills', f.coin, f.side === 'B')));
  const orders = $derived(groupFills(shown));
  const rows = $derived(sorter.sort(orders).slice(0, 500));
  const placed = $derived(new Map(ledger.entries.map((e) => [e.cloid, e])));
  const resting = $derived(new Map(openOrders.list.map((o) => [`${o.coin}:${o.side}:${o.cloid}`, o])));
  const net = $derived(shown.reduce((s, f) => s + bookedPnl(f), 0));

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
</script>

{#if cards.current}
  <div class="bar">
    <abbr class="dim" data-testid="fills-help" title="{fills.seeded ? `Since ${fmtWhen(fills.from)}. ` : ''}TWAP slice fills are not listed. Net of fees.">{fills.seeded ? `${shown.length} fills` : 'loading history…'}</abbr>
    <span class="num" class:buy={net >= 0} class:sell={net < 0}>{fmtUsd(net)}</span>
  </div>
{:else}
  <div class="bar">
    <span class="dim">{fills.seeded ? `${shown.length} fills since ${fmtWhen(fills.from)}` : 'loading history…'}</span>
    <span class="num" title="A spot buy's fee in coins counts when the coins are sold." class:buy={net >= 0} class:sell={net < 0}>total: {fmtUsd(net)} net of fee</span>
    <span class="dim">TWAP slice fills are not listed.</span>
  </div>
{/if}
{#snippet dir(f: Fill)}{@const label = liqLabel(f)}{#if label}<span class="liq" data-testid="liq-marker">{label[0]}</span>: {label[1]}{:else if f.dir === ADL}<abbr title={DELEVERAGED}>{ADL}</abbr>{:else}{f.dir}{#if f.priceImproved}{' '}<abbr data-testid="price-improved" title={IMPROVED}>(Price Improved)</abbr>{/if}{/if}{/snippet}
{#snippet paid(f: Fill, shown: number)}{#if f.liquidation && f.liqMarkPx !== null}<abbr data-testid="liq-price" data-help-numbers title={liqNote(f)}>{px(f, shown)}</abbr>{:else}{px(f, shown)}{/if}{/snippet}
{#snippet price(f: Fill, shown: number)}<span data-testid="fill-price">{@render paid(f, shown)}</span>{/snippet}
{#snippet entry(f: FillGroup)}{#if Number.isNaN(f.exit)}{@render price(f, f.entry)}{:else}<span data-testid="fill-entry">{Number.isNaN(f.entry) ? '—' : px(f, f.entry)}</span>{/if}{/snippet}
{#snippet exit(f: FillGroup)}{#if Number.isNaN(f.exit)}—{:else}{@render price(f, f.exit)}{/if}{/snippet}
{#snippet value(f: Fill, v: number)}{isSpot(f.coin) ? `${fmtNum(v, 2)} ${quoteOf(f.coin)}` : fmtUsd(v)}{/snippet}
{#snippet progress(p: NonNullable<ReturnType<typeof progressOf>>, coin: string)}<span class="partial">Partial fill</span> <span class="num">{fmtSz(p.filled, dec(coin))} / {fmtSz(p.total, dec(coin))}</span>{/snippet}

{#if !rows.length}
  <p class="dim" data-testid="account-empty">{!fills.seeded ? 'Loading fills…' : fills.list.length ? 'No fills match the filter.' : 'No fills.'}</p>
{:else if cards.current}
  <CardSort {sorter} name="fills" keys={['value', 'pnl', 'time']} />
  <div class="cards trading-rows">
    {#each rows.slice(0, cardsShown) as f (f.id)}
      {@const open = folds.has(f.id)}
      {@const partial = progressOf(f)}
      {@const opening = Number.isNaN(f.exit)}
      {@const many = f.parts.length > 1}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div class="card fill" class:open data-testid="fill-row" onclick={(e) => !(e.target as Element).closest('button, abbr') && folds.toggle(f.id)}>
        <div class="head">
          <span class="fill-identity"><Coin coin={f.coin} /> <b class:buy={f.side === 'B'} class:sell={f.side === 'A'}>{@render dir(f)}</b>{#if many} <span class="dim" data-testid="fill-count">{f.parts.length} fills</span>{/if}</span>
          <span class="net">
            <span class="num" title="Closed PnL, net of fees" data-testid="fill-pnl" class:buy={f.pnl >= 0} class:sell={f.pnl < 0}>{fmtUsd(f.pnl)}</span>
            <button class="chevron" data-testid="fill-expand" aria-expanded={open} aria-label="{open ? 'Hide' : 'Show'} fill details" onclick={() => folds.toggle(f.id)}>{open ? '▴' : '▾'}</button>
          </span>
        </div>
        <div class="cols" data-testid="fill-summary">
          {#if sorter.key === 'value'}
            <div class="field"><span class="label on">Value</span><span class="value num" class:buy={f.side === 'B'} class:sell={f.side === 'A'}>{@render value(f, f.value)}</span></div>
          {:else}
            <div class="field"><span class="label">Size</span><span class="value num" class:buy={f.side === 'B'} class:sell={f.side === 'A'} data-testid="fill-size">{fmtSz(f.sz, dec(f.coin))}</span></div>
          {/if}
          <div class="field"><span class="label">{opening && many ? 'Avg. entry' : 'Entry'}</span><span class="num" class:value={!Number.isNaN(f.entry)} class:dim={Number.isNaN(f.entry)}>{@render entry(f)}</span></div>
          <div class="field"><span class="label">{!opening && many && !f.liquidation ? 'Avg. exit' : 'Exit'}</span><span class="num" class:value={!opening} class:dim={opening}>{@render exit(f)}</span></div>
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
          {@const [date, clock] = fmtTime(f.time).split(' ')}
          <div class="cols fill-details" data-testid="fill-details">
            {#if sorter.key === 'value'}<div class="field"><span class="label">Size</span><span class="value num" data-testid="fill-size">{fmtSz(f.sz, dec(f.coin))}</span></div>{:else}<div class="field"><span class="label">Value</span><span class="value num">{@render value(f, f.value)}</span></div>{/if}
            <div class="field"><span class="label">Fee</span><span class="value num">{feesOf(f)}</span></div>
            <div class="field"><span class="label">Role</span><span class="value">{roleOf(f)}</span></div>
            <!-- What the line above leaves out: the date of a fill from today, the seconds of an older one. -->
            <div class="field">{#if !many}{@const today = fmtWhen(f.time) === clock}<span class="label">{today ? 'Date' : 'UTC'}</span><span class="value num">{today ? date : clock}</span>{/if}</div>
            {#if partial}<div class="field"><span class="label">{partial.working ? 'Remaining' : 'Unfilled'}</span><span class="value num" data-testid="fill-remaining">{fmtSz(partial.remaining, dec(f.coin))}</span></div>{/if}
          </div>
        {/if}
      </div>
    {/each}
    {#if rows.length > cardsShown}<button class="more" data-testid="fills-more" onclick={() => (cardsShown += CARD_STEP)}>Show more</button>{:else}{@render rest()}{/if}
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
      <col style:width="10%" />
      <col style:width="8%" />
      <col style:width="9%" />
      <col style:width="5%" />
      <col style:width="4%" />
    </colgroup>
    <thead><tr><SortHead {sorter} /><th>Type</th><th>Role</th></tr></thead>
    <tbody>
      {#each rows as f (f.id)}
        {@const partial = progressOf(f)}
        {@const open = f.parts.length > 1 && folds.has(f.id)}
        <tr data-testid="fill-row">
          <td class="num dim">{fmtTime(f.time)}</td>
          <td class="fill-coin"><Coin coin={f.coin} /></td>
          <td class="direction" class:buy={f.side === 'B'} class:sell={f.side === 'A'}>{@render dir(f)}{#if f.parts.length > 1}{' '}<button class="count" data-testid="fill-expand" aria-expanded={open} onclick={(e) => (e.detail && e.currentTarget.blur(), folds.toggle(f.id))}>{f.parts.length} fills {open ? '▴' : '▾'}</button>{/if}{#if partial}{' · '}{@render progress(partial, f.coin)}{/if}</td>
          <td class="num">{@render entry(f)}</td>
          <td class="num">{@render exit(f)}</td>
          <td class="num">{fmtSz(f.sz, dec(f.coin))}</td>
          <td class="num" class:buy={f.pnl >= 0} class:sell={f.pnl < 0}>{fmtUsd(f.pnl)}</td>
          <td class="num quote">{@render value(f, f.value)}</td>
          <td class="num dim quote">{feesOf(f)}</td>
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
              <td class="num">{fmtUsd(p.pnl)}</td>
              <td class="num quote">{@render value(p, p.value)}</td>
              <td class="num quote">{feesOf(p)}</td>
              <td></td>
              <td>{roleOf(p)}</td>
            </tr>
          {/each}
        {/if}
      {/each}
    </tbody>
  </table>
  {@render rest()}
{/if}

{#snippet rest()}{#if orders.length > rows.length}<p class="dim" data-testid="fills-rest">First {rows.length} of {orders.length.toLocaleString('en-US')} orders in this sort. Filter by coin or side, or reverse the sort, for the rest.</p>{/if}{/snippet}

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
  .fill-progress { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 12px; padding: 4px 0; color: var(--bright); font-size: max(10px, calc(var(--fs) * 0.857)); }
  .partial { color: var(--warn); }
  .direction .num { white-space: nowrap; }
  .fill-details { row-gap: 6px; margin-top: 4px; }
  .fill .chevron { min-width: 0; min-height: 0; padding: 0; background: none; color: var(--dim); }
  .liq { color: var(--sell-text); font-weight: 600; }
</style>
