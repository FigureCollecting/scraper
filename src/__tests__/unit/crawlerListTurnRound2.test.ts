/**
 * LIST-TURN, review round 1 rulings: a sweep page that keeps failing ends the sweep as incomplete (S1); one short
 * page needs a second one after it (S2); new products left unposted keep the sweep on their page (S3); 48 quiet
 * hours end a hold (S5); and the cases no test pinned (S6). Simulated clock, fake scraper, real ChallengeCooldown.
 */
import { loadCrawlerConfig } from '../../crawler/config';
import { createEmptyLedger, type Ledger } from '../../crawler/ledger';
import { recordHoldOf } from '../../crawler/listTurn';
import { idRun, itemUrl } from '../helpers/pagedCatalogEngine';
import { DAY_MS, HOUR_MS, T0, makeWorld } from '../helpers/listTurnWorld';
import { logger } from '../../utils/logger';

const iso = (ms: number): string => new Date(ms).toISOString();
const ledgerOf = (siteId: string, ids: string[]): Ledger => {
  const l = createEmptyLedger(siteId);
  for (const id of ids) l.enqueued[id] = { at: iso(T0 - 30 * DAY_MS), collectUrl: itemUrl(siteId, id) };
  return l;
};
const catalog = (pages: number, size = 10, last = size - 1) => ({ pageSize: size, items: idRun('p', 100_000, (pages - 1) * size + last) });
const knownWorld = (pages: number, opts: Parameters<typeof makeWorld>[1] = {}) => {
  const spec = catalog(pages);
  return makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items) }, ...opts });
};
const page = (ids: string[], hasMore: boolean) => ({ status: 200, body: { items: ids.map((id) => ({ itemId: id, collectUrl: itemUrl('sentai', id) })), hasMore } });

describe('S1. a sweep page that keeps failing', () => {
  it.each([
    ['refused', { status: 502, body: { error: 'catalog failed', reported: true } }],
    ['a 5xx of our own', { status: 500, body: {} }],
    ['not a list', { status: 200, body: { nothing: true } }],
  ])('%s three times in a row ends the sweep as incomplete, once logged; the next pass starts at page 1', async (_label, bad) => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const w = knownWorld(9, { reply: (_s, p) => (p === 2 ? bad : undefined) });
    const pages: number[][] = [];
    const ended: unknown[] = [];
    for (let h = 0; h < 6; h++) {
      w.at(h);
      const p = await w.pass();
      pages.push(p.pages());
      ended.push(p.store().listTurn!.sweepEnded);
    }
    expect(pages).toEqual([[1], [2], [2], [2], [1], [2]]);
    expect(ended[3]).toEqual({ startedAt: iso(T0), endedAt: iso(T0 + 3 * HOUR_MS), pages: 1, end: 'incomplete' });
    expect(warn.mock.calls.filter(([m]) => String(m).includes('incomplete'))).toHaveLength(1);
    expect(w.turn()?.sweep).toMatchObject({ next: 2, fails: 1 });
  });

  it('a timed-out page counts too', async () => {
    const w = knownWorld(9);
    const fetch: typeof w.engine.fetch = async (url, init) => {
      if (url.includes('page=2')) throw new Error('This operation was aborted');
      return w.engine.fetch(url, init);
    };
    for (let h = 0; h < 4; h++) {
      w.at(h);
      await w.pass({}, { fetch, readChallengeHistory: async () => [] });
    }
    expect(w.turn()?.last).toMatchObject({ end: 'incomplete', pages: 1 });
  });

  it('a page served in between starts the count again', async () => {
    let n = 0;
    const w = knownWorld(9, { reply: (_s, p) => (p === 2 && ++n !== 3 ? { status: 502, body: {} } : undefined) });
    for (let h = 0; h < 7; h++) {
      w.at(h);
      await w.pass();
    }
    // Page 2 failed, failed, was served; page 3 onwards were read.
    expect(w.turn()).not.toHaveProperty('last');
    expect(w.turn()?.sweep).toMatchObject({ next: 6 });
  });

  it('a cooling host is no ask of the store: it never ends the sweep', async () => {
    const w = knownWorld(9, { reply: (_s, p) => (p === 2 ? { status: 503, body: { error: 'cooldown', remainingMs: 1 } } : undefined) });
    for (let h = 0; h < 6; h++) {
      w.at(h);
      await w.pass();
    }
    expect(w.turn()?.sweep).toEqual({ next: 2, startedAt: iso(T0) });
  });

  it('a failing fixed page outside the sweep does not count against the sweep page', async () => {
    let broken = false;
    const w = knownWorld(20, { cfg: { listTurn: { sentai: { fixed: 1, sweep: 1 } } }, reply: (_s, p) => (broken && p === 1 ? { status: 502, body: {} } : undefined) });
    for (let h = 0; h < 3; h++) {
      w.at(h);
      await w.pass();
    }
    broken = true;
    for (let h = 3; h < 7; h++) {
      w.at(h);
      expect((await w.pass()).pages()).toEqual([1]);
    }
    expect(w.turn()?.sweep).toEqual({ next: 5, startedAt: iso(T0) });
  });
});

