/**
 * challengeCooldown — a per-host "leave it alone after a Cloudflare challenge" timer.
 *
 * WHY: a challenged host must NOT be re-fetched in a tight loop. Every failed challenge fetch from
 * our egress IP degrades that IP's reputation with Cloudflare Bot Management — the live 2026-08-31
 * anitoysgk incident showed a product ingest retried 3× in ~10 s, each pulling another challenge
 * page, and minutes later the store's SEARCH endpoint (9 candidates earlier the same night) also
 * began serving the challenge. So once ANY lane sees a genuine challenge for a host, we open a
 * cooldown window and every subsequent request for that host fails/skips WITHOUT fetching until it
 * expires.
 *
 * SHARED SEAM: the ingest queue (single item URLs) and the lookup fan-out (search URLs) both consult
 * one shared instance (the module singleton), so a cooldown one opens is honored by the other, and
 * /health/detailed can list them. Pure and TIME-INJECTABLE (no timers, no ambient Date.now in tests)
 * so both callers' behavior is deterministic under an injected clock.
 */

/** Absolute floor for a cooldown window — 1 minute. A shorter window is not a cooldown. */
const MIN_WINDOW_MS = 60_000;
/** Absolute ceiling — 24 hours. A longer window is almost certainly a misconfiguration. */
const MAX_WINDOW_MS = 24 * 60 * 60_000;
/** Default window when nothing (arg or env) says otherwise — 30 minutes. */
const DEFAULT_WINDOW_MS = 30 * 60_000;
/**
 * Default ceiling for an ESCALATED window — 6 hours. A host that keeps challenging gets the base
 * window doubled on each re-open (30 → 60 → 120 → 240 → 360 min), so it takes one challenged request
 * every few hours instead of two an hour.
 */
const DEFAULT_MAX_ESCALATED_MS = 6 * 60 * 60_000;
import { hostPause } from './hostPause.js';
/**
 * A streak wears off after this long with no challenge past the window's end — 24 hours. A host that
 * challenges once a week is treated as challenging for the first time, not climbing to 6 h, while a
 * host that keeps challenging (queue traffic re-hits it as the window lapses) still escalates.
 */
const STREAK_DECAY_MS = 24 * 60 * 60_000;
/**
 * BROWSER-LANE floor — 3 hours. A challenge the real browser could not clear means Cloudflare scored
 * this egress + browser pair; walking back in after 30 minutes only adds failed challenges to the
 * IP's record (the browser-lane stores sat in back-to-back 30-minute windows from 11-03). Applied as
 * a minimum on top of the streak's window, never instead of it.
 */
export const BROWSER_LANE_MIN_WINDOW_MS = 3 * 60 * 60_000;
/**
 * Default run of CONSECUTIVE gate failures (an empty body or a 5xx from a gated host — see
 * gateSignal) that opens a host's cooldown. Conservative: one busy 5xx is not a refused gate.
 */
const DEFAULT_GATE_FAILURE_THRESHOLD = 5;

/**
 * Coerce a requested window (ms) into the allowed band. A finite value is clamped to
 * [1 min, 24 h]; a non-finite value (NaN / Infinity — e.g. a garbage env string) falls back to the
 * 30-minute default rather than clamping, so misconfiguration degrades to "sane default", never 0.
 */
export function clampWindow(ms: number): number {
  if (!Number.isFinite(ms)) return DEFAULT_WINDOW_MS;
  return Math.min(MAX_WINDOW_MS, Math.max(MIN_WINDOW_MS, ms));
}

/**
 * The window from the CHALLENGE_COOLDOWN_MS env override, clamped. Unset / empty → the 30-minute
 * default (empty string must NOT read as 0 → clamped-to-min); non-numeric → default.
 */
function resolveWindowFromEnv(): number {
  const raw = process.env.CHALLENGE_COOLDOWN_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_WINDOW_MS;
  return clampWindow(Number(raw));
}

