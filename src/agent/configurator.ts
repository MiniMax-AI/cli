import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { homedir, tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, resolve } from 'path';

import {
  applyEdits,
  modify,
  parse,
  type ParseError,
} from 'jsonc-parser/lib/esm/main.js';
import { parse as parseToml } from 'smol-toml';
import { isMap, isSeq, parseDocument, type Document } from 'yaml';

import { CLIError } from '../errors/base';
import { ExitCode } from '../errors/codes';
import {
  MINIMAX_MODELS,
  isTokenPlanApiKey,
  modelsForApiKey,
  type AgentId,
  type AgentSetupOptions,
  type AppliedAgentFile,
  type MiniMaxModelId,
  type PreparedAgentFile,
} from './types';

const JSON_FORMATTING = { insertSpaces: true, tabSize: 2, eol: '\n' };
const TOML_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
const CODEX_MODEL_CATALOG_FILENAME = 'mmx-model-catalog.json';
const CODEX_MODEL_CATALOG_OWNER = 'mmx agent setup';
const INVALID_CONFIG_HINT = 'Fix the existing configuration file and retry. No files were changed.';

function minimaxModel(modelId: MiniMaxModelId) {
  const model = MINIMAX_MODELS.find(candidate => candidate.id === modelId);
  if (!model) throw new CLIError(`Unsupported MiniMax model: ${modelId}`, ExitCode.USAGE);
  return model;
}

function catalogModels(options: AgentSetupOptions) {
  return modelsForApiKey(options.apiKey);
}

function claudeHaikuModel(options: AgentSetupOptions, selectedClaudeId: string): string {
  return isTokenPlanApiKey(options.apiKey) ? 'DeepSeek-Flash' : selectedClaudeId;
}

function claudeModelId(modelId: MiniMaxModelId): string {
  return modelId === 'MiniMax-M4' || modelId === 'MiniMax-M3.1-Flash' || modelId === 'MiniMax-M3'
    ? `${modelId}[1m]`
    : modelId;
}

function grokModelProfile(modelId: MiniMaxModelId): string {
  return modelId === 'MiniMax-M3'
    ? 'minimax'
    : modelId.toLowerCase().replaceAll('.', '-');
}

export function endpointsForRegion(region: AgentSetupOptions['region']) {
  const host = region === 'cn' ? 'https://api.minimax.cn' : 'https://api.minimax.io';
  return {
    anthropic: `${host}/anthropic`,
    openai: `${host}/v1`,
  };
}

function pathFromOverride(value: string | undefined, fallback: string, home: string): string {
  if (!value?.trim()) return fallback;
  return isAbsolute(value) ? value : resolve(home, value);
}

function ohMyPiConfigPaths(home: string, env: NodeJS.ProcessEnv): string[] {
  // Match OMP's profile/env precedence, including an explicitly empty OMP_PROFILE.
  const profile = (env.OMP_PROFILE ?? env.PI_PROFILE)?.trim();
  const root = join(home, env.PI_CONFIG_DIR || '.omp');
  const validProfile = (name: string) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)
    && !name.endsWith('.')
    && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i.test(name);
  let dir: string;
  if (profile && profile !== 'default') {
    if (!validProfile(profile)) {
      throw new CLIError('Invalid Oh my Pi profile name.', ExitCode.USAGE);
    }
    dir = join(root, 'profiles', profile, 'agent');
  } else {
    // A parent OMP process propagates its named profile's directory. Selecting
    // the default profile must discard that inherited value, as OMP itself does.
    const inheritedProfile = env.PI_PROFILE?.trim();
    const inheritedDir = inheritedProfile && inheritedProfile !== 'default' && validProfile(inheritedProfile)
      ? join(root, 'profiles', inheritedProfile, 'agent') : undefined;
    const override = env.PI_CODING_AGENT_DIR === inheritedDir ? undefined : env.PI_CODING_AGENT_DIR;
    dir = override ? resolve(override) : join(root, 'agent');
  }
  return ['models', 'config'].map(name => {
    const yml = join(dir, `${name}.yml`);
    const yaml = join(dir, `${name}.yaml`);
    if (existsSync(yml)) return yml;
    if (existsSync(yaml)) return yaml;
    const legacy = join(dir, name === 'models' ? 'models.json' : 'settings.json');
    if (existsSync(legacy)) {
      throw new CLIError(
        'Oh my Pi has legacy JSON configuration that needs migration.',
        ExitCode.GENERAL,
        'Run omp once with the same profile/environment to migrate it to YAML, then retry. No files were changed.',
      );
    }
    return yml;
  });
}

function configPathsForAgent(
  agent: AgentId,
  options: AgentSetupOptions,
): string[] {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;

  switch (agent) {
    case 'claude-code': {
      const dir = pathFromOverride(env.CLAUDE_CONFIG_DIR, join(home, '.claude'), home);
      return [join(dir, 'settings.json')];
    }
    case 'codex': {
      const dir = pathFromOverride(env.CODEX_HOME, join(home, '.codex'), home);
      return [join(dir, 'config.toml'), join(dir, CODEX_MODEL_CATALOG_FILENAME)];
    }
    case 'grok':
      return [join(pathFromOverride(env.GROK_HOME, join(home, '.grok'), home), 'config.toml')];
    case 'opencode': {
      if (env.OPENCODE_CONFIG?.trim()) {
        const customPath = env.OPENCODE_CONFIG.trim();
        return [isAbsolute(customPath) ? customPath : resolve(customPath)];
      }
      const xdgConfig = pathFromOverride(env.XDG_CONFIG_HOME, join(home, '.config'), home);
      const configDir = join(xdgConfig, 'opencode');
      const jsonPath = join(configDir, 'opencode.json');
      const jsoncPath = join(configDir, 'opencode.jsonc');
      // OpenCode merges both files and applies JSONC after JSON, so writing JSONC
      // ensures the selected MiniMax model is not overridden by the other file.
      return [existsSync(jsoncPath) ? jsoncPath : jsonPath];
    }
    case 'hermes': {
      const dir = pathFromOverride(env.HERMES_HOME, join(home, '.hermes'), home);
      return [join(dir, 'config.yaml'), join(dir, '.env')];
    }
    case 'pi': {
      const dir = pathFromOverride(
        env.PI_CODING_AGENT_DIR,
        join(home, '.pi', 'agent'),
        home,
      );
      return [join(dir, 'models.json'), join(dir, 'settings.json')];
    }
    case 'oh-my-pi':
      return ohMyPiConfigPaths(home, env);
    case 'deepseek-harness':
      return [...dshProfilePaths(options), join(dshHome(options), '.credentials.yaml')];
    case 'zed': {
      // Mirrors Zed's paths::config_dir().
      if (process.platform === 'win32') {
        return [join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Zed', 'settings.json')];
      }
      const xdgConfig = process.platform === 'darwin'
        ? join(home, '.config')
        : env.FLATPAK_XDG_CONFIG_HOME
          || pathFromOverride(env.XDG_CONFIG_HOME, join(home, '.config'), home);
      return [join(xdgConfig, 'zed', 'settings.json')];
    }
  }
}

function readExisting(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function readPrepared(path: string): { targetPath: string; before: string | null } {
  const targetPath = writeTarget(path);
  return { targetPath, before: readExisting(targetPath) };
}

function assertObjectRoot(value: unknown, label: string): asserts value is Record<string, unknown> {
  assertObject(value, `${label} must contain a JSON object at its root.`);
}

function assertObject(
  value: unknown,
  message: string,
): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CLIError(
      message,
      ExitCode.GENERAL,
      INVALID_CONFIG_HINT,
    );
  }
}

