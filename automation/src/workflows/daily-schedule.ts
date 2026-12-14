// n8n 01 "Daily doctor schedule (7 AM)": every morning, WhatsApp each doctor
// who has sessions today the day's list. The backend builds the messages.
// Runs on the schedule in wrangler.jsonc (01:30 UTC = 07:00 India time).
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from '../env';
import { HTTP_STEP, getOrFail, sendAll, type Outgoing } from './shared';

type ScheduleResponse = {
  date: string;
  doctors: { doctor: { id?: string; phoneNumber?: string | null }; shouldSend: boolean; message: string }[];
};

export class DailyScheduleWorkflow extends WorkflowEntrypoint<Env> {
  async run(_event: WorkflowEvent<unknown>, step: WorkflowStep) {
    const outgoing = await step.do('get doctors schedule', { ...HTTP_STEP, sensitive: 'output' }, async (): Promise<Outgoing[]> => {
      const data = await getOrFail<ScheduleResponse>(this.env, 'doctors/schedule');
      return (data.doctors ?? [])
        .filter((d) => d.shouldSend && d.doctor?.phoneNumber && d.message)
        .map((d, i) => ({ key: d.doctor.id ?? `doctor-${i + 1}`, to: d.doctor.phoneNumber!, message: d.message }));
    });
    const result = await sendAll(this.env, step, outgoing, 'send schedule');
    console.log(`[daily-schedule] ${result.sent}/${result.total} sent, ${result.failed} failed`);
    return result;
  }
}
