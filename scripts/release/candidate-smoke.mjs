#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { bytesDigest, verifyCandidateDirectory } from './candidate-archive.mjs';
import { CLI_RELEASE_PACKAGES, computePackageTarballTreeDigest, isDirectReleaseEntry } from './common.mjs';
import { validateLocalTarballBundle } from './tarball-bundle.mjs';

const PACKAGE_NAMES = [
  '@lesliechan721/aw',
  '@lesliechan721/agent-skill-eval',
  '@lesliechan721/aw-plugin-core',
];
const NATIVE_PACKAGE_NAMES = ['x64', 'arm64'].map((arch) => `@lesliechan721/aw-windows-job-win32-${arch}`);
const ALL_PACKAGE_NAMES = [...PACKAGE_NAMES, ...NATIVE_PACKAGE_NAMES];
const bins = ['aw', 'aw-skill-eval'];
export function installedCliDist(root) {
  return path.join(packagePath(path.join(root, bins[0]), PACKAGE_NAMES[0]), 'dist');
}
const scriptPath = fileURLToPath(import.meta.url);

export function parseCandidateSmokeArgs(argv) {
  const options = {};
  const fields = { '--bundle-root': 'bundleRoot', '--product': 'product', '--os': 'os', '--arch': 'arch', '--candidate-digest': 'candidateDigest' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--minimum-node' && options.minimumNode === undefined) {
      options.minimumNode = true;
    } else if (fields[arg] && options[fields[arg]] === undefined && argv[index + 1] && !argv[index + 1].startsWith('--')) {
      options[fields[arg]] = argv[++index];
    } else {
      throw new Error(`Invalid candidate smoke argument: ${arg}`);
    }
  }
  if (!options.bundleRoot || !['cli', 'catalog'].includes(options.product)
    || !['linux', 'darwin', 'win32'].includes(options.os) || !['x64', 'arm64'].includes(options.arch)
    || (options.candidateDigest !== undefined && !/^sha256:[0-9a-f]{64}$/u.test(options.candidateDigest))) {
    throw new Error('Required: --bundle-root <dir> --product <cli|catalog> --os <linux|darwin|win32> --arch <x64|arm64> [--minimum-node] [--candidate-digest <sha256:...>]');
  }
  options.bundleRoot = path.resolve(options.bundleRoot);
  return options;
}

export function assertCandidateHost(options, actual = { os: process.platform, arch: process.arch, node: process.versions.node }) {
  if (options.os !== actual.os || options.arch !== actual.arch) throw new Error('Candidate smoke requires the selected native OS and CPU.');
  if (options.minimumNode ? actual.node !== '22.12.0' : actual.node.split('.')[0] !== '24') {
    throw new Error(options.minimumNode ? 'Minimum Node smoke requires exactly Node 22.12.0.' : 'Platform candidate smoke requires Node 24.');
  }
}

export function assertRequiredChecks(checks, required) {
  if (checks.some((check) => check.passed !== true || check.skipped)) {
    throw new Error('Required candidate checks did not pass.');
  }
  for (const id of required) {
    const matching = checks.filter((check) => check.id === id);
    if (matching.length !== 1 || matching[0].passed !== true || matching[0].skipped) {
      throw new Error(`Required candidate check did not pass: ${id}`);
    }
  }
}

async function capture(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const { input, ...spawnOptions } = options;
    const child = spawn(command, args, { ...spawnOptions, shell: false, windowsHide: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (input !== undefined) child.stdin.end(input);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`${path.basename(command)} exited ${code}: ${stderr || stdout}`)));
  });
}

function packagePath(root, name) {
  return path.join(root, 'node_modules', ...name.split('/'));
}

