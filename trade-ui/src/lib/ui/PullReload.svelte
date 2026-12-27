<script lang="ts">
  import { onMount } from 'svelte';
  import { menus } from './order/Menu.svelte';
  import { ui } from './state.svelte';
  import { openDialog, phone } from './touch';

  /** `busy`: a reload is under way. */
  let { reload, busy }: { reload: () => void; busy: boolean } = $props();
  const SLOP = 12, FULL = 90, STAY = 200;
  let pulled = $state(0), ready = $state(false);

  onMount(() => {
    let from: { x: number; y: number; on: Element; scrollers: Element[] } | null = null;
    let covered = false;
    const atTop = (scrollers: Element[]) => scrollers.every((el) => el.scrollTop <= 0);
    const blocked = () => busy || !!ui.overlay || ui.chartFull || menus.open > 0 || !!openDialog() || document.documentElement.hasAttribute('data-keyboard');
    // A menu closes on the press itself, before the touch starts.
    const press = () => (covered = blocked());
    // A quick flick reaches the distance too, so the finger has to stay past it; a still one sends no moves, so a timer tells.
    let arming: ReturnType<typeof setTimeout> | undefined;
    const disarm = () => {
      clearTimeout(arming);
      arming = undefined;
      ready = false;
    };
    const end = () => {
      disarm();
      from?.on.removeEventListener('touchmove', move as EventListener);
      from?.on.removeEventListener('touchend', release);
      from?.on.removeEventListener('touchcancel', end);
      from = null;
      pulled = 0;
    };
    const start = (e: TouchEvent) => {
      end();
      const on = e.target;
      if (!phone.current || covered || blocked() || e.touches.length !== 1 || !(on instanceof Element) || !on.closest('.app') || on.closest('.chart, [role=slider]')) return;
      const scrollers: Element[] = [];
      for (let el: Element | null = on; el; el = el.parentElement) scrollers.push(el);
      if (!atTop(scrollers)) return;
      from = { x: e.touches[0].clientX, y: e.touches[0].clientY, on, scrollers };
      // On the element itself: a row that leaves the page mid-pull still gets its touch, but the document no longer does.
      on.addEventListener('touchmove', move as EventListener, { passive: true });
      on.addEventListener('touchend', release);
      on.addEventListener('touchcancel', end);
    };
    const move = (e: TouchEvent) => {
      if (!from) return;
      const dx = Math.abs(e.touches[0].clientX - from.x), dy = e.touches[0].clientY - from.y;
      if (e.touches.length !== 1 || !atTop(from.scrollers) || (!pulled && (dy < -SLOP || (dx > SLOP && dx > dy)))) return end();
      pulled = dy > SLOP ? dy : 0;
      if (pulled < FULL) disarm();
      else arming ??= setTimeout(() => (ready = true), STAY);
    };
    const release = () => {
      const go = from && ready;
      end();
      if (go) reload();
    };
    addEventListener('pointerdown', press, { capture: true });
    document.addEventListener('touchstart', start, { passive: true });
    return () => {
      end();
      removeEventListener('pointerdown', press, { capture: true });
      document.removeEventListener('touchstart', start);
    };
  });
</script>

{#if busy || pulled}
  <div class="pull" class:ready class:busy role="status" data-testid="pull-reload" style:--at={busy ? 1 : Math.min(1, pulled / FULL)}><span>{busy ? '⟳' : '↓'}</span>{busy ? 'Reloading…' : ready ? 'Release to reload' : 'Pull to reload'}</div>
{/if}

<style>
  .pull { position: fixed; z-index: 60; top: calc(env(safe-area-inset-top) + 8px); left: 50%; display: flex; align-items: center; gap: 8px; padding: 8px 14px; border: 1px solid var(--line); border-radius: 999px; background: var(--panel); color: var(--dim); white-space: nowrap; pointer-events: none; opacity: calc(0.3 + 0.7 * var(--at)); transform: translate(-50%, calc((var(--at) - 1) * 24px)); }
  .pull.ready { color: var(--accent); }
  span { transition: transform 0.15s; }
  .ready span { transform: rotate(180deg); }
  .busy span { animation: turn 1s linear infinite; }
  @keyframes turn { to { transform: rotate(360deg); } }
</style>
