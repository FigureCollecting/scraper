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
    // U2 (SCRAPE_ADAPTIVE_PACE, off by default): the pace's cap, applied floors and observer view; the unused
    // lastSendAt removed (MFC-RATE2 round 2, N2). Reviewed under MFC-RATE2 U2 rounds 1-2.
    ['hostClock.ts', 'ccc69d58eaf9d965ea947d54548f5302f5a25ac30a663c95eca3119a3d65ac12'],
    // Browser check: the one-trial rule after a stop also holds a host that is on no list (oneFirst). It only adds
    // waiting; no floor, cap or window moved.
    ['hostClockSend.ts', 'a1039dcc9925e35a9b3c03842b3bb597217861fc12c8ea2e489998dd4f941d5d'],
    // The cooldown windows, their doubling ladder, the 6 h ceiling and BROWSER_LANE_MIN_WINDOW_MS.
    // U2 (SCRAPE_ADAPTIVE_PACE, off by default): the window listener (bot check, stop, pause, refusal) the pace
    // reads. Politeness review: MFC-RATE2 U2 challenger rounds CHAL-U2-R1..R3 (verdict PASS), rulings RULING-U2-R1/R2.
    // Browser check: oneFirst() added (a read of two existing facts); the windows and the ladder are unchanged.
    ['challengeCooldown.ts', '19293efb3ce1e73c0cb1cc87c3017d0e031dc1cb6cf838681abc29626d898ca3'],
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
