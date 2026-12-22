/**
 * createHealthRoutes — the service health surface, extracted from index.ts so it is testable without
 * booting the server. Contract preserved: GET / , GET /health , GET /version (unchanged), and GET
 * /health/detailed now ADDITIVELY carries `challengeCooldowns: [{host, remainingMs, reason}]` beside
 * the existing browserPool block. Deps (version / browser-pool health / cooldown list) are injected.
 */
import express from 'express';
import request from 'supertest';
import { createHealthRoutes, type HealthDeps } from '../../routes/health';
import { CfCookieStore } from '../../services/cookieJar';
import { createExtractionRegistry } from '../../services/extractionRegistry';
import type { ImageCaptureStats } from '../../services/images/imageCaptureHook';
import type { SinkStats } from '../../services/objectStoreCaptureSink';
import { U30B_FIELDS, U30B_SENDS } from '../helpers/hostClockU30bFields';

const NO_IMAGE_CAPTURE: ImageCaptureStats = {
  enabled: false,
  reason: 'PERSIST_RAW_IMAGES is not true',
  attempted: 0,
  stored: 0,
  deduped: 0,
  skipped: { policyDeny: 0, memo: 0, thumbnailRole: 0, userRole: 0, cap: 0, residentialBudget: 0, notImage: 0, tooLarge: 0, refused: 0, unsupported: 0, inFlight: 0, sinkQueueFull: 0, displayGated: 0 },
  failed: 0,
  residentialBytesToday: 0,
};

const build = (over: Partial<HealthDeps> = {}) => {
  const app = express();
  app.use('/', createHealthRoutes({
    version: '9.9.9',
    getBrowserPoolHealth: async () => ({ available: 2, capacity: 3, healthy: true }),
    listChallengeCooldowns: () => [],
    listChallengeHistory: () => [],
    listCfCookies: () => [],
    getResidentialEgress: () => ({ configured: false }),
    getBrowserLane: () => ({ launchMode: 'headless', residentialTimezone: null, directTimezone: null, processTimezone: null, navigationTimeoutMs: 20000, gatedBrowsers: [] }),
    getRawStore: () => ({ configured: false }),
    getFailureLedger: () => ({ enabled: false, reported: 0, failed: 0, suppressed: 0 }),
    getCaptureLedger: () => ({ enabled: false, reported: 0, failed: 0, disabled: false }),
    getImageCapture: () => NO_IMAGE_CAPTURE,
    getSessionCanary: () => ({ site: 'mfc', configured: false, stale: false }),
    getCpuThrottling: () => ({ available: false }),
    getQueueStore: () => ({
      durable: false, reason: 'disabled' as const, path: null, quarantinedPath: null,
      lostAtStartup: 0, restoredAt: null, pending: 0, leased: 0, parked: 0,
    }),
    listHandsOff: () => [],
    listPlugins: () => ({ loaded: [], refused: [] }),
    getHostClock: () => ({ mode: 'off', hosts: [] }),
    getMaxPagesGuard: () => ({ mode: 'off', stores: [] }),
    getPool: () => ({ scope: 'off', malformed: false, hosts: [] }),
    ...over,
  }));
  return app;
};

