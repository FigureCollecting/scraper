/**
 * LIST-KEEP: a served Shopify list page is stored and reported, at no extra request, and nothing about the
 * /catalog answer depends on it. The real route, runtime, sink and reporter run; only the store's transport, the
 * bucket and the spine client are fakes. No network.
 */
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { Code, ConnectError } from '@connectrpc/connect';
import express from 'express';
import request from 'supertest';
import { assembleCatalog } from '../../driver/assembleCatalog';
import { buildProfileRegistry } from '../../driver/profileRegistry';
import { createCatalogRoute } from '../../routes/catalog';
import { ChallengeCooldown } from '../../services/challengeCooldown';
import { CaptureReporter, resetCaptureReportStats } from '../../services/captureReporter';
import { NoopCaptureSink, buildRawCapture, type CaptureSink } from '../../services/captureSink';
import { ObjectStoreCaptureSink, type ObjectStore, type PutOptions, type RawStoreConfig } from '../../services/objectStoreCaptureSink';
import { getListKeep, LIST_KEEP_ENV, ListKeep, MAX_LIST_PAGE_BYTES, MAX_LISTS_IN_FLIGHT, setListKeep } from '../../services/listKeep';
import { CHECKS } from '../helpers/browserCheckPages';

const HOST = 'shop.example.test';
const T0 = Date.parse('2026-12-20T12:00:00.000Z');
const HOUR = 3_600_000;
const SECRET = 'planted-secret-value';
const listUrl = (page: number) => `https://${HOST}/products.json?limit=250&page=${page}`;

type Answer = { status?: number; body: string; finalUrl?: string };
const products = (...ids: number[]): string => JSON.stringify({ products: ids.map(id => ({ id, handle: `h-${id}`, body_html: `${SECRET} é` })) });
const PAGE = products(1, 2, 3);
const keyOf = (body: string) => {
  const sha = createHash('sha256').update(body).digest('hex');
  return `raw-json/sha256/${sha.slice(0, 2)}/${sha}.json.gz`;
};

const shop = (siteId: string, urlTemplate = `https://${HOST}/products.json?limit=250&page={page}`, listing: object = {}) => ({
  siteId, name: siteId, domains: [HOST], requiresBrowser: false, allowedCookies: [], searchFetch: { transport: 'http' },
  rateLimit: { domain: HOST, baseDelayMs: 0, minDelayMs: 0, maxDelayMs: 100, backoffMultiplier: 2, recoveryDivisor: 2, successThreshold: 3 },
  retrieval: { byId: { urlTemplate: `https://${HOST}/products/{id}.js` }, byListing: { urlTemplate, order: 'newest', ...listing } },
}) as any;

/** The bucket. `gate` holds every HEAD until it is released, and ignores the abort signal, as a hung store may. */
class Bucket implements ObjectStore {
  readonly puts: { key: string; body: Buffer; opts: PutOptions }[] = [];
  heads = 0;
  fail = false;
  gate: Promise<void> | undefined;
  async exists(key: string): Promise<boolean> {
    this.heads += 1;
    if (this.gate) await this.gate;
    return this.puts.some(p => p.key === key);
  }
  async put(key: string, body: Buffer, opts: PutOptions): Promise<void> {
    if (this.fail) throw new Error('bucket down');
    this.puts.push({ key, body, opts });
  }
}

const CONFIG: RawStoreConfig = {
  endpoint: 'https://bucket.example.test', region: 'r', bucket: 'b', prefix: 'raw-html/', jsonPrefix: 'raw-json/', keyScheme: 'sha256-v1', putTimeoutMs: 5000,
};

let logs: string[];
/** Let deferred work, the sink's worker and gzip finish. Bounded: a wrong expectation fails rather than hangs. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i++) await new Promise(r => setTimeout(r, 1));
}
/** Long enough for anything that was going to happen to have happened (gzip of a small page is under 1 ms). */
const settle = () => new Promise(r => setTimeout(r, 25));

