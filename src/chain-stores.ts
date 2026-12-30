type Branch = { chainName: string };
export type ChainStore<T> = T & { chainBranches: number };

/**
 * The first store of each chain, in the order Shukal gave: cheapest first, then nearest, stores with old prices last. The
 * cheapest branches of an area are often many branches of the same two or three chains, which hid every other chain.
 */
export function onePerChain<T extends Branch>(stores: readonly T[]): ChainStore<T>[] {
  const first = new Map<string, ChainStore<T>>();
  for (const store of stores) {
    const seen = first.get(store.chainName);
    if (seen) seen.chainBranches += 1;
    else first.set(store.chainName, { ...store, chainBranches: 1 });
  }
  return [...first.values()];
}

export const chainNames = (stores: readonly Branch[]) => [...new Set(stores.map(store => store.chainName))];

/** Whether a store is of the chain the caller named: the exact name when a store has it, else a name that holds the other. */
export function ofChain(stores: readonly Branch[], chain: string): (store: Branch) => boolean {
  if (stores.some(store => store.chainName === chain)) return store => store.chainName === chain;
  return ({ chainName }) => chainName.includes(chain) || chain.includes(chainName);
}

/**
 * The stores of a comparison to show: one of each chain, and among the stores that lack items only chains that have no
 * store with everything. With `chain`, all its branches; a chain without a store in the result is `unknown`, and the
 * answer is then the ordinary one, since the comparison was already used.
 */
export function comparedStores<T extends Branch>(result: { complete: T[]; partial: T[] }, chain: string | undefined) {
  if (chain) {
    const wanted = ofChain([...result.complete, ...result.partial], chain);
    const [complete, partial] = [result.complete.filter(wanted), result.partial.filter(wanted)];
    if (complete.length + partial.length > 0) return { complete, partial, view: 'chain' as const };
  }
  const whole = new Set(chainNames(result.complete));
  return {
    complete: onePerChain(result.complete),
    partial: onePerChain(result.partial.filter(store => !whole.has(store.chainName))),
    view: chain ? ('unknown' as const) : ('chains' as const),
  };
}
