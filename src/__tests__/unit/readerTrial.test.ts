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
import { readCommand, runReaderTrial, type TrialDeps } from '../../trial/readerTrial';
import { CELL_A_SWITCHES, cellALaunch, launchFault, PLAIN_USER_AGENT, prepareCell, type Answer } from '../../trial/trialCells';
import { TrialLedger, type TrialRequest } from '../../trial/trialLedger';
import { holdsProduct, judge, reportLine } from '../../trial/trialReport';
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

  it.each(['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'RESIDENTIAL_PROXY_URL', 'NODE_USE_ENV_PROXY', 'NODE_OPTIONS'])('refuses an exit set by %s', async name => {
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

  it('a client that fails after the slot is taken is an answer that never came', async () => {
    await init();
    const close = async () => { throw new Error('close'); };
    expect(await run(args(), { prepare: async () => ({ send: async () => { throw new Error('planted-secret'); }, close }) })).toBe(0);
    expect(JSON.parse(lines[1])).toMatchObject({ outcome: 'other', status: null, failure: 'client' });
    expect(lines[1]).not.toContain('planted-secret');
  });

  it('a result that cannot be recorded still prints its line, exits 3 and leaves the slot used', async () => {
    await init();
    jest.spyOn(TrialLedger.prototype, 'finish').mockImplementation(() => { throw new Error('disk'); });
    expect(await run(args(), { prepare: async () => ({ send: async () => answer(), close: async () => undefined }) })).toBe(3);
    expect(JSON.parse(lines[1])).toMatchObject({ outcome: 'served', recorded: false });
    expect(TrialLedger.open(ledger).rows()).toMatchObject([{ outcome: null }]);
  });

  it('the self-test sets the exit code and needs no ledger', async () => {
    expect(await run(['--selftest'], { selftest: async () => true })).toBe(0);
    expect(await run(['--selftest'], { selftest: async () => false })).toBe(1);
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
});

describe('the line', () => {
  const want: TrialRequest = { store: 'sentai', round: 1, cell: 'N', attempt: 1, url: SENTAI };
  const SECRET = 'planted7secret42value';

  it('names the network type, headers and cookies, and no value', () => {
    const line = JSON.parse(reportLine(want, 'other', answer({
      status: 302, body: 'x'.repeat(2000), earlyHints: true,
      headers: [['Server', 'cloudflare'], ['CF-Ray', 'abc'], ['Set-Cookie', '_shopify_y=1; path=/'], ['Set-Cookie', 'cart=2'], ['Server-Timing', 'asn;desc="64500", conn_type;desc="Hosting", edge'], ['Content-Type', 'text/html; charset=utf-8']],
    }), true));
    expect(line).toMatchObject({
      status: 302, redirect: true, http: '2', size: '1-4k', network: 'hosting', metrics: ['asn', 'conn_type', 'edge'], earlyHints: true,
      headerNames: ['cf-ray', 'content-type', 'server', 'server-timing', 'set-cookie'], cookieNames: ['_shopify_y', 'cart'],
    });
    expect(line.facts).toMatch(/server=cloudflare .*cfRay=yes ctype=text\/html/);
  });

  it('holds nothing of a secret planted in a body, a value, a name, a cookie or a fact', () => {
    const line = reportLine(want, 'check', answer({
      status: 403, body: CHECK_BUTTON + SECRET,
      headers: [
        ...['Server', 'Content-Type', 'cf-mitigated', 'retry-after', 'x-any', `x-${SECRET}`, `x-shopify-${SECRET}`].map((name): [string, string] => [name, SECRET]),
        ['bad name', 'bad\nvalue'], ['Server-Timing', `asn;desc="${SECRET}", ${SECRET};desc="1"`], ['Set-Cookie', `a=${SECRET}`], ['Set-Cookie', `${SECRET}=1`], ['x-1234567', '1'],
      ],
    }), true);
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain('1234567');
    expect(JSON.parse(line)).toMatchObject({ network: '-', metrics: ['(odd)', 'asn'], cookieNames: ['(odd)', 'a'] });
    expect(line).toContain('server=other');
  });

  it('says when no answer came', () => {
    expect(JSON.parse(reportLine(want, 'other', { headers: [], body: '', http: 'unknown', client: { seen: 'profile' }, failure: 'timeout' }, true)))
      .toMatchObject({ status: null, failure: 'timeout', redirect: false, earlyHints: 'unknown', size: '0' });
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
    expect(Object.keys(seen[0].headers).sort()).toEqual(['accept', 'connection', 'host', 'user-agent']);
  });

  it('B sends what the reader in production sends', async () => {
    reply = (_req, res) => res.end('hello');
    const { createImpitFetchDetailed, defaultMakeImpit } = await import('../../services/impitFetch');
    await createImpitFetchDetailed(defaultMakeImpit, { store: { cookiesFor: () => undefined, userAgentFor: () => undefined } })(url, { browser: 'chrome151' });
    expect(await send('B')).toMatchObject({ status: 200, body: 'hello', client: { agent: 'chrome151', seen: 'profile' } });
    expect(seen).toHaveLength(2);
    expect(seen[1].rawHeaders).toEqual(seen[0].rawHeaders);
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
    reply = (req, res) => { res.writeHead(200, { 'content-length': '100' }); res.write('part', () => req.socket.destroy()); };
    expect(await send(cell)).toMatchObject({ failure: 'connection' });
    expect(seen).toHaveLength(2);
  });

  it('N stops reading an endless answer', async () => {
    reply = (_req, res) => { const more = () => { while (!res.destroyed && res.write(Buffer.alloc(1 << 20))); if (!res.destroyed) res.once('drain', more); }; more(); };
    const got = await send('N');
    expect(got.status).toBe(200);
    expect(got.body.length).toBeLessThan(10 << 20);
  });

  it('N gives up after a minute', async () => {
    const real = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => real(fn, ms === 60_000 ? 50 : ms)) as never);
    reply = () => undefined;
    expect(await send('N')).toMatchObject({ failure: 'timeout' });
  });

  it('the self-test passes with N and B, and fails when a client asks twice or leaks', async () => {
    const standIn = (cell: 'A' | 'N' | 'B', target: string) => prepareCell(cell === 'A' ? 'B' : cell, target, {});
    expect(await runSelftest({}, line => lines.push(line), { prepare: standIn, lingerMs: 0 })).toBe(true);
    expect(lines).toHaveLength(10);
    const twice = async (cell: 'A' | 'N' | 'B', target: string) => { const c = await standIn(cell, target); return { ...c, send: async () => { await c.send(); return c.send(); } }; };
    expect(await runSelftest({}, line => lines.push(line), { prepare: twice, lingerMs: 0 })).toBe(false);
    expect(lines.at(-1)).toContain('counted 2 requests');
    expect(await runSelftest({}, line => lines.push(line), { prepare: async () => { throw new Error('Chrome runs without a proved switch'); }, lingerMs: 0 })).toBe(false);
    expect(lines.at(-1)).toContain('cell A, product: Chrome runs without a proved switch');
  });

  it('the self-test fails on a wrong outcome, a cookie that is not named, and a secret in the output', async () => {
    const faultsWith = async (change: (got: Answer) => Answer) => {
      const prepare = async (_cell: string, target: string) => { const c = await prepareCell('N', target, {}); return { ...c, send: async () => change(await c.send()) }; };
      expect(await runSelftest({}, line => lines.push(line), { prepare, lingerMs: 0 })).toBe(false);
      return lines.at(-1);
    };
    expect(await faultsWith(got => ({ ...got, body: '' }))).toContain('the outcome is other, not served');
    expect(await faultsWith(got => ({ ...got, headers: [] }))).toContain('does not name the cookie');
    expect(await faultsWith(got => ({ ...got, http: got.body }))).toContain('planted secret');
  });
});

