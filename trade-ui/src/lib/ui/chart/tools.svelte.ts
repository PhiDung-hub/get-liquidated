import { untrack } from 'svelte';
import type { IChartApi, IPrimitivePaneRenderer, ISeriesApi, ISeriesPrimitive, ISeriesPrimitiveAxisView, Logical, Time } from 'lightweight-charts';
import { market } from '$lib/market/market.svelte';
import { meta } from '$lib/market/meta.svelte';
import { MS, barStart, type Bar, type Interval } from '$lib/market/candles';
import { settings } from '$lib/settings/settings.svelte';
import { codeOf } from '$lib/hotkeys/keymap';
import { annotationChat, type Selection } from '$lib/agent/agent.svelte';
import { menus } from '$lib/ui/order/Menu.svelte';
import { ui } from '$lib/ui/state.svelte';
import { isTouch, isTyping } from '$lib/ui/touch';
import { fmtPx } from '$lib/util/format';
import { logicalToTime, timeToLogical } from './geometry';
import { leftWidth } from './compare.svelte';
import { css, onTheme } from './theme.svelte';
import { clearMeasure, measure, measureUp, narrow, paintMeasure, stampOf } from './measure.svelte';
import { commit, deleteSelected, type Pt, dragPoint, drawingLabels, drawings, hitDrawing, loadDrawings, paintDrawings, placePoint, redoDrawing, undoDrawing } from './drawings.svelte';

/** Price pane coordinates: time (ms) and price to CSS pixels and back. */
export interface View { x(t: number): number | null; t(x: number): number; y(p: number): number | null; p(y: number): number | null; w: number; h: number }
export interface Colors { buy: string; sell: string; accent: string; panel: string; font: string }
type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];

/** Esc peels one layer: a pending tool, then the annotation chat (and its picked point or zone), then the selection, then the measure. */
export function escapeChart(): boolean {
  if (drawings.tool) return Object.assign(drawings, { tool: null, pending: null, hover: null }), true;
  if (annotationChat.markId || annotationChat.pending) return Object.assign(annotationChat, { markId: null, pending: null }), true;
  if (drawings.sel) return (drawings.sel = null), true;
  if (measure.m) return clearMeasure(), true;
  return false;
}

/** The start of the bar now forming: the companion refuses a range that ends in the blank space after it. */
const newestBar = () => barStart(Date.now(), MS[settings.chart.interval as Interval] ?? 60_000);

/**
 * The selected drawing, or else the finished measure, as the point or zone its chat opens on; null when the chart has neither.
 * A horizontal line has no time of its own and a vertical one no price: they sit at the newest bar and at the mark price.
 */
export function pickSelected(): Selection | null {
  const d = drawings.list.find((x) => x.id === drawings.sel);
  const m = measure.m?.done && measure.m.coin === market.coin ? measure.m : null;
  const pts = d ? d.pts : m ? [m.a, m.b] : null;
  if (!pts) return null;
  const interval = settings.chart.interval;
  const bar = newestBar();
  // The companion takes a range within the last year that ends by now.
  const clamp = (t: number) => Math.round(Math.min(bar, Math.max(Date.now() - 364 * 864e5, t)));
  const base = { coin: market.coin, interval };
  const mark = market.ctx?.markPx ?? 0;
  if (d?.kind === 'h') return pts[0].p > 0 ? { ...base, type: 'level', a: pts[0].p, t0: bar, t1: bar } : null;
  if (d?.kind === 'v') return mark > 0 ? { ...base, type: 'level', a: mark, t0: clamp(pts[0].t), t1: clamp(pts[0].t) } : null;
  const [lo, hi] = [Math.min(pts[0].p, pts[1].p), Math.max(pts[0].p, pts[1].p)];
  const [t0, t1] = [clamp(Math.min(pts[0].t, pts[1].t)), clamp(Math.max(pts[0].t, pts[1].t))];
  if (!(lo > 0)) return null;
  return hi > lo ? { ...base, type: 'zone', a: lo, b: hi, t0, t1 } : { ...base, type: 'level', a: lo, t0, t1 };
}

