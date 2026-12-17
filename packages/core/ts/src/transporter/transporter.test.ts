import { describe, it, expect, beforeEach, afterEach, vi, MockedFunction } from 'vitest';
import { AsyncEncoder, BatchSender, Transporter } from './transporter';
import { MAX_BATCH_BYTES } from '../config/constants';
import { Logger } from '../common/logger';
import { ConfigManager } from '../config/config-manager';
import { Batch } from '../events/types';
import { gzipSync, strToU8 } from 'fflate';

// All vi.mock calls at the top, with no external variable references
vi.mock('../common/logger', () => ({
  Logger: {
    getInstance: vi.fn().mockReturnValue({
      log: vi.fn()
    })
  }
}));

vi.mock('fflate', () => ({
  gzipSync: vi.fn(),
  strToU8: vi.fn()
}));

// The real encoder, for expected payload bytes (fflate itself is mocked above).
const { strToU8: realStrToU8 } = await vi.importActual<typeof import('fflate')>('fflate');

// Regular test setup after all mocks
describe('Transporter', () => {
  // Type definitions for our test
  interface TestConfig {
    apiKey?: string;
    dsn: string;
    appId: string;
    cluster: string;
    environment: string;
    user: { id: string };
    options: { debug?: boolean; transport?: { compression?: boolean } };
    getEndpoint: () => string;
  }

  // Test variables
  let transporter: Transporter;
  let mockedGzipSync: MockedFunction<typeof gzipSync>;
  let mockedStrToU8: MockedFunction<typeof strToU8>;
  let mockConfigManager: { getConfig: MockedFunction<() => TestConfig | null> };
  let mockLogger: { log: MockedFunction<(message: string, ...rest: unknown[]) => void> };
  const mockFetch = vi.fn().mockResolvedValue({ ok: true });
  const mockCompressedData = new Uint8Array([1, 2, 3, 4, 5]);
  const originalStrToU8 = realStrToU8;

  // Default config for tests
  const defaultConfig: TestConfig = {
    apiKey: 'test-api-key',
    dsn: 'https://test-endpoint.com',
    appId: 'test-app',
    cluster: 'test-cluster',
    environment: 'test',
    user: { id: 'test-user' },
    options: {
      debug: false,
      transport: { compression: true }
    },
    // Matches the real SDKConfig.getEndpoint: the connection base, no path.
    getEndpoint: () => 'https://test-endpoint.com',
  };

  // DI: the ConfigManager is a plain injected fake — no module mock needed.
  const asConfigManager = () => mockConfigManager as unknown as ConfigManager;

  // The network primitive is injected; the recording sender below is what the
  // mockFetch assertions observe.
  const fetchSender = (endpoint: string, request: unknown) => mockFetch(endpoint, request);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();

    // Setup mocked implementations for our imports
    mockedGzipSync = vi.mocked(gzipSync);
    mockedStrToU8 = vi.mocked(strToU8);
    mockConfigManager = { getConfig: vi.fn() };
    mockLogger = vi.mocked(Logger.getInstance()) as unknown as {
      log: MockedFunction<(message: string, ...rest: unknown[]) => void>
    };

    // Set default behavior
    mockConfigManager.getConfig.mockReturnValue(defaultConfig);
    mockedStrToU8.mockImplementation((data: string) => originalStrToU8(data));
    mockedGzipSync.mockImplementation(() => mockCompressedData);

    // Create our test subject
    transporter = new Transporter({ config: asConfigManager(), sendBatch: fetchSender });
  });

  const testBatch: Batch = {
    sessionAttributes: {
      session_id: 'test-session',
      session_start_time: 1700000000000,
      user: { id: 'test-user' },
      device: { model: 'test-device', os: 'test-os', version: '1.0', language: 'en' },
    },
    events: [{ type: 'custom', timestamp: Date.now(), id: '1', spanId: '1', parentSpanId: '1', traceId: '1' }],
  };
  const testBatchJSON = JSON.stringify(testBatch);

  describe('send', () => {
    it('should send compressed data when fflate compression succeeds', async () => {
      await transporter.send(testBatch);

      expect(mockedStrToU8).toHaveBeenCalledWith(testBatchJSON);
      expect(mockedGzipSync).toHaveBeenCalledWith(expect.any(Uint8Array));
      expect(mockFetch).toHaveBeenCalledWith(
        'https://test-endpoint.com/json/rum',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Encoding': 'gzip',
            apikey: 'test-api-key',
          },
          body: mockCompressedData,
        }
      );
    });

    it('passes no transport-specific keepalive option to the sender', async () => {
      await transporter.send(testBatch);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const fetchOptions = mockFetch.mock.calls[0]?.[1] as Record<string, unknown> | undefined;
      expect(fetchOptions).toBeDefined();
      expect(fetchOptions).not.toHaveProperty('keepalive');
    });

    // The network primitive is injected, not read off the global: core must
    // never touch `fetch` itself (no-restricted-globals enforces that
    // statically; this pins the runtime behaviour).
    it('sends through the injected BatchSender, not the global fetch', async () => {
      const injected = vi.fn().mockResolvedValue({ ok: true });
      const globalFetch = vi.fn();
      vi.stubGlobal('fetch', globalFetch);

      const isolated = new Transporter({ config: asConfigManager(), sendBatch: injected });
      await isolated.send(testBatch);

      expect(injected).toHaveBeenCalledTimes(1);
      expect(globalFetch).not.toHaveBeenCalled();
      expect(injected).toHaveBeenCalledWith(
        'https://test-endpoint.com/json/rum',
        expect.objectContaining({ method: 'POST' })
      );
    });

    it('logs and contains a rejecting sender instead of leaking an unhandled rejection', async () => {
      const rejecting = vi.fn().mockRejectedValue(new Error('offline'));

      const isolated = new Transporter({ config: asConfigManager(), sendBatch: rejecting });

      await expect(isolated.send(testBatch)).resolves.toBeUndefined();
      await Promise.resolve();
      expect(rejecting).toHaveBeenCalledTimes(1);
    });

    it('should send uncompressed data when fflate compression fails', async () => {
      const compressionError = new Error('Compression failed');
      mockedGzipSync.mockImplementationOnce(() => {
        throw compressionError;
      });

      await transporter.send(testBatch);

      expect(mockedStrToU8).toHaveBeenCalledWith(testBatchJSON);
      expect(mockedGzipSync).toHaveBeenCalledWith(expect.any(Uint8Array));
      
      const expectedUncompressedData = realStrToU8(testBatchJSON);

      expect(mockFetch).toHaveBeenCalledWith(
        'https://test-endpoint.com/json/rum',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Encoding': '',
            apikey: 'test-api-key',
          },
          body: expectedUncompressedData,
        }
      );
    });

    it('should handle network errors gracefully', async () => {
      const networkError = new Error('Network error');
      mockFetch.mockRejectedValueOnce(networkError);

      await transporter.send(testBatch);
      // send() never awaits the sender, so its handlers run after send() returns.
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(mockLogger.log).toHaveBeenCalledWith(
        'Network error while sending batch:',
        networkError,
        { groundcoverIgnore: true }
      );
    });

    // fetch resolves, not rejects, on 4xx and 5xx: before this was read, an
    // endpoint that refused every batch looked exactly like one that took them.
    describe('an endpoint that refuses the key', () => {
      const ENDPOINT = 'https://test-endpoint.com/json/rum';
      let warnSpy: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      });

      afterEach(() => {
        warnSpy.mockRestore();
      });

      // send() never awaits the sender, so the response handler runs after it returns.
      const sendAndSettle = async (response: unknown) => {
        mockFetch.mockResolvedValueOnce(response);
        await transporter.send(testBatch);
        await new Promise(resolve => setTimeout(resolve, 0));
      };

      it('warns once, without debug, on a 401 or 403', async () => {
        await sendAndSettle({ ok: false, status: 401 });
        await sendAndSettle({ ok: false, status: 403 });
        await sendAndSettle({ ok: false, status: 401 });

        expect(warnSpy).toHaveBeenCalledTimes(1);
        const message = String(warnSpy.mock.calls[0]?.[0]);
        expect(message).toContain(`${ENDPOINT} rejected a batch with HTTP 401`);
        expect(message).toContain('apiKey');
        // The SDK's own console capture skips messages carrying this marker.
        expect(message).toContain('groundcoverIgnore');
      });

      it('says nothing for any other answer', async () => {
        await sendAndSettle({ ok: true, status: 202 });
        await sendAndSettle({ ok: false, status: 500 });
        await sendAndSettle(undefined);

        expect(warnSpy).not.toHaveBeenCalled();
      });
    });

    it('should not send request when no API key is provided', async () => {
      mockConfigManager.getConfig.mockReturnValueOnce({ 
        ...defaultConfig, 
        apiKey: undefined 
      });

      await transporter.send(testBatch);

      expect(mockLogger.log).toHaveBeenCalledWith('No API key found');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should log batch in debug mode', async () => {
      mockConfigManager.getConfig.mockReturnValueOnce({
        ...defaultConfig,
        options: { debug: true, transport: { compression: true } }
      });

      await transporter.send(testBatch);

      expect(mockLogger.log).toHaveBeenCalledWith(
        'Sending batch:',
        testBatch,
        { groundcoverIgnore: true }
      );
      expect(mockFetch).toHaveBeenCalled();
    });

    it('compresses inline (never the async encoder) when called with lifecycle: true', async () => {
      // A lifecycle flush must queue the send before returning — the async
      // encoder round-trip would otherwise let the host suspend before the
      // request is dispatched.
      const encodeAsync = vi.fn<AsyncEncoder>().mockResolvedValue({
        data: new Uint8Array([9, 9, 9]),
        isCompressed: true,
      });
      const lifecycleTransporter = new Transporter({ config: asConfigManager(), sendBatch: fetchSender, encodeAsync });

      await lifecycleTransporter.send(testBatch, { lifecycle: true });

      // Inline path uses strToU8 + gzipSync (mocked here); the injected
      // async encoder must never be consulted.
      expect(encodeAsync).not.toHaveBeenCalled();
      expect(mockedStrToU8).toHaveBeenCalledWith(testBatchJSON);
      expect(mockedGzipSync).toHaveBeenCalledWith(expect.any(Uint8Array));
      expect(mockFetch).toHaveBeenCalledWith(
        'https://test-endpoint.com/json/rum',
        expect.objectContaining({ method: 'POST', body: mockCompressedData }),
      );
    });

    // So the platform can ask for a request that outlives the page (the
    // browser's fetch keepalive); every other send reaches it as before.
    it('tells the sender a lifecycle send is one, and nothing more for any other send', async () => {
      const sender = vi.fn<BatchSender>().mockResolvedValue({ ok: true });
      const senderTransporter = new Transporter({ config: asConfigManager(), sendBatch: sender });

      await senderTransporter.send(testBatch, { lifecycle: true });
      await senderTransporter.send(testBatch);

      expect(sender).toHaveBeenCalledTimes(2);
      expect(sender.mock.calls[0]).toHaveLength(3);
      expect(sender.mock.calls[0]![2]).toEqual({ lifecycle: true });
      expect(sender.mock.calls[1]).toHaveLength(2);
    });

    it('routes non-lifecycle sends through the injected async encoder', async () => {
      const encodedData = new Uint8Array([7, 7, 7]);
      const encodeAsync = vi.fn<AsyncEncoder>().mockResolvedValue({
        data: encodedData,
        isCompressed: true,
      });
      const asyncTransporter = new Transporter({ config: asConfigManager(), sendBatch: fetchSender, encodeAsync });

      await asyncTransporter.send(testBatch);

      expect(encodeAsync).toHaveBeenCalledWith(testBatchJSON, true);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://test-endpoint.com/json/rum',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'Content-Encoding': 'gzip' }),
          body: encodedData,
        }),
      );
    });

    it('falls back to the inline path when the injected async encoder fails', async () => {
      const encodeAsync = vi.fn<AsyncEncoder>().mockRejectedValue(new Error('encoder crashed'));
      const asyncTransporter = new Transporter({ config: asConfigManager(), sendBatch: fetchSender, encodeAsync });

      await asyncTransporter.send(testBatch);

      expect(encodeAsync).toHaveBeenCalledWith(testBatchJSON, true);
      // Inline fallback compresses via strToU8 + gzipSync (mocked here).
      expect(mockedStrToU8).toHaveBeenCalledWith(testBatchJSON);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://test-endpoint.com/json/rum',
        expect.objectContaining({ method: 'POST', body: mockCompressedData }),
      );
    });

    // A custom encoder that throws SYNCHRONOUSLY (before returning a promise)
    // must be treated exactly like a rejected one: the inline fallback still
    // sends the batch once. Unguarded, the sync throw would skip the `.catch()`
    // and bubble to send()'s outer catch, silently dropping the batch.
    it('falls back to the inline path when the injected async encoder throws synchronously', async () => {
      const encodeAsync = vi.fn<AsyncEncoder>().mockImplementation(() => {
        throw new Error('sync encoder crash');
      });
      const asyncTransporter = new Transporter({ config: asConfigManager(), sendBatch: fetchSender, encodeAsync });

      await asyncTransporter.send(testBatch);

      expect(encodeAsync).toHaveBeenCalledWith(testBatchJSON, true);
      // Inline fallback compresses via strToU8 + gzipSync (mocked here) and
      // still dispatches the batch — a sync throw must not drop telemetry.
      expect(mockedStrToU8).toHaveBeenCalledWith(testBatchJSON);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://test-endpoint.com/json/rum',
        expect.objectContaining({ method: 'POST', body: mockCompressedData }),
      );
    });

    describe('a batch over MAX_BATCH_BYTES of JSON', () => {
      // 4M two-byte characters: 8 MB of UTF-8 in a 4M-character string.
      const bigEvent = (id: string) => ({ ...testBatch.events[0]!, id, attributes: { blob: 'é'.repeat(4_000_000) } });
      const sentBodies = () => mockedStrToU8.mock.calls.map(([json]) => realStrToU8(json).length);

      it('is split into requests that each fit, measured in UTF-8 bytes', async () => {
        await transporter.send({ ...testBatch, events: ['1', '2', '3'].map(bigEvent) });

        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(sentBodies().every(bytes => bytes <= MAX_BATCH_BYTES)).toBe(true);
      });

      it('drops a single event that is over it alone and sends the rest', async () => {
        const huge = { ...testBatch.events[0]!, id: 'huge', attributes: { blob: 'a'.repeat(MAX_BATCH_BYTES) } };

        await transporter.send({ ...testBatch, events: [huge, ...testBatch.events] });

        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(mockedStrToU8).toHaveBeenCalledWith(testBatchJSON);
      });

      it('dispatches every part of a lifecycle send before returning', () => {
        void transporter.send({ ...testBatch, events: ['1', '2', '3'].map(bigEvent) }, { lifecycle: true });

        expect(mockFetch).toHaveBeenCalledTimes(2);
      });

      it('sends every part to the destination read when the batch was sent', () => {
        mockFetch.mockImplementationOnce(async () => {
          mockConfigManager.getConfig.mockReturnValue({ ...defaultConfig, apiKey: 'other-key', getEndpoint: () => 'https://other.com' });
          return { ok: true };
        });

        void transporter.send({ ...testBatch, events: ['1', '2', '3'].map(bigEvent) }, { lifecycle: true });

        expect(mockFetch).toHaveBeenCalledTimes(2);
        for (const [endpoint, request] of mockFetch.mock.calls) {
          expect(endpoint).toBe('https://test-endpoint.com/json/rum');
          expect(request.headers.apikey).toBe('test-api-key');
        }
      });
    });
  });

  describe('buildEndpoint', () => {
    it('should build the correct endpoint URL', () => {
      // Access private method for testing using a function property accessor
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const buildEndpoint = (transporter as any).buildEndpoint.bind(transporter);
      expect(buildEndpoint()).toBe('https://test-endpoint.com/json/rum');
    });

    it('should return empty string if config is not available for buildEndpoint', () => {
      mockConfigManager.getConfig.mockReturnValueOnce(null);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const buildEndpoint = (transporter as any).buildEndpoint.bind(transporter);
      expect(buildEndpoint()).toBe("");
    });

    it('upgrades a bare-host dsn via getEndpoint instead of sending it as a relative URL', () => {
      // A bare host has no scheme; getEndpoint() upgrades it to https://. The
      // endpoint must use that, not the raw dsn (which the sender would treat as relative).
      mockConfigManager.getConfig.mockReturnValueOnce({
        ...defaultConfig,
        dsn: 'bare-host.com',
        getEndpoint: () => 'https://bare-host.com',
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const buildEndpoint = (transporter as any).buildEndpoint.bind(transporter);
      expect(buildEndpoint()).toBe('https://bare-host.com/json/rum');
    });
  });
}); 