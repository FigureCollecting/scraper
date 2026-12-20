/**
 * LIST-KEEP: GET /catalog already downloads a Shopify store's `/products.json` page (price, compare-at,
 * availability and tags of up to 250 products) and keeps only the addresses. For the stores named in
 * `SCRAPE_CATALOG_KEEP_LISTS` the page itself is kept as well: one object in the raw store, and one ReportCapture
 * per read, with the empty item id the contract defines for "a listing". The store is sent no extra request.
 *
 * - OFF unless a store is named. Unset builds nothing.
 * - THE ANSWER NEVER WAITS. `offer` only takes a slot; parsing, hashing and the upload start after the answer.
 *   Nothing here can throw into, fail or delay /catalog.
 * - BOUNDED: at most MAX_LISTS_IN_FLIGHT pages of at most MAX_LIST_PAGE_BYTES each, from the offer until the spine
 *   has answered the report. A page past either bound is dropped and counted, never queued.
 * - ONLY A LIST: the caller offers only a 2xx it saw and judged clean; here the address must end in
 *   `/products.json` and the body must hold a `products` list. An empty first page is not a list. An empty later
 *   page is the list's END, and is marked so (`listing=end` in the content type, `listing-end` on the object), but
 *   only when the body says nothing else: `{"errors":"Throttled","products":[]}` is a refusal.
 * - THE PAGE ASKED FOR: one redirected to another store, list or page is dropped, for it would be filed as ours.
 * - REPORTED ONLY ONCE AT REST, so no row names an object that is not there. Every read is its own report, also
 *   when the bytes are the same: "nothing changed by 2 PM" is a fact, and the object's own metadata is its first
 *   writer's. A page the spine did not take is logged as not reported, never as kept.
 */
import { resolveServiceIdentity } from '@figurecollecting/fc-shared/server/log';
import { buildRawCapture, type CaptureSink } from './captureSink.js';
import { createCaptureReporterFromEnv, type StoredCaptureReport } from './captureReporter.js';
import { normalizeHost } from './challengeCooldown.js';
import { getRawCaptureSink } from './s3ObjectStore.js';
import { sanitizeForLog } from '../utils/security.js';

/** Env var naming the stores whose list pages are kept: `siteId,siteId,...`. Unset or empty = off. */
export const LIST_KEEP_ENV = 'SCRAPE_CATALOG_KEEP_LISTS';

/** Pages being stored or reported at once, over all stores. The crawler reads a few an hour. */
export const MAX_LISTS_IN_FLIGHT = 4;

/** The largest page kept. A full page of 250 products is about 1 MB. */
export const MAX_LIST_PAGE_BYTES = 8 * 1024 * 1024;

/** Drops are logged at most once a minute, with their count. */
const DROP_LOG_INTERVAL_MS = 60_000;

/** A siteId is a plain token, as the engine's other per-store knobs require. */
const SAFE_SITE_ID = /^[A-Za-z0-9_-]+$/;

/** One list page the store served: a 2xx the lane saw, which the gate judged clean. */
export interface ServedListing {
  siteId: string;
  page: number;
  /** The store's first page, by its profile. */
  firstPage: boolean;
  /** The address asked for. */
  url: string;
  /** Where the body came from, after redirects. */
  finalUrl?: string;
  status: number;
  body: string;
  rulesetVersion?: string;
}

export interface ListKeepDeps {
  sink: CaptureSink;
  /** Answers whether the spine took it. Absent = pages are stored and not reported (REPORT_CAPTURES off). */
  report?: (report: StoredCaptureReport) => Promise<boolean>;
  /** In the identity of the spine's row, which must name one. */
  engineVersion: string;
  now?: () => number;
}

type DropReason = 'busy' | 'tooLarge' | 'redirected' | 'notStored';

/** How many products a Shopify list body holds; undefined when it is not one, or is empty and says more than that. */
function productCount(url: string, body: string): number | undefined {
  if (!new URL(url).pathname.endsWith('/products.json')) return undefined;
  const parsed = JSON.parse(body) as { products?: unknown } | null;
  if (!parsed || !Array.isArray(parsed.products)) return undefined;
  return parsed.products.length === 0 && Object.keys(parsed).length > 1 ? undefined : parsed.products.length;
}

/** Whether the body came from the page asked for: same host (`www.` aside), same path, every parameter we sent. */
function isPageAskedFor(url: string, finalUrl: string): boolean {
  if (!URL.canParse(finalUrl)) return false;
  const asked = new URL(url);
  const got = new URL(finalUrl);
  return (
    normalizeHost(got.hostname) === normalizeHost(asked.hostname) &&
    got.pathname === asked.pathname &&
    [...asked.searchParams].every(([name, value]) => got.searchParams.get(name) === value)
  );
}

export class ListKeep {
  private readonly stores: string[] = [];
  private readonly warningLines: string[] = [];
  private readonly now: () => number;
  private inFlight = 0;
  private readonly dropped: Record<DropReason, number> = { busy: 0, tooLarge: 0, redirected: 0, notStored: 0 };
  private droppedTotal = 0;
  private lastDropLogAt: number | undefined;

  constructor(raw: string | undefined, private readonly deps: ListKeepDeps) {
    this.now = deps.now ?? Date.now;
    for (const entry of (raw ?? '').split(',').map(part => part.trim())) {
      if (entry === '') continue;
      if (['all', 'off'].includes(entry.toLowerCase()) || !SAFE_SITE_ID.test(entry)) {
        this.warningLines.push(`[LIST-KEEP] WARN ${LIST_KEEP_ENV} entry "${sanitizeForLog(entry)}" is not a siteId; ignored`);
      } else if (!this.stores.includes(entry)) {
        this.stores.push(entry);
      }
    }
  }

