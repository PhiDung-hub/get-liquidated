import { channel, offer, pubIn, roomOf, type Channel, type PhoneReply, type PhoneRequest } from '../../../../agent/src/link.ts';

const DIAL_MS = 15_000;
export const COMPUTER_OFFLINE = 'computer offline';

type Answer = { status: number; body: any };
type Ask = Omit<PhoneRequest, 'id'>;
/** onpush gets what the companion's own socket would send; onclose runs once, however the link ended. */
export type PhoneLink = { ask: (request: Ask, ms: number) => Promise<Answer>; close: () => void; onpush: (message: string) => void; onclose: () => void };

/** base64 of raw bytes, in pieces: an attachment is too long for one call's arguments. */
export function base64(bytes: Uint8Array) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

/** Reaches the getliq that holds this key through the site's relay and agrees on fresh keys with it; the relay only passes ciphertext. */
export async function dial(key: string): Promise<PhoneLink> {
  const [room, mine] = await Promise.all([roomOf(key), offer()]);
  const socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/relay/${room}`);
  socket.binaryType = 'arraybuffer';
  const waiting = new Map<number, { done: (answer: Answer) => void; failed: (e: Error) => void }>();
  let id = 0, ended = false, sealed: Channel | null = null;
  const ready = Promise.withResolvers<void>();

  function end(why: string) {
    if (ended) return;
    ended = true;
    clearTimeout(slow);
    socket.close();
    ready.reject(new Error(why));
    for (const { failed } of waiting.values()) failed(new Error(why));
    waiting.clear();
    link.onclose();
  }
  const slow = setTimeout(() => end('your computer did not answer'), DIAL_MS);

  async function meet(text: string) {
    const theirs = pubIn(text);
    if (!theirs || sealed) return end(COMPUTER_OFFLINE);
    sealed = await channel(key, mine, theirs, false);
    clearTimeout(slow);
    ready.resolve();
  }
  async function read(bytes: ArrayBuffer) {
    const reply = (await sealed!.open(new Uint8Array(bytes))) as PhoneReply;
    if ('push' in reply) return link.onpush(reply.push);
    waiting.get(reply.id)?.done(reply);
    waiting.delete(reply.id);
  }
  let last: Promise<unknown> = Promise.resolve();
  socket.onopen = () => socket.send(JSON.stringify({ pub: mine.pub }));
  socket.onmessage = ({ data }) => (last = last.then(() => (ended ? undefined : typeof data === 'string' ? meet(data) : read(data))).catch(() => end('the link to your computer broke')));
  socket.onclose = () => end(COMPUTER_OFFLINE);

  const link: PhoneLink = {
    onpush: () => {},
    onclose: () => {},
    close: () => end('closed'),
    ask: (request, ms) => new Promise((done, failed) => {
      if (ended || !sealed) return failed(new Error(COMPUTER_OFFLINE));
      const own = ++id;
      // A phone that slept can hold a connection that is long dead: an unanswered request ends it, and the next one starts afresh.
      const timer = setTimeout(() => end(`your computer did not answer in ${ms / 1000} s`), ms);
      const settle = <T>(f: (x: T) => void) => (x: T) => (clearTimeout(timer), f(x));
      waiting.set(own, { done: settle(done), failed: settle(failed) });
      sealed.seal({ ...request, id: own }, (bytes) => socket.send(bytes)).catch(() => end('the link to your computer broke'));
    })
  };
  await ready.promise;
  return link;
}