function engine(answer: (page: number) => Answer | string, o: { keep?: string; caps?: any; sink?: CaptureSink; config?: Partial<RawStoreConfig>; reporting?: boolean; refuse?: boolean; parser?: (body: string) => unknown } = {}) {
  const bucket = new Bucket();
  const sink = o.sink ?? new ObjectStoreCaptureSink(bucket, { ...CONFIG, ...o.config });
  const sent: any[] = [];
  const reporter = new CaptureReporter({ client: { reportCapture: async (batch: any) => {
    if (o.refuse) throw new ConnectError('refused', Code.InvalidArgument);
    sent.push(...batch.captures);
    return {} as any;
  } } });
  const clock = { now: T0 };
  const keep = o.keep === undefined ? undefined : new ListKeep(o.keep, {
    sink, engineVersion: '9.9.9', now: () => clock.now, ...(o.reporting === false ? {} : { report: r => reporter.tryReport(r) }),
  });
  const fetched: string[] = [];
  const fetch = async (url: string) => { fetched.push(url); return answer(Number(new URL(url).searchParams.get('page'))); };
  const parser = o.parser ?? ((body: string) => {
    const list = JSON.parse(body).products ?? [];
    return { items: list.map((p: any) => ({ itemId: String(p.id) })), hasMore: list.length > 0 };
  });
  const catalog = assembleCatalog({
    profiles: buildProfileRegistry([o.caps ?? shop('shop')]),
    getRulesetForUrl: () => ({ siteId: 'shop', version: '1.2.3', extract: jest.fn(), validate: jest.fn(), extractListing: parser }) as any,
    fetchSearch: fetch as any,
    fetchSearchDetail: fetch as any,
    challengeCooldown: new ChallengeCooldown({ now: () => T0, windowMs: 30 * 60_000 }),
    cfCookieStore: { cookiesFor: () => undefined, markStale: jest.fn(), markFresh: jest.fn() } as any,
    ...(keep ? { listKeep: keep } : {}),
  });
  const app = express();
  app.use('/', createCatalogRoute(catalog));
  const get = async (page = 1, known = false) => {
    const res = await request(app).get(`/catalog?store=shop&page=${page}`).set(known ? { 'x-known-items': '1' } : {});
    return { status: res.status, text: res.text };
  };
  return { bucket, sink, sent, clock, keep, fetched, get, kept: () => logs.filter(l => l.startsWith('[LIST-KEEP] kept')) };
}

beforeEach(() => {
  logs = [];
  resetCaptureReportStats();
  setListKeep(null);
  delete process.env[LIST_KEEP_ENV];
  delete process.env.SCRAPE_HOST_PAUSE;
  for (const level of ['log', 'warn', 'error', 'info'] as const) jest.spyOn(console, level).mockImplementation((m: unknown) => { logs.push(String(m)); });
});
afterEach(() => { jest.restoreAllMocks(); setListKeep(null); delete process.env[LIST_KEEP_ENV]; });

