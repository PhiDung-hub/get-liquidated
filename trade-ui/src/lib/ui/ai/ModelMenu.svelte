<script lang="ts">
  import { agent, companion, EFFORT_NAMES, MODEL_NAMES, setAnswer } from '$lib/agent/agent.svelte';
  import { menuOpen } from '$lib/ui/order/Menu.svelte';
  import { effortName, modelName } from './AiMessage.svelte';

  /** Which model answers on the chart, and how long it thinks. A getliq without `tune` changes it only from a terminal, so there a pick copies the command. */
  const session = $derived(agent.answerer?.session);
  const model = $derived(companion.tune ? (session?.picked ?? 'default') : (session?.model ?? 'default'));
  const effort = $derived(session?.effort ?? 'default');
  // The exact name once it has run, but not that of a model picked away from since.
  const ran = $derived(session?.ran && (model === 'default' || session.ran.includes(model)) ? session.ran : model);
  const label = $derived([ran === 'default' ? 'Default model' : modelName(ran), effort !== 'default' && effortName(effort)].filter(Boolean).join(' · '));
  const tokens = $derived(session?.tokens ?? 0);
  const groups = $derived([
    { name: 'Model', value: model, options: Object.entries(MODEL_NAMES), pick: (model: string) => setAnswer({ model: model as keyof typeof MODEL_NAMES }) },
    ...(companion.tune ? [{ name: 'Effort', value: effort, options: Object.entries(EFFORT_NAMES), pick: (effort: string) => setAnswer({ effort: effort as keyof typeof EFFORT_NAMES }) }] : [])
  ]);
  let open = $state(false);
  let root = $state<HTMLElement>();
  let copied = $state('');
  const close = () => (open = false);
  async function copy(name: string) {
    try { await navigator.clipboard.writeText(`node "$HOME/.getliq/bin/getliq.mjs" model ${name}`); copied = 'Copied. Run it in a terminal.'; }
    catch { copied = 'Copy failed.'; }
  }
  const chosen = (el: Element) => el.querySelector<HTMLElement>('[aria-checked=true]') ?? el.querySelector<HTMLElement>('[role=radio]');
  /** Keys never reach the hotkeys while the menu is open; arrows move along a row, up and down to what is chosen in the other. */
  function keys(e: KeyboardEvent & { currentTarget: HTMLElement }) {
    e.stopPropagation();
    if (e.key === 'Escape') return void (e.preventDefault(), close(), root?.querySelector('button')?.focus());
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const row = (e.target as Element).closest('[role=radiogroup]');
    if (!row) return chosen(e.currentTarget)?.focus();
    const rows = [...e.currentTarget.querySelectorAll('[role=radiogroup]')], items = [...row.children] as HTMLElement[];
    const next = <T,>(list: T[], at: T) => list[(list.indexOf(at) + step + list.length) % list.length];
    (e.key === 'ArrowDown' || e.key === 'ArrowUp' ? chosen(next(rows, row)) : next(items, e.target as HTMLElement))?.focus();
  }
  /** Over the panel, from its top edge down to the question box. */
  function place(el: HTMLElement) {
    el.style.maxHeight = `${el.getBoundingClientRect().bottom - el.closest('.ai')!.getBoundingClientRect().top - 8}px`;
    chosen(el)?.focus();
    return menuOpen(close);
  }
  const outside = (e: { target: EventTarget | null }) => open && !root?.contains(e.target as Node) && close();
</script>

<svelte:window onpointerdowncapture={outside} onblur={close} />

{#if session}
  <div class="model" bind:this={root} onfocusout={(e) => e.relatedTarget && outside({ target: e.relatedTarget })}>
    <button type="button" class="now" data-testid="ai-model" aria-haspopup="dialog" aria-expanded={open} title={companion.tune ? 'Model and effort of the next answer' : 'Changing it here needs a getliq update.'} onclick={() => ([open, copied] = [!open, ''])}>{label} <span aria-hidden="true">▾</span></button>
    {#if open}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div class="ui-menu" role="dialog" aria-label="Model and effort" tabindex="-1" data-testid="ai-model-menu" onkeydown={keys} {@attach place}>
        {#each groups as g (g.name)}
          <span class="dim">{g.name}</span>
          <div role="radiogroup" aria-label={g.name}>
            {#each g.options as [id, name] (id)}<button type="button" role="radio" aria-checked={id === g.value} tabindex={id === g.value ? 0 : -1} onclick={() => void (companion.tune ? g.pick(id) : copy(id))}>{name}</button>{/each}
          </div>
        {/each}
        {#if copied}<p role="status">{copied}</p>
        {:else}
          {#if tokens > 100_000}<p class="warn" title="Another model or effort first rereads this conversation, which may reach the cost limit. /compact makes it short.">Rereads {Math.round(tokens / 1000)}k tokens</p>{/if}
          {#if effort === 'xhigh'}<p class="warn" title="An answer is stopped after six minutes at this effort.">Up to 6 min</p>{/if}
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .model { min-width: 0; }
  .now { max-width: 100%; padding: 0 4px; overflow: hidden; background: none; color: var(--dim); text-overflow: ellipsis; white-space: nowrap; }
  .now:hover, .now[aria-expanded='true'] { color: var(--bright); }
  .ui-menu { position: absolute; z-index: 6; right: 0; bottom: calc(100% + 4px); left: 0; display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 12px; align-items: baseline; padding: 8px 10px; overflow-y: auto; }
  [role='radiogroup'] { display: flex; flex-wrap: wrap; gap: 0 8px; }
  [role='radio'] { min-height: calc(var(--fs) * 2); padding: 0; background: none; color: var(--dim); }
  [role='radio']:hover { color: var(--bright); }
  [aria-checked='true'], [aria-checked='true']:hover { color: var(--accent); font-weight: 600; }
  p { grid-column: 1 / -1; margin: 0; }
  .warn { color: var(--warn-text); }
</style>
