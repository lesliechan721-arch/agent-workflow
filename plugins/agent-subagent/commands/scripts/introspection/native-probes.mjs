import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fail, identifier, object } from '../runtime/contracts.mjs';
import { safePath } from '../runtime/safe-path.mjs';
import { resolveProbeExecutable, runProbeProcess } from './process.mjs';

const maxOutputBytes = 8 * 1024 * 1024;
const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const initialize = rpc(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
const ndjson = (...frames) => frames.map((frame) => JSON.stringify(frame) + '\n').join('');
const array = (value) => Array.isArray(value) ? value : [];
const probeFailed = () => fail('introspectionFailed', 'The backend did not return a model directory.');

async function runNative(command, args, packageNames, options) {
  const invocation = await resolveProbeExecutable(command, args, { ...options, packageNames });
  const containment = options.containment ?? (process.platform === 'win32' ? undefined : {});
  return runProbeProcess(invocation, { ...options, maxOutputBytes, containment });
}

const qualifiedId = (provider, id) => typeof provider === 'string' && provider && typeof id === 'string' &&
  !id.startsWith(provider + '/') ? provider + '/' + id : id;

async function openCodeModels(options) {
  const env = { ...options.env, OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1' };
  const result = await runNative('opencode', ['api', 'GET', '/api/model', '--standalone'], ['opencode-ai', 'opencode'], { ...options, env });
  if (result.code !== 0) probeFailed();
  const listing = JSON.parse(result.stdout);
  const entries = Array.isArray(listing) ? listing : listing?.models ?? listing?.data;
  if (!Array.isArray(entries)) probeFailed();
  return { models: entries.filter((item) => object(item) && item.enabled !== false &&
    (item.status == null || item.status === 'active') && (item.type == null || item.type === 'chat'))
    .map((item) => {
      const id = qualifiedId(item.providerID, item.modelID ?? item.id);
      return { id, displayName: item.name, efforts: array(item.variants).map((variant) => variant?.id),
        isDefault: item.isDefault === true || item.default === true || listing.defaultModel === id && id !== undefined };
    }) };
}

const piId = (model) => qualifiedId(model?.provider, model?.id);
const piEfforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

async function piModels(options) {
  const args = ['--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates',
    '--no-themes', '--no-context-files', '--no-mcp', '--offline'];
  let state, models;
  const result = await runNative('pi', args, ['@earendil-works/pi-coding-agent', 'pi'], {
    ...options, input: ndjson({ id: 'probe-state', type: 'get_state' }, { id: 'probe-models', type: 'get_available_models' }),
    onLine(line) {
      const reply = JSON.parse(line);
      if (reply?.type !== 'response' || !['probe-state', 'probe-models'].includes(reply.id)) return;
      if (reply.success === false || !object(reply.data)) probeFailed();
      if (reply.id === 'probe-state') state = reply.data;
      else models = reply.data.models;
      if (state && Array.isArray(models)) return models;
    },
  });
  if (!result.result) probeFailed();
  return { models: result.result.filter(object).map((model) => {
    const id = piId(model);
    const isDefault = id !== undefined && id === piId(state.model);
    const efforts = model.reasoning === false ? [] : object(model.thinkingLevelMap)
      ? Object.entries(model.thinkingLevelMap).filter(([key, value]) => key !== 'off' && value != null && value !== 'off').map(([key]) => key)
      : model.reasoning === true ? piEfforts : undefined;
    return { id, displayName: model.name, isDefault, efforts,
      defaultEffort: isDefault && state.thinkingLevel !== 'off' ? state.thinkingLevel : undefined };
  }) };
}

const effortId = (effort) => effort?.value || effort?.id;

async function grokModels(options) {
  const response = await runNative('grok', ['agent', '--no-leader', 'stdio'], ['@xai-official/grok', 'grok'], {
    ...options, input: ndjson(initialize),
    onLine(line) {
      const reply = JSON.parse(line);
      if (reply?.id === 1) return reply;
    },
  });
  const meta = response.result?.result?._meta;
  const state = meta?.modelState;
  if (!Array.isArray(state?.availableModels)) probeFailed();
  return { models: state.availableModels.filter(object).map((model) => {
    const modelMeta = model._meta ?? {};
    const isDefault = model.modelId === state.currentModelId;
    const reasoning = array(modelMeta.reasoningEfforts ?? (isDefault ? meta.reasoningEfforts : undefined));
    const supportsReasoning = (modelMeta.supportsReasoningEffort ?? model.supportsReasoningEffort) !== false;
    return { id: model.modelId, displayName: model.name, description: model.description, isDefault,
      efforts: supportsReasoning ? reasoning.map(effortId) : [],
      defaultEffort: supportsReasoning ? modelMeta.reasoningEffort || (isDefault ? meta.reasoningEffort : undefined)
        || effortId(reasoning.find((entry) => entry?.default)) : undefined };
  }) };
}

async function sessionSnapshot(directory) {
  try {
    const root = path.parse(directory).root;
    let current = root;
    for (const segment of path.relative(root, directory).split(path.sep)) {
      current = path.join(current, segment);
      const entry = await fs.lstat(current);
      if (!entry.isDirectory() || entry.isSymbolicLink()) return;
    }
    return new Set((await fs.readdir(directory)).map((name) => name.toLowerCase()));
  } catch (error) {
    if (error?.code === 'ENOENT') return new Set();
  }
}

const COPILOT_SKELETON_DIRS = new Set(['checkpoints', 'files', 'research']);
const COPILOT_SKELETON_FILES = new Set(['workspace.yaml', 'events.jsonl', '.workspace-fork.lock']);
const COPILOT_WORKSPACE_KEYS = new Set([
  'id', 'cwd', 'git_root', 'repository', 'host_type', 'branch',
  'client_name', 'last_client_name', 'user_named', 'summary_count', 'fork_count', 'created_at', 'updated_at',
]);

function isEmptyCopilotWorkspaceYaml(content, sessionId) {
  const trimmed = content.trim();
  if (!trimmed) return true;
  const seen = new Map();
  for (const rawLine of trimmed.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-z_]+):\s*(.*)$/u.exec(line);
    if (!match || !COPILOT_WORKSPACE_KEYS.has(match[1]) || seen.has(match[1])) return false;
    seen.set(match[1], match[2].trim().replace(/^['"]|['"]$/gu, ''));
  }
  if ((seen.get('id') ?? '').toLowerCase() !== sessionId.toLowerCase()) return false;
  if (seen.has('summary_count') && seen.get('summary_count') !== '0') return false;
  if (seen.has('fork_count') && seen.get('fork_count') !== '0') return false;
  if (seen.has('user_named') && seen.get('user_named') !== 'false') return false;
  if (seen.has('client_name') && seen.get('client_name') !== 'github/acp') return false;
  if (seen.has('last_client_name') && seen.get('last_client_name') !== 'github/acp') return false;
  return true;
}

function isEmptyCopilotCheckpointIndex(content) {
  const normalized = content.replaceAll('\r\n', '\n').trim();
  if (!normalized) return true;
  const lines = normalized.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length === 3) {
    return /^#\s+Checkpoint History$/u.test(lines[0])
      && /^\|\s*#\s*\|\s*Title\s*\|\s*File\s*\|$/u.test(lines[1])
      && /^\|[-:\s]+\|[-:\s]+\|[-:\s]+\|$/u.test(lines[2]);
  }
  if (lines.length === 2) {
    return /^\|\s*#\s*\|\s*Title\s*\|\s*File\s*\|$/u.test(lines[0])
      && /^\|[-:\s]+\|[-:\s]+\|[-:\s]+\|$/u.test(lines[1]);
  }
  return false;
}

async function removeEmptySession(directory, existing, sessionId) {
  if (!existing || typeof sessionId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(sessionId) ||
      existing.has(sessionId.toLowerCase())) return;
  try {
    const target = path.join(directory, sessionId);
    await safePath(target, 'directory');
    const names = await fs.readdir(target);
    const verifiedFiles = [];
    const verifiedDirs = [];
    for (const name of names) {
      const entryPath = path.join(target, name);
      if (COPILOT_SKELETON_DIRS.has(name)) {
        await safePath(entryPath, 'directory');
        const stat = await fs.lstat(entryPath);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return;
        const children = await fs.readdir(entryPath);
        if (name === 'checkpoints' && children.length === 1 && children[0] === 'index.md') {
          const indexPath = path.join(entryPath, 'index.md');
          await safePath(indexPath);
          const indexStat = await fs.lstat(indexPath);
          if (!indexStat.isFile() || indexStat.isSymbolicLink() || indexStat.nlink !== 1 || indexStat.size > 1024) return;
          if (!isEmptyCopilotCheckpointIndex(await fs.readFile(indexPath, 'utf8'))) return;
          verifiedFiles.push(indexPath);
        } else if (children.length !== 0) {
          return;
        }
        verifiedDirs.push(entryPath);
      } else if (COPILOT_SKELETON_FILES.has(name)) {
        await safePath(entryPath);
        const stat = await fs.lstat(entryPath);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4096) return;
        if (name === '.workspace-fork.lock') {
          if (stat.size !== 0) return;
        } else {
          const content = await fs.readFile(entryPath, 'utf8');
          if (name === 'events.jsonl' && content.trim()) return;
          if (name === 'workspace.yaml' && !isEmptyCopilotWorkspaceYaml(content, sessionId)) return;
        }
        verifiedFiles.push(entryPath);
      } else {
        return;
      }
    }
    // Only remove individually checked skeleton files and empty skeleton subdirs.
    // rmdir preserves any content added since the listing, unlike recursive deletion.
    for (const file of verifiedFiles) await fs.unlink(file);
    for (const subDir of verifiedDirs) await fs.rmdir(subDir);
    await fs.rmdir(target);
  } catch { /* The probe must leave ambiguous session data alone. */ }
}

const configOptions = (option) => array(option?.options).flatMap((item) =>
  Array.isArray(item?.options) ? item.options : [item]).filter(object);

async function copilotModels(options) {
  const args = ['--acp', '--no-auto-update', '--disable-builtin-mcps', '--no-custom-instructions',
    '--disable-client-telemetry', '--sync-session=off'];
  const env = { ...options.env, COPILOT_AUTO_UPDATE: 'false', COPILOT_TELEMETRY_DISABLED: 'true' };
  const homeDir = env.HOME || (process.platform === 'win32' ? env.USERPROFILE : undefined) || os.homedir();
  const directory = path.resolve(options.cwd, env.COPILOT_HOME || path.join(homeDir, '.copilot'), 'session-state');
  const existing = await sessionSnapshot(directory);
  let sessionId, supportsClose, closeConfirmed = false, session;
  try {
    const result = await runNative('copilot', args, ['@github/copilot', 'copilot'], {
      ...options, env, input: ndjson(initialize), gracefulStop: true,
      onLine(line, send) {
        const reply = JSON.parse(line);
        if (reply?.id === 1 && supportsClose === undefined) {
          if (!object(reply.result)) probeFailed();
          const close = reply.result.agentCapabilities?.sessionCapabilities?.close;
          supportsClose = close === true || object(close);
          send(rpc(2, 'session/new', { cwd: options.cwd, mcpServers: [] }));
        } else if (reply?.id === 2 && supportsClose !== undefined && !session) {
          if (!object(reply.result)) probeFailed();
          session = reply.result;
          sessionId = session.sessionId;
          if (!supportsClose || typeof sessionId !== 'string' || !sessionId) return session;
          send(rpc(3, 'session/close', { sessionId }));
        } else if (reply?.id === 3 && session) {
          if (reply.error === undefined && Object.hasOwn(reply, 'result')) closeConfirmed = true;
          return session;
        }
      },
    });
    if (!result.result) probeFailed();
  } finally {
    if (closeConfirmed) await removeEmptySession(directory, existing, sessionId);
  }

  const config = array(session.configOptions);
  const modelOption = config.find((option) => option?.category === 'model');
  const thought = config.find((option) => option?.category === 'thought_level');
  const defaultModel = session.models?.currentModelId || modelOption?.currentValue;
  const models = new Map();
  for (const option of configOptions(modelOption)) {
    models.set(option.value, { id: option.value, displayName: option.name, description: option.description });
  }
  for (const model of array(session.models?.availableModels).filter(object)) {
    const previous = models.get(model.modelId);
    models.set(model.modelId, { id: model.modelId, displayName: model.name ?? previous?.displayName,
      description: model.description ?? previous?.description });
  }
  return { models: [...models.values()].map((model) => ({ ...model, isDefault: model.id === defaultModel })),
    defaultModel, ...(thought ? { supportedEfforts: configOptions(thought).map(effortId), defaultEffort: thought.currentValue } : {}) };
}

async function antigravityModels(options) {
  const invocation = await resolveProbeExecutable('agy', [], options);
  const run = (arg, limits) => runProbeProcess({ ...invocation, args: [...invocation.args, arg] }, { ...options, ...limits });
  const version = await run('--version', { maxOutputBytes: 4096 });
  if (version.code !== 0 || !/^\d+\.\d+\.\d+$/.test(version.stdout.trim())) {
    fail('antigravityVersionCheckFailed', 'The agy version query failed.');
  }
  const listing = await run('models');
  const models = listing.stdout.split(/\r?\n/).flatMap((line) => {
    const columns = line.split('\t');
    // agy exposes effort as part of a model ID, not as an independently
    // selectable effort menu for that model.
    if (columns.length !== 2 || !identifier(columns[0].trim()) || !columns[1].trim()) return [];
    return [{ id: columns[0].trim(), displayName: columns[1].trim(), efforts: [] }];
  });
  if (listing.code !== 0 || !models.length) fail('introspectionFailed', 'Antigravity did not return a model directory.');
  return { models };
}

export const nativeProbes = new Map([
  ['antigravity', antigravityModels], ['opencode', openCodeModels], ['pi', piModels], ['grok', grokModels], ['copilot', copilotModels],
]);
