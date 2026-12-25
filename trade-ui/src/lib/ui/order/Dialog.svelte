<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';
  import { pressedOn } from '../touch';

  /** An order dialog's card: scrim, ✕, `children`, then Cancel and Confirm. `blocked` says why Confirm is refused; `locked` keeps the card open while its send is out. */
  let { id, sell, busy, locked = busy, blocked, close, confirm, children, ...rest }: {
    id: string; sell: boolean; busy: boolean; locked?: boolean; blocked: string; close: () => void; confirm: () => void; children: Snippet;
  } & HTMLAttributes<HTMLDivElement> = $props();
  const opened = performance.now();
  // The second press of a double click that opened it would take the focus from the field to type in.
  const hold = (e: MouseEvent) => performance.now() - opened < 350 && e.preventDefault();
</script>

<div class="scrim" role="presentation" onmousedown={hold} onclick={(e) => pressedOn(e, opened) && close()}></div>
<div class="modal" role="dialog" tabindex="-1" data-sheet="" data-testid="{id}-modal" onmousedown={hold} {...rest} {@attach (el) => el.focus()}>
  <button class="x" aria-label="Close" disabled={locked} onclick={close}>✕</button>
  {@render children()}
  <div class="actions">
    <button data-testid="{id}-cancel" disabled={locked} onclick={close}>Cancel</button>
    <button class="go" class:sell data-testid="{id}-confirm" aria-keyshortcuts="Enter" title="Enter to confirm" data-confirm-error={blocked} disabled={!!blocked} onclick={(e) => (e.currentTarget.blur(), pressedOn(e, opened) && confirm())}>{busy ? 'Sending…' : 'Confirm'}</button>
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 0; background: #0008; z-index: 20; }
  .modal {
    position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); z-index: 21; outline: none;
    width: min(440px, calc(100vw - 32px)); padding: 24px; display: flex; flex-direction: column; gap: 12px;
    background: var(--panel); border: 1px solid var(--surface); border-radius: var(--radius);
  }
  .x { position: absolute; top: 14px; right: 14px; padding: 4px; background: none; color: var(--dim); font-size: var(--fs); line-height: 1; }
  .x:hover { color: var(--bright); }
  /* The second click of a double click that opened the dialog must not land on what is now under it. */
  .modal > :global(:not(.actions)) { animation: settle 350ms step-end; }
  @keyframes settle { from { pointer-events: none; } }
  .modal > :global(h3) { margin: 0 24px 4px 0; font-size: calc(var(--fs) * 1.333); font-weight: 400; color: var(--bright); }
  .modal :global(p) { margin: 0; }
  .modal :global(.err) { color: var(--sell); }
  .modal :global(.warn) { color: var(--warn); }
  .actions { display: flex; justify-content: flex-end; gap: 8px; }
  .actions button { height: var(--ctl); padding: 0 16px; border-radius: var(--radius); background: var(--surface); color: var(--bright); }
  .actions .go { background: var(--buy); color: var(--bg); }
  .actions .go.sell { background: var(--sell-action); }
  .actions .go:disabled { opacity: 0.45; cursor: not-allowed; }
</style>
