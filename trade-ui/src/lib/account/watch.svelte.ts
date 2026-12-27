import { untrack } from 'svelte';
import { socket, type Sub } from '$lib/transport/ws.svelte';
import { info, orderInfo } from '$lib/transport/info';
import { net } from '$lib/transport/network';
import { fresh, keep } from '$lib/util/storage';
import { viewAddress } from '$lib/session/session.svelte';
import { market } from '$lib/market/market.svelte';
import { safe } from '$lib/market/watch.svelte';
import { applySpotCtx, dexOf, meta, spotName } from '$lib/market/meta.svelte';
import { changed, ledger, reconcileAll, seen, unsettled } from '$lib/exchange/ledger.svelte';
import { acted } from '$lib/exchange/send';
import type { Action } from '$lib/exchange/actions';
import { LAST_ANSWER_MS, serverNow } from '$lib/transport/clock';
import { chases } from '$lib/orders/chase.svelte';
import { applyClearinghouse, applySpot, inventory, mergeClearinghouse, spotCoins } from './inventory.svelte';
import { applyOpenOrders, applyOrderUpdates, mergeOpenOrders, openOrders, resetOrders, splitOrders } from './orders.svelte';
import { fills, liveFills, mergeFills, seedFills } from './fills.svelte';
import { applyFundings, funding, resetFunding } from './funding.svelte';
import { applyAssetData, assetData } from './assetData.svelte';
import { loadFees } from './fees.svelte';
import { onRespot, prove, proved, proveEnded } from './spotPending';

/** Every 30 s, shared by this browser's tabs and reloads: an answer another one read in the last 25 s is shown instead. */
async function pollRate(user: string) {
  const key = `trade-ui:rate:${net.current}:${user}`;
  try {
    // The rate-limit notice goes only once this tab reads for itself.
    const hit = socket.limited ? null : fresh<any>(key, 25_000);
    const r = hit ?? (await info<any>({ type: 'userRateLimit', user }));
    if (!hit) keep(key, r);
    if (viewAddress() !== user) return;
    inventory.rate = { used: Number(r.nRequestsUsed), cap: Number(r.nRequestsCap) + Number(r.nRequestsSurplus) };
  } catch (e) {
    console.warn('userRateLimit failed', e);
  }
}

function resetAccount() {
  Object.assign(inventory, {
    positions: [], balances: [], dexStates: [], broken: [], accountValue: 0, pmRatio: 0,
    borrowRatio: 0, abstraction: '', rate: null, loaded: false, spotLoaded: false, twaps: []
  });
  resetOrders();
  resetFunding();
  ledger.entries = ledger.entries.filter((e) => e.state === 'pending' || e.state === 'unknown');
  ledger.moves = [];
  chases.list = chases.list.filter((c) => c.state !== 'stopped');
  Object.assign(assetData, { coin: '', leverage: null, maxTradeSzs: [0, 0], availableToTrade: [0, 0] });
}

const REFRESH_MS = 2000;
const dexNames = () => ['', ...meta.dexes.map((d) => d.name)];

const READ_MS = 3000;
const dexesIn = (a: Action): string[] => {
  const ids = new Set('orders' in a ? a.orders.map((o) => o.a) : 'modifies' in a ? a.modifies.map((m) => m.order.a) : 'cancels' in a ? a.cancels.map((c) => ('a' in c ? c.a : c.asset)) : 'asset' in a ? [a.asset] : []);
  return [...new Set([...meta.byName.values()].filter((x) => ids.has(x.index)).map((x) => dexOf(x.name)))];
};
/**
 * With the live connection down nothing pushes what an action did, and a table that has not changed invites sending it again. So each dex acted on
 * is read over REST until a read begun after `due` succeeds, one round at a time and 3 s apart at least, as orders share the request budget.
 */
