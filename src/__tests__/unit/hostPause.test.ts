/**
 * SCRAPE_HOST_PAUSE=myfigurecollection.net, end to end through the real ScrapeQueue, ChallengeCooldown and
 * HostClock (U1's fixed acceptance list; the other stores' half is hostPauseOtherStores.test.ts). Fake
 * clock and transport: no network.
 */
import { CLEAN, CLOUDFLARE, MFC, MFC_STORE, MIN, T0, advance, advanceUntil, gapsOf, itemUrl, makeRig, type Answer, type Rig, type RigOptions } from '../helpers/hostPauseHarness';

jest.mock('../../services/genericScraper', () => ({
  BrowserPool: { getStealthBrowser: jest.fn(), getBrowser: jest.fn(), returnBrowser: jest.fn(), getPoolSize: () => 2, getPoolCapacity: () => 3, reset: jest.fn() },
}));
jest.mock('../../services/webhookClient', () => ({
  notifyItemSuccess: async () => true, notifyItemFailed: async () => true, notifyItemSkipped: async () => true,
}));

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { assembleCatalog } from '../../driver/assembleCatalog';
import { assembleLookup } from '../../driver/assembleLookup';
import { assembleResolve } from '../../driver/assembleResolve';
import { HostRateLimiter } from '../../driver/hostRateLimiter';
import { buildProfileRegistry } from '../../driver/profileRegistry';
import { createHealthRoutes, type HealthDeps } from '../../routes/health';
import scraperRoutes from '../../routes/scraper';
import { ChallengeCooldown, getChallengeCooldown, resetChallengeCooldown } from '../../services/challengeCooldown';
import { HostClock, parseHostClockScope } from '../../services/hostClock';
import { sendOnHostClockOrThrow } from '../../services/hostClockSend';
import { paceImageBytesByHost } from '../../services/images/imageBytesPacing';
import type { ImageBytesResult } from '../../services/images/imageBytes';
import { openQueueStore, type ScrapeQueueStore } from '../../services/queueStore';
import { RecordFetchStatusError } from '../../services/recordFetchGate';

const SLOW_DOWN = 'Too many requests';
const rigs: Rig[] = [];
const stores: ScrapeQueueStore[] = [];
const dirs: string[] = [];
let output: string[];

const rigOf = (options: RigOptions = {}): Rig => {
  const rig = makeRig(options);
  rigs.push(rig);
  return rig;
};
const storeIn = (dir: string): ScrapeQueueStore => {
  const store = openQueueStore({ dir });
  stores.push(store);
  return store;
};
const tmp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-pause-'));
  dirs.push(dir);
  return dir;
};
/** Answers 200, except where the script names the n-th send. */
const script = (at: Record<number, Answer>) => (_url: string, n: number): Answer => at[n] ?? CLEAN;
const tooMany = (retryAfter?: string): Answer => ({ status: 429, body: SLOW_DOWN, ...(retryAfter !== undefined ? { retryAfter } : {}) });
const answerLines = () => output.filter(line => line.startsWith('[ANSWER]'));
const answersOf = (rig: Rig, host = MFC): any => (rig.clock.view(Date.now()).hosts.find(h => h.host === host) as any)?.answers;
const catalogOf = (rig: Rig) =>
  assembleCatalog({
    profiles: buildProfileRegistry(rig.registry.allStores()),
    getRulesetForUrl: url => rig.registry.getRulesetForUrl(url),
    fetchSearch: async url => (await rig.transport(url)).body,
    fetchSearchDetail: url => rig.transport(url),
    challengeCooldown: rig.cooldown,
    hostClock: rig.clock,
  });

beforeEach(() => {
  process.env.SCRAPE_HOST_PAUSE = MFC;
  output = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => { output.push(args.map(String).join(' ')); });
  }
  jest.useFakeTimers();
  jest.setSystemTime(T0);
});
afterEach(() => {
  for (const rig of rigs.splice(0)) { rig.queue.stop(); rig.queue.clear(); }
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* already closed */ } }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.SCRAPE_HOST_PAUSE;
  jest.useRealTimers();
});

