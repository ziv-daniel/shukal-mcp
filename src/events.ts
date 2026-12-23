import { EventsError, EventsExtension, type CheckContext } from '@modelcontextprotocol/server/ext/events';
import { z } from 'zod';
import { listChangesSchema, ShukalApiError, type ListChange, type ShukalApi } from './shukal-api.js';

/** Shukal's page limit of GET /v1/list-changes. */
const PAGE = 100;
/** Shukal tells a change a few minutes after it was made, so asking more often than this finds nothing sooner. */
const NEXT_POLL_MS = 60_000;

/** One page of what others did on the caller's shared lists. Without a cursor: everything Shukal keeps (7 days). */
export function readListChanges(api: ShukalApi, cursor: string | undefined, limit = PAGE) {
  return api.get(listChangesSchema, '/v1/list-changes', {
    query: { limit: String(limit), ...(cursor === undefined ? {} : { cursor }) },
  });
}

/** A refusal the client can act on; anything else is the SDK's internal error, which carries no detail. */
function refusal(error: unknown): unknown {
  if (!(error instanceof ShukalApiError)) return error;
  if (error.status === 401 || error.status === 403) return new EventsError('forbidden', error.code);
  if (error.status === 422) return new EventsError('invalidParams', 'Unknown cursor. Subscribe again without one.');
  if (error.status === 429) return new EventsError('resourceExhausted', error.code);
  return error;
}

/**
 * MCP Events (SEP-3415) for one request's caller: `list.changed` and `list.shared`, by poll. Shukal keeps the events
 * and the cursor names a place among them, so this server still keeps nothing between requests. Push is off: a held
 * stream would call Shukal on a timer for as long as it stays open. Webhooks need a place for subscriptions.
 */
export function listEvents(api: ShukalApi): EventsExtension {
  const events = new EventsExtension();
  const check =
    <T extends ListChange['type'], D>(type: T, dataOf: (event: Extract<ListChange, { type: T }>) => D) =>
    async (ctx: CheckContext, _args: unknown, cursor: string | null) => {
      try {
        const page = await readListChanges(api, cursor ?? 'latest', Math.min(ctx.maxEvents ?? PAGE, PAGE));
        const mine = page.events.filter((event): event is Extract<ListChange, { type: T }> => event.type === type);
        return {
          events: mine.map(event => ({ eventId: event.id, timestamp: event.at, data: dataOf(event) })),
          cursor: page.cursor,
          hasMore: page.hasMore,
          truncated: page.truncated,
          nextPollMs: NEXT_POLL_MS,
        };
      } catch (error) {
        throw refusal(error);
      }
    };
  const count = z.number().int().min(0);
  events.registerEvent('list.changed', {
    description:
      'Another person changed a list the user shares with them: how many items were added, removed or marked bought. ' +
      'Edits close together are one event, sent a few minutes after the last. Read the list with get_list.',
    inputSchema: z.object({}),
    payloadSchema: z.object({ listId: z.uuid(), added: count, removed: count, bought: count }),
    delivery: { push: false },
    check: check('list.changed', ({ listId, added, removed, bought }) => ({ listId, added, removed, bought })),
  });
  events.registerEvent('list.shared', {
    description: 'Somebody shared a list with the user. Read it with get_list.',
    inputSchema: z.object({}),
    payloadSchema: z.object({ listId: z.uuid() }),
    delivery: { push: false },
    check: check('list.shared', ({ listId }) => ({ listId })),
  });
  return events;
}
