<script lang="ts">
  import { browser } from '$app/environment';
  import { pushState, replaceState } from '$app/navigation';
  import { updated } from '$app/state';
  import { onMount, untrack, type Component } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { rateLimited, socket } from '$lib/transport/ws.svelte';
  import { dexOf, isSpot, listed, listsOld, loadHip3, loadMeta, loadSpot, meta, nameOf, newPerp, relist, restoreMeta, spotOld, spotStale } from '$lib/market/meta.svelte';
  import { startMarketFeeds } from '$lib/market/watch.svelte';
  import { startAccountFeeds } from '$lib/account/watch.svelte';
  import { inventory } from '$lib/account/inventory.svelte';
  import { openOrders } from '$lib/account/orders.svelte';
  import { startWaiting } from '$lib/orders/waiting.svelte';
  import { inFlight, initSession, session, startRecheck, stopWatching, viewAddress } from '$lib/session/session.svelte';
  import { takeLinkFragment } from '$lib/session/link';
  import { address, keepUrl, market, readCoin, restoreCoin, startCoin } from '$lib/market/market.svelte';
  import { topChips } from '$lib/market/views.svelte';
  import { fmtPx } from '$lib/util/format';
  import { load, save } from '$lib/util/storage';
  import { chases } from '$lib/orders/chase.svelte';
  import { sweep } from '$lib/orders/sweep.svelte';
  import { moving } from '$lib/orders/execute';
  import { closing } from '$lib/orders/ticket.svelte';
  import { BOOK_MIN, DEFAULTS, PANEL_MIN, persist, settings, type Layout, type PhoneTab } from '$lib/settings/settings.svelte';
  import { toast } from '$lib/ui/toast.svelte';
  import { enter, modal, ui } from '$lib/ui/state.svelte';
  import { applyDisplay } from '$lib/ui/display.svelte';
  import TopBar from '$lib/ui/TopBar.svelte';
  import QuickMarkets from '$lib/ui/QuickMarkets.svelte';
  import Chart from '$lib/ui/Chart.svelte';
  import BookTabs from '$lib/ui/BookTabs.svelte';
  import Trades from '$lib/ui/Trades.svelte';
  import Connection from '$lib/ui/Connection.svelte';
  import Devices from '$lib/ui/Devices.svelte';
  import StatusBar from '$lib/ui/StatusBar.svelte';
  import Toasts from '$lib/ui/Toasts.svelte';
  import HelpTip from '$lib/ui/HelpTip.svelte';
  import PullReload from '$lib/ui/PullReload.svelte';
  import MarketPicker from '$lib/ui/MarketPicker.svelte';
  import QuickPicker from '$lib/ui/QuickPicker.svelte';
  import IntervalPicker from '$lib/ui/chart/IntervalPicker.svelte';
  import { menus } from '$lib/ui/order/Menu.svelte';
  import OrderPanel from '$lib/ui/order/OrderPanel.svelte';
  import LeverageModal from '$lib/ui/order/LeverageModal.svelte';
  import MarginModal from '$lib/ui/order/MarginModal.svelte';
  import AdjustMarginModal from '$lib/ui/order/AdjustMarginModal.svelte';
  import PositionTpslModal from '$lib/ui/order/PositionTpslModal.svelte';
  import CloseModal from '$lib/ui/order/CloseModal.svelte';
  import ReverseModal from '$lib/ui/order/ReverseModal.svelte';
  import TrailingModal from '$lib/ui/order/TrailingModal.svelte';
  import EditOrderModal from '$lib/ui/order/EditOrderModal.svelte';
  import AccountTabs from '$lib/ui/AccountTabs.svelte';
  import Positions from '$lib/ui/Positions.svelte';
  import MarketFunding from '$lib/ui/MarketFunding.svelte';
  import Account from '$lib/ui/Account.svelte';
  import OrderBook from '$lib/ui/OrderBook.svelte';
  import { MAX_ROWS } from '$lib/market/book.svelte';
  import { activateAction, startHotkeys } from '$lib/hotkeys/dispatch';
  import { startArmWatch } from '$lib/hotkeys/armed.svelte';
  import Divider from '$lib/ui/Divider.svelte';
  import ZenStrip from '$lib/ui/ZenStrip.svelte';
  import Sweep from '$lib/ui/Sweep.svelte';
  import { inZen, setZen } from '$lib/ui/zen';
  import { holdEnd, isTouch, isTyping, listJump, noFocus, notePress, phone, pullSheet, tabStops, watchBack } from '$lib/ui/touch';
  import { accountList } from '$lib/ui/AccountSwitch.svelte';
  import { lineLabels } from '$lib/ui/chart/positionLines.svelte';
  import { startExtremes } from '$lib/ui/chart/extremes.svelte';
  import { noAi, startAgent } from '$lib/agent/agent.svelte';
  import CopilotSheet from '$lib/ui/ai/CopilotSheet.svelte';

  // Rarely opened, so they load on first use; warmed once the page settles, since a deploy removes the old chunks a long-open tab would ask for.
  function later(load: () => Promise<{ default: Component<any> }>) {
    let p: Promise<Component<any>> | undefined;
    return (quiet = false) =>
      (p ??= load().then((m) => m.default)).catch((e: Error) => {
        p = undefined;
        if (!quiet) (ui.overlay = null), toast.error(`${e.message} — reload the page`);
        throw e;
      });
  }
  const lazy = {
    help: later(() => import('$lib/hotkeys/Help.svelte')),
    migration: later(() => import('$lib/settings/Migration.svelte')),
    settings: later(() => import('$lib/hotkeys/Settings.svelte')),
    link: later(() => import('$lib/ui/LinkModal.svelte')),
    linkScan: later(() => import('$lib/ui/LinkScan.svelte')),
    linkImport: later(() => import('$lib/ui/LinkImport.svelte')),
    aiConnect: later(() => import('$lib/ui/ai/AiConnectModal.svelte')),
    summary: later(() => import('$lib/ui/Summary.svelte'))
  };

  // A link opened in a tab already on the app is a same-document hash change, not a load.
  let linkBlob = $state('');
  function showLink(blob: string) {
    linkBlob = blob;
    ui.overlay = 'linkImport';
  }
  function takeLink() {
    const blob = takeLinkFragment();
    if (blob) showLink(blob);
  }
  Object.assign(address, { push: pushState, replace: replaceState });
  if (browser) takeLink();
  restoreMeta();
  if (browser) startCoin();
  const report = (error: string | undefined) => { if (error) toast.error(error); };
  /** Markets opened before connecting on a ?user= page still have it in their history entries. */
  const followUrl = () => {
    if (session.master) stopWatching();
    report(readCoin());
  };
  /** Closes the menu or sheet on top; a dialog whose send is out stays. */
  function closeSheet() {
    if (menus.close) return menus.close();
    if (!ui.overlay) return (lineLabels.open = ''), accountList.close?.();
    if (!closing.n && !sweep.busy) ui.overlay = null;
  }
  let overlayAt = 0;
  $effect(() => {
    void ui.overlay;
    overlayAt = performance.now();
  });
  const sheetPull = pullSheet(closeSheet, () => !phone.current || menus.open > 0 || Date.now() - menus.closedAt < 100 || performance.now() - overlayAt < 350 || document.documentElement.hasAttribute('data-keyboard'));
  // Counts Backs, so a dialog that stays open watches for the next one.
  let backs = $state(0);
  $effect(() => {
    void backs;
    if (ui.overlay || lineLabels.open) return watchBack(() => (closeSheet(), backs++));
  });
  let undo: ReturnType<typeof setTimeout> | undefined;
  /** On a phone Back closes the open sheet or menu and forward() returns to the market's own entry, so the typed order stays. Then its popstate, or the timer if nothing was ahead, puts the market on screen back in the URL: any other one would be switched to at the next Back. */
  function onHistory() {
    if (undo) return clearTimeout(undo), (undo = undefined), keepUrl();
    // A Back swipe's own touch closes an open menu just before this runs.
    const menu = menus.close || Date.now() - menus.closedAt < 800;
    if (!isTouch() || !(menu || ui.overlay || lineLabels.open || accountList.close)) return followUrl();
    closeSheet();
    history.forward();
    undo = setTimeout(() => ((undo = undefined), keepUrl()), 300);
  }

  /** Null while the retry itself is out. */
  const retries = new Map<string, { timer: ReturnType<typeof setTimeout>; run: () => void } | null>();
  const reopened = new Set<string>();
  function retryList(name: string, tries: number, load: () => unknown) {
    clearTimeout(retries.get(name)?.timer);
    const run = () => (retries.set(name, null), load());
    retries.set(name, { timer: setTimeout(run, reopened.delete(name) ? 0 : Math.min(60_000, 1_000 * 2 ** tries)), run });
  }
  // After an outage the timers can be a minute away, and a market not listed yet can be neither closed nor cancelled. A retry then still out may hang from before: failed, it goes again at once.
  $effect(() => {
    if (socket.state === 'open') untrack(() => [...retries].forEach(([name, r]) => (r ? (clearTimeout(r.timer), r.run()) : reopened.add(name))));
  });
  const listMarkets = (tries = 0): Promise<unknown> =>
    loadMeta()
      .then(() => report(restoreCoin('perp')))
      .catch((e) => {
        if (!tries && !rateLimited(e)) toast.error(`market list failed: ${e.message} (retrying)`);
        else console.warn(`market list retry ${tries} failed`, e);
        retryList('perp', tries, () => listMarkets(tries + 1));
      });
  const listSpot = (force = false, tries = 0): Promise<unknown> =>
    loadSpot(force)
      .catch((e) => {
        if (!tries && !rateLimited(e)) toast.error(`${meta.spotState === 'off' ? 'Spot markets off' : 'Spot list not updated'}: ${e.message}`);
        else console.warn(`spot list retry ${tries} failed`, e);
        retryList('spot', tries, () => listSpot(force, tries + 1));
      })
      .finally(() => report(restoreCoin('spot')));
  const listHip3 = (tries = 0): Promise<unknown> =>
    loadHip3()
      .catch((e) => {
        if (!tries && !rateLimited(e)) toast.error(`${meta.hip3 === 'off' ? 'HIP-3 markets off' : 'HIP-3 list not updated'}: ${e.message}`);
        else console.warn(`HIP-3 list retry ${tries} failed`, e);
        retryList('hip3', tries, () => listHip3(tries + 1));
      })
      .finally(() => report(restoreCoin('hip3')));

  const listPerps = () => (relist(), listMarkets(), listHip3());

  /** The on-screen keyboard's height: --kb lifts the phone's dialogs and Place clear of it, less --below, what sits under the order form's scroller. */
  function trackKeyboard() {
    const vv = window.visualViewport;
    if (!vv) return () => {};
    const set = () => {
      if (vv.scale !== 1) return;
      const kb = innerHeight - vv.height - vv.offsetTop;
      document.documentElement.toggleAttribute('data-keyboard', kb >= 100);
      const scroller = document.querySelector('[data-testid="panel"]')?.closest('.trade-body, .phone');
      const below = scroller ? innerHeight - scroller.getBoundingClientRect().bottom : 0;
      document.documentElement.style.setProperty('--kb', `${kb < 100 ? 0 : kb}px`);
      document.documentElement.style.setProperty('--below', `${below}px`);
      const input = document.activeElement;
      if (kb < 100 || !(scroller instanceof HTMLElement) || !(input instanceof HTMLElement) || !input.matches('input, select, textarea') || !scroller.contains(input)) return;
      const place = scroller.querySelector('[data-testid="panel-submit"]')?.getBoundingClientRect();
      const field = input.getBoundingClientRect();
      const top = Math.max(scroller.getBoundingClientRect().top, vv.offsetTop) + 8;
      const bottom = Math.min(place ? place.top - 8 : Infinity, vv.offsetTop + vv.height);
      if (field.bottom > bottom) scroller.scrollTop += field.bottom - bottom;
      else if (field.top < top) scroller.scrollTop -= top - field.top;
    };
    set();
    vv.addEventListener('resize', set);
    vv.addEventListener('scroll', set);
    document.addEventListener('focusin', set);
    return () => {
      vv.removeEventListener('resize', set);
      vv.removeEventListener('scroll', set);
      document.removeEventListener('focusin', set);
      document.documentElement.removeAttribute('data-keyboard');
    };
  }

  let leaving = $state(false);
  const chasing = () => chases.list.some((c) => c.state !== 'stopped');
  const sending = () => inFlight() || moving.size > 0;
  /** iPhones never show the beforeunload prompt, so work a reload would cut short is asked about here. */
  function reload() {
    // With no connection a reload would leave the browser's error page, which an installed app cannot get out of.
    const go = async () => {
      leaving = true;
      try {
        await fetch('/_app/version.json', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
        location.reload();
        setTimeout(() => (leaving = false), 10_000);
      } catch {
        leaving = false;
        toast.error('No connection, so the app was not reloaded. Prices come back by themselves.', undefined, true);
      }
    };
    if (chasing()) toast.act('info', 'A chase is running. Reloading leaves its order on Hyperliquid at its last price.', 'Reload', go, 'reload');
    else if (sending()) toast.act('info', 'An order is still being sent.', 'Reload', go, 'reload');
    else go();
  }

  let interactive = $state(false);
  onMount(() => {
    queueMicrotask(followUrl);
    interactive = true;
    socket.connect();
    const stops = [startMarketFeeds(), startAccountFeeds(), startHotkeys(), startArmWatch(), startExtremes(), startAgent(), startRecheck(), startWaiting(), trackKeyboard()];
    initSession().catch((e) => toast.error(e.message)).finally(() => { if (!viewAddress()) listsDue = true; });
    const due = setTimeout(() => (listsDue = true), LISTS_MS);
    const wake = () => { if (!document.hidden) socket.wake(); };
    document.addEventListener('visibilitychange', wake);
    addEventListener('online', wake);
    const warm = setTimeout(() => {
      for (const [name, load] of Object.entries(lazy)) {
        if (name === 'linkScan' && !phone.current && !session.linked) continue;
        load(true).catch(() => {});
      }
      if (!noAi()) import('$lib/ui/ai/ChartCoach.svelte').catch(() => {});
    }, 3000);
    const noPinch = (e: Event) => { if (phone.current) e.preventDefault(); };
    document.addEventListener('gesturestart', noPinch);
    // Not :has() in CSS: with it Chrome restyles the whole page for every element added.
    const dialogs = new MutationObserver(() => document.documentElement.toggleAttribute('data-dialog', !!document.querySelector('[role=dialog]')));
    dialogs.observe(document.body, { subtree: true, childList: true });
    const guard = (e: BeforeUnloadEvent) => !leaving && sending() && e.preventDefault();
    addEventListener('beforeunload', guard);
    return () => {
      clearTimeout(due);
      dialogs.disconnect();
      document.removeEventListener('visibilitychange', wake);
      removeEventListener('online', wake);
      clearTimeout(warm);
      retries.forEach((r) => clearTimeout(r?.timer));
      clearTimeout(undo);
      removeEventListener('beforeunload', guard);
      document.removeEventListener('gesturestart', noPinch);
      stops.forEach((stop) => stop());
      socket.close();
    };
  });

  $effect(() => applyDisplay());
  $effect(() => {
    if (updated.current) return untrack(() => toast.sticky('A new version is out.', { label: 'Reload', run: reload }));
  });

  const PORTFOLIO_SIZE = 'trade-ui:portfolio-size';
  /** The Portfolio pop-up's size once dragged. */
  let popup = $state<{ w?: number; h?: number }>({ ...load(PORTFOLIO_SIZE, {}) });
  let corner = [0, 0];
  function grabPopup(e: PointerEvent & { currentTarget: HTMLElement }) {
    if (e.button) return;
    e.preventDefault();
    const { right, bottom } = e.currentTarget.parentElement!.getBoundingClientRect();
    corner = [right - e.clientX, bottom - e.clientY];
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function sizePopup(e: PointerEvent & { currentTarget: HTMLElement }) {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    // It stays centred, so each side moves as far as the pointer.
    const [w, h] = [2 * (e.clientX + corner[0]) - innerWidth, 2 * (e.clientY + corner[1]) - innerHeight].map(Math.round);
    popup = { w: Math.max(440, w), h: Math.max(420, h) };
  }

  function fitSummary(el: HTMLElement) {
    void [settings.display.fs, settings.display.theme, tall];
    const over = (e: Element) => e.scrollWidth > e.clientWidth;
    // A table or a nowrap .wide row can spill into the block's padding without widening the scroller.
    const fits = (px = 0) => (px ? el.style.setProperty('--fs', `${px}px`) : el.style.removeProperty('--fs'), !over(el) && ![...el.querySelectorAll('.wide')].some(over) && ![...el.querySelectorAll('table')].some((t) => t.offsetWidth > t.parentElement!.clientWidth));
    const run = () => {
      if (fits()) return;
      let lo = 8, hi = parseFloat(getComputedStyle(el).getPropertyValue('--fs'));
      while (hi - lo > 0.25) {
        const mid = Math.round((lo + hi) * 2) / 4;
        if (fits(mid)) lo = mid;
        else hi = mid;
      }
      fits(lo);
    };
    let frame = 0;
    const fit = () => (cancelAnimationFrame(frame), (frame = requestAnimationFrame(run)));
    const ro = new ResizeObserver(fit), mo = new MutationObserver(fit);
    ro.observe(el);
    mo.observe(el, { subtree: true, childList: true, characterData: true });
    document.fonts.addEventListener('loadingdone', fit);
    return () => (cancelAnimationFrame(frame), ro.disconnect(), mo.disconnect(), document.fonts.removeEventListener('loadingdone', fit));
  }

  // One socket answers in turn, so a big list sent first holds up the account behind it: the lists wait for the first account frame, or LISTS_MS at most.
  const LISTS_MS = 1500;
  let listsDue = $state(false);
  const accountFirst = $derived(listsDue || inventory.loaded);

  let marketsAsked = false;
  $effect(() => {
    if (!accountFirst || marketsAsked) return;
    marketsAsked = true;
    untrack(listMarkets);
  });

  // Over the socket, not REST at load: REST info weight is capped per IP and the page already spends it on the main list.
  let hip3Asked = false;
  $effect(() => {
    if (socket.state !== 'open' || hip3Asked || !accountFirst) return;
    hip3Asked = true;
    untrack(() => (listHip3(), listSpot()));
  });

  // A warm load shows its cached lists without reading them; a tab that can trade reads them, as an order is signed only from a list read this session.
  $effect(() => {
    if (accountFirst && session.agent && session.holdsSigner && relist()) untrack(listPerps);
  });
  $effect(() => {
    if (accountFirst && session.agent && session.holdsSigner && spotStale()) untrack(() => listSpot(true));
  });
  $effect(() => {
    if (ui.overlay !== 'picker' && ui.overlay !== 'compare') return;
    if (spotOld()) untrack(() => listSpot(true));
    if (listsOld()) untrack(listPerps);
  });
  // A coin can be listed while the tab is open: held or ordered elsewhere, it could not be closed or cancelled here.
  $effect(() => {
    if ([...inventory.positions, ...openOrders.list].some((x) => newPerp(x.coin)) && listsOld(true)) untrack(listPerps);
  });

  const zen = $derived(inZen());
  const dex = $derived(dexOf(market.coin));
  const banner = $derived(!zen && !!dex && !settings.dismissedDexes.includes(dex));
  function dismissDex(e: MouseEvent) {
    (e.currentTarget as HTMLElement).blur();
    settings.dismissedDexes = [...settings.dismissedDexes, dex];
    persist();
  }
  let connected = false;
  $effect(() => {
    const now = !!session.master;
    if (connected && !now) untrack(() => settings.display.zen && setZen(false));
    connected = now;
  });
  function pickTab(e: MouseEvent, tab: 'trade' | 'ai') {
    if (e.detail) (e.currentTarget as HTMLElement).blur();
    ui.panelTab = tab;
    settings.display.minimized.trade = false;
    persist();
  }
  const tab = $derived(settings.display.phoneTab);
  // iOS keeps a field's caret and selection handles on screen when the field is hidden or removed while focused,
  // so a tab switch or a sheet opening or closing lets go of the field first. A sheet closed and reopened at once
  // (the palette arming a command) keeps its field.
  let seen: [unknown, unknown] = [settings.display.phoneTab, ui.overlay];
  $effect.pre(() => {
    if (tab === seen[0] && ui.overlay === seen[1]) return;
    seen = [tab, ui.overlay];
    const el = document.activeElement;
    if (!(el instanceof HTMLElement) || !el.matches('input, textarea, [contenteditable="true"]')) return;
    el.blur();
    getSelection()?.removeAllRanges();
  });
  // The phone chart mounts on its first visit, not with the page, and then stays. Its mount is the page's heaviest task, so at load it waits for the account.
  let phoneChart = $state(false);
  $effect(() => {
    if (tab === 'market' && ui.marketTab === 'chart' && accountFirst) phoneChart = true;
  });
  // Otherwise it is made ahead, hidden, at a moment nobody touches or types, so the first tap on Market finds it ready.
  $effect(() => {
    if (!phone.current || phoneChart || !accountFirst) return;
    const due = performance.now() + 1500;
    let timer: ReturnType<typeof setTimeout>;
    const down = () => clearTimeout(timer);
    const up = () => (down(), (timer = setTimeout(() => (isTyping(document.activeElement) || ui.overlay ? up() : (phoneChart = true)), Math.max(500, due - performance.now()))));
    up();
    const ends = ['touchend', 'touchcancel'] as const;
    addEventListener('touchstart', down, { passive: true });
    for (const end of ends) addEventListener(end, up);
    return () => {
      down();
      removeEventListener('touchstart', down);
      for (const end of ends) removeEventListener(end, up);
    };
  });
  const PHONE_TABS: [PhoneTab, string][] = [['market', 'Market'], ['trade', 'Trade'], ['summary', 'Portfolio'], ['account', 'Account']];
  const SEGMENTS: [typeof ui.marketTab, string][] = [['chart', 'Chart'], ['book', 'Book'], ['trades', 'Trades'], ['funding', 'Funding']];
  let tabTap = -Infinity;
  /** The open Trade or Market tab, tapped again at the top, goes to the lists; any other tap goes to the top. */
  function pickPhoneTab(e: MouseEvent, t: PhoneTab) {
    if (e.detail) (e.currentTarget as HTMLElement).blur();
    const page = document.querySelector('[data-testid="phone"]'), quick = e.timeStamp - tabTap < 350;
    tabTap = e.timeStamp;
    if (t === tab) {
      if (quick) return;
      if (page && page.scrollTop <= 2 && (t === 'trade' || t === 'market')) {
        listJump.at = e.timeStamp;
        return page.querySelector('[data-testid="phone-positions"]')?.scrollIntoView({ block: 'start', behavior: 'instant' });
      }
    }
    settings.display.phoneTab = t;
    page?.scrollTo({ top: 0 });
    persist();
  }

  const CHART_MIN = 320, TOP_MIN = 320, BOTTOM_MIN = 140, SUMMARY_MIN = 140, TALL_PANEL_MIN = 240;
  const DESKTOP_RESERVE = 0.2, DEFAULT_BOOK = 240;
  let gridW = $state(0), gridH = $state(0), vh = $state(0), marketBandH = $state(0);
  let sidebarH = $state(0), sidebarTradeH = $state(0), phoneH = $state(0);
  const quickCoins = $derived(topChips());
  /** Wider, the top bar has the room to show the same row. */
  const slim = new MediaQuery('max-width: 599px');
  const quickRow = $derived(!zen && quickCoins.length > 0);
  const ticketH = $derived(180 + 33 * settings.display.fs);
  // Its bars and three rows a side, which grow with the text.
  const tallBookMin = $derived(Math.ceil(14.5 * settings.display.fs));
  const portrait = new MediaQuery('max-aspect-ratio: 3/4');
  const tallScreen = $derived(!phone.current && portrait.current && vh >= 1440);
  const defaultTallBottom = $derived(Math.round(vh * 0.2));
  const tall = $derived(tallScreen && !zen && gridH >= ticketH + 120 + SUMMARY_MIN + defaultTallBottom);
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));
  // Measured on every window resize, so a size saved on a wider screen shrinks to fit without being overwritten.
  function fit(l: Layout): Layout & { phone: number } {
    const cols = gridW ? gridW - 2 - CHART_MIN : Infinity;
    const widths = (book: number, panel: number) => {
      const p = clamp(panel, PANEL_MIN, cols - BOOK_MIN);
      return [clamp(book, BOOK_MIN, cols - p), p];
    };
    const defaultSide = Math.max(DEFAULT_BOOK + PANEL_MIN, Math.ceil((gridW - 2) * DESKTOP_RESERVE));
    const defaultBook = Math.round(defaultSide * DEFAULT_BOOK / (DEFAULT_BOOK + PANEL_MIN));
    const [book, panel] = widths(l.book || defaultBook, l.panel || defaultSide - defaultBook);
    // Tall portrait stacks the book above the ticket in one column, so only that column's width is kept.
    const tallPanel = clamp(l.tallPanel || Math.max(PANEL_MIN, Math.round(gridW * 0.25)), TALL_PANEL_MIN, cols);
    const rows = gridH ? gridH - (tall ? marketBandH + 3 : 2) - Math.max(TOP_MIN, ticketH) : Infinity;
    const defaultTallSummary = Math.min(Math.round(vh * 0.18), rows - tallBookMin - defaultTallBottom);
    const tallMid = tall ? clamp(l.tallMid || defaultTallSummary, SUMMARY_MIN, rows - BOTTOM_MIN) : l.tallMid;
    const tallBottom = tall ? clamp(l.tallBottom || defaultTallBottom, BOTTOM_MIN, rows - tallMid) : l.tallBottom;
    const bottom = clamp(l.bottom || Math.ceil((gridH - 1) * DESKTOP_RESERVE), BOTTOM_MIN, gridH ? gridH - 1 - TOP_MIN : Infinity);
    const sidebarMin = Math.min(SUMMARY_MIN, sidebarH / 2);
    const sidebarTrade = sidebarH ? Math.floor(clamp(l.sidebarTrade || sidebarTradeH, sidebarMin, sidebarH - sidebarMin)) : l.sidebarTrade;
    const phoneReserve = phoneH < 400 ? 0 : Math.min(160, phoneH * 0.22);
    // The phone chart is fixed at its largest, leaving the account tabs and a first row below; nothing resizes it.
    // Under 240px its own bars leave no candles, so a phone held sideways scrolls to those tabs instead.
    const phone = phoneH ? Math.floor(Math.max(Math.min(300, Math.max(240, phoneH * 0.55)), phoneH - phoneReserve)) : 0;
    return { panel, book, bottom, sidebarTrade, phone, tallPanel, tallMid, tallBottom };
  }
  const lay = $derived(fit(settings.display.layout));
  const K = $derived(tall ? ({ book: 'book', panel: 'tallPanel', bottom: 'tallBottom' } as const) : ({ book: 'book', panel: 'panel', bottom: 'bottom' } as const));
  const bottomH = $derived(settings.display.minimized.positions ? 34 : lay[K.bottom]);
  const min = $derived(settings.display.minimized);
  const summaryH = $derived(min.account ? 34 : lay.tallMid);
  const zenOpen = $derived(settings.display.zenOpen);
  const shown = $derived({ book: !zen || zenOpen.book, panel: !zen || zenOpen.order, account: !zen || zenOpen.positions });
  const top = $derived(['chart', ...(shown.book ? ['book'] : []), ...(shown.panel ? ['panel'] : [])]);
  const areas = $derived(tall ? "'summary summary' 'market-band market-band' 'chart book' 'chart panel' 'account account'" : [top, ...(shown.account ? [top.map((a) => (a === 'panel' && !zen ? a : 'account'))] : [])].map((r) => `'${r.join(' ')}'`).join(' '));
  const panelW = $derived(tall ? (min.book && min.trade ? 28 : lay.tallPanel) : min.trade ? 28 : lay[K.panel]);
  const columns = $derived(tall ? `minmax(0, 1fr) ${panelW}px` : top.map((a, i) => (i === 0 ? 'minmax(0, 1fr)' : `${a === 'chart' ? 28 : a === 'book' ? (min.book ? 28 : lay[K.book]) : panelW}px`)).join(' '));
  let from = DEFAULTS.display.layout;
  const begin = () => (from = lay);
  function resize(patch: Partial<Layout>) {
    const next = fit({ ...lay, ...patch });
    for (const k of Object.keys(patch) as (keyof Layout)[]) settings.display.layout[k] = next[k];
  }
  function split(d: number) {
    const { book: b, panel: p } = K;
    const panel = clamp(from[p] - d, PANEL_MIN, from[p] + from[b] - BOOK_MIN);
    resize({ [p]: panel, [b]: from[b] + from[p] - panel });
  }
  function reset(k: keyof Layout) {
    settings.display.layout[k] = DEFAULTS.display.layout[k];
    persist();
  }

  $effect(() => {
    if ((ui.overlay !== 'leverage' && ui.overlay !== 'margin') || !meta.loaded || (meta.byName.has(market.coin) && !isSpot(market.coin))) return;
    ui.overlay = null;
    toast.error(`${market.coin} is not in the perp market list`);
  });
  const m = $derived(modal());
  const editing = $derived(m?.kind === 'editOrder' ? openOrders.list.find((o) => o.oid === m.oid && listed(o.coin)) : undefined);
  // The modal unmounts with its order before its own close runs, and a spot order never mounts it; either would leave hotkeys blocked.
  $effect(() => {
    if (m?.kind !== 'editOrder' || editing) return;
    // A moved order can leave the feed under its old id before its own answer.
    if (moving.get(m.oid)?.late !== false) enter.held = true;
    ui.overlay = null;
  });
  const tabContext = $derived(market.ctx ?? meta.ctxs.get(market.coin));
  const tabPrice = $derived(tabContext && Number.isFinite(tabContext.markPx) && tabContext.markPx > 0 ? fmtPx(tabContext.markPx, meta.byName.get(market.coin)?.szDecimals, isSpot(market.coin)) : '');
  const tabTicker = $derived(market.coin.includes(':') ? `${market.coin.split(':')[1]} (${market.coin.split(':')[0]})` : nameOf(market.coin));
  // Into the title's own text node: replacing it, as document.title does, makes Chrome restyle the whole page through the :has() rules.
  $effect(() => {
    const title = `${tabPrice ? `${tabPrice} | ` : ''}${tabTicker} | Get Liquidated`;
    const text = document.querySelector('title')?.firstChild as Text | null | undefined;
    if (text) text.data = title;
    else document.title = title;
  });
