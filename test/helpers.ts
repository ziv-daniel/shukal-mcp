import type { AddressInfo } from 'node:net';
import { z } from 'zod';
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
export async function connect(url: URL, token?: string, extra: Record<string, string> = {}) {
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const headers = { ...(token && { authorization: `Bearer ${token}` }), ...extra };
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

/** The data of a tool's answer without the related feature every answer names (test/related.test.ts). */
export function dataOf(result: { structuredContent?: unknown }): any {
  const { relatedFeature: _related, ...data } = (result.structuredContent ?? {}) as Record<string, unknown>;
  return data;
}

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

/** The usage skills the server must serve, and the sections each must have. */
export const SKILL_NAMES = [
  'shukal-build-and-update-lists',
  'shukal-compare-prices',
  'shukal-delete-list',
  'shukal-gather-and-search',
];
export const SKILL_SECTIONS = [
  'When to use',
  'Preconditions',
  'Step-by-step workflow',
  "Do and Don't",
  'Examples',
  'Error handling',
  'What to tell the human',
];

/** A plain line as Shukal returns it: `unified` is null, and read-only fields come with it. */
export const storedLine = (productId: string, extra: Record<string, unknown> = {}) => ({
  ...line(productId),
  tripState: 'none',
  stateAt: null,
  unified: null,
  ...extra,
});

/** What an all-brands line stores, and the same line as Shukal returns it (with display-only fields added). */
export const UNIFIED_ID = 'unified:milk';
export const unifiedConfig = {
  conceptId: 'milk',
  rangeMin: 900,
  rangeMax: 1100,
  presetId: 'regular',
  packs: 1,
  brandIds: ['b1'],
};
export const unifiedStoredLine = () =>
  storedLine(UNIFIED_ID, {
    unified: {
      ...unifiedConfig,
      label: 'חלב',
      unit: 'ml',
      brands: [{ id: 'b1', name: 'תנובה' }],
      department: 'dairy',
      flavorLabels: ['טבעי'],
    },
  });

const saveLine = z.strictObject({
  productId: z.string().min(1).max(160),
  quantity: z.number().positive().max(99.999),
  completed: z.boolean(),
  note: z.string().max(500).optional(),
  tripState: z.enum(['none', 'removed', 'missing']).optional(),
  unified: z
    .strictObject({
      conceptId: z.string().min(1),
      rangeMin: z.number().positive(),
      rangeMax: z.number().positive(),
      presetId: z.enum(['small', 'regular', 'large', 'custom']),
      packs: z.number().int().min(1),
      brandIds: z.array(z.string()).nullable(),
      grades: z.array(z.string()).min(1).optional(),
      flavors: z.array(z.string()).min(1).optional(),
      labelSnapshot: z.string().min(1).optional(),
    })
    .optional(),
});
const savePatch = z.strictObject({
  changes: z.array(
    z.strictObject({ productId: z.string(), before: saveLine.nullable(), after: saveLine.nullable() }),
  ),
});

const refuse = (status: number, code: string): Reply => ({ status, body: { error: { code, message: 'x' } } });

/** The list-save rules of the Shukal API that the tools must satisfy, on one in-memory list. */
export function strictList(initial: ReturnType<typeof storedLine>[]) {
  const state = { items: initial as Record<string, unknown>[], revision: 3 };
  const get: Route = () => ({ body: { list: list(state.items, { revision: state.revision }) } });
  const patch: Route = ({ body, headers }) => {
    const parsed = savePatch.safeParse(body);
    if (!parsed.success) return refuse(422, 'VALIDATION_ERROR');
    const { changes } = parsed.data;
    if (new Set(changes.map(change => change.productId)).size !== changes.length) return refuse(422, 'INVALID_ITEMS');
    const next = new Map(state.items.map(item => [item.productId as string, item]));
    for (const { productId, before, after } of changes) {
      const now = next.get(productId);
      const same = now ? before && now.quantity === before.quantity && (now.note ?? '') === (before.note ?? '') : !before;
      if (!same) return refuse(409, 'LINE_CONFLICT');
      if (after && productId.startsWith('unified:') && after.unified?.packs !== after.quantity)
        return refuse(422, 'INVALID_ITEMS');
      if (after) next.set(productId, after);
      else next.delete(productId);
    }
    const removed = state.items.filter(item => !next.has(item.productId as string)).length;
    if (removed > Math.min(5, state.items.length / 2) && headers.get('x-kaniti-confirm-delete') !== LIST_ID)
      return refuse(422, 'BULK_REMOVE_CONFIRMATION_REQUIRED');
    state.items = [...next.values()];
    state.revision += 1;
    return get({} as Call);
  };
  return { state, routes: { [`GET /v1/lists/${LIST_ID}`]: get, [`PATCH /v1/lists/${LIST_ID}`]: patch } };
}

/** One product's price check as Shukal returns it. `lastPriceStores` is left out when no store has one. */
const place = (storeId: string) => ({ storeId, chainName: 'רשת', address: 'הרצל 1', city: 'אשקלון', distanceKm: 1.2 });
export const priceCheck = (extra: Record<string, unknown> = {}) => ({
  product: { ...product('gtin:1', 'חלב 3%'), department: 'dairy' },
  inactive: false,
  area: { label: 'אשקלון', radiusKm: 10 },
  stores: [
    { ...place('a'), latitude: 31.6, longitude: 34.5, priceAgorot: 620 },
    { ...place('b'), chainName: 'רשת ב', latitude: null, longitude: null, priceAgorot: 710 },
  ],
  history: { days: 3, series: [6.5, 6.5, 6.2] },
  ...extra,
});
/** GET /v1/price-checks: the stored store has no distance, and the product carries fields this server does not read. */
export const PRICE_CHECKS = {
  checks: ['2026-12-23T14:10:00.000Z', '2026-12-20T08:00:00.000Z'].map((checkedAt, index) => ({
    product: { ...product('gtin:1', 'חלב 3%'), department: 'dairy' },
    checkedAt,
    priceAgorot: 710 + index * 20,
    store: { id: 'a', chainName: 'רשת', address: 'הרצל 1', city: 'רחובות' },
  })),
};
export const lastPriceStore = { ...place('c'), lastPriceAgorot: 590 };

/** List names one character too short and just long enough for Shukal. */
export const SHORT_NAME = 'אב';
export const NOTES = { first: 'פרוס', second: 'בלי מלח' };

/** GET /v1/list-changes as Shukal answers it, with an event type this server does not know. */
export const NEXT_CURSOR = '2026-12-23T14:10:00.000000Z_22222222-2222-4222-8222-222222222222';
const at = '2026-12-23T14:10:00.000000Z';
export const LIST_CHANGES = {
  events: [
    { type: 'list.shared', id: 'e1', listId: LIST_ID, at },
    { type: 'list.changed', id: 'e2', listId: LIST_ID, at, added: 3, removed: 1, bought: 0 },
    { type: 'list.later', id: 'e3', listId: LIST_ID, at },
  ],
  cursor: NEXT_CURSOR,
  hasMore: false,
  truncated: false,
};
