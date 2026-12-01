import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createApp, shutdown } from '../src/http.js';
import { RateLimiter } from '../src/rate-limit.js';
import { ShukalApi, ShukalUnavailableError } from '../src/shukal-api.js';
import { rawPost, startServer, TOKEN, type Route } from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await close?.();
  close = undefined;
});

async function serve(routes: Record<string, Route>, env: Record<string, string> = {}) {
  const server = await startServer(routes, env);
  close = server.close;
  return server;
}

const auth = { authorization: `Bearer ${TOKEN}` };
const listLists = { name: 'list_lists', arguments: {} };

describe('authentication: token passthrough, nothing kept', () => {
  it('answers 401 with the RFC 9728 metadata address when the token is missing, and the metadata is served', async () => {
    const { url, api } = await serve({});
    const response = await rawPost(url, 'tools/call', listLists);
    expect(response.status).toBe(401);
    const challenge = response.headers.get('www-authenticate') ?? '';
    const metadataUrl = /resource_metadata="([^"]+)"/u.exec(challenge)?.[1];
    expect(metadataUrl).toBeDefined();
    expect((await (await fetch(metadataUrl!)).json()).resource).toBe(url.href);
    expect(api.calls).toHaveLength(0);
  });

  it('never writes the token to any log, response body or error, whatever the Shukal API answers', async () => {
    const written: string[] = [];
    const capture = (chunk: unknown) => {
      written.push(String(chunk));
      return true;
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(' ')));

    const echo = `token ${TOKEN} rejected`;
    const answers: Route[] = [
      () => ({ body: { lists: [] } }),
      () => ({ status: 401, body: { error: { code: 'INVALID_TOKEN', message: echo, details: { token: TOKEN } } } }),
      () => ({ status: 500, raw: echo }),
      () => ({ body: { lists: [{ id: TOKEN }] } }),
      () => {
        throw new Error(echo);
      },
    ];
    for (const answer of answers) {
      const { url, close: stop } = await startServer({ 'GET /v1/lists': answer });
      const body = await (await rawPost(url, 'tools/call', listLists, auth)).text();
      expect(body).not.toContain(TOKEN);
      await stop();
    }
    // A malformed header that carries a token-shaped value is refused without echoing it.
    const { url, close: stop } = await startServer({});
    const refused = await rawPost(url, 'tools/list', {}, { authorization: `Token ${TOKEN}` });
    expect(refused.status).toBe(401);
    expect(await refused.text()).not.toContain(TOKEN);
    expect(refused.headers.get('www-authenticate')).not.toContain(TOKEN);
    await stop();

    expect(written.join('\n')).not.toContain(TOKEN);
  });
});

describe('rate limits', () => {
  it('limits each token per minute and answers 429 with Retry-After', async () => {
    const { url } = await serve({ 'GET /v1/lists': () => ({ body: { lists: [] } }) }, { RATE_LIMIT_PER_TOKEN: '2' });
    expect((await rawPost(url, 'tools/call', listLists, auth)).status).toBe(200);
    expect((await rawPost(url, 'tools/call', listLists, auth)).status).toBe(200);
    const limited = await rawPost(url, 'tools/call', listLists, auth);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // Another token is counted on its own.
    const other = { authorization: `Bearer spat_${'U'.repeat(43)}` };
    expect((await rawPost(url, 'tools/call', listLists, other)).status).toBe(200);
  });

  it('limits each client address per minute, with or without a token', async () => {
    const { url } = await serve({}, { RATE_LIMIT_PER_ADDRESS: '2' });
    expect((await rawPost(url, 'tools/list', {})).status).toBe(200);
    expect((await rawPost(url, 'tools/list', {})).status).toBe(200);
    expect((await rawPost(url, 'tools/list', {})).status).toBe(429);
  });

  it('forgets every counter when the window rolls over', () => {
    let now = 0;
    const limiter = new RateLimiter(60_000, () => now);
    expect(limiter.take([['a', 1]])).toBe(0);
    expect(limiter.take([['a', 1]])).toBe(60);
    now = 60_000;
    expect(limiter.take([['a', 1]])).toBe(0);
  });
});

