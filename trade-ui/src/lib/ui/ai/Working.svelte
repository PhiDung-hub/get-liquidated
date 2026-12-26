<script lang="ts">
  import { agent, companion, connection, copyRequest, retryAnswer, stopAnswer, WAKE, type Mark, type Step } from '$lib/agent/agent.svelte';
  import { steps } from './AiMessage.svelte';

  /** What happens to an open question asked `at`, where its answer will appear. Without a mark: the conversation is being compacted. */
  let { mark, at, testid = 'ai-waiting' }: { mark?: Pick<Mark, 'id' | 'coin'>; at?: number; testid?: string } = $props();
  let now = $state(Date.now());
  $effect(() => {
    const t = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(t);
  });
  /** The running session the question was handed to. */
  const sent = $derived(mark && agent.commands.find((c) => c.message.startsWith(WAKE) && c.message.includes(`markId ${mark.id} `) && ['sending', 'sent', 'received'].includes(c.status) && c.created >= (at ?? 0) && connection.now - c.created < 180_000));
  const queue = $derived(agent.answerer?.answering ?? []);
  /** A run that has answered all it was started for says nothing about a question asked since. */
  const mine = (from: number) => agent.chats.find((c) => c.mark.id === mark?.id)?.messages.some((q, _, all) => q.role === 'user' && q.created <= from && !all.some((r) => r.replyTo === q.id));
  const run = $derived(agent.run && agent.run.markId === mark?.id && mine(agent.run.at) ? agent.run : null);
  const answering = $derived(!mark || !!run || queue.includes(mark.id));
  let taken = $state(false);
  $effect(() => { if (answering) taken = true; });
  // Every question getliq will answer is in answering, but a new one can be stored just before the state that lists it.
  const compacting = $derived(!!mark && queue[0] === '/compact');
  const failed = $derived(!!agent.answerer && !answering && !compacting && (taken || now - (at ?? now) > 5000));
  const done = $derived<Step[]>(run ? run.steps : companion.tune || !answering || !at ? [] : connection.calls.filter((c) => c.at >= at).reverse().map((c) => ({ id: String(c.id), tool: c.tool, at: c.at, ms: c.durationMs, ok: c.status === 'ok' })));
  const word = $derived(queue[0] === '/compact' || run?.state === 'compacting' ? 'Compacting' : run?.state === 'busy' ? 'Claude is busy'
    : run ? (run.steps.some((s) => s.ms === undefined) ? 'Working' : 'Thinking') : mark && queue.indexOf(mark.id) > 0 ? 'Queued' : answering ? 'Working' : 'Waiting');
  const seconds = $derived(at === undefined ? 0 : Math.max(0, Math.round((now - (run?.at ?? at)) / 1000)));
  let sending = $state(false);
  // A stop stays pressed until the run has ended.
  $effect(() => { void answering; sending = false; });
  const once = (f: (id: string) => Promise<boolean>) => async (e: MouseEvent & { currentTarget: HTMLButtonElement }) => {
    if (e.detail) e.currentTarget.blur();
    if (sending || !mark) return;
    sending = true;
    if (!(await f(mark.id)) || f === retryAnswer) sending = false;
  };
  let copied = $state<'' | 'Copied' | 'Copy failed'>('');
  const copy = async () => { try { await navigator.clipboard.writeText(copyRequest(mark!)); copied = 'Copied'; } catch { copied = 'Copy failed'; } };
</script>

<div class="work" aria-live="off" data-testid={testid}>
  {#if failed}
    <p class="head failed"><span class="sell" role="status">✗ {agent.answerer?.error ?? (companion.tune ? 'Not answered.' : 'Not answered. Ask again to retry.')}</span>
      {#if companion.tune}<button type="button" class="again" data-testid="ai-retry-answer" disabled={sending} onclick={once(retryAnswer)}>Ask again</button>{/if}</p>
  {:else if agent.answerer}
    <p class="head"><span class="dot" aria-hidden="true">●</span> <span role="status">{word}</span>{#if at !== undefined && !compacting}<span class="dim" aria-hidden="true">{seconds} s</span>{/if}
      {#if companion.tune && answering && mark}<button type="button" class="stop" data-testid="ai-stop" aria-label="Stop" title={sending ? 'Stopping…' : 'Stop'} disabled={sending} onclick={once(stopAnswer)}>■</button>{/if}</p>
    {#if done.length}{@render steps(done)}{/if}
  {:else}
    <p class="head"><span class="dot" aria-hidden="true">●</span> <span role="status" title={sent ? `Session ${sent.sessionId}. Its reply appears here.` : 'Waiting for your local AI client to read and reply.'}>{sent ? `Sent to ${sent.client === 'codex' ? 'Codex' : 'Claude Code'}` : 'Waiting for your AI'}</span><span class="dim" aria-hidden="true">{seconds} s</span>
      {#if !sent}<button type="button" class="again" data-testid="ai-copy-request" title="Copy the request and paste it into Codex or Claude" onclick={copy}>{copied || 'Copy request'}</button>{/if}</p>
  {/if}
</div>

<style>
  .work { align-self: stretch; margin-top: 6px; }
  p { margin: 0; }
  .head { display: flex; align-items: baseline; gap: 0 1ch; color: var(--bright); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  .failed { flex-wrap: wrap; }
  .dot { color: var(--ai-mark); animation: pulse 1.4s ease-in-out infinite; }
  .stop { margin-left: auto; padding: 0 8px; color: var(--text); line-height: 1.6; }
  .stop:hover:not(:disabled) { color: var(--sell-text); }
  .again { flex: none; padding: 0; background: none; color: var(--accent); }
  @keyframes pulse { 50% { opacity: 0.35; } }
  @media (prefers-reduced-motion: reduce) { .dot { animation: none; } }
</style>
