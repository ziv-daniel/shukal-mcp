import type { Client } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import { dataOf,
  connect, list, LIST_ID, PRICE_CHECKS, priceCheck, product, rawPost, startServer, storedLine, strictList, textOf, TOKEN, UNIFIED_ID,
  unifiedStoredLine, type Route,
} from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

async function setup(routes: Record<string, Route>, token = TOKEN) {
  const server = await startServer(routes);
  close = server.close;
  const client = await connect(server.url, token);
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
  /** A raw call by a client that can ask the person. */
  const ask = async (name: string, retry: Record<string, unknown> = {}) => {
    const params = { name, arguments: { listId: LIST_ID }, ...retry };
    const headers = { authorization: `Bearer ${TOKEN}` };
    return (await (await rawPost(server.url, 'tools/call', params, headers, { elicitation: { form: {} } })).json()).result;
  };
  return { call, ask, calls: server.api.calls };
}
const data = (result: Awaited<ReturnType<Client['callTool']>>) => dataOf(result);
const body = (reply: unknown): Route => () => ({ body: reply });
const failing = (status: number, code: string): Route => () => ({ status, body: { error: { code, message: 'x' } } });

/** A concept as GET /v1/unified/concepts sends it, with the display fields the server does not read. */
const concept = (extra: Record<string, unknown> = {}) => ({
  conceptId: 'milk',
  label: 'חלב',
  unit: 'ml',
  unitBasis: 100,
  hardMin: 200,
  hardMax: 4000,
  presets: [
    { id: 'small', min: 200, max: 600 },
    { id: 'regular', min: 900, max: 1100 },
    { id: 'large', min: 1500, max: 4000 },
  ],
  defaultPresetId: 'regular',
  department: 'dairy',
  departmentRank: 0,
  ...extra,
});