/**
 * The escalation ceiling: an explicit value beats CHALLENGE_COOLDOWN_MAX_MS; unset / empty /
 * non-numeric → 6 h. Clamped like a window, and never below the base window (a cap under the base
 * just means "do not escalate").
 */
function resolveMaxWindow(explicit: number | undefined, baseMs: number): number {
  let ms = explicit;
  if (ms === undefined) {
    const raw = process.env.CHALLENGE_COOLDOWN_MAX_MS;
    ms = raw === undefined || raw.trim() === '' ? DEFAULT_MAX_ESCALATED_MS : Number(raw);
  }
  const clamped = Number.isFinite(ms) ? clampWindow(ms) : DEFAULT_MAX_ESCALATED_MS;
  return Math.max(baseMs, clamped);
}

/** A positive whole number, else the default — a garbage threshold degrades to sane, never to 0 or 1. */
function validThreshold(n: number): number {
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_GATE_FAILURE_THRESHOLD;
}

/** The gate-failure threshold from GATE_FAILURE_COOLDOWN_THRESHOLD. Unset / empty / invalid → 5. */
function resolveGateThresholdFromEnv(): number {
  const raw = process.env.GATE_FAILURE_COOLDOWN_THRESHOLD;
  if (raw === undefined || raw.trim() === '') return DEFAULT_GATE_FAILURE_THRESHOLD;
  return validThreshold(Number(raw));
}

/** A pause's reason starts with this, so it never reads as a stop's. */
export const PAUSE_REASON_PREFIX = 'pause:';

/** The first pause after a plain 429, doubled by each further one; and the longest, also for a restored row. */
const FIRST_PAUSE_MS = 60_000;
export const MAX_PAUSE_MS = 30 * 60_000;

/** Clean pages in a row that end a run of 429s: one clean page between two 429s is how a rate limit looks. U2's 20. */
export const CLEAN_PAGES_TO_END_RUN = 20;

/**
 * How long a trial send keeps the host to itself when its answer never reaches a decision (a transport
 * error, a timeout): the longest fetch budget there is (IMPIT_TIMEOUT's ceiling).
 */
export const TRIAL_LEASE_MS = 120_000;

/** A saved count outside 1..this is a corrupt row. */
export const MAX_SAVED_REFUSALS = 1000;

/** Host key normalization — lowercase, trimmed, `www.` stripped (matches ProfileRegistry). */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^www\./, '');
}

/** A live cooldown record. */
export interface CooldownEntry {
  /** Normalized host key. */
  host: string;
  /** Epoch ms (on the injected clock) at which the cooldown expires. */
  until: number;
  /** Human reason the cooldown was opened (challenge page / search challenge page / …). */
  reason: string;
  /** Epoch ms the cooldown was opened. */
  openedAt: number;
}

/** The observability view of one open cooldown (what /health/detailed lists). */
export interface CooldownView {
  host: string;
  remainingMs: number;
  reason: string;
}

/**
 * One host's LAST cooldown window, open or closed (what /health/detailed lists as `challengeHistory`).
 * A window that already closed is otherwise invisible: a host challenged at the top of the hour and
 * clear by the next check looked exactly like a host that was never challenged. The two hour counters
 * split real challenged responses from no-network queue fast-fails, which the log tallies mix.
 */
export interface CooldownHistoryView {
  host: string;
  /** Whether the last window is still live. */
  open: boolean;
  /** When the last window was opened (ISO, on the injected clock). */
  lastOpenedAt: string;
  /** How long the last window was, in whole minutes (the escalated length). */
  lastWindowMin: number;
  lastReason: string;
  /** The escalation streak the last open reached. */
  streak: number;
  /** When a clean fetch last cleared the host (ISO), or null if it has not since the last open. */
  lastClearedAt: string | null;
  /** Challenged responses (each open or re-extend) in the trailing 60 min. */
  challenged60m: number;
  /** Queue items failed fast on this cooldown, with no request sent, in the trailing 60 min. */
  queueFastFails60m: number;
}

/** The trailing window the history counters cover — 60 minutes. */
const HISTORY_COUNTER_MS = 60 * 60_000;

