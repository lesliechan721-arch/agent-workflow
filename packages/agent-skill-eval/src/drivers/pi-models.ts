import { ensure } from '../common.js';
import { providerEnv } from './provider-env.js';

type Row = Record<string, unknown>;
type Field = (value: unknown) => unknown;

function object(value: unknown): Row {
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'Pi object');
  return value as Row;
}

// Only named fields may cross the boundary, including inside models and compat.
function pick(source: Row, fields: Record<string, Field>): Row {
  const result: Row = {};
  for (const [key, project] of Object.entries(fields))
    if (Object.hasOwn(source, key)) result[key] = project(source[key]);
  return result;
}

function dictionary(value: unknown, project: (value: unknown, key: string) => unknown) {
  return Object.fromEntries(Object.entries(object(value)).map(([key, item]) => {
    ensure(key.trim() && key !== '__proto__', 'Pi key');
    return [key, project(item, key)];
  }));
}

function string(value: unknown) {
  ensure(typeof value === 'string' && value.trim(), 'Pi string');
  return value;
}

function bool(value: unknown) {
  ensure(typeof value === 'boolean', 'Pi boolean');
  return value;
}

function number(value: unknown) {
  ensure(typeof value === 'number' && Number.isFinite(value) && value >= 0, 'Pi number');
  return value;
}

function positive(value: unknown) {
  ensure(number(value) > 0, 'Pi limit');
  return value;
}

function choice(...options: string[]) {
  return (value: unknown) => {
    ensure(options.includes(string(value)), 'Pi option');
    return value;
  };
}

function list(value: unknown, project: Field) {
  ensure(Array.isArray(value), 'Pi list');
  return value.map(item => project(item));
}

function compat(value: unknown) {
  return pick(object(value), {
    supportsStore: bool, supportsDeveloperRole: bool, supportsReasoningEffort: bool,
    supportsUsageInStreaming: bool, supportsFinishReason: bool, supportsStrictMode: bool,
    requiresToolResultName: bool, requiresAssistantAfterToolResult: bool, requiresThinkingAsText: bool,
    requiresNonNullAssistantContent: bool, requiresToolsWithToolHistory: bool,
    requiresReasoningContentOnAssistantMessages: bool, supportsThinkingTokenBudget: bool,
    supportsMidConvoSystemMessages: bool, supportsMidConvoToolAdditions: bool,
    supportsOpenAIGrammarTools: bool, supportsLongCacheRetention: bool, sendSessionAffinityHeaders: bool,
    maxTokensField: choice('max_completion_tokens', 'max_tokens'),
    thinkingConfig: choice('level', 'budget'),
    thinkingFormat: choice('openai', 'openrouter', 'deepseek', 'ant-ling', 'together', 'baseten',
      'zai', 'qwen', 'chat-template', 'qwen-chat-template', 'string-thinking'),
    cacheControlFormat: choice('anthropic'),
    sessionAffinityFormat: choice('openai', 'openai-nosession', 'openrouter'),
    promptCacheKeyMode: choice('auto', 'enabled', 'disabled'),
  });
}

const thinkingLevels = Object.fromEntries(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  .map(level => [level, (value: unknown) => value === null ? null : string(value)]));
const rates = { input: number, output: number, cacheRead: number, cacheWrite: number };
const modality = choice('text', 'image');

export function piModels(data: Uint8Array, host: NodeJS.ProcessEnv) {
  const env = new Map<string, string>();
  const secrets = new Set<string>();
  let credential = false;

  function protect(value: string) {
    if (!value) return;
    secrets.add(value);
    secrets.add(JSON.stringify(value).slice(1, -1));
  }

  function forward(key: string) {
    const value = providerEnv(host, key);
    if (value) {
      env.set(key, value);
      protect(value);
    }
    return value;
  }

  function secret(input: unknown) {
    const value = string(input);
    ensure(!value.trimStart().startsWith('!'), 'Pi credential');
    protect(value);
    // Preserve Pi's spelling on disk. Handle bare names and Pi templates,
    // including escaped dollars and bangs, without evaluating commands.
    if (/^[A-Za-z_]\w*$/.test(value)) forward(value);
    let missing = false;
    const resolved = value.replace(/\$(?:[$!]|\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (match, braced, bare) => {
      if (!braced && !bare) return match[1];
      const part = forward(braced ?? bare);
      if (!part) missing = true;
      return part ?? '';
    });
    if (!missing && resolved.trim()) {
      protect(resolved);
      credential = true;
    }
    return value;
  }

  const headers = (value: unknown) => dictionary(value, secret);
  function model(value: unknown, override?: 'chat' | 'image' | 'classifier') {
    const source = object(value);
    const fields = pick(source, {
      name: string, headers, input: input => list(input, modality),
      cost: cost => {
        const result = pick(object(cost), { ...rates, imageOutput: number });
        if (!override) ensure(Object.keys(rates).every(key => key in result), 'Pi cost');
        return result;
      },
    });
    if (!override) {
      fields.id = string(source.id);
      Object.assign(fields, pick(source, { type: choice('chat', 'image', 'classifier'), api: string, baseUrl: string }));
    }
    const type = override ?? fields.type;
    if (type === 'image') {
      if (source.output !== undefined) {
        const output = list(source.output, modality);
        ensure(output.includes('image'), 'Pi image output');
        fields.output = output;
      }
      return fields;
    }
    if (type === 'classifier') {
      if (!override) ensure(source.contextWindow !== undefined, 'Pi classifier context');
      return { ...fields, ...pick(source, { contextWindow: positive, compat }) };
    }
    return { ...fields, ...pick(source, {
      reasoning: bool, compat, contextWindow: positive, maxTokens: positive,
      promptCache: cache => pick(object(cache), { short: positive, long: positive }),
      thinkingLevelMap: map => pick(object(map), thinkingLevels),
    }) };
  }

  const root = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)));
  const endpoints = new Map<string, {
    baseUrl?: string; models: Map<string, string | undefined>; credential: boolean;
  }>();
  const providers = dictionary(root.providers, (provider, id) => {
    credential = false;
    const fields = pick(object(provider), {
      name: string, baseUrl: string, api: string, apiKey: secret, authHeader: bool, headers, compat,
      models: models => list(models, model),
      modelOverrides: overrides => dictionary(overrides, entry => model(entry, 'chat')),
      imageModelOverrides: overrides => dictionary(overrides, entry => model(entry, 'image')),
      classifierModelOverrides: overrides => dictionary(overrides, entry => model(entry, 'classifier')),
    });
    const models = new Map<string, string | undefined>();
    if (Array.isArray(fields.models))
      for (const item of fields.models) models.set(item.id, item.baseUrl);
    endpoints.set(id, { models, baseUrl: typeof fields.baseUrl === 'string' ? fields.baseUrl : undefined, credential });
    return fields;
  });
  if (!endpoints.size) return;
  return {
    config: JSON.stringify({ providers }), env, secrets: [...secrets], endpoints,
    credential: [...endpoints.values()].some(endpoint => endpoint.credential),
  };
}
