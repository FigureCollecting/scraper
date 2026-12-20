/**
 * trialReport — what one answer means, and the one line printed about it.
 *
 * The line holds shape only: words from fixed lists, numbers, and NAMES that look like names. Never a body, a
 * header or cookie value, an id or an address; a header name is the server's text too, so an odd one is masked.
 */
import { load } from 'cheerio';
import { saysBotCheck } from '../services/blockSignals.js';
import { isBrowserCheck, isCloudflareChallenge } from '../services/engineServices/challengeDetect.js';
import { formatRefusal, isRefusalStatus, lengthBucket, refusalFactsOf, refusalHeadersOf } from '../services/refusalFacts.js';
import type { Answer } from './trialCells.js';
import type { TrialOutcome, TrialRequest, TrialStore } from './trialLedger.js';

type Json = Record<string, unknown>;

/** The page's structured data: the objects it states about itself, not the ones nested inside them. */
function statedObjects(script: string): Json[] {
  let data: unknown;
  try {
    data = JSON.parse(script.replace(/[\u0000-\u001f]+/g, ' ')); // templates leave line breaks inside strings
  } catch {
    return [];
  }
  const objects = [data].flat().filter((node): node is Json => typeof node === 'object' && node !== null);
  return objects.flatMap(node => (Array.isArray(node['@graph']) ? (node['@graph'] as Json[]) : [node]));
}
const isProduct = (node: Json): boolean => [node?.['@type']].flat().some(type => /(^|\/)Product(Group)?$/.test(String(type)));

/** Whether `address`, as a page states it, is the page asked for: same shop, same path. */
function isPage(address: unknown, url: string): boolean {
  if (typeof address !== 'string') return false;
  try {
    const [stated, asked] = [new URL(address, url), new URL(url)];
    const shop = (u: URL): string => u.hostname.replace(/^www\./, '');
    return shop(stated) === shop(asked) && stated.pathname.replace(/\/$/, '') === asked.pathname;
  } catch {
    return false;
  }
}

/**
 * Whether `body` IS the product asked for. A page that mentions it, links to it or lists it is not, and a page
 * that states no address of its own proves nothing.
 */
export function holdsProduct(store: TrialStore, url: string, body: string): boolean {
  if (store === 'sentai') {
    const handle = new URL(url).pathname.replace(/^\/products\//, '').replace(/\.js$/, '');
    try {
      const product = JSON.parse(body.replace(/^\uFEFF/, '')) as { id?: unknown; handle?: unknown; variants?: unknown } | null;
      return typeof product?.id === 'number' && product.handle === handle && Array.isArray(product.variants);
    } catch {
      return false;
    }
  }
  const $ = load(body);
  const canonical = $('link[rel="canonical" i]').attr('href');
  if (canonical) return isPage(canonical, url);
  // Without one: the address of its Product data and the handle of its main product JSON. All that is stated must
  // agree, so a product shown below another one never counts as the page's own.
  const products = $('script[type="application/ld+json" i]').toArray().flatMap(el => statedObjects($(el).text())).filter(isProduct);
  const addresses = products.flatMap(product => [product.url ?? product['@id'] ?? []].flat());
  const handles = $('script[data-product-json]').toArray().flatMap(el => statedObjects($(el).text())).map(product => `/products/${String(product.handle)}`);
  const stated = [...addresses, ...handles];
  return stated.length > 0 && stated.every(address => isPage(address, url));
}

export function judge(store: TrialStore, url: string, answer: Answer): TrialOutcome {
  if (isBrowserCheck(answer.body)) return 'check';
  return answer.status === 200 && holdsProduct(store, url, answer.body) ? 'served' : 'other';
}

/**
 * Whether the answer turned the reader away, for the stop rule: the stores' check, any Cloudflare challenge or
 * block, or a refusing status without the product.
 */
export function isRefusal(outcome: TrialOutcome, { status, body, headers }: Answer): boolean {
  if (status === undefined || outcome === 'served') return false;
  return outcome === 'check' || isRefusalStatus(status) || isCloudflareChallenge(body)
    || headers.some(([name, value]) => name.toLowerCase() === 'cf-mitigated' && saysBotCheck(value));
}

const MAX_NAMES = 60;
/** A name made of ordinary words. One with a long run of digits, or letters mixed with digits like an id, is masked. */
function safeName(name: string): string {
  const lower = name.trim().toLowerCase();
  const ordinary = /^[a-z0-9_-]{1,64}$/.test(lower) && lower.split(/[-_]/).every(part => part.length <= 15 && !(/\d/.test(part) && part.length > 6));
  return ordinary ? lower : '(odd)';
}
const safeNames = (names: string[]): string[] => [...new Set(names.map(safeName))].sort().slice(0, MAX_NAMES);

const SERVERS = ['cloudflare', 'nginx', 'shopify', 'envoy', 'openresty', 'apache'];
const MEDIA_TYPES = ['text/html', 'text/javascript', 'application/javascript', 'application/json', 'text/plain'];
const listed = (value: string | undefined, list: readonly string[]): string | undefined =>
  value === undefined ? undefined : list.includes(value.toLowerCase()) ? value.toLowerCase() : 'other';

const NETWORK_WORDS = ['hosting', 'datacenter', 'business', 'residential', 'isp', 'mobile', 'cellular', 'education', 'government', 'cdn', 'vpn', 'proxy', 'tor'];

const ODD = '(odd)';
const valuesOf = (headers: Answer['headers'], wanted: string): string[] => headers.filter(([name]) => name.toLowerCase() === wanted).map(([, value]) => value);

/** The entries of a list header. A comma inside quotes is text, and a quote that never closes takes the rest. */
const entriesOf = (value: string): string[] => value.match(/(?:"(?:\\.|[^"\\])*(?:"|\\?$)|[^,"])+/g) ?? [];

