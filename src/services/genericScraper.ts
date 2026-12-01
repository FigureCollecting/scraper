/**
 * genericScraper — the browser lane's Chrome lifecycle: the pooled browsers, the long-lived
 * per-egress CHALLENGE browsers, per-request contexts, and the selector-driven `scrapeGeneric` fetch.
 *
 * THE LAUNCH PROFILE IS THE ANTI-DETECTION STRATEGY. There is no stealth plugin any more (dropped
 * 2026-09-07 with puppeteer-extra). Measured against the Cloudflare-gated cohort (anitoysgk.com,
 * hobby-genki.com, sugotoys.com.au), the ONLY configuration that clears their NON-interactive JS
 * challenge with no human and no solver is a real, current Chrome launched CLEAN:
 *
 *   BROWSER_LAUNCH_MODE=clean-headful  →  headless: false, rendering on `--ozone-platform=headless`
 *   (no X server, no Xvfb), `--enable-automation` removed from the default args, `defaultViewport:
 *   null`, and the minimal flag list in CLEAN_HEADFUL_ARGS — nothing else.
 *
 * What FAILS, all measured the same day: `headless: true` with any user agent; puppeteer-extra's
 * stealth plugin on an older Chrome; and — silently, which is the dangerous one — the correct setup
 * with the browser's timezone left on UTC (the container default; any real named zone passes, even
 * one far from the exit IP). A UTC browser simply never clears; nothing errors.
 *
 * The rest of the lane follows from that:
 *   - TIMEZONE: the deciding one is the PROCESS zone (the container's `TZ`), NOT a page override.
 *     Measured 2026-09-07: a UTC process never clears even with `page.emulateTimezone` set to a real
 *     zone, because the interstitial's cross-origin frame reads the process zone; a non-UTC process
 *     clears with or without an override. `RESIDENTIAL_EGRESS_TIMEZONE` / `DIRECT_EGRESS_TIMEZONE`
 *     remain as optional per-page cosmetics (browserTimezone.ts), unset by default and by the deploy.
 *   - NO cosmetic overrides in clean-headful mode: the lane does not rewrite the UA of a current Chrome
 *     to a stale `Chrome/127` string (client hints would contradict it, and Cloudflare binds the
 *     clearance it issues to the UA), and does not override the device metrics of a window that
 *     already has the size the flags asked for. A store that DECLARES a UA still gets it.
 *   - CHALLENGE-GATED HOSTS ride a dedicated long-lived browser per EGRESS (gatedBrowsers.ts), and
 *     are fetched in NEW TABS of its DEFAULT context. A `createBrowserContext` page never clears the
 *     challenge at all (measured 2026-09-07, with its traffic demonstrably leaving the right IP) —
 *     the DevTools-created context is itself the tell — while a default-context tab clears in 8-9 s
 *     and hands its clearance to every later tab. The residential browser carries `--proxy-server`
 *     as a LAUNCH argument, since a default context has no per-context proxy.
 * The pooled/headless profile is unchanged and remains the default — CI, tests and every non-gated
 * store behave exactly as before.
 */
import puppeteer, { Browser, BrowserContext, Page } from 'puppeteer';
import zlib from 'zlib';
import crypto from 'crypto';
import { sanitizeForLog, sanitizeObjectForLog, capWaitTime, truncateString, MAX_STRING_LENGTH } from '../utils/security.js';
import { resolveNavTimeoutMs } from './browserNavTimeout.js';
import { applyEgressTimezone, selectEgressTimezone } from './browserTimezone.js';
import {
  GATED_RELAUNCH_RETRY_MS,
  GATED_RSS_SAMPLE_MS,
  gatedBrowserView,
  gatedProofRetryDelayMs,
  gateGatedRelaunch,
  newGatedLaneStats,
  noteCarriedProofFailure,
  noteGatedRelaunch,
  filterCarriedCookies,
  resolveGatedMaxAgeMs,
  resolveGatedMaxRssBytes,
  resolveGatedNavFailureStreak,
  resolveRelaunchGateLimits,
  type EgressKind,
  type GatedBrowserEntry,
  type GatedBrowserProof,
  type GatedBrowserView,
  type GatedLaneStats,
  type GatedRelaunchReason,
  type RelaunchGateLimits,
} from './gatedBrowsers.js';
import { readCgroupMemoryLimitBytes, readProcessTreeMemory, type ProcessTreeMemory } from './browserRss.js';

export interface ScrapedData {
  imageUrl?: string;
  manufacturer?: string;
  name?: string;
  scale?: string;
  // Raw HTML capture (only populated when PERSIST_RAW_HTML=true; scraper never persists
  // this itself, it is only emitted on outbound payloads for the consumer to store)
  rawHtmlGz?: string;       // Base64-encoded gzip of the raw page HTML at scrape time
  htmlSha?: string;         // SHA-256 hex digest of the raw (uncompressed) page HTML
  rawHtmlBytes?: number;    // Byte length of the raw (uncompressed) page HTML
  [key: string]: any;       // Allow additional fields
}

export interface ScrapeConfig {
  imageSelector?: string;
  manufacturerSelector?: string;
  nameSelector?: string;
  scaleSelector?: string;
  cloudflareDetection?: {
    titleIncludes?: string[];
    bodyIncludes?: string[];
  };
  waitTime?: number; // milliseconds to wait after page load
  userAgent?: string;
}

// Enhanced fuzzy string matching for robust Cloudflare detection
function fuzzyMatchesPattern(text: string, pattern: string, threshold: number = 0.8): boolean {
  if (!text || !pattern) return false;

  // Normalize both strings: lowercase, trim, remove extra whitespace
  const normalizedText = text.toLowerCase().trim().replace(/\s+/g, ' ');
  const normalizedPattern = pattern.toLowerCase().trim().replace(/\s+/g, ' ');

  // Exact match after normalization
  if (normalizedText.includes(normalizedPattern)) {
    return true;
  }

  // Character-level fuzzy matching for typos and variations
  const similarity = calculateSimilarity(normalizedText, normalizedPattern);
  return similarity >= threshold;
}

export function calculateSimilarity(str1: string, str2: string): number {
  // Truncate first to ensure consistency with getEditDistance
  const s1 = truncateString(str1, MAX_STRING_LENGTH);
  const s2 = truncateString(str2, MAX_STRING_LENGTH);

  const longer = s1.length > s2.length ? s1 : s2;
  const shorter = s1.length > s2.length ? s2 : s1;

  if (longer.length === 0) return 1.0;

  const editDistance = getEditDistance(longer, shorter);
  return (longer.length - editDistance) / longer.length;
}

export function getEditDistance(str1: string, str2: string): number {
  // Truncate strings to prevent O(n²) DoS attacks from unbounded loop iterations
  const s1 = truncateString(str1, MAX_STRING_LENGTH);
  const s2 = truncateString(str2, MAX_STRING_LENGTH);

  const matrix = Array(s2.length + 1).fill(null).map(() => Array(s1.length + 1).fill(null));

  for (let i = 0; i <= s1.length; i++) {
    matrix[0][i] = i;
  }

  for (let j = 0; j <= s2.length; j++) {
    matrix[j][0] = j;
  }

  for (let j = 1; j <= s2.length; j++) {
    for (let i = 1; i <= s1.length; i++) {
      if (s1[i - 1] === s2[j - 1]) {
        matrix[j][i] = matrix[j - 1][i - 1];
      } else {
        matrix[j][i] = Math.min(
          matrix[j - 1][i - 1] + 1, // substitution
          matrix[j][i - 1] + 1,     // insertion
          matrix[j - 1][i] + 1      // deletion
        );
      }
    }
  }

  return matrix[s2.length][s1.length];
}

// Enhanced Cloudflare detection with comprehensive pattern library
function detectCloudflareChallenge(title: string, bodyText: string, patterns: { titleIncludes?: string[], bodyIncludes?: string[] }): boolean {
  const expandedTitlePatterns = [
    ...(patterns.titleIncludes || []),
    // Core Cloudflare patterns
    'Just a moment',
    'Please wait',
    'Checking your browser',
    'DDoS protection',
    'Security check',
    'Verifying you are human',
    'Challenge in progress',
    'Browser check',
    // Language variations
    'Un moment',
    'Bitte warten',
    'Espere por favor',
    'Attendere prego',
    'しばらくお待ちください',
    // Common variations and typos
    'Just a sec',
    'Hold on',
    'Wait a moment',
    'One moment please',
    // Cloudflare-specific
    'Cloudflare',
    'CF-RAY',
    'Ray ID'
  ];

  const expandedBodyPatterns = [
    ...(patterns.bodyIncludes || []),
    // Core challenge text
    'Just a moment',
    'Please wait while we verify',
    'Checking your browser before accessing',
    'This process is automatic',
    'Your browser will redirect automatically',
    'Please enable JavaScript and cookies',
    'Please turn JavaScript on and reload the page',
    'DDoS protection by Cloudflare',
    'Performance & security by Cloudflare',
    'Your IP',
    'Ray ID',
    'Cloudflare Ray ID',
    // Anti-bot messages
    'verify you are a human',
    'verify that you are not a robot',
    'prove you are human',
    'human verification',
    'bot detection',
    'automated requests',
    // Browser-specific messages
    'Please enable cookies',
    'JavaScript required',
    'Please enable JavaScript',
    'browser does not support JavaScript',
    'cookies disabled',
    // Additional security messages
    'Security service',
    'Website is under attack mode',
    'High security',
    'Browser integrity check',
    'Challenge page',
    'Access denied',
    'Forbidden',
    'blocked by security policy',
    // Language variations
    'Por favor espere',
    'Veuillez patienter',
    'Bitte warten Sie',
    'お待ちください',
    '请等待'
  ];

  // Check title patterns with fuzzy matching
  for (const pattern of expandedTitlePatterns) {
    if (fuzzyMatchesPattern(title, pattern, 0.8)) {
      return true;
    }
  }

  // Check body patterns with fuzzy matching
  for (const pattern of expandedBodyPatterns) {
    if (fuzzyMatchesPattern(bodyText, pattern, 0.7)) { // Slightly lower threshold for body text
      return true;
    }
  }

  return false;
}

