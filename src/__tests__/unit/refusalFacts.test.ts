/**
 * refusalFacts — WHO refused a record fetch, read off the response's shape (never its private values).
 *
 * Every denied or throttled fetch used to say only "answered HTTP 403". These cases fix what each
 * kind of refusal records: the identifying header facts, the body's KIND (never its text), a length
 * bucket, and the one-word `refusedBy` verdict.
 */
import {
  bodyKindOf,
  formatRefusal,
  isRefusalStatus,
  lengthBucket,
  refusalFactsOf,
  refusalHeadersOf,
  refusalLogLine,
  refusedByOf,
} from '../../services/refusalFacts';

const CF_CHALLENGE_BODY =
  '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={}</script></body></html>';
const CF_BLOCK_BODY =
  '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body><div id="cf-error-details">blocked</div></body></html>';
const SHOPIFY_403_BODY =
  '<!DOCTYPE html><html><head><title>Access denied</title><link href="https://cdn.shopify.com/s/files/x.css"></head><body>' +
  'Access denied'.repeat(150) +
  '</body></html>';

/** A Headers bag, as impit and fetch hand it over. */
function bag(entries: Record<string, string>): Headers {
  return new Headers(entries);
}

describe('refusalFactsOf — one case per kind of refusal (acceptance 1)', () => {
  it('a Cloudflare challenge 403 (cf-mitigated: challenge) → refusedBy=cloudflare, kind=cloudflare-challenge', () => {
    const facts = refusalFactsOf({
      html: CF_CHALLENGE_BODY,
      mitigated: 'challenge',
      refusal: refusalHeadersOf(bag({ server: 'cloudflare', 'cf-ray': '8f00aa11bb22cc33-ORD', 'content-type': 'text/html; charset=UTF-8', 'cf-mitigated': 'challenge' })),
    });
    expect(facts).toEqual({
      refusedBy: 'cloudflare',
      server: 'cloudflare',
      cfMitigated: 'challenge',
      cfRay: true,
      contentType: 'text/html',
      vendorHeaders: [],
      kind: 'cloudflare-challenge',
      len: '<1k',
    });
  });

  it('a Cloudflare block 403 (server: cloudflare, no cf-mitigated) → refusedBy=cloudflare, kind=cloudflare-block', () => {
    const facts = refusalFactsOf({
      html: CF_BLOCK_BODY,
      refusal: refusalHeadersOf(bag({ server: 'cloudflare', 'cf-ray': 'abc-ORD', 'content-type': 'text/html' })),
    });
    expect(facts.refusedBy).toBe('cloudflare');
    expect(facts.kind).toBe('cloudflare-block');
    expect(facts.cfMitigated).toBeUndefined();
    expect(facts.cfRay).toBe(true);
  });

  it('server: cloudflare with no proof (no cf-mitigated, no Cloudflare body) is behind-cloudflare, never cloudflare: CF rewrites server on every proxied answer', () => {
    const facts = refusalFactsOf({ html: '', refusal: refusalHeadersOf(bag({ server: 'cloudflare', 'cf-ray': 'x-ORD' })) });
    expect(facts.refusedBy).toBe('behind-cloudflare');
    expect(facts.kind).toBe('empty');
    expect(facts.server).toBe('cloudflare');
    expect(facts.cfRay).toBe(true);
    const originPage = refusalFactsOf({ html: '<html><body>Under maintenance</body></html>', refusal: { server: 'cloudflare', cfRay: true } });
    expect(originPage.refusedBy).toBe('behind-cloudflare');
  });

  it('a Shopify-style 403 (x-shopify-* / x-sorting-hat-* present, html body) → refusedBy=shopify, header NAMES only', () => {
    const facts = refusalFactsOf({
      html: SHOPIFY_403_BODY,
      refusal: refusalHeadersOf(
        bag({
          server: 'cloudflare',
          'cf-ray': 'x-ORD',
          'content-type': 'text/html; charset=utf-8',
          'x-shopify-stage': 'production',
          'x-sorting-hat-shopid': '55512345',
          'x-sorting-hat-podid': '300',
        }),
      ),
    });
    expect(facts.refusedBy).toBe('shopify');
    expect(facts.kind).toBe('shopify-denied');
    expect(facts.vendorHeaders).toEqual(['x-shopify-stage', 'x-sorting-hat-podid', 'x-sorting-hat-shopid']);
    expect(facts.len).toBe('1-4k');
    expect(JSON.stringify(facts)).not.toContain('55512345');
    expect(JSON.stringify(facts)).not.toContain('production');
  });

  it('a plain 403 with an empty body and no headers → refusedBy=unknown, kind=empty, len=0', () => {
    const facts = refusalFactsOf({ html: '' });
    expect(facts).toEqual({ refusedBy: 'unknown', cfRay: false, vendorHeaders: [], kind: 'empty', len: '0' });
  });

  it('a 429 with retry-after records the retry-after value', () => {
    const facts = refusalFactsOf({ html: '{"errors":"Too many requests"}', retryAfter: '30', refusal: refusalHeadersOf(bag({ 'content-type': 'application/json' })) });
    expect(facts.retryAfter).toBe('30');
    expect(facts.kind).toBe('json');
    expect(facts.contentType).toBe('application/json');
    expect(facts.refusedBy).toBe('unknown');
  });

  it('any other server value (origin or another CDN edge) is unknown, not store: store is kept for the access-restricted page only', () => {
    for (const server of ['nginx/1.25.3', 'AkamaiGHost', 'CloudFront']) {
      const facts = refusalFactsOf({ html: '<html><body>Forbidden</body></html>', refusal: refusalHeadersOf(bag({ server })) });
      expect(facts.refusedBy).toBe('unknown');
      expect(facts.kind).toBe('html-other');
    }
  });

  it('a page that merely MENTIONS Shopify is not a Shopify page', () => {
    const facts = refusalFactsOf({ html: '<html><body>We moved off Shopify last year.</body></html>', refusal: { server: 'nginx' } });
    expect(facts.kind).toBe('html-other');
    expect(facts.refusedBy).toBe('unknown');
  });

  it.each([
    ['<html><link href="https://cdn.shopify.com/s/x.css"></html>'],
    ['<html><a href="https://shop.myshopify.com/">x</a></html>'],
    ['<html><script>Shopify.theme = {"name":"x"};</script></html>'],
  ])('a Shopify-specific marker makes shopify-denied: %p', (body) => {
    expect(bodyKindOf(body)).toBe('shopify-denied');
  });
});

