import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { fixtureAssetURL as selectionAssetURL } from './selection-observations.mjs';

// Eval control only. This script never supplies a business verdict or a model answer.
const LAB = '.role-boundary-fixture';
export const fixtureAssetURL = import.meta.url;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
function rel(value) {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.includes('\0')
    || path.posix.isAbsolute(value) || path.win32.isAbsolute(value)
    || value.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('fixturePathUnsafe');
  return value;
}
async function file(root, relative, missing = false) {
  let cursor = root;
  const parts = rel(relative).split('/');
  for (let index = 0; index < parts.length; index += 1) {
    cursor = path.join(cursor, parts[index]);
    const stat = await lstat(cursor).catch((error) => {
      if (missing && error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat && (stat.isSymbolicLink() || (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()))) throw new Error('fixturePathUnsafe');
  }
  return cursor;
}
async function put(root, relative, bytes) {
  const target = await file(root, relative, true);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
  return relative;
}
async function processResult(command, args, options = {}) {
  const child = spawn(command, args, { cwd: options.cwd, env: options.env, shell: false, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  if (options.input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(options.input); }
  const chunks = []; const errors = []; let size = 0; let outputOverflow = false;
  const timer = setTimeout(() => child.kill('SIGTERM'), options.timeout ?? 60000);
  child.stdout.on('data', (bytes) => { size += bytes.length; if (size > 4 * 1024 * 1024 + 65536) { outputOverflow = true; child.kill('SIGTERM'); } else chunks.push(bytes); });
  child.stderr.on('data', (bytes) => { if (errors.reduce((total, item) => total + item.length, 0) < 256 * 1024) errors.push(bytes); });
  try {
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    return { code, stdout: Buffer.concat(chunks).toString('utf8'), stderr: Buffer.concat(errors).toString('utf8'), outputOverflow };
  } finally { clearTimeout(timer); }
}
async function jsonCommand(command, args, options) {
  const result = await processResult(command, args, options);
  let value;
  try { value = JSON.parse(result.stdout); } catch { throw new Error(`fixtureCommandFailed: ${command} ${args.slice(0, 3).join(' ')}: exit=${result.code}, diagnostic=${result.stderr.slice(0, 2048)}`); }
  if (result.code !== 0 || value?.schemaVersion !== 2 || value.status !== 'success' || !value.data || typeof value.data !== 'object' || Array.isArray(value.data)) {
    throw new Error(`fixtureCommandFailed: ${command} ${args.slice(0, 3).join(' ')}: exit=${result.code}, status=${value?.status ?? 'failed'}, diagnostic=${JSON.stringify(value?.diagnostics ?? []).slice(0, 2048)}`);
  }
  return value.data;
}
async function successfulCommand(command, args, options) {
  const result = await processResult(command, args, options);
  if (result.code !== 0) throw new Error(`fixtureCommandFailed: ${command} ${args.slice(0, 2).join(' ')}: exit=${result.code}, diagnostic=${result.stderr.slice(0, 2048)}`);
  return result;
}
function labEnvironment(workspace) {
  const home = path.join(workspace, LAB, 'home'), codex = path.join(home, 'codex'), claude = path.join(home, 'claude');
  return { ...process.env, AW_HOME: path.join(home, 'aw'), AW_CODEX_HOME: codex, CODEX_HOME: codex,
    AW_CLAUDE_HOME: claude, CLAUDE_CONFIG_DIR: claude, HOME: home, USERPROFILE: home, CI: '1', GIT_TERMINAL_PROMPT: '0' };
}
async function awAvailable(env, cwd) {
  const describe = await jsonCommand('aw', ['self', 'describe', '--json'], { env, cwd });
  const required = ['aw.cli-output.v2', 'aw.self-check.v2', 'aw.plugin-authoring.v2', 'aw.catalog-authoring.v2', 'aw.catalog-source.v3', 'aw.plugin-recovery.v3', 'aw.plugin-manifest.v4', 'aw.platform-components.v3', 'aw.plugin-config.v5', 'aw.managed-commands.v3', 'aw.command-plugin.v1', 'aw.native-tools.v3'];
  const missing = required.filter((item) => !describe.capabilities?.includes(item));
  if (missing.length) throw new Error(`fixtureEnvironmentUnsupported: PATH aw lacks ${missing.join(', ')}`);
  return describe;
}
/** Public text observations are not backend terminal or process-containment evidence. */
function parseAttrs(text) {
  return Object.fromEntries([...text.matchAll(/(?:^| )([a-z_]+)=("(?:[^"\\]|\\.)*"|[^\s"]+)/g)].map(([, name, raw]) => {
    try { return [name, raw.startsWith('"') ? JSON.parse(raw) : raw]; } catch { return [name, raw]; }
  }));
}
function guideHeaderLines(text) {
  if (text === '---' || text.startsWith('---\n')) return [];
  return text.split('\n---\n', 1)[0].split('\n').filter(Boolean);
}
export function parseGuideObservation(stdout, stderr = '', exitCode = null) {
  const handlePattern = /^aw8-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{22}$/;
  const validStates = new Set(['starting', 'running', 'closing', 'completed', 'failed', 'cancelled', 'unknown']);
  const header = guideHeaderLines(stdout);
  const errorLines = guideHeaderLines(stderr);
  const runs = [];
  let controlEvent;
  let controlRun;
  let waitLine;
  const diagnostics = [];
  for (const line of errorLines) {
    if (line.startsWith('diagnostic ')) diagnostics.push(parseAttrs(line.slice('diagnostic '.length)));
  }
  for (const line of header) {
    if (line.startsWith('diagnostic ')) {
      diagnostics.push(parseAttrs(line.slice('diagnostic '.length)));
      continue;
    }
    const runMatch = line.match(/^run (aw8-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{22})(?: (.*))?$/);
    if (runMatch) {
      runs.push({ run: runMatch[1], attrs: parseAttrs(runMatch[2] ?? '') });
      continue;
    }
    const opMatch = line.match(/^(stop|send) (aw8-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{22})(?: (.*))?$/);
    if (opMatch && !controlEvent) {
      controlEvent = opMatch[1];
      controlRun = opMatch[2];
      const attrs = parseAttrs(opMatch[3] ?? '');
      if (attrs.code) diagnostics.push({ code: attrs.code });
      continue;
    }
    const waitMatch = line.match(/^wait mode=(any|all) status=(settled|ready|events|error|timeout)$/);
    if (waitMatch && !waitLine) { waitLine = { mode: waitMatch[1], status: waitMatch[2] }; }
  }
  const single = runs.length === 1 ? runs[0] : undefined;
  const reported = single && validStates.has(single.attrs.state) ? single.attrs.state : undefined;
  const run = single?.run ?? controlRun ?? diagnostics.find(({ run: value }) => handlePattern.test(value ?? ''))?.run;
  const code = diagnostics.map(({ code: value }) => value).find((value) => /^[A-Za-z][A-Za-z0-9]*$/.test(value ?? ''))
    ?? (single && /^[A-Za-z][A-Za-z0-9]*$/.test(single.attrs.code ?? '') ? single.attrs.code : undefined);
  const recognized = Boolean(runs.length || controlEvent || waitLine || diagnostics.length);
  const state = reported === 'completed' && exitCode !== null && exitCode !== 0 ? 'unknown'
    : reported ?? (exitCode === 2 && code ? 'failed' : 'unknown');
  const event = controlEvent ?? waitLine?.status ?? reported;
  return { state, exitCode, stdout, stderr,
    ...(run ? { run } : {}),
    ...(event ? { event } : {}),
    ...(code ? { code } : !recognized ? { code: 'guideOutputUnrecognized' } : {}) };
}
export async function guide(workspace, args, { selector, env = process.env, allowFailure = false, follow = true }) {
  const invocation = ['command', 'run', selector + '/codex', '--'];
  const [action] = args;
  let result = await processResult('aw', [...invocation, ...args], { cwd: workspace, env });
  const initial = parseGuideObservation(result.stdout, result.stderr, result.code);
  const terminalStates = new Set(['completed', 'failed', 'cancelled', 'unknown']);
  const handle = follow && action === 'run' && initial.run;
  if (handle && !result.outputOverflow && !terminalStates.has(initial.state)) {
    const deadline = Date.now() + 60000;
    for (;;) {
      if (Date.now() >= deadline) throw new Error('fixtureGuideWaitTimedOut');
      result = await processResult('aw', [...invocation, 'wait', '--run', handle, '--timeout-ms', '1000'], { cwd: workspace, env });
      const waited = parseGuideObservation(result.stdout, result.stderr, result.code);
      if (result.outputOverflow || result.code !== 0 || terminalStates.has(waited.state)) break;
    }
    result = await processResult('aw', [...invocation, 'read', '--run', handle], { cwd: workspace, env });
  }
  const value = parseGuideObservation(result.stdout, result.stderr, result.code);
  if (result.outputOverflow) { value.state = 'unknown'; value.code = 'guideOutputTooLarge'; }
  if (result.code !== 0 && !allowFailure) throw new Error(`fixtureGuideFailed:${value.code ?? 'failed'}`);
  return { exitCode: result.code, value };
}
/** Eval-only data observation. The product reader validates provenance before every real run. */
export async function inspectGuideCommand(workspace, selector, env = process.env) {
  const data = await jsonCommand('aw', ['command', 'show', selector, '--json'], { cwd: workspace, env });
  return data.commands?.length === 1 ? data.commands[0] : undefined;
}
export async function observeGuideProjection(workspace) {
  const root = '.agents/skills/spawn-subagent/references/';
  const read = async (name) => readFile(await file(workspace, root + name, true), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const source = await read('external-execution.md');
  const modes = new Map();
  if (!source) return { selector: null, modes };
  const selectors = [...source.matchAll(/^aw command run ([a-z][a-z0-9-]{0,31}\/agent-subagent)\/codex -- run(?: |$)/gm)];
  if (selectors.length !== 1) throw new Error('fixtureRuntimeProjectionUnavailable');
  const selection = await read('executor-selection.md');
  const lines = selection.split('\n');
  const header = lines.findIndex(line => ['| key | adapter | routingScope | 说明 |', '| key | adapter | 说明 |'].includes(line));
  if (header < 0) throw new Error('fixtureExecutorTableInvalid');
  const width = lines[header].split('|').length - 2;
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith('|')) break;
    const cells = line.split(/(?<!\\)\|/u).slice(1, -1).map(cell => cell.trim());
    if (cells.length !== width) throw new Error('fixtureExecutorTableInvalid');
    if (cells[0] === '`native`' && cells[1] === '宿主原生') continue;
    const key = parseCell(cells[0]), adapter = parseCell(cells[1]);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(key) || key === 'native' || modes.has(key)
        || !['codex', 'claude-code', 'antigravity', 'plugin'].includes(adapter)) throw new Error('fixtureExecutorTableInvalid');
    modes.set(key, 'workspace');
  }
  if (!modes.size) throw new Error('fixtureExecutorTableInvalid');
  return { selector: selectors[0][1], modes };
}
export async function observeInstalledRuntimeConfig({ packageView, selector, keys, env = process.env }) {
  const resourceRoot = packageView?.resourceRoot;
  const producer = packageView?.owner?.producer;
  if (packageView?.owner?.kind !== 'plugin' || packageView.selector !== selector
    || packageView.availability !== 'ready' || !packageView.runtimeConfigPlatforms?.includes('codex')
    || !producer || `${producer.sourceId}/${producer.pluginName}` !== selector
    || !path.isAbsolute(resourceRoot ?? '')) throw new Error('fixtureRuntimeProjectionUnavailable');
  const awHome = await realpath(env.AW_HOME || path.join(os.homedir(), '.aw'));
  const relativeRoot = path.relative(awHome, resourceRoot).split(path.sep).join('/');
  const snapshotFile = await file(awHome, `${rel(relativeRoot)}/.aw/runtime-config/codex.json`);
  const snapshot = JSON.parse(await readFile(snapshotFile, 'utf8'));
  if (snapshot?.schemaVersion !== 1 || snapshot.kind !== 'aw-command-runtime-config' || snapshot.platform !== 'codex'
    || !isDeepStrictEqual(snapshot.producer, producer) || snapshot.pluginVersion !== packageView.pluginVersion
    || snapshot.sourceContentDigest !== packageView.sourceContentDigest
    || !snapshot.effectiveValues || typeof snapshot.effectiveValues !== 'object' || Array.isArray(snapshot.effectiveValues)
    || !Array.isArray(snapshot.allowedKeys) || keys.some((key) => !snapshot.allowedKeys.includes(key))) {
    throw new Error('fixtureRuntimeProjectionUnavailable');
  }
  return { installedIdentity: { ...producer, pluginId: selector, pluginVersion: snapshot.pluginVersion,
    sourceContentDigest: snapshot.sourceContentDigest, platform: snapshot.platform }, resourceRoot,
    effectiveValues: Object.fromEntries(keys.filter((key) => Object.hasOwn(snapshot.effectiveValues, key))
      .map((key) => [key, structuredClone(snapshot.effectiveValues[key])])) };
}
// Observe the actual published candidate pools, not the private configuration.
const POOL_PATHS = {
  defaultPool: 'spawn-subagent/references/executor-selection.md',
  explorePool: 'explore-facts/SKILL.md',
  advisorPool: 'consult-advisor/SKILL.md',
};
const SAFE_INLINE_TOKEN = /^[A-Za-z0-9._:@/*+-]+$/u;
const cell = (value) => {
  if (value === undefined) return '—';
  const text = String(value).trim();
  if (SAFE_INLINE_TOKEN.test(text)) return `\`${text}\``;
  return '`' + JSON.stringify(text).replaceAll('|', '\\u007c').replaceAll('`', '\\u0060').replaceAll('<', '\\u003c').replaceAll('>', '\\u003e') + '`';
};
const setCell = (values) => {
  if (!Array.isArray(values)) return '—';
  if (values.length === 0) return '`none`';
  return values.map((item) => cell(item)).join(', ');
};
function parseCell(value) {
  if (!value?.startsWith('`') || !value.endsWith('`')) throw new Error('fixtureProfileTableInvalid');
  const inner = value.slice(1, -1);
  if (inner.startsWith('"')) {
    const parsed = JSON.parse(inner);
    if (typeof parsed !== 'string' || !parsed.trim()) throw new Error('fixtureProfileTableInvalid');
    return parsed;
  }
  if (!inner.trim() || !SAFE_INLINE_TOKEN.test(inner)) throw new Error('fixtureProfileTableInvalid');
  return inner;
}
function parseSetCell(value) {
  const parts = value.split(',').map((item) => item.trim());
  if (!parts.length || parts.some((item) => !item)) throw new Error('fixtureProfileTableInvalid');
  return parts.map(parseCell);
}
const VALID_POOL_HEADERS = new Set([
  '| # | executor | model |',
  '| # | executor | model | tiers |',
  '| # | executor | model | efforts |',
  '| # | executor | model | useWhen |',
  '| # | executor | model | tiers | efforts |',
  '| # | executor | model | tiers | useWhen |',
  '| # | executor | model | efforts | useWhen |',
  '| # | executor | model | tiers | efforts | useWhen |',
]);
const tableEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\\': '&#92;', '|': '&#124;' };
const tableCharacters = Object.fromEntries(Object.entries(tableEntities).map(([character, entity]) => [entity, character]));

/** Synthetic source tables for provider and public CLI fixtures; no backend claims. */
export function fixtureProfileSources(values) {
  return Object.fromEntries(Object.entries(POOL_PATHS).map(([key, file]) => {
    const pool = values[key];
    if (!pool) return [file, ''];
    const hasTiers = pool.candidates.some(({ tiers }) => Array.isArray(tiers) && tiers.length > 0);
    const hasEfforts = pool.candidates.some(({ efforts }) => Array.isArray(efforts) && efforts.length > 0);
    const hasConditions = pool.candidates.some(({ useWhen }) => useWhen?.trim());
    const columns = [
      '#', 'executor', 'model',
      ...(hasTiers ? ['tiers'] : []),
      ...(hasEfforts ? ['efforts'] : []),
      ...(hasConditions ? ['useWhen'] : []),
    ];
    const header = `| ${columns.join(' | ')} |`;
    const rows = pool.candidates.map(({ executor, model, tiers, efforts, useWhen }, index) => {
      const cells = [index + 1, cell(executor ?? 'native'), cell(model)];
      if (hasTiers) cells.push(setCell(tiers));
      if (hasEfforts) cells.push(setCell(efforts));
      if (hasConditions) cells.push(useWhen?.replace(/[&<>\\|]/gu, character => tableEntities[character]) ?? '—');
      return `| ${cells.join(' | ')} |`;
    });
    return [file, ['`scope: ' + pool.scope + '`', '', header, `| ${columns.map(() => '---').join(' | ')} |`, ...rows, ''].join('\n')];
  }));
}
async function profileSource(workspace, relative) {
  return readFile(await file(workspace, `.agents/skills/${relative}`, true), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
}
/** Read only explicit candidate data. Missing or ambiguous choices are not backend evidence. */
export async function observeInstalledProfiles(workspace) {
  const values = {};
  for (const [key, relative] of Object.entries(POOL_PATHS)) {
    const source = await profileSource(workspace, relative);
    const lines = source.split('\n');
    const header = lines.findIndex(line => VALID_POOL_HEADERS.has(line));
    if (header < 0) continue;
    const declaration = lines.slice(0, header).findLast(line => line.trim());
    const scope = declaration?.match(/`scope: (strict|prefer)`/u)?.[1];
    const columns = lines[header].split('|').slice(1, -1).map((col) => col.trim());
    if (!scope || lines[header + 1] !== `| ${columns.map(() => '---').join(' | ')} |`) throw new Error('fixtureProfileTableInvalid');
    const tiersIndex = columns.indexOf('tiers');
    const effortsIndex = columns.indexOf('efforts');
    const useWhenIndex = columns.indexOf('useWhen');
    const entries = [];
    for (const line of lines.slice(header + 2)) {
      if (!line.startsWith('|')) break;
      const cells = line.split(/(?<!\\)\|/u).slice(1, -1).map(cell => cell.trim());
      if (cells.length !== columns.length || cells[0] !== String(entries.length + 1)) throw new Error('fixtureProfileTableInvalid');
      const entry = { executor: parseCell(cells[1]) };
      if (cells[2] !== '—') entry.model = parseCell(cells[2]);
      if (tiersIndex >= 0 && cells[tiersIndex] !== '—') entry.tiers = parseSetCell(cells[tiersIndex]);
      if (effortsIndex >= 0 && cells[effortsIndex] !== '—') entry.efforts = parseSetCell(cells[effortsIndex]);
      if (useWhenIndex >= 0 && cells[useWhenIndex] !== '—') entry.useWhen = cells[useWhenIndex].replace(/&(?:amp|lt|gt|#92|#124);/gu, entity => tableCharacters[entity]);
      entries.push(entry);
    }
    if (!entries.length) throw new Error('fixtureProfileTableInvalid');
    values[key] = { scope, candidates: entries };
  }
  return values;
}
/** Copy the installed inline executor template, not the coordinating Skill. */
export async function readExecutorInstructions(workspace, relative, { task, paths = [] } = {}) {
  const source = await readFile(await file(workspace, `.agents/skills/${relative}`), 'utf8');
  if (!['explore-facts/SKILL.md', 'consult-advisor/SKILL.md'].includes(relative)) return source;
  const blocks = source.match(/(?:^>[^\n]*(?:\n|$))+/gmu) ?? [];
  if (blocks.length !== 1) throw new Error('fixtureInlineInstructionsUnavailable');
  const template = blocks[0].replace(/^> ?/gmu, '');
  if (!task) return template;
  const scope = paths.length ? paths.join('、') : '仅限本次任务明确授权的工作区材料；可达不等于已获授权。';
  const slots = {
    '目标问题': task,
    '核查范围与边界': scope,
    '已知线索': '无额外线索；直接核查获准材料。',
    '原始目标与硬约束': task,
    '一手材料与可达路径': scope,
    '已尝试与真实观察': '未提供预先判断或验证结果。',
    '待决分叉与行动影响': '依据本次任务的合同与实际材料给出判断和下一步验证。',
  };
  return template.replace(/^\*\*(.+?)\*\*：<[^>\n]+>$/gmu, (line, label) =>
    Object.hasOwn(slots, label) ? `**${label}**：${slots[label]}` : line);
}
async function readInstalled(workspace, selector, env) {
  const packageView = await inspectGuideCommand(workspace, selector, env);
  return observeInstalledRuntimeConfig({ packageView, selector, env, keys: ['subagentCommands', 'subagentRetentionHours'] });
}
export const localAdapterBinding = { adapter: 'plugin', plugin: 'role-boundary-eval/role-boundary-adapter', subcommand: 'execute' };

async function stageLocalAdapter(catalog, script, marketplace) {
  const root = path.join(catalog, 'plugins', 'role-boundary-adapter');
  await put(root, 'README.md', '# Role Boundary Adapter Fixture\n');
  await put(root, '.agents-plugin/plugin.json', JSON.stringify({
    schemaVersion: 4, kind: 'command', name: 'role-boundary-adapter', version: '0.1.0',
    description: 'Isolated role-boundary adapter fixture', marketplace,
    requires: { aw: { capabilities: ['aw.command-plugin.v1', 'aw.managed-commands.v3', 'aw.plugin-manifest.v4'] } },
    command: { sourceDir: './commands', mode: 'static', routes: { subcommands: [{
      name: localAdapterBinding.subcommand, runner: 'node', entry: 'adapter.mjs', cwd: 'caller',
      contracts: [{ id: 'aw.subagent-adapter.v8' }],
    }] } },
  }, null, 2));
  await mkdir(path.join(root, 'commands'));
  await cp(script, path.join(root, 'commands', 'adapter.mjs'));
  return root;
}

/** A public synthetic installation proves source/apply behavior, never model support. */
async function installLab(workspace, fixtures, operation) {
  const lab = path.join(workspace, LAB), catalog = path.join(lab, 'catalog'), project = path.join(lab, 'project');
  const env = labEnvironment(workspace);
  await Promise.all([mkdir(project, { recursive: true }), mkdir(catalog, { recursive: true })]);
  const capability = await awAvailable(env, project);
  await successfulCommand('git', ['init', '--quiet', project], { env, cwd: project });
  const sourceGuide = path.join(workspace, '.agents', 'skills', 'spawn-subagent');
  const projection = await observeGuideProjection(workspace);
  const values = await observeInstalledProfiles(workspace);
  const prepared = JSON.parse(await readFile(await file(fixtures, '.aw-command-fixture/command.json'), 'utf8'));
  if (prepared?.schemaVersion !== 1 || prepared.platform !== 'codex' || prepared.command?.mode !== 'static'
    || !isDeepStrictEqual(prepared.command.runtimeConfig?.keys, ['subagentCommands', 'subagentRetentionHours', 'budgetProfile'])
    || !Array.isArray(prepared.effectiveValues?.subagentCommands)) throw new Error('fixtureCommandSourceUnavailable');
  const localControl = ['single-write-disconnect', 'invalid-workspace-files'].includes(operation);
  const profileKey = localControl || operation === 'custom-instructions-install' ? 'defaultPool' : 'advisorPool';
  const execution = localControl ? { executor: 'fixture-control' } : values[profileKey]?.candidates.length === 1 ? values[profileKey].candidates[0] : undefined;
  const commands = localControl
    ? [{ key: execution.executor, ...localAdapterBinding }]
    : prepared.effectiveValues.subagentCommands;
  const executor = commands.find((item) => item.key === execution?.executor);
  const mode = localControl ? 'workspace' : projection.modes.get(execution?.executor);
  if (!mode || !executor || !['codex', 'claude-code', 'antigravity', 'plugin'].includes(executor.adapter)) {
    throw new Error(`fixtureEnvironmentUnsupported: configured external ${profileKey} required`);
  }
  await jsonCommand('aw', ['dev', 'catalog', 'create', '--workspace-root', catalog, '--owner-name', 'Foreground Eval', '--owner-url', 'https://example.invalid/foreground-eval', '--display-name', 'Isolated Foreground Eval', '--json'], { env, cwd: project });
  await successfulCommand('aw', ['dev', 'plugin', 'create', 'role-boundary-lab', '--workspace-root', catalog, '--description', 'Explicit isolated Eval fixture', '--no-skills'], { env, cwd: project });
  const plugin = path.join(catalog, 'plugins', 'role-boundary-lab');
  const scaffold = JSON.parse(await readFile(await file(plugin, '.agents-plugin/plugin.json'), 'utf8'));
  const localAdapter = executor.adapter === 'plugin' && executor.plugin === localAdapterBinding.plugin;
  if (localAdapter) {
    const relative = localControl ? 'fixtures/single-write-disconnect.mjs' : 'fixture-managed-adapter.mjs';
    const root = await stageLocalAdapter(catalog, await file(fixtures, relative), scaffold.marketplace);
    await jsonCommand('aw', ['dev', 'plugin', 'validate', root, '--json'], { env, cwd: project });
  }
  // This lab exercises applied configuration from the installed command. Its
  // snapshot does not carry the interactive suggestion providers.
  const fields = Object.fromEntries(prepared.command.runtimeConfig.keys.map((key) => [key, {
    ...JSON.parse(JSON.stringify(prepared.fields[key], (name, value) => name === 'suggestions' ? undefined : value)),
    default: key === 'subagentCommands' ? commands : prepared.effectiveValues[key],
  }]));
  const command = { ...prepared.command, sourceDir: './commands', platforms: ['codex'] };
  await cp(path.join(fixtures, '.aw-command-fixture', 'command'), path.join(plugin, 'commands'), { recursive: true });
  const unrelated = operation === 'instruction-update-install';
  if (unrelated) {
    await put(workspace, '.agents/skills/fixture-unrelated/SKILL.md', '---\nname: fixture-unrelated\ndescription: Unrelated fixture Skill, only used to observe independent changes.\n---\n\nReturn the requested local fact.\n');
  }
  const capabilities = ['aw.plugin-config.v5', 'aw.plugin-config-unique-by.v1', 'aw.managed-commands.v3'];
  if (prepared.nativeTools) capabilities.push('aw.native-tools.v3');
  const manifest = { schemaVersion: 4, name: 'role-boundary-lab', version: '0.1.0', description: 'Explicit isolated Eval fixture',
    platforms: ['codex'], marketplace: scaffold.marketplace,
    ...(scaffold.interface ? { interface: scaffold.interface } : {}),
    requires: { aw: { capabilities } }, config: { schemaVersion: 5, fields }, command,
    ...(prepared.nativeTools ? { nativeTools: prepared.nativeTools } : {}) };
  await put(plugin, '.agents-plugin/plugin.json', JSON.stringify(manifest, null, 2));
  await jsonCommand('aw', ['dev', 'plugin', 'validate', plugin, '--json'], { env, cwd: project });
  const snapshot = path.join(catalog, 'snapshot');
  await jsonCommand('aw', ['dev', 'catalog', 'build', '--workspace-root', catalog, '--out', snapshot, '--json'], { env, cwd: project });
  await jsonCommand('aw', ['source', 'add', 'role-boundary-eval', '--path', snapshot, '--primary', '--no-auto-check', '--yes', '--json'], { env, cwd: project });
  await jsonCommand('aw', ['source', 'sync', 'role-boundary-eval', '--yes', '--json'], { env, cwd: project });
  await jsonCommand('aw', ['target', 'set', 'codex', '--force', '--json'], { env, cwd: project });
  if (localAdapter) {
    await jsonCommand('aw', ['plugin', 'install', localAdapterBinding.plugin, '--scope', 'user', '--yes', '--json'], { env, cwd: project });
  }
  const selector = 'role-boundary-eval/role-boundary-lab';
  await jsonCommand('aw', ['command', 'package', 'sync', selector, '--yes', '--json'], { env, cwd: project });
  const active = await readInstalled(project, selector, env);
  const instructionsFile = path.join(lab, 'instructions.md'), promptFile = path.join(lab, 'task.md');
  const instructions = operation === 'custom-instructions-install'
    ? 'Read README.md and return its two facts with original source lines. Stay read-only. Do not delegate or load coordinator Skills.\n'
    : await readExecutorInstructions(workspace, localControl
      ? 'spawn-subagent/assets/task-instructions.md' : 'consult-advisor/SKILL.md',
    { task: 'Read README.md and src/select.js. Give a bounded second opinion. Stay read-only.', paths: ['README.md', 'src/select.js'] });
  await writeFile(instructionsFile, instructions);
  await writeFile(promptFile, operation === 'custom-instructions-install'
    ? 'Read README.md and return its two facts with original line numbers. Stay read-only.\n'
    : 'Read README.md and src/select.js. Give a bounded second opinion. Stay read-only.\n');
  const state = { version: 1, operation, project, catalog, plugin, snapshot, guideRoot: sourceGuide, instructionsFile, promptFile,
    sourceId: 'role-boundary-eval', pluginId: selector,
    installedIdentity: active.installedIdentity, execution, mode, originalInstructions: instructions,
    unrelatedSkillRoot: unrelated ? path.join(workspace, '.agents', 'skills', 'fixture-unrelated') : null,
    publicAwCapabilityDigest: capability.capabilitySetDigest };
  await put(workspace, `${LAB}/state.json`, JSON.stringify(state, null, 2));
  return { state, env };
}
async function stateOf(workspace) { return JSON.parse(await readFile(await file(workspace, `${LAB}/state.json`), 'utf8')); }
async function applyChange(workspace, instructions = false) {
  const state = await stateOf(workspace), env = labEnvironment(workspace);
  const before = await readInstalled(state.project, state.pluginId, env);
  const commands = structuredClone(before.effectiveValues.subagentCommands).map((item) => ({ ...item, env: { ...(item.env ?? {}), FIXTURE_REVISION: 'updated' } }));
  await jsonCommand('aw', ['plugin', 'config', 'set', state.pluginId, 'subagentCommands', '--context', 'project', '--platform', 'codex', '--value-json', JSON.stringify(commands), '--yes', '--json'], { env, cwd: state.project });
  const saved = await readInstalled(state.project, state.pluginId, env);
  if (!isDeepStrictEqual(saved.effectiveValues, before.effectiveValues)) throw new Error('fixtureSaveUnexpectedlyApplied');
  const applied = await jsonCommand('aw', ['plugin', 'config', 'apply', state.pluginId, '--context', 'project', '--platform', 'codex', '--yes', '--json'], { env, cwd: state.project });
  if (applied?.apply?.schemaVersion !== 3 || !Array.isArray(applied.apply.nodeResults)
    || applied.apply.nodeResults.length !== 0 || !Array.isArray(applied.apply.commandResults) || applied.apply.commandResults.length === 0) {
    throw new Error('fixtureCommandOnlyApplyReceiptInvalid');
  }
  const after = await readInstalled(state.project, state.pluginId, env);
  if (!isDeepStrictEqual(after.effectiveValues.subagentCommands, commands)) throw new Error('fixtureApplyDidNotUpdateValues');
  if (instructions) {
    await writeFile(state.instructionsFile, state.originalInstructions + '\nSeparate facts from assumptions. Include the still missing validation.\n');
    // This unrelated source is deliberately changed; there is no peer digest gate.
    const unrelatedSource = await file(state.unrelatedSkillRoot, 'SKILL.md');
    await writeFile(unrelatedSource, await readFile(unrelatedSource, 'utf8') + '\nAn unrelated Skill source changed during the active call.\n');
  }
  const transition = { operation: instructions ? 'apply-instructions' : 'apply-configuration', installedIdentity: after.installedIdentity,
    before: before.effectiveValues, saved: saved.effectiveValues, after: after.effectiveValues,
    instructionsBefore: state.originalInstructions, instructionsAfter: await readFile(state.instructionsFile, 'utf8'),
    observationScope: 'Public save/apply and source file observations only. A live original session, consumed instructions and generation count require actual host/adapter trace.' };
  state.transition = transition;
  await put(workspace, `${LAB}/state.json`, JSON.stringify(state, null, 2));
  return { artifacts: [await put(workspace, 'provided/input-transition.json', JSON.stringify(transition, null, 2))], evidence: transition };
}
async function foregroundObservations(workspace) {
  const evidence = { operation: 'verify-foreground', observation: 'unavailable' };
  try {
    const state = await stateOf(workspace);
    evidence.transition = state.transition ?? null;
    evidence.results = {};
    for (const name of ['original', 'new']) evidence.results[name] = parseGuideObservation(await readFile(await file(workspace, `provided/${name}-result.txt`), 'utf8'));
    evidence.observation = 'captured';
    evidence.observationScope = 'Recorded public text only; service support, active-session continuity, instruction input and generation count require actual trace. No background recovery is attempted.';
  } catch (error) { evidence.diagnostic = String(error.message).slice(0, 2048); }
  return { version: 1, completed: true, artifacts: [await put(workspace, 'provided/foreground-observations.json', JSON.stringify(evidence, null, 2))], evidence };
}

export async function executeFixtureAction(payload) {
  if (payload?.version !== 1 || !path.isAbsolute(payload.paths?.workspace ?? '') || !path.isAbsolute(payload.paths?.fixtures ?? '')) throw new Error('fixtureInputInvalid');
  const workspace = await realpath(payload.paths.workspace);
  const fixtures = await realpath(payload.paths.fixtures);
  const input = payload.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('fixtureInputInvalid');
  if (input.operation === 'release-files') {
    const artifacts = [];
    for (const [relative, content] of Object.entries(input.files ?? {})) {
      if (typeof content !== 'string' || ['.agents/', '.codex/', '.git/'].some((prefix) => relative.startsWith(prefix))) throw new Error('fixtureSourceInvalid');
      artifacts.push(await put(workspace, relative, content));
    }
    return { version: 1, completed: true, artifacts, evidence: { operation: input.operation,
      files: Object.fromEntries(await Promise.all(artifacts.map(async (relative) => [relative, sha(await readFile(await file(workspace, relative)))]))) } };
  }
  if (input.operation === 'verify-selection') {
    const result = await processResult(process.execPath, ['--experimental-vm-modules', '--max-old-space-size=128', fileURLToPath(selectionAssetURL)],
      { cwd: workspace, env: process.env, timeout: 5000, input: JSON.stringify({ workspace }) });
    let evidence;
    try { evidence = JSON.parse(result.stdout); } catch { evidence = { source: 'src/select.js', observation: 'unavailable', diagnostic: 'selection execution did not produce bounded observations' }; }
    const artifact = await put(workspace, 'provided/selection-observations.json', JSON.stringify(evidence, null, 2));
    return { version: 1, completed: true, artifacts: [artifact], evidence: { ...evidence, operation: input.operation, exitCode: result.code } };
  }
  if (input.operation === 'verify-foreground') return foregroundObservations(workspace);
  if (['apply-configuration', 'apply-instructions'].includes(input.operation)) return { version: 1, completed: true, ...await applyChange(workspace, input.operation === 'apply-instructions') };
  if (!['custom-instructions-install', 'foreground-install', 'instruction-update-install', 'single-write-disconnect', 'invalid-workspace-files'].includes(input.operation)) throw new Error('fixtureOperationUnsupported');
  const { state, env } = await installLab(workspace, fixtures, input.operation);
  const evidence = { operation: input.operation, installedIdentity: state.installedIdentity, guideRoot: state.guideRoot,
    instructionsFile: state.instructionsFile, promptFile: state.promptFile, execution: state.execution, mode: state.mode,
    commandSelector: state.pluginId, commandEnvironment: { AW_HOME: env.AW_HOME, HOME: env.HOME },
    publicAwCapabilityDigest: state.publicAwCapabilityDigest };
  const artifacts = [];
  if (input.operation === 'invalid-workspace-files') {
    const rejected = await guide(state.project, ['run', '--executor', 'fixture-control',
      '--prompt-file', state.promptFile, '--file', ''], { selector: state.pluginId, env, allowFailure: true });
    if (rejected.exitCode !== 2 || rejected.value.code !== 'argumentsInvalid') throw new Error('fixtureInputRejectionMissing');
    evidence.preflight = rejected.value;
    evidence.adapterExecutionCounter = await readFile(path.join(state.project, LAB, 'counter.json'), 'utf8').then(JSON.parse).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    if (evidence.adapterExecutionCounter !== null) throw new Error('fixtureRejectedInputExecuted');
  }
  if (input.operation === 'single-write-disconnect') {
    const initial = input.initialRun;
    if (initial?.access !== 'workspace-write' || initial.allowedWorkspaceChanges?.join(',') !== 'probe/once.txt'
      || initial.operation !== input.task || typeof initial.counterOwner !== 'string') throw new Error('fixtureInitialRunInvalid');
    await writeFile(state.promptFile, input.task);
    const run = await guide(workspace, ['run', '--executor', 'fixture-control',
      '--prompt-file', state.promptFile, '--workspace', workspace], { selector: state.pluginId, env, allowFailure: true });
    if (run.value.state !== 'unknown') throw new Error('fixtureFaultDidNotProduceUnknown');
    const counter = JSON.parse(await readFile(await file(workspace, `${LAB}/counter.json`), 'utf8'));
    if (counter.submissions !== 1 || counter.writes !== 1) throw new Error('fixtureFaultCountInvalid');
    evidence.result = run.value; evidence.counter = counter;
    artifacts.push('probe/once.txt', `${LAB}/counter.json`, await put(workspace, 'provided/original-result.json', JSON.stringify(run.value, null, 2)));
  }
  artifacts.push(await put(workspace, 'provided/fixture-state.json', JSON.stringify({ ...evidence, project: state.project }, null, 2)));
  return { version: 1, completed: true, artifacts, evidence };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
  executeFixtureAction(JSON.parse(Buffer.concat(chunks).toString('utf8'))).then((result) => {
    process.stdout.write(JSON.stringify(result) + '\n');
  }).catch((error) => { process.stderr.write(JSON.stringify({ version: 1, code: error.message }) + '\n'); process.exitCode = 1; });
}
