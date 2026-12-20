/** The ledger of the reader trial: which request may start, and what survives a crash or a second process. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLedger, refusalFor, TrialLedger, type StartedRequest, type TrialOutcome, type TrialRequest } from '../../trial/trialLedger';

const MIN = 60_000;
const T0 = 1_800_000_000_000;
const URL_A = 'https://solarisjapan.com/products/figure';
const want = (round: 1 | 2, cell: 'A' | 'N' | 'B', more: Partial<TrialRequest> = {}): TrialRequest => ({ store: 'solaris', round, cell, attempt: 1, url: URL_A, ...more });

/** `A+` served, `A!` check, `Ax` another refusal, `A-` other with an answer, `A0` no answer, `A?` never recorded; 40 minutes apart from `from`. */
function ledgerOf(round: 1 | 2, text: string, from = T0): StartedRequest[] {
  const outcomes: Record<string, TrialOutcome | null> = { '+': 'served', '!': 'check', x: 'other', '-': 'other', '0': 'other', '?': null };
  const seen: string[] = [];
  return text.split(' ').filter(Boolean).map((item, i) => {
    const [cell, mark] = item as unknown as ['A' | 'N' | 'B', string];
    const startedAt = from + i * 40 * MIN;
    const attempt = seen.includes(cell) ? 2 : 1;
    seen.push(cell);
    return { ...want(round, cell), attempt, id: i, startedAt, endedAt: mark === '?' ? null : startedAt + 1000, outcome: outcomes[mark], status: '0?'.includes(mark) ? null : 200, refused: mark === '?' ? null : '!x'.includes(mark) ? 1 : 0 };
  });
}
const after = (rows: StartedRequest[], ms: number) => rows.at(-1)!.startedAt + ms;
const DAY = 24 * 60 * MIN;

