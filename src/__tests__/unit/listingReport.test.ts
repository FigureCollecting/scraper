/**
 * U6 LIST-REPORT: every store list page /catalog reads is sent to the spine as one ReportListingPage, and nothing
 * about the /catalog answer depends on it. The real route, catalog runtime and ListingReport run; the store's
 * transport, the ruleset's facts parser (a fake implementing the plugin-contract 0.18.0 hook) and the spine (a
 * recording sender) are fakes. No network.
 */
import express from 'express';
import request from 'supertest';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { ListingPageAckSchema, ListingPageOutcome, ListingPageSchema, type ListingPage } from '@figurecollecting/ingest-contract';
import { assembleCatalog } from '../../driver/assembleCatalog';
import { buildProfileRegistry } from '../../driver/profileRegistry';
import { createCatalogRoute } from '../../routes/catalog';
import { ChallengeCooldown } from '../../services/challengeCooldown';
import { MaxPagesGuard } from '../../services/maxPagesGuard';
import {
  ListingReport,
  MAX_LIST_REPORTS_IN_FLIGHT,
  MAX_LISTING_MESSAGE_BYTES,
  MAX_REPORTED_PAGE_BYTES,
  LIST_REPORT_DRAIN_MS,
  checkFacts,
  drainListingReport,
  getListingReport,
  listingReportView,
  parseListSweep,
  setListingReport,
  LIST_REPORT_ENV,
  type ListingSender,
} from '../../services/listingReport';
import type { ListingSendOutcome } from '../../services/listingReporter';
import { CHECKS } from '../helpers/browserCheckPages';
import { SHOP_HOST as HOST, listBody, listUrl, naiveFacts, product, strictFacts } from '../helpers/listingFactsRuleset';
import { listingPageFaults } from '../helpers/listingPageContract';

const T0 = Date.parse('2026-12-22T11:00:00.000Z');
const SWEEP = '2026-12-22T10:30:00.123Z';

type Answer = { status?: number; body: string; finalUrl?: string } | string;

/** Contract faults of every page any test sent (listingPageContract.ts); checked empty after each test. */
let contractFaults: string[] = [];

/** The spine: records every page; `hang` never answers; `script` answers per call. */
function spine(o: { hang?: boolean; disabled?: boolean; result?: ListingSendOutcome['result'] } = {}) {
  const pages: ListingPage[] = [];
  let disabled = o.disabled ?? false;
  const sender: ListingSender = {
    get disabled() { return disabled; },
    send: async (page) => {
      pages.push(page);
      contractFaults.push(...listingPageFaults(page));
      if (o.hang) return new Promise(() => undefined);
      if (o.result === 'disabled') { disabled = true; return { result: 'disabled', tries: 1 }; }
      if (o.result === 'lost' || o.result === 'invalid') return { result: o.result, tries: o.result === 'lost' ? 8 : 1 };
      const n = page.items.length;
      return { result: 'acked', tries: 1, ack: create(ListingPageAckSchema, { written: n }), conserved: true };
    },
  };
  return { sender, pages };
}

const shop = (siteId = 'shop', urlTemplate = `https://${HOST}/products.json?limit=250&page={page}`, extra: Record<string, unknown> = {}, listing: Record<string, unknown> = {}) => ({
  siteId, name: siteId, domains: [HOST], requiresBrowser: false, allowedCookies: [], searchFetch: { transport: 'http' },
  rateLimit: { domain: HOST, baseDelayMs: 0, minDelayMs: 0, maxDelayMs: 100, backoffMultiplier: 2, recoveryDivisor: 2, successThreshold: 3 },
  retrieval: { byId: { urlTemplate: `https://${HOST}/products/{id}.js` }, byListing: { urlTemplate, order: 'newest', ...listing }, ...extra },
}) as any;

let logs: string[];

function engine(answer: (page: number, url: string) => Answer | Promise<Answer>, o: {
  report?: string | null; caps?: any[]; facts?: ((body: string, url: string) => unknown) | null; sender?: ListingSender;
  cooldown?: ChallengeCooldown; guard?: MaxPagesGuard; now?: () => number;
} = {}) {
  const s = spine();
  const sender = o.sender ?? s.sender;
  const clock = { now: T0 };
  const report = o.report === null ? undefined : new ListingReport(o.report ?? 'shop', { sender, now: o.now ?? (() => clock.now) });
  const fetched: string[] = [];
  const fetch = async (url: string) => { fetched.push(url); return answer(Number(new URL(url).searchParams.get('page')), url); };
  const extractListing = (body: string) => {
    const list = JSON.parse(body).products ?? [];
    return { items: list.map((p: any) => ({ itemId: String(p.handle) })), hasMore: list.length > 0 };
  };
  const facts = o.facts === undefined ? strictFacts : o.facts;
  const catalog = assembleCatalog({
    profiles: buildProfileRegistry(o.caps ?? [shop()]),
    getRulesetForUrl: () => ({
      siteId: 'shop', version: '1.2.3', extract: jest.fn(), validate: jest.fn(), extractListing,
      extractSeedList: extractListing,
      ...(facts ? { extractListingFacts: facts } : {}),
    }) as any,
    fetchSearch: fetch as any,
    fetchSearchDetail: fetch as any,
    challengeCooldown: o.cooldown ?? new ChallengeCooldown({ now: () => T0, windowMs: 30 * 60_000 }),
    cfCookieStore: { cookiesFor: () => undefined, markStale: jest.fn(), markFresh: jest.fn() } as any,
    maxPagesGuard: o.guard ?? new MaxPagesGuard(undefined),
    ...(report ? { listingReport: report } : {}),
  });
  const app = express();
  app.use('/', createCatalogRoute(catalog));
  const get = async (page = 1, headers: Record<string, string> = {}, store = 'shop') => {
    const res = await request(app).get(`/catalog?store=${store}&page=${page}`).set(headers);
    return { status: res.status, text: res.text };
  };
  const settled = async () => { await report?.settled(); };
  return { get, settled, pages: s.pages, report, fetched, clock, catalog, app };
}

const sweepHeaders = (start = false) => ({ 'x-list-axis': 'backfill', 'x-list-sweep': SWEEP, ...(start ? { 'x-list-sweep-start': '1' } : {}) });

beforeEach(() => {
  logs = [];
  contractFaults = [];
  setListingReport(null);
  delete process.env[LIST_REPORT_ENV];
  delete process.env.SCRAPE_HOST_PAUSE;
  for (const level of ['log', 'warn', 'error', 'info'] as const) jest.spyOn(console, level).mockImplementation((m: unknown) => { logs.push(String(m)); });
});
afterEach(() => {
  jest.restoreAllMocks();
  setListingReport(null);
  delete process.env[LIST_REPORT_ENV];
  // Every page any test handed the spine is one the contract accepts.
  expect(contractFaults).toEqual([]);
});

