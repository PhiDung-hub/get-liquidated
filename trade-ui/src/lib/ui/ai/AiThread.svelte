<script module lang="ts">
  type Pending = { key: number; name: string; image: boolean; size: number; thumb?: string; id?: string; error?: string };
  const composer = $state({ draft: '', target: '', files: [] as Pending[], help: [] as number[] });
  const COMMANDS = [
    { name: 'compact', description: 'summarise this chat' },
    { name: 'clear', description: 'start a new one' },
    { name: 'help', description: 'show this' }
  ] as const;
  type Slash = (typeof COMMANDS)[number];
  const HELP = COMMANDS.map((c) => `/${c.name} ${c.description}`).join(' · ');
  let attachSeq = 0;
  export const choosePromptDestination = (target: string) => (composer.target = target);
  export const onDock = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files') && !!(e.target as Element | null)?.closest?.('.copilot');
</script>

<script lang="ts">
  import { agent, annotationChat, askBlocked, askNow, ATTACH_NEEDS, companion, connection, sendTerminal, SESSION_NEEDS, sessionCommand, terminalSessions, uploadAttachment, WAKE, type Advice, type Attachment, type Mark, type Suggestion } from '$lib/agent/agent.svelte';
  import { levels as kept, newestOf, noteLevels, offered } from '$lib/agent/choices.svelte';
  import { market } from '$lib/market/market.svelte';
  import { meta, nameOf } from '$lib/market/meta.svelte';
  import { isTouch } from '$lib/ui/touch';
  import { fmtPx } from '$lib/util/format';
  import AiMessage, { detail, follower, levelsIn, refers } from './AiMessage.svelte';
  import Choices from './Choices.svelte';
  import ModelMenu from './ModelMenu.svelte';
  import SuggestionCard from './SuggestionCard.svelte';
  import Working from './Working.svelte';

  type Message = (typeof agent.chats)[number]['messages'][number];
  type Command = (typeof agent.commands)[number];
  type ChatRow = { kind: 'chat'; key: string; at: number; mark: Mark; message: Message };
  type Row = ChatRow
    | { kind: 'command'; key: string; at: number; command: Command }
    | { kind: 'advice'; key: string; at: number; entry: Advice }
    | { kind: 'ticket'; key: string; at: number; s: Suggestion }
    | { kind: 'mark'; key: string; at: number; mark: Mark }
    | { kind: 'system'; key: string; at: number; text: string; title?: string };

  const OPEN = ['sending', 'sent', 'received'];
  const TONE = { support: 'var(--buy-text)', resistance: 'var(--warn-text)', invalidation: 'var(--sell-text)', neutral: null };
  const statuses = { sending: 'Sending to terminal', sent: 'Sent to terminal', received: 'Read by AI', replied: 'Replied', failed: 'Delivery unconfirmed' };
  /** What happened to the conversation, in a few words; getliq's own sentence is the tooltip. */
  function noteText({ kind, text }: { kind: string; text: string }) {
    const sizes = /\S+ → \S+ tokens/.exec(text)?.[0];
    if (sizes) return `${kind === 'auto' ? 'Long chat summarised' : 'Summarised'} · ${sizes}`;
    return ['clear', 'restart'].includes(kind) ? 'New conversation' : kind === 'effort' ? 'Effort not supported · run claude update' : text;
  }
  const finite = (t: unknown) => (Number.isFinite(t) ? (t as number) : 0);
  const price = (mark: Mark, px: number) => fmtPx(px, meta.byName.get(mark.coin)?.szDecimals, meta.byName.get(mark.coin)?.spot);

  const all = $derived<Row[]>([
    ...agent.chats.filter((c) => c.mark.coin === market.coin).flatMap((c) => c.messages.map((message): Row => ({ kind: 'chat', key: `c:${c.mark.id}:${message.id}`, at: message.created, mark: c.mark, message }))),
    ...agent.commands.filter((c) => !c.message.startsWith(WAKE)).map((command): Row => ({ kind: 'command', key: `t:${command.id}`, at: command.created, command })),
    ...agent.advice.filter((entry) => !entry.coin || entry.coin === market.coin).map((entry): Row => ({ kind: 'advice', key: `a:${entry.id}`, at: entry.created, entry })),
    ...agent.suggestions.map((s): Row => ({ kind: 'ticket', key: `s:${s.id}`, at: s.created, s })),
    ...agent.marks.filter((mark) => mark.coin === market.coin && mark.author !== 'user' && !offered(mark)).map((mark): Row => ({ kind: 'mark', key: `m:${mark.id}`, at: finite(mark.created), mark })),
    ...(agent.answerer?.session?.notes ?? []).map((note): Row => ({ kind: 'system', key: `n:${note.id}`, at: note.at, text: noteText(note), title: note.text })),
    ...composer.help.map((at, i): Row => ({ kind: 'system', key: `h:${i}`, at, text: HELP }))
  ].sort((a, b) => a.at - b.at));
  const DREW_MS = 10_000;
  /** One turn is one block: the question, its answer, then what the AI drew or advised meanwhile; a note about the conversation goes above it. */
  const rows = $derived.by(() => {
    const chats = all.filter((row): row is ChatRow => row.kind === 'chat');
    const turns = chats.filter((row) => row.message.role === 'user').map((q) => ({ q, answers: chats.filter((r) => r.message.replyTo === q.message.id) }));
    const open = (q: ChatRow) => !!agent.answerer?.answering.includes(q.mark.id);
    const end = (answers: ChatRow[]) => answers.at(-1)?.at ?? Infinity;
    const place = (row: Row): [turn: number, rank: number] => {
      const mine = turns.findIndex(({ q, answers }) => row === q || (row.kind === 'chat' && answers.includes(row)));
      if (mine >= 0) return [turns[mine].q.at, row === turns[mine].q ? 1 : 2];
      const during = row.kind === 'chat' || row.kind === 'command' ? undefined : turns.filter(({ q, answers }) => row.at >= q.at && (answers.length ? row.at <= end(answers) + (row.kind === 'system' ? 0 : DREW_MS) : open(q)))
        // Of an old question answered late and the one in between, the one answered first.
        .reduce<(typeof turns)[number] | undefined>((a, b) => (a && end(a.answers) <= end(b.answers) ? a : b), undefined);
      return during ? [during.q.at, row.kind === 'system' ? 0 : 3] : [row.at, 1];
    };
    return all.map((row) => ({ row, at: place(row) })).sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1]).map(({ row }) => row);
  });
  const questions = $derived(rows.filter((row): row is ChatRow => row.kind === 'chat' && row.message.role === 'user'));
  const anchors = $derived(new Set(questions.filter((row, i) => row.mark.id !== questions[i - 1]?.mark.id).map((row) => row.key)));
  /** Questions still without an answer: the last one, and any getliq has queued. */
  const pending = $derived(new Set(questions.filter((q, i) => !agent.chats.some((c) => c.messages.some((m) => m.replyTo === q.message.id))
    && (i === questions.length - 1 || (!!agent.answerer?.answering.includes(q.mark.id) && !questions.slice(i + 1).some((later) => later.mark.id === q.mark.id)))).map((row) => row.key)));
  const sent = $derived(rows.flatMap((row) => (row.kind === 'command' ? [row.command.message] : row.kind === 'chat' && row.message.role === 'user' ? [row.message.text] : [])));
  const span = (mark: Mark) => (mark.a === null ? '' : mark.b === null ? price(mark, mark.a) : `${price(mark, mark.a)}–${price(mark, mark.b)}`);
  const anchor = (mark: Mark) => (mark.author !== 'user' ? mark.label : `${span(mark)}${mark.interval ? ` · ${mark.interval}` : ''}`);
  $effect(() => noteLevels());

  const MAX_FILES = 4, EDGE = 1568, TEXT_CAP = 32_768, IMAGE_CAP = 2_097_152;
  const kib = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} KiB`;
  /** "[Image #1]", "[File #1]": counted per kind in the order attached, which is the order the AI reads them in. */
  const tags = (images: boolean[]) => images.map((image, i) => `[${image ? 'Image' : 'File'} #${images.slice(0, i + 1).filter((k) => k === image).length}]`);
  const sentTags = (list: Attachment[]) => tags(list.map((a) => a.type !== 'text/plain')).map((tag, i) => `${tag} ${list[i].name}`).join(' · ');
  const draftTags = $derived(tags(composer.files.map((f) => f.image)));

  function redraw(bitmap: ImageBitmap, edge: number) {
    const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
    const canvas = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(bitmap.width * scale)), height: Math.max(1, Math.round(bitmap.height * scale)) });
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas;
  }
  const jpeg = (canvas: HTMLCanvasElement, quality: number) => new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', quality));
  /** What is uploaded in place of the file: an image redrawn as a JPEG of at most 1568px, which drops EXIF and every other embedded field; anything else only as short UTF-8 text. */
  async function prepare(file: File): Promise<{ blob: Blob; thumb?: string }> {
    if (!file.size) throw new Error('empty file');
    if (file.type.startsWith('image/')) {
      const bitmap = await createImageBitmap(file).catch(() => { throw new Error('not an image this browser can read'); });
      const canvas = redraw(bitmap, EDGE);
      const fine = await jpeg(canvas, 0.9);
      const blob = fine && fine.size <= IMAGE_CAP ? fine : await jpeg(canvas, 0.6);
      const thumb = redraw(bitmap, 48).toDataURL('image/jpeg', 0.7);
      bitmap.close();
      if (!blob || blob.size > IMAGE_CAP) throw new Error('too large even after resizing');
      return { blob, thumb };
    }
    if (file.size > TEXT_CAP) throw new Error('text files can be at most 32 KiB');
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text = '\0';
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* not UTF-8: refused below */ }
    if (text.includes('\0')) throw new Error('only images and UTF-8 text files can be attached');
    return { blob: new Blob([bytes], { type: 'text/plain' }) };
  }
  async function attachOne(file: File) {
    const key = ++attachSeq;
    const name = file.name.replace(/[^A-Za-z0-9 ._-]/g, '').slice(0, 80) || 'file';
    const set = (patch: Partial<Pending>) => (composer.files = composer.files.map((f) => (f.key === key ? { ...f, ...patch } : f)));
    composer.files = [...composer.files, { key, name, image: file.type.startsWith('image/'), size: file.size }];
    try {
      const { blob, thumb } = await prepare(file);
      set({ size: blob.size, thumb });
      set({ id: (await uploadAttachment(blob, name)).id });
    } catch (e) { set({ error: (e as Error).message }); }
  }
  function attach(files: Iterable<File>) {
    if (!companion.attach) return void (error = ATTACH_NEEDS);
    const room = MAX_FILES - composer.files.length;
    const list = [...files];
    if (list.length > room) error = `At most ${MAX_FILES} attachments per message.`;
    for (const file of list.slice(0, room)) void attachOne(file);
  }
  function pasted(e: ClipboardEvent) {
    const data = e.clipboardData;
    if (blocked || !data?.files.length || data.types.includes('text/plain')) return;
    e.preventDefault();
    attach(data.files);
  }
  const dropped = (e: DragEvent) => onDock(e) && attach(e.dataTransfer!.files);
  let picker = $state<HTMLInputElement>();
  const refocus = () => !isTouch() && box?.focus();
  function picked() {
    attach(picker!.files ?? []);
    picker!.value = '';
    refocus();
  }
  const uploading = $derived(composer.files.some((f) => !f.id && !f.error));
  const failed = $derived(composer.files.some((f) => f.error));

  let now = $state(Date.now());
  const compacting = $derived(agent.answerer?.answering[0] === '/compact');
  $effect(() => {
    const t = setInterval(() => (now = Date.now()), 15_000);
    return () => clearInterval(t);
  });

  let log = $state<HTMLOListElement>();
  const follow = follower();
  $effect(() => {
    void market.coin;
    follow.stick(true);
  });
  // The first price fills in the choices' figures, which can take another line.
  const priced = $derived(!!market.ctx);
  $effect(() => {
    void [pending, compacting, agent.run, agent.answerer, priced];
    const last = rows.findLast((row) => row.kind === 'chat' || row.kind === 'command');
    if (log) follow.follow(log, last?.kind === 'chat' && last.message.role === 'assistant' ? last.key : '');
  });

  const sessions = $derived(terminalSessions());
  const session = $derived(sessions.find((s) => `${s.client}:${s.sessionId}` === composer.target));
  const gone = $derived(!!composer.target && !session);
  const blocked = $derived(composer.target ? '' : askBlocked());
  const waiting = $derived(!!composer.target && agent.commands.some((c) => `${c.client}:${c.sessionId}` === composer.target && connection.now - c.created < 180_000 && OPEN.includes(c.status)));
  const cap = $derived(composer.target ? 2000 : 1000);
  /** A session command is the whole message, with no files, typed for the chart; a terminal session gets the text as it is. */
  const slashes = $derived(composer.target || composer.files.length ? [] : COMMANDS);
  const command = $derived(slashes.find((c) => `/${c.name}` === composer.draft.trim())?.name);
  const needs = (name: Slash['name'] | undefined) => (!name || name === 'help' ? '' : !agent.answerer ? 'Session commands need answers on screen (getliq setup --answer in a terminal)' : !companion.session ? SESSION_NEEDS : '');
  const commandBlocked = $derived(needs(command));
  const typed = $derived(composer.draft.trimStart());
  const matches = $derived(/^\/\S*$/.test(typed) ? slashes.filter((c) => `/${c.name}`.startsWith(typed)) : []);
  let pick = $state(0);
  let dismissed = $state<string>();
  let atEnd = $state(true);
  const caret = () => (atEnd = box?.selectionStart === box?.value.length);
  const active = $derived(blocked || dismissed === composer.draft ? undefined : matches[Math.min(pick, matches.length - 1)]);
  const ghost = $derived(active && atEnd ? `/${active.name}`.slice(typed.length) : '');
  const accept = (c: Slash) => ([composer.draft, browsing, pick] = [`/${c.name}`, -1, 0]);
  let sending = $state(false);
  let error = $state('');
  const disabled = $derived(!composer.draft.trim() || composer.draft.length > cap || sending || !!blocked || !!commandBlocked || gone || waiting || uploading || failed || (!!composer.target && agent.status !== 'live'));
  $effect(() => {
    void [composer.draft, composer.target, gone, blocked];
    error = '';
  });
  let retry: { id: string; client: 'codex' | 'claude-code'; sessionId: string; message: string; attachments?: string[] } | null = null;
  /** A resend of the same prompt and files to the same session keeps its id, so the companion delivers it once. */
  function prompt(message: string, ids: string[]) {
    const input = { client: session!.client as 'codex' | 'claude-code', sessionId: session!.sessionId!, message, ...(ids.length ? { attachments: ids } : {}) };
    const same = retry && retry.client === input.client && retry.sessionId === input.sessionId && retry.message === message && String(retry.attachments ?? '') === String(ids);
    return (retry = { ...input, id: same ? retry!.id : crypto.randomUUID() });
  }
  async function send() {
    if (disabled) return;
    refocus();
    const message = composer.draft.trim();
    const ids = composer.files.flatMap((f) => (f.id ? [f.id] : []));
    [sending, error] = [true, ''];
    try {
      if (command === 'help') composer.help = [...composer.help, Date.now()];
      else if (command) await sessionCommand(command);
      else if (session) {
        await sendTerminal(prompt(message, ids));
        retry = null;
      } else await askNow(message, ids);
      composer.files = composer.files.filter((f) => !f.id || !ids.includes(f.id));
      if (composer.draft.trim() === message) [composer.draft, browsing, dismissed] = ['', -1, undefined];
      follow.stick();
    } catch (e) { error = (e as Error).message; }
    finally { sending = false; }
  }

  let browsing = -1;
  function listKey(e: KeyboardEvent, c: Slash) {
    if (browsing < 0 && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) pick = (matches.indexOf(c) + (e.key === 'ArrowUp' ? matches.length - 1 : 1)) % matches.length;
    else if (e.key === 'Escape') (e.stopPropagation(), (dismissed = composer.draft));
    else if (ghost && !e.shiftKey && (e.key === 'Tab' || (e.key === 'ArrowRight' && box?.selectionStart === composer.draft.length))) accept(c);
    else if (e.key === 'Enter' && !e.shiftKey) (accept(c), void send());
    else return false;
    e.preventDefault();
    return true;
  }
  function keys(e: KeyboardEvent) {
    if (blocked) return;
    if (active && !e.isComposing && e.keyCode !== 229 && listKey(e, active)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      return void send();
    }
    if (e.key === 'Backspace' && !e.repeat && !e.isComposing && e.keyCode !== 229 && !composer.draft && composer.files.length) {
      e.preventDefault();
      return void (composer.files = composer.files.slice(0, -1));
    }
    if (!['ArrowUp', 'ArrowDown'].includes(e.key) || (browsing < 0 && (e.key === 'ArrowDown' || composer.draft))) return;
    const i = (browsing < 0 ? sent.length : browsing) + (e.key === 'ArrowUp' ? -1 : 1);
    if (i < 0) return;
    e.preventDefault();
    browsing = i < sent.length ? i : -1;
    composer.draft = sent[i] ?? '';
  }
  let box = $state<HTMLTextAreaElement>();
  $effect(() => {
    void composer.draft;
    if (!box) return;
    Object.assign(box.style, { height: 'auto', minHeight: '0' });
    Object.assign(box.style, { height: `${box.scrollHeight + 2}px`, minHeight: '' });
    if (log) follow.end(log);
  });
