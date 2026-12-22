/**
 * LIST-TURN (CRAWLER_LIST_TURN): for the stores it names, a pass reads the fixed first pages and the next pages
 * of a sweep over the whole list, never re-reads a known product, and posts no new product while the store's
 * last stop was not followed by a clean record read. Simulated clock, fake scraper, real ChallengeCooldown.
 */
import { loadCrawlerConfig } from '../../crawler/config';
import { createHealthChallengeReader, readListTurn, recordHoldOf } from '../../crawler/listTurn';
import { createEmptyLedger, createMemoryLedgerStore, type Ledger } from '../../crawler/ledger';
import { idRun, itemUrl } from '../helpers/pagedCatalogEngine';
import { DAY_MS, HOUR_MS, T0, makeWorld } from '../helpers/listTurnWorld';
import { logger } from '../../utils/logger';

const iso = (ms: number): string => new Date(ms).toISOString();

const ledgerOf = (siteId: string, ids: string[], turn?: unknown, at = T0 - 30 * DAY_MS): Ledger => {
  const l = createEmptyLedger(siteId);
  for (const id of ids) l.enqueued[id] = { at: iso(at), collectUrl: itemUrl(siteId, id) };
  if (turn !== undefined) (l.recent as Record<string, unknown>).listTurn = turn;
  return l;
};

/** A store of `pages` pages of `size`, the last one holding `last` ids. */
const catalog = (pages: number, size = 10, last = size - 1) => ({ pageSize: size, items: idRun('p', 100_000, (pages - 1) * size + last) });
const hourOf = (ms: number): string => iso(Math.floor(ms / HOUR_MS) * HOUR_MS);
const SOLARIS = { stores: ['solaris'], listTurn: { solaris: { fixed: 1, sweep: 2 } } };

/** A world whose store already knows every product on its list. */
const knownWorld = (pages: number, opts: Parameters<typeof makeWorld>[1] = {}, turn?: unknown) => {
  const spec = catalog(pages);
  return makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items, turn) }, ...opts });
};

describe('1. the requests of 48 simulated hours', () => {
  it('Sentai at 0:1 makes 24 list reads a day, pages 1, 2, 3 (the empty page confirms the short one), then 1, 2, and no record read of a known product', async () => {
    const spec = { pageSize: 250, items: idRun('p', 100_000, 445) };
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items) } });
    for (let h = 0; h < 48; h++) {
      w.at(h);
      await w.pass();
    }
    expect(w.engine.pages('sentai')).toEqual([1, 2, 3, ...Array.from({ length: 45 }, (_, i) => (i % 2) + 1)]);
    expect(w.engine.posted('sentai')).toEqual([]);
    // The one empty page has nothing to post, so it asks nothing.
    expect(w.healthReads()).toBe(47);
  });

  it('Solaris at 1:2 makes 72 a day: page 1 plus the next two sweep pages, ascending', async () => {
    const spec = catalog(98);
    const w = makeWorld({ solaris: spec }, { cfg: SOLARIS, ledgers: { solaris: ledgerOf('solaris', spec.items) } });
    const perDay = [0, 0];
    for (let h = 0; h < 48; h++) {
      w.at(h);
      const p = await w.pass();
      expect(p.pages('solaris')).toEqual([1, 2 * h + 2, 2 * h + 3]);
      perDay[Math.floor(h / 24)] += p.pages('solaris').length;
    }
    expect(perDay).toEqual([72, 72]);
    // Pass 49 reads the short last page and the empty one after it, and ends the sweep; the next pass starts a new one.
    w.at(48);
    const end = await w.pass();
    expect(end.pages('solaris')).toEqual([1, 98, 99]);
    expect(end.store('solaris').listTurn).toMatchObject({ sweepEnded: { pages: 98, end: 'end' }, sweepPage: null });
    w.at(49);
    expect((await w.pass()).pages('solaris')).toEqual([1, 2, 3]);
  });

  it('Solaris at 1:4 makes 120 a day', async () => {
    const spec = catalog(120, 10);
    const w = makeWorld({ solaris: spec }, { cfg: { ...SOLARIS, listTurn: { solaris: { fixed: 1, sweep: 4 } } }, ledgers: { solaris: ledgerOf('solaris', spec.items) } });
    for (let h = 0; h < 24; h++) {
      w.at(h);
      await w.pass();
    }
    expect(w.engine.pages('solaris')).toHaveLength(120);
  });

  it('a denied day: the list goes on, a stop costs only the passes it covers, and no record read is sent', async () => {
    const w = knownWorld(2);
    w.engine.prepend('sentai', ['new1']);
    // The driver's refused trials, 36 h apart, each just before a pass: the stop covers that one pass.
    const refused = [0, 36, 72];
    const lost: number[] = [];
    const perDay = [0, 0, 0, 0];
    for (let h = 0; h < 96; h++) {
      w.at(h);
      if (refused.includes(h)) {
        w.clock.set(w.clock.now() - 13 * 60_000);
        w.cooldown.open('sentai.test', 'browser check via impersonate transport', 'impersonate');
        w.at(h);
      }
      const p = await w.pass();
      expect(p.posts()).toEqual([]);
      if (p.pages().length === 0) lost.push(h);
      perDay[Math.floor(h / 24)] += p.pages().length;
    }
    expect(lost).toEqual(refused);
    expect(perDay).toEqual([23, 23, 24, 23]);
  });

  it.each([
    [24, [30, 60, 120, 240, 360, 360]],
    [24.49, [30, 60, 120, 240, 360, 360]],
    [24.5, [30, 30, 30, 30, 30, 30]],
    [36, [30, 30, 30, 30, 30, 30]],
  ])('refused trials every %i h open stops of %j minutes', (hours, expected) => {
    const w = knownWorld(1);
    const minutes = expected.map((_, i) => {
      w.at(i * hours);
      const e = w.cooldown.open('sentai.test', 'browser check', 'impersonate');
      return (e.until - e.openedAt) / 60_000;
    });
    expect(minutes).toEqual(expected);
  });
});