function reader(user: string) {
  const due = new Map<string, number>();
  let [timer, busy, began, fails, stopped] = [undefined as ReturnType<typeof setTimeout> | undefined, false, -READ_MS, 0, false];
  const get = async (payload: object, apply: (d: any) => void) => {
    const d = await orderInfo({ ...payload, user });
    if (!stopped && !socket.live) apply(d);
  };
  const readDex = async (dex: string, until: number) => {
    const [at, on] = [Date.now(), dex ? { dex } : {}];
    const got = await Promise.allSettled([
      get({ type: 'clearinghouseState', ...on }, (d) => mergeClearinghouse(dex, d)),
      get({ type: 'frontendOpenOrders', ...on }, (d) => (mergeOpenOrders(dex, d), proved(prove())))
    ]);
    // After the orders, as what they show must be in the balances.
    if (!dex) proveEnded(got[1].status === 'fulfilled'), got.push(...(await Promise.allSettled([get({ type: 'spotClearinghouseState' }, (d) => applySpot({ spotState: d }, true))])));
    const failed = got.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    if (at >= until && due.get(dex) === until) due.delete(dex);
  };
  const round = async () => {
    [timer, busy, began] = [undefined, true, performance.now()];
    if (socket.live) for (const [dex, until] of due) until < Date.now() && due.delete(dex);
    else if (inventory.loaded && openOrders.loaded) {
      const lost = (await Promise.allSettled([...due].map(([dex, until]) => readDex(dex, until)))).filter((r) => r.status === 'rejected');
      fails = lost.length ? fails + 1 : 0;
      if (lost.length) console.warn('account read failed, asking again', lost[0].reason);
    }
    busy = false;
    plan();
  };
  const plan = () => {
    if (stopped || busy || timer || !due.size) return;
    timer = setTimeout(round, Math.max(0, began + READ_MS * 2 ** Math.min(fails, 3) - performance.now(), socket.holdLeft()));
  };
  return {
    ask: (dexes: string[], ms: number) => {
      for (const dex of dexes) due.set(dex, Math.max(due.get(dex) ?? 0, Date.now() + ms));
      clearTimeout(timer);
      [timer, fails] = [undefined, 0];
      plan();
    },
    stop: () => ((stopped = true), clearTimeout(timer))
  };
}

// HL holds some fills and order changes for its ~5 s account tick. The trailing ask catches a snapshot taken just before the change landed.
function refresher(subs: () => Sub[]) {
  let at = -REFRESH_MS, timer: ReturnType<typeof setTimeout> | undefined;
  const go = () => {
    at = performance.now();
    timer = undefined;
    for (const s of subs()) socket.refresh(s);
  };
  return {
    ask: () => {
      if (timer) return;
      const wait = at + REFRESH_MS - performance.now();
      if (wait > 0) timer = setTimeout(go, wait);
      else go();
    },
    stop: () => clearTimeout(timer)
  };
}

/** Every push lists all that run. Undocumented with ALL_DEXS, so a refusal drops the feed; HL can answer one by closing the socket, as a bad connection also does, so that is tried again later. */
function twapFeed(user: string) {
  let [lost, off, timer] = [0, () => {}, undefined as ReturnType<typeof setTimeout> | undefined];
  const start = () => {
    off = socket.subscribe({ type: 'twapStates', user, dex: 'ALL_DEXS' }, safe('twapStates', (d) => {
      inventory.twaps = d.states.map(([, t]: [number, any]) => ({ coin: String(t.coin), isBuy: t.side === 'B', reduceOnly: !!t.reduceOnly }));
    }), () => void (lost = 0), (closed) => {
      if (closed && ++lost < 3) return;
      off();
      if (closed) timer = setTimeout(start, 180_000);
    });
  };
  start();
  return () => (clearTimeout(timer), off());
}

function userFeeds(user: string, pm: boolean) {
  const spot = { type: 'spotState', user, isPortfolioMargin: pm }, onSpot = safe('spot', applySpot);
  let offSpot = socket.subscribe(spot, onSpot);
  const offRespot = onRespot(() => (offSpot(), (offSpot = socket.subscribe(spot, onSpot))));
  const fresh = refresher(() => [
    { type: 'allDexsClearinghouseState', user }, spot, { type: 'activeAssetData', user, coin: market.coin },
    ...(orderFeed.perDex ? dexNames() : ['ALL_DEXS']).map((dex) => ({ type: 'openOrders', user, dex }))
  ]);
  const rest = reader(user);
  const offs = [
    // Read again a little later, in case an answer came just before the change landed, or once it can no longer run.
    acted.on(({ action, sure }) => {
      rest.ask(dexesIn(action), sure ? 1500 : LAST_ANSWER_MS);
      // No feed tells of a margin or leverage change before the next account tick. Twice, for the same reason.
      if (action.type === 'updateIsolatedMargin' || action.type === 'updateLeverage') fresh.ask(), fresh.ask();
    }),
    changed.on((e) => !unsettled(e) && rest.ask([dexOf(e.coin)], 1500)),
    socket.subscribe({ type: 'allDexsClearinghouseState', user }, safe('clearinghouse', applyClearinghouse)),
    () => offSpot(),
    // HL's own UI reads the mode from webData3; an account that never chose one has no field and is standard.
    socket.subscribe({ type: 'webData3', user }, safe('webData3', (d) => {
      if (String(d.userState?.user ?? user).toLowerCase() !== user.toLowerCase()) return;
      inventory.abstraction = String(d.userState?.abstraction ?? 'default');
    })),
    socket.subscribe({ type: 'orderUpdates', user }, safe('orderUpdates', (d) => (applyOrderUpdates(d), proved(prove(d)), fresh.ask()))),
    socket.subscribe({ type: 'userFills', user, aggregateByTime: false }, safe('userFills', (d) => {
      const added = mergeFills(d.fills, user);
      const live = !d.isSnapshot && added.length > 0;
      if (live && user === viewAddress()) liveFills.emit(added);
      seen(d.isSnapshot ? d.fills ?? [] : added, d.isSnapshot ? 'snapshot' : 'update');
      if (live) fresh.ask();
      proved(prove());
    })),
    socket.subscribe({ type: 'userFundings', user }, safe('userFundings', applyFundings)),
    twapFeed(user)
  ];
  const timer = setInterval(() => {
    void pollRate(user);
    if (socket.live && fills.seeded) fills.liveAt = serverNow();
    // With no live socket, only a read tells that a resting order filled.
    if (!socket.live) rest.ask([...new Set(['', ...inventory.positions.map((p) => p.dex), ...openOrders.list.map((o) => dexOf(o.coin))])], 0);
  }, 30_000);
  void pollRate(user);
  return () => {
    clearInterval(timer);
    fresh.stop();
    rest.stop();
    offRespot();
    offs.forEach((off) => off());
  };
}

