/**
 * queueStore — the scrape queue's DURABLE backing store.
 *
 * WHY THIS EXISTS
 * The scrape queue (scrapeQueue.ts: hotQueue/warmQueue/coldQueue + pendingItems) lives entirely in
 * the heap. Every restart drops it — a planned repin, a rollout, an OOM kill, a crash, the two-hour
 * browser relaunch going wrong. A rollout on 2026-09-08 lost ~130 in-flight items and every repin
 * drops the crawler's current batch (up to ~500). That is not a DELAY: the crawler advances its
 * backfill cursor AFTER enqueueing, so an item dropped from the queue is a COVERAGE HOLE that
 * nothing ever asks for again.
 *
 * WHAT IT IS
 * One SQLite file (WAL) opened through `node:sqlite`, which is BUILT IN on the Node this engine
 * requires (>= 24.15; the prod image runs 26) — so durability costs no new dependency, no new
 * service, and no new failure domain. `DatabaseSync` is synchronous by design, which is exactly what
 * the queue needs: enqueue/dispatch/complete are synchronous methods on ScrapeQueue and an async
 * store would have turned every one of them into a promise.
 *
 * WHAT IT IS NOT
 * It is not the queue's ordering authority. Priority lanes, per-host pacing, attempt counting and
 * retry classes all stay in scrapeQueue.ts, unchanged. This store only answers "what was in the
 * queue when the process died", so a restart can put it back.
 *
 * NEVER PERSISTED: cookies. `QueueItem.cookies` is documented "ephemeral, never stored", and there
 * is deliberately no column to write one into. Cookie-bearing items are session-bound — their
 * waiting HTTP callers die with the pod — so the queue keeps them memory-only and never calls
 * `put()` for them. Promise resolvers are likewise unpersistable and are not restored.
 *
 * FAIL-SAFE: if the directory is missing, unwritable, or the file is unusable, `createQueueStore`
 * logs ONE warning and returns a no-op store whose `durable` is false. The engine then behaves
 * EXACTLY as it does today (in-memory only). Losing durability must never block ingest, and must
 * never crash the process at boot.
 *
 * STATE MACHINE (`queue_items.state`)
 *   pending  — resident in an in-memory tier, awaiting dispatch
 *   leased   — dispatched to a worker, with an expiry (`lease_until`) so a crash mid-navigation
 *              cannot strand the item forever
 *   parked   — on disk ONLY, not resident. The bounded-working-set overflow: depth above the
 *              in-memory cap becomes a disk number instead of a heap number.
 * A completed / given-up / cancelled item's row is DELETED (the fetch_failure ledger already books
 * terminal failures via the ingest-server; this store is not a history).
 */
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import * as fs from 'fs';
import * as path from 'path';
import { MAX_PAUSE_MS, MAX_SAVED_REFUSALS, normalizeHost } from './challengeCooldown.js';
import { sanitizeForLog } from '../utils/security.js';
import type { QueuePriority, ItemStatus } from './scrapeQueue.js';
import { isQueueLane, type HostLaneRow, type QueueLane } from './queueLane.js';
import type { SavedLatch } from './adaptivePace.js';

/** The default directory — the mount point the fc-infra `scraper-queue` PVC provides. */
export const DEFAULT_QUEUE_DIR = '/var/lib/scraper';
/** The db file name inside that directory. */
export const QUEUE_DB_FILE = 'scrape-queue.db';
/** Env var naming the directory. Absent/empty ⇒ DEFAULT_QUEUE_DIR. */
export const QUEUE_DIR_ENV = 'SCRAPE_QUEUE_DIR';
/** Env naming the queue file's size ceiling in MiB. Absent/invalid ⇒ DEFAULT_QUEUE_MAX_MB. */
export const QUEUE_MAX_MB_ENV = 'SCRAPE_QUEUE_MAX_MB';
/**
 * The default size ceiling for the queue file, in MiB.
 *
 * The PVC is 1Gi and the queue SHARES it with nothing — but the queue must not be the thing that
 * fills the volume it lives on, and a full volume is far worse than a refused write: it takes the
 * WAL down with it. 256 MiB is roughly a million rows at a few hundred bytes each, orders of
 * magnitude beyond any depth this queue will hold, while leaving the volume three quarters free for
 * the WAL and for whatever else the mount ever carries.
 */
export const DEFAULT_QUEUE_MAX_MB = 256;

/** Where a row sits in its lifecycle. See the state machine in the file header. */
export type QueueItemState = 'pending' | 'leased' | 'parked';

/**
 * WHY the store is in the state it is — the single field an operator reads to tell a deliberate
 * configuration from a silent failure. `durable:false` on its own is ambiguous: the intended
 * intermediate state while the engine ships ahead of its PVC looks exactly like a permissions bug.
 *
 *   ok                    — durable and healthy
 *   disabled              — SCRAPE_QUEUE_DIR explicitly blanked or set to `off` (dev / CI)
 *   dir_missing           — the directory does not exist: the PVC is not mounted yet
 *   not_writable          — the directory exists but this uid/gid cannot write it (fsGroup mismatch)
 *   open_failed           — SQLite could not open or create the file, and the retry also failed
 *   open_failed_recovered — the file was unusable, was moved ASIDE (never deleted), and a fresh
 *                           store was opened; readable rows were carried over. STILL DURABLE.
 *   write_failed          — a write failed at runtime (a full disk, a revoked mount). The store
 *                           degrades to in-memory for the rest of the process life and keeps serving.
 *   held                  — the engine came up without every plugin (one was refused or failed to
 *                           load, no store registered, or the bootstrap threw), so the durable file was
 *                           closed at startup without being restored: its rows (and open host
 *                           cooldowns) wait for a start with a whole registry, and this process queues
 *                           in memory (ScrapeQueue.holdQueueStore).
 */
export type QueueStoreReason =
  | 'ok'
  | 'disabled'
  | 'dir_missing'
  | 'not_writable'
  | 'open_failed'
  | 'open_failed_recovered'
  | 'write_failed'
  | 'held';

/**
 * The persistable shape of a QueueItem — deliberately a SUBSET. No cookies (never stored), no
 * resolvers (a promise cannot be written to disk), no waitingUserIds (those callers' connections
 * died with the process that held them).
 */
export interface PersistedQueueItem {
  id: string;
  /** The queue's dedup key: an MFC item id, or the URL itself for trigger-route enqueues. */
  mfcId: string;
  url: string;
  priority: QueuePriority;
  status?: ItemStatus;
  /** Recorded for observability only — a restored item carries no cookies, so it is never HOT-by-session. */
  sessionId?: string;
  /** `QueueItem.retryCount` — how many attempts this item has already spent. */
  attempts: number;
  maxRetries: number;
  /** `QueueItem.queuedAt` (epoch ms). */
  enqueuedAt: number;
  /**
   * When the item entered its DISPATCH CLASS (host + tier; QB-U19), epoch ms: its enqueue, re-stamped by
   * a priority raise, never by a retry or a dedup enqueue. Absent = `enqueuedAt` (the row never changed
   * class, or an older build wrote it and left the column NULL). POOL-SELECT ages R1 and R2 from it.
   */
  classEnteredAt?: number;
  state: QueueItemState;
  /** Epoch ms at which a lease expires. Only meaningful while state === 'leased'. */
  leaseUntil?: number;
  /** The last `ErrorType` this item failed with — enough to explain a restored item's attempt count. */
  lastErrorClass?: string;
  /**
   * The work class the item was enqueued for (QB-U1). Absent = no lane, counted as 'other'. A value
   * on disk this build does not know reads back as absent here and as `unknownLane` (see `laneFromDisk`).
   */
  lane?: QueueLane;
  /**
   * A lane cell this build does not know (a newer build wrote it), as text. It COUNTS as no lane, but
   * the row HAS a lane: the coalesce rule never relabels it and a salvage copy writes it back as text.
   */
  unknownLane?: string;
  /**
   * The W3C traceparent the item is processed under (LG-QUEUE-1): its enqueuer's trace, or the new root trace it was
   * given. Absent = none (a row an older build wrote, or tracing off).
   */
  traceparent?: string;
  /**
   * The run the item was enqueued in (fc-shared currentRunId, LG-RUNID), restored with the traceparent so the item's
   * lines carry its run_id. Absent = none (enqueued outside a run, or a row an older build wrote). Text is carried as
   * read; fc-shared's withTraceparent ignores one that is not a run id.
   */
  runId?: string;
}

