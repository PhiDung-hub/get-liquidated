import { tick } from 'svelte';
import { settings } from '$lib/settings/settings.svelte';

/** A theme token's current value. */
export const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Runs f at the start and after each theme change, once the page has the new tokens; call it inside an effect or an effect root. */
export function onTheme(f: () => void) {
  $effect(() => {
    void settings.display.theme;
    let live = true;
    void tick().then(() => live && f());
    return () => { live = false; };
  });
}