describe('2. a page that was not served', () => {
  it.each([
    ['refused', { status: 502, body: { error: 'catalog failed', reported: true } }],
    ['cooling', { status: 503, body: { error: 'cooldown', remainingMs: 1000 } }],
    ['not a list', { status: 200, body: { nothing: true } }],
  ])('%s: asked again on the next pass, never skipped or counted', async (_label, bad) => {
    let broken = true;
    const w = knownWorld(4, { reply: (_s, page) => (broken && page === 2 ? bad : undefined) });
    expect((await w.pass()).pages()).toEqual([1]);
    for (const h of [1, 2]) {
      w.at(h);
      const p = await w.pass();
      expect(p.pages()).toEqual([2]);
      expect(p.store().listTurn).toMatchObject({ pages: [], sweepPage: 2 });
      expect(p.store().pagesFetched).toBe(0);
    }
    broken = false;
    w.at(3);
    const p = await w.pass();
    expect(p.store().listTurn).toMatchObject({ pages: [2], sweepPage: 3 });
  });

  it('a failed page 1 starts no sweep and stops the pass', async () => {
    let broken = true;
    const spec = catalog(5);
    const w = makeWorld({ solaris: spec }, { cfg: SOLARIS, ledgers: { solaris: ledgerOf('solaris', spec.items) }, reply: () => (broken ? { status: 502, body: {} } : undefined) });
    const p = await w.pass();
    expect(p.pages('solaris')).toEqual([1]);
    expect(w.turn('solaris')?.sweep).toBeUndefined();
    broken = false;
    w.at(1);
    expect((await w.pass()).pages('solaris')).toEqual([1, 2, 3]);
  });

  it('a failed page 1 in the middle of a sweep keeps the sweep where it was', async () => {
    let broken = false;
    const spec = catalog(9);
    const w = makeWorld({ solaris: spec }, { cfg: SOLARIS, ledgers: { solaris: ledgerOf('solaris', spec.items) }, reply: () => (broken ? { status: 502, body: {} } : undefined) });
    await w.pass();
    broken = true;
    w.at(1);
    expect((await w.pass()).pages('solaris')).toEqual([1]);
    broken = false;
    w.at(2);
    expect((await w.pass()).pages('solaris')).toEqual([1, 4, 5]);
  });

  it.each([
    ['an empty page 1', { status: 200, body: { items: [], hasMore: false } }],
    ['a page cap answer on page 1', { status: 200, body: { items: [], hasMore: false, pageCap: true } }],
  ])('%s starts no sweep and ends none', async (_label, reply) => {
    const w = makeWorld({ sentai: catalog(3) }, { reply: () => reply });
    const p = await w.pass();
    expect(p.pages()).toEqual([1]);
    expect(w.turn()).not.toHaveProperty('sweep');
    expect(w.turn()).not.toHaveProperty('last');
  });
});