interface HostHistory {
  openedAt: number;
  until: number;
  reason: string;
  streak: number;
  clearedAt: number | null;
  /** Timestamps inside the trailing hour (pruned on every write, so the arrays stay bounded). */
  challenged: number[];
  skips: number[];
}

/** The timestamps still inside the trailing hour at `now`. */
function withinHour(times: readonly number[], now: number): number[] {
  return times.filter((t) => now - t < HISTORY_COUNTER_MS);
}

/**
 * The durable sink a cooldown is written through to (queueStore). BOOKKEEPING ONLY: the register's
 * own decision never depends on it, and a throwing sink is swallowed — a failed write must not
 * re-open a cooling host to traffic.
 */
/** What began on a host: a bot check (any {@link ChallengeCooldown.open}), a stop from gate failures, or a pause. */
export type WindowKind = 'bot-check' | 'stop' | 'pause' | 'refusal';
export type WindowListener = (host: string, kind: WindowKind) => void;

export interface CooldownPersistence {
  saveCooldown(entry: CooldownEntry): void;
  removeCooldown(host: string): void;
  /**
   * A pause and a host's run of plain 429s are kept apart from the cooldowns, in rows an older build
   * never reads: to it a pause is no stop. Optional, so a sink without them keeps pauses in memory only.
   */
  savePause?(entry: CooldownEntry): void;
  removePause?(host: string): void;
  /** Keep a host's run of plain 429s (0 = over). Apart from its pause, which can lapse before the run ends. */
  saveRefusals?(host: string, count: number): void;
  /** Keep (true) or drop (false) a host's owed trial after a stop. */
  saveTrial?(host: string, owed: boolean): void;
}

export interface ChallengeCooldownOptions {
  /** Injectable clock (default Date.now) — tests pass a controllable function. */
  now?: () => number;
  /** Explicit window (ms). Beats the env; clamped to [1 min, 24 h]. Default: env or 30 min. */
  windowMs?: number;
  /** Ceiling for the escalated window (ms). Beats CHALLENGE_COOLDOWN_MAX_MS; default 6 h; never below the base. */
  maxWindowMs?: number;
  /** Optional durable sink. Absent ⇒ the register is memory-only, exactly as before. */
  persistence?: CooldownPersistence;
  /** Consecutive gate failures that open a host's cooldown. Beats the env; invalid → 5. */
  gateFailureThreshold?: number;
}

/**
 * Raised by a consumer (the ingest queue) when a request targets a host that is currently cooling —
 * a FAST FAIL with no fetch. Its own error class so the queue's classifier routes it to a dedicated
 * `challenge_cooldown` type (never retried, never the cookie-session-pause path). The message names
 * the host and the whole-minutes remaining so an operator sees why the item failed.
 */
export class ChallengeCooldownError extends Error {
  readonly host: string;
  readonly remainingMs: number;
  constructor(host: string, remainingMs: number) {
    const mins = Math.max(1, Math.ceil(remainingMs / 60_000));
    super(`Host ${host} is cooling down after a Cloudflare challenge; ${mins} min remaining before retry.`);
    this.name = 'ChallengeCooldownError';
    this.host = host;
    this.remainingMs = remainingMs;
  }
}

/**
 * A per-host cooldown register. Keys are normalized hosts; each open() records an expiry `until`.
 * `isOpen`/`remaining`/`list` read against the injected clock, so an entry past its `until` reads as
 * closed even though it is not yet physically removed — `clear()` (called on the next clean fetch)
 * removes it.
 */
