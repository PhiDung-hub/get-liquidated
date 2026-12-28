<script module lang="ts">
  import { info } from '$lib/transport/info';
  import { net } from '$lib/transport/network';
  import { fmtAddr, fmtPct, fmtUsd, fmtUsdShort } from '$lib/util/format';
  import { arr, num } from '$lib/util/parse';
  import { serverNow } from '$lib/transport/clock';
  import { socket } from '$lib/transport/ws.svelte';
  import { fresh, keep } from '$lib/util/storage';
  import { DAY_MS, dayOf, daysOf, type Day } from '$lib/account/days.svelte';
  import { flowsSince, type Flow } from '$lib/account/flows';
  import { bookedPnl, groupFills, type Fill } from '$lib/account/fills.svelte';
  import { isSpot, nameOf } from '$lib/market/meta.svelte';
  import Calendar, { AXIS, HALF_CENT, made, MONTH_NAME, monthOf, nextMonth, plus, toneOf, utc } from './Calendar.svelte';

  type Point = { t: number; pnl: number; value: number };
  type Series = { points: Point[]; vlm: number };
  /** `usd` is what came in or left at that moment. */
  type Row = Point & { share: number; usd?: number };
  type View = 'pnl' | 'perps' | 'value' | 'flow' | 'calendar';
  type Read = { at: number; busy: boolean; answer: Promise<ReturnType<typeof parse> | null> };

  const MINUTE = 60_000, DAY = DAY_MS, MIN_MONEY = 100, MIN_SHARE = 0.00005, MAX_SHARE = 100;
  const PERIODS = [['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days'], ['All', 'All time']];
  // Perps PnL comes with the answer: last, so that no other button moves under a finger.
  const VIEWS: [View, string, string][] = [
    ['pnl', 'PnL', 'Change in account value, less deposits and withdrawals. Includes fees, funding and open positions.'],
    ['value', 'Account value', 'Perps, spot, vaults and staked HYPE, as Hyperliquid counts them. The Account panel leaves out vaults and staking.'],
    ['flow', 'Flow', 'Deposits less withdrawals, with transfers to and from other accounts. Not part of PnL.'],
    ['calendar', 'Calendar', 'Closed trades less fees, plus funding, per UTC day. Open positions count when closed.'],
    ['perps', 'Perps PnL', 'The part of PnL made on perps, with their fees, funding and open positions.']
  ];
  // Outlives closing, tab changes and account switches; a reload starts again.
  const choice = $state({ period: 2, view: 'pnl' as View, month: 0 });

  /** The periods, short to long. A longer one's points are hours or days apart, so its recent part comes from the shorter one, moved to the longer one's PnL. */
  function series(answer: Map<string, any>, born: number, names: string[]): Series[] {
    const out: Series[] = [];
    for (const name of names) {
      const { pnlHistory, accountValueHistory, vlm } = answer.get(name) ?? {};
      const values = arr<any>(accountValueHistory, `${name} values`);
      const own = arr<any>(pnlHistory, `${name} PnL`).map(([t, pnl], i) => ({ t: Math.max(num(t, 'time'), born), pnl: num(pnl, 'PnL'), value: num(values[i]?.[1], 'account value') }));
      if (!own.length || own.length !== values.length) throw new Error(`payload: ${name} histories do not match`);
      const finer = out.at(-1)?.points ?? own;
      const shift = own.at(-1)!.pnl - finer.at(-1)!.pnl;
      out.push({ points: [...own.filter((p) => p.t < finer[0].t), ...finer.map((p) => ({ ...p, pnl: p.pnl + shift }))], vlm: num(vlm, `${name} volume`) });
    }
    return out;
  }
  function parse(raw: unknown) {
    const answer = new Map(arr<[string, any]>(raw, 'portfolio'));
    // Hyperliquid starts every period with a made-up zero, even before the account existed.
    const born = num(answer.get('allTime')?.pnlHistory?.[0]?.[0], 'first time');
    return { total: series(answer, born, ['day', 'week', 'month', 'allTime']), perps: series(answer, born, ['perpDay', 'perpWeek', 'perpMonth', 'perpAllTime']) };
  }

  const KEY = `trade-ui:portfolio:${net.current}`;
  /** Each account's latest read. It outlives the opening that asked for it, so coming back sends no other. */
  const latestReads = new Map<string, Read>();
  async function ask(user: string) {
    try {
      const raw = await info({ type: 'portfolio', user }, 10_000), answer = parse(raw);
      keep(KEY, { user, answer: raw });
      return answer;
    } catch (e) {
      console.warn('portfolio failed', e);
      return null;
    }
  }
  function latest(user: string) {
    const last = latestReads.get(user);
    if (last && (last.busy || Date.now() - last.at < MINUTE)) return last;
    const read: Read = { at: Date.now(), busy: true, answer: ask(user).finally(() => (read.busy = false)) };
    latestReads.set(user, read);
    return read;
  }

  /** `sized` adds shares: a return on the most money put in so far, a fall of the money in the account then, once it held enough at one time. Not for perps: their balance means nothing on a unified account. */
  function figures(points: Point[], sized: boolean) {
    const none = { usd: 0, pct: 0, from: 0, to: 0 }, start = { t: points[0].t, pnl: 0, value: 0, worth: 1 };
    // `worth` is what $1 left in the account became, whatever was put in or taken out.
    let [put, held, last, top, high, byPct, byUsd, run, unmeasured] = [0, 0, start, start, start, none, none, 0, 0];
    const rows = points.map((p): Row => {
      put = Math.max(put, p.value - p.pnl);
      const gain = p.pnl - last.pnl;
      held = Math.max(held, p.value, p.value - gain);
      const money = Math.max(MIN_MONEY, last.value, p.value - gain);
      // A gain or loss larger than the money seen before it: deposited, traded and withdrawn between two points, so there is no telling what it was a share of.
      const blind = last.value < MIN_MONEY && p.value < MIN_MONEY && Math.abs(gain) > last.value;
      if (blind) unmeasured = Math.max(unmeasured, (run = Math.max(0, run - gain)));
      last = { ...p, worth: blind ? last.worth : last.worth * (1 + Math.max(-1, gain / money)) };
      if (last.worth > top.worth || (blind && last.worth === top.worth)) top = last;
      if (p.pnl > high.pnl) high = last;
      const pct = 1 - last.worth / top.worth, usd = high.pnl - p.pnl;
      if (pct > byPct.pct) byPct = { usd: top.pnl - p.pnl, pct, from: top.t, to: p.t };
      if (usd > byUsd.usd) byUsd = { usd, pct: 0, from: high.t, to: p.t };
      const share = p.pnl / put, shown = Math.abs(share) >= MIN_SHARE && Math.abs(share) < MAX_SHARE;
      return { ...p, share: sized && put >= MIN_MONEY && Math.abs(p.pnl) >= HALF_CENT && shown ? share : NaN };
    });
    return { rows, fall: sized && held >= MIN_MONEY && byPct.pct >= MIN_SHARE && byPct.usd >= unmeasured ? byPct : byUsd };
  }

  /** The running total of what came in less what left, from the period's start to its end. */
  function running(flows: Flow[], { points }: Series): Row[] {
    const row = (t: number, value: number, usd: number | undefined): Row => ({ t, value, usd, pnl: 0, share: NaN });
    const rows = [row(Math.min(points[0].t, flows[0]?.t ?? Infinity), 0, undefined)];
    for (const { t, usd } of flows) {
      const last = rows.at(-1)!;
      if (last.t === t) Object.assign(last, { value: last.value + usd, usd: (last.usd ?? 0) + usd });
      else rows.push(row(t, last.value + usd, usd));
    }
    const last = rows.at(-1)!, end = points.at(-1)!.t;
    return last.t < end ? [...rows, row(end, last.value, undefined)] : rows;
  }

  type Stat = { id: string; label: string; tip?: string; usd?: number; text?: string };
  /** One trade is one order that closed something, with its own fees, as the Fills tab shows it. */
  function statsOf(list: Fill[]): Stat[] {
    const trades = groupFills(list).filter((g) => !Number.isNaN(g.exit));
    const sum = (of: typeof trades) => of.reduce((s, g) => s + g.pnl, 0);
    const [won, lost] = [trades.filter((g) => g.pnl >= HALF_CENT), trades.filter((g) => g.pnl <= -HALF_CENT)];
    const sorted = trades.toSorted((a, b) => a.pnl - b.pnl), markets = new Map<string, number>();
    for (const g of trades) markets.set(g.coin, (markets.get(g.coin) ?? 0) + g.pnl);
    const [coin, most] = [...markets].reduce((best, m) => (m[1] > best[1] ? m : best), ['', 0]), [worst, least] = [...markets].reduce((low, m) => (m[1] < low[1] ? m : low), ['', 0]);
    const signed = (n: number) => plus(n) + fmtUsd(n);
    return [
      { id: 'count', label: 'Closed', tip: 'Orders that closed or sold something. Hyperliquid TWAPs left out.', text: trades.length.toLocaleString('en-US') },
      { id: 'rate', label: 'Win rate', tip: `Won\t${won.length}\nLost\t${lost.length}`, text: trades.length ? `${((won.length / trades.length) * 100).toFixed(1)}%` : '—' },
      { id: 'factor', label: 'Profit factor', tip: 'Total won ÷ total lost', text: lost.length ? (sum(won) / -sum(lost)).toFixed(2) : won.length ? '∞' : '—' },
      { id: 'paid', label: 'Fees', tip: 'On opening and closing orders', usd: list.reduce((s, f) => s + bookedPnl(f) - f.closedPnl, 0) },
      { id: 'win', label: 'Avg win', usd: won.length ? sum(won) / won.length : NaN },
      { id: 'loss', label: 'Avg loss', usd: lost.length ? sum(lost) / lost.length : NaN },
      { id: 'best', label: 'Best trade', tip: sorted.length ? nameOf(sorted.at(-1)!.coin) : undefined, usd: sorted.at(-1)?.pnl ?? NaN },
      { id: 'worst', label: 'Worst trade', tip: sorted.length ? nameOf(sorted[0].coin) : undefined, usd: sorted[0]?.pnl ?? NaN },
      { id: 'top', label: 'Best market', tip: coin && signed(most), text: coin ? nameOf(coin) : '—' },
      { id: 'bottom', label: 'Worst market', tip: worst && signed(least), text: worst ? nameOf(worst) : '—' },
      { id: 'longs', label: 'Longs', tip: 'PnL of longs closed, and of spot sold', usd: sum(trades.filter((g) => g.side === 'A')) },
      { id: 'shorts', label: 'Shorts', tip: 'PnL of shorts closed', usd: sum(trades.filter((g) => g.side === 'B')) }
    ];
  }
  const NO_STATS = statsOf([]).map(({ id, label }): Stat => ({ id, label, text: '—' }));

  /** Inline, as WebKit may look for a stylesheet's #id in the stylesheet. */
  const TONE = 'url(#summary-tone)';
  const CENTS = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  const axisUsd = (n: number) => `${n < 0 ? '-' : ''}$${(n && Math.abs(n) < 1 ? CENTS : AXIS).format(Math.abs(n))}`;
  function plot(rows: Row[], key: 'pnl' | 'value', stepped: boolean) {
    const all = rows.map((r) => r[key]), low = Math.min(0, ...all), high = Math.max(0, ...all), range = high - low, flat = range < HALF_CENT;
    const start = rows[0].t, span = rows.at(-1)!.t - start;
    const x = (t: number) => (span ? ((t - start) * 100) / span : 100);
    const y = (v: number) => (flat ? 50 : 5 + ((high - v) * 90) / range);
    // The finest round step with at most four lines.
    const magnitude = 10 ** Math.floor(Math.log10(range)), lines = (step: number) => [-Math.floor(-low / step), Math.floor(high / step)];
    const step = flat ? 1 : [0.25, 0.5, 1, 2, 2.5].map((n) => n * magnitude).find((s) => lines(s)[1] - lines(s)[0] < 4) ?? 5 * magnitude;
    const ticks = [];
    for (let [i, last] = lines(step); i <= last; i++) ticks.push({ y: y(i * step), label: axisUsd(i * step), zero: !i });
    const line = rows.map((r, i) => `${stepped && i ? `${x(r.t)},${y(rows[i - 1][key])}L` : ''}${x(r.t)},${y(r[key])}`).join('L'), format = span < 2 * DAY ? clock : (span > 200 * DAY ? MONTH : SHORT).format;
    return { x, y, ticks, zero: y(0), line: `M${line}`, area: `M0,${y(0)}L${line}L100,${y(0)}Z`, dates: [start, start + span / 2, start + span].map((t) => format(t)) };
  }

  const SHORT = utc({ day: 'numeric', month: 'short' }), FULL = utc({ day: 'numeric', month: 'short', year: 'numeric' }), MONTH = utc({ month: 'short', year: 'numeric' }), SHORT_MONTH = utc({ month: 'short' }), WEEKDAY = utc({ weekday: 'short', day: 'numeric', month: 'short' });
  const clock = (t: number) => new Date(t).toISOString().slice(11, 16);
  const minute = (t: number) => `${SHORT.format(t)} ${clock(t)}`;
  const FILLS_REACH = 'Goes back 90 days, or as far as Hyperliquid keeps your fills.', RETRYING = 'Hyperliquid did not answer. Trying again every minute.';
  /** The last of those at one time, as an account's first points can share theirs. */
  const nearest = (rows: Row[], t: number) => rows.reduce((best, r, i) => (Math.abs(r.t - t) <= Math.abs(rows[best].t - t) ? i : best), 0);