describe('the self-test reads the request', () => {
  const PATH = '/products/selftest-figure';
  const chrome = 'Mozilla/5.0 Chrome/157.0.0.0 Safari/537.36';
  const one = (agent: string, more: object = {}) => [{ method: 'GET', path: PATH, headers: { 'user-agent': agent }, names: ['host', 'user-agent', 'accept', 'connection'], ...more }];
  it.each([
    ['A', one(chrome), undefined], ['N', one(PLAIN_USER_AGENT), undefined], ['B', one(chrome.replace('157', '151')), undefined],
    ['A', [], /counted 0/], ['A', one(chrome.replace('Chrome', 'HeadlessChrome')), /headless/], ['A', one('node'), /another browser/], ['B', one(chrome), /another browser/],
    ['N', one(chrome), /other headers/], ['N', one(PLAIN_USER_AGENT, { names: ['host', 'user-agent', 'accept', 'connection', 'sec-fetch-mode'] }), /other headers/],
    ['A', one(chrome, { path: '/icon.ico' }), /plain GET/], ['A', one(chrome, { headers: { 'user-agent': chrome, cookie: 'a=1' } }), /plain GET/],
  ] as const)('cell %s, case %#', (cell, seen, fault) => {
    const got = requestFault(cell, seen as never);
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

  it.each(['--headless=new', '--user-agent=x', '--proxy-server=socks5://x', '--disable-blink-features=AutomationControlled'])('%s on the real command line is a fault', extra => {
    expect(launchFault(argvOf([extra]), HOST)).toMatch(/not allowed/);
  });
  it.each(['--enable-automation', '--disable-quic', '--disable-features=EnableTLS13EarlyData', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE solarisjapan.com'])('a command line without %s is a fault', gone => {
    expect(launchFault(argvOf().filter(a => a !== gone), HOST)).toMatch(/without/);
  });

  /** A Chrome whose session answers the load with `events`. */
  function chrome(events: [string, object][], argv = argvOf(), version = 'Chrome/157.0.8103.50') {
    const session = Object.assign(new EventEmitter(), {
      send: jest.fn(async (method: string, _params?: { requestId?: string }) => {
        if (method === 'Page.navigate') for (const [name, event] of events) session.emit(name, event);
        return method === 'Fetch.getResponseBody' ? { body: Buffer.from(productPage('/products/some-figure')).toString('base64'), base64Encoded: true } : {};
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
    expect(fake.calls('Fetch.getResponseBody')).toEqual([]);
    expect(fake.calls('Fetch.failRequest')).toEqual(['1']);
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