describe('refusalFactsOf never throws (S2)', () => {
  it('a refusal object whose getters throw yields the facts without header evidence', () => {
    const trap = () => { throw new Error('boom'); };
    const hostile = new Proxy({}, { get: trap, ownKeys: trap, getOwnPropertyDescriptor: trap, has: trap });
    const getterBomb = Object.defineProperty({}, 'server', { get: trap, enumerable: true });
    for (const refusal of [hostile, getterBomb]) {
      expect(() => refusalFactsOf({ html: '', refusal })).not.toThrow();
      expect(refusalFactsOf({ html: '', refusal })).toEqual({ refusedBy: 'unknown', cfRay: false, vendorHeaders: [], kind: 'empty', len: '0' });
    }
  });

  it('a hostile html / mitigated value yields the fixed fallback facts', () => {
    const trap = () => { throw new Error('boom'); };
    const bomb = { toString: trap, valueOf: trap };
    expect(() => refusalFactsOf({ html: bomb, mitigated: bomb, retryAfter: bomb })).not.toThrow();
  });
});

describe('the body kind reads only the first 64 KB (D08)', () => {
  it('a marker past 64 KB is not seen; the same marker inside it is', () => {
    const pad = 'a'.repeat(64 * 1024);
    expect(bodyKindOf(`<html>${pad}ACCESS RESTRICTED</html>`)).toBe('html-other');
    expect(bodyKindOf(`<html>ACCESS RESTRICTED${pad}</html>`)).toBe('access-restricted');
    expect(bodyKindOf(`<html>${pad}<title>Just a moment...</title></html>`)).toBe('html-other');
  });
});

