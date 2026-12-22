/**
 * Health routes — the service's liveness/health surface, extracted from index.ts as an injected
 * route factory (the same shape as createLookupRoute / createIngestRouter / createResolveRoute) so it
 * can be unit-tested without booting the server or the browser pool.
 *
 * Contract preserved exactly:
 *   - GET /         → { service, version, status:'healthy' }   (Docker health check)
 *   - GET /health   → same
 *   - GET /version  → { name, version, status:'ok' }
 *   - GET /health/detailed → the above + browserPool health + a timestamp, and ADDITIVELY
 *     `residentialEgress: {configured, proxy?}` (the residential proxy; its host:port only under
 *     RESIDENTIAL_EGRESS_HEALTH_DETAIL, credentials always stripped),
 *     `browserLane: {launchMode, residentialTimezone, directTimezone, processTimezone,
 *     navigationTimeoutMs, gatedBrowsers}`,
 *     `challengeCooldowns: [{host, remainingMs, reason}]` (the per-host CF cooldowns currently open),
 *     `challengeHistory: [{host, open, lastOpenedAt, lastWindowMin, lastReason, streak, lastClearedAt,
 *     challenged60m, queueFastFails60m}]` (each host's LAST window, open or closed, so a window that
 *     closed before the check still shows, and real challenged responses counted apart from fast-fails),
 *     `hostPauses: [{host, remainingMs, reason}]` (the open pauses of SCRAPE_HOST_PAUSE hosts after a
 *     plain 429; never listed in the two above, which mean a bot check),
 *     `rawStore: {configured, stats?}` (the raw-capture sink's counters — page + asset lanes,
 *     plus its admission queue: `queued` (with its lane split `queuedPages` / `queuedAssets`, so
 *     images parked behind pages read differently from pages backed up), `inFlight`, `dropped`, `assetRefusedReserve` (images
 *     held back so page bodies keep their share of the queue — deferred, not lost, where a
 *     `dropped` page IS lost — split as `assetRefusedReserveDepth` / `assetRefusedReserveBytes`
 *     by the budget that held them, so the operator knows whether RAW_STORE_QUEUE_MAX or
 *     RAW_STORE_QUEUE_MAX_BYTES is the one to raise), and the `queueWaitP50/P95` vs
 *     `headP50/P95` + `putP50/P95` split that says whether a slow lane is a slow BUCKET or a
 *     backlog behind it — the op percentiles sample failures too, so a lane timing out on every
 *     upload cannot report the same fast p95 as a healthy one),
 *     `imageCapture: {enabled, attempted, stored, deduped, skipped{…, sinkQueueFull}, failed, residentialBytesToday}`
 *     (the image capture hook's counters — a best-effort lane that stores nothing looks exactly like
 *     an idle one from outside, so the NAMED skips are the signal: a deny list, an exhausted home
 *     line, or a CDN answering every plate with a block page each read differently here),
 *     `failureLedger: {enabled, reported, failed, suppressed}` (the durable fetch-failure ledger's
 *     reporting counters — a ledger nobody is writing to is otherwise invisible),
 *     `queueStore: {durable, reason, path, quarantinedPath, lostAtStartup, restoredAt, pending,
 *     leased, parked}` (the scrape queue's durable backing store — `durable:false` means a restart
 *     WILL drop queued items, which is invisible from every other reading, and `reason` is what
 *     separates a deliberate state from a silent failure: `dir_missing` is the INTENDED intermediate
 *     while the engine ships ahead of its PVC, while `not_writable` / `open_failed` / `write_failed`
 *     are faults. `pending`/`leased` are the TRUE depth: the in-memory `hot/warm/cold` counts stop at
 *     the working-set cap while the rest sits on disk, and they stay readable even after a runtime
 *     write degradation because those rows are still there for the next process),
 *     `sessionCanary: {site, configured, stale, staleSince?, staleReason?}` plus the flat
 *     `mfcSessionStale` boolean it mirrors (the mfc scrape session's entitlement flag — a session
 *     that lost its NSFW entitlement shows up ONLY as 404s that look like missing items, so the
 *     operator needs it named; the flat form is what an alert rule keys on, and the canary item id
 *     is never exposed)
 *     and `cfCookies: [{host, cookieNames, userAgentPinned, loadedAt, mintedAt?, expiresAt?, stale,
 *     staleSince?, staleReason?, sessionLost, sessionLostSince?, sessionLostReason?}]` (the stored-cookie
 *     jar's per-host view — cookie NAMES only, never a value; `stale` = the host still served a
 *     challenge with its stored cookies → re-mint; `sessionLost` = a login-gated image host answered
 *     as logged out, sticky until new cookie values load → re-mint the login), plus the flat
 *     `cookieSessionLost: [host]` it mirrors,
 *     and `handsOff: [{siteId, hosts, tier, handsOff, denied, policyVersion}]` (the hands-off
 *     policies the rulesets plugin registered — the hosts Claude and its tools never contact — read
 *     from our own system with zero upstream requests; `[]` when no plugin registered any), and
 *     `plugins: {loaded: [{name, version}], refused: [{name, version}]}` (which plugins loaded at
 *     startup and which were refused — it tells a plugin with no policy from a refused plugin, and
 *     explains a queueStore `held`; why a plugin was refused stays in the pod log), and
 *     `hostClock: {mode, hosts: [{host, floorMs, clocked, sends60m: {<caller>: n}, minGapMs60m,
 *     underFloor60m, constrainedGaps60m, meanConstrainedGapMs60m, clockRefusals60m: {<caller>: n},
 *     listingFetchP99Ms60m, lookupP95Ms60m, lastSendAt, answers?: {since, figure: {<status>: n}, list,
 *     other}}]}` (`answers` = totals since the process started; the rest is the shared host clock's send-time
 *     observer: per store host, the trailing hour of requests measured at the instant each was handed
 *     to its transport — with the clock off too, so it is the live negative control for
 *     SCRAPE_HOST_CLOCK; callers queue, image, catalogListing, catalogSeed, catalogRotating, resolve,
 *     scrape, lookup, fetchBody, sessionPrime, pluginRoute), and
 *     `maxPagesGuard: {mode, stores: [{siteId, maxPagesGuarded60m, lastGuardedAt}]}` (the engine's
 *     SCRAPE_CATALOG_MAX_PAGES_GUARD: per store, the /catalog pages above the profile's maxPages it answered
 *     exhausted WITHOUT a store fetch in the trailing hour), and
 *     `pool: {scope, malformed, hosts: [{host, mode, picks60m, topBucketShare60m, uniformPicks60m,
 *     agedPicks60m, agedShare60m, forcedPicks60m, agedCount, p99WaitH60m, maxWaitH60m, redraws60m,
 *     scanFallbacks60m, retryPicks60m}]}` (the queue's POOL-SELECT dispatch per host, QB-U19: which
 *     hosts SCRAPE_POOL_SELECT pools, and the trailing hour of their picks; zeros when off), and
 *     `listingReport: {enabled, stores, disabled, inFlight, sent, outcomes, unreadable, acked, skipped, retried,
 *     lost, lostBy: {spine, messageTooLarge, shutdown}, invalid, spineFault}` (SCRAPE_CATALOG_REPORT_LISTS, U6: the
 *     list pages sent to the spine and why the rest were not; `enabled: false` with zeros when off).
 *     A browser-pool-health failure still degrades to 500, now carrying { status:'degraded',
 *     challengeCooldowns, cfCookies, error } — both lists survive (neither lister can throw).
 */
