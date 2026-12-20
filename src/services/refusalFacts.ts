/**
 * refusalFacts — WHO refused a record fetch, read off the shape of the answer.
 *
 * WHY IT EXISTS: a denied or throttled record fetch used to say only "answered HTTP 403", so the
 * logs could not tell a Cloudflare refusal from Shopify's own bot protection or the store's app.
 * This module reads the few facts that tell them apart and writes them in ONE form, shared by the
 * record gate's message, the challenge path's message and the structured log line.
 *
 * WHAT IT KEEPS (shape, ids, codes): the `server` header (cut to 64 chars and made one token),
 * `cf-mitigated` and `retry-after` as fixed words only (never the host's text: the hostPause
 * invariant), whether `cf-ray` is present (never its value), the content-type's
 * media type, the NAMES of any `x-shopify-*` / `x-sorting-hat-*` headers, the body's KIND from a fixed
 * list, and a length bucket. WHAT IT NEVER KEEPS: body text, cookies, tokens, header values beyond
 * those named, or a header dump.
 *
 * PURE and light on imports: the record gate that uses it is reachable from the CronJob CLIs. Every
 * input is untrusted; a bag that throws reads as empty, and nothing here throws.
 */
import { isBrowserCheck, isCloudflareBlockPage, isCloudflareChallenge } from './engineServices/challengeDetect.js';
import { sanitizeForLog } from '../utils/security.js';

/** The header facts a transport read off one response. Each key is present only when seen. */
export interface RefusalHeaders {
  /** The `server` header, cut short and made one token. */
  server?: string;
  /** `cf-ray` was present. Its value is never carried. */
  cfRay?: true;
  /** The content-type's media type only (no parameters). */
  contentType?: string;
  /** Names of the `x-shopify-*` / `x-sorting-hat-*` headers present, sorted, at most {@link MAX_VENDOR_NAMES}. */
  vendorHeaders?: string[];
}

/** The body's kind, from a fixed list. */
export type BodyKind =
  | 'cloudflare-challenge'
  | 'cloudflare-block'
  | 'browser-check'
  | 'access-restricted'
  | 'storefront-theme'
  | 'shopify-denied'
  | 'html-other'
  | 'json'
  | 'empty'
  | 'other';

/** Who refused the fetch. */
export type RefusedBy = 'cloudflare' | 'behind-cloudflare' | 'shopify' | 'store' | 'unknown';

/** Everything recorded about one refusal. */
export interface RefusalFacts {
  refusedBy: RefusedBy;
  server?: string;
  cfMitigated?: string;
  retryAfter?: string;
  cfRay: boolean;
  contentType?: string;
  vendorHeaders: string[];
  kind: BodyKind;
  len: string;
}

/** The statuses that mean "denied or throttled". */
const REFUSAL_STATUSES: readonly number[] = [401, 403, 429, 503];

/** Is this status a denial or a throttle (and so worth naming who refused)? */
export function isRefusalStatus(status: number | undefined): boolean {
  return status !== undefined && REFUSAL_STATUSES.includes(status);
}

/** Longer than any honest value of the headers kept. */
const MAX_VALUE_LENGTH = 64;
/** At most this many vendor header names are kept. */
const MAX_VENDOR_NAMES = 6;
/** At most this many header names are looked at (a real response has a few dozen). */
const MAX_SCAN = 1024;
/** Only the head of the body is inspected for its kind. */
const BODY_HEAD = 64 * 1024;

const VENDOR_NAME = /^x-(?:shopify|sorting-hat)-[a-z0-9-]{1,40}$/;
/**
 * Marks a Shopify-RENDERED page: its CDN, the myshopify domain, the theme global. A page that only
 * mentions the word Shopify is not one.
 */
const SHOPIFY_MARKER = /cdn\.shopify\.com|\.myshopify\.com|Shopify\.theme\b/i;
/**
 * A store's own content-protection block page: its banner text, from the client-side devtools
 * blocker seen on a store on 2026-08-13. In a REFUSAL body it means that protection answered from
 * the server. Case-sensitive: the banner is upper case.
 */
