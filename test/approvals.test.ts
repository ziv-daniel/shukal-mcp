import { afterEach, describe, expect, it } from 'vitest';
import { CLIENT_IP_HEADER } from '../src/http.js';
import { FORWARD_SECRET_HEADER } from '../src/shukal-api.js';
import { dataOf, list, LIST_ID, rawPost, startServer, TOKEN, type Call, type Reply, type Route } from './helpers.js';

const ASSISTANT = `soat_${'A'.repeat(43)}`;
const SECRET = 'synthetic-forward-secret-'.repeat(2);
const EMAIL = 'guest@example.test';
const LINK = 'https://shukal.test/join#synthetic';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close()));
});

const refusal = (status: number, code: string, details?: unknown): Reply => ({ status, body: { error: { code, message: 'x', details } } });

/** Shukal's rule: the secret and an id it has not seen, or 422 and nothing changes. */
function approvedOnly(done: Reply): Route {
  const spent = new Set<string>();
  return ({ headers }: Call) => {
    const id = headers.get('x-shukal-approval');
    if (headers.get(FORWARD_SECRET_HEADER) !== SECRET || !id || spent.has(id)) return refusal(422, 'CONFIRMATION_REQUIRED');
    spent.add(id);
    return done;
  };
}

async function assistant(routes: Record<string, Route>, token = ASSISTANT) {
  const server = await startServer(routes, { SHUKAL_FORWARD_SECRET: SECRET });
  closers.push(server.close);
  const headers = { authorization: `Bearer ${token}`, [FORWARD_SECRET_HEADER]: SECRET, [CLIENT_IP_HEADER]: '203.0.113.7' };
  const send = async (params: Record<string, unknown>, capabilities: Record<string, unknown> = { elicitation: { form: {} } }) =>
    (await (await rawPost(server.url, 'tools/call', params, headers, capabilities)).json()).result;
  const accept = (params: Record<string, unknown>, requestState: string) =>
    send({ ...params, requestState, inputResponses: { confirm: { action: 'accept', content: { confirm: true } } } });
  const approvals = () => server.api.calls.map(call => call.headers.get('x-shukal-approval')).filter(id => id !== null);
  return { send, accept, approvals, calls: server.api.calls };
}

const invite = (args: Record<string, unknown> = { email: EMAIL }) => ({ name: 'invite_person', arguments: args });
const inviteRoutes = () => ({
  'POST /v1/people/invite': approvedOnly({ status: 202, body: { message: 'sent' } }),
  'POST /v1/people/link': approvedOnly({ status: 201, body: { id: LIST_ID, url: LINK, expiresAt: '2026-12-25T12:00:00.000Z' } }),
});

describe('invite_person', () => {
  it('asks about the exact address, and sends the approval only after the person accepted', async () => {
    const server = await assistant(inviteRoutes());
    const first = await server.send(invite({ email: 'Guest@Example.test' }));
    expect(first.resultType).toBe('input_required');
    expect(first.inputRequests.confirm.params.message).toContain(EMAIL);
    expect(server.approvals()).toEqual([]);
    const done = await server.accept(invite(), first.requestState);
    expect(dataOf(done)).toEqual({ email: EMAIL });
    expect(server.approvals()).toHaveLength(1);
    expect(server.calls.at(-1)?.body).toEqual({ email: EMAIL });
  });

  it('never invites twice on one answer', async () => {
    const server = await assistant(inviteRoutes());
    const { requestState } = await server.send(invite());
    await server.accept(invite(), requestState);
    const replay = await server.accept(invite(), requestState);
    expect(JSON.stringify(replay)).toContain('CONFIRMATION_REQUIRED');
    expect(new Set(server.approvals()).size).toBe(1);
  });

  it('asks again when the answer was about another address', async () => {
    const server = await assistant(inviteRoutes());
    const { requestState } = await server.send(invite());
    const other = await server.accept(invite({ email: 'someone-else@example.test' }), requestState);
    expect(other.resultType).toBe('input_required');
    expect(server.approvals()).toEqual([]);
  });

  it('makes a link for the user to send, and shares no list with it', async () => {
    const server = await assistant(inviteRoutes());
    const { requestState } = await server.send(invite({}));
    const done = await server.accept(invite({}), requestState);
    expect(dataOf(done)).toEqual({ url: LINK });
    expect(server.calls.at(-1)?.body).toEqual({ shareListId: null });
  });

  it.each([
    ['a permission the user did not give', refusal(403, 'INSUFFICIENT_SCOPE', { missing: ['invite'] }), 'invite people'],
    ['an account that is full', refusal(409, 'HOUSEHOLD_LIMIT'), 'two people'],
  ])('tells of %s without asking anyone', async (_case, answer, said) => {
    const server = await assistant({ 'POST /v1/people/invite': () => answer });
    const result = await server.send(invite());
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain(said);
  });

  it('is refused to a personal access key, and to a client that cannot ask', async () => {
    const key = await assistant(inviteRoutes(), TOKEN);
    expect(JSON.stringify(await key.send(invite()))).toContain('PAT_NOT_ALLOWED');
    const mute = await assistant(inviteRoutes());
    expect(JSON.stringify(await mute.send(invite(), {}))).toContain('CONFIRMATION_UNAVAILABLE');
    expect([...key.calls, ...mute.calls].filter(call => call.method === 'POST')).toEqual([]);
  });
});

describe('delete_list by an assistant', () => {
  const remove = { name: 'delete_list', arguments: { listId: LIST_ID } };
  const listRoute = { [`GET /v1/lists/${LIST_ID}`]: () => ({ body: { list: list([]) } }) };

  it('deletes on the approval of the person', async () => {
    const server = await assistant({ ...listRoute, [`DELETE /v1/lists/${LIST_ID}`]: approvedOnly({ body: { ok: true } }) });
    const { requestState } = await server.send(remove);
    expect(server.approvals()).toEqual([]);
    expect(dataOf(await server.accept(remove, requestState))).toEqual({ deleted: true, listId: LIST_ID });
    expect(server.approvals()).toHaveLength(1);
  });

  it('sends the user to connect again when the connection is older than the choice', async () => {
    const server = await assistant({ ...listRoute, [`DELETE /v1/lists/${LIST_ID}`]: () => refusal(403, 'APPROVE_AGAIN') });
    const result = await server.send(remove);
    expect([result.isError, JSON.stringify(result)]).toEqual([true, expect.stringContaining('connect Shukal again')]);
  });
});
