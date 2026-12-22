/**
 * runCrawlerPass — ONE bounded catalog-crawl pass (the CronJob body). The feeder
 * that turns the scraper's per-store catalog listing into continuous collection.
 *
 * WHAT IT DOES (and deliberately no more):
 *   RECENT  — from page 1 of the store's newest-first listing (GET {scraper}/catalog
 *             ?store=&page=), up to recentMaxPages: POST every NEW item's collectUrl
 *             to {scraper}/ingest/scrape, and stop at the first page that yields
 *             nothing new. An item is "new" when it is not in the store's ledger, or
 *             (reobserveAfterMs > 0) its ledger entry is at least that old.
 *   ID-RANGE — for a store whose ids are SEQUENTIAL (retrieval.byRange, e.g. mfc's ~3.6M numeric
 *             item ids), the id space itself is the listing: after the listing phases, walk DOWN
 *             from a frontier through GET /catalog?store=&range=1&from=&count=, which SYNTHESIZES
 *             the window's {itemId, collectUrl} pairs from the store's byId template without
 *             fetching anything upstream. Only stores named in config.rangeStores walk. The
 *             frontier is the highest numeric itemId the ledger has seen (never one the gap sweep
 *             wrote), else the operator's
 *             CRAWLER_RANGE_FRONTIER_<SITEID> seed; with neither, the walk is skipped with a WARN.
 *             The window's cursor is durable (ledger.range.cursor) and moves DOWN only over ids
 *             actually handled, so nothing is ever re-walked and nothing is stranded; it shares the
 *             store's enqueue cap and the global budget. Ids in the window that do not exist at the
 *             store are EXPECTED — the ingest fetch 404s and the failure is recorded there, not here.
 *   REOBSERVE — the RE-OBSERVATION lane (D4, Ross 2026-09-18), which walks the LEDGER instead of the
 *             store's pages: the N oldest-observed ids whose last observation is older than
 *             config.reobserveMinAgeMs are re-driven through the ABSOLUTE item url the ledger already
 *             holds (the store's byId url where it has that axis, the listing's own item link where
 *             it does not), so an exhausted store keeps a live price/availability series instead of
 *             freezing on the day it was walked. It has its OWN per-store budget
 *             (config.storeReobserveCaps, default 0 = off, so the fleet opts in per store) spent from
 *             the SAME global gate, so neither lane can starve the other; it runs LAST, after every
 *             discovery phase, so discovery keeps its budget priority unchanged. Stores take turns
 *             one id at a time (round-robin), oldest first within a store. Its landings are
 *             `reobserveLanded`, its OWN counter — never `enqueued` (which `capApplied` bounds), and
 *             never the shared `reobserved`, which also carries the recent phase's window.
 *   LISTS   — inside the id-range phase (recent gaps → lists → older gaps → descent), for a store
 *             with a CRAWLER_LISTS_DRAIN_CAPS entry: at most ONE rotating company-list group per pass
 *             (in the UTC window, once per interval); its new ids drain COLD on their own budget.
 *             A store also named in CRAWLER_LISTS_ALTERNATE never fetches the tap and a list in one pass:
 *             each pass that starts in the window is EITHER a lists pass (no recent, no backfill page) OR
 *             a tap pass (no group), the window opening with lists (decideAlternation).
 *   LIST-TURN — for a store in CRAWLER_LIST_TURN, in place of RECENT and BACKFILL: the fixed first pages and
 *             the next pages of a sweep over the whole list, new items only (listTurnPhase, listTurn.ts).
 *   BACKFILL — resume the store's durable page cursor and walk forward up to
 *             backfillPagesPerRun pages, enqueuing NEW ids only (never re-observing).
 *             The cursor advances ONLY when the page reported `hasMore: true` AND every
 *             new item on it was attempted — a page cut short by the per-store cap, the
 *             global budget, or a sick scraper is re-fetched next run (known ids skip).
 *             `nextPage` is ignored: a contradictory {hasMore:false, nextPage:N} exists.
 *             PAGE POOL (CRAWLER_PAGE_POOL, QB-U24): a store named there fetches the L lowest UNVISITED
 *             pages at or above its cursor in a POOL-SELECT order instead (no two adjacent pages in a
 *             row, no monotone run); the cursor stays the lowest unvisited page and the pages above it
 *             a cut-short pass finished are kept as visited marks (ledger.recent.pagePool). The stop
 *             rules below are the same; see pooledBackfill.
 *
 * END-OF-CATALOG IS CONFIRMED, NEVER INFERRED FROM ONE PAGE. /catalog fails a page the
 * store refused (a 4xx or 5xx, a browser check, a body that is not the JSON asked for) and
 * an empty page 1 of a store this ledger knows items of, so neither reads as "nothing new"
 * or as an end: a refused backfill page is asked again after a day, then weekly. One refusal
 * is an end, answered as an empty page: the 400 of a store's page cap (a recent read takes
 * that 400 as a refusal). An empty page can
 * still be a passing fault of the store, so an empty / hasMore:false page
 * only records an EXHAUSTION CANDIDATE at that cursor and stops the run without
 * advancing. Only when the NEXT run sees the same cursor empty again is the store
 * marked exhausted (cursor kept); items reappearing clear the candidate. A last page CUT SHORT (cap / budget / sick
 * scraper) is neither a candidate nor a confirmation: its marks are kept as they were
 * and the page is re-fetched next run. An exhausted store is re-checked at its last
 * cursor once exhaustedRecheckMs has elapsed.
 *
 * PER-STORE ENQUEUE CAPS: a store may carry its own ceiling (config.storeEnqueueCaps) instead of the
 * global maxEnqueuePerStore — one Cloudflare-gated store that stalls above ~15 items/hour is held
 * back without throttling the rest. An explicit per-store 0 pulls that store OUT of the run (no
 * requests, no ledger access); the GLOBAL 0 keeps its discovery-only-dry-run meaning.
 *
 * MODE both (default) runs recent for EVERY store, THEN backfill — recent has budget
 * priority. Stores run in parallel under ONE global RequestGate (concurrency, total
 * budget over catalog GETs + ingest POSTs, spacing); pages within a store are
 * sequential. The ledger is saved after EVERY page (tmp file + rename), so a crash
 * or a budget stop loses nothing; the ID-RANGE axis saves once per WINDOW instead (its
 * ids are one bounded batch, not a page each), so a pod killed mid-window re-walks that
 * window next run — duplicate POSTs the queue coalesces, never a lost or skipped id.
 * A corrupt ledger refuses the store and is NEVER overwritten. Imports nothing from src/driver/* — this is a thin HTTP client.
 */
import { randomInt } from 'crypto';
import { createRequestGate, type GateResult, type RequestGate } from '../initiator/requestGate.js';
import { deriveStream, type History } from '../services/poolSelect.js';
import { addDrift, dropExposedMarks, isLedgerPage, lowestUnvisited, MAX_LEDGER_PAGE, nextPage, passPageSet, readVisited, writeVisited } from './pagePool.js';
import { logger } from '../utils/logger.js';
import { classifyFetchFailure } from '../services/failureClassifier.js';
import type { FetchFailureReport, ReportFetchFailure } from '../services/failureReporter.js';
import type { TraceItem } from '../telemetry.js';
import type { CrawlerConfig, CrawlerMode } from './config.js';
import type { Ledger, LedgerEntry, LedgerGapBand, LedgerGapOrigin, LedgerRange, LedgerRefusedPage, LedgerStore, LedgerVia } from './ledger.js';
import { isSafeRotatingName } from '../utils/rotatingName.js';
import { LIST_CEILING_PAGE, MAX_FAILED_PAGES, MAX_FAILING_IDS, MAX_PAGE_FAILS, MAX_PAGE_STAY, SKIP_AFTER_SWEEPS, readListTurn, recordHoldOf, rollHour, type ChallengeHistoryReader, type ListTurnPlan, type ListTurnSummary, type RecordHold } from './listTurn.js';
import {
  createFileListsStateStore,
  setListsGroup,
  type ListsAlternationMarker,
  type ListsGroupOutcome,
  type ListsGroupState,
  type ListsState,
  type ListsStateStore,
} from './listsState.js';
import {
  PASS_STRATEGY_VERSION,
  domainIdOf,
  pickHostClock,
  storeHostOf,
  type HostClockReader,
  type PassListStat,
  type PassRingStore,
  type PassStrategyFields,
  type PassStrategyRecord,
} from './passStrategy.js';

export type { CrawlerConfig, CrawlerMode } from './config.js';

/** The minimal Fetch Response surface the crawler consumes (global fetch satisfies it). */
export interface HttpResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<any>;
  text(): Promise<string>;
}

/** The injectable HTTP surface — global fetch in production, a fake in tests. */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<HttpResponseLike>;

export interface CrawlerDeps {
  fetch: FetchLike;
  ledgerStore: LedgerStore;
  /** Clock (epoch ms) — ledger timestamps, re-observe / re-check windows, summary times. Defaults to Date.now. */
  now?: () => number;
  /** Sleep used by the gate's spacing. */
  sleep?: (ms: number) => Promise<void>;
  /** Override the gate (tests); defaults to one built from the config. */
  gate?: RequestGate;
  /**
   * The durable fetch-failure ledger seam (createFailureReporterFromEnv). Optional — absent means
   * reporting is OFF and every emit point is a no-op. A crawler failure is terminal per store/axis
   * (a failed catalog GET stops that axis for the run), so each exit reports exactly one row.
   */
  reportFailure?: ReportFetchFailure;
  /** The rotating-lists step's own state files (default: `<siteId>.lists.json` beside the ledgers). */
  listsStore?: ListsStateStore;
  /**
   * BACKFILL PAGE POOL: the pass's 32-bit seed (each pooled store draws from its own (seed, siteId, 'page')
   * stream). Default: a fresh crypto seed per pass, logged, so a pass's page order can be replayed.
   */
  pagePoolSeed?: number;
  /**
   * PASS-STRATEGY (QB-U36): reads OUR scraper's hostClock block, once at the end of a pass with a store in
   * CRAWLER_LISTS_ALTERNATE (run.ts: GET /health/detailed). Absent = the records carry `hostClock: null`.
   */
  readHostClock?: HostClockReader;
  /** PASS-STRATEGY: the ring file each alternated store's record is appended to (run.ts: beside the ledgers). */
  passRing?: PassRingStore;
  /**
   * LIST-TURN: reads OUR scraper's `challengeHistory`, at most once a pass and only for a CRAWLER_LIST_TURN store.
   * Absent = unknown, and an unknown state holds that store's record reads.
   */
  readChallengeHistory?: ChallengeHistoryReader;
  /**
   * ONE TRACE PER ITEM (job.ts: fc-shared run.item): each catalogue item's enqueue — its POST /ingest/scrape, its lines
   * and its failure report — runs as its own trace. The catalog pages stay on the run's. Absent = inline.
   */
  traceItem?: TraceItem;
}

/** What one declared seed list yielded this run (mode `seed` only), in the order the lists were polled. */
export interface SeedListStat {
  listId: string;
  /** Items with a usable itemId the list offered. */
  discovered: number;
  /** Of those, the ones the ledger had already enqueued (or this run had already handled). */
  known: number;
  /** POSTs the scraper accepted from this list. */
  enqueued: number;
  /**
   * Other declared ids that resolve to the SAME url as this one, and were therefore served by this
   * single fetch. Present only when the store's declaration actually repeats a url (an authoring
   * slip): the ids are credited here rather than dropped, so the summary still accounts for every id
   * the store declared without double-counting one page's items.
   */
  alsoDeclaredAs?: string[];
}

/**
 * PASS-STRATEGY (QB-U36): a store in CRAWLER_LISTS_ALTERNATE adds every field of PassStrategyFields (see
 * passStrategy.ts) after the ones below; every other store's summary carries none of them.
 */
export interface CrawlerStoreSummary extends Partial<PassStrategyFields> {
  siteId: string;
  /** Listing pages fetched with 200 (recent + backfill). */
  pagesFetched: number;
  recentPages: number;
  /** New (or re-observable) ids the recent phase found this run. */
  recentNew: number;
  backfillPages: number;
  /** Items with a usable itemId seen across fetched pages. */
  discovered: number;
  /** Items skipped as already enqueued (ledger) or already handled this run. */
  known: number;
  /** Items lacking a collectUrl (cannot be enqueued). */
  uncollectable: number;
  /**
   * POSTs the scraper accepted (HTTP 202) from the DISCOVERY phases — recent, backfill, id-range,
   * seed. Bounded by `capApplied`, and deliberately so: the RE-OBSERVATION lane's accepted POSTs are
   * counted in `reobserveLanded` and NEVER here, because a store summary reading
   * `enqueued: 5, capApplied: 2` reads as a breached discovery cap to anyone scanning the fleet logs.
   */
  enqueued: number;
  /** Of `enqueued`, how many the queue coalesced onto a pending item (discovery only — see `enqueued`). */
  deduplicated: number;
  /**
   * Re-observations of known items from BOTH mechanisms: the RECENT phase's `reobserveAfterMs` window
   * (a known item that reappears on listing pages 1..N, which spends the DISCOVERY cap) and the
   * re-observation lane. For the lane's own work — the number a live acceptance should read — use
   * `reobserveLanded`.
   */
  reobserved: number;
  /** RE-OBSERVE: POSTs the LANE landed (the scraper accepted), never the recent phase's. */
  reobserveLanded: number;
  /** RE-OBSERVE: ids the lane SELECTED this run (what it would have driven — the dry run reports only this). */
  reobserveSelected: number;
  /** RE-OBSERVE: known ids passed over because their last observation (or their last refusal) is inside the min-age window. */
  reobserveSkipped: number;
  /** RE-OBSERVE: selected ids whose POST was refused (4xx, backed off) or failed transiently. */
  reobserveFailed: number;
  /**
   * RE-OBSERVE: the ceiling the lane ACTUALLY ran under for this store — its
   * CRAWLER_STORE_REOBSERVE_CAPS override, else the global one, and 0 whenever the lane could not
   * touch the store at all. Deliberately not the CONFIGURED value: a store reading
   * `reobserveCapApplied: 8` beside zero activity sends an operator looking for a broken lane instead
   * of at whatever held the store back. The configured value is still reported once, at run level, in
   * `reobserveCapOverrides`; `reobserveLaneSkipped` names the reason.
   */
  reobserveCapApplied: number;
  /** RE-OBSERVE: why the lane did no work for this store, `null` when it considered the store. */
  reobserveLaneSkipped: ReobserveSkipReason | null;
  /** The enqueue ceiling this store ran under: its CRAWLER_STORE_ENQUEUE_CAPS override, else the global cap. */
  capApplied: number;
  /** Failed catalog GETs, rejected/failed ingest POSTs, ledger failures. */
  errors: number;
  /** Catalog GETs answered 503 cooldown (the store was left alone this run). */
  skipped: number;
  ledgerCorrupt: boolean;
  /** Ids the id-range backfill walked this run (POSTed + skipped as known). */
  rangeWalked: number;
  /** The store's id-range cursor after this run: the next id to walk (null = never walked, 0 = floor reached). */
  rangeCursor: number | null;
  /** The frontier the id-range walk started from (null until one is known). */
  rangeFrontier: number | null;
  /**
   * Why the id-range walk did not request a window this run, `null` when it did. Starvation
   * (`cap`, `budget`) otherwise looks exactly like a store that was never armed for the axis.
   */
  rangeSkipped: RangeSkipReason | null;
  /**
   * RE-ANCHOR (D5): the id the frontier was moved UP to this run, `null` when it was not moved. The
   * frontier itself is `rangeFrontier`; this field is what says the move HAPPENED, which is the whole
   * acceptance signal for the lane (a frontier that merely reads high may never have moved at all).
   */
  rangeReanchoredTo: number | null;
  /**
   * RE-ANCHOR: the id the frontier would have moved to when CRAWLER_RANGE_REANCHOR_MAX_DELTA refused the
   * move this run, `null` otherwise. The refusal repeats every run until the ledger or the knob changes.
   */
  rangeReanchorRefused: number | null;
  /** GAP SWEEP: known-gap bands still open for this store AFTER this run (the backlog). */
  gapBandsOpen: number;
  /** GAP SWEEP: ids still unswept across those open bands (POSTed + skipped as known both count as swept). */
  gapIdsRemaining: number;
  /** GAP SWEEP: ids the sweep HANDLED this run — POSTed, skipped as known, or deterministically rejected. */
  gapIdsSwept: number;
  /**
   * GAP SWEEP: POSTs the sweep landed. Kept OUT of `enqueued` deliberately: `enqueued` is what
   * `capApplied` bounds, and a store reading `enqueued: 9, capApplied: 5` reads as a breached
   * discovery cap to anyone scanning the fleet logs (the D4 lesson, applied to a second lane).
   */
  gapEnqueued: number;
  /**
   * GAP SWEEP: the budget the sweep ACTUALLY ran under for this store, and 0 whenever it could not
   * sweep at all — not the CONFIGURED value, which would send an operator hunting a broken lane
   * instead of reading `gapSkipped`.
   */
  gapBudgetApplied: number;
  /** GAP SWEEP: why the sweep did no work this run, `null` when it swept. */
  gapSkipped: GapSkipReason | null;
  /** LISTS: the rotating-list group chosen this pass, `null` when none was. */
  listsGroup: string | null;
  /** LISTS: how that group's attempt was booked (`null` when no attempt was recorded). */
  listsOutcome: ListsGroupOutcome | null;
  /** LISTS: the group's lists that answered with a page, and those that failed. */
  listsFetched: number;
  listsFailed: number;
  /** LISTS: distinct ids the group's lists offered (their union). */
  listsIdsSeen: number;
  /** LISTS: of those, the ids neither the ledger nor the backlog held — queued for the drain. */
  listsIdsNew: number;
  /** LISTS: POSTs the drain landed this pass (COLD). Kept out of `enqueued`, which `capApplied` bounds. */
  listsEnqueued: number;
  /** LISTS: the drain backlog after this pass; `null` when the lists state was not read. */
  listsPending: number | null;
  /** LISTS: the drain budget the step ran under (0 when it did not run). */
  listsDrainApplied: number;
  /** LISTS: why no group was fetched this pass, `null` when one was. */
  listsSkipped: ListsSkipReason | null;
  /** LISTS: why the drain stopped short, `null` when it did not. */
  listsDrainStopped: ListsDrainStopReason | null;
  /**
   * LISTS ALTERNATION (CRAWLER_LISTS_ALTERNATE): what this pass was for the store — `lists` (company lists,
   * no tap), `tap` (the tap, no list), `fallback-tap` (a lists pass that fetched no list, so it tapped after
   * the lists step), `outside-window` (the pass started outside the lists window: tap, no list), or `off`
   * (the store is not alternated, or its lists state could not be read at pass start).
   */
  alternation: ListsAlternation;
  /**
   * LISTS ALTERNATION RATIO (QB-U38): the store's `lists:tap` ratio (`2:1`, or `1:1` for a bare name) and
   * this pass's 1-based step in that cycle (`mfc:2:1` runs steps 1 2 3 = L L T). Present ONLY on a pass that
   * started inside the lists window of an alternated store (`lists`, `tap`, `fallback-tap`), so every other
   * summary line reads exactly as it always has.
   */
  alternationRatio?: string;
  alternationStep?: number;
  /**
   * Per-list stats for a `seed`-mode run, in the order the lists were polled. Empty in every other
   * mode, and empty for a store whose seed pass never got a list (no declaration, or a stop).
   */
  seedLists: SeedListStat[];
  /**
   * Why the seed pass stopped this store early, `null` when it ran every declared list (or did not
   * run at all). A seed pass is a handful of requests, so a store that quietly did three of its five
   * lists must not look the same as one that did all five.
   */
  seedStopped: SeedStopReason | null;
  /** The store's backfill cursor after this run (null until backfill first runs). */
  backfillCursor: number | null;
  /** An empty page was seen at the cursor once; awaiting confirmation next run. */
  exhaustCandidate: boolean;
  /** End-of-catalog confirmed; re-checked after exhaustedRecheckMs. */
  exhausted: boolean;
  /**
   * BACKFILL PAGE POOL: the backfill pages this pass requested, in order. Present ONLY for a store in
   * CRAWLER_PAGE_POOL, so every other store's summary line reads exactly as it always has.
   */
  pagePicks?: number[];
  /** LIST-TURN: pages, sweep and record hold. Present ONLY for a store in CRAWLER_LIST_TURN. */
  listTurn?: ListTurnSummary;
}

