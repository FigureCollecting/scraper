# Changelog

All notable changes to `@figurecollecting/scraper-plugin-contract` will be documented in this
file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/); this
package adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.18.0] - 2026-12-22

Additive: a ruleset that does not implement the new hook behaves exactly as before.

### Added
- `ExtractionRuleset.extractListingFacts?(body, url)`, returning `ListingFacts`: the per-product
  facts of one store list page, shaped field for field on fc-ingest-contract 0.14.0 `ListingPage`
  (`ReportListingPage`). The README maps each field. A page is `served` (every product, in list
  order) or `unreadable` (no products, ever: a product that cannot be read whole makes the whole
  page unreadable). There is no `refused`: the engine decides that from the store's status.
  `ListingFactsItem.variants` is a non-empty tuple (`[ListingFactsVariant, ...ListingFactsVariant[]]`),
  because the spine refuses a product with none: a parser checks its array is non-empty before it
  builds the item, and makes the page `unreadable` when it is empty.
- The `ListingFacts`, `ListingFactsServed`, `ListingFactsUnreadable`, `ListingFactsItem`,
  `ListingFactsVariant` and `ListingFactsOutcome` exports, plus `LISTING_FACTS_OUTCOMES` (the
  outcomes as a runtime list; `ListingFactsOutcome` is derived from it).

## [0.17.0] - 2026-10-02

Additive: every addition is optional, and a plugin that calls them on an older engine (with `?.`)
is a no-op. A plugin that calls none of the new methods and makes all its registry calls before
`register()` resolves loads exactly as before.

### Changed
- A registry call made after the plugin has loaded — any method, `registerSite` and
  `registerRuleset` included, from a timer or an un-awaited load — now throws
  (`plugin registration is closed`) and takes no effect; an older engine applied it late. Uncaught,
  that throw ends the engine process, so a plugin that registers lazily must move those calls into
  `register()` before it resolves.

