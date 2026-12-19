/**
 * retryAfter — how long a "too many requests" answer asks us to stay away, read from its Retry-After
 * header: whole seconds or an HTTP date. The header is untrusted, so the answer is always between one
 * minute and 30 minutes, and anything unreadable is one minute.
 */
export const RETRY_AFTER_MIN_MS = 60_000;
export const RETRY_AFTER_MAX_MS = 30 * 60_000;

/** The three HTTP date forms: IMF-fixdate and RFC 850 name GMT, asctime names no zone and means GMT. */
const GMT_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*, \d{2}[ -][A-Z][a-z]{2}[ -]\d{2,4} \d{2}:\d{2}:\d{2} GMT$/;
const ASCTIME = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;

/** The wait in ms that `raw` asks for at `now`, within the two bounds. */
export function parseRetryAfterMs(raw: string | undefined, now: number): number {
  const value = (raw ?? '').trim();
  let ms = Number.NaN;
  if (/^\d+$/.test(value)) ms = Number(value) * 1000;
  else if (GMT_DATE.test(value)) ms = Date.parse(value) - now;
  else if (ASCTIME.test(value)) ms = Date.parse(`${value} GMT`) - now;
  return Number.isNaN(ms) ? RETRY_AFTER_MIN_MS : Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, ms));
}