</script>

<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { fills, WINDOW } from '$lib/account/fills.svelte';
  import { session, viewAddress } from '$lib/session/session.svelte';
  import { chartTouch } from './touch';

  // One account per instance: the page keys this component by the address.
  const user = viewAddress();
  function saved(ttl: number) {
    try {
      const last = fresh<{ user: string; answer: unknown }>(KEY, ttl);
      return last?.user === user ? parse(last.answer) : null;
    } catch (e) {
      console.warn('saved portfolio unreadable', e);
      return null;
    }
  }
  let answer = $state.raw(saved(DAY));
  let failed = $state(false);
  let asked = !latestReads.has(user ?? '') && saved(MINUTE) ? Date.now() : 0, busy = false, gone = false, timer: ReturnType<typeof setTimeout> | undefined;

  /** Reads once a minute, and only while the page is on screen. */
  async function refresh() {
    clearTimeout(timer);
    if (gone || busy || !user || document.hidden) return;
    const wait = asked + MINUTE - Date.now();
    if (wait > 0) return void (timer = setTimeout(refresh, wait));
    const read = latest(user);
    [busy, asked] = [true, read.at];
    const got = await read.answer;
    [busy, failed, answer] = [false, !got, got ?? answer];
    void refresh();
  }
  onMount(() => {
    void refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      gone = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  });
  function retry() {
    if (user && !busy) latestReads.delete(user);
    [failed, asked] = [false, 0];
    void refresh();
  }

  const unused = $derived(!!answer && [...answer.total, ...answer.perps].every((s) => !s.vlm && s.points.every((p) => !p.value && !p.pnl)));
  /** Perps PnL is offered only where it differs from PnL. */
  const split = $derived.by(() => {
    if (!answer) return choice.view === 'perps';
    const [all, perps] = [answer.total[3], answer.perps[3]].map(({ points, vlm }) => ({ vlm, pnl: points.at(-1)!.pnl }));
    return (perps.vlm > 0 || Math.abs(perps.pnl) >= HALF_CENT) && Math.abs(all.pnl - perps.pnl) >= 1;
  });
  const view = $derived(split || choice.view !== 'perps' ? choice.view : 'pnl');
  const key = $derived(view === 'value' || view === 'flow' ? 'value' : 'pnl');
  const period = $derived(answer?.[view === 'perps' ? 'perps' : 'total'][choice.period]);
  const now = $derived(period && figures(period.points, view !== 'perps'));

  // An account's first deposit comes before the first point of its history.
  const since = $derived(!answer || !period ? undefined : period.points[0].t <= answer.total[3].points[0].t ? 0 : period.points[0].t);
  /** Null when there are too many to read. */
  let flows = $state.raw<{ from: number; list: Flow[] | null }>();
  let flowFailed = $state(false);
  $effect(() => {
    if (view !== 'flow' || !user || since === undefined) return;
    const from = since;
    let stopped = false;
    const read = async () => {
      if (document.hidden) return;
      try {
        const list = await flowsSince(user, from);
        if (!stopped) [flows, flowFailed] = [{ from, list }, false];
      } catch (e) {
        console.warn('deposits failed', e);
        if (!stopped) flowFailed = true;
      }
    };
    void read();
    const timer = setInterval(read, MINUTE);
    document.addEventListener('visibilitychange', read);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
    };
  });
  const flowed = $derived(view === 'flow' && period && since !== undefined && flows && (flows.list ? flows.from <= since : flows.from === since) ? flows.list && flows.list.filter((f) => f.t >= since) : undefined);
  const total = (way: 1 | -1) => (flowed ?? []).reduce((s, f) => s + Math.max(0, f.usd * way), 0);
  const rows = $derived(view === 'flow' ? (flowed && period ? running(flowed, period) : undefined) : now?.rows);
  const graph = $derived(rows && plot(rows, key, view === 'flow'));

  const traded = $derived(view === 'pnl' || view === 'perps');
  const known = $derived(traded && fills.whole === user && since !== undefined);
  const stats = $derived(known ? statsOf(fills.list.filter((f) => f.time >= since! && (view === 'pnl' || !isSpot(f.coin)))) : NO_STATS);
  /** Hyperliquid keeps, and the app reads, only so many fills. */
  const statsFrom = $derived(known && period && fills.from > period.points[0].t ? `Since ${SHORT.format(fills.from)}` : '');

  let pointed = $state<number>();
  let slider = $state<HTMLDivElement>();
  const { reads, stop: clear } = chartTouch(() => (pointed = undefined));
  const end = $derived(rows ? rows.length - 1 : 0);
  const at = $derived(!rows || pointed === undefined ? end : nearest(rows, pointed));
  const point = $derived(rows?.[at]);
  const amount = $derived(point?.[key] ?? 0);
  const tone = $derived(key === 'value' ? '' : toneOf(amount));
  const sign = $derived(view === 'value' ? '' : plus(amount));
  const share = $derived(point && view === 'pnl' && Number.isFinite(point.share) ? fmtPct(point.share) : '');
  const old = $derived((failed || (view === 'flow' && flowFailed)) && at === end);
  const [dated, zone] = $derived(choice.period === 3 ? [FULL.format, ''] : [minute, ' UTC']);
  const time = $derived(!point ? '' : at < end ? `${dated(point.t)}${zone}${point.usd ? ` · ${plus(point.usd)}${fmtUsdShort(point.usd)}` : ''}` : `${minute(point.t)} UTC`);
  const fall = $derived(now?.fall ?? { usd: 0, pct: 0, from: 0, to: 0 });
  const fallTip = $derived(`Largest fall in PnL from a high${fall.pct ? ', as a share of the account then' : ''}.${!fall.pct && fall.usd < HALF_CENT ? '' : `\n\n${dated(fall.from)} to ${dated(fall.to)}${zone}`}`);

  // The calendar's months and days are day numbers.
  const days = user ? daysOf(user) : undefined;
  let today = $state(dayOf(serverNow()));
  // Without a live connection fills may be missing since the day it was last live.
  const liveDay = $derived(dayOf(fills.liveAt));
  const stale = $derived(fills.whole === user && !(fills.seeded && socket.state === 'open'));
  let day = $state<number>(), over = $state<number>();
  const reach = $derived(Math.ceil(Math.max(fills.from || Date.now() - WINDOW, days?.from ?? 0) / DAY));
  const months = $derived.by(() => {
    const list = [monthOf(today)];
    while (list[0] > reach) list.unshift(monthOf(list[0] - 1));
    return list;
  });
  const month = $derived(months.includes(choice.month) ? choice.month : months.at(-1)!);
  const first = $derived(Math.max(month, reach)), last = $derived(Math.min(nextMonth(month) - 1, today));
  const dayAt = (at: number) => (at >= first && at <= last && !(stale && at >= liveDay && at < today) ? days?.of(at) : undefined);
  const shownDay = $derived([over, day].find((d) => d !== undefined && d >= first && d <= last));
  const calendar = $derived.by(() => {
    if (view !== 'calendar') return;
    const at = shownDay, [from, to] = at === undefined ? [first, last] : [at, at];
    const parts = Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => dayAt(from + i));
    const whole = parts.length > 0 && parts.every(Boolean);
    const sum = (key: keyof Day) => parts.reduce((s, d) => s + (d?.[key] ?? 0), 0);
    const total = whole ? { closed: sum('closed'), fees: sum('fees'), funding: sum('funding') } : undefined;
    const old = (days?.failed || fills.failed || stale) && (!whole || to === today);
    const time = at !== undefined ? `${WEEKDAY.format(at * DAY).replace(',', '')} UTC${at === today && !old ? ', so far' : ''}`
      : first > last ? 'Not available' : !whole ? (old ? 'Some days missing' : 'Loading…')
      : `${first < last ? `${new Date(first * DAY).getUTCDate()} to ` : ''}${SHORT.format(last * DAY)} UTC`;
    return { total, usd: total && made(total), at, old, time: time + (old && whole ? ' · not updated' : ''), tip: old ? RETRYING : at === undefined && first > month ? FILLS_REACH : undefined };
  });
  $effect(() => {
    if (view !== 'calendar' || !days) return;
    const [from, end] = [first, last + 1];
    const read = () => {
      if (document.hidden) return;
      today = dayOf(serverNow());
      void days.load(from, end);
    };
    days.views++;
    untrack(read);
    const timer = setInterval(read, MINUTE);
    document.addEventListener('visibilitychange', read);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
      if (!--days.views) days.stop();
    };
  });
  const leave = () => (clear(), (day = over = undefined));

  const select = (rows: Row[], i: number) => (pointed = i < rows.length - 1 ? rows[Math.max(0, i)].t : undefined);
  function pick(e: PointerEvent, rows: Row[]) {
    if (!e.isPrimary || (e.pointerType === 'touch' && !reads(e))) return;
    const { left, width } = (e.currentTarget as HTMLElement).getBoundingClientRect();
    select(rows, nearest(rows, rows[0].t + ((e.clientX - left) / width) * (rows[end].t - rows[0].t)));
  }
  function step(e: KeyboardEvent, rows: Row[]) {
    const to = { ArrowLeft: at - 1, ArrowDown: at - 1, ArrowRight: at + 1, ArrowUp: at + 1, Home: 0, End: end }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    select(rows, to);
  }
