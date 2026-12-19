/** The Retry-After reader (U1-2): seconds or an HTTP date, always between 60 s and 30 min. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { blockSignalsOf, saysBotCheck } from '../../services/blockSignals';
import { createHttpFetchDetailed } from '../../services/engineLookup';
import { createImpitFetchDetailed } from '../../services/impitFetch';
import { RETRY_AFTER_MAX_MS, RETRY_AFTER_MIN_MS, parseRetryAfterMs } from '../../services/retryAfter';

const NOW = Date.UTC(2026, 11, 19, 18, 0, 0);
const at = (ms: number) => new Date(NOW + ms).toUTCString();

describe('parseRetryAfterMs', () => {
  it.each([
    ['120', 120_000],
    [' 120 ', 120_000],
    ['60', 60_000],
    ['59', 60_000],
    ['0', 60_000],
    ['1799', 1_799_000],
    ['1800', 1_800_000],
    ['36000', 1_800_000],
    ['9'.repeat(400), 1_800_000],
  ])('seconds %s', (raw, ms) => {
    expect(parseRetryAfterMs(raw, NOW)).toBe(ms);
  });

  it.each([
    ['IMF-fixdate', at(120_000), 120_000],
    ['RFC 850', 'Saturday, 19-Dec-26 18:02:00 GMT', 120_000],
    ['asctime, read as GMT', 'Sat Dec 19 18:02:00 2026', 120_000],
    ['ten hours ahead', at(36_000_000), 1_800_000],
    ['10 s ahead', at(10_000), 60_000],
    ['now', at(0), 60_000],
    ['past', at(-3_600_000), 60_000],
  ])('an HTTP date: %s', (_what, raw, ms) => {
    expect(parseRetryAfterMs(raw, NOW)).toBe(ms);
  });

  it.each([
    undefined, '', '   ', '-5', '-120', '+120', '1.5', '1e3', '0x78', '120s', '120, 300', 'soon', 'Infinity', 'NaN',
    '2030-01-01T00:00:00Z', 'Sat, 99 Dec 2099 18:02:00 GMT', 'Sat, 19 Dec 2099 18:02:00 GMT (x)',
  ])('%p is garbage: 60 s', raw => {
    expect(parseRetryAfterMs(raw, NOW)).toBe(60_000);
  });

  it('its bounds are 60 s and 30 min', () => {
    expect([RETRY_AFTER_MIN_MS, RETRY_AFTER_MAX_MS]).toEqual([60_000, 1_800_000]);
  });
});

describe('blockSignalsOf: the two headers, off an untrusted bag', () => {
  it('reads a Headers-like bag and a plain record, whatever the case', () => {
    expect(blockSignalsOf(new Headers({ 'Retry-After': '120', 'CF-Mitigated': 'challenge' }))).toEqual({ retryAfter: '120', mitigated: 'challenge' });
    expect(blockSignalsOf({ 'Retry-After': '120', 'CF-Mitigated': 'challenge' })).toEqual({ retryAfter: '120', mitigated: 'challenge' });
  });

  it('absent stays absent: no key at all', () => {
    for (const bag of [undefined, null, 'text', 7, {}, new Headers(), { 'retry-after': 5, 'cf-mitigated': null }]) {
      expect(Object.keys(blockSignalsOf(bag))).toEqual([]);
    }
  });

  it('a bag that throws, or answers with junk, reads as absent', () => {
    expect(blockSignalsOf({ get: () => { throw new Error('boom'); } })).toEqual({});
    expect(blockSignalsOf({ get: () => ({ toString: () => '5' }) })).toEqual({});
    expect(blockSignalsOf(new Proxy({}, { ownKeys: () => { throw new Error('boom'); } }))).toEqual({});
  });

  it('reaches the caller through both real page transports (a server on 127.0.0.1), and only when served', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(429, req.url === '/signed' ? { 'Retry-After': '120', 'CF-Mitigated': 'challenge' } : {});
      res.end('slow down');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const store = { cookiesFor: () => undefined, userAgentFor: () => undefined } as never;
    try {
      for (const fetchDetail of [createHttpFetchDetailed({ store }), createImpitFetchDetailed(undefined, { store })]) {
        expect(await fetchDetail(`${base}/signed`)).toEqual({ body: 'slow down', status: 429, finalUrl: `${base}/signed`, retryAfter: '120', mitigated: 'challenge' });
        expect(Object.keys(await fetchDetail(`${base}/plain`)).sort()).toEqual(['body', 'finalUrl', 'status']);
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('a value is cut short', () => {
    expect(blockSignalsOf({ get: () => 'x'.repeat(10_000) }).retryAfter).toHaveLength(64);
  });

  it.each([
    ['challenge', true], [' Challenge ', true], ['challenge, challenge', true], ['block', false], ['no-challenge', false], ['', false], [undefined, false],
  ])('cf-mitigated %p says bot check: %p', (value, expected) => {
    expect(saysBotCheck(value)).toBe(expected);
  });
});