describe('U1-1, U1-2: a plain 429 holds MFC for Retry-After, then today\'s gap', () => {
  it.each([
    ['120', 120_000],
    [undefined, 60_000],
    ['36000', 30 * MIN],
    [new Date(T0 + 6000 + 120_000).toUTCString(), 120_000],
    [new Date(T0 - 3_600_000).toUTCString(), 60_000],
    ['garbage', 60_000],
    ['-30', 60_000],
    ['', 60_000],
  ])('Retry-After %p holds %p ms', async (retryAfter, held) => {
    const rig = rigOf({ answer: script({ 1: tooMany(retryAfter) }) });
    for (let i = 1; i <= 5; i++) rig.enqueue(itemUrl(i));
    await advance(held + 60_000);
    expect(gapsOf(rig.sends).slice(0, 5)).toEqual([6000, held, 6000, 6000, 6000]);
    expect(rig.queue.getStats()).toMatchObject({ completed: 5, failed: 0 }); // the refused figure kept its retry
  });

  it('no caller sends during the hold: listing, seed, resolve, a follow-up, a main-host image', async () => {
    const rig = rigOf({ answer: script({ 0: tooMany('120') }) });
    rig.enqueue(itemUrl(1));
    await advance(1000);
    expect(rig.sends).toHaveLength(1);
    const catalog = catalogOf(rig);
    expect(await catalog.catalog('mfc', 1)).toMatchObject({ status: 'cooldown', remainingMs: 119_000 });
    expect(await catalog.seed('mfc', 'top')).toMatchObject({ status: 'cooldown' });
    const resolve = assembleResolve({
      profiles: buildProfileRegistry(rig.registry.allStores()),
      getRulesetForUrl: url => rig.registry.getRulesetForUrl(url),
      fetchDetail: async url => ({ html: (await rig.transport(url)).body }),
      challengeCooldown: rig.cooldown,
      hostClock: rig.clock,
    });
    expect((await resolve.resolve('mfc', ['5'])).cooldown).toEqual(['5']);
    const images = paceImageBytesByHost(async url => { await rig.transport(url); return { ok: false, reason: 'refused' } as ImageBytesResult; }, new HostRateLimiter(() => undefined), { cooldown: rig.cooldown, hostClock: rig.clock });
    expect(await images(`https://${MFC}/?_tb=commit`)).toMatchObject({ ok: false, reason: 'refused' });
    await expect(sendOnHostClockOrThrow({ host: MFC, caller: 'fetchBody' }, () => rig.transport(itemUrl(9)), { clock: rig.clock, cooldown: rig.cooldown } as any)).rejects.toThrow(/paused/);
    await advance(118_000);
    expect(rig.sends).toHaveLength(1);
    await advance(2000);
    expect(rig.sends).toHaveLength(2);
  });

  it('a hold never outlives 30 minutes, even when the clock runs backwards', () => {
    let now = T0;
    const cooldown = new ChallengeCooldown({ now: () => now });
    cooldown.hold(MFC, 30 * MIN, 'pause: test');
    now -= 24 * 60 * MIN;
    expect(cooldown.remaining(MFC)).toBe(30 * MIN);
    now += 30 * MIN;
    expect(cooldown.isOpen(MFC)).toBe(false);
  });
});

describe('U1-3: an MFC 429 leaves the global delay and the other stores alone', () => {
  it('the other store is sent at the same times as without the 429', async () => {
    const run = async (answer: RigOptions['answer']) => {
      jest.setSystemTime(T0);
      const rig = rigOf({ answer });
      for (let i = 1; i <= 6; i++) rig.enqueue(itemUrl(i));
      for (let i = 1; i <= 20; i++) rig.enqueue(itemUrl(i, 'other.test'));
      const delays = new Set<number>();
      for (let s = 0; s < 40; s++) { delays.add(rig.queue.getStats().currentDelay); await advance(1000); }
      const { rateLimited } = rig.queue.getStats();
      rig.queue.stop();
      return { other: rig.sendsTo('other.test'), rateLimited, highest: Math.max(...delays), start: [...delays][0] };
    };
    const clean = await run(() => CLEAN);
    const limited = await run(url => (url.includes(MFC) ? tooMany() : CLEAN));
    expect(limited.other.map(s => s.url)).toEqual(clean.other.map(s => s.url));
    expect(limited.other).toHaveLength(20);
    // 1 ms: one dispatch at a time, so a figure and an MFC figure due in the same millisecond take turns.
    for (const [i, send] of limited.other.entries()) expect(Math.abs(send.at - clean.other[i].at)).toBeLessThanOrEqual(1);
    expect(limited.rateLimited).toBe(false);
    expect(limited.highest).toBe(limited.start);
  });

  it('nor does it hold up the recovery of a delay another store raised', async () => {
    const rig = rigOf({ answer: (url, n) => (url.includes(MFC) || n === 0 ? tooMany() : CLEAN) });
    for (const id of ['a', 'b', 'c']) rig.enqueue(itemUrl(id, 'other.test'), { priority: 'HOT' });
    await advanceUntil(() => rig.queue.getStats().completed === 2, 60_000);
    expect(rig.queue.getStats().rateLimited).toBe(true);
    // An MFC 429 lands between the second and the third success (handed over directly, so the order is exact).
    const queue = rig.queue as any;
    const figure = queue.itemFromPersisted({ id: 'x', mfcId: 'x', url: itemUrl(1), priority: 'COLD', attempts: 5, maxRetries: 1, enqueuedAt: T0, state: 'pending' });
    queue.handleFailure(figure, new RecordFetchStatusError({ url: itemUrl(1), transport: 'impersonate', status: 429 }));
    await advanceUntil(() => rig.queue.getStats().completed === 3, 60_000);
    expect(rig.queue.getStats().rateLimited).toBe(false); // three successes in a row, the 429 not between them
  });
});

