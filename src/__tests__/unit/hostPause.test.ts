/**
 * SCRAPE_HOST_PAUSE=myfigurecollection.net, end to end through the real ScrapeQueue, ChallengeCooldown and
 * HostClock (U1's fixed acceptance list; the other stores' half is hostPauseOtherStores.test.ts). Fake
 * clock and transport: no network.
 */
import { CLEAN, CLOUDFLARE, MFC, MFC_STORE, MIN, T0, advance, advanceUntil, gapsOf, itemUrl, makeRig, type Answer, type Rig, type RigOptions } from '../helpers/hostPauseHarness';

jest.mock('../../services/genericScraper', () => ({
  BrowserPool: { getStealthBrowser: jest.fn(), getBrowser: jest.fn(), returnBrowser: jest.fn(), getPoolSize: () => 2, getPoolCapacity: () => 3, reset: jest.fn() },
  scrapeGeneric: async () => ({ name: 'x' }),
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
import scraperRoutes, { scrapeOnHostClock } from '../../routes/scraper';
import { ChallengeCooldown, getChallengeCooldown, resetChallengeCooldown } from '../../services/challengeCooldown';
import { HostClock, parseHostClockScope } from '../../services/hostClock';
import { sendOnHostClock, sendOnHostClockOrThrow } from '../../services/hostClockSend';
import { paceImageBytesByHost } from '../../services/images/imageBytesPacing';
import type { ImageBytesResult } from '../../services/images/imageBytes';
import { QUEUE_DB_FILE, createQueueStore, openQueueStore, type ScrapeQueueStore } from '../../services/queueStore';
import { RecordFetchStatusError } from '../../services/recordFetchGate';
import type { FetchFailureReport } from '../../services/failureReporter';
import { DatabaseSync } from 'node:sqlite';
import { okWriteStats } from '../helpers/ingestWriteStats';
import { answerPageOf, trackAnswer } from '../../services/answerCount';
import { decidePause } from '../../services/gateSignal';
import { HostHeldError } from '../../services/hostPause';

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

describe('each further 429 without a clean page doubles the pause, up to 30 minutes', () => {
  const pausesOf = (rig: Rig) => gapsOf(rig.sendsTo(MFC));
  const minutes = (...list: number[]) => list.map(m => m * MIN);

  it.each([[undefined], ['600']])('an endless 429 (Retry-After %p) never gets more requests in an hour than with the switch off', async retryAfter => {
    const run = async (value: string) => {
      process.env.SCRAPE_HOST_PAUSE = value;
      jest.setSystemTime(T0);
      const rig = rigOf({ answer: () => tooMany(retryAfter) });
      for (let i = 1; i <= 100; i++) rig.enqueue(itemUrl(i));
      await advance(6 * 60 * MIN, 5000);
      rig.queue.stop();
      return { rig, perHour: Array.from({ length: 6 }, (_, h) => rig.sends.filter(s => Math.floor(s.at / (60 * MIN)) === h).length) };
    };
    const off = await run('off');
    expect(off.perHour).toEqual([30, 20, 20, 20, 20, 20]);
    const on = await run(MFC);
    expect(pausesOf(on.rig).slice(0, 7)).toEqual(retryAfter === undefined ? minutes(1, 2, 4, 8, 16, 30, 30) : minutes(10, 10, 10, 10, 16, 30, 30));
    on.perHour.forEach((sent, hour) => expect(sent).toBeLessThanOrEqual(off.perHour[hour]));
  });

  it('the pause is the longer of the step and Retry-After', async () => {
    const rig = rigOf({ answer: script({ 0: tooMany('90'), 1: tooMany('90'), 2: tooMany('900') }) });
    rig.enqueue(itemUrl(1), { maxRetries: 5 });
    await advance(30 * MIN);
    expect(pausesOf(rig)).toEqual([90_000, 120_000, 900_000]);
  });

  it('20 clean pages in a row end the run; 19, a 404 or a 500 do not', async () => {
    // Sends: 429; 404, 500; 429; 19 clean; 429; 20 clean; 429.
    const refused = new Set([0, 3, 23, 44]);
    const rig = rigOf({ answer: (_url, n) => (refused.has(n) ? tooMany() : n === 1 ? { status: 404, body: 'gone' } : n === 2 ? { status: 500, body: 'x' } : CLEAN) });
    for (let i = 1; i <= 50; i++) rig.enqueue(itemUrl(i), { maxRetries: 1 });
    await advance(40 * MIN);
    const gaps = pausesOf(rig);
    expect([gaps[0], gaps[3], gaps[23], gaps[44]]).toEqual([60_000, 120_000, 240_000, 60_000]);
  });

  it('time does not end the run', async () => {
    const rig = rigOf({ answer: () => tooMany() });
    rig.enqueue(itemUrl(1), { maxRetries: 1 });
    await advance(30 * 60 * MIN, 60_000);
    expect(rig.cooldown.isOpen(MFC)).toBe(false);
    rig.enqueue(itemUrl(2), { maxRetries: 1 });
    await advance(1000);
    expect(rig.cooldown.remaining(MFC)).toBeGreaterThan(MIN);
    expect(rig.cooldown.remaining(MFC)).toBeLessThanOrEqual(2 * MIN);
  });

  it('a clean page sent before the 429 and landing during the pause does not end the run', async () => {
    const rig = rigOf({ answer: async url => { if (!url.includes('mode=browse')) return tooMany(); await new Promise(r => setTimeout(r, 20_000)); return CLEAN; } });
    const listing = catalogOf(rig).catalog('mfc', 1);
    rig.enqueue(itemUrl(1));
    await advance(30_000);
    expect(await listing).toMatchObject({ status: 'ok' });
    await advance(4 * MIN);
    expect(pausesOf(rig).slice(1)).toEqual([60_000, 120_000]);
  });

  it.each([['during the pause', 0], ['long after it', 20 * MIN]])('a restart %s does not end the run, and 20 clean pages end it on disk too', async (_when, away) => {
    const dir = tmp();
    const restart = async (answer: Answer, id: number, count = 1) => {
      const store = storeIn(dir);
      const rig = rigOf({ store, answer: () => answer });
      rig.queue.restoreFromStore(Date.now());
      for (let i = 0; i < count; i++) rig.enqueue(itemUrl(id + i), { maxRetries: 1 });
      const before = Date.now();
      await advanceUntil(() => rig.sends.length === count, 30 * MIN, 1000);
      await advance(1000);
      const left = rig.cooldown.remaining(MFC);
      rig.queue.stop();
      store.close();
      jest.setSystemTime(Math.max(Date.now(), before) + away);
      return Math.ceil(left / MIN);
    };
    expect(await restart(tooMany(), 1)).toBe(1);
    expect(await restart(tooMany(), 2)).toBe(2);
    expect(await restart(tooMany(), 3)).toBe(4);
    expect(await restart(CLEAN, 4, 19)).toBe(0);
    expect(await restart(tooMany(), 30)).toBe(8); // 19 clean pages did not end it
    expect(await restart(CLEAN, 40, 20)).toBe(0);
    expect(await restart(tooMany(), 70)).toBe(1);
  });

  it('a queue file moved aside and salvaged hands over the run and the pause', () => {
    const dir = tmp();
    const first = storeIn(dir);
    first.saveRefusals(MFC, 3);
    first.savePause({ host: MFC, until: T0 + 5 * MIN, reason: 'pause: HTTP 429', openedAt: T0 });
    first.saveTrial(MFC, true);
    first.close();
    fs.chmodSync(path.join(dir, QUEUE_DB_FILE), 0o444); // the first open fails on a write
    const salvaged = createQueueStore({ dir });
    stores.push(salvaged);
    expect(salvaged.reason).toBe('open_failed_recovered');
    expect(salvaged.restore(T0)).toMatchObject({ refusals: [{ host: MFC, count: 3 }], pauses: [{ host: MFC, until: T0 + 5 * MIN }], trials: [MFC] });
  });

  it('a restart drops a lapsed pause row, keeps an open one, and an older file without the tables loses nothing', () => {
    const dir = tmp();
    const first = storeIn(dir);
    first.savePause({ host: MFC, until: T0 + MIN, reason: 'pause: HTTP 429', openedAt: T0 });
    first.savePause({ host: 'other.test', until: T0 + 9 * MIN, reason: 'pause: HTTP 429', openedAt: T0 });
    expect(first.restore(T0 + 2 * MIN).pauses?.map(p => p.host)).toEqual(['other.test']);
    first.close();
    const db = new DatabaseSync(path.join(dir, QUEUE_DB_FILE), { readOnly: true });
    try {
      expect(db.prepare('SELECT host FROM host_pauses').all()).toEqual([{ host: 'other.test' }]);
    } finally {
      db.close();
    }
  });
});

describe('the switch turned off during a pause', () => {
  it('the rest of the pause applies, the figures queued meanwhile wait, then MFC is read again', async () => {
    const rig = rigOf({ answer: script({ 0: tooMany('600') }) });
    rig.enqueue(itemUrl(1), { maxRetries: 0 });
    await advance(MIN);
    process.env.SCRAPE_HOST_PAUSE = 'off';
    rig.enqueue(itemUrl(2));
    expect(await catalogOf(rig).catalog('mfc', 1)).toMatchObject({ status: 'cooldown' });
    await advance(8 * MIN);
    expect([rig.sends.length, rig.reports.map(r => r.reasonClass)]).toEqual([1, ['http_429']]);
    await advance(2 * MIN);
    expect(rig.sends.map(s => s.url)).toEqual([itemUrl(1), itemUrl(2)]);
  });

  it.each([['alone', false], ['with a pause beside it', true]])('a stop %s on a host that is not listed still fails its figures, as before', async (_what, paused) => {
    process.env.SCRAPE_HOST_PAUSE = 'off';
    const rig = rigOf();
    rig.cooldown.open(MFC, 'bot check');
    if (paused) rig.cooldown.hold(MFC, 60 * MIN, 'pause: HTTP 429');
    rig.enqueue(itemUrl(1));
    await advance(10_000);
    expect([rig.sends.length, rig.reports.map(r => r.reasonClass)]).toEqual([0, ['cooldown']]);
  });

  it('with the switch off, a paused host\'s figures are skipped by the scan, not dispatched and put back', async () => {
    process.env.SCRAPE_HOST_PAUSE = 'off';
    const rig = rigOf();
    rig.cooldown.hold(MFC, MIN, 'pause: HTTP 429');
    const putBack = jest.spyOn(rig.queue as any, 'addToQueue');
    rig.enqueue(itemUrl(1));
    await advance(30_000);
    expect(putBack.mock.calls.filter(call => call[1] === true)).toEqual([]);
    await advance(MIN);
    expect(rig.sends).toHaveLength(1);
  });

  it('with the switch off, a pause that opens while a figure waits at the gate puts it back', async () => {
    process.env.SCRAPE_HOST_PAUSE = 'off';
    const rig = rigOf();
    jest.spyOn(rig.clock, 'msUntilSendable').mockReturnValueOnce(500);
    rig.enqueue(itemUrl(1));
    await advance(100, 100);
    rig.cooldown.hold(MFC, MIN, 'pause: opened meanwhile');
    await advance(MIN + 10_000);
    expect([rig.sends.length, rig.reports, rig.queue.getStats().failed]).toEqual([1, [], 0]);
  });
});

it('a pause that opens while a blocking caller waits for its slot stops that send', async () => {
  const rig = rigOf();
  const send = () => sendOnHostClock({ host: MFC, caller: 'fetchBody' }, () => rig.transport(itemUrl(9)), { clock: rig.clock, cooldown: rig.cooldown });
  expect(await send()).toMatchObject({ sent: true });
  const waiting = send(); // its slot is 6 s away
  await advance(1000);
  rig.cooldown.hold(MFC, MIN, 'pause: opened meanwhile');
  await advance(10_000);
  expect(await waiting).toEqual({ sent: false, refused: false, reason: 'paused' });
  expect(rig.sends).toHaveLength(1);
});

describe('U1-3 (ruled 12-19): the global brake is exactly as on base, the pause only adds waiting', () => {
  it.each<[string, Answer | Error]>([
    ['an MFC 429', tooMany()],
    ['an MFC bot check', { status: 200, body: CLOUDFLARE }],
    ['a spine 429 after an MFC read', new Error('[unavailable] HTTP 429')],
    ['a parser error naming Cloudflare', new Error('[EXTRACT] Cloudflare markup, no record')],
  ])('%s raises the brake as with the switch off', async (_what, refusal) => {
    const run = async (value: string) => {
      process.env.SCRAPE_HOST_PAUSE = value;
      jest.setSystemTime(T0);
      const spine = refusal instanceof Error ? refusal : undefined;
      const rig = rigOf({ answer: (url, n) => (url.includes(MFC) && n === 0 && !spine ? (refusal as Answer) : CLEAN) });
      if (spine) {
        let first = true;
        rig.queue.setIngestEmitter({ send: async () => { if (first) { first = false; throw spine; } return okWriteStats(); } });
      }
      rig.enqueue(itemUrl(1), { priority: 'HOT' });
      for (let i = 1; i <= 20; i++) rig.enqueue(itemUrl(i, 'other.test'));
      const delays: number[] = [];
      for (let s = 0; s < 40; s++) { await advance(1000); delays.push(rig.queue.getStats().currentDelay); }
      rig.queue.stop();
      return { delays, other: rig.sendsTo('other.test').map(s => s.at) };
    };
    const off = await run('off');
    const on = await run(MFC);
    // The same brake, raised in the same second. Its recovery may come at another time: MFC's own
    // successes count toward it, and with the switch on they come after the pause.
    expect(Math.max(...off.delays)).toBeGreaterThan(2067);
    expect([Math.max(...on.delays), on.delays.indexOf(Math.max(...on.delays))]).toEqual([Math.max(...off.delays), off.delays.indexOf(Math.max(...off.delays))]);
    // Other stores are not compared send by send here: a paused MFC takes no dispatch turn, so one of
    // theirs can come a millisecond sooner. hostPauseInvariant.test.ts measures that against base.
    expect(on.other).toHaveLength(off.other.length);
  });

  it('an MFC 429 breaks the success run that would lift a brake another store raised, as on base', async () => {
    const rig = rigOf({ answer: (url, n) => (n === 0 ? tooMany() : CLEAN) });
    for (const id of ['a', 'b', 'c']) rig.enqueue(itemUrl(id, 'other.test'), { priority: 'HOT' });
    await advanceUntil(() => rig.queue.getStats().completed === 2, 60_000);
    expect(rig.queue.getStats().rateLimited).toBe(true);
    const queue = rig.queue as any;
    const figure = queue.itemFromPersisted({ id: 'x', mfcId: 'x', url: itemUrl(1), priority: 'COLD', attempts: 5, maxRetries: 1, enqueuedAt: T0, state: 'pending' });
    queue.handleFailure(figure, new RecordFetchStatusError({ url: itemUrl(1), transport: 'impersonate', status: 429 }));
    await advanceUntil(() => rig.queue.getStats().completed === 3, 60_000);
    expect(rig.queue.getStats().rateLimited).toBe(true);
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
    expect(rig.queue.getStats()).toMatchObject({ failed: 1, completed: 0, hot: 0, warm: 2 });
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
    expect(rig.queue.getStats()).toMatchObject({ failed: 1 });
    // A held follow-up is a rate_limited failure: booked as a 429, and it takes the global brake as base would.
    expect([rig.reports.map(r => r.reasonClass), rig.queue.getStats().rateLimited]).toEqual([['http_429'], true]);
  });

  it('a figure put back keeps its place among equals (S6)', async () => {
    const rig = rigOf({ answer: () => CLEAN });
    jest.spyOn(rig.clock, 'msUntilSendable').mockReturnValueOnce(500);
    for (let i = 1; i <= 4; i++) rig.enqueue(itemUrl(i)); // all queued in one millisecond: equal scores
    await advance(100, 100);
    rig.cooldown.hold(MFC, MIN, 'pause: test');
    await advance(MIN + 30_000);
    expect(rig.sends.map(s => s.url)).toEqual([1, 2, 3, 4].map(i => itemUrl(i)));
  });
});

describe('U1-8: another store keeps its own pace through a 30 minute MFC stop', () => {
  it('when its figures are queued beside MFC\'s', async () => {
    const rig = rigOf({ answer: url => (url.includes(MFC) ? { status: 403, body: 'no' } : CLEAN) });
    for (let i = 1; i <= 10; i++) rig.enqueue(itemUrl(i));
    for (let i = 1; i <= 20; i++) rig.enqueue(itemUrl(i, 'other.test'));
    await advance(40_000);
    // The bot check raises today's global brake (2894 ms) for a few sends, then the store is at its own 1 s again.
    const gaps = gapsOf(rig.sendsTo('other.test'));
    expect(gaps).toHaveLength(19);
    expect(gaps.every(g => g >= 1000 && g <= 2894)).toBe(true);
    expect(gaps.slice(-15)).toEqual(Array(15).fill(1000));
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
    expect(gaps.every(g => g >= 1000 && g <= 5000)).toBe(true);
    expect(gaps.slice(-15)).toEqual(Array(15).fill(1000));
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

  it('a saved pause with an absurd end is cut to 30 minutes, a lapsed one is skipped; a clean read drops the saved row', async () => {
    const removed: string[] = [];
    const cooldown = new ChallengeCooldown({ now: () => Date.now(), persistence: { saveCooldown: () => undefined, removeCooldown: () => undefined, removePause: host => { removed.push(host); } } });
    expect(cooldown.restorePauses([{ host: MFC, until: T0 + 900 * MIN, openedAt: T0, reason: 'pause: HTTP 429' }, { host: 'a.test', until: T0, openedAt: T0 - MIN, reason: 'pause: HTTP 429' }])).toBe(1);
    expect(cooldown.remaining(MFC)).toBe(30 * MIN);
    expect(cooldown.pauses()).toHaveLength(1);
    jest.setSystemTime(T0 + 31 * MIN);
    expect(cooldown.pauses()).toEqual([]); // lapsed, though still in memory
    expect(cooldown.clear(MFC)).toBe(false); // no stop was open
    expect(removed).toEqual([MFC]);
  });

  it('clearing a host ends a pause that is still running, in memory and on disk', () => {
    const removed: string[] = [];
    const cooldown = new ChallengeCooldown({ now: () => Date.now(), persistence: { saveCooldown: () => undefined, removeCooldown: () => undefined, removePause: host => { removed.push(host); } } });
    cooldown.hold(MFC, 10 * MIN, 'pause: HTTP 429');
    expect(cooldown.clear(MFC)).toBe(false);
    expect([cooldown.remaining(MFC), cooldown.pauses(), removed]).toEqual([0, [], [MFC]]);
  });

  it('a pause that starts during a stop is saved, beside the stop\'s own row (S4)', async () => {
    const dir = tmp();
    const store = storeIn(dir);
    const cooldown = new ChallengeCooldown({ now: () => Date.now(), persistence: store });
    cooldown.open(MFC, 'bot check');
    jest.setSystemTime(T0 + 28 * MIN);
    cooldown.hold(MFC, 30 * MIN, 'pause: HTTP 429');
    store.close();
    jest.setSystemTime(T0 + 29 * MIN);
    const restored = storeIn(dir).restore(Date.now());
    const after = new ChallengeCooldown({ now: () => Date.now() });
    after.restore(restored.cooldowns);
    after.restorePauses(restored.pauses ?? []);
    expect([after.isStopped(MFC), after.remaining(MFC)]).toEqual([true, 29 * MIN]);
  });
});

describe('one first after a stop (ruling 12-19): one send, and the rest only after its clean answer', () => {
  /** A main-host image fetch on the rig's clock and register. */
  const imagesOf = (rig: Rig) => paceImageBytesByHost(async url => {
    await rig.transport(url);
    return { ok: true, bytes: Buffer.from('x'), contentType: 'image/png', status: 200, finalUrl: url, headers: {} } as any;
  }, new HostRateLimiter(() => undefined), { cooldown: rig.cooldown, hostClock: rig.clock, gate: rig.cooldown } as any);
  const LATENCY = 20_000;
  const isImage = (url: string) => url.includes('image=');
  const figureSends = (rig: Rig) => rig.sendsTo(MFC).filter(s => !isImage(s.url));

  /** 300 figures; the 1st is a bot check; `after(n)` answers the n-th figure send after the stop. */
  const stopped = async (after: (n: number) => Answer, options: RigOptions = {}) => {
    let n = -1;
    let stoppedYet = false;
    const rig = rigOf({ latencyMs: LATENCY, ...options, answer: url => {
      if (isImage(url)) return CLEAN;
      if (!stoppedYet) { stoppedYet = true; return { status: 200, body: CLOUDFLARE }; }
      n++;
      return after(n);
    } });
    for (let i = 1; i <= 300; i++) rig.enqueue(itemUrl(i));
    await advance(LATENCY + 1000, 1000);
    expect(rig.cooldown.isStopped(MFC)).toBe(true);
    return rig;
  };
  /** Ask for an image every 2 s for `ms`. */
  const tryImages = async (rig: Rig, ms: number) => {
    const images = imagesOf(rig);
    for (let t = 0; t < ms; t += 2000) { void images(`https://${MFC}/?image=${Date.now()}`); await advance(2000, 500); }
  };

  it('(a) 300 held figures: one send at the window\'s end, the rest only after its clean answer, never under the floor, never above the switch-off rate', async () => {
    const rig = await stopped(() => CLEAN);
    const stopAt = rig.sends[0].at;
    await advance(30 * MIN - 2 * LATENCY, 5000);
    expect(rig.sendsTo(MFC)).toHaveLength(1);
    await tryImages(rig, 3 * LATENCY + 10_000);
    const first = figureSends(rig)[1];
    expect(first.at).toBeGreaterThanOrEqual(stopAt + 30 * MIN);
    // Nothing else, images included, between the trial send and its answer.
    expect(rig.sendsTo(MFC).filter(s => s.at > first.at && s.at < first.at + LATENCY)).toEqual([]);
    expect(rig.sendsTo(MFC).filter(s => s.at >= first.at + LATENCY).length).toBeGreaterThan(0);
    await advance(60 * MIN, 10_000);
    const gaps = gapsOf(rig.sendsTo(MFC));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(6000);
    // The switch-off rate with the same 300 figures and no refusal.
    process.env.SCRAPE_HOST_PAUSE = 'off';
    jest.setSystemTime(T0);
    const clean = rigOf({ latencyMs: LATENCY });
    for (let i = 1; i <= 300; i++) clean.enqueue(itemUrl(i));
    await advance(60 * MIN, 10_000);
    const inAnHour = (sends: Array<{ at: number }>, from: number) => sends.filter(s => s.at >= from && s.at < from + 60 * MIN).length;
    expect(inAnHour(figureSends(rig), first.at)).toBeLessThanOrEqual(inAnHour(figureSends(clean), 0));
  });

  it('(a) a trial answered 404 or a timeout releases one more trial, not the rest; images wait for a clean 200', async () => {
    const rig = await stopped(n => (n === 0 ? { status: 404, body: 'gone' } : CLEAN));
    await advance(30 * MIN - LATENCY, 5000);
    const images = imagesOf(rig);
    await advanceUntil(() => figureSends(rig).length === 2, 5 * MIN, 1000);
    const trial = figureSends(rig)[1].at;
    void images(`https://${MFC}/?image=during-404`);
    await advanceUntil(() => figureSends(rig).length === 3, 5 * MIN, 1000);
    const second = figureSends(rig)[2].at;
    expect(second).toBeGreaterThanOrEqual(trial + LATENCY);
    expect(rig.sendsTo(MFC).filter(s => isImage(s.url) && s.at < second + LATENCY)).toEqual([]);
    await advance(LATENCY + 5000, 1000);
    await tryImages(rig, 20_000);
    expect(rig.sendsTo(MFC).some(s => isImage(s.url))).toBe(true);
  });

  it('(b) the first figure challenged again: no second send until the doubled window ends, then one first again', async () => {
    const rig = await stopped(n => (n === 0 ? { status: 200, body: CLOUDFLARE } : CLEAN));
    await advanceUntil(() => figureSends(rig).length === 2, 31 * MIN, 1000);
    const again = figureSends(rig)[1].at;
    await advance(LATENCY + 1000, 1000);
    expect(rig.cooldown.streak(MFC)).toBe(2);
    await tryImages(rig, 59 * MIN);
    expect(rig.sendsTo(MFC).filter(s => s.at > again)).toEqual([]);
    await advanceUntil(() => figureSends(rig).length === 3, 5 * MIN, 1000);
    const third = figureSends(rig)[2].at;
    expect(third).toBeGreaterThanOrEqual(again + 60 * MIN);
    expect(rig.sendsTo(MFC).filter(s => s.at > third && s.at < third + LATENCY)).toEqual([]);
  });

  it.each([['during the stop', 10 * MIN], ['after its window, before a clean answer', 31 * MIN]])('(c) a restart %s keeps one first', async (_when, at) => {
    const dir = tmp();
    const store = storeIn(dir);
    const before = await stopped(() => CLEAN, { store });
    const stopAt = before.sends[0].at;
    before.queue.stop();
    before.queue.clear();
    store.close();
    jest.setSystemTime(T0 + stopAt + at);
    const after = rigOf({ store: storeIn(dir), latencyMs: LATENCY });
    after.queue.restoreFromStore(Date.now());
    for (let i = 1; i <= 50; i++) after.enqueue(itemUrl(i));
    const images = imagesOf(after);
    await advanceUntil(() => after.sends.length === 1, 30 * MIN, 1000);
    const first = after.sends[0];
    expect(isImage(first.url)).toBe(false);
    expect(first.at).toBeGreaterThanOrEqual(stopAt + 30 * MIN);
    void images(`https://${MFC}/?image=during-trial`);
    await advance(LATENCY - 1000, 1000);
    expect(after.sends).toHaveLength(1);
  });
});

describe('one first after any stop, and the 20 clean pages counted only while open (N2, N3)', () => {
  it('a stop opened by 5 gate failures in a row owes the trial too; on a host off the list it owes none', () => {
    const cooldown = new ChallengeCooldown({ now: () => Date.now() });
    for (const host of [MFC, 'other.test']) for (let i = 0; i < 5; i++) cooldown.recordGateFailure(host, 'HTTP 503');
    expect([cooldown.isStopped(MFC), cooldown.isStopped('other.test')]).toEqual([true, true]);
    jest.setSystemTime(T0 + 31 * MIN);
    expect([cooldown.claimTrial(MFC), cooldown.claimTrial(MFC)]).toEqual([true, false]);
    expect([cooldown.claimTrial('other.test'), cooldown.claimTrial('other.test')]).toEqual([true, true]);
  });

  it('clean pages landing during a pause do not count toward the 20', () => {
    const cooldown = new ChallengeCooldown({ now: () => Date.now() });
    cooldown.pauseFor429(MFC, 0, 'pause: HTTP 429');
    for (let i = 0; i < 20; i++) cooldown.endRefusals(MFC); // all land while the 60 s pause is open
    jest.setSystemTime(T0 + 2 * MIN);
    cooldown.pauseFor429(MFC, 0, 'pause: HTTP 429');
    expect(cooldown.remaining(MFC)).toBe(2 * MIN); // the run went on: the second step
  });
});

describe('one first, every caller: whoever sends first after the window holds the host until its answer', () => {
  const imagesOf = (rig: Rig) => paceImageBytesByHost(async url => {
    await rig.transport(url);
    return { ok: true, bytes: Buffer.from('x'), contentType: 'image/png', status: 200, finalUrl: url, headers: {} } as any;
  }, new HostRateLimiter(() => undefined), { cooldown: rig.cooldown, hostClock: rig.clock, gate: rig.cooldown } as any);
  const LATENCY = 20_000;
  /** A rig whose stop on MFC has just ended, with a trial owed. */
  const afterStop = async () => {
    const rig = rigOf({ latencyMs: LATENCY });
    rig.cooldown.open(MFC, 'bot check');
    rig.cooldown.requireTrial(MFC);
    await advance(30 * MIN + 1000);
    return rig;
  };

  it('a list page goes first: an image due 6 s later is refused, and so is one asked meanwhile, at once', async () => {
    const rig = await afterStop();
    const listing = catalogOf(rig).catalog('mfc', 1);
    const images = imagesOf(rig);
    const raced = images(`https://${MFC}/?image=raced`);
    await advance(10_000, 500);
    expect(rig.sends.map(s => s.url)).toEqual([expect.stringContaining('mode=browse')]);
    expect(await raced).toMatchObject({ ok: false, detail: expect.stringContaining('one trial request') });
    let settled = false;
    void images(`https://${MFC}/?image=asked`).then(() => { settled = true; });
    await Promise.resolve(); await Promise.resolve();
    expect(settled).toBe(true); // refused before waiting for a slot of its own
    await advance(LATENCY, 1000);
    await listing;
  });

  it('an image goes first: a list page asked during its answer is held, and a figure is not dispatched until the image is answered', async () => {
    const rig = await afterStop();
    const images = imagesOf(rig);
    const first = images(`https://${MFC}/?image=first`);
    await advanceUntil(() => rig.sends.length === 1, 10_000, 100);
    const listing = catalogOf(rig).catalog('mfc', 1);
    const putBack = jest.spyOn(rig.queue as any, 'addToQueue');
    rig.enqueue(itemUrl(1));
    await advance(10_000, 500);
    expect(rig.sends.map(s => s.url)).toEqual([`https://${MFC}/?image=first`]);
    expect(await listing).toMatchObject({ status: expect.not.stringMatching(/^ok$/) });
    expect(putBack.mock.calls.filter(call => call[1] === true)).toEqual([]);
    expect(rig.sends.map(s => s.url)).not.toContain(itemUrl(1));
    await advance(LATENCY, 1000);
    expect(await first).toMatchObject({ ok: true });
    await advance(10_000, 1000);
    expect(rig.sends.map(s => s.url)).toContain(itemUrl(1));
  });

  it('two blocking callers on the clock: the first send takes the trial, the second is held', async () => {
    const rig = await afterStop();
    const send = (id: number) => sendOnHostClock({ host: MFC, caller: 'fetchBody' }, () => rig.transport(itemUrl(id)), { clock: rig.clock, cooldown: rig.cooldown });
    const first = send(1);
    const second = send(2); // its slot is a floor after the first's
    await advance(10_000, 500);
    expect(await second).toEqual({ sent: false, refused: false, reason: 'paused' });
    await advance(LATENCY, 1000);
    expect(await first).toMatchObject({ sent: true });
    expect(rig.sends).toHaveLength(1);
  });

  it('a clean image does not end the trial: two images later, the second still waits for the first', async () => {
    const rig = await afterStop();
    const images = imagesOf(rig);
    await Promise.all([images(`https://${MFC}/?image=1`), advance(LATENCY + 1000, 500)]);
    const a = images(`https://${MFC}/?image=2`);
    const b = images(`https://${MFC}/?image=3`);
    await advance(LATENCY + 10_000, 500);
    expect([(await a).ok, (await b).ok]).toEqual([true, false]);
  });

  it('a clean page sent before the stop and landing during it does not end the trial', async () => {
    const rig = rigOf({ latencyMs: LATENCY });
    const listing = catalogOf(rig).catalog('mfc', 1);
    await advance(1000);
    rig.cooldown.open(MFC, 'bot check');
    rig.cooldown.requireTrial(MFC);
    await advance(LATENCY);
    expect(await listing).toMatchObject({ status: 'ok' });
    await advance(30 * MIN);
    const images = imagesOf(rig);
    const a = images(`https://${MFC}/?image=a`);
    const b = images(`https://${MFC}/?image=b`);
    await advance(LATENCY + 10_000, 500);
    expect([(await a).ok, (await b).ok]).toEqual([true, false]);
  });
});

describe('a refused figure spends an attempt (design rule, ruling 12-19)', () => {
  it('a figure MFC always refuses is given up after its attempts, and the others are read', async () => {
    const rig = rigOf({ answer: url => (url.endsWith('/item/1') ? tooMany() : CLEAN) });
    rig.enqueue(itemUrl(1), { priority: 'HOT', maxRetries: 3 });
    for (let i = 2; i <= 40; i++) rig.enqueue(itemUrl(i));
    await advance(4 * 60 * MIN, 10_000);
    expect(rig.sendsTo(MFC).filter(s => s.url.endsWith('/item/1'))).toHaveLength(3);
    expect(rig.queue.getStats()).toMatchObject({ failed: 1, completed: 39 });
  });
});

describe('corrupt saved rows are skipped with one warning, never thrown, and pauses still open', () => {
  const corrupt = (sql: string[]) => {
    const dir = tmp();
    storeIn(dir).close();
    const db = new DatabaseSync(path.join(dir, QUEUE_DB_FILE));
    try { for (const s of sql) db.exec(s); } finally { db.close(); }
    return dir;
  };
  it.each<[string, string[]]>([
    ['a text count', [`INSERT INTO host_refusals VALUES ('${MFC}', 'abc')`]],
    ['a count of 9e18', [`INSERT INTO host_refusals VALUES ('${MFC}', 9000000000000000000)`]],
    ['a NULL host', [`INSERT INTO host_refusals VALUES (NULL, 3)`]],
    ['a count of 0, -5 or 2.5', [`INSERT INTO host_refusals VALUES ('a.test', 0)`, `INSERT INTO host_refusals VALUES ('b.test', -5)`, `INSERT INTO host_refusals VALUES ('c.test', 2.5)`]],
    ['a pause with a text end, or a NULL host', [`INSERT INTO host_pauses VALUES ('${MFC}', 'soon', 'pause: x', 1)`, `INSERT INTO host_pauses VALUES (NULL, ${T0 + MIN}, 'pause: x', 1)`]],
    ['a trial with a NULL host', [`INSERT INTO host_trials VALUES (NULL)`]],
    ['a pause ending at 9e18, more than 30 minutes ahead, or opened before the epoch (N1)', [
      `INSERT INTO host_pauses VALUES ('${MFC}', 9000000000000000000, 'pause: x', 1)`,
      `INSERT INTO host_pauses VALUES ('a.test', ${T0 + 31 * MIN}, 'pause: x', ${T0})`,
      `INSERT INTO host_pauses VALUES ('b.test', ${T0 + MIN}, 'pause: x', -5)`,
    ]],
  ])('%s', async (_what, sql) => {
    const dir = corrupt([...sql, `INSERT INTO host_refusals VALUES ('good.test', 2)`]);
    const warned = jest.spyOn(console, 'warn');
    const store = storeIn(dir);
    const restored = store.restore(Date.now());
    expect(restored.refusals).toEqual([{ host: 'good.test', count: 2 }]);
    expect(restored.pauses).toBeUndefined();
    expect(warned.mock.calls.filter(c => String(c[0]).includes('unreadable')).map(c => String(c[0]))).toEqual([expect.stringMatching(/^\[QUEUE STORE\] skipped \d+ unreadable saved pause row\(s\)$/)]);
    const rig = rigOf({ store, answer: script({ 0: tooMany() }) });
    rig.queue.restoreFromStore(Date.now());
    rig.enqueue(itemUrl(1));
    rig.enqueue(itemUrl(2));
    await advance(30_000);
    expect(rig.sends).toHaveLength(1);
    expect(rig.cooldown.remaining(MFC)).toBeGreaterThan(20_000);
  });
});

describe('S1: a pause is saved in its own table, which an older build never reads', () => {
  it('the cooldown table holds no row for it, so the old reader fails no figure', async () => {
    const dir = tmp();
    const store = storeIn(dir);
    const rig = rigOf({ store, answer: script({ 0: tooMany('600') }) });
    for (let i = 1; i <= 3; i++) rig.enqueue(itemUrl(i));
    await advance(MIN);
    rig.queue.stop();
    store.close();
    const db = new DatabaseSync(path.join(dir, QUEUE_DB_FILE), { readOnly: true });
    try {
      expect(db.prepare('SELECT host FROM host_cooldowns').all()).toEqual([]); // what the old build reads
      expect((db.prepare('SELECT host, reason FROM host_pauses').all() as any[]).map(r => [r.host, r.reason])).toEqual([[MFC, expect.stringMatching(/^pause:/)]]);
    } finally {
      db.close();
    }
  });

  it('the setting removed and the scraper restarted during a pause: its figures wait, none fails', async () => {
    const dir = tmp();
    const store = storeIn(dir);
    const before = rigOf({ store, answer: script({ 0: tooMany('600') }) });
    for (let i = 1; i <= 5; i++) before.enqueue(itemUrl(i));
    await advance(MIN);
    before.queue.stop();
    store.close();
    process.env.SCRAPE_HOST_PAUSE = 'off';
    const after = rigOf({ store: storeIn(dir) });
    after.queue.restoreFromStore(Date.now());
    await advance(8 * MIN);
    expect([after.sends.length, after.queue.getStats().failed, after.reports]).toEqual([0, 0, []]);
    await advance(2 * MIN);
    expect(after.sends.map(s => s.url).sort()).toEqual([1, 2, 3, 4, 5].map(i => itemUrl(i)).sort());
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
    expect(res.body.message).toMatch(/^\[HOST-PAUSE\] myfigurecollection\.net is paused or stopped after it refused us; \d+ s left, nothing was sent$/);
  } finally {
    resetChallengeCooldown();
  }
});

it('POST /scrape is counted (status none: the generic scrape reports no status)', async () => {
  const clock = new HostClock(parseHostClockScope('off'));
  clock.setFloorSource(() => 1000);
  const sent = await scrapeOnHostClock(itemUrl(1), {}, { clock });
  expect([sent.sent, clock.view(Date.now()).hosts[0].answers?.figure]).toEqual([true, { none: 1, timeout: 0, network: 0 }]);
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

it('lookup: a 429 or a 403 from a pause host stops it like any other caller, and is never parsed', async () => {
  process.env.SCRAPE_HOST_PAUSE = 'shop.test';
  const shop = { siteId: 'shop', name: 'shop', domains: ['shop.test'], rateLimit: { domain: 'shop.test', baseDelayMs: 0, minDelayMs: 0, maxDelayMs: 1, backoffMultiplier: 2, recoveryDivisor: 2, successThreshold: 3 }, requiresBrowser: false, allowedCookies: [], retrieval: { bySearch: { urlTemplate: 'https://shop.test/?q={q}', scope: 'listed' as const } } };
  // [answer, pause or stop left, the failure row, whether the parser runs]. The last parser throws: one answer, counted once.
  const cases: Array<[Answer, number, string | undefined, boolean]> = [
    [tooMany('300'), 300_000, 'http_429', false],
    [{ status: 403, body: 'no' }, 30 * MIN, 'challenge', false],
    [new Error('ECONNRESET'), 0, 'network', false],
    [{ status: 200, body: CLEAN }, 0, 'parse', true],
  ];
  for (const [answer, remaining, row, parsed] of cases) {
    const cooldown = new ChallengeCooldown({ now: () => Date.now() });
    const clock = new HostClock(parseHostClockScope('off'));
    clock.setFloorSource(() => 1000);
    const parser = jest.fn(() => { throw new Error('no candidates here'); });
    const rows: FetchFailureReport[] = [];
    const lookup = assembleLookup({
      profiles: buildProfileRegistry([shop as never]),
      getRulesetForUrl: () => ({ extractCandidates: parser }) as any,
      fetchSearch: async () => '',
      fetchSearchDetail: async () => { if (answer instanceof Error) throw answer; return answer as any; },
      challengeCooldown: cooldown,
      hostClock: clock,
      reportFailure: async report => { rows.push(report); },
    });
    expect(await lookup.lookup('x')).toMatchObject({ failed: ['shop'], results: [] });
    expect([cooldown.remaining('shop.test'), rows.map(r => r.reasonClass), parser.mock.calls.length > 0]).toEqual([remaining, [row], parsed]);
    expect(clock.view(Date.now()).hosts[0].answers?.other).toEqual({ timeout: 0, network: 0, [answer instanceof Error ? 'network' : (answer as any).status]: 1 });
  }
});

describe('S3: the challenger\'s surviving mutants', () => {
  it('page kinds: every list caller is a list page, and only /item/<digits> is an MFC figure', () => {
    const page = (path: string, caller: any) => answerPageOf(new URL(`https://${MFC}${path}`), caller);
    expect(['catalogListing', 'catalogSeed', 'catalogRotating'].map(caller => page('/item/1', caller))).toEqual(['list', 'list', 'list']);
    expect([page('/item/12', 'queue'), page('/item/12/', 'resolve'), page('/item/browse/top/', 'queue'), page('/item/12x', 'queue')]).toEqual(['figure', 'figure', 'other', 'other']);
    expect(answerPageOf(new URL('https://other.test/p/1'), 'queue')).toBe('figure');
  });

  it.each([0, 99, 600, 1e9, Number.NaN, 2.5])('a status of %p is counted as none', status => {
    const noted: any[] = [];
    const answer = trackAnswer({ clock: { noteAnswer: (_host, a) => { noted.push(a.status); } }, url: itemUrl(1), caller: 'queue' });
    answer.sent(false);
    answer.answered(status);
    expect(noted).toEqual(['none']);
  });

  it('a host no store declares is never counted nor logged, even when the switch names it', () => {
    process.env.SCRAPE_HOST_PAUSE = `${MFC},unknown.test`;
    const clock = new HostClock(parseHostClockScope(MFC), MFC);
    clock.setFloorSource(host => (host === MFC ? 6000 : undefined));
    clock.noteAnswer('unknown.test', { page: 'other', status: 200, caller: 'image', ms: 1, waited: false });
    expect([clock.view(T0).hosts.map(h => [h.host, h.answers]), answerLines()]).toEqual([[[MFC, undefined]], []]);
  });

  it.each<[string, () => Promise<ImageBytesResult>, string]>([
    ['throws', async () => { throw new Error('ECONNRESET'); }, 'network'],
    ['times out', async () => ({ ok: false, reason: 'timeout' }) as ImageBytesResult, 'timeout'],
  ])('a main-host image that %s is counted', async (_what, fetcher, key) => {
    const rig = rigOf();
    const images = paceImageBytesByHost(async () => { rig.sends.push({ at: 0, url: 'image' }); return fetcher(); }, new HostRateLimiter(() => undefined), { cooldown: rig.cooldown, hostClock: rig.clock });
    await images(`https://${MFC}/?image=1`).catch(() => undefined);
    expect(answersOf(rig).other[key]).toBe(1);
  });

  it('a follow-up whose transport throws is counted as network', async () => {
    const extractAsync = async (_html: string, url: string, ctx: any) => {
      await ctx.scraping.fetchBody(`https://${MFC}/api/1`).catch(() => undefined);
      return { source: { site: 'mfc', itemId: '1', url, extractedAt: '', rulesetVersion: '1' }, fields: { name: 'x' }, warnings: [] };
    };
    const rig = rigOf({ specs: [{ ...MFC_STORE, extractAsync }], answer: url => (url.includes('/api/') ? new Error('ECONNRESET') : CLEAN) });
    rig.enqueue(itemUrl(1));
    await advance(10_000, 250);
    expect(answersOf(rig).other).toEqual({ timeout: 0, network: 1 });
  });

  it('a ruleset\'s own page navigation that meets a Cloudflare page opens the stop', async () => {
    const extractAsync = async (_html: string, url: string, ctx: any) => {
      await ctx.scraping.scrapePage(`https://${MFC}/api/1`);
      return { source: { site: 'mfc', itemId: '1', url, extractedAt: '', rulesetVersion: '1' }, fields: { name: 'x' }, warnings: [] };
    };
    const rig = rigOf({ specs: [{ ...MFC_STORE, extractAsync }], answer: url => (url.includes('/api/') ? CLOUDFLARE : CLEAN) });
    rig.enqueue(itemUrl(1));
    await advance(10_000, 250);
    expect(rig.cooldown.list()).toEqual([expect.objectContaining({ host: MFC, remainingMs: expect.any(Number) })]);
  });

  it('/resolve: a transport error is counted; a Cloudflare page opens the stop once', async () => {
    const rig = rigOf();
    const pages = [() => { throw new Error('ECONNRESET'); }, () => ({ html: CLOUDFLARE, statusCode: 200 })];
    const resolve = assembleResolve({ profiles: buildProfileRegistry(rig.registry.allStores()), getRulesetForUrl: url => rig.registry.getRulesetForUrl(url), fetchDetail: async () => pages.shift()!(), challengeCooldown: rig.cooldown, hostClock: rig.clock });
    const resolved = resolve.resolve('mfc', ['1', '2']);
    await advance(20_000);
    expect(await resolved).toMatchObject({ failed: ['1', '2'] });
    expect([answersOf(rig).figure, rig.cooldown.history()[0].challenged60m]).toEqual([{ timeout: 0, network: 1, 200: 1 }, 1]);
  });

  it('a held host makes the throwing send form throw HostHeldError', async () => {
    const rig = rigOf();
    rig.cooldown.hold(MFC, MIN, 'pause: test');
    await expect(sendOnHostClockOrThrow({ host: MFC, caller: 'fetchBody' }, () => rig.transport(itemUrl(9)), { clock: rig.clock, cooldown: rig.cooldown })).rejects.toBeInstanceOf(HostHeldError);
  });

  it('a blocking caller with no veto still sends to a host that is not listed, cooling or not, as before', async () => {
    const rig = rigOf();
    rig.cooldown.open('other.test', 'bot check');
    expect(await sendOnHostClock({ host: 'other.test', caller: 'fetchBody' }, () => rig.transport(itemUrl(1, 'other.test')), { clock: rig.clock, cooldown: rig.cooldown })).toMatchObject({ sent: true });
  });

  it('a 403 marks a stored cookie stale', async () => {
    const rig = rigOf({ answer: () => ({ status: 403, body: 'no' }) });
    const markStale = jest.fn(() => true);
    const catalog = assembleCatalog({ profiles: buildProfileRegistry(rig.registry.allStores()), getRulesetForUrl: url => rig.registry.getRulesetForUrl(url), fetchSearch: async () => '', fetchSearchDetail: url => rig.transport(url), challengeCooldown: rig.cooldown, hostClock: rig.clock, cfCookieStore: { cookiesFor: () => ({ a: 'b' }), userAgentFor: () => undefined, markStale, markFresh: jest.fn() } as any });
    await catalog.catalog('mfc', 1);
    expect(markStale).toHaveBeenCalledWith(MFC, 'impersonate', 'HTTP 403 via impersonate transport');
  });

  it('a Retry-After date is read against the register\'s own clock', () => {
    const now = T0 + 60 * MIN;
    const cooldown = new ChallengeCooldown({ now: () => now });
    decidePause({ cooldown, store: { cookiesFor: () => undefined } as any }, { url: itemUrl(1), host: MFC, lane: 'impersonate', status: 429, retryAfter: new Date(now + 10 * MIN).toUTCString() });
    expect(cooldown.remaining(MFC)).toBe(10 * MIN);
  });

  it('a figure put back while the global brake is on does not spend the brake\'s slot', async () => {
    const rig = rigOf();
    rig.queue.triggerRateLimit();
    jest.spyOn(rig.clock, 'msUntilSendable').mockReturnValueOnce(500);
    rig.enqueue(itemUrl(1));
    await advance(100, 100);
    rig.cooldown.hold(MFC, 10 * MIN, 'pause: test');
    await advance(500, 100);
    rig.enqueue(itemUrl(1, 'other.test'));
    await advance(400, 100);
    expect(rig.sendsTo('other.test')).toHaveLength(1);
  });
});
