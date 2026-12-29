import { z } from 'zod';
import { shekels } from './tool-kit.js';

/**
 * The deals beside a price, as Shukal works them out for a comparison line and a checked price: what an applied deal
 * saves, what is missing for one the quantity does not reach, and the product's deal at another chain. Nothing is
 * calculated here. Every field is optional: an API of another version answers as before, without them.
 */

const agorot = z.number().int();
/** A price in shekels as Shukal sends it, "22.00". */
const price = z
  .string()
  .regex(/^\d+(\.\d+)?$/u)
  .transform(value => `₪${Number(value).toFixed(2)}`);

/** From this weight or less the condition is the smallest step of the scale, not an amount to buy. */
const SCALE_STEP_KG = 0.1;

const israelDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' });
/** The last day in Israel on which the deal still holds. */
const lastDayBefore = (end: string) => israelDay.format(new Date(Date.parse(end) - 1));

const lineDeal = z
  .object({
    minQty: z.number().positive(),
    effectiveUnitPrice: price.optional(),
    dealUnitPrice: price.optional(),
    dealTotalForN: price.optional(),
    discountPct: z.string().optional(),
    /** The moment the deal is over: midnight after its last day in Israel. */
    endsOn: z.iso.datetime({ offset: true }).nullable(),
    clubOnly: z.boolean(),
    weighted: z.boolean().optional(),
    minPurchase: price.optional(),
    maxQty: z.number().optional(),
    description: z.string().optional(),
  })
  .transform(deal => {
    const unitPrice = deal.effectiveUnitPrice ?? deal.dealUnitPrice;
    const conditions = deal.weighted
      ? {
          needsKilograms: deal.minQty > SCALE_STEP_KG ? deal.minQty : undefined,
          pricePerKilogram: unitPrice,
          maxKilograms: deal.maxQty,
        }
      : { needsUnits: deal.minQty, unitPrice, totalForUnits: deal.dealTotalForN, maxUnits: deal.maxQty };
    return {
      ...conditions,
      discountPercent: deal.discountPct === undefined ? undefined : Number(deal.discountPct),
      minimumPurchase: deal.minPurchase,
      membersOnly: deal.clubOnly || undefined,
      lastDay: deal.endsOn === null ? undefined : lastDayBefore(deal.endsOn),
      terms: deal.description,
    };
  });
type Deal = z.output<typeof lineDeal>;

/** A shape of another version is left out, so an extra never costs the person the prices. */
const optionalDeal = lineDeal.optional().catch(undefined);
const missingQty = z.number().positive().optional().catch(undefined);

/** What a comparison line may add to its price. */
export const lineDealFields = {
  deal: optionalDeal,
  savingAgorot: agorot.positive().optional().catch(undefined),
  missingQty,
  dealElsewhere: z
    .object({
      storeId: z.string(),
      chainName: z.string(),
      unitPriceAgorot: agorot,
      unitSavingAgorot: agorot,
      deal: lineDeal,
    })
    .optional()
    .catch(undefined),
};
const lineSchema = z.object({ productId: z.string(), name: z.string(), quantity: z.number(), ...lineDealFields });
type Line = z.output<typeof lineSchema>;

/** What a store of a price check may add to its price. */
export const storeDealFields = {
  shelfAgorot: agorot.positive().optional().catch(undefined),
  deal: optionalDeal,
  unmetDeal: z.object({ deal: lineDeal, missingQty: z.number().positive() }).optional().catch(undefined),
};
type StoreDeals = z.output<z.ZodObject<typeof storeDealFields>>;

/** The retailer's own wording stays with the check of one product: a comparison holds many deals at many stores. */
const withoutTerms = ({ terms: _terms, ...deal }: Deal) => deal;

/** The lines of a store with something to say of a deal; undefined when there is none. */
export function dealsView(lines: readonly Line[]) {
  const deals = lines.flatMap(({ productId, name, quantity, deal, savingAgorot, missingQty: missing, dealElsewhere }) => {
    const here = deal && (savingAgorot !== undefined || missing !== undefined);
    if (!here && !dealElsewhere) return [];
    return [
      {
        productId,
        name,
        quantity,
        ...(here && {
          deal: withoutTerms(deal),
          savingInTotal: savingAgorot === undefined ? undefined : shekels(savingAgorot),
          missingQuantity: missing,
        }),
        lowerAtAnotherChain: dealElsewhere && {
          storeId: dealElsewhere.storeId,
          chain: dealElsewhere.chainName,
          unitPrice: shekels(dealElsewhere.unitPriceAgorot),
          savingPerUnit: shekels(dealElsewhere.unitSavingAgorot),
          deal: withoutTerms(dealElsewhere.deal),
        },
      },
    ];
  });
  return deals.length > 0 ? deals : undefined;
}

/** The deal in a checked price, and one that a larger quantity reaches. */
export const checkedDealView = ({ shelfAgorot, deal, unmetDeal }: StoreDeals) => ({
  priceWithoutDeal: deal && shelfAgorot ? shekels(shelfAgorot) : undefined,
  deal,
  dealWithMore: unmetDeal && { missingQuantity: unmetDeal.missingQty, ...unmetDeal.deal },
});