describe('createHealthRoutes', () => {
  it('GET / and GET /health return service/version/status', async () => {
    for (const path of ['/', '/health']) {
      const res = await request(build()).get(path);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ service: 'scraper', version: '9.9.9', status: 'healthy' });
    }
  });

  it('GET /version returns name/version/status', async () => {
    const res = await request(build()).get('/version');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: 'scraper', version: '9.9.9', status: 'ok' });
  });

  it('GET /health/detailed carries browserPool AND challengeCooldowns [{host, remainingMs, reason}]', async () => {
    const app = build({
      listChallengeCooldowns: () => [{ host: 'coolhost.example.test', remainingMs: 1_740_000, reason: 'search challenge page' }],
    });

    const res = await request(app).get('/health/detailed');

    expect(res.status).toBe(200);
    expect(res.body.service).toBe('scraper');
    expect(res.body.status).toBe('healthy');
    expect(res.body.browserPool).toEqual({ available: 2, capacity: 3, healthy: true });
    expect(res.body.challengeCooldowns).toEqual([
      { host: 'coolhost.example.test', remainingMs: 1_740_000, reason: 'search challenge page' },
    ]);
    expect(typeof res.body.timestamp).toBe('string');
  });

  it('GET /health/detailed defaults challengeCooldowns to [] when nothing is cooling', async () => {
    const res = await request(build()).get('/health/detailed');
    expect(res.status).toBe(200);
    expect(res.body.challengeCooldowns).toEqual([]);
  });

  it('GET /health/detailed degrades to 500 when browser-pool health throws (challengeCooldowns still additive elsewhere)', async () => {
    const app = build({ getBrowserPoolHealth: async () => { throw new Error('pool down'); } });
    const res = await request(app).get('/health/detailed');
    expect(res.status).toBe(500);
    expect(res.body.status).toBe('degraded');
    expect(res.body.error).toBe('pool down');
  });

  it('GET /health/detailed reports "Unknown error" when the browser-pool health rejects with a non-Error', async () => {
    const app = build({ getBrowserPoolHealth: async () => { throw 'boom-string'; } });
    const res = await request(app).get('/health/detailed');
    expect(res.status).toBe(500);
    expect(res.body.status).toBe('degraded');
    expect(res.body.error).toBe('Unknown error');
  });

  it('GET /health/detailed keeps challengeCooldowns on the degraded (500) branch (listChallengeCooldowns cannot throw)', async () => {
    const app = build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      listChallengeCooldowns: () => [{ host: 'coolhost.example.test', remainingMs: 1_740_000, reason: 'search challenge page' }],
    });
    const res = await request(app).get('/health/detailed');
    expect(res.status).toBe(500);
    expect(res.body.status).toBe('degraded');
    expect(res.body.error).toBe('pool down');
    expect(res.body.challengeCooldowns).toEqual([
      { host: 'coolhost.example.test', remainingMs: 1_740_000, reason: 'search challenge page' },
    ]);
  });

  describe('challengeHistory (the last window per host, open or closed)', () => {
    const row = {
      host: 'solarisjapan.example.test',
      open: false,
      lastOpenedAt: '2026-11-04T01:00:12.000Z',
      lastWindowMin: 120,
      lastReason: 'challenge page via impersonate transport (extracted, not recovered)',
      streak: 3,
      lastClearedAt: null,
      challenged60m: 1,
      queueFastFails60m: 4,
    };

    it('GET /health/detailed lists challengeHistory next to challengeCooldowns', async () => {
      const res = await request(build({ listChallengeHistory: () => [row] })).get('/health/detailed');
      expect(res.status).toBe(200);
      expect(res.body.challengeCooldowns).toEqual([]);
      expect(res.body.challengeHistory).toEqual([row]);
    });

    it('keeps challengeHistory on the degraded (500) response', async () => {
      const app = build({
        getBrowserPoolHealth: async () => { throw new Error('pool down'); },
        listChallengeHistory: () => [row],
      });
      const res = await request(app).get('/health/detailed');
      expect(res.status).toBe(500);
      expect(res.body.challengeHistory).toEqual([row]);
    });
  });

  /**
   * Additive `cfCookies` view (CfCookieStore.view()): per-host cookie NAMES, UA-pin flag, load /
   * mint / expiry timestamps and the stale mark — driven by a REAL store over an in-memory file whose
   * values are obviously fake, so the leak assertion greps the whole JSON for them.
   */
  describe('cfCookies (stored-cookie view)', () => {
    const VALUES = ['FAKE_cf_1', 'FAKE_sess_1', 'FAKE-MINT-UA'];
    const FILE = JSON.stringify({
      'myfigurecollection.net': {
        cookies: { cf_clearance: 'FAKE_cf_1', PHPSESSID: 'FAKE_sess_1' },
        userAgent: 'Mozilla/5.0 FAKE-MINT-UA',
        mintedAt: '2026-09-06T00:00:00.000Z',
        expiresAt: '2026-09-07T00:00:00.000Z',
      },
    });
    const realStore = () => {
      const store = new CfCookieStore({
        path: '/x/cf-cookies.json',
        fs: { openSync: () => 7, fstatSync: () => ({ mtimeMs: 1 }), readFileSync: () => FILE, closeSync: () => {} },
        now: () => 1_700_000_000_000,
      });
      store.load();
      return store;
    };

    it('GET /health/detailed carries cfCookies with the view shape and NO cookie/UA value anywhere in the JSON', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const store = realStore();
      store.markStale('myfigurecollection.net', 'browser', 'challenge page via browser transport');
      const res = await request(build({ listCfCookies: () => store.view() })).get('/health/detailed');

      expect(res.status).toBe(200);
      expect(res.body.cfCookies).toEqual([{
        host: 'myfigurecollection.net',
        cookieNames: ['cf_clearance', 'PHPSESSID'],
        userAgentPinned: true,
        loadedAt: '2023-11-14T22:13:20.000Z',
        mintedAt: '2026-09-06T00:00:00.000Z',
        expiresAt: '2026-09-07T00:00:00.000Z',
        stale: true,
        staleSince: '2023-11-14T22:13:20.000Z',
        staleReason: 'challenge page via browser transport',
        sessionLost: false,
      }]);
      const json = JSON.stringify(res.body);
      for (const v of VALUES) expect(json).not.toContain(v);
      // the pre-existing fields are untouched (additive)
      expect(res.body.challengeCooldowns).toEqual([]);
      expect(res.body.browserPool).toEqual({ available: 2, capacity: 3, healthy: true });
      warn.mockRestore();
    });

    it('GET /health/detailed defaults cfCookies to [] when the store is disabled / empty', async () => {
      const res = await request(build()).get('/health/detailed');
      expect(res.status).toBe(200);
      expect(res.body.cfCookies).toEqual([]);
    });

    it('GET /health/detailed keeps cfCookies on the degraded (500) branch', async () => {
      const store = realStore();
      const res = await request(build({
        getBrowserPoolHealth: async () => { throw new Error('pool down'); },
        listCfCookies: () => store.view(),
      })).get('/health/detailed');
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('degraded');
      expect(res.body.cfCookies).toEqual([expect.objectContaining({ host: 'myfigurecollection.net', cookieNames: ['cf_clearance', 'PHPSESSID'], stale: false })]);
      for (const v of VALUES) expect(JSON.stringify(res.body)).not.toContain(v);
    });

    it('GET /health/detailed lists the hosts whose login session is LOST, flat, on both branches', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const store = realStore();
      const quiet = await request(build({ listCfCookies: () => store.view() })).get('/health/detailed');
      expect(quiet.body.cookieSessionLost).toEqual([]);

      store.markSessionLost('myfigurecollection.net', 'impit', 'placeholder body on a login-gated host', 'PHPSESSID');
      const healthy = await request(build({ listCfCookies: () => store.view() })).get('/health/detailed');
      expect(healthy.body.cookieSessionLost).toEqual(['myfigurecollection.net']);
      expect(healthy.body.cfCookies[0]).toMatchObject({
        sessionLost: true,
        sessionLostReason: 'placeholder body on a login-gated host',
      });
      const degraded = await request(build({
        getBrowserPoolHealth: async () => { throw new Error('pool down'); },
        listCfCookies: () => store.view(),
      })).get('/health/detailed');
      expect(degraded.status).toBe(500);
      expect(degraded.body.cookieSessionLost).toEqual(['myfigurecollection.net']);
      // The liveness contract is untouched.
      const live = await request(build({ listCfCookies: () => store.view() })).get('/health');
      expect(live.body).toEqual({ service: 'scraper', version: '9.9.9', status: 'healthy' });
      warn.mockRestore();
    });
  });
});

