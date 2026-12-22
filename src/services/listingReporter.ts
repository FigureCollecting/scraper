/**
 * listingReporter — the engine-side Connect client for SpineIngest.ReportListingPage (ingest-contract 0.14.0): one
 * store list page per call. listingReport.ts builds the page; this file only delivers it.
 *
 * NEVER THROWS: send() resolves with what became of the page, and the caller counts it.
 *
 * THE MESSAGE IS SENT AS GIVEN, every try: the spine is idempotent on (site, page, sweep_id, parsed read_at), and a
 * resend with other content under the same key is dropped as `unchanged`, so a retry must never rebuild it.
 *
 * RETRY (the contract's rules for this RPC):
 *   - UNAVAILABLE, DEADLINE_EXCEEDED: 8 tries, backoff 1, 2, 4 ... 64 s (about 4 minutes with the per-call deadline),
 *     which covers an ingest-server that is down or restarting; then the page is `lost` (its sweep stays
 *     incomplete: the safe side);
 *   - ABORTED (connect-node's code for a connection dropped during the call, as when the ingest-server restarts
 *     under it) and INTERNAL: one delayed retry. The page may have landed before the drop; the retry then acks
 *     `unchanged`. If the retry finds the new process not yet listening (UNAVAILABLE), the 8-try rule takes over;
 *     the try count is shared across codes;
 *   - INVALID_ARGUMENT: never retried, logged once per site per hour;
 *   - UNIMPLEMENTED: the reporter turns itself off for the process and says so once;
 *   - anything else: not retried, `lost`.
 *
 * TRANSPORT: the same as the other reporters (failureReporter.ts TRANSPORT note): Connect over plain HTTP/1.1 to
 * INGEST_BASE_URL, the trace context interceptor outermost.
 */
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { SpineIngest, type ListingPage, type ListingPageAck } from '@figurecollecting/ingest-contract';
import { sanitizeForLog } from '../utils/security.js';
import { outboundRpcHook } from './outboundRpc.js';
import { traceContextInterceptor } from './ingestEmitter.js';

/** The retry policy, exported for the tests and the health view's documentation. */
export const LISTING_RETRY = {
  /** Tries (first call included) for UNAVAILABLE and DEADLINE_EXCEEDED. */
  transientTries: 8,
  /** Tries for INTERNAL and ABORTED. */
  internalTries: 2,
  /** The first backoff; each later one doubles it. */
  baseDelayMs: 1_000,
  /** Per-call deadline. A list page is at most 250 items; the spine writes it in one transaction. */
  timeoutMs: 10_000,
} as const;

/** INVALID_ARGUMENT lines per site: one an hour, whatever the volume (the counters carry the volume). */
const SITE_LOG_INTERVAL_MS = 60 * 60_000;

/** The narrow client surface the reporter needs; the generated Connect client satisfies it. */
export interface ListingPageClient {
  reportListingPage(message: ListingPage, options?: { timeoutMs?: number }): Promise<ListingPageAck>;
}

/** What became of one page. `conserved`: written + unchanged + superseded == the page's items. */
export type ListingSendOutcome =
  | { result: 'acked'; tries: number; ack: ListingPageAck; conserved: boolean }
  | { result: 'lost' | 'invalid' | 'disabled'; tries: number; code?: Code };

export interface ListingReporterOptions {
  /** Spine ingest server base URL. Ignored when `client` is given. */
  baseUrl?: string;
  /** Pre-built client (tests). */
  client?: ListingPageClient;
  timeoutMs?: number;
  retryDelayMs?: number;
  /** The wait between tries (tests record it). */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  warn?: (message: string) => void;
}

export class ListingReporter {
  private readonly client: ListingPageClient;
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly warn: (message: string) => void;
  private readonly lastInvalidLogBySite = new Map<string, number>();
  private off = false;

  constructor(options: ListingReporterOptions) {
    this.client =
      options.client ??
      createClient(SpineIngest, createConnectTransport({ baseUrl: options.baseUrl ?? '', httpVersion: '1.1', interceptors: [traceContextInterceptor, outboundRpcHook] }));
    this.timeoutMs = options.timeoutMs ?? LISTING_RETRY.timeoutMs;
    this.retryDelayMs = options.retryDelayMs ?? LISTING_RETRY.baseDelayMs;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    // eslint-disable-next-line no-console
    this.warn = options.warn ?? ((message) => console.warn(message));
  }

  /** The spine answered UNIMPLEMENTED: nothing more is sent by this process. */
  get disabled(): boolean {
    return this.off;
  }

  async send(page: ListingPage): Promise<ListingSendOutcome> {
    if (this.off) return { result: 'disabled', tries: 0 };
    const label = `${sanitizeForLog(page.site)} page ${page.page}`;
    for (let tries = 1; ; tries++) {
      try {
        const ack = await this.client.reportListingPage(page, { timeoutMs: this.timeoutMs });
        const conserved = ack.written + ack.unchanged + ack.superseded === page.items.length;
        if (!conserved) {
          this.warn(`[LIST-REPORT] WARN the spine broke ack conservation for ${label}: written ${ack.written} + unchanged ${ack.unchanged} + superseded ${ack.superseded} != ${page.items.length} items`);
        }
        return { result: 'acked', tries, ack, conserved };
      } catch (error) {
        const { code, rawMessage } = ConnectError.from(error);
        if (code === Code.Unimplemented) {
          this.off = true;
          this.warn('[LIST-REPORT] ReportListingPage is UNIMPLEMENTED on the spine: list page reporting is off for this process (restart after the spine ships it)');
          return { result: 'disabled', tries, code };
        }
        if (code === Code.InvalidArgument) {
          this.logInvalid(page.site, `[LIST-REPORT] INVALID_ARGUMENT from the spine for ${label}, not retried (a producer bug): ${sanitizeForLog(rawMessage)}`);
          return { result: 'invalid', tries, code };
        }
        const transient = code === Code.Unavailable || code === Code.DeadlineExceeded;
        const once = code === Code.Internal || code === Code.Aborted;
        const limit = transient ? LISTING_RETRY.transientTries : once ? LISTING_RETRY.internalTries : 1;
        if (tries >= limit) {
          this.warn(`[LIST-REPORT] WARN ${label} lost after ${tries} tries: ${Code[code]} ${sanitizeForLog(rawMessage)}`);
          return { result: 'lost', tries, code };
        }
        await this.sleep(this.retryDelayMs * 2 ** (tries - 1));
      }
    }
  }

  private logInvalid(site: string, message: string): void {
    const at = this.now();
    const last = this.lastInvalidLogBySite.get(site);
    if (last !== undefined && at - last < SITE_LOG_INTERVAL_MS) return;
    this.lastInvalidLogBySite.set(site, at);
    this.warn(message);
  }
}
