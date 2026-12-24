import { untrack } from 'svelte';
import { createSeriesMarkers, type IChartApi, type ISeriesApi, type ISeriesPrimitive, type MouseEventParams, type SeriesMarker, type Time, type UTCTimestamp } from 'lightweight-charts';
import { feeInCoin, fills, type Fill } from '$lib/account/fills.svelte';
import { viewAddress } from '$lib/session/session.svelte';
import { market } from '$lib/market/market.svelte';
import { settings } from '$lib/settings/settings.svelte';
import { barOffset, MS } from '$lib/market/candles';
import { css, onTheme } from './theme.svelte';

export type Group = { time: number; buy: boolean; sz: number; kept: number; notional: number; fee: number; n: number; ids: string[] };

/** The chart coin's fills on the bar under the pointer, in chart pixels, and what each side of them adds up to, buys first; null off any bar with fills. */
export const fillHover = $state({ at: null as null | { x: number; y: number }, fills: [] as Fill[], sides: [] as Group[] });

/** What a bar's buys and sells come to after their fees: `pnl` on the size both bought and sold, and the size left over with the price that closes the bar even (0 or less: any price does for a buy, none for a sell). Less than one `lot` left cannot be traded. */
export function netOf([buy, sell]: Group[], lot: number) {
  const diff = buy.kept - sell.kept;
  const sz = Math.abs(diff) < lot * 0.999 ? 0 : diff;
  const both = Math.min(buy.kept, sell.kept);
  return {
    sz, px: sz && (buy.notional - sell.notional + buy.fee + sell.fee) / sz,
    pnl: both * ((sell.notional - sell.fee) / sell.kept - (buy.notional + buy.fee) / buy.kept)
  };
}

/** Every fill of the chart coin as Hyperliquid draws them: per bar, a B under it for its buys and an S over it for its sells; the hover card lists them. */
export function fillMarkers(chart: IChartApi, series: ISeriesApi<'Candlestick'>, el: HTMLElement) {
  // The plugin asks for a full chart update on every candle, a second paint the markers do not need. An axis left too wide by a load narrows only in a full update, so one still goes through then.
  let setting = false;
  const wide = () => series.priceScale().width() > (series.priceScale().options().minimumWidth ?? 0);
  const attachPrimitive = (p: ISeriesPrimitive<Time>) => {
    const attached = p.attached!.bind(p);
    p.attached = (a) => attached({ ...a, requestUpdate: () => (setting || wide()) && a.requestUpdate() });
    series.attachPrimitive(p);
  };
  const markers = createSeriesMarkers(Object.assign(Object.create(series), { attachPrimitive }) as typeof series, [], { autoScale: false });
  let colors = { buy: css('--buy'), sell: css('--sell') };
  let mine: Fill[] = [];
  let interval = 0;
  let groups: Group[] = [];
  let byBar = new Map<number, Fill[]>();
  let shown = '';
  const barOf = (data: readonly { time: unknown }[], t: number) => {
    let lo = 0, hi = data.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (Number(data[mid].time) * 1000 <= t) lo = mid + 1;
      else hi = mid;
    }
    const bar = data[lo - 1];
    return bar && t < barOffset(Number(bar.time) * 1000, interval) ? lo - 1 : -1;
  };
  const group = () => {
    const data = series.data();
    const by = new Map<string, Group>();
    byBar = new Map();
    for (const f of mine) {
      const i = barOf(data, f.time);
      if (i < 0) continue;
      const time = Number(data[i].time);
      const at = byBar.get(time);
      if (at) at.push(f);
      else byBar.set(time, [f]);
      const key = `${time}:${f.side}`;
      const g = by.get(key) ?? { time, buy: f.side === 'B', sz: 0, kept: 0, notional: 0, fee: 0, n: 0, ids: [] };
      g.sz += f.sz;
      g.notional += f.sz * f.px;
      g.kept += !feeInCoin(f) ? f.sz : f.side === 'B' ? f.sz - f.fee : f.sz + f.fee;
      g.fee += feeInCoin(f) ? 0 : f.fee;
      g.n += 1;
      g.ids.push(`${f.tid}:${f.oid}`);
      by.set(key, g);
    }
    groups = [...by.values()].sort((a, b) => a.time - b.time);
  };
  const draw = () => {
    const drawn: SeriesMarker<UTCTimestamp>[] = groups.map((g) => ({
      time: g.time as UTCTimestamp, price: g.notional / g.sz, position: g.buy ? 'belowBar' : 'aboveBar', shape: g.buy ? 'arrowUp' : 'arrowDown',
      color: g.buy ? colors.buy : colors.sell, text: g.buy ? 'B' : 'S', id: g.ids.join(',')
    }));
    const key = JSON.stringify(drawn);
    if (key === shown) return;
    shown = key;
    setting = true;
    markers.setMarkers(drawn);
    setting = false;
    el.dataset.fillMarkers = key;
  };
  const regroup = () => (group(), draw());
  const hover = (p: MouseEventParams) => {
    const list = p.point && p.time !== undefined ? byBar.get(Number(p.time)) : undefined;
    fillHover.at = list ? { x: p.point!.x, y: p.point!.y } : null;
    fillHover.fills = list ? list.toSorted((a, b) => b.time - a.time) : [];
    fillHover.sides = list ? groups.filter((g) => g.time === Number(p.time)).sort((a, b) => Number(b.buy) - Number(a.buy)) : [];
  };
  const off = $effect.root(() => {
    onTheme(() => {
      colors = { buy: css('--buy'), sell: css('--sell') };
      shown = '';
      draw();
    });
    $effect(() => {
      const coin = market.coin;
      interval = MS[settings.chart.interval];
      mine = viewAddress() && settings.chart.indicators.fills.on ? fills.list.filter((f) => f.coin === coin) : [];
      untrack(regroup);
    });
  });
  series.subscribeDataChanged(regroup);
  chart.subscribeCrosshairMove(hover);
  return () => {
    off();
    chart.unsubscribeCrosshairMove(hover);
    series.unsubscribeDataChanged(regroup);
    markers.detach();
    fillHover.at = null;
    delete el.dataset.fillMarkers;
  };
}