describe('the contract mirror itself', () => {
  it('names each structural fault of the 0.14.0 contract', () => {
    const ok = create(ListingPageSchema, { site: 's', url: 'u', page: 1, pageLimit: 1, readAt: SWEEP, outcome: ListingPageOutcome.SERVED, httpStatus: 200, items: [{ itemId: 'a', tags: {}, variants: [{ variantId: '1' }] }] });
    expect(listingPageFaults(ok)).toEqual([]);
    const bad = create(ListingPageSchema, {
      site: '', url: '', page: 0, pageLimit: 0, readAt: 'nope', outcome: ListingPageOutcome.UNSPECIFIED, httpStatus: 0, sweepId: 'x'.repeat(129),
      items: [{ itemId: '', variants: [] }, { itemId: '', tags: {}, variants: [{ variantId: '' }, { variantId: '' }], primaryVariantId: '9' }],
    });
    // 10 page faults; item 1: empty id, absent tags, no variants; item 2: repeated id, empty and repeated variant id, primary.
    expect(listingPageFaults(bad)).toHaveLength(17);
    expect(listingPageFaults(create(ListingPageSchema, { ...ok, outcome: ListingPageOutcome.REFUSED, httpStatus: 403 }))).toEqual(['items on a page that was not served']);
    expect(listingPageFaults(create(ListingPageSchema, { ...ok, httpStatus: 302 }))).toEqual(['SERVED without a 2xx']);
  });
});

describe('L2: a served page is one call with every page fact', () => {
  it('site, the url asked, page, page_limit from the url, read_at once, SERVED, the status, ruleset version, items in list order, no currency', async () => {
    const tpl = `https://${HOST}/products.json?limit=50&page={page}`;
    const e = engine(() => ({ status: 200, body: listBody(50, 101) }), { caps: [shop('shop', tpl)] });
    const answered = await e.get(3, sweepHeaders());
    e.clock.now += 5_000; // the parse and the send happen after; read_at is the answer's time
    await e.settled();
    expect(answered.status).toBe(200);
    expect(e.pages).toHaveLength(1);
    const p = e.pages[0];
    expect(p).toMatchObject({
      site: 'shop', url: listUrl(3, 50), page: 3, pageLimit: 50, readAt: new Date(T0).toISOString(),
      outcome: ListingPageOutcome.SERVED, httpStatus: 200, sweepId: SWEEP, rulesetVersion: '1.2.3',
    });
    expect(p.currency).toBeUndefined();
    expect(p.items.map((i) => i.itemId)).toEqual(Array.from({ length: 50 }, (_, i) => String(7_000_000_000_000 + 101 + i)));
    expect(p.items[0]).toMatchObject({
      platformProductId: '7000000000101', handle: 'figure-101', publishedAt: '2026-12-01T10:00:00-05:00',
      tags: { values: ['Pre-Order', 'Series 2'] }, primaryVariantId: '40000000000202',
    });
    expect(p.items[0].variants).toEqual([
      expect.objectContaining({ variantId: '40000000000202', title: 'Brand New', price: '59.99', available: true }),
      expect.objectContaining({ variantId: '40000000000203', title: 'Pre Owned', price: '39.99', compareAt: '45.00', available: false }),
    ]);
    expect(p.items[0].variants[0].compareAt).toBeUndefined();
    expect(logs).toContainEqual(expect.stringContaining('[LIST-REPORT] sent shop page 3: SERVED status=200 items=50'));
    expect(e.report!.view()).toMatchObject({ sent: 1, outcomes: { served: 1, refused: 0, unreadable: 0 }, acked: { pages: 1, written: 50 } });
  });

  it('a page read without a sweep header goes alone (no sweep_id)', async () => {
    const e = engine(() => ({ status: 200, body: listBody(3) }));
    await e.get(1, { 'x-list-axis': 'recent' });
    await e.settled();
    expect(e.pages[0].sweepId).toBeUndefined();
  });

  it('a served page whose finalUrl is the www. name of the same page is the page asked for', async () => {
    const e = engine(() => ({ status: 200, body: listBody(3), finalUrl: `https://www.${HOST}/products.json?limit=250&page=1` }));
    await e.get(1);
    await e.settled();
    expect(e.pages).toHaveLength(1);
  });
});

describe('L3: a page is never sent short by a dropped product', () => {
  const full = (patch: (p: Record<string, unknown>, i: number) => Record<string, unknown>) => listBody(250, 1, patch);
  it.each([
    ['one product without its tags key', full((p, i) => (i === 137 ? { ...p, tags: undefined } : p)), 'badItem'],
    ['one product with no variants', full((p, i) => (i === 3 ? { ...p, variants: [] } : p)), 'badVariant'],
    ['a repeated product', full((p, i) => (i === 249 ? product(1) : p)), 'duplicateId'],
    ['an id beyond 2^53', full((p, i) => (i === 0 ? { ...p, id: 2 ** 53 + 1 } : p)), 'unsafeId'],
  ])('%s, through a naive parser that maps it anyway: UNREADABLE, 0 items', async (_name, body, reason) => {
    const e = engine(() => ({ status: 200, body }), { facts: naiveFacts() });
    await e.get(2, sweepHeaders());
    await e.settled();
    expect(e.pages).toHaveLength(1);
    expect(e.pages[0]).toMatchObject({ outcome: ListingPageOutcome.UNREADABLE, items: [], httpStatus: 200, sweepId: SWEEP });
    expect(e.report!.view().unreadable[reason as 'badItem']).toBe(1);
  });

  it('a parser that FILTERS the bad product out (249 of 250) is caught by the product count: UNREADABLE', async () => {
    const e = engine(() => ({ status: 200, body: full((p, i) => (i === 10 ? { ...p, tags: undefined } : p)) }), { facts: naiveFacts({ dropBad: true }) });
    await e.get(2);
    await e.settled();
    expect(e.pages[0]).toMatchObject({ outcome: ListingPageOutcome.UNREADABLE, items: [] });
    expect(e.report!.view().unreadable.countMismatch).toBe(1);
  });

  it('a Throttled body that a parser reads as an empty list: UNREADABLE, never an empty SERVED page', async () => {
    const e = engine(() => ({ status: 200, body: '{"errors":"Throttled","products":[]}' }), { facts: naiveFacts() });
    await e.get(4, sweepHeaders());
    await e.settled();
    expect(e.pages[0]).toMatchObject({ outcome: ListingPageOutcome.UNREADABLE, items: [] });
    expect(e.report!.view().unreadable.notAList).toBe(1);
  });

  it('the strict parser\'s own unreadable answer goes as UNREADABLE', async () => {
    const e = engine(() => ({ status: 200, body: full((p, i) => (i === 7 ? { ...p, variants: [] } : p)) }));
    await e.get(2);
    await e.settled();
    expect(e.pages[0]).toMatchObject({ outcome: ListingPageOutcome.UNREADABLE, items: [] });
    expect(e.report!.view().unreadable.parser).toBe(1);
  });

  it('a parser that throws: UNREADABLE is sent, /catalog answers as before', async () => {
    const plain = engine(() => ({ status: 200, body: listBody(3) }), { report: null });
    const e = engine(() => ({ status: 200, body: listBody(3) }), { facts: () => { throw new Error('parser bug'); } });
    expect(await e.get()).toEqual(await plain.get());
    await e.settled();
    expect(e.pages[0]).toMatchObject({ outcome: ListingPageOutcome.UNREADABLE, items: [] });
    expect(e.report!.view().unreadable.parserError).toBe(1);
  });

  it('an empty list after page 1 is an EMPTY SERVED page (the end), and a FULL page of 250 is sent whole', async () => {
    const e = engine((page) => ({ status: 200, body: page === 1 ? listBody(250) : listBody(0) }));
    await e.get(1);
    await e.settled();
    await e.get(2);
    await e.settled();
    expect(e.pages.map((p) => [p.outcome, p.items.length])).toEqual([[ListingPageOutcome.SERVED, 250], [ListingPageOutcome.SERVED, 0]]);
  });
});

