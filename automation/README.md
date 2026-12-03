# STAAD automation (Cloudflare Workflows)

The four n8n workflows in `../n8n` rebuilt as one Cloudflare Worker,
`staad-automation`, with a Cloudflare Workflow for each. They call the same
backend endpoints (`/api/automation/*`, see `../n8n/README.md`) and send the
same messages, so n8n is no longer needed once this is deployed.

| n8n | Workflow class | Starts |
|---|---|---|
| 01 daily doctor schedule | `DailyScheduleWorkflow` | every day at 07:00 India time (`30 1 * * *` UTC) |
| 02 session reminders | `RemindersWorkflow` | every 15 minutes (sessions 60-75 min and 24 h-24 h 15 min away) |
| 03 send session link | `SessionLinkWorkflow` | `POST /send-session-link` with `{"sessionId": "..."}` |
| 04 doctor chatbot | `DoctorChatbotWorkflow` | each WhatsApp text message (`POST /whatsapp`) |

How it differs from n8n:

- Each WhatsApp message is its own durable step. A retry never sends a
  message twice, and one bad number never stops the rest.
- The chatbot makes each Claude call and each tool call its own step, so a
  crash picks up where it stopped. Tools always run for the sender's own
  number, never one the model chose.
  - Memory is the last 8 question/answer pairs per doctor, kept in a Durable
    Object and wiped a day after the last message.
  - If Claude declines a request on policy grounds, the API's server-side
    fallback (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`)
    retries it on a fallback model in the same call. It is billed at that
    model's rates.
  - When even that declines, or anything fails, the doctor gets a short
    reply instead of silence.
- Meta re-delivers webhooks. Each WhatsApp message id is answered once, and a
  message older than an hour is not answered.
- Chatbot runs are kept for 1 day, or 3 days if they failed. Steps that carry
  client data are marked sensitive, so their output is hidden. The run's
  input is not hidden: the sender's number and question stay visible in the
  dashboard and in `wrangler workflows instances describe` for that time.

## Setup

```bash
cd automation
npm install

# Secrets (each asks for the value)
npx wrangler secret put AUTOMATION_API_KEY        # same value as the backend's AUTOMATION_API_KEY
npx wrangler secret put WHATSAPP_TOKEN            # WhatsApp Cloud API access token (permanent system-user token)
npx wrangler secret put WHATSAPP_PHONE_NUMBER_ID  # the sending number's id from Meta (not the number)
npx wrangler secret put WHATSAPP_VERIFY_TOKEN     # any random string, also typed into Meta's webhook settings
npx wrangler secret put WHATSAPP_APP_SECRET       # Meta app > App settings > Basic > App secret
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put WEBHOOK_SECRET            # e.g. `openssl rand -hex 32`; callers of /send-session-link send it

npx wrangler deploy
```

In `wrangler.jsonc`:

- `BACKEND_URL` is the backend's public address. The value there,
  `smart-backend.consoles.workers.dev`, was guessed from the frontend's
  subdomain, so check it.
- The `services` block sends backend calls straight to the `smart-backend`
  Worker. If the backend runs elsewhere (Docker, Vercel), delete that block,
  and `BACKEND_URL` is used instead.
- `CLAUDE_MODEL` is the chatbot's model, `claude-sonnet-5-5`, as in n8n.

Then, in the Meta developer console, go to WhatsApp > Configuration > Webhook:

- Callback URL: `https://staad-automation.<your-subdomain>.workers.dev/whatsapp`
- Verify token: your `WHATSAPP_VERIFY_TOKEN`
- Subscribe to the **messages** field.

Turn off the n8n workflows (and any n8n container) once this is live, or
every message goes out twice.

The schedules use the Workflows `schedules` setting, which `/run/*` does not
exercise. About 15 minutes after the first deploy, check a reminders run
happened: `npx wrangler workflows instances list staad-session-reminders`.

The join link in workflow 03 is built by the backend from its `APP_URL` (or
from the first `ALLOWED_ORIGINS` entry when `APP_URL` is unset). Set `APP_URL`
on the backend Worker so links point at the right site.

WhatsApp only allows free-form text to someone who messaged the number in the
last 24 hours. The schedule, reminders and join links are business-initiated,
so to reach everyone they need approved message templates. Until then, Meta
refuses those sends with error 131047. The step logs the refusal and the
workflow carries on with the next message. The same limit applied to n8n.

## Routes

| Route | What |
|---|---|
| `GET /` | `{"status":"ok"}` |
| `POST /send-session-link` | header `x-staad-webhook-secret`; body `{"sessionId"}`; 202 with the run id. Also answers at n8n's path `/webhook/staad-send-session-link`, so callers only change the host. |
| `GET /whatsapp` | Meta's webhook verification |
| `POST /whatsapp` | Meta's message events; requests without a valid `X-Hub-Signature-256` get 403 |
| `POST /run/daily-schedule`, `POST /run/reminders` | run 01 / 02 now (header `x-staad-webhook-secret`), for testing |

## Watching runs

- Dashboard: Workers & Pages > Workflows. Each run and step is listed there;
  sensitive step output is hidden.
- From the CLI: `npx wrangler workflows instances list staad-session-reminders`,
  then `npx wrangler workflows instances describe staad-session-reminders <id>`.
- Logs: `npx wrangler tail`. Nothing logs message text or phone numbers.

## Local development

```bash
cp .dev.vars.example .dev.vars   # dummy or test values
npx wrangler dev
npx tsc --noEmit                 # type check
```

The service binding shows as "not connected" locally, so backend calls fail
unless you remove the `services` block from a copy of the config and point
`BACKEND_URL` at a local backend. `WHATSAPP_API_URL` and `ANTHROPIC_BASE_URL`
can point at fake servers for tests. Leave both unset in production.
