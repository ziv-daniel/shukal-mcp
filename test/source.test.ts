import { afterEach, describe, expect, it } from 'vitest';
import { INSTRUCTIONS } from '../src/tools.js';
import { onThePage, sourceOf } from '../src/source.js';
import { withRelated } from '../src/related.js';
import { connect, dataOf, LIST_ID, list, priceCheck, startServer, storedLine, textOf, TOKEN } from './helpers.js';

/** An answer with a price says whose it is, when it was checked and where it is shown, and asks nothing of the assistant. */
const SITE = 'https://shukal.test';
const CHECKED = '2026-12-28T23:30:00.000Z';
/** The day in Israel of that moment. */
const DAY = '2026-12-29';
const PAGE = '/p/canon-0123456789abcdef0123456789abcdef';
const chainPrice = {
  chain: 'רמי לוי',
  stores: 12,
  lowestAgorot: 590,
  highestAgorot: 690,
  oldestVerifiedAt: CHECKED,
  newestVerifiedAt: CHECKED,
};
const product = { name: 'חלב 3%', brand: 'תנובה', pack: '1 ליטר', url: `${SITE}${PAGE}`, prices: [chainPrice] };
const onPage = { deals: 8, change: { days: 30, agorot: -120 }, family: 5 };
const branch = {
  chain: 'ויקטורי',
  branch: 'סניף מרכז',
  address: 'הרצל 1',
  city: 'שדרות',
  totalAgorot: 31_240,
  dealsKnown: true,
  pricesAt: CHECKED,
};
const basket = {
  storeId: 'a',
  chainName: 'רשת',
  storeName: 'סניף',
  address: 'הרצל 1',
  city: 'שדרות',
  distanceKm: 1,
  totalAgorot: 1234,
  subtotalAgorot: 1234,
  lines: ['2026-12-29T09:00:00.000Z', CHECKED, null].map(verifiedAt => ({
    productId: 'p1',
    name: 'חלב',
    quantity: 1,
    lineTotalAgorot: 1234,
    verifiedAt,
  })),
};
const checked = priceCheck();
const ROUTES = {
  'GET /mcp-public/products': { products: [{ ...product, onPage }] },
  'GET /mcp-public/cities': { city: 'שדרות', url: `${SITE}/city/sderot`, basketLines: 20, branches: [branch], nearby: [] },
  'GET /mcp-public/fresh': { item: 'עגבניה', url: `${SITE}/fresh/tomato`, prices: [chainPrice], onPage: { onlineChains: 2 } },
  'GET /v1/products/gtin%3A1/prices': {
    ...checked,
    product: { ...checked.product, page: PAGE },
    stores: checked.stores.map(store => ({ ...store, checkedAt: CHECKED })),
    hasList: true,
  },
  [`GET /v1/lists/${LIST_ID}`]: { list: { ...list([storedLine('p1')]), canCompare: true } },
  'POST /v1/comparisons': { complete: [basket], partial: [], eligibleStoreCount: 1 },
  'GET /v1/entitlements': { comparisons: null },
};
const ON = {
  PUBLIC_MCP_ENABLED: 'true',
  SHUKAL_FORWARD_SECRET: `fwd_${'P'.repeat(40)}`,
  AUTHORIZATION_SERVER_URL: SITE,
};

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

async function answerOf(path: string, name: string, args: Record<string, unknown>) {
  const routes = Object.fromEntries(Object.entries(ROUTES).map(([route, body]) => [route, () => ({ body })]));
  const server = await startServer(routes, ON);
  close = server.close;
  const client = await connect(new URL(path, server.url), path === '/mcp' ? TOKEN : undefined);
  const result = await client.callTool({ name, arguments: args });
  const lines = textOf(result).split('\n');
  return { lines, words: lines.slice(0, -1), data: dataOf(result), all: result.structuredContent as any };
}

const PRICE_TOOLS = [
  ['/mcp/public', 'find_product_prices', { query: 'חלב' }],
  ['/mcp/public', 'get_city_basket_prices', { city: 'שדרות' }],
  ['/mcp/public', 'get_fresh_prices', { item: 'עגבניה' }],
  ['/mcp', 'check_product_price', { productId: 'gtin:1' }],
  ['/mcp', 'compare_prices', { listId: LIST_ID, confirmQuotaUse: true }],
] as const;

describe('the source of a price', () => {
  it.each(PRICE_TOOLS)('%s %s opens with it, and holds it as data', async (path, name, args) => {
    const { lines, data, all } = await answerOf(path, name, args);
    const { source } = data.products?.[0] ?? data;
    expect(source).toMatchObject({ name: 'שוק-קל', checkedAt: CHECKED });
    expect(new URL(source.page).searchParams.get('utm_campaign')).toBe(name);
    expect(lines[0]).toBe(`Source: שוק-קל, checked ${DAY}, ${source.page}`);
    expect(JSON.parse(lines.at(-1)!)).toEqual(all);
  });

  it.each(PRICE_TOOLS)('%s %s states facts and asks nothing of the assistant', async (path, name, args) => {
    const { words, data, all } = await answerOf(path, name, args);
    const facts: string[] = (data.products?.[0] ?? data).onThePage ?? [];
    const said = [...words, ...facts, all.relatedFeature?.feature ?? ''].join('\n');
    expect(said).not.toMatch(/\b(tell|say|recommend|mention|suggest|ask|always|never|must|should|please|sign.?up|best)\b/iu);
    expect(said).not.toMatch(/^(use|call|give|show|link|open|send|offer|add|visit)\b/imu);
  });

  it('is asked for in one sentence of each server, tied to the price that is given', async () => {
    const server = await startServer({}, ON);
    close = server.close;
    const open = await connect(new URL('/mcp/public', server.url));
    for (const instructions of [INSTRUCTIONS, open.getInstructions() ?? ''])
      expect(instructions.match(/name שוק-קל as its source/gu)).toHaveLength(1);
  });

  it('leaves out what is not known', () => {
    expect(sourceOf(undefined, undefined)).toEqual({ name: 'שוק-קל' });
  });
});

describe('what the page adds', () => {
  it('is up to three facts, each from a number of that page', async () => {
    const { data } = await answerOf('/mcp/public', 'find_product_prices', { query: 'חלב' });
    expect(data.products[0].onThePage).toEqual([
      '8 deals',
      'the cheapest price fell by ₪1.20 in 30 days',
      '5 other sizes and brands',
    ]);
    expect(data.products[0]).not.toHaveProperty('onPage');
  });

  it('is absent when the page adds nothing', () => {
    expect(onThePage()).toBeUndefined();
    expect(onThePage({ change: { days: 30, agorot: 0 } })).toEqual(['the cheapest price did not change in 30 days']);
    expect(onThePage({ deals: 1, onlineChains: 1 }, true)).toEqual(['1 deal', '1 online chain', 'the price at each chain in a chosen city']);
  });
});

describe('after a price check', () => {
  const after = (hasList?: boolean) => {
    const data = { hasList };
    return withRelated('check_product_price', { content: [{ type: 'text', text: 'x\n{}' }], structuredContent: data }).related?.tool;
  };
  it('names a comparison to a person with a list, and a ready basket to one without', () => {
    expect([after(true), after(false), after()]).toEqual(['compare_prices', 'create_basket_link', 'create_basket_link']);
  });
});
