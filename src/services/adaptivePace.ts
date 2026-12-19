/**
 * adaptivePace — SCRAPE_ADAPTIVE_PACE (U2): MFC's figure pages paced by an adaptive gap, OFF by default.
 *
 *   SCRAPE_ADAPTIVE_PACE="<MFC's host>=5000:30000@1"   host=floorMs:ceilingMs@arm (the README names the host)
 *
 * Unset, `off` or invalid: every host keeps its fixed gap (MFC 6000 ms), exactly as before. The host must
 * also be on the shared clock (SCRAPE_HOST_CLOCK), be a pause host (SCRAPE_HOST_PAUSE), have its list pages
 * WAIT for the clock (a list page sent at once would land inside the gap), and the queue store must be
 * durable (it keeps the latch). Otherwise the pace stays off for it, with a warning.
 *
 * What it does, for a covered host:
 *   - THE GAP. Only a queue send whose path is exactly /item/<digits> uses it; every other send to the host
 *     keeps its fixed floor, and the clock keeps the larger of two neighbouring floors. The gap starts at
 *     6000 ms, is HostRateLimiter's: x1.38 on a figure's FIRST failure (5xx, timeout, network error, empty
 *     page, 429, an answer over 8 s), x0.68 after 20 successes in a row (a clean page the clock had held
 *     back) and at least 5 minutes since the last change, within [floor, ceiling]. A 404, 410, a bounce
 *     home, our own parser or spine failing and a figure put back are neutral.
 *   - THE LADDER. 3 different figures failing in the last 20 figure answers pause the host (ChallengeCooldown
 *     .hold, so figures wait and every caller stops) for 1 minute; again within 15 minutes of that pause's
 *     end, 5; again within 60 minutes, 30. After ANY pause or stop of the host the gap is
 *     max(gap x1.38, 6000).
 *   - THE CAP. At most 900 sends in any sliding 60 minutes, every caller counted (HostClock).
 *   - IDLE. With no send to the host for 15 minutes the gap is back to at least 6000.
 *   - THE LATCH. A bot check from ANY caller (ChallengeCooldown.open; a stop from 5xx answers is not one)
 *     sets every send to the host to 7000 ms, saved with the arm number in force. It holds while the
 *     variable's arm equals the saved one: re-arming is changing @1 to @2 by hand.
 *   - A restart starts at 6000 ms; only the latch is saved. A figure that failed is not sent again for
 *     10 minutes (the queue; in memory only).
 */
import type { ChallengeCooldown, WindowKind } from './challengeCooldown.js';
import { HostRateLimiter } from '../driver/hostRateLimiter.js';
import { resolveCatalogStoreTimeoutMs } from '../driver/catalogStoreTimeout.js';
import { isEmptyBody } from './gateSignal.js';
import { normalizeClockHost, type HostClock } from './hostClock.js';
import { isBareHostname } from './hostSelect.js';
import { transportFailureOf } from './answerCount.js';

export const ADAPTIVE_PACE_ENV = 'SCRAPE_ADAPTIVE_PACE';

/** The fixed numbers (brief section 3). */
export const PACE = Object.freeze({
  startMs: 6000,
  upFactor: 1.38,
  downFactor: 0.68,
  successesPerStep: 20,
  minStepMs: 5 * 60_000,
  lowestFloorMs: 3000,
  lowestCeilingMs: 6000,
  highestCeilingMs: 600_000,
  sendCap: 900,
  capWindowMs: 60 * 60_000,
  pausesMs: Object.freeze([60_000, 5 * 60_000, 30 * 60_000]),
  secondPauseWithinMs: 15 * 60_000,
  thirdPauseWithinMs: 60 * 60_000,
  ladderAnswers: 20,
  ladderFigures: 3,
  afterPauseMs: 6000,
  latchedGapMs: 7000,
  idleMs: 15 * 60_000,
  slowAnswerMs: 8000,
  retryWaitMs: 10 * 60_000,
});

/** One host's setting, as read from the variable. */
export interface PaceSetting {
  host: string;
  floorMs: number;
  ceilingMs: number;
  arm: number;
}