describe('3. stops, restarts, clocks and a damaged cursor', () => {
  it('a sweep keeps its start time and its place across passes', async () => {
    const w = knownWorld(4);
    await w.pass();
    w.at(1);
    await w.pass();
    expect(w.turn()?.sweep).toEqual({ next: 3, startedAt: iso(T0) });
    w.at(2);
    await w.pass();
    w.at(3);
    await w.pass();
    // Page 4 is short; page 5 confirms it.
    expect(w.turn()?.sweep).toMatchObject({ next: 5, end: 4 });
    w.at(4);
    await w.pass();
    expect(w.turn()).toMatchObject({ last: { startedAt: iso(T0), endedAt: iso(T0 + 4 * HOUR_MS), pages: 4, end: 'end' } });
    expect(w.turn()).not.toHaveProperty('sweep');
  });

  it('killed at any request and run again in the same hour: never more list reads or record posts than the caps', async () => {
    const spec = catalog(9);
    // As many new products as the cap, so the pass goes on to its sweep pages.
    const fresh = idRun('n', 50, 5);
    let total = 0;
    for (let kill = 0; ; kill++) {
      const lines: string[] = [];
      let copy: Ledger | undefined;
      const start = { solaris: ledgerOf('solaris', spec.items) };
      const cfg = { ...SOLARIS, storeEnqueueCaps: { solaris: 5 } };
      const items = [...fresh, ...spec.items];
      const first: ReturnType<typeof makeWorld> = makeWorld({ solaris: { ...spec, items } }, {
        cfg,
        ledgers: start,
        onRequest: (line) => {
          // The ledger as it is on disk at the moment request number `kill` leaves.
          if (lines.length === kill) copy = JSON.parse(JSON.stringify(first.ledgers.files.get('solaris'))) as Ledger;
          lines.push(line);
        },
      });
      await first.pass();
      if (copy === undefined) {
        total = lines.length;
        break;
      }
      const second = makeWorld({ solaris: { ...spec, items } }, { cfg, ledgers: { solaris: copy }, start: T0 + 5 * 60_000 });
      await second.pass();
      // The requests up to and including the killed one were sent.
      const sent = lines.slice(0, kill + 1);
      expect(sent.filter((l) => l.startsWith('GET /catalog')).length + second.engine.pages('solaris').length).toBeLessThanOrEqual(3);
      expect(sent.filter((l) => l.startsWith('POST')).length + second.engine.posted('solaris').length).toBeLessThanOrEqual(5);
    }
    expect(total).toBe(3 + 5 + 1);
  });

  it('a second pass in the same hour reads nothing and posts nothing', async () => {
    const w = knownWorld(4);
    await w.pass();
    w.engine.prepend('sentai', ['late']);
    w.clock.set(T0 + 20 * 60_000);
    const p = await w.pass();
    expect(p.calls).toEqual([]);
    expect(p.store().listTurn).toMatchObject({ hourSpent: true, sweepPage: 2 });
  });

  it('no page is asked for when the reservation cannot be saved', async () => {
    const w = knownWorld(4);
    const p = await w.pass({}, { ledgerStore: { load: w.ledgers.load, save: async () => { throw new Error('disk full'); } } });
    expect(p.calls).toEqual([]);
    expect(p.store().errors).toBe(1);
  });

  it('nothing is posted when the posts cannot be counted first', async () => {
    const w = makeWorld({ sentai: catalog(2) });
    let saves = 0;
    const p = await w.pass({}, { ledgerStore: { load: w.ledgers.load, save: async () => { if (++saves > 1) throw new Error('disk full'); } } });
    expect(p.pages()).toEqual([1]);
    expect(p.posts()).toEqual([]);
  });

  it('a clock set back costs passes, never extra requests; one far ahead does not block the store', async () => {
    const w = knownWorld(4);
    await w.pass();
    w.clock.set(T0 - 5 * HOUR_MS);
    expect((await w.pass()).calls).toEqual([]);
    expect(w.turn()?.hour).toMatchObject({ start: hourOf(T0 - 5 * HOUR_MS) });
    w.clock.set(T0 - 4 * HOUR_MS);
    expect((await w.pass()).pages()).toEqual([2]);
    w.clock.set(T0 + 400 * DAY_MS);
    await w.pass();
    w.clock.set(T0 + HOUR_MS);
    expect((await w.pass()).calls).toEqual([]);
    w.clock.set(T0 + 2 * HOUR_MS);
    expect((await w.pass()).pages()).toHaveLength(1);
  });

  it.each([
    ['page 0', { next: 0, startedAt: iso(T0) }],
    ['page 101', { next: 101, startedAt: iso(T0) }],
    ['a text page', { next: '3', startedAt: iso(T0) }],
    ['no start time', { next: 3 }],
    ['an unreadable start time', { next: 3, startedAt: 'yesterday' }],
    ['a start two days ahead', { next: 3, startedAt: iso(T0 + 2 * DAY_MS) }],
    ['a text fail count', { next: 3, startedAt: iso(T0), fails: 'x' }],
    ['a negative stay count', { next: 3, startedAt: iso(T0), stay: -1 }],
    ['a pending end that is not the page before', { next: 3, startedAt: iso(T0), end: 1 }],
    ['a list', [3]],
    ['null', null],
  ])('a damaged cursor (%s) restarts the sweep at page 1, says so, and sends one page', async (_label, sweep) => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const w = knownWorld(4, {}, { sweep, hour: { start: hourOf(T0 - HOUR_MS), reads: 1, posts: 0 } });
    expect((await w.pass()).pages()).toEqual([1]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('list turn'), expect.objectContaining({ siteId: 'sentai', problems: ['sweep'] }));
  });

  it.each([
    ['the whole note is a text', 'x', ['state']],
    ['the whole note is a list', [], ['state']],
    ['the whole note is null', null, ['state']],
    ['no hour', { sweep: { next: 3, startedAt: iso(T0) } }, ['hour']],
    ['a text count', { hour: { start: hourOf(T0), reads: '0', posts: 0 } }, ['hour']],
    ['a negative count', { hour: { start: hourOf(T0), reads: -5, posts: 0 } }, ['hour']],
    ['no post count', { hour: { start: hourOf(T0), reads: 0 } }, ['hour']],
    ['an unreadable hour', { hour: { start: 'x', reads: 0, posts: 0 } }, ['hour']],
  ])('damaged request counts (%s) count this hour as spent: nothing now, one page next hour', async (_label, turn, problems) => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const w = knownWorld(4, {}, turn);
    expect((await w.pass()).calls).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('list turn'), expect.objectContaining({ problems }));
    w.at(1);
    expect((await w.pass()).pages()).toHaveLength(1);
  });

  it('a sweep 14 days old ends as incomplete, with an info line and no damage warning, and the next sweep starts at page 1', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const info = jest.spyOn(logger, 'info').mockImplementation(() => undefined);
    const w = knownWorld(9, {}, { sweep: { next: 7, startedAt: iso(T0 - 14 * DAY_MS - 1) }, hour: { start: hourOf(T0 - HOUR_MS), reads: 1, posts: 0 } });
    const p = await w.pass();
    expect(p.pages()).toEqual([1]);
    expect(w.turn()?.last).toEqual({ startedAt: iso(T0 - 14 * DAY_MS - 1), endedAt: iso(T0), pages: 6, end: 'incomplete' });
    expect(warn.mock.calls.filter(([m]) => String(m).includes('damaged'))).toEqual([]);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('older than 14 days'), expect.objectContaining({ siteId: 'sentai', page: 7 }));
  });

  it('a cursor in good order is not reported, and a sweep 13 days old goes on', () => {
    const good = { sweep: { next: 100, startedAt: iso(T0 - 13 * DAY_MS), fails: 2, stay: 23, end: 99 }, hour: { start: hourOf(T0), reads: 2, posts: 1 }, hold: { since: iso(T0), state: 'denied' }, last: { startedAt: iso(T0), endedAt: iso(T0), pages: 3, end: 'end' } };
    expect(readListTurn(good, T0)).toEqual({ state: good, problems: [] });
  });

  it('damaged hold and last notes are dropped', () => {
    const { state } = readListTurn({ hour: { start: hourOf(T0), reads: 0, posts: 0 }, hold: { since: 'x', state: 'denied' }, last: { pages: 'x' } }, T0);
    expect(state).toEqual({ hour: { start: hourOf(T0), reads: 0, posts: 0 } });
  });
});

