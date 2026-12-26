<script lang="ts">
  import { heldFocus, isTouch, pressedOn } from '$lib/ui/touch';
  import { untrack } from 'svelte';
  import { inventory, positionOf } from '$lib/account/inventory.svelte';
  import { assetData } from '$lib/account/assetData.svelte';
  import { asset, dexOf, maintenance, quoteOf } from '$lib/market/meta.svelte';
  import { market } from '$lib/market/market.svelte';
  import { socket } from '$lib/transport/ws.svelte';
  import { viewAddress } from '$lib/session/session.svelte';
  import { adjustMargin } from '$lib/orders/execute';
  import { cutDecimals, grouping } from '$lib/signing/wire';
  import { fmtPx, fmtUsd } from '$lib/util/format';
  import { closer, enter } from '$lib/ui/state.svelte';
  import Coin from '../Coin.svelte';

  const opened = performance.now();
  const hold = (e: MouseEvent) => heldFocus(e, opened);
  const STRICT = 'Strict isolated: margin cannot be removed, it is released as the position closes.';
  const props: { coin: string } = $props();
  const coin = untrack(() => props.coin);
  const a = asset(coin);
  const strict = a.marginMode === 'strictIsolated';
  const p = $derived(positionOf(coin));
  let tab = $state<'add' | 'remove'>('add');
  let amount = $state('');
  let all = $state(false);
  let busy = $state(false);
  let own = $state<number[] | null>(null);

  const close = closer();
  $effect(() => {
    if (p && p.szi !== 0 && p.leverage.type === 'isolated') return;
    if (!busy) enter.held = true;
    close();
  });
  // The page's own activeAssetData feed covers only the selected coin.
  $effect(() => {
    const user = viewAddress();
    if (!user || coin === market.coin) return;
    return socket.subscribe({ type: 'activeAssetData', user, coin }, (d) => void (Array.isArray(d?.availableToTrade) && (own = d.availableToTrade.map(Number))));
  });

  const group = grouping();
  const cut = (t: string) => cutDecimals(t, 2);
  function typed(e: Event & { currentTarget: HTMLInputElement }) {
    const el = e.currentTarget;
    const plain = cut(el.value), at = cut(el.value.slice(0, el.selectionStart ?? el.value.length)).length;
    amount = group(text, el.value, cut);
    all = false;
    if (el.value === amount) return;
    el.value = amount;
    const caret = amount === plain ? at : amount.length;
    el.setSelectionRange(caret, caret);
  }
  const cents = (x: number) => Math.max(0, Math.floor(x * 100 + 1e-6) / 100);
  const side = $derived(p && p.szi > 0 ? 0 : 1);
  // On a standard account a transfer must also leave its dex 10% of the value of its positions, which `withdrawable` counts and Available does not.
  const room = $derived(['default', 'disabled'].includes(inventory.abstraction) ? (inventory.dexStates.find((s) => s.dex === dexOf(coin))?.withdrawable ?? Infinity) : Infinity);
  const free = $derived(coin === assetData.coin ? assetData.availableToTrade[side] : (own?.[side] ?? null));
  const avail = $derived(free === null ? null : Math.min(free, room));
  // HL's transfer requirement: the position keeps max(initial margin, 10% of its value).
  const keep = $derived(p ? Math.max(p.positionValue / p.leverage.value, 0.1 * p.positionValue) : 0);
  const max = $derived(tab === 'add' ? (avail === null ? null : cents(avail)) : cents((p?.marginUsed ?? 0) - keep));
  // Max follows the price until a key is typed.
  const text = $derived(all && max !== null ? max.toFixed(2) : amount);
  const n = $derived(Number(text));
  const next = $derived(n > 0 && p ? p.marginUsed + (tab === 'add' ? n : -n) : null);
  const error = $derived(
    tab === 'remove' && strict ? STRICT : max === null ? 'Available to trade not loaded yet.' : n > max ? `More than the max ${fmtUsd(max)}.` : ''
  );
  const liq = $derived.by(() => {
    if (!p) return null;
    const delta = n > 0 ? (tab === 'add' ? n : -n) : 0;
    const { rate, deduction } = maintenance(a, p.positionValue);
    const s = Math.sign(p.szi);
    // Isolated liq: margin + szi × (px − mark) = |szi| × px × rate − deduction, so each $ moves it by 1 / (|szi| × (side − rate)).
    const perPx = Math.abs(p.szi) * (s - rate);
    // HL reports none for a long whose margin covers it (at or below zero here), and removing margin can create one.
    return (p.liqPx || (s * p.positionValue - p.marginUsed - deduction) / perPx) - delta / perPx;
  });
  const px = (x: number | null) => (x && x > 0 ? fmtPx(x, a.szDecimals) : '—');
  const dist = (x: number | null) => (p && x && x > 0 && p.szi ? `${((Math.abs(x - p.positionValue / Math.abs(p.szi)) / (p.positionValue / Math.abs(p.szi))) * 100).toFixed(2)}%` : '—');

  function pick(e: MouseEvent, t: 'add' | 'remove') {
    (e.currentTarget as HTMLElement).blur();
    tab = t;
    amount = '';
    all = false;
  }
  async function confirm(e: MouseEvent) {
    (e.currentTarget as HTMLElement).blur();
    if (!p) return;
    busy = true;
    try {
      await adjustMargin(coin, p.szi > 0, tab === 'add' ? n : -n);
      close();
    } catch {
      busy = false;
    }
  }
