import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { downloadFile } from '../../src/files/download';

const originalFetch = globalThis.fetch;
const directories: string[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('download output filenames', () => {
  it.each(['v'.repeat(240) + '.mp4', '片'.repeat(80) + '.mp4', 'video.mp4'])(
    'saves a valid destination filename: %s',
    async (name) => {
      const directory = mkdtempSync(join(tmpdir(), 'mmx-filename-'));
      directories.push(directory);
      const output = join(directory, name);
      writeFileSync(output, 'previous'); // Prove the destination itself is valid on this filesystem.
      globalThis.fetch = (async () => new Response('replacement', {
        headers: { 'content-length': '11' },
      })) as unknown as typeof fetch;

      await expect(downloadFile('https://example.com/video.mp4', output, { quiet: true, retries: 0 }))
        .resolves.toEqual({ size: 11 });

      expect(readFileSync(output, 'utf8')).toBe('replacement');
      expect(readdirSync(directory)).toEqual([name]);
    },
  );

  for (const mode of ['success', 'read-only-parent', 'truncated'] as const) {
    const symlinkIt = process.platform === 'win32' || (mode === 'read-only-parent' && process.getuid?.() === 0) ? it.skip : it;
    symlinkIt(`uses the effective symlink/.. directory in Bun (${mode})`, async () => {
      const directory = mkdtempSync(join(tmpdir(), 'mmx-bun-parent-'));
      directories.push(directory);
      const lexical = join(directory, 'lexical');
      const actual = join(directory, 'real');
      mkdirSync(lexical);
      mkdirSync(join(actual, 'nested'), { recursive: true });
      symlinkSync('../real/nested', join(lexical, 'jump'), 'dir');
      const output = `${lexical}/jump/../target.mp4`;
      writeFileSync(join(actual, 'target.mp4'), 'previous');
      globalThis.fetch = (async () => new Response('replacement', {
        headers: { 'content-length': mode === 'truncated' ? '100' : '11' },
      })) as unknown as typeof fetch;
      if (mode === 'read-only-parent') chmodSync(lexical, 0o500);
      try {
        const download = downloadFile('https://example.com/video.mp4', output, { quiet: true, retries: 0 });
        if (mode === 'truncated') await expect(download).rejects.toThrow('Download truncated');
        else await expect(download).resolves.toEqual({ size: 11 });
        expect(readFileSync(join(actual, 'target.mp4'), 'utf8')).toBe(mode === 'truncated' ? 'previous' : 'replacement');
        expect(existsSync(join(lexical, 'target.mp4'))).toBe(false);
        expect(readdirSync(lexical)).toEqual(['jump']);
        expect(readdirSync(actual).sort()).toEqual(['nested', 'target.mp4']);
      } finally {
        chmodSync(lexical, 0o700);
      }
    });
  }

  const node = Bun.which('node');
  const symlinkIt = process.platform === 'win32' || process.getuid?.() === 0 || !node ? it.skip : it;
  symlinkIt('keeps symlink/.. parent semantics under the supported Node runtime', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'mmx-filename-parent-'));
    directories.push(directory);
    const lexical = join(directory, 'lexical');
    const actual = join(directory, 'real');
    mkdirSync(lexical);
    mkdirSync(join(actual, 'nested'), { recursive: true });
    symlinkSync('../real/nested', join(lexical, 'jump'), 'dir');
    const output = `${lexical}/jump/../target.mp4`;
    writeFileSync(join(actual, 'target.mp4'), 'previous');

    const build = await Bun.build({
      entrypoints: [fileURLToPath(new URL('../../src/files/download.ts', import.meta.url))],
      target: 'node',
    });
    expect(build.success).toBe(true);
    const module = join(directory, 'download.mjs');
    writeFileSync(module, await build.outputs[0]!.text());
    chmodSync(lexical, 0o500);
    try {
      const child = Bun.spawnSync({
        cmd: [node!, '--input-type=module', '--eval', `
          const { downloadFile } = await import(process.argv[1]);
          globalThis.fetch = async () => new Response('replacement');
          await downloadFile('https://example.com/video.mp4', process.argv[2], { quiet: true, retries: 0 });
        `, pathToFileURL(module).href, output],
        stdout: 'pipe', stderr: 'pipe', timeout: 10000,
      });
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(readFileSync(join(actual, 'target.mp4'), 'utf8')).toBe('replacement');
      expect(existsSync(join(lexical, 'target.mp4'))).toBe(false);
      expect(readdirSync(actual).sort()).toEqual(['nested', 'target.mp4']);
    } finally {
      chmodSync(lexical, 0o700);
    }
  });
});
