/**
 * L12: the ingest-contract bump is WIRE-NEUTRAL for the messages this engine already sends.
 *
 * Each producer (IngestEmitter.send, FailureReporter.report, CaptureReporter.report) is driven with a fixture
 * that fills every field it maps, against an in-process SpineIngest server. What the server decodes is encoded
 * again with the installed schema and compared, byte for byte, with the hex recorded under contract 0.6.0
 * (fixtures/ingestContract/wire-0.6.0.json, taken BEFORE the bump). A field renumbered, retyped or dropped by a
 * later contract changes the bytes.
 */
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { create, toBinary, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import {
  SpineIngest,
  WriteStatsSchema,
  FetchFailureAckSchema,
  CaptureAckSchema,
  ExtractedDataSchema,
  FetchFailureSchema,
  CaptureBatchSchema,
} from '@figurecollecting/ingest-contract';
import type { ExtractedData } from '@figurecollecting/scraper-plugin-contract';
import { IngestEmitter } from '../../services/ingestEmitter';
import { FailureReporter } from '../../services/failureReporter';
import { CaptureReporter, resetCaptureReportStats } from '../../services/captureReporter';

const SNAPSHOT = JSON.parse(readFileSync(join(__dirname, '../fixtures/ingestContract/wire-0.6.0.json'), 'utf8')) as Record<string, string>;

interface Stub {
  baseUrl: string;
  captured: { ingest: unknown[]; failure: unknown[]; capture: unknown[] };
  close: () => Promise<void>;
}

async function startStub(): Promise<Stub> {
  const captured: Stub['captured'] = { ingest: [], failure: [], capture: [] };
  const routes = (router: ConnectRouter) => {
    router.service(SpineIngest, {
      ingest: async (req) => {
        captured.ingest.push(req);
        return create(WriteStatsSchema, { sourceId: '11111111-2222-3333-4444-555555555555' });
      },
      reportFetchFailure: async (req) => {
        captured.failure.push(req);
        return create(FetchFailureAckSchema, {});
      },
      reportCapture: async (req) => {
        captured.capture.push(req);
        return create(CaptureAckSchema, {});
      },
    });
  };
  const server = http.createServer(connectNodeAdapter({ routes }));
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    captured,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const hex = <D extends DescMessage>(schema: D, message: unknown): string =>
  Buffer.from(toBinary(schema, message as MessageShape<D>)).toString('hex');

/** Every field the emitter maps, optional ones included. */
const extracted: ExtractedData = {
  source: {
    site: 'storea',
    itemId: '1450976',
    url: 'https://store.example/products/item-1450976',
    extractedAt: '2026-06-15T00:00:00.123456Z',
    rulesetVersion: 'storea@1.2',
  },
  fields: { name: 'Figure', jan: '4530956107891', productCode: '9007199254740993', releases: [{ date: '2026-06-01', price: '25,000' }] },
  warnings: ['price token kept as text'],
};

const FIXED_NOW = Date.parse('2026-12-22T11:00:00.000Z');

describe('L12: the contract bump is wire-neutral for the existing messages', () => {
  let stub: Stub;
  beforeAll(async () => {
    stub = await startStub();
    resetCaptureReportStats();
    await new IngestEmitter({ baseUrl: stub.baseUrl, retryDelayMs: 1 }).send(extracted);
    const failures = new FailureReporter({ baseUrl: stub.baseUrl, retryDelayMs: 1, now: () => FIXED_NOW });
    await failures.report({
      site: 'storea',
      target: 'fc:listing/storea?axis=recent&page=3',
      kind: 'listing',
      origin: 'crawler',
      reasonClass: 'challenge',
      httpStatus: 403,
      message: 'challenge page (browser check)',
      transport: 'impersonate',
      rulesetVersion: 'storea@1.2',
      failedAt: '2026-12-22T10:59:59.000Z',
      nextRetryHint: '2026-12-22T13:59:59.000Z',
    });
    await failures.report({ site: 'storea', itemId: '77', target: 'https://store.example/products/item-77', kind: 'record', origin: 'lookup', reasonClass: 'http_429' });
    const captures = new CaptureReporter({ baseUrl: stub.baseUrl, retryDelayMs: 1, now: () => FIXED_NOW });
    await captures.report({
      site: 'storea',
      url: 'https://store.example/products.json?limit=250&page=1',
      lane: 'api',
      sha256: 'ab'.repeat(32),
      bytesLen: 1_048_576,
      storageKey: 'sha256-v1/ab/abab',
      fetchedAt: '2026-12-22T10:00:00.000Z',
      rulesetVersion: 'storea@1.2',
      contentType: 'application/json; listing=page',
      finalUrl: 'https://store.example/products.json?limit=250&page=1&x=1',
      httpStatus: 200,
      engineVersion: '2.3.0',
      contentEncoding: 'gzip',
      vary: 'Accept-Encoding',
      sourceClass: 'store',
      contentLevel: 'full',
      alreadyStored: true,
    });
    await captures.report({
      site: 'storea',
      itemId: '1450976',
      url: 'https://cdn.store.example/a.jpg',
      lane: 'asset',
      sha256: 'cd'.repeat(32),
      bytesLen: 2048,
      storageKey: 'sha256-v1/cd/cdcd',
      role: 'gallery',
      position: 0,
      sourceUrl: 'https://store.example/products/item-1450976',
      alreadyStored: false,
    });
  });
  afterAll(async () => {
    await stub.close();
  });

  it('Ingest (ExtractedData) encodes to the bytes recorded under 0.6.0', () => {
    expect(stub.captured.ingest).toHaveLength(1);
    expect(hex(ExtractedDataSchema, stub.captured.ingest[0])).toBe(SNAPSHOT.ingest);
  });

  it('ReportFetchFailure (FetchFailure, every field and the bare minimum) encodes to the 0.6.0 bytes', () => {
    expect(stub.captured.failure).toHaveLength(2);
    expect(hex(FetchFailureSchema, stub.captured.failure[0])).toBe(SNAPSHOT.failureFull);
    expect(hex(FetchFailureSchema, stub.captured.failure[1])).toBe(SNAPSHOT.failureMinimal);
  });

  it('ReportCapture (CaptureBatch, a page capture and an asset depiction) encodes to the 0.6.0 bytes', () => {
    expect(stub.captured.capture).toHaveLength(2);
    expect(hex(CaptureBatchSchema, stub.captured.capture[0])).toBe(SNAPSHOT.capturePage);
    expect(hex(CaptureBatchSchema, stub.captured.capture[1])).toBe(SNAPSHOT.captureAsset);
  });
});
