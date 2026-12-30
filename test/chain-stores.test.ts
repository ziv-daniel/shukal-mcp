import { afterEach, describe, expect, it } from 'vitest';
import { connect, lastPriceStore, line, list, LIST_ID, priceCheck, startServer, TOKEN } from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

const OLD = '2026-12-19T06:00:00.000Z';
let nextId = 0;
/** `count` branches of one chain at one price, as Shukal returns them. */
const branches = (chainName: string, count: number, priceAgorot: number, extra: object = {}) =>
  Array.from({ length: count }, () => ({
    storeId: `s${(nextId += 1)}`,
    chainName,
    address: 'הרצל 1',
    city: 'נתניה',
    distanceKm: 1.2,
    priceAgorot,
    checkedAt: '2026-12-30T06:00:00.000Z',
    ...extra,
  }));

/** Twelve branches of two chains are the cheapest; one of them also has a branch with an old, lower price. */
const crowded = () => [
  ...branches('קרפור', 8, 650),
  ...branches('יוחננוף', 4, 660),
  ...branches('רמי לוי', 1, 690),
  ...branches('שופרסל', 3, 710),
  ...branches('קרפור', 1, 500, { oldPricesAt: OLD }),
  ...branches('ויקטורי', 1, 600, { oldPricesAt: OLD }),
];

async function check(args: object, body: object = priceCheck({ stores: crowded() })) {
  const server = await startServer({ 'GET /v1/products/gtin%3A1/prices': () => ({ body }) });
  close = server.close;
  const client = await connect(server.url, TOKEN);
  return (await client.callTool({ name: 'check_product_price', arguments: { productId: 'gtin:1', ...args } })) as any;
}
const rows = (result: any) => result.structuredContent.stores.map((s: any) => [s.chain, s.price, s.chainBranches]);