describe('browse_department', () => {
  const path = 'GET /v1/catalogue/browse';

  it('returns refs for active products and passes the cursor through unchanged', async () => {
    const products = [product('gtin:1', 'חלב'), product('gtin:2', 'ישן', false)];
    const { call, calls } = await setup({ [path]: body({ products, nextCursor: 'bmV4dA' }) });
    const page = data(await call('browse_department', { department: 'dairy', cursor: 'Zmlyc3Q' }));
    expect(page.products.map((row: any) => Boolean(row.productRef))).toEqual([true, false]);
    expect(page.nextCursor).toBe('bmV4dA');
    expect(Object.fromEntries(calls[0].query)).toEqual({ category: 'dairy', cursor: 'Zmlyc3Q' });
  });

  it('explains a cursor Shukal did not issue, and refuses an unknown department before any call', async () => {
    const { call, calls } = await setup({ [path]: failing(422, 'INVALID_BROWSE_CURSOR') });
    expect(textOf(await call('browse_department', { department: 'dairy', cursor: 'x' }))).toContain('nextCursor');
    expect((await call('browse_department', { department: 'hidden' })).isError).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe('list_household_phrases', () => {
  const path = 'GET /v1/household-phrases';
  const ASSISTANT = `soat_${'A'.repeat(43)}`;
  const phrases = [
    { id: '1', key: 'x', phrase: 'החלב של Dana', target: { kind: 'product', product: product('gtin:1', 'חלב 3%') } },
    { id: '2', key: 'y', phrase: 'חלב', target: { kind: 'concept', concept: concept() } },
    { id: '3', key: 'z', phrase: 'קפה', target: null },
  ];

  it('returns each phrase with a reference to add what it stands for, or says that it is not on offer', async () => {
    const { call } = await setup({ [path]: body({ phrases }) }, ASSISTANT);
    const all = data(await call('list_household_phrases')).phrases;
    expect(all.map((row: any) => [row.phrase, row.onOffer, Boolean(row.product?.productRef), Boolean(row.allBrands?.conceptRef)])).toEqual([
      ['החלב של Dana', true, true, false],
      ['חלב', true, false, true],
      ['קפה', false, false, false],
    ]);
    const some = data(await call('list_household_phrases', { contains: 'dana' })).phrases;
    expect(some.map((row: any) => row.phrase)).toEqual(['החלב של Dana']);
  });

  it('asks nothing with a personal key, and tells to approve again after an older screen', async () => {
    const key = await setup({ [path]: body({ phrases }) });
    expect((await key.call('list_household_phrases')).isError).toBe(true);
    expect(key.calls).toHaveLength(0);
    await close?.();
    const older = await setup({ [path]: failing(403, 'SHARING_NOT_APPROVED') }, ASSISTANT);
    expect(textOf(await older.call('list_household_phrases'))).toContain('reconnect Shukal');
  });
});

describe('list_price_checks', () => {
  const path = 'GET /v1/price-checks';

  it('returns the checks newest first, each with its time, price and store, up to the limit', async () => {
    const { call } = await setup({ [path]: body(PRICE_CHECKS) });
    const all = data(await call('list_price_checks'));
    const [latest] = PRICE_CHECKS.checks;
    expect(all.checks.map((check: any) => check.price)).toEqual(['₪7.10', '₪7.30']);
    expect(all.checks[0]).toMatchObject({
      productId: latest.product.id,
      checkedAt: latest.checkedAt,
      store: { storeId: 'a', chain: latest.store.chainName },
    });
    expect(all.checks[0].productRef).toBeTruthy();
    expect(data(await call('list_price_checks', { limit: 1 })).checks).toHaveLength(1);
  });

  it('answers an empty history, and an error when Shukal refuses', async () => {
    const empty = await setup({ [path]: body({ checks: [] }) });
    expect(data(await empty.call('list_price_checks'))).toEqual({ checks: [] });
    await close?.();
    const refused = await setup({ [path]: failing(403, 'PAT_NOT_ALLOWED') });
    expect((await refused.call('list_price_checks')).isError).toBe(true);
  });
});

describe('list_recent_items', () => {
  it('returns products and all-brands items, each with a ref its add tool takes', async () => {
    const api = strictList([]);
    const recent = { products: [product('gtin:1', 'לחם')], concepts: [concept()] };
    const { call } = await setup({
      'GET /v1/recent': body(recent),
      'GET /v1/unified/concepts/milk': body({ concept: concept() }),
      ...api.routes,
    });
    const found = data(await call('list_recent_items'));
    const items = [{ productRef: found.products[0].productRef }];
    expect((await call('add_items', { listId: LIST_ID, items })).isError).toBeFalsy();
    const { conceptRef } = found.allBrands[0];
    expect((await call('add_all_brands_item', { listId: LIST_ID, conceptRef })).isError).toBeFalsy();
    expect(api.state.items.map(item => item.productId)).toEqual(['gtin:1', UNIFIED_ID]);
  });

  it('reports a route the token may not use', async () => {
    const { call } = await setup({ 'GET /v1/recent': failing(403, 'PAT_NOT_ALLOWED') });
    expect((await call('list_recent_items')).isError).toBe(true);
  });
});

describe('get_shopping_settings', () => {
  const ADDRESS = { street: 'הרצל', houseNumber: '17' };
  const area = { cityId: '1', label: 'אשקלון', radiusKm: 10 };
  const chains = [{ id: 'a', name: 'רשת א' }, { id: 'b', name: 'רשת ב' }];
  const routes = (settings: Record<string, unknown> = {}) => ({
    'GET /v1/settings': body({ streetSearch: true, area, chainIds: ['b'], noChains: false, chains, ...settings }),
    'GET /v1/clubs': body({
      clubIds: ['a'],
      clubs: [{ id: 'a', chainId: 'a', chainName: 'רשת א' }, { id: 'b', chainId: 'b', chainName: 'רשת ב' }],
    }),
  });

  it('returns the city, radius, chosen chains and marked clubs', async () => {
    const { call } = await setup(routes());
    const result = await call('get_shopping_settings');
    expect(data(result)).toEqual({
      area: { city: 'אשקלון', radiusKm: 10, chosenCityCount: 0 },
      allChains: false,
      noChains: false,
      chains: ['רשת ב'],
      clubs: ['רשת א'],
    });
  });

  it('passes on the street and house number Shukal sends, and never the point or the saved label', async () => {
    const saved = { ...area, ...ADDRESS, label: 'הבית של סבתא, אשקלון', latitude: 31.66, longitude: 34.57 };
    const { call } = await setup(routes({ area: saved }));
    const result = await call('get_shopping_settings');
    expect(data(result)).toMatchObject({ area: { city: 'אשקלון', ...ADDRESS } });
    for (const secret of ['סבתא', '31.66', '34.57']) expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('reads an empty choice as every chain, and tells it apart from no chain', async () => {
    const { call } = await setup(routes({ chainIds: [], area: null }));
    expect(data(await call('get_shopping_settings'))).toMatchObject({ area: null, allChains: true, chains: ['רשת א', 'רשת ב'] });
    await close?.();
    const none = await setup(routes({ chainIds: [], noChains: true }));
    expect(data(await none.call('get_shopping_settings'))).toMatchObject({ allChains: false, noChains: true, chains: [] });
  });

  it('keeps the address out of a price check too', async () => {
    const priced = priceCheck({ area: { label: 'הרצל 17, אשקלון', radiusKm: 10 } });
    const { call } = await setup({ 'GET /v1/products/gtin%3A1/prices': body(priced) });
    const result = await call('check_product_price', { productId: 'gtin:1' });
    expect(data(result).area).toEqual({ city: 'אשקלון', radiusKm: 10 });
    expect(JSON.stringify(result)).not.toContain('הרצל 17');
  });
});

describe('share_list', () => {
  const path = `/v1/lists/${LIST_ID}/sharing`;
  const url = 'https://shukal.co.il/#join=abc';

  it('shares by the address given and says nothing about an account', async () => {
    const { call, calls } = await setup({ [`POST ${path}`]: () => ({ status: 202, body: { message: 'x' } }) });
    const result = await call('share_list', { listId: LIST_ID, email: 'friend@example.test' });
    expect(data(result)).toEqual({ listId: LIST_ID, email: 'friend@example.test' });
    expect(calls.map(c => c.body)).toEqual([{ kind: 'external', email: 'friend@example.test' }]);
  });

  it('returns a link without an address, and warns that the previous one ended', async () => {
    const { call, calls } = await setup({ [`POST ${path}/link`]: () => ({ status: 201, body: { id: 'i', url, expiresAt: 'x' } }) });
    const result = await call('share_list', { listId: LIST_ID });
    expect(data(result)).toEqual({ listId: LIST_ID, url });
    expect(textOf(result)).toContain('previous link');
    expect(calls).toHaveLength(1);
  });

  it('refuses a broken address before any call, and explains a list of someone else', async () => {
    const { call, calls } = await setup({ [`POST ${path}`]: failing(403, 'LIST_OWNER_REQUIRED') });
    expect((await call('share_list', { listId: LIST_ID, email: 'friend' })).isError).toBe(true);
    expect(calls).toHaveLength(0);
    expect(textOf(await call('share_list', { listId: LIST_ID, email: 'friend@example.test' }))).toContain('owner');
  });

  it('tells a person connected before sharing existed to reconnect', async () => {
    const { call } = await setup({ [`POST ${path}/link`]: failing(403, 'SHARING_NOT_APPROVED') });
    expect(textOf(await call('share_list', { listId: LIST_ID }))).toContain('reconnect Shukal');
  });
});

describe('duplicate_list', () => {
  const read = { [`GET /v1/lists/${LIST_ID}`]: body({ list: list([]) }) };
  const path = `POST /v1/lists/${LIST_ID}/duplicate`;

  it('copies the list at its current revision', async () => {
    const copy = list([storedLine('gtin:1')], { id: 'copy', name: 'קניות לשבת (עותק)' });
    const { call, calls } = await setup({ ...read, [path]: () => ({ status: 201, body: { list: copy } }) });
    expect(data(await call('duplicate_list', { listId: LIST_ID }))).toMatchObject({ listId: 'copy', itemCount: 1 });
    expect(calls.at(-1)?.body).toEqual({ revision: 3 });
  });

  it('passes the list limit on, and sends the copy once', async () => {
    const { call, calls } = await setup({ ...read, [path]: failing(409, 'LIST_LIMIT') });
    expect(textOf(await call('duplicate_list', { listId: LIST_ID }))).toContain('LIST_LIMIT');
    expect(calls.filter(c => c.method === 'POST')).toHaveLength(1);
  });
});

describe('set_item_note', () => {
  it('replaces a note and clears it, keeping the rest of the line', async () => {
    const api = strictList([storedLine('gtin:1', { note: 'ישן', quantity: 2, tripState: 'missing' })]);
    const { call } = await setup(api.routes);
    await call('set_item_note', { listId: LIST_ID, productId: 'gtin:1', note: 'פרוס' });
    expect(api.state.items[0]).toMatchObject({ note: 'פרוס', quantity: 2, tripState: 'missing' });
    await call('set_item_note', { listId: LIST_ID, productId: 'gtin:1', note: '' });
    expect(api.state.items[0].note).toBe('');
  });

  it('refuses a product that is not on the list', async () => {
    const { call } = await setup(strictList([]).routes);
    expect(textOf(await call('set_item_note', { listId: LIST_ID, productId: 'x', note: 'a' }))).toContain('NOT_ON_LIST');
  });
});

describe('mark_items', () => {
  it.each([
    ['bought', { completed: true, tripState: 'none' }],
    ['missing', { completed: false, tripState: 'missing' }],
    ['to_buy', { completed: false, tripState: 'none' }],
  ])('sends %s as the website does, from any state', async (state, sent) => {
    const start = [
      storedLine('gtin:1', { completed: true }),
      storedLine('gtin:2', { tripState: 'missing' }),
      storedLine('gtin:3', { tripState: 'removed' }),
      unifiedStoredLine(),
    ];
    const api = strictList(start);
    const { call } = await setup(api.routes);
    const productIds = ['gtin:1', 'gtin:2', 'gtin:3', UNIFIED_ID, 'gtin:1'];
    expect((await call('mark_items', { listId: LIST_ID, productIds, state })).isError).toBeFalsy();
    expect(api.state.items).toHaveLength(4);
    for (const item of api.state.items) expect(item).toMatchObject(sent);
  });

  it('marks nothing when one product is not on the list', async () => {
    const { call, calls } = await setup(strictList([storedLine('gtin:1')]).routes);
    const result = await call('mark_items', { listId: LIST_ID, productIds: ['gtin:1', 'x'], state: 'bought' });
    expect(textOf(result)).toContain('NOT_ON_LIST');
    expect(calls.filter(c => c.method === 'PATCH')).toHaveLength(0);
  });
});

describe('finish_shopping', () => {
  const trips = `POST /v1/lists/${LIST_ID}/trips`;
  const items = [storedLine('a', { completed: true }), storedLine('b', { tripState: 'missing' }), storedLine('c')];
  const start = async (stored = items, extra: Record<string, Route> = {}) => {
    const state = { revision: 3 };
    const server = await setup({
      [`GET /v1/lists/${LIST_ID}`]: () => ({ body: { list: list(stored, { revision: state.revision }) } }),
      [trips]: () => ({ status: 201, body: { list: list(stored.slice(1), { revision: 4 }) } }),
      ...extra,
    });
    return { ...server, state, sent: () => server.calls.filter(c => c.method === 'POST') };
  };
  const answer = (requestState: string, action = 'accept') => ({
    requestState,
    inputResponses: { confirm: { action, content: { confirm: true } } },
  });

  it('asks the person, then finishes the revision they saw', async () => {
    const s = await start();
    const asked = await s.ask('finish_shopping');
    expect(asked.inputRequests.confirm.params.message).toContain('שנקנו או הוסרו: 1. נשארים בה: 2.');
    expect(s.sent()).toHaveLength(0);
    const done = await s.ask('finish_shopping', answer(asked.requestState));
    expect(done.structuredContent.itemCount).toBe(2);
    expect(s.sent().map(c => c.body)).toEqual([{ revision: 3 }]);
  });

  it('asks again when the list changed after the answer, and does nothing when declined', async () => {
    const s = await start();
    const asked = await s.ask('finish_shopping');
    expect((await s.ask('finish_shopping', answer(asked.requestState, 'decline'))).isError).toBe(true);
    s.state.revision = 4;
    expect((await s.ask('finish_shopping', answer(asked.requestState))).resultType).toBe('input_required');
    expect(s.sent()).toHaveLength(0);
  });

  it('refuses a client that cannot ask, and a list with nothing marked', async () => {
    const s = await start();
    expect(textOf(await s.call('finish_shopping', { listId: LIST_ID }))).toContain('CONFIRMATION_UNAVAILABLE');
    await close?.();
    const plain = await start([storedLine('c')]);
    expect(JSON.stringify(await plain.ask('finish_shopping'))).toContain('NOTHING_TO_FINISH');
    expect([...s.sent(), ...plain.sent()]).toHaveLength(0);
  });
});

describe('find_substitutes with a query', () => {
  const row = { productId: 'gtin:9', name: 'קוטג', brand: '', size: '', packPrice: '5.90', verifiedAt: null };
  const args = { storeId: 'a', productId: 'gtin:1', query: 'קוטג 5%' };

  it('searches that store, and the substitute is still for the missing product', async () => {
    const { call, calls } = await setup({
      'POST /v1/store-search': body({ alternatives: [row] }),
      'POST /v1/substitutes': body({ saved: true, reason: null, substituteKey: 'k' }),
    });
    const [option] = data(await call('find_substitutes', args)).substitutes;
    expect(calls[0].body).toEqual({ storeId: 'a', q: 'קוטג 5%' });
    await call('choose_substitute', { listId: LIST_ID, substituteRef: option.substituteRef });
    expect(calls[1].body).toMatchObject({ originalProductId: 'gtin:1', substituteProductId: 'gtin:9' });
  });

  it('reports a store outside the area', async () => {
    const { call } = await setup({ 'POST /v1/store-search': failing(404, 'STORE_NOT_IN_AREA') });
    expect(textOf(await call('find_substitutes', args))).toContain('STORE_NOT_IN_AREA');
  });
});

describe('all-brands items', () => {
  const start = async (items: ReturnType<typeof storedLine>[] = [], wire = concept()) => {
    const api = strictList(items);
    const s = await setup({
      'GET /v1/unified/concepts': body({ concepts: [wire] }),
      [`GET /v1/unified/concepts/${encodeURIComponent(wire.conceptId)}`]: body({ concept: wire }),
      ...api.routes,
    });
    const { conceptRef } = data(await s.call('search_all_brands', { query: 'חלב' })).allBrands[0];
    const add = (args: Record<string, unknown> = {}) =>
      s.call('add_all_brands_item', { listId: LIST_ID, conceptRef, ...args });
    return { ...s, api, add };
  };

  it('saves the line the website saves: the size range, every brand and the default grades', async () => {
    const grades = { all: ['M', 'L', 'XL'], defaultPreferred: 'L', defaultAccepted: ['L', 'XL'] };
    const { add, api } = await start([], concept({ conceptId: 'ביצים:חופש', grades }));
    expect((await add({ size: 'large', packs: 2 })).isError).toBeFalsy();
    expect(api.state.items).toEqual([
      {
        productId: 'unified:ביצים:חופש',
        quantity: 2,
        completed: false,
        unified: {
          conceptId: 'ביצים:חופש', rangeMin: 1500, rangeMax: 4000, presetId: 'large', packs: 2, brandIds: null, grades: ['L', 'XL'],
        },
      },
    ]);
  });

  it('adds packs to a line already there and keeps its size and brands', async () => {
    const { add, api } = await start([unifiedStoredLine()]);
    expect(textOf(await add({ size: 'small', packs: 2 }))).toContain('another size, which was kept');
    expect(api.state.items[0]).toMatchObject({ quantity: 3, unified: { packs: 3, presetId: 'regular', brandIds: ['b1'] } });
  });

  it('refuses a made-up ref, and more packs than Shukal takes', async () => {
    const { call, add, calls } = await start([unifiedStoredLine()]);
    for (const conceptRef of ['unified:milk', 'milk.abc'])
      expect(textOf(await call('add_all_brands_item', { listId: LIST_ID, conceptRef }))).toContain('UNKNOWN_CONCEPT_REF');
    expect(textOf(await add({ packs: 99 }))).toContain('QUANTITY_TOO_HIGH');
    expect(calls.filter(c => c.method === 'PATCH')).toHaveLength(0);
  });
});

describe('get_list_recommendation', () => {
  const path = `GET /v1/lists/${LIST_ID}/recommendation`;
  const store = { chainName: 'רשת א', address: 'הרצל 1', city: 'אשקלון', distanceKm: null, totalAgorot: 12340 };

  it('returns the store and totals in shekels, or none', async () => {
    const { call } = await setup({ [path]: body({ recommendation: { listRevision: 3, store, savingAgorot: 1500 } }) });
    expect(data(await call('get_list_recommendation', { listId: LIST_ID })).recommendation).toMatchObject({
      chain: 'רשת א', total: '₪123.40', saving: '₪15.00',
    });
    await close?.();
    const none = await setup({ [path]: body({ recommendation: null }) });
    expect(data(await none.call('get_list_recommendation', { listId: LIST_ID }))).toEqual({ recommendation: null });
  });

  it('reports a list the user cannot see', async () => {
    const { call } = await setup({ [path]: failing(404, 'NOT_FOUND') });
    expect(textOf(await call('get_list_recommendation', { listId: LIST_ID }))).toContain('NOT_FOUND');
  });
});
