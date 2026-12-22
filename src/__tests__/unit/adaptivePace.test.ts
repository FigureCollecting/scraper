/**
 * U2: SCRAPE_ADAPTIVE_PACE, the adaptive gap for MFC figure pages, rule by rule (acceptance U2-1..U2-12,
 * U2-14). Most rules run end to end through a real ScrapeQueue, HostClock and ChallengeCooldown on jest's
 * fake clock, with a durable queue store in a temporary directory (the latch is saved there). Fake
 * transport only: no network. Each check prints the number it measured.
 */
import { CLEAN, CLOUDFLARE, MFC, MFC_STORE, OTHER_STORE, T0, MIN, advance, gapsOf, itemUrl, makeRig, type Answer, type Rig, type Send } from '../helpers/hostPauseHarness';

jest.mock('../../services/genericScraper', () => ({
  BrowserPool: { getStealthBrowser: jest.fn(), getBrowser: jest.fn(), returnBrowser: jest.fn(), getPoolSize: () => 2, getPoolCapacity: () => 3, reset: jest.fn() },
}));
jest.mock('../../services/webhookClient', () => ({
  notifyItemSuccess: async () => true, notifyItemFailed: async () => true, notifyItemSkipped: async () => true,
}));

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assembleCatalog } from '../../driver/assembleCatalog';
import { HostRateLimiter } from '../../driver/hostRateLimiter';
import { buildProfileRegistry } from '../../driver/profileRegistry';
import { DatabaseSync } from 'node:sqlite';
import { AdaptivePace, PACE, PACE_OFF, isFigurePage, paceOutcomeOf, parseAdaptivePace, startAdaptivePace } from '../../services/adaptivePace';
import { ChallengeCooldown } from '../../services/challengeCooldown';
import { observeGate } from '../../services/gateSignal';
import { HostClock, parseHostClockScope } from '../../services/hostClock';
import { hostPause } from '../../services/hostPause';
import { paceImageBytesByHost } from '../../services/images/imageBytesPacing';
import { QUEUE_DB_FILE, createMemoryQueueStore, openQueueStore, type ScrapeQueueStore } from '../../services/queueStore';

const HOUR = 60 * MIN;
const report = (what: string, value: unknown) => process.stdout.write(`[U2] ${what}: ${JSON.stringify(value)}\n`);
const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
const urlOf = (s: Send) => new URL(s.url);

const dirs: string[] = [];
const stores: ScrapeQueueStore[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adaptive-pace-'));
  dirs.push(dir);
  return dir;
}
function durableStore(dir: string): ScrapeQueueStore {
  const store = openQueueStore({ dir });
  stores.push(store);
  return store;
}

interface PaceRig {
  rig: Rig;
  pace: AdaptivePace;
  store: ScrapeQueueStore;
  lines: string[];
  warnings: string[];
  /** The pace's gap when each MFC request left, by send index. */
  gapAtSend: number[];
  catalog: ReturnType<typeof assembleCatalog>;
  image: (url: string) => Promise<unknown>;
}

interface PaceRigOptions {
  raw?: string;
  dir?: string;
  store?: ScrapeQueueStore;
  jitterMs?: number;
  answer?: (url: string, n: number) => Answer | Promise<Answer>;
  latencyMs?: number;
  startAt?: number;
  /** The hold after the process start; the rule tests run without it (0) unless they test it. */
  bootHoldMs?: number;
  releaseToken?: string;
}

function paceRig(o: PaceRigOptions = {}): PaceRig {
  process.env.SCRAPE_HOST_PAUSE = MFC;
  process.env.CATALOG_STORE_TIMEOUT_MS = '60000'; // the deployed value: list pages wait for their slot
  jest.useFakeTimers();
  jest.setSystemTime(o.startAt ?? T0);
  const store = o.store ?? durableStore(o.dir ?? tempDir());
  const gapAtSend: number[] = [];
  let pace: AdaptivePace | undefined;
  const rig = makeRig({
    specs: [MFC_STORE, OTHER_STORE],
    latencyMs: o.latencyMs ?? 400,
    store,
    answer: (url, n) => {
      if (new URL(url).hostname === MFC) gapAtSend.push(pace?.gapMs(MFC) ?? -1);
      return o.answer?.(url, n) ?? CLEAN;
    },
    clockOptions: { jitterMs: host => (host === MFC ? o.jitterMs ?? 0 : 0), seed: 20261219 },
  });
  const started = startAdaptivePace({
    raw: o.raw ?? `${MFC}=3000:30000@1`,
    clock: rig.clock,
    cooldown: rig.cooldown,
    store,
    pauseCovers: host => hostPause().covers(host),
    bootHoldMs: 'bootHoldMs' in o ? o.bootHoldMs : 0, // undefined: startAdaptivePace's default (60 min)
    ...(o.releaseToken !== undefined ? { releaseToken: o.releaseToken } : {}),
  });
  pace = started.pace;
  rig.queue.setAdaptivePace(pace);
  const catalog = assembleCatalog({
    profiles: buildProfileRegistry(rig.registry.allStores()),
    getRulesetForUrl: url => rig.registry.getRulesetForUrl(url),
    fetchSearch: async url => (await rig.transport(url)).body,
    fetchSearchDetail: url => rig.transport(url),
    challengeCooldown: rig.cooldown,
    hostClock: rig.clock,
  });
  const image = paceImageBytesByHost(async url => {
    const got = await rig.transport(url);
    if (got.status !== 200) return { ok: false, reason: 'http-status', status: got.status } as any;
    return { ok: true, bytes: Buffer.from('x'), contentType: 'image/png', status: 200, finalUrl: url, headers: {} } as any;
  }, new HostRateLimiter(() => undefined), { cooldown: rig.cooldown, hostClock: rig.clock, gate: rig.cooldown } as any);
  return { rig, pace, store, lines: started.lines, warnings: started.warnings, gapAtSend, catalog, image };
}

function stopRig(p: PaceRig | undefined): void {
  if (!p) return;
  p.rig.queue.stop();
  p.rig.queue.clear();
}

/** The most sends in any sliding window of `width` ms (half-open: a send exactly `width` later is outside). */
function maxInWindow(times: readonly number[], width: number): number {
  let best = 0;
  let lo = 0;
  for (let hi = 0; hi < times.length; hi++) {
    while (times[hi] - times[lo] >= width) lo++;
    best = Math.max(best, hi - lo + 1);
  }
  return best;
}

/**
 * A test that owns its rigs (N1: two rigs, 24-61 s of real time each). Jest does not stop a test body that ran
 * past its timeout: on the shared `live` and the shared fake clock it would go on into the next test. A run's rigs
 * are its own, and once its test is over (afterEach) every step of the old body throws before it creates a rig or
 * moves the clock, so at most the one step under way when the test ended still runs.
 */
interface OwnRun {
  rig: (o: PaceRigOptions) => PaceRig;
  /** Stops a rig and closes its store, so a new rig can open the same directory. */
  stop: (p: PaceRig) => void;
  advance: (ms: number, stepMs: number) => Promise<void>;
}
const runs: Array<{ alive: boolean; rigs: PaceRig[] }> = [];
function ownRun(): OwnRun {
  const run = { alive: true, rigs: [] as PaceRig[] };
  runs.push(run);
  const check = (): void => {
    if (!run.alive) throw new Error('this run outlived its test (it timed out): stopped before touching the next test');
  };
  return {
    rig: o => {
      check();
      const p = paceRig(o);
      run.rigs.push(p);
      return p;
    },
    stop: p => {
      stopRig(p);
      p.store.close();
      const at = stores.indexOf(p.store);
      if (at >= 0) stores.splice(at, 1);
    },
    advance: async (ms, stepMs) => {
      for (let left = ms; left > 0; left -= stepMs) {
        check();
        await jest.advanceTimersByTimeAsync(Math.min(stepMs, left));
      }
    },
  };
}
function endRuns(): void {
  for (const run of runs.splice(0)) {
    run.alive = false;
    for (const p of run.rigs) stopRig(p);
  }
}

let live: PaceRig | undefined;
beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  endRuns();
  stopRig(live);
  live = undefined;
  jest.useRealTimers();
  delete process.env.SCRAPE_HOST_PAUSE;
  delete process.env.CATALOG_STORE_TIMEOUT_MS;
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
jest.setTimeout(120_000);

