import { z } from 'zod';

export const INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '8h', '12h', '1d', '3d', '1w', '1M'] as const;
export type Interval = (typeof INTERVALS)[number];
// The shape only: Hyperliquid decides which intervals exist, so a pinned companion never refuses a newer one.
export const interval = z.string().regex(/^[1-9]\d{0,2}[mhdwM]$/);

export type Side = 'buy' | 'sell';
export type Status = 'open' | 'used' | 'dismissed' | 'later' | 'expired' | 'withdrawn';
export type Action = 'used' | 'dismissed' | 'later';
export type Suggestion = {
  id: string; coin: string; side: Side; kind: 'market' | 'limit'; px: number | null; size: number; unit: 'coin' | 'usd';
  tp: number | null; sl: number | null; reason: string; confidence: number; created: number; expires: number; status: Status; acted: number | null;
};
export type Mark = { id: string; coin: string; type: 'level' | 'zone' | 'bias'; a: number | null; b: number | null; label: string; tone?: 'neutral' | 'support' | 'resistance' | 'invalidation'; reason?: string | null; notes?: string | null; author?: 'user' | 'ai' | null; interval?: string | null; t0?: number | null; t1?: number | null; created: number; expires: number };
/** A file the user attached to a question, as the browser and the AI see it; the bytes stay in the database and are read with the attachment tool. */
export type Attachment = { id: string; name: string; type: 'image/jpeg' | 'image/png' | 'text/plain'; size: number };
export const ATTACHMENT_EXPIRED = 'attachment expired; attach again';
const attachments = z.array(z.string().uuid()).min(1).max(4).optional();
const num = z.number().finite();
const px = num.positive();
const ms = z.number().int().nonnegative();
const side = z.enum(['buy', 'sell']);

const pick = { recommended: z.literal(true).optional() };
/** Something the trader could do now, as fields only: the page writes the words, and the trader confirms there. Always for the thread's coin. */
export const choice = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('exits'), sl: px.optional(), tp: px.optional(), ...pick }).strict().describe('Stop and/or target of the open position'),
  z.object({ kind: z.literal('close'), pct: z.number().int().min(1).max(100), px: px.optional(), ...pick }).strict().describe('Close part of the open position; without px at market'),
  z.object({ kind: z.literal('order'), side, size: px.describe('In coins'), px: px.optional(), sl: px.optional(), tp: px.optional(), ...pick }).strict().describe('A new entry; without px at market'),
  z.object({ kind: z.literal('cancel'), oids: z.array(z.number().int().positive()).min(1).max(50), ...pick }).strict().describe('Resting entry orders, by the ids account returned')
]);
export type Choice = z.infer<typeof choice>;
/** What getliq itself saw in account when it accepted the choices: the signed position size and the price then. */
export type Seen = { account: string; szi: number; px: number; at: number };
/** One tool call of an answer. Never its result, the model's thinking, a full URL or the inputs of the user's own sources. */
export type Step = { id: string; tool: string; coin?: string; interval?: string; n?: number; site?: string; at: number; ms?: number; ok?: boolean };
export type Run = { at: number; ms?: number; model?: string; effort?: string; steps: Step[] };
/** The socket's `run` message while a question is being answered; null when none is. */
export type LiveRun = Run & { markId: string; state?: 'compacting' | 'busy' };
export type AnnotationChat = { mark: Mark; messages: { id: string; role: 'user' | 'assistant'; text: string; created: number; replyTo?: string; reasoning?: string; attachments?: Attachment[]; choices?: Choice[]; seen?: Seen; run?: Run }[]; updated: number };

