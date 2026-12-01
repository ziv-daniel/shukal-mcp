import { afterEach, describe, expect, it } from 'vitest';
import { toToolError } from '../src/errors.js';
import { ShukalApiError } from '../src/shukal-api.js';
import {
  connect, LIST_ID, NOTES, product, rawPost, SHORT_NAME, startServer, storedLine, strictList, textOf, TOKEN, UNIFIED_ID,
  unifiedConfig, unifiedStoredLine, type Route,
} from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

async function start(items: ReturnType<typeof storedLine>[], override: Record<string, Route> = {}) {
  const api = strictList(items);
  const catalogue: Route = () => ({ body: { products: [product('gtin:1', 'חלב')] } });
  const server = await startServer({ 'GET /v1/catalogue': catalogue, ...api.routes, ...override });
  close = server.close;
  const client = await connect(server.url, TOKEN);
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: { listId: LIST_ID, ...args } });
  const ref = async () => {
    const found = await client.callTool({ name: 'search_products', arguments: { query: 'חלב' } });
    return (found.structuredContent as { products: { productRef: string }[] }).products[0].productRef;
  };
  const remove = async (productIds: string[], retry: Record<string, unknown> = {}) => {
    const params = { name: 'remove_items', arguments: { listId: LIST_ID, productIds }, ...retry };
    const headers = { authorization: `Bearer ${TOKEN}` };
    const reply = await rawPost(server.url, 'tools/call', params, headers, { elicitation: { form: {} } });
    return (await reply.json()).result;
  };
  const accept = (requestState: string) => ({
    requestState,
    inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
  });
  const headers = () => server.api.calls.filter(c => c.method === 'PATCH').map(c => c.headers.get('x-kaniti-confirm-delete'));
  const patches = () => server.api.calls.filter(c => c.method === 'PATCH');
  return { api, call, ref, remove, accept, headers, patches };
}
const ids = (items: { productId?: unknown }[]) => items.map(item => item.productId);

describe('removing lines', () => {
  it('asks before removing the only line, then removes it with the header', async () => {
    const s = await start([storedLine('gtin:1')]);
    const asked = await s.remove(['gtin:1']);
    expect(asked.resultType).toBe('input_required');
    expect(s.headers()).toEqual([]);
    expect((await s.remove(['gtin:1'], s.accept(asked.requestState))).isError).toBeFalsy();
    expect(s.headers()).toEqual([LIST_ID]);
    expect(s.api.state.items).toEqual([]);
  });

  it('removes one line of two without asking and without the header', async () => {
    const s = await start([storedLine('gtin:1'), storedLine('gtin:2')]);
    expect((await s.remove(['gtin:1'])).isError).toBeFalsy();
    expect(s.headers()).toEqual([null]);
  });

  it('never sends the header for a list that changed after the person answered', async () => {
    const items = ['gtin:1', 'gtin:2', 'gtin:3'].map(id => storedLine(id));
    const s = await start(items, {
      [`PATCH /v1/lists/${LIST_ID}`]: () => {
        s.api.state.revision += 1;
        return { status: 409, body: { error: { code: 'LINE_CONFLICT', message: 'x' } } };
      },
    });
    const asked = await s.remove(['gtin:1', 'gtin:2']);
    const result = await s.remove(['gtin:1', 'gtin:2'], s.accept(asked.requestState));
    expect(JSON.stringify(result)).toContain('CONFIRMATION_STALE');
    expect(s.headers()).toEqual([LIST_ID]);
  });

  it('never removes a requested line that appeared after the decision not to ask', async () => {
    const items = ['gtin:1', 'gtin:3', 'gtin:4', 'gtin:5'].map(id => storedLine(id));
    const s = await start(items, {
      [`PATCH /v1/lists/${LIST_ID}`]: call => {
        if (s.api.state.revision > 3) return strictPatch(call);
        s.api.state.items.push(storedLine('gtin:2'));
        s.api.state.revision += 1;
        return { status: 409, body: { error: { code: 'LINE_CONFLICT', message: 'x' } } };
      },
    });
    const strictPatch = s.api.routes[`PATCH /v1/lists/${LIST_ID}`];
    await s.remove(['gtin:1', 'gtin:2']);
    expect(ids(s.api.state.items)).toEqual(['gtin:3', 'gtin:4', 'gtin:5', 'gtin:2']);
  });

  it('does not send the header when an unconfirmed single removal becomes the last line', async () => {
    const s = await start([storedLine('gtin:1'), storedLine('gtin:2')], {
      [`PATCH /v1/lists/${LIST_ID}`]: call => {
        if (s.api.state.revision > 3) return strictPatch(call);
        s.api.state.items.pop();
        s.api.state.revision += 1;
        return { status: 409, body: { error: { code: 'LINE_CONFLICT', message: 'x' } } };
      },
    });
    const strictPatch = s.api.routes[`PATCH /v1/lists/${LIST_ID}`];
    expect(JSON.stringify(await s.remove(['gtin:1']))).toContain('BULK_REMOVE_CONFIRMATION_REQUIRED');
    expect(s.headers()).toEqual([null, null]);
  });
});

