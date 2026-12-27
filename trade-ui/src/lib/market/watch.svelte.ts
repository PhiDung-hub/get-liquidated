import { untrack } from 'svelte';
import { socket } from '$lib/transport/ws.svelte';
import { settings } from '$lib/settings/settings.svelte';
import { DEFS } from './studies';
import { market } from './market.svelte';
import { watchDexCtxs, dexOf, isSpot, loadCaps, meta, parseCtx, parseSpotCtx, spotName } from './meta.svelte';
import { applyBbo, applyDepth, applyTop, book, bbo, bookAcked, clearBook, currentBins, onQuote, setBin } from './book.svelte';
import { pickBin } from './bins';
import { applyTrades, parseTrade, trades } from './trades.svelte';
import { addOi, addTrades, newFlow, type Flow, type Hist } from './flow';
import { NO_HIST, loadHistory } from './history';
import { barStart } from './candles';
import { num } from '$lib/util/parse';

export const safe = (name: string, f: (d: any) => void) => (d: any) => {
  try {
    f(d);
  } catch (e) {
    console.warn(`dropped ${name} message`, e);
  }
};

class Flows {
  now = $state.raw(newFlow(0, '15m'));
  hist = $state.raw<Hist>(NO_HIST);
}
export const flow = new Flows();
let replay = false;
let next: Flow | null = null;
const flowOn = () => settings.chart.studies.some((s) => DEFS[s.type]?.flow && !s.hidden);

/** Asks again, each minute at most, while the read fails; an answer without flow is final. */
async function recorded(coin: string, interval: typeof settings.chart.interval, to: number, wanted: () => boolean, show?: (h: Hist) => void) {
  for (let wait = 15_000; ; wait = Math.min(wait * 2, 60_000)) {
    const hist = await loadHistory(coin, interval, to);
    if (!wanted()) return null;
    show?.(hist);
    if (hist.status !== 'off') return hist;
    await new Promise((done) => setTimeout(done, wait));
    if (!wanted()) return null;
  }
}

/** Recorded flow covers what an outage missed, but only up to a whole minute: a second count starts at the next one and takes over once that flow has arrived. Else the bars and their gap mark stay. */
async function refill() {
  if (!flowOn() || spotName(market.coin)) return;
  const [{ start, gaps }, { coin }, { interval }] = [flow.now, market, settings.chart];
  const at = (Math.floor(Math.max(Date.now(), gaps.at(-1)!) / 6e4) + 1) * 6e4;
  const current = () => flow.now.start === start && next?.start === at;
  next = newFlow(at, interval);
  // The recorder writes a minute 2 s after its end, or up to 10 s later while its OI read hangs.
  await new Promise((done) => setTimeout(done, at + 15_000 - Date.now()));
  if (!current()) return;
  const hist = await recorded(coin, interval, at, current);
  if (!hist) return;
  const last = hist.bars.find((b) => b.t === barStart(at - 1, flow.now.step));
  if (last && last.buy !== null && !last.gap) [flow.hist, flow.now] = [hist, next!];
  next = null;
}

const flowTrades = (d: any[]) => {
  const { gaps } = flow.now;
  const ticks = d.map(parseTrade);
  flow.now = addTrades(flow.now, ticks, replay);
  next &&= addTrades(next, ticks, replay);
  replay = false;
  if (flow.now.gaps !== gaps) void refill();
};
// activeAssetCtx carries no timestamp, so an OI sample is timed by its arrival.
const flowOi = (d: any) => {
  const [now, oi] = [Date.now(), num(d.ctx.openInterest, 'openInterest')];
  flow.now = addOi(flow.now, now, oi);
  next &&= addOi(next, now, oi);
};

export function startMarketFeeds(): () => void {
  return $effect.root(() => {
    $effect(() => {
      if (socket.reconnects) replay = true;
    });
    $effect(() => {
      if (meta.hip3 === 'on') return watchDexCtxs();
    });
    $effect(() => {
      if (socket.state !== 'open' || spotName(market.coin)) return;
      const dex = dexOf(market.coin);
      untrack(() => void loadCaps(dex));
      const timer = setInterval(() => void loadCaps(dex), 60_000);
      return () => clearInterval(timer);
    });
    // Bars are per chart interval and no trades are kept, so a coin or interval switch starts a new count.
    $effect(() => {
      const coin = market.coin;
      flow.now = newFlow(Date.now(), settings.chart.interval);
      const offs = [
        socket.subscribe({ type: 'trades', coin }, safe('flow trades', flowTrades)),
        ...(spotName(coin) ? [] : [socket.subscribe({ type: 'activeAssetCtx', coin }, safe('flow ctx', flowOi))])
      ];
      return () => offs.forEach((off) => off());
    });
    const on = $derived(flowOn());
    // History is fetched per count and again after a gap (refill), one from before a flow study was on included; live takes over from its start.
    $effect(() => {
      const [coin, interval, start] = [market.coin, settings.chart.interval, untrack(() => flow.now.start)];
      if (!on) return void (flow.hist = NO_HIST);
      if (spotName(coin)) return void (flow.hist = { status: 'none', bars: [], note: 'no spot history' });
      let live = true;
      flow.hist = { status: 'loading', bars: [], note: '' };
      void recorded(coin, interval, start, () => live && flow.now.start === start, (h) => (flow.hist = h));
      untrack(() => flow.now.gaps.length && void refill());
      return () => void (live = false);
    });
    $effect(() => {
      const coin = market.coin;
      Object.assign(bbo, { bid: 0, ask: 0, bidSz: 0, askSz: 0, time: 0, seen: 0 });
      trades.list = [];
      const offs = [
        onQuote(coin, safe('bbo', applyBbo)),
        socket.subscribe({ type: 'trades', coin }, safe('trades', applyTrades)),
        socket.subscribe({ type: 'activeAssetCtx', coin }, safe('ctx', (d) => (market.ctx = isSpot(coin) ? parseSpotCtx(d.ctx) : parseCtx(d.ctx))))
      ];
      return () => offs.forEach((off) => off());
    });
    // Runs before the l2Book effect, so a coin switch subscribes once, already on the new coin's own bin.
    $effect(() => {
      const bins = currentBins();
      const want = bins.length ? pickBin(bins, settings.book.bins[market.coin]) : null;
      const next = !want || want.nSigFigs === null ? null : want;
      const cur = untrack(() => book.bin);
      // The step too: another coin's bin can share the wire grouping but not the step or decimals.
      if (next?.step !== cur?.step || next?.nSigFigs !== cur?.nSigFigs || next?.mantissa !== cur?.mantissa) setBin(next);
    });
    $effect(() => {
      const gen = book.gen;
      const b = book.bin;
      const grouping = b ? { nSigFigs: b.nSigFigs, ...(b.mantissa !== 1 ? { mantissa: b.mantissa } : {}) } : {};
      const sub = { type: 'l2Book', coin: market.coin, ...grouping };
      clearBook();
      const offs = [
        socket.subscribe({ ...sub, fast: true }, safe('l2Book fast', applyTop), () => bookAcked(gen, 'top')),
        socket.subscribe(sub, safe('l2Book', applyDepth), () => bookAcked(gen, 'depth'))
      ];
      // HL sends the rows past the fifth only every 7 to 20 s, but at once on a subscribe.
      const timer = setInterval(() => document.hidden || socket.refresh(sub), 3000);
      return () => (clearInterval(timer), offs.forEach((off) => off()));
    });
  });
}