export class ChallengeCooldown {
  private readonly entries = new Map<string, CooldownEntry>();
  /**
   * Per-host PAUSES ({@link hold}), kept apart from `entries`: a pause closes the host to every caller
   * like a stop, but it is no challenge, so it has no streak, no history and no place in `list()`.
   */
  private readonly holds = new Map<string, CooldownEntry>();
  /** Per-host run of plain 429s with no clean page in between: each one doubles the pause ({@link pauseFor429}). */
  private readonly refusals = new Map<string, number>();
  /** Clean pages in a row since a host's last 429 (endRefusals). */
  private readonly cleanRuns = new Map<string, number>();
  /** Hosts owing a trial after a stop, to the end of the trial send's lease (0 = none out). */
  private readonly trials = new Map<string, number>();
  private readonly now: () => number;
  private readonly windowMs: number;
  private readonly maxWindowMs: number;
  /**
   * Per-host run of cooldowns opened with no clean fetch in between (1 = first open). Kept past the
   * window's lapse so the next challenge escalates; `clear()` (a clean queue fetch) ends it, and so
   * does 24 h with no challenge after the window closed (STREAK_DECAY_MS).
   */
  private readonly streaks = new Map<string, number>();
  /** Per-host last window + trailing-hour counters (memory-only; survives clear, unlike `entries`). */
  private readonly hostHistory = new Map<string, HostHistory>();
  private persistence: CooldownPersistence | null;
  private windowListener: WindowListener | null = null;
  /** Per-host run of consecutive gate failures (memory-only: a restart starts every run at 0). */
  private readonly gateFailures = new Map<string, number>();
  private readonly gateFailureThreshold: number;

  constructor(opts: ChallengeCooldownOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.windowMs = clampWindow(opts.windowMs ?? resolveWindowFromEnv());
    this.maxWindowMs = resolveMaxWindow(opts.maxWindowMs, this.windowMs);
    this.persistence = opts.persistence ?? null;
    this.gateFailureThreshold =
      opts.gateFailureThreshold !== undefined ? validThreshold(opts.gateFailureThreshold) : resolveGateThresholdFromEnv();
  }

  /**
   * Attach (or detach) the durable sink after construction — the composition root wires the shared
   * singleton once the queue store is open. Does NOT write the current entries through: `restore`
   * is the load direction, and re-persisting on attach would rewrite every `openedAt`.
   */
  setPersistence(persistence: CooldownPersistence | null): void {
    this.persistence = persistence;
  }

  /** Persistence is bookkeeping: a throwing sink is swallowed so the cooldown still holds. */
  private persist(fn: (p: CooldownPersistence) => void): void {
    const p = this.persistence;
    if (p === null) return;
    try {
      fn(p);
    } catch {
      // A cooldown that cannot be written down is still a cooldown.
    }
  }

  /**
   * Rehydrate from persisted entries (startup). Expired entries are skipped, host keys are
   * normalized, and NOTHING is written back through the sink. Returns how many were loaded.
   *
   * WHY it matters: a restart inside an open window is exactly when the engine is most likely to
   * walk back into the challenge it just backed off from — the crawler's batch is re-driven all at
   * once, at the same host, from the same egress IP.
   */
  restore(entries: readonly CooldownEntry[]): number {
    const now = this.now();
    let loaded = 0;
    for (const entry of entries) {
      if (entry.until <= now) continue;
      const key = normalizeHost(entry.host);
      this.entries.set(key, { ...entry, host: key });
      // No schema change: the streak is read back off the entry's own window (base × 2^(streak-1)).
      const doublings = Math.round(Math.log2(Math.max(1, (entry.until - entry.openedAt) / this.windowMs)));
      this.streaks.set(key, 1 + doublings);
      this.hostHistory.set(key, {
        openedAt: entry.openedAt, until: entry.until, reason: entry.reason, streak: 1 + doublings,
        clearedAt: null, challenged: [], skips: [],
      });
      loaded++;
    }
    return loaded;
  }

  /**
   * Open (or re-extend) the cooldown for `host`; logs the opened line. Returns the recorded entry.
   *
   * ESCALATION: a host that challenges again after its window lapsed, with no clean fetch in between
   * and within 24 h of the window's end, opens for twice the previous window (base × 2^(streak-1),
   * capped at the max); later than that it opens at the base again (streak 1). A challenge that
   * lands while the window is still live (a fetch already in flight) re-extends at the SAME level, so
   * concurrent stragglers cannot ratchet the streak.
   *
   * `lane` is the transport that saw the challenge: on `browser` the window is at least 3 h. A
   * challenge whose window would end before the live one is ignored (the live window is kept).
   */
  open(host: string, reason: string, lane?: string): CooldownEntry {
    return this.openWindow(host, reason, lane, 'bot-check');
  }

