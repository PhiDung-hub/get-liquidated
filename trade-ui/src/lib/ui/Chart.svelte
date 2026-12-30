<script module lang="ts">
  export type ChartCmd = 'reset' | 'back' | 'forward' | 'zoomIn' | 'zoomOut' | 'zoomInBoth' | 'zoomOutBoth' | 'log' | 'percent' | 'invert' | 'up' | 'down' | 'indicators' | 'fullscreen';
  let active: ((cmd: ChartCmd) => void) | undefined;
  export const chartCmd = (cmd: ChartCmd) => active?.(cmd);
  /** Gives the chart keys to another chart until the function it returns runs. */
  export function lendCmds(run: (cmd: ChartCmd) => void) {
    const lent = active;
    active = run;
    return () => { if (active === run) active = lent; };
  }
</script>

<script lang="ts">
  import { flushSync, onMount, tick, untrack } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { createChartEx, CandlestickSeries, CrosshairMode, HistogramSeries, PriceScaleMode, TrackingModeExitMode, type AutoscaleInfo, type Time, type IChartApi, type IPriceScaleApi, type ISeriesApi, type Logical, type MouseEventParams, type UTCTimestamp } from 'lightweight-charts';
  import { positionOf } from '$lib/account/inventory.svelte';
  import Coin from './Coin.svelte';
  import MarketPicker from './MarketPicker.svelte';
  import { Paged } from './tables.svelte';
  import { market } from '$lib/market/market.svelte';
  import { listed, meta, nameOf, notListed, isSpot, quoteOf } from '$lib/market/meta.svelte';
  import { ALL_INTERVALS, MS, barOffset, barStart, candleFeed, candleSnapshot, ivGroup, ivLabel, ivName, snapshotFrom, withGap, type Bar, type Interval } from '$lib/market/candles';
  import { withHistory } from '$lib/market/flow';
  import { CHUNK, oldestChunk, fundingHistory, fundingValues, publishedHour, type FundingHistory } from '$lib/market/fundingHistory';
  import { flow } from '$lib/market/watch.svelte';
  import { extremesOn, settings, persist } from '$lib/settings/settings.svelte';
  import { fmtCompact, fmtIn, fmtNum, fmtPct, fmtPx, fmtSz, pxDecimals } from '$lib/util/format';
  import { toast } from './toast.svelte';
  import { isTouch, phone as narrow, pressedOn, strayTap } from './touch';
  import { rateLimited, socket } from '$lib/transport/ws.svelte';
  import { modal, openSettings, ui } from './state.svelte';
  import { chartFont } from './display.svelte';
  import Menu, { menuOpen } from './order/Menu.svelte';
  import { cancelLine, lineLabels, measured, positionLines, SETTLE, signed, toggleGroup } from './chart/positionLines.svelte';
  import { bindingsFor, keyLabel, type ActionId } from '$lib/hotkeys/keymap';
  import { armed, setArmed } from '$lib/hotkeys/armed.svelte';
  import { session } from '$lib/session/session.svelte';
  import ZenToggle from './ZenToggle.svelte';
  import { chartTools, escapeChart, pickSelected } from './chart/tools.svelte';
  import { clearMeasure, measure } from './chart/measure.svelte';
  import { armTool, clearDrawings, deleteSelected, drawings } from './chart/drawings.svelte';
  import { logicalToTime, timeToLogical } from './chart/geometry';
  import GoTo from './chart/GoTo.svelte';
  import Toasts from './Toasts.svelte';
  import { RANGES, ZonedScale, formatsIn, rangeInterval, reachInterval, timeMs, timeOptions, today, utcDate, zoned } from './chart/ranges';
  import { compareLines, compareView, compared, leftWidth, toggleCompare } from './chart/compare.svelte';
  import { aiMarks, aiView } from './chart/aiMarks.svelte';
  import { agent, annotationChat, askBlocked, noAi, noCopilot, type Selection } from '$lib/agent/agent.svelte';
  import Dock, { dock } from '$lib/ui/ai/Dock.svelte';
  import AnnotationChat from './ai/AnnotationChat.svelte';
  import { coach, demoLevels } from './ai/setups.svelte';
  import { collectSelection } from './chart/selection';
  import { fullScreen, pageSwipes, pinchZoom } from './chart/frame.svelte';
  import { axisWidth, chartColours, css, onTheme } from './chart/theme.svelte';
  import { fillHover, fillMarkers, netOf } from './chart/fillMarkers.svelte';
  import { DEFS, inputsText, plotName, plotStyle, type Study } from '$lib/market/studies';
  import { buildStudies, drawFlowStudy, drawStudy, removeStudies, styleStudy, valueDigits, volumeAxis, type Inst } from './chart/studyLayer';
  import Indicators, { addStudy, removeStudy, toggleStudy } from './chart/Indicators.svelte';
  import StudySettings from './chart/StudySettings.svelte';
  const SCALES = [['invert', 'inv', 'Invert scale', 'chartInvert'], ['percent', 'pct', 'Percent scale', 'chartPercent'], ['log', 'log', 'Log scale', 'chartLog']] as const;
  const MODES = { normal: PriceScaleMode.Normal, log: PriceScaleMode.Logarithmic, percent: PriceScaleMode.Percentage };
  const scaleMode = $derived(MODES[settings.chart.scaleMode]);
  const setScale = (m: keyof typeof MODES) => ((settings.chart.scaleMode = m), persist());
  let scaleMenu = $state(false);
  $effect(() => { if (ui.overlay) scaleMenu = false; });
  const RETRY_MS = [2000, 5000, 15000, 30000];
  const keys = (id: ActionId) => bindingsFor(id).map(keyLabel).join(' / ') || 'no key';
  const keyed = (id: ActionId, rest: string) => (bindingsFor(id).length ? `${keys(id)}; ${rest}` : rest);
  const TOOLS = [['h', 'M2 9h5.5m3 0H16M7.5 9a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0', 'Horizontal line', 'drawH'], ['v', 'M9 2v5.5m0 3V16M9 7.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 1 0 0-3', 'Vertical line', 'drawV'], ['trend', 'M4.1 13.9 13.9 4.1M1.5 15a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M13.5 3a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0', 'Trend line', 'drawTrend'], ['fib', 'M2 3h14M2 7h9M2 11h11M2 15h14', 'Fib retracement', 'drawFib']] as const;
  const commonZones = ['UTC', 'Asia/Singapore', 'Asia/Ho_Chi_Minh', 'Asia/Tokyo', 'Europe/London', 'America/New_York'];
  let now = $state(0);
  let localZone = $state('UTC');
  let allZones = $state<string[]>([]);
  const timezone = $derived(settings.chart.timezone === 'local' ? localZone : settings.chart.timezone);
  const dateOnly = $derived(MS[settings.chart.interval] >= MS['1d']);
  const barZone = $derived(dateOnly ? 'UTC' : timezone);
  const zoneFormats = $derived(formatsIn(timezone, barZone));
  // Zone offsets change on a quarter hour (Lord Howe's DST starts at :30 UTC), so the label is recomputed only then.
  const quarterNow = $derived(Math.floor(now / 900_000));
  const barTime = (t: number, interval: string = settings.chart.interval) => (MS[interval as Interval] >= MS['1d'] ? utcDate : zoneFormats.full).format(t);
  const offsetAt = (format: Intl.DateTimeFormat, at: number) =>
    format.formatToParts(at).find((part) => part.type === 'timeZoneName')!.value.replace('GMT', 'UTC').replace(/^UTC[+-]0$/, 'UTC');
  const clockOffset = $derived(offsetAt(zoneFormats.offset, quarterNow * 900_000));
  const otherZones = $derived([...new Set([...allZones, settings.chart.timezone])].filter((zone) => zone !== 'local' && !commonZones.includes(zone)).sort());
  let offsets = $state.raw(new Map<string, string>());
  let offsetsQuarter = -1;
  function prepareZoneOffsets() {
    const at = Date.now();
    const quarter = Math.floor(at / 900_000);
    if (quarter === offsetsQuarter && offsets.has(settings.chart.timezone)) return;
    const labels = new Map<string, string>();
    for (const zone of ['local', ...commonZones, ...otherZones]) {
      const format = new Intl.DateTimeFormat('en-GB', { timeZone: zone === 'local' ? undefined : zone, timeZoneName: 'shortOffset' });
      const offset = offsetAt(format, at);
      labels.set(zone, offset === 'UTC' ? 'UTC+0' : offset);
    }
    offsetsQuarter = quarter;
    // Native select popups can open on pointerdown before Svelte flushes pending text.
    flushSync(() => (offsets = labels));
  }
  const zoneLabel = (zone: string) => {
    const offset = offsets.get(zone);
    if (zone === 'local') return `Local (${localZone.replaceAll('_', ' ')}${offset ? `, ${offset}` : ''})`;
    const name = zone.replaceAll('_', ' ');
    return offset ? `${name} (${offset})` : name;
  };
  onMount(() => {
    localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    allZones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : commonZones;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => (now = Date.now(), timer = setTimeout(tick, 60_000 - (now % 60_000)));
    tick();
    return () => clearTimeout(timer);
  });
  let el: HTMLDivElement;
  // The right axis is one width across all panes, so a visible study's labels count too.
  let pinned = '';
  const studyLabels = () => [...new Set(insts.flatMap((k) => k.study.hidden ? [] : k.def.percent ? ['-0.0000%'] : k.def.flow || k.def.key === 'obv' ? ['-00.000M'] : k.def.pane === 'own' && !k.def.range ? ['-0000.00'] : []))];
  const pinAxes = (c: IChartApi) => {
    const close = bars.at(-1)?.close;
    if (!close) return;
    const font = chartFont();
    const family = css('--mono');
    const shape = candles.priceFormatter().format(close).replace(/\d/g, '0');
    const right = [scaleMode === PriceScaleMode.Percentage ? '-00.00%' : `${shape}0`, ...studyLabels()];
    const key = `${font}|${family}|${right}`;
    if (pinned === key) return;
    pinned = key;
    c.priceScale('right').applyOptions({ minimumWidth: axisWidth(font, right) });
    c.priceScale('left').applyOptions({ minimumWidth: axisWidth(font, ['-00.00%']) });
  };
  let wrapper: HTMLDivElement;
  const fullView = fullScreen(() => wrapper, 'chart');
  const fullscreen = $derived(fullView.on);
  let chart = $state<IChartApi>();
  const timeAxis = new ZonedScale();
  let chartWidth = $state(0);
  let copilotButtonWidth = $state<number>();
  /** On a phone it is a sheet of the page, which a full-screen chart would cover. */
  function openCopilot() {
    if (fullscreen) fullView.toggle();
    if (narrow.current) ui.overlay = 'copilot';
    else ui.panelTab = 'ai';
  }
  const discuss = (markId: string) => (noAi() ? openCopilot() : void (annotationChat.markId = markId));
  const unfolded = new MediaQuery('(min-width: 600px) and (min-height: 600px)');
  const canCompare = $derived(!narrow.current || unfolded.current);
  $effect(() => {
    if (!canCompare && ui.overlay === 'compare') ui.overlay = null;
  });
  const pinnedIntervals = $derived(narrow.current ? settings.chart.pinnedIntervals : settings.chart.desktopPinnedIntervals);
  let pinCapacity = $state(0);
  let candles: ISeriesApi<'Candlestick'>;
  const chooseInterval = (interval: Interval) => { settings.chart.interval = interval; persist(); };
  const pinInterval = (interval: Interval) => {
    const pins = pinnedIntervals;
    if (narrow.current && !pins.includes(interval) && pins.length >= 9) return void toast.info('Unpin a timeframe before adding another (maximum 9).');
    const next = ALL_INTERVALS.filter((i) => i === interval ? !pins.includes(i) : pins.includes(i));
    if (narrow.current) settings.chart.pinnedIntervals = next;
    else settings.chart.desktopPinnedIntervals = next;
    persist();
  };
  const inlineIv = $derived(pinnedIntervals.slice(0, pinCapacity).includes(settings.chart.interval));
  function fitPinnedIntervals(toolbar: HTMLDivElement) {
    void [pinnedIntervals, settings.chart.interval, narrow.current, compact, fullscreen, showZen];
    const measure = () => {
      if (!toolbar.clientWidth) return;
      const style = getComputedStyle(toolbar), gap = parseFloat(style.columnGap) || 0;
      const children = [...toolbar.children] as HTMLElement[];
      const fixed = children.filter((child) => !child.classList.contains('iv'));
      let available = toolbar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - gap * Math.max(0, fixed.length - 1);
      for (const child of fixed) {
        const css = getComputedStyle(child);
        available -= child.getBoundingClientRect().width;
        if (!child.matches('.chart-full, .tools')) available -= (parseFloat(css.marginLeft) || 0) + (parseFloat(css.marginRight) || 0);
        if (child.matches('.tools') && narrow.current) available -= 4;
      }
      const trigger = toolbar.querySelector<HTMLButtonElement>('.iv-menu button')!;
      const labelWidth = trigger.getBoundingClientRect().width - parseFloat(getComputedStyle(trigger).minWidth);
      const selected = pinnedIntervals.indexOf(settings.chart.interval);
      const pins = children.filter((child) => child.classList.contains('iv'));
      let count = 0;
      for (const [index, button] of pins.entries()) {
        available -= button.getBoundingClientRect().width + gap;
        // Including the selected pin frees its label's space in the menu trigger.
        const reclaimed = selected >= 0 && index >= selected ? labelWidth : 0;
        if (available + reclaimed >= 0) count = index + 1;
      }
      pinCapacity = count;
    };
    const observer = new ResizeObserver(measure);
    let active = true;
    void tick().then(() => {
      if (!active) return;
      observer.observe(toolbar);
      for (const child of toolbar.children) observer.observe(child);
      measure();
    });
    return () => { active = false; observer.disconnect(); };
  }
  $effect(() => { if (chart) volume.applyOptions({ visible: settings.chart.volume }); });
  let volume: ISeriesApi<'Histogram'>;
  let bars = $state.raw<Bar[]>([]);
  let barsVersion = $state(0);
  let times: number[] = [];
  let timesOf: Bar[] = [];
  /** The bars' open times, listed again only when a bar was added: every repaint and pointer move asks for them. */
  function barTimes() {
    if (timesOf !== bars || times.length !== bars.length) [timesOf, times] = [bars, bars.map((b) => b.time)];
    return times;
  }
  const coachBars = $derived.by(() => {
    void barsVersion;
    return coach.open && coach.mode === 'metrics' ? bars.slice() : [];
  });
  let loadedFrom = 0;
  let insts: Inst[] = [];
  let count = $state(0);
  let barCount = $state(0);
  let priceRange = $state('');
  let timeRange = $state('');
  let cvdBars = $state(0);
  let oidBars = $state(0);
  let paneCount = $state(1);
  let crosshair = $state('');
  let decimals = $state(2);
  let retrying = $state(false);
  let empty = $state(false);
  let axisW = $state(0);
  let axisL = $state(0);
  let paneTop = $state<Record<string, number>>({});
  let priceH = $state(0);
  let kickLines = () => {};
  let legendH = $state(0);
  let ohlcH = $state(0);
  let fillCardH = $state(0);
  let fillCardW = $state(0);
  /** How many fills the card lists: on a short chart, only what its totals leave room for. */
  const fillRows = (fills: number, sides: number) => {
    const line = Math.max(8, settings.display.fs * 0.929) * 1.5 + 1;
    const totals = fills > 1 ? 1 + sides + (sides > 1 ? 3 : 0) : 0;
    // Besides them: its padding and rule, a heading and the '+N more' line.
    return Math.max(fills > 1 ? 0 : 1, Math.min(narrow.current ? 5 : 8, Math.floor((chartHeight - 30) / line) - totals - 2));
  };
  let chartHeight = $state(0);
  let hoverTime: number | null = null;
  const scale = $state({ invert: false });
  /** The first visible candle's close, 0% on the % scale, and the one its grid labels were last made from. */
  let firstClose = 0, labelledFrom = 0;
  const firstShown = () => bars[Math.max(0, Math.floor(chart?.timeScale().getVisibleLogicalRange()?.from ?? 0))];
  const fromFirst = (price: number, digits = 2) => `${((price / firstClose - 1) * 100).toFixed(digits).replace('-', '\u2212')}%`;
  /** On %, only the labels change: lightweight-charts' own Percentage mode starts every average at 0% on its first visible value, away from its real height. */
  const labelPrices = () => candles.applyOptions({ priceFormat: scaleMode === MODES.percent ? {
    type: 'custom', minMove: 10 ** -decimals, formatter: (price: number) => fromFirst(price),
    // A third digit where two would repeat a label.
    tickmarksFormatter: (prices: number[]) => (labelledFrom = firstClose, prices.map((price) => fromFirst(price, Math.abs(prices[0] - prices[1]) < firstClose / 1e4 ? 3 : 2)))
  } : { type: 'price', precision: decimals, minMove: 10 ** -decimals } });
  let logOffset = 4;
  let autoPriceRange: { minValue: number; maxValue: number } | null = null;
  const trackedScales = new WeakSet<object>();
  function trackPriceRanges(c: IChartApi) {
    for (const series of c.panes()[0].getSeries()) {
      if ((series.options().priceScaleId ?? 'right') !== 'right' || trackedScales.has(series)) continue;
      trackedScales.add(series);
      const provider = series.options().autoscaleInfoProvider;
      series.applyOptions({ autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
        const info = provider ? provider(original) : original();
        if (series === candles) autoPriceRange = null;
        const range = info?.priceRange;
        if (range) {
          autoPriceRange = {
            minValue: Math.min(autoPriceRange?.minValue ?? Infinity, range.minValue),
            maxValue: Math.max(autoPriceRange?.maxValue ?? -Infinity, range.maxValue)
          };
        }
        if (autoPriceRange) {
          // Match 5.2's log formula before getVisibleRange rounds its bounds to the price tick.
          const span = autoPriceRange.maxValue - autoPriceRange.minValue || 10 * 10 ** -decimals;
          logOffset = span >= 1 || span < 1e-15 ? 4 : 4 + Math.ceil(Math.abs(Math.log10(span)));
        }
        return info;
      } });
    }
  }
  let applied = $state({ mode: '', invert: false });
  let legend = $state<{ bar: Bar; vals: Record<string, string>; cols: Record<string, string>; focused: boolean }>();
  const candleHeld = $derived(!!legend?.focused);
  $effect(() => {
    void [legendH, candleHeld];
    untrack(kickLines);
  });
  const loadCoach = () => import('./ai/ChartCoach.svelte').then((m) => m.default).catch(() => { coach.open = false; toast.error('Chart coach could not load. Reload the page and try again.'); return null; });
  const showZen = $derived(!narrow.current && fullscreen);
  const showArm = $derived(showZen && !!session.master && !isTouch());
  // The top bar's three widths, by the plot's own width (a desktop chart column can be narrow too) less the view controls.
  const compact = $derived(chartWidth > 0 && chartWidth < 560);
  const inlineRanges = $derived(chartWidth >= Math.max(672, 48 * settings.display.fs));
  const room = $derived(chartWidth - (narrow.current || showZen ? 6 * settings.display.fs : 0) - (showArm ? 6.5 * settings.display.fs : 0) - (narrow.current ? 0 : 32) - (fullscreen ? 64 : 0) - (copilotButtonWidth ?? 0));
  const shortCompare = $derived(compact && room < 17.5 * settings.display.fs);
  const blocked = $derived(askBlocked());
  const toggleTool = (t: Parameters<typeof armTool>[0]) => (drawings.tool === t ? escapeChart() : armTool(t));
  type RailItem = { id: string; d: string; label: string; title: string; on?: boolean; off?: boolean; act: () => unknown; sep?: boolean };
  const picked = $derived(pickSelected());
  const ruler: RailItem = $derived({ id: 'draw-ruler', d: 'M2.5 12.5 12.5 2.5l3 3-10 10zM5.5 9.5 7 11M8 7l1.5 1.5M10.5 4.5 12 6', label: 'Measure', title: narrow.current ? 'Measure (drag on the chart)' : 'Measure (Shift+drag; Esc cancels)', on: drawings.tool === 'ruler', act: () => toggleTool('ruler'), sep: true });
  const railItems: RailItem[] = $derived([
    ...(narrow.current ? [ruler] : []),
    ...(noAi() ? [] : [
      { id: 'ask-ai', d: 'M3 4h12v8H8.5L5 15v-3H3z', label: 'Ask AI about a chart point or zone', title: blocked || `Ask AI: click a candle for a point or drag a zone (${keyed('askAi', 'Esc cancels')})`, on: drawings.tool === 'ask', off: !!blocked, act: () => (blocked ? toast.error(blocked) : toggleTool('ask')), sep: !picked },
      ...(picked ? [{ id: 'ask-selected', d: 'M3 4h12v8H8.5L5 15v-3H3zM9 6v4M7 8h4', label: 'Ask AI about the selected drawing or measure', title: blocked || 'Ask AI about what is selected: the drawing or the measured range, with the candles, orders and fills inside it', off: !!blocked, act: () => (blocked ? toast.error(blocked) : Object.assign(annotationChat, { markId: null, pending: picked })), sep: true }] : []),
    ]),
    ...TOOLS.map(([tool, d, text, action]) => ({ id: `draw-${tool}`, d, label: text, title: `${text} (${keyed(action, 'Esc cancels')})`, on: drawings.tool === tool, act: () => toggleTool(tool) })),
    ...(narrow.current ? [] : [ruler]),
    { id: 'draw-eraser', d: 'm3 10.5 6.75-7.5 5.25 5.25-6.75 7.5H5.25l-2.25-3zm3.75-3.75 5.25 5.25M8.25 15.75h7.5', label: 'Erase drawing', title: 'Eraser (Ctrl+Z undoes, Esc exits)', on: drawings.tool === 'eraser', act: () => toggleTool('eraser') },
    { id: 'draw-clear', d: 'M3.5 5h11M7 5V3.5h4V5m-6 0 .7 9.5h6.6L13 5M7.8 7.5v5M10.2 7.5v5', label: drawings.sel ? 'Delete selected drawing' : 'Delete all drawings', title: drawings.sel ? 'Delete the selected drawing (Ctrl+Z undoes)' : `Delete all ${market.coin} drawings (Ctrl+Z undoes)`, off: !drawings.list.length, act: () => (drawings.sel ? deleteSelected() : clearDrawings()) }
  ]);
  // A rail shorter than its tools folds the rest behind ⋯: a slot is a button and its 2px gap, the two rules take 18px.
  let railH = $state(0);
  let railMore = $state(false);
  const coarse = new MediaQuery('pointer: coarse');
  const railShut = $derived(narrow.current && settings.display.minimized.tools);
  const railFit = $derived.by(() => {
    if (railShut) return 0;
    const slot = narrow.current ? 30 : coarse.current ? 36 : 32;
    return railItems.length * slot + 24 <= railH ? railItems.length : Math.max(0, Math.floor((railH - 6) / slot) - 1);
  });
  const openGroup = $derived(lineLabels.groups.find((g) => g.key === lineLabels.open));
  // A tap on the position label shows its close ✕ for a while; it ignores taps for 400 ms, so the second tap of a double tap cannot close.
  let revealed = $state(0);
  let revealTimer: ReturnType<typeof setTimeout> | undefined;
  function showClose() {
    revealed = performance.now();
    clearTimeout(revealTimer);
    revealTimer = setTimeout(() => (revealed = 0), 4000);
  }
  // A tap makes the browser hover the label, which shows the ✕, and then lands on it, so only a press that began on the ✕ (or a key) opens the Close dialog.
  let closePressed = false;
  // The second click of a double click beside a dialog, or on a market in the list, lands on the chart once those have closed.
  const strayClose = (e: MouseEvent) => strayTap(e, '.tag .x, .row .x');
  // The open list is sized by its text, which a cancel changes on the other rows too: its width, row heights and order hold while it keeps a cancelled row, or the next ✕ moves from under the pointer.
  const holds = (rows: GroupRow[]) => rows.some((r) => r.gone);
  let listW = $state(0);
  let rowH = $state.raw(new Map<string, number>());
  const cancelShown = (e: MouseEvent & { currentTarget: HTMLElement }, order: Parameters<typeof cancelLine>[0]) => {
    e.currentTarget.blur();
    if (strayClose(e)) return;
    if (e.detail && e.timeStamp - slid < SETTLE) return void toast.info('Orders just moved: check the row, then press again');
    listW = e.currentTarget.closest('.rows')?.getBoundingClientRect().width ?? 0;
    rowH = new Map(rowEls().map((r) => [r.dataset.oid!, r.getBoundingClientRect().height]));
    cancelLine(order);
  };
  const closeShown = (e: MouseEvent & { currentTarget: HTMLElement }) => {
    e.currentTarget.blur();
    if (strayClose(e)) return;
    if (!closePressed && e.detail) return;
    if (!listed(market.coin)) return void toast.error(notListed(market.coin));
    ui.overlay = { kind: 'close', coin: market.coin, limit: false, pick: true };
  };
  type GroupRow = (typeof lineLabels.groups)[number]['rows'][number];
  /** A view order only: # keeps each order's place in fill order, which the effects and totals are computed in. */
  let groupSort = $state<1 | 0 | -1>(0);
  const cycleSort = () => (groupSort = groupSort === 0 ? -1 : groupSort === -1 ? 1 : 0);
  let groupThrough = $state<number | null>(null);
  let sorted: string[] = [];
  const sortRows = (rows: GroupRow[]) => {
    const numbered = rows.map((r, n) => ({ r, n }));
    const dir = groupSort;
    if (!dir) return numbered;
    const by = holds(rows) ? (r: GroupRow) => sorted.indexOf(r.key) : (r: GroupRow) => dir * (r.pnl ?? 0);
    numbered.sort((a, b) => by(a.r) - by(b.r) || a.n - b.n);
    sorted = numbered.map(({ r }) => r.key);
    return numbered;
  };
  // When the rows shown last changed places, by a fill or a move in a sorted list, or with the whole list as the price scale moves: a press then on its way was aimed at another row.
  let slid = -SETTLE;
  let places = '';
  let drawnAt = { x: 0, y: 0 };
  $effect(() => {
    const now = openGroup ? sortRows(openGroup.rows).map(({ r }) => r.key).join() : '';
    const { vx: x, vy: y } = (!narrow.current && openGroup) || { vx: 0, vy: 0 };
    const moved = Math.hypot(x - drawnAt.x, y - drawnAt.y) > 4;
    if (now !== places || moved) slid = performance.now();
    if (moved) drawnAt = { x, y };
    places = now;
  });
  // A row that moves when another leaves or joins the open list slides there from its last place. Svelte drops a leaving row before any effect runs,
  // so places are re-measured after everything that moves the list (a flip, its tag, a resize, a scroll) and compared when the rows change.
  let rowKeys = '';
  const listing = $derived(!!openGroup);
  let rowPage = $state.raw(new Paged());
  $effect(() => { if (listing) return () => void (rowPage = new Paged()); });
  let rowTops = new Map<string, number>();
  const rowEls = () => [...document.querySelectorAll<HTMLElement>('[data-testid=group-row]')];
  const topOf = (r: HTMLElement) => r.parentElement!.getBoundingClientRect().top + r.offsetTop - r.parentElement!.scrollTop;
  const measureRows = () => (rowTops = new Map(rowEls().map((r) => [r.dataset.oid!, topOf(r)])));
  $effect(() => {
    const g = openGroup;
    void [g?.y, g?.up, g?.room, chartWidth, lineLabels.size];
    const keys = g?.rows.map((r) => r.key).join() ?? '';
    untrack(() => {
      if (keys !== rowKeys)
        // A row still sliding starts from where it is drawn. All are read first: each slide would make the next read lay the list out again.
        for (const [r, dy] of rowEls().map((r) => [r, (rowTops.get(r.dataset.oid!) ?? NaN) - topOf(r) + new DOMMatrixReadOnly(getComputedStyle(r).transform).m42] as const)) {
          if (Math.abs(dy) > 1) r.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 180, easing: 'ease-out' });
        }
      rowKeys = keys;
      measureRows();
    });
  });
  // A sheet whose group dissolved (it went without the user closing it) leaves its scrim up for a moment, so a tap meant for its rows hits nothing.
  let shield = $state(false);
  let sheet: string[] = [];
  $effect(() => {
    const members = narrow.current && openGroup ? openGroup.members : [];
    if (sheet.length && !members.length && !untrack(() => lineLabels.groups).some((g) => g.members.some((m) => sheet.includes(m)))) (shield = true), setTimeout(() => (shield = false), 400);
    sheet = members;
  });
  // A hidden chart (another phone tab) keeps no list open.
  $effect(() => {
    if (!chartWidth) untrack(() => (lineLabels.open = ''));
  });
  let pinched: ReturnType<typeof pinchZoom> | undefined;
  let legendOpen = $state(!narrow.current);
  let studyActions = $state<string | null>(null);
  /** The press now ending was a drawing tool's, which is put away before that press's click. */
  let toolPress = false;
  // Rows past the price pane would cover the volume and pane legends, so they fold into the ▾ +N count, as Hyperliquid's legend does.
  let legendBox = $state<HTMLElement>();
  let cut = $state(0);
  // ▾ +N first lists every row in a scrolling legend; the next click folds it.
  let legendAll = $state(false);
  const legendRoom = $derived((paneTop.volume || priceH) - 2);
  $effect(() => {
    const box = legendBox;
    const room = legendRoom;
    void [legendH, legendOpen, legendAll, priceRows, compareView.rows, biases.length];
    if (!box || !priceH) return;
    untrack(() => {
      const rows = [...box.children].slice(1) as HTMLElement[];
      for (const r of rows) r.style.display = '';
      const over = legendAll ? [] : rows.filter((r) => r.offsetTop + r.offsetHeight > room && (narrow.current || !r.matches(':hover')));
      const opened = over.find((r) => r.dataset.id === studyActions);
      if (opened) {
        legendAll = true;
        tick().then(() => (box.scrollTop = opened.offsetTop + opened.offsetHeight - box.clientHeight));
      }
      for (const r of over) r.style.display = 'none';
      cut = over.length;
    });
  });
  const NO_RATES: FundingHistory = { rows: [], since: Infinity };
  let rateHist = NO_RATES;
  let rateCoin = '';
  let rateFrom = $state(0);
  let rateStatus = $state('');
  const rateHour = $derived(publishedHour(now));
  let rateTry = $state(0);
  const spot = $derived(isSpot(market.coin));
  const ratesOn = $derived(settings.chart.studies.some((s) => DEFS[s.type].data && !s.hidden) && !spot);
  const fundingOn = $derived(settings.chart.studies.some((s) => DEFS[s.type].data === 'funding' && !s.hidden) && !spot);
  const pctRate = (v: number | null | undefined) => v == null ? '—' : `${(v * 100).toFixed(4)}%`;
  const livePremium = $derived(market.ctx?.oraclePx ? (market.ctx.markPx - market.ctx.oraclePx) / market.ctx.oraclePx : null);
  let merged = $state.raw(withHistory(flow.now, flow.hist));
  let buy = '';
  let sell = '';

  const time = (b: { time: number }) => (b.time / 1000) as UTCTimestamp;
  const toCandle = (b: Bar) => ({ time: time(b), open: b.open, high: b.high, low: b.low, close: b.close });
  let volUp = '';
  let volDown = '';
  const usdVol = (b: Bar) => `≈$${fmtCompact((b.volume * (b.high + b.low + b.close)) / 3)}`;
  const toVol = (b: Bar) => ({ time: time(b), value: b.volume, color: b.close >= b.open ? volUp : volDown });

  // Hyperliquid's volume palette in its theme (--vol-up/down); the other themes use their buy and sell colors at 40%.
  const volColours = () => [css('--vol-up') || css('--buy') + '66', css('--vol-down') || css('--sell') + '66'];
  const theme = () => ({ buy, sell, decimals });
  const candleColours = () => ({ upColor: css('--chart-up'), downColor: css('--chart-down'), wickUpColor: css('--chart-up'), wickDownColor: css('--chart-down') });

  // The legend's rows: each study with its effective plot styles, price-pane ones under OHLC and own-pane ones at their pane's top.
  const rows = $derived(settings.chart.studies.filter((s) => !DEFS[s.type].data || !spot).map((s) => ({ s, def: DEFS[s.type], plots: DEFS[s.type].plots.map((_, n) => plotStyle(s, n)) })));
  const priceRows = $derived(rows.filter((r) => r.def.pane === 'price'));
  const biases = $derived(aiView.marks.filter((mark) => mark.type === 'bias'));
  const studiesView = $derived(JSON.stringify(rows.map(({ s, plots }) => ({ id: s.id, type: s.type, inputs: s.inputs, plots: plots.map(({ on, color, width, style }) => ({ on, color, width, style })), hidden: !!s.hidden }))));
  function toggleFunding() {
    const funding = settings.chart.studies.filter((s) => s.type === 'Funding');
    if (fundingOn) funding.forEach((s) => removeStudy(s.id));
    else if (funding.length) toggleStudy(funding[0].id);
    else { const why = addStudy('Funding'); if (why) toast.error(why); }
  }
  /** A phone's closed row names only the numbers set; opening it lists every setting. */
  const numbersOf = (s: Study) => DEFS[s.type].inputs.filter((i) => i.kind !== 'enum' && !(i.id === 'offset' && !s.inputs.offset)).map((i) => s.inputs[i.id]).join(' ');
  const openStudy = (id: string) => (ui.overlay = { kind: 'study', id });
  const toggleIndicators = () => (ui.overlay = ui.overlay === 'indicators' ? null : 'indicators');
  const studyId = $derived.by(() => { const m = modal(); return m?.kind === 'study' ? m.id : null; });
  // The page's other dialogs sit outside this element, so native fullscreen would hide one that still takes Enter.
  $effect(() => {
    if (fullView.native && ui.overlay && studyId === null && !['picker', 'compare', 'indicators', 'goto', 'marketFunding'].includes(ui.overlay as string)) document.exitFullscreen().catch(() => {});
  });
  const hhmm = (t: number) => zoneFormats.clock.format(t);
  const stamp = (t: number) => {
    const parts = Object.fromEntries(zoneFormats.parts.formatToParts(t).map((part) => [part.type, part.value]));
    return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  };
  const when = (t: number) => (stamp(t).slice(0, 5) === stamp(Date.now()).slice(0, 5) ? hhmm(t) : stamp(t));
  function since(t: number | null) {
    const start = t === null ? `${hhmm(flow.now.start)} ${timezone}` : dateOnly ? utcDate.format(t) : `${stamp(t)} ${timezone}`;
    const gap = merged.gaps.at(-1);
    return gap === undefined ? `since ${start}` : `since ${start} · gap ${dateOnly ? utcDate.format(gap) : when(gap)}`;
  }
  const pair = (r: { from: number; to: number } | null) => (r ? `${r.from},${r.to}` : '');
  const px = (v: number) => fmtNum(v, decimals);
  const moved = (v: number) => (/[1-9]/.test(px(v)) ? (v > 0 ? '+' : '') + px(v) : px(0));

  /** A drag on the volume axis turns its auto-scale off; the next change of the time shown, or a press on its bars, turns it back on. */
  const fitVolume = () => volume.priceScale().options().autoScale || volume.priceScale().setAutoScale(true);
  let paneHeights = '';
  function placeLegends(chart: IChartApi) {
    axisW = chart.priceScale('right').width();
    wrapper.style.setProperty('--axis-w', `${axisW}px`);
    axisL = leftWidth(chart);
    priceH = chart.panes()[0].getHeight();
    const own = insts.filter((k) => k.def.pane === 'own');
    const heights = `${chart.panes().map((p) => p.getHeight())}|${own.map((k) => `${k.study.id}:${k.plots[0][0].getPane().paneIndex()}`)}`;
    if (heights === paneHeights) return;
    paneHeights = heights;
    const top = (s: { getPane(): { getHTMLElement(): HTMLElement | null } } | undefined) => s?.getPane().getHTMLElement()?.offsetTop ?? 0;
    paneTop = { volume: top(volume), ...Object.fromEntries(own.map((k) => [k.study.id, top(k.plots[0][0])])) };
  }
  /** Test hooks, read a frame later so they see the range the chart has just drawn. Pane tops force a layout, so they are read only when a pane height or a pane's series changed. */
  function readRanges() {
    kickLines();
    // A microtask later: lightweight-charts also reports a range while it is still taking new candles in.
    queueMicrotask(() => (firstClose = firstShown()?.close ?? firstClose));
    requestAnimationFrame(() => {
      if (!chart) return;
      if (held && !pressedAt) leaveThird(chart.timeScale().width() / 6);
      const axis = chart.priceScale('right');
      // lightweight-charts keeps its grid labels while the price range holds; applying scale options makes it rebuild them.
      if (scaleMode === MODES.percent && labelledFrom !== firstClose) axis.applyOptions({});
      const view = chart.timeScale().getVisibleLogicalRange();
      priceRange = pair(axis.getVisibleRange());
      autoOn = axis.options().autoScale;
      // By bar index, as scrollPosition counts from Ichimoku's forward points, past the last candle.
      away = (view?.to ?? Infinity) < bars.length - 2 || !autoOn;
      timeRange = pair(view);
      const first = firstShown();
      if (first) rateFrom = Math.min(rateFrom || Infinity, Math.floor(first.time / CHUNK) * CHUNK);
      pinAxes(chart);
      placeLegends(chart);
    });
  }

  // A pick holds its own interval's bars; another interval's would be sent under its name.
  $effect(() => {
    if (annotationChat.pending && annotationChat.pending.interval !== settings.chart.interval) annotationChat.pending = null;
  });
  const flowAt = (f: 'cvd' | 'oid', t: number) => (f === 'cvd' ? merged.cvd.findLast((p) => p.time <= t) : merged.oid.find((p) => p.time === t))?.value ?? null;
  const collect = (sel: Selection) => collectSelection(sel, bars, insts.filter((k) => !k.study.hidden).flatMap((k) =>
    k.def.flow ? [{ name: k.def.short, at: (i: number) => flowAt(k.def.flow!, bars[i].time) }]
      : k.def.plots.flatMap((p, n) => (p.kind === 'arrows' || p.kind === 'points' || !plotStyle(k.study, n).on ? [] : [{ name: plotName(k.study, n), at: (i: number) => k.out.values[n]?.[i] }]))
  ));

  /** In the phone's scrolled page the strip over the toolbar stays in view. */
  const inView = (strip: HTMLElement) => {
    const page = fullscreen ? null : strip.closest('.phone');
    if (page) strip.style.top = `${Math.max(0, page.getBoundingClientRect().top - strip.getBoundingClientRect().top)}px`;
  };

  /** The bar under the crosshair, or the latest bar when the pointer is off the chart or past the last bar; a study plotted ahead (Ichimoku's leading spans) shows its point under the crosshair. */
  function showLegend() {
    const i = hoverTime === null ? bars.length - 1 : bars.findLastIndex((b) => b.time <= hoverTime!);
    const bar = bars[i];
    if (!bar) return void (legend = undefined);
    const vals: Record<string, string> = {};
    const cols: Record<string, string> = {};
    for (const k of insts) {
      if (k.def.flow) {
        const v = flowAt(k.def.flow, bar.time);
        if (v != null) vals[k.def.flow] = fmtCompact(v);
        continue;
      }
      const j = hoverTime !== null && hoverTime > bar.time ? (k.out.times?.findLastIndex((t) => t <= hoverTime!) ?? i) : i;
      k.out.values.forEach((v, n) => {
        if (v[j] == null) return;
        const key = `${k.study.id}-${n}`;
        vals[key] = fmtNum(v[j]!, k.def.digits ?? (k.def.pane === 'own' ? valueDigits(v[j]!, decimals) : decimals)) + (k.def.percent ? '%' : '');
        const c = k.out.colors?.[n]?.[j];
        const palette = plotStyle(k.study, n, theme()).palette;
        if (c != null && palette) cols[key] = palette[c].slice(0, 7);
      });
    }
    legend = { bar, vals, cols, focused: hoverTime !== null };
  }

  function onCrosshair(p: MouseEventParams) {
    const at = p.point && p.time !== undefined ? (p.time as number) * 1000 : null;
    if (at === hoverTime) return;
    hoverTime = at;
    showLegend();
  }

  let resetShown = $state(false);
  // The library stores Reset's third as a bar offset, which new bars, forward study points and a width change all break.
  let held = false;
  let pressedAt: { from: number; to: number } | null = null;
  let autoOn = $state(true);
  let away = $state(false);
  $effect(() => {
    const press = (e: PointerEvent) => {
      if (!el?.contains(e.target as Node)) return void (resetShown = false);
      pressedAt = chart?.timeScale().getVisibleLogicalRange() ?? null;
      // iOS drops a tap during which a button appears, so a finger brings up the ⟲ by moving the view.
      if (e.pointerType === 'mouse') resetShown = true;
    };
    // A tap leaves the view where it is, so only a press that moved it ends the hold.
    const release = () => {
      const now = chart?.timeScale().getVisibleLogicalRange();
      if (pressedAt && now && (Math.abs(now.from - pressedAt.from) > 0.5 || Math.abs(now.to - pressedAt.to) > 0.5)) [held, resetShown] = [false, true];
      pressedAt = null;
    };
    const gone = new AbortController();
    const opts = { capture: true, signal: gone.signal };
    document.addEventListener('pointerdown', press, opts);
    document.addEventListener('pointerup', release, opts);
    document.addEventListener('pointercancel', release, opts);
    return () => gone.abort();
  });

  /** Puts the last candle at 2/3 of the width, across that many bars when given; false before it has a place on the time scale. */
  function leaveThird(across = 0) {
    const ts = chart!.timeScale();
    const range = ts.getVisibleLogicalRange();
    const latest = bars.at(-1);
    const x = latest ? ts.timeToCoordinate((latest.time / 1000) as UTCTimestamp) : null;
    const last = x === null ? null : ts.coordinateToLogical(x);
    if (!range || last === null) return false;
    const span = across || range.to - range.from;
    const to = last + span / 3;
    if (Math.abs(to - range.to) > 0.5) ts.setVisibleLogicalRange({ from: to - span, to });
    return true;
  }

  let wrote = { read: '', range: { from: 0, to: 0 } };
  /** The visible price range in the units setVisibleRange stores: 5.2 reads prices but writes log units, with an adaptive offset kept while auto-scale is off. Log prices read back in whole ticks, so the range last written is used while it still shows, and stretches under half a tick add up. */
  function storedRange(axis: IPriceScaleApi) {
    const range = axis.getVisibleRange();
    if (!range || axis.options().mode !== PriceScaleMode.Logarithmic) return range;
    const log = (price: number) => Math.abs(price) < 1e-15 ? 0 : Math.sign(price) * (Math.log10(Math.abs(price) + 10 ** -logOffset) + logOffset);
    const read = { from: log(range.from), to: log(range.to) };
    return pair(read) === wrote.read ? wrote.range : read;
  }

  function setRange(axis: IPriceScaleApi, range: { from: number; to: number }) {
    wrote.read = '';
    axis.setVisibleRange(range);
    wrote = { read: pair(storedRange(axis)), range };
  }

  function command(cmd: ChartCmd) {
    if (cmd === 'indicators') return void toggleIndicators();
    if (cmd === 'fullscreen') return void fullView.toggle();
    const ts = chart!.timeScale();
    if (cmd === 'reset') {
      resetShown = false;
      chart!.priceScale('right').setAutoScale(true);
      // 6 px a bar is the zoom the chart opens at.
      held = leaveThird(ts.width() / 6);
      if (!held) ts.scrollToRealTime();
      return void readRanges();
    }
    held = false;
    resetShown = true;
    if (cmd === 'up' || cmd === 'down') {
      const axis = chart!.priceScale('right');
      const range = storedRange(axis);
      if (!range) return;
      const delta = (range.to - range.from) * (cmd === 'up' ? 0.1 : -0.1);
      axis.setAutoScale(false);
      setRange(axis, { from: range.from + delta, to: range.to + delta });
      readRanges();
      return;
    }
    if (cmd === 'invert') return void (scale.invert = !scale.invert);
    if (cmd === 'log' || cmd === 'percent') return setScale(scaleMode === MODES[cmd] ? 'normal' : cmd);
    const r = ts.getVisibleLogicalRange();
    if (!r) return;
    const span = r.to - r.from;
    const step = Math.max(1, Math.round(span / 10));
    if (cmd === 'zoomInBoth' || cmd === 'zoomOutBoth') {
      const axis = chart!.priceScale('right');
      const range = storedRange(axis);
      if (!range || range.from >= range.to) return;
      const mid = (range.from + range.to) / 2;
      const factor = cmd === 'zoomInBoth' ? 0.8 : 1.25;
      const half = (range.to - range.from) / 2 * factor;
      axis.setAutoScale(false);
      setRange(axis, { from: mid - half, to: mid + half });
    }
    const moves = { back: [-step, -step], forward: [step, step], zoomIn: [span * 0.2, 0], zoomOut: [-span * 0.25, 0] };
    const [df, dt] = moves[cmd === 'zoomInBoth' ? 'zoomIn' : cmd === 'zoomOutBoth' ? 'zoomOut' : cmd];
    ts.setVisibleLogicalRange({ from: r.from + df, to: r.to + dt });
  }

  let picks = 0;
  const plotWidth = () => chart?.timeScale().width() || chartWidth;

  function showSpan(from: number, to: number, interval: Interval) {
    picks++;
    held = false;
    goal = { coin: market.coin, from: Math.floor(from), to: Math.ceil(to) };
    resetShown = true;
    if (interval === settings.chart.interval) reveal();
    else chooseInterval(interval);
  }

  async function pickRange(days: number) {
    const [coin, turn, now] = [market.coin, ++picks, Date.now()];
    const yearStart = (zone: string) => zoned(`${today(zone, now).slice(0, 4)}-01-01`, '00:00', zone);
    let from = days ? now - days * 864e5 : yearStart(timezone);
    if (days === Infinity) {
      const first = await candleSnapshot(coin, '1d', 0, now).catch((e) => (console.warn('market start not loaded', e), []));
      if (turn !== picks || coin !== market.coin) return;
      if (!first.length) return void toast.error('Could not load this market\'s history');
      from = first[0].time;
    }
    const interval = rangeInterval(now - from, now - from, plotWidth());
    if (!days && MS[interval] >= MS['1d']) from = yearStart('UTC');
    showSpan(from, now + (narrow.current ? 0 : (now - from) * 0.03), interval);
  }

  function goTo(date: string, time: string, endDate: string | null) {
    const now = Date.now();
    const current = settings.chart.interval;
    const bounds = (zone: string) => {
      const from = zoned(date, time, zone);
      const to = endDate === null ? from : Math.min(zoned(endDate, '23:59', zone), now);
      return { from, to };
    };
    const local = bounds(timezone);
    const interval = endDate === null ? reachInterval(current, now - local.from)
      : rangeInterval(local.to - local.from, now - local.from, plotWidth(), current);
    const daily = MS[interval] >= MS['1d'];
    const { from, to } = daily ? bounds('UTC') : local;
    if (!(from < now && from >= 0)) return 'Choose a date in the past.';
    if (endDate !== null) {
      if (!(from <= to)) return 'Choose a start before the end.';
      showSpan(daily ? barStart(from, MS[interval]) : from, daily ? barStart(to, MS[interval]) : to, interval);
    } else {
      const r = chart?.timeScale().getVisibleLogicalRange();
      const span = (r ? r.to - r.from : 120) * MS[interval];
      if (interval !== current) toast.info(`${ivLabel(current)} candles do not go back that far: showing ${ivLabel(interval)}`);
      showSpan(from - span / 3, from + span * 2 / 3, interval);
    }
    return '';
  }

  /** lightweight-charts pans price on a drag only while auto-scale is off, so a press in the price plot turns it off and a release that moved less than 4px vertically turns it back on. */
  function pressPlot(e: MouseEvent) {
    // A pan let go outside the chart would leave the crosshair, and with it the legend, on an old bar.
    const leave = (u: MouseEvent) => u.target !== e.target && e.target!.dispatchEvent(new MouseEvent('mouseleave'));
    if (e.button === 0) window.addEventListener('mouseup', leave, { once: true });
    const ps = chart!.priceScale('right');
    const r = el.getBoundingClientRect();
    if (e.button !== 0 || e.clientX >= r.right - ps.width() || e.clientX < r.left + leftWidth(chart!) || e.clientY >= r.top + chart!.panes()[0].getHeight()) return;
    const wasAuto = ps.options().autoScale;
    ps.setAutoScale(false);
    const release = (u: MouseEvent) => {
      if (wasAuto && Math.abs(u.clientY - e.clientY) < 4) ps.setAutoScale(true);
      readRanges();
    };
    window.addEventListener('mouseup', release, { once: true });
  }

  function draw() {
    const ctx = { bars, since: loadedFrom, step: MS[settings.chart.interval], rates: ratesOn ? fundingValues(rateCoin === market.coin ? rateHist : NO_RATES, bars, MS[settings.chart.interval]) : undefined };
    for (const k of insts) drawStudy(k, ctx, theme());
    // The price-pane lines that draw something, for tests.
    count = insts.reduce((n, k) => n + (k.def.pane === 'price' && !k.study.hidden ? k.def.plots.filter((p, j) => !p.kind && plotStyle(k.study, j).on && k.out.values[j]?.some((x) => x !== null)).length : 0), 0);
    barCount = bars.length;
    barsVersion = untrack(() => barsVersion) + 1;
    readRanges();
    showLegend();
  }

  function drawFlow() {
    const [cvd, oid] = ['cvd', 'oid'].map((key) => insts.find((k) => k.def.flow === key && !k.study.hidden));
    if (!cvd && !oid) {
      cvdBars = oidBars = 0;
      return;
    }
    el.dataset.flowDraws = String(Number(el.dataset.flowDraws ?? 0) + 1);
    merged = withHistory(flow.now, flow.hist);
    const at = new Set(barTimes());
    if (cvd) drawFlowStudy(cvd, merged.cvd, at);
    if (oid) drawFlowStudy(oid, merged.oid, at, (v) => (v < 0 ? sell : buy));
    cvdBars = cvd ? merged.cvd.length : 0;
    oidBars = oid ? merged.oid.length : 0;
    readRanges();
    showLegend();
  }

  function addBar(b: Bar) {
    const last = bars.at(-1);
    if (last?.time === b.time) bars[bars.length - 1] = b;
    else bars.push(b);
  }

  // Live candle frames coalesce to one study update a frame, and none while the tab is hidden.
  let frame = 0;
  const drawSoon = () => (frame ||= requestAnimationFrame(() => ((frame = 0), draw())));
  let flowFrame = 0;
  const drawFlowSoon = () => {
    if (flowFrame || document.hidden || !chart || !chartWidth || !insts.some((k) => k.def.flow && !k.study.hidden)) return;
    flowFrame = requestAnimationFrame(() => {
      flowFrame = 0;
      if (chart && !document.hidden) drawFlow();
    });
  };

  const rightGap = () => (narrow.current ? 0 : 8);
  $effect(() => {
    const rightOffset = rightGap();
    untrack(() => chart?.applyOptions({ timeScale: { rightOffset } }));
  });
  // The coach is wide-screen only, and its demo lines must not outlive the panel that closes them.
  $effect(() => {
    if (noAi()) untrack(() => Object.assign(coach, { open: false, demo: null, error: '' }));
  });

  onMount(() => {
    [volUp, volDown] = volColours();
    buy = css('--buy');
    sell = css('--sell');
    const c = createChartEx<Time, ZonedScale>(el, timeAxis, {
      // Made hidden it has no size yet, and at 0 px wide it would lose its place at the last candle.
      width: el.clientWidth || innerWidth, height: el.clientHeight || 300,
      layout: { fontSize: chartFont() },
      timeScale: { timeVisible: true, rightOffset: rightGap(), minBarSpacing: 0.2 },
      handleScale: { pinch: false },
      rightPriceScale: { entireTextOnly: true },
      crosshair: { mode: CrosshairMode.Normal }
    }) as IChartApi;
    c.applyOptions(chartColours());
    crosshair = CrosshairMode[c.options().crosshair.mode];
    candles = c.addSeries(CandlestickSeries, { ...candleColours(), borderVisible: false });
    volume = c.addSeries(HistogramSeries, { priceScaleId: 'right', priceFormat: volumeAxis, lastValueVisible: true, priceLineVisible: false }, 1);
    volume.getPane().setStretchFactor(0.5);
    volume.priceScale().applyOptions({ visible: true, entireTextOnly: true, scaleMargins: { top: 0.2, bottom: 0 } });
    c.priceScale('right').applyOptions({ scaleMargins: { top: 0.1, bottom: 0.08 } });
    trackPriceRanges(c);
    c.timeScale().subscribeVisibleLogicalRangeChange(readRanges);
    c.timeScale().subscribeVisibleLogicalRangeChange((r) => r && older(r));
    c.timeScale().subscribeVisibleLogicalRangeChange(fitVolume);
    // Over an indicator's row the legend keeps the bar it shows: the latest bar's values can wrap differently, move the row from under the pointer and back again, forever.
    c.subscribeCrosshairMove((p) => (p.point || finger || !el.querySelector('.study:hover')) && onCrosshair(p));
    c.subscribeCrosshairMove((p) => lines.cross(p.point && !p.paneIndex ? p.point.y : null));
    // CVD and OI delta panes have their own price scales; only the price pane's axis stretches.
    const inStrip = (e: MouseEvent) => {
      const r = el.getBoundingClientRect();
      return e.clientX >= r.right - c.priceScale('right').width() && e.clientY < r.bottom - c.timeScale().height();
    };
    const onAxis = (e: MouseEvent) => inStrip(e) && e.clientY < el.getBoundingClientRect().top + c.panes()[0].getHeight();
    // Capture phase on the container, so lightweight-charts' own wheel listener (time zoom) never sees an axis wheel, in any pane.
    el.addEventListener('wheel', (e) => {
      // Line labels and the legends sit beside lightweight-charts' own element, so their wheel is handed over as a time zoom.
      if ((e.target as Element).closest('.rows, .legends.all')) return;
      if ((e.target as Element).closest('.tag, .legends')) return void (e.preventDefault(), e.stopPropagation(), c.chartElement().dispatchEvent(new WheelEvent('wheel', e)));
      if (!inStrip(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!onAxis(e)) return;
      const r = storedRange(c.priceScale('right'));
      if (!r) return;
      // A mouse notch is one step; a trackpad's small pixel deltas scale in proportion.
      const notch = e.deltaMode ? Math.sign(e.deltaY) : Math.max(-1, Math.min(1, e.deltaY / 100));
      if (!notch) return;
      const mid = (r.from + r.to) / 2;
      const half = ((r.to - r.from) / 2) * 1.1 ** notch;
      setRange(c.priceScale('right'), { from: mid - half, to: mid + half });
      readRanges();
    }, { capture: true, passive: false });
    // The candle card lets a touch through to the chart, which closes it, but not to a label or button it covers.
    let covered = false;
    for (const type of ['pointerdown', 'touchstart', 'mousedown', 'click'] as const) el.addEventListener(type, (e) => {
      if (e instanceof PointerEvent && type === 'pointerdown') {
        const r = e.pointerType === 'touch' ? el.querySelector('.fill-card')?.getBoundingClientRect() : undefined;
        covered = !!r && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      }
      // A key's click has no detail.
      if (covered && (type !== 'click' || (e as MouseEvent).detail) && !(e.target as Element).closest('.tv-lightweight-charts')) e.stopPropagation();
    }, true);
    // Before lightweight-charts starts a scroll there: auto-scale turned on during one leaves it unfinished, and the axis then takes no more drags.
    el.addEventListener('pointerdown', (e) => void (!inStrip(e) && volume.getPane().getHTMLElement()?.contains(e.target as Node) && fitVolume()), true);
    // Before the tools' own listener, which can put the tool away.
    el.addEventListener('pointerdown', (e) => void ([toolPress, closePressed] = [!!drawings.tool, !!(e.target as Element).closest('.close') && (!revealed || e.timeStamp - revealed >= 400)]), true);
    const autoscale = () => (c.priceScale('right').setAutoScale(true), readRanges());
    const widen = (top: boolean) => {
      const axis = c.priceScale('right');
      const r = storedRange(axis);
      const step = r ? (r.to - r.from) * 0.015 : 0;
      const up = top !== axis.options().invertScale;
      if (!r || (!up && r.from <= step)) return;
      setRange(axis, up ? { from: r.from, to: r.to + step } : { from: r.from - step, to: r.to });
      readRanges();
    };
    pageSwipes(c, el, () => fullscreen || !!drawings.tool);
    pinched = pinchZoom(c, el, () => (held = false));
    const tools = chartTools(c, candles, el, () => bars, barTimes, () => MS[settings.chart.interval], () => legendH + 4);
    const lines = positionLines(candles, el, () => c.timeScale().logicalToCoordinate((bars.length - 24) as Logical), () => leftWidth(c), () => legendH + 4, () => (narrow.current && !legendOpen ? 28 : legendH + 4), { auto: autoscale, widen, point: (e) => pointAt(e), pin: (on) => c.applyOptions({ trackingMode: { exitMode: on ? TrackingModeExitMode.OnNextTap : TrackingModeExitMode.OnTouchEnd } }) });
    const offCompare = compareLines(c, candles, () => bars, () => canCompare, el, readRanges);
    const offAi = aiMarks(candles, el, () => market.coin, () => leftWidth(c), (t) => c.timeScale().logicalToCoordinate(timeToLogical(barTimes(), t, MS[settings.chart.interval]) as Logical), () => c.timeScale().options().barSpacing / 2, () => legendH + 4);
    const offDemo = demoLevels(candles, () => market.coin, readRanges);
    const offFills = fillMarkers(c, candles, el);
    kickLines = lines.kick;
    // lightweight-charts drops its crosshair while the pointer is over a label, so it is set from the pointer there; set this way it fires no crosshair move.
    // A tap also fires a mousemove, with no mouseout after it to clear the crosshair.
    let finger = false;
    for (const type of ['pointerdown', 'pointermove'] as const) el.addEventListener(type, (e) => void (finger = e.pointerType !== 'mouse'), true);
    const pointAt = (e: MouseEvent) => {
      const r = el.getBoundingClientRect();
      const y = e.clientY - r.top;
      const price = candles.coordinateToPrice(y);
      if (price === null || y >= c.panes()[0].getHeight()) return;
      const t = c.timeScale().coordinateToTime(e.clientX - r.left - leftWidth(c)) ?? time(bars.at(-1)!);
      c.setCrosshairPosition(price, t, candles);
      hoverTime = timeMs(t);
      showLegend();
    };
    el.addEventListener('mousemove', (e) => {
      const on = e.target as Element;
      if (!finger && on.closest('.tag') && !on.closest('.rows') && !e.buttons && bars.length) pointAt(e);
    });
    el.addEventListener('mouseout', (e) => {
      const to = e.relatedTarget as Element | null;
      if (!(e.target as Element).closest('.tag, .study') || to?.closest('.tag, .study') || c.chartElement().contains(to)) return;
      c.clearCrosshairPosition();
      lines.cross(null);
      hoverTime = null;
      showLegend();
    });
    // Capture phase, so a press the tools or an order drag claim (an armed tool, a Shift+drag measure, an order label, a drawing, then an order line) never reaches lightweight-charts' pan.
    const claim = (e: MouseEvent) => tools.down(e) || lines.grab(e);
    let plain = false;
    el.addEventListener('mousedown', (e) => {
      const on = e.target as Element;
      plain = false;
      if (on.closest('button, input, textarea') || strayTap(e, '.tag, .tv-lightweight-charts')) return;
      if (claim(e)) return void ((document.activeElement as HTMLElement | null)?.blur(), e.preventDefault(), e.stopPropagation());
      if (on.closest('.tag')) return;
      pressPlot(e);
      plain = true;
      if (!finger) lines.aim(e);
    }, true);
    // Not in the capture phase, where the candle card and an armed tool stop a press of their own.
    el.addEventListener('pointerdown', (e) => void (e.pointerType === 'touch' && e.isPrimary && ((e.target as Element).closest('.tag') ? lines.grab(e, true) : lines.aim(e, true))));
    el.addEventListener('dblclick', (e) => {
      if (onAxis(e)) autoscale();
      else if (!finger && plain && !(e.target as Element).closest('.legends, .annotation-chat')) lines.tap(e);
    });
    // Touch has no reliable dblclick: two taps with under 300 ms between them, within 45 px, each moving under 10 px, reset the price axis or, on the plot, offer a TP or SL there, or toggle fullscreen without a position.
    let press = { t: 0, x: 0, y: 0 }, tap = { t: 0, x: 0, y: 0 };
    // A second finger voids the first one's tap, and holding is no tap, so neither is ever half of a double tap.
    el.addEventListener('pointerdown', (e) => void (press = { t: e.timeStamp, x: e.isPrimary ? e.clientX : Infinity, y: e.clientY }));
    el.addEventListener('pointerup', (e) => {
      if (e.pointerType !== 'touch' || !e.isPrimary || drawings.tool || (e.target as Element).closest('button, input, textarea, .tag, .legends, .annotation-chat')) return;
      if (e.timeStamp - press.t > 400 || Math.hypot(e.clientX - press.x, e.clientY - press.y) >= 10) return void (tap.t = 0);
      if (measure.m?.done) clearMeasure();
      const second = press.t - tap.t < 300 && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < 45;
      tap = second ? { t: 0, x: 0, y: 0 } : { t: e.timeStamp, x: e.clientX, y: e.clientY };
      if (second) void (onAxis(e) ? autoscale() : lines.tap(e) || fullView.toggle());
    });
    chart = c;
    active = command;
    el.addEventListener('pointerup', readRanges);
    el.addEventListener('wheel', () => (held = false), { capture: true, passive: true });
    void document.fonts.ready.then(() => { pinned = ''; readRanges(); });
    // Hidden with its tab it keeps its size, so coming back shows whole candles in the first frame.
    const resized = new ResizeObserver(() => {
      if (el.clientWidth && el.clientHeight) {
        c.resize(el.clientWidth, el.clientHeight, true);
        // In this same frame, or the labels show where the old size had them.
        placeLegends(c);
      }
      readRanges();
    });
    resized.observe(el);
    document.addEventListener('visibilitychange', drawFlowSoon);
    return () => {
      document.removeEventListener('visibilitychange', drawFlowSoon);
      cancelAnimationFrame(flowFrame);
      flowFrame = 0;
      resized.disconnect();
      tools.destroy();
      lines.off();
      offCompare();
      offAi();
      offDemo();
      offFills();
      kickLines = () => {};
      active = undefined;
      chart = undefined;
      c.remove();
    };
  });

  $effect(() => {
    const ps = chart?.priceScale('right');
    if (!ps) return;
    // 5.2 keeps a stretched or panned range in the old mode's units, which blanks the chart, so a new mode starts from auto-scale.
    const mode = scaleMode === MODES.percent ? PriceScaleMode.Normal : scaleMode;
    untrack(labelPrices);
    lineLabels.priced = scaleMode === MODES.percent;
    ps.applyOptions({ mode, invertScale: scale.invert, ...(ps.options().mode !== mode && { autoScale: true }) });
    applied = { mode: PriceScaleMode[scaleMode], invert: ps.options().invertScale };
    readRanges();
  });

  $effect(() => {
    const c = chart;
    const p = positionOf(market.coin);
    const gain = p && market.ctx?.markPx ? (market.ctx.markPx - p.entryPx) * Math.sign(p.szi) : p?.uPnl;
    const shown = settings.chart.indicators.positions.on;
    void settings.display.theme;
    if (!c) return;
    untrack(() => {
      const color = shown && p?.szi && gain ? css(gain > 0 ? '--buy' : '--sell') : '';
      if (el.dataset.currentPriceColor === color) return;
      candles.applyOptions({ priceLineColor: color });
      el.dataset.currentPriceColor = color;
    });
  });

  $effect(() => {
    const c = chart;
    if (!c) return;
    onTheme(() => {
      buy = css('--buy');
      sell = css('--sell');
      [volUp, volDown] = volColours();
      const range = c.timeScale().getVisibleLogicalRange();
      c.applyOptions(chartColours());
      candles.applyOptions(candleColours());
      volume.setData(bars.map(toVol));
      insts.forEach((k) => styleStudy(k, theme()));
      draw();
      drawFlow();
      if (range) c.timeScale().setVisibleLogicalRange(range);
      readRanges();
    });
  });

  $effect(() => {
    const formats = zoneFormats;
    const daily = dateOnly;
    chart?.applyOptions(timeOptions(formats, daily));
    if (!chart || timeAxis.zone === barZone) return;
    timeAxis.setZone(barZone);
    // lightweight-charts keeps the day marks of times it already holds, so a point before them all comes and goes.
    untrack(() => {
      const shown = bars.map(toCandle);
      if (!shown.length) return;
      candles.setData([{ time: 0 as UTCTimestamp }, ...shown]);
      candles.setData(shown);
    });
  });

  $effect(() => {
    const fontSize = chartFont();
    if (!chart) return;
    chart.applyOptions({ layout: { fontSize } });
    el.dataset.font = String(chart.options().layout.fontSize);
    // lightweight-charts reserves 5px plus 5/12 of the font outside its axis labels; whole pixels, as label placing reads the rounded clientWidth.
    el.style.setProperty('--axis-trim', `${Math.floor(5 + fontSize * 5 / 12)}px`);
  });

  // A new list (a study added, removed or moved) rebuilds the series in list order, each removed series taking its now-empty pane with it;
  // own panes get a stretch factor of 0.5 against the price pane's 2, the spec's 1 : 0.25. Inputs, styles and the eye keep the series and redraw them.
  $effect(() => {
    const c = chart;
    if (!c) return;
    const want = ($state.snapshot(settings.chart.studies) as Study[]).filter((s) => !DEFS[s.type].data || !spot);
    untrack(() => {
      if (want.map((s) => s.id + s.type).join() !== insts.map((k) => k.study.id + k.study.type).join()) {
        removeStudies(c, insts);
        insts = buildStudies(c, want, theme());
        trackPriceRanges(c);
      } else insts.forEach((k, i) => ((k.study = want[i]), styleStudy(k, theme())));
      paneCount = c.panes().length;
      draw();
      drawFlow();
    });
  });

  $effect(() => {
    void flow.now;
    void flow.hist;
    if (chart) untrack(drawFlowSoon);
  });

  let heal = () => {};
  let redraw = () => {};
  let older = (_: { from: number }) => {};
  let goal: { coin: string; from: number; to: number; kept?: boolean } | null = null;
  /** On a computer, a view scrolled back keeps its date and its width in bars through a switch of interval or market: the time a third in, where Go to date puts it. */
  let leftAt: { at: number; bars: number } | null = null;
  /** Where the last switch put that date, so a view not moved since keeps it exactly. */
  let put: { from: number; to: number; end: number } | null = null;
  let loadedInterval: Interval = settings.chart.interval;
  function keepDate(coin: string, interval: Interval) {
    const r = bars.length ? chart!.timeScale().getVisibleLogicalRange() : null;
    const grown = put ? bars.length - put.end : 0;
    const still = !!r && !!put && Math.abs(r.to - r.from - put.to + put.from) < 0.5 && [0, grown].some((by) => Math.abs(r.to - put!.to - by) < 0.5);
    if (!goal?.kept && !still) leftAt = r && r.to < bars.length - 1 ? { at: logicalToTime(barTimes(), r.from + (r.to - r.from) / 3, MS[loadedInterval]), bars: r.to - r.from } : null;
    loadedInterval = interval;
    put = null;
    if (goal && !goal.kept && goal.coin === coin) return;
    const span = (leftAt?.bars ?? 0) * MS[interval], to = Math.min((leftAt?.at ?? 0) + span * 2 / 3, Date.now());
    goal = leftAt && !narrow.current ? { coin, from: to - span, to, kept: true } : null;
  }
  let reveal = () => {};
  $effect(() => {
    if (socket.reconnects) untrack(heal);
  });
  $effect(() => {
    if (chartWidth) untrack(redraw);
  });

  $effect(() => {
    const c = chart;
    if (!c) return;
    const coin = market.coin;
    const interval = settings.chart.interval;
    // snapshot/subscribe read reactive socket and meta state; only coin and interval may re-run this.
    return untrack(() => {
      keepDate(coin, interval);
      // Live bars of the new interval/coin may be older than the last bar shown; update() would throw.
      candles.setData([]);
      volume.setData([]);
      held = false;
      if (narrow.current) c.timeScale().scrollToPosition(0, false);
      bars = [];
      rateFrom = 0;
      rateHist = NO_RATES;
      rateCoin = '';
      rateStatus = '';
      empty = false;
      draw();
      c.priceScale('right').setAutoScale(true);
      fitVolume();
      let live = true;
      let tries = 0;
      let loaded = false;
      let loadingOlder = false;
      let exhausted = false;
      let behind = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let reformat = 0;
      retrying = false;
      const retry = (e: unknown) => {
        if (!live) return;
        if (!tries && !rateLimited(e)) toast.error('chart data failed to load — retrying');
        retrying = true;
        timer = setTimeout(wake, RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)]);
      };
      const wake = () => (document.hidden ? document.addEventListener('visibilitychange', wake, { once: true }) : load());
      const feed = candleFeed(coin, interval);
      const load = () => {
        loadedFrom = snapshotFrom(interval, Date.now());
        feed.load(loadedFrom, true).then(show, retry);
      };
      const format = (close: number) => {
        const d = pxDecimals(close, meta.byName.get(coin)?.szDecimals ?? 0, meta.byName.get(coin)?.spot);
        decimals = d;
        labelPrices();
        insts.forEach((k) => styleStudy(k, theme()));
      };
      const show = (snap: Bar[]) => {
        if (!live) return;
        retrying = false;
        exhausted ||= feed.exhausted;
        if (!snap.length) return void ((loaded = true), (goal = null), (empty = !bars.length));
        candles.setData(snap.map(toCandle));
        volume.setData(snap.map(toVol));
        bars = snap;
        loaded = true;
        // After the data: with the pointer on the chart, lightweight-charts throws "Value is null" when setData moves the bars of a line just restyled.
        format(snap[snap.length - 1].close);
        draw();
        drawFlowSoon();
        // The range event of setData came before these bars counted as loaded; a date to show moves the view and brings its own.
        const view = goal ? null : c.timeScale().getVisibleLogicalRange();
        reveal();
        if (view) older(view);
      };
      load();
      // Bars that came while another phone tab hid the chart.
      redraw = () => {
        if (behind) show(bars);
        else drawFlowSoon();
        behind = false;
      };
      let healFrom = 0;
      // Bars the live feed missed while the socket was down, asked again from the newest bar a snapshot answered; live bars since stay.
      heal = () => {
        if (!bars.length) return;
        healFrom ||= Math.min(snapshotFrom(interval, Date.now()), bars.at(-1)!.time);
        feed.load(healFrom, true, true).then((snap) => {
          healFrom = 0;
          if (live && snap.length) show([...bars.filter((b) => b.time < snap[0].time), ...snap, ...bars.filter((b) => b.time > snap.at(-1)!.time)]);
        }, (e) => {
          console.warn('candles after a reconnect not loaded', e);
          if (!live) return;
          clearTimeout(timer);
          timer = setTimeout(heal, RETRY_MS[2]);
        });
      };
      const more = (from: number) => {
        loadingOlder = true;
        candleSnapshot(coin, interval, from, bars[0].time - 1).then((snap) => {
          if (!live) return;
          loadingOlder = false;
          const add = snap.filter((b) => b.time < bars[0].time);
          if (!add.length) {
            exhausted = true;
            return reveal();
          }
          const view = c.timeScale().getVisibleLogicalRange();
          bars = [...add, ...bars];
          loadedFrom = Math.min(loadedFrom, from);
          candles.setData(bars.map(toCandle));
          volume.setData(bars.map(toVol));
          pinched?.shift(add.length);
          if (view) c.timeScale().setVisibleLogicalRange({ from: view.from + add.length, to: view.to + add.length });
          draw();
          reveal();
        }, (e) => {
          console.warn('older candles not loaded', e);
          if (!live) return;
          if (goal) toast.error('Could not load candles for that date');
          goal = null;
          setTimeout(() => {
            loadingOlder = false;
            if (live) reveal();
          }, 5000);
        });
      };
      // A view scrolled near the oldest bar asks for the 500 before it; an empty answer means the market has none older.
      older = (r) => {
        if (r.from >= 30 || !loaded || loadingOlder || exhausted || !bars.length) return;
        more(barOffset(bars[0].time, MS[interval], -500));
      };
      // Runs after each load: a date older than the bars held loads back to it first, and a market younger than the date starts at its first bar.
      reveal = () => {
        if (goal && (empty || goal.coin !== coin)) goal = null;
        if (!goal || !loaded || loadingOlder || !bars.length) return;
        if (bars[0].time > goal.from && !exhausted) return more(Math.max(0, goal.from - 40 * MS[interval]));
        const beginning = timeToLogical(barTimes(), goal.from, MS[interval]);
        const from = Math.max(0, beginning);
        const end = timeToLogical(barTimes(), goal.to, MS[interval]);
        const span = interval === '1M' ? end - beginning : (goal.to - goal.from) / MS[interval];
        const to = beginning < 0 && end >= bars.length - 1 ? Math.min(end, bars.length * 1.03) : Math.max(from + span, end);
        const { kept, to: until } = goal;
        goal = null;
        // The candles of this interval or market start after the date.
        if (kept && until <= bars[0].time) return c.timeScale().scrollToPosition(rightGap(), false);
        c.priceScale('right').setAutoScale(true);
        c.timeScale().setVisibleLogicalRange({ from, to });
        if (kept) put = { from, to, end: bars.length };
      };
      const off = feed.watch((b) => {
        // A late frame for an older bar: update() would throw on it.
        if (!live || b.time < (bars.at(-1)?.time ?? 0)) return;
        // Until a reconnect's bars are in, a gap may hold trades.
        const next = loaded && !healFrom ? withGap(bars.at(-1), b, interval) : [b];
        if (loaded && bars.length && !chartWidth) {
          behind = true;
          next.forEach(addBar);
          return feed.keep(bars);
        }
        if (!bars.length) {
          format(b.close);
          empty = false;
        }
        // Before the candle, so the studies are drawn before the chart's own frame and share its paint.
        drawSoon();
        // A price that loses a digit has one more decimal. In the frame, after the studies are drawn, for the reason show() formats last.
        if (pxDecimals(b.close, meta.byName.get(coin)?.szDecimals ?? 0, meta.byName.get(coin)?.spot) > decimals) reformat ||= requestAnimationFrame(() => ((reformat = 0), live && format(bars.at(-1)!.close)));
        if (b.time !== bars.at(-1)?.time) drawFlowSoon();
        if (next.length > 1) {
          next.forEach(addBar);
          show(bars);
        } else {
          candles.update(toCandle(b));
          volume.update(toVol(b));
          addBar(b);
        }
        feed.keep(bars);
      });
      return () => {
        live = false;
        cancelAnimationFrame(frame);
        frame = 0;
        clearTimeout(timer);
        document.removeEventListener('visibilitychange', wake);
        off();
      };
    });
  });

  // After the candle effect, so a coin or interval change has reset rateFrom before this asks for the new coin's history.
  $effect(() => {
    const coin = market.coin;
    const from = rateFrom;
    void [rateHour, rateTry, socket.reconnects];
    if (!chart || !ratesOn || !from) return;
    let live = true, again: ReturnType<typeof setTimeout>;
    untrack(() => {
      if (rateCoin !== coin) rateStatus = 'loading…';
      fundingHistory(coin, from).then((hist) => {
        if (!live) return;
        const oldest = oldestChunk(Date.now());
        [rateHist, rateCoin, rateStatus] = [hist, coin, !hist.rows.length ? 'No funding history' : from < oldest ? `from ${new Date(oldest).toISOString().slice(0, 10)}` : ''];
        draw();
      }, (e) => {
        if (live) [rateStatus, again] = ['History unavailable; retrying', setTimeout(() => rateTry++, 60_000)];
        console.warn('funding history not loaded', coin, e);
      });
    });
    return () => { live = false; clearTimeout(again); };
  });
