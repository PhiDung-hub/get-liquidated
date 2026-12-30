<script module lang="ts">
  let active: ((viaKey: boolean) => Promise<void>) | undefined;
  /** The Place button's path for the Enter key: the same build, checks and send, without the wallet prompts. */
  export const placeTicket = () => (active ? active(true) : Promise.reject(new Error('order panel not open')));
  export const ticketOpen = () => !!active;

  // Typed text lives here, not in the instance, so a resize across the phone breakpoint (which mounts the other layout's panel) keeps it.
  let sizeText = $state('');
  let scaleFrom = $state('');
  let scaleTo = $state('');
  let scaleSeeded = false;
  /** Wallet requests a ticket's button has open: a resize that mounts the other layout's panel does not end them. */
  let asking = 0;
  let capOn = $state(false);
  let capText = $state('');
  let capFor = '';
  /** What Enter would send beyond `ticket`: the scale range and the chase distance. */
  export const ticketText = () => [scaleFrom, scaleTo, capOn, capText];
  /** TP/SL was on when a type without its box took it off: it comes back with the box. */
  let hidTpsl = false;
  const legs = $state({ tp: { unit: '%' as '%' | '$', text: '', from: '', basis: '', typed: '', typedIn: '', on: '', sz: 0, edit: '' }, sl: { unit: '%' as '%' | '$', text: '', from: '', basis: '', typed: '', typedIn: '', on: '', sz: 0, edit: '' } });
  /** Prices put in the ticket as prices stay, also one equal to what a Gain or Loss had worked out. */
  export const pinExits = () => void (legs.tp.typed = legs.sl.typed = '');
</script>

