/**
 * trialCells — the three readers of the trial. Each starts ONE request and gives back the first answer.
 *   A: the image's Chrome, scripts off, without the two launch settings that hide its automation mark.
 *   N: a plain client under its own generic name, with no header a browser would send.
 *   B: today's reader (impit, chrome151 profile) in a fresh process, with no cookies and no redirects.
 * Nothing here retries. What a library repeats by itself on one load (a refused HTTP/2 stream, a 421) is accepted.
 */
import http from 'node:http';
import https from 'node:https';
import puppeteer, { type Browser, type CDPSession, type LaunchOptions, type Protocol } from 'puppeteer';
import { buildBrowserConfig, isCleanHeadfulMode } from '../services/genericScraper.js';
import { createImpitFetchDetailed, DEFAULT_PROFILE, type MakeImpit } from '../services/impitFetch.js';
import { TrialRefused, type TrialCell } from './trialLedger.js';

/** Cell N's whole identity: generic on purpose, no project, person, address or contact. */
export const PLAIN_USER_AGENT = 'product-availability-reader/1.0';
/** Longest wait for one answer. */
export const ANSWER_TIMEOUT_MS = 60_000;
/** Cell N stops reading past this size (a product page is under 2 MB). */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface Client {
  /** The User-Agent that left; for cell B the impersonated profile, because impit does not show its request. */
  agent?: string;
  /** `sent` = read off the request itself; `profile` = the configured profile. */
  seen: 'sent' | 'profile';
  /** Cell A: the browser's own version and the brands it names. */
  version?: string;
  brands?: string;
}

export interface Answer {
  /** Absent when no answer came. */
  status?: number;
  headers: [name: string, value: string][];
  body: string;
  /** `1.1`, `2`, or `unknown` where the client does not show it. */
  http: string;
  client: Client;
  /** A 103 came first. Absent where the client does not show it. */
  earlyHints?: boolean;
  /** Why no answer came: a fixed word, never the error's text. */
  failure?: string;
}

export interface PreparedCell {
  send(): Promise<Answer>;
  close(): Promise<void>;
}

/** Cell A's launch switches as proved against a local server. Anything else refuses to send. */
export const CELL_A_SWITCHES: readonly string[] = [
  '--ozone-platform=headless',
  '--lang=en-US',
  '--window-size=1280,900',
  '--no-first-run',
  '--no-default-browser-check',
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-features=EnableTLS13EarlyData',
];
const HIDES_AUTOMATION = '--disable-blink-features=AutomationControlled';

/** Only `host` resolves, so Chrome's own background lookups stay inside; TCP only. */
const containment = (host: string): string[] => [`--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ${host}`, '--disable-quic'];

/** The scraper's own launch options, without what hides the automation mark, with the containment. */
export function cellALaunch(env: NodeJS.ProcessEnv, host: string): LaunchOptions {
  if (!isCleanHeadfulMode(env)) throw new TrialRefused('BROWSER_LAUNCH_MODE is not clean-headful');
  if (!env.PUPPETEER_EXECUTABLE_PATH) throw new TrialRefused('PUPPETEER_EXECUTABLE_PATH does not name the Chrome of the image');
  const { ignoreDefaultArgs: _hidesAutomationToo, ...config } = buildBrowserConfig(env);
  const switches = config.args.filter(arg => arg !== HIDES_AUTOMATION);
  if (config.headless || switches.join('\n') !== CELL_A_SWITCHES.join('\n')) throw new TrialRefused('the launch options are not the proved ones');
  return { ...config, args: [...switches, ...containment(host)] };
}

/** What is wrong with the command line Chrome really got, or undefined. */
export function launchFault(argv: readonly string[], host: string): string | undefined {
  if (!argv.includes('--enable-automation')) return 'Chrome runs without --enable-automation';
  for (const wanted of [...CELL_A_SWITCHES.filter(s => !s.startsWith('--disable-features')), ...containment(host)]) {
    if (!argv.includes(wanted)) return 'Chrome runs without a proved switch';
  }
  // Puppeteer merges the feature list into its own.
  if (!argv.some(a => a.startsWith('--disable-features=') && a.includes('EnableTLS13EarlyData'))) return 'Chrome runs without a proved switch';
  const unwanted = /^--(headless|user-agent|proxy|single-process|load-extension)|AutomationControlled/;
  return argv.some(a => unwanted.test(a)) ? 'Chrome runs with a switch that is not allowed' : undefined;
}

