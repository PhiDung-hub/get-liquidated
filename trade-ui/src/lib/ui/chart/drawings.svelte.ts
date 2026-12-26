import { load, save } from '$lib/util/storage';
import { meta, nameOf } from '$lib/market/meta.svelte';
import { persist, settings } from '$lib/settings/settings.svelte';
import { fmtPx } from '$lib/util/format';
import { toast } from '../toast.svelte';
import { fibLevels, logicalToTime, segDist, timeToLogical } from './geometry';
import type { Colors, View } from './tools.svelte';

export type Tool = 'h' | 'v' | 'trend' | 'fib';
export interface Pt { t: number; p: number }
export interface Drawing { id: string; kind: Tool; pts: Pt[] }
/** A grab on a drawing: a point index to drag, or 'line' to move it whole. */
export type Grab = { id: string; handle: number | 'line' };

const POINTS: Record<Tool, number> = { h: 1, v: 1, trend: 2, fib: 2 };
const key = (coin: string) => `trade-ui:drawings:${coin}`;
const valid = (d: any): d is Drawing =>
  typeof d?.id === 'string' && d.kind in POINTS && Array.isArray(d.pts) && d.pts.length === POINTS[d.kind as Tool] && d.pts.every((p: any) => Number.isFinite(p?.t) && Number.isFinite(p?.p));

/** The chart coin's drawings in price/time, the armed tool and its first click, and the selection. */
export const drawings = $state({ coin: '', list: [] as Drawing[], tool: null as Tool | 'ruler' | 'eraser' | 'ask' | null, pending: null as Pt | null, hover: null as Pt | null, sel: null as string | null });
let undo: Drawing[][] = [];
let redo: Drawing[][] = [];
const copy = () => $state.snapshot(drawings.list) as Drawing[];

function read(coin: string) {
  const raw = load<unknown>(key(coin), []);
  return Array.isArray(raw) ? raw.filter(valid) : [];
}

export function loadDrawings(coin: string) {
  Object.assign(drawings, { coin, list: read(coin), tool: null, pending: null, sel: null });
  undo = [];
  redo = [];
}

function show(list: Drawing[]) {
  drawings.list = list;
  if (!list.some((d) => d.id === drawings.sel)) drawings.sel = null;
}

function set(list: Drawing[]) {
  show(list);
  save(key(drawings.coin), list);
}

// Each change saves the whole list, so another tab's drawings are taken as they come or this tab's next change would erase them.
globalThis.addEventListener?.('storage', (e) => {
  if (!drawings.coin || e.key !== key(drawings.coin)) return;
  show(read(drawings.coin));
  undo = [];
  redo = [];
});

/** Records `before` for undo and saves the current list (after an in-place drag) or `next`. */
export function commit(next: Drawing[] = copy(), before = copy()) {
  undo.push(before);
  redo = [];
  set(next);
}

const step = (from: Drawing[][], to: Drawing[][]) => {
  const list = from.pop();
  if (!list) return false;
  to.push(copy());
  set(list);
  return true;
};
export const undoDrawing = () => step(undo, redo);
export const redoDrawing = () => step(redo, undo);
export const deleteSelected = () => !!drawings.sel && (commit(copy().filter((d) => d.id !== drawings.sel)), true);
/** Undo puts back only what is missing, so a line drawn since stays, and restores its own market after a switch to another. */
export function clearDrawings() {
  const { coin } = drawings, before = copy();
  if (!before.length) return;
  commit([]);
  toast.act('info', `${nameOf(coin)} drawings deleted`, 'Undo', () => {
    const now = drawings.coin === coin ? copy() : read(coin);
    const list = [...before.filter((d) => !now.some((n) => n.id === d.id)), ...now];
    if (drawings.coin === coin) commit(list);
    else save(key(coin), list);
  });
}

export function armTool(tool: Tool | 'ruler' | 'eraser' | 'ask') {
  Object.assign(drawings, { tool, pending: null, sel: null });
  const layer = settings.chart.indicators.drawings;
  if (tool === 'ruler' || tool === 'ask' || layer.on) return;
  layer.on = true;
  persist();
}

/** A click with a tool armed: one click places a line, two place a trend or fib. */
export function placePoint(pt: Pt) {
  const tool = drawings.tool as Tool;
  if (!Number.isFinite(pt.t) || !Number.isFinite(pt.p)) return;
  if (POINTS[tool] === 2 && !drawings.pending) return void Object.assign(drawings, { pending: pt, hover: null });
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const pts = drawings.pending ? [drawings.pending, pt] : [pt];
  Object.assign(drawings, { tool: null, pending: null, sel: id });
  commit([...copy(), { id, kind: tool, pts }]);
}

const px = (v: View, p: Pt) => ({ x: v.x(p.t) ?? NaN, y: v.y(p.p) ?? NaN });

