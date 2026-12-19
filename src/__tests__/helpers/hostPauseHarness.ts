/**
 * Test-only harness for SCRAPE_HOST_PAUSE (U1): a real ScrapeQueue, ChallengeCooldown and HostClock on
 * jest's fake clock, with MFC's real capability shape (impersonate transport, residential exit, a 6000 ms
 * floor) beside plain stores, and a scripted transport that logs every send. No network.
 *
 * Import this module FIRST: the residential proxy is resolved once, when residentialEgress loads.
 */
process.env.RESIDENTIAL_PROXY_URL = 'socks5h://127.0.0.1:1';

import type { ExtractionRuleset, SearchFetch, StoreCapabilities } from '@figurecollecting/scraper-plugin-contract';
import { ChallengeCooldown } from '../../services/challengeCooldown';
import type { FetchFailureReport } from '../../services/failureReporter';
import { createExtractionRegistry } from '../../services/extractionRegistry';
import { HostClock, parseHostClockScope, type HostClockOptions } from '../../services/hostClock';
import type { ScrapeQueueStore } from '../../services/queueStore';
import { ScrapeQueue } from '../../services/scrapeQueue';
import { okWriteStats } from './ingestWriteStats';

export const MFC = 'myfigurecollection.net';
export const MFC_FLOOR = 6000;
export const MIN = 60_000;
/** The fake clock's start: an exact second, so an HTTP date can name it. */
export const T0 = Date.UTC(2026, 11, 19, 18, 0, 0);

export const CLEAN = '<html><body><h1>Figure</h1></body></html>';
export const CLOUDFLARE = '<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={}</script></body></html>';

export interface StoreSpec {
  siteId: string;
  domain: string;
  baseDelayMs: number;
  searchFetch?: SearchFetch;
  retrieval?: StoreCapabilities['retrieval'];
  extractAsync?: (html: string, url: string, ctx: any) => Promise<any>;
}

export const MFC_STORE: StoreSpec = {
  siteId: 'mfc',
  domain: MFC,
  baseDelayMs: MFC_FLOOR,
  searchFetch: { transport: 'impersonate', browser: 'chrome142', egress: 'residential' },
  retrieval: {
    byId: { urlTemplate: `https://${MFC}/item/{id}`, idKind: 'store-internal' },
    byListing: { urlTemplate: `https://${MFC}/?mode=browse&page={page}`, order: 'newest' },
    seedLists: [{ id: 'top', url: `https://${MFC}/item/browse/top/`, cadence: 'weekly' }],
  },
};

export const OTHER_STORE: StoreSpec = { siteId: 'other', domain: 'other.test', baseDelayMs: 1000, searchFetch: { transport: 'http' } };

export const itemUrl = (id: number | string, domain = MFC): string => `https://${domain}/item/${id}`;

/** One scripted answer. A string is a 200 body; an Error rejects. */
export type Answer =
  | string
  | Error
  | { status?: number; body: string; finalUrl?: string; retryAfter?: string; mitigated?: string };

export interface Send {
  at: number;
  url: string;
}

export function registryOf(specs: readonly StoreSpec[]) {
  const registry = createExtractionRegistry();
  for (const s of specs) {
    registry.registerSite({
      siteId: s.siteId,
      name: s.siteId,
      domains: [s.domain],
      rateLimit: { domain: s.domain, baseDelayMs: s.baseDelayMs, minDelayMs: 500, maxDelayMs: 180_000, backoffMultiplier: 2, recoveryDivisor: 1.5, successThreshold: 4 },
      requiresBrowser: false,
      allowedCookies: [],
      ...(s.searchFetch ? { searchFetch: s.searchFetch } : {}),
      ...(s.retrieval ? { retrieval: s.retrieval } : {}),
    });
    const extract: ExtractionRuleset['extract'] = (_html, url) => ({
      source: { site: s.siteId, itemId: new URL(url).pathname.split('/').pop() as string, url, extractedAt: '2026-12-19T00:00:00.000Z', rulesetVersion: '1.0.0' },
      fields: { name: 'Figure' },
      warnings: [],
    });
    registry.registerRuleset({
      siteId: s.siteId,
      version: '1.0.0',
      extract,
      ...(s.extractAsync ? { extractAsync: s.extractAsync } : {}),
      extractListing: () => ({ items: [{ itemId: '1' }], hasMore: true }),
      extractSeedList: () => ({ items: [{ itemId: '1' }] }),
      validate: () => ({ valid: true, errors: [], warnings: [] }),
    } as ExtractionRuleset);
  }
  return registry;
}

