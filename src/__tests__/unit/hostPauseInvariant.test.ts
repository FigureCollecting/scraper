/**
 * U1 ONLY EVER ADDS WAITING (lead ruling 2026-12-19). For each way a request to MFC can fail, beside another
 * store's traffic and MFC's own images:
 *   - switch off: MFC's and the other store's sends are exactly base's;
 *   - switch on: the n-th MFC send is at or after base's n-th, and no hour holds more MFC sends than base's.
 *     After a bot check base fails every queued figure without a request; U1 keeps them waiting, so there the
 *     comparison is by figure: one base read is read no earlier, and one base never read waits out the stop.
 * Base's sends were recorded by this file on develop 3d181bfe (fixtures/hostClock/pauseInvariantBase.json);
 * HOST_PAUSE_INVARIANT_OUT=<file> writes what a tree sends (with HOST_PAUSE_INVARIANT_ON=1, the switch-on runs
 * too, still checked). Fake clock and transport: no network.
 */
import { CLEAN, CLOUDFLARE, MFC, MFC_STORE, MIN, OTHER_STORE, T0, advance, itemUrl, makeRig, type Answer } from '../helpers/hostPauseHarness';

jest.mock('../../services/genericScraper', () => ({
  BrowserPool: { getStealthBrowser: jest.fn(), getBrowser: jest.fn(), returnBrowser: jest.fn(), getPoolSize: () => 2, getPoolCapacity: () => 3, reset: jest.fn() },
}));
jest.mock('../../services/webhookClient', () => ({
  notifyItemSuccess: async () => true, notifyItemFailed: async () => true, notifyItemSkipped: async () => true,
}));

import * as fs from 'node:fs';
import * as path from 'node:path';
import { assembleCatalog } from '../../driver/assembleCatalog';
import { HostRateLimiter } from '../../driver/hostRateLimiter';
import { buildProfileRegistry } from '../../driver/profileRegistry';
import { paceImageBytesByHost } from '../../services/images/imageBytesPacing';
import { okWriteStats } from '../helpers/ingestWriteStats';

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'hostClock', 'pauseInvariantBase.json');
const HOUR = 60 * MIN;
const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

/** How MFC fails, by the k-th request to MFC (0-based), whoever sent it. */
interface Kind {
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

const KINDS: Record<string, Kind> = {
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

type Sent = [number, string];

async function run(kind: Kind): Promise<{ mfc: Sent[]; other: Sent[] }> {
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
    await rig.transport(url);
    const status = kind.image?.(images++) ?? 200;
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
  }
}

const perHour = (sends: Sent[], hours: number) => Array.from({ length: hours }, (_, h) => sends.filter(([at]) => Math.floor(at / HOUR) === h).length);

jest.setTimeout(120_000);

const base: Record<string, { mfc: Sent[]; other: Sent[] }> = fs.existsSync(FIXTURE) ? JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) : {};
const written: Record<string, unknown> = {};

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => { delete process.env.SCRAPE_HOST_PAUSE; });
afterAll(() => {
  if (process.env.HOST_PAUSE_INVARIANT_OUT) fs.writeFileSync(process.env.HOST_PAUSE_INVARIANT_OUT, `${JSON.stringify(written, null, 1)}\n`);
});

describe.each(Object.entries(KINDS))('%s', (name, kind) => {
  it('switch off: every send exactly as on base', async () => {
    process.env.SCRAPE_HOST_PAUSE = 'off';
    const off = await run(kind);
    written[name] = off;
    if (process.env.HOST_PAUSE_INVARIANT_OUT) return;
    expect(off).toEqual(base[name]);
  });

  it('switch on: no MFC send earlier than base, and no hour with more', async () => {
    if (process.env.HOST_PAUSE_INVARIANT_OUT && !process.env.HOST_PAUSE_INVARIANT_ON) return;
    process.env.SCRAPE_HOST_PAUSE = MFC;
    const on = await run(kind);
    written[`switch on: ${name}`] = on;
    const was = base[name].mfc;
    if (name !== 'bot check') {
      perHour(on.mfc, kind.hours).forEach((n, h) => expect(n).toBeLessThanOrEqual(perHour(was, kind.hours)[h]));
      on.mfc.forEach(([at], n) => { if (n < was.length) expect(at).toBeGreaterThanOrEqual(was[n][0]); });
      return;
    }
    // A stop (ruling 12-19): base fails the queued figures without a request; U1 keeps them. What base read is
    // read no earlier; what base never read waits out the window; never under the 6 s floor; and no hour above
    // the switch-off rate with the same figures and no refusal.
    const stopAt = was[2][0];
    const baseAt = new Map(was.map(([at, what]) => [what, at]));
    for (const [at, what] of on.mfc) expect(at).toBeGreaterThanOrEqual(baseAt.get(what) ?? stopAt + 30 * MIN);
    on.mfc.slice(1).forEach(([at], i) => expect(at - on.mfc[i][0]).toBeGreaterThanOrEqual(6000));
    const clean = perHour(base['no refusal'].mfc, kind.hours);
    perHour(on.mfc, kind.hours).forEach((n, h) => expect(n).toBeLessThanOrEqual(clean[h]));
  });
});
