import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { computeTreeDigest } from '../build/build-cache.mjs';
import { acquireClient, assertCommand, execute, fixedClientVersion, prepareEnvironment, processManagementInfo, repoRoot } from './native-platform-runtime.mjs';
import { versionFrom } from './native-platforms.mjs';
import { cloudCatalog as frozenCatalog } from './plugin-install-latency-catalog.mjs';
import { deploymentEvidence, verifySample } from './plugin-install-latency-matrix.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const exec = promisify(execFile);
const packages = ['agent-skill-eval', 'cli', 'plugin-core'];
const buildArtifactRoots = packages.flatMap((name) => [`packages/${name}/dist`, `packages/${name}/package.json`]);
const runtimeResources = ['packages/plugin-core/schemas', 'packages/cli/authoring/assets'];
const nativeClients = ['codex', 'pi', 'claude'];
const defaultScenarios = ['install', 'config-apply', 'sync-noop'];
const ACQUIRED_CLIENT_VERSION_TIMEOUT_MS = 60_000;
function buildScenarios(includeOpenCode) {
  const batchTargets = includeOpenCode
    ? ['claude', 'pi', 'codex', 'opencode', 'generic']
    : ['claude', 'pi', 'codex', 'generic'];
  const batch = {
    targets: batchTargets,
    plugins: ['human-content', 'frontend-design', 'browser-use'],
    declarations: 'empty', entry: 'cli',
  };
  return {
    batch,
    scenarios: {
      install: batch,
      'config-apply': { ...batch, plugins: ['agent-subagent'], targets: ['claude', 'codex'], scenario: 'config-apply' },
      'sync-noop': { ...batch, scenario: 'sync-noop' },
      'dynamic-sync-noop': { ...batch, plugins: ['agent-subagent', 'agent-advisor'], scenario: 'dynamic-sync-noop' },
    },
  };
}
const hash = (value) => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const writeJson = (file, value) => fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });

async function readArmConcurrencyCaps(buildRoot) {
  const concurrencyModule = path.join(buildRoot, 'packages/cli/dist/src/recovery/install-concurrency.js');
  try {
    await fs.access(concurrencyModule);
  } catch {
    return { readCap: 4, writeCap: 2 };
  }
  const loaded = await import(`${pathToFileURL(concurrencyModule).href}?arm=${encodeURIComponent(buildRoot)}`);
  const caps = loaded.INSTALL_CONCURRENCY_CAPS;
  if (caps && typeof caps === 'object') {
    return {
      readCap: caps.reads,
      writeCap: caps.writes,
      ...(caps.nativeHostWrites !== undefined ? { nativeHostWriteCap: caps.nativeHostWrites } : {}),
    };
  }
  return { readCap: 4, writeCap: 2 };
}

async function readArm(directory) {
  const buildRoot = await fs.realpath(directory);
  const gitEntry = await fs.lstat(path.join(buildRoot, '.git')).catch(() => null);
  if (!gitEntry?.isDirectory() && !gitEntry?.isFile()) throw new Error('not-a-git-checkout-root');
  const { stdout } = await exec('git', ['rev-parse', '--show-toplevel', 'HEAD', 'HEAD^{tree}'], { cwd: buildRoot });
  const [topLevel, revision, sourceTree] = stdout.trimEnd().split(/\r?\n/u);
  if (await fs.realpath(topLevel) !== buildRoot) throw new Error('not-a-git-checkout-root');
  for (const relative of [...buildArtifactRoots, ...runtimeResources, 'packages/cli/dist/src/index.js']) {
    await fs.access(path.join(buildRoot, relative));
  }
  const caps = await readArmConcurrencyCaps(buildRoot);
  return { buildRoot, revision, sourceTree, ...caps,
    runtimeResourcesDigest: `sha256:${await computeTreeDigest(buildRoot, runtimeResources)}`,
    artifactDigest: `sha256:${await computeTreeDigest(buildRoot, buildArtifactRoots)}` };
}

async function runPrivate(script, args, log, env = process.env) {
  const output = await fs.open(log, 'wx', 0o600);
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(here, script), ...args], {
        env, cwd: repoRoot, stdio: ['ignore', output.fd, output.fd], windowsHide: true,
      });
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
  } finally {
    await output.close();
  }
}

function diagnostics(rows) {
  return (rows ?? []).map(({ code }) => code).filter((code) => typeof code === 'string' && /^[\w-]{1,64}$/u.test(code));
}

