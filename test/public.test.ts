import { afterEach, describe, expect, it } from 'vitest';
import { connect, rawPost, startServer, textOf, TOKEN, type Route } from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

/** A fake forwarding secret, never a real one. */
const SECRET = `fwd_${'P'.repeat(40)}`;
const ON = { PUBLIC_MCP_ENABLED: 'true', SHUKAL_FORWARD_SECRET: SECRET };
const PUBLIC_NAMES = ['create_basket_link', 'find_product_prices', 'get_city_basket_prices', 'get_fresh_prices', 'get_usage_guide'];
const DAY = '2026-12-21T06:00:00.000Z';
const OLDER = '2026-12-20T06:00:00.000Z';
const chainPrice = (extra: Record<string, unknown> = {}) => ({
  chain: 'רמי לוי',
  stores: 12,
  lowestAgorot: 590,
  highestAgorot: 690,
  oldestVerifiedAt: OLDER,
  newestVerifiedAt: DAY,
  ...extra,
});
const branch = (extra: Record<string, unknown> = {}) => ({
  chain: 'ויקטורי',
  branch: 'סניף מרכז',
  address: 'הרצל 1',
  city: 'שדרות',
  totalAgorot: 31_240,
  dealsKnown: true,
  pricesAt: DAY,
  ...extra,
});
const products = (prices: unknown[]): Route => () => ({
  body: { products: [{ name: 'חלב 3%', brand: 'תנובה', pack: '1 ליטר', url: 'https://shukal.co.il/p/x', prices }] },
});
const city = (branches: unknown[]): Route => () => ({
  body: { city: 'שדרות', url: 'https://shukal.co.il/city/sderot', basketLines: 20, branches, nearby: [] },
});
const fresh = (prices: unknown[]): Route => () => ({
  body: { item: 'עגבניה', url: 'https://shukal.co.il/fresh/tomato', prices },
});
const ROUTES = {
  'GET /mcp-public/products': products([chainPrice()]),
  'GET /mcp-public/cities': city([branch()]),
  'GET /mcp-public/fresh': fresh([chainPrice()]),
};

async function serve(routes: Record<string, Route> = ROUTES, env: Record<string, string> = ON) {
  const server = await startServer(routes, env);
  close = server.close;
  return { ...server, publicUrl: new URL('/mcp/public', server.url) };
}
const call = (name: string, args: Record<string, unknown> = {}) => ({ name, arguments: args });
const from = (ip: string) => ({ 'x-shukal-forward-secret': SECRET, 'x-shukal-client-ip': ip });
const toolNames = async (response: Response) =>
  (await response.json()).result.tools.map((tool: { name: string }) => tool.name).sort();

describe('who asks, for the one line Shukal writes per question', () => {
  const ask = async (headers: Record<string, string>) => {
    const { publicUrl, api } = await serve();
    await (await rawPost(publicUrl, 'tools/call', call('find_product_prices', { query: 'במבה' }), headers)).text();
    const sent = api.calls[0].headers;
    return { assistant: sent.get('x-shukal-assistant'), country: sent.get('x-shukal-country'), address: sent.get('x-shukal-client-ip') };
  };

  it('names the assistant by its client name and User-Agent, and the country, never the address', async () => {
    const headers = { ...from('203.0.113.7'), 'x-shukal-country': 'US', 'user-agent': 'openai-mcp/1.0.0' };
    expect(await ask(headers)).toEqual({ assistant: 'raw openai-mcp/1.0.0', country: 'US', address: null });
  });

  it('knows a client of an older protocol, which gives no name with a call, by its User-Agent', async () => {
    const { publicUrl, api } = await serve();
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      'user-agent': 'Claude-User',
    };
    const params = call('find_product_prices', { query: 'במבה' });
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params });
    await (await fetch(publicUrl, { method: 'POST', headers, body })).text();
    expect(api.calls[0].headers.get('x-shukal-assistant')).toBe('Claude-User');
  });

  it('believes a country only from Shukal, and only two letters', async () => {
    expect((await ask({ 'x-shukal-country': 'IL' })).country).toBeNull();
    expect((await ask({ ...from('203.0.113.7'), 'x-shukal-country': 'IL, 203.0.113.7' })).country).toBeNull();
  });

  it('cuts a long name', async () => {
    expect((await ask({ 'user-agent': 'x'.repeat(500) })).assistant).toHaveLength(120);
  });
});

