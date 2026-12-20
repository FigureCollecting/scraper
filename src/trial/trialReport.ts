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
 * Whether `body` HOLDS a product and that product is the one asked for. A page that mentions it, links to it or
 * lists it does not. An address alone proves nothing: an error page drawn by the shop's template has one too.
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
  const products = $('script[type="application/ld+json" i]').toArray().flatMap(el => statedObjects($(el).text())).filter(isProduct);
  const handles = $('script[data-product-json]').toArray().flatMap(el => statedObjects($(el).text())).map(product => product.handle)
    .filter((handle): handle is string => typeof handle === 'string' && handle !== '');
  if (products.length + handles.length === 0) return false;
  // Which product it is: the canonical address decides. Without one, all that the products state must agree, so a
  // product shown below another one never counts as the page's own.
  const canonical = $('link[rel="canonical" i]').attr('href');
  const addresses = products.flatMap(product => [product.url ?? product['@id'] ?? []].flat());
  const stated = canonical ? [canonical] : [...addresses, ...handles.map(handle => `/products/${handle}`)];
  return stated.length > 0 && stated.every(address => isPage(address, url));
}

/** Shopify's own status for a client it blocks. Counted here only: the crawler's list is not this tool's to change. */
const SHOPIFY_BLOCKED = 430;

/** A sign that the answer turned the reader away: a refusing status, or a Cloudflare challenge or block. */
function turnedAway({ status, body, headers }: Answer): boolean {
  return isRefusalStatus(status) || status === SHOPIFY_BLOCKED || isCloudflareChallenge(body)
    || headers.some(([name, value]) => name.toLowerCase() === 'cf-mitigated' && saysBotCheck(value));
}

/** Refusals are judged first and always win. "Served" needs every proof, and everything else is "other". */
export function judge(store: TrialStore, url: string, answer: Answer): TrialOutcome {
  if (isBrowserCheck(answer.body)) return 'check';
  if (turnedAway(answer)) return 'other';
  return answer.status === 200 && holdsProduct(store, url, answer.body) ? 'served' : 'other';
}

/** Whether the answer counts for the stop rule: the stores' check, or any other sign of refusal. */
export function isRefusal(outcome: TrialOutcome, answer: Answer): boolean {
  return answer.status !== undefined && (outcome === 'check' || turnedAway(answer));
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

interface Metric { name: string; params: number; desc?: string }
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";

/** A server-timing value by the header's grammar, or undefined when any part of it does not fit. */
function metricsOf(value: string): Metric[] | undefined {
  const nameAt = new RegExp(`[ \\t]*(${TOKEN})`, 'y');
  const paramAt = new RegExp(`[ \\t]*;[ \\t]*(${TOKEN})[ \\t]*=[ \\t]*(?:(${TOKEN})|"((?:[^"\\\\]|\\\\.)*)")`, 'y');
  const endAt = /[ \t]*(,|$)/y;
  const metrics: Metric[] = [];
  let at = 0;
  const next = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const match = pattern.exec(value);
    if (match) at = pattern.lastIndex;
    return match;
  };
  for (;;) {
    const name = next(nameAt)?.[1];
    if (name === undefined) return undefined;
    const metric: Metric = { name, params: 0 };
    for (let param = next(paramAt); param; param = next(paramAt)) {
      metric.params += 1;
      if (param[1].toLowerCase() === 'desc') metric.desc ??= param[2] ?? param[3];
    }
    metrics.push(metric);
    const end = next(endAt)?.[1];
    if (end === undefined) return undefined;
    if (end === '') return metrics;
  }
}

/**
 * The network type the edge reports, as one known word. All or nothing: a header that does not parse whole prints
 * no name at all. Each metric shows its name and, when it has a text, the text only if ALL of it is a known word:
 * it can hold the network's number, its owner or an address. A name without any parameter is masked, because
 * `desc=1, OWNER, US` is valid and makes the rest of an unquoted text look like names.
 */
function edgeReport(headers: Answer['headers']): { network: string; metrics: string[] } {
  const value = valuesOf(headers, 'server-timing').flatMap(line => line.split('\n')).join(',');
  const metrics = value.trim() === '' ? [] : metricsOf(value);
  if (metrics === undefined) return { network: '-', metrics: ['(unparsed)'] };
  const wordOf = ({ desc }: Metric): string | undefined => NETWORK_WORDS.find(word => word === desc?.trim().toLowerCase());
  const lineOf = (metric: Metric): string =>
    `${metric.params > 0 && /^[a-z]/i.test(metric.name) ? safeName(metric.name) : ODD}${metric.desc === undefined ? '' : `=${wordOf(metric) ?? ODD}`}`;
  return {
    network: metrics.map(wordOf).find(word => word !== undefined) ?? '-',
    metrics: [...new Set(metrics.map(lineOf))].sort().slice(0, MAX_NAMES),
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
