# Scraper Service

A web scraping microservice with browser automation, browser pooling, priority queuing, and full MFC collection sync. Designed to bypass Cloudflare protection and handle dynamic content. Features a 3-tier priority queue, HMAC-signed webhook callbacks, session management with pause/resume, and comprehensive test coverage across 26 test suites.

## Features

- **Generic Scraping**: Configurable selectors for any website
- **Browser Pool**: Pre-launched browsers for instant responses (3-5 second scraping vs 15+ seconds)
- **Site Configurations**: Pre-built configs for common sites (MFC, extensible to others)
- **Cloudflare Bypass**: A real, current Chrome launched clean (`BROWSER_LAUNCH_MODE=clean-headful`) — see **The browser lane** below
- **MFC NSFW Authentication**: Support for authenticated scraping with user's own session cookies
- **Challenge-Gated Hosts**: One long-lived browser per egress, gated stores fetched in its default context, so an earned Cloudflare clearance is reused, not re-earned
- **Full Collection Sync**: End-to-end workflow: validate cookies, export CSV, parse items, queue for scraping
- **3-Tier Priority Queue**: HOT/WARM/COLD priority lanes with deduplication and adaptive rate limiting
- **Session Management**: Cookie validation caching, automatic pause on failures, cooldown periods
- **HMAC Webhook Callbacks**: Signed callbacks to backend with SHA-256 authentication
- **Schema v3 Extraction**: Company/artist extraction, release date/price parsing, field auditing
- **Label Registry**: Regex-based MFC label pattern matching
- **Robust Error Handling**: Handles timeouts, challenges, and extraction failures
- **RESTful API**: HTTP interface with scraping, sync, and management endpoints
- **Docker Ready**: Optimized container with stable Google Chrome on Ubuntu 26.04
- **Comprehensive Testing**: 760+ tests across 26 suites with Jest, Supertest, and testcontainers

## Ethical Use & Legal Compliance

### Intended Use Cases

This scraper is designed for **personal data management** and **legitimate collection organization**:

✅ **Authorized Use Cases:**
- Scraping your own user data from websites where you have an account
- Managing personal figure collections with enhanced organization
- Aggregating content you own or have permission to access
- Educational research and personal archival
- Building better UIs for your own data

❌ **Prohibited Use Cases:**
- Scraping copyrighted content for redistribution
- Bypassing paywalls or authentication for unauthorized access
- Bulk data harvesting for competitive purposes
- Automated scraping that violates a site's Terms of Service
- Any use that could harm the target website or its users

### MFC NSFW Authentication

The NSFW authentication feature uses a **real browser session** (see **The browser lane**) to get past Cloudflare's bot check. This functionality is provided **exclusively for users to access their own authenticated content**:

- **User's Own Data**: Only scrape figures visible to the authenticated user
- **Personal Use**: For organizing and managing the user's own collection
- **Session Cookies**: User provides their own valid session cookies
- **No Credential Storage**: Cookies are time-limited bearer tokens, not permanent credentials
- **Respects Permissions**: User can only access content allowed by their MFC account settings

**Privacy Model**: Similar to how Plex manages your movie library or Calibre organizes your ebooks - this tool helps you better organize content you legitimately own or have access to.

### Legal Disclaimer

By using this service, you agree to:
1. Only scrape content you have permission to access
2. Comply with all applicable Terms of Service
3. Respect robots.txt and rate limiting
4. Use scraped data only for personal, non-commercial purposes
5. Not redistribute scraped copyrighted content

**This software is provided for legitimate personal use only. Users are solely responsible for ensuring their use complies with applicable laws and website terms of service.**

## Services Architecture

The scraper is composed of 12 service modules (6,897 total lines):

| Service | Lines | Purpose |
|---------|-------|---------|
| `genericScraper.ts` | 1,110 | Browser pool management, base scraping logic |
| `scrapeQueue.ts` | 1,050 | 3-tier priority queue (HOT/WARM/COLD), deduplication, rate limiting |
| `syncOrchestrator.ts` | 862 | Full sync workflow: validate → export → parse → queue |
| `sessionManager.ts` | 851 | Cookie validation caching, pause/cooldown management |
| `mfcListsFetcher.ts` | 843 | Fetch user lists and items from MFC |
| `mfcCsvExporter.ts` | 538 | CSV export from MFC Manager |
| `companyArtistExtractor.ts` | 461 | Schema v3 company/artist extraction |
| `cacheConfig.ts` | 326 | Cache TTL calculation |
| `releaseExtractor.ts` | 304 | Release date and price extraction |
| `webhookClient.ts` | 277 | HMAC-SHA256 signed callbacks to backend |
| `mfcLabelRegistry.ts` | 180 | Regex-based MFC label pattern registry |
| `fieldAuditCollector.ts` | 95 | Field completeness auditing |

## API Endpoints

### Scraper Routes

### POST /scrape
Generic scraping with custom configuration.

**Request Body:**
```json
{
  "url": "https://example.com/item/123",
  "config": {
    "imageSelector": ".product-image img",
    "manufacturerSelector": ".brand-name",
    "nameSelector": ".product-title",
    "scaleSelector": ".scale-info",
    "waitTime": 2000
  }
}
```

### POST /scrape/mfc
Convenience endpoint for MyFigureCollection (uses pre-built config).

**Request Body (Public Content):**
```json
{
  "url": "https://myfigurecollection.net/item/597971"
}
```

**Request Body (NSFW Content with Authentication):**
```json
{
  "url": "https://myfigurecollection.net/item/422432",
  "config": {
    "mfcAuth": {
      "sessionCookies": {
        "PHPSESSID": "your_session_id",
        "sesUID": "your_user_id",
        "TBv4_Iden": "your_user_id",
        "TBv4_Hash": "your_hash_value"
      }
    }
  }
}
```

**How to Get MFC Session Cookies:**
1. Log into MyFigureCollection in your browser
2. Open DevTools (F12) → Application/Storage → Cookies
3. Find `myfigurecollection.net` domain
4. Copy the four required cookie values
5. ⚠️ **Security**: Cookies expire (typically monthly), treat like passwords

**Note**: NSFW scraping runs through the browser lane (a real Chrome session) and requires valid authentication cookies from your own MFC account.

**Response (both endpoints):**
```json
{
  "success": true,
  "data": {
    "imageUrl": "https://images.goodsmile.info/...",
    "manufacturer": "Good Smile Company",
    "name": "Nendoroid Hatsune Miku",
    "scale": "1/1"
  }
}
```

### GET /configs
Get available pre-built site configurations.

**Response:**
```json
{
  "success": true,
  "data": {
    "mfc": {
      "imageSelector": ".item-picture .main img",
      "manufacturerSelector": "span[switch]",
      "nameSelector": "span[switch]:nth-of-type(2)",
      "scaleSelector": ".item-scale a[title=\"Scale\"]"
    }
  }
}
```

### GET /health
Health check endpoint for monitoring.

### GET /health/detailed
Detailed health check with browser pool status plus two operator views (additive, never cookie values):
- `challengeCooldowns`: `[{host, remainingMs, reason}]` — the per-host Cloudflare-challenge cooldowns currently open
- `cfCookies`: `[{host, cookieNames, userAgentPinned, loadedAt, mintedAt?, expiresAt?, stale, staleSince?, staleReason?}]` — the stored-cookie jar (`CF_COOKIE_FILE`) per host. `stale: true` means the host still served a challenge WITH its stored cookies: re-mint (see *Stored Cloudflare cookies* under Environment Variables). `[]` when the jar is disabled.
- `browserLane`: `{launchMode, residentialTimezone, directTimezone, processTimezone, navigationTimeoutMs, gatedBrowsers}` — the lane's live configuration. `processTimezone` is the one that decides a Cloudflare challenge (`null` = a UTC container = gated stores silently never clear); `gatedBrowsers` is `[{egress, launchedAt, pagesOpen, primedHosts}]`, the live per-egress challenge browsers.
- `imageCapture`: `{enabled, attempted, stored, deduped, skipped{policyDeny, memo, thumbnailRole, userRole, cap, residentialBudget, notImage, tooLarge}, failed, residentialBytesToday}` — the image capture hook's counters. The lane never fails an item, so these are the ONLY signal it gives: the named skips are what separates "no store here publishes images" from "every plate is being denied", "the home line is spent", or "this CDN answers every image with a block page". `stored` counts captures handed to the asset lane; `rawStore.stats` says what actually landed.
- `queueStore`: `{durable, reason, path, quarantinedPath, lostAtStartup, restoredAt, pending, leased, parked}` — the scrape queue's durable backing store. `durable: false` means the queue is memory-only and **a restart will drop every queued item**, which is invisible from every other reading until the next repin. `reason` is what makes that actionable — see the table below. `pending` + `leased` are the TRUE depth: the in-memory `hot`/`warm`/`cold` counts stop at the working-set cap (`SCRAPE_QUEUE_MAX_RESIDENT`) while the rest sits on disk as `parked`, and they stay readable even after a runtime write degradation, because those rows are still there for the next process to reconcile. `lostAtStartup` should always be `0`; anything else means that many queued items now exist only in `quarantinedPath`.

  | `reason` | `durable` | Meaning |
  |---|---|---|
  | `ok` | true | Healthy and persisting |
  | `disabled` | false | `SCRAPE_QUEUE_DIR` is blank or `off` — deliberate (dev/CI) |
  | `dir_missing` | false | The directory is not there. **The intended intermediate state** while the engine ships ahead of its PVC |
  | `not_writable` | false | The mount exists but this uid/gid cannot write it — an `fsGroup` that was dropped or never applied |
  | `open_failed` | false | SQLite refused the file and the retry failed too |
  | `open_failed_recovered` | **true** | The file was unusable, was moved aside to `quarantinedPath` (never deleted), and a fresh store opened; readable rows were salvaged into it |
  | `write_failed` | false | A write failed at runtime (full disk, revoked mount). The store degraded to in-memory for the rest of the process life and kept serving |
  | `held` | false | The engine came up without every plugin (one failed to import, failed the plugin shape check or was refused while it registered — see `plugins.refused` — or no store registered at all, or the plugin bootstrap threw), so the file at `path` was closed at startup **without being restored**: a row whose store cannot be extracted would fail `EXTRACTION_UNAVAILABLE`, which is terminal, and be deleted. This process queues in memory; the rows wait for a start whose plugins all load. The file's open host cooldowns stay in it as well and are not applied by this process. `pending`, `leased` and `parked` read 0 here (they count the in-memory store); the log line `[SCRAPE QUEUE] durable queue HELD, not restored (<why>): …` names how many rows were left in the file |

  Startup emits exactly one greppable line whenever the store is not durable:

  ```
  [SCRAPE QUEUE] queue store NOT durable: <reason> (<path>)
  ```

  **A pod that cannot attach its volume never reaches this code at all.** If a local-path claim cannot bind on the node the pod is scheduled to, the pod stays `Pending` and the container never starts — a scheduling signal visible in `kubectl describe pod`, not a `durable: false` reading.
