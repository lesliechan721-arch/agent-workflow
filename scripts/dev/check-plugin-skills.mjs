import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';

import { checkSkill } from '../../plugins/agent-skill-toolkit/tooling/src/check-skill.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const pluginsDir = path.join(root, 'plugins');
const manifest = JSON.parse(readFileSync(path.join(root, 'packages/plugin-core/schemas/plugin-manifest-v4.json'), 'utf8'));
const pluginName = new RegExp(manifest.properties.name.pattern, 'u');
const platforms = manifest.properties.platforms.items.enum;
const defaults = ['antigravity', 'codex', 'generic'];
const usage = `Usage: pnpm plugin:check-skills (--plugin <name> | --all) [options]
  --platform <name>  Default: ${defaults.join(',')} (choices: ${platforms.join(',')})
  --plugin and --platform accept repeated or comma-separated names.
  --scope <user|project> (default user)  --skill <name> (repeatable)  --config <file>
  --cli <path> (default packages/cli/dist/index.js)  --json  --keep-temp  --help`;

export function parseArgs(argv) {
  const list = { type: 'string', multiple: true, default: [] };
  const { values } = parseOptions({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    options: {
      plugin: list, platform: list, skill: list,
      scope: { type: 'string', default: 'user' }, config: { type: 'string' },
      cli: { type: 'string', default: path.join(root, 'packages/cli/dist/index.js') },
      all: { type: 'boolean' }, json: { type: 'boolean' },
      'keep-temp': { type: 'boolean' }, help: { type: 'boolean' },
    },
  });
  if (values.help) return values;
  if (Boolean(values.all) === Boolean(values.plugin.length)) throw new Error('Specify either --plugin or --all.');
  const split = items => [...new Set(items.flatMap(item => item.split(',').map(name => name.trim())))];
  const plugins = split(values.plugin);
  const targets = values.platform.length ? split(values.platform) : defaults;
  for (const name of plugins) {
    if (!pluginName.test(name)) throw new Error(`Invalid --plugin name: "${name}". Use a plugin name without a path.`);
  }
  for (const target of targets) {
    if (!platforms.includes(target)) throw new Error(`Invalid --platform: "${target}".`);
  }
  if (!['user', 'project'].includes(values.scope)) throw new Error('Invalid --scope.');
  if ([values.cli, ...values.skill, values.config].some(value => value !== undefined && !value.trim())) {
    throw new Error('Provide non-empty option values.');
  }
  return { plugins, platforms: targets, cli: path.resolve(values.cli), all: values.all, json: values.json,
    keepTemp: values['keep-temp'], scope: values.scope, skill: values.skill, config: values.config };
}

function readManifest(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    error.path = file;
    throw error;
  }
}

export function discoverSkillPlugins(directory = pluginsDir) {
  const names = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !pluginName.test(entry.name)) continue;
    const file = path.join(directory, entry.name, '.agents-plugin', 'plugin.json');
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const plugin = readManifest(file);
    if (plugin.kind !== 'command' && (plugin.skills || plugin.artifacts)) names.push(entry.name);
  }
  return names.sort();
}

async function checkSourceSkills(plugin, pluginDir, manifest, selected, validateRuntimeSkillClosure, report) {
  if (typeof manifest.skills !== 'string' || !manifest.skills.trim()) return;
  const skillsRoot = path.resolve(pluginDir, manifest.skills);
  function fail(skill, file, message, rule = 'source-skill-path') {
    const context = { plugin, platform: 'source', skill };
    report.results.push({ ...context, state: 'failed', errors: 1 });
    report.errors.push({ ...context, path: file, rule, message,
      action: rule === 'source-skill-path'
        ? 'Use ordinary Skill directories inside the plugin without symbolic links.'
        : 'Fix the Skill-local reference or declare generated runtime files in .agents-plugin/plugin.json, then re-run pnpm plugin:check-skills.' });
  }

  const relative = path.relative(pluginDir, skillsRoot);
  const segments = relative.split(path.sep);
  if (!relative || path.isAbsolute(relative) || segments[0] === '..') {
    return fail('*', skillsRoot, 'Expected a Skill root inside the plugin directory.');
  }
  // Check each component before following it, including intermediate directories.
  let current = pluginDir;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stats = lstatSync(current, { throwIfNoEntry: false });
    if (stats?.isSymbolicLink()) return fail('*', current, 'Symbolic link in Skill root.');
    if (!stats?.isDirectory()) return;
  }

  const declaredTargets = new Map();
  for (const runtimeFile of [
    ...(manifest.buildConfig?.skillRuntimeFiles ?? []),
    ...(manifest.buildConfig?.generatedSkillRuntimeFiles ?? []),
  ]) {
    const targets = declaredTargets.get(runtimeFile.skill) ?? new Set();
    targets.add(runtimeFile.target);
    declaredTargets.set(runtimeFile.skill, targets);
  }
  const entries = readdirSync(skillsRoot, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (selected.length && !selected.includes(entry.name)) continue;
    const skillDir = path.join(skillsRoot, entry.name);
    if (entry.isSymbolicLink()) fail(entry.name, skillDir, 'Symbolic link in Skill directory list.');
    if (!entry.isDirectory()) continue;
    try {
      await validateRuntimeSkillClosure(skillDir, { declaredGeneratedFiles: declaredTargets.get(entry.name) });
    } catch (error) {
      fail(entry.name, path.join(skillDir, 'SKILL.md'), error.message, 'source-skill-closure');
    }
  }
}