</script>

<svelte:window onpointerdowncapture={(e) => { if (pointed !== undefined && !slider?.contains(e.target as Node)) clear(); }} />

{#snippet money(n: number, plus = '')}
  {@const text = plus + fmtUsdShort(n)}
  {@const exact = plus + fmtUsd(n)}
  {#if text === exact}{text}{:else}<span data-help title={exact}>{text}</span>{/if}
{/snippet}

{#if !user}
  <p class="dim">Connect a wallet, or open with ?user=0x… to view an account read-only.</p>
{:else if !answer && failed}
  <p role="alert">Performance is unavailable. <button onclick={retry}>Retry</button></p>
{:else if unused}
  <p class="dim">No activity yet.</p>
{:else}
  <div class="summary">
    <nav class="ui-tabs" aria-label="Period">
      {#if view === 'calendar'}
        {#each months as m (m)}
          <button class="ui-tab" aria-label={MONTH_NAME.format(m * DAY)} aria-pressed={month === m} onclick={() => (leave(), (choice.month = m === months.at(-1) ? 0 : m))}>{SHORT_MONTH.format(m * DAY)}</button>
        {/each}
      {:else}
        {#each PERIODS as [label, name], i (label)}
          <button class="ui-tab" aria-label={name} aria-pressed={choice.period === i} onclick={() => (clear(), (choice.period = i))}>{label}</button>
        {/each}
      {/if}
    </nav>
    <div class="now">
      <div class="views" role="group" aria-label="View">
        {#each VIEWS as [id, label, tip] (id)}
          {#if id !== 'perps' || split}<button class="ui-tab" aria-pressed={view === id} data-help-detail={view === id ? tip : undefined} onclick={() => (view === 'calendar' && id === view) || (leave(), (choice.view = id), (choice.month = 0))}>{label}</button>{/if}
        {/each}
      </div>
      <div class="headline num" data-testid="summary-headline">
        {#if calendar}<span class={toneOf(calendar.usd ?? 0)}>{#if calendar.usd !== undefined}{@render money(calendar.usd, plus(calendar.usd))}{:else}—{/if}</span>
        {:else}<span class={tone}>{#if point}{@render money(amount, sign)}{:else}—{/if}</span>{/if}
        {#if share}<abbr class={tone} title="PnL ÷ the most money you had in">{share}</abbr>{/if}
      </div>
      <div class="when" class:failed={calendar ? calendar.old : old} class:days={calendar}>
        {#if calendar}<span class:past={calendar.at !== undefined} class:old={calendar.old}>{#if calendar.tip}<abbr title={calendar.tip}>{calendar.time}</abbr>{:else}{calendar.time}{/if}</span>
        {:else if point}<time class:past={at < end} class:old datetime={new Date(point.t).toISOString()} data-help={old || undefined} title={old ? RETRYING : undefined}>{time}{old ? ' · not updated' : ''}</time>{:else}<span>{flowed === null ? 'Too many transfers for this period' : view === 'flow' && flowFailed ? 'Not available' : 'Loading…'}</span>{/if}
        {#if !session.master}<span class="num watched" data-help title="Watched account, read-only">{fmtAddr(user)}</span>{/if}
      </div>
    </div>
    <figure>
      {#if calendar}
        <Calendar {month} {today} of={dayAt} bind:day bind:over />
      {:else if rows && graph && point}
        {@const [x, y] = [graph.x(point.t), graph.y(amount)]}
        <div class="graph" role="slider" tabindex="0" aria-label="Portfolio chart time" aria-valuemin={1} aria-valuemax={end + 1} aria-valuenow={at + 1}
             aria-valuetext={`${time}. ${VIEWS.find(([id]) => id === view)![1]} ${sign}${fmtUsd(amount)}${share && `, ${share}`}.`}
             bind:this={slider} onpointerdown={(e) => pick(e, rows)} onpointermove={(e) => pick(e, rows)} onpointerup={(e) => pick(e, rows)}
             onpointercancel={(e) => { if (e.isPrimary) clear(); }} onpointerleave={(e) => { if (e.pointerType === 'mouse') clear(); }}
             onblur={clear} onkeydown={(e) => step(e, rows)}>
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <linearGradient id="summary-tone" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="100">
              {#each [['--buy', -0.5], ['--dim', -0.5], ['--dim', 0.5], ['--sell', 0.5]] as [color, off]}<stop offset="{graph.zero + Number(off)}%" style:stop-color="var({color})" />{/each}
            </linearGradient>
            {#each graph.ticks as tick}<path class="grid" class:zero={tick.zero} d="M0 {tick.y}H100" />{/each}
            <path class="area" style:fill={key === 'value' ? 'var(--dim)' : TONE} d={graph.area} />
            <path class="line" style:stroke={key === 'value' ? 'var(--text)' : TONE} d={graph.line} />
            {#if at < end}<rect x={x} width={102 - x} height="100" /><path class="cursor" d="M{x} 0V100" />{/if}
            <path class="dot" style:stroke="var({key === 'value' ? '--text' : tone ? `--${tone}` : '--dim'})" d="M{x} {y}h0" />
          </svg>
        </div>
        <div class="scale num" aria-hidden="true">{#each graph.ticks as tick}<span style:top="{tick.y}%">{tick.label}</span>{/each}</div>
        <div class="dates num" aria-hidden="true">{#each graph.dates as date}<span>{date}</span>{/each}</div>
      {:else}<div class="graph"></div><div class="dates">&nbsp;</div>{/if}
    </figure>
    <dl>
      {#if calendar}
        {#each [['closed', 'Closed trades', 'PnL of what you closed or sold, before fees', 1], ['fees', 'Fees', 'Builder fees included', -1], ['funding', 'Funding', 'Paid or received on open perps', 1]] as const as [key, label, tip, way] (key)}
          {@const usd = way * (calendar.total?.[key] ?? 0)}
          <div><dt><abbr title={tip}>{label}</abbr></dt><dd class={['num', toneOf(usd)]} data-testid="summary-{key}">{#if calendar.total}{@render money(usd, plus(usd))}{:else}—{/if}</dd></div>
        {/each}
      {:else if view === 'flow'}
        {#each [['in', 'Deposited', 'Includes transfers in from other accounts', 1], ['out', 'Withdrawn', 'Includes withdrawal fees and transfers out', -1]] as const as [id, label, tip, way] (id)}
          <div><dt><abbr title={tip}>{label}</abbr></dt><dd class="num" data-testid="summary-{id}">{#if rows}{@render money(total(way))}{:else}—{/if}</dd></div>
        {/each}
      {:else}
      <div><dt><abbr title={fallTip}>Max drawdown</abbr></dt><dd class="num" data-testid="summary-drawdown">{#if !now}—{:else if fall.pct}{(fall.pct * 100).toFixed(2)}%{#if fall.usd >= HALF_CENT}{' ('}{@render money(fall.usd)}){/if}{:else}{@render money(fall.usd)}{/if}</dd></div>
      <div><dt><abbr title={view === 'perps' ? 'Perp buys and sells' : 'All buys and sells. Your fee tier counts differently.'}>{view === 'perps' ? 'Perps volume' : 'Volume'}</abbr></dt><dd class="num" data-testid="summary-volume">{#if period}{@render money(period.vlm)}{:else}—{/if}</dd></div>
      {/if}
    </dl>
    {#if traded}
      <section class="trades" data-testid="summary-trades">
        <h4 data-tone="result">Trades{#if statsFrom} <abbr title={FILLS_REACH}>{statsFrom}</abbr>{/if}</h4>
        <dl>
          {#each stats as { id, label, tip, usd, text } (id)}
            <div><dt>{#if tip}<abbr title={tip}>{label}</abbr>{:else}{label}{/if}</dt><dd class={['num', usd === undefined ? '' : toneOf(usd)]} data-testid="stat-{id}">{#if text !== undefined}{text}{:else if Number.isFinite(usd)}{@render money(usd!, plus(usd!))}{:else}—{/if}</dd></div>
          {/each}
        </dl>
      </section>
    {/if}
  </div>
{/if}

<style>
  .summary { --side: 12px; container-type: inline-size; display: grid; grid-template: 'nav' auto 'now' auto 'chart' 1fr 'figures' auto 'trades' auto / minmax(0, 1fr); }
  p { margin: 0; padding: 16px 12px; }
  p button { padding-inline: 4px; background: none; color: var(--accent); font-weight: 600; }
  nav { grid-area: nav; display: flex; border-bottom: 1px solid var(--line); }
  nav button { padding: 8px 12px; }
  .now { grid-area: now; container-type: inline-size; padding: 8px var(--side) 14px; }
  .views { display: flex; margin-inline: -8px; font-size: min(1em, 3.9cqi); }
  .views button { padding: 2px min(8px, 1.5cqi); }
  .views .ui-tab[aria-pressed='true'] { background: none; color: var(--accent); font-weight: 700; }
  .headline { display: flex; align-items: baseline; gap: .35em; color: var(--bright); font-size: min(calc(var(--fs) * 2.5), 9cqi); font-weight: 600; line-height: 1.2; letter-spacing: -.015em; white-space: nowrap; }
  .headline abbr { font-size: .55em; letter-spacing: 0; }
  /* One row of one height, so the chart keeps its place while a finger changes the time. Clipped, or WebKit makes the chart taller until the next touch when the text gets longer. */
  .when { display: flex; justify-content: space-between; gap: 8px; margin-top: 4px; overflow: hidden; color: var(--dim); font-size: min(1em, 5.4cqi); line-height: calc(var(--fs) * 1.4); white-space: nowrap; }
  .days { font-size: min(1em, 4.7cqi); }
  .failed { font-size: min(1em, 3.9cqi); }
  .past { color: var(--bright); }
  .watched { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .old { color: var(--warn-text); }
  abbr { text-decoration: underline dashed var(--faint) 1px; text-underline-offset: 3px; }
  dt abbr { color: var(--dim); }
  figure { grid-area: chart; display: grid; grid-template: minmax(170px, 1fr) auto / minmax(0, 1fr) auto; margin: 0; color: var(--dim); font-size: max(10px, .857em); }
  .graph { position: relative; isolation: isolate; cursor: crosshair; touch-action: pan-y; user-select: none; -webkit-user-select: none; }
  .graph:focus-visible { outline-offset: -2px; }
  /* Under the focus ring of .graph, which the rect would dim. */
  svg { position: absolute; z-index: -1; width: 100%; height: 100%; overflow: visible; }
  path { fill: none; vector-effect: non-scaling-stroke; stroke-linecap: round; stroke-linejoin: round; }
  .grid { stroke: var(--line); stroke-linecap: butt; }
  .zero { stroke: color-mix(in srgb, var(--dim) 60%, var(--line)); }
  .area { fill-opacity: .13; }
  .line { stroke-width: 2; }
  .cursor { stroke: var(--dim); }
  .dot { stroke-width: 8; }
  rect { fill: var(--panel); fill-opacity: .62; }
  .scale { display: grid; padding: 0 var(--side) 0 10px; text-align: right; white-space: nowrap; }
  .scale span { grid-area: 1 / 1; align-self: start; position: relative; transform: translateY(-50%); }
  .dates { grid-column: 1; display: flex; justify-content: space-between; padding: 6px 0 10px var(--side); white-space: nowrap; }
  dl { grid-area: figures; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin: 0; padding: var(--side); border-top: 1px solid var(--line); }
  dl > div { display: grid; align-content: start; gap: 2px; }
  .trades { grid-area: trades; border-top: 1px solid var(--line); }
  h4 { margin: 0; padding: 10px var(--side) 0; color: var(--bright); font-size: inherit; font-weight: 600; }
  h4 abbr { margin-left: 6px; color: var(--dim); font-weight: 400; }
  .trades dl { grid-template-columns: repeat(6, minmax(0, 1fr)); border-top: 0; }
  .trades dt { color: var(--dim); }
  dd.buy { color: var(--buy-text); }
  dd.sell { color: var(--sell-text); }
  [data-testid='stat-paid'], [data-testid='summary-fees'] { font-weight: 400; }
  @container (max-width: 56em) { .trades dl { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
  dt { white-space: nowrap; }
  dd { margin: 0; color: var(--bright); font-weight: 500; }
  @container (max-width: 24em) { .dates span:nth-child(2) { display: none; } }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .summary { --side: 8px; }
    p { padding: 8px; }
    nav { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); }
    dl { display: block; padding: 0; border-top-width: .5px; }
    dl > div { display: flex; justify-content: space-between; gap: 12px; padding: 8px var(--side); border-bottom: .5px solid var(--line); }
    dl > div:last-child { border-bottom: 0; }
    .trades { border-top-width: .5px; }
    .trades dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(280px, 100%), 1fr)); gap: 0 16px; }
    dd { text-align: right; }
  }
  @media (pointer: coarse) and (min-width: 600px) and (max-height: 500px) {
    .summary { grid-template: 'nav nav' 'now chart' 'figures chart' 1fr 'trades trades' / minmax(0, 5fr) minmax(0, 7fr); }
    .now { padding-block: 0 4px; }
    figure { grid-template-rows: minmax(130px, 1fr) auto; padding-top: 10px; }
    dl > div { padding-block: 3px; }
  }
</style>
