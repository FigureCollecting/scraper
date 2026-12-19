/**
 * With SCRAPE_HOST_PAUSE off and MFC on the shared clock, every request leaves when it did before U1. The
 * queue, the listing, seed and resolve lanes, a ruleset follow-up and main-host images share the clock,
 * while MFC and another store refuse some of them. The fixture was recorded on develop 3d181bfe, by this
 * file; HOST_PAUSE_GOLDEN_OUT=<file> writes the log a tree produces. Fake clock and transport: no network.
 */
import { CLEAN, CLOUDFLARE, MFC, MFC_STORE, OTHER_STORE, T0, advance, gapsOf, itemUrl, makeRig } from '../helpers/hostPauseHarness';

jest.mock('../../services/genericScraper', () => ({
  BrowserPool: { getStealthBrowser: jest.fn(), getBrowser: jest.fn(), returnBrowser: jest.fn(), getPoolSize: () => 2, getPoolCapacity: () => 3, reset: jest.fn() },
}));
jest.mock('../../services/webhookClient', () => ({
  notifyItemSuccess: async () => true, notifyItemFailed: async () => true, notifyItemSkipped: async () => true,
}));

import * as fs from 'node:fs';
import * as path from 'node:path';
import { assembleCatalog } from '../../driver/assembleCatalog';
import { assembleResolve } from '../../driver/assembleResolve';
import { HostRateLimiter } from '../../driver/hostRateLimiter';
import { buildProfileRegistry } from '../../driver/profileRegistry';
import { paceImageBytesByHost } from '../../services/images/imageBytesPacing';

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'hostClock', 'pauseOffClockOnGolden.txt');

it('with SCRAPE_HOST_PAUSE off and the shared clock on, the send log is identical to develop', async () => {
  process.env.SCRAPE_HOST_PAUSE = 'off';
  process.env.CATALOG_STORE_TIMEOUT_MS = '60000'; // the deployed value: list pages wait for their slot
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  // The k-th request to MFC, whoever sent it; the last one opens the challenge cooldown.
  const refusals: Record<number, { status: number; body: string; retryAfter?: string }> = {
    4: { status: 429, body: 'slow', retryAfter: '600' }, 9: { status: 500, body: 'x' }, 15: { status: 403, body: 'no' }, 21: { status: 429, body: 'slow' }, 60: { status: 200, body: CLOUDFLARE },
  };
  let toMfc = 0;
  const extractAsync = async (_html: string, url: string, ctx: any) => {
    if (url.endsWith('0')) await ctx.scraping.fetchBody(`${url}/more`);
    return { source: { site: 'mfc', itemId: new URL(url).pathname, url, extractedAt: '', rulesetVersion: '1' }, fields: { name: 'x' }, warnings: [] };
  };
  const rig = makeRig({
    specs: [{ ...MFC_STORE, extractAsync }, OTHER_STORE],
    latencyMs: 300,
    answer: url => (url.includes(MFC) ? refusals[toMfc++] ?? CLEAN : url.endsWith('/3') ? { status: 429, body: 'slow' } : url.endsWith('/5') ? { status: 500, body: 'x' } : CLEAN),
  });
  try {
    for (let i = 1; i <= 50; i++) rig.enqueue(itemUrl(i));
    for (let i = 1; i <= 8; i++) rig.enqueue(itemUrl(i, 'other.test'));
    const services = {
      profiles: buildProfileRegistry(rig.registry.allStores()),
      getRulesetForUrl: (url: string) => rig.registry.getRulesetForUrl(url),
      fetchSearch: async (url: string) => (await rig.transport(url)).body as string,
      fetchSearchDetail: (url: string) => rig.transport(url),
      challengeCooldown: rig.cooldown,
      hostClock: rig.clock,
    };
    const catalog = assembleCatalog(services);
    const resolve = assembleResolve({ ...services, fetchDetail: async url => { const a = await rig.transport(url); return { html: a.body, statusCode: a.status }; } });
    const images = paceImageBytesByHost(async url => {
      const a = await rig.transport(url);
      return { ok: false, reason: 'http-status', status: a.status === 200 ? 404 : a.status };
    }, new HostRateLimiter(() => undefined), { cooldown: rig.cooldown, hostClock: rig.clock });
    for (let s = 0; s < 500; s++) {
      if (s % 40 === 7) void catalog.catalog('mfc', 1);
      if (s % 90 === 11) void catalog.seed('mfc', 'top');
      if (s % 70 === 13) void resolve.resolve('mfc', [String(900 + s)]);
      if (s % 30 === 17) void images(`https://${MFC}/?image=${s}`);
      await advance(1000);
    }
    const log = `${rig.sends.map(s => `${s.at} ${s.url.replace('https://', '')}`).join('\n')}\n`;
    if (process.env.HOST_PAUSE_GOLDEN_OUT) fs.writeFileSync(process.env.HOST_PAUSE_GOLDEN_OUT, log);
    expect(toMfc).toBeGreaterThan(60); // every refusal was met
    expect(Math.min(...gapsOf(rig.sendsTo(MFC)))).toBeGreaterThanOrEqual(6000);
    expect(log).toBe(fs.readFileSync(FIXTURE, 'utf8'));
  } finally {
    rig.queue.stop();
    rig.queue.clear();
    delete process.env.SCRAPE_HOST_PAUSE;
    delete process.env.CATALOG_STORE_TIMEOUT_MS;
    jest.useRealTimers();
  }
});