describe('4. new products', () => {
  it('are posted from the fixed page and from a sweep page, once each, in list order', async () => {
    const spec = catalog(4);
    const items = [...spec.items];
    const unknown = [items[1], items[0], items[12], items[25]];
    const w = makeWorld({ solaris: spec }, { cfg: SOLARIS, ledgers: { solaris: ledgerOf('solaris', items.filter((i) => !unknown.includes(i))) } });
    expect((await w.pass()).posts('solaris')).toEqual([items[0], items[1], items[12], items[25]]);
    expect(w.ledgers.files.get('solaris')!.enqueued[items[0]].via).toBe('recent');
    expect(w.ledgers.files.get('solaris')!.enqueued[items[12]].via).toBe('backfill');
  });

  it('one that slides to the next page between two reads of a pass is posted once', async () => {
    const spec = catalog(5);
    const mover = spec.items[9];
    const w: ReturnType<typeof makeWorld> = makeWorld({ solaris: spec }, {
      cfg: SOLARIS,
      ledgers: { solaris: ledgerOf('solaris', spec.items.filter((i) => i !== mover)) },
      reply: (_s, page) => {
        if (page === 2) w.engine.prepend('solaris', ['top']);
        return undefined;
      },
    });
    expect((await w.pass()).posts('solaris')).toEqual([mover]);
    w.at(1);
    expect((await w.pass()).posts('solaris')).toEqual(['top']);
  });

  it('one that a sweep misses because the list shrank is found by the next sweep', async () => {
    const spec = catalog(3);
    const target = spec.items[10];
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items.filter((i) => i !== target)) } });
    await w.pass();
    const shrunk = makeWorld({ sentai: { ...spec, items: spec.items.slice(1) } }, { ledgers: { sentai: w.ledgers.files.get('sentai')! } });
    const posted: string[] = [];
    for (let h = 1; h <= 4; h++) {
      shrunk.at(h);
      posted.push(...(await shrunk.pass()).posts());
    }
    expect(posted).toEqual([target]);
  });

  it('past the cap they wait for the next pass: the sweep stays on their page', async () => {
    const spec = catalog(4);
    const w = makeWorld({ sentai: spec }, { cfg: { storeEnqueueCaps: { sentai: 4 } } });
    const p = await w.pass();
    expect(p.posts()).toEqual(spec.items.slice(0, 4));
    expect(p.store().listTurn).toMatchObject({ sweepPage: 1 });
    expect(w.turn()?.hour).toMatchObject({ reads: 1, posts: 4 });
  });

  it('a scraper that is unwell stops the store; the product is met again', async () => {
    let sick = true;
    const spec = catalog(1);
    const w = makeWorld({ sentai: spec }, { ingest: () => (sick ? { status: 500 } : undefined) });
    expect((await w.pass()).posts()).toEqual([spec.items[0]]);
    expect(w.known()).toEqual([]);
    sick = false;
    w.at(1);
    expect((await w.pass()).posts()).toEqual(spec.items);
  });

  it('a scraper that is unwell also ends the pass: no further list page', async () => {
    const w = makeWorld({ solaris: catalog(5) }, { cfg: SOLARIS, ingest: () => ({ status: 500 }) });
    expect((await w.pass()).pages('solaris')).toEqual([1]);
    w.at(1);
    expect((await w.pass()).pages('solaris')).toEqual([1]);
    expect(w.turn('solaris')?.sweep.next).toBe(1);
  });

  it('a pass that runs into the next clock hour still posts no more than its cap', async () => {
    const start = Date.parse('2026-12-22T00:59:50.000Z');
    const spec = catalog(5);
    const unknown = [...spec.items.slice(0, 3), ...spec.items.slice(10, 13)];
    const w: ReturnType<typeof makeWorld> = makeWorld({ solaris: spec }, {
      cfg: { ...SOLARIS, storeEnqueueCaps: { solaris: 3 } },
      start,
      ledgers: { solaris: ledgerOf('solaris', spec.items.filter((i) => !unknown.includes(i))) },
      reply: (_s, page) => {
        if (page === 2) w.clock.set(start + 20_000);
        return undefined;
      },
    });
    const p = await w.pass();
    expect(p.pages('solaris')).toEqual([1, 2]);
    expect(p.posts('solaris')).toEqual(unknown.slice(0, 3));
  });

  it('list reads of a pass that runs into the next clock hour count in that hour', async () => {
    const start = Date.parse('2026-12-22T00:59:50.000Z');
    const spec = catalog(9);
    // A denied store, so no post moves the hour on: only the list reads do.
    const w: ReturnType<typeof makeWorld> = makeWorld({ solaris: spec }, {
      cfg: SOLARIS,
      start,
      ledgers: { solaris: ledgerOf('solaris', spec.items) },
      health: () => ({ challengeHistory: [{ host: 'solaris.test', open: true, lastOpenedAt: iso(start), lastClearedAt: null }] }),
      reply: (_s, page) => {
        if (page === 1) w.clock.set(start + 20_000);
        return undefined;
      },
    });
    expect((await w.pass()).pages('solaris')).toEqual([1, 2, 3]);
    w.clock.set(Date.parse('2026-12-22T01:30:00.000Z'));
    expect((await w.pass()).pages('solaris')).toEqual([1]);
  });

  it('posts the run budget did not allow are not counted against the hour', async () => {
    const w = makeWorld({ sentai: catalog(1) }, { cfg: { maxRequests: 3 } });
    expect((await w.pass()).posts()).toHaveLength(2);
    expect(w.turn()?.hour).toMatchObject({ posts: 2 });
  });
});

