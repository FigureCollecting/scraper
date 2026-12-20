/**
 * trialSelftest — all three cells against a small server this process starts on 127.0.0.1, to prove inside the
 * deployed image what was proved on a workstation: one request per cell, the right client, the right launch
 * switches (prepareCell refuses others), no planted value in the output. No store is contacted and no ledger is used.
 *
 * Plain HTTP: the image holds no certificate its clients would trust for a local server. So this does not
 * prove TLS or HTTP/2, and it cannot see traffic that goes elsewhere; the Job's network rule covers that.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { prepareCell, PLAIN_USER_AGENT, type PreparedCell } from './trialCells.js';
import type { TrialCell, TrialOutcome, TrialRequest } from './trialLedger.js';
import { judge, reportLine } from './trialReport.js';

/** A made-up value the local server puts into every answer, to prove that nothing of an answer is printed. */
const PLANTED = 'selftest-planted-7f3a9c';
const PATH = '/products/selftest-figure';
const head = `<meta http-equiv="refresh" content="0;url=/refresh"><link rel="icon" href="/icon.ico"><link rel="stylesheet" href="/style.css"><script src="/script.js"></script><script>fetch('/called')</script>`;
const PRODUCT = `<html><head>${head}<title>Figure ${PLANTED}</title><script type="application/ld+json">{"@type":"Product","url":"${PATH}"}</script></head><body><img src="/image.png"></body></html>`;
const CHECK = `<html><head>${head}<title>Verify your browser</title></head><body><h1>Quick security check</h1><script id="challenge-data" type="application/json">{"t":"${PLANTED}"}</script><script id="challenge-worker" type="text/plain"></script></body></html>`;

interface Scene { name: string; status: number; body: string; expect: TrialOutcome; location?: string; cut?: true }
export const SCENES: readonly Scene[] = [
  { name: 'product', status: 200, body: PRODUCT, expect: 'served' },
  { name: 'check', status: 403, body: CHECK, expect: 'check' },
  { name: 'redirect', status: 302, body: '', expect: 'other', location: '/moved' },
  { name: 'cut', status: 403, body: CHECK, expect: 'check', cut: true },
];

type Seen = { method?: string; path?: string; headers: http.IncomingHttpHeaders; names: string[] };

/** What is wrong with the request the server got, or undefined. `version` is what cell A's browser says it is. */
export function requestFault(cell: TrialCell, seen: readonly Seen[], version = '', brand?: string): string | undefined {
  if (seen.length !== 1) return `the server counted ${seen.length} requests, not 1`;
  const [{ method, path, headers, names }] = seen;
  const agent = headers['user-agent'] ?? '';
  if (method !== 'GET' || path !== PATH || headers.cookie !== undefined) return 'the request is not a plain GET of the page without cookies';
  if (cell === 'N') return agent === PLAIN_USER_AGENT && names.sort().join() === 'accept,accept-encoding,connection,host,user-agent' ? undefined : 'the plain client sent other headers';
  if (/headless/i.test(agent)) return 'the browser calls itself headless';
  if (cell === 'B') return / Chrome\/151\./.test(agent) ? undefined : 'the client sent another browser name';
  const major = /^Chrome\/\d+\./.exec(version)?.[0];
  if (major === undefined || !agent.includes(` ${major}`) || !agent.includes('Linux')) return 'the browser sent another browser name than its own';
  const brands = String(headers['sec-ch-ua'] ?? '');
  return brand === undefined || brands.includes(`"${brand}";v=`) ? undefined : 'the browser does not name the brand asked for';
}

export interface SelftestDeps {
  prepare: (cell: TrialCell, url: string, env: NodeJS.ProcessEnv) => Promise<PreparedCell>;
  /** How long the client stays open after its answer, for a late request to show. */
  lingerMs: number;
  /** A name that must be in cell A's own brand list, such as `Google Chrome`. */
  brand?: string;
}

async function runScene(cell: TrialCell, scene: Scene, env: NodeJS.ProcessEnv, print: (line: string) => void, deps: SelftestDeps): Promise<string | undefined> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, path: req.url, headers: req.headers, names: Object.keys(req.headers) });
    res.writeHead(scene.status, {
      'content-type': 'text/html', 'set-cookie': `session=${PLANTED}`, 'x-planted': PLANTED, refresh: '0;url=/header-refresh', link: '</preload.css>; rel=preload; as=style',
      'server-timing': `asn;desc="AS, 64500, ${PLANTED}"`, ...(scene.location ? { location: scene.location } : {}),
      ...(scene.cut ? { 'content-length': Buffer.byteLength(scene.body) + 2000 } : {}),
    });
    if (scene.cut) res.write(scene.body, () => setTimeout(() => req.socket.destroy(), 100));
    else res.end(scene.body);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${PATH}`;
  let client: PreparedCell | undefined;
  try {
    client = await deps.prepare(cell, url, env);
    const answer = await client.send();
    await new Promise(resolve => setTimeout(resolve, deps.lingerMs));
    const outcome = judge('solaris', url, answer);
    const want: TrialRequest = { store: 'solaris', round: 1, cell, attempt: 1, url };
    const line = reportLine(want, outcome, answer, false);
    if (line.includes(PLANTED) || line.includes('64500')) return 'the output holds a planted value';
    if (!line.includes('"cookieNames":["session"]')) return 'the output does not name the cookie';
    print(line.replace('"event":"reader_trial"', `"event":"reader_trial_selftest","scene":"${scene.name}"`));
    if (outcome !== scene.expect) return `the outcome is ${outcome}, not ${scene.expect}`;
    if (scene.cut && !answer.cut) return 'the cut body is not reported';
    return requestFault(cell, seen, answer.client.version, deps.brand);
  } catch (err) {
    return err instanceof Error ? err.message.slice(0, 200) : 'the client failed';
  } finally {
    await client?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

export async function runSelftest(env: NodeJS.ProcessEnv, print: (line: string) => void, overrides: Partial<SelftestDeps> = {}): Promise<boolean> {
  const deps: SelftestDeps = { prepare: prepareCell, lingerMs: 1500, ...overrides };
  const faults: string[] = [];
  for (const cell of ['A', 'N', 'B'] as const) {
    for (const scene of SCENES) {
      const fault = await runScene(cell, scene, env, print, deps);
      if (fault !== undefined) faults.push(`cell ${cell}, ${scene.name}: ${fault}`);
    }
  }
  print(JSON.stringify({ event: 'reader_trial_selftest_done', ok: faults.length === 0, transport: 'plain http', brand: deps.brand ?? 'not checked', faults }));
  return faults.length === 0;
}