<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { market } from '$lib/market/market.svelte';
  import { isolatedOnly, isSpot, listed, meta, nameOf, quoteOf, symOf } from '$lib/market/meta.svelte';
  import { bbo, watchBbo } from '$lib/market/book.svelte';
  import { assetData } from '$lib/account/assetData.svelte';
  import { balanceOf, freeOf, inventory, modeOf, positionOf } from '$lib/account/inventory.svelte';
  import { RELINK, session, connectWallet, enableTrading, viewAddress } from '$lib/session/session.svelte';
  import { persist, settings, type Sizing } from '$lib/settings/settings.svelte';
  import { convertSize, estFill, marketBuyPx, midPx, maxSize, refPx, resolveSize, ticketSizing } from '$lib/orders/size';
  import type { Draft } from '$lib/orders/market';
  import { bestPx, limitDraft } from '$lib/orders/limit';
  import { optPx } from '$lib/orders/tpsl';
  import { scaleAvg, scaleDrafts, scaleRange } from '$lib/orders/scale';
  import { isTrigger } from '$lib/orders/trigger';
  import { ticketDrafts, withExits } from '$lib/orders/entry';
  import { arm } from '$lib/orders/waiting.svelte';
  import { ALL_INTERVALS, ivGroup, ivLabel, type Interval } from '$lib/market/candles';
  import { assertFree, assertPositionsLoaded, minLabel, overRoom, place, precheck, quoteIn, enteredBare, readable, reduceNeeds, underMin } from '$lib/orders/execute';
  import { startChase, capFromPct } from '$lib/orders/chase.svelte';
  import type { Grouping, Tif } from '$lib/exchange/actions';
  import { MIN_NOTIONAL, cutDecimals, cutPx, cutSz, roundPx, roundSz } from '$lib/signing/wire';
  import { fmtCompact, fmtIn, fmtNum, fmtPx, fmtSz } from '$lib/util/format';
  import { autoPx, placing, ticket, type TicketKind } from '$lib/orders/ticket.svelte';
  import { toast } from '$lib/ui/toast.svelte';
  import { openSettings, ui } from '$lib/ui/state.svelte';
  import { listJump, phone, pressedOn } from '$lib/ui/touch';
  import Menu from './Menu.svelte';
  import Field from './Field.svelte';
  import SideToggle from './SideToggle.svelte';
  import TypeTabs from './TypeTabs.svelte';
  import SizeSlider from './SizeSlider.svelte';
  import InfoRows from './InfoRows.svelte';

  let { shown = true }: { shown?: boolean } = $props();

  type Leg = 'tp' | 'sl';
  const TIFS = [
    { value: 'Gtc', label: 'GTC', testid: 'panel-tif-gtc', description: 'Good till cancelled: the rest stays open.' },
    { value: 'Ioc', label: 'IOC', testid: 'panel-tif-ioc', description: 'Immediate or cancel: what does not fill at once is cancelled.' },
    { value: 'Alo', label: 'ALO', testid: 'panel-tif-alo', description: 'Post-only: cancelled if it would fill at once.' }
  ];
  const tifHelpId = $props.id();
  let tifHelpOpen = $state(false);
  const selectedTif = $derived(TIFS.find((option) => option.value === (isTrigger(ticket.kind) ? 'Gtc' : ticket.tif)) ?? TIFS[0]);
  const LABEL = { connect: 'Connect', enable: 'Enable Trading', relink: 'Link again', readonly: 'Read-only', ready: 'Place Order' } as const;

  const coin = $derived(market.coin);
  const szDecimals = $derived(meta.byName.get(coin)?.szDecimals);
  const szDec = $derived(szDecimals ?? 0);
  const quote = $derived(quoteOf(coin));
  const spot = $derived(isSpot(coin));
  const asset = $derived(meta.byName.get(coin));
  const base = $derived(asset?.base ?? symOf(coin));
  const lev = $derived(assetData.coin === coin ? assetData.leverage : null);
  const pos = $derived(positionOf(coin));
  // On spot: the free quote to buy with, the free base to sell.
  const heldLoading = $derived(!!session.master && !inventory.spotLoaded);
  const avail = $derived(spot ? freeOf(ticket.isBuy ? quote : base) : assetData.coin === coin ? assetData.availableToTrade[ticket.isBuy ? 0 : 1] : 0);
  const unit = $derived(settings.panel.sizeUnit);
  const kind = $derived(ticket.kind);
  const priced = $derived(kind === 'limit' || kind === 'stopLimit' || kind === 'takeLimit' || kind === 'candle');
  /** Priced for a later moment, so today's mid is no suggestion. */
  const later = $derived(kind === 'stopLimit' || kind === 'candle');
  const showTif = $derived(priced || kind === 'scale');
  $effect(() => { if (!showTif) tifHelpOpen = false; });
  const showTpsl = $derived(!spot && (kind === 'market' || kind === 'limit' || kind === 'candle'));
  const mode = $derived(!session.master ? 'connect' : session.readOnlyReason ? 'readonly' : !session.agent ? (session.linked ? 'relink' : 'enable') : 'ready');

  const tryOr = <T,>(f: () => T, fallback: T): T => {
    try {
      return f();
    } catch {
      return fallback;
    }
  };
  const blur = (e: MouseEvent) => (e.currentTarget as HTMLElement).blur();
  /** To its card, or to the lists when a filter hides it. */
  async function showPosition() {
    ui.bottomTab = 'positions';
    settings.display.minimized.positions = false;
    persist();
    await tick();
    listJump.at = performance.now();
    const lists = document.querySelector('[data-testid="phone-positions"]');
    const card = lists?.querySelector(`[data-testid="position-row"][data-coin="${coin}"]`);
    (card ?? lists)?.scrollIntoView({ block: card ? 'center' : 'start', behavior: 'instant' });
  }
  const numOf = (v: string) => (v.trim() ? Number(v) : NaN);

  // Typed prices belong to the coin and account they were typed for. The new coin's own bbo (tagged by coin, unlike the global one for a tick after a switch) fills the limit price once.
  let prevCoin = market.coin;
  let prevUser = viewAddress();
  let own = $state({ coin: '', bid: 0, ask: 0, time: 0 });
  let seededFor = '';
  let due = $state(0);
  function clearTyped() {
    seededFor = autoPx.text = '';
    due = 0;
    Object.assign(ticket, { px: '', trigger: '', tp: '', sl: '' });
    if (ticket.unit === 'coin') ticket.size = 0;
    sizeText = scaleFrom = scaleTo = '';
  }
  $effect(() => {
    const u = viewAddress();
    untrack(() => {
      if (prevUser && u !== prevUser) clearTyped();
      // A % typed with no wallet was worked out at 1x, not at this account's leverage. Both go: with one left, the order would go out without the other.
      else if (u && !prevUser && (['tp', 'sl'] as const).some((k) => legs[k].typedIn === '%' && ticket[k] && legs[k].from === ticket[k])) ticket.tp = ticket.sl = '';
      prevUser = u;
    });
  });
  $effect(() => {
    const c = market.coin;
    untrack(() => {
      if (c === prevCoin) return;
      prevCoin = c;
      own = { coin: '', bid: 0, ask: 0, time: 0 };
      clearTyped();
    });
    // untrack: subscribe reads the socket's reactive state, which must not re-run this effect.
    return untrack(() => watchBbo(c, (b) => (own = { coin: c, bid: b.bid, ask: b.ask, time: b.time })));
  });
  /** The box holds nothing, or the app's own price with no TP or SL set against it. */
  const fillable = () => ticket.px === autoPx.text && !(ticket.px && ticket.tpsl && (ticket.tp || ticket.sl));
  // Filled each time the box comes into view or the side changes, unless a price was typed or picked, so it never holds an old mid nor one that crosses.
  $effect(() => {
    const a = meta.byName.get(coin);
    // Never on Stop Limit or Candle Close: today's price is on the side of the trigger that does not fill once the stop fires.
    if (!priced || later || !shown) {
      seededFor = '';
      if (!priced || later) untrack(() => {
        if (ticket.px === autoPx.text) ticket.px = autoPx.text = '';
      });
      return;
    }
    const key = `${coin} ${ticket.isBuy}`;
    if (own.time < due || own.coin !== coin || seededFor === key || !a || !(own.bid > 0 && own.ask > 0)) return;
    seededFor = key;
    untrack(() => {
      if (fillable()) ticket.px = autoPx.text = String(roundPx((own.bid + own.ask) / 2, a, ticket.isBuy));
    });
  });
  // Back after a minute or more, the box is empty until a fresh quote, so an old price is never sent and one on screen never changes. Quotes queued up during a sleep are older than half of it.
  let left = { at: globalThis.document?.hidden ? Date.now() : Infinity, time: 0 };
  function onVisibility() {
    if (document.hidden) return void (left = { at: Date.now(), time: own.time });
    const away = Date.now() - left.at;
    if (away < 60_000) return;
    if (fillable()) ticket.px = autoPx.text = '';
    seededFor = '';
    due = left.time + away / 2;
  }

  // Reduce Only and a Stop/Take kind carry over from a perp; spot has neither, so they drop (unsaved) on a spot pair. TP/SL stays for the next perp: spot orders never attach it.
  $effect(() => {
    if (spot)
      untrack(() => {
        ticket.reduceOnly = false;
        if (isTrigger(ticket.kind)) ticket.kind = 'limit';
      });
  });
  // Reduce Only and TP/SL exclude each other; this also covers the R hotkey.
  $effect(() => {
    if (ticket.reduceOnly) untrack(() => (ticket.tpsl = false));
  });
  // A perp form without the TP/SL box must not leave it on: the b/s keys would attach exits nobody can see, and a Stop Limit send would refuse.
  $effect(() => {
    const hide = !spot && !showTpsl, show = showTpsl;
    untrack(() => {
      if (hide && ticket.tpsl) [ticket.tpsl, hidTpsl] = [false, true];
      if (!show || !hidTpsl) return;
      hidTpsl = false;
      if (!ticket.reduceOnly && (ticket.tp || ticket.sl)) ticket.tpsl = true;
    });
  });
  $effect(() => {
    void [coin, viewAddress(), JSON.stringify(ticket), ...ticketText()];
    untrack(() => (placing.error = ''));
  });
  // Reading coin makes a coin switch re-seed the distance too; it stays per order and is never saved.
  $effect(() => {
    const k = kind === 'chase' ? coin : '';
    if (k && k !== capFor) untrack(() => (capText = String(settings.chase.capPct)));
    capFor = k;
  });

  // A USDC size buys that much at the order's own limit, or a scale's average price, as on Hyperliquid.
  const limitPx = $derived((priced && Number(ticket.px)) || undefined);
  const sizePx = $derived(limitPx ?? ((kind === 'scale' && tryOr(() => scaleAvg(ladderIn()), 0)) || undefined));
  const sizing = (): Sizing => (ticket.unit === 'usd' && sizePx ? { value: ticket.size / sizePx, unit: 'coin', basis: ticket.basis } : ticketSizing());
  // A % of balance must fit at the order's own price: a buy chase's cap, a trigger's price (where the mark is once it fires), a limit's price, a spot market buy's held quote.
  function ownPx() {
    if (kind === 'chase') return ticket.isBuy ? capFromPct(true, refPx(coin), capPct()) : 0;
    if (kind === 'market') return spot ? marketBuyPx(coin) : 0;
    if (kind === 'scale') return spot ? 0 : scaleAvg(ladderIn());
    return Math.max(limitPx ?? 0, kind === 'limit' || spot ? 0 : Number(ticket.trigger) || 0);
  }
  const orderPx = $derived(tryOr(ownPx, 0) || undefined);
  const sized = $derived(tryOr<number | null>(() => resolveSize(coin, ticket.isBuy, sizing(), undefined, orderPx), null));
  const sz = $derived(sized ?? 0);
  const maxSz = $derived(tryOr(() => maxSize(coin, ticket.isBuy, ticket.reduceOnly, undefined, orderPx ?? sizePx), 0));
  const hint = $derived(
    sized === null ? 'Asset quantity unavailable — check size and market data'
    : sized > 0 ? `${ticket.isBuy ? 'Buy' : 'Sell'} ${fmtSz(sized, szDec)} ${symOf(coin)} · estimated order quantity`
    : 'Enter a size to preview asset quantity'
  );
  const pct = $derived(
    ticket.unit === 'pct' && ticket.basis === 'balance'
      ? Math.min(100, ticket.size)
      : sz > 0 && maxSz > 0 ? Math.min(100, Math.round((sz / maxSz) * 100)) : 0
  );
  const sizeShown = $derived.by(() => {
    if (ticket.unit === unit) return sizeText.trim() && (Number(sizeText) || 0) === ticket.size ? sizeText : ticket.size ? String(ticket.size) : '';
    if (!(sz > 0)) return '';
    const shown = unit === 'coin' ? sz : tryOr(() => convertSize(coin, sz, 'usd', sizePx), 0);
    return shown > 0 ? String(shown) : '';
  });

  /** A figure converted from a % or the other unit moves with every price, but not under the cursor, where the next key would land in another number, as long as it is the size sent within 1%. */
  let inSize = $state(false);
  let kept = '';
  const sizeBox = $derived.by(() => {
    const live = sizeShown;
    return (kept = inSize && ticket.unit !== unit && Math.abs(Number(kept) / Number(live) - 1) < 0.01 ? kept : live);
  });
  const onSizeFocus = (e: FocusEvent) => (inSize = e.type === 'focusin' && e.target instanceof HTMLInputElement);

  const chasePx = $derived(ticket.isBuy ? bbo.bid : bbo.ask);
  const px = $derived.by(() => {
    const ref = tryOr(() => refPx(coin), 0);
    if (priced) return Number(ticket.px) || 0;
    if (kind === 'stopMarket' || kind === 'takeMarket') return Number(ticket.trigger) || 0;
    if (kind === 'market') return (sz > 0 && estFill(ticket.isBuy, sz)) || ref;
    return chasePx || ref;
  });
  const entryPx = $derived(kind === 'limit' || later ? Number(ticket.px) || 0 : tryOr(() => refPx(coin), 0));
  /** 0 while an account's leverage here is still unknown: a % of margin has no price then. */
  const levX = $derived(spot ? 1 : (lev?.value ?? pos?.leverage.value ?? (viewAddress() ? 0 : 1)));

  const defRange = $derived(tryOr(() => scaleRange(ticket.isBuy, refPx(coin), settings.scale.rangePct, settings.scale.offsetPct), { from: 0, to: 0 }));
  $effect(() => {
    if (kind === 'scale') untrack(() => {
      if (scaleSeeded) return;
      ticket.scaleCount = String(settings.scale.count);
      ticket.scaleSkew = String(settings.scale.skew);
      scaleSeeded = true;
    });
  });
  function ladderIn() {
    const count = numOf(ticket.scaleCount), skew = numOf(ticket.scaleSkew);
    if (!Number.isFinite(count)) throw new Error('enter the number of scale orders');
    if (!Number.isFinite(skew)) throw new Error('enter a scale skew');
    const from = optPx(scaleFrom, 'scale start') ?? defRange.from;
    const to = optPx(scaleTo, 'scale end') ?? defRange.to;
    return { from, to, count, skew, shape: settings.scale.shape };
  }
  function scaleOf(totalSz: number): Draft[] {
    const tif = ticket.tif;
    return scaleDrafts({ coin, isBuy: ticket.isBuy, ...ladderIn(), totalSz, reduceOnly: ticket.reduceOnly }).map((d) => ({ ...d, type: { tif } }));
  }
  const ladder = $derived(kind !== 'scale' || !(sz > 0) ? [] : tryOr(() => scaleOf(sz), [] as Draft[]));
  /** The ladder's average child and its smallest opening child's notional, for the line under the scale fields. */
  const perOrder = $derived.by(() => {
    if (!ladder.length) return null;
    const n = ladder.length;
    const sz = ladder.reduce((t, d) => t + d.sz, 0) / n;
    const usd = ladder.reduce((t, d) => t + d.px * d.sz, 0) / n;
    const min = ticket.reduceOnly ? Infinity : Math.min(...ladder.map((d) => d.px * d.sz));
    return { n, sz, usd, min };
  });
  let ladderOpen = $state(false);
  // The ladder is rebuilt on every quote; its length seldom changes.
  const rungs = $derived(ladder.length);
  // Once shown, the Max line keeps its row until the order is edited: a quote that clears it must not pull Place Order up under the pointer.
  let [maxKey, maxHeld] = ['', false];
  const overMax = $derived(!ticket.reduceOnly && maxSz > 0 && sz > maxSz * 1.0001);
  const maxRow = $derived.by(() => {
    const key = [coin, kind, ticket.isBuy, ticket.reduceOnly, ticket.size, ticket.unit].join();
    [maxKey, maxHeld] = [key, overMax || (maxHeld && key === maxKey)];
    return maxHeld;
  });
  let submitEl: HTMLButtonElement;
  let [submitTop, submitMoved] = [0, 0];
  $effect(() => {
    void [kind, spot, ticket.tpsl, ticket.reduceOnly, capOn, rungs, ladderOpen, maxRow];
    const { top } = submitEl.getBoundingClientRect();
    if (top !== submitTop) [submitTop, submitMoved] = [top, Math.max(submitMoved, performance.now())];
  });
  // The same button connects and enables trading: a press or a second click meant for that, as the wallet answers, never places the order typed above it.
  let was = untrack(() => mode);
  $effect(() => {
    if (mode === 'ready' && was !== 'ready' && was !== 'readonly') submitMoved = performance.now() + (asking ? 350 : 0);
    was = mode;
  });
  const fewRows = $derived(ladder.length < 3);
  $effect(() => {
    void [coin, kind, fewRows];
    untrack(() => (ladderOpen = false));
  });
  async function showLadder(open: boolean) {
    ladderOpen = open;
    await tick();
    document.querySelector<HTMLElement>(`[data-testid="${open ? 'scale-less' : 'scale-more'}"]`)?.focus({ preventScroll: true });
  }

  function capPct(): number {
    if (!capOn || !capText.trim()) return settings.chase.capPct;
    const v = Number(capText);
    if (!(v >= 0.01 && v <= 10)) throw new Error('chase distance must be 0.01–10%');
    return v;
  }
  const capShown = $derived(tryOr(capPct, settings.chase.capPct));

  // Every box is cut to what Hyperliquid accepts as it is typed (signing/wire.ts); quote amounts and percentages keep 2 places.
  const typePx = (v: string) => cutPx(v, meta.byName.get(coin));
  const ref = $derived(tryOr(() => refPx(coin), 0));
  const typeSz = (v: string) => (unit === 'coin' ? cutSz(v, szDecimals) : cutDecimals(v, 2));
  const typeAmt = (v: string) => cutDecimals(v, 2);
  const typeGain = (v: string) => cutDecimals(v, 2, true);
  const typeCount = (v: string) => cutDecimals(v, 0);
  function typeSize(v: string) {
    sizeText = v;
    const n = Number(v);
    Object.assign(ticket, { unit, size: Number.isFinite(n) && n > 0 ? n : 0 });
  }
  function setPct(v: number) {
    sizeText = '';
    Object.assign(ticket, { unit: 'pct', basis: 'balance', size: v });
  }
  function pickUnit(v: string) {
    const to = v as 'coin' | 'usd';
    placing.error = '';
    if (to === unit) return;
    const typed = ticket.unit === 'coin' || ticket.unit === 'usd';
    let n = 0;
    try {
      if (typed && ticket.size > 0) n = ticket.unit === to ? ticket.size : convertSize(coin, ticket.size, to, sizePx);
    } catch (err) {
      // No book or mark to convert at: the number stays in the unit it was typed in rather than turn into a wrong one.
      return void (placing.error = (err as Error).message);
    }
    settings.panel.sizeUnit = to;
    persist();
    if (!typed) return;
    sizeText = n > 0 ? String(n) : '';
    Object.assign(ticket, { unit: to, size: n });
  }
  const pickTif = (v: string) => {
    if (!isTrigger(ticket.kind)) ticket.tif = v as Tif;
  };
  function setTpsl(v: boolean) {
    ticket.tpsl = v;
    if (!v) return;
    ticket.reduceOnly = false;
    // On a short screen the boxes open under the button.
    void tick().then(() => [...document.querySelectorAll('.leg')].at(-1)?.scrollIntoView({ block: 'nearest' }));
  }
  const toPrice = (v: string) => {
    ticket.px = v;
    autoPx.text = '';
  };
  const setPx = (price: (isBuy: boolean) => number, put = toPrice) => (e: MouseEvent) => {
    blur(e);
    try {
      put(String(price(ticket.isBuy)));
    } catch (err) {
      placing.error = (err as Error).message;
    }
  };

  /** A click in the ticket takes a refusal off the fields it covers; one on the refusal itself a moment later, or a double click would go through it. */
  function uncover(e: MouseEvent) {
    const at = e.target as Element;
    if (at.closest?.('.err')) setTimeout(() => (placing.error = ''), 350);
    else if (at.closest?.('.form')) placing.error = '';
  }

  function best(isBuy: boolean) {
    if (own.coin !== coin) throw new Error(`no ${nameOf(coin)} book yet`);
    return bestPx(isBuy);
  }

  /** TP gain or SL loss as % return on margin at the current leverage, or as $ on the current size. */
  function gainOf(k: Leg): string {
    const p = Number(ticket[k]);
    if (!(p > 0 && entryPx > 0)) return '';
    const move = (ticket.isBuy ? 1 : -1) * (k === 'tp' ? 1 : -1) * (p - entryPx);
    if (legs[k].unit === '%') return levX ? ((move / entryPx) * levX * 100).toFixed(2) : '';
    return sz > 0 ? (move * sz).toFixed(2) : '';
  }
  // The typed Gain/Loss stands only while it is being typed (leaving the box or a 2 s pause ends that) and the inputs its price came from are unchanged. The live mid is left out, so a tick never rewrites the box mid-keystroke.
  const basisOf = (k: Leg) => [kind, kind === 'limit' || later ? ticket.px : '', ticket.size, ticket.unit, ticket.basis, levX, legs[k].unit, ticket.isBuy].join();
  let typing: ReturnType<typeof setTimeout> | undefined;
  function setGain(k: Leg, v: string) {
    clearTimeout(typing);
    // A lone "-" or a loss past zero has no live figure to show, so it stays.
    typing = setTimeout(() => (gainOf(k) || !ticket[k]) && (legs[k].text = ''), 2000);
    legs[k].text = v;
    legs[k].basis = basisOf(k);
    legs[k].typed = '';
    if (!v.trim() || !(entryPx > 0)) return void (ticket[k] = legs[k].from = '');
    if (!Number.isFinite(Number(v))) return void (ticket[k] = legs[k].from = v);
    if (rests(legs[k].unit)) priceLeg(k, v, legs[k].unit);
    else legs[k].text = '';
  }
  /** What the price of a Gain or Loss in `unit` rests on, but for the live quote and the size; '' while some of it is unknown. */
  const rests = (unit: string, size = sz) => (entryPx > 0 && levX && (unit === '%' || size > 0) ? [kind, kind === 'limit' || later ? ticket.px : '', levX, ticket.isBuy].join() : '');
  const sizeEdit = () => [ticket.size, ticket.unit, ticket.basis].join();
  function priceLeg(k: Leg, typed: string, typedIn: string) {
    // With the size box emptied, the last size counts: the first digit of the next one must not set the price.
    const size = sz || legs[k].sz;
    const move = typedIn === '%' ? (Number(typed) / 100 / levX) * entryPx : Number(typed) / size;
    const p = entryPx + (ticket.isBuy ? 1 : -1) * (k === 'tp' ? 1 : -1) * move;
    // A price at or below zero stays in the box so optPx refuses it; a blank would quietly drop the leg.
    ticket[k] = legs[k].from = p > 0 ? String(roundPx(p, meta.byName.get(coin) ?? { szDecimals: 0, spot: false }, !ticket.isBuy)) : String(p);
    Object.assign(legs[k], { typed, typedIn, on: rests(typedIn, size), sz: size, edit: sizeEdit() });
  }
  // A typed Gain or Loss holds when the side, the order type, the order's own price or the leverage changes: its price is worked out again. Live quotes and the size move no price: after a size edit the $ figure held is the one then shown, at the same price. While TP/SL is off nothing is worked out, as Reduce Only takes a % of the position; it catches up once on.
  $effect(() => {
    if (!ticket.tpsl) return;
    for (const k of ['tp', 'sl'] as const) {
      const leg = legs[k], edit = sizeEdit();
      if (!leg.typed || leg.from !== ticket[k]) continue;
      if (leg.typedIn === '$' && sz > 0 && leg.edit !== edit) Object.assign(leg, { typed: String((Number(leg.typed) * sz) / leg.sz), sz, edit });
      const now = rests(leg.typedIn, sz || leg.sz);
      if (now && now !== leg.on) untrack(() => priceLeg(k, leg.typed, leg.typedIn));
    }
  });
  const gainShown = (k: Leg) => (legs[k].text && legs[k].from === ticket[k] && legs[k].basis === basisOf(k) ? legs[k].text : gainOf(k));
  function pickGainUnit(k: Leg, v: string) {
    legs[k].unit = v as '%' | '$';
    legs[k].text = '';
  }

  const typedSize = () => (ticket.unit === 'coin' || ticket.unit === 'usd') && ticket.size > 0;

  /** Coin, side and kind are read once: a market switch during the price lookup must not carry this order onto another coin. Reduce Only and the exits are read after it, so an edit meanwhile sends nothing. */
  async function build(): Promise<() => Promise<void>> {
    const [c, isBuy, k] = [coin, ticket.isBuy, ticket.kind];
    const size = resolveSize(c, isBuy, sizing(), undefined, orderPx);
    if (ticket.reduceOnly) {
      const maximum = maxSize(c, isBuy);
      if (!(maximum > 0)) {
        assertPositionsLoaded();
        throw new Error(reduceNeeds(isBuy));
      }
      if (size > maximum) throw new Error('Reduce Only size exceeds the current position');
    }
    if (!(size > 0) && typedSize()) throw new Error(`${sizeText || ticket.size} ${ticket.unit === 'usd' ? quoteOf(c) : symOf(c)} rounds to 0 ${symOf(c)}: below Hyperliquid's ${minLabel(c)} minimum`);
    if (!(size > 0)) {
      assertFree(c, isBuy, sizing(), orderPx);
      throw new Error('enter a size');
    }
    if (k === 'chase') {
      const p = { coin: c, isBuy, sz: size, cap: capFromPct(isBuy, refPx(c), capPct()), timeoutSec: settings.chase.timeoutSec, onStop: settings.chase.onStop, reduceOnly: ticket.reduceOnly };
      const first = limitDraft(c, isBuy, refPx(c), size, 'Alo', p.reduceOnly);
      precheck(c, [first]);
      return async () => void (await startChase(p));
    }
    if (k === 'candle') {
      const level = optPx(ticket.trigger, 'candle close');
      if (!level) throw new Error('enter the price the candle has to close past');
      const [drafts, grouping] = withExits(c, isBuy, k, limitDraft(c, isBuy, optPx(ticket.px, 'limit') ?? 0, size, ticket.tif, ticket.reduceOnly));
      precheck(c, drafts);
      const order = { coin: c, drafts, grouping, interval: ticket.interval, above: ticket.above, level };
      return async () => arm(order);
    }
    const exits = () => JSON.stringify([ticket.reduceOnly, ticket.tpsl, ticket.tp, ticket.sl]), was = exits();
    const [drafts, grouping]: [Draft[], Grouping] = k === 'scale' ? [scaleOf(size), 'na'] : await ticketDrafts(c, isBuy, k, size);
    if (market.coin !== c) throw new Error(`market switched from ${nameOf(c)}, nothing sent`);
    if (exits() !== was) throw new Error('ticket changed, nothing sent');
    precheck(c, drafts);
    return async () => {
      const entries = await place(k, c, drafts, grouping);
      const failed = entries.find((x) => x.state === 'error');
      if (!failed) return;
      // place() already toasted it.
      const bare = enteredBare(entries), why = readable(c, failed.error ?? 'rejected');
      placing.error = bare ? `Order placed without its ${bare}: ${why}` : why;
    };
  }

  let sending = 0;
  /** A key never opens a wallet prompt: without a trading agent it only checks the ticket. Keys come through the hotkey queue, so they may overlap one in flight. */
  async function submit(viaKey: boolean) {
    if (placing.busy && !viaKey) return void toast.error('an order from the ticket is still in flight');
    const m = mode;
    if (m === 'relink' && !viaKey) return void (ui.overlay = 'linkScan');
    const fail = (err: unknown) => {
      placing.error = (err as Error).message || 'order failed';
      toast.error(placing.error);
    };
    sending++;
    placing.busy = true;
    placing.error = '';
    // A tap on Place can leave the box focused.
    legs.tp.text = legs.sl.text = '';
    let prompt = false;
    try {
      if (m === 'ready') {
        await (await build())();
      } else {
        // A typed order is checked before the wallet prompt, so a bad one is refused before anything is signed.
        if (sz > 0 || typedSize() || viaKey) await build();
        if (viaKey) throw new Error(m === 'readonly' ? session.readOnlyReason : m === 'connect' ? 'Connect a wallet first' : m === 'relink' ? RELINK : 'Enable trading first');
        prompt = true;
      }
    } catch (err) {
      fail(err);
    } finally {
      placing.busy = --sending > 0;
    }
    // The wallet's prompt can stay open for long, so the ticket is not busy meanwhile; connectWallet would refuse.
    if (!prompt) return;
    const asked = session.master;
    asking++;
    await (m === 'connect' ? connectWallet() : enableTrading()).then(() => (placing.error = ''), (e) => (session.master === asked ? fail(e) : toast.error(e.message))).finally(() => asking--);
  }
  $effect(() => {
    active = submit;
    return () => void (active === submit && (active = undefined));
  });
