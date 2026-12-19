/**
 * What MFC's answers do with SCRAPE_HOST_PAUSE unset: the six premises U1 was built on, first run on the
 * code before U1 and kept as the "unset changes nothing" pin. Fake clock and transport; P6 alone speaks
 * HTTP, to a server on 127.0.0.1.
 */
import { MFC, MIN, T0, OTHER_STORE, advance, gapsOf, itemUrl, makeRig, type Rig } from '../helpers/hostPauseHarness';

jest.mock('../../services/genericScraper', () => ({
  BrowserPool: { getStealthBrowser: jest.fn(), getBrowser: jest.fn(), returnBrowser: jest.fn(), getPoolSize: () => 2, getPoolCapacity: () => 3, reset: jest.fn() },
}));
jest.mock('../../services/webhookClient', () => ({
  notifyItemSuccess: async () => true, notifyItemFailed: async () => true, notifyItemSkipped: async () => true,
}));

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { defaultMakeImpit } from '../../services/impitFetch';
import { assembleCatalog } from '../../driver/assembleCatalog';
import { assembleLookup } from '../../driver/assembleLookup';
import { assembleResolve } from '../../driver/assembleResolve';
import { buildProfileRegistry } from '../../driver/profileRegistry';

let rig: Rig;

beforeEach(() => {
  delete process.env.SCRAPE_HOST_PAUSE;
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  rig?.queue.stop();
  rig?.queue.clear();
  jest.useRealTimers();
});

const fake = () => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
};

it('P1: after a plain 429 the MFC gap is still 6000 ms, no stop opens, and only the global delay rises', async () => {
  fake();
  rig = makeRig({ answer: (_url, n) => (n === 1 ? { status: 429, body: 'Too many requests', retryAfter: '600' } : '<html>ok</html>') });
  const before = rig.queue.getStats().currentDelay;
  for (let i = 1; i <= 4; i++) rig.enqueue(itemUrl(i));
  await advance(7000);
  expect(rig.sends).toHaveLength(2);
  expect(rig.queue.getStats()).toMatchObject({ rateLimited: true, currentDelay: before * 1.4 });
  expect(rig.cooldown.isOpen(MFC)).toBe(false);
  await advance(40_000);
  expect(gapsOf(rig.sends)).toEqual([6000, 6000, 6000, 6000]);
});

it('P2: an open cooldown fails every queued MFC figure with no request, once each', async () => {
  fake();
  rig = makeRig();
  rig.cooldown.open(MFC, 'challenge page via impersonate transport');
  for (let i = 1; i <= 5; i++) rig.enqueue(itemUrl(i));
  await advance(60_000);
  expect(rig.sends).toEqual([]);
  expect(rig.queue.getStats()).toMatchObject({ failed: 5, total: 0 });
  expect(rig.reports.map(r => r.reasonClass)).toEqual(Array(5).fill('cooldown'));
  expect(rig.reports.every(r => /gave up after 1 attempts/.test(r.message ?? ''))).toBe(true);
});

it('P3: an item gets 3 attempts by default', async () => {
  fake();
  rig = makeRig({ answer: () => ({ status: 429, body: 'Too many requests' }) });
  rig.enqueue(itemUrl(1));
  await advance(5 * MIN);
  expect(rig.sends).toHaveLength(3);
  expect(rig.queue.getStats().failed).toBe(1);
});

it('P4: while a 30 minute wait timer is pending, finishing an item does not schedule the next one', async () => {
  fake();
  rig = makeRig({ specs: [{ siteId: 'slow', domain: 'slow.test', baseDelayMs: 30 * MIN, searchFetch: { transport: 'http' } }, OTHER_STORE] });
  rig.enqueue('https://slow.test/p/1');
  rig.enqueue('https://slow.test/p/2');
  await advance(10_000); // slow/1 went; slow/2 armed the 30 minute timer
  expect(rig.sends).toHaveLength(1);
  rig.enqueue('https://other.test/p/1');
  rig.enqueue('https://other.test/p/2');
  await advance(25 * MIN);
  expect(rig.sendsTo('other.test').map(s => s.url)).toEqual(['https://other.test/p/1']); // its floor is 1 s
  await advance(6 * MIN);
  expect(rig.sendsTo('other.test')).toHaveLength(2);
});

it('P5: an open host stops the listing, seed, id-range, lookup and resolve callers with no request', async () => {
  fake();
  rig = makeRig();
  rig.cooldown.open(MFC, 'any');
  const searchable = { siteId: 'mfc', name: 'mfc', domains: [MFC], rateLimit: { domain: MFC, baseDelayMs: 0, minDelayMs: 0, maxDelayMs: 1, backoffMultiplier: 2, recoveryDivisor: 2, successThreshold: 3 }, requiresBrowser: false, allowedCookies: [], retrieval: { byRange: true, byId: { urlTemplate: `https://${MFC}/item/{id}`, idKind: 'store-internal' as const }, byListing: { urlTemplate: `https://${MFC}/?page={page}`, order: 'newest' as const }, bySearch: { urlTemplate: `https://${MFC}/?q={q}`, scope: 'listed' as const }, seedLists: [{ id: 'top', url: `https://${MFC}/item/browse/top/`, cadence: 'weekly' as const }] } };
  const services = {
    profiles: buildProfileRegistry([searchable as never]),
    getRulesetForUrl: () => ({ ...rig.registry.getRulesetForUrl(itemUrl(1))!, extractCandidates: () => [] }),
    fetchSearch: async (url: string) => (await rig.transport(url)).body as string,
    challengeCooldown: rig.cooldown,
    hostClock: rig.clock,
  };
  const catalog = assembleCatalog(services);
  expect(await catalog.catalog('mfc', 1)).toMatchObject({ status: 'cooldown' });
  expect(await catalog.seed('mfc', 'top')).toMatchObject({ status: 'cooldown' });
  expect(catalog.idRange('mfc', 100, 5)).toMatchObject({ status: 'cooldown' });
  expect((await assembleLookup(services).lookup('x')).cooldown).toEqual(['mfc']);
  const resolve = assembleResolve({ ...services, fetchDetail: async url => ({ html: (await rig.transport(url)).body }) });
  expect((await resolve.resolve('mfc', ['1', '2'])).cooldown).toEqual(['1', '2']);
  expect(rig.sends).toEqual([]);
});

it("P6: the pinned impit returns response headers with a working get('retry-after')", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(429, { 'content-type': 'text/plain', 'Retry-After': '120', 'CF-Mitigated': 'challenge' });
    res.end('slow down');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { CookieJar } = await import('tough-cookie');
    const impit = await defaultMakeImpit('chrome142', new CookieJar() as never, 5000);
    const res = await impit.fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/item/1`, { method: 'GET' });
    await res.text();
    const headers = res.headers as { get(name: string): string | null };
    expect([res.status, headers.get('retry-after'), headers.get('cf-mitigated'), headers.get('absent')]).toEqual([429, '120', 'challenge', null]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
