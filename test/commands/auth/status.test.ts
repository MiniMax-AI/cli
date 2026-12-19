import { afterEach, describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withStubbedFetch } from '../../helpers/fetch-stub';
import { default as statusCommand } from '../../../src/commands/auth/status';

describe('auth status command', () => {
  const originalConfigDir = process.env.MMX_CONFIG_DIR;
  let configDir: string | undefined;

  afterEach(() => {
    if (configDir) rmSync(configDir, { recursive: true, force: true });
    if (originalConfigDir === undefined) delete process.env.MMX_CONFIG_DIR;
    else process.env.MMX_CONFIG_DIR = originalConfigDir;
    configDir = undefined;
  });

  it('has correct name', () => {
    expect(statusCommand.name).toBe('auth status');
  });

  async function runStatus(apiKey?: string) {
    configDir = mkdtempSync(join(tmpdir(), 'mmx-status-test-'));
    process.env.MMX_CONFIG_DIR = configDir;

    const config = {
      apiKey,
      region: 'global' as const,
      baseUrl: 'https://api.mmx.io',
      output: 'json' as const,
      timeout: 10,
      verbose: false,
      quiet: false,
      noColor: true,
      yes: false,
      dryRun: false,
      nonInteractive: true,
      async: false,
    };

    const originalLog = console.log;
    let output = '';
    console.log = (msg: string) => { output += msg; };

    try {
      await statusCommand.execute(config, {
        quiet: false,
        verbose: false,
        noColor: true,
        yes: false,
        dryRun: false,
        help: false,
        nonInteractive: true,
        async: false,
      });

      return JSON.parse(output);
    } finally {
      console.log = originalLog;
    }
  }

  it('shows not authenticated when no credentials', async () => {
    expect((await runStatus()).authenticated).toBe(false);
  });

  it('keeps the existing usage snapshot on success', async () => {
    const usage = { model_remains: [], base_resp: { status_code: 0 } };
    await withStubbedFetch(() => Response.json(usage), async () => {
      expect(await runStatus('test-api-key')).toEqual({
        method: 'api-key', source: 'flag', key: 'test...-key', usage,
      });
    });
  });

  const rejections = {
    'HTTP 401': () => new Response(null, { status: 401 }),
    'HTTP 403': () => new Response(null, { status: 403 }),
    'HTTP 401 with JSON null': () => Response.json(null, { status: 401 }),
    'HTTP 403 with JSON null': () => Response.json(null, { status: 403 }),
    'API code 1004': () => Response.json({ base_resp: { status_code: 1004 } }),
    'API code 2049': () => Response.json({ base_resp: { status_code: 2049 } }),
  };

  for (const [name, respond] of Object.entries(rejections)) {
    it(`reports an explicit credential rejection (${name})`, async () => {
      await withStubbedFetch(respond, async () => {
        expect(await runStatus('test-api-key')).toMatchObject({
          authenticated: false, message: 'Not authenticated.',
        });
      });
    });
  }

  const failures = {
    'rate limit': () => new Response(null, { status: 429 }),
    'service outage': () => new Response(null, { status: 503 }),
    'timeout': () => { throw new DOMException('Timed out', 'TimeoutError'); },
    'connection failure': () => { throw new TypeError('fetch failed'); },
    'invalid JSON': () => new Response('{'),
    'quota error': () => Response.json({ base_resp: { status_code: 1028 } }),
  };

  for (const [name, respond] of Object.entries(failures)) {
    it(`reports unavailable usage without a login hint on ${name}`, async () => {
      await withStubbedFetch(respond, async () => {
        expect(await runStatus('test-api-key')).toEqual({
          method: 'api-key', source: 'flag', key: 'test...-key', usage_error: 'unavailable',
        });
      });
    });
  }

  it('also handles an unavailable account balance for secret keys', async () => {
    await withStubbedFetch(() => new Response(null, { status: 503 }), async (sent) => {
      expect(await runStatus('sk-api-secret-key')).toEqual({
        method: 'api-key', source: 'flag', key: 'sk-a...-key', usage_error: 'unavailable',
      });
      expect(sent.url).toEndWith('/account/query_balance');
    });
  });
});
