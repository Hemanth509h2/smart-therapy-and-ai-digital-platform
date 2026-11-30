import { PrismaClient } from '@prisma/client';
import { PrismaClient as AppPrismaClient } from '.prisma/app-client';
import { PrismaPg } from '@prisma/adapter-pg';
import { requestScope } from '@/lib/core/runtime';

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
// On Node the clients are created once per process. On Workers a database
// socket can't be shared between requests, so each request gets its own
// clients (see runtime.ts); worker.ts closes them when the request is done.
// `prisma` and `appDb` below always point at the right ones.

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

// The Neon URLs carry options for Prisma's old native engine (pool_timeout,
// connect_timeout in seconds). Pass the timeout to pg in its own units and
// drop what pg doesn't understand.
function adapter(url: string | undefined, envName: string) {
  if (!url) throw new Error(`${envName} is not set`);
  const parsed = new URL(url);
  const connectTimeoutSec = Number(parsed.searchParams.get('connect_timeout')) || 30;
  for (const key of ['connect_timeout', 'pool_timeout', 'connection_limit', 'pgbouncer', 'schema']) {
    parsed.searchParams.delete(key);
  }
  return new PrismaPg({
    connectionString: parsed.toString(),
    connectionTimeoutMillis: connectTimeoutSec * 1000,
  });
}

function createHipaaClient() {
  return withLogging(new PrismaClient({ adapter: adapter(process.env.DATABASE_URL_2, 'DATABASE_URL_2'), log: [...LOG] }), 'prisma');
}

function createAppClient() {
  return withLogging(new AppPrismaClient({ adapter: adapter(process.env.DATABASE_URL, 'DATABASE_URL'), log: [...LOG] }), 'appDb');
}

// One client per process on Node, kept across hot reloads in development.
const globalForPrisma = global as unknown as { prisma?: PrismaClient; appDb?: AppPrismaClient };

function current<T extends object>(key: 'prisma' | 'appDb', create: () => T): T {
  const scope = requestScope();
  if (scope) {
    let client = scope.values.get(key) as T | undefined;
    if (!client) scope.values.set(key, (client = create()));
    return client;
  }
  return ((globalForPrisma[key] as T | undefined) ??= create() as never);
}

// Forwards every property to the current client, so call sites keep writing
// prisma.user.findMany(...) and appDb.$transaction(...) as before.
function forward<T extends object>(key: 'prisma' | 'appDb', create: () => T): T {
  return new Proxy({} as T, {
    get(_target, prop) {
      const client = current(key, create);
      const value = Reflect.get(client, prop, client);
      return typeof value === 'function' ? value.bind(client) : value;
    },
    has(_target, prop) {
      return prop in current(key, create);
    },
  });
}

export const prisma: PrismaClient = forward('prisma', createHipaaClient);

export const appDb: AppPrismaClient = forward('appDb', createAppClient);

/** Closes the clients a Workers request opened (called by worker.ts). */
export async function disconnectRequestClients(values: Map<string, unknown>): Promise<void> {
  await Promise.allSettled(
    ['prisma', 'appDb'].map((key) => (values.get(key) as PrismaClient | undefined)?.$disconnect()),
  );
}