describe('refusedByOf — the one rule, in order', () => {
  const base = { cfRay: false, vendorHeaders: [] as string[], kind: 'other' as const, len: '0' };
  it.each([
    ['cf-mitigated wins over everything', { ...base, cfMitigated: 'challenge', vendorHeaders: ['x-shopify-stage'], server: 'nginx' }, 'cloudflare'],
    ['a Cloudflare challenge body', { ...base, kind: 'cloudflare-challenge' as const }, 'cloudflare'],
    ['a Cloudflare block body', { ...base, kind: 'cloudflare-block' as const, vendorHeaders: ['x-shopify-stage'] }, 'cloudflare'],
    ['a Shopify body', { ...base, kind: 'shopify-denied' as const, server: 'cloudflare' }, 'shopify'],
    ['Shopify headers behind a cloudflare server', { ...base, vendorHeaders: ['x-sorting-hat-shopid'], server: 'cloudflare' }, 'shopify'],
    ['a cloudflare server alone', { ...base, server: 'Cloudflare' }, 'behind-cloudflare'],
    ['a cloudflare server with cf-ray but no proof', { ...base, server: 'cloudflare', cfRay: true }, 'behind-cloudflare'],
    ['any other server', { ...base, server: 'Apache' }, 'unknown'],
    ['the access-restricted page', { ...base, kind: 'access-restricted' as const, server: 'cloudflare', vendorHeaders: ['x-shopify-stage'] }, 'store'],
    ['the storefront theme with Shopify headers', { ...base, kind: 'storefront-theme' as const, server: 'cloudflare', vendorHeaders: ['x-shopify-stage'] }, 'shopify'],
    ['the storefront theme behind Cloudflare', { ...base, kind: 'storefront-theme' as const, server: 'cloudflare' }, 'behind-cloudflare'],
    ['the storefront theme alone', { ...base, kind: 'storefront-theme' as const }, 'unknown'],
    ['nothing at all', base, 'unknown'],
  ])('%s', (_label, facts, expected) => {
    expect(refusedByOf(facts)).toBe(expected);
  });
});

describe('bodyKindOf', () => {
  it.each([
    [undefined, 'empty'],
    ['', 'empty'],
    ['   \n ', 'empty'],
    [CF_CHALLENGE_BODY, 'cloudflare-challenge'],
    [CF_BLOCK_BODY, 'cloudflare-block'],
    ['error code: 1020', 'cloudflare-block'],
    [SHOPIFY_403_BODY, 'shopify-denied'],
    ['<html><body>No</body></html>', 'html-other'],
    ['  {"a":1}', 'json'],
    ['[1,2]', 'json'],
    ['Forbidden', 'other'],
    [42, 'other'],
  ])('%p → %s', (body, kind) => {
    expect(bodyKindOf(body)).toBe(kind);
  });
});

describe('lengthBucket', () => {
  it.each([
    [0, '0'],
    [1, '<1k'],
    [1023, '<1k'],
    [1024, '1-4k'],
    [4095, '1-4k'],
    [4096, '4-16k'],
    [16384, '16-64k'],
    [65536, '64k-1m'],
    [1048576, '>=1m'],
    [-1, '0'],
    [Number.NaN, '0'],
  ])('%p → %s', (n, bucket) => {
    expect(lengthBucket(n)).toBe(bucket);
  });
});

describe('isRefusalStatus', () => {
  it.each([401, 403, 429, 503])('%s is a refusal', s => expect(isRefusalStatus(s)).toBe(true));
  it.each([200, 404, 410, 500, 502, undefined])('%p is not', s => expect(isRefusalStatus(s)).toBe(false));
});

