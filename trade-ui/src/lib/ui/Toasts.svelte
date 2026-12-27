<script module lang="ts">
  // Kept over fullscreen, which mounts its own copy of this list.
  const sums = new Map<string, { key: string; n: number; sz: number; usd: number; pnl: number }>();
  const told = new Set<string>();
  const opened = Date.now();
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import { ADL, entrySizeOf, fillEvents, liveFills, netPnl, shownPx, type Fill } from '$lib/account/fills.svelte';
  import { fillProgress, lostOrders, openOrders, type Lost } from '$lib/account/orders.svelte';
  import { dexOf, isSpot, meta, nameOf } from '$lib/market/meta.svelte';
  import { positionsOn } from '$lib/orders/execute';
  import { entryOf, ledger, notFound, unsettled } from '$lib/exchange/ledger.svelte';
  import { onAccount, session } from '$lib/session/session.svelte';
  import { fmtPx, fmtSz, fmtUsd } from '$lib/util/format';
  import { sideOf, toast, toasts } from './toast.svelte';
  import Sided from './Sided.svelte';

  /** Something Hyperliquid did on its own stays until dismissed; more of the same while it shows adds to it. */
  function add(what: string, id: number, sz: number, usd = 0, pnl = 0) {
    const kind = `${session.master}:${what}`, had = sums.get(kind);
    const s = had && toasts.list.some((t) => t.key === had.key) ? had : { key: `${kind}:${id}`, n: 0, sz: 0, usd: 0, pnl: 0 };
    sums.set(kind, s);
    return Object.assign(s, { n: s.n + 1, sz: s.sz + sz, usd: s.usd + usd, pnl: s.pnl + pnl });
  }

  const forced = (f: Fill) => f.liquidation || /^Liquidated |Borrow Liquidation$/.test(f.dir) ? 'Liquidated' : f.dir === ADL ? 'Closed by Hyperliquid (auto-deleveraging)' : f.dir === 'Settlement' ? 'Closed by Hyperliquid (market settled)' : '';
  function tellForced(fills: Fill[]) {
    for (const f of session.master ? fills : []) {
      const why = forced(f), id = `${f.coin}:${f.tid}:${f.oid}`;
      if (!why || told.has(id)) continue;
      told.add(id);
      const s = add(`${why}:${f.coin}:${f.side}`, f.tid, f.sz, f.sz * shownPx(f), netPnl(f));
      const decimals = meta.byName.get(f.coin)?.szDecimals;
      toast.order(s.key, `${why}${onAccount()}: ${nameOf(f.coin)} ${f.side === 'A' ? 'long' : 'short'} ${fmtSz(s.sz, decimals)} @ ${fmtPx(s.usd / s.sz, decimals, isSpot(f.coin))} · PnL ${fmtUsd(s.pnl)}`, sideOf(f.side === 'B'), true);
    }
  }
  // Every fill since the page opened, not only live ones: a locked phone gets its liquidation back in a snapshot.
  onMount(() => fillEvents.on((fills) => tellForced(fills.filter((f) => f.time > opened))));

  /** A stop or target can leave size over only because the position was smaller, so ask first. */
  async function tellCut(o: Lost) {
    const on = onAccount(), held = await positionsOn([dexOf(o.coin)]).catch(() => null);
    const szi = held?.get(o.coin) ?? 0;
    if (held && !(o.isBuy ? szi < 0 : szi > 0)) return;
    toast.order(`cut:${o.oid}`, `${o.type} part-filled and the rest was cancelled${on}: ${szi ? `${fmtSz(Math.abs(szi), meta.byName.get(o.coin)?.szDecimals)} ` : ''}${nameOf(o.coin)} still open. Check your stop`, sideOf(o.isBuy), true);
  }
  const WHY: [RegExp, string][] = [[/margin/i, 'not enough margin'], [/openInterest/i, 'open-interest cap'], [/SpotBalance/, 'not enough balance'], [/^iocCancel|NoLiquidity/, 'nothing to trade against']];
  onMount(() => lostOrders.on((orders) => {
    for (const o of session.master ? orders : []) {
      // A batch still being confirmed names it in its own toast.
      const group = o.cloid && entryOf(o.cloid)?.group;
      if (group && ledger.entries.some((e) => e.group === group && (unsettled(e) || notFound(e)))) continue;
      if (o.status === 'filled') {
        void tellCut(o);
        continue;
      }
      const why = WHY.find(([re]) => re.test(o.status))?.[1] ?? o.status;
      const s = add(`${o.type}:${o.coin}:${o.isBuy}:${why}`, o.oid, o.sz);
      const side = sideOf(o.isBuy), type = o.type === 'Limit' ? '' : `${o.type} `;
      toast.order(s.key, `${s.n > 1 ? `${s.n} orders` : 'Order'} cancelled by Hyperliquid${onAccount()}: ${type}${side} ${s.sz > 0 ? `${fmtSz(s.sz, meta.byName.get(o.coin)?.szDecimals)} ${nameOf(o.coin)}` : `${nameOf(o.coin)}, whole position`} · ${why}`, side, true);
    }
  }));

  onMount(() => liveFills.on((fills) => {
    tellForced(fills);
    if (!session.master || document.visibilityState !== 'visible') return;
    const entries = new Map<string, { fill: Fill; sz: number; value: number }>();
    for (const fill of fills) {
      const sz = entrySizeOf(fill);
      if (!(sz > 0 && fill.px > 0)) continue;
      const key = `${fill.coin}:${fill.oid}:${fill.side}`;
      const entry = entries.get(key) ?? { fill, sz: 0, value: 0 };
      entry.sz += sz;
      entry.value += sz * fill.px;
      entries.set(key, entry);
    }
    for (const { fill, sz, value } of entries.values()) {
      const side = fill.side === 'B' ? 'buy' : 'sell';
      const decimals = meta.byName.get(fill.coin)?.szDecimals;
      const progress = fillProgress(fill);
      const status = progress?.partial ? 'Partially filled' : 'Filled';
      const waits = progress?.partial && progress.working && openOrders.list.some((o) => o.oid === fill.oid && (o.tp || o.sl)) ? '. Its TP/SL start once it fills whole' : '';
      const remaining = progress?.partial ? ` · ${fmtSz(progress.remaining, decimals)} ${progress.working ? 'remaining' : 'unfilled'}` : '';
      toast.info(`${status} ${side} ${fmtSz(sz, decimals)} ${nameOf(fill.coin)} @ ${fmtPx(value / sz, decimals, isSpot(fill.coin))}${remaining}${waits}`, side);
    }
  }));
