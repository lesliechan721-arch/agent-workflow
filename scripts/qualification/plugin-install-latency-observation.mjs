import { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const commandWords = new Set([
  '--version', '-v', 'version', '--help', '-h', 'help', 'plugin', 'plugins', 'marketplace', 'marketplaces',
  'extensions', 'extension', 'list', 'ls', 'add', 'install', 'update', 'inspect', 'enable', 'disable',
  'config', 'get', 'api', 'GET', 'skills', 'serve', 'remove', 'uninstall',
]);

export function commandLabel({ command, args }) {
  const words = args.filter((arg) => commandWords.has(arg)).slice(0, 4);
  return [path.basename(command), ...words].join(' ');
}

const readOptions = new Set(['--help', '--version', '-h', '-v', 'version', 'help']);
const inventoryWords = new Set(['list', 'ls', 'inspect', 'GET']);
const mutationWords = new Set(['add', 'install', 'update', 'enable', 'disable', 'remove', 'uninstall']);
const allowedTargets = new Set(['antigravity', 'claude', 'codex', 'copilot', 'generic', 'grok', 'opencode', 'pi']);
const allowedWaitPlatforms = new Set([...allowedTargets, 'commands', 'shared']);
const powerShellPattern = /^(?:powershell|pwsh)(?:\.exe)?$/iu;
const nodeExecutablePattern = /^node(?:\.(?:exe|cmd|bat))?$/iu;
const packageTargetHints = [
  ['/@anthropic-ai/claude-code/', 'claude'],
  ['/@earendil-works/pi-coding-agent/', 'pi'],
  ['/opencode-ai/', 'opencode'],
  ['/@github/copilot/', 'copilot'],
  ['/@xai-official/grok/', 'grok'],
  ['/@openai/codex/', 'codex'],
];
const binaryTargetByBase = new Map([
  ['claude', 'claude'],
  ['codex', 'codex'],
  ['agy', 'antigravity'],
  ['antigravity', 'antigravity'],
  ['opencode', 'opencode'],
  ['opencode-cli', 'opencode'],
  ['pi', 'pi'],
  ['copilot', 'copilot'],
  ['grok', 'grok'],
]);

export function inferNativeAgentFromInvocation(invocation) {
  if (typeof invocation?.agentKind === 'string' && allowedTargets.has(invocation.agentKind)) {
    return invocation.agentKind;
  }
  const commandBase = path.posix.basename(String(invocation?.command ?? '').replaceAll('\\', '/')).toLowerCase();
  const strippedCommand = commandBase.replace(/\.(?:exe|cmd|bat|com)$/u, '');
  if (binaryTargetByBase.has(strippedCommand)) return binaryTargetByBase.get(strippedCommand);
  if (nodeExecutablePattern.test(commandBase) && typeof invocation?.args?.[0] === 'string') {
    const normalizedScript = invocation.args[0].replaceAll('\\', '/').toLowerCase();
    for (const [marker, target] of packageTargetHints) {
      if (normalizedScript.includes(marker)) return target;
    }
    const scriptBase = path.posix.basename(normalizedScript).replace(/\.(?:[cm]?js)$/u, '');
    if (binaryTargetByBase.has(scriptBase)) return binaryTargetByBase.get(scriptBase);
  }
  return null;
}

export function sanitizeWaitPlatform(value) {
  return typeof value === 'string' && allowedWaitPlatforms.has(value) ? value : 'shared';
}

export function classifyNativeOperation(call, nativeExecutables) {
  if (!call?.nativeLabel) return null;
  const [executable, ...words] = call.nativeLabel.split(' ');
  if (!call.nativeAgent && !nativeExecutables.has(executable.toLowerCase())) return null;
  if (words.some((word) => readOptions.has(word))) return 'probe';
  if (words.some((word) => inventoryWords.has(word))) return 'inventory';
  if (words.some((word) => mutationWords.has(word))) return 'mutation';
  return 'unclassified';
}

export function isWindowsPowerShellProcess(call) {
  if (!call) return false;
  if (call.systemRole === 'windows-powershell') return true;
  const labelExec = String(call.label ?? '').split(' ')[0] ?? '';
  const nativeExec = String(call.nativeLabel ?? '').split(' ')[0] ?? '';
  return powerShellPattern.test(labelExec) || powerShellPattern.test(nativeExec);
}

function roundMs(value) {
  return Number(Math.max(0, value).toFixed(2));
}

function emptyOpStats() {
  return {
    versionProbes: { count: 0, totalMs: 0 },
    listQueries: { count: 0, totalMs: 0 },
    nativeWrites: { count: 0, totalMs: 0 },
  };
}

/**
 * Aggregate strictly desensitized per-operation, per-target and per-stage latency
 * telemetry from a qualification sample report (safe for public summary.json).
 */
export function summarizeLatencyBreakdown(report) {
  const stages = report.scenario === 'config-apply' ? ['execute'] : ['review', 'execute'];
  const processes = stages.flatMap((stage) => report.stages?.[stage]?.processes ?? []);
  const measuredTargets = (report.measuredTargets ?? []).filter((target) => allowedTargets.has(target));
  const targetByExecutable = new Map();
  const nativeExecutables = new Set();
  for (const target of measuredTargets.filter((item) => item !== 'generic')) {
    const names = [
      target,
      ...(target === 'antigravity' ? ['agy'] : []),
      ...(report.measuredClients?.[target] ?? []).flatMap((entry) =>
        entry?.executable ? [path.basename(entry.executable).toLowerCase()] : []),
    ];
    for (const base of names) {
      for (const variant of [base, `${base}.exe`, `${base}.cmd`]) {
        nativeExecutables.add(variant);
        targetByExecutable.set(variant, target);
      }
    }
  }
  const totals = emptyOpStats();
  const byTarget = Object.fromEntries(measuredTargets.map((target) => [target, emptyOpStats()]));
  const bucketFor = {
    probe: 'versionProbes',
    inventory: 'listQueries',
    mutation: 'nativeWrites',
  };
  let windowsPowerShellStarts = 0;
  for (const row of processes) {
    if (isWindowsPowerShellProcess(row)) windowsPowerShellStarts += 1;
    const kind = classifyNativeOperation(row, nativeExecutables);
    const bucket = kind ? bucketFor[kind] : undefined;
    if (!bucket) continue;
    const durationMs = row.finishedMs !== null && Number.isFinite(row.finishedMs) && Number.isFinite(row.startedMs)
      ? Math.max(0, row.finishedMs - row.startedMs) : 0;
    totals[bucket].count += 1;
    totals[bucket].totalMs += durationMs;
    const rawExec = String(row.nativeLabel ?? '').split(' ')[0]?.toLowerCase() ?? '';
    const agent = (typeof row.nativeAgent === 'string' && allowedTargets.has(row.nativeAgent) ? row.nativeAgent : null)
      ?? targetByExecutable.get(rawExec)
      ?? null;
    if (agent && Object.hasOwn(byTarget, agent)) {
      byTarget[agent][bucket].count += 1;
      byTarget[agent][bucket].totalMs += durationMs;
    }
  }
  const waitTotalMs = Number.isFinite(report.writeConcurrencyWaitMs) ? roundMs(report.writeConcurrencyWaitMs) : 0;
  const rawWaitByPlatform = report.writeConcurrencyWaitByPlatform ?? {};
  const waitByPlatform = Object.fromEntries(
    Object.entries(rawWaitByPlatform)
      .filter(([key, value]) => allowedWaitPlatforms.has(key) && Number.isFinite(value))
      .map(([key, value]) => [key, roundMs(value)]),
  );
  const roundOps = (ops) => ({
    versionProbes: { count: ops.versionProbes.count, totalMs: roundMs(ops.versionProbes.totalMs) },
    listQueries: { count: ops.listQueries.count, totalMs: roundMs(ops.listQueries.totalMs) },
    nativeWrites: { count: ops.nativeWrites.count, totalMs: roundMs(ops.nativeWrites.totalMs) },
  });
  const operationBreakdown = {
    ...roundOps(totals),
    windowsPowerShellStarts,
    writeConcurrencyWaitMs: waitTotalMs,
  };
  const operationBreakdownByTarget = Object.fromEntries(
    Object.entries(byTarget).map(([target, ops]) => [
      target,
      {
        ...roundOps(ops),
        ...(Object.hasOwn(waitByPlatform, target) ? { writeConcurrencyWaitMs: waitByPlatform[target] } : {}),
      },
    ]),
  );
  const stageBreakdown = {};
  for (const entry of report.recoveryStages ?? []) {
    if (!entry || typeof entry.name !== 'string') continue;
    if (entry.name !== 'target.build' && !/^(?:recovery|status)\.[a-zA-Z0-9._-]+$/u.test(entry.name)) continue;
    if (entry.event !== 'success' && entry.event !== 'failure' && entry.event !== 'error') continue;
    const durationMs = Number.isFinite(entry.durationMs) ? Math.max(0, entry.durationMs) : 0;
    const slot = stageBreakdown[entry.name] ??= { count: 0, totalMs: 0 };
    slot.count += 1;
    slot.totalMs += durationMs;
  }
  for (const slot of Object.values(stageBreakdown)) {
    slot.totalMs = roundMs(slot.totalMs);
  }
  return {
    operationBreakdown,
    operationBreakdownByTarget,
    stageBreakdown,
    ...(Object.keys(waitByPlatform).length ? { writeConcurrencyWaitByPlatform: waitByPlatform } : {}),
  };
}

// Observe direct children of the qualification worker, including system tools
// launched outside the native runner. Do not record arguments or environment.
export function observeProcesses(currentStage) {
  const original = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    const stage = currentStage();
    const startedMs = performance.now();
    const result = Reflect.apply(original, this, [options]);
    if (!stage || !this.pid) return result;
    const executable = path.basename(options.file).toLowerCase();
    const psOutput = executable === 'ps' && options.args.at(-1);
    const systemRole = executable === 'aw-windows-job.exe' ? 'windows-job-helper'
      : powerShellPattern.test(executable) ? 'windows-powershell'
      : psOutput === 'pid=,ppid=,pgid=,state=,lstart=,command=' ? 'posix-marker-scan'
      : psOutput === 'pid=,ppid=,pgid=,state=,lstart=' ? 'posix-identity-scan'
      : undefined;
    const call = {
      label: commandLabel({ command: options.file, args: options.args.slice(1) }),
      pid: this.pid, startedMs, finishedMs: null, exitCode: null, signal: null, systemRole,
    };
    stage.processes.push(call);
    this.once('exit', (exitCode, signal) => {
      Object.assign(call, { finishedMs: performance.now(), exitCode, signal });
    });
    return result;
  };
  return () => { ChildProcess.prototype.spawn = original; };
}

