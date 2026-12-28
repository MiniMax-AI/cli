import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatMessage } from '../../../src/types/api';

describe('text repl command', () => {
  it('is importable and has correct metadata', async () => {
    const mod = await import('../../../src/commands/text/repl');
    const cmd = mod.default;

    expect(cmd.name).toBe('text repl');
    expect(cmd.description).toContain('interactive');
    expect(cmd.options).toBeDefined();

    const options = cmd.options!;
    expect(options.length).toBeGreaterThan(0);

    // Verify key options exist
    const flagNames = options.map(o => o.flag);
    expect(flagNames.some(f => f.includes('model'))).toBe(true);
    expect(flagNames.some(f => f.includes('system'))).toBe(true);
    expect(flagNames.some(f => f.includes('max-tokens'))).toBe(true);
  });

  it('rejects non-interactive mode', async () => {
    const mod = await import('../../../src/commands/text/repl');
    const cmd = mod.default;

    const config = {
      region: 'global' as const,
      baseUrl: 'https://api.minimax.io',
      output: 'text' as const,
      timeout: 300,
      verbose: false,
      quiet: false,
      noColor: true,
      yes: false,
      dryRun: false,
      nonInteractive: true,
      async: false,
    };

    const flags = {
      apiKey: 'sk-test',
      region: 'global' as const,
      baseUrl: 'https://api.minimax.io',
      output: 'text' as const,
      timeout: 300,
      quiet: false,
      verbose: false,
      noColor: true,
      dryRun: false,
      nonInteractive: true,
      help: false,
      version: false,
      async: false,
      yes: false,
      _positional: [] as string[],
    };

    await expect(cmd.execute(config, flags)).rejects.toThrow('interactive');
  });

  it.skipIf(process.platform === 'win32')('interrupts only the current REPL turn and closes its stream', async () => {
    // A separate terminal exercises both raw input and the CLI's process-level SIGINT handler.
    const dir = mkdtempSync(join(tmpdir(), 'mmx-repl-'));
    // Keep the update check offline.
    writeFileSync(join(dir, 'update-state.json'), JSON.stringify({ lastChecked: Date.now() }));
    const requests: ChatMessage[][] = [];
    const closed = new Set<string>();
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const { messages } = await req.json() as { messages: ChatMessage[] };
        requests.push(messages);
        const turn = String(messages.at(-1)?.content);
        req.signal.addEventListener('abort', () => closed.add(turn));
        if (turn === 'wait') {
          return new Promise<Response>(resolve => {
            req.signal.addEventListener('abort', () => resolve(new Response()));
          });
        }
        if (turn === 'empty') {
          return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
        }
        const text = turn === 'stop' ? 'partial reply' : 'complete reply';
        const event = { type: 'content_block_delta', delta: { type: 'text_delta', text } };
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const done = turn === 'stop' ? '' : 'data: [DONE]\n\n';
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n${done}`));
            // Leave the connection open even after [DONE].
          },
        });
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
      },
    });

    let output = '';
    const decoder = new TextDecoder();
    const child = Bun.spawn({
      cmd: [
        process.execPath, join(import.meta.dir, '../../../src/main.ts'), 'text', 'repl',
        '--api-key', 'test-key', '--region', 'global', '--base-url', server.url.origin, '--quiet',
      ],
      env: { MMX_CONFIG_DIR: dir, NO_COLOR: '1' },
      terminal: { data: (_, bytes) => { output += decoder.decode(bytes, { stream: true }); } },
    });
    const input = (text: string) => {
      output = '';
      child.terminal!.write(text);
    };
    const atPrompt = () => /> \r?\n/.test(output);
    async function waitFor(condition: () => boolean) {
      for (let i = 0; i < 200 && !condition() && child.exitCode === null; i++) {
        await Bun.sleep(10);
      }
      expect(condition()).toBe(true);
    }

    try {
      await waitFor(atPrompt);
      // A plain multiline paste must not submit a second command.
      input('/help\r/exit\r');
      await waitFor(() => output.includes('Available commands') && atPrompt());
      input('first\r');
      await waitFor(() => closed.has('first') && atPrompt());
      input('empty\r');
      await waitFor(() => output.includes('[empty response]') && atPrompt());
      input('wait\r');
      await waitFor(() => requests.length === 3);
      child.kill('SIGINT');
      await waitFor(() => closed.has('wait') && atPrompt());
      expect(output).toContain('[interrupted]');
      input('stop\r');
      await waitFor(() => output.includes('partial reply'));
      // Input after Ctrl+C belongs to the next prompt, even in the same read.
      input('\x03next\r');
      await waitFor(() => closed.has('stop') && closed.has('next') && atPrompt());
      expect(output).toContain('[interrupted]');
      expect(output).not.toContain('[error]');

      expect(requests.at(-1)).toEqual([
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'complete reply' },
        { role: 'user', content: 'next' },
      ]);
      input('cancel\r\x03');
      await waitFor(atPrompt);
      expect(output).toContain('[interrupted]');

      input('\r\x03a\x03');
      await waitFor(() => output.split('Press Ctrl+C').length === 3);
      input('\x15\x03\x03');
      await waitFor(() => child.exitCode !== null);
      expect(await child.exited).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      child.terminal?.close();
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
