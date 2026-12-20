/**
 * An honest listing: a refusal, a browser check, a body that is not JSON where JSON was asked for, or an
 * empty page 1 of a store we already know items of is a listing ERROR with one failure row. It is never
 * "nothing new" and never the end of the catalogue. The real crawler runs against the real route and runtime,
 * with a fake transport: no network.
 */
import express from 'express';
import request from 'supertest';
import { assembleCatalog } from '../../driver/assembleCatalog';
import { buildProfileRegistry } from '../../driver/profileRegistry';
import { createCatalogRoute } from '../../routes/catalog';
import { ChallengeCooldown } from '../../services/challengeCooldown';
import type { FetchFailureReport } from '../../services/failureReporter';
import { runCrawlerPass, type CrawlerConfig, type FetchLike } from '../../crawler/crawler';
import { phasesForMode } from '../../crawler/config';
import { createEmptyLedger, createMemoryLedgerStore, type Ledger } from '../../crawler/ledger';
import { CHECKS, CHECK_BUTTON, NOT_CHECKS } from '../helpers/browserCheckPages';

const HOST = 'shop.example.test';
const T0 = Date.parse('2026-12-20T12:00:00.000Z');
const SECRET = 'planted-secret-value';

type Answer = { status?: number; body: string; refusal?: object; mitigated?: string; retryAfter?: string };
const products = (...ids: number[]): Answer => ({ status: 200, body: JSON.stringify({ products: ids.map(id => ({ id })) }) });
const EMPTY = products();

const store = (siteId: string, urlTemplate: string) => ({
  siteId, name: siteId, domains: [HOST], requiresBrowser: false, allowedCookies: [], searchFetch: { transport: 'http' },
  rateLimit: { domain: HOST, baseDelayMs: 0, minDelayMs: 0, maxDelayMs: 100, backoffMultiplier: 2, recoveryDivisor: 2, successThreshold: 3 },
  retrieval: { byId: { urlTemplate: `https://${HOST}/products/{id}.js` }, byListing: { urlTemplate, order: 'newest' } },
}) as any;
const JSON_STORE = store('shop', `https://${HOST}/products.json?limit=250&page={page}`);
const HTML_STORE = store('shop', `https://${HOST}/new?page={page}`);

/** Tolerant, as a status-blind parser had to be: anything unreadable is an empty page. */
const parseListing = (body: string) => {
  let list: { id: number }[] = [];
  try { list = JSON.parse(body).products ?? []; } catch { /* an empty page */ }
  return { items: list.map(p => ({ itemId: String(p.id) })), hasMore: list.length > 0 };
};
const extractListing = jest.fn(parseListing);

function engine(answer: (page: number) => Answer | string, options: { caps?: any; reporter?: boolean } = {}) {
  const rows: FetchFailureReport[] = [];
  const cooldown = new ChallengeCooldown({ now: () => T0, windowMs: 30 * 60_000 });
  const fetched: number[] = [];
  const fetch = async (url: string) => {
    const page = Number(new URL(url).searchParams.get('page'));
    fetched.push(page);
    return answer(page);
  };
  const catalog = assembleCatalog({
    profiles: buildProfileRegistry([options.caps ?? JSON_STORE]),
    getRulesetForUrl: () => ({ siteId: 'shop', version: '1.2.3', extract: jest.fn(), validate: jest.fn(), extractListing }) as any,
    fetchSearch: fetch as any,
    fetchSearchDetail: fetch as any,
    challengeCooldown: cooldown,
    cfCookieStore: { cookiesFor: () => undefined, markStale: jest.fn(), markFresh: jest.fn() } as any,
    ...(options.reporter === false ? {} : { reportFailure: async (r: FetchFailureReport) => { rows.push(r); } }),
  });
  const app = express();
  app.use('/', createCatalogRoute(catalog));
  return { app, catalog, rows, cooldown, fetched };
}

