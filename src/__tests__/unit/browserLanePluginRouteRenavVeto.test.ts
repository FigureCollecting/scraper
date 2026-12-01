import { jest } from '@jest/globals';
import puppeteer from 'puppeteer';
import type { Browser, Page } from 'puppeteer';
import { BrowserPool } from '../../services/genericScraper';
import { createScrapingService } from '../../services/engineServices/scrapingService';
import { clearChallengeGates } from '../../services/browserChallenge';
import { ChallengeCooldown } from '../../services/challengeCooldown';
import { resetHostConcurrency } from '../../services/gatedBrowsers';
import type { PageRequestPacer } from '../../services/hostClockSend';

/**
 * The plugin service (clockCaller 'pluginRoute') clocks each page-level request at the request, inside
 * the page's interception. The evidence-gated re-navigation must be refused if the host's cooldown
 * opens while that request waits for its floor (a concurrent visit came back challenged): the request
 * is aborted, never continued to the store, and the visit keeps its first capture. Adapted from the
 * round-1 challenger probe chalPluginVeto; interception is modelled so a request reaches the store only
 * when `continue()` runs, and an aborted request fails its navigation as Chrome does.
 */
describe('plugin route: re-navigation veto inside the floor wait', () => {
  const PROXY = 'socks5://127.0.0.1:1055';
  const HOST = 'www.anitoysgk.com';
  const TARGET = 'https://www.anitoysgk.com/search?q=lucy';
  let leftForStore: Array<{ url: string; cooling: boolean }>;
  let aborted: string[];
  let jar: Array<{ name: string; domain: string; expires: number }>;
  let tab: number;
  let cooldown: ChallengeCooldown;

  const newPage = (): Page => {
    const mine = ++tab;
    let current = '';
    let polls = 0;
    const handlers: Array<(r: unknown) => void> = [];
    let intercept = false;
    const frame = { id: 'main' };
    const page: any = {
      goto: jest.fn(async (url: any) => {
        current = String(url);
        polls = 0;
        await new Promise<void>((resolve, reject) => {
          const req = {
            url: () => current,
            isNavigationRequest: () => true,
            frame: () => frame,
            resourceType: () => 'document',
            redirectChain: () => [],
            continue: async () => {
              leftForStore.push({ url: current, cooling: cooldown.isOpen(HOST) });
              resolve();
            },
            abort: async () => {
              aborted.push(current);
              reject(new Error('net::ERR_BLOCKED_BY_CLIENT at ' + current));
            },
          };
          if (intercept) handlers.forEach((h) => h(req));
          else void req.continue();
        });
        return { status: () => 200, url: () => current, headers: () => (mine === 1 ? { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } : { 'content-type': 'text/html' }) };
      }),
      title: jest.fn(async () => {
        polls++;
        if (mine === 1 && polls === 2) jar = [{ name: 'cf_clearance', domain: '.anitoysgk.com', expires: 1_900_000_000 }];
        return mine === 1 ? 'Just a moment...' : 'Lucy';
      }),
      content: jest.fn(async () => (mine === 1 ? '<html>interstitial</html>' : '<html>store</html>')),
      evaluate: jest.fn(async () => 'complete'),
      url: jest.fn(() => current),
      browserContext: jest.fn(() => ({ cookies: async () => jar })),
      emulateTimezone: jest.fn(async () => undefined),
      setViewport: jest.fn(async () => undefined),
      setUserAgent: jest.fn(async () => undefined),
      setExtraHTTPHeaders: jest.fn(async () => undefined),
      setCookie: jest.fn(async () => undefined),
      setRequestInterception: jest.fn(async (on: boolean) => { intercept = on; }),
      close: jest.fn(async () => undefined),
      on: jest.fn((event: string, handler: (r: unknown) => void) => { if (event === 'request') handlers.push(handler); }),
      off: jest.fn(),
      mainFrame: jest.fn(() => frame),
    };
    return page as Page;
  };

  beforeEach(async () => {
    await BrowserPool.reset();
    clearChallengeGates();
    resetHostConcurrency();
    BrowserPool.readGatedCgroupLimitBytes = async () => undefined;
    process.env.BROWSER_LAUNCH_MODE = 'clean-headful';
    leftForStore = [];
    aborted = [];
    jar = [];
    tab = 0;
    cooldown = new ChallengeCooldown();
    jest.mocked(puppeteer.launch).mockImplementation(async () => ({
      newPage: jest.fn(async () => newPage()),
      createBrowserContext: jest.fn(),
      close: jest.fn(async () => undefined),
      process: jest.fn(() => ({ pid: 1 })),
      cookies: jest.fn(async () => []),
      setCookie: jest.fn(async () => undefined),
      connected: true,
    } as unknown as Browser));
    jest.useFakeTimers({ now: Date.parse('2026-12-01T09:00:00Z') });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await BrowserPool.reset();
  });

  it('aborts the re-navigation when the cooldown opens during its floor wait, and keeps the first capture', async () => {
    let sends = 0;
    const pacer: PageRequestPacer = {
      holds: () => true,
      observe: () => undefined,
      first: () => undefined,
      async send(_url, _caller, invoke) {
        sends++;
        await new Promise((r) => setTimeout(r, 5_000));
        if (sends === 2) cooldown.open(HOST, 'concurrent catalog challenge page', 'browser');
        return invoke();
      },
    };
    const service = createScrapingService(undefined, { pacer, cooldown, clockCaller: 'pluginRoute' });

    const fetching = service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY });
    await jest.advanceTimersByTimeAsync(200_000);
    const body = await fetching;

    expect(sends).toBe(2);
    expect(leftForStore).toEqual([{ url: TARGET, cooling: false }]);
    expect(aborted).toEqual([TARGET]);
    expect(body).toBe('<html>interstitial</html>');
    // A vetoed request is not the browser failing: the self-heal streak is untouched.
    expect(BrowserPool.gatedLaneStats('residential').navFailureStreak).toBe(0);
  });

  it('lets the re-navigation through when no cooldown opens', async () => {
    const pacer: PageRequestPacer = {
      holds: () => true,
      observe: () => undefined,
      first: () => undefined,
      send: (_url, _caller, invoke) => invoke(),
    };
    const service = createScrapingService(undefined, { pacer, cooldown, clockCaller: 'pluginRoute' });

    const fetching = service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY });
    await jest.advanceTimersByTimeAsync(200_000);
    expect(await fetching).toBe('<html>store</html>');
    expect(leftForStore).toEqual([{ url: TARGET, cooling: false }, { url: TARGET, cooling: false }]);
  });
});
