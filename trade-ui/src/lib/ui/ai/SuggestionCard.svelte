<script lang="ts">
  import { tick } from 'svelte';
  import { act, type Suggestion } from '$lib/agent/agent.svelte';
  import { selectCoin } from '$lib/market/market.svelte';
  import { kindOf, listed, listState, meta, nameOf, symOf } from '$lib/market/meta.svelte';
  import { cutPx, roundSz } from '$lib/signing/wire';
  import { persist, settings } from '$lib/settings/settings.svelte';
  import { autoPx, ticket } from '$lib/orders/ticket.svelte';
  import { toast } from '$lib/ui/toast.svelte';
  import { inZen } from '$lib/ui/zen';
  import { fmtSz } from '$lib/util/format';
  import { detail, refers } from './AiMessage.svelte';

  let { s, now, flat = false }: { s: Suggestion; now: number; flat?: boolean } = $props();
  const levels = $derived([s.px, s.tp, s.sl]);

  function unusable(coin: string): string {
    if (meta.byName.get(coin)?.isDelisted) return `${coin} is delisted`;
    if (listed(coin)) return '';
    if (!meta.loaded) return 'The market list has not loaded yet';
    const k = kindOf(coin), s = listState(k);
    if (k !== 'perp' && s !== 'on') return `${coin} needs ${k === 'hip3' ? 'HIP-3' : 'spot'} markets, which are ${s === 'off' ? 'off' : 'still loading'}`;
    return `${coin} is not a listed market`;
  }

  const text = (n: number | null) => (n === null ? '' : String(n));

  async function useSuggestion(s: Suggestion) {
    if (unusable(s.coin)) return;
    if (s.expires <= Date.now()) return void toast.error('This suggestion has expired');
    selectCoin(s.coin);
    // The order panel clears typed prices on a coin switch; that runs on this tick, so the ticket is filled after it.
    await tick();
    const tpsl = s.tp !== null || s.sl !== null;
    const a = meta.byName.get(s.coin), px = (n: number | null) => cutPx(text(n), a);
    const size = s.unit === 'coin' ? roundSz(s.size, a?.szDecimals ?? 8) : Math.floor(s.size * 100) / 100;
    Object.assign(ticket, { kind: s.kind, isBuy: s.side === 'buy', ...(s.px !== null && { px: px(s.px) }), size, unit: s.unit, reduceOnly: false, tpsl, tp: px(s.tp), sl: px(s.sl) });
    if (s.px !== null) autoPx.text = '';
    if (s.kind === 'limit') ticket.tif = 'Gtc';
    settings.panel.sizeUnit = s.unit;
    settings.display.minimized.trade = false;
    if (inZen()) settings.display.zenOpen.order = true;
    persist();
    await act(s.id, 'used');
  }

  const n = (x: number | null) => fmtSz(x ?? NaN);
  const terms = $derived(
    [
      s.kind === 'limit' ? `Limit ${n(s.px)}` : 'Market',
      s.unit === 'usd' ? `$${n(s.size)}` : `${n(s.size)} ${symOf(s.coin)}`,
      s.tp !== null && `TP ${n(s.tp)}`,
      s.sl !== null && `SL ${n(s.sl)}`
    ].filter(Boolean).join(' · ')
  );
  const blocked = $derived(unusable(s.coin));
  const age = $derived.by(() => {
    const m = Math.floor((now - s.created) / 60_000);
    return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
  });

  let reason: HTMLElement;
  let open = $state(false);
  let long = $state(false);
  $effect(() => {
    void s.reason;
    const measure = () => (long = reason.scrollHeight > reason.clientHeight + 1);
    const watch = new ResizeObserver(measure);
    watch.observe(reason);
    return () => watch.disconnect();
  });
  const tap = (f: () => unknown) => (e: MouseEvent) => {
    (e.currentTarget as HTMLElement).blur();
    void f();
  };
</script>

<article class="card" class:flat data-testid="ai-card" data-id={s.id} {@attach detail(() => levels)}>
  <p class="line" class:hit={refers(levels)} data-testid="ai-card-line">
    <b class:buy={s.side === 'buy'} class:sell={s.side === 'sell'}>{s.side.toUpperCase()} {nameOf(s.coin)}</b> · {terms}
  </p>
  <p class="reason ai-why" class:open bind:this={reason} data-testid="ai-reason" title="A short summary the AI chose to publish, not its private reasoning">{s.reason}</p>
  {#if long || open}
    <button class="more" data-testid="ai-more" onclick={tap(() => (open = !open))}>{open ? 'less' : 'more'}</button>
  {/if}
  <p class="meta dim"><span data-testid="ai-confidence">{Math.round(s.confidence * 100)}%</span> · <span data-testid="ai-age">{age}</span></p>
  <div class="actions">
    <button class="use" data-testid="ai-use" disabled={!!blocked} title={blocked || 'Fill the order form with this; nothing is sent'} onclick={tap(() => useSuggestion(s))}>Use</button>
    <button data-testid="ai-dismiss" onclick={tap(() => act(s.id, 'dismissed'))}>Dismiss</button>
    <button data-testid="ai-later" onclick={tap(() => act(s.id, 'later'))}>Later</button>
  </div>
</article>

<style>
  .card { display: flex; flex-direction: column; gap: 6px; padding: 10px; border: 1px solid var(--surface); border-radius: var(--radius); }
  .card.flat { align-self: stretch; padding: 0; border: 0; background: none; }
  p { margin: 0; }
  .line { color: var(--bright); overflow-wrap: anywhere; }
  .line.hit { color: var(--accent); }
  .line b { font-weight: 600; }
  .reason { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; line-clamp: 4; overflow: hidden; white-space: pre-wrap; overflow-wrap: anywhere; }
  .reason.open { -webkit-line-clamp: unset; line-clamp: unset; }
  .more { align-self: flex-start; padding: 0; background: none; color: var(--accent); }
  .meta { font-size: max(8px, calc(var(--fs) * 0.917)); }
  .actions { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
  .actions button { height: calc(var(--fs) * 2.5); border-radius: var(--radius); color: var(--bright); }
  .actions .use { background: var(--accent); color: var(--bg); }
  .actions .use:disabled { background: var(--surface); color: var(--dim); }
</style>