export function receiptEvidence(receipt) {
  if (!receipt) return null;
  return {
    ok: receipt.ok, errors: diagnostics(receipt.errors), blockers: diagnostics(receipt.blockers),
    diagnostics: diagnostics(receipt.diagnostics),
    targets: receipt.targets.map(({ pluginId, agent, scope, execution, observation, content, blockers, backendDiagnostics }) => ({
      pluginId, agent, scope, execution, observation, content, blockers: diagnostics(blockers), backendDiagnostics: diagnostics(backendDiagnostics),
    })),
  };
}

function sampleEvidence(report) {
  const owner = (value) => value && ({ pluginId: value.pluginId, platform: value.platform, scope: value.scope,
    sourceIdentity: value.sourceIdentity, contentDigest: value.nativeProjection?.contentDigest });
  const nativeState = (report.completeReceipt?.targetResults ?? report.completeReceipt?.data?.apply?.nodeResults ?? report.completeReceipt?.data?.nodeResults ?? report.completeReceipt?.data?.targetResults)?.map((target) => ({
    pluginId: target.pluginId, agent: target.agent ?? target.target,
    placements: deploymentEvidence(target).flatMap(({ after }) => after ? [{
      ownership: after.ownership, registration: after.registration, packageVersion: after.packageVersion,
      activation: after.configuration?.activation, consumerActivation: after.consumers?.map(({ activation }) => activation),
    }] : []),
  }));
  return {
    buildRevision: report.buildRevision, buildArtifactDigest: report.buildArtifactDigest, activeDigest: report.activeDigest,
    clientVersions: report.measuredClientVersions, error: report.error && { phase: report.error.phase, code: report.error.code },
    preview: receiptEvidence(report.preview), result: receiptEvidence(report.result),
    declarations: report.declarations && Object.fromEntries(Object.entries(report.declarations)
      .map(([scope, entry]) => [scope, entry.roots.map(({ pluginId }) => pluginId)])),
    skills: report.skillOutputs?.outputs.map(({ path, skill, files, owner: evidence }) => ({ path, skill, files, owner: owner(evidence) })),
    roles: report.installedRoleDigests, nativeState,
    nativePackages: report.nativePackages?.map(({ pluginId, agent, scope, package: relative, owner: evidence, manifests }) => ({
      pluginId, agent, scope, package: relative, owner: owner(evidence), versions: manifests.map(({ version }) => version),
    })),
  };
}

function publicIssues(issues) {
  return issues.map((issue) => issue.startsWith('runner error ') ? 'Worker reported an error'
    : issue.startsWith('sample unavailable or malformed ') ? 'Sample unavailable or malformed' : issue);
}

async function publishCampaign(raw, output, details) {
  const { plan, ...schedule } = await readJson(path.join(raw, 'plan.json'));
  const { catalog, arms, ...publicPlan } = plan;
  await writeJson(path.join(output, 'plan.json'), {
    ...schedule, plan: { ...publicPlan, arms: Object.fromEntries(Object.entries(arms)
      .map(([name, { buildRoot, ...arm }]) => [name, arm])) }, ...details,
  });
  const { samples, ...decision } = await readJson(path.join(raw, 'summary.json'));
  const publicSamples = [];
  for (const sample of samples) {
    const { raw: file, issues, ...summary } = sample;
    const report = file && await readJson(path.join(raw, path.basename(file))).catch(() => null);
    publicSamples.push({ ...summary, issues: publicIssues(issues), evidence: report ? sampleEvidence(report) : null });
  }
  await writeJson(path.join(output, 'summary.json'), { ...decision, samples: publicSamples });
  console.log(`Paired matrix ${decision.outcome}; ${samples.length} scheduled samples recorded.`);
}

