import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ShukalApiError, ShukalUnavailableError } from './shukal-api.js';

/** A refusal decided by this server before any Shukal API call (missing confirmation, unknown reference, ...). */
export class ToolRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const AUTH_REQUIRED_MESSAGE =
  'This tool needs the user\'s sign-in to Shukal. Tell the user to connect Shukal in their AI assistant\'s settings, ' +
  'sign in and approve. Never ask for a password or a token in the chat.';

/** What the model should do for each Shukal error code. The API's own message (Hebrew, user-facing) is added. */
const GUIDANCE: Record<string, string> = {
  INVALID_TOKEN:
    'The connection is no longer valid: it expired or was disconnected, or the account\'s email is not verified. Tell ' +
    'the user to check that the email is verified, then reconnect Shukal in their AI assistant. Do not retry.',
  ISRAEL_ONLY:
    'Shukal accepts requests only from Israeli networks, and this request did not come from one (an MCP client ' +
    'that runs in a cloud outside Israel is refused too). Do not retry.',
  UNTRUSTED_CLIENT:
    'Shukal could not place this connection. Through the hosted server every tool, search included, needs the ' +
    'user\'s sign-in. Tell the user to reconnect Shukal in their AI assistant. Do not retry.',
  SHARING_NOT_APPROVED:
    'This connection was approved before Shukal\'s screen named this. Tell the user to disconnect and reconnect Shukal in their AI ' +
    'assistant, then ask again. Do not retry.',
  EMAIL_VERIFICATION_REQUIRED: 'The user must verify their email address in Shukal first.',
  PAT_NOT_ALLOWED: 'This action is not available to AI assistants. Point the user to the Shukal website.',
  ORIGIN_DENIED: 'This action is not available to AI assistants. Point the user to the Shukal website.',
  REVISION_CONFLICT: 'The list changed elsewhere (maybe in the app). Read it again with get_list. An item ' +
    'change may be retried once. Never repeat a comparison or a deletion without asking the user again.',
  LINE_CONFLICT: 'An item changed elsewhere (maybe in the app). Read the list again with get_list, then retry once.',
  LIST_LIMIT: 'The user has reached the number of lists they may own. Offer to reuse an existing list.',
  CONFIRMATION_REQUIRED:
    'This needs the user\'s explicit confirmation, given in the MCP client, for this one action. Nothing was changed. ' +
    'Call the tool again so the user is asked.',
  APPROVE_AGAIN:
    'This connection was approved before Shukal let the user choose what an assistant may do. Tell the user to connect ' +
    'Shukal again in their AI assistant and choose there, then ask again. Do not retry.',
  HOUSEHOLD_LIMIT: 'The user\'s account already has two people. They can remove one in the Shukal app first.',
  HOUSEHOLD_OWNER_REQUIRED: 'Only the person who opened the shared account may invite to it.',
  EMAIL_BUSY: 'Shukal cannot send mail right now, so nobody was invited. Tell the user to try again later.',
  BULK_REMOVE_CONFIRMATION_REQUIRED: 'Removing many items needs the user\'s explicit confirmation. The list may have changed: call remove_items again so the server asks them.',
  AREA_REQUIRED: 'The user has no saved area. They set one in Shukal settings before comparing.',
  AREA_TOO_BROAD: 'The saved area holds too many stores. The user should choose a smaller area in Shukal.',
  NO_COVERAGE: 'No store with verified data is in the saved area and chosen chains. No comparison was used.',
  RATE_LIMITED: 'Too many requests. Wait the number of seconds given in retryAfterSeconds before trying again.',
  COMPARISON_QUOTA: 'The comparison quota is used up. Tell the user when it resets (see details). Do not retry.',
  COMPARISON_ABUSE_LIMIT: 'Too many comparisons from this network address. Tell the user to try later. Do not retry.',
  PRICE_CHECK_LIMIT: 'Too many single-product price checks this hour. Tell the user when the next one is possible (retryAt in details). Do not retry.',
  ASSISTANT_PRICE_LIMIT: 'The user\'s price checks through AI assistants are used up for today. Tell the user shukalMessage, with the time the count starts again. Do not retry before retryAt.',
  DAILY_PRICE_LIMIT: 'The account\'s price checks are used up for today, on the Shukal site too. Tell the user shukalMessage, with the time the count starts again. Do not retry before retryAt.',
  PRODUCT_NOT_FOUND: 'That product is not in the Shukal catalogue. Search again with search_products.',
  LIST_LOCKED: 'This list is locked for the user (over their plan\'s list allowance). It can be read in the app only.',
  LIST_OWNER_REQUIRED: 'Only the owner of the list may do this.',
  INVITE_SELF: 'That is the user\'s own address. Ask who the other person is.',
  INACTIVE_PRODUCT: 'That product is no longer sold. Search for another one with search_products.',
  UNSUPPORTED_AREA: 'The user\'s saved area is outside Shukal\'s coverage.',
  STORE_NOT_IN_AREA: 'That store is not in the user\'s area. Use a storeId from the latest compare_prices result.',
  INVALID_BROWSE_CURSOR: 'Use the nextCursor browse_department returned, unchanged, or start again without a cursor.',
  NOTHING_TO_FINISH: 'No item is marked as bought, removed or missing, so there is no trip to finish.',
  UNKNOWN_UNIFIED_CONCEPT: 'That all-brands item no longer exists. Search again with search_all_brands.',
  TOO_MANY_UNIFIED_LINES: 'The list already holds the maximum number of all-brands items. Add a specific product with search_products instead.',
  UNKNOWN_CITY: 'Shukal has no basket prices for that city. Offer the user the cities listed in details.known.',
  UNKNOWN_FRESH_ITEM: 'Not one of the fresh items Shukal follows. Offer the user the items listed in details.known, or use find_product_prices for a packaged product.',
  UNKNOWN_PRODUCT: 'That product is not in the Shukal catalogue. Search again with search_products.',
};

