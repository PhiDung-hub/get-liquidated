<script lang="ts" generics="T">
  import type { Sorter } from './tables.svelte';
  const { sorter, columns = sorter.columns }: { sorter: Sorter<T>; columns?: Sorter<T>['columns'] } = $props();
</script>

{#each columns as c (c.key)}
  {#if c.fixed}<th title={c.title}>{c.label}</th>{:else}
  {@const on = sorter.key === c.key}
  <th aria-sort={on ? (sorter.desc ? 'descending' : 'ascending') : 'none'} title={c.title}>
    <button class="sort" class:on onclick={(e) => (e.detail && e.currentTarget.blur(), sorter.toggle(c.key))}>{c.label}<span aria-hidden="true">{on ? (sorter.desc ? ' ↓' : ' ↑') : ''}</span></button>
  </th>
  {/if}
{/each}

<style>
  .sort { background: none; color: inherit; font: inherit; padding: 0; white-space: nowrap; }
  .sort:hover, .sort.on { color: var(--bright); }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) { .sort { min-height: 32px; } }
</style>