import { Router, type Request, type Response } from 'express';
import type { CooldownHistoryView, CooldownView } from '../services/challengeCooldown.js';
import type { CfCookieHostView } from '../services/cookieJar.js';
import type { BrowserLaneView } from '../services/genericScraper.js';
import type { RawStoreView } from '../services/s3ObjectStore.js';
import type { FetchFailureReportView } from '../services/failureReporter.js';
import type { CaptureReportView } from '../services/captureReporter.js';
import type { ImageCaptureStats } from '../services/images/imageCaptureHook.js';
import type { SessionCanaryView } from '../services/sessionCanary.js';
import type { CpuThrottlingView } from '../services/cpuThrottling.js';
import type { QueueStoreView } from '../services/scrapeQueue.js';
import type { HandsOffView } from '../services/extractionRegistry.js';
import type { PluginsView } from '../services/pluginBootstrap.js';
import type { HostClockView } from '../services/hostClock.js';
import type { MaxPagesGuardView } from '../services/maxPagesGuard.js';
import type { PoolView } from '../services/poolDispatch.js';
import type { ListingReportView } from '../services/listingReport.js';

export interface HealthDeps {
  /** The service version (package.json). */
  version: string;
  /** Browser-pool health snapshot (BrowserPool.getHealth). Awaited; a throw → 500 degraded. */
  getBrowserPoolHealth: () => Promise<unknown>;
  /** Currently-open per-host challenge cooldowns (getChallengeCooldown().list()). */
  listChallengeCooldowns: () => CooldownView[];
  /** Each host's last window, open or closed (getChallengeCooldown().history()). */
  listChallengeHistory: () => CooldownHistoryView[];
  /** The open SCRAPE_HOST_PAUSE pauses (getChallengeCooldown().pauses()): a 429, never a bot check. */
  listHostPauses?: () => CooldownView[];
  /** The stored-cookie jar's per-host view (getCfCookieStore().view()) — names and flags, never values. */
  listCfCookies: () => CfCookieHostView[];
  /**
   * The residential-egress view (residentialEgressView()): whether a residential proxy is configured
   * and — only under RESIDENTIAL_EGRESS_HEALTH_DETAIL — its `scheme://host:port`. This endpoint is
   * unauthenticated, so the egress ENDPOINT is opt-in, and credentials are stripped at the source
   * since RESIDENTIAL_PROXY_URL may carry `user:password@`.
   */
  getResidentialEgress: () => { configured: boolean; proxy?: string };
  /**
   * The browser lane's live configuration (browserLaneView()): the launch profile, the PROCESS
   * timezone (the one a Cloudflare challenge actually reads), the zone each egress emulates on top
   * of it, and the live per-egress challenge browsers. Pure config + counters — nothing secret.
   */
  getBrowserLane: () => BrowserLaneView;
  /**
   * The raw-capture sink's view (rawStoreView()): whether a sink was built at all and
   * its counters. These are the only signal that the capture lanes are working — an
   * asset lane whose every body is refused as notImage otherwise looks exactly like an
   * idle one. Counters only, nothing secret; the reader never throws.
   */
  getRawStore: () => RawStoreView;
  /**
   * The fetch-failure ledger's reporting counters (fetchFailureReportView()): whether reporting is
   * wired at all (INGEST_BASE_URL + the REPORT_FETCH_FAILURES kill switch), how many rows the spine
   * took, how many reports it never took, and how many cooldown skips were deliberately not
   * re-reported inside an open window. Pure counters — a silent ledger is otherwise invisible.
   */
  getFailureLedger: () => FetchFailureReportView;
  /**
   * The stored-object provenance ledger's counters (captureReportView()): whether capture reporting
   * is armed at all (INGEST_BASE_URL + REPORT_CAPTURES, OFF by default), how many objects the spine
   * acknowledged, how many reports it never took, and whether ReportCapture came back UNIMPLEMENTED
   * (the reporter self-disables for the process). This is the acceptance signal — `capturesReported`
   * should climb and `captureReportFailures` stay 0 once the server handler is deployed and the flag
   * is armed. Pure counters — a silent ledger is otherwise invisible.
   */
  getCaptureLedger: () => CaptureReportView;
  /**
   * The image capture hook's counters (imageCaptureView()): whether the lane is switched on at all
   * (PERSIST_RAW_IMAGES), how many originals it stored, and — the part that matters — WHY the rest
   * were not fetched. Image capture is deliberately best-effort and never fails an item, so an
   * operator has no other way to tell "no store publishes images" from "every image is being denied".
   * Counters only, nothing secret; the reader never throws.
   */
  getImageCapture: () => ImageCaptureStats;
  /**
   * The mfc session canary's flag (sessionCanaryView()): whether an entitlement canary is configured
   * and whether the last conclusive round showed the session had lost its entitlement (→ re-mint the
   * cookies). Flags and timestamps only — never the canary item id.
   */
  getSessionCanary: () => SessionCanaryView;
  /**
   * The cgroup's CPU throttling counters (cpuThrottlingView()): whether the KERNEL is
   * holding this process off the CPU. Read beside the sink's `eventLoopLagMax`, it is
   * what separates "this process is doing too much work" from "this process is not being
   * given the CPU to do it" — the two look identical in every latency the pod reports,
   * and they want opposite remedies. Kernel counters only, nothing secret; never throws.
   */
  getCpuThrottling: () => CpuThrottlingView;
  /**
   * The scrape queue's durable backing store (getScrapeQueue().getQueueStoreView()): whether the
   * queue survives a restart at all, where it is written, when it was last reconciled, and the TRUE
   * depth (`pending` + `leased`) rather than the in-memory tiers' bounded view. A queue that has
   * silently fallen back to memory-only looks identical to a durable one from every other reading —
   * right up to the next repin, which drops the crawler's batch as a coverage hole. Never throws.
   */
  getQueueStore: () => QueueStoreView;
  /**
   * The hands-off policies the plugins registered (ExtractionRegistryImpl.handsOffView()): per policy
   * its siteId (null for a host-only entry), hosts, robots tier, the handsOff decision, the denied
   * flag and the policy version — never the robots summary, pins or route samples. `[]` before the
   * plugins load and when no plugin registered any. Never throws.
   */
  listHandsOff: () => HandsOffView[];
  /**
   * Which plugins loaded at startup and which were refused (pluginBootstrap's pluginsView): names and
   * versions only. Both lists empty before the plugins load. Never throws.
   */
  listPlugins: () => PluginsView;
  /**
   * The shared host clock's send-time observer (getHostClock().view(now), QB-U30a/U30b): `mode` (off |
   * all | all-except | hosts) and, per store host, `{host, floorMs, clocked, sends60m: {<caller>: n},
   * minGapMs60m, underFloor60m, constrainedGaps60m, meanConstrainedGapMs60m, clockRefusals60m:
   * {<caller>: n}, listingFetchP99Ms60m, lookupP95Ms60m, lastSendAt}` over the trailing hour, measured
   * at the instant each request was handed to its transport. It reads the same with the clock off (the
   * live negative control). Counters only, under 1 KB per host; never throws.
   */
  getHostClock: () => HostClockView;
  /**
   * The engine's maxPages guard (getMaxPagesGuard().view(now), QB-U24): `mode` (off | all | stores) and, per
   * store, `{siteId, maxPagesGuarded60m, lastGuardedAt}` — the listing pages above the profile's maxPages
   * answered exhausted without a store fetch in the trailing hour. Counters only; never throws.
   */
  getMaxPagesGuard: () => MaxPagesGuardView;
  /**
   * The queue's POOL-SELECT dispatch (getScrapeQueue().getPoolView(now), QB-U19): SCRAPE_POOL_SELECT as
   * parsed (`scope`, `malformed`) and, per host, `{host, mode: pool | fifo-excluded | fifo-off,
   * picks60m, topBucketShare60m, uniformPicks60m, agedPicks60m, agedShare60m, forcedPicks60m, agedCount,
   * p99WaitH60m, maxWaitH60m, redraws60m, scanFallbacks60m, retryPicks60m}` over the trailing hour.
   * Zeros for a FIFO host (and every host when the knob is off). Counters only, never throws.
   */
  getPool: () => PoolView;
  /**
   * The list report's counters (listingReportView(), U6): pages sent to the spine by outcome, the acks, and why the
   * rest were not sent. Optional: absent = no `listingReport` key. Counters only; never throws.
   */
  getListingReport?: () => ListingReportView;
}

