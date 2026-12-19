/**
 * U2 simulation (U2-6, and the hard limits under every condition): the real HostClock, ChallengeCooldown,
 * observeGate (U1's decisions) and AdaptivePace with its HostRateLimiter, driven by a serial single-flight
 * loop on a simulated clock: no timers, no network. The site is synthetic and seeded, after the strategist's
 * pacer_sim.py (~/tmp/mfc-rate2/review/sim/): healthy, slow spells, a hidden limit of 600 an hour, a 60 minute
 * outage, bot checks, dead pages. 5 seeds per condition, MFC's deployed jitter of 2000 ms; seed 5 also wakes
 * up to 1500 ms late from every wait. Each check prints what it measured.
 */
import { CLEAN, CLOUDFLARE, MFC } from '../helpers/hostPauseHarness';
import { AdaptivePace, PACE, startAdaptivePace } from '../../services/adaptivePace';
import { ChallengeCooldown } from '../../services/challengeCooldown';
import { observeGate } from '../../services/gateSignal';
import { HostClock, parseHostClockScope } from '../../services/hostClock';
import { hostPause } from '../../services/hostPause';
import { paceOutcomeOf } from '../../services/adaptivePace';
import { deriveStream, type Rng } from '../../services/poolSelect';

const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const SEEDS = [1, 2, 3, 4, 5];
const JITTER = 2000;
const FIXED_MS = 6000;

type Kind = 'healthy' | 'spells' | 'limit_600' | 'outage' | 'block' | 'dead_0.5';
interface Answer { status: number; body: string; ms: number; challenge?: boolean }