function parseJsoncObject(source: string, label: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const root = parse(source, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  }) as unknown;
  if (errors.length > 0) {
    throw new CLIError(
      `${label} is not valid JSON/JSONC.`,
      ExitCode.GENERAL,
      INVALID_CONFIG_HINT,
    );
  }
  assertObjectRoot(root, label);
  return root;
}

function updateJsonc(
  before: string | null,
  label: string,
  updates: Array<{ path: Array<string | number>; value: unknown }>,
): string {
  let source = before ?? '{}\n';
  parseJsoncObject(source, label);

  for (const update of updates) {
    source = applyEdits(source, modify(source, update.path, update.value, {
      formattingOptions: JSON_FORMATTING,
    }));
  }
  return source.endsWith('\n') ? source : `${source}\n`;
}

interface TomlSection {
  bodyStart: number;
  end: number;
}

function findTomlSection(source: string, sectionName: string): TomlSection | undefined {
  const lines = source.match(/.*(?:\r?\n|$)/g)?.filter(Boolean) ?? [];
  let offset = 0;
  let found: TomlSection | undefined;

  for (const line of lines) {
    const table = line.match(/^\s*\[([^\][\r\n]+)]\s*(?:#.*)?(?:\r?\n)?$/);
    const arrayTable = line.match(/^\s*\[\[([^\][\r\n]+)]]\s*(?:#.*)?(?:\r?\n)?$/);
    if (table || arrayTable) {
      if (found) {
        found.end = offset;
        return found;
      }
      if (table?.[1]?.trim() === sectionName) {
        found = {
          bodyStart: offset + line.length,
          end: source.length,
        };
      }
    }
    offset += line.length;
  }
  return found;
}

function tomlCommentSuffix(line: string): string {
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote === '"' && char === '\\') {
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#') {
      let start = index;
      while (start > 0 && /[ \t]/.test(line[start - 1]!)) start -= 1;
      return line.slice(start);
    }
  }
  return '';
}

function replaceTomlAssignments(
  body: string,
  entries: Record<string, string | number | boolean>,
): string {
  let updated = body;
  for (const [key, value] of Object.entries(entries)) {
    if (!TOML_KEY_PATTERN.test(key)) {
      throw new CLIError(`Invalid TOML key: ${key}`, ExitCode.GENERAL);
    }
    const rendered = typeof value === 'string' ? JSON.stringify(value) : String(value);
    const line = `${key} = ${rendered}`;
    const assignment = new RegExp(`^(\\s*)${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=.*$`, 'm');
    if (assignment.test(updated)) {
      updated = updated.replace(
        assignment,
        (match, indent: string) => `${indent}${line}${tomlCommentSuffix(match)}`,
      );
    } else {
      if (updated.length > 0 && !updated.endsWith('\n')) updated += '\n';
      updated += `${line}\n`;
    }
  }
  return updated;
}

function upsertTomlSection(
  source: string,
  sectionName: string,
  entries: Record<string, string | number | boolean>,
): string {
  const section = findTomlSection(source, sectionName);
  if (section) {
    const body = source.slice(section.bodyStart, section.end);
    return source.slice(0, section.bodyStart)
      + replaceTomlAssignments(body, entries)
      + source.slice(section.end);
  }

  let updated = source;
  if (updated.length > 0 && !updated.endsWith('\n')) updated += '\n';
  if (updated.length > 0 && !updated.endsWith('\n\n')) updated += '\n';
  updated += `[${sectionName}]\n${replaceTomlAssignments('', entries)}`;
  return updated;
}

function upsertTomlRoot(
  source: string,
  entries: Record<string, string | number | boolean>,
): string {
  const firstSection = source.search(/^\s*\[/m);
  const rootEnd = firstSection === -1 ? source.length : firstSection;
  const root = replaceTomlAssignments(source.slice(0, rootEnd), entries);
  return root + source.slice(rootEnd);
}

function removeTomlRootAssignments(source: string, keys: string[]): string {
  const firstSection = source.search(/^\s*\[/m);
  const rootEnd = firstSection === -1 ? source.length : firstSection;
  const assignments = new RegExp(`^([ \\t]*)(?:${keys.join('|')})[ \\t]*=.*(?:\\r?\\n|$)`, 'gm');
  const root = source.slice(0, rootEnd).replace(assignments, (match, indent: string) => {
    const newline = match.endsWith('\r\n') ? '\r\n' : match.endsWith('\n') ? '\n' : '';
    const comment = tomlCommentSuffix(match.replace(/\r?\n$/, '')).trimStart();
    return comment ? `${indent}${comment}${newline}` : '';
  });
  return root + source.slice(rootEnd);
}

function updateToml(
  before: string | null,
  label: string,
  root: Record<string, string | number | boolean>,
  sections: Array<{ name: string; entries: Record<string, string | number | boolean> }>,
): string {
  let source = before ?? '';
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  try {
    parseToml(source);
  } catch {
    throw new CLIError(
      `${label} is not valid TOML.`,
      ExitCode.GENERAL,
      INVALID_CONFIG_HINT,
    );
  }

  if (source.includes('"""') || source.includes("'''")) {
    throw new CLIError(
      `${label} contains a multiline string that mmx cannot safely preserve.`,
      ExitCode.GENERAL,
      'Update this configuration manually. No files were changed.',
    );
  }

  source = upsertTomlRoot(source, root);
  for (const section of sections) {
    source = upsertTomlSection(source, section.name, section.entries);
  }
  if (!source.endsWith('\n')) source += '\n';

  try {
    parseToml(source);
  } catch {
    throw new CLIError(
      `Could not safely merge ${label}.`,
      ExitCode.GENERAL,
      'No files were changed. Convert inline TOML tables to standard table sections and retry.',
    );
  }
  return source;
}

function updateHermesYaml(
  before: string | null,
  provider: 'minimax' | 'minimax-cn',
  model: MiniMaxModelId,
  baseUrl: string,
  apiKey: string,
): string {
  const document = parseDocument(before ?? '{}\n');
  if (document.errors.length > 0) {
    throw new CLIError(
      `Hermes config.yaml is not valid YAML: ${document.errors[0]?.message ?? 'parse error'}`,
      ExitCode.GENERAL,
      INVALID_CONFIG_HINT,
    );
  }
  const root = document.toJS() as unknown;
  assertObjectRoot(root, 'Hermes config.yaml');
  if (typeof root.model === 'string') {
    document.deleteIn(['model']);
  } else if (root.model !== undefined) {
    assertObject(
      root.model,
      'Hermes config.yaml model section must be an object.',
    );
  }
  if (root.providers !== undefined) {
    assertObject(
      root.providers,
      'Hermes config.yaml providers section must be an object.',
    );
  }
  if (root.model_overrides !== undefined) {
    assertObject(
      root.model_overrides,
      'Hermes config.yaml model_overrides section must be an object.',
    );
  }
  if (root.agent !== undefined) {
    assertObject(
      root.agent,
      'Hermes config.yaml agent section must be an object.',
    );
  }
  const reasoningOverrides = (root.agent as Record<string, unknown> | undefined)
    ?.reasoning_overrides;
  if (reasoningOverrides !== undefined) {
    assertObject(
      reasoningOverrides,
      'Hermes config.yaml agent.reasoning_overrides section must be an object.',
    );
  }
  const providerOverrides = (root.model_overrides as Record<string, unknown> | undefined)?.[provider];
  if (providerOverrides !== undefined) {
    assertObject(
      providerOverrides,
      `Hermes config.yaml model_overrides.${provider} section must be an object.`,
    );
  }
  const modelMap = providerOverrides as Record<string, unknown> | undefined;
  for (const candidate of modelsForApiKey(apiKey)) {
    if (modelMap?.[candidate.id] !== undefined) {
      assertObject(
        modelMap[candidate.id],
        `Hermes model override for ${candidate.id} must be an object.`,
      );
    }
    const hermesContextWindow = 1_000_000;
    document.setIn(
      ['model_overrides', provider, candidate.id, 'context_window'],
      hermesContextWindow,
    );
    document.setIn(
      ['model_overrides', provider, candidate.id, 'supports_vision'],
      candidate.input.some(input => input === 'image'),
    );
  }
  const selectedModel = minimaxModel(model);
  document.setIn(['model', 'default'], model);
  document.setIn(['model', 'provider'], provider);
  document.setIn(['model', 'base_url'], baseUrl);
  document.setIn(
    ['model', 'context_length'],
    model === 'MiniMax-M3.1-Flash' || model === 'MiniMax-M3'
      ? 1_000_000
      : selectedModel.contextWindow,
  );
  if ((reasoningOverrides as Record<string, unknown> | undefined)?.['MiniMax-M3'] === undefined) {
    // Hermes currently serializes enabled MiniMax thinking with the legacy
    // budget-based shape. Omitting thinking is the safe M3 default.
    document.setIn(['agent', 'reasoning_overrides', 'MiniMax-M3'], 'none');
  }
  return document.toString();
}

function dotenvValue(value: string): string {
  return /^[A-Za-z0-9_./:-]+$/.test(value)
    ? value
    : JSON.stringify(value);
}

function updateDotenv(before: string | null, key: string, value: string): string {
  const source = before ?? '';
  const line = `${key}=${dotenvValue(value)}`;
  const pattern = new RegExp(`^(?:export\\s+)?${key}=.*$`, 'gm');
  let found = false;
  let updated = source.replace(pattern, () => {
    if (found) return '';
    found = true;
    return line;
  });
  if (!found) {
    if (updated.length > 0 && !updated.endsWith('\n')) updated += '\n';
    updated += `${line}\n`;
  }
  return updated.endsWith('\n') ? updated : `${updated}\n`;
}

function prepareClaude(options: AgentSetupOptions, path: string): PreparedAgentFile[] {
  const prepared = readPrepared(path);
  const parsed = parseJsoncObject(prepared.before ?? '{}', 'Claude Code settings.json');
  const existingPicker = parsed.modelPicker;
  if (existingPicker !== undefined) {
    assertObject(
      existingPicker,
      'Claude Code settings.json modelPicker section must be an object.',
    );
  }
  const existingPickerOptions = existingPicker?.options;
  if (existingPickerOptions !== undefined && !Array.isArray(existingPickerOptions)) {
    throw new CLIError(
      'Claude Code settings.json modelPicker.options must be an array.',
      ExitCode.GENERAL,
      INVALID_CONFIG_HINT,
    );
  }
  const existingReplaceBuiltIns = existingPicker?.replaceBuiltInOptions;
  if (existingReplaceBuiltIns !== undefined && typeof existingReplaceBuiltIns !== 'boolean') {
    throw new CLIError(
      'Claude Code settings.json modelPicker.replaceBuiltInOptions must be a boolean.',
      ExitCode.GENERAL,
      INVALID_CONFIG_HINT,
    );
  }
  const endpoints = endpointsForRegion(options.region);
  const model = claudeModelId(options.model);
  const models = catalogModels(options);
  const pickerOptions = models.map(candidate => ({
    model: claudeModelId(candidate.id),
    label: candidate.id,
    description: candidate.id === options.model
      ? `1M supported · ${candidate.id === 'MiniMax-M3.1-Flash'
        && (options.m31ContextWindow ?? 524288) !== 1_000_000 ? '512K' : '1M'} compact`
      : '1M supported',
  }));
  const managedPickerModels = new Set([
    ...models.flatMap(candidate => [
      candidate.id,
      claudeModelId(candidate.id),
    ]),
    // Drop a prior Token Plan DeepSeek-Flash row when rewriting for paygo.
    'DeepSeek-Flash',
  ]);
  const pickerUpdates: Array<{ path: Array<string | number>; value: unknown }> = [];
  if (existingPickerOptions === undefined) {
    pickerUpdates.push({ path: ['modelPicker', 'options'], value: pickerOptions });
  } else {
    const managedIndexes = existingPickerOptions.flatMap((entry, index) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return [];
      const entryModel = (entry as Record<string, unknown>).model;
      return typeof entryModel === 'string' && managedPickerModels.has(entryModel) ? [index] : [];
    });
    for (const index of managedIndexes.reverse()) {
      pickerUpdates.push({ path: ['modelPicker', 'options', index], value: undefined });
    }
    const firstNewIndex = existingPickerOptions.length - managedIndexes.length;
    pickerOptions.forEach((value, index) => {
      pickerUpdates.push({ path: ['modelPicker', 'options', firstNewIndex + index], value });
    });
  }
  const env = {
    ANTHROPIC_BASE_URL: endpoints.anthropic,
    ANTHROPIC_AUTH_TOKEN: options.apiKey,
    API_TIMEOUT_MS: '3000000',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(
      options.model === 'MiniMax-M3.1-Flash'
        ? options.m31ContextWindow ?? 524288
        : minimaxModel(options.model).contextWindow,
    ),
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: claudeHaikuModel(options, model),
  };
  return [{
    agent: 'claude-code',
    path,
    ...prepared,
    after: updateJsonc(prepared.before, 'Claude Code settings.json', [
      ...Object.entries(env).map(([key, value]) => ({ path: ['env', key], value })),
      ...pickerUpdates,
      {
        path: ['modelPicker', 'replaceBuiltInOptions'],
        value: existingReplaceBuiltIns ?? true,
      },
    ]),
  }];
}

function codexModelCatalog(options: AgentSetupOptions): string {
  return `${JSON.stringify({
    _managed_by: CODEX_MODEL_CATALOG_OWNER,
    models: catalogModels(options).map((model, priority) => {
      const contextWindow = model.id === 'MiniMax-M3.1-Flash'
        ? options.m31ContextWindow ?? 524288 : model.contextWindow;
      return {
        slug: model.id,
        display_name: model.id,
        description: model.id === 'MiniMax-M3.1-Flash'
          ? 'MiniMax M3.1 Flash'
          : 'MiniMax',
        default_reasoning_level: model.codex.defaultReasoningLevel,
        supported_reasoning_levels: model.codex.supportedReasoningLevels,
        shell_type: 'shell_command',
        visibility: 'list',
        supported_in_api: true,
        priority,
        base_instructions: `You are Codex, a coding agent based on ${model.id}. You and the user share the same workspace and collaborate to achieve the user's goals.`,
        supports_reasoning_summaries: true,
        default_reasoning_summary: 'none',
        support_verbosity: false,
        truncation_policy: { mode: 'tokens', limit: 10000 },
        supports_parallel_tool_calls: true,
        experimental_supported_tools: [],
        prefer_websockets: false,
        apply_patch_tool_type: 'freeform',
        web_search_tool_type: 'text',
        supports_image_detail_original: false,
        tool_mode: 'code_mode_only',
        multi_agent_version: 'v2',
        use_responses_lite: false,
        effective_context_window_percent: contextWindow === 1_000_000 ? 85 : 95,
        auto_compact_token_limit: null,
        reasoning_summary_format: 'experimental',
        supports_search_tool: true,
        context_window: contextWindow,
        max_context_window: contextWindow,
        input_modalities: [...model.input],
      };
    }),
  }, null, 2)}\n`;
}

function prepareCodex(options: AgentSetupOptions, paths: string[]): PreparedAgentFile[] {
  const [configPath, catalogPath] = paths;
  if (!configPath || !catalogPath) {
    throw new CLIError('Codex paths are incomplete.', ExitCode.GENERAL);
  }
  const config = readPrepared(configPath);
  const endpoints = endpointsForRegion(options.region);
  const model = minimaxModel(options.model);
  let configAfter = updateToml(config.before, 'Codex config.toml', {
    model: options.model,
    model_reasoning_effort: model.codex.defaultReasoningLevel,
    model_provider: 'minimax',
  }, [{
    name: 'model_providers.minimax',
    entries: {
      name: 'MiniMax',
      base_url: endpoints.openai,
      experimental_bearer_token: options.apiKey,
      wire_api: 'responses',
    },
  }]);
  const configuredCatalog = parseToml(configAfter).model_catalog_json;
  if (configuredCatalog !== undefined && configuredCatalog !== CODEX_MODEL_CATALOG_FILENAME) {
    throw new CLIError(
      'Codex config.toml already uses a user-managed model catalog.',
      ExitCode.GENERAL,
      'Remove model_catalog_json to let mmx manage a MiniMax-only catalog, or configure Codex manually. No files were changed.',
    );
  }

  const catalog = readPrepared(catalogPath);
  if (catalog.before !== null) {
    const root = parseJsoncObject(catalog.before, 'Codex mmx-model-catalog.json');
    if (root._managed_by !== CODEX_MODEL_CATALOG_OWNER) {
      throw new CLIError(
        `Codex ${CODEX_MODEL_CATALOG_FILENAME} is not managed by mmx.`,
        ExitCode.GENERAL,
        'Rename or remove that file, then retry. No files were changed.',
      );
    }
  }
  configAfter = removeTomlRootAssignments(configAfter, [
    'model_context_window',
    'model_auto_compact_token_limit',
  ]);
  configAfter = upsertTomlRoot(configAfter, {
    model_catalog_json: CODEX_MODEL_CATALOG_FILENAME,
  });
  return [
    {
      agent: 'codex',
      path: configPath,
      ...config,
      after: configAfter,
    },
    {
      agent: 'codex',
      path: catalogPath,
      ...catalog,
      after: codexModelCatalog(options),
    },
  ];
}

function prepareGrok(options: AgentSetupOptions, path: string): PreparedAgentFile[] {
  const prepared = readPrepared(path);
  const endpoints = endpointsForRegion(options.region);
  const sections = catalogModels(options).map(model => ({
    name: `model.${grokModelProfile(model.id)}`,
    entries: {
      model: model.id,
      base_url: endpoints.openai,
      name: model.id,
      api_key: options.apiKey,
      api_backend: 'chat_completions',
      context_window: model.contextWindow,
      max_completion_tokens: model.maxTokens,
    },
  }));
  return [{
    agent: 'grok',
    path,
    ...prepared,
    after: updateToml(prepared.before, 'Grok config.toml', {}, [
      { name: 'models', entries: { default: grokModelProfile(options.model) } },
      ...sections,
    ]),
  }];
}

function prepareOpenCode(options: AgentSetupOptions, path: string): PreparedAgentFile[] {
  const prepared = readPrepared(path);
  const parsed = parseJsoncObject(prepared.before ?? '{}', 'OpenCode opencode.json');
  const provider = parsed.provider;
  if (provider !== undefined) {
    assertObject(
      provider,
      'OpenCode opencode.json provider section must be an object.',
    );
  }
  const minimax = provider?.minimax;
  if (minimax !== undefined) {
    assertObject(
      minimax,
      'OpenCode opencode.json provider.minimax section must be an object.',
    );
  }
  for (const key of ['options', 'models'] as const) {
    const value = minimax?.[key];
    if (value !== undefined) {
      assertObject(
        value,
        `OpenCode opencode.json provider.minimax.${key} section must be an object.`,
      );
    }
  }
  const configuredModels = minimax?.models as Record<string, unknown> | undefined;
  for (const model of catalogModels(options)) {
    const configuredModel = configuredModels?.[model.id];
    if (configuredModel !== undefined) {
      assertObject(
        configuredModel,
        `OpenCode model definition for ${model.id} must be an object.`,
      );
    }
    const limit = (configuredModel as Record<string, unknown> | undefined)?.limit;
    if (limit !== undefined) {
      assertObject(
        limit,
        `OpenCode model definition for ${model.id} limit must be an object.`,
      );
    }
    const modalities = (configuredModel as Record<string, unknown> | undefined)?.modalities;
    if (modalities !== undefined) {
      assertObject(
        modalities,
        `OpenCode model definition for ${model.id} modalities must be an object.`,
      );
    }
    if (model.id !== 'MiniMax-M3') {
      const variants = (configuredModel as Record<string, unknown> | undefined)?.variants;
      if (variants !== undefined) {
        assertObject(variants, `OpenCode model definition for ${model.id} variants must be an object.`);
      }
    }
  }
  const endpoints = endpointsForRegion(options.region);
  const modelUpdates = catalogModels(options).flatMap((model) => {
    const input: Array<'text' | 'image'> = [...model.input];
    return [
      { path: ['provider', 'minimax', 'models', model.id, 'name'], value: model.id },
      { path: ['provider', 'minimax', 'models', model.id, 'reasoning'], value: true },
      { path: ['provider', 'minimax', 'models', model.id, 'temperature'], value: false },
      {
        path: ['provider', 'minimax', 'models', model.id, 'attachment'],
        value: input.includes('image'),
      },
      {
        path: ['provider', 'minimax', 'models', model.id, 'modalities', 'input'],
        value: input,
      },
      {
        path: ['provider', 'minimax', 'models', model.id, 'modalities', 'output'],
        value: ['text'],
      },
      {
        path: ['provider', 'minimax', 'models', model.id, 'limit', 'context'],
        value: model.id === 'MiniMax-M3.1-Flash'
          ? options.m31ContextWindow ?? 524288 : model.contextWindow,
      },
      {
        path: ['provider', 'minimax', 'models', model.id, 'limit', 'output'],
        value: model.maxTokens,
      },
    ];
  });
  const alwaysThinkingUpdates = (['MiniMax-M4', 'MiniMax-M3.1-Flash'] as const).flatMap((id) => {
    const modelPath = ['provider', 'minimax', 'models', id];
    return [
      { path: [...modelPath, 'interleaved'], value: { field: 'reasoning_content' } },
      { path: [...modelPath, 'variants', 'none', 'disabled'], value: true },
      { path: [...modelPath, 'variants', 'thinking', 'disabled'], value: true },
      { path: [...modelPath, 'variants', 'default', 'reasoningEffort'], value: 'max' },
      ...(['low', 'medium', 'high', 'xhigh', 'max'] as const).map(effort => ({
        path: [...modelPath, 'variants', effort, 'reasoningEffort'],
        value: effort,
      })),
    ];
  });
  return [{
    agent: 'opencode',
    path,
    ...prepared,
    after: updateJsonc(prepared.before, 'OpenCode opencode.json', [
      { path: ['provider', 'minimax', 'npm'], value: '@ai-sdk/openai-compatible' },
      { path: ['provider', 'minimax', 'name'], value: 'MiniMax' },
      { path: ['provider', 'minimax', 'options', 'baseURL'], value: endpoints.openai },
      { path: ['provider', 'minimax', 'options', 'apiKey'], value: options.apiKey },
      { path: ['provider', 'minimax', 'options', 'setCacheKey'], value: undefined },
      ...modelUpdates,
      ...alwaysThinkingUpdates,
      ...(isTokenPlanApiKey(options.apiKey) ? [] : [
        { path: ['provider', 'minimax', 'models', 'DeepSeek-Flash'], value: undefined },
      ]),
      { path: ['model'], value: `minimax/${options.model}` },
    ]),
  }];
}

function prepareHermes(options: AgentSetupOptions, paths: string[]): PreparedAgentFile[] {
  const [yamlPath, envPath] = paths;
  if (!yamlPath || !envPath) throw new CLIError('Hermes paths are incomplete.', ExitCode.GENERAL);
  const yaml = readPrepared(yamlPath);
  const dotenv = readPrepared(envPath);
  const endpoints = endpointsForRegion(options.region);
  const provider = options.region === 'cn' ? 'minimax-cn' : 'minimax';
  const apiKeyName = options.region === 'cn' ? 'MINIMAX_CN_API_KEY' : 'MINIMAX_API_KEY';
  return [
    {
      agent: 'hermes',
      path: yamlPath,
      ...yaml,
      after: updateHermesYaml(yaml.before, provider, options.model, endpoints.anthropic, options.apiKey),
    },
    {
      agent: 'hermes',
      path: envPath,
      ...dotenv,
      after: updateDotenv(dotenv.before, apiKeyName, options.apiKey),
    },
  ];
}

function preparePi(options: AgentSetupOptions, paths: string[]): PreparedAgentFile[] {
  const [modelsPath, settingsPath] = paths;
  if (!modelsPath || !settingsPath) throw new CLIError('Pi paths are incomplete.', ExitCode.GENERAL);
  const models = readPrepared(modelsPath);
  const settings = readPrepared(settingsPath);
  const parsed = parseJsoncObject(models.before ?? '{}', 'Pi models.json');
  const endpoints = endpointsForRegion(options.region);
  const providerId = options.region === 'cn' ? 'minimax-cn' : 'minimax';
  const providers = parsed.providers;
  if (providers !== undefined) {
    assertObject(
      providers,
      'Pi models.json providers section must be an object.',
    );
  }
  const provider = providers?.[providerId];
  if (provider !== undefined) {
    assertObject(
      provider,
      `Pi models.json providers.${providerId} section must be an object.`,
    );
  }
  const existingModels = provider?.models;
  if (existingModels !== undefined && !Array.isArray(existingModels)) {
    throw new CLIError(
      `Pi models.json providers.${providerId}.models must be an array.`,
      ExitCode.GENERAL,
      INVALID_CONFIG_HINT,
    );
  }
  const providerUpdates: Array<{ path: Array<string | number>; value: unknown }> = [
    { path: ['providers', providerId, 'name'], value: 'MiniMax' },
    { path: ['providers', providerId, 'baseUrl'], value: endpoints.anthropic },
    { path: ['providers', providerId, 'apiKey'], value: options.apiKey },
    { path: ['providers', providerId, 'api'], value: 'anthropic-messages' },
  ];
  const modelDefinitions = catalogModels(options).map(model => ({
    id: model.id,
    name: model.id,
    reasoning: true,
    ...(model.id === 'MiniMax-M3' || model.id === 'DeepSeek-Flash'
      ? { compat: { forceAdaptiveThinking: true, supportsTemperature: false } }
      : {
        // Always thinks (no off level); effort low..max via output_config.effort; no temperature.
        compat: { forceAdaptiveThinking: true, supportsTemperature: false },
        thinkingLevelMap: { off: null, minimal: null, xhigh: 'xhigh', max: 'max' },
      }),
    input: [...model.input],
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  }));
  if (existingModels === undefined) {
    providerUpdates.push({
      path: ['providers', providerId, 'models'],
      value: modelDefinitions,
    });
  } else {
    let appendIndex = existingModels.length;
    for (const definition of modelDefinitions) {
      const modelIndex = existingModels.findIndex(
        entry => typeof entry === 'object'
          && entry !== null
          && !Array.isArray(entry)
          && (entry as Record<string, unknown>).id === definition.id,
      );
      const modelPath: Array<string | number> = [
        'providers',
        providerId,
        'models',
        modelIndex >= 0 ? modelIndex : appendIndex++,
      ];
      if (modelIndex < 0) {
        providerUpdates.push({ path: modelPath, value: definition });
        continue;
      }
      assertObject(
        existingModels[modelIndex],
        `Pi model definition for ${definition.id} must be an object.`,
      );
      for (const [key, value] of Object.entries(definition)) {
        if (key === 'id') continue;
        if (key === 'compat' || key === 'thinkingLevelMap') {
          const existing = existingModels[modelIndex][key];
          if (existing !== undefined) {
            assertObject(existing, `Pi ${key} for ${definition.id} must be an object.`);
          }
          for (const [nestedKey, nestedValue] of Object.entries(value)) {
            providerUpdates.push({
              path: [...modelPath, key, nestedKey],
              value: nestedValue,
            });
          }
          continue;
        }
        providerUpdates.push({ path: [...modelPath, key], value });
      }
    }
  }
  return [
    {
      agent: 'pi',
      path: modelsPath,
      ...models,
      after: updateJsonc(models.before, 'Pi models.json', providerUpdates),
    },
    {
      agent: 'pi',
      path: settingsPath,
      ...settings,
      after: updateJsonc(settings.before, 'Pi settings.json', [
        { path: ['defaultProvider'], value: providerId },
        { path: ['defaultModel'], value: options.model },
        ...(options.model === 'MiniMax-M4'
          ? [{ path: ['defaultThinkingLevel'], value: 'max' }]
          : []),
      ]),
    },
  ];
}

function prepareOhMyPi(options: AgentSetupOptions, paths: string[]): PreparedAgentFile[] {
  const providerId = options.region === 'cn' ? 'minimax-cn' : 'minimax';
  const baseUrl = endpointsForRegion(options.region).anthropic;
  return paths.map((path, index) => {
    const existing = readPrepared(path);
    const label = `Oh my Pi ${basename(path)}`;
    const document = parseDocument(existing.before ?? '{}\n');
    if (document.errors.length > 0) {
      throw new CLIError(`${label} is not valid YAML.`, ExitCode.GENERAL, INVALID_CONFIG_HINT);
    }
    if (document.contents === null) document.set(index === 0 ? 'providers' : 'modelRoles', document.createNode({}));
    const root = document.toJS() as unknown;
    assertObject(root, `${label} must contain an object at its root.`);
    if (index === 0) {
      if (root.providers !== undefined) assertObject(root.providers, `${label} providers must be an object.`);
      const provider = root.providers?.[providerId];
      if (provider !== undefined) assertObject(provider, `${label} provider must be an object.`);
      const models = provider?.models;
      if (models !== undefined && !Array.isArray(models)) {
        throw new CLIError(`${label} models must be an array.`, ExitCode.GENERAL, INVALID_CONFIG_HINT);
      }
      const entries = (models ?? []) as unknown[];
      for (const entry of entries) assertObject(entry, `${label} model entries must be objects.`);
      const prefix = ['providers', providerId];
      for (const [key, value] of Object.entries({ baseUrl, apiKey: options.apiKey, api: 'anthropic-messages', auth: 'apiKey' })) {
        document.setIn([...prefix, key], value);
      }
      if (models === undefined) document.setIn([...prefix, 'models'], document.createNode([]));
      let appendIndex = entries.length;
      for (const model of catalogModels(options)) {
        const found = entries.findIndex(entry => (entry as Record<string, unknown>).id === model.id);
        const modelPath = [...prefix, 'models', found >= 0 ? found : appendIndex++];
        const definition = {
          id: model.id,
          name: model.id,
          api: 'anthropic-messages',
          baseUrl,
          reasoning: true,
          input: [...model.input],
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          ...(model.id !== 'MiniMax-M3' && model.id !== 'DeepSeek-Flash' ? {
            thinking: {
              mode: 'anthropic-adaptive',
              efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
              defaultLevel: 'max',
              requiresEffort: true,
              effortMap: { low: 'low', medium: 'medium', high: 'high' },
            },
          } : model.id === 'DeepSeek-Flash' ? {
            thinking: {
              mode: 'anthropic-adaptive',
              efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
              defaultLevel: 'max',
              requiresEffort: false,
              effortMap: { low: 'low', medium: 'medium', high: 'high' },
            },
          } : {}),
        };
        if (found < 0) {
          document.setIn(modelPath, document.createNode(definition));
        } else {
          for (const [key, value] of Object.entries(definition)) {
            document.setIn([...modelPath, key], document.createNode(value));
          }
        }
      }
    } else {
      if (root.modelRoles !== undefined) assertObject(root.modelRoles, `${label} modelRoles must be an object.`);
      const effort = options.model !== 'MiniMax-M3' ? ':max' : '';
      document.setIn(['modelRoles', 'default'], `${providerId}/${options.model}${effort}`);
    }
    return { agent: 'oh-my-pi', path, ...existing, after: document.toString() };
  });
}

function prepareZed(options: AgentSetupOptions, path: string): PreparedAgentFile[] {
  const prepared = readPrepared(path);
  const label = 'Zed settings.json';
  const parsed = parseJsoncObject(prepared.before ?? '{}', label);
  const languageModels = parsed.language_models;
  if (languageModels !== undefined) {
    assertObject(languageModels, `${label} language_models must be an object.`);
  }
  const compatible = languageModels?.openai_compatible;
  if (compatible !== undefined) {
    assertObject(compatible, `${label} language_models.openai_compatible must be an object.`);
  }
  const provider = compatible?.minimax;
  if (provider !== undefined) {
    assertObject(provider, `${label} language_models.openai_compatible.minimax must be an object.`);
  }
  const existingModels = provider?.available_models;
  if (existingModels !== undefined && !Array.isArray(existingModels)) {
    throw new CLIError(
      `${label} minimax available_models must be an array.`,
      ExitCode.GENERAL,
      INVALID_CONFIG_HINT,
    );
  }
  const agentSettings = parsed.agent;
  if (agentSettings !== undefined) assertObject(agentSettings, `${label} agent must be an object.`);
  const defaultModel = agentSettings?.default_model;
  if (defaultModel !== undefined) {
    assertObject(defaultModel, `${label} agent.default_model must be an object.`);
  }

  // Thinking is always on for MiniMax models; Zed treats "none" as thinking disabled.
  const effortFor = (modelId: MiniMaxModelId) => modelId !== 'MiniMax-M3' ? 'max' : 'high';
  const prefix = ['language_models', 'openai_compatible', 'minimax'];
  const definitions = catalogModels(options).map(model => ({
    name: model.id,
    display_name: model.id,
    max_tokens: model.id === 'MiniMax-M3.1-Flash'
      ? options.m31ContextWindow ?? 524288 : model.contextWindow,
    max_output_tokens: model.maxTokens,
    reasoning_effort: effortFor(model.id),
    capabilities: {
      tools: true,
      images: model.input.some(input => input === 'image'),
      parallel_tool_calls: true,
      prompt_cache_key: false,
      chat_completions: true,
      interleaved_reasoning: true,
      max_tokens_parameter: false,
    },
  }));
  const updates: Array<{ path: Array<string | number>; value: unknown }> = [
    { path: [...prefix, 'api_url'], value: endpointsForRegion(options.region).openai },
  ];
  if (existingModels === undefined) {
    updates.push({ path: [...prefix, 'available_models'], value: definitions });
  } else {
    let appendIndex = existingModels.length;
    for (const definition of definitions) {
      const found = existingModels.findIndex(entry => typeof entry === 'object'
        && entry !== null
        && (entry as Record<string, unknown>).name === definition.name);
      updates.push({
        path: [...prefix, 'available_models', found >= 0 ? found : appendIndex++],
        value: definition,
      });
    }
  }
  updates.push(
    { path: ['agent', 'default_model', 'provider'], value: 'minimax' },
    { path: ['agent', 'default_model', 'model'], value: options.model },
    { path: ['agent', 'default_model', 'enable_thinking'], value: true },
    { path: ['agent', 'default_model', 'effort'], value: effortFor(options.model) },
  );
  return [{ agent: 'zed', path, ...prepared, after: updateJsonc(prepared.before, label, updates) }];
}

const DSH_PROFILE_PATCH_TEMPLATE = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`;
const DSH_ALWAYS_PROFILES = ['web', 'desktop'];
const DSH_OPTIONAL_PROFILES = ['headless', 'acp'];
const DSH_REASONING_EFFORTS = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

