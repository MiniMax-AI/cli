import { defineCommand } from '../../command';
import { resolveCredential } from '../../auth/resolver';
import { loadCredentials } from '../../auth/credentials';
import { formatOutput, detectOutputFormat } from '../../output/formatter';
import { request, requestJson } from '../../client/http';
import { CLIError } from '../../errors/base';
import { ExitCode } from '../../errors/codes';
import { quotaEndpoint, selectUsageEndpoint, usageEndpoint } from '../../client/endpoints';
import { renderUsage } from '../../output/usage';
import { maskToken } from '../../utils/token';
import type { Config } from '../../config/schema';
import type { GlobalFlags } from '../../types/flags';
import type { UsageEndpointKind, UsageEndpointSelection } from '../../client/endpoints';
import type { AccountBalanceResponse, QuotaResponse } from '../../types/api';

type UsageSnapshotResult =
  | { usage: Record<string, unknown> }
  | { usage_error: 'unavailable' };

type AuthStatusJson =
  | {
      method: 'oauth';
      source: string;
      token_expires?: string;
      account?: string;
    }
  | ({
      method: 'api-key';
      source: string;
      key: string;
    } & UsageSnapshotResult);

const AUTH_REJECTED_API_CODES = new Set<number | string>([1004, 2049, '1004', '2049']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAuthRejectedCode(value: unknown): boolean {
  return (typeof value === 'number' || typeof value === 'string')
    && AUTH_REJECTED_API_CODES.has(value);
}

function isAuthRejectedPayload(raw: Record<string, unknown>): boolean {
  const baseCode = isRecord(raw.base_resp) ? raw.base_resp.status_code : undefined;
  const errorCode = isRecord(raw.error) ? raw.error.code : undefined;
  return isAuthRejectedCode(baseCode) || isAuthRejectedCode(errorCode);
}

function isValidUsagePayload(
  raw: Record<string, unknown>,
  kind: UsageEndpointKind,
): boolean {
  if (raw.error != null) return false;

  const baseResp = raw.base_resp;
  let baseCode: unknown;
  if (baseResp != null) {
    if (!isRecord(baseResp) || baseResp.status_code !== 0) return false;
    baseCode = baseResp.status_code;
  }

  if (kind === 'account-balance') {
    return typeof raw.available_amount === 'string';
  }

  if (Array.isArray(raw.model_remains)) return true;
  return baseCode === 0 && raw.model_remains == null;
}

async function usageSnapshot(
  config: Config,
  endpoint: UsageEndpointSelection,
): Promise<UsageSnapshotResult> {
  try {
    // Inspect HTTP status and API codes before generic error mapping would discard them.
    const response = await request(config, { url: endpoint.url, rawError: true });

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new CLIError('API key rejected.', ExitCode.AUTH);
    }

    if (!response.ok && response.status !== 400) {
      await response.body?.cancel().catch(() => undefined);
      return { usage_error: 'unavailable' };
    }

    const raw: unknown = await response.json();
    if (!isRecord(raw)) {
      return { usage_error: 'unavailable' };
    }

    if (isAuthRejectedPayload(raw)) {
      throw new CLIError('API key rejected.', ExitCode.AUTH);
    }

    if (response.ok && isValidUsagePayload(raw, endpoint.kind)) {
      return { usage: raw };
    }
  } catch (error) {
    if (error instanceof CLIError && error.exitCode === ExitCode.AUTH) throw error;
  }
  return { usage_error: 'unavailable' };
}

export default defineCommand({
  name: 'auth status',
  description: 'Show current authentication state and quota snapshot',
  usage: 'mmx auth status',
  examples: [
    'mmx auth status',
    'mmx auth status --output json',
  ],
  async run(config: Config, _flags: GlobalFlags) {
    try {
      const credential = await resolveCredential(config);
      const format = detectOutputFormat(config.output);

      if (format !== 'text') {
        let result: AuthStatusJson;
        if (credential.method === 'oauth') {
          const creds = await loadCredentials();
          result = {
            method: 'oauth',
            source: credential.source,
            ...(creds ? { token_expires: creds.expires_at } : {}),
            ...(creds?.account ? { account: creds.account } : {}),
          };
        } else {
          const endpoint = selectUsageEndpoint(config.baseUrl, credential);
          const snapshot = await usageSnapshot(config, endpoint);
          result = {
            method: 'api-key',
            source: credential.source,
            key: maskToken(credential.token),
            ...snapshot,
          };
        }
        console.log(formatOutput(result, format));
        return;
      }

      // Text format — rich output
      console.log('Authentication Status:');
      console.log(`  Method: ${credential.method}`);
      console.log(`  Source: ${credential.source}`);

      const token = credential.token;
      console.log(`  Key:    ${maskToken(token)}`);

      if (credential.method === 'oauth') {
        const creds = await loadCredentials();
        if (creds) {
          if (creds.account) console.log(`  Account: ${creds.account}`);
          const expiresAt = new Date(creds.expires_at);
          const minutesLeft = Math.round((expiresAt.getTime() - Date.now()) / 60000);
          console.log(`  Expires in: ${minutesLeft} minutes`);
        }
      } else {
        const url = usageEndpoint(config.baseUrl, token);
        try {
          const response = await requestJson<AccountBalanceResponse | QuotaResponse>(config, { url });
          renderUsage(response, config, token);
        } catch (e) {
          console.log(`  Quota fetch failed: ${(e as Error).message}`);
        }
        return;
      }

      // Fetch quota snapshot
      process.stderr.write('Fetching quota snapshot...\n');
      try {
        const url = quotaEndpoint(config.baseUrl);
        const quota = await requestJson<QuotaResponse>(config, { url, method: 'GET' });
        renderUsage(quota, config);
      } catch (e) {
        console.log(`  Quota fetch failed: ${(e as Error).message}`);
      }

    } catch {
      const format = detectOutputFormat(config.output);
      const result = {
        authenticated: false,
        message: 'Not authenticated.',
        hint: 'Run: mmx auth login\nOr set $MINIMAX_API_KEY',
      };
      console.log(formatOutput(result, format));
    }
  },
});