describe('checkFacts: every structural rule of the contract, against untrusted parser output', () => {
  const url = 'https://shop.example.test/list?limit=5&page=1';
  const item = (over: Record<string, unknown> = {}) => ({ itemId: 'a', tags: [], variants: [{ variantId: '1' }], ...over });
  const served = (...items: unknown[]) => ({ outcome: 'served', items });
  it.each([
    ['not an object', null, 'malformed'],
    ['no items array', { outcome: 'served' }, 'malformed'],
    ['an unknown outcome', { outcome: 'refused', items: [] }, 'malformed'],
    ['more items than page_limit', served(...[1, 2, 3, 4, 5, 6].map((n) => item({ itemId: String(n) }))), 'overLimit'],
    ['an item that is not an object', served('a'), 'badItem'],
    ['an empty item id', served(item({ itemId: '' })), 'badItem'],
    ['a numeric item id', served(item({ itemId: 5 })), 'badItem'],
    ['a NUL in an item id', served(item({ itemId: 'a\u0000b' })), 'badItem'],
    ['a lone surrogate in a tag', served(item({ tags: ['ok', '\uD800'] })), 'badItem'],
    ['a non-string tag', served(item({ tags: [1] })), 'badItem'],
    ['a non-string handle', served(item({ handle: 7 })), 'badItem'],
    ['a non-string published_at', served(item({ publishedAt: 7 })), 'badItem'],
    ['a platform product id that is not digits', served(item({ platformProductId: 'x1' })), 'unsafeId'],
    ['a platform product id past 2^53', served(item({ platformProductId: '9007199254740993' })), 'unsafeId'],
    ['a digit item id past 2^53', served(item({ itemId: '9007199254740993' })), 'unsafeId'],
    ['variants not an array', served(item({ variants: 'x' })), 'badVariant'],
    ['a variant that is not an object', served(item({ variants: [null] })), 'badVariant'],
    ['a variant id that is not digits', served(item({ variants: [{ variantId: 'v1' }] })), 'badVariant'],
    ['a repeated variant id', served(item({ variants: [{ variantId: '1' }, { variantId: '1' }] })), 'badVariant'],
    ['a numeric price', served(item({ variants: [{ variantId: '1', price: 12.99 }] })), 'badVariant'],
    ['a non-string title', served(item({ variants: [{ variantId: '1', title: 3 }] })), 'badVariant'],
    ['a non-string compare-at', served(item({ variants: [{ variantId: '1', compareAt: 3 }] })), 'badVariant'],
    ['an available that is not a boolean', served(item({ variants: [{ variantId: '1', available: 'true' }] })), 'badVariant'],
    ['a primary variant naming none of its variants', served(item({ primaryVariantId: '2' })), 'badPrimary'],
    ['a primary variant that is not a string', served(item({ primaryVariantId: 1 })), 'badPrimary'],
  ])('%s → %s', (_name, facts, reason) => {
    expect(checkFacts(facts, 5, url, '')).toEqual({ ok: false, reason });
  });

  it('a products.json body that is not JSON, or has no products list → notAList', () => {
    const json = 'https://shop.example.test/products.json?limit=5&page=1';
    expect(checkFacts(served(), 5, json, '<html>')).toEqual({ ok: false, reason: 'notAList' });
    expect(checkFacts(served(), 5, json, '{"items":[]}')).toEqual({ ok: false, reason: 'notAList' });
    expect(checkFacts(served(), 5, json, '[]')).toEqual({ ok: false, reason: 'notAList' });
  });

  it('a list at another path is trusted to its parser for the count, and every optional field is optional', () => {
    const out = checkFacts(served(item(), item({ itemId: 'b', variants: [{ variantId: '2', price: '0.00', compareAt: '', available: false, title: 'T' }] })), 5, url, 'not json');
    expect(out).toMatchObject({ ok: true, items: [{ itemId: 'a' }, { itemId: 'b' }] });
    const wire = create(ListingPageSchema, { site: 's', url, page: 1, pageLimit: 5, readAt: 'x', outcome: ListingPageOutcome.SERVED, httpStatus: 200, items: (out as any).items });
    expect(wire.items[1].variants[0]).toMatchObject({ price: '0.00', compareAt: '', available: false, title: 'T' });
    expect(wire.items[0].variants[0].price).toBeUndefined();
    expect(wire.items[0].tags).toEqual(expect.objectContaining({ values: [] }));
  });
});

