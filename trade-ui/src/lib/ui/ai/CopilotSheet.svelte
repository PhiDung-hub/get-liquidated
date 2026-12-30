<script lang="ts">
  import { agent } from '$lib/agent/agent.svelte';
  import { ui } from '$lib/ui/state.svelte';
  import { pressedOn } from '$lib/ui/touch';
  import AiPanel from './AiPanel.svelte';

  const opened = performance.now();
  const close = () => (ui.overlay = null);
</script>

<div class="scrim" role="presentation" onclick={(e) => pressedOn(e, opened) && close()}></div>
<div class="modal" class:paired={!!agent.address} role="dialog" aria-modal="true" aria-label="AI co-pilot" tabindex="-1" data-sheet="" data-testid="copilot-sheet" {@attach (el) => el.focus()}>
  <header></header>
  <AiPanel />
  <button class="x" data-testid="ai-close" aria-label="Close the co-pilot" onclick={close}>✕</button>
</div>

<style>
  .scrim { position: fixed; inset: 0; z-index: 20; background: #0008; }
  .modal { position: fixed; z-index: 21; display: flex; flex-direction: column; background: var(--panel); border: 1px solid var(--surface); border-radius: var(--radius); outline: none; }
  /* One height for a conversation, so it does not jump as messages arrive; the thread inside it scrolls. */
  .modal.paired { height: 75dvh; }
  .modal :global(.ai) { padding: 4px 0 0; }
  .modal :global(.head) { padding-right: 44px; }
  .x { position: absolute; z-index: 1; top: 12px; right: 8px; background: none; color: var(--dim); }
</style>
