/**
 * challengeDetect — a pure, dependency-free predicate for "is this HTML a Cloudflare interstitial
 * challenge rather than the real page?".
 *
 * The ingest path's capturingFetch hands raw bytes straight to a ruleset; a Cloudflare
 * managed-JS / IUAM challenge body (a ~6KB "Just a moment..." interstitial) is NOT the product
 * page — a ruleset silently extracts an EMPTY field bag from it, which then persists nothing while
 * the pipeline reports success. This predicate lets the transport turn such a body into a loud,
 * typed failure instead. It is also reused by impitFetch's re-prime trigger (one detector, not two).
 *
 * CONSERVATIVE BY DESIGN: a real product page that merely mentions "Cloudflare" or "cf" must NOT
 * match. Detection keys ONLY on CF-challenge-SPECIFIC tokens (challenge script globals / loader) or
 * the challenge interstitial's own <title> / verification copy — never on a single loose word. A
 * false negative just means the empty-record honesty gate downstream still catches it; a false
 * positive would wrongly fail a real page, so we err toward specificity.
 */

/**
 * CF-challenge-specific script/token markers. Each of these strings is emitted by Cloudflare's
 * challenge machinery and does not occur on a real product page:
 *   - _cf_chl_opt             — window._cf_chl_opt challenge options object
 *   - cf-browser-verification — legacy "I'm Under Attack" verification container
 *
 * The challenge script globals are matched by CHALLENGE_GLOBAL below rather than by a bare
 * `__cf_chl_` substring, which also matched the challenge token in a post-challenge page's referrer.
 *
 * The bare token 'challenge-platform' is deliberately NOT a marker. Cloudflare injects the
 * Bot-Management TELEMETRY scripts /cdn-cgi/challenge-platform/scripts/jsd/main.js and
 * .../scripts/precursor/main.js into ORDINARY 200 product pages on bot-managed zones, so the bare
 * substring flags real fnc/bbts/MFC pages and hard-fails their ingest (RS-1/RD-1/F1). The genuine
 * challenge's own loader is matched by CHALLENGE_LOADER instead, which telemetry never satisfies.
 */
const TOKEN_MARKERS = [
  '_cf_chl_opt',
  'cf-browser-verification',
] as const;

/**
 * The challenge script GLOBALS — `__cf_chl_ctx`, `__cf_chl_managed_tk__`, `__cf_chl_f_tk` — but NOT
 * the challenge TOKEN carried in a URL (`__cf_chl_tk=` / `__cf_chl_rt_tk=`, raw or percent-encoded).
 *
 * The page a browser lands on AFTER passing a challenge is the store's real document, and it carries
 * the challenge URL it arrived from as a referrer: measured on www.suruga-ya.jp 2026-09-07, 115 KB of
 * genuine product HTML contained `…%3F__cf_chl_tk%3DHrivctpp…` inside an analytics `ref=` parameter.
 * The bare `__cf_chl_` prefix flagged that real page as an interstitial — which, on the ingest path,
 * hard-fails the first fetch of every challenge-gated store, i.e. exactly the fetches the browser
 * lane exists to make. Nothing is lost by excluding the URL form: a genuine interstitial always also
 * carries the globals above and `_cf_chl_opt`.
 */
const CHALLENGE_GLOBAL = /__cf_chl_(?!(?:rt_)?tk(?:=|%3d))/i;

/**
 * The CF managed-challenge INTERSTITIAL loader path — /cdn-cgi/challenge-platform/h/<x>/orchestrate/chl_page/…
 * Only a real challenge document serves the orchestrate/chl_page loader; the Bot-Management telemetry
 * scripts (.../scripts/jsd|precursor/main.js) that ride along on real 200 pages do not, which is what
 * makes this specific enough to replace the over-broad bare 'challenge-platform' token.
 */