/**
 * The network type the edge reports, as one known word. Each metric shows its name and, when it has a text, the
 * text only if ALL of it is a known word: it can hold the network's number, its owner or an address.
 */
function edgeReport(headers: Answer['headers']): { network: string; metrics: string[] } {
  const metrics = valuesOf(headers, 'server-timing').flatMap(entriesOf).filter(entry => entry.trim() !== '').map(entry => {
    const name = entry.split(';')[0].trim();
    const text = /;\s*desc\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^\s;"]*))\s*(?:;|$)/i.exec(entry);
    const word = (text?.[1] ?? text?.[2] ?? '').trim().toLowerCase();
    const shown = NETWORK_WORDS.includes(word) ? word : ODD;
    return { word: shown, line: `${/^[a-z]/i.test(name) ? safeName(name) : ODD}${/;\s*desc\s*=/i.test(entry) ? `=${shown}` : ''}` };
  });
  return {
    network: metrics.find(metric => metric.word !== ODD)?.word ?? '-',
    metrics: [...new Set(metrics.map(metric => metric.line))].sort().slice(0, MAX_NAMES),
  };
}

/** A cookie without `=` is all value, so it has no name to print. */
const cookieNames = (headers: Answer['headers']): string[] =>
  safeNames(valuesOf(headers, 'set-cookie').map(value => /^([^;=]*)=/.exec(value)?.[1] ?? ''));

const CACHE_WORDS = ['hit', 'miss', 'expired', 'stale', 'bypass', 'revalidated', 'updating', 'dynamic', 'none', 'unknown'];
/** Whether the answer may be a stored one: known words only, and whether its age is above 0. */
function cacheState(headers: Answer['headers']): { cf: string; x: string; aged: boolean | 'unknown' } {
  const words = (name: string): string =>
    valuesOf(headers, name).flatMap(value => value.split(',')).slice(0, 4).map(part => (CACHE_WORDS.includes(part.trim().toLowerCase()) ? part.trim().toLowerCase() : ODD)).join() || '-';
  const age = valuesOf(headers, 'age')[0]?.trim() ?? '';
  return { cf: words('cf-cache-status'), x: words('x-cache'), aged: /^\d+$/.test(age) ? Number(age) > 0 : 'unknown' };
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
    refused: isRefusal(outcome, answer),
    redirect: status !== undefined && status >= 300 && status < 400,
    cut: status === undefined ? null : answer.cut ?? 'unknown',
    cache: cacheState(answer.headers),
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