/** The `pace` block of a covered host in /health/detailed's hostClock view. */
export interface PaceView {
  gapMs: number;
  floorMs: number;
  ceilingMs: number;
  latched: boolean;
  arm: number;
  /** Pauses and stops of the host that began in the trailing 60 minutes. */
  pauses60m: number;
  /** Sends to the host in the trailing 60 minutes, every caller (the cap is 900). */
  capUsed60m: number;
}

export type PaceOutcome = 'success' | 'failure' | 'neutral';

/** A saved latch: the host, the arm in force when it was set (-1 = unreadable), and when. */
export interface SavedLatch {
  host: string;
  arm: number;
  at: number;
}

/** What the pace needs of the queue store. */
export interface PaceLatchStore {
  readonly durable: boolean;
  saveLatch?(host: string, arm: number, at: number): void;
  latches?(): SavedLatch[];
}

const WHOLE = /^\d+$/;

/** Read `host=floor:ceiling@arm[,...]`. Unset, blank and `off` read as no host; a bad entry is ignored with one warning. */
export function parseAdaptivePace(raw: string | undefined): { settings: PaceSetting[]; warnings: string[] } {
  const settings: PaceSetting[] = [];
  const warnings: string[] = [];
  const value = (raw ?? '').trim();
  if (value === '' || value.toLowerCase() === 'off') return { settings, warnings };
  const warn = (entry: string, why: string) => warnings.push(`[PACE] WARN ${ADAPTIVE_PACE_ENV} entry "${entry.slice(0, 120)}" ${why}`);
  for (const entry of value.split(',').map(part => part.trim())) {
    if (entry === '') continue;
    const match = /^([^=]+)=(\d+):(\d+)@(\d+)$/.exec(entry);
    if (match === null) {
      warn(entry, 'is not host=floorMs:ceilingMs@arm with whole numbers; ignored');
      continue;
    }
    const host = normalizeClockHost(match[1]);
    const [floorIn, ceilingIn, arm] = [match[2], match[3], match[4]].map(Number);
    if (!isBareHostname(host)) {
      warn(entry, 'is not a bare hostname; ignored');
      continue;
    }
    if (![match[2], match[3], match[4]].every(n => WHOLE.test(n) && n.length <= 15) || floorIn > PACE.highestCeilingMs) {
      warn(entry, `has a floor above ${PACE.highestCeilingMs} ms or a number too long; ignored`);
      continue;
    }
    if (settings.some(s => s.host === host)) {
      warn(entry, 'names a host already set; ignored');
      continue;
    }
    const floorMs = Math.max(floorIn, PACE.lowestFloorMs);
    if (floorMs !== floorIn) warn(entry, `floor ${floorIn} ms is under ${PACE.lowestFloorMs} ms: ${floorMs} ms used`);
    const ceilingMs = Math.min(PACE.highestCeilingMs, Math.max(ceilingIn, PACE.lowestCeilingMs, floorMs));
    if (ceilingMs !== ceilingIn) warn(entry, `ceiling ${ceilingIn} ms is outside ${Math.max(PACE.lowestCeilingMs, floorMs)}..${PACE.highestCeilingMs} ms: ${ceilingMs} ms used`);
    settings.push({ host, floorMs, ceilingMs, arm });
  }
  return { settings, warnings };
}

/** Whether `url` is a figure page: its path is exactly /item/<digits>, with or without a slash (query and fragment aside). */
export function isFigurePage(url: string | URL): boolean {
  try {
    return /^\/item\/\d+\/?$/.test((typeof url === 'string' ? new URL(url) : url).pathname);
  } catch {
    return false;
  }
}

/** One figure answer, or the transport error that came instead. */
export type PaceAnswer =
  | { status?: number; body?: string; redirectedHome?: boolean; ms: number; waited: boolean }
  | { error: unknown };

