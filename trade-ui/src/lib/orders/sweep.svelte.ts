import { inventory } from '$lib/account/inventory.svelte';
import { listed, spotName } from '$lib/market/meta.svelte';
import { isTrailing, openOrders, unlisted } from '$lib/account/orders.svelte';
import { ledger } from '$lib/exchange/ledger.svelte';
import { toast } from '$lib/ui/toast.svelte';
import { ui } from '$lib/ui/state.svelte';
import { assertOrdersLoaded, cancelCloids, cancelOrders, flattenCoins, warnIfNotFlat } from './execute';
import { chaseOwning, chases, stopChase } from './chase.svelte';
import { clearQueued } from '$lib/hotkeys/armed.svelte';

const onSide = (isBuy: boolean | undefined, buy: boolean) => isBuy === undefined || isBuy === buy;

/** Marks every chase in scope (on one side when `isBuy` is given) stopped, also one already stopping, and vetoes its market leg, without waiting on its in-flight op. */
const stopChases = (inScope: (coin: string) => boolean, isBuy?: boolean) =>
  chases.list.filter((c) => c.state !== 'stopped' && inScope(c.coin) && onSide(isBuy, c.isBuy)).map((c) => stopChase(c.id, 'cancelled', true));

/** Every order a cancel has to reach. A running chase's unlisted order is left out: its stop cancels it. */
export const restingOrders = () => [
  ...openOrders.list,
  ...unlisted()
    .filter((e) => !chaseOwning(e.coin, e.isBuy, e.cloid))
    .map((e) => ({ coin: e.coin, oid: e.oid!, cloid: e.cloid, side: e.isBuy ? 'B' : 'A', isTrigger: !!e.trigger }))
];

/** Every order of the scales with a batch HL has not answered yet, scale by scale. */
function goingScales(inScope: (coin: string) => boolean, isBuy?: boolean) {
  const groups = new Set(ledger.entries.filter((e) => e.kind === 'scale' && e.state === 'pending' && inScope(e.coin) && onSide(isBuy, e.isBuy)).map((e) => e.group));
  return [...groups].map((g) => ledger.entries.filter((e) => e.group === g));
}
/** By cloid, each batch once its ack comes; not waited for, as a lost one takes 8 s, and each says its own errors. */
const cancelScales = (scales: ReturnType<typeof goingScales>) =>
  scales.forEach((s) => cancelCloids(s[0].coin, s.map((e) => e.cloid), true).catch((e) => toast.error(e.message)));

/** Cancels at once beside the chase stops; only a chase order whose own cancel the exchange confirmed is left out. With `isBuy`, only that side, and false when it had nothing. `stopped`: the caller already stopped a chase, so nothing left is no error. */
export async function stopThenCancel(inScope: (coin: string) => boolean, includeTriggers: boolean, isBuy?: boolean, stopped = false) {
  // Read before the stops, which end a chase's claim on its order.
  const orders = restingOrders();
  const stopping = stopChases(inScope, isBuy);
  assertOrdersLoaded();
  const cleared = new Set(chases.list.filter((c) => c.cleared).map((c) => c.cloid));
  const scales = goingScales(inScope, isBuy);
  const apart = new Set(scales.flat().map((e) => e.cloid));
  const rest = orders.filter(
    (o) => inScope(o.coin) && (includeTriggers || (!o.isTrigger && !isTrailing(o))) && onSide(isBuy, o.side === 'B') && !(o.cloid && (cleared.has(o.cloid) || apart.has(o.cloid)))
  );
  if (isBuy !== undefined && !rest.length && !stopping.length && !scales.length) return false;
  cancelScales(scales);
  if (rest.length || !(stopping.length || stopped || scales.length)) await cancelOrders(rest);
  await Promise.all(stopping);
  return true;
}