</script>

{#snippet files(list: Attachment[] | undefined)}{#if list?.length}<small data-testid="ai-sent-attachments">{sentTags(list)}</small>{/if}{/snippet}

<svelte:document ondrop={dropped} onselectionchange={caret} />

{#snippet chatRow(row: ChatRow)}
  <li>
    <AiMessage at={row.at} ai={row.message.role !== 'user'} text={row.message.text} message={row.message} coin={row.mark.coin}>
      {#snippet end()}{#if anchors.has(row.key)}<button class="link anchor" data-testid="ai-thread-anchor" title="Open this thread on the chart" onclick={() => (annotationChat.markId = row.mark.id)}>{anchor(row.mark)}</button>{/if}{/snippet}
      {@render files(row.message.attachments)}
    </AiMessage>
    {#if pending.has(row.key)}<Working mark={row.mark} at={row.at} />{/if}
  </li>
{/snippet}

{#snippet commandRow(command: Command)}
  <li data-testid="ai-terminal-command">
    <AiMessage at={command.created} kind="term" text={command.message}>
      {@render files(command.attachments)}
      {#if !command.reply}<small role="status" title={`${command.client} · ${command.sessionId}`}>{statuses[command.status]}</small>{/if}
      {#if command.error}<p class="err">{command.error}</p>{/if}
    </AiMessage>
    {#if command.reply}<AiMessage at={command.updated} ai kind="term" text={command.reply} testid="ai-terminal-reply" />{/if}
  </li>
{/snippet}

<ol class="thread" data-testid="ai-thread" role="log" aria-live="polite" aria-label="Co-pilot conversation" bind:this={log} onscroll={() => log && follow.scrolled(log)}>
  {#each rows as row (row.key)}
    {#if row.kind === 'chat'}{@render chatRow(row)}
    {:else if row.kind === 'command'}{@render commandRow(row.command)}
    {:else if row.kind === 'system'}<li><AiMessage at={row.at} system text={row.text} title={row.title} /></li>
    {:else if row.kind === 'ticket'}<li><AiMessage at={row.at} kind="ticket"><SuggestionCard s={row.s} {now} flat /></AiMessage></li>
    {:else if row.kind === 'mark'}
      {@const levels = [row.mark.a, row.mark.b]}
      {@const exit = kept.list[row.mark.id]}
      <li style:--mark={TONE[row.mark.tone ?? 'neutral']}><AiMessage at={row.at} kind="mark">
        <button class="link mark" class:hit={refers(levels)} data-testid="ai-discuss-mark" title="Open this mark's thread on the chart" onclick={() => (annotationChat.markId = row.mark.id)} {@attach detail(() => levels)}>{row.mark.label}{#if !row.mark.label.includes(span(row.mark))}{' '}<span class="dim">{span(row.mark)}</span>{/if}</button>
        {#if exit}<Choices id={row.mark.id} coin={row.mark.coin} at={row.at} seen={exit} choices={[{ kind: 'exits', sl: exit.sl, tp: exit.tp }]} newest={exit.turn >= newestOf(row.mark.coin)} />{/if}
      </AiMessage></li>
    {:else}
      {@const levels = levelsIn(row.entry.advice, row.entry.evidence)}
      <li><AiMessage at={row.at} kind="advice" why={`${row.entry.evidence}\nPractice: ${row.entry.nextStep}`}>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="advice" class:hit={refers(levels)} data-testid="ai-advice" role="group" tabindex="0" aria-label={`Advice: ${row.entry.skill}`} {@attach detail(() => levels)}>
          <strong>{row.entry.skill}</strong>{#if row.entry.stage}<small> · {row.entry.stage.replaceAll('-', ' ')}</small>{/if}
          <p>{row.entry.advice}</p>
        </div>
      </AiMessage></li>
    {/if}
  {/each}
  {#if compacting && !pending.size}<li><Working /></li>
  {:else if agent.answerer?.error && !pending.size}<li><p class="err" data-testid="ai-answerer-error">{agent.answerer.error}</p></li>{/if}
</ol>
<form data-testid="ai-composer" onsubmit={(e) => (e.preventDefault(), void send())}>
  {#if composer.files.length}
    <ul class="files" data-testid="ai-attachments" aria-label="Attachments">
      {#each composer.files as f, i (f.key)}
        <li data-testid="ai-attachment" class:err={!!f.error}>
          {#if f.thumb}<img src={f.thumb} alt="" />{/if}
          <span>{draftTags[i]} {f.name} · {f.error ?? (f.id ? kib(f.size) : 'uploading…')}</span>
          <button type="button" class="link" aria-label={`Remove ${f.name}`} title="Remove" onclick={() => ((composer.files = composer.files.filter((x) => x.key !== f.key)), refocus())}>×</button>
        </li>
      {/each}
    </ul>
  {/if}
  {#if active}
    <ul class="commands" id="ai-commands" role="listbox" aria-label="Session commands" data-testid="ai-commands">
      {#each matches as c (c.name)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <li id="ai-command-{c.name}" role="option" aria-selected={c === active} aria-disabled={!!needs(c.name)} title={needs(c.name) || undefined} data-testid="ai-command" onmousedown={(e) => e.preventDefault()} onclick={() => accept(c)}><b>/{c.name}</b><span>{c.description}</span></li>
      {/each}
    </ul>
  {/if}
  <div class="box">
    <div class="field">
    <textarea data-testid="ai-ask" rows="1" maxlength={10_000} role="combobox" aria-autocomplete="list" aria-expanded={!!active} aria-controls="ai-commands" aria-activedescendant={active ? `ai-command-${active.name}` : undefined} aria-label={session ? 'Prompt' : `Question about ${nameOf(market.coin)}`} bind:this={box} bind:value={composer.draft} placeholder={composer.target ? 'Prompt your running AI…' : `Ask about ${nameOf(market.coin)}…`} readonly={!!blocked} title={blocked} onkeydown={keys} onpaste={pasted} oninput={() => ([browsing, pick, dismissed] = [-1, 0, undefined], caret())}></textarea>
    {#if ghost}<div class="ghost" aria-hidden="true"><span>{composer.draft}</span><i data-testid="ai-ghost">{ghost}</i></div>{/if}
    </div>
  <div class="bar">
  <input type="file" multiple hidden accept="image/*,text/*,.md,.csv,.json,.log" data-testid="ai-attach-file" bind:this={picker} onchange={picked} />
  <button type="button" class="icon" data-testid="ai-attach" aria-label="Attach" disabled={!companion.attach || !!blocked || composer.files.length >= MAX_FILES} title={companion.attach ? `Attach up to ${MAX_FILES} images or text files (text at most 32 KiB), or paste or drop them here. Images are resized to ${EDGE}px and stripped of metadata; files stay on this computer.` : ATTACH_NEEDS} onclick={() => picker?.click()}><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M13 7.5 8 12.5a3 3 0 0 1-4.2-4.2l5.4-5.4a2 2 0 0 1 2.8 2.8L6.7 11a1 1 0 0 1-1.4-1.4L10 5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" /></svg></button>
  {#if composer.draft.length > cap}<span class="warn over" data-testid="ai-ask-over">{composer.draft.length} / {cap} characters. Shorten it.</span>
  {:else if !composer.target}<ModelMenu />{/if}
  {#if sessions.length || composer.target}
    <select data-testid="ai-terminal-session" aria-label="Send to" bind:value={composer.target} disabled={sending} title="A session takes the prompt through getliq and Agent OS with that session’s permissions; check the local terminal for approvals. Prompts and replies are kept on this computer for 24 hours. Never include secrets.">
      <option value="">Chart · {nameOf(market.coin)}</option>
      {#each sessions as s (s.client + ':' + s.sessionId)}
        <option value={`${s.client}:${s.sessionId}`}>{s.client === 'codex' ? 'Codex' : 'Claude Code'} · {s.sessionId} · reported {s.status}</option>
      {/each}
    </select>
  {/if}
    <button class="send" data-testid="ai-ask-send" aria-label={sending ? 'Sending' : 'Send'} aria-busy={sending} {disabled} title={commandBlocked || 'Enter sends · Shift+Enter adds a line · ↑ recalls your last message · /help lists session commands. Your AI can also start: run /mcp__getliq__mentor in Claude Code.'}><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 13V3.5M3.5 8 8 3.5 12.5 8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg></button>
  </div>
  </div>
  <div class="foot">
  {#if error}<p class="err" role="status" data-testid="ai-ask-error">{error}</p>
  {:else if blocked && agent.status === 'live'}<p class="warn" data-testid="ai-client">{blocked}</p>
  {:else if gone}<p class="warn">That session is gone. Pick another.</p>
  {:else if failed}<p class="warn">Remove the failed attachment, then send.</p>
  {:else if uploading}<p class="dim">Uploading…</p>
  {:else if waiting}<p class="dim" title="Check the local terminal for approvals.">Awaiting a reply.</p>{/if}
  </div>
</form>

<style>
  .thread { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; display: flex; flex-direction: column; gap: 8px; margin: 0 -8px; padding: 0 8px; list-style: none; }
  .thread:not(:has(li)) { flex-basis: 4lh; }
  li { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; min-width: 0; }
  p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  small { color: var(--dim); font-family: var(--mono); font-size: max(8px, calc(var(--fs) * 0.917)); overflow-wrap: anywhere; }
  .link { color: var(--accent); }
  .mark { color: var(--text); }
  .mark:hover { color: var(--bright); }
  .mark.hit, .advice.hit strong { color: var(--accent); }
  .advice { align-self: stretch; overflow-wrap: anywhere; }
  .advice strong { color: var(--bright); font-weight: 600; }
  .link { padding: 0; background: none; text-align: left; }
  .anchor { max-width: 24ch; margin-left: 0.5ch; overflow: hidden; color: inherit; font-size: inherit; text-overflow: ellipsis; vertical-align: bottom; white-space: nowrap; }
  .anchor:hover { color: var(--bright); }
  form { position: sticky; bottom: -10px; flex-shrink: 0; display: flex; flex-direction: column; gap: 6px; min-width: 0; padding-bottom: 10px; margin-bottom: -10px; background: var(--panel); }
  /* Over the panel's ✕ when a short panel makes it reach that high. */
  form:has(:global(.ui-menu)) { z-index: 2; }
  .files { display: flex; flex-wrap: wrap; gap: 2px 10px; margin: 0; padding: 0; list-style: none; color: var(--dim); font-family: var(--mono); font-size: max(8px, calc(var(--fs) * 0.917)); }
  .files li { flex-direction: row; align-items: center; gap: 6px; }
  .files span { min-width: 0; overflow-wrap: anywhere; }
  .files img { flex: none; width: 20px; height: 20px; object-fit: cover; border-radius: var(--radius); }
  .foot { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
  .foot p { flex: 1 1 12ch; min-width: 0; }
  .box { position: relative; display: flex; flex-direction: column; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
  .box:focus-within { border-color: var(--dim); }
  .bar { display: flex; align-items: center; gap: 8px; padding: 2px 4px 4px; }
  .icon, .send { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; background: none; color: var(--dim); border-radius: var(--radius); }
  .icon:hover:not(:disabled), .send:hover:not(:disabled) { color: var(--bright); }
  .send { margin-left: auto; background: var(--surface); }
  .send:not(:disabled) { color: var(--text); }
  :is(.icon, .send):disabled { opacity: 0.45; }
  .commands { margin: 0; padding: 0 7px; list-style: none; }
  .commands li { flex-direction: row; flex-wrap: wrap; gap: 0 1ch; cursor: pointer; color: var(--dim); }
  .commands b { flex: 0 0 6.5em; font-family: var(--mono); font-weight: 400; color: var(--text); }
  .commands span { flex: 1 1 12ch; min-width: 0; overflow-wrap: anywhere; }
  .commands [aria-selected='true'] b { color: var(--accent); font-weight: 700; }
  .commands [aria-disabled='true'] { opacity: 0.55; }
  .field { position: relative; display: grid; }
  .ghost { position: absolute; inset: 0; padding: 4px 6px; overflow: hidden; pointer-events: none; white-space: pre-wrap; overflow-wrap: break-word; }
  .ghost span { visibility: hidden; }
  .ghost i { font-style: normal; color: var(--faint); }
  textarea { min-width: 0; box-sizing: border-box; resize: none; border: 0; background: none; outline: none; min-height: clamp(1lh + 8px, min(var(--ch, 100vh), 100vh - 350px) - 240px, 2lh + 8px); max-height: min(8lh, 25vh); overflow-y: auto; }
  select { flex: 0 1 auto; min-width: 0; max-width: 70%; border: 0; background: none; color: var(--dim); padding: 0; }
  .warn { color: var(--warn-text); }
  .over { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .err { color: var(--sell-text); }
</style>
