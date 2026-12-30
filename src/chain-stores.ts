import type { PriceCheckPlace } from './shukal-api.js';

export type ChainStore<T> = T & { chainBranches: number };

/**
 * The first store of each chain, in the order Shukal gave: cheapest first, stores with old prices last. The cheapest
 * branches of an area are often many branches of the same two or three chains at one price, which hid every other chain.
 */
export function onePerChain<T extends PriceCheckPlace>(stores: readonly T[]): ChainStore<T>[] {
  const first = new Map<string, ChainStore<T>>();
  for (const store of stores) {
    const seen = first.get(store.chainName);
    if (seen) seen.chainBranches += 1;
    else first.set(store.chainName, { ...store, chainBranches: 1 });
  }
  return [...first.values()];
}

/** The branches of the chain the caller named: the exact name when there is one, else a name that holds the other. */
export function branchesOf<T extends PriceCheckPlace>(stores: readonly T[], chain: string): T[] {
  const exact = stores.filter(store => store.chainName === chain);
  if (exact.length > 0) return exact;
  return stores.filter(({ chainName }) => chainName.includes(chain) || chain.includes(chainName));
}
