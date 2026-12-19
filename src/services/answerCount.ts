/**
 * answerCount — one count per request sent to a store: the status it answered, or how the transport
 * failed (U1). A fetch site makes a tracker per request and tells it what happened; the tracker reports
 * to {@link HostClock.noteAnswer} at most once, and never for a request that did not leave.
 */
import type { AnswerPage, HostClock, HostClockCaller } from './hostClock.js';
import { isAmbiguousNotFoundHost } from './recordFetchGate.js';

/** Errors raised instead of sending: a config shortfall, a refused slot or a paused host. */
const NOT_SENT = new Set([
  'ResidentialEgressUnavailableError',
  'ChallengeLaneUnavailableError',
  'FetchMethodUnsupportedError',
  'FetchHeadersUnsupportedError',
  'HostClockRefusedError',
  'HostHeldError',
  'CooldownVeto',
]);

/**
 * What kind of page an answer was: a list by its caller, an MFC figure by its path, else a queue record.
 * MFC is the one store in recordFetchGate's ambiguous-404 table; its host is not named again here.
 */
export function answerPageOf(url: URL, caller: HostClockCaller): AnswerPage {
  if (caller === 'catalogListing' || caller === 'catalogSeed' || caller === 'catalogRotating') return 'list';
  if (isAmbiguousNotFoundHost(url.href)) return /^\/item\/\d+\/?$/.test(url.pathname) ? 'figure' : 'other';
  return caller === 'queue' ? 'figure' : 'other';
}

/** How a transport error is counted, or undefined when nothing was sent. */
export function transportFailureOf(error: unknown): 'timeout' | 'network' | undefined {
  const { name, message } = error instanceof Error ? error : { name: '', message: String(error) };
  if (NOT_SENT.has(name)) return undefined;
  return /time[d]?[ -]?out|AbortError/i.test(`${name} ${message}`) ? 'timeout' : 'network';
}

export interface AnswerTracker {
  /** The request left; `waited` says the host's clock had held it back. */
  sent(waited: boolean): void;
  answered(status: number | undefined): void;
  failed(error: unknown): void;
}

export function trackAnswer(request: { clock: Pick<HostClock, 'noteAnswer'>; url: string; caller: HostClockCaller; now?: () => number }): AnswerTracker {
  const now = request.now ?? Date.now;
  let send: { at: number; waited: boolean } | undefined;
  const note = (status: number | 'none' | 'timeout' | 'network'): void => {
    if (send === undefined) return;
    const { at, waited } = send;
    send = undefined;
    const url = new URL(request.url);
    request.clock.noteAnswer(url.hostname, { page: answerPageOf(url, request.caller), status, caller: request.caller, ms: now() - at, waited });
  };
  return {
    sent: waited => { send = { at: now(), waited }; },
    answered: status => note(status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? status : 'none'),
    failed: error => {
      const failure = transportFailureOf(error);
      if (failure !== undefined) note(failure);
    },
  };
}