export interface CrawlerSummary {
  scraperServiceUrl: string;
  mode: CrawlerMode;
  storesConfigured: number;
  maxConcurrency: number;
  requestBudget: number;
  requestsIssued: number;
  budgetExhausted: boolean;
  peakInFlight: number;
  totalPagesFetched: number;
  totalDiscovered: number;
  /** Accepted DISCOVERY POSTs across every store this run (the lane's are in `totalReobserveLanded`). */
  totalEnqueued: number;
  /** Re-observations across every store this run, from BOTH mechanisms — the recent phase's window AND the lane. */
  totalReobserved: number;
  /** RE-OBSERVE: POSTs the LANE landed across every store this run. */
  totalReobserveLanded: number;
  totalRangeWalked: number;
  /** GAP SWEEP: ids swept across every store this run. */
  totalGapIdsSwept: number;
  /** GAP SWEEP: POSTs the sweep landed across every store this run (never counted in `totalEnqueued`). */
  totalGapEnqueued: number;
  /** LISTS: POSTs the lists drain landed across every store this run (never counted in `totalEnqueued`). */
  totalListsEnqueued: number;
  totalErrors: number;
  totalSkipped: number;
  /** The per-store enqueue caps that actually applied this run, keyed by siteId (a cap for a store not crawled is not listed). */
  enqueueCapOverrides: Record<string, number>;
  /** The per-store RE-OBSERVE caps that actually applied this run, keyed by siteId. */
  reobserveCapOverrides: Record<string, number>;
  stores: CrawlerStoreSummary[];
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

interface CatalogItem {
  itemId: string;
  collectUrl?: string;
}

/** Why a /catalog GET stopped its axis — surfaced on the id-range summary, ignored by the listing phases. */
type StopReason = 'budget' | 'cooldown' | 'unsupported' | 'failed';

/**
 * Why the SEED pass stopped a store early. The fetch stop reasons, plus `cap`: the store's enqueue
 * ceiling was spent, so the lists after it were not fetched at all. Starvation by the cap otherwise
 * looks exactly like a store that simply declared fewer lists.
 */
export type SeedStopReason = StopReason | 'cap';

/**
 * Why the RE-OBSERVATION lane did no work for a store. `null` on the summary means the lane
 * considered the store (it built a selection, which may still have been empty because every id was
 * inside the min-age window).
 */
export type ReobserveSkipReason =
  /** CRAWLER_MODE does not name `reobserve`: the lane did not run at all this pass. */
  | 'mode-off'
  /** The lane ran, but this store has no cap of its own and the global default is 0. */
  | 'not-configured'
  /** An explicit DISCOVERY cap of 0 pulled the store out of the whole run, this lane included. */
  | 'store-out'
  /** The store's ledger was corrupt or could not be loaded, so there is nothing to walk. */
  | 'ledger'
  /** The store was stopped before the lane — a cooling host, a sick scraper, a spent budget. */
  | 'store-stopped';

/** Why the id-range walk made no window request this run. */
export type RangeSkipReason =
  | StopReason
  | 'not-configured'
  | 'not-run'
  | 'store-stopped'
  | 'cap'
  /** CRAWLER_RANGE_DESCENT_CAPS is 0 for this store: no window, and its cursor, frontier and seed untouched. */
  | 'descent-cap'
  | 'no-frontier'
  | 'floor'
  | 'window-malformed'
  | 'window-rejected';

/**
 * Why the KNOWN-GAP SWEEP made no window request this run. Starvation and an empty band list look
 * identical from the outside — both are "no gap window was fetched" — so the sweep names which.
 */
export type GapSkipReason =
  | StopReason
  /** The store is not in CRAWLER_RANGE_STORES, or CRAWLER_RANGE_GAP_BUDGET is 0: the sweep is off. */
  | 'not-configured'
  /** The id-range phases did not run this pass (CRAWLER_MODE does not name `backfill`). */
  | 'not-run'
  /** The store was stopped before the sweep — a cooling host, a sick scraper, a ledger failure. */
  | 'store-stopped'
  /** Nothing to sweep: every band this store has is closed (or it has none). */
  | 'no-gap'
  /** CRAWLER_RANGE_GAP_DRY_RUN: the bands were printed and nothing was fetched or POSTed. */
  | 'dry-run'
  /** A window came back as something other than the descending run it asked for. */
  | 'window-malformed'
  /** /ingest/scrape refused every id a window offered, so the band cursor was kept. */
  | 'window-rejected';

/** Why the LISTS step fetched no group this pass. */
export type ListsSkipReason =
  /** No drain cap for the store (or it is not id-range walked): the step is off. */
  | 'not-configured'
  /** The id-range phases did not run this pass. */
  | 'not-run'
  /** The store was stopped before the step. */
  | 'store-stopped'
  /** The lists state file is unreadable or malformed: refused, never overwritten. */
  | 'state-corrupt'
  | 'state-failed'
  /** CRAWLER_LISTS_WINDOW_UTC is unset: lists are never fetched (the backlog still drains). */
  | 'window-off'
  | 'outside-window'
  /** A blocked answer paused list fetching (`pausedUntil` in the lists state); the backlog still drains. */
  | 'paused'
  /** Every declared group was attempted within the interval. */
  | 'none-due'
  /** CRAWLER_LISTS_ALTERNATE: an in-window TAP pass, so no group is fetched (the backlog still drains). */
  | 'alternation-tap'
  /** The engine does not serve rotating lists (404), or the store declares none (422). */
  | 'unsupported'
  | 'cooldown'
  | 'budget'
  | 'failed';

/** What a pass was for an alternated store (see `CrawlerStoreSummary.alternation`). */
export type ListsAlternation = 'off' | 'outside-window' | 'lists' | 'tap' | 'fallback-tap';

/** Why the lists DRAIN stopped short. */
export type ListsDrainStopReason = StopReason | 'store-stopped';

/** `refused` = the engine asked the store for the page and it failed (its 502), so asking again costs the store. */
type PageStopped = { kind: 'stopped'; reason: StopReason; refused?: true };
type PageOutcome = { kind: 'page'; items: CatalogItem[]; hasMore: boolean; pageCap?: true } | PageStopped;

/** A refused backfill page is asked again after a day, then once a week while it keeps failing. */
const REFUSED_FIRST_WAIT_MS = 24 * 60 * 60_000;
const REFUSED_NEXT_WAIT_MS = 7 * REFUSED_FIRST_WAIT_MS;

/**
 * What is left of the wait a refused page owes, or `garbled` when the saved note cannot be trusted: the caller
 * then starts the long wait, because an unreadable note must never mean "ask now".
 */
function refusedWaitMs(refused: unknown, nowMs: number): number | 'garbled' {
  const note = (typeof refused === 'object' && refused !== null ? refused : {}) as Partial<LedgerRefusedPage>;
  const at = typeof note.at === 'string' ? Date.parse(note.at) : Number.NaN;
  // A time more than one wait ahead is no clock skew.
  if (!isLedgerPage(note.page) || !Number.isSafeInteger(note.failures) || note.failures! < 1 || !(at <= nowMs + REFUSED_NEXT_WAIT_MS)) return 'garbled';
  return Math.max(0, at + (note.failures === 1 ? REFUSED_FIRST_WAIT_MS : REFUSED_NEXT_WAIT_MS) - nowMs);
}

/** One seed list the pass will actually poll, plus the declared ids that collapsed onto its url. */
interface SeedListTarget {
  id: string;
  aliases: string[];
}

type PostOutcome = 'accepted' | 'accepted-dedup' | 'rejected' | 'transient' | 'budget';

/**
 * A POST budget one lane spends on its own. The DISCOVERY phases spend `StoreState.posts` against
 * `StoreState.enqueueCap`; a lane that passes one of these to `processPage` spends THIS instead, so a
 * discovery cap already exhausted cannot starve it and it cannot breach the discovery cap in return.
 */
interface LaneBudget {
  spent: number;
  cap: number;
}

type Phase = 'recent' | 'backfill' | 'range' | 'gap' | 'seed' | 'reobserve' | 'lists';

/**
 * The ledger `via` each phase stamps, for every phase except 'recent' (see `viaFor`). 'range' is the
 * id-range DESCENT. Typed over every Phase, so a new phase cannot ship without naming its source.
 */
const VIA_BY_PHASE: Record<Exclude<Phase, 'recent'>, LedgerVia> = {
  backfill: 'backfill',
  range: 'descent',
  gap: 'gap',
  seed: 'seed',
  reobserve: 'reobserve',
  lists: 'lists',
};

/**
 * FIRST WRITER WINS. A write that CREATES an entry records its source as `via`; a write to an id that
 * already has an entry keeps that `via` (an unknown one included), or keeps it ABSENT on an entry
 * written before `via` existed, and records itself as `lastVia`.
 */
const viaStamp = (prior: LedgerEntry | undefined, via: LedgerVia): Pick<LedgerEntry, 'via' | 'lastVia'> =>
  prior ? { ...(prior.via !== undefined ? { via: prior.via } : {}), lastVia: via } : { via };

/** What a lane hands `processPage` beyond the items: its own budget, its band origin, its queue priority. */
interface LaneOptions {
  budget?: LaneBudget;
  sweptFrom?: LedgerGapOrigin;
  priority?: 'COLD';
  /** LIST-TURN: never re-read a known item, whatever its age. */
  newOnly?: true;
}

interface StoreState {
  siteId: string;
  summary: CrawlerStoreSummary;
  /** This store's enqueue ceiling for the run (override or global) — the only cap processPage consults. */
  enqueueCap: number;
  /** null when the ledger could not be loaded (corrupt / fs error) — the store does no work. */
  ledger: Ledger | null;
  /** itemIds POSTed this run (dedupe within a run, across pages and phases). */
  attempted: Set<string>;
  /** POSTs dispatched this run (the per-store cap). */
  posts: number;
  /** The RE-OBSERVATION lane's own ceiling for the run — SEPARATE from `enqueueCap`, so neither lane starves the other. */
  reobserveCap: number;
  /** No further requests for this store this run (cooldown, unsupported, failure, budget, ledger failure). */
  stopped: boolean;
  /** The per-store enqueue cap blocked a POST this run. */
  capReached: boolean;
  /** The KNOWN-GAP SWEEP's own budget for the run — SEPARATE from `enqueueCap`, so neither lane starves the other. */
  gapBudget: LaneBudget;
  /** The LISTS drain's own budget for the run (CRAWLER_LISTS_DRAIN_CAPS). */
  listsBudget: LaneBudget;
  /** An explicit DISCOVERY cap of 0 pulled this store out of the whole run before any request. */
  pulledOut: boolean;
  /**
   * The store's LISTING axis answered 422 (no byListing / no extractListing). That stops the listing
   * phases only — the id-range axis is a different axis on the same store and still runs. Every
   * OTHER stop reason (cooldown, budget, a sick scraper, a ledger failure) applies to all axes.
   */
  listingUnsupported: boolean;
  /** Deepest listing page the recent phase fetched this run (backfill starts after it). */
  deepestRecentPage: number;
  /**
   * LISTS ALTERNATION, decided once at pass start: `lists` or `tap` for a pass that started inside the
   * lists window, `outside-window` for one that did not, null when the store is not alternated this pass.
   */
  passKind: 'lists' | 'tap' | 'outside-window' | null;
  /** The alternation marker the lists step saves for an in-window pass. */
  alternationMarker?: ListsAlternationMarker;
  /** A company-list GET was issued this pass, answered or not: a lists pass then never falls back to the tap. */
  listFetchIssued: boolean;
  /**
   * Ids the RECENT read met that the ledger did not hold (re-observations of known ids excluded): new items
   * on top, so every listing page has slid down since the last pass. For a pooled store each recent page's
   * share is added to the ledger's pending drift (QB-U24); nothing else reads it.
   */
  recentUnseen: number;
  /** How many items the recent read's page 1 held (0 = not read): the listing's page size, for the page pool. */
  recentPageSize: number;
  /** PASS-STRATEGY counters, present only for a store in CRAWLER_LISTS_ALTERNATE: nothing else is counted. */
  obs?: PassObs;
}

/** What the pass-strategy record counts while a pass runs (QB-U36). */
interface PassObs {
  /** Distinct ids (with a url) the tap's listing pages offered, recent and backfill. */
  tapIds: Set<string>;
  /** Of those, the ones neither the ledger, this run nor the lists backlog held when first met. */
  tapNew: number;
  /** The lists backlog's ids as the pass found them (a failed or corrupt read leaves it empty). */
  backlog: Set<string>;
  challenges: number;
  cooldowns: number;
  listsStepMs: number;
  /** When the store's last discovery phase ended (pass start until one does). */
  endMs: number;
  /** The company group the lists step read, and its lists' outcomes. */
  group: string | null;
  perList: PassListStat[];
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const errMsg = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** GET with an abort-based timeout; rejects on network error / timeout, resolves with the response otherwise. */
async function httpGet(fetchImpl: FetchLike, url: string, timeoutMs: number, headers?: Record<string, string>): Promise<HttpResponseLike> {
  const controller = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    return await fetchImpl(url, { method: 'GET', signal: controller.signal, ...(headers ? { headers } : {}) });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** POST JSON with an abort-based timeout. */
async function httpPostJson(fetchImpl: FetchLike, url: string, payload: unknown, timeoutMs: number): Promise<HttpResponseLike> {
  const controller = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    return await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Untrusted listing items → the usable subset: a non-empty string itemId; collectUrl only when a non-empty string. */
const sanitizeItems = (raw: unknown[]): CatalogItem[] => {
  const out: CatalogItem[] = [];
  for (const it of raw) {
    if (!isPlainObject(it) || typeof it.itemId !== 'string' || it.itemId.length === 0) continue;
    const collectUrl = typeof it.collectUrl === 'string' && it.collectUrl.length > 0 ? it.collectUrl : undefined;
    out.push({ itemId: it.itemId, collectUrl });
  }
  return out;
};

export async function runCrawlerPass(config: CrawlerConfig, deps: CrawlerDeps): Promise<CrawlerSummary> {
  const now = deps.now ?? Date.now;
  // The seed axis's own wait. Shares the injected seam with the gate's spacing so one fake clock
  // drives both in tests, but is a SEPARATE floor: the gate spaces every dispatch globally, this
  // spaces one store's seed fetches from each other.
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const iso = (): string => new Date(now()).toISOString();
  const startedAtMs = now();
  const gate =
    deps.gate ??
    createRequestGate({
      maxConcurrency: config.maxConcurrency,
      maxRequests: config.maxRequests,
      spacingMs: config.requestSpacingMs,
      now,
      sleep: deps.sleep,
    });

  const stores = config.stores.filter((s, i) => config.stores.indexOf(s) === i);
  const capOverrides = config.storeEnqueueCaps ?? {};
  // Only the overrides for stores actually crawled this run are reported — a cap naming a store that
  // is not in CRAWLER_STORES did nothing and must not read as if it had.
  const enqueueCapOverrides: Record<string, number> = {};
  for (const siteId of stores) {
    if (Object.prototype.hasOwnProperty.call(capOverrides, siteId)) enqueueCapOverrides[siteId] = capOverrides[siteId];
  }
  // A cap or a range entry naming a store that is NOT being crawled did nothing. Silently dropping it
  // makes a typo (or a store removed from CRAWLER_STORES) look like a throttle that is in force.
  for (const siteId of Object.keys(capOverrides)) {
    if (!stores.includes(siteId)) logger.warn('[CRAWLER] CRAWLER_STORE_ENQUEUE_CAPS names a store that is not being crawled — ignored', { siteId });
  }
  for (const siteId of config.rangeStores) {
    if (!stores.includes(siteId)) logger.warn('[CRAWLER] CRAWLER_RANGE_STORES names a store that is not in CRAWLER_STORES — no id-range walk', { siteId });
  }
  // A declared gap band only means something on a store that WALKS its id space. Dropping one
  // silently would leave an operator believing a band they named is being filled.
  for (const siteId of Object.keys(config.rangeGaps)) {
    if (!stores.includes(siteId) || !config.rangeStores.includes(siteId)) {
      logger.warn('[CRAWLER] CRAWLER_RANGE_GAPS names a store that is not id-range walked — no band adopted', { siteId });
    }
  }
  // A descent cap likewise only means something on a store that walks its id space; anywhere else it
  // would read as a throttle in force while doing nothing.
  const descentCaps = config.rangeDescentCaps ?? {};
  for (const siteId of Object.keys(descentCaps)) {
    if (!stores.includes(siteId) || !config.rangeStores.includes(siteId)) {
      logger.warn('[CRAWLER] CRAWLER_RANGE_DESCENT_CAPS names a store that is not id-range walked — ignored', { siteId });
    }
  }
  // The lists step lives inside the id-range phase, so a drain cap anywhere else would do nothing.
  const listsDrainCaps = config.listsDrainCaps ?? {};
  const listsCapFor = (siteId: string): number =>
    config.rangeStores.includes(siteId) && Object.prototype.hasOwnProperty.call(listsDrainCaps, siteId) ? listsDrainCaps[siteId] : 0;
  for (const siteId of Object.keys(listsDrainCaps)) {
    if (!stores.includes(siteId) || !config.rangeStores.includes(siteId)) {
      logger.warn('[CRAWLER] CRAWLER_LISTS_DRAIN_CAPS names a store that is not id-range walked — no lists step', { siteId });
    }
  }
  const listsStore = deps.listsStore ?? createFileListsStateStore(config.ledgerDir);
  // LISTS ALTERNATION (QB-U21): only a store whose lists step runs can alternate it with the tap, and only
  // in a pass that runs both (recent = the tap, backfill = the lists step). A name that can do neither did
  // nothing, so it says so rather than reading as a pacing change in force.
  const alternated = new Set<string>();
  for (const siteId of config.listsAlternate ?? []) {
    if (!stores.includes(siteId) || listsCapFor(siteId) <= 0) {
      logger.warn('[CRAWLER] CRAWLER_LISTS_ALTERNATE names a store with no lists step (not crawled, not id-range walked, or no CRAWLER_LISTS_DRAIN_CAPS entry) — ignored', { siteId });
    } else if (!config.phases.includes('recent') || !config.phases.includes('backfill')) {
      logger.warn('[CRAWLER] CRAWLER_LISTS_ALTERNATE needs a pass that runs both recent and backfill — ignored', { siteId, mode: config.mode });
    } else alternated.add(siteId);
  }

  // BACKFILL PAGE POOL (QB-U24): which stores' backfill passes are pooled, and the pass's seed. A name that
  // is not crawled did nothing, so it says so; with no pooled store the pass draws no seed and logs nothing.
  const pagePoolNames = config.pagePool ?? [];
  const isPooled = (siteId: string): boolean => pagePoolNames === 'all' || pagePoolNames.includes(siteId);
  if (pagePoolNames !== 'all') {
    for (const siteId of pagePoolNames) {
      if (!stores.includes(siteId)) logger.warn('[CRAWLER] CRAWLER_PAGE_POOL names a store that is not being crawled — ignored', { siteId });
    }
  }
  const poolLookahead = Math.min(config.pagePoolLookahead ?? config.backfillPagesPerRun, config.backfillPagesPerRun);
  const poolTtlMs = config.pagePoolVisitedTtlMs ?? 72 * 60 * 60 * 1000;
  let poolSeed = 0;
  if (stores.some(isPooled)) {
    poolSeed = deps.pagePoolSeed ?? randomInt(0, 2 ** 32);
    logger.info('[CRAWLER] backfill page pool on', {
      seed: poolSeed,
      stores: pagePoolNames === 'all' ? 'all' : stores.filter(isPooled),
      lookahead: poolLookahead,
      visitedTtlH: poolTtlMs / 3_600_000,
    });
  }

  /**
   * Fire ONE ledger row. Best effort: no reporter is a no-op, and neither a synchronous throw nor a
   * rejected report may change the pass — the summary counters stay the caller's contract.
   */
  const emitFailure = (report: FetchFailureReport): void => {
    if (!deps.reportFailure) return;
    try {
      void Promise.resolve(deps.reportFailure(report)).catch(() => {});
    } catch {
      // bookkeeping never breaks a crawl
    }
  };

  /**
   * The CANONICAL, environment-free ledger target for one listing fetch (spec §1.1). Deliberately
   * NOT the fetched URL: that is `${SCRAPER_SERVICE_URL}/catalog?…`, the scraper's OWN address,
   * which differs between the dev tier and prod and would split one store's failures across
   * environments.
   */
  const listingTarget = (siteId: string, axis: Phase, where: Record<string, unknown>): string => {
    const params = Object.entries(where)
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join('&');
    return `fc:listing/${siteId}?axis=${axis}${params ? `&${params}` : ''}`;
  };

  const capFor = (siteId: string): number =>
    Object.prototype.hasOwnProperty.call(capOverrides, siteId) ? capOverrides[siteId] : config.maxEnqueuePerStore;

  // The RE-OBSERVATION lane's budget, read exactly like the discovery cap but from its OWN vars. The
  // global default is 0, so a store re-observes nothing until the fleet config opts it in by name —
  // re-observation spends real requests at a gated store, where browser time is the scarcest resource.
  const reobserveCapOverridesAll = config.storeReobserveCaps ?? {};
  const reobserveCapFor = (siteId: string): number =>
    Object.prototype.hasOwnProperty.call(reobserveCapOverridesAll, siteId) ? reobserveCapOverridesAll[siteId] : config.maxReobservePerStore;
  const reobserveCapOverrides: Record<string, number> = {};
  for (const siteId of stores) {
    if (Object.prototype.hasOwnProperty.call(reobserveCapOverridesAll, siteId)) reobserveCapOverrides[siteId] = reobserveCapOverridesAll[siteId];
  }
  for (const siteId of Object.keys(reobserveCapOverridesAll)) {
    if (!stores.includes(siteId)) logger.warn('[CRAWLER] CRAWLER_STORE_REOBSERVE_CAPS names a store that is not being crawled — ignored', { siteId });
  }

  const states: StoreState[] = stores.map((siteId) => ({
    siteId,
    enqueueCap: capFor(siteId),
    reobserveCap: reobserveCapFor(siteId),
    summary: {
      siteId,
      pagesFetched: 0,
      recentPages: 0,
      recentNew: 0,
      backfillPages: 0,
      discovered: 0,
      known: 0,
      uncollectable: 0,
      enqueued: 0,
      deduplicated: 0,
      reobserved: 0,
      reobserveLanded: 0,
      reobserveSelected: 0,
      reobserveSkipped: 0,
      reobserveFailed: 0,
      // An APPLIED ceiling: 0 until the lane actually takes this store on (see reobservePhase).
      reobserveCapApplied: 0,
      reobserveLaneSkipped: config.phases.includes('reobserve') ? 'not-configured' : 'mode-off',
      capApplied: capFor(siteId),
      errors: 0,
      skipped: 0,
      ledgerCorrupt: false,
      rangeWalked: 0,
      rangeCursor: null,
      rangeFrontier: null,
      rangeSkipped: config.rangeStores.includes(siteId) ? 'not-run' : 'not-configured',
      rangeReanchoredTo: null,
      rangeReanchorRefused: null,
      gapBandsOpen: 0,
      gapIdsRemaining: 0,
      gapIdsSwept: 0,
      gapEnqueued: 0,
      // An APPLIED budget: 0 until the sweep actually takes this store on (see gapSweep).
      gapBudgetApplied: 0,
      gapSkipped: config.rangeStores.includes(siteId) ? 'not-run' : 'not-configured',
      listsGroup: null,
      listsOutcome: null,
      listsFetched: 0,
      listsFailed: 0,
      listsIdsSeen: 0,
      listsIdsNew: 0,
      listsEnqueued: 0,
      listsPending: null,
      listsDrainApplied: 0,
      listsSkipped: listsCapFor(siteId) > 0 ? 'not-run' : 'not-configured',
      listsDrainStopped: null,
      alternation: 'off',
      seedLists: [],
      seedStopped: null,
      backfillCursor: null,
      exhaustCandidate: false,
      exhausted: false,
    },
    ledger: null,
    attempted: new Set<string>(),
    posts: 0,
    // An EXPLICIT per-store cap of 0 pulls the store out of the run before any request: the operator
    // is holding it back (anitoys mid-stall), not asking for a dry run. A GLOBAL 0 keeps its
    // existing discovery-only meaning — pages are fetched, nothing is POSTed.
    stopped: Object.prototype.hasOwnProperty.call(capOverrides, siteId) && capOverrides[siteId] === 0,
    capReached: false,
    gapBudget: { spent: 0, cap: config.rangeGapBudget },
    listsBudget: { spent: 0, cap: listsCapFor(siteId) },
    pulledOut: Object.prototype.hasOwnProperty.call(capOverrides, siteId) && capOverrides[siteId] === 0,
    listingUnsupported: false,
    deepestRecentPage: 0,
    passKind: null,
    listFetchIssued: false,
    recentUnseen: 0,
    recentPageSize: 0,
  }));

  for (const st of states) if (isPooled(st.siteId)) st.summary.pagePicks = [];
  const listTurnOf = (siteId: string): ListTurnPlan | undefined => (Object.hasOwn(config.listTurn ?? {}, siteId) ? config.listTurn![siteId] : undefined);
  for (const st of states) {
    if (listTurnOf(st.siteId)) {
      st.summary.listTurn = { pages: [], sweepPage: null, sweepStartedAt: null, sweepEnded: null, hourSpent: false, skipped: [], held: 0, holdState: 'not-read', holdSince: null };
    }
  }
  for (const st of states) {
    if (alternated.has(st.siteId)) {
      st.obs = { tapIds: new Set(), tapNew: 0, backlog: new Set(), challenges: 0, cooldowns: 0, listsStepMs: 0, endMs: startedAtMs, group: null, perList: [] };
    }
  }

  let budgetExhausted = false;

  const catalogUrl = (siteId: string, page: number): string =>
    `${config.scraperServiceUrl}/catalog?store=${encodeURIComponent(siteId)}&page=${page}`;
  const rangeUrl = (siteId: string, from: number, count: number): string =>
    `${config.scraperServiceUrl}/catalog?store=${encodeURIComponent(siteId)}&range=1&from=${from}&count=${count}`;
  const seedsUrl = (siteId: string): string => `${config.scraperServiceUrl}/catalog?store=${encodeURIComponent(siteId)}&seeds=1`;
  const seedUrl = (siteId: string, listId: string): string =>
    `${config.scraperServiceUrl}/catalog?store=${encodeURIComponent(siteId)}&seed=${encodeURIComponent(listId)}`;
  const ingestUrl = `${config.scraperServiceUrl}/ingest/scrape`;

  const summarize = (): CrawlerSummary => {
    for (const st of states) {
      if (!st.ledger) continue;
      st.summary.backfillCursor = st.ledger.backfill.cursor;
      st.summary.rangeCursor = st.ledger.range?.cursor ?? null;
      st.summary.rangeFrontier = st.ledger.range?.frontier ?? null;
      // Read off the LEDGER, not off whatever the sweep did: the backlog is worth reporting on a
      // store whose sweep is switched off entirely, which is exactly how mfc will first be armed.
      const open = (st.ledger.range?.gaps ?? []).filter((b) => b.closedAt === undefined && b.next <= b.to);
      st.summary.gapBandsOpen = open.length;
      st.summary.gapIdsRemaining = open.reduce((n, b) => n + (b.to - b.next + 1), 0);
      st.summary.exhaustCandidate = st.ledger.backfill.exhaustCandidateCursor !== undefined;
      st.summary.exhausted = st.ledger.backfill.exhaustedAt !== undefined;
      if (st.summary.listTurn) {
        const turn = st.ledger.recent.listTurn;
        st.summary.listTurn.sweepPage = turn?.sweep?.next ?? null;
        st.summary.listTurn.sweepStartedAt = turn?.sweep?.startedAt ?? null;
        st.summary.listTurn.holdSince = turn?.hold?.since ?? null;
      }
    }
    const perStore = states.map((st) => st.summary);
    const finishedAtMs = now();
    return {
      scraperServiceUrl: config.scraperServiceUrl,
      mode: config.mode,
      storesConfigured: stores.length,
      maxConcurrency: config.maxConcurrency,
      requestBudget: config.maxRequests,
      requestsIssued: gate.issued(),
      budgetExhausted,
      peakInFlight: gate.peakInFlight(),
      totalPagesFetched: perStore.reduce((n, s) => n + s.pagesFetched, 0),
      totalDiscovered: perStore.reduce((n, s) => n + s.discovered, 0),
      totalEnqueued: perStore.reduce((n, s) => n + s.enqueued, 0),
      totalReobserved: perStore.reduce((n, s) => n + s.reobserved, 0),
      totalReobserveLanded: perStore.reduce((n, s) => n + s.reobserveLanded, 0),
      totalRangeWalked: perStore.reduce((n, s) => n + s.rangeWalked, 0),
      totalGapIdsSwept: perStore.reduce((n, s) => n + s.gapIdsSwept, 0),
      totalGapEnqueued: perStore.reduce((n, s) => n + s.gapEnqueued, 0),
      totalListsEnqueued: perStore.reduce((n, s) => n + s.listsEnqueued, 0),
      totalErrors: perStore.reduce((n, s) => n + s.errors, 0),
      totalSkipped: perStore.reduce((n, s) => n + s.skipped, 0),
      enqueueCapOverrides,
      reobserveCapOverrides,
      stores: perStore,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: finishedAtMs - startedAtMs,
    };
  };

  // Guard: with no stores there is nothing to do — touch neither the network nor the ledgers.
  if (stores.length === 0) {
    const summary = summarize();
    logger.info('[CRAWLER] pass complete (nothing to do)', summary as unknown as Record<string, unknown>);
    return summary;
  }

  // --- ledger -----------------------------------------------------------------------------------

  const loadLedger = async (st: StoreState): Promise<void> => {
    if (st.stopped) return; // pulled out by an explicit per-store cap of 0 — its ledger is not even opened
    try {
      const l = await deps.ledgerStore.load(st.siteId);
      if (l === 'corrupt') {
        // Refuse the store. The file is left EXACTLY as found for an operator to inspect.
        st.summary.errors++;
        st.summary.ledgerCorrupt = true;
        logger.warn('[CRAWLER] ledger corrupt — store refused, file left untouched', { siteId: st.siteId });
        return;
      }
      st.ledger = l;
    } catch (error) {
      st.summary.errors++;
      logger.warn('[CRAWLER] ledger load failed — store skipped', { siteId: st.siteId, error: errMsg(error) });
    }
  };

  /** Save after EVERY page. A failed save stops the store: crawling on without durable state would re-enqueue next run. */
  const persist = async (st: StoreState): Promise<boolean> => {
    st.ledger!.updatedAt = iso();
    try {
      await deps.ledgerStore.save(st.ledger!);
      return true;
    } catch (error) {
      st.summary.errors++;
      st.stopped = true;
      logger.warn('[CRAWLER] ledger save failed — store stopped', { siteId: st.siteId, error: errMsg(error) });
      return false;
    }
  };

  // --- http -------------------------------------------------------------------------------------

  /**
   * One /catalog GET — the LISTING axis (`&page=`) or the ID-RANGE axis (`&range=1&from=&count=`).
   * Both answer the same `{ items: [...] }` shape, so one parser serves both; `where` only labels the
   * logs and decides whether a 422 is a listing-axis gap (which leaves the id-range axis alive).
   */
  const fetchCatalogAs = async <T>(
    st: StoreState,
    url: string,
    where: Record<string, unknown>,
    axis: Phase,
    shape: { label: string; parse: (body: Record<string, unknown>) => T | undefined },
    headers?: Record<string, string>,
  ): Promise<{ kind: 'ok'; value: T } | PageStopped> => {
    const stop = (reason: StopReason): PageStopped => {
      st.stopped = true;
      return { kind: 'stopped', reason };
    };
    let r: GateResult<HttpResponseLike>;
    try {
      r = await gate.run(() => httpGet(deps.fetch, url, config.requestTimeoutMs, headers));
    } catch (error) {
      st.summary.errors++;
      logger.warn('[CRAWLER] catalog errored', { siteId: st.siteId, ...where, error: errMsg(error) });
      // E6 — the transport itself failed (DNS / reset / the abort timer). Terminal for this axis.
      emitFailure({
        site: st.siteId,
        target: listingTarget(st.siteId, axis, where),
        kind: 'listing',
        origin: 'crawler',
        reasonClass: classifyFetchFailure({ error }).reasonClass === 'timeout' ? 'timeout' : 'network',
        message: errMsg(error),
      });
      return stop('failed');
    }
    if (r.status === 'budget-exhausted') {
      budgetExhausted = true;
      return stop('budget');
    }
    const res = r.value;
    if (res.status === 503) {
      // The host is cooling from a challenge: leave the store alone this run, change nothing.
      const body = await res.json().catch(() => ({}));
      st.summary.skipped++;
      logger.warn('[CRAWLER] catalog cooldown — store skipped this run', { siteId: st.siteId, ...where, remainingMs: body?.remainingMs });
      // E7 — the SCRAPER reports the host cooling, and it says so in its OWN envelope
      // ({error:'cooldown', remainingMs}, routes/catalog.ts). A 503 WITHOUT that envelope is the
      // ingress or a scaled-to-zero Deployment, not a Cloudflare window: claiming a cooldown there
      // would fabricate an observation in the one surface built for the operator to read. The crawl
      // behaviour is the same either way — the store is left alone this run.
      const isCooldown = isPlainObject(body) && body.error === 'cooldown';
      if (isCooldown && st.obs && (axis === 'recent' || axis === 'backfill')) st.obs.cooldowns++;
      const remainingMs = isCooldown ? Number(body.remainingMs) : Number.NaN;
      emitFailure({
        site: st.siteId,
        target: listingTarget(st.siteId, axis, where),
        kind: 'listing',
        origin: 'crawler',
        reasonClass: isCooldown ? 'cooldown' : 'http_5xx',
        httpStatus: 503,
        message: isCooldown
          ? 'the scraper reports this host cooling after a Cloudflare challenge'
          : 'catalog GET answered 503 without the scraper\'s cooldown envelope',
        ...(Number.isFinite(remainingMs) && remainingMs > 0
          ? { nextRetryHint: new Date(now() + remainingMs).toISOString() }
          : {}),
      });
      return stop('cooldown');
    }
    if (res.status === 422) {
      // The store does not serve THIS axis (no byListing / no extractListing; or no byRange / byId):
      // a configuration or coverage gap, NOT exhaustion. A listing gap leaves the id-range axis alive.
      st.summary.errors++;
      // ONLY the listing axes carry this flag: it is what lets the id-range walk survive a store with
      // no byListing. A 422 from the seed or range axis says nothing about the listing axis.
      if (axis === 'recent' || axis === 'backfill') st.listingUnsupported = true;
      logger.warn('[CRAWLER] catalog unsupported — axis stopped', { siteId: st.siteId, ...where, axis });
      return stop('unsupported');
    }
    if (!res.ok) {
      // PASS-STRATEGY: the engine names a challenge page in its 502 envelope; only an alternated store's tap reads it.
      const answered: unknown = await Promise.resolve()
        .then(() => res.json())
        .catch(() => undefined);
      const failure = isPlainObject(answered) ? answered : {};
      const reason = typeof failure.reason === 'string' ? failure.reason : undefined;
      if (st.obs && (axis === 'recent' || axis === 'backfill') && reason === 'challenge page') st.obs.challenges++;
      st.summary.errors++;
      logger.warn('[CRAWLER] catalog failed', { siteId: st.siteId, ...where, status: res.status, ...(reason !== undefined ? { reason } : {}) });
      // E8 — the status here is the SCRAPER's, not the store's: 5xx = our own engine faulting,
      // anything else lands in the operator's triage bucket rather than posing as a store verdict.
      // A list page the STORE refused is reported by the engine, which saw who refused: one row, not two.
      if (failure.reported !== true) emitFailure({
        site: st.siteId,
        target: listingTarget(st.siteId, axis, where),
        kind: 'listing',
        origin: 'crawler',
        reasonClass: res.status >= 500 ? 'http_5xx' : 'other',
        httpStatus: res.status,
        message: `catalog GET answered ${res.status}${reason !== undefined ? `: ${reason}` : ''}`,
      });
      return { ...stop('failed'), ...(res.status === 502 ? { refused: true as const } : {}) };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch (error) {
      st.summary.errors++;
      logger.warn('[CRAWLER] catalog body unparseable', { siteId: st.siteId, ...where, error: errMsg(error) });
      // E9 — a 200 whose body is not JSON. OURS to fix, so it goes to the review queue as `parse`.
      emitFailure({
        site: st.siteId,
        target: listingTarget(st.siteId, axis, where),
        kind: 'listing',
        origin: 'crawler',
        reasonClass: 'parse',
        httpStatus: res.status,
        message: `catalog body unparseable: ${errMsg(error)}`,
      });
      return stop('failed');
    }
    const value = isPlainObject(body) ? shape.parse(body) : undefined;
    if (value === undefined) {
      // A 200 that is not what this axis asked for is a failure, never an exhaustion signal — and,
      // on the seed axis, never an empty poll (which would read as "the shelf has nothing new").
      st.summary.errors++;
      logger.warn('[CRAWLER] catalog body malformed', { siteId: st.siteId, ...where });
      emitFailure({
        site: st.siteId,
        target: listingTarget(st.siteId, axis, where),
        kind: 'listing',
        origin: 'crawler',
        reasonClass: 'parse',
        httpStatus: res.status,
        message: `catalog answered 200 with a body that is not ${shape.label}`,
      });
      return stop('failed');
    }
    return { kind: 'ok', value };
  };

  /** One /catalog GET on an axis that answers `{ items: [...] }` — the listing and id-range axes. */
  const fetchCatalog = async (st: StoreState, url: string, where: Record<string, unknown>, axis: Phase, headers?: Record<string, string>): Promise<PageOutcome> => {
    const out = await fetchCatalogAs(st, url, where, axis, {
      label: 'a listing',
      parse: (body) => (Array.isArray(body.items) ? { items: sanitizeItems(body.items), hasMore: body.hasMore === true, ...(body.pageCap === true ? { pageCap: true as const } : {}) } : undefined),
    }, headers);
    return out.kind === 'ok' ? { kind: 'page', ...out.value } : out;
  };

  /**
   * `phase` is not decoration: recent and backfill can fetch the SAME page number in one run (raise
   * recentMaxPages past a saved backfill cursor), and one shared axis label would collapse the two
   * axes' failures onto one row — one attempts counter, and no way to see which axis is broken.
   */
  const fetchPage = (st: StoreState, page: number, phase: 'recent' | 'backfill', sweep: Record<string, string> = {}): Promise<PageOutcome> => {
    // Page 1 of a store we know items of cannot honestly be empty; only the engine can say so AND name who
    // answered, so it is told (the `x-known-items` header) and fails an empty page 1 itself.
    // The phase goes with it, so the row the engine writes is the one this crawler's own rows use (listingTarget).
    // `sweep`: the list turn's sweep headers (listTurnPhase), none on any other read.
    const known = page === 1 && Object.keys(st.ledger!.enqueued).length > 0;
    return fetchCatalog(st, catalogUrl(st.siteId, page), { page }, phase, { 'x-list-axis': phase, ...(known ? { 'x-known-items': '1' } : {}), ...sweep });
  };

  /**
   * The store refused a backfill page: keep the cursor, and note the refusal so the next passes wait
   * (refusedWaitMs). Nothing about the end of the catalogue is recorded.
   */
  const noteRefusedPage = async (st: StoreState, page: number, cursor: number): Promise<void> => {
    const b = st.ledger!.backfill;
    b.refused = { page, failures: b.refused?.page === page ? b.refused.failures + 1 : 1, at: iso() };
    b.cursor = cursor;
    b.updatedAt = iso();
    await persist(st);
  };

  /** Whether the backfill must still leave a refused page alone. A note that cannot be read starts the long wait. */
  const waitsForRefusedPage = async (st: StoreState): Promise<boolean> => {
    const b = st.ledger!.backfill;
    if (b.refused === undefined) return false;
    const left = refusedWaitMs(b.refused, now());
    if (left === 'garbled') {
      logger.warn('[CRAWLER] backfill: the refused-page note is unreadable, waiting 7 days', { siteId: st.siteId });
      b.refused = { page: isLedgerPage(b.cursor) ? b.cursor : 2, failures: 2, at: iso() };
      await persist(st);
      return true;
    }
    if (left > 0) logger.info('[CRAWLER] backfill waits: the store refused this page', { siteId: st.siteId, ...b.refused, hoursLeft: Math.ceil(left / 3_600_000) });
    return left > 0;
  };

  /**
   * A page-cap answer (HTTP 400 past the last page) ends a backfill. The recent read looks at the first few
   * pages only, where a 400 is a refusal: an error, a row, and the store is left alone for this run.
   */
  const refuseRecentPageCap = (st: StoreState, page: number): void => {
    st.summary.errors++;
    st.stopped = true;
    logger.warn('[CRAWLER] recent page refused with HTTP 400', { siteId: st.siteId, page });
    emitFailure({
      site: st.siteId,
      target: listingTarget(st.siteId, 'recent', { page }),
      kind: 'listing',
      origin: 'crawler',
      reasonClass: 'other',
      httpStatus: 400,
      message: 'the store answered 400 to a recent list page',
    });
  };

  const enqueueItem = async (st: StoreState, collectUrl: string, itemId: string, priority?: 'COLD'): Promise<PostOutcome> => {
    let r: GateResult<HttpResponseLike>;
    // No priority = the queue's default (WARM): every lane but the lists drain posts exactly what it always did.
    const payload = priority ? { url: collectUrl, priority } : { url: collectUrl };
    try {
      r = await gate.run(() => httpPostJson(deps.fetch, ingestUrl, payload, config.requestTimeoutMs));
    } catch (error) {
      logger.warn('[CRAWLER] ingest errored', { siteId: st.siteId, error: errMsg(error) });
      return 'transient';
    }
    if (r.status === 'budget-exhausted') return 'budget';
    const res = r.value;
    if (res.ok) {
      const body = await res.json().catch(() => ({}));
      return body?.deduplicated === true ? 'accepted-dedup' : 'accepted';
    }
    logger.warn('[CRAWLER] ingest rejected', { siteId: st.siteId, status: res.status });
    // 4xx = the scraper deterministically rejected THIS url (retrying cannot help); 5xx = the scraper is unwell.
    if (res.status >= 500) return 'transient';
    // E10 — a DETERMINISTIC refusal of this url (typically no ruleset matches the store's byId
    // template): terminal, and ours to fix, so it lands in the review queue as a RECORD row keyed on
    // the real store URL. A 5xx above is NOT reported — the scraper is unwell and the crawler
    // re-drives the id next run.
    // NO httpStatus: the status is our own /ingest/scrape's, while the row's target is the STORE's
    // url — recording it would assert a response that store never gave. It stays in the message.
    emitFailure({
      site: st.siteId,
      ...(itemId ? { itemId } : {}),
      target: collectUrl,
      kind: 'record',
      origin: 'crawler',
      reasonClass: 'ruleset',
      message: `the scraper refused this url with ${res.status}`,
    });
    return 'rejected';
  };

  const traceItem: TraceItem = deps.traceItem ?? ((_site, fn) => fn());

  /** ONE catalogue item's enqueue, as its own trace (traceItem): the unit of the crawler's work. */
  const postOne = (st: StoreState, collectUrl: string, itemId: string, priority?: 'COLD'): Promise<PostOutcome> =>
    traceItem(st.siteId, () => enqueueItem(st, collectUrl, itemId, priority));

  // --- page processing --------------------------------------------------------------------------

  /** Age of a ledger entry; an unreadable timestamp counts as infinitely old (re-observe is cheap and self-healing). */
  const ageMs = (at: string): number => {
    const t = Date.parse(at);
    return Number.isFinite(t) ? now() - t : Number.POSITIVE_INFINITY;
  };

  /**
   * The source a `processPage` write stamps as the entry's `via`. THE TAP RULE: the RECENT phase of a
   * store in config.rangeStores is that store's Latest Additions TAP (for mfc the recent listing,
   * /item/browse/figure/ page 1, IS the tap), so it stamps 'tap'; every other store's recent listing
   * stamps 'recent'. This is what lets the hole detection tell the tap's evidence from the rest.
   */
  const viaFor = (st: StoreState, phase: Phase): LedgerVia =>
    phase === 'recent' ? (config.rangeStores.includes(st.siteId) ? 'tap' : 'recent') : VIA_BY_PHASE[phase];

  /**
   * Enqueue the page's new items sequentially. Returns how many were NEW (for recent's
   * stop rule) and whether every new item was actually attempted (for backfill's advance rule).
   */
  const processPage = async (
    st: StoreState,
    items: CatalogItem[],
    phase: Phase,
    /**
     * `budget` = the lane's OWN POST budget (absent = the discovery budget); it swaps counter AND ceiling,
     * so lanes never spend each other's. `sweptFrom` is stamped on gap entries; `priority` rides the POST.
     */
    lane: LaneOptions = {},
  ): Promise<{ newCount: number; allAttempted: boolean; handled: number; accepted: number; rejected: number; stopReason?: StopReason; failedId?: string }> => {
    const { budget, sweptFrom, priority, newOnly } = lane;
    const ledger = st.ledger!;
    let newCount = 0;
    /** The id whose POST failed transiently (it stops the store, so there is at most one). */
    let failedId: string | undefined;
    let allAttempted = true;
    let accepted = 0;
    let rejected = 0;
    // WHY this page stopped the store, when it did. `st.stopped` alone cannot tell a sick scraper
    // from a spent budget, and a caller that guesses would mislabel one as the other.
    let stopReason: StopReason | undefined;
    // Index of the FIRST item this run did not get through (cap / budget / a sick scraper). Everything
    // before it was dealt with — POSTed, deliberately skipped, or deterministically rejected — which is
    // exactly how far a durable cursor may move. Undefined ⇒ the whole page was handled.
    let firstUnhandled: number | undefined;
    for (const [index, item] of items.entries()) {
      st.summary.discovered++;
      if (!item.collectUrl) {
        st.summary.uncollectable++;
        continue;
      }
      // PASS-STRATEGY: the tap's distinct ids, and whether each was new when first met.
      if (st.obs && (phase === 'recent' || phase === 'backfill') && !st.obs.tapIds.has(item.itemId)) {
        st.obs.tapIds.add(item.itemId);
        if (!st.attempted.has(item.itemId) && !ledger.enqueued[item.itemId] && !st.obs.backlog.has(item.itemId)) st.obs.tapNew++;
      }
      if (st.attempted.has(item.itemId)) {
        st.summary.known++;
        continue;
      }
      const entry = ledger.enqueued[item.itemId];
      if (!entry && phase === 'recent') st.recentUnseen++;
      let reobserve = false;
      if (entry) {
        if (phase === 'recent' && !newOnly && config.reobserveAfterMs > 0 && ageMs(entry.at) >= config.reobserveAfterMs) {
          reobserve = true;
        } else {
          st.summary.known++;
          continue;
        }
      }
      newCount++;
      if (st.stopped) {
        allAttempted = false;
        firstUnhandled ??= index;
        continue;
      }
      if ((budget ? budget.spent : st.posts) >= (budget ? budget.cap : st.enqueueCap)) {
        // Only the DISCOVERY budget can actually block here. A lane that brings its own sizes each
        // window to what is LEFT of that budget (see gapSweep), so it never offers this loop more ids
        // than it may spend — which is why the flag below is unconditionally the discovery one.
        st.capReached = true;
        allAttempted = false;
        firstUnhandled ??= index;
        continue;
      }
      if (budget) budget.spent++;
      else st.posts++;
      st.attempted.add(item.itemId);
      const outcome = await postOne(st, item.collectUrl, item.itemId, priority);
      switch (outcome) {
        case 'accepted':
        case 'accepted-dedup':
          // Rebuilt WHOLE, as before; only the source stamp carries over from an existing entry (the
          // recent phase's re-observation): see viaStamp.
          ledger.enqueued[item.itemId] = {
            at: iso(),
            collectUrl: item.collectUrl,
            ...(sweptFrom ? { sweptFrom } : {}),
            ...viaStamp(ledger.enqueued[item.itemId], viaFor(st, phase)),
          };
          accepted++;
          // The SWEEP's landings are the sweep's own number. `enqueued` is what `capApplied` bounds,
          // and `deduplicated` is "of `enqueued`" — a sweep POST in either would make a store summary
          // read as a breached discovery cap. `gapEnqueued` counts coalesced POSTs too: they landed.
          if (phase === 'gap') st.summary.gapEnqueued++;
          else if (phase === 'lists') st.summary.listsEnqueued++;
          else {
            st.summary.enqueued++;
            if (outcome === 'accepted-dedup') st.summary.deduplicated++;
          }
          if (reobserve) st.summary.reobserved++;
          break;
        case 'rejected':
          rejected++;
          st.summary.errors++;
          break;
        case 'transient':
          st.summary.errors++;
          st.stopped = true;
          stopReason ??= 'failed';
          allAttempted = false;
          firstUnhandled ??= index; // the POST failed transiently: this id must be retried, not walked past
          failedId ??= item.itemId;
          break;
        case 'budget':
          // Not dispatched: undo the attempt bookkeeping; the run is over for this store.
          if (budget) budget.spent--;
          else st.posts--;
          st.attempted.delete(item.itemId);
          budgetExhausted = true;
          st.stopped = true;
          stopReason ??= 'budget';
          allAttempted = false;
          firstUnhandled ??= index;
          break;
      }
    }
    return { newCount, allAttempted, handled: firstUnhandled ?? items.length, accepted, rejected, ...(stopReason ? { stopReason } : {}), ...(failedId !== undefined ? { failedId } : {}) };
  };

  // --- phases -----------------------------------------------------------------------------------

  const recentPhase = async (st: StoreState): Promise<void> => {
    if (!st.ledger || st.stopped) return;
    const ledger = st.ledger;
    for (let page = 1; page <= config.recentMaxPages; page++) {
      const out = await fetchPage(st, page, 'recent');
      if (out.kind !== 'page') return;
      if (out.pageCap) return refuseRecentPageCap(st, page);
      st.summary.pagesFetched++;
      st.summary.recentPages++;
      st.deepestRecentPage = page;
      if (page === 1) st.recentPageSize = out.items.length;
      const unseenBefore = st.recentUnseen;
      const { newCount, allAttempted } = await processPage(st, out.items, 'recent');
      // PAGE POOL DRIFT (QB-U24): saved with the page that met it, so a pass whose backfill never saves
      // (a stop or a cap from here on, no backfill phase, a failed first pick) hands it to the next pass.
      const unseen = st.recentUnseen - unseenBefore;
      if (unseen > 0 && isPooled(st.siteId)) ledger.recent.pagePool = addDrift(ledger.recent.pagePool, unseen, st.recentPageSize);
      st.summary.recentNew += newCount;
      ledger.recent.lastRunAt = iso();
      ledger.recent.lastNewCount = st.summary.recentNew;
      if (!(await persist(st))) return;
      // Stop at the first page with nothing new, at the end of the listing, or once capped / cut off.
      if (newCount === 0 || !out.hasMore || !allAttempted) return;
    }
  };

  /** LIST-TURN: whether record reads may go to the hosts these items are on (one health read a pass, shared). */
  let challengeHistory: Promise<unknown> | undefined;
  const recordHold = async (items: CatalogItem[]): Promise<RecordHold | undefined> => {
    const hosts = new Set(items.flatMap((it) => (it.collectUrl ? [URL.canParse(it.collectUrl) ? new URL(it.collectUrl).hostname : null] : [])));
    if (hosts.size === 0) return undefined; // nothing on the page can be posted
    challengeHistory ??= Promise.resolve()
      .then(() => deps.readChallengeHistory?.())
      .catch(() => undefined);
    const history = await challengeHistory;
    const found = [...hosts].map((host) => recordHoldOf(history, host, now()));
    return found.find((h) => h === 'denied') ?? found.find((h) => h === 'unknown') ?? 'clean';
  };

  /**
   * LIST-TURN (listTurn.ts): the fixed first pages, then the next pages of the sweep, in place of the recent and
   * backfill phases.
   *   - A page counts as read, and moves the sweep on, only when it was SERVED. Any other answer ends the store's
   *     pass, and the next pass asks for the same page. MAX_PAGE_FAILS failed asks of one sweep page in a row end
   *     the sweep as `incomplete` (a cooling host is no ask: no request was sent). After SKIP_AFTER_SWEEPS such
   *     ends in a row at one page, the next sweep skips it once (F2), so it cannot hide the pages after it for good.
   *   - A sweep is pages 1, 2, 3, ...: with fixed pages, those of the pass that starts it are its first ones, so
   *     nothing is read twice. A short or empty page ends it only when the page after it is short or empty too,
   *     or (short, not empty) when the last sweep ended, confirmed, at that same page
   *     (page 100 has no page after it: short = the end, full = the ceiling). The next pass starts another.
   *   - Each page and each post is saved in the hour's counts before it is sent.
   *   - New products left unposted (the cap, the run budget, a 5xx from /ingest/scrape) keep the sweep on their
   *     page for up to MAX_PAGE_STAY passes. Products HELD (the store refuses record reads, or health could not be
   *     read) do not: they are met again on the next sweep, and the list keeps moving meanwhile. Nor does a product
   *     whose post failed in MAX_PAGE_STAY passes (F3): it is tried once a sweep, after the page's other new ones.
   */
  const listTurnPhase = async (st: StoreState, plan: ListTurnPlan): Promise<void> => {
    if (!st.ledger || st.stopped) return;
    const ledger = st.ledger;
    const summary = st.summary.listTurn!;
    const { state: turn, problems, aged } = readListTurn(ledger.recent.listTurn, now());
    ledger.recent.listTurn = turn;
    if (problems.length > 0) {
      logger.warn('[CRAWLER] list turn: the saved note is damaged: a bad sweep starts again at page 1, bad counts leave this hour without a request', { siteId: st.siteId, problems });
    }
    if (aged) {
      logger.info('[CRAWLER] list turn: the sweep is older than 14 days, so it ends as incomplete and a new one starts', { siteId: st.siteId, page: aged.next, startedAt: aged.startedAt });
    }

    const heldIds = new Set<string>();
    /**
     * F3: the products whose post failed, after the page was dealt with. A failed one counts a pass (it is new, or
     * added as the newest, the oldest going past MAX_FAILING_IDS); a posted one is forgotten; a remembered one that
     * was tried keeps the sweep it was tried in.
     */
    const noteFailing = (fresh: Set<string>, tried: CatalogItem[], failedId: string | undefined, sweepId: string): void => {
      const failing = (turn.failing ?? []).filter((f) => {
        if (!fresh.has(f.id) || !ledger.enqueued[f.id]) return true;
        if (f.fails >= MAX_PAGE_STAY) logger.info('[CRAWLER] list turn: a product whose post kept failing was posted, so it is forgotten', { siteId: st.siteId, itemId: f.id });
        return false;
      });
      for (const it of tried) {
        const f = failing.find((e) => e.id === it.itemId);
        if (f && st.attempted.has(it.itemId)) f.sweep = sweepId;
      }
      if (failedId !== undefined) {
        let f = failing.find((e) => e.id === failedId);
        if (!f) failing.push((f = { id: failedId, fails: 0, sweep: sweepId }));
        f.fails++;
        f.sweep = sweepId;
        if (f.fails === MAX_PAGE_STAY) logger.warn('[CRAWLER] list turn: a product whose post failed in 24 passes is remembered: it no longer holds its page, and is tried once a sweep', { siteId: st.siteId, itemId: failedId, passes: f.fails });
        if (failing.length > MAX_FAILING_IDS) failing.shift();
      }
      if (failing.length > 0) turn.failing = failing;
      else delete turn.failing;
    };

    /**
     * Posts the page's new items, unless record reads are held. Returns how many new items were left untried.
     * `sweepId`: the `startedAt` of the sweep this read belongs to (F3: a remembered product is tried once in it).
     */
    const collect = async (items: CatalogItem[], phase: 'recent' | 'backfill', sweepId: string): Promise<number> => {
      const hold = await recordHold(items);
      const fresh = new Set(items.filter((it) => it.collectUrl && !ledger.enqueued[it.itemId] && !st.attempted.has(it.itemId)).map((it) => it.itemId));
      if (hold === 'clean') delete turn.hold;
      if (hold !== undefined) summary.holdState = hold;
      if (hold === 'denied' || hold === 'unknown') {
        const first = summary.held === 0 && fresh.size > 0;
        turn.hold = { since: turn.hold?.since ?? iso(), state: hold };
        for (const id of fresh) heldIds.add(id);
        summary.held = heldIds.size;
        st.summary.discovered += fresh.size;
        if (first) logger.warn('[CRAWLER] list turn: new products held, no record read is sent', { siteId: st.siteId, state: hold, since: turn.hold.since });
        await processPage(st, items.filter((it) => !fresh.has(it.itemId)), phase, { newOnly: true });
        // Held (denied or unknown) never stalls the sweep: the next sweep meets these products again.
        return 0;
      }
      // F3: a remembered product never holds the page. It goes after the page's other new products, and only once
      // a sweep: tried in this sweep already, it is left for the next.
      const remembered = new Map((turn.failing ?? []).filter((f) => f.fails >= MAX_PAGE_STAY && fresh.has(f.id)).map((f) => [f.id, f]));
      const own = items.filter((it) => !remembered.has(it.itemId));
      const last = items.filter((it) => remembered.has(it.itemId) && remembered.get(it.itemId)!.sweep !== sweepId);
      st.summary.discovered += items.length - own.length - last.length;
      const ownFresh = fresh.size - remembered.size;
      turn.hour = rollHour(turn.hour, now());
      const hour = turn.hour;
      const budget: LaneBudget = { spent: 0, cap: Math.max(0, Math.min(ownFresh + last.length, st.enqueueCap - st.posts, st.enqueueCap - hour.posts)) };
      hour.posts += budget.cap;
      if (budget.cap > 0 && !(await persist(st))) return ownFresh;
      const { newCount, accepted, rejected, failedId } = await processPage(st, own, phase, { newOnly: true, budget });
      const after = last.length > 0 ? await processPage(st, last, phase, { newOnly: true, budget }) : undefined;
      hour.posts -= budget.cap - budget.spent;
      st.posts += budget.spent;
      if (phase === 'recent') st.summary.recentNew += newCount + (after?.newCount ?? 0);
      noteFailing(fresh, last, failedId ?? after?.failedId, sweepId);
      return ownFresh - accepted - rejected;
    };

    /**
     * Ends the sweep `from`. A sweep that skipped a page did not read every page: it ends `incomplete`, naming them.
     * `failedPage`: it ended because this page kept failing. F2 counts that page's sweeps in a row, clears the counts
     * of the pages before it (this sweep passed them) and keeps those after it; any other end clears them all.
     */
    const endSweep = (from: { startedAt: string; skipped?: number[] }, pages: number, end: 'end' | 'ceiling' | 'incomplete', failedPage?: number): void => {
      delete turn.sweep;
      if (failedPage === undefined) delete turn.failedPages;
      else {
        const sweeps = (turn.failedPages?.find((f) => f.page === failedPage)?.sweeps ?? 0) + 1;
        turn.failedPages = [...(turn.failedPages ?? []).filter((f) => f.page > failedPage), { page: failedPage, sweeps }].slice(-MAX_FAILED_PAGES);
      }
      const skipped = from.skipped ?? [];
      turn.last = summary.sweepEnded = { startedAt: from.startedAt, endedAt: iso(), pages, end: skipped.length > 0 ? 'incomplete' : end, ...(skipped.length > 0 ? { skipped } : {}) };
      logger.info('[CRAWLER] list turn: sweep ended', { siteId: st.siteId, ...turn.last });
    };

    /**
     * Where the sweep goes after its page `page` was served and every new product on it was dealt with. A SHORT
     * (not empty) page at the page where the last sweep ended, confirmed, needs no second sighting.
     */
    const advance = (sweep: NonNullable<typeof turn.sweep>, page: number, goesOn: boolean, short: boolean): void => {
      const { startedAt, skipped } = sweep;
      const carry = skipped ? { skipped } : {};
      const endedHereBefore = short && turn.last?.end === 'end' && turn.last.pages === page;
      if (goesOn && page >= LIST_CEILING_PAGE) endSweep(sweep, page, 'ceiling');
      else if (goesOn) turn.sweep = { next: page + 1, startedAt, ...carry };
      else if (sweep.end !== undefined) endSweep(sweep, sweep.end, 'end');
      else if (page >= LIST_CEILING_PAGE || endedHereBefore) endSweep(sweep, page, 'end');
      else turn.sweep = { next: page + 1, startedAt, end: page, ...carry };
    };
    /** The sweep stays on its page this pass: no further sweep page is read. */
    let halted = false;

    /** Reads one page. Undefined = the store's pass is over; else whether the list goes on after it. */
    const read = async (page: number, phase: 'recent' | 'backfill'): Promise<boolean | undefined> => {
      turn.hour = rollHour(turn.hour, now());
      if (turn.hour.reads >= plan.fixed + plan.sweep) {
        summary.hourSpent = true;
        logger.info('[CRAWLER] list turn: this hour has spent its list pages', { siteId: st.siteId, page });
        await persist(st);
        return undefined;
      }
      // F2: the last sweeps ended incomplete at this page, so this sweep reads the next page it may instead (no
      // request for a skipped one). Never a confirming page (it decides where the list ends), nor the last page there is.
      const skipping = turn.sweep;
      if (phase === 'backfill' && skipping && skipping.end === undefined) {
        const passed: number[] = [];
        const due = (): { page: number; sweeps: number } | undefined => {
          const f = turn.failedPages?.find((e) => e.page === page);
          return f && f.sweeps >= SKIP_AFTER_SWEEPS && page < LIST_CEILING_PAGE ? f : undefined;
        };
        for (let f = due(); f; f = due()) {
          logger.warn('[CRAWLER] list turn: the sweep skips a page that ended the last sweeps incomplete; the next sweep asks it again', { siteId: st.siteId, page, sweeps: f.sweeps });
          summary.skipped.push(page);
          passed.push(page);
          turn.failedPages = turn.failedPages!.filter((e) => e !== f);
          page += 1;
        }
        if (passed.length > 0) {
          if (turn.failedPages!.length === 0) delete turn.failedPages;
          turn.sweep = { next: page, startedAt: skipping.startedAt, skipped: [...(skipping.skipped ?? []), ...passed] };
        }
      }
      turn.hour.reads++;
      const askedAt = iso();
      if (!(await persist(st))) return undefined;
      // U6: the read names its sweep for the scraper's list report. A read of the sweep's next page carries the
      // sweep's id; page 1 with no sweep under way would START one under askedAt (below), so it says so; any other
      // read (a fixed page while the sweep is elsewhere) belongs to no sweep and carries neither.
      const inSweep: Record<string, string> = turn.sweep ? (page === turn.sweep.next ? { 'x-list-sweep': turn.sweep.startedAt } : {}) : page === 1 ? { 'x-list-sweep': askedAt, 'x-list-sweep-start': '1' } : {};
      const out = await fetchPage(st, page, phase, inSweep);
      if (out.kind !== 'page') {
        const failing = turn.sweep;
        if (failing && page === failing.next && out.reason === 'failed') {
          const fails = (failing.fails ?? 0) + 1;
          if (fails >= MAX_PAGE_FAILS) {
            logger.warn('[CRAWLER] list turn: a sweep page failed 3 times in a row, so the sweep ends incomplete; it is asked again when the next sweep reaches it', { siteId: st.siteId, page });
            endSweep(failing, page - 1, 'incomplete', page);
          } else turn.sweep = { ...failing, fails };
          await persist(st);
        }
        return undefined;
      }
      const sweep = turn.sweep ?? { next: 1, startedAt: askedAt };
      if (out.pageCap) {
        if (page === 1) refuseRecentPageCap(st, page);
        else if (page === sweep.next) {
          endSweep(sweep, page - 1, 'ceiling');
          await persist(st);
        }
        return undefined;
      }
      if (page === 1 && out.items.length === 0) {
        logger.warn('[CRAWLER] list turn: page 1 is empty, so it starts no sweep', { siteId: st.siteId });
        return undefined;
      }
      summary.pages.push(page);
      st.summary.pagesFetched++;
      if (phase === 'recent') st.summary.recentPages++;
      else st.summary.backfillPages++;
      const left = await collect(out.items, phase, sweep.startedAt);
      const goesOn = out.hasMore && out.items.length > 0;
      if (page === sweep.next) {
        const stay = left > 0 ? (sweep.stay ?? 0) + 1 : 0;
        if (stay > 0 && stay < MAX_PAGE_STAY) {
          const { fails: _served, ...kept } = sweep;
          turn.sweep = { ...kept, stay };
          halted = true;
        } else {
          if (stay > 0) logger.warn('[CRAWLER] list turn: new products left behind on a page the sweep waited on for 24 passes', { siteId: st.siteId, page, passes: stay, left });
          advance(sweep, page, goesOn, out.items.length > 0);
        }
      }
      ledger.recent.lastRunAt = iso();
      ledger.recent.lastNewCount = st.summary.recentNew;
      if (!(await persist(st)) || st.stopped) return undefined;
      return goesOn;
    };

    for (let page = 1; page <= plan.fixed; page++) {
      const goesOn = await read(page, 'recent');
      if (goesOn === undefined) return;
      if (!goesOn) break;
    }
    for (let i = 0; i < plan.sweep && !summary.sweepEnded && !halted; i++) {
      if ((await read(turn.sweep?.next ?? 1, 'backfill')) === undefined) return;
    }
  };

  const clearExhaustion = (ledger: Ledger): boolean => {
    const b = ledger.backfill;
    const had = b.exhaustedAt !== undefined || b.exhaustCandidateCursor !== undefined;
    delete b.exhaustedAt;
    delete b.exhaustCandidateCursor;
    delete b.exhaustCandidateAt;
    return had;
  };

  const backfillPhase = async (st: StoreState): Promise<void> => {
    if (!st.ledger || st.stopped || st.capReached) return;
    const ledger = st.ledger;
    const b = ledger.backfill;

    if (b.exhaustedAt !== undefined) {
      // Confirmed end-of-catalog: only re-check the kept cursor once the window has elapsed.
      const due = ageMs(b.exhaustedAt) >= config.exhaustedRecheckMs;
      if (!due) {
        logger.info('[CRAWLER] backfill exhausted — re-check not due', { siteId: st.siteId, cursor: b.cursor, exhaustedAt: b.exhaustedAt });
        return;
      }
    }
    // (No await without a note: a store that owes no wait keeps its turn among the parallel stores.)
    if (b.refused !== undefined && (await waitsForRefusedPage(st))) return;
    if (isPooled(st.siteId)) return pooledBackfill(st);

    // Resume the saved cursor; otherwise start just past the recent phase's deepest page (page 2 at minimum).
    let cursor = b.cursor ?? Math.max(2, st.deepestRecentPage + 1);
    for (let i = 0; i < config.backfillPagesPerRun; i++) {
      const out = await fetchPage(st, cursor, 'backfill');
      if (out.kind !== 'page') return out.refused ? noteRefusedPage(st, cursor, cursor) : undefined;
      if (b.refused?.page === cursor) delete b.refused; // saved with the page, below
      st.summary.pagesFetched++;
      st.summary.backfillPages++;
      const { allAttempted } = await processPage(st, out.items, 'backfill');

      const exhaustionSignal = out.items.length === 0 || !out.hasMore;
      if (exhaustionSignal && !allAttempted) {
        // The last page was cut short (per-store cap, global budget, sick scraper): its unattempted items
        // say nothing about the end of the catalog. Persist what was accepted, keep the cursor and any
        // existing marks untouched, and re-fetch the same page next run. Recording — or confirming —
        // exhaustion here would park the store for exhaustedRecheckMs with those items stranded.
        if (b.cursor !== cursor) {
          b.cursor = cursor; // first initialisation
          b.updatedAt = iso();
        }
        logger.info('[CRAWLER] backfill last page cut short — exhaustion not recorded', { siteId: st.siteId, cursor });
        await persist(st);
        return;
      }
      if (exhaustionSignal) {
        // Never trust one empty page (see the header).
        // Confirm across runs at the SAME cursor.
        if (b.exhaustedAt !== undefined || b.exhaustCandidateCursor === cursor) {
          clearExhaustion(ledger);
          b.exhaustedAt = iso();
          logger.info('[CRAWLER] backfill exhausted — confirmed at the same cursor', { siteId: st.siteId, cursor });
        } else {
          clearExhaustion(ledger);
          b.exhaustCandidateCursor = cursor;
          b.exhaustCandidateAt = iso();
          logger.info('[CRAWLER] backfill exhaustion candidate — will confirm next run', { siteId: st.siteId, cursor });
        }
        b.cursor = cursor;
        b.updatedAt = iso();
        await persist(st);
        return;
      }

      // A real page: any exhaustion marks are stale. Advance ONLY on hasMore AND a fully-attempted page.
      let changed = clearExhaustion(ledger);
      if (b.cursor !== cursor) changed = true; // first initialisation
      if (allAttempted) {
        cursor++;
        changed = true;
      }
      b.cursor = cursor;
      if (changed) b.updatedAt = iso();
      if (!(await persist(st))) return;
      if (!allAttempted) return;
    }
  };

  /**
   * BACKFILL PAGE POOL (QB-U24, CRAWLER_PAGE_POOL). Called by backfillPhase for a pooled store AFTER its
   * exhausted-and-not-due check, which therefore still issues ZERO GETs exactly as before.
   *
   * The pass's page set is the L lowest UNVISITED pages at or above the cursor (L = CRAWLER_PAGE_POOL_LOOKAHEAD,
   * at most backfillPagesPerRun), never a page above the END: a confirmed end whose re-check is due is the
   * cursor itself, and an unconfirmed candidate bounds the set at its page. POOL-SELECT orders the set
   * (pagePool.nextPage); each page answered is processed exactly as the sequential walk processes it, and
   * the ledger is saved after every page. The stop rules are the sequential walk's:
   *   - a stop (cooldown, failure, budget, a failed save) or a cap ends the pass;
   *   - a page CUT SHORT (not every new id attempted) stays unvisited and ends the pass, recording nothing
   *     about the end;
   *   - a page with an exhaustion signal (empty, or hasMore false) drops every page above it from the pass
   *     and is the end candidate; it is never marked visited (it is re-read to confirm), and it is confirmed
   *     only on a LATER run that sees it again once every page below it is visited (the two-run rule);
   *   - a real page AT the end proves the end moved: the end is cleared and the pass refills with the lowest
   *     unvisited pages, up to L pages in all, as the sequential walk would walk on.
   * DRIFT. k new ids on top push every id down k places, so the unread ids of an unvisited page slide onto the
   * visited pages above it, and a mark trusted there would skip those ids for good (the cursor later walks
   * past the mark). Measured (QB-U24 report: 20-id pages, a 90-POST cap, 2-15 ids a pass): the plan's
   * marks-until-TTL missed 1.1-4.7 % of the catalogue for good. So the bottom ceil(k / page size) pages of
   * every visited run that sits on an unvisited page are read again (pagePool.dropExposedMarks), with k = the
   * ids the recent reads met that the ledger did not hold SINCE THE LAST BACKFILL SAVE (the pending drift each
   * recent page adds to the ledger, so a pass whose backfill never saved hands its k on; an id a cap left
   * unposted is met, and counted, again) and the page size = the latest recent read's page 1; plus one page
   * when this pass had no recent read. Tested to the catalogue end (k = 2-45 a pass, 20-id pages, a 90-POST
   * cap): pooled coverage within 1 pp of sequential; and a 10 + 5 split across a pass stopped after its recent
   * read misses nothing. Not covered: drift the recent read cannot see (items LEAVING the listing; more new ids
   * than the recent read's pages hold; drift in a pass with no recent read beyond one page).
   * So with L = backfillPagesPerRun a pass fetches a permutation of the sequential pass's pages, except that a
   * cut-short pass has fully attempted the same NUMBER of pages but not necessarily the lowest ones (those
   * stay as visited marks above the cursor), and that a pass meeting the end for the first time may also ask
   * for at most L - 1 empty pages above it, once (the engine answers those without a store fetch where
   * SCRAPE_CATALOG_MAX_PAGES_GUARD covers the store and the end is its maxPages).
   */
  const pooledBackfill = async (st: StoreState): Promise<void> => {
    const ledger = st.ledger!;
    const b = ledger.backfill;
    // CORRUPT PAGES (review i4): every page number read from the ledger passes ONE validator (isLedgerPage, an
    // integer in [1, MAX_LEDGER_PAGE]). One that does not is dropped, and ONE WARN per store names them all: a
    // cursor walks again from the top, a bad pool is ignored whole, a bad end candidate is cleared.
    const corrupt: string[] = [];
    if (b.cursor !== null && b.cursor !== undefined && !isLedgerPage(b.cursor)) corrupt.push('cursor');
    const start = isLedgerPage(b.cursor) ? b.cursor : Math.max(2, st.deepestRecentPage + 1);
    const read = readVisited(ledger.recent.pagePool, start, now(), poolTtlMs);
    if (read.malformed) corrupt.push('pagePool');
    const candidate: unknown = b.exhaustCandidateCursor;
    if (candidate !== undefined && !isLedgerPage(candidate)) corrupt.push('exhaustCandidateCursor');
    if (corrupt.length > 0) {
      logger.warn('[CRAWLER] page pool: corrupt ledger entries dropped (a page must be an integer in [1, MAX_LEDGER_PAGE])', {
        siteId: st.siteId,
        entries: corrupt,
        maxPage: MAX_LEDGER_PAGE,
      });
    }
    const visited = read.visited;
    // DRIFT: k ids the recent reads met that the ledger did not hold (since the last backfill save, this pass
    // included) moved every listing id down k places, so re-read the bottom ceil(k / page size) pages of every
    // visited run above an unvisited page (k = 0 re-reads nothing). With no recent read this pass, its own
    // drift is unknown: one page more, the plan's under-a-page-per-pass assumption. (No drift has page size
    // 0: max(1, 0) keeps ceil(0 / 1) = 0, not NaN.) The first commit writes the marks without `drift`.
    const driftPages = (st.summary.recentPages === 0 ? 1 : 0) + Math.ceil(read.drift.ids / Math.max(1, read.drift.pageSize));
    dropExposedMarks(visited, start, driftPages);
    // What the ledger said about the end when the pass began. A candidate BELOW the cursor is stale (nothing
    // writes one) and bounds nothing; it is cleared at the first save, as a real page clears it today. So is a
    // corrupt one.
    let priorExhausted = b.exhaustedAt !== undefined;
    let priorCandidate = isLedgerPage(candidate) && candidate >= start ? candidate : undefined;
    let clearEnd = candidate !== undefined && priorCandidate === undefined;
    let bound = priorExhausted ? start : priorCandidate;
    // The lowest page this pass saw an exhaustion signal on (every later pick is below it).
    let seenEnd: number | undefined;
    let remaining = passPageSet(start, poolLookahead, visited, bound);
    let fetched = 0;
    const rng = deriveStream(poolSeed, st.siteId, 'page');
    let history: History = {};

    const commit = async (): Promise<boolean> => {
      const cursor = lowestUnvisited(start, visited);
      b.cursor = cursor;
      if (seenEnd !== undefined && cursor === seenEnd && (priorExhausted || priorCandidate === seenEnd)) {
        clearExhaustion(ledger);
        b.exhaustedAt = iso();
        logger.info('[CRAWLER] backfill exhausted — confirmed at the same page', { siteId: st.siteId, page: seenEnd });
      } else if (seenEnd !== undefined) {
        // (A confirmed end is never pending here: its re-check reads the cursor page alone, and that page
        // either confirms it again or is real, which clears it before any later signal.)
        if (b.exhaustCandidateCursor !== seenEnd) {
          clearExhaustion(ledger);
          b.exhaustCandidateCursor = seenEnd;
          b.exhaustCandidateAt = iso();
          logger.info('[CRAWLER] backfill exhaustion candidate — will confirm on a later run', { siteId: st.siteId, page: seenEnd });
        }
      } else if (clearEnd) {
        clearExhaustion(ledger);
      }
      ledger.recent.pagePool = writeVisited(visited, cursor);
      b.updatedAt = iso();
      return persist(st);
    };

    while (remaining.length > 0) {
      const page = nextPage(remaining, history, rng, now());
      history = { prev: page, prev2: history.prev };
      remaining = remaining.filter((p) => p !== page);
      fetched++;
      st.summary.pagePicks!.push(page);
      const out = await fetchPage(st, page, 'backfill');
      if (out.kind !== 'page') return out.refused ? noteRefusedPage(st, page, lowestUnvisited(start, visited)) : undefined;
      if (b.refused?.page === page) delete b.refused; // saved by the commit below
      st.summary.pagesFetched++;
      st.summary.backfillPages++;
      const { allAttempted } = await processPage(st, out.items, 'backfill');
      const exhaustionSignal = out.items.length === 0 || !out.hasMore;
      if (exhaustionSignal && !allAttempted) {
        // Cut short: its unattempted ids say nothing about the end. It stays unvisited for the next run.
        logger.info('[CRAWLER] backfill page cut short — exhaustion not recorded', { siteId: st.siteId, page });
        await commit();
        return;
      }
      if (exhaustionSignal) {
        seenEnd = page;
        bound = page;
        remaining = remaining.filter((p) => p < page);
      } else {
        if (page === bound) {
          // A real page at the end: the catalog grew. Walk on as the sequential pass would.
          bound = undefined;
          priorExhausted = false;
          priorCandidate = undefined;
          clearEnd = true;
          if (allAttempted) visited.set(page, now());
          // Every page fetched so far was fully attempted (a cut-short page ends the pass), so it is visited.
          remaining = passPageSet(start, poolLookahead - fetched, visited);
        } else if (allAttempted) {
          visited.set(page, now());
        }
      }
      if (!(await commit())) return;
      if (!allAttempted) return;
    }
  };

  /**
   * SEED PHASE (CRAWLER_MODE=seed) — a slow, bounded poll of the pages a store DECLARES.
   *
   * Two steps, and no walk in either: ask the engine which seed lists the store declares
   * (GET /catalog?store=&seeds=1 — pure, it fetches no store), then fetch each declared list in
   * DECLARED order (GET /catalog?store=&seed=<listId>) and enqueue the ids the ledger has never
   * seen. There is no cursor and no paging because a seed list is ONE page by construction: the
   * cost of the whole phase is (1 + the number of declared lists) catalog GETs plus at most the
   * store's enqueue cap in ingest POSTs, and that is knowable before the pass starts.
   *
   * Everything else is the crawler's existing machinery, unchanged: the same durable ledger for
   * dedup (a seed list re-shows the same items for weeks — the ledger is what stops the poll from
   * re-POSTing them), the same per-store enqueue cap, the same global budget and the same request
   * gate for spacing and concurrency. A seed pass never re-observes a known id however old the
   * ledger entry is: re-observation is the RECENT phase's job, and folding it in here would turn a
   * bounded poll into a periodic re-collection of a whole shelf.
   *
   * The store STOPS at the first list that challenges, cools, or answers a 4xx, and the summary
   * records the REAL reason — a sick scraper is `failed`, only a spent budget is `budget`. A seed
   * pass is a handful of requests against a store being treated gently; pushing on to the next list
   * after a challenge is exactly the behaviour that burns the egress IP's reputation for every other
   * store sharing it. Once the store's cap is spent the remaining lists are not fetched at all
   * (`cap`): a request guaranteed to enqueue nothing is the one this axis must not make.
   *
   * PACING is this phase's own, because the engine has none to lend: a store's declared rateLimit
   * governs the ingest queue's dispatch, NOT a /catalog fetch. config.seedSpacingMs therefore spaces
   * one store's consecutive seed fetches, independently of the gate's global dispatch spacing.
   */
  const seedPhase = async (st: StoreState): Promise<void> => {
    if (!st.ledger || st.stopped) return;
    const found = await fetchCatalogAs(st, seedsUrl(st.siteId), { seeds: 1 }, 'seed', {
      label: 'a seed-list declaration',
      parse: (body) => {
        if (!Array.isArray(body.seedLists)) return undefined;
        // UNTRUSTED: an entry without a usable id names no list this axis could ask for. A repeat is
        // dropped TWICE OVER — by id, and by url — because polling one page twice in a run is the one
        // thing a declared, bounded poll must never do, and two ids pointing at one url is an
        // authoring slip that would otherwise cost a real store a wholly redundant fetch every pass.
        // First occurrence wins and declared order is kept; the losing ids are CREDITED as aliases,
        // never silently dropped, so the summary still accounts for every id the store declared.
        const lists: SeedListTarget[] = [];
        const byId = new Set<string>();
        const byUrl = new Map<string, SeedListTarget>();
        for (const entry of body.seedLists) {
          if (!isPlainObject(entry) || typeof entry.id !== 'string' || entry.id.length === 0) continue;
          if (byId.has(entry.id)) continue;
          byId.add(entry.id);
          const url = typeof entry.url === 'string' && entry.url.length > 0 ? entry.url : undefined;
          // An entry with no url cannot be url-deduped; it is still addressable by id, so it polls.
          const twin = url !== undefined ? byUrl.get(url) : undefined;
          if (twin) {
            twin.aliases.push(entry.id);
            logger.warn('[CRAWLER] two declared seed lists share the same url — polled once, both ids credited', {
              siteId: st.siteId,
              polled: twin.id,
              alias: entry.id,
            });
            continue;
          }
          const target: SeedListTarget = { id: entry.id, aliases: [] };
          lists.push(target);
          if (url !== undefined) byUrl.set(url, target);
        }
        return lists;
      },
    });
    if (found.kind !== 'ok') {
      st.summary.seedStopped = found.reason;
      return;
    }

    let first = true;
    for (const list of found.value) {
      // The store's enqueue cap is already spent: every remaining list would be fetched only to
      // discover it may POST nothing. On the axis whose justification is a knowable cost, a fetch
      // guaranteed to yield zero is exactly the request not to make.
      if (st.capReached) {
        st.summary.seedStopped = 'cap';
        return;
      }
      // PER-STORE SEED FLOOR. The engine applies no per-host delay on this lane (a store's declared
      // rateLimit governs the ingest queue, not the catalog/seed fetch), so without this wait a
      // store's whole declared set leaves back to back. Not applied before the FIRST list: there is
      // nothing yet to be spaced from.
      if (!first && config.seedSpacingMs > 0) await sleep(config.seedSpacingMs);
      first = false;

      const out = await fetchCatalog(st, seedUrl(st.siteId, list.id), { seed: list.id }, 'seed');
      if (out.kind !== 'page') {
        st.summary.seedStopped = out.reason;
        return;
      }
      // The per-list numbers are DELTAS of the store's own counters: one list's yield is what the
      // operator reads to decide whether that list still earns its cadence.
      const before = { discovered: st.summary.discovered, known: st.summary.known, enqueued: st.summary.enqueued };
      const { stopReason } = await processPage(st, out.items, 'seed');
      st.summary.seedLists.push({
        listId: list.id,
        discovered: st.summary.discovered - before.discovered,
        known: st.summary.known - before.known,
        enqueued: st.summary.enqueued - before.enqueued,
        ...(list.aliases.length > 0 ? { alsoDeclaredAs: list.aliases } : {}),
      });
      // Saved after EVERY list, like the listing axis saves after every page: a pass killed between
      // two lists must not re-POST what the first one already enqueued.
      if (!(await persist(st))) {
        st.summary.seedStopped = 'failed';
        return;
      }
      // The POST loop stopped the store: report WHY it stopped, not what the next iteration would
      // have guessed. A sick scraper and a spent budget are different operator problems.
      if (stopReason) {
        st.summary.seedStopped = stopReason;
        return;
      }
    }
  };

  /**
   * The highest positive-integer itemId in the ledger, IGNORING entries the gap sweep wrote: a swept id
   * was synthesized from the byId template, and /ingest/scrape accepts one whether or not the item
   * exists, so trusting it would let a declared band become the frontier.
   */
  const highestNumericId = (ledger: Ledger): number | undefined => {
    let best: number | undefined;
    for (const [id, entry] of Object.entries(ledger.enqueued)) {
      if (entry?.sweptFrom !== undefined) continue;
      if (!/^\d+$/.test(id)) continue;
      const n = Number(id);
      if (!Number.isSafeInteger(n) || n < 1) continue;
      if (best === undefined || n > best) best = n;
    }
    return best;
  };

  /**
   * ID-RANGE BACKFILL — walk the store's sequential id space DOWNWARD, one bounded window per run.
   *
   * The window comes from GET /catalog?range=1&from=&count=, which SYNTHESIZES {itemId, collectUrl}
   * from the store's byId template (no upstream fetch), so every id flows through exactly the same
   * ledger dedup, enqueue cap and global budget as a listing item — the crawler's semantics are
   * untouched, only the source of the ids differs.
   *
   * The cursor moves down by the number of ids HANDLED (POSTed, skipped as known, or deterministically
   * rejected), never by the window size: an id the cap or the budget cut off is left above the cursor
   * and picked up next run, so nothing is stranded and nothing is ever re-walked. A window that
   * /ingest/scrape rejected ENTIRELY moves the cursor not at all — that is the store's ruleset
   * missing, not this id band's fault, and the band would otherwise be spent collecting nothing. Ids in the window
   * that do not exist at the store are EXPECTED — the ingest fetch answers 404 and the miss is
   * recorded there; the crawler cannot see it and does not pretend to.
   */
  /** A DEEP copy: `gaps` is an array of objects, so the spread the descent used alone would share it. */
  const cloneRange = (range: LedgerRange): LedgerRange => JSON.parse(JSON.stringify(range)) as LedgerRange;

  /**
   * The bands still to sweep, OLDEST FIRST — the order Ross asked for, and the order that keeps a
   * band the re-anchor recorded weeks ago from sitting behind every band recorded since. Ties break
   * on the low id, because a run that adopts two operator bands stamps both with the same instant.
   */
  const openBands = (range: LedgerRange): LedgerGapBand[] =>
    (range.gaps ?? [])
      .filter((b) => b.closedAt === undefined && b.next <= b.to)
      .sort((a, b) => (a.createdAt === b.createdAt ? a.from - b.from : a.createdAt < b.createdAt ? -1 : 1));

  /**
   * DAILY FRONTIER RE-ANCHOR (D5, Ross 2026-09-18) — the answer to "the descent walks away from a
   * frontier the store keeps growing past".
   *
   * The descent starts at a frontier and walks DOWN, so every id the store adds afterwards is above
   * everything it will ever reach. The only thing watching that end of the id space is the Latest
   * Additions tap: ONE page with no pager, which sees whatever turned over since the last run and
   * nothing else. mfc's frontier has been frozen at 3,765,215 while the cursor walks the 3.72M band.
   *
   * So once per CRAWLER_RANGE_REANCHOR_H the frontier is moved up to the newest id in the ledger that
   * the gap sweep did NOT write (see highestNumericId): above the frontier, that is what a listing (the
   * tap) has shown us. The band between the old frontier and the new one is recorded as a KNOWN GAP for
   * the sweep to fill. The descent's cursor is NOT touched: it is walking a different part of the id
   * space and owns its own progress.
   *
   * A move wider than CRAWLER_RANGE_REANCHOR_MAX_DELTA is refused with a WARN and tried again next run:
   * a jump that size is a bad id, and the band it would record could never be swept.
   *
   * Costs no request: it reads the ledger this pass has already loaded.
   */
  const reanchorFrontier = (st: StoreState, range: LedgerRange): boolean => {
    // A store that has never walked has no frontier to move. The descent seeds one from this very
    // number moments later, and a band recorded now would be the empty band above it.
    if (range.frontier === undefined) return false;
    // An unparseable stamp reads as infinitely old and re-anchors — the self-healing direction: the
    // worst case is one extra band, against a cadence that silently never fires again.
    if (range.reanchoredAt !== undefined && ageMs(range.reanchoredAt) < config.rangeReanchorMs) return false;
    const newest = highestNumericId(st.ledger!);
    if (newest === undefined || newest <= range.frontier) return false;
    const delta = newest - range.frontier;
    if (delta > config.rangeReanchorMaxDelta) {
      // Not stamped: the refusal repeats every run until the ledger or the knob changes.
      logger.warn('[CRAWLER] id-range re-anchor refused: the move exceeds CRAWLER_RANGE_REANCHOR_MAX_DELTA', {
        siteId: st.siteId,
        frontier: range.frontier,
        newest,
        delta,
        maxDelta: config.rangeReanchorMaxDelta,
      });
      st.summary.rangeReanchorRefused = newest;
      return false;
    }
    const band: LedgerGapBand = {
      from: range.frontier + 1,
      to: newest,
      next: range.frontier + 1,
      origin: 'reanchor',
      createdAt: iso(),
    };
    logger.info('[CRAWLER] id-range frontier re-anchored — the band it skipped is now a known gap', {
      siteId: st.siteId,
      previousFrontier: range.frontier,
      frontier: newest,
      band: `${band.from}-${band.to}`,
      width: band.to - band.from + 1,
    });
    (range.gaps ??= []).push(band);
    range.frontier = newest;
    range.reanchoredAt = iso();
    st.summary.rangeReanchoredTo = newest;
    return true;
  };

  /**
   * Adopt this store's `CRAWLER_RANGE_GAPS` declarations — "several ids or cluster ranges to track" —
   * as bands of its own, once. A band is matched on its endpoints against EVERY band the store has,
   * OPEN OR CLOSED: a declaration left in the manifest after its band was filled would otherwise
   * re-open it on every run, and the sweep would spend its budget re-walking ids it already has.
   *
   * A declared band must lie AT OR BELOW the frontier. Above it the re-anchor records bands from ids a
   * listing has shown us; a declared band up there is a typo the sweep would turn into ledger entries
   * for ids nobody has seen. It is refused, with a WARN, on every run that finds it above the frontier.
   */
  const adoptOperatorGaps = (st: StoreState, range: LedgerRange): boolean => {
    let added = false;
    for (const decl of config.rangeGaps[st.siteId] ?? []) {
      if ((range.gaps ?? []).some((b) => b.from === decl.from && b.to === decl.to)) continue;
      if (range.frontier === undefined || decl.to > range.frontier) {
        logger.warn('[CRAWLER] CRAWLER_RANGE_GAPS band not adopted: a declared band must lie at or below the id-range frontier', {
          siteId: st.siteId,
          band: `${decl.from}-${decl.to}`,
          frontier: range.frontier ?? null,
        });
        continue;
      }
      (range.gaps ??= []).push({ from: decl.from, to: decl.to, next: decl.from, origin: 'operator', createdAt: iso() });
      added = true;
      logger.info('[CRAWLER] known gap adopted from CRAWLER_RANGE_GAPS', {
        siteId: st.siteId,
        band: `${decl.from}-${decl.to}`,
        width: decl.to - decl.from + 1,
      });
    }
    return added;
  };

  // With the lists step on, the lanes below it (older gaps, descent) post COLD too, so FIFO within
  // COLD keeps the lane order at dispatch; a store without the step posts as it always did.
  const belowListsPriority = (st: StoreState): 'COLD' | undefined => (st.listsBudget.cap > 0 ? 'COLD' : undefined);

  /**
   * KNOWN-GAP SWEEP (D5) — fill the bands the descent will never reach, ASCENDING, oldest band first.
   *
   * SAME URL SHAPE, NO NEW ROUTE. A gap window is the SAME `GET /catalog?range=1&from=&count=` the
   * descent uses, which SYNTHESIZES {itemId, collectUrl} from the store's byId template: the sweep
   * introduces no path mfc's robots.txt has not already allowed, because it introduces no path.
   *
   * WHY THE WINDOW IS REVERSED. The engine serves a DESCENDING run from `from`, and `processPage`
   * hands back how far it got as a PREFIX of what it was given. A band is swept upward, so the prefix
   * has to start at the band's low-water mark: the window is validated as the exact descending run it
   * asked for (anything else would strand ids silently) and then reversed, so `handled` is a prefix
   * from `next` upward and `next += handled` can never skip an id the budget cut off.
   *
   * ITS OWN BUDGET, THE SAME GATE. `CRAWLER_RANGE_GAP_BUDGET` is the ids the sweep may touch per run
   * (default 0 = off) — and therefore also a ceiling on its ingest POSTs, since an id costs at most
   * one. It is SEPARATE from the discovery cap, so the descent cannot starve the sweep nor the sweep
   * the descent. Ids already in the ledger count against it even though they cost no request: without
   * that, a band the tap has largely covered would spend a whole run's GLOBAL budget on window GETs
   * discovering it. Every request still passes the ONE global gate — concurrency, total budget,
   * dispatch spacing — and the store's pacing downstream is untouched.
   */
  const gapSweep = async (st: StoreState, range: LedgerRange, commit: () => Promise<boolean>, origin: LedgerGapOrigin): Promise<void> => {
    // TWO TIERS, one budget: the recent gaps ('reanchor' bands) run before the company lists, the
    // older gaps ('operator' bands) after them. The older tier runs only once the recent tier swept or
    // found nothing, and never overwrites the reason an earlier tier recorded.
    const recentTier = origin === 'reanchor';
    if (!recentTier && st.summary.gapSkipped !== null && st.summary.gapSkipped !== 'no-gap') return;
    const idle = recentTier || st.summary.gapSkipped === 'no-gap';
    const skip = (reason: GapSkipReason): void => {
      if (idle) st.summary.gapSkipped = reason;
    };
    const budget = st.gapBudget;
    if (budget.cap <= 0) return skip('not-configured');
    const tierBands = (): LedgerGapBand[] => openBands(range).filter((b) => b.origin === origin);
    if (tierBands().length === 0) return skip('no-gap');
    // A cooling host, a sick scraper or a failed save stopped the store: the sweep wants the same
    // egress as everything else, so it waits for the next run like every other lane.
    if (st.stopped) return skip('store-stopped');

    if (config.rangeGapDryRun) {
      // The BACKLOG, and not one request: what the sweep would walk, for an operator arming a store.
      // Printed once for both tiers, in the order they sweep.
      const open = openBands(range);
      const bands = [...open.filter((b) => b.origin === 'reanchor'), ...open.filter((b) => b.origin !== 'reanchor')];
      const shown = bands.slice(0, 20);
      logger.info('[CRAWLER] id-range gap sweep DRY RUN — bands not swept', {
        siteId: st.siteId,
        budget: budget.cap,
        bandsOpen: bands.length,
        idsRemaining: bands.reduce((n, b) => n + (b.to - b.next + 1), 0),
        bands: shown.map((b) => ({ band: `${b.from}-${b.to}`, next: b.next, remaining: b.to - b.next + 1, origin: b.origin })),
        ...(bands.length > shown.length ? { truncated: true } : {}),
      });
      return skip('dry-run');
    }

    st.summary.gapBudgetApplied = budget.cap;
    st.summary.gapSkipped = null;

    // Why the sweep stopped EARLY, when it did. Running the budget out or closing the last band is
    // not a skip — it is the lane doing its work — so those leave the reason null.
    let stop: GapSkipReason | null = null;
    while (!st.stopped && budget.spent < budget.cap && st.summary.gapIdsSwept < budget.cap) {
      // Re-read each turn: the band just swept may have closed, and the next one is then the oldest.
      const band = tierBands()[0];
      if (band === undefined) break;
      // Bounded three ways: the engine's window ceiling, what is left of THIS band, and what is left
      // of the run's own allowance — so a generous CRAWLER_RANGE_IDS_PER_RUN cannot overshoot the
      // pacing budget the residential lane was sized for.
      const count = Math.min(config.rangeIdsPerRun, band.to - band.next + 1, budget.cap - st.summary.gapIdsSwept);
      const from = band.next + count - 1;
      const where = { from, count, band: `${band.from}-${band.to}` };
      const out = await fetchCatalog(st, rangeUrl(st.siteId, from, count), where, 'gap');
      if (out.kind !== 'page') {
        stop = out.reason;
        break;
      }
      // The sweep advances by POSITION, so the window must be EXACTLY the descending run it asked
      // for — full length included. A short window (unlike the descent's, which may bottom out at id
      // 1) would leave the band's lowest ids out of the slice entirely, and advancing over what came
      // back would strand them for good.
      const exact = out.items.length === count && out.items.every((it, i) => it.itemId === String(from - i));
      if (!exact) {
        st.summary.errors++;
        logger.warn('[CRAWLER] gap window is not the requested descending run — band cursor kept', {
          siteId: st.siteId,
          ...where,
          received: out.items.length,
          firstId: out.items[0]?.itemId,
        });
        // E11 — walking this would silently strand the band's lowest ids, so the sweep stops here.
        emitFailure({
          site: st.siteId,
          target: listingTarget(st.siteId, 'gap', where),
          kind: 'listing',
          origin: 'crawler',
          reasonClass: 'ruleset',
          message: `gap window is not the requested descending run from ${from} (received ${out.items.length}, first ${out.items[0]?.itemId ?? 'none'})`,
        });
        stop = 'window-malformed';
        break;
      }
      const { handled, rejected, stopReason } = await processPage(st, [...out.items].reverse(), 'gap', {
        budget,
        sweptFrom: band.origin,
        priority: recentTier ? undefined : belowListsPriority(st),
      });
      if (handled === 0) {
        // Not one id got through, so nothing durable changes. Only the GLOBAL gate can do this: the
        // window was sized to what this lane's own budget still allowed, which makes its first id one
        // the sweep was entitled to spend.
        logger.info('[CRAWLER] gap window yielded no walkable id — band cursor kept', { siteId: st.siteId, ...where });
        stop = stopReason ?? 'budget';
        break;
      }
      if (rejected > 0 && rejected === handled) {
        // Every id the window offered was deterministically refused (4xx — typically an engine /
        // ruleset skew on the store's byId url). That is a property of the STORE, not of this band:
        // sweeping past them would spend the band collecting nothing. A window that also held known
        // ids is not this case: it advances, and each refusal keeps its own E10 row.
        logger.warn('[CRAWLER] gap window entirely rejected by ingest — band cursor kept', { siteId: st.siteId, ...where, rejected });
        emitFailure({
          site: st.siteId,
          target: listingTarget(st.siteId, 'gap', where),
          kind: 'listing',
          origin: 'crawler',
          reasonClass: 'ruleset',
          message: `every id in the gap window from ${from} was refused by /ingest/scrape (${rejected} rejected)`,
        });
        stop = 'window-rejected';
        break;
      }
      // Credited only now, and deliberately NOT like `rangeWalked`: `gapIdsSwept` is ids the band
      // cursor MOVED over. A window the store refused entirely moves nothing, and counting it here
      // would report progress against a backlog that did not shrink.
      st.summary.gapIdsSwept += handled;
      band.next += handled;
      band.updatedAt = iso();
      if (band.next > band.to) {
        band.closedAt = iso();
        logger.info('[CRAWLER] known gap band closed — every id swept', {
          siteId: st.siteId,
          band: `${band.from}-${band.to}`,
          origin: band.origin,
          width: band.to - band.from + 1,
        });
      }
      // Saved after EVERY window, like the descent: a pod killed between two windows must not re-walk
      // a band it already swept.
      if (!(await commit())) {
        stop = 'failed';
        break;
      }
      if (stopReason) {
        stop = stopReason;
        break;
      }
    }
    if (stop) st.summary.gapSkipped = stop;
  };

  const descentPhase = async (st: StoreState, range: LedgerRange, commit: () => Promise<boolean>): Promise<void> => {
    const skip = (reason: RangeSkipReason): void => {
      st.summary.rangeSkipped = reason;
    };
    // CRAWLER_RANGE_DESCENT_CAPS=<store>:0 turns this store's descent OFF (Ross QB-2, 2026-10-04: no
    // blind id walking). Checked FIRST, before any ledger, cursor, frontier or seed work, so the
    // phase writes nothing at all: a fresh ledger does not even get its frontier initialised.
    const descentCap: number | undefined = descentCaps[st.siteId];
    if (descentCap === 0) return skip('descent-cap');
    // A lane above it (a gap sweep, the lists step) stopped the store: same store, same egress.
    if (st.stopped) return skip('store-stopped');
    // The walk shares the store's enqueue cap and runs LAST, so a listing that spends the whole cap
    // starves it — reported, because it otherwise reads exactly like a store that never walks. The
    // GAP SWEEP is NOT held back by this: it spends its own budget.
    if (st.capReached) return skip('cap');

    const ledger = st.ledger!;
    const seed = config.rangeFrontiers[st.siteId];
    let cursor = range.cursor;
    if (cursor === null) {
      const frontier = highestNumericId(ledger) ?? seed;
      if (frontier === undefined) {
        logger.warn('[CRAWLER] id-range walk skipped — no frontier (empty ledger and no CRAWLER_RANGE_FRONTIER_<SITEID>)', { siteId: st.siteId });
        return skip('no-frontier');
      }
      cursor = frontier;
      range.frontier = frontier;
      if (seed !== undefined) range.seed = seed;
    } else if (seed !== undefined && range.seed !== seed) {
      // The operator CHANGED the seed. Once a cursor exists the env var is otherwise dead config, so
      // a wrong seed could only be corrected by editing the ledger on the PVC by hand — and a walk
      // that has reached the floor could never re-enter an id space that has since grown. A changed
      // seed therefore restarts the walk at the new top; ids already in the ledger cost no POST.
      logger.warn('[CRAWLER] id-range walk re-seeded — CRAWLER_RANGE_FRONTIER_<SITEID> changed', {
        siteId: st.siteId,
        previousSeed: range.seed,
        seed,
        previousCursor: cursor,
      });
      cursor = seed;
      range.frontier = seed;
      range.seed = seed;
    }
    if (cursor < 1) {
      logger.info('[CRAWLER] id-range walk complete — the id floor was reached', { siteId: st.siteId, frontier: range.frontier });
      return skip('floor');
    }

    // A descent cap only ever LOWERS the window; a store without one keeps CRAWLER_RANGE_IDS_PER_RUN.
    const count = Math.min(descentCap ?? config.rangeIdsPerRun, config.rangeIdsPerRun, cursor);
    const out = await fetchCatalog(st, rangeUrl(st.siteId, cursor, count), { from: cursor, count }, 'range');
    if (out.kind !== 'page') return skip(out.reason);
    st.summary.rangeSkipped = null;
    // The cursor moves by POSITION in this window, so the window must BE the descending run that was
    // asked for: ids `cursor, cursor-1, …`. A shorter one is fine (the engine clamps its window, and
    // the walk bottoms out at id 1); a reordered / gapped / short-of-the-top one is a malformed body,
    // and walking it would silently strand whichever ids it left out. Refuse it before POSTing.
    const contiguous = out.items.length > 0 && out.items.every((it, i) => it.itemId === String(cursor - i));
    if (!contiguous) {
      st.summary.errors++;
      logger.warn('[CRAWLER] id-range window is not the requested descending run — cursor kept', {
        siteId: st.siteId,
        from: cursor,
        count,
        received: out.items.length,
        firstId: out.items[0]?.itemId,
      });
      // E11 — the engine served a window that is not the requested descending run. Walking it would
      // silently strand ids, so the walk stops here and the ledger records WHY.
      emitFailure({
        site: st.siteId,
        target: listingTarget(st.siteId, 'range', { from: cursor, count }),
        kind: 'listing',
        origin: 'crawler',
        reasonClass: 'ruleset',
        message: `id-range window is not the requested descending run from ${cursor} (received ${out.items.length}, first ${out.items[0]?.itemId ?? 'none'})`,
      });
      return skip('window-malformed');
    }
    const { handled, rejected } = await processPage(st, out.items, 'range', { priority: belowListsPriority(st) });
    st.summary.rangeWalked += handled;
    if (handled === 0) {
      // Not one id got through (the cap ran out on the window's very first id, or the budget did):
      // nothing durable changes, and the reason is worth reporting rather than reading as a walk.
      logger.info('[CRAWLER] id-range window yielded no walkable id — cursor kept', { siteId: st.siteId, from: cursor });
      return skip(st.capReached ? 'cap' : 'budget');
    }
    if (rejected > 0 && rejected === handled) {
      // Every id the window offered was deterministically refused by /ingest/scrape (4xx — typically
      // no ruleset matches the store's byId url, i.e. an engine/ruleset skew). That is a property of
      // the STORE, not of these ids: walking past them would spend the id space collecting nothing
      // and they are never re-walked. Keep the cursor and let the error count say so.
      logger.warn('[CRAWLER] id-range window entirely rejected by ingest — cursor kept', { siteId: st.siteId, from: cursor, rejected });
      // E11 — every id in the window was deterministically refused: a property of the STORE (an
      // engine/ruleset skew), not of these ids. This row names the WINDOW and the kept cursor; it
      // ACCOMPANIES the per-id E10 rows postOne already wrote (it does not replace them), because a
      // partly-rejected window still needs its individual ids on record.
      emitFailure({
        site: st.siteId,
        target: listingTarget(st.siteId, 'range', { from: cursor, count }),
        kind: 'listing',
        origin: 'crawler',
        reasonClass: 'ruleset',
        message: `every id in the window from ${cursor} was refused by /ingest/scrape (${rejected} rejected)`,
      });
      return skip('window-rejected');
    }
    range.cursor = Math.max(0, cursor - handled);
    range.updatedAt = iso();
    await commit();
  };

  // --- rotating company lists -----------------------------------------------------------------

  /** One declared rotating list, as GET /catalog/rotating reports it. */
  interface RotatingDecl {
    id: string;
    group: string;
    order: number;
  }

  /** How one list fetch ended, for the group's booking. */
  type ListFetch =
    | { kind: 'ok'; items: CatalogItem[] }
    | { kind: 'deterministic' | 'transient'; reason: string; blocked: boolean }
    | { kind: 'cooldown' }
    | { kind: 'budget' };

  const rotatingUrl = (siteId: string, listId?: string): string =>
    `${config.scraperServiceUrl}/catalog/rotating?store=${encodeURIComponent(siteId)}${listId === undefined ? '' : `&list=${encodeURIComponent(listId)}`}`;

  /** One GET through the gate, reported raw: the lists step reads statuses its own way. */
  const listsGet = async (
    url: string,
  ): Promise<{ kind: 'budget' } | { kind: 'error'; error: unknown } | { kind: 'res'; status: number; ok: boolean; body: unknown }> => {
    let r: GateResult<HttpResponseLike>;
    try {
      r = await gate.run(() => httpGet(deps.fetch, url, config.requestTimeoutMs));
    } catch (error) {
      return { kind: 'error', error };
    }
    if (r.status === 'budget-exhausted') {
      budgetExhausted = true;
      return { kind: 'budget' };
    }
    const body: unknown = await r.value.json().catch(() => undefined);
    return { kind: 'res', status: r.value.status, ok: r.value.ok, body };
  };

  /** The failure-ledger class for a failed list, from what the engine said about it. */
  const listReasonClass = (kind: 'deterministic' | 'transient', reason: string, upstream: number | undefined): FetchFailureReport['reasonClass'] => {
    if (reason === 'challenge page') return 'challenge';
    if (upstream !== undefined) {
      const byStatus: Record<number, FetchFailureReport['reasonClass']> = { 403: 'http_403', 404: 'gone_404', 410: 'gone_410', 429: 'http_429' };
      return byStatus[upstream] ?? (upstream >= 500 ? 'http_5xx' : 'other');
    }
    if (kind === 'deterministic') return 'parse';
    return /timed? ?out|timeout/i.test(reason) ? 'timeout' : 'network';
  };

  /** Fetch ONE rotating list and classify the answer. Every failure writes one ledger row. */
  const fetchRotatingList = async (st: StoreState, listId: string): Promise<ListFetch> => {
    const r = await listsGet(rotatingUrl(st.siteId, listId));
    const failed = (kind: 'deterministic' | 'transient', reason: string, blocked: boolean, reasonClass: FetchFailureReport['reasonClass'], httpStatus?: number): ListFetch => {
      st.summary.errors++;
      if (st.obs && reasonClass === 'challenge') st.obs.challenges++;
      logger.warn('[CRAWLER] rotating list failed', { siteId: st.siteId, list: listId, failure: kind, reason });
      emitFailure({
        site: st.siteId,
        target: listingTarget(st.siteId, 'lists', { list: listId }),
        kind: 'listing',
        origin: 'crawler',
        reasonClass,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        message: reason,
      });
      return { kind, reason, blocked };
    };
    if (r.kind === 'budget') return { kind: 'budget' };
    if (r.kind === 'error') {
      const timeout = classifyFetchFailure({ error: r.error }).reasonClass === 'timeout';
      return failed('transient', errMsg(r.error), false, timeout ? 'timeout' : 'network');
    }
    const body = isPlainObject(r.body) ? r.body : {};
    if (r.ok) {
      if (!Array.isArray(body.items)) return failed('deterministic', 'catalog answered 200 with a body that is not a list', false, 'parse');
      return { kind: 'ok', items: sanitizeItems(body.items) };
    }
    if (r.status === 503 && body.error === 'cooldown') {
      st.summary.skipped++;
      if (st.obs) st.obs.cooldowns++;
      logger.warn('[CRAWLER] rotating list host cooling — store left alone this run', { siteId: st.siteId, list: listId });
      return { kind: 'cooldown' };
    }
    if (r.status === 502 && (body.failure === 'deterministic' || body.failure === 'transient')) {
      const reason = typeof body.reason === 'string' ? body.reason : 'catalog failed';
      const upstream = typeof body.upstreamStatus === 'number' ? body.upstreamStatus : undefined;
      return failed(body.failure, reason, body.blocked === true, listReasonClass(body.failure, reason, upstream), upstream);
    }
    // An engine answer without a failure class: its own 4xx is deterministic, anything else a sick scraper.
    if (r.status >= 400 && r.status < 500) return failed('deterministic', `rotating list GET answered ${r.status}`, false, 'other');
    return failed('transient', `rotating list GET answered ${r.status}`, false, 'http_5xx');
  };

  /** Minutes after UTC midnight inside the window (start inclusive, end exclusive, wrapping midnight). */
  const inWindow = (w: { startMin: number; endMin: number }, atMs: number): boolean => {
    const m = Math.floor((((atMs % 86_400_000) + 86_400_000) % 86_400_000) / 60_000);
    return w.startMin < w.endMin ? m >= w.startMin && m < w.endMin : m >= w.startMin || m < w.endMin;
  };

  /** The instant the window holding `atMs` closes: a blocked answer pauses the lists for the rest of tonight only. */
  const windowEndMs = (w: { startMin: number; endMin: number }, atMs: number): number => {
    const midnight = atMs - (((atMs % 86_400_000) + 86_400_000) % 86_400_000);
    const end = midnight + w.endMin * 60_000;
    return w.startMin > w.endMin && atMs - midnight >= w.startMin * 60_000 ? end + 86_400_000 : end;
  };

  /** The instant the window holding `atMs` opened, mirroring windowEndMs: a window that wraps opened the day before. */
  const windowStartMs = (w: { startMin: number; endMin: number }, atMs: number): number => {
    const midnight = atMs - (((atMs % 86_400_000) + 86_400_000) % 86_400_000);
    const start = midnight + w.startMin * 60_000;
    return w.startMin > w.endMin && atMs - midnight < w.endMin * 60_000 ? start - 86_400_000 : start;
  };

  /** A transient failure is retried on the next pass, at most this many times before the slot is spent. */
  const MAX_LIST_RETRIES = 3;
  /** Consecutive blocked passes before a group's slot is spent, so one refused list cannot freeze the rotation. */
  const BLOCKED_STRIKES_TO_SPEND = 3;

  /**
   * ROTATE: fetch at most ONE due group and queue its new ids. Returns why no group was fetched, or
   * null when one was. The group's booking lands in `state`; the caller persists it before draining.
   */
  const rotate = async (st: StoreState, state: ListsState): Promise<ListsSkipReason | null> => {
    const window = config.listsWindow ?? null;
    if (!window) return 'window-off';
    const passAt = now();
    if (!inWindow(window, passAt)) return 'outside-window';
    if (state.pausedUntil !== undefined) {
      if (ageMs(state.pausedUntil) < 0) return 'paused';
      delete state.pausedUntil;
    }

    const found = await listsGet(rotatingUrl(st.siteId));
    if (found.kind === 'budget') {
      st.stopped = true;
      return 'budget';
    }
    if (found.kind === 'error') {
      st.summary.errors++;
      st.stopped = true;
      logger.warn('[CRAWLER] rotating-list declaration errored — store stopped', { siteId: st.siteId, error: errMsg(found.error) });
      return 'failed';
    }
    // 404: an engine that predates the route. 422: the store declares no rotating lists. Neither
    // costs the store anything, so the lanes below still run.
    if (found.status === 404 || found.status === 422) return 'unsupported';
    const raw = isPlainObject(found.body) ? found.body.rotatingSeedLists : undefined;
    if (!found.ok || !Array.isArray(raw)) {
      st.summary.errors++;
      logger.warn('[CRAWLER] rotating-list declaration unusable', { siteId: st.siteId, status: found.status });
      if (!found.ok) st.stopped = true;
      return 'failed';
    }

    // A group's `order` is the lowest any of its lists declares.
    const groups = new Map<string, { order: number; index: number; lists: string[] }>();
    const ids = new Set<string>();
    for (const entry of raw) {
      if (!isPlainObject(entry)) continue;
      const { id, group, order } = entry as Partial<RotatingDecl>;
      // The catalog route's own rule: a name it would never serve is never fetched nor made a state key.
      if (!isSafeRotatingName(id) || !isSafeRotatingName(group)) continue;
      if (typeof order !== 'number' || !Number.isFinite(order) || ids.has(id)) continue;
      ids.add(id);
      const g = groups.get(group);
      if (g) {
        g.lists.push(id);
        g.order = Math.min(g.order, order);
      } else groups.set(group, { order, index: groups.size, lists: [id] });
    }
    // Least recently attempted first (never = first; `order`, then declaration, break ties): with fewer
    // slots per interval than groups the cycle stretches instead of starving the tail.
    const interval = config.listsIntervalMs ?? 160 * 60 * 60 * 1000;
    // Own keys only: a group named like an Object.prototype member must not read the builtin.
    const groupState = (name: string): ListsGroupState | undefined =>
      Object.hasOwn(state.groups, name) ? state.groups[name] : undefined;
    const lastMs = (name: string): number => {
      const at = groupState(name)?.lastAttemptAt;
      return at === undefined ? Number.NEGATIVE_INFINITY : Date.parse(at);
    };
    const due = [...groups.entries()]
      .filter(([name]) => {
        const at = groupState(name)?.lastAttemptAt;
        return at === undefined || ageMs(at) >= interval;
      })
      .sort(([na, a], [nb, b]) => lastMs(na) - lastMs(nb) || a.order - b.order || a.index - b.index)[0];
    if (!due) return 'none-due';
    const [group, { lists }] = due;
    st.summary.listsGroup = group;

    // An open attempt resumes where it stopped: a list that already answered is not asked again.
    const prior = groupState(group);
    const answered: Record<string, 'ok' | 'failed'> = {};
    for (const id of lists) {
      if (prior?.answered && Object.hasOwn(prior.answered, id)) answered[id] = prior.answered[id];
    }
    const at = iso();
    const union = new Map<string, CatalogItem>();
    let fetched = 0;
    let failed = 0;
    let reason: string | undefined;
    let stop: 'transient' | 'blocked' | 'cooldown' | 'budget' | undefined;
    // PASS-STRATEGY: how each list ended THIS pass (a list not in here was not fetched).
    const thisPass = new Map<string, { status: 'ok' | 'failed'; ids: number }>();
    for (const [i, listId] of lists.filter((id) => !Object.hasOwn(answered, id)).entries()) {
      if (i > 0) await sleep(config.listsSpacingMs ?? 10_000);
      st.listFetchIssued = true;
      const out = await fetchRotatingList(st, listId);
      if (out.kind === 'budget' || out.kind === 'cooldown') {
        st.stopped = true;
        stop = out.kind;
        break;
      }
      if (out.kind === 'ok') {
        fetched++;
        answered[listId] = 'ok';
        thisPass.set(listId, { status: 'ok', ids: new Set(out.items.filter((it) => it.collectUrl).map((it) => it.itemId)).size });
        for (const it of out.items) if (it.collectUrl && !union.has(it.itemId)) union.set(it.itemId, it);
        continue;
      }
      failed++;
      thisPass.set(listId, { status: 'failed', ids: 0 });
      reason = out.reason;
      if (out.blocked || out.kind === 'transient') {
        st.stopped = true;
        stop = out.blocked ? 'blocked' : 'transient';
        break;
      }
      answered[listId] = 'failed';
    }
    st.summary.listsFetched = fetched;
    st.summary.listsFailed = failed;
    st.summary.listsIdsSeen = union.size;
    if (st.obs) {
      st.obs.group = group;
      st.obs.perList = lists.map((listId) => ({ listId, domainId: domainIdOf(listId), status: thisPass.get(listId)?.status ?? 'skipped', ids: thisPass.get(listId)?.ids ?? 0 }));
    }

    // Queue what neither the ledger, this run, nor the backlog (another group's copy) already holds.
    const queued = new Set(state.pending.map((p) => p.itemId));
    let fresh = 0;
    for (const it of union.values()) {
      if (st.ledger!.enqueued[it.itemId] || st.attempted.has(it.itemId) || queued.has(it.itemId)) continue;
      state.pending.push({ itemId: it.itemId, collectUrl: it.collectUrl as string, group });
      queued.add(it.itemId);
      fresh++;
    }
    st.summary.listsIdsNew = fresh;
    const interrupted = stop === 'cooldown' || stop === 'budget' ? stop : null;
    // The store answered nothing (a cooling host or a closed gate on the first list): nothing to book.
    if (interrupted && fetched + failed === 0) return interrupted;

    const g: ListsGroupState = prior ?? { lastTriedAt: at, outcome: 'ok', seen: 0, new: 0, enqueued: 0, strikes: 0, retries: 0 };
    const opening = g.answered === undefined;
    if (opening) {
      // A new attempt opens: its counters start from zero.
      g.seen = 0;
      g.new = 0;
      g.enqueued = 0;
    }
    // `seen` counts each id once per attempt, even when its lists answer on different passes.
    const attemptIds = new Set(opening ? [] : (g.seenIds ?? []));
    for (const id of union.keys()) {
      if (attemptIds.has(id)) continue;
      attemptIds.add(id);
      g.seen++;
    }
    g.seenIds = [...attemptIds];
    g.answered = answered;
    g.lastTriedAt = at;
    g.new += fresh;
    if (reason !== undefined) g.reason = reason;
    const spend = (outcome: ListsGroupOutcome): void => {
      g.outcome = outcome;
      g.lastAttemptAt = at;
      g.retries = 0;
      delete g.blockedStrikes;
      delete g.answered;
      delete g.seenIds;
    };
    // Any answer other than a refusal breaks the group's blocked streak and forgets a blocked spend.
    if (stop !== 'blocked') {
      delete g.blockedStrikes;
      delete g.spentBlocked;
    }
    if (stop === 'blocked') {
      // The store refused US, not this list: no list is asked for the rest of tonight, and the slot
      // is spent after BLOCKED_STRIKES_TO_SPEND refusals running — or the first, when the last spend
      // was one too — so a company refused for good costs one night a cycle.
      g.outcome = 'blocked';
      g.strikes++;
      g.blockedStrikes = (g.blockedStrikes ?? 0) + 1;
      state.pausedUntil = new Date(windowEndMs(window, passAt)).toISOString();
      if (g.spentBlocked === true || g.blockedStrikes >= BLOCKED_STRIKES_TO_SPEND) {
        spend('blocked');
        g.spentBlocked = true;
      }
    } else if (stop === 'transient') {
      g.outcome = 'transient';
      g.strikes++;
      g.retries++;
      if (g.retries >= MAX_LIST_RETRIES) spend('transient');
    } else if (interrupted) {
      g.outcome = 'interrupted';
    } else {
      const results = Object.values(answered);
      const ok = results.filter((r) => r === 'ok').length;
      if (ok === results.length) delete g.reason;
      g.strikes = ok === 0 ? g.strikes + 1 : 0;
      spend(ok === 0 ? 'failed' : ok < results.length ? 'partial' : 'ok');
    }
    setListsGroup(state, group, g);
    st.summary.listsOutcome = g.outcome;
    return interrupted;
  };

  const saveLists = async (st: StoreState, state: ListsState): Promise<boolean> => {
    state.updatedAt = iso();
    try {
      await listsStore.save(state);
      return true;
    } catch (error) {
      st.summary.errors++;
      logger.warn('[CRAWLER] lists state save failed — no drain this run', { siteId: st.siteId, error: errMsg(error) });
      return false;
    }
  };

  /**
   * COMPANY LISTS (Ross 2026-09-22/25/26): ROTATE at most one group, persist its booking, then DRAIN the
   * backlog oldest first, COLD. The ledger is saved before the backlog: a crash between them re-offers
   * ids the ledger holds, and the next drain drops them without a request.
   */
  const listsStep = async (st: StoreState, commit: () => Promise<boolean>): Promise<void> => {
    const budget = st.listsBudget;
    if (budget.cap <= 0) return;
    if (st.stopped) {
      st.summary.listsSkipped = 'store-stopped';
      return;
    }
    let loaded: ListsState | 'corrupt';
    try {
      loaded = await listsStore.load(st.siteId);
    } catch (error) {
      st.summary.errors++;
      st.summary.listsSkipped = 'state-failed';
      logger.warn('[CRAWLER] lists state load failed — lists step skipped', { siteId: st.siteId, error: errMsg(error) });
      return;
    }
    if (loaded === 'corrupt') {
      st.summary.errors++;
      st.summary.listsSkipped = 'state-corrupt';
      logger.warn('[CRAWLER] lists state corrupt — lists step refused, file left untouched', { siteId: st.siteId });
      return;
    }
    const state = loaded;
    st.summary.listsDrainApplied = budget.cap;
    // The alternation marker rides this step's own saves; only an in-window pass writes one.
    if (st.alternationMarker) state.alternation = st.alternationMarker;
    // An alternated store's TAP pass, and its pass that started outside the window, ask for no group at all —
    // not even the declaration — so no pass of it fetches the tap and a list. The backlog drains either way.
    if (st.passKind === 'tap') st.summary.listsSkipped = 'alternation-tap';
    else if (st.passKind === 'outside-window') st.summary.listsSkipped = 'outside-window';
    else st.summary.listsSkipped = await rotate(st, state);
    st.summary.listsPending = state.pending.length;
    if (!(await saveLists(st, state))) {
      st.summary.listsDrainStopped = 'failed';
      return;
    }

    const ledger = st.ledger!;
    state.pending = state.pending.filter((p) => !ledger.enqueued[p.itemId] && !st.attempted.has(p.itemId));
    if (st.stopped) st.summary.listsDrainStopped = 'store-stopped';
    else {
      const slice = state.pending.slice(0, Math.max(0, budget.cap - budget.spent));
      const { handled, stopReason } = await processPage(
        st,
        slice.map((p) => ({ itemId: p.itemId, collectUrl: p.collectUrl })),
        'lists',
        { budget, priority: 'COLD' },
      );
      for (const p of slice.slice(0, handled)) {
        const g = Object.hasOwn(state.groups, p.group) ? state.groups[p.group] : undefined;
        if (g && ledger.enqueued[p.itemId]) g.enqueued++;
      }
      state.pending.splice(0, handled);
      if (stopReason) st.summary.listsDrainStopped = stopReason;
      if (!(await commit())) {
        st.summary.listsDrainStopped = 'failed';
        return;
      }
    }
    st.summary.listsPending = state.pending.length;
    await saveLists(st, state);
  };

  /**
   * LISTS ALTERNATION (QB-U21; Ross MS 2026-10-04): decide, once and before the tap, what this pass is for
   * an alternated store. Inside the lists window the first pass of each window is a LISTS pass and the rest
   * alternate off the marker its lists state carries; a pass that started outside the window taps as today.
   * The read is read-only: the lists step saves the marker. An unreadable state turns the store's
   * alternation off for the pass, which then runs exactly as it would without the knob.
   */
  const decideAlternation = async (st: StoreState): Promise<void> => {
    // A store the pass does not run (pulled out, ledger refused) has nothing to alternate.
    if (!alternated.has(st.siteId) || !st.ledger || st.stopped) return;
    const window = config.listsWindow ?? null;
    // PASS-STRATEGY: a tap id already waiting in the lists backlog is not new. Only where this method reads no
    // state itself is the backlog read here, once, silently: no lists step runs there to report a bad read.
    const noteBacklog = async (): Promise<void> => {
      if (!st.obs) return;
      const read = await listsStore.load(st.siteId).catch(() => 'corrupt' as const);
      if (read !== 'corrupt') st.obs.backlog = new Set(read.pending.map((p) => p.itemId));
    };
    // No window = no list is ever fetched: there is nothing to alternate the tap with (listsSkipped says window-off).
    if (!window) return noteBacklog();
    if (!inWindow(window, startedAtMs)) {
      st.passKind = 'outside-window';
      st.summary.alternation = 'outside-window';
      return noteBacklog();
    }
    let loaded: ListsState | 'corrupt';
    try {
      loaded = await listsStore.load(st.siteId);
    } catch (error) {
      logger.warn('[CRAWLER] lists state load failed at pass start — no alternation this pass', { siteId: st.siteId, error: errMsg(error) });
      return;
    }
    if (loaded === 'corrupt') {
      logger.warn('[CRAWLER] lists state corrupt at pass start — no alternation this pass', { siteId: st.siteId });
      return;
    }
    if (st.obs) st.obs.backlog = new Set(loaded.pending.map((p) => p.itemId));
    const windowStart = windowStartMs(window, startedAtMs);
    const ratio = config.listsAlternateRatios?.[st.siteId] ?? { lists: 1, tap: 1 };
    const cycle = ratio.lists + ratio.tap;
    // Read defensively: the marker is not validated on load, and anything malformed counts as absent.
    const m: unknown = loaded.alternation;
    const sameWindow = isPlainObject(m) && typeof m.windowStart === 'string' && Date.parse(m.windowStart) === windowStart;
    // The last in-window step: the marker's own, else its kind (a 1:1 build writes none), else none at all.
    let last = 0;
    if (sameWindow && Number.isSafeInteger(m.step) && (m.step as number) >= 1) last = m.step as number;
    else if (sameWindow && m.lastInWindowKind === 'lists') last = 1;
    else if (sameWindow && m.lastInWindowKind === 'tap') last = ratio.lists + 1;
    // A new window (or no marker) opens the cycle with lists, so every night runs the same sequence
    // (L T L T L T L at 1:1, L L T L L T L at 2:1). A step past a shortened cycle wraps.
    const step = (last % cycle) + 1;
    const kind = step <= ratio.lists ? 'lists' : 'tap';
    st.passKind = kind;
    st.summary.alternation = kind;
    st.summary.alternationRatio = `${ratio.lists}:${ratio.tap}`;
    st.summary.alternationStep = step;
    st.alternationMarker = { lastInWindowKind: kind, windowStart: new Date(windowStart).toISOString(), at: new Date(startedAtMs).toISOString() };
    if (cycle > 2) st.alternationMarker.step = step;
  };

  /**
   * After a LISTS pass's id-range phase: a lists step that issued no list GET (none due, paused, the engine
   * has no rotation, the pass ran past the window) leaves the store's listing unread this pass, so it taps
   * instead. A list GET that was issued — answered or failed — costs this pass's tap.
   */
  const rangeThenFallbackTap = async (st: StoreState): Promise<void> => {
    await rangePhase(st);
    if (st.listFetchIssued || st.stopped) return;
    st.summary.alternation = 'fallback-tap';
    await recentPhase(st);
  };

  /**
   * The store's ID-RANGE axis in Ross's precedence (2026-09-25), below the tap: re-anchor + adopt bands
   * (no requests) → recent gaps ('reanchor') → company lists → older gaps ('operator') → descent. Each
   * lane has its own budget; order decides the GLOBAL budget, and a stop in one lane stops those below.
   */
  const rangePhase = async (st: StoreState): Promise<void> => {
    if (!config.rangeStores.includes(st.siteId)) return;
    const skipBoth = (reason: RangeSkipReason & GapSkipReason): void => {
      st.summary.rangeSkipped = reason;
      st.summary.gapSkipped = reason;
      if (st.listsBudget.cap > 0) st.summary.listsSkipped = 'store-stopped';
    };
    if (!st.ledger) return skipBoth('store-stopped');
    // A 422 on the LISTING axis says nothing about this one — mfc has no byListing yet but a full id
    // space. Any other stop reason (cooldown, budget, a sick scraper, a ledger failure) still holds.
    if (st.stopped && !st.listingUnsupported) return skipBoth('store-stopped');
    st.stopped = false;

    const ledger = st.ledger;
    const range = (ledger.range ??= { cursor: null });
    // The state as the LEDGER holds it, refreshed after every successful save. A save that fails is
    // restored onto it, so the run summary never reports a cursor — or a band — that the next run
    // will not resume from.
    let durable: LedgerRange = cloneRange(range);
    const commit = async (): Promise<boolean> => {
      if (await persist(st)) {
        durable = cloneRange(range);
        return true;
      }
      ledger.range = durable;
      return false;
    };

    // Bookkeeping first, and PERSISTED on its own: a re-anchor that only reached the disk when the
    // descent happened to save would be lost on exactly the runs where the descent does nothing.
    // Re-anchor BEFORE adopting, so a declared band is checked against the freshest frontier.
    const reanchored = reanchorFrontier(st, range);
    const adopted = adoptOperatorGaps(st, range);
    if ((adopted || reanchored) && !(await commit())) return skipBoth('failed');

    await gapSweep(st, range, commit, 'reanchor');
    const listsAt = now();
    await listsStep(st, commit);
    if (st.obs) st.obs.listsStepMs += now() - listsAt;
    await gapSweep(st, range, commit, 'operator');
    await descentPhase(st, range, commit);
  };

  /**
   * RE-OBSERVATION LANE (D4, Ross 2026-09-18) — the answer to "an exhausted store is a store whose
   * prices froze the day it was walked".
   *
   * Discovery asks the store what EXISTS; this lane asks what the things we already know COST NOW. It
   * therefore walks the LEDGER, not the store's pages, and costs no catalog GET at all: each store's
   * N oldest-observed ids are re-driven through the absolute item url the ledger already holds. That
   * url is the store's byId url where the store declares that axis and the listing parser's own item
   * link where it does not — which is the ONLY reason a store with no byId axis (hobby-genki, bbts,
   * gkloot, akimomo, anitoys) can be re-priced by any mechanism we have.
   *
   * SEPARATE BUDGET, SHARED PACING. The lane spends config.storeReobserveCaps / maxReobservePerStore
   * (default 0 — the fleet opts in per store), never the discovery cap, so a store whose discovery cap
   * is spent still re-observes and a store whose re-observe cap is spent still discovers. Every POST
   * still goes through the ONE global gate (concurrency, total request budget, dispatch spacing) and
   * the scraper's per-host pacing, cooldowns and honesty gate downstream are untouched.
   *
   * FAIRNESS. Stores take turns ONE id at a time and the oldest observation goes first within a store,
   * so a global budget that cannot cover every selection is split across the stores rather than spent
   * entirely on whichever one happens to run first.
   *
   * THE LEDGER IS STAMPED ONCE PER STORE at the end of the lane, not per POST: the same trade the
   * id-range axis already makes (a pod killed mid-lane re-drives those ids next run — duplicate POSTs
   * the queue coalesces, never a lost or skipped id), and the reason it matters here is that a big
   * store's ledger is a single large JSON document.
   */
  const reobservePhase = async (): Promise<void> => {
    interface Lane {
      st: StoreState;
      queue: Array<{ itemId: string; collectUrl: string }>;
      next: number;
      changed: boolean;
    }

    const lanes: Lane[] = [];
    for (const st of states) {
      const skip = (reason: ReobserveSkipReason): void => {
        st.summary.reobserveLaneSkipped = reason;
        st.summary.reobserveCapApplied = 0;
      };
      // Reasons in the order that is most useful to read. A store nobody armed says so first, even if
      // something else would also have held it back; after that, config beats circumstance.
      if (st.reobserveCap <= 0) {
        skip('not-configured');
        continue;
      }
      if (st.pulledOut) {
        skip('store-out');
        continue;
      }
      // A store with no ledger is refused everywhere (a corrupt file or a failed load).
      if (!st.ledger) {
        skip('ledger');
        continue;
      }
      // A 422 on the LISTING axis says nothing about this lane — the ledger needs no listing. Any
      // other stop (cooldown, a sick scraper, a spent budget, a ledger failure) still holds: a host
      // that is cooling must be left alone, whichever lane wants it.
      if (st.stopped && !st.listingUnsupported) {
        skip('store-stopped');
        continue;
      }
      st.stopped = false;
      // From here the lane HAS taken the store on: the ceiling it ran under is now a fact.
      st.summary.reobserveCapApplied = st.reobserveCap;
      st.summary.reobserveLaneSkipped = null;

      const ledger = st.ledger;
      const eligible: Array<{ itemId: string; collectUrl: string; age: number }> = [];
      for (const [itemId, entry] of Object.entries(ledger.enqueued)) {
        // Never the same id twice in one run: discovery may already have driven this one.
        if (st.attempted.has(itemId)) continue;
        const collectUrl = entry && typeof entry.collectUrl === 'string' ? entry.collectUrl : '';
        if (!collectUrl) {
          // No url to re-drive. Counted where a missing collect url is already counted, not silently dropped.
          st.summary.uncollectable++;
          continue;
        }
        const age = ageMs(entry.at);
        if (age < config.reobserveMinAgeMs) {
          st.summary.reobserveSkipped++;
          continue;
        }
        // BACKOFF. An id whose last re-observation was deterministically refused keeps its old
        // observation time (nothing was observed), so it would otherwise sit at the head of the
        // oldest-first queue every run and starve the rest of the store behind a url that cannot work.
        // One min-age window of quiet is enough to keep the queue moving and still retry it.
        if (entry.reobserveFailedAt !== undefined && ageMs(entry.reobserveFailedAt) < config.reobserveMinAgeMs) {
          st.summary.reobserveSkipped++;
          continue;
        }
        eligible.push({ itemId, collectUrl, age });
      }
      // Oldest first; ties by itemId — ledger keys are unique, so there is no third case.
      eligible.sort((a, b) => (b.age === a.age ? (a.itemId < b.itemId ? -1 : 1) : b.age - a.age));
      const queue = eligible.slice(0, st.reobserveCap).map(({ itemId, collectUrl }) => ({ itemId, collectUrl }));
      st.summary.reobserveSelected = queue.length;
      logger.info('[CRAWLER] reobserve selection', {
        siteId: st.siteId,
        cap: st.reobserveCap,
        known: Object.keys(ledger.enqueued).length,
        eligible: eligible.length,
        selected: queue.length,
        skipped: st.summary.reobserveSkipped,
        minAgeH: config.reobserveMinAgeMs / 3_600_000,
      });
      if (queue.length > 0) lanes.push({ st, queue, next: 0, changed: false });
    }

    if (lanes.length === 0) return;

    if (config.reobserveDryRun) {
      // The selection, and not one request: what the lane WOULD drive, for an operator arming a store.
      for (const lane of lanes) {
        const shown = lane.queue.slice(0, 50).map((q) => q.itemId);
        logger.info('[CRAWLER] reobserve DRY RUN — selection not enqueued', {
          siteId: lane.st.siteId,
          count: lane.queue.length,
          itemIds: shown,
          ...(lane.queue.length > shown.length ? { truncated: true } : {}),
        });
      }
      return;
    }

    // ROUND-ROBIN: one id per store per turn, until every queue is spent or the run stops.
    let budgetStop = false;
    let progress = true;
    while (progress && !budgetStop) {
      progress = false;
      for (const lane of lanes) {
        const st = lane.st;
        // No cap check here: the queue was SLICED to the store's cap at selection, so the cap is
        // enforced once, in the one place that can also report what it held back.
        if (lane.next >= lane.queue.length || st.stopped) continue;
        const { itemId, collectUrl } = lane.queue[lane.next++];
        progress = true;
        st.attempted.add(itemId);
        const outcome = await postOne(st, collectUrl, itemId);
        const entry = st.ledger!.enqueued[itemId];
        switch (outcome) {
          case 'accepted':
          case 'accepted-dedup':
            // The observation time IS the ledger's ordering key: stamping it sends the id to the back
            // of the oldest-first queue, which is what makes the lane rotate through a catalog.
            entry.at = iso();
            // FIRST WRITER WINS: `via` stays whatever created the entry (absent on a legacy one); this
            // lane records itself only as the last observer. A refusal below observed nothing, so it
            // leaves both alone.
            entry.lastVia = VIA_BY_PHASE.reobserve;
            delete entry.reobserveFailedAt;
            delete entry.reobserveFailures;
            // The lane's landing is the lane's OWN number. `enqueued` and `deduplicated` stay the
            // DISCOVERY phases' counters — `enqueued` is what `capApplied` bounds — while `reobserved`
            // remains what it has always been: re-observations from both mechanisms. A coalesced
            // re-observation still landed, so it counts here and nowhere else.
            st.summary.reobserveLanded++;
            st.summary.reobserved++;
            lane.changed = true;
            break;
          case 'rejected':
            // Deterministic refusal of THIS url (postOne already filed the E10 row). `at` is left
            // alone — nothing was observed — and the refusal is recorded so the backoff can see it.
            entry.reobserveFailedAt = iso();
            entry.reobserveFailures = (entry.reobserveFailures ?? 0) + 1;
            st.summary.errors++;
            st.summary.reobserveFailed++;
            lane.changed = true;
            break;
          case 'transient':
            // OUR scraper is unwell, not this url: count it, stop the store for the run, and record
            // NOTHING durable — backing the id off here would punish it for our own outage.
            st.summary.errors++;
            st.summary.reobserveFailed++;
            st.stopped = true;
            break;
          case 'budget':
            // Not dispatched: undo the bookkeeping and end the lane — the gate is global, so every
            // other store is equally out of budget.
            st.attempted.delete(itemId);
            budgetExhausted = true;
            budgetStop = true;
            break;
        }
        if (budgetStop) break;
      }
    }

    for (const lane of lanes) {
      if (lane.changed) await persist(lane.st);
    }
    logger.info('[CRAWLER] reobserve lane complete', {
      perStore: Object.fromEntries(
        lanes.map((lane) => [
          lane.st.siteId,
          {
            cap: lane.st.reobserveCap,
            selected: lane.st.summary.reobserveSelected,
            // `landed`, not `reobserved`: the latter also carries the recent phase's window, so a lane
            // printing it would claim work it did not do — on exactly the stores where that window
            // fires today (jfigure).
            landed: lane.st.summary.reobserveLanded,
            failed: lane.st.summary.reobserveFailed,
            skipped: lane.st.summary.reobserveSkipped,
          },
        ]),
      ),
      total: lanes.reduce((n, lane) => n + lane.st.summary.reobserveLanded, 0),
    });
  };

  // --- run --------------------------------------------------------------------------------------

  await Promise.all(states.map((st) => loadLedger(st)));

  // `seed` is an EXCLUSIVE mode, not a fourth phase: its justification is the bounded, declared cost
  // of a small set of pages, and running it alongside an unbounded walk would hide that cost inside
  // the walk's. The listing and id-range phases are therefore untouched by it, in both directions.
  if (config.phases.includes('seed')) {
    await Promise.all(states.map((st) => seedPhase(st)));
    const summary = summarize();
    logger.info('[CRAWLER] seed pass complete', summary as unknown as Record<string, unknown>);
    for (const s of summary.stores) {
      logger.info('[CRAWLER] store summary', s as unknown as Record<string, unknown>);
    }
    return summary;
  }

  // LISTS ALTERNATION: each alternated store's pass kind, decided before its tap. No knob, no extra step.
  if (alternated.size > 0) await Promise.all(states.map((st) => decideAlternation(st)));

  // PASS-STRATEGY: when a store's discovery phases ended, for its storePassMs (the range phase, run last by
  // every pass that alternates, sets the final value).
  const settle = async (st: StoreState, work: Promise<void> | undefined): Promise<void> => {
    await work;
    if (st.obs) st.obs.endMs = now();
  };

  // A LISTS pass skips the tap AND the backfill page: both read the Latest Additions listing.
  // A LIST-TURN store runs its own phase in the recent phase's place, and no backfill.
  if (config.phases.includes('recent')) {
    await Promise.all(
      states.map((st) => {
        const plan = listTurnOf(st.siteId);
        return settle(st, st.passKind === 'lists' ? undefined : plan ? listTurnPhase(st, plan) : recentPhase(st));
      }),
    );
  }
  if (config.phases.includes('backfill')) {
    await Promise.all(states.map((st) => settle(st, st.passKind === 'lists' || listTurnOf(st.siteId) ? undefined : backfillPhase(st))));
    // The id-range walk goes LAST of the discovery phases: the newest ids (listing) always outrank the
    // deep id space for the run's budget, and a store may serve this axis while serving no listing at all.
    await Promise.all(states.map((st) => settle(st, st.passKind === 'lists' ? rangeThenFallbackTap(st) : rangePhase(st))));
  }
  // The RE-OBSERVATION lane runs after EVERY discovery phase, on its own per-store budget: discovery's
  // priority over the global request budget is therefore exactly what it was before this lane existed.
  if (config.phases.includes('reobserve')) {
    await reobservePhase();
  }

  const strategyRecords = alternated.size > 0 ? await passStrategyRecords() : [];

  const summary = summarize();
  logger.info('[CRAWLER] pass complete', summary as unknown as Record<string, unknown>);
  for (const s of summary.stores) {
    logger.info('[CRAWLER] store summary', s as unknown as Record<string, unknown>);
  }
  await recordPassStrategies(strategyRecords);
  return summary;

  /**
   * PASS-STRATEGY (QB-U36): read the hostClock block ONCE, then give every alternated store its fields (on its
   * summary) and its record. A failed read costs only the hostClock field.
   */
  async function passStrategyRecords(): Promise<PassStrategyRecord[]> {
    let block: unknown;
    if (deps.readHostClock) {
      try {
        block = await deps.readHostClock();
      } catch (error) {
        logger.warn('[CRAWLER] hostClock read failed — pass-strategy records carry hostClock null', { error: errMsg(error) });
      }
    }
    const records: PassStrategyRecord[] = [];
    for (const st of states) {
      const o = st.obs;
      if (!o) continue;
      const s = st.summary;
      const idsDiscovered = o.tapIds.size + s.listsIdsSeen;
      const idsNew = o.tapNew + s.listsIdsNew;
      const fields: PassStrategyFields = {
        strategy: s.alternation,
        strategyParams: { ratio: s.alternationRatio ?? null, step: s.alternationStep ?? null },
        listsCompanies: o.group === null ? [] : [{ entryId: o.group }],
        listsDomains: [...new Set(o.perList.flatMap((l) => (l.domainId === null ? [] : [l.domainId])))],
        listsPerList: o.perList,
        idsDiscovered,
        idsNew,
        idsDup: idsDiscovered - idsNew,
        challenges: o.challenges,
        cooldowns: o.cooldowns,
        listsStepMs: o.listsStepMs,
        storePassMs: o.endMs - startedAtMs,
        hostClock: st.ledger ? pickHostClock(block, storeHostOf(st.ledger)) : null,
      };
      Object.assign(s, fields);
      records.push({ strategyVersion: PASS_STRATEGY_VERSION, siteId: st.siteId, at: new Date(startedAtMs).toISOString(), ...fields });
    }
    return records;
  }

  /** One single-line `[CRAWLER] pass-strategy {json}` per record, then the ring; a ring failure is a WARN. */
  async function recordPassStrategies(records: PassStrategyRecord[]): Promise<void> {
    for (const rec of records) logger.info(`[CRAWLER] pass-strategy ${JSON.stringify(rec)}`);
    if (!deps.passRing) return;
    for (const rec of records) {
      try {
        const out = await deps.passRing.append(rec.siteId, rec);
        if (out && out.droppedMalformed > 0) {
          logger.warn('[CRAWLER] pass-strategy ring held malformed lines — dropped', { siteId: rec.siteId, droppedMalformed: out.droppedMalformed });
        }
      } catch (error) {
        logger.warn('[CRAWLER] pass-strategy ring append failed — the record is in the log only', { siteId: rec.siteId, error: errMsg(error) });
      }
    }
  }
}
