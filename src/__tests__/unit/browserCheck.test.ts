/**
 * The storefront platform's browser check ("Verify your browser", "Browser verification", "Verifying your
 * connection..."): one detector, its refusal kind, and the stop it opens for any host at every place that
 * reads an answer.
 */
import { assembleCatalog } from '../../driver/assembleCatalog';
import { assembleLookup } from '../../driver/assembleLookup';
import { assembleResolve } from '../../driver/assembleResolve';
import { buildProfileRegistry } from '../../driver/profileRegistry';
import { ChallengeCooldown } from '../../services/challengeCooldown';
import { isRecoveredBody } from '../../services/challengeRecovery';
import { createCapturingFetch } from '../../services/engineServices/capturingFetch';
import { isBrowserCheck } from '../../services/engineServices/challengeDetect';
import { buildExtractContext } from '../../services/engineServices/extractContext';
import { classifyFetchFailure } from '../../services/failureClassifier';
import { observeGate } from '../../services/gateSignal';
import { createImpitFetchers } from '../../services/impitFetch';
import { bodyKindOf, refusalFactsOf } from '../../services/refusalFacts';
import { CHECKS, CHECK_BUTTON, CHECK_CONNECTION, NOT_CHECKS, padded } from '../helpers/browserCheckPages';

const HOST = 'store.example.test';
const URL_JS = `https://${HOST}/products/figure.js`;
const MIN = 60_000;
const T0 = 1_000_000;
const noCookies = () => ({ cookiesFor: () => undefined, userAgentFor: () => undefined, markStale: jest.fn(() => true), markFresh: jest.fn(() => true) });