describe('a served page', () => {
  it('is one stored object and one report with url, read time and status, naming no item', async () => {
    const e = engine(() => ({ status: 200, body: PAGE, finalUrl: `https://www.${HOST}/products.json?limit=250&page=1` }), { keep: 'shop' });
    expect((await e.get()).status).toBe(200);
    await until(() => e.sent.length > 0);
    await settle();

    expect(e.bucket.puts).toHaveLength(1);
    expect(e.bucket.puts[0].key).toBe(keyOf(PAGE));
    expect(gunzipSync(e.bucket.puts[0].body).toString('utf8')).toBe(PAGE);
    expect(e.sent).toHaveLength(1);
    expect(e.sent[0]).toMatchObject({
      source: { site: 'shop', itemId: '', url: listUrl(1), extractedAt: new Date(T0).toISOString(), rulesetVersion: '1.2.3' },
      lane: 'api', httpStatus: 200, storageKey: keyOf(PAGE), alreadyStored: false, contentType: 'application/json; listing=page',
      engineVersion: '9.9.9', finalUrl: `https://www.${HOST}/products.json?limit=250&page=1`, bytesLen: BigInt(Buffer.byteLength(PAGE)),
    });
    expect(Buffer.from(e.sent[0].blobSha256).toString('hex')).toBe(createHash('sha256').update(PAGE).digest('hex'));
  });

  it('carries metadata that finds it in the bucket', async () => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop' });
    await e.get(2);
    await until(() => e.bucket.puts.length > 0);
    expect(e.bucket.puts[0].opts.metadata).toEqual({
      url: listUrl(2), 'fetched-at': new Date(T0).toISOString(), lane: 'api', site: HOST, 'listing-store': 'shop', 'listing-page': '2', 'listing-items': '3',
    });
  });

  it('read again an hour later with the same bytes is a second report and no second object', async () => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop' });
    await e.get();
    await until(() => e.sent.length === 1);
    e.clock.now += HOUR;
    await e.get();
    await until(() => e.sent.length === 2);
    expect(e.bucket.puts).toHaveLength(1);
    expect(e.sent.map(c => [c.source.extractedAt, c.alreadyStored, c.storageKey])).toEqual([
      [new Date(T0).toISOString(), false, keyOf(PAGE)], [new Date(T0 + HOUR).toISOString(), true, keyOf(PAGE)],
    ]);
  });

  it('read twice at once is one object and two reports, each with its own time', async () => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop' });
    let open!: () => void;
    e.bucket.gate = new Promise(r => { open = r; });
    await e.get();
    e.clock.now += 1000;
    await e.get();
    await until(() => e.bucket.heads > 0);
    await settle();
    expect(e.sent).toHaveLength(0); // nothing is at rest yet, so nothing is claimed
    open();
    await until(() => e.sent.length === 2);
    expect(e.bucket.puts).toHaveLength(1);
    const told = e.sent.map(c => [c.source.extractedAt, c.alreadyStored]).sort();
    expect(told).toEqual([[new Date(T0).toISOString(), false], [new Date(T0 + 1000).toISOString(), true]]);
  });

  it('keeps the read time of the answer, not of the upload', async () => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop' });
    let open!: () => void;
    e.bucket.gate = new Promise(r => { open = r; });
    await e.get();
    e.clock.now += HOUR;
    open();
    await until(() => e.sent.length === 1);
    expect(e.sent[0].source.extractedAt).toBe(new Date(T0).toISOString());
  });

  it('is kept even when the ruleset cannot read it', async () => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop', parser: () => { throw new Error('parser bug'); } });
    expect((await e.get()).status).toBe(502);
    await until(() => e.sent.length === 1);
    expect(e.bucket.puts).toHaveLength(1);
  });

  it('writes one log line with store, page, items, size and key, and never the body', async () => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop' });
    await e.get(4);
    await until(() => e.kept().length > 0);
    await settle();
    expect(e.kept()).toEqual([`[LIST-KEEP] kept shop page 4: items=3 bytes=${Buffer.byteLength(PAGE)} key=${keyOf(PAGE)} object=new end=false`]);
    expect(logs.join('\n')).not.toContain(SECRET);
    expect(logs.join('\n')).not.toContain('bucket.example.test');
  });
});

describe('the end of the list', () => {
  const EMPTY = products();
  it('is an empty page after page 1, reported and marked', async () => {
    const e = engine(() => ({ status: 200, body: EMPTY }), { keep: 'shop' });
    await e.get(3);
    await until(() => e.kept().length > 0);
    expect(e.sent).toHaveLength(1);
    expect(e.sent[0]).toMatchObject({ source: { itemId: '', url: listUrl(3) }, contentType: 'application/json; listing=end', httpStatus: 200 });
    expect(e.bucket.puts[0].opts.metadata).toMatchObject({ 'listing-page': '3', 'listing-items': '0', 'listing-end': 'true' });
    expect(e.kept()[0]).toContain('items=0');
    expect(e.kept()[0]).toContain('end=true');
  });

  it.each([[false], [true]])('is never page 1 (caller knows items: %s)', async known => {
    const e = engine(() => ({ status: 200, body: EMPTY }), { keep: 'shop' });
    await e.get(1, known);
    await settle();
    expect([e.bucket.heads, e.sent.length]).toEqual([0, 0]);
  });

  it('follows the profile about which page is the first', async () => {
    const e = engine(() => ({ status: 200, body: EMPTY }), { keep: 'shop', caps: shop('shop', undefined, { pageStart: 2 }) });
    await e.get(2);
    await settle();
    expect(e.sent).toHaveLength(0);
    await e.get(3);
    await until(() => e.sent.length > 0);
    expect(e.sent).toHaveLength(1);
  });
});