const config = (over: Partial<CrawlerConfig> = {}): CrawlerConfig => ({
  scraperServiceUrl: 'http://scraper.test', mode: 'recent', phases: phasesForMode(over.mode ?? 'recent'), stores: ['shop'], ledgerDir: '/unused',
  recentMaxPages: 2, backfillPagesPerRun: 2, maxRequests: 100, maxEnqueuePerStore: 50, maxConcurrency: 1, requestSpacingMs: 0, requestTimeoutMs: 5000,
  reobserveAfterMs: 0, exhaustedRecheckMs: 7 * 86_400_000, storeEnqueueCaps: {}, rangeStores: [], rangeIdsPerRun: 50, rangeFrontiers: {}, seedSpacingMs: 0,
  reobserveMinAgeMs: 0, maxReobservePerStore: 0, storeReobserveCaps: {}, reobserveDryRun: false, rangeReanchorMs: 86_400_000, rangeReanchorMaxDelta: 50_000,
  rangeGapBudget: 0, rangeGaps: {}, rangeGapDryRun: false, ...over,
});

const knowing = (...ids: number[]): Ledger => {
  const ledger = createEmptyLedger('shop');
  for (const id of ids) ledger.enqueued[String(id)] = { at: new Date(T0).toISOString(), collectUrl: `https://${HOST}/products/${id}.js` } as any;
  return ledger;
};

async function pass(e: ReturnType<typeof engine>, ledger: Ledger | undefined, over: Partial<CrawlerConfig> = {}) {
  const ledgerStore = createMemoryLedgerStore();
  if (ledger) await ledgerStore.save(ledger);
  const crawlerRows: FetchFailureReport[] = [];
  const asked: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    if (init?.method === 'POST') return { ok: true, status: 202, json: async () => ({ success: true }), text: async () => '' };
    const path = url.replace('http://scraper.test', '');
    asked.push(`${path}${init?.headers?.['x-known-items'] === '1' ? ' (known)' : ''}`);
    const res = await request(e.app).get(path).set(init?.headers ?? {});
    return { ok: res.status < 300, status: res.status, json: async () => res.body, text: async () => res.text };
  };
  const run = async () => {
    const summary = await runCrawlerPass(config(over), { fetch, ledgerStore, now: () => T0, sleep: async () => undefined, reportFailure: async r => { crawlerRows.push(r); } });
    return summary.stores[0];
  };
  return { run, crawlerRows, asked, ledger: async () => (await ledgerStore.load('shop')) as Ledger };
}

