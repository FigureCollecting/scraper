/**
 * readerTrial — one request of the reader trial: which of three readers do the two stores serve without their
 * browser check? A and N are what they say they are. B is today's reader, which presents itself as Chrome, kept
 * as the baseline. It measures only. It never completes, clicks, solves or retries a check.
 *
 * One process starts one request, or refuses. Exit codes: 0 sent and recorded, 1 the self-test failed, 2 refused
 * (nothing was sent), 3 sent but the result could not be recorded (it then counts as a check).
 */
import { parseArgs } from 'node:util';
import { prepareCell, type Answer, type PreparedCell } from './trialCells.js';
import { createLedger, refusalFor, TrialLedger, TrialRefused, type TrialCell, type TrialRequest, type TrialRound, type TrialStore } from './trialLedger.js';
import { isRefusal, judge, reportLine } from './trialReport.js';
import { runSelftest } from './trialSelftest.js';

/** The one address shape each store is asked for: what today's reader reads there. */
const PRODUCT_URL: Readonly<Record<TrialStore, RegExp>> = {
  sentai: /^https:\/\/www\.sentaifilmworks\.com\/products\/[a-z0-9]+(-+[a-z0-9]+)*\.js$/,
  solaris: /^https:\/\/solarisjapan\.com\/products\/[a-z0-9]+(-+[a-z0-9]+)*$/,
};

// Whole names: the cluster puts variables such as EGRESS_PROXY_SERVICE_HOST into every pod, and no client reads them.
const PROXY_VARIABLES = /^((https?|ftp|all|socks|auto)_proxy|socks_server|residential_proxy_url|node_use_env_proxy)$/i;

export interface TrialDeps {
  env: NodeJS.ProcessEnv;
  now: () => number;
  print: (line: string) => void;
  prepare: (cell: TrialCell, url: string, env: NodeJS.ProcessEnv) => Promise<PreparedCell>;
  selftest: (env: NodeJS.ProcessEnv, print: (line: string) => void, options: { brand?: string }) => Promise<boolean>;
}

type Command = { do: 'selftest'; brand?: string } | { do: 'init'; ledger: string } | { do: 'send'; ledger: string; want: TrialRequest };

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T {
  if (!allowed.includes(value as T)) throw new TrialRefused(`--${name} must be one of ${allowed.join(', ')}`);
  return value as T;
}

/** Read the command. Anything missing, unknown, given twice or not exact is refused. */
export function readCommand(argv: readonly string[]): Command {
  const text = { type: 'string' } as const;
  const flag = { type: 'boolean' } as const;
  let values;
  try {
    const parsed = parseArgs({ args: [...argv], strict: true, allowPositionals: false, tokens: true, options: {
      store: text, round: text, cell: text, attempt: text, url: text, ledger: text, exit: text, brand: text, selftest: flag, 'init-ledger': flag,
    } });
    const names = parsed.tokens.flatMap(token => (token.kind === 'option' ? [token.name] : []));
    if (new Set(names).size !== names.length) throw new Error('given twice');
    values = parsed.values;
  } catch {
    throw new TrialRefused('the arguments are not clear');
  }
  const given = Object.keys(values).length;
  const { brand } = values;
  if (values.selftest) {
    if (given !== (brand === undefined ? 1 : 2)) throw new TrialRefused('--selftest takes only --brand');
    if (brand !== undefined && !/^[A-Za-z][A-Za-z ]{0,39}$/.test(brand)) throw new TrialRefused('--brand is not a browser name');
    return { do: 'selftest', ...(brand !== undefined ? { brand } : {}) };
  }
  if (brand !== undefined) throw new TrialRefused('--brand belongs to --selftest');
  if (!values.ledger?.startsWith('/')) throw new TrialRefused('--ledger must be an absolute path');
  if (values['init-ledger']) {
    if (given !== 2) throw new TrialRefused('--init-ledger takes only --ledger');
    return { do: 'init', ledger: values.ledger };
  }
  if (values.exit !== undefined && values.exit !== 'direct') throw new TrialRefused('the only exit is direct');
  const store = oneOf(values.store, ['sentai', 'solaris'], 'store');
  const url = values.url ?? '';
  if (!PRODUCT_URL[store].test(url)) throw new TrialRefused('--url is not a product address of this store in the form the reader reads');
  return {
    do: 'send',
    ledger: values.ledger,
    want: {
      store,
      url,
      round: Number(oneOf(values.round, ['1', '2'], 'round')) as TrialRound,
      cell: oneOf(values.cell, ['A', 'N', 'B'], 'cell'),
      attempt: Number(oneOf(values.attempt ?? '1', ['1', '2'], 'attempt')) as 1 | 2,
    },
  };
}

/** Every client here reads its proxy from the environment, so a set one would change the exit in silence. */
function refuseProxy(env: NodeJS.ProcessEnv): void {
  const found = Object.keys(env).some(name => PROXY_VARIABLES.test(name) && env[name]) || /proxy/i.test(env.NODE_OPTIONS ?? '');
  if (found) throw new TrialRefused('a proxy is set in the environment; the only exit is direct');
}

async function sendOne(ledgerPath: string, want: TrialRequest, deps: TrialDeps): Promise<number> {
  const ledger = TrialLedger.open(ledgerPath);
  let cell: PreparedCell | undefined;
  try {
    const early = refusalFor(ledger.rows(), want, deps.now());
    if (early !== undefined) throw new TrialRefused(early); // before a browser starts for nothing
    cell = await deps.prepare(want.cell, want.url, deps.env);
    const id = ledger.start(want, deps.now());
    const answer = await cell.send().catch((): Answer => ({ headers: [], body: '', http: 'unknown', client: { seen: 'profile' }, failure: 'client' }));
    const outcome = judge(want.store, want.url, answer);
    // A client that broke may have had an answer, so nothing is recorded: it stays used and counts as a check.
    let recorded = answer.failure !== 'client';
    try {
      if (recorded) ledger.finish(id, { outcome, status: answer.status ?? null, refused: isRefusal(outcome, answer) }, deps.now());
    } catch {
      recorded = false;
    }
    deps.print(reportLine(want, outcome, answer, recorded));
    return recorded ? 0 : 3;
  } finally {
    await cell?.close().catch(() => undefined);
    ledger.close();
  }
}

export async function runReaderTrial(argv: readonly string[], overrides: Partial<TrialDeps> = {}): Promise<number> {
  const deps: TrialDeps = {
    env: process.env,
    now: Date.now,
    // eslint-disable-next-line no-console
    print: line => console.log(line),
    prepare: prepareCell,
    selftest: runSelftest,
    ...overrides,
  };
  try {
    const command = readCommand(argv);
    refuseProxy(deps.env);
    if (command.do === 'selftest') return (await deps.selftest(deps.env, deps.print, command.brand === undefined ? {} : { brand: command.brand })) ? 0 : 1;
    if (command.do === 'init') {
      createLedger(command.ledger);
      deps.print(JSON.stringify({ event: 'reader_trial_ledger_created' }));
      return 0;
    }
    return await sendOne(command.ledger, command.want, deps);
  } catch (err) {
    // Thrown before the slot was taken: from then on sendOne answers with its own code.
    deps.print(JSON.stringify({ event: 'reader_trial_refused', reason: err instanceof TrialRefused ? err.message : 'the client could not be prepared' }));
    return 2;
  }
}