const stage = z.enum(['unconscious-incompetence', 'conscious-incompetence', 'conscious-competence', 'unconscious-competence']);
const annotationMessage = z.object({ markId: z.string().uuid(), message: z.string().trim().min(1).max(1000) }).strict();
export const annotationQuestion = annotationMessage.extend({ attachments });
export const annotationReply = annotationMessage.extend({
  questionId: z.string().uuid(),
  reasoning: z.string().trim().min(1).max(600).optional().describe('A short reasoning summary you choose to publish beside the reply: evidence → inference → what would invalidate it. Shown to the user and stored with the reply; never private chain-of-thought or a transcript'),
  choices: z.array(choice).min(1).max(4).optional()
});
export type AnnotationQuestion = z.infer<typeof annotationQuestion>;
export type AnnotationReply = z.infer<typeof annotationReply>;
const HISTORY = 20 * 365 * 86_400_000;
const text = (max: number) => z.string().max(max).regex(/^[^\u0000-\u001f]*$/);
/** What the browser drew inside the user's point or zone, kept with the mark for the local AI. Untrusted: it is what the page saw, never proof, and it must hold no keys. */
const selectionContext = z.object({
  candles: z.array(z.tuple([ms, px, px, px, px, num.nonnegative()])).max(200),
  omitted: z.number().int().min(1).max(100_000).optional(),
  indicators: z.array(z.object({ name: text(20).min(1), values: z.array(num.nullable()).max(200) }).strict()).max(12),
  orders: z.array(z.object({ side, type: text(30), px, trigger: px.optional(), size: num.nonnegative(), reduceOnly: z.boolean() }).strict()).max(50),
  position: z.object({ side: z.enum(['long', 'short']), size: px, entry: px, liq: px.nullable(), mfe: px.optional(), mae: px.optional() }).strict().optional(),
  fills: z.array(z.object({ t: ms, side, px, size: px, dir: text(40), closedPnl: num }).strict()).max(50),
  drawings: z.array(z.object({ kind: z.enum(['h', 'v', 'trend', 'fib']), pts: z.array(z.object({ t: ms, p: px }).strict()).min(1).max(2) }).strict()).max(20),
  aiMarks: z.array(z.object({ type: z.enum(['level', 'zone']), a: px, b: px.nullable(), label: text(60) }).strict()).max(20)
}).strict()
  .refine((c) => c.indicators.every((i) => i.values.length === c.candles.length), 'indicator values must align with the candles')
  .refine((c) => !/[0-9a-fA-F]{64}/.test(JSON.stringify(c)), 'context must not contain keys');
export type SelectionContext = z.infer<typeof selectionContext>;
export const userMarkInput = z.object({
  coin: z.string().trim().min(1).max(40),
  interval,
  type: z.enum(['level', 'zone']),
  a: px,
  b: px.optional(),
  t0: z.number().int(),
  t1: z.number().int(),
  message: z.string().trim().min(1).max(1000),
  context: selectionContext.optional(),
  attachments
}).strict()
  .refine((m) => (m.type === 'zone') === (m.b !== undefined), 'a zone needs b; a level must not have it')
  .refine((m) => m.t0 <= m.t1 && m.t0 > Date.now() - HISTORY && m.t1 < Date.now() + 86_400_000, 'pick candles from the last 20 years, none in the future');
