/**
 * A browser check on one store, through the real ScrapeQueue, ChallengeCooldown and HostClock: the store is
 * stopped, nothing is asked again inside the stop, one request tries it afterwards, and the other stores keep
 * their pace. SCRAPE_HOST_PAUSE is unset unless a test sets it. Fake clock and transport: no network.
 */
import { CLEAN, MIN, T0, advance, makeRig, type Answer, type Rig, type StoreSpec } from '../helpers/hostPauseHarness';
import { CHECKS, CHECK_BUTTON } from '../helpers/browserCheckPages';

jest.mock('../../services/genericScraper', () => ({
  BrowserPool: { getStealthBrowser: jest.fn(), getBrowser: jest.fn(), returnBrowser: jest.fn(), getPoolSize: () => 2, getPoolCapacity: () => 3, reset: jest.fn() },
}));
jest.mock('../../services/webhookClient', () => ({
  notifyItemSuccess: async () => true, notifyItemFailed: async () => true, notifyItemSkipped: async () => true,
}));

import { assembleCatalog } from '../../driver/assembleCatalog';
import { HostRateLimiter } from '../../driver/hostRateLimiter';
import { buildProfileRegistry } from '../../driver/profileRegistry';
import { paceImageBytesByHost } from '../../services/images/imageBytesPacing';

const SHOP = 'shop.test';
const followUp = jest.fn();
const STORES: StoreSpec[] = [
  {
    siteId: 'shop', domain: SHOP, baseDelayMs: 1000, searchFetch: { transport: 'http' },
    retrieval: { byListing: { urlTemplate: `https://${SHOP}/list?page={page}`, order: 'newest' } },
    extractAsync: async (_html, url) => {
      followUp(url);
      return { source: { site: 'shop', itemId: '1', url, extractedAt: '2026-12-19T00:00:00.000Z', rulesetVersion: '1.0.0' }, fields: { name: 'Figure' }, warnings: [] };
    },
  },
  { siteId: 'other', domain: 'other.test', baseDelayMs: 1000, searchFetch: { transport: 'http' } },
];
const item = (id: number, domain = SHOP) => `https://${domain}/products/${id}`;

