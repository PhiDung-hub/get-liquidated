<script module lang="ts">
  import { EFFORT_NAMES, MODEL_NAMES, type AnnotationChat, type Run, type Step } from '$lib/agent/agent.svelte';
  import { newestOf } from '$lib/agent/choices.svelte';
  import Choices from './Choices.svelte';

  type Num = { n: number; tol: number };
  type Inline = { kind: 'text' | 'code' | 'strong' | 'num'; text: string; num?: Num | null };
  type Levels = (number | null | undefined)[];
  type Block = { gap: boolean } & ({ kind: 'pre'; text: string } | { kind: 'line'; marker: string; lead?: Inline[]; parts: Inline[] });

  export const clock = (t: number) => !t ? '--:--' : new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const NUM = /(^|[^\w.])([-+−]?\$?\d+(?:,\d{3})*(?:\.\d+)?(?:%|bps|[kKmMbBx×smhdw])?)(?!\w)/g;
  const SCALE: Record<string, number> = { k: 1e3, K: 1e3, M: 1e6, b: 1e9, B: 1e9 };
  /** A written number as a price with half its last written digit; null for a percentage, a multiple or a time span. */
  function value(text: string): Num | null {
    const m = /^[-+−]?\$?(\d+(?:,\d{3})*)(\.\d+)?([kK]|M|[bB])?$/.exec(text);
    if (!m) return null;
    const scale = SCALE[m[3]] ?? 1;
    return { n: Number(m[1].replaceAll(',', '') + (m[2] ?? '')) * scale, tol: 0.5 * scale * 10 ** (1 - (m[2]?.length ?? 1)) };
  }
  const numbers = (text: string): Inline[] => text.split(NUM).flatMap((part, i): Inline[] => (!part ? [] : i % 3 === 2 ? [{ kind: 'num', text: part, num: value(part) }] : [{ kind: 'text', text: part }]));
  const real = (levels: Levels) => levels.filter((n): n is number => typeof n === 'number' && n > 0);
  /** A written number is a level when the level rounds to it as written, and never further than 0.2% away. */
  const near = (num: Num, levels: number[]) => levels.some((level) => Math.abs(num.n - level) <= Math.min(num.tol, level * 0.002) + 1e-9);

  /** What a detail (a mark, a ticket, advice) and the numbers in AI text point at each other with: the levels of the detail under the pointer or focus, or the number under the pointer. */
  const linked = $state({ levels: [] as number[], num: null as Num | null });
  export const levelsIn = (...texts: (string | null | undefined)[]) => texts.flatMap((text) => [...(text ?? '').matchAll(NUM)].flatMap((m) => value(m[2])?.n ?? []));
  export const refers = (levels: Levels) => !!linked.num && near(linked.num, real(levels));
  /** Attached to a detail: hovering or focusing it lights the numbers in AI text equal to its levels. */
  export const detail = (levels: () => Levels) => (el: HTMLElement) => {
    const off = new AbortController();
    const set = (on: boolean) => () => (linked.levels = on ? real(levels()) : []);
    for (const [name, on] of [['pointerenter', true], ['focusin', true], ['pointerleave', false], ['focusout', false]] as const) el.addEventListener(name, set(on), { signal: off.signal });
    return () => off.abort();
  };

  const GLYPH = { term: '❯', mark: '◆', ticket: '▸', advice: '✦' };
  const KIND = { term: 'Terminal session', mark: 'Drawn by your AI', ticket: 'Ticket your AI suggests', advice: 'Advice' };

  function inline(text: string): Inline[] {
    const out: Inline[] = [];
    let from = 0;
    for (const m of text.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*/g)) {
      out.push(...numbers(text.slice(from, m.index)), m[1] !== undefined ? { kind: 'code', text: m[1] } : { kind: 'strong', text: m[2] });
      from = m.index + m[0].length;
    }
    return [...out, ...numbers(text.slice(from))];
  }

  function line(raw: string, gap: boolean): Block {
    const bullet = /^\s*(?:[-*]|(\d+\.))\s+(.*)$/.exec(raw);
    if (bullet) return { kind: 'line', gap, marker: bullet[1] ?? '•', parts: inline(bullet[2]) };
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(raw);
    if (heading) return { kind: 'line', gap, marker: '', parts: [{ kind: 'strong', text: heading[1].replaceAll('**', '') }] };
    const lead = /^([A-Z][\w /&-]{0,23}:)(?=\s|$)/.exec(raw);
    return { kind: 'line', gap, marker: '', parts: lead ? [{ kind: 'strong', text: lead[1] }, ...inline(raw.slice(lead[1].length))] : inline(raw) };
  }

  /** The answer's first sentence, or its first line without one: what to do. A long one, or one that ends inside a code or bold span, is only text. */
  function opening(text: string): string {
    const first = /^[^\s#>*`-](?:.*?[.!?](?=\s|$)|.*)/.exec(text)?.[0] ?? '';
    return first.length < 160 && first.split(/`|\*\*/).length % 2 ? first : '';
  }

  /** AI text as plain nodes: fenced blocks, backtick spans, **bold**, bullets, headings, "Label:" lead-ins and tinted numbers only, so nothing it writes becomes a link, an image or markup. */
  function blocks(text: string): Block[] {
    const out: Block[] = [];
    let gap = false;
    const add = (block: Block) => void (out.push(block), (gap = false));
    const lead = opening(text);
    if (lead) add({ kind: 'line', gap, marker: '', lead: inline(lead), parts: inline(text.slice(lead.length).split('\n', 1)[0]) });
    const rest = lead ? text.slice(text.indexOf('\n', lead.length) + 1 || text.length) : text;
    rest.split(/```(?:[^\n`]*\n)?([\s\S]*?)```/).forEach((chunk, i) => {
      if (i % 2) return add({ kind: 'pre', gap, text: chunk.replace(/\n$/, '') });
      // A chunk's first and last pieces are the rest of a fence's line, never a blank line.
      chunk.split('\n').forEach((raw, j, all) => (raw.trim() ? add(line(raw, gap)) : (gap ||= out.length > 0 && j > 0 && j < all.length - 1)));
    });
    return out;
  }

  const TOOLS: Record<string, string> = { annotation_chat: 'Question', chart_context: 'Chart', market: 'Market', candles: 'Candles', flow: 'Flow', account: 'Position', attachment: 'File', mark: 'Drawing', reply_annotation: 'Writing', WebFetch: 'Web page', WebSearch: 'Web search' };
  const wordOf = ({ tool, interval, site }: Step) => interval && ['candles', 'flow'].includes(tool) ? `${interval} ${tool}` : site ?? (Object.hasOwn(TOOLS, tool) ? TOOLS[tool] : tool);
  const secondsOf = (ms: number) => `${ms < 9950 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)} s`;
  /** A long site or tool name is cut in the line, so it leads the tooltip. */
  const detailOf = (s: Step) => [Object.hasOwn(TOOLS, s.tool) ? s.site : s.tool, s.coin, s.n && `${s.n} bars`, s.ms === undefined ? 'running' : s.ok === false ? 'failed' : secondsOf(s.ms)].filter(Boolean).join(' · ');
  /** claude-opus-5-6 reads Opus 5.6; a name typed in the terminal stays as it is. */
  export function modelName(id: string): string {
    const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(id);
    return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : Object.hasOwn(MODEL_NAMES, id) ? MODEL_NAMES[id as keyof typeof MODEL_NAMES] : id;
  }
  export const effortName = (id: string) => (Object.hasOwn(EFFORT_NAMES, id) ? EFFORT_NAMES[id as keyof typeof EFFORT_NAMES].replace(/^[A-Z]/, (c) => c.toLowerCase()) : id);
  /** `41 s · Opus 5.6 high`, without what getliq did not say. */
  const cost = ({ ms, model, effort }: Run, between = '') => [ms !== undefined && `${Math.round(ms / 1000)} s`, between, [model && modelName(model), effort && effortName(effort)].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
  const reads = ({ steps }: Run) => { const n = steps.filter((s) => !['mark', 'reply_annotation'].includes(s.tool)).length; return n ? `${n} read${n === 1 ? '' : 's'}` : ''; };
  export { steps };

  /** How getliq closes a question the trader stopped: a note, never advice. */
  const STOPPED = /^Stopped( before an answer)?\.$/;

  /** Keeps a log at its end while the reader is there, but starts a new answer taller than the log at its first line. */
  export function follower() {
    let stuck = true, at = -1, seen = '';
    const end = (log: HTMLElement) => void (stuck && log.scrollTop !== at && (log.scrollTop = log.scrollHeight));
    return {
      end,
      /** Back to the end; `anew` is for another conversation. */
      stick(anew = false) {
        [stuck, at] = [true, -1];
        if (anew) seen = '';
      },
      scrolled: (log: HTMLElement) => void (stuck = log.scrollHeight - log.scrollTop - log.clientHeight < 40 || log.scrollTop === at),
      /** `answer` is the id of the newest message when it is an answer, else ''. */
      follow(log: HTMLElement, answer: string) {
        const fresh = answer !== seen;
        seen = answer;
        if (fresh) at = -1;
        end(log);
        const first = fresh && answer && stuck && [...log.querySelectorAll('[data-kind=assistant]')].at(-1);
        const over = first ? log.getBoundingClientRect().top - first.getBoundingClientRect().top : 0;
        if (over <= 0) return;
        log.scrollTop -= over;
        at = log.scrollTop;
      }
    };
  }
</script>

{#snippet steps(list: Step[])}
  <p class="steps" data-testid="ai-steps">{#each list as s (s.id)}<span class:now={s.ms === undefined} title={detailOf(s)}><span class={s.ms === undefined ? 'dot' : s.ok === false ? 'sell' : 'buy'} aria-hidden="true">{s.ms === undefined ? '●' : s.ok === false ? '✗' : '✓'}</span> {wordOf(s)}</span>{' '}{/each}</p>
{/snippet}

<script lang="ts">
  import type { Snippet } from 'svelte';
  type Message = AnnotationChat['messages'][number];
  /** `message` is a chat message of `coin`, with what else came with it; `why` folds away under the text; `end` closes a question's last line. */
  let { at, ai = false, system = false, kind, text, title, message, why = message?.reasoning, coin = '', testid, end, children }: { at: number; ai?: boolean; system?: boolean; kind?: 'term' | 'mark' | 'ticket' | 'advice'; text?: string; title?: string; message?: Message; why?: string; coin?: string; testid?: string; end?: Snippet; children?: Snippet } = $props();
  const role = $derived(system ? 'system' : ai ? 'assistant' : 'user');
  // getliq replaces every row with each message it sends; what is worked out from these two then stays.
  const words = $derived(text);
  const time = $derived(at);
  const parsed = $derived(ai && words !== undefined ? blocks(words) : []);
  const asked = $derived(role === 'user' && words !== undefined);
  const when = $derived(new Date(time).toLocaleString());
  const [iso, short] = $derived([new Date(time).toISOString(), clock(time)]);
  const run = $derived(message?.run);
  let open = $state(false);
</script>

{#snippet written(parts: Inline[])}{#each parts as p}{#if p.kind === 'code'}<code>{p.text}</code>{:else if p.kind === 'strong'}<strong>{p.text}</strong>{:else if p.kind === 'num'}{@const num = p.num}<span class="num" class:hit={!!num && near(num, linked.levels)} role="presentation" onpointerenter={() => (linked.num = num ?? null)} onpointerleave={() => (linked.num = null)}>{p.text}</span>{:else}{p.text}{/if}{/each}{/snippet}

<div class="msg" class:asked data-testid="ai-msg" data-role={role} data-kind={kind ?? role}>
  {#if kind}<span class="glyph" aria-hidden="true" title={KIND[kind]}>{GLYPH[kind]}</span>{/if}
  <div class="body" title={asked || ai ? undefined : title ? `${title}\n${when}` : when}>
    {#if ai && STOPPED.test(text ?? '')}<p class="text dim">{text}</p>
    {:else if text !== undefined && ai}
      <div class="text" data-testid={testid}>
        {#each parsed as b}
          {#if b.kind === 'pre'}<pre class:gap={b.gap}><code>{b.text}</code></pre>
          {:else}<div class="ln" class:gap={b.gap} class:li={!!b.marker}>{#if b.marker}<span class="mk">{b.marker}</span>{/if}<span>{#if b.lead}<span class="lead">{@render written(b.lead)}</span>{/if}{@render written(b.parts)}</span></div>{/if}
        {/each}
      </div>
    {:else if text !== undefined}<p class="text" data-testid={system ? 'ai-system' : testid}>{text}{#if asked}<span class="end" title={when}><time datetime={iso}>{short}</time>{' '}{@render end?.()}</span>{/if}</p>{/if}
    {@render children?.()}
    {#if message?.choices && message.seen}<Choices id={message.id} {coin} {at} seen={message.seen} choices={message.choices} newest={at >= newestOf(coin)} />{/if}
    {#if why || run?.steps.length}
      <details class="why" data-testid="ai-why" bind:open>
        <summary data-help-detail={open ? undefined : `${(run && cost(run, reads(run))) || 'Why the AI says so'}\n${when}`}>Why</summary>
        {#if why}<p class="text" data-testid="ai-reasoning" title="A short summary the AI chose to publish, not its private reasoning">{why}</p>{/if}
        {#if run}{@render steps(run.steps)}<p class="cost">{cost(run)}</p>{/if}
      </details>
    {/if}
  </div>
</div>

<style>
  .msg { align-self: stretch; display: flex; align-items: baseline; min-width: 0; }
  .glyph { flex: none; width: 1.5em; font-family: var(--mono); cursor: default; }
  .hit { color: var(--accent); }
  [data-kind='term'] > .glyph { color: var(--ai-term); }
  [data-kind='mark'] > .glyph { color: var(--mark, var(--ai-mark)); }
  [data-kind='ticket'] > .glyph { color: var(--ai-ticket); }
  [data-kind='advice'] > .glyph { color: var(--ai-advice); }
  .body { flex: 1; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
  .text { margin: 0; max-width: 100%; line-height: 1.5; }
  p.text { white-space: pre-wrap; }
  /* The question is a band as wide as its list, which leaves 8px each side, so its words line up with the answer; its time closes the last line, or takes one of its own. */
  .asked { margin: 6px -8px 0; padding: 5px 8px; border-radius: var(--radius); background: var(--surface); }
  .asked p.text { align-self: stretch; display: flow-root; }
  .end { float: right; margin-left: 2ch; color: var(--dim); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .end, .steps, .cost, .why > summary, [data-kind='system'] { font-size: max(8px, 0.917em); }
  [data-kind='system'] .body { align-items: center; color: var(--dim); text-align: center; }
  .lead { color: var(--bright); font-weight: 600; }
  .gap { margin-top: 0.4em; }
  .li { display: grid; grid-template-columns: auto minmax(0, 1fr); column-gap: 1ch; }
  .mk { color: var(--dim); font-family: var(--mono); }
  strong { font-weight: 600; color: var(--bright); }
  code, pre { font-family: var(--mono); }
  pre { margin: 4px 0; white-space: pre-wrap; }
  pre.gap { margin-top: 0.4em; }
  .why { align-self: stretch; }
  .why > summary { width: fit-content; color: var(--dim); cursor: pointer; }
  .why > summary:hover { color: var(--bright); }
  .why > p.text { margin: 2px 0 4px; }
  .cost { margin: 0; color: var(--dim); }
  .steps { margin: 0; color: var(--dim); line-height: 1.6; }
  .steps > span { display: inline-block; max-width: calc(100% - 1.2ch); margin-right: 1.2ch; overflow: hidden; text-overflow: ellipsis; vertical-align: bottom; white-space: nowrap; }
  .steps .now { color: var(--bright); }
  .dot { color: var(--ai-mark); animation: pulse 1.4s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: 0.35; } }
  @media (prefers-reduced-motion: reduce) { .dot { animation: none; } }
</style>
