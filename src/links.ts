import type { CallToolResult } from '@modelcontextprotocol/server';

/**
 * The page on Shukal that shows what a tool answered, sent as plain data (`viewOnShukal`). A public product page for
 * products, the signed-in screen for everything of the user's own: it opens only for a signed-in person who may see it,
 * and an address holds no token, name or content. The tags say which assistant the visit came from, and which tool.
 */
export type SiteLinks = {
  screen: (tool: string, route: string) => string;
  /** The link of a product page path the API sent, or undefined when it sent none (few chains sell the product). */
  page: (tool: string, path: string | undefined) => string | undefined;
  /** An address Shukal sent whole, with the tags. */
  tagged: (tool: string, address: string) => string;
};

/** The `utm_source` of a link when the assistant is not known: an access key, or no account at all. */
const UNKNOWN_SOURCE = 'mcp';
/** A registered client's web host, as Shukal names it. A program on the user's own computer (`localhost`) has none. */
const WEB_HOST = /^(?=.{4,80}$)(?:[a-z0-9-]+\.)+[a-z]{2,24}$/u;

const PRODUCT_PAGE = /^\/p\/[a-z0-9-]+$/u;
const tagsFrom = (source: string | undefined) => (tool: string) => ({
  utm_source: source && WEB_HOST.test(source) ? source : UNKNOWN_SOURCE,
  utm_medium: 'assistant',
  utm_campaign: tool,
});

/** The address of a page Shukal sent whole, with the tags of an answer to a caller without an account. */
export function taggedUrl(tool: string, address: string, source?: string): string {
  const url = new URL(address);
  for (const [name, value] of Object.entries(tagsFrom(source)(tool))) url.searchParams.set(name, value);
  return url.href;
}

/** `source`: the host of the assistant the user connected, when Shukal named one. */
export function siteLinks(origin: string | undefined, source?: string): SiteLinks | undefined {
  if (!origin) return undefined;
  const tags = tagsFrom(source);
  const link = (path: string, query: Record<string, string>, hash = '') => {
    const url = new URL(path, origin);
    url.search = new URLSearchParams(query).toString();
    url.hash = hash;
    return url.href;
  };
  return {
    // auth=login: a signed-out person gets the sign-in form and then the screen of the link; a signed-in one, the screen.
    screen: (tool, route) => link('/', { auth: 'login', ...tags(tool) }, route),
    page: (tool, path) => (path && PRODUCT_PAGE.test(path) ? link(path, tags(tool)) : undefined),
    tagged: (tool, address) => taggedUrl(tool, address, source),
  };
}

const LISTS = '#/lists';
/** The screen of an answer that is not about one list. A tool that is not here has no screen of its own. */
const SCREENS: Readonly<Record<string, string>> = {
  list_lists: LISTS,
  delete_list: LISTS,
  list_shared_changes: LISTS,
  list_recent_items: LISTS,
  get_shopping_settings: '#/area',
  get_quota: '#/account',
  invite_person: '#/people',
};

export const listScreen = (listId: string) => `${LISTS}/${encodeURIComponent(listId)}`;

type Data = Record<string, unknown>;
/** The list an answer is about: the one it names (a new or copied list), else the one the call named. */
function screenOf(tool: string, args: Data, data: Data): string | undefined {
  if (SCREENS[tool]) return SCREENS[tool];
  const listId = data.listId ?? args.listId;
  return typeof listId === 'string' ? listScreen(listId) : undefined;
}

/** Every line above an answer's data: the source of a price first, then what the answer holds. */
export const summaryOf = (text: string) => text.slice(0, Math.max(text.lastIndexOf('\n'), 0));

/** The answer with its link. An answer that already carries an address to hand to another person gets no second one. */
export function withLink<R extends CallToolResult>(links: SiteLinks | undefined, tool: string, args: Data, result: R): R {
  const data = result.structuredContent as Data | undefined;
  const [first] = result.content ?? [];
  if (!links || result.isError || !data || first?.type !== 'text' || 'url' in data || 'viewOnShukal' in data) return result;
  const screen = screenOf(tool, args, data);
  if (!screen) return result;
  const linked = { ...data, viewOnShukal: links.screen(tool, screen) };
  const summary = summaryOf(first.text);
  return { ...result, structuredContent: linked, content: [{ type: 'text', text: `${summary}\n${JSON.stringify(linked)}` }] };
}
