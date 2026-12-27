<script module lang="ts">
  import { isTrailing, openOrders, type OpenOrder } from '$lib/account/orders.svelte';
  import { orderMargin, type OrderMargin } from '$lib/account/orderMargin.svelte';
  import { chases, stopChase, type Chase } from '$lib/orders/chase.svelte';
  import { closeAt, removeWaiting, waitingRows, type Waiting } from '$lib/orders/waiting.svelte';
  import { ivLabel } from '$lib/market/candles';
  import { session, viewAddress } from '$lib/session/session.svelte';
  import { isSpot, nameOf, noPosition } from '$lib/market/meta.svelte';
  import { fmtIn, fmtNum, fmtPx, fmtSz, fmtTime, fmtUsd, fmtWhen } from '$lib/util/format';
  import { market } from '$lib/market/market.svelte';
  import { cancelLine, cancelling, keptOrders, orderKey, SETTLE } from './chart/positionLines.svelte';
  import { toast } from './toast.svelte';
  import { pressedBeside, strayTap } from './touch';
  import Coin from './Coin.svelte';
  import CardSort from './CardSort.svelte';
  import SortHead from './SortHead.svelte';
  import { accountViews, cards, Folds, inFilter, openMarket, Paged, Sorter, sweepOf, szDecimals as dec } from './tables.svelte';
  import { editable, editOrder } from './order/EditOrderModal.svelte';

  const folds = new Folds<string | number>();
  const typeOf = (o: OpenOrder) => (isTrailing(o) ? 'Trailing Stop' : `${o.orderType}${o.tif ? ` ${o.tif}` : ''}`);
  // A position TP/SL closes the whole position: HL sends it with size 0.
  const whole = (o: OpenOrder) => o.isTrigger && !o.sz;
  // A market trigger's limitPx is only Hyperliquid's slippage bound; it fills near the trigger.
  const atMarket = (o: OpenOrder) => isTrailing(o) || (o.isTrigger && o.orderType.includes('Market'));
  const valueOf = (o: OpenOrder) => (isTrailing(o) ? null : (atMarket(o) ? o.triggerPx : o.limitPx) * o.sz);
  /** Phones start by value, high to low, as on Hyperliquid. */
  export const orderSorter = new Sorter<OpenOrder>([
    { key: 'time', label: 'Time (UTC)', value: (o) => o.timestamp },
    { key: 'coin', label: 'Coin', value: (o) => nameOf(o.coin), fixed: true },
    { key: 'type', label: 'Type', value: typeOf },
    { key: 'side', label: 'Side', value: (o) => o.side === 'B' ? 'Buy' : 'Sell' },
    { key: 'price', label: 'Price', value: (o) => atMarket(o) ? null : o.limitPx, fixed: true },
    { key: 'size', label: 'Size', value: (o) => whole(o) ? 0 : o.origSz, fixed: true },
    { key: 'value', label: 'Value', value: valueOf },
    { key: 'margin', label: 'Margin', value: (o) => orderMargin(o).value, title: 'Estimated initial margin, not an exact per-order collateral allocation.' },
    { key: 'trigger', label: 'Trigger', value: (o) => o.isTrigger && !isTrailing(o) ? o.triggerPx : null, fixed: true },
    { key: 'reduce', label: 'Reduce', value: (o) => Number(o.reduceOnly) }
  ], cards.current ? 'value' : 'time', (a, b) => b.timestamp - a.timestamp || a.oid - b.oid);
</script>

