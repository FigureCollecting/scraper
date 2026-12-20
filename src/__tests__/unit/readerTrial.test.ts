/**
 * The reader trial's command: what it refuses, what it prints, and that one command starts one request. Cells N
 * and B run for real against a local server; cell A runs on a scripted Chrome session (the real one is proved by
 * `--selftest`, which needs the image's browser).
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CookieJar } from 'tough-cookie';
import { readCommand, runReaderTrial, type TrialDeps } from '../../trial/readerTrial';
import { CELL_A_SWITCHES, cellALaunch, launchFault, PLAIN_USER_AGENT, prepareCell, type Answer } from '../../trial/trialCells';
import { TrialLedger, type TrialRequest } from '../../trial/trialLedger';
import { holdsProduct, isRefusal, judge, reportLine } from '../../trial/trialReport';
import { requestFault, runSelftest } from '../../trial/trialSelftest';
import { CHECKS, CHECK_BUTTON } from '../helpers/browserCheckPages';

const SENTAI = 'https://www.sentaifilmworks.com/products/816726-figure-blu-ray.js';
const SOLARIS = 'https://solarisjapan.com/products/some-figure';
const PRODUCT_JS = JSON.stringify({ id: 1, handle: '816726-figure-blu-ray', variants: [] });
const productPage = (path: string) => `<html><head><script type="application/ld+json">{"@type": "Product", "url": "https:\\/\\/solarisjapan.com${path.replace(/\//g, '\\/')}"}</script></head></html>`;
const answer = (more: Partial<Answer> = {}): Answer => ({ status: 200, headers: [], body: PRODUCT_JS, http: '2', client: { seen: 'sent', agent: 'x' }, ...more });

let dir: string;
let ledger: string;
let lines: string[];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'trial-')); ledger = join(dir, 'ledger.db'); lines = []; });
afterEach(() => rmSync(dir, { recursive: true }));

const args = (more: Record<string, string> = {}) =>
  Object.entries({ store: 'sentai', round: '1', cell: 'A', url: SENTAI, ledger, ...more }).flatMap(([k, v]) => [`--${k}`, v]);
const run = (argv: string[], more: Partial<TrialDeps> = {}) => runReaderTrial(argv, { env: {}, now: () => 1_800_000_000_000, print: line => lines.push(line), ...more });
const init = () => run(['--init-ledger', '--ledger', ledger]);

describe('the command', () => {
  it('reads one exact request', () => {
    expect(readCommand([...args({ cell: 'N', round: '2', attempt: '2' }), '--exit', 'direct'])).toEqual({
      do: 'send', ledger, want: { store: 'sentai', round: 2, cell: 'N', attempt: 2, url: SENTAI },
    });
    expect(readCommand(args({ store: 'solaris', url: SOLARIS }))).toMatchObject({ want: { store: 'solaris', url: SOLARIS } });
  });

  it.each([
    ['nothing', () => []],
    ['an unknown argument', () => [...args(), '--force']],
    ['a loose word', () => [...args(), 'now']],
    ['an argument given twice', () => [...args(), '--cell', 'A']],
    ['another store', () => args({ store: 'other' })],
    ['cell C', () => args({ cell: 'C' })],
    ['round 3', () => args({ round: '3' })],
    ['attempt 3', () => args({ attempt: '3' })],
    ['the home exit', () => args({ exit: 'home' })],
    ['a relative ledger', () => args({ ledger: 'ledger.db' })],
    ['the URL of the other store', () => args({ url: SOLARIS })],
    ['the HTML page of sentai', () => args({ url: SENTAI.replace('.js', '') })],
    ['the bare host of sentai', () => args({ url: SENTAI.replace('www.', '') })],
    ['plain http', () => args({ url: SENTAI.replace('https', 'http') })],
    ['a query', () => args({ url: `${SENTAI}?a=1` })],
    ['a port', () => args({ url: SENTAI.replace('.com', '.com:8443') })],
    ['a line after the URL', () => args({ url: `${SENTAI}\n` })],
    ['the self-test with a store', () => ['--selftest', '--store', 'sentai']],
    ['a new ledger together with a request', () => [...args(), '--init-ledger']],
  ])('refuses %s, before any client is prepared', async (_what, argv) => {
    await init(); // an open ledger, so that only the command itself can be the reason
    const prepare = jest.fn();
    expect(await run(argv(), { prepare })).toBe(2);
    expect(prepare).not.toHaveBeenCalled();
    expect(lines.slice(1).map(l => JSON.parse(l).event)).toEqual(['reader_trial_refused']);
    expect(lines[1]).not.toMatch(/no ledger at|exists already/);
  });

  it('a cluster service that has proxy in its name is no exit', async () => {
    await init();
    const prepare = jest.fn(async () => ({ send: async () => answer(), close: async () => undefined }));
    expect(await run(args(), { prepare, env: { EGRESS_PROXY_SERVICE_HOST: '10.0.0.1', EGRESS_PROXY_PORT: 'tcp://10.0.0.1:1055', NO_PROXY: 'x', HTTPS_PROXY: '' } })).toBe(0);
  });

  it.each([
    'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'RESIDENTIAL_PROXY_URL', 'NODE_USE_ENV_PROXY', 'NODE_OPTIONS',
    'SOCKS_SERVER', 'socks_server', 'Socks_Proxy', 'auto_proxy', 'AUTO_PROXY', 'ftp_proxy',
  ])('refuses an exit set by %s', async name => {
    await init();
    const prepare = jest.fn();
    expect(await run(args(), { prepare, env: { [name]: '--use-env-proxy' } })).toBe(2);
    expect(prepare).not.toHaveBeenCalled();
    expect(lines.at(-1)).toContain('only exit is direct');
  });
});

describe('one command, one request', () => {
  it('takes the slot before it sends, prints one line, and a retried Job sends nothing', async () => {
    await init();
    const send = jest.fn(async () => {
      expect(TrialLedger.open(ledger).rows()).toMatchObject([{ cell: 'A', outcome: null }]);
      return answer();
    });
    const close = jest.fn(async () => undefined);
    const prepare = jest.fn(async () => ({ send, close }));
    expect(await run(args(), { prepare })).toBe(0);
    expect(JSON.parse(lines[1])).toMatchObject({ event: 'reader_trial', store: 'sentai', cell: 'A', outcome: 'served', status: 200, recorded: true });
    expect(TrialLedger.open(ledger).rows()).toMatchObject([{ outcome: 'served', status: 200 }]);
    expect(await run(args(), { prepare })).toBe(2);
    expect(await run(args(), { prepare, now: () => 1_900_000_000_000 })).toBe(2);
    expect([prepare, send, close].map(f => f.mock.calls.length)).toEqual([1, 1, 1]);
    expect(lines).toHaveLength(4);
  });

  it('without a ledger nothing is sent', async () => {
    const prepare = jest.fn();
    expect(await run(args(), { prepare })).toBe(2);
    expect(prepare).not.toHaveBeenCalled();
    expect(lines[0]).toContain('no ledger');
  });

  it('a client that cannot be prepared costs no slot and shows no error text', async () => {
    await init();
    expect(await run(args(), { prepare: async () => { throw new Error('planted-secret'); } })).toBe(2);
    expect(TrialLedger.open(ledger).rows()).toEqual([]);
    expect(lines[1]).not.toContain('planted-secret');
  });

  it('a slot taken by another process while the client was prepared is not sent twice', async () => {
    await init();
    const send = jest.fn();
    const prepare = async () => {
      TrialLedger.open(ledger).start({ store: 'sentai', round: 1, cell: 'A', attempt: 1, url: SENTAI }, 1_800_000_000_000);
      return { send, close: async () => undefined };
    };
    expect(await run(args(), { prepare })).toBe(2);
    expect(send).not.toHaveBeenCalled();
  });

  it('a client that breaks after the slot is taken may have had an answer: nothing is recorded, so it counts as a check', async () => {
    await init();
    const close = async () => { throw new Error('close'); };
    expect(await run(args(), { prepare: async () => ({ send: async () => { throw new Error('planted-secret'); }, close }) })).toBe(3);
    expect(JSON.parse(lines[1])).toMatchObject({ outcome: 'other', status: null, failure: 'client', recorded: false });
    expect(lines[1]).not.toContain('planted-secret');
    expect(TrialLedger.open(ledger).rows()).toMatchObject([{ outcome: null, endedAt: null }]);
  });

  it('an answer whose body was cut is an answer: its check counts and attempt 2 is refused', async () => {
    await init();
    const send = jest.fn(async () => answer({ status: 403, body: CHECK_BUTTON, cut: true, failure: 'connection' }));
    const prepare = async () => ({ send, close: async () => undefined });
    expect(await run(args(), { prepare })).toBe(0);
    expect(JSON.parse(lines[1])).toMatchObject({ outcome: 'check', status: 403, refused: true, cut: true, failure: 'connection' });
    expect(TrialLedger.open(ledger).rows()).toMatchObject([{ outcome: 'check', status: 403, refused: 1 }]);
    expect(await run(args({ attempt: '2' }), { prepare, now: () => 1_800_000_000_000 + 3_600_000 })).toBe(2);
    expect(lines.at(-1)).toContain('got no answer');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a result that cannot be recorded still prints its line, exits 3 and leaves the slot used', async () => {
    await init();
    jest.spyOn(TrialLedger.prototype, 'finish').mockImplementation(() => { throw new Error('disk'); });
    expect(await run(args(), { prepare: async () => ({ send: async () => answer(), close: async () => undefined }) })).toBe(3);
    expect(JSON.parse(lines[1])).toMatchObject({ outcome: 'served', recorded: false });
    expect(TrialLedger.open(ledger).rows()).toMatchObject([{ outcome: null }]);
  });

  it('a cut 200 that is neither the check nor the product is no refusal, and is still not asked again', async () => {
    await init();
    const prepare = async () => ({ send: async () => answer({ body: '<html>', cut: true, failure: 'cut' }), close: async () => undefined });
    expect(await run(args(), { prepare })).toBe(0);
    expect(JSON.parse(lines[1])).toMatchObject({ outcome: 'other', status: 200, refused: false, cut: true, failure: 'cut' });
    expect(await run(args({ attempt: '2' }), { prepare, now: () => 1_800_000_000_000 + 3_600_000 })).toBe(2);
    expect(lines.at(-1)).toContain('got no answer');
  });

  it('the self-test sets the exit code and needs no ledger', async () => {
    expect(await run(['--selftest'], { selftest: async () => true })).toBe(0);
    expect(await run(['--selftest'], { selftest: async () => false })).toBe(1);
    const selftest = jest.fn(async () => true);
    expect(await run(['--selftest', '--brand', 'Google Chrome'], { selftest })).toBe(0);
    expect(selftest).toHaveBeenCalledWith({}, expect.any(Function), { brand: 'Google Chrome' });
    expect(await run(['--selftest', '--brand', ''], { selftest })).toBe(2);
    expect(await run([...args(), '--brand', 'Google Chrome'])).toBe(2);
    expect(lines.at(-1)).toContain('--brand belongs to --selftest');
  });
});

describe('what an answer means', () => {
  it.each(CHECKS)('%s is a check, whatever its status', (_name, page) => {
    for (const status of [200, 403, 429]) expect(judge('solaris', SOLARIS, answer({ status, body: page }))).toBe('check');
  });

  it('served needs status 200 and the product asked for', () => {
    expect(judge('sentai', SENTAI, answer())).toBe('served');
    expect(judge('sentai', SENTAI, answer({ status: 404 }))).toBe('other');
    expect(judge('solaris', SOLARIS, answer({ body: productPage('/products/some-figure') }))).toBe('served');
    expect(judge('solaris', SOLARIS, answer({ body: `<html>/products/some-figure</html>` }))).toBe('other');
  });

  it.each([
    ['sentai', SENTAI, 'null'], ['sentai', SENTAI, '<html>'], ['sentai', SENTAI, PRODUCT_JS.replace('816726', '816727')],
    ['sentai', SENTAI, '{"handle":"816726-figure-blu-ray","variants":[]}'], ['sentai', SENTAI, '{"id":1,"handle":"816726-figure-blu-ray"}'],
    ['solaris', SOLARIS, productPage('/products/some-figure-2')], ['solaris', SOLARIS, productPage('/products/some-figure').replace('Product', 'Organization')],
  ] as const)('%s: another body is not the product (%s, %s)', (store, url, body) => {
    expect(holdsProduct(store, url, body)).toBe(false);
  });

  const ld = (data: unknown) => `<html><head><script type="application/ld+json">${JSON.stringify(data)}</script></head></html>`;
  const product = (handle: string, more: object = {}) => ({ '@type': 'Product', url: `https://solarisjapan.com/products/${handle}`, ...more });
  const canonical = (href: string) => `<html><head><link rel="canonical" href="${href}"></head></html>`;
  const json = (attribute: string, data: unknown) => `<script type="application/json" ${attribute}>${JSON.stringify(data)}</script>`;
  const main = (handle: string) => json('data-product-json', { id: 1, handle, variants: [] });
  const related = (handle: string) => json('data-related-products', [{ id: 2, handle }]);
  const nameless = ld({ '@type': 'Product', name: 'x' });

  /** Every combination: "served" only where every proof holds, and a sign of refusal always wins. */
  const SIGNS = {
    none: ['', []],
    'the check': ['<title>Verify your browser</title><h1>Quick security check</h1><script id="challenge-data"></script><script id="challenge-worker"></script>', []],
    'a Cloudflare challenge': ['<title>Just a moment...</title><script>window._cf_chl_opt={}</script>', []],
    'a Cloudflare block': ['<title>Attention Required! | Cloudflare</title>', []],
    "Cloudflare's mark": ['', [['cf-mitigated', 'challenge']]],
  } as const;
  const DATA = { none: '', 'ours in the data': ld(product('some-figure')), 'ours in the JSON': main('some-figure'), 'another in the data': ld(product('other')), 'another in the JSON': main('other') } as const;
  const CANONICAL = { none: '', ours: canonical(SOLARIS), other: canonical(`${SOLARIS}-2`) } as const;
  const keys = <T extends object>(of: T) => Object.keys(of) as (keyof T)[];
  const table = keys(SIGNS).flatMap(sign => keys(CANONICAL).flatMap(link => keys(DATA).flatMap(data => [200, 403, 430].map(status => ({ sign, link, data, status })))));
  it.each(table)('sign $sign, canonical $link, product $data, status $status', ({ sign, link, data, status }) => {
    const got = answer({ status, headers: SIGNS[sign][1].map(([name, value]): [string, string] => [name, value]), body: `<html>${SIGNS[sign][0]}${CANONICAL[link]}${DATA[data]}</html>` });
    const ours = link === 'ours' ? data !== 'none' : link === 'none' && data.startsWith('ours');
    const outcome = judge('solaris', SOLARIS, got);
    expect(outcome).toBe(sign === 'the check' ? 'check' : sign === 'none' && status === 200 && ours ? 'served' : 'other');
    expect(isRefusal(outcome, got)).toBe(sign !== 'none' || status !== 200);
  });
  it('the table holds exactly 6 served combinations of 225', () => {
    expect(table).toHaveLength(225);
    expect(table.filter(({ sign, link, data, status }) => sign === 'none' && status === 200 && (link === 'ours' ? data !== 'none' : link === 'none' && data.startsWith('ours')))).toHaveLength(6);
  });

  it('a page cut after its product data is the product, one cut inside it is not', () => {
    const whole = `<html>${canonical(SOLARIS)}${main('some-figure')}`;
    expect(judge('solaris', SOLARIS, answer({ body: whole, cut: true }))).toBe('served');
    expect(judge('solaris', SOLARIS, answer({ body: whole.slice(0, -20), cut: true }))).toBe('other');
  });
  it('sentai: the product under a sign of refusal is not served', () => {
    const got = answer({ headers: [['cf-mitigated', 'challenge']] });
    expect(judge('sentai', SENTAI, got)).toBe('other');
    expect(isRefusal('other', got)).toBe(true);
  });

  it.each([
    ['a canonical address beside a product without one', canonical(SOLARIS) + nameless], ['a canonical address without its host', canonical('/products/some-figure') + nameless],
    ['the type as a list', ld(product('some-figure', { '@type': ['Product'] }))], ['the type as an address', ld(product('some-figure', { '@type': 'https://schema.org/Product' }))],
    ['an address with a variant', ld(product('some-figure', { url: `${SOLARIS}?variant=1` }))], ['a graph', ld({ '@graph': [{ '@type': 'BreadcrumbList' }, product('some-figure')] })],
    ['a line break inside the data', ld(product('some-figure', { name: 'X' })).replace('X', 'a\nb')],
    ['one broken block beside a good one', `<script type="application/ld+json">{oops</script>${ld(product('some-figure'))}`],
    ['the handle in its main product JSON alone', main('some-figure')], ['its main product JSON beside data without an address', ld({ '@type': 'Product', name: 'x' }) + main('some-figure')],
    ['its main product JSON beside related products', main('some-figure') + related('other')], ['its canonical address beside products listed below it', canonical(SOLARIS) + ld([product('other')])],
  ])('solaris: the product by %s', (_what, body) => {
    expect(holdsProduct('solaris', SOLARIS, body)).toBe(true);
  });
  it.each([
    ['another product related to ours', ld(product('other', { isRelatedTo: product('some-figure') }))], ['another product that names ours', ld(product('other', { description: SOLARIS }))],
    ['a list that holds ours', ld({ '@type': 'ItemList', itemListElement: [{ item: product('some-figure') }] })], ['several products, ours among them', ld([product('some-figure'), product('other')])],
    ['a breadcrumb to ours and another product', ld({ '@type': 'BreadcrumbList', url: SOLARIS }) + ld(product('other'))], ['another shop with the same path', ld(product('', { url: 'https://other.example/products/some-figure' }))],
    ['product data without an address', ld({ '@type': 'Product', name: 'x' })], ['another canonical address', canonical(`${SOLARIS}-2`)], ['an address that is none', ld(product('', { url: 'http://[' }))], ['data that is no object', ld(null)],
    ['another main product with ours in its related block', main('other') + related('some-figure')], ['another main product with ours in a product JSON below it', main('other') + main('some-figure')],
    ['another main product that holds ours', json('data-product-json', { id: 1, handle: 'other', related: [{ handle: 'some-figure' }] })], ['a related block alone', related('some-figure')],
    ['a list in the place of the main product JSON', json('data-product-json', [{ handle: 'some-figure' }, { handle: 'other' }])],
    ['another canonical address with ours in a product JSON', canonical(`${SOLARIS}-2`) + main('some-figure')], ['another product by its data with ours in a product JSON', ld(product('other')) + main('some-figure')],
    ['a longer handle', main('some-figure-2')],
    ['a canonical address alone', canonical(SOLARIS)], ['a canonical address with a list', canonical(SOLARIS) + ld({ '@type': 'ItemList' })],
    ['a canonical address with a product JSON without a handle', canonical(SOLARIS) + json('data-product-json', { id: 1 })], ['a canonical address with an empty handle', canonical(SOLARIS) + main('')],
  ])('solaris: %s is not the product', (_what, body) => {
    expect(holdsProduct('solaris', SOLARIS, body)).toBe(false);
  });

  it.each([
    ['the check', 403, CHECK_BUTTON, true], ['the check with 200', 200, CHECK_BUTTON, true], ['a plain 401', 401, '', true], ['a plain 403', 403, 'Forbidden', true], ['a plain 429', 429, '', true], ['a plain 503', 503, '', true], ['a plain 430', 430, '', true],
    ['a Cloudflare challenge with 200', 200, '<title>Just a moment...</title>', true], ['a Cloudflare block', 200, '<title>Attention Required! | Cloudflare</title>', true],
    ['the product', 200, PRODUCT_JS, false], ['a 404', 404, '', false], ['a 500', 500, '', false], ['a redirect', 302, '', false],
  ])('%s (%d) counts as a refusal or not', (_what, status, body, refused) => {
    expect(isRefusal(judge('sentai', SENTAI, answer({ status, body })), answer({ status, body }))).toBe(refused);
  });
  it("Cloudflare's own mark in the headers is a refusal, and no answer is none", () => {
    expect(isRefusal('other', answer({ body: '', headers: [['CF-Mitigated', 'challenge']] }))).toBe(true);
    for (const headers of [[], [['cf-mitigated', 'challenge']]] as [string, string][][]) {
      expect(isRefusal('other', { headers, body: '', http: 'unknown', client: { seen: 'sent' }, failure: 'timeout' })).toBe(false);
    }
  });
});

