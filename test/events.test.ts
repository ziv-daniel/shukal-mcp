import { afterEach, describe, expect, it } from 'vitest';
import { connect, LIST_CHANGES, LIST_ID, NEXT_CURSOR, rawPost, startServer, textOf, TOKEN, type Route } from './helpers.js';

const EXTENSION = 'io.modelcontextprotocol/events';
const auth = { authorization: `Bearer ${TOKEN}` };
const capabilities = { extensions: { [EXTENSION]: {} } };
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function serve(route: Route = () => ({ body: LIST_CHANGES })) {
  const server = await startServer({ 'GET /v1/list-changes': route });
  closers.push(server.close);
  const poll = async (name: string, params: Record<string, unknown> = {}) =>
    (await rawPost(server.url, 'events/poll', { name, arguments: {}, ...params }, auth, capabilities)).json();
  return { ...server, poll };
}

describe('MCP Events (SEP-3415)', () => {
  it('advertises the extension and offers both events by poll only, to a caller with a token', async () => {
    const { url } = await serve();
    const signedIn = (await connect(url, TOKEN)).getDiscoverResult()?.capabilities.extensions;
    expect(signedIn).toHaveProperty([EXTENSION]);
    expect((await connect(url)).getDiscoverResult()?.capabilities.extensions ?? {}).not.toHaveProperty([EXTENSION]);
    const { result } = await (await rawPost(url, 'events/list', {}, auth, capabilities)).json();
    const offered = result.events.map((event: { name: string; delivery: string[] }) => [event.name, event.delivery]);
    expect(offered).toEqual([
      ['list.changed', ['poll']],
      ['list.shared', ['poll']],
    ]);
  });

  it('starts from now without a cursor, and sends nothing old', async () => {
    const { api, poll } = await serve(() => ({ body: { ...LIST_CHANGES, events: [] } }));
    const { result } = await poll('list.changed');
    expect(result).toMatchObject({ events: [], cursor: NEXT_CURSOR });
    expect(api.calls.map(call => call.query.get('cursor'))).toEqual(['latest']);
  });

  it('sends each event type its own events after a cursor, with counts only', async () => {
    const { api, poll } = await serve();
    const changed = (await poll('list.changed', { cursor: 'c1', maxEvents: 5 })).result;
    expect(changed.events.map((event: { data: unknown }) => event.data)).toEqual([
      { listId: LIST_ID, added: 3, removed: 1, bought: 0 },
    ]);
    expect(changed).toMatchObject({ cursor: NEXT_CURSOR, hasMore: false });
    const shared = (await poll('list.shared', { cursor: 'c1' })).result;
    expect(shared.events.map((event: { data: unknown }) => event.data)).toEqual([{ listId: LIST_ID }]);
    expect(api.calls.map(call => [call.query.get('cursor'), call.query.get('limit')])).toEqual([
      ['c1', '5'],
      ['c1', '100'],
    ]);
    expect(api.calls[0].headers.get('authorization')).toBe(auth.authorization);
  });

  it.each([
    [422, 'VALIDATION_ERROR'],
    [401, 'INVALID_TOKEN'],
    [429, 'RATE_LIMITED'],
  ])('answers an error, never the token, when Shukal refuses with %i', async (status, code) => {
    const { poll } = await serve(() => ({ status, body: { error: { code, message: 'x' } } }));
    const answer = await poll('list.changed', { cursor: 'c1' });
    expect(answer.error.code).toBeLessThan(0);
    expect(answer.error.code).not.toBe(-32603);
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
  });
});

describe('list_shared_changes', () => {
  it('returns what is kept, then only what is new, for a client without events', async () => {
    const { url, api } = await serve();
    const client = await connect(url, TOKEN);
    const first = await client.callTool({ name: 'list_shared_changes', arguments: {} });
    expect(first.structuredContent).toMatchObject({ events: [{ type: 'list.shared' }, { added: 3 }], cursor: NEXT_CURSOR });
    await client.callTool({ name: 'list_shared_changes', arguments: { cursor: NEXT_CURSOR } });
    expect(api.calls.map(call => call.query.get('cursor'))).toEqual([null, NEXT_CURSOR]);
  });

  it('says when changes are missing or waiting', async () => {
    const { url } = await serve(() => ({ body: { ...LIST_CHANGES, hasMore: true, truncated: true } }));
    const client = await connect(url, TOKEN);
    const text = textOf(await client.callTool({ name: 'list_shared_changes', arguments: { cursor: 'old' } }));
    expect(text).toContain('call again with the cursor');
    expect(text).toContain('some changes are missing');
  });
});