export interface Rig {
  queue: ScrapeQueue;
  registry: ReturnType<typeof registryOf>;
  cooldown: ChallengeCooldown;
  clock: HostClock;
  /** Every request handed to a transport, in order. */
  sends: Send[];
  /** The failure table's rows. */
  reports: FetchFailureReport[];
  /** The transport both non-browser lanes use. */
  transport: (url: string) => Promise<any>;
  enqueue: (url: string, options?: Record<string, unknown>) => void;
  sendsTo: (domain: string) => Send[];
}

export interface RigOptions {
  specs?: readonly StoreSpec[];
  /** The answer to the n-th send (0-based) of a url. */
  answer?: (url: string, n: number) => Answer | Promise<Answer>;
  /** How long each answer takes. */
  latencyMs?: number;
  store?: ScrapeQueueStore;
  cooldown?: ChallengeCooldown;
  clockScope?: string;
  /** The shared clock's options, e.g. a seeded jitter. */
  clockOptions?: HostClockOptions;
}

export function makeRig(options: RigOptions = {}): Rig {
  const specs = options.specs ?? [MFC_STORE, OTHER_STORE];
  const registry = registryOf(specs);
  const sends: Send[] = [];
  const reports: FetchFailureReport[] = [];
  const cooldown = options.cooldown ?? new ChallengeCooldown({ now: () => Date.now(), windowMs: 30 * MIN });
  const scope = options.clockScope ?? MFC;
  const clock = new HostClock(parseHostClockScope(scope), scope, options.clockOptions);
  const transport = async (url: string): Promise<any> => {
    const n = sends.length;
    sends.push({ at: Date.now() - T0, url });
    const answer = await (options.answer?.(url, n) ?? CLEAN);
    if (options.latencyMs) await new Promise<void>(resolve => setTimeout(resolve, options.latencyMs));
    if (answer instanceof Error) throw answer;
    return typeof answer === 'string' ? { status: 200, body: answer } : answer;
  };
  const queue = new ScrapeQueue(false);
  queue.setPluginRegistry(registry);
  queue.setIngestEmitter({ send: async () => okWriteStats() });
  const page = async (url: string) => {
    const a = await transport(url);
    return { html: a.body, url, title: '', ...(a.status !== undefined ? { statusCode: a.status } : {}) };
  };
  queue.setScrapingService({ scrapePage: page, scrapePageStealth: page } as any);
  queue.setIngestTransports({ impersonate: transport, http: transport });
  queue.setChallengeCooldown(cooldown);
  queue.setHostClock(clock);
  clock.setFloorSource(host => queue.storeHostFloorMs(host));
  queue.setImageCaptureHook({ capture: async () => undefined, drain: async () => undefined, stats: () => ({ enabled: false }) as any });
  queue.setFailureReporter({ report: async r => { reports.push(r); } });
  if (options.store) queue.setQueueStore(options.store);
  return {
    queue,
    registry,
    cooldown,
    clock,
    sends,
    reports,
    transport,
    enqueue: (url, o = {}) => { queue.enqueue(url, { url, ...o }).promise.catch(() => undefined); },
    sendsTo: domain => sends.filter(s => new URL(s.url).hostname === domain),
  };
}

/** Run the fake clock forward by `ms`. */
export async function advance(ms: number, stepMs = 1000): Promise<void> {
  for (let left = ms; left > 0; left -= stepMs) await jest.advanceTimersByTimeAsync(Math.min(stepMs, left));
}

/** Run the fake clock until `done`, at most `maxMs`. */
export async function advanceUntil(done: () => boolean, maxMs: number, stepMs = 250): Promise<void> {
  for (let spent = 0; spent < maxMs && !done(); spent += stepMs) await jest.advanceTimersByTimeAsync(stepMs);
}

/** The gaps between consecutive times. */
export const gapsOf = (sends: readonly Send[]): number[] => sends.slice(1).map((s, i) => s.at - sends[i].at);