/** The synthetic site (pacer_sim.py's World, plus the final sim's outage and dead pages). */
class World {
  private tokens: number;
  private last = 0;
  private readonly dead = new Map<number, boolean>();
  constructor(private readonly kind: Kind, private readonly rng: Rng, private readonly deadRng: Rng) {
    this.tokens = kind === 'limit_600' ? 10 : 3;
  }
  private between(lo: number, hi: number): number {
    return lo + this.rng() * (hi - lo);
  }
  private take(t: number, perHour: number, burst: number): boolean {
    this.tokens = Math.min(burst, this.tokens + ((t - this.last) * perHour) / HOUR);
    this.last = t;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
  private inSpell(t: number): boolean {
    return this.kind === 'spells' && t >= 2 * HOUR && (t - 2 * HOUR) % (3 * HOUR) < 20 * MIN;
  }
  answer(t: number, figure: number): Answer {
    const ok = (lo = 300, hi = 900): Answer => ({ status: 200, body: CLEAN, ms: this.between(lo, hi) });
    const soft = (): Answer => ({ status: 503, body: '', ms: this.between(200, 1000) });
    if (this.kind === 'block' && t >= 2 * HOUR) return { status: 200, body: CLOUDFLARE, ms: this.between(200, 600), challenge: true };
    if (this.kind === 'outage' && t >= 2 * HOUR && t < 3 * HOUR) return soft();
    if (this.kind === 'limit_600') return this.take(t, 600, 10) ? ok() : soft();
    if (this.kind === 'spells') {
      if (this.inSpell(t)) {
        if (this.take(t, 240, 3)) return ok(2000, 5000);
        return this.rng() < 0.5 ? ok(9000, 15000) : soft();
      }
      this.tokens = 3;
      this.last = t;
    }
    if (this.kind === 'dead_0.5') {
      if (!this.dead.has(figure)) this.dead.set(figure, this.deadRng() < 0.005);
      if (this.dead.get(figure)) return { status: 500, body: 'x', ms: this.between(200, 1000) };
    }
    return ok();
  }
}

interface Sent { at: number; read: boolean; gap: number }
interface Run { sends: Sent[]; pace: AdaptivePace; failed: number; maxAttemptsSeen: number }

/** One seed of one condition: a backlog that never empties, one request in flight, the real rules. */
function simulate(kind: Kind, seed: number, hours: number, floorMs: number): Run {
  process.env.SCRAPE_HOST_PAUSE = MFC;
  let t = 0;
  const now = () => t;
  const late = seed === 5 ? deriveStream(seed, MFC, 'late') : undefined;
  const clock = new HostClock(parseHostClockScope(MFC), MFC, { jitterMs: () => JITTER, jitterRng: () => deriveStream(seed, MFC, 'jitter') });
  const cooldown = new ChallengeCooldown({ now, windowMs: 30 * MIN });
  const store = { durable: true, saved: [] as Array<{ host: string; arm: number; at: number }>, saveLatch(host: string, arm: number, at: number) { this.saved.push({ host, arm, at }); }, latches: () => [] };
  let pace: AdaptivePace | undefined;
  clock.setFloorSource(host => (host === MFC ? (pace?.floorMs(MFC, undefined, FIXED_MS) ?? FIXED_MS) : undefined));
  process.env.CATALOG_STORE_TIMEOUT_MS = '60000'; // deployed: list pages wait for the clock, a requirement of the pace
  pace = startAdaptivePace({ raw: `${MFC}=${floorMs}:30000@1`, clock, cooldown, store, pauseCovers: h => hostPause().covers(h), now }).pace;
  delete process.env.CATALOG_STORE_TIMEOUT_MS;
  if (!pace.covers(MFC)) throw new Error('the pace did not switch on');
  const world = new World(kind, deriveStream(seed, MFC, 'world'), deriveStream(seed, MFC, 'dead'));
  const retries: Array<{ figure: number; attempts: number; at: number }> = [];
  const sends: Sent[] = [];
  let fresh = 0;
  let failed = 0;
  let maxAttemptsSeen = 0;
  const sleep = (ms: number) => { t += ms + (late ? Math.floor(late() * 1500) : 0); };
  const horizon = hours * HOUR;
  while (t < horizon) {
    if (cooldown.isOpen(MFC)) {
      sleep(cooldown.remaining(MFC));
      continue;
    }
    const due = retries.findIndex(r => r.at <= t);
    const job = due >= 0 ? retries.splice(due, 1)[0] : { figure: fresh++, attempts: 0, at: t };
    const url = `https://${MFC}/item/${job.figure}`;
    for (;;) {
      const floor = pace.floorMs(MFC, url, FIXED_MS);
      const wait = clock.tryAcquire(MFC, t, floor);
      if (wait <= 0) break;
      sleep(wait);
    }
    if (cooldown.isOpen(MFC) || !cooldown.claimTrial(MFC)) {
      if (job.attempts > 0 || due >= 0) retries.unshift(job); else fresh--;
      continue;
    }
    const floor = pace.floorMs(MFC, url, FIXED_MS);
    clock.settle(MFC, t, floor);
    clock.recordSend(MFC, 'queue', t);
    const waited = clock.lastSendWaited(MFC);
    const answer = world.answer(t, job.figure);
    sends.push({ at: t, read: answer.status === 200 && answer.challenge !== true, gap: pace.gapMs(MFC) as number });
    maxAttemptsSeen = Math.max(maxAttemptsSeen, job.attempts + 1);
    t += Math.round(answer.ms);
    const verdict = observeGate({ cooldown, store: { cookiesFor: () => undefined } as any }, {
      url, host: MFC, lane: 'impersonate', searchFetch: { transport: 'impersonate', egress: 'residential' } as any,
      status: answer.status, body: answer.body, ...(answer.challenge ? { challenge: true } : {}),
    });
    if (verdict === 'challenge') {
      failed++;
      continue;
    }
    const outcome = paceOutcomeOf({ status: answer.status, body: answer.body, ms: answer.ms, waited });
    pace.noteAnswer(MFC, String(job.figure), job.attempts === 0, outcome);
    if (outcome !== 'failure') continue;
    if (job.attempts + 1 < 3) retries.push({ figure: job.figure, attempts: job.attempts + 1, at: t + PACE.retryWaitMs });
    else failed++;
  }
  delete process.env.SCRAPE_HOST_PAUSE;
  return { sends, pace, failed, maxAttemptsSeen };
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
function maxInWindow(times: number[], width: number): number {
  let best = 0;
  let lo = 0;
  for (let hi = 0; hi < times.length; hi++) {
    while (times[hi] - times[lo] >= width) lo++;
    best = Math.max(best, hi - lo + 1);
  }
  return best;
}
const perHour = (sends: Sent[], hours: number, read = true) =>
  Array.from({ length: hours }, (_, h) => sends.filter(s => Math.floor(s.at / HOUR) === h && (!read || s.read)).length);
const report = (what: string, value: unknown) => process.stdout.write(`[SIM] ${what}: ${JSON.stringify(value)}\n`);

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
jest.setTimeout(300_000);

describe.each([5000, 4000, 3000])('floor %i ms', floorMs => {
  it.each(['healthy', 'spells', 'limit_600', 'dead_0.5'] as Kind[])('%s, 24 h: never under the floor, never over 900 an hour; reads an hour by hour', kind => {
    const runs = SEEDS.map(seed => simulate(kind, seed, 24, floorMs));
    const hourly = Array.from({ length: 24 }, (_, h) => Math.round(mean(runs.map(r => perHour(r.sends, 24)[h]))));
    const minGap = Math.min(...runs.map(r => Math.min(...r.sends.slice(1).map((s, i) => s.at - r.sends[i].at))));
    const most = Math.max(...runs.map(r => maxInWindow(r.sends.map(s => s.at), HOUR)));
    const fromHour4 = mean(runs.map(r => mean(perHour(r.sends, 24).slice(4))));
    report(`floor ${floorMs} ${kind}: reads/h by hour (mean of 5 seeds)`, hourly);
    report(`floor ${floorMs} ${kind}: reads/h from hour 4, smallest gap, most in any 60 min, most attempts of one figure`, [Math.round(fromHour4), minGap, most, Math.max(...runs.map(r => r.maxAttemptsSeen))]);
    expect(minGap).toBeGreaterThanOrEqual(floorMs);
    expect(most).toBeLessThanOrEqual(PACE.sendCap);
    expect(Math.max(...runs.map(r => r.maxAttemptsSeen))).toBeLessThanOrEqual(3);
    if (kind === 'dead_0.5' && floorMs === 3000) expect(fromHour4).toBeGreaterThanOrEqual(650); // U2-6
    if (kind === 'healthy') expect(fromHour4).toBeGreaterThan(3_600_000 / (floorMs + JITTER) * 0.9);
  });
});

describe('outage and bot check (floor 3000)', () => {
  it('a 60 minute outage of 503s costs at most 10 sends; it does not latch', () => {
    const runs = SEEDS.map(seed => simulate('outage', seed, 6, 3000));
    const inOutage = runs.map(r => r.sends.filter(s => s.at >= 2 * HOUR && s.at < 3 * HOUR).length);
    report('sends in the outage hour, per seed', inOutage);
    report('reads/h by hour, seed 1', perHour(runs[0].sends, 6));
    for (const n of inOutage) expect(n).toBeLessThanOrEqual(10);
    for (const r of runs) expect(r.pace.view(MFC, 0, 0)?.latched).toBe(false);
  });

  it('bot checks from hour 2: 30 minutes of silence, then never a gap under 7000', () => {
    const runs = SEEDS.map(seed => simulate('block', seed, 12, 3000));
    for (const r of runs) {
      const first = r.sends.findIndex(s => s.at >= 2 * HOUR);
      const after = r.sends.slice(first);
      const gaps = after.slice(1).map((s, i) => s.at - after[i].at);
      report('bot pages sent in 10 h, silence after the first (min), smallest gap after', [after.length, (after[1].at - after[0].at) / MIN, Math.min(...gaps)]);
      expect(after[1].at - after[0].at).toBeGreaterThanOrEqual(30 * MIN);
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(PACE.latchedGapMs);
      expect(r.pace.view(MFC, 0, 0)?.latched).toBe(true);
    }
  });
});
