/**
 * U6 listingReporter: the Connect client for SpineIngest.ReportListingPage (ingest-contract 0.14.0).
 * L7 retries (the message built once and re-sent unchanged, the delays asserted, not masked by fake timers) and
 * L10 ack conservation. The spine is a scripted fake client; no network except the one in-process wire test.
 */
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { create, toBinary } from '@bufbuild/protobuf';
import {
  SpineIngest,
  ListingPageSchema,
  ListingPageAckSchema,
  ListingPageOutcome,
  type ListingPage,
  type ListingPageAck,
} from '@figurecollecting/ingest-contract';
import { ListingReporter, LISTING_RETRY, type ListingPageClient } from '../../services/listingReporter';

const page = (items = 2): ListingPage =>
  create(ListingPageSchema, {
    site: 'shop',
    url: 'https://shop.example.test/products.json?limit=250&page=3',
    page: 3,
    pageLimit: 250,
    readAt: '2026-12-22T11:00:00.000Z',
    outcome: ListingPageOutcome.SERVED,
    httpStatus: 200,
    sweepId: '2026-12-22T10:30:00.000Z',
    rulesetVersion: '1.2.3',
    items: Array.from({ length: items }, (_, i) => ({
      itemId: String(1000 + i),
      tags: { values: [] },
      variants: [{ variantId: String(9000 + i), price: '12.99' }],
    })),
  });

const ack = (written: number, unchanged = 0, superseded = 0): ListingPageAck => create(ListingPageAckSchema, { written, unchanged, superseded });

/** A spine that answers each call from `script` in turn: a Code = that error, an ack = OK. The last entry repeats. */
function scripted(script: Array<Code | ListingPageAck | 'hang'>) {
  const calls: ListingPage[] = [];
  const client: ListingPageClient = {
    reportListingPage: async (m) => {
      calls.push(m);
      const step = script[Math.min(calls.length - 1, script.length - 1)];
      if (step === 'hang') return new Promise<ListingPageAck>(() => undefined);
      if (typeof step === 'number') throw new ConnectError(`scripted ${Code[step]}`, step);
      return step;
    },
  };
  return { client, calls };
}

let warnings: string[];
let delays: number[];
const make = (client: ListingPageClient, now = () => Date.parse('2026-12-22T11:00:00.000Z')) =>
  new ListingReporter({ client, sleep: async (ms) => { delays.push(ms); }, now, warn: (m) => warnings.push(m) });

beforeEach(() => {
  warnings = [];
  delays = [];
});

describe('L7: UNAVAILABLE and DEADLINE_EXCEEDED are retried for about 4 minutes with the SAME message', () => {
  it.each([[Code.Unavailable], [Code.DeadlineExceeded]])('%p: 8 tries, backoff 1, 2, 4 ... 64 s, then lost', async (code) => {
    const s = scripted([code]);
    const out = await make(s.client).send(page());
    expect(out).toEqual({ result: 'lost', tries: 8, code });
    expect(s.calls).toHaveLength(8);
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 64000]);
    expect(LISTING_RETRY.transientTries).toBe(8);
    // One message, built once: every try is the same object, and the same bytes (read_at included).
    const first = toBinary(ListingPageSchema, s.calls[0]);
    for (const m of s.calls) {
      expect(m).toBe(s.calls[0]);
      expect(toBinary(ListingPageSchema, m)).toEqual(first);
    }
    expect(warnings).toEqual([expect.stringContaining('lost after 8 tries')]);
  });

  it('a spine back after a restart: the retry that lands is acked', async () => {
    const s = scripted([Code.Unavailable, Code.Unavailable, Code.DeadlineExceeded, ack(2)]);
    expect(await make(s.client).send(page())).toEqual({ result: 'acked', tries: 4, ack: expect.objectContaining({ written: 2 }), conserved: true });
    expect(delays).toEqual([1000, 2000, 4000]);
  });
});

describe('S1: ABORTED (connect-node\'s code for a connection dropped during the call) gets one retry, the SAME message', () => {
  // Plain node maps ECONNRESET / "socket hang up" to ABORTED (review U6-CHAL S1, transport.log); jest's realm reads the
  // same drop as INTERNAL, so the code is scripted here. The spine is idempotent on (site, page, sweep_id, read_at):
  // a page that landed before the drop acks `unchanged` on the retry.
  it('a drop then an answer: acked on the retry, after one 1 s delay, the same object', async () => {
    const s = scripted([Code.Aborted, ack(0, 2)]);
    expect(await make(s.client).send(page())).toEqual({ result: 'acked', tries: 2, ack: expect.objectContaining({ unchanged: 2 }), conserved: true });
    expect(delays).toEqual([1000]);
    expect(s.calls[1]).toBe(s.calls[0]);
  });

  it('a drop twice: lost after 2 tries', async () => {
    const s = scripted([Code.Aborted]);
    expect(await make(s.client).send(page())).toEqual({ result: 'lost', tries: 2, code: Code.Aborted });
    expect(warnings).toEqual([expect.stringContaining('lost after 2 tries: Aborted')]);
  });

  it('an ingest-server restart: the call in flight drops, the new process refuses for a while, then lands', async () => {
    const s = scripted([Code.Aborted, Code.Unavailable, Code.Unavailable, ack(2)]);
    expect(await make(s.client).send(page())).toMatchObject({ result: 'acked', tries: 4 });
    expect(delays).toEqual([1000, 2000, 4000]);
  });
});

