/**
 * LIST-TURN follow-ups. F2: a sweep page that fails in every sweep no longer hides the pages after it: after two
 * sweeps in a row ended incomplete at that page, the next sweep skips it once. F3: a product whose post keeps
 * failing (5xx) stops holding its page: after 24 failed passes it is remembered, tried once a sweep after the
 * page's other new products, and forgotten on its first success. Simulated clock, fake scraper.
 */
import { MAX_FAILED_PAGES, MAX_FAILING_IDS, readListTurn } from '../../crawler/listTurn';
import { createEmptyLedger, type Ledger } from '../../crawler/ledger';
import { idRun, itemUrl } from '../helpers/pagedCatalogEngine';
import { DAY_MS, HOUR_MS, T0, makeWorld } from '../helpers/listTurnWorld';
import { logger } from '../../utils/logger';

const iso = (ms: number): string => new Date(ms).toISOString();
const ledgerOf = (siteId: string, ids: string[], turn?: unknown): Ledger => {
  const l = createEmptyLedger(siteId);
  for (const id of ids) l.enqueued[id] = { at: iso(T0 - 30 * DAY_MS), collectUrl: itemUrl(siteId, id) };
  if (turn !== undefined) (l.recent as Record<string, unknown>).listTurn = turn;
  return l;
};
/** A store of `pages` pages of `size`, the last one holding `last` ids. */
const catalog = (pages: number, size = 10, last = size - 1) => ({ pageSize: size, items: idRun('p', 100_000, (pages - 1) * size + last) });
const SOLARIS = { stores: ['solaris'], listTurn: { solaris: { fixed: 1, sweep: 2 } } };
const REFUSED = { status: 502, body: { error: 'catalog failed', reported: true } };

type World = ReturnType<typeof makeWorld>;
/** Runs passes from pass `from` until a sweep ends (at most `max`); the pages of each pass and the end. */
const sweepOf = async (w: World, from: number, max = 80) => {
  const pages: number[][] = [];
  for (let h = from; h < from + max; h++) {
    w.at(h);
    const p = await w.pass();
    pages.push(p.pages('solaris'));
    const ended = p.store('solaris').listTurn!.sweepEnded;
    if (ended) return { pages, ended, next: h + 1 };
  }
  throw new Error('no sweep ended');
};