/** A persisted per-host challenge cooldown (mirrors challengeCooldown.ts's CooldownEntry). */
export interface PersistedCooldown {
  host: string;
  until: number;
  reason: string;
  openedAt: number;
}

/** What a startup reconciliation found. */
export interface RestoredQueue {
  /** Rows that were resident and undispatched — reload these into the in-memory tiers. */
  pending: PersistedQueueItem[];
  /** Rows dispatched by the dead process whose lease has since expired — re-drive these too. */
  leasedExpired: PersistedQueueItem[];
  /** Unexpired leases left behind. Not reloaded now; `reapExpiredLeases` picks them up later. */
  stillLeased: number;
  /** Rows on disk only. Not lost — paged in as the in-memory working set drains. */
  parked: number;
  /** Cooldowns still open, so a restart does not immediately hammer a cooling host. */
  cooldowns: PersistedCooldown[];
  /** SCRAPE_HOST_PAUSE pauses still open, from their own table. Absent when none. */
  pauses?: PersistedCooldown[];
  /** Hosts that owe one trial send after a stop (ChallengeCooldown.requireTrial). Absent when none. */
  trials?: string[];
  /** Each host's run of plain 429s (ChallengeCooldown.pauseFor429), open pause or not. Absent when none. */
  refusals?: { host: string; count: number }[];
}

export interface QueueCounts {
  pending: number;
  leased: number;
  parked: number;
}

/** What {@link ScrapeQueueStore.pageIn} takes: every parked row unless narrowed. */
export interface PageInOptions {
  /** Leave these hosts' rows parked. */
  skipHosts?: readonly string[];
  /** Only this host's rows. */
  host?: string;
  /** Only rows of these priorities (an empty list: none). */
  priorities?: readonly QueuePriority[];
}

export interface ScrapeQueueStore {
  /**
   * False for the no-op fallback: nothing is persisted and the queue must not park anything. Can flip
   * from true to false at RUNTIME if a write fails (see `write_failed`), so read it, never cache it.
   */
  readonly durable: boolean;
  /** WHY `durable` reads the way it does. 'ok' whenever the store is healthy and persisting. */
  readonly reason: QueueStoreReason;
  /**
   * The db file we are using, or ATTEMPTED to use. Null ONLY when deliberately disabled — an
   * operator diagnosing `dir_missing` or `not_writable` needs to know which path was tried.
   */
  readonly path: string | null;
  /**
   * Rows that were in a quarantined file and could NOT be carried into the fresh store. 0 in every
   * normal case, including a clean recovery. Non-zero is an alarm: that many queued items are only
   * in `quarantinedPath` now.
   */
  readonly lostAtStartup: number;
  /** Where an unusable file was moved aside to. Null unless reason is `open_failed_recovered`. */
  readonly quarantinedPath: string | null;
  /**
   * The size ceiling actually in force, in SQLite pages (`PRAGMA max_page_count`). The queue must
   * never be the thing that fills the volume it lives on, so this is always set — never SQLite's
   * 4294967294-page default, which is no ceiling at all.
   */
  readonly maxPages: number;
  /** Run `fn` inside ONE transaction — the crawler's 50-per-store burst costs one commit, not 50. */
  batch<T>(fn: () => T): T;
  /** Insert a row. Idempotent on `id`: a re-put is a no-op, never an overwrite. */
  put(item: PersistedQueueItem): void;
  /** Mark dispatched, with an expiry so a crash mid-navigation cannot strand the item. */
  lease(id: string, leaseUntil: number): void;
  /** A retryable failure: back to pending, carrying the new attempt count and error class. */
  fail(id: string, attempts: number, errorClass?: string): void;
  /** Completed, given up, or cancelled — the row goes away. */
  remove(id: string): void;
  /** Move a resident row out of the working set without losing it. */
  park(id: string): void;
  /**
   * Flip up to `limit` parked rows back to pending and return them, highest priority then oldest first.
   * `skipHosts` leaves those hosts' rows parked; `host` takes only that host's rows; `priorities` only
   * rows of those priorities (none for an empty list).
   */
  pageIn(limit: number, opts?: PageInOptions): PersistedQueueItem[];
  /**
   * Whether ANY row (pending, leased or parked) holds this dedup key. The queue's dedup path asks
   * this instead of holding a Set of parked ids — the whole point of parking is that depth lives on
   * disk, so the answer must live there too.
   */
  hasKey(mfcId: string): boolean;
  /**
   * CLAIM the row for this dedup key into this process, whatever state it was left in — parked, or
   * LEASED by a process that no longer exists. Returns it as pending, or null if there is no row.
   *
   * The leased case is the one that matters. A `kill -9` leaves a lease nobody holds, and the only
   * thing that would otherwise notice is the reaper inside the dispatch scan — which does not run at
   * all while the queue is idle. Without this, the crawler's next hourly re-post of the same URL
   * mints a SECOND row, fetching the item again inside the live lease and handing the resident copy
   * a fresh retry budget.
   */
  claimKey(mfcId: string): PersistedQueueItem | null;
  /**
   * Record a priority upgrade, so a restored item comes back at the priority it was raised to. A raise
   * moves the row into another dispatch class, so the queue passes the instant it entered it
   * (class_entered_at); without one the stamp is left as it is.
   */
  setPriority(id: string, priority: QueuePriority, classEnteredAt?: number): void;
  /**
   * One dispatch class's PARKED rows (normalized host + priority), oldest class entry first (then dedup
   * key). Pool dispatch reads them so R1 and R2 see the whole class, not only the resident working set
   * (QB-U19). idx_queue_class_age finds the class's rows (state, host); the order is a sort over them,
   * so a call costs O(parked rows of the host). [] on the fallback and after close.
   */
  listParked(host: string, priority: QueuePriority): PersistedQueueItem[];
  /**
   * Label an UNLABELLED row (the queue's coalesce rule), so a restored item keeps the lane it adopted.
   * A row that already carries a lane, one this build knows or not, is left as it is.
   */
  setLane(id: string, lane: QueueLane): void;
  /**
   * Rows in one state counted by (host, lane). A lane this build does not know counts as no lane.
   * The queue reconciles its per-(host, lane) parked counters from this at boot; the index
   * idx_queue_host_lane answers it without touching the table.
   */
  countByHostLane(state: QueueItemState): HostLaneRow[];
  /** Release EVERY lease back to pending. Called on SIGTERM so a planned rollout loses nothing. */
  releaseLeases(): number;
  /** Flip leases that expired on or before `now` back to pending and return them. */
  reapExpiredLeases(now: number): PersistedQueueItem[];
  saveCooldown(entry: PersistedCooldown): void;
  removeCooldown(host: string): void;
  /** A pause, in `host_pauses`: a table an older build never reads, so to it a pause is no stop. */
  savePause(entry: PersistedCooldown): void;
  removePause(host: string): void;
  /** Keep (true) or drop (false) a host's owed trial after a stop, in `host_trials`. */
  saveTrial(host: string, owed: boolean): void;
  /** Keep a host's run of plain 429s; 0 drops it. */
  saveRefusals(host: string, count: number): void;
  /** SCRAPE_ADAPTIVE_PACE's latch (`host_pace_latch`): set (or moved) for `host` at `at`. Optional: a store without it keeps none. */
  saveLatch?(host: string, at: number): void;
  /** Remove `host`'s latch whose stored time reads exactly `raw` (the release token); true if one was removed. */
  releaseLatch?(host: string, raw: string): boolean;
  /** The saved latches (an unreadable time reads -1; `raw` is the stored text). */
  latches?(): SavedLatch[];
  /** Startup reconciliation. Also flips expired leases to pending and drops expired cooldowns. */
  restore(now: number): RestoredQueue;
  counts(): QueueCounts;
  /** Drop every row (the queue's emergency `clear()`). */
  clearAll(): void;
  close(): void;
}

// ============================================================================
// Schema
// ============================================================================

