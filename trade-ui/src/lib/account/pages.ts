import { info } from '$lib/transport/info';
import { arr } from '$lib/util/parse';

/** Rows in one userFunding answer. */
export const FUNDINGS = 500;
// Of the 1,200 request weight a minute Hyperliquid allows this address, these reads take 400 at once, then 480 a minute.
const PER_WEIGHT = 125, BURST = 400 * PER_WEIGHT;
let paid = -Infinity;
const pay = (weight: number) => void (paid = Math.max(paid, performance.now() - BURST) + weight * PER_WEIGHT);

/** One answer of a read; whether it held every row. */
export async function page(user: string, type: string, size: number, startTime: number, endTime: number, stale: () => boolean, each: (r: any) => void) {
  const wait = paid - performance.now();
  if (wait > 0) await new Promise((done) => setTimeout(done, wait));
  if (stale()) return true;
  pay(20);
  const rows = arr<any>(await info({ type, user, startTime, endTime }, 10_000), type);
  pay(rows.length / 20);
  rows.forEach(each);
  return rows.length < size;
}

/** Every row of a read that answers `size` rows at a time, the oldest first. */
export async function pages(user: string, type: string, size: number, startTime: number, endTime: number, stale: () => boolean, id: (r: any) => string, each: (r: any) => void) {
  const seen = new Set<string>();
  for (;;) {
    let last = startTime;
    const whole = await page(user, type, size, startTime, endTime, stale, (r) => {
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
