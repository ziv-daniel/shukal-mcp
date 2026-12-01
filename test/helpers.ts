import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/http.js';

/** A syntactically valid, fake Shukal token (never a real one). */
export const TOKEN = `spat_${'T'.repeat(43)}`;
export const LIST_ID = '11111111-1111-4111-8111-111111111111';

export type Call = { method: string; path: string; query: URLSearchParams; headers: Headers; body: unknown };
export type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; raw?: string };
export type Route = (call: Call) => Reply | Promise<Reply>;

/** An in-memory Shukal API: routes keyed by "METHOD /path". No network is used. */
export function fakeApi(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const fetch = async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const call = { method: init.method ?? 'GET', path: url.pathname, query: url.searchParams, headers, body };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    if (!route) return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'x' } }), { status: 404 });
    const reply = await route(call);
    return new Response(reply.raw ?? JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json', ...reply.headers },
    });
  };
  return { fetch, calls };
}

/** Starts the real HTTP app on an ephemeral loopback port with the fake API behind it. */
export async function startServer(routes: Record<string, Route>, env: Record<string, string> = {}) {
  const api = fakeApi(routes);
  const config = loadConfig({ SHUKAL_API_BASE_URL: 'https://api.shukal.test', PORT: '0', ...env });
  const server = createApp(config, { fetch: api.fetch });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  const close = () => new Promise<void>(resolve => server.close(() => resolve()));
  return { url, api, close };
}

/** An official SDK client pinned to the 2026-07-28 revision (server/discover, no initialize). */
export async function connect(url: URL, token?: string) {
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const headers = token ? { authorization: `Bearer ${token}` } : undefined;
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  return client;
}

export const product = (id: string, name: string, active = true) => ({
  id,
  name,
  brand: 'תנובה',
  pack: '1 ליטר',
  category: 'dairy',
  active,
});

export const list = (items: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  id: LIST_ID,
  name: 'קניות לשבת',
  revision: 3,
  permission: 'owner',
  canCompare: true,
  shared: false,
  items,
  ...extra,
});

export const line = (productId: string, quantity = 1) => ({ productId, quantity, completed: false });

/** The text of a tool result. */
export const textOf = (result: unknown) =>
  ((result as { content: { text: string }[] }).content ?? []).map(part => part.text).join('\n');

/** One raw 2026-07-28 Streamable HTTP POST (no SDK client), for checks on the HTTP layer itself. */
export function rawPost(
  url: URL,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string> = {},
  capabilities: Record<string, unknown> = {},
) {
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': capabilities,
  };
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }),
  });
}