export type SweepKind = 'flatten' | 'cancel';
/** The flatten or cancel-all checklist: the coins it opened with, the ticked ones, and whether it is running. */
export const sweep = $state({ kind: 'flatten' as SweepKind, coins: [] as string[], ticked: [] as string[], scope: null as SweepScope | null, stopped: 0, busy: false });
let stopping: Promise<void>[] = [];

/** The Open orders filter a Cancel All was pressed under: one coin or '' for every coin, one side or both. */
export type SweepScope = { coin: string; isBuy?: boolean };
export const inSweepScope = (s: SweepScope, coin: string, isBuy?: boolean) => (!s.coin || coin === s.coin) && (!spotName(coin) || listed(coin)) && onSide(s.isBuy, isBuy ?? s.isBuy ?? true);

/** Every coin with exposure on every dex, all ticked: positions (flatten only), resting orders and running chases. Spot orders and chases are in cancel-all only: flatten is perps-only. Opening stops every chase and clears the hotkeys still queued. */
export function openSweep(kind: SweepKind, scope: SweepScope | null = null) {
  clearQueued();
  if (kind === 'flatten' && !inventory.loaded) throw new Error('positions not loaded yet');
  assertOrdersLoaded();
  let coins: string[] = [];
  // With a scope there is no checklist: exactly what the filter shows is cancelled, and only its chases stop.
  if (scope) {
    const any = restingOrders().some((o) => inSweepScope(scope, o.coin, o.side === 'B')) || goingScales((c) => inSweepScope(scope, c), scope.isBuy).length || chases.list.some((c) => c.state !== 'stopped' && inSweepScope(scope, c.coin, c.isBuy));
    if (!any) return void toast.error('nothing to cancel');
  } else {
    const held = kind === 'flatten' ? inventory.positions.filter((p) => p.szi !== 0).map((p) => p.coin) : [];
    const running = chases.list.filter((c) => c.state !== 'stopped' && (kind === 'cancel' || !spotName(c.coin))).map((c) => c.coin);
    const ordered = [...restingOrders(), ...goingScales(() => true).flat()].map((o) => o.coin).filter((c) => !spotName(c) || (kind === 'cancel' && listed(c)));
    coins = [...new Set([...held, ...ordered, ...running])];
    if (!coins.length) return void toast.error(`nothing to ${kind}`);
  }
  const stops = stopChases((c) => !scope || inSweepScope(scope, c), scope?.isBuy);
  stopping = [...stopping, ...stops];
  Object.assign(sweep, { kind, coins, ticked: coins, scope, stopped: stops.length, busy: false });
  ui.overlay = 'sweep';
}

export function closeSweep() {
  if (!sweep.busy) ui.overlay = null;
}

/** Flatten closes first and cancels only where flat; cancel-all cancels every order of the ticked coins, TP/SL included. */
export async function runSweep() {
  const { kind, scope, coins: own } = sweep;
  const coins = own.filter((c) => sweep.ticked.includes(c));
  if (sweep.busy) return;
  if (!scope && !coins.length) return void toast.error('nothing ticked');
  const waits = stopping;
  stopping = [];
  sweep.busy = true;
  try {
    if (scope) await stopThenCancel((c) => inSweepScope(scope, c), true, scope.isBuy, sweep.stopped > 0);
    else if (kind === 'cancel') await stopThenCancel((c) => coins.includes(c), true, undefined, sweep.stopped > 0);
    else {
      // Unlike a stop, a scale left resting only opens the position again.
      cancelScales(goingScales((c) => coins.includes(c)));
      await flattenCoins(coins, restingOrders, sweep.stopped > 0);
    }
    await Promise.all(waits);
    if (kind === 'flatten' && waits.length) await warnIfNotFlat(coins);
  } catch (e) {
    toast.error(`${kind === 'flatten' ? 'Flatten' : 'Cancel all'}: ${(e as Error).message}`);
  } finally {
    // `/` can have replaced the checklist mid-send, and another can be open by now.
    if (sweep.coins === own) {
      sweep.busy = false;
      if (ui.overlay === 'sweep') ui.overlay = null;
    }
  }
}
