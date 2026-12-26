<script lang="ts" generics="T">
  import type { Sorter } from './tables.svelte';

  /** The table's sortable headings on a phone: those in `keys`, then a sort picked on the wide table that is not among them. */
  const { sorter, name, keys }: { sorter: Sorter<T>; name: string; keys: string[] } = $props();
  const shown = $derived([...new Set([...keys, sorter.key])].flatMap((k) => sorter.columns.find((c) => c.key === k) ?? []));
</script>

<div class="card-sort" role="group" aria-label="Sort {name}" data-testid="{name}-sort">
  {#each shown as c (c.key)}
    {@const on = sorter.key === c.key}
    {@const label = c.label.split(' (')[0]}
    <button class:on aria-pressed={on} aria-label={on ? `${label}, ${sorter.desc ? 'descending' : 'ascending'}` : label} onclick={(e) => (sorter.toggle(c.key), e.detail && e.currentTarget.blur())}>{label}{on ? (sorter.desc ? ' ↓' : ' ↑') : ''}</button>
  {/each}
</div>

<style>
  .card-sort { display: flex; flex-wrap: wrap; justify-content: space-between; padding: 0 12px; border-bottom: 1px solid var(--line); font-size: max(8px, min(calc(var(--fs) * 0.917), 4.1vw)); }
  button { min-height: 32px; padding: 0 2px; background: none; color: var(--dim); font: inherit; white-space: nowrap; }
  .card-sort:not(:has(:nth-child(3))) { justify-content: flex-end; column-gap: 20px; }
  .on { color: var(--accent); font-weight: 600; }
</style>
