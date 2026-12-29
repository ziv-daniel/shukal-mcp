import { z } from 'zod';
import { lineDealFields, storeDealFields } from './line-deals.js';
import type { OwnSuggestions } from './related.js';

/** The Shukal API's error envelope: `{error:{code,message,details?}}`. */
const errorEnvelope = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
});

/** A non-2xx answer from the Shukal API, already parsed. */
export class ShukalApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly apiMessage: string,
    readonly details: unknown,
    readonly retryAfterSeconds: number | null,
  ) {
    super(`Shukal API ${status} ${code}`);
  }
}

/** The API could not be reached, timed out, or answered something that is not the documented shape. */
export class ShukalUnavailableError extends Error {
  constructor(readonly reason: 'network' | 'timeout' | 'malformed') {
    super(`Shukal API ${reason}`);
  }
}

/** Shows Shukal that the call comes from its own MCP server; the headers below count only beside it. */
export const FORWARD_SECRET_HEADER = 'x-shukal-forward-secret';
/**
 * The tool behind the call, `<id> <tool>` of the related feature the connection's last answer named, and the id of the
 * one this tool follows. The last two go out once, with the first request after it.
 */
const TOOL_HEADER = 'x-shukal-tool';
const SUGGESTION_HEADER = 'x-shukal-suggestion';
const FOLLOWED_HEADER = 'x-shukal-followed';
/** On an answer to an assistant's token: the host of that assistant. */
const CLIENT_HEADER = 'x-shukal-client';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface ShukalApiOptions {
  baseUrl: URL;
  /** The caller's personal access token; undefined for guest calls. Held for this request only. */
  token?: string;
  timeoutMs: number;
  userAgent: string;
  fetch?: FetchLike;
  /** Headers sent on every call (the caller's address from the trusted proxy), read when the call goes out. */
  forwardHeaders?: () => Record<string, string>;
}

export interface CallOptions {
  /** A list repeats its key once per value. */
  query?: Record<string, string | string[]>;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

const RETRYABLE_STATUS = new Set([502, 504]);
const MAX_READ_RETRIES = 2;

function retryAfter(response: Response): number | null {
  const value = Number(response.headers.get('retry-after'));
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** A thin Shukal API client. One instance per MCP request; nothing is cached or logged. */
export class ShukalApi {
  private use?: { tool: string; suggestions?: OwnSuggestions };
  constructor(private readonly options: ShukalApiOptions) {}

  /** Names the tool behind the requests that follow. */
  calling(tool: string, suggestions?: OwnSuggestions): void {
    this.use = { tool, suggestions };
  }

  /** Only Shukal's own server says what a request is part of. A tool that sends none leaves its suggestion for the next. */
  private useHeaders(): Record<string, string> {
    if (!this.use || !this.options.forwardHeaders?.()[FORWARD_SECRET_HEADER]) return {};
    const { tool, suggestions } = this.use;
    const [named, followed] = [suggestions?.named(), suggestions?.followed(tool)];
    return {
      [TOOL_HEADER]: tool,
      ...(named && { [SUGGESTION_HEADER]: `${named.id} ${named.tool}` }),
      ...(followed && { [FOLLOWED_HEADER]: followed }),
    };
  }

  get hasToken(): boolean {
    return this.options.token !== undefined;
  }

  /** The caller is an AI assistant the user connected, not a personal access key. */
  get isAssistant(): boolean {
    return this.options.token?.startsWith('soat_') ?? false;
  }

  /** GET with a bounded retry (network errors, 502, 504): reads are idempotent. */
  get<S extends z.ZodType>(schema: S, path: string, call: CallOptions = {}): Promise<z.infer<S>> {
    return this.request(schema, 'GET', path, call, MAX_READ_RETRIES);
  }

  /**
   * One GET, no retry, body discarded: the answer's status, or null when Shukal could not be reached, and the host of
   * the assistant the token belongs to, which Shukal names to its own MCP server alone.
   */
  async probe(path: string, timeoutMs?: number): Promise<{ status: number | null; client?: string }> {
    try {
      const response = await this.fetchOnce('GET', path, { timeoutMs });
      await response.body?.cancel();
      return { status: response.status, client: response.headers.get(CLIENT_HEADER) ?? undefined };
    } catch {
      return { status: null };
    }
  }

  /** Writes and comparisons are sent once: never retried automatically. */
  send<S extends z.ZodType>(
    schema: S,
    method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    path: string,
    call: CallOptions = {},
  ): Promise<z.infer<S>> {
    return this.request(schema, method, path, call, 0);
  }

  private async request<S extends z.ZodType>(
    schema: S,
    method: string,
    path: string,
    call: CallOptions,
    retries: number,
  ): Promise<z.infer<S>> {
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetchOnce(method, path, call);
      } catch (error) {
        if (attempt < retries) continue;
        const timeout = error instanceof Error && error.name === 'TimeoutError';
        throw new ShukalUnavailableError(timeout ? 'timeout' : 'network');
      }
      if (RETRYABLE_STATUS.has(response.status) && attempt < retries) continue;
      return this.parse(schema, response);
    }
  }