describe('L5: refusals', () => {
  it.each([[403], [404], [429], [503]])('the store answers %p: REFUSED with that status and no items', async (status) => {
    const e = engine(() => ({ status, body: 'no' }));
    await e.get(5, sweepHeaders());
    await e.settled();
    expect(e.pages).toHaveLength(1);
    expect(e.pages[0]).toMatchObject({ outcome: ListingPageOutcome.REFUSED, httpStatus: status, items: [], sweepId: SWEEP, pageLimit: 250 });
  });

  it.each(CHECKS)('a browser check answered 200 (%s) stays REFUSED with 200', async (_name, page) => {
    const e = engine(() => ({ status: 200, body: page }));
    await e.get(2, sweepHeaders());
    await e.settled();
    expect(e.pages[0]).toMatchObject({ outcome: ListingPageOutcome.REFUSED, httpStatus: 200, items: [] });
  });

  it('a 2xx that is not JSON at a .json address: UNREADABLE with its status', async () => {
    const e = engine(() => ({ status: 200, body: '<html>maintenance</html>' }));
    await e.get(2);
    await e.settled();
    expect(e.pages[0]).toMatchObject({ outcome: ListingPageOutcome.UNREADABLE, httpStatus: 200, items: [] });
    expect(e.report!.view().unreadable.engine).toBe(1);
  });

  it('a 2xx with an empty body: UNREADABLE', async () => {
    const e = engine(() => ({ status: 200, body: '' }));
    await e.get(2);
    await e.settled();
    expect(e.pages[0]).toMatchObject({ outcome: ListingPageOutcome.UNREADABLE, httpStatus: 200 });
  });

  it('the platform\'s page cap (a 400 past page 100 of 250): REFUSED 400, and /catalog still says pageCap', async () => {
    const e = engine(() => ({ status: 400, body: '{"errors":"page"}' }));
    const out = await e.get(101);
    await e.settled();
    expect(JSON.parse(out.text)).toMatchObject({ pageCap: true, items: [] });
    expect(e.pages[0]).toMatchObject({ outcome: ListingPageOutcome.REFUSED, httpStatus: 400, page: 101 });
  });

  it.each([
    ['a refusal', CHECKS[0][1]],
    ['a list', listBody(3)],
    ['a non-JSON body', '<html>'],
  ])('status-blind (a bare body from the browser lane), %s: nothing sent, counted', async (_name, body) => {
    const e = engine(() => body);
    await e.get(2, sweepHeaders());
    await e.settled();
    expect(e.pages).toHaveLength(0);
    expect(e.report!.view().skipped.statusBlind).toBe(1);
  });

  it('a page redirected to another store, list or page: nothing sent, counted', async () => {
    for (const finalUrl of [`https://other.example.test/products.json?limit=250&page=2`, `https://${HOST}/collections/x/products.json?limit=250&page=2`, `https://${HOST}/products.json?limit=250&page=1`, 'not a url']) {
      const e = engine(() => ({ status: 200, body: listBody(3), finalUrl }));
      await e.get(2);
      await e.settled();
      expect(e.pages).toHaveLength(0);
      expect(e.report!.view().skipped.redirected).toBe(1);
    }
  });

  it('a refused page that was redirected is not sent either', async () => {
    const e = engine(() => ({ status: 403, body: 'no', finalUrl: 'https://other.example.test/' }));
    await e.get(2);
    await e.settled();
    expect(e.pages).toHaveLength(0);
  });
});

describe('L1: no report without a store answer', () => {
  it('the maxPages guard\'s synthesized page: no fetch, no call', async () => {
    const e = engine(() => ({ status: 200, body: listBody(3) }), { caps: [shop('shop', undefined, {}, { maxPages: 2 })], guard: new MaxPagesGuard('shop') });
    const out = await e.get(3, sweepHeaders());
    await e.settled();
    expect(JSON.parse(out.text)).toMatchObject({ items: [], hasMore: false });
    expect([e.fetched.length, e.pages.length]).toEqual([0, 0]);
  });

  it('a cooling host: no fetch, no call', async () => {
    const cooldown = new ChallengeCooldown({ now: () => T0, windowMs: 30 * 60_000 });
    cooldown.open(HOST, 'test');
    const e = engine(() => ({ status: 200, body: listBody(3) }), { cooldown });
    expect((await e.get(2, sweepHeaders())).status).toBe(503);
    await e.settled();
    expect([e.fetched.length, e.pages.length]).toEqual([0, 0]);
  });

  it('a transport error: no call', async () => {
    const e = engine(() => { throw new Error('ECONNRESET'); });
    expect((await e.get(2, sweepHeaders())).status).toBe(502);
    await e.settled();
    expect(e.pages).toHaveLength(0);
  });

  it('a timeout: no call', async () => {
    process.env.CATALOG_STORE_TIMEOUT_MS = '1000';
    try {
      const e = engine(() => new Promise<Answer>(() => undefined));
      expect((await e.get(2, sweepHeaders())).status).toBe(502);
      await e.settled();
      expect(e.pages).toHaveLength(0);
    } finally {
      delete process.env.CATALOG_STORE_TIMEOUT_MS;
    }
  });

  it('the id-range, seed and rotating axes: no call, though the seed list is a products.json page', async () => {
    const seedUrl = `https://${HOST}/collections/new/products.json?limit=250`;
    const caps = shop('shop', undefined, {
      seedLists: [{ id: 'new', url: seedUrl, cadence: 'daily' }],
      rotatingSeedLists: [{ id: 'rot', url: `https://${HOST}/collections/rot/products.json?limit=250`, group: 'g', order: 1 }],
    });
    const e = engine(() => ({ status: 200, body: listBody(3) }), { caps: [caps] });
    await request(e.app).get('/catalog?store=shop&range=1&from=10&count=5');
    await e.catalog.seed('shop', 'new');
    await e.catalog.rotatingSeed('shop', 'rot');
    await e.settled();
    expect(e.fetched).toEqual([seedUrl, `https://${HOST}/collections/rot/products.json?limit=250`]);
    expect(e.pages).toHaveLength(0);
  });
});

describe('the sweep id', () => {
  it('a sweep-start read SERVED with products carries the id', async () => {
    const e = engine(() => ({ status: 200, body: listBody(3) }));
    await e.get(1, sweepHeaders(true));
    await e.settled();
    expect(e.pages[0].sweepId).toBe(SWEEP);
  });

  it.each([
    ['refused', { status: 403, body: 'no' }],
    ['empty', { status: 200, body: listBody(0) }],
    ['unreadable', { status: 200, body: '<html>' }],
  ])('a sweep-start read %s goes alone', async (_name, answer) => {
    const e = engine(() => answer);
    await e.get(1, sweepHeaders(true));
    await e.settled();
    expect(e.pages).toHaveLength(1);
    expect(e.pages[0].sweepId).toBeUndefined();
  });

  it.each([
    ['refused', { status: 403, body: 'no' }],
    ['unreadable', { status: 200, body: '<html>' }],
    ['empty', { status: 200, body: listBody(0) }],
  ])('a read inside a sweep %s keeps the id (it counts as missing until served again)', async (_name, answer) => {
    const e = engine(() => answer);
    await e.get(4, sweepHeaders());
    await e.settled();
    expect(e.pages[0].sweepId).toBe(SWEEP);
  });

  it.each([
    ['not an ISO instant', { 'x-list-sweep': 'yesterday' }],
    ['no milliseconds', { 'x-list-sweep': '2026-12-22T10:30:00Z' }],
    ['an impossible date', { 'x-list-sweep': '2026-13-45T10:30:00.000Z' }],
    ['too long', { 'x-list-sweep': `${SWEEP}x` }],
    ['a start flag without an id', { 'x-list-sweep-start': '1' }],
    ['a start flag that is not 1', { 'x-list-sweep': SWEEP, 'x-list-sweep-start': 'yes' }],
  ])('a malformed header (%s): the page goes alone, counted, and /catalog answers the same', async (_name, headers) => {
    const plain = engine(() => ({ status: 200, body: listBody(3) }), { report: null });
    const e = engine(() => ({ status: 200, body: listBody(3) }));
    expect(await e.get(2, headers)).toEqual(await plain.get(2));
    await e.settled();
    expect(e.pages[0].sweepId).toBeUndefined();
    expect(e.report!.view().skipped.badSweepHeader).toBe(1);
  });

  it('parseListSweep', () => {
    expect(parseListSweep(undefined, undefined)).toBeUndefined();
    expect(parseListSweep(SWEEP, undefined)).toEqual({ id: SWEEP, start: false });
    expect(parseListSweep(SWEEP, '1')).toEqual({ id: SWEEP, start: true });
    expect(parseListSweep('x', undefined)).toBe('bad');
  });
});