describe('L7: the other codes', () => {
  it('INVALID_ARGUMENT: one call, never retried, logged once per site per hour', async () => {
    let t = Date.parse('2026-12-22T11:00:00.000Z');
    const s = scripted([Code.InvalidArgument]);
    const r = make(s.client, () => t);
    expect(await r.send(page())).toEqual({ result: 'invalid', tries: 1, code: Code.InvalidArgument });
    expect(await r.send(page())).toEqual({ result: 'invalid', tries: 1, code: Code.InvalidArgument });
    expect(s.calls).toHaveLength(2);
    expect(delays).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('INVALID_ARGUMENT')]);
    t += 60 * 60_000;
    await r.send(page());
    expect(warnings).toHaveLength(2);
  });

  it('INTERNAL: exactly one delayed retry', async () => {
    const s = scripted([Code.Internal]);
    expect(await make(s.client).send(page())).toEqual({ result: 'lost', tries: 2, code: Code.Internal });
    expect(delays).toEqual([1000]);
    expect(s.calls[1]).toBe(s.calls[0]);
  });

  it('INTERNAL then OK is acked on the retry', async () => {
    const s = scripted([Code.Internal, ack(1, 1)]);
    expect(await make(s.client).send(page())).toMatchObject({ result: 'acked', tries: 2, conserved: true });
  });

  it('UNIMPLEMENTED: one call, then the reporter is off for the process, said once', async () => {
    const s = scripted([Code.Unimplemented]);
    const r = make(s.client);
    expect(r.disabled).toBe(false);
    expect(await r.send(page())).toEqual({ result: 'disabled', tries: 1, code: Code.Unimplemented });
    expect(r.disabled).toBe(true);
    expect(await r.send(page())).toEqual({ result: 'disabled', tries: 0 });
    expect(s.calls).toHaveLength(1);
    expect(delays).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('UNIMPLEMENTED')]);
  });

  it.each([[Code.Unknown], [Code.ResourceExhausted], [Code.PermissionDenied]])('%p: not retried, lost', async (code) => {
    const s = scripted([code]);
    expect(await make(s.client).send(page())).toEqual({ result: 'lost', tries: 1, code });
  });

  it('a client that throws a plain error never throws out of send()', async () => {
    const r = make({ reportListingPage: async () => { throw new TypeError('boom'); } });
    await expect(r.send(page())).resolves.toEqual({ result: 'lost', tries: 1, code: Code.Unknown });
  });

  it('the default wait is a real timer of the backoff, and the default logger is console.warn', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const s = scripted([Code.Internal]);
      const t = performance.now();
      const out = await new ListingReporter({ client: s.client, retryDelayMs: 30 }).send(page());
      expect(out).toEqual({ result: 'lost', tries: 2, code: Code.Internal });
      expect(performance.now() - t).toBeGreaterThanOrEqual(25);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('lost after 2 tries'));
    } finally {
      warn.mockRestore();
    }
  });

  it('a hung spine is cut by the per-call deadline the client is given', async () => {
    const seen: Array<number | undefined> = [];
    const r = new ListingReporter({ client: { reportListingPage: async (_m, o) => { seen.push(o?.timeoutMs); throw new ConnectError('late', Code.DeadlineExceeded); } }, sleep: async () => undefined, timeoutMs: 1234, warn: () => undefined });
    await r.send(page());
    expect(seen).toEqual(Array(8).fill(1234));
  });
});

describe('L10: ack conservation (written + unchanged + superseded == items)', () => {
  it.each([
    ['all written', ack(2), true],
    ['a byte-identical resend: all unchanged', ack(0, 2), true],
    ['mixed', ack(1, 0, 1), true],
    ['one short', ack(1), false],
    ['one over', ack(2, 1), false],
  ])('%s', async (_name, a, conserved) => {
    const out = await make(scripted([a]).client).send(page());
    expect(out).toMatchObject({ result: 'acked', conserved });
    if (!conserved) expect(warnings).toEqual([expect.stringContaining('conservation')]);
    else expect(warnings).toEqual([]);
  });

  it('a REFUSED page acks 0, 0, 0 and is conserved', async () => {
    const refused = create(ListingPageSchema, { ...page(0), outcome: ListingPageOutcome.REFUSED, httpStatus: 403 });
    expect(await make(scripted([ack(0)]).client).send(refused)).toMatchObject({ result: 'acked', conserved: true });
  });
});

describe('the real transport (an in-process spine over HTTP/1.1)', () => {
  let server: http.Server;
  const sockets = new Set<Socket>();
  const received: ListingPage[] = [];
  let baseUrl: string;
  beforeAll(async () => {
    const routes = (router: ConnectRouter) => {
      router.service(SpineIngest, {
        reportListingPage: async (req) => {
          received.push(req);
          return ack(req.items.length);
        },
      });
    };
    server = http.createServer(connectNodeAdapter({ routes }));
    server.on('connection', (s) => { sockets.add(s); s.once('close', () => sockets.delete(s)); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends the page byte-exact and reads the ack', async () => {
    const sent = page(3);
    const out = await new ListingReporter({ baseUrl, warn: () => undefined }).send(sent);
    expect(out).toMatchObject({ result: 'acked', tries: 1, conserved: true });
    expect(toBinary(ListingPageSchema, received[0])).toEqual(toBinary(ListingPageSchema, sent));
  });

  it('a spine that is not listening: retried, then lost, never thrown', async () => {
    const out = await new ListingReporter({ baseUrl: 'http://127.0.0.1:1', sleep: async () => undefined, warn: () => undefined }).send(page());
    // Under plain node, connect-node maps ECONNREFUSED to UNAVAILABLE (8 tries). Inside jest's VM realm its
    // `instanceof Error` walk of the cause chain misses the node error, so the same refusal reads INTERNAL (2 tries).
    expect([
      { result: 'lost', tries: 8, code: Code.Unavailable },
      { result: 'lost', tries: 2, code: Code.Internal },
    ]).toContainEqual(out);
  });
});