beforeEach(() => {
  extractListing.mockReset().mockImplementation(parseListing); // restoreAllMocks drops it
  delete process.env.SCRAPE_HOST_PAUSE;
  for (const level of ['log', 'warn', 'error', 'info'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const REFUSED: [name: string, answer: Answer, reasonClass: string, status: number | undefined, reason: string][] = [
  ['a plain 403', { status: 403, body: '<html>Forbidden</html>', refusal: { server: 'cloudflare' } }, 'http_403', 403, 'store answered 403'],
  ['a 401', { status: 401, body: '{}' }, 'http_403', 401, 'store answered 401'],
  ['a 429', { status: 429, body: 'slow down' }, 'http_429', 429, 'store answered 429'],
  ['a 503', { status: 503, body: 'busy' }, 'http_5xx', 503, 'store answered 503'],
  // Never gone_404: that class closes its row as "the store removed it", and a list page is not an item.
  ['a 404', { status: 404, body: '{}' }, 'other', 404, 'store answered 404'],
  ['a 400 on page 1', { status: 400, body: '{"errors":"x"}' }, 'other', 400, 'store answered 400'],
  ['a page of HTML where JSON was asked for', { status: 200, body: '<html><title>Store</title></html>' }, 'parse', 200, 'listing body is not JSON'],
  ['an empty body', { status: 200, body: '' }, 'parse', 200, 'listing body is not JSON'],
  ...CHECKS.flatMap(([name, body]) => [403, 200].map(status => [`${name} with ${status}`, { status, body }, 'challenge', status, 'challenge page'] as [string, Answer, string, number, string])),
];

describe('a refused listing is an error, never nothing new', () => {
  it.each(REFUSED)('%s', async (_name, answer, reasonClass, httpStatus, reason) => {
    const e = engine(() => answer);
    const p = await pass(e, knowing(1, 2));
    expect(await p.run()).toMatchObject({ errors: 1, pagesFetched: 0, recentNew: 0, exhausted: false });
    expect(extractListing).not.toHaveBeenCalled();
    expect(e.rows).toHaveLength(1);
    expect(e.rows[0]).toMatchObject({ site: 'shop', kind: 'listing', origin: 'crawler', target: 'fc:listing/shop?axis=recent&page=1', reasonClass, httpStatus, transport: 'http', rulesetVersion: '1.2.3' });
    expect(e.rows[0].message).toMatch(new RegExp(`^${reason} \\(refusedBy=\\S+ .* kind=\\S+ len=\\S+\\)$`));
    expect(p.crawlerRows).toEqual([]); // one row, not two
  });

  it('a check stops the host: the next pass is told to leave the store alone, and nothing is sent', async () => {
    const e = engine(() => ({ status: 200, body: CHECK_BUTTON }));
    const p = await pass(e, knowing(1));
    await p.run();
    expect(await p.run()).toMatchObject({ skipped: 1, pagesFetched: 0 });
    expect(e.fetched).toEqual([1]);
    expect(p.crawlerRows).toMatchObject([{ reasonClass: 'cooldown' }]);
    expect(p.crawlerRows[0].target).toBe(e.rows[0].target); // the refusal and the stop after it are one row
  });

  it.each([['recent', 'axis=recent&page=3'], ['backfill', 'axis=backfill&page=3'], ['seed', 'page=3'], [undefined, 'page=3']])('the row names the phase that asked (%s)', async (axis, where) => {
    const e = engine(() => ({ status: 403, body: 'no' }));
    const call = request(e.app).get('/catalog?store=shop&page=3');
    await (axis === undefined ? call : call.set('x-list-axis', axis));
    expect(e.rows.map(r => r.target)).toEqual([`fc:listing/shop?${where}`]);
  });

  it('a refused backfill page is never an end of the catalogue', async () => {
    const e = engine(() => ({ status: 403, body: 'no' }));
    const p = await pass(e, knowing(1), { mode: 'backfill', phases: phasesForMode('backfill') });
    expect(await p.run()).toMatchObject({ errors: 1, exhausted: false });
    expect(await p.run()).toMatchObject({ errors: 0, exhausted: false }); // it waits a day before it asks again
    expect(e.fetched).toEqual([2]);
    expect((await p.ledger()).backfill.exhaustCandidateCursor).toBeUndefined();
  });

  it('nothing from the answer itself reaches the row or the log', async () => {
    const warn = jest.spyOn(console, 'warn');
    const e = engine(() => ({ status: 403, body: `<html>${SECRET}</html>`, refusal: { server: 'x', vendorHeaders: [SECRET] } }));
    await (await pass(e, knowing(1))).run();
    expect(JSON.stringify(e.rows) + JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
  });

  it('a reporter that throws or rejects changes nothing', async () => {
    for (const reportFailure of [() => { throw new Error('down'); }, async () => { throw new Error('down'); }]) {
      const e = engine(() => ({ status: 403, body: 'no' }));
      const catalog = assembleCatalog({
        profiles: buildProfileRegistry([JSON_STORE]), getRulesetForUrl: () => ({ extractListing }) as any, fetchSearch: jest.fn() as any,
        fetchSearchDetail: (async () => ({ status: 403, body: 'no' })) as any, challengeCooldown: e.cooldown, reportFailure: reportFailure as any,
      });
      expect(await catalog.catalog('shop', 1)).toMatchObject({ status: 'failed', reason: 'store answered 403' });
    }
  });

  it('with no reporter in the engine, the crawler writes the row, with the engine\'s reason', async () => {
    const e = engine(() => ({ status: 403, body: 'no' }), { reporter: false });
    const p = await pass(e, knowing(1));
    await p.run();
    expect(p.crawlerRows).toMatchObject([{ kind: 'listing', message: 'catalog GET answered 502: store answered 403' }]);
  });
});

describe('the answers the gate already refused now leave a row too', () => {
  const CLOUDFLARE = '<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={}</script></body></html>';
  const GATED = { ...JSON_STORE, searchFetch: { transport: 'http', access: 'cloudflare' } };

  it.each<[string, Answer | string, string, string]>([
    ['a Cloudflare page', { status: 403, body: CLOUDFLARE }, 'challenge', 'challenge page'],
    ['a bare body that is a Cloudflare page', CLOUDFLARE, 'challenge', 'challenge page'],
    ['a gated store\'s 503', { status: 503, body: 'busy' }, 'http_5xx', 'gate failure via http transport: HTTP 503'],
    ['a gated store\'s empty 200', { status: 200, body: '' }, 'other', 'gate failure via http transport: HTTP 200 with an empty body'],
  ])('%s', async (_name, answer, reasonClass, reason) => {
    const e = engine(() => answer, { caps: GATED });
    expect(await e.catalog.catalog('shop', 1)).toEqual({ status: 'failed', siteId: 'shop', reason, reported: true });
    expect(e.rows).toMatchObject([{ kind: 'listing', reasonClass }]);
  });

  it('a 429 of a SCRAPE_HOST_PAUSE host', async () => {
    process.env.SCRAPE_HOST_PAUSE = HOST;
    const e = engine(() => ({ status: 429, body: 'slow down' }));
    expect(await e.catalog.catalog('shop', 1)).toMatchObject({ reason: 'store answered 429', reported: true });
    expect(e.rows).toMatchObject([{ reasonClass: 'http_429', httpStatus: 429 }]);
    delete process.env.SCRAPE_HOST_PAUSE;
  });
});

describe('an empty page 1', () => {
  it('of a store whose ledger knows items is an error with a row', async () => {
    const e = engine(() => EMPTY);
    const p = await pass(e, knowing(1, 2));
    expect(await p.run()).toMatchObject({ errors: 1, pagesFetched: 0, recentNew: 0 });
    expect(p.asked).toEqual(['/catalog?store=shop&page=1 (known)']);
    expect(e.rows).toMatchObject([{ kind: 'listing', reasonClass: 'parse', httpStatus: 200, message: expect.stringMatching(/^listing empty for a store with known items/) }]);
    expect(p.crawlerRows).toEqual([]);
  });

  it('of a store we know nothing of is a normal empty page', async () => {
    const e = engine(() => EMPTY);
    const p = await pass(e, undefined);
    expect(await p.run()).toMatchObject({ errors: 0, pagesFetched: 1 });
    expect(p.asked).toEqual(['/catalog?store=shop&page=1']);
    expect(e.rows).toEqual([]);
  });

  it('a later empty page is the normal end, known items or not', async () => {
    const e = engine(page => (page === 1 ? products(9) : EMPTY));
    const p = await pass(e, knowing(1));
    expect(await p.run()).toMatchObject({ errors: 0, pagesFetched: 2, recentNew: 1 });
    expect(p.asked[1]).toBe('/catalog?store=shop&page=2');
  });

  it('a caller that does not say it knows items gets the empty page, as before', async () => {
    expect((await request(engine(() => EMPTY).app).get('/catalog?store=shop&page=1')).body).toMatchObject({ count: 0, hasMore: false });
  });
});

describe('the page-cap 400 past the last page', () => {
  const listingAt = (urlTemplate: string, more: object = {}) => ({ ...JSON_STORE, retrieval: { ...JSON_STORE.retrieval, byListing: { urlTemplate, order: 'newest', ...more } } });
  const CAP_400: Answer = { status: 400, body: '{"errors":"Page * Limit exceeds the 25000 limit."}' };
  const answerTo = async (caps: any, page: number) => {
    const e = engine(() => CAP_400, { caps });
    const out: any = await e.catalog.catalog('shop', page);
    return [out.status, e.rows.length];
  };
  const END = ['ok', 0];
  const ERROR = ['failed', 1];

  it.each<[string, number, unknown[]]>([
    ['/products.json?limit=250&page={page}', 2, ERROR], ['/products.json?limit=250&page={page}', 100, ERROR], ['/products.json?limit=250&page={page}', 101, END],
    ['/collections/all/products.json?limit=50&page={page}', 500, ERROR], ['/collections/all/products.json?limit=50&page={page}', 501, END],
    ['/products.json?page={page}', 5000, ERROR], ['/products.json?limit=x&page={page}', 5000, ERROR],
  ])('a storefront list %s answering 400 on page %d: page x limit must be above 25,000 to be the end', async (path, page, expected) => {
    expect(await answerTo(listingAt(`https://${HOST}${path}`), page)).toEqual(expected);
  });

  it.each([[2, ERROR], [5000, ERROR], [5001, END]])('a list that declares 5,000 pages (pagemax, not limit) answering 400 on page %d', async (page, expected) => {
    expect(await answerTo(listingAt(`https://${HOST}/api/items?pagemax=50&pagecnt={page}`, { pageStart: 1, maxPages: 5000 }), page as number)).toEqual(expected);
  });

  it('a list that declares no cap leaves it to its own parser', async () => {
    expect(await answerTo(HTML_STORE, 7)).toEqual(END);
    expect(await answerTo(HTML_STORE, 1)).toEqual(ERROR); // page 1 is never past a cap
    extractListing.mockImplementation(() => { throw new Error('the page did not render'); });
    expect(await answerTo(HTML_STORE, 7)).toEqual(ERROR);
  });

  it('ends a backfill as before: a candidate, then the end on the next run', async () => {
    const e = engine(page => (page < 3 ? products(page) : CAP_400), { caps: listingAt(`https://${HOST}/products.json?limit=12500&page={page}`) });
    const p = await pass(e, knowing(50), { mode: 'backfill', phases: phasesForMode('backfill') });
    expect(await p.run()).toMatchObject({ errors: 0, exhausted: false, backfillPages: 2 });
    expect((await p.ledger()).backfill.exhaustCandidateCursor).toBe(3);
    expect(await p.run()).toMatchObject({ errors: 0, exhausted: true });
    expect(e.rows).toEqual([]);
  });

  it('in a recent read it is an error: no store caps its second page', async () => {
    const e = engine(page => (page === 1 ? products(9) : { status: 400, body: '{}' }), { caps: HTML_STORE });
    const p = await pass(e, knowing(1));
    expect(await p.run()).toMatchObject({ errors: 1, pagesFetched: 1 });
    expect(p.crawlerRows).toMatchObject([{ kind: 'listing', httpStatus: 400, target: 'fc:listing/shop?axis=recent&page=2' }]);
  });

  it('a check that answers 400 is still a check', async () => {
    const e = engine(() => ({ status: 400, body: CHECK_BUTTON }));
    expect(await e.catalog.catalog('shop', 7)).toMatchObject({ status: 'failed', reason: 'challenge page' });
  });
});

describe('a refused page past page 1 is never an end', () => {
  /** Refusals as a store or its gate may dress them, under a status that could also mean "no such page". */
  const DISGUISES: [string, Omit<Answer, 'status'>][] = [
    ['a plain body', { body: '{}' }], ['an empty body', { body: '' }], ['an Access denied page', { body: '<html><h1>Access denied</h1></html>' }],
    ['ACCESS RESTRICTED', { body: '<html><h1>ACCESS RESTRICTED</h1></html>' }], ['cf-mitigated', { body: '<html></html>', mitigated: 'challenge' }],
    ['retry-after', { body: 'later', retryAfter: '600' }], ['a check', { body: CHECK_BUTTON }],
    ['a translated check', { body: CHECK_BUTTON.replace('Verify your browser', 'Vérifiez votre navigateur').replace('Quick security check', 'Contrôle rapide') }],
  ];

  it.each<[string, Answer]>([
    ...[401, 403, 410, 429, 500, 503].map((status): [string, Answer] => [String(status), { status, body: 'no' }]),
    ...[400, 404].flatMap(status => DISGUISES.map(([name, answer]): [string, Answer] => [`${status} with ${name}`, { status, ...answer }])),
    ['a check with 200', { status: 200, body: CHECK_BUTTON }],
  ])('%s: an error with one row, the cursor is kept, and the next run waits', async (_name, answer) => {
    const e = engine(page => (page < 3 ? products(page) : answer));
    const p = await pass(e, knowing(50), { mode: 'backfill', phases: phasesForMode('backfill') });
    expect(await p.run()).toMatchObject({ errors: 1, exhausted: false });
    expect(await p.run()).toMatchObject({ errors: 0, exhausted: false });
    expect(e.fetched).toEqual([2, 3]);
    expect(e.rows).toMatchObject([{ kind: 'listing', target: 'fc:listing/shop?axis=backfill&page=3', httpStatus: answer.status }]);
    const { backfill } = await p.ledger();
    expect(backfill).toMatchObject({ cursor: 3, refused: { page: 3, failures: 1 } });
    expect(backfill).not.toHaveProperty('exhaustCandidateCursor');
  });

  it('so is a 404 on page 2 of a one-page shop: one row of class other, and page 1 is read as before', async () => {
    const e = engine(page => (page === 1 ? products(1) : { status: 404, body: '' }), { caps: HTML_STORE });
    const p = await pass(e, knowing(1), { mode: 'both', phases: phasesForMode('both') });
    for (let i = 0; i < 4; i++) await p.run();
    expect(e.fetched).toEqual([1, 2, 1, 1, 1]);
    expect(e.rows).toMatchObject([{ reasonClass: 'other', httpStatus: 404, target: 'fc:listing/shop?axis=backfill&page=2' }]);
  });
});

describe('real pages are untouched', () => {
  it('items, paging and url as before, with no row', async () => {
    const e = engine(() => products(1, 2));
    expect(await e.catalog.catalog('shop', 1, { known: true })).toEqual({
      status: 'ok', siteId: 'shop', page: 1, url: `https://${HOST}/products.json?limit=250&page=1`,
      items: ['1', '2'].map(itemId => ({ itemId, collectUrl: `https://${HOST}/products/${itemId}.js` })),
      collectUrls: ['1', '2'].map(id => `https://${HOST}/products/${id}.js`), hasMore: true, nextPage: 2, count: 2,
    });
    expect(e.rows).toEqual([]);
  });

  it('an HTML listing may answer HTML', async () => {
    const e = engine(() => ({ status: 200, body: '<html><title>New</title></html>' }), { caps: HTML_STORE });
    expect(await e.catalog.catalog('shop', 1)).toMatchObject({ status: 'ok', count: 0 });
  });

  it('a lane that saw no status is read as before', async () => {
    const e = engine(() => products(1).body);
    expect(await e.catalog.catalog('shop', 1)).toMatchObject({ status: 'ok', count: 1 });
  });

  it('a listing whose product text has the check\'s wording is a listing', async () => {
    const page = NOT_CHECKS.find(([name]) => name.startsWith('a products.json'))![1];
    const e = engine(() => ({ status: 200, body: page }));
    expect(await e.catalog.catalog('shop', 1)).toMatchObject({ status: 'ok', count: 1 });
    expect(e.cooldown.isOpen(HOST)).toBe(false);
  });
});