/** The headless profile's stand-in UA for `scrapeGeneric` when the caller declares none. */
const DEFAULT_SCRAPE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36';

/** `BROWSER_LAUNCH_MODE` value selecting the proven Cloudflare-passing launch profile. */
export const CLEAN_HEADFUL_MODE = 'clean-headful';

/** The default profile: pure headless with the historical hardening/perf flag set. What CI launches. */
const HEADLESS_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-accelerated-2d-canvas',
  '--no-first-run',
  '--no-zygote',
  '--disable-gpu',
  '--disable-web-security',
  '--disable-extensions',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-features=TranslateUI',
  '--disable-ipc-flooding-protection',
  '--memory-pressure-off',
];

/**
 * The PROVEN clean-headful recipe (measured 2026-09-07 against anitoysgk / hobby-genki / sugotoys):
 * real Chrome rendering HEADFUL on the Ozone headless platform (no X server, no Xvfb), the
 * automation switch stripped, and NOTHING else. Every flag the headless profile adds is an extra
 * detection surface, so none of them are carried here — this list is the whole surface: the same
 * SET the probe passed (Chrome does not care in what order). `--no-sandbox` /
 * `--disable-setuid-sandbox` / `--disable-dev-shm-usage` stay because the pod runs as an
 * unprivileged uid with a small /dev/shm, not for stealth.
 */
const CLEAN_HEADFUL_ARGS = [
  '--ozone-platform=headless',
  '--disable-blink-features=AutomationControlled',
  '--lang=en-US',
  '--window-size=1280,900',
  '--no-first-run',
  '--no-default-browser-check',
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  // TLS 1.3 0-RTT off. The one exception to "NOTHING else" above, and it is not a stealth flag: it
  // closes a Chromium livelock that took the residential gated browser down on 2026-09-10.
  //
  // PROVEN on the image's previous browser. Chrome for Testing enables `EnableTLS13EarlyData` through
  // the compiled-in field-trial testing config (net/base/features.cc has it
  // FEATURE_DISABLED_BY_DEFAULT, so branded Chrome does not), so that browser offered early data on
  // every RESUMED connection. The image now ships branded stable Chrome; the flag stays as a guard
  // against a field trial turning it on. hobby-genki.com and
  // www.suruga-ya.jp both advertise `max_early_data_size` (14336) and then reject the early data;
  // BoringSSL answers SSL_ERROR_EARLY_DATA_REJECTED (15) and net maps it to ERR_EARLY_DATA_REJECTED
  // (-178). Measured in prod: the network service logged that handshake failure ~10,700 times a
  // second, burned 40-100% of the pod's 1-CPU limit (86.3% of cgroup periods throttled —
  // nr_throttled 45,132 of nr_periods 52,289) and leaked one proxy connection per iteration, so
  // every navigation past the browser's FIRST one timed out.
  //
  // WHICH LAYER SPINS IS UNCONFIRMED — do not cite one. The retry in
  // HttpNetworkTransaction::HandleIOError is the obvious suspect and does lack an attempt counter,
  // but it clears `can_send_early_data_` before resending and that field is set only in Start(), so
  // it can fire at most once per transaction and cannot by itself be a 10,700/s loop. This flag
  // does not depend on the answer: it removes the PRECONDITION. With early data off, BoringSSL is
  // never asked to offer 0-RTT, so the reject is unreachable at EVERY layer, whichever one looped.
  //
  // Costs one round trip on resumed connections and nothing else. Fingerprint-SAFE, measured on
  // Chrome for Testing 152.0.7977.54 (before the move to stable Chrome 157) rather than argued:
  // puppeteer already passes a `--disable-features=` switch of its own and MERGES this token into
  // it, so Chrome receives exactly ONE such switch
  // either way; and the INITIAL ClientHello — the one a Cloudflare challenge is served and scored
  // on — is byte-identical with and without the flag, because with no PSK there is no `early_data`
  // extension (0x002a) to drop. Only a resumption ClientHello to an origin advertising 0-RTT loses
  // that extension, which is the direction of stock branded Chrome, not away from it.
  '--disable-features=EnableTLS13EarlyData',
];

/** `BROWSER_LAUNCH_MODE`, trimmed and lowercased; `undefined` when unset or blank. */
function normalizeLaunchMode(raw: string | undefined): string | undefined {
  const value = (raw ?? '').trim().toLowerCase();
  return value === '' ? undefined : value;
}

/**
 * Whether this process launches Chrome with the clean-headful profile (production), not headless.
 * Read TOLERANTLY (case, surrounding whitespace) because the cost of a near-miss is invisible: the
 * headless profile never clears a Cloudflare challenge and nothing errors when it doesn't.
 */
export function isCleanHeadfulMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return normalizeLaunchMode(env.BROWSER_LAUNCH_MODE) === CLEAN_HEADFUL_MODE;
}

/**
 * ONE boot warning when `BROWSER_LAUNCH_MODE` is SET to something this process does not recognise —
 * the mirror of resolveResidentialProxyUrl's warning for an unusable proxy. Unset is silent (the
 * headless default is a legitimate configuration: CI, tests, every non-gated store). Pure (env +
 * sink in) so it is testable; the module-level call below supplies console.warn.
 */
export function warnUnrecognizedLaunchMode(env: NodeJS.ProcessEnv, warn: (message: string) => void): void {
  const value = normalizeLaunchMode(env.BROWSER_LAUNCH_MODE);
  if (value === undefined || value === CLEAN_HEADFUL_MODE) return;
  warn(
    `[BROWSER LANE] BROWSER_LAUNCH_MODE is set to an unrecognised value (${sanitizeForLog(value)}) — falling back to the ` +
    `HEADLESS profile, which does NOT clear a Cloudflare JS challenge. Set it to '${CLEAN_HEADFUL_MODE}' or leave it unset.`,
  );
}

warnUnrecognizedLaunchMode(process.env, (message) => {
  // eslint-disable-next-line no-console
  console.warn(message);
});

/**
 * Build the puppeteer launch options for this process. Pure (env in → options out) so both profiles
 * are unit-testable without launching anything.
 *   - default            — the historical headless profile; CI and every existing test keep it.
 *   - `clean-headful`    — the proven recipe above: `headless:false`, the `--enable-automation`
 *                          default arg REMOVED (its `navigator.webdriver` + automation banner is
 *                          exactly what the challenge scores on), and the minimal arg list.
 * `--single-process` is still appended under GitHub Actions (its runner needs it; it breaks Docker),
 * and `PUPPETEER_EXECUTABLE_PATH` still selects the image's real Chrome in both profiles.
 */
export function buildBrowserConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { proxyServer?: string } = {},
): {
  headless: boolean;
  args: string[];
  timeout: number;
  ignoreDefaultArgs?: string[];
  defaultViewport?: null;
  executablePath?: string;
} {
  const config: {
    headless: boolean;
    args: string[];
    timeout: number;
    ignoreDefaultArgs?: string[];
    defaultViewport?: null;
    executablePath?: string;
  } = isCleanHeadfulMode(env)
    // `defaultViewport: null` = NO device-metrics override: the window `--window-size` opened is the
    // viewport. Puppeteer's 800x600 default would otherwise leave the page reporting an inner size
    // that contradicts its own window (measured: outer 1280x900, inner 800x600).
    ? { headless: false, ignoreDefaultArgs: ['--enable-automation'], defaultViewport: null, args: [...CLEAN_HEADFUL_ARGS], timeout: 30000 }
    : { headless: true, args: [...HEADLESS_ARGS], timeout: 30000 };

  // A CHALLENGE-LANE browser carries its egress in the LAUNCH, not per context: the challenge only
  // clears in a browser's default context (see gatedBrowsers), and a default context has no
  // `proxyServer` of its own. Nothing else in the engine passes this — the pooled browsers and every
  // non-gated fetch are byte-identical to before.
  if (options.proxyServer) {
    config.args.push(`--proxy-server=${options.proxyServer}`);
  }

  // GitHub Actions needs this flag; it breaks Docker containers.
  if (env.GITHUB_ACTIONS === 'true') {
    config.args.push('--single-process');
  }

  // Use the executable path from environment variable if set (for Docker)
  if (env.PUPPETEER_EXECUTABLE_PATH) {
    config.executablePath = env.PUPPETEER_EXECUTABLE_PATH;
  }

  return config;
}

