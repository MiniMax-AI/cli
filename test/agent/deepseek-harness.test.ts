import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parse } from 'yaml';

import { applyAgentConfigurations, prepareAgentConfigurations } from '../../src/agent/configurator';
import type { AgentSetupOptions } from '../../src/agent/types';

const FACTORY = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`;

describe('DeepSeek Harness configuration', () => {
  let homeDir: string;
  let options: AgentSetupOptions;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'mmx-dsh-'));
    options = {
      agents: ['deepseek-harness'], homeDir, env: {}, region: 'cn',
      apiKey: 'sk-cp-test-only', model: 'MiniMax-M4',
    };
  });

  afterEach(() => rmSync(homeDir, { recursive: true, force: true }));

  it('writes MiniMax into web and desktop, plus an initialized headless profile', () => {
    const headless = join(homeDir, '.dsh', 'profiles', 'headless');
    mkdirSync(headless, { recursive: true });
    writeFileSync(join(headless, 'cordis.patch.yml'), FACTORY);

    const prepared = prepareAgentConfigurations(options);
    expect(prepared.map(file => file.path)).toEqual([
      join(homeDir, '.dsh', 'profiles', 'web', 'cordis.patch.yml'),
      join(homeDir, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
      join(headless, 'cordis.patch.yml'),
      join(homeDir, '.dsh', '.credentials.yaml'),
    ]);
    applyAgentConfigurations(prepared);

    const web = readFileSync(join(homeDir, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
    expect(web).toContain('!!js');
    expect(web).not.toContain('&a');
    const patch = parse(web);
    expect(patch[0].id).toBe('llm-pi-ai');
    expect(patch[0].config.providers['minimax-cn']).toMatchObject({
      displayName: 'MiniMax',
      apiKeyEnv: 'MINIMAX_CN_API_KEY',
      api: 'openai-completions',
      baseURL: 'https://api.minimax.cn/v1',
    });
    expect(patch[0].config.providers['minimax-cn'].models.map((model: { id: string }) => model.id))
      .toEqual(['MiniMax-M4', 'MiniMax-M3.1-Flash', 'DeepSeek-Flash']);
    expect(patch[0].config.providers['minimax-cn'].models[0]).toMatchObject({
      contextWindow: 1_000_000,
      maxTokens: 131072,
      input: ['text', 'image'],
      reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    });
    expect(patch[0].config.providers['minimax-cn'].models[2]).toMatchObject({
      id: 'DeepSeek-Flash',
      maxTokens: 393216,
      reasoningEfforts: {
        none: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
      },
    });
    expect(patch[1]).toEqual({
      id: 'agent-default-model',
      config: { provider: 'minimax-cn', model: 'MiniMax-M4' },
    });

    const headlessPatch = parse(readFileSync(join(headless, 'cordis.patch.yml'), 'utf8'));
    expect(headlessPatch).toContainEqual({ id: 'credentials', disabled: false });

    const credentials = parse(readFileSync(join(homeDir, '.dsh', '.credentials.yaml'), 'utf8'));
    expect(credentials.version).toBe(1);
    expect(credentials.refs.MINIMAX_CN_API_KEY).toBe(options.apiKey);
  });

  it('preserves other providers and is idempotent', () => {
    const web = join(homeDir, '.dsh', 'profiles', 'web');
    mkdirSync(web, { recursive: true });
    writeFileSync(join(web, 'cordis.patch.yml'), `- id: llm-pi-ai
  config:
    providers:
      existing:
        apiKeyEnv: EXISTING_KEY
`);
    applyAgentConfigurations(prepareAgentConfigurations({
      ...options, region: 'global', model: 'MiniMax-M3.1-Flash',
    }));
    const text = readFileSync(join(web, 'cordis.patch.yml'), 'utf8');
    const patch = parse(text);
    expect(patch[0].config.providers.existing.apiKeyEnv).toBe('EXISTING_KEY');
    expect(patch[0].config.providers.minimax.baseURL).toBe('https://api.minimax.io/v1');
    expect(patch[1].config).toEqual({ provider: 'minimax', model: 'MiniMax-M3.1-Flash' });

    const again = prepareAgentConfigurations({
      ...options, region: 'global', model: 'MiniMax-M3.1-Flash',
    });
    expect(again.every(file => file.before === file.after)).toBe(true);
  });
});
