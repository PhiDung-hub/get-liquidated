import { expiry } from '$lib/transport/clock';
import { DROPPED, socket, TransportError } from '$lib/transport/ws.svelte';
import { l1Digest } from '$lib/signing/l1';
import { signDigest, type Signature } from '$lib/signing/keys';
import { emitter } from '$lib/util/emitter';
import type { Action } from './actions';

export interface Signer { key: Uint8Array; isMainnet: boolean; nextNonce(): number }
export type Status =
  | { resting: { oid: number; cloid?: string } }
  | { filled: { totalSz: string; avgPx: string; oid: number; cloid?: string } }
  | { error: string } | 'waitingForFill' | 'waitingForTrigger' | 'success';

const SIG_FAULT = /does not exist|must deposit/i;

export class ExchangeError extends Error {
  name = 'ExchangeError';
  possibleSigFault: boolean;
  constructor(public layer: 'transport' | 'status', public kind: 'timeout' | 'closed' | 'server' | 'http' | 'limited' | 'rejected', message: string) {
    super(message);
    this.possibleSigFault = SIG_FAULT.test(message);
  }
}

/** The action may have run: it timed out, the socket dropped with it in flight, or HL refused it over the IP rate limit. Only a cloid read or the feeds settle it. */
export const unproven = (e: unknown) => e instanceof ExchangeError && e.layer === 'transport' && (e.kind === 'timeout' || e.kind === 'closed' || e.kind === 'limited');

/** The most orders or cancels one action carries. */
export const BATCH = 50;
export const batches = <T>(list: T[]): T[][] => Array.from({ length: Math.ceil(list.length / BATCH) }, (_, i) => list.slice(i * BATCH, (i + 1) * BATCH));

export const statusError = (s: Status): string | null => (typeof s === 'object' && 'error' in s ? s.error : null);

async function post(body: object, timeoutMs: number): Promise<Status[]> {
  let res: any;
  try {
    res = await socket.post('action', body, timeoutMs);
  } catch (e) {
    if (e instanceof TransportError) throw new ExchangeError('transport', e.kind, e.message);
    throw e;
  }
  if (res?.status === 'err') throw new ExchangeError('status', 'rejected', String(res.response));
  // An unrecognised body doesn't prove the action was rejected, so it reconciles like a dropped socket.
  if (res?.status !== 'ok') throw new ExchangeError('transport', 'closed', `unexpected response ${JSON.stringify(res).slice(0, 200)}`);
  const data = res.response?.data;
  // A one-off action (TWAP, as HL's own client reads it) carries a single status.
  return data?.statuses ?? (data?.status === undefined ? [] : [data.status]);
}

/** Running a cancel twice ends where running it once does. Never add an order, a modify or a margin change, nor leverage: an old value could land on a newer one. */
const REPEATABLE = new Set<Action['type']>(['cancel', 'cancelByCloid']);

/** An action that ran, or with `sure` false may have. */
export const acted = emitter<{ action: Action; sure: boolean }>();

export async function sendAction(signer: Signer, action: Action, timeoutMs = 5000): Promise<Status[]> {
  const send = () => {
    const nonce = signer.nextNonce();
    // One held up on the way must not run after the app has called it not placed. A cancel may run late.
    const expiresAfter = REPEATABLE.has(action.type) ? null : expiry();
    const signature = signDigest(l1Digest(action, nonce, signer.isMainnet, expiresAfter), signer.key);
    return post({ action, nonce, signature, vaultAddress: null, ...(expiresAfter && { expiresAfter }) }, timeoutMs);
  };
  const live = socket.live;
  const statuses = await send().catch((e) => {
    const dead = (e as Error).message === DROPPED || (live && e instanceof ExchangeError && e.kind === 'timeout' && !socket.live);
    if (!dead || !REPEATABLE.has(action.type)) throw e;
    // The first one may have run, so an unproven second changes nothing about that.
    return send().catch((again) => { throw unproven(again) ? e : again; });
  }).catch((e) => {
    if (unproven(e)) acted.emit({ action, sure: false });
    throw e;
  });
  acted.emit({ action, sure: true });
  // An error HL finds before running anything comes once for the whole action.
  const n = 'orders' in action ? action.orders.length : 'cancels' in action ? action.cancels.length : 1;
  return statuses.length === 1 && statusError(statuses[0]) ? Array<Status>(n).fill(statuses[0]) : statuses;
}

/** Starts the error of a cancel nobody answered: it may have run. */
export const UNCONFIRMED = 'not confirmed';
/** Every part goes out at once. One that failed answers its reason for each of its orders; it throws only when none got through, then for one that may have run if there is any. */
/** `done` gets what each batch cancelled as soon as that batch is answered. */
export async function sendCancels<T>(signer: Signer, list: T[], action: (part: T[]) => Action, done?: (cancelled: T[]) => void): Promise<Status[]> {
  const parts = batches(list);
  const sent = await Promise.allSettled(parts.map(async (p) => {
    const statuses = await sendAction(signer, action(p));
    done?.(p.filter((_, i) => statuses[i] === 'success'));
    return statuses;
  }));
  const lost = sent.filter((r) => r.status === 'rejected');
  if (lost.length && lost.length === sent.length) throw (lost.find((r) => unproven(r.reason)) ?? lost[0]).reason;
  return sent.flatMap((r, i) => parts[i].map((_, k) => (r.status === 'fulfilled' ? r.value[k] : { error: `${unproven(r.reason) ? `${UNCONFIRMED}: ` : ''}${r.reason.message}` })));
}

export const sendUserSigned = (action: { nonce: number }, signature: Signature) =>
  post({ action, nonce: action.nonce, signature, vaultAddress: null }, 10_000);
