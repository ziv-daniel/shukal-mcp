import type { CallToolResult, InputRequiredResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ConfirmContext } from './confirm.js';
import type { SiteLinks } from './links.js';
import type { RefSigner } from './refs.js';
import type { ListItem, ShukalApi, ShukalList, ShukalProduct } from './shukal-api.js';

/** What both tool files share: argument schemas, the views a tool answers with, and the line shape a save takes. */

export const listId = z.uuid().describe('The list id from list_lists or create_list.');
export const productId = z.string().min(1).max(160).describe('A product id as shown on the list (get_list).');
export const MAX_NOTE = 500;

export const shekels = (agorot: number | null) => (agorot === null ? null : `₪${(agorot / 100).toFixed(2)}`);

export function ok(summary: string, data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: `${summary}\n${JSON.stringify(data)}` }], structuredContent: data };
}

export const listSummary = (list: ShukalList) => ({
  listId: list.id,
  name: list.name,
  revision: list.revision,
  permission: list.permission,
  canCompare: list.canCompare,
  shared: list.shared,
  locked: list.locked,
  mode: list.mode,
  itemCount: list.items.length,
});

/** A catalogue product with the reference add_items takes; an inactive product has none. */
export const productView = (refs: RefSigner, product: ShukalProduct) => ({
  productRef: product.active ? refs.product(product.id) : undefined,
  productId: product.id,
  name: product.name,
  brand: product.brand || undefined,
  pack: product.pack || undefined,
  category: product.category,
  active: product.active,
});

export const itemView = (item: ListItem) => ({
  productId: item.productId,
  name: item.product?.name,
  brand: item.product?.brand || undefined,
  pack: item.product?.pack || undefined,
  quantity: item.quantity,
  completed: item.completed,
  note: item.note,
  tripState: item.tripState,
});

/** A line's state, as the website's shopping mode sets it: a line is in exactly one state, so each clears the others. */
const LINE_STATES = {
  to_buy: { completed: false, tripState: 'none' },
  bought: { completed: true, tripState: 'none' },
  missing: { completed: false, tripState: 'missing' },
} as const;
export type LineState = keyof typeof LINE_STATES;
type LineChange = { quantity?: number; note?: string; state?: LineState };

/** A list line in the shape PATCH /v1/lists/:id takes it (unknown and display-only fields left out). */
export function lineOf(item: ListItem, change: LineChange = {}) {
  const line: Record<string, unknown> = {
    productId: item.productId,
    quantity: change.quantity ?? item.quantity,
    completed: item.completed,
  };
  const note = change.note ?? item.note;
  if (note !== undefined) line.note = note;
  if (item.tripState !== undefined) line.tripState = item.tripState;
  if (change.state) Object.assign(line, LINE_STATES[change.state]);
  // Shukal requires an all-brands line's pack count to equal its quantity.
  if (item.unified) line.unified = { ...item.unified, packs: line.quantity };
  return line;
}

/** The list after a change: its summary and every line. */
export const listView = (list: ShukalList) => ({ ...listSummary(list), items: list.items.map(itemView) });

/** The place of a saved area. Its label is "street number, city" for an address: only the city leaves this server. */
export const cityOf = (label: string) => label.split(',').at(-1)?.trim() ?? '';

type Change = { productId: string; before: unknown; after: unknown };
export type Plan = { changes: Change[]; confirmBulk?: boolean };

/** What registerTools hands to a group of tools kept in its own file. */
export interface ToolKit {
  api: ShukalApi;
  refs: RefSigner;
  confirmRefs: RefSigner;
  links?: SiteLinks;
  tool: <S extends z.ZodObject>(
    name: string,
    config: { title: string; description: string; inputSchema: S },
    run: (args: z.infer<S>, ctx: ConfirmContext) => Promise<CallToolResult | InputRequiredResult>,
  ) => void;
  /** The longest a comparison may take. */
  longTimeoutMs: number;
  readList: (id: string) => Promise<ShukalList>;
  mutate: (id: string, plan: (list: ShukalList) => Plan) => Promise<ShukalList>;
}
