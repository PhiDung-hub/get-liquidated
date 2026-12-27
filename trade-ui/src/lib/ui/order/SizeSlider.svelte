<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { cutDecimals } from '$lib/signing/wire';

  let { pct = $bindable(), onpct, id = 'panel' }: { pct: number; onpct: (v: number) => void; id?: string } = $props();

  const DOTS = [0, 25, 50, 75, 100];
  const KEYS: Record<string, number> = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10, Home: -100, End: 100 };
  let track = $state<HTMLDivElement>();
  let input: HTMLInputElement;
  let shown = untrack(() => pct);
  // Selected, so the next key replaces a percent the account changed instead of joining it.
  $effect(() => {
    if (pct === shown) return;
    shown = pct;
    if (document.activeElement === input) void tick().then(() => input.select());
  });
  let press = $state.raw<PointerEvent | null>(null);
  let dragging = false;
  /** How far off the knob's centre a finger took hold of it. */
  let grip = 0;
  let rect: DOMRect;

  /** `exact` re-applies an equal value: a size typed at 75% is not the same order as the 75% dot. */
  function set(v: number, exact = false) {
    const next = Math.min(100, Math.max(0, Math.round(v)));
    if (next === pct && !exact) return;
    pct = shown = next;
    onpct(next);
  }

  const at = (e: PointerEvent) => set(((e.clientX - grip - rect.left) / rect.width) * 100);

  /** A dot gives its exact value; anywhere else rounds the pointer position. */
  function pick(e: PointerEvent) {
    const dot = (e.target as HTMLElement).dataset.v;
    if (dot === undefined) at(e);
    else set(Number(dot), true);
  }

  /** A touch sets nothing yet, as it may be a scroll. preventDefault keeps a press from selecting or dragging page text, which cancels the pointer. */
  function down(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    track!.setPointerCapture(e.pointerId);
    rect = track!.getBoundingClientRect();
    press = e;
    if (e.pointerType === 'mouse') pick(e);
  }

  /** Moves under 3px are a click, so a hand tremor on a dot keeps its exact value. A finger must go clearly sideways, or it is scrolling. */
  function move(e: PointerEvent) {
    if (!press) return;
    // Firefox on Linux keeps the release that follows a right click to itself.
    if (e.pointerType === 'mouse' && !(e.buttons & 1)) return track!.releasePointerCapture(e.pointerId);
    const x = Math.abs(e.clientX - press.clientX), y = Math.abs(e.clientY - press.clientY);
    if (!dragging && (e.pointerType === 'mouse' ? x < 3 : x < 8 || x <= y)) return;
    if (!dragging && e.pointerType !== 'mouse') {
      const off = press.clientX - rect.left - (rect.width * pct) / 100;
      grip = Math.abs(off) <= 20 ? off : 0;
    }
    dragging = true;
    at(e);
  }

  function up(e: PointerEvent) {
    if (!press) return;
    if (!dragging && e.pointerType !== 'mouse' && Math.abs(e.clientY - press.clientY) < 10) pick(press);
    drop();
    (document.activeElement as HTMLElement | null)?.blur();
  }

  /** Also how a touch ends once the browser scrolls with it. */
  function drop() {
    press = null;
    dragging = false;
    grip = 0;
  }

  function key(e: KeyboardEvent) {
    const d = KEYS[e.key];
    if (d === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    set(pct + d);
  }

  /** Whole numbers 0–100: a key that would push past 100 (a third digit, mostly) is dropped. A typed point stays, so 2.5 is 2 and never 25. */
  function typed(e: Event & { currentTarget: HTMLInputElement }) {
    const el = e.currentTarget;
    const t = cutDecimals(el.value, 0);
    const n = Number(t) || 0;
    if (n > 100) return void (el.value = String(pct));
    const point = t.includes('.');
    el.value = point ? t : t && String(n);
    // Applied again when it equals the percent shown, so the box counts as typed; an emptied box keeps a size of under 1%.
    set(n, !!t);
    // A changed percent re-renders the box without the point.
    if (point) void tick().then(() => (el.value = t));
  }
</script>

<div class="slider">
  <div
    class="track"
    class:pressed={press}
    role="slider"
    tabindex="0"
    aria-label="Size percent"
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={pct}
    data-testid="{id}-slider"
    bind:this={track}
    onpointerdown={down}
    onpointermove={move}
    onpointerup={up}
    onlostpointercapture={drop}
    onkeydown={key}
  >
    <span class="fill" style:width="{pct}%"></span>
    {#each DOTS as d (d)}
      <span class="dot" class:on={d <= pct} data-v={d} style:left="{d}%"></span>
    {/each}
    <span class="knob" style:left="{pct}%"></span>
  </div>
  <label class="ui-field pct">
    <input bind:this={input} data-testid="{id}-pct" inputmode="numeric" autocomplete="off" aria-label="Size percent box" value={pct} oninput={typed} onchange={(e) => (e.currentTarget.value = String(pct))} />
    <span>%</span>
  </label>
</div>

<style>
  .slider { isolation: isolate; display: grid; grid-template-columns: 1fr minmax(calc(var(--fs) * 5), auto); gap: 10px; align-items: center; }
  .track { position: relative; height: 8px; margin: 0 9px; border-radius: var(--radius); background: var(--surface); cursor: pointer; touch-action: pan-y; user-select: none; -webkit-user-select: none; outline: none; }
  .track::after { content: ''; position: absolute; inset: -8px -9px; }
  .fill { position: absolute; top: 0; bottom: 0; left: 0; border-radius: var(--radius); background: color-mix(in srgb, var(--accent) 15%, var(--bg)); }
  .dot { position: absolute; top: 50%; z-index: 1; width: 6px; height: 6px; border-radius: var(--radius); background: var(--faint); transform: translate(-50%, -50%); }
  .dot.on { background: var(--accent); }
  .knob { position: absolute; top: 50%; z-index: 2; width: 14px; height: 14px; border-radius: var(--radius); background: color-mix(in srgb, var(--accent) 15%, var(--bg)); border: 2px solid var(--accent); transform: translate(-50%, -50%); pointer-events: none; transition: box-shadow 0.2s; }
  .pressed .knob, .track:focus-visible .knob { box-shadow: 0 0 0 5px color-mix(in srgb, var(--accent) 30%, transparent); }
  .pct { display: flex; align-items: center; gap: 4px; height: var(--ctl); padding: 0 12px 0 10px; color: var(--bright); }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .track::after { inset: -12px -9px; }
  }
  .pct input { width: 20px; flex: 1; min-width: 3ch; padding: 0; background: none; border: 0; border-radius: 0; outline: none; text-align: left; font-variant-numeric: tabular-nums; }
</style>
