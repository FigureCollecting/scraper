/**
 * A refused backfill page: its cursor is kept, and it is asked again after 24 h, then every 7 days while it
 * keeps failing. Page 1 and the recent read are untouched. Hourly passes against a fake engine, fake clock.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCrawlerPass } from '../../crawler/crawler';
import { loadCrawlerConfig } from '../../crawler/config';
import { createEmptyLedger, createFileLedgerStore, createMemoryLedgerStore, type Ledger, type LedgerStore } from '../../crawler/ledger';
import { createMemoryListsStateStore } from '../../crawler/listsState';
import { fakeClock, idRun, itemUrl, makePagedEngine, type EngineReply } from '../helpers/pagedCatalogEngine';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-20T01:30:00.000Z');
const REFUSED: EngineReply = { status: 502, body: { error: 'catalog failed', siteId: 'shop', reason: 'store answered 403', reported: true } };

beforeEach(() => {
  for (const level of ['log', 'warn', 'error', 'info'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

/** A store of 100 pages, pages 1-4 known; `answer` may refuse a page. */
function rig(answer: (page: number, hour: number) => EngineReply | undefined, options: { store?: LedgerStore; backfill?: unknown; env?: Record<string, string> } = {}) {
  let hour = 0;
  const asked: { page: number; hour: number }[] = [];
  const engine = makePagedEngine({ shop: { pageSize: 5, items: idRun('s', 1000, 500) } }, {
    reply: (_store, page) => { asked.push({ page, hour }); return answer(page, hour); },
  });
  const ledger = createEmptyLedger('shop');
  for (const id of idRun('s', 1000, 20)) ledger.enqueued[id] = { at: new Date(T0).toISOString(), collectUrl: itemUrl('shop', id) };
  ledger.backfill = { cursor: 5, ...(options.backfill as object) } as Ledger['backfill'];
  const store = options.store ?? createMemoryLedgerStore({ shop: ledger });
  const clock = fakeClock(T0);
  const config = loadCrawlerConfig({
    SCRAPER_SERVICE_URL: 'http://scraper.test', CRAWLER_STORES: 'shop', CRAWLER_MODE: 'both', CRAWLER_LEDGER_DIR: '/unused', CRAWLER_RECENT_MAX_PAGES: '3',
    CRAWLER_BACKFILL_PAGES_PER_RUN: '1', CRAWLER_MAX_REQUESTS: '400', CRAWLER_REQUEST_SPACING_MS: '0', ...options.env,
  }, []);
  const run = async (hours: number, every = 1, ledgerStore = store) => {
    for (const end = hour + hours; hour < end; hour += every) {
      clock.set(T0 + hour * HOUR);
      await runCrawlerPass(config, { fetch: engine.fetch, ledgerStore, listsStore: createMemoryListsStateStore(), now: clock.now, sleep: clock.sleep });
    }
  };
  return { run, ledger, hoursOf: (page: number) => asked.filter(a => a.page === page).map(a => a.hour), load: async () => (await store.load('shop')) as Ledger };
}

