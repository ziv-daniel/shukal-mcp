import { afterEach, describe, expect, it } from 'vitest';
import { connect, lastPriceStore, priceCheck, startServer, TOKEN } from './helpers.js';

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
