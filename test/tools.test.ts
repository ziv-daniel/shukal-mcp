import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIRMATION_TTL_MS } from '../src/confirm.js';
import { RefSigner } from '../src/refs.js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  connect,
  line,
  list,
  LIST_ID,
  lastPriceStore,
  priceCheck,
  product,
  rawPost,
  startServer,
  textOf,
  TOKEN,
  type Call,
  type Route,
} from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function setup(routes: Record<string, Route>, token: string | null = TOKEN) {
  const server = await startServer(routes);
  close = server.close;
  return { client: await connect(server.url, token ?? undefined), calls: server.api.calls, url: server.url };
}

/** A client that declares elicitation and drives the multi-round-trip flow by hand (raw 2026-07-28 requests). */
async function raw(routes: Record<string, Route>) {
  const server = await startServer(routes);
  close = server.close;
  const send = async (params: Record<string, unknown>) => {
    const response = await rawPost(server.url, 'tools/call', params, { authorization: `Bearer ${TOKEN}` }, ELICITATION);
    return (await response.json()).result;
  };
  return {
    calls: server.api.calls,
    ask: send,
    answer: (params: Record<string, unknown>, requestState: string, action: 'accept' | 'decline' | 'cancel') =>
      send({
        ...params,
        requestState,
        inputResponses: { confirm: action === 'accept' ? { action, content: { confirm: true } } : { action } },
      }),
  };
}
const ELICITATION = { elicitation: { form: {} } };

const listPath = `/v1/lists/${LIST_ID}`;
const call = (client: Client, name: string, args: Record<string, unknown> = {}) =>
  client.callTool({ name, arguments: args });

/** Search once and return the productRef of the first product (the only way to add one). */
async function refFor(client: Client) {
  const result = await call(client, 'search_products', { query: 'חלב' });
  return (result.structuredContent as { products: { productRef: string }[] }).products[0].productRef;
}

const catalogue: Route = () => ({ body: { products: [product('gtin:1', 'חלב 3%'), product('gtin:9', 'ישן', false)] } });