describe('S2. a short or empty page needs a second one after it', () => {
  it('one short page in the middle: the next page is full, so the sweep goes on', async () => {
    const spec = catalog(9);
    const short = spec.items.slice(30, 35);
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items) }, reply: (_s, p) => (p === 4 ? page(short, false) : undefined) });
    const ended: unknown[] = [];
    for (let h = 0; h < 6; h++) {
      w.at(h);
      ended.push((await w.pass()).store().listTurn!.sweepEnded);
    }
    expect(ended).toEqual([null, null, null, null, null, null]);
    expect(w.turn()?.sweep).toEqual({ next: 7, startedAt: iso(T0) });
  });

  it('an empty page that says there is more is not an end either', async () => {
    const w = knownWorld(9, { reply: (_s, p) => (p === 3 ? page([], true) : undefined) });
    for (let h = 0; h < 5; h++) {
      w.at(h);
      await w.pass();
    }
    expect(w.turn()).not.toHaveProperty('last');
    expect(w.turn()?.sweep).toMatchObject({ next: 6 });
  });

  it('the confirming read is within the hour\'s cap: Solaris 1:2 reads it as the second sweep page', async () => {
    const spec = catalog(5);
    const w = makeWorld({ solaris: spec }, { cfg: { stores: ['solaris'], listTurn: { solaris: { fixed: 1, sweep: 2 } } }, ledgers: { solaris: ledgerOf('solaris', spec.items) } });
    const pages: number[][] = [];
    for (let h = 0; h < 4; h++) {
      w.at(h);
      pages.push((await w.pass()).pages('solaris'));
    }
    expect(pages).toEqual([[1, 2, 3], [1, 4, 5], [1, 6], [1, 2, 3]]);
    expect(w.turn('solaris')?.last).toMatchObject({ pages: 5, end: 'end' });
  });

  it('a confirming page that keeps failing ends the sweep as incomplete, never complete', async () => {
    const w = knownWorld(3, { reply: (_s, p) => (p === 4 ? { status: 502, body: {} } : undefined) });
    for (let h = 0; h < 6; h++) {
      w.at(h);
      await w.pass();
    }
    expect(w.turn()?.last).toMatchObject({ pages: 3, end: 'incomplete' });
  });

  it('an empty page that says there is more, then an empty page: the sweep ends at the first', async () => {
    const w = knownWorld(9, { reply: (_s, p) => (p === 3 ? page([], true) : p === 4 ? page([], false) : undefined) });
    for (let h = 0; h < 4; h++) {
      w.at(h);
      await w.pass();
    }
    expect(w.turn()?.last).toMatchObject({ pages: 3, end: 'end' });
  });

  it('F4: Sentai over 48 h: the first sweep reads 1, 2, 3; once page 2 is a confirmed end, later sweeps read 1, 2', async () => {
    const spec = { pageSize: 250, items: idRun('p', 100_000, 445) };
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items) } });
    const perDay = [0, 0];
    for (let h = 0; h < 48; h++) {
      w.at(h);
      perDay[Math.floor(h / 24)] += (await w.pass()).pages().length;
    }
    expect(w.engine.pages('sentai')).toEqual([1, 2, 3, ...Array.from({ length: 45 }, (_, i) => (i % 2) + 1)]);
    expect(perDay).toEqual([24, 24]);
    expect(w.turn()?.last).toMatchObject({ pages: 2, end: 'end' });
  });

  it('F4: a store that grows a page sweeps on, and its new short page needs a second sighting', async () => {
    const spec = { pageSize: 250, items: idRun('p', 100_000, 445) };
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items) } });
    for (let h = 0; h < 3; h++) {
      w.at(h);
      await w.pass();
    }
    // 505 products: pages 1 and 2 full, page 3 holds 5.
    const grown = idRun('g', 999, 60);
    w.engine.prepend('sentai', grown);
    for (const id of grown) w.ledgers.files.get('sentai')!.enqueued[id] = { at: iso(T0), collectUrl: itemUrl('sentai', id) };
    const pages: number[] = [];
    for (let h = 3; h < 8; h++) {
      w.at(h);
      pages.push(...(await w.pass()).pages());
    }
    expect(pages).toEqual([1, 2, 3, 4, 1]);
    expect(w.turn()?.last).toMatchObject({ pages: 3, end: 'end' });
  });

  it('F4: a store whose page 2 is now empty still needs the second sighting', async () => {
    const spec = { pageSize: 250, items: idRun('p', 100_000, 445) };
    let shrunk = false;
    const full = spec.items.slice(0, 250);
    const w = makeWorld({ sentai: spec }, {
      ledgers: { sentai: ledgerOf('sentai', spec.items) },
      reply: (_s, p) => (!shrunk ? undefined : p === 1 ? page(full, true) : page([], false)),
    });
    for (let h = 0; h < 3; h++) {
      w.at(h);
      await w.pass();
    }
    shrunk = true;
    const pages: number[] = [];
    for (let h = 3; h < 7; h++) {
      w.at(h);
      pages.push(...(await w.pass()).pages());
    }
    expect(pages).toEqual([1, 2, 3, 1]);
  });

  it('F4: an earlier end at another page, or a ceiling or incomplete end, still needs the second sighting', async () => {
    for (const last of [{ pages: 3, end: 'end' }, { pages: 2, end: 'ceiling' }, { pages: 2, end: 'incomplete' }]) {
      const spec = { pageSize: 250, items: idRun('p', 100_000, 445) };
      const w = makeWorld({ sentai: spec }, { ledgers: { sentai: { ...ledgerOf('sentai', spec.items), recent: { listTurn: { last: { startedAt: iso(T0 - DAY_MS), endedAt: iso(T0 - DAY_MS), ...last }, hour: { start: iso(T0 - DAY_MS), reads: 0, posts: 0 } } as never } } } });
      for (let h = 0; h < 3; h++) {
        w.at(h);
        await w.pass();
      }
      expect(w.engine.pages('sentai')).toEqual([1, 2, 3]);
    }
  });

  it('an empty page 1 still starts no sweep', async () => {
    const w = makeWorld({ sentai: catalog(2) }, { reply: () => page([], false) });
    for (let h = 0; h < 2; h++) {
      w.at(h);
      expect((await w.pass()).pages()).toEqual([1]);
    }
    expect(w.turn()).not.toHaveProperty('sweep');
  });
});

