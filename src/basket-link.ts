import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { RefSigner } from './refs.js';
import type { ShukalApi } from './shukal-api.js';
import { taggedUrl, type SiteLinks } from './links.js';
import { ok } from './tool-kit.js';

/**
 * `create_basket_link`, on both servers: a link to a basket that is filled for the person. Read only: the call saves
 * nothing, compares nothing and gives no price. The person opens the basket and compares it on Shukal.
 */
export const BASKET_LINK = 'create_basket_link';
/** The most products one link holds. */
const MOST = 15;
const MOST_ASKED = 50;

const item = (what: string) =>
  z.object({
    item: z.string().trim().min(1).max(600).describe(what),
    name: z.string().trim().min(1).max(200).describe('What the user calls it; names the item in the answer when it is not found.'),
  });
const input = (what: string) => z.object({ items: z.array(item(what)).min(1).max(MOST_ASKED) });
export type BasketItems = z.infer<ReturnType<typeof input>>['items'];

const TELLS =
  'Prepares a link that opens Shukal with a basket of up to 15 products, where the person picks a city and compares it. ' +
  'The call itself saves nothing, compares nothing and gives no price, and needs no account. One of each product: ' +
  'quantities are not in the link.';
export const PUBLIC_BASKET = {
  title: 'Prepare a basket to open',
  description: TELLS,
  inputSchema: input('A barcode, or the url of a product from find_product_prices or get_fresh_prices.'),
};
export const OWN_BASKET = {
  title: 'Prepare a basket to open',
  description: `${TELLS} In a browser where the person is signed in to Shukal, opening it adds the products to one of their lists.`,
  inputSchema: input('A productRef a tool returned, or a barcode.'),
};

const basketSchema = z.object({
  url: z.url().optional(),
  products: z.array(
    z.object({ item: z.string(), name: z.string(), brand: z.string(), pack: z.string(), basis: z.enum(['kg', 'unit']) }),
  ),
});

const BARCODE = /^\d{7,14}$/u;
const PAGE = /^\/(?:p|fresh)\/[a-z0-9-]{1,60}$/u;
/** The item as Shukal takes it: a barcode, a product or fresh item page, or the product of a reference. */
function wireItem(asked: string, refs?: RefSigner): string | undefined {
  if (BARCODE.test(asked)) return asked;
  const id = refs?.productId(asked);
  if (id) return id;
  const path = URL.parse(asked)?.pathname;
  return path && PAGE.test(path) ? path : undefined;
}

type Deps = { api: ShukalApi; refs?: RefSigner; links?: SiteLinks };

export async function basketLink({ api, refs, links }: Deps, items: BasketItems): Promise<CallToolResult> {
  const asked = items.map(({ item: given, name }) => ({ name, wire: wireItem(given, refs) }));
  const known = [...new Set(asked.flatMap(({ wire }) => wire ?? []))];
  const sent = known.slice(0, MOST);
  const { url, products } =
    sent.length > 0
      ? await api.get(basketSchema, '/mcp-public/basket', { query: { item: sent } })
      : { url: undefined, products: [] };
  const found = new Set(products.map(product => product.item));
  const leftOut = asked.filter(({ wire }) => wire && !sent.includes(wire)).map(({ name }) => name);
  const notFound = asked.filter(({ wire }) => !wire || (sent.includes(wire) && !found.has(wire))).map(({ name }) => name);
  const tagged = url && (links ? links.tagged(BASKET_LINK, url) : taggedUrl(BASKET_LINK, url));
  const opened = tagged
    ? `A basket of ${found.size} products, ready to open. No price was compared.`
    : 'None of these products was found, so there is no link.';
  const text = leftOut.length > 0 ? `${opened} A link holds up to ${MOST} products; ${leftOut.length} are left out.` : opened;
  return ok(text, {
    url: tagged,
    products: products.map(({ name, brand, pack, basis }) => ({ name, brand, pack, soldBy: basis })),
    notFound,
    leftOut,
  });
}
