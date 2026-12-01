import { jest } from '@jest/globals';
import puppeteer from 'puppeteer';
import type { Browser, Page } from 'puppeteer';
import { BrowserPool } from '../../services/genericScraper';
import { createScrapingService } from '../../services/engineServices/scrapingService';
import { clearChallengeGates } from '../../services/browserChallenge';
import { ChallengeCooldown } from '../../services/challengeCooldown';
import { GATED_BROWSER_MAX_AGE_MS, resetHostConcurrency } from '../../services/gatedBrowsers';
import type { PageRequestPacer } from '../../services/hostClockSend';

/**
 * U1 of the browser lane: the clearance EVIDENCE decides the one extra navigation a visit may get,
 * a host counts as primed only when its prime cleared, the relaunch proof obeys the host cooldown,
 * and every challenge outcome leaves one diagnostic line that names cf_clearance metadata only.
 */
describe('browser lane clearance evidence', () => {
  const PROXY = 'socks5://127.0.0.1:1055';
  const HOST = 'www.anitoysgk.com';
  const TARGET = 'https://www.anitoysgk.com/search?q=lucy';
  const PRIME = 'https://www.anitoysgk.com/';
  /** A value that must never reach a log line, an error or a health view. */
  const CANARY = 'CANARY-cf-value-7f3a9c';
  const EXPIRES_1 = Date.parse('2026-12-01T10:00:00Z') / 1000;
  const EXPIRES_2 = Date.parse('2026-12-01T11:00:00Z') / 1000;

  type Cookie = { name: string; domain: string; value: string; expires: number };
  /** One tab's script: does the interstitial ever leave, and what does the jar hold before/after? */
  interface TabScript {
    stuck: boolean;
    /** Jar contents after the first poll of this tab's wait (undefined = leave the jar alone). */
    jarDuringWait?: Cookie[];
    /** Per-URL override: a URL listed here is clean regardless of `stuck`. */
    cleanUrls?: string[];
    /** Per-URL jar contents after the first poll of that navigation's wait (beats jarDuringWait). */
    jarByUrl?: Record<string, Cookie[]>;
    /** The jar cannot be read the first time it is asked. */
    failFirstRead?: boolean;
  }

  let gotos: Array<{ url: string; at: number }>;
  let jar: Cookie[];
  let scripts: TabScript[];
  let launchedBrowsers: jest.Mocked<Browser>[];

  const clearance = (expires: number): Cookie => ({ name: 'cf_clearance', domain: '.anitoysgk.com', value: CANARY, expires });
  const other = (): Cookie => ({ name: 'session_id', domain: '.anitoysgk.com', value: `${CANARY}-session`, expires: EXPIRES_1 });

  const newPage = (script: TabScript): jest.Mocked<Page> => {
    let polls = 0;
    let current = '';
    const stuckOn = (): boolean => script.stuck && !(script.cleanUrls ?? []).includes(current);
    return {
      goto: jest.fn<(...a: any[]) => any>().mockImplementation(async (url: any) => {
        current = String(url);
        // The jar change lands during THIS navigation's wait (after its first title read).
        polls = 0;
        gotos.push({ url: current, at: Date.now() });
        return {
          status: () => 200,
          url: () => current,
          headers: () => (stuckOn() ? { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } : { 'content-type': 'text/html' }),
        };
      }),
      title: jest.fn<(...a: any[]) => any>().mockImplementation(async () => {
        polls++;
        const scripted = script.jarByUrl?.[current] ?? script.jarDuringWait;
        if (polls === 2 && scripted) jar = scripted;
        return stuckOn() ? 'Just a moment...' : 'Lucy';
      }),
      content: jest.fn<(...a: any[]) => any>().mockImplementation(async () => (stuckOn() ? '<html>interstitial</html>' : '<html>store</html>')),
      evaluate: jest.fn<(...a: any[]) => any>().mockResolvedValue('complete'),
      url: jest.fn(() => current),
      browserContext: jest.fn(() => ({
        cookies: async () => {
          if (script.failFirstRead) {
            script.failFirstRead = false;
            throw new Error('target closed');
          }
          return jar;
        },
      })),
      emulateTimezone: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
      setViewport: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
      setUserAgent: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
      setExtraHTTPHeaders: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
      setCookie: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
      setRequestInterception: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
      close: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
      on: jest.fn(),
      off: jest.fn(),
      mainFrame: jest.fn(() => ({ id: 'main' })),
    } as unknown as jest.Mocked<Page>;
  };

  beforeEach(async () => {
    await BrowserPool.reset();
    clearChallengeGates();
    resetHostConcurrency();
    BrowserPool.readGatedCgroupLimitBytes = async () => undefined;
    process.env.BROWSER_LAUNCH_MODE = 'clean-headful';
    gotos = [];
    jar = [];
    scripts = [];
    launchedBrowsers = [];
    jest.mocked(puppeteer.launch).mockImplementation(async () => {
      const browser = {
        newPage: jest.fn<(...a: any[]) => any>().mockImplementation(async () => newPage(scripts.shift() ?? { stuck: false })),
        createBrowserContext: jest.fn<(...a: any[]) => any>(),
        close: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
        process: jest.fn(() => ({ pid: 424242 })),
        cookies: jest.fn<(...a: any[]) => any>().mockResolvedValue([]),
        setCookie: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
        connected: true,
      } as unknown as jest.Mocked<Browser>;
      launchedBrowsers.push(browser);
      return browser;
    });
    jest.useFakeTimers({ now: Date.parse('2026-12-01T09:00:00Z') });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await BrowserPool.reset();
    clearChallengeGates();
    resetHostConcurrency();
  });

  /** A pacer that holds every send for `floorMs` on the fake clock and records it. */
  const floorPacer = (floorMs: number, onSend?: () => void) => {
    const sends: Array<{ url: string; caller: string }> = [];
    const pacer: PageRequestPacer = {
      holds: () => false,
      observe: () => undefined,
      first: () => undefined,
      async send(url, caller, invoke) {
        sends.push({ url, caller });
        await new Promise((r) => setTimeout(r, floorMs));
        onSend?.();
        return invoke();
      },
    };
    return { pacer, sends };
  };

  const run = async <T>(p: Promise<T>): Promise<T> => {
    await jest.advanceTimersByTimeAsync(120_000);
    return p;
  };

  const allOutput = (): string => [console.log, console.warn, console.info, console.error]
    .flatMap((fn) => (jest.isMockFunction(fn) ? fn.mock.calls : []))
    .map((call) => call.map(String).join(' '))
    .join('\n');

  describe('evidence-gated re-navigation (5b)', () => {
    it('re-navigates ONCE when cf_clearance appeared during the wait, through the host clock at the floor', async () => {
      scripts = [{ stuck: true, jarDuringWait: [clearance(EXPIRES_1)] }, { stuck: false }];
      const { pacer, sends } = floorPacer(5_000);
      const cooldown = new ChallengeCooldown();
      const service = createScrapingService(undefined, { pacer, cooldown });

      const body = await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));

      expect(body).toBe('<html>store</html>');
      expect(gotos.map((g) => g.url)).toEqual([TARGET, TARGET]);
      expect(sends).toEqual([{ url: TARGET, caller: 'sessionPrime' }]);
      expect(gotos[1].at - gotos[0].at).toBeGreaterThanOrEqual(5_000);
      expect(cooldown.isOpen(HOST)).toBe(false);
      expect(BrowserPool.gatedLaneStats('residential').firstNavigationRetries).toBe(1);
      expect(BrowserPool.gatedLaneStats('residential').firstNavigationRecoveries).toBe(1);
    });

    it('re-navigates when an existing cf_clearance was RE-ISSUED during the wait (its expiry moved)', async () => {
      jar = [clearance(EXPIRES_1)];
      scripts = [{ stuck: true, jarDuringWait: [clearance(EXPIRES_2)] }, { stuck: false }];
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });

      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));
      expect(gotos.map((g) => g.url)).toEqual([TARGET, TARGET]);
    });

    it('sends exactly ONE request on a challenge that never solves (no evidence), even on a fresh instance', async () => {
      scripts = [{ stuck: true }, { stuck: false }];
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });

      const body = await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));

      expect(body).toBe('<html>interstitial</html>');
      expect(gotos.map((g) => g.url)).toEqual([TARGET]);
      expect(BrowserPool.gatedLaneStats('residential').firstNavigationRetries).toBe(0);
    });

    it('does not re-navigate on an unchanged clearance that was already in the jar', async () => {
      jar = [clearance(EXPIRES_1)];
      scripts = [{ stuck: true }, { stuck: false }];
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });

      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));
      expect(gotos.map((g) => g.url)).toEqual([TARGET]);
    });

    it('never sends more than 2 requests in one visit, even when the re-navigation meets a fresh clearance again', async () => {
      scripts = [
        { stuck: true, jarDuringWait: [clearance(EXPIRES_1)] },
        { stuck: true, jarDuringWait: [clearance(EXPIRES_2)] },
        { stuck: false },
      ];
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });

      const body = await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));
      expect(gotos.map((g) => g.url)).toEqual([TARGET, TARGET]);
      expect(body).toBe('<html>interstitial</html>');
      expect(BrowserPool.gatedLaneStats('residential').firstNavigationRecoveries).toBe(0);
    });

    it('is blocked while the host cooldown is open', async () => {
      scripts = [{ stuck: true, jarDuringWait: [clearance(EXPIRES_1)] }, { stuck: false }];
      const cooldown = new ChallengeCooldown();
      cooldown.open(HOST, 'test', 'browser');
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown });

      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));
      expect(gotos.map((g) => g.url)).toEqual([TARGET]);
    });

    it('is vetoed when the cooldown opens while it waits for the floor, and the first capture stands', async () => {
      scripts = [{ stuck: true, jarDuringWait: [clearance(EXPIRES_1)] }, { stuck: false }];
      const cooldown = new ChallengeCooldown();
      const { pacer } = floorPacer(5_000, () => cooldown.open(HOST, 'opened meanwhile', 'browser'));
      const service = createScrapingService(undefined, { pacer, cooldown });

      const body = await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));
      expect(gotos.map((g) => g.url)).toEqual([TARGET]);
      expect(body).toBe('<html>interstitial</html>');
    });

    it('does not change the cooldown register: the re-navigation leaves windows and streaks to the caller', async () => {
      scripts = [{ stuck: true, jarDuringWait: [clearance(EXPIRES_1)] }, { stuck: true }];
      const cooldown = new ChallengeCooldown();
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown });

      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));
      expect(cooldown.isOpen(HOST)).toBe(false);
      expect(cooldown.streak(HOST)).toBe(0);
      expect(cooldown.list()).toEqual([]);
    });

    it('never re-primes on the re-navigation after a prime that did not clear: one extra request, to the target', async () => {
      // The prime stays on the interstitial (clearance issued, no reload); so does the target, whose
      // wait sees the clearance re-issued. The host is NOT primed, yet the re-navigation goes straight
      // to the target: re-priming there would make it two extra requests.
      scripts = [
        { stuck: true, jarByUrl: { [PRIME]: [clearance(EXPIRES_1)], [TARGET]: [clearance(EXPIRES_2)] } },
        { stuck: false },
      ];
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });

      const body = await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY, primeUrl: PRIME }));
      expect(gotos.map((g) => g.url)).toEqual([PRIME, TARGET, TARGET]);
      expect(body).toBe('<html>store</html>');
      const entry = await BrowserPool.getGatedBrowser('residential', PROXY);
      expect(entry.primedHosts.has(HOST)).toBe(false);
    });

    it('re-navigates at most once per challenge streak: a failed re-navigation spends it until a visit clears', async () => {
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });
      const perVisit: number[] = [];
      const visit = async (tabs: TabScript[]): Promise<void> => {
        scripts = tabs;
        const before = gotos.length;
        await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));
        perVisit.push(gotos.length - before);
      };

      await visit([{ stuck: true, jarDuringWait: [clearance(EXPIRES_1)] }, { stuck: true, jarDuringWait: [clearance(EXPIRES_2)] }]);
      await visit([{ stuck: true, jarDuringWait: [clearance(EXPIRES_1 + 7)] }, { stuck: false }]);
      await visit([{ stuck: false }]);
      await visit([{ stuck: true, jarDuringWait: [clearance(EXPIRES_1 + 9)] }, { stuck: false }]);

      // Streak 1: one re-navigation that failed, then none. A clean visit ends the streak; the next
      // challenged visit with evidence may re-navigate again.
      expect(perVisit).toEqual([2, 1, 1, 2]);
    });

    it('does not re-navigate on a SESSION cf_clearance that was there before and after the wait', async () => {
      jar = [clearance(-1)];
      scripts = [{ stuck: true, jarDuringWait: [clearance(-1)] }, { stuck: false }];
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });

      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));
      expect(gotos.map((g) => g.url)).toEqual([TARGET]);
      expect(allOutput()).toContain('cf_clearance=present expires=session reissued=no');
    });

    it('does not re-navigate when the jar could not be read at the start of the wait (no baseline, no evidence)', async () => {
      scripts = [{ stuck: true, failFirstRead: true, jarDuringWait: [clearance(EXPIRES_1)] }, { stuck: false }];
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });

      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));
      expect(gotos.map((g) => g.url)).toEqual([TARGET]);
    });
  });

  describe('primed only when cleared (5d)', () => {
    it('leaves a host OUT of primedHosts when its prime ended unresolved (A1)', async () => {
      scripts = [{ stuck: true, cleanUrls: [TARGET] }];
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });

      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY, primeUrl: PRIME }));
      const entry = await BrowserPool.getGatedBrowser('residential', PROXY);
      expect(entry.primedHosts.has(HOST)).toBe(false);
    });

    it('primes a host whose prime cleared or met no challenge', async () => {
      scripts = [{ stuck: false }];
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });

      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY, primeUrl: PRIME }));
      const entry = await BrowserPool.getGatedBrowser('residential', PROXY);
      expect(entry.primedHosts.get(HOST)).toBe(PRIME);
    });
  });

  describe('the relaunch proof honours the cooldown (5c)', () => {
    it('sends no proof to a cooling host and records no failure', async () => {
      const cooldown = new ChallengeCooldown();
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown });
      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY, primeUrl: PRIME }));
      const aged = await BrowserPool.getGatedBrowser('residential', PROXY);
      expect(aged.primedHosts.has(HOST)).toBe(true);
      aged.launchedAt = Date.now() - GATED_BROWSER_MAX_AGE_MS - 1;
      cooldown.open(HOST, 'catalog challenge page', 'browser');
      gotos = [];

      // Any gated fetch evaluates the relaunch; this one is for another host.
      await run(service.browserFetch('https://hobby-genki.com/item/1', { challengeGated: true, proxyServer: PROXY }));
      await BrowserPool.settleGatedRelaunches();

      expect(gotos.map((g) => g.url)).toEqual(['https://hobby-genki.com/item/1']);
      expect(BrowserPool.gatedLaneStats('residential').relaunchFailures).toBe(0);
      expect(launchedBrowsers).toHaveLength(1);
    });

    it('vetoes the proof at send time when the cooldown opened during its floor wait', async () => {
      const cooldown = new ChallengeCooldown();
      let armed = false;
      const { pacer } = floorPacer(1_000, () => { if (armed) cooldown.open(HOST, 'opened meanwhile', 'browser'); });
      const service = createScrapingService(undefined, { pacer, cooldown });
      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY, primeUrl: PRIME }));
      const aged = await BrowserPool.getGatedBrowser('residential', PROXY);
      aged.launchedAt = Date.now() - GATED_BROWSER_MAX_AGE_MS - 1;
      armed = true;
      gotos = [];

      await run(service.browserFetch('https://hobby-genki.com/item/1', { challengeGated: true, proxyServer: PROXY }));
      await jest.advanceTimersByTimeAsync(10_000);
      await BrowserPool.settleGatedRelaunches();

      expect(gotos.map((g) => g.url)).not.toContain(PRIME);
      expect(BrowserPool.gatedLaneStats('residential').relaunchFailures).toBe(0);
      // A vetoed proof proved nothing: no replacement is installed, and the one launched is closed.
      expect(BrowserPool.gatedLaneStats('residential').relaunchCount).toBe(0);
      expect(await BrowserPool.getGatedBrowser('residential', PROXY)).toBe(aged);
      expect(launchedBrowsers[1].close).toHaveBeenCalled();
    });
  });

  describe('the diagnostic line (5a)', () => {
    it('logs outcome, presence, expiry and re-issue for each challenge outcome, never a cookie value (A5)', async () => {
      jar = [other()];
      scripts = [{ stuck: true, jarDuringWait: [other(), clearance(EXPIRES_1)] }, { stuck: false }];
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });

      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));

      const lines = allOutput().split('\n').filter((l) => l.includes('[CHALLENGE-DIAG]'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`host=${HOST}`);
      expect(lines[0]).toContain('outcome=unresolved');
      expect(lines[0]).toContain('cf_clearance=present');
      expect(lines[0]).toContain('expires=2026-12-01T10:00:00.000Z');
      expect(lines[0]).toContain('reissued=yes');
      expect(lines[0]).toMatch(/roundTrip=(yes|no)/);
      expect(lines[0]).toMatch(/elapsedMs=\d+/);
      expect(allOutput()).not.toContain(CANARY);
      expect(JSON.stringify(BrowserPool.gatedBrowsers())).not.toContain(CANARY);
    });

    it('logs an absent clearance as such on a challenge that never solves', async () => {
      scripts = [{ stuck: true }];
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });
      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));
      const line = allOutput().split('\n').find((l) => l.includes('[CHALLENGE-DIAG]'))!;
      expect(line).toContain('outcome=unresolved');
      expect(line).toContain('cf_clearance=absent');
      expect(line).toContain('expires=none');
      expect(line).toContain('reissued=no');
    });

    it('logs a cleared outcome and no line at all for a navigation that met no challenge', async () => {
      // The interstitial leaves once the cookie is in: a title that flips on the third read, for good
      // (the counter spans the browser's tabs, so the second visit meets no challenge at all).
      let n = 0;
      jest.mocked(puppeteer.launch).mockImplementationOnce(async () => {
        const browser = {
          newPage: jest.fn<(...a: any[]) => any>().mockImplementation(async () => {
            const p = newPage({ stuck: false });
            jest.mocked(p.title).mockImplementation(async () => {
              n++;
              if (n === 2) jar = [clearance(EXPIRES_1)];
              return n < 3 ? 'Just a moment...' : 'Lucy';
            });
            return p;
          }),
          close: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
          cookies: jest.fn<(...a: any[]) => any>().mockResolvedValue([]),
          connected: true,
        } as unknown as jest.Mocked<Browser>;
        return browser;
      });
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });
      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));
      const lines = allOutput().split('\n').filter((l) => l.includes('[CHALLENGE-DIAG]'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('outcome=cleared');
      expect(lines[0]).toContain('reissued=yes');
      expect(gotos.map((g) => g.url)).toEqual([TARGET]);

      await run(service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }));
      expect(allOutput().split('\n').filter((l) => l.includes('[CHALLENGE-DIAG]'))).toHaveLength(1);
    });

    it('never puts a cookie value into an error the lane throws', async () => {
      scripts = [{ stuck: true, jarDuringWait: [clearance(EXPIRES_1)] }];
      const service = createScrapingService(undefined, { pacer: floorPacer(0).pacer, cooldown: new ChallengeCooldown() });
      jest.mocked(puppeteer.launch).mockImplementationOnce(async () => {
        const browser = {
          newPage: jest.fn<(...a: any[]) => any>().mockImplementation(async () => {
            const p = newPage({ stuck: true, jarDuringWait: [clearance(EXPIRES_1)] });
            jest.mocked(p.content).mockRejectedValue(new Error('ruleset blew up'));
            return p;
          }),
          close: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
          cookies: jest.fn<(...a: any[]) => any>().mockResolvedValue([]),
          connected: true,
        } as unknown as jest.Mocked<Browser>;
        return browser;
      });
      const fetching = service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY }).catch((e: Error) => e);
      await jest.advanceTimersByTimeAsync(120_000);
      const err = await fetching;
      expect(String((err as Error).message)).not.toContain(CANARY);
      expect(String((err as Error).stack)).not.toContain(CANARY);
    });
  });
});
