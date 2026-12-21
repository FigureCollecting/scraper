/**
 * Test helper (LIST-TURN): the crawler, its ledger and a fake scraper on ONE simulated clock. The fake scraper
 * serves a paged catalog (pagedCatalogEngine) behind the REAL ChallengeCooldown: while a host is stopped its
 * list pages answer the 503 cooldown envelope and no store request is made, and /health/detailed shows the
 * real `challengeHistory`. No network.
 */
import { runCrawlerPass, type CrawlerConfig, type CrawlerDeps, type CrawlerStoreSummary, type FetchLike } from '../../crawler/crawler';
import { createHealthChallengeReader } from '../../crawler/listTurn';
import { createMemoryLedgerStore, type Ledger, type MemoryLedgerStore } from '../../crawler/ledger';
import { createMemoryListsStateStore } from '../../crawler/listsState';
import { ChallengeCooldown } from '../../services/challengeCooldown';
import { fakeClock, makePagedEngine, type EngineReply, type PagedStoreSpec } from './pagedCatalogEngine';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** The CronJob's first pass: hourly at :30. */
export const T0 = Date.parse('2026-12-22T00:30:00.000Z');

export const listTurnConfig = (over: Partial<CrawlerConfig> = {}): CrawlerConfig => ({
  scraperServiceUrl: 'http://scraper.test',
  mode: 'both',
  phases: ['recent', 'backfill'],
  stores: ['sentai'],
  ledgerDir: '/unused',
  recentMaxPages: 3,
  backfillPagesPerRun: 5,
  maxRequests: 1000,
  maxEnqueuePerStore: 50,
  maxConcurrency: 1,
  requestSpacingMs: 0,
  requestTimeoutMs: 5000,
  reobserveAfterMs: 7 * DAY_MS,
  exhaustedRecheckMs: 7 * DAY_MS,
  storeEnqueueCaps: {},
  rangeStores: [],
  rangeIdsPerRun: 50,
  rangeFrontiers: {},
  seedSpacingMs: 0,
  reobserveMinAgeMs: 12 * HOUR_MS,
  maxReobservePerStore: 0,
  storeReobserveCaps: {},
  reobserveDryRun: false,
  rangeReanchorMs: DAY_MS,
  rangeReanchorMaxDelta: 50_000,
  rangeGapBudget: 0,
  rangeGaps: {},
  rangeGapDryRun: false,
  listTurn: { sentai: { fixed: 0, sweep: 1 } },
  ...over,
});

export interface WorldOptions {
  cfg?: Partial<CrawlerConfig>;
  ledgers?: Record<string, Ledger>;
  start?: number;
  /** Replaces a list page's answer (undefined = the normal one). */
  reply?: (store: string, page: number) => EngineReply | undefined;
  ingest?: (url: string) => EngineReply | undefined;
  /** Replaces the /health/detailed body; a thrown error = unreachable. */
  health?: () => unknown;
  /** Called before every request the crawler makes (a crash is simulated by copying the ledger here). */
  onRequest?: (line: string) => void;
}

export const makeWorld = (specs: Record<string, PagedStoreSpec>, opts: WorldOptions = {}) => {
  const clock = fakeClock(opts.start ?? T0);
  const cooldown = new ChallengeCooldown({ now: clock.now, windowMs: 30 * 60_000, maxWindowMs: 6 * HOUR_MS });
  const engine = makePagedEngine(specs, { reply: opts.reply, ingest: opts.ingest });
  const ledgers: MemoryLedgerStore = createMemoryLedgerStore(opts.ledgers ?? {});
  let healthReads = 0;
  let refusedByStop = 0;
  const answer = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    opts.onRequest?.(`${init?.method ?? 'GET'} ${u.pathname}${u.search}`);
    if (u.pathname === '/health/detailed') {
      healthReads++;
      return answer(200, opts.health ? opts.health() : { challengeHistory: cooldown.history() });
    }
    const host = `${u.searchParams.get('store')}.test`;
    if (u.pathname === '/catalog' && cooldown.isOpen(host)) {
      refusedByStop++;
      return answer(503, { error: 'cooldown', host, remainingMs: cooldown.remaining(host) });
    }
    return engine.fetch(url, init);
  };
  const pass = async (cfgOver: Partial<CrawlerConfig> = {}, deps: Partial<CrawlerDeps> = {}) => {
    const mark = engine.calls.length;
    const cfg = listTurnConfig({ ...opts.cfg, ...cfgOver });
    const summary = await runCrawlerPass(cfg, {
      fetch,
      ledgerStore: ledgers,
      listsStore: createMemoryListsStateStore(),
      now: clock.now,
      sleep: clock.sleep,
      readChallengeHistory: createHealthChallengeReader(cfg.scraperServiceUrl, fetch, 1000),
      ...deps,
    });
    const calls = engine.calls.slice(mark);
    return {
      summary,
      calls,
      store: (siteId = 'sentai'): CrawlerStoreSummary => summary.stores.find((s) => s.siteId === siteId)!,
      pages: (siteId = 'sentai'): number[] => calls.filter((c) => c.method === 'GET' && c.store === siteId).map((c) => c.page!),
      posts: (siteId = 'sentai'): string[] => calls.filter((c) => c.method === 'POST' && c.store === siteId).map((c) => c.line.split('/').pop()!),
    };
  };
  return {
    clock,
    cooldown,
    engine,
    ledgers,
    pass,
    healthReads: () => healthReads,
    refusedByStop: () => refusedByStop,
    /** Moves the clock to the n-th hourly pass. */
    at: (n: number): void => clock.set((opts.start ?? T0) + n * HOUR_MS),
    turn: (siteId = 'sentai') => ledgers.files.get(siteId)?.recent.listTurn as Record<string, any> | undefined,
    known: (siteId = 'sentai'): string[] => Object.keys(ledgers.files.get(siteId)?.enqueued ?? {}),
  };
};
