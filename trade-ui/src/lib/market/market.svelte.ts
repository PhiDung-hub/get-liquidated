import { load, save } from '$lib/util/storage';
import { kindOf, listState, meta, nameOf, restoreSpot, spotName, unlisted, type CoinKind, type Ctx } from './meta.svelte';

const KEY = 'trade-ui:coin';
const stored = load(KEY, 'BTC');
let pending = '';

/** Filled in by the page: importing $app/navigation here would rename this chunk, and all that import it, at every release. */
export const address = { push: (_url: URL, _state: App.PageState) => {}, replace: (_url: URL, _state: App.PageState) => {} };

export const market = $state({ coin: 'BTC', ctx: null as Ctx | null, switchedAt: 0 });

function resolveCoin(name: string) {
  if (meta.byName.has(name)) return name;
  if (!name.includes('/')) return '';
  const pairs = meta.spot.filter((a) => nameOf(a.name) === name);
  return pairs.length === 1 ? pairs[0].name : '';
}

function showCoin(coin: string, push = false, keep = true) {
  pending = '';
  if (coin !== market.coin) {
    market.coin = coin;
    market.ctx = null;
    market.switchedAt = Date.now();
  }
  if (keep) save(KEY, coin);
  const name = nameOf(coin);
  const url = new URL(location.href);
  const label = resolveCoin(name) === coin ? name : coin;
  url.pathname = '/trade/' + encodeURIComponent(label).replaceAll('%2F', '/').replaceAll('%3A', ':').replaceAll('%40', '@');
  if (url.href !== location.href) (push ? address.push : address.replace)(url, {});
}

export function selectCoin(coin: string) {
  if ((!pending && coin === market.coin) || unlisted(coin)) return;
  showCoin(coin, true);
}

function requestedCoin() {
  if (location.pathname === '/') return typeof stored === 'string' && stored ? stored : 'BTC';
  try {
    return decodeURIComponent(location.pathname.slice('/trade/'.length)) || 'BTC';
  } catch {
    return 'BTC';
  }
}

/** A main perp or spot pair in the cached list shows from the first paint. HIP-3 coins wait for readCoin, which takes them from a cached list too. */
export function startCoin() {
  if (spotName(requestedCoin())) restoreSpot();
  const a = meta.byName.get(resolveCoin(requestedCoin()));
  if (a && !a.dex && !a.isDelisted) market.coin = a.name;
}

/** Puts the market on screen back in the URL; one still waiting for its list goes there once that loads. */
export const keepUrl = () => void (pending || showCoin(market.coin, false, false));

export function readCoin() {
  if (location.pathname !== '/' && !location.pathname.startsWith('/trade/')) return;
  pending = requestedCoin();
  const kind = kindOf(pending);
  if (kind === 'perp' && location.pathname === '/') {
    showCoin(pending);
    return;
  }
  return restoreCoin(kind, listState(kind) !== 'loading');
}

export function restoreCoin(kind: CoinKind, final = true) {
  const requested = pending || market.coin;
  if (kindOf(requested) !== kind) return;
  if (!final && kind === 'perp') return;
  const coin = pending && location.pathname !== '/' ? resolveCoin(requested) : requested;
  const asset = meta.byName.get(coin);
  if (asset && !asset.isDelisted) {
    if (pending || asset.spot) showCoin(coin);
    return;
  }
  if (!final) return;
  // A list off or never read can be one failed read at load; the stored coin comes back on the next good load.
  const off = listState(kind) !== 'on';
  showCoin('BTC', false, !off);
  return `${requested} ${off ? kind === 'spot' ? 'needs spot markets' : 'needs HIP-3' : 'is no longer listed'} — showing BTC`;
}
