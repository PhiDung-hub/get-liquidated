import type { IChartApi } from 'lightweight-charts';
import { ui } from '../state.svelte';
import { phone } from '../touch';
import { leftWidth } from './compare.svelte';

/** Shows `el` alone on the screen: in the browser's own fullscreen, or over the page where there is none (iPhones). Call during component init. */
export function fullScreen(el: () => HTMLElement, name: string) {
  let native = $state(false);
  let over = $state(false);
  const on = $derived(native || over);
  $effect(() => {
    if (!on) return;
    ui.chartFull = true;
    return () => (ui.chartFull = false);
  });
  $effect(() => {
    const changed = () => (native = document.fullscreenElement === el());
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  });
  return {
    get on() { return on; },
    get native() { return native; },
    get label() { return on ? `Exit fullscreen ${name}` : `Fullscreen ${name}`; },
    leave: () => (over = false),
    async toggle() {
      if (document.fullscreenElement === el()) return void await document.exitFullscreen();
      if (over) { over = false; return; }
      try {
        if (!el().requestFullscreen) { over = true; return; }
        await el().requestFullscreen();
      } catch { over = true; }
    }
  };
}

/** On a phone a clearly vertical swipe on the plot scrolls the page; any other drag, or one where `own` holds, pans the chart. lightweight-charts picks at 5 px too, and reads the option for its price axis as well, so a drag there is left alone. */
export function pageSwipes(c: IChartApi, el: HTMLElement, own: () => boolean) {
  let swipe: { x: number; y: number } | null = null, passing = false;
  const passSwipes = (on: boolean) => (passing = on, c.applyOptions({ handleScroll: { vertTouchDrag: !on } }));
  el.addEventListener('touchstart', (e) => {
    if (passing) passSwipes(false);
    const t = e.touches[0], on = e.target as Element, r = el.getBoundingClientRect();
    const pane = c.panes().find((p) => p.getHTMLElement()?.contains(on))?.paneIndex() ?? 0;
    const axis = t.clientX < r.left + leftWidth(c) || t.clientX >= r.right - c.priceScale('right').width();
    swipe = !phone.current || own() || !c.priceScale('right', pane).options().autoScale || axis || e.touches.length !== 1 || on.closest('.tag, button, .legends') ? null : { x: t.clientX, y: t.clientY };
  }, { capture: true, passive: true });
  el.addEventListener('touchmove', (e) => {
    if (!swipe) return;
    const x = Math.abs(e.touches[0].clientX - swipe.x), y = Math.abs(e.touches[0].clientY - swipe.y);
    if (e.touches.length === 1 && x + y < 5) return;
    swipe = null;
    if (e.touches.length === 1 && y > 1.2 * x) passSwipes(true);
  }, { capture: true, passive: true });
}

/**
 * A pinch zooms by the ratio of the fingers' distance, for a chart whose `handleScale.pinch` is off: lightweight-charts' own zooms out by 1.6 at most, however far they close.
 * `shift` keeps the view when older bars go in ahead of it mid-pinch.
 */
export function pinchZoom(c: IChartApi, el: HTMLElement, moved: () => void = () => {}) {
  let pinch: { apart: number; span: number; at: number } | null = null;
  const apart = ([a, b]: TouchList) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  const middle = ([a, b]: TouchList) => (a.clientX + b.clientX) / 2 - el.getBoundingClientRect().left - leftWidth(c);
  el.addEventListener('touchstart', (e) => {
    const ts = c.timeScale(), view = ts.getVisibleLogicalRange(), x = e.touches.length === 2 ? middle(e.touches) : -1;
    const plot = x >= 0 && x < ts.width() && [...e.touches].every((t) => (t.target as Element).closest?.('canvas') && el.contains(t.target as Node));
    pinch = view && plot ? { apart: apart(e.touches), span: view.to - view.from + 1, at: view.to + 0.5 - (ts.width() - 1 - x) * (view.to - view.from + 1) / ts.width() } : null;
  }, { capture: true, passive: true });
  el.addEventListener('touchmove', (e) => {
    if (!pinch || e.touches.length !== 2) return;
    const ts = c.timeScale(), width = ts.width();
    const span = Math.min(width / ts.options().minBarSpacing, Math.max(2, (pinch.span * pinch.apart) / Math.max(1, apart(e.touches))));
    const to = pinch.at - 0.5 + ((width - 1 - middle(e.touches)) * span) / width;
    moved();
    ts.setVisibleLogicalRange({ from: to - span + 1, to });
  }, { capture: true, passive: true });
  for (const type of ['touchend', 'touchcancel'] as const) el.addEventListener(type, () => (pinch = null), { capture: true, passive: true });
  return { shift: (bars: number) => void (pinch && (pinch.at += bars)) };
}