describe('S3. new products left unposted keep the sweep on their page', () => {
  it('past the cap: the page is read again on the next passes until all were posted, then the sweep moves on', async () => {
    const spec = catalog(9);
    const unknown = spec.items.slice(20, 30);
    const w = makeWorld({ solaris: spec }, { cfg: { stores: ['solaris'], listTurn: { solaris: { fixed: 1, sweep: 2 } }, storeEnqueueCaps: { solaris: 4 } }, ledgers: { solaris: ledgerOf('solaris', spec.items.filter((i) => !unknown.includes(i))) } });
    const pages: number[][] = [];
    const posted: number[] = [];
    for (let h = 0; h < 4; h++) {
      w.at(h);
      const p = await w.pass();
      pages.push(p.pages('solaris'));
      posted.push(p.posts('solaris').length);
    }
    expect(pages).toEqual([[1, 2, 3], [1, 3], [1, 3, 4], [1, 5, 6]]);
    expect(posted).toEqual([4, 4, 2, 0]);
  });

  it('for at most 24 passes on one page; then it moves on and says how many were left behind', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const spec = catalog(9);
    const unknown = spec.items.slice(24, 30);
    // A global cap of 0 (the discovery dry run) never posts, so page 3's six new products are never tried.
    const w = makeWorld({ sentai: spec }, { cfg: { maxEnqueuePerStore: 0 }, ledgers: { sentai: ledgerOf('sentai', spec.items.filter((i) => !unknown.includes(i))) } });
    const pages: number[] = [];
    for (let h = 0; h < 27; h++) {
      w.at(h);
      pages.push(...(await w.pass()).pages());
      if (h === 24) expect(warn.mock.calls.filter(([m]) => String(m).includes('left behind'))).toEqual([]);
    }
    expect(pages).toEqual([1, 2, ...Array(24).fill(3), 4]);
    expect(warn.mock.calls.filter(([m]) => String(m).includes('left behind'))).toEqual([[expect.any(String), { siteId: 'sentai', page: 3, passes: 24, left: 6 }]]);
  });

  it('F1: an unreadable health read holds the products and does not stall the sweep', async () => {
    const spec = catalog(9);
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items.slice(10)) }, health: () => 'down' });
    const p = await w.pass();
    expect(p.posts()).toEqual([]);
    expect(p.store().listTurn).toMatchObject({ held: 10, holdState: 'unknown' });
    expect(w.turn()?.sweep).toEqual({ next: 2, startedAt: iso(T0) });
  });

  it.each([
    ['up', () => ({ challengeHistory: [] })],
    ['down for good', () => 'down'],
  ])('F1: with health %s, a first sweep over pages that each hold a new product takes the same passes', async (_label, health) => {
    const spec = catalog(9);
    const fresh = new Set(spec.items.filter((_, i) => i % 10 === 3));
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items.filter((i) => !fresh.has(i))) }, health });
    let passes = 0;
    while (!w.turn()?.last && passes < 60) {
      w.at(passes++);
      await w.pass();
    }
    // Pages 1-9, then the empty page 10 that confirms the short page 9.
    expect(passes).toBe(10);
  });

  it('products the scraper refused (4xx) were tried: the sweep moves on, and the next sweep meets them again', async () => {
    const spec = catalog(9);
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items.slice(10)) }, ingest: () => ({ status: 422 }) });
    expect((await w.pass()).posts()).toHaveLength(10);
    expect(w.turn()?.sweep).toEqual({ next: 2, startedAt: iso(T0) });
  });

  it('posts that could not be counted first leave the sweep on the page', async () => {
    const spec = catalog(9);
    const w = makeWorld({ sentai: spec }, { ledgers: { sentai: ledgerOf('sentai', spec.items.slice(10)) } });
    let saves = 0;
    // The second save (the post reservation) fails; every other save works.
    const p = await w.pass({}, { ledgerStore: { load: w.ledgers.load, save: async (l) => { if (++saves !== 2) await w.ledgers.save(l); else throw new Error('disk full'); } } });
    expect(p.posts()).toEqual([]);
    expect(w.turn()?.sweep).toMatchObject({ next: 1 });
  });

  it('a page served in between failures starts the fail count again, even when the sweep stays on it', async () => {
    const spec = catalog(9);
    const fresh = idRun('n', 9, 5);
    // Page 2: fails, fails, served (5 new, cap 1: the sweep stays), fails, fails, served, ...
    let n = 0;
    const w = makeWorld({ sentai: { ...spec, items: [...spec.items.slice(0, 10), ...fresh, ...spec.items.slice(10)] } }, {
      cfg: { storeEnqueueCaps: { sentai: 1 } },
      ledgers: { sentai: ledgerOf('sentai', spec.items) },
      reply: (_s, p) => (p === 2 && ++n % 3 !== 0 ? { status: 502, body: {} } : undefined),
    });
    for (let h = 0; h < 8; h++) {
      w.at(h);
      await w.pass();
    }
    expect(w.turn()).not.toHaveProperty('last');
    expect(w.turn()?.sweep).toMatchObject({ next: 2, stay: 2, fails: 1 });
  });

  it('held products of a denied store do not stall the sweep', async () => {
    const spec = catalog(4);
    const w = makeWorld({ sentai: { ...spec, items: ['n1', ...spec.items] } }, { ledgers: { sentai: ledgerOf('sentai', spec.items) } });
    w.clock.set(T0 - HOUR_MS);
    w.cooldown.open('sentai.test', 'browser check');
    const pages: number[] = [];
    for (let h = 0; h < 3; h++) {
      w.at(h);
      pages.push(...(await w.pass()).pages());
    }
    expect(pages).toEqual([1, 2, 3]);
  });
});

