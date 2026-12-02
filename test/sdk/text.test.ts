import { describe, it, expect, afterEach } from 'bun:test';
import { createMockServer, jsonResponse, sseResponse, type MockServer } from '../helpers/mock-server';
import { withStubbedFetch } from '../helpers/fetch-stub';
import { ExitCode } from '../../src/errors/codes';
import { MiniMaxSDK } from '../../src/sdk';
import { TextSDK } from '../../src/sdk/text';

describe('MiniMaxSDK.text', () => {
  let server: MockServer;

  afterEach(() => {
    server?.close();
  });

  it('sends the default model and max_tokens when omitted', async () => {
    let requestBody: unknown;
    server = createMockServer({
      routes: {
        '/anthropic/v1/messages': async (req) => {
          requestBody = await req.json();
          return jsonResponse({
            id: 'msg-123',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'Hello!' }],
            model: 'MiniMax-M3.1-Flash',
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 5 },
          });
        },
      },
    });

    const sdk = new MiniMaxSDK({
      apiKey: 'test-key',
      baseUrl: server.url,
    });

    const result = await sdk.text.chat({
      messages: [{ role: 'user', content: 'Hello' }],
    });

    expect(result.id).toBe('msg-123');
    expect(requestBody).toMatchObject({
      model: 'MiniMax-M3.1-Flash',
      max_tokens: 4096,
    });
  });

  it('streaming skips empty SSE data events', async () => {
    let requestBody: unknown;
    const chunk = JSON.stringify({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'Hi' },
    });

    server = createMockServer({
      routes: {
        '/anthropic/v1/messages': async (req) => {
          requestBody = await req.json();
          return sseResponse([
            { data: chunk },
            { data: '' },
            { data: chunk },
          ]);
        },
      },
    });

    const sdk = new MiniMaxSDK({
      apiKey: 'test-key',
      baseUrl: server.url,
    });

    const stream = await sdk.text.chat({
      model: 'MiniMax-M3',
      messages: [{ role: 'user', content: 'Hi' }],
      stream: true,
    });

    const events = [];
    for await (const event of stream) {
      events.push(event);
    }

    expect(events.length).toBe(2);
    expect(events[0].type).toBe('content_block_delta');
    expect(events[1].type).toBe('content_block_delta');
    expect(requestBody).toMatchObject({ model: 'MiniMax-M3', stream: true });
  });
});

describe('TextSDK.validateParams', () => {
  const sdk = new TextSDK({ apiKey: 'sk-test', region: 'global' });

  for (const stream of [false, true]) {
    const mode = stream ? 'streaming' : 'non-streaming';
    const cases = [
      { name: 'omitted', params: { stream } },
      { name: 'empty', params: { stream, messages: [] } },
    ];

    for (const { name, params } of cases) {
      it(`rejects ${name} messages before sending a ${mode} request`, async () => {
        await withStubbedFetch(() => jsonResponse({}), async (sent) => {
          await expect(sdk.chat(params)).rejects.toMatchObject({
            name: 'SDKError',
            message: 'At least one message is required.',
            exitCode: ExitCode.USAGE,
          });
          expect(sent.url).toBe('');
        });
      });
    }
  }
});
