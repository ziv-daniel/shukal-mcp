import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { ShukalApi } from '../src/shukal-api.js';
import { rawPost, startServer, TOKEN, type Route } from './helpers.js';

/** A syntactically valid, fake OAuth access token (never a real one). */
const OAUTH_TOKEN = `soat_${'O'.repeat(43)}`;
const AS = 'https://shukal.co.il';
const SCOPES = 'shukal:read shukal:write';
const listLists = { name: 'list_lists', arguments: {} };
const lists: Route = () => ({ body: { lists: [] } });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function serve(routes: Record<string, Route>, env: Record<string, string> = {}) {
  const server = await startServer(routes, env);
  close = server.close;
  return server;
}
const withAs = { AUTHORIZATION_SERVER_URL: AS };
const metadataOf = async (url: URL) =>
  (await fetch(new URL('/.well-known/oauth-protected-resource/mcp', url))).json();

describe('AUTHORIZATION_SERVER_URL configuration', () => {
  it('is off by default', () => expect(loadConfig({}).authorizationServer).toBeUndefined());

  it('keeps the origin of an https address', () =>
    expect(loadConfig(withAs).authorizationServer).toBe('https://shukal.co.il'));

  it('accepts http only for localhost', () => {
    expect(loadConfig({ AUTHORIZATION_SERVER_URL: 'http://localhost:8080' }).authorizationServer).toBe(
      'http://localhost:8080',
    );
    expect(() => loadConfig({ AUTHORIZATION_SERVER_URL: 'http://shukal.co.il' })).toThrow(
      /^Invalid configuration: AUTHORIZATION_SERVER_URL$/u,
    );
  });

  it.each(['https://shukal.co.il/oauth', 'https://shukal.co.il/?a=1', 'https://u:p@shukal.co.il', 'not a url'])(
    'refuses %s (an origin only)',
    value => expect(() => loadConfig({ AUTHORIZATION_SERVER_URL: value })).toThrow(/AUTHORIZATION_SERVER_URL/u),
  );
});

describe('protected resource metadata', () => {
  it('names no authorization server when unset', async () => {
    const { url } = await serve({});
    const metadata = await metadataOf(url);
    expect(metadata).not.toHaveProperty('authorization_servers');
    expect(metadata).not.toHaveProperty('scopes_supported');
  });

  it('names the authorization server and the scopes when set', async () => {
    const { url } = await serve({}, withAs);
    expect(await metadataOf(url)).toMatchObject({
      authorization_servers: [AS],
      scopes_supported: ['shukal:read', 'shukal:write'],
    });
  });
});

describe('401 challenge for a request without a token', () => {
  it('when unset, a tokenless tools/list is served and the challenge carries no scope', async () => {
    const { url } = await serve({});
    expect((await rawPost(url, 'tools/list', {})).status).toBe(200);
    const refused = await rawPost(url, 'tools/call', listLists);
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).not.toContain('scope=');
  });

  it('when set, every tokenless request gets the challenge with the scopes, and calls no Shukal API', async () => {
    const { url, api } = await serve({}, withAs);
    for (const method of ['tools/list', 'server/discover']) {
      const response = await rawPost(url, method, {});
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toMatch(
        new RegExp(`^Bearer resource_metadata="[^"]+", scope="${SCOPES}"$`, 'u'),
      );
    }
    expect(api.calls).toHaveLength(0);
  });

  it('counts a tokenless request against the address limit first', async () => {
    const { url } = await serve({}, { ...withAs, RATE_LIMIT_PER_ADDRESS: '1' });
    expect((await rawPost(url, 'tools/list', {})).status).toBe(401);
    expect((await rawPost(url, 'tools/list', {})).status).toBe(429);
  });
});

describe('OAuth access tokens (soat_)', () => {
  const entitlements = (status: number): Route => () =>
    status === 200 ? { body: { plan: 'free' } } : { status, body: { error: { code: 'X', message: 'x' } } };

  it('are accepted by shape and passed through when unset, without a pre-check', async () => {
    const { url, api } = await serve({ 'GET /v1/lists': lists });
    expect((await rawPost(url, 'tools/call', listLists, bearer(OAUTH_TOKEN))).status).toBe(200);
    expect(api.calls.map(c => c.path)).toEqual(['/v1/lists']);
    expect(api.calls[0].headers.get('authorization')).toBe(`Bearer ${OAUTH_TOKEN}`);
  });

  it('when set, a token Shukal refuses (401) gets the invalid_token challenge, and nothing else is called', async () => {
    const { url, api } = await serve({ 'GET /v1/entitlements': entitlements(401), 'GET /v1/lists': lists }, withAs);
    const response = await rawPost(url, 'tools/call', listLists, bearer(OAUTH_TOKEN));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toMatch(
      new RegExp(`^Bearer error="invalid_token", resource_metadata="[^"]+", scope="${SCOPES}"$`, 'u'),
    );
    expect(await response.text()).not.toContain(OAUTH_TOKEN);
    expect(api.calls.map(c => c.path)).toEqual(['/v1/entitlements']);
  });

  it.each([200, 403, 500])('when set, a pre-check answering %i serves the request', async status => {
    const { url, api } = await serve({ 'GET /v1/entitlements': entitlements(status), 'GET /v1/lists': lists }, withAs);
    expect((await rawPost(url, 'tools/call', listLists, bearer(OAUTH_TOKEN))).status).toBe(200);
    expect(api.calls.map(c => c.path)).toEqual(['/v1/entitlements', '/v1/lists']);
    const check = api.calls[0];
    expect(check.method).toBe('GET');
    expect(check.headers.get('authorization')).toBe(`Bearer ${OAUTH_TOKEN}`);
    expect(check.headers.get('user-agent')).toMatch(/^shukal-mcp\//u);
  });

  it('when set, the pre-check carries the forwarding headers like any token call', async () => {
    const SECRET = 'f'.repeat(40);
    const { url, api } = await serve(
      { 'GET /v1/entitlements': entitlements(200), 'GET /v1/lists': lists },
      { ...withAs, SHUKAL_FORWARD_SECRET: SECRET },
    );
    const headers = { ...bearer(OAUTH_TOKEN), 'x-shukal-forward-secret': SECRET, 'x-shukal-client-ip': '192.0.2.7' };
    expect((await rawPost(url, 'tools/call', listLists, headers)).status).toBe(200);
    expect(api.calls[0].headers.get('x-shukal-client-ip')).toBe('192.0.2.7');
  });

  it('when set, a personal access token (spat_) is never pre-checked', async () => {
    const { url, api } = await serve({ 'GET /v1/entitlements': entitlements(401), 'GET /v1/lists': lists }, withAs);
    expect((await rawPost(url, 'tools/call', listLists, bearer(TOKEN))).status).toBe(200);
    expect(api.calls.map(c => c.path)).toEqual(['/v1/lists']);
  });

  it('refuses a malformed soat_ token by shape', async () => {
    const { url } = await serve({});
    expect((await rawPost(url, 'tools/list', {}, bearer('soat_short'))).status).toBe(401);
  });
});

it('the pre-check gives up after its own timeout and reports no status', async () => {
  const hang = (_input: string | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
  const api = new ShukalApi({ baseUrl: new URL('https://api.shukal.test'), timeoutMs: 60_000, userAgent: 't', fetch: hang });
  const started = Date.now();
  expect(await api.probe('/v1/entitlements', 50)).toEqual({ status: null });
  expect(Date.now() - started).toBeLessThan(2_000);
});
