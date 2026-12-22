/**
 * U6 L6: the crawler names its sweep on every list read that belongs to one (`x-list-sweep: <sweep.startedAt>`), and
 * flags the page-1 read that would start one (`x-list-sweep-start: 1`, the id then being that read's askedAt). Lone
 * reads carry neither. The headers are read off the request the crawler handed to fetch, never off the url.
 * Simulated clock, fake scraper, real ChallengeCooldown (listTurnWorld).
 */
import { createEmptyLedger, type Ledger } from '../../crawler/ledger';
import { idRun, itemUrl, type EngineCall } from '../helpers/pagedCatalogEngine';
import { DAY_MS, HOUR_MS, T0, makeWorld } from '../helpers/listTurnWorld';

const iso = (ms: number): string => new Date(ms).toISOString();
const SOLARIS = { stores: ['solaris'], listTurn: { solaris: { fixed: 1, sweep: 2 } } };

const ledgerOf = (siteId: string, ids: string[], turn?: unknown): Ledger => {
  const l = createEmptyLedger(siteId);
  for (const id of ids) l.enqueued[id] = { at: iso(T0 - 30 * DAY_MS), collectUrl: itemUrl(siteId, id) };
  if (turn !== undefined) (l.recent as Record<string, unknown>).listTurn = turn;
  return l;
};

type Read = { page: number; sweep?: string; start?: string };
const reads = (calls: EngineCall[], store: string): Read[] =>
  calls
    .filter((c) => c.method === 'GET' && c.store === store)
    .map((c) => ({
      page: c.page!,
      ...(c.headers?.['x-list-sweep'] !== undefined ? { sweep: c.headers['x-list-sweep'] } : {}),
      ...(c.headers?.['x-list-sweep-start'] !== undefined ? { start: c.headers['x-list-sweep-start'] } : {}),
    }));

describe('L6: sweep stamping over 48 simulated hours', () => {
  it('Sentai 0:1: every read is a sweep read; each sweep\'s pages (the confirming one too) share its id, and only its page 1 is flagged a start', async () => {
    const spec = { pageSize: 250, items: idRun('p', 100_000, 445) };
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items) } });
    const all: Read[] = [];
    const starts: string[] = [];
    for (let h = 0; h < 48; h++) {
      w.at(h);
      const p = await w.pass();
      all.push(...reads(p.calls, 'sentai'));
      const started = w.turn()?.sweep?.startedAt ?? w.turn()?.last?.startedAt;
      if (reads(p.calls, 'sentai').some((r) => r.start === '1')) starts.push(started);
    }
    expect(all).toHaveLength(48);
    // The id never comes from the url.
    expect(w.engine.calls.every((c) => !c.line.includes('sweep'))).toBe(true);
    // First sweep: 1, 2, 3 (3 confirms the short page 2) under the id of the read of page 1, asked at pass 0.
    expect(all.slice(0, 3)).toEqual([
      { page: 1, sweep: iso(T0), start: '1' },
      { page: 2, sweep: iso(T0) },
      { page: 3, sweep: iso(T0) },
    ]);
    // Then sweeps of 1, 2: each page 1 starts a new id (its own askedAt), page 2 shares it.
    for (let i = 3; i + 1 < 48; i += 2) {
      expect(all[i]).toEqual({ page: 1, sweep: iso(T0 + i * HOUR_MS), start: '1' });
      expect(all[i + 1]).toEqual({ page: 2, sweep: iso(T0 + i * HOUR_MS) });
    }
    expect(all[47]).toEqual({ page: 1, sweep: iso(T0 + 47 * HOUR_MS), start: '1' });
    // Each id the crawler sent is the startedAt its ledger kept; never reused.
    expect(new Set(all.filter((r) => r.start).map((r) => r.sweep)).size).toBe(all.filter((r) => r.start).length);
    expect(starts).toEqual(all.filter((r) => r.start).map((r) => r.sweep));
  });

  it('Solaris 1:2: page 1 starts the first sweep, then is a LONE read (no header) while the sweep is under way', async () => {
    const spec = { pageSize: 10, items: idRun('p', 100_000, 10 * 9 + 5) };
    const w = makeWorld({ solaris: spec }, { cfg: SOLARIS, ledgers: { solaris: ledgerOf('solaris', spec.items) } });
    const byPass: Read[][] = [];
    for (let h = 0; h < 6; h++) {
      w.at(h);
      byPass.push(reads((await w.pass()).calls, 'solaris'));
    }
    const id = iso(T0);
    expect(byPass[0]).toEqual([{ page: 1, sweep: id, start: '1' }, { page: 2, sweep: id }, { page: 3, sweep: id }]);
    expect(byPass[1]).toEqual([{ page: 1 }, { page: 4, sweep: id }, { page: 5, sweep: id }]);
    expect(byPass[4]).toEqual([{ page: 1 }, { page: 10, sweep: id }, { page: 11, sweep: id }]);
    // Pass 5: the sweep ended at pass 4 (short 10, empty 11), so page 1 starts the next one with that pass's id.
    expect(byPass[5]).toEqual([{ page: 1, sweep: iso(T0 + 5 * HOUR_MS), start: '1' }, { page: 2, sweep: iso(T0 + 5 * HOUR_MS) }, { page: 3, sweep: iso(T0 + 5 * HOUR_MS) }]);
  });
});