function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout;
  return Promise.race([promise, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); })]).finally(() => clearTimeout(timer));
}

const headerOf = (headers: Protocol.Network.Headers, name: string): string | undefined =>
  Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];

/**
 * Load `url` and stop it at the first answer: the answer is taken while Chrome holds it back, then the load is
 * failed, so the page is never shown and nothing in it (refresh, script, style, icon) is ever read by Chrome.
 * Every request after the first is failed before it leaves.
 */
async function loadOnce(cdp: CDPSession, url: string, version: string): Promise<Answer> {
  let sentHeaders: Protocol.Network.Headers = {};
  let earlyHints = false;
  cdp.on('Network.requestWillBeSentExtraInfo', e => { sentHeaders = e.headers; });
  cdp.on('Network.responseReceivedEarlyHints', () => { earlyHints = true; });
  // The held answer leaves out set-cookie and the protocol; this event has both.
  const rawAnswer = new Promise<Protocol.Network.ResponseReceivedExtraInfoEvent>(resolve => { cdp.on('Network.responseReceivedExtraInfo', resolve); });

  let started = false;
  const first = new Promise<Pick<Answer, 'status' | 'headers' | 'body' | 'failure'>>((resolve, reject) => {
    const onPaused = async (e: Protocol.Fetch.RequestPausedEvent): Promise<void> => {
      const stop = () => cdp.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'Aborted' });
      if (e.responseErrorReason !== undefined) {
        resolve({ headers: [], body: '', failure: e.responseErrorReason === 'TimedOut' ? 'timeout' : 'connection' });
        await stop();
      } else if (e.responseStatusCode !== undefined) {
        const redirect = e.responseStatusCode >= 300 && e.responseStatusCode < 400;
        const raw = redirect ? { body: '', base64Encoded: false } : await cdp.send('Fetch.getResponseBody', { requestId: e.requestId });
        resolve({
          status: e.responseStatusCode,
          headers: (e.responseHeaders ?? []).map(h => [h.name, h.value]),
          body: Buffer.from(raw.body, raw.base64Encoded ? 'base64' : 'utf8').toString('utf8'),
        });
        await stop();
      } else if (started) {
        await stop();
      } else {
        started = true;
        await cdp.send('Fetch.continueRequest', { requestId: e.requestId });
      }
    };
    cdp.on('Fetch.requestPaused', e => { onPaused(e).catch(reject); });
  });
  await cdp.send('Network.enable');
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }, { urlPattern: '*', requestStage: 'Response' }] });
  cdp.send('Page.navigate', { url }).catch(() => undefined); // it ends with the failed load
  const answer = (await within(first, ANSWER_TIMEOUT_MS)) ?? { headers: [], body: '', failure: 'timeout' };
  const raw = answer.status === undefined ? undefined : await within(rawAnswer, 1000);
  const cookies = raw ? (headerOf(raw.headers, 'set-cookie') ?? '').split('\n').filter(Boolean) : [];
  const agent = headerOf(sentHeaders, 'user-agent');
  const brands = headerOf(sentHeaders, 'sec-ch-ua');
  return {
    ...answer,
    headers: [...answer.headers, ...cookies.map((value): [string, string] => ['set-cookie', value])],
    // Chrome gives the raw header text for HTTP/1 only; HTTP/3 is off.
    http: raw === undefined ? 'unknown' : raw.headersText !== undefined ? '1.1' : '2',
    client: { seen: 'sent', version, ...(agent ? { agent } : {}), ...(brands ? { brands } : {}) },
    earlyHints,
  };
}

async function closeBrowser(browser: Browser): Promise<void> {
  const closed = await within(browser.close().then(() => true, () => false), 10_000);
  if (closed !== true) browser.process()?.kill('SIGKILL');
}