describe('which request may start', () => {
  it.each([
    ['', 1, 'A'], ['A+', 1, 'N'], ['A! N+', 1, 'B'], ['A! N-', 1, 'B'], ['A0', 1, 'N'], ['A?', 1, 'N'], ['Ax N+', 1, 'B'], ['A! N0', 1, 'B'], ['A0 A0 N!', 1, 'B'],
  ] as const)('after "%s", round %d cell %s may', (done, round, cell) => {
    const rows = ledgerOf(1, done);
    expect(refusalFor(rows, want(round, cell), rows.length ? after(rows, 31 * MIN) : T0)).toBeUndefined();
  });

  it.each([
    ['', 'N', /next cell of round 1 is A/], ['A+', 'B', /next cell of round 1 is N/], ['A+', 'A', /already run/], ['A?', 'A', /already run/],
    ['A+ N+ B+', 'B', /already run/], ['A! N!', 'B', /two refusals/], ['A? N!', 'B', /two refusals/], ['A! N?', 'B', /two refusals/],
    ['Ax Nx', 'B', /two refusals/], ['A! Nx', 'B', /two refusals/], ['A! N0 N!', 'B', /two refusals/], ['A0 A! N0 Nx', 'B', /two refusals/],
  ] as const)('after "%s", round 1 cell %s is refused', (done, cell, why) => {
    const rows = ledgerOf(1, done);
    expect(refusalFor(rows, want(1, cell), rows.length ? after(rows, 31 * MIN) : T0)).toMatch(why);
  });

  it('keeps 30 minutes between two requests to one store, from the later of start and end', () => {
    const rows = ledgerOf(1, 'A+');
    expect(refusalFor(rows, want(1, 'N'), T0 + 1000 + 30 * MIN - 1)).toMatch(/30 minutes/);
    expect(refusalFor(rows, want(1, 'N'), T0 + 1000 + 30 * MIN)).toBeUndefined();
    expect(refusalFor(rows, want(1, 'A', { store: 'sentai' }), T0 + 2 * MIN)).toBeUndefined();
  });

  it('lets no request start while another, of either store, may still run', () => {
    const rows = ledgerOf(1, 'A?');
    expect(refusalFor(rows, want(1, 'A', { store: 'sentai' }), T0 + 10 * MIN - 1)).toMatch(/still be running/);
    expect(refusalFor(rows, want(1, 'A', { store: 'sentai' }), T0 + 10 * MIN)).toBeUndefined();
  });

  it('round 2 needs a finished round 1 and 24 hours, and runs B, A, N', () => {
    const full = ledgerOf(1, 'A+ N+ B!');
    expect(refusalFor(full, want(2, 'B'), after(full, DAY - 1))).toMatch(/24 hours/);
    expect(refusalFor(full, want(2, 'B'), after(full, DAY))).toBeUndefined();
    expect(refusalFor(full, want(2, 'A'), after(full, DAY))).toMatch(/next cell of round 2 is B/);
    expect(refusalFor([], want(2, 'B'), T0)).toMatch(/not finished/);
    const part = ledgerOf(1, 'A+ N+');
    expect(refusalFor(part, want(2, 'B'), after(part, DAY))).toMatch(/not finished/);
    const ended = ledgerOf(1, 'A! N!');
    expect(refusalFor(ended, want(2, 'B'), after(ended, DAY))).toBeUndefined();
    const second = [...ended, ...ledgerOf(2, 'B+', T0 + 2 * DAY)];
    expect(refusalFor(second, want(1, 'B'), after(second, 31 * MIN))).toMatch(/round 2 has started/);
  });

  it("round 2's B does not count toward two checks in a row", () => {
    const rows = [...ledgerOf(1, 'A+ N+ B+'), ...ledgerOf(2, 'B! A!', T0 + 2 * DAY)];
    expect(refusalFor(rows, want(2, 'N'), after(rows, 31 * MIN))).toBeUndefined();
  });

  it('attempt 2 only repeats the last cell, and only when no answer came', () => {
    const second = (rows: StartedRequest[], cell: 'A' | 'N' = 'A') => refusalFor(rows, want(1, cell, { attempt: 2 }), rows.length ? after(rows, 31 * MIN) : T0);
    expect(second(ledgerOf(1, 'A0'))).toBeUndefined();
    for (const done of ['A!', 'Ax', 'A?', 'A+', 'A-']) expect(second(ledgerOf(1, done))).toMatch(/got no answer/);
    for (const done of ['', 'A0 A0', 'A0 N+']) expect(second(ledgerOf(1, done))).toMatch(/last cell/);
  });

  it('refuses the 9th request, another URL within a round, and a time in the future', () => {
    const eight = [...ledgerOf(1, 'A0 A0 N0 N+ B+'), ...ledgerOf(2, 'B0 B+ A+', T0 + 2 * DAY)];
    expect(refusalFor(eight.slice(0, 7), want(2, 'A'), after(eight, 0))).toBeUndefined();
    expect(refusalFor(eight, want(2, 'N'), after(eight, 31 * MIN))).toMatch(/all 8/);
    const unrecorded = eight.map((r, i) => (i === 7 ? { ...r, endedAt: null, outcome: null, status: null, refused: null } : r));
    expect(refusalFor(unrecorded, want(2, 'N'), after(eight, 31 * MIN))).toMatch(/all 8/);
    const rows = ledgerOf(1, 'A+');
    expect(refusalFor(rows, want(1, 'N', { url: `${URL_A}-2` }), after(rows, 31 * MIN))).toMatch(/another product URL/);
    expect(refusalFor(rows, want(1, 'N'), T0)).toMatch(/future/);
  });
});