async function npmEntry(env) {
  const candidates = [path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  if (path.basename(env.npm_execpath ?? '') === 'npm-cli.js') candidates.push(env.npm_execpath);
  for (const directory of (env.PATH ?? '').split(path.delimiter)) {
    candidates.push(path.join(directory, 'npm'), path.join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  }
  for (const candidate of candidates) {
    try {
      const resolved = await fs.realpath(candidate);
      if (resolved.endsWith(`${path.sep}npm-cli.js`)) return resolved;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  throw new Error('The Node installation must provide npm-cli.js.');
}

export async function installCandidatePackages(bundleRoot, manifest, root, env, options = {}) {
  const entries = manifest.files.filter((entry) => entry.path.endsWith('.tgz'));
  if (entries.length !== 5) throw new Error('Candidate smoke requires exactly five tarballs.');
  const expected = new Map();
  if (manifest.product === 'cli' && manifest.files.some((entry) => entry.path === 'cli/prepared/descriptor.json')) {
    const descriptor = JSON.parse(await fs.readFile(path.join(bundleRoot, 'cli/prepared/descriptor.json'), 'utf8'));
    const artifacts = descriptor.npm?.packages;
    assert.deepEqual(artifacts?.map((entry) => entry.name), CLI_RELEASE_PACKAGES.map(({ name }) => name));
    for (const artifact of artifacts) expected.set('cli/prepared/' + artifact.path.replaceAll('\\', '/'), artifact.name);
    assert.ok(entries.every(({ path }) => expected.has(path)), 'Candidate package paths differ from the prepared descriptor.');
  }
  const packages = new Map();
  for (const [index, entry] of entries.entries()) {
    const tarball = path.join(bundleRoot, entry.path);
    await computePackageTarballTreeDigest(tarball);
    const unpack = path.join(root, `unpack-${index}`);
    await fs.mkdir(unpack, { recursive: true });
    // Keep tar's paths relative even when the candidate and temp directory use different Windows drives.
    await fs.copyFile(tarball, path.join(unpack, 'candidate.tgz'));
    await capture('tar', ['-xzf', 'candidate.tgz'], { cwd: unpack, env });
    const unpackedRoot = path.join(unpack, 'package');
    const metadata = JSON.parse(await fs.readFile(path.join(unpackedRoot, 'package.json'), 'utf8'));
    const requiredName = expected.get(entry.path) ?? entry.packageName;
    if (requiredName && requiredName !== metadata.name) throw new Error('Toolchain package does not match its tarball.');
    if (!ALL_PACKAGE_NAMES.includes(metadata.name) || packages.has(metadata.name)) throw new Error('Candidate tarballs must contain each of the five release packages once.');
    packages.set(metadata.name, { metadata, tarball, unpackedRoot });
  }
  const bundle = Object.fromEntries(['cliTarballPath', 'evalTarballPath', 'coreTarballPath'].map((key, index) => [key, packages.get(PACKAGE_NAMES[index])?.tarball]));
  bundle.windowsJobTarballPaths = NATIVE_PACKAGE_NAMES.map((name) => packages.get(name)?.tarball);
  await validateLocalTarballBundle(bundle, { readPackageJson: async (tarball) => [...packages.values()].find((entry) => entry.tarball === tarball)?.metadata });
  if (packages.get(PACKAGE_NAMES[0]).metadata.version !== (manifest.product === 'cli' ? manifest.version : manifest.toolchain?.version ?? packages.get(PACKAGE_NAMES[0]).metadata.version)) throw new Error('CLI candidate version differs from its tarballs.');

  // Install only third-party dependencies through npm. Candidate package names
  // never enter a registry request.
  const installDependencies = options.installDependencies ?? (async (directory) => {
    await capture(process.execPath, [await npmEntry(env), 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', '--omit=dev'], { cwd: directory, env });
  });
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const shared = [PACKAGE_NAMES[2], ...(platform === 'win32' ? [`@lesliechan721/aw-windows-job-win32-${arch}`] : [])];
  // Install third parties once. Only the aw prefix receives both products.
  for (const name of [...shared, ...PACKAGE_NAMES.slice(0, 2)]) {
    const entry = packages.get(name);
    const dependencies = Object.fromEntries(Object.entries({ ...entry.metadata.dependencies, ...entry.metadata.optionalDependencies }).filter(([dependency]) => !ALL_PACKAGE_NAMES.includes(dependency)));
    if (Object.keys(dependencies).length > 0) {
      const dependencyRoot = path.join(root, `dependencies-${ALL_PACKAGE_NAMES.indexOf(name)}`);
      await fs.mkdir(dependencyRoot);
      await fs.writeFile(path.join(dependencyRoot, 'package.json'), JSON.stringify({ private: true, dependencies }));
      await installDependencies(dependencyRoot, dependencies);
      await fs.rename(path.join(dependencyRoot, 'node_modules'), path.join(entry.unpackedRoot, 'node_modules'));
    }
  }
  for (const [index, bin] of bins.entries()) {
    const prefix = path.join(root, bin);
    const consumer = PACKAGE_NAMES[index];
    for (const name of [...shared, ...PACKAGE_NAMES.slice(index, 2)]) {
      const destination = packagePath(prefix, name);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      const source = packages.get(name).unpackedRoot;
      if (index === 0 && name !== consumer) await fs.cp(source, destination, { recursive: true, verbatimSymlinks: true });
      else await fs.rename(source, destination);
      assert.equal((await fs.lstat(destination)).isSymbolicLink(), false);
    }
    await fs.writeFile(path.join(prefix, 'package.json'), JSON.stringify({ private: true }));
    if (packages.get(consumer).metadata.bin) {
      await capture(process.execPath, [await npmEntry(env), 'rebuild', '--ignore-scripts', consumer], { cwd: prefix, env });
    }
  }
  return { version: packages.get(PACKAGE_NAMES[0]).metadata.version };
}

async function candidateImport(root, name, relative = 'dist/index.js') {
  return import(pathToFileURL(path.join(packagePath(root, name), relative)).href);
}

function candidateCliImport(root, relative) {
  return candidateImport(root, PACKAGE_NAMES[0], `dist/src/${relative}.js`);
}

export async function checkInstalledEntrypoints(root, env) {
  for (const [index, bin] of bins.entries()) {
    const prefix = path.join(root, bin);
    const packageRoot = packagePath(prefix, PACKAGE_NAMES[index]);
    if (index === 1) await assert.rejects(fs.access(packagePath(prefix, PACKAGE_NAMES[0])), { code: 'ENOENT' });
    const metadata = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8'));
    const args = index === 0 ? ['--version', '--json'] : ['--help', '--json'];
    if (typeof metadata.bin?.[bin] !== 'string') throw new Error(`Missing installed bin: ${bin}.`);
    const entry = path.resolve(packageRoot, metadata.bin[bin]);
    assert.ok(entry.startsWith(`${packageRoot}${path.sep}`));
    const stats = await fs.lstat(entry);
    assert.ok(stats.isFile() && !stats.isSymbolicLink());
    if (process.platform !== 'win32') assert.ok(stats.mode & 0o111, `${bin} must be executable`);
    const shim = path.join(prefix, 'node_modules', '.bin', `${bin}${process.platform === 'win32' ? '.cmd' : ''}`);
    await fs.access(shim);
    const invoke = (args) => process.platform === 'win32'
      ? capture('cmd.exe', ['/d', '/s', '/c', `""${shim}" ${args.join(' ')}"`], { cwd: prefix, env, windowsVerbatimArguments: true })
      : capture(shim, args, { cwd: prefix, env });
    const result = await invoke(args);
    if (bin === 'aw') {
      const version = JSON.parse(result.stdout);
      assert.equal(version.schemaVersion, 2);
      assert.equal(version.command, 'version');
      assert.equal(version.status, 'success');
      assert.equal(version.data.version, metadata.version);
      assert.equal(version.data.resultSchemaVersion, 2);
    } else {
      const overview = JSON.parse(result.stdout);
      assert.equal(overview.command, 'aw-skill-eval');
      assert.ok(Array.isArray(overview.commands), 'aw-skill-eval --help --json must list commands');
      for (const name of ['cases validate', 'drivers inspect', 'doctor', 'run', 'regrade', 'report', 'compare', 'runs clean']) {
        assert.ok(overview.commands.some((item) => item?.command === name), name);
      }
    }
    const evalPrefix = index === 0 ? ['dev', 'eval'] : [];
    const compareHelp = JSON.parse((await invoke([...evalPrefix, 'compare', '--help', '--json'])).stdout);
    assert.equal(compareHelp.command, 'compare', `${bin} compare help`);
    assert.ok(
      Array.isArray(compareHelp.options) && compareHelp.options.some((item) => item?.flag === '--cells'),
      `${bin} compare help options`,
    );
    const runsCleanHelp = JSON.parse((await invoke([...evalPrefix, 'runs', 'clean', '--help', '--json'])).stdout);
    assert.equal(runsCleanHelp.command, 'runs clean', `${bin} runs clean help`);
    assert.ok(
      Array.isArray(runsCleanHelp.options) && runsCleanHelp.options.some((item) => item?.flag === '--older-than'),
      `${bin} runs clean help options`,
    );
    const versionArgs = index === 0 ? ['dev', 'eval', 'version', '--json'] : ['--version', '--json'];
    assert.deepEqual(JSON.parse((await invoke(versionArgs)).stdout), {
      name: PACKAGE_NAMES[1], version: metadata.version, capabilities: ['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5', 'aw.eval-cli.v6', 'aw.eval-cli.v7'],
    });
    const probe = await capture(process.execPath, ['--input-type=module', '--eval', [
      "import assert from 'node:assert/strict';",
      "if (process.argv[1] === 'aw-skill-eval') assert.throws(() => import.meta.resolve(process.argv[2]), { code: 'ERR_MODULE_NOT_FOUND' });",
      "console.log(import.meta.resolve(process.argv[3] + '/bin'));",
    ].join('\n'), bin, ...PACKAGE_NAMES.slice(0, 2)], { cwd: packageRoot, env });
    const evalRoot = packagePath(prefix, PACKAGE_NAMES[1]);
    const engine = JSON.parse(await fs.readFile(path.join(evalRoot, 'package.json'), 'utf8'));
    assert.equal(engine.version, metadata.version);
    assert.equal(fileURLToPath(probe.stdout.trim()), path.resolve(evalRoot, engine.bin['aw-skill-eval']));
    const imports = PACKAGE_NAMES.slice(index === 0 ? 2 : 1);
    const resolved = await capture(process.execPath, ['--input-type=module', '--eval', "const resolved = []; for (const name of process.argv.slice(1)) { await import(name); resolved.push(import.meta.resolve(name)); } console.log(JSON.stringify(resolved));", ...imports], { cwd: packageRoot, env });
    for (const [i, url] of JSON.parse(resolved.stdout).entries()) assert.ok(fileURLToPath(url).startsWith(`${packagePath(prefix, imports[i])}${path.sep}`));
  }
}

async function checkInstalledImportsAndPaths(root, evalRoot, env) {
  const [core, manifest, evaluator, paths] = await Promise.all([
    candidateImport(root, PACKAGE_NAMES[2]), candidateImport(root, PACKAGE_NAMES[2], 'dist/manifest.js'),
    candidateImport(evalRoot, PACKAGE_NAMES[1]), candidateCliImport(root, 'utils/paths'),
  ]);
  assert.equal(typeof core.validateCatalogSnapshotComplete, 'function');
  assert.equal(typeof manifest.readPluginManifest, 'function');
  assert.equal(typeof evaluator.runProviderProcess, 'function');
  const config = manifest.normalizePluginConfigDefinition({ fields: { value: { type: 'string', validation: { pattern: '\\p{Han}+', maxLength: 20 } } } });
  assert.equal(manifest.validatePluginConfigValue(config.fields.value, '中文', 'value').length, 0);
  assert.equal(paths.resolveCliPackageRoot(), packagePath(root, PACKAGE_NAMES[0]));
  assert.equal(paths.resolveAwHome(env), env.AW_HOME);
  assert.equal(paths.resolveCodexPaths(root, 'user', env).configDir, env.AW_CODEX_HOME);
  assert.equal(paths.resolveClaudePaths(root, 'user', env).configDir, env.AW_CLAUDE_HOME);
}

async function checkTextOnlyPackages(root) {
  async function inspect(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Candidate product contains a symlink.');
      if (entry.isDirectory()) await inspect(target);
      else if (entry.isFile()) {
        const bytes = await fs.readFile(target);
        assert.notEqual(bytes.subarray(0, 2).toString('ascii'), 'MZ', 'CLI products must not contain PE files');
      }
    }
  }
  for (const [index, bin] of bins.entries()) {
    for (const name of [PACKAGE_NAMES[index], PACKAGE_NAMES[2]]) await inspect(packagePath(path.join(root, bin), name));
  }
}

async function checkCatalog(root, bundleRoot, candidate, env, record) {
  const repository = path.join(bundleRoot, 'catalog', 'publication', 'repository');
  const snapshot = path.join(root, 'catalog-snapshot');
  // A published snapshot excludes Git storage. Preserve the saved repository
  // for Git consumption and use the identical worktree bytes for path sources.
  await fs.cp(repository, snapshot, { recursive: true, filter: (source) => source !== path.join(repository, '.git') });
  const [validation, providers, manifests, dependencies, materializer, native, marketplace] = await Promise.all([
    candidateCliImport(root, 'utils/catalog-snapshot'),
    Promise.all([candidateCliImport(root, 'utils/path-catalog-provider'), candidateCliImport(root, 'utils/git-catalog-provider')]),
    candidateCliImport(root, 'utils/manifest'), candidateCliImport(root, 'utils/plugin-dependencies'),
    candidateCliImport(root, 'commands/rebuild-integration'), candidateCliImport(root, 'utils/native-cli'),
    candidateCliImport(root, 'utils/local-marketplace'),
  ]);
  const validated = await validation.validateCatalogSnapshotComplete(snapshot);
  const layout = await candidateCliImport(root, 'utils/bundle-layout');
  await layout.validateBundleLayout(snapshot);
  assert.equal(validated.manifest.catalogVersion, candidate.version);
  assert.equal(validated.manifest.release.state, 'published');
  assert.equal(validated.manifest.release.sourceHead, candidate.candidateHead);
  assert.ok(validated.manifest.entries.length > 0, 'Candidate Catalog must contain plugins.');
  record('catalog-validate');
  const gitSnapshot = path.join(root, 'catalog.git');
  await capture('git', ['clone', '--bare', '--no-hardlinks', repository, gitSnapshot], { env });
  const head = (await capture('git', ['--git-dir', gitSnapshot, 'rev-parse', 'HEAD'], { env })).stdout.trim();
  let sourceIdentity;
  for (const [type, source, provider] of [
    ['path', { path: snapshot }, providers[0].catalogPathProviderInternal],
    ['git', { url: gitSnapshot, refPolicy: { type: 'explicit', ref: head } }, providers[1].catalogGitProviderInternal],
  ]) {
    const resolution = await provider.resolve({ id: `smoke-${type}`, type, primary: true, ...source }, { cliVersion: '99.0.0', freshnessPolicy: 'forceRemote', env });
    try {
      assert.equal(resolution.snapshotDigest, validated.snapshotDigest);
      assert.equal(resolution.manifestDigest, validated.manifestDigest);
      if (type === 'path') sourceIdentity = resolution.sourceIdentity;
    } finally { await resolution.cleanup(); }
    record(`catalog-${type}-consumption`);
  }
  const plugins = (await manifests.resolvePluginsFromCatalog(snapshot)).map((plugin) => ({
    ...plugin, sourceId: 'smoke-path', sourceIdentity, pluginId: `smoke-path/${plugin.manifest.name}`,
  }));
  dependencies.validatePluginMetaDependencyGraph(plugins);
  const ordered = dependencies.orderPluginMetasByDependencies(plugins);
  assert.equal(ordered.length, validated.manifest.entries.length);
  for (const plugin of plugins) {
    const closure = dependencies.resolvePluginMetaDependencyClosure(plugins, [plugin.manifest.name]);
    assert.ok(closure.some((entry) => entry.manifest.name === plugin.manifest.name));
  }
  record('catalog-dependencies');
  const { supportsPlatform } = await candidateCliImport(root, 'utils/platform-support');
  const { readMarketplaceManifestAtPath } = await candidateCliImport(root, 'utils/marketplace');
  const { resolveStaticPlatformResourceRoot } = await candidateCliImport(root, 'utils/component-resources');
  for (const platform of ['codex', 'claude']) {
    const platformManifest = await readMarketplaceManifestAtPath(path.join(snapshot, platform === 'codex' ? '.agents/plugins/marketplace.json' : '.claude-plugin/marketplace.json'));
    const projected = marketplace.projectMarketplaceManifestForPlatform(platformManifest, platform);
    assert.ok(projected.plugins.length > 0);
    assert.deepEqual(projected.plugins.map((plugin) => plugin.name).sort(), plugins.filter((plugin) => supportsPlatform(plugin.manifest, platform)).map((plugin) => plugin.manifest.name).sort());
    let skillCount = 0;
    for (const plugin of plugins.filter((entry) => supportsPlatform(entry.manifest, platform))) {
      const resourceRoot = await resolveStaticPlatformResourceRoot(plugin.rootDir, platform);
      const staticRoot = path.join(resourceRoot, 'skills');
      const staticSkills = await fs.readdir(staticRoot).catch((error) => { if (error.code === 'ENOENT') return []; throw error; });
      const dynamic = (plugin.manifest.artifacts?.targets ?? []).filter((target) => target.platform === platform && target.target === `${platform}.skill` && target.scopes.includes('user'));
      const selections = [...staticSkills.map((skill) => ({ skill, targetId: null })), ...dynamic.map((target) => ({ skill: target.skillKey, targetId: target.id }))];
      if (selections.length === 0) continue;
      const outputRoot = path.join(root, 'materialized', platform, plugin.manifest.name);
      const result = await materializer.materializeReviewNativeSkills({ plugin, platform, scope: 'user', cwd: root, env, outputRoot, skills: selections, allowDisabledNativeSkills: true });
      for (const skill of result.skills) await fs.access(path.join(skill.path, 'SKILL.md'));
      skillCount += result.skills.length;
    }
    assert.ok(skillCount > 0, `${platform} materialization must run at least one Skill`);
    record(`catalog-${platform}-materialize`, { skills: skillCount });
    const calls = [];
    const invocation = platform === 'codex'
      ? native.buildCodexMarketplaceAddInvocation(native.SYSTEM_CODEX_MANAGER, snapshot, root, env)
      : { command: 'claude', args: ['plugin', 'marketplace', 'add', snapshot], cwd: root, env };
    await native.runNativeCliChecked(invocation, async (call) => {
      calls.push(call);
      assert.ok(call.args.includes(snapshot));
      assert.equal(call.env.AW_HOME, env.AW_HOME);
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    assert.equal(calls.length, 1);
    record(`catalog-${platform}-native-projection`, { evidence: 'simulated-external-cli', plugins: projected.plugins.length });
  }
}

export async function probeInstalledCatalogCandidate({ root, bundleRoot, candidate, env, minimumNode = false, platform = process.platform, arch = process.arch }, materialize = checkCatalog, record = () => {}) {
  if (candidate.product !== 'catalog' || minimumNode) return;
  await materialize(root, bundleRoot, candidate, env, record);
}

export async function checkInstalledHelpers(root) {
  for (const [index, bin] of bins.entries()) {
    const prefix = path.join(root, bin);
    const runtime = await candidateImport(prefix, PACKAGE_NAMES[index], index === 0 ? 'dist/process-runtime/windows-job.js' : 'dist/index.js');
    for (const arch of ['x64', 'arm64']) {
      const name = `@lesliechan721/aw-windows-job-win32-${arch}`;
      if (process.platform !== 'win32' || process.arch !== arch) {
        await assert.rejects(fs.access(packagePath(prefix, name)), { code: 'ENOENT' });
        await assert.rejects(runtime.prepareWindowsJobHelper({ platform: 'win32', arch }), {
          code: 'nativePackageUnavailable', message: /Reinstall .*optional dependencies/u,
        });
        continue;
      }
      const helper = await runtime.prepareWindowsJobHelper();
      assert.equal(helper, path.join(packagePath(prefix, name), 'dist/aw-windows-job.exe'));
      const result = await capture(helper, ['--operation'], { cwd: prefix, signal: AbortSignal.timeout(30_000), input: JSON.stringify({ schemaVersion: 1, operation: 'processTable', input: { requiredPids: [process.pid] } }) });
      const response = JSON.parse(result.stdout);
      assert.equal(response.schemaVersion, 1);
      assert.ok(response.result, 'Installed Windows helper must inspect the current process');
    }
  }
}

// Run in a fresh Node process: imported candidate code sees only isolated homes
// and its own installed dependency closure.
export async function probeInstalledCandidate({ root, bundleRoot, candidate, minimumNode = false }) {
  const checks = [];
  const record = (id, detail = {}) => checks.push({ id, passed: true, ...detail });
  try {
    await checkInstalledEntrypoints(root, process.env); record('installed-bins');
    const cliRoot = path.join(root, bins[0]);
    await checkInstalledImportsAndPaths(cliRoot, path.join(root, bins[1]), process.env); record('esm-imports-and-config-paths');
    await checkTextOnlyPackages(root); record('text-only-packages');
    await checkInstalledHelpers(root);
    record(process.platform === 'win32' ? 'installed-windows-helper' : 'platform-package-selection');
    await probeInstalledCatalogCandidate({ root: cliRoot, bundleRoot, candidate, minimumNode, env: process.env }, checkCatalog, record);
  } catch (error) {
    checks.push({ id: 'installed-probe-failure', passed: false, message: error instanceof Error ? error.message : String(error) });
  }
  return checks;
}

function requiredCandidateChecks(options) {
  const required = ['native-host', 'candidate-integrity', 'five-package-closure', 'installed-bins', 'esm-imports-and-config-paths', 'text-only-packages'];
  if (!options.minimumNode && options.product === 'catalog') required.push('catalog-validate', 'catalog-path-consumption', 'catalog-git-consumption', 'catalog-dependencies', 'catalog-codex-materialize', 'catalog-claude-materialize', 'catalog-codex-native-projection', 'catalog-claude-native-projection');
  required.push(options.os === 'win32' ? 'installed-windows-helper' : 'platform-package-selection');
  return required;
}

export function candidateSmokeEnvironment(root, environment = process.env) {
  const env = { ...environment, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), AW_HOME: path.join(root, 'aw-home'), AW_CODEX_HOME: path.join(root, 'codex-home'), CODEX_HOME: path.join(root, 'codex-home'), AW_CLAUDE_HOME: path.join(root, 'claude-home'), CLAUDE_CONFIG_DIR: path.join(root, 'claude-home'), XDG_CONFIG_HOME: path.join(root, 'xdg-config'), XDG_CACHE_HOME: path.join(root, 'xdg-cache'), npm_config_cache: path.join(root, 'npm-cache'), npm_config_userconfig: path.join(root, 'npmrc'), NODE_PATH: '', NODE_OPTIONS: '', GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  // A caller's source-test context cannot replace this installed candidate's
  // dependency closure.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('AW_NATIVE_')) delete env[key];
  }
  return env;
}

export async function installAndProbe(bundleRoot, candidate, root, minimumNode = false) {
  const env = candidateSmokeEnvironment(root);
  for (const directory of [env.HOME, env.AW_HOME, env.AW_CODEX_HOME, env.AW_CLAUDE_HOME]) await fs.mkdir(directory, { recursive: true });
  await installCandidatePackages(bundleRoot, candidate, root, env);
  const probe = { root, bundleRoot, candidate, minimumNode };
  const input = path.join(root, 'probe.json');
  await fs.writeFile(input, JSON.stringify(probe));
  const runtimeEnv = { ...env, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', npm_config_registry: 'http://127.0.0.1:1/' };
  const result = await capture(process.execPath, ['--input-type=module', '--eval', `import fs from 'node:fs/promises'; const { probeInstalledCandidate } = await import(process.argv[1]); console.log(JSON.stringify(await probeInstalledCandidate(JSON.parse(await fs.readFile(process.argv[2], 'utf8')))));`, pathToFileURL(scriptPath).href, input], { cwd: root, env: runtimeEnv });
  return JSON.parse(result.stdout);
}

export async function runCandidateSmoke(options) {
  const report = {
    schemaVersion: 1, kind: 'candidate-smoke', product: options.product,
    platform: process.platform, arch: process.arch, node: process.versions.node,
    mode: options.minimumNode ? 'minimum-node' : 'platform',
    archiveDigest: options.candidateDigest ?? null, candidateDigest: null,
    externalCliQualification: 'not-run', status: 'failed', checks: [],
  };
  let root;
  const record = (id) => report.checks.push({ id, passed: true });
  try {
    assertCandidateHost(options); record('native-host');
    const candidate = await verifyCandidateDirectory(options.bundleRoot, { product: options.product });
    report.candidateDigest = bytesDigest(await fs.readFile(path.join(options.bundleRoot, 'candidate.json')));
    record('candidate-integrity');
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-candidate-smoke-')));
    const checks = await installAndProbe(options.bundleRoot, candidate, root, options.minimumNode === true);
    record('five-package-closure');
    report.checks.push(...checks);
    assertRequiredChecks(report.checks, requiredCandidateChecks(options));
    report.status = 'passed';
  } catch (error) {
    report.checks.push({ id: 'candidate-smoke-failure', passed: false, message: error instanceof Error ? error.message : String(error) });
    for (const id of requiredCandidateChecks(options)) {
      if (!report.checks.some((check) => check.id === id)) report.checks.push({ id, passed: false, code: 'requiredCheckNotCompleted' });
    }
  } finally {
    if (root) await fs.rm(root, { recursive: true, force: true });
  }
  return report;
}

if (isDirectReleaseEntry(import.meta)) {
  try {
    const report = await runCandidateSmoke(parseCandidateSmokeArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.status !== 'passed') process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