describe('search_products', () => {
  it('uses the token search with the bearer header and returns refs for active products only', async () => {
    const { client, calls } = await setup({ 'GET /v1/catalogue': catalogue });
    const result = await call(client, 'search_products', { query: 'חלב' });
    const { products } = result.structuredContent as { products: { productRef?: string; active: boolean }[] };
    expect(products[0].productRef).toBeTruthy();
    expect(products[1].productRef).toBeUndefined();
    expect(calls[0].headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(calls[0].query.get('q')).toBe('חלב');
  });

  it('works without a token through the public guest search, sending no Authorization header', async () => {
    const { client, calls } = await setup({ 'GET /v1/public/catalogue': catalogue }, null);
    const result = await call(client, 'search_products', { query: 'חלב' });
    expect(result.isError).toBeFalsy();
    expect(calls[0].path).toBe('/v1/public/catalogue');
    expect(calls[0].headers.get('authorization')).toBeNull();
  });
});

describe('lists', () => {
  it('list_lists, get_list, create_list and rename_list', async () => {
    const { client, calls } = await setup({
      'GET /v1/lists': () => ({ body: { lists: [list([line('gtin:1')])] } }),
      [`GET ${listPath}`]: () => ({ body: { list: list([line('gtin:1')]) } }),
      'POST /v1/lists': ({ body }) => ({ status: 201, body: { list: list([], body as Record<string, unknown>) } }),
      [`PATCH ${listPath}`]: ({ body }) => ({ body: { list: list([], { name: (body as any).name.after }) } }),
    });
    const lists = await call(client, 'list_lists');
    expect((lists.structuredContent as any).lists[0]).toMatchObject({ listId: LIST_ID, itemCount: 1 });
    const one = await call(client, 'get_list', { listId: LIST_ID });
    expect((one.structuredContent as any).items[0].productId).toBe('gtin:1');
    const created = await call(client, 'create_list', { name: 'חדשה' });
    expect((created.structuredContent as any).name).toBe('חדשה');
    const renamed = await call(client, 'rename_list', { listId: LIST_ID, name: 'שבת' });
    expect((renamed.structuredContent as any).name).toBe('שבת');
    expect(calls.at(-1)?.body).toEqual({ name: { before: 'קניות לשבת', after: 'שבת' } });
  });
});

describe('items', () => {
  const routes = (patch: Route): Record<string, Route> => ({
    'GET /v1/catalogue': catalogue,
    [`GET ${listPath}`]: () => ({ body: { list: list([line('gtin:2', 2)]) } }),
    [`PATCH ${listPath}`]: patch,
  });
  const saved: Route = () => ({ body: { list: list([line('gtin:2', 2)]) } });

  it('add_items accepts a productRef from search and sends a line change', async () => {
    const { client, calls } = await setup(routes(saved));
    const result = await call(client, 'add_items', { listId: LIST_ID, items: [{ productRef: await refFor(client) }] });
    expect(result.isError).toBeFalsy();
    const patch = calls.find(c => c.method === 'PATCH');
    expect(patch?.body).toEqual({
      changes: [{ productId: 'gtin:1', before: null, after: { productId: 'gtin:1', quantity: 1, completed: false } }],
    });
  });

  it('add_items refuses an invented product id without calling the API', async () => {
    const { client, calls } = await setup(routes(saved));
    const result = await call(client, 'add_items', { listId: LIST_ID, items: [{ productRef: 'gtin:123' }] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('UNKNOWN_PRODUCT_REF');
    expect(calls.some(c => c.method === 'PATCH')).toBe(false);
  });

  it('set_item_quantity sends before and after of the line', async () => {
    const { client, calls } = await setup(routes(saved));
    await call(client, 'set_item_quantity', { listId: LIST_ID, productId: 'gtin:2', quantity: 5 });
    expect(calls.find(c => c.method === 'PATCH')?.body).toEqual({
      changes: [
        {
          productId: 'gtin:2',
          before: { productId: 'gtin:2', quantity: 2, completed: false },
          after: { productId: 'gtin:2', quantity: 5, completed: false },
        },
      ],
    });
  });

  it('retries a line conflict once with a fresh read', async () => {
    let patches = 0;
    const conflictOnce: Route = () =>
      ++patches === 1
        ? { status: 409, body: { error: { code: 'LINE_CONFLICT', message: 'שונה' } } }
        : { body: { list: list([line('gtin:2', 5)]) } };
    const { client, calls } = await setup(routes(conflictOnce));
    const result = await call(client, 'set_item_quantity', { listId: LIST_ID, productId: 'gtin:2', quantity: 5 });
    expect(result.isError).toBeFalsy();
    expect(calls.filter(c => c.method === 'PATCH')).toHaveLength(2);
  });

  it('remove_items of one line out of three needs no confirmation and sends no confirmation header', async () => {
    const three = [line('gtin:2'), line('gtin:3'), line('gtin:4')];
    const { client, calls } = await setup({
      [`GET ${listPath}`]: () => ({ body: { list: list(three) } }),
      [`PATCH ${listPath}`]: saved,
    });
    const result = await call(client, 'remove_items', { listId: LIST_ID, productIds: ['gtin:2'] });
    expect(result.isError).toBeFalsy();
    const patch = calls.find(c => c.method === 'PATCH');
    expect(patch?.headers.get('x-kaniti-confirm-delete')).toBeNull();
    expect((patch?.body as any)?.changes[0].after).toBeNull();
  });
});

describe('bulk removal', () => {
  const many = Array.from({ length: 8 }, (_, i) => line(`gtin:${i}`));
  const routes: Record<string, Route> = {
    [`GET ${listPath}`]: () => ({ body: { list: list(many) } }),
    [`PATCH ${listPath}`]: () => ({ body: { list: list([]) } }),
  };
  const params = { name: 'remove_items', arguments: { listId: LIST_ID, productIds: many.map(item => item.productId) } };

  it('asks the person through an elicitation and changes nothing until they accept', async () => {
    const server = await raw(routes);
    const first = await server.ask(params);
    expect(first.resultType).toBe('input_required');
    expect(first.inputRequests.confirm.params.message).toContain('להסיר 8 פריטים');
    expect(server.calls.some(c => c.method === 'PATCH')).toBe(false);
    const done = await server.answer(params, first.requestState, 'accept');
    expect(done.isError).toBeFalsy();
    expect(server.calls.find(c => c.method === 'PATCH')?.headers.get('x-kaniti-confirm-delete')).toBe(LIST_ID);
  });

  it('asks for two lines too: only a single-line removal goes without confirmation', async () => {
    const server = await raw(routes);
    const two = { name: 'remove_items', arguments: { listId: LIST_ID, productIds: ['gtin:0', 'gtin:1'] } };
    expect((await server.ask(two)).resultType).toBe('input_required');
    expect(server.calls.some(c => c.method === 'PATCH')).toBe(false);
  });

  it('re-asks a replayed "yes": the list revision moved when the first one was acted on, nothing repeats', async () => {
    let revision = 3;
    const server = await raw({
      [`GET ${listPath}`]: () => ({ body: { list: list(many, { revision }) } }),
      [`PATCH ${listPath}`]: () => {
        revision += 1;
        return { body: { list: list([], { revision }) } };
      },
    });
    const first = await server.ask(params);
    expect((await server.answer(params, first.requestState, 'accept')).isError).toBeFalsy();
    const replay = await server.answer(params, first.requestState, 'accept');
    expect(replay.resultType).toBe('input_required');
    expect(replay.requestState).not.toBe(first.requestState);
    expect(server.calls.filter(c => c.method === 'PATCH')).toHaveLength(1);
  });

  it('re-asks (does not delete) when an accept arrives with an expired state, then the fresh retry deletes', async () => {
    const server = await raw(routes);
    const first = await server.ask(params);
    const later = Date.now() + CONFIRMATION_TTL_MS + 1_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    const expired = await server.answer(params, first.requestState, 'accept');
    vi.restoreAllMocks();
    expect(expired.resultType).toBe('input_required');
    expect(JSON.stringify(expired)).not.toContain('CONFIRMATION_STALE');
    expect(server.calls.some(c => c.method === 'PATCH')).toBe(false);
    const done = await server.answer(params, expired.requestState, 'accept');
    expect(done.isError).toBeFalsy();
    expect(server.calls.some(c => c.method === 'PATCH')).toBe(true);
  });

  it('removes nothing when the person declines', async () => {
    const server = await raw(routes);
    const first = await server.ask(params);
    const declined = await server.answer(params, first.requestState, 'decline');
    expect(JSON.stringify(declined)).toContain('DECLINED');
    const closed = await server.answer(params, first.requestState, 'cancel');
    expect(JSON.stringify(closed)).toContain('NOT_ANSWERED');
    expect(server.calls.some(c => c.method === 'PATCH')).toBe(false);
  });

  it('refuses a client without elicitation and points to the app', async () => {
    const { client, calls } = await setup(routes);
    const result = await call(client, 'remove_items', params.arguments);
    expect(textOf(result)).toContain('CONFIRMATION_UNAVAILABLE');
    expect(calls.some(c => c.method === 'PATCH')).toBe(false);
  });
});

describe('substitution', () => {
  const routes: Record<string, Route> = {
    'POST /v1/store-alternatives': () => ({
      body: {
        alternatives: [
          { productId: 'gtin:7', name: 'חלב טרה', brand: 'טרה', size: '1 ליטר', packPrice: '6.90', verifiedAt: null },
        ],
      },
    }),
    'POST /v1/substitutes': () => ({ body: { saved: true, reason: null, substituteKey: 'k:7', fills: [] } }),
    'POST /v1/substitutes/cancel': () => ({ body: { cancelled: true } }),
  };

  it('offers options, saves only the chosen one, and cancels it', async () => {
    const { client, calls } = await setup(routes);
    const found = await call(client, 'find_substitutes', { storeId: 's1', productId: 'gtin:1' });
    const [option] = (found.structuredContent as any).substitutes;
    expect(option.priceAtStore).toBe('₪6.90');
    expect(calls.some(c => c.path === '/v1/substitutes')).toBe(false);
    const chosen = await call(client, 'choose_substitute', { listId: LIST_ID, substituteRef: option.substituteRef });
    expect((chosen.structuredContent as any).saved).toBe(true);
    expect(calls.at(-1)?.body).toEqual({
      originalProductId: 'gtin:1',
      substituteProductId: 'gtin:7',
      storeIds: [],
      listId: LIST_ID,
    });
    const cancelled = await call(client, 'cancel_substitute', { listId: LIST_ID, productId: 'gtin:1', substituteKey: 'k:7' });
    expect((cancelled.structuredContent as any).cancelled).toBe(true);
  });

  it('refuses a forged substitute reference', async () => {
    const { client, calls } = await setup(routes);
    const result = await call(client, 'choose_substitute', { listId: LIST_ID, substituteRef: 'abc.def' });
    expect(textOf(result)).toContain('UNKNOWN_SUBSTITUTE_REF');
    expect(calls).toHaveLength(0);
  });
});

describe('comparison', () => {
  const store = (id: string, total: number) => ({
    storeId: id,
    chainName: 'רמי לוי',
    storeName: 'סניף',
    address: 'הרצל 1',
    city: 'ירושלים',
    distanceKm: 2.5,
    totalAgorot: total,
    subtotalAgorot: total,
    missingProductIds: [],
    lines: [{ productId: 'gtin:2', name: 'חלב', quantity: 2, lineTotalAgorot: total, stale: true, missingReason: null }],
  });
  const routes: Record<string, Route> = {
    [`GET ${listPath}`]: () => ({ body: { list: list([line('gtin:2', 2)]) } }),
    'POST /v1/comparisons': () => ({
      body: { complete: [store('a', 1234), store('b', 1500)], partial: [], eligibleStoreCount: 2, warnings: ['PRICE_OVER_24_HOURS'] },
    }),
    'GET /v1/entitlements': () => ({ body: { enabled: false, comparisons: { hourRemaining: 9, dayRemaining: 49, retryAt: null } } }),
  };

  it('get_quota reports the remaining comparisons', async () => {
    const { client } = await setup(routes);
    const result = await call(client, 'get_quota');
    expect((result.structuredContent as any).quota).toEqual({ hourRemaining: 9, dayRemaining: 49, retryAt: null });
  });

  it('refuses to compare without confirmQuotaUse and spends no quota', async () => {
    const { client, calls } = await setup(routes);
    const result = await call(client, 'compare_prices', { listId: LIST_ID });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('confirmQuotaUse');
    const forced = await call(client, 'compare_prices', { listId: LIST_ID, confirmQuotaUse: 'yes' });
    expect(forced.isError).toBe(true);
    expect(calls.some(c => c.path === '/v1/comparisons')).toBe(false);
  });

  it('compares once with the current revision and reports prices in shekels and the quota left', async () => {
    const { client, calls } = await setup(routes);
    const result = await call(client, 'compare_prices', { listId: LIST_ID, confirmQuotaUse: true });
    const data = result.structuredContent as any;
    expect(data.complete[0]).toMatchObject({ storeId: 'a', total: '₪12.34', stalePriceLines: 1 });
    expect(data.warnings).toEqual(['PRICE_OVER_24_HOURS']);
    expect(data.quotaLeft.hourRemaining).toBe(9);
    const post = calls.filter(c => c.path === '/v1/comparisons');
    expect(post).toHaveLength(1);
    expect(post[0].body).toMatchObject({ listId: LIST_ID, revision: 3 });
    expect((post[0].body as any).requestKey).toMatch(/^[A-Za-z0-9_-]{16,100}$/);
  });

  it('gives the date of a store whose price file is old, and no date for the others', async () => {
    const oldPricesAt = '2026-12-19T06:00:00.000Z';
    const { client } = await setup({
      ...routes,
      'POST /v1/comparisons': () => ({
        body: { complete: [store('a', 1234), { ...store('b', 900), chainName: 'שופרסל', oldPricesAt }], partial: [], eligibleStoreCount: 2 },
      }),
    });
    const result = await call(client, 'compare_prices', { listId: LIST_ID, confirmQuotaUse: true });
    const { complete } = result.structuredContent as any;
    expect(complete.map((s: any) => s.oldPricesAt)).toEqual([undefined, oldPricesAt]);
  });

  it('never retries a failed comparison', async () => {
    const { client, calls } = await setup({
      ...routes,
      'POST /v1/comparisons': () => ({ status: 502, raw: 'bad gateway' }),
    });
    const result = await call(client, 'compare_prices', { listId: LIST_ID, confirmQuotaUse: true });
    expect(result.isError).toBe(true);
    expect(calls.filter(c => c.path === '/v1/comparisons')).toHaveLength(1);
  });
});

describe('check_product_price', () => {
  // The id travels as one encoded path part.
  const path = 'GET /v1/products/gtin%3A1/prices';

  it('prices one product without a list or a comparison, cheapest first, in shekels', async () => {
    const { client, calls } = await setup({ [path]: () => ({ body: priceCheck({ lastPriceStores: [lastPriceStore] }) }) });
    const result = await call(client, 'check_product_price', { productId: 'gtin:1', maxStores: 1 });
    const data = result.structuredContent as any;
    expect(data).toMatchObject({ productId: 'gtin:1', inactive: false, storeCount: 2 });
    expect(data.stores).toEqual([expect.objectContaining({ storeId: 'a', price: '₪6.20' })]);
    expect(data.cheapestPerDay).toEqual(['₪6.50', '₪6.50', '₪6.20']);
    // A last price is never among the stores that price the product now.
    expect(data.notInCurrentPriceList).toEqual([expect.objectContaining({ storeId: 'c', lastPrice: '₪5.90' })]);
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual([path]);
  });

  it('gives the date of a store whose price file is old', async () => {
    const oldPricesAt = '2026-12-19T06:00:00.000Z';
    const [first, second] = priceCheck().stores;
    const { client } = await setup({ [path]: () => ({ body: priceCheck({ stores: [first, { ...second, oldPricesAt }] }) }) });
    const result = await call(client, 'check_product_price', { productId: 'gtin:1' });
    expect((result.structuredContent as any).stores.map((s: any) => s.oldPricesAt)).toEqual([undefined, oldPricesAt]);
  });

  it('answers when no store prices the product', async () => {
    const empty = priceCheck({ inactive: true, stores: [], history: { days: 0, series: [] } });
    const { client } = await setup({ [path]: () => ({ body: empty }) });
    const result = await call(client, 'check_product_price', { productId: 'gtin:1' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ inactive: true, stores: [], notInCurrentPriceList: [] });
  });

  it('keeps an id inside its own path part', async () => {
    const { client, calls } = await setup({});
    await call(client, 'check_product_price', { productId: '../lists?x=1#' });
    expect(calls[0].path).toBe('/v1/products/..%2Flists%3Fx%3D1%23/prices');
  });

  it('says when the next check is possible at the hourly limit, and does not retry', async () => {
    const retryAt = '2026-12-13T18:00:00.000Z';
    const limited = { error: { code: 'PRICE_CHECK_LIMIT', message: 'x', details: { retryAt } } };
    const { client, calls } = await setup({ [path]: () => ({ status: 429, body: limited }) });
    const result = await call(client, 'check_product_price', { productId: 'gtin:1' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(retryAt);
    expect(calls).toHaveLength(1);
  });
});

describe('delete_list', () => {
  const routes = (permission = 'owner'): Record<string, Route> => ({
    [`GET ${listPath}`]: () => ({ body: { list: list([], { permission }) } }),
    [`DELETE ${listPath}`]: () => ({ body: { ok: true } }),
  });
  const deletes = (calls: Call[]) => calls.filter(c => c.method === 'DELETE');
  const params = { name: 'delete_list', arguments: { listId: LIST_ID } };

  it('refuses a client without elicitation: the person deletes in the app', async () => {
    const { client, calls } = await setup(routes());
    const result = await call(client, 'delete_list', { listId: LIST_ID });
    expect(textOf(result)).toContain('CONFIRMATION_UNAVAILABLE');
    expect(deletes(calls)).toHaveLength(0);
  });

  it('refuses a list the user does not own, before asking', async () => {
    const server = await raw(routes('external_editor'));
    expect(JSON.stringify(await server.ask(params))).toContain('NOT_OWNER');
    expect(deletes(server.calls)).toHaveLength(0);
  });

  it('a model-supplied "yes" is no confirmation: only an accepted elicitation with the signed state deletes', async () => {
    const server = await raw(routes());
    const first = await server.ask(params);
    expect(first.resultType).toBe('input_required');
    expect(first.inputRequests.confirm.params.message).toContain('קניות לשבת');
    // An answer with a state the server did not mint is never acted on: the person is asked again, with a fresh state.
    const forged = await server.answer(params, 'forged.state', 'accept');
    expect(forged.resultType).toBe('input_required');
    expect(forged.requestState).not.toBe('forged.state');
    expect(deletes(server.calls)).toHaveLength(0);
    const done = await server.answer(params, first.requestState, 'accept');
    expect(done.isError).toBeFalsy();
    const [del] = deletes(server.calls);
    expect(del.headers.get('x-kaniti-confirm-delete')).toBe(LIST_ID);
    expect(del.body).toEqual({ revision: 3 });
  });
});

describe('delete_list replayed states', () => {
  const routes = (): Record<string, Route> => ({
    [`GET ${listPath}`]: () => ({ body: { list: list([]) } }),
    [`DELETE ${listPath}`]: () => ({ body: { ok: true } }),
  });
  const deletes = (calls: Call[]) => calls.filter(c => c.method === 'DELETE');
  const params = { name: 'delete_list', arguments: { listId: LIST_ID } };
  const future = () => Date.now() + CONFIRMATION_TTL_MS;

  it.each([
    ['another action', () => RefSigner.forToken(TOKEN).confirmation('remove|x|1|a', future())],
    ['another key', () => new RefSigner('some-other-key').confirmation('delete|x', future())],
  ])('a state for %s is re-asked with a fresh state, and its accept deletes nothing', async (_name, mint) => {
    const server = await raw(routes());
    const replay = await server.answer(params, mint(), 'accept');
    expect(replay.resultType).toBe('input_required');
    expect(JSON.stringify(replay)).not.toContain('CONFIRMATION_STALE');
    expect(deletes(server.calls)).toHaveLength(0);
    const done = await server.answer(params, replay.requestState, 'accept');
    expect(done.isError).toBeFalsy();
    expect(deletes(server.calls)).toHaveLength(1);
  });

  it('a decline with a valid state still refuses', async () => {
    const server = await raw(routes());
    const first = await server.ask(params);
    expect(JSON.stringify(await server.answer(params, first.requestState, 'decline'))).toContain('DECLINED');
    expect(deletes(server.calls)).toHaveLength(0);
  });
});

describe('errors', () => {
  it('maps INVALID_TOKEN to guidance and never echoes the token', async () => {
    const { client } = await setup({
      'GET /v1/lists': () => ({
        status: 401,
        headers: { 'www-authenticate': 'Bearer' },
        body: { error: { code: 'INVALID_TOKEN', message: 'מפתח הגישה אינו תקף' } },
      }),
    });
    const result = await call(client, 'list_lists');
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('INVALID_TOKEN');
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('maps INSUFFICIENT_SCOPE to guidance about the permission the user did not grant', async () => {
    const { client } = await setup({
      'POST /v1/lists': () => ({ status: 403, body: { error: { code: 'INSUFFICIENT_SCOPE', message: 'x' } } }),
    });
    const result = await call(client, 'create_list', { name: 'קניות לשבת' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('INSUFFICIENT_SCOPE');
    expect(textOf(result)).toMatch(/did not allow this assistant for this action/u);
  });

  it('names every missing permission, and forbids guessing prices without the area', async () => {
    const { client } = await setup({
      [`GET /v1/lists/${LIST_ID}`]: () => ({ body: { list: list([line('p1')]) } }),
      'POST /v1/comparisons': () => ({
        status: 403,
        body: { error: { code: 'INSUFFICIENT_SCOPE', message: 'x', details: { missing: ['area', 'later-one'] } } },
      }),
      'GET /v1/recent': () => ({
        status: 403,
        body: { error: { code: 'INSUFFICIENT_SCOPE', message: 'x', details: { missing: ['history'] } } },
      }),
    });
    const compared = textOf(await call(client, 'compare_prices', { listId: LIST_ID, confirmQuotaUse: true }));
    expect(compared).toContain('did not allow this assistant to use prices in their area');
    expect(compared).toContain('Never guess prices');
    expect(compared).toContain('חיבור עוזר AI');
    const recent = textOf(await call(client, 'list_recent_items'));
    expect(recent).toContain('to see their recent products and earlier price checks');
    expect(recent).not.toContain('guess');
  });

  it('never echoes an OAuth access token from an error', async () => {
    const oauth = `soat_${'O'.repeat(43)}`;
    const { client } = await setup({
      'GET /v1/lists': () => ({ status: 401, body: { error: { code: 'INVALID_TOKEN', message: `bad ${oauth}` } } }),
    });
    expect(JSON.stringify(await call(client, 'list_lists'))).not.toContain(oauth);
  });

  it('reports a malformed API response instead of passing it on', async () => {
    const { client } = await setup({ 'GET /v1/lists': () => ({ body: { lists: [{ id: 5 }] } }) });
    const result = await call(client, 'list_lists');
    expect(textOf(result)).toContain('SHUKAL_UNEXPECTED_RESPONSE');
  });

  it('retries a read on 502 at most twice', async () => {
    let n = 0;
    const { client, calls } = await setup({
      'GET /v1/lists': () => (++n < 3 ? { status: 502, raw: '' } : { body: { lists: [] } }),
    });
    const result = await call(client, 'list_lists');
    expect(result.isError).toBeFalsy();
    expect(calls).toHaveLength(3);
  });

  it('passes RATE_LIMITED with Retry-After on to the model', async () => {
    const { client } = await setup({
      'GET /v1/lists': () => ({
        status: 429,
        headers: { 'retry-after': '7' },
        body: { error: { code: 'RATE_LIMITED', message: 'x' } },
      }),
    });
    expect(textOf(await call(client, 'list_lists'))).toContain('"retryAfterSeconds":7');
  });

  it('a legacy (2025) client without a token gets AUTH_REQUIRED from the tool itself', async () => {
    const server = await startServer({});
    close = server.close;
    const client = new Client({ name: 'legacy', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(server.url));
    const result = await call(client, 'list_lists');
    expect(textOf(result)).toContain('AUTH_REQUIRED');
    expect(server.api.calls).toHaveLength(0);
  });
});
