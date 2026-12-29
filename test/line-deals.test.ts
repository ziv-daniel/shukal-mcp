import { afterEach, describe, expect, it } from 'vitest';
import { connect, line, list, LIST_ID, priceCheck, startServer, TOKEN, type Route } from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

const twoFor = {
  kind: 'multi_buy',
  minQty: 2,
  dealTotalForN: '20.00',
  effectiveUnitPrice: '10.00',
  startsOn: '2026-12-19T22:00:00.000Z',
  // Midnight in Israel after January 5.
  endsOn: '2027-01-05T22:00:00.000Z',
  clubOnly: false,
  maxQty: 4,
  description: '2 ב-20',
};
const weighed = { ...twoFor, kind: 'fixed', minQty: 0.1, dealTotalForN: undefined, effectiveUnitPrice: '29.90', weighted: true, maxQty: 3, clubOnly: true };
const twoForView = { needsUnits: 2, unitPrice: '₪10.00', totalForUnits: '₪20.00', maxUnits: 4, lastDay: '2027-01-05' };
const elsewhere = { storeId: 'b', chainName: 'רשת ב', unitPriceAgorot: 1000, unitSavingAgorot: 290, deal: twoFor };

const milk = { productId: 'gtin:2', name: 'חלב', quantity: 1, lineTotalAgorot: 1290, missingReason: null };
const store = (lines: object[]) => ({
  storeId: 'a',
  chainName: 'רשת א',
  storeName: 'סניף',
  address: 'הרצל 1',
  city: 'ירושלים',
  distanceKm: 2.5,
  totalAgorot: 1290,
  subtotalAgorot: 1290,
  lines,
});

async function ask(routes: Record<string, Route>, tool: string, args: Record<string, unknown>): Promise<any> {
  const server = await startServer(routes);
  close = server.close;
  return (await (await connect(server.url, TOKEN)).callTool({ name: tool, arguments: args })).structuredContent;
}
const compared = async (...lines: object[]) => {
  const routes: Record<string, Route> = {
    [`GET /v1/lists/${LIST_ID}`]: () => ({ body: { list: list([line('gtin:2', 1)]) } }),
    'POST /v1/comparisons': () => ({ body: { complete: [store(lines)], partial: [], eligibleStoreCount: 1 } }),
    'GET /v1/entitlements': () => ({ body: { comparisons: null } }),
  };
  const data = await ask(routes, 'compare_prices', { listId: LIST_ID, confirmQuotaUse: true });
  return data.complete[0];
};
const checked = async (extra: object) => {
  const [first, second] = priceCheck().stores;
  const body = priceCheck({ stores: [{ ...first, ...extra }, second] });
  const data = await ask({ 'GET /v1/products/gtin%3A1/prices': () => ({ body }) }, 'check_product_price', { productId: 'gtin:1' });
  return data.stores;
};

describe('the deals of a comparison', () => {
  it('says what an applied deal saves on the listed quantity', async () => {
    const { deals } = await compared({ ...milk, quantity: 2, deal: twoFor, dealStatus: 'applied', savingAgorot: 580 });
    expect(deals).toEqual([{ productId: 'gtin:2', name: 'חלב', quantity: 2, deal: twoForView, savingInTotal: '₪5.80' }]);
  });

  it('says how much is missing for a deal, and names the lower price at another chain', async () => {
    const [found] = (await compared({ ...milk, deal: twoFor, dealStatus: 'below_min', missingQty: 1, dealElsewhere: elsewhere })).deals;
    expect(found).toMatchObject({ missingQuantity: 1, deal: twoForView });
    expect(found.savingInTotal).toBeUndefined();
    expect(found.lowerAtAnotherChain).toEqual({
      storeId: 'b',
      chain: 'רשת ב',
      unitPrice: '₪10.00',
      savingPerUnit: '₪2.90',
      deal: twoForView,
    });
  });

  it('is silent about a deal the person does not get, and about lines without one', async () => {
    const { deals, total } = await compared(milk, { ...milk, deal: twoFor, dealStatus: 'club_excluded' });
    expect(total).toBe('₪12.90');
    expect(deals).toBeUndefined();
  });

  it('keeps the totals when a deal has a shape of another version', async () => {
    const { deals, total } = await compared({ ...milk, deal: { minQty: 'two' }, savingAgorot: 580, dealElsewhere: { storeId: 1 } });
    expect(total).toBe('₪12.90');
    expect(deals).toBeUndefined();
  });
});

describe('the deals of a checked price', () => {
  it('gives the price without the deal and its terms, per kilogram for a weighed one', async () => {
    const [first, second] = await checked({ shelfAgorot: 3990, priceAgorot: 2990, deal: weighed });
    expect(first).toMatchObject({ price: '₪29.90', priceWithoutDeal: '₪39.90' });
    expect(first.deal).toEqual({
      pricePerKilogram: '₪29.90',
      maxKilograms: 3,
      membersOnly: true,
      lastDay: '2027-01-05',
      terms: '2 ב-20',
    });
    expect(second.deal).toBeUndefined();
  });

  it('keeps a deal that needs more units apart from the price', async () => {
    const [first] = await checked({ unmetDeal: { deal: twoFor, missingQty: 1 } });
    expect(first.price).toBe('₪6.20');
    expect(first.deal).toBeUndefined();
    expect(first.dealWithMore).toEqual({ missingQuantity: 1, ...twoForView, terms: '2 ב-20' });
  });
});
