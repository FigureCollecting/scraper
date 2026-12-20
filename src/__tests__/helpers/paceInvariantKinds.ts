/**
 * U1's invariant scenarios (hostPauseInvariant.test.ts), shared so that U2 can replay them with
 * SCRAPE_ADAPTIVE_PACE set, unset, off or invalid. `run` is that file's `run`, plus a `setup` hook called
 * once the rig is built (U2 binds the adaptive pace there). The kinds and the run are kept as they are
 * there, so the send logs recorded by this module on develop 65ae2227 (fixtures/hostClock/paceInvariantBase.json)
 * are U1's switch-on logs. Fake clock and transport: no network.
 */
import { CLEAN, CLOUDFLARE, MFC, MFC_STORE, OTHER_STORE, T0, advance, itemUrl, makeRig, type Answer, type Rig } from './hostPauseHarness';
import { assembleCatalog } from '../../driver/assembleCatalog';
import { HostRateLimiter } from '../../driver/hostRateLimiter';
import { buildProfileRegistry } from '../../driver/profileRegistry';
import { paceImageBytesByHost } from '../../services/images/imageBytesPacing';
import { okWriteStats } from './ingestWriteStats';

export const HOUR = 60 * 60_000;
const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

/** How MFC fails, by the k-th request to MFC (0-based), whoever sent it. */
export interface Kind {
  hours: number;
  page?: (k: number) => Answer | Error | undefined;
  image?: (k: number) => number | undefined;
  /** The spine answers 429 for MFC's third record, or for every record. */
  spine?: 'once' | 'always';
  /** The ruleset throws a message naming Cloudflare on figure 3, or on every figure. */
  parser?: 'once' | 'always';
  /** MFC figures queued at the start (default 40). */
  figures?: number;
  /** A list page of MFC every 10 minutes, and a 3 s jitter on MFC's clock (seeded). */
  busy?: boolean;
}

/** The n-th request to MFC (any caller but images) is refused with a 429 on every `period`-th. */
const every = (period: number) => (k: number): Answer | undefined => (k % period === period - 1 ? { status: 429, body: 'slow' } : undefined);

export const KINDS: Record<string, Kind> = {
  '429 once': { hours: 2, page: k => (k === 2 ? { status: 429, body: 'slow' } : undefined) },
  '429 with Retry-After 300': { hours: 2, page: k => (k === 2 ? { status: 429, body: 'slow', retryAfter: '300' } : undefined) },
  'endless 429': { hours: 3, page: () => ({ status: 429, body: 'slow' }), image: () => 429 },
  'bot check': { hours: 2, page: k => (k === 2 ? { status: 200, body: CLOUDFLARE } : undefined) },
  '403 on a page': { hours: 2, page: k => (k === 2 ? { status: 403, body: 'no' } : undefined) },
  '403 on an image': { hours: 2, image: () => 403 },
  'spine 429': { hours: 2, spine: 'once' },
  'endless spine 429': { hours: 2, spine: 'always' },
  'parser error naming Cloudflare': { hours: 2, parser: 'once' },
  'parser error naming Cloudflare, every page': { hours: 2, parser: 'always' },
  timeouts: { hours: 2, page: k => (k === 2 || k === 3 ? timeout() : undefined) },
  'network errors': { hours: 2, page: k => (k === 2 || k === 3 ? new Error('ECONNRESET') : undefined) },
  'no refusal': { hours: 2 },
  '429 on every 2nd send, 900 figures, list pages, jitter': { hours: 6, figures: 900, busy: true, page: every(2) },
  '429 on every 3rd send, 900 figures, list pages, jitter': { hours: 6, figures: 900, busy: true, page: every(3) },
  '429 on every 5th send, 900 figures, list pages, jitter': { hours: 6, figures: 900, busy: true, page: every(5) },
};

/**
 * Section 5's U2 golden: no MFC figure queued, so the pace has nothing to pace. MFC's images and (busy) list
 * pages still go, beside the other store's records: with both variables set the whole log must be develop's.
 */
export const NO_MFC_FIGURES: Record<string, Kind> = {
  'no MFC figures': { hours: 2, figures: 0 },
  'no MFC figures, list pages, jitter': { hours: 2, figures: 0, busy: true },
};

