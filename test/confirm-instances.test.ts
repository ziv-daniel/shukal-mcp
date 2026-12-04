import { afterEach, describe, expect, it } from 'vitest';
import { list, LIST_ID, rawPost, startServer, TOKEN, type Route } from './helpers.js';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close()));
});

const routes: Record<string, Route> = {
  [`GET /v1/lists/${LIST_ID}`]: () => ({ body: { list: list([]) } }),
  [`DELETE /v1/lists/${LIST_ID}`]: () => ({ body: { ok: true } }),
};
const params = { name: 'delete_list', arguments: { listId: LIST_ID } };
const ELICIT = { elicitation: { form: {} } };

/** PRODUCT_REF_SECRET is unset in production, so each process (replica, restart) has its own random secret. */
async function instance() {
  const server = await startServer(routes);
  closers.push(server.close);
  const send = async (extra: Record<string, unknown>, token = TOKEN) =>
    (await (await rawPost(server.url, 'tools/call', { ...params, ...extra }, { authorization: `Bearer ${token}` }, ELICIT)).json())
      .result;
  return { send, calls: server.api.calls };
}
const accept = { inputResponses: { confirm: { action: 'accept', content: { confirm: true } } } };

describe('confirmation across server processes', () => {
  it('an answer reaching another process (replica or restart) of the same user still deletes', async () => {
    const a = await instance();
    const b = await instance();
    const first = await a.send({});
    expect(first.resultType).toBe('input_required');
    const done = await b.send({ ...accept, requestState: first.requestState });
    expect(JSON.stringify(done)).not.toContain('CONFIRMATION_STALE');
    expect(b.calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
  });

  it('a confirmation minted for one user is re-asked, never acted on, for another', async () => {
    const a = await instance();
    const first = await a.send({});
    const other = await a.send({ ...accept, requestState: first.requestState }, `spat_${'U'.repeat(43)}`);
    expect(other.resultType).toBe('input_required');
    expect(a.calls.filter(c => c.method === 'DELETE')).toHaveLength(0);
  });
});
