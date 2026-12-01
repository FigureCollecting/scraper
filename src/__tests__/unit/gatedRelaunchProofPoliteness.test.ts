import { jest } from '@jest/globals';
import puppeteer from 'puppeteer';
import type { Browser } from 'puppeteer';
import { BrowserPool } from '../../services/genericScraper';
import {
  GATED_BROWSER_MAX_AGE_MS,
  GATED_PROOF_RETRY_MAX_MS,
  GATED_RELAUNCH_RETRY_MS,
  gatedProofRetryDelayMs,
  type GatedBrowserProof,
} from '../../services/gatedBrowsers';

/**
 * The relaunch PROOF is a store request nobody queued, so it obeys the host's own cooldown
 * (11-29..12-01: 19 of 25 proofs went to anitoys while its cooldown was open) and a failing proof
 * backs off instead of firing every five minutes forever.
 */
describe('relaunch proof politeness', () => {
  const PROXY = 'socks5://127.0.0.1:1055';
  const ANITOYS = 'www.anitoysgk.com';
  const HOBBY = 'hobby-genki.com';
  let launched: Array<{ browser: jest.Mocked<Browser> }>;

  beforeEach(async () => {
    await BrowserPool.reset();
    BrowserPool.readGatedCgroupLimitBytes = async () => undefined;
    process.env.BROWSER_LAUNCH_MODE = 'clean-headful';
    launched = [];
    jest.mocked(puppeteer.launch).mockImplementation(async () => {
      const browser = {
        newPage: jest.fn<(...a: any[]) => any>(),
        createBrowserContext: jest.fn<(...a: any[]) => any>(),
        close: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
        process: jest.fn(() => ({ pid: 424242 })),
        cookies: jest.fn<(...a: any[]) => any>().mockResolvedValue([]),
        setCookie: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
        connected: true,
      } as unknown as jest.Mocked<Browser>;
      launched.push({ browser });
      return browser;
    });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await BrowserPool.reset();
  });

  /** A proof whose verdict is `ok` and whose cooldown answer is read from `cooling`. */
  const proofOf = (ok: boolean, cooling: Set<string>) => {
    const sends: string[] = [];
    const prove = Object.assign(
      jest.fn(async (_browser: Browser, host: string) => {
        sends.push(host);
        return ok;
      }),
      { cooling: (host: string) => cooling.has(host) },
    ) as unknown as GatedBrowserProof;
    return { prove, sends };
  };

  const agedLane = async (hosts: string[]) => {
    const first = await BrowserPool.getGatedBrowser('residential', PROXY);
    for (const host of hosts) first.primedHosts.set(host, `https://${host}/`);
    first.launchedAt = Date.now() - GATED_BROWSER_MAX_AGE_MS - 1;
    return first;
  };

  it('sends no proof to a cooling host and proves the others (A2)', async () => {
    await agedLane([ANITOYS, HOBBY]);
    const { prove, sends } = proofOf(true, new Set([ANITOYS]));

    await BrowserPool.getGatedBrowser('residential', PROXY, prove);
    await BrowserPool.settleGatedRelaunches();

    expect(sends).toEqual([HOBBY]);
    const after = await BrowserPool.getGatedBrowser('residential', PROXY, prove);
    // Replaced on the proven host; the skipped one is NOT primed on the replacement (it re-primes inline).
    expect(BrowserPool.gatedLaneStats('residential').relaunchCount).toBe(1);
    expect([...after.primedHosts.keys()]).toEqual([HOBBY]);
  });

  it('defers the whole relaunch with no send and no failure when every primed host is cooling (A2)', async () => {
    const first = await agedLane([ANITOYS]);
    const { prove, sends } = proofOf(true, new Set([ANITOYS]));
    const logSpy = jest.spyOn(console, 'log');

    await BrowserPool.getGatedBrowser('residential', PROXY, prove);
    await BrowserPool.settleGatedRelaunches();

    expect(sends).toEqual([]);
    const stats = BrowserPool.gatedLaneStats('residential');
    expect(stats.relaunchFailures).toBe(0);
    expect(stats.relaunchCount).toBe(0);
    // Nothing was launched for a proof that could not be sent.
    expect(launched).toHaveLength(1);
    expect(await BrowserPool.getGatedBrowser('residential', PROXY, prove)).toBe(first);
    expect(logSpy.mock.calls.map((c) => String(c[0])).some((l) => /relaunch deferred/.test(l))).toBe(true);
  });

  it('waits the plain retry interval after a deferral instead of re-deciding on every fetch', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-11-30T05:00:00Z') });
    await agedLane([ANITOYS]);
    const { prove } = proofOf(true, new Set([ANITOYS]));
    const logSpy = jest.spyOn(console, 'log');
    const deferrals = (): number => logSpy.mock.calls.filter((c) => /relaunch deferred/.test(String(c[0]))).length;

    await BrowserPool.getGatedBrowser('residential', PROXY, prove);
    await BrowserPool.settleGatedRelaunches();
    expect(deferrals()).toBe(1);
    expect(BrowserPool.gatedLaneStats('residential').retryAfter).toBe(Date.now() + GATED_RELAUNCH_RETRY_MS);

    jest.setSystemTime(Date.now() + GATED_RELAUNCH_RETRY_MS - 1);
    await BrowserPool.getGatedBrowser('residential', PROXY, prove);
    await BrowserPool.settleGatedRelaunches();
    expect(deferrals()).toBe(1);

    jest.setSystemTime(Date.now() + 1);
    await BrowserPool.getGatedBrowser('residential', PROXY, prove);
    await BrowserPool.settleGatedRelaunches();
    expect(deferrals()).toBe(2);
  });

  it('treats a proof that answers "cooling" at send time as a skip, not a failure', async () => {
    await agedLane([ANITOYS]);
    const prove = Object.assign(jest.fn(async () => 'cooling' as const), { cooling: () => false }) as unknown as GatedBrowserProof;

    await BrowserPool.getGatedBrowser('residential', PROXY, prove);
    await BrowserPool.settleGatedRelaunches();

    const stats = BrowserPool.gatedLaneStats('residential');
    expect(stats.relaunchFailures).toBe(0);
    expect(stats.relaunchCount).toBe(0);
    expect(launched[1].browser.close).toHaveBeenCalledTimes(1);
  });

  it('backs a failing proof off 5, 10, 20 ... minutes, capped at 4 h (A3)', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-11-29T21:00:00Z') });
    await agedLane([ANITOYS]);
    const { prove, sends } = proofOf(false, new Set());
    const sentAt: number[] = [];
    const wrapped = Object.assign(
      async (b: Browser, h: string, u: string) => { sentAt.push(Date.now()); return prove(b, h, u); },
      { cooling: () => false },
    ) as unknown as GatedBrowserProof;

    // A fetch arrives every minute for 24 hours.
    for (let minute = 0; minute < 24 * 60; minute++) {
      await BrowserPool.getGatedBrowser('residential', PROXY, wrapped);
      await BrowserPool.settleGatedRelaunches();
      jest.setSystemTime(Date.now() + 60_000);
    }

    const gaps = sentAt.slice(1).map((t, i) => Math.round((t - sentAt[i]) / 60_000));
    expect(gaps.slice(0, 7)).toEqual([5, 10, 20, 40, 80, 160, 240]);
    expect(Math.max(...gaps)).toBe(240);
    expect(sends.length).toBe(sentAt.length);
  });

  it('starts the backoff over after a proof passes', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-11-29T21:00:00Z') });
    await agedLane([ANITOYS]);
    let ok = false;
    const prove = Object.assign(async () => ok, { cooling: () => false }) as unknown as GatedBrowserProof;

    for (const step of [0, 5, 10]) {
      jest.setSystemTime(Date.now() + step * 60_000);
      await BrowserPool.getGatedBrowser('residential', PROXY, prove);
      await BrowserPool.settleGatedRelaunches();
    }
    expect(BrowserPool.gatedLaneStats('residential').proofFailureStreak).toBe(3);
    ok = true;
    jest.setSystemTime(Date.now() + 20 * 60_000);
    await BrowserPool.getGatedBrowser('residential', PROXY, prove);
    await BrowserPool.settleGatedRelaunches();
    expect(BrowserPool.gatedLaneStats('residential').relaunchCount).toBe(1);
    expect(BrowserPool.gatedLaneStats('residential').proofFailureStreak).toBe(0);
  });

  it('keeps a launch failure on the plain five-minute retry', async () => {
    await agedLane([ANITOYS]);
    jest.mocked(puppeteer.launch).mockRejectedValueOnce(new Error('no display'));
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const before = Date.now();
    await BrowserPool.getGatedBrowser('residential', PROXY, proofOf(true, new Set()).prove);
    await BrowserPool.settleGatedRelaunches();
    const stats = BrowserPool.gatedLaneStats('residential');
    expect(stats.retryAfter - before).toBeGreaterThanOrEqual(GATED_RELAUNCH_RETRY_MS);
    expect(stats.retryAfter - Date.now()).toBeLessThanOrEqual(GATED_RELAUNCH_RETRY_MS);
    expect(stats.proofFailureStreak).toBe(0);
    errSpy.mockRestore();
  });

  it('computes the proof retry delay as a capped doubling', () => {
    expect(gatedProofRetryDelayMs(0)).toBe(GATED_RELAUNCH_RETRY_MS);
    expect(gatedProofRetryDelayMs(1)).toBe(5 * 60_000);
    expect(gatedProofRetryDelayMs(2)).toBe(10 * 60_000);
    expect(gatedProofRetryDelayMs(6)).toBe(160 * 60_000);
    expect(gatedProofRetryDelayMs(7)).toBe(GATED_PROOF_RETRY_MAX_MS);
    expect(gatedProofRetryDelayMs(500)).toBe(4 * 60 * 60_000);
  });
});
