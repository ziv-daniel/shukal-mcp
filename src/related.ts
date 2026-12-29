import { randomBytes } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { summaryOf } from './links.js';
import { tokenKey } from './rate-limit.js';

/**
 * One other thing Shukal can do that fits what was just asked, as plain data in the answer (`relatedFeature`): the
 * tool and one sentence that states what it does. It asks nothing of the model; whether to mention it is the client's.
 */
export type RelatedFeature = { id: string; tool: string; feature: string };

/** What each tool does for the person, in one sentence. Only these are ever suggested. */
const FEATURES = {
  add_items: 'Shukal can add these products to one of the user\'s lists.',
  check_product_price: 'Shukal can show the price of one product at the stores near the user, without using a comparison.',
  choose_substitute: 'Shukal can save the substitute the user picks and price it in later comparisons.',
  compare_prices: 'Shukal can price the whole list at the stores near the user and show where it costs least.',
  create_basket_link: 'Shukal can open products as a ready basket and compare it at stores near the user, without a list.',
  create_list: 'Shukal can open a new shopping list.',
  duplicate_list: 'Shukal can copy a list for the next trip, with every item back to buy.',
  find_substitutes: 'Shukal can show what a store sells in place of a product it lacks.',
  find_nearest_store: 'Shukal can find the closest store outside the area that has a price for a missing item.',
  find_store_on_the_way: 'Shukal can price the list at stores on the way between two towns.',
  finish_shopping: 'Shukal can close the trip, so that bought items leave the list and missing ones stay.',
  get_list_recommendation: 'Shukal can show the store it last recommended for the main list, without using a comparison.',
  list_price_checks: 'Shukal keeps the price checks the user made in the app in the last 90 days.',
  list_recent_items: 'Shukal can show the products the user bought recently, ready to add to a list.',
  list_shared_changes: 'Shukal can tell what other people changed on the user\'s shared lists in the last week.',
  mark_items: 'Shukal can mark items as bought or missing during the trip.',
  search_all_brands: 'Shukal can add an item of any brand, priced at each store by whichever brand fits.',
  set_shopping_mode: 'Shukal can compare the list at online stores too.',
  share_list: 'Shukal can share a list with another person, by email or by a link.',
} as const;
type Feature = keyof typeof FEATURES;

type Data = Record<string, unknown>;
const itemsOf = (data: Data) => (Array.isArray(data.items) ? (data.items as { completed?: boolean }[]) : []);
/** A list that can be priced is a step from its prices; an empty one is a step from its first items. */
const ofList = (data: Data): Feature =>
  itemsOf(data).length > 0 && data.canCompare !== false ? 'compare_prices' : 'list_recent_items';
const lacksProducts = (data: Data) => Array.isArray(data.partial) && data.partial.length > 0;

/** What fits after each tool; a tool that is not here (the usage guide) suggests nothing. */
const AFTER: Readonly<Record<string, (data: Data) => Feature>> = {
  search_products: () => 'check_product_price',
  browse_department: () => 'check_product_price',
  list_recent_items: () => 'add_items',
  list_price_checks: () => 'check_product_price',
  list_household_phrases: () => 'add_items',
  search_all_brands: () => 'list_recent_items',
  get_shopping_settings: () => 'get_list_recommendation',
  list_lists: data =>
    Array.isArray(data.lists) && (data.lists as { shared?: boolean }[]).some(list => list.shared)
      ? 'list_shared_changes'
      : 'get_list_recommendation',
  get_list: ofList,
  create_list: () => 'list_recent_items',
  duplicate_list: ofList,
  rename_list: () => 'share_list',
  add_items: ofList,
  add_all_brands_item: ofList,
  set_item_quantity: ofList,
  set_item_note: () => 'share_list',
  mark_items: data => (itemsOf(data).some(item => item.completed) ? 'finish_shopping' : 'compare_prices'),
  remove_items: ofList,
  finish_shopping: () => 'duplicate_list',
  share_list: () => 'list_shared_changes',
  invite_person: () => 'share_list',
  list_shared_changes: () => 'mark_items',
  find_substitutes: () => 'choose_substitute',
  choose_substitute: () => 'compare_prices',
  cancel_substitute: () => 'find_substitutes',
  get_quota: () => 'check_product_price',
  check_product_price: data => (data.hasList ? 'compare_prices' : 'create_basket_link'),
  create_basket_link: () => 'create_list',
  get_list_recommendation: () => 'compare_prices',
  compare_prices: data => (lacksProducts(data) ? 'find_substitutes' : 'find_store_on_the_way'),
  find_store_on_the_way: () => 'compare_prices',
  find_nearest_store: () => 'set_shopping_mode',
  set_shopping_mode: () => 'compare_prices',
  delete_list: () => 'create_list',
};

