import { afterEach, describe, expect, it } from 'vitest';
import { connect, dataOf, line, list, LIST_ID, startServer, textOf, TOKEN, type Route } from './helpers.js';

const JOB = '22222222-2222-4222-8222-222222222222';
const path = `/v1/lists/${LIST_ID}`;
const readsList = (extra = {}) => ({ [`GET ${path}`]: () => ({ body: { list: list([line('p1')], extra) } }) });
const city = (name: string, latitude: number) => ({ id: name, name, latitude, longitude: 34.8, coordinateSource: 'x' });
const place = { storeName: 'סניף', chainName: 'רשת א', address: 'רחוב 1', city: 'חולון', distanceKm: 1.5 };

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());
async function setup(routes: Record<string, Route>, env = {}) {
  const server = await startServer(routes, env);
  close = server.close;
  const client = await connect(server.url, TOKEN);
  return { calls: server.api.calls, call: (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) };
}

describe('set_shopping_mode', () => {
  it('saves the change from the mode the list has, and nothing when it is there already', async () => {
    const { calls, call } = await setup({
      ...readsList(),
      [`PATCH ${path}`]: () => ({ body: { list: list([], { mode: 'online' }) } }),
    });
    expect(dataOf(await call('set_shopping_mode', { listId: LIST_ID, mode: 'online' })).mode).toBe('online');
    expect(calls.at(-1)?.body).toEqual({ mode: { before: 'in_store', after: 'online' } });
    await call('set_shopping_mode', { listId: LIST_ID, mode: 'in_store' });
    expect(calls.filter(one => one.method === 'PATCH')).toHaveLength(1);
  });
});

describe('find_store_on_the_way', () => {
  const cities = [city('תל אביב - יפו', 32.08), city('חולון', 32.01), city('ראשון לציון', 31.97)];
  const store = { ...place, storeId: 's1', totalAgorot: 12340, detourAgorot: 90, point: null };
  let polls = 0;
  const routes = {
    ...readsList(),
    'GET /v1/cities': ({ query }: { query: URLSearchParams }) => ({
      body: { cities: cities.filter(one => one.name.includes(query.get('q')!.replace('-', ' '))) },
    }),
    'POST /v1/commute-stops': () => ({ status: 202, body: { jobId: JOB } }),
    [`GET /v1/commute-stops/${JOB}`]: () =>
      ({ body: polls++ === 0 ? { state: 'running' } : { state: 'done', result: { complete: [store], partial: [], savingAgorot: 500 } } }),
  } as Record<string, Route>;
  const trip = { listId: LIST_ID, from: 'חולון', to: 'ראשון-לציון', confirmQuotaUse: true };

  it('asks once for the job, waits for it and gives the stores with the detour', async () => {
    const { calls, call } = await setup(routes);
    const data = dataOf(await call('find_store_on_the_way', trip));
    expect(data).toMatchObject({ from: 'חולון', to: 'ראשון לציון', saving: '₪5.00' });
    expect(data.complete).toMatchObject([{ storeId: 's1', extraKm: 1.5, total: '₪123.40', detourFuel: '₪0.90' }]);
    const started = calls.filter(one => one.method === 'POST');
    expect(started).toHaveLength(1);
    expect(started[0].body).toMatchObject({ revision: 3, from: { latitude: 32.01, longitude: 34.8 } });
  });

  it('starts nothing for a town that is unknown or not one, or without the yes', async () => {
    const { calls, call } = await setup(routes);
    expect(textOf(await call('find_store_on_the_way', { ...trip, to: 'אטלנטיס' }))).toContain('UNKNOWN_PLACE');
    expect(textOf(await call('find_store_on_the_way', { ...trip, to: 'ון' }))).toContain('ראשון לציון');
    const { confirmQuotaUse: _yes, ...unconfirmed } = trip;
    expect((await call('find_store_on_the_way', unconfirmed)).isError).toBe(true);
    expect(calls.some(one => one.method === 'POST')).toBe(false);
  });

  it('says so when the trip failed or takes too long', async () => {
    const failed = { [`GET /v1/commute-stops/${JOB}`]: () => ({ body: { state: 'failed', error: { code: 'NO_COVERAGE', message: 'x' } } }) };
    const first = await setup({ ...routes, ...failed });
    expect(textOf(await first.call('find_store_on_the_way', trip))).toContain('NO_COVERAGE');
    await close!();
    const running = { [`GET /v1/commute-stops/${JOB}`]: () => ({ body: { state: 'running' } }) };
    const slow = await setup({ ...routes, ...running }, { SHUKAL_COMPARE_TIMEOUT_MS: '100' });
    expect(textOf(await slow.call('find_store_on_the_way', trip))).toContain('TRIP_TIMEOUT');
  });
});

describe('find_nearest_store', () => {
  it('gives the store and what the item costs there, or none', async () => {
    let store: unknown = { ...place, storeId: 's1', lineTotalAgorot: 1800 };
    const { call } = await setup({ 'POST /v1/nearest-store': () => ({ body: { store } }) });
    const args = { listId: LIST_ID, productId: 'p1' };
    expect(dataOf(await call('find_nearest_store', args)).store).toMatchObject({ chain: 'רשת א', distanceKm: 1.5, total: '₪18.00' });
    store = null;
    expect(dataOf(await call('find_nearest_store', args))).toEqual({ listId: LIST_ID, store: null });
  });
});

describe('the split of compare_prices', () => {
  const lines = ['חלב', 'לחם', 'תה'].map((name, index) => ({ productId: `p${index}`, name, quantity: 1, lineTotalAgorot: 100 }));
  const basket = (storeId: string) => ({ ...place, storeId, totalAgorot: null, subtotalAgorot: 200, missingProductIds: ['p2'], lines });
  const split = {
    stores: [{ storeId: 'a', lineIndexes: [0], goodsAgorot: 100 }, { storeId: 'b', lineIndexes: [1], goodsAgorot: 100 }],
    goodsAgorot: 200, tripAgorot: 50, netAgorot: 250, km: 4, minutes: 9, estimate: true,
  };
  const compared = async (extra: Record<string, unknown>) => {
    const { call } = await setup({
      ...readsList(),
      'POST /v1/comparisons': () => ({ body: { complete: [], partial: [basket('a'), basket('b')], ...extra } }),
    });
    return dataOf(await call('compare_prices', { listId: LIST_ID, confirmQuotaUse: true }));
  };

  it('names what to buy at each store, with the drive and the saving', async () => {
    const { split: found } = await compared({ plan: { ...split, saving: { savingAgorot: 40, savingPercent: 9 } } });
    expect(found.stores).toMatchObject([{ storeId: 'a', chain: 'רשת א', items: ['חלב'] }, { storeId: 'b', items: ['לחם'] }]);
    expect(found).toMatchObject({ totalWithTrip: '₪2.50', estimatedTrip: '₪0.50', savingAgainstOneStore: '₪0.40' });
  });

  it('marks a split that covers part of the list, and leaves out one store or an unknown shape', async () => {
    const { partialSplits } = await compared({ partialPlans: [{ ...split, uncoveredLines: [2] }] });
    expect(partialSplits[0].itemsFoundAtNone).toEqual(['תה']);
    await close!();
    expect(await compared({ plan: { ...split, stores: split.stores.slice(0, 1) } })).not.toHaveProperty('split');
    await close!();
    expect(await compared({ plan: 'other' })).not.toHaveProperty('split');
  });
});
