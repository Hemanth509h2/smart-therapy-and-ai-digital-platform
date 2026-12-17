// Traffic and CPU of the Cloudflare Workers the frontend and backend run on,
// for the admin "Database & hosting" page. A Worker has no machine of its own
// (no CPU load, memory or disk to read), so these come from Cloudflare's
// analytics API instead: requests, errors, subrequests and CPU / response time
// per request, over the last 24 hours.
//
// Needs, on the backend:
//   CF_ACCOUNT_ID         the Cloudflare account id (not a secret)
//   CF_ANALYTICS_TOKEN    an API token with only "Account Analytics: Read"
// and optionally CF_FRONTEND_WORKER / CF_BACKEND_WORKER, the Worker names
// (default staad / smart-backend, as in each app's wrangler.jsonc).

export interface WorkerStats {
  script: string;
  periodHours: number;
  requests: number;
  errors: number;
  subrequests: number;
  /** CPU time per request, in milliseconds. */
  cpuP50Ms: number;
  cpuP99Ms: number;
  /** Time to answer a request, in milliseconds. */
  wallP50Ms: number;
  wallP99Ms: number;
}

export type WorkersStatsResult = { ok: true; byScript: Record<string, WorkerStats> } | { ok: false; reason: string };

const PERIOD_HOURS = 24;

export const workerNames = () => ({
  frontend: process.env.CF_FRONTEND_WORKER || 'staad',
  backend: process.env.CF_BACKEND_WORKER || 'smart-backend',
});

const QUERY = `query($account: String!, $since: Time!, $until: Time!, $scripts: [string!]) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      workersInvocationsAdaptive(
        limit: 50
        filter: { datetime_geq: $since, datetime_leq: $until, scriptName_in: $scripts }
      ) {
        dimensions { scriptName }
        sum { requests errors subrequests }
        quantiles { cpuTimeP50 cpuTimeP99 wallTimeP50 wallTimeP99 }
      }
    }
  }
}`;

const ms = (micro: unknown) => Math.round((Number(micro) || 0) / 10) / 100; // µs → ms, 2 decimals

/** Never throws: a missing setting or an API failure comes back as a reason to show. */
export async function workersStats(scripts: string[]): Promise<WorkersStatsResult> {
  const account = process.env.CF_ACCOUNT_ID;
  const token = process.env.CF_ANALYTICS_TOKEN;
  if (!account || !token) {
    return {
      ok: false,
      reason:
        'To see requests, errors and CPU time here, create a Cloudflare API token with only "Account Analytics: Read", then set it on the backend as CF_ANALYTICS_TOKEN, with CF_ACCOUNT_ID set to the account id.',
    };
  }
  const until = new Date();
  const since = new Date(until.getTime() - PERIOD_HOURS * 3600_000);
  try {
    const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: QUERY, variables: { account, since: since.toISOString(), until: until.toISOString(), scripts } }),
      signal: AbortSignal.timeout(8000),
    });
    const body: any = await res.json().catch(() => null);
    if (res.status === 401 || res.status === 403) {
      return { ok: false, reason: 'Cloudflare refused CF_ANALYTICS_TOKEN. Check that the token is valid and has "Account Analytics: Read".' };
    }
    if (!res.ok || !body || body.errors?.length) {
      const why = body?.errors?.[0]?.message;
      return { ok: false, reason: `Cloudflare analytics answered ${res.status}${why ? `: ${String(why).slice(0, 160)}` : ''}.` };
    }
    const rows: any[] = body.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? [];
    const byScript: Record<string, WorkerStats> = {};
    for (const script of scripts) {
      // One row per Worker (scriptName is the only dimension); none = no traffic.
      const r = rows.find((x) => x.dimensions?.scriptName === script);
      byScript[script] = {
        script,
        periodHours: PERIOD_HOURS,
        requests: Number(r?.sum?.requests) || 0,
        errors: Number(r?.sum?.errors) || 0,
        subrequests: Number(r?.sum?.subrequests) || 0,
        cpuP50Ms: ms(r?.quantiles?.cpuTimeP50),
        cpuP99Ms: ms(r?.quantiles?.cpuTimeP99),
        wallP50Ms: ms(r?.quantiles?.wallTimeP50),
        wallP99Ms: ms(r?.quantiles?.wallTimeP99),
      };
    }
    return { ok: true, byScript };
  } catch (e: any) {
    return { ok: false, reason: `Couldn't reach Cloudflare analytics (${e?.name === 'TimeoutError' ? 'timed out' : 'network error'}).` };
  }
}