</script>

<svelte:window onkeydown={(e) => { if (!ui.overlay && e.key === 'Escape') fullView.leave(); }} onpointerdown={(e) => {
  const on = e.target as Element;
  if (railMore && !on.closest?.('.more')) railMore = false;
  // Safari gives a clicked button no focus, so the menu gets no focusout there.
  if (scaleMenu && !on.closest?.('.scale-menu, [data-testid=scale-menu]')) scaleMenu = false;
}} />

{#snippet railButton(it: RailItem)}
  <button class:on={it.on} class:off={it.off} aria-disabled={it.off} data-testid={it.id} title={it.title} aria-label={it.label} onclick={(e) => (e.currentTarget.blur(), (railMore = false), it.act())}>{@render icon(it.d)}</button>
{/snippet}
{#snippet moreTools()}
  <div class="more">
    <button class:on={railMore || railItems.slice(railFit).some((it) => it.on)} data-testid="rail-more" title="More drawing tools" aria-label="More drawing tools" aria-expanded={railMore} onclick={(e) => (e.currentTarget.blur(), (railMore = !railMore))}>⋯</button>
    {#if railMore}<div class="rail-menu" data-testid="rail-menu">{#each railItems.slice(railFit) as it (it.id)}{@render railButton(it)}{/each}</div>{/if}
  </div>
{/snippet}
{#snippet groupRows(g: (typeof lineLabels.groups)[number])}
  <div class="group-heading"><span>#</span><span>Price</span><span>Size</span>{#if !spot}<span class="sort" class:sorted={groupSort} role="button" tabindex="0" data-testid="group-sort-pnl" title="PnL each fill closes, before fees. Click to sort" aria-label="Sort by Fill effect" onclick={cycleSort} onkeydown={(e) => e.key === 'Enter' && cycleSort()}>Fill effect{groupSort ? (groupSort < 0 ? ' ▾' : ' ▴') : ''}</span>{/if}<span>{spot ? 'Σ filled' : 'Σ position'}</span><span></span></div>
  {#each sortRows(g.rows).slice(0, rowPage.n) as { r, n } (r.key)}
    <div class="row" class:through={groupThrough !== null && n <= groupThrough} class:under={r.under} class:gone={r.gone} style:height={holds(g.rows) && rowH.has(String(r.o.oid)) ? `${rowH.get(String(r.o.oid))}px` : null} class:opening={r.phase !== 'close'} role="row" tabindex="0" onpointerenter={() => (groupThrough = n)} onpointerleave={() => (groupThrough = null)} onfocus={() => (groupThrough = n)} onblur={() => (groupThrough = null)} data-phase={r.phase} data-position={r.projected} data-testid="group-row" data-oid={r.o.oid}>
      <span class="n">{n + 1}</span>{' '}{#each r.cells as c, i}<span class:price={i === 0} class:detail={i === 2} data-testid={i === 2 ? 'group-effect' : undefined}>{#if i === 2}{#if c}<span class="transition">{c}</span>{/if}{#if r.pnl !== undefined}{#if c}<span class="effect-separator">{' · '}</span>{/if}<b class="pnl" class:buy={r.pnl > 0} class:sell={r.pnl < 0}>{signed(r.pnl)}</b>{/if}{:else}{c}{/if}</span>{' '}{/each}
      <span class="cumulative" data-testid="group-cumulative" title="{spot ? 'Size filled' : 'Your position'} once orders fill through this row"><b class:buy={!spot && r.projected > 0} class:sell={r.projected < 0}>{#if r.projected === 0}Flat{:else}{#if !spot}<span>{r.projected > 0 ? 'Long' : 'Short'}</span>{' '}{/if}<span>{fmtSz(Math.abs(r.projected), meta.byName.get(market.coin)?.szDecimals)}</span>{/if}</b></span>
      {#if r.x}
        {@const o = r.o}
        <button class="x" data-testid="group-cancel" data-oid={o.oid} disabled={r.busy} title="Cancel this order" aria-label="Cancel {o.coin} order {o.oid}" onclick={(e) => cancelShown(e, o)}>✕</button>
      {:else}<span></span>{/if}
    </div>
  {/each}
  {#if rowPage.n < g.rows.length}{#key rowPage.n}<div class="next" {@attach rowPage.more}></div>{/key}{/if}
  {@const through = groupThrough !== null && groupThrough < g.rows.length - 1 ? groupThrough : null}
  {@const part = through === null ? g.rows : g.rows.slice(0, through + 1)}
  {@const scope = through === null ? 'Total' : `Through #${through + 1}`}
  {@const gain = part.reduce((sum, r) => sum + (r.pnl ?? 0), 0)}
  {@const filled = part.reduce((sum, r) => sum + r.filled, 0)}
  <div class="group-totals" data-testid="group-totals" data-through={through === null ? undefined : through + 1} title="Totals in price order; point at a row to total through it.{spot ? '' : ' Gain is before fees.'} Fills are not guaranteed.">
    {#if !spot}<span>{scope} gain <b class="pnl" class:buy={gain > 0} class:sell={gain < 0} data-testid="group-total-gain" title={`${fmtNum(gain, 2)} USD before fees`}>{signed(gain)}</b></span>{/if}
    <span>{scope} filled <b data-testid="group-total-filled">{fmtSz(filled, meta.byName.get(market.coin)?.szDecimals)} {nameOf(market.coin)}</b></span>
  </div>
{/snippet}
{#snippet change(l: { name?: string; px?: string; sz?: number; est?: string; pnl?: number }, why: string, state = '')}
  <span class="change"><b>{l.name} {l.px}</b>{' '}{#if state}<i>{state}</i>{' '}{/if}{#if why}<span data-testid="strip-why">{why.replace(': not moved', '')}</span>{:else}<span class="dim">{fmtSz(l.sz ?? 0, meta.byName.get(market.coin)?.szDecimals)}</span>{' '}{#if l.est}<span class:buy={l.pnl! > 0} class:sell={l.pnl! < 0}>{l.est}</span>{/if}{/if}</span>
{/snippet}
{#snippet icon(d: string)}<svg viewBox="0 0 18 18" width="15" height="15" aria-hidden="true"><path {d} fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" /></svg>{/snippet}
{#snippet studyRow(r: (typeof rows)[number])}
  {@const flowKey = r.def.flow}
  {@const expanded = studyActions === r.s.id}
  {#snippet name()}
    <span class="name" data-testid={flowKey ? `legend-${flowKey}` : undefined}>{narrow.current && r.def.name ? r.def.name(r.s.inputs, 0).split(' ')[0] : r.def.short}{#if flowKey && (!narrow.current || expanded)}{' '}{since(merged.first[flowKey])}{/if}</span>
  {/snippet}
  <div class="ind study" class:off={r.s.hidden} class:open={narrow.current && expanded} class:rates={!!r.def.data} data-testid="legend-study" data-id={r.s.id} data-type={r.s.type} role="group" aria-label={r.s.type} ondblclick={() => !narrow.current && !flowKey && openStudy(r.s.id)}>
    {#if narrow.current}
      <button class="study-toggle" data-testid="legend-study-toggle" aria-expanded={expanded} aria-label="{expanded ? 'Collapse' : 'Expand'} {r.s.type} actions" style:pointer-events={drawings.tool ? 'none' : null} onclick={(e) => { if (e.detail) { e.currentTarget.blur(); if (toolPress) return; } studyActions = expanded ? null : r.s.id; }}>{@render name()}</button>
    {:else}{@render name()}{/if}
    {#if flowKey}
      {#if !r.s.hidden && !expanded}<b class="val" data-testid="value-{flowKey}">{legend?.vals[flowKey] ?? ''}</b>{/if}
      {#if merged.first[flowKey] === null && flow.hist.status !== 'loading'}<span class="hist" data-testid="hist-{flowKey}" title={flow.hist.note || 'not recorded for this coin'}>live only</span>{/if}
    {:else}
      {#if r.def.inputs.length && !r.def.data}
        {#if narrow.current}<span class="inputs" data-testid="legend-inputs">{expanded ? inputsText(r.s) : numbersOf(r.s)}</span>
        {:else}<button class="inputs" data-testid="legend-inputs" title="{r.s.type} settings" onclick={(e) => (e.currentTarget.blur(), openStudy(r.s.id))}>{inputsText(r.s)}</button>{/if}
      {/if}
      {#if r.def.data && (!narrow.current || expanded)}<span class="hist" data-testid="rate-status">{rateStatus}</span>{/if}
      {#if !r.s.hidden && !expanded}
        <span class="vals">{#each r.def.plots as p, n}
          {#if r.plots[n].on}<b class="val" style:--plot={legend?.cols[`${r.s.id}-${n}`] || r.plots[n].color.slice(0, 7)} data-testid="value-{r.s.id}-{n}" title={p.title}>{legend?.vals[`${r.s.id}-${n}`] ?? '∅'}</b>{/if}
        {/each}</span>
        {#if r.def.data && r.s.inputs.live !== 'Hide'}<span class="hist" data-testid="rate-live">Live {pctRate(r.def.data === 'funding' ? market.ctx?.funding : livePremium)}{r.def.data === 'funding' ? '/h' : ''}</span>{/if}
      {/if}
    {/if}
    <span class="acts" class:shown={narrow.current && expanded} hidden={narrow.current && !expanded}>
      <button data-testid="legend-eye" title={r.s.hidden ? 'Show' : 'Hide'} aria-label="{r.s.hidden ? 'Show' : 'Hide'} {r.s.type}" aria-pressed={!!r.s.hidden} onclick={(e) => (e.currentTarget.blur(), toggleStudy(r.s.id))}>{@render icon(r.s.hidden ? 'M2 9s2.6-5 7-5 7 5 7 5-2.6 5-7 5-7-5-7-5zM3 15 15 3' : 'M2 9s2.6-5 7-5 7 5 7 5-2.6 5-7 5-7-5-7-5zm7 2.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4z')}</button>
      {#if !flowKey}<button data-testid="legend-settings" title="Settings" aria-label="{r.s.type} settings" onclick={(e) => (e.currentTarget.blur(), openStudy(r.s.id))}>{@render icon('M9 2.5 14.6 5.7v6.6L9 15.5l-5.6-3.2V5.7zM9 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4z')}</button>{/if}
      <button data-testid="legend-remove" title="Remove" aria-label="Remove {r.s.type}" onclick={(e) => (e.currentTarget.blur(), (studyActions = null), removeStudy(r.s.id))}>{@render icon('M3.5 5h11M7 5V3.5h4V5m-6 0 .7 9.5h6.6L13 5M7.8 7.5v5M10.2 7.5v5')}</button>
    </span>
  </div>
{/snippet}
<div class="wrap" bind:this={wrapper} style:--dock-w={dock.w ? `${dock.w}px` : null} class:fullscreen class:compact class:moving={lineLabels.moving} data-testid="chart" data-timezone={timezone} data-legend-time={legend?.bar.time ?? ''} data-crosshair={crosshair} data-scale-mode={applied.mode} data-invert={applied.invert} data-series={count} data-bars={barCount} data-price-range={priceRange} data-time-range={timeRange} data-panes={paneCount} data-cvd-bars={cvdBars} data-oid-bars={oidBars} data-flow-since={flow.now.start} data-flow-hist={flow.hist.status} data-hist-bars={flow.hist.bars.length} data-cvd-first={merged.cvd[0]?.time ?? ''} data-flow-gaps={merged.gaps.length} data-measure={measure.shown} data-studies={studiesView} data-drawings={JSON.stringify(drawings.list)} data-drawings-on={settings.chart.indicators.drawings.on} data-tool={drawings.tool ?? ''} data-selected={drawings.sel ?? ''} data-ask={annotationChat.pending?.type ?? ''} data-demo-levels={coach.lines} data-ai-marks={JSON.stringify(aiView.marks.map(({ type, label, a, b }) => ({ type, label, a, b })))}>
  <div class="intervals" {@attach fitPinnedIntervals}>
    {#if fullscreen}<button class="chart-coin" data-testid="chart-coin" aria-label="Markets" onclick={(e) => (e.currentTarget.blur(), (ui.overlay = 'picker'))}><Coin coin={market.coin} quote="" /></button>{/if}
    {#each pinnedIntervals as i, index (i)}
      <button class="iv" class:overflow={index >= pinCapacity} class:mobile-pin={narrow.current} class:on={settings.chart.interval === i} aria-hidden={index >= pinCapacity ? true : undefined} aria-pressed={settings.chart.interval === i} data-testid={`timeframe-pin-${i}`} onclick={(e) => (chooseInterval(i), e.currentTarget.blur())}>{ivLabel(i)}</button>
    {/each}
    <span class="iv-menu" class:more={!compact && !narrow.current} class:on={!compact && !narrow.current && !inlineIv}><Menu value={settings.chart.interval} text={inlineIv ? '' : ivLabel(settings.chart.interval)} triggerLabel={`Interval: ${ivLabel(settings.chart.interval)}`} options={ALL_INTERVALS.map((i) => ({ value: i, label: ivName(i), group: ivGroup(i), testid: `interval-${i}`, pinned: pinnedIntervals.includes(i), pinDisabled: narrow.current && pinnedIntervals.length >= 9 && !pinnedIntervals.includes(i) }))} onpick={(i) => chooseInterval(i as Interval)} onpin={(i) => pinInterval(i as Interval)} pinHint={narrow.current ? `Pin up to 9 timeframes (${pinnedIntervals.length}/9)` : 'Pinned timeframes appear as space allows'} testid="interval-menu" align="left" ariaLabel="Interval" dropdown /></span>
    <span class="tools">
      {#if canCompare}<button data-testid="compare-button" title="Compare markets on the left axis (up to 5)" aria-label={shortCompare ? 'Compare' : null} onclick={(e) => (e.currentTarget.blur(), (ui.overlay = 'compare'))}>{shortCompare ? '⇄' : 'Compare'}{compared().length ? ` ${compared().length}` : ''}</button>{/if}
      <button data-testid="chart-indicators" aria-haspopup="dialog" aria-expanded={ui.overlay === 'indicators'} aria-label="Indicators" title="Indicators ({keys('indicators')})" onclick={(e) => (e.currentTarget.blur(), toggleIndicators())}><span style="font-family: system-ui, sans-serif">ƒ</span>x</button>
      {#if narrow.current}<button data-testid="chart-tools-toggle" class:on={!railShut} aria-label="Drawing tools" aria-pressed={!railShut} title={railShut ? 'Show drawing tools' : 'Hide drawing tools'} onclick={(e) => { e.currentTarget.blur(); settings.display.minimized.tools = !railShut; persist(); }}>{@render icon('M3 15l1-4 8-8 3 3-8 8zM10.5 4.5l3 3')}</button>{/if}
      {#if !narrow.current}<button data-testid="chart-funding-toggle" class:on={fundingOn} aria-label="Funding history" aria-pressed={fundingOn} disabled={spot} title={spot ? 'Perpetual markets only' : 'Funding history'} onclick={(e) => (e.currentTarget.blur(), toggleFunding())}>{compact ? 'FR' : 'Funding'}</button>{/if}
      {#if narrow.current && !noCopilot()}<button class="copilot-launch" bind:offsetWidth={copilotButtonWidth} data-testid="chart-copilot" aria-label="AI co-pilot" aria-haspopup="dialog" aria-expanded={ui.overlay === 'copilot'} onclick={(e) => (e.currentTarget.blur(), openCopilot())}>AI{#if agent.suggestions.length}<span>{agent.suggestions.length}</span>{/if}</button>
      {:else if !noCopilot()}<button class="copilot-launch" bind:offsetWidth={copilotButtonWidth} data-testid="chart-copilot" title="AI co-pilot: your own Claude Code or Codex coaches you here" aria-expanded={ui.panelTab === 'ai'} onclick={(e) => { if (e.detail) e.currentTarget.blur(); ui.panelTab = ui.panelTab === 'ai' ? 'trade' : 'ai'; }}>Co-pilot{#if agent.suggestions.length}<span>{agent.suggestions.length}</span>{/if}<span aria-hidden="true" style:visibility={ui.panelTab === 'ai' ? null : 'hidden'}>✕</span></button>{/if}
    </span>
    {#if showArm}<button class="arm" class:armed={armed.on} data-testid="chart-arm" title="Arm / disarm the execution keys" onclick={(e) => (e.currentTarget.blur(), setArmed(!armed.on))}>{armed.on ? 'ARMED' : 'disarmed'}</button>{/if}
    {#if showZen}<ZenToggle />{/if}
    <button class="chart-full" class:on={fullscreen} data-testid="chart-fullscreen" aria-label={fullView.label} aria-pressed={fullscreen} title={fullView.label} onclick={fullView.toggle}>{@render icon(fullscreen ? 'M2 6h4V2m6 0v4h4M2 12h4v4m6 0v-4h4' : 'M2 7V2h5m4 0h5v5M2 11v5h5m4 0h5v-5')}</button>
  </div>
  {#if coach.open && !narrow.current}{#await loadCoach() then Coach}{#if Coach}<Coach bars={coachBars} interval={settings.chart.interval} />{/if}{/await}{/if}
  {#if !railShut}<div class="rail" role="toolbar" aria-orientation="vertical" aria-label="Drawing tools" data-testid="chart-rail" bind:clientHeight={railH}>
    {#each railItems.slice(0, railFit) as it (it.id)}
      {@render railButton(it)}
      {#if it.sep && railFit === railItems.length}<hr />{/if}
    {/each}
    {#if railFit > 0 && railFit < railItems.length}{@render moreTools()}{/if}
  </div>{/if}
  <div class="chart" bind:this={el} bind:clientWidth={chartWidth} bind:clientHeight={chartHeight} onwheelcapture={() => (resetShown = true)}>
    {#if narrow.current && drawings.tool === 'ruler'}<div class="measure-hint" data-testid="measure-hint" role="status" style:top="{priceH - 64}px" style:left="{axisL + (chartWidth - axisL - axisW) / 2}px">Drag to measure</div>{/if}
    <div class="chart-refresh" class:shown={(resetShown || away) && lineLabels.strip?.at !== 'drag'} style:top="{priceH - 28}px" style:left="{axisL + (chartWidth - axisL - axisW) / 2}px"><button data-testid="chart-reset" title="Reset chart ({keys('chartReset')})" aria-label="Reset chart" onclick={(e) => (e.currentTarget.blur(), command('reset'))}>⟲</button></div>
    {#if retrying}<div class="retrying" data-testid="chart-retrying">retrying…</div>
    {:else if empty || !barCount}<div class="retrying" data-testid="chart-status">{empty ? `No candles for ${nameOf(market.coin)} ${ivLabel(settings.chart.interval)} yet` : `Loading ${nameOf(market.coin)} ${ivLabel(settings.chart.interval)}…`}</div>{/if}
    {#if fillHover.at}
      {@const d = meta.byName.get(market.coin)?.szDecimals}
      {@const x = fillHover.at.x > chartWidth / 2 ? fillHover.at.x - 14 - fillCardW : fillHover.at.x + 14}
      {@const most = fillRows(fillHover.fills.length, fillHover.sides.length)}
      <div class="fill-card" data-testid="fill-card" bind:offsetHeight={fillCardH} bind:offsetWidth={fillCardW} style:top="{Math.max(4, Math.min(fillHover.at.y + 14, chartHeight - fillCardH - 4))}px" style:left="{Math.max(4, Math.min(x, chartWidth - (narrow.current ? 14 : 4) - fillCardW))}px">
        {#if most}<span></span><span></span><span class="dim">Size</span><span class="dim">Price</span>{/if}
        {#each fillHover.fills.slice(0, most) as f (`${f.tid}:${f.oid}`)}
          <span class="dim">{zoneFormats.seconds.format(f.time)}</span><span class:buy={f.side === 'B'} class:sell={f.side === 'A'}>{f.side === 'B' ? 'Buy' : 'Sell'}</span><span>{fmtSz(f.sz, d)}</span><span>{fmtPx(f.px, d ?? 0, isSpot(f.coin))}</span>
        {/each}
        {#if most && fillHover.fills.length > most}<div class="more dim">+{fillHover.fills.length - most} more</div>{/if}
        {#if fillHover.fills.length > 1}
          {#if most}<hr />{/if}
          <span></span><span></span><span class="dim">Total</span><span class="dim">Avg. price</span>
          {#each fillHover.sides.filter((g) => g.n > 1 || fillHover.fills.length > most) as g (g.buy)}
            <div data-testid="fill-total"><span class="dim">{g.n === 1 ? '1 fill' : `${g.n} fills`}</span><span class:buy={g.buy} class:sell={!g.buy}>{g.buy ? 'Buy' : 'Sell'}</span><b>{fmtSz(g.sz, d)}</b><b>{fmtPx(g.notional / g.sz, d ?? 0, isSpot(market.coin))}</b></div>
          {/each}
          {#if fillHover.sides.length > 1}
            {@const net = netOf(fillHover.sides, 10 ** -(d ?? 8))}
            <div data-testid="fill-net"><span class="dim">Net</span>{#if net.sz}<span class:buy={net.sz > 0} class:sell={net.sz < 0}>{net.sz > 0 ? 'Buy' : 'Sell'}</span><b>{fmtSz(Math.abs(net.sz), d)}</b><b></b>{:else}<span>Flat</span><b></b><b></b>{/if}</div>
            {#if net.sz}<div data-testid="fill-even"><span class="dim wide">Break-even after fees</span><b>{net.px > 0 ? fmtPx(net.px, d ?? 0, isSpot(market.coin)) : net.sz > 0 ? 'any price' : 'none'}</b></div>{/if}
            <div data-testid="fill-pnl"><span class="dim wide">Round trip after fees</span><b class:buy={net.pnl > 0} class:sell={net.pnl < 0}>{net.pnl > 0 ? '+' : ''}{fmtIn(net.pnl, quoteOf(market.coin))}</b></div>
          {/if}
        {/if}
      </div>
    {/if}
    {#if legend}
      {@const b = legend.bar}
      {@const full = !narrow.current}
      {@const sp = full ? ' ' : ''}
      {@const hidden = priceRows.length + compareView.rows.length + (biases.length ? 1 : 0)}
      <div class="legends" class:all={legendAll} bind:this={legendBox} bind:clientHeight={legendH} style:max-height={legendAll ? `${legendRoom}px` : null} style:left="{axisL + 8}px" style:right="{axisW + (narrow.current ? 0 : 8)}px">
        <div class="ohlc" class:down={b.close < b.open} class:short={!full} class:idle={!legendOpen && !legend.focused} bind:clientHeight={ohlcH} data-testid="chart-legend" data-time={b.time}>
          <button class="fold" data-testid="legend-toggle" aria-expanded={legendOpen} title={legendOpen ? 'Collapse legend' : 'Expand legend'} onclick={(e) => (e.currentTarget.blur(), legendOpen && cut && !legendAll ? (legendAll = true) : ((legendOpen = !legendOpen), (legendAll = false)))}>{legendOpen ? `▾${cut ? ` +${cut}` : ''}` : `▸${hidden ? ` +${hidden}` : ''}`}</button>
          {#if full}<span class="legend-market">{nameOf(market.coin)} · {ivLabel(settings.chart.interval)}</span>{/if}
          <span>O{sp}<b>{px(b.open)}</b></span>
          <span>H{sp}<b>{px(b.high)}</b></span>
          <span>L{sp}<b>{px(b.low)}</b></span>
          <span>C{sp}<b data-testid="legend-close">{px(b.close)}</b></span>
          <b data-testid="legend-change">{moved(b.close - b.open)} ({fmtPct((b.close - b.open) / b.open)})</b>
          {#if legendOpen && !settings.chart.volume}<span class="ohlc-volume">Vol <b>{fmtCompact(b.volume)}</b> <b>{usdVol(b)}</b></span>{/if}
          {#if legendOpen && !narrow.current}<span class="timestamp" data-testid="chart-timestamp">{barTime(b.time)}</span>{/if}
        </div>
        {#each legendOpen ? priceRows : [] as r (r.s.id)}{@render studyRow(r)}{/each}
        {#if legendOpen && biases.length}
          <div class="ind" data-testid="legend-ai">
            {#each biases as mark (mark.id)}<button class="bias" data-key={mark.id} data-tone={mark.tone ?? 'neutral'} data-testid="ai-bias" title="Discuss this annotation" aria-label="Discuss annotation: {mark.label}" onclick={() => discuss(mark.id)}>AI {mark.label}</button>{/each}
          </div>
        {/if}
        {#each legendOpen ? compareView.rows : [] as r (r.coin)}
          <div class="ind" data-testid="legend-compare" data-coin={r.coin}>
            <span class="plot" style:--plot={r.color}>{nameOf(r.coin)}</span>
            <button class="rm" data-testid="compare-remove" title="Stop comparing {nameOf(r.coin)}" aria-label="Stop comparing {nameOf(r.coin)}" onclick={(e) => (e.currentTarget.blur(), toggleCompare(r.coin))}>×</button>
            <b class="val" data-testid="compare-value">{r.value}</b>
            {#if r.pct}<b class="val plot" style:--plot={r.color} data-testid="compare-pct">{r.pct}</b>{/if}
          </div>
        {/each}
      </div>
    {/if}
    {#if settings.chart.volume}<div class="legends" style:top="{(paneTop.volume ?? 0) + 4}px" style:left="{axisL + 8}px" style:right="{axisW + (narrow.current ? 0 : 8)}px"><div class="ind" data-testid="legend-volume"><span class="name">Volume</span> <b data-testid="value-volume">{legend ? fmtCompact(legend.bar.volume) : '—'}</b> <b data-testid="value-volume-usd">{legend ? usdVol(legend.bar) : ''}</b></div></div>{/if}
    {#each rows.filter((r) => r.def.pane === 'own') as r (r.s.id)}
      <div class="legends" style:top="{(paneTop[r.s.id] ?? 0) + 4}px" style:left="{axisL + 8}px" style:right="{axisW + (narrow.current ? 0 : 8)}px">{@render studyRow(r)}</div>
    {/each}
    {#each aiView.labels as l (l.key)}
      <button class="tag ai" data-tone={l.tone} title="Discuss this annotation" aria-label="Discuss annotation: {l.text}" onclick={() => discuss(l.key)} hidden={l.y < 0} data-testid="ai-label" data-mine={l.mine} data-key={l.key} style:left="{l.left}px" style:transform="translate3d(0,{l.y}px,0) translateY(-50%)" style:height="{aiView.height}px" style:max-width={l.max === null ? null : `min(50%, ${l.max}px)`} style:visibility={l.placed ? null : 'hidden'} bind:offsetWidth={l.w}><span>{l.text}</span></button>
    {/each}
    {#each lineLabels.groups as g (g.rows[0].key)}
      {@const open = lineLabels.open === g.key}
      <div class="tag fill" class:buy={g.buy} class:open hidden={g.y < 0} data-testid="line-group" data-key={g.key} data-oids={g.rows.map((r) => r.o.oid).join(',')} style:left="{g.left}px" style:transform="translate3d(0,{g.y}px,0) translateY(-50%)" style:height="{lineLabels.size}px" style:max-width="{Math.max(0, lineLabels.max)}px" style:visibility={g.w ? null : 'hidden'} bind:offsetWidth={() => g.w, (w) => measured(g, w)}>
        <span class="clip" style:font-size="min(1em, 4.2vw)" title={g.text}>{g.label}</span>{' '}
        <button class="x" data-testid="group-open" style:width="{lineLabels.size}px" title={open ? 'Hide these orders' : 'List these orders'} aria-expanded={open} aria-label="List {g.rows.filter((r) => !r.gone).length} orders" onclick={(e) => (e.currentTarget.blur(), toggleGroup(g.key))}>{open ? '▾' : '▸'}</button>
        {#if open && !narrow.current}
          <div class="rows" class:up={g.up} popover="manual" {@attach (n) => n.showPopover()} data-testid="group-list" onscroll={measureRows} style:--cols={spot ? 4 : null} style:left="{g.vx}px" style:top="{g.vy}px" style:min-width={holds(g.rows) ? `${Math.min(listW, g.span)}px` : null} style:max-width="{g.span}px" style:max-height="{g.room}px" style:grid-auto-rows="minmax({Math.max(30, lineLabels.size * 2)}px, max-content)">
            {@render groupRows(g)}
          </div>
        {/if}
      </div>
    {/each}
    {#if lineLabels.at}
      {@const { y, right, pnl, text } = lineLabels.at}
      <div class="tag quiet" data-testid="hover-pnl" aria-hidden="true" style:left="{right}px" style:transform="translate3d(0,{y}px,0) translate(-100%,-50%)" style:height="{lineLabels.size}px"><span class="pnl" class:buy={pnl > 0} class:sell={pnl < 0}>{text}</span></div>
    {/if}
    {#each lineLabels.shown as t (t.key)}
      {@const quiet = t.kind === 'mfe' || t.kind === 'mae'}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div class="tag" class:buy={t.buy} class:fill={t.tag} class:under={t.under} class:drag={t.drag} class:hold={t.hold} class:quiet class:over={t.over} class:still={!t.tag && !t.drag && !t.x} class:shown={t.kind === 'position' && revealed > 0} onclick={t.kind === 'position' ? showClose : undefined} hidden={t.y < 0} title={t.hint} data-help={t.kind === 'liq' && t.hint ? '' : undefined} data-testid={quiet ? 'extreme-tag' : 'line-tag'} data-kind={t.kind} data-key={t.key} data-tag={t.o?.oid} style:left="{t.left}px" style:transform="translate3d(0,{t.y}px,0) translateY(-50%)" style:height="{lineLabels.size}px" style:max-width={lineLabels.max <= 0 ? null : `${t.cap || lineLabels.max}px`} style:visibility={quiet && (t.over || t.under) && t.y - lineLabels.size / 2 < legendH + 4 && narrow.current && legendOpen ? 'hidden' : null} bind:offsetWidth={t.w}>
        {#if t.drag && !t.tag}<span class="grip" data-testid="line-grip" title={t.o ? 'Drag to move this order' : 'Drag to place or move a TP or SL'}>⋮</span>{' '}{/if}
        {#each t.parts as part, i}
          {@const est = !!t.est && part === t.est}
          {@const pnl = est || (t.kind === 'position' && i === 0)}
          {#if t.named && !lineLabels.priced && i === (t.tag ? 0 : 1)}<span>{t.px}</span>{' '}{/if}
          <span class:clip={est || (quiet && i > 0)} class:est class:pnl class:buy={pnl && t.pnl! > 0} class:sell={pnl && t.pnl! < 0} style:color={t.why && part === t.why ? 'var(--dim)' : null}>{#if quiet && i === 0 && t.pnl !== undefined}{part.slice(0, part.indexOf(' · '))} · <b class="pnl" class:buy={t.pnl > 0} class:sell={t.pnl < 0}>{signed(t.pnl)}</b>{:else}{part}{/if}</span>{' '}
        {/each}
        {#if t.x && t.o}
          {@const o = t.o}
          <button class="x" data-testid="line-cancel" data-oid={o.oid} disabled={t.busy} style:width="{lineLabels.size}px" title="Cancel this order" aria-label="Cancel {o.coin} order {o.oid}" onclick={(e) => cancelShown(e, o)}>✕</button>
        {:else if t.x && t.kind === 'position'}
          <button class="x close" data-testid="line-close" disabled={t.busy} style:width="{lineLabels.size}px" title="Close this position…" aria-label="Close {market.coin} position" onclick={closeShown}>✕</button>
        {/if}
      </div>
    {/each}
  </div>
  {#if narrow.current && (openGroup || shield)}
    <button class="group-scrim" data-testid="group-scrim" tabindex="-1" aria-label="Close the order list" onclick={() => openGroup && toggleGroup(openGroup.key)}></button>
  {/if}
  {#if narrow.current && openGroup}
    {@const g = openGroup}
    <div class="group-sheet" style:--side={g.buy ? 'var(--buy)' : 'var(--sell)'} style:--ink={g.buy ? 'var(--buy-text)' : 'var(--sell-text)'} role="dialog" aria-modal="true" aria-label={g.text} data-testid="group-list" data-key={g.key}>
      <div class="sheet-head"><span>{g.text}</span><button class="x" data-testid="group-close" aria-label="Close" onclick={() => toggleGroup(g.key)} {@attach (b) => b.focus()}>✕</button></div>
      <div class="sheet-rows" onscroll={measureRows} style:--cols={spot ? 4 : null}>{@render groupRows(g)}</div>
    </div>
  {/if}
  {#if !narrow.current && ui.panelTab === 'ai'}<Dock top={Math.max(40, ohlcH + 8)} />{/if}
  {#if !noAi()}
    <AnnotationChat time={barTime} {collect} dock={(p) => ((candles?.priceToCoordinate(p) ?? 0) > priceH / 2 ? 'top' : 'bottom')} />
  {/if}
  {#if ui.overlay === 'indicators'}<Indicators />{/if}
  {#if ui.overlay === 'goto'}<GoTo {barZone} {timezone} presets={!inlineRanges} {pickRange} {goTo} />{/if}
  <!-- Native fullscreen shows only this element's subtree, so the page's picker cannot appear over it. -->
  {#if fullscreen && (ui.overlay === 'picker' || ui.overlay === 'compare')}<MarketPicker compare={ui.overlay === 'compare'} />{/if}
  {#if fullscreen}<Toasts />{/if}
  {#if studyId !== null && settings.chart.studies.some((s) => s.id === studyId)}<StudySettings id={studyId} />{/if}
  {#if lineLabels.strip}
    {@const s = lineLabels.strip}
    {#if s.at === 'drag'}<div class="strip top" data-testid="chart-strip" {@attach inView}>{@render change(s.l, s.why)}</div>
    {:else if s.at === 'tip'}<div class="strip" data-testid="chart-strip">{s.text}</div>
    {:else}
      {@const press = (e: MouseEvent & { currentTarget: HTMLElement }, send: boolean) => (e.currentTarget.blur(), pressedOn(e) && s.act(send))}
      <div class="strip" data-testid="chart-strip">
        {@render change(s.l, s.why, s.state)}
        <button data-testid="strip-discard" disabled={s.sent} onclick={(e) => press(e, false)}>Discard</button>
        <button class="confirm" data-testid="strip-send" disabled={s.sent || !!s.why} onclick={(e) => press(e, true)}>{s.verb}</button>
      </div>
    {/if}
  {/if}
  <div class="chart-footer" class:ranged={inlineRanges} data-testid="chart-footer">
    <div class="ranges">
      {#if railFit === 0}{@render moreTools()}{/if}
      {#if inlineRanges}{#each RANGES as [label, days]}<button data-testid="range-{label}" onclick={(e) => (e.currentTarget.blur(), pickRange(days))}>{label}</button>{/each}{/if}
      <button data-testid="chart-goto" aria-label="Go to date" title="Go to a date or range" onclick={(e) => (e.currentTarget.blur(), (ui.overlay = 'goto'))}><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><rect x="2" y="3" width="12" height="11" rx="1" /><path d="M2 6.5h12M5 1.5v3M11 1.5v3" /></svg></button>
    </div>
    <span class="funding" data-testid="chart-funding" aria-hidden="true"></span>
    <label class="timezone"><time data-testid="chart-clock" datetime={now ? new Date(now).toISOString() : null}>{#if now}{zoneFormats.clock.format(now)} ({clockOffset}){:else}—{/if}</time><span aria-hidden="true">⌄</span><select aria-label="Chart timezone" data-testid="chart-timezone" value={settings.chart.timezone} onfocus={prepareZoneOffsets} onpointerdown={prepareZoneOffsets} onkeydown={prepareZoneOffsets} onchange={(e) => { settings.chart.timezone = e.currentTarget.value; persist(); e.currentTarget.blur(); }}>
      <option value="local">{zoneLabel('local')}</option>
      <optgroup label="Common regions">{#each commonZones as zone}<option value={zone}>{zoneLabel(zone)}</option>{/each}</optgroup>
      <optgroup label="All regions">{#each otherZones as zone}<option value={zone}>{zoneLabel(zone)}</option>{/each}</optgroup>
    </select></label>
    <span class="scales" onfocusout={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) scaleMenu = false; }}>
      {#each SCALES as [cmd, id, text, action]}
        {@const on = cmd === 'invert' ? scale.invert : scaleMode === MODES[cmd]}
        <button class="mode" class:on aria-pressed={on} data-testid="scale-{id}" title="{text} ({keys(action)})" onclick={(e) => (e.currentTarget.blur(), pressedOn(e) && command(cmd))}>{id === 'pct' ? '%' : id}</button>
      {/each}
      <button class="mode" class:on={autoOn} aria-pressed={autoOn} data-testid="scale-auto" title="Auto-scale ({keys('chartReset')})" onclick={(e) => (e.currentTarget.blur(), pressedOn(e) && command('reset'))}>auto</button>
      <button class="mode" class:on={scaleMenu} aria-expanded={scaleMenu} aria-label="Chart scale settings" title="Chart scale settings" data-testid="scale-menu" onclick={(e) => pressedOn(e) && (scaleMenu = !scaleMenu)}><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="M8 1.5 13.6 4.75v6.5L8 14.5l-5.6-3.25v-6.5z" /><circle cx="8" cy="8" r="2.1" /></svg></button>
      {#if scaleMenu}
        {@const regular = scaleMode === PriceScaleMode.Normal}
        <div class="ui-menu scale-menu" role="menu" tabindex="-1" aria-label="Chart scale settings" data-testid="scale-settings" onkeydown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); scaleMenu = false; } }} {@attach () => menuOpen(() => (scaleMenu = false))}>
          {#snippet item(id: string, label: string, on: boolean, run: () => void, key = '', disabled = false)}
            <button role="menuitemcheckbox" aria-checked={on} {disabled} data-testid="scale-item-{id}" onclick={() => { run(); scaleMenu = false; }}><span class="tick" aria-hidden="true">{on ? '✓' : ''}</span><span>{label}</span><span class="key">{key}</span></button>
          {/snippet}
          {@render item('auto', 'Auto (fits data to screen)', autoOn, () => command('reset'), keys('chartReset'))}
          {@render item('invert', 'Invert scale', scale.invert, () => command('invert'), keys('chartInvert'))}
          <hr />
          {@render item('regular', 'Regular', regular, () => setScale('normal'))}
          {@render item('percent', 'Percent', scaleMode === MODES.percent, () => setScale('percent'), keys('chartPercent'))}
          {@render item('log', 'Logarithmic', scaleMode === MODES.log, () => setScale('log'), keys('chartLog'))}
          <hr />
          {@render item('extremes', 'MFE & MAE lines', extremesOn(), () => { settings.chart.indicators.extremes.on = !settings.chart.indicators.extremes.on; persist(); }, '', !settings.chart.indicators.positions.on)}
          {@render item('fills', 'Buy/sell markers', settings.chart.indicators.fills.on, () => { settings.chart.indicators.fills.on = !settings.chart.indicators.fills.on; persist(); })}
          {#if !noCopilot()}{@render item('ai', 'AI annotations', settings.chart.indicators.ai.on, () => { settings.chart.indicators.ai.on = !settings.chart.indicators.ai.on; persist(); })}{/if}
          <hr />
          {@render item('more', 'More settings…', false, () => openSettings('display'))}
        </div>
      {/if}
    </span>
  </div>
</div>

<style>
  .copilot-launch { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
  .intervals .copilot-launch:hover, .intervals .copilot-launch[aria-expanded='true'] { background: var(--surface); color: var(--bright); }
  .copilot-launch span { color: var(--accent); }
  .wrap > :global(.annotation-chat.top) { top: 40px; }
  .wrap:has(> :global(.copilot:not(.free))) > :global(.annotation-chat) { right: clamp(12px, 100% - min(var(--aw, 380px), 100% - 24px) - 12px, var(--axis-w, 0px) + var(--dock-w, 340px) + 16px); }
  .measure-hint { position: absolute; z-index: 2; transform: translateX(-50%); padding: 4px 10px; white-space: nowrap; pointer-events: none; background: var(--panel); color: var(--bright); border: 1px solid var(--line); border-radius: var(--radius); }
  .chart-refresh { position: absolute; z-index: 2; transform: translateX(-50%); opacity: 0; visibility: hidden; transition: opacity 0.15s, visibility 0.15s; }
  .chart-refresh.shown, .chart-refresh:focus-within { opacity: 1; visibility: visible; }
  .chart-refresh button { width: 20px; height: 20px; min-width: 0; min-height: 0; padding: 0; border-radius: 0; border: 0; background: none; color: var(--dim); font-size: 16px; line-height: 1; }
  .chart-refresh button:hover { color: var(--bright); }
  .chart-footer button { background: var(--panel); color: var(--dim); }
  .chart-coin { flex: none; padding: 4px 6px; color: var(--bright); font-weight: 600; white-space: nowrap; }
  .intervals > :global(.zen-toggle) { margin-inline-start: 8px; }
  .chart-footer button.on { color: var(--accent); }
  .scales { position: relative; display: inline-flex; align-items: center; gap: inherit; }
  .scales > button { display: inline-flex; align-items: center; }
  .scale-menu { position: absolute; right: 0; bottom: calc(100% + 6px); z-index: 6; display: grid; min-width: 250px; padding: 4px 0; white-space: nowrap; }
  .chart-footer .scale-menu button { display: grid; grid-template-columns: 2ch 1fr auto; gap: 8px; align-items: center; padding: 5px 12px; background: none; color: var(--text); text-align: left; border-radius: 0; }
  .chart-footer .scale-menu button:hover { background: var(--surface); color: var(--bright); }
  .scale-menu .tick { color: var(--accent); }
  .scale-menu .key { color: var(--dim); }
  .scale-menu hr { width: 100%; margin: 4px 0; border: 0; border-top: 1px solid var(--line); }
  .wrap { position: relative; display: grid; grid-template: auto minmax(0, 1fr) auto / auto minmax(0, 1fr); height: 100%; }
  .intervals, .chart-footer { grid-column: 1 / -1; }
  .intervals { display: flex; align-items: center; gap: 2px; padding: 4px 8px; border-bottom: 1px solid var(--line); }
  .rail { grid-area: 2 / 1; position: relative; z-index: 2; display: flex; flex-direction: column; align-items: center; gap: 2px; width: 36px; padding: 4px 0; border-right: 1px solid var(--line); }
  .more { position: relative; }
  .rail-menu { position: absolute; top: 0; left: calc(100% + 6px); display: flex; gap: 2px; max-width: calc(100vw - 64px); overflow-x: auto; overscroll-behavior: contain; touch-action: pan-x; padding: 2px; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); }
  .rail-menu button { flex-shrink: 0; }
  .ranges .more { position: static; }
  .ranges .rail-menu { top: auto; bottom: calc(100% + 4px); left: 4px; max-width: calc(100% - 8px); }
  .rail button, .ranges .more button { flex-shrink: 0; display: grid; place-items: center; width: 30px; height: 30px; min-width: 0; min-height: 0; padding: 0; background: none; color: var(--dim); font-family: var(--mono); border-radius: var(--radius); }
  .rail button:hover, .ranges .more button:hover { color: var(--bright); }
  .rail button.on, .ranges .more button.on { color: var(--accent); background: var(--surface); }
  .rail button.off, .ranges .more button.off { opacity: 0.4; cursor: not-allowed; }
  .rail hr { flex-shrink: 0; width: 20px; margin: 3px 0; border: 0; border-top: 1px solid var(--line); }
  .intervals button { background: none; color: var(--dim); }
  .intervals button.on { color: var(--bright); background: var(--surface); }
  .chart-footer.ranged { flex-wrap: nowrap; }
  .ranged > * { flex-shrink: 0; }
  .ranged > .funding { flex: 1 1 0; min-width: 0; flex-wrap: nowrap; white-space: nowrap; }
  .ranges { display: flex; align-items: center; gap: 2px; margin-right: 8px; }
  .ranges button { display: inline-flex; align-items: center; padding: 2px 6px; }
  .funding { margin-right: auto; display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; color: var(--dim); }
  .chart-footer { position: relative; z-index: 2; display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 4px; padding: 4px 8px; border-top: 1px solid var(--line); flex-shrink: 0; }
  .chart-footer:has(.scale-menu) { z-index: 9; }
  .timezone { position: relative; display: inline-flex; align-items: center; gap: 6px; color: var(--chart-axis); padding: 2px 6px; font-variant-numeric: tabular-nums; }
  .timezone:focus-within { outline: 1px solid var(--accent); }
  .timezone select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
  .timestamp { color: var(--dim); }
  .tools { display: flex; align-items: center; gap: 2px; margin-inline-start: auto; color: var(--dim); }
  .rm { min-width: 0; min-height: 0; padding: 0 4px; background: none; color: var(--dim); font: inherit; pointer-events: auto; }
  .chart { grid-area: 2 / 2; position: relative; min-width: 0; width: 100%; max-width: 100%; min-height: 0; overflow: hidden; contain: strict; container-type: size; }
  .chart :global(.tv-lightweight-charts) { position: relative; z-index: 0; }
  .legends { position: absolute; top: 4px; left: 8px; z-index: 4; display: grid; grid-template-columns: minmax(0, 1fr); justify-items: start; gap: 1px; color: var(--dim); font: calc(var(--fs) * 1.071)/1.4 var(--mono); pointer-events: none; }
  .legends > * { max-width: 100%; margin-left: -4px; padding: 0 4px; background: color-mix(in srgb, var(--bg) 88%, transparent); border-radius: var(--radius); }
  .ohlc, .ind { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 10px; }
  .ohlc span, .ind > *, .vals > * { white-space: nowrap; }
  /* The $ figure shows whole or not at all: a second line would run under the pane below. */
  [data-testid='legend-volume'] { height: 1.4em; overflow: hidden; }
  .ohlc .legend-market, .ohlc .timestamp, .ohlc .ohlc-volume { min-width: 0; white-space: normal; }
  .ohlc .legend-market { overflow-wrap: anywhere; color: var(--text); }
  .ohlc .ohlc-volume b { white-space: nowrap; }
  .ohlc.short { gap: 0 8px; }
  .legends.all { overflow-y: auto; pointer-events: auto; }
  .ohlc b { font-weight: 400; color: var(--buy); }
  .fold { min-width: 4ch; padding: 0 2px; text-align: left; background: none; border: 0; color: var(--dim); font: inherit; cursor: pointer; pointer-events: auto; }
  .fold:hover { color: var(--bright); }
  .ohlc.down b { color: var(--sell); }
  .ind { gap: 0 6px; }
  .ind b { font-weight: 400; color: var(--bright); }
  .ind .name { color: var(--text); font-weight: 500; }
  .vals { display: flex; flex-wrap: wrap; gap: 0 6px; min-width: 0; }
  /* A plot's colour is picked for its line; as text it is moved toward the text colour to stay readable in every theme. */
  .ind .vals .val, .ind .plot { color: color-mix(in oklab, var(--plot) 60%, var(--text)); }
  .study > .name { min-width: 0; white-space: normal; }
  .study { position: relative; pointer-events: auto; }
  .study .inputs { min-width: 0; min-height: 0; padding: 0; background: none; border: 0; color: var(--dim); font: inherit; }
  .study.off > :not(.acts) { opacity: 0.5; }
  .acts { display: none; gap: 2px; align-self: center; }
  .study:hover .acts, .study:focus-within .acts, .acts.shown { display: inline-flex; }
  .study .acts[hidden] { display: none; }
  .acts button { display: grid; place-items: center; width: 22px; height: 18px; min-width: 0; min-height: 0; padding: 0; background: none; color: var(--dim); border-radius: var(--radius); }
  .acts.shown { margin-block: -5px; }
  .acts.shown button { position: relative; z-index: 1; width: 34px; height: 34px; }
  .acts button:hover { color: var(--bright); background: var(--surface); }
  /* The whole row opens a phone's actions, so the rows can sit close together. */
  .study-toggle { min-width: 0; min-height: 0; padding: 0; background: none; border: 0; color: inherit; font: inherit; }
  .study-toggle::after { content: ''; position: absolute; inset: 0; }
  .hist { color: var(--dim); }
  .fill-card { position: absolute; z-index: 7; display: grid; grid-template-columns: repeat(4, auto); gap: 1px 12px; padding: 6px 8px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); font: max(8px, min(calc(var(--fs) * 0.929), 4.9cqw))/1.5 var(--mono); white-space: nowrap; pointer-events: none; }
  .fill-card > div:not(.more) { display: contents; }
  .fill-card span:is(:nth-of-type(4n), :nth-of-type(4n - 1)), .fill-card b { text-align: right; }
  .fill-card b { color: var(--bright); font-weight: 600; }
  .fill-card .buy { color: var(--buy-text); }
  .fill-card .sell { color: var(--sell-text); }
  .fill-card hr { grid-column: 1 / -1; width: 100%; margin: 3px 0; border: 0; border-top: 1px solid var(--line); }
  .fill-card .more { grid-column: 1 / -1; }
  .fill-card .wide { grid-column: 1 / 4; text-align: left; }
  .retrying { position: absolute; inset: 0; z-index: 4; display: grid; place-items: center; color: var(--dim); font-family: var(--mono); pointer-events: none; }
  .tag { --side: var(--sell); --ink: var(--sell-text); position: absolute; top: 0; z-index: 3; display: flex; box-sizing: border-box; will-change: transform; font: max(8px, calc(var(--fs) * 0.92))/1.2 var(--mono); white-space: nowrap; color: var(--text); background: color-mix(in srgb, var(--panel) 92%, transparent); }
  .tag[hidden] { display: none; }
  .tag.buy { --side: var(--buy); --ink: var(--buy-text); }
  .tag:is([data-kind=order], [data-kind=exit]) > span:not(.grip, .pnl), .tag[data-kind=position] > span:last-of-type, .tag.fill > span:not(.pnl) { color: var(--ink); }
  .tag > * { display: flex; align-items: center; justify-content: center; padding: 0 0.45em; }
  .tag > .clip { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .tag > .est { align-self: center; color: var(--text); }
  .tag > .est.buy { color: var(--buy-text); }
  .tag > .est.sell { color: var(--sell-text); }
  .tag .pnl, .row .pnl { color: var(--text); }
  .row.gone { opacity: 0.45; }
  .row[style*='height'] { overflow: clip; }
  .tag .pnl.buy, .row .pnl.buy { color: var(--buy-text); }
  .tag .pnl.sell, .row .pnl.sell { color: var(--sell-text); }
  .tag b.pnl { font-weight: inherit; }
  .tag.fill { color: var(--text); background: var(--panel); border-radius: var(--radius); }
  .tag.fill > .clip { align-self: center; }
  /* TP, SL and stop labels paint a thinner bar; the box keeps its height for taps and drags. */
  .tag:is([data-kind=order], [data-kind=exit]):not(.fill) { --bar: color-mix(in srgb, var(--panel) 92%, transparent); background: linear-gradient(var(--bar), var(--bar)) 0 2px / 100% calc(100% - 4px) no-repeat; }
  .tag:is([data-kind=order], [data-kind=exit]):not(.fill) > .x { border-block: 2px solid transparent; background-clip: padding-box; }
  .tag.drag { cursor: ns-resize; }
  .tag.hold { touch-action: none; }
  .tag { user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
  .moving .tag:not([data-kind='exit']) { opacity: 0.4; pointer-events: none; }
  .moving .tag[data-kind='exit'] { z-index: 6; }
  /* A finger's height to drag it by again. */
  .moving .tag[data-kind='exit']::before { content: ''; position: absolute; inset: calc(50% - 22px) 0; }
  .moving .chart-footer { pointer-events: none; }
  .strip { position: absolute; grid-area: 3 / 1 / 4 / -1; inset: auto 0 0; z-index: 3; display: flex; align-items: center; gap: 4px; min-height: max(44px, 100%); padding: 0 4px 0 8px; background: var(--panel); border: solid var(--line); border-width: 1px 0; font: 13px/1.2 var(--mono); }
  .strip.top { grid-row: 1 / 2; inset: 0 0 auto; z-index: 31; }
  .wrap.fullscreen:has(.strip) { --toast-bottom: 52px; }
  .change { flex: 1; display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 8px; min-width: 0; }
  .change > b { color: var(--accent); font-size: 15px; white-space: nowrap; }
  .change > i { color: var(--bright); font-style: normal; font-weight: 600; white-space: nowrap; }
  .strip button { flex: none; align-self: stretch; min-width: 60px; margin-block: -1px; padding: 0 6px; background: none; color: var(--dim); animation: arm 400ms; }
  .strip .confirm { min-width: 72px; border: 4px solid transparent; border-radius: 8px; background: var(--accent) padding-box; color: var(--bg); }
  .tag.ai { --side: var(--bright); z-index: 2; max-width: 50%; padding: 0; --ink: var(--bright); color: var(--ink); border-radius: var(--radius); pointer-events: auto; cursor: pointer; font: 600 var(--fs)/1.4 var(--mono); }
  .tag.ai:focus-visible, .bias:focus-visible { outline: 2px solid var(--bright); outline-offset: 2px; }
  .tag.ai:hover, .bias:hover { filter: brightness(1.2); }
  .tag.ai[data-tone=support], .bias[data-tone=support] { --side: var(--buy); --ink: var(--buy-text); }
  .tag.ai[data-tone=resistance], .bias[data-tone=resistance] { --side: var(--warn); --ink: var(--warn-text); }
  .tag.ai[data-tone=invalidation], .bias[data-tone=invalidation] { --side: var(--sell); --ink: var(--sell-text); }
  .fullscreen { position: fixed; inset: 0; z-index: 20; background: var(--panel); width: 100%; height: 100%; padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); }
  .tag.ai > span { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .bias { --side: var(--bright); padding: 4px 8px; color: var(--ink, var(--side)); border: 1px solid var(--side); border-radius: var(--radius); background: var(--panel); font-size: var(--fs); font-weight: 600; pointer-events: auto; cursor: pointer; }
  .tag.still { z-index: 2; }
  .tag.quiet { z-index: 1; pointer-events: none; opacity: 0.7; }
  .tag.quiet > .clip { align-self: center; }
  /* Not a flex box, which would swallow the space before the amount. */
  .tag.quiet > span { display: block; align-self: center; }
  .tag.quiet > * + * { padding-left: 0; }
  .tag.quiet:is([data-kind=mfe], [data-kind=mae]) { opacity: 1; color: var(--dim); background: color-mix(in srgb, var(--panel) 65%, transparent); }
  .tag.quiet[data-kind] .pnl.buy { color: color-mix(in srgb, var(--buy-text) 50%, var(--dim)); }
  .tag.quiet[data-kind] .pnl.sell { color: color-mix(in srgb, var(--sell-text) 50%, var(--dim)); }
  .tag.over:not(.under) { z-index: 5; }
  .tag > .x { flex: none; border-left: 0; }
  .tag > .grip { padding-right: 0; }
  .tag > .grip + * { padding-left: 0.3em; }
  .tag.open { z-index: 5; }
  .tag > .rows { position: fixed; inset: auto; margin: 0; color: inherit; font-size: var(--fs); display: grid; grid-template-columns: repeat(var(--cols, 5), auto) 22px; grid-template-rows: auto; align-items: stretch; justify-content: stretch; padding: 0; overflow: auto; overscroll-behavior: contain; overflow-anchor: none; background: var(--panel); border: 1px solid var(--line); user-select: text; -webkit-user-select: text; }
  .tag > .rows.up { transform: translateY(-100%); }
  .tag > .rows .row > span, .tag > .rows .group-heading > span { padding-inline: 0.7em; }
  .rows, .sheet-rows { scrollbar-width: thin; scrollbar-color: var(--dim) var(--panel); }
  .rows::-webkit-scrollbar, .sheet-rows::-webkit-scrollbar { width: 6px; height: 6px; }
  .rows::-webkit-scrollbar-thumb, .sheet-rows::-webkit-scrollbar-thumb { background: var(--dim); border-radius: var(--radius); }
  .rows::-webkit-scrollbar-track, .rows::-webkit-scrollbar-corner, .sheet-rows::-webkit-scrollbar-track, .sheet-rows::-webkit-scrollbar-corner { background: var(--panel); }
  .group-totals { grid-column: 1 / -1; position: sticky; bottom: 0; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 16px; padding: 8px; background: var(--surface); color: var(--dim); border-top: 1px solid var(--line); white-space: normal; }
  .group-totals > span { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; font-size: max(10px, calc(var(--fs) * 0.83)); }
  .group-totals b { color: var(--text); font-size: max(8px, calc(var(--fs) * 0.92)); font-weight: 500; white-space: nowrap; }
  .next { grid-column: 1 / -1; height: 1px; }
  .group-heading { display: contents; }
  .group-heading > .sort { cursor: pointer; }
  .group-heading > .sort.sorted { color: var(--accent); font-weight: 700; }
  .group-heading > span { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; justify-content: flex-end; padding: 4px 6px; background: var(--surface); color: var(--dim); font-size: max(8px, calc(var(--fs) * 0.92)); border-bottom: 1px solid var(--line); }
  .group-scrim { position: fixed; inset: 0; z-index: 20; padding: 0; background: #0008; border: 0; border-radius: 0; }
  .group-sheet { position: fixed; inset: auto 0 0; z-index: 21; display: flex; flex-direction: column; max-height: 85vh; max-height: 85dvh; padding: 0 env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); font: 14px/1.2 var(--mono); background: var(--panel); border-top: 1px solid var(--line); border-radius: var(--radius) var(--radius) 0 0; }
  .sheet-head { display: flex; align-items: center; justify-content: space-between; padding-left: 14px; color: var(--ink); font-weight: 600; border-bottom: 1px solid var(--line); }
  .sheet-head .x { width: 44px; height: 44px; border: 0; }
  .sheet-rows { position: relative; display: grid; grid-template-columns: repeat(var(--cols, 5), auto) 44px; align-content: start; overflow: auto; overscroll-behavior: contain; overflow-anchor: none; }
  /* A min-height, not minmax(44px, auto) rows: the sheet's flex height leaves the grid no free space, so minmax tracks never grow past 44px for wrapped text. */
  .sheet-rows .group-heading > span, .sheet-rows .row > * { box-sizing: border-box; min-height: 44px; }
  .sheet-rows .row > span:not(.detail) { white-space: nowrap; overflow-wrap: normal; }
  .sheet-rows .row > .cumulative { min-width: auto; }
  /* As on order cards: a near miss stays off the row's ✕. */
  .sheet-rows .row > .cumulative:active { opacity: 0.6; }
  @media (max-width: 399px) { .sheet-rows :is(.group-heading, .row) > span { padding-inline: 3px; } }
  .sheet-rows .group-heading > span, .sheet-rows .group-totals > span { font-size: 13px; }
  .sheet-rows .group-totals b { font-size: 15px; }
  /* Very long numbers can still make the table wider than the phone: the totals stay in view while it scrolls sideways. */
  .sheet-rows .group-totals { left: 0; justify-self: start; box-sizing: border-box; width: calc(100vw - env(safe-area-inset-left) - env(safe-area-inset-right)); }
  .row .pnl { white-space: nowrap; }
  /* Dimmed next to the header, which would leave too little contrast on Paper. */
  :global(:root[data-theme='paper']) { --child: 100%; }
  .row { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; color: color-mix(in srgb, var(--text) var(--child, 70%), transparent); }
  .row .n { color: var(--dim); }
  .row > .x { position: sticky; right: 0; background: var(--panel); z-index: 1; }
  .group-heading > span:last-child { right: 0; z-index: 2; }
  .row .price { color: color-mix(in srgb, var(--ink) var(--child, 70%), transparent); font-weight: 500; }
  .row .detail { flex-direction: column; align-items: flex-end; justify-content: center; gap: 2px; text-align: right; white-space: normal; overflow-wrap: normal; color: color-mix(in srgb, var(--dim) var(--child, 70%), transparent); }
  .row .detail b { font-weight: 500; }
  .effect-separator { display: none; }
  .row.opening > * { background: color-mix(in srgb, var(--side) 8%, var(--panel)); }
  .row.through > * { background: color-mix(in srgb, var(--side) 16%, var(--panel)); }
  .row:focus-visible { outline: 0; }
  .row.opening .detail { color: color-mix(in srgb, var(--ink) var(--child, 70%), transparent); font-weight: 500; }
  .row .cumulative { display: flex; flex-direction: column; align-items: flex-end; justify-content: center; gap: 1px; min-width: 90px; }
  .cumulative b { display: flex; flex-wrap: wrap; justify-content: flex-end; column-gap: 0.3em; font-weight: 500; white-space: normal; }
  .cumulative b span { white-space: nowrap; }
  .cumulative b.buy { color: color-mix(in srgb, var(--buy-text) var(--child, 70%), transparent); }
  .cumulative b.sell { color: color-mix(in srgb, var(--sell-text) var(--child, 70%), transparent); }
  .row > span { display: flex; align-items: center; justify-content: flex-end; padding: 0 0.45em; }
  .row > span + span { border-left: 1px solid var(--line); }
  .row > * { border-top: 1px solid color-mix(in srgb, var(--side) 12%, transparent); }
  .row:first-child > * { border-top: 0; }
  .x { min-width: 0; min-height: 0; padding: 0; font: inherit; color: inherit; background: none; border: 0; border-left: 1px solid var(--line); border-radius: 0; cursor: pointer; }
  .under .x, .row.under .x, .tag:not(:hover, .shown) > .close { visibility: hidden; }
  @media (pointer: coarse) { .tag:not(.shown) > .close { visibility: hidden; } }
  .x:disabled { opacity: 0.4; cursor: default; }
  .x:enabled:hover { color: var(--side); background: color-mix(in srgb, var(--side) 25%, transparent); }
  .chart-full { display: grid; place-items: center; min-width: 32px; min-height: 32px; }
  .intervals .arm { min-width: 6.5em; font-family: var(--mono); font-size: max(8px, calc(var(--fs) * 0.917)); text-align: center; }
  .intervals .armed { background: var(--warn); color: var(--bg); font-weight: 700; }
  .intervals .chart-full:hover { background: var(--surface); color: var(--bright); }
  .intervals > * { flex-shrink: 0; }
  @media (pointer: coarse) {
    .rail { width: 40px; }
    .rail button, .ranges .more button { width: 34px; height: 34px; }
    .acts { display: inline-flex; }
    .acts button { width: 34px; height: 34px; }
  }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .rail { width: 32px; padding: 2px 0; }
    .rail > button, .rail > .more > button { width: 28px; height: 28px; }
  }
  .iv-menu { display: inline-flex; align-items: stretch; color: var(--bright); }
  .iv-menu :global(button) { padding: 0 8px; }
  .compact .intervals { padding: 2px 4px; }
  .iv.overflow { position: absolute; visibility: hidden; pointer-events: none; }
  .compact .iv.mobile-pin { display: block; padding: 2px 5px; min-width: 0; min-height: 32px; }
  .iv-menu.more { color: var(--dim); border-radius: var(--radius); }
  .iv-menu.more.on { color: var(--bright); background: var(--surface); }
  .iv-menu :global(.menu > button) { justify-content: center; padding: 0 6px; }
  /* Beside the gear, never over it: a second tap on the gear is what closes the menu on an iPhone. */
  @media (max-width: 900px) and (max-height: 700px), (pointer: coarse) and (max-height: 500px) {
    .scale-menu { position: fixed; inset: auto calc(44px + env(safe-area-inset-right)) calc(8px + env(safe-area-inset-bottom)) auto; max-height: calc(100dvh - 16px); overflow-y: auto; }
  }
  @media (width > 900px) and (not ((pointer: coarse) and (max-height: 500px))) {
    .iv-menu :global(.menu > button) { min-width: 24px; min-height: 24px; }
  }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .chart-full { margin-inline-start: auto; }
    .tools { margin-inline-start: 4px; }
    .chart-coin { max-width: 6ch; overflow: hidden; text-overflow: ellipsis; }
    .tag .x { position: relative; }
    .tag .x::after { content: ''; position: absolute; inset: 0 0 0 -8px; }
    .wrap { overflow: hidden; }
    .chart { margin-right: calc(-1 * var(--axis-trim, 10px)); }
    .legends { font-size: var(--fs); }
    .study { align-items: center; min-height: 24px; }
    .study.open > *, .study.open .name { white-space: normal; text-align: left; }
    .study.open .inputs { flex: 1 1 0; }
    .study-toggle .name { text-decoration: underline dashed var(--faint); text-underline-offset: 3px; }
    .ohlc { gap: 0 4px; font-size: max(8px, calc(var(--fs) * 0.929)); }
    .ohlc.short { gap: 0 4px; }
    @media (max-width: 359px) { .ohlc { font-size: max(8px, calc(var(--fs) * 0.857)); } }
    .fold { position: relative; min-width: 16px; min-height: 24px; text-align: left; }
    .idle .fold { min-width: 24px; }
    /* A larger tap area, no further right than where an order label starts. */
    .fold::after { content: ''; position: absolute; inset: -4px -4px -4px -8px; }
    /* A collapsed phone legend shows a candle's OHLC only while one is under the crosshair. */
    .ohlc.idle > :not(.fold) { display: none; }
    .chart-footer { flex-wrap: nowrap; align-items: center; gap: 0; padding: 0 4px; border-top: 0; }
    .chart-footer .funding, .scale-menu .key { display: none; }
    .scale-menu { white-space: normal; }
    .chart-footer button { background: none; padding: 2px 8px; }
    .timezone { order: -1; margin-right: auto; min-height: 36px; padding: 2px 4px; }
    .ranges { margin-right: 0; }
  }
</style>
