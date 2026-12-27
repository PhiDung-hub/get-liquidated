import { info } from '$lib/transport/info';
import { net } from '$lib/transport/network';
import { socket } from '$lib/transport/ws.svelte';
import { arr, num } from '$lib/util/parse';
import { idbDelete, idbGetWithin, idbPut, rememberKey } from '$lib/util/storage';
import type { Interval } from '../../../../agent/src/wire.ts';
import { MS, barOffset, barStart, calendarBars, candleRequest, dailySource, type Bar } from '../../../../agent/src/calendar.ts';
export { MS, barStart, barOffset, dailySource, type Bar } from '../../../../agent/src/calendar.ts';
export type { Interval };
/** The chart bar's buttons and the Alt+1–8 hotkeys; ALL_INTERVALS adds the rest of Hyperliquid's steps. */
export const INTERVALS: Interval[] = ['1m', '5m', '15m', '1h', '4h', '12h', '1d', '1w'];
export const ALL_INTERVALS: Interval[] = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '8h', '12h', '1d', '3d', '1w', '1M'];
export const ivLabel = (i: string) => i.replace(/[dw]$/, (u) => u.toUpperCase());
const UNITS: Record<string, string> = { m: 'minute', h: 'hour', d: 'day', w: 'week', M: 'month' };
export const ivName = (i: Interval) => `${parseInt(i)} ${UNITS[i.at(-1)!]}${parseInt(i) > 1 ? 's' : ''}`;
export const ivGroup = (i: Interval) => (i.endsWith('m') ? 'Minutes' : i.endsWith('h') ? 'Hours' : 'Days');
const bar = (c: any): Bar => ({
  time: num(c.t, 't'), open: num(c.o, 'o'), high: num(c.h, 'h'), low: num(c.l, 'l'), close: num(c.c, 'c'), volume: num(c.v, 'v')
});

/** A live bar after the last one held, with a flat bar for each step between: a snapshot has those, but the feed sends nothing for a step without trades. */
export function withGap(last: Bar | undefined, b: Bar, interval: Interval): Bar[] {
  const out: Bar[] = [];
  if (last && !dailySource(interval)) {
    const { close } = last;
    for (let time = last.time + MS[interval]; time < b.time; time += MS[interval]) out.push({ time, open: close, high: close, low: close, close, volume: 0 });
  }
  return [...out, b];
}

/** 1,000 bars back, as EMA 200 needs about 800 to settle, and at least back to 00:00 UTC so today's VWAP starts at the reset (1m reaches 1,440 bars, under HL's 5,000 cap). */
export const snapshotFrom = (interval: Interval, now: number) => dailySource(interval)
  ? Math.max(barOffset(barStart(now, MS[interval]), MS[interval], -1000), barStart(now - 4999 * MS['1d'], MS[interval]))
  : Math.min(now - 1000 * MS[interval], now - (now % 864e5));

async function sourceSnapshot(coin: string, interval: Interval, startTime: number, endTime = Date.now(), read = info): Promise<Bar[]> {
  const req = candleRequest(coin, interval, startTime, endTime);
  if (req.startTime > req.endTime) return [];
  const rows = await read({ type: 'candleSnapshot', req }, 10_000);
  const bars = arr(rows, 'candles').map(bar);
  // HL's full 3d history repeats a bar, and two bars at one time break the chart.
  return bars.filter((b, i) => b.time !== bars[i + 1]?.time);
}

export async function candleSnapshot(coin: string, interval: Interval, startTime: number, endTime = Date.now(), read = info) {
  const rows = await sourceSnapshot(coin, interval, startTime, endTime, read);
  return dailySource(interval) ? calendarBars(rows, MS[interval]) : rows;
}

const cacheKey = (coin: string, interval: Interval) => `candles:${net.current}:${coin}:${interval}${dailySource(interval) ? ':calendar' : ''}`;
type Coverage = { from: number; first: number; sure: number };
type Cached = Coverage & { at: number; bars: Bar[] };
const saving = new Map<string, () => Cached | null>();
const savedAt = new Map<string, number>();
const cachedBar = (b: any) => bar({ t: b.time, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });

function covering(bars: Bar[], interval: Interval, from: number, coverage: Coverage) {
  if (!bars.length || !bars.every((b, i) => !i || b.time > bars[i - 1].time)) return [];
  if (dailySource(interval)) {
    // A daily snapshot can start years after the requested date when the coin listed later.
    if (coverage.from > from || coverage.first !== bars[0].time) return [];
  } else if (bars[0].time > from + MS[interval]) return [];
  return bars.filter((b) => b.time >= from);
}

async function cachedBars(key: string, interval: Interval, from: number): Promise<Cached | null> {
  try {
    const c = (saving.get(key)?.() ?? await idbGetWithin(key, 1000)) as Cached | null;
    if (!c) return null;
    const rows = arr(c.bars, 'cached candles').map(cachedBar);
    const calendar = dailySource(interval);
    if (calendar && (c.from == null || c.first == null)) return null;
    const coverage = {
      from: calendar ? num(c.from, 'snapshot start') : from,
      first: calendar ? num(c.first, 'first daily candle') : rows[0]?.time,
      sure: num(c.sure, 'confirmed bar')
    };
    const bars = covering(rows, interval, from, coverage);
    if (!bars.length || coverage.sure > bars.at(-1)!.time) return null;
    return { at: num(c.at, 'cached at'), bars, from, first: bars[0].time, sure: Math.max(coverage.sure, from) };
  } catch (e) {
    console.warn('candle cache unreadable, asking for every bar', e);
    return null;
  }
}