</script>

<div class="scrim" role="presentation" onmousedown={hold} onclick={(e) => pressedOn(e, opened) && close()}></div>
<div class="modal" role="dialog" tabindex="-1" onmousedown={hold} data-sheet aria-label="Adjust Margin" data-testid="margin-adjust-modal" {@attach (el: HTMLElement) => (isTouch() ? el : (el.querySelector('input') ?? el)).focus()}>
  <button class="x" aria-label="Close" onclick={close}>✕</button>
  <h3 title="Decrease the chance of liquidation by adding margin, or remove excess margin to use elsewhere.">Adjust Margin <span class="dim"><Coin {coin} quote={dexOf(coin) ? quoteOf(coin) : 'USD'} /></span></h3>
  <div class="tabs">
    <button aria-pressed={tab === 'add'} data-testid="margin-tab-add" onclick={(e) => pick(e, 'add')}>Add</button>
    <button aria-pressed={tab === 'remove'} data-testid="margin-tab-remove" disabled={strict} title={strict ? STRICT : undefined} onclick={(e) => pick(e, 'remove')}>Remove</button>
  </div>
  {#if strict}<p class="dim" data-testid="margin-strict-note">{STRICT}</p>{/if}
  <label class="ui-field box">
    <input inputmode="decimal" autocomplete="off" placeholder="Amount" aria-label="amount" data-testid="margin-amount" value={text} onfocus={() => all && ((amount = text), (all = false))} oninput={typed} />
    <span class="dim">USDC</span>
    <button class="max" data-testid="margin-max" disabled={max === null} onclick={(e) => (e.currentTarget.blur(), (amount = max!.toFixed(2)), (all = true))}>Max</button>
  </label>
  <div class="rows">
    <div><span>Margin</span><span><span data-testid="margin-current">{fmtUsd(p?.marginUsed ?? NaN)}</span>{#if next !== null} → <span class:up={tab === 'add'} class:down={tab === 'remove'} data-testid="margin-next">{fmtUsd(next)}</span>{/if}</span></div>
    <div><span>Liq. price</span><span data-testid="margin-liq">{px(p?.liqPx ?? null)} → {px(liq)}</span></div>
    <div><span title="How far the mark price is from the liquidation price">Liq. distance</span><span data-testid="margin-liq-dist">{dist(p?.liqPx ?? null)} → {dist(liq)}</span></div>
    <div>
      <span title={tab === 'add' ? 'What is free to move into this position' : 'Margin less max(value ÷ leverage, 10% of value), which HL keeps in the position'}>
        Max {tab === 'add' ? 'to add' : 'to remove'}
      </span>
      <span data-testid="margin-max-value">{max === null ? '—' : fmtUsd(max)}</span>
    </div>
  </div>
  {#if error}<p class="err" data-testid="margin-adjust-error">{error}</p>{/if}
  <button class="confirm" data-testid="margin-adjust-confirm" aria-keyshortcuts="Enter" title="Enter to confirm" data-confirm-error={busy ? 'Submission in progress.' : error || 'Enter a positive margin amount to confirm.'} disabled={busy || !!error || !(Math.round(n * 1e6) > 0)} onclick={confirm}>{busy ? '…' : 'Confirm'}</button>
</div>

<style>
  .scrim { position: fixed; inset: 0; background: #000b; z-index: 20; }
  .modal {
    position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); z-index: 21; outline: none;
    width: min(440px, calc(100vw - 32px)); padding: 16px; display: flex; flex-direction: column; gap: 10px;
    background: var(--panel); border: 1px solid var(--surface); border-radius: var(--radius);
  }
  .x { position: absolute; top: 14px; right: 14px; padding: 4px; background: none; color: var(--dim); font-size: var(--fs); line-height: 1; }
  .x:hover { color: var(--bright); }
  h3 { margin: 0; font-size: calc(var(--fs) * 1.167); font-weight: 400; color: var(--bright); }
  h3 .dim { font-size: var(--fs); }
  p { margin: 0; text-align: center; }
  .err { color: var(--sell); }
  .tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 3px; border-radius: var(--radius); background: var(--surface); }
  .tabs button { background: none; color: var(--dim); border-radius: var(--radius); padding: 6px; }
  .tabs button[aria-pressed='true'] { background: var(--panel); color: var(--bright); }
  .tabs button:disabled { opacity: 0.45; cursor: not-allowed; }
  .box { display: flex; align-items: center; gap: 8px; height: var(--ctl); padding: 0 10px; }
  .box input { flex: 1; min-width: 0; padding: 0; border: 0; outline: none; background: none; color: var(--bright); font-variant-numeric: tabular-nums; }
  .max { background: none; color: var(--accent); padding: 0 2px; }
  .up { color: var(--buy); }
  .down { color: var(--sell); }
  .rows { display: flex; flex-direction: column; gap: 4px; color: var(--dim); }
  .rows div > :last-child { color: var(--text); }
  .rows div { display: flex; justify-content: space-between; gap: 12px; font-variant-numeric: tabular-nums; }
  .confirm { height: var(--ctl); border-radius: var(--radius); background: var(--accent); color: var(--bg); }
</style>