export type UserMarkInput = z.input<typeof userMarkInput>;
export const modelName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._\[\]-]{0,63}$/);
export const clientSession = z.object({
  client: z.enum(['codex', 'claude-code', 'other']),
  sessionId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).optional(),
  status: z.enum(['active', 'idle', 'ended']),
  model: modelName.optional().describe('Actual model ID if known. Omit it when unverified.'),
  terminal: z.boolean().optional().describe('Allow this paired browser to send prompts to this session through Agent OS. Requires a resumable session ID and Agent OS running locally; false disables it.'),
  localUrl: z.string().max(200).refine((value) => {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
    } catch { return false; }
  }).optional()
}).strict();
export type ClientSessionInput = z.infer<typeof clientSession>;
export type ClientSession = ClientSessionInput & { at: number; mcpPid?: number };
export const terminalInput = z.object({
  id: z.string().uuid(), client: z.enum(['codex', 'claude-code']), sessionId: z.string().regex(/^[a-zA-Z0-9-]{1,100}$/),
  message: z.string().trim().min(1).max(2000).regex(/^[^\u0000-\u0008\u000b-\u001f\u007f]*$/),
  attachments
}).strict();
export type TerminalInput = z.infer<typeof terminalInput>;
export type TerminalCommand = Omit<TerminalInput, 'attachments'> & { attachments?: Attachment[]; created: number; updated: number; status: 'sending' | 'sent' | 'received' | 'replied' | 'failed'; reply?: string; error?: string };
export const chartContext = z.object({
  coin: z.string().trim().min(1).max(40),
  account: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  interval,
  timezone: z.string().max(80).refine((value) => {
    try { new Intl.DateTimeFormat('en', { timeZone: value }).format(0); return true; }
    catch { return false; }
  }).optional(),
  indicators: z.array(z.string().max(40)).max(20),
  aiMarks: z.boolean(),
  adviceNotifications: z.boolean(),
  hotkeys: z.array(z.object({ id: z.string().max(40), label: z.string().max(100), keys: z.array(z.string().max(40)).max(8), gate: z.enum(['A', 'R', 'X']) }).strict()).max(100)
}).strict();

/** An IG market id (IX.D.NASDAQ.CASH.IP); no Hyperliquid coin has two dots. */
export const isEpic = (coin: string) => /^[A-Za-z0-9_]{1,10}(\.[A-Za-z0-9_]{1,20}){2,5}$/.test(coin);
const igRow = { name: text(120).min(1), epic: z.string().refine(isEpic), side, size: px };
/** What the IG page shows, sent by the browser because this computer holds no IG login: midpoint candles of the market on screen, its quote, and the account's positions and working orders. Untrusted browser data. */
export const igContext = z.object({
  coin: z.string().refine(isEpic), name: text(120).min(1), interval,
  bid: px.nullable(), offer: px.nullable(),
  candles: z.array(z.tuple([ms, px, px, px, px])).max(200),
  positions: z.array(z.object({ ...igRow, entry: px, stop: px.nullable(), limit: px.nullable(), pnl: num.nullable(), currency: text(8) }).strict()).max(50),
  orders: z.array(z.object({ ...igRow, type: text(20), level: px }).strict()).max(50),
  funds: z.object({ currency: text(8), balance: num.nullable(), pnl: num.nullable(), margin: num.nullable(), available: num.nullable() }).strict().optional()
}).strict();
export type IgContext = z.infer<typeof igContext>;

export const observationInput = z.object({
  kind: z.enum(['advice', 'reflection', 'practice']),
  coin: z.string().trim().min(1).max(40).optional(),
  skill: z.string().trim().min(1).max(80),
  stage: stage.optional().describe('Evidence-based hypothesis for this skill, not a global rating'),
  evidence: z.string().trim().min(1).max(1500).describe('Observed facts with timestamps or fill references; distinguish user reports and hypotheses'),
  advice: z.string().trim().min(1).max(1500),
  nextStep: z.string().trim().min(1).max(500),
  expiresMin: z.number().int().min(1).max(1440).default(60)
}).strict();
export type ChartContext = z.infer<typeof chartContext>;
export type ObservationInput = z.infer<typeof observationInput>;
export type Observation = Omit<ObservationInput, 'expiresMin'> & { id: string; created: number; expires: number };

export const coin = z.string().trim().min(1).max(40).describe('HL perp name: BTC, kPEPE, or dex:COIN for HIP-3 (xyz:NVDA)');
const expiresMin = z.number().int().min(1).max(1440).default(60).describe('Minutes until it leaves the screen');

export const suggestInput = z.object({
  coin,
  side,
  kind: z.enum(['market', 'limit']),
  px: px.optional().describe('Limit price; required for limit, ignored for market'),
  size: px,
  unit: z.enum(['coin', 'usd']).describe('Size in coins or in USD notional'),
  tp: px.optional().describe('Take profit; beyond px (or the mark for market) in the trade direction'),
  sl: px.optional().describe('Stop loss; on the other side of px (or the mark for market)'),
  reason: z.string().trim().min(1).max(1000),
  confidence: z.number().min(0).max(1),
  expiresMin
});