</script>

<svelte:head><title>Get Liquidated</title></svelte:head>

<svelte:window onpopstate={onHistory} onhashchange={takeLink} onkeydown={tabStops} onpointerdowncapture={notePress} onmousedowncapture={noFocus} bind:innerHeight={vh} />

{#snippet hip3Notice()}
  {#if banner}
    <p class="hip3" data-testid="hip3-banner">
      <span>Deployed by {dex}, independently of Hyperliquid; liquidity may be thin.</span>
      <button aria-label="Dismiss for {dex}" data-testid="hip3-banner-dismiss" onclick={dismissDex}>✕</button>
    </p>
  {/if}
{/snippet}

<div class="app" inert={!interactive} class:zen class:banner={banner && !tall} data-zen={zen} data-testid="app" {@attach sheetPull} style:--toast-bottom={tall ? `${Math.max(0, gridH - summaryH) + 32 + 3 * settings.display.fs}px` : null} style:--toast-top={tall ? '8px' : null}>
  <TopBar portrait={tall}>
  {#snippet children(header, pinnedMarkets, marketSummary)}
  <div class="topbar">{@render header()}</div>
  {#if !tall}{@render hip3Notice()}{/if}
  {#if zen}
    <ZenStrip />
  {/if}
  {#if phone.current}
    <main class="phone" data-testid="phone" data-tab={tab} bind:clientHeight={phoneH} {@attach (page) => (void tab, holdEnd(page))}>
      <!-- The chart stays mounted, hidden, on other tabs and segments, so coming back keeps its pan/zoom without a rebuild or a candle refetch. -->
      <section class="market" class:full={settings.display.minimized.positions} data-testid="phone-market" style:flex-basis={!min.positions && phoneH ? `${lay.phone}px` : null} hidden={tab !== 'market'}>
        <nav class="side-tabs ui-tabs segments">
          {#each SEGMENTS as [id, label] (id)}
            <button class="ui-tab" class:on={ui.marketTab === id} aria-pressed={ui.marketTab === id} data-testid="market-seg-{id}" onclick={(e) => ((ui.marketTab = id), e.detail && e.currentTarget.blur())}>{label}</button>
          {/each}
        </nav>
        <div class="pane" hidden={ui.marketTab !== 'chart'}>{#if phoneChart}<Chart />{/if}</div>
        {#if tab === 'market' && ui.marketTab !== 'chart'}{#key ui.marketTab}<div class="pane" class:scrolls={ui.marketTab !== 'funding'}>{#if ui.marketTab === 'book'}<OrderBook totals onpick={() => { settings.display.phoneTab = 'trade'; persist(); }} />{:else if ui.marketTab === 'funding'}<MarketFunding />{:else}<Trades />{/if}</div>{/key}{/if}
      </section>
      {#if tab === 'market'}<section class="positions" data-testid="phone-positions" class:minimized={settings.display.minimized.positions}><AccountTabs /></section>{/if}
      {#if tab === 'summary'}<section class="summary-tab" data-testid="phone-summary">{#await lazy.summary() then Summary}{#key viewAddress()}<Summary />{/key}{:catch}{/await}</section>{/if}
      {#if tab === 'account'}
        <section class="me" data-testid="phone-account"><Connection />{#if viewAddress()}<div class="tables"><Account /><Positions totalsOnly /><div class="devices"><Devices /></div></div>{/if}<StatusBar /></section>
      {/if}
      <!-- One panel stays mounted on every tab: its coin-switch clear and typed scale/chase/TP-SL text live in the component. -->
      <div class="mobile-trade" class:shown={tab === 'trade'}>
        <section class="trade-form">{#if quickRow && tab === 'trade' && slim.current}<QuickMarkets coins={quickCoins} />{/if}<OrderPanel shown={tab === 'trade'} /></section>
        {#if tab === 'trade'}<section class="trade-book"><OrderBook rowRange={[7, MAX_ROWS]} /></section>{/if}
      </div>
      {#if tab === 'trade'}<section class="positions" data-testid="phone-positions" class:minimized={settings.display.minimized.positions}><AccountTabs /></section>{/if}
    </main>
    <nav class="tabbar ui-tabs" data-testid="phone-tabs">
      {#each PHONE_TABS as [id, label] (id)}
        <button class="ui-tab" class:on={tab === id} aria-pressed={tab === id} data-testid="phone-tab-{id}" onclick={(e) => pickPhoneTab(e, id)}>
          {label}
        </button>
      {/each}
    </nav>
  {:else}
    <main
      class="grid" class:tall bind:clientWidth={gridW} bind:clientHeight={gridH}
      style:grid-template-columns={columns} style:grid-template-rows={tall ? `${summaryH}px auto ${min.book ? 'auto minmax(0, 1fr)' : `minmax(${tallBookMin}px, 1fr) minmax(0, auto)`} ${bottomH}px` : shown.account ? `minmax(0, 1fr) ${gridH ? `${bottomH}px` : `max(${BOTTOM_MIN}px, ${DESKTOP_RESERVE * 100}%)`}` : 'minmax(0, 1fr)'} style:grid-template-areas={areas}
    >
      {#if tall}<div class="market-band" bind:offsetHeight={marketBandH}>
        {@render pinnedMarkets()}
        {@render hip3Notice()}
        {@render marketSummary()}
      </div>{/if}
      <section class="chart" data-testid="charts"><Chart /></section>
      <section class="book" class:shut={!shown.book}>{#if shown.book}<BookTabs flat={tall && !min.trade} />{/if}</section>
      <section class="panel" class:shut={!shown.panel} class:folded={settings.display.minimized.trade} class:flat={tall && !min.book} bind:clientHeight={sidebarH}>
        <div class="trade-section" class:minimized={settings.display.minimized.trade} bind:clientHeight={sidebarTradeH} style:flex={!tall && !min.trade && settings.display.layout.sidebarTrade ? `0 0 ${lay.sidebarTrade}px` : null}>
        <nav class="side-tabs ui-tabs">
          {#if !settings.display.minimized.trade}
          <button class="ui-tab" class:on={true} aria-pressed="true" data-testid="side-tab-trade" onclick={(e) => pickTab(e, 'trade')}>Trade</button>
          {/if}
          <button class="minimize" data-testid="minimize-trade" aria-label={`${settings.display.minimized.trade ? 'Expand' : 'Minimize'} ${tall ? 'trade' : 'trade and account'}`} aria-expanded={!settings.display.minimized.trade} onclick={() => { settings.display.minimized.trade = !settings.display.minimized.trade; persist(); }}>{settings.display.minimized.trade ? '+' : '−'}{#if settings.display.minimized.trade}<span class="fold-label">Trade</span>{/if}</button>
        </nav>
        <div class="trade-body" hidden={settings.display.minimized.trade}>
        <OrderPanel shown={shown.panel && !min.trade} />
        </div></div>
        <div class="account-summary" class:minimized={tall && settings.display.minimized.account} hidden={settings.display.minimized.trade && !tall}>
          {#if tall}<button class="account-heading" data-testid="minimize-account" aria-expanded={!settings.display.minimized.account} onclick={() => { settings.display.minimized.account = !settings.display.minimized.account; persist(); }}><span>Account</span><span>{settings.display.minimized.account ? '+' : '−'}</span></button>{:else}<div class="account-heading">Account</div>{/if}
          <div class="summary-body" hidden={tall && settings.display.minimized.account} {@attach fitSummary}><Account />{#if viewAddress() && isSpot(market.coin)}<Positions totalsOnly />{/if}</div>
        </div>
        {#if !tall && !min.trade}<Divider axis="y" label="Resize trade and account" value={lay.sidebarTrade} style="top: {sidebarTradeH - 3}px; right: 0" start={begin} move={(d) => resize({ sidebarTrade: from.sidebarTrade + d })} end={persist} reset={() => reset('sidebarTrade')} />{/if}
      </section>
      <section class="account" class:shut={!shown.account}><AccountTabs /></section>
      {#if !zen}
        {@const band = tall ? `top: ${summaryH + marketBandH + 2}px; bottom: ${bottomH + 1}px; ` : 'top: 0; '}
        {#if !tall && !settings.display.minimized.book}<Divider axis="x" label="Resize order book" value={lay[K.book]} style="right: {lay[K.book] + panelW - 2}px; bottom: {bottomH + 1}px; {band}" start={begin} move={(d) => resize({ [K.book]: from[K.book] - d })} end={persist} reset={() => reset(K.book)} />{/if}
        {#if panelW > 28}<Divider axis="x" label="Resize order book and order panel" value={lay[K.panel]} style="{band}right: {panelW - 3}px" start={begin} move={tall ? (d) => resize({ tallPanel: from.tallPanel - d }) : split} end={persist} reset={() => reset(K.panel)} />{/if}
        {#if !settings.display.minimized.positions}<Divider axis="y" label="Resize account tabs" value={lay[K.bottom]} style="bottom: {lay[K.bottom] - 3}px; right: {tall ? 0 : panelW + 1}px" start={begin} move={(d) => resize({ [K.bottom]: from[K.bottom] - d })} end={persist} reset={() => reset(K.bottom)} />{/if}
        {#if tall && !min.account}<Divider axis="y" label="Resize account summary" value={lay.tallMid} style="top: {summaryH - 3}px; right: 0" start={begin} move={(d) => resize({ tallMid: from.tallMid + d })} end={persist} reset={() => reset('tallMid')} />{/if}
      {/if}
    </main>
  {/if}
  {/snippet}
  </TopBar>
  {#if !phone.current && !zen}<StatusBar />{/if}
  {#if !ui.chartFull}<Toasts />{/if}
  <HelpTip />
  <PullReload {reload} busy={leaving} />
  {#if !ui.chartFull && (ui.overlay === 'picker' || ui.overlay === 'compare')}<MarketPicker compare={ui.overlay === 'compare'} />{/if}
  {#if ui.overlay === 'interval'}<IntervalPicker />{/if}
  {#if ui.overlay === 'quick'}<QuickPicker />{/if}
  {#if ui.overlay === 'marketFunding'}
    <dialog class="data-dialog funding" aria-label="{nameOf(market.coin)} funding history"
      {@attach (dialog) => { dialog.showModal(); return () => dialog.close(); }}
      onkeydown={(e) => { if (e.key === 'Escape') e.stopPropagation(); }}
      onclose={() => { if (ui.overlay === 'marketFunding') ui.overlay = null; }}>
      <header><strong>{nameOf(market.coin)} Funding History</strong><button class="ui-tab" aria-label="Close funding history" onclick={(e) => e.currentTarget.closest('dialog')?.close()}>✕</button></header>
      <MarketFunding />
    </dialog>
  {/if}
  {#if ui.overlay === 'summary'}{#await lazy.summary() then Summary}
    <dialog class="data-dialog portfolio" aria-label="Portfolio" style:--w={popup.w ? `${popup.w}px` : null} style:--h={popup.h ? `${popup.h}px` : null}
      {@attach (dialog) => { dialog.showModal(); return () => dialog.close(); }}
      onkeydown={(e) => { if (e.key === 'Escape') e.stopPropagation(); }}
      onclose={() => { if (ui.overlay === 'summary') ui.overlay = null; }}>
      <header><strong>Portfolio</strong><button class="ui-tab" aria-label="Close portfolio" onclick={(e) => e.currentTarget.closest('dialog')?.close()}>✕</button></header>
      {#key viewAddress()}<Summary />{/key}
      <span class="grip" role="presentation" data-testid="portfolio-grip" title="Drag to resize, double-click to reset"
        onpointerdown={grabPopup} onpointermove={sizePopup} onlostpointercapture={() => save(PORTFOLIO_SIZE, popup)} ondblclick={() => save(PORTFOLIO_SIZE, (popup = {}))}></span>
    </dialog>
  {:catch}{/await}{/if}
  {#if ui.overlay === 'help'}{#await lazy.help() then Help}<Help activate={activateAction} />{:catch}{/await}{/if}
  {#if ui.overlay === 'migration'}{#await lazy.migration() then Migration}<Migration />{:catch}{/await}{/if}
  {#if ui.overlay === 'settings'}{#await lazy.settings() then Settings}<Settings />{:catch}{/await}{/if}
  {#if ui.overlay === 'leverage' && listed(market.coin) && !isSpot(market.coin)}<LeverageModal />{/if}
  {#if ui.overlay === 'margin' && listed(market.coin) && !isSpot(market.coin)}<MarginModal />{/if}
  {#if m?.kind === 'leverage' && listed(m.coin)}<LeverageModal coin={m.coin} />{/if}
  {#if m?.kind === 'isoMargin' && listed(m.coin)}<AdjustMarginModal coin={m.coin} />{/if}
  {#if m?.kind === 'positionTpsl' && listed(m.coin)}<PositionTpslModal coin={m.coin} focus={m.focus} tp={m.tp} sl={m.sl} />{/if}
  {#if m?.kind === 'close' && listed(m.coin)}<CloseModal coin={m.coin} limit={m.limit} pick={m.pick} pct={m.pct} px={m.px} sent={m.sent} />{/if}
  {#if m?.kind === 'reverse' && listed(m.coin)}<ReverseModal coin={m.coin} />{/if}
  {#if m?.kind === 'trailing' && listed(m.coin)}<TrailingModal coin={m.coin} />{/if}
  {#if editing}<EditOrderModal order={editing} />{/if}
  {#if ui.overlay === 'link'}{#await lazy.link() then LinkModal}<LinkModal />{:catch}{/await}{/if}
  {#if ui.overlay === 'linkScan'}{#await lazy.linkScan() then LinkScan}<LinkScan onlink={showLink} />{:catch}{/await}{/if}
  {#if ui.overlay === 'sweep'}<Sweep />{/if}
  {#if ui.overlay === 'copilot' && phone.current}<CopilotSheet />{/if}
  {#if ui.overlay === 'aiConnect'}{#await lazy.aiConnect() then AiConnectModal}<AiConnectModal />{:catch}{/await}{/if}
  {#if ui.overlay === 'linkImport'}{#await lazy.linkImport() then LinkImport}{#key linkBlob}<LinkImport blob={linkBlob} />{/key}{:catch}{/await}{/if}
</div>

<style>
  .data-dialog { width: min(680px, calc(100vw - 24px)); max-height: calc(100dvh - 24px); padding: 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); color: var(--text); }
  .data-dialog::backdrop { background: #0009; }
  .data-dialog > header { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 0 8px 6px; }
  .funding { display: grid; grid-template-rows: auto minmax(0, 1fr); width: min(max(80vw, 680px), calc(100vw - 24px)); height: 80dvh; padding: 0; overflow: hidden; }
  .funding > header { padding: 6px 12px 2px; }
  .portfolio { display: flex; flex-direction: column; min-width: min(440px, 100vw - 24px); min-height: min(420px, 100dvh - 24px); width: min(var(--w, max(680px, min(84vw, 1200px))), calc(100vw - 24px)); height: min(var(--h, max(600px, min(84dvh, 860px))), calc(100dvh - 24px)); padding: 0; overflow: hidden; }
  .portfolio > header { padding: 10px 12px 2px; }
  .portfolio > :global(.summary) { flex: 1; min-height: 0; overflow: auto; }
  .grip { position: absolute; right: 0; bottom: 0; width: 16px; height: 16px; cursor: nwse-resize; touch-action: none; border: solid var(--dim); border-width: 0 1px 1px 0; border-bottom-right-radius: var(--radius); opacity: 0.5; }
  .grip:hover { opacity: 1; }
  @media (pointer: coarse) { .grip::after { content: ''; position: absolute; inset: -14px 0 0 -14px; } }
  .app {
    display: grid; grid-template-rows: auto 1fr auto; grid-template-columns: minmax(0, 1fr); height: 100vh;
    padding: 0 env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  }
  .grid {
    display: grid; gap: 1px; background: var(--gutter); min-height: 0; position: relative;
  }
  .app.banner { grid-template-rows: auto auto 1fr auto; }
  /* The prerendered page holds the desktop grid; a phone swaps it for its own layout once the app starts. */
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) { .app[inert] > main, .app[inert] > :global(footer) { visibility: hidden; } }
  .hip3 { display: flex; gap: 8px; align-items: center; justify-content: space-between; margin: 0; padding: 3px 12px; border-bottom: 1px solid var(--line); color: var(--warn); font-size: max(8px, calc(var(--fs) * 0.917)); }
  .hip3 button { background: none; color: var(--dim); padding: 0 4px; }
  section { background: var(--panel); min-width: 0; min-height: 0; overflow: auto; }
  .market-band { grid-area: market-band; min-width: 0; background: var(--panel); }
  .chart { grid-area: chart; overflow: hidden; }
  .book { grid-area: book; display: flex; flex-direction: column; }
  .panel { grid-area: panel; position: relative; display: flex; flex-direction: column; overflow: hidden; }
  .trade-section { display: flex; flex-direction: column; min-height: 0; flex: 0 1 auto; }
  .trade-section.minimized { flex: 1; }
  .minimized .side-tabs { z-index: 6; flex: 1; min-height: 0; border-bottom: 0; }
  .trade-body { min-height: 0; overflow: auto; scroll-padding-bottom: calc(max(32px, var(--fs) * 2.4) + 20px); }
  .trade-body[hidden], .summary-body[hidden], .account-summary[hidden] { display: none; }
  .account-summary { flex: 1 1 0; min-height: min(140px, 50%); display: flex; flex-direction: column; border-top: 1px solid var(--line); }
  .account-summary.minimized { flex: none; min-height: 34px; }
  .account-heading { display: flex; justify-content: space-between; width: 100%; background: none; color: var(--dim); padding: 8px 10px; text-align: left; }
  .summary-body { overflow: auto; min-height: 0; scrollbar-gutter: stable; }
  .summary-body :global(.account-block) { border-top: 0; padding-top: 4px; }
  .summary-body :global(.account-block > h4:first-child) { display: none; }
  .minimize { margin-left: auto; }
  .grid.tall > .panel:not(.shut) { display: contents; }
  .tall .trade-section { grid-area: panel; background: var(--panel); overflow: hidden; }
  .tall .account-summary { grid-area: summary; background: var(--panel); border-top: 0; min-height: 0; }
  .tall .summary-body { flex: 1 1 0; }
  .folded .minimize { display: flex; flex-direction: column; align-items: center; gap: 4px; width: 100%; margin: 0; padding: 7px 2px; border-bottom: 0; }
  .fold-label { writing-mode: vertical-rl; white-space: nowrap; }
  .flat .minimize { flex-direction: row-reverse; padding: 5px 8px; }
  .flat .fold-label { writing-mode: horizontal-tb; }

  .account { grid-area: account; }
  .side-tabs { display: flex; position: sticky; top: 0; z-index: 1; background: var(--panel); border-bottom: 1px solid var(--line); }
  .side-tabs button { padding: 5px 8px; }
  .segments { z-index: 8; }
  .segments button { flex: 1; }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) { .app { height: 100dvh; padding-bottom: 0; } .topbar { position: relative; } }
  @media (max-height: 500px) { :global(html[data-keyboard]) .topbar:not(:has(:global([data-testid='account-list']))) { height: 0; overflow: hidden; visibility: hidden; } }
  @media (min-width: 600px) and (max-width: 900px) and (max-height: 500px), (pointer: coarse) and (max-height: 500px) { .topbar { display: flex; flex-wrap: wrap; align-items: stretch; padding-top: env(safe-area-inset-top); background: var(--panel); } }
  .phone::after { content: ''; flex: none; height: var(--hold, 0px); margin-top: -1px; background: var(--panel); }
  .phone { display: flex; flex-direction: column; gap: 1px; min-height: 0; overflow-y: auto; background: var(--gutter); }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    :global(html) { touch-action: pan-x pan-y; }
    .phone { scroll-padding-bottom: calc(var(--ctl) + 20px + max(0px, var(--kb, 0px) - var(--below, 0px))); scrollbar-width: none; }
    .phone::-webkit-scrollbar { display: none; }
  }
  .market { position: relative; flex: 0 0 clamp(300px, 62%, 600px); min-height: 0; display: flex; flex-direction: column; overflow: visible; }
  .market.full { flex: 1 1 0; }
  .market.full + .positions { flex: none; min-height: 0; }
  @media (pointer: coarse) and (max-height: 500px) { .market:not(.full) { flex-basis: max(160px, 100%); } .app:has(.market.full:not([hidden])) > :is(.topbar, .tabbar) { height: 0; padding: 0; border: 0; overflow: hidden; } }
  .market .pane { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
  .market .pane.scrolls { overflow-y: auto; }
  .market[hidden], .market .pane[hidden] { display: none; }
  .positions { flex: 1 0 auto; display: flex; flex-direction: column; min-height: 220px; background: var(--panel); }
  .positions.minimized { min-height: 34px; }
  .positions :global(.tabs) { flex: 1 0 auto; height: auto; }
  .positions :global(.body) { flex: 1 0 auto; }
  .mobile-trade:not(.shown) { display: none; }
  /* A scroll container here would catch Place's sticky, and it never scrolls itself. */
  .trade-form { overflow: clip visible; }
  .mobile-trade { flex: none; display: grid; grid-template-columns: minmax(0, 58fr) minmax(0, 42fr); gap: 1px; }
  .trade-book { display: flex; flex-direction: column; contain: size; overflow: hidden; }
  .me, .summary-tab { flex: 1 0 auto; }
  .summary-tab { display: grid; grid-template-columns: minmax(0, 1fr); }
  /* One column on a folded phone, two packed ones where they fit. The gaps are padding, as Safari carries a margin over to the next column. */
  .tables { columns: 2 max(280px, calc(var(--fs) * 22.5)); column-gap: 16px; }
  .tables :global(:is(.account-block, .rows, .detail-groups)) { display: contents; }
  .tables :global(:is(.account-block section, .account-summary)), .devices { break-inside: avoid; padding-bottom: 12px; }
  /* Kept together, so what you own stays on the left, down to the yield on it. */
  .tables :global(.account-block section:not([aria-label='Idle-asset yield'], [aria-label='Idle-asset yield'] ~ *)) { break-after: avoid; }
  .tables :global(.account-summary) { padding: 0 0 12px; }
  .devices { padding: 0 8px 12px; }
  .devices :global([data-tone]) { margin-inline: -8px; }
  .tabbar { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); padding-bottom: env(safe-area-inset-bottom); background: var(--panel); border-top: 1px solid var(--line); }
  .tabbar button { height: 48px; padding-inline: 0; font-size: min(1em, 4.4vw); }
  .app.zen { height: 100dvh; padding-bottom: env(safe-area-inset-bottom); }
  .zen > .topbar, .zen > :global(footer), .grid > .shut { display: none; }
</style>