  /**
   * Tell `listener` (with `null`, nobody) each time a window of a host begins: a bot check (every {@link open},
   * whoever called it, also one that keeps a longer live window), a stop from a run of gate failures
   * ({@link recordGateFailure}), or a pause ({@link hold}); and each plain 429 ({@link pauseFor429}), as `refusal`,
   * before its pause. A listener that throws is ignored.
   */
  setWindowListener(listener: WindowListener | null): void {
    this.windowListener = listener;
  }

  private tell(host: string, kind: WindowKind): void {
    try {
      this.windowListener?.(host, kind);
    } catch {
      // The window holds whatever a listener does.
    }
  }

  private openWindow(host: string, reason: string, lane: string | undefined, kind: 'bot-check' | 'stop'): CooldownEntry {
    const key = normalizeHost(host);
    const now = this.now();
    const prior = this.entries.get(key);
    const live = prior !== undefined && now < prior.until;
    // Decay is measured from the window's END, not from the challenge start, on purpose: a host that
    // challenges about once a day always re-challenges under 24 h after its window closed, so it keeps
    // climbing to the ceiling. That leans toward backing off, which is the polite side: a store that
    // challenges daily is telling us to slow down. Tests pin it; do not shorten the decay to "fix" it.
    const decayed = prior !== undefined && now - prior.until >= STREAK_DECAY_MS;
    const streak = live ? this.streak(key) : decayed ? 1 : this.streak(key) + 1;
    this.streaks.set(key, streak);
    // BROWSER-LANE FLOOR: a challenge the real browser could not clear opens at least 3 h; above the
    // floor the host climbs the same streak ladder as every other lane.
    const windowMs = Math.max(this.windowForStreak(streak), lane === 'browser' ? BROWSER_LANE_MIN_WINDOW_MS : 0);
    const prev = this.hostHistory.get(key);
    // NEVER SHORTEN a live window: when the running one outlasts what this challenge would open (an
    // http-lane hit inside a browser host's 3 h window), keep it whole and write nothing — the
    // challenge still counts in the host's trailing-hour history.
    if (live && prior.until >= now + windowMs) {
      // A live entry always has its history (open and restore write both), as clear() relies on too.
      prev!.challenged = [...withinHour(prev!.challenged, now), now];
      // eslint-disable-next-line no-console
      console.warn(
        `[COOLDOWN] kept ${key} (${Math.round((prior.until - now) / 60_000)} min left, longer than the ` +
          `${Math.round(windowMs / 60_000)} min a ${lane ?? 'unnamed'} challenge opens) (${reason})`,
      );
      this.tell(key, kind);
      return prior;
    }
    const entry: CooldownEntry = { host: key, until: now + windowMs, reason, openedAt: now };
    this.entries.set(key, entry);
    this.hostHistory.set(key, {
      openedAt: now, until: entry.until, reason, streak, clearedAt: null,
      challenged: [...withinHour(prev?.challenged ?? [], now), now],
      skips: withinHour(prev?.skips ?? [], now),
    });
    this.persist((p) => p.saveCooldown(entry));
    // SCRAPE_HOST_PAUSE: every stop on a listed host, whatever opened it, owes one first when it ends.
    if (hostPause().covers(key)) this.requireTrial(key);
    // eslint-disable-next-line no-console
    console.warn(`[COOLDOWN] opened ${key} for ${Math.round(windowMs / 60_000)} min (streak ${streak}, ${reason})`);
    this.tell(key, kind);
    return entry;
  }

