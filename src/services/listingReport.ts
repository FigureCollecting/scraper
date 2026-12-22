/**
 * LIST-REPORT (`SCRAPE_CATALOG_REPORT_LISTS`): each store list page /catalog reads is sent to the spine as one
 * ingest-contract `ListingPage` (SpineIngest.ReportListingPage): the products on it with their prices, compare-at
 * prices, availability and tags, or the store's refusal. The store is sent no extra request.
 *
 * - OFF unless a store is named. Unset builds nothing: no client, no counters moving, /catalog as before.
 * - THE ANSWER NEVER WAITS. `offer` stamps the read time and takes a slot; the parse and the send start after the
 *   answer is out. Nothing here can throw into, fail or delay /catalog.
 * - BOUNDED: one page in flight per store (so a store's pages arrive in the order they were read) and at most
 *   MAX_LIST_REPORTS_IN_FLIGHT overall, held through the retries. A page past either bound is dropped and counted.
 * - ONLY A STORE'S ANSWER. The engine offers a page only where the store answered (listing axis, the fetch seam):
 *   never the maxPages guard's synthesized page, a cooldown, a timeout or a transport error. An answer without an
 *   HTTP status (the browser lane) cannot be sent, for the contract has no status-less page: it is counted.
 * - A PAGE IS SENT WHOLE OR AS UNREADABLE. The ruleset's `extractListingFacts` (plugin-contract 0.18.0) reads the
 *   facts; its answer is untrusted and checked here against every structural rule of the contract. Any product that
 *   breaks one, or a products.json body whose product count differs from the items, makes the page UNREADABLE with
 *   no items: a page short by one product would look like the list's last page and end a sweep early.
 * - THE SWEEP is the crawler's (`x-list-sweep`, see routes/catalog.ts). A read that would START a sweep carries its
 *   id only when it was served with products, as the crawler starts a sweep only then; otherwise it goes alone.
 * - `read_at` is stamped once, when the answer arrives, strictly increasing per (store, page) in this process, and
 *   the message is built once: a retry re-sends the same bytes (the spine's idempotency key holds read_at).
 */
import type { ExtractionRuleset } from '@figurecollecting/scraper-plugin-contract';
import { create, toBinary } from '@bufbuild/protobuf';
import { ListingPageSchema, ListingPageOutcome, type ListingPage, type ListingItem } from '@figurecollecting/ingest-contract';
import { normalizeHost } from './challengeCooldown.js';
import { ListingReporter, type ListingSendOutcome } from './listingReporter.js';
import { sanitizeForLog } from '../utils/security.js';

/** Env var naming the stores whose list pages are reported: `siteId,siteId,...`. Unset or empty = off. */
export const LIST_REPORT_ENV = 'SCRAPE_CATALOG_REPORT_LISTS';

/** Pages being parsed or sent at once, over all stores. The crawler reads a few an hour. */
export const MAX_LIST_REPORTS_IN_FLIGHT = 4;

/** The largest body parsed. A full page of 250 products is about 1 MB. */
export const MAX_REPORTED_PAGE_BYTES = 8 * 1024 * 1024;

/**
 * The largest encoded ListingPage sent. The ruleset's parser has no size cap, and Connect's own limit is about
 * 4 GiB, so this names one: 4 MiB, gRPC's default receive limit. The store fixtures encode to 230-670 bytes a
 * product, so a FULL page of 250 is at most about 170 KB. A page over it is not sent and is counted lost (messageTooLarge); it is never cut to fit, for a
 * short page would look like the list's last page.
 */
export const MAX_LISTING_MESSAGE_BYTES = 4 * 1024 * 1024;

/** The contract's bound on a page: its page_limit and its items. */
export const MAX_PAGE_LIMIT = 250;

/** The crawler's sweep id: the ISO instant its sweep started, as `new Date().toISOString()` writes it. */
export const SWEEP_ID_FORMAT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** (store, page) read times remembered for the strictly-increasing rule; the oldest is forgotten past this. */
const MAX_STAMPED_PAGES = 10_000;

/** Drops are logged at most once a minute, with their count. */
const DROP_LOG_INTERVAL_MS = 60_000;

