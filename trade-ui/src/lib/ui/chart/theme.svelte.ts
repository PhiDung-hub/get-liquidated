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

export const chartColours = () => ({
  layout: { background: { color: css('--panel') }, textColor: css('--chart-axis'), fontFamily: css('--mono'), panes: { separatorColor: css('--gutter'), separatorHoverColor: css('--line') } },
  grid: { vertLines: { color: css('--gutter') }, horzLines: { color: css('--gutter') } },
  timeScale: { borderColor: css('--line') },
  rightPriceScale: { borderColor: css('--line') }
});

let ruler: CanvasRenderingContext2D | undefined;
/** The width of a price axis that holds the widest of these labels. lightweight-charts has no maximum axis width and a label's width depends on the pane height, so charts floor their axes at this. */
export function axisWidth(font: number, labels: string[]) {
  ruler ??= document.createElement('canvas').getContext('2d')!;
  ruler.font = `${font}px ${css('--mono')}`;
  const w = Math.ceil(11 + font * 5 / 6 + Math.max(...labels.map((l) => ruler!.measureText(l).width)));
  return w + w % 2;
}