const ACCESS_RESTRICTED_BANNER = 'ACCESS RESTRICTED';
/**
 * The same blocker's script names. The storefront theme loads them on EVERY page, so without the
 * banner they only say the theme rendered the page: kind `storefront-theme`, never proof of who refused.
 */
const STOREFRONT_THEME_MARKERS: readonly string[] = ['reportDetection', 'renderBlockPage'];

/** Longest delta-seconds retry-after kept as a number (about 11 days). */
const MAX_RETRY_AFTER_DIGITS = 6;

/**
 * `cf-mitigated` as a fixed word: `challenge` when it says so, `other` for any other value. Header
 * text never reaches a log line (the hostPause invariant), so the host's own spelling is never kept.
 */
function mitigatedWord(value: string): string {
  return value.split(',').some(part => part.trim().toLowerCase() === 'challenge') ? 'challenge' : 'other';
}

/** `retry-after` as a fixed shape: its seconds (digits only), `date` for an HTTP-date, `other` otherwise. */
function retryAfterWord(value: string): string {
  const trimmed = value.slice(0, MAX_VALUE_LENGTH).trim();
  if (new RegExp(`^\\d{1,${MAX_RETRY_AFTER_DIGITS}}$`).test(trimmed)) return String(Number(trimmed));
  if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) return 'date';
  return 'other';
}