describe('what is not a served list is never kept', () => {
  const NOT_LISTS: [string, number, Answer | string][] = [
    ...[401, 403, 404, 429, 500, 503].map(status => [`a ${status} with a list body`, 1, { status, body: PAGE }] as [string, number, Answer]),
    ['a 404 past page 1', 5, { status: 404, body: PAGE }],
    ['the page-cap 400', 101, { status: 400, body: '{"errors":"Page * Limit exceeds the 25000 limit."}' }],
    ['a redirect answer', 1, { status: 302, body: PAGE }],
    ['a body whose status nobody saw', 1, PAGE],
    ['HTML', 1, { status: 200, body: '<html><title>Store</title></html>' }],
    ['an empty body', 1, { status: 200, body: '' }],
    ['JSON null', 2, { status: 200, body: 'null' }],
    ['a JSON array', 2, { status: 200, body: '[{"id":1}]' }],
    ['JSON without a products list', 2, { status: 200, body: '{"errors":"x"}' }],
    ['products that is not a list', 2, { status: 200, body: '{"products":{"id":1}}' }],
    ['a soft refusal beside an empty list', 3, { status: 200, body: '{"errors":"Throttled","products":[]}' }],
    ['an empty list with any other key', 3, { status: 200, body: '{"products":[],"note":null}' }],
    ...CHECKS.flatMap(([name, body]) => [403, 200].map(status => [`${name} with ${status}`, 1, { status, body }] as [string, number, Answer])),
  ];
  it.each(NOT_LISTS)('%s', async (_name, page, answer) => {
    const e = engine(() => answer, { keep: 'shop', parser: () => ({ items: [], hasMore: false }) });
    await e.get(page);
    await settle();
    expect([e.bucket.heads, e.bucket.puts.length, e.sent.length, e.kept().length]).toEqual([0, 0, 0, 0]);
  });

  it('a listing at another path, although its body has a products list', async () => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop', caps: shop('shop', `https://${HOST}/api/list.json?page={page}`) });
    expect((await e.get()).status).toBe(200);
    await settle();
    expect([e.bucket.heads, e.sent.length]).toEqual([0, 0]);
  });
});

describe('a redirected list', () => {
  const from = async (finalUrl: string, page = 1) => {
    const e = engine(() => ({ status: 200, body: PAGE, finalUrl }), { keep: 'shop' });
    expect((await e.get(page)).status).toBe(200); // the answer is not this unit's to change
    await until(() => e.kept().length > 0 || logs.some(l => l.includes('not kept')));
    return { puts: e.bucket.puts.length, sent: e.sent.length, dropped: logs.some(l => l.includes('redirected 1')) };
  };

  it.each([
    ['another host', 'https://other.example.test/products.json?limit=250&page=1', 1],
    ['a sibling host', 'https://eu.shop.example.test/products.json?limit=250&page=1', 1],
    ['another page', listUrl(1), 5],
    ['no page', `https://${HOST}/products.json?limit=250`, 5],
    ['another page size', `https://${HOST}/products.json?limit=30&page=5`, 5],
    ['another list', `https://${HOST}/collections/sale/products.json?limit=250&page=1`, 1],
    ['an unreadable address', 'nonsense', 1],
  ])('to %s is dropped and counted', async (_name, finalUrl, page) => {
    expect(await from(finalUrl, page)).toEqual({ puts: 0, sent: 0, dropped: true });
  });

  it.each([
    ['the same address', listUrl(5)],
    ['the same store with www', `https://www.${HOST}/products.json?limit=250&page=5`],
    ['the same page with one more parameter', `https://${HOST}/products.json?page=5&limit=250&country=US`],
  ])('to %s is kept', async (_name, finalUrl) => {
    expect(await from(finalUrl, 5)).toEqual({ puts: 1, sent: 1, dropped: false });
  });
});

