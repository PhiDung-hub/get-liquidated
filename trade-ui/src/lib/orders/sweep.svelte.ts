import { inventory } from '$lib/account/inventory.svelte';
import { listed, nameOf, noPosition, spotName } from '$lib/market/meta.svelte';
import { isTrailing, openOrders, unlisted } from '$lib/account/orders.svelte';
import { ledger, unsettled, type Entry } from '$lib/exchange/ledger.svelte';
import { session } from '$lib/session/session.svelte';
import { toast } from '$lib/ui/toast.svelte';
import { ui } from '$lib/ui/state.svelte';
import { assertOrdersLoaded, cancelCloids, cancelOrders, flattenCoins, justOpened, warnIfNotFlat, exitOfEntry } from './execute';
import { chaseOwning, chases, stopChase } from './chase.svelte';
import { buys, dropWaiting, waitingOrders } from './waiting.svelte';
import { clearQueued } from '$lib/hotkeys/armed.svelte';

const onSide = (isBuy: boolean | undefined, buy: boolean) => isBuy === undefined || isBuy === buy;

/** Marks every chase in scope (on one side when `isBuy` is given) stopped, also one already stopping, and vetoes its market leg, without waiting on its in-flight op. The orders in `own` are the caller's to cancel. */
const stopChases = (inScope: (coin: string) => boolean, isBuy?: boolean, own: { cloid?: string }[] = []) =>
  chases.list.filter((c) => c.state !== 'stopped' && inScope(c.coin) && onSide(isBuy, c.isBuy)).map((c) => stopChase(c.id, 'cancelled', true, !own.some((o) => o.cloid === c.cloid)));

/** Every order a cancel has to reach. A running chase's unlisted order is left out: its stop cancels it. */
export const restingOrders = () => [
  ...openOrders.list,
  ...unlisted()
    .filter((e) => !chaseOwning(e.coin, e.isBuy, e.cloid))
    .map((e) => ({ coin: e.coin, oid: e.oid!, cloid: e.cloid, side: e.isBuy ? 'B' : 'A', isTrigger: !!e.trigger, reduceOnly: !!e.reduceOnly }))
];

/** A chase that has not stopped cancels its own order; before its placement returns, only the coin and side tell whose it is. */
function chased(e: Entry) {
  const owner = chases.list.find((c) => c.cloid === e.cloid);
  return e.kind === 'chase' && (owner ? [owner] : chases.list.filter((c) => c.coin === e.coin && c.isBuy === e.isBuy)).some((c) => c.state !== 'stopped');
}
/** Sent, but not confirmed: on their way, or their answer was lost. An IOC never rests. */
const unsure = () => ledger.entries.filter((e) => unsettled(e) && !e.stale && !e.ioc && e.user === session.master && !chased(e));
/** Every order that is live or may be, for a count or a 'nothing to cancel'. */
export const liveOrders = () => [...restingOrders(), ...unsure().map((e) => ({ coin: e.coin, side: e.isBuy ? 'B' : 'A' })), ...waitingOrders().map((o) => ({ coin: o.coin, side: buys(o) ? 'B' : 'A' }))];

/** The unconfirmed orders `pick` takes, by group; a scale whole, so its batches stay together. */
function unsureGroups(pick: (e: Entry) => boolean) {
  const picked = unsure().filter(pick);
  return [...new Set(picked.map((e) => e.group))].map((g) => (picked.find((e) => e.group === g)!.kind === 'scale' ? ledger.entries : picked).filter((e) => e.group === g));
}
/** By cloid, each batch once its ack comes; not waited for, as a lost one takes 8 s, and each says its own errors. `late` keeps the signer till then. */
const cancelGroups = (groups: Entry[][], everything = true) =>
  groups.forEach((s) => {
    sweep.late++;
    cancelCloids(s[0].coin, s.map((e) => e.cloid), true, everything).catch((e) => toast.error(e.message)).finally(() => sweep.late--);
  });