function dshHome(options: AgentSetupOptions): string {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  return pathFromOverride(env.DSH_HOME, join(home, '.dsh'), home);
}

function dshProfilePaths(options: AgentSetupOptions): string[] {
  const root = join(dshHome(options), 'profiles');
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const name of [...DSH_ALWAYS_PROFILES, ...DSH_OPTIONAL_PROFILES]) {
    const path = join(root, name, 'cordis.patch.yml');
    if (DSH_OPTIONAL_PROFILES.includes(name) && !existsSync(path)) continue;
    const target = writeTarget(path);
    if (seen.has(target)) continue;
    seen.add(target);
    paths.push(path);
  }
  return paths;
}

function parseDshDocument(before: string | null, label: string, empty: string): Document {
  const document = parseDocument(before ?? empty);
  if (document.errors.length > 0) {
    throw new CLIError(
      `${label} is not valid YAML: ${document.errors[0]?.message ?? 'parse error'}`,
      ExitCode.GENERAL,
      INVALID_CONFIG_HINT,
    );
  }
  return document;
}

function dshPatchIndexes(document: Document, id: string): number[] {
  if (!isSeq(document.contents)) return [];
  const found: number[] = [];
  document.contents.items.forEach((item, index) => {
    if (isMap(item) && item.get('id') === id) found.push(index);
  });
  return found;
}