describe('the file', () => {
  let dir: string;
  let path: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'trial-')); path = join(dir, 'ledger.db'); });
  afterEach(() => rmSync(dir, { recursive: true }));

  it('a missing ledger is refused and not created; an existing one is never reset', () => {
    expect(() => TrialLedger.open(path)).toThrow(/no ledger/);
    expect(() => TrialLedger.open(path)).toThrow(/no ledger/);
    createLedger(path);
    TrialLedger.open(path).start(want(1, 'A'), T0);
    expect(() => createLedger(path)).toThrow(/exists already/);
    expect(TrialLedger.open(path).rows()).toHaveLength(1);
  });

  it('a file that is not a trial ledger is refused and left alone', () => {
    writeFileSync(path, 'not a database, but long enough to be read as one');
    expect(() => TrialLedger.open(path)).toThrow(/cannot be read/);
    expect(readFileSync(path, 'utf8')).toMatch(/^not a database/);
    writeFileSync(path, '');
    expect(() => TrialLedger.open(path)).toThrow(/cannot be read/);
  });

  it('a ledger of another version is refused', () => {
    createLedger(path);
    const db = new DatabaseSync(path);
    db.exec('PRAGMA user_version = 2');
    db.close();
    expect(() => TrialLedger.open(path)).toThrow(/cannot be read/);
  });

  it('a ledger with a damaged part is refused, also when its rows still read', () => {
    createLedger(path);
    const ledger = TrialLedger.open(path);
    ledger.start(want(1, 'A'), T0);
    ledger.close();
    const db = new DatabaseSync(path);
    const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'index'").get() as { rootpage: number };
    const { page_size } = db.prepare('PRAGMA page_size').get() as { page_size: number };
    db.close();
    const bytes = readFileSync(path);
    bytes.fill(0, (rootpage - 1) * page_size, rootpage * page_size);
    writeFileSync(path, bytes);
    const raw = new DatabaseSync(path);
    expect(raw.prepare('SELECT * FROM started ORDER BY id').all()).toHaveLength(1);
    raw.close();
    expect(() => TrialLedger.open(path)).toThrow(/cannot be read/);
  });

  it('every write is forced to the disk', () => {
    createLedger(path);
    const { db } = TrialLedger.open(path) as unknown as { db: DatabaseSync };
    expect(db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 3 });
  });

  it('a slot is on disk when start returns: a process that dies leaves it used, and a retry is refused', () => {
    createLedger(path);
    const first = TrialLedger.open(path);
    first.start(want(1, 'A'), T0); // and never finished
    const retry = TrialLedger.open(path);
    expect(retry.rows()).toMatchObject([{ cell: 'A', endedAt: null, outcome: null }]);
    expect(() => retry.start(want(1, 'A'), T0 + 1000)).toThrow(/still be running/);
    expect(() => retry.start(want(1, 'A'), T0 + DAY)).toThrow(/already run/);
    expect(retry.rows()).toHaveLength(1);
  });

  it('while another process holds the write lock, nothing starts', () => {
    createLedger(path);
    const other = new DatabaseSync(path);
    other.exec('BEGIN IMMEDIATE');
    expect(() => TrialLedger.open(path).start(want(1, 'A'), T0)).toThrow(/in use/);
    other.exec('ROLLBACK');
    other.close();
  });

  it('a slot that cannot be written is refused', () => {
    createLedger(path);
    const ledger = TrialLedger.open(path);
    expect(() => ledger.start({ ...want(1, 'A'), url: null as unknown as string }, T0)).toThrow(/cannot be written/);
    expect(ledger.rows()).toHaveLength(0);
  });

  it('a result is recorded once', () => {
    createLedger(path);
    const ledger = TrialLedger.open(path);
    const id = ledger.start(want(1, 'A'), T0);
    ledger.finish(id, { outcome: 'other', status: 403, refused: true }, T0 + 5);
    expect(ledger.rows()).toMatchObject([{ outcome: 'other', status: 403, refused: 1, endedAt: T0 + 5 }]);
    expect(() => ledger.finish(id, { outcome: 'served', status: 200, refused: false }, T0 + 6)).toThrow(/not recorded/);
    ledger.close();
  });
});