describe('formatRefusal — stable, greppable (acceptance 2)', () => {
  it('writes every field in a fixed order, absent as "-"', () => {
    const line = formatRefusal({
      refusedBy: 'shopify',
      server: 'cloudflare',
      cfRay: true,
      contentType: 'text/html',
      vendorHeaders: ['x-shopify-stage', 'x-sorting-hat-shopid'],
      kind: 'shopify-denied',
      len: '1-4k',
    });
    expect(line).toBe(
      'refusedBy=shopify server=cloudflare cfMitigated=- retryAfter=- cfRay=yes ctype=text/html vendor=x-shopify-stage,x-sorting-hat-shopid kind=shopify-denied len=1-4k',
    );
  });

  it('the empty case', () => {
    expect(formatRefusal(refusalFactsOf({ html: '' }))).toBe(
      'refusedBy=unknown server=- cfMitigated=- retryAfter=- cfRay=no ctype=- vendor=- kind=empty len=0',
    );
  });

  it('a value with spaces or separators stays one greppable token', () => {
    const facts = refusalFactsOf({ html: '', retryAfter: 'Wed, 21 Oct 2026 07:28:00 GMT', refusal: refusalHeadersOf(bag({ server: 'my server (v=1)' })) });
    const line = formatRefusal(facts);
    expect(line).toContain('retryAfter=date');
    expect(line).toContain('server=my_server__v_1_');
    expect(line.split(' ')).toHaveLength(9);
  });
});

describe('refusalLogLine — one structured line', () => {
  it('is a [REFUSAL] tag plus one JSON object carrying the context and the facts', () => {
    const facts = refusalFactsOf({ html: '', refusal: refusalHeadersOf(bag({ server: 'cloudflare' })) });
    const line = refusalLogLine({ url: 'https://store.example.test/products/a.js', transport: 'impersonate', status: 403, path: 'status' }, facts);
    expect(line.startsWith('[REFUSAL] ')).toBe(true);
    expect(line).not.toContain('\n');
    const parsed = JSON.parse(line.slice('[REFUSAL] '.length));
    expect(parsed).toEqual({
      event: 'record_fetch_refused',
      path: 'status',
      url: 'https://store.example.test/products/a.js',
      transport: 'impersonate',
      status: 403,
      refusedBy: 'behind-cloudflare',
      server: 'cloudflare',
      cfRay: false,
      vendorHeaders: [],
      kind: 'empty',
      len: '0',
      facts: 'refusedBy=behind-cloudflare server=cloudflare cfMitigated=- retryAfter=- cfRay=no ctype=- vendor=- kind=empty len=0',
    });
  });

  it('omits an absent status', () => {
    const line = refusalLogLine({ url: 'https://s.test/x', transport: 'http', path: 'challenge' }, refusalFactsOf({ html: '' }));
    expect(JSON.parse(line.slice(10))).not.toHaveProperty('status');
  });
});

describe('refusalHeadersOf — header bag shapes', () => {
  it('reads a plain record case-insensitively', () => {
    expect(refusalHeadersOf({ Server: 'cloudflare', 'CF-RAY': 'x', 'Content-Type': 'Text/HTML; charset=x', 'X-Shopify-Stage': 'p' })).toEqual({
      server: 'cloudflare',
      cfRay: true,
      contentType: 'text/html',
      vendorHeaders: ['x-shopify-stage'],
    });
  });

  it('answers {} for nothing to read', () => {
    expect(refusalHeadersOf(undefined)).toEqual({});
    expect(refusalHeadersOf(null)).toEqual({});
    expect(refusalHeadersOf('server: x')).toEqual({});
    expect(refusalHeadersOf({})).toEqual({});
    expect(refusalHeadersOf(new Headers())).toEqual({});
  });

  it('never carries the cf-ray VALUE', () => {
    const facts = refusalHeadersOf(bag({ 'cf-ray': '8f00aa11bb22cc33-ORD' }));
    expect(facts).toEqual({ cfRay: true });
    expect(JSON.stringify(facts)).not.toContain('8f00aa11');
  });
});

