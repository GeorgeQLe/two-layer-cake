import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { httpFetchTool } from '../../src/tools/built-in/http-fetch.js';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({ lookup }));

/** Addresses each host name resolves to; any other name resolves to a public one. */
const hosts: Record<string, string[]> = {
  'intranet.example': ['10.1.2.3'],
  'mixed.example': ['93.184.215.14', '::ffff:127.0.0.1'],
};
beforeEach(() => {
  lookup.mockImplementation(async (name: string) =>
    (hosts[name] ?? ['93.184.215.14']).map((address) => ({ address })),
  );
});

function makeContext(signal?: AbortSignal) {
  return {
    abortSignal: signal ?? new AbortController().signal,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
}

describe('httpFetchTool', () => {
  describe('SSRF protection (validateUrlSecurity)', () => {
    describe('blocked protocols', () => {
      it('rejects file:// protocol', async () => {
        await expect(
          httpFetchTool.execute(
            { url: 'file:///etc/passwd', method: 'GET', timeout: 5000 },
            makeContext(),
          ),
        ).rejects.toThrow('Blocked protocol');
      });

      it('rejects ftp:// protocol', async () => {
        await expect(
          httpFetchTool.execute(
            { url: 'ftp://example.com/file', method: 'GET', timeout: 5000 },
            makeContext(),
          ),
        ).rejects.toThrow('Blocked protocol');
      });
    });

    describe('blocked hostnames', () => {
      it('rejects localhost', async () => {
        await expect(
          httpFetchTool.execute(
            { url: 'http://localhost/api', method: 'GET', timeout: 5000 },
            makeContext(),
          ),
        ).rejects.toThrow('Blocked hostname');
      });

      it('rejects 127.0.0.1', async () => {
        await expect(
          httpFetchTool.execute(
            { url: 'http://127.0.0.1/api', method: 'GET', timeout: 5000 },
            makeContext(),
          ),
        ).rejects.toThrow('Blocked hostname');
      });

      it('rejects 0.0.0.0', async () => {
        await expect(
          httpFetchTool.execute(
            { url: 'http://0.0.0.0/api', method: 'GET', timeout: 5000 },
            makeContext(),
          ),
        ).rejects.toThrow('Blocked hostname');
      });

      it('rejects metadata.google.internal', async () => {
        await expect(
          httpFetchTool.execute(
            { url: 'http://metadata.google.internal/', method: 'GET', timeout: 5000 },
            makeContext(),
          ),
        ).rejects.toThrow('Blocked hostname');
      });
    });

    describe('blocked private IPs', () => {
      it('rejects 10.0.0.1 (RFC 1918)', async () => {
        await expect(
          httpFetchTool.execute(
            { url: 'http://10.0.0.1/', method: 'GET', timeout: 5000 },
            makeContext(),
          ),
        ).rejects.toThrow('Blocked private IP');
      });

      it('rejects 172.16.0.1 (RFC 1918)', async () => {
        await expect(
          httpFetchTool.execute(
            { url: 'http://172.16.0.1/', method: 'GET', timeout: 5000 },
            makeContext(),
          ),
        ).rejects.toThrow('Blocked private IP');
      });

      it('rejects 192.168.1.1 (RFC 1918)', async () => {
        await expect(
          httpFetchTool.execute(
            { url: 'http://192.168.1.1/', method: 'GET', timeout: 5000 },
            makeContext(),
          ),
        ).rejects.toThrow('Blocked private IP');
      });

      it('rejects 169.254.169.254 (AWS IMDS)', async () => {
        await expect(
          httpFetchTool.execute(
            { url: 'http://169.254.169.254/', method: 'GET', timeout: 5000 },
            makeContext(),
          ),
        ).rejects.toThrow('Blocked private IP');
      });
    });

    describe('allowed URLs', () => {
      it('allows https://api.example.com (does not throw SSRF error)', async () => {
        const mockFetch = vi.fn().mockResolvedValue(
          new Response('ok', {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'text/plain' },
          }),
        );
        vi.stubGlobal('fetch', mockFetch);

        const result = await httpFetchTool.execute(
          { url: 'https://api.example.com/data', method: 'GET', timeout: 5000 },
          makeContext(),
        );

        expect(result.status).toBe(200);
        vi.unstubAllGlobals();
      });

      it('allows public IP 8.8.8.8', async () => {
        const mockFetch = vi.fn().mockResolvedValue(
          new Response('ok', {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'text/plain' },
          }),
        );
        vi.stubGlobal('fetch', mockFetch);

        const result = await httpFetchTool.execute(
          { url: 'http://8.8.8.8/', method: 'GET', timeout: 5000 },
          makeContext(),
        );

        expect(result.status).toBe(200);
        vi.unstubAllGlobals();
      });
    });
  });

  describe('execute() response handling', () => {
    let mockFetch: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      mockFetch = vi.fn();
      vi.stubGlobal('fetch', mockFetch);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('parses JSON response when content-type is application/json', async () => {
      mockFetch.mockResolvedValue(
        new Response(JSON.stringify({ key: 'value' }), {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
        }),
      );

      const result = await httpFetchTool.execute(
        { url: 'https://api.example.com/data', method: 'GET', timeout: 5000 },
        makeContext(),
      );

      expect(result.status).toBe(200);
      expect(result.statusText).toBe('OK');
      expect(result.data).toEqual({ key: 'value' });
      expect(result.headers).toBeDefined();
    });

    it('returns text response when content-type is text/plain', async () => {
      mockFetch.mockResolvedValue(
        new Response('Hello, world!', {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'text/plain' },
        }),
      );

      const result = await httpFetchTool.execute(
        { url: 'https://api.example.com/text', method: 'GET', timeout: 5000 },
        makeContext(),
      );

      expect(result.data).toBe('Hello, world!');
    });

    it('returns { status, statusText, headers, data } shape', async () => {
      mockFetch.mockResolvedValue(
        new Response('body', {
          status: 201,
          statusText: 'Created',
          headers: { 'content-type': 'text/plain', 'x-custom': 'value' },
        }),
      );

      const result = await httpFetchTool.execute(
        { url: 'https://api.example.com/create', method: 'POST', body: '{"a":1}', timeout: 5000 },
        makeContext(),
      );

      expect(result).toHaveProperty('status', 201);
      expect(result).toHaveProperty('statusText', 'Created');
      expect(result).toHaveProperty('headers');
      expect(result).toHaveProperty('data');
    });

    it('passes configured method and body to fetch', async () => {
      mockFetch.mockResolvedValue(
        new Response('ok', {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'text/plain' },
        }),
      );

      await httpFetchTool.execute(
        {
          url: 'https://api.example.com/post',
          method: 'POST',
          body: '{"data":"test"}',
          headers: { 'Content-Type': 'application/json' },
          timeout: 5000,
        },
        makeContext(),
      );

      expect(mockFetch).toHaveBeenCalledOnce();
      const [url, options] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://api.example.com/post');
      expect(options.method).toBe('POST');
      expect(options.body).toBe('{"data":"test"}');
      expect(options.headers).toEqual({ 'Content-Type': 'application/json' });
    });

    it('skips address lookup when the parent already cancelled', async () => {
      const controller = new AbortController();
      controller.abort();
      lookup.mockClear();

      await expect(
        httpFetchTool.execute(
          { url: 'https://api.example.com/', method: 'GET', timeout: 5000 },
          makeContext(controller.signal),
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(lookup).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('cleans up abort listener after completion', async () => {
      const controller = new AbortController();
      const removeListenerSpy = vi.spyOn(controller.signal, 'removeEventListener');

      mockFetch.mockResolvedValue(
        new Response('ok', {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'text/plain' },
        }),
      );

      await httpFetchTool.execute(
        { url: 'https://api.example.com/', method: 'GET', timeout: 5000 },
        makeContext(controller.signal),
      );

      expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    });

    it('does not call fetch for blocked URLs', async () => {
      await expect(
        httpFetchTool.execute(
          { url: 'http://10.0.0.1/', method: 'GET', timeout: 5000 },
          makeContext(),
        ),
      ).rejects.toThrow('Blocked private IP');

      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('address check', () => {
    let mockFetch: ReturnType<typeof vi.fn>;
    const get = (url: string, extra?: object) =>
      httpFetchTool.execute({ url, method: 'GET', timeout: 5000, ...extra }, makeContext());
    const redirect = (status: number, location: string) =>
      new Response(null, { status, headers: { location } });

    beforeEach(() => {
      mockFetch = vi.fn().mockImplementation(async () => new Response('ok'));
      vi.stubGlobal('fetch', mockFetch);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it.each([
      'http://127.0.0.2/',
      'http://127.1/',
      'http://2130706433/',
      'http://100.64.0.1/',
      'http://224.0.0.1/',
      'http://255.255.255.255/',
      'http://[::1]/',
      'http://[::]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:10.0.0.1]/',
      'http://[64:ff9b::a00:1]/',
      'http://[fd00::1]/',
      'http://[fe80::1]/',
      'http://localhost./',
      'http://app.localhost/',
    ])('rejects %s', async (url) => {
      await expect(get(url)).rejects.toThrow('Blocked');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each(['http://172.32.0.1/', 'http://[2606:4700::1111]/', 'https://fd.example/'])(
      'allows %s',
      async (url) => {
        expect((await get(url)).status).toBe(200);
      },
    );

    it.each(['http://intranet.example/', 'http://mixed.example/'])(
      'rejects %s, which resolves to a private address',
      async (url) => {
        await expect(get(url)).rejects.toThrow('resolves to an address on a private network');
        expect(mockFetch).not.toHaveBeenCalled();
      },
    );

    it('stops waiting for a pending lookup when the parent cancels', async () => {
      const controller = new AbortController();
      let finish!: (rows: Array<{ address: string }>) => void;
      lookup.mockImplementationOnce(
        () => new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const request = httpFetchTool.execute(
        { url: 'https://api.example.com/', method: 'GET', timeout: 5000 },
        makeContext(controller.signal),
      );
      controller.abort();
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
      finish([{ address: '93.184.215.14' }]);
      await Promise.resolve();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('includes a stalled lookup after a redirect in the request timeout', async () => {
      vi.useFakeTimers();
      try {
        mockFetch.mockResolvedValueOnce(redirect(302, 'https://other.example/'));
        lookup.mockResolvedValueOnce([{ address: '93.184.215.14' }]);
        lookup.mockImplementationOnce(() => new Promise<never>(() => {}));
        const result = get('https://api.example.com/', { timeout: 25 }).then(
          () => 'success',
          (error: Error) => error.name,
        );

        await vi.advanceTimersByTimeAsync(25);
        expect(await Promise.race([result, Promise.resolve('pending')])).toBe('AbortError');
        expect(mockFetch).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it('checks the target of every redirect', async () => {
      mockFetch.mockResolvedValueOnce(redirect(302, 'http://intranet.example/'));
      await expect(get('https://api.example.com/')).rejects.toThrow('Blocked hostname');
      expect(mockFetch).toHaveBeenCalledOnce();
    });

    it('follows a relative redirect and keeps the headers on the same origin', async () => {
      mockFetch.mockResolvedValueOnce(redirect(301, '/moved'));
      const result = await get('https://api.example.com/old', { headers: { Authorization: 'x' } });
      expect(result.data).toBe('ok');
      expect(mockFetch.mock.calls[1]).toEqual([
        'https://api.example.com/moved',
        expect.objectContaining({ headers: { Authorization: 'x' } }),
      ]);
    });

    it('turns a redirected POST into a GET and drops credentials for another origin', async () => {
      mockFetch.mockResolvedValueOnce(redirect(303, 'https://other.example/'));
      await get('https://api.example.com/', {
        method: 'POST',
        body: '{}',
        headers: { Authorization: 'x', 'Content-Type': 'application/json', Accept: '*/*' },
      });
      expect(mockFetch.mock.calls[1]![1]).toMatchObject({
        method: 'GET',
        headers: { Accept: '*/*' },
      });
      expect(mockFetch.mock.calls[1]![1].body).toBeUndefined();
      expect(mockFetch.mock.calls[1]![1].headers).toEqual({ Accept: '*/*' });
    });

    it('keeps the method and body for a 307 redirect', async () => {
      mockFetch.mockResolvedValueOnce(redirect(307, '/again'));
      await get('https://api.example.com/', { method: 'POST', body: '{}' });
      expect(mockFetch.mock.calls[1]![1]).toMatchObject({ method: 'POST', body: '{}' });
    });

    it('gives up after five redirects', async () => {
      mockFetch.mockImplementation(async () => redirect(302, '/loop'));
      await expect(get('https://api.example.com/')).rejects.toThrow('Too many redirects');
      expect(mockFetch).toHaveBeenCalledTimes(6);
    });
  });
});