const SAFE_SITE_ID = /^[A-Za-z0-9_-]+$/;
const DIGITS = /^\d+$/;
/** NUL (PostgreSQL text refuses it) and lone UTF-16 surrogates (not UTF-8 on the wire). */
const UNSENDABLE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export interface ListSweep {
  id: string;
  /** This read would start the sweep (page 1, no sweep under way). */
  start: boolean;
}

/** The crawler's sweep headers: `undefined` when none was sent, `'bad'` when one is malformed (the page goes alone). */
export function parseListSweep(id: string | undefined, start: string | undefined): ListSweep | 'bad' | undefined {
  if (id === undefined) return start === undefined ? undefined : 'bad';
  if (!SWEEP_ID_FORMAT.test(id) || !Number.isFinite(Date.parse(id))) return 'bad';
  if (start !== undefined && start !== '1') return 'bad';
  return { id, start: start === '1' };
}

/** What the engine saw of one list page the store answered. */
export interface ListAnswer {
  siteId: string;
  page: number;
  /** The address asked for. */
  url: string;
  /** Where the body came from, after redirects. */
  finalUrl?: string;
  /** The store's HTTP status; undefined = the lane saw none. */
  status: number | undefined;
  /** `served`: a clean 2xx whose facts the ruleset reads; `refused`: the store refused; `unreadable`: 2xx, not a list. */
  outcome: 'served' | 'refused' | 'unreadable';
  /** The body (served only). */
  body?: string;
  ruleset: Partial<Pick<ExtractionRuleset, 'version' | 'extractListingFacts'>>;
  /** The crawler's sweep headers, parsed (parseListSweep); `'bad'` = malformed: counted, and the page goes alone. */
  sweep?: ListSweep | 'bad';
}

export type ListSkipReason =
  | 'statusBlind' | 'redirected' | 'noLimit' | 'noParser' | 'busy' | 'storeBusy' | 'tooLarge' | 'badSweepHeader' | 'disabled' | 'error';

/** Why a page went UNREADABLE: the engine's own words only (a parser's reason is never a counter key). */
export type UnreadableReason =
  | 'engine' | 'parser' | 'parserError' | 'malformed' | 'overLimit' | 'badItem' | 'duplicateId' | 'unsafeId' | 'badVariant' | 'badPrimary' | 'countMismatch' | 'notAList';

const SKIP_REASONS: ListSkipReason[] = ['statusBlind', 'redirected', 'noLimit', 'noParser', 'busy', 'storeBusy', 'tooLarge', 'badSweepHeader', 'disabled', 'error'];
const UNREADABLE_REASONS: UnreadableReason[] = ['engine', 'parser', 'parserError', 'malformed', 'overLimit', 'badItem', 'duplicateId', 'unsafeId', 'badVariant', 'badPrimary', 'countMismatch', 'notAList'];

const zeros = <K extends string>(keys: K[]): Record<K, number> => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

/** /health/detailed `listingReport`. */
export interface ListingReportView {
  enabled: boolean;
  stores: string[];
  /** The spine answered UNIMPLEMENTED: nothing is sent until a restart. */
  disabled: boolean;
  inFlight: number;
  /** Pages handed to the spine (each counted once, whatever its retries). */
  sent: number;
  outcomes: { served: number; refused: number; unreadable: number };
  unreadable: Record<UnreadableReason, number>;
  acked: { pages: number; written: number; unchanged: number; superseded: number };
  skipped: Record<ListSkipReason, number>;
  /** Retries made (tries past the first). */
  retried: number;
  /** Pages never taken by the spine: given up on after their retries, or never sent for their size. */
  lost: number;
  /**
   * `lost` by reason: `spine` (the RPC failed, or answered UNIMPLEMENTED), `messageTooLarge` (over
   * MAX_LISTING_MESSAGE_BYTES, not sent), `shutdown` (still in flight when the drain at shutdown ran out).
   */
  lostBy: { spine: number; messageTooLarge: number; shutdown: number };
  /** Pages the spine refused as INVALID_ARGUMENT. */
  invalid: number;
  /** Acks that broke written + unchanged + superseded == items. */
  spineFault: number;
}

/** What delivers a built page; ListingReporter in the process. */
export interface ListingSender {
  send(page: ListingPage): Promise<ListingSendOutcome>;
  readonly disabled: boolean;
}

export interface ListingReportDeps {
  sender: ListingSender;
  now?: () => number;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  /** The encoded message cap (tests); MAX_LISTING_MESSAGE_BYTES by default. */
  maxMessageBytes?: number;
}

