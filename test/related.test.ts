import { afterEach, describe, expect, it } from 'vitest';
import { CLIENT_IP_HEADER } from '../src/http.js';
import { Suggestions, withRelated } from '../src/related.js';
import { FORWARD_SECRET_HEADER } from '../src/shukal-api.js';
import { ANNOTATIONS } from '../src/tools.js';
import { connect, LIST_ID, list, line, startServer, TOKEN } from './helpers.js';

const answer = (data: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: `x\n${JSON.stringify(data)}` }], structuredContent: data });
const next = (tool: string, data = {}) => withRelated(tool, answer(data)).related?.tool;
const SECRET = 'synthetic-forward-secret-of-32-characters';
const reads = { [`GET /v1/lists/${LIST_ID}`]: () => ({ body: { list: list([line('p1')]) } }), 'GET /v1/entitlements': () => ({ body: { comparisons: null } }) };

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

describe('the related feature', () => {
  it('names one existing tool for every tool but the guide, never the tool itself', () => {
    for (const tool of Object.keys(ANNOTATIONS)) {
      const related = next(tool);
      if (tool === 'get_usage_guide') expect(related).toBeUndefined();
      else expect(Object.keys(ANNOTATIONS).filter(name => name !== tool)).toContain(related);
    }
  });

  it('fits what the answer holds', () => {
    expect(next('get_list', { items: [{}], canCompare: true })).toBe('compare_prices');
    expect(next('get_list', { items: [], canCompare: true })).toBe('list_recent_items');
    expect(next('list_lists', { lists: [{ shared: true }] })).toBe('list_shared_changes');
    expect(next('list_lists', { lists: [{ shared: false }] })).toBe('get_list_recommendation');
    expect(next('compare_prices', { partial: [{}] })).toBe('find_substitutes');
    expect(next('compare_prices', { partial: [] })).not.toBe('find_substitutes');
    expect(next('mark_items', { items: [{ completed: true }] })).toBe('finish_shopping');
  });

  it('is in no error', () => {
    const error = { isError: true, content: [{ type: 'text' as const, text: 'X' }] };
    expect(withRelated('get_list', error)).toEqual({ result: error });
  });
});

describe('the features named to a connection', () => {
  const related = { id: '1', tool: 'compare_prices', feature: 'x' };

  it('are told once as named, and once as followed by their own tool, whatever came between', () => {
    const suggestions = new Suggestions();
    const [one, other] = [suggestions.of('a')!, suggestions.of('b')!];
    one.remember(related);
    one.remember({ ...related, id: '2', tool: 'share_list' });
    expect([other.named(), other.followed('compare_prices')]).toEqual([undefined, undefined]);
    expect([one.named()?.id, one.named()]).toEqual(['2', undefined]);
    expect([one.followed('get_quota'), one.followed('compare_prices'), one.followed('compare_prices')]).toEqual([undefined, '1', undefined]);
    expect(suggestions.of(undefined)).toBeUndefined();
  });

  it('are followed for half an hour', () => {
    let now = 0;
    const one = new Suggestions(() => now).of('a')!;
    one.remember(related);
    now = 30 * 60_000 + 1;
    expect(one.followed('compare_prices')).toBeUndefined();
  });

  it('reach Shukal with the call that follows, past the guide and the quota, only beside the secret', async () => {
    const server = await startServer(reads, { SHUKAL_FORWARD_SECRET: SECRET, AUTHORIZATION_SERVER_URL: 'https://shukal.test' });
    close = server.close;
    const proxy = { [FORWARD_SECRET_HEADER]: SECRET, [CLIENT_IP_HEADER]: '203.0.113.7' };
    const client = await connect(server.url, TOKEN, proxy);
    const { structuredContent } = await client.callTool({ name: 'get_list', arguments: { listId: LIST_ID } });
    const { relatedFeature, viewOnShukal } = structuredContent as any;
    expect([relatedFeature.tool, typeof relatedFeature.feature, typeof viewOnShukal]).toEqual(['compare_prices', 'string', 'string']);
    // Sends no request, so nothing is lost with it.
    await client.callTool({ name: 'get_usage_guide', arguments: {} });
    await client.callTool({ name: 'get_quota', arguments: {} });
    await client.callTool({ name: 'compare_prices', arguments: { listId: LIST_ID, confirmQuotaUse: true } });
    const sent = server.api.calls.map(call =>
      ['x-shukal-tool', 'x-shukal-suggestion', 'x-shukal-followed'].map(name => call.headers.get(name)),
    );
    expect(sent.slice(0, 2)).toEqual([['get_list', null, null], ['get_quota', `${relatedFeature.id} compare_prices`, null]]);
    const compared = sent.slice(2);
    expect(compared.every(([tool]) => tool === 'compare_prices')).toBe(true);
    expect(compared.flatMap(([, , followed]) => followed ?? [])).toEqual([relatedFeature.id]);
    await close();
    const bare = await startServer(reads);
    close = bare.close;
    await (await connect(bare.url, TOKEN)).callTool({ name: 'get_list', arguments: { listId: LIST_ID } });
    expect(bare.api.calls.map(call => call.headers.get('x-shukal-tool'))).toEqual([null]);
  });
});
