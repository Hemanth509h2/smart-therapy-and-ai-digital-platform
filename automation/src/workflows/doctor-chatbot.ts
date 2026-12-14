// n8n 04 "Doctor chatbot (WhatsApp)": a doctor messages the STAAD WhatsApp
// number, Claude answers from four read-only tools over that doctor's own
// schedule and clients, and the answer is sent back.
//
// One instance per incoming message (started by POST /whatsapp in
// src/index.ts). Every Claude call and every tool call is its own step, so a
// crash or retry resumes where it stopped instead of asking Claude again.
// Steps that carry client data are marked sensitive, and instances are kept
// for a short time only (index.ts).
//
// The doctor's phone number comes from WhatsApp (the sender), never from the
// model: every tool call is made for that number, so a doctor can only see
// their own data. Memory across messages is plain question/answer text in a
// ChatMemory Durable Object (chat-memory.ts).
import Anthropic from '@anthropic-ai/sdk';
import { NonRetryableError } from 'cloudflare:workflows';
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from 'cloudflare:workers';
import type { ChatPair } from '../chat-memory';
import type { Env } from '../env';
import { backend } from '../lib/backend';
import { indiaDate } from '../lib/util';
import { sendText } from '../lib/whatsapp';
import { HTTP_STEP } from './shared';

export type ChatbotParams = { from: string; text: string };

const DEFAULT_MODEL = 'claude-sonnet-5-5';
const MAX_MODEL_CALLS = 6; // enough for a few tool rounds; then the bot gives up politely
const MAX_TOOL_RESULT_CHARS = 60_000;
const MAX_QUESTION_CHARS = 2_000;

const NOT_REGISTERED =
  'This WhatsApp number is not registered as a doctor on STAAD. Please message from the number on your STAAD profile.';
const CANT_ANSWER =
  "Sorry, I couldn't answer that just now. Please try again in a minute, or check the STAAD app.";
const DECLINED = 'I can only help with your schedule, sessions and clients on STAAD.';

const CLAUDE_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' },
  timeout: '3 minutes',
  sensitive: 'output',
};
const PRIVATE_HTTP_STEP: WorkflowStepConfig = { ...HTTP_STEP, sensitive: 'output' };

// The same four tools as the n8n workflow. `phone` is not a parameter: it is
// always the sender's number, added in runTool().
const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'my_overview',
    description:
      "Get the doctor's profile, today's sessions, the next 7 days of scheduled sessions, and headline counts (clients, scheduled/completed/cancelled sessions). Use for general questions like 'what's my day look like' or 'how many clients do I have'.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'my_schedule',
    description:
      "List the doctor's sessions between two dates (inclusive). Returns time and client name for each. Use for 'today', 'tomorrow', 'this week', 'last Monday', etc. Defaults to today only.",
    input_schema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Start date, YYYY-MM-DD, India time. Defaults to today.' },
        to: { type: 'string', description: 'End date, YYYY-MM-DD, India time. Defaults to the start date. At most 31 days after from.' },
        status: {
          type: 'string',
          description: 'Optional comma-separated filter: SCHEDULED, ACTIVE, COMPLETED, CANCELLED. Default excludes cancelled.',
        },
      },
    },
  },
  {
    name: 'my_clients',
    description:
      "List the doctor's clients with age, diagnosis, phone, session count, last and next session. Optionally filter by part of a name.",
    input_schema: {
      type: 'object',
      properties: { q: { type: 'string', description: "Part of the client's first or last name." } },
    },
  },
  {
    name: 'client_details',
    description:
      "Get one client's details and their session history with this doctor (latest 20). Needs the client id from the my_clients tool.",
    input_schema: {
      type: 'object',
      properties: { clientId: { type: 'string', description: "The client's id, taken from the my_clients tool." } },
      required: ['clientId'],
    },
  },
];

