import { afterEach, describe, it, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withStubbedFetch } from '../../helpers/fetch-stub';
import { default as statusCommand } from '../../../src/commands/auth/status';
import { ExitCode } from '../../../src/errors/codes';
import type { Config } from '../../../src/config/schema';

const REPO_ROOT = join(import.meta.dir, '../../..');
const CLI_ENTRYPOINT = join(REPO_ROOT, 'src/main.ts');

const EXPECTED_NOT_AUTHENTICATED = {
  authenticated: false,
  message: 'Not authenticated.',
  hint: 'Run: mmx auth login\nOr set $MINIMAX_API_KEY',
};

const CLI_ENV_TO_CLEAR = [
  'MINIMAX_API_KEY',
  'MINIMAX_REGION',
  'MINIMAX_BASE_URL',
  'MINIMAX_OUTPUT',
  'MINIMAX_VERBOSE',
  'MINIMAX_TIMEOUT',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
] as const;

describe('auth status command', () => {
  const originalConfigDir = process.env.MMX_CONFIG_DIR;
  const configDirs: string[] = [];

  afterEach(() => {
    while (configDirs.length > 0) {
      const dir = configDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
    if (originalConfigDir === undefined) delete process.env.MMX_CONFIG_DIR;
    else process.env.MMX_CONFIG_DIR = originalConfigDir;
  });

  function makeTempConfigDir(prefix: string, configFile?: Record<string, unknown>): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    configDirs.push(dir);
    if (configFile) {
      writeFileSync(join(dir, 'config.json'), JSON.stringify(configFile));
    }
    return dir;
  }

  it('has correct name', () => {
    expect(statusCommand.name).toBe('auth status');
  });

  async function runStatus(
    options: {
      apiKey?: string;
      fileApiKey?: string;
      output?: 'json' | 'text';
      configFile?: Record<string, unknown>;
    } = {},
  ): Promise<string> {
    process.env.MMX_CONFIG_DIR = makeTempConfigDir('mmx-status-test-', options.configFile);

    const config: Config = {
      apiKey: options.apiKey,
      fileApiKey: options.fileApiKey,
      region: 'global',
      baseUrl: 'https://api.mmx.io',
      output: options.output ?? 'json',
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
    const lines: string[] = [];
    console.log = (msg?: unknown) => { lines.push(String(msg ?? '')); };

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

      return lines.join('\n');
    } finally {
      console.log = originalLog;
    }
  }

  async function runStatusJson(
    apiKey?: string,
    extra: { fileApiKey?: string; configFile?: Record<string, unknown> } = {},
  ): Promise<Record<string, unknown>> {
    return JSON.parse(await runStatus({ apiKey, output: 'json', ...extra })) as Record<string, unknown>;
  }

  function runCliStatus(
    args: string[],
    options: { preloadCode?: string; configFile?: Record<string, unknown> } = {},
  ) {
    const dir = makeTempConfigDir('mmx-status-cli-', options.configFile);
    const cliArgs: string[] = [];
    if (options.preloadCode) {
      const preloadPath = join(dir, 'mock-fetch.ts');
      writeFileSync(preloadPath, `${options.preloadCode}\n`);
      cliArgs.push('--preload', preloadPath);
    }
    cliArgs.push(CLI_ENTRYPOINT, 'auth', 'status', ...args);

    const env: NodeJS.ProcessEnv = { ...process.env, MMX_CONFIG_DIR: dir, CI: '1' };
    for (const key of CLI_ENV_TO_CLEAR) {
      delete env[key];
    }

    return spawnSync(process.execPath, cliArgs, {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf-8',
    });
  }

  it('shows not authenticated when no credentials', async () => {
    expect(await runStatusJson()).toEqual(EXPECTED_NOT_AUTHENTICATED);
  });

  it('keeps the existing usage snapshot on success', async () => {
    const usage = { model_remains: [], base_resp: { status_code: 0 } };
    await withStubbedFetch(() => Response.json(usage), async () => {
      expect(await runStatusJson('test-api-key')).toEqual({
        method: 'api-key', source: 'flag', key: 'test...-key', usage,
      });
    });
  });

  it('keeps a minimal success quota response with status_code 0 and omitted model_remains', async () => {
    const usage = { base_resp: { status_code: 0 } };
    await withStubbedFetch(() => Response.json(usage), async () => {
      expect(await runStatusJson('test-api-key')).toEqual({
        method: 'api-key', source: 'flag', key: 'test...-key', usage,
      });
    });
  });

  it('keeps the existing balance snapshot on success for secret keys', async () => {
    const balance = {
      available_amount: '98.00',
      cash_balance: '0.00',
      voucher_balance: '98.00',
      credit_balance: '0.00',
      owed_amount: '0.00',
      balance_alert_switch: false,
      balance_alert_threshold: '',
      base_resp: { status_code: 0, status_msg: 'success' },
    };
    await withStubbedFetch(() => Response.json(balance), async (sent) => {
      expect(await runStatusJson('sk-api-secret-key')).toEqual({
        method: 'api-key', source: 'flag', key: 'sk-a...-key', usage: balance,
      });
      expect(sent.url).toEndWith('/account/query_balance');
    });
  });

  it('keeps config file API key metadata on success', async () => {
    const usage = { model_remains: [] };
    await withStubbedFetch(() => Response.json(usage), async () => {
      expect(await runStatusJson(undefined, { fileApiKey: 'file-api-key' })).toEqual({
        method: 'api-key', source: 'config.json', key: 'file...-key', usage,
      });
    });
  });

  it('keeps OAuth JSON output unchanged without calling usage lookup', async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await withStubbedFetch(() => {
      throw new Error('Unexpected usage fetch for OAuth JSON status');
    }, async () => {
      expect(await runStatusJson(undefined, {
        configFile: {
          region: 'global',
          oauth: {
            access_token: 'oauth-access-token',
            refresh_token: 'oauth-refresh-token',
            expires_at: expiresAt,
            account: 'user@example.com',
          },
        },
      })).toEqual({
        method: 'oauth',
        source: 'config.json',
        token_expires: expiresAt,
        account: 'user@example.com',
      });
    });
  });

  const rejections = {
    'HTTP 401': () => new Response(null, { status: 401 }),
    'HTTP 403': () => new Response(null, { status: 403 }),
    'HTTP 401 with JSON null': () => Response.json(null, { status: 401 }),
    'HTTP 403 with JSON null': () => Response.json(null, { status: 403 }),
    'HTTP 401 with JSON primitive': () => Response.json('Unauthorized', { status: 401 }),
    'HTTP 403 with JSON array': () => Response.json(['Forbidden'], { status: 403 }),
    'API code 1004': () => Response.json({ base_resp: { status_code: 1004 } }),
    'API code 2049': () => Response.json({ base_resp: { status_code: 2049 } }),
    'string API code 2049': () => Response.json({ base_resp: { status_code: '2049' } }),
    'error code 1004': () => Response.json({ error: { code: 1004, message: 'unauthorized' } }),
    'error code 2049': () => Response.json({ error: { code: 2049, message: 'invalid api key' } }),
    'string error code 1004': () => Response.json({ error: { code: '1004', message: 'unauthorized' } }),
    'HTTP 400 with API code 2049': () => Response.json({ base_resp: { status_code: 2049 } }, { status: 400 }),
    'HTTP 400 with error code 2049': () => Response.json({ error: { code: 2049, message: 'invalid api key' } }, { status: 400 }),
  };

  for (const [name, respond] of Object.entries(rejections)) {
    it(`reports an explicit credential rejection (${name})`, async () => {
      await withStubbedFetch(respond, async () => {
        expect(await runStatusJson('test-api-key')).toEqual(EXPECTED_NOT_AUTHENTICATED);
      });
    });
  }

  it('reports an explicit credential rejection (API code 2049) for secret keys', async () => {
    await withStubbedFetch(
      () => Response.json({ base_resp: { status_code: 2049, status_msg: 'invalid api key' } }),
      async (sent) => {
        expect(await runStatusJson('sk-api-secret-key')).toEqual(EXPECTED_NOT_AUTHENTICATED);
        expect(sent.url).toEndWith('/account/query_balance');
      },
    );
  });

  const failures = {
    'rate limit (HTTP 429)': () => new Response(null, { status: 429 }),
    'service outage (HTTP 503)': () => new Response(null, { status: 503 }),
    'HTTP 503 with auth-like body': () => Response.json({ base_resp: { status_code: 2049 } }, { status: 503 }),
    'server error (HTTP 500)': () => new Response(null, { status: 500 }),
    'gateway timeout (HTTP 504)': () => new Response(null, { status: 504 }),
    'request timeout (HTTP 408)': () => new Response(null, { status: 408 }),
    'HTTP 400 without auth code': () => Response.json({ base_resp: { status_code: 1000 } }, { status: 400 }),
    'timeout (TimeoutError)': () => { throw new DOMException('Timed out', 'TimeoutError'); },
    'timeout (AbortError)': () => { throw new DOMException('Aborted', 'AbortError'); },
    'connection failure (TypeError)': () => { throw new TypeError('fetch failed'); },
    'connection refused (ECONNREFUSED)': () => {
      const err = new Error('connect ECONNREFUSED') as NodeJS.ErrnoException;
      err.code = 'ECONNREFUSED';
      throw err;
    },
    'invalid JSON (truncated)': () => new Response('{'),
    'invalid JSON (HTML gateway page)': () => new Response('<html>502 Bad Gateway</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }),
    'non-object JSON (null)': () => Response.json(null),
    'non-object JSON (string)': () => Response.json('Service Unavailable'),
    'non-object JSON (array)': () => Response.json([]),
    'empty JSON object': () => Response.json({}),
    'arbitrary proxy error JSON object': () => Response.json({ message: 'Service Unavailable' }),
    'empty base_resp without status_code': () => Response.json({ base_resp: {} }),
    'base_resp with only status_msg': () => Response.json({ base_resp: { status_msg: 'service unavailable' } }),
    'malformed base_resp': () => Response.json({ base_resp: 'error' }),
    'non-numeric base_resp status_code': () => Response.json({ base_resp: { status_code: '' } }),
    'non-array model_remains': () => Response.json({ model_remains: 'invalid', base_resp: { status_code: 0 } }),
    'error envelope without auth code': () => Response.json({ error: { message: 'temporary outage' } }),
    'quota error (1028)': () => Response.json({ base_resp: { status_code: 1028 } }),
  };

  for (const [name, respond] of Object.entries(failures)) {
    it(`reports unavailable usage without a login hint on ${name}`, async () => {
      await withStubbedFetch(respond, async () => {
        const result = await runStatusJson('test-api-key');
        expect(result).toEqual({
          method: 'api-key', source: 'flag', key: 'test...-key', usage_error: 'unavailable',
        });
        expect('authenticated' in result).toBe(false);
        expect('usage' in result).toBe(false);
        expect('hint' in result).toBe(false);
      });
    });
  }

  it('also handles an unavailable account balance for secret keys', async () => {
    await withStubbedFetch(() => new Response(null, { status: 503 }), async (sent) => {
      expect(await runStatusJson('sk-api-secret-key')).toEqual({
        method: 'api-key', source: 'flag', key: 'sk-a...-key', usage_error: 'unavailable',
      });
      expect(sent.url).toEndWith('/account/query_balance');
    });
  });

  it('rejects malformed account balance payloads for secret keys as unavailable', async () => {
    await withStubbedFetch(
      () => Response.json({ available_amount: 98, base_resp: { status_code: 0 } }),
      async () => {
        expect(await runStatusJson('sk-api-secret-key')).toEqual({
          method: 'api-key', source: 'flag', key: 'sk-a...-key', usage_error: 'unavailable',
        });
      },
    );
  });

  it('keeps text output behavior on quota service outage', async () => {
    await withStubbedFetch(() => new Response(null, { status: 503 }), async () => {
      const text = await runStatus({ apiKey: 'test-api-key', output: 'text' });
      expect(text).toContain('Authentication Status:');
      expect(text).toContain('Method: api-key');
      expect(text).toContain('Quota fetch failed:');
    });
  });

  it('CLI non-interactive exits with AUTH code before running status when no credentials exist', () => {
    const res = runCliStatus(['--output', 'json', '--non-interactive', '--region', 'global']);
    expect(res.status).toBe(ExitCode.AUTH);
    expect(res.stdout.trim()).toBe('');
    expect(res.stderr).toContain('No credentials found.');
  });

  it('CLI reports usage_error unavailable with exit 0 on HTTP 503 when region is known via flag', () => {
    const res = runCliStatus(
      ['--output', 'json', '--non-interactive', '--api-key', 'test-api-key', '--region', 'global'],
      { preloadCode: 'globalThis.fetch = async () => new Response(null, { status: 503 });' },
    );
    expect(res.status).toBe(ExitCode.SUCCESS);
    expect(res.stderr).toBe('');
    expect(JSON.parse(res.stdout)).toEqual({
      method: 'api-key',
      source: 'flag',
      key: 'test...-key',
      usage_error: 'unavailable',
    });
  });

  it('CLI reports usage_error unavailable with exit 0 on HTTP 503 when region is cached in config.json', () => {
    const res = runCliStatus(
      ['--output', 'json', '--non-interactive'],
      {
        configFile: { api_key: 'saved-api-key', region: 'global' },
        preloadCode: 'globalThis.fetch = async () => new Response(null, { status: 503 });',
      },
    );
    expect(res.status).toBe(ExitCode.SUCCESS);
    expect(res.stderr).toBe('');
    expect(JSON.parse(res.stdout)).toEqual({
      method: 'api-key',
      source: 'config.json',
      key: 'save...-key',
      usage_error: 'unavailable',
    });
  });

  it('CLI reports authenticated false with exit 0 on explicit rejection when region is known', () => {
    const res = runCliStatus(
      ['--output', 'json', '--non-interactive', '--api-key', 'test-api-key', '--region', 'global'],
      { preloadCode: 'globalThis.fetch = async () => new Response(null, { status: 401 });' },
    );
    expect(res.status).toBe(ExitCode.SUCCESS);
    expect(res.stderr).toBe('');
    expect(JSON.parse(res.stdout)).toEqual(EXPECTED_NOT_AUTHENTICATED);
  });

  it('CLI keeps automatic region detection exit code and stderr when region is unknown on HTTP 503', () => {
    const res = runCliStatus(
      ['--output', 'json', '--non-interactive', '--api-key', 'test-api-key'],
      { preloadCode: 'globalThis.fetch = async () => new Response(null, { status: 503 });' },
    );
    expect(res.status).toBe(ExitCode.GENERAL);
    expect(res.stdout.trim()).toBe('');
    expect(res.stderr).toContain('Could not determine the API key region.');
  });

  it('CLI keeps automatic region detection NETWORK exit code on unreachable endpoints', () => {
    const res = runCliStatus(
      ['--output', 'json', '--non-interactive', '--api-key', 'test-api-key'],
      { preloadCode: 'globalThis.fetch = async () => { throw new TypeError("fetch failed"); };' },
    );
    expect(res.status).toBe(ExitCode.NETWORK);
    expect(res.stdout.trim()).toBe('');
    expect(res.stderr).toContain('Could not reach the regional API endpoints.');
  });
});
