/**
 * Type-test fixture: the list-page facts hook (contract 0.18.0) — the OPTIONAL
 * `ExtractionRuleset.extractListingFacts()` and the `ListingFacts` family it returns, shaped 1:1
 * on fc-ingest-contract 0.14.0 `ListingPage` / `ListingItem` / `ListingVariant`. RED before the
 * 0.18.0 bump (no such exports, and the hook is an excess property); GREEN after.
 * `existing-two-arg-ruleset.ts` stays the guard that a ruleset WITHOUT the hook still compiles.
 */
import type {
  ExtractionRuleset,
  ExtractedData,
  ValidationResult,
  ListingFacts,
  ListingFactsItem,
  ListingFactsOutcome,
  ListingFactsServed,
  ListingFactsUnreadable,
  ListingFactsVariant,
} from '../src/index';
import { LISTING_FACTS_OUTCOMES } from '../src/index';

// --- variants: every amount is the store's raw string token; only variantId is required --------
const brandNew: ListingFactsVariant = {
  variantId: '45123456789012',
  title: 'Brand New',
  price: '129.99',
  compareAt: '149.99',
  available: true,
};
const bare: ListingFactsVariant = { variantId: '45123456789013' };

// @ts-expect-error — a price is the list's raw token, never a parsed number
const numericPrice: ListingFactsVariant = { variantId: '1', price: 12.99 };
// @ts-expect-error — compare-at is a raw token too
const numericCompare: ListingFactsVariant = { variantId: '1', compareAt: 0 };
// @ts-expect-error — `available` is the list's boolean flag, not a word
const wordAvailable: ListingFactsVariant = { variantId: '1', available: 'true' };
// @ts-expect-error — variantId is required
const noVariantId: ListingFactsVariant = { price: '1.00' };
// @ts-expect-error — the variant id is decimal digits as a string, never a JS number
const numericVariantId: ListingFactsVariant = { variantId: 45123456789012 };
// @ts-expect-error — the title is the list's text
const numericTitle: ListingFactsVariant = { variantId: '1', title: 1 };

// --- items: itemId, tags (present, possibly empty) and variants are required -----------------------
const item: ListingFactsItem = {
  itemId: '8123456789012',
  platformProductId: '8123456789012',
  handle: 'noir-black-rabbit-14825',
  tags: ['Pre-Order', 'Figures'],
  publishedAt: '2026-12-01T10:00:00-05:00',
  variants: [brandNew, bare],
  primaryVariantId: '45123456789012',
};
const minimalItem: ListingFactsItem = { itemId: 'noir-black-rabbit-14825', tags: [], variants: [bare] };

// @ts-expect-error — tags is required: a missing tags key is never "no tags" (the page is unreadable)
const noTags: ListingFactsItem = { itemId: 'x', variants: [bare] };
// @ts-expect-error — variants is required
const noVariants: ListingFactsItem = { itemId: 'x', tags: [] };
// @ts-expect-error — itemId is required
const noItemId: ListingFactsItem = { tags: [], variants: [bare] };
// @ts-expect-error — the product number is sent as decimal digits, never a JS number
const numericPpid: ListingFactsItem = { itemId: 'x', platformProductId: 8123456789012, tags: [], variants: [bare] };
// @ts-expect-error — at least one variant: the spine refuses a product with none
const emptyVariants: ListingFactsItem = { itemId: 'x', tags: [], variants: [] };
// @ts-expect-error — itemId is a string token, never a JS number
const numericItemId: ListingFactsItem = { itemId: 8123456789012, tags: [], variants: [bare] };
// @ts-expect-error — the handle is the list's slug text
const numericHandle: ListingFactsItem = { itemId: 'x', handle: 1, tags: [], variants: [bare] };
// A parser builds variants non-empty: a plain array must be checked first, never cast.
function variantsOf(vs: ListingFactsVariant[]): ListingFactsItem['variants'] | undefined {
  // @ts-expect-error — a plain array may be empty, so it is not the non-empty type
  const unchecked: ListingFactsItem['variants'] = vs;
  void unchecked;
  const [first, ...rest] = vs;
  return first === undefined ? undefined : [first, ...rest];
}