// Tool name -> backend endpoint and the input keys it accepts.
const TOOL_ROUTES: Record<string, { path: string; keys: string[] }> = {
  my_overview: { path: 'doctor/overview', keys: [] },
  my_schedule: { path: 'doctor/schedule', keys: ['from', 'to', 'status'] },
  my_clients: { path: 'doctor/clients', keys: ['q'] },
  client_details: { path: 'doctor/client', keys: ['clientId'] },
};

function systemPrompt(doctorName: string, now: Date): string {
  const today = indiaDate(now);
  return `You are the STAAD assistant for a therapist, replying on WhatsApp.
The doctor you are talking to: ${doctorName}.
Today is ${today.long} (${today.iso}, India time).

Rules:
- Answer ONLY from the tools. If the tools do not have it, say you don't have that information. Never invent sessions, clients or times.
- You can only see this doctor's own data. Never discuss other doctors.
- You have no access to clinical notes or reports; if asked, say they are in the STAAD app.
- Dates for the schedule tool are YYYY-MM-DD in India time. Work out 'tomorrow', 'next week', etc. from today's date.
- Keep replies short and easy to read on a phone: plain text, numbered lists for sessions (time - client), no tables, no markdown headings.
- Do not give medical advice. For anything outside schedules, sessions and clients, say what you can help with.`;
}

type ModelTurn = { content: Anthropic.Beta.BetaContentBlock[]; stopReason: Anthropic.Beta.BetaStopReason | null };
// How a turn is stored as step output (plain JSON; tool inputs are typed `unknown`).
type StoredTurn = { content: any[]; stopReason: string | null };

export class DoctorChatbotWorkflow extends WorkflowEntrypoint<Env, ChatbotParams> {
  async run(event: WorkflowEvent<ChatbotParams>, step: WorkflowStep) {
    const { from } = event.payload;
    const question = event.payload.text.trim().slice(0, MAX_QUESTION_CHARS);

    // 1. Is the sender a registered doctor? (A backend outage gets a short
    // reply rather than silence: WhatsApp still works.)
    let doctor: { name: string } | null;
    let history: ChatPair[];
    const memory = this.env.CHAT_MEMORY.getByName(from);
    try {
      doctor = await step.do('find doctor', PRIVATE_HTTP_STEP, async () => {
        const { status, body } = await backend<{ doctor?: { name?: string } }>(this.env, 'doctor/overview', { query: { phone: from } });
        if (status === 404) return null;
        if (status >= 400) throw new NonRetryableError(`find doctor: backend answered ${status}`);
        return { name: body?.doctor?.name || 'the doctor' };
      });
      if (!doctor) {
        await this.reply(step, from, NOT_REGISTERED);
        return { answered: false, reason: 'not a doctor' };
      }
      // 2. Earlier messages of this chat (plain text, newest last).
      history = await step.do('load memory', { ...PRIVATE_HTTP_STEP, retries: { limit: 2, delay: '2 seconds' } }, async () =>
        (await memory.load()) as ChatPair[],
      );
    } catch (err) {
      console.error(`[chatbot] could not start: ${err instanceof Error ? err.message : err}`);
      await this.reply(step, from, CANT_ANSWER);
      return { answered: false, reason: 'backend unavailable' };
    }

    const messages: Anthropic.Beta.BetaMessageParam[] = [];
    for (const p of history) {
      messages.push({ role: 'user', content: p.user }, { role: 'assistant', content: p.assistant });
    }
    messages.push({ role: 'user', content: question });

    // 3. Claude with tools, one step per call.
    const system = systemPrompt(doctor.name, event.timestamp);
    let answer: string | null = null;
    try {
      for (let i = 1; i <= MAX_MODEL_CALLS && answer === null; i++) {
        const turn = (await step.do(`claude ${i}`, CLAUDE_STEP, async (): Promise<StoredTurn> => this.callClaude(system, messages))) as ModelTurn;
        if (turn.stopReason === 'refusal') {
          answer = DECLINED;
          break;
        }
        messages.push({ role: 'assistant', content: turn.content });

        const toolUses = turn.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
        if (turn.stopReason === 'tool_use' && toolUses.length) {
          const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
          for (const use of toolUses) {
            const r = await step.do(`tool ${i}: ${use.name} ${use.id}`.slice(0, 256), PRIVATE_HTTP_STEP, () =>
              this.runTool(from, use.name, use.input),
            );
            results.push({ type: 'tool_result', tool_use_id: use.id, content: r.content, is_error: r.isError || undefined });
          }
          messages.push({ role: 'user', content: results });
          continue;
        }
        if (turn.stopReason === 'pause_turn') continue; // server paused a long turn: send it back as is

        const text = turn.content
          .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
          .trim();
        answer = text || CANT_ANSWER;
      }
    } catch (err) {
      console.error(`[chatbot] gave up: ${err instanceof Error ? err.message : err}`);
    }
    const replyText = answer ?? CANT_ANSWER;

    // 4. Reply, then remember the exchange (only real answers).
    await this.reply(step, from, replyText);
    if (answer && answer !== DECLINED && answer !== CANT_ANSWER) {
      try {
        await step.do('save memory', { ...PRIVATE_HTTP_STEP, retries: { limit: 2, delay: '2 seconds' } }, () =>
          memory.add({ user: question, assistant: answer! }),
        );
      } catch {
        /* the reply went out; a lost memory entry is harmless */
      }
    }
    return { answered: answer !== null };
  }