</script>

<div class="toasts" aria-live="polite">
  {#each toasts.list as t (t.id)}
    <div class="toast {t.kind}" class:stays={t.stays} data-testid="toast">
      <span class="text" id="toast-message-{t.id}"><Sided text={t.text} side={t.side} />{#if t.action}{@const a = t.action}<button class="action" data-testid="toast-action" onclick={() => (toast.dismiss(t.id), a.run())}>{a.label}</button>{/if}</span>
      <button class="dismiss" data-testid="toast-dismiss" aria-label="Dismiss notification" aria-describedby="toast-message-{t.id}" onclick={(e) => (e.currentTarget.blur(), toast.dismiss(t.id))}><svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg></button>
    </div>
  {/each}
</div>

<style>
  .toasts { position: fixed; top: var(--toast-top, auto); right: 12px; bottom: var(--toast-bottom, 32px); display: flex; flex-direction: column; justify-content: flex-end; justify-content: safe flex-end; gap: 4px; z-index: 30; pointer-events: none; max-width: min(420px, calc(100vw - 24px)); }
  .toast { display: flex; align-items: flex-start; gap: 6px; background: var(--surface); color: var(--bright); font-weight: 600; border: 1px solid color-mix(in srgb, var(--dim) 30%, var(--line)); border-radius: var(--radius); box-shadow: 0 4px 16px #0003; padding: 6px 10px; font-size: var(--fs); font-family: var(--mono); font-variant-ligatures: none; overflow-wrap: anywhere; }
  /* A click on one that stays is meant for it, not for the button it hides. */
  .stays { pointer-events: auto; }
  .text { flex: 1; align-self: center; min-width: 0; }
  .toast button { pointer-events: auto; background: none; font-weight: 600; }
  .action { margin-left: 10px; padding: 1px 8px; border: 1px solid var(--line); color: var(--accent); }
  .dismiss { flex: none; display: grid; place-items: center; min-width: 24px; min-height: 24px; padding: 0; border: 0; color: var(--dim); }
  .dismiss:hover { color: var(--bright); }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .toasts { top: calc(8px + env(safe-area-inset-top)); right: calc(8px + env(safe-area-inset-right)); bottom: auto; justify-content: flex-start; max-width: min(360px, calc(100vw - 16px - env(safe-area-inset-left) - env(safe-area-inset-right))); max-height: calc(100dvh - 16px - env(safe-area-inset-top) - env(safe-area-inset-bottom)); overflow-y: auto; overscroll-behavior: contain; }
    .dismiss { min-width: 32px; min-height: 32px; }
  }
  @media (pointer: coarse) and (max-height: 500px) {
    .toasts { max-width: calc(100vw - 16px - env(safe-area-inset-left) - env(safe-area-inset-right)); }
  }
  .error { border-color: color-mix(in srgb, var(--warn) 40%, var(--line)); }
</style>
