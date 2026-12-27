<script lang="ts">
  import { act, type Suggestion } from '$lib/agent/agent.svelte';
  import { nameOf, symOf } from '$lib/market/meta.svelte';
  import { fillTicket, unusable } from '$lib/orders/fillTicket';
  import { toast } from '$lib/ui/toast.svelte';
  import { pressedOn } from '$lib/ui/touch';
  import { fmtSz } from '$lib/util/format';
  import { detail, refers } from './AiMessage.svelte';

  let { s, now, flat = false }: { s: Suggestion; now: number; flat?: boolean } = $props();
  const levels = $derived([s.px, s.tp, s.sl]);

  async function useSuggestion(s: Suggestion) {
    if (unusable(s.coin)) return;
    if (s.expires <= Date.now()) return void toast.error('This suggestion has expired');
    await fillTicket(s);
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
  <div class="top">
  <p class="line" class:hit={refers(levels)} data-testid="ai-card-line">
    <b class:buy={s.side === 'buy'} class:sell={s.side === 'sell'}>{s.side.toUpperCase()} {nameOf(s.coin)}</b> · {terms}
  </p>
    {#if long || open}<button class="more" data-testid="ai-more" onclick={tap(() => (open = !open))}>{open ? 'less' : 'more'}</button>{/if}
  </div>
  <p class="reason" class:open bind:this={reason} data-testid="ai-reason" title="A short summary the AI chose to publish, not its private reasoning">{s.reason}</p>
  <p class="meta dim"><span data-testid="ai-confidence">{Math.round(s.confidence * 100)}%</span> · <span data-testid="ai-age">{age}</span></p>
  <div class="actions">
    <button class="use" data-testid="ai-use" disabled={!!blocked} title={blocked || 'Fill the order form with this; nothing is sent'} onclick={(e) => pressedOn(e) && tap(() => useSuggestion(s))(e)}>Use</button>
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
  .top { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
  .more { flex: none; padding: 0; background: none; color: var(--accent); }
  .meta { font-size: max(8px, calc(var(--fs) * 0.917)); }
  .actions { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
  .actions button { height: calc(var(--fs) * 2.5); border-radius: var(--radius); color: var(--bright); }
  .actions .use { background: var(--accent); color: var(--bg); }
  .actions .use:disabled { background: var(--surface); color: var(--dim); }
</style>
