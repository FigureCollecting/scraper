/**
 * U6 L9: with SCRAPE_CATALOG_REPORT_LISTS unset (or empty, or without INGEST_BASE_URL) no Connect transport is
 * built at all; armed, exactly one, on INGEST_BASE_URL over HTTP/1.1. The transport factory is spied on, not faked.
 */
jest.mock('@connectrpc/connect-node', () => {
  const actual = jest.requireActual('@connectrpc/connect-node');
  return { ...actual, createConnectTransport: jest.fn(actual.createConnectTransport) };
});

import { createConnectTransport } from '@connectrpc/connect-node';
import express from 'express';
import request from 'supertest';
import { assembleCatalog } from '../../driver/assembleCatalog';
import { buildProfileRegistry } from '../../driver/profileRegistry';
import { createCatalogRoute } from '../../routes/catalog';
import { ChallengeCooldown } from '../../services/challengeCooldown';
import { getListingReport, setListingReport, LIST_REPORT_ENV } from '../../services/listingReport';
import { SHOP_HOST as HOST, listBody, strictFacts } from '../helpers/listingFactsRuleset';

const built = createConnectTransport as jest.Mock;

beforeEach(() => {
  built.mockClear();
  setListingReport(null);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { setListingReport(null); delete process.env[LIST_REPORT_ENV]; jest.restoreAllMocks(); });

it.each([
  ['unset', {}],
  ['empty', { [LIST_REPORT_ENV]: '' }],
  ['blank', { [LIST_REPORT_ENV]: ' , ' }],
  ['armed without INGEST_BASE_URL', { [LIST_REPORT_ENV]: 'shop' }],
])('%s: no transport is built, and /catalog runs through the process default', async (_name, env) => {
  Object.assign(process.env, env);
  const catalog = assembleCatalog({
    profiles: buildProfileRegistry([{
      siteId: 'shop', name: 'shop', domains: [HOST], requiresBrowser: false, allowedCookies: [], searchFetch: { transport: 'http' },
      rateLimit: { domain: HOST, baseDelayMs: 0, minDelayMs: 0, maxDelayMs: 100, backoffMultiplier: 2, recoveryDivisor: 2, successThreshold: 3 },
      retrieval: { byListing: { urlTemplate: `https://${HOST}/products.json?limit=250&page={page}`, order: 'newest' } },
    } as any]),
    getRulesetForUrl: () => ({ siteId: 'shop', version: '1', extract: jest.fn(), validate: jest.fn(), extractListing: () => ({ items: [] }), extractListingFacts: strictFacts }) as any,
    fetchSearch: jest.fn() as any,
    fetchSearchDetail: (async () => ({ status: 200, body: listBody(2) })) as any,
    challengeCooldown: new ChallengeCooldown({ now: () => 0, windowMs: 1 }),
    cfCookieStore: { cookiesFor: () => undefined, markStale: jest.fn(), markFresh: jest.fn() } as any,
  });
  const app = express();
  app.use('/', createCatalogRoute(catalog));
  expect((await request(app).get('/catalog?store=shop&page=1').set({ 'x-list-sweep': '2026-12-22T10:30:00.000Z' })).status).toBe(200);
  expect(getListingReport()).toBeUndefined();
  expect(built).not.toHaveBeenCalled();
});

it('armed: exactly one transport, on INGEST_BASE_URL over HTTP/1.1', () => {
  const report = getListingReport({ [LIST_REPORT_ENV]: 'shop', INGEST_BASE_URL: 'http://127.0.0.1:1' });
  expect(report?.covers('shop')).toBe(true);
  expect(built).toHaveBeenCalledTimes(1);
  expect(built.mock.calls[0][0]).toMatchObject({ baseUrl: 'http://127.0.0.1:1', httpVersion: '1.1' });
  getListingReport();
  expect(built).toHaveBeenCalledTimes(1);
});
