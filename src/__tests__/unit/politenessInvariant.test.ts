import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { BROWSER_LANE_MIN_WINDOW_MS } from '../../services/challengeCooldown';
import {
  GATED_BROWSER_MAX_AGE_MS,
  GATED_BROWSER_MIN_RELAUNCH_INTERVAL_MS,
  GATED_NAV_FAILURE_STREAK,
  GATED_RELAUNCH_BACKOFF_CAP_MS,
  GATED_RELAUNCH_GRACE_MS,
  GATED_RELAUNCH_RETRY_MS,
  MAX_CONCURRENT_PAGES_PER_HOST,
} from '../../services/gatedBrowsers';

/**
 * THE POLITENESS INVARIANT (browser lane U1, A6). The browser-lane work may change WHEN the lane
 * spends a request it was already entitled to (a proof skipped in a cooldown, one evidence-gated
 * re-navigation at the host floor), never HOW FAST a host may be asked: the per-host send floors,
 * the host clock, the cooldown windows and their ladder, the browser-lane minimum window and the
 * retry counts are pinned here. A change to any of them fails this test on purpose — that change
 * needs its own politeness review, after which the pin is updated in the same commit.
 */
describe('politeness invariant', () => {
  const services = join(__dirname, '../../services');
  const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
  const file = (name: string): string => readFileSync(join(services, name), 'utf8');

  it.each([
    // The host clock: per-host floors, caps, windows and the send block itself.
    ['hostClock.ts', '89cae9f2d1d58787fbf79703f480739013f3a71e6128114b77c82fc168632d8d'],
    ['hostClockSend.ts', 'a5144740c39c83af5bcdde76eb08b688e5ff70f3c791193d4330430af203e9a0'],
    // The cooldown windows, their doubling ladder, the 6 h ceiling and BROWSER_LANE_MIN_WINDOW_MS.
    ['challengeCooldown.ts', 'af14a524f4063bf600853355f2f76606a17d7c8a092db53b28efcce0d17fbf2d'],
  ])('leaves %s byte-identical', (name, pinned) => {
    expect(sha(file(name))).toBe(pinned);
  });

  it('leaves the queue rate limits, retry count and per-host floors unchanged', () => {
    const source = file('scrapeQueue.ts');
    const rateLimit = /const RATE_LIMIT = \{[\s\S]*?\} as const;/.exec(source)?.[0];
    expect(rateLimit).toBeDefined();
    expect(sha(rateLimit!)).toBe('83bf48595185ae79d7143c535ccff84bf5df1eec3d84d39e3ddae3efb29c30db');
    // Whole declaration lines: a changed value cannot hide behind the old text left in a comment.
    expect(source.match(/^const DEFAULT_HOST_BASE_FLOOR_MS = .*$/gm)).toEqual(['const DEFAULT_HOST_BASE_FLOOR_MS = 4000;']);
    expect(source.match(/^const DEFAULT_HOST_HARD_FLOOR_MS = .*$/gm)).toEqual(['const DEFAULT_HOST_HARD_FLOOR_MS = 1000;']);
  });

  it('leaves the browser lane window and the relaunch rate limiter unchanged', () => {
    expect(BROWSER_LANE_MIN_WINDOW_MS).toBe(3 * 60 * 60_000);
    expect(GATED_BROWSER_MAX_AGE_MS).toBe(12 * 60 * 60_000);
    expect(GATED_BROWSER_MIN_RELAUNCH_INTERVAL_MS).toBe(30 * 60_000);
    expect(GATED_RELAUNCH_GRACE_MS).toBe(2 * 60_000);
    expect(GATED_RELAUNCH_BACKOFF_CAP_MS).toBe(4 * 60 * 60_000);
    expect(GATED_NAV_FAILURE_STREAK).toBe(3);
    expect(GATED_RELAUNCH_RETRY_MS).toBe(5 * 60_000);
    expect(MAX_CONCURRENT_PAGES_PER_HOST).toBe(2);
  });
});
