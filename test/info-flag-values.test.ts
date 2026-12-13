import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function cli(arguments_: string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'mmx-info-flags-'));
  directories.push(directory);
  return Bun.spawnSync({
    cmd: [process.execPath, 'run', 'src/main.ts', ...arguments_],
    env: {
      ...process.env, MMX_CONFIG_DIR: directory, CI: '1',
      HTTPS_PROXY: '', https_proxy: '', HTTP_PROXY: '', http_proxy: '', ALL_PROXY: '', all_proxy: '',
    },
    stdout: 'pipe', stderr: 'pipe', timeout: 10000,
  });
}

describe('standalone information flags', () => {
  for (const value of ['--version', '-v', '--help', '-h']) {
    it(`keeps ${value} as the text option's literal value`, () => {
      const child = cli(['speech', 'synthesize', '--text', value, '--dry-run', '--output', 'json', '--region', 'global', '--api-key', 'test-key', '--non-interactive']);
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(child.stdout.toString()).toContain('"request"');
      expect(JSON.parse(child.stdout.toString()).request.text).toBe(value);
    });
  }

  it('continues to recognize a standalone version switch', () => {
    const child = cli(['speech', 'synthesize', '--version']);
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString()).toMatch(/^mmx /);
  });

  it('recognizes real help even when a version-looking token is a text value', () => {
    const child = cli(['speech', 'synthesize', '--text', '--version', '--help']);
    expect(child.exitCode).toBe(0);
    expect(child.stderr.toString()).toContain('speech synthesize');
    expect(child.stdout.toString()).not.toMatch(/^mmx /);
  });

  it('does not turn an equals-form value into an information switch', () => {
    const child = cli(['speech', 'synthesize', '--text=--help', '--dry-run', '--output', 'json', '--region', 'global', '--api-key', 'test-key', '--non-interactive']);
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString()).request.text).toBe('--help');
  });
});