describe('U1-4, U1-5: a bot check is one request and a 30 minute stop', () => {
  it.each<[string, Answer]>([
    ['cf-mitigated on an ordinary 200', { status: 200, body: CLEAN, mitigated: 'challenge' }],
    ['cf-mitigated on an ordinary 403', { status: 403, body: '<html>no</html>', mitigated: 'challenge' }],
    ['cf-mitigated on a 503', { status: 503, body: '', mitigated: 'challenge' }],
    ['cf-mitigated on an ordinary 429 with Retry-After: 5', { status: 429, body: SLOW_DOWN, retryAfter: '5', mitigated: 'challenge' }],
    ['a Cloudflare-bodied 429 with Retry-After: 5', { status: 429, body: CLOUDFLARE, retryAfter: '5' }],
    ['a Cloudflare body on a 200', { status: 200, body: CLOUDFLARE }],
    ['a plain 403', { status: 403, body: '<html>Forbidden</html>' }],
    ['an empty 403', { status: 403, body: '' }],
  ])('%s', async (_what, answer) => {
    const rig = rigOf({ answer: script({ 0: answer }) });
    for (let i = 1; i <= 3; i++) rig.enqueue(itemUrl(i));
    await advance(29 * MIN);
    expect(rig.sends).toHaveLength(1);
    expect(rig.cooldown.list()).toEqual([{ host: MFC, remainingMs: MIN, reason: expect.not.stringContaining('pause:') }]);
    expect(rig.cooldown.history()).toMatchObject([{ lastWindowMin: 30, streak: 1, challenged60m: 1 }]);
    expect(rig.queue.getStats()).toMatchObject({ failed: 1, completed: 0, hot: 0, warm: 2, rateLimited: false });
    expect(rig.reports.map(r => r.reasonClass)).toEqual(['challenge']);
    await advance(2 * MIN);
    expect(rig.sends.map(s => s.url)).toEqual([itemUrl(1), itemUrl(2), itemUrl(3)]); // figure 1 is never asked again
    expect(rig.queue.getStats()).toMatchObject({ failed: 1, completed: 2 });
  });

  it('sends no follow-up after a bot check, even from a ruleset that would', async () => {
    const extractAsync = async (_html: string, url: string, ctx: any) => {
      await ctx.scraping.fetchBody(`https://${MFC}/api/1`);
      return { source: { site: 'mfc', itemId: '1', url, extractedAt: '', rulesetVersion: '1' }, fields: { name: 'x' }, warnings: [] } as any;
    };
    const rig = rigOf({ specs: [{ ...MFC_STORE, extractAsync }], answer: script({ 0: { status: 200, body: CLOUDFLARE } }) });
    rig.enqueue(itemUrl(1));
    await advance(5 * MIN);
    expect(rig.sends).toHaveLength(1);
  });

  it('a 429 that lands during the stop does not shorten it, nor a short hold a longer one', async () => {
    const rig = rigOf({ answer: async url => { if (url.includes('mode=browse')) { await new Promise(r => setTimeout(r, 20_000)); return tooMany('60'); } return { status: 403, body: 'no' }; } });
    const listing = catalogOf(rig).catalog('mfc', 1);
    rig.enqueue(itemUrl(1));
    await advance(7000);
    expect(rig.cooldown.list()[0].remainingMs).toBe(30 * MIN - 1000);
    await advance(20_000);
    await listing;
    expect(rig.cooldown.remaining(MFC)).toBe(30 * MIN - 21_000);
    rig.cooldown.hold('a.test', 20 * MIN, 'pause: long');
    rig.cooldown.hold('a.test', MIN, 'pause: short');
    expect(rig.cooldown.remaining('a.test')).toBe(20 * MIN);
  });

  it('a hold does not keep a run of refused answers from opening the stop', () => {
    const cooldown = new ChallengeCooldown({ now: () => Date.now(), gateFailureThreshold: 2 });
    cooldown.hold(MFC, MIN, 'pause: test');
    cooldown.recordGateFailure(MFC, 'HTTP 500');
    cooldown.recordGateFailure(MFC, 'HTTP 500');
    expect(cooldown.list()).toEqual([expect.objectContaining({ host: MFC, remainingMs: 30 * MIN })]);
  });
});

