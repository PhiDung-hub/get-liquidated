<script lang="ts">
  import { tick, untrack, type Snippet } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { market, selectCoin } from '$lib/market/market.svelte';
  import { trades } from '$lib/market/trades.svelte';
  import { isSpot, meta, parseCtx, parseSpotCtx, quoteOf, symOf, type Ctx, nameOf } from '$lib/market/meta.svelte';
  import { safe } from '$lib/market/watch.svelte';
  import { removeQuick, topChips } from '$lib/market/views.svelte';
  import { socket } from '$lib/transport/ws.svelte';
  import { settings, persist, DEFAULTS } from '$lib/settings/settings.svelte';
  import ThemePicker from './ThemePicker.svelte';
  import { resumeWallet, session, walletReady } from '$lib/session/session.svelte';
  import { fmtCompact, fmtIn, fmtUsd, fmtUsdShort, fmtNum, fmtPct, fmtPx, fmtSz, pxDecimals } from '$lib/util/format';
  import { openSettings, ui } from './state.svelte';
  import { load, save } from '$lib/util/storage';
  import Coin from './Coin.svelte';
  import Connection from './Connection.svelte';
  import AccountSwitch from './AccountSwitch.svelte';
  import ZenToggle from './ZenToggle.svelte';
  import FundingRate from './FundingRate.svelte';
  import { isTouch, phone, roomy } from './touch';
  import { inZen } from './zen';
  import { menus } from './order/Menu.svelte';

  let { portrait, children }: { portrait: boolean; children: Snippet<[Snippet, Snippet, Snippet]> } = $props();

  let suggestMigration = $state(false);
  let migrationChecked = false;
  $effect(() => {
    if (!session.master || session.linked || migrationChecked) return;
    migrationChecked = true;
    const defaultsUnchanged = untrack(() => JSON.stringify($state.snapshot(settings)) === JSON.stringify(DEFAULTS));
    if (defaultsUnchanged && !load('trade-ui:migration-suggested', false)) suggestMigration = true;
  });
  function dismissMigration() {
    suggestMigration = false;
    save('trade-ui:migration-suggested', true);
  }

  const ctx = $derived(market.ctx ?? meta.ctxs.get(market.coin) ?? null);
  const instrument = $derived(meta.byName.get(market.coin));
  const szDec = $derived(instrument?.szDecimals ?? 0);
  // Spot has no oracle, open interest, funding or leverage; its volume is in the quote token.
  const spot = $derived(isSpot(market.coin));
  const quote = $derived(quoteOf(market.coin));
  const change = $derived(ctx ? (ctx.markPx - ctx.prevDayPx) / ctx.prevDayPx : NaN);
  const lastPx = $derived(trades.list[0]?.px ?? ctx?.midPx ?? ctx?.markPx ?? 0);
  const diff = $derived(ctx ? ctx.markPx - ctx.prevDayPx : NaN);
  const dayMove = $derived.by(() => {
    if (!ctx || !Number.isFinite(diff)) return '—';
    const abs = fmtNum(Math.abs(diff), Math.max(2, pxDecimals(ctx.markPx, szDec, spot)));
    return `${diff >= 0 ? '+' : '-'}${quote === 'USDC' ? `$${abs}` : `${abs} ${quote}`}`;
  });
  const oiHelp = 'Two-sided open interest is the total size of open long and short positions in this contract.';
  const fundingHelp = 'Positive hourly funding is paid by longs to shorts. When the rate is negative, shorts pay longs. Funding is a peer-to-peer transfer with no fees that keeps the perpetual price closer to spot. The countdown shows time until the next settlement.';
  const oracleHelp = $derived(instrument?.dex
    ? 'The reference price for funding payments. See the HIP-3 deployer’s documentation for details.'
    : 'The median of external prices reported by validators. Hyperliquid uses it to calculate funding rates.');
  const markHelp = 'Used for margin, unrealized PnL, liquidations, and triggering take-profit and stop-loss orders.';
  let statsOpen = $state(false);
  function toAccountTab() {
    settings.display.phoneTab = 'account';
    persist();
  }
  const fold = new MediaQuery('min-width: 600px');
  const info = $derived(!phone.current || fold.current);
  const favs = $derived(topChips());
  const live = $state<Record<string, Ctx>>({});
  // Keyed by the names, so a meta publish that keeps the same chips does not resubscribe them.
  const favKey = $derived(favs.join(','));
  $effect(() => {
    const offs = (favKey && !inZen() ? favKey.split(',') : []).map((coin) => socket.subscribe({ type: 'activeAssetCtx', coin }, safe('favourite ctx', (d) => (live[coin] = isSpot(coin) ? parseSpotCtx(d.ctx) : parseCtx(d.ctx)))));
    return () => offs.forEach((off) => off());
  });
  function chip(coin: string) {
    const c = live[coin] ?? meta.ctxs.get(coin);
    return c && { px: fmtPx(c.midPx ?? c.markPx, meta.byName.get(coin)?.szDecimals, isSpot(coin)), chg: (c.markPx - c.prevDayPx) / c.prevDayPx };
  }
  $effect(() => {
    if (walletReady()) untrack(resumeWallet);
  });
  /** A keyboard removal hands focus to the chip that takes its place, so the next Delete keeps going. */
  async function unchip(coin: string, refocus: boolean) {
    const i = favs.indexOf(coin);
    removeQuick(coin);
    if (!refocus) return;
    await tick();
    const chips = document.querySelectorAll<HTMLElement>('[data-testid="fav-chip"]');
    (chips[Math.min(i, chips.length - 1)] ?? document.querySelector<HTMLElement>('[data-testid="quick-open"]'))?.focus();
  }
  let strip = $state<HTMLElement>();
  let overflow = $state(false);
  let atStart = $state(true);
  let atEnd = $state(true);

  function measure(viewport: HTMLElement) {
    const track = viewport.firstElementChild!;
    const update = () => {
      overflow = track.getBoundingClientRect().width > viewport.parentElement!.clientWidth + 1;
      atStart = viewport.scrollLeft <= 1;
      atEnd = viewport.scrollLeft + viewport.clientWidth >= viewport.scrollWidth - 1;
    };
    update();
    const observer = new ResizeObserver(update);
    for (const el of [viewport.parentElement!, viewport, track]) observer.observe(el);
    viewport.addEventListener('scroll', update, { passive: true });
    return () => {
      observer.disconnect();
      viewport.removeEventListener('scroll', update);
    };
  }

  /** The whole row opens the market list, except its own buttons and, by touch, the labels a tap explains. */
  function rowClick(e: MouseEvent) {
    // The end of a text selection, or the click that closed a menu.
    if (getSelection()?.toString() || Date.now() - menus.closedAt < 800) return;
    const at = e.target as Element;
    if (!at.closest('button, .stats, .ends') && !(isTouch() && at.closest('abbr, [data-help-detail]'))) ui.overlay = 'picker';
  }