describe('a redirect between a store and its www. name is the same store', () => {
  it.each([
    ['to www.', HOST, `www.${HOST}`],
    ['from www.', `www.${HOST}`, HOST],
  ])('%s', async (_name, asked, answered) => {
    const at = (host: string) => `https://${host}/products.json?limit=250&page=2`;
    const e = engine(() => ({ status: 200, body: PAGE, finalUrl: at(answered) }), { keep: 'shop', caps: shop('shop', `https://${asked}/products.json?limit=250&page={page}`) });
    await e.get(2);
    await until(() => e.kept().length > 0 || logs.some(l => l.includes('not kept')));
    expect(e.sent.map(c => [c.source.url, c.finalUrl])).toEqual([[at(asked), at(answered)]]);
    expect(e.bucket.puts).toHaveLength(1);
  });
});

describe('a page the spine did not take', () => {
  it('is never logged as kept: the line says it was not reported', async () => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop', refuse: true });
    await e.get();
    await until(() => logs.some(l => l.startsWith('[LIST-KEEP]')));
    await settle();
    expect(e.bucket.puts).toHaveLength(1);
    expect(logs.filter(l => l.startsWith('[LIST-KEEP]'))).toEqual([
      `[LIST-KEEP] WARN stored but NOT reported shop page 1: items=3 bytes=${Buffer.byteLength(PAGE)} key=${keyOf(PAGE)} object=new end=false`,
    ]);
  });
});