function ensureDshPatchEntry(document: Document, id: string, label: string): number {
  if (document.contents === null) {
    document.contents = document.createNode([]);
  }
  if (!isSeq(document.contents)) {
    throw new CLIError(`${label} must be a YAML sequence.`, ExitCode.GENERAL, INVALID_CONFIG_HINT);
  }
  if (document.contents.items.length === 0) document.contents.flow = false;
  const found = dshPatchIndexes(document, id);
  if (found.length > 1) {
    throw new CLIError(`${label} has duplicate ${id} overrides.`, ExitCode.GENERAL, INVALID_CONFIG_HINT);
  }
  if (found.length === 1) return found[0]!;
  document.add(document.createNode({ id, config: {} }));
  return document.contents.items.length - 1;
}

function dshModels(options: AgentSetupOptions) {
  const ids = isTokenPlanApiKey(options.apiKey)
    ? (['MiniMax-M4', 'MiniMax-M3.1-Flash', 'DeepSeek-Flash'] as const)
    : (['MiniMax-M4', 'MiniMax-M3.1-Flash'] as const);
  return ids.map(id => {
    const model = minimaxModel(id);
    return {
      id,
      name: id,
      contextWindow: model.contextWindow === 524288 ? 1_000_000 : model.contextWindow,
      maxTokens: model.maxTokens,
      input: [...model.input],
      reasoningEfforts: id === 'DeepSeek-Flash'
        ? { none: 'none', ...DSH_REASONING_EFFORTS }
        : { ...DSH_REASONING_EFFORTS },
    };
  });
}