const CHALLENGE_LOADER = /challenge-platform\/h\/[^/"']+\/orchestrate\/chl_page/i;

/**
 * The CF managed-challenge document <title> — exactly "Just a moment..." (three dots) immediately
 * before </title>. Tightened from a loose "starts with Just a moment" to the full interstitial form
 * so a real product whose name merely opens with those words (e.g. "Just A Moment Figure") is not a
 * false positive. Corpus-verified: every genuine interstitial ALSO carries _cf_chl_opt/__cf_chl_
 * (TOKEN_MARKERS above), so nothing is lost by requiring the exact title.
 */
const CHALLENGE_TITLE = /<title>\s*Just a moment\.{3}\s*<\/title>/i;

/** The classic IUAM interstitial body copy. */
const IUAM_BODY_COPY = 'Checking your browser before accessing';

/**
 * CF block / rate-limit ERROR-page markers (Error 1020 "Attention Required!" / the newer "Access
 * denied … used Cloudflare to restrict access", Error 1015 "You are being rate limited"). These
 * 403/429 bodies are served in place of the real page and lift an empty field bag exactly like a
 * challenge, so the transport must reject them too — otherwise the empty record is sent to the spine
 * and misclassified 'unknown' instead of rate_limited (RD-2). Corpus-verified across 700+ real
 * captures: these strings occur ONLY on genuine CF error bodies, never on a product page.
 *   - <title> … Attention Required! | Cloudflare   — the 1020 block / 1015 rate-limit page title
 *   - <title> … used Cloudflare to restrict access — the newer "Access denied" 1020 variant title
 *   - cf-error-details                              — the CF error-page detail container id/class
 */
const BLOCK_TITLE = /<title>[^<]*(?:Attention Required! \| Cloudflare|used Cloudflare to restrict access)/i;
const BLOCK_MARKER = 'cf-error-details';

/**
 * CF's PLAIN-TEXT block body: a firewall rule (1020) or rate limit (1015) on a non-HTML path answers
 * 403/429 with a bare `text/plain` body, `error code: 1020`, and none of the markers above. Matched
 * only when it is the WHOLE document, either raw (impit / http lanes) or as Chrome renders a
 * text/plain response (`<pre>` inside an otherwise empty page), so a page that merely quotes the
 * string never matches. Bodies of 512 bytes or more are rejected before the regex runs.
 */
const PLAIN_TEXT_BLOCK = /^\s*(?:<html><head>(?:<meta[^>]*>)?<\/head><body><pre[^>]*>)?\s*error code: 1\d{3}\s*(?:<\/pre><\/body><\/html>)?\s*$/;

/** Whether `body` is Cloudflare's plain-text block (`error code: 1xxx`) and nothing else. */
export function isCloudflarePlainTextBlock(body: string): boolean {
  return typeof body === 'string' && body.length < 512 && PLAIN_TEXT_BLOCK.test(body);
}

/**
 * Whether `html` is one of Cloudflare's BLOCK / rate-limit error pages (the block title, the
 * error-details marker, or the plain-text `error code: 1xxx` body), as opposed to a challenge it
 * offers to solve. Names the kind of refusal only; the challenge path still keys on the predicate below.
 */
export function isCloudflareBlockPage(html: string): boolean {
  if (typeof html !== 'string' || html.length === 0) return false;
  return BLOCK_TITLE.test(html) || html.includes(BLOCK_MARKER) || isCloudflarePlainTextBlock(html);
}

/** Only the head of a page is read for a browser check: its title and markers sit in the first few KB. */
const CHECK_HEAD = 64 * 1024;
/** The document title, or the first h1, of the storefront platform's own browser-check pages (lower case). */
const CHECK_TITLES: readonly (string | undefined)[] = ['verify your browser', 'browser verification'];
const CHECK_H1S: readonly (string | undefined)[] = ['quick security check', 'verifying your browser'];
/** What those pages are built from: the human-signals library, the Turnstile script, or the script pair below. */
const CHECK_LIBRARY = /id=["']human-signals-library["']|challenges\.cloudflare\.com\/turnstile/i;
const CHECK_DATA = /id=["']challenge-data["']/i;
const CHECK_WORKER = /id=["']challenge-worker["']/i;
/** The same check as Cloudflare serves it under the platform's template; it also carries `_cf_chl_opt`. */
const CHECK_CF_TITLE = 'verifying your connection...';

/** Elements whose content is not the document's own text: a title in an svg or a script names nothing. */
const NOT_DOCUMENT_TEXT: readonly string[] = ['script', 'style', 'svg', 'template', 'noscript', 'textarea', 'iframe'];

/**
 * The document's own first title and first h1: lower case, whitespace collapsed. One pass over the text, with
 * every search going forward, so a hostile page costs no more than its length.
 */
function ownHeadings(head: string): { title?: string; h1?: string } {
  const text = head.toLowerCase();
  const found: { title?: string; h1?: string } = {};
  let at = text.indexOf('<');
  while (at !== -1 && (found.title === undefined || found.h1 === undefined)) {
    let end = at + 1;
    const name = /^<([a-z][a-z0-9]*)/.exec(text.slice(at, at + 12))?.[1];
    if (text.startsWith('<!--', at)) {
      end = text.indexOf('-->', at + 4);
    } else if (name !== undefined && NOT_DOCUMENT_TEXT.includes(name)) {
      end = text.indexOf(`</${name}`, at);
    } else if (name === 'title' || name === 'h1') {
      const open = text.indexOf('>', at);
      end = open === -1 ? -1 : text.indexOf(`</${name}`, open);
      if (end !== -1) found[name] ??= text.slice(open + 1, end).replace(/\s+/g, ' ').trim();
    }
    if (end === -1) break; // never closed: nothing after it is the document's own
    at = text.indexOf('<', end + 1);
  }
  return found;
}

/**
 * Whether `html` is the storefront platform's browser check ("Verify your browser", "confirm you're human"),
 * served in place of any page of any of its stores, with a 403 or a 200. It needs the page's own WORDING and a
 * STRUCTURAL marker: a storefront loads some of the same scripts, and a product's text may hold the words. A body
 * that is not a markup document (a product's JSON) is never one.
 */
export function isBrowserCheck(html: string): boolean {
  if (typeof html !== 'string') return false;
  const head = html.slice(0, CHECK_HEAD);
  if (!head.trimStart().startsWith('<')) return false;
  const { title, h1 } = ownHeadings(head);
  if (title === CHECK_CF_TITLE) return head.includes('_cf_chl_opt');
  return (CHECK_TITLES.includes(title) || CHECK_H1S.includes(h1)) && (CHECK_LIBRARY.test(head) || (CHECK_DATA.test(head) && CHECK_WORKER.test(head)));
}

/** Whether `html` is any page a store's gate serves instead of the real one: Cloudflare's, or a browser check. */
export function isChallengePage(html: string): boolean {
  return isCloudflareChallenge(html) || isBrowserCheck(html);
}

/**
 * Whether `html` is a Cloudflare interstitial — a managed-JS / IUAM challenge OR a block / rate-limit
 * error page — rather than real content. Conservative: true only when a challenge-specific token is
 * present, OR a challenge script global is present (never the challenge token in a URL), OR the
 * challenge loader path is present, OR the challenge <title> is present, OR the IUAM body copy is
 * present, OR a CF block/rate-limit error-page marker is present, OR the body is CF's plain-text
 * block. Non-string / empty input is never a challenge.
 */
export function isCloudflareChallenge(html: string): boolean {
  if (typeof html !== 'string' || html.length === 0) return false;
  if (TOKEN_MARKERS.some(marker => html.includes(marker))) return true;
  if (CHALLENGE_GLOBAL.test(html)) return true;
  if (CHALLENGE_LOADER.test(html)) return true;
  if (CHALLENGE_TITLE.test(html)) return true;
  if (html.includes(IUAM_BODY_COPY)) return true;
  if (BLOCK_TITLE.test(html)) return true;
  if (html.includes(BLOCK_MARKER)) return true;
  if (isCloudflarePlainTextBlock(html)) return true;
  return false;
}