describe('a scraper that is unwell', () => {
  it('ends the pass at once: no further fixed page either', async () => {
    const w = makeWorld({ sentai: catalog(9) }, { cfg: { listTurn: { sentai: { fixed: 2, sweep: 1 } } }, ingest: () => ({ status: 500 }) });
    expect((await w.pass()).pages()).toEqual([1]);
  });
});

describe('S5. 48 quiet hours end a hold', () => {
  const entry = (openedAgoMs: number, windowMin = 30) => [{ host: 'a.test', open: false, lastOpenedAt: iso(T0 - openedAgoMs), lastWindowMin: windowMin, lastClearedAt: null }];

  it.each([
    ['closed exactly 48 h ago', 48 * HOUR_MS + 30 * 60_000, 30, 'clean'],
    ['closed 1 ms short of 48 h', 48 * HOUR_MS + 30 * 60_000 - 1, 30, 'denied'],
    ['a 6 h stop closed 48 h ago', 54 * HOUR_MS, 360, 'clean'],
    ['a 6 h stop closed 47 h ago', 53 * HOUR_MS, 360, 'denied'],
  ])('%s: %s', (_label, ago, windowMin, expected) => {
    expect(recordHoldOf(entry(ago, windowMin), 'a.test', T0)).toBe(expected);
  });

  it.each([
    ['no window length', { lastWindowMin: undefined }],
    ['a text window length', { lastWindowMin: '30' }],
    ['a negative window length', { lastWindowMin: -1 }],
    ['an unreadable stop time', { lastOpenedAt: 'x' }],
  ])('a stop that cannot be dated (%s) keeps the hold', (_label, over) => {
    expect(recordHoldOf([{ ...entry(60 * DAY_MS)[0], ...over }], 'a.test', T0)).toBe('denied');
  });

  it('a trial that answered 404 left the stop uncleared: 48 h after it closed, the held products go out', async () => {
    const spec = catalog(1);
    // A fixed page 1, so every pass reads the page n1 is on.
    const w = makeWorld({ sentai: { ...spec, items: ['n1', ...spec.items] } }, { cfg: { listTurn: { sentai: { fixed: 1, sweep: 1 } } }, ledgers: { sentai: ledgerOf('sentai', spec.items) } });
    w.cooldown.open('sentai.test', 'browser check');
    const posted: number[] = [];
    for (const h of [0, 48, 49]) {
      w.at(h);
      posted.push((await w.pass()).posts().length);
    }
    // The stop closed at 0:30 + 30 min = 1:00; 48 h later is 49:00, so the pass at 48:30 still holds.
    expect(posted).toEqual([0, 0, 1]);
  });
});