  /**
   * One more plain 429 from `host`: pause it for 60 s, doubled for each 429 since its last clean page, up to
   * 30 min; or for `askedMs` (its Retry-After) when that is longer. Only {@link endRefusals} ends the run:
   * no time and no restart does, so a host that refuses everything is asked twice an hour at most.
   */
  pauseFor429(host: string, askedMs: number, reason: string): void {
    const key = normalizeHost(host);
    const before = this.refusals.get(key) ?? 0;
    // A count that is not a whole number in range (it cannot be, after restorePauses) starts a new run.
    const count = (Number.isSafeInteger(before) && before > 0 && before <= MAX_SAVED_REFUSALS ? before : 0) + 1;
    this.refusals.set(key, count);
    this.cleanRuns.delete(key);
    this.persist((p) => p.saveRefusals?.(key, count));
    this.tell(key, 'refusal'); // a 429 from any caller, told before the pause it opens
    const step = Math.min(MAX_PAUSE_MS, FIRST_PAUSE_MS * 2 ** Math.min(count - 1, 10));
    this.hold(key, Math.max(askedMs, step), reason);
  }

  /**
   * One more clean page from `host`. {@link CLEAN_PAGES_TO_END_RUN} in a row end its run of 429s; a 429
   * starts the count again. A page landing while the host is closed was sent before the 429: not counted.
   * The count is not saved: a restart asks for a whole new string, which leans slower.
   */
  endRefusals(host: string): void {
    const key = normalizeHost(host);
    if (!this.refusals.has(key) || this.isOpen(key)) return;
    const clean = (this.cleanRuns.get(key) ?? 0) + 1;
    if (clean < CLEAN_PAGES_TO_END_RUN) {
      this.cleanRuns.set(key, clean);
      return;
    }
    this.cleanRuns.delete(key);
    this.refusals.delete(key);
    this.persist((p) => p.saveRefusals?.(key, 0));
  }

  /**
   * ONE FIRST after a stop (a SCRAPE_HOST_PAUSE host, or any host that answered a browser check). From the
   * stop's opening until a clean page, the host owes a trial: once the window ends, one send at a time, each
   * one waiting for the answer of the last, until one
   * is clean. A fresh bot check on the trial opens the next stop, doubled by the streak as before. Saved.
   */
  requireTrial(host: string): void {
    const key = normalizeHost(host);
    const known = this.trials.has(key);
    this.trials.set(key, 0);
    if (!known) this.persist((p) => p.saveTrial?.(key, true));
  }

  /** Whether `host` is under the one-first rule: a listed SCRAPE_HOST_PAUSE host, or one that owes a trial. */
  oneFirst(host: string): boolean {
    return hostPause().covers(host) || this.trials.has(normalizeHost(host));
  }

  /** Whether a trial send to `host` is out, so nothing else may go (read only). */
  trialBusy(host: string): boolean {
    const leaseUntil = this.trials.get(normalizeHost(host));
    return leaseUntil !== undefined && leaseUntil > this.now();
  }

  /**
   * At the instant of a send to `host`: true if it may go. With a trial owed, the first send claims it and
   * every other send is refused until its answer settles it ({@link settleTrial}) or its lease runs out.
   */
  claimTrial(host: string): boolean {
    const key = normalizeHost(host);
    const leaseUntil = this.trials.get(key);
    if (leaseUntil === undefined) return true;
    const now = this.now();
    if (leaseUntil > now) return false;
    this.trials.set(key, now + TRIAL_LEASE_MS);
    return true;
  }

  /** An answer from `host` was decided: whatever it was, the trial send is over (the next one may go). */
  settleTrial(host: string): void {
    const key = normalizeHost(host);
    if (this.trials.has(key)) this.trials.set(key, 0);
  }

  /** A clean page from `host` ends its trial, unless the host is closed (the page was sent before the stop). */
  endTrial(host: string): void {
    const key = normalizeHost(host);
    if (!this.trials.has(key) || this.isOpen(key)) return;
    this.trials.delete(key);
    this.persist((p) => p.saveTrial?.(key, false));
  }