describe('5. the end of a sweep', () => {
  it.each([
    ['a short last page, then an empty one', catalog(2, 10, 4), 3, 2],
    ['an empty page after a full one, then another', { pageSize: 10, items: idRun('p', 100, 20) }, 4, 3],
    ['a single short page, then an empty one', catalog(1, 10, 4), 2, 1],
  ])('%s ends it, and the next pass starts at page 1', async (_label, spec, passes, pages) => {
    // The empty-page case needs an engine that still says "more" on a full last page, as the stores do.
    const reply = (_s: string, page: number) => (spec.items.length === 20 && page === 2 ? { status: 200, body: { items: spec.items.slice(10).map((id) => ({ itemId: id, collectUrl: itemUrl('sentai', id) })), hasMore: true } } : undefined);
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items) }, reply });
    let p = await w.pass();
    for (let h = 1; h < passes; h++) {
      expect(p.store().listTurn!.sweepEnded).toBeNull();
      w.at(h);
      p = await w.pass();
    }
    expect(p.store().listTurn).toMatchObject({ sweepEnded: { pages, end: 'end' }, sweepPage: null });
    w.at(passes);
    expect((await w.pass()).pages()).toEqual([1]);
  });

  it.each([
    ['full: a ceiling', 101, 10, 'ceiling'],
    ['short: the end, with no page 101 to confirm it', 100, 4, 'end'],
  ])('page 100 %s, and page 101 is never asked for', async (_label, pages, last, end) => {
    const spec = catalog(pages, 10, last);
    const w = makeWorld({ solaris: spec }, { cfg: SOLARIS, ledgers: { solaris: ledgerOf('solaris', spec.items, { sweep: { next: 99, startedAt: iso(T0 - DAY_MS) }, hour: { start: hourOf(T0 - HOUR_MS), reads: 3, posts: 0 } }) } });
    const p = await w.pass();
    expect(p.pages('solaris')).toEqual([1, 99, 100]);
    expect(p.store('solaris').listTurn!.sweepEnded).toMatchObject({ pages: 100, end });
    w.at(1);
    expect((await w.pass()).pages('solaris')).toEqual([1, 2, 3]);
  });

  it('a page cap answer past page 1 is a ceiling too, and is not counted as a page', async () => {
    const w = knownWorld(9, { reply: (_s, page) => (page === 2 ? { status: 200, body: { items: [], hasMore: false, pageCap: true } } : undefined) });
    await w.pass();
    w.at(1);
    expect((await w.pass()).store().listTurn).toMatchObject({ pages: [], sweepEnded: { pages: 1, end: 'ceiling' } });
  });

  it('a page cap answer on a fixed page outside the sweep leaves the sweep alone', async () => {
    let cap = false;
    const w = knownWorld(9, { cfg: { listTurn: { sentai: { fixed: 2, sweep: 1 } } }, reply: (_s, page) => (cap && page === 2 ? { status: 200, body: { items: [], hasMore: false, pageCap: true } } : undefined) });
    await w.pass();
    cap = true;
    w.at(1);
    expect((await w.pass()).store().listTurn).toMatchObject({ pages: [1], sweepPage: 4, sweepEnded: null });
  });

  it('a pass whose sweep ends reads no page after the confirming one', async () => {
    const w = knownWorld(1, { cfg: { listTurn: { sentai: { fixed: 0, sweep: 3 } } } });
    expect((await w.pass()).pages()).toEqual([1, 2]);
  });

  it('more than one fixed page: the sweep counts them, then goes on after them', async () => {
    const w = knownWorld(9, { cfg: { listTurn: { sentai: { fixed: 2, sweep: 1 } } } });
    expect((await w.pass()).pages()).toEqual([1, 2, 3]);
    w.at(1);
    expect((await w.pass()).pages()).toEqual([1, 2, 4]);
  });

  it('fixed pages stop at the end of a short list', async () => {
    const w = knownWorld(1, { cfg: { listTurn: { sentai: { fixed: 3, sweep: 1 } } } });
    expect((await w.pass()).pages()).toEqual([1, 2]);
  });
});