describe('/mcp/public is off by default', () => {
  it.each([
    ['nothing set', {}],
    ['the switch off', { ...ON, PUBLIC_MCP_ENABLED: 'false' }],
    ['no forwarding secret, without which Shukal answers no anonymous call', { PUBLIC_MCP_ENABLED: 'true' }],
  ])('answers 404 with %s', async (_case, env) => {
    const { publicUrl, api } = await serve(ROUTES, env);
    expect((await rawPost(publicUrl, 'tools/list', {})).status).toBe(404);
    expect((await fetch(publicUrl)).status).toBe(404);
    expect(api.calls).toHaveLength(0);
  });
});

describe('/mcp/public tools', () => {
  it('lists exactly the three price tools and the usage guide, all read-only, with no prompts or resources', async () => {
    const { publicUrl } = await serve();
    const client = await connect(publicUrl);
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(PUBLIC_NAMES);
    for (const tool of tools) expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(client.getServerCapabilities()).not.toHaveProperty('prompts');
    expect(client.getServerCapabilities()).not.toHaveProperty('resources');
    await client.close();
  });

  it('refuses every other tool of the signed-in server by name, with a token or without, and calls nothing', async () => {
    const { url, publicUrl, api } = await serve();
    const others = (await toolNames(await rawPost(url, 'tools/list', {}))).filter(
      (name: string) => !PUBLIC_NAMES.includes(name),
    );
    expect(others).toHaveLength(33);
    const credentials: Record<string, string>[] = [{}, { authorization: `Bearer ${TOKEN}` }];
    for (const name of others)
      for (const headers of credentials) {
        const body = await (await rawPost(publicUrl, 'tools/call', call(name), headers)).json();
        expect([name, Boolean(body.error ?? body.result?.isError)]).toEqual([name, true]);
      }
    expect(api.calls).toHaveLength(0);
  });

  it('serves a usage guide that names only the public tools', async () => {
    const { publicUrl, api } = await serve();
    const { result } = await (await rawPost(publicUrl, 'tools/call', call('get_usage_guide'))).json();
    for (const name of PUBLIC_NAMES.slice(0, 3)) expect(textOf(result)).toContain(name);
    expect(textOf(result)).not.toMatch(/list_lists|compare_prices|add_items/u);
    expect(api.calls).toHaveLength(0);
  });
});

