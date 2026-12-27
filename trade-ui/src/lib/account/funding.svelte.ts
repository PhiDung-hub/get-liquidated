import { arr, num, optNum, str } from '$lib/util/parse';
import { FUNDINGS, pages } from './pages';

export interface Funding { time: number; coin: string; usdc: number; szi: number; rate: number; samples: number }
export const FUNDING_DAY_MS = 86_400_000;
/** Payments at or before `from` can be missing; 0 when none is. */
export const funding = $state({ list: [] as Funding[], ready: false, from: 0 });
/** Hyperliquid's snapshot holds only the latest 100 payments. */
const SNAPSHOT = 100;
let run = 0, wanted = Infinity;

const payment = (f: any): Funding => ({
  time: num(f.time, 'time'), coin: str(f.coin, 'coin'), usdc: num(f.usdc, 'usdc'), szi: num(f.szi, 'szi'), rate: num(f.fundingRate, 'fundingRate'), samples: optNum(f.nSamples) ?? 1
});
const keep = (rows: Funding[]) => void (funding.list = [...new Map(rows.map((f) => [`${f.time}:${f.coin}`, f])).values()].sort((a, b) => b.time - a.time));

export function resetFunding() {
  run++;
  wanted = Infinity;
  Object.assign(funding, { list: [], ready: false, from: 0 });
}

export function applyFundings(d: any) {
  const rows = arr<any>(d.fundings, 'fundings').map(payment);
  if (!d.isSnapshot) return keep([...rows, ...funding.list]);
  const from = rows.length < SNAPSHOT ? 0 : Math.min(...rows.map((f) => f.time));
  // One that reaches back to what is loaded leaves no gap.
  if (from && funding.list[0]?.time >= from) keep([...rows, ...funding.list]);
  else resetFunding(), keep(rows), (funding.from = from);
  funding.ready = true;
}

/** Reads the payments since `start` that the snapshot left out, the latest day first, then a week at a time. */
export async function loadFundings(user: string, start: number) {
  if (!funding.ready || !funding.from || funding.from < start || wanted <= start) return;
  const mine = ++run, stale = () => mine !== run;
  wanted = start;
  let span = FUNDING_DAY_MS;
  while (!stale()) {
    const from = Math.max(start, funding.from - span), found: Funding[] = [];
    try {
      await pages(user, 'userFunding', FUNDINGS, from, funding.from, stale, (r) => `${r.time}:${r.delta.coin}`, (r) => found.push(payment({ time: r.time, ...r.delta })));
      if (stale()) return;
      keep([...funding.list, ...found]);
      funding.from = from - 1;
      span = 7 * FUNDING_DAY_MS;
      if (from > start) continue;
      wanted = Infinity;
      return;
    } catch (e) {
      console.warn('funding history failed, asking again soon', e);
      await new Promise((done) => setTimeout(done, 15_000));
    }
  }
}

/** The oracle price a payment was charged at (payment = size × price × rate), or null where rounding, or a day merged into one row, hides it. */
export function fundingPx({ usdc, szi, rate, samples }: Funding): { px: number; rough: boolean } | null {
  const px = Math.abs(usdc / (szi * rate)), error = 5e-7 / Math.abs(usdc) + 5e-11 / Math.abs(rate);
  return samples === 1 && px > 0 && error <= 0.01 ? { px, rough: error > 0.0005 } : null;
}

export function dailyFunding(start: number): Map<string, number> | null {
  const { list, ready, from } = funding;
  if (!ready || from >= start) return null;
  const totals = new Map<string, number>();
  for (const { time, coin, usdc } of list) {
    if (time < start) break;
    if (time < start + FUNDING_DAY_MS) totals.set(coin, (totals.get(coin) ?? 0) + usdc);
  }
  return totals;
}
