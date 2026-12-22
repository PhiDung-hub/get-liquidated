<script lang="ts">
  import HyperdashFeed from './HyperdashFeed.svelte';
  import PaymentAccess from './PaymentAccess.svelte';
</script>

<div class="integrations" data-testid="integration-settings">
  <PaymentAccess />
  <p class="intro">Additional market data</p>
  <HyperdashFeed />
</div>

<style>
  .integrations { display: grid; gap: 12px; margin-top: 14px; }
  .intro { margin: 0; color: var(--dim); line-height: 1.5; }
</style>