/**
 * Which saved pause, refusal and trial rows are readable. SQLite keeps any value in any column, and a
 * count past 2^53 throws when read, so rows are filtered in SQL: a host that is non-empty text, whole-number
 * times, a count from 1 to MAX_SAVED_REFUSALS. Anything else is skipped and counted (UNREADABLE_ROWS).
 */
// A pause ends at most MAX_PAUSE_MS after `:now` and opened no earlier than the epoch: a 9e18 (a valid
// SQLite integer that throws in JS), a far-future end or a negative start is a corrupt row.
const VALID_PAUSE = `typeof(host) = 'text' AND host <> '' AND typeof(until) = 'integer' AND typeof(opened_at) = 'integer' AND typeof(reason) = 'text'
  AND until BETWEEN 0 AND :now + ${MAX_PAUSE_MS} AND opened_at BETWEEN 0 AND until`;
const VALID_REFUSAL = `typeof(host) = 'text' AND host <> '' AND typeof(count) = 'integer' AND count BETWEEN 1 AND ${MAX_SAVED_REFUSALS}`;
const VALID_TRIAL = "typeof(host) = 'text' AND host <> ''";
const UNREADABLE_ROWS = `SELECT
  (SELECT count(*) FROM host_pauses WHERE NOT (${VALID_PAUSE}))
  + (SELECT count(*) FROM host_refusals WHERE NOT (${VALID_REFUSAL}))
  + (SELECT count(*) FROM host_trials WHERE NOT (${VALID_TRIAL})) AS n`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS queue_items (
  id               TEXT PRIMARY KEY,
  mfc_id           TEXT NOT NULL,
  url              TEXT NOT NULL,
  host             TEXT,
  priority         TEXT NOT NULL,
  status           TEXT,
  session_id       TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_retries      INTEGER NOT NULL,
  enqueued_at      INTEGER NOT NULL,
  state            TEXT NOT NULL,
  lease_until      INTEGER,
  last_error_class TEXT
);
CREATE INDEX IF NOT EXISTS idx_queue_state ON queue_items(state, enqueued_at);
CREATE TABLE IF NOT EXISTS host_cooldowns (
  host      TEXT PRIMARY KEY,
  until     INTEGER NOT NULL,
  reason    TEXT NOT NULL,
  opened_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS host_pauses (
  host      TEXT PRIMARY KEY,
  until     INTEGER NOT NULL,
  reason    TEXT NOT NULL,
  opened_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS host_trials (
  -- One row per host owing a trial send after a stop (SCRAPE_HOST_PAUSE).
  host TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS host_refusals (
  host  TEXT PRIMARY KEY,
  count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS host_pace_latch (
  -- SCRAPE_ADAPTIVE_PACE (U2): a bot check set the host to 7000 ms at latched_at (arm: unused, written 0).
  host       TEXT PRIMARY KEY,
  arm        INTEGER NOT NULL,
  latched_at INTEGER NOT NULL
);
`;

/**
 * Saved latches. Every row latches its host: a time that is not a whole number in range reads as -1 and the row
 * still counts; it never throws (see VALID_PAUSE). `raw` is the stored time as text, what a release token must
 * name exactly. The `arm` column stays for older files and is neither written (0) nor read.
 */
const SELECT_LATCHES = `SELECT host,
  CASE WHEN typeof(latched_at) = 'integer' AND latched_at BETWEEN 0 AND 8640000000000000 THEN latched_at ELSE -1 END AS at,
  COALESCE(CAST(latched_at AS TEXT), '') AS raw
  FROM host_pace_latch WHERE typeof(host) = 'text' AND host <> ''`;

/**
 * SCHEMA STEPS — every change to a table that already exists on someone's disk.
 *
 * `schema_meta` RECORDS which steps a file has had (key, value, when). It does not GATE them: each
 * step checks for the thing it adds (`PRAGMA table_info` for a column, `IF NOT EXISTS` for an index)
 * and does nothing if it is already there. That is what makes a rollback safe in both directions:
 *   - an OLDER build opens an upgraded file without noticing: it ignores the extra table, index and
 *     column, and its INSERTs name their columns, so the rows it writes leave `lane` NULL;
 *   - the NEW build re-opening a file an older build has worked finds the column present and skips
 *     the ALTER, instead of throwing "duplicate column name" and sending a healthy queue to quarantine.
 *
 * `PRAGMA user_version` plays no part in this. It is the writability probe in `openQueueStore`, set to
 * 1 by every build on every open, and it must never be read as a version.
 */
const SCHEMA_META = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
`;

/** The `schema_meta` record for the lane step. */
const LANE_STEP = { key: 'queue_items.lane', value: '1' } as const;
/** The `schema_meta` record for the class-entry step (QB-U19). */
const CLASS_ENTRY_STEP = { key: 'queue_items.class_entered_at', value: '1' } as const;
/** The `schema_meta` record for the item-trace step (LG-QUEUE-1). */
const TRACE_STEP = { key: 'queue_items.traceparent', value: '1' } as const;
/** The `schema_meta` record for the item-run step (LG-RUNID). */
const RUN_ID_STEP = { key: 'queue_items.run_id', value: '1' } as const;

/**
 * QB-U1: a nullable `lane` on every queue row, and the index the lane scheduler pages and counts
 * through. The upsert keeps the FIRST applied_at on a re-open and only RAISES a record: one below this
 * step's value (or not a number) is rewritten, and one a newer build wrote is left as it is, so after
 * a rollback the record still says what the file has had.
 */
function applySchemaSteps(db: DatabaseSync, now: number): void {
  db.exec(SCHEMA_META);
  const columns = db.prepare('PRAGMA table_info(queue_items)').all() as unknown as Array<{ name: string }>;
  if (!columns.some((c) => c.name === 'lane')) {
    db.exec('ALTER TABLE queue_items ADD COLUMN lane TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_queue_host_lane ON queue_items(state, host, lane, priority, enqueued_at)');
  // QB-U19: when the row entered its dispatch class (POOL-SELECT ages from it). Nullable: a row an older
  // build writes leaves it NULL, and a NULL reads as the row's enqueued_at.
  if (!columns.some((c) => c.name === 'class_entered_at')) {
    db.exec('ALTER TABLE queue_items ADD COLUMN class_entered_at INTEGER');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_queue_class_age ON queue_items(state, host, lane, priority, class_entered_at)');
  // LG-QUEUE-1: the item's trace. Nullable: a row an older build writes leaves it NULL (no trace).
  if (!columns.some((c) => c.name === 'traceparent')) {
    db.exec('ALTER TABLE queue_items ADD COLUMN traceparent TEXT');
  }
  // LG-RUNID: the run the item was enqueued in. Nullable: a row an older build writes leaves it NULL (no run).
  if (!columns.some((c) => c.name === 'run_id')) {
    db.exec('ALTER TABLE queue_items ADD COLUMN run_id TEXT');
  }
  const record = db.prepare(
    `INSERT INTO schema_meta (key, value, applied_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, applied_at = excluded.applied_at
     WHERE CAST(schema_meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)`
  );
  record.run(LANE_STEP.key, LANE_STEP.value, now);
  record.run(CLASS_ENTRY_STEP.key, CLASS_ENTRY_STEP.value, now);
  record.run(TRACE_STEP.key, TRACE_STEP.value, now);
  record.run(RUN_ID_STEP.key, RUN_ID_STEP.value, now);
}

/**
 * ONE ROW PER DEDUP KEY, enforced by the schema rather than by every caller remembering to look
 * first. Applied separately from SCHEMA because a file written by an earlier build may already hold
 * duplicates: the sweep collapses them to the EARLIEST row (the one carrying the real attempt count)
 * before the index is built, so a readable queue is never quarantined merely because the constraint
 * cannot be laid over it as-is.
 *
 * SQLite's bare-column rule makes `SELECT id, MIN(enqueued_at) … GROUP BY mfc_id` yield the id of the
 * row holding that minimum, which is exactly the survivor we want.
 */
const DEDUP_KEY_CONSTRAINT = `
DELETE FROM queue_items WHERE id NOT IN (
  SELECT id FROM (SELECT id, MIN(enqueued_at) FROM queue_items GROUP BY mfc_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_mfc_unique ON queue_items(mfc_id);
`;

/**
 * SQLite result codes that mean THE STORAGE is the problem, not this code: the volume is full, the
 * device erred, the file went read-only or vanished, the database is not a database. Only these cost
 * the process its durability. A constraint violation or a malformed statement is a bug here, and
 * throwing away durability for the rest of the process because of one is the wrong trade — it would
 * convert a logic error into the very item loss this whole store exists to prevent.
 *
 *   13 SQLITE_FULL · 10 SQLITE_IOERR · 8 SQLITE_READONLY · 14 SQLITE_CANTOPEN
 *   11 SQLITE_CORRUPT · 26 SQLITE_NOTADB · 7 SQLITE_NOMEM
 */
const STORAGE_FAULT_ERRCODES = new Set([7, 8, 10, 11, 13, 14, 26]);
/** Node-level equivalents, for a write that fails before SQLite sees it. */
const STORAGE_FAULT_CODES = new Set(['ENOSPC', 'EIO', 'EROFS', 'EDQUOT', 'ENOENT', 'EACCES']);

/** Whether this error means the disk is the problem (⇒ degrade) rather than this code (⇒ report). */
function isStorageFault(error: unknown): boolean {
  const e = error as { errcode?: number; code?: string; message?: string } | null;
  if (e === null || typeof e !== 'object') return false;
  if (typeof e.errcode === 'number' && STORAGE_FAULT_ERRCODES.has(e.errcode)) return true;
  if (typeof e.code === 'string' && STORAGE_FAULT_CODES.has(e.code)) return true;
  // Last resort for a driver that surfaces neither: the canonical full-disk wording.
  return typeof e.message === 'string' && /disk is full|disk I\/O error|readonly database/i.test(e.message);
}

/** The zero reading — what a closed or non-durable store reports. */
const NO_COUNTS: QueueCounts = { pending: 0, leased: 0, parked: 0 };

/** A sqlite row as node:sqlite hands it back (null-prototype, snake_case columns). */
interface ItemRow {
  id: string;
  mfc_id: string;
  url: string;
  priority: string;
  status: string | null;
  session_id: string | null;
  attempts: number;
  max_retries: number;
  enqueued_at: number;
  state: string;
  lease_until: number | null;
  last_error_class: string | null;
  /** Absent altogether when salvage reads a file written before the column existed. */
  lane?: unknown;
  /** NULL when an older build wrote the row; absent when salvage reads a file without the column. */
  class_entered_at?: number | null;
  /** NULL when an older build wrote the row; absent when salvage reads a file without the column. */
  traceparent?: string | null;
  /** NULL when an older build wrote the row or it was enqueued outside a run; absent when salvage reads an older file. */
  run_id?: unknown;
}

/**
 * A `lane` cell read back. NULL and an absent column are no lane. A value outside the vocabulary is a
 * lane a newer build wrote: it reads as no lane here (an unknown label must never become a class of
 * its own), and comes back as `unknownLane` so nothing in this build overwrites it: the coalesce rule
 * never relabels the row, `setLane` only writes a NULL cell, and salvage copies it back as text (a
 * text cell exactly; a non-text cell, which no build writes, as its String() form, still unknown).
 */
function laneFromDisk(raw: unknown, onUnknown: (value: string) => void): Pick<PersistedQueueItem, 'lane' | 'unknownLane'> {
  if (raw === null || raw === undefined) return {};
  if (isQueueLane(raw)) return { lane: raw };
  const text = String(raw);
  onUnknown(text);
  return { unknownLane: text };
}

/** ONE warning per store for unknown lanes, however many rows carry one and however often they are read. */
function warnUnknownLaneOnce(): (value: string) => void {
  let warned = false;
  return (value: string): void => {
    if (warned) return;
    warned = true;
    console.warn(
      `[SCRAPE QUEUE] queue store read an unknown lane '${sanitizeForLog(value)}' — read as no lane ('other'), ` +
        'the row is left as it is; further unknown lanes are not logged'
    );
  };
}

function rowToItem(row: ItemRow, onUnknownLane: (value: string) => void): PersistedQueueItem {
  return {
    id: row.id,
    mfcId: row.mfc_id,
    url: row.url,
    priority: row.priority as QueuePriority,
    ...(row.status !== null ? { status: row.status as ItemStatus } : {}),
    ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
    attempts: row.attempts,
    maxRetries: row.max_retries,
    enqueuedAt: row.enqueued_at,
    state: row.state as QueueItemState,
    ...(row.lease_until !== null ? { leaseUntil: row.lease_until } : {}),
    ...(row.last_error_class !== null ? { lastErrorClass: row.last_error_class } : {}),
    ...laneFromDisk(row.lane, onUnknownLane),
    // NULL or absent (an older build's row) = the enqueue; carried only when the row changed class.
    ...(typeof row.class_entered_at === 'number' && row.class_entered_at !== row.enqueued_at
      ? { classEnteredAt: row.class_entered_at }
      : {}),
    ...(typeof row.traceparent === 'string' ? { traceparent: row.traceparent } : {}),
    // Text only: a cell no build writes (a blob) is no run.
    ...(typeof row.run_id === 'string' ? { runId: row.run_id } : {}),
  };
}

/** The normalized host for a url, or null when the url will not parse (the column is nullable). */
function hostOf(url: string): string | null {
  try {
    return normalizeHost(new URL(url).hostname);
  } catch {
    return null;
  }
}

// ============================================================================
// The durable (SQLite) store
// ============================================================================

export interface OpenQueueStoreOptions {
  /** The directory to hold the db file. Default: SCRAPE_QUEUE_DIR, else /var/lib/scraper. */
  dir?: string;
  /** Injectable clock (tests). Only used where the store needs "now" without being told it. */
  now?: () => number;
  /**
   * Hard ceiling on the db file in SQLite pages (`PRAGMA max_page_count`). A genuine safety valve on
   * a 1Gi PVC — the queue must never be the thing that fills the volume the queue lives on — and the
   * deterministic way to exercise the `write_failed` path: past the ceiling SQLite raises
   * "database or disk is full", exactly as a full filesystem does.
   */
  maxPageCount?: number;
  /** Reason to report when the open succeeded after a quarantine. Default 'ok'. */
  reason?: QueueStoreReason;
  /** Where an unusable file was moved aside to (reported on /health/detailed). */
  quarantinedPath?: string | null;
  /** Rows a quarantined file held that could not be carried over. */
  lostAtStartup?: number;
}

/**
 * Open the durable store. THROWS if the directory is missing/unwritable or the file is unusable —
 * `createQueueStore` is the fail-safe wrapper every caller should use.
 */
export function openQueueStore(opts: OpenQueueStoreOptions = {}): ScrapeQueueStore {
  return openSqliteStore(opts, warnUnknownLaneOnce());
}

/**
 * `openQueueStore` with its unknown-lane warner handed in: ONE warning for this store, whichever read
 * meets an unknown lane first. A recovery hands the same warner to the salvage read and to both of
 * its handles, so a boot that salvages a file warns once, not once per handle.
 */
function openSqliteStore(opts: OpenQueueStoreOptions, onUnknownLane: (value: string) => void): ScrapeQueueStore {
  const dir = opts.dir ?? resolveQueueDir() ?? DEFAULT_QUEUE_DIR;
  const file = path.join(dir, QUEUE_DB_FILE);
  const db = new DatabaseSync(file);
  let maxPages = 0;

  try {
    // WAL so a reader (a future ops query) never blocks the writer, and a crash mid-write recovers
    // from the log rather than tearing the page. synchronous=FULL fsyncs on every commit: at the
    // measured 520-620 enqueues/hour that is one fsync every ~6 seconds, which the sizing calls
    // affordable — and it is what makes "the row was written before the pod died" TRUE rather than
    // probable.
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = FULL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(SCHEMA);
    applySchemaSteps(db, (opts.now ?? Date.now)());
    db.exec(DEDUP_KEY_CONSTRAINT);
    // Any handle that survived the SCHEMA exec has a real, readable database behind it.
    db.prepare('SELECT COUNT(*) AS n FROM queue_items').get();
    // PROVE IT IS WRITABLE, not merely openable. A database that has lost its write permission opens
    // cleanly and passes every statement above — `CREATE TABLE IF NOT EXISTS` short-circuits on
    // tables that already exist — and then throws on the FIRST real write, which is the boot
    // reconciliation. Failing here instead routes it to quarantine + salvage, where it belongs.
    // (`BEGIN IMMEDIATE` is not enough: SQLite defers the readonly error until a page is touched.)
    // NOT A SCHEMA VERSION: every build, old and new, writes 1 here on every open, so the number says
    // nothing about the file's shape. Schema steps are recorded in schema_meta (applySchemaSteps).
    db.exec('PRAGMA user_version = 1');
    // Applied AFTER the schema so creating the tables is never itself refused by the ceiling.
    maxPages = Math.max(1, Math.floor(opts.maxPageCount ?? pagesForMb(resolveMaxMb(), db)));
    db.exec(`PRAGMA max_page_count = ${maxPages}`);
  } catch (error) {
    // NEVER leak the handle: it holds the -wal/-shm sidecars open, and a caller that goes on to move
    // the file aside would leave a live mapping pointing at the old inode — the fresh database then
    // inherits it and fails on its first write.
    try {
      db.close();
    } catch {
      /* nothing useful to do with a handle we are already abandoning */
    }
    throw error;
  }

  const stmt = {
    put: db.prepare(
      `INSERT INTO queue_items
         (id, mfc_id, url, host, priority, status, session_id, attempts, max_retries, enqueued_at, state, lease_until, last_error_class, lane, class_entered_at, traceparent, run_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT DO NOTHING`
    ),
    lease: db.prepare(`UPDATE queue_items SET state = 'leased', lease_until = ? WHERE id = ?`),
    fail: db.prepare(
      `UPDATE queue_items SET state = 'pending', lease_until = NULL, attempts = ?, last_error_class = ? WHERE id = ?`
    ),
    remove: db.prepare('DELETE FROM queue_items WHERE id = ?'),
    park: db.prepare(`UPDATE queue_items SET state = 'parked', lease_until = NULL WHERE id = ?`),
    selPending: db.prepare(`SELECT * FROM queue_items WHERE state = 'pending' ORDER BY enqueued_at ASC`),
    selLeasedExpired: db.prepare(
      `SELECT * FROM queue_items WHERE state = 'leased' AND lease_until <= ? ORDER BY enqueued_at ASC`
    ),
    freeLeasedExpired: db.prepare(
      `UPDATE queue_items SET state = 'pending', lease_until = NULL WHERE state = 'leased' AND lease_until <= ?`
    ),
    countStillLeased: db.prepare(
      `SELECT COUNT(*) AS n FROM queue_items WHERE state = 'leased' AND lease_until > ?`
    ),
    releaseAll: db.prepare(`UPDATE queue_items SET state = 'pending', lease_until = NULL WHERE state = 'leased'`),
    countByState: db.prepare('SELECT state, COUNT(*) AS n FROM queue_items GROUP BY state'),
    saveCooldown: db.prepare(
      `INSERT INTO host_cooldowns (host, until, reason, opened_at) VALUES (?,?,?,?)
       ON CONFLICT(host) DO UPDATE SET until = excluded.until, reason = excluded.reason, opened_at = excluded.opened_at`
    ),
    removeCooldown: db.prepare('DELETE FROM host_cooldowns WHERE host = ?'),
    selCooldowns: db.prepare('SELECT * FROM host_cooldowns WHERE until > ? ORDER BY until ASC'),
    dropExpiredCooldowns: db.prepare('DELETE FROM host_cooldowns WHERE until <= ?'),
    savePause: db.prepare(
      `INSERT INTO host_pauses (host, until, reason, opened_at) VALUES (?,?,?,?)
       ON CONFLICT(host) DO UPDATE SET until = excluded.until, reason = excluded.reason, opened_at = excluded.opened_at`
    ),
    removePause: db.prepare('DELETE FROM host_pauses WHERE host = ?'),
    selPauses: db.prepare(`SELECT * FROM host_pauses WHERE ${VALID_PAUSE} AND until > :now`),
    saveTrial: db.prepare('INSERT OR IGNORE INTO host_trials (host) VALUES (?)'),
    removeTrial: db.prepare('DELETE FROM host_trials WHERE host = ?'),
    selTrials: db.prepare(`SELECT host FROM host_trials WHERE ${VALID_TRIAL}`),
    countUnreadable: db.prepare(UNREADABLE_ROWS),
    dropExpiredPauses: db.prepare('DELETE FROM host_pauses WHERE until <= ?'),
    saveRefusals: db.prepare(
      `INSERT INTO host_refusals (host, count) VALUES (?,?) ON CONFLICT(host) DO UPDATE SET count = excluded.count`
    ),
    removeRefusals: db.prepare('DELETE FROM host_refusals WHERE host = ?'),
    selRefusals: db.prepare(`SELECT host, count FROM host_refusals WHERE ${VALID_REFUSAL}`),
    saveLatch: db.prepare(
      `INSERT INTO host_pace_latch (host, arm, latched_at) VALUES (?,0,?)
       ON CONFLICT(host) DO UPDATE SET latched_at = excluded.latched_at`
    ),
    selLatches: db.prepare(SELECT_LATCHES),
    releaseLatch: db.prepare("DELETE FROM host_pace_latch WHERE host = ? AND COALESCE(CAST(latched_at AS TEXT), '') = ?"),
    hasKey: db.prepare('SELECT 1 AS hit FROM queue_items WHERE mfc_id = ? LIMIT 1'),
    selKey: db.prepare('SELECT * FROM queue_items WHERE mfc_id = ? ORDER BY enqueued_at ASC LIMIT 1'),
    setPriority: db.prepare('UPDATE queue_items SET priority = ?, class_entered_at = COALESCE(?, class_entered_at) WHERE id = ?'),
    listParked: db.prepare(
      `SELECT * FROM queue_items WHERE state = 'parked' AND host = ? AND priority = ?
       ORDER BY COALESCE(class_entered_at, enqueued_at) ASC, mfc_id ASC`
    ),
    setLane: db.prepare('UPDATE queue_items SET lane = ? WHERE id = ? AND lane IS NULL'),
    countByHostLane: db.prepare('SELECT host, lane, COUNT(*) AS n FROM queue_items WHERE state = ? GROUP BY host, lane'),
    clearItems: db.prepare('DELETE FROM queue_items'),
  } satisfies Record<string, StatementSync>;

  /**
   * Shutdown guard. SIGTERM tears the process down in stages (plugins, cookie poller, raw-capture
   * flush, browser pool) and the queue can still be running when the store closes, so every method
   * degrades to a no-op afterwards rather than throwing "statement has been finalized" into the
   * middle of a shutdown. `close()` is therefore also idempotent.
   */
  let closed = false;

  /**
   * RUNTIME degradation. A write can start failing long after a healthy open — a full disk, a mount
   * revoked under us. The queue must keep taking work regardless, so the first write fault flips the
   * store to in-memory behaviour for the rest of the process life and says so ONCE.
   *
   * WRITES become no-ops; READS stay live. That combination is deliberate: rows already on disk are
   * NOT lost (the file is intact, only writing failed), so leaving the counts readable keeps
   * /health/detailed telling the truth about what is waiting there for the next process to reconcile.
   * Meanwhile `durable:false` stops the queue parking anything new, which would be unrecoverable.
   */
  let degraded = false;
  let reason: QueueStoreReason = opts.reason ?? 'ok';
  const toItem = (row: ItemRow): PersistedQueueItem => rowToItem(row, onUnknownLane);
  let loggedLogicFault = false;
  const degrade = (error: unknown): void => {
    if (degraded) return;
    degraded = true;
    reason = 'write_failed';
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(
      `[SCRAPE QUEUE] queue store NOT durable: write_failed (${sanitizeForLog(file)}) — ` +
        `${sanitizeForLog(detail)}; continuing in-memory for the rest of this process`
    );
  };
  /**
   * Run a write. Never throws into the queue. A STORAGE fault (full disk, I/O error, the mount gone
   * read-only) degrades the store; anything else is a bug in this code and is reported ONCE and
   * swallowed, because surrendering durability over a logic error would cause exactly the item loss
   * this store exists to prevent.
   */
  const write = (fn: () => void): void => {
    if (closed || degraded) return;
    try {
      fn();
    } catch (error) {
      if (isStorageFault(error)) {
        degrade(error);
        return;
      }
      if (!loggedLogicFault) {
        loggedLogicFault = true;
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(
          `[SCRAPE QUEUE] queue store write refused (${sanitizeForLog(detail)}) — ` +
            'the store stays durable; this is an engine fault, not a disk fault'
        );
      }
    }
  };
  /** Run a read; a fault yields the caller's fallback rather than throwing mid-dispatch. */
  const read = <T>(fn: () => T, fallback: T): T => {
    if (closed) return fallback;
    try {
      return fn();
    } catch {
      return fallback;
    }
  };

  // Transaction depth — `batch` is re-entrant (an outer batch keeps ONE commit).
  let depth = 0;
  const batch = <T>(fn: () => T): T => {
    if (closed || degraded || depth > 0) return fn();
    try {
      db.exec('BEGIN');
    } catch (error) {
      // Nothing has run yet, so degrading and running the body un-transacted is safe: every write
      // inside it is now a no-op. A queue must never fail an enqueue because a transaction would not open.
      degrade(error);
      return fn();
    }
    depth = 1;
    try {
      const out = fn();
      try {
        db.exec('COMMIT');
      } catch (error) {
        // The commit is where a full disk usually announces itself. Roll back, degrade, and still
        // return: the caller's in-memory state stands, only its durability is gone.
        try {
          db.exec('ROLLBACK');
        } catch {
          /* the transaction is already gone */
        }
        degrade(error);
      }
      return out;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* the transaction is already gone */
      }
      // A fault thrown by the BODY is the caller's, not the store's — it still propagates, and the
      // transaction is all-or-nothing around it.
      throw error;
    } finally {
      depth = 0;
    }
  };

  const PRIORITY_RANK = "CASE priority WHEN 'HOT' THEN 0 WHEN 'WARM' THEN 1 ELSE 2 END";
  const pageInStmt = (limit: number, skipHosts: readonly string[], host: string | undefined, priorities: readonly QueuePriority[] | undefined): PersistedQueueItem[] => {
    // A host already at its in-memory cap is skipped IN SQL, so a capped host's backlog never
    // consumes the page-in budget only to be re-parked.
    const placeholders = skipHosts.map(() => '?').join(',');
    const hostWhere =
      host !== undefined
        ? `state = 'parked' AND host = ?`
        : skipHosts.length
          ? `state = 'parked' AND (host IS NULL OR host NOT IN (${placeholders}))`
          : `state = 'parked'`;
    const where = priorities !== undefined ? `${hostWhere} AND priority IN (${priorities.map(() => '?').join(',')})` : hostWhere;
    const params = [...(host !== undefined ? [host] : skipHosts), ...(priorities ?? [])];
    const rows = read(
      () =>
        db
          // Priority before age: a parked WARM row must not wait behind every older parked COLD one.
          .prepare(`SELECT * FROM queue_items WHERE ${where} ORDER BY ${PRIORITY_RANK}, enqueued_at ASC LIMIT ?`)
          .all(...params, limit) as unknown as ItemRow[],
      [] as ItemRow[]
    );
    if (rows.length === 0) return [];
    return batch(() => {
      for (const row of rows) write(() => stmt.fail.run(row.attempts, row.last_error_class, row.id));
      return rows.map((r) => ({ ...toItem(r), state: 'pending' as const }));
    });
  };

  return {
    // Getters, not constants: `durable` and `reason` change if a write fails at runtime, and a caller
    // that cached them would keep parking items into a store that is no longer writing.
    get durable(): boolean {
      return !degraded;
    },
    get reason(): QueueStoreReason {
      return reason;
    },
    path: file,
    quarantinedPath: opts.quarantinedPath ?? null,
    maxPages,
    lostAtStartup: opts.lostAtStartup ?? 0,
    batch,

    put(item: PersistedQueueItem): void {
      write(() =>
      stmt.put.run(
        item.id,
        item.mfcId,
        item.url,
        hostOf(item.url),
        item.priority,
        item.status ?? null,
        item.sessionId ?? null,
        item.attempts,
        item.maxRetries,
        item.enqueuedAt,
        item.state,
        item.leaseUntil ?? null,
        item.lastErrorClass ?? null,
        item.lane ?? item.unknownLane ?? null,
        item.classEnteredAt ?? item.enqueuedAt,
        item.traceparent ?? null,
        item.runId ?? null
      ));
    },

    lease(id: string, leaseUntil: number): void {
      write(() => stmt.lease.run(leaseUntil, id));
    },

    fail(id: string, attempts: number, errorClass?: string): void {
      write(() => stmt.fail.run(attempts, errorClass ?? null, id));
    },

    remove(id: string): void {
      write(() => stmt.remove.run(id));
    },

    park(id: string): void {
      write(() => stmt.park.run(id));
    },

    pageIn(limit: number, opts?: PageInOptions): PersistedQueueItem[] {
      if (closed || limit <= 0) return [];
      return pageInStmt(limit, opts?.skipHosts ?? [], opts?.host, opts?.priorities);
    },

    hasKey(mfcId: string): boolean {
      return read(() => stmt.hasKey.get(mfcId) !== undefined, false);
    },

    claimKey(mfcId: string): PersistedQueueItem | null {
      const row = read(() => stmt.selKey.get(mfcId) as unknown as ItemRow | undefined, undefined);
      if (row === undefined) return null;
      // `fail` is exactly the transition wanted: back to pending, lease cleared, attempts preserved.
      write(() => stmt.fail.run(row.attempts, row.last_error_class, row.id));
      return { ...toItem(row), state: 'pending' as const, leaseUntil: undefined };
    },

    setPriority(id: string, priority: QueuePriority, classEnteredAt?: number): void {
      write(() => stmt.setPriority.run(priority, classEnteredAt ?? null, id));
    },

    setLane(id: string, lane: QueueLane): void {
      write(() => stmt.setLane.run(lane, id));
    },

    listParked(host: string, priority: QueuePriority): PersistedQueueItem[] {
      return read(() => (stmt.listParked.all(host, priority) as unknown as ItemRow[]).map(toItem), []);
    },

    countByHostLane(state: QueueItemState): HostLaneRow[] {
      const rows = read(
        () => stmt.countByHostLane.all(state) as unknown as Array<{ host: string | null; lane: unknown; n: number }>,
        []
      );
      // An unknown lane folds into no lane, so it merges with that host's NULL row.
      const merged = new Map<string, HostLaneRow>();
      for (const row of rows) {
        const { lane } = laneFromDisk(row.lane, onUnknownLane);
        const key = JSON.stringify([row.host, lane ?? null]);
        const prev = merged.get(key);
        if (prev !== undefined) prev.n += Number(row.n);
        else merged.set(key, { host: row.host, lane, n: Number(row.n) });
      }
      return [...merged.values()];
    },

    releaseLeases(): number {
      let released = 0;
      write(() => {
        released = Number(stmt.releaseAll.run().changes);
      });
      return released;
    },

    reapExpiredLeases(now: number): PersistedQueueItem[] {
      if (closed || degraded) return [];
      return batch(() => {
        const rows = read(() => stmt.selLeasedExpired.all(now) as unknown as ItemRow[], [] as ItemRow[]);
        if (rows.length === 0) return [];
        write(() => stmt.freeLeasedExpired.run(now));
        return rows.map((r) => ({ ...toItem(r), state: 'pending' as const, leaseUntil: undefined }));
      });
    },

    saveCooldown(entry: PersistedCooldown): void {
      write(() => stmt.saveCooldown.run(normalizeHost(entry.host), entry.until, entry.reason, entry.openedAt));
    },

    removeCooldown(host: string): void {
      write(() => stmt.removeCooldown.run(normalizeHost(host)));
    },

    savePause(entry: PersistedCooldown): void {
      write(() => stmt.savePause.run(normalizeHost(entry.host), entry.until, entry.reason, entry.openedAt));
    },

    removePause(host: string): void {
      write(() => stmt.removePause.run(normalizeHost(host)));
    },

    saveTrial(host: string, owed: boolean): void {
      const key = normalizeHost(host);
      write(() => (owed ? stmt.saveTrial.run(key) : stmt.removeTrial.run(key)));
    },

    saveRefusals(host: string, count: number): void {
      const key = normalizeHost(host);
      write(() => (count > 0 ? stmt.saveRefusals.run(key, count) : stmt.removeRefusals.run(key)));
    },

    restore(now: number): RestoredQueue {
      if (closed || degraded) return { pending: [], leasedExpired: [], stillLeased: 0, parked: 0, cooldowns: [] };
      return batch(() => {
        // No dedup pass here: DEDUP_KEY_CONSTRAINT collapses any legacy duplicates and builds the
        // unique index at OPEN, which is before every restore, and nothing can insert a second row
        // for a key afterwards. One enforcement point, not two that can disagree.
        const leasedExpiredRows = stmt.selLeasedExpired.all(now) as unknown as ItemRow[];
        write(() => stmt.freeLeasedExpired.run(now));
        // Read pending AFTER freeing expired leases would double-count them, so read it first and
        // report the two groups separately (the log line names both).
        const pendingRows = (stmt.selPending.all() as unknown as ItemRow[]).filter(
          (r) => !leasedExpiredRows.some((l) => l.id === r.id)
        );
        const stillLeased = read(
          () => Number((stmt.countStillLeased.get(now) as unknown as { n: number }).n),
          0
        );
        const byState = read(
          () => stmt.countByState.all() as unknown as Array<{ state: string; n: number }>,
          [] as Array<{ state: string; n: number }>
        );
        const parked = Number(byState.find((r) => r.state === 'parked')?.n ?? 0);

        const cooldownRows = stmt.selCooldowns.all(now) as unknown as Array<{
          host: string;
          until: number;
          reason: string;
          opened_at: number;
        }>;
        write(() => stmt.dropExpiredCooldowns.run(now));
        const pauses = (stmt.selPauses.all({ now }) as unknown as Array<{ host: string; until: number; reason: string; opened_at: number }>).map(
          (p) => ({ host: p.host, until: p.until, reason: p.reason, openedAt: p.opened_at })
        );
        write(() => stmt.dropExpiredPauses.run(now));
        const refusals = (stmt.selRefusals.all() as unknown as Array<{ host: string; count: number }>).map((r) => ({ host: r.host, count: r.count }));
        const trials = (stmt.selTrials.all() as unknown as Array<{ host: string }>).map((t) => t.host);
        // A corrupt or hand-edited row is skipped, never thrown on: a throw here would keep the queue offline.
        const unreadable = read(() => Number((stmt.countUnreadable.get({ now }) as unknown as { n: number }).n), 0);
        if (unreadable > 0) console.warn(`[QUEUE STORE] skipped ${unreadable} unreadable saved pause row(s)`);

        return {
          ...(trials.length > 0 ? { trials } : {}),
          ...(pauses.length > 0 ? { pauses } : {}),
          ...(refusals.length > 0 ? { refusals } : {}),
          pending: pendingRows.map(toItem),
          leasedExpired: leasedExpiredRows.map((r) => ({
            ...toItem(r),
            state: 'pending' as const,
            leaseUntil: undefined,
          })),
          stillLeased,
          parked,
          cooldowns: cooldownRows.map((c) => ({
            host: c.host,
            until: c.until,
            reason: c.reason,
            openedAt: c.opened_at,
          })),
        };
      });
    },

    counts(): QueueCounts {
      // Stays LIVE after a write degradation on purpose: those rows are still on disk waiting for the
      // next process, and zeroing the reading would hide exactly what the operator needs to see.
      return read(() => {
        const rows = stmt.countByState.all() as unknown as Array<{ state: string; n: number }>;
        const of = (st: string): number => Number(rows.find((r) => r.state === st)?.n ?? 0);
        return { pending: of('pending'), leased: of('leased'), parked: of('parked') };
      }, { ...NO_COUNTS });
    },

    saveLatch(host: string, at: number): void {
      write(() => stmt.saveLatch.run(normalizeHost(host), at));
    },

    releaseLatch(host: string, raw: string): boolean {
      let removed = false;
      write(() => { removed = Number(stmt.releaseLatch.run(host, raw).changes) > 0; });
      return removed;
    },

    latches(): SavedLatch[] {
      return read(() => (stmt.selLatches.all() as unknown as SavedLatch[]).map((r) => ({ host: r.host, at: Number(r.at), raw: String(r.raw) })), []);
    },

    clearAll(): void {
      write(() => stmt.clearItems.run());
    },

    close(): void {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

// ============================================================================
// The in-memory fallback — the engine's behaviour EXACTLY as it is today
// ============================================================================

/**
 * A store that persists nothing. Every method is a safe no-op and `durable` is false — which the
 * queue reads as "never park anything", because parking without a disk behind it would DELETE items.
 *
 * `reason` says WHY, and `path` names the file that WOULD have been used, so an operator can tell the
 * intended intermediate state (the engine shipped ahead of its PVC → `dir_missing`) from a real fault
 * (`not_writable`, `open_failed`) without reading pod logs.
 */
export function createMemoryQueueStore(
  reason: QueueStoreReason = 'disabled',
  attemptedPath: string | null = null
): ScrapeQueueStore {
  return {
    durable: false,
    reason,
    path: attemptedPath,
    quarantinedPath: null,
    maxPages: 0,
    lostAtStartup: 0,
    batch: <T>(fn: () => T): T => fn(),
    put: () => {},
    lease: () => {},
    fail: () => {},
    remove: () => {},
    park: () => {},
    pageIn: () => [],
    hasKey: () => false,
    claimKey: () => null,
    setPriority: () => {},
    setLane: () => {},
    listParked: () => [],
    countByHostLane: () => [],
    releaseLeases: () => 0,
    reapExpiredLeases: () => [],
    saveCooldown: () => {},
    removeCooldown: () => {},
    savePause: () => {},
    removePause: () => {},
    saveTrial: () => {},
    saveRefusals: () => {},
    restore: () => ({ pending: [], leasedExpired: [], stillLeased: 0, parked: 0, cooldowns: [] }),
    counts: () => ({ ...NO_COUNTS }),
    clearAll: () => {},
    close: () => {},
  };
}

/** The configured size ceiling in MiB: the env when valid and positive, else the safe default. */
function resolveMaxMb(): number {
  const raw = process.env[QUEUE_MAX_MB_ENV];
  if (raw === undefined || raw.trim() === '') return DEFAULT_QUEUE_MAX_MB;
  const n = Number(raw);
  // Fail-safe in the same shape as every other knob here: garbage, zero and negatives degrade to the
  // default, never to "no ceiling" and never to a ceiling of zero pages (which refuses every write).
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_QUEUE_MAX_MB;
}

/** MiB → SQLite pages, using the database's OWN page size rather than an assumed 4096. */
function pagesForMb(mb: number, db: DatabaseSync): number {
  const row = db.prepare('PRAGMA page_size').get() as unknown as { page_size?: number } | undefined;
  const pageSize = typeof row?.page_size === 'number' && row.page_size > 0 ? row.page_size : 4096;
  return Math.max(1, Math.floor((mb * 1024 * 1024) / pageSize));
}

/** Values that switch the store OFF outright (dev / CI), case-insensitive. */
const DISABLED_VALUES = new Set(['off', 'false', '0', 'none', 'disabled']);

/**
 * The configured directory, or null when durability is deliberately OFF.
 *
 * UNSET means "not configured, use the default" → /var/lib/scraper. EXPLICITLY BLANK (or `off`) means
 * "turn it off" → null. The two are deliberately different: an unset variable in production is a
 * manifest that has not caught up yet and should still try the standard mount, while a blank one is
 * a developer saying they do not want a file on disk.
 */
export function resolveQueueDir(): string | null {
  const raw = process.env[QUEUE_DIR_ENV];
  if (raw === undefined) return DEFAULT_QUEUE_DIR;
  const trimmed = raw.trim();
  if (trimmed === '' || DISABLED_VALUES.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

/** The greppable one-liner a fleet check keys on. Exactly one per process. */
function warnNotDurable(reason: QueueStoreReason, attemptedPath: string, detail?: string): void {
  console.warn(
    `[SCRAPE QUEUE] queue store NOT durable: ${reason} (${sanitizeForLog(attemptedPath)})` +
      (detail !== undefined ? ` — ${sanitizeForLog(detail)}` : '')
  );
}

/**
 * Move an unusable db file (and its WAL sidecars) aside under a timestamped name. NEVER deletes:
 * those bytes are the only copy of whatever was queued, and an operator may be able to salvage them
 * by hand even when SQLite will not open them here. Returns the new path, or null if it could not be
 * moved (in which case the caller falls back to in-memory rather than fighting the filesystem).
 */
function quarantine(file: string, stamp: string): string | null {
  const target = `${file}.corrupt-${stamp}`;
  try {
    fs.renameSync(file, target);
  } catch {
    return null;
  }
  // -wal / -shm are part of the same corruption; leaving them would poison the fresh file.
  for (const suffix of ['-wal', '-shm']) {
    try {
      fs.renameSync(`${file}${suffix}`, `${target}${suffix}`);
    } catch {
      // Absent (the common case) or unmovable — neither is worth failing the recovery over.
    }
  }
  return target;
}

/**
 * Best-effort salvage from a quarantined file into the fresh store.
 *
 * This is not a formality: the FIRST open fails on a WRITE (the journal-mode pragma, the schema exec,
 * a bad `-wal`), so a file whose main database is perfectly readable can still land here. Opening it
 * READ-ONLY often gets every row back. Leased rows come over as pending — no process holds them now.
 *
 * Returns what was carried and what was left behind. A file that cannot be read at all yields
 * {carried: 0, lost: 0}: there is nothing to enumerate, and `quarantinedPath` is what the operator
 * follows instead.
 */
function salvage(
  quarantinedPath: string,
  into: ScrapeQueueStore,
  onUnknownLane: (value: string) => void
): { carried: number; lost: number } {
  let rows: ItemRow[] = [];
  let cooldowns: Array<{ host: string; until: number; reason: string; opened_at: number }> = [];
  let pauses: typeof cooldowns = [];
  let refusals: Array<{ host: string; count: number }> = [];
  let trials: Array<{ host: string }> = [];
  try {
    const old = new DatabaseSync(quarantinedPath, { readOnly: true });
    try {
      rows = old.prepare('SELECT * FROM queue_items').all() as unknown as ItemRow[];
      // A missing or unreadable table must not cost us the items, nor the tables after it: a file an
      // older build wrote has no pauses or refusals.
      const optional = <T>(sql: string, fallback: T, params: Record<string, number> = {}): T => {
        try {
          return old.prepare(sql).all(params) as unknown as T;
        } catch {
          return fallback;
        }
      };
      cooldowns = optional('SELECT * FROM host_cooldowns', cooldowns);
      pauses = optional(`SELECT * FROM host_pauses WHERE ${VALID_PAUSE}`, pauses, { now: Date.now() });
      refusals = optional(`SELECT host, count FROM host_refusals WHERE ${VALID_REFUSAL}`, refusals);
      trials = optional(`SELECT host FROM host_trials WHERE ${VALID_TRIAL}`, trials);
    } finally {
      old.close();
    }
  } catch {
    return { carried: 0, lost: 0 };
  }
  into.batch(() => {
    for (const row of rows) {
      const item = rowToItem(row, onUnknownLane);
      // Nothing holds a lease across a process boundary, so an in-flight row comes back drivable.
      into.put({ ...item, state: item.state === 'leased' ? 'pending' : item.state, leaseUntil: undefined });
    }
    for (const c of cooldowns) {
      into.saveCooldown({ host: c.host, until: c.until, reason: c.reason, openedAt: c.opened_at });
    }
    for (const p of pauses) into.savePause({ host: p.host, until: p.until, reason: p.reason, openedAt: p.opened_at });
    for (const r of refusals) into.saveRefusals(r.host, r.count);
    for (const t of trials) into.saveTrial(t.host, true);
  });
  const after = into.counts();
  const carried = after.pending + after.leased + after.parked;
  return { carried, lost: Math.max(0, rows.length - carried) };
}

/**
 * THE constructor every caller should use. Walks an explicit decision tree so that "not durable" is
 * never a shrug — every outcome has a named reason, a path, and exactly one greppable warning line:
 *
 *   [SCRAPE QUEUE] queue store NOT durable: <reason> (<path>)
 *
 *   disabled      — SCRAPE_QUEUE_DIR explicitly blank or `off`. Deliberate (dev / CI); no warning.
 *   dir_missing   — the directory is not there. THE INTENDED INTERMEDIATE STATE while the engine
 *                   ships ahead of its PVC, and the reason this must be distinguishable from a fault.
 *   not_writable  — the directory exists but this process cannot write it. The check is
 *                   `fs.accessSync(dir, W_OK)`, which tests the process's EFFECTIVE uid/gid against
 *                   the directory mode. Under the scraper's `fsGroup: 994`, Kubernetes chgrps the
 *                   volume to gid 994 and sets it group-writable while the container runs as
 *                   994:994, so this passes. A mount that arrives owned by root with mode 0755 — an
 *                   fsGroup that was dropped or never applied — is exactly what fails here.
 *   open_failed / open_failed_recovered — SQLite refused the file. It is moved ASIDE (never deleted),
 *                   a fresh store is opened, and readable rows are salvaged into it.
 *
 * NOTE: a pod rescheduled onto a node where the local-path claim cannot attach never reaches this
 * code at all — it stays Pending and the container never starts. That is a scheduling signal, visible
 * in `kubectl describe pod`, NOT a `durable:false` reading.
 *
 * Losing durability is a degradation, never an outage: the engine keeps taking work exactly as it
 * does today, and the operator sees one line saying why.
 */
export function createQueueStore(opts: OpenQueueStoreOptions = {}): ScrapeQueueStore {
  const dir = opts.dir ?? resolveQueueDir();
  if (dir === null) {
    // Deliberate. Not a warning — an operator who switched it off does not need to be told twice.
    console.log(`[SCRAPE QUEUE] queue store disabled (${QUEUE_DIR_ENV} is off) — running in-memory`);
    return createMemoryQueueStore('disabled', null);
  }
  const file = path.join(dir, QUEUE_DB_FILE);

  // (1) dir_missing — the PVC is not mounted yet.
  if (!fs.existsSync(dir)) {
    warnNotDurable('dir_missing', file, 'the directory does not exist (PVC not mounted?)');
    return createMemoryQueueStore('dir_missing', file);
  }

  // (2) not_writable — the mount is there but this uid/gid cannot write it (fsGroup mismatch).
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    warnNotDurable('not_writable', file, `uid ${process.getuid?.() ?? '?'} cannot write the directory`);
    return createMemoryQueueStore('not_writable', file);
  }

  // (3) the happy path.
  try {
    return openQueueStore({ ...opts, dir });
  } catch (openError) {
    // (4) open_failed — quarantine, retry, salvage. Nothing is ever deleted.
    // The injected clock, so a test can pin the quarantine name and exercise a rename that fails.
    const stamp = new Date(opts.now?.() ?? Date.now()).toISOString().replace(/[:.]/g, '-');
    const quarantinedPath = fs.existsSync(file) ? quarantine(file, stamp) : null;
    if (quarantinedPath !== null) {
      try {
        // Salvage through a first handle, then CLOSE it and reopen, so the store we hand back reports
        // the MEASURED lostAtStartup rather than the zero we would have had to guess at open time.
        // One unknown-lane warner spans the salvage read and both handles: one boot, one warning.
        const onUnknownLane = warnUnknownLaneOnce();
        const probe = openSqliteStore({ ...opts, dir, reason: 'open_failed_recovered', quarantinedPath }, onUnknownLane);
        let carried = 0;
        let lost = 0;
        try {
          ({ carried, lost } = salvage(quarantinedPath, probe, onUnknownLane));
        } finally {
          probe.close();
        }
        console.warn(
          `[SCRAPE QUEUE] queue store recovered: moved an unusable file aside to ` +
            `${sanitizeForLog(quarantinedPath)} and opened a fresh one — ` +
            `${carried} item(s) carried over, ${lost} lost`
        );
        return openSqliteStore(
          { ...opts, dir, reason: 'open_failed_recovered', quarantinedPath, lostAtStartup: lost },
          onUnknownLane
        );
      } catch {
        // The fresh open failed too — the directory itself is the problem, not the file.
      }
    }
    const detail = openError instanceof Error ? openError.message : String(openError);
    warnNotDurable('open_failed', file, detail);
    return createMemoryQueueStore('open_failed', file);
  }
}