export function createHealthRoutes(deps: HealthDeps): Router {
  const router = Router();

  const healthResponse = () => ({ service: 'scraper', version: deps.version, status: 'healthy' });
  // Flat, like mfcSessionStale: the hosts whose login is gone, for a rule to key on without a filter.
  const sessionLostHosts = () => deps.listCfCookies().filter(view => view.sessionLost).map(view => view.host);

  // Root endpoint for health checks (Docker health checks hit this)
  router.get('/', (_req: Request, res: Response) => {
    res.json(healthResponse());
  });

  router.get('/health', (_req: Request, res: Response) => {
    res.json(healthResponse());
  });

  // Detailed health endpoint with browser pool status + open challenge cooldowns + the stored-cookie
  // view (for debugging / the operator's re-mint signal)
  router.get('/health/detailed', async (_req: Request, res: Response) => {
    try {
      const browserPool = await deps.getBrowserPoolHealth();
      res.json({
        ...healthResponse(),
        browserPool,
        challengeCooldowns: deps.listChallengeCooldowns(),
        challengeHistory: deps.listChallengeHistory(),
        hostPauses: deps.listHostPauses?.() ?? [],
        cfCookies: deps.listCfCookies(),
        cookieSessionLost: sessionLostHosts(),
        residentialEgress: deps.getResidentialEgress(),
        browserLane: deps.getBrowserLane(),
        rawStore: deps.getRawStore(),
        imageCapture: deps.getImageCapture(),
        failureLedger: deps.getFailureLedger(),
        captureLedger: deps.getCaptureLedger(),
        queueStore: deps.getQueueStore(),
        sessionCanary: deps.getSessionCanary(),
        mfcSessionStale: deps.getSessionCanary().stale,
        cpuThrottling: deps.getCpuThrottling(),
        handsOff: deps.listHandsOff(),
        plugins: deps.listPlugins(),
        hostClock: deps.getHostClock(),
        maxPagesGuard: deps.getMaxPagesGuard(),
        pool: deps.getPool(),
        ...(deps.getListingReport ? { listingReport: deps.getListingReport() } : {}),
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      res.status(500).json({
        ...healthResponse(),
        status: 'degraded',
        challengeCooldowns: deps.listChallengeCooldowns(),
        challengeHistory: deps.listChallengeHistory(),
        hostPauses: deps.listHostPauses?.() ?? [],
        cfCookies: deps.listCfCookies(),
        cookieSessionLost: sessionLostHosts(),
        residentialEgress: deps.getResidentialEgress(),
        browserLane: deps.getBrowserLane(),
        rawStore: deps.getRawStore(),
        imageCapture: deps.getImageCapture(),
        failureLedger: deps.getFailureLedger(),
        captureLedger: deps.getCaptureLedger(),
        // A queue that is not durable is a coverage risk that outlives the pool outage being
        // reported here, so this reading survives the degraded response too.
        queueStore: deps.getQueueStore(),
        sessionCanary: deps.getSessionCanary(),
        mfcSessionStale: deps.getSessionCanary().stale,
        // A throttled pod is exactly the pod whose browser pool is failing, so this
        // reading must survive the degraded response that reports it.
        cpuThrottling: deps.getCpuThrottling(),
        // Which hosts are off limits matters most when the pod is sick and someone goes looking.
        handsOff: deps.listHandsOff(),
        plugins: deps.listPlugins(),
        // Whether MFC is being sent to under its floor matters most when the pod is sick, too.
        hostClock: deps.getHostClock(),
        maxPagesGuard: deps.getMaxPagesGuard(),
        // So do waits past the age cap and forced picks (the starvation alarm's inputs).
        pool: deps.getPool(),
        ...(deps.getListingReport ? { listingReport: deps.getListingReport() } : {}),
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  });

  // Version endpoint
  router.get('/version', (_req: Request, res: Response) => {
    res.json({ name: 'scraper', version: deps.version, status: 'ok' });
  });

  return router;
}
