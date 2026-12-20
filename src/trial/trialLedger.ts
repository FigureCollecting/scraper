/**
 * trialLedger — the record of every request the reader trial has started, and the rules that decide whether
 * one more may start.
 *
 * One SQLite file. A slot is taken in ONE write transaction (read, judge, insert, commit) BEFORE the request
 * leaves, so a crash after it leaves the slot used, and of two processes at once only one gets it. A file that
 * is missing is never created here: on a fresh volume a retried Job would otherwise start again from zero.
 */
import { closeSync, existsSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type TrialStore = 'sentai' | 'solaris';
export type TrialCell = 'A' | 'N' | 'B';
export type TrialRound = 1 | 2;
export type TrialOutcome = 'served' | 'check' | 'other';

export interface TrialRequest {
  store: TrialStore;
  round: TrialRound;
  cell: TrialCell;
  /** 2 only to repeat a run that got no answer at all. Never a way to ask again after an answer. */
  attempt: 1 | 2;
  url: string;
}

export interface StartedRequest extends TrialRequest {
  id: number;
  startedAt: number;
  /** Null until the result is recorded: the request then counts as used AND as a check. */
  endedAt: number | null;
  outcome: TrialOutcome | null;
  /** Null when no answer came. An answer whose body was cut has one. */
  status: number | null;
  /** 1 when the answer turned the reader away: the stores' check, a Cloudflare page, or a refusing status. */
  refused: 0 | 1 | null;
}

export interface TrialResult {
  outcome: TrialOutcome;
  status: number | null;
  refused: boolean;
}

const MINUTE = 60_000;
/** Requests started per store, for the whole trial. */
export const MAX_REQUESTS = 8;
/** Between two requests to one store. */
export const CELL_GAP_MS = 30 * MINUTE;
/** Round 2 runs on another day. */
export const ROUND_GAP_MS = 24 * 60 * MINUTE;
/** A request of either store without a result this recent is still running. */
export const RUNNING_MS = 10 * MINUTE;
export const ORDER: Readonly<Record<TrialRound, readonly TrialCell[]>> = { 1: ['A', 'N', 'B'], 2: ['B', 'A', 'N'] };

const countsAsRefusal = (r: StartedRequest): boolean => r.outcome === null || r.outcome === 'check' || r.refused === 1;
const gotNoAnswer = (r: StartedRequest): boolean => r.outcome === 'other' && r.status === null;

/**
 * Two refusals in a row end a round. Round 2's B is left out (it is expected to be refused), and so is a run
 * without any answer: it neither counts nor starts the count again.
 */
function endedByRefusals(round: readonly StartedRequest[]): boolean {
  const counted = round.filter(r => !(r.round === 2 && r.cell === 'B') && !gotNoAnswer(r));
  return counted.some((r, i) => i > 0 && countsAsRefusal(r) && countsAsRefusal(counted[i - 1]));
}

/** Why `want` may not start now, or undefined when it may. `rows` is the whole ledger, oldest first. */
export function refusalFor(rows: readonly StartedRequest[], want: TrialRequest, now: number): string | undefined {
  if (rows.some(r => Math.max(r.startedAt, r.endedAt ?? 0) > now)) return 'the ledger holds a time in the future';
  if (rows.some(r => r.endedAt === null && now - r.startedAt < RUNNING_MS)) return 'another request may still be running';
  const mine = rows.filter(r => r.store === want.store);
  if (mine.length >= MAX_REQUESTS) return `all ${MAX_REQUESTS} requests of this store are used`;
  const latest = mine.at(-1);
  if (latest && now - Math.max(latest.startedAt, latest.endedAt ?? 0) < CELL_GAP_MS) return 'less than 30 minutes since the last request to this store';

  const order = ORDER[want.round];
  const round = mine.filter(r => r.round === want.round);
  if (want.round === 1 && mine.some(r => r.round === 2)) return 'round 2 has started';
  if (want.round === 2 && round.length === 0) {
    const first = mine.filter(r => r.round === 1);
    const last = first.at(-1);
    if (!last || (last.cell !== ORDER[1].at(-1) && !endedByRefusals(first))) return 'round 1 is not finished';
    if (now - last.startedAt < ROUND_GAP_MS) return 'round 2 runs at least 24 hours after round 1';
  }
  if (endedByRefusals(round)) return 'two refusals in a row ended this round';
  if (round.some(r => r.url !== want.url)) return 'this round uses another product URL';

  const last = round.at(-1);
  if (want.attempt === 2) {
    if (!last || last.cell !== want.cell || last.attempt !== 1) return 'attempt 2 only repeats the last cell';
    return gotNoAnswer(last) ? undefined : 'attempt 2 is only for a run that got no answer';
  }
  if (round.some(r => r.cell === want.cell)) return 'this cell has already run in this round';
  const next = last ? order[order.indexOf(last.cell) + 1] : order[0];
  return next === want.cell ? undefined : `the next cell of round ${want.round} is ${next}`;
}

/** The ledger refused the request. Nothing was sent and no slot was used. */
export class TrialRefused extends Error {}

const SCHEMA = `
  CREATE TABLE started (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store TEXT NOT NULL CHECK (store IN ('sentai','solaris')),
    round INTEGER NOT NULL CHECK (round IN (1,2)),
    cell TEXT NOT NULL CHECK (cell IN ('A','N','B')),
    attempt INTEGER NOT NULL CHECK (attempt IN (1,2)),
    url TEXT NOT NULL,
    startedAt INTEGER NOT NULL,
    endedAt INTEGER,
    outcome TEXT CHECK (outcome IN ('served','check','other')),
    status INTEGER,
    refused INTEGER CHECK (refused IN (0,1)),
    UNIQUE (store, round, cell, attempt)
  ) STRICT;
  PRAGMA user_version = 1;`;

/** Create an empty ledger. Refuses an existing file, so it can never reset a count. */
export function createLedger(path: string): void {
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch {
    throw new TrialRefused('the ledger file exists already or cannot be created');
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(SCHEMA);
  } finally {
    db.close();
  }
}

export class TrialLedger {
  private constructor(private readonly db: DatabaseSync) {}

  static open(path: string): TrialLedger {
    if (!existsSync(path)) throw new TrialRefused('there is no ledger at this path');
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path, { timeout: 5000 });
      db.exec('PRAGMA synchronous = EXTRA');
      const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
      const check = db.prepare('PRAGMA quick_check').get() as { quick_check: string };
      if (version.user_version !== 1 || check.quick_check !== 'ok') throw new Error('not a trial ledger');
      db.prepare('SELECT id, store, round, cell, attempt, url, startedAt, endedAt, outcome, status, refused FROM started').all();
      return new TrialLedger(db);
    } catch {
      db?.close();
      throw new TrialRefused('the ledger cannot be read');
    }
  }

  rows(): StartedRequest[] {
    return this.db.prepare('SELECT * FROM started ORDER BY id').all() as unknown as StartedRequest[];
  }

  /** Take the slot, on disk, before the request leaves. Throws {@link TrialRefused} when the rules say no. */
  start(want: TrialRequest, now: number): number {
    try {
      this.db.exec('BEGIN IMMEDIATE');
    } catch {
      throw new TrialRefused('the ledger is in use or cannot be written');
    }
    try {
      const refusal = refusalFor(this.rows(), want, now);
      if (refusal !== undefined) throw new TrialRefused(refusal);
      const { lastInsertRowid } = this.db
        .prepare('INSERT INTO started (store, round, cell, attempt, url, startedAt) VALUES (?, ?, ?, ?, ?, ?)')
        .run(want.store, want.round, want.cell, want.attempt, want.url, now);
      this.db.exec('COMMIT');
      return Number(lastInsertRowid);
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err instanceof TrialRefused ? err : new TrialRefused('the ledger cannot be written');
    }
  }

  /** Record the result of a started request, once. */
  finish(id: number, { outcome, status, refused }: TrialResult, now: number): void {
    const { changes } = this.db
      .prepare('UPDATE started SET endedAt = ?, outcome = ?, status = ?, refused = ? WHERE id = ? AND endedAt IS NULL')
      .run(now, outcome, status, refused ? 1 : 0, id);
    if (Number(changes) !== 1) throw new Error('the result was not recorded');
  }

  close(): void {
    this.db.close();
  }
}