export const markInput = z.object({
  coin: coin.describe('HL coin name, including HIP-3 and spot names such as xyz:NVDA, @107 or PURR/USDC'),
  type: z.enum(['level', 'zone', 'bias']).describe('level: a line at a; zone: a band from a to b; bias: a label only'),
  a: px.optional(),
  b: px.optional(),
  label: z.string().trim().min(1).max(60),
  tone: z.enum(['neutral', 'support', 'resistance', 'invalidation']).default('neutral'),
  reason: z.string().trim().min(1).max(300).optional().describe('Why this level or zone, as a short reasoning summary shown to the user; never private chain-of-thought'),
  notes: z.string().trim().min(1).max(300).optional().describe('Short extra notes shown to the user, such as what confirms or invalidates it'),
  expiresMin
});
export type SuggestInput = z.infer<typeof suggestInput>;
export type MarkInput = z.infer<typeof markInput>;

/** The sizes getliq 0.9.0 offered: still accepted from an older page, and what an older page is told. */
const AUTO_COMPACT = ['off', '30k', '60k', '120k'] as const;
export type AutoCompact = (typeof AUTO_COMPACT)[number];
export const AUTO_MIN = 10_000;
/** The largest window Claude Code accepts; it caps it at the model's own. */
export const AUTO_MAX = 1_000_000;
export const AUTO_DEFAULT = 300_000;
export const MODELS = ['default', 'haiku', 'sonnet', 'opus', 'fable'] as const;
export const EFFORTS = ['default', 'low', 'medium', 'high', 'xhigh'] as const;
/** All a browser may ask of the answerer: turn it off, manage its conversation, stop or retry one thread (a markId), and pick a model and effort from these fixed lists. Turning it on, tools, web, sources, budget, prompt and any other model stay in the terminal. */
export const answererInput = z.union([
  z.object({ on: z.literal(false) }).strict(),
  z.object({ command: z.enum(['compact', 'clear']) }).strict(),
  z.object({ auto: z.union([z.enum(AUTO_COMPACT), z.number().int().min(AUTO_MIN).max(AUTO_MAX)]) }).strict(),
  z.object({ model: z.enum(MODELS) }).strict(),
  z.object({ effort: z.enum(EFFORTS) }).strict(),
  z.object({ stop: z.uuid() }).strict(),
  z.object({ retry: z.uuid() }).strict()
]);

const sourceTools = z.array(z.string().regex(/^(\*|[A-Za-z0-9_-]{1,64})$/)).min(1).max(32);
const secrets = z.record(z.string().min(1).max(200), z.string().max(4000)).default({});
/** ~/.getliq/answerer.json, written by hand in a terminal: the only way the answerer gets web access or the user's own MCP servers. Names carry no underscore, so mcp__<name>__ prefixes cannot collide. */
export const answererConfig = z.object({
  model: modelName.optional(),
  budget: z.number().min(0.1).max(50).default(2),
  web: z.union([z.boolean(), z.array(z.string().regex(/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/)).min(1).max(32)]).default(false),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).refine((name) => name !== 'getliq', 'getliq is reserved'), z.union([
    z.object({ command: z.string().min(1).max(1000), args: z.array(z.string().max(4000)).max(64).default([]), env: secrets, tools: sourceTools }).strict(),
    z.object({ type: z.literal('http'), url: z.string().max(2000).refine((url) => /^https?:$/.test(URL.parse(url)?.protocol ?? ''), 'must be an http(s) URL'), headers: secrets, tools: sourceTools }).strict()
  ])).refine((sources) => Object.keys(sources).length <= 8, 'at most 8 sources').default({})
}).strict();
export type AnswererConfig = z.infer<typeof answererConfig>;
