<script lang="ts">
  const DETAIL = '[data-help-detail]';
  const HINT = `abbr[title], [data-help][title], ${DETAIL}`;
  const TITLE = '[title]:not([title=""])';
  const DELAY_MS = 250;
  let tip = $state<{ text: string; x: number; y: number; above: boolean; emphasizeNumbers: boolean } | null>(null);
  let box = $state<HTMLDivElement>();
  let width = $state(0), height = $state(0);

  // An empty title on the hovered child prevents a native tooltip inherited from any ancestor.
  // A mouse shows it after a short hover, never while it drags; a tap shows it at once, and a second tap or a tap elsewhere hides it.
  // Inside a dialog it opens upward: below the label it would sit over Confirm. For one of the co-pilot's choices it opens above them all, so their results stay readable. A tap on the tip only closes it, never presses what it covers, such as Place Order or a size slider.
  $effect(() => {
    let el: HTMLElement | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let updates: MutationObserver | undefined;
    let mouse: { x: number; y: number } | null = null;
    let onTip = false;
    let pressed = { x: 0, y: 0 };
    let native: { target: Element; title: string | null } | null = null;
    const nativeChanges = new MutationObserver(() => {
      if (!native) return;
      const title = native.target.getAttribute('title');
      if (title === '') return;
      native.title = title;
      if (title === null && native.target === el) delete el.dataset.helpText;
      native.target.setAttribute('title', '');
    });
    const restoreNative = () => {
      if (!native) return;
      nativeChanges.disconnect();
      const { target, title } = native;
      if (target.getAttribute('title') === '') {
        if (title === null) target.removeAttribute('title');
        else target.setAttribute('title', title);
      }
      native = null;
    };
    const leave = () => {
      restoreNative();
      clearTimeout(timer);
      updates?.disconnect();
      if (el?.dataset.helpText !== undefined) el.setAttribute('title', el.dataset.helpText), delete el.dataset.helpText;
      el = null;
      tip = null;
    };
    const show = (hit: HTMLElement, delay: number) => {
      el = hit;
      if (hit.hasAttribute('title')) {
        hit.dataset.helpText = hit.getAttribute('title') ?? '';
        hit.removeAttribute('title');
      }
      updates = new MutationObserver(() => {
        const own = hit.getAttribute('title');
        const title = own || (native?.target === hit && native.title);
        if (title) hit.dataset.helpText = title;
        if (own) hit.removeAttribute('title');
        const text = hit.dataset.helpDetail ?? hit.dataset.helpText;
        if (tip && text) tip.text = text;
        else tip = null;
      });
      updates.observe(hit, { attributes: true, attributeFilter: ['title', 'data-help-detail'] });
      timer = setTimeout(() => {
        const text = hit.dataset.helpDetail ?? hit.dataset.helpText;
        if (!text || !hit.isConnected || document.querySelector('[role=tooltip]:not(.help-tip)')) return;
        const choices = hit.closest('.choices'), r = (choices ?? hit).getBoundingClientRect();
        tip = { text, x: r.left + r.width / 2, y: r.bottom + 6, above: !!choices || r.bottom + 120 > innerHeight || !!hit.closest('[role="dialog"]'), emphasizeNumbers: hit.hasAttribute('data-help-numbers') };
        if (tip.above) tip.y = r.top - 6;
      }, delay);
    };
    const hover = (target: Element | null) => {
      restoreNative();
      const hit = target?.closest<HTMLElement>(`${HINT}, [data-help-text]`) ?? target?.closest<HTMLElement>(TITLE) ?? null;
      if (hit !== el) {
        leave();
        if (hit) show(hit, DELAY_MS);
      }
      if (hit && target) {
        native = { target, title: target.getAttribute('title') };
        target.setAttribute('title', '');
        nativeChanges.observe(target, { attributes: true, attributeFilter: ['title'] });
      }
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || e.buttons) return;
      mouse = { x: e.clientX, y: e.clientY };
      hover(e.target instanceof Element ? e.target : null);
    };
    const press = (e: PointerEvent) => {
      pressed = { x: e.clientX, y: e.clientY };
      const r = e.pointerType === 'touch' ? box?.getBoundingClientRect() : undefined;
      onTip = !!r && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      if (onTip) e.stopPropagation();
    };
    const tap = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return void (!el && e.target instanceof Element && hover(e.target));
      mouse = null;
      const hit = onTip ? null : (e.target as Element | null)?.closest?.<HTMLElement>(`abbr, [data-help], ${DETAIL}`) ?? null;
      if (!hit || hit === el) return leave();
      leave();
      if (hit.hasAttribute('title') || hit.matches(DETAIL)) show(hit, 0);
    };
    const lifted = (e: TouchEvent) => {
      if (onTip && e.cancelable) e.preventDefault();
      onTip = false;
    };
    const focus = (e: FocusEvent) => {
      const hit = e.target;
      if (!(hit instanceof HTMLElement) || !hit.matches(`${DETAIL}:focus-visible`) || hit === el) return;
      leave();
      show(hit, 0);
    };
    const unfocus = (e: FocusEvent) => { if (e.target === el && el?.matches(DETAIL)) leave(); };
    const dismiss = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !el?.matches(DETAIL)) return;
      leave();
      e.stopPropagation();
    };
    const moved = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      mouse = { x: e.clientX, y: e.clientY };
      if (e.buttons && el && Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) > 4) leave();
    };
    const scrolled = (e: Event) => {
      if (!el || (e.target instanceof Element && !e.target.contains(el))) return;
      leave();
      if (!mouse) return;
      hover(document.elementFromPoint(mouse.x, mouse.y));
    };
    document.addEventListener('pointerover', over);
    document.addEventListener('pointermove', moved);
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('pointerup', tap);
    document.addEventListener('touchend', lifted);
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', unfocus);
    document.addEventListener('keydown', dismiss);
    addEventListener('scroll', scrolled, true);
    addEventListener('blur', leave);
    return () => {
      leave();
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointermove', moved);
      document.removeEventListener('pointerdown', press, true);
      document.removeEventListener('pointerup', tap);
      document.removeEventListener('touchend', lifted);
      document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', unfocus);
      document.removeEventListener('keydown', dismiss);
      removeEventListener('scroll', scrolled, true);
      removeEventListener('blur', leave);
    };
  });