describe('F2. a sweep page that fails in every sweep', () => {
  const refusing = (pages: number) => {
    const spec = catalog(pages);
    let refuse = new Set([9]);
    const w = makeWorld({ solaris: spec }, {
      cfg: SOLARIS,
      ledgers: { solaris: ledgerOf('solaris', spec.items) },
      reply: (_s, p) => (refuse.has(p) ? REFUSED : undefined),
    });
    return { w, refuse: (pages: number[]) => { refuse = new Set(pages); } };
  };

  it('after two sweeps ended incomplete at it, the next sweep skips it once, logs it, counts it, and reads on to the end', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { w } = refusing(98);
    const passes: number[][] = [];
    const skipped: number[][] = [];
    for (let h = 0; h < 17; h++) {
      w.at(h);
      const p = await w.pass();
      passes.push(p.pages('solaris'));
      skipped.push(p.store('solaris').listTurn!.skipped);
    }
    const sweep = [[1, 2, 3], [1, 4, 5], [1, 6, 7], [1, 8, 9], [1, 9], [1, 9]];
    expect(passes).toEqual([...sweep, ...sweep, [1, 2, 3], [1, 4, 5], [1, 6, 7], [1, 8, 10], [1, 11, 12]]);
    expect(skipped[15]).toEqual([9]);
    expect(skipped.filter((s) => s.length > 0)).toHaveLength(1);
    const skips = warn.mock.calls.filter(([m]) => String(m).includes('skips'));
    expect(skips).toEqual([[expect.any(String), { siteId: 'solaris', page: 9, sweeps: 2 }]]);
    // The skip sent no request: page 10 is the pass's second sweep page, inside the hour's 3.
    expect(w.turn('solaris')?.failedPages).toBeUndefined();
    expect(w.turn('solaris')?.sweep).toMatchObject({ next: 13, skipped: [9] });
  });

  it('the skipping sweep reads to the store\'s end but ends incomplete, naming the page; the next sweep asks it again', async () => {
    const { w } = refusing(98);
    const a = await sweepOf(w, 0);
    const b = await sweepOf(w, a.next);
    expect([a.ended, b.ended]).toMatchObject([{ end: 'incomplete', pages: 8 }, { end: 'incomplete', pages: 8 }]);
    expect(w.turn('solaris')?.failedPages).toEqual([{ page: 9, sweeps: 2 }]);
    const c = await sweepOf(w, b.next);
    expect(c.ended).toEqual({ startedAt: iso(T0 + b.next * HOUR_MS), endedAt: iso(T0 + (c.next - 1) * HOUR_MS), pages: 98, end: 'incomplete', skipped: [9] });
    expect(c.pages.flat().filter((p) => p === 9)).toEqual([]);
    expect(Math.max(...c.pages.flat())).toBe(99);
    expect(w.turn('solaris')?.failedPages).toBeUndefined();
    const d = await sweepOf(w, c.next);
    expect(d.pages.flat().filter((p) => p === 9)).toEqual([9, 9, 9]);
    expect(d.ended).toEqual({ startedAt: iso(T0 + c.next * HOUR_MS), endedAt: iso(T0 + (d.next - 1) * HOUR_MS), pages: 8, end: 'incomplete' });
    expect(w.turn('solaris')?.failedPages).toEqual([{ page: 9, sweeps: 1 }]);
  });

  it.each([
    ['9 and 10', [9, 10], [144, 48], 30, 7],
    ['9 and 20', [9, 20], [126, 42], 28, 6],
  ])('30 days with pages %s refused: each page gets its own skip, and sweeps reach page 99', async (_label, bad, wantAsks, wantSkips, wantToEnd) => {
    const { w, refuse } = refusing(98);
    refuse(bad);
    const asks = bad.map(() => 0);
    let deepest = 0;
    let most = 0;
    let skips = 0;
    let reachedEnd = 0;
    const ends: Record<string, number> = {};
    for (let h = 0; h < 30 * 24; h++) {
      w.at(h);
      const p = await w.pass();
      const pages = p.pages('solaris');
      bad.forEach((b, i) => { asks[i] += pages.filter((x) => x === b).length; });
      deepest = Math.max(deepest, ...pages);
      most = Math.max(most, pages.length);
      skips += p.store('solaris').listTurn!.skipped.length;
      const ended = p.store('solaris').listTurn!.sweepEnded;
      if (ended) {
        const key = `${ended.end}:${ended.pages}${ended.skipped ? `:skipped ${ended.skipped.join('+')}` : ''}`;
        ends[key] = (ends[key] ?? 0) + 1;
        if (ended.pages === 98) reachedEnd++;
      }
    }
    process.stdout.write(`[F2] 30 days, pages ${bad.join('+')} refused: asked ${JSON.stringify(asks)}, deepest ${deepest}, most reads in a pass ${most}, skips ${skips}, sweeps to page 98 ${reachedEnd}, ends ${JSON.stringify(ends)}\n`);
    expect(deepest).toBe(99);
    expect(most).toBe(3);
    expect([asks, skips, reachedEnd]).toEqual([wantAsks, wantSkips, wantToEnd]);
    expect(Object.keys(ends).filter((k) => k.startsWith('end'))).toEqual([]);
  });

  it('a sweep may skip two pages in a row, without a request for either', async () => {
    const spec = catalog(30);
    const turn = { sweep: { next: 9, startedAt: iso(T0) }, failedPages: [{ page: 9, sweeps: 2 }, { page: 10, sweeps: 3 }, { page: 12, sweeps: 2 }], hour: { start: iso(T0 - HOUR_MS), reads: 0, posts: 0 } };
    const w = makeWorld({ solaris: spec }, { cfg: SOLARIS, ledgers: { solaris: ledgerOf('solaris', spec.items, turn) } });
    const p = await w.pass();
    expect(p.pages('solaris')).toEqual([1, 11, 13]);
    expect(p.store('solaris').listTurn!.skipped).toEqual([9, 10, 12]);
    expect(w.turn('solaris')?.sweep).toMatchObject({ next: 14, skipped: [9, 10, 12] });
    expect(w.turn('solaris')).not.toHaveProperty('failedPages');
  });

  it('an incomplete end clears the pages before it, counts its own, keeps the ones after it, at most 20', async () => {
    const spec = catalog(60);
    const after = Array.from({ length: 20 }, (_, i) => ({ page: 30 + i, sweeps: 1 }));
    const turn = { sweep: { next: 9, startedAt: iso(T0), fails: 2 }, failedPages: [{ page: 5, sweeps: 1 }, { page: 9, sweeps: 1 }, ...after.slice(2)], hour: { start: iso(T0 - HOUR_MS), reads: 0, posts: 0 } };
    const w = makeWorld({ solaris: spec }, { cfg: SOLARIS, ledgers: { solaris: ledgerOf('solaris', spec.items, turn) }, reply: (_s, p) => (p === 9 ? REFUSED : undefined) });
    await w.pass();
    expect(w.turn('solaris')?.failedPages).toEqual([...after.slice(2), { page: 9, sweeps: 2 }]);
    const full = { ...turn, failedPages: after };
    const v = makeWorld({ solaris: spec }, { cfg: SOLARIS, ledgers: { solaris: ledgerOf('solaris', spec.items, full) }, reply: (_s, p) => (p === 9 ? REFUSED : undefined) });
    await v.pass();
    expect(v.turn('solaris')?.failedPages).toEqual([...after.slice(1), { page: 9, sweeps: 1 }]);
  });

  it('a ceiling reached by a sweep that skipped a page is incomplete too', async () => {
    const spec = catalog(101);
    const turn = { sweep: { next: 100, startedAt: iso(T0), skipped: [50] }, hour: { start: iso(T0 - HOUR_MS), reads: 0, posts: 0 } };
    const w = makeWorld({ solaris: spec }, { cfg: SOLARIS, ledgers: { solaris: ledgerOf('solaris', spec.items, turn) } });
    expect((await w.pass()).store('solaris').listTurn!.sweepEnded).toEqual({ startedAt: iso(T0), endedAt: iso(T0), pages: 100, end: 'incomplete', skipped: [50] });
    const v = makeWorld({ solaris: spec }, { cfg: SOLARIS, ledgers: { solaris: ledgerOf('solaris', spec.items, turn) }, reply: (_s, p) => (p === 100 ? { status: 200, body: { items: [], hasMore: false, pageCap: true } } : undefined) });
    expect((await v.pass()).store('solaris').listTurn!.sweepEnded).toEqual({ startedAt: iso(T0), endedAt: iso(T0), pages: 99, end: 'incomplete', skipped: [50] });
  });

  it('7 days: page 9 is asked 18 times (84 before), every page to 98 is read, never more than 3 list reads an hour', async () => {
    const { w } = refusing(98);
    let asks = 0;
    let deepest = 0;
    let most = 0;
    const ends: string[] = [];
    for (let h = 0; h < 7 * 24; h++) {
      w.at(h);
      const p = await w.pass();
      const pages = p.pages('solaris');
      asks += pages.filter((x) => x === 9).length;
      deepest = Math.max(deepest, ...pages);
      most = Math.max(most, pages.length);
      const ended = p.store('solaris').listTurn!.sweepEnded;
      if (ended) ends.push(`${ended.end}${ended.skipped ? ` skipped ${ended.skipped.join('+')}` : ''}`);
    }
    process.stdout.write(`[F2] 7 days: page 9 asked ${asks}, deepest ${deepest}, most reads in a pass ${most}, sweep ends ${JSON.stringify(ends)}\n`);
    expect(asks).toBe(18);
    expect(deepest).toBe(99);
    expect(most).toBe(3);
    // Every third sweep skips page 9 and reads to page 98: incomplete all the same, since page 9 was not read.
    expect(ends).toEqual(['incomplete', 'incomplete', 'incomplete skipped 9', 'incomplete', 'incomplete', 'incomplete skipped 9', 'incomplete', 'incomplete']);
  });

  it('two incomplete ends at different pages skip nothing', async () => {
    const { w, refuse } = refusing(14);
    const a = await sweepOf(w, 0);
    refuse([10]);
    const b = await sweepOf(w, a.next);
    expect([a.ended.pages, b.ended.pages]).toEqual([8, 9]);
    // Page 9 was served in the second sweep, so its count is gone.
    expect(w.turn('solaris')?.failedPages).toEqual([{ page: 10, sweeps: 1 }]);
    refuse([]);
    const c = await sweepOf(w, b.next);
    expect(c.pages.flat()).toEqual(expect.arrayContaining([9, 10]));
    expect(c.ended).toEqual({ startedAt: expect.any(String), endedAt: expect.any(String), pages: 14, end: 'end' });
    expect(w.turn('solaris')?.failedPages).toBeUndefined();
  });

  it('an end between two incomplete ends breaks the row: nothing is skipped', async () => {
    const { w, refuse } = refusing(14);
    const a = await sweepOf(w, 0);
    refuse([]);
    const b = await sweepOf(w, a.next);
    expect(b.ended).toMatchObject({ end: 'end' });
    expect(w.turn('solaris')?.failedPages).toBeUndefined();
    refuse([9]);
    const c = await sweepOf(w, b.next);
    expect(c.ended).toMatchObject({ end: 'incomplete', pages: 8 });
    const d = await sweepOf(w, c.next);
    expect(d.pages.flat().filter((p) => p === 9)).toEqual([9, 9, 9]);
  });

  it('a confirming page (after a short one) is never skipped: the sweep could not say where the list ends', async () => {
    const spec = catalog(8);
    const w = makeWorld({ solaris: spec }, { cfg: SOLARIS, ledgers: { solaris: ledgerOf('solaris', spec.items) }, reply: (_s, p) => (p === 9 ? REFUSED : undefined) });
    const a = await sweepOf(w, 0);
    const b = await sweepOf(w, a.next);
    expect(w.turn('solaris')?.failedPages).toEqual([{ page: 9, sweeps: 2 }]);
    const c = await sweepOf(w, b.next);
    expect(c.pages.flat().filter((p) => p === 9)).toEqual([9, 9, 9]);
    expect(c.ended).toMatchObject({ end: 'incomplete', pages: 8 });
    expect(w.turn('solaris')?.failedPages).toEqual([{ page: 9, sweeps: 3 }]);
  });

  it('a skip waits for a sweep page left: a pass whose sweep pages were spent skips nothing', async () => {
    const spec = catalog(30);
    const turn = { sweep: { next: 9, startedAt: iso(T0) }, failedPages: [{ page: 9, sweeps: 2 }], hour: { start: iso(T0), reads: 2, posts: 0 } };
    const w = makeWorld({ solaris: spec }, { cfg: { ...SOLARIS, listTurn: { solaris: { fixed: 0, sweep: 2 } } }, ledgers: { solaris: ledgerOf('solaris', spec.items, turn) } });
    const p = await w.pass();
    expect(p.calls).toEqual([]);
    expect(p.store('solaris').listTurn!.skipped).toEqual([]);
    expect(w.turn('solaris')?.sweep).toMatchObject({ next: 9 });
    expect(w.turn('solaris')?.failedPages).toEqual([{ page: 9, sweeps: 2 }]);
    w.at(1);
    const q = await w.pass();
    expect(q.pages('solaris')).toEqual([10, 11]);
    expect(q.store('solaris').listTurn!.skipped).toEqual([9]);
  });

  it.each([
    ['a fixed page is read on every pass, so it is never skipped', { solaris: { fixed: 2, sweep: 1 } }, 2, 30, [1, 2, 3]],
    ['page 100 has no page after it, so it is never skipped', { solaris: { fixed: 1, sweep: 2 } }, 100, 101, [1, 100]],
  ])('%s', async (_label, listTurn, at, pages, read) => {
    const spec = catalog(pages);
    const turn = { sweep: { next: at, startedAt: iso(T0) }, failedPages: [{ page: at, sweeps: 2 }], hour: { start: iso(T0 - HOUR_MS), reads: 0, posts: 0 } };
    const w = makeWorld({ solaris: spec }, { cfg: { ...SOLARIS, listTurn }, ledgers: { solaris: ledgerOf('solaris', spec.items, turn) } });
    const p = await w.pass();
    expect(p.pages('solaris')).toEqual(read);
    expect(p.store('solaris').listTurn!.skipped).toEqual([]);
  });

  it('the saved counts are checked: bad entries and repeats are dropped, the newest 20 kept; an aged sweep clears them', () => {
    expect(MAX_FAILED_PAGES).toBe(20);
    const hour = { start: iso(T0), reads: 0, posts: 0 };
    const ok = readListTurn({ hour, failedPages: [{ page: 9, sweeps: 2 }, { page: 20, sweeps: 1 }] }, T0);
    expect(ok.state.failedPages).toEqual([{ page: 9, sweeps: 2 }, { page: 20, sweeps: 1 }]);
    for (const bad of [{ page: 0, sweeps: 2 }, { page: 101, sweeps: 2 }, { page: 9, sweeps: 0 }, { page: 9 }, { page: '9', sweeps: 2 }, [9, 2], 'x', null]) {
      const r = readListTurn({ hour, failedPages: [bad, { page: 30, sweeps: 1 }] }, T0);
      expect([bad, r.state.failedPages, r.problems]).toEqual([bad, [{ page: 30, sweeps: 1 }], []]);
    }
    expect(readListTurn({ hour, failedPages: [{ page: 9, sweeps: 2 }, { page: 9, sweeps: 5 }] }, T0).state.failedPages).toEqual([{ page: 9, sweeps: 2 }]);
    expect(readListTurn({ hour, failedPages: { page: 9, sweeps: 2 } }, T0).state).not.toHaveProperty('failedPages');
    expect(readListTurn({ hour, failedPages: [] }, T0).state).not.toHaveProperty('failedPages');
    const many = Array.from({ length: 25 }, (_, i) => ({ page: 2 + i, sweeps: 1 }));
    expect(readListTurn({ hour, failedPages: many }, T0).state.failedPages).toEqual(many.slice(5));
    const aged = readListTurn({ hour, sweep: { next: 5, startedAt: iso(T0 - 15 * DAY_MS) }, failedPages: [{ page: 9, sweeps: 2 }] }, T0);
    expect(aged.state).not.toHaveProperty('failedPages');
  });

  it('the saved sweep keeps the pages it skipped; a bad list is damage, so the sweep starts again', () => {
    const hour = { start: iso(T0), reads: 0, posts: 0 };
    const sweep = { next: 30, startedAt: iso(T0) };
    expect(readListTurn({ hour, sweep: { ...sweep, skipped: [9, 20] } }, T0).state.sweep).toEqual({ ...sweep, skipped: [9, 20] });
    for (const bad of [[0], [30], ['9'], 'x', [9.5]]) {
      const r = readListTurn({ hour, sweep: { ...sweep, skipped: bad } }, T0);
      expect([bad, r.state.sweep, r.problems]).toEqual([bad, undefined, ['sweep']]);
    }
    // An aged sweep names what it skipped in the incomplete end it gets.
    const aged = readListTurn({ hour, sweep: { next: 5, startedAt: iso(T0 - 15 * DAY_MS), skipped: [3] } }, T0);
    expect(aged.state.last).toEqual({ startedAt: iso(T0 - 15 * DAY_MS), endedAt: iso(T0), pages: 4, end: 'incomplete', skipped: [3] });
  });
});

