<script module lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  const expanded = new SvelteSet<string>();
</script>

<script lang="ts">
  import { FUNDING_DAY_MS, FUNDING_LIMIT, funding, type Funding } from '$lib/account/funding.svelte';
  import { meta } from '$lib/market/meta.svelte';
  import { fmtCompact, fmtNum, fmtSz, fmtTime, fmtUsd, fmtUsdShort, fmtWhen, fundingAmount } from '$lib/util/format';
  import CardSort from './CardSort.svelte';
  import SortHead from './SortHead.svelte';
  import Coin from './Coin.svelte';
  import { cardFold, cards, inFilter, Sorter } from './tables.svelte';

  const dec = (coin: string) => meta.byName.get(coin)?.szDecimals;
  const sorter = new Sorter<Funding>([
    { key: 'time', label: 'Time (UTC)', value: f => f.time },
    { key: 'coin', label: 'Coin', value: f => f.coin },
    { key: 'size', label: 'Size', value: f => f.szi },
    { key: 'rate', label: 'Rate', value: f => f.rate, title: 'Positive rates mean longs pay shorts. Negative rates mean shorts pay longs.' },
    { key: 'payment', label: 'Payment', value: f => f.usdc }
  ], 'time', (a, b) => b.time - a.time);
  let days = $state(0);
  let now = $state(Date.now());
  $effect(() => {
    if (!days) return;
    now = Date.now();
    const timer = setInterval(() => now = Date.now(), 60_000);
    return () => clearInterval(timer);
  });
  const start = $derived(days ? now - days * FUNDING_DAY_MS : 0);
  const partial = $derived(funding.list.length === FUNDING_LIMIT && funding.list[FUNDING_LIMIT - 1].time > start);
  const shown = $derived(funding.list.filter(f => f.time >= start && inFilter(f.coin, f.szi > 0)));
  const rows = $derived(sorter.sort(shown));
  const total = $derived(shown.reduce((s, f) => s + f.usdc, 0));
  const keyOf = (f: Funding) => `${f.time}:${f.coin}`;
  const toggle = (k: string) => (expanded.has(k) ? expanded.delete(k) : expanded.add(k));
  const allOpen = $derived(rows.every((f) => expanded.has(keyOf(f))));
  const toggleAll = () => (allOpen ? expanded.clear() : rows.forEach((f) => expanded.add(keyOf(f))));
  $effect(() => {
    cardFold.open = allOpen;
    cardFold.run = cards.current && rows.length > 1 ? toggleAll : null;
    return () => void (cardFold.run = null);
  });

  const CARD_STEP = 50;
  let cardsShown = $state(CARD_STEP);
</script>