export async function prepareAcquiredClients(
  activeNativeClients,
  clientVersions,
  scratch,
  { acquire = acquireClient, onPhase = () => {}, verifyTimeoutMs = ACQUIRED_CLIENT_VERSION_TIMEOUT_MS } = {},
) {
  const acquisitions = {};
  const directories = [];
  for (const client of activeNativeClients) {
    onPhase(`acquire-${client}`);
    console.log(`Acquiring fixed public ${client} CLI.`);
    const { launcher, binDirectory, acquisition } = await acquire(client, path.join(scratch, client));
    if (clientVersions[client] !== acquisition.version) throw new Error('unexpected-client-version');
    // Verify and warm the freshly unpacked binary outside AW's 5s probe budget
    // (on hosted Windows runners, Defender's first-launch scan of native binaries
    // like claude.exe can block >20s before subsequent launches return cleanly).
    onPhase(`verify-${client}`);
    console.log(`Verifying acquired ${client} CLI version.`);
    const verifyRoot = path.join(scratch, `verify-${client}`);
    await fs.mkdir(verifyRoot, { recursive: true, mode: 0o700 });
    const verifyEnv = await prepareEnvironment(verifyRoot);
    verifyEnv.OPENCODE_DISABLE_AUTOUPDATE = '1';
    verifyEnv.OPENCODE_DISABLE_MODELS_FETCH = '1';
    const startedAt = performance.now();
    const probe = await execute(launcher, ['--version'], {
      cwd: verifyRoot,
      env: verifyEnv,
      timeoutMs: verifyTimeoutMs,
      nativeClient: client,
      nativeClientVersion: clientVersions[client],
    });
    assertCommand(probe);
    const observedVersion = versionFrom(`${probe.stdout}\n${probe.stderr}`);
    if (observedVersion !== clientVersions[client]) throw new Error('acquired-client-version-mismatch');
    acquisition.versionCheck = {
      version: observedVersion,
      elapsedMs: Math.round(performance.now() - startedAt),
      mode: probe.containmentMode,
    };
    acquisitions[client] = acquisition;
    if (client === 'pi' && process.platform === 'win32') {
      // AW resolves a verified .cmd next to the prefix's node_modules, so
      // the npm install's nested node_modules/.bin launcher is unsuitable.
      onPhase('expose-windows-pi-entry');
      const { preparePublicClientEntry } = await import('./native-platform-public-aw.mjs');
      const { directory } = await preparePublicClientEntry({ platform: client, clientBin: binDirectory, launcher });
      directories.push(directory);
    } else {
      directories.push(client === 'pi' ? path.join(binDirectory, 'node_modules', '.bin') : path.dirname(launcher.executable));
    }
  }
  return { acquisitions, directories };
}