/** The operator view of the browser lane for /health/detailed. */
export interface BrowserLaneView {
  /** Which launch profile this process uses: 'clean-headful' (production) or 'headless'. */
  launchMode: string;
  /** IANA zone emulated on residential-egress pages (null ⇒ none; the deploy leaves this empty). */
  residentialTimezone: string | null;
  /** IANA zone emulated on direct pages (null ⇒ none; the deploy leaves this empty). */
  directTimezone: string | null;
  /**
   * The PROCESS zone (`TZ`) — the one that actually decides a challenge, because the interstitial's
   * cross-origin frame reads it rather than any page-level override. `null` here (a UTC container)
   * is the silent failure: gated stores simply never clear and nothing errors.
   */
  processTimezone: string | null;
  /**
   * The effective `page.goto` budget (ms) for this process — `BROWSER_NAV_TIMEOUT_MS` clamped, or
   * the 20 s default. A store may still declare its own `navTimeoutMs`, which overrides this one.
   */
  navigationTimeoutMs: number;
  /** The live per-egress challenge browsers, each holding its own clearances. */
  gatedBrowsers: GatedBrowserView[];
}

/**
 * The browser lane's live configuration, for /health/detailed. Every value here decides whether a
 * Cloudflare-gated store passes or silently never clears, and none of them are observable from
 * outside the pod otherwise — the wrong launch mode, or a UTC process, looks exactly like a store
 * that "stopped working".
 */
export function browserLaneView(env: NodeJS.ProcessEnv = process.env): BrowserLaneView {
  return {
    launchMode: isCleanHeadfulMode(env) ? CLEAN_HEADFUL_MODE : 'headless',
    residentialTimezone: selectEgressTimezone(true, env) ?? null,
    directTimezone: selectEgressTimezone(false, env) ?? null,
    processTimezone: env.TZ ?? null,
    // Silent sink: the scraping lane's module-load resolution already warned once for an unusable
    // value, and this view is rebuilt on every /health/detailed hit.
    navigationTimeoutMs: resolveNavTimeoutMs(env, () => {}),
    gatedBrowsers: BrowserPool.gatedBrowsers(),
  };
}

export class BrowserPool {
  private static browsers: Browser[] = [];
  /**
   * Warm pooled browsers. The launch profile is process-wide, so in clean-headful mode these are
   * FULL headful Chromes (their own GPU/viz process, a 1280x900 surface, and none of the headless
   * profile's memory-relevant flags) — and the challenge-lane browser is an additional always-on
   * one. The 3-browser HEADLESS warm pool already measured ~2.5 GB against this pod's 3 Gi limit, so
   * clean-headful gives one pool slot back to keep the total at three browsers. The headless default
   * (CI, tests, every non-gated store) is unchanged at 3.
   */
  private static readonly HEADLESS_POOL_SIZE = 3;
  private static readonly CLEAN_HEADFUL_POOL_SIZE = 2;
  private static get POOL_SIZE(): number {
    return isCleanHeadfulMode() ? this.CLEAN_HEADFUL_POOL_SIZE : this.HEADLESS_POOL_SIZE;
  }
  private static isInitialized = false;

  // Per-context lifecycle counters. Browsers are intentionally long-lived (a
  // fresh launch costs 4-7s and re-triggers Cloudflare), so the per-request unit
  // is the BrowserContext. A context that fails to close LEAKS onto its immortal
  // browser — the historical `context.close().catch(() => {})` swallowed exactly
  // that failure, which is how the process climbed to ~25 GB and OOM-crashed the
  // host. These counters make the leak observable; `leaked = opened - closed`.
  private static contextsOpened = 0;
  private static contextsClosed = 0;
  private static contextsFailed = 0;
  private static readonly CONTEXT_CLOSE_TIMEOUT_MS = 10_000;

  // Added for improved test isolation
  static async reset(): Promise<void> {
    // Close all existing browsers first
    await this.closeAll();
    this.browsers = [];
    this.isInitialized = false;
    this.contextsOpened = 0;
    this.contextsClosed = 0;
    this.contextsFailed = 0;
    this.gatedBrowsers_.clear();
    this.gatedLaunches.clear();
    this.gatedRetiring.clear();
    this.gatedStats.clear();
    this.gatedRelaunches.clear();
    this.gatedProving.clear();
    this.cgroupLimitBytes = undefined;
    this.cgroupLimitRead = false;
  }


  /** Number of browsers currently available in the pool */
  static getPoolSize(): number {
    return this.browsers.length;
  }

  /** Maximum pool capacity */
  static getPoolCapacity(): number {
    return this.POOL_SIZE;
  }

  private static getBrowserConfig() {
    return buildBrowserConfig(process.env);
  }

  static async initialize(): Promise<void> {
    if (this.isInitialized) return;

    console.log(`[BROWSER POOL] Initializing pool with ${this.POOL_SIZE} browsers...`);

    for (let i = 0; i < this.POOL_SIZE; i++) {
      try {
        const browser = await puppeteer.launch(this.getBrowserConfig());
        this.browsers.push(browser);
        console.log(`[BROWSER POOL] Browser ${i + 1}/${this.POOL_SIZE} launched`);
      } catch (error) {
        console.error(`[BROWSER POOL] Failed to launch browser ${i + 1}:`, error);
      }
    }

    this.isInitialized = true;
    console.log(`[BROWSER POOL] Pool initialized with ${this.browsers.length} browsers`);
  }

  static async getBrowser(): Promise<Browser> {
    // Ensure pool is initialized
    if (!this.isInitialized) {
      await this.initialize();
    }

    // Wait for a browser to become available (with timeout)
    const maxWaitTime = 30000; // 30 seconds max wait
    const startTime = Date.now();
    const isTestEnv = process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID;

    while (this.browsers.length === 0) {
      /* istanbul ignore next - Timeout scenario rarely hit in tests */
      if (Date.now() - startTime > maxWaitTime) {
        throw new Error('[BROWSER POOL] Timeout waiting for available browser');
      }

      // In test environment, if pool is empty after initialization, something is wrong
      // Don't wait - fail fast
      if (isTestEnv && this.isInitialized) {
        throw new Error('[BROWSER POOL] Pool exhausted in test environment - browser not returned?');
      }

      /* istanbul ignore next - Production wait loop, tests fail fast instead */
      console.log('[BROWSER POOL] No browsers available, waiting...');
      /* istanbul ignore next */
      await new Promise(resolve => setTimeout(resolve, 100)); // Wait 100ms before checking again
    }

    // Get a browser from the pool
    const browser = this.browsers.shift();

    if (!browser) {
      throw new Error('[BROWSER POOL] Failed to retrieve browser from pool');
    }

    console.log(`[BROWSER POOL] Retrieved browser from pool (${this.browsers.length} remaining)`);

    return browser;
  }

  // Return a browser back to the pool after use
  static async returnBrowser(browser: Browser): Promise<void> {
    // Check if browser is still connected before returning to pool
    try {
      const isConnected = browser.connected;
      if (!isConnected) {
        console.warn('[BROWSER POOL] Attempted to return disconnected browser - creating replacement');
        // Don't return the dead browser, create a new one instead
        await this.replenishPool();
        return;
      }
    } catch (checkError) {
      console.error('[BROWSER POOL] Error checking browser connection:', checkError);
      // Browser is in unknown state, don't return it
      await this.replenishPool();
      return;
    }

    // Only return if pool isn't already full
    if (this.browsers.length < this.POOL_SIZE) {
      this.browsers.push(browser);
      console.log(`[BROWSER POOL] Browser returned to pool (${this.browsers.length} available)`);
    } else {
      console.log('[BROWSER POOL] Pool full, browser will be closed');
      browser.close().catch((err: any) => console.error('[BROWSER POOL] Error closing extra browser:', err));
    }
  }

  /**
   * Open a fresh per-request context on a (long-lived) browser, counting it. `proxyServer` (a store
   * declaring residential egress) binds THIS CONTEXT to the proxy — per context, so one pooled
   * browser can serve residential and direct stores side by side without relaunching. Absent ⇒ the
   * call is byte-identical to the pre-egress one (no options object at all).
   */
  static async openContext(browser: Browser, options: { proxyServer?: string } = {}): Promise<BrowserContext> {
    const context = options.proxyServer
      ? await browser.createBrowserContext({ proxyServer: options.proxyServer })
      : await browser.createBrowserContext();
    this.contextsOpened++;
    return context;
  }

