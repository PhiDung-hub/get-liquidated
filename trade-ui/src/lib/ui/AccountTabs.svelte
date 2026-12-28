<script lang="ts">
  import { tick } from 'svelte';
  import { settings, persist } from '$lib/settings/settings.svelte';
  import { inventory } from '$lib/account/inventory.svelte';
  import { fills } from '$lib/account/fills.svelte';
  import { funding } from '$lib/account/funding.svelte';
  import { isSpot, nameOf, noPosition, spotName } from '$lib/market/meta.svelte';
  import { market } from '$lib/market/market.svelte';
  import { openOrders } from '$lib/account/orders.svelte';
  import { session, viewAddress } from '$lib/session/session.svelte';
  import { chases } from '$lib/orders/chase.svelte';
  import { waitingRows } from '$lib/orders/waiting.svelte';
  import { liveOrders } from '$lib/orders/sweep.svelte';
  import Positions from './Positions.svelte';
  import OpenOrders from './OpenOrders.svelte';
  import Fills from './Fills.svelte';
  import Funding from './Funding.svelte';
  import Balances from './Balances.svelte';
  import Menu from './order/Menu.svelte';
  import { ui, type BottomTab } from './state.svelte';
  import { toast } from './toast.svelte';
  import { pressedRow, swipeSteps } from './touch';
  import { accountViews, cardFold, cards, inFilter, sweepOf, type AccountSide } from './tables.svelte';

  // A spot pair has no position: its first tab is the spot balances, and a perp brings Positions back.
  const spot = $derived(isSpot(market.coin));
  const shown = $derived<BottomTab>(spot && ui.bottomTab === 'positions' ? 'balances' : !spot && ui.bottomTab === 'balances' ? 'positions' : ui.bottomTab);
  const view = $derived(accountViews[shown]);
  const held = $derived(inventory.positions.filter((p) => p.szi !== 0));
  /** Of the rows each list's own filter leaves. */
  const counts = $derived<Record<BottomTab, number | null>>({
    positions: held.filter((p) => inFilter('positions', p.coin, p.szi > 0)).length,
    balances: inventory.balances.filter((b) => b.total !== 0).length,
    orders: openOrders.list.filter((o) => inFilter('orders', o.coin, o.side === 'B')).length + waitingRows().filter((o) => inFilter('orders', o.coin, o.drafts[0].isBuy)).length,
    fills: null,
    funding: null
  });
  const TABS = $derived<[BottomTab, string][]>([spot ? ['balances', 'Balances'] : ['positions', 'Positions'], ['orders', cards.current ? 'Orders' : 'Open Orders'], ['fills', 'Fills'], ['funding', 'Funding']]);
  const canTrade = $derived(!!session.agent && session.holdsSigner);
  const chasing = $derived(chases.list.filter((c) => c.state !== 'stopped'));
  const closeAll = $derived(cards.current && canTrade && shown === 'positions' && (!!held.length || liveOrders().some((o) => !noPosition(o.coin)) || chasing.some((c) => !spotName(c.coin))));
  const cancelAll = $derived(cards.current && canTrade && shown === 'orders' && (!!liveOrders().length || !!chasing.length));
  const SIDES: [AccountSide, string][] = [['all', 'All'], ['long', 'Long'], ['short', 'Short']];
  const coins = $derived([...new Set(
    shown === 'positions' ? held.map((p) => p.coin)
    : shown === 'orders' ? [...openOrders.list.map((o) => o.coin), ...chases.list.map((c) => c.coin), ...waitingRows().map((o) => o.coin)]
    : shown === 'fills' ? fills.list.map((f) => f.coin)
    : shown === 'funding' ? funding.list.map((f) => f.coin) : []
  )].sort((a, b) => nameOf(a).localeCompare(nameOf(b))));
  $effect(() => {
    if (shown === 'balances' || !view.coin || view.coin === 'active') return;
    if (!coins.includes(view.coin)) view.coin = '';
  });
  const missed = () => toast.info(`${shown[0].toUpperCase()}${shown.slice(1)} just moved: check the row, then press again`);
  /** A finger lifts on whatever row is under it by then, which an update may have moved there. */
  function aimed(body: HTMLElement) {
    const click = (e: MouseEvent) => {
      const target = e.target as Element, row = target.closest<HTMLElement>('.card, tr');
      if (!row || pressedRow(e, row)) return;
      e.stopPropagation();
      if (target.closest('button')) missed();
    };
    body.addEventListener('click', click, true);
    return () => body.removeEventListener('click', click, true);
  }
  const swipe = swipeSteps((by) => {
    const next = TABS[TABS.findIndex(([id]) => id === shown) + by];
    if (!next) return false;
    ui.bottomTab = next[0];
    const lists = document.querySelector('[data-testid="phone-positions"]'), page = lists?.closest('[data-testid="phone"]');
    if (lists && page && lists.getBoundingClientRect().top < page.getBoundingClientRect().top) lists.scrollIntoView({ block: 'start', behavior: 'instant' });
    return true;
  }, (e) => !!(e.target as Element).closest('.card button:not(.chevron), [data-testid=panel-submit], [data-testid=line-cancel], [data-testid=line-close]') && (missed(), true));
  const coinOptions = $derived([
    { value: '', label: 'All coins', testid: 'account-coin-all' },
    { value: 'active', label: 'Active', testid: 'account-filter-active' },
    ...coins.map((coin) => ({ value: coin, label: nameOf(coin), testid: `account-coin-${coin}` }))
  ]);