/**
 * RESIDENTIAL EGRESS view (contract 0.7.0): /health/detailed additively reports whether the engine
 * has a residential proxy configured, so an operator can tell "the cohort store is refused" from
 * "the proxy is down" without shelling into the pod. The proxy string is REDACTED to
 * scheme://host:port — RESIDENTIAL_PROXY_URL may legitimately carry `user:password@`, and this
 * endpoint is not an authenticated surface.
 */
describe('createHealthRoutes — residentialEgress', () => {
  it('GET /health/detailed reports configured:false when no residential proxy is set', async () => {
    const res = await request(build()).get('/health/detailed');
    expect(res.status).toBe(200);
    expect(res.body.residentialEgress).toEqual({ configured: false });
  });

  it('GET /health/detailed reports the configured proxy as scheme://host:port', async () => {
    const app = build({
      getResidentialEgress: () => ({ configured: true, proxy: 'socks5://egress-proxy.fc.svc.cluster.local:1055' }),
    });
    const res = await request(app).get('/health/detailed');
    expect(res.body.residentialEgress).toEqual({
      configured: true,
      proxy: 'socks5://egress-proxy.fc.svc.cluster.local:1055',
    });
  });

  it('never leaks credentials even when RESIDENTIAL_PROXY_URL carries user:pass (the view redacts at the source)', async () => {
    const { residentialEgressView } = require('../../services/residentialEgress') as typeof import('../../services/residentialEgress');
    const app = build({
      getResidentialEgress: () => residentialEgressView('socks5://tsuser:FAKE_PASS@egress-proxy.fc.svc.cluster.local:1055', { RESIDENTIAL_EGRESS_HEALTH_DETAIL: 'true' } as NodeJS.ProcessEnv),
    });

    const res = await request(app).get('/health/detailed');

    expect(res.body.residentialEgress).toEqual({
      configured: true,
      proxy: 'socks5://egress-proxy.fc.svc.cluster.local:1055',
    });
    expect(JSON.stringify(res.body)).not.toContain('FAKE_PASS');
    expect(JSON.stringify(res.body)).not.toContain('tsuser');
  });

  it('keeps the residentialEgress view on the degraded (500) response too', async () => {
    const app = build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      getResidentialEgress: () => ({ configured: true, proxy: 'socks5://p.test:1055' }),
    });
    const res = await request(app).get('/health/detailed');
    expect(res.status).toBe(500);
    expect(res.body.residentialEgress).toEqual({ configured: true, proxy: 'socks5://p.test:1055' });
  });
});

/**
 * BROWSER LANE view: which launch profile this process actually uses, the PROCESS timezone (the one
 * the challenge actually reads), the zone each egress emulates, and the live per-egress challenge
 * browsers. Each is the difference between "Cloudflare passes" and "Cloudflare never clears", and
 * none of them is visible from outside the pod otherwise.
 */
