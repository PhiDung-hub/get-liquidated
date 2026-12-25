<script module lang="ts">
  import { load, save } from '$lib/util/storage';

  const KEY = 'trade-ui:copilot-size';
  const HOME = { w: 0, h: 0, x: null as number | null, y: 0 };
  /** The co-pilot's size (0 is the default) and, once dragged, its place on the page; x null is its corner of the chart. */
  export const dock = $state({ ...HOME, ...load<Partial<typeof HOME>>(KEY, {}) });
</script>

<script lang="ts">
  import { ui } from '$lib/ui/state.svelte';
  import AiPanel from './AiPanel.svelte';

  let { top }: { top: number } = $props();
  let vw = $state(0), vh = $state(0), w = $state(0), h = $state(0);
  const clamp = (v: number, max: number) => Math.max(0, Math.min(v, max));
  const x = $derived(dock.x === null ? null : clamp(dock.x, vw - w));
  const y = $derived(clamp(dock.y, vh - h));
  let drag: { id: number; px: number; py: number; box: DOMRect; on: boolean } | null = null;
  let part: 'size' | 'title' | 'blank' | null = null;
  let held = $state(false);
  const keep = (next: Partial<typeof HOME> = {}) => save(KEY, Object.assign(dock, next));

  function grab(e: PointerEvent & { currentTarget: HTMLElement }) {
    if (drag) return;
    const at = e.target as Element;
    // Its empty parts too, but not a scrollbar, and never by finger, which scrolls there.
    const blank = e.pointerType === 'mouse' && at.matches('.copilot, .ai, .thread') && e.offsetX < at.clientWidth;
    part = at.matches('.copilot-grip') ? 'size' : at.closest('button, [role=button]') ? null : at.closest('.head, h4') ? 'title' : blank ? 'blank' : null;
    if (e.button || !part) return;
    drag = { id: e.pointerId, px: e.clientX, py: e.clientY, box: e.currentTarget.getBoundingClientRect(), on: false };
    held = true;
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function move(e: PointerEvent) {
    if (drag?.id !== e.pointerId) return;
    const { box } = drag, dx = Math.round(e.clientX - drag.px), dy = Math.round(e.clientY - drag.py);
    if (!drag.on) {
      if (Math.hypot(dx, dy) <= 3) return;
      drag.on = true;
      // Off the chart it keeps the size it has on screen, or a conversation would grow over the page as messages arrive.
      if (dock.x === null) {
        if (dock.w) dock.w = Math.round(box.width);
        if (dock.h || (e.currentTarget as HTMLElement).querySelector('.thread')) dock.h = Math.round(box.height);
      }
    }
    if (part !== 'size') return void Object.assign(dock, { x: Math.round(clamp(box.left + dx, vw - box.width)), y: Math.round(clamp(box.top + dy, vh - box.height)) });
    const free = dock.x !== null;
    dock.w = Math.max(280, Math.min(Math.round(box.width) - dx, free ? box.right : Infinity));
    dock.h = Math.max(180, Math.min(Math.round(box.height) + dy, free ? vh - box.top : Infinity));
    if (free) dock.x = Math.round(box.right - dock.w);
  }
  function drop(e: PointerEvent) {
    if (drag?.id !== e.pointerId) return;
    if (drag.on) keep();
    [drag, held] = [null, false];
  }
  function close(e: MouseEvent) {
    ui.panelTab = 'trade';
    // By key, back to the button that opened it.
    if (!e.detail) document.querySelector<HTMLElement>('[data-testid=chart-copilot]')?.focus();
  }
  const reset = () => part === 'size' ? keep({ w: 0, h: 0 }) : part === 'title' && keep({ x: null, y: 0 });
</script>

<svelte:window bind:innerWidth={vw} bind:innerHeight={vh} />

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<aside class="copilot" class:free={x !== null} class:held data-testid="copilot-dock" aria-label="AI co-pilot" bind:offsetWidth={w} bind:offsetHeight={h}
  style:--copilot-top="{top}px" style:--cw={dock.w ? `${dock.w}px` : null} style:--ch={dock.h ? `${dock.h}px` : null} style:left={x === null ? null : `${x}px`} style:top={x === null ? null : `${y}px`}
  onpointerdown={grab} onpointermove={move} onpointerup={drop} onpointercancel={drop} ondblclick={reset}>
  <AiPanel />
  <button class="x" data-testid="ai-close" aria-label="Close the co-pilot" title="Close" onclick={close}>✕</button>
  <span class="copilot-grip" data-testid="copilot-grip" role="presentation" title="Drag to resize, double-click to reset"></span>
</aside>

<style>
  /* Under the chart's legend, or over it when the chart is too short for both. */
  .copilot { position: absolute; grid-area: 2 / 2 / 3 / 3; z-index: 1; --at: max(8px, min(var(--copilot-top), 100% - 200px)); top: var(--at); right: calc(var(--axis-w, 0px) + 8px); max-height: calc(100% - var(--at) - 8px); width: min(var(--cw, 340px), calc(100% - var(--axis-w, 0px) - 16px)); height: var(--ch, auto); display: flex; flex-direction: column; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); }
  .copilot.free { position: fixed; z-index: 9; right: auto; max-height: 100dvh; width: min(var(--cw, 340px), 100vw); box-shadow: var(--menu-shadow); }
  .x { position: absolute; z-index: 1; top: 10px; right: 8px; padding: 2px 8px; background: var(--panel); color: var(--dim); font-size: calc(var(--fs) * 1.15); line-height: 1.3; }
  .x:hover { color: var(--bright); }
  .copilot:has(> :global(.ai:not(.paired))) .x { top: 16px; right: 16px; }
  @media (pointer: coarse) { .x::after { content: ''; position: absolute; inset: -8px; } }
  .held, .held :global(*) { user-select: none; -webkit-user-select: none; }
  .copilot :global(:is(.head, h4)) { cursor: move; touch-action: none; user-select: none; -webkit-user-select: none; }
  .copilot-grip { position: absolute; left: 0; bottom: 0; width: 14px; height: 14px; cursor: nesw-resize; touch-action: none; border-left: 1px solid var(--dim); border-bottom: 1px solid var(--dim); border-bottom-left-radius: var(--radius); opacity: 0.5; }
  .copilot-grip:hover { opacity: 1; }
</style>