describe('U1-6, U1-7: waiting figures wait', () => {
  it.each<[string, Answer, number, number]>([
    ['a pause', tooMany('600'), 0, 301],
    ['a stop', { status: 403, body: 'no' }, 1, 300],
  ])('300 figures through %s, 49 of them parked on disk', async (_what, answer, failed, sends) => {
    const rig = rigOf({ store: storeIn(tmp()), answer: script({ 3: answer }) });
    for (let i = 1; i <= 300; i++) rig.enqueue(itemUrl(i));
    expect(rig.queue.getStats().parked).toBe(49); // one is already on the wire, 250 are resident
    await advance(5 * MIN);
    expect(rig.sends).toHaveLength(4);
    expect(rig.queue.getStats()).toMatchObject({ failed, completed: 3 });
    await advanceUntil(() => rig.queue.getStats().completed === 300 - failed, 80 * MIN, 2000);
    expect(rig.queue.getStats()).toMatchObject({ completed: 300 - failed, failed });
    expect(rig.reports).toHaveLength(failed);
    expect(rig.sends).toHaveLength(sends);
    expect(new Set(rig.sends.map(s => s.url)).size).toBe(300);
    expect(output.filter(line => /attempt [2-9]\//.test(line))).toHaveLength(failed === 0 ? 1 : 0); // only the refused figure's own retry
  });

  it.each(['stop', 'pause'])('a %s that opens between dispatch and send puts the figure back, no attempt spent', async kind => {
    const store = storeIn(tmp());
    const rig = rigOf({ store, answer: () => ({ status: 500, body: 'down' }) });
    jest.spyOn(rig.clock, 'msUntilSendable').mockReturnValueOnce(500);
    rig.enqueue(itemUrl(1));
    await advance(100, 100);
    expect(store.counts()).toMatchObject({ leased: 1 });
    if (kind === 'stop') rig.cooldown.open(MFC, 'opened by another caller');
    else rig.cooldown.hold(MFC, 10 * MIN, 'pause: another caller');
    await advance(5 * MIN);
    expect(rig.sends).toEqual([]);
    expect(rig.queue.getStats()).toMatchObject({ failed: 0, total: 1 });
    expect(store.counts()).toEqual({ pending: 1, leased: 0, parked: 0 });
    expect(rig.reports).toEqual([]);
    await advance(35 * MIN);
    expect(rig.sends).toHaveLength(3); // its full three attempts
    expect(rig.reports).toEqual([expect.objectContaining({ message: expect.stringContaining('gave up after 3 attempts') })]);
  });

  it('a follow-up stopped by a pause spends an attempt, so it can never loop', async () => {
    const extractAsync = async (_html: string, _url: string, ctx: any) => {
      await ctx.scraping.fetchBody(`https://${MFC}/api/1`);
      return ctx.scraping.fetchBody(`https://${MFC}/api/2`);
    };
    const rig = rigOf({ specs: [{ ...MFC_STORE, extractAsync }], answer: url => (url.includes('/api/') ? tooMany() : CLEAN) });
    rig.enqueue(itemUrl(1));
    await advance(20 * MIN);
    expect(rig.sends.map(s => new URL(s.url).pathname)).toEqual(['/item/1', '/api/1', '/item/1', '/api/1', '/item/1', '/api/1']);
    expect(rig.queue.getStats()).toMatchObject({ failed: 1, rateLimited: false });
  });
});

describe('U1-8: another store keeps its own pace through a 30 minute MFC stop', () => {
  it('when its figures are queued beside MFC\'s', async () => {
    const rig = rigOf({ answer: url => (url.includes(MFC) ? { status: 403, body: 'no' } : CLEAN) });
    for (let i = 1; i <= 10; i++) rig.enqueue(itemUrl(i));
    for (let i = 1; i <= 20; i++) rig.enqueue(itemUrl(i, 'other.test'));
    await advance(25_000);
    expect(gapsOf(rig.sendsTo('other.test'))).toEqual(Array(19).fill(1000));
    expect(rig.sendsTo(MFC)).toHaveLength(1);
  });

  it('when they arrive while only held MFC figures wait: at most one 5 s check late', async () => {
    const rig = rigOf({ answer: url => (url.includes(MFC) ? { status: 403, body: 'no' } : CLEAN) });
    for (let i = 1; i <= 10; i++) rig.enqueue(itemUrl(i));
    await advance(3 * MIN);
    for (let i = 1; i <= 20; i++) rig.enqueue(itemUrl(i, 'other.test'));
    await advance(30_000);
    const gaps = gapsOf(rig.sendsTo('other.test'));
    expect(gaps).toHaveLength(19);
    expect(gaps[0]).toBeLessThanOrEqual(5000);
    expect(gaps.slice(1)).toEqual(Array(18).fill(1000));
  });
});

describe('U1-9: a restart keeps the rest of the window', () => {
  const restart = async (first: Answer) => {
    const dir = tmp();
    const store = storeIn(dir);
    const before = rigOf({ store, answer: () => first });
    for (let i = 1; i <= 4; i++) before.enqueue(itemUrl(i));
    await advance(60_000);
    expect(before.sends).toHaveLength(1);
    before.queue.stop();
    store.close();
    const after = rigOf({ store: storeIn(dir) });
    after.queue.restoreFromStore(Date.now());
    return after;
  };

  it('of a pause, which does not lengthen the next bot-check stop', async () => {
    const after = await restart(tooMany('600'));
    expect(after.cooldown.remaining(MFC)).toBe(9 * MIN);
    expect([after.cooldown.streak(MFC), after.cooldown.list(), after.cooldown.history()]).toEqual([0, [], []]);
    expect(after.cooldown.pauses()).toEqual([{ host: MFC, remainingMs: 9 * MIN, reason: expect.stringMatching(/^pause:/) }]);
    await advance(9 * MIN - 1000);
    expect(after.sends).toEqual([]);
    await advance(30_000);
    expect(after.sends).toHaveLength(4);
    after.cooldown.open(MFC, 'bot check');
    expect(after.cooldown.remaining(MFC)).toBe(30 * MIN);
  });

  it('of a stop, whose next one is longer', async () => {
    const after = await restart({ status: 403, body: 'no' });
    expect(after.cooldown.list()).toEqual([expect.objectContaining({ host: MFC, remainingMs: 29 * MIN })]);
    await advance(29 * MIN - 1000);
    expect(after.sends).toEqual([]);
    expect(after.cooldown.streak(MFC)).toBe(1);
  });

  it('a saved pause with an absurd end is cut to 30 minutes; a clean read drops the saved row', async () => {
    const removed: string[] = [];
    const cooldown = new ChallengeCooldown({ now: () => Date.now(), persistence: { saveCooldown: () => undefined, removeCooldown: host => { removed.push(host); } } });
    expect(cooldown.restore([{ host: MFC, until: T0 + 900 * MIN, openedAt: T0, reason: 'pause: HTTP 429' }])).toBe(1);
    expect(cooldown.remaining(MFC)).toBe(30 * MIN);
    jest.setSystemTime(T0 + 31 * MIN);
    expect(cooldown.clear(MFC)).toBe(false); // no stop was open
    expect(removed).toEqual([MFC]);
    expect(cooldown.pauses()).toEqual([]);
  });

  it('a hold during a live stop leaves the stop\'s saved row alone', () => {
    const saved: string[] = [];
    const cooldown = new ChallengeCooldown({ now: () => Date.now(), windowMs: MIN, persistence: { saveCooldown: e => { saved.push(e.reason); }, removeCooldown: () => undefined } });
    cooldown.open(MFC, 'bot check');
    cooldown.hold(MFC, 10 * MIN, 'pause: HTTP 429');
    expect(saved).toEqual(['bot check']);
    expect(cooldown.remaining(MFC)).toBe(10 * MIN);
  });
});

describe('U1-10: one hold for figures and list pages', () => {
  it('a 429 on a list page holds the figures', async () => {
    const rig = rigOf({ answer: url => (url.includes('mode=browse') ? tooMany('300') : CLEAN) });
    expect(await catalogOf(rig).catalog('mfc', 1)).toMatchObject({ status: 'failed', reason: 'store answered 429' });
    for (let i = 1; i <= 3; i++) rig.enqueue(itemUrl(i));
    await advance(299_000);
    expect(rig.sends).toHaveLength(1);
    await advance(20_000);
    expect(rig.sends).toHaveLength(4);
  });

  it('a 429 on a seed list holds them too, and is still reported as a 429', async () => {
    const rig = rigOf({ answer: () => tooMany('300') });
    expect(await catalogOf(rig).seed('mfc', 'top')).toMatchObject({ status: 'failed', reason: 'store answered 429' });
    expect(rig.cooldown.remaining(MFC)).toBe(300_000);
  });

  it('a 429 on a figure holds the list pages', async () => {
    const rig = rigOf({ answer: script({ 0: tooMany('300') }) });
    rig.enqueue(itemUrl(1));
    await advance(1000);
    expect(await catalogOf(rig).catalog('mfc', 1)).toMatchObject({ status: 'cooldown' });
  });

  it.each<[string, Answer]>([
    ['cf-mitigated on an ordinary 200', { status: 200, body: CLEAN, mitigated: 'challenge' }],
    ['a plain 403', { status: 403, body: 'no' }],
  ])('%s on a list page stops MFC for 30 minutes and is never read as an empty list', async (_what, answer) => {
    for (const read of ['catalog', 'seed'] as const) {
      const rig = rigOf({ answer: () => answer });
      const catalog = catalogOf(rig);
      expect(await (read === 'catalog' ? catalog.catalog('mfc', 1) : catalog.seed('mfc', 'top'))).toMatchObject({ status: 'failed', reason: 'challenge page' });
      expect(rig.cooldown.list()).toEqual([expect.objectContaining({ host: MFC, remainingMs: 30 * MIN })]);
    }
  });
});

describe('every other caller reaches the decision', () => {
  const stopped = (rig: Rig) => ({ stop: rig.cooldown.list()[0]?.remainingMs, pause: (rig.cooldown as any).pauses()[0]?.remainingMs });

  it.each<[string, { html: string; statusCode: number }, object]>([
    ['429', { html: SLOW_DOWN, statusCode: 429 }, { pause: MIN }],
    ['403', { html: 'no', statusCode: 403 }, { stop: 30 * MIN }],
  ])('/resolve: a %s', async (_what, page, expected) => {
    const rig = rigOf();
    const resolve = assembleResolve({ profiles: buildProfileRegistry(rig.registry.allStores()), getRulesetForUrl: url => rig.registry.getRulesetForUrl(url), fetchDetail: async () => page, challengeCooldown: rig.cooldown, hostClock: rig.clock });
    expect(await resolve.resolve('mfc', ['1', '2'])).toMatchObject({ failed: ['1'], cooldown: ['2'] });
    expect(stopped(rig)).toEqual(expected);
  });

  it.each<[string, Answer, object]>([
    ['a 429', tooMany('300'), { pause: 300_000 }],
    ['a 403', { status: 403, body: 'no' }, { stop: 30 * MIN }],
    ['cf-mitigated', { status: 200, body: '{}', mitigated: 'challenge' }, { stop: 30 * MIN }],
    ['a Cloudflare body', { status: 200, body: CLOUDFLARE }, { stop: 30 * MIN }],
    ['a clean page', CLEAN, {}],
  ])('a ruleset follow-up: %s', async (_what, answer, expected) => {
    const extractAsync = async (_html: string, url: string, ctx: any) => {
      await ctx.scraping.fetchBody(`https://${MFC}/api/1`);
      return { source: { site: 'mfc', itemId: '1', url, extractedAt: '', rulesetVersion: '1' }, fields: { name: 'x' }, warnings: [] } as any;
    };
    const rig = rigOf({ specs: [{ ...MFC_STORE, extractAsync }], answer: script({ 1: answer }) });
    rig.enqueue(itemUrl(1));
    await advance(6000, 250);
    expect(stopped(rig)).toEqual(expected);
    expect(answersOf(rig).other).toMatchObject(_what === 'a 429' ? { 429: 1 } : {});
  });

  it.each<[string, Partial<ImageBytesResult> & { status: number }, object]>([
    ['a 429 with Retry-After', { status: 429, signals: { 'retry-after': '300' } } as any, { pause: 300_000 }],
    ['cf-mitigated', { status: 403, signals: { 'cf-mitigated': 'challenge' } } as any, { stop: 30 * MIN }],
    ['a plain 403 (a hotlink guard, not a verdict on us)', { status: 403 }, {}],
  ])('a main-host image: %s', async (_what, failure, expected) => {
    const rig = rigOf();
    const images = paceImageBytesByHost(async () => ({ ok: false, reason: 'http-status', ...failure }) as ImageBytesResult, new HostRateLimiter(() => undefined), { cooldown: rig.cooldown, hostClock: rig.clock, gate: rig.cooldown } as any);
    await images(`https://${MFC}/?_tb=commit&commit=nsp`);
    expect(stopped(rig)).toEqual(expected);
    expect(answersOf(rig).other).toMatchObject({ [failure.status]: 1 });
  });
});

describe('U1-11, U1-12: every answer counted once, by status', () => {
  const total = (answers: any): number => ['figure', 'list', 'other'].flatMap(page => Object.values(answers?.[page] ?? {}) as number[]).reduce((a, b) => a + b, 0);
  const LINE = /^\[ANSWER\] host=myfigurecollection\.net page=(figure|list|other) status=(\d{3}|timeout|network|none) ms=\d+ caller=[A-Za-z]+ waited=[01]$/;

  it('figure pages, list pages and transport errors; never down; one line each', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const rig = rigOf({
      latencyMs: 640,
      answer: url => {
        if (url.includes('mode=browse&page=9')) return new Error('ECONNRESET');
        if (url.includes('mode=browse')) return CLEAN;
        return ({ 2: { status: 404, body: 'gone' }, 3: timeout, 4: new Error('ECONNRESET'), 5: { body: 'no status' } } as Record<string, Answer>)[url.split('/').pop()!] ?? CLEAN;
      },
    });
    for (let i = 1; i <= 6; i++) rig.enqueue(itemUrl(i), { maxRetries: 1 });
    rig.enqueue(`https://${MFC}/entry/55`);
    rig.enqueue(itemUrl(1, 'other.test'));
    const catalog = catalogOf(rig);
    let last = 0;
    for (let s = 0; s < 120; s++) {
      if (s === 10) void catalog.catalog('mfc', 1);
      if (s === 30) void catalog.catalog('mfc', 9);
      await advance(1000);
      const now = total(answersOf(rig));
      expect(now).toBeGreaterThanOrEqual(last);
      last = now;
    }
    expect(answersOf(rig)).toEqual({
      since: new Date(T0).toISOString(),
      figure: { 200: 2, 404: 1, none: 1, timeout: 1, network: 1 },
      list: { 200: 1, timeout: 0, network: 1 },
      other: { 200: 1, timeout: 0, network: 0 },
    });
    expect(answersOf(rig, 'other.test').figure).toEqual({ 200: 1, timeout: 0, network: 0 });
    expect(rig.sendsTo(MFC)).toHaveLength(last);
    expect(answerLines()).toHaveLength(last); // the other store is counted, not logged
    for (const line of answerLines()) expect(line).toMatch(LINE);
    expect(answerLines()[0]).toBe('[ANSWER] host=myfigurecollection.net page=figure status=200 ms=640 caller=queue waited=0');
    expect(answerLines().filter(line => line.includes('waited=1')).length).toBeGreaterThan(4);
  });

  it('an error raised before anything was sent is not an answer', async () => {
    const rig = rigOf({ specs: [{ ...MFC_STORE, searchFetch: { transport: 'http', egress: 'residential' } }] }); // refused: that lane cannot proxy
    rig.enqueue(itemUrl(1));
    await advance(5000);
    expect(rig.queue.getStats().failed).toBe(1);
    expect(answersOf(rig)).toBeUndefined();
  });

  it('a send the clock refused, or a ruleset that throws on a page, is not a second answer', async () => {
    const rig = rigOf({ specs: [{ ...MFC_STORE, extractAsync: async () => { throw new Error('timeout in our parser'); } }] });
    rig.enqueue(itemUrl(1), { maxRetries: 1 });
    await advance(5000);
    expect(answersOf(rig).figure).toEqual({ 200: 1, timeout: 0, network: 0 });
  });

  it('header text never reaches a log line or the health block', async () => {
    const evil = 'EVIL\r\n[ANSWER] host=forged';
    const rig = rigOf({ answer: (_url, n) => ({ status: n === 0 ? 429 : 403, body: SLOW_DOWN, retryAfter: evil, mitigated: evil }) });
    for (let i = 101; i <= 102; i++) rig.enqueue(itemUrl(i));
    await advance(70_000);
    expect(rig.sends).toHaveLength(2);
    const seen = JSON.stringify([output, rig.cooldown.list(), (rig.cooldown as any).pauses(), rig.clock.view(Date.now()), rig.reports]);
    expect(seen).not.toMatch(/EVIL|forged/);
    for (const line of answerLines()) expect(line).toMatch(LINE);
    for (const line of output.filter(l => /\[COOLDOWN\] paused/.test(l))) expect(line).not.toMatch(/item|10[12]/);
  });
});

describe('U1-13: a pause shows in hostPauses only', () => {
  it('on /health/detailed, healthy or degraded', async () => {
    jest.useRealTimers();
    const cooldown = new ChallengeCooldown();
    cooldown.hold(MFC, 5 * MIN, 'pause: HTTP 429');
    for (const healthy of [true, false]) {
      const nothing = () => [];
      const deps = new Proxy({
        version: '1',
        getBrowserPoolHealth: async () => { if (!healthy) throw new Error('pool down'); return {}; },
        listChallengeCooldowns: () => cooldown.list(),
        listChallengeHistory: () => cooldown.history(),
        listHostPauses: () => cooldown.pauses(),
        getSessionCanary: () => ({ stale: false }),
      } as any, { get: (target, key) => target[key] ?? nothing }) as HealthDeps;
      const app = express().use('/', createHealthRoutes(deps));
      const { body, status } = await request(app).get('/health/detailed');
      expect(status).toBe(healthy ? 200 : 500);
      expect(body).toMatchObject({ challengeCooldowns: [], challengeHistory: [], hostPauses: [{ host: MFC, reason: 'pause: HTTP 429' }] });
      expect(body.hostPauses[0].remainingMs).toBeGreaterThan(4 * MIN);
    }
  });
});

describe('U1-14: MFC speed is unchanged', () => {
  it('200 clean figures leave at identical times with the switch on and off', async () => {
    const run = async (value: string | undefined) => {
      if (value === undefined) delete process.env.SCRAPE_HOST_PAUSE; else process.env.SCRAPE_HOST_PAUSE = value;
      jest.setSystemTime(T0);
      const rig = rigOf({ latencyMs: 700 });
      for (let i = 1; i <= 200; i++) rig.enqueue(itemUrl(i));
      await advanceUntil(() => rig.queue.getStats().completed === 200, 30 * MIN, 2000);
      return rig.sends;
    };
    const off = await run(undefined);
    expect(off).toHaveLength(200);
    expect(await run('off')).toEqual(off);
    expect(await run(MFC)).toEqual(off);
  });

  it('a skipped figure books no slot on the clock', async () => {
    const rig = rigOf({ answer: script({ 0: tooMany('120') }) });
    for (let i = 1; i <= 3; i++) rig.enqueue(itemUrl(i));
    await advance(1000);
    const book = jest.spyOn(rig.clock, 'tryAcquire');
    await advance(110_000);
    expect(book).not.toHaveBeenCalled();
  });
});

it('POST /scrape on a held host answers 503 with the rest of the pause, and sends nothing', async () => {
  jest.useRealTimers();
  getChallengeCooldown().hold(MFC, 5 * MIN, 'pause: HTTP 429');
  try {
    const res = await request(express().use(express.json()).use('/', scraperRoutes)).post('/scrape').send({ url: itemUrl(1), config: {} });
    expect(res.status).toBe(503);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(290);
  } finally {
    resetChallengeCooldown();
  }
});

describe('the switch', () => {
  it('its list is read like SCRAPE_HOST_CLOCK, and a bad entry is named at boot', () => {
    // Required here, not imported: the rest of this file runs without the module.
    const { hostPause } = require('../../services/hostPause');
    const read = (value?: string) => {
      if (value === undefined) delete process.env.SCRAPE_HOST_PAUSE; else process.env.SCRAPE_HOST_PAUSE = value;
      const pause = hostPause();
      return [pause.covers(`www.${MFC}`), pause.covers('static.' + MFC), pause.covers('other.test'), pause.warnings.length];
    };
    expect(read(undefined)).toEqual([false, false, false, 0]);
    expect(read('off')).toEqual([false, false, false, 0]);
    expect(read(MFC)).toEqual([true, false, false, 0]);
    expect(read(`${MFC}, https://bad/`)).toEqual([true, false, false, 1]);
    expect(hostPause().describe()).toContain(MFC);
    expect(read('all,-other.test')).toEqual([true, true, false, 0]);
    read('off');
    expect(hostPause().describe()).toContain('off');
  });
});

it('lookup: a 429 or a 403 from a pause host stops it like any other caller', async () => {
  process.env.SCRAPE_HOST_PAUSE = 'shop.test';
  const shop = { siteId: 'shop', name: 'shop', domains: ['shop.test'], rateLimit: { domain: 'shop.test', baseDelayMs: 0, minDelayMs: 0, maxDelayMs: 1, backoffMultiplier: 2, recoveryDivisor: 2, successThreshold: 3 }, requiresBrowser: false, allowedCookies: [], retrieval: { bySearch: { urlTemplate: 'https://shop.test/?q={q}', scope: 'listed' as const } } };
  // The 200's parser throws: the store fails, and its one answer is still counted once.
  for (const [answer, remaining] of [[tooMany('300'), 300_000], [{ status: 403, body: 'no' }, 30 * MIN], [new Error('ECONNRESET'), 0], [{ status: 200, body: CLEAN }, 0]] as Array<[Answer, number]>) {
    const cooldown = new ChallengeCooldown({ now: () => Date.now() });
    const clock = new HostClock(parseHostClockScope('off'));
    clock.setFloorSource(() => 1000);
    const lookup = assembleLookup({
      profiles: buildProfileRegistry([shop as never]),
      getRulesetForUrl: () => ({ extractCandidates: () => { throw new Error('no candidates here'); } }) as any,
      fetchSearch: async () => '',
      fetchSearchDetail: async () => { if (answer instanceof Error) throw answer; return answer as any; },
      challengeCooldown: cooldown,
      hostClock: clock,
    });
    expect(await lookup.lookup('x')).toMatchObject({ failed: ['shop'], results: [] });
    expect(cooldown.remaining('shop.test')).toBe(remaining);
    expect(clock.view(Date.now()).hosts[0].answers?.other).toEqual({ timeout: 0, network: 0, [answer instanceof Error ? 'network' : (answer as any).status]: 1 });
  }
});