describe('createHealthRoutes — browserLane', () => {
  it('GET /health/detailed reports the launch mode, the timezones and the live gated browsers', async () => {
    const app = build({
      getBrowserLane: () => ({
        launchMode: 'clean-headful',
        residentialTimezone: null,
        directTimezone: null,
        processTimezone: 'America/Chicago',
        navigationTimeoutMs: 20000,
        gatedBrowsers: [
          { egress: 'residential', launchedAt: '2026-09-07T12:00:00.000Z', pagesOpen: 1, primedHosts: 2, lastRelaunchAt: null, relaunchCount: 0, relaunchFailures: 0, drainedTabsAtRelaunch: 0, firstNavigationRetries: 0, firstNavigationRecoveries: 0, lastRelaunchReason: null, navFailureStreak: 0, pssMb: null, rssMb: null, memoryMethod: null, memoryThresholdMb: 1024, relaunchSuppressed: 0, lastSuppressedReason: null, nextRelaunchAllowedAt: null, relaunchBackoffMs: 0, carryBlockedHosts: [] },
          { egress: 'direct', launchedAt: '2026-09-07T12:05:00.000Z', pagesOpen: 0, primedHosts: 0, lastRelaunchAt: null, relaunchCount: 0, relaunchFailures: 0, drainedTabsAtRelaunch: 0, firstNavigationRetries: 0, firstNavigationRecoveries: 0, lastRelaunchReason: null, navFailureStreak: 0, pssMb: null, rssMb: null, memoryMethod: null, memoryThresholdMb: 1024, relaunchSuppressed: 0, lastSuppressedReason: null, nextRelaunchAllowedAt: null, relaunchBackoffMs: 0, carryBlockedHosts: [] },
        ],
      }),
    });

    const res = await request(app).get('/health/detailed');

    expect(res.status).toBe(200);
    expect(res.body.browserLane).toEqual({
      launchMode: 'clean-headful',
      residentialTimezone: null,
      directTimezone: null,
      processTimezone: 'America/Chicago',
      navigationTimeoutMs: 20000,
      gatedBrowsers: [
        { egress: 'residential', launchedAt: '2026-09-07T12:00:00.000Z', pagesOpen: 1, primedHosts: 2, lastRelaunchAt: null, relaunchCount: 0, relaunchFailures: 0, drainedTabsAtRelaunch: 0, firstNavigationRetries: 0, firstNavigationRecoveries: 0, lastRelaunchReason: null, navFailureStreak: 0, pssMb: null, rssMb: null, memoryMethod: null, memoryThresholdMb: 1024, relaunchSuppressed: 0, lastSuppressedReason: null, nextRelaunchAllowedAt: null, relaunchBackoffMs: 0, carryBlockedHosts: [] },
        { egress: 'direct', launchedAt: '2026-09-07T12:05:00.000Z', pagesOpen: 0, primedHosts: 0, lastRelaunchAt: null, relaunchCount: 0, relaunchFailures: 0, drainedTabsAtRelaunch: 0, firstNavigationRetries: 0, firstNavigationRecoveries: 0, lastRelaunchReason: null, navFailureStreak: 0, pssMb: null, rssMb: null, memoryMethod: null, memoryThresholdMb: 1024, relaunchSuppressed: 0, lastSuppressedReason: null, nextRelaunchAllowedAt: null, relaunchBackoffMs: 0, carryBlockedHosts: [] },
      ],
    });
  });

  it('reports nulls for timezones nobody configured, and no gated browsers before the first gated fetch', async () => {
    const res = await request(build()).get('/health/detailed');

    expect(res.body.browserLane).toEqual({
      launchMode: 'headless',
      residentialTimezone: null,
      directTimezone: null,
      processTimezone: null,
      navigationTimeoutMs: 20000,
      gatedBrowsers: [],
    });
  });

  it('keeps the browserLane view on the degraded (500) response too', async () => {
    const app = build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      getBrowserLane: () => ({
        launchMode: 'clean-headful',
        residentialTimezone: 'America/Chicago',
        directTimezone: null,
        processTimezone: 'America/Chicago',
        navigationTimeoutMs: 20000,
        gatedBrowsers: [{ egress: 'residential', launchedAt: '2026-09-07T12:00:00.000Z', pagesOpen: 0, primedHosts: 1, lastRelaunchAt: null, relaunchCount: 0, relaunchFailures: 0, drainedTabsAtRelaunch: 0, firstNavigationRetries: 0, firstNavigationRecoveries: 0, lastRelaunchReason: null, navFailureStreak: 0, pssMb: null, rssMb: null, memoryMethod: null, memoryThresholdMb: 1024, relaunchSuppressed: 0, lastSuppressedReason: null, nextRelaunchAllowedAt: null, relaunchBackoffMs: 0, carryBlockedHosts: [] }],
      }),
    });

    const res = await request(app).get('/health/detailed');

    expect(res.status).toBe(500);
    expect(res.body.browserLane.launchMode).toBe('clean-headful');
    expect(res.body.browserLane.processTimezone).toBe('America/Chicago');
    expect(res.body.browserLane.gatedBrowsers).toHaveLength(1);
  });
});

/** The view builder itself: it reads the same env the launch profile and the lane read. */
describe('browserLaneView', () => {
  const { browserLaneView } = require('../../services/genericScraper') as typeof import('../../services/genericScraper');

  it('reports the clean-headful profile, the process zone and both configured zones', () => {
    expect(browserLaneView({
      BROWSER_LAUNCH_MODE: 'clean-headful',
      TZ: 'America/Chicago',
      RESIDENTIAL_EGRESS_TIMEZONE: 'America/Chicago',
      DIRECT_EGRESS_TIMEZONE: 'America/New_York',
    } as NodeJS.ProcessEnv)).toEqual({
      launchMode: 'clean-headful',
      residentialTimezone: 'America/Chicago',
      directTimezone: 'America/New_York',
      processTimezone: 'America/Chicago',
      navigationTimeoutMs: 20000,
      gatedBrowsers: [],
    });
  });

  /**
   * The deployment sets only TZ and leaves the emulation vars empty: the challenge reads the PROCESS
   * zone (a UTC process never clears, whatever the page emulates), so `processTimezone: null` is the
   * silent-failure the operator is looking for — nulls in the other two are the normal state.
   */
  it('reports the headless default with nothing configured', () => {
    expect(browserLaneView({} as NodeJS.ProcessEnv)).toEqual({
      launchMode: 'headless',
      residentialTimezone: null,
      directTimezone: null,
      processTimezone: null,
      navigationTimeoutMs: 20000,
      gatedBrowsers: [],
    });
  });
});

