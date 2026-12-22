/**
 * Test helper (U6): synthetic Shopify list pages and two fake `extractListingFacts` parsers (plugin-contract 0.18.0).
 * The real parsers live in the rulesets (U5b); none is imported here.
 *
 * - `strictFacts`: an all-or-nothing parser as the contract asks (a bad product makes the page unreadable).
 * - `naiveFacts`: a parser that maps whatever it finds, bad products included, or (with `dropBad`) filters them
 *   out. It is what a buggy ruleset would do, and the engine's own check must catch it.
 */
import type { ListingFacts, ListingFactsItem } from '@figurecollecting/scraper-plugin-contract';

export const SHOP_HOST = 'shop.example.test';
export const listUrl = (page: number, limit = 250): string => `https://${SHOP_HOST}/products.json?limit=${limit}&page=${page}`;

/** One Shopify product as products.json lists it. The ids are numbers, as Shopify writes them. */
export const product = (n: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 7_000_000_000_000 + n,
  title: `Figure ${n}`,
  handle: `figure-${n}`,
  published_at: '2026-12-01T10:00:00-05:00',
  tags: ['Pre-Order', `Series ${n % 3}`],
  variants: [
    { id: 40_000_000_000_000 + 2 * n, title: 'Brand New', price: '59.99', compare_at_price: null, available: true },
    { id: 40_000_000_000_001 + 2 * n, title: 'Pre Owned', price: '39.99', compare_at_price: '45.00', available: false },
  ],
  ...over,
});

/** A list body of `count` products starting at `from`. */
export const listBody = (count: number, from = 1, patch: (p: Record<string, unknown>, i: number) => Record<string, unknown> = (p) => p): string =>
  JSON.stringify({ products: Array.from({ length: count }, (_, i) => patch(product(from + i), i)) });

type Raw = Record<string, any>;

const toItem = (p: Raw): ListingFactsItem => {
  const [first, ...rest] = (p.variants as Raw[]).map((v) => ({
    variantId: String(v.id),
    ...(v.title != null ? { title: String(v.title) } : {}),
    ...(v.price != null ? { price: String(v.price) } : {}),
    ...(v.compare_at_price != null ? { compareAt: String(v.compare_at_price) } : {}),
    ...(typeof v.available === 'boolean' ? { available: v.available } : {}),
  }));
  const brandNew = [first, ...rest].find((v) => v.title === 'Brand New');
  return {
    itemId: String(p.id),
    platformProductId: String(p.id),
    handle: p.handle,
    tags: p.tags,
    ...(p.published_at ? { publishedAt: p.published_at } : {}),
    variants: [first, ...rest],
    ...(brandNew ? { primaryVariantId: brandNew.variantId } : {}),
  };
};

/** All or nothing, as the contract asks. */
export const strictFacts = (body: string): ListingFacts => {
  const parsed = JSON.parse(body) as Raw;
  const list = parsed?.products;
  if (!Array.isArray(list) || (list.length === 0 && Object.keys(parsed).length > 1)) return { outcome: 'unreadable', items: [], reason: 'not a list' };
  const seen = new Set<string>();
  for (const p of list as Raw[]) {
    if (!Number.isSafeInteger(p?.id) || !Array.isArray(p.tags) || !Array.isArray(p.variants) || p.variants.length === 0) return { outcome: 'unreadable', items: [] };
    if (seen.has(String(p.id))) return { outcome: 'unreadable', items: [] };
    seen.add(String(p.id));
  }
  return { outcome: 'served', items: (list as Raw[]).map(toItem) };
};

/** Maps whatever it finds. `dropBad`: filters out a product it cannot read (the bug the contract forbids). */
export const naiveFacts = (opts: { dropBad?: boolean } = {}) => (body: string): ListingFacts => {
  const list = ((JSON.parse(body) as Raw).products ?? []) as Raw[];
  const readable = (p: Raw) => Array.isArray(p.variants) && p.variants.length > 0 && Array.isArray(p.tags);
  const kept = opts.dropBad ? list.filter(readable) : list;
  return {
    outcome: 'served',
    items: kept.map((p) => ({
      itemId: String(p.id),
      tags: p.tags,
      variants: (p.variants ?? []).map((v: Raw) => ({ variantId: String(v.id), ...(v.price != null ? { price: v.price } : {}) })),
    })) as ListingFactsItem[],
  };
};
