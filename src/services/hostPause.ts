/**
 * hostPause — SCRAPE_HOST_PAUSE, the hosts whose answers are handled properly (U1). On a listed host:
 *   - a plain 429 holds every caller for Retry-After (60 s to 30 min) and slows no other store;
 *   - `cf-mitigated: challenge`, a Cloudflare page or a plain 403 is a bot check: one request, then the
 *     challenge stop (30 min, doubling);
 *   - figures queued during either wait in their place: none is failed and no attempt is spent;
 *   - each answer is logged as one `[ANSWER]` line.
 * gateSignal's `decidePause` is the one place that decides; ChallengeCooldown holds the window.
 *
 * The value is read with SCRAPE_HOST_CLOCK's grammar (hostSelect). Unset or `off` (the default) selects no
 * host, and everything behaves as it did before.
 */
import { hostSelected, parseHostSelect } from './hostSelect.js';

export const HOST_PAUSE_ENV = 'SCRAPE_HOST_PAUSE';

export interface HostPause {
  /** Whether `host` is a pause host. */
  covers(host: string): boolean;
  /** One boot WARN line per entry ignored. */
  warnings: string[];
  /** The boot line. */
  describe(): string;
}

function read(raw: string): HostPause {
  const scope = parseHostSelect(raw, { envName: HOST_PAUSE_ENV, tag: '[HOST-PAUSE]', listEntries: 'ignore' });
  return {
    covers: host => scope.mode !== 'off' && hostSelected(scope, host),
    warnings: scope.warnings,
    describe: () =>
      scope.mode === 'off'
        ? `[HOST-PAUSE] ${HOST_PAUSE_ENV} off: a 429 or a 403 pauses no host`
        : `[HOST-PAUSE] ${HOST_PAUSE_ENV}=${raw.trim()}: a 429 pauses the host, a bot check or a 403 stops it, and its figures wait`,
  };
}

let current: { raw: string; pause: HostPause } | undefined;

/** The setting, parsed again only when the variable changes. */
export function hostPause(): HostPause {
  const raw = process.env[HOST_PAUSE_ENV] ?? '';
  if (current === undefined || current.raw !== raw) current = { raw, pause: read(raw) };
  return current.pause;
}

/** A request a pause host's hold or stop kept from being sent. */
export class HostHeldError extends Error {
  constructor(readonly host: string) {
    super(`${host} is paused; nothing was sent`);
    this.name = 'HostHeldError';
  }
}