describe('the raw store cannot touch the answer', () => {
  const plain = async (page = 1) => engine(() => ({ status: 200, body: PAGE })).get(page);

  it('a failing store: same answer, no report, the drop is counted', async () => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop' });
    e.bucket.fail = true;
    expect(await e.get()).toEqual(await plain());
    await until(() => logs.some(l => l.includes('[LIST-KEEP] WARN')));
    expect(e.sent).toHaveLength(0);
    expect(logs.filter(l => l.startsWith('[LIST-KEEP]'))).toEqual([expect.stringMatching(/WARN 1 list page\(s\) not kept .*busy 0, too large 0, redirected 0, not stored 1.* 1 in total/)]);
  });

  it('a hung store: every answer comes at once, the work in flight is bounded, the rest is one counted line', async () => {
    const e = engine(page => ({ status: 200, body: products(page) }), { keep: 'shop' });
    e.bucket.gate = new Promise(() => undefined);
    for (let page = 1; page <= MAX_LISTS_IN_FLIGHT + 3; page++) expect((await e.get(page)).status).toBe(200);
    await settle();
    expect(MAX_LISTS_IN_FLIGHT).toBe(4);
    expect(e.bucket.heads).toBe(4);
    const line = () => logs.filter(l => l.includes('not kept'));
    expect(line()).toEqual([expect.stringContaining('1 list page(s) not kept since the last line (busy 1, too large 0, redirected 0, not stored 0)')]);
    e.clock.now += 60_000;
    await e.get(50);
    expect(line()).toHaveLength(2);
    expect(line()[1]).toContain('3 list page(s) not kept since the last line (busy 3, too large 0, redirected 0, not stored 0), 4 in total');
  });

  it('a slot is free again once its page is settled', async () => {
    const e = engine(page => ({ status: 200, body: products(page) }), { keep: 'shop' });
    for (let page = 1; page <= MAX_LISTS_IN_FLIGHT * 2 + 1; page++) {
      await e.get(page);
      await until(() => e.sent.length === page);
    }
    expect(e.sent).toHaveLength(MAX_LISTS_IN_FLIGHT * 2 + 1);
  });

  it('a spine that never answers holds its slot, so reports in flight are bounded too', async () => {
    const asked: string[] = [];
    const bucket = new Bucket();
    const keep = new ListKeep('shop', { sink: new ObjectStoreCaptureSink(bucket, CONFIG), engineVersion: 'v', report: r => { asked.push(r.url); return new Promise(() => undefined); } });
    const offer = (page: number) => keep.offer({ siteId: 'shop', page, firstPage: page === 1, url: listUrl(page), status: 200, body: products(page) });
    for (let page = 1; page <= 4; page++) offer(page);
    await until(() => asked.length === 4);
    await settle();
    for (let page = 5; page <= 8; page++) offer(page); // all four are stored, and none has been answered
    await settle();
    expect([asked.length, bucket.puts.length]).toEqual([4, 4]);
  });

  it.each([
    ['throws', { capture: async () => undefined, persist: () => { throw new Error('sink bug'); } }],
    ['rejects', { capture: async () => undefined, persist: async () => { throw new Error('sink bug'); } }],
    ['cannot store (no raw store configured)', new NoopCaptureSink()],
  ] as [string, CaptureSink][])('a sink that %s', async (_name, sink) => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop', sink });
    expect(await e.get()).toEqual(await plain());
    await until(() => logs.some(l => l.includes('not stored 1')));
    expect(logs.filter(l => l.includes('not stored 1'))).toHaveLength(1);
    expect(e.sent).toHaveLength(0);
  });

  it('a reporter that throws leaves the object kept and frees the slot', async () => {
    const bucket = new Bucket();
    const keep = new ListKeep('shop', { sink: new ObjectStoreCaptureSink(bucket, CONFIG), engineVersion: 'v', report: () => { throw new Error('reporter bug'); } });
    for (let page = 1; page <= 6; page++) {
      keep.offer({ siteId: 'shop', page, firstPage: page === 1, url: listUrl(page), status: 200, body: products(page) });
      await until(() => bucket.puts.length === page);
      await settle();
    }
    expect(bucket.puts).toHaveLength(6);
  });

  it('page persistence switched off stores and reports nothing', async () => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop', config: { pagesEnabled: false } });
    expect(await e.get()).toEqual(await plain());
    await until(() => logs.some(l => l.includes('not stored 1')));
    expect([e.bucket.heads, e.sent.length, logs.filter(l => l.includes('not stored 1')).length]).toEqual([0, 0, 1]);
  });

  it('a full raw-store queue drops the page instead of waiting', async () => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop', config: { concurrency: 1, queueMax: 1 } });
    e.bucket.gate = new Promise(() => undefined);
    for (const n of [1, 2]) await e.sink.capture(buildRawCapture({ url: `https://${HOST}/${n}`, lane: 'wire', bytes: Buffer.from(`x${n}`) }));
    await e.get();
    await until(() => logs.some(l => l.includes('not stored 1')));
    expect(logs.some(l => l.includes('not stored 1'))).toBe(true);
  });

  it('works on the page only after the answer is out', async () => {
    const order: string[] = [];
    const keep = new ListKeep('shop', { sink: { capture: async () => undefined, persist: async () => { order.push('store'); return undefined; } }, engineVersion: 'v' });
    keep.offer({ siteId: 'shop', page: 1, firstPage: true, url: listUrl(1), status: 200, body: PAGE });
    await Promise.resolve();
    order.push('answer');
    await until(() => order.length === 2);
    expect(order).toEqual(['answer', 'store']);
  });

  it('without a reporter the page is still stored', async () => {
    const e = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop', reporting: false });
    await e.get();
    await until(() => logs.some(l => l.startsWith('[LIST-KEEP]')));
    expect([e.bucket.puts.length, e.sent.length, e.kept().length]).toEqual([1, 0, 0]);
    expect(logs.filter(l => l.startsWith('[LIST-KEEP]'))).toEqual([expect.stringContaining('[LIST-KEEP] stored, reporting is off: shop page 1: ')]);
  });
});

describe('body size', () => {
  const bodyOf = (bytes: number) => { const head = '{"products":[{"id":1,"t":"'; return `${head}${'é'.repeat(Math.floor((bytes - head.length - 4) / 2))}${(bytes - head.length - 4) % 2 ? 'x' : ''}"}]}`; };
  it.each([[0, 1], [1, 0]])('%i byte(s) over the limit stores %i object(s)', async (over, objects) => {
    const body = bodyOf(MAX_LIST_PAGE_BYTES + over);
    expect(Buffer.byteLength(body)).toBe(MAX_LIST_PAGE_BYTES + over);
    const e = engine(() => ({ status: 200, body }), { keep: 'shop' });
    expect((await e.get()).status).toBe(200); // the answer is the same on both sides
    await until(() => e.sent.length > 0 || logs.some(l => l.includes('too large 1')));
    expect([e.bucket.puts.length, e.sent.length, logs.some(l => l.includes('too large 1'))]).toEqual([objects, objects, objects === 0]);
  });
});