describe('the line', () => {
  const want: TrialRequest = { store: 'sentai', round: 1, cell: 'N', attempt: 1, url: SENTAI };
  const PLANTED = 'planted7made42up';

  it('names the network type, headers and cookies, and no value', () => {
    const line = JSON.parse(reportLine(want, 'other', answer({
      status: 302, body: 'x'.repeat(2000), earlyHints: true,
      headers: [['Server', 'cloudflare'], ['CF-Ray', 'abc'], ['Set-Cookie', '_shopify_y=1; path=/'], ['Set-Cookie', 'cart=2'], ['Server-Timing', 'asn;desc="64500", conn_type;desc="Hosting", edge'], ['Content-Type', 'text/html; charset=utf-8']],
    }), true));
    expect(line).toMatchObject({
      status: 302, redirect: true, http: '2', size: '1-4k', network: 'hosting', metrics: ['(odd)', 'asn=(odd)', 'conn_type=hosting'], earlyHints: true, refused: false, cut: 'unknown',
      headerNames: ['cf-ray', 'content-type', 'server', 'server-timing', 'set-cookie'], cookieNames: ['_shopify_y', 'cart'],
    });
    expect(line.facts).toMatch(/server=cloudflare .*cfRay=yes ctype=text\/html/);
  });

  it('holds nothing of a value planted in a body, a value, a name, a cookie or a fact', () => {
    const line = reportLine(want, 'check', answer({
      status: 403, body: CHECK_BUTTON + PLANTED,
      headers: [
        ...['Server', 'Content-Type', 'cf-mitigated', 'retry-after', 'x-any', `x-${PLANTED}`, `x-shopify-${PLANTED}`].map((name): [string, string] => [name, PLANTED]),
        ['bad name', 'bad\nvalue'], ['Server-Timing', `asn;desc="${PLANTED}", ${PLANTED};desc="1"`], ['Set-Cookie', `a=${PLANTED}`], ['Set-Cookie', `${PLANTED}=1`], ['x-1234567', '1'],
      ],
    }), true);
    expect(line).not.toContain(PLANTED);
    expect(line).not.toContain('1234567');
    expect(JSON.parse(line)).toMatchObject({ network: '-', metrics: ['(odd)=(odd)', 'asn=(odd)'], cookieNames: ['(odd)', 'a'] });
    expect(line).toContain('server=other');
  });

  const timing = (value: string) => { const { network, metrics } = JSON.parse(reportLine(want, 'other', answer({ headers: [['server-timing', value]] }), true)); return [network, ...metrics]; };
  it.each([
    ['net;desc="AS, 64500, US"', ['-', 'net=(odd)']], ['net;desc="64500, EXAMPLE-HOST-AS, US"', ['-', 'net=(odd)']], ['ip;desc="a, 203.0.113.7, b"', ['-', 'ip=(odd)']],
    ['net;desc="hosting, 64500"', ['-', 'net=(odd)']], ['net;desc="a\\", 64500, b"', ['-', 'net=(odd)']],
    ['64500;desc="hosting"', ['hosting', '(odd)=hosting']], ['net;desc=hosting;dur=1, db;dur=2', ['hosting', 'db', 'net=hosting']], ['net ; DESC = "Hosting" ,\tdb;dur=2', ['hosting', 'db', 'net=hosting']],
    ['net;dur=1;desc=hosting;desc=isp', ['hosting', 'net=hosting']], ['a;dur=1\nnet;desc="hosting"', ['hosting', 'a', 'net=hosting']], ['', ['-']],
    // Valid by the grammar, so a name without any parameter is masked: it can be the rest of an unquoted text.
    ['net;desc=1, EXAMPLE-HOST, US', ['-', '(odd)', 'net=(odd)']], ["net;desc='a, EXAMPLE-HOST, b'", ['-', '(odd)', 'net=(odd)']],
    // One part that does not fit, and nothing is printed, not even from the parts that do.
    ...['net;desc="hosting" 64500', 'net;desc="AS, 64500, US', 'net;desc="a, 64500\\', 'db;desc=hosting, net;desc=a b', 'net;desc', 'net;desc=', 'net;=hosting', ';desc=hosting', 'net;desc=hosting,', 'net;desc=hosting,,db;dur=1', 'net;desc=hosting;', 'n@t;desc=hosting']
      .map((value): [string, string[]] => [value, ['-', '(unparsed)']]),
  ])('%s prints no number, owner or address', (value, shown) => {
    expect(timing(value)).toEqual(shown);
  });

  it('one timing header that does not parse silences the others too, and hostile ones are read in a moment', () => {
    const both = reportLine(want, 'other', answer({ headers: [['server-timing', 'net;desc=hosting'], ['server-timing', 'x y']] }), true);
    expect(JSON.parse(both)).toMatchObject({ network: '-', metrics: ['(unparsed)'] });
    const started = Date.now();
    for (const value of ['a;desc="x'.repeat(8000), '"\\'.repeat(20_000), `a${' '.repeat(50_000)}b`, 'a;b=c,'.repeat(10_000), `a;b="${'\\'.repeat(50_001)}`]) timing(value);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a name that can be a value is masked', () => {
    const line = JSON.parse(reportLine(want, 'other', answer({ headers: [['Set-Cookie', 'sekret; path=/'], ['Set-Cookie', '203.0.113.7=1'], ['Set-Cookie', 'a.b=1'], ['x-203.0.113.7', '1'], ['x-ok_Name', '1']] }), true));
    expect(line).toMatchObject({ cookieNames: ['(odd)'], headerNames: ['(odd)', 'set-cookie', 'x-ok_name'] });
  });

  it.each([
    [[['CF-Cache-Status', 'HIT'], ['Age', '3000'], ['X-Cache', 'MISS, hit']], { cf: 'hit', x: 'miss,hit', aged: true }],
    [[['cf-cache-status', 'sekret'], ['age', '0'], ['x-cache', 'Hit from sekret']], { cf: '(odd)', x: '(odd)', aged: false }],
    [[['age', 'sekret']], { cf: '-', x: '-', aged: 'unknown' }],
    [[], { cf: '-', x: '-', aged: 'unknown' }],
  ])('the cache state in known words: %j', (headers, cache) => {
    expect(JSON.parse(reportLine(want, 'other', answer({ headers: headers as [string, string][] }), true)).cache).toEqual(cache);
  });

  it('names a Cloudflare page and says that it is a refusal', () => {
    const body = '<html><head><title>Just a moment...</title></head></html>';
    expect(JSON.parse(reportLine(want, 'other', answer({ status: 403, body }), true))).toMatchObject({ refused: true, facts: expect.stringContaining('kind=cloudflare-challenge') });
  });

  it('says when no answer came', () => {
    expect(JSON.parse(reportLine(want, 'other', { headers: [], body: '', http: 'unknown', client: { seen: 'profile' }, failure: 'timeout' }, true)))
      .toMatchObject({ status: null, failure: 'timeout', redirect: false, earlyHints: 'unknown', size: '0', cut: null, refused: false });
  });
});

