import { onDestroy } from 'svelte';
import { closing } from '$lib/orders/ticket.svelte';
import { toast } from './toast.svelte';
import { isTouch, phone } from './touch';

export type Modal = { kind: 'close'; coin: string; limit: boolean; pick?: boolean; pct?: number; px?: number; sent?: () => void } | { kind: 'reverse'; coin: string } | { kind: 'trailing'; coin: string } | { kind: 'positionTpsl'; coin: string; focus: 'TP' | 'SL'; tp?: number; sl?: number } | { kind: 'isoMargin'; coin: string } | { kind: 'leverage'; coin: string } | { kind: 'editOrder'; oid: number } | { kind: 'study'; id: string };
export type Overlay = null | 'interval' | 'goto' | 'picker' | 'quick' | 'compare' | 'help' | 'settings' | 'migration' | 'leverage' | 'margin' | 'link' | 'linkImport' | 'linkScan' | 'sweep' | 'aiConnect' | 'copilot' | 'indicators' | 'marketFunding' | 'summary' | Modal;
export type BottomTab = 'positions' | 'balances' | 'orders' | 'fills' | 'funding';
export type SettingsTab = 'execution' | 'hotkeys' | 'display' | 'data';
export const ui = $state({
  overlay: null as Overlay, chartFull: false, bottomTab: 'positions' as BottomTab, bookTab: 'book' as 'book' | 'trades',
  settingsTab: 'execution' as SettingsTab, panelTab: 'trade' as 'trade' | 'ai', intervalInput: '', marketTab: 'chart' as 'chart' | 'book' | 'trades' | 'funding'
});
/** While `held`, Enter and Space on the page do nothing (see noteKey in hotkeys/dispatch.ts). A dialog that closes by itself sets it: the Enter meant for the dialog would be Place ticket. */
export const enter = { held: false };
/** Closes the dialog that calls it, only while it is still up: `/` can replace it mid-send, and a late close would land the rest of the typed market on the page as hotkeys. Call during component init. */
export function closer() {
  let up = true;
  onDestroy(() => (up = false));
  return () => { if (up) ui.overlay = null; };
}
/** A position dialog's one send. Once `gone`, with no send out, the dialog closes. Confirm is refused, with the reason in `blocked`, on an `error`, while a send is out, and for 350 ms after the dialog opens on a touch screen: the tap that opened it lands where Confirm sits, so the second of a double tap, or a key, must not confirm. A centred dialog is live at once. Nothing closes the dialog mid-send, and a send that threw keeps it open. Call during component init. */
export function confirming(error: () => string, send: () => Promise<unknown>, gone: () => boolean) {
  const done = closer();
  let armed = $state(!phone.current && !isTouch());
  let busy = $state(false);
  $effect(() => {
    const t = setTimeout(() => (armed = true), 350);
    return () => clearTimeout(t);
  });
  $effect(() => {
    if (busy || !gone()) return;
    ui.overlay = null;
    enter.held = true;
  });
  const sending = {
    get busy() { return busy; },
    get blocked() { return busy ? 'Submission in progress.' : error() || (armed ? '' : 'Just opened: confirm again in a moment.'); },
    close() { if (!busy) ui.overlay = null; },
    async confirm() {
      if (sending.blocked) return;
      busy = true;
      closing.n++;
      try {
        // `false`: nothing went through and the reason is toasted, so what was typed stays.
        if ((await send()) === false) busy = false;
        else done();
      } catch (e) {
        toast.error((e as Error).message);
        busy = false;
      } finally {
        closing.n--;
      }
    }
  };
  return sending;
}
/** Capture phase, ahead of the hotkey dispatcher: Enter confirms and Esc closes whatever is focused, except a focused button keeps its own Enter. A key `skip` returns true for passes through: by default a repeat, as the held Enter that opened a dialog repeats into it. Call during component init. */
export function dialogKeys(confirm: () => unknown, close: () => unknown, skip = (e: KeyboardEvent) => e.repeat) {
  function onKey(e: KeyboardEvent) {
    if (skip(e)) return;
    const enter = e.code === 'Enter' || e.code === 'NumpadEnter';
    if (e.code !== 'Escape' && !(enter && !(e.target instanceof HTMLButtonElement))) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.code === 'Escape') close();
    else void confirm();
  }
  $effect(() => {
    addEventListener('keydown', onKey, true);
    return () => removeEventListener('keydown', onKey, true);
  });
}
export const modal = (): Modal | null => (ui.overlay !== null && typeof ui.overlay === 'object' ? ui.overlay : null);

export function openSettings(tab: SettingsTab) {
  ui.settingsTab = tab;
  ui.overlay = 'settings';
}