describe('client address from the trusted proxy only', () => {
  const headers = { ...auth, 'cf-connecting-ip': '192.0.2.7', 'cf-ipcountry': 'IL' };

  it('passes the caller address and country on to Shukal when the request comes from the trusted proxy', async () => {
    const { url, api } = await serve(
      { 'GET /v1/lists': () => ({ body: { lists: [] } }) },
      { TRUSTED_PROXY_ADDRESS: '127.0.0.1', RATE_LIMIT_PER_ADDRESS: '1' },
    );
    expect((await rawPost(url, 'tools/call', listLists, headers)).status).toBe(200);
    expect(api.calls[0].headers.get('cf-connecting-ip')).toBe('192.0.2.7');
    expect(api.calls[0].headers.get('cf-ipcountry')).toBe('IL');
    // The address limit counts the caller, not the proxy: another caller behind the same proxy still gets through.
    expect((await rawPost(url, 'tools/call', listLists, { ...headers, 'cf-connecting-ip': '192.0.2.8' })).status).toBe(200);
    expect((await rawPost(url, 'tools/call', listLists, headers)).status).toBe(429);
  });

  it('ignores those headers from any other peer and passes nothing on', async () => {
    const { url, api } = await serve(
      { 'GET /v1/lists': () => ({ body: { lists: [] } }) },
      { TRUSTED_PROXY_ADDRESS: '10.0.0.9' },
    );
    expect((await rawPost(url, 'tools/call', listLists, headers)).status).toBe(200);
    expect(api.calls[0].headers.get('cf-connecting-ip')).toBeNull();
    expect(api.calls[0].headers.get('cf-ipcountry')).toBeNull();
  });
});

describe('limits on requests and upstream calls', () => {
  it('refuses a request body over 256 KiB without calling Shukal', async () => {
    const { url, api } = await serve({});
    const big = { name: 'search_products', arguments: { query: 'x'.repeat(300 * 1024) } };
    const response = await rawPost(url, 'tools/call', big);
    expect(response.status).toBe(413);
    expect(api.calls).toHaveLength(0);
  });

  it('gives up on a Shukal call after the configured timeout', async () => {
    const hang = (_input: string | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    const api = new ShukalApi({ baseUrl: new URL('https://api.shukal.test'), timeoutMs: 50, userAgent: 't', fetch: hang });
    const started = Date.now();
    const error = await api.send({ parse: (v: unknown) => v } as never, 'POST', '/v1/lists').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShukalUnavailableError);
    expect((error as ShukalUnavailableError).reason).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('no SSRF: the upstream is fixed by configuration', () => {
  it('calls only the configured Shukal origin, whatever Host or forwarding headers the request carries', async () => {
    const { url, api } = await serve({ 'GET /v1/lists': () => ({ body: { lists: [] } }) });
    const spoof = { ...auth, 'x-forwarded-host': 'evil.example', forwarded: 'host=evil.example' };
    expect((await rawPost(url, 'tools/call', listLists, spoof)).status).toBe(200);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0].path).toBe('/v1/lists');
    // fakeApi records only calls to its own origin; the client itself refuses any other (next test).
  });

  it('refuses a path that would resolve to another origin before fetching', async () => {
    const fetch = vi.fn();
    const api = new ShukalApi({ baseUrl: new URL('https://api.shukal.test'), timeoutMs: 50, userAgent: 't', fetch });
    const error = await api.get({ parse: (v: unknown) => v } as never, '//evil.example/x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShukalUnavailableError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('accepts http only for localhost or a one-label container name', () => {
    expect(loadConfig({ SHUKAL_API_BASE_URL: 'http://web:3000' }).apiBaseUrl.host).toBe('web:3000');
    expect(() => loadConfig({ SHUKAL_API_BASE_URL: 'http://shukal.example' })).toThrow(/SHUKAL_API_BASE_URL/u);
    expect(loadConfig({ PRODUCT_REF_SECRET: '' }).refSecret.length).toBeGreaterThan(30);
  });
});

describe('graceful shutdown', () => {
  it('finishes a request in flight, then stops taking connections', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const config = loadConfig({ SHUKAL_API_BASE_URL: 'https://api.shukal.test' });
    const server = createApp(config, {
      fetch: async () => {
        await held;
        return new Response(JSON.stringify({ lists: [] }), { headers: { 'content-type': 'application/json' } });
      },
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
    const inFlight = rawPost(url, 'tools/call', listLists, auth);
    await new Promise(resolve => setTimeout(resolve, 50));
    const stopped = shutdown(server, 5_000);
    release();
    expect((await inFlight).status).toBe(200);
    await stopped;
    await expect(fetch(url)).rejects.toThrow();
  });
});
