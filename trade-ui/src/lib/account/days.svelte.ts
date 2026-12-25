import { SvelteMap } from 'svelte/reactivity';
import { info } from '$lib/transport/info';
import { lastHeard, serverNow } from '$lib/transport/clock';
import { net } from '$lib/transport/network';
import { arr, num } from '$lib/util/parse';
import { load, note } from '$lib/util/storage';
import { feeInCoin, fill, fills, netPnl, type Fill } from './fills.svelte';

export const DAY_MS = 86_400_000;
export const dayOf = (t: number) => Math.floor(t / DAY_MS);

/** In USD. What the day made is closed - fees + funding. */
export interface Day { closed: number; fees: number; funding: number }
const none = (): Day => ({ closed: 0, fees: 0, funding: 0 });
function trade(day: Day, f: Fill) {
  day.closed += f.closedPnl;
  // A spot buy's fee in coins is already in the closed PnL of the sale: Hyperliquid's entry price counts only the coins received.
  if (!(feeInCoin(f) && f.side === 'B')) day.fees += f.closedPnl - netPnl(f);
}

const KEY = 'trade-ui:days', KEPT_DAYS = 92, KEPT_ACCOUNTS = 5;
/** A day is final, and saved, once it ended this long before it was read, by Hyperliquid's own time. */
const SETTLED = 300_000;
// Of the 1,200 request weight a minute Hyperliquid allows this address, these reads take 400 at once, then 480 a minute.
const PER_WEIGHT = 125, BURST = 400 * PER_WEIGHT;
let paid = -Infinity;
const pay = (weight: number) => void (paid = Math.max(paid, performance.now() - BURST) + weight * PER_WEIGHT);
const FUNDINGS = 500, SLICES = 2000;

// Not in the class: made there, it would stop following the fills once the first Portfolio view closes.
const traded = $derived.by(() => {
  const days = new Map<number, Day>();
  for (const f of fills.list) {
    const at = dayOf(f.time), day = days.get(at) ?? none();
    trade(day, f);
    days.set(at, day);
  }
  return days;
});

/** One account's results by UTC day, as a day number: its fills, and what the fills list leaves out, read here: funding, and the fills of Hyperliquid's own TWAP orders. */
export class Days {
  failed = $state(false);
  /** How many views show it. */
  views = 0;
  /** Hyperliquid drops an account's older TWAP fills: none is missing since then. Undefined until read. */
  from = $state<number>();
  /** All its TWAP fills, when one answer held them, complete before the day `sliced`. */
  private slices: Fill[] = [];
  private sliced = 0;
  private probed = 0;
  /** The day that was still running when last read. */
  private running = 0;
  private rest = new SvelteMap<number, Day>();
  private final = new Set<number>();
  private run = 0;
  private month = 0;

  constructor(private user: string) {
    const saved = load<Record<string, Record<string, unknown>> | null>(KEY, null)?.[this.key()];
    for (const [day, sums] of Object.entries(saved ?? {})) {
      if (!Array.isArray(sums) || sums.length !== 3 || !sums.every(Number.isFinite)) continue;
      const [closed, fees, funding] = sums;
      this.rest.set(+day, { closed, fees, funding });
      this.final.add(+day);
    }
  }
  private key = () => `${net.current}:${this.user}`;

  /** Undefined until all of the day is read. */
  of(day: number): Day | undefined {
    const rest = this.rest.get(day), { closed, fees } = traded.get(day) ?? none();
    return rest && this.from !== undefined && fills.whole === this.user ? { closed: closed + rest.closed, fees: fees + rest.fees, funding: rest.funding } : undefined;
  }

  stop() {
    this.run++;
    this.month = 0;
    this.failed = false;
  }