  covers(siteId: string): boolean {
    return this.stores.includes(siteId);
  }

  /** Take a served page, or drop it. Returns at once and never throws. */
  offer(served: ServedListing): void {
    if (!this.covers(served.siteId)) return;
    if (this.inFlight >= MAX_LISTS_IN_FLIGHT) {
      this.drop('busy');
      return;
    }
    this.inFlight += 1;
    const readAt = new Date(this.now()).toISOString();
    // A macrotask, so the /catalog answer is out before this page costs the event loop anything.
    setImmediate(() => {
      void this.keep(served, readAt)
        .catch(() => this.drop('notStored'))
        .finally(() => { this.inFlight -= 1; });
    });
  }

  private async keep(served: ServedListing, readAt: string): Promise<void> {
    const { siteId, page, url, finalUrl, rulesetVersion } = served;
    // Measured without a copy: nothing bounds the body before this.
    if (Buffer.byteLength(served.body) > MAX_LIST_PAGE_BYTES) return this.drop('tooLarge');
    if (finalUrl !== undefined && !isPageAskedFor(url, finalUrl)) return this.drop('redirected');
    const bytes = Buffer.from(served.body, 'utf8');
    const items = productCount(url, served.body);
    if (items === undefined || (items === 0 && served.firstPage)) return;
    const end = items === 0;
    const contentType = `application/json; listing=${end ? 'end' : 'page'}`;

    const capture = buildRawCapture({ url, finalUrl, lane: 'api', bytes, statusCode: served.status, contentType, fetchedAt: readAt });
    const stored = await this.deps.sink.persist?.({ ...capture, listing: { store: siteId, page, items, end } });
    if (!stored) return this.drop('notStored');
    const line =
      `${siteId} page ${page}: items=${items} bytes=${bytes.length} key=${stored.storageKey} ` +
      `object=${stored.alreadyStored ? 'same' : 'new'} end=${end}`;
    if (!this.deps.report) {
      // eslint-disable-next-line no-console
      console.log(`[LIST-KEEP] stored, reporting is off: ${line}`);
      return;
    }
    let reported = false;
    try {
      reported = await this.deps.report({
        site: siteId, url, lane: 'api', sha256: capture.sha256, bytesLen: bytes.length, storageKey: stored.storageKey, fetchedAt: readAt,
        alreadyStored: stored.alreadyStored, httpStatus: served.status, contentType, engineVersion: this.deps.engineVersion,
        ...(capture.finalUrl !== undefined ? { finalUrl: capture.finalUrl } : {}),
        ...(rulesetVersion !== undefined ? { rulesetVersion } : {}),
      });
    } catch {
      // Said below. The reporter counts and logs why.
    }
    // eslint-disable-next-line no-console
    if (reported) console.log(`[LIST-KEEP] kept ${line}`);
    // eslint-disable-next-line no-console
    else console.warn(`[LIST-KEEP] WARN stored but NOT reported ${line}`);
  }

  /** Count one page not kept, and say so at most once a minute. */
  private drop(reason: DropReason): void {
    this.dropped[reason] += 1;
    this.droppedTotal += 1;
    const now = this.now();
    if (this.lastDropLogAt !== undefined && now - this.lastDropLogAt < DROP_LOG_INTERVAL_MS) return;
    this.lastDropLogAt = now;
    const { busy, tooLarge, redirected, notStored } = this.dropped;
    this.dropped.busy = this.dropped.tooLarge = this.dropped.redirected = this.dropped.notStored = 0;
    // eslint-disable-next-line no-console
    console.warn(
      `[LIST-KEEP] WARN ${busy + tooLarge + redirected + notStored} list page(s) not kept since the last line ` +
        `(busy ${busy}, too large ${tooLarge}, redirected ${redirected}, not stored ${notStored}), ${this.droppedTotal} in total; ` +
        `${this.inFlight} of ${MAX_LISTS_IN_FLIGHT} in flight`,
    );
  }

  /** One boot WARN line per entry the scope ignores. */
  warnings(): string[] {
    return [...this.warningLines];
  }

  /** One boot log line naming the scope. */
  describe(): string {
    return this.stores.length === 0
      ? `[LIST-KEEP] ${LIST_KEEP_ENV} off: no list page is kept`
      : `[LIST-KEEP] ${LIST_KEEP_ENV}=${this.stores.join(', ')}: served list pages are stored${this.deps.report ? ' and reported' : ', NOT reported (REPORT_CAPTURES is off)'}`;
  }
}

/** `undefined` = not read yet, `null` = off. */
let shared: ListKeep | null | undefined;

/** The process instance, its scope read from the environment once. Undefined, and nothing built, when unset or empty. */
export function getListKeep(env: NodeJS.ProcessEnv = process.env): ListKeep | undefined {
  if (shared === undefined) {
    const raw = env[LIST_KEEP_ENV];
    if (!raw?.trim()) {
      shared = null;
    } else {
      const reporter = createCaptureReporterFromEnv(env);
      shared = new ListKeep(raw, {
        sink: getRawCaptureSink(),
        engineVersion: resolveServiceIdentity(env).version,
        ...(reporter ? { report: r => reporter.tryReport(r) } : {}),
      });
    }
  }
  return shared ?? undefined;
}

/** Test seam: replace (or with `null`, forget) the process instance. */
export function setListKeep(keep: ListKeep | null): void {
  shared = keep ?? undefined;
}