/** Saves 3 s later the first time, and at most every 15 s after: each save writes every bar. */
function saveLater(key: string, read: () => Cached | null) {
  const queued = saving.has(key);
  saving.set(key, read);
  if (queued) return;
  setTimeout(() => {
    savedAt.set(key, performance.now());
    const entry = saving.get(key)!();
    saving.delete(key);
    if (!entry) return;
    idbPut(key, entry).catch((e) => console.warn('candle cache: could not save', e));
    rememberKey('trade-ui:candle-keys', key, KEPT, (k) => idbDelete(k).catch((e) => console.warn('candle cache: could not drop', k, e)));
  }, Math.max(3000, (savedAt.get(key) ?? -Infinity) + 15_000 - performance.now()));
}

/** The newest KEPT coin and interval pairs stay cached, so the store does not grow with every market ever opened. */
const KEPT = 20;

const subscribe = (coin: string, interval: Interval, f: (b: Bar) => void) =>
  socket.subscribe({ type: 'candle', coin, interval: dailySource(interval) ? '1d' : interval }, (c) => {
    let b: Bar;
    try {
      b = bar(c);
    } catch (e) {
      return console.warn('candle frame dropped', e);
    }
    f(b);
  });

export function candleFeed(coin: string, interval: Interval) {
  const calendar = dailySource(interval);
  const step = MS[interval];
  const key = cacheKey(coin, interval);
  let coverage: Coverage | undefined;
  let closed: Bar[] = [];
  let open = -Infinity;
  let days = new Map<number, Bar>();
  const pending = new Map<number, Bar>();
  let ready = false;
  let loading: Promise<Bar[]> | undefined;
  const currentDays = () => [...days.values()].sort((a, b) => a.time - b.time);

  function keep(bars: Bar[]) {
    if (!coverage) return;
    const confirmed = coverage;
    const at = Date.now();
    saveLater(key, () => {
      const from = snapshotFrom(interval, at);
      const list = covering(calendar ? [...closed, ...currentDays()] : bars, interval, from, confirmed);
      return list.length ? { at, bars: list, from, first: list[0].time, sure: confirmed.sure } : null;
    });
  }

  async function history(from: number, cached: boolean, refresh: boolean) {
    if (!cached) return { rows: await sourceSnapshot(coin, interval, from), save: false };
    if (calendar && refresh) from = Math.max(from, snapshotFrom(interval, Date.now()));
    const c = await cachedBars(key, interval, from);
    const now = Date.now();
    const source = calendar ? '1d' : interval;
    if (c && !(calendar && refresh) && now >= c.at && now - c.at < 30_000 && now < c.sure + MS[source]) {
      coverage = { from, first: c.first, sure: c.sure };
      return { rows: c.bars, save: false };
    }
    const start = c?.sure ?? candleRequest(coin, interval, from, now).startTime;
    const rows = await sourceSnapshot(coin, source, start, now);
    const cachedRows = c?.bars ?? [];
    const first = rows[0]?.time ?? Infinity;
    const last = rows.at(-1)?.time ?? Infinity;
    const bars = [...cachedRows.filter((b) => b.time < first), ...rows];
    if (calendar && (cachedRows.at(-1)?.time ?? -Infinity) > last) bars.push(...cachedRows.filter((b) => b.time > last));
    if (bars.length) coverage = { from, first: bars[0].time, sure: rows.at(-1)?.time ?? start };
    return { rows: bars, save: true };
  }

  async function fetchBars(from: number, cached: boolean, refresh: boolean) {
    const { rows, save } = await history(from, cached, refresh);
    if (!calendar) {
      if (save) keep(rows);
      return rows;
    }
    const merged = new Map(rows.map((day) => [day.time, day]));
    const start = barStart(from, step);
    for (const [t, day] of pending) {
      if (t >= start && day.volume >= (merged.get(t)?.volume ?? 0)) merged.set(t, day);
    }
    const sorted = [...merged.values()].sort((a, b) => a.time - b.time);
    const bars = calendarBars(sorted, step);
    open = bars.at(-1)?.time ?? -Infinity;
    closed = cached ? sorted.filter((day) => day.time < open) : [];
    days = new Map(sorted.filter((day) => day.time >= open).map((day) => [day.time, day]));
    if (save || (cached && pending.size)) keep(bars);
    pending.clear();
    ready = true;
    return bars;
  }

  function load(from: number, cached = false, refresh = false) {
    if (loading) return loading;
    if (ready) pending.clear();
    loading = fetchBars(from, cached, refresh).finally(() => { loading = undefined; });
    return loading;
  }

  function watch(show: (b: Bar) => void) {
    return subscribe(coin, interval, (day) => {
      if (!calendar) return show(day);
      if (!ready || loading) pending.set(day.time, day);
      if (!ready) return;
      const start = barStart(day.time, step);
      if (start < open) return;
      if (start > open) {
        if (coverage) closed.push(...currentDays());
        days.clear();
      }
      open = start;
      days.set(day.time, day);
      show(calendarBars(currentDays(), step)[0]);
    });
  }
  return { load, watch, keep, get exhausted() { return calendar && coverage !== undefined && coverage.first > coverage.from + MS['1d']; } };
}
