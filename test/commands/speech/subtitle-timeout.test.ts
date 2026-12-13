import { describe, expect, it, spyOn } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import synthesize from '../../../src/commands/speech/synthesize';
import type { Config } from '../../../src/config/schema';

async function runSubtitleDownload(mode: 'headers' | 'body' | 'success') {
  const directory = mkdtempSync(join(tmpdir(), 'mmx-subtitle-timeout-'));
  const output = join(directory, 'speech.mp3');
  let releaseHeaders = () => {};
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === '/v1/t2a_v2') {
        return Response.json({
          base_resp: { status_code: 0, status_msg: 'ok' },
          data: { status: 2, audio: Buffer.from('audio').toString('hex'), subtitle_file: new URL('/subtitles.json', request.url).href },
        });
      }
      if (mode === 'headers') {
        return new Promise<Response>(resolve => { releaseHeaders = () => resolve(Response.json([])); });
      }
      if (mode === 'body') {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new TextEncoder().encode('[')); },
        }), { headers: { 'content-type': 'application/json' } });
      }
      return Response.json([{ text: 'Hello', time_begin: 0, time_end: 500 }]);
    },
  });
  const config: Config = {
    apiKey: 'test-key', region: 'global', baseUrl: `http://127.0.0.1:${server.port}`,
    output: 'json', timeout: 0.05, verbose: false, quiet: true, noColor: true,
    yes: false, dryRun: false, nonInteractive: true, async: false,
  };
  const log = spyOn(console, 'log').mockImplementation(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = synthesize.execute(config, {
    text: 'Hello', out: output, subtitles: true, quiet: true, verbose: false,
    noColor: true, yes: false, dryRun: false, help: false, nonInteractive: true, async: false,
  });
  try {
    const completed = await Promise.race([
      pending.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 1000); }),
    ]);
    const subtitle = join(directory, 'speech.srt');
    return {
      completed,
      audio: readFileSync(output, 'utf8'),
      subtitle: existsSync(subtitle) ? readFileSync(subtitle, 'utf8') : undefined,
    };
  } finally {
    if (timer) clearTimeout(timer);
    releaseHeaders();
    await server.stop(true);
    await pending;
    log.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('speech subtitle download timeout', () => {
  for (const mode of ['headers', 'body'] as const) {
    it(`honors the request timeout when subtitle ${mode} stall without failing saved audio`, async () => {
      const result = await runSubtitleDownload(mode);
      expect(result.completed).toBe(true);
      expect(result.audio).toBe('audio');
      expect(result.subtitle).toBeUndefined();
    });
  }

  it('continues to save successful subtitles', async () => {
    const result = await runSubtitleDownload('success');
    expect(result.completed).toBe(true);
    expect(result.audio).toBe('audio');
    expect(result.subtitle).toBe('1\n00:00:00,000 --> 00:00:00,500\nHello');
  });
});