// The raw-capture sink's counters are the ONLY signal that the asset lane is
// working: a store that answers every image request with a challenge page shows up
// as assetSkipped.notImage and nothing else. They have to reach an ops surface.
describe('createHealthRoutes — rawStore counters', () => {
  // Typed, so the fixture cannot drift from the sink: a counter added to SinkStats must
  // reach this surface, and a counter this fixture invents must exist on the sink.
  const STATS: SinkStats = {
    stored: 12,
    deduped: 3,
    failed: 0,
    skippedDisabled: 0,
    assetStored: 40,
    assetDeduped: 7,
    assetSkipped: { notImage: 118, tooLarge: 1, empty: 0, disabled: 0 },
    assetFailed: 2,
    // The admission queue's view: a backlog and a drop count are what separate
    // "the bucket is slow" from "we are dropping captures on the floor".
    queued: 9,
    // …by lane, so "375 images parked behind pages" reads differently from "375 pages backed up".
    queuedPages: 6,
    queuedAssets: 3,
    inFlight: 4,
    dropped: 2,
    droppedBytes: 1,
    // The reservation's refusals, split by the budget that held the asset: a depth
    // problem and a payload problem want different settings raised.
    assetRefusedReserve: 7,
    assetRefusedReserveDepth: 4,
    assetRefusedReserveBytes: 3,
    queuedBytes: 3145728,
    queueWaitP50: 40,
    queueWaitP95: 900,
    putP50: 310,
    putP95: 1200,
    headP50: 90,
    headP95: 400,
    // What ENDED the slow ops, and whether this process was even on the CPU while it
    // timed them: a fat putP95 over a flat lag is the bucket, over a fat lag it is us.
    timedOut: 5,
    eventLoopLagP50: 2,
    eventLoopLagP95: 180,
    eventLoopLagMax: 3100,
  };

  it('publishes the sink counters on GET /health/detailed', async () => {
    const res = await request(build({ getRawStore: () => ({ configured: true, stats: STATS }) })).get('/health/detailed');
    expect(res.status).toBe(200);
    expect(res.body.rawStore).toEqual({ configured: true, stats: STATS });
    expect(res.body.rawStore.stats).toMatchObject({ queued: 9, queuedPages: 6, queuedAssets: 3 });
    // The two readings that make a slow putP95 diagnosable rather than merely visible.
    expect(res.body.rawStore.stats).toMatchObject({ timedOut: 5, eventLoopLagP50: 2, eventLoopLagP95: 180 });
    // The high-water mark specifically: a single 3.1 s stall that no percentile can show.
    expect(res.body.rawStore.stats).toMatchObject({ eventLoopLagMax: 3100 });
  });

  it('reports the unconfigured sink rather than omitting the block', async () => {
    const res = await request(build()).get('/health/detailed');
    expect(res.body.rawStore).toEqual({ configured: false });
  });

  it('keeps rawStore on the degraded (500) response', async () => {
    const app = build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      getRawStore: () => ({ configured: true, stats: STATS }),
    });
    const res = await request(app).get('/health/detailed');
    expect(res.status).toBe(500);
    expect(res.body.rawStore).toEqual({ configured: true, stats: STATS });
  });
});

/**
 * FETCH-FAILURE LEDGER counters: whether the engine is reporting terminal fetch failures at all,
 * and how that reporting is going. A ledger nobody is writing to looks exactly like a healthy crawl
 * from outside the pod, which is the failure mode this block exists to make visible.
 */
describe('createHealthRoutes — failureLedger', () => {
  it('GET /health/detailed reports the ledger counters', async () => {
    const app = build({ getFailureLedger: () => ({ enabled: true, reported: 12, failed: 1, suppressed: 4 }) });

    const res = await request(app).get('/health/detailed');

    expect(res.status).toBe(200);
    expect(res.body.failureLedger).toEqual({ enabled: true, reported: 12, failed: 1, suppressed: 4 });
  });

  it('shows reporting OFF when no reporter was built', async () => {
    const res = await request(build()).get('/health/detailed');

    expect(res.body.failureLedger).toEqual({ enabled: false, reported: 0, failed: 0, suppressed: 0 });
  });

  it('keeps the counters on the degraded (500) response too', async () => {
    const app = build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      getFailureLedger: () => ({ enabled: true, reported: 3, failed: 0, suppressed: 0 }),
    });

    const res = await request(app).get('/health/detailed');

    expect(res.status).toBe(500);
    expect(res.body.failureLedger).toEqual({ enabled: true, reported: 3, failed: 0, suppressed: 0 });
  });
});

describe('createHealthRoutes — captureLedger (the I3 acceptance signal)', () => {
  it('GET /health/detailed reports the stored-object provenance counters', async () => {
    const app = build({ getCaptureLedger: () => ({ enabled: true, reported: 7, failed: 0, disabled: false }) });

    const res = await request(app).get('/health/detailed');

    expect(res.status).toBe(200);
    // The acceptance reads capturesReported = captureLedger.reported and captureReportFailures = .failed.
    expect(res.body.captureLedger).toEqual({ enabled: true, reported: 7, failed: 0, disabled: false });
  });

  it('shows reporting OFF (armed dark) when no capture reporter was built', async () => {
    const res = await request(build()).get('/health/detailed');
    expect(res.body.captureLedger).toEqual({ enabled: false, reported: 0, failed: 0, disabled: false });
  });

  it('surfaces the UNIMPLEMENTED self-disable, and keeps the counters on a degraded response', async () => {
    const app = build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      getCaptureLedger: () => ({ enabled: true, reported: 0, failed: 2, disabled: true }),
    });

    const res = await request(app).get('/health/detailed');

    expect(res.status).toBe(500);
    expect(res.body.captureLedger).toEqual({ enabled: true, reported: 0, failed: 2, disabled: true });
  });

  /**
   * The mfc session canary (owner rule, 2026-09-09). A stale scrape session shows up ONLY as 404s
   * that look like missing items, so the flag has to be visible somewhere an operator or the cookie
   * runbook can read it. It carries flags and timestamps, never the canary item id.
   */
  it('GET /health/detailed carries sessionCanary {site, configured, stale}', async () => {
    const app = build({ getSessionCanary: () => ({ site: 'mfc', configured: true, stale: false }) });
    const res = await request(app).get('/health/detailed');

    expect(res.status).toBe(200);
    expect(res.body.sessionCanary).toEqual({ site: 'mfc', configured: true, stale: false });
    expect(res.body.mfcSessionStale).toBe(false);   // the flat form an alert rule keys on
  });

  it('surfaces a STALE session with its reason and timestamp', async () => {
    const app = build({
      getSessionCanary: () => ({
        site: 'mfc',
        configured: true,
        stale: true,
        staleSince: '2026-09-09T04:34:00.000Z',
        staleReason: 'the NSFW canary item answered 404 while a SFW control was served',
      }),
    });
    const res = await request(app).get('/health/detailed');

    expect(res.body.sessionCanary.stale).toBe(true);
    expect(res.body.sessionCanary.staleSince).toBe('2026-09-09T04:34:00.000Z');
    expect(res.body.sessionCanary.staleReason).toContain('404');
    expect(res.body.mfcSessionStale).toBe(true);
  });

  it('keeps the session canary visible on the DEGRADED response (a stale session outlives a sick pool)', async () => {
    const app = build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      getSessionCanary: () => ({ site: 'mfc', configured: true, stale: true }),
    });
    const res = await request(app).get('/health/detailed');

    expect(res.status).toBe(500);
    expect(res.body.status).toBe('degraded');
    expect(res.body.sessionCanary).toEqual({ site: 'mfc', configured: true, stale: true });
  });
});

