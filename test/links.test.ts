import { afterEach, describe, expect, it } from 'vitest';
import { siteLinks, withLink } from '../src/links.js';
import { connect, dataOf, LIST_ID, list, product, startServer, storedLine, TOKEN, type Route } from './helpers.js';

const SITE = 'https://shukal.test';
const PAGE = '/p/canon-0123456789abcdef0123456789abcdef';
const listLink = (tool: string, route = `#/lists/${LIST_ID}`) =>
  `${SITE}/?auth=login&utm_source=mcp&utm_medium=assistant&utm_campaign=${tool}${route}`;
const pageLink = (tool: string) => `${SITE}${PAGE}?utm_source=mcp&utm_medium=assistant&utm_campaign=${tool}`;

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

async function call(routes: Record<string, Route>, name: string, args = {}, env = { AUTHORIZATION_SERVER_URL: SITE }) {
  const server = await startServer(routes, env as Record<string, string>);
  close = server.close;
  const client = await connect(server.url, TOKEN);
  const result = await client.callTool({ name, arguments: args });
  return { result, data: dataOf(result) };
}
const readsList = { [`GET /v1/lists/${LIST_ID}`]: () => ({ body: { list: list([storedLine('p1')]) } }) };

describe('the link of an answer', () => {
  it('opens the list, holds only its id, and stands in the text and the data alike', async () => {
    const { result, data } = await call(readsList, 'get_list', { listId: LIST_ID });
    expect(data.viewOnShukal).toBe(listLink('get_list'));
    const [summary, json] = (result.content as { text: string }[])[0].text.split('\n');
    expect(summary).toContain('קניות לשבת');
    expect(JSON.parse(json)).toEqual(result.structuredContent);
    expect(data.viewOnShukal).not.toContain(encodeURIComponent('קניות'));
    expect(data.viewOnShukal).not.toContain(TOKEN);
  });

  it('names the new list, and the overview for an answer about every list', async () => {
    const created = await call({ 'POST /v1/lists': () => ({ body: { list: list() } }) }, 'create_list', { name: 'שבת' });
    expect(created.data.viewOnShukal).toBe(listLink('create_list'));
    await close!();
    const all = await call({ 'GET /v1/lists': () => ({ body: { lists: [list()] } }) }, 'list_lists');
    expect(all.data.viewOnShukal).toBe(listLink('list_lists', '#/lists'));
  });

  it('opens the public page of each product that has one', async () => {
    const products = [{ ...product('p1', 'חלב'), page: PAGE }, product('p2', 'גבינה')];
    const found = await call({ 'GET /v1/catalogue': () => ({ body: { products } }) }, 'search_products', { query: 'חלב' });
    expect(found.data.products.map((one: any) => one.viewOnShukal)).toEqual([pageLink('search_products'), undefined]);
    await close!();
    const browsed = await call(
      { 'GET /v1/catalogue/browse': () => ({ body: { products, nextCursor: null } }) },
      'browse_department',
      { department: 'dairy' },
    );
    expect(browsed.data.products[0].viewOnShukal).toBe(pageLink('browse_department'));
  });

  it('opens the page of the product whose price was checked', async () => {
    const body = {
      product: { ...product('p1', 'חלב'), page: PAGE },
      inactive: false,
      area: { label: 'חיפה', radiusKm: 5 },
      stores: [],
      history: { days: 0, series: [] },
    };
    const { data } = await call({ 'GET /v1/products/p1/prices': () => ({ body }) }, 'check_product_price', { productId: 'p1' });
    expect(data.viewOnShukal).toBe(pageLink('check_product_price'));
  });

  it('adds no second address to an answer that is a link for another person', async () => {
    const url = `${SITE}/s#synthetic`;
    const { data } = await call(
      { [`POST /v1/lists/${LIST_ID}/sharing/link`]: () => ({ body: { url } }) },
      'share_list',
      { listId: LIST_ID },
    );
    expect(data).toEqual({ listId: LIST_ID, url });
  });

  it('is absent from an error, and without the address of the site', async () => {
    const refused = await call({}, 'get_list', { listId: LIST_ID });
    expect([refused.result.isError, JSON.stringify(refused.result)]).toEqual([true, expect.not.stringContaining('viewOnShukal')]);
    await close!();
    const { data } = await call(readsList, 'get_list', { listId: LIST_ID }, {} as never);
    expect(data).not.toHaveProperty('viewOnShukal');
  });

  it('names the assistant Shukal says the token belongs to, and no name that is not a web host', async () => {
    const OAUTH = `soat_${'A'.repeat(43)}`;
    const sourceFor = async (client?: string) => {
      const headers = client === undefined ? undefined : { 'x-shukal-client': client };
      const server = await startServer({ 'GET /v1/entitlements': () => ({ body: {}, headers }), ...readsList }, { AUTHORIZATION_SERVER_URL: SITE });
      const answer = await (await connect(server.url, OAUTH)).callTool({ name: 'get_list', arguments: { listId: LIST_ID } });
      await server.close();
      return new URL(dataOf(answer).viewOnShukal).searchParams.get('utm_source');
    };
    expect(await sourceFor('chatgpt.com')).toBe('chatgpt.com');
    expect(await sourceFor('agent.meta.ai')).toBe('agent.meta.ai');
    for (const unknown of [undefined, 'localhost', '127.0.0.1:33418', 'evil.test/?x', 'x'.repeat(90) + '.com'])
      expect(await sourceFor(unknown)).toBe('mcp');
  });

  it('follows no path but a product page', () => {
    const links = siteLinks(SITE)!;
    for (const path of ['//evil.test/p/x', 'https://evil.test/p/x', '/p/../oauth/authorize', '/lists', undefined])
      expect(links.page('search_products', path)).toBeUndefined();
  });

  it('leaves an answer of a tool with no screen as it is', () => {
    const answer = { content: [{ type: 'text' as const, text: 'x\n{}' }], structuredContent: {} };
    expect(withLink(siteLinks(SITE), 'find_substitutes', { storeId: 's', productId: 'p' }, answer)).toBe(answer);
  });
});