describe('the chains of a checked price', () => {
  it('gives the cheapest branch of every chain, however many branches the cheapest chains have', async () => {
    const result = await check({});
    expect(rows(result)).toEqual([
      ['קרפור', '₪6.50', 9],
      ['יוחננוף', '₪6.60', 4],
      ['רמי לוי', '₪6.90', 1],
      ['שופרסל', '₪7.10', 3],
      ['ויקטורי', '₪6.00', 1],
    ]);
    // Old prices stay last, with their date, and never stand for a chain that has a current one.
    expect(result.structuredContent.stores.map((s: any) => s.oldPricesAt)).toEqual([undefined, undefined, undefined, undefined, OLD]);
    expect(result.structuredContent).toMatchObject({ storeCount: 18, chainCount: 5 });
    expect(result.content[0].text).toContain('18 stores of 5 chains');
  });

  it('says how many chains there are when fewer are asked for', async () => {
    const result = await check({ maxStores: 2 });
    expect(rows(result).map(([chain]: string[]) => chain)).toEqual(['קרפור', 'יוחננוף']);
    expect(result.content[0].text).toContain('18 stores of 5 chains');
    expect(result.content[0].text).toContain('cheapest branch of 2 of these chains');
  });

  it.each(['שופרסל', 'שופרסל דיל', 'שופר'])('gives the branches of one chain, asked for as %s', async chain => {
    const result = await check({ chain });
    expect(rows(result)).toEqual(Array.from({ length: 3 }, () => ['שופרסל', '₪7.10', undefined]));
    expect(result.structuredContent).toMatchObject({ storeCount: 18, chainCount: 5 });
    expect(result.content[0].text).toContain('3 of the 3 branches');
  });

  it('takes the exact name before a longer one that holds it', async () => {
    const stores = [...branches('סיטי מרקט', 1, 600), ...branches('סיטי מרקט נוסף', 2, 610)];
    expect(rows(await check({ chain: 'סיטי מרקט' }, priceCheck({ stores })))).toHaveLength(1);
  });

  it('names the chains that price it when the one asked for does not', async () => {
    const result = await check({ chain: 'טיב טעם' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('קרפור, יוחננוף, רמי לוי, שופרסל, ויקטורי');
  });

  it('gives one last price per chain, the nearest, and all of them for a chain asked for', async () => {
    const lastPriceStores = ['c', 'd', 'e'].map(storeId => ({ ...lastPriceStore, storeId, chainName: 'חצי חינם' }));
    const body = priceCheck({ stores: crowded(), lastPriceStores });
    const last = (result: any) => result.structuredContent.notInCurrentPriceList.map((s: any) => s.storeId);
    expect(last(await check({}, body))).toEqual(['c']);
    await close?.();
    const named = await check({ chain: 'חצי חינם' }, body);
    expect(last(named)).toEqual(['c', 'd', 'e']);
    expect(named.structuredContent.stores).toEqual([]);
  });
});

describe('the chains of a comparison', () => {
  const apple = { productId: 'gtin:2', name: 'תפוח', quantity: 1, lineTotalAgorot: 100, missingReason: null };
  const basket = (chainName: string, count: number, totalAgorot: number, extra: object = {}) =>
    branches(chainName, count, 0, { storeName: 'סניף', totalAgorot, subtotalAgorot: totalAgorot, lines: [apple], ...extra });
  const lacking = (chainName: string, count: number, subtotalAgorot: number) =>
    basket(chainName, count, 0, { totalAgorot: null, subtotalAgorot, missingProductIds: ['gtin:3'] });
  const complete = [
    ...basket('קרפור', 6, 9000),
    ...basket('יוחננוף', 3, 9100),
    ...basket('רמי לוי', 2, 9200),
    ...basket('ויקטורי', 1, 8000, { oldPricesAt: OLD }),
  ];
  const partial = [...lacking('קרפור', 4, 8000), ...lacking('שופרסל', 2, 8100), ...lacking('חצי חינם', 1, 8200)];

  async function compare(args: object = {}, body: object = {}) {
    const server = await startServer({
      [`GET /v1/lists/${LIST_ID}`]: () => ({ body: { list: list([line('gtin:2', 1)]) } }),
      'POST /v1/comparisons': () => ({ body: { complete, partial, eligibleStoreCount: 19, ...body } }),
      'GET /v1/entitlements': () => ({ body: { comparisons: null } }),
    });
    close = server.close;
    const client = await connect(server.url, TOKEN);
    const call = { name: 'compare_prices', arguments: { listId: LIST_ID, confirmQuotaUse: true, ...args } };
    const result = (await client.callTool(call)) as any;
    const seen = (stores: any[]) => stores.map(store => [store.chain, store.chainBranches]);
    const data = result.structuredContent;
    return { data, text: result.content[0].text, complete: seen(data.complete), partial: seen(data.partial) };
  }

  it('gives the cheapest store of each chain, old prices last, and partial stores only of other chains', async () => {
    const found = await compare();
    expect(found.complete).toEqual([['קרפור', 6], ['יוחננוף', 3], ['רמי לוי', 2], ['ויקטורי', 1]]);
    expect(found.partial).toEqual([['שופרסל', 2], ['חצי חינם', 1]]);
    expect(found.data.complete.map((s: any) => s.total)).toEqual(['₪90.00', '₪91.00', '₪92.00', '₪80.00']);
    expect(found.data).toMatchObject({ eligibleStoreCount: 19, chainCount: 6 });
    expect(found.text).toContain('19 stores of 6 chains');
  });

  it('shows stores that lack items also beside a short list', async () => {
    const found = await compare({ maxStores: 1 });
    expect(found.complete).toEqual([['קרפור', 6]]);
    expect(found.partial).toHaveLength(2);
  });

  it('gives the branches of one chain, those with everything first', async () => {
    const found = await compare({ chain: 'קרפור' });
    expect([found.complete.length, found.partial.length]).toEqual([6, 4]);
    expect(new Set(found.complete.map(([chain]) => chain))).toEqual(new Set(['קרפור']));
  });

  it('answers with every chain when the one asked for is not there, since the comparison was used', async () => {
    const found = await compare({ chain: 'טיב טעם' });
    expect(found.complete).toHaveLength(4);
    expect(found.text).toContain('No store of the chain asked for');
  });

  it('explains a store of the split that is not the one shown for its chain', async () => {
    const hidden = complete[1]!;
    const stop = { storeId: hidden.storeId, lineIndexes: [0], goodsAgorot: 100 };
    const other = { ...stop, storeId: complete[6]!.storeId };
    const plan = { stores: [stop, other], goodsAgorot: 200, tripAgorot: 50, netAgorot: 250, km: 4, minutes: 9 };
    const { data } = await compare({}, { plan });
    expect(data.complete.map((s: any) => s.storeId)).not.toContain(hidden.storeId);
    expect(data.split.stores[0]).toMatchObject({ storeId: hidden.storeId, chain: 'קרפור', address: 'הרצל 1, נתניה' });
  });

  it('spells out the deals of the first ten stores, and counts those of the rest', async () => {
    const deal = { minQty: 2, effectiveUnitPrice: '10.00', endsOn: null, clubOnly: false };
    const lines = [{ ...apple, deal, missingQty: 1 }];
    const many = Array.from({ length: 11 }, (_unused, index) => basket(`רשת ${index}`, 1, 9000 + index, { lines })).flat();
    const { data } = await compare({}, { complete: many, partial: [] });
    expect(data.complete[9]).toMatchObject({ deals: [{ missingQuantity: 1 }] });
    expect(data.complete[10]).toMatchObject({ dealCount: 1 });
    expect(data.complete[10].deals).toBeUndefined();
  });
});