- `handsOff`: `[{siteId, hosts, tier, handsOff, denied, policyVersion}]` — the hands-off policies the rulesets plugin registered (plugin contract 0.17.0, `registerHandsOffPolicy`): the hosts Claude and its tools never contact (`handsOff: true`), permanently denied hosts (`denied: true`; `siteId: null` for a host-only entry), each with its robots.txt AI-bar `tier` and the policy version. A policy covers each listed host and its subdomains; the engine refuses a policy on a subdomain that is less strict than its parent's, so a listed decision is never lifted below it. Reading it sends no request anywhere. `[]` when no plugin registered a policy (a plugin older than 0.17.0, a plugin that failed to load, or before the plugins load); `plugins` below tells those apart. It survives the degraded (500) response. A plugin is loaded whole or not at all: if the registry refuses any call it makes while it loads, none of its stores, policies or routes are kept, so the list is never partial. Once a plugin has loaded its registration is closed: a call made after its `register()` resolved throws and takes no effect, so no policy is ever applied after the stores it guards went live. The robots summary, pins and route samples stay in the registry, never on this endpoint.
- `plugins`: `{loaded: [{name, version}], refused: [{name, version}]}` — which plugins loaded at startup and which were refused (none of a refused plugin's registrations were kept). `refused` lists first the packages advertising the `scraper-ruleset` keyword that failed to import or are not a ScraperPlugin (named from their `package.json`), then the plugins the registry refused while they loaded. Names and versions only; why is in the pod log (`[PLUGIN LOADER] Failed to import candidate plugin …` / `[PLUGIN LOADER] Skipping …`, or `[PLUGIN BOOTSTRAP] Failed to register plugin …`). A refused plugin also holds the durable queue (`queueStore.reason: held`). Survives the degraded (500) response.
- `residentialEgress`: `{configured, proxy?}` — whether a residential egress proxy (`RESIDENTIAL_PROXY_URL`) is wired. `proxy` (its `scheme://host:port`) appears only under `RESIDENTIAL_EGRESS_HEALTH_DETAIL=true`, since this endpoint is unauthenticated; credentials are stripped at the source either way, so a `user:password@` proxy never appears here. `{configured: false}` ⇒ every store declaring `egress: 'residential'` is refused (see *Residential egress* under Environment Variables).

### GET /version
Get service version information for version management.

**Response:**
```json
{
  "name": "scraper",
  "version": "2.2.0",
  "status": "healthy"
}
```

### GET /mfc/cookie-allowlist
Get the list of allowed MFC cookie names for authenticated scraping.

### GET /catalog
One page of a store's newest-first catalog listing — the enumeration feed the crawler walks
(mode *recent*: the first pages for fresh ids; mode *backfill*: a saved page cursor, deeper in).
A store serves it when its ruleset plugin declares a `retrieval.byListing` axis
(`{ urlTemplate /* contains {page} */, pageStart?, maxPerPage?, order: 'newest' }`) and an
`extractListing()` parser (plugin-contract 0.6.0). The page is fetched through the store's declared
search transport (`http` / `impersonate` / `browser`) under the per-host challenge cooldown.

**Query:** `store=<siteId>` (required), `page=<n>` (positive integer; default = the store's `pageStart`, else 1)

**Response (200):**
```json
{
  "siteId": "orzgk",
  "page": 1,
  "url": "https://www.orzgk.com/wp-json/wc/store/v1/products?orderby=date&order=desc&per_page=100&page=1",
  "items": [{ "itemId": "68064530", "collectUrl": "https://www.orzgk.com/wp-json/wc/store/v1/products/68064530" }],
  "collectUrls": ["https://www.orzgk.com/wp-json/wc/store/v1/products/68064530"],
  "hasMore": true,
  "nextPage": 2,
  "count": 1
}
```
Each item carries the store's `itemId`, the page `url` when the plugin emitted one (untouched), and
`collectUrl` — the URL to ingest: the store's `byId` endpoint where declared, else the page link
absolutized against the listing url (http(s) only). `hasMore`/`nextPage` come from the plugin when
it reports them, else a non-empty page implies more with `nextPage = page + 1`.

**Errors:** `400` missing/blank `store` or a non-positive-integer `page` · `422 { error: "unsupported", siteId, reason }`
(unknown store, no `byListing` axis, or no `extractListing` parser) · `503 { error: "cooldown", siteId, host, remainingMs }`
with `Retry-After` while the listing host cools from a Cloudflare challenge · `502 { error: "catalog failed", siteId, reason }`
(challenge page — which also opens the host cooldown — fetch error, timeout, or parser throw).

#### GET /catalog?range=1 — the id-range axis

A store whose ids are SEQUENTIAL (`retrieval.byRange: true` plus a `byId.urlTemplate` — mfc's ~3.6M
numeric item ids) needs no listing to be enumerated: its id space *is* the listing. This axis
SYNTHESIZES a descending window of that space and never fetches or parses anything. It does honour
the challenge cooldown of the host its item urls point at: a window handed out while that host is
cooling would be enqueued in full, ledgered as done and walked past while every item fast-failed.

**Query:** `store=<siteId>` (required), `range=1` (required, exactly `1`), `from=<id>` (required,
positive integer — the highest id in the window), `count=<n>` (optional, default `50`, clamped to
`[1, 200]`). `range` and `page` are mutually exclusive; a `from` without `range` is ignored.

**Response (200):**
```json
{
  "siteId": "mfc",
  "from": 3630000,
  "items": [{ "itemId": "3630000", "collectUrl": "https://myfigurecollection.net/item/3630000" }],
  "collectUrls": ["https://myfigurecollection.net/item/3630000"],
  "hasMore": true,
  "nextFrom": 3629999,
  "count": 1
}
```
The window walks DOWN from `from` and stops at id `1` (`hasMore: false`, no `nextFrom`). Ids in the
window that do not exist at the store are EXPECTED: this surface never probes them, so a gap surfaces
later as the ingest fetch's own 404 — a miss in the ingest lane, not an error here.

**Errors:** `400` bad input (blank `store`, `range` other than `1`, `range` with `page`, missing or
non-positive-integer `from`, non-positive-integer `count`) · `422 { error: "unsupported", siteId, reason }`
(unknown store, no `byRange` axis, or no `byId` template — or one without an `{id}` placeholder — to
build item urls from) · `503 { error: "cooldown", siteId, host, remainingMs }` with `Retry-After` while the item host cools
from a Cloudflare challenge · `502 { error: "catalog failed", siteId, reason }`.

#### GET /catalog?seed= — the declared seed-list axis

A **seed list** is one page a store publishes anyway — a shelf, a "what's new" panel, a featured
rail — that its plugin DECLARES in `retrieval.seedLists` (plugin-contract 0.9.0):
`[{ id, url, cadence: 'weekly' | 'daily', note? }]`. This axis fetches ONE of them by name and hands
it to the ruleset's `extractSeedList(body, listId)` parser.

It is not a cheaper way into a store and not a second enumeration axis. The lane is EXACTLY the
listing axis's — the store's own declared search transport, its egress and session-prime
declarations, the same per-host challenge cooldown, the same challenge detection and the same
stored-cookie stale/fresh signals. What differs is only the size of the target: `byListing` walks a
whole catalogue page after page, while the set of seed lists is finite, written down in advance, and
therefore has a cost that is knowable before it runs. That is what makes the axis safe to point at a
store which has to be treated gently.

**Query:** `store=<siteId>` (required), `seed=<listId>` (required, non-blank — a seed list is
addressed by NAME; there is no default list). `seed`, `seeds`, `page` and `range` are mutually
exclusive.

**Response (200):**
```json
{
  "siteId": "examplestore",
  "listId": "new-arrivals",
  "url": "https://example.test/new",
  "items": [{ "itemId": "11", "collectUrl": "https://example.test/item/11" }],
  "collectUrls": ["https://example.test/item/11"],
  "hasMore": false,
  "count": 1
}
```
`hasMore` is ALWAYS `false` and there is never a `nextPage`: a seed list is one whole page by
construction, so there is nothing to walk. A parser that returns `hasMore: true` is ignored rather
than believed — the engine has no second page it could fetch. `collectUrl` follows the same rule as
the listing axis: the store's `byId` endpoint where declared, else the item's page link absolutized
against the declared list url.

**Errors:** `400` blank `seed`, or `seed` combined with `page`/`range`/`seeds` ·
`422 { error: "unsupported", siteId, reason }` (unknown store, the store declares no seed lists, no
list with that id, a malformed declared url, or no `extractSeedList` parser) ·
`503 { error: "cooldown", siteId, host, remainingMs }` with `Retry-After` ·
`502 { error: "catalog failed", siteId, reason }` (challenge page — which also opens the host
cooldown — fetch error, timeout, or parser throw).

#### GET /catalog?seeds=1 — seed-list discovery

Which lists a store declares, in DECLARED order. Pure: it reads the store's profile and fetches
nothing upstream. A poller has to learn WHICH lists exist before it can ask for one, and the
declaration is the only place that is recorded — an operator env var naming them would be a second
copy, free to diverge from the plugin.

**Query:** `store=<siteId>` (required), `seeds=1` (required, exactly `1`; exclusive with `seed`,
`page` and `range`).

**Response (200):**
```json
{
  "siteId": "examplestore",
  "seedLists": [
    { "id": "new-arrivals", "url": "https://example.test/new", "cadence": "daily", "note": "front shelf" },
    { "id": "staff-picks", "url": "https://example.test/picks", "cadence": "weekly" }
  ],
  "count": 2
}
```
The url is reported so a poller can see when TWO declared ids resolve to the SAME page — an authoring
slip that would otherwise cost a store one wholly redundant fetch per pass, on the axis whose whole
point is a cost knowable in advance. Fetching a list is still this axis's job, never the caller's.
Malformed entries in an untrusted declaration (no id, no url, a cadence outside the contract's two,
a repeated id) are dropped rather than reported as lists that would never yield anything. Two entries
sharing one url are BOTH reported here: collapsing them is the caller's call, since dropping one
engine-side would make that id unaddressable.

**Errors:** `400` `seeds` other than `1`, or combined with another axis ·
`422 { error: "unsupported", siteId, reason }` (unknown store, or it declares no seed lists) ·
`502 { error: "catalog failed", siteId, reason }`.

#### GET /catalog/rotating — rotating seed lists

The company lists (contract 0.16.0 `retrieval.rotatingSeedLists`), on their own path so an engine
that predates them answers 404 instead of serving a listing page. `?seeds=1` never lists them and
`?seed=` never fetches them.

**Query:** `store=<siteId>` (required); `list=<listId>` (optional — absent = discovery).

**Discovery (200):** `{ siteId, rotatingSeedLists: [{ id, url, group, order }], count }`, declared
order, nothing fetched; an entry whose `id` or `group` is outside `[A-Za-z0-9._-]` or is `__proto__` is
dropped. **Fetch (200):** the `?seed=` body plus `group`. **Errors:** `400` bad
input · `422` unsupported · `503` cooldown + `Retry-After` · `502 { error, siteId, reason, failure,
blocked?, upstreamStatus? }` — `failure` is `deterministic` (parser throw, store 4xx, challenge) or
`transient` (store 5xx, network, timeout); `blocked: true` for a challenge, 401, 403 or 429.

### Search query encoding (`retrieval.bySearch.queryEncoding`)
`{q}` is url-encoded into the store's `bySearch.urlTemplate` by `encodeSearchQuery`
(`src/driver/retrievalPlanner.ts`), which every search caller goes through (`/lookup` fan-out,
single-store search, record mode). The default is one `encodeURIComponent` — unchanged for every
store that declares nothing. A plugin that declares `queryEncoding` (plugin-contract 0.8.0) gets
these steps applied, in this order and no other:

| field | effect |
|---|---|
| `strip: string[]` | delete each listed substring from the RAW query, before any escaping (matched literally) |
| — | `encodeURIComponent(query)`, always |
| `reEncodePercentOf: string[]` | re-encode the `%` of each listed percent-escape (`%2f` → `%252f`), one pass, matched case-insensitively and emitted in the DECLARED spelling |
| `spaces: 'percent' \| 'plus'` | `plus` rewrites every `%20` to `+`; `percent` (the default) leaves it |
| `lowercase: boolean` | lowercase the finished segment |

This exists for storefronts that carry `{q}` in a PATH SEGMENT: there a singly-escaped `/` is read
as path structure, so the route does not match and the store answers HTTP 404 rather than a
zero-result page — indistinguishable, from the caller's side, from "this store has nothing". A
store on `https://example.test/Search-{q}/list-r1.html` declaring
`{ reEncodePercentOf: ['%2f'], spaces: 'plus', lowercase: true }` gets `"star origin 1/6"` as
`star+origin+1%252f6` instead of `star%20origin%201%2F6`. It matters wherever records resolve by a
scale-bearing identity, which makes a query carrying "1/6" that store's normal shape.

Which escapes a store re-encodes, which substrings it strips and whether it folds case are the
store's own business: they are declared in that store's (private) plugin profile. The engine holds
no store's rules — it replays the declaration it is handed, and applies one `encodeURIComponent`
when there is none.

### POST /reset-pool (Test Environment Only)
**This endpoint is only available in non-production environments.**

Manually reset the browser pool for testing or emergency situations.

**Security:**
- **Environment Protection**: Only registered in non-production environments
- **Authentication Required**: Must provide valid `x-admin-token` header
- **Async Operation**: Properly closes all browsers before resetting

**Request Headers:**
```
x-admin-token: <admin-token-value>
```

**Response (Success):**
```json
{
  "success": true,
  "message": "Browser pool reset successfully"
}
```

**Response (Unauthorized):**
```json
{
  "success": false,
  "message": "Forbidden"
}
```

**Features:**
- Clears all existing browser instances safely
- Recreates the browser pool
- Useful for manual browser pool management during testing
- Can be used to mitigate Cloudflare detection issues

**Use Cases:**
- Force browser pool refresh during testing
- Reset pool after detecting browser fingerprinting changes
- Emergency recovery from browser cache/session issues in test environments

### Sync Routes

### POST /sync/validate-cookies
Validate MFC session cookies before starting a sync operation.

### POST /sync/export-csv
Export user collection data from MFC as CSV.

### POST /sync/from-csv
Parse a CSV export and queue items for scraping.

### POST /sync/full
Full sync workflow: validates cookies, exports CSV, parses items, and queues them for scraping.

### GET /sync/status
Get the current status of the sync operation.

### GET /sync/queue-stats
Get detailed queue statistics for monitoring.

**Response:**
```json
{
  "success": true,
  "data": {
    "queues": { "hot": 10, "warm": 5, "cold": 100 },
    "total": 115,
    "processing": 1,
    "completed": 50,
    "failed": 2,
    "rateLimit": {
      "active": false,
      "currentDelayMs": 3000
    }
  }
}
```

### Session Management Endpoints

#### GET /sync/sessions
Get all active sessions with their status.

**Response:**
```json
{
  "success": true,
  "data": {
    "sessions": [
      {
        "sessionId": "abc12345...",
        "isPaused": true,
        "consecutiveFailures": 3,
        "failedMfcIds": ["123456", "789012"],
        "inCooldown": false,
        "cooldownRemainingMs": 0
      }
    ],
    "count": 1,
    "pausedCount": 1,
    "inCooldownCount": 0
  }
}
```

#### POST /sync/sessions/:sessionId/resume
Resume a paused session to continue processing.

**Response:**
```json
{
  "success": true,
  "message": "Session resumed, processing will continue"
}
```

#### POST /sync/sessions/:sessionId/cancel-failed
Cancel all failed items for a session (removes them from queue).

**Response:**
```json
{
  "success": true,
  "message": "Cancelled 3 failed items",
  "data": { "cancelledCount": 3 }
}
```

## Ingestion Initiator (interim discovery feeder)

`node dist/initiator/run.js` performs ONE bounded discovery pass and exits — recurrence is the
CronJob's schedule, stop is the CronJob's `suspend: true`. It is a thin HTTP client of this
service's own `GET /lookup?q=&mode=&stores=` (search) and `POST /ingest/scrape`; it imports
nothing from `src/driver/*`.

- **One lookup per term x store.** Each call carries a SINGLE siteId in `&stores=`. The engine
  bounds each store's search by `LOOKUP_STORE_TIMEOUT_MS` (15 s default), so a shared fan-out
  made the slowest store the whole term's latency: on 2026-09-07 09:00Z amiami hit that bound,
  the initiator's own `INITIATOR_REQUEST_TIMEOUT_MS` abort fired, and EVERY store reported
  `discovered=0` for the hour. Scoped per store, a slow or failing store costs only its own
  lookup. Only candidates for the store the call asked for are consumed.
- **Stores run in parallel, a store's terms run in sequence.** Store-major submission put every
  concurrent gate slot on the SAME store, so one hung store delayed every other store's first
  lookup by a whole request timeout. One term at a time per store keeps the in-flight set on
  distinct stores, and a term whose store has already filled `INITIATOR_MAX_URLS_PER_STORE` is
  skipped entirely — its results could only be discarded. (`0` = the discovery-only dry run:
  every term is still looked up.)
- **Retry once, on transient faults only.** An abort/timeout, a network error, an HTTP 5xx, a
  `429` or a `408` is retried ONE more time after `INITIATOR_LOOKUP_RETRY_DELAY_MS`. Any other
  **4xx is never retried** (the same request would be refused the same way), and neither is a 2xx
  body that will not parse. A store gets **one retry for the whole pass**, not one per term: a
  store already failing would otherwise double both the discovery budget and the wall clock. The
  retry is a normal request: same gate, same budget.
- Discovered URLs are deduped per store ACROSS terms and capped at `INITIATOR_MAX_URLS_PER_STORE`;
  each is POSTed to `/ingest/scrape`, which dedups by URL (re-running a pass is idempotent). The
  initiator prefers a candidate's engine-derived `collectUrl` over its page `url`. The POSTs are
  interleaved **round-robin across stores**, so a budget that runs out costs every store its Nth
  URL instead of erasing the tail of `INITIATOR_STORES` on every pass.
- Every request — lookups (retries included) and ingest POSTs — passes through ONE global gate
  (concurrency, total budget, spacing) over the single egress IP, and the whole pass is bounded by
  `INITIATOR_PASS_DEADLINE_MS` so an over-running pass cannot overlap the next CronJob tick.
- **Size the budget**: `stores x terms` lookups `+ stores` retries `+ stores x maxUrlsPerStore`
  ingests. Discovery spends the shared budget FIRST, so an under-sized budget silently drops
  discovered URLs; the pass logs an `[ERROR]` at start when `INITIATOR_MAX_REQUESTS` is below that
  figure, and another at the end naming how many URLs a spent budget dropped.
- Each lookup call logs one INFO line whose HEADER carries its identity —
  `[INITIATOR] lookup store=amiami term=lucy status=200 ms=812 candidates=12 kept=5` (`candidates`
  = what the store returned, `kept` = what the per-store cap let through) — and every retry,
  failure, or dropped ingest logs a WARN naming `store=` and `term=`. A terminal lookup failure
  also counts toward that store's `errors`, so a store whose lookups all failed is not reported as
  a healthy store with no matches. The run ends with an `[INITIATOR] pass complete` JSON summary
  plus a per-store line: discovered, enqueued, deduplicated, errors, skipped, lookupAttempts,
  lookupRetries, lookupFailures. The pass-level `lookupFailures` is the per-store sum.
- **Log shape**: every line is one JSON object in fc-shared's shape (service `ingest-initiator`): the
  `[INITIATOR]` prefix is the `tag` field, the text is `msg`, a summary's keys are the line's own
  fields in snake_case. The run opens with `job.start` and closes with ONE `job.end` carrying the
  pass's counts (`code=error` and `err` when the pass cannot run); every line carries the run's
  `trace_id`, and the lookups and enqueues carry its `traceparent` to in-cluster hosts only.

| Variable | Default | Meaning |
|---|---|---|
| `SCRAPER_SERVICE_URL` | `http://localhost:3050` | The scraper's HTTP surface (the only thing the initiator talks to) |
| `INITIATOR_STORES` | 7 proven-GO siteIds | csv of siteIds; explicitly empty = no work (kill switch) |
| `INITIATOR_TERMS` | `nendoroid` | csv of discovery terms; explicitly empty = no work |
| `INITIATOR_LOOKUP_MODE` | `listed` | `listed` (all, incl. sold-out) or `orderable` (in-stock only) |
| `INITIATOR_MAX_CONCURRENCY` | `2` | Global max in-flight requests across all stores |
| `INITIATOR_MAX_REQUESTS` | `60` | Global request budget (lookups + retries + ingest POSTs); size it as `stores x terms + stores + stores x maxUrlsPerStore`; `0` = kill switch |
| `INITIATOR_MAX_URLS_PER_STORE` | `5` | Max distinct URLs enqueued per store per run, across terms; `0` = discovery-only dry run |
| `INITIATOR_REQUEST_SPACING_MS` | `1000` | Minimum spacing between consecutive dispatches |
| `INITIATOR_REQUEST_TIMEOUT_MS` | `20000` | Per-request abort timeout — keep it ABOVE the engine's `LOOKUP_STORE_TIMEOUT_MS` (15 s) plus assembly, or the client abort always wins and the engine's bounded answer is never seen |
| `INITIATOR_LOOKUP_RETRY_DELAY_MS` | `5000` | Delay before the ONE retry a transiently-failed lookup gets; `0` = retry immediately |
| `INITIATOR_PASS_DEADLINE_MS` | `2700000` | Wall-clock ceiling on one pass (45 min); past it nothing further is dispatched; `0` = no deadline |

## Catalog Crawler (ingestion feeder)

`node dist/crawler/run.js` performs ONE bounded catalog-crawl pass and exits — recurrence is
the CronJob's schedule, stop is the CronJob's `suspend: true`. It is a thin HTTP client of this
service's own `GET /catalog?store=&page=` (a store's newest-first listing) and
`POST /ingest/scrape`; it imports nothing from `src/driver/*`.

- **recent** — from page 1 of the listing, up to `CRAWLER_RECENT_MAX_PAGES`: POST every new
  item's `collectUrl`, and stop at the first page that yields nothing new. A known item counts
  as new again once its ledger entry is older than `CRAWLER_REOBSERVE_AFTER_MS` (0 = never).
- **backfill** — resume the store's saved page cursor for up to `CRAWLER_BACKFILL_PAGES_PER_RUN`
  pages, new ids only. The cursor advances only when the page reported `hasMore: true` AND every
  new item on it was attempted (`nextPage` is ignored); a page cut short by the per-store cap, the
  global budget, or a 5xx from `/ingest/scrape` is re-fetched next run. A store named in
  `CRAWLER_PAGE_POOL` (QB-U24) fetches the same pages in a pooled order instead of cursor, cursor+1, ...:
  the L lowest UNVISITED pages at or above the cursor (L = `CRAWLER_PAGE_POOL_LOOKAHEAD`), picked by
  POOL-SELECT with lower pages favoured, never two adjacent pages in a row and no monotone run; page 1
  and the recent read stay first and sequential. The stop rules are unchanged (a cap or a stop ends the
  pass, a cut-short page is re-read, an end is confirmed only on a later run, a confirmed end issues no
  GET until its re-check is due). A page a cut-short pass finished above the cursor is kept as a visited
  mark in `recent.pagePool` (expiring after `CRAWLER_PAGE_POOL_VISITED_TTL_H`); after k new ids arrive on
  top (counted by the recent read, and carried in `recent.pagePool.drift` until a backfill saves, so a pass
  stopped before its backfill hands it on), the bottom ceil(k / page size) marks of a run sitting on an
  unvisited page are read again (one mark more when the pass had no recent read). Each pooled store's summary
  carries `pagePicks`, the pages requested in order; the pass logs its seed. Every page number the pool
  reads from the ledger (the marks, the cursor, the end candidate) must be an integer in [1, 100000]
  (`MAX_LEDGER_PAGE`, 20 x the deepest declared listing); one that is not is dropped with ONE WARN per
  store naming it (the cursor walks again from the top, the pool state is ignored, the candidate is cleared).
- **id-range backfill** — for the stores named in `CRAWLER_RANGE_STORES` only: walk the store's
  SEQUENTIAL id space downward through `GET /catalog?store=&range=1&from=&count=`, up to
  `CRAWLER_RANGE_IDS_PER_RUN` ids per run. See *Id-range backfill* below.
- **reobserve** — the RE-OBSERVATION lane: instead of the store's pages it walks the store's own
  LEDGER and re-drives the N oldest-observed ids whose last observation is older than
  `CRAWLER_REOBSERVE_MIN_AGE_H`, so an exhausted store keeps a live price/availability series
  instead of freezing on the day it was walked. See *Re-observation lane* below.
- **seed** (`CRAWLER_MODE=seed`) — an EXCLUSIVE pass that runs the seed phase and nothing else. See
  *Seed pass* below.
- `CRAWLER_MODE` names a SUBSET of the phases: one token, or a csv (`both,reobserve`). `both`
  (default) is recent+backfill. An UNRECOGNISED token is FATAL — the pass exits non-zero at config
  time with a message naming the token and the accepted grammar, because a typo that merely warned
  (`both,reobserv`) used to run discovery-only and leave the lane silently unarmed. An ABSENT or
  EMPTY value is never fatal: it means `both`, so a blank env var cannot fail the CronJob every hour.
  Duplicates and whitespace are normalised. `seed` stays exclusive — named alongside another phase
  it is dropped with a WARN (every token there is one we recognise; the operator asked for two things
  that cannot both happen), because its whole justification is a knowable, bounded cost.
- `both` runs recent for every store, THEN backfill, THEN the id-range walk, and — when the mode
  names it — the re-observation lane LAST, so discovery's claim on the global request budget is
  exactly what it was before that lane existed. Stores run in parallel under one
  global request gate (concurrency, total budget over catalog GETs + ingest POSTs, spacing);
  pages within a store are sequential; the ledger is saved after every page.
- Per catalog page: `503 cooldown` → the store is skipped for this run (no state change);
  `422 unsupported` → error, that AXIS stopped (a config or coverage gap, not exhaustion — a
  `422` on the listing axis still leaves the id-range walk to run); any other non-2xx or a
  malformed body → error, store stopped, cursor untouched.
- Every store runs under an enqueue ceiling: its `CRAWLER_STORE_ENQUEUE_CAPS` entry when it has
  one, else the global `CRAWLER_MAX_ENQUEUE_PER_STORE`. The ceiling is reported per store as
  `capApplied`, and the overrides that actually applied are listed on the run summary as
  `enqueueCapOverrides`. An explicit per-store cap of `0` pulls that store OUT of the run (no
  requests, its ledger is not even opened) — the lever for a store that has to rest, such as a
  Cloudflare-gated one that stalls above ~15 items/hour. A GLOBAL `0` keeps its other meaning:
  a discovery-only dry run for every unnamed store (pages fetched, nothing POSTed).
- The run ends with a `[CRAWLER] pass complete` JSON summary (per store: pagesFetched,
  discovered, known, enqueued, deduplicated, reobserved, reobserveLanded, reobserveSelected,
  reobserveSkipped, reobserveFailed, reobserveCapApplied, reobserveLaneSkipped, errors, skipped, backfillCursor,
  exhaustCandidate, exhausted, capApplied, rangeWalked, rangeCursor, rangeFrontier, rangeSkipped,
  seedLists, seedStopped; plus totals, requestsIssued, budgetExhausted, enqueueCapOverrides,
  reobserveCapOverrides, totalReobserved, totalReobserveLanded, totalRangeWalked, durationMs). A `seed` pass logs
  `[CRAWLER] seed pass complete` instead.
- **Log shape**: as the initiator's (service `ingest-crawler`, the seed CronJob included): JSON lines,
  `tag` `CRAWLER`, ONE `job.end` with the pass's counts (mode, pagesFetched, discovered, enqueued,
  reobserved, errors, ...), the run's `trace_id` on every line and its `traceparent` on the calls to the
  scraper and the ingest server. A field longer than 1000 characters is cut (the pass summary's
  `stores` list can be); each store's own summary line carries its fields in full.
- A `CRAWLER_STORE_ENQUEUE_CAPS` entry or a `CRAWLER_RANGE_STORES` entry naming a store that is not
  in `CRAWLER_STORES` does nothing, and is WARNed about by siteId at the start of the run — a range
  store must be named in BOTH.

