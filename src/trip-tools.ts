import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { ToolRefusal } from './errors.js';
import { citiesSchema, nearestStoreSchema, oneListSchema, tripJobSchema, tripStartSchema, type City, type TripStore } from './shukal-api.js';
import { listId, listSummary, ok, productId, shekels, type ToolKit } from './tool-kit.js';

/** Where and how a list is bought: in stores or online, on the way between two places, or one item at a farther store. */

/** How often a running trip is asked for: well under the token's requests a minute. */
const POLL_MS = 2000;
/** Names compare without spaces, hyphens and quotes, so "תל-אביב" and "תל אביב" are one place. */
const plain = (name: string) => name.replace(/[\s"'״׳\-־]+/gu, '');

function oneCity(cities: City[], name: string): City {
  const exact = cities.filter(city => plain(city.name) === plain(name));
  const found = exact.length > 0 ? exact : cities;
  if (found.length === 1) return found[0];
  const names = found.slice(0, 8).map(city => city.name).join(', ');
  throw new ToolRefusal(
    'UNKNOWN_PLACE',
    found.length === 0
      ? `Shukal knows no town by the name "${name}". Ask the user for the town in Hebrew. No comparison was used.`
      : `Several towns match "${name}": ${names}. Ask the user which one. No comparison was used.`,
  );
}

const tripStoreView = (store: TripStore) => ({
  storeId: store.storeId,
  chain: store.chainName,
  store: store.storeName,
  address: `${store.address}, ${store.city}`,
  extraKm: store.distanceKm,
  total: shekels(store.totalAgorot),
  detourFuel: shekels(store.detourAgorot),
  oldPricesAt: store.oldPricesAt,
});

export function registerTripTools({ api, tool, readList, longTimeoutMs }: ToolKit): void {
  tool(
    'set_shopping_mode',
    {
      title: 'Compare a list in stores or online',
      description:
        'Sets how a list is compared from now on, in the app too: in_store (stores near the user) or online (online ' +
        'stores, which are not tied to the saved area). To tell the user online prices against store prices, compare the ' +
        'list in each mode: that is two comparisons, so ask for both first, and set the mode back when done.',
      inputSchema: z.object({ listId, mode: z.enum(['in_store', 'online']) }),
    },
    async ({ listId: id, mode }) => {
      const current = await readList(id);
      if (current.mode === mode) return ok(`"${current.name}" is already compared ${mode}.`, listSummary(current));
      const body = { mode: { before: current.mode, after: mode } };
      const { list } = await api.send(oneListSchema, 'PATCH', `/v1/lists/${id}`, { body });
      return ok(`"${list.name}" is now compared ${mode}.`, listSummary(list));
    },
  );

  tool(
    'find_store_on_the_way',
    {
      title: 'Find a store on the way (uses quota)',
      description:
        'Prices the list at stores on the way between two towns the user names, in place of the saved area: at most 60 km ' +
        'apart, and at most 5 km of extra driving. Uses one comparison from the quota: first call get_quota, tell the ' +
        'user how many remain, and get an explicit yes. Only for a list compared in stores. Ask for towns only, never ' +
        'for a street.',
      inputSchema: z.object({
        listId,
        from: z.string().trim().min(2).max(100).describe('The town the trip starts in, in Hebrew.'),
        to: z.string().trim().min(2).max(100).describe('The town the trip ends in, in Hebrew.'),
        confirmQuotaUse: z.literal(true).describe('true only after the user saw the quota and approved this comparison.'),
        maxStores: z.number().int().min(1).max(10).default(5),
      }),
    },
    async ({ listId: id, from, to, maxStores }) => {
      const list = await readList(id);
      if (!list.canCompare) throw new ToolRefusal('CANNOT_COMPARE', 'This list cannot be compared by this user (locked or not permitted).');
      const place = async (name: string) => oneCity((await api.get(citiesSchema, '/v1/cities', { query: { q: name } })).cities, name);
      const [start, end] = await Promise.all([place(from), place(to)]);
      const point = ({ latitude, longitude }: City) => ({ latitude, longitude });
      const body = { listId: id, revision: list.revision, requestKey: randomUUID(), from: point(start), to: point(end) };
      const { jobId } = await api.send(tripStartSchema, 'POST', '/v1/commute-stops', { body });
      const until = Date.now() + longTimeoutMs;
      for (;;) {
        const job = await api.get(tripJobSchema, `/v1/commute-stops/${jobId}`);
        if (job.state === 'failed')
          throw new ToolRefusal(job.error?.code ?? 'TRIP_FAILED', 'Shukal could not price the trip. No comparison was used. Tell the user to try again later.');
        if (job.result) {
          const { complete, partial, savingAgorot } = job.result;
          return ok('Stores on the way, cheapest first with the detour. extraKm is the driving a stop adds. Partial stores lack some items.', {
            listId: id,
            from: start.name,
            to: end.name,
            complete: complete.slice(0, maxStores).map(tripStoreView),
            partial: partial.slice(0, 3).map(tripStoreView),
            saving: shekels(savingAgorot ?? null),
          });
        }
        if (Date.now() + POLL_MS > until)
          throw new ToolRefusal('TRIP_TIMEOUT', 'Shukal is still pricing the trip. The comparison may have been used: check get_quota before trying again.');
        await wait(POLL_MS);
      }
    },
  );

  tool(
    'find_nearest_store',
    {
      title: 'Find the closest store that has an item',
      description:
        'The closest store outside the saved area with a price for one item of a list, when compare_prices found it at no ' +
        'store of the area. Uses no comparison. Empty when no store within reach has a price for it: that is no proof ' +
        'that it is not sold.',
      inputSchema: z.object({ listId, productId }),
    },
    async ({ listId: id, productId: pid }) => {
      const { store } = await api.send(nearestStoreSchema, 'POST', '/v1/nearest-store', { body: { listId: id, productId: pid } });
      if (!store) return ok('No price was found at a store within reach.', { listId: id, store: null });
      return ok(`The closest store with a price: ${store.chainName}, ${store.city}.`, {
        listId: id,
        store: {
          chain: store.chainName,
          store: store.storeName,
          address: `${store.address}, ${store.city}`,
          distanceKm: store.distanceKm,
          total: shekels(store.lineTotalAgorot),
        },
      });
    },
  );
}
