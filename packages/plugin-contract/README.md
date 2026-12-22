# @figurecollecting/scraper-plugin-contract

Single source of truth for the contract between the scraper engine and its
ruleset plugin packages: the `ScraperPlugin` interface family (registry,
context, engine services, site config, extraction types) plus the
`isScraperPlugin` runtime guard the plugin loader uses to validate modules.

The engine consumes this package in-repo via a `file:` dependency; plugin
packages consume the published version from GitHub Packages:

```
npm install @figurecollecting/scraper-plugin-contract
```

with an `.npmrc` scoping `@figurecollecting` to `https://npm.pkg.github.com`.

The package is types-plus-one-guard only — no engine runtime code. It compiles
to CommonJS with type declarations, so it is importable from both CJS and ESM
consumers. Publishing happens from CI (`publish-plugin-contract.yml`) when the
package changes on `develop`; npm versions are immutable, so bump `version`
here to release.

## List-page facts (0.18.0)

`ExtractionRuleset.extractListingFacts(body, url)` returns `ListingFacts` for
one store list page. The engine sends it to the spine as fc-ingest-contract
0.14.0 `ListingPage` (`SpineIngest.ReportListingPage`). Each field maps 1:1:

| `ListingFacts` (ruleset) | Proto field | Notes |
|---|---|---|
| (engine) | `ListingPage.site` | the ruleset's `siteId`, as `Source.site` |
| (engine) | `ListingPage.url` | the url asked (the hook's `url`) |
| (engine) | `ListingPage.page` | the page number asked |
| (engine) | `ListingPage.page_limit` | the `limit` of the url asked |
| (engine) | `ListingPage.read_at` | stamped once when the answer arrives; re-sent unchanged on retry |
| `outcome: 'served' \| 'unreadable'` | `ListingPage.outcome` | `SERVED` / `UNREADABLE`; `REFUSED` is the engine's, from the status |
| (engine) | `ListingPage.http_status` | the store's status |
| (engine) | `ListingPage.sweep_id` | the crawler's sweep; absent on a lone read |
| `currency?` | `ListingPage.currency` | only when the list names one; never assumed |
| (engine) | `ListingPage.ruleset_version` | the ruleset's `version` |
| `items` | `ListingPage.items` | list order; `[]` on `unreadable` |
| `items[].itemId` | `ListingItem.item_id` | equals the record read's `source.itemId` |
| `items[].platformProductId?` | `ListingItem.platform_product_id` | decimal digits |
| `items[].handle?` | `ListingItem.handle` | |
| `items[].tags` | `ListingItem.tags` (`ListingTags.values`) | required; `[]` = no tags |
| `items[].publishedAt?` | `ListingItem.published_at` | raw token |
| `items[].variants` | `ListingItem.variants` | in list order; a non-empty tuple, so a parser checks length before it builds the item |
| `items[].primaryVariantId?` | `ListingItem.primary_variant_id` | names one of `variants` |
| `variants[].variantId` | `ListingVariant.variant_id` | decimal digits |
| `variants[].title?` | `ListingVariant.title` | |
| `variants[].price?` | `ListingVariant.price` | raw token, byte-exact |
| `variants[].compareAt?` | `ListingVariant.compare_at` | raw token; absent = null |
| `variants[].available?` | `ListingVariant.available` | orders open, not "in stock" |
| `reason?` (`unreadable` only) | none | for the engine's counters and logs |

An absent optional field stays absent on the wire. A product the parser
cannot read whole (no id, no variants, no tags key, a repeated id) makes the
page `unreadable` with no items; it is never dropped from a `served` page.