function prepare(options, pluginDir, platform, out) {
  const args = [options.cli, 'dev', 'review', 'prepare', pluginDir,
    '--platform', platform, '--scope', options.scope, '--out', out, '--json'];
  for (const name of options.skill) args.push('--skill', name);
  if (options.config) args.push('--config', options.config);
  const child = spawnSync(process.execPath, args, { encoding: 'utf8' });
  let parsed;
  try {
    parsed = JSON.parse(child.stdout);
  } catch {
    if (child.status === 0) return { rule: 'prepare-json', message: 'Invalid JSON from prepare --json.' };
  }
  const skills = Array.isArray(parsed?.data?.skills) ? parsed.data.skills : [];
  const details = diagnostics(parsed?.diagnostics) || child.stderr?.trim();
  if (child.status !== 0) {
    const reason = child.error?.message ?? child.signal ?? `exit ${child.status}`;
    return { skills, rule: 'prepare-exit', message: `prepare ${reason}. ${details || ''}` };
  }
  if (parsed?.status !== 'success') {
    return { skills, rule: 'prepare-status', message: `prepare status=${parsed?.status}. ${details || ''}` };
  }
  if (!skills.length) return { rule: 'empty-skills', message: 'prepare returned no skills.' };
  return { skills };
}

function diagnostics(items) {
  if (!Array.isArray(items)) return '';
  return items.map(item => item?.message ?? item?.code ?? item).join(' ');
}

async function skillErrors(prepared, item) {
  if (prepared.rule) {
    return [{ rule: prepared.rule, message: `${prepared.message} ${diagnostics(item?.diagnostics)}`.trim(),
      action: 'Check the plugin, selection and config with pnpm aw dev review prepare --help.' }];
  }
  if (!item?.skill || item.state !== 'ready') {
    return [{ rule: 'skill-state', message: `Expected a named ready skill, got ${item?.state}. ${diagnostics(item?.diagnostics)}`,
      action: 'Check --skill, platform support and review configuration.' }];
  }
  const target = item.finalPath;
  let scan;
  try {
    if (typeof target !== 'string' || !target || !lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) {
      return [{ rule: 'final-path', message: `Missing Skill directory: ${target}.`,
        action: 'Inspect prepare output with --keep-temp and regenerate the Skill.' }];
    }
    scan = await checkSkill(target);
  } catch (error) {
    return [{ rule: error.code ?? 'skill-check', path: target, message: error.message,
      action: error.action || 'Check the generated Skill directory permissions and retry.' }];
  }
  const errors = scan.diagnostics.filter(d => d.severity === 'error')
    .map(({ code, path: filePath, line, message, action }) => ({
      rule: code,
      ...(filePath ? { path: filePath } : {}),
      ...(line ? { line } : {}),
      message,
      ...(action ? { action } : {}),
    }));
  if (!scan.complete) {
    const warnings = scan.diagnostics.filter(d => d.severity === 'warning');
    errors.push({ rule: 'incomplete-scan', path: warnings[0]?.path ?? target,
      message: `${scan.scan.incompleteReasons.join(', ')} ${diagnostics(warnings)}`.trim(),
      action: 'Check file access and scan limits, then retry.' });
  }
  return errors;
}