### Added
- `ExtractionRegistry.registerHandsOffPolicy?(policy: HandsOffPolicy)` and the `HandsOffPolicy`,
  `AiBarTier`, `AiBarSummary` and `RobotsPin` exports, plus `AI_BAR_TIERS` (the tiers as a runtime
  list; `AiBarTier` is derived from it). A plugin registers which hosts Claude and its tools must
  never contact (`handsOff`), permanently denied hosts (`denied`, `siteId` absent for a host-only
  entry), the robots.txt classification behind the decision and its pins. The engine covers each
  host and its subdomains and lists `{siteId, hosts, tier, handsOff, denied, policyVersion}` on
  `/health/detailed` as `handsOff`. It throws, naming the policy and the value, on a host or siteId
  another policy already holds, a host that is not a DNS hostname, a malformed field (`handsOff` or
  `denied` not a boolean, a `tier` outside `AI_BAR_TIERS`, a missing `policyVersion`, a `summary`
  that is not an `AiBarSummary`, `pins` or `routeSamples` that are not arrays of the declared shape),
  or a policy on a subdomain that is less strict than the policy on its parent (it would lift the
  parent's `handsOff` or `denied` there). The policy must be plain data: the engine copies its own
  enumerable fields once and checks the copy, so a field on a prototype, behind a class getter or
  non-enumerable counts as missing.
- `ExtractionRegistry.registerRobotsClassifier?(classifier: RobotsClassifier)` and the
  `RobotsClassifier` export (`{ tokenListDate, classify(body, routeUrls) }`). One per engine; a
  second registration throws.
- A refused call refuses the whole plugin. The engine stages the calls a plugin makes while it loads
  (in `register()` and `registerRoutes()`) and applies them only once both have succeeded, so none of
  the plugin's sites, rulesets, policies, classifier or routes take effect after a refusal, even one
  the plugin caught. Make every call before `register()` resolves: once the plugin has loaded the
  engine closes its registration, and a later call throws and takes no effect. So a policy goes live
  together with the plugin's stores or not at all; one left until after `register()` resolves is
  refused, never applied late.
- `SiteConfig.requiredCookies?: string[]` — the cookie names a healthy session jar must hold.
  `allowedCookies` stays the allow-list. `registerSite` copies it once and checks the copy, throwing,
  naming the site, when it is present and not an array of strings (a hole counts as a non-string),
  which refuses the whole plugin. A later change to the plugin's own array has no effect.

## [0.16.0] - 2026-09-26

Additive, backward-compatible: a ruleset that declares nothing behaves exactly as before.

### Added
- `RetrievalCapability.rotatingSeedLists?: RotatingSeedList[]` (and the `RotatingSeedList` export) —
  `{ id, url, group, order }`. Declared pages the engine polls one GROUP per pass on its own
  rotation (every list of the group in that pass; groups by ascending `order`), parsed by
  `extractSeedList(body, listId)`. A separate field from `seedLists`, so an engine that predates it
  never polls these pages and the exclusive seed pass never lists them. Ids share one namespace with
  `seedLists`. An `id` or `group` outside `[A-Za-z0-9._-]`, or equal to `__proto__`, is dropped.

## [0.15.0] - 2026-09-26

The type surface is additive (every 0.14.0 call still compiles). One runtime change: `cookies` is
now refused (see Changed); no published ruleset passes it.

### Added
- `fetchBody(url, { headers? })` and the `FETCH_BODY_ALLOWED_HEADERS` / `FetchBodyHeaderName` /
  `FetchBodyHeaders` exports. A ruleset may set `origin`, `referer`, `accept`, `accept-language` and
  `x-requested-with` (names case-insensitive), on a GET or a POST; a ruleset `accept` replaces the
  transport's default. Any other name (`cookie`, `authorization`, `host`, `user-agent`,
  `content-length`, `content-type`, `proxy-*`, `sec-*`, …), a name or value with CR or LF, a value
  that is not printable ASCII, a value that is empty once surrounding spaces and tabs are trimmed,
  one name given twice in different cases, and `headers` that is not a plain object are refused
  before any request is sent: the engine owns the request's identity (User-Agent, cookies, TLS
  profile) and framing. The http and impersonate transports send the headers; the browser transport
  refuses a call that carries any.

