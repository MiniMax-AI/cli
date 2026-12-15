import { afterEach, describe, it, expect } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { default as synthesizeCommand } from '../../../src/commands/speech/synthesize';
import { createMockServer, jsonResponse, type MockServer } from '../../helpers/mock-server';

const baseConfig = {
  apiKey: 'test-key',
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

const baseFlags = {
  quiet: false,
  verbose: false,
  noColor: true,
  yes: false,
  dryRun: false,
  help: false,
  nonInteractive: true,
  async: false,
};

const audioBytes = Buffer.from('mock audio bytes');
const audioHex = audioBytes.toString('hex');

async function captureExecution(fn: () => Promise<void>): Promise<{
  stdoutCalls: string[];
  stderr: string;
}> {
  const originalLog = console.log;
  const originalStderrWrite = process.stderr.write;
  const stdoutCalls: string[] = [];
  let stderr = '';

  console.log = (message?: unknown) => {
    stdoutCalls.push(String(message ?? ''));
  };
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8');
    return true;
  }) as typeof process.stderr.write;

  try {
    await fn();
    return { stdoutCalls, stderr };
  } finally {
    console.log = originalLog;
    process.stderr.write = originalStderrWrite;
  }
}

function speechResponse(subtitlePath?: string): Response {
  return jsonResponse({
    base_resp: { status_code: 0, status_msg: 'success' },
    data: {
      audio: audioHex,
      status: 2,
      ...(subtitlePath ? { subtitle_file: subtitlePath } : {}),
    },
    extra_info: {
      audio_length: 1200,
      audio_size: audioBytes.length,
      audio_sample_rate: 32000,
    },
  });
}

describe('speech synthesize output', () => {
  let server: MockServer | undefined;
  let tempDir: string | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it('emits one JSON object containing saved audio fields and the subtitle path', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'mmx-synth-json-'));
    const outPath = join(tempDir, 'fixture.mp3');
    const subtitlePath = join(tempDir, 'fixture.srt');
    server = createMockServer({
      routes: {
        '/v1/t2a_v2': () => speechResponse(`${server!.url}/subtitles.json`),
        '/subtitles.json': () => jsonResponse([
          { text: 'First line', time_begin: 0, time_end: 750 },
        ]),
      },
    });

    const { stdoutCalls } = await captureExecution(async () => {
      await synthesizeCommand.execute(
        { ...baseConfig, baseUrl: server!.url, output: 'json' },
        {
          ...baseFlags,
          text: 'Fixture',
          subtitles: true,
          out: outPath,
          output: 'json',
        },
      );
    });

    expect(stdoutCalls).toHaveLength(1);
    expect(JSON.parse(stdoutCalls[0]!)).toEqual({
      saved: outPath,
      duration_ms: 1200,
      size_bytes: audioBytes.length,
      sample_rate: 32000,
      subtitles: subtitlePath,
    });
    expect(readFileSync(outPath)).toEqual(audioBytes);
    expect(readFileSync(subtitlePath, 'utf-8')).toBe(
      '1\n00:00:00,000 --> 00:00:00,750\nFirst line',
    );
  });

  it('emits the audio JSON object once when subtitle download fails', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'mmx-synth-subtitle-fail-'));
    const outPath = join(tempDir, 'fixture.mp3');
    const subtitlePath = join(tempDir, 'fixture.srt');
    server = createMockServer({
      routes: {
        '/v1/t2a_v2': () => speechResponse(`${server!.url}/subtitles.json`),
        '/subtitles.json': () => new Response('unavailable', { status: 503 }),
      },
    });

    const { stdoutCalls, stderr } = await captureExecution(async () => {
      await synthesizeCommand.execute(
        { ...baseConfig, baseUrl: server!.url, output: 'json' },
        {
          ...baseFlags,
          text: 'Fixture',
          subtitles: true,
          out: outPath,
          output: 'json',
        },
      );
    });

    expect(stdoutCalls).toHaveLength(1);
    expect(JSON.parse(stdoutCalls[0]!)).toEqual({
      saved: outPath,
      duration_ms: 1200,
      size_bytes: audioBytes.length,
      sample_rate: 32000,
    });
    expect(stderr).toContain('Warning: failed to download subtitles: Failed to download subtitle file: 503');
    expect(existsSync(outPath)).toBe(true);
    expect(existsSync(subtitlePath)).toBe(false);
  });

  it('emits one audio JSON object when subtitles are requested but omitted by the API', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'mmx-synth-no-subtitle-'));
    const outPath = join(tempDir, 'fixture.mp3');
    server = createMockServer({
      routes: {
        '/v1/t2a_v2': () => speechResponse(),
      },
    });

    const { stdoutCalls, stderr } = await captureExecution(async () => {
      await synthesizeCommand.execute(
        { ...baseConfig, baseUrl: server!.url, output: 'json' },
        {
          ...baseFlags,
          text: 'Fixture',
          subtitles: true,
          out: outPath,
          output: 'json',
        },
      );
    });

    expect(stdoutCalls).toHaveLength(1);
    expect(JSON.parse(stdoutCalls[0]!)).toEqual({
      saved: outPath,
      duration_ms: 1200,
      size_bytes: audioBytes.length,
      sample_rate: 32000,
    });
    expect(stderr).toContain('Warning: subtitles requested but not returned by API');
  });

  it('keeps separate text outputs when subtitles are saved', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'mmx-synth-text-'));
    const outPath = join(tempDir, 'fixture.mp3');
    const subtitlePath = join(tempDir, 'fixture.srt');
    server = createMockServer({
      routes: {
        '/v1/t2a_v2': () => speechResponse(`${server!.url}/subtitles.json`),
        '/subtitles.json': () => jsonResponse([
          { text: 'First line', time_begin: 0, time_end: 750 },
        ]),
      },
    });

    const { stdoutCalls } = await captureExecution(async () => {
      await synthesizeCommand.execute(
        { ...baseConfig, baseUrl: server!.url, output: 'text' },
        {
          ...baseFlags,
          text: 'Fixture',
          subtitles: true,
          out: outPath,
          output: 'text',
        },
      );
    });

    expect(stdoutCalls).toHaveLength(2);
    expect(stdoutCalls[0]).toContain(`saved: ${outPath}`);
    expect(stdoutCalls[1]).toBe(`subtitles: ${subtitlePath}`);
  });

  it('keeps separate quiet output paths when subtitles are saved', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'mmx-synth-quiet-'));
    const outPath = join(tempDir, 'fixture.mp3');
    const subtitlePath = join(tempDir, 'fixture.srt');
    server = createMockServer({
      routes: {
        '/v1/t2a_v2': () => speechResponse(`${server!.url}/subtitles.json`),
        '/subtitles.json': () => jsonResponse([
          { text: 'First line', time_begin: 0, time_end: 750 },
        ]),
      },
    });

    const { stdoutCalls } = await captureExecution(async () => {
      await synthesizeCommand.execute(
        { ...baseConfig, baseUrl: server!.url, output: 'json', quiet: true },
        {
          ...baseFlags,
          text: 'Fixture',
          subtitles: true,
          out: outPath,
          output: 'json',
          quiet: true,
        },
      );
    });

    expect(stdoutCalls).toEqual([outPath, subtitlePath]);
  });
});