describe('lines as Shukal returns them', () => {
  const rows = () => [storedLine('gtin:2'), unifiedStoredLine(), storedLine('gtin:3')];

  it.each(['gtin:2', UNIFIED_ID])('changes the quantity of %s on a list that holds an all-brands line', async id => {
    const s = await start(rows());
    expect(textOf(await s.call('set_item_quantity', { productId: id, quantity: 2 }))).not.toContain('VALIDATION_ERROR');
    expect(s.api.state.items.find(item => item.productId === id)?.quantity).toBe(2);
  });

  it('sends only the stored keys of an all-brands line, with packs equal to the quantity', async () => {
    const s = await start(rows());
    await s.call('set_item_quantity', { productId: UNIFIED_ID, quantity: 3 });
    expect(s.api.state.items[1].unified).toEqual({ ...unifiedConfig, packs: 3 });
  });

  it.each(['gtin:2', UNIFIED_ID])('removes %s', async id => {
    const s = await start(rows());
    expect((await s.remove([id])).isError).toBeFalsy();
    expect(ids(s.api.state.items)).not.toContain(id);
  });

  it('still reads a list whose all-brands line has an unexpected shape', async () => {
    const s = await start([storedLine('gtin:2'), storedLine(UNIFIED_ID, { unified: { conceptId: 1 } })]);
    expect((await s.call('get_list')).isError).toBeFalsy();
  });

  it('a plain line on a list without all-brands lines can be edited', async () => {
    const s = await start([storedLine('gtin:2')]);
    await s.call('set_item_quantity', { productId: 'gtin:2', quantity: 4 });
    expect(s.api.state.items[0].quantity).toBe(4);
  });

  it('adds a new product to a list that holds an all-brands line', async () => {
    const s = await start(rows());
    await s.call('add_items', { items: [{ productRef: await s.ref() }] });
    expect(ids(s.api.state.items)).toContain('gtin:1');
  });
});

describe('add_items', () => {
  it('joins the same product sent twice: quantities are added and both notes kept', async () => {
    const s = await start([storedLine('gtin:2')]);
    const productRef = await s.ref();
    const items = [{ productRef, quantity: 2, note: NOTES.first }, { productRef, quantity: 3, note: NOTES.second }];
    await s.call('add_items', { items });
    expect(s.api.state.items[1]).toMatchObject({ quantity: 5, note: `${NOTES.first}; ${NOTES.second}` });
  });

  it.each([
    ['sets a note on an existing line without one', undefined, NOTES.first, NOTES.first],
    ['keeps the note of an existing line when none is sent', NOTES.second, undefined, NOTES.second],
  ])('%s', async (_name, before, sent, after) => {
    const s = await start([storedLine('gtin:1', { note: before })]);
    await s.call('add_items', { items: [{ productRef: await s.ref(), note: sent }] });
    expect(s.api.state.items[0]).toMatchObject({ quantity: 2, note: after });
  });

  it('never replaces an existing note: the quantity grows and the result says the new note was not saved', async () => {
    const s = await start([storedLine('gtin:1', { note: NOTES.second })]);
    const result = await s.call('add_items', { items: [{ productRef: await s.ref(), note: NOTES.first }] });
    expect(s.api.state.items[0]).toMatchObject({ quantity: 2, note: NOTES.second });
    expect(textOf(result)).toContain('was not saved');
  });

  it('refuses before any save when the joined notes pass 500 characters', async () => {
    const s = await start([storedLine('gtin:2')]);
    const productRef = await s.ref();
    const items = [{ productRef, note: 'א'.repeat(300) }, { productRef, note: 'ב'.repeat(300) }];
    const result = await s.call('add_items', { items });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('500');
    expect(s.patches()).toEqual([]);
  });

  it.each([
    ['an existing line', [storedLine('gtin:1', { quantity: 90 })], [{ quantity: 20 }]],
    ['one product sent twice', [storedLine('gtin:2')], [{ quantity: 60 }, { quantity: 60 }]],
  ])('refuses before any save when the quantity of %s passes the limit', async (_name, rows, sent) => {
    const s = await start(rows);
    const productRef = await s.ref();
    const result = await s.call('add_items', { items: sent.map(item => ({ productRef, ...item })) });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('QUANTITY_TOO_HIGH');
    expect(s.patches()).toEqual([]);
    expect(s.api.state.items[0].quantity).toBe(rows[0].quantity);
  });
});

describe('a line whose unified has an unexpected shape', () => {
  const bad = () => storedLine(UNIFIED_ID, { unified: { conceptId: 1 } });
  const others = () => [storedLine('gtin:2'), storedLine('gtin:3')];

  it('is refused on set_item_quantity and nothing changes', async () => {
    const s = await start([others()[0], bad(), others()[1]]);
    const before = structuredClone(s.api.state.items);
    const result = await s.call('set_item_quantity', { productId: UNIFIED_ID, quantity: 3 });
    expect(result.isError).toBe(true);
    expect(s.api.state.items).toEqual(before);
  });

  it('removes only that line on remove_items and nothing else changes', async () => {
    const s = await start([others()[0], bad(), others()[1]]);
    const before = structuredClone(s.api.state.items);
    expect((await s.remove([UNIFIED_ID])).isError).toBeFalsy();
    expect(s.api.state.items).toEqual([before[0], before[2]]);
  });
});

describe('list names', () => {
  it.each(['create_list', 'rename_list'])('%s refuses a name under 3 characters before calling Shukal', async name => {
    const s = await start([]);
    expect(textOf(await s.call(name, { name: ` ${SHORT_NAME} ` }))).toContain('Input validation error');
  });
});

it('REVISION_CONFLICT guidance never invites repeating a comparison or a deletion', () => {
  const text = textOf(toToolError(new ShukalApiError(409, 'REVISION_CONFLICT', '', undefined, null)));
  expect(text).toContain('Never repeat a comparison or a deletion');
});