  private async reply(step: WorkflowStep, to: string, text: string) {
    try {
      await step.do('reply', PRIVATE_HTTP_STEP, () => sendText(this.env, to, text));
    } catch (err) {
      console.error(`[chatbot] reply failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async callClaude(system: string, messages: Anthropic.Beta.BetaMessageParam[]): Promise<ModelTurn> {
    // Step retries handle transient failures; the SDK's own retries stay low
    // so the two don't multiply.
    const client = new Anthropic({
      apiKey: this.env.ANTHROPIC_API_KEY,
      baseURL: this.env.ANTHROPIC_BASE_URL || undefined,
      maxRetries: 1,
      timeout: 150_000,
    });
    try {
      const res = await client.beta.messages.create({
        model: this.env.CLAUDE_MODEL || DEFAULT_MODEL,
        max_tokens: 16_000,
        system,
        tools: TOOLS,
        messages,
        output_config: { effort: 'low' },
        // If Claude declines a request on policy grounds, the API retries it on
        // a fallback model inside the same call.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });
      return { content: res.content, stopReason: res.stop_reason };
    } catch (err) {
      // Bad request, bad key, no credit: retrying won't help.
      if (err instanceof Anthropic.APIError && err.status && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
        throw new NonRetryableError(`Claude API ${err.status}: ${err.message}`);
      }
      throw err;
    }
  }

  /** Runs one tool for the sender's number. A 4xx from the backend (bad date,
   *  unknown client) goes back to Claude as an error so it can correct itself. */
  private async runTool(phone: string, name: string, input: unknown): Promise<{ content: string; isError: boolean }> {
    const route = TOOL_ROUTES[name];
    if (!route) return { content: `Unknown tool ${name}.`, isError: true };
    const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const query: Record<string, string> = {};
    for (const k of route.keys) {
      const v = args[k];
      if (typeof v === 'string' && v.trim()) query[k] = v.trim().slice(0, 200);
    }
    query.phone = phone; // last, so it can never be overridden
    const { status, body } = await backend(this.env, route.path, { query });
    if (status >= 400) return { content: body?.error || `The request failed (${status}).`, isError: true };
    const text = JSON.stringify(body);
    return { content: text.length > MAX_TOOL_RESULT_CHARS ? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}… (cut short)` : text, isError: false };
  }
}