describe('the switch', () => {
  it('reads host=floor:ceiling@arm; unset and off are off; a bad entry is ignored with one warning', () => {
    expect(parseAdaptivePace(undefined)).toEqual({ settings: [], warnings: [] });
    expect(parseAdaptivePace('off')).toEqual({ settings: [], warnings: [] });
    expect(parseAdaptivePace(' ')).toEqual({ settings: [], warnings: [] });
    expect(parseAdaptivePace(`WWW.${MFC.toUpperCase()}=5000:30000@1`).settings).toEqual([{ host: MFC, floorMs: 5000, ceilingMs: 30000, arm: 1 }]);
    for (const bad of [`${MFC}=fast`, `${MFC}=5000:30000`, `${MFC}=5000@1`, `${MFC}=5000:30000@x`, `${MFC}=5000:30000@-1`, `${MFC}=5000.5:30000@1`, `=5000:30000@1`, 'not a host=5000:30000@1', `${MFC}=700000:800000@1`]) {
      const read = parseAdaptivePace(bad);
      expect([bad, read.settings]).toEqual([bad, []]);
      expect(read.warnings).toHaveLength(1);
      expect(read.warnings[0]).toMatch(/^\[PACE\] WARN SCRAPE_ADAPTIVE_PACE entry .* ignored$/);
    }
    const twice = parseAdaptivePace(`${MFC}=5000:30000@1,${MFC}=3000:30000@2`);
    expect(twice.settings).toEqual([{ host: MFC, floorMs: 5000, ceilingMs: 30000, arm: 1 }]);
    expect(twice.warnings).toHaveLength(1);
  });

  it('U2-1: a floor below 3000 is raised to 3000, a ceiling is kept between 6000 and 600000 and at least the floor, each with a warning', () => {
    const low = parseAdaptivePace(`${MFC}=500:30000@1`);
    expect(low.settings).toEqual([{ host: MFC, floorMs: 3000, ceilingMs: 30000, arm: 1 }]);
    expect(low.warnings).toEqual([expect.stringMatching(/floor 500 ms is under 3000 ms: 3000 ms used/)]);
    expect(parseAdaptivePace(`${MFC}=3000:5000@1`).settings[0].ceilingMs).toBe(6000);
    expect(parseAdaptivePace(`${MFC}=3000:900000@1`).settings[0].ceilingMs).toBe(600000);
    expect(parseAdaptivePace(`${MFC}=9000:8000@1`).settings[0].ceilingMs).toBe(9000);
    for (const raw of [`${MFC}=3000:5000@1`, `${MFC}=3000:900000@1`, `${MFC}=9000:8000@1`]) expect(parseAdaptivePace(raw).warnings).toHaveLength(1);
  });

  it('stays off with a warning unless the host is on the clock, is a pause host, waits for list pages, and the store is durable', () => {
    const cooldown = new ChallengeCooldown();
    const clockOf = (scope: string) => {
      const clock = new HostClock(parseHostClockScope(scope), scope);
      clock.setFloorSource(host => (host === MFC ? 6000 : undefined));
      return clock;
    };
    const durable = durableStore(tempDir());
    const cases: Array<[string, Parameters<typeof startAdaptivePace>[0], RegExp]> = [
      ['not on the clock', { raw: `${MFC}=3000:30000@1`, clock: clockOf('other.test'), cooldown, store: durable, pauseCovers: () => true }, /not in SCRAPE_HOST_CLOCK/],
      ['not a pause host', { raw: `${MFC}=3000:30000@1`, clock: clockOf(MFC), cooldown, store: durable, pauseCovers: () => false }, /not in SCRAPE_HOST_PAUSE/],
      ['store not durable', { raw: `${MFC}=3000:30000@1`, clock: clockOf(MFC), cooldown, store: createMemoryQueueStore(), pauseCovers: () => true }, /queue store is not durable/],
    ];
    for (const [name, deps, why] of cases) {
      const started = startAdaptivePace(deps);
      report(`off when ${name}`, started.warnings);
      expect(started.pace.covers(MFC)).toBe(false);
      expect(started.warnings.join('\n')).toMatch(why);
      expect(started.pace.floorMs(MFC, itemUrl(1), 6000)).toBe(6000);
    }
    delete process.env.CATALOG_STORE_TIMEOUT_MS; // 30 s: a list page would be sent at once, not waited for
    const recorded = startAdaptivePace({ raw: `${MFC}=3000:30000@1`, clock: clockOf(MFC), cooldown, store: durable, pauseCovers: () => true });
    expect(recorded.pace.covers(MFC)).toBe(false);
    expect(recorded.warnings.join('\n')).toMatch(/list pages .* not wait/);
    process.env.CATALOG_STORE_TIMEOUT_MS = '60000';
    const on = startAdaptivePace({ raw: `${MFC}=3000:30000@1`, clock: clockOf(MFC), cooldown, store: durable, pauseCovers: () => true });
    expect(on.pace.covers(MFC)).toBe(true);
    expect(on.lines.join('\n')).toMatch(/\[PACE\] myfigurecollection\.net: figure pages paced from 6000 ms, between 3000 and 30000 ms, at most 900 sends an hour; the first 60 min and the hour after any refusal at 6000 ms or more/);
  });
});

describe('the edges of the switch and the store', () => {
  it('blank list entries are skipped; the off pace and an uncovered host change nothing', () => {
    expect(parseAdaptivePace(`, ${MFC}=5000:30000@1 ,,`)).toEqual({ settings: [{ host: MFC, floorMs: 5000, ceilingMs: 30000, arm: 1 }], warnings: [] });
    const pace = new AdaptivePace([{ host: MFC, floorMs: 3000, ceilingMs: 30000, arm: 1 }]);
    for (const p of [PACE_OFF, pace]) {
      expect(p.covers('other.test')).toBe(false);
      expect(p.isPacedFigure(itemUrl(1, 'other.test'))).toBe(false);
      expect(p.isPacedFigure('not a url')).toBe(false);
      expect(p.floorMs('other.test', itemUrl(1, 'other.test'), 1234)).toBe(1234);
      expect(p.gapMs('other.test')).toBeUndefined();
      expect(p.sendCap('other.test')).toBeUndefined();
      expect(p.view('other.test', 0, 0)).toBeUndefined();
      p.noteAnswer('other.test', '1', true, 'failure');
      p.noteWindow('other.test', 'bot-check');
      expect(p.restoreLatch({ host: 'other.test', at: 0, raw: '0' })).toBe(false);
    }
    expect(pace.gapMs(MFC)).toBe(6000); // nothing above reached MFC
    expect(paceOutcomeOf({ status: 200, ms: 100, waited: true })).toBe('failure'); // no body at all is an empty page
  });

  it('stays off when a lookup would not wait for the clock (its own budget)', () => {
    process.env.CATALOG_STORE_TIMEOUT_MS = '60000';
    const clock = new HostClock(parseHostClockScope(MFC), MFC);
    clock.setFloorSource(() => 6000);
    const store = durableStore(tempDir());
    const tight = startAdaptivePace({ raw: `${MFC}=3000:30000@1`, clock, cooldown: new ChallengeCooldown(), store, pauseCovers: () => true, budgets: [{ budgetMs: 20000, minFetchMs: 15000 }] });
    expect(tight.pace.covers(MFC)).toBe(false);
    const deployed = startAdaptivePace({ raw: `${MFC}=3000:30000@1`, clock, cooldown: new ChallengeCooldown(), store, pauseCovers: () => true, budgets: [{ budgetMs: 35000, minFetchMs: 15000 }] });
    expect(deployed.pace.covers(MFC)).toBe(true);
  });

  it('a store without latches starts unlatched; a store whose read throws starts LATCHED (fail closed, R1); a failed save still latches', () => {
    process.env.CATALOG_STORE_TIMEOUT_MS = '60000';
    const clock = new HostClock(parseHostClockScope(MFC), MFC);
    clock.setFloorSource(() => 6000);
    const bare = startAdaptivePace({ raw: `${MFC}=3000:30000@1`, clock, cooldown: new ChallengeCooldown(), store: { durable: true }, pauseCovers: () => true });
    expect(bare.pace.view(MFC, 0, 0)?.latched).toBe(false);
    const unreadable = startAdaptivePace({ raw: `${MFC}=3000:30000@1`, clock, cooldown: new ChallengeCooldown(), store: { durable: true, latches: () => { throw new Error('disk'); } }, pauseCovers: () => true });
    expect(unreadable.pace.view(MFC, 0, 0)?.latched).toBe(true);
    expect(unreadable.warnings.join('\n')).toMatch(/latched at 7000 ms since an unreadable time; release only with SCRAPE_PACE_LATCH_RELEASE=/);
    const saveFails = startAdaptivePace({ raw: `${MFC}=3000:30000@1`, clock, cooldown: new ChallengeCooldown(), store: { durable: true, latches: () => [], saveLatch: () => { throw new Error('disk'); } }, pauseCovers: () => true });
    saveFails.pace.noteWindow(MFC, 'bot-check'); // a save that throws still latches in memory
    expect(saveFails.pace.view(MFC, 0, 0)?.latched).toBe(true);
  });

  it('a corrupt saved latch row still latches (an unreadable arm holds whatever the variable says)', () => {
    process.env.CATALOG_STORE_TIMEOUT_MS = '60000';
    const dir = tempDir();
    durableStore(dir).close();
    const db = new DatabaseSync(path.join(dir, QUEUE_DB_FILE));
    db.prepare("INSERT INTO host_pace_latch (host, arm, latched_at) VALUES (?, 'x', 9e18)").run(MFC);
    db.close();
    const store = durableStore(dir);
    expect(store.latches?.()).toEqual([{ host: MFC, at: -1, raw: '9000000000000000000' }]);
    const clock = new HostClock(parseHostClockScope(MFC), MFC);
    clock.setFloorSource(() => 6000);
    const started = startAdaptivePace({ raw: `${MFC}=3000:30000@7`, clock, cooldown: new ChallengeCooldown(), store, pauseCovers: () => true });
    report('corrupt row', started.warnings);
    expect(started.pace.view(MFC, 0, 0)?.latched).toBe(true);
    expect(started.warnings.join('\n')).toMatch(/latched at 7000 ms since an unreadable time; release only with SCRAPE_PACE_LATCH_RELEASE=myfigurecollection\.net@9000000000000000000/);
  });

  it('a clean held page whose parsing fails on our side is neutral: no step down', async () => {
    let n = 0;
    live = paceRig();
    live.rig.registry.registerRuleset({ ...live.rig.registry.getRulesetForUrl(itemUrl(1))!, extractAsync: async () => { n++; throw new Error('parse fail'); } } as any);
    for (let i = 1; i <= 60; i++) live.rig.enqueue(itemUrl(i));
    await advance(7 * MIN);
    report('parser failures, pace gap', [n, live.pace.gapMs(MFC)]);
    expect(n).toBeGreaterThan(40);
    expect(live.pace.gapMs(MFC)).toBe(6000);
  });
});