<div class="bar">
  <div class="ranges" role="group" aria-label="Funding period">
    {#each [1, 7, 30, 0] as d}
      <button aria-pressed={days === d} onclick={() => days = d}>{d === 1 ? '24h' : d ? d + 'd' : 'All'}</button>
    {/each}
  </div>
  {#if cards.current}<CardSort {sorter} name="funding" />{/if}
  <span class="num total" class:buy={total >= 0} class:sell={total < 0} data-help={partial ? '' : undefined} title={partial ? `Partial total. Loaded history covers up to the latest ${FUNDING_LIMIT} payments.` : undefined}>Total shown: {fmtUsd(total)}</span>
</div>

{#if !rows.length}
  <p class="dim" data-testid="account-empty">{funding.list.length ? 'No funding payments match the filter.' : funding.ready ? 'No funding payments yet.' : 'Loading funding…'}</p>
{:else}
  {#if cards.current}
    <div class="cards trading-rows funding">
      {#each rows.slice(0, cardsShown) as f (keyOf(f))}
        {@const k = keyOf(f)}
        {@const open = expanded.has(k)}
        {@const size = Math.abs(f.szi) >= 1000 ? fmtCompact(f.szi) : fmtSz(f.szi, dec(f.coin))}
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div class="card" class:open data-testid="funding-row" onclick={(e) => !(e.target as Element).closest('button, abbr') && toggle(k)}>
          <div class="head">
            <Coin coin={f.coin} />
            <span class="net"><span class="num" class:buy={f.usdc >= 0} class:sell={f.usdc < 0} title={fundingAmount(f.usdc)} data-testid="funding-payment">{open || Math.abs(f.usdc) < 1e5 ? fundingAmount(f.usdc) : fmtUsdShort(f.usdc)}</span><button class="chevron" data-testid="funding-expand" aria-expanded={open} aria-label="{open ? 'Hide' : 'Show'} funding details" onclick={(e) => (e.stopPropagation(), toggle(k), e.currentTarget.blur())}>{open ? '▴' : '▾'}</button></span>
          </div>
          <div class="cols" data-testid="funding-summary">
            <div class="field"><span class="label" class:on={sorter.key === 'size'}>Size</span><span class="value num" class:buy={f.szi > 0} class:sell={f.szi < 0} title={fmtSz(f.szi, dec(f.coin))}>{open ? fmtSz(f.szi, dec(f.coin)) : size}</span></div>
            <div class="field"><span class="label" class:on={sorter.key === 'rate'}>Rate</span><span class="value num" class:buy={f.rate > 0} class:sell={f.rate < 0}>{fmtNum(f.rate * 100, 4)}%</span></div>
            <div class="field"><span class="label" class:on={sorter.key === 'time'}>Time</span><span class="num dim" title="{fmtTime(f.time)} UTC">{open ? fmtTime(f.time) : fmtWhen(f.time)}</span></div>
          </div>
        </div>
      {/each}
      {#if rows.length > cardsShown}<button class="more" data-testid="funding-more" onclick={() => (cardsShown += CARD_STEP)}>Show more</button>{/if}
    </div>
  {:else}
    <table>
      <thead><tr><SortHead {sorter} /></tr></thead>
      <tbody>
        {#each rows as f (keyOf(f))}
          <tr data-testid="funding-row">
            <td class="num dim">{fmtTime(f.time)}</td>
            <td><Coin coin={f.coin} /></td>
            <td class="num" class:buy={f.szi > 0} class:sell={f.szi < 0}>{fmtSz(f.szi, dec(f.coin))}</td>
            <td class="num" class:buy={f.rate > 0} class:sell={f.rate < 0}>{fmtNum(f.rate * 100, 4)}%</td>
            <td class="num" class:buy={f.usdc >= 0} class:sell={f.usdc < 0}>{fundingAmount(f.usdc)}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
{/if}

<style>
  p { padding: 8px 12px; margin: 0; font-size: max(8px, calc(var(--fs) * 0.917)); }
  .bar, .ranges { display: flex; align-items: center; gap: 4px; }
  .bar { flex-wrap: wrap; justify-content: space-between; gap: 2px 8px; padding: 2px 8px; font-size: max(8px, calc(var(--fs) * 0.917)); }
  .ranges button { min-width: 28px; min-height: 28px; padding: 0 2px; background: none; color: var(--dim); }
  .ranges button[aria-pressed='true'] { color: var(--accent); font-weight: 600; }
  .total { margin-left: auto; white-space: nowrap; }
  .cards.funding > div.card { gap: 2px; padding-block: 2px; cursor: pointer; -webkit-tap-highlight-color: transparent; }
  .head { align-items: center; min-height: 24px; }
  .net { display: inline-flex; flex: none; align-items: center; gap: 4px; white-space: nowrap; }
  .chevron { min-width: 24px; min-height: 24px; padding: 0; background: none; color: var(--dim); }
  .more { align-self: center; padding: 4px 10px; background: none; color: var(--dim); }
  .cols { padding-bottom: 2px; }
  .cols .field:last-child { align-items: flex-end; text-align: right; }
</style>