</script>

{#snippet ladderRow(c: Draft)}
  <tr data-testid="scale-row" ondblclick={fewRows ? undefined : () => showLadder(!ladderOpen)}><td class={c.isBuy ? 'buy' : 'sell'}>{fmtPx(c.px, szDec, spot)}</td><td>{fmtSz(c.sz, szDecimals)}</td><td class="dim">{fmtIn(c.px * c.sz, quoteIn(coin))}</td></tr>
{/snippet}
{#snippet ladderToggle(testid: string, label: string, text: string, onclick: () => void)}
  <tr><td colspan="3"><button class="more dim" data-testid={testid} aria-label={label} {onclick}>{text}</button></td></tr>
{/snippet}

{#snippet check(label: string, on: boolean, set: (v: boolean) => void, testid: string)}
  <label class="check">
    <input type="checkbox" data-testid={testid} checked={on} onchange={(e) => (set(e.currentTarget.checked), e.currentTarget.blur())} />{label}
  </label>
{/snippet}

{#snippet leg(k: Leg, label: string, short: string, aria: string, gainLabel: string, gainAria: string, placeholder: string)}
  <div class="two leg" onfocusout={() => (legs[k].text = '')}>
    <Field {label} {short} bind:value={() => ticket[k], (v) => { ticket[k] = v; legs[k].typed = ''; }} cut={typePx} grouped near={ref} ariaLabel={aria} {placeholder} />
    {#snippet suffix()}
      <Menu
        testid="panel-{k}-unit" ariaLabel="{gainLabel} unit" align="right" value={legs[k].unit} onpick={(v) => pickGainUnit(k, v)}
        options={[{ value: '%', label: '%', testid: `panel-${k}-unit-pct` }, { value: '$', label: '$', testid: `panel-${k}-unit-usd` }]}
      />
    {/snippet}
    <!-- The blank short label leaves the placeholder to name a box too narrow for the label. -->
    {#if !rests(legs[k].unit)}<Field label={gainLabel} short=" " value={entryPx > 0 && levX && legs[k].unit === '$' ? 'size first' : '…'} readonly testid="panel-{k}-gain-wait" {suffix} />
    {:else}<Field label={gainLabel} short=" " bind:value={() => gainShown(k), (v) => setGain(k, v)} cut={typeGain} grouped={legs[k].unit === '$'} ariaLabel={gainAria} placeholder={gainLabel} {suffix} />{/if}
  </div>
{/snippet}

<svelte:window onpointerdown={(e) => { if (tifHelpOpen && !(e.target as Element).closest?.('.help')) tifHelpOpen = false; }} onclickcapture={uncover} />
<svelte:document onvisibilitychange={onVisibility} />

<div class="panel" data-testid="panel">
  <div class="form">
    <div class="acct" class:spot>
      {#if !spot}
      <button data-testid="margin-button" disabled={!listed(coin)} onclick={(e) => (blur(e), (ui.overlay = 'margin'))}>
        {asset?.marginMode === 'strictIsolated' ? 'Isolated (locked)' : lev?.type === 'isolated' || isolatedOnly(asset) ? 'Isolated' : lev || asset ? 'Cross' : 'Margin'}
      </button>
      <button data-testid="leverage-button" disabled={!listed(coin)} onclick={(e) => (blur(e), (ui.overlay = 'leverage'))}>{levX && viewAddress() ? `${levX}x` : viewAddress() ? '—' : asset?.maxLeverage ? `${asset.maxLeverage}x` : 'Leverage'}</button>
      {/if}
      <button class="gear" data-testid="panel-settings" aria-label="execution settings" title="Execution settings" onclick={(e) => (blur(e), openSettings('execution'))}>⚙</button>
    </div>
    <TypeTabs bind:kind={ticket.kind} {spot} />
    <SideToggle bind:isBuy={ticket.isBuy} {spot} />
    <div class="lines">
      {#if spot}
        <div><span class="dim">Available to Trade</span><span data-testid="panel-avail">{heldLoading ? '—' : ticket.isBuy ? fmtNum(avail, 2) : fmtSz(roundSz(avail, szDec), szDecimals)} {ticket.isBuy ? quote : base}</span></div>
        {#if ticket.isBuy && !heldLoading && quote === 'USDC' && !(avail > 0) && modeOf(inventory.abstraction) === 'standard'}<p class="dim" data-testid="panel-spot-hint">Move USDC from perps to spot on Hyperliquid to buy</p>{/if}
        <div><span class="dim">Current Balance</span><span data-testid="panel-current">{heldLoading ? '—' : fmtSz(roundSz(balanceOf(base), szDec), szDecimals)} {base}</span></div>
      {:else}
        <div><span class="dim">{phone.current ? 'Available' : 'Available to Trade'}</span><span data-testid="panel-avail">{session.master && assetData.coin !== coin ? '—' : fmtNum(avail, 2)} {quote}</span></div>
        {#if phone.current && pos?.szi}
        <button class="position" data-testid="panel-position" title="Show this position" onclick={(e) => (blur(e), showPosition())}>
          <span class="dim">Position</span><span class="held"><span data-testid="panel-current" title={fmtSz(pos.szi, szDecimals)} class:buy={pos.szi > 0} class:sell={pos.szi < 0}>{Math.abs(pos.szi) >= 1000 ? fmtCompact(pos.szi) : fmtSz(pos.szi, szDecimals)}</span><span data-testid="panel-pnl" class:buy={pos.uPnl > 0} class:sell={pos.uPnl < 0}>{pos.uPnl > 0 ? '+' : pos.uPnl < 0 ? '-' : ''}${Math.abs(pos.uPnl) >= 1000 ? fmtCompact(Math.abs(pos.uPnl)) : fmtNum(Math.abs(pos.uPnl), 2)}</span></span>
        </button>
        {:else}<div><span class="dim">{phone.current ? 'Position' : 'Current Position'}</span><span data-testid="panel-current" class:buy={(pos?.szi ?? 0) > 0} class:sell={(pos?.szi ?? 0) < 0}>{session.master && !inventory.loaded ? '—' : fmtSz(pos?.szi ?? 0, szDecimals)} {symOf(coin)}</span></div>{/if}
      {/if}
    </div>

    {#if kind === 'chase'}
      <div class="chase-px" class:sell={!ticket.isBuy}>
        <Field label="Chase Price" value={chasePx > 0 ? fmtPx(chasePx, szDec, spot) : ''} readonly testid="panel-chase-px" />
      </div>
    {/if}
    {#if isTrigger(kind)}
      <Field label="Trigger Price ({quote})" short="Trigger" bind:value={ticket.trigger} cut={typePx} grouped near={ref} testid="panel-trigger" />
    {/if}
    {#if kind === 'candle'}
      <div class="opt when">
        <span><span class="dim">Candle</span> <Menu testid="panel-candle-interval" ariaLabel="Candle length" align="left" value={ticket.interval} onpick={(v) => (ticket.interval = v as Interval)} options={ALL_INTERVALS.map((i) => ({ value: i, label: ivLabel(i), group: ivGroup(i), testid: `panel-candle-${i}` }))} /></span>
        <span><span class="dim">Closes</span> <Menu testid="panel-candle-side" ariaLabel="Above or below" value={ticket.above ? 'above' : 'below'} onpick={(v) => (ticket.above = v === 'above')} options={[{ value: 'above', label: 'Above', testid: 'panel-candle-above' }, { value: 'below', label: 'Below', testid: 'panel-candle-below' }]} /></span>
      </div>
      <Field label="Candle Close ({quote})" short="Close" bind:value={ticket.trigger} cut={typePx} grouped near={ref} testid="panel-trigger" />
    {/if}
    {#if priced}
      <Field label="Price ({quote})" short="Price" bind:value={() => ticket.px, toPrice} cut={typePx} grouped near={ref} testid="panel-px">
        {#snippet suffix()}<button class="mid" data-testid="panel-mid" onclick={setPx(midPx)}>Mid</button>{#if kind === 'limit' && ticket.tif === 'Alo'}<button class="mid" data-testid="panel-best" title="Best maker price: the {ticket.isBuy ? 'bid' : 'ask'}" onclick={setPx(best)}>Best</button>{/if}{/snippet}
      </Field>
    {/if}
    <div class="size-field" onfocusin={onSizeFocus} onfocusout={onSizeFocus}><Field label={kind !== 'scale' ? 'Size' : 'Total size'} short={kind === 'scale' ? 'Total' : undefined} bind:value={() => sizeBox, typeSize} cut={typeSz} grouped={unit !== 'coin'} testid="panel-size">
      {#snippet suffix()}
        <Menu
          testid="panel-unit" ariaLabel="size unit" align="right" value={unit} onpick={pickUnit} dropdown
          options={[{ value: 'usd', label: quote, testid: 'panel-unit-usd' }, { value: 'coin', label: symOf(coin), testid: 'panel-unit-coin' }]}
        />
      {/snippet}
    </Field></div>
    <SizeSlider {pct} onpct={setPct} />
    {#if maxRow}<p class="warn" style:visibility={overMax ? undefined : 'hidden'} data-testid="panel-max">Max {fmtSz(roundSz(maxSz, szDec), szDecimals)} {spot ? base : symOf(coin)}{spot ? '' : levX ? ` at ${levX}x` : ''}</p>{/if}

    {#if kind === 'scale'}
      <Field label="Start ({quote})" short="Start" bind:value={scaleFrom} cut={typePx} grouped near={ref} placeholder={defRange.from > 0 ? fmtPx(defRange.from, szDec, spot) : undefined} testid="panel-scale-start">
        {#snippet suffix()}<button class="mid" data-testid="panel-scale-mid" onclick={setPx(midPx, (v) => (scaleFrom = v))}>Mid</button>{/snippet}
      </Field>
      <Field label="End ({quote})" short="End" bind:value={scaleTo} cut={typePx} grouped near={ref} placeholder={defRange.to > 0 ? fmtPx(defRange.to, szDec, spot) : undefined} testid="panel-scale-end" />
      <div class="form">
        <div class="two scale-options">
          <Field label="Total Orders" short="Orders" bind:value={ticket.scaleCount} cut={typeCount} ariaLabel="Total orders" inputmode="numeric" />
          <Field label="Size Skew" short="Skew" bind:value={ticket.scaleSkew} cut={typeAmt} ariaLabel="Size skew" />
        </div>
        {#if perOrder}
          <p class="dim" data-testid="scale-each">{perOrder.n} orders · ≈ {fmtNum(perOrder.sz, szDec)} {symOf(coin)} ({quoteIn(coin) === 'USDC' ? '$' : ''}{fmtNum(perOrder.usd, perOrder.usd < 100 ? 2 : 0)}{quoteIn(coin) === 'USDC' ? '' : ` ${quoteIn(coin)}`}) each</p>
          {#if perOrder.min < MIN_NOTIONAL}<p class="warn" data-testid="scale-min">An order is {underMin(coin, perOrder.min)}, under Hyperliquid's {minLabel(coin)} minimum</p>{/if}
          {#if overRoom(perOrder.n)}<p class="warn" data-testid="scale-room">O{overRoom(perOrder.n).slice(1)}</p>{/if}
        {/if}
      </div>
    {/if}

    <div class="opt">
      {#if !spot}{@render check('Reduce Only', ticket.reduceOnly, (v) => (ticket.reduceOnly = v), 'panel-reduce')}{/if}
      {#if showTif}
        <span class="tif">
          <span class="tif-help" role="group" onpointerenter={() => tifHelpOpen = true} onpointerleave={() => tifHelpOpen = false}>
            <button type="button" class="help" data-testid="panel-tif-help" aria-label="About time in force" aria-describedby={tifHelpOpen ? tifHelpId : undefined} onfocus={() => tifHelpOpen = true} onblur={() => tifHelpOpen = false} onclick={() => tifHelpOpen = true} onkeydown={(e) => { if (e.key === 'Escape') { tifHelpOpen = false; e.stopPropagation(); } }}>
              TIF
            </button>
            {#if tifHelpOpen}<span class="tif-tip" role="tooltip" id={tifHelpId} data-testid="panel-tif-help-tooltip"><strong>{selectedTif.label} <span>· Time in force</span></strong><span>{selectedTif.description}</span></span>{/if}
          </span>
          <Menu
            testid="panel-tif" ariaLabel="time in force" align="right" onpick={pickTif}
            value={isTrigger(kind) ? 'Gtc' : ticket.tif} options={isTrigger(kind) ? TIFS.slice(0, 1) : TIFS}
          />
        </span>
      {/if}
    </div>
    {#if showTpsl}
      <div class="opt">{@render check(phone.current ? 'TP / SL' : 'Take Profit / Stop Loss', ticket.tpsl, setTpsl, 'panel-tpsl')}</div>
      {#if ticket.tpsl}
        {@render leg('tp', 'TP Price', 'TP', 'TP price', 'Gain', 'TP gain', 'optional')}
        {@render leg('sl', 'SL Price', 'SL', 'SL price', 'Loss', 'SL loss', 'optional')}
      {/if}
    {/if}
    {#if kind === 'chase'}
      <div class="opt">{@render check('Max Chase Distance', capOn, (v) => (capOn = v), 'panel-chase-cap')}</div>
      {#if capOn}<Field label="Distance (%)" bind:value={capText} cut={typeAmt} testid="panel-chase-distance" />{/if}
      <p class="dim" data-testid="panel-chase-note">
        Cap {capShown}% · timeout {settings.chase.timeoutSec ? `${settings.chase.timeoutSec}s` : 'off'} · then {settings.chase.onStop === 'rest' ? 'leave resting' : 'market the rest'}. Leaving this tab stops it and leaves the order resting.
      </p>
    {/if}
    {#if kind === 'candle'}<p class="dim" data-testid="panel-candle-note">Sent once at your Price, when a {ivLabel(ticket.interval)} candle closes {ticket.above ? 'above' : 'below'} the Candle Close price. This app must be open on this account then, or nothing is placed.</p>{/if}
    {#if ladder.length}
      <table class="ladder"><tbody>
        {#if fewRows || ladderOpen}
          {#each ladder as c}{@render ladderRow(c)}{/each}
          {#if ladderOpen}{@render ladderToggle('scale-less', 'Show fewer scale orders', 'less', () => showLadder(false))}{/if}
        {:else}
          {@render ladderRow(ladder[0])}
          {@render ladderToggle('scale-more', `Show all ${ladder.length} scale orders`, `⋯ ${ladder.length - 2} more`, () => showLadder(true))}
          {@render ladderRow(ladder[ladder.length - 1])}
        {/if}
      </tbody></table>
    {/if}
  </div>

  <div class="bottom">
    <div class="place">
      <button bind:this={submitEl} class="submit {mode}" class:sell={mode === 'ready' && !ticket.isBuy} data-testid="panel-submit" data-side={ticket.isBuy ? 'buy' : 'sell'} data-quantity-hint={hint} aria-label={`${LABEL[mode]}: ${hint}`} disabled={placing.busy || mode === 'readonly'} onclick={(e) => (blur(e), pressedOn(e, submitMoved) && submit(false))}>{LABEL[mode]}</button>
      {#if placing.error}<p class="err" data-testid="panel-error">{placing.error}</p>{/if}
    </div>
    <hr />
    <InfoRows {kind} isBuy={ticket.isBuy} {sz} {px} {ladder} />
  </div>
</div>

<style>
  .panel {
    --ctl: max(32px, calc(var(--fs) * 2.4));
    container: order-ticket / inline-size;
    display: flex; flex-direction: column; padding: 8px;
    font-family: var(--sans); font-size: var(--fs); font-weight: 400; font-variant-numeric: tabular-nums; color: var(--text);
  }
  .form { display: flex; flex-direction: column; gap: 6px; }
  .acct { display: grid; grid-template-columns: 1fr 1fr auto; gap: 6px; }
  .acct .gear { padding: 0 8px; }
  .acct.spot { grid-template-columns: auto; justify-content: end; }
  .acct button {
    display: flex; align-items: center; justify-content: center; height: var(--ctl); padding: 0 8px; border: 1px solid transparent; border-radius: var(--radius); background: var(--surface); color: var(--bright);
    transition: background-color 0.2s ease-in-out, color 0.2s ease-in-out;
  }
  .panel :global(.side) { margin: 2px 0; }
  .panel :global(.slider) { grid-template-columns: 1fr minmax(calc(var(--fs) * 4), auto); gap: 6px; }
  .panel :global(.pct) { padding: 0 6px; }
  .panel :global(.pct input) { text-align: right; }
  .lines { display: grid; gap: 4px; line-height: calc(var(--fs) * 1.25); }
  /* A value too wide for the row drops to its own right-aligned line rather than breaking mid-number. */
  .lines div { display: flex; flex-wrap: wrap; justify-content: space-between; column-gap: 8px; }
  .lines span:nth-child(even) { margin-left: auto; text-align: right; color: var(--bright); overflow-wrap: anywhere; }
  .lines span:nth-child(even).buy { color: var(--buy-text); }
  .lines span:nth-child(even).sell { color: var(--sell-text); }
  .position { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-block: -11px -9px; padding: 0; background: none; font: inherit; }
  .position > .dim { flex: none; text-decoration: underline dotted var(--faint); text-underline-offset: 3px; }
  /* A PnL that does not fit wraps out of sight. */
  .position > .held { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0 8px; min-width: 0; height: calc(var(--fs) * 1.25); overflow: hidden; }
  .position .held > span { margin: 0; white-space: nowrap; }
  .position .held > span:first-child { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .position .held > .buy { color: var(--buy-text); }
  .position .held > .sell { color: var(--sell-text); }
  .two { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 6px; }
  .size-field :global(.field) { gap: 4px; padding-block: 0; }
  .size-field :global(input) { flex: 1 1 0; width: 0; min-width: 0; }
  .size-field :global(.suffix), .size-field :global(.menu) { align-self: stretch; align-items: stretch; }
  .size-field :global([data-testid='panel-unit']) { height: 100%; min-width: 0; gap: 4px; padding: 0; line-height: 1; }
  .leg :global(.field + .field input::placeholder) { color: transparent; }
  .mid { padding: 0; background: none; color: var(--accent); }
  .chase-px :global(.value) { color: var(--buy); }
  .chase-px.sell :global(.value) { color: var(--sell); }
  .opt { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 8px; min-height: 21px; }
  .when > span { display: flex; align-items: center; gap: 6px; }
  .check { display: grid; grid-template-columns: 16px 1fr; gap: 6px; align-items: center; color: var(--bright); cursor: pointer; }
  .check input {
    appearance: none; width: 16px; height: 16px; margin: 0; padding: 0; border: 1px solid var(--faint); border-radius: var(--radius);
    background: none; cursor: pointer; outline: none;
  }
  .check input:checked { border-color: var(--accent); background: var(--accent); box-shadow: inset 0 0 0 3px var(--panel); }
  .check input:focus-visible { outline: 1px solid var(--accent); outline-offset: 2px; }
  @media (forced-colors: active) { .check input { appearance: auto; } }
  .tif { position: relative; display: flex; align-items: center; gap: 6px; margin-left: auto; }
  .tif-help { display: inline-flex; }
  .help { padding: 0; background: none; color: var(--dim); }
  .help:hover, .help:focus-visible { color: var(--bright); }
  .tif-tip { position: absolute; right: 0; bottom: calc(100% + 8px); z-index: 6; width: min(260px, calc(100vw - 32px)); display: grid; gap: 6px; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); box-shadow: 0 6px 20px #0005; color: var(--text); font-size: max(12px, var(--fs)); line-height: 1.5; white-space: normal; }
  .tif-tip strong { color: var(--accent); }
  .tif-tip strong span { color: var(--dim); font-weight: 400; }
  p { margin: 0; }
  .ladder { width: 100%; border-collapse: collapse; font-size: min(max(8px, calc(var(--fs) * 0.917)), 6.6cqi); }
  .ladder td { padding: 1px 0; text-align: right; }
  .ladder td + td { padding-left: 4px; }
  .more { display: block; width: 100%; height: auto; padding: 0; border: 0; background: none; font: inherit; text-align: right; cursor: pointer; }
  .more:hover { color: var(--bright); }
  .more:focus-visible { outline: 1px solid var(--accent); outline-offset: 2px; }
  .bottom { display: contents; }
  /* Solid, so a tap the button ignores for a moment cannot reach what scrolls under it. */
  .place { display: grid; position: sticky; bottom: 0; z-index: 1; margin-top: auto; padding: 8px 0; background: var(--panel); }
  .submit {
    position: relative; height: var(--ctl); border: 1px solid transparent; border-radius: var(--radius); font-size: var(--fs);
    transition: background-color 0.2s ease-in-out, color 0.2s ease-in-out;
  }
  .submit.connect, .submit.enable, .submit.relink { background: var(--accent); color: var(--bg); }
  .submit.readonly { background: var(--surface); color: var(--dim); }
  .submit.ready { background: var(--buy); color: var(--bg); }
  .submit.ready.sell { background: var(--sell-action); }
  /* Out of the flow, so a refusal never moves the button. The next click in the ticket takes it off the fields it covers. */
  .err { position: absolute; right: 0; bottom: 100%; left: 0; color: var(--sell); background: var(--panel); }
  /* With room below the button it covers no field. */
  @media (min-width: 901px) and (min-height: 861px) { .err { top: calc(100% - 4px); bottom: auto; } }
  .warn { color: var(--warn); }
  hr { width: 100%; margin: 0 0 6px; border: 0; border-top: 1px solid var(--line); }
  @container order-ticket (max-width: 260px) {
    .acct { grid-template-columns: minmax(0, 1fr) auto auto; }
    .acct button { min-width: 0; padding-inline: 6px; }
    .two { grid-template-columns: minmax(0, 1fr); }
    .panel :global(.field) { padding-inline: 6px; }
    .panel :global(.field .label) { min-width: 0; white-space: normal; line-height: 1.1; }
  }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .panel { --ctl: max(40px, calc(var(--fs) * 2.4)); }
    .panel :global(.slider) { grid-template-columns: 1fr auto; }
    /* Its start stays clear of the edge, where a drag is Android's Back. */
    .panel :global(.track) { margin-left: 14px; }
    .panel :global(.pct) { height: max(30px, calc(var(--fs) * 1.9)); padding: 0 3px; gap: 1px; }
    .panel :global(.pct input) { flex: none; width: 3ch; min-width: 0; }
    .panel :global(.pct span) { font-size: max(10px, 0.786em); color: var(--dim); }
    .acct { grid-template-columns: auto minmax(0, 1fr) auto; gap: 6px; }
    .acct button { min-width: 0; padding: 0 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .form { gap: 4px; }
    .acct .gear { font-size: 1.3em; }
    .size-field :global(input) { flex: 1 1 calc(var(--chars) * 1ch + 1ch); width: auto; }
    .size-field :global([data-testid='panel-unit']) { font-size: min(1em, 6.6cqi); }
    .two { grid-template-columns: repeat(auto-fit, minmax(min(100%, 15em), 1fr)); }
    .two.scale-options { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 4px; }
    .scale-options :global(.label) { font-size: max(10px, calc(var(--fs) * 0.857)); }
    .scale-options :global(.field:first-child input) { min-width: 2ch; }
    /* The pair stacks once a price and a gain no longer fit side by side; the px floors match the 16px input text. */
    .leg { display: flex; flex-wrap: wrap; gap: 4px; }
    .leg :global(.field) { flex: 1 1 max(96px, 6.8em, calc(var(--typed) * 9.4px + 37px)); min-width: 0; gap: 3px; }
    .leg :global(.field + .field) { flex-basis: max(100px, 7.2em); gap: 0; }
    .leg :global(.field:first-child .label) { min-width: 1.4em; }
    .leg :global(.field + .field:has(.tight) input::placeholder) { color: var(--dim); }
    .opt { min-height: 32px; }
    .tif-tip { width: min(260px, calc(58vw - 24px)); }
    .check { align-self: stretch; }
  }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .panel { gap: 6px; }
    hr { margin: auto 0 0; }
    .place {
      order: 1; bottom: max(0px, calc(var(--kb, 0px) - var(--below, 0px))); margin-top: 0; padding: 4px 0;
    }
    .submit { min-height: 44px; }
  }
</style>
