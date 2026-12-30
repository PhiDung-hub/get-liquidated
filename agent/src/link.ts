/**
 * The encrypted link between a phone and the getliq on the user's computer. Both ends run this file; the relay between them (trade-ui/relay.ts) only sees
 * a room number, two public keys and ciphertext. The key is a pairing code stretched with PBKDF2, then the hash of the phone's own token.
 */
const { subtle } = globalThis.crypto;
const utf8 = (text: string) => new TextEncoder().encode(text);
const hex = (bytes: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (b) => parseInt(b, 16));

/** Without I, L, O and U, so nothing in a code can be misread. */
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b, i) => (i && i % 4 === 0 ? '-' : '') + LETTERS[b & 31]).join('');
/** What was typed as the code's twelve characters, or '' when it cannot be one. */
export function readCode(typed: string) {
  const code = typed.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return code.length === 12 && [...code].every((c) => LETTERS.includes(c)) ? code : '';
}

export async function codeKey(code: string) {
  const typed = await subtle.importKey('raw', utf8(readCode(code)), 'PBKDF2', false, ['deriveBits']);
  return hex(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: utf8('getliq phone code 1'), iterations: 300_000 }, typed, 256));
}
export const tokenKey = async (token: string) => hex(await subtle.digest('SHA-256', utf8(token)));

async function derive(secret: ArrayBuffer | Uint8Array<ArrayBuffer>, salt: string, info: string, bits: number) {
  const key = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: utf8(salt), info: utf8(info) }, key, bits);
}
/** Where the two ends of a key meet at the relay; it says nothing about the key. */
export const roomOf = async (key: string) => hex(await derive(unhex(key), '', 'getliq phone room 1', 128));

export type Offer = { pub: string; secret: Awaited<ReturnType<typeof subtle.importKey>> };
export async function offer(): Promise<Offer> {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { pub: hex(await subtle.exportKey('raw', pair.publicKey)), secret: pair.privateKey };
}
/** The other end's public key in a hello, or '' for anything else the relay may send. */
export function pubIn(text: string): string {
  try {
    const { pub } = JSON.parse(text);
    return typeof pub === 'string' && /^04[0-9a-f]{128}$/.test(pub) ? pub : '';
  } catch { return ''; }
}

/** Seals what this end sends and opens what the other sent, strictly in order: a message replayed, dropped, changed or from an end without the key does not open. */
export async function channel(key: string, mine: Offer, theirs: string, host: boolean) {
  const pub = await subtle.importKey('raw', unhex(theirs), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: pub }, mine.secret, 256);
  const [guestPub, hostPub] = host ? [theirs, mine.pub] : [mine.pub, theirs];
  const keys = await Promise.all(['guest', 'host'].map(async (from) =>
    subtle.importKey('raw', await derive(shared, key, `getliq phone 1 ${from} ${guestPub} ${hostPub}`, 256), 'AES-GCM', false, ['encrypt', 'decrypt'])));
  const [out, back] = host ? [keys[1], keys[0]] : keys;
  const line = () => {
    let n = 0;
    let last: Promise<unknown> = Promise.resolve();
    return <T>(run: (algorithm: { name: string; iv: Uint8Array<ArrayBuffer> }) => Promise<T>): Promise<T> => {
      const iv = new Uint8Array(12);
      new DataView(iv.buffer).setUint32(8, n++);
      const next = last.then(() => run({ name: 'AES-GCM', iv }));
      last = next.catch(() => {});
      return next;
    };
  };
  const [sending, reading] = [line(), line()];
  return {
    /** `send` runs in the order seal was called. */
    seal: (message: unknown, send: (bytes: ArrayBuffer) => void) => sending(async (a) => send(await subtle.encrypt(a, out, utf8(JSON.stringify(message))))),
    open: (bytes: Uint8Array<ArrayBuffer>) => reading(async (a) => JSON.parse(new TextDecoder().decode(await subtle.decrypt(a, back, bytes))) as unknown)
  };
}
export type Channel = Awaited<ReturnType<typeof channel>>;

/** What the phone would send as an HTTP request to a companion beside it. The body is base64, as an attachment is raw bytes. */
export type PhoneRequest = { id: number; method: string; path: string; token?: string; address?: string; type?: string; body?: string };
export type PhoneReply = { id: number; status: number; body: unknown } | { push: string };