async function prepareA(url: string, env: NodeJS.ProcessEnv, launch: (options: LaunchOptions) => Promise<Browser>): Promise<PreparedCell> {
  const { hostname } = new URL(url);
  const browser = await launch(cellALaunch(env, hostname));
  try {
    const fault = launchFault(browser.process()?.spawnargs ?? [], hostname);
    if (fault !== undefined) throw new TrialRefused(fault);
    const version = await browser.version();
    if (!version.startsWith('Chrome/')) throw new TrialRefused('the browser does not call itself Chrome');
    const page = await (await browser.createBrowserContext()).newPage();
    await page.setJavaScriptEnabled(false);
    const cdp = await page.createCDPSession();
    return { send: () => loadOnce(cdp, url, version), close: () => closeBrowser(browser) };
  } catch (err) {
    await closeBrowser(browser);
    throw err;
  }
}

/** One GET on one new connection. Node sends only these headers, plus Host and Connection. */
function sendPlain(url: string): Promise<Answer> {
  return new Promise(resolve => {
    let earlyHints = false;
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.request(url, { method: 'GET', agent: false, headers: { 'User-Agent': PLAIN_USER_AGENT, Accept: '*/*' } });
    const client: Client = { agent: String(req.getHeader('user-agent')), seen: 'sent' };
    const finish = (answer: Omit<Answer, 'client' | 'earlyHints'>): void => {
      clearTimeout(timer);
      resolve({ ...answer, client, earlyHints });
      req.destroy();
    };
    const fail = (failure: string): void => finish({ headers: [], body: '', http: 'unknown', failure });
    const timer = setTimeout(() => fail('timeout'), ANSWER_TIMEOUT_MS);
    req.on('information', info => { earlyHints ||= info.statusCode === 103; });
    req.on('error', () => fail('connection'));
    req.on('response', res => {
      const chunks: Buffer[] = [];
      let size = 0;
      const done = (): void => {
        const headers: [string, string][] = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) headers.push([res.rawHeaders[i], res.rawHeaders[i + 1]]);
        finish({ status: res.statusCode, headers, body: Buffer.concat(chunks).toString('utf8'), http: res.httpVersion });
      };
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        if ((size += chunk.length) > MAX_BODY_BYTES) done();
      });
      res.on('end', done);
      res.on('error', () => fail('connection'));
    });
    req.end();
  });
}

/** Today's reader with two differences: redirects are not followed, and no stored cookie is ever added. */
async function sendImpit(url: string): Promise<Answer> {
  let headers: [string, string][] = [];
  const makeImpit: MakeImpit = async (browser, cookieJar, timeout) => {
    const { Impit } = await import('impit');
    const impit = new Impit({ browser: browser as never, followRedirects: false, timeout, cookieJar: cookieJar as never });
    return {
      fetch: async (target: string, init: object) => {
        const res = await impit.fetch(target, init);
        headers = [...res.headers.entries()];
        return res;
      },
    } as never;
  };
  const client: Client = { agent: DEFAULT_PROFILE, seen: 'profile' };
  const fetchDetail = createImpitFetchDetailed(makeImpit, { store: { cookiesFor: () => undefined, userAgentFor: () => undefined } });
  try {
    const { status, body } = await fetchDetail(url, { browser: DEFAULT_PROFILE });
    return { status, headers, body, http: 'unknown', client };
  } catch (err) {
    return { headers: [], body: '', http: 'unknown', client, failure: /timeout/i.test((err as Error).name) ? 'timeout' : 'connection' };
  }
}

/** Everything that can fail before the request leaves happens here, so a fault costs no slot. */
export async function prepareCell(
  cell: TrialCell,
  url: string,
  env: NodeJS.ProcessEnv,
  launch: (options: LaunchOptions) => Promise<Browser> = options => puppeteer.launch(options),
): Promise<PreparedCell> {
  if (cell === 'A') return prepareA(url, env, launch);
  return { send: () => (cell === 'N' ? sendPlain(url) : sendImpit(url)), close: async () => undefined };
}
