import { z } from 'zod';
import { shekels } from './tool-kit.js';

/** The price a product page leads with, its deal and its price in one city, as the public price tools say them. */

export const time = z.iso.datetime();
const agorot = z.number().int().positive();

/** A deal open to everyone. `needsUnits` above 1: the price holds only for a person who buys that many. */
const deal = z
  .object({
    needsUnits: z.number().positive(),
    unitPriceAgorot: agorot,
    totalAgorot: agorot.optional(),
    discountPct: z.number().optional(),
    maxRedemptions: z.number().optional(),
    maxUnits: z.number().optional(),
    lastDay: z.iso.date(),
    terms: z.string(),
  })
  .transform(({ unitPriceAgorot, totalAgorot, discountPct, ...terms }) => ({
    ...terms,
    unitPrice: shekels(unitPriceAgorot),
    totalForUnits: totalAgorot === undefined ? undefined : shekels(totalAgorot),
    discountPercent: discountPct,
  }));

export const leadPrice = z
  .object({
    priceAgorot: agorot,
    chain: z.string().min(1),
    cheapest: z.boolean(),
    checkedAt: time,
    tooOldToCompare: z.boolean().optional(),
    deal: deal.optional(),
    lowerAtSomeBranches: z
      .object({ priceAgorot: agorot, chain: z.string().min(1), branches: z.number().int(), deal: deal.optional() })
      .transform(({ priceAgorot, ...lower }) => ({ price: shekels(priceAgorot), ...lower }))
      .optional(),
  })
  .transform(({ priceAgorot, ...lead }) => ({ price: shekels(priceAgorot), ...lead }));

const cityPrice = z
  .object({
    chain: z.string().min(1),
    priceAgorot: agorot,
    shelfAgorot: agorot,
    checkedAt: time,
    tooOldToCompare: z.boolean().optional(),
    deal: deal.optional(),
  })
  .transform(({ priceAgorot, shelfAgorot, ...row }) => ({
    price: shekels(priceAgorot),
    priceWithoutDeal: row.deal && shekels(shelfAgorot),
    ...row,
  }));

/** Only the rows with everything a price needs, its chain and its date first of all; any other row is left out. */
export const complete = <S extends z.ZodType>(row: S) =>
  z.array(z.unknown()).transform(rows =>
    rows.flatMap(item => {
      const parsed = row.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    }),
  );

/** Counts and a change of the page, which `onThePage` says in words. */
const count = z.number().int().positive().optional();
export const onPage = z.object({
  deals: count,
  change: z.object({ days: z.number().int().positive(), agorot: z.number().int() }).optional(),
  family: count,
  onlineChains: count,
});

export const cityOffer = z.object({
  name: z.string(),
  url: z.url(),
  cheapestKnown: z.boolean(),
  prices: complete(cityPrice),
});