/** The page size asked for, from the URL's `limit`: 1..250, else undefined (the contract needs one). */
function pageLimitOf(url: string): number | undefined {
  const raw = URL.canParse(url) ? new URL(url).searchParams.get('limit') : null;
  if (raw === null || !DIGITS.test(raw)) return undefined;
  const limit = Number(raw);
  return limit >= 1 && limit <= MAX_PAGE_LIMIT ? limit : undefined;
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

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sendable = (v: unknown): v is string => typeof v === 'string' && !UNSENDABLE.test(v);
const optionalString = (v: unknown): boolean => v === undefined || sendable(v);
/** A platform number as decimal digits, within what JSON.parse keeps exactly: past 2^53 it was rounded on the way. */
const platformNumber = (v: unknown): v is string => sendable(v) && DIGITS.test(v) && Number.isSafeInteger(Number(v));

type Checked = { ok: true; items: ListingItem[] } | { ok: false; reason: UnreadableReason };

/**
 * The ruleset's facts, checked against every structural rule of the contract, and against the body itself for a
 * products.json list (the number of products, and an empty list that says more than that, like
 * `{"errors":"Throttled","products":[]}`). Any break = UNREADABLE: the page is never sent short.
 */
export function checkFacts(facts: unknown, pageLimit: number, url: string, body: string): Checked {
  const bad = (reason: UnreadableReason): Checked => ({ ok: false, reason });
  if (!isObject(facts) || !Array.isArray(facts.items)) return bad('malformed');
  if (facts.outcome === 'unreadable') return bad('parser');
  if (facts.outcome !== 'served') return bad('malformed');
  const raw = facts.items as unknown[];
  if (raw.length > pageLimit) return bad('overLimit');
  if (new URL(url).pathname.endsWith('/products.json')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return bad('notAList');
    }
    if (!isObject(parsed) || !Array.isArray(parsed.products)) return bad('notAList');
    if (parsed.products.length === 0 && Object.keys(parsed).length > 1) return bad('notAList');
    if (parsed.products.length !== raw.length) return bad('countMismatch');
  }
  const ids = new Set<string>();
  const items: ListingItem[] = [];
  for (const it of raw) {
    if (!isObject(it) || !sendable(it.itemId) || it.itemId === '') return bad('badItem');
    if (DIGITS.test(it.itemId) && !Number.isSafeInteger(Number(it.itemId))) return bad('unsafeId');
    if (it.platformProductId !== undefined && !platformNumber(it.platformProductId)) return bad('unsafeId');
    if (!optionalString(it.handle) || !optionalString(it.publishedAt)) return bad('badItem');
    if (!Array.isArray(it.tags) || !it.tags.every(sendable)) return bad('badItem');
    if (ids.has(it.itemId)) return bad('duplicateId');
    ids.add(it.itemId);
    if (!Array.isArray(it.variants) || it.variants.length === 0) return bad('badVariant');
    const variantIds = new Set<string>();
    const variants: ListingItem['variants'] = [];
    for (const v of it.variants as unknown[]) {
      if (!isObject(v) || !platformNumber(v.variantId) || variantIds.has(v.variantId)) return bad('badVariant');
      if (!optionalString(v.title) || !optionalString(v.price) || !optionalString(v.compareAt)) return bad('badVariant');
      if (v.available !== undefined && typeof v.available !== 'boolean') return bad('badVariant');
      variantIds.add(v.variantId);
      variants.push({
        $typeName: 'ingest.v1.ListingVariant',
        variantId: v.variantId,
        ...(v.title !== undefined ? { title: v.title as string } : {}),
        ...(v.price !== undefined ? { price: v.price as string } : {}),
        ...(v.compareAt !== undefined ? { compareAt: v.compareAt as string } : {}),
        ...(v.available !== undefined ? { available: v.available } : {}),
      });
    }
    if (it.primaryVariantId !== undefined && !(typeof it.primaryVariantId === 'string' && variantIds.has(it.primaryVariantId))) return bad('badPrimary');
    items.push({
      $typeName: 'ingest.v1.ListingItem',
      itemId: it.itemId,
      ...(it.platformProductId !== undefined ? { platformProductId: it.platformProductId as string } : {}),
      ...(it.handle !== undefined ? { handle: it.handle as string } : {}),
      tags: { $typeName: 'ingest.v1.ListingTags', values: [...(it.tags as string[])] },
      ...(it.publishedAt !== undefined ? { publishedAt: it.publishedAt as string } : {}),
      variants,
      ...(it.primaryVariantId !== undefined ? { primaryVariantId: it.primaryVariantId } : {}),
    });
  }
  return { ok: true, items };
}