describe('6. every other store', () => {
  const specs = () => ({ orzgk: catalog(20), fnc: catalog(3), sentai: catalog(2) });
  const run = async (listTurn: Record<string, { fixed: number; sweep: number }> | undefined) => {
    const w = makeWorld(specs(), { cfg: { stores: ['orzgk', 'fnc', 'sentai'], listTurn } });
    const lines: string[] = [];
    for (let h = 0; h < 6; h++) {
      w.at(h);
      const p = await w.pass();
      lines.push(...p.calls.filter((c) => c.store !== 'sentai').map((c) => c.line));
      for (const s of ['orzgk', 'fnc']) expect(p.store(s)).not.toHaveProperty('listTurn');
    }
    return { lines, w };
  };

  it('makes the same calls in the same order with the setting unset and with it set, and nothing is written for it', async () => {
    const unset = await run(undefined);
    const set = await run({ sentai: { fixed: 0, sweep: 1 } });
    expect(set.lines).toEqual(unset.lines);
    expect(unset.lines.length).toBeGreaterThan(100);
    expect(unset.w.healthReads()).toBe(0);
    for (const s of ['orzgk', 'fnc']) expect(set.w.turn(s)).toBeUndefined();
    expect(unset.w.turn('sentai')).toBeUndefined();
  });

  it('still re-reads a known product after 7 days, and still posts new ones while its host is stopped off', async () => {
    const spec = catalog(1, 10, 3);
    const w = makeWorld({ jfigure: spec }, { cfg: { stores: ['jfigure'], listTurn: {} }, ledgers: { jfigure: ledgerOf('jfigure', spec.items.slice(1)) } });
    w.cooldown.open('jfigure.test', 'browser check');
    w.at(2);
    expect((await w.pass()).posts('jfigure')).toEqual(spec.items);
  });
});

