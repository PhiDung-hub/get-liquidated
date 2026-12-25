<script lang="ts">
  import { onDestroy } from 'svelte';
  import { armed, HOUR, reload, use, used, view, type View } from '$lib/agent/choices.svelte';
  import type { Choice, Seen } from '$lib/agent/agent.svelte';
  import type { OpenOrder } from '$lib/account/orders.svelte';
  import { cancelOpenOrder, chaseHolding } from '$lib/orders/chase.svelte';
  import { cancelOrders } from '$lib/orders/execute';
  import { enter } from '$lib/ui/state.svelte';
  import { pressedOn } from '$lib/ui/touch';

  /** What the trader can do after an answer: `id` is its message, `at` when it was given, `newest` whether nothing newer replaced it. */
  let { id, coin, at, seen, choices, newest }: { id: string; coin: string; at: number; seen: Seen; choices: Choice[]; newest: boolean } = $props();
  const ARM_MS = 500, HOLD_MS = 8000, FILLS = 'Fills at once';
  // The panel and the chart's own chat can show one answer at once; only the copy pressed is armed.
  const me = $props.id();

  let now = $state(Date.now());
  $effect(() => {
    if (!newest) return;
    const t = setInterval(() => (now = Date.now()), 15_000);
    return () => clearInterval(t);
  });
  const live = $derived(newest && now - at < HOUR);
  const read = (i: number) => view(choices[i], coin, seen, (text) => use(`${id}:${i}`, text), live);
  const rows = $derived(choices.map((c, i) => {
    const v = read(i), was = used.list[`${id}:${i}`];
    return { c, i, v, done: v.done ?? was?.text, was };
  }).filter((r) => r.done || live));
  // Once each: with storage blocked it stays unsaved.
  const kept = new Set<number>();
  $effect(() => rows.forEach(({ i, v, was }) => v.keep && !was && !kept.has(i) && (kept.add(i), use(`${id}:${i}`, v.done!))));
  /** A reason that turns several choices off is said once; each button's tooltip has it. */
  const said = (i: number, why: string) => rows.find((r) => !r.done && r.v.off?.[0] === why)?.i === i;

  /** What a cancel would cancel: an order a chase places again keeps its cloid, not its id. */
  const oids = (v: View | undefined) => v?.orders?.map((o) => o.cloid ?? o.oid).join() ?? '';
  const target = $derived(rows.find((r) => armed.key === `${me}:${r.i}` && !r.v.off && !r.done));
  const aim = $derived(oids(target?.v));
  let held = { oids: '', at: 0 };
  let busy = $state(-1);
  const mine = () => armed.key.startsWith(`${me}:`);
  const drop = () => void (mine() && (armed.key = ''));
  /** Dropped by itself: the Enter meant for the button would then be the Place ticket key. */
  const lapse = () => void (mine() && ((enter.held = true), drop()));
  onDestroy(lapse);
  // Armed until Esc, a press elsewhere, 8 s, or a change in what it would cancel.
  $effect(() => {
    if (!mine()) return;
    if (!aim || aim !== held.oids) return lapse();
    const off = new AbortController(), on = { signal: off.signal, capture: true };
    addEventListener('keydown', (e) => {
      // After a mouse press nothing has the focus, and there Enter is the Place ticket key.
      if (e.key !== 'Escape' && !((e.key === 'Enter' || e.key === ' ') && e.target === document.body)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'Escape') drop();
    }, on);
    addEventListener('pointerdown', (e) => void ((e.target as Element).closest?.('[data-armed]') || drop()), on);
    const t = setTimeout(lapse, HOLD_MS);
    return () => (off.abort(), clearTimeout(t));
  });

  /** An order a chase holds goes through the chase, which would place it again; the rest go in one action. */
  async function cancelAll(orders: OpenOrder[]) {
    const chased = (o: OpenOrder) => !!o.cloid && !!chaseHolding(o.coin, o.side === 'B', o.cloid);
    const plain = orders.filter((o) => !chased(o));
    const [stopped, { n }] = await Promise.all([Promise.all(orders.filter(chased).map(cancelOpenOrder)), plain.length ? cancelOrders(plain) : { n: 0 }]);
    return stopped.filter(Boolean).length + n;
  }
  async function cancel(i: number, orders: OpenOrder[]) {
    busy = i;
    drop();
    const n = await cancelAll(orders).finally(() => (busy = -1));
    if (n) use(`${id}:${i}`, `Cancelled ${n}${n < orders.length ? ` of ${orders.length}` : ''}`);
  }
  /** Everything is read again here, and the button does only what it said when it was pressed. */
  function press(e: MouseEvent & { currentTarget: HTMLButtonElement }, i: number, label: string) {
    if (e.detail) e.currentTarget.blur();
    now = Date.now();
    const v = read(i);
    if (!live || busy >= 0 || v.off || v.done || v.label !== label) return;
    if (choices[i].kind !== 'cancel') return v.open();
    if (armed.key !== `${me}:${i}`) {
      held = { oids: oids(v), at: performance.now() };
      armed.key = `${me}:${i}`;
    } else if (performance.now() - held.at >= ARM_MS && pressedOn(e, held.at) && oids(v) === held.oids) void cancel(i, v.orders!);
  }
  const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
