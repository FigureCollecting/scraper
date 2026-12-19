/**
 * U2-13 and section 5's U2 golden: U1's invariant scenarios (helpers/paceInvariantKinds.ts) replayed through
 * startAdaptivePace, against the send logs that module recorded on develop 65ae2227 with SCRAPE_HOST_PAUSE on
 * (fixtures/hostClock/paceInvariantBase.json; `deployed: ` entries with CATALOG_STORE_TIMEOUT_MS at its
 * deployed 60 s, the other entries with it unset).
 *   - SCRAPE_ADAPTIVE_PACE unset, off or invalid, or the store not durable: every send, MFC's and the other
 *     store's, exactly as on develop, for every kind.
 *   - The pace on and no MFC figure queued: every send exactly as on develop.
 * Fake clock and transport: no network.
 */
import { MFC } from '../helpers/hostPauseHarness';
import { KINDS, NO_MFC_FIGURES, run, type Kind, type Sends } from '../helpers/paceInvariantKinds';

jest.mock('../../services/genericScraper', () => ({
  BrowserPool: { getStealthBrowser: jest.fn(), getBrowser: jest.fn(), returnBrowser: jest.fn(), getPoolSize: () => 2, getPoolCapacity: () => 3, reset: jest.fn() },
}));
jest.mock('../../services/webhookClient', () => ({
  notifyItemSuccess: async () => true, notifyItemFailed: async () => true, notifyItemSkipped: async () => true,
}));

import * as fs from 'node:fs';
import * as path from 'node:path';
import { startAdaptivePace, type PaceLatchStore } from '../../services/adaptivePace';
import { hostPause } from '../../services/hostPause';
import { createMemoryQueueStore } from '../../services/queueStore';

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'hostClock', 'paceInvariantBase.json');
const base: Record<string, Sends> = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const DURABLE: PaceLatchStore = { durable: true, saveLatch: () => undefined, latches: () => [] };
const ON = `${MFC}=3000:30000@1`;

/** Run a kind with the pace started from `raw` on `store` (the queue's own store stays as on develop). */
async function withPace(kind: Kind, raw: string | undefined, store: PaceLatchStore, deployed = false): Promise<{ sends: Sends; on: boolean }> {
  let on = false;
  const sends = await run(kind, rig => {
    const started = startAdaptivePace({ raw, clock: rig.clock, cooldown: rig.cooldown, store, pauseCovers: host => hostPause().covers(host) });
    on = started.pace.covers(MFC);
    rig.queue.setAdaptivePace(started.pace);
  }, deployed);
  return { sends, on };
}

jest.setTimeout(180_000);
beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  process.env.SCRAPE_HOST_PAUSE = MFC;
});
afterEach(() => { delete process.env.SCRAPE_HOST_PAUSE; });

const OFF: Array<[string, string | undefined, PaceLatchStore]> = [
  ['unset', undefined, DURABLE],
  ['off', 'off', DURABLE],
  ['invalid', `${MFC}=fast`, DURABLE],
  ['store not durable', ON, createMemoryQueueStore()],
];

describe.each(Object.entries({ ...KINDS, ...NO_MFC_FIGURES }))('%s', (name, kind) => {
  it.each(OFF)('SCRAPE_ADAPTIVE_PACE %s: every send exactly as on develop', async (_label, raw, store) => {
    const { sends, on } = await withPace(kind, raw, store);
    expect(on).toBe(false);
    expect(sends).toEqual(base[name]);
  });
});

/**
 * The pace on with MFC figures queued: the other store sends the same requests, each no earlier than on
 * develop. It is not always byte-identical: the queue is serial, so when MFC's figures go at other times (or
 * wait out their 10 minutes after a failure) the other store's turns shift, later only (measured: 3 of 16
 * kinds, timeouts, network errors and the 429 on every 5th send).
 */
describe.each(Object.entries(KINDS))('%s, the pace on', (name, kind) => {
  it('the other store: the same requests, the n-th never earlier than on develop', async () => {
    const { sends, on } = await withPace(kind, ON, DURABLE, true);
    const was = base[`deployed: ${name}`].other;
    expect(on).toBe(true);
    expect(sends.other.map(([, what]) => what).sort()).toEqual(was.map(([, what]) => what).sort());
    sends.other.forEach(([at], n) => expect(at).toBeGreaterThanOrEqual(was[n][0]));
    process.stdout.write(`[U2-13] ${name}: other store byte-identical ${JSON.stringify(sends.other) === JSON.stringify(was)}\n`);
  });
});

describe.each(Object.entries(NO_MFC_FIGURES))('%s, the pace on', (name, kind) => {
  it('every send exactly as on develop (MFC images and list pages, the other store)', async () => {
    const { sends, on } = await withPace(kind, ON, DURABLE, true);
    expect(on).toBe(true);
    expect(sends.mfc.length).toBeGreaterThan(10);
    expect(sends).toEqual(base[`deployed: ${name}`]);
  });
});