let rig: Rig;
let refusing: boolean;
let refusal: Answer;
const start = (latencyMs?: number): Rig => {
  rig = makeRig({ specs: STORES, clockScope: 'off', answer: url => (refusing && url.includes(SHOP) ? refusal : CLEAN), ...(latencyMs ? { latencyMs } : {}) });
  return rig;
};

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  delete process.env.SCRAPE_HOST_PAUSE;
  followUp.mockClear();
  refusing = true;
  refusal = { status: 403, body: CHECK_BUTTON };
  jest.useFakeTimers();
  jest.setSystemTime(T0);
});
afterEach(() => {
  rig.queue.stop();
  rig.queue.clear();
  delete process.env.SCRAPE_HOST_PAUSE;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it.each(CHECKS.flatMap(([name, body]) => [403, 200].map(status => [name, status, body] as const)))('%s with %d: one request, a 30 min stop, a challenge row, and the ruleset is never run', async (_name, status, body) => {
  refusal = { status, body };
  start();
  for (let i = 1; i <= 4; i++) rig.enqueue(item(i));
  await advance(29 * MIN, 5000);
  expect(rig.sends).toHaveLength(1);
  expect(rig.cooldown.history()).toMatchObject([{ host: SHOP, lastWindowMin: 30, streak: 1 }]);
  expect(rig.reports.map(r => r.reasonClass)).toEqual(['challenge', 'cooldown', 'cooldown', 'cooldown']);
  expect(rig.reports[0].message).toMatch(/gave up after 1 attempts/);
  expect(followUp).not.toHaveBeenCalled();
});

it('the row names the check and who refused, and never Cloudflare for the platform\'s own page', async () => {
  start();
  rig.enqueue(item(1));
  await advance(5000);
  expect(rig.reports[0]).toMatchObject({ kind: 'record', reasonClass: 'challenge', transport: 'http' });
  expect(rig.reports[0].message).toContain('Browser check received for');
  expect(rig.reports[0].message).toContain('refusedBy=shopify');
  expect(rig.reports[0].message).toContain('kind=browser-check');
  expect(rig.reports[0].message).not.toContain('Cloudflare');
});

it('after the stop one request tries the store; still refused, the next stop is twice as long', async () => {
  start();
  rig.enqueue(item(1));
  await advance(31 * MIN, 5000);
  for (let i = 2; i <= 5; i++) rig.enqueue(item(i));
  await advance(59 * MIN, 5000);
  expect(rig.sends).toHaveLength(2);
  expect(rig.cooldown.history()[0]).toMatchObject({ lastWindowMin: 60, streak: 2 });
});

it('the trial belongs to one sender: while it is out, a list page and a second figure wait', async () => {
  start(20_000);
  rig.enqueue(item(1));
  await advance(31 * MIN, 5000);
  refusing = false;
  const catalog = assembleCatalog({
    profiles: buildProfileRegistry(rig.registry.allStores()), getRulesetForUrl: url => rig.registry.getRulesetForUrl(url),
    fetchSearch: async url => (await rig.transport(url)).body, fetchSearchDetail: url => rig.transport(url), challengeCooldown: rig.cooldown, hostClock: rig.clock,
  });
  const listing = catalog.catalog('shop', 1); // the trial
  const putBack = jest.spyOn(rig.queue as any, 'addToQueue');
  rig.enqueue(item(2));
  await advance(10_000, 500);
  expect(rig.sends).toHaveLength(2);
  expect(putBack.mock.calls.filter(call => call[1] === true)).toEqual([]); // it waits in its place, not dispatched and put back
  expect(await catalog.catalog('shop', 2)).toMatchObject({ status: 'cooldown' });
  await advance(40_000, 500);
  expect(await listing).toMatchObject({ status: 'ok' });
  expect(rig.sends.map(s => s.url)).toContain(item(2));
  expect(rig.queue.getStats()).toMatchObject({ completed: 1, failed: 1 });
});

it('a figure that goes first claims the trial: a list page asked during its answer is not sent', async () => {
  start(20_000);
  rig.enqueue(item(1));
  await advance(31 * MIN, 5000);
  refusing = false;
  const catalog = assembleCatalog({
    profiles: buildProfileRegistry(rig.registry.allStores()), getRulesetForUrl: url => rig.registry.getRulesetForUrl(url),
    fetchSearch: async url => (await rig.transport(url)).body, fetchSearchDetail: url => rig.transport(url), challengeCooldown: rig.cooldown, hostClock: rig.clock,
  });
  rig.enqueue(item(2));
  await advance(5000, 500);
  expect(rig.sends.map(s => s.url)).toEqual([item(1), item(2)]);
  expect(await catalog.catalog('shop', 1)).toMatchObject({ status: 'cooldown' });
  expect(rig.sends).toHaveLength(2);
});

it.each(['off', SHOP])('an image of the store never takes a trial that is out, and takes it when it is free (host clock %s)', async clockScope => {
  rig = makeRig({ specs: STORES, clockScope, latencyMs: 20_000, answer: () => refusal });
  rig.enqueue(item(1));
  await advance(31 * MIN, 5000);
  const images = paceImageBytesByHost(
    async url => { await rig.transport(url); return { ok: true, bytes: Buffer.from('x'), contentType: 'image/png', status: 200, finalUrl: url, headers: {} } as any; },
    new HostRateLimiter(() => undefined), { cooldown: rig.cooldown, hostClock: rig.clock, gate: rig.cooldown },
  );
  const first = images(`https://${SHOP}/a.png`);
  const raced = images(`https://${SHOP}/b.png`);
  await advance(10_000, 500);
  expect(rig.sends).toHaveLength(2); // the refused page, then one image
  expect(await raced).toMatchObject({ ok: false, reason: 'refused' });
  expect(await images(`https://${SHOP}/c.png`)).toMatchObject({ ok: false, detail: expect.stringContaining('one trial request') });
  await advance(20_000, 1000);
  expect(await first).toMatchObject({ ok: true });
});

it.each(CHECKS)('a check on one store leaves every other store\'s pace alone: %s', async (_name, body) => {
  refusal = { status: 403, body };
  start();
  const braked = jest.spyOn(rig.queue as any, 'handleRateLimit');
  const before = rig.queue.getStats().currentDelay;
  rig.enqueue(item(1));
  for (let i = 1; i <= 10; i++) rig.enqueue(item(i, 'other.test'));
  await advance(15_000, 250);
  expect(rig.queue.getStats()).toMatchObject({ completed: 10, failed: 1 });
  expect(braked).not.toHaveBeenCalled();
  expect(rig.queue.getStats().currentDelay).toBeLessThanOrEqual(before); // ten good answers lower it; nothing raised it
  const sends = rig.sendsTo('other.test').map(s => s.at);
  expect(sends[9] - sends[0]).toBe(9000); // its own 1000 ms floor, nothing added
});

it('a check while another store\'s brake is on does not restart that brake\'s recovery', async () => {
  start();
  rig.queue.triggerRateLimit();
  (rig.queue as any).consecutiveSuccesses = 2;
  rig.enqueue(item(1));
  await advance(10_000, 250);
  expect(rig.reports).toHaveLength(1);
  expect((rig.queue as any).consecutiveSuccesses).toBe(2);
});

it('on a SCRAPE_HOST_PAUSE host the figures behind the check are held, not failed', async () => {
  process.env.SCRAPE_HOST_PAUSE = SHOP;
  start();
  const before = rig.queue.getStats().currentDelay;
  for (let i = 1; i <= 4; i++) rig.enqueue(item(i));
  await advance(10 * MIN, 5000);
  expect(rig.sends).toHaveLength(1);
  expect(rig.reports.map(r => r.reasonClass)).toEqual(['challenge']);
  expect(rig.queue.getStats()).toMatchObject({ currentDelay: before, failed: 1 });
  refusing = false;
  await advance(25 * MIN, 5000);
  expect(rig.queue.getStats()).toMatchObject({ completed: 3, failed: 1 });
});
