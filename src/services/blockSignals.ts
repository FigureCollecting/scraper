/**
 * blockSignals — the two response headers that say a host is throttling or challenging us, read off a
 * page transport's header bag. The same two as the image lane's BLOCK_SIGNAL_HEADERS, spelled here
 * because imageBytes imports impitFetch, which reads them too.
 *
 * The bag is untrusted: its shape is checked, a bag that throws reads as empty, and a value is cut short.
 * Absent stays absent (no key), so a fetch that saw neither header looks exactly as it did before.
 */

/** What a page fetch saw of the two headers. */
export interface BlockSignals {
  /** The raw `retry-after` value. */
  retryAfter?: string;
  /** The raw `cf-mitigated` value: Cloudflare's own mark on an answer it made instead of the store. */
  mitigated?: string;
}

/** Longer than any valid value of either header. */
const MAX_VALUE_LENGTH = 64;

function read(headers: object, name: string): string | undefined {
  const get = (headers as { get?: unknown }).get;
  const value: unknown =
    typeof get === 'function'
      ? get.call(headers, name)
      : Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return typeof value === 'string' ? value.slice(0, MAX_VALUE_LENGTH) : undefined;
}

/** The two headers off a `Headers`-like bag or a plain record. */
export function blockSignalsOf(headers: unknown): BlockSignals {
  if (typeof headers !== 'object' || headers === null) return {};
  try {
    const retryAfter = read(headers, 'retry-after');
    const mitigated = read(headers, 'cf-mitigated');
    return { ...(retryAfter !== undefined ? { retryAfter } : {}), ...(mitigated !== undefined ? { mitigated } : {}) };
  } catch {
    return {};
  }
}

/** Whether a `cf-mitigated` value says the answer is a Cloudflare challenge. */
export function saysBotCheck(mitigated: string | undefined): boolean {
  return (mitigated ?? '').split(',').some(part => part.trim().toLowerCase() === 'challenge');
}