describe('hostile input (acceptance 3)', () => {
  it('a header bag whose get throws reads as {}', () => {
    expect(refusalHeadersOf({ get: () => { throw new Error('boom'); } })).toEqual({});
  });

  it('a bag whose keys() throws keeps the get-read facts', () => {
    const hostile = { get: (n: string) => (n === 'server' ? 'cloudflare' : null), keys: () => { throw new Error('boom'); } };
    expect(refusalHeadersOf(hostile)).toEqual({ server: 'cloudflare' });
  });

  it('a proxy whose every trap throws reads as {}', () => {
    const trap = () => { throw new Error('boom'); };
    const hostile = new Proxy({}, { get: trap, ownKeys: trap, getOwnPropertyDescriptor: trap, has: trap });
    expect(refusalHeadersOf(hostile)).toEqual({});
  });

  it('non-string values are ignored, never stringified', () => {
    expect(refusalHeadersOf({ server: 123, 'content-type': ['text/html'], 'cf-ray': { a: 1 }, 'x-shopify-stage': null })).toEqual({});
  });

  it('huge values are cut to 64 chars; a huge bag yields at most 6 vendor names', () => {
    const record: Record<string, string> = { server: 'S'.repeat(100_000), 'content-type': `text/${'h'.repeat(100_000)}` };
    for (let i = 0; i < 50_000; i += 1) record[`x-shopify-h${i}`] = 'v';
    const facts = refusalHeadersOf(record);
    expect(facts.server).toHaveLength(64);
    expect(facts.contentType!.length).toBeLessThanOrEqual(64);
    expect(facts.vendorHeaders!.length).toBeLessThanOrEqual(6);
  });

  it('a vendor-looking header NAME that is hostile is dropped, never echoed', () => {
    const facts = refusalHeadersOf({ [`x-shopify-${'a'.repeat(5000)}`]: 'v', 'x-shopify-a b': 'v', 'x-shopify-ok': 'v' });
    expect(facts.vendorHeaders).toEqual(['x-shopify-ok']);
  });

  it('an iterator that never ends is bounded', () => {
    const endless = {
      get: () => null,
      *keys() {
        let i = 0;
        for (;;) yield `h${(i += 1)}`;
      },
    };
    expect(refusalHeadersOf(endless)).toEqual({});
  });

  it('a 10 MB body: nothing throws, the kind and bucket are right, the produced line stays short', () => {
    const body = `<html><head><title>x</title></head><body>${'A'.repeat(10 * 1024 * 1024)}</body></html>`;
    const facts = refusalFactsOf({ html: body, mitigated: 'M'.repeat(10_000), retryAfter: 'R'.repeat(10_000) });
    expect(facts.kind).toBe('html-other');
    expect(facts.len).toBe('>=1m');
    expect(facts.cfMitigated).toBe('other');
    expect(facts.retryAfter).toBe('other');
    expect(formatRefusal(facts).length).toBeLessThan(600);
  });

  it('a non-object refusal and non-string signals are ignored', () => {
    expect(refusalFactsOf({ html: '', mitigated: 7, retryAfter: {}, refusal: 'x' })).toEqual(refusalFactsOf({ html: '' }));
    expect(refusalFactsOf({ html: '', refusal: { server: 5, cfRay: 'yes', contentType: [], vendorHeaders: 'x-shopify-a' } })).toEqual(refusalFactsOf({ html: '' }));
  });
});

/**
 * cf-mitigated and retry-after are host-controlled free text, and the existing invariant
 * (hostPause.test.ts, "header text never reaches a log line") keeps such text out of every log line.
 * So both are recorded as fixed words, never as the text the host sent.
 */
describe('cf-mitigated and retry-after: fixed words only, never header text', () => {
  it.each([
    ['challenge', 'challenge'],
    [' Challenge ', 'challenge'],
    ['block, challenge', 'challenge'],
    ['block', 'other'],
    ['EVIL [ANSWER] host=forged', 'other'],
  ])('cf-mitigated %p → %s', (value, word) => {
    expect(refusalFactsOf({ html: '', mitigated: value }).cfMitigated).toBe(word);
  });

  it.each([
    ['30', '30'],
    [' 120 ', '120'],
    ['9999999999', 'other'],
    ['Wed, 21 Oct 2026 07:28:00 GMT', 'date'],
    ['EVIL [ANSWER] host=forged', 'other'],
    ['-5', 'other'],
  ])('retry-after %p → %s', (value, word) => {
    expect(refusalFactsOf({ html: '', retryAfter: value }).retryAfter).toBe(word);
  });

  it('a forged value never reaches the formatted facts or the log line', () => {
    const facts = refusalFactsOf({ html: '', mitigated: 'EVIL [ANSWER] host=forged', retryAfter: 'EVIL [ANSWER] host=forged' });
    const out = formatRefusal(facts) + refusalLogLine({ url: 'https://s.test/x', transport: 'impersonate', status: 429, path: 'status' }, facts);
    expect(out).not.toMatch(/EVIL|forged/);
  });
});