</script>

<svelte:window onpointerdowncapture={(e) => statsOpen && !(e.target as Element).closest('.ticker :is(.more, .stats)') && (statsOpen = false)} />

{#snippet chipStrip()}
{#if favs.length}
  <div class="quick-strip">
    {#if overflow}<button class="scroll" aria-label="Show earlier pinned markets" disabled={atStart} onclick={() => strip?.scrollBy(-strip.clientWidth, 0)}>‹</button>{/if}
    <nav bind:this={strip} {@attach measure} class="chips" data-testid="fav-chips" data-superstar={settings.display.superstar} aria-label="Quick-switch markets">
      <div class="chip-track">
        {#each favs as coin (coin)}
          {@const c = chip(coin)}
          <span class="slot">
            <button class="chip" data-testid="fav-chip" data-coin={coin} aria-current={coin === market.coin} title={phone.current ? undefined : 'Right-click, middle-click or Delete removes it'} onclick={(e) => (e.currentTarget.blur(), selectCoin(coin))}
              onmousedown={(e) => e.button === 1 && e.preventDefault()} onauxclick={(e) => e.button === 1 && removeQuick(coin)}
              oncontextmenu={(e) => !phone.current && (e.preventDefault(), removeQuick(coin))} onkeydown={(e) => (e.key === 'Delete' || e.key === 'Backspace') && (e.stopPropagation(), unchip(coin, true))}>
              <span class="coin"><Coin {coin} /></span>
              <span class="px num">{c?.px ?? '—'}</span>
              {#if info}
                <span class="chg num" class:buy={c && c.chg >= 0} class:sell={c && c.chg < 0}>{c ? fmtPct(c.chg) : '—'}</span>
              {/if}
            </button>
            {#if !phone.current}<button class="unchip" data-testid="fav-chip-remove" aria-label="Remove {coin} from the top bar" onclick={(e) => unchip(coin, e.detail === 0)}>✕</button>{/if}
          </span>
        {/each}
      </div>
    </nav>
    {#if overflow}<button class="scroll" aria-label="Show more pinned markets" disabled={atEnd} onclick={() => strip?.scrollBy(strip.clientWidth, 0)}>›</button>{/if}
  </div>
{/if}
{#if !phone.current}{@render quickOpen()}{/if}
{/snippet}
{#snippet quickOpen()}
<button class="quick" data-testid="quick-open" aria-label="Edit quick-switch markets" title="Quick-switch markets: add, remove, reorder" onclick={(e) => (e.currentTarget.blur(), (ui.overlay = 'quick'))}>★★</button>
{/snippet}
{#snippet desktopControls()}
  <div class="right">
    <button class="portfolio" data-testid="summary-open" aria-haspopup="dialog" onclick={(e) => ((ui.overlay = 'summary'), e.detail && e.currentTarget.blur())}>Portfolio</button>
    <Connection />
    <ThemePicker value={settings.display.theme} onchange={id => { settings.display.theme = id; persist(); }} />
    <button data-testid="settings-button" aria-label="settings" title="Settings (hotkeys, sizes)" onclick={(e) => (e.currentTarget.blur(), openSettings('execution'))}>⚙</button>
  </div>
{/snippet}
{#snippet more()}
<div class="stat"><span class="dim">24h Volume</span><span class="num" data-testid="day-volume" data-help-detail={roomy.current && ctx ? fmtIn(ctx.dayNtlVlm, quote) : undefined}>{!ctx ? '—' : !roomy.current ? fmtIn(ctx.dayNtlVlm, quote) : quote === 'USDC' ? fmtUsdShort(ctx.dayNtlVlm) : `${fmtCompact(ctx.dayNtlVlm)} ${quote}`}</span></div>
{#if !spot}
<div class="stat">
  <abbr class="dim help-label" title={oiHelp}>Open Interest</abbr>
  <span class="num" data-testid="open-interest" data-help-detail={ctx?.openInterest != null ? `${fmtSz(ctx.openInterest, szDec)} ${symOf(market.coin)}` : undefined}>{ctx?.openInterest != null ? (roomy.current ? fmtUsdShort : fmtUsd)(ctx.openInterest * ctx.markPx) : '—'}</span>
</div>
{/if}
{/snippet}
{#snippet fundingStat()}
{#if !spot}
  {#if phone.current}
    <div class="stat"><abbr class="dim help-label" title={fundingHelp}>Funding / Countdown</abbr><FundingRate rate={ctx?.funding ?? null} running={!inZen()} separate /></div>
  {:else}
    <button class="stat funding-history" data-testid="market-funding-open" aria-haspopup="dialog" aria-label="Market funding history" data-help-detail={fundingHelp} onclick={() => (ui.overlay = 'marketFunding')}>
      <span class="dim help-label">Funding / Countdown</span><FundingRate rate={ctx?.funding ?? null} running={!inZen()} separate />
    </button>
  {/if}
{/if}
{/snippet}

{#snippet marketSummary()}
<div class="market-summary" class:portrait-summary={portrait} data-testid="market-summary" role="presentation" onclick={rowClick}>
  <div class="selection">
    <button class="coin" data-testid="market-button" onclick={(e) => ((ui.overlay = 'picker'), e.currentTarget.blur())}>
      <Coin coin={market.coin} quote={quote} /> ▾
    </button>
    {#if !spot && instrument?.maxLeverage}
      <span class="max-leverage" data-testid="market-max-leverage" title="Maximum leverage for this market">{instrument.maxLeverage}x</span>
    {/if}
  </div>
  <div class="stat"><abbr class="dim help-label" title={markHelp}>Mark</abbr><span class="num" data-testid="mark">{ctx ? fmtPx(ctx.markPx, szDec, spot) : '—'}</span></div>
  {#if !spot}<div class="stat"><abbr class="dim help-label" title={oracleHelp}>Oracle</abbr><span class="num">{ctx?.oraclePx != null ? fmtPx(ctx.oraclePx, szDec) : '—'}</span></div>{/if}
  <div class="stat"><span class="dim">24h Change</span><span class="num" data-testid="day-change" class:buy={change >= 0} class:sell={change < 0}>{ctx ? `${dayMove} (${fmtPct(change)})` : '—'}</span></div>
  {@render more()}
  {@render fundingStat()}
  {#if !inZen() && !ui.chartFull}<ZenToggle />{/if}
</div>
{/snippet}
{#snippet pinnedMarkets()}
  <div class="desk-nav portrait-pins">{@render chipStrip()}</div>
{/snippet}

{#snippet pair()}
    <button class="coin" data-testid="market-button" onclick={(e) => ((ui.overlay = 'picker'), e.currentTarget.blur())}>
      <span class="name" class:tight={spot && lastPx && lastPx < 0.1}><Coin coin={market.coin} /> ▾</span>
      {#if !spot && instrument?.maxLeverage}<span class="lev">{instrument.maxLeverage}x</span>{/if}
    </button>
    <div class="price">
      <span class="num big" data-testid="last-price" title={trades.list[0] ? 'Last traded price' : 'Mid price'}>{lastPx ? fmtPx(lastPx, szDec, spot) : '—'}</span>
      <span class="num day" data-testid="day-change" class:buy={change >= 0} class:sell={change < 0}>{ctx ? `${dayMove} / ${fmtPct(change)}` : '—'}</span>
    </div>
{/snippet}
{#snippet stats()}
    <div class="stats" data-testid="ticker-stats">
      <div class="stat"><abbr class="dim help-label" title={spot ? markHelp : `Mark: ${markHelp}\nOracle: ${oracleHelp}`}>{spot ? 'Mark' : 'Mark / Oracle'}</abbr><span class="num"><span data-testid="mark">{ctx ? fmtPx(ctx.markPx, szDec, spot) : '—'}</span>{#if !spot}{' / '}<span data-testid="oracle">{ctx?.oraclePx != null ? fmtPx(ctx.oraclePx, szDec) : '—'}</span>{/if}</span></div>
      {#if roomy.current}{@render fundingStat()}{@render more()}{:else}{@render more()}{@render fundingStat()}{/if}
    </div>
{/snippet}
{#snippet ends()}
    {#if session.master}<AccountSwitch compact />{:else}<button class="connect" data-testid="top-connect" onclick={(e) => (e.currentTarget.blur(), toAccountTab())}>Connect</button>{/if}
    <span class="sock" data-testid="top-socket" data-state={socket.state} title="socket {socket.state}"><i class:ok={socket.state === 'open'}></i></span>
    <button data-testid="settings-button" aria-label="settings" title="Settings (hotkeys, sizes)" onclick={(e) => (e.currentTarget.blur(), openSettings('execution'))}>⚙</button>
{/snippet}
{#snippet header()}
{#if roomy.current}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions, a11y_no_static_element_interactions -->
  <header class="ticker" data-testid="ticker" onclick={rowClick}>
    {@render pair()}
    {@render stats()}
    <div class="ends">{@render ends()}</div>
  </header>
  <div class="bar" data-testid="pins">{@render chipStrip()}<span class="spacer"></span>{@render quickOpen()}</div>
{:else if phone.current}
  <header class="bar">
    <img class="logo" src="/icon-192.png" alt="" width="24" height="24" />
    {@render chipStrip()}
    {@render quickOpen()}
    <span class="spacer"></span>
    {@render ends()}
  </header>
  <div class="ticker" data-testid="ticker" role="presentation" onclick={rowClick}>
    {@render pair()}
    <button class="more" data-testid="ticker-more" aria-expanded={statsOpen} aria-label={statsOpen ? 'Hide market stats' : 'Show market stats'} onclick={(e) => (e.currentTarget.blur(), (statsOpen = !statsOpen))}>▾</button>
    {#if statsOpen}{@render stats()}{/if}
  </div>
{:else}
  <header class="desk" class:portrait>
    <div class="desk-nav">
      {#if !portrait}{@render chipStrip()}{/if}
      {@render desktopControls()}
    </div>
    {#if !portrait}{@render marketSummary()}{/if}
  </header>
{/if}
{#if suggestMigration}
  <aside class="migration-suggestion" data-testid="migration-suggestion" aria-label="Hyperliquid settings migration">
    <span>Coming from Hyperliquid? {#if !phone.current}Your settings are still at their defaults. Move your markets, chart and preferences with your local AI.{/if}</span>
    <button onclick={() => { dismissMigration(); ui.overlay = 'migration'; }}>Migration guide</button>
    <button aria-label="Dismiss migration suggestion" onclick={dismissMigration}>×</button>
  </aside>
{/if}
{/snippet}

{@render children(header, pinnedMarkets, marketSummary)}

<style>
  .migration-suggestion { display: flex; align-items: center; gap: 10px; padding: 10px 12px; background: var(--surface); border-bottom: 1px solid var(--line); flex-wrap: wrap; }
  .migration-suggestion > span { flex: 1 1 240px; }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) { .migration-suggestion { flex-wrap: nowrap; gap: 4px; padding: 4px 12px; } .migration-suggestion > span { flex: 1 1 auto; } }
  header { border-bottom: 1px solid var(--line); overflow: clip; white-space: nowrap; }
  .desk-nav, .market-summary, .bar { display: flex; align-items: center; }
  .desk-nav { padding: calc(4px + env(safe-area-inset-top)) 12px 4px; border-bottom: 1px solid var(--line); }
  .portrait .desk-nav { border-bottom: 0; }
  .portrait-pins { padding-block: 2px 3px; }
  .market-summary, .ticker { cursor: pointer; }
  .market-summary { flex-wrap: wrap; gap: 5px clamp(12px, 2.1vw, 32px); padding: 8px 12px; background: var(--panel); }
  .selection { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .selection .coin { font-size: calc(var(--fs) * 1.417); min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .max-leverage { padding: 1px 5px; border-radius: var(--radius); background: var(--surface); color: var(--accent); }
  .help-label { text-decoration: underline dashed var(--faint); text-underline-offset: 3px; }
  .funding-history { background: none; padding: 0; align-items: start; text-align: left; }
  .funding-history:hover > .dim { color: var(--bright); }
  .market-summary > :global(.zen-toggle) { margin-inline-start: auto; }
  .portrait-summary { gap: 4px clamp(8px, 1vw, 16px); padding-block: 4px; }
  .quick-strip { display: flex; align-items: center; min-width: 0; }
  .chips { min-width: 0; overflow-x: auto; scrollbar-width: none; font-size: max(8px, calc(var(--fs) * 0.917)); }
  .chip-track { display: flex; width: max-content; gap: 2px; padding: 4px 3px; }
  .scroll { flex: none; align-self: stretch; min-width: 24px; padding: 0 4px; background: none; color: var(--text); font-size: 1.3em; }
  .scroll:hover:enabled { background: var(--surface); color: var(--bright); }
  .scroll:disabled { color: var(--faint); }
  .coin { font-weight: 600; font-size: calc(var(--fs) * 1.167); background: none; padding: 4px 0; color: var(--bright); }
  .stat { display: flex; flex-direction: column; line-height: 1.35; font-size: max(8px, calc(var(--fs) * 0.917)); }
  .chip { display: flex; gap: 4px; align-items: baseline; padding: 4px 6px; background: none; color: var(--dim); }
  .chip[aria-current='true'] { background: var(--surface); color: var(--bright); }
  .chip .coin { font-weight: 600; }
  .slot { position: relative; display: flex; }
  .slot:hover, .slot:focus-within { z-index: 1; }
  .unchip { display: none; position: absolute; top: -4px; right: -2px; width: 16px; height: 16px; padding: 0; line-height: 14px; text-align: center; font-size: max(8px, calc(var(--fs) * 0.75)); background: var(--panel); color: var(--dim); border: 1px solid var(--line); border-radius: var(--radius); }
  .slot:focus-within .unchip { display: block; }
  /* iOS spends the first tap on anything a hover brings up. */
  @media (hover: hover) { .slot:hover .unchip { display: block; } }
  .unchip:hover { color: var(--sell); }
  .quick { background: none; color: var(--faint); padding: 4px; font-size: max(8px, calc(var(--fs) * 0.833)); margin-left: 6px; }
  .quick:hover { color: var(--warn); }
  .right { display: flex; gap: 8px; align-items: center; flex-shrink: 0; margin-left: auto; padding-left: 20px; }
  .bar { gap: 6px; padding: calc(6px + env(safe-area-inset-top)) 10px 6px; overflow: visible; }
  .bar > :not(.quick-strip, .spacer) { flex-shrink: 0; }
  .ends { display: flex; align-items: center; gap: 6px; }
  .bar .logo { border-radius: var(--radius); }
  @media (max-width: 359px) { .bar .logo { display: none; } }
  :global(:root[data-theme='paper']) .bar .logo { filter: brightness(0.4); }
  .bar [data-testid='settings-button'], .ends [data-testid='settings-button'] { background: none; border: 1px solid var(--line); border-radius: var(--radius); font-size: calc(var(--fs) * 1.333); }
  .spacer { flex: 1 0 0; }
  .bar .chip-track { padding: 0; }
  /* Both arrows after the markets, so the first one starts at the edge. */
  .bar .scroll:first-child { order: 1; }
  .bar .scroll:last-child { order: 2; }
  .bar .chip { display: grid; grid-template-columns: auto 1fr; align-content: center; gap: 0 4px; padding: 0 4px; line-height: 1.15; text-align: left; }
  .bar .px { grid-area: 2 / 1 / auto / -1; font-size: max(8px, calc(var(--fs) * 0.833)); }
  .bar .chip[aria-current='true'] { background: none; }
  .bar .chip[aria-current='true'] .coin { color: var(--accent); }
  .connect { background: var(--accent); color: var(--bg); font-weight: 600; padding: 6px 14px; border-radius: var(--radius); }
  .ticker { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 2px 8px; padding: 6px 10px; border-bottom: 1px solid var(--line); }
  .ticker .coin { display: flex; flex-direction: column; align-items: flex-start; padding: 0; line-height: 1.2; font-size: min(calc(var(--fs) * 1.75), 7vw); }
  .ticker .tight { font-size: min(calc(var(--fs) * 1.75), 4.2vw); }
  .ticker .lev { font-size: max(8px, calc(var(--fs) * 0.917)); font-weight: 400; color: var(--accent); }
  .price { display: flex; flex-direction: column; font-size: max(8px, calc(var(--fs) * 0.917)); }
  .price .big { font-size: min(calc(var(--fs) * 1.5), 6vw); color: var(--bright); }
  .bar .quick { margin: 0; min-width: 32px; min-height: 36px; padding: 0 2px; letter-spacing: -1px; }
  .more { min-width: 40px; min-height: 36px; background: none; border: 1px solid var(--line); border-radius: var(--radius); color: var(--dim); }
  .more[aria-expanded='true'] { color: var(--accent); }
  /* Over the page, which stays where it is. */
  .stats { cursor: auto; position: absolute; z-index: 30; top: 100%; inset-inline: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 14px; padding: 8px 10px; background: var(--panel); border-bottom: 1px solid var(--line); }
  .stats .stat { line-height: 1.3; }
  .sock { display: flex; align-items: center; padding: 0 2px; }
  .sock i { display: inline-block; width: 8px; height: 8px; border-radius: var(--radius); background: var(--sell); }
  .sock i.ok { background: var(--buy); }
  /* Unfolded, the market with its stats and settings, then the pinned ones. */
  @media (min-width: 600px) and (max-width: 900px) and (min-height: 501px) {
    .ticker { grid-template-columns: auto auto 1fr auto; gap: 4px 12px; padding-top: calc(6px + env(safe-area-inset-top)); overflow: visible; }
    .ends { grid-column: 4; }
    .stats { position: static; z-index: auto; grid-area: 2 / 1 / auto / -1; display: flex; justify-content: space-between; gap: 12px; padding: 0; background: none; border: 0; }
    .bar { padding-block: 4px; border-bottom: 1px solid var(--line); }
    .bar .quick-strip { margin-left: -4px; }
    .bar .chip-track { gap: 10px; }
    .bar .chip { grid-template-columns: repeat(3, auto); }
    .bar .px { grid-area: auto; font-size: inherit; }
    .bar .quick { text-align: right; padding-right: 0; }
  }
  /* Held sideways, the market and the pinned ones share one row. */
  @media (min-width: 600px) and (max-width: 900px) and (max-height: 500px), (pointer: coarse) and (max-height: 500px) {
    .bar { flex: 99 1 calc(var(--fs) * 14 + 130px); min-width: 0; order: 1; padding-block: 6px; }
    .bar .logo { display: none; }
    .ticker { flex: 1 1 auto; }
    /* A change that grows by a digit must not wrap the row and move the page. */
    .ticker .day { min-width: 18ch; }
    .migration-suggestion { flex: 1 0 100%; order: 2; }
  }
</style>