const WIRE_OUTCOME = { served: ListingPageOutcome.SERVED, refused: ListingPageOutcome.REFUSED, unreadable: ListingPageOutcome.UNREADABLE } as const;

export class ListingReport {
  private readonly stores: string[] = [];
  private readonly warningLines: string[] = [];
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly warn: (message: string) => void;
  private readonly busyStores = new Set<string>();
  private readonly lastStamp = new Map<string, number>();
  private readonly pending = new Set<Promise<void>>();
  private readonly stats = {
    sent: 0,
    outcomes: { served: 0, refused: 0, unreadable: 0 },
    unreadable: zeros(UNREADABLE_REASONS),
    acked: { pages: 0, written: 0, unchanged: 0, superseded: 0 },
    skipped: zeros(SKIP_REASONS),
    retried: 0,
    lost: 0,
    lostBy: { spine: 0, messageTooLarge: 0, shutdown: 0 },
    invalid: 0,
    spineFault: 0,
  };
  private droppedSinceLine = 0;
  private lastDropLogAt: number | undefined;

  constructor(raw: string | undefined, private readonly deps: ListingReportDeps) {
    this.now = deps.now ?? Date.now;
    // eslint-disable-next-line no-console
    this.log = deps.log ?? ((m) => console.log(m));
    // eslint-disable-next-line no-console
    this.warn = deps.warn ?? ((m) => console.warn(m));
    for (const entry of (raw ?? '').split(',').map((part) => part.trim())) {
      if (entry === '') continue;
      if (['all', 'off'].includes(entry.toLowerCase()) || !SAFE_SITE_ID.test(entry)) {
        this.warningLines.push(`[LIST-REPORT] WARN ${LIST_REPORT_ENV} entry "${sanitizeForLog(entry)}" is not a siteId; ignored`);
      } else if (!this.stores.includes(entry)) {
        this.stores.push(entry);
      }
    }
  }

  covers(siteId: string): boolean {
    return this.stores.includes(siteId);
  }

  /** Take one page the store answered, or count why not. Returns at once and never throws. */
  offer(answer: ListAnswer): void {
    try {
      const { siteId, page, url, status } = answer;
      if (!this.covers(siteId)) return;
      // Counted only: the page itself still goes, alone.
      if (answer.sweep === 'bad') this.stats.skipped.badSweepHeader += 1;
      if (this.deps.sender.disabled) return this.skip('disabled');
      if (status === undefined) return this.skip('statusBlind');
      if (answer.finalUrl !== undefined && !isPageAskedFor(url, answer.finalUrl)) return this.skip('redirected');
      const pageLimit = pageLimitOf(url);
      if (pageLimit === undefined) return this.skip('noLimit');
      if (typeof answer.ruleset.extractListingFacts !== 'function') return this.skip('noParser');
      if (this.busyStores.size >= MAX_LIST_REPORTS_IN_FLIGHT) return this.skip('busy');
      if (this.busyStores.has(siteId)) return this.skip('storeBusy');
      const readAt = this.stamp(siteId, page);
      this.busyStores.add(siteId);
      const work = new Promise<void>((resolve) => {
        // A macrotask, so the /catalog answer is out before this page costs the event loop anything.
        setImmediate(() => {
          this.report(answer, pageLimit, readAt)
            .catch(() => this.skip('error'))
            .finally(() => {
              this.busyStores.delete(siteId);
              resolve();
            });
        });
      });
      this.pending.add(work);
      void work.finally(() => this.pending.delete(work));
    } catch {
      this.skip('error');
    }
  }

  /** The read time: now, or 1 ms past the last read of the same (store, page) when the clock has not moved past it. */
  private stamp(siteId: string, page: number): string {
    const key = `${siteId}\u0000${page}`;
    const last = this.lastStamp.get(key);
    let at = this.now();
    if (last !== undefined && at <= last) at = last + 1;
    this.lastStamp.delete(key);
    this.lastStamp.set(key, at);
    if (this.lastStamp.size > MAX_STAMPED_PAGES) this.lastStamp.delete(this.lastStamp.keys().next().value as string);
    return new Date(at).toISOString();
  }

