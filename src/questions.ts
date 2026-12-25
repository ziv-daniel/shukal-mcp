/**
 * The questions the person answers in their AI assistant before a change that needs their word. Shukal is in Hebrew, so
 * they are too, whatever language the chat is in; each names the action and what it is done to. Tool answers and
 * guidance are for the model and stay in English.
 */

/**
 * Keeps a name or an address in its own direction inside a Hebrew sentence, on one line. Other people can name a shared
 * list, so line breaks and direction marks in it are dropped: they could make the question read as another one.
 */
const isolate = (text: string) => `\u2068${text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]+/gu, ' ').trim()}\u2069`;
const named = (list: { name: string }) => `"${isolate(list.name)}"`;
const items = (count: number) => (count === 1 ? 'פריט אחד' : `${count} פריטים`);

export const CONFIRM_LABEL = 'כן, לאשר';

export const QUESTIONS = {
  deleteList: (list: { name: string; items: readonly unknown[] }) =>
    `למחוק לצמיתות את הרשימה ${named(list)}? ${list.items.length === 0 ? 'הרשימה ריקה.' : `יש בה ${items(list.items.length)}.`}`,
  inviteByEmail: (email: string) =>
    `להזמין את ${isolate(email)} להצטרף לחשבון שלך בשוק-קל? ההזמנה תישלח באימייל בשמך.`,
  inviteByLink: 'ליצור קישור שמזמין אדם אחד להצטרף לחשבון שלך בשוק-קל? האדם הראשון שישתמש בקישור יצטרף.',
  removeItems: (list: { name: string; items: readonly unknown[] }, removing: number) =>
    `להסיר ${items(removing)} מהרשימה ${named(list)}? יש בה ${items(list.items.length)}.`,
  finishShopping: (list: { name: string; items: readonly unknown[] }, leaving: number) =>
    `לסיים את הקנייה ברשימה ${named(list)}? יורדים ממנה פריטים שנקנו או הוסרו: ${leaving}. נשארים בה: ${list.items.length - leaving}.`,
} as const;
