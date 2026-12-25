<script module lang="ts">
  import { DAY_MS, dayOf, type Day } from '$lib/account/days.svelte';
  import { fmtNum, fmtUsd } from '$lib/util/format';

  export const HALF_CENT = 0.005;
  export const AXIS = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 });
  export const plus = (n: number) => (n >= HALF_CENT ? '+' : '');
  export const toneOf = (n: number) => (Math.abs(n) < HALF_CENT ? '' : n > 0 ? 'buy' : 'sell');
  export const utc = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-GB', { ...o, timeZone: 'UTC' });

  // Months and days are day numbers.
  export function monthOf(day: number) {
    const d = new Date(day * DAY_MS);
    return dayOf(Date.UTC(d.getUTCFullYear(), d.getUTCMonth()));
  }
  export const nextMonth = (month: number) => monthOf(month + 31);
  export const MONTH_NAME = utc({ month: 'long', year: 'numeric' });
  const SPOKEN = utc({ weekday: 'long', day: 'numeric', month: 'long' });
  export const made = (d: Day) => d.closed - d.fees + d.funding;
  /** At most six characters, so one size fits every phone: +0.40, -845, +9,876, -12.3K. */
  function brief(n: number) {
    const a = Math.abs(n);
    return `${n <= -HALF_CENT ? '-' : plus(n)}${a < 9.995 ? fmtNum(a, 2) : a < 9999.5 ? fmtNum(a, 0) : AXIS.format(a)}`;
  }
</script>

<script lang="ts">
  let { month, today, of, day = $bindable(), over = $bindable() }: { month: number; today: number; of: (day: number) => Day | undefined; day?: number; over?: number } = $props();

  let grid = $state<HTMLDivElement>();
  const cells = $derived(Array.from({ length: nextMonth(month) - month }, (_, i) => {
    const at = month + i, d = of(at), active = !!d && [d.closed, d.fees, d.funding].some((n) => n);
    return { at, known: !!d, active, usd: d ? made(d) : 0 };
  }));
  const known = $derived(cells.filter((c) => c.known).map((c) => c.at));
  const most = $derived(Math.max(...cells.map((c) => Math.abs(c.usd))));
  let focused = $state<number>();
  const stop = $derived([day, focused].find((d) => d !== undefined && known.includes(d)) ?? known.at(-1));
  const ink = (usd: number) => `${5 + 13 * Math.sqrt(Math.abs(usd) / most)}%`;
  const said = ({ at, known, usd }: (typeof cells)[number]) =>
    SPOKEN.format(at * DAY_MS) + (!known ? '' : `, ${at === today ? 'today so far, ' : ''}${plus(usd) + fmtUsd(usd)}`);

  function step(e: KeyboardEvent, at: number) {
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, ArrowUp: at - 7, ArrowDown: at + 7, Home: known[0], End: known.at(-1) }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    if (!known.includes(to)) return;
    [day, over] = [to, undefined];
    grid?.querySelector<HTMLElement>(`[data-day="${to}"]`)?.focus();
  }
</script>

<div class="days num" role="group" aria-label={MONTH_NAME.format(month * DAY_MS)} data-testid="calendar" bind:this={grid} onpointerover={(e) => { if (e.pointerType === 'mouse') over = Number((e.target as Element).closest<HTMLElement>('button:enabled')?.dataset.day) || undefined; }} onpointerleave={() => (over = undefined)}>
  {#each ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as name (name)}<span aria-hidden="true">{name}</span>{/each}
  {#each cells as c, i (c.at)}
    <button class={toneOf(c.usd)} class:today={c.at === today} class:on={c.known && c.at === (over ?? day)} disabled={!c.known} data-day={c.at} tabindex={c.at === stop ? 0 : -1}
            aria-pressed={c.at === day} aria-label={said(c)} style:grid-column={i ? undefined : ((month + 3) % 7) + 1} style:--ink={toneOf(c.usd) && ink(c.usd)}
            onfocus={() => (focused = c.at)} onclick={() => ([day, over] = [day === c.at ? undefined : c.at, undefined])} onkeydown={(e) => step(e, c.at)}>
      <i>{c.at === today ? 'Today' : i + 1}</i>{#if c.active}<b>{brief(c.usd)}</b>{/if}
    </button>
  {/each}
</div>

<style>
  .days { grid-area: 1 / 1 / -1 / -1; container-type: inline-size; display: grid; grid-template: auto / repeat(7, minmax(0, 1fr)); grid-auto-rows: 1fr; gap: 2px; min-height: calc(var(--graph) + 1.4em + 16px); padding: 0 min(var(--side), 1.5cqi) 6px; user-select: none; -webkit-user-select: none; -webkit-tap-highlight-color: transparent; }
  .days > * { font-size: min(1em, 3.4cqi); line-height: 1.25; text-align: center; }
  span { padding-bottom: 2px; }
  button { display: grid; align-content: center; justify-items: center; min-width: 0; min-height: 36px; padding: 2px 0; background: none; color: var(--dim); white-space: nowrap; }
  button:is(.buy, .sell) { background: color-mix(in srgb, var(--tint) var(--ink), transparent); }
  .buy { --tint: var(--buy); }
  .sell { --tint: var(--sell); }
  button:disabled { opacity: .4; }
  button:focus-visible { outline-offset: -2px; }
  i { font-style: normal; }
  b { font-size: min(var(--fs), 3.4cqi); font-weight: 500; }
  :is(.buy, .sell) i { color: color-mix(in srgb, var(--dim), var(--text)); }
  .buy b { color: var(--buy-text); }
  .sell b { color: var(--sell-text); }
  .today i { color: var(--bright); }
  .on i { color: color-mix(in srgb, var(--accent) 75%, var(--bright)); }
  .on > * { font-weight: 700; }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .days { min-height: 0; }
    button { min-height: 40px; }
  }
</style>