/**
 * IMAGE CAPTURE counters. The lane is best-effort by design — it never fails an item — so its own
 * counters are the ONLY way to tell a store that publishes no images from one whose every plate is
 * being refused. The named skips carry that difference, and they have to survive the degraded
 * response too, since a browser pool that is down is exactly when an operator goes looking.
 */
describe('createHealthRoutes — imageCapture', () => {
  const busy: ImageCaptureStats = {
    enabled: true,
    attempted: 40,
    stored: 31,
    deduped: 4,
    skipped: { policyDeny: 2, memo: 9, thumbnailRole: 12, userRole: 3, cap: 1, residentialBudget: 5, notImage: 2, tooLarge: 1, refused: 4, unsupported: 1, inFlight: 7, sinkQueueFull: 6, displayGated: 0 },
    failed: 3,
    residentialBytesToday: 12_345,
  };

  it('GET /health/detailed reports the capture counters and every named skip', async () => {
    const res = await request(build({ getImageCapture: () => busy })).get('/health/detailed');

    expect(res.status).toBe(200);
    expect(res.body.imageCapture).toEqual(busy);
  });

  it('shows the lane OFF, and WHICH half of its configuration is missing', async () => {
    const res = await request(build()).get('/health/detailed');

    expect(res.body.imageCapture).toEqual(NO_IMAGE_CAPTURE);
    // The half that is missing is the whole point: `enabled: false` next to a switch an operator
    // can see is set to `true` is otherwise an hour of staring at a ConfigMap.
    expect(res.body.imageCapture.reason).toBe('PERSIST_RAW_IMAGES is not true');
  });

  it('keeps the counters on the degraded (500) response too', async () => {
    const app = build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      getImageCapture: () => busy,
    });

    const res = await request(app).get('/health/detailed');

    expect(res.status).toBe(500);
    expect(res.body.imageCapture).toEqual(busy);
  });
});


/**
 * `cpuThrottling` — the kernel's own answer to "is this pod being given the CPU?".
 *
 * The sink's event-loop lag says this PROCESS was slow; only the cgroup counters say
 * whether that was the process's own doing or a quota stopping it. The two are read
 * together, so both have to reach the same surface.
 */
describe('createHealthRoutes — cpuThrottling', () => {
  const THROTTLED = { available: true, nrPeriods: 8102, nrThrottled: 941, throttledUsec: 20719353, readAt: '2026-09-10T18:00:00.000Z' };

  it('publishes the cgroup counters on GET /health/detailed', async () => {
    const res = await request(build({ getCpuThrottling: () => THROTTLED })).get('/health/detailed');
    expect(res.status).toBe(200);
    expect(res.body.cpuThrottling).toEqual(THROTTLED);
  });

  it('reports the absence of a cgroup rather than omitting the block', async () => {
    const res = await request(build()).get('/health/detailed');
    expect(res.body.cpuThrottling).toEqual({ available: false });
  });

  it('keeps cpuThrottling on the degraded (500) response', async () => {
    const app = build({
      getBrowserPoolHealth: async () => {
        throw new Error('pool down');
      },
      getCpuThrottling: () => THROTTLED,
    });
    const res = await request(app).get('/health/detailed');
    expect(res.status).toBe(500);
    // A pod that is being throttled is exactly the pod whose browser pool is failing,
    // so this reading has to survive the degraded response that reports it.
    expect(res.body.cpuThrottling).toEqual(THROTTLED);
  });
});


/**
 * The scrape queue's durable backing store. A queue that has silently fallen back to memory-only
 * reads IDENTICALLY to a durable one from every other health field — right up to the next repin,
 * which drops the crawler's in-flight batch as a coverage hole. So `durable` has to be named, and
 * the TRUE depth (`pending` + `leased`, which live on disk) has to be readable beside the in-memory
 * `hot/warm/cold` counts that stop at the working-set cap.
 */
