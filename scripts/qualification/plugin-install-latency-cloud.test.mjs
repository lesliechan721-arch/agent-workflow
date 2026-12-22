import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { clients, repoRoot } from './native-platform-runtime.mjs';
import { cloudCatalog } from './plugin-install-latency-catalog.mjs';
import { prepareAcquiredClients, receiptEvidence } from './plugin-install-latency-cloud.mjs';
import { verifySample } from './plugin-install-latency-matrix.mjs';
import {
  inferNativeAgentFromInvocation,
  isWindowsPowerShellProcess,
  summarizeLatencyBreakdown,
} from './plugin-install-latency-observation.mjs';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./plugin-install-latency-cloud.mjs', import.meta.url));
const cloud = (...args) => exec(process.execPath, [script, ...args]);

test('requires a baseline and rejects unknown scenarios before acquiring clients', async () => {
  await assert.rejects(cloud('out', '--plan-only'), /--baseline-build-root/);
  await assert.rejects(cloud('out', '--plan-only', '--baseline-build-root', '.', '--scenario', 'query'), /Unsupported scenario/);
});

// Keep native discovery, the real renderer, cache reads and ownership checks in the sample.
async function installFixtureClaude(bin, { omitReadFromFolder = false } = {}) {
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.CLAUDE_CONFIG_DIR;
const read = (name, fallback = {}) => fs.existsSync(name) ? JSON.parse(fs.readFileSync(name, 'utf8')) : fallback;
const write = (name, value) => fs.writeFileSync(name, JSON.stringify(value));
const dir = path.join(home, 'plugins');
fs.mkdirSync(dir, { recursive: true });
const markets = path.join(dir, 'known_marketplaces.json');
const registry = path.join(dir, 'installed_plugins.json');
const settings = path.join(home, 'settings.json');
const known = read(markets);
const plugins = read(registry).plugins ?? {};
const enabledPlugins = read(settings).enabledPlugins ?? {};
const [, action, id, location] = process.argv.slice(process.argv.indexOf('plugin'));
if (process.argv.includes('--version')) console.log('${clients.claude.version} (Claude Code)');
else if (action === 'marketplace' && id === 'list') {
  console.log(JSON.stringify(Object.entries(known).map(([name, row]) => ({ name, ...row.source, installLocation: row.installLocation }))));
} else if (action === 'marketplace' && id === 'add') {
  const { marketplaceName } = read(path.join(location, 'config.json'));
  write(markets, { [marketplaceName]: { source: { source: 'directory', path: location }, installLocation: location } });
} else if (action === 'list') {
  console.log(JSON.stringify(Object.entries(plugins).flatMap(([id, rows]) => rows.map(row => ({ ...row, id, enabled: enabledPlugins[id] })))));
} else if (['install', 'update', 'uninstall', 'enable', 'disable'].includes(action)) {
  const [name, market] = id.split('@');
  if (action === 'uninstall') delete plugins[id];
  if (action === 'install' || action === 'update') {
    const source = path.join(known[market].installLocation, 'plugins', name);
    const { version } = read(path.join(source, '.claude-plugin', 'plugin.json'));
    const installPath = path.join(dir, 'cache', market, name, version);
    const existing = plugins[id]?.[0];
    // Real Claude CLI (2.1.317+) loads local directory-marketplace plugins in place
    // from readFromFolder and treats same-version update as up_to_date without recopying cache.
    if (${omitReadFromFolder ? 'true' : "action === 'install' || !existing || existing.version !== version"}) {
      fs.cpSync(source, installPath, { recursive: true });
    }
    plugins[id] = [{ scope: 'user', version, installPath${omitReadFromFolder ? '' : ', readFromFolder: source'} }];
  }
  write(registry, { version: 2, plugins });
  write(settings, { ...read(settings), enabledPlugins: { ...enabledPlugins, [id]: !['disable', 'uninstall'].includes(action) } });
} else process.exit(1);
`;
  if (process.platform === 'win32') {
    const { renderNpmCmdShim } = await import('../../packages/cli/dist/src/utils/windows-npm-shim.js');
    const name = '@anthropic-ai/claude-code';
    const pkg = path.join(bin, 'node_modules', name);
    await fs.mkdir(pkg, { recursive: true });
    await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name, version: clients.claude.version, bin: { claude: 'cli.js' } }));
    await fs.writeFile(path.join(pkg, 'cli.js'), script);
    await fs.writeFile(path.join(bin, 'claude.cmd'), renderNpmCmdShim('node_modules\\@anthropic-ai\\claude-code\\cli.js'));
  } else await fs.writeFile(path.join(bin, 'claude'), script, { mode: 0o755 });
}

async function materializeCurrentStagingCatalog(target) {
  const source = path.join(repoRoot, 'packages/cli/plugins-dist');
  const manifest = await fs.readFile(path.join(source, 'catalog-manifest.json'));
  const manifestDigest = `sha256:${createHash('sha256').update(manifest).digest('hex')}`;
  const workspace = JSON.parse(await fs.readFile(path.join(repoRoot, '.aw-workspace.json'), 'utf8'));
  const { validateCatalogSnapshotComplete } = await import('../../packages/cli/dist/src/utils/catalog-snapshot.js');
  await fs.mkdir(target, { mode: 0o700 });
  for (const name of await fs.readdir(source)) {
    await fs.cp(path.join(source, name), path.join(target, name), { recursive: true, errorOnExist: true, force: false });
  }
  const marker = { schemaVersion: 1, kind: 'catalog', workspaceIdentity: workspace.workspaceIdentity, sourceIdentity: manifestDigest };
  await fs.writeFile(path.join(target, '.aw-generated.json'), `${JSON.stringify(marker, null, 2)}\n`, { flag: 'wx' });
  const { snapshotDigest } = await validateCatalogSnapshotComplete(target);
  return { manifestDigest, activeDigest: snapshotDigest };
}

test('frozen Catalog helper binds its pinned Git tree and fails closed on digest drift', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-frozen-contract-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const catalogScript = path.join(repoRoot, 'scripts/qualification/plugin-install-latency-catalog.mjs');
  const hasPinnedCommit = await exec('git', ['cat-file', '-e', `${cloudCatalog.sourceRevision}^{commit}`], { cwd: repoRoot })
    .then(() => true, () => false);
  if (hasPinnedCommit) {
    const { stdout } = await exec('git', ['rev-parse', `${cloudCatalog.sourceRevision}^{tree}`], { cwd: repoRoot });
    assert.equal(stdout.trim(), cloudCatalog.sourceTree);
  }
  const mismatchedBuild = path.join(root, 'mismatched-build');
  await fs.mkdir(path.join(mismatchedBuild, 'packages/cli/plugins-dist'), { recursive: true });
  await fs.writeFile(path.join(mismatchedBuild, 'packages/cli/plugins-dist/catalog-manifest.json'), '{"altered":true}\n');
  const rejectedCatalog = path.join(root, 'rejected-catalog');
  await assert.rejects(exec(process.execPath, [catalogScript, mismatchedBuild, rejectedCatalog]),
    /Frozen Catalog manifest digest mismatch/);
  await assert.rejects(fs.access(rejectedCatalog));

  const currentManifest = await fs.readFile(path.join(repoRoot, 'packages/cli/plugins-dist/catalog-manifest.json'));
  const currentDigest = `sha256:${createHash('sha256').update(currentManifest).digest('hex')}`;
  if (currentDigest === cloudCatalog.manifestDigest) {
    const catalog = path.join(root, 'verified-frozen');
    const { stdout } = await exec(process.execPath, [catalogScript, repoRoot, catalog]);
    assert.deepEqual(JSON.parse(stdout), { ...cloudCatalog, catalog });
  }
});

test('current staging Catalog supports all paired bundles and a real budgetProfile application', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-staging-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const catalog = path.join(root, 'catalog');
  const { activeDigest } = await materializeCurrentStagingCatalog(catalog);
  const { readPluginManifest } = await import('../../packages/cli/dist/src/utils/manifest.js');
  for (const name of ['human-content', 'frontend-design', 'browser-use', 'agent-subagent']) {
    const plugin = await readPluginManifest(path.join(catalog, 'plugins', name), { mode: 'bundle' });
    assert.equal(plugin.manifest.name, name);
  }
  const output = path.join(root, 'config.json');
  await installFixtureClaude(root);
  const gitName = process.platform === 'win32' ? 'git.exe' : 'git';
  const paths = process.env.PATH.split(path.delimiter).filter(path.isAbsolute);
  const gitBin = (await Promise.all(paths.map(async (dir) =>
    fs.access(path.join(dir, gitName)).then(() => dir, () => null)))).find(Boolean);
  assert.ok(gitBin);
  const env = { ...process.env, PATH: [root, path.dirname(process.execPath), gitBin, ...(process.platform === 'win32'
    ? [path.join(process.env.SystemRoot, 'System32')] : ['/bin', '/usr/bin'])].join(path.delimiter) };
  const scenario = { scenario: 'config-apply', targets: ['claude'], plugins: ['agent-subagent'], declarations: 'empty', entry: 'cli' };
  await exec(process.execPath, [path.join(repoRoot, 'scripts/qualification/plugin-install-latency.mjs'),
    '--build-root', repoRoot, '--catalog', catalog, '--expected-active-digest', activeDigest, '--output', output,
    '--target', 'claude', '--plugin', 'agent-subagent', '--scenario', 'config-apply', '--declarations', 'empty'], { env });
  const report = JSON.parse(await fs.readFile(output, 'utf8'));
  const context = { scenario, caseName: 'config-apply', host: report.host,
    arm: { revision: report.buildRevision, artifactDigest: report.buildArtifactDigest, readCap: 4, writeCap: 2, nativeHostWriteCap: 4 },
    plan: { mode: 'paired', activeDigest, clientVersions: { claude: clients.claude.version } } };
  const { issues, metrics } = verifySample(report, context);
  assert.deepEqual(issues, [], JSON.stringify({ issues, clients: report.measuredClients }));
  assert.equal(report.completeReceipt.data.effective.values.budgetProfile, 'quality');
  assert.ok(metrics.operationBreakdown.versionProbes.count > 0);
  assert.ok(metrics.operationBreakdown.listQueries.count > 0);
  assert.ok(metrics.operationBreakdown.nativeWrites.count > 0);
  assert.equal(typeof metrics.operationBreakdown.windowsPowerShellStarts, 'number');
  assert.equal(typeof metrics.operationBreakdown.writeConcurrencyWaitMs, 'number');
  assert.ok(metrics.operationBreakdownByTarget.claude.versionProbes.count > 0);
  assert.ok(Object.keys(metrics.stageBreakdown).length > 0);
  const [skill] = report.skillOutputs.outputs;
  assert.ok(skill.path.startsWith('aw/platforms/claude/'), `expected readFromFolder path, got ${skill.path}`);
  assert.notEqual(skill.files['SKILL.md'], report.beforeProfiles[skill.path]);
  skill.files['SKILL.md'] = report.beforeProfiles[skill.path];
  assert.deepEqual(verifySample(report, context).issues, ['official/agent-subagent:claude rendered budget profile did not change']);

  // Also verify fallback to installPath (`claude/plugins/cache/...`) when readFromFolder is omitted.
  const fallbackBin = path.join(root, 'fallback-bin');
  await fs.mkdir(fallbackBin, { recursive: true });
  await installFixtureClaude(fallbackBin, { omitReadFromFolder: true });
  const fallbackEnv = { ...env, PATH: [fallbackBin, ...env.PATH.split(path.delimiter).slice(1)].join(path.delimiter) };
  const fallbackOut = path.join(root, 'config-fallback.json');
  await exec(process.execPath, [path.join(repoRoot, 'scripts/qualification/plugin-install-latency.mjs'),
    '--build-root', repoRoot, '--catalog', catalog, '--expected-active-digest', activeDigest, '--output', fallbackOut,
    '--target', 'claude', '--plugin', 'agent-subagent', '--scenario', 'config-apply', '--declarations', 'empty'], { env: fallbackEnv });
  const fallbackReport = JSON.parse(await fs.readFile(fallbackOut, 'utf8'));
  const fallbackVerify = verifySample(fallbackReport, { ...context, host: fallbackReport.host });
  assert.deepEqual(fallbackVerify.issues, [], JSON.stringify(fallbackVerify.issues));
  assert.ok(fallbackReport.skillOutputs.outputs[0].path.startsWith('claude/plugins/cache/'));
});

test('default batch plugins stay a closed pure-static set across install and sync-noop', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-batch-static-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const candidate = path.join(root, 'head');
  const baseline = path.join(root, 'base');
  for (const [checkout, marker] of [[candidate, '1'], [baseline, '2']]) {
    await exec('git', ['clone', '--quiet', '--no-checkout', '--shared', repoRoot, checkout]);
    for (const name of ['cli', 'plugin-core', 'agent-skill-eval']) {
      const dir = path.join(checkout, 'packages', name);
      await fs.mkdir(path.join(dir, 'dist/src'), { recursive: true });
      await fs.writeFile(path.join(dir, 'package.json'), '{}');
      await fs.writeFile(path.join(dir, 'dist/src/index.js'), `export default ${marker};`);
    }
    for (const resource of ['packages/cli/authoring/assets', 'packages/plugin-core/schemas']) {
      await fs.mkdir(path.join(checkout, resource), { recursive: true });
    }
  }
  const planOut = path.join(root, 'plan');
  await cloud(planOut, '--plan-only', '--baseline-build-root', baseline, '--build-root', candidate);
  const { caseDetails } = JSON.parse(await fs.readFile(path.join(planOut, 'plan.json'), 'utf8'));
  const batchPlugins = caseDetails.batch.plugins;
  assert.equal(batchPlugins.length, 3);
  assert.deepEqual(caseDetails['sync-noop'].plugins, batchPlugins);

  const catalog = path.join(root, 'catalog');
  const { activeDigest } = await materializeCurrentStagingCatalog(catalog);
  await installFixtureClaude(root);
  const gitName = process.platform === 'win32' ? 'git.exe' : 'git';
  const paths = process.env.PATH.split(path.delimiter).filter(path.isAbsolute);
  const gitBin = (await Promise.all(paths.map(async (dir) =>
    fs.access(path.join(dir, gitName)).then(() => dir, () => null)))).find(Boolean);
  assert.ok(gitBin);
  const env = { ...process.env, PATH: [root, path.dirname(process.execPath), gitBin, ...(process.platform === 'win32'
    ? [path.join(process.env.SystemRoot, 'System32')] : ['/bin', '/usr/bin'])].join(path.delimiter) };

  for (const [caseName, scenarioName] of [['batch', 'install'], ['sync-noop', 'sync-noop']]) {
    const output = path.join(root, `${caseName}.json`);
    await exec(process.execPath, [path.join(repoRoot, 'scripts/qualification/plugin-install-latency.mjs'),
      '--build-root', repoRoot, '--catalog', catalog, '--expected-active-digest', activeDigest, '--output', output,
      '--target', 'claude', '--target', 'generic',
      ...batchPlugins.flatMap((plugin) => ['--plugin', plugin]),
      '--scenario', scenarioName, '--declarations', 'empty'], { env });
    const report = JSON.parse(await fs.readFile(output, 'utf8'));
    const scenario = { scenario: scenarioName, targets: ['claude', 'generic'], plugins: batchPlugins, declarations: 'empty', entry: 'cli' };
    const context = { scenario, caseName, host: report.host,
      arm: { revision: report.buildRevision, artifactDigest: report.buildArtifactDigest, readCap: 4, writeCap: 2, nativeHostWriteCap: 4 },
      plan: { mode: 'paired', activeDigest, clientVersions: { claude: clients.claude.version } } };
    const { issues, metrics } = verifySample(report, context);
    assert.deepEqual(issues, [], `${caseName}: ${JSON.stringify(issues)}`);
    if (scenarioName === 'sync-noop') {
      assert.equal(metrics.stageBreakdown['target.build']?.count ?? 0, 0);
    }
  }
});

test('dynamic-sync-noop verifies dynamic + fragment plugins and desensitized telemetry breakdown', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-dyn-noop-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const catalog = path.join(root, 'catalog');
  const { activeDigest } = await materializeCurrentStagingCatalog(catalog);
  const output = path.join(root, 'dynamic-sync-noop.json');
  await installFixtureClaude(root);
  const gitName = process.platform === 'win32' ? 'git.exe' : 'git';
  const paths = process.env.PATH.split(path.delimiter).filter(path.isAbsolute);
  const gitBin = (await Promise.all(paths.map(async (dir) =>
    fs.access(path.join(dir, gitName)).then(() => dir, () => null)))).find(Boolean);
  assert.ok(gitBin);
  const env = { ...process.env, PATH: [root, path.dirname(process.execPath), gitBin, ...(process.platform === 'win32'
    ? [path.join(process.env.SystemRoot, 'System32')] : ['/bin', '/usr/bin'])].join(path.delimiter) };
  const scenario = {
    scenario: 'dynamic-sync-noop',
    targets: ['claude', 'generic'],
    plugins: ['agent-subagent', 'agent-advisor'],
    declarations: 'empty',
    entry: 'cli',
  };
  await exec(process.execPath, [path.join(repoRoot, 'scripts/qualification/plugin-install-latency.mjs'),
    '--build-root', repoRoot, '--catalog', catalog, '--expected-active-digest', activeDigest, '--output', output,
    '--target', 'claude', '--target', 'generic',
    '--plugin', 'agent-subagent', '--plugin', 'agent-advisor',
    '--scenario', 'dynamic-sync-noop', '--declarations', 'empty'], { env });
  const report = JSON.parse(await fs.readFile(output, 'utf8'));
  const context = { scenario, caseName: 'dynamic-sync-noop', host: report.host,
    arm: { revision: report.buildRevision, artifactDigest: report.buildArtifactDigest, readCap: 4, writeCap: 2, nativeHostWriteCap: 4 },
    plan: { mode: 'paired', activeDigest, clientVersions: { claude: clients.claude.version } } };
  const { issues, metrics } = verifySample(report, context);
  assert.deepEqual(issues, [], JSON.stringify({ issues, clients: report.measuredClients }));
  assert.equal(report.completeReceipt.data.changes.outputs, 'none');
  assert.equal(metrics.stageBreakdown['target.build']?.count ?? 0, 0);
  assert.equal(metrics.stageBreakdown['recovery.native.render']?.count ?? 0, 0);
  const advisorFixture = report.skillOutputs.fixtures.find((item) => item.skill === 'consult-advisor');
  const advisorOutput = report.skillOutputs.outputs.find((item) => item.skill === 'consult-advisor' && item.path.startsWith('aw/platforms/claude/'));
  assert.ok(advisorFixture && advisorOutput);
  assert.notEqual(advisorOutput.files['SKILL.md'], advisorFixture.files['SKILL.md']);
  assert.deepEqual(advisorOutput.files, report.beforeSkillDigests[advisorOutput.path]);
  // Desensitized telemetry must never contain raw sandbox paths or CLI flags.
  const serializedTelemetry = JSON.stringify({
    operationBreakdown: metrics.operationBreakdown,
    operationBreakdownByTarget: metrics.operationBreakdownByTarget,
    stageBreakdown: metrics.stageBreakdown,
  });
  assert.doesNotMatch(serializedTelemetry, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')));
  assert.doesNotMatch(serializedTelemetry, /--value-json|CLAUDE_CONFIG_DIR/u);
  // Fail closed when rendered dynamic output drifts across sync.
  const original = report.beforeSkillDigests[advisorOutput.path]['SKILL.md'];
  report.beforeSkillDigests[advisorOutput.path]['SKILL.md'] = '0'.repeat(64);
  assert.ok(verifySample(report, context).issues.some((msg) => msg.includes('rendered output changed during dynamic-sync-noop')));
  report.beforeSkillDigests[advisorOutput.path]['SKILL.md'] = original;

  // Per-arm scheduling caps: baseline without nativeHostWriteCap rejects candidate's nativeHostWrites,
  // and candidate arm rejects missing or mismatched nativeHostWrites.
  const baselineArmContext = {
    ...context,
    arm: { revision: report.buildRevision, artifactDigest: report.buildArtifactDigest, readCap: 4, writeCap: 2 },
  };
  assert.ok(verifySample(report, baselineArmContext).issues.includes('Effective scheduling limits differed'));
  const legacyBaselineReport = {
    ...report,
    effectiveInstallConcurrency: {
      reads: report.effectiveInstallConcurrency.reads,
      writes: report.effectiveInstallConcurrency.writes,
    },
  };
  assert.deepEqual(verifySample(legacyBaselineReport, baselineArmContext).issues, []);
  assert.ok(verifySample(legacyBaselineReport, context).issues.includes('Effective scheduling limits differed'));
});

test('prepareAcquiredClients verifies and warms each acquired client with --version before preflight', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-verify-client-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const marker = path.join(root, 'version-probed.txt');
  const goodScript = path.join(root, 'good-claude.cjs');
  await fs.writeFile(goodScript, `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' '));