</script>

<div class="tabs">
  <div class="bar">
    <nav class="ui-tabs">
      {#each TABS as [id, label]}
        <button class="ui-tab" class:on={shown === id} aria-pressed={shown === id} data-testid="account-tab-{id}" onclick={(e) => { ui.bottomTab = id; settings.display.minimized.positions = false; persist(); if (e.detail) e.currentTarget.blur(); }}>
          {label}{counts[id] || (counts[id] === 0 && (accountViews[id].coin || accountViews[id].side !== 'all')) ? ` (${counts[id]})` : ''}
        </button>
      {/each}
    </nav>
    {#if viewAddress() && shown !== 'balances' && !settings.display.minimized.positions}
      <div class="tools">
        <div class="filter" role="group" aria-label="Filter">
          <span class="coin-filter" class:on={!!view.coin}><Menu value={view.coin} options={coinOptions} onpick={(coin) => view.coin = coin} testid="account-coin-filter" ariaLabel="Filter by coin" dropdown /></span>
          {#each SIDES as [id, label] (id)}
            <button class="ui-tab" class:on={view.side === id} aria-label={id === 'all' ? 'All sides' : label} aria-pressed={view.side === id} data-testid="account-filter-{id}" onclick={(e) => ((view.side = id), e.detail && e.currentTarget.blur())}>{label}</button>
          {/each}
        </div>
        <span class="acts">
          {#if cardFold.run}<button class="fold" data-testid="cards-toggle-all" aria-expanded={cardFold.open} onclick={(e) => (cardFold.run?.(), e.currentTarget.blur())}>{cardFold.open ? 'Collapse All' : 'Expand All'}</button>{/if}
          {#if closeAll}<button class="sweep" data-testid="flatten-open" onclick={(e) => sweepOf(e, 'flatten')}>Close All</button>{/if}
          {#if cancelAll}<button class="sweep" data-testid="cancel-all-open" onclick={(e) => sweepOf(e, 'cancel', true)}>Cancel All</button>{/if}
        </span>
      </div>
    {/if}
    <button class="minimize" data-testid="minimize-positions" aria-label={settings.display.minimized.positions ? 'Expand positions panel' : 'Minimize positions panel'} aria-expanded={!settings.display.minimized.positions} onclick={async (e) => { const bar = e.currentTarget; settings.display.minimized.positions = !settings.display.minimized.positions; persist(); await tick(); if (!settings.display.minimized.positions) bar.scrollIntoView({ block: 'nearest', behavior: 'instant' }); }}>{settings.display.minimized.positions ? '+' : '−'}</button>
  </div>
  <div class="body" hidden={settings.display.minimized.positions} {@attach swipe} {@attach aimed}>
    {#if !viewAddress()}
      <p class="dim empty" data-testid="account-empty">Connect a wallet, or open with ?user=0x… to view an account read-only.</p>
    {:else}
      {#if shown === 'positions'}<Positions />
      {:else if shown === 'balances'}<Balances />
      {:else if shown === 'orders'}<OpenOrders />
      {:else if shown === 'fills'}<Fills />
      {:else}<Funding />{/if}
    {/if}
  </div>
</div>

<style>
  .tabs { display: flex; flex-direction: column; height: 100%; }
  .bar { display: flex; flex: none; align-items: center; border-bottom: 1px solid var(--line); }
  nav { display: flex; flex: 1; min-width: 0; overflow-x: auto; scrollbar-width: none; }
  nav button { flex: none; padding: 8px 12px; }
  .body[hidden] { display: none; }
  .minimize { background: none; color: var(--dim); padding: 7px 12px; }
  .body { flex: 1; min-height: 0; overflow: auto; }
  .body:has(> :global(.fills-table)) { scrollbar-gutter: stable; }
  .empty { padding: 12px; margin: 0; }
  :global(.account table) { width: 100%; font-size: max(8px, calc(var(--fs) * 0.917)); }
  :global(.account th) { padding: 5px 8px; white-space: nowrap; position: sticky; top: 0; background: var(--panel); }
  :global(.account tbody tr:hover) { background: var(--surface); }
  :global(.account td button) { background: none; color: var(--accent); padding: 0 4px; }
  :global(.account td button:hover) { text-decoration: underline; }
  .filter { display: flex; flex: 0 1 auto; gap: 4px; min-width: 0; padding: 0 8px; overflow-x: auto; scrollbar-width: none; font-size: max(8px, calc(var(--fs) * 0.917)); }
  .filter button { flex: none; padding: 2px 10px; }
  .coin-filter { display: inline-flex; flex: none; align-items: center; padding: 2px 10px; color: var(--dim); border-right: 1px solid var(--line); }
  .coin-filter.on { color: var(--accent); font-weight: 600; }
  .acts { display: flex; align-items: center; gap: 8px; margin-left: auto; }
  .acts:empty { display: none; }
  .tools { display: contents; }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .bar { flex-wrap: wrap; }
    .body { touch-action: pan-y; }
    nav { flex-wrap: wrap; overflow: visible; }
    nav button { flex: 1 1 auto; padding: 8px 3px; }
    .filter .ui-tab.on { background: none; color: var(--accent); font-weight: 600; }
    .minimize { padding: 7px 8px; }
    .tools { order: 1; flex-basis: 100%; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px; padding: 4px 8px; border-top: 1px solid var(--line); }
    .filter { flex-wrap: wrap; gap: 2px; padding: 0; overflow: visible; }
    .acts { gap: 16px; }
    .filter button { min-height: 32px; padding-inline: 4px; }
    .coin-filter { padding-inline: 0 2px; }
    .coin-filter :global(button) { min-height: 32px; }
  }
  .tools .sweep { min-height: 32px; }
  .tools .fold { min-width: 5.5em; min-height: 32px; padding: 0; background: none; color: var(--dim); white-space: nowrap; text-align: end; }
  :is(.tools, .body) :global(.sweep) { background: none; color: var(--sell-text); padding: 0 4px; white-space: nowrap; font-weight: 600; }
  :is(.tools, .body) :global(.sweep:hover) { text-decoration: underline; }
  .body :global(.pin-last :is(th, td):last-child) { position: sticky; right: 0; background: var(--panel); }
  .body :global(.pin-last th) { z-index: 1; }
  .body :global(.pin-last tbody tr:hover > td:last-child) { background: var(--surface); }
  /* What scrolls under the pinned buttons fades out, so a cut figure never reads as a whole one. */
  .body :global(.pin-last :is(th, td):last-child::before) { content: ''; position: absolute; inset: 0 100% 0 auto; width: 20px; background: linear-gradient(to right, transparent, var(--panel)); pointer-events: none; }
  .body :global(.pin-last tbody tr:hover > td:last-child::before) { background: linear-gradient(to right, transparent, var(--surface)); }
  /* Only while something is under them: with nothing to scroll the timeline is off, and at its end the fade is gone. */
  @supports (animation-timeline: scroll()) {
    .body :global(.pin-last :is(th, td):last-child::before) { opacity: 0; animation: cut linear; animation-timeline: scroll(nearest inline); }
  }
  @keyframes cut { from, 95% { opacity: 1; } to { opacity: 0; } }
  :where(.body) :global(.cards) { display: flex; flex-direction: column; gap: 4px; padding: 4px 8px; }
  .body :global(.cards .card) { gap: 4px; padding: 6px 10px; }
  .body :global(.trading-rows) { gap: 8px; padding: 6px 8px; }
  .body :global(.trading-rows > .card) { background: color-mix(in srgb, var(--surface) 55%, var(--panel)); border: 0; border-radius: var(--radius); }
  :where(.body) :global(:where(.cards) .head) { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  :where(.body) :global(:where(.cards) .head b) { font-weight: 600; }
  :where(.body) :global(:where(.cards) .head > .num) { flex: none; white-space: nowrap; }
  :where(.body) :global(:where(.cards) .grid) { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 8.5em), 1fr)); gap: 4px 10px; }
  :where(.body) :global(:where(.cards) .field) { display: flex; flex-direction: column; min-width: 0; }
  :where(.body) :global(:where(.cards) .label) { color: var(--dim); }
  :where(.body) :global(:where(.cards) .value) { overflow-wrap: anywhere; }
  :where(.body) :global(:where(.cards) .value.num) { overflow-wrap: normal; }
  :where(.body) :global(:where(.cards) .value:not(.buy, .sell)) { color: var(--bright); }
  .body :global(.trading-rows > .card) { container-type: inline-size; }
  .body :global(.cols) { display: grid; grid-template-columns: repeat(3, minmax(min-content, 1fr)); gap: 0 8px; font-size: min(var(--fs), 4.6cqi); line-height: 1.2; }
  .body :global(.cols .label) { font-size: max(10px, 0.8em); white-space: nowrap; }
  .body :global(.trading-rows .label.on) { color: var(--accent); font-weight: 600; }
  .body :global(.cols .value) { font-weight: 500; }
  :global(.account p) { margin: 0; }
  :global(.account abbr) { cursor: default; text-decoration: underline dashed var(--faint); text-underline-offset: 3px; }
</style>
