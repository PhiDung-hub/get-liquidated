<script lang="ts">
  import { tick, untrack, type Snippet } from 'svelte';
  import { grouping } from '$lib/signing/wire';

  let { label, short, value = $bindable(), testid, ariaLabel, placeholder, readonly = false, inputmode = 'decimal', cut = (t: string) => t, grouped = false, near = 0, suffix }: {
    label: string; short?: string; value: string; testid?: string; ariaLabel?: string; placeholder?: string; inputmode?: 'decimal' | 'numeric'; suffix?: Snippet;
  } & (
    | { readonly: true; cut?: never; grouped?: never; near?: never }
    /** What an editable box may hold, applied as each key lands: Hyperliquid's precision (see signing/wire.ts), never free text. */
    | { readonly?: false; cut: (typed: string) => string; /** A typed 12,500 is 12500; `near` is the market's price, for a price box. */ grouped?: boolean; near?: number }
  ) = $props();

  // A number still being typed ("-", "." or "1.") stays on screen while it reads as the value the parent kept; anything else the parent changed replaces it.
  const num = (t: string) => Number(/^\s*-?\.?\s*$/.test(t) ? 0 : t);
  const same = (typed: string, v: string) => typed === v || (!typed.trim() === !v.trim() && /^\s*-?\d*\.?\d*\s*$/.test(typed) && num(typed) === num(v));
  let text = $state(untrack(() => value));
  let input = $state<HTMLInputElement>();
  $effect.pre(() => {
    const v = value;
    untrack(() => {
      if (same(text, v)) return;
      text = v;
      // Selected, so the next key replaces a figure that changed under the caret instead of editing its digits.
      if (input && document.activeElement === input) void tick().then(() => input?.select());
    });
  });
  const group = grouping();
  function typed(e: Event & { currentTarget: HTMLInputElement }) {
    const el = e.currentTarget;
    const plain = cut(el.value);
    const t = grouped ? group(text, el.value, cut, near) : plain;
    const caret = t === plain ? cut(el.value.slice(0, el.selectionStart ?? el.value.length)).length : t.length;
    value = t;
    text = same(t, value) ? t : value;
    if (el.value === text) return;
    el.value = text;
    if (text === t) el.setSelectionRange(caret, caret);
  }

  let tight = $state(false);
  /** The full label stays laid out (transparent) while the short one is drawn over it, so the fit test never flips the layout it measures. */
  function fitLabel(el: HTMLElement) {
    void label;
    const ro = new ResizeObserver(() => (tight = el.scrollWidth > el.clientWidth || el.offsetHeight > el.parentElement!.clientHeight));
    ro.observe(el);
    ro.observe(el.parentElement!);
    return () => ro.disconnect();
  }
</script>

<label class="ui-field field" class:readonly style:--typed={text.length}>
  <span class="label" class:tight={tight && !!short} data-short={short} {@attach short && fitLabel}>{label}</span>
  {#if readonly}
    <span class="value" data-testid={testid} aria-label={ariaLabel ?? label}>{value}</span>
  {:else}
    <input bind:this={input} data-testid={testid} aria-label={ariaLabel ?? label} {inputmode} {placeholder} autocomplete="off" spellcheck="false" style:--chars={Math.max(text.length, placeholder?.length ?? 0)} value={text} oninput={typed} />
  {/if}
  {#if suffix}<span class="suffix">{@render suffix()}</span>{/if}
</label>

<style>
  .field { display: flex; flex-shrink: 0; align-items: center; gap: 4px; height: var(--ctl); padding: 0 8px; color: var(--dim); }
  .label { flex-shrink: 1000; min-width: 0; overflow: hidden; text-align: left; text-overflow: ellipsis; white-space: nowrap; }
  .label.tight { position: relative; color: transparent; }
  .label.tight::after { content: attr(data-short); position: absolute; top: 50%; left: 0; transform: translateY(-50%); max-width: 100%; overflow: hidden; text-overflow: ellipsis; color: var(--dim); }
  input, .value { flex: 1; min-width: 0; text-align: right; color: var(--bright); font-variant-numeric: tabular-nums; }
  input { flex: 1 1 calc(var(--typed) * 1ch + 1ch); height: 100%; padding: 0; background: none; border: 0; border-radius: 0; outline: none; caret-color: var(--bright); }
  /* A digit's width for every character is a little too much for a figure with a point, and took the label's room. */
  @supports (field-sizing: content) { input:where(:not(:placeholder-shown)) { flex-basis: auto; field-sizing: content; } }
  .suffix { display: inline-flex; align-items: center; align-self: stretch; color: var(--bright); white-space: nowrap; }
  @media (max-width: 900px), (pointer: coarse) and (max-height: 500px) {
    .field { padding: 0 6px; }
    input, .value { min-width: 3ch; }
    input { flex: 1 1 calc(var(--chars) * 1ch + 1ch); field-sizing: fixed; }
  }
</style>
