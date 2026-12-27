<script module lang="ts">
  import { HOUR } from '$lib/market/fundingHistory';

  let step = $state<number>(HOUR);
  /** The days shown up to the latest bar, or 0 once the view was moved by hand. */
  let days = $state(7);
</script>

<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { createChartEx, CrosshairMode, HistogramSeries, LineSeries, LineStyle, type AutoscaleInfo, type IChartApi, type IPriceLine, type ISeriesApi, type LogicalRange, type Time, type UTCTimestamp } from 'lightweight-charts';
  import { market } from '$lib/market/market.svelte';
  import { isSpot, meta } from '$lib/market/meta.svelte';
  import { CHUNK, fundingHistory, oldestChunk, publishedHour, type FundingHistory } from '$lib/market/fundingHistory';
  import { settings } from '$lib/settings/settings.svelte';
  import { socket } from '$lib/transport/ws.svelte';
  import { fmtNum } from '$lib/util/format';
  import { lendCmds, type ChartCmd } from './Chart.svelte';
  import { fullScreen, pageSwipes, pinchZoom } from './chart/frame.svelte';
  import { formatsIn, timeMs, timeOptions, utcDate, ZonedScale } from './chart/ranges';
  import { axisWidth, chartColours, css, onTheme } from './chart/theme.svelte';
  import Coin from './Coin.svelte';
  import { chartFont } from './display.svelte';
  import FundingRate from './FundingRate.svelte';
  import MarketPicker from './MarketPicker.svelte';
  import { ui } from './state.svelte';
  import Toasts from './Toasts.svelte';
  import { phone } from './touch';

  const DAY = 24 * HOUR;
  const STEPS = [[HOUR, '1h'], [8 * HOUR, '8h'], [DAY, '1D']] as const;
  const RANGES = [[1, '24h'], [7, '7d'], [30, '30d'], [Infinity, 'All']] as const;
  /** A bar's rows are the hours it covers, as on the price chart; `run` adds up the bars from the oldest one held. */
  type Point = { time: number; rate: number; hours: number; run: number };

  let wrapper: HTMLDivElement;
  let el: HTMLDivElement;
  let chart = $state.raw<IChartApi>();
  let bars: ISeriesApi<'Histogram'>;
  let line: ISeriesApi<'Line'>;
  let zero: IPriceLine;
  let colours = $state.raw({ up: '', down: '' });
  const timeAxis = new ZonedScale();
  const fullView = fullScreen(() => wrapper, 'funding chart');

  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => (now = Date.now()), 60_000);
    return () => clearInterval(timer);
  });
  const hour = $derived(publishedHour(now));
  const spot = $derived(isSpot(market.coin));
  const rate = $derived((market.ctx ?? meta.ctxs.get(market.coin))?.funding ?? null);

  let from = $state(Infinity);
  let attempt = $state(0);
  let failed = $state(false);
  let loaded = $state.raw<FundingHistory & { coin: string; from: number }>();
  const history = $derived(!spot && loaded?.coin === market.coin ? loaded : undefined);

  function sumBars({ rows, from }: { rows: FundingHistory['rows']; from: number }) {
    const list: Point[] = [];
    for (const row of rows) {
      const start = (Math.floor(row.time / HOUR) - 1) * HOUR;
      if (start < from) continue;
      const time = Math.floor(start / step) * step;
      for (let t = list.at(-1)?.time ?? time - step; t < time;) list.push({ time: (t += step), rate: 0, hours: 0, run: list.at(-1)?.run ?? 0 });
      const p = list.at(-1)!;
      p.rate += row.funding * 100;
      p.run += row.funding * 100;
      p.hours++;
    }
    return list;
  }
  const points = $derived(history ? sumBars(history) : []);
  const at = (index: number) => Math.max(0, Math.min(points.length - 1, Math.round(index)));

  let seen = $state({ first: 0, last: 0 });
  let hover = $state<number>();
  const index = $derived(at(hover === undefined || !points.length ? seen.last : (hover - points[0].time) / step));
  const point = $derived(points[index]);
  const before = (first: number) => points[first - 1]?.run ?? 0;
  const pct = (v: number) => `${fmtNum(Number(v.toFixed(4)) || 0, Math.max(0, 5 - String(Math.trunc(Math.abs(v))).length))}%`;
  const apr = $derived(point?.hours ? `${fmtNum(point.rate / point.hours * 24 * 365, 2)}%` : '—');

  const timezone = $derived(settings.chart.timezone === 'local' ? Intl.DateTimeFormat().resolvedOptions().timeZone : settings.chart.timezone);
  const barZone = $derived(step === DAY ? 'UTC' : timezone);
  const formats = $derived(formatsIn(timezone, barZone));
  const when = $derived(point && (step === DAY ? utcDate : formats.full).format(point.time));
  const brief = $derived(new Intl.DateTimeFormat('en-GB', { timeZone: barZone, day: 'numeric', month: 'short', ...(step < DAY && { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) }));

  const secs = (p: Point) => p.time / 1000 as UTCTimestamp;
  const count = (over: number, size: number) => Math.min(over * DAY, now - oldestChunk(now)) / size;
  const width = () => chart!.timeScale().width() || el.clientWidth;
  const reach = (time: number) => (from = Math.min(from, Math.max(oldestChunk(now), Math.floor(time / CHUNK) * CHUNK)));

  /** Shows that many days, in the finest bars there is room for unless `size` is given. */
  function pick(over: number, size = 0) {
    const [was, next] = [step, size || (STEPS.find(([s]) => count(over, s) * 1.2 <= width())?.[0] ?? DAY)];
    step = next;
    days = over;
    reach(hour * HOUR - over * DAY);
    autoScale();
    if (next === was && points.length) showDays();
  }
  function autoScale() {
    for (const pane of [0, 1]) chart!.priceScale('right', pane).setAutoScale(true);
  }
  function pickStep(size: number) {
    if (!days) {
      if (size !== step) autoScale();
      return void (step = size);
    }
    const fits = RANGES.map(([d]) => d).filter((d) => count(d, size) >= 20 && count(d, size) * 0.4 <= width());
    pick(fits.find((d) => d >= days) ?? fits.at(-1) ?? 30, size);
  }

  function restart() {
    from = Infinity;
    days ||= 7;
    pickStep(step);
  }

  /** The times just asked for: lightweight-charts shows them, and reports them, a frame later. */
  let asked: { from: number; to: number } | null = null;
  let asking = 0;
  function show(range: { from: number; to: number }) {
    chart!.timeScale().setVisibleLogicalRange(range);
    asked = { from: points[0].time + range.from * step, to: points[0].time + range.to * step };
    cancelAnimationFrame(asking);
    asking = requestAnimationFrame(() => (asked = null));
    press &&= range as LogicalRange;
    look(range, true);
  }
  function showDays() {
    const n = points.length, want = days === Infinity ? Math.ceil(count(days, step)) : days * DAY / step;
    // Bars keep their final width while older ones load; a market listed later than the range starts fills the view instead.
    const whole = from >= history!.from || history!.rows[0].time >= history!.from + HOUR;
    const over = whole ? Math.max(20, Math.min(want, n)) : want;
    show({ from: n - over, to: n - 1 + over * (phone.current ? chartFont() * 1.6 / width() : 0.03) });
  }

  /** Sums the line from the first bar in view, and asks for older hours once the view is past those held. */
  function look(range: { from: number; to: number }, fresh = false) {
    if (!points.length) return;
    // The axis labels are those of the last bar any part of which is in view.
    const [first, last] = [at(range.from), at(Math.ceil(range.to - 0.01))];
    if (fresh || first !== seen.first || last !== seen.last) {
      const base = before(first);
      seen = { first, last };
      line.setData(points.slice(Math.max(0, first - 1), last + 1).map((p) => ({ time: secs(p), value: p.run - base })));
    }
    const left = points[0].time + Math.round(range.from) * step;
    const start = history!.rows[0].time;
    if (!days && left < from && !(history!.since === -Infinity && start > history!.from)) reach(left);
  }

  let frame = 0;
  let press: LogicalRange | null = null;
  const moved = (a: LogicalRange | null, b: LogicalRange | null) => !!a && !!b && (Math.abs(a.from - b.from) > 0.02 || Math.abs(a.to - b.to) > 0.02);
  /** A frame later: lightweight-charts also reports a range while it is still taking new bars in. */
  const readSoon = () => (frame ||= requestAnimationFrame(() => {
    frame = 0;
    const range = chart?.timeScale().getVisibleLogicalRange();
    if (!range) return;
    if (moved(press, range)) days = 0;
    if (days && points.length) showDays();
    else look(range);
  }));

  let drawn = { step: 0, first: 0 };
  let pinched: ReturnType<typeof pinchZoom>;
  function draw() {
    const ts = chart!.timeScale(), was = ts.getVisibleLogicalRange();
    const rows = points.map((p) => p.hours ? { time: secs(p), value: p.rate, color: p.rate < 0 ? colours.down : colours.up } : { time: secs(p) });
    const span = asked ?? (was && drawn.step !== step ? { from: drawn.first + was.from * drawn.step, to: drawn.first + was.to * drawn.step } : null);
    line.setData([]);
    // As on the price chart: a point before them all makes the axis mark the days again.
    if (timeAxis.zone !== barZone && rows.length) bars.setData([{ time: 0 as UTCTimestamp }, ...rows]);
    timeAxis.setZone(barZone);
    bars.setData(rows);
    if (!points.length) return;
    if (drawn.step === step) pinched.shift((drawn.first - points[0].time) / step);
    drawn = { step, first: points[0].time };
    if (days) return showDays();
    if (!span) return look(ts.getVisibleLogicalRange() ?? { from: 0, to: points.length }, true);
    show({ from: (Math.min(span.from, span.to - 20 * step) - drawn.first) / step, to: (span.to - drawn.first) / step });
  }

  function command(cmd: ChartCmd) {
    if (cmd === 'fullscreen') return void fullView.toggle();
    if (cmd === 'reset') return pick(days || 7);
    const range = chart!.timeScale().getVisibleLogicalRange();
    if (!range) return;
    const span = range.to - range.from;
    const by = { back: [-span / 10, -span / 10], forward: [span / 10, span / 10], zoomIn: [span * 0.2, 0], zoomOut: [-span * 0.25, 0] }[cmd as string];
    if (!by) return;
    days = 0;
    show({ from: range.from + by[0], to: range.to + by[1] });
  }

  function clear() {
    chart?.clearCrosshairPosition();
    hover = undefined;
  }
  function stepTo(target: number) {
    const p = points[at(target)], ts = chart!.timeScale(), range = ts.getVisibleLogicalRange();
    if (!p || !range) return;
    const i = points.indexOf(p), by = i < range.from ? i - range.from : i > range.to ? i - range.to : 0;
    if (by) {
      days = 0;
      show({ from: range.from + by, to: range.to + by });
    }
    chart!.setCrosshairPosition(p.rate, secs(p), bars);
    hover = p.time;
  }
  function onkeydown(e: KeyboardEvent) {
    const target = ({ ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1, ArrowUp: index + 1, Home: 0, End: points.length - 1 } as Partial<Record<string, number>>)[e.key];
    if (target === undefined || !points.length) return;
    e.preventDefault();
    stepTo(target);
  }

  let finger = false;
  let lifted = 0;
  let quick = false;
  function onpointerdown(e: PointerEvent) {
    finger = e.pointerType !== 'mouse';
    quick = e.timeStamp - lifted < 300;
    press = chart!.timeScale().getVisibleLogicalRange();
    // A drag let go outside the chart would leave the crosshair, and with it the legend, on an old bar.
    if (!finger) addEventListener('mouseup', (u) => u.target !== e.target && e.target!.dispatchEvent(new MouseEvent('mouseleave')), { once: true });
  }
  function release(e: PointerEvent) {
    lifted = e.timeStamp;
    if (moved(press, chart?.timeScale().getVisibleLogicalRange() ?? null)) days = 0;
    press = null;
  }
  /** Over a price axis the wheel stretches it, as on the price chart; elsewhere it zooms. */
  function onwheel(e: WheelEvent) {
    const r = el.getBoundingClientRect(), y = e.clientY - r.top;
    const scale = chart!.priceScale('right', y < paneTop ? 0 : 1), range = scale.getVisibleRange();
    if (e.clientX < r.right - scale.width() || y >= r.height - chart!.timeScale().height() || !range) return void (days = 0);
    e.preventDefault();
    e.stopPropagation();
    const grow = (range.to - range.from) * 0.05 * (e.deltaMode ? Math.sign(e.deltaY) : Math.max(-1, Math.min(1, e.deltaY / 100)));
    scale.setVisibleRange({ from: range.from - grow, to: range.to + grow });
  }

  let axisW = $state(0);
  let paneTop = $state(0);
  let sumH = $state(0);
  /** The lower pane has no room for its own label. */
  const low = $derived(sumH < 30 + 1.4 * settings.display.fs);
  function pinAxis() {
    axisW = axisWidth(chartFont(), ['-0.0000%']);
    chart?.priceScale('right').applyOptions({ minimumWidth: axisW });
  }
  function paint() {
    chart!.applyOptions(chartColours());
    line.applyOptions({ color: css('--warn') });
    zero.applyOptions({ color: css('--dim') });
    colours = { up: css('--buy'), down: css('--sell') };
    pinAxis();
  }

  onMount(() => {
    const c = createChartEx<Time, ZonedScale>(el, timeAxis, {
      autoSize: true,
      timeScale: { minBarSpacing: 0.2, lockVisibleTimeRangeOnResize: true },
      handleScale: { pinch: false },
      rightPriceScale: { entireTextOnly: true },
      crosshair: { mode: CrosshairMode.Normal }
    }) as IChartApi;
    const format = { priceFormat: { type: 'custom' as const, minMove: 0.0001, formatter: pct }, priceLineVisible: false };
    bars = c.addSeries(HistogramSeries, { ...format, autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
      const range = original()?.priceRange;
      return range ? { priceRange: { minValue: Math.min(0, range.minValue), maxValue: Math.max(0, range.maxValue) } } : null;
    } });
    zero = bars.createPriceLine({ price: 0, lineWidth: 1, lineStyle: LineStyle.Solid, axisLabelVisible: false });
    line = c.addSeries(LineSeries, { ...format, lineWidth: 2, lastValueVisible: false }, 1);
    line.getPane().setStretchFactor(0.5);
    for (const pane of [0, 1]) c.priceScale('right', pane).applyOptions({ scaleMargins: { top: 0.2, bottom: 0.08 } });
    c.timeScale().subscribeVisibleLogicalRangeChange(readSoon);
    c.subscribeCrosshairMove((p) => (hover = p.point && p.time !== undefined ? timeMs(p.time) : undefined));
    // As on the price chart, by finger only.
    c.subscribeDblClick(() => finger && quick && void fullView.toggle());
    pageSwipes(c, el, () => fullView.on);
    pinched = pinchZoom(c, el, () => (days = 0));
    const panes = new ResizeObserver(() => {
      paneTop = c.panes()[0].getHeight();
      sumH = el.clientHeight - c.timeScale().height() - paneTop;
    });
    panes.observe(c.panes()[0].getHTMLElement()!);
    chart = c;
    paint();
    void document.fonts.ready.then(pinAxis);
    const back = lendCmds(command);
    return () => {
      back();
      panes.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(asking);
      chart = undefined;
      c.remove();
    };
  });
  $effect(() => { if (chart) onTheme(paint); });
  $effect(() => {
    const fontSize = chartFont();
    chart?.applyOptions({ layout: { fontSize } });
    el.style.setProperty('--axis-trim', `${Math.floor(5 + fontSize * 5 / 12)}px`);
    untrack(pinAxis);
  });
  $effect(() => { chart?.applyOptions(timeOptions(formats, step === DAY)); });

  $effect(() => {
    void market.coin;
    if (chart) untrack(restart);
  });
  $effect(() => {
    const [coin, back] = [market.coin, from];
    void [hour, attempt, socket.reconnects];
    if (spot || back === Infinity) return;
    let live = true;
    failed = false;
    // One request at a time, so none follow once the market or the view is left.
    const load = async (s: number): Promise<void> => {
      const got = await fundingHistory(coin, s);
      if (!live) return;
      const all = s <= back || (got.since === -Infinity && got.rows[0].time >= s);
      loaded = { ...got, coin, from: all ? Math.min(s, back) : s };
      if (!all) return load(s - CHUNK);
    };
    load(untrack(() => Math.min(history?.from ?? Infinity, Math.floor(now / CHUNK) * CHUNK))).catch((e) => {
      failed ||= live;
      console.warn('funding history not loaded', coin, e);
    });
    return () => { live = false; };
  });
  $effect(() => {
    void [points, colours, barZone];
    if (chart) untrack(draw);
  });
  // The page's other dialogs sit outside this element, so native fullscreen would hide one that still takes Enter.
  $effect(() => {
    if (fullView.native && ui.overlay && ui.overlay !== 'picker' && ui.overlay !== 'marketFunding') document.exitFullscreen().catch(() => {});
  });
