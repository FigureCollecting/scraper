import { jest } from '@jest/globals';
import { readFileSync } from 'fs';
import { join } from 'path';
import puppeteer from 'puppeteer';
import type { Browser } from 'puppeteer';
import { BrowserPool } from '../../services/genericScraper';
import type { GatedBrowserProof } from '../../services/gatedBrowsers';

/**
 * A7: replay the residential lane's 2026-11-29 08:24Z .. 12-01 14:00Z timeline (times only, taken
 * from the redacted pod log) through the relaunch policy on a fake clock. Every logged lane event is
 * a fetch arriving at getGatedBrowser; the cooldown windows are the ones the catalog opened; every
 * proof fails, as all 25 did. Production sent 25 proofs, 19 of them into an open anitoys cooldown.
 */
interface Timeline {
  arrivals: string[];
  cooldowns: Array<{ host: string; at: string; minutes: number }>;
  clears: Array<{ host: string; at: string }>;
  otherChallenges: string[];
  tabs: Record<string, number>;
  firstNavigationRetries: string[];
  proofs: string[];
}

const timeline = JSON.parse(
  readFileSync(join(__dirname, '../fixtures/browserLaneTimeline-1129-1201.json'), 'utf8'),
) as Timeline;

/** Cooling windows per normalised host. hobby-genki was already cooling when the log starts (181 min left at 08:30:26). */
function coolingWindows(): Array<{ host: string; from: number; until: number }> {
  const windows = [{ host: 'hobby-genki.com', from: Date.parse('2026-11-29T08:00:00Z'), until: Date.parse('2026-11-29T11:31:26Z') }];
  for (const c of timeline.cooldowns) {
    const from = Date.parse(c.at);
    windows.push({ host: c.host, from, until: from + c.minutes * 60_000 });
  }
  for (const c of timeline.clears) {
    const at = Date.parse(c.at);
    for (const w of windows) if (w.host === c.host && w.from <= at && at < w.until) w.until = at;
  }
  return windows;
}

const normalise = (host: string): string => host.replace(/^www\./, '');

describe('A7 timeline replay of the relaunch proof', () => {
  const PROXY = 'socks5://127.0.0.1:1055';
  const ANITOYS = 'www.anitoysgk.com';

  beforeEach(async () => {
    await BrowserPool.reset();
    BrowserPool.readGatedCgroupLimitBytes = async () => undefined;
    BrowserPool.readGatedTreeMemory = async () => ({ bytes: 200 * 1024 * 1024, method: 'pss-rollup', processes: 9 });
    process.env.BROWSER_LAUNCH_MODE = 'clean-headful';
    jest.mocked(puppeteer.launch).mockImplementation(async () => ({
      newPage: jest.fn<(...a: any[]) => any>(),
      close: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
      process: jest.fn(() => ({ pid: 424242 })),
      cookies: jest.fn<(...a: any[]) => any>().mockResolvedValue([]),
      setCookie: jest.fn<(...a: any[]) => any>().mockResolvedValue(undefined),
      connected: true,
    } as unknown as Browser));
  });

  afterEach(async () => {
    jest.useRealTimers();
    await BrowserPool.reset();
  });

  const windows = coolingWindows();
  const cooling = (host: string, at: number): boolean =>
    windows.some((w) => normalise(w.host) === normalise(host) && w.from <= at && at < w.until);

  /** Drive `arrivals` through the pool on a fake clock; returns the proof send times. */
  async function replay(arrivals: number[]): Promise<number[]> {
    jest.useFakeTimers({ now: Date.parse('2026-11-29T08:30:17Z') });
    const first = await BrowserPool.getGatedBrowser('residential', PROXY);
    // anitoys declares a session prime; its 09:30 prime cleared (16 good tabs followed).
    first.primedHosts.set(ANITOYS, 'https://www.anitoysgk.com/');

    const proofs: number[] = [];
    const prove = Object.assign(
      async () => { proofs.push(Date.now()); return false; },
      { cooling: (host: string) => cooling(host, Date.now()) },
    ) as unknown as GatedBrowserProof;

    for (const at of [...arrivals].sort((a, b) => a - b)) {
      if (at < Date.now()) continue;
      jest.setSystemTime(at);
      await BrowserPool.getGatedBrowser('residential', PROXY, prove);
      await BrowserPool.settleGatedRelaunches();
    }
    return proofs;
  }

  it('sends no proof into a cooldown, and fewer sends than production, even counting every unattributed challenge as a lane arrival', async () => {
    const proofs = await replay([...timeline.arrivals, ...timeline.otherChallenges].map(Date.parse));
    process.stdout.write(
      `A7 sensitivity (+${timeline.otherChallenges.length} unattributed arrivals): head proofs=${proofs.length} ` +
      `(in cooldown ${proofs.filter((at) => cooling(ANITOYS, at)).length})\n`,
    );
    expect(proofs.filter((at) => cooling(ANITOYS, at))).toEqual([]);
    expect(proofs.length).toBeLessThan(timeline.proofs.length);
  });

  it('sends no proof into a cooldown and no more proofs than production did', async () => {
    const proofs = await replay(timeline.arrivals.map(Date.parse));

    const baseProofs = timeline.proofs.length;
    const baseInCooldown = timeline.proofs.filter((at) => cooling(ANITOYS, Date.parse(at))).length;
    const headInCooldown = proofs.filter((at) => cooling(ANITOYS, at)).length;

    // The visit sends both policies share: every logged tab (the two first-navigation retries are
    // tabs too) plus anitoys' one prime at 08:30. U1 adds at most anitoys' re-prime at 09:30 (its 08:30
    // prime ended unresolved, so 5d no longer counts it as primed).
    const visits = Object.values(timeline.tabs).reduce((a, b) => a + b, 0) + 1;
    const base = visits + baseProofs;
    const head = visits + 1 + proofs.length;

    // eslint-disable-next-line no-console
    process.stdout.write(
      `A7 replay: proofs base=${baseProofs} (in cooldown ${baseInCooldown}) head=${proofs.length} (in cooldown ${headInCooldown}); ` +
      `anitoys+hobby-genki sends base=${base} head=${head}; head proof times ${proofs.map((t) => new Date(t).toISOString()).join(',')}\n`,
    );

    expect(baseProofs).toBe(25);
    expect(baseInCooldown).toBe(19);
    expect(headInCooldown).toBe(0);
    expect(proofs.length).toBeLessThanOrEqual(baseProofs);
    expect(head).toBeLessThanOrEqual(base);
  });
});
