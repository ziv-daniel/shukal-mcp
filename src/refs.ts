import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Server-minted, stateless handles (2026-07-28 statelessness: cross-call state travels as tool arguments).
 * A product reference is only produced by a tool that read the product from Shukal (search, substitutes), so a
 * model cannot add a product id it made up: an id without a valid reference is refused before any API call.
 * The reference is integrity protected with HMAC-SHA-256; it is not secret and grants nothing on its own.
 */
export class RefSigner {
  constructor(private readonly secret: string) {}

  /**
   * A signer whose key is derived from the caller's own access token. Used for confirmations: it needs no shared
   * secret, so it verifies on any process or after a restart (PRODUCT_REF_SECRET may be unset, giving every
   * process its own random key), and a state minted for one user never verifies for another.
   */
  static forToken(token: string): RefSigner {
    return new RefSigner(createHmac('sha256', 'shukal-mcp-confirmation').update(token).digest('base64url'));
  }

  private mac(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('base64url').slice(0, 22);
  }

  private sign(payload: string): string {
    return `${Buffer.from(payload).toString('base64url')}.${this.mac(payload)}`;
  }

  private open(ref: string): string | null {
    const [body, mac] = ref.split('.');
    if (!body || !mac) return null;
    const payload = Buffer.from(body, 'base64url').toString();
    const expected = Buffer.from(this.mac(payload));
    const given = Buffer.from(mac);
    return expected.length === given.length && timingSafeEqual(expected, given) ? payload : null;
  }

  /** A reference to a catalogue product, for add_items. */
  product(productId: string): string {
    return this.sign(`p|${productId}`);
  }

  productId(ref: string): string | null {
    const payload = this.open(ref);
    return payload?.startsWith('p|') ? payload.slice(2) : null;
  }

  /** A reference to an all-brands concept, for add_all_brands_item. */
  concept(conceptId: string): string {
    return this.sign(`u|${conceptId}`);
  }

  conceptId(ref: string): string | null {
    const payload = this.open(ref);
    return payload?.startsWith('u|') ? payload.slice(2) : null;
  }

  /**
   * The signed requestState of one confirmation round (personConfirms): the action (bound to its list, the list's
   * revision and the items) and the time it expires.
   */
  confirmation(action: string, expiresAt: number): string {
    return this.sign(`c|${JSON.stringify([action, expiresAt])}`);
  }

  confirmationOf(state: string): { action: string; expiresAt: number } | null {
    const payload = this.open(state);
    if (!payload?.startsWith('c|')) return null;
    const [action, expiresAt] = JSON.parse(payload.slice(2)) as [string, number];
    return { action, expiresAt };
  }

  /** A reference to one substitute offered for one original product, for choose_substitute. */
  substitute(originalId: string, substituteId: string): string {
    return this.sign(`s|${JSON.stringify([originalId, substituteId])}`);
  }

  substitutePair(ref: string): { originalId: string; substituteId: string } | null {
    const payload = this.open(ref);
    if (!payload?.startsWith('s|')) return null;
    const [originalId, substituteId] = JSON.parse(payload.slice(2)) as [string, string];
    return { originalId, substituteId };
  }
}
