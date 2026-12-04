import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIRMATION_TTL_MS } from '../src/confirm.js';
import { line, list, LIST_ID, rawPost, startServer, TOKEN, type Route } from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await close?.();
  close = undefined;
});

const NAME = 'קניות לשבת';
const IDS = ['p-aaa', 'p-bbb', 'p-ccc'];
const ELICIT = { elicitation: { form: {} } };
const accept = { inputResponses: { confirm: { action: 'accept', content: { confirm: true } } } };

async function setup(routes: Record<string, Route>) {
  const server = await startServer(routes);
  close = server.close;
  const lines: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void lines.push(args.join(' ')));
  const send = async (params: Record<string, unknown>, caps: Record<string, unknown> = ELICIT) =>
    (await (await rawPost(server.url, 'tools/call', params, { authorization: `Bearer ${TOKEN}` }, caps)).json()).result;
  const logged = () => lines.filter(l => l.startsWith('shukal-mcp confirm'));
  return { send, logged };
}

const del = { name: 'delete_list', arguments: { listId: LIST_ID } };
const deleteRoutes = (revision: () => number = () => 3): Record<string, Route> => ({
  [`GET /v1/lists/${LIST_ID}`]: () => ({ body: { list: list([], { revision: revision() }) } }),
  [`DELETE /v1/lists/${LIST_ID}`]: () => ({ body: { ok: true } }),
});

/** No secret or identifier may reach the log line. */
function expectClean(lines: string[]) {
  const all = lines.join('\n');
  for (const secret of [TOKEN, LIST_ID, NAME, ...IDS, 'c|', '.']) expect(all).not.toContain(secret);
}

describe('confirmation diagnostics (stderr)', () => {
  it('logs the capability shape on a first call, and no_capability for a client that cannot ask', async () => {
    const s = await setup(deleteRoutes());
    await s.send(del);
    await s.send(del, {});
    expect(s.logged()).toEqual([
      'shukal-mcp confirm tool=delete_list first_call elicitation=meta requestState=0 inputResponses=0',
      'shukal-mcp confirm tool=delete_list first_call elicitation=none requestState=0 inputResponses=0',
      'shukal-mcp confirm tool=delete_list reason=no_capability requestState=0 inputResponses=0',
    ]);
    expectClean(s.logged());
  });

  it('logs reask_bad_signature, missing_inputResponses and declined', async () => {
    const s = await setup(deleteRoutes());
    const first = await s.send(del);
    await s.send({ ...del, ...accept, requestState: 'forged.state' });
    await s.send({ ...del, requestState: first.requestState });
    await s.send({ ...del, requestState: first.requestState, inputResponses: { confirm: { action: 'decline' } } });
    expect(s.logged().slice(1)).toEqual([
      'shukal-mcp confirm tool=delete_list reason=reask_bad_signature requestState=1 inputResponses=1',
      'shukal-mcp confirm tool=delete_list reason=missing_inputResponses requestState=1 inputResponses=0',
      'shukal-mcp confirm tool=delete_list reason=declined requestState=1 inputResponses=1',
    ]);
    expectClean(s.logged());
  });

  it('logs reask_wrong_action when the list moved on, and reask_expired after the time limit', async () => {
    let revision = 3;
    const s = await setup(deleteRoutes(() => revision));
    const first = await s.send(del);
    revision = 4;
    await s.send({ ...del, ...accept, requestState: first.requestState });
    revision = 3;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + CONFIRMATION_TTL_MS + 1_000);
    await s.send({ ...del, ...accept, requestState: first.requestState });
    expect(s.logged().slice(1)).toEqual([
      'shukal-mcp confirm tool=delete_list reason=reask_wrong_action requestState=1 inputResponses=1',
      'shukal-mcp confirm tool=delete_list reason=reask_expired requestState=1 inputResponses=1',
    ]);
    expectClean(s.logged());
  });

  it('logs revision_moved when the list changes between the check and the save', async () => {
    let reads = 0;
    const s = await setup({
      [`GET /v1/lists/${LIST_ID}`]: () => ({
        body: { list: list(IDS.map(id => line(id)), { revision: ++reads > 2 ? 4 : 3 }) },
      }),
      [`PATCH /v1/lists/${LIST_ID}`]: () => ({ body: { list: list([]) } }),
    });
    const params = { name: 'remove_items', arguments: { listId: LIST_ID, productIds: IDS.slice(0, 2) } };
    const first = await s.send(params);
    await s.send({ ...params, ...accept, requestState: first.requestState });
    expect(s.logged().slice(1)).toEqual([
      'shukal-mcp confirm tool=remove_items reason=revision_moved requestState=1 inputResponses=1',
    ]);
    expectClean(s.logged());
  });
});