</script>

<svelte:window onstorage={reload} />

{#if rows.length}
  <div class="choices" aria-live="off"><ul data-testid="ai-choices" aria-label="What you can do">
    {#each rows as { c, i, v, done, was } (i)}
      {@const on = target?.i === i}
      {@const sure = c.kind === 'cancel' ? `Confirm: cancel ${v.orders?.length ?? 0}` : ''}
      {#if done}
        <li data-testid="ai-choice-done" title={was && time(was.at)}><span><span class="buy">✓</span> {done}</span><span class="warn">{was ? '' : v.warn.join(' · ')}</span></li>
      {:else}
        <li data-testid={v.off ? 'ai-choice-off' : 'ai-choice'} title={v.off?.[1] ?? v.title}>
          <button type="button" class:pick={c.recommended && !v.off} class:sure={on} data-kind={c.kind} data-armed={on || undefined} disabled={!!v.off || busy === i} title={v.off?.[1] ?? v.title}
            onclick={(e) => press(e, i, v.label)} onkeydown={(e) => e.repeat && (e.key === 'Enter' || e.key === ' ') && e.preventDefault()}><span class="fit" data-alt={sure}>{busy === i ? 'Cancelling…' : on ? sure : v.label}</span></button>
          <span class="beside"><span>{#if v.off}{said(i, v.off[0]) ? v.off[0] : ''}{:else}{#if v.beside.length}<span class="num">{#each v.beside as part}<span class={part.tone}>{part.text}</span>{/each}</span>{/if}{#if v.fills}<span class="warn">{FILLS}</span>{/if}{#each v.warn as text}<span class="warn">{text}</span>{/each}{#if v.filled}<span>In ticket</span>{/if}{/if}</span>
            <span class="room" aria-hidden="true">{#if v.beside.length}<span class="num" data-text={v.beside.map((part) => part.text).join('')}></span>{/if}{#if v.fills !== undefined}<span data-text={FILLS}></span>{/if}</span></span>
        </li>
      {/if}
    {/each}
  </ul></div>
{/if}

<style>
  .choices { container-type: inline-size; align-self: stretch; margin: 6px 0 2px; }
  ul { display: grid; gap: 6px 8px; margin: 0; padding: 0; list-style: none; }
  li { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; min-width: 0; }
  @container (max-width: 20em) { .beside { flex-basis: 100%; min-height: 1lh; } }
  @container (min-width: 26em) {
    ul { grid-template-columns: fit-content(70%) minmax(0, 1fr); }
    li { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; }
    button { justify-self: stretch; }
  }
  button { min-width: 11em; min-height: calc(var(--fs) * 2); padding: 0 10px; border: 1px solid var(--line); color: var(--bright); font-weight: 500; line-height: 1.3; }
  button:hover:not(:disabled) { background: none; color: var(--accent); }
  .pick { border-color: transparent; background: var(--accent); color: var(--bg); font-weight: 600; }
  .pick:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 88%, var(--bright)); color: var(--bg); }
  .sure, .sure:hover:not(:disabled) { border-color: transparent; background: var(--warn-text); color: var(--bg); font-weight: 600; }
  button:disabled { opacity: 1; background: none; color: var(--dim); }
  /* Both labels are laid out, so arming never moves what is under the pointer. */
  .fit { display: inline-grid; }
  .fit::after { content: attr(data-alt); height: 0; overflow: hidden; visibility: hidden; font-weight: 600; }
  .beside { display: grid; align-items: center; min-width: 0; color: var(--dim); }
  .beside > span { grid-area: 1 / 1; display: flex; flex-wrap: wrap; gap: 0 12px; min-width: 0; }
  /* What price alone adds or takes away is laid out all the time, so it never moves a button. */
  .room { visibility: hidden; }
  .room > ::before { content: attr(data-text); }
  .num { white-space: nowrap; }
  .warn { color: var(--warn-text); }
  @media (pointer: coarse) { button { min-height: max(36px, calc(var(--fs) * 2)); } }
</style>