async function main(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' },
    'baseline-build-root': { type: 'string' },
    'build-root': { type: 'string', default: repoRoot },
    'plan-only': { type: 'boolean' },
    scenario: { type: 'string', multiple: true },
    'include-opencode': { type: 'boolean' },
    'marker-diagnostics': { type: 'boolean' },
  } });
  if (values.help) {
    console.log(`Usage: node scripts/qualification/plugin-install-latency-cloud.mjs [<frozen Catalog>] <new public evidence directory>
  --baseline-build-root <built checkout> [--build-root <candidate checkout, default current repository>]
  [--scenario install|config-apply|sync-noop|dynamic-sync-noop]... [--include-opencode] [--plan-only] [--marker-diagnostics]
Five alternating pairs per scenario (default install, config-apply, sync-noop; dynamic-sync-noop is opt-in).
Real runs require Linux or Windows and the frozen Catalog.
Offline --plan-only may omit the Catalog and never downloads clients. Both builds must have distinct digests.
--include-opencode appends pinned OpenCode to batch, sync-noop and dynamic-sync-noop matrices.
--marker-diagnostics checks POSIX marker scan availability without modifying either build.`);
    return;
  }
  const planOnly = values['plan-only'];
  if (!values['baseline-build-root'] || !values['build-root'] || !(positionals.length === 2 || planOnly && positionals.length === 1)) {
    throw new Error('Supply --baseline-build-root and the required paths. See --help.');
  }
  const includeOpenCode = Boolean(values['include-opencode']);
  const { batch, scenarios } = buildScenarios(includeOpenCode);
  const selected = values.scenario ?? defaultScenarios;
  if (selected.some(name => !Object.hasOwn(scenarios, name)) || new Set(selected).size !== selected.length) {
    throw new Error('Unsupported scenario or duplicate. See --help.');
  }
  const requiredClients = [...new Set(selected.flatMap((name) =>
    scenarios[name].targets.filter((target) => target !== 'generic')))];
  const activeNativeClients = [...new Set([
    ...nativeClients,
    ...(includeOpenCode ? ['opencode'] : []),
  ])].filter((client) => requiredClients.includes(client) || batch.targets.includes(client));
  if (!planOnly && !['linux', 'win32'].includes(process.platform)) throw new Error('cloud-qualification-requires-linux-or-windows');
  const catalog = positionals.length === 2 ? await fs.realpath(positionals[0]) : undefined;
  const output = path.resolve(positionals.at(-1));
  await fs.mkdir(output, { mode: 0o700 });
  const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-install-cloud-')));
  let phase = 'inputs';
  try {
    if (catalog && hash(await fs.readFile(path.join(catalog, 'catalog-manifest.json'))) !== frozenCatalog.manifestDigest) {
      throw new Error('unexpected-catalog-manifest');
    }
    const baseline = await readArm(values['baseline-build-root']);
    const candidate = await readArm(values['build-root']);
    if (baseline.buildRoot === candidate.buildRoot) throw new Error('identical-build-roots');
    if (baseline.artifactDigest === candidate.artifactDigest) throw new Error('identical-build-digests');
    if (process.env.EXPECTED_SOURCE_SHA && process.env.EXPECTED_SOURCE_SHA !== candidate.revision) throw new Error('unexpected-source-commit');
    if (process.env.EXPECTED_BASELINE_SHA && process.env.EXPECTED_BASELINE_SHA !== baseline.revision) throw new Error('unexpected-baseline-commit');
    const clientVersions = Object.fromEntries(activeNativeClients.map(name => [name, fixedClientVersion(name)]));
    const plan = { mode: 'paired', platform: process.platform, markerScans: Boolean(values['marker-diagnostics']), catalog,
      activeDigest: frozenCatalog.activeDigest, clientVersions, scopes: ['user'], arms: { baseline, candidate },
      scenarios: Object.fromEntries(selected.map(name => [name === 'install' ? 'batch' : name, scenarios[name]])) };
    const input = path.join(scratch, 'input.json');
    await writeJson(input, plan);
    const raw = path.join(scratch, 'matrix');
    if (planOnly) {
      const result = await runPrivate('plugin-install-latency-matrix.mjs', [input, raw, '--plan-only'], path.join(scratch, 'matrix.log'));
      if (result.code !== 0) throw new Error('invalid-matrix-plan');
      await publishCampaign(raw, output, { catalog: frozenCatalog });
      return;
    }
    const processManagement = await processManagementInfo();
    const { acquisitions, directories } = await prepareAcquiredClients(activeNativeClients, clientVersions, scratch, {
      onPhase: (next) => { phase = next; },
    });
    // Windows ignores PATH key case and Node accepts only one variant.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
    env.PATH = [...directories, path.dirname(process.execPath), process.env.PATH ?? process.env.Path].filter(Boolean).join(path.delimiter);
    const host = { platform: process.platform, arch: process.arch, release: os.release(), nodeVersion: process.version,
      availableParallelism: os.availableParallelism() };
    phase = 'preflight';
    console.log('Verifying an untimed baseline batch with the real installed clients.');
    const preflight = path.join(scratch, 'preflight.json');
    const args = ['--output', preflight, '--build-root', baseline.buildRoot, '--build-revision', baseline.revision,
      '--expected-build-digest', baseline.artifactDigest, '--catalog', catalog, '--expected-active-digest', plan.activeDigest,
      '--entry', batch.entry, '--declarations', batch.declarations,
      ...batch.plugins.flatMap((plugin) => ['--plugin', plugin]), ...batch.targets.flatMap((target) => ['--target', target])];
    const preflightExit = await runPrivate('plugin-install-latency.mjs', args, path.join(scratch, 'preflight.log'), env);
    const report = await readJson(preflight);
    const { issues, metrics } = verifySample(report, { plan, scenario: batch, arm: baseline, host, caseName: 'batch' });
    await writeJson(path.join(output, 'preflight.json'), {
      exit: preflightExit, issues: publicIssues(issues), psStarts: metrics?.psStarts,
      windowsPowerShellStarts: metrics?.windowsPowerShellStarts,
      writeConcurrencyWaitMs: metrics?.writeConcurrencyWaitMs,
      operationBreakdown: metrics?.operationBreakdown,
      operationBreakdownByTarget: metrics?.operationBreakdownByTarget,
      stageBreakdown: metrics?.stageBreakdown,
      markerScans: metrics?.posixMarkerScans, windowsJobHelperStarts: metrics?.windowsJobHelperStarts,
      catalog: frozenCatalog, processManagement, acquisitions, evidence: sampleEvidence(report),
    });
    if (preflightExit.code !== 0 || issues.length) throw new Error('baseline-preflight-failed');
    if (host.platform === 'win32' && !metrics.windowsJobHelperStarts) throw new Error('windows-job-helper-not-observed');
    phase = 'paired-matrix';
    const result = await runPrivate('plugin-install-latency-matrix.mjs', [input, raw], path.join(scratch, 'matrix.log'), env);
    await publishCampaign(raw, output, { catalog: frozenCatalog, processManagement, acquisitions,
      scope: includeOpenCode
        ? 'Hosted Linux/Windows 3×5 with Codex, Claude, Pi, OpenCode and Generic; Antigravity omitted without a qualified matching hosted CLI.'
        : 'Hosted Linux/Windows 3×4 with Codex, Claude, Pi and Generic; Antigravity omitted without a qualified matching hosted CLI.' });
    if (result.code !== 0) process.exitCode = 1;
  } catch (error) {
    const code = [error.code, error.message].find((value) => typeof value === 'string' && /^[\w-]{1,64}$/u.test(value)) ?? 'qualification-error';
    await writeJson(path.join(output, 'failure.json'), { phase, code, download: error.evidence?.download });
    throw new Error(`${phase} failed (${code}); see the public evidence artifact.`);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