describe('S6. cases no test pinned', () => {
  it('a stop and a clear at the same instant: clean', () => {
    expect(recordHoldOf([{ host: 'a.test', open: false, lastOpenedAt: iso(T0), lastClearedAt: iso(T0) }], 'a.test', T0)).toBe('clean');
  });

  it('two entries for one host: the first decides', () => {
    const clean = { host: 'a.test', open: false, lastOpenedAt: iso(T0), lastClearedAt: iso(T0) };
    const denied = { host: 'a.test', open: true, lastOpenedAt: iso(T0), lastClearedAt: null };
    expect(recordHoldOf([clean, denied], 'a.test', T0)).toBe('clean');
    expect(recordHoldOf([denied, clean], 'a.test', T0)).toBe('denied');
  });

  it.each([
    ['denied second', ['b.test', 'a.test'], 'denied'],
    ['denied first', ['a.test', 'b.test'], 'denied'],
    ['unknown second', ['b.test', 'c.test'], 'unknown'],
  ])('a page with products on two hosts: the worst decides (%s)', async (_label, hosts, expected) => {
    const history = [
      { host: 'a.test', open: true, lastOpenedAt: iso(T0), lastClearedAt: null },
      { host: 'c.test', open: false, lastOpenedAt: iso(T0), lastClearedAt: 'x' },
    ];
    const w = makeWorld({ sentai: catalog(1) }, {
      health: () => ({ challengeHistory: history }),
      reply: () => ({ status: 200, body: { items: hosts.map((h, i) => ({ itemId: `i${i}`, collectUrl: `https://${h}/p/${i}` })), hasMore: false } }),
    });
    expect((await w.pass()).store().listTurn).toMatchObject({ holdState: expected, held: 2 });
  });

  it('the saved hold says which: unknown, then denied keeps the first since', async () => {
    let health: unknown = 'down';
    const spec = catalog(9);
    const w = makeWorld({ sentai: { ...spec, items: ['n1', ...spec.items] } }, { ledgers: { sentai: ledgerOf('sentai', spec.items) }, health: () => health });
    await w.pass();
    expect(w.turn()?.hold).toEqual({ since: iso(T0), state: 'unknown' });
    health = { challengeHistory: [{ host: 'sentai.test', open: true, lastOpenedAt: iso(T0), lastClearedAt: null }] };
    w.at(1);
    await w.pass();
    expect(w.turn()?.hold).toEqual({ since: iso(T0), state: 'denied' });
    health = 'down';
    w.at(2);
    await w.pass();
    expect(w.turn()?.hold).toEqual({ since: iso(T0), state: 'unknown' });
  });

  it('the health read has its own setting, 10 s by default, never below 1 s', () => {
    const load = (v?: string) => loadCrawlerConfig({ CRAWLER_STORES: 'sentai', ...(v === undefined ? {} : { CRAWLER_HEALTH_TIMEOUT_MS: v }) }, []).healthTimeoutMs;
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect(load()).toBe(10_000);
    expect(load('2500')).toBe(2500);
    expect(load('1')).toBe(1000);
    expect(load('0')).toBe(1000);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('CRAWLER_HEALTH_TIMEOUT_MS'), expect.anything());
  });
});

describe('store names that are object keys', () => {
  it.each([['__proto__'], ['constructor'], ['toString'], ['hasOwnProperty'], ['valueOf']])('%s is refused loudly', (name) => {
    expect(() => loadCrawlerConfig({ CRAWLER_STORES: `sentai,${name}`, CRAWLER_LIST_TURN: `${name}:0:1` }, [])).toThrow(/CRAWLER_LIST_TURN entry .* cannot be used as a store name/);
  });
});