### Changed
- `fetchBody`'s `cookies` option is refused (deprecated in the type). The http and impersonate
  transports never sent it (only the engine's cookie jar is sent), so the option promised something
  two of three transports silently dropped; a ruleset cookie map would also have been ruleset-set
  identity, which the header allowlist refuses.

## [0.14.0] - 2026-09-25

Additive, backward-compatible: a `fetchBody` call without the new options is the same GET as before.

### Added
- `fetchBody(url, { cookies?, method?, body?, contentType? })` (and the `FetchBodyOptions` /
  `FetchBodyMethod` exports). `method` is `'GET'` (default) or `'POST'`; a POST sends `body` with
  `contentType` (default `application/x-www-form-urlencoded; charset=UTF-8`). A GET with a body is
  refused. The http and impersonate transports send it; the browser transport refuses a POST. A POST
  that is answered with a redirect returns the 3xx itself (`statusCode`), and the redirect is not
  followed. A POST must be a read-only query, because a retried extraction sends it again.

## [0.13.0] - 2026-09-22

Additive, backward-compatible: a ruleset that declares nothing behaves exactly as before.

### Added
- `ExtractionRuleset.gonePage?: GonePage` (and the `GonePage` export) — `{ statuses, titleIncludes?,
  bodyIncludes? }`. A response whose status is listed and whose page carries every declared marker is
  failed as gone-or-denied on first sight instead of being booked by its status (a store that serves
  a removed item as HTTP 500 was retried as a transient fault).

## [0.11.0] - 2026-09-09

Additive, backward-compatible: a store that declares nothing behaves exactly as before, and every
existing ruleset compiles unchanged. This release carries ONE addition — a per-store browser
NAVIGATION budget.

### Added
- `SearchFetch.navTimeoutMs?: number` — the ceiling (ms) on each `page.goto` the browser lane makes
  for this store, the session prime's navigation included. Undeclared ⇒ the engine's own budget
  (`BROWSER_NAV_TIMEOUT_MS`, default 20000); any declared value is clamped to `[5000, 120000]`.
  It exists because a navigation on this lane is not a page load. A Cloudflare-fronted store reached
  through a relayed residential exit spends most of its budget on the CHALLENGE rather than on
  bytes, and the challenge's cost is a property of the STORE and its exit, not of the pod: production
  2026-09-09 booked 65 `Navigation timeout of 20000 ms exceeded` against anitoys and sugotoys while
  the path itself measured 1.4 MB/s with sub-second TTFB. Declaring it per store is what keeps one
  slow store from forcing every other store's budget up.

## [0.10.0] - 2026-09-09

Additive, backward-compatible: a ruleset that declares nothing behaves exactly as before, and every
existing ruleset compiles unchanged. This release carries ONE addition — the image description hook,
the seam that lets the engine capture a store's product images without learning that store's schema.

### Added
- `ExtractionRuleset.describeImages?(fields): ImageRef[]` (and the `ImageRef` / `ImageRole` exports)
  — the ruleset translates its OWN field shapes into a normalized, store-agnostic list of images the
  extraction found. It is handed the fields it just produced, never the html, and it is synchronous:
  it does no parsing and no I/O, it only names what is already there.
  This is a SEPARATION, not a convenience. Store image fields differ in name, in shape and in
  meaning, and every one of those differences is private to the store's ruleset; an engine that read
  them directly would have one store's schema compiled into it, and a second store would need engine
  code. The roles are the whole interface: `gallery` (a product plate the store published — the
  corpus worth keeping), `thumbnail` (a downscaled derivative of a plate available at full size —
  deliberately NOT captured, since storing it duplicates the plate at a worse resolution), `user` (a
  community upload — a rights question this lane does not answer), and `other` (a store image that
  is none of the above, captured with the gallery because it is still the store's own).
  `url` may be RELATIVE — the engine resolves it against the page the ref came from, so a ruleset
  never reconstructs a base. `position` is the image's index in the order the store presents it, and
  it is stored beside the bytes so a gallery can later be put back in the store's own order without
  re-fetching the page.

## [0.9.0] - 2026-09-09

Additive, backward-compatible: every existing store profile, ruleset and `ScrapePageResult` consumer
compiles unchanged, and a store that declares nothing behaves exactly as before. This release carries
TWO independent additions — declared seed lists (for stores that publish a handful of curated pages
worth polling slowly, even where a full catalogue walk is not available or not defensible) and the
post-redirect `finalUrl` on a scraped page.

### Added
- `RetrievalCapability.seedLists?: SeedList[]` (and the `SeedList` export) — a DECLARED, finite set
  of URL-addressable pages a store may be POLLED from on a slow cadence. Each entry is
  `{ id, url, cadence: 'weekly' | 'daily', note? }`: `id` names the list (store-unique and stable —
  it is how the axis is addressed and how its statistics are reported), `url` is the whole
  fully-resolved page (no `{page}` placeholder, no cursor — a seed list is ONE page by
  construction), `cadence` is the store's own answer to how often polling it is defensible, and
  `note` is free text for whoever reads the declaration later.
  This is NOT a second enumeration axis. `byListing` walks a catalogue page after page; a seed list
  is a handful of pages the store publishes anyway. Because the set is finite and declared, the cost
  of the axis is knowable before it runs — which is what makes it safe to point at a store that has
  to be treated gently.
- `ExtractionRuleset.extractSeedList?(body, listId)` — parse one declared seed list body into the
  same `ListingPage` shape `extractListing` returns. The parser is handed the LIST ID rather than a
  url because the url is already declared, so one parser serves every list a store declares.
  `hasMore` is ALWAYS FALSE on this axis whatever the parser returns: a seed list is one whole page,
  so there is no next page to signal and nothing to walk. A `true` is ignored, and `nextPage` is
  meaningless here.
- `ScrapePageResult.finalUrl?: string` — the url the navigation actually ENDED on, when the served
  response reported one. Distinct from `url` (which stays the REQUESTED url, echoed verbatim)
  precisely because a redirect makes the two differ: an item url that lands on a store's front page
  is how a dead item presents itself on a rendered store. ABSENT when the response reported nothing,
  with no fallback to `url` — a caller must never read a fabricated final url.

## [0.8.0] - 2026-09-07

Additive, backward-compatible: every existing `bySearch` still compiles unchanged, and a store that
declares nothing gets a byte-identical URL (one `encodeURIComponent`). Built for path-segment search
routes, which 404 on the encoding every query-parameter store accepts.

### Added
- `RetrievalCapability.bySearch.queryEncoding?: QueryEncoding` (and the `QueryEncoding` export) — a
  DECLARATIVE spec for how `{q}` is encoded into the template, applied by the engine in a fixed
  order: `strip` (delete the listed substrings from the raw query), `encodeURIComponent`, then
  `reEncodePercentOf` (re-encode the `%` of each listed percent-escape, `%2f` → `%252f`, matched
  case-insensitively and emitted in the DECLARED spelling), then `spaces` (`plus` rewrites `%20` →
  `+`; `percent`, the default, leaves it), then `lowercase`.
  Absent ⇒ today's single `encodeURIComponent`.
  A store on `https://example.test/Search-{q}/list-r1.html` declaring
  `{ reEncodePercentOf: ['%2f'], spaces: 'plus', lowercase: true }` sends `"star origin 1/6"` as
  `star+origin+1%252f6` and gets the item's card; without the declaration it sends
  `star%20origin%201%2F6` and gets HTTP 404 "Page Not Found" — a broken route, not a zero result.
  Which escapes, strips and case-folding a given store needs stay in that store's own plugin
  profile; the contract carries only the vocabulary.

## [0.7.0] - 2026-09-07

Additive, backward-compatible: every existing `SearchFetch` still compiles unchanged — the new
fields are all optional and an undeclared store's fetches are byte-identical. Built for the residential
egress lane (Cloudflare-cohort stores whose gate is IP/ASN reputation) and for client-rendered
(PWA) storefronts the browser lane used to capture as an empty app shell.

### Added
- `SearchFetch.egress?: 'direct' | 'residential'` (and the `EgressMode` export) — which egress this
  store's fetches leave through. `residential` routes them through the engine's configured
  residential proxy (`RESIDENTIAL_PROXY_URL`) on the impit and browser lanes; undeclared (or
  `direct`) keeps today's node-IP path. The declaration is a REQUIREMENT, not a hint: with no proxy
  configured the engine REFUSES the fetch (a typed, non-retried config failure) rather than silently
  falling back to the node IP.
- `SearchFetch.access?: 'open' | 'cloudflare'` (and the `StoreAccess` export) — the store's edge
  gate. `cloudflare` tells the engine's browser lane to KEEP this host's browser context alive
  between fetches (Cloudflare binds a clearance to IP + user agent + context, so a fresh context
  re-runs the challenge every time) and makes `sessionPrime` apply to the browser lane as well as to
  impit. Undeclared (or `open`) ⇒ a fresh context per request, exactly as before; the engine still
  LEARNS the gate from a `cf-mitigated: challenge` response for stores that do not declare it.
- `SearchFetch.waitFor?: { selector?; networkIdle?; timeoutMs? }` (and the `WaitForReadiness`
  export) — browser-lane readiness for a client-rendered storefront: after `domcontentloaded`, wait
  for the selector and/or network idle, bounded by `timeoutMs` (engine default 15000, clamped to
  [1000, 60000]), before capturing. A timed-out wait captures whatever rendered and logs one
  warning — never an error. Undeclared ⇒ today's `domcontentloaded` behavior.

## [0.6.0] - 2026-09-06

Additive, backward-compatible: every existing `RetrievalCapability` and `ExtractionRuleset` still
compiles unchanged — the new axis and parser are optional. Built for the catalog feeder
(continuous recent/backfill enumeration crawls over each store's newest-first listing).

### Added
- `RetrievalCapability.byListing?: { urlTemplate; pageStart?; maxPerPage?; order: 'newest' }` —
  a newest-first PAGED catalog listing for ENUMERATION (as opposed to targeted retrieval). The
  engine fetches page N by substituting `{page}` (which the template MUST contain); `pageStart` is
  the first page (default 1), `maxPerPage` documents the store's page-size cap, and `order` is
  `newest` — the only order the feeder reasons about (page 1 = freshest).
- `ListingPage` — one parsed listing page: `items: [{ itemId, url? }]` (`itemId` feeds
  `retrieval.byId` like `SearchCandidate.itemId`; `url` is the product page link for stores without
  a byId axis, absolute or relative to the listing url), plus optional paging signals `hasMore` and
  `nextPage` (absent → the engine infers them: a non-empty page has more, next = page + 1).
- `ExtractionRuleset.extractListing?(body, url, ctx?)` — OPTIONAL, parses one catalog-listing
  page body (fetched from `retrieval.byListing`) into a `ListingPage`. Distinct from
  `extractCandidates` (one search query's results). Async-capable; the engine always awaits it.

## [0.5.0] - 2026-09-01

Additive, backward-compatible: every existing `ExtractionRuleset` still compiles unchanged — the
new field is optional and its absence keeps the safe default (a zero-record extraction stays an
error). Built for the emit honesty gate (valid-empty vs error-empty).

### Added
- `ExtractionRuleset.emptyResultIsValid?: boolean` — when `true`, the ruleset declares that a
  ZERO-RECORD extraction is a VALID outcome (a well-formed empty search/listing result, a delisted
  page with no claimable data): the engine records such an extraction as a SUCCESS (empty) instead
  of a failure. Applies ONLY to a genuinely empty return from `extractMany` (an `[]`) on a
  NON-challenge page. Omit (or `false`) to keep the safe default — a zero-record extraction is an
  error, so a ruleset that has NOT reasoned about empties never has its parse breaks silently pass.

## [0.4.1] - 2026-08-31

Additive, backward-compatible: every existing `bySearch` capability still compiles unchanged — the
new field is optional and its absence keeps today's token-match behavior. Built for cross-store
lookup against substring-match search stores (Ueeshop/gkloot).

### Added
- `RetrievalCapability.bySearch.queryMatch?: 'tokens' | 'substring'` — how the store's search
  interprets `{q}`: `tokens` (the default, today's behavior) matches the query WORDS against the
  product name; `substring` matches `{q}` as ONE contiguous case-insensitive substring of the
  product name (Ueeshop/gkloot), so a multi-term identity phrase matches nothing. For a `substring`
  store the engine issues the single most selective identity term as `{q}` and post-filters the
  candidates by the remaining identity terms.

## [0.4.0] - 2026-08-19

Additive, backward-compatible: every existing 2-argument ruleset and every existing
`ExtractContext` consumer still compiles unchanged. Built for orzgk Slice B (multi-record
extract, see the Slice B build-ready spec, §1/§3.1/§6 B1/§10 D9).

### Added
- `ExtractionRuleset.extractMany?(html, url, ctx?)` — OPTIONAL, extracts MULTIPLE records from
  one fetched page (`result[0]` = the page's own `extract()`-equivalent record, remaining
  records share `source.site` but carry distinct `source.itemId`s, target-first ordering for
  `fields.offerOf`/`fields.editionOf`). Engines that don't call it keep calling `extract()`.
- `ExtractContext.scraping.fetchBody?(url, opts?)` — OPTIONAL, a lightweight non-browser
  same-store follow-up GET through the engine's declared transport, raw-captured and
  courtesy-gapped by the engine against the primary fetch.

### Changed
- `ExtractContext.scraping.batchFetch` and `.officialApi` are now OPTIONAL (`?`). They were
  already documented as "a minimal engine may not yet provide" these; the type now matches
  that reality instead of forcing every `ExtractContext` builder to stub them.