  /** Reads what is not final of the days from `first` to before `end`, the latest week first. */
  async load(first: number, end: number) {
    if (this.running && this.running < dayOf(serverNow())) this.rest.delete(this.running), (this.running = 0);
    if (this.month === first) return;
    const run = ++this.run;
    this.month = first;
    try {
      if (this.from === undefined || this.probed < dayOf(serverNow())) await this.reach(run);
      for (let to = end; to > first; ) {
        const monday = to - 1 - ((to + 2) % 7), from = Math.max(first, monday);
        const days = Array.from({ length: to - from }, (_, i) => from + i).filter((d) => !this.final.has(d));
        if (days.length) await this.read(days, run);
        if (run !== this.run) return;
        to = from;
      }
      this.failed = false;
    } catch (e) {
      if (run !== this.run) return;
      console.warn('daily results failed', e);
      this.failed = true;
    }
    this.month = 0;
  }

  private async reach(run: number) {
    const heard = lastHeard(), today = dayOf(serverNow()), found: Fill[] = [];
    const whole = await this.page('userTwapSliceFillsByTime', SLICES, 0, serverNow() + DAY_MS, run, (r) => found.push(fill(r.fill, this.user)));
    if (run !== this.run) return;
    [this.slices, this.sliced] = whole ? [found, dayOf(heard - SETTLED)] : [[], 0];
    this.probed = today;
    this.from = whole ? 0 : found[0].time;
  }

  private async read(days: number[], run: number) {
    const heard = lastHeard(), now = dayOf(serverNow()), from = days[0] * DAY_MS, to = (days.at(-1)! + 1) * DAY_MS - 1;
    const got = new Map(days.map((d) => [d, none()]));
    const slice = (f: Fill) => {
      const day = got.get(dayOf(f.time));
      if (day) trade(day, f);
    };
    await Promise.all([
      this.pages('userFunding', FUNDINGS, from, to, run, (r) => `${r.time}:${r.delta.coin}`, (r) => {
        const day = got.get(dayOf(num(r.time, 'time')));
        if (day) day.funding += num(r.delta.usdc, 'usdc');
      }),
      days.at(-1)! < this.sliced ? this.slices.forEach(slice) : this.pages('userTwapSliceFillsByTime', SLICES, from, to, run, ({ fill: f }) => `${f.coin}:${f.tid}:${f.oid}`, (r) => slice(fill(r.fill, this.user)))
    ]);
    if (run !== this.run) return;
    for (const [d, day] of got) {
      this.rest.set(d, day);
      if ((d + 1) * DAY_MS + SETTLED <= heard) this.final.add(d);
    }
    if (got.has(now)) this.running = now;
    const kept = [...this.final].filter((d) => d > now - KEPT_DAYS);
    note(KEY, this.key(), Object.fromEntries(kept.map((d) => [d, Object.values(this.rest.get(d)!)])), KEPT_ACCOUNTS);
  }

  /** One answer of a read; whether it held every row. */
  private async page(type: string, size: number, startTime: number, endTime: number, run: number, each: (r: any) => void) {
    const wait = paid - performance.now();
    if (wait > 0) await new Promise((done) => setTimeout(done, wait));
    if (run !== this.run) return true;
    pay(20);
    const rows = arr<any>(await info({ type, user: this.user, startTime, endTime }, 10_000), type);
    pay(rows.length / 20);
    rows.forEach(each);
    return rows.length < size;
  }

  /** Every row of a read that answers `size` rows at a time, the oldest first. */
  private async pages(type: string, size: number, startTime: number, endTime: number, run: number, id: (r: any) => string, each: (r: any) => void) {
    const seen = new Set<string>();
    for (;;) {
      let last = startTime;
      const whole = await this.page(type, size, startTime, endTime, run, (r) => {
        last = Math.max(last, Number(r.fill?.time ?? r.time));
        if (seen.has(id(r))) return;
        seen.add(id(r));
        each(r);
      });
      if (whole) return;
      if (last === startTime) throw new Error(`${type}: more rows at one time than an answer holds`);
      // The last time again, as a page can end inside a run of rows at one time.
      startTime = last;
    }
  }
}

// Kept while the page is open, as phones make the Portfolio tab anew each time.
const kept = new Map<string, Days>();
export function daysOf(user: string): Days {
  const days = kept.get(user) ?? new Days(user);
  kept.set(user, days);
  return days;
}