console.log('${clients.claude.version} (Claude Code)');
`);
  const phases = [];
  const { acquisitions } = await prepareAcquiredClients(
    ['claude'],
    { claude: clients.claude.version },
    path.join(root, 'scratch-good'),
    {
      onPhase: (phase) => phases.push(phase),
      acquire: async () => ({
        launcher: { executable: process.execPath, prefix: [goodScript] },
        binDirectory: root,
        acquisition: { package: clients.claude.package, version: clients.claude.version },
      }),
    },
  );
  assert.equal(await fs.readFile(marker, 'utf8'), '--version');
  assert.deepEqual(phases, ['acquire-claude', 'verify-claude']);
  assert.equal(acquisitions.claude.versionCheck?.version, clients.claude.version);
  assert.equal(typeof acquisitions.claude.versionCheck?.elapsedMs, 'number');
  assert.ok(acquisitions.claude.versionCheck.elapsedMs >= 0);
  assert.equal(JSON.stringify(acquisitions.claude.versionCheck).includes(root), false);

  const wrongScript = path.join(root, 'wrong-claude.cjs');
  await fs.writeFile(wrongScript, `console.log('1.0.0 (Claude Code)');\n`);
  await assert.rejects(
    prepareAcquiredClients(['claude'], { claude: clients.claude.version }, path.join(root, 'scratch-wrong'), {
      acquire: async () => ({
        launcher: { executable: process.execPath, prefix: [wrongScript] },
        binDirectory: root,
        acquisition: { package: clients.claude.package, version: clients.claude.version },
      }),
    }),
    /acquired-client-version-mismatch/,
  );

  const failingScript = path.join(root, 'fail-claude.cjs');
  await fs.writeFile(failingScript, 'process.exit(2);\n');
  await assert.rejects(
    prepareAcquiredClients(['claude'], { claude: clients.claude.version }, path.join(root, 'scratch-fail'), {
      acquire: async () => ({
        launcher: { executable: process.execPath, prefix: [failingScript] },
        binDirectory: root,
        acquisition: { package: clients.claude.package, version: clients.claude.version },
      }),
    }),
    /command-failed/,
  );

  const hangingScript = path.join(root, 'hang-claude.cjs');
  await fs.writeFile(hangingScript, 'setTimeout(() => {}, 30000);\n');
  await assert.rejects(
    prepareAcquiredClients(['claude'], { claude: clients.claude.version }, path.join(root, 'scratch-hang'), {
      verifyTimeoutMs: 250,
      acquire: async () => ({
        launcher: { executable: process.execPath, prefix: [hangingScript] },
        binDirectory: root,
        acquisition: { package: clients.claude.package, version: clients.claude.version },
      }),
    }),
    /command-timeout/,
  );
});

test('receiptEvidence preserves desensitized v2 CLI diagnostic codes on failure', () => {
  const projected = receiptEvidence({
    ok: false,
    diagnostics: [
      { code: 'nativeCliTimeout', message: '/private/runner/claude.exe timed out' },
      { code: 'unsafe/path:leak', message: 'should be dropped' },
    ],
    targets: [],
  });
  assert.deepEqual(projected.diagnostics, ['nativeCliTimeout']);
  assert.equal(JSON.stringify(projected).includes('/private/runner'), false);
});

test('summarizeLatencyBreakdown aggregates Windows PowerShell starts, npm shims, failures, target.build, and sanitizes keys', async () => {
  const { installationInvocation } = await import('../../packages/cli/dist/src/platforms/discovery.js');
  const jsShimInvocation = await installationInvocation({
    id: JSON.stringify(['claude', 'cli', '/tmp/fake/cli.js', '/tmp/claude']),
    product: 'cli',
    version: '2.1.12',
    availability: 'available',
    reasonCodes: [],
    entry: { kind: 'cli', executable: '/tmp/fake/cli.js', configRoot: '/tmp/claude' },
  }, { cwd: repoRoot, env: process.env }, ['--version']);
  assert.equal(jsShimInvocation.agentKind, 'claude');
  assert.equal(inferNativeAgentFromInvocation(jsShimInvocation), 'claude');
  assert.equal(inferNativeAgentFromInvocation({
    command: 'C:\\Program Files\\nodejs\\node.exe',
    args: ['C:\\Users\\runner\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js', '--version'],
  }), 'claude');
  assert.equal(inferNativeAgentFromInvocation({
    command: 'C:\\Program Files\\nodejs\\node.exe',
    args: ['C:\\Users\\runner\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js', '--version'],
  }), 'pi');
  assert.equal(isWindowsPowerShellProcess({
    label: 'aw-windows-job.exe',
    systemRole: 'windows-job-helper',
    nativeLabel: 'powershell.exe',
  }), true);

  const summary = summarizeLatencyBreakdown({
    scenario: 'install',
    measuredTargets: ['claude', 'codex', 'pi', 'generic'],
    measuredClients: { claude: [{ executable: '/tmp/secret-user/claude' }], codex: [{ executable: 'C:\\secret\\codex.exe' }] },
    writeConcurrencyWaitMs: 42.346,
    writeConcurrencyWaitByPlatform: { codex: 30.123, '/private/leak': 12.222 },
    stages: {
      review: {
        processes: [
          { label: 'powershell.exe', systemRole: 'windows-powershell', startedMs: 10, finishedMs: 90 },
          { label: 'aw-windows-job.exe', systemRole: 'windows-job-helper', nativeLabel: 'powershell.exe', startedMs: 91, finishedMs: 99 },
          { label: 'node.exe --version', nativeLabel: 'node.exe --version', nativeAgent: 'claude', startedMs: 100, finishedMs: 145.5 },
          { label: 'node.exe --version', nativeLabel: 'node.exe --version', nativeAgent: 'pi', startedMs: 146, finishedMs: 150 },
          { label: 'codex plugin list', nativeLabel: 'codex plugin list', nativeAgent: 'codex', startedMs: 150, finishedMs: 210.25 },
        ],
      },
      execute: {
        processes: [
          { label: 'codex plugin add', nativeLabel: 'codex plugin add', nativeAgent: 'codex', startedMs: 300, finishedMs: 480 },
        ],
      },
    },
    recoveryStages: [
      { name: 'recovery.plan', event: 'start' },
      { name: 'recovery.plan', event: 'success', durationMs: 120.4 },
      { name: 'target.build', event: 'success', durationMs: 14.2 },
      { name: 'recovery.status', event: 'failure', durationMs: 85.1 },
      { name: '/unsafe/path', event: 'success', durationMs: 999 },
    ],
  });
  assert.deepEqual(summary.operationBreakdown, {
    versionProbes: { count: 2, totalMs: 49.5 },
    listQueries: { count: 1, totalMs: 60.25 },
    nativeWrites: { count: 1, totalMs: 180 },
    windowsPowerShellStarts: 2,
    writeConcurrencyWaitMs: 42.35,
  });
  assert.deepEqual(summary.operationBreakdownByTarget.claude.versionProbes, { count: 1, totalMs: 45.5 });
  assert.deepEqual(summary.operationBreakdownByTarget.pi.versionProbes, { count: 1, totalMs: 4 });
  assert.deepEqual(summary.operationBreakdownByTarget.codex, {
    versionProbes: { count: 0, totalMs: 0 },
    listQueries: { count: 1, totalMs: 60.25 },
    nativeWrites: { count: 1, totalMs: 180 },
    writeConcurrencyWaitMs: 30.12,
  });
  assert.deepEqual(summary.stageBreakdown, {
    'recovery.plan': { count: 1, totalMs: 120.4 },
    'target.build': { count: 1, totalMs: 14.2 },
    'recovery.status': { count: 1, totalMs: 85.1 },
  });
  assert.equal(Object.hasOwn(summary.writeConcurrencyWaitByPlatform, '/private/leak'), false);
  assert.equal(JSON.stringify(summary).includes('secret'), false);
});

test('offline paired plan accepts nested independent checkouts and never rewrites builds', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-paired-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const candidate = path.join(root, 'head');
  const baseline = path.join(candidate, 'baseline');
  const entry = 'packages/cli/dist/src/index.js';
  for (const checkout of [candidate, baseline]) {
    await exec('git', ['clone', '--quiet', '--no-checkout', '--shared', repoRoot, checkout]);
    for (const name of ['cli', 'plugin-core', 'agent-skill-eval']) {
      const dir = path.join(checkout, 'packages', name);
      await fs.mkdir(path.join(dir, 'dist/src'), { recursive: true });
      await fs.writeFile(path.join(dir, 'package.json'), '{}');
      await fs.writeFile(path.join(dir, 'dist/src/index.js'), 'export default 1;');
    }
    for (const resource of ['packages/cli/authoring/assets', 'packages/plugin-core/schemas']) {
      await fs.mkdir(path.join(checkout, resource), { recursive: true });
    }
  }
  const plan = async (id, ...args) => {
    const output = path.join(root, id);
    await cloud(output, '--plan-only', '--baseline-build-root', baseline, '--build-root', candidate, ...args);
    return JSON.parse(await fs.readFile(path.join(output, 'plan.json'), 'utf8'));
  };
  await assert.rejects(plan('identical'), /identical-build/);
  await fs.writeFile(path.join(candidate, entry), 'export default 2;');
  const { plan: { arms, activeDigest }, schedule, caseDetails } = await plan('first');
  assert.equal(activeDigest, cloudCatalog.activeDigest);
  assert.deepEqual(Object.keys(arms), ['baseline', 'candidate']);
  assert.notEqual(arms.baseline.artifactDigest, arms.candidate.artifactDigest);
  assert.equal(arms.baseline.buildRoot, undefined);
  assert.deepEqual(caseDetails.batch.targets, ['claude', 'pi', 'codex', 'generic']);
  assert.equal(caseDetails.batch.plugins.length, 3);
  assert.deepEqual(caseDetails['config-apply'].plugins, ['agent-subagent']);
  assert.deepEqual(caseDetails['sync-noop'].plugins, caseDetails.batch.plugins);
  assert.equal(schedule.length, 30);
  for (const caseName of ['batch', 'config-apply', 'sync-noop']) {
    for (let round = 1; round <= 5; round++) {
      const pair = schedule.filter(step => step.caseName === caseName && step.round === round);
      assert.deepEqual(pair.map(step => step.name), round % 2 ? ['baseline', 'candidate'] : ['candidate', 'baseline']);
    }
  }
  await fs.writeFile(path.join(candidate, entry), 'export default 3;');
  const second = await plan('second', '--scenario', 'install');
  assert.equal(second.schedule.length, 10);
  assert.deepEqual(second.plan.arms.baseline, arms.baseline);
  assert.notEqual(second.plan.arms.candidate.artifactDigest, arms.candidate.artifactDigest);
  assert.equal(await fs.readFile(path.join(candidate, entry), 'utf8'), 'export default 3;');
  const dynamicPlan = await plan('dynamic-opencode', '--scenario', 'dynamic-sync-noop', '--include-opencode');
  assert.equal(dynamicPlan.schedule.length, 10);
  assert.deepEqual(dynamicPlan.caseDetails['dynamic-sync-noop'].plugins, ['agent-subagent', 'agent-advisor']);
  assert.deepEqual(dynamicPlan.caseDetails['dynamic-sync-noop'].targets, ['claude', 'pi', 'codex', 'opencode', 'generic']);
  assert.equal(dynamicPlan.plan.clientVersions.opencode, clients.opencode.version);
  await t.test('rejects a nested build borrowing the enclosing Git checkout', async () => {
    const nested = path.join(candidate, 'copied-build');
    await fs.cp(path.join(baseline, 'packages'), path.join(nested, 'packages'), { recursive: true });
    await assert.rejects(cloud(path.join(root, 'nested'), '--plan-only',
      '--baseline-build-root', nested, '--build-root', candidate), /not-a-git-checkout-root/);
  });
  await t.test('rejects identical build roots', async () => {
    await assert.rejects(cloud(path.join(root, 'same'), '--plan-only',
      '--baseline-build-root', candidate, '--build-root', candidate), /identical-build-roots/);
  });
});