describe('createHealthRoutes — queueStore', () => {
  const DURABLE = {
    durable: true,
    reason: 'ok' as const,
    path: '/var/lib/scraper/scrape-queue.db',
    quarantinedPath: null,
    lostAtStartup: 0,
    restoredAt: '2026-09-11T06:00:00.000Z',
    pending: 412,
    leased: 1,
    parked: 0,
  };

  it('publishes the queue store block on GET /health/detailed', async () => {
    const res = await request(build({ getQueueStore: () => DURABLE })).get('/health/detailed');
    expect(res.status).toBe(200);
    expect(res.body.queueStore).toEqual(DURABLE);
  });

  it('reports the in-memory fallback honestly rather than omitting the block', async () => {
    const res = await request(build()).get('/health/detailed');
    expect(res.body.queueStore).toEqual({
      durable: false,
      reason: 'disabled',
      path: null,
      quarantinedPath: null,
      lostAtStartup: 0,
      restoredAt: null,
      pending: 0,
      leased: 0,
      parked: 0,
    });
  });

  it('names WHY the store is not durable, and the path it tried', async () => {
    // `durable:false` alone cannot be acted on: the intended intermediate state while the engine
    // ships ahead of its PVC reads identically to a permissions bug. The reason is what separates them.
    for (const reason of ['dir_missing', 'not_writable', 'open_failed', 'write_failed'] as const) {
      const res = await request(
        build({
          getQueueStore: () => ({
            durable: false, reason, path: '/var/lib/scraper/scrape-queue.db', quarantinedPath: null,
            lostAtStartup: 0, restoredAt: null, pending: 0, leased: 0, parked: 0,
          }),
        })
      ).get('/health/detailed');
      expect(res.body.queueStore.reason).toBe(reason);
      expect(res.body.queueStore.path).toBe('/var/lib/scraper/scrape-queue.db');
    }
  });

  it('surfaces a recovery: still durable, but with the quarantined file and the loss count named', async () => {
    const recovered = {
      durable: true,
      reason: 'open_failed_recovered' as const,
      path: '/var/lib/scraper/scrape-queue.db',
      quarantinedPath: '/var/lib/scraper/scrape-queue.db.corrupt-2026-09-11T06-00-00-000Z',
      lostAtStartup: 7,
      restoredAt: '2026-09-11T06:00:00.000Z',
      pending: 3,
      leased: 0,
      parked: 0,
    };
    const res = await request(build({ getQueueStore: () => recovered })).get('/health/detailed');

    // lostAtStartup > 0 is the alarm: those items exist ONLY in the quarantined file now.
    expect(res.body.queueStore).toEqual(recovered);
  });

  it('keeps queueStore on the degraded (500) response', async () => {
    const app = build({
      getBrowserPoolHealth: async () => {
        throw new Error('pool down');
      },
      getQueueStore: () => DURABLE,
    });
    const res = await request(app).get('/health/detailed');
    expect(res.status).toBe(500);
    expect(res.body.queueStore).toEqual(DURABLE);
  });
});

/**
 * The hands-off list (plugin contract 0.17.0): which hosts the rulesets plugin registered as off
 * limits to Claude and its tools, read from our own system with zero upstream requests. Driven by a
 * REAL registry so the block is exactly what the registry reports; the robots summary, pins and route
 * samples stay out of it.
 */
describe('createHealthRoutes — handsOff', () => {
  const registryWithPolicies = () => {
    const registry = createExtractionRegistry();
    registry.registerHandsOffPolicy({
      siteId: 'alpha',
      hosts: ['alpha.example.test'],
      handsOff: true,
      tier: 'FULL_BAR',
      summary: { tier: 'FULL_BAR', namedTokens: ['examplebot'], fullBarTokens: ['examplebot'], routeBarTokens: [], crawlDelayTokens: [], contentSignals: ['ai-train=no'] },
      pins: [{ url: 'https://alpha.example.test/robots.txt', sha256: 'c'.repeat(64), fetchedAt: '2026-09-29T00:00:00.000Z' }],
      routeSamples: ['https://alpha.example.test/item/1'],
      policyVersion: 'policy-2026-09-29',
    });
    registry.registerHandsOffPolicy({
      hosts: ['denied.example.test'],
      handsOff: true,
      denied: true,
      tier: 'NOT_NAMED',
      summary: { tier: 'NOT_NAMED', namedTokens: [], fullBarTokens: [], routeBarTokens: [], crawlDelayTokens: [], contentSignals: [] },
      pins: [],
      routeSamples: [],
      policyVersion: 'policy-2026-09-29',
    });
    return registry;
  };
  const EXPECTED = [
    { siteId: 'alpha', hosts: ['alpha.example.test'], tier: 'FULL_BAR', handsOff: true, denied: false, policyVersion: 'policy-2026-09-29' },
    { siteId: null, hosts: ['denied.example.test'], tier: 'NOT_NAMED', handsOff: true, denied: true, policyVersion: 'policy-2026-09-29' },
  ];

  it('GET /health/detailed carries handsOff [{siteId, hosts, tier, handsOff, denied, policyVersion}] and no robots detail', async () => {
    const registry = registryWithPolicies();
    const res = await request(build({ listHandsOff: () => registry.handsOffView() })).get('/health/detailed');

    expect(res.status).toBe(200);
    expect(res.body.handsOff).toEqual(EXPECTED);
    expect(JSON.stringify(res.body)).not.toContain('c'.repeat(64));
    expect(JSON.stringify(res.body)).not.toContain('ai-train=no');
  });

  it('reports handsOff: [] when no plugin registered a policy (an older plugin, or none loaded yet)', async () => {
    const res = await request(build({ listHandsOff: () => createExtractionRegistry().handsOffView() })).get('/health/detailed');

    expect(res.status).toBe(200);
    expect(res.body.handsOff).toEqual([]);
  });

  it('keeps handsOff on the degraded (500) response (the list matters most when the pod is sick)', async () => {
    const registry = registryWithPolicies();
    const app = build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      listHandsOff: () => registry.handsOffView(),
    });
    const res = await request(app).get('/health/detailed');

    expect(res.status).toBe(500);
    expect(res.body.status).toBe('degraded');
    expect(res.body.handsOff).toEqual(EXPECTED);
  });
});

/**
 * Which plugins loaded and which were refused at startup. It tells the two readings of handsOff: []
 * apart (a plugin that registered no policy vs. a plugin that was refused), and explains a queueStore
 * reading `held`. Names and versions only: the refusal itself is in the pod log, never on this
 * unauthenticated endpoint.
 */
