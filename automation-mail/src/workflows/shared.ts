import { NonRetryableError } from 'cloudflare:workflows';
import type { WorkflowStep, WorkflowStepConfig } from 'cloudflare:workers';
import type { Env } from '../env';
import { backend } from '../lib/backend';

export const HTTP_STEP: WorkflowStepConfig = {
  retries: { limit: 4, delay: '15 seconds', backoff: 'exponential' },
  timeout: '30 seconds',
};

/** GET an automation endpoint inside a step; a 4xx (bad key, bad query) fails
 *  the run at once, since retrying cannot fix it. */
export async function getOrFail<T>(env: Env, path: string, query?: Record<string, string>): Promise<T> {
  const { status, body } = await backend<T & { error?: string }>(env, path, { query });
  if (status >= 400) throw new NonRetryableError(`backend ${path} answered ${status}: ${body?.error ?? ''}`);
  return body;
}

type SendAnswer = { sent?: boolean; skipped?: boolean; reason?: string; error?: string };

/** One email to ask the backend for: the path and query of its send endpoint. */
export type Outgoing = { key: string; path: string; query?: Record<string, string> };

/**
 * Asks the backend to send each email, each in its own step: a retry never
 * repeats an email already sent (the backend also refuses a key twice), and
 * one failure never stops the others. 5xx and network errors are retried;
 * a 4xx or a "skipped" answer is final.
 */
export async function sendAll(env: Env, step: WorkflowStep, items: Outgoing[], label: string) {
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  for (const [i, item] of items.entries()) {
    try {
      const r = await step.do(`${label} ${i + 1}: ${item.key}`.slice(0, 256), HTTP_STEP, async () => {
        const { status, body } = await backend<SendAnswer>(env, item.path, { method: 'POST', query: item.query });
        if (status >= 400) return { sent: false, skipped: false, reason: `${status} ${body?.error ?? ''}`.trim() };
        return { sent: Boolean(body?.sent), skipped: Boolean(body?.skipped), reason: body?.reason ?? null };
      });
      if (r.sent) sent++;
      else if (r.skipped) skipped++;
      else {
        failed++;
        console.warn(`[${label}] email ${i + 1} refused: ${r.reason}`);
      }
    } catch (err) {
      failed++;
      console.error(`[${label}] email ${i + 1} failed after retries: ${err instanceof Error ? err.message : err}`);
    }
  }
  return { total: items.length, sent, skipped, failed };
}
