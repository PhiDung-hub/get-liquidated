import { defaultHorzScaleBehavior, TickMarkType, type IHorzScaleBehavior, type Time, type UTCTimestamp } from 'lightweight-charts';
import { ALL_INTERVALS, MS, dailySource, type Interval } from '$lib/market/candles';

/** HL keeps about the newest 5,000 bars per interval; the rest of that is the bars padded in before a date. */
const KEPT_BARS = 4900;
const MOST_BARS = 2200;
const FEWEST_BARS = 30;
/** Bars per plot pixel at the chart's minBarSpacing, less the room for a range's right margin: any more and the chart drops the left of the range. */
const BARS_PER_PX = 4.8;

/** Days shown by each chart range; 0 is the year so far, Infinity the market's whole life. */
export const RANGES: [string, number][] = [['1D', 1], ['5D', 5], ['1M', 30], ['3M', 91], ['6M', 182], ['YTD', 0], ['1Y', 365], ['5Y', 1826], ['All', Infinity]];

const kept = (interval: Interval, back: number) => back < KEPT_BARS * MS[dailySource(interval) ? '1d' : interval];

/** The finest interval HL still keeps that far back that the plot can show: matches HL's ranges up to 6M, and is finer than its weekly bars on 1Y and 5Y. */
export function rangeInterval(span: number, back: number, width: number, keep?: Interval): Interval {
  const most = Math.min(MOST_BARS, width * BARS_PER_PX);
  const fits = (i: Interval) => span / MS[i] <= most && kept(i, back);
  if (keep && fits(keep) && span / MS[keep] >= FEWEST_BARS) return keep;
  return ALL_INTERVALS.find(fits) ?? '1M';
}

export const reachInterval = (current: Interval, back: number): Interval =>
  ALL_INTERVALS.find((i) => MS[i] >= MS[current] && kept(i, back)) ?? '1M';

export const today = (zone: string, at: number) => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(at);

/** How far the zone's clock is ahead of UTC at a time, in ms. */
function zoneOffset(zone: string) {
  const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  return (at: number) => {
    const parts = format.formatToParts(at);
    const n = (type: string) => Number(parts.find((p) => p.type === type)!.value);
    const shown = new Date(0);
    shown.setUTCFullYear(n('year'), n('month') - 1, n('day'));
    return shown.setUTCHours(n('hour'), n('minute')) - Math.floor(at / 6e4) * 6e4;
  };
}

/** Epoch ms of a date and time as read on a clock in the zone. The offset is read twice, as a clock near a DST change has a different one at UTC than at the answer. */
export function zoned(date: string, time: string, zone: string): number {
  const utc = Date.parse(`${date}T${time || '00:00'}Z`);
  if (Number.isNaN(utc)) return NaN;
  const offset = zoneOffset(zone);
  return utc - offset(utc - offset(utc));
}

/** The chart's time axis, its days, months and years starting at 00:00 in `zone`; lightweight-charts starts them at 00:00 UTC. */
export class ZonedScale extends defaultHorzScaleBehavior() {
  zone = 'UTC';
  private offset = zoneOffset('UTC');
  private offsets = new Map<number, number>();

  setZone(zone: string) {
    this.zone = zone;
    this.offset = zoneOffset(zone);
    this.offsets.clear();
  }

  /** Read once per quarter hour, the finest step an offset changes on. */
  private local(at: number) {
    const quarter = Math.floor(at / 9e5) * 9e5;
    if (!this.offsets.has(quarter)) this.offsets.set(quarter, this.offset(quarter));
    return at + this.offsets.get(quarter)!;
  }

  fillWeightsForPoints(points: Parameters<IHorzScaleBehavior<Time>['fillWeightsForPoints']>[0], start: number) {
    if (this.zone === 'UTC') return super.fillWeightsForPoints(points, start);
    const from = Math.max(0, start - 1);
    const local = points.slice(from).map((p) => ({ ...p, time: this.convertHorzItemToInternal((this.local(Number(this.key(p.time)) * 1000) / 1000) as UTCTimestamp) }));
    super.fillWeightsForPoints(local, start - from);
    local.forEach((p, i) => (points[from + i].timeWeight = p.timeWeight));
  }
}

export const utcDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: '2-digit', month: 'short', year: 'numeric' });
export const timeMs = (value: Time) => typeof value === 'number' ? value * 1000 : typeof value === 'string' ? Date.parse(value + 'T00:00:00Z') : Date.UTC(value.year, value.month - 1, value.day);
/** `barZone`: the zone the bars' days start in, UTC for daily bars. */
export const formatsIn = (timezone: string, barZone: string) => ({
  clock: new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
  seconds: new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }),
  full: new Intl.DateTimeFormat('en-GB', { timeZone: timezone, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' }),
  parts: new Intl.DateTimeFormat('en-GB', { timeZone: timezone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
  day: new Intl.DateTimeFormat('en-GB', { timeZone: barZone, day: 'numeric' }),
  month: new Intl.DateTimeFormat('en-GB', { timeZone: barZone, month: 'short' }),
  year: new Intl.DateTimeFormat('en-GB', { timeZone: barZone, year: 'numeric' }),
  offset: new Intl.DateTimeFormat('en-GB', { timeZone: timezone, timeZoneName: 'shortOffset' })
});
export const timeOptions = (formats: ReturnType<typeof formatsIn>, daily: boolean) => ({
  localization: { timeFormatter: (value: Time) => (daily ? utcDate : formats.full).format(timeMs(value)) },
  timeScale: { timeVisible: !daily, tickMarkFormatter: (value: Time, type: TickMarkType) => {
    const at = timeMs(value);
    if (type === TickMarkType.Year) return formats.year.format(at);
    if (type === TickMarkType.Month) return formats.month.format(at);
    if (type === TickMarkType.DayOfMonth || daily) return formats.day.format(at);
    return (type === TickMarkType.TimeWithSeconds ? formats.seconds : formats.clock).format(at);
  } }
});