describe('cells N and B on a local server', () => {
  let server: http.Server;
  let seen: http.IncomingMessage[];
  let reply: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  let url: string;
  beforeEach(async () => {
    seen = [];
    server = http.createServer((req, res) => { seen.push(req); reply(req, res); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/products/some-figure`;
  });
  afterEach(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); });
  const send = async (cell: 'N' | 'B') => {
    const prepared = await prepareCell(cell, url, {});
    const got = await prepared.send();
    await prepared.close();
    return got;
  };

  it('N sends its generic name and nothing a browser would', async () => {
    reply = (_req, res) => { res.writeEarlyHints({ link: '</x.css>; rel=preload; as=style' }); res.setHeader('set-cookie', ['a=1', 'b=2']); res.end('hello'); };
    expect(await send('N')).toMatchObject({ status: 200, body: 'hello', http: '1.1', earlyHints: true, client: { agent: PLAIN_USER_AGENT, seen: 'sent' } });
    expect(PLAIN_USER_AGENT).toBe('product-availability-reader/1.0');
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0].headers).sort()).toEqual(['accept', 'accept-encoding', 'connection', 'host', 'user-agent']);
    expect(seen[0].headers).toMatchObject({ 'accept-encoding': 'identity', connection: 'close' });
  });

  it('N does not judge a body in an encoding it did not ask for', async () => {
    reply = (_req, res) => { res.writeHead(200, { 'content-encoding': 'gzip' }); res.end(CHECK_BUTTON); };
    const got = await send('N');
    expect(got).toMatchObject({ status: 200, failure: 'unreadable', body: '' });
    expect(judge('solaris', SOLARIS, got)).toBe('other');
    reply = (_req, res) => { res.writeHead(200, { 'content-encoding': 'identity' }); res.end(CHECK_BUTTON); };
    expect(judge('solaris', SOLARIS, await send('N'))).toBe('check');
  });

  it('B sends what the reader in production sends', async () => {
    reply = (_req, res) => res.end('hello');
    const { createImpitFetchDetailed, defaultMakeImpit } = await import('../../services/impitFetch');
    await createImpitFetchDetailed(defaultMakeImpit, { store: { cookiesFor: () => undefined, userAgentFor: () => undefined } })(url, { browser: 'chrome151' });
    expect(await send('B')).toMatchObject({ status: 200, body: 'hello', client: { agent: 'chrome151', seen: 'profile' } });
    expect(seen).toHaveLength(2);
    expect(seen[1].rawHeaders).toEqual(seen[0].rawHeaders);
  });

  it('B puts no stored cookie in its jar', async () => {
    reply = (_req, res) => res.end('hello');
    const setCookie = jest.spyOn(CookieJar.prototype, 'setCookie');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await send('B');
    expect(setCookie).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['N', 'B'] as const)('%s follows no redirect and asks once', async cell => {
    reply = (_req, res) => { res.writeHead(302, { location: '/moved' }); res.end(); };
    expect(await send(cell)).toMatchObject({ status: 302 });
    expect(seen.map(r => r.url)).toEqual(['/products/some-figure']);
  });

  it.each(['N', 'B'] as const)('%s does not ask again when the connection drops, before or inside the answer', async cell => {
    reply = req => { req.socket.destroy(); };
    const none = await send(cell);
    expect(none).toMatchObject({ failure: 'connection', body: '' });
    expect(none.status).toBeUndefined();
    reply = (req, res) => { res.writeHead(403, { 'content-length': '9000', 'x-a': '1' }); res.write(CHECK_BUTTON, () => setTimeout(() => req.socket.destroy(), 50)); };
    const part = await send(cell);
    expect(part).toMatchObject({ status: 403, failure: 'connection', cut: true, body: CHECK_BUTTON });
    expect(part.headers.map(([name]) => name.toLowerCase())).toContain('x-a');
    expect(judge('solaris', SOLARIS, part)).toBe('check');
    expect(seen).toHaveLength(2);
    reply = (_req, res) => res.end('whole');
    expect((await send(cell)).cut).toBe(false);
  });

  it('N stops reading an endless answer', async () => {
    reply = (_req, res) => { const more = () => { while (!res.destroyed && res.write(Buffer.alloc(1 << 20))); if (!res.destroyed) res.once('drain', more); }; more(); };
    const got = await send('N');
    expect(got.status).toBe(200);
    expect(got.body.length).toBeLessThan(10 << 20);
  });

  it.each(['N', 'B'] as const)('%s gives up after a minute and calls it a timeout', async cell => {
    const real = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => real(fn, ms === 60_000 ? 300 : ms)) as never);
    reply = () => undefined;
    const none = await send(cell);
    expect(none).toMatchObject({ failure: 'timeout' });
    expect(none.status).toBeUndefined();
    reply = (_req, res) => { res.writeHead(403); res.write(CHECK_BUTTON); }; // and never an end
    expect(await send(cell)).toMatchObject({ status: 403, failure: 'timeout', cut: true, body: CHECK_BUTTON });
    reply = (_req, res) => { res.writeHead(302, { location: '/moved', 'content-length': '5000' }); res.flushHeaders(); };
    expect(await send(cell)).toMatchObject({ status: 302, failure: 'timeout', cut: true, body: '' });
  });

  it.each([
    ['N', 403, ''], ['B', 403, ''], ['N', 403, '<!doctype html><html>'], ['B', 403, '<!doctype html><html>'], ['N', 302, ''], ['B', 302, ''],
  ] as const)('%s keeps a %d that breaks off after "%s"', async (cell, status, part) => {
    reply = (req, res) => {
      res.writeHead(status, { 'content-length': '5000', location: '/moved' });
      if (part) res.write(part); else res.flushHeaders();
      setTimeout(() => req.socket.destroy(), 100);
    };
    const got = await send(cell);
    expect(got).toMatchObject({ status, body: part, cut: true, failure: 'connection' });
    expect(isRefusal(judge('solaris', SOLARIS, got), got)).toBe(status === 403);
  });

  const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/157.0.0.0 Safari/537.36';
  /** Stands in for cell A: the plain client under Chrome's name. */
  const standIn = async (cell: 'A' | 'N' | 'B', target: string) => {
    if (cell !== 'A') return prepareCell(cell, target, {});
    const request = http.request;
    const client = await prepareCell('N', target, {});
    return { ...client, send: async () => {
      const spy = jest.spyOn(http, 'request').mockImplementation(((to: string, options: http.RequestOptions) =>
        request(to, { ...options, headers: { 'User-Agent': LINUX, 'sec-ch-ua': '"Google Chrome";v="157", "Chromium";v="157"' } })) as never);
      const got = await client.send().finally(() => spy.mockRestore());
      return { ...got, client: { ...got.client, version: 'Chrome/157.0.8103.50' } };
    } };
  };

  it('the self-test passes with N and B, and fails when a client asks twice or leaks', async () => {
    expect(await runSelftest({}, line => lines.push(line), { prepare: standIn, lingerMs: 0, brand: 'Google Chrome' })).toBe(true);
    expect(lines).toHaveLength(13);
    expect(JSON.parse(lines[12])).toMatchObject({ ok: true, brand: 'Google Chrome' });
    expect(lines.filter(line => line.includes('"scene":"cut"')).map(line => JSON.parse(line))).toEqual(Array(3).fill(expect.objectContaining({ outcome: 'check', status: 403, cut: true })));
    expect(await runSelftest({}, line => lines.push(line), { prepare: standIn, lingerMs: 0, brand: 'Other Browser' })).toBe(false);
    expect(lines.at(-1)).toContain('does not name the brand');
    expect(await runSelftest({}, line => lines.push(line), { prepare: standIn, lingerMs: 0 })).toBe(true);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ brand: 'not checked' });
    const twice = async (cell: 'A' | 'N' | 'B', target: string) => { const c = await standIn(cell, target); return { ...c, send: async () => { await c.send(); return c.send(); } }; };
    expect(await runSelftest({}, line => lines.push(line), { prepare: twice, lingerMs: 0 })).toBe(false);
    expect(lines.at(-1)).toContain('counted 2 requests');
    expect(await runSelftest({}, line => lines.push(line), { prepare: async () => { throw new Error('Chrome runs without a proved switch'); }, lingerMs: 0 })).toBe(false);
    expect(lines.at(-1)).toContain('cell A, product: Chrome runs without a proved switch');
  });

  it('the self-test fails on a wrong outcome, a cookie that is not named, and a planted value in the output', async () => {
    const faultsWith = async (change: (got: Answer) => Answer) => {
      const prepare = async (_cell: string, target: string) => { const c = await prepareCell('N', target, {}); return { ...c, send: async () => change(await c.send()) }; };
      expect(await runSelftest({}, line => lines.push(line), { prepare, lingerMs: 0 })).toBe(false);
      return lines.at(-1);
    };
    expect(await faultsWith(got => ({ ...got, body: '' }))).toContain('the outcome is other, not served');
    expect(await faultsWith(got => ({ ...got, headers: [] }))).toContain('does not name the cookie');
    expect(await faultsWith(got => ({ ...got, http: got.body }))).toContain('planted value');
    expect(await faultsWith(got => ({ ...got, http: '64500' }))).toContain('planted value');
    expect(await faultsWith(got => ({ ...got, cut: false }))).toContain('cut body is not reported');
  });
});

describe('the self-test reads the request', () => {
  const PATH = '/products/selftest-figure';
  const chrome = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/157.0.0.0 Safari/537.36';
  const one = (agent: string, more: object = {}) => [{ method: 'GET', path: PATH, headers: { 'user-agent': agent }, names: ['host', 'user-agent', 'accept', 'accept-encoding', 'connection'], ...more }];
  it.each([
    ['A', one(chrome), undefined], ['N', one(PLAIN_USER_AGENT), undefined], ['B', one(chrome.replace('157', '151')), undefined],
    ['A', [], /counted 0/], ['A', one(chrome.replace('Chrome', 'HeadlessChrome')), /headless/], ['A', one('node'), /another browser/], ['A', one(chrome.replace('157', '151')), /another browser/], ['A', one(chrome.replace('X11; Linux x86_64', 'Windows NT 10.0')), /another browser/], ['B', one(chrome), /another browser/],
    ['N', one(chrome), /other headers/], ['N', one(PLAIN_USER_AGENT, { names: ['host', 'user-agent', 'accept', 'connection', 'sec-fetch-mode'] }), /other headers/],
    ['A', one(chrome, { path: '/icon.ico' }), /plain GET/], ['A', one(chrome, { headers: { 'user-agent': chrome, cookie: 'a=1' } }), /plain GET/],
  ] as const)('cell %s, case %#', (cell, seen, fault) => {
    const got = requestFault(cell, seen as never, 'Chrome/157.0.8103.50');
    if (fault === undefined) expect(got).toBeUndefined(); else expect(got).toMatch(fault);
  });
});

describe('cell A', () => {
  const ENV = { BROWSER_LAUNCH_MODE: 'clean-headful', PUPPETEER_EXECUTABLE_PATH: '/opt/google/chrome/chrome' };
  const HOST = 'solarisjapan.com';
  const argvOf = (extra: string[] = []) => ['chrome', '--enable-automation', ...(cellALaunch(ENV, HOST).args ?? []), ...extra];

  it('launches as the scraper does, without the two settings that hide automation, and resolves one host', () => {
    const options = cellALaunch(ENV, HOST);
    expect(options).toMatchObject({ headless: false, executablePath: ENV.PUPPETEER_EXECUTABLE_PATH });
    expect(options.ignoreDefaultArgs).toBeUndefined();
    expect(options.args).toEqual([...CELL_A_SWITCHES, '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE solarisjapan.com', '--disable-quic']);
    expect(launchFault(argvOf(), HOST)).toBeUndefined();
  });

  it.each([
    ['no launch mode', { BROWSER_LAUNCH_MODE: undefined }, /BROWSER_LAUNCH_MODE/], ['headless', { BROWSER_LAUNCH_MODE: 'headless' }, /BROWSER_LAUNCH_MODE/],
    ['no browser path', { PUPPETEER_EXECUTABLE_PATH: undefined }, /PUPPETEER_EXECUTABLE_PATH/], ['a switch the scraper adds', { GITHUB_ACTIONS: 'true' }, /not the proved ones/],
  ])('refuses %s without starting a browser', async (_what, change, why) => {
    const launch = jest.fn();
    await expect(prepareCell('A', SOLARIS, { ...ENV, ...change }, launch)).rejects.toThrow(why);
    expect(launch).not.toHaveBeenCalled();
  });

  it('a switch that only mentions a refused one further in is no fault', () => {
    expect(launchFault(argvOf(['--window-name=x--headless', '--class=a--user-agent']), HOST)).toBeUndefined();
  });
  it.each([
    '--headless=new', '--user-agent=x', '--proxy-server=socks5://x', '--disable-blink-features=AutomationControlled', '--disable-blink-features=One,AutomationControlled,Two',
  ])('%s on the real command line is a fault', extra => {
    expect(launchFault(argvOf([extra]), HOST)).toMatch(/not allowed/);
  });
  it.each(['--enable-automation', '--disable-quic', '--disable-features=EnableTLS13EarlyData', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE solarisjapan.com'])('a command line without %s is a fault', gone => {
    expect(launchFault(argvOf().filter(a => a !== gone), HOST)).toMatch(/without/);
  });

  const PAGE = Buffer.from(productPage('/products/some-figure'));
  /** A Chrome whose session answers the load with `events`, and whose body ends, stalls or breaks off after PAGE. */
  function chrome(events: [string, object][], argv = argvOf(), version = 'Chrome/157.0.8103.50', after: 'end' | 'stall' | 'break' = 'end', content = PAGE) {
    const pieces = [content.subarray(0, 20), content.subarray(20)];
    const session = Object.assign(new EventEmitter(), {
      send: jest.fn(async (method: string, _params?: { requestId?: string }): Promise<object> => {
        if (method === 'Page.navigate') for (const [name, event] of events) session.emit(name, event);
        if (method === 'Fetch.takeResponseBodyAsStream') return { stream: 's' };
        if (method !== 'IO.read') return {};
        const piece = pieces.shift();
        if (piece) return pieces.length ? { data: piece.toString('base64'), base64Encoded: true, eof: false } : { data: piece.toString('utf8'), eof: false };
        if (after === 'break') throw new Error('gone');
        return after === 'stall' ? new Promise(() => undefined) : { data: '', eof: true };
      }),
    });
    const page = { setJavaScriptEnabled: jest.fn(async () => undefined), createCDPSession: async () => session };
    const kill = jest.fn();
    const browser = { process: () => ({ spawnargs: argv, kill }), version: async () => version, createBrowserContext: async () => ({ newPage: async () => page }), close: jest.fn(async () => undefined) };
    const calls = (method: string) => session.send.mock.calls.filter(c => c[0] === method).map(c => c[1]?.requestId);
    return { browser, page, kill, calls, launch: async () => browser as never };
  }
  const request = (requestId: string) => ['Fetch.requestPaused', { requestId, request: {} }] as [string, object];
  const held = (more: object) => ['Fetch.requestPaused', { requestId: '1', request: {}, ...more }] as [string, object];
  const raw = (more: object = {}) => ['Network.responseReceivedExtraInfo', { headers: { 'Set-Cookie': 'a=1\nb=2' }, ...more }] as [string, object];

  it('lets one request out, takes the held answer, and stops the load', async () => {
    const fake = chrome([
      request('1'), request('2'), ['Network.requestWillBeSentExtraInfo', { headers: { 'User-Agent': 'UA', 'sec-ch-ua': 'brand' } }], ['Network.responseReceivedEarlyHints', {}], raw(),
      held({ responseStatusCode: 200, responseHeaders: [{ name: 'x-a', value: '1' }] }), request('3'),
    ]);
    const cell = await prepareCell('A', SOLARIS, ENV, fake.launch);
    const got = await cell.send();
    expect(got).toMatchObject({ status: 200, http: '2', earlyHints: true, client: { seen: 'sent', agent: 'UA', brands: 'brand', version: 'Chrome/157.0.8103.50' }, headers: [['x-a', '1'], ['set-cookie', 'a=1'], ['set-cookie', 'b=2']] });
    expect(judge('solaris', SOLARIS, got)).toBe('served');
    expect(fake.calls('Fetch.continueRequest')).toEqual(['1']);
    expect(fake.calls('Fetch.failRequest').sort()).toEqual(['1', '2', '3']);
    expect(fake.page.setJavaScriptEnabled).toHaveBeenCalledWith(false);
    await cell.close();
    expect(fake.browser.close).toHaveBeenCalled();
  });

  it('does not follow a redirect and tells HTTP/1.1 from the raw headers', async () => {
    const fake = chrome([request('1'), raw({ headers: {}, headersText: 'HTTP/1.1 302' }), held({ responseStatusCode: 302 })]);
    expect(await (await prepareCell('A', SOLARIS, ENV, fake.launch)).send()).toMatchObject({ status: 302, http: '1.1', headers: [], body: '' });
    expect(fake.calls('Fetch.takeResponseBodyAsStream')).toEqual([]);
    expect(fake.calls('Fetch.failRequest')).toEqual(['1']);
  });

  const answered = (responseHeaders: { name: string; value: string }[] = []) => [request('1'), raw(), held({ responseStatusCode: 200, responseHeaders })];
  it.each([['break', 'connection'], ['stall', 'timeout']] as const)('a body that ends in a %s keeps its status, headers and bytes', async (after, failure) => {
    const fake = chrome(answered([{ name: 'x-a', value: '1' }]), undefined, undefined, after);
    const cell = await prepareCell('A', SOLARIS, ENV, fake.launch);
    const real = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => real(fn, 50)) as never);
    const got = await cell.send();
    expect(got).toMatchObject({ status: 200, failure, cut: true, body: PAGE.toString(), http: '2' });
    expect(got.headers).toContainEqual(['x-a', '1']);
    expect(got.headers).toContainEqual(['set-cookie', 'a=1']);
    expect(judge('solaris', SOLARIS, got)).toBe('served');
  });

  it.each([
    ['shorter than announced', PAGE, { 'Content-Length': PAGE.length + 1 }, true], ['as long as announced', PAGE.subarray(0, 90), { 'content-length': 90 }, false],
    ['of no announced length that reaches its end', PAGE, {}, false], ['of no announced length that does not', PAGE.subarray(0, 90), {}, true],
    ['compressed, that reaches its end', PAGE, { 'content-length': 9999, 'content-encoding': 'br' }, false], ['compressed, that does not', PAGE.subarray(0, 90), { 'content-length': 90, 'content-encoding': 'br' }, true],
    ['of JSON, whole', Buffer.from(PRODUCT_JS), {}, false], ['of JSON, broken off', Buffer.from(PRODUCT_JS).subarray(0, 30), {}, true],
    ['with text after its end', Buffer.concat([PAGE, Buffer.from('<p>more')]), {}, 'unknown'], ['with a line break after its end', Buffer.concat([PAGE, Buffer.from('\n')]), {}, false],
    ['of plain words', Buffer.from('Forbidden, and some more words'), {}, 'unknown'],
  ])('Chrome does not report a cut body: one %s', async (_what, content, headers, cut) => {
    const fake = chrome(answered(Object.entries(headers).map(([name, value]) => ({ name, value: String(value) }))), undefined, undefined, 'end', content);
    const got = await (await prepareCell('A', SOLARIS, ENV, fake.launch)).send();
    expect(got.cut ?? 'unknown').toBe(cut);
    expect(got.failure).toBe(cut === true ? 'cut' : undefined);
  });

  it('a redirect is stopped before its body, so whether that was cut is unknown', async () => {
    const fake = chrome([request('1'), raw(), held({ responseStatusCode: 302, responseHeaders: [{ name: 'content-length', value: '5000' }] })]);
    const got = await (await prepareCell('A', SOLARIS, ENV, fake.launch)).send();
    expect(got).toMatchObject({ status: 302, body: '' });
    expect([got.cut, got.failure]).toEqual([undefined, undefined]);
  });

  it.each([['Failed', 'connection'], ['TimedOut', 'timeout']])('a load that ends with %s is no answer', async (responseErrorReason, failure) => {
    const fake = chrome([request('1'), held({ responseErrorReason })]);
    expect(await (await prepareCell('A', SOLARIS, ENV, fake.launch)).send()).toMatchObject({ failure, http: 'unknown' });
  });

  it('gives up after a minute, and kills a browser that does not close', async () => {
    const fake = chrome([request('1')]);
    fake.browser.close.mockImplementation(() => new Promise(() => undefined));
    const cell = await prepareCell('A', SOLARIS, ENV, fake.launch);
    const real = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => real(fn, 10)) as never);
    expect(await cell.send()).toMatchObject({ failure: 'timeout' });
    await cell.close();
    expect(fake.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it.each([
    ['a wrong command line', argvOf(['--headless=new']), undefined], ['a browser that is not Chrome', undefined, 'HeadlessChrome/157.0.0.0'],
  ])('closes %s before anything is sent', async (_what, argv, version) => {
    const fake = chrome([], argv, version);
    await expect(prepareCell('A', SOLARIS, ENV, fake.launch)).rejects.toThrow();
    expect(fake.browser.close).toHaveBeenCalled();
    expect(fake.calls('Page.navigate')).toEqual([]);
  });
});