/** Cancels at once beside the chase stops; only a chase order whose own cancel the exchange confirmed is left out. With `isBuy`, only that side, and false when it had nothing. `stopped`: the caller already stopped a chase, so nothing left is no error. */
export async function stopThenCancel(inScope: (coin: string) => boolean, includeTriggers: boolean, isBuy?: boolean, stopped = false) {
  // Read before the stops, which end a chase's claim on its order.
  const orders = restingOrders();
  const inSide = (coin: string, buy: boolean) => inScope(coin) && onSide(isBuy, buy);
  const dropped = includeTriggers ? dropWaiting((o) => inSide(o.coin, buys(o))) : 0;
  const groups = unsureGroups((e) => inScope(e.coin) && onSide(isBuy, e.isBuy) && (includeTriggers || !e.trigger));
  const stopping = stopChases(inScope, isBuy, orders);
  assertOrdersLoaded();
  const cleared = new Set(chases.list.filter((c) => c.cleared).map((c) => c.cloid));
  const apart = new Set(groups.flat().map((e) => e.cloid));
  const rest = orders.filter(
    (o) => inScope(o.coin) && (includeTriggers || (!o.isTrigger && !isTrailing(o))) && onSide(isBuy, o.side === 'B') && !(o.cloid && (cleared.has(o.cloid) || apart.has(o.cloid)))
  );
  if (!rest.length && !stopping.length && !groups.length && !includeTriggers) {
    const armed = waitingOrders().filter((o) => inSide(o.coin, buys(o))).length;
    const kept = armed + orders.filter((o) => o.isTrigger && !o.reduceOnly && inSide(o.coin, o.side === 'B')).length;
    if (kept) return toast.info(`${kept} ${armed ? 'stop, take or candle-close' : 'stop or take'} ${kept > 1 ? 'orders' : 'order'} kept: cancel ${kept > 1 ? 'them' : 'it'} in Open Orders`), true;
  }
  if (dropped) toast.info(`${dropped} candle-close order${dropped > 1 ? 's' : ''} cancelled`);
  if (isBuy !== undefined && !rest.length && !stopping.length && !groups.length && !dropped) return false;
  cancelGroups(groups, includeTriggers);
  if (rest.length || !(stopping.length || stopped || groups.length || dropped)) await cancelOrders(rest, false, includeTriggers);
  await Promise.all(stopping);
  return true;
}

export type SweepKind = 'flatten' | 'cancel';
/** The flatten or cancel-all checklist: the coins it opened with, the ticked ones, and whether it is running. */
export const sweep = $state({ kind: 'flatten' as SweepKind, coins: [] as string[], ticked: [] as string[], scope: null as SweepScope | null, stopped: 0, busy: false, late: 0 });
let stopping: Promise<void>[] = [];

/** The Open orders filter a Cancel All was pressed under: one coin or '' for every coin, one side or both. */
export type SweepScope = { coin: string; isBuy?: boolean };
export const inSweepScope = (s: SweepScope, coin: string, isBuy?: boolean) => (!s.coin || coin === s.coin) && (!spotName(coin) || listed(coin)) && onSide(s.isBuy, isBuy ?? s.isBuy ?? true);

/** A sweep leaves TWAPs alone, so it names those its scope would leave trading; a flatten only those that can open a position again. */
export function twapNote(kind: SweepKind, scope: SweepScope | null): string {
  const on = inventory.twaps.filter((t) => (kind === 'flatten' ? !t.reduceOnly && !spotName(t.coin) : !scope || inSweepScope(scope, t.coin, t.isBuy)));
  if (!on.length) return '';
  const many = on.length > 1;
  const names = [...new Set(on.map((t) => `${t.isBuy ? 'buy' : 'sell'} ${nameOf(t.coin)}`))].join(', ');
  return `${many ? `${on.length} TWAPs keep` : 'A TWAP keeps'} running on Hyperliquid (${names}). Stop ${many ? 'them' : 'it'} there${kind === 'flatten' ? `: ${many ? 'they' : 'it'} can open the position again` : ''}.`;
}