  private async report(answer: ListAnswer, pageLimit: number, readAt: string): Promise<void> {
    const { siteId, page, url, status } = answer;
    let outcome = answer.outcome;
    let items: ListingItem[] = [];
    let why: UnreadableReason | undefined = outcome === 'unreadable' ? 'engine' : undefined;
    if (outcome === 'served' && !(status! >= 200 && status! <= 299)) outcome = 'refused';
    if (outcome === 'served') {
      const body = answer.body ?? '';
      if (Buffer.byteLength(body) > MAX_REPORTED_PAGE_BYTES) return this.skip('tooLarge');
      let facts: unknown;
      try {
        facts = await answer.ruleset.extractListingFacts!(body, url);
      } catch {
        why = 'parserError';
      }
      if (why === undefined) {
        const checked = checkFacts(facts, pageLimit, url, body);
        if (checked.ok) items = checked.items;
        else why = checked.reason;
      }
      if (why !== undefined) outcome = 'unreadable';
    }
    const sweep = answer.sweep === 'bad' ? undefined : answer.sweep;
    const carriesSweep = sweep !== undefined && (!sweep.start || (outcome === 'served' && items.length > 0));
    const message = create(ListingPageSchema, {
      site: siteId,
      url,
      page,
      pageLimit,
      readAt,
      outcome: WIRE_OUTCOME[outcome],
      httpStatus: status!,
      ...(carriesSweep ? { sweepId: sweep.id } : {}),
      ...(answer.ruleset.version !== undefined ? { rulesetVersion: answer.ruleset.version } : {}),
      items,
    });
    const line = `${sanitizeForLog(siteId)} page ${page}: ${outcome.toUpperCase()}${why ? ` (${why})` : ''} status=${status} items=${items.length} sweep=${carriesSweep ? sweep.id : 'none'}`;
    const cap = this.deps.maxMessageBytes ?? MAX_LISTING_MESSAGE_BYTES;
    const bytes = toBinary(ListingPageSchema, message).byteLength;
    if (bytes > cap) {
      this.stats.lost += 1;
      this.stats.lostBy.messageTooLarge += 1;
      this.warn(`[LIST-REPORT] WARN ${sanitizeForLog(siteId)} page ${page}: ${outcome.toUpperCase()} message of ${bytes} bytes is over the ${cap}-byte cap: not sent (lost); ${line}`);
      return;
    }
    this.stats.sent += 1;
    this.stats.outcomes[outcome] += 1;
    if (why !== undefined) this.stats.unreadable[why] += 1;
    const out = await this.deps.sender.send(message);
    this.stats.retried += Math.max(0, out.tries - 1);
    if (out.result === 'acked') {
      this.stats.acked.pages += 1;
      this.stats.acked.written += out.ack.written;
      this.stats.acked.unchanged += out.ack.unchanged;
      this.stats.acked.superseded += out.ack.superseded;
      if (!out.conserved) this.stats.spineFault += 1;
      this.log(`[LIST-REPORT] sent ${line}: written=${out.ack.written} unchanged=${out.ack.unchanged} superseded=${out.ack.superseded}`);
    } else if (out.result === 'invalid') {
      this.stats.invalid += 1;
    } else {
      // `lost`, or `disabled`: the spine answered UNIMPLEMENTED to this page, which was sent and not taken.
      this.stats.lost += 1;
      this.stats.lostBy.spine += 1;
    }
  }

  /** Count one page not sent, and say so at most once a minute. */
  skip(reason: ListSkipReason): void {
    this.stats.skipped[reason] += 1;
    this.droppedSinceLine += 1;
    const now = this.now();
    if (this.lastDropLogAt !== undefined && now - this.lastDropLogAt < DROP_LOG_INTERVAL_MS) return;
    this.lastDropLogAt = now;
    const counts = SKIP_REASONS.filter((r) => this.stats.skipped[r] > 0).map((r) => `${r} ${this.stats.skipped[r]}`).join(', ');
    this.warn(`[LIST-REPORT] WARN ${this.droppedSinceLine} list page(s) not sent since the last line (last: ${reason}); in total ${counts}`);
    this.droppedSinceLine = 0;
  }

