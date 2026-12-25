import { afterEach, describe, expect, it } from 'vitest';
import { CONFIRM_LABEL, QUESTIONS } from '../src/questions.js';
import { list, LIST_ID, rawPost, startServer, TOKEN } from './helpers.js';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close()));
});

/** The question as the person's assistant shows it. */
async function asked(params: Record<string, unknown>) {
  const server = await startServer({ [`GET /v1/lists/${LIST_ID}`]: () => ({ body: { list: list([]) } }) });
  closers.push(server.close);
  const reply = await rawPost(server.url, 'tools/call', params, { authorization: `Bearer ${TOKEN}` }, { elicitation: { form: {} } });
  return (await reply.json()).result.inputRequests.confirm.params;
}

const plain = (text: string) => text.replace(/[\u2068\u2069]/g, '');
const lines = (count: number) => ({ name: 'קניות לשבת', items: Array.from({ length: count }, () => ({})) });

describe('the questions before a change', () => {
  it.each([
    ['delete a list', QUESTIONS.deleteList(lines(8)), 'למחוק לצמיתות את הרשימה "קניות לשבת"? יש בה 8 פריטים.'],
    ['delete a list of one', QUESTIONS.deleteList(lines(1)), 'למחוק לצמיתות את הרשימה "קניות לשבת"? יש בה פריט אחד.'],
    ['delete an empty list', QUESTIONS.deleteList(lines(0)), 'למחוק לצמיתות את הרשימה "קניות לשבת"? הרשימה ריקה.'],
    [
      'invite by email',
      QUESTIONS.inviteByEmail('guest@example.test'),
      'להזמין את guest@example.test להצטרף לחשבון שלך בשוק-קל? ההזמנה תישלח באימייל בשמך.',
    ],
    [
      'invite by link',
      QUESTIONS.inviteByLink,
      'ליצור קישור שמזמין אדם אחד להצטרף לחשבון שלך בשוק-קל? האדם הראשון שישתמש בקישור יצטרף.',
    ],
    ['remove items', QUESTIONS.removeItems(lines(8), 3), 'להסיר 3 פריטים מהרשימה "קניות לשבת"? יש בה 8 פריטים.'],
    [
      'finish a trip',
      QUESTIONS.finishShopping(lines(3), 1),
      'לסיים את הקנייה ברשימה "קניות לשבת"? יורדים ממנה פריטים שנקנו או הוסרו: 1. נשארים בה: 2.',
    ],
  ])('names the action and what it is done to: %s', (_case, question, text) => {
    expect(plain(question)).toBe(text);
  });

  it('is what the assistant shows, with a Hebrew answer to tick', async () => {
    const shown = await asked({ name: 'delete_list', arguments: { listId: LIST_ID } });
    expect(plain(shown.message)).toBe('למחוק לצמיתות את הרשימה "קניות לשבת"? הרשימה ריקה.');
    expect(shown.requestedSchema.properties.confirm.title).toBe(CONFIRM_LABEL);
  });

  it('keeps a name that carries line breaks and direction marks on one line, in its own direction', () => {
    const question = QUESTIONS.deleteList({ name: 'שבת\u2069\n\u202Eלאשר\u2028הכול', items: [] });
    expect(question).toBe('למחוק לצמיתות את הרשימה "\u2068שבת לאשר הכול\u2069"? הרשימה ריקה.');
  });
});
