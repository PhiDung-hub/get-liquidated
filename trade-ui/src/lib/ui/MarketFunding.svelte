<script lang="ts">
  import { market } from '$lib/market/market.svelte';
  import { isSpot, meta } from '$lib/market/meta.svelte';
  import { fundingHistory, HOUR, publishedHour, type FundingRow } from '$lib/market/fundingHistory';
  import { settings } from '$lib/settings/settings.svelte';
  import { fmtNum, fmtTime } from '$lib/util/format';
  import FundingRate from './FundingRate.svelte';

  const ranges = [
    { label: '24h', hours: 24, tickHours: [3, 6, 12] },
    { label: '7d', hours: 168, tickHours: [24, 48, 96] },
    { label: '30d', hours: 720, tickHours: [120, 168, 336] }
  ];
  let range = $state(ranges[0]);
  const hours = $derived(range.hours);
  let selectedTime = $state<number>();
  let pointerY = $state<number>();
  let graphWidth = $state(0);
  let tipHeight = $state(0);
  let slider = $state<HTMLDivElement>();
  let touch: { x: number; y: number; horizontal: boolean } | undefined;
  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => now = Date.now(), 60_000);
    return () => clearInterval(timer);
  });
  const hour = $derived(publishedHour(now));
  const start = $derived((hour - hours + 1) * HOUR);
  const spot = $derived(isSpot(market.coin));
  const history = $derived(spot ? null : fundingHistory(market.coin, start));
  const ctx = $derived(market.ctx ?? meta.ctxs.get(market.coin));
  const pct = (rate: number, digits = 4) => `${fmtNum(rate * 100, digits)}%`;
  const xAt = (time: number) => ((time - start) / HOUR + 0.5) * 100 / hours;
  const dateLabel = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  type Point = FundingRow & { hour: number; cumulative: number; x: number };

  function timeTicks() {
    const spacing = Math.max(12, settings.display.fs) * (hours === 24 ? 3 : 3.5);
    const tickHours = range.tickHours.find(h => graphWidth * h / hours >= spacing) ?? range.tickHours[range.tickHours.length - 1];
    const step = tickHours * HOUR;
    const ticks = [];
    for (let time = Math.ceil(start / step) * step; time < start + hours * HOUR; time += step) {
      ticks.push({ x: xAt(time), label: hours === 24 ? fmtTime(time).slice(6, 11) : dateLabel.format(time) });
    }
    return ticks;
  }
  const times = $derived(timeTicks());

  function axis(values: number[], above: number) {
    const upper = Math.max(0, ...values) / Math.max(1, above);
    const lower = -Math.min(0, ...values) / Math.max(1, 4 - above);
    const interval = Math.max(upper, lower) || 0.00001;
    const magnitude = 10 ** Math.floor(Math.log10(interval));
    const step = ([1, 2, 2.5, 5, 10].find(n => n * magnitude >= interval) ?? 10) * magnitude;
    const position = (i: number) => 2 + i * 24;
    const y = (value: number) => position(above - value / step);
    const ticks = Array.from({ length: 5 }, (_, i) => ({
      y: position(i), label: `${Number(((above - i) * step * 100).toPrecision(8))}%`
    }));
    return { y, ticks };
  }

  function plot(rows: FundingRow[]) {
    let cumulative = 0;
    const points = rows.filter(r => r.time >= start && r.time < start + hours * HOUR).map(row => {
      const hour = Math.floor(row.time / HOUR) * HOUR;
      cumulative += row.funding;
      return { ...row, hour, cumulative, x: xAt(hour) };
    });
    const rates = points.map(p => p.funding);
    const positive = rates.some(v => v > 0), negative = rates.some(v => v < 0);
    const above = positive === negative ? 2 : positive ? 4 : 0;
    const rate = axis(rates, above);
    const total = axis(points.map(p => p.cumulative), above);
    const line = points.map((p, i) => {
      const xy = `${p.x},${total.y(p.cumulative)}`;
      return i && p.hour - points[i - 1].hour === HOUR ? `L${xy}` : `M${xy}l0,0`;
    }).join(' ');
    return { points, rate, total, line, zero: rate.y(0), barWidth: 80 / hours };
  }

  function clearInspection() {
    touch = undefined;
    selectedTime = pointerY = undefined;
  }

  function touchSelects(event: PointerEvent) {
    if (event.type === 'pointerdown') {
      touch = { x: event.clientX, y: event.clientY, horizontal: false };
      return false;
    }
    if (!touch) return false;
    if (event.type === 'pointerup') {
      touch = undefined;
      return true;
    }
    if (touch.horizontal) return true;
    const dx = Math.abs(event.clientX - touch.x), dy = Math.abs(event.clientY - touch.y);
    if (Math.max(dx, dy) < 6) return false;
    if (dy > dx) {
      clearInspection();
      return false;
    }
    touch.horizontal = true;
    return true;
  }

  function selectPoint(event: PointerEvent, points: Point[]) {
    if (!event.isPrimary || (event.pointerType === 'touch' && !touchSelects(event))) return;
    const { left, top, width, height } = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const x = (event.clientX - left) * 100 / width;
    selectedTime = points.reduce((best, p) => Math.abs(p.x - x) < Math.abs(best.x - x) ? p : best).time;
    pointerY = Math.max(0, Math.min(100, (event.clientY - top) * 100 / height));
  }

  function stepPoint(event: KeyboardEvent, points: Point[], index: number) {
    const targets: Partial<Record<string, number>> = { ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1, ArrowUp: index + 1, Home: 0, End: points.length - 1 };
    const next = targets[event.key];
    if (next === undefined) return;
    event.preventDefault();
    pointerY = undefined;
    selectedTime = points[Math.min(points.length - 1, Math.max(0, next))].time;
  }