  /**
   * Close a per-request context, bounded by a timeout so a hung Cloudflare page
   * cannot stall teardown. Returns true if it closed cleanly. A false return
   * means the context LEAKED onto its long-lived browser — the caller must
   * retire that browser rather than keep reusing it. The failure is logged with
   * live counters + RSS, never swallowed.
   */
  static async closeContext(context: BrowserContext): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        context.close(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('context.close() timed out')), this.CONTEXT_CLOSE_TIMEOUT_MS);
        }),
      ]);
      this.contextsClosed++;
      return true;
    } catch (err) {
      this.contextsFailed++;
      const rssMb = Math.round(process.memoryUsage().rss / 1048576);
      console.error(
        `[BROWSER POOL] context.close() FAILED — leaked context on a long-lived browser ` +
        `(opened=${this.contextsOpened} closed=${this.contextsClosed} failed=${this.contextsFailed} ` +
        `leaked=${this.contextsOpened - this.contextsClosed} rss=${rssMb}MB): ` +
        `${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Retire a pooled browser that can no longer cleanly release contexts, and
   *  replenish the pool with a fresh one. */
  static async retirePooledBrowser(browser: Browser): Promise<void> {
    console.warn('[BROWSER POOL] Retiring a pooled browser after a context-close failure');
    await browser.close().catch((err: any) => console.error('[BROWSER POOL] Error closing retired browser:', err));
    await this.replenishPool();
  }

  /** Retire the stealth singleton so the next stealth request relaunches it —
   *  re-passing Cloudflare once, acceptable ONLY on a failure, never per-call. */
  static async retireStealthBrowser(browser: Browser): Promise<void> {
    console.warn('[BROWSER POOL] Retiring the stealth browser after a context-close failure');
    if (this.stealthBrowser === browser) {
      this.stealthBrowser = null;
      this.stealthLaunch = null;
    }
    await browser.close().catch((err: any) => console.error('[BROWSER POOL] Error closing retired stealth browser:', err));
  }

  /** Context lifecycle counters, for leak observability / a metrics endpoint. */
  static contextStats(): { opened: number; closed: number; failed: number; leaked: number } {
    return {
      opened: this.contextsOpened,
      closed: this.contextsClosed,
      failed: this.contextsFailed,
      leaked: this.contextsOpened - this.contextsClosed,
    };
  }


  /**
   * Replenish the browser pool when a browser dies.
   * Creates a new browser if pool is below capacity.
   */
  private static async replenishPool(): Promise<void> {
    if (this.browsers.length < this.POOL_SIZE) {
      try {
        console.log(`[BROWSER POOL] Replenishing pool (${this.browsers.length}/${this.POOL_SIZE})...`);
        const browser = await puppeteer.launch(this.getBrowserConfig());
        this.browsers.push(browser);
        console.log(`[BROWSER POOL] New browser added (${this.browsers.length}/${this.POOL_SIZE})`);
      } catch (error) {
        console.error('[BROWSER POOL] Failed to replenish pool:', error);
      }
    }
  }

  /**
   * The singleton browser reserved for challenge-gated hosts. It is a PLAIN puppeteer launch with
   * the same profile as the pool — no puppeteer-extra, no stealth plugin. Measured 2026-09-07: the
   * stealth plugin (with the old bundled Chrome) FAILS the Cloudflare JS challenge that a clean,
   * current Chrome passes, and every property the plugin rewrites is one more chance to disagree
   * with the real browser it is impersonating. What it buys is not evasion but LIFETIME: one
   * long-lived browser whose already-passed challenges (and their cookies) survive between fetches.
   */
  private static stealthBrowser: Browser | null = null;
  /**
   * The IN-FLIGHT launch. Caching only the resolved browser let two concurrent first fetches each
   * start a Chrome; the second assignment orphaned the first, and closeAll only ever closes the
   * survivor — so the orphan outlived SIGTERM and held the process open.
   */
  private static stealthLaunch: Promise<Browser> | null = null;

  static async getStealthBrowser(): Promise<Browser> {
    if (this.stealthBrowser) return this.stealthBrowser;
    if (!this.stealthLaunch) {
      console.log('[BROWSER POOL] Creating the challenge-lane browser...');
      this.stealthLaunch = puppeteer.launch(this.getBrowserConfig())
        .then((browser) => {
          this.stealthBrowser = browser;
          return browser;
        })
        // Cleared either way: a FAILED launch must be retried by the next fetch, not cached as a
        // permanently rejected promise.
        .finally(() => {
          this.stealthLaunch = null;
        });
    }

    return await this.stealthLaunch;
  }

  /**
   * CHALLENGE-LANE BROWSERS — one long-lived Chrome per EGRESS, and the only browsers gated fetches
   * ever touch. A gated fetch is a NEW TAB in the browser's DEFAULT context: measured 2026-09-07, a
   * `browser.createBrowserContext()` page never clears the Cloudflare JS challenge even when its
   * traffic demonstrably leaves the right IP, while a tab in the default context clears in 8-9 s and
   * every later tab reuses the clearance. The residential browser therefore takes its proxy as a
   * LAUNCH argument (a default context has no per-context proxy), which is also why the two egresses
   * cannot share one browser.
   */
  private static gatedBrowsers_ = new Map<EgressKind, GatedBrowserEntry>();
  /** In-flight launches, cached like the stealth one: concurrent first fetches must not orphan a Chrome. */
  private static gatedLaunches = new Map<EgressKind, Promise<GatedBrowserEntry>>();
  /** Replaced browsers still draining their tabs; shutdown closes these too. */
  private static gatedRetiring = new Set<GatedBrowserEntry>();
  /** Retirement promises, so shutdown (and tests) can wait for a graceful close to finish. */
  private static gatedRetirements = new Set<Promise<void>>();
  /** Per-egress relaunch history, surfaced on /health/detailed. Outlives any single browser. */
  private static gatedStats = new Map<EgressKind, GatedLaneStats>();
  /** In-flight relaunches (one per egress): launch a replacement, prove it, then swap. */
  private static gatedRelaunches = new Map<EgressKind, Promise<void>>();
  /** Replacements currently under proof, so shutdown can close one instead of waiting out its wait. */
  private static gatedProving = new Map<EgressKind, Browser>();
  private static readonly GATED_DRAIN_POLL_MS = 100;
  private static readonly GATED_DRAIN_TIMEOUT_MS = 60_000;
  private static readonly GATED_PAGE_CLOSE_TIMEOUT_MS = 10_000;

  /** This lane's relaunch counters, created on first use. */
  static gatedLaneStats(egress: EgressKind): GatedLaneStats {
    let stats = this.gatedStats.get(egress);
    if (!stats) {
      stats = newGatedLaneStats();
      this.gatedStats.set(egress, stats);
    }
    return stats;
  }

  /**
   * Report whether a navigation on this lane completed. A run of failures is the only signal the
   * engine has for the 2026-09-08 shape — a browser that answers every navigation with a timeout and
   * recovers only when a human restarts the pod. Any success clears the streak, so this fires on a
   * wedged instance and never on an intermittently slow store.
   *
   * Injectable for tests via the RSS reader below; this half needs no I/O at all.
   */
  static recordGatedNavigation(egress: EgressKind, succeeded: boolean): void {
    const stats = this.gatedLaneStats(egress);
    stats.navFailureStreak = succeeded ? 0 : stats.navFailureStreak + 1;
  }

  /** Swappable for tests, which must never walk a real /proc. */
  static readGatedTreeMemory: (pid: number) => Promise<ProcessTreeMemory | undefined> = readProcessTreeMemory;

  /** Swappable for tests, which must never read a real /sys/fs/cgroup. */
  static readGatedCgroupLimitBytes: () => Promise<number | undefined> = readCgroupMemoryLimitBytes;

  /**
   * The container's memory ceiling, read ONCE and cached: it cannot change under a running process,
   * and the threshold derived from it must not depend on when it happens to be asked for.
   * `undefined` after the read means "no cgroup", which leaves the 1 GiB floor standing.
   */
  private static cgroupLimitBytes: number | undefined;
  private static cgroupLimitRead = false;

  /** Kick off the one cgroup read. Fire-and-forget for the same reason the memory sample is. */
  private static ensureCgroupLimit(): void {
    if (this.cgroupLimitRead) return;
    this.cgroupLimitRead = true;
    void this.readGatedCgroupLimitBytes()
      .then((bytes) => { this.cgroupLimitBytes = bytes; })
      .catch(() => undefined);
  }

  /** The rate limit, grace window and memory threshold in force right now. */
  private static gateLimits(): RelaunchGateLimits {
    return resolveRelaunchGateLimits(process.env, this.cgroupLimitBytes);
  }

  /**
   * Sample this browser's PROPORTIONAL memory, at most once per GATED_RSS_SAMPLE_MS. Deliberately
   * not awaited by the fetch that triggers it: a /proc walk is cheap but it is still I/O, and a
   * fetch must never wait on bookkeeping. The NEXT fetch reads what this one measured.
   */
  private static sampleGatedMemory(entry: GatedBrowserEntry, stats: GatedLaneStats): void {
    this.ensureCgroupLimit();
    const now = Date.now();
    if (now - stats.memorySampledAt < GATED_RSS_SAMPLE_MS) return;
    // A browser reached over the wire (`puppeteer.connect`) has NO local process, and neither does a
    // handle whose Chrome has already gone. Both are "not measurable", not "measured as zero".
    const proc = typeof entry.browser.process === 'function' ? entry.browser.process() : null;
    const pid = proc?.pid;
    if (typeof pid !== 'number') return;
    stats.memorySampledAt = now;
    void this.readGatedTreeMemory(pid)
      .then((measured) => {
        // `undefined` is NO EVIDENCE (not Linux, process gone, /proc unreadable) and must never be
        // recorded as a small number — that would read as a healthy browser forever.
        if (!measured || !(measured.bytes > 0)) return;
        stats.memoryBytes = measured.bytes;
        stats.memoryMethod = measured.method;
      })
      .catch(() => undefined);
  }

  /**
   * Why this browser should be replaced, or null to leave a working session alone.
   *
   * ORDER IS THE POLICY: the two evidence triggers name the reason when either of them can act,
   * because the clock is the only trigger that can fire on a browser with nothing wrong with it.
   * The verdict then passes through the rate limiter, which is what stops a trigger that keeps
   * firing from spending a prime navigation on a gated store per fetch (see gateGatedRelaunch) —
   * and the clock is asked independently of it, so a rate-limited lane still has a safety net.
   */
  private static gatedRelaunchReason(
    entry: GatedBrowserEntry,
    stats: GatedLaneStats,
    egress: EgressKind,
  ): GatedRelaunchReason | null {
    // Sampled on EVERY evaluation, not only when memory is the candidate: /health should keep
    // showing a number while a lane is failing navigations, and an open grace window needs one.
    this.sampleGatedMemory(entry, stats);
    const limits = this.gateLimits();

    // The evidence triggers are asked first, so the reason RECORDED is the informative one. The
    // backstop is asked SEPARATELY rather than as the last rung of the same ladder: a lane whose
    // memory trigger is permanently hot would otherwise answer `rss` forever, have it rate-limited
    // forever, and never reach the twelve-hour clock — the safety net would be unreachable exactly
    // when it is most needed.
    let evidence: GatedRelaunchReason | null = null;
    if (stats.navFailureStreak >= resolveGatedNavFailureStreak()) evidence = 'navigation-failures';
    else if (stats.memoryBytes > 0 && stats.memoryBytes >= limits.thresholdBytes) evidence = 'rss';
    const backstopDue = Date.now() - entry.launchedAt >= resolveGatedMaxAgeMs();

    const candidate = evidence ?? (backstopDue ? 'backstop' : null);
    const verdict = gateGatedRelaunch(candidate, stats, Date.now(), limits);
    const acting = verdict.reason ?? (backstopDue ? 'backstop' : null);

    if (acting !== null) this.logGatedTrigger(egress, acting, stats, limits, null);
    else if (candidate !== null) this.logGatedTrigger(egress, candidate, stats, limits, verdict.suppressed);
    return acting;
  }

  /**
   * Say, in the log, exactly what the trigger saw. The 2026-09-11 churn was invisible for ten
   * minutes because the relaunch lines named only `reason=rss` — the measured number and the
   * threshold it was compared against never appeared anywhere, and /health showed `rssMb: null` on
   * every fresh instance because a successful relaunch clears the sample.
   *
   * Throttled to the sample cadence, because a firing trigger is re-evaluated on every fetch while
   * its relaunch is still in flight; a CHANGE of verdict always prints regardless.
   */
  private static logGatedTrigger(
    egress: EgressKind,
    reason: GatedRelaunchReason,
    stats: GatedLaneStats,
    limits: RelaunchGateLimits,
    suppressed: string | null,
  ): void {
    const key = `${reason}|${suppressed === null ? 'act' : 'suppress'}`;
    const now = Date.now();
    if (key === stats.lastGateLogKey && now - stats.lastGateLogAt < GATED_RSS_SAMPLE_MS) return;
    stats.lastGateLogAt = now;
    stats.lastGateLogKey = key;
    const mb = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))}MB`;
    const measured = stats.memoryBytes > 0 ? mb(stats.memoryBytes) : 'unmeasured';
    const detail =
      `measured=${measured} threshold=${mb(limits.thresholdBytes)} method=${stats.memoryMethod ?? 'none'} ` +
      `streak=${stats.navFailureStreak}`;
    if (suppressed === null) {
      console.log(`[BROWSER POOL] ${egress} challenge-lane relaunch trigger: reason=${reason} ${detail}`);
    } else {
      console.log(
        `[BROWSER POOL] ${egress} challenge-lane relaunch SUPPRESSED (${sanitizeForLog(suppressed)}): ${detail} ` +
        `backoff=${Math.round(stats.relaunchBackoffMs / 1000)}s suppressed=${stats.relaunchSuppressed}`,
      );
    }
  }

  /**
   * Count a first-navigation challenge that was retried rather than turned into a host cooldown, and
   * whether that retry came back clean. Both numbers ride /health/detailed: retries say how often a
   * fresh instance meets an interstitial it has to earn through, recoveries say how many 30-minute
   * cooldowns (and the queue behind them) that grace actually saved.
   */
  static recordGatedFirstNavigationRetry(egress: EgressKind, recovered: boolean): void {
    const stats = this.gatedLaneStats(egress);
    stats.firstNavigationRetries++;
    if (recovered) stats.firstNavigationRecoveries++;
  }

  /**
   * The live browser for an egress, launching it on first use.
   *
   * AGE DOES NOT TAKE A BROWSER OUT OF SERVICE. A browser past GATED_BROWSER_MAX_AGE_MS holds live
   * Cloudflare clearances and is, by every observable measure, working; its replacement holds none.
   * Swapping on the age alone is what production measured costing a store an hour of its queue
   * (2026-09-11 00:38:15 relaunch → 00:39:41 the first suruga-ya.jp navigation on the replacement sat
   * on the interstitial past the 30 s budget → 30-minute host cooldown → 15 items dropped, while the
   * same instance served that host in 6 s as soon as the cooldown expired). So age merely STARTS a
   * relaunch, which must prove its replacement before the swap; the aged browser serves throughout.
   *
   * A browser that is genuinely unusable — disconnected, or launched with a proxy the config no
   * longer names — has nothing to serve from, so that replacement still happens inline.
   */
  static async getGatedBrowser(
    egress: EgressKind,
    proxyServer?: string,
    prove?: GatedBrowserProof,
  ): Promise<GatedBrowserEntry> {
    const current = this.gatedBrowsers_.get(egress);
    if (current && this.isGatedBrowserServable(current, proxyServer)) {
      const reason = this.gatedRelaunchReason(current, this.gatedLaneStats(egress), egress);
      if (reason) this.beginGatedRelaunch(egress, proxyServer, current, reason, prove);
      return current;
    }

    let launch = this.gatedLaunches.get(egress);
    if (!launch) {
      console.log(`[BROWSER POOL] Launching the ${egress} challenge-lane browser...`);
      launch = puppeteer
        .launch(buildBrowserConfig(process.env, proxyServer ? { proxyServer } : {}))
        .then((browser) => {
          const entry: GatedBrowserEntry = {
            egress,
            browser,
            ...(proxyServer ? { proxyServer } : {}),
            launchedAt: Date.now(),
            pagesOpen: 0,
            primedHosts: new Map<string, string>(),
            navigatedHosts: new Set<string>(),
            primeAttemptedHosts: new Set<string>(),
            renavigationSpentHosts: new Set<string>(),
          };
          this.gatedBrowsers_.set(egress, entry);
          // The browser this one REPLACES keeps serving its in-flight tabs until they finish.
          if (current && current.browser !== browser) {
            this.gatedLaneStats(egress).drainedTabsAtRelaunch = current.pagesOpen;
            this.retireGatedBrowserInBackground(current);
          }
          return entry;
        })
        // Cleared either way: a FAILED launch must be retried by the next fetch, never cached as a
        // permanently rejected promise (the same rule the stealth launch follows).
        .finally(() => {
          this.gatedLaunches.delete(egress);
        });
      this.gatedLaunches.set(egress, launch);
    }
    return await launch;
  }

  /**
   * Whether a live gated browser can still serve. Age is deliberately NOT part of this: an aged
   * browser serves perfectly well and, unlike its replacement, holds clearances (see getGatedBrowser).
   */
  private static isGatedBrowserServable(entry: GatedBrowserEntry, proxyServer?: string): boolean {
    if (entry.closing) return false;
    if (entry.browser.connected === false) return false;
    return (entry.proxyServer ?? undefined) === (proxyServer ?? undefined);
  }

  /**
   * Start a relaunch for this egress, unless one is already running or a failed proof has this lane
   * backing off. Deliberately NOT awaited by the fetch that noticed the age: the caller is handed the
   * running browser and the replacement is built beside it.
   */
  private static beginGatedRelaunch(
    egress: EgressKind,
    proxyServer: string | undefined,
    outgoing: GatedBrowserEntry,
    reason: GatedRelaunchReason,
    prove?: GatedBrowserProof,
  ): void {
    if (this.gatedRelaunches.has(egress)) return;
    if (Date.now() < this.gatedLaneStats(egress).retryAfter) return;
    const relaunch = this.relaunchGatedBrowser(egress, proxyServer, outgoing, reason, prove)
      .catch((err: unknown) => {
        console.error(`[BROWSER POOL] ${egress} challenge-lane relaunch threw: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        this.gatedRelaunches.delete(egress);
      });
    this.gatedRelaunches.set(egress, relaunch);
  }

  /**
   * Build a replacement beside the running browser, PROVE it, and only then swap and retire the old
   * one. A replacement that cannot prove itself is closed and the running browser is kept — a lane
   * that fails to refresh keeps working, which is strictly better than a lane that refreshes into a
   * browser no gated store will talk to.
   *
   * The proof is per host that the OUTGOING browser had session-primed: those are the hosts whose
   * prime URL we already know, so re-priming costs a request we would have spent on the first fetch
   * anyway and answers the only question that matters — does this profile clear the challenge? A
   * host with no prime URL cannot be proven without spending a store request on a page nobody asked
   * for, so it is not probed; its first visit on the replacement earns the clearance inline (with the
   * evidence-gated re-navigation, if Cloudflare issues one the page does not act on).
   */
  private static async relaunchGatedBrowser(
    egress: EgressKind,
    proxyServer: string | undefined,
    outgoing: GatedBrowserEntry,
    reason: GatedRelaunchReason,
    prove?: GatedBrowserProof,
  ): Promise<void> {
    const stats = this.gatedLaneStats(egress);
    // A proof may not be sent to a host whose cooldown is open. When that is every host the proof
    // would visit, nothing can be proven: defer the whole relaunch, launch nothing, count no failure.
    const cooling = (host: string): boolean => prove?.cooling?.(host) === true;
    if (prove && outgoing.primedHosts.size > 0 && [...outgoing.primedHosts.keys()].every(cooling)) {
      this.deferGatedRelaunch(egress, stats, outgoing.primedHosts.size);
      return;
    }
    console.log(`[BROWSER POOL] Launching the ${egress} challenge-lane browser (reason=${reason})...`);

    let browser: Browser;
    try {
      browser = await puppeteer.launch(buildBrowserConfig(process.env, proxyServer ? { proxyServer } : {}));
    } catch (err) {
      stats.relaunchFailures++;
      stats.retryAfter = Date.now() + GATED_RELAUNCH_RETRY_MS;
      console.error(`[BROWSER POOL] ${egress} challenge-lane relaunch could not launch: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.gatedProving.set(egress, browser);

    // CARRY THE SESSION FORWARD. The clearance Cloudflare issued to the outgoing browser is what
    // makes it valuable, and it lives in that browser's default-context cookie jar. Copying the
    // cookies across means the replacement meets the store as a RETURNING visitor rather than as a
    // brand-new profile that has to be challenged again from an IP those challenges cost us.
    //
    // Cookies, not the profile directory: the gated lane launches with no `userDataDir` at all (a
    // throwaway temp profile per launch), the outgoing browser is still SERVING while this runs by
    // design, and copying a live Chrome's cookie SQLite out from under it is a torn read waiting to
    // happen. The CDP read has none of that exposure and carries no cache or history with it.
    //
    // Narrowed after a carry-over proof has failed: a clearance can go bad (the residential exit
    // rotated under it), and copying a bad one into every replacement forever would pin the lane to
    // its old browser permanently. But only the FAILING host's cookies are withheld — the hosts the
    // proof loop had already passed proved fine WITH their carried clearance, and throwing those
    // away spends a fresh Cloudflare challenge each, from the IP this change exists to protect. A
    // second failure on an already-blocked host escalates to withholding everything.
    const carried = await this.carryGatedCookies(outgoing, browser, egress, stats);

    const primed = new Map<string, string>();
    let proven = true;
    let failedHost = '';
    let skipped = 0;
    try {
      if (prove) {
        for (const [host, primeUrl] of outgoing.primedHosts) {
          // Asked again per host: a cooldown can open while an earlier host's proof runs. A skipped
          // host is NOT primed on the replacement; its next fetch after the cooldown primes it inline.
          if (cooling(host)) {
            skipped++;
            continue;
          }
          let ok: boolean | 'cooling' = false;
          try {
            ok = await prove(browser, host, primeUrl);
          } catch {
            ok = false;
          }
          if (ok === 'cooling') {
            skipped++;
            continue;
          }
          if (!ok) {
            proven = false;
            failedHost = host;
            break;
          }
          primed.set(host, primeUrl);
        }
      }
    } finally {
      this.gatedProving.delete(egress);
    }

    // Something else replaced this lane's browser while the proof ran (a disconnect, a proxy change,
    // a shutdown). The replacement we just built is no longer anyone's — close it rather than
    // install it over whatever took our place.
    const superseded = this.gatedBrowsers_.get(egress) !== outgoing;
    // Every host was skipped for a cooldown that opened meanwhile: nothing was proven, nothing failed.
    const nothingProven = proven && skipped > 0 && primed.size === 0;
    if (!proven || superseded || nothingProven) {
      if (nothingProven && !superseded) this.deferGatedRelaunch(egress, stats, skipped);
      if (!proven) {
        stats.relaunchFailures++;
        stats.proofFailureStreak++;
        stats.retryAfter = Date.now() + gatedProofRetryDelayMs(stats.proofFailureStreak);
        // The carried session is the first suspect when a proof fails — but only for the host it
        // failed on. Every host the loop passed before this one cleared WITH its carried clearance.
        let carriedNote = '';
        if (carried > 0) {
          noteCarriedProofFailure(stats, failedHost);
          carriedNote = stats.carryOverBlocked
            ? ' — this host failed twice, so the next attempt starts from a clean profile'
            : ` — the next attempt will withhold ${sanitizeForLog(failedHost)} cookies and keep the rest`;
        }
        console.warn(
          `[BROWSER POOL] the ${egress} challenge-lane replacement FAILED its proof on ${sanitizeForLog(failedHost)} — ` +
          `keeping the running browser (relaunchFailures=${stats.relaunchFailures}, ` +
          `next attempt in ${Math.round((stats.retryAfter - Date.now()) / 60_000)} min)${carriedNote}`,
        );
      }
      await browser.close().catch((err: unknown) => {
        console.error(`[BROWSER POOL] Error closing an unused ${egress} challenge-lane replacement: ${err instanceof Error ? err.message : String(err)}`);
      });
      return;
    }

    const entry: GatedBrowserEntry = {
      egress,
      browser,
      ...(proxyServer ? { proxyServer } : {}),
      launchedAt: Date.now(),
      pagesOpen: 0,
      primedHosts: primed,
      navigatedHosts: new Set<string>(),
      // A proven host was primed by its proof; the others prime once, inline, on their next visit.
      primeAttemptedHosts: new Set<string>(primed.keys()),
      renavigationSpentHosts: new Set<string>(),
    };
    this.gatedBrowsers_.set(egress, entry);
    stats.relaunchCount++;
    stats.lastRelaunchAt = entry.launchedAt;
    stats.lastRelaunchReason = reason;
    stats.drainedTabsAtRelaunch = outgoing.pagesOpen;
    // A proven replacement has answered the question the block was protecting against.
    stats.proofFailureStreak = 0;
    stats.carryOverBlocked = false;
    stats.carryBlockedHosts = [];
    stats.navFailureStreak = 0;
    stats.memoryBytes = 0;
    stats.memoryMethod = null;
    stats.memorySampledAt = 0;
    // ARM THE RATE LIMITER. Clearing the measurement above is exactly what let the 2026-09-11 churn
    // close its loop: the next fetch re-measured the fresh tree and fired again, 30 s later. The
    // lane now owes an interval before it may act on evidence again, and a memory relaunch owes a
    // grace window in which the replacement has to show a smaller tree or the wait doubles.
    noteGatedRelaunch(stats, entry.launchedAt, reason, this.gateLimits());
    console.log(
      `[BROWSER POOL] ${egress} challenge-lane browser replaced after proof ` +
      `(reason=${reason}, relaunch #${stats.relaunchCount}, ${outgoing.pagesOpen} tab(s) draining, ` +
      `${primed.size} host(s) re-primed, ${carried} cookie(s) carried)`,
    );
    this.retireGatedBrowserInBackground(outgoing);
  }

  /**
   * Put off a relaunch whose proof could only have gone to cooling hosts. No store request is sent and
   * no failure is counted (the proof never ran, so it says nothing about the replacement); the lane
   * asks again after the plain retry wait, which costs nothing but this check.
   */
  private static deferGatedRelaunch(egress: EgressKind, stats: GatedLaneStats, hosts: number): void {
    stats.retryAfter = Date.now() + GATED_RELAUNCH_RETRY_MS;
    console.log(
      `[BROWSER POOL] ${egress} challenge-lane relaunch deferred: ${hosts} primed host(s) cooling — no proof sent ` +
      `(relaunchFailures=${stats.relaunchFailures}, next check in ${Math.round(GATED_RELAUNCH_RETRY_MS / 60_000)} min)`,
    );
  }

  /**
   * Copy the outgoing browser's default-context cookies into the replacement. Best effort by design:
   * a failed copy means the replacement faces the store cold, which is the behaviour this whole
   * change is improving on — never a reason to abandon a relaunch that is otherwise fine.
   */
  private static async carryGatedCookies(
    outgoing: GatedBrowserEntry,
    incoming: Browser,
    egress: EgressKind,
    stats: GatedLaneStats,
  ): Promise<number> {
    try {
      const cookies = await outgoing.browser.cookies();
      if (!Array.isArray(cookies) || cookies.length === 0) return 0;
      const carry = filterCarriedCookies(cookies, stats.carryBlockedHosts, stats.carryOverBlocked);
      if (carry.length === 0) return 0;
      await incoming.setCookie(...carry);
      return carry.length;
    } catch (err) {
      console.warn(
        `[BROWSER POOL] could not carry the ${egress} challenge-lane session into its replacement ` +
        `(it will face the gated stores cold): ${err instanceof Error ? err.message : String(err)}`,
      );
      return 0;
    }
  }

  /** Wait for every in-flight relaunch (tests, shutdown). */
  static async settleGatedRelaunches(): Promise<void> {
    while (this.gatedRelaunches.size > 0) {
      await Promise.allSettled([...this.gatedRelaunches.values()]);
    }
  }

  /**
   * Open a gated fetch's tab: `browser.newPage()`, which is the DEFAULT context — never
   * `createBrowserContext`, whose pages do not clear the challenge. Counted so a retiring browser
   * knows when it has drained; a tab that fails to open is not booked.
   */
  static async openGatedPage(entry: GatedBrowserEntry): Promise<Page> {
    entry.pagesOpen++;
    try {
      return await entry.browser.newPage();
    } catch (err) {
      entry.pagesOpen--;
      throw err;
    }
  }

  /**
   * Close a gated fetch's tab, bounded so a hung challenge page cannot stall the lane. `false` ⇒ the
   * page LEAKED onto a browser that outlives every request — the caller must retire that browser
   * rather than keep opening tabs on it.
   */
  static async closeGatedPage(entry: GatedBrowserEntry, page: Page): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        page.close(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('page.close() timed out')), this.GATED_PAGE_CLOSE_TIMEOUT_MS);
        }),
      ]);
      return true;
    } catch (err) {
      const rssMb = Math.round(process.memoryUsage().rss / 1048576);
      console.error(
        `[BROWSER POOL] page.close() FAILED on the ${entry.egress} challenge-lane browser — leaked renderer ` +
        `(pagesOpen=${entry.pagesOpen} rss=${rssMb}MB): ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    } finally {
      if (timer) clearTimeout(timer);
      entry.pagesOpen = Math.max(0, entry.pagesOpen - 1);
    }
  }

  /**
   * Take a gated browser out of service now and wait for it to close — the door for a fetch that
   * found a leaked renderer on it. The next fetch for that egress launches a fresh one (and re-earns
   * every clearance it held, which is why this is a failure path, not a routine one).
   */
  static async retireGatedBrowser(entry: GatedBrowserEntry): Promise<void> {
    if (this.gatedBrowsers_.get(entry.egress) === entry) this.gatedBrowsers_.delete(entry.egress);
    await this.drainAndCloseGatedBrowser(entry);
  }

  /** Same retirement, not awaited by the fetch that triggered it (the age recycle). */
  private static retireGatedBrowserInBackground(entry: GatedBrowserEntry): void {
    if (this.gatedBrowsers_.get(entry.egress) === entry) this.gatedBrowsers_.delete(entry.egress);
    this.gatedRetiring.add(entry);
    let retirement: Promise<void>;
    retirement = this.drainAndCloseGatedBrowser(entry).finally(() => {
      this.gatedRetiring.delete(entry);
      this.gatedRetirements.delete(retirement);
    });
    this.gatedRetirements.add(retirement);
  }

  /** Wait for every in-flight retirement (shutdown; also what makes the recycle testable). */
  static async settleGatedRetirements(): Promise<void> {
    while (this.gatedRetirements.size > 0) {
      await Promise.allSettled([...this.gatedRetirements]);
    }
  }

  /**
   * Wait for a retired browser's tabs to finish, then close it. Bounded: a tab that never closes
   * must not keep a whole Chrome alive forever, and `closing` (set by shutdown) abandons the wait
   * immediately.
   */
  private static async drainAndCloseGatedBrowser(entry: GatedBrowserEntry): Promise<void> {
    const deadline = Date.now() + this.GATED_DRAIN_TIMEOUT_MS;
    while (entry.pagesOpen > 0 && !entry.closing && entry.browser.connected !== false && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, this.GATED_DRAIN_POLL_MS));
    }
    if (entry.pagesOpen > 0) {
      console.warn(`[BROWSER POOL] Closing the ${entry.egress} challenge-lane browser with ${entry.pagesOpen} tab(s) still open`);
    }
    await this.closeGatedBrowserHandle(entry);
  }

  /** Close one gated browser's handle. Idempotent — a retirement and a shutdown may both reach it. */
  private static async closeGatedBrowserHandle(entry: GatedBrowserEntry): Promise<void> {
    entry.closing = true;
    // A shutdown can reach a browser whose own drain is mid-sleep; whichever arrives first owns the
    // close, and the other returns. Latched synchronously, so the two can never both get past here.
    if (entry.closed) return;
    entry.closed = true;
    try {
      if (entry.browser.connected !== false) await entry.browser.close();
      console.log(`[BROWSER POOL] ${entry.egress} challenge-lane browser closed`);
    } catch (error) {
      console.error(`[BROWSER POOL] Error closing the ${entry.egress} challenge-lane browser: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /** The live gated browsers, for /health/detailed. Handles never leave this class. */
  static gatedBrowsers(): GatedBrowserView[] {
    const thresholdBytes = resolveGatedMaxRssBytes(process.env, this.cgroupLimitBytes);
    return [...this.gatedBrowsers_.values()]
      .map((entry) => gatedBrowserView(entry, this.gatedLaneStats(entry.egress), thresholdBytes));
  }

  /** Close every gated browser (live and retiring) without waiting out their tabs — shutdown only. */
  private static async closeGatedBrowsers(): Promise<void> {
    const all = [...this.gatedBrowsers_.values(), ...this.gatedRetiring];
    this.gatedBrowsers_.clear();
    this.gatedLaunches.clear();
    // A replacement mid-proof is holding a Chrome AND a navigation that could run for the whole
    // clearance budget. Closing the handle makes that navigation reject at once, so the relaunch
    // settles in milliseconds instead of keeping shutdown waiting on an interstitial.
    for (const browser of this.gatedProving.values()) {
      await browser.close().catch(() => undefined);
    }
    this.gatedProving.clear();
    await this.settleGatedRelaunches();
    for (const entry of all) await this.closeGatedBrowserHandle(entry);
    // Every drain now sees `closing` and stops, so this cannot wait out the drain timeout.
    await this.settleGatedRetirements();
    this.gatedRetiring.clear();
  }

  static async closeAll(): Promise<void> {
    // The challenge-lane browser is long-lived by design, so shutdown is the ONLY thing that closes
    // it — miss it and the process hangs on an orphaned Chrome.
    const challengeLane = this.stealthBrowser;
    this.stealthBrowser = null;
    this.stealthLaunch = null;

    // The per-egress challenge-lane browsers are long-lived by design too — shutdown is the only
    // thing that closes them, and their tabs go with them.
    await this.closeGatedBrowsers();

    console.log(`[BROWSER POOL] Closing ${this.browsers.length} browsers...`);

    const closePromises = this.browsers.map(async (browser, index) => {
      try {
        // Enhanced checks before closing
        if (browser) {
          const isStillConnected = browser.connected;
          if (isStillConnected) {
            await browser.close();
            console.log(`[BROWSER POOL] Browser ${index + 1} closed`);
          } else {
            console.log(`[BROWSER POOL] Browser ${index + 1} already disconnected`);
          }
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        console.error(`[BROWSER POOL] Error closing browser ${index + 1}: ${errorMessage}`);

        // Additional error logging for debugging
        if (error instanceof Error) {
          console.error(`[BROWSER POOL] Detailed error stack: ${error.stack}`);
        }
      }
    });

    // Use allSettled to ensure all close attempts are made
    const results = await Promise.allSettled(closePromises);

    // Log any failed close attempts
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        console.warn(`[BROWSER POOL] Browser ${index + 1} close attempt failed:`, result.reason);
      }
    });

    if (challengeLane) {
      try {
        if (challengeLane.connected) await challengeLane.close();
        console.log('[BROWSER POOL] Challenge-lane browser closed');
      } catch (error) {
        console.error(`[BROWSER POOL] Error closing the challenge-lane browser: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }

    this.browsers = [];
    this.isInitialized = false;
    console.log('[BROWSER POOL] All browsers close attempts completed');
  }


  /**
   * Get health status of the browser pool for monitoring/debugging.
   * Returns stats about available browsers and potential resource issues.
   */
  static async getHealth(): Promise<{
    initialized: boolean;
    poolSize: number;
    availableBrowsers: number;
    connectedBrowsers: number;
    hasStealthBrowser: boolean;
    warnings: string[];
  }> {
    const warnings: string[] = [];
    let connectedCount = 0;

    // Check each browser's connection status
    for (const browser of this.browsers) {
      try {
        if (browser.connected) {
          connectedCount++;
        }
      } catch {
        warnings.push('Failed to check browser connection status');
      }
    }

    // Warn if pool is exhausted
    if (this.isInitialized && this.browsers.length === 0) {
      warnings.push('CRITICAL: Browser pool exhausted - all browsers in use');
    }

    // Warn if some browsers are disconnected
    if (connectedCount < this.browsers.length) {
      warnings.push(`${this.browsers.length - connectedCount} browser(s) disconnected but not removed from pool`);
    }

    return {
      initialized: this.isInitialized,
      poolSize: this.POOL_SIZE,
      availableBrowsers: this.browsers.length,
      connectedBrowsers: connectedCount,
      hasStealthBrowser: this.stealthBrowser !== null,
      warnings,
    };
  }
}

// Initialize the browser pool
export async function initializeBrowserPool(): Promise<void> {
  await BrowserPool.initialize();
}

/**
 * Generic selector-driven page scrape. The caller supplies the selectors —
 * the engine carries NO site-specific extraction logic (extraction rulesets
 * live in plugins; see pluginBootstrap/extractionRegistry and the ingest
 * path in scrapeQueue).
 */
export async function scrapeGeneric(url: string, config: ScrapeConfig): Promise<ScrapedData> {
  console.log(`[GENERIC SCRAPER] Starting scrape for: ${sanitizeForLog(url)}`); // lgtm[js/log-injection]
  console.log('[GENERIC SCRAPER] Config:', sanitizeObjectForLog(config)); // lgtm[js/log-injection]

  const t0 = Date.now();
  let tBrowser = 0, tContext = 0, tNavigate = 0, tExtract = 0;

  let browser: Browser | null = null;
  let context: any | null = null;  // BrowserContext
  let page: Page | null = null;
  let isPooledBrowser = false; // Track if browser came from pool (needs to be returned)

  try {
    browser = await BrowserPool.getBrowser();
    isPooledBrowser = true; // Regular browsers come from pool and should be returned

    tBrowser = Date.now() - t0;

    // Use browser context for isolation (browser stays alive for pool reuse)
    context = await browser.createBrowserContext();
    page = await context.newPage();
    tContext = Date.now() - t0;

    if (!page) {
      throw new Error('[GENERIC SCRAPER] Failed to create page');
    }

    // TIMEZONE: this path always leaves through the node's own egress (it takes no proxy), so it
    // emulates the DIRECT zone. Unset ⇒ no CDP call at all.
    await applyEgressTimezone(page, false);

    // COSMETICS, headless profile only. In clean-headful mode the browser IS a current, real Chrome,
    // so every one of these makes it look LESS real: a Chrome/127 UA under current Chrome client hints, a
    // 1280x720 device-metrics override against the 1280x900 window the flags opened, and CDP-set
    // Accept-Encoding/Connection that disagree with what this Chrome actually negotiates. A UA the
    // CALLER declares is still honoured in both profiles.
    if (!isCleanHeadfulMode()) {
      await page.setViewport({ width: 1280, height: 720 });
      await page.setUserAgent(config.userAgent || DEFAULT_SCRAPE_USER_AGENT);
      await page.setExtraHTTPHeaders({
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        'DNT': '1',
        'Connection': 'keep-alive',
        'Upgrade-Insecure-Requests': '1',
      });
    } else if (config.userAgent) {
      await page.setUserAgent(config.userAgent);
    }

    console.log('[GENERIC SCRAPER] Navigating to page...');

    // Navigate with faster wait conditions
    await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: 20000
    });

    tNavigate = Date.now() - t0;
    console.log('[GENERIC SCRAPER] Page loaded, waiting for content...');

    // Wait for dynamic content (configurable, capped to prevent resource exhaustion)
    const waitTime = capWaitTime(config.waitTime, 1000);
    await new Promise(resolve => setTimeout(resolve, waitTime)); // lgtm[js/resource-exhaustion]

    // Check for Cloudflare challenge if configured
    if (config.cloudflareDetection) {
      const pageTitle = await page.title();
      const bodyText = await page.evaluate(() => document.body.innerText);

      // Use enhanced detection with fuzzy matching and expanded patterns
      const challengeDetected = detectCloudflareChallenge(pageTitle, bodyText, config.cloudflareDetection);

      if (challengeDetected) {
        console.log('[GENERIC SCRAPER] Detected challenge page with enhanced detection, waiting...');

        const challengePatterns = ['Just a moment'];

        // Wait for the challenge to complete using fuzzy pattern matching
        await page.waitForFunction(
          (patterns: string[]) => {
            const currentBodyText = document.body.innerText.toLowerCase();
            const currentTitle = document.title.toLowerCase();

            // Check if challenge pattern no longer exists
            return !patterns.some(pattern =>
              currentTitle.includes(pattern.toLowerCase()) ||
              currentBodyText.includes(pattern.toLowerCase())
            );
          },
          { timeout: 10000 },
          challengePatterns // Matches test expectation
        ).catch(() => {
          console.log('[GENERIC SCRAPER] Challenge timeout - proceeding anyway');
        });

        // Wait less after challenge completion (speed optimization)
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    }

    console.log('[GENERIC SCRAPER] Extracting data...');

    // Extract data using the caller-supplied selectors (no site-specific logic)
    const scrapedData = await page.evaluate((selectors) => {
      const data: any = {};

      try {
        // Extract image
        if (selectors.imageSelector) {
          const imageElement = document.querySelector(selectors.imageSelector) as HTMLImageElement;
          if (imageElement && imageElement.src) {
            data.imageUrl = imageElement.src;
          }
        }

        // Extract manufacturer
        if (selectors.manufacturerSelector) {
          const manufacturerElement = document.querySelector(selectors.manufacturerSelector) as HTMLElement;
          if (manufacturerElement && manufacturerElement.textContent) {
            data.manufacturer = manufacturerElement.textContent.trim();
          }
        }

        // Extract name
        if (selectors.nameSelector) {
          const nameElement = document.querySelector(selectors.nameSelector) as HTMLElement;
          if (nameElement && nameElement.textContent) {
            data.name = nameElement.textContent.trim();
          }
        }

        // Extract scale
        if (selectors.scaleSelector) {
          const scaleElement = document.querySelector(selectors.scaleSelector) as HTMLElement;
          if (scaleElement && scaleElement.textContent) {
            const scaleText = scaleElement.textContent.trim();

            // The element might contain extra text - extract just the scale
            // fraction (e.g., "1/7") when present
            const scaleMatch = scaleText.match(/1\/\d+/);
            if (scaleMatch) {
              data.scale = scaleMatch[0];
            } else {
              data.scale = scaleText;
            }
          }
        }

        // Debug: Log what we found
        console.log('Extracted data:', data);

      } catch (extractError) {
        console.error('Error during data extraction:', extractError);
      }

      return data;
    }, config);

    tExtract = Date.now() - t0;
    console.log(`[SCRAPE TIMING] browser=${tBrowser}ms, ctx=${tContext - tBrowser}ms, navigate=${tNavigate - tContext}ms, extract=${tExtract - tNavigate}ms, total=${tExtract}ms`);
    console.log('[GENERIC SCRAPER] Extraction completed:', scrapedData);

    // Optional raw HTML capture (enabled via PERSIST_RAW_HTML=true env var).
    // Default OFF: zero overhead, no extra fields on the payload.
    // The scraper only EMITS these fields on outbound payloads -- it never
    // writes them to any store itself (no S3/MinIO creds live in this service).
    if (process.env.PERSIST_RAW_HTML === 'true') {
      try {
        const pageHtml = await page.content();
        const htmlBuffer = Buffer.from(pageHtml, 'utf-8');
        scrapedData.rawHtmlGz = zlib.gzipSync(htmlBuffer).toString('base64');
        scrapedData.htmlSha = crypto.createHash('sha256').update(htmlBuffer).digest('hex');
        scrapedData.rawHtmlBytes = htmlBuffer.byteLength;
      } catch (rawHtmlError) {
        console.error('[GENERIC SCRAPER] Raw HTML capture failed:', rawHtmlError);
        // Don't fail the scrape - just continue without raw HTML capture
      }
    }

    return scrapedData;

  } catch (error: any) {
    console.error(`[GENERIC SCRAPER] Error: ${error.message}`);
    // Log more detailed error information
    if (error instanceof Error) {
      console.error(`[GENERIC SCRAPER] Detailed Error:
        Name: ${error.name}
        Message: ${error.message}
        Stack: ${error.stack}`);
    }
    // All errors should throw - callers handle retries and failure reporting
    throw error;
  } finally {
    try {
      // Close browser context (browser stays alive for pool reuse)
      if (context && 'close' in context && typeof context.close === 'function') {
        await context.close().catch((closeError: any) => {
          console.error('[GENERIC SCRAPER] Error closing context:', closeError);
        });
        console.log('[GENERIC SCRAPER] Context closed');
      }
    } catch (contextClosed) {
      console.log('[GENERIC SCRAPER] Context closing encountered an issue:', contextClosed);
    }

    // Return browser to pool if it came from the pool
    /* istanbul ignore next - Finally block execution varies in mocked tests */
    if (browser && isPooledBrowser) {
      await BrowserPool.returnBrowser(browser);
      console.log('[GENERIC SCRAPER] Browser returned to pool');
    }

    // NOTE: Browser is NOT closed here - it stays alive in the pool for reuse
    // This is the fix for Issue #55 - browser context reuse
  }
}

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('[GENERIC SCRAPER] Received SIGTERM, closing browser pool...');
  await BrowserPool.closeAll();
});

process.on('SIGINT', async () => {
  console.log('[GENERIC SCRAPER] Received SIGINT, closing browser pool...');
  await BrowserPool.closeAll();
});