/**
 * Sentai's content-protection block page ("ACCESS RESTRICTED", with the reportDetection /
 * renderBlockPage script names), seen as client-side JS on 2026-08-13. If a refusal BODY carries it,
 * the store's own protection answered from the server. A synthetic fixture, not a real page.
 */
describe('access-restricted: the store\'s own content-protection page', () => {
  const PAGE =
    '<!DOCTYPE html><html><head><title>Store</title><link href="https://cdn.shopify.com/t.css"></head><body>' +
    '<script>function reportDetection(){} function renderBlockPage(){}</script><h1>ACCESS RESTRICTED</h1></body></html>';

  it('is its own kind, ahead of the Shopify and generic html kinds, and reads refusedBy=store even with Shopify headers', () => {
    const facts = refusalFactsOf({ html: PAGE, refusal: { server: 'cloudflare', cfRay: true, vendorHeaders: ['x-shopify-stage'] } });
    expect(facts.kind).toBe('access-restricted');
    expect(facts.refusedBy).toBe('store');
  });

  it('the banner text alone is enough', () => {
    expect(bodyKindOf('<html><body>ACCESS RESTRICTED</body></html>')).toBe('access-restricted');
  });

  it.each([
    ['<html><script>reportDetection()</script></html>'],
    ['<html><script>renderBlockPage()</script></html>'],
    ['<html><link href="https://cdn.shopify.com/t.css"><script>function reportDetection(){} function renderBlockPage(){}</script><h1>Forbidden</h1></html>'],
  ])('the script names WITHOUT the banner are only the storefront theme (loaded on every page): %p', (body) => {
    expect(bodyKindOf(body)).toBe('storefront-theme');
  });

  it('a theme-rendered 403 is never called store: the other facts decide who refused', () => {
    const THEME_403 = '<html><script>function renderBlockPage(){}</script><h1>Forbidden</h1></html>';
    expect(refusalFactsOf({ html: THEME_403, refusal: { server: 'cloudflare', vendorHeaders: ['x-sorting-hat-shopid'] } }).refusedBy).toBe('shopify');
    expect(refusalFactsOf({ html: THEME_403, refusal: { server: 'cloudflare' } }).refusedBy).toBe('behind-cloudflare');
    expect(refusalFactsOf({ html: THEME_403 }).refusedBy).toBe('unknown');
    expect(refusalFactsOf({ html: THEME_403, mitigated: 'challenge' }).refusedBy).toBe('cloudflare');
  });

  it('script names in prose case do not count (they are code identifiers)', () => {
    expect(bodyKindOf('<html><body>renderblockpage</body></html>')).toBe('html-other');
  });

  it('the marker text is case-sensitive ("access restricted" in prose is just html)', () => {
    expect(bodyKindOf('<html><body>access restricted to members</body></html>')).toBe('html-other');
  });

  it('cf-mitigated still wins: Cloudflare marked the answer as its own', () => {
    expect(refusalFactsOf({ html: PAGE, mitigated: 'challenge' }).refusedBy).toBe('cloudflare');
  });
});

describe('no private value reaches the message or the log (acceptance 4)', () => {
  it('a planted secret in the body and in set-cookie is absent from both outputs', () => {
    const SECRET = 'sk_live_PLANTED_SECRET_9f8e7d6c';
    const headers = bag({ server: 'cloudflare', 'set-cookie': `_secure_session=${SECRET}; Path=/`, authorization: `Bearer ${SECRET}`, 'x-shopify-stage': 'p' });
    const facts = refusalFactsOf({ html: `<html><body>token=${SECRET} Shopify</body></html>`, refusal: refusalHeadersOf(headers) });
    const message = formatRefusal(facts);
    const log = refusalLogLine({ url: 'https://s.test/products/a.js', transport: 'impersonate', status: 403, path: 'status' }, facts);
    for (const out of [message, log]) {
      expect(out).not.toContain(SECRET);
      expect(out).not.toContain('PLANTED');
      expect(out).not.toContain('_secure_session');
      expect(out.toLowerCase()).not.toContain('set-cookie');
      expect(out.toLowerCase()).not.toContain('bearer');
    }
  });
});