/** A value cut short and made ONE greppable token: anything outside a safe set becomes `_`. */
function token(value: string): string {
  return value.slice(0, MAX_VALUE_LENGTH).replace(/[^A-Za-z0-9._:/,+-]/g, '_');
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** One header off a `Headers`-like bag (get) or a plain record (case-insensitive key). */
function readHeader(headers: object, getter: unknown, name: string): string | undefined {
  if (typeof getter === 'function') return stringOrUndefined(getter.call(headers, name));
  let scanned = 0;
  for (const key in headers) {
    if ((scanned += 1) > MAX_SCAN) break;
    if (key.toLowerCase() === name) return stringOrUndefined((headers as Record<string, unknown>)[key]);
  }
  return undefined;
}

/** The vendor header NAMES present, bounded in count and length. */
function vendorNames(headers: object, getter: unknown): string[] {
  const names = new Set<string>();
  const consider = (name: unknown, value: unknown): void => {
    if (typeof name !== 'string' || name.length > 60 || typeof value !== 'string') return;
    const lower = name.toLowerCase();
    if (VENDOR_NAME.test(lower)) names.add(lower);
  };
  const keys = (headers as { keys?: unknown }).keys;
  let scanned = 0;
  if (typeof getter === 'function' && typeof keys === 'function') {
    for (const name of keys.call(headers) as Iterable<unknown>) {
      if ((scanned += 1) > MAX_SCAN || names.size >= MAX_VENDOR_NAMES) break;
      if (typeof name === 'string' && name.length <= 60 && VENDOR_NAME.test(name.toLowerCase())) consider(name, getter.call(headers, name));
    }
  } else if (typeof getter !== 'function') {
    for (const key in headers) {
      if ((scanned += 1) > MAX_SCAN || names.size >= MAX_VENDOR_NAMES) break;
      consider(key, (headers as Record<string, unknown>)[key]);
    }
  }
  return [...names].sort();
}

/** The refusal header facts off a `Headers`-like bag or a plain record; `{}` when nothing is readable. */
export function refusalHeadersOf(headers: unknown): RefusalHeaders {
  if (typeof headers !== 'object' || headers === null) return {};
  let out: RefusalHeaders;
  let getter: unknown;
  try {
    getter = (headers as { get?: unknown }).get;
    const server = readHeader(headers, getter, 'server');
    const cfRay = readHeader(headers, getter, 'cf-ray');
    const contentType = readHeader(headers, getter, 'content-type');
    const mediaType = contentType?.slice(0, MAX_VALUE_LENGTH).split(';')[0].trim().toLowerCase();
    out = {
      ...(server !== undefined && server !== '' ? { server: token(server) } : {}),
      ...(cfRay !== undefined ? { cfRay: true as const } : {}),
      ...(mediaType ? { contentType: token(mediaType) } : {}),
    };
  } catch {
    return {};
  }
  try {
    const names = vendorNames(headers, getter);
    if (names.length > 0) out.vendorHeaders = names;
  } catch {
    // The names are a bonus; the facts already read stand.
  }
  return out;
}

/**
 * The `refusal` field a transport adds to its fetch detail: present only when a fact was read, so a
 * response (or a fake) with none of these headers yields the same detail as before.
 */
export function refusalFieldOf(headers: unknown): { refusal?: RefusalHeaders } {
  const refusal = refusalHeadersOf(headers);
  return Object.keys(refusal).length > 0 ? { refusal } : {};
}

/** The body's kind, from its head only: the Cloudflare detectors first, then a small fixed marker list. */
export function bodyKindOf(body: unknown): BodyKind {
  if (body === undefined || body === null) return 'empty';
  if (typeof body !== 'string') return 'other';
  const head = body.slice(0, BODY_HEAD);
  const trimmed = head.trimStart();
  if (trimmed === '') return 'empty';
  if (isCloudflareChallenge(head)) return isCloudflareBlockPage(head) ? 'cloudflare-block' : 'cloudflare-challenge';
  if (isBrowserCheck(head)) return 'browser-check';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json';
  if (head.includes(ACCESS_RESTRICTED_BANNER)) return 'access-restricted';
  if (STOREFRONT_THEME_MARKERS.some(marker => head.includes(marker))) return 'storefront-theme';
  if (trimmed.startsWith('<')) return SHOPIFY_MARKER.test(head) ? 'shopify-denied' : 'html-other';
  return 'other';
}

/** The body length, as a coarse bucket. */
export function lengthBucket(length: number): string {
  if (!(length > 0)) return '0';
  if (length < 1024) return '<1k';
  if (length < 4 * 1024) return '1-4k';
  if (length < 16 * 1024) return '4-16k';
  if (length < 64 * 1024) return '16-64k';
  if (length < 1024 * 1024) return '64k-1m';
  return '>=1m';
}

/**
 * THE RULE, in one place, first match wins. `cloudflare` is said only on PROOF that Cloudflare made
 * the answer: Cloudflare rewrites `server: cloudflare` on every response it proxies, origin answers
 * included, so that header alone proves only that the answer passed through it.
 *   0. the storefront platform's browser-check page → shopify, whatever the headers say.
 *   1. `cf-mitigated` present: Cloudflare marked the answer as its own → cloudflare.
 *   2. a Cloudflare challenge or block body → cloudflare.
 *   3. the store's own content-protection page (access-restricted) → store.
 *   4. a Shopify page, or any `x-shopify-*` / `x-sorting-hat-*` header → shopify.
 *   5. `server: cloudflare` and no proof → behind-cloudflare (someone behind Cloudflare refused).
 *   6. otherwise (any other server, origin or another CDN edge, or none) → unknown.
 * A `storefront-theme` body has no rule of its own: the headers decide (rules 4-6), never "store".
 */
export function refusedByOf(facts: Omit<RefusalFacts, 'refusedBy'>): RefusedBy {
  if (facts.kind === 'browser-check') return 'shopify';
  if (facts.cfMitigated !== undefined) return 'cloudflare';
  if (facts.kind === 'cloudflare-challenge' || facts.kind === 'cloudflare-block') return 'cloudflare';
  if (facts.kind === 'access-restricted') return 'store';
  if (facts.kind === 'shopify-denied' || facts.vendorHeaders.length > 0) return 'shopify';
  if (facts.server !== undefined && facts.server.toLowerCase().startsWith('cloudflare')) return 'behind-cloudflare';
  return 'unknown';
}

/** What a fetch result offers: the body, the two block-signal headers and the header facts. All untrusted. */
export interface RefusalInput {
  html?: unknown;
  mitigated?: unknown;
  retryAfter?: unknown;
  refusal?: unknown;
}

/** The header facts a fetch result carried, re-checked (they crossed a module boundary). */
function checkedHeaders(refusal: unknown): RefusalHeaders {
  if (typeof refusal !== 'object' || refusal === null) return {};
  const r = refusal as Record<string, unknown>;
  const server = stringOrUndefined(r.server);
  const contentType = stringOrUndefined(r.contentType);
  const names = Array.isArray(r.vendorHeaders)
    ? r.vendorHeaders.filter((n): n is string => typeof n === 'string' && VENDOR_NAME.test(n)).slice(0, MAX_VENDOR_NAMES)
    : [];
  return {
    ...(server ? { server: token(server) } : {}),
    ...(r.cfRay === true ? { cfRay: true as const } : {}),
    ...(contentType ? { contentType: token(contentType) } : {}),
    ...(names.length > 0 ? { vendorHeaders: names } : {}),
  };
}

/** The facts of one refusal, from a fetch result's body, block signals and header facts. */
export function refusalFactsOf(input: RefusalInput): RefusalFacts {
  // Never throws: the caller is building a typed error, and a throw here would REPLACE that error
  // (and its routing). Header facts that cannot be read are simply absent.
  let headers: RefusalHeaders;
  try {
    headers = checkedHeaders(input.refusal);
  } catch {
    headers = {};
  }
  const mitigated = stringOrUndefined(input.mitigated);
  const retryAfter = stringOrUndefined(input.retryAfter);
  const facts: Omit<RefusalFacts, 'refusedBy'> = {
    ...(headers.server !== undefined ? { server: headers.server } : {}),
    ...(mitigated ? { cfMitigated: mitigatedWord(mitigated) } : {}),
    ...(retryAfter ? { retryAfter: retryAfterWord(retryAfter) } : {}),
    cfRay: headers.cfRay === true,
    ...(headers.contentType !== undefined ? { contentType: headers.contentType } : {}),
    vendorHeaders: headers.vendorHeaders ?? [],
    kind: bodyKindOf(input.html),
    len: lengthBucket(typeof input.html === 'string' ? input.html.length : 0),
  };
  return { refusedBy: refusedByOf(facts), ...facts };
}

/** The facts as one stable, greppable run of `key=value` tokens, fixed order, `-` for absent. */
export function formatRefusal(facts: RefusalFacts): string {
  return [
    `refusedBy=${facts.refusedBy}`,
    `server=${facts.server ?? '-'}`,
    `cfMitigated=${facts.cfMitigated ?? '-'}`,
    `retryAfter=${facts.retryAfter ?? '-'}`,
    `cfRay=${facts.cfRay ? 'yes' : 'no'}`,
    `ctype=${facts.contentType ?? '-'}`,
    `vendor=${facts.vendorHeaders.length > 0 ? facts.vendorHeaders.join(',') : '-'}`,
    `kind=${facts.kind}`,
    `len=${facts.len}`,
  ].join(' ');
}

/**
 * The message as it read before the facts were added. A reader that SNIFFS message text to decide
 * something (the queue's "does it name Cloudflare?") reads this, so carrying the facts never changes
 * what it decides.
 */
export function messageWithoutRefusal(error: { message: string; refusal?: RefusalFacts | undefined }): string {
  return error.refusal !== undefined ? error.message.replace(` (${formatRefusal(error.refusal)})`, '') : error.message;
}

/** Where the refusal was met: the record gate (a refusing status) or the challenge path. */
export interface RefusalContext {
  url: string;
  transport: string;
  status?: number;
  path: 'status' | 'challenge';
}

/** ONE structured log line: a `[REFUSAL]` tag and one JSON object (the context, the facts, and their formatted form). */
export function refusalLogLine(context: RefusalContext, facts: RefusalFacts): string {
  return `[REFUSAL] ${JSON.stringify({
    event: 'record_fetch_refused',
    path: context.path,
    url: sanitizeForLog(context.url),
    transport: sanitizeForLog(context.transport),
    ...(context.status !== undefined ? { status: context.status } : {}),
    ...facts,
    facts: formatRefusal(facts),
  })}`;
}
