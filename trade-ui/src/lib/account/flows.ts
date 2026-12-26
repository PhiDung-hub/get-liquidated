import { info } from '$lib/transport/info';
import { arr, num } from '$lib/util/parse';

/** Money that came into the account (above zero) or left it, in USD. */
export interface Flow { t: number; usd: number }

const TYPE = 'userNonFundingLedgerUpdates', SIZE = 2000, PAGES = 3;
const SENT: Record<string, string> = { internalTransfer: 'usdc', subAccountTransfer: 'usdc', send: 'usdcValue', spotTransfer: 'usdcValue' };

/** Zero for what stays in the account's value: moves between its own balances, vaults and staking. */
function moved(d: any, me: string): number {
  const is = (who: unknown) => String(who).toLowerCase() === me;
  if (d.type === 'deposit') return num(d.usdc, 'deposit');
  if (d.type === 'withdraw') return -num(d.usdc, 'withdrawal') - num(d.fee, 'fee');
  // Watching a vault: what its depositors put in and take out.
  if ((d.type === 'vaultDeposit' || d.type === 'vaultCreate') && is(d.vault)) return num(d.usdc, 'vault deposit');
  if (d.type === 'vaultWithdraw' && is(d.vault)) return -num(d.requestedUsd, 'vault withdrawal');
  if (!SENT[d.type] || is(d.user) === is(d.destination)) return 0;
  const usd = num(d[SENT[d.type]], 'transfer');
  const paid = d.type === 'internalTransfer' || (d.type === 'send' && d.feeToken === 'USDC');
  return is(d.user) ? -usd - (paid ? num(d.fee, 'fee') : 0) : usd;
}

type Read = { from: number; last: number; rows: Map<string, Flow> };
const kept = new Map<string, Read>();
/** The latest start that had too many since, by account: not asked again. */
const tooMany = new Map<string, number>();
/** Everything that came in or left since `from`, the oldest first; null when it is more than a few answers hold. Asks only for what is new since the last call. */
export async function flowsSince(user: string, from: number): Promise<Flow[] | null> {
  const me = user.toLowerCase();
  if (from <= (tooMany.get(me) ?? -1)) return null;
  const had = kept.get(me), more = !!had && had.from <= from;
  const read: Read = more ? { ...had, rows: new Map(had.rows) } : { from, last: from, rows: new Map() };
  for (let page = 0; ; page++) {
    if (page === PAGES) return tooMany.set(me, from), null;
    const rows = arr<any>(await info({ type: TYPE, user, startTime: read.last }, 10_000), TYPE);
    for (const r of rows) {
      const t = num(r.time, 'time'), usd = moved(r.delta, me);
      read.last = Math.max(read.last, t);
      if (usd) read.rows.set(`${t}:${r.hash}:${JSON.stringify(r.delta)}`, { t, usd });
    }
    if (rows.length < SIZE) break;
  }
  kept.set(me, read);
  return [...read.rows.values()].filter((f) => f.t >= from).sort((a, b) => a.t - b.t);
}