describe('a refused backfill page', () => {
  it('is asked again after 24 h, then every 7 days, while page 1 keeps its hourly read', async () => {
    const r = rig(page => (page >= 5 ? REFUSED : undefined));
    await r.run(22 * 24);
    // A refusal is stamped some seconds into its pass, so the pass exactly 24 h later is still too early: the next one asks.
    expect(r.hoursOf(5)).toEqual([0, 25, 25 + 169, 25 + 2 * 169]);
    expect(r.hoursOf(6)).toEqual([]);
    expect(r.hoursOf(1)).toHaveLength(22 * 24);
    expect((await r.load()).backfill).toMatchObject({ cursor: 5, refused: { page: 5, failures: 4 } });
    expect((await r.load()).backfill).not.toHaveProperty('exhaustedAt');
    expect((await r.load()).backfill).not.toHaveProperty('exhaustCandidateCursor');
  });

  it('a served page clears it: the walk goes on, and the next refusal starts at 24 h again', async () => {
    const r = rig((page, hour) => ((page === 5 && hour < 30) || page === 8 ? REFUSED : undefined));
    await r.run(24 + 168 + 60);
    expect(r.hoursOf(5)).toEqual([0, 25, 194]);
    expect(r.hoursOf(6)).toEqual([195]);
    expect(r.hoursOf(8)).toEqual([197, 197 + 25]);
    expect((await r.load()).backfill).toMatchObject({ cursor: 8, refused: { page: 8, failures: 2 } });
  });

  it('the wait survives a restart: each pass reads the ledger file again', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refused-page-'));
    try {
      const r = rig(page => (page >= 5 ? REFUSED : undefined), { store: createFileLedgerStore(dir) });
      await createFileLedgerStore(dir).save(r.ledger);
      for (let i = 0; i < 30; i++) await r.run(1, 1, createFileLedgerStore(dir));
      expect(r.hoursOf(5)).toEqual([0, 25]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the first page ever asked of a backfill is kept as its cursor', async () => {
    const r = rig(page => (page >= 2 ? REFUSED : undefined), { backfill: { cursor: null } });
    await r.run(30);
    expect(r.hoursOf(2)).toEqual([0, 25]);
    expect((await r.load()).backfill.cursor).toBe(2);
  });

  const at = new Date(T0 - 30 * DAY).toISOString();
  it.each<[string, unknown]>([
    ['null', null], ['text', 'x'], ['a list', []], ['no fields', {}], ['no time', { page: 5, failures: 1 }], ['a time that is no date', { page: 5, failures: 1, at: 'soon' }],
    ['a time that is a number', { page: 5, failures: 1, at: 5 }], ['no count', { page: 5, at }], ['a count of 0', { page: 5, failures: 0, at }], ['a count of 1.5', { page: 5, failures: 1.5, at }],
    ['no page', { failures: 1, at }], ['a page of -1', { page: -1, failures: 1, at }], ['a time years ahead', { page: 5, failures: 1, at: '2099-01-01T00:00:00.000Z' }],
  ])('a garbled note (%s) means wait 7 days, never ask now, and it repairs itself', async (_what, refused) => {
    const r = rig(() => undefined, { backfill: { refused } });
    await r.run(169);
    expect(r.hoursOf(5)).toEqual([168]);
    expect((await r.load()).backfill).not.toHaveProperty('refused');
  });

  it('a scraper that cannot be reached is no refusal: the page is asked on the next pass', async () => {
    const r = rig((page, hour) => (page === 5 && hour < 2 ? { status: 500, body: {} } : undefined));
    await r.run(3);
    expect(r.hoursOf(5)).toEqual([0, 1, 2]);
  });

  it('a cooling host was not asked: that does not count either', async () => {
    const r = rig((page, hour) => (page === 5 && hour < 2 ? { status: 503, body: { error: 'cooldown', remainingMs: 1000 } } : undefined));
    await r.run(3);
    expect(r.hoursOf(5)).toEqual([0, 1, 2]);
  });

  it('the re-check of a confirmed end is spaced the same way, and the end stays confirmed', async () => {
    const r = rig(page => (page >= 5 ? REFUSED : undefined), { backfill: { exhaustedAt: new Date(T0 - 8 * DAY).toISOString() } });
    await r.run(10 * 24);
    expect(r.hoursOf(5)).toEqual([0, 25, 194]);
    expect((await r.load()).backfill.exhaustedAt).toBe(new Date(T0 - 8 * DAY).toISOString());
  });

  it('a page pool waits too, and keeps the pages it has read', async () => {
    const r = rig(page => (page === 6 ? REFUSED : undefined), { env: { CRAWLER_PAGE_POOL: 'shop', CRAWLER_BACKFILL_PAGES_PER_RUN: '3', CRAWLER_PAGE_POOL_LOOKAHEAD: '3' } });
    await r.run(21 * 24);
    expect(r.hoursOf(6).length).toBeGreaterThan(1);
    expect(r.hoursOf(6).length).toBeLessThanOrEqual(4);
    const gaps = r.hoursOf(6).slice(1).map((h, i) => h - r.hoursOf(6)[i]);
    expect(gaps[0]).toBeGreaterThanOrEqual(24);
    for (const gap of gaps.slice(1)) expect(gap).toBeGreaterThanOrEqual(168);
  });
});

it('a refused page 1 is asked on every pass, as before, and leaves no note', async () => {
  const r = rig(page => (page === 1 ? REFUSED : undefined));
  await r.run(5);
  expect(r.hoursOf(1)).toEqual([0, 1, 2, 3, 4]);
  expect((await r.load()).backfill).toEqual({ cursor: 5 });
});