export type Sent = [number, string];
export interface Sends {
  mfc: Sent[];
  other: Sent[];
}

/**
 * `deployed`: CATALOG_STORE_TIMEOUT_MS at its deployed 60 s for the run, so list pages wait for the clock
 * (the pace switches on only then); unset, the default 30 s sends them at once and records them.
 */
/**
 * `honest`: an image that takes the k-th slot gets that slot's answer (a 429 or a 403 from the pattern) unless
 * the kind scripts its own image status. U1's runs leave it false: there the image draws a slot and answers 200,
 * so the refusals a pattern assigns to images reach nobody, and MFC's pages see a pattern that depends on timing.
 */
export async function run(kind: Kind, setup?: (rig: Rig) => void, deployed = false, honest = false): Promise<Sends> {
  if (deployed) process.env.CATALOG_STORE_TIMEOUT_MS = '60000';
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  let k = 0;
  const extractAsync = kind.parser
    ? async (_html: string, url: string) => {
        if (kind.parser === 'always' || url.endsWith('/3')) throw new Error('[EXTRACT] Cloudflare markup, no record');
        return { source: { site: 'mfc', itemId: new URL(url).pathname, url, extractedAt: '', rulesetVersion: '1' }, fields: { name: 'x' }, warnings: [] };
      }
    : undefined;
  const rig = makeRig({
    specs: [{ ...MFC_STORE, ...(extractAsync ? { extractAsync } : {}) }, OTHER_STORE],
    latencyMs: 400,
    answer: url => (url.includes(MFC) ? kind.page?.(k++) ?? CLEAN : CLEAN),
    ...(kind.busy ? { clockOptions: { jitterMs: (host: string) => (host === MFC ? 3000 : 0), seed: 20261219 } } : {}),
  });
  setup?.(rig);
  const catalog = assembleCatalog({
    profiles: buildProfileRegistry(rig.registry.allStores()),
    getRulesetForUrl: url => rig.registry.getRulesetForUrl(url),
    fetchSearch: async url => (await rig.transport(url)).body,
    fetchSearchDetail: url => rig.transport(url),
    challengeCooldown: rig.cooldown,
    hostClock: rig.clock,
  });
  if (kind.spine) {
    let records = 0;
    rig.queue.setIngestEmitter({ send: async (record: any) => {
      if (record.source.site === 'mfc' && (kind.spine === 'always' || records++ === 2)) throw new Error('[unavailable] HTTP 429');
      return okWriteStats();
    } });
  }
  let images = 0;
  const image = paceImageBytesByHost(async url => {
    const got = await rig.transport(url); // an error rejects the image call, as in U1's runs
    const slot = honest && typeof got.status === 'number' && got.status >= 400 ? got.status : 200;
    const status = kind.image?.(images++) ?? slot;
    return (status === 200
      ? { ok: true, bytes: Buffer.from('x'), contentType: 'image/png', status, finalUrl: url, headers: {} }
      : { ok: false, reason: 'http-status', status }) as any;
  }, new HostRateLimiter(() => undefined), { cooldown: rig.cooldown, hostClock: rig.clock, gate: rig.cooldown } as any);
  try {
    for (let i = 1; i <= (kind.figures ?? 40); i++) rig.enqueue(itemUrl(i));
    for (let i = 1; i <= 30; i++) rig.enqueue(itemUrl(i, 'other.test'));
    for (let s = 0; s < (kind.hours * HOUR) / 10_000; s++) {
      if (s % 9 === 4) void image(`https://${MFC}/?image=${s}`).catch(() => undefined);
      if (kind.busy && s % 60 === 7) void catalog.catalog('mfc', 1 + (s / 60 | 0)).catch(() => undefined);
      if (s % 30 === 11) rig.enqueue(itemUrl(100 + s, 'other.test'));
      await advance(10_000, 2000);
    }
    const of = (host: string): Sent[] => rig.sendsTo(host).map(s => [s.at, new URL(s.url).pathname + new URL(s.url).search]);
    return { mfc: of(MFC), other: of('other.test') };
  } finally {
    rig.queue.stop();
    rig.queue.clear();
    jest.useRealTimers();
    if (deployed) delete process.env.CATALOG_STORE_TIMEOUT_MS;
  }
}