// --- the page: SERVED carries every product, UNREADABLE carries none -------------------------------
const served: ListingFactsServed = { outcome: 'served', items: [item, minimalItem] };
const servedEmpty: ListingFacts = { outcome: 'served', items: [] };
const servedWithCurrency: ListingFacts = { outcome: 'served', items: [item], currency: 'USD' };
const unreadable: ListingFactsUnreadable = { outcome: 'unreadable', items: [], reason: 'product 3 has no tags key' };
const unreadableBare: ListingFacts = { outcome: 'unreadable', items: [] };

// @ts-expect-error — an UNREADABLE page never carries a product (never "the page minus the bad one")
const unreadableWithItems: ListingFacts = { outcome: 'unreadable', items: [item] };
// @ts-expect-error — REFUSED is the engine's call from the store's status, never the parser's
const refusedByParser: ListingFacts = { outcome: 'refused', items: [] };
// @ts-expect-error — items is required on SERVED
const servedNoItems: ListingFacts = { outcome: 'served' };
// @ts-expect-error — the outcome is required
const noOutcome: ListingFacts = { items: [] };
// @ts-expect-error — the reason is words, never a code number
const numericReason: ListingFacts = { outcome: 'unreadable', items: [], reason: 3 };
// @ts-expect-error — the currency is the list's ISO 4217 text
const numericCurrency: ListingFacts = { outcome: 'served', items: [], currency: 840 };

// The runtime list of outcomes and the type agree.
const outcomes: readonly ListingFactsOutcome[] = LISTING_FACTS_OUTCOMES;
const firstOutcome: 'served' | 'unreadable' = LISTING_FACTS_OUTCOMES[0];
// Both directions: every listed outcome is a page the union can hold, and the reverse.
declare const listed: ListingFactsOutcome;
declare const held: ListingFacts['outcome'];
const listedIsHeld: ListingFacts['outcome'] = listed;
const heldIsListed: ListingFactsOutcome = held;

// Narrowing on `outcome` exposes the served page's items.
function itemCount(f: ListingFacts): number {
  if (f.outcome === 'served') return f.items.length;
  const none: [] = f.items;
  return none.length;
}

// --- the hook: optional, sync or async, handed the body and the url asked ---------------------------
const base: ExtractionRuleset = {
  siteId: 'sentai',
  version: '0.9.47',
  extract(html: string, url: string): ExtractedData {
    return { source: { site: 'sentai', itemId: '1', extractedAt: new Date().toISOString() }, fields: { html, url }, warnings: [] };
  },
  validate(_data: ExtractedData): ValidationResult {
    return { valid: true, errors: [], warnings: [] };
  },
};

const syncFacts: ExtractionRuleset = {
  ...base,
  extractListingFacts(body: string, url: string): ListingFacts {
    void url;
    return body === '' ? { outcome: 'unreadable', items: [] } : served;
  },
};

const asyncFacts: ExtractionRuleset = {
  ...base,
  async extractListingFacts(body: string): Promise<ListingFacts> {
    void body;
    return { outcome: 'served', items: [minimalItem] };
  },
};

const wrongReturn: ExtractionRuleset = {
  ...base,
  // @ts-expect-error — the hook returns ListingFacts, not the id-only ListingPage of extractListing
  extractListingFacts(_body: string, _url: string) {
    return { items: [{ itemId: 'a' }] };
  },
};

// A caller must treat the hook as optional.
async function callIt(r: ExtractionRuleset): Promise<ListingFacts | undefined> {
  // @ts-expect-error — the hook may be absent: calling it unguarded does not compile
  void r.extractListingFacts('', '');
  return r.extractListingFacts ? await r.extractListingFacts('{"products":[]}', 'https://x.test/products.json?limit=250&page=1') : undefined;
}

void [numericPrice, numericCompare, wordAvailable, noVariantId, noTags, noVariants, noItemId, numericPpid];
void [numericVariantId, numericTitle, emptyVariants, numericItemId, numericHandle, variantsOf, numericReason, numericCurrency];
void [servedEmpty, servedWithCurrency, unreadable, unreadableBare, unreadableWithItems, refusedByParser, servedNoItems, noOutcome];
void [outcomes, firstOutcome, listedIsHeld, heldIsListed, itemCount, syncFacts, asyncFacts, wrongReturn, callIt];
