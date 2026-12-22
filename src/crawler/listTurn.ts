/**
 * LIST-TURN (`CRAWLER_LIST_TURN`): the setting, the saved note and the record hold. The pass itself is
 * crawler.ts `listTurnPhase`; everything here is pure except the health reader.
 *
 * `siteId:fixed:sweep` (csv), e.g. `sentai:0:1,solaris:1:2`: each pass reads list pages 1..`fixed`, then the next
 * `sweep` pages of a SWEEP over the whole list, in ascending order. For these stores the recent and backfill
 * phases and the 7-day re-read of known products are off; new products are still collected. Empty (the default) =
 * no store.
 *
 * THE RECORD HOLD. While a store refuses record reads the crawler posts none for it: the retry driver owns the
 * one trial. "Refuses" is read from our scraper's own /health/detailed: the host's last stop has no clean record
 * read after it (a clean list page does not count). Held products are not written to the ledger, so a later list
 * read meets them again. Two limits of that:
 *   - arm the retry driver's denial gate and re-check for the store FIRST: they send the read that ends a hold;
 *   - the scraper keeps that history in memory: a restart forgets a stop that has ended, so new products go out
 *     until the store refuses again.
 */
import { normalizeSelectHost } from '../services/hostSelect.js';
import type { FetchLike } from './crawler.js';

export interface ListTurnPlan {
  /** Pages 1..fixed are read on every pass. */
  fixed: number;
  /** Pages of the sweep read on every pass, after the fixed ones. */
  sweep: number;
}

const ENV = 'CRAWLER_LIST_TURN';
const MAX_FIXED = 3;
const MAX_SWEEP = 10;

/** The last page a storefront list serves (25,000 products at 250 a page): a ceiling, never the store's end. */
export const LIST_CEILING_PAGE = 100;

/** Parse the setting. Anything malformed, repeated or not crawled throws: a typo must not change the request rate. */
export function parseListTurn(raw: string | undefined, stores: string[]): Record<string, ListTurnPlan> {
  const out: Record<string, ListTurnPlan> = {};
  if (raw === undefined || raw.trim() === '') return out;
  for (const entry of raw.split(',').map((e) => e.trim())) {
    const refuse = (why: string): Error => new Error(`${ENV} entry ${JSON.stringify(entry)} ${why}`);
    const m = /^([A-Za-z0-9_-]+):(\d{1,2}):(\d{1,2})$/.exec(entry);
    if (!m) throw refuse('is not siteId:fixedPages:sweepPages');
    const [siteId, fixed, sweep] = [m[1], Number(m[2]), Number(m[3])];
    if (fixed > MAX_FIXED) throw refuse(`asks for more than ${MAX_FIXED} fixed pages`);
    if (sweep < 1 || sweep > MAX_SWEEP) throw refuse(`needs 1 to ${MAX_SWEEP} sweep pages`);
    // `__proto__`, `constructor` and the like would reach Object.prototype, not a store.
    if (siteId in Object.prototype) throw refuse('cannot be used as a store name');
    if (!stores.includes(siteId)) throw refuse('names a store that is not in CRAWLER_STORES');
    if (Object.hasOwn(out, siteId)) throw refuse('names a store twice');
    out[siteId] = { fixed, sweep };
  }
  return out;
}

