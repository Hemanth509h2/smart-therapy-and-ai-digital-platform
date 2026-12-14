import { NonRetryableError } from 'cloudflare:workflows';
import type { WorkflowStep, WorkflowStepConfig } from 'cloudflare:workers';
import type { Env } from '../env';
import { backend } from '../lib/backend';
import { sendText } from '../lib/whatsapp';

export const HTTP_STEP: WorkflowStepConfig = {
  retries: { limit: 4, delay: '15 seconds', backoff: 'exponential' },
  timeout: '30 seconds',
};

/** One message to send. Only what the send needs is kept in step output. */
export type Outgoing = { key: string; to: string; message: string };

/** GET an automation endpoint inside a step; a 4xx (bad key, bad query) fails
 *  the instance at once, since retrying cannot fix it. */
export async function getOrFail<T>(env: Env, path: string, query?: Record<string, string>): Promise<T> {
  const { status, body } = await backend<T & { error?: string }>(env, path, { query });
  if (status >= 400) throw new NonRetryableError(`backend ${path} answered ${status}: ${body?.error ?? ''}`);
  return body;
}

/** Sends each message in its own step, so a retry never repeats a message
 *  already sent, and one failure never stops the others. */
export async function sendAll(env: Env, step: WorkflowStep, items: Outgoing[], label: string) {
  let sent = 0;
  let failed = 0;
  for (const [i, item] of items.entries()) {
    try {
      const r = await step.do(`${label} ${i + 1}: ${item.key}`.slice(0, 256), { ...HTTP_STEP, sensitive: 'output' }, () =>
        sendText(env, item.to, item.message),
      );
      if (r.ok) sent++;
      else failed++;
    } catch (err) {
      failed++;
      console.error(`[${label}] message ${i + 1} failed after retries: ${err instanceof Error ? err.message : err}`);
    }
  }
  return { total: items.length, sent, failed };
}