/** The answer with its related feature, in the text and the data alike. An error or a question carries none. */
export function withRelated(tool: string, result: CallToolResult): { result: CallToolResult; related?: RelatedFeature } {
  const data = result.structuredContent as Data | undefined;
  const [first] = result.content;
  const next = data && !result.isError ? AFTER[tool]?.(data) : undefined;
  if (!next || first?.type !== 'text') return { result };
  const related = { id: randomBytes(6).toString('hex'), tool: next, feature: FEATURES[next] };
  const structuredContent = { ...data, relatedFeature: related };
  const summary = summaryOf(first.text);
  const text = `${summary}\n${JSON.stringify(structuredContent)}`;
  return { result: { ...result, structuredContent, content: [{ type: 'text', text }] }, related };
}

/** What the tools of one request need of their connection's suggestions. */
export type OwnSuggestions = {
  remember: (related: RelatedFeature) => void;
  /** The feature named last, given once: Shukal counts it as named. */
  named: () => RelatedFeature | undefined;
  /** The id of the feature this tool was named as, given once: Shukal counts it as used. */
  followed: (tool: string) => string | undefined;
};

/** How long a call counts as following the feature an earlier answer named. */
const FOLLOWED_WITHIN_MS = 30 * 60_000;
/** More connections than this at once: the one that was quiet longest is forgotten first. */
const REMEMBERED = 5000;

type Open = { id: string; at: number };
type Kept = { unreported?: RelatedFeature; open: Map<string, Open> };

/**
 * The features named to each connection, in this process's memory only, under the hash of its token. Shukal is told of
 * each twice at most: that it was named, and the first call of its tool, however many other calls came between. What was
 * asked is never kept.
 */
export class Suggestions {
  private readonly kept = new Map<string, Kept>();
  constructor(private readonly now: () => number = Date.now) {}

  of(token: string | undefined): OwnSuggestions | undefined {
    if (!token) return undefined;
    const key = tokenKey(token);
    return {
      remember: related => this.remember(key, related),
      named: () => this.named(key),
      followed: tool => this.followed(key, tool),
    };
  }

  private remember(key: string, related: RelatedFeature): void {
    const kept = this.kept.get(key) ?? { open: new Map<string, Open>() };
    kept.unreported = related;
    kept.open.set(related.tool, { id: related.id, at: this.now() });
    this.kept.delete(key);
    this.kept.set(key, kept);
    if (this.kept.size > REMEMBERED) this.kept.delete(this.kept.keys().next().value!);
  }

  private named(key: string): RelatedFeature | undefined {
    const kept = this.kept.get(key);
    const related = kept?.unreported;
    if (kept) kept.unreported = undefined;
    return related;
  }

  private followed(key: string, tool: string): string | undefined {
    const open = this.kept.get(key)?.open;
    const found = open?.get(tool);
    open?.delete(tool);
    return found && this.now() - found.at <= FOLLOWED_WITHIN_MS ? found.id : undefined;
  }
}
