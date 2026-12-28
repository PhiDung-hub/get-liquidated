<script module lang="ts">
  import { fractionOfEquity, inventory, liqDist, liqDistance, markOf as mark, summary, type Position } from '$lib/account/inventory.svelte';
  import { cards, Folds, inFilter, openMarket, Sorter, sweepOf, szDecimals as dec } from './tables.svelte';
  const folds = new Folds<string>(true);
  const sorter = new Sorter<Position>([
    { key: 'coin', label: 'Coin', value: (p) => p.coin, fixed: true },
    { key: 'size', label: 'Size', value: (p) => p.szi, fixed: true },
    { key: 'value', label: 'Value', value: (p) => p.positionValue },
    { key: 'entry', label: 'Entry', value: (p) => p.entryPx, fixed: true },
    { key: 'mark', label: 'Mark', value: (p) => mark(p), fixed: true },
    { key: 'pnl', label: 'uPnL (ROE)', value: (p) => p.uPnl, title: 'excl. funding & fees' },
    { key: 'liq', label: 'Liq. (dist)', value: (p) => { const d = liqDistance(p); return Number.isFinite(d) ? d : null; } },
    { key: 'margin', label: 'Margin', value: (p) => p.marginUsed },
    { key: 'funding', label: 'Funding', value: (p) => -p.fundingSinceOpen }
  ], '');
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import { dailyFunding, FUNDING_DAY_MS, loadFundings } from '$lib/account/funding.svelte';
  import { isTrailing, openOrders } from '$lib/account/orders.svelte';
  import { session, viewAddress } from '$lib/session/session.svelte';
  import { listed, notListed, maintenance, meta } from '$lib/market/meta.svelte';
  import { market } from '$lib/market/market.svelte';
  import { socket } from '$lib/transport/ws.svelte';
  import { apy, fmtCompact, fmtNum, fmtPct, fmtPx, fmtSz, fmtUsd, fmtUsdShort, fundingAmount } from '$lib/util/format';
  import { toast } from './toast.svelte';
  import CardSort from './CardSort.svelte';
  import Coin from './Coin.svelte';
  import { ui, type Modal } from './state.svelte';
  import SortHead from './SortHead.svelte';

  let { totalsOnly = false }: { totalsOnly?: boolean } = $props();
  const openPositions = $derived(inventory.positions.filter((p) => p.szi !== 0));
  const matching = $derived(openPositions.filter((p) => inFilter('positions', p.coin, p.szi > 0)));
  const rows = $derived(sorter.sort(matching));
  let dayStart = $state<number | null>(null);
  onMount(() => {
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      const now = Date.now();
      dayStart = Math.floor(now / FUNDING_DAY_MS) * FUNDING_DAY_MS;
      timer = setTimeout(update, Math.min(60_000, dayStart + FUNDING_DAY_MS - now));
    };
    update();
    return () => clearTimeout(timer);
  });
  $effect(() => {
    const user = viewAddress();
    if (user && dayStart !== null) void loadFundings(user, dayStart);
  });
  const todayFunding = $derived(dayStart !== null && socket.state === 'open' ? dailyFunding(dayStart) : null);
  const ctxOf = (p: Position) => (p.coin === market.coin ? market.ctx : null) ?? meta.ctxs.get(p.coin);
  function hourlyFunding(p: Position): number | null {
    const ctx = ctxOf(p);
    if (socket.state !== 'open' || !ctx || ctx.oraclePx === null || !(ctx.oraclePx > 0) || ctx.funding === null) return null;
    const amount = -p.szi * ctx.oraclePx * ctx.funding;
    return Number.isFinite(amount) ? amount : null;
  }
  const counted = $derived(totalsOnly ? openPositions : matching);
  const totals = $derived.by(() => {
    if (inventory.broken.length) return null;
    let pnl = 0, margin = 0, since = 0;
    let today: number | null = todayFunding ? 0 : null;
    let hourly: number | null = 0;
    for (const p of counted) {
      pnl += p.uPnl;
      margin += p.marginUsed;
      since -= p.fundingSinceOpen;
      if (today !== null) today += todayFunding?.get(p.coin) ?? 0;
      if (hourly !== null) {
        const amount = hourlyFunding(p);
        hourly = amount === null ? null : hourly + amount;
      }
    }
    return { pnl, margin, since, today, hourly };
  });
  const { equity, uPnl: allPnl } = $derived(summary());
  const grossExposure = $derived(totals ? counted.reduce((sum, p) => sum + Math.abs(p.positionValue), 0) : NaN);
  const accountLeverage = $derived(fractionOfEquity(grossExposure, equity));
  const totalPnl = $derived(totals?.pnl ?? NaN);
  const capitalBeforePnl = $derived(equity - allPnl);
  const accountReturn = $derived(fractionOfEquity(totalPnl, capitalBeforePnl));
  const priceTone = (p: Position) => {
    const move = (mark(p) - p.entryPx) * Math.sign(p.szi);
    return !Number.isFinite(move) || move === 0 ? '' : move > 0 ? 'buy' : 'sell';
  };
  const triggers = (p: Position) => openOrders.list.filter((o) => o.coin === p.coin && o.isTrigger && !isTrailing(o) && o.reduceOnly && o.side === (p.szi > 0 ? 'A' : 'B'));
  /** The position's exits, those of one kind and price as one; `part` is its size where that is less than the position. */
  function exitsOf(p: Position) {
    const held = Math.abs(p.szi), sizes = new Map<string, number>();
    for (const o of triggers(p)) {
      const key = `${o.orderType.startsWith('Take') ? 'TP' : 'SL'} ${fmtPx(o.triggerPx, dec(p.coin))}`;
      sizes.set(key, (sizes.get(key) ?? 0) + (o.sz || held));
    }
    return [...sizes].map(([text, sz]) => ({ text, part: sz < held * (1 - 1e-9) ? sz : 0 }));
  }
  const canTrade = $derived(!!session.agent && session.holdsSigner);
  const keyOf = (p: Position) => p.dex + p.coin;
  folds.offer(() => (totalsOnly ? [] : rows.map(keyOf)));

  function maint(p: Position) {
    const a = meta.byName.get(p.coin);
    if (!a) return { text: '—', title: `${p.coin} is not in the market list` };
    const m = maintenance(a, p.positionValue);
    return {
      text: fmtUsdShort(m.margin),
      title: `Margin used\t${fmtUsd(p.marginUsed)}\nValue\t${fmtUsd(p.positionValue)}\nRate\t${(m.rate * 100).toFixed(3)}%${m.deduction ? `\nTier deduction\t${fmtUsd(m.deduction)}` : ''}\nMaintenance\t${fmtUsd(m.margin)}\nLiquidated when your balance falls below the maintenance of all cross positions. Deposit USDC to add margin.`
    };
  }
  function adjust(e: MouseEvent, coin: string) {
    (e.currentTarget as HTMLElement).blur();
    if (!listed(coin)) return toast.error(notListed(coin));
    ui.overlay = { kind: 'isoMargin', coin };
  }

  function editTpsl(e: MouseEvent, coin: string) {
    (e.currentTarget as HTMLElement).blur();
    if (!listed(coin)) return toast.error(`${coin} market metadata is unavailable. Wait for markets to load or check whether it was delisted.`);
    ui.overlay = { kind: 'positionTpsl', coin, focus: 'TP' };
  }

  function act(e: MouseEvent, overlay: Modal & { coin: string }) {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).blur();
    if (!listed(overlay.coin)) return toast.error(notListed(overlay.coin));
    ui.overlay = overlay;
  }