</script>

<svelte:window onpointerup={release} onpointercancel={release} onkeydowncapture={(e) => {
  if (e.key !== 'Escape' || !fullView.on || (ui.overlay && ui.overlay !== 'marketFunding')) return;
  e.preventDefault();
  e.stopPropagation();
  void fullView.toggle();
}} />

{#snippet sum()}Cumulative <b>{pct(point.run - before(seen.first))}</b>{/snippet}

<div class="wrap" class:fullscreen={fullView.on} bind:this={wrapper} data-testid="funding-chart" data-bars={points.length} data-first={points[0]?.time ?? ''} data-view="{seen.first},{seen.last}">
  <div class="top"><div class="bar">
    {#if fullView.on}
      {#if ui.overlay === 'marketFunding'}<b class="coin"><Coin coin={market.coin} /></b>
      {:else}<button class="coin" aria-label="Markets" onclick={(e) => (e.currentTarget.blur(), (ui.overlay = 'picker'))}><Coin coin={market.coin} /></button>{/if}
    {/if}
    <span role="group" aria-label="Funding bars">
      {#each STEPS as [size, label] (size)}<button aria-pressed={step === size} onclick={(e) => (pickStep(size), e.detail && e.currentTarget.blur())}>{label}</button>{/each}
    </span>
    <span role="group" aria-label="Funding history range">
      {#each RANGES as [over, label] (over)}<button aria-pressed={days === over} onclick={(e) => (pick(over), e.detail && e.currentTarget.blur())}>{label}</button>{/each}
    </span>
    {#if !spot}<span class="now"><FundingRate {rate} prefix="market-" />{#if rate !== null}<span><span class="dim">APR</span> {fmtNum(rate * 24 * 365 * 100, 2)}%</span>{/if}</span>{/if}
    <button class="full" data-testid="funding-fullscreen" aria-label={fullView.label} aria-pressed={fullView.on} title={fullView.label} onclick={(e) => (e.currentTarget.blur(), void fullView.toggle())}><svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d={fullView.on ? 'M2 6h4V2m6 0v4h4M2 12h4v4m6 0v-4h4' : 'M2 7V2h5m4 0h5v5M2 11v5h5m4 0h5v-5'} /></svg></button>
  </div></div>
  <div class="plot" style:--axis="{axisW}px" style:--pane="{paneTop}px">
    <div class="chart" bind:this={el} role="slider" tabindex="0" aria-label="Funding chart time" aria-valuemin={1} aria-valuemax={Math.max(1, points.length)} aria-valuenow={index + 1}
         aria-valuetext={point ? `${when}. Funding ${point.hours ? pct(point.rate) : 'not published'}. APR ${apr}. Cumulative ${pct(point.run - before(seen.first))}.` : 'No funding history'}
         onpointerdowncapture={onpointerdown} onwheelcapture={onwheel} {onkeydown} onblur={clear}
         onfocus={(e) => { if (points.length && e.currentTarget.matches(':focus-visible')) stepTo(index); }}></div>
    {#if point}
      <div class="legends" data-testid="funding-legend" aria-hidden="true">
        <div><time datetime={new Date(point.time).toISOString()}><span class="wide">{when}</span><span class="brief">{brief.format(point.time)}</span></time> <span><span class="wide">Funding</span> <b class:buy={point.rate > 0} class:sell={point.rate < 0}>{point.hours ? pct(point.rate) : '—'}</b></span> <span>APR <b>{apr}</b></span>{#if low}<span class="sum">{@render sum()}</span>{/if}</div>
        {#if !low}<div class="sum" style:top="{paneTop + 1}px">{@render sum()}</div>{/if}
      </div>
    {/if}
    {#if spot}<p>Spot markets have no funding payments.</p>
    {:else if failed}<p class:note={point} role="alert">Funding history is unavailable. <button onclick={() => attempt++}>Retry</button></p>
    {:else if !history}<p role="status">Loading funding history…</p>
    {:else if !point}<p>No published funding history.</p>
    {:else if from < history.from}<p class="note" role="status">Loading…</p>{/if}
  </div>
  {#if fullView.on}
    {#if ui.overlay === 'picker'}<MarketPicker compare={false} />{/if}
    <Toasts />
  {/if}
</div>

<style>
  .wrap { position: relative; display: grid; grid-template-rows: auto minmax(0, 1fr); height: 100%; min-height: 0; overflow: hidden; font-variant-numeric: tabular-nums; }
  .fullscreen { position: fixed; inset: 0; z-index: 20; width: 100%; background: var(--panel); padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); }
  .top { container-type: inline-size; min-width: 0; }
  .bar { display: flex; align-items: center; gap: 0 10px; padding: 4px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  .bar > span { display: inline-flex; align-items: center; }
  .bar button { background: none; color: var(--dim); }
  .bar button:hover { color: var(--bright); }
  .bar button[aria-pressed='true']:not(.full) { color: var(--accent); font-weight: 700; }
  .bar span + span { padding-left: 10px; border-left: 1px solid var(--line); }
  .bar .coin { min-width: 0; padding: 4px 6px; overflow: hidden; color: var(--bright); font-weight: 600; text-overflow: ellipsis; }
  .bar .now { gap: 10px; margin-left: auto; border: 0; }
  .full { display: grid; place-items: center; min-width: 32px; min-height: 32px; }
  .plot { container-type: inline-size; position: relative; min-height: 0; overflow: hidden; }
  .chart { position: absolute; inset: 0; isolation: isolate; }
  .chart:focus-visible { outline-offset: -2px; }
  .legends { position: absolute; inset: 4px var(--axis) auto 8px; z-index: 1; color: var(--dim); font: var(--fs)/1.4 var(--mono); pointer-events: none; }
  .legends > div { display: flex; flex-wrap: wrap; gap: 0 10px; width: fit-content; margin-left: -4px; padding: 0 4px; background: color-mix(in srgb, var(--bg) 88%, transparent); border-radius: var(--radius); }
  .legends > .sum { position: absolute; flex-wrap: nowrap; white-space: nowrap; }
  .legends b { color: var(--bright); font-weight: 400; }
  .legends .buy { color: var(--buy-text); }
  .legends .sell { color: var(--sell-text); }
  .brief { display: none; }
  .sum b { color: var(--warn-text); }
  p { position: absolute; inset: 0 var(--axis) 0 0; z-index: 1; display: flex; align-items: center; justify-content: center; gap: 8px; margin: 0; padding: 0 16px; color: var(--dim); text-align: center; pointer-events: none; }
  p.note { inset: auto auto calc(100% - var(--pane) + 4px) 4px; padding: 0 4px; background: color-mix(in srgb, var(--bg) 88%, transparent); border-radius: var(--radius); }
  p button { flex: none; color: var(--text); pointer-events: auto; }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .chart { right: calc(-1 * var(--axis-trim, 10px)); }
    .legends { font-size: max(8px, min(calc(var(--fs) * 0.929), 3.7cqi)); }
    .legends > div { gap: 0 7px; }
    .bar { gap: 0 4px; padding: 2px 4px; }
    .bar button { min-width: 34px; min-height: 36px; padding: 2px; }
  }
  @container (max-width: 44em) or (max-width: 580px) {
    .bar { flex-wrap: wrap; }
    .bar::after { content: ''; width: 100%; }
    .full { margin-left: auto; }
    .bar .coin { order: 1; flex: 1 1 3em; padding: 0 5px; text-align: left; }
    .bar .now { order: 1; margin: 0; padding: 0 5px 4px; }
    .wide { display: none; }
    .brief { display: inline; }
  }
</style>
