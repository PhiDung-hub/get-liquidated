<script lang="ts">
  import { heldFocus, isTouch, pressedOn } from '$lib/ui/touch';
  import { untrack } from 'svelte';
  import { positionOf } from '$lib/account/inventory.svelte';
  import { feeFor } from '$lib/account/fees.svelte';
  import { isTrailing, openOrders } from '$lib/account/orders.svelte';
  import { asset, quoteOf, symOf } from '$lib/market/meta.svelte';
  import { addPositionExit, moveOrder, plainTrigger } from '$lib/orders/execute';
  import { markOf } from '$lib/orders/size';
  import { fmtPx, fmtNum, fmtSz } from '$lib/util/format';
  import { net } from '$lib/transport/network';
  import { closing } from '$lib/orders/ticket.svelte';
  import { optPx } from '$lib/orders/tpsl';
  import { cutDecimals, cutPx, cutSz, floatToWire, roundPx, roundSz, tickSize } from '$lib/signing/wire';
  import { session, viewAddress } from '$lib/session/session.svelte';
  import { closer, enter, ui } from '../state.svelte';
  import Coin from '../Coin.svelte';
  import Field from './Field.svelte';
  import Menu, { menus } from './Menu.svelte';

  const props: { coin: string; focus: 'TP' | 'SL'; tp?: number; sl?: number } = $props();
  const { coin, focus } = untrack(() => ({ ...props }));
  const initial = untrack(() => positionOf(coin));
  const p = $derived(positionOf(coin));
  const long = (initial?.szi ?? 0) > 0;
  /** The live position while it stays on its side, so fills during the typing are counted. */
  const held = $derived(p && p.szi !== 0 && p.szi > 0 === long ? p : initial);
  const size = $derived(held?.szi ?? 0);
  const entry = $derived(held?.entryPx);
  const owner = untrack(() => viewAddress());
  const network = untrack(() => net.current);
  const t = asset(coin);
  const d = t.szDecimals;
  const exits = () => openOrders.list.filter((o) => o.coin === coin && o.isTrigger && !isTrailing(o) && o.reduceOnly && o.side === (long ? 'A' : 'B'));
  const plain = $derived(plainTrigger(coin));
  const signature = () => JSON.stringify(exits().toSorted((a, b) => a.oid - b.oid));
  const original = untrack(() => signature());
  const existing = untrack(exits);
  const kinds = ['TP', 'SL'] as const;
  const orders = kinds.map((kind) => existing.filter((o) => o.orderType.startsWith('Take') === (kind === 'TP')));
  const start = (given: number | undefined, i: number) => (given ? cutPx(String(given), t) : String(orders[i][0]?.triggerPx ?? ''));
  let tp = $state(untrack(() => start(props.tp, 0)));
  let sl = $state(untrack(() => start(props.sl, 1)));
  const opened = performance.now();
  const hold = (e: MouseEvent) => heldFocus(e, opened);
  type Unit = 'price' | 'percent' | 'amount';
  let units = $state<{ TP: Unit; SL: Unit }>({ TP: 'price', SL: 'price' });
  const inputModes = [{ value: 'price', label: 'Price' }, { value: 'percent', label: 'ROE %' }, { value: 'amount', label: 'PnL' }];
  const leverage = initial?.leverage.value ?? 0;
  const quantity = $derived(Math.abs(size));
  const quote = quoteOf(coin);
  let amount = $state('');
  /** A typed size places or resizes exits for that much of the position; blank keeps whole-position exits and each exit's own size. */
  function sizeOf(): number | null {
    if (!amount.trim()) return null;
    const v = roundSz(Number(amount), d);
    if (!(v > 0)) throw new Error('Invalid size.');
    if (v > quantity) throw new Error(`Size is more than the ${fmtSz(quantity, d)} position.`);
    return v;
  }
  const typedSize = () => { try { return sizeOf(); } catch { return null; } };
  /** Still what its exit says: blank, the same price, or that price shown in another unit. */
  function untouched(i: number): boolean {
    const kind = kinds[i], text = (i ? sl : tp).trim(), was = orders[i][0]?.triggerPx;
    return !text || (was !== undefined && (units[kind] === 'price' ? Number(text) === was : kept[kind]?.text === text && kept[kind]!.unit === units[kind] && kept[kind]!.price === was));
  }
  /** A typed size is for the leg being changed: the other exit, or a whole-position one beside a sized one, stays as it is. */
  const keeps = (i: number) => !!orders[i][0] && untouched(i) && (!untouched(1 - i) || (!orders[i][0].sz && !!orders[1 - i][0]?.sz));
  function exitQuantity(kind: 'TP' | 'SL') {
    const i = kind === 'TP' ? 0 : 1, own = orders[i][0]?.sz || quantity;
    return Math.min(keeps(i) ? own : (typedSize() ?? own), quantity);
  }
  const partial = $derived(kinds.map((_, i) => orders[i].length === 1 && orders[i][0].sz > 0 && orders[i][0].sz < quantity));
  const covers = (verb: string) => kinds.flatMap((kind, i) => (partial[i] && (!amount.trim() || keeps(i)) ? [`${kind} ${verb} ${fmtSz(orders[i][0].sz)} of ${fmtSz(quantity)}`] : []));
  /** The exact price a converted figure stands for, also after a fill; none once another size was typed. */
  function keptPrice(kind: 'TP' | 'SL', text: string, unit: Unit): number | null {
    const k = kept[kind];
    if (!k || k.unit !== unit || k.text !== text) return null;
    return unit === 'percent' || (k.held !== quantity ? k.sized === typedSize() : k.quantity === exitQuantity(kind)) ? k.price : null;
  }
  function trigger(kind: 'TP' | 'SL', text: string, unit = units[kind]): number | null {
    const value = unit === 'price' ? optPx(text, kind) : text.trim() ? Number(text) : null;
    if (value !== null && !Number.isFinite(value)) throw new Error(`Invalid ${kind} amount.`);
    if (value === null || unit === 'price') return value;
    const i = kind === 'TP' ? 0 : 1;
    if (untouched(i)) return orders[i][0].triggerPx;
    const exact = keptPrice(kind, text, unit);
    if (exact !== null) return exact;
    if (!(entry && entry > 0 && quantity > 0 && leverage > 0)) throw new Error('Position basis unavailable.');
    const move = unit === 'percent' ? entry * value / (100 * leverage) : value / exitQuantity(kind);
    return entry + (long ? 1 : -1) * (kind === 'TP' ? 1 : -1) * move;
  }
  /** A trigger price follows the tick rule; ROE % and PnL keep 2 places and may be negative (a stop past entry). */
  const typed = (unit: Unit) => (v: string) => (unit === 'price' ? cutPx(v, t) : cutDecimals(v, 2, true));
  // A 2-place ROE % or PnL cannot hold every tick, so a converted value remembers its exact price until it is retyped.
  const kept: Record<'TP' | 'SL', { text: string; unit: Unit; quantity: number; held: number; sized: number | null; price: number } | null> = { TP: null, SL: null };
  /** The position each ROE % or PnL figure was typed or converted at: it means another price once that changes. */
  let basis = $state.raw<{ TP?: { size: number; entry?: number }; SL?: { size: number; entry?: number } }>({});
  const outdated = (kind: 'TP' | 'SL') => basis[kind]?.size !== size || basis[kind]?.entry !== entry;
  const rebase = (kind: 'TP' | 'SL') => (basis = { ...basis, [kind]: { size, entry } });
  const stale = (kind: 'TP' | 'SL', i = kinds.indexOf(kind)) => units[kind] !== 'price' && !!(i ? sl : tp).trim() && !untouched(i) && outdated(kind);
  function type(kind: 'TP' | 'SL', text: string) {
    if (busy) return;
    if (outdated(kind)) kept[kind] = null;
    rebase(kind);
    if (kind === 'TP') tp = text; else sl = text;
    forget(kinds.indexOf(kind));
  }
  /** Another box changed: a figure this one no longer shows was for another size. */
  const forget = (from = -1) => kinds.forEach((kind, i) => { if (i !== from && (i ? sl : tp).trim() !== kept[kind]?.text) kept[kind] = null; });
  function changeUnit(kind: 'TP' | 'SL', unit: Unit) {
    const oldText = kind === 'TP' ? tp : sl;
    // A figure typed for the position before a fill is no price for the one after it.
    if (stale(kind) && keptPrice(kind, oldText, units[kind]) === null) return;
    let text = oldText;
    try {
      const price = trigger(kind, oldText);
      if (price !== null && entry && entry > 0) {
        const move = (price - entry) * (long ? 1 : -1) * (kind === 'TP' ? 1 : -1);
        const value = unit === 'price' ? price : unit === 'percent' ? move / entry * leverage * 100 : move * exitQuantity(kind);
        text = unit === 'price' ? (value > 0 ? floatToWire(roundPx(value, t, !long)) : '') : String(Number(value.toFixed(2)));
        kept[kind] = unit === 'price' ? null : { text, unit, quantity: exitQuantity(kind), held: quantity, sized: typedSize(), price };
      }
    } catch { text = ''; }
    units[kind] = unit;
    rebase(kind);
    if (kind === 'TP') tp = text; else sl = text;
    forget(kinds.indexOf(kind));
  }
  // An untouched exit shown as PnL follows the size it will have.
  $effect(() => {
    for (const [i, kind] of kinds.entries()) if (units[kind] === 'amount' && (i ? sl : tp).trim() && untouched(i) && kept[kind]!.quantity !== exitQuantity(kind)) changeUnit(kind, 'amount');
  });
  function estimate(kind: 'TP' | 'SL') {
    try {
      const price = trigger(kind, kind === 'TP' ? tp : sl);
      if (!(price && price > 0 && entry)) return null;
      const rounded = roundPx(price, t, !long);
      const qty = exitQuantity(kind);
      const fee = qty * rounded * feeFor(coin).taker;
      const pnl = (rounded - entry) * (long ? 1 : -1) * qty;
      return { price: rounded, fee, net: pnl - fee };
    } catch { return null; }
  }
  let busy = $state(false);
  let attempted = $state(false);
  let result = $state('');
  const mark = $derived.by(() => { try { return markOf(coin); } catch { return NaN; } });
  const authorized = $derived(!!session.agent && session.holdsSigner && session.master === owner);
  const unauthorized = $derived(viewAddress() !== owner ? 'Position or account changed. Close and reopen to review it.' : session.readOnlyReason ? `${session.readOnlyReason}.` : session.linked ? 'This phone needs a new link to confirm.' : 'Enable trading to confirm.');
  /** One opened later is another position, also on the same side. */
  let ended = $state(false);
  $effect(() => { if (!p || held !== p) ended = true; });
  const changed = () => ended || !p || held !== p || viewAddress() !== owner || net.current !== network;

  function preview() {
    if (changed()) throw new Error('Position or account changed. Close and reopen to review it.');
    const old = kinds.find((kind) => stale(kind));
    if (old) throw new Error(`Position changed: type the ${old} ${units[old] === 'percent' ? 'ROE %' : 'PnL'} again.`);
    if (!openOrders.loaded) throw new Error('Waiting for open orders.');
    if (signature() !== original) throw new Error('Exit orders changed. Close and reopen to review them.');
    if (!(Number.isFinite(mark) && mark > 0)) throw new Error('No current mark price.');
    const size = sizeOf();
    return kinds.flatMap((kind, i) => {
      if (orders[i].length > 1) {
        const other = orders[1 - i];
        if (untouched(i) && (size === null || !untouched(1 - i) || (other.length === 1 && other[0].sz))) return [];
        throw new Error(`Multiple ${kind} orders: manage them in Open orders.`);
      }
      const typed = trigger(kind, i === 0 ? tp : sl);
      const order = orders[i][0];
      if (size !== null && keeps(i)) return [];
      // A blank price leaves an exit as it is, unless a size is set for an exit that already has its own.
      if (typed === null && !(order?.sz && size !== null)) return [];
      if (order && !order.sz && size !== null) throw new Error(`${kind} covers the whole position: cancel it in Open orders to give it a size.`);
      const px = typed === null || untouched(i) ? order!.triggerPx : roundPx(typed, t, !long);
      if (!(Number.isFinite(px) && px > 0)) throw new Error(`Invalid ${kind} price after rounding.`);
      const sz = size ?? order?.sz ?? 0;
      if (order && px === order.triggerPx && sz === order.sz) return [];
      const above = kind === 'TP' ? long : !long;
      if ((above ? px <= mark : px >= mark) || Math.abs(px - mark) < tickSize(mark, t) / 2)
        throw new Error(`${kind} must be ${above ? 'above' : 'below'} current mark (${mark}), by at least one tick.`);
      return [{ kind, px, order, sz }];
    });
  }
  const previewed = $derived.by(() => {
    try { return { changes: preview(), error: '' }; }
    catch (e) { return { changes: [], error: (e as Error).message }; }
  });

  const close = () => { if (!busy) ui.overlay = null; };
  const done = closer();
  /** 'accepted', or why not. */
  async function send({ kind, px, order, sz }: ReturnType<typeof preview>[number]): Promise<string> {
    if (changed() || stale(kind) || !authorized) return 'not sent because position or authorization changed';
    // Recheck each targeted order after the preceding asynchronous exchange response.
    const current = exits().filter((o) => o.orderType.startsWith('Take') === (kind === 'TP'));
    if (order ? JSON.stringify(current) !== JSON.stringify([order]) : current.length > 0) return 'not sent because exit orders changed';
    const above = kind === 'TP' ? long : !long;
    if (!(Number.isFinite(mark) && mark > 0) || (above ? px <= mark : px >= mark) || Math.abs(px - mark) < tickSize(mark, t) / 2) return 'not sent because mark changed';
    try {
      return (order ? await moveOrder(order, px, sz) : await addPositionExit(coin, px, sz || undefined)) ? 'accepted' : 'failed or unconfirmed';
    } catch (e) { return `failed: ${(e as Error).message}`; }
  }
  async function confirm() {
    if (busy || attempted || !authorized) return;
    let changes;
    try { changes = preview(); }
    catch (e) { result = (e as Error).message; return; }
    if (!changes.length) return;
    busy = true;
    closing.n++;
    attempted = true;
    const outcomes: string[] = [];
    // The stop first, and each on its own: a refused or slow take profit never holds it back.
    for (const change of changes.toReversed()) outcomes.push(`${change.kind}: ${await send(change)}.`);
    const accepted = outcomes.every((o) => o.endsWith(': accepted.'));
    result = outcomes.join(' ') + (accepted ? '' : ' Check Open orders before reopening.');
    busy = false;
    closing.n--;
    if (!accepted) return;
    enter.held = true;
    done();
  }
  $effect(() => {
    const el = isTouch() ? null : document.querySelector<HTMLInputElement>(`[data-testid="position-${focus.toLowerCase()}"]`);
    el?.focus();
    el?.select();
    const key = (e: KeyboardEvent) => {
      if (menus.open) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    };
    addEventListener('keydown', key, true);
    return () => removeEventListener('keydown', key, true);
  });
