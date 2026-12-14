<script lang="ts" generics="T">
  import Menu from './order/Menu.svelte';
  import type { Sorter } from './tables.svelte';

  const { sorter, name }: { sorter: Sorter<T>; name: string } = $props();
  const options = $derived(sorter.columns.map(({ key, label }) => ({
    value: key, label: label.split(' (')[0]
  })));
  const current = $derived(options.find(o => o.value === sorter.key)?.label);
</script>

<div class="card-sort">
  <Menu value={sorter.key} text="Sort: {current}" {options} onpick={key => key !== sorter.key && sorter.toggle(key)}
    testid="{name}-sort" ariaLabel="Sort {name} by" dropdown />
  <button aria-label="Sort {name} {sorter.desc ? 'ascending' : 'descending'}" onclick={() => sorter.toggle(sorter.key)}>{sorter.desc ? '↓' : '↑'}</button>
</div>

<style>
  .card-sort { display: flex; align-items: center; color: var(--accent); }
  .card-sort :global(button) { min-height: 28px; font-weight: 600; }
  button { background: none; color: inherit; min-width: 28px; padding: 0; font-size: max(14px, 1em); }
</style>