function upsertDshModels(document: Document, path: Array<string | number>, models: ReturnType<typeof dshModels>, label: string): void {
  const existing = document.getIn(path);
  if (existing === undefined) {
    document.setIn(path, document.createNode(models));
    return;
  }
  if (!isSeq(existing)) {
    throw new CLIError(`${label} models must be an array.`, ExitCode.GENERAL, INVALID_CONFIG_HINT);
  }
  for (const model of models) {
    const index = existing.items.findIndex(item => isMap(item) && item.get('id') === model.id);
    if (index < 0) {
      existing.add(document.createNode(model));
      continue;
    }
    for (const [key, value] of Object.entries(model)) {
      document.setIn([...path, index, key], document.createNode(value));
    }
  }
}

function updateDshPatch(before: string | null, options: AgentSetupOptions, path: string): string {
  const label = 'DeepSeek Harness cordis.patch.yml';
  const document = parseDshDocument(before, label, DSH_PROFILE_PATCH_TEMPLATE);
  const providerId = options.region === 'cn' ? 'minimax-cn' : 'minimax';
  const apiKeyEnv = options.region === 'cn' ? 'MINIMAX_CN_API_KEY' : 'MINIMAX_API_KEY';
  const index = ensureDshPatchEntry(document, 'llm-pi-ai', label);
  const providers = document.getIn([index, 'config', 'providers']);
  if (providers !== undefined && !isMap(providers)) {
    throw new CLIError(`${label} providers must be a mapping.`, ExitCode.GENERAL, INVALID_CONFIG_HINT);
  }
  const providerPath = [index, 'config', 'providers', providerId];
  const provider = document.getIn(providerPath);
  if (provider !== undefined && !isMap(provider)) {
    throw new CLIError(`${label} providers.${providerId} must be a mapping.`, ExitCode.GENERAL, INVALID_CONFIG_HINT);
  }
  document.setIn([...providerPath, 'displayName'], options.region === 'cn' ? 'MiniMax' : 'MiniMax en');
  document.setIn([...providerPath, 'apiKeyEnv'], apiKeyEnv);
  document.setIn([...providerPath, 'api'], 'openai-completions');
  document.setIn([...providerPath, 'baseURL'], endpointsForRegion(options.region).openai);
  upsertDshModels(document, [...providerPath, 'models'], dshModels(options), label);

  const defaultIndex = ensureDshPatchEntry(document, 'agent-default-model', label);
  document.setIn([defaultIndex, 'config', 'provider'], providerId);
  document.setIn([defaultIndex, 'config', 'model'], options.model);

  if (basename(dirname(path)) === 'headless'
    && dshPatchIndexes(document, 'credentials').length === 0) {
    document.add(document.createNode({ id: 'credentials', disabled: false }));
  }
  return document.toString();
}