/** What each permission of a connection opens, in words the assistant can pass on to the user. */
const PERMISSIONS: Record<string, string> = {
  lists: 'see their lists',
  write: 'add to and edit their lists',
  invite: 'invite people to their account',
  area: 'use prices in their area',
  history: 'see their recent products and earlier price checks',
};
const missingSchema = z.object({ missing: z.array(z.string()) });

/** A refusal for a permission the user did not give: which one, where they give it, and no guess in its place. */
function permissionGuidance(details: unknown): string {
  const { data } = missingSchema.safeParse(details);
  const named = (data?.missing ?? []).flatMap(name => PERMISSIONS[name] ?? []);
  const what = named.length > 0 ? `to ${named.join(' and to ')}` : 'for this action';
  const guess = data?.missing.includes('area') ? ' Never guess prices, stores or distances instead.' : '';
  return (
    `The user did not allow this assistant ${what}. Say so in one sentence, and that they can allow it in the Shukal ` +
    `account, under "חיבור עוזר AI", or by connecting Shukal again in their AI assistant.${guess} Do not retry until ` +
    'they say they did.'
  );
}

const guidanceFor = (error: ShukalApiError): string | undefined => {
  if (error.code === 'INSUFFICIENT_SCOPE') return permissionGuidance(error.details);
  return GUIDANCE[error.code] ?? (error.status >= 500 ? 'Shukal had a temporary problem.' : undefined);
};

/** Anything shaped like a Shukal token is cut out of an error, even if an upstream message ever echoed one. */
const redact = (value: string) => value.replace(/(spat|soat)_[A-Za-z0-9_-]+/gu, '$1_[redacted]');
const text = (value: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text: redact(value) }] });

/** Details without bulky or private fields (a list copy) so the result stays small. */
function safeDetails(details: unknown): unknown {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const { list: _list, ...rest } = details as Record<string, unknown>;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/** Maps any failure to a tool error. Never includes the token, request headers or internal stack traces. */
export function toToolError(error: unknown): CallToolResult {
  if (error instanceof ToolRefusal) return text(`${error.code}: ${error.message}`);
  if (error instanceof ShukalApiError) {
    const body = {
      status: error.status,
      code: error.code,
      shukalMessage: error.apiMessage || undefined,
      guidance: guidanceFor(error),
      retryAfterSeconds: error.retryAfterSeconds ?? undefined,
      details: safeDetails(error.details),
    };
    return text(`${error.code}: ${JSON.stringify(body)}`);
  }
  if (error instanceof ShukalUnavailableError) {
    if (error.reason === 'malformed')
      return text('SHUKAL_UNEXPECTED_RESPONSE: Shukal answered in an unexpected shape. Nothing more is known.');
    return text(
      `SHUKAL_UNAVAILABLE: Shukal could not be reached (${error.reason}). A change may or may not have been saved: ` +
        'read the list with get_list before repeating a change. Comparisons are never retried automatically.',
    );
  }
  return text('INTERNAL_ERROR: The request failed inside the MCP server.');
}