</script>

<div class="scrim" role="presentation" onmousedown={hold} onclick={(e) => pressedOn(e, opened) && close()}></div>
<div class="modal" role="dialog" tabindex="-1" onmousedown={hold} data-sheet aria-modal="true" aria-label="Position TP/SL" data-testid="position-tpsl-modal">
  <header><h3>Take Profit / Stop Loss</h3><span class="how" data-help data-testid="position-tpsl-how" title={`Exits are reduce-only trigger market orders. With Size blank a new exit covers the whole position and follows it as it changes; a size places it for that much only, or resizes exits that have their own size. Changing one price with a size leaves the other exit as it is. Existing exits keep their order type. A blank price leaves an exit unchanged; remove exits in Open orders.\n\nPositive values mean profit for TP and loss for SL; negative values reverse that direction. ROE uses entry margin at ${leverage}× leverage. PnL targets are before fees; the preview subtracts closing fees. Funding and slippage are excluded.`}>How it works</span><button class="x" aria-label="Close TP/SL" disabled={busy} onclick={close}>✕</button></header>
  <div class="position"><Coin {coin} /><span class:buy={long} class:sell={!long}>{long ? 'Long' : 'Short'} {fmtSz(quantity)}</span></div>
  {#if plain}<p class="warn" data-testid="position-tpsl-plain">{plain}</p>{/if}
  <div class="prices">
    <span class="dim">Entry price</span><span>{entry ? fmtPx(entry, d) : '—'}</span>
    <span class="dim">Mark price</span><span data-testid="position-tpsl-mark" data-price={Number.isFinite(mark) && mark > 0 ? mark : undefined}>{Number.isFinite(mark) && mark > 0 ? fmtPx(mark, d) : '—'}</span>
  </div>
  <Field label="Size" bind:value={() => amount, (v) => { if (busy) return; amount = v; forget(); }} cut={(v) => cutSz(v, d)} testid="position-tpsl-size" placeholder={partial.some(Boolean) ? 'Unchanged' : 'Whole position'}>
    {#snippet suffix()}{symOf(coin)}{/snippet}
  </Field>
  {#each kinds as kind, i}{#if orders[i].length > 1}<p class="warn">{orders[i].length} {kind} orders: change them in Open orders.</p>{/if}{/each}
  {#if covers('covers').length}<p class="warn" data-testid="position-tpsl-partial">{#if amount.trim()}{covers('stays at').join(', ')}.{:else}{covers('covers').join(', ')}. Type a size to change {covers('covers').length > 1 ? 'them' : 'it'}.{/if}</p>{/if}
  {#each kinds as kind, i}
    {@const est = estimate(kind)}
    <section class="leg">
      <div class="unit"><h4 class:buy={kind === 'TP'} class:sell={kind === 'SL'}>{kind === 'TP' ? 'Take Profit' : 'Stop Loss'}</h4>
        <Menu ariaLabel={`${kind} input mode`} testid={`position-${kind.toLowerCase()}-unit`} value={units[kind]} options={inputModes} onpick={(value) => { if (!busy && value !== units[kind]) changeUnit(kind, value as Unit); }} />
      </div>
      <Field label={units[kind] === 'price' ? 'Trigger price' : units[kind] === 'percent' ? 'Return on margin' : kind === 'TP' ? 'Profit' : 'Loss'} short={units[kind] === 'price' ? 'Price' : units[kind] === 'percent' ? 'ROE' : undefined} bind:value={() => kind === 'TP' ? tp : sl, (v) => type(kind, v)} cut={typed(units[kind])} grouped={units[kind] !== 'percent'} near={units[kind] === 'price' ? mark : 0} testid={`position-${kind.toLowerCase()}`} placeholder={orders[i].length ? 'Unchanged' : 'Not set'}>
        {#snippet suffix()}{units[kind] === 'percent' ? '%' : quote}{/snippet}
      </Field>
      {#if est}<div class="estimate" data-testid={`position-${kind.toLowerCase()}-estimate`}>
        {#if units[kind] !== 'price'}<span>Trigger price</span><span>{fmtPx(est.price, d)}</span>{/if}
        <span>Net PnL</span><span class:buy={est.net >= 0} class:sell={est.net < 0}>{fmtNum(est.net, 2)} {quote}</span>
        <span>Close fee</span><span>{fmtNum(est.fee, 4)} {quote}</span>
      </div>{/if}
      {#if kind === 'SL' && est && p?.liqPx && (long ? est.price <= p.liqPx : est.price >= p.liqPx)}<p class="warn" data-testid="position-sl-beyond">Beyond liquidation at {fmtPx(p.liqPx, d)}, which comes first.</p>{/if}
    </section>
  {/each}
  {#if previewed.changes.length}<div class="changes">
    {#each previewed.changes as change}<div title={change.order ? `Modify order ${change.order.oid}` : 'Add trigger market'}><span>{change.kind} · {change.order ? 'Modify' : 'Market'} {long ? 'sell' : 'buy'}{change.sz ? ` ${fmtSz(change.sz, d)}` : ''}</span><span>{fmtPx(change.px, d)}</span></div>{/each}
  </div>{/if}
  {#if !authorized && viewAddress() === owner}<p class="dim">{unauthorized} Preview is available read-only.</p>{/if}
  {#if !attempted && previewed.error}<p class="err" data-testid="position-tpsl-error">{previewed.error}</p>{/if}
  {#if result}<p role="status" data-testid="position-tpsl-result">{result}</p>{/if}
  <div class="actions">
    <button disabled={busy} onclick={close}>{attempted ? 'Close' : 'Cancel'}</button>
    <button class="go" data-testid="position-tpsl-confirm" aria-keyshortcuts="Enter" title="Enter to confirm" data-confirm-error={busy ? 'Submission in progress.' : attempted ? 'Already submitted. Review Open orders before reopening.' : !authorized ? unauthorized : previewed.error || 'Enter a take-profit or stop-loss price to confirm.'} disabled={busy || attempted || !authorized || !!previewed.error || !previewed.changes.length} onclick={(e) => pressedOn(e, opened) && confirm()}>{busy ? 'Sending…' : 'Confirm TP/SL'}</button>
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 0; background: #0008; z-index: 20; }
  .modal { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); z-index: 21; width: min(420px, calc(100vw - 32px)); padding: 20px; display: flex; flex-direction: column; gap: 12px; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); max-height: 90dvh; overflow-y: auto; font-size: var(--fs); }
  header, .position, .unit, .changes > div { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  h3, h4, p { margin: 0; }
  .warn { color: var(--warn); }
  h3 { margin-right: auto; font-size: max(8px, calc(var(--fs) * 1.286)); font-weight: 600; color: var(--bright); }
  h4 { font-size: inherit; font-weight: 500; }
  .x { background: none; color: var(--dim); padding: 4px; }
  .position { padding-bottom: 12px; border-bottom: 1px solid var(--line); font-weight: 500; }
  .prices { display: grid; grid-template-columns: 1fr auto; gap: 6px 12px; font-variant-numeric: tabular-nums; }
  .leg { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .estimate { display: grid; grid-template-columns: 1fr auto; gap: 4px 12px; font-size: max(8px, calc(var(--fs) * 0.917)); color: var(--dim); font-variant-numeric: tabular-nums; }
  .estimate > :nth-child(even) { text-align: right; }
  .dim, .how { color: var(--dim); }
  .how { font-size: max(8px, calc(var(--fs) * 0.917)); white-space: nowrap; }
  .changes { display: grid; gap: 4px; padding-top: 10px; border-top: 1px solid var(--line); font-size: max(8px, calc(var(--fs) * 0.917)); }
  .err { color: var(--sell); }
  .actions { display: grid; grid-template-columns: 1fr 2fr; gap: 8px; }
  .actions button { padding: 11px 12px; border-radius: var(--radius); background: var(--surface); }
  .actions .go { background: var(--accent); color: var(--bg); font-weight: 600; }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) { .how { min-height: 32px; display: flex; align-items: center; } }
</style>