/** What one figure answer means for the gap (see the module doc). */
export function paceOutcomeOf(answer: PaceAnswer): PaceOutcome {
  if ('error' in answer) return transportFailureOf(answer.error) === undefined ? 'neutral' : 'failure';
  const { status } = answer;
  if (status === 429 || (status !== undefined && status >= 500)) return 'failure';
  if (status !== undefined && (status < 200 || status > 299)) return 'neutral';
  if (isEmptyBody(answer.body ?? '')) return 'failure';
  if (answer.redirectedHome === true) return 'neutral';
  if (answer.ms > PACE.slowAnswerMs) return 'failure';
  return answer.waited ? 'success' : 'neutral';
}

interface HostState {
  setting: PaceSetting;
  latched: boolean;
  /** The last 20 figure answers: which figure, and whether it failed. */
  recent: Array<{ figure: string; failed: boolean }>;
  /** The ladder's last rung (0 = none yet) and when that pause ends. */
  rung: number;
  rungEndsAt: number;
  /** When each pause or stop of the host began (trailing hour). */
  windows: number[];
}

export interface AdaptivePaceDeps {
  now?: () => number;
  /** Where the ladder's pauses are held. */
  cooldown?: Pick<ChallengeCooldown, 'hold'>;
  /** The host's last send, any caller (the idle rule). */
  lastSendAt?: (host: string) => number | undefined;
  store?: PaceLatchStore;
}

export class AdaptivePace {
  private readonly hosts = new Map<string, HostState>();
  /** Hosts whose queue figure 429 is being judged right now (queueRefusal). */
  private readonly queueRefusals = new Set<string>();
  private readonly limiter: HostRateLimiter;
  private readonly now: () => number;

  constructor(settings: readonly PaceSetting[] = [], private readonly deps: AdaptivePaceDeps = {}) {
    this.now = deps.now ?? Date.now;
    for (const setting of settings) {
      this.hosts.set(setting.host, { setting, latched: false, recent: [], rung: 0, rungEndsAt: -Infinity, windows: [] });
    }
    // Only ever asked about a covered host (every caller below goes through `state` first).
    this.limiter = new HostRateLimiter(host => {
      const { setting } = this.hosts.get(normalizeClockHost(host)) as HostState;
      return {
        baseDelayMs: Math.max(PACE.startMs, setting.floorMs),
        minDelayMs: setting.floorMs,
        maxDelayMs: setting.ceilingMs,
        backoffMultiplier: PACE.upFactor,
        recoveryDivisor: 1 / PACE.downFactor,
        successThreshold: PACE.successesPerStep,
        minStepMs: PACE.minStepMs,
      };
    });
  }

  private state(host: string): HostState | undefined {
    return this.hosts.get(normalizeClockHost(host));
  }

  /** Whether the pace is on for `host`. */
  covers(host: string): boolean {
    return this.state(host) !== undefined;
  }

  /** Whether this queue send uses the adaptive gap: a figure page of a covered host. */
  isPacedFigure(url: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    return this.covers(parsed.hostname) && isFigurePage(parsed);
  }

  /** The covered host's current gap (ms, whole), after the idle rule; undefined for any other host. */
  gapMs(host: string): number | undefined {
    const state = this.state(host);
    if (state === undefined) return undefined;
    const key = state.setting.host;
    const last = this.deps.lastSendAt?.(key);
    const now = this.now();
    if (last !== undefined && now - last >= PACE.idleMs) this.limiter.holdAtLeast(key, PACE.startMs, now);
    return Math.round(this.limiter.currentDelay(key));
  }

  /**
   * The floor a send to `host` keeps: latched, 7000 ms (or the base, if larger) for every send; a figure
   * page, the adaptive gap; anything else, `baseMs`. Any host the pace does not cover: `baseMs`, unchanged.
   */
  floorMs(host: string, url: string | undefined, baseMs: number): number {
    const state = this.state(host);
    if (state === undefined) return baseMs;
    if (state.latched) return Math.max(PACE.latchedGapMs, baseMs);
    if (url === undefined || !isFigurePage(url)) return baseMs;
    return this.gapMs(host) as number;
  }

