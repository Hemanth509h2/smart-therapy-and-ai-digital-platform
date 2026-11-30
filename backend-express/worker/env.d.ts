// The few Cloudflare Workers types worker/index.ts needs.
declare module 'cloudflare:node' {
  export function httpServerHandler(options: { port: number }): {
    fetch?: (request: Request, env: unknown, ctx: ExecutionContext) => Promise<Response>;
  };
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

interface ScheduledController {
  readonly cron: string;
  readonly scheduledTime: number;
  noRetry(): void;
}
