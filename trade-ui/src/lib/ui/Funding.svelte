<script module lang="ts">
  import { FUNDING_DAY_MS, funding, fundingPx, loadFundings, type Funding } from '$lib/account/funding.svelte';
  import { cards, Folds, inFilter, Sorter, szDecimals as dec } from './tables.svelte';
  const folds = new Folds<string>();
  const valueOf = (f: Funding) => {
    const at = fundingPx(f);
    return at && at.px * Math.abs(f.szi);
  };
  const sorter = new Sorter<Funding>([
    { key: 'time', label: 'Time', value: f => f.time },
    { key: 'coin', label: 'Coin', value: f => f.coin, fixed: true },
    { key: 'size', label: 'Size', value: f => f.szi, fixed: true },
    { key: 'value', label: 'Value', value: valueOf, title: 'At the oracle price then' },
    { key: 'rate', label: 'Rate', value: f => f.rate, title: 'Positive: longs pay shorts' },
    { key: 'payment', label: 'Payment', value: f => f.usdc }
  ], 'time', (a, b) => b.time - a.time);
</script>

<script lang="ts">
  import { fmtCompact, fmtNum, fmtPx, fmtSz, fmtTime, fmtUsd, fmtUsdShort, fundingAmount, fundingNote } from '$lib/util/format';
  import { viewAddress } from '$lib/session/session.svelte';
  import CardSort from './CardSort.svelte';
  import SortHead from './SortHead.svelte';
  import Coin from './Coin.svelte';

  let days = $state(0);
  let now = $state(Date.now());
  $effect(() => {
    if (!days) return;
    now = Date.now();
    const timer = setInterval(() => now = Date.now(), 60_000);
    return () => clearInterval(timer);
  });
  const start = $derived(days ? now - days * FUNDING_DAY_MS : 0);
  // All reads 30 days.
  $effect(() => {
    const [user, since] = [viewAddress(), start || Date.now() - 30 * FUNDING_DAY_MS];
    if (user) void loadFundings(user, since);
  });
  const partial = $derived(funding.from > 0 && funding.from >= start);
  // The hour the loaded payments begin in can miss some coins.
  const hourOf = (time: number) => Math.floor(time / 3_600_000);
  const loaded = $derived(partial ? funding.list.filter((f) => hourOf(f.time) > hourOf(funding.from)) : funding.list);
  const shown = $derived(loaded.filter(f => f.time >= start && inFilter('funding', f.coin, f.szi > 0)));
  const rows = $derived(sorter.sort(shown));
  const total = $derived(shown.reduce((s, f) => s + f.usdc, 0));
  const keyOf = (f: Funding) => `${f.time}:${f.coin}`;
  folds.offer(() => rows.map(keyOf));

  const step = $derived(cards.current ? 50 : 200);
  let steps = $state(1);
</script>