describe('F3. a product whose post keeps failing', () => {
  const spec = { pageSize: 10, items: idRun('p', 1000, 95) };
  const bad = spec.items[45];
  const good = spec.items[47];
  const failingWorld = (opts: { unknown?: string[]; turn?: unknown; failing?: () => boolean } = {}) => {
    const unknown = opts.unknown ?? [bad];
    const failing = opts.failing ?? (() => true);
    return makeWorld({ solaris: spec }, {
      cfg: SOLARIS,
      ledgers: { solaris: ledgerOf('solaris', spec.items.filter((i) => !unknown.includes(i)), opts.turn) },
      ingest: (u) => (u.endsWith(`/${bad}`) && failing() ? { status: 500 } : undefined),
    });
  };

  it('stalls its page 24 passes in the first sweep only; later sweeps try it once each and do not wait on it', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const w = failingWorld();
    const ends: number[] = [];
    const tries: number[] = [];
    for (let h = 0; h < 24 * 5; h++) {
      w.at(h);
      const p = await w.pass();
      if (p.posts('solaris').includes(bad)) tries.push(h);
      if (p.store('solaris').listTurn!.sweepEnded) ends.push(h);
    }
    process.stdout.write(`[F3] 5 days: sweeps ended at passes ${JSON.stringify(ends)}; tried at ${JSON.stringify(tries.slice(24))}\n`);
    // Before: 27, 55, 83, 111. A sweep of this store takes 5 passes.
    expect(ends).toEqual([27, ...Array.from({ length: 18 }, (_, i) => 32 + 5 * i)]);
    expect(tries).toEqual([...Array.from({ length: 24 }, (_, i) => i + 1), ...Array.from({ length: 19 }, (_, i) => 29 + 5 * i)]);
    expect(warn.mock.calls.filter(([m]) => String(m).includes('remembered'))).toEqual([[expect.any(String), { siteId: 'solaris', itemId: bad, passes: 24 }]]);
    expect(w.turn('solaris')?.failing).toEqual([{ id: bad, fails: 43, sweep: iso(T0 + 118 * HOUR_MS) }]);
  });

  it('once remembered it goes after the page\'s other new products, so they are posted', async () => {
    const w = failingWorld({ unknown: [bad, good] });
    for (let h = 0; h < 28; h++) {
      w.at(h);
      const p = await w.pass();
      expect(p.posts('solaris')).not.toContain(good);
    }
    w.at(28);
    expect((await w.pass()).posts('solaris')).toEqual([]);
    w.at(29);
    expect((await w.pass()).posts('solaris')).toEqual([good, bad]);
    expect(w.known('solaris')).toContain(good);
  });

  it('is forgotten on its first success', async () => {
    let fails = true;
    const info = jest.spyOn(logger, 'info').mockImplementation(() => undefined);
    const w = failingWorld({ failing: () => fails });
    for (let h = 0; h < 28; h++) {
      w.at(h);
      await w.pass();
    }
    expect(w.turn('solaris')?.failing).toEqual([{ id: bad, fails: 24, sweep: iso(T0) }]);
    fails = false;
    w.at(28);
    await w.pass();
    w.at(29);
    expect((await w.pass()).posts('solaris')).toEqual([bad]);
    expect(w.turn('solaris')).not.toHaveProperty('failing');
    expect(w.known('solaris')).toContain(bad);
    expect(info.mock.calls.filter(([m]) => String(m).includes('forgotten'))).toEqual([[expect.any(String), { siteId: 'solaris', itemId: bad }]]);
  });

  it('fewer than 24 failed passes, then a success: never remembered, the page waits as before', async () => {
    let n = 0;
    const w = failingWorld({ failing: () => ++n <= 5 });
    const pages: number[][] = [];
    for (let h = 0; h < 9; h++) {
      w.at(h);
      pages.push((await w.pass()).pages('solaris'));
      if (h === 3) expect(w.turn('solaris')?.failing).toEqual([{ id: bad, fails: 3, sweep: iso(T0) }]);
    }
    expect(pages).toEqual([[1, 2, 3], [1, 4, 5], [1, 5], [1, 5], [1, 5], [1, 5], [1, 5, 6], [1, 7, 8], [1, 9, 10]]);
    expect(w.turn('solaris')).not.toHaveProperty('failing');
  });

  it('on the fixed page 1 it no longer stops every pass: after 24 it is tried once a sweep', async () => {
    const top = spec.items[2];
    const w = makeWorld({ solaris: spec }, {
      cfg: SOLARIS,
      ledgers: { solaris: ledgerOf('solaris', spec.items.filter((i) => i !== top)) },
      ingest: (u) => (u.endsWith(`/${top}`) ? { status: 500 } : undefined),
    });
    const passes: number[][] = [];
    const tries: number[] = [];
    for (let h = 0; h < 36; h++) {
      w.at(h);
      const p = await w.pass();
      passes.push(p.pages('solaris'));
      if (p.posts('solaris').includes(top)) tries.push(h);
    }
    // 24 passes stall on page 1 (the sweep's first page); then the sweep moves, and the product is tried once per sweep.
    expect(passes.slice(0, 24)).toEqual(Array(24).fill([1]));
    expect(passes.slice(24, 36)).toEqual([[1, 2, 3], [1, 4, 5], [1, 6, 7], [1, 8, 9], [1, 10, 11], [1], [1, 2, 3], [1, 4, 5], [1, 6, 7], [1, 8, 9], [1, 10], [1]]);
    expect(tries).toEqual([...Array.from({ length: 24 }, (_, i) => i), 29, 35]);
  });

  describe('on the fixed page 1, in a sweep under way', () => {
    const top = spec.items[2];
    const sweep = { next: 5, startedAt: iso(T0 - HOUR_MS) };
    const seeded = (failing: unknown[], answer: number, more: { unknown?: string[]; cap?: number } = {}) => makeWorld({ solaris: spec }, {
      cfg: { ...SOLARIS, ...(more.cap !== undefined ? { storeEnqueueCaps: { solaris: more.cap } } : {}) },
      ledgers: { solaris: ledgerOf('solaris', spec.items.filter((i) => i !== top && !(more.unknown ?? []).includes(i)), { sweep, failing, hour: { start: iso(T0 - DAY_MS), reads: 0, posts: 0 } }) },
      ingest: (u) => (u.endsWith(`/${top}`) ? { status: answer } : undefined),
    });

    it('one the post cap left untried is not marked: the next pass tries it', async () => {
      const other = spec.items[3];
      const w = seeded([{ id: top, fails: 30, sweep: iso(T0 - DAY_MS) }], 500, { unknown: [other], cap: 1 });
      expect((await w.pass()).posts('solaris')).toEqual([other]);
      expect(w.turn('solaris')?.failing).toEqual([{ id: top, fails: 30, sweep: iso(T0 - DAY_MS) }]);
      w.at(1);
      expect((await w.pass()).posts('solaris')).toEqual([top]);
    });

    it('the 24th failed pass marks it tried in this sweep, so the next pass reads on', async () => {
      const w = seeded([{ id: top, fails: 23, sweep: iso(T0 - DAY_MS) }], 500);
      const first = await w.pass();
      expect([first.pages('solaris'), first.posts('solaris')]).toEqual([[1], [top]]);
      expect(w.turn('solaris')?.failing).toEqual([{ id: top, fails: 24, sweep: sweep.startedAt }]);
      w.at(1);
      const next = await w.pass();
      expect([next.pages('solaris'), next.posts('solaris')]).toEqual([[1, 5, 6], []]);
      // Every product on the three pages is counted, the one not tried this pass too.
      expect(next.store('solaris').discovered).toBe(30);
    });

    it('a remembered product the scraper refuses (4xx) is also tried once a sweep, and stays remembered', async () => {
      const w = seeded([{ id: top, fails: 30, sweep: iso(T0 - DAY_MS) }], 422);
      const first = await w.pass();
      expect([first.pages('solaris'), first.posts('solaris')]).toEqual([[1, 5, 6], [top]]);
      expect(first.store('solaris').recentNew).toBe(1);
      expect(w.turn('solaris')?.failing).toEqual([{ id: top, fails: 30, sweep: sweep.startedAt }]);
      w.at(1);
      expect((await w.pass()).posts('solaris')).toEqual([]);
    });
  });

  it('the list is bounded: the oldest id is dropped for a new one', async () => {
    const old = Array.from({ length: MAX_FAILING_IDS }, (_, i) => ({ id: `old${i}`, fails: 30, sweep: iso(T0 - DAY_MS) }));
    const w = failingWorld({ turn: { failing: old, hour: { start: iso(T0 - DAY_MS), reads: 0, posts: 0 } } });
    w.at(0);
    await w.pass();
    w.at(1);
    await w.pass();
    const failing = w.turn('solaris')?.failing as Array<{ id: string }>;
    expect(failing).toHaveLength(MAX_FAILING_IDS);
    expect(failing[0].id).toBe('old1');
    expect(failing[MAX_FAILING_IDS - 1]).toEqual({ id: bad, fails: 1, sweep: iso(T0) });
  });

  it('the saved list is checked: bad entries are dropped, at most the newest 200 are kept', () => {
    expect(MAX_FAILING_IDS).toBe(200);
    const hour = { start: iso(T0), reads: 0, posts: 0 };
    const good1 = { id: 'a', fails: 3, sweep: iso(T0) };
    const r = readListTurn({ hour, failing: [good1, { id: '', fails: 1, sweep: iso(T0) }, { id: 'b', fails: -1, sweep: iso(T0) }, { id: 'c', fails: 1 }, { id: 'd', fails: 1, sweep: 'x' }, 'e', null] }, T0);
    expect(r.state.failing).toEqual([good1]);
    expect(r.problems).toEqual([]);
    expect(readListTurn({ hour, failing: 'x' }, T0).state).not.toHaveProperty('failing');
    expect(readListTurn({ hour, failing: [] }, T0).state).not.toHaveProperty('failing');
    const many = Array.from({ length: 250 }, (_, i) => ({ id: `i${i}`, fails: 1, sweep: iso(T0) }));
    const kept = readListTurn({ hour, failing: many }, T0).state.failing!;
    expect([kept.length, kept[0].id, kept[199].id]).toEqual([200, 'i50', 'i249']);
  });
});