| Variable | Default | Meaning |
|---|---|---|
| `SCRAPER_SERVICE_URL` | `http://localhost:3050` | The scraper's HTTP surface (the only thing the crawler talks to) |
| `CRAWLER_MODE` | `both` | `recent`, `backfill`, `both` (recent then backfill), `reobserve` (the re-observation lane), or `seed` (the declared seed lists ONLY — exclusive). A csv names a subset: `both,reobserve`. An unrecognised token FAILS the pass by name; empty or unset means `both` |
| `CRAWLER_STORES` | `orzgk` | csv of siteIds; explicitly empty = no work (kill switch) |
| `CRAWLER_LEDGER_DIR` | `/var/lib/ingest-crawler` | Directory of per-store ledger files |
| `CRAWLER_RECENT_MAX_PAGES` | `3` | Max listing pages walked from page 1 per store per run |
| `CRAWLER_BACKFILL_PAGES_PER_RUN` | `5` | Max pages the backfill cursor advances per store per run |
| `CRAWLER_MAX_REQUESTS` | `100` | Global request budget (catalog GETs + ingest POSTs); `0` = kill switch |
| `CRAWLER_MAX_ENQUEUE_PER_STORE` | `50` | Max ingest POSTs per store per run; `0` = discovery-only dry run |
| `CRAWLER_STORE_ENQUEUE_CAPS` | *(none)* | csv of `siteId:cap` overriding the global cap for those stores (`anitoys:15,mfc:30`); an explicit `0` pulls the store out of the run. A malformed entry is ignored with a WARN naming it; the rest still apply |
| `CRAWLER_MAX_CONCURRENCY` | `2` | Global max in-flight requests across all stores |
| `CRAWLER_SEED_SPACING_MS` | `10000` | `seed` mode: min wait between ONE store's consecutive seed fetches (independent of the global spacing); `0` disables |
| `CRAWLER_REQUEST_SPACING_MS` | `1000` | Minimum spacing between consecutive dispatches |
| `CRAWLER_REQUEST_TIMEOUT_MS` | `45000` | Per-request abort timeout (keep above the engine's `CATALOG_STORE_TIMEOUT_MS`) |
| `CRAWLER_REOBSERVE_AFTER_MS` | `604800000` (7d) | Recent only: re-POST a known item once its entry is this old; `0` = never |
| `CRAWLER_EXHAUSTED_RECHECK_MS` | `604800000` (7d) | Re-check an exhausted store's last cursor after this long |
| `CRAWLER_RANGE_STORES` | *(none)* | csv of siteIds that walk their sequential id space; empty = no id-range walking at all |
| `CRAWLER_RANGE_IDS_PER_RUN` | `50` | Max ids walked per store per run (the window asked of `/catalog?range=1`); clamped to the engine's `200`-id ceiling with a WARN |
| `CRAWLER_RANGE_DESCENT_CAPS` | *(none)* | csv of `siteId:n` (`mfc:0`) lowering one store's DESCENT window below `CRAWLER_RANGE_IDS_PER_RUN`; a cap never raises it, and a store absent keeps it. `0` = no descent for that store: no window GET, no POST, its `range.cursor`, `range.frontier` and `range.seed` untouched (`rangeSkipped: "descent-cap"`), while the re-anchor, both gap sweeps and the lists step run as before. A malformed entry is ignored with a WARN naming it; an entry naming a store that is not id-range walked is ignored with a WARN |
| `CRAWLER_RANGE_FRONTIER_<SITEID>` | *(none)* | Seed frontier for a store whose ledger has no numeric itemId yet; CHANGING it later re-seeds the walk from the new top. `<SITEID>` = the siteId uppercased with every non-alphanumeric character replaced by `_` |
| `CRAWLER_RANGE_REANCHOR_H` | `24` | How often the frontier is moved up to the newest id the ledger has seen (never one the gap sweep wrote), recording the band it skipped as a KNOWN GAP. `0` = every run |
| `CRAWLER_RANGE_REANCHOR_MAX_DELTA` | `50000` | The widest move one re-anchor may make. A wider one is refused with a WARN naming this knob and reported as `rangeReanchorRefused`, and it is tried again every run until the ledger or the knob changes. Raise it for a frontier frozen a long time. `0` refuses every move |
| `CRAWLER_RANGE_GAP_BUDGET` | `0` | Gap sweep: ids one store may sweep per run (and therefore its POST ceiling), SEPARATE from the discovery cap. `0` = the sweep is OFF |
| `CRAWLER_RANGE_GAPS` | *(none)* | csv of operator-declared bands, `siteId:lowId-highId` or `siteId:id` (one id is a band of width 1), adopted into the store's ledger once. A band reaching above the store's frontier is refused with a WARN |
| `CRAWLER_RANGE_GAP_DRY_RUN` | `false` | Print the open bands and their widths and sweep nothing. `--dry-run` / `CRAWLER_DRY_RUN` arm this lane AND the re-observation lane |
| `CRAWLER_LISTS_DRAIN_CAPS` | *(none)* | Company lists: csv of `siteId:cap` — the per-pass drain budget, and the switch: a store absent or at `0` runs no lists step at all. Only id-range stores (`CRAWLER_RANGE_STORES`). The drain also spends the global `CRAWLER_MAX_REQUESTS` ahead of the older gaps, the descent and re-observation: raise that by the drain cap when arming |
| `CRAWLER_LISTS_WINDOW_UTC` | *(none = no list fetched)* | Company lists: `HH:MM-HH:MM` UTC window (may wrap midnight) in which ONE group may be fetched per pass. Malformed or zero-width = off, with a WARN. The backlog drains outside it |
| `CRAWLER_LISTS_INTERVAL_H` | `160` | Company lists: a group is fetched at most once per this many hours. In-window passes per day × interval days should cover the group count (7 × 6.67 ≈ 46 < 54 for mfc); below that the least-recently-polled rotation stretches the cycle to groups ÷ passes per day days |
| `CRAWLER_LISTS_SPACING_MS` | `10000` | Company lists: wait between two lists of one group; never below `10000` (raised with a WARN) |
| `CRAWLER_PAGE_POOL` | *(none)* | Backfill page pool (QB-U24): `all`, or a csv of siteIds, whose backfill pass fetches its pages in a POOL-SELECT order (see **backfill** above). Empty or `off` = every store walks its cursor exactly as before. A malformed entry, or `all` / `off` inside a list, is ignored with a WARN; a store not crawled is ignored with a WARN |
| `CRAWLER_PAGE_POOL_LOOKAHEAD` | `CRAWLER_BACKFILL_PAGES_PER_RUN` | Backfill page pool: how many of the lowest unvisited pages one pass shuffles and fetches. Never larger than `CRAWLER_BACKFILL_PAGES_PER_RUN` (lowered with a WARN): wider shuffles lose coverage under listing drift |
| `CRAWLER_PAGE_POOL_VISITED_TTL_H` | `72` | Backfill page pool: hours a visited mark above the cursor is trusted |
| `CRAWLER_LIST_TURN` | *(none)* | List turn: csv of `siteId:fixedPages:sweepPages` (`sentai:0:1,solaris:1:2`; at most 3 fixed and 10 sweep pages). In place of the recent and backfill phases, each pass reads pages 1 to `fixedPages`, then the next `sweepPages` of a sweep over the whole list. Never more than that many list pages, nor more posts than the store's enqueue cap, in one UTC clock hour. A page that fails is asked for again on the next pass; a sweep page that fails 3 times in a row ends the sweep as `incomplete`, and so does a sweep older than 14 days. Each page that ended two sweeps in a row as incomplete is skipped once by the next sweep that reaches it, with no request (`listTurn.skipped` in the store summary names it), and the sweep reads on; the sweep after that asks for it again. The counts are kept per page, for up to 20 pages. A sweep that skipped a page ends as `incomplete` and names the pages, so `end` and `ceiling` always mean every page was read. A short or empty page ends the sweep only when the page after it is short or empty too, or (short, not empty) when the last sweep ended, confirmed, at that same page; page 100 ends it as the end when short and as the `ceiling` when full. Known products are not read again. New ones are posted; the sweep stays on a page until its new products were tried, for at most 24 passes. A product whose post failed (a 5xx or no answer) in 24 passes is remembered, up to 200 (the oldest is dropped): it no longer holds its page, is tried once a sweep after the page's other new products, and is forgotten once a post succeeds. While the store refuses record reads, or `/health/detailed` cannot say, they are held instead (the list moves on), and the store summary's `listTurn` gives the count and since when. A hold ends after a clean record read, or 48 hours after the store's last stop closed. Before naming a store, arm the retry driver's denial gate and re-check for it: they send the read that ends a hold. The scraper forgets a stop that has ended when it restarts, so new products then go out until the store refuses again. A plain 403 opens no stop, so a store that refuses that way is never held. To undo: set the store's enqueue cap to 0 before removing it here or rolling the image back, or the old crawl re-reads every known product. A malformed entry, a store not in `CRAWLER_STORES`, a name such as `constructor`, or a store that is also id-range walked or has a re-observe cap stops the run before any request |
| `CRAWLER_HEALTH_TIMEOUT_MS` | `10000` | List turn: how long a pass waits for our scraper's `/health/detailed` before it holds new products as unknown. Never below `1000` (raised with a WARN) |
| `CRAWLER_LISTS_ALTERNATE` | *(none)* | Company lists: csv of siteIds whose passes that START inside `CRAWLER_LISTS_WINDOW_UTC` fetch EITHER the Latest Additions tap OR one company group, never both; each window opens with a lists pass (7 in-window passes = L T L T L T L, 4 groups a night). An entry `siteId:lists:tap` sets the ratio (`mfc:2:1` = L L T L L T L, 5 groups a night); a malformed ratio alternates 1:1 with a WARN. Only a store with a lists step (`CRAWLER_LISTS_DRAIN_CAPS`) and a mode running recent and backfill; any other name is ignored with a WARN. Empty = today's pass |
| `CRAWLER_REOBSERVE_MIN_AGE_H` | `12` | Re-observation lane: an id is eligible once its last observation is this many hours old. The SAME value is the backoff window for an id whose last re-observation was refused, so `0` means both "age is no bar" and "no backoff at all" — a refused id is retried on the very next run |
| `CRAWLER_MAX_REOBSERVE_PER_STORE` | `0` | Re-observation lane: global per-store ceiling on re-observations per run. `0` = the lane is OFF unless a store opts in below |
| `CRAWLER_STORE_REOBSERVE_CAPS` | *(none)* | csv of `siteId:cap` (`goodsmileus:50,bbts:20`) — the lane's per-store budget, SEPARATE from `CRAWLER_STORE_ENQUEUE_CAPS`, so neither lane starves the other. A malformed entry is ignored with a WARN; the rest still apply |
| `CRAWLER_REOBSERVE_DRY_RUN` | `false` | Print the re-observation selection and enqueue nothing. `--dry-run` on the command line does the same; `CRAWLER_DRY_RUN` is an accepted alias that WARNs it covers the OPT-IN lanes only (this one and the gap sweep), never discovery |

**Ledger** — one file per store, `<CRAWLER_LEDGER_DIR>/<siteId>.json`, written as
`<siteId>.json.tmp-<pid>` and renamed into place (a crash never leaves a torn file):

```json
{
  "version": 1,
  "siteId": "orzgk",
  "enqueued": { "<itemId>": { "at": "2026-09-06T12:00:00.000Z", "collectUrl": "https://...",
                              "reobserveFailedAt": "...", "reobserveFailures": 1,
                              "via": "tap", "lastVia": "reobserve" } },
  "backfill": {
    "cursor": 12,
    "exhaustCandidateCursor": 12, "exhaustCandidateAt": "...",
    "exhaustedAt": "...",
    "updatedAt": "..."
  },
  "recent": { "lastRunAt": "...", "lastNewCount": 3 },
  "range": { "cursor": 3629950, "frontier": 3630000, "seed": 3630000, "updatedAt": "..." },
  "updatedAt": "..."
}
```

`range` is OPTIONAL: a ledger written before the axis existed, or for a store that never walks one,
simply has no `range` and is neither corrupt nor migrated (the file stays `version: 1`). A `range`
that IS present must be well formed — a malformed cursor or frontier is **corrupt**, never a silent
reset that would re-walk the whole id space nor a non-number reported as one.

`via` names the source whose accepted POST CREATED the entry: `tap` (the recent listing of a store
in `CRAWLER_RANGE_STORES`; for mfc that listing IS the Latest Additions tap), `recent` (any other
store's recent listing), `backfill`, `descent` (the id-range walk), `gap`, `lists` or `seed`;
`reobserve` only ever appears as a `lastVia`, and `target` is reserved. FIRST WRITER WINS: a later
write to the same id (a recent re-observation, the re-observation lane) keeps `via`, or keeps it
absent on an entry written before the field existed, and records itself as `lastVia`. Both are
optional and the file stays `version: 1`. Entries are not validated on load, so any build loads and
saves back a value it does not know untouched (an older build's recent re-observation still rebuilds
the entry whole and drops both).

A missing file is a fresh ledger. Unparseable JSON, a wrong `version`, a wrong `siteId`, or a
malformed section is **corrupt**: the store is refused for the run (counted as an error) and the
file is never overwritten — inspect or delete it by hand.

**Exhaustion rule** — end-of-catalog is confirmed, never inferred from one page. The engine's
upstream fetch is status-blind (a Shopify page-cap `400` or a transient `5xx` parses as an empty
listing), so a page with `hasMore: false` or zero items only records an exhaustion *candidate*
at that cursor (`exhaustCandidateCursor`/`exhaustCandidateAt`) and ends the run without
advancing. Only when the NEXT run sees the SAME cursor empty again is the store marked
`exhaustedAt` (the cursor is kept); items reappearing clear the candidate. A last page that was
CUT SHORT (per-store cap, global budget, or a 5xx from `/ingest/scrape`) is neither a candidate
nor a confirmation: its unattempted items say nothing about the end of the catalog, so the
accepted marks are saved, the cursor and any existing candidate/exhausted marks are left as they
were, and the same page is re-fetched next run. An exhausted store makes no backfill requests
until `CRAWLER_EXHAUSTED_RECHECK_MS` has elapsed, then re-checks its last cursor: still empty
re-stamps `exhaustedAt`, items resume the backfill (a re-check cut short keeps the stale
`exhaustedAt`, so the store stays due and drains a cap's worth per run until fully seen).

**Id-range backfill** — a store whose ids are sequential (`retrieval.byRange` + `byId`) can be
collected continuously without any listing at all: the id space *is* the listing. Only the stores
named in `CRAWLER_RANGE_STORES` walk it, so the crawler never spends a request discovering that a
store has no such axis; the walk runs LAST (after every store's recent and listing-backfill passes),
because the newest ids always outrank the deep id space for the run's budget.

- **Frontier** — the highest itemId in the store's ledger that reads as a positive integer (never
  one the gap sweep wrote), else the operator's `CRAWLER_RANGE_FRONTIER_<SITEID>` seed. With neither, the walk is skipped with a WARN
  (it is never started from a guess). The seed in force is recorded in the ledger as `range.seed`.
- **Re-seeding** — the walk only ever descends, so a seed set too high or too low is not something it
  corrects on its own. CHANGING `CRAWLER_RANGE_FRONTIER_<SITEID>` restarts the walk from the new top,
  with a WARN: it is the operator's lever, and it needs no PVC surgery. Ids already in the ledger are
  skipped without a POST, so re-entering a band already walked costs windows, not fetches. Ids minted
  ABOVE the frontier are a different problem, and the RE-ANCHOR below is what answers it — re-seeding
  by hand is no longer the only lever.
- **Window** — one `GET /catalog?store=&range=1&from=<cursor>&count=<CRAWLER_RANGE_IDS_PER_RUN>` per
  store per run. The engine synthesizes the `{ itemId, collectUrl }` pairs from the store's `byId`
  template, so every id flows through exactly the same ledger dedup, enqueue cap and global request
  budget as a listing item — the ledger semantics are untouched, only the source of the ids differs.
  Ids already in the ledger are skipped without a POST but still consume the walk, so they are never
  looked at twice. The window must BE the descending run that was asked for (`from`, `from-1`, …); a
  SHORTER one is fine (the engine clamps at 200 ids, and the walk bottoms out at id 1), but a
  reordered, gapped or short-of-the-top one is refused as a malformed body — counted as an error,
  nothing POSTed, cursor untouched — because the cursor moves by position within the window.
- **Cursor** — `range.cursor` in the ledger is the next id to walk, and it moves DOWN only by the
  number of ids actually HANDLED (POSTed, skipped as known, or deterministically 4xx-rejected). An id
  the per-store cap, the global budget or a 5xx from `/ingest/scrape` cut off is left above the
  cursor and picked up next run: nothing is stranded, and nothing is ever re-walked. The walk ends at
  id 1, leaving `cursor: 0`; further runs make no request. A window `/ingest/scrape` rejected
  ENTIRELY (4xx for every id — typically no ruleset matches the store's `byId` url, an engine/ruleset
  skew) leaves the cursor exactly where it was, with a WARN and `rangeSkipped: "window-rejected"`:
  that band would otherwise be spent collecting nothing and is never walked again. A window that also
  held ids already in the ledger is not refused entirely: the cursor moves past it, and each refused
  id keeps its own row in the fetch-failure ledger.
- **Durability** — the listing phases save the ledger after every page; the id-range walk saves once
  per WINDOW (its ids are one bounded batch). A pod killed mid-window (`activeDeadlineSeconds`, OOM,
  eviction) therefore re-walks that window on the next run: the POSTs it already made are coalesced
  by the ingest queue's own dedup, and no id is lost or skipped.
- **Misses** — an id in the window that does not exist at the store is EXPECTED and is not an error
  here: `/catalog?range=1` never probes it, so the gap surfaces downstream as the ingest fetch's own
  404, recorded in the ingest lane. The crawler counts `rangeWalked` (ids walked), not hits.
- A `422` on the LISTING axis (`no byListing` — mfc today) stops the listing walk only; the id-range
  walk still runs. A cooldown, an exhausted budget, a sick scraper or a ledger failure stops every
  axis, because they are properties of the host or the run, not of one axis.
- **Budget** — the walk runs LAST and shares both the store's enqueue cap and the global
  `CRAWLER_MAX_REQUESTS`, so a store whose listing already spent its cap, or a run whose budget is
  already gone, does not walk at all. Size them for it: `CRAWLER_MAX_REQUESTS` must cover the listing
  phases plus, per range store, one window GET and up to `CRAWLER_RANGE_IDS_PER_RUN` POSTs, and the
  store's cap must have that much headroom left. When it does not, `rangeSkipped` on the store
  summary says which — `descent-cap`, `cap`, `budget`, `no-frontier`, `floor`, `cooldown`, `unsupported`, `failed`,
  `window-malformed`, `window-rejected`, `store-stopped`, `not-run`, `not-configured` — and it is `null` on a run that
  actually asked for a window. The window GET itself is synthesized (no upstream fetch) but is still
  charged one slot of the global budget and one spacing interval.
- **Throughput** — one window per run, at most `CRAWLER_RANGE_IDS_PER_RUN` (ceiling 200) ids. On an
  hourly CronJob that is at most 4,800 ids/day, so an id space the size of mfc's ~3.6M takes ~756
  days to walk once at the ceiling — and ~8 years at the `50`/run default. Size the knobs (and the
  expectations) accordingly: this axis is a slow continuous backfill, not a bulk import.

**Frontier re-anchor and known-gap sweep** — the descent above starts at a frontier and walks DOWN,
so every id the store mints AFTERWARDS sits above everything that walk will ever reach. The only thing
watching that end of the id space is the recent phase's Latest Additions tap: for mfc that is ONE page
with no pager, which sees whatever turned over since the last run and nothing else. Anything the store
adds faster than that page turns over is invisible, and the descent never climbs back up to it. Two
mechanisms close the hole, and NEITHER touches the descent's cursor.

- **Re-anchor** — once per `CRAWLER_RANGE_REANCHOR_H` (default 24 h; `0` = every run) the frontier is
  moved up to the highest numeric id the store's LEDGER holds that the gap sweep did NOT write. Above
  the frontier that is what a listing (the tap) has shown us: every id the sweep writes carries
  `sweptFrom` (the origin of its band), because it came from a synthesized byId window and
  `/ingest/scrape` accepts such a url whether or not the item exists. The band between the old
  frontier and the new one is recorded as a KNOWN GAP. It costs no request (it reads the ledger the
  pass already loaded) and it is persisted on its own, so it still happens on a run whose descent does
  nothing at all. The run summary reports `rangeReanchoredTo`: the id the frontier MOVED to this run,
  `null` when it did not move. A move wider than `CRAWLER_RANGE_REANCHOR_MAX_DELTA` is refused with a
  WARN and reported as `rangeReanchorRefused`. A store that has never walked has no frontier to move;
  the descent seeds one instead.
- **Known-gap bands** — `range.gaps` in the ledger, beside the cursor: `{ from, to, next, origin,
  createdAt, updatedAt?, closedAt? }`, where `next` is the LOW-water mark the sweep has reached and
  `origin` is `reanchor` or `operator`. Operators declare bands of their own with `CRAWLER_RANGE_GAPS`
  (`mfc:3700000-3700400,mfc:123456` — a single id is a band of width 1); each is adopted ONCE, matched
  on its endpoints against every band the store has, open or closed, so a declaration left in the
  manifest after its band was filled does not re-open it every run. Closed bands are kept as the
  record that the band was filled. A declaration naming a store that is not id-range walked is WARNed
  and adopted nowhere. A declared band must lie at or below the store's frontier (checked after this
  run's re-anchor): above it the re-anchor records bands from ids a listing has shown us, and a
  declared band there is refused with a WARN on every run that finds it above the frontier. A store
  with no frontier yet adopts nothing until its walk has one.
- **Sweep** — `CRAWLER_RANGE_GAP_BUDGET` ids per store per run (default `0` = OFF), `reanchor` bands
  before `operator` bands (the company lists run between the two tiers), oldest band first within each,
  walking each band ASCENDING from its `next`. The window is the SAME
  `GET /catalog?range=1&from=&count=` the descent uses — the sweep introduces no new URL shape, so
  nothing new to check against a store's robots.txt — and is then REVERSED before enqueueing: the
  engine serves a descending run, while a band is swept upward, and the cursor may only advance over a
  prefix of what was actually handled. For the same reason the window must be EXACTLY the run that was
  asked for, full length included: a short one (which the descent tolerates, since it may bottom out
  at id 1) would leave the band's lowest ids out of the slice entirely. `next` advances by the ids
  handled and the band is stamped `closedAt` once it passes `to`; a window `/ingest/scrape` refused
  ENTIRELY leaves `next` exactly where it was, exactly as the descent leaves its cursor, and reports
  `gapSkipped: "window-rejected"`. A window that also held ids already in the ledger advances past
  its refused ids, each of which keeps its own row in the fetch-failure ledger: a re-anchor band is
  mostly known ids by construction, and holding its cursor would re-drive the same refusal every run.
- **Budget** — the sweep's budget is its OWN, so a discovery cap already spent by the descent cannot
  starve it and it cannot breach that cap in return. Ids already in the ledger consume the run's
  allowance even though they cost no request: without that, a band the tap had largely covered would
  spend the whole run's GLOBAL budget on window GETs discovering as much. Raise
  `CRAWLER_MAX_REQUESTS` by roughly the sweep's budget plus its window GETs when arming it, or the
  sweep starves behind discovery and says so as `gapSkipped: "budget"`.
- **Reporting** — `gapIdsSwept` (ids the band cursor MOVED over — a window the store refused entirely
  moves nothing and is counted in `errors`, not here), `gapEnqueued` (POSTs the sweep landed, kept OUT
  of `enqueued` because `enqueued` is what `capApplied` bounds), `gapBandsOpen` and `gapIdsRemaining`
  (the backlog, read off the ledger and reported even on a store whose sweep is switched off),
  `gapBudgetApplied` (the budget it actually ran under, 0 when it could not sweep) and `gapSkipped`
  — `not-configured`, `not-run`, `no-gap`, `dry-run`, `store-stopped`, `budget`, `cooldown`,
  `unsupported`, `failed`, `window-malformed`, `window-rejected` — `null` on a run that actually swept. Run level:
  `totalGapIdsSwept` and `totalGapEnqueued`.
- **Dry run** — `CRAWLER_RANGE_GAP_DRY_RUN=1` (or `--dry-run`) logs each store's open bands, their
  widths and what is left of each, and makes no request at all: `gapSkipped: "dry-run"`.
- **Arming it** — set the budget to what the store's egress lane can actually drain per hour, not to
  the window ceiling. mfc rides the shared residential exit, so its sweep is a slow fill measured in
  weeks, not a bulk import.

**Company lists** (contract 0.16.0 `retrieval.rotatingSeedLists`; Ross 2026-09-22/25/26) — per-company
lists replace the archive descent. The step runs inside the id-range phase, in this order: recent gaps
(`reanchor` bands) → company lists → older gaps (`operator` bands) → descent. Each has its own budget;
a stop in one lane (cooldown, challenge, sick scraper) stops every lane below it.
- **Rotation** — per pass, inside `CRAWLER_LISTS_WINDOW_UTC` only: `GET /catalog/rotating?store=`
  (discovery, no store request), then ONE due group (never attempted, or last attempted at least
  `CRAWLER_LISTS_INTERVAL_H` ago): the one attempted longest ago, a never-attempted one first, `order`
  breaking ties. So with fewer slots per interval than groups the cycle stretches; no group starves.
  For mfc (54 companies, 7 in-window passes a night) a full cycle takes about 7.7 days; accepted as is.
  Every list of the group via `GET /catalog/rotating?store=&list=`, `CRAWLER_LISTS_SPACING_MS` apart.
  The seed pass (`?seeds=1`, `CRAWLER_MODE=seed`) never lists them.
- **Dedupe** — the group's ids are unioned; ids the ledger knows, and ids already in the backlog
  (another company's copy), are dropped; the rest join the backlog.
- **Drain** — up to `CRAWLER_LISTS_DRAIN_CAPS` backlog ids per pass, oldest first, POSTed with
  `priority: "COLD"`. For a store with the step on, the older gaps and the descent post COLD too; the
  tap, the recent gaps and re-observation post WARM. WARM dispatches before COLD and COLD is FIFO, so
  dispatch follows the lane order within a pass. Parked rows page in by priority, then age: a WARM id
  waits for at most one freed slot when the host's resident set is all COLD. Accepted as is:
  - across passes, an earlier pass's descent id dispatches before a later pass's list id (both COLD, FIFO);
  - re-observation stays WARM, so a re-observed id dispatches ahead of the company lists.
- **Failures** — an open attempt never re-asks a list that already answered. A deterministic failure
  (parser throw, store 4xx) spends the group's slot once every list has answered; a transient one
  (store 5xx, network, timeout) retries next pass, at most 3 times before the slot is spent. A BLOCKED
  answer (challenge, 401, 403, 429) is the store refusing us: it records a strike, stops the store for
  the pass and pauses list fetching until the end of that night's window (`pausedUntil`; delete it from
  the state file to resume early), so one refusal costs one night. The slot is spent (outcome `blocked`)
  only after 3 blocked passes running on the same group, so one refused list cannot freeze the rotation.
  A slot spent that way is remembered (`spentBlocked`): the group's next refusal spends it at once, and
  any pass booked as something other than `blocked` forgets it. Steady state for a company refused for
  good: 3 list requests and 3 nights of list fetching in its first cycle, then 1 request and 1 night per
  cycle. The backlog keeps draining while paused. A cooling host or a spent budget costs no slot.
  Declared ids and groups must pass the catalog route's safe-name rule (`[A-Za-z0-9._-]+`, never
  `__proto__`); the crawler skips any other entry.
- **State** — `<CRAWLER_LEDGER_DIR>/<siteId>.lists.json`: per group `lastAttemptAt` (the slot),
  `lastTriedAt`, `outcome`, `reason`, `seen` (distinct ids, an id on both lists once), `new`,
  `enqueued`, `strikes`, `retries`, `blockedStrikes`, `spentBlocked`, and for the open attempt `answered` (its lists)
  and `seenIds`; plus the backlog and `pausedUntil`. Its own file: the ledger loader drops
  sections it does not know, so an older engine would erase it, and the weekly seed Job also writes the
  ledger. An unparseable timestamp makes the file corrupt: refused, never overwritten.
- **Reporting** — `listsGroup`, `listsOutcome` (`ok`, `partial`, `failed`, `transient`, `blocked`,
  `interrupted`), `listsFetched`, `listsFailed`, `listsIdsSeen`, `listsIdsNew`, `listsEnqueued` (kept
  out of `enqueued`), `listsPending`, `listsDrainApplied`, `listsSkipped` (`not-configured`, `not-run`,
  `store-stopped`, `state-corrupt`, `state-failed`, `window-off`, `outside-window`, `paused`,
  `none-due`, `alternation-tap`, `unsupported`, `cooldown`, `budget`, `failed`; `null` when a group was fetched) and
  `listsDrainStopped`. Run level: `totalListsEnqueued`.
- **Alternation** (`CRAWLER_LISTS_ALTERNATE`; Ross MS 2026-10-04) — for a named store, the kind of a pass
  that starts inside the window is decided once, before the tap, from the lists state's `alternation`
  marker `{lastInWindowKind, windowStart, at}`: no marker, or one from another window, = a LISTS pass (so
  every window opens with lists, every night); otherwise the opposite of the last kind. A LISTS pass skips
  the store's recent and backfill phases (both read the Latest Additions listing) and rotates as above; if
  it issued no list GET (`none-due`, `paused`, `unsupported`, past the window) and the store is not stopped,
  it taps after the id-range phase instead (`fallback-tap`); a list GET that was issued, answered or not,
  costs the pass's tap. A TAP pass runs recent and backfill and asks for no group (`listsSkipped:
  "alternation-tap"`). Both drain the backlog. The marker records the INTENDED kind (`lists` after a
  fallback tap) and only the lists step's own save writes it, so a pass whose lists step did not run
  (store stopped first) repeats its kind next pass: a tap pass stopped on its tap costs that night a
  group. A pass that starts outside the window taps as today and never asks for a group, even if it
  reaches the lists step inside the window; the marker is untouched. A lists state that cannot be read at
  pass start turns alternation off for that pass (one WARN; today's pass). The marker is not validated on
  load: a build without this knob keeps it, and a malformed one counts as absent. Store summary:
  `alternation` = `off`, `outside-window`, `lists`, `tap` or `fallback-tap`.
- **Alternation ratio** (`CRAWLER_LISTS_ALTERNATE=mfc:2:1`; Ross MS-1 (c) 2026-10-07) — `lists` lists
  passes then `tap` tap passes, the cycle restarting at each window's first pass (a lists pass). A bare
  siteId is 1:1 and writes the marker exactly as above; any other ratio adds the marker's `step` (the
  1-based position of the last in-window pass in its cycle; a marker without one reads `lists` as step 1
  and `tap` as the first tap step, and a step past a shortened cycle wraps). Each side is an integer 1-24;
  anything else keeps the store at 1:1 with one WARN, and a repeated siteId keeps its first ratio. An
  in-window pass's summary adds `alternationRatio` (`2:1`) and `alternationStep` (1-based); no other
  summary line changes. A fallback tap keeps its step, so the cycle does not slip.
  A bare 1:1 store also reads a marker's `step`, so switching a store from a ratio back to a bare name
  mid-window can run two lists passes in a row once; a pass still never fetches both the tap and a list.
- **Pass-strategy record** (QB-U36; Ross MS-1 2026-10-07, to assess the 2:1 trial) — for a store in
  `CRAWLER_LISTS_ALTERNATE` (and only such a store: every other summary line is unchanged) each pass adds
  these fields to the store summary, logs them as ONE line `[CRAWLER] pass-strategy {json}` and appends that
  line to `<CRAWLER_LEDGER_DIR>/<siteId>.passes.ndjson`. The names are stable; a rename or a change of
  meaning bumps `strategyVersion` (now `1`). The record adds no request to any store.

  | Field | Meaning |
  |---|---|
  | `strategyVersion`, `siteId`, `at` | Record only: schema version, store, pass start (ISO-8601 UTC) |
  | `strategy` | The pass's `alternation`: `lists`, `tap`, `fallback-tap`, `outside-window` or `off` |
  | `strategyParams` | `{ratio, step}`: `alternationRatio` and `alternationStep`, both `null` outside the window or when off |
  | `listsCompanies` | `[{entryId}]`: the company (lists group) read this pass; `[]` when none |
  | `listsDomains` | The distinct domain ids of that group's lists (`[9, 1]` for an mfc company), from the list id's `-d<n>` |
  | `listsPerList` | `[{listId, domainId, status, ids}]` per list of the group: `ok`, `failed`, or `skipped` (not fetched this pass: answered on an earlier pass, or not reached after a stop or a cooldown); `ids` = distinct ids with a url it offered |
  | `idsDiscovered`, `idsNew`, `idsDup` | Distinct ids the tap's listing pages (recent and backfill) and the group's lists offered; of those, the ids neither the ledger, this run nor the lists backlog held; `idsDup = idsDiscovered - idsNew` |
  | `challenges` | Challenge pages the tap or a company list answered (`reason: "challenge page"`) |
  | `cooldowns` | The scraper's cooldown answers (503 with its `cooldown` envelope) to the tap or a company list |
  | `listsStepMs` | Wall time of the lists step (rotate + drain); `0` when it did not run |
  | `storePassMs` | Pass start to the end of the store's last discovery phase (the cross-store re-observe lane excluded) |
  | `hostClock` | The store host's entry of OUR scraper's `/health/detailed` hostClock block, read ONCE per pass at pass end: `{host, floorMs, clocked, minGapMs60m, underFloor60m, sends60m, catalogListing, listingFetchP99Ms60m}` (`catalogListing` = `sends60m.catalogListing`). The host is the one the store's ledger urls name. `null` when the read fails (one WARN), the block is malformed, or no entry matches |

  The ring keeps the last 30 days and at most 1 MiB (oldest lines dropped first, the newest always kept),
  written through a tmp file and a rename on the ledger volume, so the history outlives the Job's pod. A
  ring that cannot be read is left as found and the record lives in the log only (one WARN); lines that
  are not records (a torn write) are dropped on the next append (one WARN). Query a store's history with
  `jq -c '[.at, .strategy, .listsCompanies, .idsDiscovered, .idsNew, .idsDup, .challenges, .hostClock.underFloor60m]' mfc.passes.ndjson`.
- **Stop switch** — remove the store from `CRAWLER_LISTS_DRAIN_CAPS` (no fetch, no drain); unset
  `CRAWLER_LISTS_WINDOW_UTC` to stop fetching while the backlog drains. A crawler on this version
  against an older engine loses only the priority (the old `/ingest/scrape` reads `url` alone), so every
  lane lands WARM in FIFO order; an older engine answers `/catalog/rotating` 404 and nothing is fetched.

**Re-observation lane** (`CRAWLER_MODE` names `reobserve`, e.g. `both,reobserve`) — discovery asks a
store what EXISTS; this lane asks what the things we already know COST NOW. A store whose catalog is
fully walked ("exhausted") is not a finished store: without this lane its prices and stock stay frozen
at whatever was seen the day it was walked.

- **What it walks** — the store's own LEDGER, not its pages: no `/catalog` GET is made at all. For
  each store it takes the ids whose last observation (`enqueued[id].at`) is at least
  `CRAWLER_REOBSERVE_MIN_AGE_H` old, OLDEST FIRST, up to that store's cap, and re-POSTs the absolute
  item url the ledger already holds. That url is the store's byId url where the store declares that
  axis, and the listing parser's own item link where it does not — which is why a store with **no
  byId axis at all** (hobby-genki, bbts, gkloot, akimomo, anitoys) can be re-priced by this lane and
  by nothing else we have.
- **Its own budget** — `CRAWLER_STORE_REOBSERVE_CAPS` per store, else `CRAWLER_MAX_REOBSERVE_PER_STORE`
  (default `0`, so the lane is OFF until the fleet config names a store). It is SEPARATE from the
  discovery cap in both directions: a store whose discovery cap is spent still re-observes, and a
  store whose re-observe cap is spent still discovers. A gated store (residential / clean-headful)
  should carry a conservative cap — browser time is the fleet's scarcest resource, and every
  re-observation spends it.
- **Same pacing** — every POST goes through the same global request gate (concurrency, total request
  budget, dispatch spacing) as discovery, and the scraper's per-host floors, cooldowns and honesty
  gate downstream are untouched. The lane runs LAST, after every discovery phase.
- **Fairness** — stores take turns one id at a time (round-robin), oldest first within a store, so a
  global budget too small for every selection is split across stores rather than spent on the first.
  No id is driven twice in one run — an id discovery already POSTed is skipped here.
- **Ledger stamping** — a re-observation the scraper accepts stamps `at` with the new time, which
  sends that id to the back of the oldest-first queue; that is what makes the lane rotate through a
  catalog (250 known ids at a cap of 50 refresh every 5 runs). A deterministic refusal (4xx from
  `/ingest/scrape`) records `reobserveFailedAt` / `reobserveFailures` instead and leaves `at` alone —
  nothing was observed — and the id is then held back for one `CRAWLER_REOBSERVE_MIN_AGE_H` window so
  a permanently-broken url cannot sit at the head of the queue every run. A 5xx (our own scraper
  unwell) stops the store for the run and records nothing durable. Refusals also land in the fetch-
  failure ledger exactly as discovery's do. The ledger is saved ONCE per store at the end of the lane
  (the id-range axis's trade: a pod killed mid-lane re-drives those ids next run, and the queue
  coalesces the duplicates).
- **Counters, and whose number is whose** — per store: `reobserveSelected` (what the lane chose),
  **`reobserveLanded`** (POSTs the lane landed — the number a live acceptance should read),
  `reobserveFailed`, `reobserveSkipped` (too young, or inside a refusal backoff),
  `reobserveCapApplied` (the ceiling the lane ACTUALLY ran under — `0` for a store it could not touch,
  never the configured value) and `reobserveLaneSkipped` (why: `mode-off`, `not-configured`,
  `store-out`, `ledger`, `store-stopped`, or `null` when the lane took the store on);
  per run: `totalReobserveLanded`, `totalReobserved` and `reobserveCapOverrides`, plus a
  `[CRAWLER] reobserve selection` line per store and one `[CRAWLER] reobserve lane complete` line
  carrying the per-store split (its `landed` and `total` are the lane's own).
  Two fields are deliberately NOT the lane's: `enqueued` counts accepted DISCOVERY POSTs only, so it
  can never exceed `capApplied`, and a coalesced re-observation counts once in `reobserveLanded`
  rather than in `deduplicated`. `reobserved` counts BOTH mechanisms — the recent phase's
  `CRAWLER_REOBSERVE_AFTER_MS` window and this lane — which is what it has always meant.
- **What a landing does and does not prove** — `POST /ingest/scrape` answers 202 the moment the url is
  QUEUED; the store fetch happens later, in the scrape queue. So `reobserveLanded` counts accepted
  enqueues, not confirmed observations, and a store that challenges or 403s every url still reports
  landings while its real failures land in the fetch-failure ledger (the same semantics discovery has
  always had). The ledger stamp follows the enqueue for the same reason. Treat the spine side —
  `items_updated` moving for that store — as the acceptance test, not `reobserveLanded > 0` alone.
- **Dry run** — `CRAWLER_REOBSERVE_DRY_RUN=1` (or `--dry-run`) logs each store's selection and
  enqueues nothing, stamping no ledger. Use it before arming a gated store.
- **Interaction with an enqueue cap of `0`** — that pulls a store out of the WHOLE run, this lane
  included (its ledger is not even opened). The summary says so rather than implying a live lane:
  `reobserveCapApplied: 0` with `reobserveLaneSkipped: "store-out"`. To run re-observation without
  discovery, name only `reobserve` in `CRAWLER_MODE`.
- Not to be confused with `CRAWLER_REOBSERVE_AFTER_MS`, which is the RECENT phase's much older
  window: it re-POSTs a known item that happens to appear on listing pages 1..N. That path reaches
  only the first pages of a listing and nothing else; this lane reaches the whole ledger.

**Seed pass** (`CRAWLER_MODE=seed`) — a slow, bounded poll of the pages a store DECLARES, and the
only phase that runs in this mode.

- **What it does** — for each store in `CRAWLER_STORES`: one `GET /catalog?store=&seeds=1` to learn
  which seed lists the store declares, then one `GET /catalog?store=&seed=<listId>` per declared
  list, in DECLARED order, enqueuing the ids the ledger has never seen. No cursor, no paging, no id
  space: a seed list is one whole page by construction.
- **Why it is worth a pass of its own** — the cost is knowable before it runs. A store's declared
  set is finite, so one seed pass is `1 + <declared lists>` catalog GETs plus at most the store's
  enqueue cap in ingest POSTs. That is what makes it defensible against a store whose catalogue must
  not be walked, and it is exactly the property that would be lost by folding the phase into an
  unbounded walk — which is why `seed` is EXCLUSIVE. A `seed` pass runs no recent, backfill or
  id-range phase, and those modes run no seed phase.
- **Same machinery** — the same durable ledger for dedup (a shelf shows the same items for weeks;
  the ledger is what stops the poll from re-POSTing them), the same per-store enqueue cap, the same
  global `CRAWLER_MAX_REQUESTS`, and the same request gate for `CRAWLER_REQUEST_SPACING_MS` and
  concurrency.
- **The engine applies NO per-host floor on this lane** — and none on the listing lane either. A
  store's declared `rateLimit` (`baseDelayMs` and friends) governs the INGEST/record queue's
  dispatch, not a `/catalog` or `/lookup` fetch: those ride the plain body-returning transports with
  a timeout and the challenge cooldown, and nothing else. The crawler's own knobs are therefore the
  ONLY pacing the seed axis has, which is why it carries a floor of its own.
- **Per-store seed floor** — `CRAWLER_SEED_SPACING_MS` (default `10000`) is the minimum wait between
  one store's consecutive seed fetches, applied by the crawler and INDEPENDENT of the global
  `CRAWLER_REQUEST_SPACING_MS` (which spaces every dispatch across every store and axis). It is not
  applied before a store's first list, there being nothing yet to space from. `0` disables it. This
  is the operational floor for the axis: set it to what polling that store looks defensible at, and
  remember that the store's declared cadence is `weekly` or `daily`, never per-run.
- **Never re-observes** — a known id is skipped however old its ledger entry is, whatever
  `CRAWLER_REOBSERVE_AFTER_MS` says. Re-observation belongs to the recent phase; here it would turn a
  bounded poll into a periodic re-collection of a whole shelf.
- **One list once** — a list id repeated in a declaration is polled once, and so is a repeated URL:
  two ids resolving to the same page cost ONE fetch, the losing ids are credited on the polled list's
  stats as `alsoDeclaredAs`, and the authoring slip is WARNed by siteId. The ledger is saved after
  EVERY list, so a pass killed between two lists never re-POSTs what the first one enqueued.
- **Cap-aware** — once the store's enqueue ceiling is spent, the remaining lists are NOT fetched
  (`seedStopped: "cap"`). On an axis justified by a knowable cost, a fetch guaranteed to enqueue
  nothing is exactly the request not to make.
- **Stop on the first refusal** — a challenge, a cooldown or any 4xx on a list STOPS that store for
  the run and the remaining lists are left alone; `seedStopped` on the store summary says why
  (`cooldown`, `unsupported`, `failed`, `budget`, `cap`). Pushing on to the next list after a
  challenge is precisely what burns the egress IP's reputation for every other store sharing it. The
  reason is the REAL one: a `/ingest/scrape` 5xx or a thrown POST reports `failed`, and only a
  genuinely spent `CRAWLER_MAX_REQUESTS` reports `budget`.
- **KNOWN LIMIT: the seed lane is status-blind.** Like the listing lane, it rides the
  string-returning search transports, so the engine sees a body and never an HTTP status or a
  post-redirect final url. A store answering `404`, a page-cap `400` or a transient `5xx` with a body
  the ruleset parses to zero items is therefore indistinguishable here from a list that genuinely has
  nothing new — it reports as a clean, empty poll. (Cloudflare challenge bodies ARE detected and do
  stop the store; that check is on the body, not the status.) The record/ingest lane no longer has
  this blind spot, but giving it to the catalog lane would mean widening the injected `fetchSearch`
  seam to carry `{status, finalUrl}` on all three transports — a change to the shared lookup/catalog
  wiring, not to this axis — so it is recorded here rather than worked around. On a WEEKLY or DAILY
  cadence a silently empty list is a silence worth checking for by hand: watch `seedLists[].discovered`
  going to zero for a list that used to yield.
- **Reporting** — `seedLists` on the store summary carries `{ listId, discovered, known, enqueued }`
  per list, in the order they were polled: the numbers an operator reads to decide whether a list
  still earns its cadence. It is empty in every other mode.

## Testing

The scraper includes comprehensive test coverage with 26 test suites and containerized test execution.

### Test Coverage Overview

- **Total Test Suites**: 26 suites
- **Total Tests**: ~760 passing tests
- **Code Coverage**: enforced by `coverageThreshold` in `jest.config.cjs` (a drop fails the test run)
- **Testing Framework**: Jest 30 + TypeScript + Supertest 7 + testcontainers
- **Mocking Strategy**: Complete Puppeteer API mocking
- **Containerized Testing**: Docker-based test execution with coverage extraction

### Test Structure

```
src/__tests__/
├── unit/
│   ├── browserPool.test.ts                    # Browser pool management
│   ├── cacheConfig.test.ts                    # Cache TTL calculation
│   ├── cacheConfigExtended.test.ts            # Extended cache scenarios
│   ├── companyArtistExtraction.test.ts        # Company/artist extraction
│   ├── companyArtistExtractorExtended.test.ts # Extended extraction scenarios
│   ├── fieldAuditCollector.test.ts            # Field completeness auditing
│   ├── genericScraperExtended.test.ts         # Extended scraper scenarios
│   ├── mfcCookieRetry.test.ts                 # MFC cookie retry logic
│   ├── mfcCsvExporter.test.ts                 # CSV export logic
│   ├── mfcLabelRegistry.test.ts               # Label pattern matching
│   ├── mfcListsFetcher.test.ts                # MFC list fetching
│   ├── performance.test.ts                    # Performance benchmarks
│   ├── releaseExtraction.test.ts              # Release date/price extraction
│   ├── releaseExtractorExtended.test.ts       # Extended release extraction
│   ├── scrapeQueue.test.ts                    # Priority queue logic
│   ├── scrapeQueueExtended.test.ts            # Extended queue scenarios
│   ├── scrapeQueueProcessing.test.ts          # Queue processing logic
│   ├── security.test.ts                       # Security and auth tests
│   ├── sessionManager.test.ts                 # Session management
│   ├── stringComparison.test.ts               # String comparison utilities
│   ├── syncOrchestrator.test.ts               # Sync workflow orchestration
│   ├── syncOrchestratorExtended.test.ts       # Extended sync scenarios
│   ├── syncRoutes.test.ts                     # Sync route handlers
│   └── webhookClient.test.ts                  # HMAC webhook callbacks
├── integration/
│   ├── scraperRoutes.test.ts                  # Scraper API endpoint tests
│   ├── syncRoutes.test.ts                     # Sync API endpoint tests
│   ├── setup.ts                               # Test environment setup
│   └── inter-service/
│       └── backendCommunication.test.ts       # Cross-service communication
```

### Running Tests

```bash
# Install dependencies
npm install
node tools/patch-query-string.mjs   # after every install (decode-uri-component 0.5.1 is ESM-only)

# Run all tests
npm test

# Run with coverage report
npm run test:coverage

# Run in watch mode (development)
npm run test:watch

# Run CI tests (no watch)
npm run test:ci

# Run containerized tests with coverage extraction
./test-container-coverage.sh

# Run specific test suite
npx jest src/__tests__/unit/scrapeQueue.test.ts

# Run tests matching pattern
npx jest --testNamePattern="sync orchestrator"
```

### Test Configuration

**TypeScript Test Configuration (`tsconfig.test.json`):**
```json
{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "strict": false,
    "noImplicitAny": false,
    "strictNullChecks": false,
    "skipLibCheck": true,
    "types": ["jest", "node"]
  },
  "include": [
    "src/**/__tests__/**/*",
    "src/**/__mocks__/**/*"
  ]
}
```

**Jest Configuration (`jest.config.js`):**
```javascript
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: [
    '**/__tests__/**/*.test.ts',
    '**/?(*.)+(spec|test).ts'
  ],
  testPathIgnorePatterns: [
    '/node_modules/',
    '/__tests__/__mocks__/',
    '/__tests__/fixtures/',
    '/__tests__/setup.ts'
  ],
  transform: {
    '^.+\.ts$': ['ts-jest', {
      tsconfig: '<rootDir>/tsconfig.test.json',
      diagnostics: { warnOnly: true }
    }]
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/index.ts'
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov', 'html'],
  setupFilesAfterEnv: ['<rootDir>/src/__tests__/setup.ts'],
  testTimeout: 30000,
  maxWorkers: 4,

  moduleNameMapper: {
    '^puppeteer$': '<rootDir>/src/__tests__/__mocks__/puppeteer.ts'
  },

  clearMocks: true,
  resetMocks: true,
  restoreMocks: true,

  bail: false,
  verbose: true
};
```

### Performance Benchmarks

**Target Metrics:**
- Response Time: 3-5 seconds per scraping operation
- Concurrent Capacity: 10+ simultaneous requests
- Browser Pool Efficiency: <1 second pool operations
- Memory Management: Proper cleanup after each operation

### Containerized Testing

The service includes a containerized testing script that runs all tests in a Docker environment:

```bash
# Run tests in isolated Docker container
./test-container-coverage.sh
```

**Features:**
- Isolated test environment with all dependencies
- Automated coverage report extraction
- Cross-platform compatibility
- Automatic browser opening of coverage reports (when available)
- Test results exported to `./test-results/` directory

**Output:**
- Coverage reports: `./test-results/coverage/lcov-report/index.html`
- Test results: `./test-results/reports/`

### CI/CD Integration

```bash
# CI test command
NODE_ENV=test npm run test:ci

# Coverage reporting for CI
NODE_ENV=test npm run test:coverage

# Containerized testing (isolates dependencies)
./test-container-coverage.sh
```

### CI on forks (shift-left)

Development happens on personal forks; pull requests go to `FigureCollecting/*`.
CI on a fork follows one rule. The push gate (its four cases are documented in
a comment block) sits at the top of `build.yml`, `security-scan.yml` and
`codeql.yml`; the publishing workflows (`docker-publish.yml`,
`publish-plugin-contract.yml`, `release.yml`, `sbom-security-scan.yml`,
`scheduled-security-scan.yml`) carry an org-only gate.

- **Feature branches on your fork run the core CI on every push**: unit tests +
  build, dependency/container/npm-audit scans (the container scan builds the
  production image) and CodeQL, so problems surface before the PR is opened.
  `docker-publish.yml` does not run there (it only publishes), and Dependabot
  branches (`dependabot/**`) get their CI from their pull request instead.
- **Set a fork secret `NODE_AUTH_TOKEN`** (repo Settings > Secrets and variables >
  Actions) to a classic GitHub PAT with **only** the `read:packages` scope, so
  `npm ci` can read the private `@figurecollecting/*` packages. Without it the
  install falls back to the fork's `GITHUB_TOKEN` and fails with `npm error 403`.
  Upstream needs no such secret. The secret reaches your own pushes and PRs from
  branches of your fork, never a PR opened from someone else's fork.
- **`develop` and `main` on your fork are mirrors of upstream: pushes to them
  run no jobs.** The workflows still trigger, so each sync leaves grey
  `skipped` runs in the Actions tab; that is the gate working, not a failure.
  Manual `workflow_dispatch` runs (`security-scan.yml`; `docker-publish.yml`, which
  then builds with `push: false`) are not gated and still run there, and so do
  scheduled runs if you enable schedules on the fork.
  The gate compares branch names case-insensitively, so do not name a feature
  branch `Develop` or `MAIN`.
- **Publishing (GHCR images, the npm plugin-contract package, GitHub releases,
  image SBOM/attestations) happen only from the org**; those
  jobs and steps are skipped on forks.

### Testing Documentation

See `TESTING.md` for comprehensive testing documentation including:
- Complete test strategy and methodology
- Detailed coverage breakdown
- Performance benchmarking
- Mock data and fixtures
- Maintenance guidelines

## Development

### Environment Setup

**Configuration Files:**
- `.env.example` - Template showing all environment variables
- `.env` - Your local configuration (gitignored, never commit this!)

**Quick Start:**
```bash
# Copy example (optional - defaults work for most cases)
cp .env.example .env

# Scraper typically works with defaults - no secrets required!
```

See `.env.example` for all configuration options including:
- Server port configuration
- Puppeteer Chrome path (for CI/CD)
- Admin token (for /reset-pool endpoint)
- Debug logging settings

### Local Development

```bash
# Install dependencies
npm install
node tools/patch-query-string.mjs   # after every install (decode-uri-component 0.5.1 is ESM-only)

# Start development server (uses tsx for fast startup)
npm run dev

# Build for production
npm run build

# Start production server
npm start

# Run tests in development
npm run test:watch
```

### Build Output

The build process generates JavaScript files and source maps:
- `routes/` - Compiled route handlers
- `services/` - Compiled service modules
- `index.js` - Main application entry point
- Source maps (`.js.map`) for debugging compiled code

### Testing in Development

```bash
# Watch mode for continuous testing
npm run test:watch

# Test specific functionality
npx jest browserPool --watch

# Performance testing
npx jest performance.test.ts
```

## Deployment

### Docker

The service uses a multi-stage Dockerfile with an Ubuntu 26.04 base and a pinned, sha256-verified stable Google Chrome (157.0.8103.50):

```bash
# Development (with hot reload, port 3080)
docker build --target development -t scraper:dev .
docker run -p 3080:3080 -e PORT=3080 --shm-size=2gb scraper:dev

# Test environment (port 3070)
docker build --target test -t scraper:test .
docker run -p 3070:3070 -e PORT=3070 --shm-size=2gb scraper:test

# Production (default, port 3050)
docker build -t scraper:prod .
docker run -p 3050:3050 -e PORT=3050 --shm-size=2gb scraper:prod
```

**Available stages:**
- `base`: Ubuntu 26.04 with stable Google Chrome 157.0.8103.50 and Puppeteer dependencies
- `development`: Includes devDependencies and tsx for hot reload
- `test`: Test environment for CI/CD
- `builder`: Compiles TypeScript to JavaScript
- `production`: Optimized image with production dependencies only (default)

**Note**: `--shm-size=2gb` is required for Puppeteer to avoid memory issues with Chrome.

### Environment Variables

See `.env.example` for complete configuration template.

**Required:**
- `PORT`: Server port (prod: 3050, local dev: 3080, test: 3070, Coolify dev: 3090)
- `NODE_ENV`: Environment mode (development, test, production)

**Required in Docker/Production:**
- `BACKEND_URL`: Backend service URL for webhook callbacks during MFC sync
  - Docker prod: `http://backend:5050`
  - Docker Coolify dev: `http://backend:5090`
  - Local dev: `http://localhost:5080`
  - (Must be reachable from the scraper container; used by the webhook client to send sync progress to backend)

**Optional:**
- `PUPPETEER_EXECUTABLE_PATH`: Custom Chrome/Chromium executable path
  - Useful for CI/CD environments or custom browser installations
  - Example: `/usr/bin/chromium-browser`
- `ADMIN_TOKEN`: Authentication token for admin endpoints
  - Required for `/reset-pool` endpoint in non-production environments
  - Simple string token for basic protection
- `PLUGIN_DIR`: Directory scanned for ruleset plugin packages at boot
  - Default: the service's own `node_modules`
  - Use when plugins are injected at runtime (e.g. a mounted volume in a container) instead of being installed as dependencies
  - Example: `/plugins/node_modules`
  - An explicit `nodeModulesDir` option passed to the plugin bootstrap takes precedence
- `INGEST_BASE_URL`: Base URL of the fc-aggregation SpineIngest gRPC server (h2c/HTTP2)
  - Example: `http://fc-aggregation:50051`
  - When set AND a plugin ruleset matches an item's URL, the scrape queue takes the new ingest path: raw page fetch → plugin extraction → gRPC emit to the aggregation spine (no webhook leg on that path)
  - Unset (default): the new path is disabled and every item uses the legacy scrape+webhook path
- `INGEST_TIMEOUT_MS`: Per-call deadline in milliseconds for spine ingest RPCs
  - Default: `30000`
- `IMPIT_TIMEOUT_MS`: Per-request timeout (ms) for the impit browser-TLS transport
  - Applies to each impit GET independently — a session-gated store's homepage prime and the target fetch each get the full budget
  - Raise for slow session-gated stores (e.g. Ueeshop) whose prime/search can take 15–30 s
  - Unset/invalid → default; any value is clamped to `[5000, 120000]`
  - Default: `30000`
- `HTTP_FETCH_TIMEOUT_MS`: Abort ceiling (ms) for the plain-HTTP (`http`) transport — one signal bounds headers AND body
  - Serves the synchronous `/lookup`, `/catalog`, and `/resolve` callers as well as the ingest queue, so it stays tight by default
  - Raise for large listings (the orzgk 100-item catalog page takes ~15 s; ops set `30000`)
  - Unset/invalid → default; any value is clamped to `[5000, 120000]`
  - Default: `15000`
- `SCRAPE_QUEUE_DIR`: Directory holding the scrape queue's durable store (`scrape-queue.db`, a `node:sqlite` WAL file)
  - The queue was heap-only, so every restart dropped it. That is not a delay: the crawler advances its backfill cursor AFTER enqueueing, so a dropped item is a **coverage hole** nothing ever asks for again
  - What survives a restart: queued items with their attempt counts, items the dead process had in flight (via an expiring lease), and open per-host challenge cooldowns
  - What NEVER reaches disk: cookies. A cookie-bearing item is bound to a live user session and stays memory-only, by construction — the row has no column for one
  - **Unset** → the default below (a manifest that has not caught up should still try the standard mount). **Explicitly blank, or `off`/`none`/`false`/`0`** → durability is switched off deliberately, with no warning
  - Any failure → ONE greppable warning (`[SCRAPE QUEUE] queue store NOT durable: <reason> (<path>)`) and the engine runs in-memory exactly as it did before. Losing durability never blocks ingest and never crashes the process; `/health/detailed` names the `reason` (see **GET /health/detailed** above)
  - A file SQLite cannot open is **moved aside** with a timestamp suffix, never deleted, and a fresh store is opened; readable rows are salvaged out of the quarantined copy. The engine stays durable through this
  - A write that fails at runtime degrades the store to in-memory for the rest of the process and reports `write_failed`. Rows already on disk are not lost — the next start reconciles them. Only a **storage** fault does this (full disk, I/O error, the mount gone read-only); a constraint or statement fault is an engine bug, is reported once, and does **not** cost the process its durability
  - The queue holds **one row per dedup key**, enforced by a unique index. A row left `leased` by a process that died is CLAIMED by the next enqueue of that key rather than duplicated, so a hard kill cannot cause a second fetch inside the live lease or reset the item's attempt budget
  - Each row carries an optional work-class `lane` (`new`, `company` or `gap`; no lane counts as `other`) for the lane scheduler, kept through restore, lease, page-in and salvage. When one URL is enqueued twice, an unlabelled row adopts the incoming label, a labelled row keeps its own, and a HOT row is never relabelled. A lane this build does not know (written by a newer build) counts as `other` and is never overwritten (a salvage copy keeps it as text). The REST `POST /ingest/scrape` never sets a lane
  - Schema changes are recorded in a `schema_meta` table and each one is gated by a presence check, never by a number: an OLDER build opens an upgraded file as it is (the rows it writes have no lane), and the new build re-opening it changes nothing. A record is only ever raised, so after a rollback it still says what the file has had. `PRAGMA user_version` is only the writability probe, rewritten on every open
  - Default: `/var/lib/scraper`
- `SCRAPE_QUEUE_MAX_MB`: Hard ceiling on the queue file, in MiB (`PRAGMA max_page_count`)
  - The queue must never be the thing that fills the volume it lives on: a full volume takes the write-ahead log down with it, which is far worse than a refused write
  - Past the ceiling the store reports `write_failed`, degrades to in-memory for the rest of the process, and keeps serving. Rows already on disk are not lost — the next start reconciles them
  - The default is roughly a million rows at a few hundred bytes each, orders of magnitude beyond any depth this queue holds, and leaves the 1Gi PVC three quarters free
  - Unset/blank/invalid/zero/negative → the default, never "no ceiling" and never a ceiling of zero pages
  - Default: `256`
- `SCRAPE_QUEUE_LEASE_MS`: How long a dispatched item's lease is held before a restart treats it as abandoned
  - Bounds the worst case of a `kill -9` MID-navigation: nothing releases that lease but its own expiry. A PLANNED shutdown (SIGTERM) releases every lease, so this only governs hard kills
  - Unset/invalid → default
  - Default: `600000` (10 min)
- `SCRAPE_QUEUE_MAX_RESIDENT`: Cap on items held in the in-memory priority tiers; the overflow is written to disk as `parked` and paged back in as the tiers drain
  - Bounds both heap and the queue's O(n) work — `addToQueue` scores every item in a lane to place one, and the dispatch scan walks the lanes each time
  - The default sits ABOVE today's observed depth (normally < 500 at ~520–620 enqueues/hour against a ~600/hour drain), so on today's traffic nothing parks and behaviour is unchanged. It is a ceiling, not a new normal
  - With `SCRAPE_POOL_SELECT` on, the cap counts the FIFO hosts' rows and the pooled hosts' rows apart: a pooled host's enqueue parks once the whole set is full, a FIFO host's only once FIFO rows fill it, so pooled rows, parked or resident, never count against the FIFO hosts' places. Pooled hosts read their parked rows at each pick and are not paged in by the shared page-in; a pooled host whose parked rows include a tier above every dispatchable row it holds gets one anchor row of that tier, so its HOT rows go first and its tiers stay in order. So the set can hold up to about twice the cap, plus up to one anchor per pooled host and tier (pinned under churn: FIFO rows at most the cap, the set at most 2 x the cap + 3 per pooled host). The bound leaves out what exceeds the cap under `off` too: a dedup enqueue at a higher priority claims a parked row whatever the cap, and a retry goes back into its tier. This bounds the working set only: it does not make a FIFO host's dispatch order identical to `off`
  - Unset/invalid → default
  - Default: `1000`
- `SCRAPE_QUEUE_MAX_RESIDENT_PER_HOST`: Cap on RESIDENT items for one host
  - Without it, one store's burst (the crawler enqueues 50 per store) could fill the working set and leave every other store's items on disk behind a host that is itself paced to one request every few seconds
  - Unset/invalid → default
  - Default: `250`
- `SCRAPE_LANE_MODE`: Whether a host's dispatch slot is shared between work classes (`src/services/laneScheduler.ts`)
  - **Not wired yet**: the queue does not read this until the lane wiring lands, so setting it today changes nothing
  - `off` dispatches exactly as today; `shadow` computes and counts the lane pick but dispatches as today; `on` lets the pick choose which class's item takes the host's slot
  - The scheduler only chooses WHICH class goes next, never WHEN: the host's pacing floor stays the only clock, so no lane setting can make a host faster
  - Unset/blank → `off`; any other value → one WARN and `off`
  - Default: `off`
- `SCRAPE_LANE_WEIGHTS`: Per-host class weights, hosts separated by `;`, e.g. `myfigurecollection.net=new:40,company:40,gap:20,other:10`
  - **Not wired yet** (see `SCRAPE_LANE_MODE`)
  - Classes: `new`, `company`, `gap` (Ross's split) and `other` (anything unlabeled, such as the spine retry job's re-drives, or labeled with a name this build does not know, so no work is ever invisible). Weights are whole numbers 0–100 and relative; a class left out gets 0. The host is matched like the queue keys hosts (lowercased, a leading `www.` stripped)
  - Weighted fair queueing (stride scheduling). Only classes with work compete, so a dry class's share goes to the others in proportion. A class coming back from empty gets no saved-up burst: it re-enters level with the classes that kept their work. If every other class had work on the pick before the return and all keep it, while every pick is charged to the class it picked, then counted from the return, in the first n picks it gets at most its weight's share of n plus one, for every n, whatever the others did earlier. If some other class had no work on that pick and comes back with it, that class can carry stride debt from earlier, and the returning class can read more; no ceiling is proven for that case (short histories pinned in the tests reach share + 1.36 at 40/40/20/10 and share + 2.91 at 100/1/1/1). The bound covers only windows that start at the return. Weight `0` is a filler, served only when every positive-weight class is empty; several weight-0 classes with work share the slot evenly
  - A class counts as having work while it has any queued item, resident or parked. One reported empty while it still has work (for example because the dispatcher's scan skipped its items for one pick) loses its place each time it comes back. Some repeated patterns of such omissions, not only every other pick, can leave it with little or no service (at 40/40/20/10: `company` and `gap` left out 2 picks in 3 get none; `other` left out 2 in 5 gets under 2 % of its share); others cost less (at 40/40/20/10 a class left out 1 pick in 3, 4, 5 or 10 still gets at least 3/4 of its fair share)
  - A host is laned by one whole, well-formed entry or not at all, except through the gap named below. An entry with a malformed class list (an unknown or repeated class, a class without a weight, a weight outside 0–100 or not a whole number, no positive weight) is dropped with a WARN, and its host then dispatches exactly as today: every other entry for that host, before or after it, is ignored too
  - An entry with no `=` that starts with a class name (such as the `gap:20,other:10` that a `;` typed for `,` cuts off `myfigurecollection.net=new:40,company:40;gap:20,other:10`) refuses the **whole** setting with a WARN: which host it belongs to cannot be told, so no host is laned. So a `;` typed for any `,` in a well-formed class list never lanes a host by part of that list
  - Any other entry with no `=` (a host name alone, a host with `:` typed for `=`, text that does not start with a class name), or whose text before `=` is not a plain host name (a url, a port, a path, a trailing dot, a bad label, a non-ASCII letter), is dropped with a WARN that it is not read as any host's entry: the other entries are read as if it were not there, so it lanes no host and cannot unlane the one it meant. The gap: the refusal covers only a piece with no `=` that starts with a class name. A cut-off piece that does not (a `;` inserted inside a pair, as in `new:4;0,company:40`, or a piece that starts with a misspelt class) is only dropped, and its host is then laned by the part of its list before the `;`. A host named twice in well-formed entries keeps its last entry, with a WARN as each one replaces the one before, even an identical one
  - **Reading the split.** While `other` has work, weights 40/40/20/10 give 36.4/36.4/18.2/9.1 of the slot, so the four-class shares (basis `all`) do not read 40/40/20 as they stand; the three classes' counts over all picks, normalised over the three, do while all four are backlogged. The scheduler also tallies the picks made while `other` had no work (basis `ross-three`, `new`/`company`/`gap` only). That basis reads nothing while `other` always has work, and a weight-0 `other` with work blanks it too although it takes no share. `targetLaneShares` gives the expected share for a set of classes with work, on either basis. It is a benchmark only while that set stays the same over many picks: when it changes pick by pick the realised shares can drift far from it, and no bound is claimed (in a repeating 4-pick pattern at 40/40/20/10 where each class has work on half the picks, `new` reads 17.5 points above it and `other` 13.3 below)
  - Unset/blank → no host is laned
- `CHALLENGE_COOLDOWN_MS`: Per-host cooldown window (ms) after a store serves a Cloudflare challenge/block
  - While a host is cooling, the scrape queue and lookup fan-out skip it without fetching, so repeat challenges don't degrade the egress IP's CF reputation
  - Open cooldowns are persisted with the queue (`SCRAPE_QUEUE_DIR`) and rehydrated at boot: a restart inside an open window is exactly when the engine is most likely to walk straight back into the challenge it just backed off from
  - Unset/invalid → default; any finite value is clamped to `[60000 (1 min), 86400000 (24 h)]`
  - Default: `1800000` (30 min)
  - This is the BASE: a host that keeps challenging doubles it on each new window (30 → 60 → 120 → 240 → 360 min, ceiling `CHALLENGE_COOLDOWN_MAX_MS`, default 6 h) until a clean queue fetch, or 24 h with no challenge after a window ends
  - A challenge seen on the `browser` lane opens at least 3 h (the larger of the host's escalated window and 3 h)
  - A challenge never shortens a window that is still running on the same host
- `GATE_FAILURE_COOLDOWN_THRESHOLD`: Consecutive gate failures that open a host's cooldown (the window above)
  - A gate failure is a 5xx, or an empty body (except an empty 404 / 410, the store's own "gone" answer), from a GATED host: one with stored cookies (`CF_COOKIE_FILE`), whose profile declares `access: 'cloudflare'`, or that fetches through the residential exit (`egress: 'residential'`). It also marks the stored cookies stale on `/health/detailed` (`cfCookies[].stale`), and a `/catalog` listing or seed page that is a gate failure is reported `failed`, never parsed
  - Only a 2xx with a real body marks the host fresh, clears its cooldown and resets the run. `/lookup`, the `/catalog` listing and the declared-page axes read the status-aware impit / http lanes for that; a site there that sees no status (the browser lane) can never prove the host fresh — its body counts only when it is empty. In the ingest queue every lane surfaces a status; a fetch that still observed none (a browser navigation with no response) is judged by its body alone. A non-empty 403 or 404 neither adds to the run nor resets it
  - The run lives in memory only: after a restart a restored cooldown comes back with a run of 0, and a clean fetch that lands while a window is open ends the run (the window and the stale mark stay). Either way the next window costs up to the threshold in refused fetches, not one
  - Unset/invalid (not a whole number ≥ 1) → default
  - Default: `5`
- `SCRAPE_HOST_PAUSE`: Hosts whose refusals are handled properly, as a comma list in `SCRAPE_HOST_CLOCK`'s grammar (e.g. `myfigurecollection.net`)
  - A plain 429 pauses every request to that host for its `Retry-After` (seconds or an HTTP date, kept between 60 s and 30 min; unreadable or absent → 60 s)
  - It only ever adds waiting: every failure still raises the global rate-limit delay exactly as it does with this unset, for this host's failures too
  - Each further 429 doubles the pause: 60 s, 2 min, 4 min, up to 30 min, or `Retry-After` when that is longer. Only 20 clean pages (200s) in a row end the run; neither time nor a restart does
  - A figure that gets a 429 spends one attempt, as before: keeping it without one could retry it for ever and starve the host
  - Turning this off during a pause does not cancel it: the rest of the pause (30 min at most) still applies, and the items queued meanwhile wait for it. Pauses are saved in their own table, which a build without this setting never reads
  - A Cloudflare page, a `cf-mitigated: challenge` header or a plain 403 is a bot check: the item fails once, no follow-up is sent, and the cooldown above opens. A plain 403 on an image does not count
  - During either, the host's queued items keep their place and their attempts; none is failed
  - When a stop ends (a bot check, a 403 or a run of gate failures), one request goes first, whoever sends it (a figure, a list page, an image). The next waits for its answer, and the rest are released only after a clean page. A fresh bot check opens the next, doubled stop. This survives a restart
  - Open pauses survive a restart and show on `/health/detailed` as `hostPauses`, never as a cooldown. Each answer is logged as one `[ANSWER]` line
  - `hostClock.hosts[].answers` on `/health/detailed` counts answers by status for every store, whatever this is set to; an image's answer is counted on a listed host only
  - Unset or `off` (default) → no host, and nothing changes
- `SCRAPE_ADAPTIVE_PACE`: An adaptive gap for one host's figure pages, as `host=floorMs:ceilingMs@arm` (e.g. `myfigurecollection.net=5000:30000@1`; the arm number is read and shown, nothing depends on it)
  - Only a queue figure page (path exactly `/item/<digits>`) uses it; every other request to the host keeps its fixed floor, and a gap next to one stays at that floor or more
  - Starts at 6000 ms. x1.38 on a figure's first failure (5xx, timeout, network error, empty page, 429, an answer over 8 s); x0.68 after 20 clean pages in a row that the clock had held back, at most once every 5 minutes; kept between the floor and the ceiling. A 404, 410, a bounce home and our own parser or spine failing count for nothing
  - A figure that failed is not sent again for 10 minutes (in memory). 3 different figures failing in the last 20 answers pause the host for 1 minute; again within 15 minutes, 5; again within 60 minutes, 30. After any pause or stop the gap is at least 6000 ms. 15 minutes with no request to the host also put it back to at least 6000 ms, and so does a restart: for the first 60 minutes after a start the gap is at least 6000 ms, and the first figure waits 6000 ms
  - At most 900 requests to the host in any 60 minutes, whoever sends them
  - A bot check from any caller latches the host: every request to it waits 7000 ms or more, and the latch is saved in the queue store (`host_pace_latch`, host and time). It is saved for a pause host or a named host with the variable on, off or invalid, and a saved latch holds at 7000 ms whatever the variable then says (another arm, removed, invalid)
  - Release (`SCRAPE_PACE_LATCH_RELEASE`): the only way to lift a latch. A deliberate step, taken only after the owner has seen the pace numbers. Set `SCRAPE_PACE_LATCH_RELEASE=<host>@<latched_at>`, copied exactly from the boot warning (`... release only with SCRAPE_PACE_LATCH_RELEASE=myfigurecollection.net@1797703200000`), and restart. The next start removes that latch and logs `[PACE] latch on <host> released (latched at <latched_at>)`. Anything else releases nothing and logs one warning: a typo, a partial value, another host, a time from an older latch after a newer bot check. Remove the variable after the release
  - The floor is raised to 3000 if lower; the ceiling is kept between 6000 and 600000 ms and at least the floor. A bad entry is ignored with one warning
  - Stays off, with a warning, unless the host is also in `SCRAPE_HOST_CLOCK` and `SCRAPE_HOST_PAUSE`, list pages and lookups wait for the clock (`CATALOG_STORE_TIMEOUT_MS`, `LOOKUP_STORE_TIMEOUT_MS` at their deployed values), and the queue store is durable
  - `/health/detailed` shows `hostClock.hosts[].pace` for the host; `underFloor60m` there compares each gap with the floor that applied to that request
  - Unset, `off` or invalid (default) → no host, and nothing changes
- `CF_COOKIE_FILE`: Path to the stored-cookie file (hand-minted Cloudflare clearance / session cookies, keyed by host) — see **Stored Cloudflare cookies** below
  - Unset/blank (default): the jar is disabled and every lane behaves exactly as before
  - Example: `/var/run/fc/cf-cookies/cf-cookies.json` (a Secret mounted as a directory, so a refresh changes the file's mtime)
- `RESIDENTIAL_PROXY_URL`: Proxy for stores that declare `searchFetch.egress: 'residential'` (contract 0.7.0) — see **Residential egress** below
  - Accepts `socks5://host:port` (or `socks5h://`, which is folded to `socks5://` — Chromium's socks5 already resolves DNS at the proxy) and `http(s)://host:port`, with **no embedded credentials**
  - Credentialed and `socks4://` URLs are REJECTED, not stripped: Chromium's `--proxy-server` cannot carry credentials and rejects `socks5h://` outright (`net::ERR_NO_SUPPORTED_PROXIES`), so a value only impit could use would leave the browser lane dead for the same cohort. One accepted shape, every lane
  - Example: `socks5://egress-proxy.fc.svc.cluster.local:1055` (the in-cluster userspace Tailscale proxy whose exit node is a residential line)
  - Unset/invalid → no residential egress: the value is ignored with ONE boot warning naming the reason (never the value — it may carry credentials), and every residential store's fetch is REFUSED rather than sent from the node IP
  - Default: unset (no store is proxied; every other store is unaffected)

- `RESIDENTIAL_EGRESS_HEALTH_DETAIL`: `true` adds the proxy's `scheme://host:port` to `GET /health/detailed`'s `residentialEgress` block
  - `/health/detailed` is unauthenticated, so the endpoint's address is opt-in; `configured` (always present) is what an operator needs to see
  - Default: unset (only `{ configured }` is published)

- `BROWSER_LAUNCH_MODE`: `clean-headful` selects the proven Cloudflare-passing launch profile (real Chrome, headful on the Ozone headless platform, no automation switch, minimal flags) — see **The browser lane** below
  - Unset or any other value → the historical headless profile (what CI and the tests use)
  - Default: unset
- `BROWSER_NAV_TIMEOUT_MS`: Navigation budget (ms) for every browser-lane `page.goto` — the target fetch and the session prime alike
  - A Cloudflare-fronted store reached through a relayed residential exit spends most of a navigation on the CHALLENGE, not on bytes: production 2026-09-09 booked 65 `Navigation timeout of 20000 ms exceeded` on anitoys and sugotoys while the path itself measured 1.4 MB/s with sub-second TTFB
  - Unset/blank → the default, silently; set but non-numeric or non-positive → the default with ONE boot warning; any usable value is clamped to `[5000, 120000]`
  - A store may override it for itself with `searchFetch.navTimeoutMs` (contract 0.11.0), clamped the same way — prefer that to raising the whole pod's budget for one slow store
  - The effective value is published as `browserLane.navigationTimeoutMs` on `GET /health/detailed`
  - Default: `20000`
- `TZ`: the CONTAINER's timezone, and the one that decides whether a Cloudflare-gated store clears at all
  - The challenge's cross-origin frame reads the browser PROCESS's zone, so a UTC container never clears — silently, with no error (measured 2026-09-07; `page.emulateTimezone` cannot substitute for it)
  - Set it to a real named zone, ideally the egress IP's: the deployment uses `America/Chicago` (the residential exit's)
  - Default: unset, which in a container means UTC — gated stores will not pass
- `RESIDENTIAL_EGRESS_TIMEZONE` / `DIRECT_EGRESS_TIMEZONE`: OPTIONAL IANA timezone each egress emulates per page on top of `TZ` (`page.emulateTimezone`), so a page's own reported zone matches the exit it leaves through
  - These do NOT clear a challenge — only `TZ` does. They are post-challenge cosmetics, and the deployment leaves them EMPTY
  - Unset → emulate nothing (the page keeps the process zone)
  - Default: unset

- `CATALOG_STORE_TIMEOUT_MS`: Timeout (ms) for one `GET /catalog` listing-page fetch
  - A catalog page is far larger than a search hit (orzgk pages run 1.5–2 MB), so it gets its own window
  - Unset/invalid → default; any value is clamped to `[1000, 120000]`
  - Default: `30000`

- `SCRAPE_CATALOG_MAX_PAGES_GUARD`: `off` (default) | `all` | a csv of siteIds (QB-U24)
  - For a guarded store, `GET /catalog?store=&page=p` with `p` above the last page the profile's `byListing.maxPages` allows (counted from `pageStart`) answers the usual exhausted page (`items: []`, `hasMore: false`) WITHOUT a store fetch, so the crawler confirms the end at zero store GETs (mfc, `maxPages: 1`: no more weekly page-2 GET)
  - A store whose profile declares no usable `maxPages` is never guarded; a malformed entry, or a keyword inside a list, is ignored with a boot WARN
  - The answers of the trailing hour are published per store as `maxPagesGuard.stores[].maxPagesGuarded60m` on `GET /health/detailed`

- `SCRAPE_CATALOG_KEEP_LISTS`: a csv of siteIds whose served Shopify list pages (`/products.json`) are kept. Unset or empty (default) = off
  - Each page `GET /catalog` reads is stored under `raw-json/` and reported with `ReportCapture`, naming no item; the store gets no extra request, and the answer never waits for it
  - The same bytes read again are a second report and no second object. An empty page after the first is reported as `listing=end` in its content type
  - Needs `PERSIST_RAW_HTML=true` and a configured raw store; without `REPORT_CAPTURES` the pages are stored and not reported
  - At most 4 pages in flight, each at most 8 MiB. A page past either limit, one redirected to another store, list or page, or one the raw store did not take, is dropped and counted in one `[LIST-KEEP] WARN` line a minute
  - A page the spine did not take stays stored and is logged as `stored but NOT reported`

- `SCRAPE_CATALOG_REPORT_LISTS`: a csv of siteIds whose list pages are sent to the spine with `ReportListingPage` (ingest-contract 0.14.0). Unset or empty (default) = off: no client is built and `GET /catalog` answers as before
  - Needs `INGEST_BASE_URL`; armed without it, nothing is built and one boot WARN says so. A malformed entry, or `all`/`off`, is ignored with a boot WARN
  - Each page the store answered goes as SERVED (its products, prices, availability and tags from the ruleset's `extractListingFacts`), UNREADABLE (0 items, never a page short by a product) or REFUSED (the store's status). An answer without an HTTP status, a redirected page, a ruleset without the hook, a list address without `limit`, and a message over 4 MiB are counted and not sent
  - The store gets no extra request and the answer never waits: one page in flight per store and 4 overall, the rest dropped and counted. The crawler's sweep comes from the `x-list-sweep` / `x-list-sweep-start` headers
  - UNAVAILABLE and DEADLINE_EXCEEDED are retried for about 4 minutes, ABORTED and INTERNAL once, each time with the same message. INVALID_ARGUMENT is never retried. UNIMPLEMENTED turns the report off until the process restarts. A clean shutdown waits up to 5 s for pages in flight and counts the rest lost
  - The counters are `listingReport` on `GET /health/detailed` (`sent`, `outcomes`, `acked`, `skipped`, `lost` with `lostBy`, `invalid`, `spineFault`, `disabled`)

- `IMAGE_HOST_POLICY_JSON`: Inline `{ host: rule }` table saying how each IMAGE host is fetched — see **Image bytes lanes** below
  - Unset/blank (default): the built-in table, which is the permaban alone
  - Unparseable or not an object → ONE warning, and `IMAGE_HOST_POLICY_FILE` is consulted instead (a malformed inline edit never stands in for the file an operator also mounted)
- `IMAGE_HOST_POLICY_FILE`: Path to a file holding that same table (consulted when `IMAGE_HOST_POLICY_JSON` is unset **or unusable**)
- `IMAGE_ACCEPT`: The `Accept` all three image lanes send (default `*/*` — the ARCHIVAL header, which expresses no preference at all). Must be a plain header value; anything with CR/LF or outside printable ASCII is refused with one warning and the default stands — see **Image bytes lanes** below
- `IMAGE_MAX_PER_ITEM`: Images captured per item (default `12`, clamped to 100) — see **Image capture** below
- `IMAGE_MEMO_SIZE`: Urls the capture memo holds (default `50000`) — see **Image capture** below
- `IMAGE_RESIDENTIAL_BYTES_PER_DAY`: Rolling-24-hour byte ceiling on the residential exit for images (default `1073741824`; `0` closes it) — see **Image capture** below
- `IMAGE_FETCH_CONCURRENCY`: Image fetches open at once (default `6`, clamped to 32) — see **Image capture** below
- `IMAGE_INFLIGHT_MAX`: Items allowed to be waiting for the image lane before new requests are dropped (default `500`) — see **Image capture** below
  - Unreadable → ignored with ONE warning; the default table stands
  - Example: `/etc/fc/image-host-policy.json`. The table is read ONCE, when the policy is loaded — unlike the cf-cookie store there is no mtime poll, so **an edit needs a pod restart**

**Residential egress (`RESIDENTIAL_PROXY_URL`):**

A few Cloudflare-fronted stores gate on IP/ASN REPUTATION, not on browser fingerprint: the very same impit `chrome142` client that is challenged from the datacenter node gets a plain 200 from a residential IP, and their challenge-passage windows are far shorter than a hand-minted `cf_clearance` can survive. Those stores declare `searchFetch.egress: 'residential'` in their profile and the engine routes ONLY their fetches through the configured proxy; every other store keeps leaving through the node as before.

Per lane:

| Lane | Residential egress | How |
|---|---|---|
| `impersonate` (impit) | **Supported** | `proxyUrl` on the Impit instance (SOCKS5/HTTP; HTTP/3 stays off — impit cannot proxy with it on). The session cache is keyed by (profile, proxy), so a proxied session never shares its cookie jar with the direct one. |
| `browser` (puppeteer) | **Supported** | Two paths. An ungated store gets a per-request `createBrowserContext({ proxyServer })`, so one pooled browser serves proxied and direct stores side by side. A CHALLENGE-GATED store gets a tab in the dedicated browser for its egress, which was LAUNCHED with `--proxy-server` — a created context never clears the challenge (see **The browser lane**). Cookie injection is unchanged on both. |
| `http` (plain GET) | **Refused** | Node's global `fetch` has no proxy support, and undici's `ProxyAgent` speaks only HTTP(S), never the SOCKS proxy this deployment uses. A residential store on this lane raises the same typed refusal — put it on `impersonate`. |

The gate covers every door a STORE's own fetch goes through: both search dispatchers (`fetchSearch`, `capturingFetch`), `POST /resolve`'s primary detail fetch, and the `ExtractContext` seams a ruleset uses — `ctx.scraping.scrapePage` / `scrapePageStealth` / `fetchBody` — all resolve the store's declared egress the same way (proxy or refusal, never a direct fetch of a declared store).

On the BROWSER lane those doors resolve the WHOLE per-request wiring together, from one place (`resolveBrowserLaneOptions`): the challenge gate (`access: 'cloudflare'`), the session prime (`sessionPrime`), residential egress and `waitFor` readiness. That matters because the pieces are not independent — a gated store routed with its proxy but without its gate leaves through the right IP onto a per-request context, which never clears the challenge. The ingest raw fetch (`POST /ingest/scrape`) built its options from egress + readiness alone until 2026-09-07 and did exactly that: it logged a Cloudflare body for anitoysgk.com while `/health/detailed`'s `gatedBrowsers` stayed empty. It resolves the same options as every other door now.

Two paths deliberately sit OUTSIDE it, because neither has a declaring store to resolve: the legacy `POST /scrape` route (a caller-supplied URL and selectors, no store profile) and the raw `ScrapingService` a plugin receives through `PluginContext.services` (its contract type carries no egress). Both leave from the node IP. A store that needs residential egress must be reached through a dispatcher, not through those.

The proxy is scoped to the DECLARING store's own hosts (its domain and subdomains). A ruleset follow-up to some other host — an image CDN, a third-party API — is fetched directly rather than inheriting the residential exit: that exit is a home line, and handing its IP to a host that never declared it both exposes it and spends its reputation on unrelated traffic.

The refusal is deliberate and load-bearing: **a residential store is never silently fetched from the node IP.** With `RESIDENTIAL_PROXY_URL` unset (or unusable), the fetch raises `ResidentialEgressUnavailableError`, which the scrape queue classifies as `extraction_unavailable` — one attempt, no retry, no global rate-limit backoff, and never a cookie/auth session pause. Falling back would burn the datacenter path's remaining reputation and tell the store we tried.

**Image bytes lanes (`IMAGE_HOST_POLICY_JSON` / `IMAGE_HOST_POLICY_FILE`):**

Every transport described above returns a STRING — `res.text()`, impit's `.text()`, the rendered DOM. That is right for a document and destructive for an image: JPEG/PNG bytes decoded as utf-8 are gone. The image lanes are SIBLINGS of those transports, identical in egress rules and pacing, differing in that they hand back a `Buffer` and answer every expected outcome with a typed result (`{ ok: true, bytes, contentType, status, finalUrl, headers }`, or `{ ok: false, reason, bytesRead? }` where reason is `http-status` | `not-image` | `timeout` | `too-large` | `unsupported` | `refused`; `bytesRead` reports what actually crossed the wire before the refusal was decided, and is ABSENT — never zero — when nothing was read, so the residential byte budget charges a line only for traffic it really carried). Nothing on the page path changes. What decides to fetch an image at all, and hands the bytes to the raw store, is the **image capture hook** documented below.

| Lane | Used for | Residential egress |
|---|---|---|
| `http` | The default for a third-party CDN. Plain GET, archival `Accept`, abort-bounded | **Refused** — same rule and same wording as the string lane: Node's fetch cannot proxy. Refused on the DECLARED egress too, so a residential fetch whose proxy never resolved does not degrade into a direct one |
| `impit` | A CDN behind a TLS-fingerprint gate, and every residential image that is not on the browser lane. Seeds the host's stored cf cookies and lets the pinned mint UA win, as the string lane does | Supported (`proxyUrl` on the session; one session per profile+proxy). A fetch declared residential with no proxy is REFUSED |
| `browser` | A CDN behind the same Cloudflare gate as its store: a TAB of that store's gated browser, navigated at the image, read with the page lane's own document-only main-frame guard **and its challenge wait** (`domcontentloaded` fires on the interstitial, and leaving then cancels the challenge script). The gate itself comes from the store's declared `access: 'cloudflare'`, so an ungated store's images ride the ordinary ephemeral context | Supported (the gated browser for that egress) |

On the `impit` lane the body is read through a feature-detected binary capability (`bytes()`, else `arrayBuffer()`). An impit build exposing only `text()` returns `unsupported` and the body is left unread — a silently corrupted image is worse than a visible refusal.

**The `Accept` these lanes send is ARCHIVAL, and it is the single highest-impact setting in the image policy.** A browser's image `Accept` (`image/avif,image/webp,image/apng,…`) is a downgrade switch: eight of the nineteen image hosts in the 2026-09-08 lane matrix content-negotiate off it — Cloudflare Polish, Shopify, BigCommerce, hpoi and the rest — and on one of them it turned a 1 227 923-byte PNG master into a 111 240-byte webp at identical pixels. What comes back then is a DERIVATIVE the CDN re-encoded, and an archive of derivatives answers none of the questions the originals were kept for. So the default expresses no preference at all:

```
*/*
```

Naming the lossless families first with a trailing `image/*;q=0.9` would NOT be equivalent: `image/*` still matches webp and avif, so an origin negotiating strictly on q-values may answer a header meant to forbid a re-encode with exactly one. `*/*` has nothing in it to prefer, so the origin falls back to the representation it stores — and that is what was measured: 18 of the 19 hosts served their originals to a plain `*/*` request, and the one exception (mfc) fails on its TLS fingerprint, not on this header. `IMAGE_ACCEPT` replaces it process-wide; a policy row's `accept` replaces it for one host and beats the env. On the browser lane the header is set on the IMAGE TAB alone (`setExtraHTTPHeaders` inside that navigation) — never on the gated browser's defaults, which would put an image `Accept` on every storefront document the same session fetches.

A negotiated response is RECORDED rather than refused: the asset's object metadata carries `declared-content-type` (what the server said) beside `content-encoding` and `vary` (present only when the server sent them), so an object that turned out to be a rendition says so.

**Which lane an image takes** is decided by the policy table first, then by the engine's existing suffix rule. An image on the DECLARING store's own hosts inherits that store's transport and egress; anything else has the declared egress DROPPED (the residential exit is a home line — it is not spent on a host that never declared it) and takes the plain lane. The table OVERRIDES both directions. Three pairings are refused outright rather than resolved, and none is silently downgraded — a downgrade answers a misconfigured row with a different symptom somewhere else:

- **`lane: http` + `egress: residential`** (`http-lane-residential`) — Node's fetch cannot proxy, so that pairing has no transport at all.
- **`egress: residential` on a host that is NOT the declaring store's** (`off-store-residential`) — the exit is scoped to the declaring store's own hosts, and the final-url guard re-asserts that on whatever the bytes came from. Such a fetch would leave through the home line, download the body and then throw it away: every cost of the residential exit paid, nothing kept. This cannot be caught when the table is loaded, because whether a host is off-store is a fact about the page an image was found on, which no table knows — so it is refused at the decision, named, and logged once per host. Every other row still stands and the engine boots normally.
- **`lane: browser` + `ua: default`** (`browser-lane-default-ua`) — `default` means "claim no browser", and a browser tab cannot: its user agent is the browser's own Chrome string whatever the row says. Resolving it to Chrome would invert the one decision the operator made, so the loader warns on such a row at boot (`[IMAGE-POLICY]`) and the decision refuses every image that would ride it — including one whose row names no lane and inherits the browser lane from the store, which, like off-store, no table can know. A host that needs `default` needs `http` or `impit`.

The table is `{ host: rule }`, matched by LONGEST host suffix (`cdn.example.com` beats `example.com`; a host that merely ends with the same string does not match — the dot is load-bearing). Keys are normalized (lowercased, leading `.` and `www.` stripped).

| Field | Values | Meaning |
|---|---|---|
| `lane` | `http` \| `impit` \| `browser` | Force the lane, overriding what the store declared |
| `egress` | `direct` \| `residential` | Force the egress, overriding the suffix rule in either direction |
| `referer` | `true` \| `false` | Send the declaring page as `Referer` (hotlink-protected CDNs need it). Default: `true` — hotlink guards live on third-party CDNs, so defaulting it off there is the one place it hurts |
| `accept` | a header value | The `Accept` to send THIS host instead of the archival default — for a CDN that needs the ask narrowed further, or widened for one that answers nothing else. Validated as a plain header value: a row carrying CR/LF is header injection, not a preference, and is dropped with a warning |
| `ua` | `chrome` \| `default` | User-agent profile, resolved to a header by `resolveImageUserAgent` (`chrome` = the desktop Chrome string, whose major tracks the engine's impersonation profile; `default` = no browser claim: no user agent at all on `http`; on `impit`, whatever that lane already sends — its impersonation profile's UA, or the mint UA of a host with hand-minted cookies, which always wins there; the browser lane cannot honour it, and the pairing is refused — see above). Default: `chrome` on the impit/browser lanes, `default` on `http` |
| `deny` | `true` | Never fetch this host |

```json
{
  "cdn11.bigcommerce.com": { "lane": "http", "referer": true },
  "cdn.anitoysgk.com":     { "lane": "browser", "egress": "residential" },
  "images.example.test":   { "deny": true }
}
```

An unknown or wrongly-typed field is dropped with a warning and the rest of the rule stands — with two exceptions, both of which fail CLOSED: an entry that is not an object at all is SKIPPED entirely (so it cannot mask the valid parent rule its subtree would otherwise inherit), and a `deny` that is present but not a boolean reads as `deny: true`. Host keys are canonicalized, including the root-anchored trailing dot: `otakumode.com.` is the same host as `otakumode.com` and is denied identically. A URL whose scheme is not `http(s)` is refused outright. **otakumode.com and every host under it are permanently DENIED**, and that is answered before the table is consulted at all — no entry can re-enable it, not even one naming a subdomain (which would otherwise win the longest-suffix match).

**Pacing** is keyed on the IMAGE host, not the store's: a shared CDN (`cdn.shopify.com`, `cdn11.bigcommerce.com`) serves many of these stores, so it gets ONE budget that every store draws from, on the same `HostRateLimiter` the driver uses. The wait and the dispatch record are serialized per host, so N concurrent images off one PDP are spread across N budgets rather than arriving in one burst. What backs a host off is what actually signals a throttle: `429`/`503`, a timeout, and a 2xx body that is not an image (the shape of a managed challenge). A bare `403` does NOT — it is normally a per-URL hotlink or signed-URL verdict, and booking it on a shared CDN would spend every other store's budget on one store's misconfiguration; a `403` carrying `cf-mitigated` or `retry-after` does. A host with an open **challenge cooldown** is not fetched at all.

**Image capture (`PERSIST_RAW_IMAGES`, `IMAGE_MAX_PER_ITEM`, `IMAGE_MEMO_SIZE`, `IMAGE_RESIDENTIAL_BYTES_PER_DAY`):**

The hook runs after a successful extraction and BESIDE the emit, on the ingest queue, the crawl worker and the byId confirm alike. It is best-effort in the strict sense: the item's fate was already decided by the extraction and the emit, so a CDN that 403s, a lane that times out, a bucket that is unreachable and a ruleset whose `describeImages` throws are each **counted and logged at most once per host per hour** — and none of them can fail, delay or retry the item. It is not awaited.

Only what the STORE actually did reaches the fetch-failure ledger (as `kind: image`, targeting the image url): a status, a timeout, a transport fault. Outcomes that are OUR OWN decision are counted as skips and filed nowhere — `refused` (an image host inside a challenge cooldown, a redirect off the declaring store, a residential fetch whose proxy did not resolve) and `unsupported` (this build's lane cannot carry bytes, or no browser is available). A ledger full of our own policy is a triage queue nobody can act on, and it would misattribute our configuration to their site. `notImage` and `tooLarge` are likewise verdicts about a body rather than failures, so they are skips too.

**This first landing is capture-only: it writes no spine rows.** The bytes land in the content-addressed bucket with the provenance that says which item page referenced them and where in that page's list they sat (`source-item`, `source-url`, `position`, `role`); the rows that turn them into a queryable gallery are a later step. Separating them means the corpus can accumulate while that shape is still being decided, and nothing is lost if it changes — the objects are addressed by their content.

**The engine never learns a store's image fields.** The ruleset implements the contract's `describeImages(fields): ImageRef[]` (contract 0.10.0) and translates its own private field shapes into `{ url, role, position }`, where `role` is `gallery` | `thumbnail` | `user` | `other`. The engine applies ONE capture rule to the result:

| Role | Captured | Why |
|---|---|---|
| `gallery` | yes | a product plate the store published — the corpus worth keeping |
| `other` | yes | a store image that is none of the others (a box shot, a scale diagram); still the store's own |
| `thumbnail` | **no** | a downscaled derivative of a plate available at full size — storing it spends a fetch on a worse copy of something already held |
| `user` | **no** | a community upload: a rights question about someone else's photograph, which this lane declines rather than answers |

A ref's `url` may be relative (it is resolved against the page it was found on) and a ref whose role is outside that vocabulary is refused before the network. The decisions run cheapest-first, and the two that protect something outside the process — the permaban and the home line's daily budget — sit BEFORE any request:

0. **plan**, synchronously in the caller's own stack — the ruleset is asked and the capture rule applied before anything is queued, so a job waiting in the backlog holds a handful of urls rather than a whole extraction's `fields`. Past `IMAGE_INFLIGHT_MAX` waiting items the request is DROPPED here (`skipped.inFlight`) rather than queued
1. **role filter → dedupe by url → cap** at `IMAGE_MAX_PER_ITEM`, in the store's own presentation order (so the cap keeps the first plates, which are the ones that matter)
2. **memo** — a process-local LRU of url → content hash; a url already fetched and stored is skipped without a request. It also recognizes bytes arriving under a SECOND url (a store that versions its urls serves one file under many names), so those are deduped without a second write. A FAILED fetch is deliberately not memoized
3. **lane + policy**, deny list first (see *Image bytes lanes* above)
4. **residential budget** — a rolling 24-hour ceiling on bytes carried by the residential exit
5. **fetch**, under a global `IMAGE_FETCH_CONCURRENCY` gate and paced per image host, with the deny list and the on-store rule re-asserted on the url the bytes actually came from (a redirect can land somewhere the decision did not allow)
6. **classify → content dedupe → sink** (`lane: 'asset'`)

| Variable | Default | Meaning |
|---|---|---|
| `PERSIST_RAW_IMAGES` | off | The kill switch, shared with the sink's asset lane. Not `true` ⇒ the hook is inert and nothing is fetched. **It is only half the configuration**: with the switch on but the `RAW_STORE_S3_*` variables incomplete the sink loader returns a `NoopCaptureSink`, so capture would fetch every image of every item — at real cost to the store and to our egress reputation — and then drop the bytes. The lane therefore requires a REAL sink too, and stays off with one warning naming the missing half. `/health/detailed` carries that as `imageCapture.reason` |
| `IMAGE_MAX_PER_ITEM` | `12` | Images captured per item, all roles counted after filtering. Clamped to 100: this multiplies against every item of every store, so a mistyped extra zero would turn a gallery walk into an undecided crawl |
| `IMAGE_MEMO_SIZE` | `50000` | Urls the memo holds. Process-local and purely an optimization — a restart re-fetches a little and the content-addressed store dedups it |
| `IMAGE_FETCH_CONCURRENCY` | `6` | Image fetches open at once, across every item and every host. Capture is fire-and-forget precisely so an item never waits on a CDN, which means nothing upstream applies backpressure — 200 concurrent items would otherwise open 200 fetches, and per-host pacing does not bound that (its budget is per CDN, and a catalogue sweep spans many). Clamped to 32 |
| `IMAGE_INFLIGHT_MAX` | `500` | Items allowed to be WAITING for the lane before new requests are dropped. The concurrency bound limits open sockets; the backlog behind it would still grow one job per item for as long as ingest outruns the lane. A drop is counted as `skipped.inFlight` and is not a loss — the item's outcome is already decided, the plates are still there next pass, and the memo means the pass that catches them pays once |
| `IMAGE_RESIDENTIAL_BYTES_PER_DAY` | `1073741824` (1 GiB) | Rolling-24-hour byte ceiling on the residential exit. The ceiling is on the LINE, not on any one store, because the line is somebody's house. `0` closes it to images entirely. A rolling window rather than a calendar day, so a run starting at 23:50 cannot spend the allowance twice in ten minutes. Checked before a fetch and booked after it, so the day's last image may overshoot by one body. **Rejected bodies are booked too** (`bytesRead` on a failed result): a hotlink interstitial, a challenge page, an oversized file and a redirect off the declaring store were each downloaded in full before anything could tell, and a store answering every image with a block page would otherwise run all day against a counter reading zero |

The counters are published on `GET /health/detailed` as `imageCapture`.

Every lane refuses a body past a size cap (32 MB), re-checks the deny list against the URL the bytes actually came from (all three follow redirects), and rejects `image/svg+xml` — an `image/*` type whose body is active content. The gated browser lane holds at most one image tab per store host, so a burst of images can never take both of that store's page-lane tab slots; curry it through `asImageBytesFetcher` to pace it like the other two.

**The browser lane (launch profile, timezone, gated browsers):**

The lane's anti-detection strategy is the launch profile itself. There is **no stealth plugin** — `puppeteer-extra` and `puppeteer-extra-plugin-stealth` were removed on 2026-09-07 because they do not work here: measured against the gated cohort (anitoysgk.com, hobby-genki.com, sugotoys.com.au), the stealth plugin on an older Chrome FAILS the non-interactive JS challenge that a plain, current Chrome passes.

What passes, with no human, no clicking and no solver:

| Ingredient | Why |
|---|---|
| `BROWSER_LAUNCH_MODE=clean-headful` → `headless: false` | `headless: true` fails with any user agent |
| `--ozone-platform=headless` | renders headful with no X server and no Xvfb — the pod needs no display |
| `ignoreDefaultArgs: ['--enable-automation']` + `--disable-blink-features=AutomationControlled` | removes the automation switch the challenge scores on |
| a minimal flag list, `defaultViewport: null` | every extra flag and every device-metrics override is one more thing that can disagree with a real browser |
| a non-UTC **process** timezone (the container's `TZ`) | the challenge runs in a CROSS-ORIGIN frame that reads the BROWSER PROCESS's zone, so this cannot be done per page. Measured 2026-09-07: `TZ=UTC` + `page.emulateTimezone('America/Chicago')` stays stuck on the interstitial; `TZ=America/Chicago` with no emulation passes in ~8 s; `TZ=America/Chicago` emulating `America/New_York` also passes. UTC fails **silently** — nothing errors, the page just never leaves "Just a moment". `RESIDENTIAL_EGRESS_TIMEZONE` / `DIRECT_EGRESS_TIMEZONE` remain as optional per-page cosmetics and are left EMPTY by the deployment |
| no cosmetic UA/viewport overrides | the lane does not rewrite a Chrome 152's UA to the historical `Chrome/127` string (client hints contradict it, and Cloudflare binds the clearance to the UA that earned it), does not override the device metrics of a window that already has the size the flags asked for, and does not CDP-set `Accept-Encoding`/`Connection`. A store that DECLARES a UA still gets it; the cookie jar's pinned MINT UA is not applied in this mode (see below) |
| no replayed `cf_clearance` | a stored clearance was minted by another client, from another exit, and Cloudflare binds it to (IP, UA). In clean-headful mode the browser lane drops it from the jar and earns its own in-context; the jar's other cookies (sessions) still pass through |
| gated fetches in the browser's DEFAULT context | a `createBrowserContext` page **never clears the challenge**, even with its traffic demonstrably leaving the right residential IP (measured 2026-09-07: stuck past 40 s, while a plain tab in the same browser cleared in 8 s). A DevTools-created context is itself the tell |
| a warm pool of 2 (not 3) | the profile is process-wide, so the pooled browsers are headful too, and the challenge browsers are additional. Three full Chromes is what fits the pod's 3 Gi limit |

The gated cohort is also an **IP** gate: a clean browser from the datacenter node still fails, so those stores must declare `egress: 'residential'` as well.

A store that DECLARES the gate (`access: 'cloudflare'`) is REFUSED outright when `BROWSER_LAUNCH_MODE` is not `clean-headful` — `ChallengeLaneUnavailableError`, classified `extraction_unavailable` (one attempt, no retry), the same rule the residential lane applies to a missing proxy. The headless profile cannot clear a challenge and fails silently, and every doomed attempt still spends the egress IP's Cloudflare reputation. A set-but-unrecognised `BROWSER_LAUNCH_MODE` (a typo, a stray space) logs one boot warning and falls back to headless. A gate that was only LEARNED from a `cf-mitigated` response is not refused — one such response is a weaker signal than a declaration.

Once a challenge is passed, the clearance is bound to (IP, user agent, browser profile) and is good for roughly 30 minutes. So a gated fetch is a **tab in a long-lived browser**, one per egress — `residential` launched with `--proxy-server=$RESIDENTIAL_PROXY_URL`, `direct` launched without one — opened with `browser.newPage()` in that browser's DEFAULT context, exactly like a person with several tabs open. Every gated host on an egress shares that browser and therefore its clearances; the same host on two egresses is two browsers, because the clearance is bound to the exit IP.

`searchFetch.access: 'cloudflare'` declares the gate, and the engine also LEARNS it from a `cf-mitigated: challenge` response — a learned host moves onto the gated browser from its next fetch. The bounds: a browser is recycled after 2 h (the replacement is launched first, the old one drains its tabs and then closes), tabs are closed with their fetch, at most 2 concurrent tabs per gated host, a tab that will not close retires the whole browser, and both browsers close on shutdown. A host is session-primed once per browser instance when the store declares `sessionPrime` (anitoys' search results 404 without a same-session homepage visit). Reuse is the difference between a ~8 s first fetch and a sub-second second one (measured live, anitoysgk.com, 2026-09-07).

Ungated stores are untouched by all of this: they keep the per-request `createBrowserContext` on a pooled (or the stealth) browser, closed with the request.

A navigation that lands on the interstitial is waited out (bounded, 30 s — the CALLER's own budget can be shorter and then bounds it first: `/lookup` gives each store `LOOKUP_STORE_TIMEOUT_MS`, 15 s by default) and then waited on until the document that REPLACED it has parsed — `domcontentloaded` fires on the challenge page, and the title flips before the real document is readable. What ENDS that wait is four signals TOGETHER, never any one of them: no challenge title or markers, no `__cf_chl_rt_tk` round-trip token in the URL, a document parsed past `loading`, and a `cf_clearance` cookie for the fetched host in the jar of the context the page runs in. Measured against www.suruga-ya.jp from the production pod on 2026-09-07: `goto` resolves at t+1.07 s on a 403 `cf-mitigated: challenge`; the interstitial answers it by navigating to `…?__cf_chl_rt_tk=…` and straight back, so the token is gone by t+1.40 s with 8 s still to run; the `#challenge-running` / `#challenge-stage` containers are NEVER rendered on this variant; the clearance cookie lands at t+9.31 s while the page still reads "Just a moment..."; and the store's own document arrives only after the reload that follows. So a wait keyed on markers left on its first poll and captured the interstitial (the other gated stores were passing on timing luck), and a wait keyed on the cookie alone would leave ~0.3 s early, mid-reload. A page that cannot report cookies (a test double) has no positive evidence to offer, so for it the URL token and the parse state are the whole grace. A wait that runs out its budget still captures whatever rendered, with one `[CHALLENGE]` warning. Landing on the real page also means landing on the referrer it came from, so a cleared page carries `__cf_chl_tk` inside a URL-encoded `ref=` parameter; the body-level challenge detector keys on Cloudflare's script GLOBALS (`_cf_chl_opt`, `__cf_chl_ctx`, `__cf_chl_managed_tk__`) and no longer on that bare token, which would otherwise fail the ingest of every gated store's first fetch. The session-priming navigation is waited out the same way — it is the one that MEETS the challenge on a fresh context, and navigating to the target before it clears cancels it. `GET /health/detailed` reports the lane's live configuration as `browserLane: { launchMode, residentialTimezone, directTimezone, processTimezone, navigationTimeoutMs, gatedBrowsers }`. Each gated fetch also logs one line — `[GATED] <egress> tab for <host> (primed=<bool>, tabs=<n>)` — under the pool's own `[BROWSER POOL] Launching the <egress> challenge-lane browser...`. Together they answer the question the lane is otherwise silent about: whether a fetch actually reached the gated browser, or quietly took a per-request context instead.

**Client-rendered storefronts (`searchFetch.waitFor`):**

A PWA storefront renders its product client-side, so a browser-lane fetch that returns at `domcontentloaded` captures an empty app shell. Such a store declares `waitFor: { selector?, networkIdle?, timeoutMs? }` and the browser lane waits for the selector and/or network idle before reading the body. `timeoutMs` defaults to `15000` and is clamped to `[1000, 60000]`; a wait that times out is NOT an error — the lane captures whatever rendered and logs one `[WAITFOR]` warning, so a slow store degrades to today's behavior instead of failing the fetch. Undeclared stores never wait.

**Stored Cloudflare cookies (`CF_COOKIE_FILE`):**

`cf_clearance` is bound to the egress IP and the User-Agent it was minted under, and it cannot be minted from the pod. An operator mints it out-of-band, lands the file, and the engine injects it into all three fetch lanes for that host — impit (seeded into the session jar), plain http (`cookie` header), and browser (puppeteer `setCookie`, `httpOnly` + `secure`) — with the mint User-Agent pinned for the host on every lane. EXCEPT the browser lane in `clean-headful` mode: there the stored `cf_clearance` and the pinned mint UA are both skipped (a clearance minted by another client from another exit cannot be replayed by this browser, and presenting it under contradicting client hints is worse than presenting nothing). The jar's other cookies still ride that lane, and the impit/http lanes are unchanged. Every caller inherits it (ingest queue, `/lookup`, `/catalog`, `/resolve`, ruleset follow-up fetches); no ruleset or contract change is needed.

File format — a JSON object keyed by host; keys are normalized (lower-cased, leading `www.` stripped) and a url matches its exact host first, then a parent domain (`shop.example.com` → `example.com`), so subdomains of a minted apex are covered:

```json
{
  "myfigurecollection.net": {
    "cookies": { "cf_clearance": "<value>", "PHPSESSID": "<value>" },
    "userAgent": "<the exact User-Agent the cookies were minted under>",
    "mintedAt": "2026-09-06T00:00:00.000Z",
    "expiresAt": "2026-09-07T00:00:00.000Z"
  },
  "anitoysgk.com": { "cookies": { "cf_clearance": "<value>" } }
}
```

- `cookies` (required, non-empty): name → value. A cookie with an empty / non-string / unsendable value is dropped; a host left with no cookies is skipped (named in one warn).
- `userAgent` (recommended): pinned for the host on every lane — it wins over the store's declared UA and the impit profile's. Without it the lane's default UA is sent, which usually voids `cf_clearance`.
- `mintedAt` / `expiresAt` (optional, informational): surfaced on `/health/detailed` only.
- Hot reload: the file's mtime is polled every 30 s (unref'd timer). A rewrite goes live without a restart and RESETS every stale mark. A malformed file keeps the last-good set (one warn); a missing file reads as empty.
- Stale semantics: the engine never refreshes or retries a cookie. When a host the jar has cookies for STILL serves a challenge — at any of the existing cooldown sites (ingest honesty gate / extraction-throw door, `/lookup` search, `/catalog` listing, on any lane) — the host is marked `stale` once (`[CF-COOKIE] STALE <host> via <lane>: …` naming cookie NAMES only) and `/health/detailed` → `cfCookies[].stale` flips true with `staleSince` / `staleReason`. The existing storm protection is unchanged: one probe fetch per host per cooldown window, then the host cooldown fast-fails everything else. A clean fetch for that host (a 2xx the lane saw, with a real body — see `GATE_FAILURE_COOLDOWN_THRESHOLD`) marks it fresh again. A host the jar knows nothing about is never marked — its challenge is an egress matter, not a cookie one.
- Logs and the health view carry cookie NAMES only, never a value.

**Fetch-failure ledger (`REPORT_FETCH_FAILURES`):**

Every TERMINAL fetch failure the engine gives up on — the scrape queue's give-up branch, the crawler's axis stop, the lookup fan-out's per-store catch — is reported to the spine as one durable, classified row (`ingest.v1.SpineIngest/ReportFetchFailure`), so a dead item, a blocked store or a stale cookie survives the pod that saw it. One row per give-up, never one per internal retry: the row's `attempts` drives the spine's own backoff.

- `REPORT_FETCH_FAILURES`: the kill switch, **ON by default**. Unset, empty, or whitespace all mean "not configured" and leave reporting ON; only an explicit `false` / `0` / `no` / `off` (any case) turns it off. Off = every emit point is a no-op with no client built.
- Reporting rides the SAME `INGEST_BASE_URL` as the ingest emitter (one spine, one hop). With `INGEST_BASE_URL` unset there is nothing to report to and the ledger is off regardless of this switch.
- `REPORT_FAILURE_TIMEOUT_MS`: per-call deadline for a ledger RPC. Unset/invalid → default. Default: `10000`
- Reporting is best effort in every direction: a report never rejects, never throws, and never changes an item's outcome. Failures are counted and surfaced on `/health/detailed` (`fetchFailureLedger`), not propagated.
- Each row carries the store's `siteId` (or the reserved `unmatched` when no ruleset claimed the URL), the target URL, the reason class (`gone_404`, `http_429`, `challenge`, `redirect_home`, `ruleset`, …), the upstream HTTP status when a lane surfaced one, and the transport that served the fetch.
- **Stores where a 404 is ambiguous.** `gone_404` is the class that CLOSES a target as removed, so it is only used where a 404 is unambiguous. On `myfigurecollection.net` it is not: an NSFW / NSFW+ item answers 404 to a session that is not entitled (age gate, or scrape-account cookies gone stale), indistinguishably from an item that never existed. Such a row is booked `http_403` with a `denied-or-gone … session may need re-minting` message, is never retried (no retry re-mints a cookie), and goes to review instead of being auto-closed. The store list lives in one table in `src/services/recordFetchGate.ts`.
- `MFC_SESSION_CANARY_ITEM`: the item id of a KNOWN NSFW+ mfc item, used to tell those two cases apart. One 404 proves nothing; a PAIR does — a 404 on the canary item together with a 200 on ANY other mfc item within the same hour means the session has lost its entitlement. Both halves are ordinary ingest fetches, so the canary costs no extra request: the queue feeds every mfc fetch's status to it. On that pair the session is flagged stale on `/health/detailed` (`sessionCanary: {site, configured, stale, staleSince, staleReason}`, mirrored by the flat `mfcSessionStale` boolean an alert rule can key on) and one `[MFC SESSION]` line is logged — on the transition only, never per observation. The canary answering 200 clears the flag; everything else (a 404 on an ordinary item, two halves an hour apart, another store, no configured id) is inconclusive and leaves a standing flag exactly as it was. Unset/blank = the canary is off.

**Raw capture store (`PERSIST_RAW_HTML`, `PERSIST_RAW_IMAGES`):**

Captured bytes are written to a content-addressed S3-compatible bucket under the ratified `sha256-v1` key scheme — `<prefix>sha256/<aa>/<sha256hex><ext>`, where the digest is of the UNCOMPRESSED bytes and `aa` is its first two hex characters. Writes are HEAD-then-PUT and write-once; nothing is ever deleted, every op is timeout-bounded, and a store failure is swallowed-but-counted so a slow or broken bucket can never break or stall a scrape.

Two lanes, two switches, two prefixes:

| Lane | Switch | Prefix | Object |
|---|---|---|---|
| page bodies (`wire`, `dom`) | `PERSIST_RAW_HTML` | `RAW_STORE_S3_PREFIX` (`raw-html/`) | `gzip(body)`, `.html.gz`, `Content-Type: application/gzip` |
| API responses (`api`) | `PERSIST_RAW_HTML` | `RAW_STORE_S3_JSON_PREFIX` (`raw-json/`) | `gzip(body)`, `.json.gz`, `Content-Type: application/gzip` |
| images (`asset`) | `PERSIST_RAW_IMAGES` | `RAW_STORE_S3_IMAGE_PREFIX` (`raw-img/`) | the ORIGINAL bytes, unaltered — no gzip, real image `Content-Type`, extension from the magic bytes. Metadata carries `declared-content-type` plus the negotiation witnesses `content-encoding` and `vary`, so a re-encoded or transfer-encoded response is visible on the object |

- `PERSIST_RAW_HTML`: `true` enables page/API capture. Anything else (including unset) disables it silently. Enabled but incompletely configured is never a silent no-op — it logs one loud warning naming the missing variable and stays disabled.
- `PERSIST_RAW_IMAGES`: **a separate kill switch for the asset lane**, `true` (exactly) to enable, default OFF. It is independent of `PERSIST_RAW_HTML` in both directions: images are a different corpus with different volume and different rights, so turning page capture on must never start pulling binaries, and an images-only wiring (`PERSIST_RAW_IMAGES=true` with page capture off) is a supported configuration — **either** switch alone builds the real sink, and only the lane whose switch is off is refused. The refusal is at the WRITE boundary, not by convention: a lane whose switch is off is a counted skip (`skippedDisabled` / `assetSkipped.disabled`) that reaches no bucket, so a caller that forgets to consult `isImagePersistenceEnabled()` still cannot store an image. With **both** switches off the loader returns null and the process gets a `NoopCaptureSink` (intended silence); with either on but the store config incomplete, one loud warning names the switch and every missing variable.
- `RAW_STORE_S3_IMAGE_PREFIX`: bucket prefix for the asset lane. Default: `raw-img/`
- `RAW_STORE_IMAGE_MAX_BYTES`: hard ceiling on ONE **stored** image. A larger body is skipped, not truncated and not stored. It does **not** bound what is *downloaded*: by the time the sink sees a capture the body is already a Buffer and already hashed, so the fetcher that pulls an image is the layer that must reject on `Content-Length` and abort the read — this ceiling is the last line, not the first. Unset/invalid → the default; clamped to 64 MiB so a typo cannot remove the ceiling. Default: `10485760` (10 MiB)
- `RAW_STORE_CONCURRENCY`: how many store ops (a HEAD or a PUT) the sink runs at once, **across both lanes**. Captures beyond it wait in the sink's own queue rather than opening another socket. Unset/invalid → the default; clamped to `64` so a typo cannot restore the unbounded fan-out. Default: `4`
- `RAW_STORE_QUEUE_MAX_BYTES`: how many BYTES those waiting captures may hold, checked alongside the depth — whichever ceiling binds first drops the capture, and the two are counted apart (`dropped` vs `droppedBytes`) so an operator can see which one it was. A count is not a memory bound: the same 500-deep queue is ~15 MB of page bodies or up to ~5 GB of 10 MiB originals, against a 3Gi container with 2Gi of it spoken for by Chrome's `/dev/shm`. Unset/invalid → the default. Default: `268435456` (256 MiB)
- `RAW_STORE_QUEUE_MAX`: how many captures may WAIT for a slot. Beyond it a capture is **dropped** — counted as `rawStore.stats.dropped`, reported in one log line per minute (never per drop), and *told to the caller*: `capture()` answers `{admitted: false, reason: 'queueFull' | 'queueBytesFull'}` so a caller that keeps a per-url memo does not record a lost capture as done. The image capture hook acts on exactly that: a refused capture counts as `failed` with the named skip `sinkQueueFull`, and the url is **not** memoized, so the next pass retries it. A kill switch or a typed skip is *not* a refusal — the sink resolved the capture, and re-offering it would change nothing. A page body is a buffered `Buffer`, so an unbounded backlog is memory held on a scrape's behalf, and a capture that outruns the store by minutes is stale by the time it would be written. Unset/invalid → the default; clamped to `1`..`5000`, since a depth in the tens of thousands is the unbounded backlog wearing a number. Default: `500`

- `RAW_STORE_ASSET_QUEUE_SHARE`: the share of BOTH queue budgets (depth and bytes) the **asset lane** may occupy. The rest is **reserved for page bodies**, and the reservation exists because the two lanes' losses are not comparable: a page body is the provenance behind a claim already written to the spine and nothing anywhere will fetch it again, while an image is a re-fetchable blob the next crawl pass would pick up regardless. Shared first-come-first-served they are not equal claimants — when the image lane was first armed in prod (2026-09-09) the queue sat on its depth ceiling and refused **1561** captures, **≈63 of them pages**: a permanent provenance gap bought with bytes that were coming back anyway. An asset offered while the queue is at or above its share is refused with `{admitted: false, reason: 'assetReserve'}` — a refusal like any other, so the image hook still counts it `sinkQueueFull`, leaves the url un-memoized and retries next pass — and counted apart **by the budget that held it**: `rawStore.stats.assetRefusedReserveDepth` / `assetRefusedReserveBytes` (`assetRefusedReserve` is their sum), mirroring `dropped` vs `droppedBytes` and for the same reason — a depth problem wants `RAW_STORE_QUEUE_MAX` raised, a payload problem `RAW_STORE_QUEUE_MAX_BYTES`. Both feed **one** once-a-minute log line (`asset capture held back for the page reservation`) — one line per window, naming the budget that opened it and that knob, with the running totals for **both** budgets on every line, so a burst that bound on both still reads right and "the store is behind" never reads as "the reservation is working" — and with the queue depth **by lane** (`N queued = P page(s) + A asset(s)`), because the share is a share of the whole queue: pages can spend it with no asset waiting at all, and that must not read as an image backlog. The two budgets are measured differently, because their units are: **depth** is tested against what the queue holds *now* (a one-slot overshoot is one slot), while **bytes** are tested against what the queue *would* hold once this capture is added. One asset can be up to `RAW_STORE_IMAGE_MAX_BYTES` — settable as high as 64 MiB, which is exactly the quarter of the 256 MiB default budget this reservation holds — so measuring bytes on occupancy alone let four assets walk a queue from just under the share to the hard ceiling and refuse the next **page** with `queueBytesFull`, spending the whole reserve on images. The one exemption is an **empty** queue, and only on the byte side: a capture waiting behind nobody displaces nobody, so it is admitted even when it alone exceeds the share — at most one asset is ever held that way, since the next is measured against it. The full `RAW_STORE_QUEUE_MAX` / `RAW_STORE_QUEUE_MAX_BYTES` ceilings still bound the memory either way. **What the share measures is the queue** — captures *waiting* for a worker, both lanes combined. An upload already running has left the queue and holds no slot in it (the concurrency bounds what runs, the queue bounds what waits), and its bytes sit **outside** `RAW_STORE_QUEUE_MAX_BYTES`. So the sink's footprint is, in captures, `RAW_STORE_QUEUE_MAX` waiting + `RAW_STORE_CONCURRENCY` running, and in bytes `RAW_STORE_QUEUE_MAX_BYTES` + `RAW_STORE_CONCURRENCY × RAW_STORE_IMAGE_MAX_BYTES` (the most one running upload can hold): at `RAW_STORE_CONCURRENCY=12` as deployed that is 500 + 12 captures and 256 MiB + 12 × 10 MiB = **376 MiB**, of which the asset lane's share is 375 + 12 captures and 192 MiB + 120 MiB = 312 MiB. On `/health/detailed` that is `queued` (split as `queuedPages` / `queuedAssets`) beside `inFlight`, and `queuedBytes` beside the in-flight bytes it does not count — and an empty queue admits an asset however many images are uploading. Counting the running uploads against the share was tried and rejected: at `RAW_STORE_QUEUE_MAX=8` with `RAW_STORE_CONCURRENCY=8` it refuses the seventh asset with the queue empty and two workers idle. **Pages go first**: the two lanes wait in two queues and a worker takes a waiting page before any waiting asset (FIFO inside each lane), so a page admitted into the reserved tail waits behind at most one running upload — plus one aged asset when that lane's turn has come, see `RAW_STORE_ASSET_MAX_WAIT_MS` — rather than the whole image backlog. The budgets and the share are measured over the two queues combined, so priority changes no single admission decision, only who goes *next*. What it does change over time is which lane's captures stay *resident*: while pages keep coming the assets do not drain, so they keep holding their slots and their bytes, and a page can be refused `queueBytesFull` against bytes a waiting asset holds where first-come-first-served would have drained it and given them back — the page reserve `(1 − share) × RAW_STORE_QUEUE_MAX_BYTES` holds either way; what priority costs a page is the opportunistic headroom above it. `1` turns the reservation off (the old first-come-first-served admission; pages still go first). Unset/invalid → the default; clamped to `1` from above, and a `0`/negative value falls back to the default rather than closing the lane, because turning the asset lane off is `PERSIST_RAW_IMAGES`' job. Default: `0.75`
- `RAW_STORE_ASSET_MAX_WAIT_MS`: how long an asset may wait behind pages before the asset lane's oldest capture goes next. Strict pages-first let a crawler burst (~17 minutes of every hour in prod) park the whole resident asset backlog for its duration — nothing uploaded, every new asset refused `assetReserve`, and the hold line naming `RAW_STORE_QUEUE_MAX`, a knob that frees nothing because those captures were short of a worker that prefers pages, not of space. So an asset that has waited **longer than** this window goes next — **one** of them, then a page again. That alternation is the bound: out of a page burst the asset lane gets at most every other take, a page never waits behind more than one asset, and the window bounds how long the lane waits for its next *turn*, not how long every asset waits (a 375-deep backlog still drains one asset per page). The shutdown flush is exempt and stays strictly pages first. Unset/invalid → the default; clamped to `1000` from below, since a window of a few milliseconds is round-robin wearing a number. Default: `30000`

- `RAW_STORE_SHUTDOWN_FLUSH_MS`: how long `SIGTERM`/`SIGINT` waits for the queue to reach the store before exiting. Those captures were *accepted*, and they are write-once bytes with nothing behind them that would fetch the page again, so discarding them in silence is a real loss — but the wait is bounded, because a pod that will not exit is worse. The drain is **pages first**, so the budget goes to the captures nothing will fetch again and what the bound abandons is, as far as the backlog allows, images the next pass re-fetches. Priority reorders only what is *waiting*, though: a budget shorter than one PUT's p95 cannot rescue a page when every worker is mid-PUT at `SIGTERM`, because no worker frees inside it — the deployed `8000` against a measured PUT p95 of ~13 s is exactly that case, and it is a tuning note for the deployment's value, not something the sink can fix. Whatever could not be flushed is named in one log line. Default: `8000`

  The queue also closes the write-once race that concurrency opened: two captures of the same content address in flight together would both HEAD-miss and both upload the same object, so an address with an op already running is treated as a dedup rather than a second write. Both lanes share that guard — their prefixes keep the key spaces apart.

  Why the queue exists: capture used to issue its HEAD+PUT pair the moment a page was captured, so an 18-store crawl wave put hundreds of ops in flight from one pod at once. They then contended for DNS-lookup slots on libuv's 4-thread pool, for TLS handshakes, and for an event loop that the synchronous gzip was blocking — and the per-op budget, which starts when the op is issued, was spent on that contention rather than on the upload. `capture()` now ADMITS and returns (the fetch path never waits on the bucket), compression runs off the event loop, and `RAW_STORE_PUT_TIMEOUT_MS` / `RAW_STORE_IMAGE_PUT_TIMEOUT_MS` bound **the capture's whole trip to the store**. The wait for a slot is reported separately as `queueWaitP50`/`queueWaitP95` beside `headP50`/`headP95` and `putP50`/`putP95` on `/health/detailed`, so a slow lane can be read as a slow bucket or as a backlog behind a healthy one. Both op percentiles sample **failures as well as successes**: an op that spent its whole budget is precisely the one an operator needs in the tail, and a percentile built from successes only lets a lane that is timing out on every upload report the same fast p95 as a healthy one.

  **The budget cancels, and it covers the whole op.** Reaching `RAW_STORE_PUT_TIMEOUT_MS` used to mean only that the sink stopped *waiting*: the request kept its socket and kept spending the store's request budget, beside the replacement op the freed worker had already started — so `RAW_STORE_CONCURRENCY` bounded what the sink was *watching*, not what was in flight, and every op that overran made the next likelier to overrun too. The budget now **aborts the request at the socket**, so a bound op really does stop costing the store anything, and the raw-store client keeps its own connection pool capped at `RAW_STORE_CONCURRENCY` rather than sharing the process-wide agent. Two consequences an operator has to know. First, the budget is spent across the **whole capture** — its HEAD, its gzip and its PUT together, not each of them: `RAW_STORE_PUT_TIMEOUT_MS=30000` is now a true 30 s, where the per-call reading of the same number bought a 60 s worst case (and the asset lane's 60 s a 120 s one). Second, reaching it **loses the body**, where before the PUT usually still landed and was merely mis-counted. That is the better failure for a provenance store — the bucket and the counters now agree, instead of the bucket holding objects nothing recorded — but it means the budget belongs comfortably above the store's measured cost, not near it. A page body is the capture nothing will ever re-fetch; an image is the one the next pass picks up anyway, which is why the asset lane may carry the longer budget despite being the cheaper loss.

  **`timedOut`** counts the ops the budget ended — a **subset** of `failed` + `assetFailed`, not a separate bucket. "The store answered with an error" and "the store never answered" are different faults wanting different responses, and until this counter existed they arrived on the health page as the same number. It spans **both lanes**, so a rising count does not by itself say whether the page budget or the asset budget is the one being hit; read it against which of `failed` / `assetFailed` moved with it.

  **`eventLoopLagP50` / `eventLoopLagP95` / `eventLoopLagMax`** are this process's own scheduling delay, sampled four times a second while the sink has work. They are here because every latency above is wall clock read **inside** this process, so anything that keeps the process off the CPU — a long synchronous parse, a co-tenant Chrome, a cgroup CPU quota — inflates them all without the store having slowed down at all. **Read them together with `putP95`: a fat `putP95` over a flat lag is the store; a fat `putP95` over a fat lag is this pod.** `eventLoopLagMax` is a high-water mark since process start and is not redundant with the percentiles: the sampler resets its due time after each reading, so one stall of duration D leaves exactly **one** sample of ~D, and a lone sample does not move a p95 built over a 512-reading window — a 3 s stall can sit under `eventLoopLagP95: 0`. Sustained throttling *does* show in the percentiles (100 ms slices stall most 250 ms samples); a single long stall shows only in the max, and the max is what answers "was this pod stalled while that 29 s PUT was outstanding?".

  **`cpuThrottling`** (a sibling block on `/health/detailed`, not part of `rawStore`) is the kernel's own answer, read from cgroup v2 `/sys/fs/cgroup/cpu.stat`: `nrPeriods`, `nrThrottled` and `throttledUsec`. A fat lag says *this process* was slow; it cannot say whether that was the process's own doing or a quota stopping it, and those want opposite remedies — a code fix versus a limits change. These are counters rather than samples, so nothing hides in a window or below a percentile. They are **cumulative** for the life of the cgroup, which is why the block carries `readAt`: a single reading says little, two polls minus each other say everything. `{available: false}` where there is no cgroup v2 to read (dev boxes, CI); the throttle fields are absent on a cgroup with **no** `cpu.max` limit, which is "no quota set", not "no throttling observed".
- `RAW_STORE_S3_ENDPOINT` / `_REGION` / `_BUCKET` / `_PREFIX` / `_JSON_PREFIX` / `_PATH_STYLE`, `RAW_STORE_KEY_SCHEME` (only `sha256-v1` is understood — an unknown scheme fails fast at boot), `RAW_STORE_PUT_TIMEOUT_MS` (default `30000`, page lanes only — the WHOLE-op budget described above; the default matches the deployed value because a default under the store's measured cost would abort about half of all uploads and destroy those bodies), `RAW_STORE_IMAGE_PUT_TIMEOUT_MS` (default `30000` — the asset lane's own whole-op budget: an original image is up to 10 MiB against a page body's ~30 KB gzipped, so it cannot share the page budget), and the credential pair `RAW_STORE_S3_ACCESS_KEY_ID` / `RAW_STORE_S3_SECRET_ACCESS_KEY`.

On the asset lane the store's declared `Content-Type` is **advisory only** — CDNs mislabel images as `application/octet-stream`, and a challenge or error page is routinely served under the image's own content type. The MAGIC BYTES decide: `jpg`, `png`, `webp`, `gif`, `avif` (AVIF is matched on its major brand *and* its compatible-brand list, since real AVIF is commonly emitted as `mif1`/`miaf`). Sniffing types the **prefix**, not the whole body: a polyglot that is a valid GIF/JPEG header *and* a valid script is stored — which is why originals are private, never served and never shown. Both types are recorded (the sniffed one as the object's `Content-Type`, the declared one as `x-amz-meta-declared-content-type`). Anything else is a typed SKIP — counted, never stored, never thrown:

| Skip | When |
|---|---|
| `notImage` | the bytes are not one of the five formats (html, json, svg, text — an error or challenge page) |
| `tooLarge` | over `RAW_STORE_IMAGE_MAX_BYTES` |
| `empty` | a zero-length body |
| `disabled` | `PERSIST_RAW_IMAGES` is not `true` — the lane refuses the write regardless of the caller |

Asset objects carry their provenance as user metadata: `url` (the image URL), `fetched-at`, `site` (the DECLARING store, since the image usually lives on a CDN host that says nothing about whose catalogue it belongs to), `source-item` (`<site>/<itemId>`), `source-url` (the page that referenced it), `position` (its index in that page's image list), `role` (what the referencing page said the image IS, in the contract's vocabulary — the bytes cannot say whether a JPEG is a product plate or a box shot), `lane`, `declared-content-type` and `bytes`. The set is BUDGETED as a whole (S3 caps user metadata at ~2 KB of header bytes for the whole set, not per value, and both the image URL and the declared Content-Type are store-controlled): over budget, `declared-content-type`, `source-url`, `position` and `bytes` are shed in that order and the longest survivor is truncated — a degraded tag, never a lost object. Originals are stored unaltered and are **never shown** — any surfaced image is a sanitized derivative produced downstream.

Because the key is the content address, provenance metadata describes the **first** capture of those bytes only: the same press photo reused across items, variants or stores is stored once, and the second capture dedupes without rewriting the tags. The spine's capture event log — one row per *reference*, written by the caller that fetches the image — is the authoritative record of which items use an image; the bucket metadata is a convenience tag, not an index.

Op timeouts are a race, not a cancellation (the minio client takes no `AbortSignal`): a timed-out PUT is counted as a failure but may still land in the bucket, after which the next capture of those bytes dedupes. Sizing the asset budget to the payload is what keeps that from being routine.

The sink's counters (`stored` / `deduped` / `failed` / `skippedDisabled`, plus `assetStored` / `assetDeduped` / `assetSkipped` / `assetFailed`, and the queue's `queued` with its lane split `queuedPages` / `queuedAssets` beside `inFlight`) are exposed by `ObjectStoreCaptureSink.stats()` and published on `GET /health/detailed` as `rawStore: { configured, stats? }`. `configured:false` means no sink was built at all (both switches off, or an incomplete store config) — the distinction an operator needs, since an asset lane whose every body is refused as `notImage` (a CDN answering image requests with a challenge page) otherwise looks exactly like an idle one.

**MFC Cookie Security:**
- `MFC_ALLOWED_COOKIES`: Whitelist of cookie names allowed during authenticated MFC scraping
  - **Default**: `PHPSESSID,sesUID,sesDID,cf_clearance`
  - **Purpose**: Security filter that only allows known MFC session cookies
  - **Format**: Comma-separated list of cookie names (case-sensitive)
  - **Why needed**: Prevents users from accidentally or maliciously injecting arbitrary cookies
  - Users provide session cookies via the API; this env var controls which ones are actually used

**Debug Logging:**
- `DEBUG`: Enable debug namespaces (e.g., `scraper:*`, `scraper:mfc`, `scraper:browser`)
- `SERVICE_AUTH_TOKEN_DEBUG`: Show partial tokens in logs for debugging (default: false)

## Integration

Update your main application to call this service instead of direct scraping:

```javascript
// MFC scraping (use environment-specific URL)
const scraperUrl = process.env.SCRAPER_SERVICE_URL || 'http://scraper:3000';
const response = await fetch(`${scraperUrl}/scrape/mfc`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ url: mfcLink })
});

// Generic scraping
const response = await fetch(`${scraperUrl}/scrape`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    url: 'https://example.com/item/123',
    config: { imageSelector: '.product img' }
  })
});
```

## Architecture

This service runs separately from your main application to:
- Isolate browser automation resource usage
- Prevent main app crashes from scraping failures
- Allow independent scaling and updates
- Provide better browser fingerprinting

### Data Flow

```
Sync Workflow:
  validate-cookies → export-csv → parse CSV → queue items
       ↓                                          ↓
  sessionManager                          scrapeQueue (HOT/WARM/COLD)
                                                  ↓
                                          genericScraper (browser pool)
                                                  ↓
                                          extractors (company, artist, release, price)
                                                  ↓
                                          webhookClient → backend (HMAC-signed)
```

### Key Design Decisions

- **3-Tier Priority Queue**: HOT items (recently updated) are scraped first, WARM next, COLD last. Deduplication prevents redundant scrapes.
- **Session Pause/Resume**: Automatic pause after consecutive failures with configurable cooldown, plus manual resume via API.
- **HMAC Webhooks**: All callbacks to backend are signed with SHA-256 HMAC for authentication.
- **Browser Pool**: Pre-launched browsers eliminate startup delay. Fresh sessions per request prevent fingerprint accumulation.

## Performance

- **Browser Pool**: Pre-launched browsers eliminate 2-3 second startup delay
- **Fresh Sessions**: Each request gets clean browser to bypass anti-bot detection
- **Auto-Replenishment**: Pool automatically replaces used browsers in background
- **Optimized Chrome**: Container-optimized flags for minimal resource usage
- **Graceful Shutdown**: Proper browser cleanup on service termination
- **Adaptive Rate Limiting**: Queue automatically adjusts delay based on failure rates

## Adding New Sites

To add support for a new site, update `SITE_CONFIGS` in `src/services/genericScraper.ts`:

```javascript
export const SITE_CONFIGS = {
  mfc: { /* existing config */ },
  hobbylink: {
    imageSelector: '.product-main-image img',
    manufacturerSelector: '.maker-name',
    nameSelector: '.product-name h1',
    scaleSelector: '.scale-info .value',
    waitTime: 1500
  }
};
```