describe('U2-2: which sends are figure pages', () => {
  it.each([
    [`https://${MFC}/item/123`, true],
    [`https://${MFC}/item/123/`, true],
    [`https://${MFC}/item/123?x`, true],
    [`https://${MFC}/item/123#top`, true],
    [`https://WWW.MyFigureCollection.net/item/7`, true],
    [`https://${MFC}/item/browse/top/`, false],
    [`https://${MFC}/item/browse/calendar/`, false],
    [`https://${MFC}/entry/5`, false],
    [`https://${MFC}/item/12a`, false],
    [`https://${MFC}/item/`, false],
    [`https://${MFC}/item/123/pictures`, false],
    [`https://${MFC}/?mode=browse&page=2`, false],
    ['not a url', false],
  ])('%s -> %s', (url, figure) => {
    expect(isFigurePage(url)).toBe(figure);
  });
});

describe('what an answer counts as', () => {
  it.each([
    ['clean 200, held back', { status: 200, body: CLEAN, ms: 600, waited: true }, 'success'],
    ['clean 200, not held back', { status: 200, body: CLEAN, ms: 600, waited: false }, 'neutral'],
    ['clean 200 after 8001 ms', { status: 200, body: CLEAN, ms: 8001, waited: true }, 'failure'],
    ['clean 200 after exactly 8000 ms', { status: 200, body: CLEAN, ms: 8000, waited: true }, 'success'],
    ['empty 200', { status: 200, body: ' ', ms: 300, waited: true }, 'failure'],
    ['500', { status: 500, body: 'x', ms: 300, waited: true }, 'failure'],
    ['503 empty', { status: 503, body: '', ms: 300, waited: true }, 'failure'],
    ['429', { status: 429, body: 'slow', ms: 300, waited: true }, 'failure'],
    ['404', { status: 404, body: 'gone', ms: 300, waited: true }, 'neutral'],
    ['410', { status: 410, body: '', ms: 300, waited: true }, 'neutral'],
    ['bounce to the home page', { status: 200, body: CLEAN, ms: 300, waited: true, redirectedHome: true }, 'neutral'],
    ['401', { status: 401, body: 'login', ms: 300, waited: true }, 'neutral'],
    ['timeout', { error: timeout() }, 'failure'],
    ['network error', { error: new Error('ECONNRESET') }, 'failure'],
    ['held before the send', { error: Object.assign(new Error('held'), { name: 'HostHeldError' }) }, 'neutral'],
  ] as const)('%s -> %s', (_name, answer, outcome) => {
    expect(paceOutcomeOf(answer as any)).toBe(outcome);
  });
});

describe('U2-1 and U2-2: the floor, for every caller', () => {
  it.each([0, 2000])('jitter %i ms: no two MFC sends closer than the floor (500 in the variable = 3000), and 6000 next to any non-figure send', async jitterMs => {
    live = paceRig({ raw: `${MFC}=500:30000@1`, jitterMs });
    expect(live.warnings.join('\n')).toMatch(/floor 500 ms is under 3000 ms/);
    // Queue items that are NOT figure pages ride along: a list under /item/ must keep 6000 too.
    for (let i = 1; i <= 400; i++) live.rig.enqueue(i % 40 === 0 ? `https://${MFC}/item/browse/top/?p=${i}` : itemUrl(i));
    for (let s = 0; s < 40 * 60; s++) {
      if (s % 120 === 7) void live.catalog.catalog('mfc', 1 + s).catch(() => undefined);
      if (s % 300 === 61) void live.catalog.seed('mfc', 'top').catch(() => undefined);
      if (s % 90 === 33) void live.image(`https://${MFC}/?image=${s}`).catch(() => undefined);
      await advance(1000);
    }
    const sends = live.rig.sendsTo(MFC);
    const gaps = gapsOf(sends);
    const figure = (s: Send) => /^\/item\/\d+\/?$/.test(urlOf(s).pathname); // independent of the code under test
    const nextToOther = gaps.filter((_g, i) => !figure(sends[i]) || !figure(sends[i + 1]));
    expect(sends.filter(s => urlOf(s).pathname === '/item/browse/top/').length).toBeGreaterThan(10);
    report(`jitter ${jitterMs}: sends, min gap, min gap next to a non-figure send, pace gap at the end`, [sends.length, Math.min(...gaps), Math.min(...nextToOther), live.pace.gapMs(MFC)]);
    expect(live.pace.gapMs(MFC)).toBe(3000); // the floor was reached, so it was tested
    expect(nextToOther.length).toBeGreaterThan(20);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(3000);
    if (jitterMs === 0) expect(Math.min(...gaps)).toBe(3000);
    expect(Math.min(...nextToOther)).toBeGreaterThanOrEqual(6000);
  });
});

describe('U2-3: the cap', () => {
  // Its own rig (ownRun) and 5 minutes: 17 s alone, several times that under a full suite.
  it('never more than 900 MFC sends in any sliding 60 minutes, all callers, across a clock-hour boundary', async () => {
    const run = ownRun();
    const p = run.rig({ startAt: T0 + 30 * MIN, latencyMs: 300 });
    for (let i = 1; i <= 3500; i++) p.rig.enqueue(itemUrl(i));
    for (let s = 0; s < 150 * 60; s += 2) {
      if (s % 600 === 8) void p.catalog.catalog('mfc', 1 + s).catch(() => undefined);
      if (s % 300 === 34) void p.image(`https://${MFC}/?image=${s}`).catch(() => undefined);
      await run.advance(2000, 1000);
    }
    const times = p.rig.sendsTo(MFC).map(s => s.at);
    const most = maxInWindow(times, HOUR);
    const callers = p.rig.sendsTo(MFC).filter(s => !isFigurePage(s.url)).length;
    report('MFC sends in 150 min, most in any 60 min, non-figure sends among them', [times.length, most, callers]);
    expect(most).toBe(900); // the cap bound (1200 an hour at a 3000 ms gap with no jitter)
    expect(callers).toBeGreaterThan(10);
    const view = p.rig.clock.view(Date.now()).hosts.find(h => h.host === MFC);
    expect(view?.pace?.capUsed60m).toBeLessThanOrEqual(900);
  }, 300_000);

  it('counts every caller and waits for the 900th-last send to be 60 minutes old (the clock, directly)', () => {
    const clock = new HostClock(parseHostClockScope(MFC), MFC);
    clock.setFloorSource(() => 1000);
    clock.setPace({ covers: () => true, sendCap: () => 900, view: () => undefined });
    const callers = ['queue', 'image', 'catalogListing', 'lookup'] as const;
    for (let i = 0; i < 900; i++) clock.recordSend(MFC, callers[i % 4], i * 1000);
    expect(clock.tryAcquire(MFC, 900_000, 1000)).toBe(HOUR - 900_000);
    expect(clock.msUntilSendable(MFC, 900_000, 900_000, 1000)).toBe(HOUR - 900_000);
    expect(clock.tryAcquire(MFC, HOUR, 1000)).toBe(0);
    clock.setPace(null);
    clock.recordSend(MFC, 'queue', HOUR);
    expect(clock.tryAcquire(MFC, HOUR + 1000, 1000)).toBe(0); // no pace: no cap
  });
});

describe('U2-4: one step up, slow steps down', () => {
  it('a first failure raises the gap x1.38 on that answer; 20 held successes and 5 minutes step it down x0.68: 6000, 4080, then the floor', async () => {
    let k = 0;
    live = paceRig({ answer: url => (new URL(url).hostname === MFC && k++ === 200 ? { status: 500, body: 'x' } : CLEAN) });
    for (let i = 1; i <= 300; i++) live.rig.enqueue(itemUrl(i));
    await advance(25 * MIN);
    const sends = live.rig.sendsTo(MFC);
    const gaps = gapsOf(sends);
    const at = (gap: number) => gaps.findIndex(g => g === gap);
    report('first gaps', gaps.slice(0, 24));
    // The first send waited for nothing, so 20 held successes end with send 21. Send 21 left with 6000 ms of
    // its own, and the clock keeps the larger of two neighbouring floors: 4080 shows from the gap after it.
    expect(gaps.slice(0, 21)).toEqual(Array(21).fill(6000));
    expect(gaps[21]).toBe(4080);
    const stepAt = sends[at(4080) + 1].at;
    const floorAt = sends[at(3000) + 1].at;
    report('4080 from, 3000 from (min after the step)', [stepAt, (floorAt - stepAt) / MIN]);
    expect(floorAt - stepAt).toBeGreaterThanOrEqual(PACE.minStepMs);
    // The 201st MFC answer (at the floor by then) was a 500: the very next gap is x1.38 (3000 -> 4140).
    const failed = 200;
    report('gaps around the failure', gaps.slice(failed - 2, failed + 3));
    expect(gaps[failed - 1]).toBe(3000);
    expect(gaps[failed]).toBe(4140);
  });

  it('the limiter keeps the success run while the 5 minutes have not passed, and a failure restarts them', () => {
    const limiter = new HostRateLimiter(() => ({ baseDelayMs: 6000, minDelayMs: 3000, maxDelayMs: 30000, backoffMultiplier: 1.38, recoveryDivisor: 1 / 0.68, successThreshold: 20, minStepMs: 5 * MIN }));
    for (let i = 0; i < 20; i++) limiter.recordSuccess(MFC, i * 1000);
    expect(Math.round(limiter.currentDelay(MFC))).toBe(4080);
    for (let i = 0; i < 40; i++) limiter.recordSuccess(MFC, 20_000 + i * 1000);
    expect(Math.round(limiter.currentDelay(MFC))).toBe(4080); // 40 more, but under 5 min since the step
    limiter.recordRateLimited(MFC, 4 * MIN);
    expect(Math.round(limiter.currentDelay(MFC))).toBe(5630);
    for (let i = 0; i < 20; i++) limiter.recordSuccess(MFC, 4 * MIN + 1000 + i * 1000);
    expect(Math.round(limiter.currentDelay(MFC))).toBe(5630); // the failure restarted the 5 min
    limiter.recordSuccess(MFC, 9 * MIN);
    expect(Math.round(limiter.currentDelay(MFC))).toBe(3829);
    // Without minStepMs, or without a time, nothing changes from today.
    const today = new HostRateLimiter(() => ({ baseDelayMs: 6000, minDelayMs: 3000, maxDelayMs: 30000, backoffMultiplier: 1.38, recoveryDivisor: 1 / 0.68, successThreshold: 2 }));
    today.recordSuccess(MFC, 0);
    today.recordSuccess(MFC, 1);
    today.recordSuccess(MFC);
    today.recordSuccess(MFC);
    expect(Math.round(today.currentDelay(MFC))).toBe(3000);
  });
});