<script lang="ts">
  /** A stop's cancel can fail, or come too late, and leave the order. */
  const chaseState = (c: Chase) =>
    c.state === 'stopped' && c.reason === 'cancelled' && !c.cleared && openOrders.list.some((o) => o.cloid === c.cloid) ? 'stopped: order still open' : `${c.state}${c.reason ? `: ${c.reason}` : ''}`;
  const px = (coin: string, p: number) => fmtPx(p, dec(coin), isSpot(coin));
  const canTrade = $derived(!!session.agent && session.holdsSigner);
  const priceOf = (o: OpenOrder) => (atMarket(o) ? 'Market' : px(o.coin, o.limitPx));
  const valueText = (o: OpenOrder, whole = false) => { const v = valueOf(o); return v === null ? 'Market' : whole ? `$${fmtNum(v, 0)}` : fmtUsd(v); };
  const dirOf = (o: OpenOrder) => noPosition(o.coin) ? (o.side === 'B' ? 'Buy' : 'Sell') : o.reduceOnly ? (o.side === 'A' ? 'Close Long' : 'Close Short') : o.side === 'B' ? 'Long' : 'Short';
  const cardType = (o: OpenOrder) => (isTrailing(o) ? 'Trailing Stop' : `${o.orderType}${o.tif && !o.isTrigger && o.tif !== 'Gtc' ? ` ${o.tif}` : ''}`);
  const sizeText = (o: OpenOrder) => (whole(o) ? 'Whole position' : `${o.sz !== o.origSz ? `${fmtSz(o.origSz - o.sz, dec(o.coin))} / ` : ''}${fmtSz(o.origSz, dec(o.coin))}`);
  const sizeHint = (o: OpenOrder) => (whole(o) || o.sz === o.origSz ? sizeText(o) : `Filled / total. ${fmtSz(o.sz, dec(o.coin))} left.`);
  function exitOf(o: OpenOrder, name: string, at: number | undefined, sz: number | undefined) {
    const part = sz && sz < o.origSz * (1 - 1e-9) ? ` (${fmtSz(sz, dec(o.coin))})` : '';
    return at && `${name} ${px(o.coin, at)}${part}`;
  }
  const exitsOf = (o: OpenOrder) => [exitOf(o, 'TP', o.tp, o.tpSz), exitOf(o, 'SL', o.sl, o.slSz)].filter(Boolean).join(' / ');
  const waiting = (o: OpenOrder) => (!o.isTrigger && o.sz < o.origSz && exitsOf(o) ? 'Hyperliquid places these once the order has filled whole. Until then they do not cover the filled part.' : undefined);
  const triggerOf = (o: OpenOrder) => (isTrailing(o) ? o.triggerCondition || '—' : o.isTrigger ? px(o.coin, o.triggerPx) : exitsOf(o) || '—');
  const marginText = (margin: OrderMargin) => margin.value !== null ? fmtIn(margin.value, margin.quote) : margin.kind === 'spot' ? 'N/A' : margin.kind === 'conditional' ? 'Not reserved' : '—';
  const matches = (o: { coin: string; isBuy?: boolean; side?: string }) => inFilter('orders', o.coin, o.isBuy ?? (o.side === undefined ? undefined : o.side === 'B'));
  const live = $derived(new Set(openOrders.list.map(orderKey)));
  const rows = $derived([...openOrders.list, ...keptOrders().filter((o) => !live.has(orderKey(o)))].filter(matches));
  // Phone cards list the chart coin's orders first, as Hyperliquid's do.
  const list = $derived.by(() => {
    orderSorter.own = cards.current ? 'value' : 'time';
    if (!cards.current) return orderSorter.sort(rows);
    const sorted = orderSorter.sort(rows);
    return [...sorted.filter((o) => o.coin === market.coin), ...sorted.filter((o) => o.coin !== market.coin)];
  });
  folds.offer(() => list.map(orderKey));
  // From the top again for each filter.
  const paged = $derived((accountViews.orders.coin, accountViews.orders.side, new Paged()));
  const drawn = $derived(list.slice(0, paged.n));
  // Of the finished ones only the last to finish: the rest would push the orders out of view.
  const chaseList = $derived.by(() => {
    const newest = chases.list.filter(matches).reverse();
    const done = newest.filter((c) => c.ended).sort((a, b) => b.ended! - a.ended!)[0];
    return newest.filter((c) => c.state !== 'stopped' || c === done);
  });
  const waits = $derived(waitingRows().filter((o) => matches({ coin: o.coin, isBuy: o.drafts[0].isBuy })));
  const waitSide = ({ drafts: [{ isBuy, reduceOnly, type }] }: Waiting) => [isBuy ? 'Buy' : 'Sell', reduceOnly && 'reduce', 'tif' in type && type.tif !== 'Gtc' && type.tif.toUpperCase()].filter(Boolean).join(' · ');
  const whenOf = (o: Waiting) => `${o.above ? '>' : '<'} ${px(o.coin, o.level)}`;
  const waitExits = (o: Waiting) => o.drafts.slice(1).map((d) => ('trigger' in d.type ? `${d.type.trigger.tpsl.toUpperCase()} ${px(o.coin, d.type.trigger.triggerPx)}` : '')).join(' / ');
  const tops = () => new Map([...document.querySelectorAll<HTMLElement>('[data-row]')].map((el) => [el.dataset.row, el.getBoundingClientRect().top]));
  const movedAt = new Map<string | undefined, number>();
  let before = new Map<string | undefined, number>();
  $effect.pre(() => {
    void [drawn, chaseList, waits, folds.size];
    before = tops();
  });
  $effect(() => {
    void [drawn, chaseList, waits, folds.size];
    for (const [row, top] of tops()) if (before.size && Math.abs(top - (before.get(row) ?? Infinity)) > 4) movedAt.set(row, performance.now());
  });
  // A row that has just moved under the pointer ignores a press: it was aimed at the row that was there. A key stays on its own row.
  const act = (f: () => unknown) => async (e: MouseEvent) => {
    const button = e.currentTarget as HTMLElement;
    button.blur();
    if (strayTap(e, '[data-row] button') || (cards.current && button.classList.contains('cancel') && pressedBeside(e))) return;
    const moved = movedAt.get(button.closest<HTMLElement>('[data-row]')?.dataset.row) ?? -SETTLE;
    if (e.detail && e.timeStamp - moved < SETTLE) return toast.info('Orders just moved: check the row, then press again');
    try { await f(); }
    catch (err) { toast.error((err as Error)?.message || 'failed'); }
  };