  /**
   * Take over the pauses, the runs of 429s and the trials a previous process saved (startup). A lapsed pause
   * is skipped and a pause ends 30 min from now at the latest, whatever its row says. Nothing is written
   * back. Returns how many pauses were loaded.
   */
  restorePauses(
    pauses: readonly CooldownEntry[],
    refusals: readonly { host: string; count: number }[] = [],
    trials: readonly string[] = [],
  ): number {
    const now = this.now();
    let loaded = 0;
    for (const pause of pauses) {
      if (pause.until <= now) continue;
      const key = normalizeHost(pause.host);
      this.holds.set(key, { ...pause, host: key, until: Math.min(pause.until, now + MAX_PAUSE_MS) });
      loaded++;
    }
    // The store reads only valid counts, and pauseFor429 starts a new run from any other.
    for (const { host, count } of refusals) this.refusals.set(normalizeHost(host), count);
    for (const host of trials) this.trials.set(normalizeHost(host), 0);
    return loaded;
  }

  /**
   * PAUSE `host` for `ms` (SCRAPE_HOST_PAUSE: a plain 429). `isOpen` and `remaining` then stop every
   * caller exactly as a stop does, but the streak and the history do not move. It never shortens a longer
   * window, and it is saved in its own row, so a restart keeps it, during a stop too.
   * `reason` starts with {@link PAUSE_REASON_PREFIX}.
   */
  hold(host: string, ms: number, reason: string): void {
    const key = normalizeHost(host);
    if (this.remaining(key) >= ms) return;
    const now = this.now();
    const entry: CooldownEntry = { host: key, until: now + ms, reason, openedAt: now };
    this.holds.set(key, entry);
    this.persist((p) => p.savePause?.(entry));
    // eslint-disable-next-line no-console
    console.warn(`[COOLDOWN] paused ${key} for ${Math.round(ms / 1000)} s (${reason})`);
    this.tell(key, 'pause');
  }

  /** What is left of `key`'s pause. A clock set back restarts it, so it never outlives its own length. */
  private holdRemaining(key: string): number {
    const hold = this.holds.get(key);
    if (hold === undefined) return 0;
    const now = this.now();
    if (now < hold.openedAt) {
      hold.until = now + (hold.until - hold.openedAt);
      hold.openedAt = now;
    }
    return Math.max(0, hold.until - now);
  }

  /** The open pauses (what /health/detailed lists as `hostPauses`). */
  pauses(): CooldownView[] {
    return [...this.holds.values()]
      .map(({ host, reason }) => ({ host, remainingMs: this.holdRemaining(host), reason }))
      .filter((pause) => pause.remainingMs > 0);
  }

  /** This register's time (the injected clock): what a Retry-After date is measured against. */
  time(): number {
    return this.now();
  }

  /** base × 2^(streak-1), capped at the max. The exponent is bounded so a long streak cannot overflow. */
  private windowForStreak(streak: number): number {
    return Math.min(this.maxWindowMs, this.windowMs * 2 ** Math.min(streak - 1, 32));
  }

  /** How many cooldowns `host` has opened with no clean fetch in between (0 when none). */
  streak(host: string): number {
    return this.streaks.get(normalizeHost(host)) ?? 0;
  }

  /** Whether `host` is currently cooling: its stop or its pause has not yet reached `until`. */
  isOpen(host: string): boolean {
    return this.remaining(host) > 0;
  }

  /** Whether `host` has a pause running and no stop: a window only SCRAPE_HOST_PAUSE opened. */
  isPausedOnly(host: string): boolean {
    return this.holdRemaining(normalizeHost(host)) > 0 && !this.isStopped(host);
  }

  /** Whether `host`'s challenge stop is live, whatever its pause says. */
  isStopped(host: string): boolean {
    const entry = this.entries.get(normalizeHost(host));
    return entry !== undefined && this.now() < entry.until;
  }

  /** Milliseconds left before `host` clears, or 0 if not open / already expired. */
  remaining(host: string): number {
    const key = normalizeHost(host);
    const entry = this.entries.get(key);
    return Math.max(0, entry === undefined ? 0 : entry.until - this.now(), this.holdRemaining(key));
  }