describe('U2-5: three attempts, spread out', () => {
  it('a figure that always fails: the gap rises once, its 3 attempts are 10+ minutes apart with others read between, then it is given up', async () => {
    live = paceRig({ raw: `${MFC}=5000:30000@1`, answer: url => (url.endsWith('/item/3') ? { status: 500, body: 'x' } : CLEAN) });
    for (let i = 1; i <= 400; i++) live.rig.enqueue(itemUrl(i));
    await advance(40 * MIN);
    const sends = live.rig.sendsTo(MFC);
    const tries = sends.map((s, i) => [s, i] as const).filter(([s]) => s.url.endsWith('/item/3'));
    const apart = tries.slice(1).map(([s], n) => s.at - tries[n][0].at);
    const between = tries.slice(1).map(([, i], n) => i - tries[n][1] - 1);
    report('attempts, ms apart, figures read between', [tries.length, apart, between]);
    expect(tries).toHaveLength(3);
    for (const ms of apart) expect(ms).toBeGreaterThanOrEqual(PACE.retryWaitMs);
    for (const n of between) expect(n).toBeGreaterThan(50);
    // The gap in force at the failed send and at the next one: x1.38 the first time only.
    const raise = tries.map(([, i]) => live!.gapAtSend[i + 1] / live!.gapAtSend[i]);
    report('gap ratio across each failed attempt', raise.map(r => r.toFixed(3)));
    expect(raise[0]).toBeCloseTo(1.38, 2);
    expect(raise[1]).toBe(1);
    expect(raise[2]).toBe(1);
    const rows = live.rig.reports.filter(r => r.target.endsWith('/item/3'));
    expect(rows).toHaveLength(1);
    expect(rows[0].message).toMatch(/gave up after 3 attempts/);
    expect(live.pace.view(MFC, Date.now(), 0)?.pauses60m).toBe(0);
  });

  it('a failed figure waits only itself: with nothing else queued the queue sends it when its 10 minutes are up', async () => {
    let k = 0;
    live = paceRig({ answer: url => (new URL(url).hostname === MFC && k++ === 0 ? timeout() : CLEAN) });
    live.rig.enqueue(itemUrl(1));
    await advance(9 * MIN);
    expect(live.rig.sendsTo(MFC)).toHaveLength(1);
    // Two items: the first restarts the loop, the second is the one a 10 minute timer would hold (U1's P4).
    live.rig.enqueue(itemUrl(1, 'other.test'));
    live.rig.enqueue(itemUrl(2, 'other.test'));
    await advance(10_000);
    expect(live.rig.sendsTo('other.test')).toHaveLength(2); // the wait does not hold other stores
    await advance(70_000);
    const sends = live.rig.sendsTo(MFC);
    report('second attempt after (ms)', sends[1].at - sends[0].at);
    expect(sends).toHaveLength(2);
    expect(sends[1].at - sends[0].at).toBeGreaterThanOrEqual(PACE.retryWaitMs);
    expect(sends[1].at - sends[0].at).toBeLessThan(PACE.retryWaitMs + 6000);
  });
});