</script>

<!-- `label<tab>amount` lines: two columns, + green and - red. A line without a tab takes the whole width. -->
{#snippet amounts(text: string)}
  <span class="amounts">
    {#each text.split('\n').map((line) => line.split('\t')) as [label, amount], i (i)}
      {#if amount}<span class="dim">{label}</span> <span class="num" class:buy={amount.startsWith('+')} class:sell={amount.startsWith('-')}>{amount}</span>{:else}<span class="whole">{label}</span>{/if}
    {/each}
  </span>
{/snippet}

{#if tip}
  <!-- Kept on the screen and out of the notch. clamp() applies its minimum last, so a tip taller than the screen shows its start. -->
  <!-- A popover, so it shows over the fullscreen chart and its order lists, which are in the top layer. -->
  <div bind:this={box} popover="manual" {@attach (n) => n.showPopover?.()} bind:offsetWidth={width} bind:offsetHeight={height} class="help-tip" role="tooltip" data-testid="help-tip"
    style:left="clamp(8px + env(safe-area-inset-left), {tip.x - width / 2}px, 100% - {width + 8}px - env(safe-area-inset-right))"
    style:top="clamp(8px + env(safe-area-inset-top), {tip.above ? tip.y - height : tip.y}px, 100% - {height + 8}px - env(safe-area-inset-bottom))">{#if tip.emphasizeNumbers}{#each tip.text.split(/(-?\d[\d,]*(?:\.\d+)?)/) as part, i}{#if i % 2}<strong class="num">{part}</strong>{:else}{part}{/if}{/each}{:else if tip.text.includes('\t')}{@render amounts(tip.text)}{:else}{tip.text}{/if}</div>
{/if}

<style>
  .help-tip {
    position: fixed; right: auto; bottom: auto; margin: 0; z-index: 50; width: max-content; max-width: min(360px, calc(100vw - 16px)); padding: 8px 11px;
    background: var(--surface); color: var(--text); border: 1px solid var(--line); border-radius: var(--radius);
    box-shadow: 0 6px 20px #0006; font-size: max(8px, calc(var(--fs) * 0.95)); line-height: 1.45; white-space: pre-line; overflow-wrap: anywhere; pointer-events: none;
  }
  /* A phone held sideways: a wider, shorter tip ends above the dialog's Confirm. */
  @media (max-height: 500px) { .help-tip { max-width: min(560px, calc(100vw - 16px)); } }
  .amounts { display: grid; grid-template-columns: auto auto; gap: 2px 16px; }
  .amounts .num { text-align: right; }
  .whole { grid-column: 1 / -1; }
  strong { color: var(--bright); font-weight: 700; white-space: nowrap; }
</style>