  /** The cap for the host: 900 sends in any 60 minutes, or undefined (no cap). */
  sendCap(host: string): number | undefined {
    return this.covers(host) ? PACE.sendCap : undefined;
  }

  /**
   * One figure answer of a covered host. Only a figure's first failure moves the gap and restarts the success
   * run; every failure counts toward the ladder.
   */
  noteAnswer(host: string, figure: string, firstAttempt: boolean, outcome: PaceOutcome): void {
    const state = this.state(host);
    if (state === undefined) return;
    const key = state.setting.host;
    const now = this.now();
    const failed = outcome === 'failure';
    state.recent.push({ figure, failed });
    if (state.recent.length > PACE.ladderAnswers) state.recent.shift();
    if (outcome === 'success') this.limiter.recordSuccess(key, now);
    if (!failed) return;
    if (firstAttempt) this.limiter.recordRateLimited(key, now);
    const figures = new Set(state.recent.filter(a => a.failed).map(a => a.figure));
    if (figures.size < PACE.ladderFigures) return;
    state.recent = [];
    const since = now - state.rungEndsAt;
    const rung = state.rung === 1 && since <= PACE.secondPauseWithinMs ? 2 : state.rung >= 2 && since <= PACE.thirdPauseWithinMs ? 3 : 1;
    const ms = PACE.pausesMs[rung - 1];
    state.rung = rung;
    state.rungEndsAt = now + ms;
    this.deps.cooldown?.hold(key, ms, `pause: adaptive pace, ${figures.size} figures failed in the last ${PACE.ladderAnswers} answers (step ${rung})`);
  }

  /**
   * A window of a covered host opened (ChallengeCooldown's listener): after any pause or stop the gap is
   * max(gap x1.38, 6000); a bot check also latches it.
   */
  noteWindow(host: string, kind: WindowKind): void {
    const state = this.state(host);
    if (state === undefined) return;
    const key = state.setting.host;
    const now = this.now();
    if (kind === 'refusal') {
      // A 429 from any caller (an image, a list page, a lookup) is one failure of the host. The queue's own
      // figure answer is counted by noteAnswer under the first-failure rule, so it is skipped here.
      if (!this.queueRefusals.delete(key)) this.limiter.recordRateLimited(key, now);
      return;
    }
    state.windows = [...state.windows.filter(at => now - at < PACE.capWindowMs), now];
    this.limiter.recordRateLimited(key, now);
    this.limiter.holdAtLeast(key, PACE.afterPauseMs, now);
    if (kind === 'bot-check' && !state.latched) this.latch(state, now);
  }

  /**
   * The queue is about to judge a figure answer that was a 429 (`expected` true), or is done judging it (false):
   * the refusal that answer reports through the cooldown is the figure's, counted by noteAnswer, not again.
   */
  queueRefusal(host: string, expected: boolean): void {
    const key = normalizeClockHost(host);
    if (expected) this.queueRefusals.add(key);
    else this.queueRefusals.delete(key);
  }

  private latch(state: HostState, now: number): void {
    state.latched = true;
    try {
      this.deps.store?.saveLatch?.(state.setting.host, state.setting.arm, now);
    } catch {
      // Held in memory still; the next start reads whatever the store kept.
    }
    // eslint-disable-next-line no-console
    console.warn(
      `[PACE] ${state.setting.host} latched at ${PACE.latchedGapMs} ms after a bot check (arm ${state.setting.arm}); ` +
        `it holds until ${ADAPTIVE_PACE_ENV} names arm ${state.setting.arm + 1}`,
    );
  }

  /** Take over a saved latch (startup): it holds only while the arm matches; an unreadable arm holds too. */
  restoreLatch(saved: SavedLatch): boolean {
    const state = this.state(saved.host);
    if (state === undefined || (saved.arm !== state.setting.arm && saved.arm >= 0)) return false;
    state.latched = true;
    return true;
  }

