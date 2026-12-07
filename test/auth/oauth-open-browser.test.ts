import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { EventEmitter } from 'events';

// Fake child_process that behaves like Node when the launcher binary is
// missing: the error goes to the execFile callback if there is one, otherwise
// it is emitted on the child, and an 'error' event with no listener crashes
// the process. We record that instead of throwing.
let unhandledChildErrors = 0;
const launched: string[] = [];

function fakeLaunch(cmd: string, args: unknown[], ...rest: unknown[]): EventEmitter {
  launched.push(cmd);
  const child = new EventEmitter();
  const cb = rest.find(r => typeof r === 'function') as ((e: Error) => void) | undefined;
  const err = Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' });
  queueMicrotask(() => {
    if (cb) cb(err);
    else if (child.listenerCount('error') > 0) child.emit('error', err);
    else unhandledChildErrors++;
  });
  return child;
}

mock.module('child_process', () => ({ execFile: fakeLaunch, spawn: fakeLaunch }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let deviceCodeLogin: any;
const originalFetch = globalThis.fetch;
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

beforeEach(async () => {
  unhandledChildErrors = 0;
  launched.length = 0;
  deviceCodeLogin = (await import('../../src/auth/oauth')).deviceCodeLogin;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(process, 'platform', originalPlatform);
});

function stubFetch(): void {
  globalThis.fetch = mock(async (url: string, opts?: RequestInit) => {
    if (String(url).includes('device/code')) {
      const state = new URLSearchParams(String(opts?.body)).get('state');
      return {
        status: 200, ok: true,
        json: async () => ({
          user_code: 'X', verification_uri: 'about:blank',
          expired_in: Date.now() + 120_000, interval: 10, state,
        }),
      } as Response;
    }
    return {
      status: 200, ok: true,
      json: async () => ({
        status: 'success', access_token: 'at', refresh_token: 'rt',
        expired_in: Date.now() + 86_400_000,
      }),
    } as Response;
  }) as unknown as typeof fetch;
}

describe('deviceCodeLogin when the browser launcher is missing', () => {
  for (const [platform, bin] of [['linux', 'xdg-open'], ['darwin', 'open'], ['win32', 'cmd.exe']] as const) {
    it(`does not leave an unhandled child error on ${platform}`, async () => {
      Object.defineProperty(process, 'platform', { value: platform });
      stubFetch();
      const result = await deviceCodeLogin('global');
      expect(launched).toEqual([bin]);
      expect(unhandledChildErrors).toBe(0);
      expect(result.access_token).toBe('at');
    });
  }
});
