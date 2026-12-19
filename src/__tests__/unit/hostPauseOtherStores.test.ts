/**
 * U1-15: what a store that is NOT a pause host does with each answer, one store per transport. The table
 * was measured on the code before U1; it must read the same with SCRAPE_HOST_PAUSE unset and naming MFC.
 */
import { CLEAN, CLOUDFLARE, MFC, MIN, T0, advance, makeRig, type Answer, type StoreSpec } from '../helpers/hostPauseHarness';

jest.mock('../../services/genericScraper', () => ({
  BrowserPool: { getStealthBrowser: jest.fn(), getBrowser: jest.fn(), returnBrowser: jest.fn(), getPoolSize: () => 2, getPoolCapacity: () => 3, reset: jest.fn() },
}));
jest.mock('../../services/webhookClient', () => ({
  notifyItemSuccess: async () => true, notifyItemFailed: async () => true, notifyItemSkipped: async () => true,
}));

const STORES: StoreSpec[] = [
  { siteId: 'imp', domain: 'imp.test', baseDelayMs: 1000, searchFetch: { transport: 'impersonate', browser: 'chrome142' } },
  { siteId: 'http', domain: 'http.test', baseDelayMs: 1000, searchFetch: { transport: 'http' } },
  { siteId: 'tab', domain: 'tab.test', baseDelayMs: 1000, searchFetch: { transport: 'browser', access: 'cloudflare' } },
];
const ANSWERS: Record<string, Answer> = {
  429: { status: 429, body: 'Too many requests', retryAfter: '600' },
  403: { status: 403, body: 'Forbidden' },
  500: { status: 500, body: 'Internal error' },
  empty: { status: 200, body: '' },
  cloudflare: { status: 403, body: CLOUDFLARE },
  mitigated: { status: 200, body: CLEAN, mitigated: 'challenge' },
};

/** [failure row, its attempts, request times, stop in minutes, global delay raised] per answer; `tab` where it differs. */
const BEFORE_U1: Record<string, unknown[]> = {
  429: ['http_429/429', 3, [0, 2894, 6946], 0, true],
  403: ['http_403/403', 1, [0], 0, false],
  500: ['http_5xx/500', 3, [0, 1000, 2000], 0, false],
  empty: ['ok', 0, [0], 0, false],
  cloudflare: ['challenge/-', 1, [0], 30, true],
  'cloudflare tab': ['challenge/-', 1, [0], 180, true],
  mitigated: ['ok', 0, [0], 0, false],
};

afterEach(() => {
  delete process.env.SCRAPE_HOST_PAUSE;
  jest.useRealTimers();
});

async function outcome(spec: StoreSpec, answer: Answer) {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  const rig = makeRig({ specs: [spec], answer: () => answer });
  rig.enqueue(`https://${spec.domain}/item/1`);
  const start = rig.queue.getStats().currentDelay;
  await advance(2 * MIN);
  const { currentDelay } = rig.queue.getStats();
  const row = rig.reports[0];
  rig.queue.stop();
  rig.queue.clear();
  return [
    row ? `${row.reasonClass}/${row.httpStatus ?? '-'}` : 'ok',
    Number(/gave up after (\d+)/.exec(row?.message ?? '')?.[1] ?? 0),
    rig.sends.map(s => s.at),
    rig.cooldown.history()[0]?.lastWindowMin ?? 0,
    currentDelay > start,
  ];
}

describe.each([['unset', undefined], ['naming MFC', MFC]])('SCRAPE_HOST_PAUSE %s', (_what, value) => {
  beforeEach(() => {
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
    if (value === undefined) delete process.env.SCRAPE_HOST_PAUSE; else process.env.SCRAPE_HOST_PAUSE = value;
  });

  it.each(Object.keys(ANSWERS).flatMap(name => STORES.map(store => [name, store.siteId, store] as const)))('%s from the %s store', async (name, siteId, store) => {
    expect(await outcome(store, ANSWERS[name])).toEqual(BEFORE_U1[`${name} ${siteId}`] ?? BEFORE_U1[name]);
  });
});
