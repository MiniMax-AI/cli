import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { saveCredentials } from '../../src/auth/credentials';
import { request, requestJson } from '../../src/client/http';
import { CLI_VERSION } from '../../src/version';
import { createMockServer, jsonResponse, type MockServer } from '../helpers/mock-server';
import type { Config } from '../../src/config/schema';

function makeConfig(baseUrl: string): Config {
  return {
    apiKey: 'test-api-key',
    region: 'global',
    baseUrl,
    output: 'text',
    timeout: 10,
    verbose: false,
    quiet: false,
    noColor: false,
    yes: false,
    dryRun: false,
    nonInteractive: false,
    async: false,
  };
}

describe('HTTP client', () => {
  let server: MockServer;

  afterEach(() => {
    server?.close();
  });

  it('makes authenticated GET request', async () => {
    let userAgent: string | null = null;
    server = createMockServer({
      routes: {
        '/v1/test': (req) => {
          userAgent = req.headers.get('user-agent');
          return jsonResponse({ result: 'ok' });
        },
      },
    });

    const config = makeConfig(server.url);
    const result = await requestJson<{ result: string }>(config, {
      url: `${server.url}/v1/test`,
    });

    expect(result.result).toBe('ok');
    expect(userAgent ?? '').toBe(`mmx-cli/${CLI_VERSION}`);
  });

  it.each(['bearer', 'x-api-key'] as const)('logs only the auth method for %s requests', async authStyle => {
    let authenticated = false;
    server = createMockServer({
      routes: {
        '/v1/test': (req) => {
          authenticated = authStyle === 'bearer'
            ? req.headers.get('authorization') === `Bearer ${config.apiKey}`
            : req.headers.get('x-api-key') === config.apiKey;
          return jsonResponse({ result: 'ok' });
        },
      },
    });

    const config = { ...makeConfig(server.url), verbose: true, quiet: true };
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await requestJson(config, { url: `${server.url}/v1/test`, authStyle });
      const authMessages = stderr.mock.calls.filter(([message]) => String(message).startsWith('> Auth:'));

      expect(authMessages.length).toBe(1);
      expect(authMessages[0]?.[0] === '> Auth: api-key\n').toBe(true);
      expect(authenticated).toBe(true);
    } finally {
      stderr.mockRestore();
    }
  });

  it('logs only the auth method when using cached OAuth credentials', async () => {
    const accessToken = 'test-access-token';
    let authenticated = false;
    server = createMockServer({
      routes: {
        '/v1/test': (req) => {
          authenticated = req.headers.get('authorization') === `Bearer ${accessToken}`;
          return jsonResponse({ result: 'ok' });
        },
      },
    });

    const config = { ...makeConfig(server.url), apiKey: undefined, verbose: true, quiet: true };
    const url = `${server.url}/v1/test`;
    const configDir = mkdtempSync(join(tmpdir(), 'mmx-http-oauth-'));
    const originalConfigDir = process.env.MMX_CONFIG_DIR;
    const localFetch = globalThis.fetch;
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((
      (input: string | URL | Request, init?: RequestInit) => {
        if (input !== url) throw new Error('Expected only the mock HTTP request');
        return localFetch(input, init);
      }
    ) as typeof fetch);
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
    process.env.MMX_CONFIG_DIR = configDir;

    try {
      await saveCredentials({
        access_token: accessToken,
        refresh_token: 'test-refresh-token',
        expires_at: new Date(Date.now() + 3600000).toISOString(),
        token_type: 'Bearer',
      });
      await requestJson(config, { url });
      const authMessages = stderr.mock.calls.filter(([message]) => String(message).startsWith('> Auth:'));

      expect(authMessages.length).toBe(1);
      expect(authMessages[0]?.[0] === '> Auth: oauth\n').toBe(true);
      expect(authenticated).toBe(true);
    } finally {
      stderr.mockRestore();
      fetchSpy.mockRestore();
      if (originalConfigDir !== undefined) process.env.MMX_CONFIG_DIR = originalConfigDir;
      else delete process.env.MMX_CONFIG_DIR;
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('makes POST request with body', async () => {
    server = createMockServer({
      routes: {
        '/v1/test': async (req) => {
          const body = await req.json();
          return jsonResponse({ echo: body });
        },
      },
    });

    const config = makeConfig(server.url);
    const result = await requestJson<{ echo: unknown }>(config, {
      url: `${server.url}/v1/test`,
      method: 'POST',
      body: { hello: 'world' },
    });

    expect(result.echo).toEqual({ hello: 'world' });
  });

  it('throws CLIError on 401', async () => {
    server = createMockServer({
      routes: {
        '/v1/test': () => jsonResponse({ error: 'unauthorized' }, 401),
      },
    });

    const config = makeConfig(server.url);
    await expect(
      requestJson(config, { url: `${server.url}/v1/test` }),
    ).rejects.toThrow('API key rejected');
  });

  it('throws CLIError on 429', async () => {
    server = createMockServer({
      routes: {
        '/v1/test': () => jsonResponse({ base_resp: { status_code: 0, status_msg: 'too many' } }, 429),
      },
    });

    const config = makeConfig(server.url);
    await expect(
      requestJson(config, { url: `${server.url}/v1/test` }),
    ).rejects.toThrow('Rate limit');
  });

  it('aborts a streaming request when response headers stall', async () => {
    let aborted = false;
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(init.signal?.reason);
          }, { once: true });
        })
    ) as unknown as typeof fetch);

    try {
      const config = makeConfig('https://example.com');
      await expect(request(config, {
        url: 'https://example.com/stream',
        stream: true,
        timeout: 0.02,
        noAuth: true,
      })).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(aborted).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('aborts and cancels a streaming response when its body stalls', async () => {
    let aborted = false;
    let cancelled = false;
    const encoder = new TextEncoder();
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((
      (_input: string | URL | Request, init?: RequestInit) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
        }, { once: true });

        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: first\n\n'));
          },
          cancel() {
            cancelled = true;
          },
        });
        return Promise.resolve(new Response(body));
      }
    ) as unknown as typeof fetch);

    try {
      const config = makeConfig('https://example.com');
      const response = await request(config, {
        url: 'https://example.com/stream',
        stream: true,
        timeout: 0.02,
        noAuth: true,
      });
      const reader = response.body!.getReader();

      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: first\n\n');
      await expect(reader.read()).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(aborted).toBe(true);
      expect(cancelled).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('allows an active stream to outlive a single timeout interval', async () => {
    let aborted = false;
    const encoder = new TextEncoder();
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((
      (_input: string | URL | Request, init?: RequestInit) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
        }, { once: true });

        let interval: ReturnType<typeof setInterval> | undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            let chunk = 0;
            interval = setInterval(() => {
              controller.enqueue(encoder.encode(String(chunk)));
              chunk += 1;
              if (chunk === 6) {
                clearInterval(interval);
                controller.close();
              }
            }, 10);
          },
          cancel() {
            if (interval) clearInterval(interval);
          },
        });
        return Promise.resolve(new Response(body));
      }
    ) as unknown as typeof fetch);

    try {
      const config = makeConfig('https://example.com');
      const response = await request(config, {
        url: 'https://example.com/stream',
        stream: true,
        timeout: 0.03,
        noAuth: true,
      });
      const chunks: string[] = [];

      for await (const chunk of response.body!) {
        chunks.push(new TextDecoder().decode(chunk));
      }

      expect(chunks).toEqual(['0', '1', '2', '3', '4', '5']);
      expect(aborted).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('cancels the network request when the response consumer cancels', async () => {
    let aborted = false;
    let cancelled = false;
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((
      (_input: string | URL | Request, init?: RequestInit) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
        }, { once: true });

        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        });
        return Promise.resolve(new Response(body));
      }
    ) as unknown as typeof fetch);

    try {
      const config = makeConfig('https://example.com');
      const response = await request(config, {
        url: 'https://example.com/stream',
        stream: true,
        timeout: 1,
        noAuth: true,
      });

      await response.body!.cancel('consumer stopped');

      expect(aborted).toBe(true);
      expect(cancelled).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