describe('7. a denied store', () => {
  const denied = (opts: Parameters<typeof makeWorld>[1] = {}, fresh = ['n2', 'n1']) => {
    const spec = catalog(3);
    const w = makeWorld({ sentai: { ...spec, items: [...fresh, ...spec.items] } }, { ledgers: { sentai: ledgerOf('sentai', spec.items) }, ...opts });
    w.clock.set(T0 - HOUR_MS);
    w.cooldown.open('sentai.test', 'browser check via impersonate transport', 'impersonate');
    w.at(0);
    return w;
  };

  it('gets no record read while its list pages go on; the summary names the count and since when', async () => {
    const w = denied();
    // 31 products: pages 1-3 full, page 4 short, page 5 empty (it confirms the end, and has nothing to ask about).
    for (let h = 0; h < 7; h++) {
      w.at(h);
      const p = await w.pass();
      expect(p.posts()).toEqual([]);
      expect(p.pages()).toEqual([(h % 5) + 1]);
      expect(p.store()).toMatchObject({ siteId: 'sentai', enqueued: 0, listTurn: { held: h % 5 === 0 ? 2 : 0, holdState: h % 5 === 4 ? 'not-read' : 'denied', holdSince: iso(T0) } });
    }
    expect(w.turn()?.hold).toEqual({ since: iso(T0), state: 'denied' });
    expect(w.known()).not.toContain('n1');
  });

  it('held products go out newest first under the cap once a record read was clean, wherever they moved to', async () => {
    const fresh = idRun('n', 9, 7);
    const w = denied({ cfg: { storeEnqueueCaps: { sentai: 3 } } }, fresh);
    const first = await w.pass();
    expect(first.store().listTurn).toMatchObject({ held: 7 });
    // Ten newer (known) products push all seven onto page 2.
    const pushed = idRun('k', 99, 10);
    w.engine.prepend('sentai', pushed);
    for (const id of pushed) w.ledgers.files.get('sentai')!.enqueued[id] = { at: iso(T0), collectUrl: itemUrl('sentai', id) };
    w.cooldown.clear('sentai.test');
    const posted: string[][] = [];
    for (let h = 1; h <= 12; h++) {
      w.at(h);
      const p = await w.pass();
      expect(p.store().listTurn).toMatchObject({ holdSince: null, held: 0 });
      // An empty page asks nothing, so it says not-read.
      expect(['clean', 'not-read']).toContain(p.store().listTurn!.holdState);
      if (p.posts().length > 0) posted.push(p.posts());
    }
    expect(posted).toEqual([fresh.slice(0, 3), fresh.slice(3, 6), fresh.slice(6)]);
  });

  it('gets no re-read of a known product either, however old, from a fixed page', async () => {
    const w = denied({ cfg: { listTurn: { sentai: { fixed: 1, sweep: 1 } } } });
    const p = await w.pass();
    expect(p.pages()).toEqual([1, 2]);
    expect(p.posts()).toEqual([]);
    expect(p.store().listTurn).toMatchObject({ held: 2 });
  });

  it('an item without an address is neither held nor posted', async () => {
    const w = makeWorld({ sentai: catalog(1) }, { reply: () => ({ status: 200, body: { items: [{ itemId: 'x' }], hasMore: false } }) });
    const p = await w.pass();
    expect(p.posts()).toEqual([]);
    expect(p.store()).toMatchObject({ uncollectable: 1, listTurn: { held: 0, holdState: 'not-read' } });
    expect(w.healthReads()).toBe(0);
  });

  it('a clean LIST page does not end the hold', async () => {
    const w = denied();
    await w.pass();
    w.cooldown.endTrial('sentai.test');
    for (let h = 1; h <= 5; h++) {
      w.at(h);
      const p = await w.pass();
      expect(p.posts()).toEqual([]);
      if (h === 5) expect(p.store().listTurn).toMatchObject({ pages: [1], held: 2, holdState: 'denied' });
    }
  });

  it.each([
    ['unreachable', () => { throw new Error('refused'); }],
    ['not an object', () => 'nope'],
    ['without the field', () => ({ status: 'ok' })],
    ['a field that is no list', () => ({ challengeHistory: {} })],
    ['an entry that is no object', () => ({ challengeHistory: [null] })],
    ['an entry with no clear time', () => ({ challengeHistory: [{ host: 'sentai.test', open: false, lastOpenedAt: iso(T0) }] })],
  ])('health %s: hold for that pass, one line, list pages go on', async (_label, health) => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    let bad = true;
    const spec = catalog(1);
    // A fixed page 1, so the second pass reads the page the held products are on.
    const w = makeWorld({ sentai: spec }, { cfg: { listTurn: { sentai: { fixed: 1, sweep: 1 } } }, health: () => (bad ? health() : { challengeHistory: [] }) });
    const p = await w.pass();
    expect(p.posts()).toEqual([]);
    expect(p.store().listTurn).toMatchObject({ pages: [1, 2], held: 9, holdState: 'unknown', holdSince: iso(T0) });
    expect(warn.mock.calls.filter(([m]) => String(m).includes('held'))).toHaveLength(1);
    bad = false;
    w.at(1);
    expect((await w.pass()).posts()).toEqual(spec.items);
  });

  it('no reader at all is unknown, so it holds', async () => {
    const w = makeWorld({ sentai: catalog(1) });
    expect((await w.pass({}, { readChallengeHistory: undefined })).posts()).toEqual([]);
  });

  it('asks health once a pass, however many stores and pages', async () => {
    const w = makeWorld({ sentai: catalog(9), solaris: catalog(9) }, { cfg: { stores: ['sentai', 'solaris'], listTurn: { sentai: { fixed: 1, sweep: 2 }, solaris: { fixed: 1, sweep: 2 } } } });
    await w.pass();
    expect(w.healthReads()).toBe(1);
  });

  it('a product with an unreadable address holds its page', async () => {
    const w = makeWorld({ sentai: catalog(1) }, { reply: () => ({ status: 200, body: { items: [{ itemId: 'x', collectUrl: 'no address' }], hasMore: false } }) });
    expect((await w.pass()).store().listTurn).toMatchObject({ held: 1, holdState: 'unknown' });
  });

  it('another store being stopped holds nothing here', async () => {
    const w = makeWorld({ sentai: catalog(1) });
    w.cooldown.open('solaris.test', 'browser check');
    expect((await w.pass()).posts()).toHaveLength(9);
  });

  it.each([
    ['never stopped', [], 'clean'],
    ['stopped, not cleared', [{ host: 'a.test', open: false, lastOpenedAt: iso(T0), lastClearedAt: null }], 'denied'],
    ['www. and capitals are the same host', [{ host: 'WWW.A.test', open: false, lastOpenedAt: iso(T0), lastClearedAt: null }], 'denied'],
    ['cleared since', [{ host: 'a.test', open: false, lastOpenedAt: iso(T0), lastClearedAt: iso(T0 + 1) }], 'clean'],
    ['still open', [{ host: 'a.test', open: true, lastOpenedAt: iso(T0), lastClearedAt: iso(T0 + 1) }], 'denied'],
    ['cleared before the stop', [{ host: 'a.test', open: false, lastOpenedAt: iso(T0), lastClearedAt: iso(T0 - 1) }], 'unknown'],
    ['unreadable clear time', [{ host: 'a.test', open: false, lastOpenedAt: iso(T0), lastClearedAt: 'x' }], 'unknown'],
    ['unreadable stop time', [{ host: 'a.test', open: false, lastOpenedAt: 'x', lastClearedAt: iso(T0) }], 'unknown'],
    ['no open flag', [{ host: 'a.test', lastOpenedAt: iso(T0), lastClearedAt: iso(T0) }], 'unknown'],
  ])('%s', (_label, history, expected) => {
    expect(recordHoldOf(history, 'www.a.test', T0)).toBe(expected);
  });

  it('a product address without a readable host is unknown', () => {
    expect(recordHoldOf([], null, T0)).toBe('unknown');
  });

  it('a health request that hangs is given up', async () => {
    const read = createHealthChallengeReader('http://scraper.test', (_u, init) => new Promise((_r, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('aborted')))), 5);
    await expect(read()).rejects.toThrow('aborted');
  });

  it('a health body that is not JSON reads as nothing', async () => {
    const read = createHealthChallengeReader('http://scraper.test', async () => ({ ok: true, status: 200, json: async () => { throw new Error('html'); }, text: async () => '' }), 50);
    await expect(read()).resolves.toBeUndefined();
  });
});