/** Fixed editing keys, taken before the hotkey dispatcher (which ignores Ctrl) while there is something to delete, undo or redo. */
function onKey(e: KeyboardEvent) {
  if (isTouch() || ui.overlay || menus.open || e.repeat || e.altKey || isTyping(e.target)) return;
  const mod = e.ctrlKey || e.metaKey;
  const done = mod && codeOf(e) === 'KeyZ' ? (e.shiftKey ? redoDrawing() : undoDrawing()) : !mod && (e.code === 'Delete' || e.code === 'Backspace') && deleteSelected();
  if (!done) return;
  e.preventDefault();
  e.stopPropagation();
}

/** Draws the measure and the drawings on the candle series; `down` claims a plot mousedown before lightweight-charts pans. */
export function chartTools(chart: IChartApi, series: ISeriesApi<'Candlestick'>, el: HTMLElement, bars: () => Bar[], times: () => number[], step: () => number, top: () => number) {
  const palette = (): Colors => ({ buy: css('--buy'), sell: css('--sell'), accent: css('--accent'), panel: css('--panel'), font: `11px ${css('--mono')}` });
  const colors = palette();
  const view = (): View => {
    const ts = chart.timeScale();
    return {
      x: (t) => {
        const l = timeToLogical(times(), t, step());
        return Number.isFinite(l) ? ts.logicalToCoordinate(l as Logical) : null;
      },
      t: (x) => logicalToTime(times(), ts.coordinateToLogical(x) ?? NaN, step()),
      y: (p) => series.priceToCoordinate(p),
      p: (y) => series.coordinateToPrice(y),
      w: ts.width(),
      h: chart.panes()[0].getHeight()
    };
  };

  let request = () => {};
  let labels: ISeriesPrimitiveAxisView[] = [];
  let timeLabels: ISeriesPrimitiveAxisView[] = [];
  const tag = (at: number | null, text: string, bg: string): ISeriesPrimitiveAxisView => ({ coordinate: () => at ?? -1e6, text: () => text, textColor: () => colors.panel, backColor: () => bg, visible: () => at !== null });
  const draw = (target: Target) =>
    target.useMediaCoordinateSpace(({ context }) => {
      const v = view();
      paintDrawings(context, v, colors);
      paintMeasure(context, v, colors, bars(), step(), top());
      paintAsk(context, v);
    });
  const views = [{ renderer: () => ({ draw }) }];
  const primitive: ISeriesPrimitive<Time> = {
    attached: (p) => void (request = p.requestUpdate),
    detached: () => void (request = () => {}),
    paneViews: () => views,
    priceAxisViews: () => labels,
    timeAxisViews: () => timeLabels,
    updateAllViews: () => {
      const m = measure.m;
      const a = meta.byName.get(market.coin);
      const ends = m ? [m.a, m.b] : [];
      const color = m && measureUp(m) ? colors.buy : colors.sell;
      const lines: [number, string][] = [...ends.map((e): [number, string] => [e.p, color]), ...drawingLabels().map((p): [number, string] => [p, colors.accent])];
      labels = lines.map(([price, bg]) => tag(series.priceToCoordinate(price), fmtPx(price, a?.szDecimals, a?.spot), bg));
      const v = view();
      timeLabels = ends.map((e) => tag(v.x(e.t), stampOf(e.t), color));
    },
    hitTest: (x, y) => {
      if (!(drawings.tool || drawings.list.length) || isTouch()) return null;
      if (drawings.tool) return { externalId: 'tool', zOrder: 'top', cursorStyle: 'crosshair' };
      const g = hitDrawing(view(), x, y);
      return g ? { externalId: g.id, zOrder: 'top', cursorStyle: 'move' } : null;
    }
  };
  series.attachPrimitive(primitive);

  const local = (e: MouseEvent) => {
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left - leftWidth(chart), y: e.clientY - r.top };
  };
  const point = (v: View, x: number, y: number) => ({ t: v.t(x), p: v.p(y) ?? NaN });
  /** A drag by finger follows that finger alone: a second one makes it a pinch, which draws nothing. */
  type Finger = { id: number; drop: () => void };
  /** Follows the pointer, mouse or finger, until release; lightweight-charts never saw the press, so it neither pans nor scales. */
  const track = (x: number, y: number, move: (x: number, y: number) => void, up: (x: number, y: number) => void, finger?: Finger) => {
    const over = new AbortController();
    const { signal } = over;
    let at = { x, y };
    const mine = (e: PointerEvent) => !finger || e.pointerId === finger.id;
    const end = (e: PointerEvent) => {
      if (!mine(e)) return;
      over.abort();
      // A touch the browser takes over ends at 0,0, so its last point stands.
      if (e.type !== 'pointercancel') at = local(e);
      up(at.x, at.y);
    };
    addEventListener('pointermove', (e) => mine(e) && ((at = local(e)), move(at.x, at.y)), { signal });
    addEventListener('pointerup', end, { signal });
    addEventListener('pointercancel', end, { signal });
    if (finger) addEventListener('pointerdown', () => (over.abort(), finger.drop()), { capture: true, signal });
  };

  /** A measure point: the price under the pointer at the nearest bar. */
  const snap = (x: number, y: number) => ({ t: logicalToTime(times(), Math.round(chart.timeScale().coordinateToLogical(x) ?? NaN), step()), p: series.coordinateToPrice(y) ?? NaN });
  let seq = 0;

  /** Follows the pointer while held; a release where it was pressed leaves no measure. Without a mouse only the ruler measures, since a drag pans. */
  function startMeasure(x: number, y: number, finger?: number): boolean {
    const ruler = drawings.tool === 'ruler';
    if (ruler) drawings.tool = null;
    if (narrow.current && !ruler) return false;
    const a = snap(x, y);
    if (!(a.p > 0) || !Number.isFinite(a.t)) return true;
    const id = ++seq;
    measure.m = { id, coin: market.coin, a, b: a, done: false };
    const to = (x2: number, y2: number, done: boolean) => {
      if (measure.m?.id !== id) return;
      if (done && Math.hypot(x2 - x, y2 - y) < 3) return clearMeasure();
      const b = snap(x2, y2);
      if (Number.isFinite(b.t) && Number.isFinite(b.p)) measure.m.b = b;
      measure.m.done = done;
    };
    track(x, y, (x2, y2) => to(x2, y2, false), (x2, y2) => to(x2, y2, true), finger === undefined ? undefined : { id: finger, drop: () => (clearMeasure(), (drawings.tool = 'ruler')) });
    return true;
  }

  function grabDrawing(v: View, x: number, y: number): boolean {
    const g = hitDrawing(v, x, y);
    drawings.sel = g?.id ?? null;
    if (!g) return false;
    const before = $state.snapshot(drawings.list);
    const [start, pts0] = [point(v, x, y), before.find((d) => d.id === g.id)!.pts];
    let moved = false;
    track(x, y, (x2, y2) => {
      // A click to select it is seldom perfectly still.
      moved ||= Math.hypot(x2 - x, y2 - y) >= 3;
      if (moved) dragPoint(g, point(view(), x2, y2), start, pts0, times(), step());
    }, () => moved && commit(undefined, before));
    return true;
  }

  /** Ask AI: a press picks the candle and price under it, a drag a zone; mouse and touch alike, since the tool must work on phones. */
  let asking: { x: number; y: number; a: Pt; b: Pt } | null = null;
  const pickOf = (a: Pt, b: Pt, zone: boolean): Selection => {
    const bar = times().at(-1) ?? newestBar();
    const [at, to] = [Math.min(bar, a.t), Math.min(bar, b.t)];
    return zone ? { coin: market.coin, interval: settings.chart.interval, type: 'zone', a: Math.min(a.p, b.p), b: Math.max(a.p, b.p), t0: Math.min(at, to), t1: Math.max(at, to) } : { coin: market.coin, interval: settings.chart.interval, type: 'level', a: a.p, t0: at, t1: at };
  };
  function askDown(e: PointerEvent) {
    if (e.button !== 0 || onControl(e)) return;
    const v = view();
    const { x, y } = local(e);
    if (x < 0 || x >= v.w || y < 0 || y >= v.h) return;
    claim(e);
    const a = snap(x, y);
    if (!(a.p > 0) || !Number.isFinite(a.t)) return;
    asking = { x, y, a, b: a };
    const over = new AbortController();
    const { signal } = over;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      const b = snap(local(ev).x, local(ev).y);
      if (asking && b.p > 0 && Number.isFinite(b.t)) (asking.b = b), request();
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      over.abort();
      if (!asking) return;
      const zone = Math.hypot(local(ev).x - asking.x, local(ev).y - asking.y) >= 6 && asking.b.p !== asking.a.p;
      const pick = pickOf(asking.a, asking.b, zone);
      asking = null;
      drawings.tool = null;
      Object.assign(annotationChat, { markId: null, pending: ev.type === 'pointercancel' ? null : pick });
      request();
    };
    addEventListener('pointermove', move, { signal });
    addEventListener('pointerup', up, { signal });
    addEventListener('pointercancel', up, { signal });
    addEventListener('pointerdown', () => (over.abort(), (asking = null), request()), { capture: true, signal });
  }
  /** lightweight-charts pans on touchstart, which follows pointerdown, so an armed tool, or the press that just used it up (the ruler), keeps the touch for itself, over a label too, whose ✕ would act on it as well. */
  let claimed = false;
  /** The press belongs to a tool: a mouse or pen still clicks what lies under it, which preventDefault does not stop. */
  let taken = false;
  const claim = (e: PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    [taken, claimed] = [true, e.pointerType === 'touch'];
  };
  /** The chart's own buttons and panels answer over a tool; a label's ✕ does not. */
  const onControl = (e: PointerEvent) => {
    const on = e.target as Element;
    return !!on.closest('.rows') || (!on.closest('.tag') && !!on.closest('button, input, textarea, .annotation-chat, .copilot'));
  };
  const claimTouch = (e: TouchEvent) => {
    const keep = claimed || (drawings.tool && (e.target as Element).closest('canvas'));
    claimed = false;
    if (keep) e.preventDefault(), e.stopPropagation();
  };
  /** A finger with a tool armed: a tap or a drag's release places a line; a trend or fib goes from the press to the release, or from one tap to the next; the eraser takes a wider hit. */
  function touchDown(e: PointerEvent) {
    taken = claimed = false;
    if (drawings.tool === 'ask') return askDown(e);
    if (e.pointerType === 'mouse' || !drawings.tool || !e.isPrimary || e.button !== 0 || onControl(e)) return;
    const v = view();
    const { x, y } = local(e);
    if (x < 0 || x >= v.w || y < 0 || y >= v.h) return;
    claim(e);
    if (drawings.tool === 'ruler') return void startMeasure(x, y, e.pointerId);
    if (drawings.tool === 'eraser') {
      const hit = hitDrawing(v, x, y) ?? hitDrawing(v, x, y, 12);
      return void (hit && ((drawings.sel = hit.id), deleteSelected()));
    }
    const second = !!drawings.pending;
    if (!second && (drawings.tool === 'trend' || drawings.tool === 'fib')) placePoint(point(v, x, y));
    track(
      x, y,
      (x2, y2) => drawings.pending && (drawings.hover = point(view(), x2, y2)),
      (x2, y2) => drawings.tool && (second || !drawings.pending || Math.hypot(x2 - x, y2 - y) >= 6) && placePoint(point(view(), x2, y2)),
      { id: e.pointerId, drop: () => (second ? (drawings.hover = null) : (drawings.pending = drawings.hover = null)) }
    );
  }
  function paintAsk(ctx: CanvasRenderingContext2D, v: View) {
    const sel = asking ? pickOf(asking.a, asking.b, asking.b.p !== asking.a.p) : annotationChat.pending?.coin === market.coin ? annotationChat.pending : null;
    if (!sel) return;
    const half = chart.timeScale().options().barSpacing / 2;
    const [x0, x1, ya] = [v.x(sel.t0), v.x(sel.t1), v.y(sel.a)];
    if (x0 === null || x1 === null || ya === null) return;
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = colors.accent;
    ctx.setLineDash([4, 3]);
    if (sel.type === 'zone') {
      const yb = v.y(sel.b!) ?? ya;
      ctx.globalAlpha = 0.18;
      ctx.fillRect(x0 - half, Math.min(ya, yb), x1 - x0 + 2 * half, Math.abs(yb - ya));
      ctx.globalAlpha = 1;
      ctx.strokeRect(x0 - half, Math.min(ya, yb), x1 - x0 + 2 * half, Math.abs(yb - ya));
    } else {
      ctx.beginPath();
      ctx.moveTo(0, ya);
      ctx.lineTo(v.w, ya);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x0, ya, 4, 0, 2 * Math.PI);
      ctx.fill();
    }
    ctx.restore();
  }

  function down(e: MouseEvent): boolean {
    if (drawings.tool === 'ask') return true;
    if (e.button !== 0) return false;
    if (measure.m?.done) clearMeasure();
    if (isTouch()) return false;
    const v = view();
    const { x, y } = local(e);
    if (x < 0 || x >= v.w || y < 0 || y >= v.h) return false;
    if (drawings.tool === 'eraser') {
      const hit = hitDrawing(v, x, y);
      if (hit) { drawings.sel = hit.id; deleteSelected(); }
      return true;
    }
    if (drawings.tool && drawings.tool !== 'ruler') return placePoint(point(v, x, y)), true;
    if (drawings.tool === 'ruler' || e.shiftKey) return startMeasure(x, y);
    // A label that drags wins over a drawing under it; its bare line does not.
    if ((e.target as Element).closest('.tag.drag')) return (drawings.sel = null), false;
    return grabDrawing(v, x, y);
  }

  const gone = new AbortController();
  const { signal } = gone;
  el.addEventListener('mousemove', (e) => {
    if (drawings.pending) drawings.hover = point(view(), local(e).x, local(e).y);
  }, { signal });
  el.addEventListener('pointerdown', touchDown, { capture: true, signal });
  el.addEventListener('touchstart', claimTouch, { capture: true, passive: false, signal });
  el.addEventListener('click', (e) => void (taken && e.detail && (e.preventDefault(), e.stopPropagation())), { capture: true, signal });
  window.addEventListener('keydown', onKey, { capture: true, signal });
  const offFx = $effect.root(() => {
    onTheme(() => {
      Object.assign(colors, palette());
      request();
    });
    $effect(() => {
      const coin = market.coin;
      untrack(() => loadDrawings(coin));
    });
    $effect(() => {
      void [market.coin, settings.chart.interval, narrow.current];
      untrack(clearMeasure);
    });
    $effect(() => {
      void [JSON.stringify(measure.m), JSON.stringify(drawings.list), drawings.sel, drawings.hover, drawings.pending, settings.chart.indicators.drawings.on, JSON.stringify(annotationChat.pending)];
      request();
    });
  });
  return {
    down,
    destroy: () => {
      offFx();
      gone.abort();
      series.detachPrimitive(primitive);
    }
  };
}