describe('createHealthRoutes — plugins', () => {
  const VIEW = { loaded: [{ name: 'rules-plugin', version: '0.9.32' }], refused: [{ name: 'broken-plugin', version: '1.0.0' }] };

  it('GET /health/detailed lists the loaded and the refused plugins', async () => {
    const res = await request(build({ listPlugins: () => VIEW })).get('/health/detailed');

    expect(res.status).toBe(200);
    expect(res.body.plugins).toEqual(VIEW);
  });

  it('keeps plugins on the degraded (500) response', async () => {
    const res = await request(build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      listPlugins: () => VIEW,
    })).get('/health/detailed');

    expect(res.status).toBe(500);
    expect(res.body.plugins).toEqual(VIEW);
  });
});

/**
 * The shared host clock's SEND-TIME observer (QB-U30a): per store host, the sends of the trailing hour
 * by caller, the smallest gap between two sends and how many gaps were under the floor. It reads the
 * same whether the clock is on or off (off = the live negative control).
 */
describe('createHealthRoutes — hostClock', () => {
  const VIEW = {
    mode: 'hosts' as const,
    hosts: [{
      host: 'myfigurecollection.net', floorMs: 7000, clocked: true,
      sends60m: { queue: 3, image: 6, ...U30B_SENDS }, minGapMs60m: 7000, underFloor60m: 0, ...U30B_FIELDS, lastSendAt: '2026-10-06T05:00:00.000Z',
    }],
  };

  it('GET /health/detailed carries the hostClock block', async () => {
    const res = await request(build({ getHostClock: () => VIEW })).get('/health/detailed');

    expect(res.status).toBe(200);
    expect(res.body.hostClock).toEqual(VIEW);
  });

  it('keeps hostClock on the degraded (500) response', async () => {
    const res = await request(build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      getHostClock: () => VIEW,
    })).get('/health/detailed');

    expect(res.status).toBe(500);
    expect(res.body.hostClock).toEqual(VIEW);
  });
});

/**
 * The engine's maxPages guard (QB-U24, SCRAPE_CATALOG_MAX_PAGES_GUARD): per guarded store, how many
 * /catalog pages above the profile's maxPages it answered exhausted WITHOUT a store fetch in the trailing
 * hour. QB-U26's acceptance reads `maxPagesGuarded60m` here.
 */
describe('createHealthRoutes — maxPagesGuard', () => {
  const VIEW = {
    mode: 'stores' as const,
    stores: [{ siteId: 'mfc', maxPagesGuarded60m: 1, lastGuardedAt: '2026-10-07T03:30:00.000Z' }],
  };

  it('GET /health/detailed carries the maxPagesGuard block', async () => {
    const res = await request(build({ getMaxPagesGuard: () => VIEW })).get('/health/detailed');

    expect(res.status).toBe(200);
    expect(res.body.maxPagesGuard).toEqual(VIEW);
  });

  it('keeps maxPagesGuard on the degraded (500) response', async () => {
    const res = await request(build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      getMaxPagesGuard: () => VIEW,
    })).get('/health/detailed');

    expect(res.status).toBe(500);
    expect(res.body.maxPagesGuard).toEqual(VIEW);
  });
});

/**
 * The queue's POOL-SELECT dispatch (QB-U19): per host its mode (pool | fifo-excluded | fifo-off) and the
 * trailing hour's pick counters, plus agedCount. Present with zeros when SCRAPE_POOL_SELECT is off.
 */
describe('createHealthRoutes — pool', () => {
  const VIEW = {
    scope: 'all-except' as const,
    malformed: false,
    hosts: [
      {
        host: 'hpoi.net', mode: 'pool' as const, picks60m: 300, topBucketShare60m: 0.5, uniformPicks60m: 9, agedPicks60m: 200,
        agedShare60m: 0.667, forcedPicks60m: 0, agedCount: 4, p99WaitH60m: 12.2, maxWaitH60m: 14.1, redraws60m: 30,
        scanFallbacks60m: 2, retryPicks60m: 7,
      },
      {
        host: 'myfigurecollection.net', mode: 'fifo-excluded' as const, picks60m: 0, topBucketShare60m: 0, uniformPicks60m: 0,
        agedPicks60m: 0, agedShare60m: 0, forcedPicks60m: 0, agedCount: 0, p99WaitH60m: 0, maxWaitH60m: 0, redraws60m: 0,
        scanFallbacks60m: 0, retryPicks60m: 0,
      },
    ],
  };

  it('GET /health/detailed carries the pool block', async () => {
    const res = await request(build({ getPool: () => VIEW })).get('/health/detailed');

    expect(res.status).toBe(200);
    expect(res.body.pool).toEqual(VIEW);
  });

  it('keeps the pool block on the degraded (500) response', async () => {
    const res = await request(build({
      getBrowserPoolHealth: async () => { throw new Error('pool down'); },
      getPool: () => VIEW,
    })).get('/health/detailed');

    expect(res.status).toBe(500);
    expect(res.body.pool).toEqual(VIEW);
  });

  it('off: the block is present with an off scope', async () => {
    const res = await request(build()).get('/health/detailed');

    expect(res.body.pool).toEqual({ scope: 'off', malformed: false, hosts: [] });
  });
});

describe('GET /health/detailed listingReport (U6)', () => {
  it('carries the list report counters on the healthy and the degraded response, and has no key without the dep', async () => {
    const { listingReportView } = await import('../../services/listingReport');
    const view = { ...listingReportView(), enabled: true, stores: ['shop'], sent: 3 };
    const ok = await request(build({ getListingReport: () => view })).get('/health/detailed');
    expect(ok.body.listingReport).toEqual(view);
    const degraded = await request(build({ getListingReport: () => view, getBrowserPoolHealth: async () => { throw new Error('pool down'); } })).get('/health/detailed');
    expect([degraded.status, degraded.body.listingReport]).toEqual([500, view]);
    expect((await request(build()).get('/health/detailed')).body).not.toHaveProperty('listingReport');
  });
});
