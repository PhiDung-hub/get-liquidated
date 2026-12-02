import type { Interval } from './wire.ts';

export interface Bar { time: number; open: number; high: number; low: number; close: number; volume: number }
export const MS: Record<Interval, number> = { '1m': 6e4, '3m': 18e4, '5m': 3e5, '15m': 9e5, '30m': 18e5, '1h': 36e5, '2h': 72e5, '4h': 144e5, '8h': 288e5, '12h': 432e5, '1d': 864e5, '3d': 2592e5, '1w': 6048e5, '1M': 2592e6 };

const DAY = MS['1d'];

export type Anchor = 'Session' | 'Week' | 'Month' | 'Quarter' | 'Year';
/** Start of the anchor period holding t, in UTC; weeks start on Monday. */
export function anchorStart(t: number, anchor: Anchor): number {
  const day = Math.floor(t / DAY) * DAY;
  if (anchor === 'Session') return day;
  if (anchor === 'Week') return day - ((Math.floor(t / DAY) + 3) % 7) * DAY;
  const d = new Date(t);
  const m = d.getUTCMonth();
  return Date.UTC(d.getUTCFullYear(), anchor === 'Month' ? m : anchor === 'Quarter' ? m - (m % 3) : 0, 1);
}

export const dailySource = (interval: string): interval is '1w' | '1M' => interval === '1w' || interval === '1M';

export function barStart(t: number, step: number) {
  if (step === MS['1w']) return anchorStart(t, 'Week');
  if (step === MS['1M']) return anchorStart(t, 'Month');
  return Math.floor(t / step) * step;
}

export function barOffset(open: number, step: number, count = 1) {
  if (step !== MS['1M']) return open + count * step;
  const d = new Date(open);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + count, 1);
}

export function candleRequest(coin: string, interval: string, startTime: number, endTime: number, now = Date.now()) {
  if (!dailySource(interval)) return { coin, interval, startTime, endTime };
  const step = MS[interval];
  const oldest = anchorStart(now, 'Session') - 4999 * DAY;
  return {
    coin, interval: '1d', startTime: Math.max(0, oldest, barStart(startTime, step)),
    endTime: Math.min(now, barOffset(barStart(endTime, step), step) - 1)
  };
}

export function calendarBars(days: Bar[], step: number): Bar[] {
  const bars: Bar[] = [];
  for (const day of days) {
    const time = barStart(day.time, step);
    const last = bars.at(-1);
    if (last?.time !== time) {
      bars.push({ ...day, time });
      continue;
    }
    last.high = Math.max(last.high, day.high);
    last.low = Math.min(last.low, day.low);
    last.close = day.close;
    last.volume += day.volume;
  }
  return bars;
}

export interface FlowBar { t: number; buy: number | null; sell: number | null; oi: number | null; gap: boolean }

export function calendarFlow(days: FlowBar[], step: number): FlowBar[] {
  const bars: FlowBar[] = [];
  for (const day of days) {
    const t = barStart(day.t, step);
    const last = bars.at(-1);
    if (last?.t !== t) {
      bars.push({ ...day, t });
      continue;
    }
    if (day.buy !== null) last.buy = (last.buy ?? 0) + day.buy;
    if (day.sell !== null) last.sell = (last.sell ?? 0) + day.sell;
    last.oi = day.oi ?? last.oi;
    last.gap ||= day.gap;
  }
  return bars;
}
