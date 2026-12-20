/**
 * trialReport — what one answer means, and the one line printed about it.
 *
 * The line holds shape only: words from fixed lists, numbers, and NAMES that look like names. Never a body, a
 * header or cookie value, an id or an address; a header name is the server's text too, so an odd one is masked.
 */
import { load } from 'cheerio';
import { isBrowserCheck } from '../services/engineServices/challengeDetect.js';
import { formatRefusal, lengthBucket, refusalFactsOf, refusalHeadersOf } from '../services/refusalFacts.js';
import type { Answer } from './trialCells.js';
import type { TrialOutcome, TrialRequest, TrialStore } from './trialLedger.js';

/** Whether `body` is the product asked for, and not just a page that answers 200 or repeats the address. */
export function holdsProduct(store: TrialStore, url: string, body: string): boolean {
  const handle = new URL(url).pathname.replace(/^\/products\//, '').replace(/\.js$/, '');
  if (store === 'sentai') {
    try {
      const product = JSON.parse(body) as { id?: unknown; handle?: unknown; variants?: unknown } | null;
      return typeof product?.id === 'number' && product.handle === handle && Array.isArray(product.variants);
    } catch {
      return false;
    }
  }
  // The page's own structured data: a Product whose address is the one asked for. Read as text, because the
  // stores' templates do not always write valid JSON.
  const $ = load(body);
  const address = new RegExp(`/products/${handle}(?![a-z0-9-])`);
  return $('script[type="application/ld+json"]').toArray().some(el => {
    const data = $(el).text().replace(/\\\//g, '/');
    return /"@type"\s*:\s*"Product(Group)?"/.test(data) && address.test(data);
  });
}

export function judge(store: TrialStore, url: string, answer: Answer): TrialOutcome {
  if (isBrowserCheck(answer.body)) return 'check';
  return answer.status === 200 && holdsProduct(store, url, answer.body) ? 'served' : 'other';
}

const MAX_NAMES = 60;
/** A name made of ordinary words. One with a long run of digits, or letters mixed with digits like an id, is masked. */
function safeName(name: string): string {
  const lower = name.trim().toLowerCase();
  const ordinary = /^[a-z0-9_.-]{1,48}$/.test(lower) && lower.split(/[-_.]/).every(part => part.length <= 15 && !(/\d/.test(part) && part.length > 6));
  return ordinary ? lower : '(odd)';
}
const safeNames = (names: string[]): string[] => [...new Set(names.map(safeName))].sort().slice(0, MAX_NAMES);

const SERVERS = ['cloudflare', 'nginx', 'shopify', 'envoy', 'openresty', 'apache'];
const MEDIA_TYPES = ['text/html', 'text/javascript', 'application/javascript', 'application/json', 'text/plain'];
const listed = (value: string | undefined, list: readonly string[]): string | undefined =>
  value === undefined ? undefined : list.includes(value.toLowerCase()) ? value.toLowerCase() : 'other';

const NETWORK_WORDS = ['hosting', 'datacenter', 'business', 'residential', 'isp', 'mobile', 'cellular', 'education', 'government', 'cdn', 'vpn', 'proxy', 'tor'];

/** The network type the edge reports, as one known word. The metric names show where else to look. */
function edgeReport(headers: Answer['headers']): { network: string; metrics: string[] } {
  const entries = headers.filter(([name]) => name.toLowerCase() === 'server-timing').flatMap(([, value]) => value.split(','));
  const words = entries.map(entry => /;\s*desc\s*=\s*"?([^";]*)/i.exec(entry)?.[1].trim().toLowerCase());
  return {
    network: words.find(word => word !== undefined && NETWORK_WORDS.includes(word)) ?? '-',
    metrics: safeNames(entries.map(entry => entry.split(';')[0].trim()).filter(name => name !== '')),
  };
}

function cookieNames(headers: Answer['headers']): string[] {
  return safeNames(headers.filter(([name]) => name.toLowerCase() === 'set-cookie').map(([, value]) => value.split(';')[0].split('=')[0]));
}

/** Who answered, with every free-text fact reduced to a known word. */
function facts(answer: Answer): string {
  const bag = new Headers();
  for (const [name, value] of answer.headers) {
    if (name.toLowerCase() === 'set-cookie') continue;
    try { bag.append(name, value); } catch { /* a name or value Headers does not take says nothing here */ }
  }
  const read = refusalFactsOf({ html: answer.body, mitigated: bag.get('cf-mitigated') ?? undefined, retryAfter: bag.get('retry-after') ?? undefined, refusal: refusalHeadersOf(bag) });
  return formatRefusal({ ...read, server: listed(read.server, SERVERS), contentType: listed(read.contentType, MEDIA_TYPES), vendorHeaders: safeNames(read.vendorHeaders) });
}

export function reportLine(want: TrialRequest, outcome: TrialOutcome, answer: Answer, recorded: boolean): string {
  const { status } = answer;
  return JSON.stringify({
    event: 'reader_trial',
    store: want.store,
    round: want.round,
    cell: want.cell,
    attempt: want.attempt,
    outcome,
    status: status ?? null,
    ...(answer.failure !== undefined ? { failure: answer.failure } : {}),
    redirect: status !== undefined && status >= 300 && status < 400,
    http: answer.http,
    client: answer.client,
    size: lengthBucket(Buffer.byteLength(answer.body)),
    facts: facts(answer),
    earlyHints: answer.earlyHints ?? 'unknown',
    ...edgeReport(answer.headers),
    headerNames: safeNames(answer.headers.map(([name]) => name)),
    cookieNames: cookieNames(answer.headers),
    recorded,
  });
}