  private fetchOnce(method: string, path: string, call: CallOptions): Promise<Response> {
    const url = new URL(path, this.options.baseUrl);
    // The upstream is fixed by configuration: a path that would resolve to another origin is never fetched.
    if (url.origin !== this.options.baseUrl.origin) throw new Error('Refused: path leaves the Shukal API');
    for (const [key, value] of Object.entries(call.query ?? {}))
      for (const each of [value].flat()) url.searchParams.append(key, each);
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': this.options.userAgent,
      ...this.options.forwardHeaders?.(),
      ...this.useHeaders(),
      ...call.headers,
    };
    if (this.options.token) headers.authorization = `Bearer ${this.options.token}`;
    if (call.body !== undefined) headers['content-type'] = 'application/json';
    return (this.options.fetch ?? fetch)(url, {
      method,
      headers,
      body: call.body === undefined ? undefined : JSON.stringify(call.body),
      redirect: 'error',
      signal: AbortSignal.timeout(call.timeoutMs ?? this.options.timeoutMs),
    });
  }

  private async parse<S extends z.ZodType>(schema: S, response: Response): Promise<z.infer<S>> {
    const json: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const envelope = errorEnvelope.safeParse(json);
      if (!envelope.success) throw new ShukalApiError(response.status, 'HTTP_ERROR', '', undefined, retryAfter(response));
      const { code, message, details } = envelope.data.error;
      throw new ShukalApiError(response.status, code, message, details, retryAfter(response));
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new ShukalUnavailableError('malformed');
    return parsed.data;
  }
}

// ---- Response shapes the tools read. Unknown fields are dropped, so tool output stays small. ----

export const productSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  brand: z.string().default(''),
  pack: z.string().default(''),
  category: z.string().optional(),
  active: z.boolean(),
  gtin: z.string().optional(),
  /** The path of its public page on Shukal; absent when it has none, and from an API of before. */
  page: z.string().optional(),
});
export type ShukalProduct = z.infer<typeof productSchema>;
export const productsSchema = z.object({ products: z.array(productSchema) });

const tripState = z.enum(['none', 'removed', 'missing']);
/** The keys Shukal stores for an all-brands line; a save that carries any other key is refused. */
const unifiedSchema = z.object({
  conceptId: z.string(),
  rangeMin: z.number(),
  rangeMax: z.number(),
  presetId: z.string(),
  packs: z.number(),
  brandIds: z.array(z.string()).nullable(),
  grades: z.array(z.string()).optional(),
  flavors: z.array(z.string()).optional(),
  labelSnapshot: z.string().optional(),
});
export const listItemSchema = z.object({
  productId: z.string().min(1),
  quantity: z.number(),
  completed: z.boolean(),
  note: z.string().optional(),
  tripState: tripState.optional(),
  /** An all-brands line's stored settings (null on a plain line). Unknown keys are display-only and are dropped;
   *  an unexpected shape never makes the list unreadable. */
  unified: unifiedSchema.nullish().catch(null),
  product: z.object({ name: z.string(), brand: z.string().optional(), pack: z.string().optional() }).optional(),
});
export type ListItem = z.infer<typeof listItemSchema>;

export const listSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  revision: z.number().int(),
  permission: z.string(),
  canCompare: z.boolean().default(false),
  shared: z.boolean().default(false),
  locked: z.boolean().default(false),
  /** Compared at stores near the user, or at online stores. */
  mode: z.enum(['in_store', 'online']).default('in_store'),
  items: z.array(listItemSchema),
});
export type ShukalList = z.infer<typeof listSchema>;
export const listsSchema = z.object({ lists: z.array(listSchema) });
export const oneListSchema = z.object({ list: listSchema });

export const entitlementsSchema = z.object({
  comparisons: z
    .object({ hourRemaining: z.number(), dayRemaining: z.number(), retryAt: z.string().nullable() })
    .nullable()
    .optional(),
  plan: z.string().optional(),
  quota: z.unknown().optional(),
});

