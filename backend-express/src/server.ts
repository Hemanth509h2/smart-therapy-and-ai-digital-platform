// Express server entry: network tweaks, .env loading and the HTTP listener.
// Live speech-to-text is handled by the standalone relay in ../ai (stt package).
import 'dotenv/config';
import dns from 'dns';

// --- Network resilience (must run before any outbound HTTP) ---------------
// This machine's IPv6 is broken (ENETUNREACH) and latency to Google/Neon can
// be several seconds, so: prefer IPv4 for DNS, and give Node's global fetch
// (used for Firebase Auth and Firestore, see lib/core/google.ts) generous
// timeouts. Cloudflare Workers start from worker/index.ts instead.
dns.setDefaultResultOrder('ipv4first');
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { setGlobalDispatcher, Agent } = require('undici');
  setGlobalDispatcher(
    new Agent({
      connect: { timeout: 30_000 },
      headersTimeout: 60_000,
      bodyTimeout: 60_000,
    })
  );
} catch {}
// ---------------------------------------------------------------------------

// Imported after the network setup so no client is created before it.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createApp } = require('./app') as typeof import('./app');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { safeErrorSummary } = require('./lib/http/apiError') as typeof import('./lib/http/apiError');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { flushAccessLog } = require('./lib/http/accessLog') as typeof import('./lib/http/accessLog');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma, appDb } = require('./lib/core/db') as typeof import('./lib/core/db');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { transcriptEncryptionState } = require('./lib/sessions/transcript-crypto') as typeof import('./lib/sessions/transcript-crypto');

// --- Process-level error logging -------------------------------------------
// Summaries only (safeErrorSummary): error messages can carry patient data.
// A stray rejected promise is logged and the server keeps running; an
// uncaught exception leaves the process in an unknown state, so it is logged
// and the server shuts down (Docker's restart policy starts a fresh one).
process.on('unhandledRejection', (reason) => {
  console.error('[process] unhandled promise rejection:', safeErrorSummary(reason));
});
process.on('uncaughtException', (err) => {
  console.error('[process] uncaught exception:', safeErrorSummary(err));
  void shutdown('uncaughtException', 1);
});

const port = parseInt(process.env.PORT || '4000', 10);

if (process.env.NODE_ENV === 'production' && transcriptEncryptionState() !== 'on') {
  console.warn('⚠️  [transcripts] transcript encryption is off or its key is unusable: live-session transcripts and captions are stored in Firestore as plain text, or not at all. Set TRANSCRIPT_ENCRYPTION_KEY (see .env.example).');
}

if (process.env.AUTH_DISABLED === 'true') {
  console.warn('⚠️  [auth] AUTH_DISABLED=true — API routes trust client-supplied identity (x-dev-uid). DEV ONLY, never deploy like this.');
}

const server = createApp().listen(port, () => {
  console.log(`> Ready on http://localhost:${port}`);
});

// Without this, a busy port makes the process exit silently with code 0.
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`✖ Port ${port} is already in use. Stop the other server or set PORT.`);
  } else {
    console.error('✖ Server failed to start:', err.code || err.message);
  }
  process.exit(1);
});

// --- Graceful shutdown -------------------------------------------------------
// On SIGTERM (docker stop, redeploys) / SIGINT (Ctrl-C): stop accepting
// connections, let requests in progress finish, wait for pending access-log
// writes, close the database pools, then exit. If that takes longer than
// SHUTDOWN_TIMEOUT_MS (default 10 s; Docker kills after 10 s by default),
// open connections are cut and the process exits anyway.
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 10_000;
let shuttingDown = false;

async function shutdown(reason: string, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${reason}: shutting down…`);
  const force = setTimeout(() => {
    console.error(`[server] shutdown took over ${SHUTDOWN_TIMEOUT_MS}ms; exiting now`);
    server.closeAllConnections?.();
    process.exit(exitCode || 1);
  }, SHUTDOWN_TIMEOUT_MS);
  force.unref();

  try {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Keep-alive sockets with no request in progress would hold close() open.
      server.closeIdleConnections?.();
    });
    await flushAccessLog(3000);
    await Promise.allSettled([prisma.$disconnect(), appDb.$disconnect()]);
  } catch (err) {
    console.error('[server] error during shutdown:', safeErrorSummary(err));
    exitCode = exitCode || 1;
  }
  clearTimeout(force);
  process.exit(exitCode);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