describe('U2-7 and U2-8: the pause ladder', () => {
  it('U2-7: on timeouts the pauses are 1, 5 and 30 minutes in that order, and no figure is failed by a pause', async () => {
    live = paceRig({ answer: url => (new URL(url).hostname === MFC ? timeout() : CLEAN) });
    for (let i = 1; i <= 60; i++) live.rig.enqueue(itemUrl(i));
    await advance(60 * MIN, 2000);
    const pauses = (console.warn as jest.Mock).mock.calls.map(c => String(c[0])).filter(l => l.includes('paused myfigurecollection.net')).map(l => Number(/for (\d+) s/.exec(l)![1]));
    report('pause lengths (s)', pauses);
    expect(pauses.slice(0, 3)).toEqual([60, 300, 1800]);
    for (const row of live.rig.reports) expect(row.message).toMatch(/gave up after 3 attempts/);
    expect(live.rig.reports.some(r => /cooldown/.test(r.reasonClass))).toBe(false);
  });

  it('the ladder needs 3 different figures: 2 failing figures, retried within 20 answers, never pause the host', async () => {
    // Timeouts, not 5xx: 5 gate failures in a row would open U1's stop, which is not the ladder.
    live = paceRig({ answer: url => (new URL(url).hostname === MFC ? timeout() : CLEAN) });
    live.rig.enqueue(itemUrl(1));
    live.rig.enqueue(itemUrl(2));
    await advance(40 * MIN, 2000);
    const sends = live.rig.sendsTo(MFC);
    report('2 failing figures: sends, pauses', [sends.map(s => urlOf(s).pathname), live.pace.view(MFC, Date.now(), 0)?.pauses60m]);
    expect(sends).toHaveLength(6); // 3 attempts each; 4 of them, 2 figures, within the last 20 answers
    expect((console.warn as jest.Mock).mock.calls.some(c => /paused myfigurecollection/.test(String(c[0])))).toBe(false);
  });

  it('the first pause comes with the 3rd different failing figure, and after any pause the gap is max(gap x1.38, 6000)', async () => {
    live = paceRig({ answer: url => (/\/item\/(5|9|13)$/.test(url) ? timeout() : CLEAN) });
    for (let i = 1; i <= 40; i++) live.rig.enqueue(itemUrl(i));
    await advance(5 * MIN, 1000);
    const warns = (console.warn as jest.Mock).mock.calls.map(c => String(c[0]));
    report('pauses', warns.filter(l => l.includes('paused')));
    expect(warns.filter(l => /paused myfigurecollection\.net for 60 s \(pause: adaptive pace, 3 figures/.test(l))).toHaveLength(1);
    let t = 0;
    const pace = new AdaptivePace([{ host: MFC, floorMs: 3000, ceilingMs: 30000, arm: 1 }], { now: () => t });
    pace.noteWindow(MFC, 'pause');
    expect(pace.gapMs(MFC)).toBe(8280); // 6000 x1.38
    t = PACE.minStepMs;
    for (let i = 0; i < 25; i++) pace.noteAnswer(MFC, String(i), true, 'success'); // one step: 8280 x0.68 = 5630
    expect(pace.gapMs(MFC)).toBe(5630);
    const later = new AdaptivePace([{ host: MFC, floorMs: 3000, ceilingMs: 30000, arm: 1 }], { now: () => t });
    for (let i = 0; i < 20; i++) later.noteAnswer(MFC, String(i), true, 'success');
    expect(later.gapMs(MFC)).toBe(4080);
    later.noteWindow(MFC, 'stop');
    expect(later.gapMs(MFC)).toBe(6000); // 4080 x1.38 = 5630, raised to 6000
  });

  it('a long MFC wait (a 30 s gap) does not hold another store\'s new item behind the queue\'s timer', async () => {
    live = paceRig({ raw: `${MFC}=30000:30000@1` });
    for (let i = 1; i <= 5; i++) live.rig.enqueue(itemUrl(i));
    await advance(40_000);
    expect(live.rig.sendsTo(MFC)).toHaveLength(2);
    const before = live.rig.sendsTo(MFC)[1].at;
    await advance(3000);
    // Two items: the first restarts the loop, the second is the one a 30 s timer would hold (U1's P4).
    live.rig.enqueue(itemUrl(1, 'other.test'));
    live.rig.enqueue(itemUrl(2, 'other.test'));
    const enqueuedAt = Date.now() - T0;
    await advance(10_000, 250);
    const other = live.rig.sendsTo('other.test');
    report('other store: waits after the enqueue (ms), MFC gap', [other.map(s => s.at - enqueuedAt), before]);
    expect(other).toHaveLength(2);
    expect(other[1].at - enqueuedAt).toBeLessThanOrEqual(1000 + 5000);
  });

  it('U2-8: a 60 minute outage (every answer 503) costs at most 10 sends, and a 5xx stop does not latch', async () => {
    const outage = { from: 10 * MIN, to: 70 * MIN };
    live = paceRig({ answer: () => {
      const t = Date.now() - T0;
      return t >= outage.from && t < outage.to ? { status: 503, body: '' } : CLEAN;
    } });
    for (let i = 1; i <= 2000; i++) live.rig.enqueue(itemUrl(i));
    await advance(80 * MIN, 2000);
    const inOutage = live.rig.sendsTo(MFC).filter(s => s.at >= outage.from && s.at < outage.to);
    report('MFC sends during the outage', inOutage.map(s => Math.round((s.at - outage.from) / 1000)));
    expect(inOutage.length).toBeLessThanOrEqual(10);
    expect(inOutage.length).toBeGreaterThanOrEqual(3);
    expect(live.pace.view(MFC, Date.now(), 0)?.latched).toBe(false);
  });
});

describe('U2-9: a bot check latches 7000 ms until re-armed', () => {
  const gapsAfter = (sends: readonly Send[], from: number) => gapsOf(sends.filter(s => s.at >= from));

  it('a bot check on a figure page: no send for 30 minutes, then every MFC gap at least 7000, also after a restart', async () => {
    const dir = tempDir();
    let k = 0;
    live = paceRig({ dir, answer: url => (new URL(url).hostname === MFC && k++ === 80 ? { status: 200, body: CLOUDFLARE } : CLEAN) });
    for (let i = 1; i <= 1000; i++) live.rig.enqueue(itemUrl(i));
    for (let s = 0; s < 60 * 60; s += 2) {
      if (s % 300 === 7) void live.catalog.catalog('mfc', 1 + s).catch(() => undefined);
      await advance(2000, 1000);
    }
    const sends = live.rig.sendsTo(MFC);
    const checkAt = sends[80].at;
    const next = sends[81].at;
    const after = gapsAfter(sends, next);
    report('gap before the bot check, wait after it (min), sends after, min gap after', [gapsOf(sends)[78], (next - checkAt) / MIN, after.length + 1, Math.min(...after)]);
    expect(gapsOf(sends)[78]).toBeLessThan(6000);
    expect(next - checkAt).toBeGreaterThanOrEqual(30 * MIN);
    expect(after.length).toBeGreaterThan(50);
    expect(Math.min(...after)).toBeGreaterThanOrEqual(7000);
    expect(live.pace.view(MFC, Date.now(), 0)).toMatchObject({ latched: true });
    stopRig(live);
    live.store.close();
    stores.splice(stores.indexOf(live.store), 1);

    live = paceRig({ dir, raw: `${MFC}=4000:30000@1` }); // only the floor changed: still latched
    expect(live.warnings.join('\n')).toMatch(/latched at 7000 ms since .*; release only with SCRAPE_PACE_LATCH_RELEASE=myfigurecollection\.net@\d+/);
    for (let i = 1; i <= 200; i++) live.rig.enqueue(itemUrl(i));
    await advance(20 * MIN, 2000);
    const restarted = gapsOf(live.rig.sendsTo(MFC));
    report('after a restart with only the floor changed: sends, min gap', [restarted.length + 1, Math.min(...restarted)]);
    expect(Math.min(...restarted)).toBeGreaterThanOrEqual(7000);
    stopRig(live);
    live.store.close();
    stores.splice(stores.indexOf(live.store), 1);

    live = paceRig({ dir, raw: `${MFC}=4000:30000@2` }); // a new arm (the old re-arm): still latched (R2, L1)
    expect(live.pace.view(MFC, Date.now(), 0)).toMatchObject({ latched: true });
    const token = `${MFC}@${live.store.latches?.()[0].raw}`;
    stopRig(live);
    live.store.close();
    stores.splice(stores.indexOf(live.store), 1);

    live = paceRig({ dir, raw: `${MFC}=4000:30000@2`, releaseToken: token }); // the operator's exact token
    expect(live.pace.view(MFC, Date.now(), 0)).toMatchObject({ latched: false, latchedAt: null, gapMs: 6000 });
    for (let i = 1; i <= 200; i++) live.rig.enqueue(itemUrl(i));
    await advance(20 * MIN, 2000);
    const rearmed = gapsOf(live.rig.sendsTo(MFC));
    report('re-armed: first gaps, min gap', [rearmed.slice(0, 3), Math.min(...rearmed)]);
    expect(rearmed[0]).toBe(6000);
    expect(Math.min(...rearmed)).toBe(4000);
  });

  it.each([
    ['a list page with a Cloudflare body', (p: PaceRig) => p.catalog.catalog('mfc', 1), `/?mode=browse`, { status: 403, body: CLOUDFLARE }],
    ['a list page answering a plain 403', (p: PaceRig) => p.catalog.catalog('mfc', 1), `/?mode=browse`, { status: 403, body: 'no' }],
  ] as const)('%s latches every MFC caller', async (_name, call, path, answer) => {
    live = paceRig({ answer: url => (url.includes(path) ? answer : CLEAN) });
    const done = call(live).catch(() => undefined);
    await advance(30_000);
    await done;
    expect(live.pace.view(MFC, Date.now(), 0)?.latched).toBe(true);
    expect(live.pace.floorMs(MFC, itemUrl(5), 6000)).toBe(PACE.latchedGapMs);
    expect(live.pace.floorMs(MFC, undefined, 6000)).toBe(PACE.latchedGapMs);
    expect(live.rig.queue.storeHostFloorMs(MFC)).toBe(PACE.latchedGapMs);
    expect((console.warn as jest.Mock).mock.calls.filter(c => String(c[0]).startsWith('[PACE] myfigurecollection.net latched')).length).toBe(1);
  });

  it('a lookup answer with cf-mitigated: challenge latches (the lookup lane decides through observeGate)', () => {
    live = paceRig();
    observeGate({ cooldown: live.rig.cooldown, store: { cookiesFor: () => undefined } as any }, { url: `https://${MFC}/search?q=x`, host: MFC, lane: 'impersonate', status: 200, body: CLEAN, mitigated: 'challenge' });
    expect(live.pace.view(MFC, Date.now(), 0)?.latched).toBe(true);
  });

  it('a 5xx stop, a pause and a bot check on another host do not latch', () => {
    live = paceRig();
    for (let i = 0; i < 6; i++) live.rig.cooldown.recordGateFailure(MFC, 'HTTP 503');
    live.rig.cooldown.pauseFor429(MFC, 60_000, 'pause: HTTP 429');
    live.rig.cooldown.open('other.test', 'challenge page', 'http');
    expect(live.rig.cooldown.isStopped(MFC)).toBe(true);
    expect(live.pace.view(MFC, Date.now(), 0)?.latched).toBe(false);
  });
});

describe('F4 ruling: a 429 from any caller is a failure of the host', () => {
  it('an image 429 on the main host raises the gap as one failure, then the pause raises it again', async () => {
    live = paceRig({ raw: `${MFC}=10000:60000@1`, answer: url => (url.includes('?image=') ? { status: 429, body: 'slow' } : CLEAN) });
    expect(live.pace.gapMs(MFC)).toBe(10000);
    const done = live.image(`https://${MFC}/?image=1`).catch(() => undefined);
    await advance(2000);
    await done;
    report('gap after an image 429 at 10000', live.pace.gapMs(MFC));
    expect(live.pace.gapMs(MFC)).toBe(19044); // 10000 x1.38 (the failure) x1.38 (the pause)
  });

  it('a list page 429 counts the same way', async () => {
    live = paceRig({ raw: `${MFC}=10000:60000@1`, answer: url => (url.includes('mode=browse') ? { status: 429, body: 'slow' } : CLEAN) });
    const done = live.catalog.catalog('mfc', 1).catch(() => undefined);
    await advance(30_000);
    await done;
    expect(live.pace.gapMs(MFC)).toBe(19044);
  });

  it('a figure 429 still counts once: its own first failure, then the pause (no second failure from the same answer)', async () => {
    live = paceRig({ raw: `${MFC}=10000:60000@1`, answer: url => (url.endsWith('/item/1') ? { status: 429, body: 'slow' } : CLEAN) });
    live.rig.enqueue(itemUrl(1));
    await advance(5000);
    expect(live.rig.sendsTo(MFC)).toHaveLength(1);
    report('gap after a figure 429 at 10000', live.pace.gapMs(MFC));
    expect(live.pace.gapMs(MFC)).toBe(19044);
  });
});

describe('R1 rulings: the hold, the boot hold, fail closed, S1, S2, S4, X02', () => {
  const figureGaps = (sends: readonly Send[]) => gapsOf(sends.filter(s => /^\/item\/\d+\/?$/.test(urlOf(s).pathname)));

  it('B1 HOLD: after a refusal from any caller, 60 minutes at develop\'s 6000 or more; each refusal restarts it; then it steps down again', async () => {
    let refuseAt = -1;
    live = paceRig({ answer: url => (url.includes('?image=') && Date.now() - T0 >= refuseAt && refuseAt >= 0 ? { status: 429, body: 'slow' } : CLEAN) });
    for (let i = 1; i <= 2500; i++) live.rig.enqueue(itemUrl(i));
    await advance(15 * MIN, 10_000);
    expect(live.pace.gapMs(MFC)).toBe(3000);
    refuseAt = Date.now() - T0;
    void live.image(`https://${MFC}/?image=1`).catch(() => undefined);
    await advance(15_000, 500); // the image waits for its clock slot, then meets the 429
    refuseAt = -1;
    const at1 = Date.now() - T0;
    await advance(30 * MIN, 10_000);
    refuseAt = Date.now() - T0; // a second refusal 30 min in restarts the hour
    void live.image(`https://${MFC}/?image=2`).catch(() => undefined);
    await advance(15_000, 500);
    refuseAt = -1;
    const at2 = Date.now() - T0;
    await advance(75 * MIN, 10_000);
    const sends = live.rig.sendsTo(MFC);
    const held = figureGaps(sends.filter(s => s.at > at1 + 61_000 && s.at < at2 + 60 * MIN));
    const after = figureGaps(sends.filter(s => s.at > at2 + 60 * MIN));
    report('hold: figure gaps during (min), after (min)', [Math.min(...held), Math.min(...after)]);
    expect(held.length).toBeGreaterThan(300);
    expect(Math.min(...held)).toBeGreaterThanOrEqual(6000);
    expect(Math.min(...after)).toBeLessThan(6000); // after a clean hour it steps down again
  });

  it('B1 HOLD: a 403 page (a bot check), and a parser error naming Cloudflare, each start the hold', async () => {
    live = paceRig();
    live.rig.registry.registerRuleset({ ...live.rig.registry.getRulesetForUrl(itemUrl(1))!, extractAsync: async (_h: string, url: string) => {
      if (url.endsWith('/item/9999')) throw new Error('[EXTRACT] Cloudflare markup, no record');
      return { source: { site: 'mfc', itemId: new URL(url).pathname, url, extractedAt: '', rulesetVersion: '1' }, fields: { name: 'x' }, warnings: [] };
    } } as any);
    for (let i = 1; i <= 400; i++) live.rig.enqueue(itemUrl(i));
    await advance(12 * MIN, 2000);
    expect(live.pace.gapMs(MFC)).toBe(3000);
    const t = new AdaptivePace([{ host: MFC, floorMs: 3000, ceilingMs: 30000, arm: 1 }], { now: () => 0 });
    t.noteWindow(MFC, 'bot-check');
    expect(t.view(MFC, 0, 0)?.heldMs).toBe(PACE.holdMs);
    live.rig.enqueue(itemUrl(9999), { priority: 'HOT' });
    await advance(MIN, 2000);
    const refusedAt = live.rig.sendsTo(MFC).find(s => s.url.endsWith('/item/9999'))!.at;
    await advance(5 * MIN, 2000);
    const after = figureGaps(live.rig.sendsTo(MFC).filter(s => s.at > refusedAt + 1000));
    report('parser Cloudflare at the floor: held ms, min figure gap after', [live.pace.view(MFC, Date.now(), 0)?.heldMs, Math.min(...after)]);
    expect(live.pace.view(MFC, Date.now(), 0)?.heldMs).toBeGreaterThan(PACE.holdMs - 7 * MIN);
    expect(after.length).toBeGreaterThan(30);
    expect(Math.min(...after)).toBeGreaterThanOrEqual(6000);
  });

  // Its own rigs (ownRun) and 5 minutes: 21 s alone, several times that under a full suite.
  it('B2 BOOT: the start counts as a refusal: 60 minutes at 6000, and no sliding 60 minutes over 900 across a restart', async () => {
    const run = ownRun();
    const dir = tempDir();
    const before = run.rig({ dir, latencyMs: 300, bootHoldMs: undefined as any });
    expect(before.pace.view(MFC, Date.now(), 0)?.heldMs).toBe(PACE.holdMs);
    for (let i = 1; i <= 3000; i++) before.rig.enqueue(itemUrl(i));
    await run.advance(75 * MIN, 2000);
    const first = before.rig.sendsTo(MFC);
    const bootGaps = figureGaps(first.filter(s => s.at < 60 * MIN));
    report('boot hold: min figure gap in the first hour, after', [Math.min(...bootGaps), Math.min(...figureGaps(first.filter(s => s.at > 62 * MIN)))]);
    expect(Math.min(...bootGaps)).toBeGreaterThanOrEqual(6000);
    run.stop(before);
    const after = run.rig({ dir, latencyMs: 300, startAt: T0 + 75 * MIN, bootHoldMs: undefined as any });
    for (let i = 5001; i <= 8000; i++) after.rig.enqueue(itemUrl(i));
    await run.advance(30 * MIN, 2000);
    const all = [...first, ...after.rig.sendsTo(MFC)].map(s => s.at).sort((a, b) => a - b);
    report('restart: most in any 60 min across it', maxInWindow(all, HOUR));
    expect(maxInWindow(all, HOUR)).toBeLessThanOrEqual(900);
  }, 300_000);

  it('B3 FAIL CLOSED: a far-future, negative, text or NaN latch time latches and never throws; a start that throws inside still latches', () => {
    process.env.CATALOG_STORE_TIMEOUT_MS = '60000';
    const clockOf = () => { const c = new HostClock(parseHostClockScope(MFC), MFC); c.setFloorSource(() => 6000); return c; };
    for (const at of ['9000000000000000', '9007199254740991', '-5', "'x'", "'NaN'", '1.5']) {
      const dir = tempDir();
      durableStore(dir).close();
      const db = new DatabaseSync(path.join(dir, QUEUE_DB_FILE));
      db.prepare(`INSERT INTO host_pace_latch (host, arm, latched_at) VALUES (?, 2, ${at})`).run(MFC);
      db.close();
      const started = startAdaptivePace({ raw: `${MFC}=3000:30000@7`, clock: clockOf(), cooldown: new ChallengeCooldown(), store: durableStore(dir), pauseCovers: () => true });
      expect([at, started.pace.view(MFC, 0, 0)?.latched]).toEqual([at, true]);
      // Read as unreadable by the store itself, not by the start failing on it (no "failed to start").
      expect([at, started.warnings.join('\n')]).toEqual([at, expect.stringMatching(/since an unreadable time; release only/)]);
      expect(started.warnings.join('\n')).not.toMatch(/failed to start/);
    }
    const throwing = clockOf();
    throwing.setPace = () => { throw new Error('injected'); };
    for (const latches of [() => [{ host: MFC, at: 0, raw: '0' }], () => { throw new Error('disk'); }]) {
      const started = startAdaptivePace({ raw: `${MFC}=3000:30000@1`, clock: throwing, cooldown: new ChallengeCooldown(), store: { durable: true, latches } as any, pauseCovers: () => true });
      expect(started.pace.floorMs(MFC, itemUrl(1), 6000)).toBe(PACE.latchedGapMs);
      expect(started.warnings.join('\n')).toMatch(/failed to start.*latched/);
    }
    const clean = startAdaptivePace({ raw: `${MFC}=3000:30000@1`, clock: throwing, cooldown: new ChallengeCooldown(), store: { durable: true, latches: () => [] } as any, pauseCovers: () => true });
    expect(clean.pace.floorMs(MFC, itemUrl(1), 6000)).toBe(6000); // no latch: develop
  });

  it.each([['catalog 41500', { CATALOG_STORE_TIMEOUT_MS: '41500' }, []], ['lookup 26500', { CATALOG_STORE_TIMEOUT_MS: '60000' }, [{ budgetMs: 26500, minFetchMs: 15000 }]]] as const)(
    'S1: %s with the deployed jitter would not wait at the latched 7000: the pace stays off', (_n, env, budgets) => {
      process.env.CATALOG_STORE_TIMEOUT_MS = env.CATALOG_STORE_TIMEOUT_MS;
      const clock = new HostClock(parseHostClockScope(MFC), MFC, { jitterMs: () => 2000 });
      clock.setFloorSource(() => 6000);
      const started = startAdaptivePace({ raw: `${MFC}=3000:30000@1`, clock, cooldown: new ChallengeCooldown(), store: durableStore(tempDir()), pauseCovers: () => true, budgets: [...budgets] });
      expect(started.pace.covers(MFC)).toBe(false);
    });

  it('S2: a bot check with the pace off is saved, and the pace honours it when it switches on', () => {
    process.env.CATALOG_STORE_TIMEOUT_MS = '60000';
    const clock = new HostClock(parseHostClockScope(MFC), MFC);
    clock.setFloorSource(() => 6000);
    const store = durableStore(tempDir());
    const cooldown = new ChallengeCooldown();
    for (const raw of [undefined, `${MFC}=fast`]) {
      const off = startAdaptivePace({ raw, clock, cooldown, store, pauseCovers: () => true });
      expect(off.pace.covers(MFC)).toBe(false);
    }
    cooldown.open(MFC, 'challenge page', 'impersonate');
    expect(store.latches?.()).toEqual([expect.objectContaining({ host: MFC })]);
    const on = startAdaptivePace({ raw: `${MFC}=3000:30000@1`, clock, cooldown: new ChallengeCooldown(), store, pauseCovers: () => true });
    expect(on.pace.view(MFC, 0, 0)?.latched).toBe(true);
  });

  it('S4: a clock set back cannot skip the idle reset (elapsed time is monotonic)', async () => {
    live = paceRig();
    for (let i = 1; i <= 300; i++) live.rig.enqueue(itemUrl(i));
    await advance(20 * MIN);
    expect(live.pace.gapMs(MFC)).toBe(3000);
    live.rig.queue.clear();
    jest.setSystemTime(Date.now() - HOUR); // the wall clock goes back an hour
    await advance(16 * MIN);
    report('gap after 16 idle minutes with the clock set back', live.pace.gapMs(MFC));
    expect(live.pace.gapMs(MFC)).toBe(6000);
  });

  it('guards: an uncovered host is ignored; the off-pace recorder saves only bot checks of listed hosts and survives a failing store', () => {
    process.env.CATALOG_STORE_TIMEOUT_MS = '60000';
    const pace = new AdaptivePace([{ host: MFC, floorMs: 3000, ceilingMs: 30000, arm: 1 }], { now: () => 0 });
    pace.noteSend('other.test');
    pace.noteRefusal('other.test');
    expect(pace.view(MFC, 0, 0)?.heldMs).toBe(0);
    const clock = new HostClock(parseHostClockScope(MFC), MFC);
    clock.setFloorSource(() => 6000);
    const saved: unknown[] = [];
    const cooldown = new ChallengeCooldown();
    startAdaptivePace({ raw: undefined, clock, cooldown, store: { durable: true, latches: () => [], saveLatch: (...a: unknown[]) => { saved.push(a); } }, pauseCovers: h => h === MFC });
    cooldown.pauseFor429(MFC, 60_000, 'pause: HTTP 429'); // a pause, not a bot check
    cooldown.open('other.test', 'challenge page', 'http'); // a host not listed
    expect(saved).toEqual([]);
    const failing = new ChallengeCooldown();
    startAdaptivePace({ raw: `${MFC}=3000:30000@4`, clock: new HostClock(parseHostClockScope('x.test'), 'x.test'), cooldown: failing, store: { durable: true, saveLatch: () => { throw new Error('disk'); } }, pauseCovers: () => true });
    expect(() => failing.open(MFC, 'challenge page', 'http')).not.toThrow();
  });

  it('X02: a pooled pick never takes a figure still in its 10-minute wait', async () => {
    let k = 0;
    live = paceRig({ answer: url => (url.endsWith('/item/1') && k++ === 0 ? timeout() : CLEAN) });
    // A pick that takes the failed figure whenever it is offered.
    const pick = (_h: string, _k: string, candidates: unknown[]) => Math.max(0, candidates.findIndex(c => JSON.stringify(c).includes('/item/1"')));
    live.rig.queue.setPoolDispatch({ modeFor: () => 'pool', pick, forget: () => undefined, forgetAll: () => undefined } as any);
    for (let i = 1; i <= 3; i++) live.rig.enqueue(itemUrl(i), { priority: 'WARM' });
    await advance(20_000, 1000);
    for (let i = 4; i <= 40; i++) live.rig.enqueue(itemUrl(i), { priority: 'WARM' });
    await advance(5 * MIN, 1000);
    const ones = live.rig.sendsTo(MFC).filter(s => s.url.endsWith('/item/1'));
    report('pooled: sends of the failed figure (ms)', ones.map(s => s.at));
    expect(ones).toHaveLength(1);
  });
});

describe('R2 (L1): the latch has no arm; only an exact operator token releases it', () => {
  const clockOf = () => { const c = new HostClock(parseHostClockScope(MFC), MFC); c.setFloorSource(() => 6000); return c; };
  /** The stored latch time as text, read straight from the file (what the operator copies into the token). */
  const storedAt = (dir: string): string[] => {
    const db = new DatabaseSync(path.join(dir, QUEUE_DB_FILE));
    const rows = db.prepare('SELECT CAST(latched_at AS TEXT) AS t FROM host_pace_latch').all() as Array<{ t: string }>;
    db.close();
    return rows.map(r => r.t);
  };
  const start = (raw: string | undefined, dir: string, cooldown = new ChallengeCooldown(), releaseToken?: string) =>
    startAdaptivePace({ raw, clock: clockOf(), cooldown, store: durableStore(dir), pauseCovers: () => true, ...(releaseToken !== undefined ? { releaseToken } : {}) } as any);

  beforeEach(() => { process.env.CATALOG_STORE_TIMEOUT_MS = '60000'; });

  it('C3: @2 in force, the variable unset (the undo), a bot check, then @2 again: LATCHED', () => {
    const dir = tempDir();
    const a = start(`${MFC}=3000:30000@2`, dir);
    expect(a.pace.view(MFC, 0, 0)?.latched).toBe(false);
    const cooldown = new ChallengeCooldown();
    start(undefined, dir, cooldown);
    cooldown.open(MFC, 'challenge page', 'impersonate');
    const b = start(`${MFC}=3000:30000@2`, dir);
    expect(b.pace.view(MFC, 0, 0)?.latched).toBe(true);
    expect(b.pace.floorMs(MFC, itemUrl(1), 6000)).toBe(PACE.latchedGapMs);
  });

  it('C4: an invalid edit naming @2 while the bot check happens, then fixed: LATCHED', () => {
    const dir = tempDir();
    const cooldown = new ChallengeCooldown();
    start(`${MFC}=3000:30s@2`, dir, cooldown);
    cooldown.open(MFC, 'challenge page', 'impersonate');
    expect(start(`${MFC}=3000:30000@2`, dir).pace.view(MFC, 0, 0)?.latched).toBe(true);
  });

  it('a latch holds at 7000 whatever the variable says: another arm, unset, off, invalid', () => {
    const dir = tempDir();
    const cooldown = new ChallengeCooldown();
    start(`${MFC}=3000:30000@1`, dir, cooldown);
    cooldown.open(MFC, 'challenge page', 'impersonate');
    for (const raw of [`${MFC}=3000:30000@2`, `${MFC}=3000:30000@9`, undefined, 'off', `${MFC}=fast`]) {
      const s = start(raw, dir);
      expect([raw, s.pace.floorMs(MFC, itemUrl(1), 6000), s.pace.floorMs(MFC, undefined, 6000)]).toEqual([raw, PACE.latchedGapMs, PACE.latchedGapMs]);
    }
  });

  it('only the exact token releases; a typo, a partial, another host or an older latch\'s token does not', () => {
    const dir = tempDir();
    const cooldown = new ChallengeCooldown();
    start(`${MFC}=3000:30000@1`, dir, cooldown);
    jest.useFakeTimers();
    jest.setSystemTime(T0);
    cooldown.open(MFC, 'challenge page', 'impersonate');
    const [first] = storedAt(dir);
    expect(first).toBe(String(T0));
    for (const token of ['', `${MFC}`, `${MFC}@`, `${MFC}@${first}0`, `${MFC}@${Number(first) + 1}`, `other.test@${first}`, ` ${MFC}@${first.slice(0, -1)}`,
      // Whitespace inside or around the time is not trimmed away (Z02).
      `${MFC}@${first} `, `${MFC}@ ${first}`, `${MFC}@${first}\n`, `${MFC}@${first.slice(0, 4)} ${first.slice(4)}`]) {
      const s = start(`${MFC}=3000:30000@1`, dir, new ChallengeCooldown(), token);
      expect([token, s.pace.view(MFC, 0, 0)?.latched]).toEqual([token, true]);
    }
    const typo = start(`${MFC}=3000:30000@1`, dir, new ChallengeCooldown(), `${MFC}@${Number(first) - 1}`);
    expect(typo.warnings.join('\n')).toMatch(/SCRAPE_PACE_LATCH_RELEASE matches no saved latch; nothing released/);
    // The store itself removes only the exact stored text: a time 1 ms off, or the same time for another host, stays.
    const direct = durableStore(dir);
    expect([direct.releaseLatch?.(MFC, String(Number(first) - 1)), direct.releaseLatch?.(MFC, String(Number(first) + 1)), direct.releaseLatch?.('other.test', first)]).toEqual([false, false, false]);
    expect(storedAt(dir)).toEqual([first]);
    // A newer bot check: the token for the first latch no longer matches.
    jest.setSystemTime(T0 + MIN);
    cooldown.open(MFC, 'challenge page', 'impersonate');
    expect(start(`${MFC}=3000:30000@1`, dir, new ChallengeCooldown(), `${MFC}@${first}`).pace.view(MFC, 0, 0)?.latched).toBe(true);
    const [second] = storedAt(dir);
    const released = start(`${MFC}=3000:30000@1`, dir, new ChallengeCooldown(), `${MFC.toUpperCase()}@${second}`);
    expect(released.pace.view(MFC, 0, 0)?.latched).toBe(false);
    expect(released.lines.join('\n')).toMatch(new RegExp(`latch on ${MFC.replace(/\./g, '\\.')} released \\(latched at ${second}\\)`));
    expect(storedAt(dir)).toEqual([]);
    expect(start(`${MFC}=3000:30000@1`, dir).pace.view(MFC, 0, 0)?.latched).toBe(false); // stays released after the token is gone
  });

  it('with the pace on, a bot check on another pause host is still saved, and that host starts latched next time', () => {
    const dir = tempDir();
    const cooldown = new ChallengeCooldown();
    start(`${MFC}=3000:30000@1`, dir, cooldown);
    cooldown.open('other.test', 'challenge page', 'impersonate');
    cooldown.open('other.test', 'stop', 'impersonate'); // a 'stop' is no bot check: no second row
    expect(durableStore(dir).latches?.().map(l => l.host)).toEqual(['other.test']);
    const next = start(`${MFC}=3000:30000@1`, dir);
    expect([next.pace.view(MFC, 0, 0)?.latched, next.pace.floorMs('other.test', undefined, 1000)]).toEqual([false, PACE.latchedGapMs]);
  });

  it('a corrupt row latches with every variable, and is released only by a token naming its stored text exactly', () => {
    const dir = tempDir();
    durableStore(dir).close();
    const db = new DatabaseSync(path.join(dir, QUEUE_DB_FILE));
    db.prepare("INSERT INTO host_pace_latch (host, arm, latched_at) VALUES (?, 'x', 'junk')").run(MFC);
    db.close();
    for (const raw of [`${MFC}=3000:30000@1`, undefined]) expect(start(raw, dir).pace.floorMs(MFC, itemUrl(1), 6000)).toBe(PACE.latchedGapMs);
    expect(start(`${MFC}=3000:30000@1`, dir, new ChallengeCooldown(), `${MFC}@-1`).pace.view(MFC, 0, 0)?.latched).toBe(true);
    expect(start(`${MFC}=3000:30000@1`, dir, new ChallengeCooldown(), `${MFC}@junk`).pace.view(MFC, 0, 0)?.latched).toBe(false);
  });

  // Each case owns its rigs (ownRun), and has 5 minutes: under a full suite one took over 120 s.
  it.each([[0, 100], [1000, 100], [3000, 100], [10_000, 100], [0, 85], [0, 75]])('N1: restart %i ms after a stop at %i min: the busiest 60 minutes stay at or under 900', async (delay, atMin) => {
    const run = ownRun();
    const dir = tempDir();
    const before = run.rig({ dir, latencyMs: 300, bootHoldMs: undefined as any });
    for (let i = 1; i <= 4000; i++) before.rig.enqueue(itemUrl(i));
    await run.advance(atMin * MIN, 2000);
    const first = before.rig.sendsTo(MFC).map(s => s.at);
    run.stop(before);
    const after = run.rig({ dir, latencyMs: 300, startAt: T0 + atMin * MIN + delay, bootHoldMs: undefined as any });
    for (let i = 5001; i <= 9000; i++) after.rig.enqueue(itemUrl(i));
    await run.advance(70 * MIN, 2000);
    const second = after.rig.sendsTo(MFC).map(s => s.at);
    const all = [...first, ...second].sort((a, b) => a - b);
    report(`N1 restart +${delay} ms at ${atMin} min: last-before to first-after (ms), busiest 60 min across`, [second[0] - first[first.length - 1], maxInWindow(all, HOUR)]);
    expect(second[0] - (atMin * MIN + delay)).toBeGreaterThanOrEqual(PACE.startMs);
    expect(maxInWindow(all, HOUR)).toBeLessThanOrEqual(PACE.sendCap);
  }, 300_000);

  it('N1 harness: a run whose test ended stops at its next step: no rig, no clock move, its rigs stopped', async () => {
    const run = ownRun();
    const rig = run.rig({ dir: tempDir(), latencyMs: 300 });
    for (let i = 1; i <= 50; i++) rig.rig.enqueue(itemUrl(i));
    const startedAt = Date.now();
    // What a timed-out body does: it is mid-step when its test ends, then goes on to its next rig.
    const body = run.advance(10 * MIN, 2000).then(() => run.rig({ dir: tempDir() }));
    endRuns();
    await expect(body).rejects.toThrow(/outlived its test/);
    expect(Date.now() - startedAt).toBeLessThanOrEqual(2000);
    const sent = rig.rig.sendsTo(MFC).length;
    await advance(5 * MIN, 2000);
    expect(rig.rig.sendsTo(MFC)).toHaveLength(sent);
    expect(() => run.rig({ dir: tempDir() })).toThrow(/outlived its test/);
  });

  // These two run in this order (Jest runs a file's tests in order); the second checks what the first left behind.
  let leftBehind: OwnRun | undefined;
  it('N1 harness, cleanup 1 of 2: a test ends with its run still alive, as a timed-out test does', () => {
    leftBehind = ownRun();
    leftBehind.rig({ dir: tempDir(), latencyMs: 300 }).rig.enqueue(itemUrl(1));
  });

  it('N1 harness, cleanup 2 of 2: the cleanup after each test ended that run', async () => {
    expect(leftBehind).toBeDefined();
    expect(() => leftBehind!.rig({ dir: tempDir() })).toThrow(/outlived its test/);
    await expect(leftBehind!.advance(2000, 1000)).rejects.toThrow(/outlived its test/);
  });
});

describe('U2-10 and U2-11: no speed without load', () => {
  it('U2-10: a trickle of 60 figures an hour earns no speed', async () => {
    live = paceRig();
    for (let m = 0; m < 120; m++) {
      live.rig.enqueue(itemUrl(m + 1));
      await advance(MIN, 2000);
    }
    report('trickle: sends, pace gap', [live.rig.sendsTo(MFC).length, live.pace.gapMs(MFC)]);
    expect(live.rig.sendsTo(MFC)).toHaveLength(120);
    expect(live.pace.gapMs(MFC)).toBe(6000);
  });

  it('U2-10: after 15 idle minutes the next gap is at least 6000', async () => {
    live = paceRig();
    for (let i = 1; i <= 300; i++) live.rig.enqueue(itemUrl(i));
    await advance(20 * MIN);
    expect(live.pace.gapMs(MFC)).toBe(3000);
    live.rig.queue.clear();
    await advance(16 * MIN);
    for (let i = 1000; i < 1005; i++) live.rig.enqueue(itemUrl(i));
    await advance(MIN);
    const sends = live.rig.sendsTo(MFC);
    const resumed = gapsOf(sends.slice(-5));
    report('gaps after 16 idle minutes', resumed);
    expect(resumed).toHaveLength(4);
    expect(Math.min(...resumed)).toBeGreaterThanOrEqual(6000);
  });

  it('U2-11: 200 answers of 404 in a row change nothing', async () => {
    let k = 0;
    live = paceRig({ answer: url => (new URL(url).hostname === MFC && k++ >= 10 && k <= 210 ? { status: 404, body: 'gone' } : CLEAN) });
    for (let i = 1; i <= 230; i++) live.rig.enqueue(itemUrl(i));
    await advance(23 * MIN);
    const gaps = gapsOf(live.rig.sendsTo(MFC));
    report('gaps at sends 205..215', gaps.slice(205, 215));
    // 10 held successes before the 404s and 10 after: the 20th steps down, so the 404s neither counted nor broke the run.
    // (4080 shows one gap later: the 20th success's own send kept 6000, see U2-4.)
    expect(gaps.slice(0, 221)).toEqual(Array(221).fill(6000));
    expect(gaps[221]).toBe(4080);
    expect(live.pace.view(MFC, Date.now(), 0)?.pauses60m).toBe(0);
  });
});

describe('U2-12 and U2-14: restart and the observer', () => {
  it('U2-12: a restart starts at 6000, never at the old fast gap', async () => {
    const dir = tempDir();
    live = paceRig({ dir });
    for (let i = 1; i <= 300; i++) live.rig.enqueue(itemUrl(i));
    await advance(20 * MIN);
    expect(live.pace.gapMs(MFC)).toBe(3000);
    stopRig(live);
    live.store.close();
    stores.splice(stores.indexOf(live.store), 1);
    live = paceRig({ dir });
    expect(live.pace.gapMs(MFC)).toBe(6000);
    for (let i = 1; i <= 5; i++) live.rig.enqueue(itemUrl(i));
    await advance(MIN);
    expect(gapsOf(live.rig.sendsTo(MFC))).toEqual([6000, 6000, 6000, 6000]);
  });

  it('U2-14: underFloor60m is 0 in a correct fast run and counts a send that breaks its own floor; the pace block is shown', async () => {
    let k = 0;
    live = paceRig({ jitterMs: 2000, answer: url => (new URL(url).hostname === MFC && k++ === 330 ? { status: 500, body: 'x' } : CLEAN) });
    for (let i = 1; i <= 400; i++) live.rig.enqueue(itemUrl(i));
    for (let s = 0; s < 30 * 60; s++) {
      if (s % 120 === 7) void live.catalog.catalog('mfc', 1 + s).catch(() => undefined);
      await advance(1000);
    }
    const view = () => live!.rig.clock.view(Date.now()).hosts.find(h => h.host === MFC)!;
    const gaps = gapsOf(live.rig.sendsTo(MFC));
    report('fast run: min gap, gap now, underFloor60m, pace', [Math.min(...gaps), live.pace.gapMs(MFC), view().underFloor60m, view().pace]);
    expect(Math.min(...gaps)).toBeLessThan(5000); // fast gaps were sent
    expect(live.pace.gapMs(MFC)).toBeGreaterThan(4000); // and the gap is up again now
    expect(view().underFloor60m).toBe(0);
    expect(view().pace).toEqual({ gapMs: live.pace.gapMs(MFC), floorMs: 3000, ceilingMs: 30000, latched: false, latchedAt: null, pauses60m: 0, capUsed60m: live.rig.sendsTo(MFC).filter(s => s.at > Date.now() - T0 - HOUR).length, heldMs: 0 });
    const last = live.rig.sendsTo(MFC).at(-1)!.at + T0;
    live.rig.clock.recordSend(MFC, 'pluginRoute', last + 1000); // a send no clock held: 1 s after the last
    report('after a 1 s send: underFloor60m', view().underFloor60m);
    expect(view().underFloor60m).toBe(1);
  });

  it('a host the pace does not cover keeps today\'s observer and view', () => {
    const clock = new HostClock(parseHostClockScope('other.test'), 'other.test');
    clock.setFloorSource(() => 1000);
    clock.setPace({ covers: () => false, sendCap: () => undefined, view: () => undefined });
    clock.settle('other.test', 0, 500);
    clock.recordSend('other.test', 'queue', 0);
    clock.settle('other.test', 700, 500);
    clock.recordSend('other.test', 'queue', 700); // under the store's floor of 1000, whatever the settle said
    const host = clock.view(1000).hosts[0];
    expect(host.underFloor60m).toBe(1);
    expect(host).not.toHaveProperty('pace');
  });
});