describe('/mcp/public never deals with sign-in', () => {
  it.each([
    ['no header', {}],
    ['a token', { authorization: `Bearer ${TOKEN}` }],
    ['a malformed header', { authorization: 'Basic abc' }],
  ])('answers without a challenge with %s, OAuth on, and forwards no credential', async (_case, headers) => {
    const { publicUrl, api } = await serve(ROUTES, { ...ON, AUTHORIZATION_SERVER_URL: 'https://shukal.co.il' });
    const response = await rawPost(publicUrl, 'tools/call', call('find_product_prices', { query: 'חלב' }), {
      ...headers,
      ...from('192.0.2.7'),
      cookie: 'shopping_session=x',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect((await response.json()).result.isError).toBeFalsy();
    expect(api.calls.map(made => `${made.method} ${made.path}`)).toEqual(['GET /mcp-public/products']);
    expect(api.calls[0].query.get('q')).toBe('חלב');
    expect(api.calls[0].headers.get('x-shukal-forward-secret')).toBe(SECRET);
    for (const name of ['authorization', 'cookie', 'x-shukal-client-ip'])
      expect([name, api.calls[0].headers.get(name)]).toEqual([name, null]);
  });
});

describe('every price has a chain and a date', () => {
  const undated = [{ oldestVerifiedAt: null }, { newestVerifiedAt: undefined }, { newestVerifiedAt: 'soon' }, { chain: '' }];
  it.each([
    ['find_product_prices', 'GET /mcp-public/products', products],
    ['get_fresh_prices', 'GET /mcp-public/fresh', fresh],
  ])('%s gives them, and drops a price without one', async (name, route, answer) => {
    const { publicUrl } = await serve({ [route]: answer([chainPrice(), ...undated.map(chainPrice)]) });
    const args = name === 'get_fresh_prices' ? { item: 'עגבניה' } : { query: 'חלב' };
    const { result } = await (await rawPost(publicUrl, 'tools/call', call(name, args))).json();
    const data = result.structuredContent;
    expect((data.products?.[0] ?? data).prices).toEqual([
      { chain: 'רמי לוי', stores: 12, lowest: '₪5.90', highest: '₪6.90', checkedFrom: OLDER, checkedTo: DAY },
    ]);
  });

  it('get_city_basket_prices gives them, and drops a branch without one', async () => {
    const bad = [{ pricesAt: null }, { chain: '' }, { totalAgorot: null }];
    const { publicUrl } = await serve({ 'GET /mcp-public/cities': city([branch(), ...bad.map(branch)]) });
    const { result } = await (
      await rawPost(publicUrl, 'tools/call', call('get_city_basket_prices', { city: 'שדרות' }))
    ).json();
    expect(result.structuredContent.branches).toEqual([
      expect.objectContaining({ chain: 'ויקטורי', total: '₪312.40', checkedAt: DAY }),
    ]);
  });
});

describe('find_product_prices: the leading price, deals and a city', () => {
  const deal = { needsUnits: 2, unitPriceAgorot: 500, totalAgorot: 1000, lastDay: '2027-01-01', terms: '2 יחידות ב־10 ₪' };
  const lead = { priceAgorot: 500, chain: 'רמי לוי', cheapest: true, checkedAt: DAY, deal };
  const inCity = {
    name: 'חיפה',
    url: 'https://shukal.co.il/p/x?city=4000',
    cheapestKnown: true,
    prices: [
      { chain: 'ויקטורי', priceAgorot: 550, shelfAgorot: 620, checkedAt: DAY, deal },
      { chain: 'רמי לוי', priceAgorot: 600, shelfAgorot: 600, checkedAt: DAY },
      { chain: 'שופרסל', priceAgorot: 500, shelfAgorot: 500, checkedAt: null },
    ],
  };
  const product = (more: object) => ({
    name: 'חלב 3%',
    brand: 'תנובה',
    pack: '1 ליטר',
    url: 'https://shukal.co.il/p/x',
    prices: [chainPrice()],
    ...more,
  });
  const ask = async (body: object, args: object = {}) => {
    const { publicUrl, api } = await serve({ 'GET /mcp-public/products': () => ({ body }) });
    const { result } = await (
      await rawPost(publicUrl, 'tools/call', call('find_product_prices', { query: 'חלב', ...args }))
    ).json();
    return { result, data: result.structuredContent, sent: api.calls };
  };

  it('gives the price the page leads with, and what its deal asks for', async () => {
    const { data } = await ask({ products: [product({ lead })] });
    expect(data.products[0].lead).toMatchObject({
      price: '₪5.00',
      chain: 'רמי לוי',
      cheapest: true,
      checkedAt: DAY,
      deal: { needsUnits: 2, unitPrice: '₪5.00', totalForUnits: '₪10.00', lastDay: '2027-01-01', terms: deal.terms },
    });
    expect(data.products[0]).not.toHaveProperty('city');
  });

  it('keeps a price of a few branches and one of an old file apart from the lead', async () => {
    const lower = { priceAgorot: 400, chain: 'ויקטורי', branches: 2 };
    const old = { ...lead, cheapest: false, tooOldToCompare: true, lowerAtSomeBranches: lower };
    const { data } = await ask({ products: [product({ lead: old })] });
    expect(data.products[0].lead).toMatchObject({
      cheapest: false,
      tooOldToCompare: true,
      lowerAtSomeBranches: { price: '₪4.00', chain: 'ויקטורי', branches: 2 },
    });
  });

  it('asks for the city, and gives its dated prices with the page of that city', async () => {
    const { data, sent } = await ask({ products: [product({ lead, city: inCity })] }, { city: 'חיפה' });
    expect(Object.fromEntries(sent.at(-1)!.query)).toEqual({ q: 'חלב', city: 'חיפה' });
    const { city: there } = data.products[0];
    expect(there.prices).toMatchObject([
      { chain: 'ויקטורי', price: '₪5.50', priceWithoutDeal: '₪6.20' },
      { chain: 'רמי לוי', price: '₪6.00' },
    ]);
    expect(Object.fromEntries(new URL(there.url).searchParams)).toMatchObject({ city: '4000', utm_source: 'mcp' });
  });

  it('says that a city is not known, and still answers for the whole country', async () => {
    const { result, data } = await ask({ products: [product({ lead })], unknownCity: { known: ['חיפה'] } }, { city: 'אטלנטיס' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('No prices for a city by that name');
    expect(data.unknownCity.known).toEqual(['חיפה']);
  });

  it('answers for the whole country when the API does not take a city yet', async () => {
    const refusal = { error: { code: 'VALIDATION_ERROR', message: 'x' } };
    const { publicUrl } = await serve({
      'GET /mcp-public/products': ({ query }) =>
        query.has('city') ? { status: 422, body: refusal } : { body: { products: [product({})] } },
    });
    const args = { query: 'חלב', city: 'חיפה' };
    const { result } = await (await rawPost(publicUrl, 'tools/call', call('find_product_prices', args))).json();
    expect(result.structuredContent.products).toHaveLength(1);
    expect(textOf(result)).toContain('No prices for a city by that name');
  });

  it('answers the shelf prices of an API that gives no lead, or one it cannot read', async () => {
    const { data } = await ask({ products: [product({}), product({ lead: { price: 'x' } })] });
    expect(data.products.map((found: { prices: unknown[] }) => found.prices.length)).toEqual([1, 1]);
  });
});

describe('the page of an answer', () => {
  it.each([
    ['find_product_prices', { query: 'חלב' }],
    ['get_city_basket_prices', { city: 'שדרות' }],
    ['get_fresh_prices', { item: 'עגבניה' }],
  ])('%s says that an assistant sent the visitor, and nothing of what was asked', async (name, args) => {
    const { publicUrl } = await serve();
    const { result } = await (await rawPost(publicUrl, 'tools/call', call(name, args))).json();
    const data = result.structuredContent;
    const { url } = data.products?.[0] ?? data;
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual({ utm_source: 'mcp', utm_medium: 'assistant', utm_campaign: name });
    expect(textOf(result)).toContain(url);
  });
});

describe('failures', () => {
  it('offers the names Shukal knows for an unknown city', async () => {
    const details = { known: ['שדרות', 'אשקלון'] };
    const { publicUrl } = await serve({
      'GET /mcp-public/cities': () => ({ status: 404, body: { error: { code: 'UNKNOWN_CITY', message: 'x', details } } }),
    });
    const { result } = await (
      await rawPost(publicUrl, 'tools/call', call('get_city_basket_prices', { city: 'אטלנטיס' }))
    ).json();
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('אשקלון');
  });

  it('says prices are unavailable when Shukal is down, with no word of lists', async () => {
    const { publicUrl } = await serve({
      'GET /mcp-public/fresh': () => {
        throw new Error('down');
      },
    });
    const { result } = await (
      await rawPost(publicUrl, 'tools/call', call('get_fresh_prices', { item: 'עגבניה' }))
    ).json();
    expect(textOf(result)).toMatch(/^SHUKAL_UNAVAILABLE/u);
    expect(textOf(result)).not.toContain('get_list');
  });
});

describe('/mcp/public has its own limits', () => {
  const list = (url: URL, ip: string) => rawPost(url, 'tools/list', {}, from(ip));

  it('limits each address, and an address over its limit does not use up the total', async () => {
    const env = { ...ON, RATE_LIMIT_PUBLIC_PER_ADDRESS: '1', RATE_LIMIT_PUBLIC_TOTAL: '2' };
    const { publicUrl } = await serve(ROUTES, env);
    expect((await list(publicUrl, '192.0.2.1')).status).toBe(200);
    for (let again = 0; again < 3; again++) {
      const limited = await list(publicUrl, '192.0.2.1');
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    }
    expect((await list(publicUrl, '192.0.2.2')).status).toBe(200);
  });

  it('limits all addresses together, and neither limit is shared with /mcp', async () => {
    const env = { ...ON, RATE_LIMIT_PUBLIC_TOTAL: '2', RATE_LIMIT_PER_ADDRESS: '1' };
    const { url, publicUrl } = await serve(ROUTES, env);
    expect((await list(publicUrl, '192.0.2.1')).status).toBe(200);
    expect((await list(publicUrl, '192.0.2.2')).status).toBe(200);
    expect((await list(publicUrl, '192.0.2.3')).status).toBe(429);
    expect((await list(url, '192.0.2.1')).status).toBe(200);
    expect((await list(url, '192.0.2.1')).status).toBe(429);
  });
});

describe('/mcp is the same with the public path on', () => {
  it('lists the same tools and still challenges a call without a token', async () => {
    const { url } = await serve();
    const names = await toolNames(await rawPost(url, 'tools/list', {}));
    expect(names).toHaveLength(35);
    expect(names).not.toContain('find_product_prices');
    const refused = await rawPost(url, 'tools/call', call('list_lists'));
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toContain('resource_metadata=');
  });
});