  /** The covered host's `pace` block, with the sends of the trailing hour the clock counted. */
  view(host: string, now: number, capUsed: number): PaceView | undefined {
    const state = this.state(host);
    if (state === undefined) return undefined;
    return {
      gapMs: this.gapMs(host) as number,
      floorMs: state.setting.floorMs,
      ceilingMs: state.setting.ceilingMs,
      latched: state.latched,
      arm: state.setting.arm,
      pauses60m: state.windows.filter(at => now - at < PACE.capWindowMs).length,
      capUsed60m: capUsed,
    };
  }
}

/** The pace with no host: every floor is the base, nothing is counted. What every queue has until one is set. */
export const PACE_OFF = new AdaptivePace();

export interface StartAdaptivePaceOptions {
  raw: string | undefined;
  clock: HostClock;
  cooldown: ChallengeCooldown;
  store: PaceLatchStore;
  /** SCRAPE_HOST_PAUSE's hosts. */
  pauseCovers: (host: string) => boolean;
  /** Blocking budgets to check besides the catalog's (e.g. /lookup's): a host one of them would not wait for stays off. */
  budgets?: ReadonlyArray<{ budgetMs: number; minFetchMs: number }>;
  now?: () => number;
}

/**
 * Read the variable, keep the hosts that meet every requirement, take over their saved latches, and bind the
 * pace to the clock (cap, observer) and to the cooldown (windows). Returns the boot lines and warnings.
 */
export function startAdaptivePace(o: StartAdaptivePaceOptions): { pace: AdaptivePace; lines: string[]; warnings: string[] } {
  const read = parseAdaptivePace(o.raw);
  const warnings = [...read.warnings];
  const off = (host: string, why: string) => warnings.push(`[PACE] WARN ${host}: ${why}; its pace stays the fixed one`);
  const kept: PaceSetting[] = [];
  for (const setting of read.settings) {
    const { host } = setting;
    if (!o.clock.inScope(host)) off(host, 'not in SCRAPE_HOST_CLOCK');
    else if (!o.pauseCovers(host)) off(host, 'not in SCRAPE_HOST_PAUSE');
    else if (!o.store.durable) off(host, 'the queue store is not durable, so a latch would not survive a restart');
    else if ([{ budgetMs: resolveCatalogStoreTimeoutMs(process.env) }, ...(o.budgets ?? [])].some(b => o.clock.blockingRole(host, b.budgetMs, 'minFetchMs' in b ? b.minFetchMs : undefined) !== 'clocked')) {
      off(host, 'list pages or lookups to it would be sent at once, they do not wait for the clock (CATALOG_STORE_TIMEOUT_MS, LOOKUP_STORE_TIMEOUT_MS)');
    } else kept.push(setting);
  }
  if (kept.length === 0) {
    return { pace: PACE_OFF, lines: [`[PACE] ${ADAPTIVE_PACE_ENV} off: every host keeps its fixed gap`], warnings };
  }
  const pace = new AdaptivePace(kept, { now: o.now, cooldown: o.cooldown, lastSendAt: host => o.clock.lastSendAt(host), store: o.store });
  const lines = kept.map(
    s =>
      `[PACE] ${s.host}: figure pages paced from ${Math.max(PACE.startMs, s.floorMs)} ms, between ${s.floorMs} and ${s.ceilingMs} ms, ` +
      `at most ${PACE.sendCap} sends an hour (arm ${s.arm})`,
  );
  let saved: SavedLatch[] = [];
  try {
    saved = o.store.latches?.() ?? [];
  } catch {
    saved = [];
  }
  for (const latch of saved) {
    if (!pace.restoreLatch(latch)) continue;
    const since = latch.at >= 0 ? new Date(latch.at).toISOString() : 'an unreadable time';
    const line = `[PACE] ${normalizeClockHost(latch.host)} latched at ${PACE.latchedGapMs} ms since ${since} (arm ${latch.arm >= 0 ? latch.arm : 'unreadable'}); re-arm by changing the arm number`;
    warnings.push(line);
  }
  o.clock.setPace(pace);
  o.cooldown.setWindowListener((host, kind) => pace.noteWindow(host, kind));
  return { pace, lines, warnings };
}