  /** Resolves when every page taken so far is settled (tests; a shutdown uses drain, which is bounded). */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  /**
   * A clean shutdown: wait up to `timeoutMs` for the pages in flight. A page still in flight then (a spine that is
   * down retries for minutes) is counted lost (`shutdown`) and named in one WARN line; its sweep stays incomplete.
   */
  async drain(timeoutMs: number): Promise<{ drained: boolean; abandoned: number }> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), timeoutMs);
      timer.unref();
    });
    const late = await Promise.race([this.settled().then(() => false), timedOut]);
    clearTimeout(timer);
    if (!late) return { drained: true, abandoned: 0 };
    const abandoned = this.busyStores.size;
    this.stats.lost += abandoned;
    this.stats.lostBy.shutdown += abandoned;
    this.warn(`[LIST-REPORT] WARN ${abandoned} list page(s) still in flight at shutdown abandoned (lost) after ${timeoutMs} ms`);
    return { drained: false, abandoned };
  }

  view(): ListingReportView {
    const s = this.stats;
    return {
      enabled: true,
      stores: [...this.stores],
      disabled: this.deps.sender.disabled,
      inFlight: this.busyStores.size,
      sent: s.sent,
      outcomes: { ...s.outcomes },
      unreadable: { ...s.unreadable },
      acked: { ...s.acked },
      skipped: { ...s.skipped },
      retried: s.retried,
      lost: s.lost,
      lostBy: { ...s.lostBy },
      invalid: s.invalid,
      spineFault: s.spineFault,
    };
  }

  /** One boot WARN line per entry the scope ignores. */
  warnings(): string[] {
    return [...this.warningLines];
  }

  /** One boot log line naming the scope. */
  describe(): string {
    return this.stores.length === 0
      ? `[LIST-REPORT] ${LIST_REPORT_ENV} names no store: no list page is reported`
      : `[LIST-REPORT] ${LIST_REPORT_ENV}=${this.stores.join(', ')}: list pages are reported to the spine`;
  }
}

/** The view when reporting is off. */
const OFF_VIEW = (): ListingReportView => ({
  enabled: false,
  stores: [],
  disabled: false,
  inFlight: 0,
  sent: 0,
  outcomes: { served: 0, refused: 0, unreadable: 0 },
  unreadable: zeros(UNREADABLE_REASONS),
  acked: { pages: 0, written: 0, unchanged: 0, superseded: 0 },
  skipped: zeros(SKIP_REASONS),
  retried: 0,
  lost: 0,
  lostBy: { spine: 0, messageTooLarge: 0, shutdown: 0 },
  invalid: 0,
  spineFault: 0,
});

/** `undefined` = not read yet, `null` = off. */
let shared: ListingReport | null | undefined;

/**
 * The process instance, its scope read from the environment once. Undefined, and nothing built, when unset or
 * empty, or when INGEST_BASE_URL is unset (said once: there is no spine to send to).
 */
export function getListingReport(env: NodeJS.ProcessEnv = process.env): ListingReport | undefined {
  if (shared === undefined) {
    const raw = env[LIST_REPORT_ENV];
    if (!raw?.trim()) {
      shared = null;
    } else if (!env.INGEST_BASE_URL) {
      // eslint-disable-next-line no-console
      console.warn(`[LIST-REPORT] WARN ${LIST_REPORT_ENV} is set but INGEST_BASE_URL is not: no list page is reported`);
      shared = null;
    } else {
      shared = new ListingReport(raw, { sender: new ListingReporter({ baseUrl: env.INGEST_BASE_URL }) });
    }
  }
  return shared ?? undefined;
}

/** Test seam: replace (or with `null`, forget) the process instance. */
export function setListingReport(report: ListingReport | null): void {
  shared = report ?? undefined;
}

/** How long a clean shutdown waits for the list pages in flight. */
export const LIST_REPORT_DRAIN_MS = 5_000;

/** The shutdown drain of the process instance; nothing to wait for when off. Never builds one. */
export async function drainListingReport(timeoutMs: number = LIST_REPORT_DRAIN_MS): Promise<{ drained: boolean; abandoned: number }> {
  return shared ? shared.drain(timeoutMs) : { drained: true, abandoned: 0 };
}

/** /health/detailed `listingReport`: the process instance's counters, or the off view. Never builds one. */
export function listingReportView(): ListingReportView {
  return shared ? shared.view() : OFF_VIEW();
}