/** pad widens every tolerance, for a finger. */
export function hitDrawing(v: View, x: number, y: number, pad = 0): Grab | null {
  if (!settings.chart.indicators.drawings.on) return null;
  for (const d of [...drawings.list].reverse()) {
    const [a, b] = d.pts.map((p) => px(v, p));
    if (d.kind === 'h' && Math.abs(a.y - y) <= 6 + pad) return { id: d.id, handle: 0 };
    if (d.kind === 'v' && Math.abs(a.x - x) <= 6 + pad) return { id: d.id, handle: 0 };
    if (d.kind === 'h' || d.kind === 'v') continue;
    const end = [a, b].findIndex((q) => Math.hypot(q.x - x, q.y - y) <= 7 + pad);
    if (end >= 0) return { id: d.id, handle: end };
    const inside = x >= Math.min(a.x, b.x) - pad && x <= Math.max(a.x, b.x) + pad;
    const onFib = d.kind === 'fib' && inside && fibLevels(d.pts[0].p, d.pts[1].p).some((l) => Math.abs((v.y(l.price) ?? NaN) - y) <= 5 + pad);
    if (onFib || segDist(x, y, a, b) <= 5 + pad) return { id: d.id, handle: 'line' };
  }
  return null;
}

/** Moves a grabbed point or the whole drawing by the pointer's travel from `start` over its points at the press; the caller commits once the drag ends. */
export function dragPoint(g: Grab, pt: Pt, start: Pt, pts0: Pt[], times: number[], step: number) {
  const d = drawings.list.find((x) => x.id === g.id);
  if (!d) return;
  const shift = timeToLogical(times, pt.t, step) - timeToLogical(times, start.t, step);
  // On a log axis a parallel move is a ratio.
  const log = settings.chart.scaleMode === 'log' && start.p > 0;
  const moved = (q: Pt): Pt => ({
    t: d.kind === 'h' ? q.t : logicalToTime(times, timeToLogical(times, q.t, step) + shift, step),
    p: d.kind === 'v' ? q.p : log ? q.p * pt.p / start.p : q.p + pt.p - start.p
  });
  const pts = pts0.map((q, i) => (g.handle === 'line' || g.handle === i ? moved(q) : q));
  if (pts.every((q) => Number.isFinite(q.t) && Number.isFinite(q.p) && (!log || q.p > 0))) d.pts = pts;
}

export function paintDrawings(ctx: CanvasRenderingContext2D, v: View, c: Colors) {
  if (!settings.chart.indicators.drawings.on) return;
  const asset = meta.byName.get(drawings.coin);
  const label = (p: number) => fmtPx(p, asset?.szDecimals, asset?.spot);
  const preview = drawings.pending && drawings.hover ? [{ id: '', kind: drawings.tool as Tool, pts: [drawings.pending, drawings.hover] }] : [];
  ctx.font = c.font;
  ctx.textBaseline = 'bottom';
  for (const d of [...drawings.list, ...preview]) {
    const sel = d.id === drawings.sel;
    const [a, b] = d.pts.map((p) => px(v, p));
    ctx.strokeStyle = ctx.fillStyle = c.accent;
    ctx.lineWidth = sel ? 2 : 1;
    ctx.setLineDash([]);
    ctx.beginPath();
    if (d.kind === 'h') ctx.moveTo(0, a.y), ctx.lineTo(v.w, a.y);
    else if (d.kind === 'v') ctx.moveTo(a.x, 0), ctx.lineTo(a.x, v.h);
    else ctx.moveTo(a.x, a.y), ctx.lineTo(b.x, b.y);
    if (d.kind === 'fib') ctx.setLineDash([4, 4]);
    ctx.stroke();
    if (d.kind === 'fib') fib(ctx, v, d, a.x, b.x, label);
    if (sel && d.pts.length === 2) for (const q of [a, b]) ctx.fillRect(q.x - 4, q.y - 4, 8, 8);
  }
}

function fib(ctx: CanvasRenderingContext2D, v: View, d: Drawing, xa: number, xb: number, label: (p: number) => string) {
  const [x0, x1] = [Math.min(xa, xb), Math.max(xa, xb)];
  ctx.setLineDash([]);
  for (const l of fibLevels(d.pts[0].p, d.pts[1].p)) {
    const y = v.y(l.price);
    if (y === null) continue;
    ctx.beginPath();
    ctx.moveTo(x0, y);
    ctx.lineTo(x1, y);
    ctx.stroke();
    ctx.fillText(`${l.r} (${label(l.price)})`, x0 + 4, y - 2);
  }
}

/** Horizontal lines keep a label on the price axis. */
export const drawingLabels = (): number[] => (settings.chart.indicators.drawings.on ? drawings.list.filter((d) => d.kind === 'h').map((d) => d.pts[0].p) : []);