function updateDshCredentials(before: string | null, options: AgentSetupOptions): string {
  const label = 'DeepSeek Harness .credentials.yaml';
  const document = parseDshDocument(before, label, 'version: 1\nrefs: {}\n');
  if (document.contents === null) {
    document.contents = document.createNode({ version: 1, refs: {} });
  }
  if (!isMap(document.contents) || document.get('version') !== 1) {
    throw new CLIError(
      `${label} is not a version 1 credential document.`,
      ExitCode.GENERAL,
      INVALID_CONFIG_HINT,
    );
  }
  const refs = document.get('refs');
  if (refs !== undefined && refs !== null && !isMap(refs)) {
    throw new CLIError(`${label} refs must be a mapping.`, ExitCode.GENERAL, INVALID_CONFIG_HINT);
  }
  const apiKeyEnv = options.region === 'cn' ? 'MINIMAX_CN_API_KEY' : 'MINIMAX_API_KEY';
  document.setIn(['refs', apiKeyEnv], options.apiKey);
  return document.toString();
}

function prepareDeepseekHarness(options: AgentSetupOptions): PreparedAgentFile[] {
  const prepared: PreparedAgentFile[] = dshProfilePaths(options).map((path) => {
    const existing = readPrepared(path);
    return {
      agent: 'deepseek-harness',
      path,
      ...existing,
      after: updateDshPatch(existing.before, options, path),
    };
  });
  const credentialsPath = join(dshHome(options), '.credentials.yaml');
  const credentials = readPrepared(credentialsPath);
  prepared.push({
    agent: 'deepseek-harness',
    path: credentialsPath,
    ...credentials,
    after: updateDshCredentials(credentials.before, options),
  });
  return prepared;
}

