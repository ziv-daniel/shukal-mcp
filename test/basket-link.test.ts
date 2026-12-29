import { afterEach, describe, expect, it } from 'vitest';
import { RefSigner } from '../src/refs.js';
import { connect, dataOf, startServer, textOf, type Route } from './helpers.js';

/** The link of a basket the assistant prepares and the person opens. */
const SITE = 'https://shukal.test';
/** A token of a connected assistant, the kind Shukal knows the host of. */
const ASSISTANT = `soat_${'A'.repeat(43)}`;
const REF_SECRET = 'r'.repeat(40);
const ENV = {
  PUBLIC_MCP_ENABLED: 'true',
  SHUKAL_FORWARD_SECRET: `fwd_${'P'.repeat(40)}`,
  AUTHORIZATION_SERVER_URL: SITE,
  PRODUCT_REF_SECRET: REF_SECRET,
};
const MILK = '7290000000015';
const GONE = '7290000000022';
const TOMATO = '/fresh/tomato';
const PAGE = '/p/canon-0123456789abcdef0123456789abcdef';

/** Shukal knows every item but the withdrawn one. */
const basket: Route = ({ query }) => {
  const products = query
    .getAll('item')
    .filter(item => item !== GONE)
    .map(item => ({ item, name: `שם ${item}`, brand: '', pack: '', basis: item === TOMATO ? 'kg' : 'unit' }));
  const url = products.length > 0 ? `${SITE}/?guest=1&add=x&compare=1` : undefined;
  return { body: { url, products, notFound: [GONE] } };
};

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

async function ask(path: '/mcp' | '/mcp/public', items: { item: string; name: string }[], headers = {}) {
  const server = await startServer({ 'GET /mcp-public/basket': basket, 'GET /v1/entitlements': () => ({ body: {}, headers }) }, ENV);
  close = server.close;
  const client = await connect(new URL(path, server.url), path === '/mcp' ? ASSISTANT : undefined);
  const result = await client.callTool({ name: 'create_basket_link', arguments: { items } });
  const sent = server.api.calls.find(call => call.path === '/mcp-public/basket');
  return { result, data: dataOf(result), sent: sent?.query.getAll('item'), calls: server.api.calls };
}

describe('create_basket_link', () => {
  it('takes barcodes and the pages of the public tools, tags and all, and gives a tagged link without a price', async () => {
    const { result, data, sent } = await ask('/mcp/public', [
      { item: MILK, name: 'חלב' },
      { item: `${SITE}${PAGE}?city=4000&utm_source=mcp`, name: 'קוטג׳' },
      { item: `${SITE}${TOMATO}?utm_source=mcp`, name: 'עגבניות' },
    ]);
    expect(sent).toEqual([MILK, PAGE, TOMATO]);
    expect(Object.fromEntries(new URL(data.url).searchParams)).toEqual({
      guest: '1',
      add: 'x',
      compare: '1',
      utm_source: 'mcp',
      utm_medium: 'assistant',
      utm_campaign: 'create_basket_link',
    });
    expect(data.products.map((product: { soldBy: string }) => product.soldBy)).toEqual(['unit', 'unit', 'kg']);
    expect([data.notFound, data.leftOut]).toEqual([[], []]);
    expect(textOf(result)).not.toMatch(/₪/u);
  });

  it('takes the references of the signed-in tools, names the assistant in the link and compares nothing', async () => {
    const ref = new RefSigner(REF_SECRET).product('gtin:1');
    const { data, sent, calls } = await ask('/mcp', [{ item: ref, name: 'חלב' }], { 'x-shukal-client': 'chatgpt.com' });
    expect(sent).toEqual(['gtin:1']);
    expect(new URL(data.url).searchParams.get('utm_source')).toBe('chatgpt.com');
    expect(calls.filter(call => call.method !== 'GET')).toEqual([]);
  });

  it('says by name what was not found, and gives no link when nothing was', async () => {
    const some = await ask('/mcp/public', [{ item: MILK, name: 'חלב' }, { item: GONE, name: 'גבינה' }, { item: 'https://x.test/a', name: 'לחם' }]);
    expect(some.data.notFound).toEqual(['גבינה', 'לחם']);
    await close?.();
    const none = await ask('/mcp/public', [{ item: 'milk', name: 'חלב' }]);
    expect(none.data).not.toHaveProperty('url');
    expect([none.sent, none.data.notFound]).toEqual([undefined, ['חלב']]);
  });

  it('holds fifteen products, and says which are left out', async () => {
    const items = Array.from({ length: 17 }, (_, at) => ({ item: String(7_290_000_001_000 + at), name: `מוצר ${at}` }));
    const { result, data, sent } = await ask('/mcp/public', items);
    expect(sent).toHaveLength(15);
    expect(data.leftOut).toEqual(['מוצר 15', 'מוצר 16']);
    expect(textOf(result)).toContain('2 are left out');
  });
});
