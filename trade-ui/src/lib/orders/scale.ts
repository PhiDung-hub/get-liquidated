import { asset } from '$lib/market/meta.svelte';
import { MAX_SCALE, roundPx, roundSz } from '$lib/signing/wire';
import type { Draft } from './market';

export interface ScaleInput { coin: string; isBuy: boolean; from: number; to: number; count: number; totalSz: number; skew: number; shape: 'linear' | 'exp'; reduceOnly: boolean }

type Ladder = Pick<ScaleInput, 'from' | 'to' | 'count' | 'skew' | 'shape'>;
/** `skew` = last child size / first child size; 1 is flat. */
function weightsOf(i: Ladder): number[] {
  if (!Number.isInteger(i.count) || i.count < 2 || i.count > MAX_SCALE) throw new Error(`scale count must be 2–${MAX_SCALE}`);
  if (!(i.from > 0 && i.to > 0 && i.skew > 0)) throw new Error('scale needs positive prices and skew');
  return Array.from({ length: i.count }, (_, k) => (i.shape === 'exp' ? i.skew ** (k / (i.count - 1)) : 1 + ((i.skew - 1) * k) / (i.count - 1)));
}
const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

/** The price the whole ladder averages, whatever its size: what a % of balance has to fit at. */
export function scaleAvg(i: Ladder): number {
  const weights = weightsOf(i);
  return sum(weights.map((w, k) => w * (i.from + ((i.to - i.from) * k) / (i.count - 1)))) / sum(weights);
}

export function scaleDrafts(i: ScaleInput): Draft[] {
  const weights = weightsOf(i);
  if (!(i.totalSz > 0)) throw new Error('scale needs a positive size');
  const a = asset(i.coin);
  const steps = i.count - 1;
  const total = sum(weights);
  // In lots, rounded down; the lots that leaves over go to the children that lost most, so the ladder adds up to the size typed.
  const f = 10 ** a.szDecimals;
  const lots = weights.map((w) => Number(((i.totalSz * f * w) / total).toPrecision(15)));
  const left = Math.round(roundSz(i.totalSz, a.szDecimals) * f) - lots.reduce((s, x) => s + Math.floor(x), 0);
  const topped = new Set(lots.map((_, k) => k).sort((p, q) => (lots[q] % 1) - (lots[p] % 1)).slice(0, Math.max(0, left)));
  return lots.map((x, k) => ({
    isBuy: i.isBuy,
    px: roundPx(i.from + ((i.to - i.from) * k) / steps, a, i.isBuy),
    sz: roundSz((Math.floor(x) + (topped.has(k) ? 1 : 0)) / f, a.szDecimals),
    reduceOnly: i.reduceOnly,
    type: { tif: 'Alo' as const }
  }));
}

export function scaleRange(isBuy: boolean, ref: number, rangePct: number, offsetPct: number) {
  const dir = isBuy ? -1 : 1;
  return { from: ref * (1 + (dir * offsetPct) / 100), to: ref * (1 + (dir * (offsetPct + rangePct)) / 100) };
}
