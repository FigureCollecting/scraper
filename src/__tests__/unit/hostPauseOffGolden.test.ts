/**
 * U1: hostClockOffGolden's whole scenario again, with SCRAPE_HOST_PAUSE naming MFC. MFC's records answer
 * only 200 there, so the log must match the same fixture byte for byte.
 */
process.env.SCRAPE_HOST_PAUSE = 'myfigurecollection.net';
import './hostClockOffGolden.test';

it('the switch was on for the scenario above', () => {
  expect(process.env.SCRAPE_HOST_PAUSE).toBe('myfigurecollection.net');
});