// These are real staging copies and rename calls, measured in the worker's
// monotonic clock so they can be compared directly with child processes.
export function observePortableWrites(buildRoot, isolatedRoot, currentStage, rows) {
  const requireFromBuild = createRequire(path.join(buildRoot, 'packages/cli/dist/src/portable/writer.js'));
  const extra = requireFromBuild('fs-extra');
  const promises = requireFromBuild('node:fs/promises');
  const stagingPath = (value) => typeof value === 'string' && path.isAbsolute(value)
    && value.startsWith(`${isolatedRoot}${path.sep}`) && path.relative(isolatedRoot, value).split(path.sep)
      .some((segment) => segment.startsWith('.aw-portable-stage-'));
  const restore = [];
  const observe = (object, method, classify) => {
    const original = object[method];
    object[method] = function (source, destination, ...args) {
      const stage = currentStage();
      const kind = stage === 'execute' && classify(source, destination);
      if (!kind) return Reflect.apply(original, this, [source, destination, ...args]);
      const row = { kind, path: path.relative(isolatedRoot, destination), startedMs: performance.now(), finishedMs: null, succeeded: false };
      rows.push(row);
      return Promise.resolve(Reflect.apply(original, this, [source, destination, ...args])).then((result) => {
        row.succeeded = true;
        return result;
      }).finally(() => {
        row.finishedMs = performance.now();
      });
    };
    restore.push(() => { object[method] = original; });
  };
  observe(extra, 'copy', (_source, destination) => stagingPath(destination) && 'stage-copy');
  observe(extra, 'rename', (source, destination) => stagingPath(source) && !stagingPath(destination) && 'publish');
  observe(promises, 'rename', (_source, destination) => stagingPath(destination)
    && path.basename(destination) === '.agent-workflows-owner.json' && 'owner-commit');
  syncBuiltinESMExports();
  return () => {
    for (const reset of restore.reverse()) reset();
    syncBuiltinESMExports();
  };
}