describe('a body past the limit', () => {
  it('is dropped without being copied', async () => {
    const keep = new ListKeep('shop', { sink: new NoopCaptureSink(), engineVersion: 'v' });
    const body = `{"products":[${' '.repeat(MAX_LIST_PAGE_BYTES)}]}`;
    const copy = jest.spyOn(Buffer, 'from');
    keep.offer({ siteId: 'shop', page: 1, firstPage: true, url: listUrl(1), status: 200, body });
    await until(() => logs.some(l => l.includes('too large 1')));
    const copied = (copy.mock.calls as unknown[][]).some(([first]) => first === body);
    expect([copied, logs.some(l => l.includes('too large 1'))]).toEqual([false, true]);
  });
});

describe('a store that is not listed', () => {
  it.each([['unset', undefined], ['empty', ''], ['another store', 'other']])('%s: no call, no object, the same answer', async (_name, keep) => {
    const e = engine(() => ({ status: 200, body: PAGE }), keep === undefined ? {} : { keep });
    const store = jest.spyOn(e.sink as ObjectStoreCaptureSink, 'persist');
    const listed = engine(() => ({ status: 200, body: PAGE }), { keep: 'shop' });
    expect(await e.get()).toEqual(await listed.get());
    await settle();
    expect(store).not.toHaveBeenCalled();
    expect([e.bucket.heads, e.sent.length, logs.filter(l => l.startsWith('[LIST-KEEP]')).length - listed.kept().length]).toEqual([0, 0, 0]);
  });

  it('the store is asked the same requests with keeping on and off', async () => {
    const asked = async (keep?: string) => {
      const e = engine(page => ({ status: 200, body: page < 4 ? products(page) : products() }), keep ? { keep } : {});
      const answers: object[] = [];
      for (const page of [1, 2, 3, 4]) answers.push(await e.get(page));
      await settle();
      return { fetched: e.fetched, answers };
    };
    const off = await asked();
    expect(off.fetched).toEqual([1, 2, 3, 4].map(listUrl));
    expect(await asked('shop')).toEqual(off);
  });
});

describe(`${LIST_KEEP_ENV}`, () => {
  const make = (raw: string | undefined) => new ListKeep(raw, { sink: new NoopCaptureSink(), engineVersion: 'v' });

  it('names stores; a malformed entry or a keyword is ignored with a warning', () => {
    const keep = make(' sentai, solaris,,sentai,bad/id,all ');
    expect(['sentai', 'solaris', 'bad/id', 'all', 'mfc'].map(s => keep.covers(s))).toEqual([true, true, false, false, false]);
    expect(keep.warnings()).toHaveLength(2);
    expect(keep.warnings()[0]).toContain('"bad/id"');
    expect(keep.warnings()[1]).toContain('"all"');
    expect(keep.describe()).toContain('sentai, solaris');
  });

  it('a pasted value cannot forge a log line', () => {
    expect(make('x\ny').warnings()[0]).not.toContain('\n');
  });

  it.each([[undefined], [''], [' , ']])('%p is off', raw => {
    expect(make(raw).covers('sentai')).toBe(false);
    expect(make(raw).describe()).toContain('off');
  });

  it('is read once, and unset builds nothing', () => {
    expect(getListKeep()).toBeUndefined();
    process.env[LIST_KEEP_ENV] = 'shop';
    expect(getListKeep()).toBeUndefined();
    setListKeep(null);
    expect(getListKeep()?.covers('shop')).toBe(true);
    expect(getListKeep()).toBe(getListKeep());
  });

  it.each([[''], ['  ']])('%j builds nothing either', raw => {
    expect(getListKeep({ [LIST_KEEP_ENV]: raw })).toBeUndefined();
  });

  it('says at boot whether the pages are reported', () => {
    const env = { [LIST_KEEP_ENV]: 'shop', INGEST_BASE_URL: 'http://127.0.0.1:1' };
    expect(getListKeep(env)!.describe()).toContain('NOT reported');
    setListKeep(null);
    expect(getListKeep({ ...env, REPORT_CAPTURES: 'true' })!.describe()).toMatch(/stored and reported$/);
  });

  it('a spine that cannot be reached is said in the line, through the real wiring', async () => {
    const keep = getListKeep({ [LIST_KEEP_ENV]: 'shop', INGEST_BASE_URL: 'not-an-address', REPORT_CAPTURES: 'true' })!;
    (keep as any).deps.sink = new ObjectStoreCaptureSink(new Bucket(), CONFIG);
    keep.offer({ siteId: 'shop', page: 1, firstPage: true, url: listUrl(1), status: 200, body: PAGE });
    await until(() => logs.some(l => l.startsWith('[LIST-KEEP]')));
    expect(logs.filter(l => l.startsWith('[LIST-KEEP]'))).toEqual([expect.stringContaining('WARN stored but NOT reported shop page 1')]);
  });

  it('the runtime uses the process instance when none is injected', async () => {
    const offer = jest.fn();
    setListKeep({ covers: (s: string) => s === 'shop', offer } as unknown as ListKeep);
    await engine(() => ({ status: 200, body: PAGE })).get();
    expect(offer).toHaveBeenCalledTimes(1);
    expect(offer.mock.calls[0][0]).toEqual({ siteId: 'shop', page: 1, firstPage: true, url: listUrl(1), status: 200, body: PAGE, rulesetVersion: '1.2.3' });
  });
});