let now: number;
beforeEach(() => {
  now = T0;
  delete process.env.SCRAPE_HOST_PAUSE;
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
const register = () => new ChallengeCooldown({ now: () => now, windowMs: 30 * MIN });

describe('the detector', () => {
  it.each(CHECKS)('%s is a browser check', (_name, page) => {
    expect(isBrowserCheck(page)).toBe(true);
  });

  it.each(NOT_CHECKS)('%s is not', (_name, page) => {
    expect(isBrowserCheck(page)).toBe(false);
    expect(bodyKindOf(page)).not.toBe('browser-check');
  });

  it.each(CHECKS.flatMap(([name, page]) => [[1600, 4096], [1600, 28_000], [100, 56_000]].map(([title, body]) => [name, title, body, page] as const)))(
    '%s is found at the real sizes (title %d in, markers %d further)', (_name, title, body, page) => {
      expect(isBrowserCheck(padded(page, title, body))).toBe(true);
    });

  it.each([
    ['upper case tags', (p: string) => p.replace(/<(\/?)(title|h1)/g, (_m, s, t) => `<${s}${t.toUpperCase()}`)],
    ['a title with an attribute and line breaks', (p: string) => p.replace(/<title>([^<]*)/, '<title lang="en">\n  $1\n')],
    ['a byte order mark and a leading comment', (p: string) => `\uFEFF<!-- x -->${p}`],
    ['letters that grow in lower case before the title', (p: string) => p.replace('<head>', `<head><meta content="${'İ'.repeat(50)}">`)],
  ])('is found with %s', (_what, change) => {
    for (const [, page] of CHECKS) expect(isBrowserCheck(change(page))).toBe(true);
  });

  it('reads a hostile page in a moment', () => {
    const started = process.hrtime.bigint();
    for (const part of ['<script', '<title', '<h1', '<!--', '<svg>', '<', '<title>a</title', '<h1><h1>']) isBrowserCheck(`<html>${part.repeat(20_000)}`);
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(1000);
  });

  it('a value that is not text is not, and markers past the head of a huge page are not read', () => {
    expect(isBrowserCheck(undefined as unknown as string)).toBe(false);
    expect(isBrowserCheck(`<html>${' '.repeat(70 * 1024)}${CHECK_BUTTON}`)).toBe(false);
  });
});

describe('who refused', () => {
  it.each(CHECKS.filter(([, page]) => page !== CHECK_CONNECTION))('%s: kind browser-check, refused by the platform, whatever the headers say', (_name, page) => {
    expect(refusalFactsOf({ html: page, refusal: { server: 'cloudflare', cfRay: true } })).toMatchObject({ kind: 'browser-check', refusedBy: 'shopify' });
    expect(refusalFactsOf({ html: page, mitigated: 'challenge' }).refusedBy).toBe('shopify');
  });

  it('the connection page stays a Cloudflare challenge', () => {
    expect(refusalFactsOf({ html: CHECK_CONNECTION })).toMatchObject({ kind: 'cloudflare-challenge', refusedBy: 'cloudflare' });
  });
});

describe('observeGate: a check stops the host, on any host', () => {
  const judge = (cooldown: ChallengeCooldown, body: string, status: number | undefined, lane = 'http') =>
    observeGate({ cooldown, store: noCookies() }, { url: URL_JS, host: HOST, lane, body, ...(status === undefined ? { statusBlind: true } : { status }) });

  it.each(CHECKS.flatMap(([name, page]) => [403, 429, 503, 200, undefined].map(status => [name, status, page] as const)))('%s with status %p opens the 30 min stop', (_name, status, page) => {
    const cooldown = register();
    expect(judge(cooldown, page, status)).toBe('challenge');
    expect(cooldown.remaining(HOST)).toBe(30 * MIN);
  });

  it('doubles to the existing ceiling of 6 h while the check keeps coming back', () => {
    const cooldown = register();
    const windows: number[] = [];
    for (let i = 0; i < 6; i++) {
      judge(cooldown, CHECK_BUTTON, 403);
      windows.push(cooldown.remaining(HOST) / MIN);
      now += cooldown.remaining(HOST) + 1;
    }
    expect(windows).toEqual([30, 60, 120, 240, 360, 360]);
  });

  it('owes one trial after the stop: one send at a time until a clean page, then everyone may go', () => {
    const cooldown = register();
    judge(cooldown, CHECK_BUTTON, 403);
    now += 30 * MIN + 1;
    expect([cooldown.claimTrial(HOST), cooldown.claimTrial(HOST)]).toEqual([true, false]);
    expect(judge(cooldown, '{"error":"gone"}', 404)).toBe('other'); // answered, so the next one may go; still owed
    expect([cooldown.claimTrial(HOST), cooldown.claimTrial(HOST)]).toEqual([true, false]);
    expect(judge(cooldown, '{"id":1}', 200)).toBe('clean');
    expect([cooldown.claimTrial(HOST), cooldown.claimTrial(HOST)]).toEqual([true, true]);
  });

  it('a plain 403 on the same host opens nothing', () => {
    const cooldown = register();
    expect(judge(cooldown, '<html><body>Forbidden</body></html>', 403)).toBe('other');
    expect(cooldown.isOpen(HOST)).toBe(false);
  });

  it('a check the real browser met opens the browser lane\'s 3 h minimum', () => {
    const cooldown = register();
    judge(cooldown, CHECK_BUTTON, 200, 'browser');
    expect(cooldown.remaining(HOST)).toBe(180 * MIN);
  });

  it('marks stored cookies stale', () => {
    const store = { ...noCookies(), cookiesFor: () => ({ a: 'b' }) };
    observeGate({ cooldown: register(), store }, { url: URL_JS, host: HOST, lane: 'http', body: CHECK_BUTTON, status: 403 });
    expect(store.markStale).toHaveBeenCalledWith(HOST, 'http', 'browser check via http transport');
    expect(store.markFresh).not.toHaveBeenCalled();
  });
});

describe('the fetch lanes flag a check like any challenge', () => {
  const sink = { capture: jest.fn(async () => undefined) } as any;
  it.each(['impersonate', 'http', 'browser'] as const)('%s', async transport => {
    const page = async () => ({ html: CHECK_BUTTON, url: URL_JS, title: '', statusCode: 200 }) as any;
    const fetch = createCapturingFetch(
      { http: async () => ({ body: CHECK_BUTTON, status: 200 }), impersonate: async () => ({ body: CHECK_BUTTON, status: 200 }), browser: { scrapePage: page, scrapePageStealth: page } },
      sink,
      { cookieStore: { cookiesFor: () => undefined } as any },
    );
    expect(await fetch(URL_JS, { transport })).toMatchObject({ challenge: true, transport, status: 200 });
  });

  it('a check is never counted as a recovered page', () => {
    expect(isRecoveredBody(CHECK_BUTTON, 200)).toBe(false);
  });

  it('a check never primes the session again to ask a second time', async () => {
    const urls: string[] = [];
    const { detailed } = createImpitFetchers(() => ({
      fetch: async (url: string) => {
        urls.push(url);
        return { status: 403, text: async () => (url === URL_JS ? CHECK_CONNECTION : 'home') };
      },
    }) as any);
    expect((await detailed(URL_JS, { browser: 'chrome142', prime: { url: `https://${HOST}/` } })).body).toBe(CHECK_CONNECTION);
    expect(urls).toEqual([`https://${HOST}/`, URL_JS]);
  });
});

describe('the other readers: a search, a detail page and a follow-up stop the host too', () => {
  const caps = {
    siteId: 'store', name: 'store', domains: [HOST], requiresBrowser: false, allowedCookies: [],
    rateLimit: { domain: HOST, baseDelayMs: 0, minDelayMs: 0, maxDelayMs: 100, backoffMultiplier: 2, recoveryDivisor: 2, successThreshold: 3 },
    retrieval: {
      byId: { urlTemplate: `https://${HOST}/products/{id}.js` },
      bySearch: { urlTemplate: `https://${HOST}/search?q={q}`, scope: 'listed' },
      byListing: { urlTemplate: `https://${HOST}/products.json?limit=250&page={page}`, order: 'newest' },
      seedLists: [{ id: 'new', url: `https://${HOST}/collections/new`, cadence: 'weekly' }],
    },
  } as any;
  const ruleset = {
    siteId: 'store', version: '1.0.0', extract: jest.fn(), validate: () => ({ valid: true, errors: [], warnings: [] }),
    extractCandidates: jest.fn(() => []), extractListing: jest.fn(() => ({ items: [], hasMore: false })), extractSeedList: jest.fn(() => ({ items: [] })),
  } as any;
  const base = (cooldown: ChallengeCooldown, fetch: jest.Mock) => ({
    profiles: buildProfileRegistry([caps]), getRulesetForUrl: () => ruleset, fetchSearch: fetch, fetchSearchDetail: fetch, challengeCooldown: cooldown, cfCookieStore: noCookies() as any,
  });

  it.each([['a detail', { body: CHECK_BUTTON, status: 200 }], ['a bare body', CHECK_BUTTON]])('search, %s', async (_name, answer) => {
    const cooldown = register();
    const fetch = jest.fn(async () => answer);
    const lookup = assembleLookup(base(cooldown, fetch) as any);
    expect((await lookup.lookup('marin')).failed).toEqual(['store']);
    expect(cooldown.remaining(HOST)).toBe(30 * MIN);
    await lookup.lookup('marin');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(ruleset.extractCandidates).not.toHaveBeenCalled();
  });

  it.each(CHECKS)('after %s, the search, the listing and a detail page each owe the trial', async (_name, body) => {
    const answer = jest.fn(async () => ({ body, status: 403 }));
    const searched = register();
    await assembleLookup(base(searched, answer) as any).lookup('marin');
    const listed = register();
    await assembleCatalog(base(listed, answer) as any).catalog('store', 1);
    const confirmed = register();
    await assembleResolve({ profiles: buildProfileRegistry([caps]), getRulesetForUrl: () => ruleset, fetchDetail: async () => ({ html: body, statusCode: 403 }), challengeCooldown: confirmed } as any).resolve('store', ['1']);
    expect([searched, listed, confirmed].map(c => [c.isOpen(HOST), c.oneFirst(HOST)])).toEqual([[true, true], [true, true], [true, true]]);
  });

  it('a declared list page', async () => {
    const cooldown = register();
    const catalog = assembleCatalog(base(cooldown, jest.fn(async () => ({ body: CHECK_CONNECTION, status: 403 }))) as any);
    expect(await catalog.seed('store', 'new')).toEqual({ status: 'failed', siteId: 'store', reason: 'challenge page' });
    expect([cooldown.remaining(HOST), cooldown.trialBusy(HOST), cooldown.oneFirst(HOST)]).toEqual([30 * MIN, false, true]);
  });

  it('a detail page', async () => {
    const cooldown = register();
    const fetchDetail = jest.fn(async () => ({ html: CHECK_BUTTON, statusCode: 200 }));
    const resolve = assembleResolve({ profiles: buildProfileRegistry([caps]), getRulesetForUrl: () => ruleset, fetchDetail, challengeCooldown: cooldown } as any);
    const out = await resolve.resolve('store', ['1', '2']);
    expect(fetchDetail).toHaveBeenCalledTimes(1);
    expect(out.cooldown).toEqual(['2']);
    expect(cooldown.isOpen(HOST)).toBe(true);
  });

  it.each(['fetchBody', 'scrapePage'] as const)('a follow-up (%s)', async how => {
    const cooldown = register();
    const page = async () => ({ html: CHECK_BUTTON, url: URL_JS, title: '', statusCode: 200 }) as any;
    const context = buildExtractContext({
      config: {}, logger: console as any, primaryUrl: URL_JS, primaryFetchedAt: 0, baseDelayMs: 0, now: () => now, sleep: async () => undefined,
      scraping: { scrapePage: page, scrapePageStealth: page },
      capturingFetch: async () => ({ html: CHECK_BUTTON, status: 200, challenge: true, transport: 'http' }),
      gate: { cooldown, store: noCookies() as any },
    } as any);
    await (context.scraping as any)[how](URL_JS);
    expect(cooldown.isOpen(HOST)).toBe(true);
  });
});

it('a check books as a challenge in the failure table', () => {
  expect(classifyFetchFailure({ httpStatus: 403, challenge: true }).reasonClass).toBe('http_403'); // unchanged
});