let feedUser: string | null = null;
const orderFeed = $state({ perDex: false });
// ALL_DEXS was acked in this session, and how many sockets in a row closed before acking it since.
let [served, flaps] = [false, 0];

/** HL's own UI reads every dex's orders through the undocumented ALL_DEXS; if HL refuses it, one feed per listed dex takes over for the session. */
function orderFeeds(user: string, perDex: boolean, dexes: string[]): () => void {
  const onOrders = safe('openOrders', (d) => (applyOpenOrders(d), proved(prove())));
  if (!perDex) {
    resetOrders();
    return socket.subscribe({ type: 'openOrders', user, dex: 'ALL_DEXS' }, onOrders, () => void ([served, flaps] = [true, 0]), (closed) => {
      // A connection that comes and goes at once refused nothing.
      if (closed && served && ++flaps < 3) return;
      console.warn('openOrders ALL_DEXS refused, subscribing per dex');
      orderFeed.perDex = true;
    });
  }
  splitOrders(dexes);
  const offs = dexes.map((dex) => socket.subscribe({ type: 'openOrders', user, dex }, onOrders));
  return () => offs.forEach((off) => off());
}

export function startAccountFeeds(): () => void {
  return $effect.root(() => {
    // Derived, so the abstraction's first answer only resubscribes when it is portfolio margin.
    const portfolio = $derived(inventory.abstraction === 'portfolioMargin');
    $effect(() => {
      const user = viewAddress();
      const pm = portfolio;
      return untrack(() => {
        if (user !== feedUser) resetAccount();
        feedUser = user;
        if (!user) return;
        return userFeeds(user, pm);
      });
    });
    $effect(() => {
      const user = viewAddress();
      const perDex = orderFeed.perDex;
      const dexes = perDex ? dexNames() : [];
      if (user) return untrack(() => orderFeeds(user, perDex, dexes));
    });
    $effect(() => {
      const user = viewAddress();
      void socket.reconnects;
      if (!user) return;
      let [stop, timer] = [false, 0];
      const seed = (): Promise<void> =>
        seedFills(user).catch((e) => {
          console.warn('fill seed failed, asking again soon', e);
          if (stop) return;
          fills.failed = true;
          timer = window.setTimeout(seed, 15_000 + Math.random() * 15_000);
        });
      untrack(() => {
        fills.seeded = false;
        funding.ready = false;
        void seed();
        void reconcileAll();
      });
      return () => ((stop = true), clearTimeout(timer));
    });
    $effect(() => {
      const user = viewAddress();
      if (!user || spotName(market.coin)) return;
      return socket.subscribe({ type: 'activeAssetData', user, coin: market.coin }, safe('activeAssetData', applyAssetData));
    });
    const marks = $derived(spotCoins());
    $effect(() => {
      const coins = marks ? marks.split(',') : [];
      return untrack(() => {
        const offs = coins.map((coin) => socket.subscribe({ type: 'activeAssetCtx', coin }, safe('spot ctx', applySpotCtx)));
        return () => offs.forEach((off) => off());
      });
    });
    $effect(() => {
      const user = viewAddress();
      let stopped = false, timer: ReturnType<typeof setTimeout>;
      const read = async () => {
        const ok = await loadFees(user);
        if (!stopped) timer = setTimeout(read, ok ? 3_600_000 : 60_000);
      };
      untrack(read);
      return () => ((stopped = true), clearTimeout(timer));
    });
  });
}