/** What the ledger keeps for a listed store, under `recent.listTurn` (stored whole, so an older build keeps it). */
export interface LedgerListTurn {
  /**
   * The sweep under way: the next page to read, and when its page 1 was asked for. Absent = the next pass starts one.
   * `fails`: asks of `next` in a row that failed (MAX_PAGE_FAILS ends the sweep). `stay`: passes that read `next` and
   * left new products on it untried (MAX_PAGE_STAY moves on). `end`: the short or empty page `next` must confirm.
   * `skipped`: pages this sweep skipped (see `failedPages`); such a sweep never ends as `end` or `ceiling`.
   */
  sweep?: { next: number; startedAt: string; fails?: number; stay?: number; end?: number; skipped?: number[] };
  /**
   * The last sweep that ended: `end` = a short or empty page confirmed by the page after it, `ceiling` = page 100 was
   * full or the platform refused the next one, both with every page read; `incomplete` = given up (a page that kept
   * failing, or 14 days old), or it skipped the pages named in `skipped`.
   */
  last?: { startedAt: string; endedAt: string; pages: number; end: 'end' | 'ceiling' | 'incomplete'; skipped?: number[] };
  /** What this clock hour (UTC) has spent. Saved BEFORE each request, so a killed pass run again cannot repeat it. */
  hour?: { start: string; reads: number; posts: number };
  /** Record reads are held, and since when. */
  hold?: { since: string; state: Exclude<RecordHold, 'clean'> };
  /**
   * Pages sweeps ended `incomplete` at (it failed MAX_PAGE_FAILS times), each with the sweeps in a row that did so,
   * oldest first, at most MAX_FAILED_PAGES. A sweep that passes a page (reads or skips it) clears its count; one
   * that ends before it leaves it. At SKIP_AFTER_SWEEPS the next sweep skips that page once, so no number of such
   * pages can hide the pages after them for good.
   */
  failedPages?: Array<{ page: number; sweeps: number }>;
  /**
   * Products whose post failed (a 5xx or no answer), oldest first, at most MAX_FAILING_IDS: `fails` = passes it
   * failed in, `sweep` = the `startedAt` of the sweep it was last tried in. From MAX_PAGE_STAY fails it no longer
   * holds its page: it is tried once a sweep, after the page's other new products. A success forgets it.
   */
  failing?: Array<{ id: string; fails: number; sweep: string }>;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A sweep older than this is not one picture of the store: it ends as incomplete and the next starts. */
const MAX_SWEEP_AGE_MS = 14 * DAY_MS;
/** Failed asks of one sweep page in a row that end the sweep as incomplete. */
export const MAX_PAGE_FAILS = 3;
/** Passes the sweep stays on a page whose new products were not all tried. */
export const MAX_PAGE_STAY = 24;
/** Sweeps in a row that ended incomplete at one page before the next sweep skips it once. */
export const SKIP_AFTER_SWEEPS = 2;
/** Pages with a count of incomplete sweeps that the note keeps; the oldest goes first. */
export const MAX_FAILED_PAGES = 20;
/** Products whose post keeps failing that the note remembers; the oldest goes first. */
export const MAX_FAILING_IDS = 200;
/** A stop that closed this long ago, with none since, no longer holds record reads. */
export const QUIET_MS = 48 * HOUR_MS;
/** A count no cap reaches: the hour is spent. */
const SPENT = 1_000_000;

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const timeOf = (v: unknown): number => (typeof v === 'string' ? Date.parse(v) : Number.NaN);
const iso = (ms: number): string => new Date(ms).toISOString();

type Hour = NonNullable<LedgerListTurn['hour']>;

/**
 * The counts for the clock hour at `nowMs`. A later hour starts at 0. A saved hour AHEAD of the clock (it was set
 * back) counts as this hour, spent: that costs one pass, and never grants requests twice.
 */
export function rollHour(hour: Hour, nowMs: number): Hour {
  const start = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const saved = Date.parse(hour.start);
  if (saved === start) return hour;
  return saved < start ? { start: iso(start), reads: 0, posts: 0 } : { start: iso(start), reads: SPENT, posts: SPENT };
}

/**
 * The saved note, checked. `problems` names what could not be used: a bad `sweep` starts again at page 1; without
 * readable counts (`hour`, or the whole `state`) this hour counts as spent. No note at all is a first run.
 * A sound sweep older than 14 days is no damage: it comes back as `aged`, ended in `last` as incomplete.
 */
export function readListTurn(
  raw: unknown,
  nowMs: number,
): { state: LedgerListTurn & { hour: Hour }; problems: string[]; aged?: NonNullable<LedgerListTurn['sweep']> } {
  const problems: string[] = [];
  const spent: Hour = { ...rollHour({ start: iso(0), reads: 0, posts: 0 }, nowMs), reads: SPENT, posts: SPENT };
  if (raw === undefined) return { state: { hour: rollHour({ start: iso(0), reads: 0, posts: 0 }, nowMs) }, problems };
  if (!isPlainObject(raw)) return { state: { hour: spent }, problems: ['state'] };

  const state: LedgerListTurn & { hour: Hour } = { hour: spent };
  let aged: NonNullable<LedgerListTurn['sweep']> | undefined;
  const { sweep, hour, last, hold, failedPages, failing } = raw;
  if (isPlainObject(sweep)) {
    const startedAt = timeOf(sweep.startedAt);
    const { next, fails, stay, end, skipped } = sweep;
    const optional = (v: unknown): boolean => v === undefined || isCount(v);
    if (
      isCount(next) && next >= 1 && next <= LIST_CEILING_PAGE && startedAt <= nowMs + DAY_MS &&
      optional(fails) && optional(stay) && (end === undefined || (isCount(end) && end >= 1 && end === next - 1)) &&
      (skipped === undefined || (Array.isArray(skipped) && skipped.every((p) => isCount(p) && p >= 1 && p < next)))
    ) {
      const kept = {
        next,
        startedAt: sweep.startedAt as string,
        ...(fails !== undefined ? { fails: fails as number } : {}),
        ...(stay !== undefined ? { stay: stay as number } : {}),
        ...(end !== undefined ? { end: end as number } : {}),
        ...(skipped !== undefined ? { skipped: skipped as number[] } : {}),
      };
      if (startedAt >= nowMs - MAX_SWEEP_AGE_MS) state.sweep = kept;
      else {
        aged = kept;
        state.last = { startedAt: kept.startedAt, endedAt: iso(nowMs), pages: next - 1, end: 'incomplete', ...(kept.skipped ? { skipped: kept.skipped } : {}) };
      }
    }
  }
  if (sweep !== undefined && !state.sweep && !aged) problems.push('sweep');
  if (isPlainObject(hour) && Number.isFinite(timeOf(hour.start)) && isCount(hour.reads) && isCount(hour.posts)) {
    state.hour = rollHour({ start: hour.start as string, reads: hour.reads, posts: hour.posts }, nowMs);
  } else problems.push('hour');
  if (!state.last && isPlainObject(last) && isCount(last.pages)) state.last = last as unknown as LedgerListTurn['last'];
  if (isPlainObject(hold) && Number.isFinite(timeOf(hold.since))) state.hold = hold as unknown as LedgerListTurn['hold'];
  // An aged sweep ended without failing at a page: every row of incomplete ends is broken.
  if (!aged && Array.isArray(failedPages)) {
    const seen = new Set<number>();
    const kept = failedPages
      .filter((f) => isPlainObject(f) && isCount(f.page) && f.page >= 1 && f.page <= LIST_CEILING_PAGE && isCount(f.sweeps) && f.sweeps >= 1)
      .filter((f) => !seen.has(f.page as number) && seen.add(f.page as number))
      .slice(-MAX_FAILED_PAGES)
      .map((f) => ({ page: f.page as number, sweeps: f.sweeps as number }));
    if (kept.length > 0) state.failedPages = kept;
  }
  if (Array.isArray(failing)) {
    const kept = failing
      .filter((f) => isPlainObject(f) && typeof f.id === 'string' && f.id !== '' && isCount(f.fails) && Number.isFinite(timeOf(f.sweep)))
      .slice(-MAX_FAILING_IDS)
      .map((f) => ({ id: f.id as string, fails: f.fails as number, sweep: f.sweep as string }));
    if (kept.length > 0) state.failing = kept;
  }
  return { state, problems, ...(aged ? { aged } : {}) };
}

/** `clean` = record reads may be sent; `denied` = the last stop has no clean record read after it; `unknown` = hold too. */
export type RecordHold = 'clean' | 'denied' | 'unknown';

/**
 * What /health/detailed's `challengeHistory` says about `host` at `nowMs`. Whatever cannot be read is `unknown`,
 * never `clean`. A stop with no clean record read after it holds, until it closed QUIET_MS ago with none since:
 * then the store is not refusing us (a trial of a gone product answers 404, which clears nothing).
 */
export function recordHoldOf(history: unknown, host: string | null, nowMs: number): RecordHold {
  if (host === null || !Array.isArray(history)) return 'unknown';
  if (!history.every((h) => isPlainObject(h) && typeof h.host === 'string')) return 'unknown';
  const entry = history.find((h) => normalizeSelectHost(h.host) === normalizeSelectHost(host)) as Record<string, unknown> | undefined;
  if (entry === undefined) return 'clean';
  if (entry.open === true) return 'denied';
  if (entry.lastClearedAt === null && entry.open === false) {
    const closedAt = timeOf(entry.lastOpenedAt) + (isCount(entry.lastWindowMin) ? entry.lastWindowMin * 60_000 : Number.NaN);
    return nowMs - closedAt >= QUIET_MS ? 'clean' : 'denied';
  }
  return entry.open === false && timeOf(entry.lastClearedAt) >= timeOf(entry.lastOpenedAt) ? 'clean' : 'unknown';
}

/** Reads our scraper's `challengeHistory` (one GET of /health/detailed). Rejects when it does not answer in time. */
export type ChallengeHistoryReader = () => Promise<unknown>;

export function createHealthChallengeReader(scraperServiceUrl: string, fetchImpl: FetchLike, timeoutMs: number): ChallengeHistoryReader {
  return async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${scraperServiceUrl}/health/detailed`, { method: 'GET', signal: controller.signal });
      const body: unknown = await res.json().catch(() => undefined);
      return isPlainObject(body) ? body.challengeHistory : undefined;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** A listed store's part of the pass summary. */
export interface ListTurnSummary {
  /** The list pages SERVED this pass, in order. */
  pages: number[];
  /** The page the sweep goes on at (null = the next pass starts a new sweep), and when this sweep began. */
  sweepPage: number | null;
  sweepStartedAt: string | null;
  /** The sweep that ended in this pass. */
  sweepEnded: LedgerListTurn['last'] | null;
  /** This clock hour's list reads were spent before the pass was done. */
  hourSpent: boolean;
  /** Sweep pages skipped this pass without a request (see LedgerListTurn.failedPages). */
  skipped: number[];
  /** New products met this pass and not posted because record reads are held. */
  held: number;
  /** `not-read` = no list page with products was served, so nothing asked. */
  holdState: RecordHold | 'not-read';
  /** Since when record reads are held, across passes; null when they are not. */
  holdSince: string | null;
}