describe('L6: retries, refusals and restarts keep or renew the id as the ledger does', () => {
  const spec = { pageSize: 10, items: idRun('p', 100_000, 45) };

  it('a sweep-start read that fails starts no sweep: the next pass asks page 1 again under a NEW id', async () => {
    let fail = true;
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items) }, reply: (_s, page) => (fail && page === 1 ? { status: 502, body: { error: 'catalog failed', reason: 'store answered 403' } } : undefined) });
    w.at(0);
    expect(reads((await w.pass()).calls, 'sentai')).toEqual([{ page: 1, sweep: iso(T0), start: '1' }]);
    expect(w.turn()?.sweep).toBeUndefined();
    fail = false;
    w.at(1);
    expect(reads((await w.pass()).calls, 'sentai')).toEqual([{ page: 1, sweep: iso(T0 + HOUR_MS), start: '1' }]);
    expect(w.turn()?.sweep?.startedAt).toBe(iso(T0 + HOUR_MS));
  });

  it('an empty page 1 starts no sweep: the next pass is a new id', async () => {
    let empty = true;
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items) }, reply: (s, page) => (empty && page === 1 ? { status: 200, body: { siteId: s, page, items: [], hasMore: false, count: 0 } } : undefined) });
    w.at(0);
    await w.pass();
    empty = false;
    w.at(1);
    expect(reads((await w.pass()).calls, 'sentai')).toEqual([{ page: 1, sweep: iso(T0 + HOUR_MS), start: '1' }]);
  });

  it('a sweep page that failed is asked again on the next pass under the SAME id, never flagged a start', async () => {
    let failing = 0;
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items) }, reply: (_s, page) => (page === 2 && failing-- > 0 ? { status: 502, body: { error: 'catalog failed', reason: 'challenge page' } } : undefined) });
    w.at(0);
    await w.pass();
    failing = 2;
    w.at(1);
    await w.pass();
    w.at(2);
    await w.pass();
    // Passes 1 and 2 asked page 2 and it failed: same id both times.
    expect(reads(w.engine.calls, 'sentai')).toEqual([
      { page: 1, sweep: iso(T0), start: '1' },
      { page: 2, sweep: iso(T0) },
      { page: 2, sweep: iso(T0) },
    ]);
    expect(w.turn()?.sweep).toMatchObject({ next: 2, fails: 2, startedAt: iso(T0) });
    w.at(3);
    await w.pass();
    expect(reads(w.engine.calls, 'sentai').slice(3)).toEqual([{ page: 2, sweep: iso(T0) }]);
    expect(w.turn()?.sweep).toMatchObject({ next: 3, startedAt: iso(T0) });
  });

  it('a page the sweep stays on (new products not all posted) is re-read under the same id', async () => {
    let refuse = true;
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items) }, ingest: () => (refuse ? { status: 503 } : undefined) });
    w.engine.prepend('sentai', ['new1']);
    w.at(0);
    await w.pass();
    w.at(1);
    await w.pass();
    refuse = false;
    w.at(2);
    await w.pass();
    expect(reads(w.engine.calls, 'sentai')).toEqual([
      { page: 1, sweep: iso(T0), start: '1' },
      { page: 1, sweep: iso(T0) },
      { page: 1, sweep: iso(T0) },
    ]);
    expect(w.turn()?.sweep).toMatchObject({ next: 2, startedAt: iso(T0) });
  });

  it('a restart (the ledger read back by a new process) keeps the id', async () => {
    const w1 = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items) } });
    w1.at(0);
    await w1.pass();
    const saved = JSON.parse(JSON.stringify(w1.ledgers.files.get('sentai'))) as Ledger;
    const w2 = makeWorld({ sentai: spec }, { ledgers: { sentai: saved } });
    w2.at(1);
    expect(reads((await w2.pass()).calls, 'sentai')).toEqual([{ page: 2, sweep: iso(T0) }]);
  });

  it('a sweep older than 14 days ends; the next read starts a new id', async () => {
    const hour = { start: iso(T0 - HOUR_MS), reads: 0, posts: 0 };
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items, { hour, sweep: { next: 3, startedAt: iso(T0 - 15 * DAY_MS) } }) } });
    w.at(0);
    expect(reads((await w.pass()).calls, 'sentai')).toEqual([{ page: 1, sweep: iso(T0), start: '1' }]);
  });

  it('a damaged sweep starts again at page 1 under a new id', async () => {
    const hour = { start: iso(T0 - HOUR_MS), reads: 0, posts: 0 };
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items, { hour, sweep: { next: 'x', startedAt: 'never' } }) } });
    w.at(0);
    expect(reads((await w.pass()).calls, 'sentai')).toEqual([{ page: 1, sweep: iso(T0), start: '1' }]);
  });

  it('an F2-skipped page sends no read; the page read in its place carries the sweep id', async () => {
    const hour = { start: iso(T0 - HOUR_MS), reads: 0, posts: 0 };
    const started = iso(T0 - DAY_MS);
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items, { hour, sweep: { next: 3, startedAt: started }, failedPages: [{ page: 3, sweeps: 2 }] }) } });
    w.at(0);
    expect(reads((await w.pass()).calls, 'sentai')).toEqual([{ page: 4, sweep: started }]);
  });

  it('a store outside the list turn (recent and backfill phases) sends no sweep header', async () => {
    const w = makeWorld({ other: spec }, { cfg: { stores: ['other'], listTurn: {} } });
    w.at(0);
    const got = reads((await w.pass()).calls, 'other');
    expect(got.length).toBeGreaterThan(0);
    expect(got.every((r) => r.sweep === undefined && r.start === undefined)).toBe(true);
  });
});