{#snippet more()}
  {#if rows.length > steps * step}<button class="more" data-testid="funding-more" onclick={() => steps++}>Show more</button>{/if}
{/snippet}

<div class="bar">
  <div class="ranges" role="group" aria-label="Funding period">
    {#each [1, 7, 30, 0] as d}
      <button aria-pressed={days === d} onclick={() => days = d}>{d === 1 ? '24h' : d ? d + 'd' : 'All'}</button>
    {/each}
  </div>
  <span class="num total" class:buy={total >= 0} class:sell={total < 0} data-help={partial ? '' : undefined} title={partial ? 'Older payments are not loaded' : undefined}>{partial && loaded.length ? `Since ${fmtTime(loaded.at(-1)!.time)}` : 'Total shown'}: {fmtUsd(total)}</span>
</div>

{#snippet value(f: Funding)}{@const usd = valueOf(f) ?? NaN}{fundingPx(f)?.rough ? '≈ ' : ''}{usd >= 1000 ? `$${fmtNum(usd, 0)}` : fmtUsd(usd)}{/snippet}
{#if !rows.length}
  <p class="dim" data-testid="account-empty">{funding.list.length ? 'No funding payments match the filter.' : funding.ready ? 'No funding payments yet.' : 'Loading funding…'}</p>
{:else}
  {#if cards.current}
    <CardSort {sorter} name="funding" keys={['value', 'rate', 'payment', 'time']} />
    <div class="cards trading-rows funding">
      {#each rows.slice(0, steps * step) as f (keyOf(f))}
        {@const k = keyOf(f)}
        {@const open = folds.isOpen(k)}
        {@const size = Math.abs(f.szi) >= 1000 ? fmtCompact(f.szi) : fmtSz(f.szi, dec(f.coin))}
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div class="card" class:open data-testid="funding-row" onclick={(e) => !(e.target as Element).closest('button, abbr') && folds.toggle(k)}>
          <div class="head">
            <Coin coin={f.coin} />
            <span class="net"><span class="num" class:buy={f.usdc >= 0} class:sell={f.usdc < 0} title={fundingAmount(f.usdc)} data-testid="funding-payment">{open || Math.abs(f.usdc) < 1e5 ? fundingAmount(f.usdc) : fmtUsdShort(f.usdc)}</span><button class="chevron" data-testid="funding-expand" aria-expanded={open} aria-label="{open ? 'Hide' : 'Show'} funding details" onclick={(e) => (e.stopPropagation(), folds.toggle(k), e.currentTarget.blur())}>{open ? '▴' : '▾'}</button></span>
          </div>
          <div class="cols" data-testid="funding-summary">
            {#if sorter.key === 'value'}
              <div class="field"><span class="label on">Value</span><span class="value num" class:buy={f.szi > 0} class:sell={f.szi < 0}>{@render value(f)}</span></div>
            {:else}
              <div class="field"><span class="label">Size</span><span class="value num" class:buy={f.szi > 0} class:sell={f.szi < 0} title={fmtSz(f.szi, dec(f.coin))}>{open ? fmtSz(f.szi, dec(f.coin)) : size}</span></div>
            {/if}
            <div class="field">{#if open && fundingPx(f)}<abbr class="label" class:on={sorter.key === 'rate'} title={fundingNote(f.rate)}>Rate</abbr>{:else}<span class="label" class:on={sorter.key === 'rate'}>Rate</span>{/if}<span class="value num" class:buy={f.rate > 0} class:sell={f.rate < 0}>{fmtNum(f.rate * 100, 4)}%</span></div>
            <div class="field"><span class="label" class:on={sorter.key === 'time'}>Time</span><span class="num dim">{fmtTime(f.time)}</span></div>
            {#if open}
              {@const at = fundingPx(f)}
              {#if sorter.key === 'value'}<div class="field"><span class="label">Size</span><span class="value num" class:buy={f.szi > 0} class:sell={f.szi < 0} title={fmtSz(f.szi, dec(f.coin))}>{fmtSz(f.szi, dec(f.coin))}</span></div>{:else}<div class="field"><span class="label" class:on={sorter.key === 'value'}>Value</span><span class="value num" data-testid="funding-value">{@render value(f)}</span></div>{/if}
              <div class="field"><abbr class="label" title="Oracle price then">Price</abbr><span class="value num" data-testid="funding-price">{at?.rough ? '≈ ' : ''}{at ? fmtPx(at.px, dec(f.coin)) : '—'}</span></div>
            {/if}
          </div>
        </div>
      {/each}
      {@render more()}
    </div>
  {:else}
    <table>
      <thead><tr><SortHead {sorter} /></tr></thead>
      <tbody>
        {#each rows.slice(0, steps * step) as f (keyOf(f))}
          <tr data-testid="funding-row">
            <td class="num dim">{fmtTime(f.time)}</td>
            <td><Coin coin={f.coin} /></td>
            <td class="num" class:buy={f.szi > 0} class:sell={f.szi < 0}>{fmtSz(f.szi, dec(f.coin))}</td>
            <td class="num">{@render value(f)}</td>
            <td class="num" class:buy={f.rate > 0} class:sell={f.rate < 0} title={fundingPx(f) ? fundingNote(f.rate) : undefined}>{fmtNum(f.rate * 100, 4)}%</td>
            <td class="num" class:buy={f.usdc >= 0} class:sell={f.usdc < 0}>{fundingAmount(f.usdc)}</td>
          </tr>
        {/each}
      </tbody>
    </table>
    {@render more()}
  {/if}
{/if}

<style>
  p { padding: 8px 12px; margin: 0; font-size: max(8px, calc(var(--fs) * 0.917)); }
  .bar, .ranges { display: flex; align-items: center; gap: 4px; }
  .bar { flex-wrap: wrap; justify-content: space-between; gap: 2px 8px; padding: 2px 8px; font-size: max(8px, calc(var(--fs) * 0.917)); }
  .ranges button { min-width: 28px; min-height: 28px; padding: 0 2px; background: none; color: var(--dim); }
  .ranges button[aria-pressed='true'] { color: var(--accent); font-weight: 600; }
  .total { margin-left: auto; white-space: nowrap; }
  .cards.funding > div.card { gap: 2px; padding-block: 2px; cursor: pointer; }
  .head { align-items: center; min-height: 24px; }
  .net { display: inline-flex; flex: none; align-items: center; gap: 4px; white-space: nowrap; }
  .chevron { min-width: 24px; min-height: 24px; padding: 0; background: none; color: var(--dim); }
  .more { align-self: center; padding: 4px 10px; background: none; color: var(--dim); }
  .cards.funding .cols { row-gap: 4px; padding-bottom: 2px; }
  .cols .field:nth-child(3) { align-items: flex-end; text-align: right; white-space: nowrap; }
</style>
