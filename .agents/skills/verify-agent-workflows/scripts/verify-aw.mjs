#!/usr/bin/env node
/**
 * Deterministic real-surface verification runner for the agent-workflows repo.
 *
 * Subcommands:
 *   doctor         Verify repo identity, build freshness, built CLI vs PATH aw, and staged catalog.
 *   cli-lifecycle  Run full 5-stage isolated CLI authoring + config + deploy + confirmation + cleanup loop.
 *   tui-pty        Drive real built Ink TUI in isolated POSIX PTY sessions.
 *   delivery       Run selected repo delivery smoke gates serially with persisted logs.
 *   all            Run doctor -> cli-lifecycle -> tui-pty under one unified evidence directory.
 *
 * Exit codes:
 *   0  All executed checks passed
 *   1  One or more verification/product assertions failed
 *   2  Invalid arguments or unknown subcommand
 *   3  Environment prerequisite blocked (missing dist, stale build, non-POSIX PTY, missing tool)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const EXIT_PASS = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;
const EXIT_BLOCKED = 3;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TUI_SCRIPT = path.join(SCRIPT_DIR, 'tui-pty-verify.py');

const ALLOWED_COMMANDS = new Set(['doctor', 'cli-lifecycle', 'tui-pty', 'delivery', 'all']);
const ALLOWED_FORMATS = new Set(['json', 'text']);
const ALLOWED_TUI_SCENARIOS = new Set([
  'all',
  'onboarding-nonrepo',
  'configured-browse',
  'repo-entry-nonrepo',
  'repo-fixtures',
]);
const DELIVERY_GATES = Object.freeze({
  'dist': { cmd: 'pnpm', args: ['run', 'test:dist'], description: 'Formal build + Eval/Core/CLI dist contracts & build smoke' },
  'runtime-owner': { cmd: 'pnpm', args: ['run', 'eval:runtime-owner:verify'], description: 'Eval runtime-owner public command-surface & closure check' },
  'pack': { cmd: 'pnpm', args: ['run', 'test:smoke:pack:cli'], description: 'CLI tarball content & isolated dependency closure smoke' },
  'authoring': { cmd: 'pnpm', args: ['run', 'test:smoke:authoring:external'], description: 'External Workspace v1 authoring -> catalog -> project install smoke' },
  'plugin-scripts': { cmd: 'pnpm', args: ['run', 'test:smoke:plugin-scripts'], description: 'Plugin scripts staging & bundle dependency closure smoke' },
  'publish-catalog': { cmd: 'pnpm', args: ['run', 'test:smoke:publish:catalog'], description: 'Local bare Git remote catalog publish/fetch/provider smoke' },
  'perf-gate': { cmd: 'pnpm', args: ['run', 'test:perf:gate'], description: 'Process-lifecycle + deterministic perf budget gate' },
});

function printHelp() {
  process.stdout.write(
`Usage: node verify-aw.mjs <command> [options]

Commands:
  doctor           Verify build freshness, built CLI identity vs PATH aw, and official plugins-dist
  cli-lifecycle    Run isolated 5-stage CLI authoring, config gate, deploy, confirmation, and cleanup loop
  tui-pty          Drive real built Ink TUI in isolated POSIX PTY sessions
  delivery         Run selected repo delivery smoke gates serially
  all              Run doctor -> cli-lifecycle -> tui-pty into one evidence directory

Options:
  --repo-root <dir>         Repository root (default: auto-detected from script/cwd)
  --cli-entry <path>        Override built CLI entry (default: <repo>/packages/cli/dist/index.js)
  --evidence-dir <dir>      Persist raw logs/receipts here (default: <repo>/.tmp/verify-aw/<run-id>)
  --format <json|text>      Output format on stdout (default: json)
  --build                   Run 'pnpm build' before doctor check
  --ensure-build            Run 'pnpm build:ensure' before doctor check
  --allow-stale-build       Do not block if build-stamp.json differs from working tree
  --tui-scenario <name>     For tui-pty/all: all | onboarding-nonrepo | configured-browse | repo-entry-nonrepo | repo-fixtures (default: all)
  --gates <csv>             For delivery: comma list from ${Object.keys(DELIVERY_GATES).join(',')}
                            (default: dist,runtime-owner)
  --keep-sandbox            Keep isolated temp sandbox after cli-lifecycle/tui-pty for debugging
  -h, --help                Show this help

Exit codes:
  0  Pass
  1  Product/verification assertion failed
  2  Invalid CLI arguments
  3  Environment prerequisite blocked
`,
  );
}

function parseArgs(argv) {
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    return { help: true };
  }
  const command = argv[0];
  if (!ALLOWED_COMMANDS.has(command)) {
    throw new UsageError(`Unknown command "${command}". Expected one of: ${Array.from(ALLOWED_COMMANDS).join(', ')}`);
  }
  const opts = {
    command,
    repoRoot: null,
    cliEntry: null,
    evidenceDir: null,
    format: 'json',
    build: false,
    ensureBuild: false,
    allowStaleBuild: false,
    tuiScenario: 'all',
    gates: ['dist', 'runtime-owner'],
    keepSandbox: false,
  };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new UsageError(`Option ${arg} requires a value`);
      i += 1;
      return argv[i];
    };
    if (arg === '--repo-root') opts.repoRoot = next();
    else if (arg === '--cli-entry') opts.cliEntry = next();
    else if (arg === '--evidence-dir') opts.evidenceDir = next();
    else if (arg === '--format') {
      const v = next();
      if (!ALLOWED_FORMATS.has(v)) throw new UsageError(`Invalid --format "${v}". Expected json or text.`);
      opts.format = v;
    } else if (arg === '--build') opts.build = true;
    else if (arg === '--ensure-build') opts.ensureBuild = true;
    else if (arg === '--allow-stale-build') opts.allowStaleBuild = true;
    else if (arg === '--tui-scenario') {
      const v = next();
      if (!ALLOWED_TUI_SCENARIOS.has(v)) {
        throw new UsageError(`Invalid --tui-scenario "${v}". Expected: ${Array.from(ALLOWED_TUI_SCENARIOS).join(', ')}`);
      }
      opts.tuiScenario = v;
    } else if (arg === '--gates') {
      const list = next().split(',').map((s) => s.trim()).filter(Boolean);
      if (list.length === 0) throw new UsageError('--gates requires at least one gate name');
      for (const g of list) {
        if (!Object.hasOwn(DELIVERY_GATES, g)) {
          throw new UsageError(`Unknown gate "${g}". Allowed: ${Object.keys(DELIVERY_GATES).join(', ')}`);
        }
      }
      opts.gates = list;
    } else if (arg === '--keep-sandbox') opts.keepSandbox = true;
    else throw new UsageError(`Unknown option "${arg}". Run with --help for usage.`);
  }
  if (opts.build && opts.ensureBuild) {
    throw new UsageError('--build and --ensure-build are mutually exclusive.');
  }
  return opts;
}

class UsageError extends Error {}
class BlockedError extends Error {}
class AssertionFailure extends Error {
  constructor(message, detail = null) {
    super(message);
    this.detail = detail;
  }
}

function findRepoRoot(explicitRoot) {
  const candidates = explicitRoot
    ? [path.resolve(explicitRoot)]
    : [process.cwd(), SCRIPT_DIR];
  for (const start of candidates) {
    let cur = start;
    while (true) {
      if (
        fs.existsSync(path.join(cur, '.aw-workspace.json')) &&
        fs.existsSync(path.join(cur, 'packages/cli/package.json')) &&
        fs.existsSync(path.join(cur, 'scripts/build/build-cache.mjs'))
      ) {
        return fs.realpathSync(cur);
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  throw new BlockedError('Could not locate agent-workflows repository root (pass --repo-root <dir>).');
}

function makeRunId() {
  const iso = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = crypto.randomBytes(3).toString('hex');
  return `${iso}-${rand}`;
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return `sha256:${hash.digest('hex')}`;
}

function runCmd(cmd, args, options = {}) {
  const startedAt = Date.now();
  const res = spawnSync(cmd, args, {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 60_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    cmd,
    args,
    cwd: options.cwd,
    exitCode: res.status,
    signal: res.signal,
    error: res.error ? res.error.message : null,
    durationMs: Date.now() - startedAt,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function createIsolatedSandbox(prefix, runId, repoRoot) {
  const realTmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(realTmp, prefix));
  const realRoot = fs.realpathSync(root);
  if (realRoot.startsWith(repoRoot + path.sep) || realRoot === repoRoot) {
    throw new BlockedError(`Sandbox ${realRoot} must not be created inside repo checkout ${repoRoot}`);
  }
  const realUserHome = process.env.HOME ? fs.realpathSync(process.env.HOME) : null;
  if (realUserHome && (realRoot === realUserHome || realRoot === path.join(realUserHome, '.aw'))) {
    throw new BlockedError(`Sandbox ${realRoot} collides with real user home`);
  }
  const dirs = [
    'home', 'aw', 'codex', 'claude',
    'xdg-config', 'xdg-data', 'xdg-cache', 'xdg-state',
    'workspace', 'project',
  ];
  for (const d of dirs) fs.mkdirSync(path.join(realRoot, d), { recursive: true });

  const sentinelPath = path.join(realRoot, '.aw-verify-sandbox.json');
  writeJson(sentinelPath, {
    kind: 'aw-verify-sandbox',
    runId,
    pid: process.pid,
    createdAt: new Date().toISOString(),
  });

  const env = {
    PATH: process.env.PATH ?? '',
    HOME: path.join(realRoot, 'home'),
    AW_HOME: path.join(realRoot, 'aw'),
    CODEX_HOME: path.join(realRoot, 'codex'),
    AW_CODEX_HOME: path.join(realRoot, 'codex'),
    CLAUDE_CONFIG_DIR: path.join(realRoot, 'claude'),
    AW_CLAUDE_HOME: path.join(realRoot, 'claude'),
    XDG_CONFIG_HOME: path.join(realRoot, 'xdg-config'),
    XDG_DATA_HOME: path.join(realRoot, 'xdg-data'),
    XDG_CACHE_HOME: path.join(realRoot, 'xdg-cache'),
    XDG_STATE_HOME: path.join(realRoot, 'xdg-state'),
    GIT_CONFIG_GLOBAL: path.join(realRoot, 'gitconfig'),
    GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : '/dev/null',
    NPM_CONFIG_USERCONFIG: path.join(realRoot, 'npmrc'),
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    CI: '1',
  };
  return { root: realRoot, sentinelPath, env, workspace: path.join(realRoot, 'workspace'), project: path.join(realRoot, 'project') };
}

function cleanupIsolatedSandbox(sandbox, runId, keepSandbox) {
  if (keepSandbox) {
    return { cleaned: false, retainedReason: '--keep-sandbox requested', sandboxRoot: sandbox.root };
  }
  if (!fs.existsSync(sandbox.sentinelPath)) {
    return { cleaned: false, retainedReason: 'sentinel missing; refused unsafe delete', sandboxRoot: sandbox.root };
  }
  const sentinel = JSON.parse(fs.readFileSync(sandbox.sentinelPath, 'utf8'));
  if (sentinel.kind !== 'aw-verify-sandbox' || sentinel.runId !== runId) {
    return { cleaned: false, retainedReason: 'sentinel runId mismatch; refused unsafe delete', sandboxRoot: sandbox.root };
  }
  fs.rmSync(sandbox.root, { recursive: true, force: true });
  return { cleaned: !fs.existsSync(sandbox.root), sandboxRoot: sandbox.root };
}

function walkRelativeFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results = [];
  for (const e of entries) {
    if (e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) results.push(...walkRelativeFiles(full, base));
    else results.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return results.sort();
}

function parseStrictJsonEnvelope(stepLabel, result) {
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (err) {
    throw new AssertionFailure(
      `${stepLabel}: stdout is not a single valid JSON object (${err.message})`,
      { exitCode: result.exitCode, stdoutHead: result.stdout.slice(0, 400), stderrHead: result.stderr.slice(0, 400) },
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AssertionFailure(`${stepLabel}: JSON root must be an object`);
  }
  if (parsed.schemaVersion !== 2) {
    throw new AssertionFailure(`${stepLabel}: expected schemaVersion 2, got ${JSON.stringify(parsed.schemaVersion)}`);
  }
  if (!Array.isArray(parsed.diagnostics) || !Array.isArray(parsed.nextActions)) {
    throw new AssertionFailure(`${stepLabel}: diagnostics and nextActions arrays are required`);
  }
  return parsed;
}

async function runDoctor(ctx) {
  const evidenceSubdir = path.join(ctx.evidenceDir, 'doctor');
  fs.mkdirSync(evidenceSubdir, { recursive: true });
  const checks = [];

  // Optional build step
  if (ctx.opts.build || ctx.opts.ensureBuild) {
    const buildCmd = ctx.opts.build ? 'build' : 'build:ensure';
    const b = runCmd('pnpm', ['run', buildCmd], { cwd: ctx.repoRoot, env: process.env, timeoutMs: 10 * 60_000 });
    fs.writeFileSync(path.join(evidenceSubdir, 'build.stdout.log'), b.stdout, 'utf8');
    fs.writeFileSync(path.join(evidenceSubdir, 'build.stderr.log'), b.stderr, 'utf8');
    if (b.exitCode !== 0) {
      throw new AssertionFailure(`pnpm run ${buildCmd} failed with exit ${b.exitCode}`, { stderrTail: b.stderr.slice(-800) });
    }
    checks.push({ name: `pnpm.${buildCmd}`, status: 'pass', durationMs: b.durationMs });
  }

  // Git & toolchain identity
  const gitHead = runCmd('git', ['rev-parse', '--short', 'HEAD'], { cwd: ctx.repoRoot });
  const gitStatus = runCmd('git', ['status', '--short'], { cwd: ctx.repoRoot });
  const pnpmVer = runCmd('pnpm', ['--version'], { cwd: ctx.repoRoot });
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor < 22) {
    throw new BlockedError(`Node.js >= 22 required, found ${process.version}`);
  }

  // Build artifact & freshness verification (when using default repo CLI entry)
  const defaultCliEntry = path.join(ctx.repoRoot, 'packages/cli/dist/index.js');
  const usingDefaultCli = path.resolve(ctx.cliEntry) === path.resolve(defaultCliEntry);
  let buildFreshness = { checked: false, status: 'skipped-custom-cli-entry' };

  if (!fs.existsSync(ctx.cliEntry)) {
    throw new BlockedError(`CLI entry does not exist: ${ctx.cliEntry}. Run 'pnpm build' first.`);
  }

  if (usingDefaultCli) {
    const cacheMod = await import(pathToFileURL(path.join(ctx.repoRoot, 'scripts/build/build-cache.mjs')).href);
    const reqOutputs = await cacheMod.validateRequiredOutputs(ctx.repoRoot);
    if (!reqOutputs.valid) {
      throw new BlockedError(`Required build outputs incomplete (${reqOutputs.reason}). Run 'pnpm build'.`);
    }
    const stampPath = path.join(ctx.repoRoot, '.release/cache/build-stamp.json');
    let stamp = null;
    if (fs.existsSync(stampPath)) {
      stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
    }
    const [liveInputDigest, liveOutputDigest, liveCliPkgDigest] = await Promise.all([
      cacheMod.computeBuildInputDigest(ctx.repoRoot),
      cacheMod.computeBuildOutputDigest(ctx.repoRoot),
      cacheMod.computeCliPackageDigest(ctx.repoRoot),
    ]);
    const mismatches = [];
    if (!stamp) mismatches.push('missing .release/cache/build-stamp.json');
    else {
      if (stamp.inputDigest !== liveInputDigest) mismatches.push('inputDigest changed since last formal build');
      if (stamp.outputDigest !== liveOutputDigest) mismatches.push('outputDigest changed since last formal build');
      if (stamp.cliPackageDigest !== liveCliPkgDigest) mismatches.push('cliPackageDigest changed since last formal build');
    }
    buildFreshness = {
      checked: true,
      fresh: mismatches.length === 0,
      mismatches,
      builtAt: stamp?.builtAt ?? null,
      generationId: stamp?.generationId ?? null,
      inputDigest: liveInputDigest,
      outputDigest: liveOutputDigest,
    };
    if (mismatches.length > 0 && !ctx.opts.allowStaleBuild) {
      throw new BlockedError(
        `Built dist is stale relative to working tree (${mismatches.join('; ')}). Run 'pnpm build' or pass --build / --allow-stale-build.`,
      );
    }
    checks.push({ name: 'build.freshness', status: mismatches.length === 0 ? 'pass' : 'warn-allowed-stale', detail: buildFreshness });
  }

  // Run self describe --json against target CLI entry in isolated env
  const sandbox = createIsolatedSandbox('aw-verify-doctor-', ctx.runId, ctx.repoRoot);
  let describeJson;
  let officialCatalogResult = null;
  try {
    const desc = runCmd(process.execPath, [ctx.cliEntry, 'self', 'describe', '--json'], {
      cwd: sandbox.project,
      env: sandbox.env,
    });
    fs.writeFileSync(path.join(evidenceSubdir, 'self-describe.stdout.json'), desc.stdout, 'utf8');
    fs.writeFileSync(path.join(evidenceSubdir, 'self-describe.stderr.log'), desc.stderr, 'utf8');
    if (desc.exitCode !== 0) {
      throw new AssertionFailure(`self describe --json exited ${desc.exitCode}`, { stderr: desc.stderr });
    }
    describeJson = parseStrictJsonEnvelope('doctor.self.describe', desc);
    if (describeJson.command !== 'self.describe' || describeJson.status !== 'success') {
      throw new AssertionFailure(`self describe returned unexpected status/command`, describeJson);
    }
    for (const capability of ['aw.cli-output.v2', 'aw.plugin-recovery.v3']) {
      if (!Array.isArray(describeJson.data?.capabilities) || !describeJson.data.capabilities.includes(capability)) {
        throw new AssertionFailure(`self describe missing required capability ${capability}`);
      }
    }
    checks.push({
      name: 'cli.self-describe',
      status: 'pass',
      awVersion: describeJson.data.awVersion,
      coreVersion: describeJson.data.coreVersion,
      capabilitySetDigest: describeJson.data.capabilitySetDigest,
    });

    // Validate built official plugins-dist snapshot when using default repo CLI
    if (usingDefaultCli) {
      const pluginsDist = path.join(ctx.repoRoot, 'packages/cli/plugins-dist');
      const catVal = runCmd(process.execPath, [ctx.cliEntry, 'dev', 'catalog', 'validate', pluginsDist, '--json'], {
        cwd: sandbox.project,
        env: sandbox.env,
      });
      fs.writeFileSync(path.join(evidenceSubdir, 'official-catalog-validate.stdout.json'), catVal.stdout, 'utf8');
      fs.writeFileSync(path.join(evidenceSubdir, 'official-catalog-validate.stderr.log'), catVal.stderr, 'utf8');
      if (catVal.exitCode !== 0) {
        throw new AssertionFailure(`dev catalog validate packages/cli/plugins-dist exited ${catVal.exitCode}`, { stderr: catVal.stderr });
      }
      const catJson = parseStrictJsonEnvelope('doctor.official-catalog-validate', catVal);
      if (catJson.status !== 'success') {
        throw new AssertionFailure('official plugins-dist failed dev catalog validate', catJson);
      }
      officialCatalogResult = {
        catalogVersion: catJson.data?.catalogVersion ?? null,
        channel: catJson.data?.channel ?? null,
        snapshotDigest: catJson.data?.snapshotDigest ?? null,
      };
      checks.push({ name: 'catalog.official-plugins-dist', status: 'pass', ...officialCatalogResult });
    }
  } finally {
    cleanupIsolatedSandbox(sandbox, ctx.runId, false);
  }

  // Compare with global PATH `aw` (read-only warning/visibility, never executed as verification target)
  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  const pathAwLoc = runCmd(whichCmd, ['aw'], { cwd: ctx.repoRoot });
  let globalAwInfo = { presentInPath: false };
  if (pathAwLoc.exitCode === 0 && pathAwLoc.stdout.trim()) {
    const pathAwBin = pathAwLoc.stdout.trim().split(/\r?\n/)[0];
    const pathAwVer = runCmd(pathAwBin, ['--version'], { cwd: ctx.repoRoot });
    globalAwInfo = {
      presentInPath: true,
      path: pathAwBin,
      versionOutput: pathAwVer.stdout.trim(),
      differsFromLocalBuiltCli: true,
    };
  }

  const doctorReport = {
    status: 'pass',
    repoRoot: ctx.repoRoot,
    gitHead: gitHead.stdout.trim(),
    gitDirtyFiles: gitStatus.stdout.trim() ? gitStatus.stdout.trim().split(/\r?\n/).length : 0,
    nodeVersion: process.version,
    pnpmVersion: pnpmVer.stdout.trim(),
    cliEntry: ctx.cliEntry,
    cliEntrySha256: sha256File(ctx.cliEntry),
    awVersion: describeJson.data.awVersion,
    coreVersion: describeJson.data.coreVersion,
    capabilitySetDigest: describeJson.data.capabilitySetDigest,
    buildFreshness,
    officialPluginsDist: officialCatalogResult,
    globalPathAw: globalAwInfo,
    checks,
  };
  writeJson(path.join(evidenceSubdir, 'doctor.json'), doctorReport);
  return doctorReport;
}

async function runCliLifecycle(ctx) {
  const evidenceSubdir = path.join(ctx.evidenceDir, 'cli-lifecycle');
  fs.mkdirSync(evidenceSubdir, { recursive: true });
  const sandbox = createIsolatedSandbox('aw-verify-cli-', ctx.runId, ctx.repoRoot);
  const steps = [];

  const execStep = (id, args, { cwd = sandbox.project, input, expectedExit, expectedStatus, expectedCommand }) => {
    const res = runCmd(process.execPath, [ctx.cliEntry, ...args], { cwd, env: sandbox.env, input });
    fs.writeFileSync(path.join(evidenceSubdir, `${id}.stdout.log`), res.stdout, 'utf8');
    fs.writeFileSync(path.join(evidenceSubdir, `${id}.stderr.log`), res.stderr, 'utf8');
    let json = null;
    if (args.includes('--json')) {
      json = parseStrictJsonEnvelope(id, res);
    }
    const record = {
      id,
      args,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      status: json?.status ?? null,
      command: json?.command ?? null,
      diagnosticCodes: json?.diagnostics?.map((d) => d.code) ?? [],
    };
    steps.push(record);
    if (expectedExit !== undefined && res.exitCode !== expectedExit) {
      throw new AssertionFailure(
        `${id}: expected exit code ${expectedExit}, got ${res.exitCode}`,
        { record, stderr: res.stderr.slice(0, 500), stdout: res.stdout.slice(0, 500) },
      );
    }
    if (expectedStatus !== undefined && json?.status !== expectedStatus) {
      throw new AssertionFailure(`${id}: expected JSON status "${expectedStatus}", got "${json?.status}"`, record);
    }
    if (expectedCommand !== undefined && json?.command !== expectedCommand) {
      throw new AssertionFailure(`${id}: expected JSON command "${expectedCommand}", got "${json?.command}"`, record);
    }
    if (['plugin.install', 'plugin.remove', 'plugin.status'].includes(json?.command) && res.exitCode !== 2
      && json.data?.schemaVersion !== 3) {
      throw new AssertionFailure(`${id}: expected plugin payload schemaVersion 3`, record);
    }
    return { res, json };
  };

  let cleanupResult = null;
  try {
    // Initialize isolated git project outside checkout
    const gitInit = runCmd('git', ['init', '-q'], { cwd: sandbox.project, env: sandbox.env });
    if (gitInit.exitCode !== 0) {
      throw new BlockedError(`git init failed in sandbox: ${gitInit.stderr}`);
    }

    // S01-S02: Create isolated catalog workspace and plugin with config API
    execStep('S01-catalog-create', [
      'dev', 'catalog', 'create', '--workspace-root', sandbox.workspace,
      '--owner-name', 'AW Verify', '--display-name', 'AW Verify Catalog', '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.create' });

    execStep('S02-plugin-create', [
      'dev', 'plugin', 'create', 'probe-plugin', '--workspace-root', sandbox.workspace,
      '--description', 'Isolated verification probe plugin',
      '--skill-name', 'probe-skill',
      '--skill-description', 'Isolated verification probe skill',
      '--with-config-api', '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.plugin.create' });

    const pluginDir = path.join(sandbox.workspace, 'plugins', 'probe-plugin');

    // S03: Organic negative gate — validate MUST fail while TODO placeholders exist
    execStep('S03-plugin-validate-todo-reject', [
      'dev', 'plugin', 'validate', pluginDir, '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 1, expectedStatus: 'failed', expectedCommand: 'dev.plugin.validate' });

    // Patch plugin manifest to include 'generic' target and resolve TODO placeholders
    const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.platforms = Array.from(new Set([...(manifest.platforms ?? []), 'generic']));
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    const skillPath = path.join(pluginDir, 'skills', 'probe-skill', 'SKILL.md');
    fs.writeFileSync(skillPath, fs.readFileSync(skillPath, 'utf8').replace(/TODO/g, 'Verify concrete step'), 'utf8');
    const readmePath = path.join(pluginDir, 'README.md');
    if (fs.existsSync(readmePath)) {
      fs.writeFileSync(readmePath, fs.readFileSync(readmePath, 'utf8').replace(/TODO/g, 'Verification probe plugin'), 'utf8');
    }

    // S04-S08: Validate -> plugin build -> catalog build -> catalog validate -> catalog status
    execStep('S04-plugin-validate-pass', [
      'dev', 'plugin', 'validate', pluginDir, '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.plugin.validate' });

    execStep('S05-plugin-build', [
      'dev', 'plugin', 'build', pluginDir, '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.plugin.build' });

    const catBuild = execStep('S06-catalog-build', [
      'dev', 'catalog', 'build', '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.build' });
    const snapDir = catBuild.json.data?.outputRoot;
    if (!snapDir || !fs.existsSync(snapDir)) {
      throw new AssertionFailure(`S06-catalog-build did not produce data.outputRoot on disk: ${JSON.stringify(snapDir)}`);
    }

    execStep('S07-catalog-validate', [
      'dev', 'catalog', 'validate', snapDir, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.validate' });

    execStep('S08-catalog-status', [
      'dev', 'catalog', 'status', '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.status' });

    // S09-S11: Source add -> sync -> target set generic
    execStep('S09-source-add', [
      'source', 'add', 'verify-local', '--path', snapDir, '--no-auto-check', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });

    execStep('S10-source-sync', [
      'source', 'sync', 'verify-local', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });

    execStep('S11-target-set-generic', [
      'target', 'set', 'generic', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.set' });

    // Plant foreign skill file to prove ownership boundary & zero foreign deletion
    const foreignSkillPath = path.join(sandbox.project, '.agents/skills/foreign-keep/SKILL.md');
    const foreignContent = 'foreign-sentinel-do-not-delete-v1\n';
    fs.mkdirSync(path.dirname(foreignSkillPath), { recursive: true });
    fs.writeFileSync(foreignSkillPath, foreignContent, 'utf8');

    // S12: Config blocking gate — install before required config MUST block (exit 3) with zero committed files
    const blockedInstall = execStep('S12-install-blocked-missing-config', [
      'plugin', 'install', 'verify-local/probe-plugin', '--scope', 'project', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'plugin.install' });
    if (!blockedInstall.json.diagnostics.some((d) => d.code === 'requiredConfigMissing')) {
      throw new AssertionFailure('S12 expected diagnostic code requiredConfigMissing');
    }
    const intentsPath = path.join(sandbox.project, '.agent-workflows/plugin-intents.json');
    const deployedSkillPath = path.join(sandbox.project, '.agents/skills/probe-skill/SKILL.md');
    const ownerMarkerPath = path.join(sandbox.project, '.agents/skills/probe-skill/.agent-workflows-owner.json');
    if (fs.existsSync(intentsPath) || fs.existsSync(deployedSkillPath)) {
      throw new AssertionFailure('S12 blocked install unexpectedly wrote intents or skill files to disk');
    }

    // S13: Secret stdin config write — must succeed and never echo secret value
    const secretSentinel = `aw-verify-secret-${crypto.randomBytes(6).toString('hex')}`;
    const cfgSet = execStep('S13-config-set-stdin', [
      'plugin', 'config', 'set', 'verify-local/probe-plugin', 'apiKey',
      '--context', 'project', '--value-stdin', '--json',
    ], { input: secretSentinel, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.set' });
    if (cfgSet.res.stdout.includes(secretSentinel) || cfgSet.res.stderr.includes(secretSentinel)) {
      throw new AssertionFailure('S13 secret value leaked into stdout or stderr');
    }

    // S14: Real install & disk deployment verification
    const installed = execStep('S14-install-project-generic', [
      'plugin', 'install', 'verify-local/probe-plugin', '--scope', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    const node = installed.json.data.nodeResults?.find((item) => item.providerKey === 'generic:project:verify-local/probe-plugin');
    const installedRoot = installed.json.data.rootResults?.find((item) => item.pluginId === 'verify-local/probe-plugin'
      && item.target === 'generic' && item.requirementScope === 'project');
    if (node?.execution !== 'applied' || node.delivery?.kind !== 'agent-skills' || installedRoot?.summary !== 'ready') {
      throw new AssertionFailure('S14 lifecycle results did not prove real generic agent-skills deployment', { node, installedRoot });
    }
    if (!fs.existsSync(intentsPath) || !fs.existsSync(deployedSkillPath) || !fs.existsSync(ownerMarkerPath)) {
      throw new AssertionFailure('S14 expected intents, deployed SKILL.md, and owner marker on disk', {
        files: walkRelativeFiles(sandbox.project),
      });
    }
    if (!fs.readFileSync(deployedSkillPath, 'utf8').includes('Verify concrete step')) {
      throw new AssertionFailure('S14 deployed SKILL.md does not contain expected rendered skill body');
    }
    const filesAfterInstall = walkRelativeFiles(sandbox.project);
    writeJson(path.join(evidenceSubdir, 'files-after-install.json'), filesAfterInstall);

    // S15: Read-back status verification
    const statusRes = execStep('S15-status-project', [
      'plugin', 'status', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.status' });
    const invItem = statusRes.json.data?.inventory?.find((i) => i.pluginId === 'verify-local/probe-plugin');
    const invTarget = invItem?.targetResults?.find((t) => t.target === 'generic' && t.requirementScope === 'project');
    if (statusRes.json.data?.allSatisfied !== true || invTarget?.summary !== 'ready'
      || !invTarget.own?.deployments.some((unit) => unit.installedComponents.some((component) =>
        component.id === 'skill:probe-skill' && component.presence === 'present'))) {
      throw new AssertionFailure('S15 plugin status did not confirm installed/satisfied state', {
        allSatisfied: statusRes.json.data?.allSatisfied,
        invTarget,
      });
    }

    // S16: Non-interactive confirmation gate — remove outputs WITHOUT --yes MUST block (exit 3) & leave files intact
    const blockedRemove = execStep('S16-remove-outputs-no-yes-blocked', [
      'plugin', 'remove', 'verify-local/probe-plugin', '--scope', 'project',
      '--only', 'outputs', '--target', 'generic', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'plugin.remove' });
    if (blockedRemove.json.data?.confirmation?.required !== true || blockedRemove.json.data?.confirmation?.provided !== false) {
      throw new AssertionFailure('S16 expected confirmation.required=true and provided=false', blockedRemove.json.data?.confirmation);
    }
    if (!fs.existsSync(deployedSkillPath)) {
      throw new AssertionFailure('S16 blocked remove deleted deployed SKILL.md without --yes');
    }

    // S17: Confirmed owned output cleanup + foreign preservation
    const removedOut = execStep('S17-remove-outputs-confirmed', [
      'plugin', 'remove', 'verify-local/probe-plugin', '--scope', 'project',
      '--only', 'outputs', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });
    const removedNode = removedOut.json.data.nodeResults?.find((item) => item.providerKey === 'generic:project:verify-local/probe-plugin');
    if (removedNode?.execution !== 'applied' || removedNode.postAssessment?.alignment.outputHealth !== 'missing') {
      throw new AssertionFailure('S17 remove outputs did not report applied cleanup and absent outputs', removedNode);
    }
    if (fs.existsSync(deployedSkillPath) || fs.existsSync(ownerMarkerPath)) {
      throw new AssertionFailure('S17 owned skill files still exist on disk after confirmed output removal');
    }
    if (!fs.existsSync(foreignSkillPath) || fs.readFileSync(foreignSkillPath, 'utf8') !== foreignContent) {
      throw new AssertionFailure('S17 violated foreign-file preservation boundary');
    }
    if (!fs.existsSync(intentsPath)) {
      throw new AssertionFailure('S17 --only outputs unexpectedly deleted plugin-intents.json');
    }
    writeJson(path.join(evidenceSubdir, 'files-after-output-remove.json'), walkRelativeFiles(sandbox.project));

    // S18: Requirement removal
    execStep('S18-remove-requirements', [
      'plugin', 'remove', 'verify-local/probe-plugin', '--scope', 'project',
      '--only', 'requirements', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });
    const intentsAfter = JSON.parse(fs.readFileSync(intentsPath, 'utf8'));
    if (!Array.isArray(intentsAfter.roots) || intentsAfter.roots.length !== 0) {
      throw new AssertionFailure('S18 expected empty roots in plugin-intents.json after removing requirements', intentsAfter);
    }

    // S19: Invalid option value exit contract (exit 2, data: {})
    const invalidArg = execStep('S19-invalid-scope-exit2', [
      'plugin', 'install', 'verify-local/probe-plugin', '--scope', 'invalid', '--json',
    ], { expectedExit: 2, expectedStatus: 'failed' });
    if (Object.keys(invalidArg.json.data ?? {}).length !== 0) {
      throw new AssertionFailure('S19 expected empty data {} on argument parse failure', invalidArg.json.data);
    }

    // S20: Non-TTY TUI guard boundaries (tui --json => exit 2; non-TTY tui => exit 3)
    execStep('S20a-tui-json-rejected', ['tui', '--json'], { expectedExit: 2, expectedStatus: 'failed' });
    execStep('S20b-tui-nontty-blocked', ['tui'], { expectedExit: 3 });

    cleanupResult = cleanupIsolatedSandbox(sandbox, ctx.runId, ctx.opts.keepSandbox);
    const report = {
      status: 'pass',
      stepCount: steps.length,
      steps,
      foreignFilePreserved: true,
      sandboxCleanup: cleanupResult,
    };
    writeJson(path.join(evidenceSubdir, 'cli-lifecycle.json'), report);
    return report;
  } finally {
    if (cleanupResult === null) {
      cleanupIsolatedSandbox(sandbox, ctx.runId, ctx.opts.keepSandbox);
    }
  }
}

function runTuiPty(ctx) {
  const evidenceSubdir = path.join(ctx.evidenceDir, 'tui-pty');
  fs.mkdirSync(evidenceSubdir, { recursive: true });
  if (process.platform === 'win32') {
    const blocked = { status: 'blocked', reason: 'POSIX PTY TUI verification is unsupported on Windows' };
    writeJson(path.join(evidenceSubdir, 'tui-pty-report.json'), blocked);
    throw new BlockedError(blocked.reason);
  }
  const repoTuiScript = path.join(ctx.repoRoot, 'scripts/test/tui-pty.py');
  if (ctx.opts.tuiScenario === 'repo-entry-nonrepo' || ctx.opts.tuiScenario === 'repo-fixtures') {
    if (!fs.existsSync(repoTuiScript)) {
      throw new BlockedError(`Repository TUI PTY harness missing: ${repoTuiScript}`);
    }
    const isRealEntry = ctx.opts.tuiScenario === 'repo-entry-nonrepo';
    if (isRealEntry) {
      const sandboxCheck = runCmd('which', ['sandbox-exec'], { cwd: ctx.repoRoot });
      if (sandboxCheck.exitCode !== 0 || !sandboxCheck.stdout.trim()) {
        const blocked = { status: 'blocked', reason: 'repo-entry-nonrepo requires sandbox-exec for network isolation' };
        writeJson(path.join(evidenceSubdir, 'tui-pty-report.json'), blocked);
        throw new BlockedError(blocked.reason);
      }
    }
    const repoArgs = [
      repoTuiScript,
      '--scenario', isRealEntry ? 'entry-nonrepo' : 'all',
      ...(isRealEntry ? ['--cli-entry', ctx.cliEntry] : []),
    ];
    const repoEnv = { ...process.env, AW_TUI_PTY_EVIDENCE_DIR: evidenceSubdir };
    const res = runCmd('python3', repoArgs, { cwd: ctx.repoRoot, env: repoEnv, timeoutMs: 180_000 });
    fs.writeFileSync(path.join(evidenceSubdir, 'runner.stdout.json'), res.stdout, 'utf8');
    fs.writeFileSync(path.join(evidenceSubdir, 'runner.stderr.log'), res.stderr, 'utf8');
    if (res.error) {
      throw new BlockedError(`Failed to execute python3 repo TUI PTY harness: ${res.error}`);
    }
    if (res.exitCode !== 0) {
      throw new AssertionFailure(`Repo TUI PTY (${ctx.opts.tuiScenario}) failed (exit ${res.exitCode})`, {
        stderr: res.stderr.slice(-1000),
        stdout: res.stdout.slice(-600),
      });
    }
    const parsed = JSON.parse(res.stdout);
    const report = { status: 'pass', scenarioGroup: ctx.opts.tuiScenario, ...parsed };
    writeJson(path.join(evidenceSubdir, 'tui-pty-report.json'), report);
    return report;
  }
  const args = [
    TUI_SCRIPT,
    '--cli-entry', ctx.cliEntry,
    '--repo-root', ctx.repoRoot,
    '--scenario', ctx.opts.tuiScenario,
    '--evidence-dir', evidenceSubdir,
  ];
  if (ctx.opts.keepSandbox) args.push('--keep-sandbox');
  const res = runCmd('python3', args, { cwd: ctx.repoRoot, env: process.env, timeoutMs: 120_000 });
  fs.writeFileSync(path.join(evidenceSubdir, 'runner.stdout.json'), res.stdout, 'utf8');
  fs.writeFileSync(path.join(evidenceSubdir, 'runner.stderr.log'), res.stderr, 'utf8');
  if (res.error) {
    throw new BlockedError(`Failed to execute python3 TUI PTY runner: ${res.error}`);
  }
  if (res.exitCode === EXIT_BLOCKED) {
    throw new BlockedError(res.stderr.trim() || res.stdout.trim() || 'TUI PTY runner blocked');
  }
  if (res.exitCode !== 0) {
    throw new AssertionFailure(`TUI PTY verification failed (exit ${res.exitCode})`, {
      stderr: res.stderr.slice(-1000),
      stdout: res.stdout.slice(-600),
    });
  }
  return JSON.parse(res.stdout);
}

function runDelivery(ctx) {
  const evidenceSubdir = path.join(ctx.evidenceDir, 'delivery');
  fs.mkdirSync(evidenceSubdir, { recursive: true });
  const results = [];
  let anyFailed = false;
  for (const gateName of ctx.opts.gates) {
    const gate = DELIVERY_GATES[gateName];
    const res = runCmd(gate.cmd, gate.args, {
      cwd: ctx.repoRoot,
      env: process.env,
      timeoutMs: 15 * 60_000,
    });
    const stdoutLog = path.join(evidenceSubdir, `${gateName}.stdout.log`);
    const stderrLog = path.join(evidenceSubdir, `${gateName}.stderr.log`);
    fs.writeFileSync(stdoutLog, res.stdout, 'utf8');
    fs.writeFileSync(stderrLog, res.stderr, 'utf8');
    const passed = res.exitCode === 0;
    if (!passed) anyFailed = true;
    results.push({
      gate: gateName,
      command: `${gate.cmd} ${gate.args.join(' ')}`,
      description: gate.description,
      status: passed ? 'pass' : 'fail',
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      logs: { stdout: stdoutLog, stderr: stderrLog },
    });
    if (!passed) break;
  }
  const report = { status: anyFailed ? 'fail' : 'pass', gates: results };
  writeJson(path.join(evidenceSubdir, 'delivery.json'), report);
  if (anyFailed) {
    const failedGate = results.find((r) => r.status === 'fail');
    throw new AssertionFailure(`Delivery gate "${failedGate.gate}" failed with exit ${failedGate.exitCode}`, failedGate);
  }
  return report;
}

function formatTextSummary(summary) {
  const lines = [
    `verify-aw [${summary.command}] status=${summary.status} runId=${summary.runId}`,
    `repoRoot: ${summary.repoRoot}`,
    `cliEntry: ${summary.cliEntry}`,
    `evidenceDir: ${summary.evidenceDir}`,
  ];
  if (summary.error) lines.push(`error: ${summary.error}`);
  for (const [key, val] of Object.entries(summary.sections ?? {})) {
    lines.push(`- ${key}: ${val?.status ?? 'unknown'}`);
  }
  lines.push(`evidencePersistedAfterCleanup: ${summary.evidencePersistedAfterCleanup}`);
  return lines.join('\n') + '\n';
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`Usage error: ${err.message}\n`);
      return EXIT_USAGE;
    }
    throw err;
  }
  if (opts.help) {
    printHelp();
    return EXIT_PASS;
  }

  const runId = makeRunId();
  let repoRoot;
  try {
    repoRoot = findRepoRoot(opts.repoRoot);
  } catch (err) {
    process.stderr.write(`Blocked: ${err.message}\n`);
    return EXIT_BLOCKED;
  }

  const cliEntry = opts.cliEntry
    ? path.resolve(opts.cliEntry)
    : path.join(repoRoot, 'packages/cli/dist/index.js');
  const evidenceDir = opts.evidenceDir
    ? path.resolve(opts.evidenceDir)
    : path.join(repoRoot, '.tmp/verify-aw', runId);
  fs.mkdirSync(evidenceDir, { recursive: true });

  const ctx = { opts, runId, repoRoot, cliEntry, evidenceDir };
  const summary = {
    schemaVersion: 1,
    kind: 'aw-project-verification-run',
    runId,
    timestamp: new Date().toISOString(),
    command: opts.command,
    repoRoot,
    cliEntry,
    evidenceDir,
    status: 'pass',
    sections: {},
    error: null,
    errorDetail: null,
    evidencePersistedAfterCleanup: false,
  };

  let exitCode = EXIT_PASS;
  try {
    if (opts.command === 'doctor') {
      summary.sections.doctor = await runDoctor(ctx);
    } else if (opts.command === 'cli-lifecycle') {
      summary.sections.doctor = await runDoctor(ctx);
      summary.sections.cliLifecycle = await runCliLifecycle(ctx);
    } else if (opts.command === 'tui-pty') {
      summary.sections.doctor = await runDoctor(ctx);
      summary.sections.tuiPty = runTuiPty(ctx);
    } else if (opts.command === 'delivery') {
      summary.sections.doctor = await runDoctor(ctx);
      summary.sections.delivery = runDelivery(ctx);
    } else if (opts.command === 'all') {
      summary.sections.doctor = await runDoctor(ctx);
      summary.sections.cliLifecycle = await runCliLifecycle(ctx);
      summary.sections.tuiPty = runTuiPty(ctx);
    }
  } catch (err) {
    if (err instanceof BlockedError) {
      summary.status = 'blocked';
      summary.error = err.message;
      exitCode = EXIT_BLOCKED;
    } else if (err instanceof AssertionFailure) {
      summary.status = 'fail';
      summary.error = err.message;
      summary.errorDetail = err.detail ?? null;
      exitCode = EXIT_FAIL;
    } else {
      summary.status = 'fail';
      summary.error = err instanceof Error ? err.message : String(err);
      exitCode = EXIT_FAIL;
    }
  }

  const summaryPath = path.join(evidenceDir, 'summary.json');
  writeJson(summaryPath, summary);
  // Post-cleanup evidence retention check
  const reread = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  summary.evidencePersistedAfterCleanup = reread.runId === runId && fs.existsSync(summaryPath);
  writeJson(summaryPath, summary);

  if (opts.format === 'text') {
    process.stdout.write(formatTextSummary(summary));
  } else {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  }
  if (exitCode !== EXIT_PASS) {
    process.stderr.write(`verify-aw [${opts.command}] ${summary.status}: ${summary.error}\n`);
  }
  return exitCode;
}

main().then((code) => {
  process.exitCode = code;
});
