/**
 * trialCells — the three readers of the trial. Each starts ONE request and gives back the first answer.
 *   A: the image's Chrome, scripts off, without the two launch settings that hide its automation mark.
 *   N: a plain client under its own generic name, with no header a browser would send.
 *   B: today's reader (impit, chrome151 profile: it presents itself as Chrome), the baseline, in a fresh process,
 *      with no cookies and no redirects.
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
  /** The body ended early. The status, the headers and the bytes that came are kept. Absent where the client does not show it. */
  cut?: boolean;
  /** Why no answer came, why its body was cut, or `unreadable`: a fixed word, never the error's text. */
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
  const unwanted = /^--(headless|user-agent|proxy|single-process|load-extension)/;
  return argv.some(a => unwanted.test(a) || a.includes('AutomationControlled')) ?'Chrome runs with a switch that is not allowed' : undefined;
}

function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout;
  return Promise.race([promise, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); })]).finally(() => clearTimeout(timer));
}

const headerOf = (headers: Protocol.Network.Headers, name: string): string | undefined =>
  Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];

/** Small, because Chrome hands out a piece only when it is full: a stalled body loses at most the last one. */
const PIECE_BYTES = 1024;

/**
 * Whether a body ended early. Chrome gives no sign of it, so this reads the answer itself: its length against
 * the announced one, or, when none was announced for these bytes, whether the document reaches its own end.
 * Undefined when neither can tell.
 */