describe('8. only the known request shapes', () => {
  it('sends the crawler\'s own list, record and health calls, with no header but the sweep\'s (U6)', async () => {
    const seen: { url: string; init: unknown }[] = [];
    const store = createMemoryLedgerStore();
    const w = makeWorld({ sentai: catalog(1, 10, 1) });
    const { runCrawlerPass } = await import('../../crawler/crawler');
    const { listTurnConfig } = await import('../helpers/listTurnWorld');
    const fetch = async (url: string, init?: Record<string, unknown>) => {
      seen.push({ url, init: { method: init?.method, headers: init?.headers } });
      return url.includes('/health/') ? { ok: true, status: 200, json: async () => ({ challengeHistory: [] }), text: async () => '' } : w.engine.fetch(url, init as never);
    };
    await runCrawlerPass(listTurnConfig(), { fetch: fetch as never, ledgerStore: store, now: () => T0, readChallengeHistory: createHealthChallengeReader('http://scraper.test', fetch as never, 50) });
    expect(seen).toEqual([
      { url: 'http://scraper.test/catalog?store=sentai&page=1', init: { method: 'GET', headers: { 'x-list-axis': 'backfill', 'x-list-sweep': iso(T0), 'x-list-sweep-start': '1' } } },
      { url: 'http://scraper.test/health/detailed', init: { method: 'GET', headers: undefined } },
      { url: 'http://scraper.test/ingest/scrape', init: { method: 'POST', headers: { 'Content-Type': 'application/json' } } },
    ]);
  });
});

describe('the setting', () => {
  const load = (value: string | undefined, over: Record<string, string> = {}) => loadCrawlerConfig({ CRAWLER_STORES: 'sentai,solaris,mfc', CRAWLER_LIST_TURN: value, ...over }, []);

  it.each([[undefined], [''], ['  ']])('%j is off', (v) => {
    expect(load(v).listTurn).toEqual({});
  });

  it('reads store:fixed:sweep', () => {
    expect(load(' sentai:0:1 , solaris:1:2 ').listTurn).toEqual({ sentai: { fixed: 0, sweep: 1 }, solaris: { fixed: 1, sweep: 2 } });
    expect(load('solaris:3:10').listTurn).toEqual({ solaris: { fixed: 3, sweep: 10 } });
  });

  it.each([
    ['sentai'], ['sentai:1'], ['sentai:0:1:2'], ['sentai:0:0'], ['sentai:4:1'], ['sentai:0:11'], ['sentai:-1:1'], ['sentai:0:1.5'],
    ['sentai:a:1'], ['sentai::1'], [':0:1'], ['sentai:0:1,'], ['sentai:0:1,,solaris:1:2'], ['sentai:0:1,sentai:0:2'], ['sentia:0:1'], ['../x:0:1'], ['sentai:0:1e1'], ['off'],
  ])('%s refuses to start and names the entry', (v) => {
    expect(() => load(v)).toThrow(/CRAWLER_LIST_TURN/);
  });

  it.each([
    ['a mode without the recent phase', { CRAWLER_MODE: 'reobserve' }],
    ['an id-range store', { CRAWLER_RANGE_STORES: 'sentai' }],
    ['a re-observe cap for the store', { CRAWLER_STORE_REOBSERVE_CAPS: 'sentai:5' }],
    ['a re-observe cap for every store', { CRAWLER_MAX_REOBSERVE_PER_STORE: '5' }],
  ])('refuses to start together with %s', (_label, over) => {
    expect(() => load('sentai:0:1', over)).toThrow(/CRAWLER_LIST_TURN/);
  });

  it('a re-observe cap of 0 for the store is fine', () => {
    expect(load('sentai:0:1', { CRAWLER_MAX_REOBSERVE_PER_STORE: '5', CRAWLER_STORE_REOBSERVE_CAPS: 'sentai:0' }).listTurn).toHaveProperty('sentai');
  });

  it('an enqueue cap of 0 still pulls the store out: no page, no health read', async () => {
    const w = knownWorld(3, { cfg: { storeEnqueueCaps: { sentai: 0 } } });
    expect((await w.pass()).calls).toEqual([]);
    expect(w.healthReads()).toBe(0);
  });
});
