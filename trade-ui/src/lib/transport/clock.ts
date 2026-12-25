/** The latest time in Hyperliquid's messages, how far the last message was ahead of this computer's clock, and the most any was (a late message reads as less). */
let [latest, last, ahead] = [-Infinity, -Infinity, -Infinity];
export function heard(time: unknown) {
  if (!Number.isSafeInteger(time)) return;
  latest = Math.max(latest, time as number);
  last = (time as number) - Date.now();
  ahead = Math.max(ahead, last);
}

/** How long ago Hyperliquid sent a message with this time. */
export const age = (time: number) => Date.now() + ahead - time;

/** Hyperliquid's time as this computer's clock puts it, and the latest it gave itself. */
export const serverNow = () => Date.now() + (ahead === -Infinity ? 0 : ahead);
export const lastHeard = () => latest;

const LIFE_MS = 10_000;
/** How long to wait for the answer of an action that must not run twice: by then Hyperliquid refuses one it has not run. */
export const LAST_ANSWER_MS = LIFE_MS + 1000;
/**
 * When Hyperliquid refuses an action signed now; null until a message has told its time.
 * Up to a minute behind is taken for late messages, as after an outage, not for a fast computer: an expiry too early would refuse every order, a Close included.
 */
export const expiry = (): number | null => (ahead === -Infinity ? null : Date.now() + (ahead > -60_000 ? Math.max(ahead, 0) : ahead) + LIFE_MS);
/** Whether an action with that expiry can no longer run: Hyperliquid's own time has passed it, or with no messages arriving, this computer's as the last one put it. */
export const expired = (until: number, live: boolean) => (live ? latest > until + 1000 : Date.now() + last > until + 2000);