const comparisonLineSchema = z.object({
  productId: z.string(),
  name: z.string(),
  quantity: z.number(),
  lineTotalAgorot: z.number().nullable(),
  verifiedAt: z.string().nullish(),
  stale: z.boolean().default(false),
  missingReason: z.string().nullable().default(null),
  smartSwap: z.object({ substituteProductId: z.string() }).optional(),
  ...lineDealFields,
});
const storeBasketSchema = z.object({
  storeId: z.string(),
  chainName: z.string(),
  storeName: z.string(),
  address: z.string(),
  city: z.string(),
  distanceKm: z.number(),
  totalAgorot: z.number().nullable(),
  subtotalAgorot: z.number(),
  missingProductIds: z.array(z.string()).default([]),
  /** The time of the store's price file, sent only when it is over 72 hours old. */
  oldPricesAt: z.string().optional(),
  lines: z.array(comparisonLineSchema),
});
export type StoreBasket = z.infer<typeof storeBasketSchema>;
/** A way to buy the list at several stores: `lineIndexes` count the lines of the comparison, in every store alike. */
const splitSchema = z.object({
  stores: z.array(z.object({ storeId: z.string(), lineIndexes: z.array(z.number().int()), goodsAgorot: z.number() })),
  goodsAgorot: z.number(),
  tripAgorot: z.number(),
  netAgorot: z.number(),
  km: z.number(),
  minutes: z.number(),
  saving: z.object({ savingAgorot: z.number() }).nullish(),
  uncoveredLines: z.array(z.number().int()).default([]),
});
export type Split = z.infer<typeof splitSchema>;
export const comparisonSchema = z.object({
  complete: z.array(storeBasketSchema).default([]),
  partial: z.array(storeBasketSchema).default([]),
  eligibleStoreCount: z.number().default(0),
  warnings: z.array(z.unknown()).default([]),
  noChains: z.boolean().optional(),
  /** The cheapest way at one to three stores; without one, the most that two or three stores have. Extras: a shape of another version is left out. */
  plan: splitSchema.optional().catch(undefined),
  partialPlans: z.array(splitSchema).optional().catch(undefined),
});
export type Comparison = z.infer<typeof comparisonSchema>;

const citySchema = z.object({ name: z.string(), latitude: z.number(), longitude: z.number() });
export type City = z.infer<typeof citySchema>;
export const citiesSchema = z.object({ cities: z.array(citySchema) });

/** A stop on the way (POST and GET /v1/commute-stops): a job that is asked until it is done. */
export const tripStartSchema = z.object({ jobId: z.uuid() });
const tripStoreSchema = z.object({
  storeId: z.string(),
  storeName: z.string(),
  chainName: z.string(),
  address: z.string(),
  city: z.string(),
  distanceKm: z.number(),
  totalAgorot: z.number().nullable(),
  detourAgorot: z.number().nullable(),
  oldPricesAt: z.string().optional(),
});
export type TripStore = z.infer<typeof tripStoreSchema>;
export const tripJobSchema = z.object({
  state: z.enum(['running', 'done', 'failed']),
  result: z
    .object({ complete: z.array(tripStoreSchema), partial: z.array(tripStoreSchema), savingAgorot: z.number().nullish() })
    .optional(),
  error: z.object({ code: z.string() }).optional(),
});

/** POST /v1/nearest-store: the closest store outside the area with a price for one item of a list. */
export const nearestStoreSchema = z.object({
  store: z
    .object({
      chainName: z.string(),
      storeName: z.string(),
      address: z.string(),
      city: z.string(),
      distanceKm: z.number(),
      lineTotalAgorot: z.number(),
    })
    .nullable(),
});

const priceCheckPlaceSchema = z.object({
  storeId: z.string(),
  chainName: z.string(),
  address: z.string(),
  city: z.string(),
  distanceKm: z.number(),
  oldPricesAt: z.string().optional(),
});
export type PriceCheckPlace = z.infer<typeof priceCheckPlaceSchema>;
/** GET /v1/products/:productId/prices: one product at the stores of the user's saved area, cheapest first. */
export const priceCheckSchema = z.object({
  product: productSchema,
  inactive: z.boolean(),
  area: z.object({ label: z.string(), radiusKm: z.number().optional() }),
  stores: z.array(priceCheckPlaceSchema.extend({ priceAgorot: z.number().int(), checkedAt: z.string().optional(), ...storeDealFields })),
  /** The area's cheapest price per day in shekels, oldest first, today last. */
  history: z.object({ days: z.number().int(), series: z.array(z.number()) }),
  lastPriceStores: z.array(priceCheckPlaceSchema.extend({ lastPriceAgorot: z.number().int() })).default([]),
  hasList: z.boolean().optional(),
});