describe('L8: /catalog is never delayed or broken', () => {
  it('a hung spine: every answer comes at once and is the same as with reporting off', async () => {
    const hung = spine({ hang: true });
    const off = engine((page) => ({ status: 200, body: listBody(250, page * 1000) }), { report: null });
    const on = engine((page) => ({ status: 200, body: listBody(250, page * 1000) }), { sender: hung.sender });
    const time = async (e: typeof on) => {
      const answers: object[] = [];
      const t = performance.now();
      for (const page of [1, 2, 3, 4, 5]) answers.push(await e.get(page, sweepHeaders()));
      return { ms: performance.now() - t, answers };
    };
    await time(off); // warm
    const a = await time(off);
    const b = await time(on);
    expect(b.answers).toEqual(a.answers);
    expect(b.ms - a.ms).toBeLessThan(50 * 5);
    expect((b.ms - a.ms) / 5).toBeLessThan(50);
    // One page of the store is held by the hung spine; the next pages of the same store are dropped, never queued.
    expect(hung.pages).toHaveLength(1);
    expect(on.report!.view()).toMatchObject({ inFlight: 1, skipped: { storeBusy: 4 } });
  });

  it('the 5th store at once is dropped as busy, and a slot is free again once its page settles', async () => {
    const hung = spine({ hang: true });
    const stores = ['s1', 's2', 's3', 's4', 's5'];
    const caps = stores.map((s) => shop(s, `https://${HOST}/products.json?limit=250&page={page}&s=${s}`));
    const e = engine(() => ({ status: 200, body: listBody(2) }), { caps, sender: hung.sender, report: stores.join(',') });
    for (const s of stores) expect((await e.get(1, {}, s)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    expect(MAX_LIST_REPORTS_IN_FLIGHT).toBe(4);
    expect(hung.pages.map((p) => p.site)).toEqual(['s1', 's2', 's3', 's4']);
    expect(e.report!.view().skipped.busy).toBe(1);
  });

  it('pages of one store, one after another, are each sent once their predecessor settled', async () => {
    const e = engine((page) => ({ status: 200, body: listBody(2, page * 10) }));
    for (const page of [1, 2, 3, 4, 5, 6]) {
      await e.get(page);
      await e.settled();
    }
    expect(e.pages.map((p) => p.page)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('works on the page only after the answer is out', async () => {
    const order: string[] = [];
    const s = spine();
    const report = new ListingReport('shop', { sender: s.sender, now: () => T0 });
    report.offer({ siteId: 'shop', page: 1, url: listUrl(1), status: 200, outcome: 'served', body: listBody(1), ruleset: { extractListingFacts: (b: string) => { order.push('parse'); return strictFacts(b); } } });
    await Promise.resolve();
    order.push('answer');
    await report.settled();
    expect(order).toEqual(['answer', 'parse']);
  });

  it('a body past the limit is not parsed: counted, nothing sent', async () => {
    const parse = jest.fn(strictFacts);
    const s = spine();
    const report = new ListingReport('shop', { sender: s.sender });
    report.offer({ siteId: 'shop', page: 1, url: listUrl(1), status: 200, outcome: 'served', body: 'x'.repeat(MAX_REPORTED_PAGE_BYTES + 1), ruleset: { extractListingFacts: parse } });
    await report.settled();
    expect([parse.mock.calls.length, s.pages.length, report.view().skipped.tooLarge]).toEqual([0, 0, 1]);
  });

  it('a sender that throws frees the slot and is counted; offer never throws', async () => {
    const report = new ListingReport('shop', { sender: { disabled: false, send: () => { throw new Error('bug'); } } });
    for (const page of [1, 2, 3]) {
      expect(() => report.offer({ siteId: 'shop', page, url: listUrl(page), status: 403, outcome: 'refused', ruleset: { extractListingFacts: strictFacts } })).not.toThrow();
      await report.settled();
    }
    expect(report.view()).toMatchObject({ inFlight: 0, skipped: { error: 3 } });
  });

  it('an answer that cannot even be read is counted, never thrown', () => {
    const report = new ListingReport('shop', { sender: spine().sender });
    expect(() => report.offer({ siteId: 'shop', page: 1, url: listUrl(1), status: 200, outcome: 'served', get ruleset(): never { throw new Error('getter'); } } as any)).not.toThrow();
    expect(report.view().skipped.error).toBe(1);
  });
});

describe('L9: off by default and scoped', () => {
  it('unset: the /catalog bytes are the same as with reporting on, for every kind of answer', async () => {
    const answers: Answer[] = [{ status: 200, body: listBody(3) }, { status: 403, body: 'no' }, { status: 200, body: CHECKS[0][1] }, { status: 200, body: '<html>' }, listBody(2)];
    for (const a of answers) {
      const off = engine(() => a, { report: null });
      const on = engine(() => a);
      const offOut = await off.get(2, sweepHeaders());
      const onOut = await on.get(2, sweepHeaders());
      expect(onOut).toEqual(offOut);
    }
  });

  it('a store that is not listed: no call, nothing counted', async () => {
    const e = engine(() => ({ status: 200, body: listBody(3) }), { report: 'other' });
    await e.get(1);
    await e.settled();
    expect(e.pages).toHaveLength(0);
    expect(e.report!.view()).toMatchObject({ sent: 0, skipped: { statusBlind: 0, noParser: 0 } });
  });

  it('a ruleset without the hook: nothing sent for any outcome, counted', async () => {
    for (const a of [{ status: 200, body: listBody(3) }, { status: 403, body: 'no' }]) {
      const e = engine(() => a, { facts: null });
      await e.get(2);
      await e.settled();
      expect(e.pages).toHaveLength(0);
      expect(e.report!.view().skipped.noParser).toBe(1);
    }
  });

  it('a list address without a limit: nothing sent (the contract needs page_limit), counted', async () => {
    for (const tpl of [`https://${HOST}/list?page={page}`, `https://${HOST}/list?page={page}&limit=0`, `https://${HOST}/list?page={page}&limit=251`, `https://${HOST}/list?page={page}&limit=2x`]) {
      const e = engine(() => ({ status: 200, body: listBody(3) }), { caps: [shop('shop', tpl)] });
      await e.get(2);
      await e.settled();
      expect(e.pages).toHaveLength(0);
      expect(e.report!.view().skipped.noLimit).toBe(1);
    }
  });

  it('a spine that answered UNIMPLEMENTED: the next pages are not sent, counted', async () => {
    const s = spine({ result: 'disabled' });
    const e = engine(() => ({ status: 200, body: listBody(3) }), { sender: s.sender });
    await e.get(1);
    await e.settled();
    await e.get(2);
    await e.settled();
    expect(s.pages).toHaveLength(1);
    // The page the spine answered UNIMPLEMENTED was sent and not taken: lost by the spine, never also "skipped".
    expect(e.report!.view()).toMatchObject({ disabled: true, sent: 1, lost: 1, lostBy: { spine: 1 }, skipped: { disabled: 1 } });
  });

  it.each([['lost', 'lost'], ['invalid', 'invalid']] as const)('a page the spine never took (%s) is counted', async (result, counter) => {
    const s = spine({ result });
    const e = engine(() => ({ status: 200, body: listBody(3) }), { sender: s.sender });
    await e.get(1);
    await e.settled();
    expect(e.report!.view()).toMatchObject({ sent: 1, [counter]: 1, acked: { pages: 0 }, retried: result === 'lost' ? 7 : 0 });
  });

  it('an address that does not parse has no limit; a "served" offer outside 2xx goes as REFUSED; a served offer without a body is read as empty', async () => {
    const s = spine();
    const report = new ListingReport('shop', { sender: s.sender, now: () => T0 });
    report.offer({ siteId: 'shop', page: 1, url: 'not a url', status: 200, outcome: 'served', body: listBody(1), ruleset: { extractListingFacts: strictFacts } });
    report.offer({ siteId: 'shop', page: 2, url: listUrl(2), status: 503, outcome: 'served', body: listBody(1), ruleset: { extractListingFacts: strictFacts } });
    await report.settled();
    report.offer({ siteId: 'shop', page: 3, url: listUrl(3), status: 200, outcome: 'served', ruleset: { extractListingFacts: strictFacts } });
    await report.settled();
    expect(report.view().skipped.noLimit).toBe(1);
    expect(s.pages.map((p) => [p.page, p.outcome, p.httpStatus, p.items.length])).toEqual([
      [2, ListingPageOutcome.REFUSED, 503, 0],
      [3, ListingPageOutcome.UNREADABLE, 200, 0],
    ]);
  });

  it('a non-conserving ack is a spine fault', async () => {
    const report = new ListingReport('shop', { sender: { disabled: false, send: async () => ({ result: 'acked', tries: 1, ack: create(ListingPageAckSchema, { written: 1 }), conserved: false }) } });
    report.offer({ siteId: 'shop', page: 1, url: listUrl(1), status: 200, outcome: 'served', body: listBody(3), ruleset: { extractListingFacts: strictFacts } });
    await report.settled();
    expect(report.view().spineFault).toBe(1);
  });
});

describe('L11: read_at strictly increasing per (store, page)', () => {
  it('two reads of one page in the same millisecond get distinct, increasing tokens; another page is its own', async () => {
    const s = spine();
    let t = T0;
    const report = new ListingReport('shop', { sender: s.sender, now: () => t });
    const offer = (page: number) => report.offer({ siteId: 'shop', page, url: listUrl(page), status: 403, outcome: 'refused', ruleset: { extractListingFacts: strictFacts } });
    offer(1);
    await report.settled();
    offer(1);
    await report.settled();
    offer(2);
    await report.settled();
    t -= 10_000; // the clock steps back
    offer(1);
    await report.settled();
    expect(s.pages.map((p) => [p.page, p.readAt])).toEqual([
      [1, '2026-12-22T11:00:00.000Z'],
      [1, '2026-12-22T11:00:00.001Z'],
      [2, '2026-12-22T11:00:00.000Z'],
      [1, '2026-12-22T11:00:00.002Z'],
    ]);
  });

  it('the remembered read times are bounded: the oldest (store, page) is forgotten past 10,000', async () => {
    const s = spine();
    const report = new ListingReport('shop', { sender: s.sender, now: () => T0 });
    const stamps = (report as any).lastStamp as Map<string, number>;
    for (let page = 1; page <= 10_001; page++) stamps.set(`shop\u0000${page}`, T0 + 5);
    report.offer({ siteId: 'shop', page: 10_002, url: listUrl(10_002), status: 403, outcome: 'refused', ruleset: { extractListingFacts: strictFacts } });
    await report.settled();
    expect(stamps.size).toBe(10_001);
    expect(stamps.has('shop\u00001')).toBe(false);
  });

  it('the message is built once: what the spine gets twice is the same bytes', async () => {
    const seen: Uint8Array[] = [];
    const report = new ListingReport('shop', { sender: { disabled: false, send: async (p) => { seen.push(toBinary(ListingPageSchema, p)); seen.push(toBinary(ListingPageSchema, p)); return { result: 'lost', tries: 8 }; } } });
    report.offer({ siteId: 'shop', page: 1, url: listUrl(1), status: 200, outcome: 'served', body: listBody(3), ruleset: { extractListingFacts: strictFacts } });
    await report.settled();
    expect(seen[1]).toEqual(seen[0]);
  });
});

describe('U5b-C1: a message past the cap is never sent and never truncated', () => {
  const served = (report: ListingReport, body: string, parse: (b: string) => unknown = strictFacts) =>
    report.offer({ siteId: 'shop', page: 1, url: listUrl(1), status: 200, outcome: 'served', body, ruleset: { extractListingFacts: parse as any } });

  it('the cap is named, above a real FULL page and below the body cap', () => {
    expect(MAX_LISTING_MESSAGE_BYTES).toBe(4 * 1024 * 1024);
    const full = create(ListingPageSchema, { site: 'shop', url: listUrl(1), page: 1, pageLimit: 250, readAt: SWEEP, outcome: ListingPageOutcome.SERVED, httpStatus: 200 });
    const facts = strictFacts(listBody(250)) as any;
    const checked = checkFacts(facts, 250, listUrl(1), listBody(250));
    expect(checked.ok).toBe(true);
    const size = toBinary(ListingPageSchema, { ...full, items: (checked as any).items }).byteLength;
    expect(size).toBeLessThan(MAX_LISTING_MESSAGE_BYTES / 10);
    expect(MAX_LISTING_MESSAGE_BYTES).toBeLessThan(MAX_REPORTED_PAGE_BYTES);
  });

  it('a FULL page whose facts encode past the cap (a body under the body cap): nothing sent, lost with its reason, a WARN line', async () => {
    const s = spine();
    const report = new ListingReport('shop', { sender: s.sender, now: () => T0 });
    // 250 products x 18 tags x 1,000 bytes: about 4.5 MB of facts from a body of about 4.6 MB (under 8 MiB).
    const body = listBody(250, 1, (p, i) => ({ ...p, tags: Array.from({ length: 18 }, (_, t) => `${i}-${t}-`.padEnd(1_000, 'x')) }));
    expect(Buffer.byteLength(body)).toBeLessThan(MAX_REPORTED_PAGE_BYTES);
    const parse = jest.fn(strictFacts);
    served(report, body, parse);
    await report.settled();
    expect(parse).toHaveBeenCalledTimes(1);
    expect(s.pages).toHaveLength(0);
    expect(report.view()).toMatchObject({ sent: 0, lost: 1, lostBy: { spine: 0, messageTooLarge: 1 }, inFlight: 0, outcomes: { served: 0, refused: 0, unreadable: 0 } });
    expect(logs).toContainEqual(expect.stringMatching(/\[LIST-REPORT\] WARN shop page 1: SERVED message of \d+ bytes is over the 4194304-byte cap: not sent \(lost\)/));
  });

  it('at the boundary: a message of exactly the cap goes whole; one byte over goes not at all (never cut to fit)', async () => {
    const probe = spine();
    const sizing = new ListingReport('shop', { sender: probe.sender, now: () => T0 });
    served(sizing, listBody(3));
    await sizing.settled();
    const exact = toBinary(ListingPageSchema, probe.pages[0]).byteLength;

    const at = spine();
    const fits = new ListingReport('shop', { sender: at.sender, now: () => T0, maxMessageBytes: exact });
    served(fits, listBody(3));
    await fits.settled();
    expect(at.pages.map((p) => [p.outcome, p.items.length])).toEqual([[ListingPageOutcome.SERVED, 3]]);

    const over = spine();
    const tight = new ListingReport('shop', { sender: over.sender, now: () => T0, maxMessageBytes: exact - 1 });
    served(tight, listBody(3));
    await tight.settled();
    expect(over.pages).toHaveLength(0);
    expect(tight.view()).toMatchObject({ sent: 0, lost: 1, lostBy: { messageTooLarge: 1 } });
  });

  it('a page the spine lost after its retries is lost by the spine, not by size', async () => {
    const s = spine({ result: 'lost' });
    const report = new ListingReport('shop', { sender: s.sender });
    served(report, listBody(3));
    await report.settled();
    expect(report.view()).toMatchObject({ lost: 1, lostBy: { spine: 1, messageTooLarge: 0 } });
  });

  it('the health view when off carries the same lostBy keys at zero', () => {
    expect(listingReportView().lostBy).toEqual({ spine: 0, messageTooLarge: 0, shutdown: 0 });
  });
});

describe('S3: the behaviours the review\'s surviving mutants named', () => {
  it('X15: a parser that answers with a Promise is awaited: the page goes SERVED with its items', async () => {
    const e = engine(() => ({ status: 200, body: listBody(3) }), { facts: async (body: string) => strictFacts(body) });
    await e.get(1);
    await e.settled();
    expect(e.pages.map((p) => [p.outcome, p.items.length])).toEqual([[ListingPageOutcome.SERVED, 3]]);
  });

  it('X10: a 429 from a pause host (the gate holds it) is sent as REFUSED 429', async () => {
    process.env.SCRAPE_HOST_PAUSE = HOST;
    const e = engine(() => ({ status: 429, body: 'slow down' }));
    const answered = await e.get(2, sweepHeaders());
    await e.settled();
    expect(answered.text).toContain('429');
    expect(e.pages.map((p) => [p.outcome, p.httpStatus, p.items.length, p.sweepId])).toEqual([[ListingPageOutcome.REFUSED, 429, 0, SWEEP]]);
  });

  it('X9: an empty page 1 of a store with known items is reported once (SERVED, 0 items), though /catalog answers it failed', async () => {
    const e = engine(() => ({ status: 200, body: listBody(0) }));
    const answered = await e.get(1, { 'x-known-items': '1' });
    await e.settled();
    expect(answered.status).toBe(502);
    expect(e.pages.map((p) => [p.outcome, p.items.length])).toEqual([[ListingPageOutcome.SERVED, 0]]);
    expect(e.report!.view()).toMatchObject({ sent: 1, outcomes: { served: 1, refused: 0, unreadable: 0 } });
    // A second offer of the same page would be dropped as storeBusy while the first is in flight: none was made.
    expect(Object.values(e.report!.view().skipped).reduce((a, b) => a + b, 0)).toBe(0);
  });
});

describe('S2: a clean shutdown waits a bounded time and names what it abandoned', () => {
  const offer = (report: ListingReport) => report.offer({ siteId: 'shop', page: 1, url: listUrl(1), status: 403, outcome: 'refused', ruleset: { extractListingFacts: strictFacts } });

  it('nothing in flight: drained at once, nothing counted or said', async () => {
    const report = new ListingReport('shop', { sender: spine().sender });
    expect(await report.drain(1_000)).toEqual({ drained: true, abandoned: 0 });
    expect(report.view()).toMatchObject({ lost: 0, lostBy: { shutdown: 0 } });
    expect(logs.filter((l) => l.includes('shutdown'))).toEqual([]);
  });

  it('a page that settles inside the wait is delivered, not abandoned', async () => {
    const s = spine();
    const report = new ListingReport('shop', { sender: s.sender });
    offer(report);
    expect(await report.drain(1_000)).toEqual({ drained: true, abandoned: 0 });
    expect(report.view()).toMatchObject({ acked: { pages: 1 }, lost: 0 });
  });

  it('a page still in flight at the end of the wait is counted lost (shutdown) and named in one WARN line', async () => {
    const report = new ListingReport('shop', { sender: spine({ hang: true }).sender });
    offer(report);
    const started = Date.now();
    expect(await report.drain(30)).toEqual({ drained: false, abandoned: 1 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(report.view()).toMatchObject({ lost: 1, lostBy: { spine: 0, messageTooLarge: 0, shutdown: 1 } });
    expect(logs).toContainEqual(expect.stringContaining('[LIST-REPORT] WARN 1 list page(s) still in flight at shutdown abandoned (lost)'));
  });

  it('drainListingReport: off = nothing to wait for; on = the process instance, within LIST_REPORT_DRAIN_MS by default', async () => {
    expect(await drainListingReport()).toEqual({ drained: true, abandoned: 0 });
    const report = new ListingReport('shop', { sender: spine({ hang: true }).sender });
    setListingReport(report);
    offer(report);
    expect(await drainListingReport(20)).toEqual({ drained: false, abandoned: 1 });
    expect(LIST_REPORT_DRAIN_MS).toBe(5_000);
  });
});

describe('U5b-C2: tags pass through byte-exact; available is never derived from tags', () => {
  const TAGS = ['Sold Out', 'sold out', ' Pre-Order ', '', 'In Stock', 'available', 'A', 'A', 'Cafe\u0301', 'Caf\u00e9', '\u9650\u5b9a \ud83c\udf81', 'out-of-stock'];

  it('every tag reaches the wire as the parser gave it: order, case, spaces, empties, repeats and Unicode form kept', async () => {
    const e = engine(() => ({ status: 200, body: listBody(2, 1, (p) => ({ ...p, tags: TAGS })) }));
    await e.get(1);
    await e.settled();
    expect(e.pages).toHaveLength(1);
    const wire = fromBinary(ListingPageSchema, toBinary(ListingPageSchema, e.pages[0]));
    for (const item of wire.items) {
      expect(item.tags!.values).toEqual(TAGS);
      expect(item.tags!.values.map((t) => Buffer.from(t, 'utf8').toString('hex'))).toEqual(TAGS.map((t) => Buffer.from(t, 'utf8').toString('hex')));
    }
  });

  it('available is the variant\'s own value, whatever the tags say; absent stays absent', async () => {
    const variants = (n: number, a: Array<boolean | undefined>) => a.map((available, k) => ({ id: 40_000_000_000_000 + 10 * n + k, title: `V${k}`, price: '10.00', ...(available === undefined ? {} : { available }) }));
    const body = JSON.stringify({ products: [
      { ...product(1), tags: ['Sold Out', 'out-of-stock'], variants: variants(1, [true, undefined]) },
      { ...product(2), tags: ['In Stock', 'available'], variants: variants(2, [false, undefined]) },
      { ...product(3), tags: ['Sold Out'], variants: variants(3, [undefined]) },
      { ...product(4), tags: [], variants: variants(4, [undefined, true]) },
    ] });
    const e = engine(() => ({ status: 200, body }));
    await e.get(1);
    await e.settled();
    const wire = fromBinary(ListingPageSchema, toBinary(ListingPageSchema, e.pages[0]));
    expect(wire.items.map((i) => i.variants.map((v) => v.available))).toEqual([[true, undefined], [false, undefined], [undefined], [undefined, true]]);
    expect(wire.items.map((i) => i.tags!.values)).toEqual([['Sold Out', 'out-of-stock'], ['In Stock', 'available'], ['Sold Out'], []]);
  });
});

describe(`${LIST_REPORT_ENV}`, () => {
  const make = (raw: string | undefined) => new ListingReport(raw, { sender: spine().sender });

  it('names stores; a malformed entry or a keyword is ignored with a warning', () => {
    const r = make(' sentai, solaris,,sentai,bad/id,all ');
    expect(['sentai', 'solaris', 'bad/id', 'all'].map((s) => r.covers(s))).toEqual([true, true, false, false]);
    expect(r.warnings()).toHaveLength(2);
    expect(r.describe()).toContain('sentai, solaris');
    expect(make('x\ny').warnings()[0]).not.toContain('\n');
    expect(make(undefined).describe()).toContain('names no store');
  });

  it('is read once; unset or empty builds nothing; armed without INGEST_BASE_URL builds nothing and says so', () => {
    expect(getListingReport({})).toBeUndefined();
    expect(getListingReport({ [LIST_REPORT_ENV]: 'shop', INGEST_BASE_URL: 'http://127.0.0.1:1' })).toBeUndefined();
    setListingReport(null);
    expect(getListingReport({ [LIST_REPORT_ENV]: '  ' })).toBeUndefined();
    setListingReport(null);
    expect(getListingReport({ [LIST_REPORT_ENV]: 'shop' })).toBeUndefined();
    expect(logs).toContainEqual(expect.stringContaining('INGEST_BASE_URL is not'));
    setListingReport(null);
    const r = getListingReport({ [LIST_REPORT_ENV]: 'shop', INGEST_BASE_URL: 'http://127.0.0.1:1' });
    expect(r?.covers('shop')).toBe(true);
    expect(getListingReport()).toBe(r);
  });

  it('the health view: off, then the process instance\'s counters', async () => {
    expect(listingReportView()).toMatchObject({ enabled: false, sent: 0, stores: [] });
    const s = spine();
    const r = new ListingReport('shop', { sender: s.sender });
    setListingReport(r);
    r.offer({ siteId: 'shop', page: 1, url: listUrl(1), status: undefined, outcome: 'served', ruleset: {} });
    expect(listingReportView()).toMatchObject({ enabled: true, stores: ['shop'], skipped: { statusBlind: 1 } });
  });

  it('the runtime uses the process instance when none is injected', async () => {
    const offer = jest.fn();
    setListingReport({ offer, skip: jest.fn() } as unknown as ListingReport);
    await engine(() => ({ status: 200, body: listBody(3) }), { report: null }).get(2, sweepHeaders());
    expect(offer).toHaveBeenCalledTimes(1);
    expect(offer.mock.calls[0][0]).toMatchObject({ siteId: 'shop', page: 2, url: listUrl(2), status: 200, outcome: 'served', sweep: { id: SWEEP, start: false } });
  });

  it('drops are one line a minute with their counts', async () => {
    let t = T0;
    const r = new ListingReport('shop', { sender: spine().sender, now: () => t });
    for (let i = 0; i < 3; i++) r.offer({ siteId: 'shop', page: 1, url: listUrl(1), status: undefined, outcome: 'served', ruleset: {} });
    t += 60_000;
    r.offer({ siteId: 'shop', page: 1, url: 'https://x.test/list?page=1', status: 200, outcome: 'served', ruleset: {} });
    const lines = logs.filter((l) => l.includes('not sent'));
    expect(lines).toEqual([
      expect.stringContaining('1 list page(s) not sent since the last line (last: statusBlind); in total statusBlind 1'),
      expect.stringContaining('3 list page(s) not sent since the last line (last: noLimit); in total statusBlind 3, noLimit 1'),
    ]);
  });
});