  /**
   * Drop `host`'s cooldown and end its escalation streak (only a clean fetch calls this). Returns
   * true (and logs the cleared line) if an entry was removed.
   */
  clear(host: string): boolean {
    const key = normalizeHost(host);
    this.streaks.delete(key);
    if (this.holds.delete(key)) this.persist((p) => p.removePause?.(key));
    if (!this.entries.delete(key)) return false;
    // Every entry has a history row (open and restore write both), so this read always finds one.
    this.hostHistory.get(key)!.clearedAt = this.now();
    this.persist((p) => p.removeCooldown(key));
    // eslint-disable-next-line no-console
    console.warn(`[COOLDOWN] cleared ${key}`);
    return true;
  }

  /**
   * One more CONSECUTIVE gate failure for `host` (gateSignal: an empty body or a 5xx from a gated
   * host). When the run reaches the threshold, the host's cooldown opens exactly as a challenge opens
   * it — same escalating window, same persistence, same fast-fail for every queued item. The run is NOT reset by
   * opening: only a clean fetch ends it, so the first probe after the window lapses re-opens at once
   * if the gate is still refusing. A failure while the window is live (a fetch already in flight)
   * does not re-open it, so stragglers cannot stretch the window. Returns the run length, and the
   * entry when this call opened the cooldown.
   */
  recordGateFailure(host: string, reason: string): { count: number; opened?: CooldownEntry } {
    const key = normalizeHost(host);
    const count = (this.gateFailures.get(key) ?? 0) + 1;
    this.gateFailures.set(key, count);
    if (count < this.gateFailureThreshold || this.isStopped(key)) return { count };
    return { count, opened: this.openWindow(key, `${count} consecutive gate failures (${reason})`, undefined, 'stop') };
  }

  /** A clean fetch ends `host`'s run of gate failures. True if there was a run to end. */
  resetGateFailures(host: string): boolean {
    return this.gateFailures.delete(normalizeHost(host));
  }

  /** The current run of consecutive gate failures for `host` (0 when none). */
  gateFailureCount(host: string): number {
    return this.gateFailures.get(normalizeHost(host)) ?? 0;
  }

  /**
   * One more queue item failed fast on `host`'s cooldown (no request sent). Counted apart from the
   * challenged responses so the two are never read as one. A host with no history is ignored.
   */
  recordSkip(host: string): void {
    const h = this.hostHistory.get(normalizeHost(host));
    if (h === undefined) return;
    const now = this.now();
    h.skips = [...withinHour(h.skips, now), now];
  }

  /** Every host's last window, open or closed, with its trailing-hour counters. */
  history(): CooldownHistoryView[] {
    const now = this.now();
    return [...this.hostHistory.entries()].map(([host, h]) => ({
      host,
      open: now < h.until,
      lastOpenedAt: new Date(h.openedAt).toISOString(),
      lastWindowMin: Math.round((h.until - h.openedAt) / 60_000),
      lastReason: h.reason,
      streak: h.streak,
      lastClearedAt: h.clearedAt === null ? null : new Date(h.clearedAt).toISOString(),
      challenged60m: withinHour(h.challenged, now).length,
      queueFastFails60m: withinHour(h.skips, now).length,
    }));
  }

  /** The currently-open cooldowns as observability views (expired-but-unremoved entries excluded). */
  list(): CooldownView[] {
    const now = this.now();
    const out: CooldownView[] = [];
    for (const entry of this.entries.values()) {
      const remainingMs = entry.until - now;
      if (remainingMs > 0) out.push({ host: entry.host, remainingMs, reason: entry.reason });
    }
    return out;
  }
}

// ============================================================================
// Shared singleton — the instance the queue, the lookup fan-out, and /health/detailed all consult.
// ============================================================================

let singleton: ChallengeCooldown | null = null;

/** The process-wide cooldown register (lazy). */
export function getChallengeCooldown(): ChallengeCooldown {
  if (singleton === null) singleton = new ChallengeCooldown();
  return singleton;
}

/** Drop the singleton (tests). */
export function resetChallengeCooldown(): void {
  singleton = null;
}
