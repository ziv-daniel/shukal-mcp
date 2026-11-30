import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, product, startServer, TOKEN } from './helpers.js';

const VERSION = '2026-07-28';
let server: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
  server = await startServer(
    {
      'GET /v1/public/catalogue': () => ({ body: { products: [product('gtin:1', 'חלב')] } }),
      'GET /v1/lists': () => ({ body: { lists: [] } }),
    },
    { ALLOWED_ORIGINS: 'https://allowed.example' },
  );
});
afterAll(() => server.close());

const meta = (version = VERSION) => ({
  'io.modelcontextprotocol/protocolVersion': version,
  'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
});

/** One raw Streamable HTTP POST, as the 2026-07-28 transport defines it. */
function post(method: string, params: Record<string, unknown>, headers: Record<string, string> = {}) {
  const name: Record<string, string> = typeof params.name === 'string' ? { 'mcp-name': params.name } : {};
  return fetch(server.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': VERSION,
      'mcp-method': method,
      ...name,
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

describe('stateless core (2026-07-28)', () => {
  it('answers server/discover through the official client with versions, capabilities and serverInfo', async () => {
    const client = await connect(server.url);
    const discovered = client.getDiscoverResult();
    expect(discovered?.supportedVersions).toContain(VERSION);
    expect(discovered?.capabilities.tools).toBeDefined();
    expect(discovered?._meta?.['io.modelcontextprotocol/serverInfo']).toMatchObject({ name: 'shukal-mcp' });
    expect(discovered?.instructions).toContain('confirmQuotaUse');
  });

  it('serves any request on its own: no initialize, no session id, resultType complete', async () => {
    const response = await post('tools/list', { _meta: meta() });
    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeNull();
    const body = await response.json();
    expect(body.result.resultType).toBe('complete');
    expect(body.result.tools.map((tool: { name: string }) => tool.name)).toContain('compare_prices');
  });

  it('ignores a session id sent by an old client and mints none', async () => {
    const response = await post('tools/list', { _meta: meta() }, { 'mcp-session-id': 'abc' });
    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeNull();
  });

  it('rejects a request without the required _meta fields (-32602, 400)', async () => {
    const response = await post('tools/list', {});
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(-32602);
  });

  it('rejects an unsupported protocol version and lists the supported ones (-32022, 400)', async () => {
    const response = await post('tools/list', { _meta: meta('1900-01-01') }, { 'mcp-protocol-version': '1900-01-01' });
    expect(response.status).toBe(400);
    const { error } = await response.json();
    expect(error.code).toBe(-32022);
    expect(error.data.supported).toContain(VERSION);
  });

  it('rejects a routing header that does not match the body (HeaderMismatch -32020, 400)', async () => {
    // A public tool named in the header cannot smuggle a token tool past the 401 gate.
    const params = { name: 'list_lists', arguments: {}, _meta: meta() };
    const response = await post('tools/call', params, { 'mcp-name': 'search_products' });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(-32020);
  });

  it('answers 405 to GET on the MCP endpoint (no standalone stream in this revision)', async () => {
    expect((await fetch(server.url)).status).toBe(405);
  });
});

describe('authorization', () => {
  it('serves the protected resource metadata (RFC 9728)', async () => {
    const response = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', server.url));
    const metadata = await response.json();
    expect(metadata.resource).toBe(server.url.href);
    expect(metadata.bearer_methods_supported).toEqual(['header']);
  });

  it('answers 401 with a resource_metadata challenge to a token tool called without a token', async () => {
    const response = await post('tools/call', { name: 'list_lists', arguments: {}, _meta: meta() });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toMatch(
      /^Bearer resource_metadata=".*\/\.well-known\/oauth-protected-resource\/mcp"$/,
    );
  });

  it('lets the public search through without a token', async () => {
    const params = { name: 'search_products', arguments: { query: 'חלב' }, _meta: meta() };
    const response = await post('tools/call', params);
    expect(response.status).toBe(200);
    expect((await response.json()).result.isError).toBeFalsy();
  });

  it('answers 401 invalid_token to a malformed Authorization header', async () => {
    const response = await post('tools/list', { _meta: meta() }, { authorization: 'Basic abc' });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('passes a well-formed token through to the Shukal API', async () => {
    const params = { name: 'list_lists', arguments: {}, _meta: meta() };
    const response = await post('tools/call', params, { authorization: `Bearer ${TOKEN}` });
    expect(response.status).toBe(200);
    expect(server.api.calls.at(-1)?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  });
});

describe('http surface', () => {
  it('refuses a foreign Origin with 403 and accepts an allowed one', async () => {
    expect((await post('tools/list', { _meta: meta() }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await post('tools/list', { _meta: meta() }, { origin: 'https://allowed.example' })).status).toBe(200);
  });

  it('has a health endpoint', async () => {
    const response = await fetch(new URL('/health', server.url));
    expect(await response.json()).toEqual({ status: 'ok' });
  });
});
