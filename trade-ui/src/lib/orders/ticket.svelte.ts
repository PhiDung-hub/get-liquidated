import type { Tif } from '$lib/exchange/actions';
import { roundSz } from '$lib/signing/wire';
import type { Interval } from '../../../../agent/src/wire.ts';
import { settings, type SizeUnit, type TICKET_KINDS } from '$lib/settings/settings.svelte';

export type TicketKind = (typeof TICKET_KINDS)[number];
export type TriggerKind = Exclude<TicketKind, 'market' | 'limit' | 'scale' | 'chase' | 'candle'>;

export const ticket = $state({
  kind: settings.panel.kind, isBuy: true, size: 0, unit: settings.panel.sizeUnit as SizeUnit, basis: 'balance' as 'balance' | 'position',
  px: '', trigger: '', tif: 'Gtc' as Tif, reduceOnly: false, tpsl: false, tp: '', sl: '', scaleCount: '', scaleSkew: '',
  interval: '1h' as Interval, above: true
});

/** The limit price the ticket filled in by itself, '' once another is picked. */
export const autoPx = { text: '' };

/** The ticket's send in flight and its last error. */
export const placing = $state({ busy: false, error: '' });
/** Sends confirmed in a position dialog and still in flight. */
export const closing = $state({ n: 0 });
/** Candle-close orders due now: a hidden page takes the signer for them. */
export const firing = $state({ n: 0 });

/** `szDecimals` is the selected coin's; USD and % sizes keep 2 places. A step up under one lot adds a whole lot, and a % stops at 100. */
export function nudgeSize(dir: 1 | -1, szDecimals: number) {
  const { size, unit } = ticket;
  const next = roundSz(Math.max(0, Number((size * (1 + dir * settings.sizeStep)).toPrecision(6))), unit === 'coin' ? szDecimals : 2);
  if (unit === 'pct') ticket.size = Math.min(100, next);
  else ticket.size = unit === 'coin' && dir > 0 && size > 0 && next === size ? roundSz(size + 10 ** -szDecimals, szDecimals) : next;
}
