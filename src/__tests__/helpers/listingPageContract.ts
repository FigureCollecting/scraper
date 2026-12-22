/**
 * Test helper (U6): the STRUCTURAL faults ingest-contract 0.14.0 names for ReportListingPage (the SpineIngest
 * comment and the ListingPage fields), mirrored from the proto. A page with any of them is refused whole with
 * INVALID_ARGUMENT by the spine. The spine's own checker is not imported (no sibling service in CI); the
 * challenger runs the real one once (L13).
 */
import { ListingPageOutcome, type ListingPage } from '@figurecollecting/ingest-contract';

/** The spine's cap on a sweep id. */
const MAX_SWEEP_ID = 128;

export function listingPageFaults(page: ListingPage): string[] {
  const faults: string[] = [];
  if (page.site === '') faults.push('empty site');
  if (page.url === '') faults.push('empty url');
  if (page.page === 0) faults.push('page 0');
  if (page.pageLimit === 0 || page.pageLimit > 250) faults.push('page_limit outside 1..250');
  if (page.items.length > 250 || page.items.length > page.pageLimit) faults.push('more items than allowed');
  if (page.outcome === ListingPageOutcome.UNSPECIFIED) faults.push('outcome unspecified');
  if (page.outcome !== ListingPageOutcome.SERVED && page.items.length > 0) faults.push('items on a page that was not served');
  if (page.httpStatus === 0) faults.push('http_status 0');
  if (page.outcome === ListingPageOutcome.SERVED && (page.httpStatus < 200 || page.httpStatus > 299)) faults.push('SERVED without a 2xx');
  if (page.readAt === '' || !Number.isFinite(Date.parse(page.readAt))) faults.push('read_at does not parse');
  if (page.sweepId !== undefined && (page.sweepId === '' || page.sweepId.length > MAX_SWEEP_ID)) faults.push('sweep_id empty or too long');
  const ids = new Set<string>();
  for (const item of page.items) {
    if (item.itemId === '' || ids.has(item.itemId)) faults.push(`empty or repeated item_id ${JSON.stringify(item.itemId)}`);
    ids.add(item.itemId);
    if (item.tags === undefined) faults.push(`absent tags on ${item.itemId}`);
    if (item.variants.length === 0) faults.push(`no variants on ${item.itemId}`);
    const vids = new Set<string>();
    for (const v of item.variants) {
      if (v.variantId === '' || vids.has(v.variantId)) faults.push(`empty or repeated variant_id on ${item.itemId}`);
      vids.add(v.variantId);
    }
    if (item.primaryVariantId !== undefined && !vids.has(item.primaryVariantId)) faults.push(`primary_variant_id names none of ${item.itemId}'s variants`);
  }
  return faults;
}