describe('the sink: persist() beside capture()', () => {
  it('leaves an ordinary page capture exactly as it was', async () => {
    const bucket = new Bucket();
    const sink = new ObjectStoreCaptureSink(bucket, CONFIG);
    await sink.capture(buildRawCapture({ url: listUrl(1), lane: 'api', bytes: Buffer.from(PAGE), fetchedAt: new Date(T0).toISOString() }));
    await sink.flush();
    expect(bucket.puts[0].opts.metadata).toEqual({ url: listUrl(1), 'fetched-at': new Date(T0).toISOString(), lane: 'api', site: HOST });
  });

  it('says nothing is stored when the twin upload it waited for failed', async () => {
    const bucket = new Bucket();
    bucket.fail = true;
    let open!: () => void;
    bucket.gate = new Promise(r => { open = r; });
    const sink = new ObjectStoreCaptureSink(bucket, CONFIG);
    const one = buildRawCapture({ url: listUrl(1), lane: 'api', bytes: Buffer.from(PAGE) });
    const both = Promise.all([sink.persist(one), sink.persist(one)]);
    await until(() => bucket.heads > 0);
    await settle();
    open();
    expect(await both).toEqual([undefined, undefined]);
    expect(bucket.heads).toBe(1);
  });

  const capture = (text: string, lane: 'api' | 'asset' = 'api') =>
    buildRawCapture({ url: `https://${HOST}/x`, lane, bytes: lane === 'asset' ? Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(text)]) : Buffer.from(text) });

  it('an ordinary capture never holds a worker for its twin', async () => {
    const bucket = new Bucket();
    let open!: () => void;
    bucket.gate = new Promise(r => { open = r; });
    const sink = new ObjectStoreCaptureSink(bucket, { ...CONFIG, concurrency: 2 });
    for (const text of ['same', 'same', 'other']) await sink.capture(capture(text));
    await until(() => bucket.heads === 2);
    expect(bucket.heads).toBe(2); // the twin gave its worker back, and "other" has it
    open();
    await sink.flush();
  });

  it('a list page goes ahead of waiting images, as every page does', async () => {
    const bucket = new Bucket();
    let open!: () => void;
    bucket.gate = new Promise(r => { open = r; });
    const sink = new ObjectStoreCaptureSink(bucket, { ...CONFIG, concurrency: 1 });
    await sink.capture(capture('running'));
    await sink.capture(capture('image', 'asset'));
    const page = sink.persist(capture('page'));
    open();
    await page;
    await sink.flush();
    expect(bucket.puts.map(p => p.key.split('/')[0])).toEqual(['raw-json', 'raw-json', 'raw-img']);
  });

  it('has no answer for the image lane', async () => {
    const bucket = new Bucket();
    const sink = new ObjectStoreCaptureSink(bucket, CONFIG);
    expect(await sink.persist(buildRawCapture({ url: 'https://cdn.example.test/a.jpg', lane: 'asset', bytes: Buffer.from('x') }))).toBeUndefined();
    expect(bucket.heads).toBe(0);
  });
});