export const storeAlternativesSchema = z.object({
  alternatives: z.array(
    z.object({
      productId: z.string().min(1),
      name: z.string(),
      brand: z.string(),
      size: z.string(),
      packPrice: z.string(),
      verifiedAt: z.string().nullable(),
      key: z.string().optional(),
    }),
  ),
});
export const substitutePickedSchema = z.object({
  saved: z.boolean(),
  reason: z.string().nullable(),
  substituteKey: z.string().nullable(),
});
export const substituteCancelledSchema = z.object({ cancelled: z.boolean() });
export const deletedSchema = z.object({ ok: z.literal(true) });
/** POST /v1/lists/:id/sharing: one answer for every address, so it never tells whether an account exists. */
export const sharedByEmailSchema = z.object({ message: z.string() });
export const shareLinkSchema = z.object({ url: z.url() });

/** GET /v1/list-changes: what others did on the shared lists. Counts only; a type added later is dropped. */
const listChange = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('list.changed'),
    id: z.string().min(1),
    listId: z.uuid(),
    at: z.iso.datetime(),
    added: z.number(),
    removed: z.number(),
    bought: z.number(),
  }),
  z.object({ type: z.literal('list.shared'), id: z.string().min(1), listId: z.uuid(), at: z.iso.datetime() }),
]);
export type ListChange = z.infer<typeof listChange>;
export const listChangesSchema = z.object({
  events: z.array(z.unknown()).transform(events =>
    events.flatMap(event => {
      const known = listChange.safeParse(event);
      return known.success ? [known.data] : [];
    }),
  ),
  cursor: z.string(),
  hasMore: z.boolean(),
  truncated: z.boolean(),
});

/** GET /v1/price-checks: the price checks the person made in the app, newest first. */
export const priceChecksSchema = z.object({
  checks: z.array(
    z.object({
      product: productSchema,
      checkedAt: z.iso.datetime(),
      priceAgorot: z.number().int(),
      store: z.object({ id: z.string(), chainName: z.string(), address: z.string(), city: z.string() }),
    }),
  ),
});

/** GET /v1/catalogue/browse: one page of a department; `nextCursor` is null on the last page. */
export const browseSchema = productsSchema.extend({ nextCursor: z.string().nullable() });

const sizePreset = z.enum(['small', 'regular', 'large']);
export type SizePreset = z.infer<typeof sizePreset>;
/** An all-brands concept: one kind of product, any brand, in a size range. */
export const conceptSchema = z.object({
  conceptId: z.string().min(1),
  label: z.string(),
  unit: z.enum(['g', 'ml', 'unit']),
  department: z.string().optional(),
  presets: z.array(z.object({ id: sizePreset, min: z.number(), max: z.number() })),
  grades: z.object({ defaultPreferred: z.string(), defaultAccepted: z.array(z.string()) }).optional(),
});
export type Concept = z.infer<typeof conceptSchema>;
export const conceptsSchema = z.object({ concepts: z.array(conceptSchema) });
export const oneConceptSchema = z.object({ concept: conceptSchema });
/** GET /v1/household-phrases: the words of the household; `target` is null while its product is not on offer. */
export const phrasesSchema = z.object({
  phrases: z.array(
    z.object({
      phrase: z.string(),
      target: z
        .discriminatedUnion('kind', [
          z.object({ kind: z.literal('product'), product: productSchema }),
          z.object({ kind: z.literal('concept'), concept: conceptSchema }),
        ])
        .nullable(),
    }),
  ),
});
export const recentItemsSchema = productsSchema.extend({ concepts: z.array(conceptSchema).default([]) });

/**
 * GET /v1/settings. Shukal sends the street and house number only to a connection whose user ticked them. The saved point
 * and label are never passed on.
 */
export const settingsSchema = z.object({
  area: z
    .object({
      label: z.string(),
      radiusKm: z.number().optional(),
      cityIds: z.array(z.string()).optional(),
      street: z.string().optional(),
      houseNumber: z.string().optional(),
    })
    .nullable(),
  /** Empty means every chain. */
  chainIds: z.array(z.string()),
  noChains: z.boolean().default(false),
  chains: z.array(z.object({ id: z.string(), name: z.string() })),
});
export const clubsSchema = z.object({
  clubIds: z.array(z.string()),
  clubs: z.array(z.object({ id: z.string(), chainName: z.string() })),
});

/** GET /v1/lists/:id/recommendation: the scheduled store recommendation, null when none holds for the list as it is. */
export const recommendationSchema = z.object({
  recommendation: z
    .object({
      store: z.object({
        chainName: z.string(),
        address: z.string(),
        city: z.string(),
        distanceKm: z.number().nullable(),
        totalAgorot: z.number().int(),
      }),
      savingAgorot: z.number().int().nullable(),
    })
    .nullable(),
});