/** Every coin with exposure on every dex, all ticked: positions (flatten only), resting orders and running chases. Spot orders and chases are in cancel-all only: flatten is perps-only. Opening stops every chase and clears the hotkeys still queued. */
export function openSweep(kind: SweepKind, scope: SweepScope | null = null) {
  // A close still waiting for its size goes on: this cancels the stops that would protect what it leaves.
  clearQueued((q) => kind === 'flatten' || q.a.id !== 'close');
  if (kind === 'flatten' && !inventory.loaded) throw new Error('positions not loaded yet');
  assertOrdersLoaded();
  let coins: string[] = [];
  // With a scope there is no checklist: exactly what the filter shows is cancelled, and only its chases stop.
  if (scope) {
    const any = liveOrders().some((o) => inSweepScope(scope, o.coin, o.side === 'B')) || chases.list.some((c) => c.state !== 'stopped' && inSweepScope(scope, c.coin, c.isBuy));
    if (!any) return void toast.error(twapNote(kind, scope) || 'nothing to cancel');
  } else {
    const held = kind === 'flatten' ? [...inventory.positions.filter((p) => p.szi !== 0).map((p) => p.coin), ...justOpened()] : [];
    const running = chases.list.filter((c) => c.state !== 'stopped' && (kind === 'cancel' || !spotName(c.coin))).map((c) => c.coin);
    const ordered = liveOrders().map((o) => o.coin).filter((c) => !noPosition(c) || (kind === 'cancel' && (!spotName(c) || listed(c))));
    coins = [...new Set([...held, ...ordered, ...running])];
    if (!coins.length) return void toast.error(twapNote(kind, scope) || `nothing to ${kind}`);
  }
  const stops = stopChases((c) => !scope || inSweepScope(scope, c), scope?.isBuy);
  stopping = [...stopping, ...stops];
  Object.assign(sweep, { kind, coins, ticked: coins, scope, stopped: stops.length, busy: false });
  ui.overlay = 'sweep';
}

export function closeSweep() {
  if (!sweep.busy) ui.overlay = null;
}

/** Unconfirmed entries go at once, as one left resting only opens the position again; unconfirmed stops and reduce-only orders where the coin came back flat. */
async function flatten(coins: string[]) {
  const any = sweep.stopped > 0 || liveOrders().some((o) => coins.includes(o.coin));
  // One that only closes stays while its position may.
  const dropped = dropWaiting((o) => coins.includes(o.coin) && !o.drafts[0].reduceOnly);
  if (dropped) toast.info(`${dropped} candle-close order${dropped > 1 ? 's' : ''} cancelled`);
  const entries = unsureGroups((e) => coins.includes(e.coin) && !e.trigger && !e.reduceOnly);
  const taken = new Set(entries.flat().map((e) => e.cloid));
  cancelGroups(entries);
  // The exits sent with an entry stay: they are its stop should it fill, and go with it if it is cancelled.
  await flattenCoins(coins, (flat, unchecked) => {
    dropWaiting((o) => flat.includes(o.coin));
    // Read together, so an order that settles meanwhile is in one list or the other.
    const late = unsure().filter((e) => !taken.has(e.cloid) && !exitOfEntry(e)), resting = restingOrders();
    cancelGroups([...flat, ...unchecked].map((c) => late.filter((e) => e.coin === c && (!e.reduceOnly || flat.includes(c)))).filter((g) => g.length));
    return resting.filter((o) => !o.cloid || !taken.has(o.cloid));
  }, any);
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
  // The stop is going now, so nothing may take a waiting close back.
  if (kind === 'cancel') clearQueued((q) => ((q.kept ||= scope ? inSweepScope(scope, q.coin) : coins.includes(q.coin)), false));
  try {
    if (scope) await stopThenCancel((c) => inSweepScope(scope, c), true, scope.isBuy, sweep.stopped > 0);
    else if (kind === 'cancel') await stopThenCancel((c) => coins.includes(c), true, undefined, sweep.stopped > 0);
    else await flatten(coins);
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
