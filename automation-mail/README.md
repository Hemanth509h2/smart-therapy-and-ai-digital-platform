# STAAD mail automation (Cloudflare Workflows)

The email twin of `../automation`. That Worker sends WhatsApp messages and
stays as it is; this one, `staad-mail-automation`, sends the same three
notifications as emails. Both can run side by side.

| WhatsApp (`../automation`) | Email (this Worker) | To | Starts |
|---|---|---|---|
| 01 daily doctor schedule | `DailyScheduleWorkflow` | each therapist with sessions today | every day at 07:00 India time |
| 02 session reminders | `RemindersWorkflow` | the client, with their join link | about 1 hour and about 24 hours before a session (checked every 15 minutes) |
| 03 send session link | `SessionLinkWorkflow` | the client | `POST /send-session-link` with `{"sessionId": "..."}` |
| 04 doctor chatbot | (none) | | WhatsApp only |

How it works:

- The backend sends every email (`backend-express/src/routes/automation-email.ts`),
  so it uses the same SMTP setup, email layout and the **sessions** sender
  from Admin > Mail. This Worker only decides when, and asks the backend
  to send, one step per email.
- Therapists get the email of their account. Clients get every address on
  file: the email the therapist entered and their own login email.
  Placeholder addresses are never used. Someone with no email is skipped.
- Each email is sent at most once: the backend records a key per email in
  the audit log (`automation.email`). Keys are therapist + day, session + window,
  or session + run. A step that retries after the email went out is skipped.
- A cancelled, completed or past session gets no reminder. A link for a
  deleted, cancelled or completed session fails the run without sending.
- Run history holds ids and "sent / skipped (reason)" only, never names or
  addresses.

## Setup

```bash
cd automation-mail
npm install

npx wrangler secret put AUTOMATION_API_KEY   # same value as the backend's AUTOMATION_API_KEY
npx wrangler secret put WEBHOOK_SECRET       # e.g. `openssl rand -hex 32`; callers of /send-session-link send it

npx wrangler deploy
```

On the backend:

- Set the SMTP values (see `backend-express/.env.example`) and choose the
  sessions sender on Admin > Mail.
- Set `APP_URL` so join links point at the right site. Without it,
  reminders go out without a link and session-link emails are skipped.

In `wrangler.jsonc`, `BACKEND_URL` and the `services` block work the same way
as in `../automation`.

The schedules use one cron trigger, `*/15 * * * *`. It starts the reminders
every time and the daily schedule on the 01:30 UTC tick. One trigger instead
of two keeps the account's cron trigger count low: the backend uses 2 and
`../automation` uses 2. Check your plan's limit before adding more.

All backend calls from both automation Workers count towards the backend's
`/api/automation` limit of 300 requests per 10 minutes. This Worker makes one
call per email, which is fine at today's size. If the limit is hit, the
backend answers 429 and the step retries later.

About 15 minutes after the first deploy, check that a reminders run happened:
`npx wrangler workflows instances list staad-mail-session-reminders`.

## Routes

| Route | What |
|---|---|
| `GET /` | `{"status":"ok"}` |
| `POST /send-session-link` | header `x-staad-webhook-secret`; body `{"sessionId"}`; 202 with the run id |
| `POST /run/daily-schedule`, `POST /run/reminders` | run 01 / 02 now (header `x-staad-webhook-secret`), for testing |

## Local development

```bash
cp .dev.vars.example .dev.vars
npx wrangler dev
npx tsc --noEmit
```

As in `../automation`, the service binding isn't connected locally. Remove the
`services` block from a copy of the config and point `BACKEND_URL` at a local
backend, and keep that backend on a test database: these runs send real emails.