</script>

{#snippet coinCell(p: Position)}<span class="identity"><button class="link" class:buy={p.szi > 0} class:sell={p.szi < 0} onclick={() => openMarket(p.coin)}><Coin coin={p.coin} /></button>{#if canTrade}<button class="leverage" title="Adjust leverage" aria-label="Adjust {p.coin} leverage, now {p.leverage.value}×" data-testid="position-leverage" onclick={(e) => act(e, { kind: 'leverage', coin: p.coin })}>{p.leverage.value}×</button>{:else}<span class="leverage" data-help title="Configured leverage" data-testid="position-leverage">{p.leverage.value}×</span>{/if}</span>{/snippet}
{#snippet usd(n: number, card = false, tap = false)}<span data-help={tap && Math.abs(n) >= (card ? 1000 : 1e5) ? '' : undefined} title={Math.abs(n) >= (card ? 1000 : 1e5) ? fmtUsd(n) : undefined}>{card && Math.abs(n) >= 1000 ? `${n < 0 ? '-' : ''}$${fmtCompact(Math.abs(n))}` : fmtUsdShort(n)}</span>{/snippet}
{#snippet positionValue(p: Position, card = false)}
  {@render usd(p.positionValue, card, true)}
  {@render effective(p)}
{/snippet}
{#snippet effective(p: Position)}
  {@const leverage = p.leverage.type === 'isolated' && p.marginUsed > 0 ? Math.abs(p.positionValue) / p.marginUsed : NaN}
  {#if Number.isFinite(leverage)}
    {' '}<span class="dim" data-help title={`Value ÷ margin used\nValue\t${fmtUsd(Math.abs(p.positionValue))}\nMargin used\t${fmtUsd(p.marginUsed)}`} data-testid="position-effective-leverage">({fmtNum(leverage, 2)}×)</span>
  {/if}
{/snippet}
{#snippet fundingValue(since: number | null, today: number | null, hourly: number | null, rate: number | null, total = false)}
  {@const details = `Since open\t${fundingAmount(since)}\nToday UTC\t${fundingAmount(today)}\nEst. / hr\t${fundingAmount(hourly)}\nEst. / day\t${fundingAmount(hourly === null ? null : hourly * 24)}\nAPY\t${rate === null ? '—' : apy(rate)}`}
  <button type="button" class="funding-value num" class:buy={(since ?? 0) > 0} class:sell={(since ?? 0) < 0}
    data-testid={total ? 'positions-total-funding' : 'position-funding'} data-help-detail={details}
    aria-label={`${total ? 'Total funding for open positions' : 'Position funding'}. ${details.replaceAll('\n', '. ').replaceAll('\t', ' ')}`}>
    {since === null ? '—' : Math.abs(since) >= 1000 && cards.current ? `${since < 0 ? '-' : ''}$${fmtCompact(Math.abs(since))}` : since !== 0 && Math.abs(since) < 0.01 ? fundingAmount(since) : fmtUsdShort(since)}
  </button>
{/snippet}
{#snippet positionFunding(p: Position)}
  {@render fundingValue(-p.fundingSinceOpen, todayFunding ? todayFunding.get(p.coin) ?? 0 : null, hourlyFunding(p), hourlyFunding(p) === null ? null : -Math.sign(p.szi) * ctxOf(p)!.funding!)}
{/snippet}
{#snippet percentage(ratio: number)}{Math.abs(ratio * 100) >= 1000 ? `${ratio < 0 ? '-' : '+'}${fmtCompact(Math.abs(ratio * 100))}%` : fmtPct(ratio)}{/snippet}
{#snippet pnl(p: Position)}
  <span class="pnl"><span data-testid="position-pnl" data-help title={`PnL\t${fundingAmount(p.uPnl)}\nROE\t${fmtPct(p.roe)}\nOf capital before uPnL\t${fmtPct(fractionOfEquity(p.uPnl, capitalBeforePnl))}`}>{@render usd(p.uPnl, true)}</span>{' ('}<span data-testid="position-roe" data-help title="Without leverage: {fmtPct(p.uPnl / Math.abs(p.szi * p.entryPx))}">{@render percentage(p.roe)}</span>)</span>
{/snippet}
{#snippet liq(p: Position)}
  {@const distance = liqDistance(p)}
  {@const d = liqDist(p)}
  {@const tone = distance < 0.003 ? 'sell' : distance < 0.01 ? 'liq-warn' : 'dim'}
  {p.liqPx ? fmtPx(p.liqPx, dec(p.coin)) : '—'}{#if p.liqPx && d !== '>1000%'}{' '}<span class={tone} data-testid="position-liq-distance">({p.liqPx < mark(p) ? '-' : '+'}{d})</span>{/if}
{/snippet}
{#snippet marginShare(amount: number)}
  {@const pct = fractionOfEquity(amount, equity) * 100}
  {#if Number.isFinite(pct)}
    <span class="margin-share dim num" data-help title={`Margin used\t${fmtUsd(amount)}\nAccount equity\t${fmtUsd(equity)}\nShare\t${fmtNum(pct, 2)}%`} data-testid="margin-equity-share">({Math.abs(pct) >= 1000 ? fmtCompact(pct) : fmtNum(pct, 2)}%)</span>
  {/if}
{/snippet}
{#snippet margin(p: Position, card = false)}
  <span class="margin-amount">
  {#if p.leverage.type === 'cross'}
    {@const m = maint(p)}
    <span data-help title={m.title}>{@render usd(p.marginUsed, card)}{#if !card}{' · '}{m.text} maint{/if}</span>
  {:else}
    {@render usd(p.marginUsed, card, true)}{#if canTrade}<button aria-label="Adjust margin" title="Adjust margin" data-testid="margin-edit" onclick={(e) => adjust(e, p.coin)}>✎</button>{/if}
  {/if}
  </span>
  {#if !card}{' '}<span class="margin-mode dim" data-testid="position-margin-mode">{p.leverage.type === 'cross' ? 'Cross' : 'Isolated'}</span>{/if}
  {@render marginShare(p.marginUsed)}
{/snippet}
{#snippet tpsl(p: Position, card = false)}{@const exits = exitsOf(p)}<button class="link tpsl" class:rows={!card && exits.some((e) => e.part)} class:buy={exits.length > 0 && p.szi < 0} class:sell={exits.length > 0 && p.szi > 0} title="Add or edit TP/SL" data-testid="position-tpsl" disabled={!listed(p.coin)} aria-label={`Edit ${p.coin} TP/SL`} onclick={(e) => editTpsl(e, p.coin)}>{#each exits as e, i (e.text)}<span class="tpsl-trigger">{e.text}{e.part ? ` (${fmtSz(Number(e.part.toFixed(8)))})` : ''}{card || i === exits.length - 1 ? '' : ' /'}</span>{' '}{:else}<span class="tpsl-trigger">{openOrders.loaded ? '+ Add' : '…'}</span>{/each}</button>{/snippet}

{#snippet actions(p: Position)}
  <span class="actions">
    <button class="link" data-testid="position-limit" onclick={(e) => act(e, { kind: 'close', coin: p.coin, limit: true })}>Limit</button>
    <button class="link" data-testid="position-market" onclick={(e) => act(e, { kind: 'close', coin: p.coin, limit: false })}>Market</button>
    {#if !cards.current}<button class="link" data-testid="position-trailing" title="Follows price; triggers on a set retracement." onclick={(e) => act(e, { kind: 'trailing', coin: p.coin })}>Trailing</button>{/if}
    {#if !meta.byName.get(p.coin)?.isDelisted}<button class="link" data-testid="position-reverse" title="Close, then open the same size the other way" onclick={(e) => act(e, { kind: 'reverse', coin: p.coin })}>Reverse</button>{/if}
  </span>
{/snippet}
{#snippet closeAll()}<button class="sweep" data-testid="flatten-open" onclick={(e) => sweepOf(e, 'flatten')}>Close All</button>{/snippet}

{#snippet pnlTotal()}
  <b class="sum num" class:buy={(totals?.pnl ?? 0) > 0} class:sell={(totals?.pnl ?? 0) < 0} data-testid="positions-total-pnl">
    {@render usd(totalPnl)} <span class="account-return" data-help title={`uPnL\t${fmtPct(accountReturn)}\nOf capital before uPnL\t${fmtUsd(capitalBeforePnl)}`}>({@render percentage(accountReturn)})</span>
  </b>
{/snippet}
{#snippet marginTotal()}
  <b class="sum num inline-total">
    <span data-testid="positions-total-margin">{@render usd(totals?.margin ?? NaN)}</span>{' '}{@render marginShare(totals?.margin ?? NaN)}
  </b>
{/snippet}
{#snippet fundingTotal()}
  <span class="sum">{@render fundingValue(totals?.since ?? null, totals?.today ?? null, totals?.hourly ?? null, totals?.hourly != null && grossExposure > 0 ? totals.hourly / grossExposure : null, true)}</span>
{/snippet}

{#snippet exposureTotal()}
  <b class="sum num inline-total">
    <span data-help title="Total perp exposure {fmtUsd(grossExposure)}" data-testid="positions-total-exposure">{fmtUsdShort(grossExposure)}</span>{' '}
    <span class="dim" data-help title={`Account leverage\nPerp exposure\t${fmtUsd(grossExposure)}\nPortfolio value\t${fmtUsd(equity)}`} data-testid="positions-account-leverage">
      {Number.isFinite(accountLeverage) ? `(${fmtNum(accountLeverage, 2)}×)` : '—'}
    </span>
  </b>
{/snippet}

{#snippet sizeOf(p: Position)}<div class="field"><span class="label">Size</span><span class="value num" class:buy={p.szi > 0} class:sell={p.szi < 0}><span data-help={Math.abs(p.szi) >= 1000 ? '' : undefined} title={fmtSz(p.szi, dec(p.coin))}>{Math.abs(p.szi) >= 1000 ? fmtCompact(p.szi) : fmtSz(p.szi, dec(p.coin))}</span></span></div>{/snippet}

{#if !totalsOnly}
{#if !rows.length}
  {#if canTrade && !cards.current && (openOrders.list.length || inventory.positions.some((p) => p.szi !== 0))}<div class="sweeps">{@render closeAll()}</div>{/if}
  <p class="dim" data-testid="account-empty">{viewAddress() && !inventory.loaded ? 'Loading positions…' : inventory.positions.some((p) => p.szi !== 0) ? 'No positions match the filter.' : 'No open positions.'}</p>
{:else if cards.current}
  {#if rows.length > 1}<CardSort {sorter} name="positions" keys={['value', 'liq', 'pnl']} />{/if}
  <div class="cards trading-rows">
    {#each rows as p (keyOf(p))}
      {@const k = keyOf(p)}
      {@const open = folds.isOpen(k)}
      {@const tone = priceTone(p)}
      {@const byValue = sorter.key === 'value' && rows.length > 1}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div class="card" class:open data-testid="position-row" data-coin={p.coin} onclick={(e) => !(e.target as Element).closest('button, [data-help], abbr') && folds.toggle(k)}>
        <button class="chevron" data-testid="position-expand" aria-expanded={open} aria-label="{open ? 'Hide' : 'Show'} {p.coin} position details" onclick={(e) => { e.stopPropagation(); folds.toggle(k); }}>{open ? '▴' : '▾'}</button>
        <div class="position-content">
          <div class="position-heading">{@render coinCell(p)}<span class="head-pnl"><abbr class="label" title="excl. funding & fees">PnL</abbr><span class="value num" class:buy={p.uPnl >= 0} class:sell={p.uPnl < 0}>{@render pnl(p)}</span></span></div>
          <div class="grid summary">
            {#if byValue}
              <div class="field"><span class="label on">Value</span><span class="value num" class:buy={p.szi > 0} class:sell={p.szi < 0}>{@render usd(p.positionValue, true, true)}</span></div>
            {:else}
              {@render sizeOf(p)}
            {/if}
            <div class="field"><span class="label">Entry</span><span class="value num price entry {tone}" data-testid="position-entry">{fmtPx(p.entryPx, dec(p.coin))}</span></div>
            <div class="field" data-testid="position-liq"><span class="label">Liq. price</span><span class="value num">{@render liq(p)}</span></div>
          </div>
          {#if open}
            <div class="position-details">
              <div class="field"><span class="label">Mark</span><span class="value num price mark {tone}" data-testid="position-mark">{fmtPx(mark(p), dec(p.coin))}</span></div>
              {#if byValue}{@render sizeOf(p)}{:else}<div class="field"><span class="label" class:on={sorter.key === 'value'}>Value</span><span class="value num position-value">{@render positionValue(p, true)}</span></div>{/if}
              <div class="field margin" data-testid="position-margin"><span class="label">Margin <span class="margin-mode dim" data-testid="position-margin-mode">{p.leverage.type === 'cross' ? 'Cross' : 'Isolated'}</span></span><span class="value num">{@render margin(p, true)}{#if byValue}{@render effective(p)}{/if}</span></div>
              <div class="field paid"><span class="label">Funding</span><span class="value">{@render positionFunding(p)}</span></div>
              <div class="field exits"><span class="label">TP / SL</span><span class="value num">{@render tpsl(p, true)}</span></div>
            </div>
          {/if}
          {#if canTrade}<div class="position-controls" data-testid="position-controls">{@render actions(p)}</div>{/if}
        </div>
      </div>
    {/each}
  </div>
{:else}
  <table class="pin-last">
    <thead><tr><SortHead {sorter} columns={sorter.columns.slice(0, 7)} /><th>TP / SL</th><SortHead {sorter} columns={sorter.columns.slice(7)} /><th>{#if canTrade}{@render closeAll()}{/if}</th></tr></thead>
    <tbody>
      {#each rows as p (keyOf(p))}
        {@const tone = priceTone(p)}
        <tr data-testid="position-row">
          <td>{@render coinCell(p)}</td>
          <td class="num" class:buy={p.szi > 0} class:sell={p.szi < 0}>{fmtSz(p.szi, dec(p.coin))}</td>
          <td class="num position-value">{@render positionValue(p)}</td>
          <td class="num price entry {tone}" data-testid="position-entry">{fmtPx(p.entryPx, dec(p.coin))}</td>
          <td class="num price mark {tone}" data-testid="position-mark">{fmtPx(mark(p), dec(p.coin))}</td>
          <td class="num" class:buy={p.uPnl >= 0} class:sell={p.uPnl < 0}>{@render pnl(p)}</td>
          <td class="num">{@render liq(p)}</td>
          <td class="num">{@render tpsl(p)}</td>
          <td class="num margin" data-testid="position-margin">{@render margin(p)}</td>
          <td>{@render positionFunding(p)}</td>
          <td>{#if canTrade}{@render actions(p)}{/if}</td>
        </tr>
      {/each}
    </tbody>
    <tfoot class="totals" aria-label="Open perp positions" data-testid="positions-totals">
      <tr>
        <td colspan="2"></td>
        <td>{@render exposureTotal()}</td>
        <td colspan="2"></td>
        <td>{@render pnlTotal()}</td>
        <td colspan="2"></td>
        <td>{@render marginTotal()}</td>
        <td>{@render fundingTotal()}</td>
        <td></td>
      </tr>
    </tfoot>
  </table>
{/if}
{/if}
{#if openPositions.length && totalsOnly}
  <div class="totals summary-grid account-summary" aria-label="Open perp positions" role="group" data-testid="positions-totals">
    <h4 data-tone="result">Open position totals</h4>
    <div><span class="total-label">Total exposure</span>{@render exposureTotal()}</div>
    <div><span class="total-label">Unrealized PnL</span>{@render pnlTotal()}</div>
    <div><span class="total-label" title="Sum of margin used by open positions">Margin used</span>{@render marginTotal()}</div>
    <div><span class="total-label">Funding</span>{@render fundingTotal()}</div>
  </div>
{/if}

<style>
  .link { background: none; padding: 0; font-weight: 600; }
  .link.buy { color: var(--buy-text); }
  .link.sell { color: var(--sell-text); }
  .tpsl { cursor: pointer; text-decoration: underline dotted var(--faint); text-underline-offset: 3px; }
  .tpsl-trigger { white-space: nowrap; }
  .tpsl.rows { text-align: left; white-space: normal; }
  @media (max-width: 1365px) {
    .tpsl { text-align: left; white-space: normal; }
  }
  .tpsl:hover, .tpsl:focus-visible { text-decoration: underline; }
  .tpsl:not(.buy, .sell):is(:hover, :focus-visible) { color: var(--accent); }
  .tpsl:focus-visible { outline: 1px solid var(--accent); outline-offset: 3px; }
  p { padding: 12px; }
  .margin { white-space: nowrap; }
  td.margin > .margin-share { margin-left: 4px; }
  .margin-mode { margin-left: 4px; font-size: max(8px, 0.9em); }
  .margin [data-testid='margin-edit'] { background: none; color: var(--accent); }
  .sweeps { display: flex; justify-content: flex-end; padding: 6px 8px 0; }
  .card { position: relative; container-type: inline-size; cursor: pointer; }
  .cards.trading-rows > div.card { padding-block: 2px; }
  /* The figures keep the first three columns and the actions the last two, open or folded. Open, the details use all five, and their last line has Funding at its left and the actions at its right. */
  .position-content { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(max-content, 1.3fr) repeat(2, minmax(6.5em, auto)); column-gap: 12px; }
  .summary { grid-column: 1 / 4; }
  .position-details { grid-column: 1 / -1; grid-row: 3; padding-top: 4px; }
  .summary, .position-details { display: grid; grid-template-columns: subgrid; gap: 4px 12px; align-items: start; }
  .position-heading { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 0 8px; min-width: 0; min-height: 24px; padding-right: 32px; }
  .head-pnl { display: flex; align-items: baseline; gap: 4px; margin-left: auto; white-space: nowrap; }
  .head-pnl .value { font-weight: 500; }
  .card [data-testid='position-liq'] .value { gap: 4px; }
  /* A field that reacts to a press keeps its own tap: the browser otherwise hands a near miss to the closest button, such as Market. */
  .summary > .field:active { opacity: 0.6; }
  .liq-warn { color: var(--warn-text); }
  .card .field { min-width: 0; }
  .position-details, .card .field, .position-controls { border: 0; }
  .field:nth-child(2) { align-items: center; text-align: center; }
  .field:is(:nth-child(3), :nth-child(5)) { align-items: flex-end; text-align: right; }
  .position-details > .field { contain: inline-size; }
  .position-details > .paid { grid-area: 2 / 1; min-height: 36px; justify-content: flex-end; }
  .position-details > .exits { grid-column: 4 / -1; }
  .pnl { white-space: nowrap; }
  .label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .summary .label, .position-details .label, .head-pnl .label { font-size: max(10px, calc(var(--fs) * 0.857)); }
  .summary > .field > .value { font-weight: 500; }
  .card .value { display: flex; align-items: baseline; min-height: 20px; font-size: min(var(--fs), 5cqi); line-height: 20px; white-space: nowrap; overflow-wrap: normal; }
  .card .summary .value { min-height: 0; line-height: 1.2; }
  .card .position-value { max-width: 100%; flex-wrap: wrap; justify-content: center; column-gap: 4px; }
  .card .margin .value { flex-wrap: wrap; justify-content: flex-end; column-gap: 4px; }
  .card .margin-amount { display: flex; align-items: baseline; }
  .card .margin-amount:has(button) { min-height: 24px; }
  .card .margin-mode { margin-left: 4px; font-size: inherit; }
  .card .tpsl, .card [data-testid='margin-edit'] { display: flex; align-items: stretch; justify-content: flex-start; min-height: 24px; min-width: 0; padding: 0; text-align: left; line-height: inherit; }
  .card .tpsl-trigger { white-space: normal; }
  .card .tpsl { flex-wrap: wrap; justify-content: flex-end; gap: 0 12px; text-align: inherit; }
  .card .chevron { position: absolute; top: 0; right: 4px; width: 32px; height: 32px; min-width: 32px; min-height: 32px; display: grid; place-items: center; background: none; padding: 0; color: var(--dim); font-size: 18px; line-height: 1; }
  .position-controls { grid-column: 4 / -1; align-self: end; display: flex; justify-content: flex-end; }
  .card.open .position-controls { grid-row: 3; }
  .identity { display: inline-flex; align-items: baseline; gap: 4px; white-space: nowrap; }
  .card .identity .link { display: inline-flex; align-items: center; min-height: 28px; min-width: 0; }
  .leverage { flex: none; color: var(--dim); white-space: nowrap; font-size: max(8px, calc(var(--fs) * 0.917)); }
  button.leverage { min-height: 0; padding: 0; background: none; text-decoration: underline dotted var(--faint); text-underline-offset: 3px; }
  button.leverage:is(:hover, :focus-visible) { color: var(--accent); }
  .card button.leverage { min-height: 28px; min-width: 24px; text-align: left; }
  .card .actions { gap: 0 16px; }
  .card .actions .link { flex: none; min-height: 36px; min-width: 44px; padding: 0; white-space: nowrap; }
  .card .actions .link:last-child { text-align: right; }
  .card .actions .link:disabled { color: var(--dim); }
  @container (max-width: 599px) or (max-width: 40em) {
    .position-content { grid-template-columns: minmax(0, 1fr); }
    .card .summary, .card .position-details, .card .position-controls { grid-column: 1; }
    .card .summary, .card .position-details { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(max-content, 1.3fr); column-gap: 8px; }
    .position-details > .field { contain: none; }
    .card .position-details { padding-bottom: 4px; }
    .position-details > .paid { grid-area: auto; min-height: 0; justify-content: flex-start; }
    .card.open .position-controls { grid-row: 4; }
    .position-details > .exits { grid-column: 2 / -1; contain: inline-size; }
    .card .actions { flex: 1; justify-content: space-between; gap: 0; }
    .card .actions .link { font-size: max(8px, min(calc(var(--fs) * 0.917), 4.5cqi)); }
    .card .actions .link:first-child { text-align: left; }
  }
  .actions { display: flex; justify-content: flex-end; gap: 8px; }
  table :global(:is(th, td)) { padding-inline: 3px; }
  table :global(:is(th, td):first-child) { padding-left: 8px; }
  .actions .link { color: var(--accent); font-size: max(8px, calc(var(--fs) * 0.917)); font-weight: 500; }
  .actions .link:hover { text-decoration: underline; }
  .price.entry.buy { color: color-mix(in srgb, var(--buy-text) 65%, var(--dim)); }
  .price.entry.sell { color: color-mix(in srgb, var(--sell-text) 65%, var(--dim)); }
  .price.mark.buy { color: var(--buy-text); }
  .price.mark.sell { color: var(--sell-text); }
  @media (pointer: coarse) { .actions .link { min-height: 32px; } }
  tfoot td { padding-block: 12px 6px; vertical-align: top; }
  tfoot .sum { position: relative; display: inline-block; padding-top: 5px; }
  .account-return, .inline-total, .position-value { white-space: nowrap; }
  tfoot .sum::before { content: ''; position: absolute; inset: 0 0 auto; height: 1px; background: var(--dim); transform: scaleY(0.5); }
  .summary-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12em), 1fr)); gap: 8px 12px; padding: 12px 8px 6px; }
  .account-summary { grid-template-columns: 1fr; gap: 4px; padding: 6px 8px 12px; }
  .account-summary h4 { margin: 0 0 2px; font-size: inherit; font-weight: 500; color: var(--bright); }
  .account-summary > div { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .account-summary { gap: 0; padding: 12px 0 0; }
    .account-summary > div { padding: 5px 8px; border-bottom: .5px solid var(--line); }
    .account-summary > div:last-child { border: 0; }
    .account-summary .total-label { margin: 0; }
  }
  .total-label { display: block; margin-bottom: 2px; color: var(--dim); font-weight: 400; white-space: normal; }
  .funding-value { min-height: 0; min-width: 0; padding: 0; background: none; white-space: nowrap; }
  .totals .funding-value { font-weight: 700; }
  .totals .funding-value:not(.buy, .sell) { color: inherit; }
  .funding-value.buy { color: var(--buy-text); }
  .funding-value.sell { color: var(--sell-text); }
  .margin [data-help] { text-decoration: underline dashed var(--faint); text-underline-offset: 3px; }
  .margin [data-help]:hover, :global(abbr:hover) { text-decoration-color: var(--dim); }
</style>