export function formatTextReport(report) {
  const lines = report.results.map(row =>
    `${row.plugin} / ${row.platform} / ${row.skill} ${row.state} ${row.digest ?? '-'} errors=${row.errors}`);
  for (const error of report.errors) {
    const suffix = error.action ? ` ${error.action}` : '';
    lines.push(`${error.plugin} / ${error.platform} / ${error.skill} / ${error.path}:${error.line ?? 1} [${error.rule}] ${error.message}${suffix}`);
  }
  if (report.tempDir) lines.push(`Retained: ${report.tempDir}`);
  return lines.join('\n');
}

export async function runCheckPluginSkills(options, directory = pluginsDir) {
  const report = { results: [], errors: [] };
  if (!statSync(options.cli, { throwIfNoEntry: false })?.isFile()) {
    report.errors.push({ plugin: '*', platform: '*', skill: '*', path: options.cli,
      rule: 'missing-cli', message: 'CLI file not found.', action: 'Run pnpm build:ensure or provide --cli <file>.' });
    return report;
  }
  const closureModulePath = path.join(path.dirname(options.cli), 'src', 'utils', 'runtime-skill-closure.js');
  const moduleContext = { plugin: '*', platform: '*', skill: '*', path: closureModulePath,
    action: 'Run pnpm build:ensure or provide --cli <file>.' };
  let validateRuntimeSkillClosure;
  try {
    if (!lstatSync(closureModulePath, { throwIfNoEntry: false })?.isFile()) {
      report.errors.push({ ...moduleContext, rule: 'missing-closure-module', message: 'Runtime skill closure module not found.' });
      return report;
    }
    ({ validateRuntimeSkillClosure } = await import(pathToFileURL(closureModulePath).href));
    if (typeof validateRuntimeSkillClosure !== 'function') throw new Error('Expected a validateRuntimeSkillClosure function export.');
  } catch (error) {
    report.errors.push({ ...moduleContext, rule: 'invalid-closure-module', message: error.message });
    return report;
  }
  const plugins = options.all ? discoverSkillPlugins(directory) : options.plugins;
  if (!plugins.length) throw new Error(`No Skill plugins found in ${directory}. Check plugin manifests.`);
  const parent = realpathSync(tmpdir());
  const created = mkdtempSync(path.toNamespacedPath(path.join(parent, 'aw-skills-')));
  const temp = path.join(parent, path.basename(created));
  if (options.keepTemp) report.tempDir = temp;
  try {
    for (const plugin of plugins) {
      const pluginDir = path.join(directory, plugin);
      const source = path.join(pluginDir, '.agents-plugin', 'plugin.json');
      await checkSourceSkills(plugin, pluginDir, readManifest(source), options.skill, validateRuntimeSkillClosure, report);
      for (const platform of options.platforms) {
        const out = path.join(temp, `${plugin}.${platform}`);
        const prepared = prepare(options, pluginDir, platform, out);
        const items = prepared.skills?.length ? prepared.skills : [null];
        for (const item of items) {
          const skill = item?.skill || options.skill.join(',') || '*';
          const context = { plugin, platform, skill };
          const errors = await skillErrors(prepared, item);
          report.results.push({ ...context, state: prepared.rule ? 'failed' : (item?.state ?? 'failed'), digest: item?.digest, errors: errors.length });
          for (const error of errors) report.errors.push({ ...context, path: source, ...error });
        }
      }
    }
    return report;
  } finally {
    if (!report.tempDir) {
      try {
        rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
      } catch (error) {
        report.errors.push({
          plugin: '*', platform: '*', skill: '*', path: temp, rule: 'temp-cleanup',
          message: `Failed to remove temporary directory: ${error.message}`,
          action: 'Remove the temporary directory manually after closing any process holding it open.',
        });
      }
    }
  }
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message, '\n' + usage);
    process.exitCode = 2;
    return;
  }
  if (options.help) return console.log(usage);
  let report;
  try {
    report = await runCheckPluginSkills(options);
  } catch (error) {
    report = { results: [], errors: [{ plugin: '*', platform: '*', skill: '*',
      path: error.path ?? pluginsDir, rule: 'batch-error', message: error.message,
      action: 'Check the CLI, manifests and temporary directory permissions.' }] };
  }
  if (options.json) console.log(JSON.stringify(report));
  else if (report.errors.length) console.error(formatTextReport(report));
  else console.log(formatTextReport(report));
  if (report.errors.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
