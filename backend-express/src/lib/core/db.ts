import { PrismaClient } from '@prisma/client';
import { PrismaClient as AppPrismaClient } from '.prisma/app-client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { isWorkers, requestScope } from '@/lib/core/runtime';

// Two databases:
//   prisma - HIPAA database (DATABASE_URL_2): users, clients, sessions, notes,
//            reports, progress, invites, messages, support tickets, audit log.
//   appDb  - app database (DATABASE_URL): therapist and admin profiles, plans,
//            subscriptions, payments, coupons, usage, settings, module data.
// They can't join each other: rows link by plain ids (userId, therapistId), so
// fetch the other side with the other client. Never store patient data in appDb.
//
// Both clients run without Prisma's native engine (engineType = "client" in
// the schemas) and talk to Postgres through the `pg` driver, so the same code
// runs on Node and on Cloudflare Workers.
//
// On Node the clients are created once per process. On Workers each request
// gets its own clients (see current() below and runtime.ts); worker.ts closes
// them when the request is done. `prisma` and `appDb` always point at the
// right ones.

// Query logs flood the terminal on every request. Keep them off by default;
// set PRISMA_LOG_QUERIES=true in .env when debugging the database layer.
//
// Neon's pooler closes idle connections, so the pool periodically reports
// `Error { kind: Closed }`. Those are self-healing (the next query opens a
// fresh connection), so filter them out of the error stream instead of
// letting them look like real outages. Real errors still surface.
const VERBOSE = process.env.PRISMA_LOG_QUERIES === 'true';

const LOG = [
  { emit: 'event', level: 'error' },
  ...(VERBOSE ? ([{ emit: 'event', level: 'query' }, 'warn'] as const) : []),
] as const;

function withLogging<T extends PrismaClient | AppPrismaClient>(client: T, tag: string): T {
  client.$on('error' as never, ((e: { message?: string }) => {
    if (e?.message?.includes('kind: Closed') || e?.message?.includes('Closed')) return;
    console.error(`[${tag}]`, e?.message ?? e);
  }) as never);
  if (VERBOSE) {
    client.$on('query' as never, ((e: { query?: string; duration?: number }) => {
      console.log(`[${tag}] ${e.duration}ms ${e.query}`);
    }) as never);
  }
  return client;
}

type Db = 'hipaa' | 'app';
const URL_ENV: Record<Db, string> = { hipaa: 'DATABASE_URL_2', app: 'DATABASE_URL' };

/** Scope key under which worker.ts puts a Hyperdrive connection string for a database. */
export const dbUrlOverrideKey = (db: Db) => `dbUrl:${db}`;

// The Neon URLs carry options for Prisma's old native engine (pool_timeout,
// connect_timeout in seconds). Pass the timeout to pg in its own units and
// drop what pg doesn't understand.
function poolConfig(db: Db): pg.PoolConfig {
  const url = (requestScope()?.values.get(dbUrlOverrideKey(db)) as string | undefined) ?? process.env[URL_ENV[db]];
  if (!url) throw new Error(`${URL_ENV[db]} is not set`);
  const parsed = new URL(url);
  const connectTimeoutSec = Number(parsed.searchParams.get('connect_timeout')) || 30;
  // pg-connection-string currently treats these modes as verify-full, but
  // warns that pg v9 will switch to standard libpq semantics. Preserve today's
  // certificate-verifying behavior explicitly unless the operator opted into
  // libpq compatibility.
  const sslmode = parsed.searchParams.get('sslmode')?.toLowerCase();
  if (
    parsed.searchParams.get('uselibpqcompat')?.toLowerCase() !== 'true' &&
    ['prefer', 'require', 'verify-ca'].includes(sslmode ?? '')
  ) {
    parsed.searchParams.set('sslmode', 'verify-full');
  }
  for (const key of ['connect_timeout', 'pool_timeout', 'connection_limit', 'pgbouncer', 'schema']) {
    parsed.searchParams.delete(key);
  }
  return {
    connectionString: parsed.toString(),
    connectionTimeoutMillis: connectTimeoutSec * 1000,
    // A Workers request may hold at most 6 open connections (sockets and
    // fetches together): at most 2 per database leaves room for Firebase calls.
    ...(isWorkers() ? { max: 2 } : {}),
  };
}

// An idle connection dropped by the server (Neon closes idle ones) must not
// crash the process; the next query opens a fresh connection.
function onPoolError(db: Db) {
  return (e: Error) => {
    if (!String(e?.message).includes('Closed')) console.error(`[db:${db}] idle connection error:`, e?.message);
  };
}

function createClient(db: Db) {
  const adapter = new PrismaPg(poolConfig(db), { onPoolError: onPoolError(db) });
  return db === 'hipaa'
    ? withLogging(new PrismaClient({ adapter, log: [...LOG] }), 'prisma')
    : withLogging(new AppPrismaClient({ adapter, log: [...LOG] }), 'appDb');
}

// On Node one client per database serves the whole process (kept across hot
// reloads in development). On Workers each request gets its own clients:
// sockets can't be shared between requests, and one Prisma client shared by
// concurrent requests batches their queries together, which Workers cancels
// as a hung request. worker.ts closes them when the request is done.
const globalForPrisma = global as unknown as Partial<Record<Db, object>>;

function current(db: Db): object {
  const scope = requestScope();
  if (!scope) return (globalForPrisma[db] ??= createClient(db));
  const key = `client:${db}`;
  let client = scope.values.get(key) as object | undefined;
  if (!client) scope.values.set(key, (client = createClient(db)));
  return client;
}

// Forwards every property to the current client, so call sites keep writing
// prisma.user.findMany(...) and appDb.$transaction(...) as before.
function forward<T extends object>(db: Db): T {
  return new Proxy({} as T, {
    get(_target, prop) {
      const client = current(db);
      const value = Reflect.get(client, prop, client);
      return typeof value === 'function' ? value.bind(client) : value;
    },
    has(_target, prop) {
      return prop in current(db);
    },
  });
}

export const prisma: PrismaClient = forward<PrismaClient>('hipaa');

export const appDb: AppPrismaClient = forward<AppPrismaClient>('app');

/** Closes the database clients a Workers request opened (called by worker.ts). */
export async function closeRequestPools(values: Map<string, unknown>): Promise<void> {
  await Promise.allSettled(
    (['hipaa', 'app'] as const).map((db) => {
      const client = values.get(`client:${db}`) as PrismaClient | undefined;
      values.delete(`client:${db}`);
      return client?.$disconnect();
    }),
  );
}