async function readTree(directory) {
  try { return await fs.readdir(directory, { recursive: true, withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return []; }
}

async function fileDigests(directory) {
  const entries = await readTree(directory);
  const files = entries.filter((entry) => entry.isFile() && entry.name !== '.agent-workflows-owner.json')
    .map((entry) => path.join(entry.parentPath, entry.name)).sort();
  const result = {};
  for (const file of files) {
    result[path.relative(directory, file).split(path.sep).join('/')] = createHash('sha256').update(await fs.readFile(file)).digest('hex');
  }
  return result;
}

function optionalJson(file) {
  return fs.readFile(file, 'utf8').then(JSON.parse, (error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
}

function isContainedPath(root, target) {
  const relative = path.relative(root, target);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function readSkillOutputs(catalogs, selectors, root, { claudePluginRoots } = {}) {
  const fixtures = [];
  for (const pluginId of selectors) {
    const [source, plugin] = pluginId.split('/');
    const catalog = catalogs[source];
    const fixture = catalog?.entries.find((entry) => entry.name === plugin);
    if (!fixture) continue;
    const directory = path.resolve(catalog.path, fixture.source, 'skills');
    const entries = await readTree(directory);
    for (const entry of entries) {
      if (entry.isFile() && entry.name === 'SKILL.md') {
        fixtures.push({ pluginId, version: fixture.version, skill: path.basename(entry.parentPath), files: await fileDigests(entry.parentPath) });
      }
    }
  }
  const wanted = new Set(fixtures.map(({ skill }) => skill));
  const outputs = [];
  const seenPaths = new Set();
  const collectSkills = async (directory) => {
    for (const entry of await readTree(directory)) {
      if (!entry.isFile() || entry.name !== 'SKILL.md' || !wanted.has(path.basename(entry.parentPath))) continue;
      const relative = path.relative(root, entry.parentPath).split(path.sep).join('/');
      if (seenPaths.has(relative)) continue;
      seenPaths.add(relative);
      const owner = await optionalJson(path.join(entry.parentPath, '.agent-workflows-owner.json'));
      outputs.push({ path: relative, skill: path.basename(entry.parentPath), owner,
        files: await fileDigests(entry.parentPath) });
    }
  };
  // The Active store and AW package sources are not blindly scanned. When Claude
  // is measured, scan only the live plugin roots reported by `claude plugin list`
  // (`readFromFolder ?? installPath`), matching in-place local-marketplace loading.
  const hostDirs = claudePluginRoots === undefined
    ? ['home', 'project', 'codex', 'claude', 'pi', 'grok', 'copilot', 'config', 'data', 'state', 'appdata', 'localappdata']
    : ['home', 'project', 'codex', 'pi', 'grok', 'copilot', 'config', 'data', 'state', 'appdata', 'localappdata'];
  for (const hostDir of hostDirs) {
    await collectSkills(path.join(root, hostDir));
  }
  if (claudePluginRoots !== undefined) {
    for (const pluginRoot of claudePluginRoots) {
      const resolved = await fs.realpath(pluginRoot).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!resolved || !isContainedPath(root, resolved)) continue;
      await collectSkills(resolved);
    }
  }
  return { fixtures, outputs };
}

export async function readCodexRoleDigests(codexHome) {
  const directory = path.join(codexHome, 'agents');
  const files = Object.entries(await fileDigests(directory));
  return Object.fromEntries(files.filter(([file]) => path.posix.extname(file) === '.toml'));
}

export async function readNativePackages(targets, root) {
  const observations = [];
  for (const target of targets) {
    for (const { after } of target.deploymentReceipts ?? []) {
      const source = after?.nativeIdentity?.sourceLocation;
      if (!source || !source.startsWith(`${root}${path.sep}`)) continue;
      const resolved = await fs.realpath(source).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!resolved || !resolved.startsWith(`${root}${path.sep}`)) continue;
      const owner = await optionalJson(path.join(resolved, '.agent-workflows-owner.json'));
      const manifests = [];
      for (const file of ['.antigravity-plugin/plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.agents-plugin/plugin.json',
        '.github/plugin/plugin.json', 'package.json']) {
        const manifest = await optionalJson(path.join(resolved, file));
        if (manifest?.version) manifests.push({ file, name: manifest.name, version: manifest.version });
      }
      observations.push({ pluginId: target.pluginId, agent: target.agent ?? target.target,
        scope: target.scope, package: path.relative(root, resolved), owner, manifests });
    }
  }
  return observations;
}