</script>

{#snippet ticker(coin: string)}<button class="ticker" title="Open this market" data-testid="order-coin" onclick={(e) => (e.currentTarget.blur(), openMarket(coin))}><Coin {coin} /></button>{/snippet}

{#if chaseList.length && cards.current}
  <div class="cards trading-rows">
    {#each chaseList as c (c.id)}
      <div class="card" data-testid="chase-row" data-row={c.id}>
        <div class="head"><span>{@render ticker(c.coin)} <b class:buy={c.isBuy} class:sell={!c.isBuy}>{c.isBuy ? 'Buy' : 'Sell'}</b> <span class="dim">Chase</span></span></div>
        <div class="grid">
          <div class="field"><span class="label">Price</span><span class="value num">{px(c.coin, c.px)}</span></div>
          <div class="field"><span class="label">Cap</span><span class="value num">{px(c.coin, c.cap)}</span></div>
          <div class="field"><span class="label">Filled</span><span class="value num">{fmtSz(c.filled, dec(c.coin))} / {fmtSz(c.sz, dec(c.coin))}</span></div>
        </div>
        <div class:warn={c.state === 'chasing'}>{chaseState(c)}</div>
        {#if canTrade && c.state !== 'stopped' && !c.abort}<div class="actions"><button class="cancel" title="Stops the chase and cancels its order" onclick={act(() => stopChase(c.id, 'cancelled', true))}>Stop</button></div>{/if}
      </div>
    {/each}
  </div>
{:else if chaseList.length}
  <table>
    <thead><tr><th>Chase</th><th>Side</th><th>Price</th><th>Cap</th><th>Filled</th><th>State</th><th></th></tr></thead>
    <tbody>
      {#each chaseList as c (c.id)}
        <tr data-testid="chase-row" data-row={c.id}>
          <td>{@render ticker(c.coin)}</td>
          <td class:buy={c.isBuy} class:sell={!c.isBuy}>{c.isBuy ? 'Buy' : 'Sell'}</td>
          <td class="num">{px(c.coin, c.px)}</td>
          <td class="num">{px(c.coin, c.cap)}</td>
          <td class="num">{fmtSz(c.filled, dec(c.coin))} / {fmtSz(c.sz, dec(c.coin))}</td>
          <td class:warn={c.state === 'chasing'}>{chaseState(c)}</td>
          <td>{#if canTrade && c.state !== 'stopped' && !c.abort}<button title="Stops the chase and cancels its order" onclick={act(() => stopChase(c.id, 'cancelled', true))}>Stop</button>{/if}</td>
        </tr>
      {/each}
    </tbody>
  </table>
{/if}

{#snippet waitState(o: Waiting)}{o.state === 'waiting' ? (canTrade || session.agent ? `Next close ${fmtWhen(closeAt(o))} UTC` : 'Off until you enable trading') : o.state === 'sending' ? 'Sending' : `${o.note![0].toUpperCase()}${o.note!.slice(1)}`}{/snippet}
{#snippet waitActions(o: Waiting)}{#if o.state !== 'sending'}<button class="cancel" data-testid="waiting-cancel" onclick={act(() => removeWaiting(o))}>{o.state === 'waiting' ? 'Cancel' : 'Dismiss'}</button>{/if}{/snippet}
{#if waits.length && cards.current}
  <div class="cards trading-rows">
    {#each waits as o (o.id)}
      {@const [entry] = o.drafts}
      <div class="card" data-testid="waiting-row" data-row={o.id}>
        <div class="head"><span>{@render ticker(o.coin)} <b class:buy={entry.isBuy} class:sell={!entry.isBuy}>{waitSide(o)}</b> <span class="dim">Candle Close</span></span></div>
        <div class="order-fields">
          <div class="field"><span class="label">Size</span><span class="value num" class:buy={entry.isBuy} class:sell={!entry.isBuy}>{fmtSz(entry.sz, dec(o.coin))}</span></div>
          <div class="field"><span class="label">Price</span><span class="value num">{px(o.coin, entry.px)}</span></div>
          <div class="field"><span class="label">{ivLabel(o.interval)} close</span><span class="value num trigger">{whenOf(o)}</span></div>
        </div>
        {#if waitExits(o)}<div class="num">{waitExits(o)}</div>{/if}
        <div class="wait"><span class:warn={!!o.note} class:dim={!o.note} data-testid="waiting-state">{@render waitState(o)}</span><span class="actions">{@render waitActions(o)}</span></div>
      </div>
    {/each}
  </div>
{:else if waits.length}
  <table class="pin-last">
    <thead><tr><th>Candle Close</th><th>Side</th><th>Price</th><th>Size</th><th>When</th><th>TP / SL</th><th>State</th><th>{#if canTrade && !list.length && waits.some((o) => o.state === 'waiting')}{@render cancelAll()}{/if}</th></tr></thead>
    <tbody>
      {#each waits as o (o.id)}
        {@const [entry] = o.drafts}
        <tr data-testid="waiting-row" data-row={o.id}>
          <td>{@render ticker(o.coin)}</td>
          <td class:buy={entry.isBuy} class:sell={!entry.isBuy}>{waitSide(o)}</td>
          <td class="num">{px(o.coin, entry.px)}</td>
          <td class="num">{fmtSz(entry.sz, dec(o.coin))}</td>
          <td class="num">{ivLabel(o.interval)} close {whenOf(o)}</td>
          <td class="num">{waitExits(o) || '—'}</td>
          <td class="note" class:warn={!!o.note} data-testid="waiting-state">{@render waitState(o)}</td>
          <td class="row-actions">{@render waitActions(o)}</td>
        </tr>
      {/each}
    </tbody>
  </table>
{/if}

{#snippet price(o: OpenOrder)}<span class="value num" class:market={atMarket(o)}>{priceOf(o)}</span>{/snippet}
{#snippet cancelAll()}<button class="sweep" data-testid="cancel-all-open" onclick={(e) => sweepOf(e, 'cancel', true)}>Cancel All</button>{/snippet}
{#snippet actions(o: OpenOrder)}{#if editable(o)}<button class="edit" data-testid="order-edit" disabled={!live.has(orderKey(o))} onclick={act(() => editOrder(o))}>Edit</button>{/if}<button class="cancel" disabled={cancelling.has(o.oid) || !live.has(orderKey(o))} onclick={act(() => cancelLine(o))}>Cancel</button>{/snippet}

{#if !list.length && waits.length && openOrders.loaded}
  <!-- The waiting orders above are all there is. -->
{:else if !list.length}
  <p class="dim" data-testid="account-empty">{viewAddress() && !openOrders.loaded ? 'Loading orders…' : openOrders.list.length || waitingRows().length ? 'No open orders match the filter.' : 'No open orders.'}</p>
{:else if cards.current}
  <CardSort sorter={orderSorter} name="orders" keys={['value', 'time']} />
  <div class="cards trading-rows">
    {#each drawn as o (o.oid)}
      {@const open = folds.has(orderKey(o))}
      {@const trigger = o.isTrigger || isTrailing(o)}
      {@const margin = orderMargin(o)}
      {@const time = fmtTime(o.timestamp)}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div class="card" class:open class:gone={!live.has(orderKey(o))} data-testid="order-row" data-oid={o.oid} data-row={orderKey(o)} onclick={(e) => !(e.target as Element).closest('button, [data-help], [data-help-detail], abbr') && folds.toggle(orderKey(o))}>
        <div class="head">
          <span>{@render ticker(o.coin)} <b class:buy={o.side === 'B'} class:sell={o.side === 'A'}>{dirOf(o)}</b> <span class="dim">{cardType(o)}</span></span>
          <span class="time"><span class="num" class:dim={orderSorter.key === 'time'} title="{time} UTC" data-testid="order-value">{orderSorter.key === 'time' ? fmtWhen(o.timestamp) : whole(o) ? '—' : valueText(o, true)}</span><button class="chevron" data-testid="order-expand" aria-expanded={open} aria-label="{open ? 'Hide' : 'Show'} {o.coin} order details" onclick={(e) => (e.stopPropagation(), folds.toggle(orderKey(o)), e.currentTarget.blur())}>{open ? '▴' : '▾'}</button></span>
        </div>
        <div class="cols" class:part={o.sz !== o.origSz && !trigger} data-testid="order-summary">
          <div class="field"><span class="label">Size</span><span class="value num" class:buy={o.side === 'B'} class:sell={o.side === 'A'} title={sizeHint(o)}>{whole(o) ? 'All' : sizeText(o)}</span></div>
          {#if !isTrailing(o)}<div class="field"><span class="label">Price</span>{@render price(o)}</div>{/if}
          {#if trigger}<div class="field" class:wide={isTrailing(o)}><span class="label">Trigger</span><span class="value num trigger">{triggerOf(o)}</span></div>{/if}
        </div>
        {#if open}
          <div class="order-fields">
            <div class="field" title={margin.note}><span class="label" class:on={orderSorter.key === 'margin'}>Margin</span><span class="value num" data-testid="order-margin">{marginText(margin)}</span></div>
            {#if !trigger && exitsOf(o)}<div class="field"><span class="label">TP / SL</span><span class="value num trigger" data-help-detail={waiting(o)}>{triggerOf(o)}</span></div>{/if}
            {#if o.tif && !o.isTrigger}<div class="field"><span class="label">Time in force</span><span class="value">{o.tif}</span></div>{/if}
            <!-- The one the card's corner does not show. -->
            {#if orderSorter.key === 'time'}<div class="field"><span class="label">Value</span><span class="value num">{whole(o) ? '—' : valueText(o)}</span></div>{:else}<div class="field"><span class="label">Time (UTC)</span><span class="value num">{time}</span></div>{/if}
          </div>
        {/if}
        {#if canTrade}<span class="actions">{@render actions(o)}</span>{/if}
      </div>
    {/each}
  </div>
{:else}
  <table class="pin-last">
    <thead><tr>
      <SortHead sorter={orderSorter} />
      <th>{#if canTrade}{@render cancelAll()}{/if}</th>
    </tr></thead>
    <tbody>
      {#each drawn as o (o.oid)}
        {@const margin = orderMargin(o)}
        <tr class:gone={!live.has(orderKey(o))} data-testid="order-row" data-oid={o.oid} data-row={orderKey(o)}>
          <td class="num dim">{fmtTime(o.timestamp)}</td>
          <td>{@render ticker(o.coin)}</td>
          <td>{typeOf(o)}</td>
          <td class:buy={o.side === 'B'} class:sell={o.side === 'A'}>{o.side === 'B' ? 'Buy' : 'Sell'}</td>
          <td class="num">{priceOf(o)}</td>
          <td class="num" title={sizeHint(o)}>{sizeText(o)}</td>
          <td class="num">{whole(o) ? '—' : valueText(o)}</td>
          <td class="num" title={margin.note} data-testid="order-margin">{marginText(margin)}</td>
          <td class="num"><span data-help-detail={waiting(o)}>{triggerOf(o)}</span></td>
          <td>{o.reduceOnly ? 'Yes' : 'No'}</td>
          <td class="row-actions">{#if canTrade}{@render actions(o)}{/if}</td>
        </tr>
      {/each}
    </tbody>
  </table>
{/if}
{#if drawn.length < list.length}{#key [paged, paged.n]}<div class="more" data-testid="orders-more" {@attach paged.more}>{drawn.length} of {list.length}</div>{/key}{/if}

<style>
  p { padding: 12px; }
  .warn { color: var(--warn); }
  .ticker { min-height: 0; padding: 0; background: none; color: inherit; font-weight: 600; }
  .ticker:is(:hover, :focus-visible) { color: var(--accent); }
  .card .ticker { min-width: 0; min-height: 28px; margin-block: -2px; }
  /* Cancel lines up on every row: one in Edit's place would take a press meant for Edit when the rows move. */
  .row-actions, .pin-last th:last-child { text-align: right; }
  .row-actions { white-space: nowrap; }
  .row-actions button + button { margin-left: 4px; }
  .row-actions button { min-height: 24px; padding: 0 3px; }
  .gone { opacity: 0.45; }
  .more { padding: 8px; color: var(--dim); text-align: center; }
  .wait { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .note { white-space: normal; }
  .time { flex: none; display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
  .chevron { min-width: 24px; min-height: 24px; padding: 0; background: none; color: var(--dim); }
  .head { min-height: 24px; }
  .head > span:first-child { min-width: 0; overflow-wrap: anywhere; }
  .cards.trading-rows > div.card { gap: 2px; padding-block: 2px; -webkit-tap-highlight-color: transparent; }
  .card[data-oid] { cursor: pointer; }
  /* The actions close the card: beside the figures, or under the details, where their column keeps its width so no figure moves. */
  .card[data-oid] { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; }
  .card :is(.head, .order-fields) { grid-column: 1 / -1; }
  /* Room for a part-filled size, such as 0.050 / 0.100. */
  .card[data-oid] .cols { min-height: 36px; align-content: center; }
  .card .cols { grid-template-columns: minmax(min-content, 1.25fr) repeat(2, minmax(min-content, 1fr)); }
  .card .cols.part { grid-template-columns: minmax(min-content, max-content) minmax(min-content, 1fr); }
  /* A field that reacts to a press keeps its own tap: the browser otherwise hands a near miss to the closest button, such as Cancel. */
  :is(.cols, .order-fields) > .field:active, .time > .num:active { opacity: 0.6; }
  /* Edit's room is kept when a card has only Cancel, so the columns line up from card to card. */
  .card .actions { min-width: max(5.6em, 104px); }
  .wide { grid-column: span 2; }
  .field .value.trigger { color: var(--warn-text); }
  .field .value.market { color: var(--dim); }
  .order-fields .label { font-size: max(10px, calc(var(--fs) * 0.857)); }
  .order-fields { font-size: min(var(--fs), 4.6cqi); display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.3fr); align-items: start; gap: 4px 8px; }
  .order-fields .field:nth-child(3n+2) { align-items: center; text-align: center; }
  .order-fields .field:nth-child(3n) { align-items: flex-end; text-align: right; }
  .order-fields .field:last-child:nth-child(3n+2) { grid-column: span 2; align-items: flex-end; text-align: right; }
  @container (min-width: 600px) {
    .order-fields { grid-template-columns: none; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); }
    .order-fields .field:not(:first-child, :last-child) { align-items: center; text-align: center; }
    .order-fields .field:last-child:not(:first-child) { grid-column: auto; align-items: flex-end; text-align: right; }
  }
  .card .actions { grid-column: 2; display: flex; justify-content: flex-end; gap: 0 16px; }
  .card .actions button { min-height: 36px; min-width: 44px; padding: 0; text-align: right; background: none; color: var(--accent); font-size: max(8px, calc(var(--fs) * 0.917)); font-weight: 500; white-space: nowrap; }
  .card .actions button:hover { text-decoration: underline; }
  .card .actions .cancel { color: var(--sell-text); }
  .card .actions .cancel:disabled { color: var(--dim); }
</style>
