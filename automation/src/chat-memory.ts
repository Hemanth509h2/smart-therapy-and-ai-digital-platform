// Chatbot memory: the last few question/answer pairs of one doctor's chat,
// as plain text (one Durable Object per WhatsApp number). A Durable Object,
// not KV, because a follow-up a few seconds later must see the previous turn.
// It holds client details from replies, so it is wiped a day after the last
// message.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';

export type ChatPair = { user: string; assistant: string };

export const MAX_PAIRS = 8; // the n8n workflow kept a window of 8
const KEEP_MS = 24 * 60 * 60 * 1000;

export class ChatMemory extends DurableObject<Env> {
  async load(): Promise<ChatPair[]> {
    const at = (await this.ctx.storage.get<number>('at')) ?? 0;
    if (Date.now() - at > KEEP_MS) return [];
    return (await this.ctx.storage.get<ChatPair[]>('pairs')) ?? [];
  }

  async add(pair: ChatPair): Promise<void> {
    const pairs = [...(await this.load()), pair].slice(-MAX_PAIRS);
    await this.ctx.storage.put({ pairs, at: Date.now() });
    await this.ctx.storage.setAlarm(Date.now() + KEEP_MS);
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
