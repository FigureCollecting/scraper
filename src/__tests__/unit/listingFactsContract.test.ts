/**
 * plugin-contract 0.18.0: the OPTIONAL `extractListingFacts` hook at runtime, through the engine's
 * real ExtractionRegistry and plugin loader seam. A ruleset without the hook is returned exactly as
 * registered (nothing added, every existing method answers as before); one with it is returned with
 * the hook intact, sync or async, and its result carries the contract's field names.
 */
import {
  ExtractionRuleset,
  ExtractedData,
  LISTING_FACTS_OUTCOMES,
  ListingFacts,
  ListingPage,
  SiteConfig,
  ValidationResult,
} from '@figurecollecting/scraper-plugin-contract';
import { createExtractionRegistry } from '../../services/extractionRegistry';

const LIST_URL = 'https://sentai.example.test/products.json?limit=250&page=1';

function site(): SiteConfig {
  return {
    siteId: 'sentai',
    name: 'Sentai (test)',
    domains: ['sentai.example.test'],
    rateLimit: {
      domain: 'sentai.example.test',
      baseDelayMs: 1000,
      minDelayMs: 500,
      maxDelayMs: 5000,
      backoffMultiplier: 1.5,
      recoveryDivisor: 1.5,
      successThreshold: 3,
    },
    requiresBrowser: false,
    allowedCookies: [],
  };
}

function baseRuleset(): ExtractionRuleset {
  return {
    siteId: 'sentai',
    version: '0.9.46',
    extract(html: string, url: string): ExtractedData {
      return { source: { site: 'sentai', itemId: '42', url, extractedAt: '2026-12-22T11:00:00.000Z' }, fields: { len: html.length }, warnings: [] };
    },
    validate(): ValidationResult {
      return { valid: true, errors: [], warnings: [] };
    },
    extractListing(body: string): ListingPage {
      return { items: [{ itemId: `h${body.length}` }], hasMore: false };
    },
  };
}

const SERVED: ListingFacts = {
  outcome: 'served',
  items: [
    {
      itemId: '8123456789012',
      platformProductId: '8123456789012',
      handle: 'noir-black-rabbit-14825',
      tags: ['Pre-Order'],
      publishedAt: '2026-12-01T10:00:00-05:00',
      variants: [
        { variantId: '45000000000001', title: 'Brand New', price: '129.99', compareAt: '149.99', available: true },
        { variantId: '45000000000002', title: 'Pre Owned', price: '99.00' },
      ],
      primaryVariantId: '45000000000001',
    },
  ],
};

function registered(ruleset: ExtractionRuleset): ExtractionRuleset | undefined {
  const registry = createExtractionRegistry();
  registry.registerSite(site());
  registry.registerRuleset(ruleset);
  return registry.getRulesetForUrl(LIST_URL);
}

describe('plugin-contract 0.18.0 LISTING_FACTS_OUTCOMES', () => {
  it('lists exactly the two outcomes a parser may report, in order (REFUSED is the engine\'s, from the status)', () => {
    expect(LISTING_FACTS_OUTCOMES).toEqual(['served', 'unreadable']);
  });
});

describe('plugin-contract 0.18.0 extractListingFacts (optional hook)', () => {
  it('leaves a ruleset without the hook exactly as registered', async () => {
    const ruleset = baseRuleset();
    const keys = Object.keys(ruleset).sort();
    const got = registered(ruleset);

    expect(got).toBe(ruleset);
    expect(Object.keys(got!).sort()).toEqual(keys);
    expect('extractListingFacts' in got!).toBe(false);
    expect(got!.extractListingFacts).toBeUndefined();
    expect(await got!.extract('<p>', LIST_URL)).toEqual({
      source: { site: 'sentai', itemId: '42', url: LIST_URL, extractedAt: '2026-12-22T11:00:00.000Z' },
      fields: { len: 3 },
      warnings: [],
    });
    expect(await got!.extractListing!('abcd', LIST_URL)).toEqual({ items: [{ itemId: 'h4' }], hasMore: false });
  });

  it('keeps a sync hook and hands back the served page with the contract field names', async () => {
    const seen: Array<[string, string]> = [];
    const got = registered({
      ...baseRuleset(),
      extractListingFacts(body: string, url: string): ListingFacts {
        seen.push([body, url]);
        return SERVED;
      },
    });

    const facts = await got!.extractListingFacts!('{"products":[]}', LIST_URL);

    expect(seen).toEqual([['{"products":[]}', LIST_URL]]);
    expect(facts).toBe(SERVED);
    expect(facts.outcome).toBe('served');
    expect(Object.keys(facts.items[0]).sort()).toEqual(
      ['handle', 'itemId', 'platformProductId', 'primaryVariantId', 'publishedAt', 'tags', 'variants'],
    );
    expect(Object.keys(facts.items[0].variants[0]).sort()).toEqual(['available', 'compareAt', 'price', 'title', 'variantId']);
    // the existing hooks are untouched by the new one
    expect(await got!.extractListing!('ab', LIST_URL)).toEqual({ items: [{ itemId: 'h2' }], hasMore: false });
  });

  it('keeps an async hook that reports an unreadable page with no items', async () => {
    const got = registered({
      ...baseRuleset(),
      async extractListingFacts(): Promise<ListingFacts> {
        return { outcome: 'unreadable', items: [], reason: 'product 2 has no tags key' };
      },
    });

    const facts = await got!.extractListingFacts!('{"products":[{}]}', LIST_URL);

    expect(facts).toEqual({ outcome: 'unreadable', items: [], reason: 'product 2 has no tags key' });
    expect(LISTING_FACTS_OUTCOMES).toContain(facts.outcome);
  });
});