</script>

<svelte:window onpointerdowncapture={(e) => { if (selectedTime !== undefined && !slider?.contains(e.target as Node)) clearInspection(); }} />

<div class="rates">
  {#if history}
    <div class="current"><span>Hourly funding</span><FundingRate rate={ctx?.funding ?? null} prefix="market-" /></div>
    <nav aria-label="Funding history range">
      {#each ranges as option (option.hours)}
        <button class="ui-tab" aria-pressed={hours === option.hours} onclick={() => { clearInspection(); range = option; }}>{option.label}</button>
      {/each}
    </nav>
    {#await history}
      <p class="dim">Loading funding history…</p>
    {:then data}
      {@const graph = plot(data.rows)}
      {#if graph.points.length}
        {@const index = graph.points.findIndex(p => p.time === selectedTime)}
        {@const selected = index === -1 ? graph.points.length - 1 : index}
        {@const point = graph.points[selected]}
        {@const apr = pct(point.funding * 24 * 365, 2)}
        {@const y = graph.total.y(point.cumulative)}
        {@const anchorY = pointerY ?? y}
        {@const inset = Math.min(point.x, 100 - point.x) + graph.barWidth / 2}
        <figure>
          <figcaption><span class="hourly-key">Hourly</span><span class="total-key">Cumulative</span></figcaption>
          <div class="plot">
            <div class="scale" aria-hidden="true">
              {#each graph.rate.ticks as tick}<span style:top="{tick.y}%">{tick.label}</span>{/each}
            </div>
            <div class="graph" role="slider" tabindex="0" aria-label="Funding chart time" aria-valuemin={1} aria-valuemax={graph.points.length} aria-valuenow={selected + 1}
                 aria-valuetext={`${fmtTime(point.time)} UTC. Hourly ${pct(point.funding)}. Cumulative ${pct(point.cumulative)}. APR ${apr}.`}
                 bind:this={slider} bind:clientWidth={graphWidth} class:inspecting={index >= 0}
                 onpointerdown={(e) => selectPoint(e, graph.points)} onpointermove={(e) => selectPoint(e, graph.points)}
                 onpointerup={(e) => selectPoint(e, graph.points)} onpointercancel={(e) => { if (e.isPrimary) clearInspection(); }}
                 onpointerleave={(e) => { if (e.pointerType === 'mouse') clearInspection(); }}
                 onfocus={(e) => { if (e.currentTarget.matches(':focus-visible')) selectedTime = point.time; }}
                 onblur={clearInspection} onkeydown={(e) => stepPoint(e, graph.points, selected)}>
              <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                {#each times as tick}<path class="gridline" d={`M${tick.x} 2V98`} />{/each}
                {#each graph.rate.ticks as tick}<path class="gridline" class:zero={tick.y === graph.zero} d={`M0 ${tick.y}h100`} />{/each}
                {#each graph.points as p (p.time)}
                  {@const barY = graph.rate.y(p.funding)}
                  <rect class="bar" class:negative={p.funding < 0} x={p.x - graph.barWidth / 2} width={graph.barWidth}
                        y={Math.min(barY, graph.zero)} height={Math.abs(barY - graph.zero)} />
                {/each}
                <path class="sum-line" d={graph.line} />
                <g class="inspection">
                  <path class="cursor" d={`M${point.x} 2V98 M0 ${y}h100`} />
                  <line class="sum-line dot" x1={point.x} x2={point.x} y1={y} y2={y} />
                </g>
              </svg>
              <div class="readout inspection" aria-hidden="true" class:left={point.x >= 50} bind:offsetHeight={tipHeight}
                   style:--inset="calc({inset}% + 4px)"
                   style:top={`clamp(0px, calc(${anchorY}% + ${anchorY < 50 ? 8 : -tipHeight - 8}px), calc(100% - ${tipHeight}px))`}>
                <time datetime={new Date(point.time).toISOString()}>{fmtTime(point.time).slice(0, -3)} UTC</time>
                <div><span>Hourly</span><b class:buy={point.funding > 0} class:sell={point.funding < 0}>{pct(point.funding)}</b></div>
                <div><span>Cumulative</span><b class="total">{pct(point.cumulative)}</b></div>
                <div><span>APR</span><b>{apr}</b></div>
              </div>
            </div>
            <div class="scale total" aria-hidden="true">
              {#each graph.total.ticks as tick}<span style:top="{tick.y}%">{tick.label}</span>{/each}
            </div>
            <span class="dim">UTC</span>
            <div class="times" aria-hidden="true">
              {#each times as tick}<span style:left="{tick.x}%">{tick.label}</span>{/each}
            </div>
          </div>
        </figure>
      {:else}<p class="dim">No published funding history.</p>{/if}
    {:catch}<p>Funding history is unavailable.</p>{/await}
  {:else}<p class="dim">Spot markets have no funding payments.</p>{/if}
</div>

<style>
  .rates { container-type: inline-size; overflow: auto; padding: 8px; font-variant-numeric: tabular-nums; }
  .current, figcaption { display: flex; align-items: baseline; justify-content: space-between; gap: 4px 8px; }
  .current { flex-wrap: wrap; }
  nav { display: flex; justify-content: flex-end; gap: 4px; margin: 8px 0; }
  nav button { padding: 2px 8px; }
  nav .ui-tab[aria-pressed='true'] { background: none; color: var(--accent); font-weight: 700; }
  figure { margin: 0; }
  figcaption { margin-bottom: 8px; font-weight: 600; }
  figcaption span { display: inline-flex; align-items: center; gap: 5px; }
  .hourly-key::before, .hourly-key::after { content: ''; width: 5px; height: 8px; background: var(--buy); }
  .hourly-key::before { transform: translateY(-3px); }
  .hourly-key::after { order: -1; margin-right: -4px; transform: translateY(3px); background: var(--sell); }
  .total-key, .total { color: var(--warn-text); }
  .total-key::before { content: ''; width: 15px; height: 2px; background: var(--warn); }
  .plot { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 6px; font-size: max(10px, min(4.8cqi, 0.82em)); }
  .scale { display: grid; color: var(--dim); white-space: nowrap; text-align: right; }
  .scale.total { color: var(--warn-text); text-align: left; }
  .scale span { grid-area: 1 / 1; align-self: start; position: relative; transform: translateY(-50%); }
  .times { position: relative; color: var(--dim); white-space: nowrap; }
  .times span { position: absolute; transform: translateX(-50%); }
  .graph { container-type: inline-size; position: relative; min-width: 0; height: clamp(148px, 25dvh, 260px); cursor: crosshair; touch-action: pan-y; user-select: none; }
  svg { display: block; width: 100%; height: 100%; }
  svg :is(path, line) { fill: none; vector-effect: non-scaling-stroke; }
  .gridline { stroke: var(--line); }
  .zero { stroke: var(--dim); }
  .bar { fill: var(--buy); }
  .bar.negative { fill: var(--sell); }
  .sum-line { stroke: var(--warn); stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
  .cursor { stroke: var(--dim); stroke-dasharray: 3 3; }
  .dot { stroke-width: 5; }
  .inspection { visibility: hidden; pointer-events: none; }
  .graph.inspecting .inspection { visibility: visible; }
  .readout { position: absolute; left: var(--inset); display: grid; gap: 2px; width: max-content; max-width: calc(100% - var(--inset)); font-size: clamp(10px, 6.5cqi, 1em); padding: 5px min(2cqi, 8px); background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); color: var(--dim); }
  .readout.left { left: auto; right: var(--inset); }
  .readout div { display: flex; flex-wrap: wrap; justify-content: space-between; column-gap: min(4cqi, 10px); }
  .readout time { color: var(--bright); font-weight: 600; margin-bottom: 2px; }
  .readout b { margin-left: auto; white-space: nowrap; }
</style>