export function prepareAgentConfigurations(options: AgentSetupOptions): PreparedAgentFile[] {
  const prepared: PreparedAgentFile[] = [];
  for (const agent of options.agents) {
    const paths = configPathsForAgent(agent, options);
    switch (agent) {
      case 'claude-code':
        prepared.push(...prepareClaude(options, paths[0]!));
        break;
      case 'codex':
        prepared.push(...prepareCodex(options, paths));
        break;
      case 'grok':
        prepared.push(...prepareGrok(options, paths[0]!));
        break;
      case 'opencode':
        prepared.push(...prepareOpenCode(options, paths[0]!));
        break;
      case 'hermes':
        prepared.push(...prepareHermes(options, paths));
        break;
      case 'pi':
        prepared.push(...preparePi(options, paths));
        break;
      case 'oh-my-pi':
        prepared.push(...prepareOhMyPi(options, paths));
        break;
      case 'zed':
        prepared.push(...prepareZed(options, paths[0]!));
        break;
      case 'deepseek-harness':
        prepared.push(...prepareDeepseekHarness(options));
        break;
    }
  }
  assertDistinctConfigurationTargets(prepared);
  return prepared;
}

function atomicWritePrivate(path: string, contents: string, logicalPath: string): void {
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temporary = join(parent, `.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  const assertTarget = () => {
    if (writeTarget(logicalPath) !== path) {
      throw new CLIError(
        `Configuration path changed while mmx was writing it: ${logicalPath}`,
        ExitCode.GENERAL,
      );
    }
  };
  try {
    assertTarget();
    writeFileSync(temporary, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    assertTarget();
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function createBackup(path: string, contents: string, timestamp: string): string {
  for (let suffix = 0; ; suffix += 1) {
    const backup = `${path}.bak.${timestamp}${suffix === 0 ? '' : `.${suffix}`}`;
    try {
      writeFileSync(backup, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return backup;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      rmSync(backup, { force: true });
      throw error;
    }
  }
}

function backupTimestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\.\d{3}Z$/, 'Z');
}

function writeTarget(path: string): string {
  let candidate = path;
  const missing: string[] = [];
  while (true) {
    try {
      return join(realpathSync(candidate), ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try {
        if (lstatSync(candidate).isSymbolicLink()) {
          throw new CLIError(
            `Configuration path contains a dangling symbolic link: ${path}`,
            ExitCode.GENERAL,
            'Fix the symbolic link and retry. No files were changed.',
          );
        }
      } catch (linkError) {
        if (linkError instanceof CLIError) throw linkError;
        if ((linkError as NodeJS.ErrnoException).code !== 'ENOENT') throw linkError;
      }
      const parent = dirname(candidate);
      if (parent === candidate) return resolve(path);
      missing.unshift(basename(candidate));
      candidate = parent;
    }
  }
}

function hasWeakPermissions(mode: number): boolean {
  return process.platform !== 'win32' && (mode & 0o077) !== 0;
}

function assertDistinctConfigurationTargets(prepared: PreparedAgentFile[]): void {
  const targets = new Set<string>();
  for (const file of prepared) {
    if (targets.has(file.targetPath)) {
      throw new CLIError(
        `Multiple agent configuration paths resolve to ${file.targetPath}.`,
        ExitCode.GENERAL,
        'No files were changed. Use distinct configuration paths and retry.',
      );
    }
    targets.add(file.targetPath);
  }
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function acquireAgentSetupLock(): () => void {
  const owner = typeof process.getuid === 'function'
    ? String(process.getuid())
    : (process.env.USERNAME ?? process.env.USER ?? 'user').replace(/[^A-Za-z0-9_-]/g, '_');
  const lockPath = join(tmpdir(), `mmx-agent-setup-${owner}.lock`);
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;

  try {
    const descriptor = openSync(lockPath, 'wx', 0o600);
    try {
      writeFileSync(descriptor, `${token}\n`, 'utf8');
    } catch (error) {
      closeSync(descriptor);
      if (readExisting(lockPath)?.trim() === token) rmSync(lockPath, { force: true });
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      closeSync(descriptor);
      if (readExisting(lockPath)?.trim() === token) rmSync(lockPath, { force: true });
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

    const rawOwner = readExisting(lockPath)?.trim() ?? '';
    const pidMatch = rawOwner.match(/^(\d+):/);
    const pid = pidMatch?.[1] ? Number(pidMatch[1]) : undefined;
    const stale = pid !== undefined && !isProcessRunning(pid);
    throw new CLIError(
      stale ? 'A stale mmx agent setup lock exists.' : 'Another mmx agent setup is already running.',
      ExitCode.GENERAL,
      stale
        ? `Confirm no setup process is running, remove ${lockPath}, then retry. No files were changed.`
        : 'Wait for it to finish, then retry. No files were changed.',
    );
  }
}

export async function withAgentSetupLock<T>(task: () => Promise<T>): Promise<T> {
  const releaseLock = acquireAgentSetupLock();
  const signalHandlers = new Map<NodeJS.Signals, () => void>();
  const removeSignalHandlers = () => {
    for (const [signal, handler] of signalHandlers) {
      process.removeListener(signal, handler);
    }
  };
  for (const [signal, exitCode] of [
    ['SIGHUP', 129],
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    const handler = () => {
      removeSignalHandlers();
      releaseLock();
      process.exit(exitCode);
    };
    signalHandlers.set(signal, handler);
    process.once(signal, handler);
  }
  process.once('exit', releaseLock);
  try {
    return await task();
  } finally {
    process.off('exit', releaseLock);
    removeSignalHandlers();
    releaseLock();
  }
}

export function applyAgentConfigurations(
  prepared: PreparedAgentFile[],
  dryRun = false,
  lockHeld = false,
): AppliedAgentFile[] {
  const releaseLock = dryRun || lockHeld ? undefined : acquireAgentSetupLock();
  try {
    const changed = prepared.filter((file) => file.before !== file.after);
    assertDistinctConfigurationTargets(prepared);
    const originalModes = new Map<PreparedAgentFile, number>();
    const permissionOnly = new Map<PreparedAgentFile, number>();
    for (const file of prepared) {
      if (file.before !== null && existsSync(file.targetPath)) {
        const mode = statSync(file.targetPath).mode & 0o777;
        originalModes.set(file, mode);
        if (file.before === file.after && hasWeakPermissions(mode)) {
          permissionOnly.set(file, mode);
        }
      }
    }
    if (dryRun) {
      return prepared.map((file) => ({
        agent: file.agent,
        path: file.path,
        status: file.before === file.after && !permissionOnly.has(file)
          ? 'unchanged'
          : 'would-configure',
      }));
    }

    const assertStillCurrent = (file: PreparedAgentFile, hint: string): void => {
      if (writeTarget(file.path) !== file.targetPath
        || readExisting(file.targetPath) !== file.before) {
        throw new CLIError(
          `Configuration changed while mmx was preparing it: ${file.path}`,
          ExitCode.GENERAL,
          hint,
        );
      }
    };
    for (const file of prepared) {
      if (file.before !== file.after || permissionOnly.has(file)) {
        assertStillCurrent(file, 'No files were changed. Retry the command.');
      }
    }

    const timestamp = backupTimestamp();
    const backups = new Map<string, string>();
    const written: Array<{ file: PreparedAgentFile; target: string }> = [];
    try {
      for (const file of changed) {
        if (file.before !== null) {
          assertStillCurrent(file, 'No files were changed. Retry the command.');
          backups.set(file.path, createBackup(file.targetPath, file.before, timestamp));
        }
      }
      for (const file of prepared) {
        if (!permissionOnly.has(file)) continue;
        assertStillCurrent(file, 'The completed writes were rolled back. Retry the command.');
        chmodSync(file.targetPath, 0o600);
      }
      for (const file of changed) {
        assertStillCurrent(file, 'The completed writes were rolled back. Retry the command.');
        atomicWritePrivate(file.targetPath, file.after, file.path);
        written.push({ file, target: file.targetPath });
      }
    } catch (error) {
      const conflicts: string[] = [];
      let rollbackError: unknown;
      for (const { file, target } of written.reverse()) {
        try {
          if (readExisting(target) !== file.after) {
            conflicts.push(file.path);
            continue;
          }
          if (file.before === null) {
            rmSync(target, { force: true });
          } else {
            atomicWritePrivate(target, file.before, file.path);
            const mode = originalModes.get(file);
            if (mode !== undefined) chmodSync(target, mode);
          }
        } catch (candidate) {
          rollbackError ??= candidate;
        }
      }
      for (const [file, mode] of permissionOnly) {
        try {
          chmodSync(file.targetPath, mode);
        } catch (candidate) {
          rollbackError ??= candidate;
        }
      }
      if (conflicts.length === 0 && rollbackError === undefined) {
        for (const backup of backups.values()) {
          try {
            rmSync(backup, { force: true });
          } catch (candidate) {
            rollbackError ??= candidate;
          }
        }
      }
      if (conflicts.length > 0 || rollbackError !== undefined) {
        throw new CLIError(
          'Could not fully roll back agent configuration.',
          ExitCode.GENERAL,
          `Review the affected files${backups.size > 0
            ? ` and backups: ${[...backups.values()].join(', ')}`
            : '.'}`,
        );
      }
      throw error;
    }

    return prepared.map((file) => ({
      agent: file.agent,
      path: file.path,
      status: file.before === file.after && !permissionOnly.has(file)
        ? 'unchanged'
        : 'configured',
      ...(backups.has(file.path) ? { backup: backups.get(file.path) } : {}),
    }));
  } finally {
    releaseLock?.();
  }
}