function cutShort(headers: Answer['headers'], body: Buffer): boolean | undefined {
  const value = (name: string) => headers.find(([key]) => key.toLowerCase() === name)?.[1];
  const announced = value('content-length');
  if (announced !== undefined && value('content-encoding') === undefined) return body.length < Number(announced);
  const text = body.toString('utf8').trim();
  if (text.startsWith('<')) {
    const end = /<\/html\s*>/i.exec(text);
    if (end === null) return true;
    return end.index + end[0].length === text.length ? false : undefined; // text after the end may have been cut
  }
  if (!/^[{[]/.test(text)) return undefined;
  try {
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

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
  let status: number | undefined;
  let headers: Answer['headers'] = [];
  const pieces: Buffer[] = [];
  const readBody = async (requestId: string): Promise<void> => {
    const { stream } = await cdp.send('Fetch.takeResponseBodyAsStream', { requestId });
    for (;;) {
      const piece = await cdp.send('IO.read', { handle: stream, size: PIECE_BYTES });
      pieces.push(Buffer.from(piece.data, piece.base64Encoded ? 'base64' : 'utf8'));
      if (piece.eof) return;
    }
  };
  /** Resolves with why the load failed, or undefined when the whole answer was read. */
  const loaded = new Promise<string | undefined>((resolve, reject) => {
    const onPaused = async (e: Protocol.Fetch.RequestPausedEvent): Promise<void> => {
      const stop = () => cdp.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'Aborted' });
      if (e.responseErrorReason !== undefined) {
        resolve(e.responseErrorReason === 'TimedOut' ? 'timeout' : 'connection');
        await stop();
      } else if (e.responseStatusCode !== undefined) {
        status = e.responseStatusCode;
        headers = (e.responseHeaders ?? []).map(h => [h.name, h.value]);
        const redirect = status >= 300 && status < 400;
        resolve(redirect ? undefined : await readBody(e.requestId).then(() => undefined, () => 'connection'));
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
  const ended = await within(loaded.then(failure => ({ failure })), ANSWER_TIMEOUT_MS);
  const body = Buffer.concat(pieces);
  const broke = ended ? ended.failure : 'timeout';
  const redirect = status !== undefined && status >= 300 && status < 400; // stopped before its body
  const cut = status === undefined || (redirect && broke === undefined) ? undefined : broke !== undefined || cutShort(headers, body);
  const failure = broke ?? (cut === true ? 'cut' : undefined);
  const raw = status === undefined ? undefined : await within(rawAnswer, 1000);
  const cookies = raw ? (headerOf(raw.headers, 'set-cookie') ?? '').split('\n').filter(Boolean) : [];
  const agent = headerOf(sentHeaders, 'user-agent');
  const brands = headerOf(sentHeaders, 'sec-ch-ua');
  return {
    ...(status !== undefined ? { status } : {}),
    ...(cut !== undefined ? { cut } : {}),
    ...(failure !== undefined ? { failure } : {}),
    headers: [...headers, ...cookies.map((value): [string, string] => ['set-cookie', value])],
    body: body.toString('utf8'),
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
    let res: http.IncomingMessage | undefined;
    const chunks: Buffer[] = [];
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.request(url, { method: 'GET', agent: false, headers: { 'User-Agent': PLAIN_USER_AGENT, Accept: '*/*', 'Accept-Encoding': 'identity' } });
    const client: Client = { agent: String(req.getHeader('user-agent')), seen: 'sent' };
    /** The answer as far as it came. `failure` says why it stopped early; only the first call counts. */
    const finish = (failure?: string): void => {
      clearTimeout(timer);
      if (res === undefined) {
        resolve({ headers: [], body: '', http: 'unknown', client, earlyHints, failure });
      } else {
        const headers: [string, string][] = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) headers.push([res.rawHeaders[i], res.rawHeaders[i + 1]]);
        const readable = /^(identity)?$/i.test(res.headers['content-encoding'] ?? '');
        const word = readable ? failure : 'unreadable';
        resolve({
          status: res.statusCode, headers, body: readable ? Buffer.concat(chunks).toString('utf8') : '', http: res.httpVersion, client, earlyHints,
          cut: failure !== undefined, ...(word !== undefined ? { failure: word } : {}),
        });
      }
      req.destroy();
    };
    const timer = setTimeout(() => finish('timeout'), ANSWER_TIMEOUT_MS);
    req.on('information', info => { earlyHints ||= info.statusCode === 103; });
    req.on('error', () => finish('connection'));
    req.on('response', answer => {
      res = answer;
      let size = 0;
      answer.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        if ((size += chunk.length) > MAX_BODY_BYTES) finish('size');
      });
      answer.on('end', () => finish());
      answer.on('error', () => finish('connection'));
    });
    req.end();
  });
}

/** Today's reader with two differences: redirects are not followed, and no stored cookie is ever added. */
async function sendImpit(url: string): Promise<Answer> {
  let status: number | undefined;
  let headers: [string, string][] = [];
  const chunks: Uint8Array[] = [];
  const makeImpit: MakeImpit = async (browser, cookieJar) => {
    const { Impit } = await import('impit');
    // The wait is the one of the other cells, kept below: impit gives its own timeout no name of its own.
    const impit = new Impit({ browser: browser as never, followRedirects: false, timeout: ANSWER_TIMEOUT_MS * 2, cookieJar: cookieJar as never });
    return {
      fetch: async (target: string, init: object) => {
        const res = await impit.fetch(target, init);
        status = res.status;
        headers = [...res.headers.entries()];
        // Read piece by piece, so that a body that breaks off leaves what came before.
        const text = async (): Promise<string> => {
          for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk);
          return Buffer.concat(chunks).toString('utf8');
        };
        return { status: res.status, url: res.url, headers: res.headers, text };
      },
    } as never;
  };
  const client: Client = { agent: DEFAULT_PROFILE, seen: 'profile' };
  const fetchDetail = createImpitFetchDetailed(makeImpit, { store: { cookiesFor: () => undefined, userAgentFor: () => undefined } });
  const read = fetchDetail(url, { browser: DEFAULT_PROFILE }).then(() => ({ failure: undefined }), () => ({ failure: 'connection' }));
  const { failure } = (await within(read, ANSWER_TIMEOUT_MS)) ?? { failure: 'timeout' };
  return {
    ...(status !== undefined ? { status, cut: failure !== undefined } : {}),
    ...(failure !== undefined ? { failure } : {}),
    headers, body: Buffer.concat(chunks).toString('utf8'), http: 'unknown', client,
  };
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
