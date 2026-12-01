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
 * STRATEGY §6: on a hard block an extra request buys nothing, so U1 may never send more per visit than
 * base did. Four visits on ONE browser instance, 3 h apart (the caller's cooldown), every navigation
 * stuck on the interstitial. Base (1d6a07d1) sent [3,1,1,1] for a store that declares a prime: prime,
 * target, the first-navigation retry, then the target alone (the unresolved prime still counted as
 * primed). Adapted from the round-1 challenger probe chalHardBlock.
 */
describe('hard-blocked visits never cost more than base', () => {
  const PROXY = 'socks5://127.0.0.1:1055';
  const TARGET = 'https://www.anitoysgk.com/search?q=lucy';
  const PRIME = 'https://www.anitoysgk.com/';
  const BASE_WITH_PRIME = [3, 1, 1, 1];
  const BASE_NO_PRIME = [2, 1, 1, 1];
  let gotos: string[];
  let jar: Array<{ name: string; domain: string; value: string; expires: number }>;
  let reissue: boolean;
  let issued = 0;

  const newPage = (): Page => {
    let current = '';
    let polls = 0;
    return {
      goto: jest.fn(async (url: any) => {
        current = String(url);
        polls = 0;
        gotos.push(current);
        return { status: () => 200, url: () => current, headers: () => ({ 'content-type': 'text/html', 'cf-mitigated': 'challenge' }) };
      }),
      title: jest.fn(async () => {
        polls++;
        // Cloudflare (re)issues a clearance during every wait, and the page still never leaves.
        if (polls === 2 && reissue) jar = [{ name: 'cf_clearance', domain: '.anitoysgk.com', value: 'HB-CANARY', expires: 1_900_000_000 + ++issued }];
        return 'Just a moment...';
      }),
      content: jest.fn(async () => '<html>interstitial</html>'),
      evaluate: jest.fn(async () => 'complete'),
      url: jest.fn(() => current),
      browserContext: jest.fn(() => ({ cookies: async () => jar })),
      emulateTimezone: jest.fn(async () => undefined),
      setViewport: jest.fn(async () => undefined),
      setUserAgent: jest.fn(async () => undefined),
      setExtraHTTPHeaders: jest.fn(async () => undefined),
      setCookie: jest.fn(async () => undefined),
      setRequestInterception: jest.fn(async () => undefined),
      close: jest.fn(async () => undefined),
      on: jest.fn(),
      off: jest.fn(),
      mainFrame: jest.fn(() => ({ id: 'main' })),
    } as unknown as Page;
  };
  const pacer: PageRequestPacer = {
    holds: () => false,
    observe: () => undefined,
    first: () => undefined,
    send: (_url, _caller, invoke) => invoke(),
  };

  beforeEach(async () => {
    await BrowserPool.reset();
    clearChallengeGates();
    resetHostConcurrency();
    BrowserPool.readGatedCgroupLimitBytes = async () => undefined;
    process.env.BROWSER_LAUNCH_MODE = 'clean-headful';
    gotos = [];
    jar = [];
    reissue = false;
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

  async function visits(count: number, primeUrl?: string): Promise<number[]> {
    const service = createScrapingService(undefined, { pacer, cooldown: new ChallengeCooldown() });
    const per: number[] = [];
    for (let i = 0; i < count; i++) {
      const before = gotos.length;
      const fetching = service.browserFetch(TARGET, { challengeGated: true, proxyServer: PROXY, ...(primeUrl ? { primeUrl } : {}) });
      await jest.advanceTimersByTimeAsync(200_000);
      await fetching;
      per.push(gotos.length - before);
      jest.setSystemTime(Date.now() + 3 * 3600_000);
    }
    return per;
  }

  const atOrBelow = (head: number[], base: number[]): void => {
    head.forEach((sends, i) => expect(sends).toBeLessThanOrEqual(base[i]));
  };

  it('no clearance evidence, store with a prime: one prime per browser, then the target alone', async () => {
    const per = await visits(4, PRIME);
    expect(per).toEqual([2, 1, 1, 1]);
    atOrBelow(per, BASE_WITH_PRIME);
    expect(gotos.filter((u) => u === PRIME)).toHaveLength(1);
  });

  it('clearance issued but the page stays stuck, store with a prime: one re-navigation per challenge streak', async () => {
    reissue = true;
    const per = await visits(4, PRIME);
    expect(per).toEqual([3, 1, 1, 1]);
    atOrBelow(per, BASE_WITH_PRIME);
  });

  it('no clearance evidence, store without a prime: one request per visit', async () => {
    const per = await visits(4);
    expect(per).toEqual([1, 1, 1, 1]);
    atOrBelow(per, BASE_NO_PRIME);
  });

  it('clearance issued but stuck, store without a prime: one re-navigation per challenge streak', async () => {
    reissue = true;
    const per = await visits(4);
    expect(per).toEqual([2, 1, 1, 1]);
    atOrBelow(per, BASE_NO_PRIME);
  });
});
