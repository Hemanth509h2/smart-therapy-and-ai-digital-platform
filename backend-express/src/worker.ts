interface Env {
  ORIGIN_URL: string;
}

const HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    let origin: URL;
    try {
      origin = new URL(env.ORIGIN_URL);
    } catch {
      return new Response('Worker origin is not configured', { status: 500 });
    }

    const incomingUrl = new URL(request.url);
    const outgoingUrl = new URL(incomingUrl.pathname + incomingUrl.search, origin);

    const headers = new Headers(request.headers);
    for (const name of HOP_BY_HOP_HEADERS) {
      headers.delete(name);
    }
    headers.set('host', outgoingUrl.host);
    headers.set('x-forwarded-host', incomingUrl.host);
    headers.set('x-forwarded-proto', incomingUrl.protocol.replace(':', ''));

    const method = request.method;
    const init: RequestInit = {
      method,
      headers,
      redirect: 'manual',
    };
    if (method !== 'GET' && method !== 'HEAD') {
      init.body = request.body;
    }

    try {
      return await fetch(outgoingUrl, init);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown origin error';
      return new Response(`Backend origin unavailable: ${message}`, { status: 502 });
    }
  },
};
