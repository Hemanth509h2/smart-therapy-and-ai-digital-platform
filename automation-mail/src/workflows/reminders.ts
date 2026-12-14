// Email twin of WhatsApp workflow 02: email clients whose session starts in
// about 1 hour (60-75 min) or about 24 hours (1440-1455 min), with their join
// link. Started every 15 minutes, so each session falls in each window once;
// the backend also sends each session/window at most once.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from '../env';
import { getOrFail, sendAll, type Outgoing } from './shared';

type ListResponse = { sessionIds: string[] };

// The backend measures the window from the moment it is asked, so a late
// retry would shift it: keep retries few and quick.
const FETCH_STEP = { retries: { limit: 2, delay: '5 seconds', backoff: 'constant' }, timeout: '30 seconds' } as const;

const WINDOWS = [
  { name: '1 hour', from: 60, to: 75 },
  { name: '24 hours', from: 1440, to: 1455 },
];

export class RemindersWorkflow extends WorkflowEntrypoint<Env> {
  async run(_event: WorkflowEvent<unknown>, step: WorkflowStep) {
    const outgoing: Outgoing[] = [];
    for (const w of WINDOWS) {
      const items = await step.do(`list sessions in ${w.name}`, FETCH_STEP, async (): Promise<Outgoing[]> => {
        const data = await getOrFail<ListResponse>(this.env, 'email/reminders', { fromMinutes: String(w.from), toMinutes: String(w.to) });
        return (data.sessionIds ?? []).map((id) => ({
          key: `${id}-${w.from}`,
          path: `email/reminders/${encodeURIComponent(id)}`,
          query: { window: String(w.from) },
        }));
      });
      outgoing.push(...items);
    }
    const result = await sendAll(this.env, step, outgoing, 'email reminder');
    if (result.total) console.log(`[mail reminders] ${result.sent}/${result.total} sent, ${result.skipped} skipped, ${result.failed} failed`);
    return result;
  }
}
