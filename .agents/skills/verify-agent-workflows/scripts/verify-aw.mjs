#!/usr/bin/env node
/**
 * Deterministic real-surface verification runner for the agent-workflows repo.
 *
 * Subcommands:
 *   doctor          Verify repo identity, build freshness, built CLI vs PATH aw, and staged catalog.
 *   cli-lifecycle   Run full isolated CLI help, target policy reset, authoring, config, deploy, generic host managed-command lifecycle, confirmation, and cleanup loop.
 *   command-plugin  Run isolated hostless command-plugin (kind: "command") authoring, install, execution, TOCTOU guard, and removal loop.
 *   subagent-v8     Verify built-in ACP/Pi/Codex Adapter v8, standalone command Adapter v8 linkage, and the 7-verb subagent runtime.
 *   web-feedback    Verify shipped official web-feedback generic managed commands, offline pack (incl. --choices candidateIds/anchor normalization & negative guards), MV3 extension export, loopback receiver (--serve preview & receiver wait), and read-only v1/v2 batch ingest (choices + Markdown attribution suffix, styleTweaks, textOverride, move).
 *   eval-surface    Verify aw dev eval materialize, aw dev eval passthrough (version/--version/--help, config set-target/unset + corrupt reject, --tier & humanSummary, safe regrade, compare & blind JSON, scripted branches, simulator safety and ACP isolation), aw-skill-eval-runner offline-export, verify-eval-runtime-owner, and standalone aw-skill-eval CLI.
 *   web-console     Verify CLI protocol extensions (--dry-run, config patch --value-stdin, --locale, config schema presentation), stateful v2 aw config profile 10-verb lifecycle (incl. stale-tolerant apply, prune, damaged default rebuild, non-active damaged delete & residual key cleanup), isolated-prefix CLI self-update & aw ui restart-required/409 write-blocking loop, aw ui entry/exit boundaries, loopback security/static/shutdown (incl. /api/profiles/:id/prune), and optional headless Chromium (agent-browser) E2E gate (incl. sidebar single-line version pill, on-demand zero-entry /suggestions, compact InlineSuggestions, 3-tier confirmation folding, Profile rail cards, UI prune/rebuild/delete & ConfigWorkspace stale-key cleanup).
 *   delivery        Run selected repo delivery smoke gates serially with persisted logs.
 *   all             Run doctor -> cli-lifecycle -> command-plugin -> subagent-v8 -> web-feedback -> eval-surface -> web-console -> delivery under one unified evidence directory.
 *
 * Exit codes:
 *   0  All executed checks passed
 *   1  One or more verification/product assertions failed
 *   2  Invalid arguments or unknown subcommand
 *   3  Environment prerequisite blocked (missing dist, stale build, missing tool)
 */

import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const EXIT_PASS = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;
const EXIT_BLOCKED = 3;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const ALLOWED_COMMANDS = new Set(['doctor', 'cli-lifecycle', 'command-plugin', 'subagent-v8', 'web-feedback', 'eval-surface', 'web-console', 'delivery', 'all']);
const EXPECTED_PLATFORMS = Object.freeze([
  'codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic',
]);
const NATIVE_PLATFORMS = Object.freeze([
  'codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok',
]);
const PREFERRED_SUBAGENT_NATIVE_TARGETS = Object.freeze([
  'codex', 'claude', 'opencode', 'antigravity', 'pi', 'copilot', 'grok',
]);
const ALLOWED_FORMATS = new Set(['json', 'text']);
const DELIVERY_GATES = Object.freeze({
  'static': { cmd: 'pnpm', args: ['run', 'check:static'], description: 'Unified build-free repo static gate (all check:* guards aggregated by package.json check:static)' },
  'dist': { cmd: 'pnpm', args: ['run', 'test:dist'], description: 'Formal build + Eval/Core/CLI dist contracts, build smoke & browser-use eval contract' },
  'runtime-owner': { cmd: 'pnpm', args: ['run', 'eval:runtime-owner:verify'], description: 'aw-skill-eval-runner Skill closure, minimum agent-skill-eval version, one-way CLI eval-forward import boundary, discover-cli-bin stub parity & aw.skill-eval.v4/v5/v6/v7/v8/v9/v10/v11 command-surface contract check' },
  'role-boundary': { cmd: 'pnpm', args: ['run', 'eval:role-boundary:verify'], description: 'spawn-subagent role-boundary public contract & closure check' },
  'shipped-catalog': { cmd: process.execPath, args: ['scripts/qualification/shipped-catalog-user.mjs'], description: 'Shipped official Catalog 8-platform capability matrix & agent-subagent v8 projection check' },
  'cross-plugin-runtime': { kind: 'builtin', description: 'Cross-plugin runtimeExports + skillRuntimeFiles[].import detached cold install, cacheable:true provider byte-change invalidation, missing-export zero-output failure/recovery, and dev-workflow -> agent-skill-toolkit -> agent-content-toolkit dependency closure & shared-root preservation' },
  'pack': { cmd: 'pnpm', args: ['run', 'test:smoke:pack:cli'], description: '5-package tarball content, 7-edge pinned aw->eval dependency & one-way isolated aw/aw-skill-eval bin and ESM closure smoke' },
  'authoring': { cmd: 'pnpm', args: ['run', 'test:smoke:authoring:external'], description: 'External Workspace v1 authoring -> catalog -> project install smoke' },
  'plugin-scripts': { cmd: 'pnpm', args: ['run', 'test:smoke:plugin-scripts'], description: 'Plugin scripts staging & bundle dependency closure smoke' },
  'publish-catalog': { cmd: 'pnpm', args: ['run', 'test:smoke:publish:catalog'], description: 'Local bare Git remote catalog publish/fetch/provider smoke' },
  'perf-gate': { cmd: 'pnpm', args: ['run', 'test:perf:gate'], description: 'Process-lifecycle + 18 deterministic cross-scope/cold-start perf budget checks + fast unit wall gate' },
});

function printHelp() {
  process.stdout.write(
`Usage: node verify-aw.mjs <command> [options]

Commands:
  doctor           Verify build freshness, built CLI identity vs PATH aw, and official plugins-dist
  cli-lifecycle    Run isolated CLI help, target policy reset, authoring, config gate, deploy, generic host managed-command lifecycle, confirmation, and cleanup loop
  command-plugin   Run isolated hostless command-plugin (kind: "command") authoring, user-only install, command run, and cleanup loop
  subagent-v8      Verify built-in ACP/Pi/Codex Adapter v8, standalone command Adapter v8 linkage, and the 7-verb subagent runtime
  web-feedback     Verify shipped official web-feedback generic managed commands, pack (incl. --choices), MV3 extension export, loopback receiver (--serve preview & receiver wait), and read-only v1/v2 ingest
  eval-surface     Verify aw dev eval materialize, aw dev eval passthrough (2c compare, blind JSON, multi-turn and ACP isolation), runner offline-export, runtime-owner gate & standalone aw-skill-eval offline in an isolated sandbox
  web-console      Verify --dry-run, config patch --value-stdin, --locale/presentation, aw config profile CLI, aw ui loopback server & optional headless Chromium E2E
  delivery         Run selected repo delivery smoke gates serially
  all              Run doctor -> cli-lifecycle -> command-plugin -> subagent-v8 -> web-feedback -> eval-surface -> web-console -> delivery into one evidence directory

Options:
  --repo-root <dir>         Repository root (default: auto-detected upward from cwd then script dir; explicit path fails closed without fallback)
  --cli-entry <path>        Override built CLI entry (default: <repo>/packages/cli/dist/index.js)
  --evidence-dir <dir>      Persist raw logs/receipts here (default: <repo>/.tmp/verify-aw/<run-id>)
  --format <json|text>      Output format on stdout (default: json)
  --build                   Run 'pnpm build' before doctor check
  --ensure-build            Run 'pnpm build:ensure' before doctor check
  --allow-stale-build       Do not block if build-stamp.json differs from working tree
  --native-target <name>    For subagent-v8/all: force native host target (${NATIVE_PLATFORMS.join('|')})
  --require-native-host     For subagent-v8/all: exit 3 (blocked) instead of verified-unreachable if no native host CLI is on PATH
  --browser                 For web-console/all: also run real headless Chromium E2E via agent-browser (marks verified-unreachable if missing)
  --require-browser         For web-console/all: require agent-browser + Chromium and exit 3 (blocked) if missing
  --gates <csv>             For delivery/all: comma list from ${Object.keys(DELIVERY_GATES).join(',')}
                            (default: dist,runtime-owner)
  --keep-sandbox            Keep isolated temp sandbox after cli-lifecycle/command-plugin/subagent-v8/web-feedback/eval-surface/web-console for debugging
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
    nativeTarget: null,
    requireNativeHost: false,
    browser: false,
    requireBrowser: false,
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
    else if (arg === '--native-target') {
      const v = next();
      if (!NATIVE_PLATFORMS.includes(v)) {
        throw new UsageError(`Invalid --native-target "${v}". Expected one of: ${NATIVE_PLATFORMS.join(', ')}`);
      }
      opts.nativeTarget = v;
    } else if (arg === '--require-native-host') opts.requireNativeHost = true;
    else if (arg === '--browser') opts.browser = true;
    else if (arg === '--require-browser') { opts.browser = true; opts.requireBrowser = true; }
    else if (arg === '--gates') {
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
    'home', 'aw', 'codex', 'claude', 'grok', 'copilot', 'pi', 'opencode',
    'xdg-config', 'xdg-data', 'xdg-cache', 'xdg-state',
    'tmp', 'workspace', 'project',
  ];
  for (const d of dirs) fs.mkdirSync(path.join(realRoot, d), { recursive: true });

  const sentinelPath = path.join(realRoot, '.aw-verify-sandbox.json');
  writeJson(sentinelPath, {
    kind: 'aw-verify-sandbox',
    runId,
    pid: process.pid,
    createdAt: new Date().toISOString(),
  });

  const sandboxHome = path.join(realRoot, 'home');
  const sandboxTmp = path.join(realRoot, 'tmp');
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: sandboxHome,
    USERPROFILE: sandboxHome,
    AW_HOME: path.join(realRoot, 'aw'),
    CODEX_HOME: path.join(realRoot, 'codex'),
    CLAUDE_CONFIG_DIR: path.join(realRoot, 'claude'),
    GROK_HOME: path.join(realRoot, 'grok'),
    COPILOT_HOME: path.join(realRoot, 'copilot'),
    PI_CODING_AGENT_DIR: path.join(realRoot, 'pi'),
    OPENCODE_CONFIG_DIR: path.join(realRoot, 'opencode'),
    XDG_CONFIG_HOME: path.join(realRoot, 'xdg-config'),
    XDG_DATA_HOME: path.join(realRoot, 'xdg-data'),
    XDG_CACHE_HOME: path.join(realRoot, 'xdg-cache'),
    XDG_STATE_HOME: path.join(realRoot, 'xdg-state'),
    TMPDIR: sandboxTmp,
    TEMP: sandboxTmp,
    TMP: sandboxTmp,
    GIT_CONFIG_GLOBAL: path.join(realRoot, 'gitconfig'),
    GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : '/dev/null',
    NPM_CONFIG_USERCONFIG: path.join(realRoot, 'npmrc'),
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    CI: '1',
    COPILOT_OFFLINE: 'true',
    COPILOT_AUTO_UPDATE: 'false',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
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
  const [, major, minor, patch, prerelease] =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/u.exec(process.versions.node) ?? [];
  if (!major || prerelease?.split('.').some((id) => !id || /^0\d+$/u.test(id))
    || Number(major) < 22 || (major === '22' && Number(minor) < 12)
    || (major === '22' && minor === '12' && patch === '0' && prerelease)) {
    throw new BlockedError(`Node.js >=22.12.0 required, found ${process.version}`);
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
      if (stamp.schemaVersion !== cacheMod.buildCacheContract.schemaVersion) {
        mismatches.push(`build-stamp schemaVersion ${stamp.schemaVersion} !== ${cacheMod.buildCacheContract.schemaVersion}`);
      }
      if (stamp.inputDigest !== liveInputDigest) mismatches.push('inputDigest changed since last formal build');
      if (stamp.outputDigest !== liveOutputDigest) mismatches.push('outputDigest changed since last formal build');
      if (stamp.cliPackageDigest !== liveCliPkgDigest) mismatches.push('cliPackageDigest changed since last formal build');
    }
    buildFreshness = {
      checked: true,
      fresh: mismatches.length === 0,
      mismatches,
      schemaVersion: stamp?.schemaVersion ?? null,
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

    // Verify workspace link for dynamic @lesliechan721/agent-skill-eval/bin forwarding (catches missing pnpm install after pulling new workspace deps)
    let resolvedEvalBin = null;
    try {
      resolvedEvalBin = createRequire(defaultCliEntry).resolve('@lesliechan721/agent-skill-eval/bin');
    } catch {
      throw new BlockedError(
        'Workspace dependency @lesliechan721/agent-skill-eval is not linked under packages/cli/node_modules. Run \'pnpm install --frozen-lockfile --offline\' first.',
      );
    }
    checks.push({ name: 'workspace.eval-forward-link', status: 'pass', resolvedBin: resolvedEvalBin });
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
    for (const capability of [
      'aw.cli-output.v2',
      'aw.cli-progress.v1',
      'aw.plugin-recovery.v3',
      'aw.network-proxy.v1',
      'aw.plugin-config-multilayer-patch.v1',
      'aw.skill-eval.v7',
      'aw.skill-eval.v8',
      'aw.skill-eval.v9',
      'aw.skill-eval.v10',
      'aw.skill-eval.v11',
    ]) {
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
    let differsFromLocalBuiltCli = true;
    try {
      differsFromLocalBuiltCli = fs.realpathSync(pathAwBin) !== fs.realpathSync(ctx.cliEntry);
    } catch {
      differsFromLocalBuiltCli = true;
    }
    globalAwInfo = {
      presentInPath: true,
      path: pathAwBin,
      versionOutput: pathAwVer.stdout.trim(),
      differsFromLocalBuiltCli,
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

  const execStep = (id, args, { cwd = sandbox.project, env = sandbox.env, input, expectedExit, expectedStatus, expectedCommand }) => {
    const res = runCmd(process.execPath, [ctx.cliEntry, ...args], { cwd, env, input });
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

    // S00: Agent-First CLI Help --help --json contract, 8-platform boundary (Cursor removed), and review --config self-description
    const helpJson = execStep('S00-help-json-contract', [
      'plugin', 'install', '--help', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'help' });
    const targetOption = helpJson.json.data?.options?.find((opt) => typeof opt.flags === 'string' && opt.flags.includes('--target'));
    if (helpJson.json.data?.command !== 'plugin.install'
      || !Array.isArray(targetOption?.choices)
      || targetOption.choices.join(',') !== EXPECTED_PLATFORMS.join(',')) {
      throw new AssertionFailure('S00 help --json did not expose expected plugin.install schema or 8-platform target choices', {
        command: helpJson.json.data?.command,
        targetChoices: targetOption?.choices,
      });
    }
    for (const [stepId, reviewAction] of [
      ['S00a2-review-inspect-help-config', 'inspect'],
      ['S00a3-review-prepare-help-config', 'prepare'],
    ]) {
      const reviewHelp = execStep(stepId, [
        'dev', 'review', reviewAction, '--help', '--json',
      ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'help' });
      const configOpt = reviewHelp.json.data?.options?.find((opt) => opt.flags === '--config <file>');
      const desc = configOpt?.description ?? '';
      if (!desc.includes('keyed by plugin name') || !desc.includes('{ "<plugin>": { "<key>": <value> } }')) {
        throw new AssertionFailure(`${stepId}: dev review ${reviewAction} --help --json missing plugin-keyed --config shape`, {
          configOpt,
        });
      }
    }

    // S00b-S00d: Offline developer guide catalog (8 topics, --with-capabilities, unknown topic exit 2)
    const devGuideList = execStep('S00b-dev-guide-list', [
      'dev', 'guide', '--list', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.guide' });
    const guideTopicIds = (devGuideList.json.data?.items ?? []).map((item) => item.id);
    const expectedGuideTopics = [
      'plugin-basics', 'components', 'config', 'projection',
      'managed-commands', 'native-tools', 'build-sharing', 'catalog-release',
    ];
    if (devGuideList.json.data?.mode !== 'list' || guideTopicIds.join(',') !== expectedGuideTopics.join(',')) {
      throw new AssertionFailure('S00b dev guide --list did not expose expected 8 guide topics', devGuideList.json.data);
    }
    const devGuideShow = execStep('S00c-dev-guide-show-caps', [
      'dev', 'guide', 'plugin-basics', '--with-capabilities', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.guide' });
    if (devGuideShow.json.data?.mode !== 'show'
      || devGuideShow.json.data?.topic?.id !== 'plugin-basics'
      || !devGuideShow.json.data?.topic?.content?.trim()
      || !devGuideShow.json.data?.capabilities
      || Object.keys(devGuideShow.json.data.capabilities).length === 0) {
      throw new AssertionFailure('S00c dev guide plugin-basics --with-capabilities missing topic content or capabilities', devGuideShow.json.data);
    }
    const devGuideUnknown = execStep('S00d-dev-guide-unknown-neg', [
      'dev', 'guide', 'nonexistent-topic', '--json',
    ], { expectedExit: 2, expectedStatus: 'failed', expectedCommand: 'dev.guide' });
    if (!devGuideUnknown.json.diagnostics.some((d) => d.code === 'unknownGuideTopic')) {
      throw new AssertionFailure('S00d expected unknownGuideTopic diagnostic for unknown dev guide topic', devGuideUnknown.json);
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

    // S05b: Passing bare plugin name instead of plugin directory returns actionable hint without raw ENOENT or host path leak
    const missingDirHint = execStep('S05b-plugin-build-missing-dir-hint', [
      'dev', 'plugin', 'build', 'probe-plugin', '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 1, expectedStatus: 'failed', expectedCommand: 'dev.plugin.build' });
    const missingDirMsg = String(missingDirHint.json.diagnostics[0]?.message ?? '');
    if (!missingDirMsg.includes('Plugin directory not found: "probe-plugin"')
      || !missingDirMsg.includes('plugins/probe-plugin')
      || missingDirMsg.includes('ENOENT')
      || missingDirMsg.includes(sandbox.workspace)) {
      throw new AssertionFailure('S05b bare plugin name did not return actionable directory hint without ENOENT/host path leak', {
        message: missingDirMsg,
        diagnostics: missingDirHint.json.diagnostics,
      });
    }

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

    // S08b-S08c: CI-First Catalog workflow generator (init-ci create + existing workflow block)
    const initCi = execStep('S08b-catalog-init-ci', [
      'dev', 'catalog', 'init-ci', '--provider', 'github', '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.init-ci' });
    const workflowFile = initCi.json.data?.workflowPath;
    if (initCi.json.data?.action !== 'created' || !workflowFile || !fs.existsSync(workflowFile)
      || !fs.readFileSync(workflowFile, 'utf8').includes('aw dev catalog publish ci')) {
      throw new AssertionFailure('S08b dev catalog init-ci did not create expected GitHub Actions catalog workflow', initCi.json.data);
    }
    const initCiExists = execStep('S08c-catalog-init-ci-exists-blocked', [
      'dev', 'catalog', 'init-ci', '--provider', 'github', '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'dev.catalog.init-ci' });
    if (!initCiExists.json.diagnostics.some((d) => d.code === 'ciWorkflowAlreadyExists')) {
      throw new AssertionFailure('S08c expected ciWorkflowAlreadyExists when workflow already exists without --force', initCiExists.json);
    }

    // S08d-S08g: Workspace development source lifecycle (unactivated sync blocked -> activate -> sync reused -> deactivate)
    const unactivatedDevSync = execStep('S08d-dev-source-sync-unactivated', [
      'dev', 'source', 'sync', '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'dev.source.sync' });
    if (!unactivatedDevSync.json.diagnostics.some((d) => d.code === 'devSourceNotActivated')) {
      throw new AssertionFailure('S08d expected devSourceNotActivated before dev source activate', unactivatedDevSync.json);
    }
    const devActivate = execStep('S08e-dev-source-activate', [
      'dev', 'source', 'activate', '--workspace-root', sandbox.workspace, '--source-id', 'verify-dev', '--yes', '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.source.activate' });
    if (devActivate.json.data?.source?.id !== 'verify-dev' || devActivate.json.data?.active?.ready !== true) {
      throw new AssertionFailure('S08e dev source activate did not activate verify-dev', devActivate.json.data);
    }
    const devSyncReused = execStep('S08f-dev-source-sync-reused', [
      'dev', 'source', 'sync', '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.source.sync' });
    if (devSyncReused.json.data?.sourceId !== 'verify-dev' || devSyncReused.json.data?.snapshot?.action !== 'reused') {
      throw new AssertionFailure('S08f dev source sync did not reuse current snapshot for verify-dev', devSyncReused.json.data);
    }
    execStep('S08g-dev-source-deactivate', [
      'dev', 'source', 'deactivate', '--workspace-root', sandbox.workspace, '--yes', '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.source.deactivate' });

    // S09-S11: Source add -> sync -> plugin guide -> 8-platform target list -> corrupted preferences fail-closed & --none reset -> target set generic
    execStep('S09-source-add', [
      'source', 'add', 'verify-local', '--path', snapDir, '--no-auto-check', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });

    execStep('S10-source-sync', [
      'source', 'sync', 'verify-local', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });

    // S10b: Active Catalog offline plugin guide (readme-fallback + config.fields.hasDefault)
    const pluginGuide = execStep('S10b-plugin-guide-read', [
      'plugin', 'guide', 'verify-local/probe-plugin', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.guide' });
    const apiKeyField = pluginGuide.json.data?.config?.fields?.find((field) => field.key === 'apiKey');
    if (pluginGuide.json.data?.pluginId !== 'verify-local/probe-plugin'
      || pluginGuide.json.data?.guide?.source !== 'readme-fallback'
      || pluginGuide.json.data?.guide?.untrustedAuthorContent !== true
      || !apiKeyField || apiKeyField.required !== true || apiKeyField.hasDefault !== false || apiKeyField.sensitive !== true) {
      throw new AssertionFailure('S10b plugin guide did not expose expected readme-fallback or apiKey config metadata', pluginGuide.json.data);
    }

    const targetList = execStep('S11a-target-list-platforms', [
      'target', 'list', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.list' });
    const listedPlatforms = (targetList.json.data?.availability ?? []).map((item) => item.id);
    if (listedPlatforms.join(',') !== EXPECTED_PLATFORMS.join(',')) {
      throw new AssertionFailure('S11a target list did not match expected 8 supported platforms', { listedPlatforms });
    }

    const prefsPath = path.join(sandbox.env.AW_HOME, 'deployment-preferences.json');
    fs.writeFileSync(prefsPath, '{invalid-json', 'utf8');
    const corruptedSet = execStep('S11b-corrupted-prefs-blocked', [
      'target', 'set', 'generic', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'target.set' });
    if (!corruptedSet.json.diagnostics.some((d) => d.code === 'deploymentPreferencesInvalid')
      || corruptedSet.json.data?.preferencesChanged !== false) {
      throw new AssertionFailure('S11b expected deploymentPreferencesInvalid fail-closed block on corrupted preferences', corruptedSet.json);
    }

    const resetPrefs = execStep('S11c-corrupted-prefs-reset-none', [
      'target', 'set', '--none', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.set' });
    if (resetPrefs.json.data?.preferencesChanged !== true
      || !Array.isArray(resetPrefs.json.data?.policy?.targets) || resetPrefs.json.data.policy.targets.length !== 0
      || !Array.isArray(resetPrefs.json.data?.policy?.exclusions) || resetPrefs.json.data.policy.exclusions.length !== 0) {
      throw new AssertionFailure('S11c target set --none did not atomically reset corrupted preferences to empty policy', resetPrefs.json.data);
    }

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
    if (node?.execution !== 'applied' || node.delivery?.kind !== 'agent-skills'
      || installedRoot?.summary !== 'ready' || installedRoot?.satisfaction !== 'satisfied') {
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
      || invTarget?.satisfaction !== 'satisfied'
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
    if (!blockedRemove.json.diagnostics.some((d) => d.code === 'confirmationRequired')) {
      throw new AssertionFailure('S16 expected diagnostic code confirmationRequired');
    }
    const retryAction = blockedRemove.json.nextActions.find((a) => a.kind === 'command' && a.requiresConfirmation === true);
    if (!retryAction || !Array.isArray(retryAction.argv)
      || !retryAction.argv.includes('remove') || !retryAction.argv.includes('--json')
      || retryAction.argv.includes('--yes') || retryAction.argv.includes('-y')) {
      throw new AssertionFailure('S16 expected unified confirmation retry nextAction without --yes', blockedRemove.json.nextActions);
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

    // S20: Bare aw help (exit 0) and removed aw tui / aw tui --json (invalidArguments, exit 2)
    const bareHelp = execStep('S20a-bare-aw-help', [], { expectedExit: 0 });
    if (!bareHelp.res.stdout.includes('Usage: aw') || /^\s*tui\b/mu.test(bareHelp.res.stdout)) {
      throw new AssertionFailure('S20a bare aw did not print help without removed tui command', {
        stdout: bareHelp.res.stdout.slice(0, 600),
      });
    }
    const bareJsonHelp = execStep('S20b-bare-aw-json-help', ['--json'], {
      expectedExit: 0, expectedStatus: 'success', expectedCommand: 'help',
    });
    const helpCommands = bareJsonHelp.json.data?.commands;
    if (bareJsonHelp.json.data?.command !== 'aw'
      || !Array.isArray(helpCommands)
      || helpCommands.length === 0
      || helpCommands.some((entry) => entry?.name === 'tui')) {
      throw new AssertionFailure('S20b bare aw --json did not return root help without removed tui command', {
        command: bareJsonHelp.json.data?.command,
        commands: helpCommands?.map((entry) => entry?.name),
      });
    }
    const tuiJson = execStep('S20c-tui-json-removed', ['tui', '--json'], { expectedExit: 2, expectedStatus: 'failed' });
    if (Object.keys(tuiJson.json.data ?? {}).length !== 0
      || !tuiJson.json.diagnostics?.some((d) => d.code === 'invalidArguments')) {
      throw new AssertionFailure('S20c expected invalidArguments diagnostic with empty data {} for removed aw tui --json', {
        data: tuiJson.json.data,
        diagnostics: tuiJson.json.diagnostics,
      });
    }
    const tuiText = execStep('S20d-tui-removed', ['tui'], { expectedExit: 2 });
    if (!`${tuiText.res.stdout}\n${tuiText.res.stderr}`.includes('invalidArguments')) {
      throw new AssertionFailure('S20d expected invalidArguments error for removed aw tui', {
        stdout: tuiText.res.stdout.slice(0, 400),
        stderr: tuiText.res.stderr.slice(0, 400),
      });
    }

    // S21: Platform-agnostic managed commands for kind: "host" plugins on --target generic
    const capsRes = execStep('S21a-dev-plugin-capabilities-generic', [
      'dev', 'plugin', 'capabilities', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.plugin.capabilities' });
    if (!JSON.stringify(capsRes.json.data).includes('aw.managed-commands-generic.v1')) {
      throw new AssertionFailure('S21a dev plugin capabilities missing aw.managed-commands-generic.v1', capsRes.json.data);
    }
    const mcGuide = execStep('S21a2-dev-guide-managed-commands', [
      'dev', 'guide', 'managed-commands', '--with-capabilities', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.guide' });
    if (!JSON.stringify(mcGuide.json.data).includes('aw.managed-commands-generic.v1')) {
      throw new AssertionFailure('S21a2 dev guide managed-commands missing aw.managed-commands-generic.v1', mcGuide.json.data);
    }

    const gcmdWs = path.join(sandbox.root, 'generic-cmd-ws');
    fs.mkdirSync(gcmdWs, { recursive: true });
    execStep('S21b-gcmd-catalog-create', [
      'dev', 'catalog', 'create', '--workspace-root', gcmdWs,
      '--owner-name', 'AW Verify Generic Cmd', '--display-name', 'AW Verify Generic Cmd Catalog', '--json',
    ], { cwd: gcmdWs, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.create' });

    const seedGenericCmdPlugin = (pluginName, manifestObj, cliCode) => {
      const dir = path.join(gcmdWs, 'plugins', pluginName);
      fs.mkdirSync(path.join(dir, '.agents-plugin'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'skills', 'cmd-skill', 'agents'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'commands'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'README.md'), `# ${pluginName}\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'skills', 'cmd-skill', 'README.md'), '# Command Skill\n', 'utf8');
      fs.writeFileSync(
        path.join(dir, 'skills', 'cmd-skill', 'agents', 'openai.yaml'),
        'interface:\n  display_name: "Generic Cmd Skill"\n  short_description: "Verify generic host managed command"\npolicy:\n  allow_implicit_invocation: true\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(dir, 'skills', 'cmd-skill', 'SKILL.md'),
        '---\nname: cmd-skill\ndescription: Verify platform-agnostic managed command on generic target\n---\n\nRun `{{aw.command}} check`.\n',
        'utf8',
      );
      fs.writeFileSync(path.join(dir, 'commands', 'cli.mjs'), cliCode, 'utf8');
      writeJson(path.join(dir, '.agents-plugin', 'plugin.json'), manifestObj);
      return dir;
    };

    const commonCmdDir = seedGenericCmdPlugin('common-cmd-probe', {
      schemaVersion: 4,
      kind: 'host',
      name: 'common-cmd-probe',
      version: '0.1.0',
      description: 'Host plugin with platform-agnostic managed command on generic target',
      platforms: ['codex', 'generic'],
      skills: './skills',
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
      requires: {
        aw: {
          capabilities: [
            'aw.managed-commands.v3',
            'aw.managed-commands-generic.v1',
            'aw.plugin-config.v5',
            'aw.installed-runtime-config.v2',
          ],
        },
      },
      config: {
        schemaVersion: 5,
        fields: {
          greeting: {
            title: 'Greeting',
            type: 'string',
            required: false,
            default: 'v1',
            description: 'Common runtime config value for generic command probe',
          },
        },
      },
      command: {
        sourceDir: './commands',
        mode: 'static',
        runtimeConfig: { scope: 'common', keys: ['greeting'] },
        routes: {
          subcommands: [
            { name: 'check', runner: 'node', entry: 'cli.mjs', args: ['check'] },
          ],
        },
      },
      extensions: {
        permissions: [
          { name: 'probe-read', allow: [{ argsPrefix: ['check'] }] },
        ],
      },
    }, [
      "import { readCommandRuntimeConfig } from './.aw/command-runtime-config.mjs';",
      "const cfg = await readCommandRuntimeConfig({ from: import.meta.url, keys: ['greeting'] });",
      'console.log(JSON.stringify({ ok: true, greeting: cfg.values?.greeting ?? null, scope: cfg.scope ?? null }));',
      '',
    ].join('\n'));

    execStep('S21c-gcmd-validate-pass', [
      'dev', 'plugin', 'validate', commonCmdDir, '--workspace-root', gcmdWs, '--json',
    ], { cwd: gcmdWs, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.plugin.validate' });

    // Authoring guards: scope=platform + generic is accepted with aw.managed-commands-generic.v1; explicit agentOverrides.generic is rejected
    const platScopeDir = seedGenericCmdPlugin('platform-scope-generic-probe', {
      schemaVersion: 4,
      kind: 'host',
      name: 'platform-scope-generic-probe',
      version: '0.1.0',
      description: 'Valid platform scope with generic command target',
      platforms: ['codex', 'generic'],
      skills: './skills',
      marketplace: { category: 'workflow', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      requires: {
        aw: {
          capabilities: [
            'aw.managed-commands.v3',
            'aw.managed-commands-generic.v1',
            'aw.plugin-config.v5',
            'aw.installed-runtime-config.v2',
          ],
        },
      },
      config: {
        schemaVersion: 5,
        fields: { greeting: { title: 'Greeting', type: 'string', required: false, default: 'v1', description: 'Test' } },
      },
      command: {
        sourceDir: './commands',
        mode: 'static',
        platforms: ['codex', 'generic'],
        runtimeConfig: { scope: 'platform', keys: ['greeting'] },
        routes: { subcommands: [{ name: 'check', runner: 'node', entry: 'cli.mjs' }] },
      },
    }, 'console.log("{}")\n');
    execStep('S21c2-gcmd-accept-platform-scope-generic', [
      'dev', 'plugin', 'validate', platScopeDir, '--workspace-root', gcmdWs, '--json',
    ], { cwd: gcmdWs, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.plugin.validate' });

    const badPermDir = seedGenericCmdPlugin('bad-generic-perm', {
      schemaVersion: 4,
      kind: 'host',
      name: 'bad-generic-perm',
      version: '0.1.0',
      description: 'Invalid explicit generic permission override',
      platforms: ['codex', 'generic'],
      skills: './skills',
      marketplace: { category: 'workflow', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      command: {
        sourceDir: './commands',
        mode: 'static',
        routes: { subcommands: [{ name: 'check', runner: 'node', entry: 'cli.mjs' }] },
      },
      extensions: {
        permissions: [{
          name: 'bad-perm',
          allow: [{ argsPrefix: ['check'] }],
          agentOverrides: { generic: { allow: [{ argsPrefix: ['check'] }] } },
        }],
      },
    }, 'console.log("{}")\n');
    const badPermVal = execStep('S21c3-gcmd-reject-generic-perm-override', [
      'dev', 'plugin', 'validate', badPermDir, '--workspace-root', gcmdWs, '--json',
    ], { cwd: gcmdWs, expectedExit: 1, expectedStatus: 'failed', expectedCommand: 'dev.plugin.validate' });
    if (!/generic/i.test(badPermVal.res.stdout) || !/permission|agentOverrides/i.test(badPermVal.res.stdout)) {
      throw new AssertionFailure('S21c3 expected validation error rejecting explicit agentOverrides.generic', badPermVal.json);
    }
    fs.rmSync(platScopeDir, { recursive: true, force: true });
    fs.rmSync(badPermDir, { recursive: true, force: true });

    const gcmdCatBuild = execStep('S21d-gcmd-catalog-build', [
      'dev', 'catalog', 'build', '--workspace-root', gcmdWs, '--json',
    ], { cwd: gcmdWs, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.build' });
    const gcmdSnapDir = gcmdCatBuild.json.data?.outputRoot;
    const builtCommonManifest = JSON.parse(
      fs.readFileSync(path.join(gcmdSnapDir, 'plugins', 'common-cmd-probe', '.agents-plugin', 'plugin.json'), 'utf8'),
    );
    const builtCmdPlatforms = new Set(builtCommonManifest.command?.platforms ?? []);
    if (!builtCmdPlatforms.has('codex') || !builtCmdPlatforms.has('generic')
      || !builtCommonManifest.requires?.aw?.capabilities?.includes('aw.managed-commands-generic.v1')) {
      throw new AssertionFailure('S21d built manifest did not expand omitted command.platforms to include generic or derive aw.managed-commands-generic.v1', builtCommonManifest);
    }

    execStep('S21e1-gcmd-source-add', [
      'source', 'add', 'generic-cmd-local', '--path', gcmdSnapDir, '--no-auto-check', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });
    execStep('S21e2-gcmd-source-sync', [
      'source', 'sync', 'generic-cmd-local', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });

    const gcmdSelector = 'generic-cmd-local/common-cmd-probe';
    const gcmdSkillPath = path.join(sandbox.project, '.agents', 'skills', 'cmd-skill', 'SKILL.md');
    const gcmdBlockedInstall = execStep('S21f0-gcmd-install-no-yes-blocked', [
      'plugin', 'install', gcmdSelector, '--scope', 'project', '--target', 'generic', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'plugin.install' });
    if (!gcmdBlockedInstall.json.diagnostics.some((d) => d.code === 'confirmationRequired') || fs.existsSync(gcmdSkillPath)) {
      throw new AssertionFailure('S21f0 expected confirmationRequired block without --yes when introducing generic host managed command routes', gcmdBlockedInstall.json);
    }

    const gcmdInstalled = execStep('S21f-gcmd-install-generic', [
      'plugin', 'install', gcmdSelector, '--scope', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    if (!gcmdInstalled.json.data?.commandResults?.some((c) => c.selector === gcmdSelector && c.state === 'completed')) {
      throw new AssertionFailure('S21f generic install did not publish completed commandResults', gcmdInstalled.json.data);
    }
    const expandedSkillBody = fs.readFileSync(gcmdSkillPath, 'utf8');
    if (!expandedSkillBody.includes(`aw command run ${gcmdSelector} --`) || expandedSkillBody.includes('{{aw.command}}')) {
      throw new AssertionFailure('S21f deployed generic SKILL.md did not expand {{aw.command}} to two-segment selector', { expandedSkillBody });
    }
    if (fs.existsSync(path.join(sandbox.env.AW_HOME, 'platforms', 'generic', 'permission-ownership'))) {
      throw new AssertionFailure('S21f generic install must skip structured permission projection');
    }

    const gcmdShow = execStep('S21f2-gcmd-command-show', [
      'command', 'show', gcmdSelector, '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.show' });
    const gcmdRec = gcmdShow.json.data?.commands?.[0];
    if (gcmdRec?.availability !== 'ready' || gcmdRec?.pluginKind !== 'host'
      || gcmdRec?.runtimeConfigScope !== 'common' || gcmdRec?.requiresPlatformContext !== false
      || !gcmdRec?.resourceRoot || !fs.existsSync(gcmdRec.resourceRoot)) {
      throw new AssertionFailure('S21f2 command show did not expose ready host common command package on disk', gcmdRec);
    }

    const gcmdRunV1 = execStep('S21f3-gcmd-command-run-v1', [
      'command', 'run', gcmdSelector, '--', 'check',
    ], { expectedExit: 0 });
    let gcmdRunV1Json;
    try { gcmdRunV1Json = JSON.parse(gcmdRunV1.res.stdout); } catch { gcmdRunV1Json = null; }
    if (gcmdRunV1Json?.ok !== true || gcmdRunV1Json?.greeting !== 'v1' || gcmdRunV1Json?.scope !== 'common') {
      throw new AssertionFailure('S21f3 command run did not return expected common config v1 payload', { stdout: gcmdRunV1.res.stdout });
    }

    // S21g: plugin sync, plugin sync --rebuild, and command package sync on generic
    execStep('S21g1-gcmd-plugin-sync', [
      'plugin', 'sync', '--context', 'project', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.sync' });
    execStep('S21g2-gcmd-plugin-rebuild', [
      'plugin', 'sync', gcmdSelector, '--context', 'project', '--target', 'generic', '--rebuild', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.sync' });
    execStep('S21g3-gcmd-package-sync', [
      'command', 'package', 'sync', gcmdSelector, '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.package.sync' });
    const rebuiltSkillBody = fs.readFileSync(gcmdSkillPath, 'utf8');
    if (!rebuiltSkillBody.includes(`aw command run ${gcmdSelector} --`) || rebuiltSkillBody.includes('{{aw.command}}')) {
      throw new AssertionFailure('S21g2 rebuilt generic SKILL.md lost {{aw.command}} expansion', { rebuiltSkillBody });
    }

    // S21h: Shared common config apply vs --platform generic non-mutation guard
    execStep('S21h1-gcmd-config-set-common', [
      'plugin', 'config', 'set', gcmdSelector, 'greeting', '--value-json', '"v2"', '--context', 'user', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.set' });
    execStep('S21h2-gcmd-config-apply-common', [
      'plugin', 'config', 'apply', gcmdSelector, '--context', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.apply' });
    const gcmdRunV2 = execStep('S21h3-gcmd-command-run-v2', [
      'command', 'run', gcmdSelector, '--', 'check',
    ], { expectedExit: 0 });
    let gcmdRunV2Json;
    try { gcmdRunV2Json = JSON.parse(gcmdRunV2.res.stdout); } catch { gcmdRunV2Json = null; }
    if (gcmdRunV2Json?.ok !== true || gcmdRunV2Json?.greeting !== 'v2' || gcmdRunV2Json?.scope !== 'common') {
      throw new AssertionFailure('S21h3 config apply on generic did not refresh shared common command runtime config to v2', { stdout: gcmdRunV2.res.stdout });
    }
    execStep('S21h4-gcmd-config-set-platform-generic', [
      'plugin', 'config', 'set', gcmdSelector, 'greeting', '--platform', 'generic', '--value-json', '"v3-ignored"', '--context', 'user', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.set' });
    execStep('S21h5-gcmd-config-apply-platform-generic', [
      'plugin', 'config', 'apply', gcmdSelector, '--platform', 'generic', '--context', 'user', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.apply' });
    const gcmdRunAfterPlatGeneric = execStep('S21h6-gcmd-command-run-unchanged', [
      'command', 'run', gcmdSelector, '--', 'check',
    ], { expectedExit: 0 });
    let gcmdRunAfterPlatJson;
    try { gcmdRunAfterPlatJson = JSON.parse(gcmdRunAfterPlatGeneric.res.stdout); } catch { gcmdRunAfterPlatJson = null; }
    if (gcmdRunAfterPlatJson?.greeting !== 'v2') {
      throw new AssertionFailure('S21h6 config apply --platform generic unexpectedly mutated shared common command snapshot', { stdout: gcmdRunAfterPlatGeneric.res.stdout });
    }

    // S21i: Portable offline export boundary (dev skill export --platform generic MUST fail closed with commandReferenceInvalid)
    const gcmdExportDir = path.join(sandbox.root, 'gcmd-portable-export');
    const gcmdExport = execStep('S21i-gcmd-skill-export-rejected', [
      'dev', 'skill', 'export', gcmdSelector,
      '--platform', 'generic', '--scope', 'project', '--out', gcmdExportDir, '--json',
    ], { expectedExit: 1, expectedStatus: 'failed', expectedCommand: 'dev.skill.export' });
    if (!gcmdExport.json.diagnostics.some((d) => d.code === 'commandReferenceInvalid')
      || fs.existsSync(gcmdExportDir)) {
      throw new AssertionFailure('S21i dev skill export --platform generic must fail closed with commandReferenceInvalid and zero output dir', {
        json: gcmdExport.json,
        exportDirExists: fs.existsSync(gcmdExportDir),
      });
    }

    // S21j-S21k: Normal host plugin remove cleans generic skill outputs while RETAINING shared managed command package
    execStep('S21j-gcmd-plugin-remove-retains-pkg', [
      'plugin', 'remove', gcmdSelector, '--scope', 'project', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });
    if (fs.existsSync(gcmdSkillPath)) {
      throw new AssertionFailure('S21j plugin remove did not delete generic SKILL.md');
    }
    const gcmdShowRetained = execStep('S21k1-gcmd-show-retained-after-remove', [
      'command', 'show', gcmdSelector, '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.show' });
    const retainedRoot = gcmdShowRetained.json.data?.commands?.[0]?.resourceRoot;
    if (gcmdShowRetained.json.data?.commands?.[0]?.availability !== 'ready' || !retainedRoot || !fs.existsSync(retainedRoot)) {
      throw new AssertionFailure('S21k1 normal host plugin remove unexpectedly deleted shared managed command package', gcmdShowRetained.json.data);
    }
    const gcmdRunRetained = execStep('S21k2-gcmd-run-retained-after-remove', [
      'command', 'run', gcmdSelector, '--', 'check',
    ], { expectedExit: 0 });
    let gcmdRunRetainedJson;
    try { gcmdRunRetainedJson = JSON.parse(gcmdRunRetained.res.stdout); } catch { gcmdRunRetainedJson = null; }
    if (gcmdRunRetainedJson?.ok !== true || gcmdRunRetainedJson?.greeting !== 'v2') {
      throw new AssertionFailure('S21k2 retained shared command package failed to run after host plugin remove', { stdout: gcmdRunRetained.res.stdout });
    }

    // S21l-S21m: Explicit command package remove deletes shared command package
    execStep('S21l-gcmd-package-remove', [
      'command', 'package', 'remove', gcmdSelector, '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.package.remove' });
    if (fs.existsSync(retainedRoot)) {
      throw new AssertionFailure('S21l command package remove left resourceRoot on disk', { retainedRoot });
    }
    const gcmdShowAfterPkgRemove = execStep('S21m-gcmd-show-not-found', [
      'command', 'show', gcmdSelector, '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'command.show' });
    if (!gcmdShowAfterPkgRemove.json.diagnostics.some((d) => d.code === 'commandNotFound')) {
      throw new AssertionFailure('S21m expected commandNotFound after command package remove', gcmdShowAfterPkgRemove.json);
    }

    // S22: Omitted-plugin project output cleanup (aw plugin remove --only outputs --scope project)
    // Covers invalid argument combinations, read-only AW_HOME --dry-run zero-write, confirmation gate,
    // main path + foreign leaf symlink preservation, clean no-op, offline corrupt single-marker partial
    // isolation (exit 4), and noTargetsEnabled guard.
    const omitNoOnly = execStep('S22a1-omitted-remove-without-only-outputs-exit2', [
      'plugin', 'remove', '--scope', 'project', '--json',
    ], { expectedExit: 2, expectedStatus: 'failed', expectedCommand: 'plugin.remove' });
    if (!omitNoOnly.json.diagnostics.some((d) => d.code === 'missingArgument')) {
      throw new AssertionFailure('S22a1 expected missingArgument when omitting plugins without --only outputs', omitNoOnly.json);
    }
    const omitUserScope = execStep('S22a2-omitted-remove-user-scope-exit2', [
      'plugin', 'remove', '--only', 'outputs', '--scope', 'user', '--json',
    ], { expectedExit: 2, expectedStatus: 'failed', expectedCommand: 'plugin.remove' });
    if (!omitUserScope.json.diagnostics.some((d) => d.code === 'missingArgument')) {
      throw new AssertionFailure('S22a2 expected missingArgument when omitting plugins with --scope user', omitUserScope.json);
    }
    const omitForce = execStep('S22a3-omitted-remove-force-exit2', [
      'plugin', 'remove', '--only', 'outputs', '--scope', 'project', '--force', '--json',
    ], { expectedExit: 2, expectedStatus: 'failed', expectedCommand: 'plugin.remove' });
    if (!omitForce.json.diagnostics.some((d) => d.code === 'invalidOptionValue')) {
      throw new AssertionFailure('S22a3 expected invalidOptionValue when combining omitted plugins with --force', omitForce.json);
    }

    // S22b: Re-install probe-plugin to project and plant a markerless foreign leaf symlink under .agents/skills
    execStep('S22b-reinstall-probe-for-omitted-cleanup', [
      'plugin', 'install', 'verify-local/probe-plugin', '--scope', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    if (!fs.existsSync(deployedSkillPath) || !fs.existsSync(ownerMarkerPath)) {
      throw new AssertionFailure('S22b re-install did not materialize probe-skill and owner marker');
    }
    const intentsBeforeOmit = fs.readFileSync(intentsPath, 'utf8');
    const foreignLeafTargetDir = path.join(sandbox.root, 'foreign-leaf-target');
    const foreignLeafTargetFile = path.join(foreignLeafTargetDir, 'SKILL.md');
    const foreignLeafContent = '---\nname: foreign-leaf-skill\ndescription: Markerless foreign leaf symlink target\n---\nDO NOT MODIFY\n';
    fs.mkdirSync(foreignLeafTargetDir, { recursive: true });
    fs.writeFileSync(foreignLeafTargetFile, foreignLeafContent, 'utf8');
    const foreignLeafLink = path.join(sandbox.project, '.agents', 'skills', 'foreign-leaf-skill');
    fs.symlinkSync(foreignLeafTargetDir, foreignLeafLink, process.platform === 'win32' ? 'junction' : 'dir');

    // S22c1: Omitted-plugin --dry-run preview (preference targets, zero writes)
    const omitDryRun = execStep('S22c1-omitted-remove-dry-run', [
      'plugin', 'remove', '--only', 'outputs', '--scope', 'project', '--dry-run', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });
    if (omitDryRun.json.data?.dryRun !== true
      || omitDryRun.json.data?.request?.targetOrigin !== 'preference'
      || omitDryRun.json.data?.confirmation?.required !== true
      || Object.values(omitDryRun.json.data?.changes ?? {}).some((v) => v !== 'none')
      || !fs.existsSync(deployedSkillPath)) {
      throw new AssertionFailure('S22c1 omitted remove --dry-run violated zero-write preview contract', omitDryRun.json.data);
    }

    // S22c2: Omitted-plugin --dry-run zero-write on read-only AW_HOME parent
    const roParent = path.join(sandbox.root, 'ro-aw-parent');
    const roAwHome = path.join(roParent, 'aw');
    fs.mkdirSync(roParent, { recursive: true });
    const usePosixReadOnly = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
    if (usePosixReadOnly) fs.chmodSync(roParent, 0o555);
    try {
      const omitRoDry = execStep('S22c2-omitted-remove-dry-run-ro-aw-home', [
        'plugin', 'remove', '--only', 'outputs', '--scope', 'project', '--target', 'generic', '--dry-run', '--json',
      ], {
        env: { ...sandbox.env, AW_HOME: roAwHome },
        expectedExit: 0,
        expectedStatus: 'success',
        expectedCommand: 'plugin.remove',
      });
      if (omitRoDry.json.data?.dryRun !== true
        || omitRoDry.json.data?.changes?.outputs !== 'none'
        || fs.existsSync(roAwHome)
        || !fs.existsSync(deployedSkillPath)) {
        throw new AssertionFailure('S22c2 omitted remove --dry-run wrote to AW_HOME or mutated outputs', omitRoDry.json.data);
      }
    } finally {
      if (usePosixReadOnly) fs.chmodSync(roParent, 0o755);
    }

    // S22d: Omitted-plugin confirmation gate without --yes (exit 3, omitted argv preserved in nextActions)
    const omitBlocked = execStep('S22d-omitted-remove-no-yes-blocked', [
      'plugin', 'remove', '--only', 'outputs', '--scope', 'project', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'plugin.remove' });
    const omitRetry = omitBlocked.json.nextActions.find((a) => a.kind === 'command' && a.requiresConfirmation === true);
    const expectedOmitArgv = ['aw', 'plugin', 'remove', '--scope', 'project', '--only', 'outputs', '--json'];
    if (omitBlocked.json.data?.confirmation?.required !== true
      || omitBlocked.json.data?.confirmation?.provided !== false
      || !omitBlocked.json.diagnostics.some((d) => d.code === 'confirmationRequired')
      || !omitRetry
      || JSON.stringify(omitRetry.argv) !== JSON.stringify(expectedOmitArgv)
      || !fs.existsSync(deployedSkillPath)) {
      throw new AssertionFailure('S22d omitted remove confirmation gate/nextActions contract failed', {
        confirmation: omitBlocked.json.data?.confirmation,
        nextActions: omitBlocked.json.nextActions,
      });
    }

    // S22e: Confirmed omitted-plugin main path removes owned outputs while preserving intents, foreign files & foreign leaf symlink
    const omitConfirmed = execStep('S22e-omitted-remove-confirmed', [
      'plugin', 'remove', '--only', 'outputs', '--scope', 'project', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });
    if (omitConfirmed.json.data?.changes?.outputs !== 'changed'
      || omitConfirmed.json.data?.changes?.requirements !== 'none'
      || fs.existsSync(deployedSkillPath)
      || fs.existsSync(ownerMarkerPath)) {
      throw new AssertionFailure('S22e confirmed omitted remove did not clean owned project outputs', omitConfirmed.json.data);
    }
    if (fs.readFileSync(intentsPath, 'utf8') !== intentsBeforeOmit) {
      throw new AssertionFailure('S22e omitted remove altered plugin-intents.json');
    }
    if (!fs.existsSync(foreignSkillPath)
      || fs.readFileSync(foreignSkillPath, 'utf8') !== foreignContent
      || !fs.lstatSync(foreignLeafLink).isSymbolicLink()
      || fs.readFileSync(foreignLeafTargetFile, 'utf8') !== foreignLeafContent) {
      throw new AssertionFailure('S22e omitted remove violated foreign file or markerless leaf symlink boundary');
    }

    // S22f: Idempotent clean-project no-op without --yes (exit 0, changes.outputs === "none")
    const omitNoop = execStep('S22f-omitted-remove-clean-noop', [
      'plugin', 'remove', '--only', 'outputs', '--scope', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });
    if (omitNoop.json.data?.changes?.outputs !== 'none'
      || !Array.isArray(omitNoop.json.data?.nodeResults)
      || omitNoop.json.data.nodeResults.length !== 0) {
      throw new AssertionFailure('S22f clean project omitted remove did not return idempotent no-op', omitNoop.json.data);
    }

    // S22g: Offline corrupt single owner marker partial isolation (exit 4, status: "partial")
    execStep('S22g1-sync-probe-before-partial', [
      'plugin', 'sync', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.sync' });
    if (!fs.existsSync(deployedSkillPath) || !fs.existsSync(ownerMarkerPath)) {
      throw new AssertionFailure('S22g1 plugin sync did not restore probe-skill');
    }
    // S22g1b-S22g1c: Single-platform invalid config root isolation (42639e0f3):
    // 1) Full-scope `plugin status` isolates broken sibling roots into deduplicated platform-scoped
    //    `platformConfigRootInvalid` diagnostics (exit 4, partial) while still observing healthy `generic` as ready.
    // 2) Explicit `--target generic` scoped dry-run excludes unselected broken platforms entirely (exit 0, zero root errors).
    const brokenSiblingRootsEnv = {
      ...sandbox.env,
      PI_CODING_AGENT_DIR: 'file:///path/%ZZ',
      GROK_HOME: 'rel-grok',
      COPILOT_HOME: 'rel-copilot',
    };
    const siblingRootStatus = execStep('S22g1b-invalid-sibling-platform-root-partial', [
      'plugin', 'status', '--context', 'project', '--json',
    ], {
      env: brokenSiblingRootsEnv,
      expectedExit: 4,
      expectedStatus: 'partial',
      expectedCommand: 'plugin.status',
    });
    const genericTargetResult = siblingRootStatus.json.data?.inventory
      ?.find((item) => item.pluginId === 'verify-local/probe-plugin')
      ?.targetResults?.find((tr) => tr.target === 'generic');
    const rootInvalidTargets = (siblingRootStatus.json.diagnostics ?? [])
      .filter((d) => d.code === 'stateInventoryFailed' && d.detail?.reasonCode === 'platformConfigRootInvalid')
      .map((d) => d.subject?.target)
      .sort();
    if (genericTargetResult?.summary !== 'ready'
      || genericTargetResult?.satisfaction !== 'satisfied'
      || (siblingRootStatus.json.diagnostics ?? []).length !== 3
      || JSON.stringify(rootInvalidTargets) !== JSON.stringify(['copilot', 'grok', 'pi'])) {
      throw new AssertionFailure('S22g1b expected partial status preserving ready generic while deduplicating platformConfigRootInvalid for copilot/grok/pi', {
        genericTargetResult,
        diagnostics: siblingRootStatus.json.diagnostics,
      });
    }
    const scopedDryRun = execStep('S22g1c-explicit-target-excludes-broken-siblings', [
      'plugin', 'remove', '--only', 'outputs', '--scope', 'project', '--target', 'generic', '--dry-run', '--json',
    ], {
      env: brokenSiblingRootsEnv,
      expectedExit: 0,
      expectedStatus: 'success',
      expectedCommand: 'plugin.remove',
    });
    if (scopedDryRun.json.data?.dryRun !== true
      || (scopedDryRun.json.diagnostics ?? []).some((d) => d.code === 'stateInventoryFailed')) {
      throw new AssertionFailure('S22g1c explicit --target generic dry-run leaked errors from unselected broken platform roots', scopedDryRun.json);
    }
    const corruptSkillDir = path.join(sandbox.project, '.agents', 'skills', 'corrupt-owner-probe');
    const corruptSkillFile = path.join(corruptSkillDir, 'SKILL.md');
    const corruptMarkerPath = path.join(corruptSkillDir, '.agent-workflows-owner.json');
    const corruptSkillBody = '---\nname: corrupt-owner-probe\ndescription: Corrupt owner isolation fixture\n---\nBody\n';
    const corruptMarkerPayload = JSON.stringify({
      schemaVersion: 1,
      owner: 'agent-workflows',
      kind: 'portable-skill',
      pluginId: 'BAD/corrupt-probe',
      logicalIdentity: 'fixture',
      platform: 'generic',
      scope: 'project',
      skill: 'corrupt-owner-probe',
    }, null, 2) + '\n';
    fs.mkdirSync(corruptSkillDir, { recursive: true });
    fs.writeFileSync(corruptSkillFile, corruptSkillBody, 'utf8');
    fs.writeFileSync(corruptMarkerPath, corruptMarkerPayload, 'utf8');

    const offlineAwHome = path.join(sandbox.root, 'offline-partial-aw');
    const omitPartial = execStep('S22g2-omitted-remove-corrupt-marker-partial', [
      'plugin', 'remove', '--only', 'outputs', '--scope', 'project', '--target', 'generic', '--yes', '--json',
    ], {
      env: { ...sandbox.env, AW_HOME: offlineAwHome },
      expectedExit: 4,
      expectedStatus: 'partial',
      expectedCommand: 'plugin.remove',
    });
    const diagCodes = omitPartial.json.diagnostics.map((d) => d.code);
    const hasCorruptDiag = omitPartial.json.diagnostics.some((d) =>
      d.code === 'stateInventoryFailed'
      && typeof d.detail?.path === 'string'
      && path.resolve(d.detail.path) === path.resolve(corruptMarkerPath));
    if (!hasCorruptDiag
      || diagCodes.includes('projectSelectionInvalid')
      || omitPartial.json.data?.changes?.outputs !== 'changed'
      || fs.existsSync(deployedSkillPath)
      || !fs.existsSync(corruptSkillFile)
      || fs.readFileSync(corruptMarkerPath, 'utf8') !== corruptMarkerPayload
      || !fs.existsSync(foreignSkillPath)
      || fs.readFileSync(foreignSkillPath, 'utf8') !== foreignContent
      || !fs.lstatSync(foreignLeafLink).isSymbolicLink()
      || fs.readFileSync(foreignLeafTargetFile, 'utf8') !== foreignLeafContent) {
      throw new AssertionFailure('S22g2 offline corrupt owner marker partial isolation check failed', {
        diagnostics: omitPartial.json.diagnostics,
        changes: omitPartial.json.data?.changes,
      });
    }

    // S22h: Omitted-plugin without --target and without enabled preferences blocks with noTargetsEnabled (exit 3)
    const noTargetsAwHome = path.join(sandbox.root, 'no-targets-aw');
    const omitNoTargets = execStep('S22h-omitted-remove-no-targets-blocked', [
      'plugin', 'remove', '--only', 'outputs', '--scope', 'project', '--dry-run', '--json',
    ], {
      env: { ...sandbox.env, AW_HOME: noTargetsAwHome },
      expectedExit: 3,
      expectedStatus: 'blocked',
      expectedCommand: 'plugin.remove',
    });
    if (omitNoTargets.json.data?.dryRun !== true
      || !omitNoTargets.json.diagnostics.some((d) => d.code === 'noTargetsEnabled')
      || fs.existsSync(noTargetsAwHome)) {
      throw new AssertionFailure('S22h expected blocked noTargetsEnabled with zero AW_HOME writes', omitNoTargets.json);
    }

    // S22i: Clean up planted fixtures and project requirements
    fs.rmSync(corruptSkillDir, { recursive: true, force: true });
    fs.unlinkSync(foreignLeafLink);
    execStep('S22i-cleanup-omitted-probe-requirements', [
      'plugin', 'remove', 'verify-local/probe-plugin', '--scope', 'project', '--only', 'requirements', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });

    // S23: Dependency-selector sync, plain sync damaged auto-repair (without --rebuild),
    // and partial hard-blocked sync --dry-run (exit 4 / proceedable / skippedBlockedTargets)
    // + --progress-jsonl initial pending & skipped(reasonCode) frame stream.
    const syncWs = path.join(sandbox.root, 'sync-gap-workspace');
    fs.mkdirSync(syncWs, { recursive: true });
    execStep('S23a1-sync-gap-catalog-create', [
      'dev', 'catalog', 'create', '--workspace-root', syncWs,
      '--owner-name', 'AW Verify Sync', '--display-name', 'AW Verify Sync Catalog', '--json',
    ], { cwd: syncWs, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.create' });
    const seedSimpleSkillPlugin = (pluginName, skillName, extraManifest = {}) => {
      const dir = path.join(syncWs, 'plugins', pluginName);
      fs.mkdirSync(path.join(dir, '.agents-plugin'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'skills', skillName, 'agents'), { recursive: true });
      writeJson(path.join(dir, '.agents-plugin', 'plugin.json'), {
        schemaVersion: 4,
        kind: 'host',
        name: pluginName,
        version: '0.1.0',
        description: `Isolated sync verification plugin ${pluginName}`,
        platforms: ['codex', 'generic'],
        skills: './skills',
        marketplace: { category: 'workflow', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
        ...extraManifest,
      });
      fs.writeFileSync(
        path.join(dir, 'skills', skillName, 'agents', 'openai.yaml'),
        `interface:\n  display_name: "${skillName}"\n  short_description: "Sync verification skill for ${pluginName}"\npolicy:\n  allow_implicit_invocation: true\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(dir, 'skills', skillName, 'README.md'),
        `# ${skillName}\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(dir, 'skills', skillName, 'SKILL.md'),
        `---\nname: ${skillName}\ndescription: Sync verification skill for ${pluginName}\n---\n\n# ${skillName}\n\nVerified payload for ${pluginName}.\n`,
        'utf8',
      );
      fs.writeFileSync(path.join(dir, 'README.md'), `# ${pluginName}\n`, 'utf8');
    };
    seedSimpleSkillPlugin('dep-base', 'dep-base-skill');
    seedSimpleSkillPlugin('dep-parent', 'dep-parent-skill', { dependencies: ['dep-base'] });
    seedSimpleSkillPlugin('indep-peer', 'indep-peer-skill');

    const syncCatBuild = execStep('S23a2-sync-gap-catalog-build', [
      'dev', 'catalog', 'build', '--workspace-root', syncWs, '--json',
    ], { cwd: syncWs, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.build' });
    const syncSnapDir = syncCatBuild.json.data?.outputRoot;
    execStep('S23a3-sync-gap-source-add', [
      'source', 'add', 'sync-gap-local', '--path', syncSnapDir, '--no-auto-check', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });
    execStep('S23a4-sync-gap-source-sync', [
      'source', 'sync', 'sync-gap-local', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });

    const depBaseId = 'sync-gap-local/dep-base';
    const depParentId = 'sync-gap-local/dep-parent';
    const indepPeerId = 'sync-gap-local/indep-peer';
    const depBaseSkillDir = path.join(sandbox.project, '.agents', 'skills', 'dep-base-skill');
    const depBaseSkillPath = path.join(depBaseSkillDir, 'SKILL.md');
    const depParentSkillPath = path.join(sandbox.project, '.agents', 'skills', 'dep-parent-skill', 'SKILL.md');
    const indepPeerSkillPath = path.join(sandbox.project, '.agents', 'skills', 'indep-peer-skill', 'SKILL.md');

    execStep('S23b-install-dep-parent-with-dependency', [
      'plugin', 'install', depParentId, '--scope', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    const intentRootIds = (obj) => (obj?.roots ?? []).map((r) => (typeof r === 'string' ? r : r?.pluginId));
    const intentsAfterParent = JSON.parse(fs.readFileSync(intentsPath, 'utf8'));
    if (!fs.existsSync(depBaseSkillPath) || !fs.existsSync(depParentSkillPath)
      || JSON.stringify(intentRootIds(intentsAfterParent)) !== JSON.stringify([depParentId])) {
      throw new AssertionFailure('S23b expected dep-parent install to deploy dep-base while keeping only dep-parent in Intent roots', {
        roots: intentsAfterParent.roots,
        depBaseExists: fs.existsSync(depBaseSkillPath),
        depParentExists: fs.existsSync(depParentSkillPath),
      });
    }

    // S23c: Dependency selector `plugin sync <dep>` succeeds without syncPluginNotDesired and does not promote dep to Intent root
    const depSync = execStep('S23c-dep-selector-sync-no-root-promotion', [
      'plugin', 'sync', depBaseId, '--context', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.sync' });
    const intentsAfterDepSync = JSON.parse(fs.readFileSync(intentsPath, 'utf8'));
    if (depSync.json.diagnostics.some((d) => d.code === 'syncPluginNotDesired')
      || !depSync.json.data?.nodeResults?.some((n) => n.pluginId === depBaseId)
      || JSON.stringify(intentRootIds(intentsAfterDepSync)) !== JSON.stringify([depParentId])) {
      throw new AssertionFailure('S23c dependency selector sync failed or promoted dep-base into Intent roots', {
        diagnostics: depSync.json.diagnostics,
        rootsAfter: intentsAfterDepSync.roots,
        nodeResults: depSync.json.data?.nodeResults,
      });
    }

    // S23d-S23e2: Damaged target auto-repairs via plain `plugin sync` without `--rebuild`
    const depBaseOriginalBytes = fs.readFileSync(depBaseSkillPath, 'utf8');
    fs.writeFileSync(depBaseSkillPath, depBaseOriginalBytes + '\n<!-- TAMPERED -->\n', 'utf8');
    const damagedStatus = execStep('S23d-damaged-status-observed', [
      'plugin', 'status', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.status' });
    const damagedText = JSON.stringify(damagedStatus.json.data ?? {});
    if (damagedStatus.json.data?.allSatisfied !== false || !damagedText.includes('"damaged"')) {
      throw new AssertionFailure('S23d expected tampered dep-base skill to surface damaged status', damagedStatus.json.data);
    }
    const plainRepairSync = execStep('S23e-plain-sync-auto-repairs-damaged', [
      'plugin', 'sync', '--context', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.sync' });
    const depBaseNode = plainRepairSync.json.data?.nodeResults?.find((n) => n.pluginId === depBaseId);
    if (depBaseNode?.execution !== 'applied'
      || fs.readFileSync(depBaseSkillPath, 'utf8') !== depBaseOriginalBytes) {
      throw new AssertionFailure('S23e plain plugin sync (without --rebuild) did not auto-repair damaged dep-base skill byte-for-byte', {
        depBaseNode,
        repairedExact: fs.readFileSync(depBaseSkillPath, 'utf8') === depBaseOriginalBytes,
      });
    }
    const repairedStatus = execStep('S23e2-status-clean-after-plain-sync-repair', [
      'plugin', 'status', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.status' });
    const repairedSummaryCounts = repairedStatus.json.data?.summary?.counts;
    if (repairedStatus.json.data?.allSatisfied !== true
      || (repairedSummaryCounts && repairedSummaryCounts.damaged !== 0)) {
      throw new AssertionFailure('S23e2 expected allSatisfied=true and damaged=0 after plain sync repair', repairedStatus.json.data);
    }

    // S23f-S23g: Partial hard-blocked sync --dry-run (exit 4 / proceedable / skippedBlockedTargets)
    // and --progress-jsonl initial pending + skipped(reasonCode) + healthy target completion
    execStep('S23f0-install-indep-peer', [
      'plugin', 'install', indepPeerId, '--scope', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    const indepPeerOriginalBytes = fs.readFileSync(indepPeerSkillPath, 'utf8');
    fs.writeFileSync(indepPeerSkillPath, indepPeerOriginalBytes + '\n<!-- TAMPERED PEER -->\n', 'utf8');
    const foreignBlockedBytes = '---\nname: dep-base-skill\ndescription: Foreign unowned blocker\n---\nFOREIGN_KEEP_UNTOUCHED\n';
    fs.rmSync(depBaseSkillDir, { recursive: true, force: true });
    fs.mkdirSync(depBaseSkillDir, { recursive: true });
    fs.writeFileSync(depBaseSkillPath, foreignBlockedBytes, 'utf8');

    const partialDryRun = execStep('S23f-partial-sync-dry-run', [
      'plugin', 'sync', '--context', 'project', '--target', 'generic', '--dry-run', '--json',
    ], { expectedExit: 4, expectedStatus: 'partial', expectedCommand: 'plugin.sync' });
    const skippedBlocked = partialDryRun.json.data?.skippedBlockedTargets ?? [];
    if (partialDryRun.json.data?.dryRun !== true
      || partialDryRun.json.data?.proceedable !== true
      || !skippedBlocked.some((t) => t.pluginId === depBaseId && t.target === 'generic' && t.blockerCode === 'portableOutputConflict')
      || !skippedBlocked.some((t) => t.pluginId === depParentId && t.target === 'generic' && t.blockerCode === 'portableOutputConflict')
      || fs.readFileSync(indepPeerSkillPath, 'utf8') === indepPeerOriginalBytes) {
      throw new AssertionFailure('S23f partial blocked sync --dry-run violated exit 4 / proceedable / skippedBlockedTargets / zero-write contract', {
        data: partialDryRun.json.data,
      });
    }

    const partialProgressSync = execStep('S23g-partial-sync-progress-jsonl', [
      'plugin', 'sync', '--context', 'project', '--target', 'generic', '--yes', '--json', '--progress-jsonl',
    ], { expectedExit: 4, expectedStatus: 'partial', expectedCommand: 'plugin.sync' });
    const progressLines = partialProgressSync.res.stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let progressFrames;
    try {
      progressFrames = progressLines.map((line) => JSON.parse(line));
    } catch (err) {
      throw new AssertionFailure(`S23g --progress-jsonl stderr contained non-JSON line (${err.message})`, {
        stderr: partialProgressSync.res.stderr.slice(0, 800),
      });
    }
    const isTargetFrame = (f, pluginId, status, reasonCode) =>
      f.protocol === 'aw.progress.v1'
      && f.event === 'progress'
      && f.operationKind === 'lifecycle'
      && f.stage === 'deliver'
      && f.pluginId === pluginId
      && f.target === 'generic'
      && f.status === status
      && (reasonCode === undefined || f.reasonCode === reasonCode);
    const depBasePendingIdx = progressFrames.findIndex((f) => isTargetFrame(f, depBaseId, 'pending') && f.total === 3);
    const depParentPendingIdx = progressFrames.findIndex((f) => isTargetFrame(f, depParentId, 'pending') && f.total === 3);
    const indepPeerPendingIdx = progressFrames.findIndex((f) => isTargetFrame(f, indepPeerId, 'pending') && f.total === 3);
    const depBaseSkippedIdx = progressFrames.findIndex((f) => isTargetFrame(f, depBaseId, 'skipped', 'portableOutputConflict'));
    const depParentSkippedIdx = progressFrames.findIndex((f) => isTargetFrame(f, depParentId, 'skipped', 'portableOutputConflict'));
    const indepPeerRunningIdx = progressFrames.findIndex((f) => isTargetFrame(f, indepPeerId, 'running'));
    const indepPeerDoneIdx = progressFrames.findIndex((f) => isTargetFrame(f, indepPeerId, 'done') && f.current === 3 && f.total === 3);
    const verifyPartialFrame = progressFrames.at(-1);
    const partialNodes = partialProgressSync.json.data?.nodeResults ?? [];
    const nodeBase = partialNodes.find((n) => n.pluginId === depBaseId);
    const nodeParent = partialNodes.find((n) => n.pluginId === depParentId);
    const nodePeer = partialNodes.find((n) => n.pluginId === indepPeerId);
    if (depBasePendingIdx < 0 || depParentPendingIdx < 0 || indepPeerPendingIdx < 0
      || depBaseSkippedIdx <= depBasePendingIdx
      || depParentSkippedIdx <= depParentPendingIdx
      || indepPeerRunningIdx <= indepPeerPendingIdx
      || indepPeerDoneIdx <= indepPeerRunningIdx
      || verifyPartialFrame?.stage !== 'verify' || verifyPartialFrame?.detailKey !== 'partial'
      || nodeBase?.execution !== 'not-run' || !nodeBase.blockerCodes?.includes('portableOutputConflict')
      || nodeParent?.execution !== 'not-run' || !nodeParent.blockerCodes?.includes('dependencyApplyFailed')
      || nodePeer?.execution !== 'applied'
      || fs.readFileSync(depBaseSkillPath, 'utf8') !== foreignBlockedBytes
      || fs.readFileSync(indepPeerSkillPath, 'utf8') !== indepPeerOriginalBytes) {
      throw new AssertionFailure('S23g partial sync --progress-jsonl frames or partial execution/foreign preservation failed', {
        progressFrames,
        partialNodes,
      });
    }

    // S23h: Clean up sync-gap fixtures and project requirements
    fs.rmSync(depBaseSkillDir, { recursive: true, force: true });
    execStep('S23h-cleanup-sync-gap-requirements', [
      'plugin', 'remove', depParentId, indepPeerId, '--scope', 'project', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });

    // S24a-S24g2: Cross-host configuration corruption recovery (`aw target recover-config`, 5faae1d5b)
    const recoverHelp = execStep('S24a-recover-config-help', [
      'target', 'recover-config', '--help', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'help' });
    const recoverOptFlags = (recoverHelp.json.data?.options ?? []).map((o) => String(o.flags ?? ''));
    const recoverTargetChoices = recoverHelp.json.data?.arguments?.find((a) => a.name === 'target')?.choices ?? [];
    if (recoverHelp.json.data?.command !== 'target.recover-config'
      || recoverTargetChoices.join(',') !== 'codex,claude,antigravity,opencode,pi,copilot,grok'
      || !['--scope', '--context', '--expected-path', '--apply', '--dry-run', '--yes', '--progress-jsonl']
        .every((flag) => recoverOptFlags.some((f) => f.includes(flag)))) {
      throw new AssertionFailure('S24a target recover-config --help --json missing expected target choices or flags', recoverHelp.json.data);
    }

    const hostCfgSecret = 'aw-verify-host-cfg-secret-7319';
    const corruptCodexDir = path.join(sandbox.project, '.codex');
    const corruptCodexPath = path.join(corruptCodexDir, 'config.toml');
    const corruptCodexBytes = `\naw[plugins."${hostCfgSecret}"]\n`;
    fs.mkdirSync(corruptCodexDir, { recursive: true });
    fs.writeFileSync(corruptCodexPath, corruptCodexBytes, 'utf8');

    execStep('S24b1-recover-config-generic-reject', [
      'target', 'recover-config', 'generic', '--scope', 'user', '--yes', '--json',
    ], { expectedExit: 2, expectedStatus: 'failed' });
    execStep('S24b2-recover-config-antigravity-project-reject', [
      'target', 'recover-config', 'antigravity', '--scope', 'project', '--yes', '--json',
    ], { expectedExit: 2, expectedStatus: 'failed' });
    execStep('S24b3-recover-config-dry-run-yes-conflict', [
      'target', 'recover-config', 'codex', '--scope', 'project', '--dry-run', '--yes', '--json',
    ], { expectedExit: 2, expectedStatus: 'failed' });
    if (fs.readFileSync(corruptCodexPath, 'utf8') !== corruptCodexBytes) {
      throw new AssertionFailure('S24b invalid target recover-config calls modified corrupted file');
    }

    const wrongExpectedPath = path.join(corruptCodexDir, 'wrong.toml');
    const mismatchRes = execStep('S24c-recover-config-path-mismatch', [
      'target', 'recover-config', 'codex', '--scope', 'project', '--expected-path', wrongExpectedPath, '--yes', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'target.recover-config' });
    if (!mismatchRes.json.diagnostics.some((d) => d.code === 'hostConfigPathMismatch')
      || fs.readFileSync(corruptCodexPath, 'utf8') !== corruptCodexBytes) {
      throw new AssertionFailure('S24c wrong --expected-path did not block with hostConfigPathMismatch or modified file', mismatchRes.json);
    }

    const recoverPreview = execStep('S24d-recover-config-dry-run', [
      'target', 'recover-config', 'codex', '--scope', 'project', '--apply', '--dry-run', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.recover-config' });
    const recoverPreviewData = recoverPreview.json.data ?? {};
    if (recoverPreviewData.slotStatus !== 'corrupted'
      || recoverPreviewData.format !== 'toml'
      || recoverPreviewData.parseError?.line !== 2
      || recoverPreviewData.quarantineStatus !== 'notStarted'
      || recoverPreviewData.action !== 'none'
      || recoverPreviewData.dryRun !== true
      || recoverPreviewData.applyRequested !== true
      || recoverPreviewData.confirmation?.required !== true
      || !recoverPreviewData.confirmation?.effects?.some((e) => e.code === 'recoverHostConfig')
      || (recoverPreview.res.stdout + recoverPreview.res.stderr).includes(hostCfgSecret)
      || fs.readFileSync(corruptCodexPath, 'utf8') !== corruptCodexBytes) {
      throw new AssertionFailure('S24d target recover-config --dry-run violated preview/redaction/zero-write contract', recoverPreview.json);
    }

    const recoverNoYes = execStep('S24e-recover-config-needs-confirm', [
      'target', 'recover-config', 'codex', '--scope', 'project', '--expected-path', corruptCodexPath, '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'target.recover-config' });
    const recoverRetryAction = (recoverNoYes.json.nextActions ?? []).find((a) => a.kind === 'command');
    if (!recoverNoYes.json.diagnostics.some((d) => d.code === 'confirmationRequired')
      || recoverRetryAction?.requiresConfirmation !== true
      || !Array.isArray(recoverRetryAction?.argv)
      || recoverRetryAction.argv.includes('--yes')
      || fs.readFileSync(corruptCodexPath, 'utf8') !== corruptCodexBytes) {
      throw new AssertionFailure('S24e target recover-config without --yes violated confirmation gate', recoverNoYes.json);
    }

    const recoverApplied = execStep('S24f-recover-config-quarantine-apply-progress', [
      'target', 'recover-config', 'codex', '--scope', 'project',
      '--expected-path', corruptCodexPath, '--apply', '--yes', '--json', '--progress-jsonl',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.recover-config' });
    const recoverAppliedData = recoverApplied.json.data ?? {};
    const quarantineRoot = path.join(sandbox.env.AW_HOME, 'quarantine', 'host-config');
    const backupPath = recoverAppliedData.backupPath;
    const backupInQuarantine = typeof backupPath === 'string'
      && path.resolve(backupPath).startsWith(path.resolve(quarantineRoot) + path.sep);
    const recoverFrames = recoverApplied.res.stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => JSON.parse(line));
    const recoverStages = [...new Set(recoverFrames.map((f) => f.stage))];
    const hasQuarantineDone = recoverFrames.some((f) =>
      f.protocol === 'aw.progress.v1'
      && f.operationKind === 'target'
      && f.operationId === recoverAppliedData.operationId
      && f.stage === 'config-write'
      && f.detailKey === 'host-config-quarantine'
      && f.status === 'done');
    const backupModeOk = process.platform === 'win32'
      || (typeof backupPath === 'string' && fs.existsSync(backupPath) && (fs.statSync(backupPath).mode & 0o777) === 0o600);
    if (recoverAppliedData.quarantineStatus !== 'succeeded'
      || recoverAppliedData.action !== 'quarantined'
      || !backupInQuarantine
      || !fs.existsSync(backupPath)
      || fs.readFileSync(backupPath, 'utf8') !== corruptCodexBytes
      || !backupModeOk
      || fs.existsSync(corruptCodexPath)
      || recoverAppliedData.apply?.command !== 'plugin.sync'
      || recoverAppliedData.apply?.status !== 'success'
      || !hasQuarantineDone
      || !['preflight', 'config-write', 'deliver', 'verify'].every((s) => recoverStages.includes(s))
      || (recoverApplied.res.stdout + recoverApplied.res.stderr).includes(hostCfgSecret)) {
      throw new AssertionFailure('S24f target recover-config --apply --yes --progress-jsonl failed quarantine/0600/progress/redaction checks', {
        data: recoverAppliedData,
        recoverStages,
        backupModeOk,
      });
    }

    const recoverAbsent = execStep('S24g1-recover-config-absent', [
      'target', 'recover-config', 'codex', '--scope', 'project', '--dry-run', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.recover-config' });
    if (recoverAbsent.json.data?.slotStatus !== 'absent'
      || recoverAbsent.json.data?.quarantineStatus !== 'absent'
      || recoverAbsent.json.data?.action !== 'absent') {
      throw new AssertionFailure('S24g1 absent slot dry-run did not return absent status', recoverAbsent.json);
    }

    const validCodexBytes = 'model = "gpt-5"\n';
    fs.mkdirSync(corruptCodexDir, { recursive: true });
    fs.writeFileSync(corruptCodexPath, validCodexBytes, 'utf8');
    const recoverHealthy = execStep('S24g2-recover-config-healthy-blocked', [
      'target', 'recover-config', 'codex', '--scope', 'project', '--yes', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'target.recover-config' });
    if (!recoverHealthy.json.diagnostics.some((d) => d.code === 'hostConfigNotCorrupted')
      || fs.readFileSync(corruptCodexPath, 'utf8') !== validCodexBytes) {
      throw new AssertionFailure('S24g2 healthy host config must block with hostConfigNotCorrupted without modifying file', recoverHealthy.json);
    }
    fs.rmSync(corruptCodexDir, { recursive: true, force: true });

    cleanupResult = cleanupIsolatedSandbox(sandbox, ctx.runId, ctx.opts.keepSandbox);
    const report = {
      status: 'pass',
      stepCount: steps.length,
      steps,
      foreignFilePreserved: true,
      foreignLeafSymlinkPreserved: true,
      omittedProjectOutputCleanupVerified: true,
      genericHostManagedCommandVerified: true,
      syncGapContractsVerified: true,
      hostConfigRecoveryVerified: true,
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

async function runCommandPlugin(ctx) {
  const evidenceSubdir = path.join(ctx.evidenceDir, 'command-plugin');
  fs.mkdirSync(evidenceSubdir, { recursive: true });
  const sandbox = createIsolatedSandbox('aw-verify-cmd-', ctx.runId, ctx.repoRoot);
  const steps = [];

  const execStep = (id, args, { cwd = sandbox.project, expectedExit, expectedStatus, expectedCommand }) => {
    const res = runCmd(process.execPath, [ctx.cliEntry, ...args], { cwd, env: sandbox.env });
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
    return { res, json };
  };

  let cleanupResult = null;
  try {
    const gitInit = runCmd('git', ['init', '-q'], { cwd: sandbox.project, env: sandbox.env });
    if (gitInit.exitCode !== 0) {
      throw new BlockedError(`git init failed in sandbox: ${gitInit.stderr}`);
    }

    // C01: Create isolated workspace and author a hostless kind: "command" plugin
    execStep('C01-catalog-create', [
      'dev', 'catalog', 'create', '--workspace-root', sandbox.workspace,
      '--owner-name', 'AW Verify', '--display-name', 'AW Command Verify Catalog', '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.create' });

    const pluginDir = path.join(sandbox.workspace, 'plugins', 'probe-cmd');
    fs.mkdirSync(path.join(pluginDir, '.agents-plugin'), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, 'commands'), { recursive: true });
    writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4,
      kind: 'command',
      name: 'probe-cmd',
      version: '0.1.0',
      description: 'Isolated hostless command plugin verification probe',
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
      requires: {
        aw: {
          capabilities: ['aw.command-plugin.v1', 'aw.managed-commands.v3', 'aw.plugin-manifest.v4'],
        },
      },
      command: {
        sourceDir: './commands',
        mode: 'static',
        routes: {
          subcommands: [
            {
              name: 'ping',
              runner: 'node',
              entry: 'ping.mjs',
              args: ['--fixed', 'ok'],
              contracts: [{ id: 'aw.verify-probe.v1', title: 'Verify Probe', defaultKey: 'probe' }],
            },
          ],
          fallback: {
            runner: 'node',
            entry: 'ping.mjs',
            args: ['--fallback'],
          },
        },
      },
    });
    fs.writeFileSync(
      path.join(pluginDir, 'commands', 'ping.mjs'),
      'process.stdout.write(JSON.stringify({ ok: true, argv: process.argv.slice(2) }) + "\\n");\n',
      'utf8',
    );
    fs.writeFileSync(path.join(pluginDir, 'README.md'), '# Probe Cmd\n\nHostless command plugin verification probe.\n', 'utf8');

    // C02-C05: Validate, build catalog, add & sync local source (keep targets empty to prove hostless independence)
    execStep('C02-plugin-validate', [
      'dev', 'plugin', 'validate', pluginDir, '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.plugin.validate' });

    const catBuild = execStep('C03-catalog-build', [
      'dev', 'catalog', 'build', '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.build' });
    const snapDir = catBuild.json.data?.outputRoot;
    if (!snapDir || !fs.existsSync(snapDir)) {
      throw new AssertionFailure(`C03-catalog-build did not produce data.outputRoot on disk: ${JSON.stringify(snapDir)}`);
    }

    execStep('C04-source-add', [
      'source', 'add', 'cmd-local', '--path', snapDir, '--no-auto-check', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });

    execStep('C05-source-sync', [
      'source', 'sync', 'cmd-local', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });

    // C06: User-only scope boundary — project install MUST block with commandPluginUserScopeOnly
    const projectBlocked = execStep('C06-project-scope-blocked', [
      'plugin', 'install', 'cmd-local/probe-cmd', '--scope', 'project', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'plugin.install' });
    if (!projectBlocked.json.diagnostics.some((d) => d.code === 'commandPluginUserScopeOnly')) {
      throw new AssertionFailure('C06 expected diagnostic code commandPluginUserScopeOnly', projectBlocked.json.diagnostics);
    }

    // C07: Unconfirmed user install MUST block for changeCommandRoutes review even with empty targets
    const installBlocked = execStep('C07-user-install-unconfirmed', [
      'plugin', 'install', 'cmd-local/probe-cmd', '--scope', 'user', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'plugin.install' });
    if (installBlocked.json.data?.confirmation?.required !== true
      || installBlocked.json.data?.confirmation?.provided !== false
      || !installBlocked.json.diagnostics.some((d) => d.code === 'confirmationRequired')) {
      throw new AssertionFailure('C07 expected confirmationRequired block for command plugin install', installBlocked.json);
    }

    // C08: Confirmed user install succeeds with empty targets (zero host targets enabled)
    const installed = execStep('C08-user-install-confirmed', [
      'plugin', 'install', 'cmd-local/probe-cmd', '--scope', 'user', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    if (!Array.isArray(installed.json.data?.request?.targets) || installed.json.data.request.targets.length !== 0) {
      throw new AssertionFailure('C08 expected empty host targets for hostless command plugin install', installed.json.data?.request);
    }

    // C09-C10: Inspect installed command package & contract-filtered listing; verify resourceRoot exists on disk
    const showRes = execStep('C09-command-show', [
      'command', 'show', 'cmd-local/probe-cmd', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.show' });
    const cmdView = showRes.json.data?.commands?.[0];
    if (!cmdView || cmdView.availability !== 'ready' || cmdView.pluginKind !== 'command'
      || !cmdView.revision || !cmdView.resourceRoot || !fs.existsSync(cmdView.resourceRoot)) {
      throw new AssertionFailure('C09 command show did not report ready command package with on-disk resourceRoot', cmdView);
    }

    const listRes = execStep('C10-command-list-contract', [
      'command', 'list', '--contract', 'aw.verify-probe.v1', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.list' });
    if (!listRes.json.data?.packages?.some((pkg) => pkg.selector === 'cmd-local/probe-cmd' && pkg.revision === cmdView.revision)) {
      throw new AssertionFailure('C10 command list --contract did not return installed probe-cmd', listRes.json.data);
    }

    // C11: Execute real managed command with atomic --contract & --revision pins
    const runOk = execStep('C11-command-run-success', [
      'command', 'run', 'cmd-local/probe-cmd',
      '--contract', 'aw.verify-probe.v1', '--revision', cmdView.revision,
      '--', 'ping', 'hello',
    ], { expectedExit: 0 });
    let runPayload;
    try {
      runPayload = JSON.parse(runOk.res.stdout);
    } catch (err) {
      throw new AssertionFailure(`C11 command run stdout was not expected JSON (${err.message})`, { stdout: runOk.res.stdout });
    }
    if (runPayload.ok !== true || JSON.stringify(runPayload.argv) !== JSON.stringify(['--fixed', 'ok', 'hello'])) {
      throw new AssertionFailure('C11 command run did not forward fixed args + caller args accurately', runPayload);
    }

    // C11b: Unknown subcommand routes to fallback when --no-fallback is not passed
    const runFallback = execStep('C11b-command-run-fallback', [
      'command', 'run', 'cmd-local/probe-cmd',
      '--revision', cmdView.revision,
      '--', 'unknown-op', 'arg1',
    ], { expectedExit: 0 });
    let fallbackPayload;
    try {
      fallbackPayload = JSON.parse(runFallback.res.stdout);
    } catch (err) {
      throw new AssertionFailure(`C11b command run fallback stdout was not expected JSON (${err.message})`, { stdout: runFallback.res.stdout });
    }
    if (fallbackPayload.ok !== true || JSON.stringify(fallbackPayload.argv) !== JSON.stringify(['--fallback', 'unknown-op', 'arg1'])) {
      throw new AssertionFailure('C11b command run fallback did not forward fallback args + full caller argv', fallbackPayload);
    }

    // C11c: Empty args after '--' also routes to fallback when --no-fallback is not passed
    const runEmptyFallback = execStep('C11c-command-run-empty-fallback', [
      'command', 'run', 'cmd-local/probe-cmd',
      '--revision', cmdView.revision,
      '--',
    ], { expectedExit: 0 });
    let emptyFallbackPayload;
    try {
      emptyFallbackPayload = JSON.parse(runEmptyFallback.res.stdout);
    } catch (err) {
      throw new AssertionFailure(`C11c command run empty-arg fallback stdout was not expected JSON (${err.message})`, { stdout: runEmptyFallback.res.stdout });
    }
    if (emptyFallbackPayload.ok !== true || JSON.stringify(emptyFallbackPayload.argv) !== JSON.stringify(['--fallback'])) {
      throw new AssertionFailure('C11c command run empty-arg fallback did not forward fallback args accurately', emptyFallbackPayload);
    }

    // C12a-C12d: Pin-mismatch & --no-fallback fail-closed guards with exit 2 before launching child process
    const badContract = execStep('C12a-command-contract-mismatch', [
      'command', 'run', 'cmd-local/probe-cmd',
      '--contract', 'aw.wrong-contract.v1', '--revision', cmdView.revision,
      '--', 'ping', 'hello',
    ], { expectedExit: 2 });
    if (!badContract.res.stderr.includes('commandContractMismatch') || badContract.res.stdout.trim() !== '') {
      throw new AssertionFailure('C12a expected commandContractMismatch with zero child stdout', {
        stderr: badContract.res.stderr, stdout: badContract.res.stdout,
      });
    }

    const badRevision = execStep('C12b-command-revision-mismatch', [
      'command', 'run', 'cmd-local/probe-cmd',
      '--contract', 'aw.verify-probe.v1', '--revision', '00000000-0000-4000-8000-000000000000',
      '--', 'ping', 'hello',
    ], { expectedExit: 2 });
    if (!badRevision.res.stderr.includes('commandRevisionMismatch') || badRevision.res.stdout.trim() !== '') {
      throw new AssertionFailure('C12b expected commandRevisionMismatch with zero child stdout', {
        stderr: badRevision.res.stderr, stdout: badRevision.res.stdout,
      });
    }

    const noFallback = execStep('C12c-command-no-fallback-reject', [
      'command', 'run', 'cmd-local/probe-cmd',
      '--no-fallback', '--revision', cmdView.revision,
      '--', 'unknown-op', 'arg1',
    ], { expectedExit: 2 });
    if (!noFallback.res.stderr.includes('commandRouteNotFound') || noFallback.res.stdout.trim() !== '') {
      throw new AssertionFailure('C12c expected commandRouteNotFound with zero child stdout when --no-fallback rejects unknown subcommand', {
        stderr: noFallback.res.stderr, stdout: noFallback.res.stdout,
      });
    }

    const noFallbackEmpty = execStep('C12d-command-no-fallback-empty-reject', [
      'command', 'run', 'cmd-local/probe-cmd',
      '--no-fallback', '--revision', cmdView.revision,
      '--',
    ], { expectedExit: 2 });
    if (!noFallbackEmpty.res.stderr.includes('invalidArguments') || noFallbackEmpty.res.stdout.trim() !== '') {
      throw new AssertionFailure('C12d expected invalidArguments with zero child stdout when --no-fallback rejects empty args', {
        stderr: noFallbackEmpty.res.stderr, stdout: noFallbackEmpty.res.stdout,
      });
    }

    // C13-C14: Unconfirmed removal blocks & keeps resourceRoot; confirmed removal deletes package & clears command list
    execStep('C13-remove-unconfirmed', [
      'plugin', 'remove', 'cmd-local/probe-cmd', '--scope', 'user', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'plugin.remove' });
    if (!fs.existsSync(cmdView.resourceRoot)) {
      throw new AssertionFailure('C13 unconfirmed remove unexpectedly deleted command resourceRoot');
    }

    execStep('C14a-remove-confirmed', [
      'plugin', 'remove', 'cmd-local/probe-cmd', '--scope', 'user', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });
    if (fs.existsSync(cmdView.resourceRoot)) {
      throw new AssertionFailure('C14a confirmed remove left command resourceRoot on disk', { resourceRoot: cmdView.resourceRoot });
    }

    const listAfter = execStep('C14b-command-list-empty', [
      'command', 'list', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.list' });
    if ((listAfter.json.data?.packages?.length ?? -1) !== 0 || (listAfter.json.data?.orphanedPackages?.length ?? -1) !== 0) {
      throw new AssertionFailure('C14b expected zero installed or orphaned command packages after removal', listAfter.json.data);
    }

    cleanupResult = cleanupIsolatedSandbox(sandbox, ctx.runId, ctx.opts.keepSandbox);
    const report = {
      status: 'pass',
      stepCount: steps.length,
      steps,
      revisionVerified: cmdView.revision,
      sandboxCleanup: cleanupResult,
    };
    writeJson(path.join(evidenceSubdir, 'command-plugin.json'), report);
    return report;
  } finally {
    if (cleanupResult === null) {
      cleanupIsolatedSandbox(sandbox, ctx.runId, ctx.opts.keepSandbox);
    }
  }
}

function findMultiByteMidpoint(buf) {
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b >= 0xe0 && b <= 0xef && i + 2 < buf.length) {
      return { start: i, mid: i + 1, end: i + 3 };
    }
    if (b >= 0xf0 && b <= 0xf4 && i + 3 < buf.length) {
      return { start: i, mid: i + 1, end: i + 4 };
    }
  }
  return null;
}

function parseJsonlFrames(stepLabel, stdout) {
  const rawLines = stdout.split('\n').filter((line) => line.length > 0);
  if (rawLines.length === 0) {
    throw new AssertionFailure(`${stepLabel}: expected Adapter v8 JSONL output on stdout, got empty stdout`);
  }
  return rawLines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      throw new AssertionFailure(`${stepLabel}: line ${index + 1} is not valid JSON (${err.message})`, {
        line: line.slice(0, 300),
      });
    }
  });
}

function writeOfflineAcpResponder(filePath) {
  const source = `import fs from 'node:fs';
import { createInterface } from 'node:readline';

const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const ok = (id, result) => send({ id, result });
const sessionId = 'acp-verify-session';
const update = (payload) => send({ method: 'session/update', params: { sessionId, update: payload } });
const v2DropIdx = process.argv.indexOf('--v2-drop');
const v2Drop = v2DropIdx >= 0;
const dropReadyPath = v2Drop ? process.argv[v2DropIdx + 1] : null;
const dropGoPath = v2Drop ? process.argv[v2DropIdx + 2] : null;
let promptCount = 0;
const configOptions = [
  {
    id: 'config-model',
    name: 'model',
    type: 'select',
    category: 'model',
    currentValue: 'acp-probe-fast',
    options: [{ value: 'acp-probe-fast', name: 'ACP Probe Fast' }],
  },
  {
    id: 'config-thought_level',
    name: 'thought_level',
    type: 'select',
    category: 'thought_level',
    currentValue: 'low',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ],
  },
];

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (method === 'initialize') {
    if (v2Drop) {
      ok(id, {
        protocolVersion: 2,
        capabilities: { session: { mcp: { stdio: true }, close: {} } },
      });
    } else {
      ok(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      });
    }
  } else if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
    ok(id, { ...(method === 'session/new' ? { sessionId } : {}), configOptions });
  } else if (method === 'session/set_config_option') {
    const item = configOptions.find((entry) => entry.id === params?.configId);
    if (item && typeof params?.value === 'string') item.currentValue = params.value;
    ok(id, { configOptions });
  } else if (['session/set_model', 'session/set_mode', 'session/close', 'session/delete'].includes(method)) {
    ok(id, {});
  } else if (method === 'session/prompt') {
    promptCount += 1;
    if (v2Drop) {
      if (promptCount === 1) {
        ok(id, { messageId: 'msg-turn-1' });
        update({ sessionUpdate: 'state_update', state: 'running' });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_TURN1_MIRROR_KEEP' } });
        if (dropReadyPath) fs.writeFileSync(dropReadyPath, 'ready\\n', 'utf8');
        const deadline = Date.now() + 20_000;
        const finishTurn1 = () => {
          if (!dropGoPath || fs.existsSync(dropGoPath)) {
            update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' });
            return;
          }
          if (Date.now() > deadline) process.exit(2);
          setTimeout(finishTurn1, 20);
        };
        finishTurn1();
      } else {
        ok(id, { messageId: 'msg-turn-2' });
        update({ sessionUpdate: 'state_update', state: 'running' });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '   ' } });
        setTimeout(() => process.exit(1), 50);
      }
      return;
    }
    const promptText = Array.isArray(params?.prompt)
      ? params.prompt.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
      : '';
    if (promptText.includes('VERIFY_PROXY_PROBE')) {
      const expected = 'http://proxyuser:SYNTHETIC_PROXY_SECRET_4455@127.0.0.1:8888';
      const observed = process.env.HTTPS_PROXY ?? '';
      const observedLc = process.env.https_proxy ?? '';
      const observedNo = process.env.NO_PROXY ?? '';
      update({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: \`PROXY_PROBE exact=\${observed === expected} lc=\${observedLc === expected} no=\${observedNo} raw=\${observed || 'NONE'}\`,
        },
      });
      ok(id, { stopReason: 'end_turn' });
      return;
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_DRAFT ' } });
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'HIDDEN_REASONING_MUST_NOT_LEAK' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_VERIFIED_中文_OK' } });
    ok(id, { stopReason: 'end_turn' });
  }
});
rl.on('close', () => process.exit(0));
`;
  fs.writeFileSync(filePath, source, 'utf8');
}

function writeProbeV8AdapterSource(filePath) {
  const source = `import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const V = 8;
const emit = (type, payload = {}) => process.stdout.write(JSON.stringify({ protocolVersion: V, type, ...payload }) + '\\n');
const invoke = promisify(execFile);

function readLedger(ledgerPath) {
  try {
    return JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  } catch {
    return { nextTurn: 1, recoverCalls: 0, turns: {} };
  }
}

function writeLedger(ledgerPath, ledger) {
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\\n', 'utf8');
}

function extractTaskText(prompt) {
  const marker = '\\n\\nTask:\\n';
  const idx = prompt.indexOf(marker);
  return (idx >= 0 ? prompt.slice(idx + marker.length) : prompt).trim();
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let mode = null;
let interactiveCtx = null;
let safetyTimer = null;

function finishInteractive(text) {
  emit('message', { text: 'CHILD_ACK:' + text });
  interactiveCtx.finalText = 'INTERACTIVE_FINAL:' + text;
  if (interactiveCtx.ledgerPath) {
    const ledger = readLedger(interactiveCtx.ledgerPath);
    ledger.turns[interactiveCtx.sessionId + '::' + interactiveCtx.turnId] = interactiveCtx.finalText;
    writeLedger(interactiveCtx.ledgerPath, ledger);
  }
  emit('answer', { text: interactiveCtx.finalText, turnId: interactiveCtx.turnId });
  emit('idle', {});
}

async function askParent(script) {
  const send = await invoke(script.command, [...script.args, 'send', '--text', 'READY_FOR_PARENT_INPUT']);
  if (send.stdout !== 'send_parent: submitted\\n') throw new Error(send.stdout);
  const receive = await invoke(script.command, [...script.args, 'receive', '--timeout-ms', '15000']);
  const match = /^receive_parent: received\\nBEGIN_MESSAGE:([0-9a-f]{8})\\n([\\s\\S]+)\\nEND_MESSAGE:\\1\\n$/.exec(receive.stdout);
  if (!match) throw new Error(receive.stdout);
  finishInteractive(match[2]);
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (mode === null) {
    mode = frame.type;
    if (frame.type === 'introspect') {
      const modeIdx = (frame.args ?? []).indexOf('--introspect-mode');
      const introspectMode = modeIdx >= 0 ? frame.args[modeIdx + 1] : null;
      const statePath = modeIdx >= 0 ? frame.args[modeIdx + 2] : null;
      if (introspectMode === 'routing-matrix') {
        emit('introspection', {
          status: 'supported',
          environment: { status: 'available' },
          defaultModel: 'matrix-alpha',
          defaultEffort: 'medium',
          models: [
            {
              id: 'matrix-alpha',
              efforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'medium',
              isDefault: true,
              displayName: 'Matrix Alpha',
            },
            {
              id: 'matrix-peer-a',
              efforts: ['low', 'medium'],
              displayName: 'Matrix Peer A',
            },
            {
              id: 'matrix-peer-b',
              efforts: ['low', 'medium'],
              displayName: 'Matrix Peer B',
            },
            {
              id: 'matrix-legacy',
              efforts: ['low', 'medium'],
              displayName: 'Matrix Legacy',
              description: 'Legacy model for compatibility',
            },
            {
              id: 'matrix-lit-none',
              efforts: ['none'],
              displayName: 'Literal None Effort',
            },
            {
              id: 'matrix-lit-unknown',
              efforts: ['unknown'],
              displayName: 'Literal Unknown Effort',
            },
            {
              id: 'matrix-no-effort',
              efforts: ['low', 'medium'],
              displayName: 'Channel Opt-Out Effort',
            },
            {
              id: 'matrix-unknown-support',
              displayName: 'Unknown Effort Support',
            },
          ],
        });
        rl.close();
        process.exit(0);
      }
      if (introspectMode && statePath) {
        let state = { attempts: 0, pids: [] };
        try {
          state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        } catch {
          // first attempt
        }
        state.attempts = (state.attempts ?? 0) + 1;
        state.pids = [...(state.pids ?? []), process.pid];
        const tmpState = statePath + '.' + process.pid + '.tmp';
        fs.writeFileSync(tmpState, JSON.stringify(state) + '\\n', 'utf8');
        fs.renameSync(tmpState, statePath);
        const holdUntilKilled = () => {
          const initialPpid = process.ppid;
          const parentWatch = setInterval(() => {
            if (process.ppid !== initialPpid || process.ppid === 1) process.exit(0);
          }, 200);
          parentWatch.unref();
          setTimeout(() => process.exit(0), 25_000);
        };
        if (introspectMode === 'timeout-always') {
          holdUntilKilled();
          return;
        }
        if (introspectMode === 'timeout-once') {
          if (state.attempts === 1) {
            holdUntilKilled();
            return;
          }
          emit('introspection', {
            status: 'supported',
            environment: { status: 'available' },
            defaultModel: 'probe-retry-ok',
            defaultEffort: 'low',
            models: [
              {
                id: 'probe-retry-ok',
                efforts: ['low', 'medium'],
                defaultEffort: 'low',
                isDefault: true,
                displayName: 'Probe Retry OK',
              },
            ],
          });
          rl.close();
          process.exit(0);
        }
        if (introspectMode === 'fast-timeout') {
          emit('introspection', {
            status: 'supported',
            environment: { status: 'unavailable', code: 'backendTimeout' },
            models: [],
            diagnostics: [
              { code: 'backendTimeout', message: 'Simulated fast backend timeout secret=DO_NOT_LEAK_PROBE_TOKEN' },
            ],
          });
          rl.close();
          process.exit(0);
        }
      }
      emit('introspection', {
        status: 'supported',
        environment: { status: 'available' },
        defaultModel: 'probe-fast',
        defaultEffort: 'low',
        models: [
          {
            id: 'probe-fast',
            efforts: ['low', 'medium'],
            defaultEffort: 'low',
            isDefault: true,
            displayName: 'Probe Fast',
          },
          { id: 'probe-peer', efforts: ['low', 'medium'], defaultEffort: 'low' },
        ],
      });
      rl.close();
      process.exit(0);
    }
    if (frame.type === 'recover') {
      const ledgerPath = frame.args?.[0];
      const ledger = ledgerPath ? readLedger(ledgerPath) : { nextTurn: 1, recoverCalls: 0, turns: {} };
      ledger.recoverCalls = (ledger.recoverCalls ?? 0) + 1;
      if (ledgerPath) writeLedger(ledgerPath, ledger);
      const key = frame.binding?.sessionId + '::' + (frame.binding?.turnId ?? '');
      const text = ledger.turns?.[key];
      if (typeof text === 'string' && text.trim()) {
        emit('recovery', { status: 'recovered', turnStatus: 'completed', text });
      } else {
        emit('recovery', { status: 'not_found', code: 'recoveryNotFound', message: 'Turn not found in ledger.' });
      }
      rl.close();
      process.exit(0);
    }
    if (frame.type === 'start') {
      const ledgerPath = frame.args?.[0];
      const ledger = ledgerPath ? readLedger(ledgerPath) : { nextTurn: 1, recoverCalls: 0, turns: {} };
      const sessionId = frame.sessionId ?? ('probe-sess-' + frame.run.id);
      const turnId = 'probe-turn-' + String(ledger.nextTurn++);
      const model = frame.execution?.model ?? 'probe-fast';
      const taskText = extractTaskText(frame.prompt);

      if (!frame.communication) {
        const outputText = taskText === 'ECHO_FULL_PROMPT' ? frame.prompt : taskText;
        ledger.turns[sessionId + '::' + turnId] = outputText;
        if (ledgerPath) writeLedger(ledgerPath, ledger);
        emit('binding', { sessionId, turnId });
        emit('ready', {
          initialization: {
            environment: { status: 'available' },
            capabilities: {
              communication: { status: 'disabled' },
              resume: { status: frame.resume ? 'enabled' : 'disabled' },
              recovery: { status: 'enabled' },
            },
          },
        });
        emit('draft', { text: 'Draft: ' + outputText.slice(0, 12) });
        emit('answer', { text: outputText, turnId });
        emit('closing', { reason: 'completed' });
        emit('result', {
          state: 'completed',
          generationStarted: true,
          backendExitCode: 0,
          text: outputText,
          sessionId,
          model,
        });
        rl.close();
        process.exit(0);
      }

      if (ledgerPath) writeLedger(ledgerPath, ledger);
      interactiveCtx = { ledgerPath, sessionId, turnId, model, finalText: null };
      safetyTimer = setTimeout(() => process.exit(1), 25_000);
      safetyTimer.unref();
      emit('binding', { sessionId, turnId });
      emit('ready', {
        initialization: {
          environment: { status: 'available' },
          capabilities: {
            communication: { status: 'enabled', transport: 'command', passiveDelivery: 'in-turn' },
            resume: { status: frame.resume ? 'enabled' : 'disabled' },
            recovery: { status: 'enabled' },
          },
        },
      });
      emit('draft', { text: 'Interactive draft 初始草稿' });
      if (taskText === 'AWAIT_PARENT') {
        askParent(frame.runtime.communication.script).catch((error) => {
          console.error(error);
          process.exit(1);
        });
      } else {
        emit('message', { text: 'READY_FOR_PARENT_INPUT' });
      }
      return;
    }
    process.exit(1);
  }

  if (mode === 'start' && interactiveCtx) {
    if (frame.type === 'message') {
      emit('delivery', { id: frame.id, status: 'submitted' });
      finishInteractive(frame.text);
    } else if (frame.type === 'drain') {
      clearTimeout(safetyTimer);
      emit('closing', { reason: 'completed' });
      emit('result', {
        state: 'completed',
        generationStarted: true,
        backendExitCode: 0,
        text: interactiveCtx.finalText ?? 'INTERACTIVE_EMPTY',
        sessionId: interactiveCtx.sessionId,
        model: interactiveCtx.model,
      });
      rl.close();
      process.exit(0);
    } else if (frame.type === 'stop') {
      clearTimeout(safetyTimer);
      emit('closing', { reason: 'cancelled' });
      emit('result', {
        state: 'cancelled',
        generationStarted: true,
        backendExitCode: 0,
        remoteStopConfirmed: true,
        code: 'cancelled',
      });
      rl.close();
      process.exit(0);
    }
  }
});
`;
  fs.writeFileSync(filePath, source, 'utf8');
}

function writeCrossOsFakeBinary(binDir, name, packageName, scriptSource) {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const pkgDir = path.join(binDir, 'node_modules', ...packageName.split('/'));
    fs.mkdirSync(pkgDir, { recursive: true });
    writeJson(path.join(pkgDir, 'package.json'), {
      name: packageName,
      private: true,
      type: 'module',
      bin: { [name]: 'backend.mjs' },
    });
    fs.writeFileSync(path.join(pkgDir, 'backend.mjs'), scriptSource, 'utf8');
    const relTarget = path.win32.join('node_modules', ...packageName.split('/'), 'backend.mjs');
    const shim = [
      '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
      'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${relTarget}" %*`, '',
    ].join('\r\n');
    fs.writeFileSync(path.join(binDir, `${name}.cmd`), shim, 'utf8');
    return;
  }
  const binPath = path.join(binDir, name);
  fs.writeFileSync(binPath, `#!/usr/bin/env node\n${scriptSource}`, 'utf8');
  fs.chmodSync(binPath, 0o755);
}

function writeOfflinePiResponder(binDir) {
  const source = String.raw`import fs from 'node:fs';
import readline from 'node:readline';

const tracePath = process.env.VERIFY_PI_TRACE;
const recoverMode = process.env.VERIFY_PI_RECOVER_MODE === '1';
const thinkingLevel = process.env.VERIFY_PI_THINKING_LEVEL || 'high';
const sessionId = process.env.VERIFY_PI_SESSION_ID || 'pi-verify-sess-1';
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const record = (obj) => { if (tracePath) fs.appendFileSync(tracePath, JSON.stringify(obj) + '\n', 'utf8'); };
record({ args: process.argv.slice(2) });

const entries = recoverMode
  ? [
      { id: 'pi-turn-1', type: 'message', parentId: null, message: { role: 'user', content: 'Recover prompt', timestamp: 1 } },
      {
        id: 'pi-ans-1',
        type: 'message',
        parentId: 'pi-turn-1',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [
            { type: 'thinking', thinking: 'HIDDEN_PI_THINKING_MUST_NOT_LEAK' },
            { type: 'text', text: 'PI_RECOVERED_中文_OK' },
          ],
        },
      },
    ]
  : [];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  record({ req });
  const reply = (data, success = true) => emit({ type: 'response', command: req.type, id: req.id, success, data });
  if (req.type === 'get_state') {
    reply({
      sessionId,
      isStreaming: false,
      model: { provider: 'verify-prov', id: 'verify-model', reasoning: true },
      thinkingLevel,
    });
    return;
  }
  if (req.type === 'get_available_thinking_levels') {
    reply({ levels: ['low', 'medium', 'high'] });
    return;
  }
  if (req.type === 'get_entries') {
    const start = req.since ? entries.findIndex((entry) => entry.id === req.since) + 1 : 0;
    reply({ entries: entries.slice(start), leafId: entries.at(-1)?.id ?? null });
    return;
  }
  if (req.type === 'prompt') {
    reply({ disposition: 'started' });
    const userMsg = { role: 'user', content: req.message, timestamp: 100 };
    entries.push({ id: 'pi-turn-1', type: 'message', parentId: null, message: userMsg });
    emit({ type: 'message_end', message: userMsg });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'HIDDEN_PI_THINKING_MUST_NOT_LEAK' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: 'HIDDEN_PI_THINKING_MUST_NOT_LEAK' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'PI_DRAFT_' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 1, content: 'PI_VERIFIED_中文_OK' } });
    const assistantMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [
        { type: 'thinking', thinking: 'HIDDEN_PI_THINKING_MUST_NOT_LEAK' },
        { type: 'text', text: 'PI_VERIFIED_中文_OK' },
      ],
    };
    entries.push({ id: 'pi-ans-1', type: 'message', parentId: 'pi-turn-1', message: assistantMsg });
    emit({ type: 'message_end', message: assistantMsg });
    emit({ type: 'agent_settled', aborted: false });
    return;
  }
  if (req.type === 'clear_queue' || req.type === 'abort') {
    reply({});
  }
});
rl.on('close', () => process.exit(0));
`;
  writeCrossOsFakeBinary(binDir, 'pi', '@earendil-works/pi-coding-agent', source);
}

function writeOfflineCodexResponder(binDir) {
  const source = String.raw`import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.153.0\n');
  process.exit(0);
}
const capturePath = process.env.VERIFY_CODEX_CAPTURE;
const failTurn = process.env.VERIFY_CODEX_FAIL === '1';
const secret = process.env.VERIFY_CODEX_SECRET || 'SYNTHETIC_CODEX_SECRET_99887766';
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const record = (obj) => { if (capturePath) fs.appendFileSync(capturePath, JSON.stringify(obj) + '\n', 'utf8'); };
record({ args });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record({ input: msg });
  if (msg.method === 'initialize') {
    emit({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'thread/start') {
    emit({ id: msg.id, result: { thread: { id: 'codex-verify-thread-1' }, model: 'gpt-6.3-astra' } });
    return;
  }
  if (msg.method === 'turn/start') {
    emit({ id: msg.id, result: { turn: { id: 'codex-verify-turn-1' } } });
    emit({ method: 'turn/started', params: { threadId: 'codex-verify-thread-1', turn: { id: 'codex-verify-turn-1' } } });
    if (failTurn) {
      emit({
        method: 'turn/completed',
        params: {
          threadId: 'codex-verify-thread-1',
          turn: {
            id: 'codex-verify-turn-1',
            status: 'failed',
            error: {
              codexErrorInfo: 'rate_limit_exceeded',
              message: 'Upstream rejected Bearer ' + secret,
              additionalDetails: 'Retry after 5s',
            },
          },
        },
      });
    } else {
      const item = { id: 'item-1', type: 'agentMessage', phase: 'final_answer', text: 'CODEX_TIER_VERIFIED_OK' };
      emit({ method: 'item/completed', params: { threadId: 'codex-verify-thread-1', turnId: 'codex-verify-turn-1', item } });
      emit({
        method: 'turn/completed',
        params: { threadId: 'codex-verify-thread-1', turn: { id: 'codex-verify-turn-1', status: 'completed', items: [item] } },
      });
    }
    return;
  }
  if (msg.method === 'thread/unsubscribe' || msg.method === 'turn/interrupt') {
    emit({ id: msg.id, result: {} });
  }
});
rl.on('close', () => process.exit(0));
`;
  writeCrossOsFakeBinary(binDir, 'codex', '@openai/codex', source);
}

function runAdapterV8Session(entry, frame, { cwd, env, timeoutMs = 30_000 }) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const detached = process.platform !== 'win32';
    const child = spawn(process.execPath, [entry], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        if (detached && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      reject(new Error(`Adapter v8 session timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      for (const line of chunk.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.type === 'result' || parsed.type === 'recovery' || parsed.type === 'introspection') {
            child.stdin.end();
          }
        } catch {
          // Ignore partial chunks until complete lines arrive.
        }
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr, durationMs: Date.now() - start });
    });
    child.stdin.write(JSON.stringify(frame) + '\n');
    if (frame.type !== 'start') {
      child.stdin.end();
    }
  });
}

async function runSubagentV8(ctx) {
  const evidenceSubdir = path.join(ctx.evidenceDir, 'subagent-v8');
  fs.mkdirSync(evidenceSubdir, { recursive: true });
  const stagedCatalogSrc = path.join(ctx.repoRoot, 'packages/cli/plugins-dist');
  if (!fs.existsSync(path.join(stagedCatalogSrc, 'catalog-manifest.json'))) {
    throw new BlockedError(`Staged official catalog missing: ${stagedCatalogSrc}. Run 'pnpm build' first.`);
  }

  const sandbox = createIsolatedSandbox('aw-verify-subagent-', ctx.runId, ctx.repoRoot);
  const steps = [];
  const tempCleanupPaths = [];

  const execAw = (id, args, { cwd = sandbox.project, env = sandbox.env, input, timeoutMs = 60_000, expectedExit, expectedStatus, expectedCommand, entry = ctx.cliEntry } = {}) => {
    const res = runCmd(process.execPath, [entry, ...args], { cwd, env, input, timeoutMs });
    fs.writeFileSync(path.join(evidenceSubdir, `${id}.stdout.log`), res.stdout, 'utf8');
    fs.writeFileSync(path.join(evidenceSubdir, `${id}.stderr.log`), res.stderr, 'utf8');
    let json = null;
    if (args.includes('--json') && !args.includes('--')) {
      json = parseStrictJsonEnvelope(id, res);
    }
    const record = {
      id,
      args,
      ...(entry === ctx.cliEntry ? {} : { entry }),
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
        { record, stderr: res.stderr.slice(0, 600), stdout: res.stdout.slice(0, 600) },
      );
    }
    if (expectedStatus !== undefined && json?.status !== expectedStatus) {
      throw new AssertionFailure(`${id}: expected JSON status "${expectedStatus}", got "${json?.status}"`, record);
    }
    if (expectedCommand !== undefined && json?.command !== expectedCommand) {
      throw new AssertionFailure(`${id}: expected JSON command "${expectedCommand}", got "${json?.command}"`, record);
    }
    return { res, json };
  };

  const execAdapterV8 = async (id, entry, frame, { cwd = sandbox.project, env = sandbox.env, timeoutMs = 30_000, expectedExit = 0 } = {}) => {
    const res = await runAdapterV8Session(entry, frame, { cwd, env, timeoutMs });
    fs.writeFileSync(path.join(evidenceSubdir, `${id}.stdout.log`), res.stdout, 'utf8');
    fs.writeFileSync(path.join(evidenceSubdir, `${id}.stderr.log`), res.stderr, 'utf8');
    const record = { id, args: [], entry, exitCode: res.exitCode, durationMs: res.durationMs, status: null, command: null, diagnosticCodes: [] };
    steps.push(record);
    if (expectedExit !== undefined && res.exitCode !== expectedExit) {
      throw new AssertionFailure(`${id}: expected exit code ${expectedExit}, got ${res.exitCode}`, {
        record,
        stderr: res.stderr.slice(0, 600),
        stdout: res.stdout.slice(0, 600),
      });
    }
    return { res, frames: parseJsonlFrames(id, res.stdout) };
  };

  let cleanupResult = null;
  try {
    // Initialize isolated git repository outside checkout
    const gitInit = runCmd('git', ['init', '-q'], { cwd: sandbox.project, env: sandbox.env });
    if (gitInit.exitCode !== 0) throw new BlockedError(`git init failed in sandbox: ${gitInit.stderr}`);
    runCmd('git', ['config', 'user.name', 'AW Verify'], { cwd: sandbox.project, env: sandbox.env });
    runCmd('git', ['config', 'user.email', 'verify@example.invalid'], { cwd: sandbox.project, env: sandbox.env });
    fs.writeFileSync(path.join(sandbox.project, 'README.md'), '# Subagent v8 Verify Sandbox\n', 'utf8');
    runCmd('git', ['add', 'README.md'], { cwd: sandbox.project, env: sandbox.env });
    runCmd('git', ['commit', '-q', '-m', 'init'], { cwd: sandbox.project, env: sandbox.env });

    // Copy real built official staged catalog into sandbox
    const stagedCatalog = path.join(sandbox.root, 'staged-catalog');
    fs.cpSync(stagedCatalogSrc, stagedCatalog, { recursive: true });
    const stagedIdentity = `sha256:${'1'.repeat(64)}`;
    writeJson(path.join(stagedCatalog, '.aw-generated.json'), {
      schemaVersion: 1,
      kind: 'catalog',
      workspaceIdentity: stagedIdentity,
      sourceIdentity: stagedIdentity,
    });

    // V01-V02: Register & sync official staged catalog
    execAw('V01-source-add-staged', [
      'source', 'add', 'staged', '--path', stagedCatalog, '--primary', '--no-auto-check', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });
    execAw('V02-source-sync-staged', [
      'source', 'sync', 'staged', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });

    // =========================================================================
    // Part A: Always-offline built-in ACP protocol and generic host delivery.
    // =========================================================================
    const catalog = JSON.parse(fs.readFileSync(path.join(stagedCatalog, 'catalog-manifest.json'), 'utf8'));
    const guide = catalog.entries.find(({ name }) => name === 'agent-subagent');
    const guideRoot = guide && path.join(stagedCatalog, guide.source);
    const acpEntry = guideRoot && path.join(guideRoot, 'commands', 'scripts', 'adapters', 'acp-v8.mjs');
    if (!guide?.artifactDigest || !acpEntry || !fs.existsSync(acpEntry)) {
      throw new AssertionFailure('V04 staged agent-subagent is missing its artifact identity or built-in ACP entry');
    }
    const guideManifest = JSON.parse(fs.readFileSync(path.join(guideRoot, '.agents-plugin', 'plugin.json'), 'utf8'));
    const acpPresets = guideManifest.config.fields.subagentCommands.items.variants.cases.acp.properties.acpPreset.choices.presets
      .map(({ value }) => value).sort();
    const expectedPresets = ['agy', 'copilot', 'custom', 'gemini', 'grok', 'kimi', 'kiro', 'opencode', 'qwen'];
    if (acpPresets.join(',') !== expectedPresets.join(',')) {
      throw new AssertionFailure('V04 staged agent-subagent did not expose all nine built-in ACP presets', acpPresets);
    }

    const acpResponderPath = path.join(sandbox.root, 'acp-responder.mjs');
    writeOfflineAcpResponder(acpResponderPath);
    const acpConfig = { preset: 'custom', command: process.execPath, inspectMode: 'probe' };

    // V05a: Built-in ACP introspect frame.
    const acpIntrospectReq = JSON.stringify({
      protocolVersion: 8,
      type: 'introspect',
      executor: 'acp-offline',
      workspace: sandbox.project,
      args: [acpResponderPath],
      acp: acpConfig,
    }) + '\n';
    const acpIntrospect = execAw('V05a-acp-v8-introspect', [], { entry: acpEntry, input: acpIntrospectReq, expectedExit: 0 });
    const introspectFrames = parseJsonlFrames('V05a-acp-v8-introspect', acpIntrospect.res.stdout);
    const introspectResp = introspectFrames[0];
    if (introspectFrames.length !== 1 || introspectResp.protocolVersion !== 8
      || introspectResp.type !== 'introspection' || introspectResp.status !== 'supported'
      || introspectResp.environment?.status !== 'available'
      || !introspectResp.models?.some((m) => m.id === 'acp-probe-fast')) {
      throw new AssertionFailure('V05a built-in ACP introspect frame did not return expected Adapter v8 models', introspectFrames);
    }

    // V05b: Built-in ACP start frame lifecycle.
    const acpRuntimeDir = path.join(sandbox.root, 'acp-runtime');
    fs.mkdirSync(acpRuntimeDir, { recursive: true });
    const acpStartReq = JSON.stringify({
      protocolVersion: 8,
      type: 'start',
      run: { id: 'verifyAcp01', name: 'verify-acp', deadlineAt: null },
      execution: { executor: 'acp-offline', model: 'acp-probe-fast', reasoningEffort: 'low' },
      workspace: sandbox.project,
      prompt: 'Run offline ACP v8 probe.',
      args: [acpResponderPath],
      acp: acpConfig,
      communication: false,
      resume: true,
      permissionMode: 'default',
      runtime: { directory: acpRuntimeDir },
    }) + '\n';
    const acpStart = execAw('V05b-acp-v8-start', [], { entry: acpEntry, input: acpStartReq, expectedExit: 0 });
    const startFrames = parseJsonlFrames('V05b-acp-v8-start', acpStart.res.stdout);
    const readyFrame = startFrames.find((f) => f.type === 'ready');
    const bindingFrame = startFrames.find((f) => f.type === 'binding');
    const answerFrame = startFrames.find((f) => f.type === 'answer');
    const closingFrame = startFrames.find((f) => f.type === 'closing');
    const resultFrame = startFrames.find((f) => f.type === 'result');
    if (startFrames.some((frame) => frame.protocolVersion !== 8)
      || !readyFrame || readyFrame.initialization?.capabilities?.recovery?.status !== 'unsupported'
      || bindingFrame?.sessionId !== 'acp-verify-session'
      || !answerFrame?.text?.includes('ACP_VERIFIED_中文_OK')
      || answerFrame.text.includes('HIDDEN_REASONING_MUST_NOT_LEAK')
      || closingFrame?.reason !== 'completed'
      || resultFrame?.state !== 'completed' || resultFrame.generationStarted !== true || resultFrame.backendExitCode !== 0) {
      throw new AssertionFailure('V05b built-in ACP start lifecycle frames did not satisfy Adapter v8 contract', startFrames);
    }

    // V05c: Built-in ACP explicitly returns recoveryUnsupported.
    const acpRecoverReq = JSON.stringify({
      protocolVersion: 8,
      type: 'recover',
      executor: 'acp-offline',
      workspace: sandbox.project,
      args: [acpResponderPath],
      acp: acpConfig,
      binding: { sessionId: 'acp-verify-session' },
    }) + '\n';
    const acpRecover = execAw('V05c-acp-v8-recover-unsupported', [], { entry: acpEntry, input: acpRecoverReq, expectedExit: 0 });
    const recoverFrames = parseJsonlFrames('V05c-acp-v8-recover-unsupported', acpRecover.res.stdout);
    if (recoverFrames.length !== 1 || recoverFrames[0].protocolVersion !== 8
      || recoverFrames[0].type !== 'recovery'
      || recoverFrames[0].status !== 'unsupported'
      || recoverFrames[0].code !== 'recoveryUnsupported') {
      throw new AssertionFailure('V05c built-in ACP recover did not return recoveryUnsupported', recoverFrames);
    }

    // V04b: Verify staged agent-subagent ships built-in Pi adapter and Codex codexServiceTier schema.
    const piEntry = path.join(guideRoot, 'commands', 'scripts', 'adapters', 'pi-v8.mjs');
    const piArgsEntry = path.join(guideRoot, 'commands', 'scripts', 'adapters', 'pi-arguments.mjs');
    const piExtEntry = path.join(guideRoot, 'commands', 'scripts', 'adapters', 'pi-communication-extension.mjs');
    const codexEntry = path.join(guideRoot, 'commands', 'scripts', 'adapters', 'codex-v8.mjs');
    for (const reqFile of [piEntry, piArgsEntry, piExtEntry, codexEntry]) {
      if (!fs.existsSync(reqFile)) {
        throw new AssertionFailure(`V04b staged agent-subagent missing adapter file: ${path.basename(reqFile)}`);
      }
    }
    const piCaseProps = guideManifest.config.fields.subagentCommands.items.variants.cases.pi?.properties;
    if (!piCaseProps || Object.hasOwn(piCaseProps, 'permissionMode')) {
      throw new AssertionFailure('V04b staged agent-subagent Pi schema must exist and omit permissionMode', piCaseProps);
    }
    const codexTierPresets = guideManifest.config.fields.subagentCommands.items.variants.cases.codex?.properties?.codexServiceTier?.choices?.presets
      ?.map(({ value }) => value).sort() ?? [];
    if (codexTierPresets.join(',') !== 'default,fast,flex,ultrafast') {
      throw new AssertionFailure('V04b staged agent-subagent Codex codexServiceTier presets mismatch', codexTierPresets);
    }

    // V05d-V05g: Offline built-in Pi Adapter v8 protocol (start, thinking non-leak, effort fail-closed, recover, --no-session).
    const fakePiBin = path.join(sandbox.root, 'fake-pi-bin');
    writeOfflinePiResponder(fakePiBin);
    const piEnvBase = {
      ...sandbox.env,
      PATH: `${fakePiBin}${path.delimiter}${sandbox.env.PATH ?? ''}`,
      AW_SUBAGENT_PROCESS_TOKEN: crypto.randomBytes(24).toString('hex'),
    };
    const piRuntimeDir = path.join(sandbox.root, 'pi-runtime');
    fs.mkdirSync(piRuntimeDir, { recursive: true, mode: 0o700 });
    const piStartTrace = path.join(sandbox.root, 'pi-start.trace.jsonl');
    const piStartReq = {
      protocolVersion: 8,
      type: 'start',
      run: { id: 'verifyPi001', name: 'verify-pi', deadlineAt: null },
      execution: { executor: 'pi-offline', model: 'verify-prov/verify-model', reasoningEffort: 'high' },
      workspace: sandbox.project,
      prompt: 'Run offline Pi v8 probe.',
      args: [],
      communication: false,
      resume: true,
      permissionMode: 'default',
      runtime: { directory: piRuntimeDir },
    };
    const piStart = await execAdapterV8('V05d-pi-v8-start', piEntry, piStartReq, {
      env: { ...piEnvBase, VERIFY_PI_TRACE: piStartTrace, VERIFY_PI_THINKING_LEVEL: 'high' },
    });
    const piStartFrames = piStart.frames;
    const piReady = piStartFrames.find((f) => f.type === 'ready');
    const piSessionBind = piStartFrames.find((f) => f.type === 'binding' && f.sessionId);
    const piTurnBind = piStartFrames.find((f) => f.type === 'binding' && f.turnId);
    const piAnswer = piStartFrames.find((f) => f.type === 'answer');
    const piClosing = piStartFrames.find((f) => f.type === 'closing');
    const piResult = piStartFrames.find((f) => f.type === 'result');
    if (piStartFrames.some((f) => f.protocolVersion !== 8)
      || !piReady
      || piReady.initialization?.capabilities?.resume?.status !== 'enabled'
      || piReady.initialization?.capabilities?.recovery?.status !== 'enabled'
      || piSessionBind?.sessionId !== 'pi-verify-sess-1'
      || piTurnBind?.turnId !== 'pi-turn-1'
      || !piAnswer?.text?.includes('PI_VERIFIED_中文_OK')
      || piStart.res.stdout.includes('HIDDEN_PI_THINKING_MUST_NOT_LEAK')
      || piClosing?.reason !== 'completed'
      || piResult?.state !== 'completed'
      || piResult.generationStarted !== true
      || piResult.backendExitCode !== 0) {
      throw new AssertionFailure('V05d built-in Pi start lifecycle frames did not satisfy Adapter v8 contract', piStartFrames);
    }

    // V05e: Pi Adapter v8 fail-closed on unsupported thinking level before submitting prompt.
    const piEffortTrace = path.join(sandbox.root, 'pi-effort.trace.jsonl');
    const piEffortReq = {
      protocolVersion: 8,
      type: 'start',
      run: { id: 'verifyPi002', name: 'verify-pi-effort', deadlineAt: null },
      execution: { executor: 'pi-offline', model: 'verify-prov/verify-model', reasoningEffort: 'xhigh' },
      workspace: sandbox.project,
      prompt: 'Must fail before prompt.',
      args: [],
      communication: false,
      resume: true,
      permissionMode: 'default',
      runtime: { directory: piRuntimeDir },
    };
    const piEffort = await execAdapterV8('V05e-pi-v8-effort-reject', piEntry, piEffortReq, {
      env: { ...piEnvBase, VERIFY_PI_TRACE: piEffortTrace, VERIFY_PI_THINKING_LEVEL: 'high' },
    });
    const piEffortFrames = piEffort.frames;
    const piEffortResult = piEffortFrames.find((f) => f.type === 'result');
    const piEffortTraceText = fs.existsSync(piEffortTrace) ? fs.readFileSync(piEffortTrace, 'utf8') : '';
    if (!piEffortResult
      || piEffortResult.state !== 'failed'
      || piEffortResult.code !== 'reasoningEffortUnsupported'
      || piEffortResult.generationStarted !== false
      || piEffortTraceText.includes('"type":"prompt"')) {
      throw new AssertionFailure('V05e built-in Pi did not fail closed on unsupported reasoningEffort before prompt', { piEffortFrames, piEffortTraceText });
    }

    // V05f: Pi Adapter v8 offline zero-cost read-only recover strictly matching binding.turnId.
    const piRecoverReq = {
      protocolVersion: 8,
      type: 'recover',
      executor: 'pi-offline',
      workspace: sandbox.project,
      args: [],
      binding: { sessionId: 'pi-verify-sess-1', turnId: 'pi-turn-1' },
    };
    const piRecover = await execAdapterV8('V05f-pi-v8-recover', piEntry, piRecoverReq, {
      env: { ...piEnvBase, VERIFY_PI_RECOVER_MODE: '1' },
    });
    const piRecoverFrames = piRecover.frames;
    if (piRecoverFrames.length !== 1
      || piRecoverFrames[0].type !== 'recovery'
      || piRecoverFrames[0].status !== 'recovered'
      || piRecoverFrames[0].turnStatus !== 'completed'
      || piRecoverFrames[0].text !== 'PI_RECOVERED_中文_OK'
      || piRecover.res.stdout.includes('HIDDEN_PI_THINKING_MUST_NOT_LEAK')) {
      throw new AssertionFailure('V05f built-in Pi recover did not return exact visible text for bound turnId', piRecoverFrames);
    }

    // V05g: Pi Adapter v8 with --no-session explicitly returns recoveryUnsupported.
    const piNoSessRecoverReq = {
      protocolVersion: 8,
      type: 'recover',
      executor: 'pi-offline',
      workspace: sandbox.project,
      args: ['--no-session'],
      binding: { sessionId: 'pi-verify-sess-1', turnId: 'pi-turn-1' },
    };
    const piNoSessRecover = await execAdapterV8('V05g-pi-v8-no-session-recover', piEntry, piNoSessRecoverReq, {
      env: piEnvBase,
    });
    const piNoSessFrames = piNoSessRecover.frames;
    if (piNoSessFrames.length !== 1
      || piNoSessFrames[0].type !== 'recovery'
      || piNoSessFrames[0].status !== 'unsupported'
      || piNoSessFrames[0].code !== 'recoveryUnsupported') {
      throw new AssertionFailure('V05g built-in Pi --no-session recover did not return recoveryUnsupported', piNoSessFrames);
    }

    // V05h-V05j: Offline built-in Codex Adapter v8 codexServiceTier propagation, -c conflict rejection & sanitized turn.error diagnostics.
    const fakeCodexBin = path.join(sandbox.root, 'fake-codex-bin');
    writeOfflineCodexResponder(fakeCodexBin);
    const codexEnvBase = {
      ...sandbox.env,
      PATH: `${fakeCodexBin}${path.delimiter}${sandbox.env.PATH ?? ''}`,
      AW_SUBAGENT_PROCESS_TOKEN: crypto.randomBytes(24).toString('hex'),
    };
    const codexRuntimeDir = path.join(sandbox.root, 'codex-runtime');
    fs.mkdirSync(codexRuntimeDir, { recursive: true, mode: 0o700 });
    const codexTierCapture = path.join(sandbox.root, 'codex-tier.capture.jsonl');
    const codexTierReq = {
      protocolVersion: 8,
      type: 'start',
      run: { id: 'verifyCdx01', name: 'verify-codex-tier', deadlineAt: null },
      execution: { executor: 'codex-offline', model: 'gpt-6.3-astra', reasoningEffort: 'low' },
      workspace: sandbox.project,
      prompt: 'Verify codexServiceTier.',
      args: [],
      codex: { cliSource: 'cli', bypassHookTrust: false, serviceTier: 'fast' },
      communication: false,
      resume: true,
      permissionMode: 'default',
      runtime: { directory: codexRuntimeDir },
    };
    const codexTier = await execAdapterV8('V05h-codex-v8-service-tier', codexEntry, codexTierReq, {
      env: { ...codexEnvBase, VERIFY_CODEX_CAPTURE: codexTierCapture },
    });
    const codexTierFrames = codexTier.frames;
    const codexTierResult = codexTierFrames.find((f) => f.type === 'result');
    const codexTierCaptured = fs.readFileSync(codexTierCapture, 'utf8')
      .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    const threadStartCall = codexTierCaptured.find((entry) => entry.input?.method === 'thread/start');
    if (!codexTierResult || codexTierResult.state !== 'completed'
      || !threadStartCall
      || threadStartCall.input.params?.config?.service_tier !== 'fast'
      || Object.hasOwn(threadStartCall.input.params ?? {}, 'serviceTier')) {
      throw new AssertionFailure('V05h built-in Codex did not pass config.service_tier="fast" without top-level serviceTier', { codexTierFrames, threadStartCall });
    }

    // V05i: codexServiceTier conflicts with raw -c service_tier before starting backend.
    const codexConflictCapture = path.join(sandbox.root, 'codex-conflict.capture.jsonl');
    const codexConflictReq = {
      protocolVersion: 8,
      type: 'start',
      run: { id: 'verifyCdx02', name: 'verify-codex-conflict', deadlineAt: null },
      execution: { executor: 'codex-offline', model: 'gpt-6.3-astra', reasoningEffort: 'low' },
      workspace: sandbox.project,
      prompt: 'Must reject service_tier conflict.',
      args: ['-c', 'service_tier="flex"'],
      codex: { cliSource: 'cli', bypassHookTrust: false, serviceTier: 'fast' },
      communication: false,
      resume: true,
      permissionMode: 'default',
      runtime: { directory: codexRuntimeDir },
    };
    const codexConflict = await execAdapterV8('V05i-codex-v8-service-tier-conflict', codexEntry, codexConflictReq, {
      env: { ...codexEnvBase, VERIFY_CODEX_CAPTURE: codexConflictCapture },
    });
    const codexConflictFrames = codexConflict.frames;
    const codexConflictResult = codexConflictFrames.find((f) => f.type === 'result');
    if (!codexConflictResult
      || codexConflictResult.state !== 'failed'
      || codexConflictResult.code !== 'adapterArgumentConflict'
      || codexConflictResult.generationStarted !== false
      || fs.existsSync(codexConflictCapture)) {
      throw new AssertionFailure('V05i built-in Codex did not fail closed with adapterArgumentConflict before launch', { codexConflictFrames, captureExists: fs.existsSync(codexConflictCapture) });
    }

    // V05j: Codex turn.error preserves safe error tag/details while redacting bearer/env secret.
    const codexSecret = 'SYNTHETIC_CODEX_SECRET_99887766';
    const codexFailReq = {
      protocolVersion: 8,
      type: 'start',
      run: { id: 'verifyCdx03', name: 'verify-codex-error', deadlineAt: null },
      execution: { executor: 'codex-offline', model: 'gpt-6.3-astra', reasoningEffort: 'low' },
      workspace: sandbox.project,
      prompt: 'Trigger sanitized turn failure.',
      args: [],
      codex: { cliSource: 'cli', bypassHookTrust: false },
      communication: false,
      resume: true,
      permissionMode: 'default',
      runtime: { directory: codexRuntimeDir },
    };
    const codexFail = await execAdapterV8('V05j-codex-v8-sanitized-turn-error', codexEntry, codexFailReq, {
      env: { ...codexEnvBase, VERIFY_CODEX_FAIL: '1', VERIFY_CODEX_SECRET: codexSecret },
    });
    const codexFailFrames = codexFail.frames;
    const codexFailResult = codexFailFrames.find((f) => f.type === 'result');
    if (!codexFailResult
      || codexFailResult.state !== 'failed'
      || codexFailResult.code !== 'backendFailed'
      || typeof codexFailResult.message !== 'string'
      || !codexFailResult.message.includes('rate_limit_exceeded')
      || !codexFailResult.message.includes('Retry after 5s')
      || codexFail.res.stdout.includes(codexSecret)) {
      throw new AssertionFailure('V05j built-in Codex turn.error failed to preserve safe diagnostics or leaked secret', codexFailFrames);
    }

    // V06-V08: Official staged/agent-subagent local --target generic install (publishes generic platform snapshot; zero-config folds Skill to native-only)
    execAw('V06a-target-set-generic', [
      'target', 'set', 'generic', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.set' });
    const genericInstall = execAw('V06b-install-subagent-generic', [
      'plugin', 'install', 'staged/agent-subagent', '--scope', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });

    const genericSkillDir = path.join(sandbox.project, '.agents/skills/spawn-subagent');
    const genericSkillPath = path.join(genericSkillDir, 'SKILL.md');
    const genericInstructionsPath = path.join(genericSkillDir, 'assets/task-instructions.md');
    const genericOwnerPath = path.join(genericSkillDir, '.agent-workflows-owner.json');
    const genericExternalRefPath = path.join(genericSkillDir, 'references/external-execution.md');
    if (!fs.existsSync(genericSkillPath) || !fs.existsSync(genericInstructionsPath) || !fs.existsSync(genericOwnerPath)) {
      throw new AssertionFailure('V06b staged/agent-subagent generic install missed SKILL.md, task-instructions.md, or owner marker on disk');
    }
    if (fs.existsSync(genericExternalRefPath)) {
      throw new AssertionFailure('V06b zero-config generic install should fold to minimal native skill without references/external-execution.md');
    }
    const genericCmdInstallResult = genericInstall.json.data?.commandResults?.find(
      (c) => c.selector === 'staged/agent-subagent' && c.state === 'completed',
    );
    if (!genericCmdInstallResult
      || !genericCmdInstallResult.invocationSelectors?.includes('staged/agent-subagent/generic')) {
      throw new AssertionFailure('V06b local generic install did not publish completed staged/agent-subagent command package with staged/agent-subagent/generic selector', genericInstall.json.data?.commandResults);
    }
    if (fs.existsSync(path.join(sandbox.env.AW_HOME, 'platforms', 'generic', 'permission-ownership'))) {
      throw new AssertionFailure('V06b generic install must skip structured host permission projection');
    }

    const expectedGuideSubcommands = ['inspect', 'list', 'read', 'run', 'send', 'stop', 'wait'];
    const genericCmdShow = execAw('V07-generic-managed-command-show', [
      'command', 'show', 'staged/agent-subagent', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.show' });
    const genericCmdRec = genericCmdShow.json.data?.commands?.[0];
    if (!genericCmdRec || genericCmdRec.availability !== 'ready'
      || genericCmdRec.runtimeConfigScope !== 'platform'
      || genericCmdRec.requiresPlatformContext !== true
      || !genericCmdRec.runtimeConfigPlatforms?.includes('generic')
      || [...(genericCmdRec.subcommands ?? [])].sort().join(',') !== expectedGuideSubcommands.join(',')
      || !genericCmdRec.resourceRoot || !fs.existsSync(genericCmdRec.resourceRoot)) {
      throw new AssertionFailure('V07 staged/agent-subagent command show did not expose ready platform-scoped generic snapshot and seven routes', genericCmdRec);
    }
    const genericSnapPath0 = path.join(genericCmdRec.resourceRoot, '.aw', 'runtime-config', 'generic.json');
    if (!fs.existsSync(genericSnapPath0)) {
      throw new AssertionFailure('V07 missing .aw/runtime-config/generic.json in published command revision', { genericSnapPath0 });
    }
    const genericSnap0 = JSON.parse(fs.readFileSync(genericSnapPath0, 'utf8'));
    if (genericSnap0.kind !== 'aw-command-runtime-config' || genericSnap0.scope !== 'platform'
      || genericSnap0.platform !== 'generic'
      || genericSnap0.effectiveValues?.subagentRetentionHours !== 72) {
      throw new AssertionFailure('V07 .aw/runtime-config/generic.json did not match expected platform-scoped generic snapshot', genericSnap0);
    }

    const retentionCfg = execAw('V08-config-retention-default', [
      'plugin', 'config', 'get', 'staged/agent-subagent', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.get' });
    const retentionField = retentionCfg.json.data?.fields?.find((f) => f.key === 'subagentRetentionHours')
      ?? retentionCfg.json.data?.values?.subagentRetentionHours;
    const effectiveRetention = typeof retentionField === 'number'
      ? retentionField
      : (retentionField?.effectiveValue ?? retentionField?.value ?? retentionCfg.json.data?.effectiveValues?.subagentRetentionHours);
    if (effectiveRetention !== 72) {
      throw new AssertionFailure(`V08 expected default subagentRetentionHours=72, got ${JSON.stringify(effectiveRetention)}`, retentionCfg.json.data);
    }

    const subagentGuide = execAw('V08b-plugin-guide-agent-guide', [
      'plugin', 'guide', 'staged/agent-subagent', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.guide' });
    const guideRetentionField = subagentGuide.json.data?.config?.fields?.find((f) => f.key === 'subagentRetentionHours');
    if (subagentGuide.json.data?.guide?.source !== 'agent-guide'
      || subagentGuide.json.data?.guide?.relativePath !== './docs/agent-guide.md'
      || subagentGuide.json.data?.guide?.untrustedAuthorContent !== true
      || guideRetentionField?.hasDefault !== true) {
      throw new AssertionFailure('V08b staged/agent-subagent plugin guide did not expose agent-guide source and hasDefault metadata', subagentGuide.json.data);
    }

    // V08c: Author & install hostless kind: "command" Adapter v8 probe plugin (probe-local/probe-v8-adapter) for offline generic + native verification
    execAw('V08c1-probe-catalog-create', [
      'dev', 'catalog', 'create', '--workspace-root', sandbox.workspace,
      '--owner-name', 'AW Verify', '--display-name', 'AW Probe V8 Catalog', '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.create' });

    const probeDir = path.join(sandbox.workspace, 'plugins', 'probe-v8-adapter');
    fs.mkdirSync(path.join(probeDir, '.agents-plugin'), { recursive: true });
    fs.mkdirSync(path.join(probeDir, 'commands'), { recursive: true });
    writeJson(path.join(probeDir, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4,
      kind: 'command',
      name: 'probe-v8-adapter',
      version: '0.1.0',
      description: 'Offline deterministic Adapter v8 verification probe',
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
      requires: {
        aw: { capabilities: ['aw.command-plugin.v1', 'aw.managed-commands.v3', 'aw.plugin-manifest.v4'] },
      },
      command: {
        sourceDir: './commands',
        mode: 'static',
        routes: {
          subcommands: [
            {
              name: 'serve',
              runner: 'node',
              entry: 'adapter.mjs',
              args: [],
              contracts: [{ id: 'aw.subagent-adapter.v8', title: 'Probe V8 Adapter', defaultKey: 'probe-v8' }],
            },
          ],
        },
      },
    });
    writeProbeV8AdapterSource(path.join(probeDir, 'commands', 'adapter.mjs'));
    fs.writeFileSync(path.join(probeDir, 'README.md'), '# Probe V8 Adapter\n\nDeterministic Adapter v8 probe.\n', 'utf8');

    execAw('V08c2-probe-validate', [
      'dev', 'plugin', 'validate', probeDir, '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.plugin.validate' });
    const probeBuild = execAw('V08c3-probe-catalog-build', [
      'dev', 'catalog', 'build', '--workspace-root', sandbox.workspace, '--json',
    ], { cwd: sandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.build' });
    const probeSnap = probeBuild.json.data?.outputRoot;
    if (!probeSnap || !fs.existsSync(probeSnap)) {
      throw new AssertionFailure('V08c3 probe-v8-adapter catalog build did not produce outputRoot');
    }
    execAw('V08c4-probe-source-add', [
      'source', 'add', 'probe-local', '--path', probeSnap, '--no-auto-check', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });
    execAw('V08c5-probe-source-sync', [
      'source', 'sync', 'probe-local', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });
    execAw('V08c6-probe-install', [
      'plugin', 'install', 'probe-local/probe-v8-adapter', '--scope', 'user', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    const probeShow = execAw('V08c7-show-probe-command', [
      'command', 'show', 'probe-local/probe-v8-adapter', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.show' });
    const probeCommand = probeShow.json.data?.commands?.[0];
    if (probeCommand?.availability !== 'ready' || probeCommand.pluginKind !== 'command'
      || !probeCommand.revision || !probeCommand.resourceRoot || !fs.existsSync(probeCommand.resourceRoot)
      || !probeCommand.contracts?.some(({ contract, route }) => contract?.id === 'aw.subagent-adapter.v8'
        && route?.kind === 'subcommand' && route.name === 'serve')) {
      throw new AssertionFailure('V08c7 standalone command plugin did not expose a ready Adapter v8 contract on disk', probeCommand);
    }

    // V09a: Configure --platform generic subagentCommands + native static rules, verify Skill expansion & subagentRetentionHours snapshot refresh
    const genericLedgerPath = path.join(sandbox.root, 'probe-v8-generic-ledger.json');
    const genericSubagentCommands = [
      {
        key: 'probe-v8',
        adapter: 'plugin',
        plugin: 'probe-local/probe-v8-adapter',
        subcommand: 'serve',
        args: [genericLedgerPath],
        description: 'Generic offline deterministic Adapter v8 probe executor',
      },
      {
        key: 'acp-offline',
        adapter: 'acp',
        acpPreset: 'custom',
        acpCommand: process.execPath,
        args: [acpResponderPath],
        description: 'Generic built-in ACP with a local stdio responder',
      },
    ];
    const genericNativeRules = {
      modelsPolicy: 'override',
      models: [
        { id: 'generic-fast-model', routingScope: 'auto' },
        { id: 'legacy-*', routingScope: 'disabled', reason: 'Generic disabled test rule' },
      ],
    };
    execAw('V09a1-generic-config-set-executors', [
      'plugin', 'config', 'set', 'staged/agent-subagent', 'subagentCommands',
      '--context', 'project', '--platform', 'generic',
      '--value-json', JSON.stringify(genericSubagentCommands), '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.set' });
    execAw('V09a2-generic-config-set-native-apply', [
      'plugin', 'config', 'set', 'staged/agent-subagent', 'native',
      '--context', 'project', '--platform', 'generic',
      '--value-json', JSON.stringify(genericNativeRules), '--apply', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.set' });

    const genericSkillBody = fs.readFileSync(genericSkillPath, 'utf8');
    const genericSelectionRefPath = path.join(genericSkillDir, 'references/executor-selection.md');
    const genericCommRefPath = path.join(genericSkillDir, 'references/communication.md');
    if (!fs.existsSync(genericExternalRefPath) || !fs.existsSync(genericSelectionRefPath) || !fs.existsSync(genericCommRefPath)) {
      throw new AssertionFailure('V09a2 generic config apply with subagentCommands did not render references/executor-selection.md, external-execution.md, and communication.md');
    }
    const genericSelectionRefBody = fs.readFileSync(genericSelectionRefPath, 'utf8');
    const genericExternalRefBody = fs.readFileSync(genericExternalRefPath, 'utf8');
    const genericCommRefBody = fs.readFileSync(genericCommRefPath, 'utf8');
    const expectedGenericCmdPrefix = 'aw command run staged/agent-subagent/generic --';
    for (const rel of walkRelativeFiles(genericSkillDir)) {
      if (fs.readFileSync(path.join(genericSkillDir, rel), 'utf8').includes('{{aw.command}}')) {
        throw new AssertionFailure(`V09a2 deployed generic spawn-subagent file "${rel}" leaked unresolved {{aw.command}}`);
      }
    }
    if (!genericSkillBody.includes('references/external-execution.md')
      || !genericSelectionRefBody.includes(`${expectedGenericCmdPrefix} inspect`)
      || !genericExternalRefBody.includes(`${expectedGenericCmdPrefix} run`)
      || !genericCommRefBody.includes(`${expectedGenericCmdPrefix} read`)
      || !genericSkillBody.includes('generic-fast-model')
      || !genericSkillBody.includes('legacy-*')
      || fs.existsSync(path.join(genericSkillDir, 'agents', 'openai.yaml'))) {
      throw new AssertionFailure('V09a2 generic spawn-subagent Skill did not expand generic selector across references, render native static rules, or omit openai.yaml', {
        hasRefLink: genericSkillBody.includes('references/external-execution.md'),
        hasSelectionPrefix: genericSelectionRefBody.includes(`${expectedGenericCmdPrefix} inspect`),
        hasExternalPrefix: genericExternalRefBody.includes(`${expectedGenericCmdPrefix} run`),
        hasCommPrefix: genericCommRefBody.includes(`${expectedGenericCmdPrefix} read`),
        hasNativeAllow: genericSkillBody.includes('generic-fast-model'),
        hasNativeDisabled: genericSkillBody.includes('legacy-*'),
      });
    }

    const genericCmdAfterExec = execAw('V09a3-generic-command-show-after-executors', [
      'command', 'show', 'staged/agent-subagent', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.show' });
    const revBeforeRetention = genericCmdAfterExec.json.data?.commands?.[0]?.revision;
    if (!revBeforeRetention) {
      throw new AssertionFailure('V09a3 missing revision after generic executor apply', genericCmdAfterExec.json.data);
    }

    execAw('V09a4-generic-retention-commandonly-refresh', [
      'plugin', 'config', 'set', 'staged/agent-subagent', 'subagentRetentionHours',
      '--context', 'project', '--platform', 'generic',
      '--value-json', '24', '--apply', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.set' });
    const genericCmdAfterRetention = execAw('V09a5-generic-command-show-after-retention', [
      'command', 'show', 'staged/agent-subagent', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.show' });
    const genericCmdRecAfter = genericCmdAfterRetention.json.data?.commands?.[0];
    if (!genericCmdRecAfter?.revision || genericCmdRecAfter.revision === revBeforeRetention
      || !genericCmdRecAfter.runtimeConfigPlatforms?.includes('generic')) {
      throw new AssertionFailure('V09a5 standalone subagentRetentionHours update on generic did not generate a new revision', {
        revBeforeRetention,
        genericCmdRecAfter,
      });
    }
    const genericSnapAfter = JSON.parse(
      fs.readFileSync(path.join(genericCmdRecAfter.resourceRoot, '.aw', 'runtime-config', 'generic.json'), 'utf8'),
    );
    if (genericSnapAfter.kind !== 'aw-command-runtime-config' || genericSnapAfter.scope !== 'platform'
      || genericSnapAfter.platform !== 'generic'
      || genericSnapAfter.effectiveValues?.subagentRetentionHours !== 24
      || !genericSnapAfter.effectiveValues?.subagentCommands?.some((c) => c.key === 'probe-v8')) {
      throw new AssertionFailure('V09a5 refreshed .aw/runtime-config/generic.json missing updated retention=24 or probe-v8', genericSnapAfter);
    }

    // V09b: Real 7-verb runtime via `aw command run staged/agent-subagent/generic --` + installedIdentity.platform === 'generic'
    const subGeneric = (id, subArgs, opts = {}) => {
      const out = execAw(id, ['command', 'run', 'staged/agent-subagent/generic', '--', ...subArgs], opts);
      let payload = null;
      if (subArgs.includes('--json')) {
        try {
          payload = JSON.parse(out.res.stdout);
        } catch (err) {
          throw new AssertionFailure(`${id}: generic subagent --json stdout was not valid JSON (${err.message})`, {
            stdout: out.res.stdout.slice(0, 500),
            stderr: out.res.stderr.slice(0, 500),
          });
        }
      }
      return { ...out, payload };
    };

    const gInspect = subGeneric('V09b1-generic-verb-inspect', ['inspect', '--executor', 'probe-v8', '--json'], { expectedExit: 0 });
    if (gInspect.payload.source !== 'dynamic' || gInspect.payload.environment !== 'available'
      || !gInspect.payload.models?.some((m) => m.id === 'probe-fast')) {
      throw new AssertionFailure('V09b1 generic inspect --executor probe-v8 did not return expected dynamic models', gInspect.payload);
    }
    const gRun = subGeneric('V09b2-generic-verb-run-wait', [
      'run', '--executor', 'probe-v8', '--model', 'probe-fast', '--name', 'generic-v8-sync',
      '--prompt', 'GENERIC_V8_SYNC_OK', '--no-interactive', '--wait-ms', '600000', '--json',
    ], { expectedExit: 0 });
    const gHandle = gRun.payload.run;
    if (!gHandle || gRun.payload.state !== 'completed' || gRun.payload.answer !== 'complete'
      || gRun.payload.text !== 'GENERIC_V8_SYNC_OK' || !gRun.payload.path) {
      throw new AssertionFailure('V09b2 generic run --wait-ms 600000 did not satisfy v8 contract', gRun.payload);
    }
    const gExecDir = path.dirname(gRun.payload.path);
    const gOwner = JSON.parse(fs.readFileSync(path.join(gExecDir, 'owner.json'), 'utf8'));
    const gCurrent = JSON.parse(fs.readFileSync(path.resolve(gExecDir, '..', '..', 'current.json'), 'utf8'));
    if (gOwner.installedIdentity?.platform !== 'generic' || gCurrent.installedIdentity?.platform !== 'generic') {
      throw new AssertionFailure('V09b2 durable run metadata did not record installedIdentity.platform === "generic"', {
        ownerPlatform: gOwner.installedIdentity?.platform,
        currentPlatform: gCurrent.installedIdentity?.platform,
      });
    }
    const gRead = subGeneric('V09b3-generic-verb-read', ['read', '--run', gHandle, '--json'], { expectedExit: 0 });
    if (gRead.payload.source !== 'live' || gRead.payload.text !== 'GENERIC_V8_SYNC_OK') {
      throw new AssertionFailure('V09b3 generic read did not return expected answer text', gRead.payload);
    }
    const gList = subGeneric('V09b4-generic-verb-list', ['list', '--json'], { expectedExit: 0 });
    if (!gList.payload.runs?.some((r) => r.run === gHandle && r.state === 'completed')) {
      throw new AssertionFailure('V09b4 generic list missing completed generic run', gList.payload);
    }
    const gStop = subGeneric('V09b5-generic-verb-stop', ['stop', '--run', gHandle, '--json'], { expectedExit: 0 });
    if (gStop.payload.local_stopped !== true) {
      throw new AssertionFailure('V09b5 generic stop did not confirm local_stopped=true', gStop.payload);
    }
    const gLiveStart = subGeneric('V09b6-generic-verb-run-live', [
      'run', '--executor', 'probe-v8', '--name', 'generic-v8-live', '--prompt', 'GENERIC_LIVE_INIT', '--json',
    ], { expectedExit: 0 });
    const gLiveHandle = gLiveStart.payload.run;
    const gLiveWait1 = subGeneric('V09b7-generic-verb-wait-events', [
      'wait', '--run', gLiveHandle, '--since', '0', '--wait-ms', '15000', '--json',
    ], { expectedExit: 0 });
    const gLiveNextSince = gLiveWait1.payload.runs?.[0]?.next_since;
    if (gLiveWait1.payload.status !== 'events' || typeof gLiveNextSince !== 'number'
      || !gLiveWait1.payload.runs?.[0]?.events?.some((ev) => ev.text === 'READY_FOR_PARENT_INPUT')) {
      throw new AssertionFailure('V09b7 generic wait --since 0 did not observe READY_FOR_PARENT_INPUT', gLiveWait1.payload);
    }
    const gLiveSend = subGeneric('V09b8-generic-verb-send', [
      'send', '--run', gLiveHandle, '--text', 'GENERIC_PARENT_REPLY', '--json',
    ], { expectedExit: 0 });
    if (gLiveSend.payload.delivery !== 'queued') {
      throw new AssertionFailure('V09b8 generic send did not return delivery=queued', gLiveSend.payload);
    }
    const gLiveWait2 = subGeneric('V09b9-generic-verb-wait-settled', [
      'wait', '--run', gLiveHandle, '--mode', 'all', '--since', String(gLiveNextSince), '--wait-ms', '15000', '--json',
    ], { expectedExit: 0 });
    if (gLiveWait2.payload.status !== 'settled' || gLiveWait2.payload.runs?.[0]?.state !== 'completed'
      || gLiveWait2.payload.runs?.[0]?.text !== 'INTERACTIVE_FINAL:GENERIC_PARENT_REPLY') {
      throw new AssertionFailure('V09b9 generic interactive run did not settle with parent reply', gLiveWait2.payload);
    }

    // V09b10-V09b13: AW network proxy injection into staged agent-subagent child env + credential redaction in adapter output
    const subagentProxySecret = 'SYNTHETIC_PROXY_SECRET_4455';
    const subagentProxyUrl = `http://proxyuser:${subagentProxySecret}@127.0.0.1:8888`;
    const proxySetSub = execAw('V09b10-subagent-proxy-set', [
      'proxy', 'set', '--url-stdin', '--json',
    ], {
      input: JSON.stringify({ url: subagentProxyUrl, noProxy: 'localhost,127.0.0.1' }),
      expectedExit: 0,
      expectedStatus: 'success',
      expectedCommand: 'proxy.set',
    });
    if (proxySetSub.res.stdout.includes(subagentProxySecret) || proxySetSub.res.stderr.includes(subagentProxySecret)
      || proxySetSub.json.data?.global?.proxy?.url !== 'http://***@127.0.0.1:8888') {
      throw new AssertionFailure('V09b10 aw proxy set leaked secret or failed to redact global proxy URL', proxySetSub.json.data);
    }
    const gProxyRun = subGeneric('V09b11-generic-acp-proxy-env-and-redaction', [
      'run', '--executor', 'acp-offline', '--name', 'generic-proxy-probe',
      '--prompt', 'VERIFY_PROXY_PROBE', '--no-interactive', '--wait-ms', '30000', '--json',
    ], { expectedExit: 0 });
    const gProxyAnswerDisk = gProxyRun.payload.path && fs.existsSync(gProxyRun.payload.path)
      ? fs.readFileSync(gProxyRun.payload.path, 'utf8')
      : '';
    if (gProxyRun.payload.state !== 'completed' || gProxyRun.payload.answer !== 'complete'
      || !gProxyRun.payload.text?.includes('PROXY_PROBE exact=true lc=true no=localhost,127.0.0.1')
      || !/raw=http:\/\/(?:\[redacted\]:\[redacted\]|\*\*\*)@127\.0\.0\.1:8888/.test(gProxyRun.payload.text)
      || gProxyRun.res.stdout.includes(subagentProxySecret)
      || gProxyRun.res.stdout.includes('proxyuser')
      || gProxyRun.res.stderr.includes(subagentProxySecret)
      || gProxyAnswerDisk.includes(subagentProxySecret)) {
      throw new AssertionFailure('V09b11 staged agent-subagent failed to inject AW proxy env or leaked proxy credentials', {
        payload: gProxyRun.payload,
        answerDisk: gProxyAnswerDisk,
      });
    }
    execAw('V09b12-subagent-proxy-unset-all', [
      'proxy', 'unset', '--all', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'proxy.unset' });
    const gProxyCleared = subGeneric('V09b13-generic-acp-proxy-cleared', [
      'run', '--executor', 'acp-offline', '--name', 'generic-proxy-cleared',
      '--prompt', 'VERIFY_PROXY_PROBE', '--no-interactive', '--wait-ms', '30000', '--json',
    ], { expectedExit: 0 });
    if (gProxyCleared.payload.state !== 'completed'
      || !gProxyCleared.payload.text?.includes('PROXY_PROBE exact=false lc=false')
      || !gProxyCleared.payload.text.includes('raw=NONE')) {
      throw new AssertionFailure('V09b13 proxy unset --all did not stop injecting proxy env into adapter', gProxyCleared.payload);
    }

    // V09c: Downstream staged/agent-explore on --target generic preserves external executor in candidate pool
    const explorePoolConfig = {
      scope: 'strict',
      candidates: [
        { executor: 'probe-v8', minEffort: 'low', maxEffort: 'medium' },
        { executor: 'native', minEffort: 'medium' },
      ],
    };
    execAw('V09c1-explore-config-set-generic-pool', [
      'plugin', 'config', 'set', 'staged/agent-explore', 'explorePool',
      '--context', 'project', '--platform', 'generic',
      '--value-json', JSON.stringify(explorePoolConfig), '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.set' });
    execAw('V09c2-explore-install-generic', [
      'plugin', 'install', 'staged/agent-explore', '--scope', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    const genericExploreSkillPath = path.join(sandbox.project, '.agents/skills/explore-facts/SKILL.md');
    if (!fs.existsSync(genericExploreSkillPath)) {
      throw new AssertionFailure('V09c2 staged/agent-explore generic install did not write explore-facts/SKILL.md');
    }
    const genericExploreBody = fs.readFileSync(genericExploreSkillPath, 'utf8');
    if (!genericExploreBody.includes('`probe-v8`') || !genericExploreBody.includes('`scope: strict`')
      || genericExploreBody.includes('{{aw.fragment')) {
      throw new AssertionFailure('V09c2 generic explore-facts/SKILL.md did not preserve external executor probe-v8 and strict pool scope', {
        hasProbeV8: genericExploreBody.includes('`probe-v8`'),
        hasStrict: genericExploreBody.includes('`scope: strict`'),
      });
    }

    // V09d: Offline `aw dev skill export --platform generic` degrades agent-subagent & agent-explore to pure native while rejecting static web-feedback
    const exportSubagentDir = path.join(sandbox.root, 'offline-export-subagent-generic');
    execAw('V09d1-offline-export-subagent-generic', [
      'dev', 'skill', 'export', 'staged/agent-subagent',
      '--platform', 'generic', '--scope', 'project', '--out', exportSubagentDir, '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.skill.export' });
    const exportedSubagentFiles = walkRelativeFiles(exportSubagentDir);
    const exportedSubagentSkillPath = path.join(exportSubagentDir, 'skills', 'spawn-subagent', 'SKILL.md');
    if (!fs.existsSync(exportedSubagentSkillPath)
      || exportedSubagentFiles.some((f) => f.endsWith('references/external-execution.md') || f.endsWith('references/communication.md'))) {
      throw new AssertionFailure('V09d1 offline export of agent-subagent missed SKILL.md or retained external-execution/communication docs', {
        exportedSubagentFiles,
      });
    }
    for (const rel of exportedSubagentFiles) {
      const content = fs.readFileSync(path.join(exportSubagentDir, rel), 'utf8');
      if (content.includes('{{aw.command}}')) {
        throw new AssertionFailure(`V09d1 offline exported agent-subagent file "${rel}" leaked {{aw.command}}`);
      }
    }
    const exportedSubagentBody = fs.readFileSync(exportedSubagentSkillPath, 'utf8');
    if (exportedSubagentBody.includes('probe-v8')
      || !exportedSubagentBody.includes('generic-fast-model')
      || !exportedSubagentBody.includes('legacy-*')) {
      throw new AssertionFailure('V09d1 offline exported agent-subagent must strip external executors while retaining native static rules', {
        hasProbeV8: exportedSubagentBody.includes('probe-v8'),
        hasNativeAllow: exportedSubagentBody.includes('generic-fast-model'),
        hasNativeDisabled: exportedSubagentBody.includes('legacy-*'),
      });
    }

    const exportExploreDir = path.join(sandbox.root, 'offline-export-explore-generic');
    execAw('V09d2-offline-export-explore-generic', [
      'dev', 'skill', 'export', 'staged/agent-explore',
      '--platform', 'generic', '--scope', 'project', '--out', exportExploreDir, '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.skill.export' });
    const exportedExploreFiles = walkRelativeFiles(exportExploreDir);
    const exportedExploreSkillPath = path.join(exportExploreDir, 'skills', 'explore-facts', 'SKILL.md');
    if (!fs.existsSync(exportedExploreSkillPath)) {
      throw new AssertionFailure('V09d2 offline export of agent-explore missed explore-facts/SKILL.md', { exportedExploreFiles });
    }
    for (const rel of exportedExploreFiles) {
      const content = fs.readFileSync(path.join(exportExploreDir, rel), 'utf8');
      if (content.includes('{{aw.command}}') || content.includes('{{aw.fragment')) {
        throw new AssertionFailure(`V09d2 offline exported agent-explore file "${rel}" leaked unresolved placeholder`);
      }
    }
    const exportedExploreBody = fs.readFileSync(exportedExploreSkillPath, 'utf8');
    if (exportedExploreBody.includes('probe-v8')
      || !exportedExploreBody.includes('`scope: prefer`')
      || exportedExploreBody.includes('`scope: strict`')) {
      throw new AssertionFailure('V09d2 offline exported agent-explore must strip external candidate and downgrade damaged strict pool to prefer', {
        hasProbeV8: exportedExploreBody.includes('probe-v8'),
        hasPrefer: exportedExploreBody.includes('`scope: prefer`'),
        hasStrict: exportedExploreBody.includes('`scope: strict`'),
      });
    }

    const exportWebFeedbackDir = path.join(sandbox.root, 'offline-export-web-feedback-generic');
    const wfExportRejected = execAw('V09d3-offline-export-web-feedback-rejected', [
      'dev', 'skill', 'export', 'staged/web-feedback',
      '--platform', 'generic', '--scope', 'project', '--out', exportWebFeedbackDir, '--json',
    ], { expectedExit: 1, expectedStatus: 'failed', expectedCommand: 'dev.skill.export' });
    if (!wfExportRejected.json.diagnostics.some((d) => d.code === 'commandReferenceInvalid')
      || fs.existsSync(exportWebFeedbackDir)) {
      throw new AssertionFailure('V09d3 offline export of static command plugin web-feedback must fail closed with commandReferenceInvalid and zero output dir', {
        diagnostics: wfExportRejected.json.diagnostics,
        exportDirExists: fs.existsSync(exportWebFeedbackDir),
      });
    }

    // V09e: PR #241 modelProfiles specificity merge, two-step minEffort/maxEffort clamping,
    // merge online-priority, legacy folding / --include-legacy, "none"/"unknown" text disambiguation,
    // authoritative static efforts fail-closed run pre-check, and config-suggestions profile/effort providers.
    const routingModelProfiles = [
      {
        id: 'matrix-*',
        tiers: ['standard'],
        minEffort: 'medium',
        strengths: 'Wildcard family strength',
      },
      {
        id: 'matrix-alpha',
        tiers: ['strong', 'frontier'],
        maxEffort: 'high',
        avoid: 'Exact avoid note',
      },
    ];
    const genericRoutingCommands = [
      ...genericSubagentCommands,
      {
        key: 'probe-routing',
        adapter: 'plugin',
        plugin: 'probe-local/probe-v8-adapter',
        subcommand: 'serve',
        args: [genericLedgerPath, '--introspect-mode', 'routing-matrix'],
        communication: false,
        modelsPolicy: 'merge',
        models: [
          { id: 'matrix-alpha', efforts: ['low'], reason: 'Channel note on alpha' },
          { id: 'matrix-no-effort', efforts: [], reason: 'Explicit opt-out' },
          { id: 'matrix-explicit', routingScope: 'explicit-only', reason: 'Manual only' },
        ],
        description: 'Routing matrix probe for modelProfiles, clamping, legacy folding, and disambiguation',
      },
      {
        key: 'probe-override',
        adapter: 'plugin',
        plugin: 'probe-local/probe-v8-adapter',
        subcommand: 'serve',
        args: [genericLedgerPath],
        communication: false,
        modelsPolicy: 'override',
        models: [
          { id: 'override-only', efforts: ['low', 'medium'] },
        ],
        description: 'Override static menu probe for fail-closed run effort pre-check',
      },
      {
        key: 'acp-static',
        adapter: 'acp',
        acpPreset: 'custom',
        acpCommand: process.execPath,
        acpInspectMode: 'static',
        args: [acpResponderPath],
        communication: false,
        models: [
          { id: 'acp-static-m1', efforts: ['low'] },
        ],
        description: 'Static ACP inspectMode probe for fail-closed run effort pre-check',
      },
    ];
    execAw('V09e1a-config-set-model-profiles', [
      'plugin', 'config', 'set', 'staged/agent-subagent', 'modelProfiles',
      '--context', 'project',
      '--value-json', JSON.stringify(routingModelProfiles), '--apply', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.set' });
    execAw('V09e1b-config-set-generic-routing-commands', [
      'plugin', 'config', 'set', 'staged/agent-subagent', 'subagentCommands',
      '--context', 'project', '--platform', 'generic',
      '--value-json', JSON.stringify(genericRoutingCommands), '--apply', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.set' });
    const genericSelectionAfterProfiles = fs.readFileSync(
      path.join(genericSkillDir, 'references/executor-selection.md'),
      'utf8',
    );
    if (!genericSelectionAfterProfiles.includes('matrix-alpha')
      || !genericSelectionAfterProfiles.includes('Wildcard family strength')
      || !genericSelectionAfterProfiles.includes('Exact avoid note')) {
      throw new AssertionFailure('V09e1b rendered generic executor-selection.md did not project specificity-merged modelProfiles', {
        excerpt: genericSelectionAfterProfiles.slice(0, 600),
      });
    }

    const routingInspectJson = subGeneric('V09e2-inspect-routing-matrix-json', [
      'inspect', '--executor', 'probe-routing', '--json',
    ], { expectedExit: 0 });
    const alphaModel = routingInspectJson.payload.models?.find((m) => m.id === 'matrix-alpha');
    const noEffortModel = routingInspectJson.payload.models?.find((m) => m.id === 'matrix-no-effort');
    const unknownSupportModel = routingInspectJson.payload.models?.find((m) => m.id === 'matrix-unknown-support');
    const litNoneModel = routingInspectJson.payload.models?.find((m) => m.id === 'matrix-lit-none');
    const litUnknownModel = routingInspectJson.payload.models?.find((m) => m.id === 'matrix-lit-unknown');
    const legacyFolded = routingInspectJson.payload.legacyModels?.find((m) => m.id === 'matrix-legacy');
    if (!alphaModel
      || alphaModel.efforts?.join(',') !== 'low,medium,high,xhigh'
      || alphaModel.tiers?.join(',') !== 'strong,frontier'
      || alphaModel.effortBounds?.minEffort !== 'medium' || alphaModel.effortBounds?.maxEffort !== 'high'
      || alphaModel.tierEfforts?.fast !== 'medium' || alphaModel.tierEfforts?.standard !== 'medium'
      || alphaModel.tierEfforts?.strong !== 'high' || alphaModel.tierEfforts?.frontier !== 'high'
      || alphaModel.strengths !== 'Wildcard family strength'
      || alphaModel.avoid !== 'Exact avoid note'
      || alphaModel.reason !== 'Channel note on alpha'
      || routingInspectJson.payload.models?.some((m) => m.id === 'matrix-legacy')
      || !legacyFolded
      || noEffortModel?.effortSupport !== 'none'
      || unknownSupportModel?.effortSupport !== 'unknown'
      || litNoneModel?.effortSupport !== 'separate' || litNoneModel.efforts?.join(',') !== 'none'
      || litUnknownModel?.effortSupport !== 'separate' || litUnknownModel.efforts?.join(',') !== 'unknown') {
      throw new AssertionFailure('V09e2 inspect routing-matrix JSON did not satisfy modelProfiles merge, two-step clamping, merge online-priority, legacy folding, and effortSupport semantics', routingInspectJson.payload);
    }

    const routingInspectText = subGeneric('V09e3-inspect-routing-matrix-text', [
      'inspect', '--executor', 'probe-routing',
    ], { expectedExit: 0 }).res.stdout;
    if (!/^efforts: low, medium$/m.test(routingInspectText)
      || !/^matrix-alpha \[default\].*\[tiers=strong,frontier\].*\[effort_bounds=medium\.\.high\].*\[efforts=low,medium,high,xhigh\].*\[tier_efforts=fast:medium,standard:medium,strong:high,frontier:high\].*\[strengths=Wildcard family strength\].*\[avoid=Exact avoid note\].*\[reason=Channel note on alpha\]/m.test(routingInspectText)
      || !/^matrix-lit-none .*\[efforts="none"\]/m.test(routingInspectText)
      || !/^matrix-lit-unknown .*\[efforts="unknown"\]/m.test(routingInspectText)
      || !/^matrix-no-effort .*\[efforts=none\]/m.test(routingInspectText)
      || !/^matrix-unknown-support .*\[efforts=unknown\]/m.test(routingInspectText)
      || !/^explicit_only_models: matrix-explicit$/m.test(routingInspectText)
      || !/^legacy_models: matrix-legacy$/m.test(routingInspectText)
      || !routingInspectText.includes('code="introspectionEffortBoundsClamped"')
      || /^matrix-legacy /m.test(routingInspectText)) {
      throw new AssertionFailure('V09e3 inspect routing-matrix text failed profile/bounds/disambiguation/legacy-folding assertions', routingInspectText);
    }

    const includeLegacyText = subGeneric('V09e4-inspect-include-legacy-text', [
      'inspect', '--executor', 'probe-routing', '--include-legacy',
    ], { expectedExit: 0 }).res.stdout;
    if (!/^matrix-legacy \[legacy\]/m.test(includeLegacyText) || /^legacy_models:/m.test(includeLegacyText)) {
      throw new AssertionFailure('V09e4 inspect --include-legacy did not unfold legacy model into <models>', includeLegacyText);
    }

    const includeLegacyAllRejected = subGeneric('V09e5-inspect-include-legacy-all-rejected', [
      'inspect', '--all', '--include-legacy',
    ], { expectedExit: 2 });
    if (!includeLegacyAllRejected.res.stderr.includes('code=argumentsInvalid')
      || !includeLegacyAllRejected.res.stderr.includes('--include-legacy requires --executor KEY')) {
      throw new AssertionFailure('V09e5 inspect --all --include-legacy must fail with argumentsInvalid (exit 2)', {
        stderr: includeLegacyAllRejected.res.stderr,
        stdout: includeLegacyAllRejected.res.stdout,
      });
    }

    const overrideEffortRejected = subGeneric('V09e6-run-override-effort-rejected', [
      'run', '--executor', 'probe-override', '--model', 'override-only', '--reasoning-effort', 'high', '--prompt', 'OVERRIDE_REJECT', '--json',
    ], { expectedExit: 2 });
    if (overrideEffortRejected.payload.error?.code !== 'reasoningEffortUnsupported'
      || !String(overrideEffortRejected.payload.error?.message ?? '').includes('low, medium')) {
      throw new AssertionFailure('V09e6 override static efforts pre-check must reject unsupported --reasoning-effort with reasoningEffortUnsupported (exit 2)', overrideEffortRejected.payload);
    }
    const overrideEffortAllowed = subGeneric('V09e7-run-override-effort-allowed', [
      'run', '--executor', 'probe-override', '--model', 'override-only', '--reasoning-effort', 'medium', '--wait-ms', '600000', '--prompt', 'OVERRIDE_ALLOW_OK', '--json',
    ], { expectedExit: 0 });
    if (overrideEffortAllowed.payload.state !== 'completed' || overrideEffortAllowed.payload.answer !== 'complete') {
      throw new AssertionFailure('V09e7 override static efforts pre-check must allow supported --reasoning-effort', overrideEffortAllowed.payload);
    }

    const acpStaticEffortRejected = subGeneric('V09e8-run-acp-static-effort-rejected', [
      'run', '--executor', 'acp-static', '--model', 'acp-static-m1', '--reasoning-effort', 'high', '--prompt', 'ACP_STATIC_REJECT', '--json',
    ], { expectedExit: 2 });
    if (acpStaticEffortRejected.payload.error?.code !== 'reasoningEffortUnsupported') {
      throw new AssertionFailure('V09e8 ACP static inspectMode must reject unsupported --reasoning-effort with reasoningEffortUnsupported (exit 2)', acpStaticEffortRejected.payload);
    }

    const mergeOptOutRejected = subGeneric('V09e9a-run-merge-optout-effort-rejected', [
      'run', '--executor', 'probe-routing', '--model', 'matrix-no-effort', '--reasoning-effort', 'low', '--prompt', 'OPTOUT_REJECT', '--json',
    ], { expectedExit: 2 });
    if (mergeOptOutRejected.payload.error?.code !== 'reasoningEffortUnsupported') {
      throw new AssertionFailure('V09e9a explicit empty efforts: [] must reject --reasoning-effort even in merge mode', mergeOptOutRejected.payload);
    }
    const mergeFallbackAllowed = subGeneric('V09e9b-run-merge-fallback-effort-allowed', [
      'run', '--executor', 'probe-routing', '--model', 'matrix-alpha', '--reasoning-effort', 'high', '--wait-ms', '600000', '--prompt', 'MERGE_FALLBACK_ALLOW', '--json',
    ], { expectedExit: 0 });
    if (mergeFallbackAllowed.payload.state !== 'completed' || mergeFallbackAllowed.payload.answer !== 'complete') {
      throw new AssertionFailure('V09e9b non-empty static efforts fallback in merge mode must not reject online-supported --reasoning-effort', mergeFallbackAllowed.payload);
    }

    const partAConfigSuggestionsEntry = path.join(guideRoot, 'scripts', 'config-suggestions.mjs');
    const partACommandHost = {
      schemaVersion: 1,
      nodeExecutable: process.execPath,
      cliEntry: ctx.cliEntry,
      awHome: sandbox.env.AW_HOME,
    };
    const runPartASuggest = (id, requestBody) => {
      const res = runCmd(process.execPath, [partAConfigSuggestionsEntry], {
        cwd: sandbox.project,
        env: sandbox.env,
        input: JSON.stringify(requestBody),
        timeoutMs: 15_000,
      });
      fs.writeFileSync(path.join(evidenceSubdir, `${id}.stdout.log`), res.stdout, 'utf8');
      fs.writeFileSync(path.join(evidenceSubdir, `${id}.stderr.log`), res.stderr, 'utf8');
      steps.push({
        id,
        args: [],
        entry: partAConfigSuggestionsEntry,
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        status: null,
        command: null,
        diagnosticCodes: [],
      });
      if (res.exitCode !== 0) {
        throw new AssertionFailure(`${id}: expected exit code 0, got ${res.exitCode}`, {
          stdout: res.stdout.slice(0, 500),
          stderr: res.stderr.slice(0, 500),
        });
      }
      return JSON.parse(res.stdout);
    };
    const suggestModelProfile = runPartASuggest('V09e10-config-suggestions-model-profile', {
      schemaVersion: 2,
      provider: 'executor-model-profile',
      kind: 'object',
      platform: 'generic',
      cwd: sandbox.project,
      commandHost: partACommandHost,
      targets: ['model', 'minEffort', 'maxEffort'],
      hint: 'strong',
      dependencyValues: { executor: 'probe-routing' },
      providerConfigValues: { subagentCommands: genericRoutingCommands, modelProfiles: routingModelProfiles },
      deadlineAt: Date.now() + 10_000,
    });
    const alphaProfileItem = suggestModelProfile.items?.find((item) => item.set?.model === 'matrix-alpha');
    const alphaHighEffortChild = alphaProfileItem?.children?.items?.find((child) => child.set?.minEffort === 'high' && child.set?.maxEffort === 'high');
    if (suggestModelProfile.schemaVersion !== 2
      || suggestModelProfile.status !== 'ok'
      || suggestModelProfile.items?.[0]?.unset?.join(',') !== 'model,minEffort,maxEffort'
      || !alphaProfileItem?.children?.items?.some((child) => child.unset?.join(',') === 'minEffort,maxEffort')
      || !alphaHighEffortChild?.recommendedHints?.includes('strong')
      || alphaHighEffortChild?.recommended !== true) {
      throw new AssertionFailure('V09e10 config-suggestions executor-model-profile did not return expected object/children/recommendedHints contract', suggestModelProfile);
    }
    const suggestScalarEffort = runPartASuggest('V09e11-config-suggestions-scalar-effort', {
      schemaVersion: 2,
      provider: 'executor-effort',
      kind: 'scalar',
      platform: 'generic',
      cwd: sandbox.project,
      commandHost: partACommandHost,
      dependencyValues: { executor: 'probe-routing', model: 'matrix-alpha' },
      providerConfigValues: { subagentCommands: genericRoutingCommands, modelProfiles: routingModelProfiles },
      deadlineAt: Date.now() + 10_000,
    });
    if (suggestScalarEffort.schemaVersion !== 2
      || suggestScalarEffort.status !== 'ok'
      || suggestScalarEffort.items?.map((item) => item.value).join(',') !== 'low,medium,high,xhigh') {
      throw new AssertionFailure('V09e11 config-suggestions executor-effort did not return online effort menu for matrix-alpha', suggestScalarEffort);
    }
    const suggestEffortsSet = runPartASuggest('V09e12-config-suggestions-efforts-set', {
      schemaVersion: 2,
      provider: 'executor-efforts',
      kind: 'set',
      platform: 'generic',
      cwd: sandbox.project,
      commandHost: partACommandHost,
      dependencyValues: { executor: 'probe-routing', id: 'matrix-alpha' },
      providerConfigValues: { subagentCommands: genericRoutingCommands, modelProfiles: routingModelProfiles },
      deadlineAt: Date.now() + 10_000,
    });
    if (suggestEffortsSet.schemaVersion !== 2
      || suggestEffortsSet.status !== 'ok'
      || suggestEffortsSet.items?.map((item) => item.value).join(',') !== 'low,medium,high,xhigh') {
      throw new AssertionFailure('V09e12 config-suggestions executor-efforts did not return set effort menu for matrix-alpha', suggestEffortsSet);
    }

    const partAReport = {
      status: 'pass',
      guideArtifactDigest: guide.artifactDigest,
      acpPresets,
      agentGuideVerified: true,
      genericSkillDeployed: true,
      genericManagedCommandVerified: true,
      genericRetentionRevisionRefreshed: true,
      genericSevenVerbsVerified: true,
      genericInstalledIdentityPlatform: gOwner.installedIdentity.platform,
      genericDownstreamExplorePoolVerified: true,
      genericOfflineExportDegradationVerified: true,
      staticWebFeedbackOfflineExportRejected: true,
      modelProfilesAndRoutingMatrixVerified: true,
      staticEffortPrecheckVerified: true,
      configSuggestionsProfileAndEffortVerified: true,
      subagentRetentionHoursDefault: effectiveRetention,
    };

    // =========================================================================
    // Part B: Full 7-verb runtime with built-in ACP and standalone command adapter.
    // Requires a real detected native host CLI on PATH (zero auth / zero network / zero paid tokens)
    // =========================================================================
    const targetList = execAw('V10-detect-native-host', [
      'target', 'list', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.list' });
    const availabilityById = new Map(
      (targetList.json.data?.availability ?? []).map((entry) => [entry.id, entry.availability]),
    );
    let selectedNativeTarget = null;
    if (ctx.opts.nativeTarget) {
      if (availabilityById.get(ctx.opts.nativeTarget) !== 'available') {
        throw new BlockedError(
          `Requested --native-target "${ctx.opts.nativeTarget}" is not available on PATH (status=${availabilityById.get(ctx.opts.nativeTarget) ?? 'missing'}).`,
        );
      }
      selectedNativeTarget = ctx.opts.nativeTarget;
    } else {
      selectedNativeTarget = PREFERRED_SUBAGENT_NATIVE_TARGETS.find((id) => availabilityById.get(id) === 'available') ?? null;
    }

    let partBReport = null;
    if (!selectedNativeTarget) {
      const reason = 'No real native host CLI (codex/pi/opencode/claude/antigravity/copilot/grok) detected on PATH; 7-verb runtime snapshot requires a native platform installation.';
      if (ctx.opts.requireNativeHost) {
        throw new BlockedError(reason);
      }
      partBReport = {
        status: 'verified-unreachable',
        nativeTarget: null,
        reason,
      };
    } else {
      // If using Codex, trust the isolated sandbox workspace in isolated CODEX_HOME/config.toml (zero auth.json, zero network)
      if (selectedNativeTarget === 'codex') {
        const codexCfgPath = path.join(sandbox.env.CODEX_HOME, 'config.toml');
        fs.writeFileSync(
          codexCfgPath,
          `[projects.${JSON.stringify(sandbox.project)}]\ntrust_level = "trusted"\n`,
          { mode: 0o600 },
        );
      }

      // V12: Install staged/agent-subagent on the real detected native target (offline, zero auth); reuses probe-local/probe-v8-adapter from Part A
      const nativeScope = ['copilot', 'grok'].includes(selectedNativeTarget) ? 'user' : 'project';
      execAw('V12a-target-set-native', [
        'target', 'set', selectedNativeTarget, '--context', nativeScope, '--json',
      ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.set' });
      execAw('V12b-install-subagent-native', [
        'plugin', 'install', 'staged/agent-subagent', '--scope', nativeScope, '--target', selectedNativeTarget, '--yes', '--json',
      ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });

      // V12c: Verify the seven public v8 routes and preservation of both generic and native platform snapshots.
      const guideShow = execAw('V12c-show-subagent-command', [
        'command', 'show', 'staged/agent-subagent', '--json',
      ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.show' });
      const guideCmd = guideShow.json.data?.commands?.[0];
      if (!guideCmd || guideCmd.availability !== 'ready' || !guideCmd.resourceRoot || !fs.existsSync(guideCmd.resourceRoot)
        || [...(guideCmd.subcommands ?? [])].sort().join(',') !== expectedGuideSubcommands.join(',')
        || !guideCmd.runtimeConfigPlatforms?.includes(selectedNativeTarget)
        || !guideCmd.runtimeConfigPlatforms?.includes('generic')) {
        throw new AssertionFailure('V12c staged/agent-subagent command show did not expose seven v8 routes and both native + generic runtimeConfigPlatforms', guideCmd);
      }
      for (const route of ['start', 'message']) {
        const removed = execAw(`V12d-neg-route-${route}-removed`, [
          'command', 'run', `staged/agent-subagent/${selectedNativeTarget}`, '--', route,
        ], { expectedExit: 2 });
        if (!removed.res.stderr.includes('commandRouteNotFound')) {
          throw new AssertionFailure(`V12d expected commandRouteNotFound for removed "${route}" subcommand`, { stderr: removed.res.stderr });
        }
      }
      const runHelp = execAw('V12e-subagent-run-help', [
        'command', 'run', `staged/agent-subagent/${selectedNativeTarget}`, '--', 'run', '--help',
      ], { expectedExit: 0 });
      for (const flag of ['--executor', '--resume', '--no-interactive', '--wait-ms', '--output-file']) {
        if (!runHelp.res.stdout.includes(flag)) {
          throw new AssertionFailure(`V12e subagent run --help output missing "${flag}"`, { stdout: runHelp.res.stdout });
        }
      }

      // Verify dual permission split projection on disk when target projects permissions (codex / claude)
      let permissionsVerified = 'not-projected-on-target';
      if (selectedNativeTarget === 'codex') {
        const rulesDir = path.join(sandbox.project, '.codex', 'rules');
        const ruleFiles = fs.existsSync(rulesDir) ? fs.readdirSync(rulesDir).sort() : [];
        const expectedFiles = [
          'aw-staged-agent-subagent-subagent-control.rules',
          'aw-staged-agent-subagent-subagent-read.rules',
        ];
        if (ruleFiles.join(',') !== expectedFiles.join(',')) {
          throw new AssertionFailure('V12b Codex rules files did not match dual permission split', { ruleFiles, expectedFiles });
        }
        const parseRules = (name) => [...fs.readFileSync(path.join(rulesDir, name), 'utf8')
          .matchAll(/prefix_rule\(pattern = (\[.*\]), decision = "allow"\)/gu)].map(([, p]) => JSON.parse(p));
        const readPrefixes = parseRules(expectedFiles[1]);
        const controlPrefixes = parseRules(expectedFiles[0]);
        const prefixBase = ['aw', 'command', 'run', 'staged/agent-subagent/codex', '--'];
        const readVerbs = readPrefixes.map((p) => p.slice(prefixBase.length).join(' ')).sort();
        const controlVerbs = controlPrefixes.map((p) => p.slice(prefixBase.length).join(' ')).sort();
        if (readVerbs.join(',') !== 'inspect,list,read,wait' || controlVerbs.join(',') !== 'run,send,stop') {
          throw new AssertionFailure('V12b Codex permission prefixes drifted from 4-read / 3-control split', {
            readVerbs,
            controlVerbs,
          });
        }
        permissionsVerified = 'codex-dual-rules-split';
      } else if (selectedNativeTarget === 'claude') {
        const settingsPath = path.join(sandbox.project, '.claude', 'settings.local.json');
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        const allow = settings.permissions?.allow ?? [];
        if (!allow.includes('Bash(aw command run staged/agent-subagent/claude -- run *)')
          || !allow.includes('Bash(aw command run staged/agent-subagent/claude -- read *)')
          || allow.includes('Bash(aw command run staged/agent-subagent/claude -- message *)')) {
          throw new AssertionFailure('V12b Claude settings.local.json permissions drifted', { allow });
        }
        permissionsVerified = 'claude-allowlist-split';
      }

      // V13: Configure the standalone and built-in executors through the public schema.
      const ledgerPath = path.join(sandbox.root, 'probe-v8-ledger.json');
      const timeoutRecoverStatePath = path.join(sandbox.root, 'introspect-timeout-recover.json');
      const timeoutAlwaysStatePath = path.join(sandbox.root, 'introspect-timeout-always.json');
      const timeoutCancelStatePath = path.join(sandbox.root, 'introspect-timeout-cancel.json');
      const fastTimeoutStatePath = path.join(sandbox.root, 'introspect-fast-timeout.json');
      const suggestDeadlineStatePath = path.join(sandbox.root, 'introspect-suggest-deadline.json');
      const acpDropReadyPath = path.join(sandbox.project, 'acp-drop-ready.flag');
      const acpDropGoPath = path.join(sandbox.project, 'acp-drop-go.flag');
      const subagentCommands = [
        {
          key: 'probe-v8',
          adapter: 'plugin',
          plugin: 'probe-local/probe-v8-adapter',
          subcommand: 'serve',
          args: [ledgerPath],
          description: 'Offline deterministic Adapter v8 probe executor',
        },
        {
          key: 'probe-no-comm',
          adapter: 'plugin',
          plugin: 'probe-local/probe-v8-adapter',
          subcommand: 'serve',
          args: [ledgerPath],
          communication: false,
          description: 'Probe executor with communication disabled',
        },
        {
          key: 'probe-timeout-recover',
          adapter: 'plugin',
          plugin: 'probe-local/probe-v8-adapter',
          subcommand: 'serve',
          args: [ledgerPath, '--introspect-mode', 'timeout-once', timeoutRecoverStatePath],
          description: 'Probe executor that times out once (15s) then succeeds on auto-retry',
        },
        {
          key: 'probe-timeout-always',
          adapter: 'plugin',
          plugin: 'probe-local/probe-v8-adapter',
          subcommand: 'serve',
          args: [ledgerPath, '--introspect-mode', 'timeout-always', timeoutAlwaysStatePath],
          description: 'Probe executor that always times out to verify 2-attempt cap within 30s',
        },
        {
          key: 'probe-timeout-cancel',
          adapter: 'plugin',
          plugin: 'probe-local/probe-v8-adapter',
          subcommand: 'serve',
          args: [ledgerPath, '--introspect-mode', 'timeout-always', timeoutCancelStatePath],
          description: 'Probe executor cancelled mid-attempt to verify zero retry on cancel',
        },
        {
          key: 'probe-fast-timeout',
          adapter: 'plugin',
          plugin: 'probe-local/probe-v8-adapter',
          subcommand: 'serve',
          args: [ledgerPath, '--introspect-mode', 'fast-timeout', fastTimeoutStatePath],
          envFrom: { PROBE_SECRET: 'VERIFY_HOST_PROBE_SECRET' },
          description: 'Probe executor that immediately returns backendTimeout for config-suggestions budget gate',
        },
        {
          key: 'probe-suggest-deadline',
          adapter: 'plugin',
          plugin: 'probe-local/probe-v8-adapter',
          subcommand: 'serve',
          args: [ledgerPath, '--introspect-mode', 'timeout-always', suggestDeadlineStatePath],
          description: 'Probe executor hanging to verify config-suggestions enforces caller deadlineAt without retrying',
        },
        {
          key: 'acp-offline',
          adapter: 'acp',
          acpPreset: 'custom',
          acpCommand: process.execPath,
          args: [acpResponderPath],
          description: 'Built-in ACP with a local stdio responder',
        },
        {
          key: 'acp-v2-drop',
          adapter: 'acp',
          acpPreset: 'custom',
          acpCommand: process.execPath,
          args: [acpResponderPath, '--v2-drop', acpDropReadyPath, acpDropGoPath],
          description: 'Built-in ACP v2 responder that drops on the second turn',
        },
      ];
      execAw('V13-config-set-executors', [
        'plugin', 'config', 'set', 'staged/agent-subagent', 'subagentCommands',
        '--context', nativeScope, '--platform', selectedNativeTarget,
        '--value-json', JSON.stringify(subagentCommands), '--apply', '--yes', '--json',
      ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.set' });

      const sub = (id, subArgs, opts = {}) => {
        const out = execAw(id, ['command', 'run', `staged/agent-subagent/${selectedNativeTarget}`, '--', ...subArgs], opts);
        let payload = null;
        if (subArgs.includes('--json')) {
          try {
            payload = JSON.parse(out.res.stdout);
          } catch (err) {
            throw new AssertionFailure(`${id}: subagent --json stdout was not valid JSON (${err.message})`, {
              stdout: out.res.stdout.slice(0, 500),
              stderr: out.res.stderr.slice(0, 500),
            });
          }
        }
        return { ...out, payload };
      };

      // V14: Inspect registry, individual JSON directories, and folded text.
      const inspectText = sub('V14a-verb-inspect-text', ['inspect'], { expectedExit: 0 });
      for (const key of ['probe-v8', 'probe-no-comm', 'acp-offline']) {
        if (!inspectText.res.stdout.includes(key)) {
          throw new AssertionFailure(`V14a inspect text missing configured executor "${key}"`, { stdout: inspectText.res.stdout });
        }
      }
      const inspectProbe = sub('V14b-verb-inspect-probe-json', ['inspect', '--executor', 'probe-v8', '--json'], { expectedExit: 0 });
      if (inspectProbe.payload.source !== 'dynamic' || inspectProbe.payload.environment !== 'available'
        || inspectProbe.payload.models?.map((model) => model.id).join(',') !== 'probe-fast,probe-peer'
        || !inspectProbe.payload.models.every((model) => model.efforts?.join(',') === 'low,medium' && model.tierEfforts?.fast === 'low')) {
        throw new AssertionFailure('V14b inspect --executor probe-v8 did not retain each model’s JSON effort menu', inspectProbe.payload);
      }
      const inspectAcp = sub('V14c-verb-inspect-acp-json', ['inspect', '--executor', 'acp-offline', '--json'], { expectedExit: 0 });
      if (inspectAcp.payload.adapter !== 'acp' || inspectAcp.payload.source !== 'dynamic' || inspectAcp.payload.environment !== 'available'
        || !inspectAcp.payload.models?.some((m) => m.id === 'acp-probe-fast')) {
        throw new AssertionFailure('V14c inspect --executor acp-offline did not link through built-in ACP', inspectAcp.payload);
      }
      const folded = sub('V14d-inspect-folded-efforts', ['inspect', '--executor', 'probe-v8'], { expectedExit: 0 }).res.stdout;
      if (!/^efforts: low, medium$/m.test(folded) || !/^tier_efforts: fast:low,standard:medium,strong:medium,frontier:medium$/m.test(folded)
        || !/^probe-fast \[default\]/m.test(folded) || !/^probe-peer\b/m.test(folded)
        || /^probe-(fast|peer).*\[(?:efforts|tier_efforts|default_effort)=/m.test(folded)) {
        throw new AssertionFailure('V14d inspect text must fold both common effort labels into the executor header', folded);
      }

      // V14e-V14g: Real-subprocess 15s timeout retry-once, persistent timeout 2-attempt cap (30s budget), and cancel-no-retry (run concurrently)
      const readProbeState = (stateFile) => {
        try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
        catch { return { attempts: 0, pids: [] }; }
      };
      const spawnSubAsync = (id, subArgs, { cancelOnAttempt1File = null, timeoutMs = 45_000 } = {}) => new Promise((resolve, reject) => {
        const fullArgs = [ctx.cliEntry, 'command', 'run', `staged/agent-subagent/${selectedNativeTarget}`, '--', ...subArgs];
        const startedAt = Date.now();
        const child = spawn(process.execPath, fullArgs, {
          cwd: sandbox.project,
          env: sandbox.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
        let cancelSentAt = null;
        let pollTimer = null;
        if (cancelOnAttempt1File) {
          pollTimer = setInterval(() => {
            const st = readProbeState(cancelOnAttempt1File);
            if (st.attempts >= 1 && cancelSentAt === null) {
              cancelSentAt = Date.now();
              clearInterval(pollTimer);
              pollTimer = null;
              try { child.kill('SIGTERM'); } catch { /* already exited */ }
            }
          }, 50);
        }
        const killTimer = setTimeout(() => {
          if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
          reject(new AssertionFailure(`${id}: timed out after ${timeoutMs}ms`, { stdout: stdout.slice(0, 500), stderr: stderr.slice(0, 500) }));
        }, timeoutMs);
        child.once('error', (err) => {
          clearTimeout(killTimer);
          if (pollTimer) clearInterval(pollTimer);
          reject(err);
        });
        child.once('close', (code, signal) => {
          clearTimeout(killTimer);
          if (pollTimer) clearInterval(pollTimer);
          const durationMs = Date.now() - startedAt;
          fs.writeFileSync(path.join(evidenceSubdir, `${id}.stdout.log`), stdout, 'utf8');
          fs.writeFileSync(path.join(evidenceSubdir, `${id}.stderr.log`), stderr, 'utf8');
          steps.push({
            id,
            args: fullArgs.slice(1),
            exitCode: code,
            signal,
            durationMs,
            status: null,
            command: null,
            diagnosticCodes: [],
          });
          resolve({ exitCode: code, signal, durationMs, stdout, stderr, cancelSentAt });
        });
      });

      const [retryRecoverRes, timeoutCapRes, cancelNoRetryRes] = await Promise.all([
        spawnSubAsync('V14e-inspect-timeout-retry-recover', ['inspect', '--executor', 'probe-timeout-recover', '--json'], { timeoutMs: 45_000 }),
        spawnSubAsync('V14f-inspect-timeout-cap-2', ['inspect', '--executor', 'probe-timeout-always', '--json'], { timeoutMs: 45_000 }),
        spawnSubAsync('V14g-inspect-cancel-no-retry', ['inspect', '--executor', 'probe-timeout-cancel', '--json'], {
          cancelOnAttempt1File: timeoutCancelStatePath,
          timeoutMs: 20_000,
        }),
      ]);

      // Verify V14e: 15s single-attempt timeout -> auto-retry once -> succeeds on attempt 2
      if (retryRecoverRes.exitCode !== 0) {
        throw new AssertionFailure(`V14e expected exit 0 after retry recovery, got ${retryRecoverRes.exitCode}`, retryRecoverRes);
      }
      const retryRecoverPayload = JSON.parse(retryRecoverRes.stdout);
      const retryRecoverState = readProbeState(timeoutRecoverStatePath);
      if (retryRecoverPayload.environment !== 'available'
        || retryRecoverPayload.source !== 'dynamic'
        || !retryRecoverPayload.models?.some((m) => m.id === 'probe-retry-ok')
        || retryRecoverState.attempts !== 2
        || retryRecoverRes.durationMs < 14_000
        || retryRecoverRes.durationMs >= 29_000) {
        throw new AssertionFailure('V14e inspect did not recover on second attempt after 15s single-attempt timeout', {
          payload: retryRecoverPayload,
          state: retryRecoverState,
          durationMs: retryRecoverRes.durationMs,
        });
      }

      // Verify V14f: persistent timeout stops after exactly 2 attempts within 30s budget with sanitized recovery hint
      if (timeoutCapRes.exitCode !== 0) {
        throw new AssertionFailure(`V14f expected exit 0 directory response on persistent timeout, got ${timeoutCapRes.exitCode}`, timeoutCapRes);
      }
      const timeoutCapPayload = JSON.parse(timeoutCapRes.stdout);
      const timeoutCapState = readProbeState(timeoutAlwaysStatePath);
      const timeoutDiag = timeoutCapPayload.diagnostics?.find((d) => d.code === 'introspectionTimeout');
      if (timeoutCapPayload.environment !== 'unavailable'
        || timeoutCapPayload.source !== 'unavailable'
        || !timeoutDiag
        || !timeoutDiag.message?.includes('retry inspect or omit --model')
        || timeoutCapState.attempts !== 2
        || timeoutCapRes.durationMs < 28_000
        || timeoutCapRes.durationMs >= 42_000) {
        throw new AssertionFailure('V14f persistent inspect timeout did not cap at 2 attempts within 30s budget', {
          payload: timeoutCapPayload,
          state: timeoutCapState,
          durationMs: timeoutCapRes.durationMs,
        });
      }

      // Verify V14g: SIGTERM cancellation stops probe immediately without triggering a retry
      await new Promise((resolve) => setTimeout(resolve, 600));
      const cancelState = readProbeState(timeoutCancelStatePath);
      const cancelLatencyMs = cancelNoRetryRes.cancelSentAt ? Date.now() - cancelNoRetryRes.cancelSentAt : null;
      const canceledCleanly = cancelNoRetryRes.exitCode === 143 || cancelNoRetryRes.signal === 'SIGTERM';
      let cancelProbeStillAlive = false;
      for (const pid of cancelState.pids ?? []) {
        try {
          process.kill(pid, 0);
          cancelProbeStillAlive = true;
        } catch {
          // ESRCH expected
        }
      }
      if (!cancelNoRetryRes.cancelSentAt || !canceledCleanly || cancelState.attempts !== 1
        || cancelNoRetryRes.durationMs >= 10_000 || cancelProbeStillAlive) {
        throw new AssertionFailure('V14g cancelled inspect must terminate cleanly without retrying or leaking probe process', {
          exitCode: cancelNoRetryRes.exitCode,
          signal: cancelNoRetryRes.signal,
          durationMs: cancelNoRetryRes.durationMs,
          cancelLatencyMs,
          state: cancelState,
          cancelProbeStillAlive,
        });
      }

      // V14h1-V14h3: Real staged config-suggestions.mjs subprocess budget gate (no retry on backendTimeout, caller deadlineAt honored, expired deadline skips probe)
      const configSuggestionsEntry = path.join(guideRoot, 'scripts', 'config-suggestions.mjs');
      if (!fs.existsSync(configSuggestionsEntry)) {
        throw new AssertionFailure(`V14h missing staged config-suggestions.mjs at ${configSuggestionsEntry}`);
      }
      const commandHost = {
        schemaVersion: 1,
        nodeExecutable: process.execPath,
        cliEntry: ctx.cliEntry,
        awHome: sandbox.env.AW_HOME,
      };
      const runSuggestStep = (id, requestBody, { timeoutMs = 15_000, extraEnv = {} } = {}) => {
        const res = runCmd(process.execPath, [configSuggestionsEntry], {
          cwd: sandbox.project,
          env: { ...sandbox.env, ...extraEnv },
          input: JSON.stringify(requestBody),
          timeoutMs,
        });
        fs.writeFileSync(path.join(evidenceSubdir, `${id}.stdout.log`), res.stdout, 'utf8');
        fs.writeFileSync(path.join(evidenceSubdir, `${id}.stderr.log`), res.stderr, 'utf8');
        steps.push({
          id,
          args: [],
          entry: configSuggestionsEntry,
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          status: null,
          command: null,
          diagnosticCodes: [],
        });
        if (res.exitCode !== 0) {
          throw new AssertionFailure(`${id}: expected exit code 0, got ${res.exitCode}`, {
            stdout: res.stdout.slice(0, 500),
            stderr: res.stderr.slice(0, 500),
          });
        }
        let payload;
        try {
          payload = JSON.parse(res.stdout);
        } catch (err) {
          throw new AssertionFailure(`${id}: config-suggestions.mjs stdout was not valid JSON (${err.message})`, {
            stdout: res.stdout.slice(0, 500),
            stderr: res.stderr.slice(0, 500),
          });
        }
        return { res, payload };
      };

      const suggestFastTimeout = runSuggestStep('V14h1-config-suggestions-no-retry-fast-timeout', {
        schemaVersion: 2,
        provider: 'executor-models',
        kind: 'scalar',
        platform: selectedNativeTarget,
        cwd: sandbox.project,
        commandHost,
        dependencyValues: { executor: 'probe-fast-timeout' },
        providerConfigValues: { subagentCommands },
        deadlineAt: Date.now() + 8_000,
      }, { extraEnv: { VERIFY_HOST_PROBE_SECRET: 'DO_NOT_LEAK_PROBE_TOKEN' } });
      const fastTimeoutState = readProbeState(fastTimeoutStatePath);
      const fastTimeoutDiag = suggestFastTimeout.payload.diagnostics?.find((d) => d.code === 'backendTimeout');
      if (suggestFastTimeout.payload.schemaVersion !== 2
        || suggestFastTimeout.payload.status !== 'unavailable'
        || !fastTimeoutDiag
        || !fastTimeoutDiag.message?.includes('Simulated fast backend timeout')
        || !fastTimeoutDiag.message?.includes('retry inspect or omit --model')
        || suggestFastTimeout.res.stdout.includes('DO_NOT_LEAK_PROBE_TOKEN')
        || fastTimeoutState.attempts !== 1) {
        throw new AssertionFailure('V14h1 config-suggestions must preserve sanitized backend timeout cause + hint, redact envFrom secrets, and never retry', {
          payload: suggestFastTimeout.payload,
          state: fastTimeoutState,
        });
      }

      const suggestShortDeadline = runSuggestStep('V14h2-config-suggestions-caller-deadline', {
        schemaVersion: 2,
        provider: 'executor-models',
        kind: 'scalar',
        platform: selectedNativeTarget,
        cwd: sandbox.project,
        commandHost,
        dependencyValues: { executor: 'probe-suggest-deadline' },
        providerConfigValues: { subagentCommands },
        deadlineAt: Date.now() + 4_000,
      });
      const suggestDeadlineState = readProbeState(suggestDeadlineStatePath);
      if (suggestShortDeadline.payload.schemaVersion !== 2
        || suggestShortDeadline.payload.status !== 'unavailable'
        || !suggestShortDeadline.payload.diagnostics?.some((d) => d.code === 'introspectionTimeout')
        || suggestDeadlineState.attempts !== 1
        || suggestShortDeadline.res.durationMs >= 9_000) {
        throw new AssertionFailure('V14h2 config-suggestions did not enforce caller deadlineAt without retrying', {
          payload: suggestShortDeadline.payload,
          state: suggestDeadlineState,
          durationMs: suggestShortDeadline.res.durationMs,
        });
      }

      const suggestExpired = runSuggestStep('V14h3-config-suggestions-expired-deadline', {
        schemaVersion: 2,
        provider: 'executor-models',
        kind: 'scalar',
        platform: selectedNativeTarget,
        cwd: sandbox.project,
        commandHost,
        dependencyValues: { executor: 'probe-suggest-deadline' },
        providerConfigValues: { subagentCommands },
        deadlineAt: Date.now() - 1_000,
      });
      const suggestExpiredState = readProbeState(suggestDeadlineStatePath);
      if (suggestExpired.payload.schemaVersion !== 2
        || suggestExpired.payload.status !== 'unavailable'
        || !suggestExpired.payload.diagnostics?.some((d) => d.code === 'introspectionTimeout')
        || suggestExpiredState.attempts !== 1) {
        throw new AssertionFailure('V14h3 config-suggestions with expired deadlineAt must fail immediately without launching a probe', {
          payload: suggestExpired.payload,
          state: suggestExpiredState,
        });
      }

      // V15: Reject the retired flag, verify CLI parameter error self-healing (compact Usage + nearest/token option hints), and honor policy-disabled communication.
      const negComm = sub('V15a-neg-interactive-removed', [
        'run', '--executor', 'probe-no-comm', '--interactive', '--prompt', 'hello', '--json',
      ], { expectedExit: 2 });
      const negCommMsg = negComm.payload.error?.message ?? '';
      if (negComm.payload.error?.code !== 'argumentsInvalid'
        || !negCommMsg.includes('Usage: run (')
        || !negCommMsg.includes('Use run --help for details.')
        || negCommMsg.includes('--no-interactive?')) {
        throw new AssertionFailure('V15a expected argumentsInvalid with compact run Usage (and no inverted --no-interactive hint) for --interactive', negComm.payload);
      }
      const policyOff = sub('V15b-run-respects-communication-policy', [
        'run', '--executor', 'probe-no-comm', '--prompt', 'POLICY_OFF', '--wait-ms', '600000', '--json',
      ], { expectedExit: 0 });
      if (policyOff.payload.communication !== false || policyOff.payload.state !== 'completed' || policyOff.payload.text !== 'POLICY_OFF') {
        throw new AssertionFailure('V15b configured communication:false did not disable the bridge', policyOff.payload);
      }
      const typoHint = sub('V15c-cli-self-heal-typo-hint', [
        'run', '--executr', 'probe-v8', '--prompt', 'HI', '--json',
      ], { expectedExit: 2 });
      const typoMsg = typoHint.payload.error?.message ?? '';
      if (typoHint.payload.error?.code !== 'argumentsInvalid'
        || !typoMsg.includes('Unknown option --executr. Did you mean --executor?')
        || !typoMsg.includes('Usage: run (')
        || !typoMsg.includes('Use run --help for details.')) {
        throw new AssertionFailure('V15c parse-time typo must return unique Did you mean --executor? and compact run Usage', typoHint.payload);
      }
      const crossVerbTokenHint = sub('V15d1-cli-self-heal-cross-verb-token-hint', [
        'list', '--all', '--json',
      ], { expectedExit: 2 });
      const crossVerbTokenMsg = crossVerbTokenHint.payload.error?.message ?? '';
      if (crossVerbTokenHint.payload.error?.code !== 'argumentsInvalid'
        || !crossVerbTokenMsg.includes('Unsupported option --all for list. Did you mean --all-workspaces?')
        || !crossVerbTokenMsg.includes('Usage: list ')
        || !crossVerbTokenMsg.includes('Use list --help for details.')) {
        throw new AssertionFailure('V15d1 cross-subcommand option with unique token match must suggest --all-workspaces and compact list Usage', crossVerbTokenHint.payload);
      }
      const crossVerbNoFuzzy = sub('V15d2-cli-self-heal-cross-verb-no-fuzzy', [
        'read', '--run', 'aw8-placeholder', '--wait-ms', '1000', '--json',
      ], { expectedExit: 2 });
      const crossVerbNoFuzzyMsg = crossVerbNoFuzzy.payload.error?.message ?? '';
      if (crossVerbNoFuzzy.payload.error?.code !== 'argumentsInvalid'
        || !crossVerbNoFuzzyMsg.includes('Unsupported option --wait-ms for read.')
        || crossVerbNoFuzzyMsg.includes('Did you mean')
        || !crossVerbNoFuzzyMsg.includes('Usage: read ')
        || !crossVerbNoFuzzyMsg.includes('Use read --help for details.')) {
        throw new AssertionFailure('V15d2 cross-subcommand option without token match must omit fuzzy suggestion while keeping compact read Usage', crossVerbNoFuzzy.payload);
      }

      // V16: Verb run --wait-ms 600000 --output-file + durable file layout & 0600 permissions
      const mirrorPath = path.join(sandbox.project, 'mirrored-answer.md');
      const expectedAnswer = 'VERIFIED_OK_中文边界测试_12345';
      const runWait = sub('V16-verb-run-wait-mirror', [
        'run', '--executor', 'probe-v8', '--model', 'probe-fast', '--reasoning-effort', 'low',
        '--name', 'verify-v8', '--prompt', expectedAnswer, '--no-interactive', '--wait-ms', '600000', '--output-file', mirrorPath, '--json',
      ], { expectedExit: 0 });
      const handle = runWait.payload.run;
      const execA = runWait.payload.execution;
      const answerPath = runWait.payload.path;
      if (!/^aw8-[A-Za-z0-9_][A-Za-z0-9_-]{10}-[A-Za-z0-9_-]{22}$/.test(handle)
        || !/^[A-Za-z0-9_][A-Za-z0-9_-]{21}$/.test(execA)
        || runWait.payload.state !== 'completed' || runWait.payload.answer !== 'complete'
        || runWait.payload.communication !== false || runWait.payload.local_stopped !== true
        || runWait.payload.exported !== fs.realpathSync(mirrorPath)) {
        throw new AssertionFailure('V16 run --wait-ms 600000 --output-file response did not satisfy v8 contract', runWait.payload);
      }
      const execDirA = path.dirname(answerPath);
      const answerBuf = fs.readFileSync(answerPath);
      const mirrorBuf = fs.readFileSync(mirrorPath);
      if (Buffer.compare(answerBuf, mirrorBuf) !== 0 || answerBuf.toString('utf8') !== expectedAnswer) {
        throw new AssertionFailure('V16 answer.md or mirrored --output-file content mismatch');
      }
      if (process.platform !== 'win32') {
        const answerMode = fs.statSync(answerPath).mode & 0o777;
        const mirrorMode = fs.statSync(mirrorPath).mode & 0o777;
        if (answerMode !== 0o600 || mirrorMode !== 0o600) {
          throw new AssertionFailure(`V16 expected 0600 permissions on answer.md (${answerMode.toString(8)}) and mirror (${mirrorMode.toString(8)})`);
        }
      }
      const bindingA = JSON.parse(fs.readFileSync(path.join(execDirA, 'binding.json'), 'utf8'));
      const finalA = JSON.parse(fs.readFileSync(path.join(execDirA, 'final.json'), 'utf8'));
      if (!bindingA.sessionId || !bindingA.turnId || bindingA.recoverable !== true
        || finalA.schema !== 8 || finalA.state !== 'completed' || finalA.answerKind !== 'complete' || finalA.localTreeStopped !== true) {
        throw new AssertionFailure('V16 durable binding.json or final.json schema/fields mismatch', { bindingA, finalA });
      }

      const receiptPath = (file) => /[\s"\\]/u.test(file) ? JSON.stringify(file) : file;
      const terminalLine = (run, file) => `run ${run} state=completed answer=complete bytes=${answerBuf.length} exported=${receiptPath(fs.realpathSync(file))}`;
      const startArgs = ['run', '--executor', 'probe-v8', '--model', 'probe-fast', '--no-interactive', '--prompt', expectedAnswer];
      const textMirror = path.join(sandbox.project, 'text-mirror.md');
      const textRun = sub('V16b-run-inline-mirror', [...startArgs, '--wait-ms', '600000', '--output-file', textMirror], { expectedExit: 0 }).res.stdout;
      const textHandle = /^run (aw8-\S+) /.exec(textRun)?.[1];
      if (!textHandle || textRun !== `${terminalLine(textHandle, textMirror)}\n---\n${expectedAnswer}`
        || fs.readFileSync(textMirror, 'utf8') !== expectedAnswer) {
        throw new AssertionFailure('V16b run --wait-ms 600000 must inline a short mirrored answer with one delivery path', textRun);
      }
      const asyncMirror = path.join(sandbox.project, 'async-mirror.md');
      const asyncRun = sub('V16c-run-async-compact', [...startArgs, '--output-file', asyncMirror], { expectedExit: 0 }).res.stdout;
      const asyncHandle = /^run (aw8-\S+) state=starting\n$/.exec(asyncRun)?.[1];
      if (!asyncHandle) throw new AssertionFailure('V16c expected the compact async run receipt', asyncRun);
      const waitArgs = ['wait', '--run', asyncHandle, '--wait-ms', '15000'];
      const textWait = sub('V16d-wait-inline-mirror', waitArgs, { expectedExit: 0 }).res.stdout;
      const waitLine = `wait status=settled\n${terminalLine(asyncHandle, asyncMirror)}\n`;
      if (textWait !== `${waitLine}---\n${expectedAnswer}` || fs.readFileSync(asyncMirror, 'utf8') !== expectedAnswer) {
        throw new AssertionFailure('V16d wait must inline a short mirrored answer with one delivery path', textWait);
      }
      const fileOnly = sub('V16e-wait-inline-disabled', [...waitArgs, '--inline-bytes', '0'], { expectedExit: 0 }).res.stdout;
      if (fileOnly !== waitLine) throw new AssertionFailure('V16e wait must respect an explicit zero inline budget', fileOnly);

      const instAlphaPath = path.join(sandbox.project, 'inst-alpha.md');
      const instBetaPath = path.join(sandbox.project, 'inst-beta.md');
      fs.writeFileSync(instAlphaPath, 'INSTR_ALPHA_规则一\n', 'utf8');
      fs.writeFileSync(instBetaPath, 'INSTR_BETA_规则二\n', 'utf8');
      const instRun = sub('V16f-run-instructions-file-repeatable', [
        'run', '--executor', 'probe-no-comm',
        '--instructions-file', instAlphaPath,
        '--instructions-file', instBetaPath,
        '--prompt', 'ECHO_FULL_PROMPT', '--wait-ms', '600000', '--json',
      ], { expectedExit: 0 });
      const instText = instRun.payload.text ?? '';
      const alphaIdx = instText.indexOf('INSTR_ALPHA_规则一');
      const betaIdx = instText.indexOf('INSTR_BETA_规则二');
      const taskIdx = instText.indexOf('\n\nTask:\nECHO_FULL_PROMPT');
      if (instRun.payload.state !== 'completed' || !instText.startsWith('Instructions:\n')
        || alphaIdx < 0 || betaIdx <= alphaIdx || taskIdx <= betaIdx) {
        throw new AssertionFailure('V16f repeatable --instructions-file did not compose in declared order', instRun.payload);
      }
      const negResumeInst = sub('V16g-neg-resume-instructions-file', [
        'run', '--resume', handle, '--instructions-file', instAlphaPath, '--prompt', 'invalid resume option', '--json',
      ], { expectedExit: 2 });
      if (negResumeInst.payload.error?.code !== 'argumentsInvalid') {
        throw new AssertionFailure('V16g expected argumentsInvalid when pairing --resume with --instructions-file', negResumeInst.payload);
      }

      // V17: Verb list (text + JSON)
      const listText = sub('V17a-verb-list-text', ['list'], { expectedExit: 0 });
      const listedLine = `run ${handle} name=verify-v8 state=completed answer=complete bytes=${answerBuf.length} path=${receiptPath(answerPath)} executor=probe-v8 model=probe-fast`;
      if (!listText.res.stdout.split('\n').includes(listedLine)) {
        throw new AssertionFailure('V17a list text is missing the compact completed row', { listedLine, stdout: listText.res.stdout });
      }
      const listJson = sub('V17b-verb-list-json', ['list', '--json'], { expectedExit: 0 });
      const listedA = listJson.payload.runs?.find((r) => r.run === handle);
      if (!listedA || listedA.execution !== execA || listedA.model !== 'probe-fast'
        || listedA.state !== 'completed' || listedA.answer !== 'complete' || listedA.local_stopped !== true) {
        throw new AssertionFailure('V17b list --json entry mismatch', listJson.payload);
      }

      // V18: Verb read (--meta, full, UTF-8 multi-byte boundary backoff, negative offsetInvalid)
      const readMeta = sub('V18a-verb-read-meta', ['read', '--run', handle, '--meta', '--json'], { expectedExit: 0 });
      if (readMeta.payload.text !== undefined || readMeta.payload.bytes !== answerBuf.length) {
        throw new AssertionFailure('V18a read --meta unexpectedly inlined text or reported wrong bytes', readMeta.payload);
      }
      const readFull = sub('V18b-verb-read-full', ['read', '--run', handle, '--json'], { expectedExit: 0 });
      if (readFull.payload.source !== 'live' || readFull.payload.text !== expectedAnswer) {
        throw new AssertionFailure('V18b read --json did not return expected live text', readFull.payload);
      }
      const mb = findMultiByteMidpoint(answerBuf);
      if (!mb) throw new AssertionFailure('V18c expected multi-byte UTF-8 sequence in answer');
      const slice1 = sub('V18c-verb-read-utf8-slice1', [
        'read', '--run', handle, '--offset', '0', '--limit', String(mb.mid), '--json',
      ], { expectedExit: 0 });
      if (slice1.payload.next_offset > mb.start || slice1.payload.eof !== false || slice1.payload.text.includes('\uFFFD')) {
        throw new AssertionFailure('V18c read slice1 failed UTF-8 boundary backoff', slice1.payload);
      }
      const slice2 = sub('V18d-verb-read-utf8-slice2', [
        'read', '--run', handle, '--offset', String(slice1.payload.next_offset), '--limit', '6144', '--json',
      ], { expectedExit: 0 });
      if (slice2.payload.eof !== true || (slice1.payload.text + slice2.payload.text) !== expectedAnswer) {
        throw new AssertionFailure('V18d concatenated UTF-8 slices did not reconstruct exact answer', { slice1: slice1.payload, slice2: slice2.payload });
      }
      const badOffset = sub('V18e-neg-read-offset-invalid', [
        'read', '--run', handle, '--offset', String(mb.mid), '--limit', '10', '--json',
      ], { expectedExit: 2 });
      if (badOffset.payload.error?.code !== 'offsetInvalid') {
        throw new AssertionFailure('V18e expected offsetInvalid (exit 2) for mid-UTF-8 offset', badOffset.payload);
      }
      const readExportPath = path.join(sandbox.project, 'read-export.md');
      const readExport = sub('V18f-read-exports-without-inline', [
        'read', '--run', handle, '--output-file', readExportPath,
      ], { expectedExit: 0 }).res.stdout;
      if (readExport !== `${terminalLine(handle, readExportPath)}\n` || fs.readFileSync(readExportPath, 'utf8') !== expectedAnswer) {
        throw new AssertionFailure('V18f an explicit read export must report only its export path and omit the body', readExport);
      }

      // V19: Negative send on ended run -> runEnded (exit 1)
      const sendEnded = sub('V19-neg-send-ended', ['send', '--run', handle, '--text', 'ping', '--json'], { expectedExit: 1 });
      if (sendEnded.payload.error?.code !== 'runEnded') {
        throw new AssertionFailure('V19 expected runEnded error code for send on completed run', sendEnded.payload);
      }

      // V20: read --recover (already_complete -> disconnect recovery -> idempotent repeat)
      const recoverAlready = sub('V20a-read-recover-already-complete', ['read', '--run', handle, '--recover', '--json'], { expectedExit: 0 });
      if (recoverAlready.payload.recovery_status !== 'already_complete' || recoverAlready.payload.source !== 'live'
        || fs.existsSync(path.join(execDirA, 'recovery.json'))) {
        throw new AssertionFailure('V20a read --recover should be no-op already_complete when answer.md exists', recoverAlready.payload);
      }
      const ledgerBeforeRecover = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      if (ledgerBeforeRecover.recoverCalls !== 0) {
        throw new AssertionFailure('V20a adapter recover was unexpectedly invoked when answer.md already existed', ledgerBeforeRecover);
      }

      const backupAnswer = path.join(sandbox.root, 'answer-backup.md');
      fs.renameSync(answerPath, backupAnswer);
      const recoverAfter = sub('V20b-read-recover-after-disconnect', ['read', '--run', handle, '--recover', '--json'], { expectedExit: 0 });
      if (recoverAfter.payload.recovery_status !== 'recovered' || recoverAfter.payload.answer !== 'complete'
        || recoverAfter.payload.source !== 'recovered') {
        throw new AssertionFailure('V20b read --recover after disconnect did not recover answer', recoverAfter.payload);
      }
      const recoveryJson1 = JSON.parse(fs.readFileSync(path.join(execDirA, 'recovery.json'), 'utf8'));
      const recoveredBuf = fs.readFileSync(path.join(execDirA, 'recovered.md'));
      const ledgerAfterRecover1 = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      if (recoveryJson1.schema !== 8 || recoveryJson1.status !== 'recovered'
        || recoveryJson1.turnId !== bindingA.turnId
        || Buffer.compare(recoveredBuf, answerBuf) !== 0
        || ledgerAfterRecover1.recoverCalls !== 1) {
        throw new AssertionFailure('V20b recovered.md or recovery.json mismatch', { recoveryJson1, ledgerAfterRecover1 });
      }

      const recoverRepeat = sub('V20c-read-recover-idempotent', ['read', '--run', handle, '--recover', '--json'], { expectedExit: 0 });
      const recoveryJson2 = JSON.parse(fs.readFileSync(path.join(execDirA, 'recovery.json'), 'utf8'));
      const ledgerAfterRecover2 = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      if (recoverRepeat.payload.recovery_status !== 'recovered'
        || JSON.stringify(recoveryJson2) !== JSON.stringify(recoveryJson1)
        || ledgerAfterRecover2.recoverCalls !== 1) {
        throw new AssertionFailure('V20c repeat read --recover was not strictly idempotent', { recoveryJson2, ledgerAfterRecover2 });
      }

      // V21: Verb stop on settled run
      const stopSettled = sub('V21-verb-stop-settled', ['stop', '--run', handle, '--json'], { expectedExit: 0 });
      if (stopSettled.payload.local_stopped !== true) {
        throw new AssertionFailure('V21 stop on settled run expected local_stopped=true', stopSettled.payload);
      }

      // V22a: Async run --resume + wait --mode all + historical --execution read
      const resumeAsync = sub('V22a-verb-resume-async', [
        'run', '--resume', handle, '--prompt', 'RESUME_ASYNC_OK', '--no-interactive',
      ], { expectedExit: 0 });
      if (resumeAsync.res.stdout !== `run ${handle} state=starting prev_execution=${execA}\n`) {
        throw new AssertionFailure('V22a run --resume did not report the previous execution in its compact receipt', resumeAsync.res.stdout);
      }
      const waitAll = sub('V22b-verb-wait-mode-all', [
        'wait', '--run', handle, '--mode', 'all', '--wait-ms', '30000', '--json',
      ], { expectedExit: 0 });
      if (waitAll.payload.mode !== 'all' || waitAll.payload.status !== 'settled'
        || waitAll.payload.runs?.[0]?.state !== 'completed' || waitAll.payload.runs?.[0]?.text !== 'RESUME_ASYNC_OK') {
        throw new AssertionFailure('V22b wait --mode all did not settle resumed execution', waitAll.payload);
      }
      const execB = waitAll.payload.runs[0].execution;
      if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{21}$/.test(execB) || execB === execA) {
        throw new AssertionFailure('V22b run --resume did not create a distinct valid execution ID', waitAll.payload);
      }
      const readHistorical = sub('V22c-read-historical-execA', [
        'read', '--run', handle, '--execution', execA, '--json',
      ], { expectedExit: 0 });
      if (readHistorical.payload.execution !== execA || readHistorical.payload.source !== 'recovered'
        || readHistorical.payload.text !== expectedAnswer) {
        throw new AssertionFailure('V22c historical execution A was not preserved or readable via --execution', readHistorical.payload);
      }

      // V22d: run --resume --wait-ms 600000 --output-file via /tmp symlink path (macOS /tmp -> /private/tmp) + list updated_at
      const symlinkBase = process.platform === 'win32' ? os.tmpdir() : '/tmp';
      const symlinkExportDir = path.join(symlinkBase, `aw-verify-subagent-sym-${ctx.runId}`);
      fs.mkdirSync(symlinkExportDir, { recursive: true });
      tempCleanupPaths.push(symlinkExportDir);
      const symlinkExportPath = path.join(symlinkExportDir, 'resumed-sync.md');
      const resumeWait = sub('V22d-resume-wait-symlink-export', [
        'run', '--resume', handle, '--prompt', 'RESUME_SYMLINK_OK', '--no-interactive', '--wait-ms', '600000', '--output-file', symlinkExportPath, '--json',
      ], { expectedExit: 0 });
      const execC = resumeWait.payload.execution;
      if (resumeWait.payload.state !== 'completed' || resumeWait.payload.answer !== 'complete'
        || resumeWait.payload.exported !== fs.realpathSync(symlinkExportPath)
        || fs.readFileSync(symlinkExportPath, 'utf8') !== 'RESUME_SYMLINK_OK') {
        throw new AssertionFailure('V22d run --resume --wait-ms 600000 --output-file symlink export failed', resumeWait.payload);
      }
      const ownerC = JSON.parse(fs.readFileSync(path.join(path.dirname(resumeWait.payload.path), 'owner.json'), 'utf8'));
      const listPostResume = sub('V22e-list-post-resume', ['list', '--json'], { expectedExit: 0 });
      const listedC = listPostResume.payload.runs?.find((r) => r.run === handle);
      if (!listedC || listedC.execution !== execC || listedC.updated_at < ownerC.terminalAt) {
        throw new AssertionFailure('V22e list after resume did not reflect latest execution and terminalAt', { listedC, ownerC });
      }

      // V23: Default communication, explicit event replay, passive delivery, and automatic wake-up.
      const interactiveRun = sub('V23a-interactive-start', [
        'run', '--executor', 'probe-v8', '--name', 'verify-interactive', '--prompt', 'INTERACTIVE_INIT', '--json',
      ], { expectedExit: 0 });
      const handle2 = interactiveRun.payload.run;
      const waitChildReady = sub('V23b-interactive-wait-ready', [
        'wait', '--run', handle2, '--since', '0', '--wait-ms', '15000', '--json',
      ], { expectedExit: 0 });
      const readyRun = waitChildReady.payload.runs?.[0];
      const childEvent = readyRun?.events?.find((ev) => ev.text === 'READY_FOR_PARENT_INPUT');
      const nextSince = readyRun?.next_since;
      if (waitChildReady.payload.status !== 'events' || readyRun?.text !== undefined || !childEvent || typeof nextSince !== 'number') {
        throw new AssertionFailure('V23b interactive non-terminal wait did not return status=events without inline text or missed READY_FOR_PARENT_INPUT', waitChildReady.payload);
      }
      const sendLive = sub('V23c-interactive-send-live', [
        'send', '--run', handle2, '--text', 'PARENT_MSG_42', '--json',
      ], { expectedExit: 0 });
      if (sendLive.payload.delivery !== 'queued') {
        throw new AssertionFailure('V23c live send did not return delivery=queued', sendLive.payload);
      }
      const waitInteractiveDone = sub('V23d-interactive-wait-done', [
        'wait', '--run', handle2, '--mode', 'all', '--since', String(nextSince), '--wait-ms', '20000', '--json',
      ], { expectedExit: 0 });
      const run2 = waitInteractiveDone.payload.runs?.[0];
      if (waitInteractiveDone.payload.status !== 'settled'
        || run2?.state !== 'completed'
        || run2?.text !== 'INTERACTIVE_FINAL:PARENT_MSG_42'
        || !run2?.events?.some((ev) => ev.text === 'CHILD_ACK:PARENT_MSG_42')) {
        throw new AssertionFailure('V23d interactive run did not settle with parent message & child ack', waitInteractiveDone.payload);
      }
      const execDir2 = path.dirname(run2.path);
      const eventsDir2 = path.join(execDir2, 'events');
      const eventFiles2 = fs.existsSync(eventsDir2) ? fs.readdirSync(eventsDir2) : [];
      if (eventFiles2.length < 2 || !fs.existsSync(path.join(execDir2, 'draft.md'))) {
        throw new AssertionFailure('V23d expected non-destructive events/ retention and draft.md on disk', {
          eventFiles2,
          hasDraft: fs.existsSync(path.join(execDir2, 'draft.md')),
        });
      }

      const ask = sub('V23e-run-wait-auto-wake', [
        'run', '--executor', 'probe-v8', '--prompt', 'AWAIT_PARENT', '--name', 'verify-auto-wake', '--wait-ms', '10000',
      ], { expectedExit: 0 }).res.stdout;
      const askingHandle = /^run (aw8-\S+) state=running\b/.exec(ask)?.[1];
      const asksParent = (text) => text.includes('awaiting_parent=true next_since=1')
        && /^event .*\btext=READY_FOR_PARENT_INPUT(?= |$)/m.test(text) && !text.includes('\n---\n');
      if (!askingHandle || !asksParent(ask)) throw new AssertionFailure('V23e run --wait-ms 10000 missed the child’s blocking question', ask);
      const wake = sub('V23f-wait-all-auto-wake', [
        'wait', '--run', handle2, '--run', askingHandle, '--mode', 'all', '--wait-ms', '5000',
      ], { expectedExit: 0 }).res.stdout;
      if (!wake.startsWith('wait mode=all status=events\n') || !asksParent(wake)
        || !wake.includes(`run ${handle2} name=verify-interactive`) || !wake.includes(`run ${askingHandle} name=verify-auto-wake`)) {
        throw new AssertionFailure('V23f wait --mode all without --since missed a blocking question or a run name', wake);
      }
      const reply = sub('V23g-send-answer-to-question', ['send', '--run', askingHandle, '--text', 'CLARIFICATION', '--json'], { expectedExit: 0 });
      if (reply.payload.delivery !== 'queued') throw new AssertionFailure('V23g clarification must be queued', reply.payload);
      const answered = sub('V23h-wait-after-clarification', [
        'wait', '--run', askingHandle, '--since', '1', '--mode', 'all', '--wait-ms', '10000', '--json',
      ], { expectedExit: 0 }).payload;
      if (answered.status !== 'settled' || answered.runs?.[0]?.state !== 'completed'
        || answered.runs[0].text !== 'INTERACTIVE_FINAL:CLARIFICATION'
        || !answered.runs[0].events?.some(({ text }) => text === 'CHILD_ACK:CLARIFICATION')) {
        throw new AssertionFailure('V23h child did not receive the clarification and settle', answered);
      }

      // V24: Built-in ACP through the installed Guide and recoveryUnsupported.
      const acpRun = sub('V24a-acp-linkage-run-wait', [
        'run', '--executor', 'acp-offline', '--name', 'verify-acp-link', '--prompt', 'Run ACP linkage', '--wait-ms', '600000', '--json',
      ], { expectedExit: 0 });
      if (acpRun.payload.state !== 'completed' || acpRun.payload.answer !== 'complete'
        || !acpRun.payload.text?.includes('ACP_VERIFIED_中文_OK')
        || acpRun.payload.text.includes('HIDDEN_REASONING_MUST_NOT_LEAK')) {
        throw new AssertionFailure('V24a installed Guide did not run the built-in ACP adapter', acpRun.payload);
      }
      // Wait for the worker process to finish its post-final exit before testing recovery.
      const acpStopped = sub('V24b-acp-linkage-stop', [
        'stop', '--run', acpRun.payload.run, '--json',
      ], { expectedExit: 0 });
      if (acpStopped.payload.local_stopped !== true) {
        throw new AssertionFailure('V24b stop on settled built-in ACP run expected local_stopped=true', acpStopped.payload);
      }
      fs.unlinkSync(acpRun.payload.path);
      const acpRecoverUnsupported = sub('V24c-acp-linkage-recover-unsupported', [
        'read', '--run', acpRun.payload.run, '--recover', '--json',
      ], { expectedExit: 1 });
      if (acpRecoverUnsupported.payload.error?.code !== 'recoveryUnsupported') {
        throw new AssertionFailure('V24c expected recoveryUnsupported from built-in ACP recovery', acpRecoverUnsupported.payload);
      }

      // V24d-f: Built-in ACP v2 second-turn abrupt disconnect clears local turn files while keeping turn-1 mirror.
      const acpDropMirror = path.join(sandbox.project, 'acp-drop-turn1-mirror.md');
      const dropStart = sub('V24d-acp-v2-turn1-start', [
        'run', '--executor', 'acp-v2-drop', '--name', 'verify-acp-drop',
        '--prompt', 'Turn 1 mirror before drop', '--output-file', acpDropMirror, '--json',
      ], { expectedExit: 0 });
      const dropHandle = dropStart.payload.run;
      const dropExec = dropStart.payload.execution;
      const dropRunId = /^aw8-([A-Za-z0-9_][A-Za-z0-9_-]{10})-[A-Za-z0-9_-]{22}$/.exec(dropHandle ?? '')?.[1];
      if (!dropHandle || !dropRunId || !dropExec || dropStart.payload.state !== 'starting') {
        throw new AssertionFailure('V24d expected starting state for acp-v2-drop run', dropStart.payload);
      }
      const storeRoot = path.resolve(path.dirname(acpRun.payload.path), '..', '..', '..');
      const dropExecDir = path.join(storeRoot, dropRunId, 'executions', dropExec);
      const dropSnapshotPath = path.join(dropExecDir, 'snapshot.json');
      const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
      const readyDeadline = Date.now() + 10_000;
      let dropReady = false;
      while (Date.now() < readyDeadline) {
        if (fs.existsSync(acpDropReadyPath) && fs.existsSync(dropSnapshotPath)) {
          try {
            const snap = JSON.parse(fs.readFileSync(dropSnapshotPath, 'utf8'));
            if (snap.ready === true && snap.state === 'running') {
              dropReady = true;
              break;
            }
          } catch {
            // snapshot write in progress
          }
        }
        Atomics.wait(sleepBuf, 0, 0, 25);
      }
      if (!dropReady) {
        throw new AssertionFailure('V24d timed out waiting for acp-v2-drop turn 1 ready state', {
          acpDropReadyExists: fs.existsSync(acpDropReadyPath),
          dropSnapshotPath,
        });
      }
      const dropSend = sub('V24e-acp-v2-turn2-send', [
        'send', '--run', dropHandle, '--text', 'SECOND_TURN_DROP', '--json',
      ], { expectedExit: 0 });
      if (dropSend.payload.delivery !== 'queued') {
        throw new AssertionFailure('V24e expected delivery=queued for second turn send', dropSend.payload);
      }
      fs.writeFileSync(acpDropGoPath, 'go\n', 'utf8');
      const dropWait = sub('V24f-acp-v2-turn2-disconnect-wait', [
        'wait', '--run', dropHandle, '--mode', 'all', '--wait-ms', '15000', '--json',
      ], { expectedExit: 0 });
      const dropRun = dropWait.payload.runs?.[0];
      if (dropWait.payload.status !== 'settled'
        || dropRun?.state !== 'failed'
        || dropRun?.code !== 'backendExited'
        || dropRun?.answer !== 'missing'
        || dropRun?.bytes !== 0
        || dropRun?.local_stopped !== true) {
        throw new AssertionFailure('V24f expected failed/backendExited with answer=missing after ACP v2 turn-2 disconnect', dropWait.payload);
      }
      const dropFinal = JSON.parse(fs.readFileSync(path.join(dropExecDir, 'final.json'), 'utf8'));
      const dropAnswerExists = fs.existsSync(path.join(dropExecDir, 'answer.md'));
      const dropDraftExists = fs.existsSync(path.join(dropExecDir, 'draft.md'));
      const dropMirrorText = fs.existsSync(acpDropMirror) ? fs.readFileSync(acpDropMirror, 'utf8') : null;
      if (dropFinal.schema !== 8 || dropFinal.state !== 'failed' || dropFinal.code !== 'backendExited'
        || dropFinal.answerKind !== 'missing' || dropFinal.answerBytes !== 0 || dropFinal.localTreeStopped !== true
        || dropAnswerExists || dropDraftExists
        || dropMirrorText !== 'ACP_TURN1_MIRROR_KEEP') {
        throw new AssertionFailure('V24f disk final state or turn-1 external mirror violated ACP v2 disconnect contract', {
          dropFinal,
          dropAnswerExists,
          dropDraftExists,
          dropMirrorText,
        });
      }
      if (process.platform !== 'win32') {
        const dropMirrorMode = fs.statSync(acpDropMirror).mode & 0o777;
        if (dropMirrorMode !== 0o600) {
          throw new AssertionFailure(`V24f expected 0600 permissions on retained turn-1 mirror (${dropMirrorMode.toString(8)})`);
        }
      }

      // V25: Cross-platform send from native platform to a live generic run MUST fail closed with platformMismatch
      const xplatStart = subGeneric('V25a-xplat-generic-run-start', [
        'run', '--executor', 'probe-v8', '--name', 'generic-xplat', '--prompt', 'GENERIC_XPLAT_INIT', '--json',
      ], { expectedExit: 0 });
      const xplatHandle = xplatStart.payload.run;
      const xplatWait = subGeneric('V25b-xplat-generic-wait-ready', [
        'wait', '--run', xplatHandle, '--since', '0', '--wait-ms', '15000', '--json',
      ], { expectedExit: 0 });
      if (xplatWait.payload.status !== 'events'
        || !xplatWait.payload.runs?.[0]?.events?.some((ev) => ev.text === 'READY_FOR_PARENT_INPUT')) {
        throw new AssertionFailure('V25b generic cross-platform probe run did not reach running ready state', xplatWait.payload);
      }
      const xplatSend = sub('V25c-xplat-native-send-platform-mismatch', [
        'send', '--run', xplatHandle, '--text', 'CROSS_PLATFORM_REJECT', '--json',
      ], { expectedExit: 1 });
      if (xplatSend.payload.error?.code !== 'platformMismatch'
        || !String(xplatSend.payload.error?.message ?? '').includes('generic')) {
        throw new AssertionFailure('V25c cross-platform send from native target to generic run must fail with platformMismatch', xplatSend.payload);
      }
      const xplatStop = subGeneric('V25d-xplat-generic-stop', [
        'stop', '--run', xplatHandle, '--json',
      ], { expectedExit: 0 });
      if (xplatStop.payload.local_stopped !== true) {
        throw new AssertionFailure('V25d failed to stop generic cross-platform probe run', xplatStop.payload);
      }

      partBReport = {
        status: 'pass',
        nativeTarget: selectedNativeTarget,
        permissionsVerified,
        crossPlatformSendMismatchVerified: true,
        introspectionResilience: {
          timeoutRetryAttempts: retryRecoverState.attempts,
          persistentTimeoutAttempts: timeoutCapState.attempts,
          cancelAttempts: cancelState.attempts,
          configSuggestionsFastTimeoutAttempts: fastTimeoutState.attempts,
          configSuggestionsCallerDeadlineAttempts: suggestDeadlineState.attempts,
        },
        handle,
        executions: [execA, execB, execC],
        interactiveHandle: handle2,
        acpLinkageHandle: acpRun.payload.run,
        recoverCallsRecorded: ledgerAfterRecover2.recoverCalls,
      };
    }

    for (const dir of tempCleanupPaths) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    cleanupResult = cleanupIsolatedSandbox(sandbox, ctx.runId, ctx.opts.keepSandbox);
    const report = {
      status: 'pass',
      stepCount: steps.length,
      partA: partAReport,
      partB: partBReport,
      steps,
      sandboxCleanup: cleanupResult,
    };
    writeJson(path.join(evidenceSubdir, 'subagent-v8.json'), report);
    return report;
  } finally {
    for (const dir of tempCleanupPaths) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (cleanupResult === null) {
      cleanupIsolatedSandbox(sandbox, ctx.runId, ctx.opts.keepSandbox);
    }
  }
}

async function runCrossPluginRuntimeGate(ctx, evidenceSubdir) {
  const gateDir = path.join(evidenceSubdir, 'cross-plugin-runtime');
  fs.mkdirSync(gateDir, { recursive: true });
  const stagedCatalogSrc = path.join(ctx.repoRoot, 'packages/cli/plugins-dist');
  const providerSourceRel = 'plugins/dev-workflow/shared/references/feedback-backlog.md';
  const providerBacklogCliRel = 'plugins/dev-workflow/shared/scripts/backlog.mjs';
  const consumerManifestRel = 'plugins/agent-skill-toolkit/.agents-plugin/plugin.json';
  const projectedRel = 'packages/cli/plugins-dist/plugins/agent-skill-toolkit/skills/reflect-agent-skill/references/feedback-backlog.md';
  const providerSourceAbs = path.join(ctx.repoRoot, providerSourceRel);
  const providerBacklogCliAbs = path.join(ctx.repoRoot, providerBacklogCliRel);
  const stampRel = '.release/cache/build-stamp.json';
  const stampAbs = path.join(ctx.repoRoot, stampRel);
  if (!fs.existsSync(path.join(stagedCatalogSrc, 'catalog-manifest.json')) || !fs.existsSync(stampAbs) || !fs.existsSync(providerSourceAbs) || !fs.existsSync(providerBacklogCliAbs)) {
    throw new BlockedError('cross-plugin-runtime requires a fresh formal build (plugins-dist, build-stamp.json) and official dev-workflow provider sources.');
  }

  const steps = [];
  const logLines = [];
  const log = (line) => { logLines.push(line); };
  const sandboxes = [];

  const runCli = (id, sandbox, args, { cwd = sandbox.project, expectedExit, expectedStatus, expectedCommand } = {}) => {
    const res = runCmd(process.execPath, [ctx.cliEntry, ...args], { cwd, env: sandbox.env });
    fs.writeFileSync(path.join(gateDir, `${id}.stdout.log`), res.stdout, 'utf8');
    fs.writeFileSync(path.join(gateDir, `${id}.stderr.log`), res.stderr, 'utf8');
    let json = null;
    if (args.includes('--json')) {
      try {
        json = JSON.parse(res.stdout);
      } catch {
        json = null;
      }
    }
    const record = {
      id,
      args,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      status: json?.status ?? (json?.ok === true ? 'success' : json?.ok === false ? 'failed' : null),
      command: json?.command ?? null,
    };
    steps.push(record);
    if (expectedExit !== undefined && res.exitCode !== expectedExit) {
      throw new AssertionFailure(`${id}: expected exit ${expectedExit}, got ${res.exitCode}`, {
        record,
        stdout: res.stdout.slice(0, 600),
        stderr: res.stderr.slice(0, 600),
      });
    }
    if (expectedStatus !== undefined && json?.status !== expectedStatus) {
      throw new AssertionFailure(`${id}: expected status "${expectedStatus}", got "${json?.status}"`, record);
    }
    if (expectedCommand !== undefined && json?.command !== expectedCommand) {
      throw new AssertionFailure(`${id}: expected command "${expectedCommand}", got "${json?.command}"`, record);
    }
    return { res, json };
  };

  try {
    // -------------------------------------------------------------------------
    // X01: Detached cold install of consumer (agent-skill-toolkit) WITHOUT installing provider (dev-workflow)
    // -------------------------------------------------------------------------
    const coldSandbox = createIsolatedSandbox('aw-verify-xplugin-cold-', ctx.runId, ctx.repoRoot);
    sandboxes.push(coldSandbox);
    const gitInit = runCmd('git', ['init', '-q'], { cwd: coldSandbox.project, env: coldSandbox.env });
    if (gitInit.exitCode !== 0) throw new BlockedError(`git init failed in cold sandbox: ${gitInit.stderr}`);

    const stagedCatalog = path.join(coldSandbox.root, 'staged-catalog');
    fs.cpSync(stagedCatalogSrc, stagedCatalog, { recursive: true });
    const stagedIdentity = `sha256:${'2'.repeat(64)}`;
    writeJson(path.join(stagedCatalog, '.aw-generated.json'), {
      schemaVersion: 1,
      kind: 'catalog',
      workspaceIdentity: stagedIdentity,
      sourceIdentity: stagedIdentity,
    });

    runCli('X01a-source-add', coldSandbox, [
      'source', 'add', 'staged', '--path', stagedCatalog, '--primary', '--no-auto-check', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });
    runCli('X01b-source-sync', coldSandbox, [
      'source', 'sync', 'staged', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });
    runCli('X01c-target-generic', coldSandbox, [
      'target', 'set', 'generic', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.set' });
    runCli('X01d-install-consumer-only', coldSandbox, [
      'plugin', 'install', 'staged/agent-skill-toolkit', '--scope', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });

    const statusAfterInstall = runCli('X01e-status-detached', coldSandbox, [
      'plugin', 'status', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.status' });
    const installedIds = (statusAfterInstall.json.data?.inventory ?? []).map((item) => item.pluginId);
    if (!installedIds.includes('staged/agent-skill-toolkit')
      || installedIds.some((id) => id.endsWith('/dev-workflow'))
      || statusAfterInstall.json.data?.allSatisfied !== true) {
      throw new AssertionFailure('X01e detached consumer install expected agent-skill-toolkit satisfied without dev-workflow installed', {
        installedIds,
        allSatisfied: statusAfterInstall.json.data?.allSatisfied,
      });
    }

    const deployedProtocol = path.join(coldSandbox.project, '.agents/skills/reflect-agent-skill/references/feedback-backlog.md');
    const deployedStat = fs.lstatSync(deployedProtocol);
    const expectedProviderDigest = sha256File(providerSourceAbs);
    const deployedDigest = sha256File(deployedProtocol);
    if (!deployedStat.isFile() || deployedStat.isSymbolicLink() || deployedDigest !== expectedProviderDigest) {
      throw new AssertionFailure('X01e deployed cross-plugin imported file must be a regular file matching provider bytes', {
        isFile: deployedStat.isFile(),
        isSymlink: deployedStat.isSymbolicLink(),
        expectedProviderDigest,
        deployedDigest,
      });
    }
    const deployedBacklogCli = path.join(coldSandbox.project, '.agents/skills/reflect-agent-skill/scripts/backlog.mjs');
    const deployedBacklogStat = fs.lstatSync(deployedBacklogCli);
    const expectedBacklogCliDigest = sha256File(providerBacklogCliAbs);
    const deployedBacklogDigest = sha256File(deployedBacklogCli);
    if (!deployedBacklogStat.isFile() || deployedBacklogStat.isSymbolicLink() || deployedBacklogDigest !== expectedBacklogCliDigest) {
      throw new AssertionFailure('X01e deployed cross-plugin imported backlog.mjs must be a regular file matching provider bytes', {
        isFile: deployedBacklogStat.isFile(),
        isSymlink: deployedBacklogStat.isSymbolicLink(),
        expectedBacklogCliDigest,
        deployedBacklogDigest,
      });
    }
    const coldBacklogFile = path.join(coldSandbox.project, '.dev-workflows', 'backlog.md');
    const backlogLocate = runCmd(process.execPath, [
      deployedBacklogCli, 'locate', '--repo', coldSandbox.project, '--json',
    ], { cwd: coldSandbox.project, env: coldSandbox.env });
    fs.writeFileSync(path.join(gateDir, 'X01e2-backlog-cli-locate.stdout.log'), backlogLocate.stdout, 'utf8');
    fs.writeFileSync(path.join(gateDir, 'X01e2-backlog-cli-locate.stderr.log'), backlogLocate.stderr, 'utf8');
    steps.push({ id: 'X01e2-backlog-cli-locate', args: ['locate', '--repo', coldSandbox.project, '--json'], exitCode: backlogLocate.exitCode, durationMs: backlogLocate.durationMs, status: backlogLocate.exitCode === 0 ? 'success' : 'failed', command: 'backlog.locate' });
    const backlogLocateJson = backlogLocate.exitCode === 0 ? JSON.parse(backlogLocate.stdout) : null;
    if (backlogLocate.exitCode !== 0 || backlogLocateJson?.ok !== true || backlogLocateJson?.exists !== false || backlogLocateJson?.isGit !== true || fs.existsSync(coldBacklogFile)) {
      throw new AssertionFailure('X01e2 deployed backlog.mjs locate failed or unexpectedly created backlog file', {
        exitCode: backlogLocate.exitCode,
        stdout: backlogLocate.stdout.slice(0, 600),
        stderr: backlogLocate.stderr.slice(0, 600),
        existsOnDisk: fs.existsSync(coldBacklogFile),
      });
    }
    const backlogDryRun = runCmd(process.execPath, [
      deployedBacklogCli, 'add', '--repo', coldSandbox.project,
      '--kind', 'verify', '--target', 'verify-probe', '--source', 'verify-aw',
      '--summary', 'Cross-plugin imported backlog CLI dry-run probe.',
      '--predicate', 'Verify --dry-run creates no file on disk.',
      '--dry-run', '--json',
    ], { cwd: coldSandbox.project, env: coldSandbox.env });
    fs.writeFileSync(path.join(gateDir, 'X01e3-backlog-cli-add-dry-run.stdout.log'), backlogDryRun.stdout, 'utf8');
    fs.writeFileSync(path.join(gateDir, 'X01e3-backlog-cli-add-dry-run.stderr.log'), backlogDryRun.stderr, 'utf8');
    steps.push({ id: 'X01e3-backlog-cli-add-dry-run', args: ['add', '--dry-run', '--json'], exitCode: backlogDryRun.exitCode, durationMs: backlogDryRun.durationMs, status: backlogDryRun.exitCode === 0 ? 'success' : 'failed', command: 'backlog.add' });
    const backlogDryRunJson = backlogDryRun.exitCode === 0 ? JSON.parse(backlogDryRun.stdout) : null;
    if (backlogDryRun.exitCode !== 0 || backlogDryRunJson?.ok !== true || backlogDryRunJson?.dryRun !== true || backlogDryRunJson?.counts?.open !== 1 || fs.existsSync(coldBacklogFile)) {
      throw new AssertionFailure('X01e3 deployed backlog.mjs add --dry-run failed or wrote file to disk', {
        exitCode: backlogDryRun.exitCode,
        stdout: backlogDryRun.stdout.slice(0, 600),
        stderr: backlogDryRun.stderr.slice(0, 600),
        existsOnDisk: fs.existsSync(coldBacklogFile),
      });
    }

    runCli('X01f-remove-no-yes-blocked', coldSandbox, [
      'plugin', 'remove', 'staged/agent-skill-toolkit', '--scope', 'project', '--only', 'outputs', '--target', 'generic', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'plugin.remove' });
    if (!fs.existsSync(deployedProtocol) || !fs.existsSync(deployedBacklogCli)) {
      throw new AssertionFailure('X01f unconfirmed remove deleted imported runtime file');
    }
    runCli('X01g-remove-confirmed', coldSandbox, [
      'plugin', 'remove', 'staged/agent-skill-toolkit', '--scope', 'project', '--only', 'outputs', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });
    if (fs.existsSync(deployedProtocol) || fs.existsSync(deployedBacklogCli)) {
      throw new AssertionFailure('X01g confirmed remove left imported runtime file behind');
    }
    runCli('X01h-reinstall-restores', coldSandbox, [
      'plugin', 'install', 'staged/agent-skill-toolkit', '--scope', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    if (sha256File(deployedProtocol) !== expectedProviderDigest || sha256File(deployedBacklogCli) !== expectedBacklogCliDigest) {
      throw new AssertionFailure('X01h reinstall did not restore exact provider protocol/backlog CLI bytes');
    }
    log(`X01 detached consumer cold install/remove/reinstall + backlog.mjs locate/dry-run PASS (${expectedProviderDigest}, ${expectedBacklogCliDigest})`);

    // -------------------------------------------------------------------------
    // X02: Provider source byte change invalidates build cache (cacheable: true consumer untouched)
    // -------------------------------------------------------------------------
    const cacheSandbox = createIsolatedSandbox('aw-verify-xplugin-cache-', ctx.runId, ctx.repoRoot);
    sandboxes.push(cacheSandbox);
    const { buildCacheContract, inspectBuildCache, computeBuildOutputDigest } = await import(
      pathToFileURL(path.join(ctx.repoRoot, 'scripts/build/build-cache.mjs')).href,
    );
    const stamp = JSON.parse(fs.readFileSync(stampAbs, 'utf8'));
    const cacheRoot = path.join(cacheSandbox.root, 'repo-copy');
    fs.mkdirSync(cacheRoot, { recursive: true });
    for (const rel of [...buildCacheContract.inputPaths, ...buildCacheContract.outputRoots, stampRel]) {
      const src = path.join(ctx.repoRoot, rel);
      if (!fs.existsSync(src)) continue;
      const isInput = buildCacheContract.inputPaths.includes(rel);
      fs.cpSync(src, path.join(cacheRoot, rel), {
        recursive: true,
        verbatimSymlinks: true,
        filter: (srcPath) => !isInput || path.basename(srcPath) !== 'node_modules',
      });
    }
    const copyProvider = path.join(cacheRoot, providerSourceRel);
    const copyConsumerManifest = path.join(cacheRoot, consumerManifestRel);
    const copyProjected = path.join(cacheRoot, projectedRel);
    const origProviderBytes = fs.readFileSync(copyProvider);
    const origManifestBytes = fs.readFileSync(copyConsumerManifest);
    const parsedManifest = JSON.parse(origManifestBytes.toString('utf8'));
    const importedDecl = parsedManifest.buildConfig?.skillRuntimeFiles?.find((f) => f.skill === 'reflect-agent-skill')?.import;
    if (parsedManifest.buildConfig?.cacheable !== true
      || importedDecl?.plugin !== 'dev-workflow' || importedDecl?.export !== 'feedback-backlog-protocol'
      || Buffer.compare(fs.readFileSync(copyProjected), origProviderBytes) !== 0) {
      throw new AssertionFailure('X02 official consumer manifest or projected file drifted from cacheable runtimeExports contract', {
        cacheable: parsedManifest.buildConfig?.cacheable,
        importedDecl,
      });
    }

    const prevNpmExec = process.env.npm_execpath;
    const prevNpmAgent = process.env.npm_config_user_agent;
    const cacheChecks = [];
    try {
      process.env.npm_execpath = stamp.npmExecPath;
      process.env.npm_config_user_agent = stamp.npmUserAgent;
      const checkCache = async (label, expectedReusable, expectedReason) => {
        const res = await inspectBuildCache(cacheRoot);
        const outDigest = await computeBuildOutputDigest(cacheRoot);
        cacheChecks.push({ label, reusable: res.reusable, reason: res.reason, inputDigest: res.expected.inputDigest, outputDigest: outDigest });
        if (res.reusable !== expectedReusable || res.reason !== expectedReason || outDigest !== stamp.outputDigest) {
          throw new AssertionFailure(`X02 cache check "${label}" violated build cache contract`, {
            expectedReusable,
            expectedReason,
            actual: { reusable: res.reusable, reason: res.reason, outDigest, stampOutDigest: stamp.outputDigest },
          });
        }
      };
      await checkCache('unchanged-copy', true, 'stamp and output tree match');
      fs.utimesSync(copyProvider, new Date(), new Date());
      await checkCache('provider-mtime-only', true, 'stamp and output tree match');
      fs.writeFileSync(copyProvider, Buffer.concat([origProviderBytes, Buffer.from('\n<!-- verify-cache-invalidation -->\n')]));
      if (Buffer.compare(fs.readFileSync(copyConsumerManifest), origManifestBytes) !== 0) {
        throw new AssertionFailure('X02 consumer manifest was unexpectedly altered');
      }
      await checkCache('provider-bytes-modified', false, 'inputDigest changed');
      fs.writeFileSync(copyProvider, origProviderBytes);
      await checkCache('provider-bytes-restored', true, 'stamp and output tree match');
    } finally {
      if (prevNpmExec === undefined) delete process.env.npm_execpath;
      else process.env.npm_execpath = prevNpmExec;
      if (prevNpmAgent === undefined) delete process.env.npm_config_user_agent;
      else process.env.npm_config_user_agent = prevNpmAgent;
    }
    log('X02 cacheable:true provider byte-change build cache invalidation PASS');

    // -------------------------------------------------------------------------
    // X03: Missing provider export rejects materialization with ZERO output -> repair allows retry -> byte update re-materializes
    // -------------------------------------------------------------------------
    const authorSandbox = createIsolatedSandbox('aw-verify-xplugin-author-', ctx.runId, ctx.repoRoot);
    sandboxes.push(authorSandbox);
    runCli('X03-catalog-create', authorSandbox, [
      'dev', 'catalog', 'create', '--workspace-root', authorSandbox.workspace,
      '--owner-name', 'AW Verify', '--display-name', 'AW Cross-Plugin Runtime Catalog', '--json',
    ], { cwd: authorSandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.create' });

    runCli('X03-provider-create', authorSandbox, [
      'dev', 'plugin', 'create', 'rt-provider', '--workspace-root', authorSandbox.workspace,
      '--description', 'Cross-plugin runtime export provider fixture',
      '--skill-name', 'prov-skill',
      '--skill-description', 'Provider fixture skill', '--json',
    ], { cwd: authorSandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.plugin.create' });
    runCli('X03-consumer-create', authorSandbox, [
      'dev', 'plugin', 'create', 'rt-consumer', '--workspace-root', authorSandbox.workspace,
      '--description', 'Cross-plugin runtime export consumer fixture',
      '--skill-name', 'cons-skill',
      '--skill-description', 'Consumer fixture skill', '--json',
    ], { cwd: authorSandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.plugin.create' });

    const providerDir = path.join(authorSandbox.workspace, 'plugins', 'rt-provider');
    const consumerDir = path.join(authorSandbox.workspace, 'plugins', 'rt-consumer');
    const clearTodos = (dir, skillName) => {
      const sk = path.join(dir, 'skills', skillName, 'SKILL.md');
      fs.writeFileSync(sk, fs.readFileSync(sk, 'utf8').replace(/TODO/g, 'Verify concrete step'), 'utf8');
      const rm = path.join(dir, 'README.md');
      if (fs.existsSync(rm)) fs.writeFileSync(rm, fs.readFileSync(rm, 'utf8').replace(/TODO/g, 'Verification fixture'), 'utf8');
    };
    clearTodos(providerDir, 'prov-skill');
    clearTodos(consumerDir, 'cons-skill');
    fs.mkdirSync(path.join(providerDir, 'shared'), { recursive: true });

    const providerManifestPath = path.join(providerDir, '.agents-plugin', 'plugin.json');
    const consumerManifestPath = path.join(consumerDir, '.agents-plugin', 'plugin.json');
    const providerDocPath = path.join(providerDir, 'shared', 'protocol.md');
    const origProviderManifest = JSON.parse(fs.readFileSync(providerManifestPath, 'utf8'));
    origProviderManifest.platforms = ['generic'];
    const baseProviderManifest = {
      ...origProviderManifest,
      buildConfig: {
        runtimeExports: [
          { name: 'shared-protocol', source: './shared/protocol.md', requires: { aw: { capabilities: [] } } },
        ],
      },
    };
    const brokenProviderManifest = {
      ...origProviderManifest,
      buildConfig: { runtimeExports: [] },
    };
    const consumerManifest = JSON.parse(fs.readFileSync(consumerManifestPath, 'utf8'));
    consumerManifest.platforms = ['generic'];
    consumerManifest.buildConfig = {
      skillRuntimeFiles: [
        {
          skill: 'cons-skill',
          target: 'references/protocol.md',
          import: { plugin: 'rt-provider', export: 'shared-protocol' },
        },
      ],
    };
    writeJson(consumerManifestPath, consumerManifest);

    // X03a: Missing export MUST reject both catalog build and review prepare with ZERO materialized output
    writeJson(providerManifestPath, brokenProviderManifest);
    const outNeg = path.join(authorSandbox.root, 'review-neg');
    const negBuild = runCli('X03a1-missing-export-catalog-build-reject', authorSandbox, [
      'dev', 'catalog', 'build', '--workspace-root', authorSandbox.workspace, '--json',
    ], { cwd: authorSandbox.workspace, expectedExit: 1, expectedStatus: 'failed', expectedCommand: 'dev.catalog.build' });
    const negBuildDiag = JSON.stringify(negBuild.json?.diagnostics ?? []) + negBuild.res.stderr;
    if (!negBuildDiag.includes('shared-protocol') && !negBuildDiag.includes('rt-provider')) {
      throw new AssertionFailure('X03a1 failed for an unexpected reason instead of missing provider export', { negBuildDiag });
    }
    const negSnapFile = path.join(authorSandbox.workspace, '.aw/catalog/plugins/rt-consumer/skills/cons-skill/references/protocol.md');
    if (fs.existsSync(negSnapFile)) {
      throw new AssertionFailure('X03a1 missing provider export unexpectedly materialized consumer runtime file in catalog snapshot');
    }
    const negReview = runCli('X03a2-missing-export-review-prepare-reject', authorSandbox, [
      'dev', 'review', 'prepare', 'rt-consumer', '--workspace-root', authorSandbox.workspace,
      '--platform', 'generic', '--scope', 'project', '--out', outNeg, '--json',
    ], { cwd: authorSandbox.workspace, expectedExit: 1 });
    const negReviewText = negReview.res.stdout + negReview.res.stderr;
    if (!negReviewText.includes('shared-protocol') && !negReviewText.includes('rt-provider')) {
      throw new AssertionFailure('X03a2 failed for an unexpected reason instead of missing provider export', { negReviewText: negReviewText.slice(0, 600) });
    }
    if (fs.existsSync(outNeg)) {
      throw new AssertionFailure('X03a2 missing provider export unexpectedly created review prepare output directory', { outNeg });
    }

    // X03b: Restore provider export (v1) -> retry catalog build & review prepare succeed with exact bytes
    const docV1 = '# Shared Protocol v1\n\nDeterministic verification content v1.\n';
    fs.writeFileSync(providerDocPath, docV1, 'utf8');
    writeJson(providerManifestPath, baseProviderManifest);
    const outV1 = path.join(authorSandbox.root, 'review-v1');
    const buildV1 = runCli('X03b1-repaired-catalog-build', authorSandbox, [
      'dev', 'catalog', 'build', '--workspace-root', authorSandbox.workspace, '--json',
    ], { cwd: authorSandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.build' });
    const snapRoot = buildV1.json.data?.outputRoot;
    const snapImported = path.join(snapRoot, 'plugins/rt-consumer/skills/cons-skill/references/protocol.md');
    if (!fs.existsSync(snapImported) || fs.lstatSync(snapImported).isSymbolicLink() || fs.readFileSync(snapImported, 'utf8') !== docV1) {
      throw new AssertionFailure('X03b1 repaired catalog build did not materialize regular file matching provider v1 bytes');
    }
    const reviewV1 = runCli('X03b2-repaired-review-prepare', authorSandbox, [
      'dev', 'review', 'prepare', 'rt-consumer', '--workspace-root', authorSandbox.workspace,
      '--platform', 'generic', '--scope', 'project', '--out', outV1, '--json',
    ], { cwd: authorSandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.review.prepare' });
    const reviewV1File = path.join(outV1, 'skills', 'cons-skill', 'references', 'protocol.md');
    if (!fs.existsSync(reviewV1File) || fs.lstatSync(reviewV1File).isSymbolicLink() || fs.readFileSync(reviewV1File, 'utf8') !== docV1) {
      throw new AssertionFailure('X03b2 repaired review prepare did not materialize regular file matching provider v1 bytes', { reviewV1File });
    }
    const bindingPathV1 = reviewV1.json?.data?.sourceBindingPath;
    const skillEntryV1 = Array.isArray(reviewV1.json?.data?.skills)
      ? reviewV1.json.data.skills.find((s) => s?.skill === 'cons-skill')
      : null;
    if (typeof bindingPathV1 !== 'string' || !fs.existsSync(bindingPathV1)
      || !skillEntryV1
      || skillEntryV1.state !== 'ready'
      || skillEntryV1.evidencePath !== bindingPathV1
      || typeof skillEntryV1.finalPath !== 'string'
      || !fs.existsSync(skillEntryV1.finalPath)) {
      throw new AssertionFailure('X03b2 dev review prepare receipt missing data.sourceBindingPath or ready data.skills[] entry', reviewV1.json?.data);
    }
    const unsafeOutReview = runCli('X03b3-review-prepare-unsafe-out-exit2', authorSandbox, [
      'dev', 'review', 'prepare', 'rt-consumer', '--workspace-root', authorSandbox.workspace,
      '--platform', 'generic', '--scope', 'project', '--out', outV1, '--json',
    ], { cwd: authorSandbox.workspace, expectedExit: 2, expectedStatus: 'failed', expectedCommand: 'dev.review.prepare' });
    if (!unsafeOutReview.json?.diagnostics?.some((d) => d.code === 'unsafeOutput')) {
      throw new AssertionFailure('X03b3 dev review prepare with existing --out must exit 2 with unsafeOutput', unsafeOutReview.json);
    }

    // X03c: Modify provider export bytes (v2, consumer untouched) -> rebuild & prepare update to v2 bytes
    const docV2 = '# Shared Protocol v2\n\nUpdated provider export bytes v2.\n';
    fs.writeFileSync(providerDocPath, docV2, 'utf8');
    const outV2 = path.join(authorSandbox.root, 'review-v2');
    runCli('X03c1-updated-catalog-build', authorSandbox, [
      'dev', 'catalog', 'build', '--workspace-root', authorSandbox.workspace, '--force', '--yes', '--json',
    ], { cwd: authorSandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.build' });
    if (fs.readFileSync(snapImported, 'utf8') !== docV2) {
      throw new AssertionFailure('X03c1 updated provider bytes did not propagate into consumer catalog snapshot');
    }
    runCli('X03c2-updated-review-prepare', authorSandbox, [
      'dev', 'review', 'prepare', 'rt-consumer', '--workspace-root', authorSandbox.workspace,
      '--platform', 'generic', '--scope', 'project', '--out', outV2, '--json',
    ], { cwd: authorSandbox.workspace, expectedExit: 0 });
    const reviewV2File = path.join(outV2, 'skills', 'cons-skill', 'references', 'protocol.md');
    if (fs.readFileSync(reviewV2File, 'utf8') !== docV2) {
      throw new AssertionFailure('X03c2 updated provider bytes did not propagate into review prepare output');
    }
    log('X03 missing-export zero-output rejection, repair retry (v1), and byte propagation (v2) PASS');

    // -------------------------------------------------------------------------
    // X04: dev-workflow -> agent-skill-toolkit -> agent-content-toolkit dependency closure,
    //      orphan cleanup, and preserving independent agent-skill-toolkit root + shared dependency
    // -------------------------------------------------------------------------
    const stagedCatalogManifest = JSON.parse(fs.readFileSync(path.join(stagedCatalogSrc, 'catalog-manifest.json'), 'utf8'));
    const depMap = Object.fromEntries((stagedCatalogManifest.entries ?? []).map((entry) => [entry.name, entry.dependencies ?? []]));
    if (!Array.isArray(depMap['dev-workflow'])
      || !depMap['dev-workflow'].includes('agent-skill-toolkit')
      || !depMap['dev-workflow'].includes('agent-content-toolkit')
      || !Array.isArray(depMap['agent-skill-toolkit'])
      || !depMap['agent-skill-toolkit'].includes('agent-content-toolkit')) {
      throw new AssertionFailure('X04 staged catalog-manifest.json does not declare expected dev-workflow -> agent-skill-toolkit -> agent-content-toolkit edges', {
        devWorkflowDeps: depMap['dev-workflow'],
        agentSkillToolkitDeps: depMap['agent-skill-toolkit'],
      });
    }

    const depSandbox = createIsolatedSandbox('aw-verify-xplugin-dep-', ctx.runId, ctx.repoRoot);
    sandboxes.push(depSandbox);
    const depGitInit = runCmd('git', ['init', '-q'], { cwd: depSandbox.project, env: depSandbox.env });
    if (depGitInit.exitCode !== 0) throw new BlockedError(`git init failed in dependency sandbox: ${depGitInit.stderr}`);

    const depCatalog = path.join(depSandbox.root, 'staged-catalog');
    fs.cpSync(stagedCatalogSrc, depCatalog, { recursive: true });
    writeJson(path.join(depCatalog, '.aw-generated.json'), {
      schemaVersion: 1,
      kind: 'catalog',
      workspaceIdentity: stagedIdentity,
      sourceIdentity: stagedIdentity,
    });

    const skillsDir = path.join(depSandbox.project, '.agents/skills');
    const intentFile = path.join(depSandbox.project, '.agent-workflows/plugin-intents.json');
    const foreignSentinelFile = path.join(skillsDir, 'foreign-keep/SKILL.md');
    fs.mkdirSync(path.dirname(foreignSentinelFile), { recursive: true });
    fs.writeFileSync(foreignSentinelFile, 'foreign-dependency-closure-sentinel\n', 'utf8');

    const snapshotSkillTree = () => Object.fromEntries(
      walkRelativeFiles(skillsDir).map((rel) => [rel, sha256File(path.join(skillsDir, rel))]),
    );
    const readIntentRoots = () => {
      if (!fs.existsSync(intentFile)) return [];
      const parsed = JSON.parse(fs.readFileSync(intentFile, 'utf8'));
      return (parsed.roots ?? []).map((r) => r.pluginId).sort();
    };
    const assertSkillsPresent = (skillNames, label) => {
      for (const name of skillNames) {
        const skillMd = path.join(skillsDir, name, 'SKILL.md');
        const ownerJson = path.join(skillsDir, name, '.agent-workflows-owner.json');
        if (!fs.existsSync(skillMd) || !fs.lstatSync(skillMd).isFile()
          || !fs.existsSync(ownerJson) || !fs.lstatSync(ownerJson).isFile()) {
          throw new AssertionFailure(`${label}: expected deployed skill "${name}" with SKILL.md and owner marker`, {
            skillMdExists: fs.existsSync(skillMd),
            ownerExists: fs.existsSync(ownerJson),
          });
        }
      }
    };

    const workflowId = 'staged/dev-workflow';
    const toolkitId = 'staged/agent-skill-toolkit';
    const contentId = 'staged/agent-content-toolkit';
    const readOfficialPluginSkills = (pluginName) => {
      const sourceSkillsDir = path.join(ctx.repoRoot, 'plugins', pluginName, 'skills');
      const skills = fs.readdirSync(sourceSkillsDir, { withFileTypes: true })
        .filter((entry) => {
          if (!entry.isDirectory()) return false;
          const skillMd = path.join(sourceSkillsDir, entry.name, 'SKILL.md');
          return fs.lstatSync(skillMd, { throwIfNoEntry: false })?.isFile() ?? false;
        })
        .map((entry) => entry.name)
        .sort();
      if (skills.length === 0) {
        throw new AssertionFailure(`Expected non-empty skills for plugin "${pluginName}" at ${sourceSkillsDir}`);
      }
      return skills;
    };
    const workflowSkills = readOfficialPluginSkills('dev-workflow');
    const retainedSkills = [
      ...readOfficialPluginSkills('agent-skill-toolkit'),
      ...readOfficialPluginSkills('agent-content-toolkit'),
    ];
    const baselineTree = snapshotSkillTree();

    runCli('X04a-source-add', depSandbox, [
      'source', 'add', 'staged', '--path', depCatalog, '--primary', '--no-auto-check', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });
    runCli('X04b-source-sync', depSandbox, [
      'source', 'sync', 'staged', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });
    runCli('X04c-target-generic', depSandbox, [
      'target', 'set', 'generic', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.set' });

    const wfGuide = runCli('X04d-plugin-guide-dev-workflow', depSandbox, [
      'plugin', 'guide', workflowId, '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.guide' });
    if (wfGuide.json.data?.guide?.source !== 'agent-guide'
      || !Array.isArray(wfGuide.json.data?.dependencies)
      || !wfGuide.json.data.dependencies.includes(toolkitId)
      || !wfGuide.json.data.dependencies.includes(contentId)) {
      throw new AssertionFailure('X04d plugin guide staged/dev-workflow missing agent-guide source or direct toolkit/content dependencies', {
        source: wfGuide.json.data?.guide?.source,
        dependencies: wfGuide.json.data?.dependencies,
      });
    }

    const wfInstall = runCli('X04e-install-dev-workflow-closure', depSandbox, [
      'plugin', 'install', workflowId, '--scope', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    if ((wfInstall.json.diagnostics ?? []).some((d) => d.code === 'deliveryUnsupported')) {
      throw new AssertionFailure('X04e dev-workflow install emitted deliveryUnsupported', wfInstall.json.diagnostics);
    }
    const wfRootOk = (wfInstall.json.data?.rootResults ?? []).some(
      (r) => r.pluginId === workflowId && r.satisfaction === 'satisfied',
    );
    const wfNodeResults = wfInstall.json.data?.nodeResults ?? [];
    for (const requiredPlugin of [workflowId, toolkitId, contentId]) {
      const nodeOk = wfNodeResults.some(
        (n) => n.providerKey === `generic:project:${requiredPlugin}`
          && n.delivery?.kind === 'agent-skills'
          && n.execution === 'applied',
      );
      if (!nodeOk) {
        throw new AssertionFailure(`X04e missing applied agent-skills nodeResult for ${requiredPlugin}`, {
          providerKeys: wfNodeResults.map((n) => ({ providerKey: n.providerKey, execution: n.execution, delivery: n.delivery?.kind })),
        });
      }
    }
    if (!wfRootOk || JSON.stringify(readIntentRoots()) !== JSON.stringify([workflowId])) {
      throw new AssertionFailure('X04e dev-workflow rootResults or plugin-intents roots mismatch', {
        wfRootOk,
        roots: readIntentRoots(),
      });
    }
    assertSkillsPresent([...workflowSkills, ...retainedSkills], 'X04e');
    const depProtocol = path.join(skillsDir, 'reflect-agent-skill/references/feedback-backlog.md');
    if (!fs.existsSync(depProtocol) || fs.lstatSync(depProtocol).isSymbolicLink() || sha256File(depProtocol) !== expectedProviderDigest) {
      throw new AssertionFailure('X04e imported feedback-backlog.md via dev-workflow closure must be regular file matching provider bytes');
    }
    const depBacklogCli = path.join(skillsDir, 'reflect-agent-skill/scripts/backlog.mjs');
    if (!fs.existsSync(depBacklogCli) || fs.lstatSync(depBacklogCli).isSymbolicLink() || sha256File(depBacklogCli) !== expectedBacklogCliDigest) {
      throw new AssertionFailure('X04e imported backlog.mjs via dev-workflow closure must be regular file matching provider bytes');
    }

    const wfStatus = runCli('X04f-status-dev-workflow-closure', depSandbox, [
      'plugin', 'status', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.status' });
    const wfStatusIds = (wfStatus.json.data?.inventory ?? []).map((item) => item.pluginId);
    if (wfStatus.json.data?.allSatisfied !== true || JSON.stringify(wfStatusIds) !== JSON.stringify([workflowId])) {
      throw new AssertionFailure('X04f plugin status expected only dev-workflow root and allSatisfied=true', {
        allSatisfied: wfStatus.json.data?.allSatisfied,
        wfStatusIds,
      });
    }
    const treeAfterWfInstall = snapshotSkillTree();

    // Unconfirmed remove MUST block and leave all files intact
    const unconfirmedWfRemove = runCli('X04g-remove-dev-workflow-no-yes-blocked', depSandbox, [
      'plugin', 'remove', workflowId, '--scope', 'project', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'plugin.remove' });
    if (!(unconfirmedWfRemove.json.diagnostics ?? []).some((d) => d.code === 'confirmationRequired')
      || JSON.stringify(snapshotSkillTree()) !== JSON.stringify(treeAfterWfInstall)) {
      throw new AssertionFailure('X04g unconfirmed dev-workflow remove must block with confirmationRequired and zero disk changes');
    }

    // Confirmed remove MUST remove dev-workflow AND all orphaned dependencies while preserving foreign sentinel
    runCli('X04h-remove-dev-workflow-and-orphans', depSandbox, [
      'plugin', 'remove', workflowId, '--scope', 'project', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });
    if (readIntentRoots().length !== 0 || JSON.stringify(snapshotSkillTree()) !== JSON.stringify(baselineTree)) {
      throw new AssertionFailure('X04h removing sole dev-workflow root left orphaned files or corrupted foreign sentinel', {
        roots: readIntentRoots(),
        remainingFiles: Object.keys(snapshotSkillTree()),
      });
    }

    // Reinstall dev-workflow, explicitly declare agent-skill-toolkit as independent root, then remove dev-workflow
    runCli('X04i-reinstall-dev-workflow', depSandbox, [
      'plugin', 'install', workflowId, '--scope', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    runCli('X04j-declare-toolkit-independent-root', depSandbox, [
      'plugin', 'install', toolkitId, '--scope', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    if (JSON.stringify(readIntentRoots()) !== JSON.stringify([toolkitId, workflowId])) {
      throw new AssertionFailure('X04j expected both agent-skill-toolkit and dev-workflow declared as roots', {
        roots: readIntentRoots(),
      });
    }
    const treeBeforeSharedRemove = snapshotSkillTree();

    runCli('X04k-remove-dev-workflow-keep-toolkit-root', depSandbox, [
      'plugin', 'remove', workflowId, '--scope', 'project', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });
    if (JSON.stringify(readIntentRoots()) !== JSON.stringify([toolkitId])) {
      throw new AssertionFailure('X04k expected only agent-skill-toolkit root to remain after removing dev-workflow', {
        roots: readIntentRoots(),
      });
    }
    assertSkillsPresent(retainedSkills, 'X04k');
    for (const removedSkill of workflowSkills) {
      if (fs.existsSync(path.join(skillsDir, removedSkill))) {
        throw new AssertionFailure(`X04k dev-workflow skill "${removedSkill}" was not removed`);
      }
    }
    const remainingTopDirs = fs.readdirSync(skillsDir).sort();
    const expectedRemainingDirs = [...retainedSkills, 'foreign-keep'].sort();
    if (JSON.stringify(remainingTopDirs) !== JSON.stringify(expectedRemainingDirs)) {
      throw new AssertionFailure('X04k unexpected skill directories remained after removing dev-workflow with independent toolkit root', {
        expectedRemainingDirs,
        remainingTopDirs,
      });
    }
    const treeAfterSharedRemove = snapshotSkillTree();
    for (const [rel, hash] of Object.entries(treeAfterSharedRemove)) {
      if (treeBeforeSharedRemove[rel] !== hash) {
        throw new AssertionFailure(`X04k preserved file "${rel}" changed bytes when removing dev-workflow`, {
          before: treeBeforeSharedRemove[rel],
          after: hash,
        });
      }
    }
    if (sha256File(depProtocol) !== expectedProviderDigest || sha256File(depBacklogCli) !== expectedBacklogCliDigest) {
      throw new AssertionFailure('X04k reflect-agent-skill imported protocol or backlog CLI drifted after removing dev-workflow');
    }

    const retainedStatus = runCli('X04l-status-toolkit-root-alone', depSandbox, [
      'plugin', 'status', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.status' });
    const retainedStatusIds = (retainedStatus.json.data?.inventory ?? []).map((item) => item.pluginId);
    if (retainedStatus.json.data?.allSatisfied !== true || JSON.stringify(retainedStatusIds) !== JSON.stringify([toolkitId])) {
      throw new AssertionFailure('X04l plugin status expected satisfied standalone agent-skill-toolkit root', {
        allSatisfied: retainedStatus.json.data?.allSatisfied,
        retainedStatusIds,
      });
    }

    runCli('X04m-remove-toolkit-and-shared-dep', depSandbox, [
      'plugin', 'remove', toolkitId, '--scope', 'project', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });
    if (readIntentRoots().length !== 0 || JSON.stringify(snapshotSkillTree()) !== JSON.stringify(baselineTree)) {
      throw new AssertionFailure('X04m final toolkit remove did not restore clean baseline with intact foreign sentinel', {
        roots: readIntentRoots(),
        remainingFiles: Object.keys(snapshotSkillTree()),
      });
    }
    log('X04 dev-workflow -> agent-skill-toolkit -> agent-content-toolkit dependency closure, orphan removal & independent-root preservation PASS');

    // -------------------------------------------------------------------------
    // X05: Precision cross-plugin fragment updates (5034da47a):
    //      unrelated provider file edit + version bump keeps fragment consumer current & sync no-op;
    //      modifying a module inside render-fragments' static ESM closure flips consumer outdated & sync refreshes bytes.
    // -------------------------------------------------------------------------
    const fragSandbox = createIsolatedSandbox('aw-verify-xplugin-frag-', ctx.runId, ctx.repoRoot);
    sandboxes.push(fragSandbox);
    const fragGitInit = runCmd('git', ['init', '-q'], { cwd: fragSandbox.project, env: fragSandbox.env });
    if (fragGitInit.exitCode !== 0) throw new BlockedError(`git init failed in fragment sandbox: ${fragGitInit.stderr}`);

    runCli('X05a-catalog-create', fragSandbox, [
      'dev', 'catalog', 'create', '--workspace-root', fragSandbox.workspace,
      '--owner-name', 'AW Verify', '--display-name', 'AW Fragment Precision Catalog', '--json',
    ], { cwd: fragSandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.create' });

    const fragProviderDir = path.join(fragSandbox.workspace, 'plugins', 'frag-provider');
    const fragConsumerDir = path.join(fragSandbox.workspace, 'plugins', 'frag-consumer');
    fs.mkdirSync(path.join(fragProviderDir, '.agents-plugin'), { recursive: true });
    fs.mkdirSync(path.join(fragProviderDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(fragProviderDir, 'skills', 'fp-skill'), { recursive: true });
    fs.writeFileSync(path.join(fragProviderDir, 'README.md'), '# Frag Provider\n', 'utf8');
    fs.writeFileSync(path.join(fragProviderDir, 'skills', 'fp-skill', 'README.md'), '# FP Skill\n', 'utf8');
    fs.writeFileSync(
      path.join(fragProviderDir, 'skills', 'fp-skill', 'SKILL.md'),
      '---\nname: fp-skill\ndescription: Fragment provider skill\n---\n\nProvider body.\n',
      'utf8',
    );
    const fragHelperPath = path.join(fragProviderDir, 'scripts', 'banner-helper.mjs');
    const fragUnrelatedPath = path.join(fragProviderDir, 'scripts', 'unrelated-policy.mjs');
    fs.writeFileSync(fragHelperPath, 'export const BANNER_TEXT = "fragment-closure-v1";\n', 'utf8');
    fs.writeFileSync(fragUnrelatedPath, 'export const POLICY_REV = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(fragProviderDir, 'scripts', 'render-fragments.mjs'),
      `import { BANNER_TEXT } from './banner-helper.mjs';
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const fragments = {};
for (const item of req.requests ?? []) {
  fragments[item.id] = { text: BANNER_TEXT };
}
process.stdout.write(JSON.stringify({ schemaVersion: 1, fragments }) + '\\n');
`,
      'utf8',
    );
    const fragProviderManifestPath = path.join(fragProviderDir, '.agents-plugin', 'plugin.json');
    const writeFragProviderManifest = (version) => writeJson(fragProviderManifestPath, {
      schemaVersion: 4,
      kind: 'host',
      name: 'frag-provider',
      version,
      description: 'Fragment precision provider fixture',
      platforms: ['generic'],
      skills: './skills',
      marketplace: {
        category: 'agents',
        tags: ['verify'],
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
      scripts: {
        fragments: {
          render: { runner: 'node', path: './scripts/render-fragments.mjs' },
        },
      },
      fragmentProviders: {
        banner: { providerConfigKeys: [] },
      },
    });
    writeFragProviderManifest('1.0.0');

    fs.mkdirSync(path.join(fragConsumerDir, '.agents-plugin'), { recursive: true });
    fs.mkdirSync(path.join(fragConsumerDir, 'skills', 'fc-skill'), { recursive: true });
    fs.writeFileSync(path.join(fragConsumerDir, 'README.md'), '# Frag Consumer\n', 'utf8');
    fs.writeFileSync(path.join(fragConsumerDir, 'skills', 'fc-skill', 'README.md'), '# FC Skill\n', 'utf8');
    fs.writeFileSync(
      path.join(fragConsumerDir, 'skills', 'fc-skill', 'SKILL.md'),
      '---\nname: fc-skill\ndescription: Fragment consumer skill\n---\n\nBanner: {{aw.fragment:intro}}\n',
      'utf8',
    );
    writeJson(path.join(fragConsumerDir, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4,
      kind: 'host',
      name: 'frag-consumer',
      version: '1.0.0',
      description: 'Fragment precision consumer fixture',
      platforms: ['generic'],
      skills: './skills',
      marketplace: {
        category: 'agents',
        tags: ['verify'],
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
      fragments: {
        intro: {
          plugin: 'frag-provider',
          provider: 'banner',
          configKeys: [],
          params: {},
        },
      },
      requires: { aw: { capabilities: ['aw.artifact-fragments.v1'] } },
      dependencies: ['frag-provider'],
    });

    const fragBuild1 = runCli('X05b-catalog-build-v1', fragSandbox, [
      'dev', 'catalog', 'build', '--workspace-root', fragSandbox.workspace, '--json',
    ], { cwd: fragSandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.build' });
    const fragCatalogRoot = fragBuild1.json.data?.outputRoot;
    runCli('X05c-source-add', fragSandbox, [
      'source', 'add', 'frag-local', '--path', fragCatalogRoot, '--primary', '--no-auto-check', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });
    runCli('X05d-source-sync-v1', fragSandbox, [
      'source', 'sync', 'frag-local', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });
    runCli('X05e-target-generic', fragSandbox, [
      'target', 'set', 'generic', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.set' });
    runCli('X05f-install-frag-consumer', fragSandbox, [
      'plugin', 'install', 'frag-local/frag-consumer', '--scope', 'project', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });

    const deployedFragSkill = path.join(fragSandbox.project, '.agents/skills/fc-skill/SKILL.md');
    if (!fs.existsSync(deployedFragSkill) || !fs.readFileSync(deployedFragSkill, 'utf8').includes('fragment-closure-v1')) {
      throw new AssertionFailure('X05f installed frag-consumer SKILL.md did not render fragment-closure-v1');
    }
    const fragSkillDigestV1 = sha256File(deployedFragSkill);
    const fragSkillMtimeV1 = fs.statSync(deployedFragSkill).mtimeMs;

    // Step 1: Unrelated provider file + version bump MUST keep consumer current and sync as no-op
    writeFragProviderManifest('1.0.1');
    fs.writeFileSync(fragUnrelatedPath, 'export const POLICY_REV = 2;\n', 'utf8');
    runCli('X05g1-catalog-build-unrelated-provider-edit', fragSandbox, [
      'dev', 'catalog', 'build', '--workspace-root', fragSandbox.workspace, '--force', '--yes', '--json',
    ], { cwd: fragSandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.build' });
    runCli('X05g2-source-sync-unrelated', fragSandbox, [
      'source', 'sync', 'frag-local', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });
    const statusAfterUnrelated = runCli('X05g3-status-consumer-still-current', fragSandbox, [
      'plugin', 'status', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedCommand: 'plugin.status' });
    const consumerStatusUnrelated = statusAfterUnrelated.json.data?.inventory
      ?.find((item) => item.pluginId === 'frag-local/frag-consumer')
      ?.targetResults?.find((row) => row.target === 'generic');
    if (consumerStatusUnrelated?.own?.alignment?.inputMatch !== 'current'
      || (consumerStatusUnrelated?.own?.alignment?.issues ?? []).some((issue) => issue.code === 'needs-preparation')) {
      throw new AssertionFailure('X05g3 unrelated provider edit unexpectedly invalidated fragment consumer inputMatch', consumerStatusUnrelated);
    }
    const syncUnrelated = runCli('X05g4-sync-consumer-noop-on-unrelated', fragSandbox, [
      'plugin', 'sync', '--context', 'project', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.sync' });
    const consumerNodeUnrelated = (syncUnrelated.json.data?.nodeResults ?? []).find(
      (n) => n.pluginId === 'frag-local/frag-consumer' && n.target === 'generic',
    );
    if (consumerNodeUnrelated?.execution !== 'no-op'
      || sha256File(deployedFragSkill) !== fragSkillDigestV1
      || fs.statSync(deployedFragSkill).mtimeMs !== fragSkillMtimeV1) {
      throw new AssertionFailure('X05g4 unrelated provider edit unexpectedly rewrote fragment consumer skill on sync', {
        consumerNodeUnrelated,
        mtimeBefore: fragSkillMtimeV1,
        mtimeAfter: fs.statSync(deployedFragSkill).mtimeMs,
      });
    }

    // Step 2: Modifying a file inside render-fragments' static import closure MUST mark consumer outdated and refresh on sync
    fs.writeFileSync(fragHelperPath, 'export const BANNER_TEXT = "fragment-closure-v2";\n', 'utf8');
    runCli('X05h1-catalog-build-closure-edit', fragSandbox, [
      'dev', 'catalog', 'build', '--workspace-root', fragSandbox.workspace, '--force', '--yes', '--json',
    ], { cwd: fragSandbox.workspace, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.build' });
    runCli('X05h2-source-sync-closure', fragSandbox, [
      'source', 'sync', 'frag-local', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });
    const statusAfterClosure = runCli('X05h3-status-consumer-outdated', fragSandbox, [
      'plugin', 'status', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedCommand: 'plugin.status' });
    const consumerStatusClosure = statusAfterClosure.json.data?.inventory
      ?.find((item) => item.pluginId === 'frag-local/frag-consumer')
      ?.targetResults?.find((row) => row.target === 'generic');
    if (consumerStatusClosure?.own?.alignment?.inputMatch !== 'outdated') {
      throw new AssertionFailure('X05h3 fragment script closure edit did not mark consumer inputMatch=outdated', consumerStatusClosure);
    }
    const syncClosure = runCli('X05h4-sync-consumer-refreshes-v2', fragSandbox, [
      'plugin', 'sync', '--context', 'project', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.sync' });
    const consumerNodeClosure = (syncClosure.json.data?.nodeResults ?? []).find(
      (n) => n.pluginId === 'frag-local/frag-consumer' && n.target === 'generic',
    );
    const refreshedText = fs.readFileSync(deployedFragSkill, 'utf8');
    if (consumerNodeClosure?.execution !== 'applied' || !refreshedText.includes('fragment-closure-v2')) {
      throw new AssertionFailure('X05h4 fragment script closure edit did not refresh consumer SKILL.md to fragment-closure-v2', {
        consumerNodeClosure,
        refreshedText,
      });
    }
    const statusAfterRefresh = runCli('X05h5-status-consumer-current-again', fragSandbox, [
      'plugin', 'status', '--context', 'project', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.status' });
    const consumerStatusFinal = statusAfterRefresh.json.data?.inventory
      ?.find((item) => item.pluginId === 'frag-local/frag-consumer')
      ?.targetResults?.find((row) => row.target === 'generic');
    if (consumerStatusFinal?.own?.alignment?.inputMatch !== 'current' || statusAfterRefresh.json.data?.allSatisfied !== true) {
      throw new AssertionFailure('X05h5 fragment consumer did not return to current/allSatisfied after sync', consumerStatusFinal);
    }
    log('X05 precision cross-plugin fragment update (unrelated provider edit no-op vs closure edit refresh) PASS');

    const report = {
      status: 'pass',
      stepCount: steps.length,
      detachedInstall: {
        expectedProviderDigest,
        expectedBacklogCliDigest,
        backlogCliDryRunVerified: true,
        consumerInstalledWithoutProvider: true,
      },
      cacheInvalidation: cacheChecks,
      missingExportAndRecovery: { zeroOutputOnMissingExport: true, repairedV1Matched: true, updatedV2Matched: true },
      dependencyClosureLifecycle: {
        workflowPlugin: workflowId,
        toolkitPlugin: toolkitId,
        sharedDependency: contentId,
        orphanCleanupVerified: true,
        independentRootPreservedSharedDep: true,
        retainedDirectoriesAfterWorkflowRemove: remainingTopDirs,
        foreignSentinelIntact: true,
      },
      fragmentUpdatePrecision: {
        unrelatedProviderEditNoop: true,
        closureEditTriggeredRefresh: true,
      },
      steps,
    };
    writeJson(path.join(evidenceSubdir, 'cross-plugin-runtime.json'), report);
    return { exitCode: 0, stdout: logLines.join('\n') + '\n', stderr: '' };
  } finally {
    for (const sb of sandboxes) {
      cleanupIsolatedSandbox(sb, ctx.runId, ctx.opts.keepSandbox);
    }
  }
}

async function runWebFeedback(ctx) {
  const evidenceSubdir = path.join(ctx.evidenceDir, 'web-feedback');
  fs.mkdirSync(evidenceSubdir, { recursive: true });
  const officialDistDir = path.join(ctx.repoRoot, 'packages/cli/plugins-dist');
  const officialManifestPath = path.join(officialDistDir, 'plugins', 'web-feedback', '.agents-plugin', 'plugin.json');
  if (!fs.existsSync(officialManifestPath)) {
    throw new BlockedError(`Staged web-feedback plugin missing at ${officialManifestPath}. Run 'pnpm build' first.`);
  }

  const sandbox = createIsolatedSandbox('aw-verify-wf-', ctx.runId, ctx.repoRoot);
  const steps = [];
  const fbDir = path.join(sandbox.root, 'feedback-out');
  const selector = 'staged/web-feedback';
  let receiverStarted = false;

  const execAw = (id, args, { cwd = sandbox.project, input, expectedExit, expectedStatus, expectedCommand, parseAwEnvelope = true } = {}) => {
    const res = runCmd(process.execPath, [ctx.cliEntry, ...args], { cwd, env: sandbox.env, input });
    fs.writeFileSync(path.join(evidenceSubdir, `${id}.stdout.log`), res.stdout, 'utf8');
    fs.writeFileSync(path.join(evidenceSubdir, `${id}.stderr.log`), res.stderr, 'utf8');
    let json = null;
    if (args.includes('--json') && parseAwEnvelope) {
      json = parseStrictJsonEnvelope(id, res);
    } else if (args.includes('--json')) {
      try { json = JSON.parse(res.stdout); } catch { json = null; }
    }
    const record = {
      id,
      args,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      status: json?.status ?? (typeof json?.ok === 'boolean' ? (json.ok ? 'ok' : 'error') : null),
      command: json?.command ?? null,
      diagnosticCodes: json?.diagnostics?.map((d) => d.code) ?? (json?.code ? [json.code] : []),
    };
    steps.push(record);
    if (expectedExit !== undefined && res.exitCode !== expectedExit) {
      throw new AssertionFailure(
        `${id}: expected exit code ${expectedExit}, got ${res.exitCode}`,
        { record, stdout: res.stdout.slice(0, 600), stderr: res.stderr.slice(0, 600) },
      );
    }
    if (expectedStatus !== undefined && json?.status !== expectedStatus) {
      throw new AssertionFailure(`${id}: expected JSON status "${expectedStatus}", got "${json?.status}"`, record);
    }
    if (expectedCommand !== undefined && json?.command !== expectedCommand) {
      throw new AssertionFailure(`${id}: expected JSON command "${expectedCommand}", got "${json?.command}"`, record);
    }
    return { res, json };
  };

  let cleanupResult = null;
  try {
    const gitInit = runCmd('git', ['init', '-q'], { cwd: sandbox.project, env: sandbox.env });
    if (gitInit.exitCode !== 0) {
      throw new BlockedError(`git init failed in sandbox: ${gitInit.stderr}`);
    }

    // W01: Stage formally built plugins-dist as isolated local source and configure generic target
    const stagedCatalogDir = path.join(sandbox.root, 'staged-catalog');
    fs.cpSync(officialDistDir, stagedCatalogDir, { recursive: true });
    writeJson(path.join(stagedCatalogDir, '.aw-generated.json'), {
      schemaVersion: 1,
      kind: 'catalog',
      workspaceIdentity: `aw-verify-wf:${crypto.createHash('sha256').update(stagedCatalogDir).digest('hex')}`,
      sourceIdentity: `sha256:${crypto.createHash('sha256').update(`source:${stagedCatalogDir}`).digest('hex')}`,
    });

    execAw('W01a-source-add-staged', [
      'source', 'add', 'staged', '--path', stagedCatalogDir, '--no-auto-check', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });
    execAw('W01b-source-sync-staged', [
      'source', 'sync', 'staged', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });
    execAw('W01c-target-set-generic', [
      'target', 'set', 'generic', '--context', 'user', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.set' });

    const wfGuide = execAw('W01d-plugin-guide', [
      'plugin', 'guide', selector, '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.guide' });
    if (wfGuide.json.data?.pluginId !== selector) {
      throw new AssertionFailure('W01d plugin guide did not return staged/web-feedback', wfGuide.json.data);
    }

    // W02: Install staged/web-feedback on --target generic and verify SKILL.md expansion + shared command package
    const wfInstall = execAw('W02a-install-generic', [
      'plugin', 'install', selector, '--scope', 'user', '--context', 'user', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    if (!wfInstall.json.data?.commandResults?.some((c) => c.selector === selector && c.state === 'completed')) {
      throw new AssertionFailure('W02a install did not publish completed commandResults for staged/web-feedback', wfInstall.json.data);
    }
    const wfSkillPath = path.join(sandbox.env.HOME, '.agents', 'skills', 'web-feedback', 'SKILL.md');
    const wfSkillBody = fs.readFileSync(wfSkillPath, 'utf8');
    if (!wfSkillBody.includes(`aw command run ${selector} --`) || wfSkillBody.includes('{{aw.command}}')) {
      throw new AssertionFailure('W02a installed web-feedback SKILL.md did not expand {{aw.command}}', { wfSkillPath });
    }
    if (fs.existsSync(path.join(sandbox.env.AW_HOME, 'platforms', 'generic', 'permission-ownership'))) {
      throw new AssertionFailure('W02a generic install must skip structured permission projection');
    }
    const wfStatus = execAw('W02b-status-user', [
      'plugin', 'status', selector, '--context', 'user', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.status' });
    if (wfStatus.json.data?.allSatisfied !== true) {
      throw new AssertionFailure('W02b plugin status did not confirm allSatisfied=true', wfStatus.json.data);
    }

    // W03: --help --json & overlay-path through real aw command run
    const wfHelp = execAw('W03a-pack-help-json', [
      'command', 'run', selector, '--', 'pack', '--help', '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    if (wfHelp.json?.ok !== true || wfHelp.json?.topic !== 'pack') {
      throw new AssertionFailure('W03a pack --help --json did not return expected help contract', wfHelp.json);
    }
    const wfOverlay = execAw('W03b-overlay-path', [
      'command', 'run', selector, '--', 'overlay-path', '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    const packagesRoot = path.join(sandbox.env.AW_HOME, 'commands', 'packages');
    if (wfOverlay.json?.ok !== true || typeof wfOverlay.json?.path !== 'string'
      || !wfOverlay.json.path.startsWith(packagesRoot) || !fs.existsSync(wfOverlay.json.path)) {
      throw new AssertionFailure('W03b overlay-path did not resolve to installed managed command package asset', wfOverlay.json);
    }

    // W04: pack (standalone, multi-candidate compare shell, and unclosed HTML negative guard)
    const fixturesDir = path.join(sandbox.root, 'html-fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const pageA = path.join(fixturesDir, 'a.html');
    const pageB = path.join(fixturesDir, 'b.html');
    const badHtml = path.join(fixturesDir, 'bad.html');
    fs.writeFileSync(pageA, '<!doctype html><html><body><h1>Variant A</h1></body></html>\n', 'utf8');
    fs.writeFileSync(pageB, '<!doctype html><html><body><h1>Variant B</h1></body></html>\n', 'utf8');
    fs.writeFileSync(badHtml, '<!doctype html><html><body><script>const unclosed = 1;', 'utf8');

    const standaloneOut = path.join(fixturesDir, 'standalone.html');
    const compareOut = path.join(fixturesDir, 'compare.html');
    const badOut = path.join(fixturesDir, 'bad-out.html');

    const packSingle = execAw('W04a-pack-standalone', [
      'command', 'run', selector, '--', 'pack', '--input', pageA, '--title', 'Single Page', '--out', standaloneOut, '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    if (packSingle.json?.ok !== true || packSingle.json?.mode !== 'standalone'
      || !Array.isArray(packSingle.json?.candidates) || packSingle.json.candidates.length !== 0
      || !fs.existsSync(standaloneOut)) {
      throw new AssertionFailure('W04a pack standalone did not produce expected standalone HTML', packSingle.json);
    }

    const packCompare = execAw('W04b-pack-compare', [
      'command', 'run', selector, '--', 'pack',
      '--candidate', `A:方案A=${pageA}`,
      '--candidate', `B:方案B=${pageB}`,
      '--selection-mode', 'multi',
      '--revision', 'r1',
      '--out', compareOut,
      '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    if (packCompare.json?.ok !== true || packCompare.json?.mode !== 'compare'
      || JSON.stringify(packCompare.json?.candidates) !== JSON.stringify(['A', 'B'])
      || !fs.existsSync(compareOut)) {
      throw new AssertionFailure('W04b pack compare did not produce expected two-candidate compare HTML', packCompare.json);
    }

    const packBad = execAw('W04c-pack-invalid-html-neg', [
      'command', 'run', selector, '--', 'pack', '--input', badHtml, '--out', badOut, '--json',
    ], { expectedExit: 1, parseAwEnvelope: false });
    if (packBad.json?.ok !== false || packBad.json?.code !== 'invalidHtmlInput' || fs.existsSync(badOut)) {
      throw new AssertionFailure('W04c unclosed HTML input must fail with invalidHtmlInput and zero output', { json: packBad.json, badOutExists: fs.existsSync(badOut) });
    }

    // W04d-W04e: pack --choices (multi-candidate with whenCandidate/candidateId + standalone invalidChoices negative guard)
    const compareChoicesOut = path.join(fixturesDir, 'compare-choices.html');
    const choicesPath = path.join(fixturesDir, 'choices.json');
    const compareChoices = [
      {
        id: 'filter-style',
        label: '筛选区交互',
        mode: 'single',
        options: [
          { id: 'popover', label: '顶部弹层', candidateId: 'A' },
          { id: 'drawer', label: '右侧抽屉', candidateId: 'B' },
        ],
      },
      {
        id: 'a-density',
        label: '方案 A 列表密度',
        mode: 'single',
        whenCandidate: 'A',
        options: [
          { id: 'compact', label: '紧凑' },
          { id: 'comfortable', label: '舒展' },
        ],
      },
    ];
    writeJson(choicesPath, compareChoices);
    const packChoices = execAw('W04d-pack-compare-choices', [
      'command', 'run', selector, '--', 'pack',
      '--candidate', `A:方案A=${pageA}`,
      '--candidate', `B:方案B=${pageB}`,
      '--selection-mode', 'multi',
      '--choices', choicesPath,
      '--revision', 'r1',
      '--out', compareChoicesOut,
      '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    const compareChoicesHtml = fs.existsSync(compareChoicesOut) ? fs.readFileSync(compareChoicesOut, 'utf8') : '';
    const compareChoicesBootMatch = /<script>window\.__WF_BOOTSTRAP__ = ([^\n]+);/.exec(compareChoicesHtml);
    const compareChoicesBoot = compareChoicesBootMatch ? JSON.parse(compareChoicesBootMatch[1]) : null;
    if (packChoices.json?.ok !== true || packChoices.json?.mode !== 'compare'
      || packChoices.json?.choiceCount !== 2
      || !Array.isArray(compareChoicesBoot?.choices)
      || compareChoicesBoot.choices.length !== 2
      || compareChoicesBoot.choices[1]?.whenCandidate !== 'A') {
      throw new AssertionFailure('W04d pack --choices did not emit expected choiceCount=2 and bootstrap choices', {
        json: packChoices.json,
        bootstrapChoices: compareChoicesBoot?.choices ?? null,
      });
    }

    const badChoicesPath = path.join(fixturesDir, 'bad-choices.json');
    const badChoicesOut = path.join(fixturesDir, 'bad-choices-out.html');
    writeJson(badChoicesPath, [
      { id: 'bad-dim', label: '单页误用条件', whenCandidate: 'A', options: [{ id: 'o1', label: '一' }, { id: 'o2', label: '二' }] },
    ]);
    const packBadChoices = execAw('W04e-pack-invalid-choices-neg', [
      'command', 'run', selector, '--', 'pack',
      '--input', pageA,
      '--choices', badChoicesPath,
      '--out', badChoicesOut,
      '--json',
    ], { expectedExit: 2, parseAwEnvelope: false });
    if (packBadChoices.json?.ok !== false || packBadChoices.json?.code !== 'invalidChoices' || fs.existsSync(badChoicesOut)) {
      throw new AssertionFailure('W04e standalone pack with whenCandidate choices must fail with invalidChoices (exit 2) and zero output', {
        json: packBadChoices.json,
        outExists: fs.existsSync(badChoicesOut),
      });
    }

    // W04f1-W04f3: pack --choices candidateIds multi-candidate binding, single-element normalization, anchor validation & negative guards (c016f72c3)
    const multiChoicesPath = path.join(fixturesDir, 'choices-multi-anchor.json');
    const multiChoicesOut = path.join(fixturesDir, 'compare-choices-multi-anchor.html');
    writeJson(multiChoicesPath, [
      {
        id: 'layout-density',
        label: '布局密度',
        mode: 'single',
        options: [
          { id: 'two-col', label: '两栏信息密度', candidateIds: ['A', 'B'], anchor: '#details' },
          { id: 'single-norm', label: '顶部弹层', candidateIds: ['A'], anchor: 'hero-sec' },
        ],
      },
    ]);
    const packMultiChoices = execAw('W04f1-pack-choices-candidateIds-anchor', [
      'command', 'run', selector, '--', 'pack',
      '--candidate', `A:方案A=${pageA}`,
      '--candidate', `B:方案B=${pageB}`,
      '--selection-mode', 'multi',
      '--choices', multiChoicesPath,
      '--out', multiChoicesOut,
      '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    const multiChoicesHtml = fs.existsSync(multiChoicesOut) ? fs.readFileSync(multiChoicesOut, 'utf8') : '';
    const multiChoicesBootMatch = /<script>window\.__WF_BOOTSTRAP__ = ([^\n]+);/.exec(multiChoicesHtml);
    const multiChoicesBoot = multiChoicesBootMatch ? JSON.parse(multiChoicesBootMatch[1]) : null;
    const multiOpt0 = multiChoicesBoot?.choices?.[0]?.options?.[0];
    const multiOpt1 = multiChoicesBoot?.choices?.[0]?.options?.[1];
    if (packMultiChoices.json?.ok !== true
      || packMultiChoices.json?.choiceCount !== 1
      || JSON.stringify(multiOpt0?.candidateIds) !== JSON.stringify(['A', 'B'])
      || multiOpt0?.candidateId !== null
      || multiOpt0?.anchor !== '#details'
      || multiOpt1?.candidateId !== 'A'
      || 'candidateIds' in (multiOpt1 ?? {})
      || multiOpt1?.anchor !== 'hero-sec') {
      throw new AssertionFailure('W04f1 pack --choices candidateIds multi-binding / single-element normalization / anchor mismatch', {
        json: packMultiChoices.json,
        options: multiChoicesBoot?.choices?.[0]?.options ?? null,
      });
    }

    const mutexChoicesPath = path.join(fixturesDir, 'bad-choices-mutex.json');
    const mutexChoicesOut = path.join(fixturesDir, 'bad-choices-mutex.html');
    writeJson(mutexChoicesPath, [
      {
        id: 'mutex-dim',
        label: '互斥测试',
        options: [
          { id: 'bad', label: '冲突项', candidateId: 'A', candidateIds: ['A', 'B'] },
          { id: 'ok', label: '正常项', candidateId: 'B' },
        ],
      },
    ]);
    const packMutexChoices = execAw('W04f2-pack-choices-mutex-neg', [
      'command', 'run', selector, '--', 'pack',
      '--candidate', `A:方案A=${pageA}`,
      '--candidate', `B:方案B=${pageB}`,
      '--choices', mutexChoicesPath,
      '--out', mutexChoicesOut,
      '--json',
    ], { expectedExit: 2, parseAwEnvelope: false });
    if (packMutexChoices.json?.ok !== false || packMutexChoices.json?.code !== 'invalidChoices' || fs.existsSync(mutexChoicesOut)) {
      throw new AssertionFailure('W04f2 pack --choices specifying both candidateId and candidateIds must fail with invalidChoices (exit 2) and zero output', {
        json: packMutexChoices.json,
        outExists: fs.existsSync(mutexChoicesOut),
      });
    }

    const bareHashChoicesPath = path.join(fixturesDir, 'bad-choices-bare-hash.json');
    const bareHashChoicesOut = path.join(fixturesDir, 'bad-choices-bare-hash.html');
    writeJson(bareHashChoicesPath, [
      {
        id: 'anchor-dim',
        label: '裸井号锚点测试',
        options: [
          { id: 'bad', label: '空锚点', candidateId: 'A', anchor: '#' },
          { id: 'ok', label: '正常项', candidateId: 'B' },
        ],
      },
    ]);
    const packBareHash = execAw('W04f3-pack-choices-bare-hash-anchor-neg', [
      'command', 'run', selector, '--', 'pack',
      '--candidate', `A:方案A=${pageA}`,
      '--candidate', `B:方案B=${pageB}`,
      '--choices', bareHashChoicesPath,
      '--out', bareHashChoicesOut,
      '--json',
    ], { expectedExit: 2, parseAwEnvelope: false });
    if (packBareHash.json?.ok !== false || packBareHash.json?.code !== 'invalidChoices' || fs.existsSync(bareHashChoicesOut)) {
      throw new AssertionFailure('W04f3 pack --choices with bare "#" anchor must fail with invalidChoices (exit 2) and zero output', {
        json: packBareHash.json,
        outExists: fs.existsSync(bareHashChoicesOut),
      });
    }

    // W05: Chrome MV3 extension export + foreign preservation + unowned conflict fail-closed
    const extDir = path.join(sandbox.root, 'mv3-ext');
    const extExport = execAw('W05a-extension-export', [
      'command', 'run', selector, '--', 'extension', 'export', '--out', extDir, '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    const expectedExtFiles = ['background.js', 'manifest.json', 'overlay.js', 'popup.html', 'popup.js'];
    if (extExport.json?.ok !== true
      || !expectedExtFiles.every((f) => fs.existsSync(path.join(extDir, f)))
      || !fs.existsSync(path.join(extDir, '.wf-extension-meta.json'))) {
      throw new AssertionFailure('W05a extension export did not write complete MV3 assets and ownership marker', extExport.json);
    }
    const extForeign = path.join(extDir, 'user-note.txt');
    fs.writeFileSync(extForeign, 'keep-foreign-extension-note\n', 'utf8');
    execAw('W05b-extension-export-refresh', [
      'command', 'run', selector, '--', 'extension', 'export', '--out', extDir, '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    if (!fs.existsSync(extForeign) || fs.readFileSync(extForeign, 'utf8') !== 'keep-foreign-extension-note\n') {
      throw new AssertionFailure('W05b extension export refresh did not preserve foreign file');
    }
    const conflictExtDir = path.join(sandbox.root, 'mv3-ext-conflict');
    fs.mkdirSync(conflictExtDir, { recursive: true });
    fs.writeFileSync(path.join(conflictExtDir, 'manifest.json'), '{"foreign":true}\n', 'utf8');
    const extConflict = execAw('W05c-extension-export-conflict-neg', [
      'command', 'run', selector, '--', 'extension', 'export', '--out', conflictExtDir, '--json',
    ], { expectedExit: 1, parseAwEnvelope: false });
    if (extConflict.json?.ok !== false || extConflict.json?.code !== 'extensionOutputConflict'
      || fs.readFileSync(path.join(conflictExtDir, 'manifest.json'), 'utf8') !== '{"foreign":true}\n') {
      throw new AssertionFailure('W05c unowned extension collision must fail with extensionOutputConflict and preserve foreign file', extConflict.json);
    }

    // W06: Loopback receiver start, double-start block, status, extend, HTTP POST /batches + idempotency + cross-origin 403, and stop (preserving batches)
    const recvStart = execAw('W06a-receiver-start', [
      'command', 'run', selector, '--', 'receiver', 'start', '--out', fbDir, '--ttl-minutes', '10', '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    if (recvStart.json?.ok !== true || !/^http:\/\/127\.0\.0\.1:\d+$/.test(recvStart.json?.endpoint ?? '')
      || typeof recvStart.json?.pairCode !== 'string' || !recvStart.json.pairCode.includes('#')) {
      throw new AssertionFailure('W06a receiver start did not return loopback endpoint and pairCode', recvStart.json);
    }
    receiverStarted = true;
    const endpoint = recvStart.json.endpoint;
    const token = recvStart.json.pairCode.split('#')[1];
    const initialExpiresAt = recvStart.json.expiresAt;

    const recvDouble = execAw('W06b-receiver-double-start-neg', [
      'command', 'run', selector, '--', 'receiver', 'start', '--out', fbDir, '--json',
    ], { expectedExit: 1, parseAwEnvelope: false });
    if (recvDouble.json?.ok !== false || recvDouble.json?.code !== 'receiverAlreadyRunning') {
      throw new AssertionFailure('W06b second receiver start on same outDir must fail with receiverAlreadyRunning', recvDouble.json);
    }

    const recvStatus = execAw('W06c-receiver-status', [
      'command', 'run', selector, '--', 'receiver', 'status', '--out', fbDir, '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    if (recvStatus.json?.ok !== true || recvStatus.json?.state !== 'running'
      || recvStatus.json?.batchCount !== 0 || recvStatus.json?.expiresAt !== initialExpiresAt) {
      throw new AssertionFailure('W06c receiver status must report running, batchCount=0, and leave expiresAt unchanged', recvStatus.json);
    }

    const recvExtend = execAw('W06d-receiver-extend', [
      'command', 'run', selector, '--', 'receiver', 'extend', '--out', fbDir, '--minutes', '15', '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    if (recvExtend.json?.ok !== true || !(Date.parse(recvExtend.json.expiresAt) > Date.parse(initialExpiresAt))) {
      throw new AssertionFailure('W06d receiver extend did not advance expiresAt', { initialExpiresAt, extend: recvExtend.json });
    }

    // Real loopback HTTP verification: cross-origin 403 + valid POST /batches with tiny PNG + idempotent replay
    const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const batch1Key = crypto.randomUUID();
    const batch1Payload = {
      schemaVersion: 1,
      idempotencyKey: batch1Key,
      source: 'compare-shell',
      title: 'Verify Compare',
      revision: 'r1',
      candidates: [{ id: 'A', label: '方案A' }, { id: 'B', label: '方案B' }],
      preference: { status: 'preferred', mode: 'single', candidateIds: ['A'] },
      annotations: [{
        id: 'ann-1',
        createdAt: new Date().toISOString(),
        pagePath: '/demo?secret=drop#section?token=drop',
        candidateId: 'A',
        viewport: { w: 1280, h: 720 },
        target: { kind: 'page', precision: 'page' },
        comment: 'Adjust header spacing',
        attachments: [{
          clientId: 'att-1',
          filename: 'shot.png',
          mime: 'image/png',
          dataBase64: tinyPngBase64,
        }],
      }],
      summaryNote: 'Feedback only note',
      verdictSemantics: 'feedback-only',
    };

    const crossOriginResp = await fetch(`${endpoint}/batches`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify(batch1Payload),
    });
    const crossOriginBody = await crossOriginResp.json();
    steps.push({ id: 'W06e1-http-cross-origin-403', exitCode: crossOriginResp.status, status: crossOriginBody?.code ?? null });
    if (crossOriginResp.status !== 403 || crossOriginBody?.code !== 'invalidOrigin') {
      throw new AssertionFailure('W06e1 loopback receiver must reject cross-origin http(s) POST with 403 invalidOrigin', { status: crossOriginResp.status, body: crossOriginBody });
    }

    const post1Resp = await fetch(`${endpoint}/batches`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Origin: 'null',
      },
      body: JSON.stringify(batch1Payload),
    });
    const post1Body = await post1Resp.json();
    steps.push({ id: 'W06e2-http-post-batch1', exitCode: post1Resp.status, status: post1Body?.batchId ?? null });
    if (post1Resp.status !== 201 || post1Body?.ok !== true || post1Body?.batchId !== 'batch-001'
      || post1Body?.deduplicated !== false || post1Body?.attachmentCount !== 1) {
      throw new AssertionFailure('W06e2 POST /batches did not commit batch-001 with 1 attachment', { status: post1Resp.status, body: post1Body });
    }

    const post1ReplayResp = await fetch(`${endpoint}/batches`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Origin: 'null',
      },
      body: JSON.stringify(batch1Payload),
    });
    const post1ReplayBody = await post1ReplayResp.json();
    steps.push({ id: 'W06e3-http-post-batch1-dedup', exitCode: post1ReplayResp.status, status: String(post1ReplayBody?.deduplicated) });
    if (post1ReplayResp.status !== 200 || post1ReplayBody?.batchId !== 'batch-001' || post1ReplayBody?.deduplicated !== true) {
      throw new AssertionFailure('W06e3 duplicate POST /batches did not deduplicate to batch-001', { status: post1ReplayResp.status, body: post1ReplayBody });
    }

    const batch1JsonPath = path.join(fbDir, 'batches', 'batch-001.json');
    const batch1MdPath = path.join(fbDir, 'batches', 'batch-001.md');
    const batch1Disk = JSON.parse(fs.readFileSync(batch1JsonPath, 'utf8'));
    const batch1Md = fs.readFileSync(batch1MdPath, 'utf8');
    const attRelPath = batch1Disk.annotations?.[0]?.attachments?.[0]?.relPath;
    if (batch1Disk.verdictSemantics !== 'feedback-only'
      || JSON.stringify(batch1Disk).includes(tinyPngBase64)
      || batch1Md.includes(tinyPngBase64)
      || !attRelPath || !fs.existsSync(path.join(fbDir, attRelPath))
      || batch1Disk.annotations?.[0]?.pagePath !== '/demo'
      || fs.existsSync(path.join(fbDir, 'verdict.md'))) {
      throw new AssertionFailure('W06e2 persisted batch-001 violated feedback-only, base64-free, attachment, or URL redaction invariants', {
        batch1Disk,
        verdictExists: fs.existsSync(path.join(fbDir, 'verdict.md')),
      });
    }
    const batch1JsonDigest = sha256File(batch1JsonPath);

    const recvStop = execAw('W06f1-receiver-stop', [
      'command', 'run', selector, '--', 'receiver', 'stop', '--out', fbDir, '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    receiverStarted = false;
    if (recvStop.json?.ok !== true || recvStop.json?.state !== 'stopped' || recvStop.json?.batchCount !== 1) {
      throw new AssertionFailure('W06f1 receiver stop did not confirm stopped state with batchCount=1', recvStop.json);
    }
    const sessionAfterStop = JSON.parse(fs.readFileSync(path.join(fbDir, 'session.json'), 'utf8'));
    if (sessionAfterStop.state !== 'stopped' || 'token' in sessionAfterStop
      || sha256File(batch1JsonPath) !== batch1JsonDigest) {
      throw new AssertionFailure('W06f1 stop did not clear session token or preserve batch-001 byte-for-byte', sessionAfterStop);
    }
    const recvStopIdempotent = execAw('W06f2-receiver-stop-idempotent', [
      'command', 'run', selector, '--', 'receiver', 'stop', '--out', fbDir, '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    if (recvStopIdempotent.json?.ok !== true || recvStopIdempotent.json?.state !== 'stopped') {
      throw new AssertionFailure('W06f2 second receiver stop must remain idempotent', recvStopIdempotent.json);
    }

    // W07: ingest --stdin, --file deduplication, and idempotencyConflict negative guard
    const batch2Key = crypto.randomUUID();
    const batch2Payload = {
      schemaVersion: 1,
      idempotencyKey: batch2Key,
      source: 'agent-browser',
      title: 'Ingest Test',
      revision: null,
      candidates: null,
      preference: null,
      annotations: [{
        id: 'ann-2',
        createdAt: new Date().toISOString(),
        pagePath: '/settings?foo=bar#tab-general',
        candidateId: null,
        viewport: { w: 1440, h: 900 },
        target: { kind: 'area', precision: 'area', rect: { x: 10, y: 20, w: 120, h: 60 }, scroll: { x: 0, y: 0 } },
        comment: 'Check area alignment',
        attachments: [],
      }],
      summaryNote: null,
      verdictSemantics: 'feedback-only',
    };
    const ingestStdin = execAw('W07a-ingest-stdin', [
      'command', 'run', selector, '--', 'ingest', '--out', fbDir, '--stdin', '--json',
    ], { input: JSON.stringify(batch2Payload), expectedExit: 0, parseAwEnvelope: false });
    if (ingestStdin.json?.ok !== true || ingestStdin.json?.batchId !== 'batch-002' || ingestStdin.json?.deduplicated !== false) {
      throw new AssertionFailure('W07a ingest --stdin did not persist batch-002', ingestStdin.json);
    }
    const batch2Disk = JSON.parse(fs.readFileSync(path.join(fbDir, 'batches', 'batch-002.json'), 'utf8'));
    if (batch2Disk.verdictSemantics !== 'feedback-only' || batch2Disk.annotations?.[0]?.pagePath !== '/settings#tab-general') {
      throw new AssertionFailure('W07a persisted batch-002 failed pagePath redaction or verdictSemantics check', batch2Disk);
    }
    const batch2FilePath = path.join(sandbox.root, 'batch2-replay.json');
    fs.writeFileSync(batch2FilePath, JSON.stringify(batch2Payload), 'utf8');
    const ingestFileDedup = execAw('W07b-ingest-file-dedup', [
      'command', 'run', selector, '--', 'ingest', '--out', fbDir, '--file', batch2FilePath, '--json',
    ], { expectedExit: 0, parseAwEnvelope: false });
    if (ingestFileDedup.json?.ok !== true || ingestFileDedup.json?.batchId !== 'batch-002' || ingestFileDedup.json?.deduplicated !== true) {
      throw new AssertionFailure('W07b ingest --file did not deduplicate identical idempotencyKey', ingestFileDedup.json);
    }
    const mutatedBatch2 = { ...batch2Payload, summaryNote: 'mutated-conflict-note' };
    const ingestConflict = execAw('W07c-ingest-idempotency-conflict-neg', [
      'command', 'run', selector, '--', 'ingest', '--out', fbDir, '--stdin', '--json',
    ], { input: JSON.stringify(mutatedBatch2), expectedExit: 1, parseAwEnvelope: false });
    if (ingestConflict.json?.ok !== false || ingestConflict.json?.code !== 'idempotencyConflict') {
      throw new AssertionFailure('W07c same idempotencyKey with mutated payload must fail with idempotencyConflict', ingestConflict.json);
    }

    // W07d-W07i: Local hosted auto-pair preview (--serve) & read-only async wait (receiver wait)
    const activeWaitChildren = new Set();
    const spawnAwAsync = (id, args, { timeoutMs = 20_000 } = {}) => {
      const startedAt = Date.now();
      const child = spawn(process.execPath, [ctx.cliEntry, ...args], {
        cwd: sandbox.project,
        env: sandbox.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      activeWaitChildren.add(child);
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const done = new Promise((resolveDone, rejectDone) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          activeWaitChildren.delete(child);
          rejectDone(new AssertionFailure(`${id}: async wait command timed out after ${timeoutMs}ms`, {
            stdout: stdout.slice(0, 500),
            stderr: stderr.slice(0, 500),
          }));
        }, timeoutMs);
        child.once('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          activeWaitChildren.delete(child);
          rejectDone(err);
        });
        child.once('close', (code, signal) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          activeWaitChildren.delete(child);
          fs.writeFileSync(path.join(evidenceSubdir, `${id}.stdout.log`), stdout, 'utf8');
          fs.writeFileSync(path.join(evidenceSubdir, `${id}.stderr.log`), stderr, 'utf8');
          let json = null;
          if (stdout.trim()) {
            try { json = JSON.parse(stdout); } catch { /* validated by caller */ }
          }
          steps.push({ id, args, exitCode: code, signal, durationMs: Date.now() - startedAt, status: json?.status ?? null });
          resolveDone({ exitCode: code, signal, stdout, stderr, json });
        });
      });
      return { child, done };
    };

    try {
      const openNoServe = execAw('W07d1-receiver-open-without-serve-neg', [
        'command', 'run', selector, '--', 'receiver', 'start', '--out', fbDir, '--open', '--json',
      ], { expectedExit: 2, parseAwEnvelope: false });
      if (openNoServe.json?.ok !== false || openNoServe.json?.code !== 'invalidArguments') {
        throw new AssertionFailure('W07d1 receiver start --open without --serve must exit 2 with invalidArguments', openNoServe.json);
      }
      const serveUnpacked = execAw('W07d2-receiver-serve-unpacked-neg', [
        'command', 'run', selector, '--', 'receiver', 'start', '--out', fbDir, '--serve', pageA, '--json',
      ], { expectedExit: 2, parseAwEnvelope: false });
      if (serveUnpacked.json?.ok !== false || serveUnpacked.json?.code !== 'invalidServeInput') {
        throw new AssertionFailure('W07d2 receiver start --serve with raw unpacked HTML must exit 2 with invalidServeInput', serveUnpacked.json);
      }

      const compareOutDigest = sha256File(compareChoicesOut);
      const recvServeStart = execAw('W07e1-receiver-start-serve', [
        'command', 'run', selector, '--', 'receiver', 'start', '--out', fbDir, '--serve', compareChoicesOut, '--ttl-minutes', '10', '--json',
      ], { expectedExit: 0, parseAwEnvelope: false });
      receiverStarted = true;
      const serveEndpoint = recvServeStart.json?.endpoint;
      const previewUrl = recvServeStart.json?.previewUrl;
      const serveSessionToken = recvServeStart.json?.pairCode?.split('#')[1];
      if (recvServeStart.json?.ok !== true
        || recvServeStart.json?.opened !== false
        || !/^http:\/\/127\.0\.0\.1:\d+$/.test(serveEndpoint ?? '')
        || !/^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{64}\/$/.test(previewUrl ?? '')
        || recvServeStart.json?.cursor !== 'v1:1-2'
        || recvServeStart.json?.batchCount !== 2
        || recvServeStart.json?.servedFile !== fs.realpathSync(compareChoicesOut)
        || sha256File(compareChoicesOut) !== compareOutDigest
        || fs.readFileSync(compareChoicesOut, 'utf8').includes('<script data-wf-auto-pair="1">window.__WF_AUTO_PAIR__ = ')) {
        throw new AssertionFailure('W07e1 receiver start --serve violated previewUrl/cursor/servedFile or source-purity invariants', recvServeStart.json);
      }

      const recvServeStatus = execAw('W07e2-receiver-status-serve', [
        'command', 'run', selector, '--', 'receiver', 'status', '--out', fbDir, '--json',
      ], { expectedExit: 0, parseAwEnvelope: false });
      if (recvServeStatus.json?.ok !== true || recvServeStatus.json?.state !== 'running'
        || recvServeStatus.json?.cursor !== 'v1:1-2'
        || recvServeStatus.json?.servedFile !== fs.realpathSync(compareChoicesOut)) {
        throw new AssertionFailure('W07e2 receiver status did not reflect servedFile and cursor v1:1-2', recvServeStatus.json);
      }

      const crossSitePreviewResp = await fetch(previewUrl, {
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      });
      const crossSitePreviewBody = await crossSitePreviewResp.json();
      steps.push({ id: 'W07f1-http-serve-cross-site-403', exitCode: crossSitePreviewResp.status, status: crossSitePreviewBody?.code ?? null });
      if (crossSitePreviewResp.status !== 403 || crossSitePreviewBody?.code !== 'invalidOrigin') {
        throw new AssertionFailure('W07f1 GET /s/<token>/ with Sec-Fetch-Site: cross-site must return 403 invalidOrigin', {
          status: crossSitePreviewResp.status,
          body: crossSitePreviewBody,
        });
      }

      const badLaunchResp = await fetch(`${serveEndpoint}/s/${'0'.repeat(64)}/`);
      const badLaunchBody = await badLaunchResp.json();
      steps.push({ id: 'W07f2-http-serve-bad-token-404', exitCode: badLaunchResp.status, status: badLaunchBody?.code ?? null });
      if (badLaunchResp.status !== 404 || badLaunchBody?.code !== 'notFound') {
        throw new AssertionFailure('W07f2 GET /s/<wrong-token>/ must return 404 notFound', {
          status: badLaunchResp.status,
          body: badLaunchBody,
        });
      }

      const previewResp = await fetch(previewUrl);
      const previewHtml = await previewResp.text();
      const autoPairMatch = /<script data-wf-auto-pair="1">window\.__WF_AUTO_PAIR__ = (\{.*?\});<\/script>/u.exec(previewHtml);
      const autoPair = autoPairMatch ? JSON.parse(autoPairMatch[1]) : null;
      steps.push({ id: 'W07f3-http-serve-preview-200', exitCode: previewResp.status, status: autoPair ? 'injected' : 'missing' });
      if (previewResp.status !== 200
        || !(previewResp.headers.get('content-type') ?? '').startsWith('text/html')
        || previewResp.headers.get('cache-control') !== 'no-store'
        || !autoPair
        || autoPair.endpoint !== serveEndpoint
        || !/^[0-9a-f]{64}$/.test(autoPair.token ?? '')
        || autoPair.token === serveSessionToken
        || sha256File(compareChoicesOut) !== compareOutDigest
        || fs.readFileSync(compareChoicesOut, 'utf8').includes(autoPair.token)) {
        throw new AssertionFailure('W07f3 GET previewUrl did not inject distinct submit-only auto-pair token while keeping source HTML untouched', {
          status: previewResp.status,
          contentType: previewResp.headers.get('content-type'),
          cacheControl: previewResp.headers.get('cache-control'),
          autoPairFound: Boolean(autoPair),
        });
      }

      const submitStopResp = await fetch(`${serveEndpoint}/stop`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${autoPair.token}`,
          Origin: serveEndpoint,
        },
      });
      const submitStopBody = await submitStopResp.json();
      steps.push({ id: 'W07f4-http-submit-token-cannot-stop-401', exitCode: submitStopResp.status, status: submitStopBody?.code ?? null });
      if (submitStopResp.status !== 401 || submitStopBody?.code !== 'unauthorized') {
        throw new AssertionFailure('W07f4 submit-only auto-pair token must be rejected by POST /stop with 401 unauthorized', {
          status: submitStopResp.status,
          body: submitStopBody,
        });
      }

      const waitTimeout0 = execAw('W07g1-receiver-wait-timeout-zero', [
        'command', 'run', selector, '--', 'receiver', 'wait', '--out', fbDir, '--cursor', 'v1:1-2', '--timeout-ms', '0', '--json',
      ], { expectedExit: 0, parseAwEnvelope: false });
      if (waitTimeout0.json?.ok !== true || waitTimeout0.json?.status !== 'timeout'
        || waitTimeout0.json?.state !== 'running'
        || waitTimeout0.json?.batchCount !== 2 || waitTimeout0.json?.cursor !== 'v1:1-2') {
        throw new AssertionFailure('W07g1 receiver wait --timeout-ms 0 did not return non-destructive timeout with cursor v1:1-2', waitTimeout0.json);
      }

      const waitBadCursor = execAw('W07g2-receiver-wait-bad-cursor-neg', [
        'command', 'run', selector, '--', 'receiver', 'wait', '--out', fbDir, '--cursor', 'invalid-cursor', '--timeout-ms', '0', '--json',
      ], { expectedExit: 2, parseAwEnvelope: false });
      if (waitBadCursor.json?.ok !== false || waitBadCursor.json?.code !== 'invalidArguments') {
        throw new AssertionFailure('W07g2 receiver wait with invalid cursor must exit 2 with invalidArguments', waitBadCursor.json);
      }

      const waitBatchTask = spawnAwAsync('W07h-receiver-wait-live-batch-wakeup', [
        'command', 'run', selector, '--', 'receiver', 'wait', '--out', fbDir, '--cursor', 'v1:1-2', '--timeout-ms', '15000', '--json',
      ]);
      await new Promise((resolve) => setTimeout(resolve, 350));
      const v2SourceEl = {
        kind: 'element',
        precision: 'element',
        tag: 'button',
        role: 'button',
        text: '保存',
        containerLabel: '工具栏',
        sourceRef: null,
        stableId: 'save-btn',
        selectorHint: '#save-btn',
        rect: { x: 10, y: 20, w: 80, h: 32 },
        point: { x: 50, y: 36 },
        depthAdjusted: 0,
      };
      const v2DestEl = {
        kind: 'element',
        precision: 'element',
        tag: 'button',
        role: 'button',
        text: '筛选',
        containerLabel: '工具栏',
        sourceRef: null,
        stableId: 'filter-btn',
        selectorHint: '#filter-btn',
        rect: { x: 120, y: 20, w: 80, h: 32 },
        point: { x: 160, y: 36 },
        depthAdjusted: 0,
      };
      const batch3Payload = {
        schemaVersion: 2,
        idempotencyKey: crypto.randomUUID(),
        source: 'compare-shell',
        title: 'Hosted Preview Wakeup V2',
        revision: 'r1',
        candidates: [{ id: 'A', label: '方案A' }, { id: 'B', label: '方案B' }],
        preference: { status: 'preferred', mode: 'single', candidateIds: ['A'] },
        choices: [
          {
            id: 'filter-style',
            label: '筛选区交互',
            mode: 'single',
            whenCandidate: null,
            options: [
              { id: 'popover', label: '顶部弹层', candidateId: 'A' },
              { id: 'drawer', label: '右侧抽屉', candidateId: 'B' },
            ],
          },
          {
            id: 'a-density',
            label: '方案 A 列表密度',
            mode: 'single',
            whenCandidate: 'A',
            options: [
              { id: 'compact', label: '紧凑', candidateId: null },
              { id: 'comfortable', label: '舒展', candidateId: null },
            ],
          },
          {
            id: 'layout-density',
            label: '布局密度',
            mode: 'single',
            whenCandidate: null,
            options: [
              { id: 'two-col', label: '两栏信息密度', candidateId: null, candidateIds: ['A', 'B'], anchor: '#details' },
              { id: 'one-col', label: '方案 A 单栏', candidateId: 'A', anchor: '#single' },
            ],
          },
        ],
        choiceAnswers: [
          { dimensionId: 'filter-style', status: 'preferred', mode: 'single', optionIds: ['popover'] },
          { dimensionId: 'a-density', status: 'preferred', mode: 'single', optionIds: ['compact'] },
          { dimensionId: 'layout-density', status: 'preferred', mode: 'single', optionIds: ['two-col'] },
        ],
        annotations: [
          {
            id: 'ann-3-style',
            createdAt: new Date().toISOString(),
            pagePath: '/preview-hosted',
            candidateId: 'A',
            viewport: { w: 1280, h: 720 },
            target: v2SourceEl,
            comment: '',
            attachments: [],
            styleTweaks: [{ property: 'padding', original: '8px 12px', value: '12px 16px' }],
            textOverride: { original: '保存', value: '确认保存' },
          },
          {
            id: 'ann-3-move',
            createdAt: new Date().toISOString(),
            pagePath: '/preview-hosted',
            candidateId: 'A',
            viewport: { w: 1280, h: 720 },
            target: {
              kind: 'move',
              precision: 'element-to-element',
              source: v2SourceEl,
              destination: v2DestEl,
              relation: 'before',
              delta: { dx: 110, dy: 0 },
            },
            comment: '',
            attachments: [],
          },
        ],
        summaryNote: 'Hosted preview v2 batch',
        verdictSemantics: 'feedback-only',
      };
      const post3Resp = await fetch(`${serveEndpoint}/batches`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${autoPair.token}`,
          Origin: serveEndpoint,
        },
        body: JSON.stringify(batch3Payload),
      });
      const post3Body = await post3Resp.json();
      steps.push({ id: 'W07h1-http-post-batch3-autopair', exitCode: post3Resp.status, status: post3Body?.batchId ?? null });
      if (post3Resp.status !== 201 || post3Body?.ok !== true || post3Body?.batchId !== 'batch-003'
        || post3Body?.annotationCount !== 2) {
        throw new AssertionFailure('W07h1 same-origin auto-pair POST /batches did not commit v2 batch-003', {
          status: post3Resp.status,
          body: post3Body,
        });
      }
      const waitBatchRes = await waitBatchTask.done;
      const batch3JsonPath = path.join(fbDir, 'batches', 'batch-003.json');
      const batch3MdPath = path.join(fbDir, 'batches', 'batch-003.md');
      if (waitBatchRes.exitCode !== 0 || waitBatchRes.json?.ok !== true
        || waitBatchRes.json?.status !== 'batch'
        || waitBatchRes.json?.batchCount !== 3
        || waitBatchRes.json?.cursor !== 'v1:1-3'
        || !Array.isArray(waitBatchRes.json?.batches)
        || waitBatchRes.json.batches.length !== 1
        || waitBatchRes.json.batches[0]?.batchId !== 'batch-003'
        || waitBatchRes.json.batches[0]?.choiceAnswerCount !== 3
        || waitBatchRes.json.batches[0]?.annotationCount !== 2
        || !fs.existsSync(batch3JsonPath)
        || !fs.existsSync(batch3MdPath)) {
        throw new AssertionFailure('W07h receiver wait did not wake cleanly with v2 batch-003, choiceAnswerCount=3, and cursor v1:1-3', waitBatchRes);
      }
      const batch3Disk = JSON.parse(fs.readFileSync(batch3JsonPath, 'utf8'));
      const batch3Md = fs.readFileSync(batch3MdPath, 'utf8');
      const layoutDimDisk = batch3Disk.choices?.find((d) => d.id === 'layout-density');
      const twoColOptDisk = layoutDimDisk?.options?.find((o) => o.id === 'two-col');
      if (batch3Disk.schemaVersion !== 2
        || batch3Disk.verdictSemantics !== 'feedback-only'
        || !Array.isArray(batch3Disk.choiceAnswers) || batch3Disk.choiceAnswers.length !== 3
        || JSON.stringify(twoColOptDisk?.candidateIds) !== JSON.stringify(['A', 'B'])
        || twoColOptDisk?.anchor !== '#details'
        || batch3Disk.annotations?.[0]?.styleTweaks?.[0]?.property !== 'padding'
        || batch3Disk.annotations?.[0]?.textOverride?.value !== '确认保存'
        || batch3Disk.annotations?.[1]?.target?.kind !== 'move'
        || batch3Disk.annotations?.[1]?.target?.precision !== 'element-to-element'
        || !batch3Md.includes('## 细项偏好')
        || !batch3Md.includes('筛选区交互：顶部弹层（方案 A）')
        || !batch3Md.includes('方案 A 列表密度：紧凑')
        || !batch3Md.includes('布局密度：两栏信息密度（方案 A / 方案 B）')
        || !batch3Md.includes('样式微调')
        || !batch3Md.includes('文案改字')
        || !batch3Md.includes('移动关系 放到前面')) {
        throw new AssertionFailure('W07h persisted v2 batch-003 JSON/Markdown violated schemaVersion 2 candidateIds/anchor/attribution-suffix/styleTweaks/textOverride/move invariants', {
          batch3Disk,
          batch3MdSnippet: batch3Md.slice(0, 1200),
        });
      }

      const waitStopTask = spawnAwAsync('W07i-receiver-wait-live-stop-wakeup', [
        'command', 'run', selector, '--', 'receiver', 'wait', '--out', fbDir, '--cursor', 'v1:1-3', '--timeout-ms', '15000', '--json',
      ]);
      await new Promise((resolve) => setTimeout(resolve, 350));
      const recvServeStop = execAw('W07i1-receiver-serve-stop', [
        'command', 'run', selector, '--', 'receiver', 'stop', '--out', fbDir, '--json',
      ], { expectedExit: 0, parseAwEnvelope: false });
      receiverStarted = false;
      const sessionAfterServeStop = JSON.parse(fs.readFileSync(path.join(fbDir, 'session.json'), 'utf8'));
      if (recvServeStop.json?.ok !== true || recvServeStop.json?.state !== 'stopped'
        || recvServeStop.json?.batchCount !== 3
        || sessionAfterServeStop.state !== 'stopped'
        || 'token' in sessionAfterServeStop
        || 'launchToken' in sessionAfterServeStop) {
        throw new AssertionFailure('W07i1 receiver stop after --serve did not clear both token and launchToken', {
          stop: recvServeStop.json,
          sessionAfterServeStop,
        });
      }
      const waitStopRes = await waitStopTask.done;
      if (waitStopRes.exitCode !== 0 || waitStopRes.json?.ok !== true
        || waitStopRes.json?.status !== 'stopped'
        || waitStopRes.json?.reason !== 'user-stop'
        || waitStopRes.json?.batchCount !== 3
        || waitStopRes.json?.cursor !== 'v1:1-3'
        || sha256File(batch1JsonPath) !== batch1JsonDigest) {
        throw new AssertionFailure('W07i receiver wait did not wake with stopped/user-stop while preserving existing batches', waitStopRes);
      }

      // W07j1-W07j3: schemaVersion 2 & unsupportedSchemaVersion fail-closed ingest guards
      const ingestUnsupportedSchema = execAw('W07j1-ingest-unsupported-schema-neg', [
        'command', 'run', selector, '--', 'ingest', '--out', fbDir, '--stdin', '--json',
      ], {
        input: JSON.stringify({ ...batch3Payload, schemaVersion: 3, idempotencyKey: crypto.randomUUID() }),
        expectedExit: 2,
        parseAwEnvelope: false,
      });
      if (ingestUnsupportedSchema.json?.ok !== false || ingestUnsupportedSchema.json?.code !== 'unsupportedSchemaVersion') {
        throw new AssertionFailure('W07j1 schemaVersion 3 must fail with unsupportedSchemaVersion (exit 2)', ingestUnsupportedSchema.json);
      }

      const ingestHiddenWhen = execAw('W07j2-ingest-v2-hidden-when-candidate-neg', [
        'command', 'run', selector, '--', 'ingest', '--out', fbDir, '--stdin', '--json',
      ], {
        input: JSON.stringify({
          ...batch3Payload,
          idempotencyKey: crypto.randomUUID(),
          preference: { status: 'preferred', mode: 'single', candidateIds: ['B'] },
        }),
        expectedExit: 2,
        parseAwEnvelope: false,
      });
      if (ingestHiddenWhen.json?.ok !== false || ingestHiddenWhen.json?.code !== 'invalidPayload') {
        throw new AssertionFailure('W07j2 hidden whenCandidate choiceAnswer must fail with invalidPayload (exit 2)', ingestHiddenWhen.json);
      }

      const ingestStyleMoveMutex = execAw('W07j3-ingest-v2-style-move-mutex-neg', [
        'command', 'run', selector, '--', 'ingest', '--out', fbDir, '--stdin', '--json',
      ], {
        input: JSON.stringify({
          ...batch3Payload,
          idempotencyKey: crypto.randomUUID(),
          annotations: [{
            ...batch3Payload.annotations[1],
            styleTweaks: [{ property: 'fontSize', original: '14px', value: '16px' }],
          }],
        }),
        expectedExit: 2,
        parseAwEnvelope: false,
      });
      if (ingestStyleMoveMutex.json?.ok !== false || ingestStyleMoveMutex.json?.code !== 'invalidPayload'
        || fs.existsSync(path.join(fbDir, 'batches', 'batch-004.json'))) {
        throw new AssertionFailure('W07j3 styleTweaks on move target must fail with invalidPayload (exit 2) and zero batch-004 output', {
          json: ingestStyleMoveMutex.json,
          batch4Exists: fs.existsSync(path.join(fbDir, 'batches', 'batch-004.json')),
        });
      }
    } finally {
      for (const child of activeWaitChildren) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
      activeWaitChildren.clear();
    }

    // W08: Portable offline export boundary (dev skill export --platform generic MUST fail closed with commandReferenceInvalid)
    const wfExportDir = path.join(sandbox.root, 'wf-portable-export');
    const wfExport = execAw('W08-dev-skill-export-rejected', [
      'dev', 'skill', 'export', selector, '--platform', 'generic', '--scope', 'user', '--out', wfExportDir, '--json',
    ], { expectedExit: 1, expectedStatus: 'failed', expectedCommand: 'dev.skill.export' });
    if (!wfExport.json.diagnostics.some((d) => d.code === 'commandReferenceInvalid')
      || fs.existsSync(wfExportDir)) {
      throw new AssertionFailure('W08 dev skill export --platform generic must fail closed with commandReferenceInvalid and zero output', {
        json: wfExport.json,
        exportDirExists: fs.existsSync(wfExportDir),
      });
    }

    // W09: Normal plugin remove cleans generic Skill while RETAINING shared command package; explicit command package remove cleans package
    execAw('W09a-plugin-remove-retains-pkg', [
      'plugin', 'remove', selector, '--scope', 'user', '--context', 'user', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.remove' });
    if (fs.existsSync(wfSkillPath)) {
      throw new AssertionFailure('W09a plugin remove did not delete user generic web-feedback SKILL.md');
    }
    const wfShowRetained = execAw('W09b-command-show-retained', [
      'command', 'show', selector, '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.show' });
    const wfPkgRoot = wfShowRetained.json.data?.commands?.[0]?.resourceRoot;
    if (wfShowRetained.json.data?.commands?.[0]?.availability !== 'ready' || !wfPkgRoot || !fs.existsSync(wfPkgRoot)) {
      throw new AssertionFailure('W09b host plugin remove unexpectedly deleted shared web-feedback command package', wfShowRetained.json.data);
    }
    execAw('W09c-command-package-remove', [
      'command', 'package', 'remove', selector, '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.package.remove' });
    const wfShowGone = execAw('W09d-command-show-not-found', [
      'command', 'show', selector, '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'command.show' });
    if (!wfShowGone.json.diagnostics.some((d) => d.code === 'commandNotFound')) {
      throw new AssertionFailure('W09d expected commandNotFound after command package remove', wfShowGone.json);
    }

    cleanupResult = cleanupIsolatedSandbox(sandbox, ctx.runId, ctx.opts.keepSandbox);
    const report = {
      status: 'pass',
      stepCount: steps.length,
      steps,
      loopbackReceiverStoppedCleanly: true,
      hostedPreviewAndAsyncWaitVerified: true,
      schemaV2ChoicesStyleMoveVerified: true,
      batchesPersistedAndPreservedOnStop: true,
      sandboxCleanup: cleanupResult,
    };
    writeJson(path.join(evidenceSubdir, 'web-feedback.json'), report);
    return report;
  } finally {
    if (receiverStarted) {
      runCmd(process.execPath, [
        ctx.cliEntry, 'command', 'run', selector, '--', 'receiver', 'stop', '--out', fbDir, '--json',
      ], { cwd: sandbox.project, env: sandbox.env, timeoutMs: 15_000 });
    }
    if (cleanupResult === null) {
      cleanupIsolatedSandbox(sandbox, ctx.runId, ctx.opts.keepSandbox);
    }
  }
}

async function runEvalSurface(ctx) {
  const evidenceSubdir = path.join(ctx.evidenceDir, 'eval-surface');
  fs.mkdirSync(evidenceSubdir, { recursive: true });
  const evalBinEntry = path.join(ctx.repoRoot, 'packages/agent-skill-eval/dist/bin.js');
  if (!fs.existsSync(evalBinEntry)) {
    throw new BlockedError(`Built aw-skill-eval CLI missing: ${evalBinEntry}. Run 'pnpm build' first.`);
  }

  const sandbox = createIsolatedSandbox('aw-verify-eval-', ctx.runId, ctx.repoRoot);
  const steps = [];

  const execNode = (id, entry, args, { cwd = sandbox.project, env = sandbox.env, input, expectedExit, expectedStatus, expectedCommand, parseAwEnvelope = false } = {}) => {
    const res = runCmd(process.execPath, [entry, ...args], { cwd, env, input, timeoutMs: 60_000 });
    fs.writeFileSync(path.join(evidenceSubdir, `${id}.stdout.log`), res.stdout, 'utf8');
    fs.writeFileSync(path.join(evidenceSubdir, `${id}.stderr.log`), res.stderr, 'utf8');
    const json = parseAwEnvelope ? parseStrictJsonEnvelope(id, res) : null;
    const record = {
      id,
      entry: path.basename(entry),
      args,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      status: json?.status ?? null,
      command: json?.command ?? null,
      diagnosticCodes: json?.diagnostics?.map((d) => d.code) ?? [],
    };
    steps.push(record);
    if (expectedExit !== undefined && res.exitCode !== expectedExit) {
      throw new AssertionFailure(`${id}: expected exit code ${expectedExit}, got ${res.exitCode}`, {
        record,
        stderr: res.stderr.slice(0, 600),
        stdout: res.stdout.slice(0, 600),
      });
    }
    if (expectedStatus !== undefined && json?.status !== expectedStatus) {
      throw new AssertionFailure(`${id}: expected JSON status "${expectedStatus}", got "${json?.status}"`, record);
    }
    if (expectedCommand !== undefined && json?.command !== expectedCommand) {
      throw new AssertionFailure(`${id}: expected JSON command "${expectedCommand}", got "${json?.command}"`, record);
    }
    return { res, json };
  };

  let cleanupResult = null;
  try {
    // E01: aw dev eval materialize --help --json public contract.
    const helpRes = execNode('E01-dev-eval-materialize-help', ctx.cliEntry, [
      'dev', 'eval', 'materialize', '--help', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'help', parseAwEnvelope: true });
    const helpFlags = (helpRes.json.data?.options ?? []).map((o) => o.flags);
    for (const requiredFlag of ['--platform <target>', '--scope <scope>', '--ablate-skill <name>', '--config <file>', '--runtime-mode <mode>', '--out <new-dir>']) {
      if (!helpFlags.includes(requiredFlag)) {
        throw new AssertionFailure(`E01 dev eval materialize help missing option ${requiredFlag}`, helpFlags);
      }
    }

    // E01b-E01e: aw dev eval --help --json group help (materialize + 13 passthrough subcommands) & version/--version passthrough.
    const evalPkgJson = JSON.parse(fs.readFileSync(path.join(ctx.repoRoot, 'packages/agent-skill-eval/package.json'), 'utf8'));
    const groupHelpRes = execNode('E01b-dev-eval-group-help', ctx.cliEntry, [
      'dev', 'eval', '--help', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'help', parseAwEnvelope: true });
    const groupCmds = groupHelpRes.json.data?.commands ?? [];
    const expectedPassthroughIds = [
      'dev.eval.cases', 'dev.eval.config', 'dev.eval.drivers', 'dev.eval.doctor',
      'dev.eval.run', 'dev.eval.runs', 'dev.eval.regrade', 'dev.eval.reconcile', 'dev.eval.compare', 'dev.eval.status', 'dev.eval.pricing',
      'dev.eval.report', 'dev.eval.version',
    ];
    if (groupHelpRes.json.data?.command !== 'dev.eval'
      || groupCmds.length !== expectedPassthroughIds.length + 1
      || !groupCmds.some((c) => c.command === 'dev.eval.materialize' && !c.passthroughExitCode)
      || expectedPassthroughIds.some((id) => !groupCmds.some((c) => c.command === id && c.passthroughExitCode === true))) {
      throw new AssertionFailure('E01b dev eval --help --json did not list materialize + 13 passthrough subcommands', groupHelpRes.json.data);
    }
    const evalCapabilities = ['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5', 'aw.eval-cli.v6', 'aw.eval-cli.v7', 'aw.eval-cli.v8'];
    const verCmdRes = execNode('E01c-dev-eval-version-passthrough', ctx.cliEntry, [
      'dev', 'eval', 'version', '--json',
    ], { expectedExit: 0 });
    const verCmdJson = JSON.parse(verCmdRes.res.stdout);
    if (verCmdJson.name !== '@lesliechan721/agent-skill-eval'
      || verCmdJson.version !== evalPkgJson.version
      || JSON.stringify(verCmdJson.capabilities) !== JSON.stringify(evalCapabilities)) {
      throw new AssertionFailure('E01c aw dev eval version --json mismatch', verCmdJson);
    }
    const verFlagRes = execNode('E01d-dev-eval-version-flag-passthrough', ctx.cliEntry, [
      'dev', 'eval', '--version', '--json',
    ], { expectedExit: 0 });
    const verFlagJson = JSON.parse(verFlagRes.res.stdout);
    if (verFlagJson.name !== '@lesliechan721/agent-skill-eval'
      || verFlagJson.version !== evalPkgJson.version
      || JSON.stringify(verFlagJson.capabilities) !== JSON.stringify(evalCapabilities)) {
      throw new AssertionFailure('E01d aw dev eval --version --json mismatch (must bypass AW --version)', verFlagJson);
    }
    const verTextRes = execNode('E01e-dev-eval-version-text', ctx.cliEntry, [
      'dev', 'eval', '--version',
    ], { expectedExit: 0 });
    if (verTextRes.res.stdout.trim() !== evalPkgJson.version) {
      throw new AssertionFailure('E01e aw dev eval --version plain text mismatch', { stdout: verTextRes.res.stdout });
    }

    // E02: Build isolated Catalog workspace with non-sensitive + sensitive config and managed command.
    const evalWs = path.join(sandbox.root, 'eval-workspace');
    const evalOutputs = path.join(sandbox.root, 'eval-outputs');
    fs.mkdirSync(evalWs, { recursive: true });
    fs.mkdirSync(evalOutputs, { recursive: true });
    execNode('E02a-dev-catalog-create', ctx.cliEntry, [
      'dev', 'catalog', 'create', '--workspace-root', evalWs, '--json',
    ], { cwd: evalWs, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.create', parseAwEnvelope: true });
    execNode('E02b-dev-plugin-create', ctx.cliEntry, [
      'dev', 'plugin', 'create', 'eval-probe',
      '--description', 'Eval materialize probe plugin.',
      '--skill-name', 'eval-probe-skill',
      '--skill-description', 'Deterministic probe skill for eval surface verification.',
      '--skill-short-description', 'Eval probe skill',
      '--workspace-root', evalWs,
      '--json',
    ], { cwd: evalWs, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.plugin.create', parseAwEnvelope: true });
    const probeRoot = path.join(evalWs, 'plugins', 'eval-probe');
    const probeManifestPath = path.join(probeRoot, '.agents-plugin', 'plugin.json');
    const probeManifest = JSON.parse(fs.readFileSync(probeManifestPath, 'utf8'));
    probeManifest.platforms = [...EXPECTED_PLATFORMS];
    probeManifest.requires = { aw: { capabilities: ['aw.managed-commands.v3', 'aw.managed-commands-generic.v1'] } };
    probeManifest.config = {
      fields: {
        mode: { type: 'string', default: 'default-mode' },
        secretToken: { type: 'string', sensitive: true },
      },
    };
    probeManifest.command = {
      sourceDir: './commands',
      mode: 'static',
      runtimeConfig: { scope: 'platform', keys: ['mode'] },
      routes: { subcommands: [{ name: 'echo-mode', runner: 'node', entry: 'echo-mode.mjs' }] },
    };
    writeJson(probeManifestPath, probeManifest);
    fs.mkdirSync(path.join(probeRoot, 'commands'), { recursive: true });
    fs.writeFileSync(
      path.join(probeRoot, 'commands', 'echo-mode.mjs'),
      "import { readCommandRuntimeConfig } from './.aw/command-runtime-config.mjs';\nconst cfg = await readCommandRuntimeConfig({ from: import.meta.url, keys: ['mode'] });\nprocess.stdout.write(JSON.stringify({ mode: cfg.values.mode }) + '\\n');\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(probeRoot, 'skills', 'eval-probe-skill', 'SKILL.md'),
      '---\nname: eval-probe-skill\ndescription: Deterministic probe skill for eval surface verification.\n---\n\n# Eval Probe Skill\n\nUse `{{aw.command}} echo-mode`.\n',
      'utf8',
    );
    fs.writeFileSync(path.join(probeRoot, 'README.md'), '# Eval Probe\n\nDeterministic eval probe.\n', 'utf8');

    // E03: aw dev eval materialize static mode + verify disk SKILL.md and digest.
    const staticOut = path.join(evalOutputs, 'static-template');
    const staticRes = execNode('E03-dev-eval-materialize-static', ctx.cliEntry, [
      'dev', 'eval', 'materialize',
      '--workspace-root', evalWs,
      '--platform', 'generic',
      '--scope', 'project',
      '--plugin', 'eval-probe',
      '--out', staticOut,
      '--json',
    ], { cwd: evalWs, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.eval.materialize', parseAwEnvelope: true });
    const staticData = staticRes.json.data;
    if (staticData?.dataSchemaVersion !== 'aw.eval-materialize.v1'
      || staticData.runtimeMode !== 'static'
      || !/^sha256:[a-f0-9]{64}$/u.test(staticData.materializationDigest ?? '')
      || !Array.isArray(staticData.materializedSkills)
      || staticData.materializedSkills.length !== 1
      || staticData.materializedSkills[0].skillName !== 'eval-probe-skill') {
      throw new AssertionFailure('E03 dev eval materialize static payload invalid', staticData);
    }
    const materializedSkillPath = path.join(staticData.workspaceTemplateDir, staticData.materializedSkills[0].relativePath, 'SKILL.md');
    if (!fs.existsSync(materializedSkillPath)) {
      throw new AssertionFailure(`E03 materialized SKILL.md missing on disk: ${materializedSkillPath}`);
    }

    // E04: aw dev eval materialize executable-aw-home + --ablate-skill + real aw command run from copied AW_HOME template.
    const nonSensitiveCfg = path.join(sandbox.root, 'eval-non-sensitive.json');
    writeJson(nonSensitiveCfg, { 'eval-probe': { mode: 'eval-isolated-v1' } });
    const execOut = path.join(evalOutputs, 'exec-ablated-template');
    const execRes = execNode('E04a-dev-eval-materialize-executable-ablate', ctx.cliEntry, [
      'dev', 'eval', 'materialize',
      '--workspace-root', evalWs,
      '--platform', 'generic',
      '--scope', 'project',
      '--plugin', 'eval-probe',
      '--runtime-mode', 'executable-aw-home',
      '--config', nonSensitiveCfg,
      '--ablate-skill', 'eval-probe-skill',
      '--out', execOut,
      '--json',
    ], { cwd: evalWs, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.eval.materialize', parseAwEnvelope: true });
    const execData = execRes.json.data;
    const selector = execData?.executableAwHomeTemplate?.commandSelectors?.[0];
    if (execData?.runtimeMode !== 'executable-aw-home'
      || !selector
      || !execData.ablatedSkills?.some((s) => s.skillName === 'eval-probe-skill' && s.verifiedAbsentFromAllProjections === true)
      || (execData.materializedSkills ?? []).length !== 0) {
      throw new AssertionFailure('E04a executable-aw-home ablation result invalid', execData);
    }
    const walkSkillFiles = (dir) => {
      const found = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) found.push(...walkSkillFiles(full));
        else if (entry.name.toLowerCase() === 'skill.md') found.push(full);
      }
      return found;
    };
    const survivingSkills = walkSkillFiles(execOut);
    if (survivingSkills.length !== 0) {
      throw new AssertionFailure('E04a ablated SKILL.md still exists on disk inside template', survivingSkills);
    }
    const trialAwHome = path.join(sandbox.root, 'eval-trial-aw-home');
    fs.cpSync(execData.executableAwHomeTemplate.awHomeTemplateDir, trialAwHome, { recursive: true });
    const cmdRun = execNode('E04b-eval-template-command-run', ctx.cliEntry, [
      'command', 'run', selector, '--', 'echo-mode',
    ], { cwd: sandbox.project, env: { ...sandbox.env, AW_HOME: trialAwHome }, expectedExit: 0 });
    const cmdRunJson = JSON.parse(cmdRun.res.stdout.trim());
    if (cmdRunJson.mode !== 'eval-isolated-v1') {
      throw new AssertionFailure('E04b executable-aw-home template did not execute with configured mode', cmdRunJson);
    }

    // E05: Sensitive config rejected before staging with zero output created.
    const sensitiveCfg = path.join(sandbox.root, 'eval-sensitive.json');
    writeJson(sensitiveCfg, { 'eval-probe': { secretToken: 'MUST_REJECT_SENSITIVE_EVAL_TOKEN' } });
    const sensitiveOut = path.join(evalOutputs, 'sensitive-must-not-exist');
    const sensRes = execNode('E05-dev-eval-materialize-sensitive-reject', ctx.cliEntry, [
      'dev', 'eval', 'materialize',
      '--workspace-root', evalWs,
      '--platform', 'generic',
      '--scope', 'project',
      '--plugin', 'eval-probe',
      '--config', sensitiveCfg,
      '--out', sensitiveOut,
      '--json',
    ], { cwd: evalWs, expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'dev.eval.materialize', parseAwEnvelope: true });
    if (!sensRes.json.diagnostics?.some((d) => d.code === 'sensitiveConfigRejected') || fs.existsSync(sensitiveOut)) {
      throw new AssertionFailure('E05 sensitive config override was not blocked with zero output', { sensRes: sensRes.json, outExists: fs.existsSync(sensitiveOut) });
    }

    // E06: Existing --out rejected without touching existing template.
    const existingRes = execNode('E06-dev-eval-materialize-existing-out-reject', ctx.cliEntry, [
      'dev', 'eval', 'materialize',
      '--workspace-root', evalWs,
      '--platform', 'generic',
      '--scope', 'project',
      '--plugin', 'eval-probe',
      '--out', staticOut,
      '--json',
    ], { cwd: evalWs, expectedExit: 2, expectedStatus: 'failed', expectedCommand: 'dev.eval.materialize', parseAwEnvelope: true });
    if (!existingRes.json.diagnostics?.some((d) => d.code === 'invalidArguments') || !fs.existsSync(materializedSkillPath)) {
      throw new AssertionFailure('E06 existing --out did not fail cleanly or damaged existing template', existingRes.json);
    }

    // E07: Standalone aw-skill-eval --help (text) and --help --json (structured) list all 19 public commands.
    const evalHelpText = execNode('E07-eval-bin-help-text', evalBinEntry, ['--help'], { expectedExit: 0 });
    if (!evalHelpText.res.stdout.includes('Usage: aw-skill-eval <command>')) {
      throw new AssertionFailure('E07 aw-skill-eval --help text output mismatch', { stdout: evalHelpText.res.stdout });
    }
    const evalHelp = execNode('E07-eval-bin-help-json', evalBinEntry, ['--help', '--json'], { expectedExit: 0 });
    const evalHelpJson = JSON.parse(evalHelp.res.stdout);
    const expectedCmdNames = [
      'version', 'cases validate', 'drivers inspect', 'status', 'runs clean', 'pricing sync', 'pricing show', 'doctor',
      'config show', 'config set-target', 'config set-profile', 'config set-judge', 'config set-default-judge', 'config unset',
      'run', 'regrade', 'reconcile', 'compare', 'report',
    ];
    const actualCmdNames = Array.isArray(evalHelpJson.commands)
      ? evalHelpJson.commands.map((entry) => entry?.command)
      : [];
    if (actualCmdNames.length !== expectedCmdNames.length
      || expectedCmdNames.some((name) => !actualCmdNames.includes(name))) {
      throw new AssertionFailure('E07 aw-skill-eval --help --json command list mismatch', evalHelpJson);
    }

    // E08a-E08b: aw-skill-eval cases validate on minimal suite AND real official repo trigger suite.
    const validSuitePath = path.join(sandbox.root, 'minimal-suite.json');
    writeJson(validSuitePath, {
      schemaVersion: 'aw.eval-suite.v1',
      suite: { id: 'verify-suite' },
      cases: [{ id: 'case-1', prompt: 'Check suite schema', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }] }],
    });
    const validSuite = execNode('E08a-eval-cases-validate-minimal', evalBinEntry, [
      'cases', 'validate', validSuitePath, '--json',
    ], { expectedExit: 0 });
    const validSuiteJson = JSON.parse(validSuite.res.stdout);
    if (!Array.isArray(validSuiteJson.cases) || validSuiteJson.warnings?.length !== 0 || validSuiteJson.cases[0]?.caseKey !== 'verify-suite::case-1') {
      throw new AssertionFailure('E08a aw-skill-eval cases validate minimal suite failed', validSuiteJson);
    }
    const repoSuitePath = path.join(ctx.repoRoot, 'plugins/browser-use/skills/browser-use/evals/trigger-cases.json');
    if (fs.existsSync(repoSuitePath)) {
      const repoSuite = execNode('E08b-eval-cases-validate-repo-suite', evalBinEntry, [
        'cases', 'validate', repoSuitePath, '--json',
      ], { expectedExit: 0 });
      const repoSuiteJson = JSON.parse(repoSuite.res.stdout);
      if (!Array.isArray(repoSuiteJson.cases) || repoSuiteJson.cases.length === 0) {
        throw new AssertionFailure('E08b aw-skill-eval cases validate repo suite returned zero cases', repoSuiteJson);
      }
    }

    const tailSuite = path.join(sandbox.root, 'tail-suite.json');
    writeJson(tailSuite, {
      schemaVersion: 'aw.eval-suite.v1', suite: { id: 'tail' },
      cases: [{ id: 'early', prompt: 'Check absence', stopPolicy: { kind: 'after-first-skill-load' },
        checks: [{ id: 'absence', kind: 'tool-trace', forbidCall: ['write'] }] }],
    });
    const tail = JSON.parse(execNode('E08c-eval-cases-warnings', evalBinEntry, [
      'cases', 'validate', tailSuite, '--json',
    ], { expectedExit: 0 }).res.stdout);
    if (tail.warnings?.[0]?.code !== 'stopPolicyMayCauseUnscored' || tail.warnings[0].ref !== 'tail::early') {
      throw new AssertionFailure('E08c missing early-stop warning', tail);
    }

    // E09: aw-skill-eval cases validate rejects malformed suite with structured JSON error.
    const invalidSuitePath = path.join(sandbox.root, 'invalid-suite.json');
    writeJson(invalidSuitePath, { schemaVersion: 'aw.eval-suite.v1', suite: { id: 'bad' }, cases: [] });
    const invalidSuite = execNode('E09-eval-cases-validate-invalid', evalBinEntry, [
      'cases', 'validate', invalidSuitePath, '--json',
    ], { expectedExit: 2 });
    const invalidSuiteJson = JSON.parse(invalidSuite.res.stdout);
    if (typeof invalidSuiteJson.code !== 'string' || typeof invalidSuiteJson.message !== 'string') {
      throw new AssertionFailure('E09 invalid suite did not return structured JSON error', invalidSuiteJson);
    }

    // E09b: Unknown suite key surfaces legal-key hint (`allowed: ...`).
    const unknownKeySuitePath = path.join(sandbox.root, 'unknown-key-suite.json');
    writeJson(unknownKeySuitePath, {
      schemaVersion: 'aw.eval-suite.v1',
      suite: { id: 'bad-key' },
      bogusKey: true,
      cases: [{ id: 'c1', prompt: 'Hello', checks: [{ id: 'ok', kind: 'file-diff-scope', unchanged: true }] }],
    });
    const unknownKeySuite = JSON.parse(execNode('E09b-eval-cases-unknown-key-hint', evalBinEntry, [
      'cases', 'validate', unknownKeySuitePath, '--json',
    ], { expectedExit: 2 }).res.stdout);
    if (unknownKeySuite.code !== 'invalidArguments'
      || !String(unknownKeySuite.message ?? '').includes('field bogusKey (allowed:')) {
      throw new AssertionFailure('E09b unknown suite key did not return legal-key allowed hint', unknownKeySuite);
    }

    // E10a-E10b: aw-skill-eval doctor & drivers inspect in empty-PATH isolated sandbox.
    const emptyBin = path.join(sandbox.root, 'empty-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    const emptyPathEnv = { ...sandbox.env, PATH: emptyBin };
    const evalDoctor = execNode('E10a-eval-bin-doctor-isolated', evalBinEntry, [
      'doctor', '--json',
    ], { cwd: sandbox.project, env: emptyPathEnv, expectedExit: 0 });
    const evalDoctorJson = JSON.parse(evalDoctor.res.stdout);
    const doctorDrivers = (evalDoctorJson.drivers ?? []).map((d) => d.driver === 'acp' ? 'acp/' + d.acpPreset : d.driver);
    if (doctorDrivers.join(',') !== 'codex,pi,claude,acp/agy,acp/opencode,acp/copilot'
      || evalDoctorJson.config?.exists !== false
      || !evalDoctorJson.drivers.every((d) => d.available === false
        && d.credentialState === (d.acpPreset === 'opencode' ? 'unknown' : 'missing')
        && d.level === (d.driver === 'claude' ? 'project-only' : 'strict')
        && d.explicitCompaction === (d.driver === 'acp' ? 'unsupported' : 'native')
        && d.judgeSafety && d.readonlyFsEnforced)) {
      throw new AssertionFailure('E10a aw-skill-eval doctor isolated drivers or explicitCompaction matrix mismatch', evalDoctorJson);
    }
    const evalInspect = execNode('E10b-eval-bin-drivers-inspect', evalBinEntry, [
      'drivers', 'inspect', 'acp/agy:fake', '--json',
    ], { cwd: sandbox.project, env: emptyPathEnv, expectedExit: 0 });
    const evalInspectJson = JSON.parse(evalInspect.res.stdout);
    if ((evalInspectJson.drivers ?? []).length !== 1
      || evalInspectJson.drivers[0].driver !== 'acp'
      || evalInspectJson.drivers[0].available !== false
      || evalInspectJson.drivers[0].explicitCompaction !== 'unsupported') {
      throw new AssertionFailure('E10b aw-skill-eval drivers inspect mismatch', evalInspectJson);
    }

    // E11: Unknown aw-skill-eval subcommand exits 2 with invalidArguments.
    const evalBadCmd = execNode('E11-eval-bin-invalid-args', evalBinEntry, [
      'nonexistent-subcommand', '--json',
    ], { expectedExit: 2 });
    const evalBadJson = JSON.parse(evalBadCmd.res.stdout);
    if (evalBadJson.code !== 'invalidArguments') {
      throw new AssertionFailure('E11 unknown aw-skill-eval subcommand did not return invalidArguments', evalBadJson);
    }

    const prefs = path.join(sandbox.root, 'eval-config.json');
    writeJson(prefs, {
      schemaVersion: 'aw.eval-config.v1',
      targets: { offline: { materializationPlatform: 'generic', agent: { driver: 'pi', model: 'fixture' } } },
    });
    const shown = JSON.parse(execNode('E12-eval-config-show', evalBinEntry, [
      'config', 'show', '--config', prefs, '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    if (shown.source !== 'flag' || !shown.exists || shown.config?.targets?.offline?.agent?.model !== 'fixture') {
      throw new AssertionFailure('E12 config show did not resolve the selected file', shown);
    }
    const plan = path.join(sandbox.root, 'eval-plan.json');
    const out = path.join(evalOutputs, 'preview');
    writeJson(plan, {
      schemaVersion: 'aw.eval-plan.v1', suite: validSuitePath, trials: 2,
      variants: [{ id: 'plain', subject: { kind: 'none' } }], targets: [{ ref: 'offline' }],
    });
    const preview = JSON.parse(execNode('E13-eval-dry-run', evalBinEntry, [
      'run', '--plan', plan, '--config', prefs, '--out', out, '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    if (preview.schemaVersion !== 'aw.eval-dry-run.v1' || preview.estimatedCalls?.maxEngineInvocations !== 2
      || preview.canAutoAuthorizeForExplicitUserRequest !== true || preview.targets?.[0]?.agent?.model !== 'fixture'
      || fs.existsSync(out)) {
      throw new AssertionFailure('E13 incorrect preview or unexpected output directory', preview);
    }
    const custom = JSON.parse(execNode('E14-eval-custom-isolation', evalBinEntry, [
      'drivers', 'inspect', 'acp/custom', '--no-config', '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout).drivers?.[0];
    if (custom?.acpPreset !== 'custom' || custom.level !== 'host-shared' || custom.available !== false
      || custom.credentialState !== 'unknown' || custom.judgeSafety !== 'advisory'
      || custom.explicitCompaction !== 'unsupported') {
      throw new AssertionFailure('E14 custom ACP without a command must be unavailable, host-shared and compaction unsupported', custom);
    }

    // E15a-E15e: aw dev eval config set-target / set-judge / unset + corrupted config fail-closed reject (exit 3).
    const managedCfg = path.join(sandbox.root, 'eval-managed-config.json');
    const setFast = JSON.parse(execNode('E15a-dev-eval-config-set-target-fast', ctx.cliEntry, [
      'dev', 'eval', 'config', 'set-target', 'fast-pi',
      '--platform', 'generic', '--agent', 'pi:fixture-fast@low',
      '--tier', 'fast', '--default', '--config', managedCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    const persistedCfg = JSON.parse(fs.readFileSync(managedCfg, 'utf8'));
    if (setFast.configPath !== managedCfg
      || !Array.isArray(setFast.warnings)
      || !persistedCfg.targets?.['fast-pi']?.tiers?.includes('fast')
      || persistedCfg.targets['fast-pi'].default !== true
      || persistedCfg.targets['fast-pi'].agent?.effort !== 'low') {
      throw new AssertionFailure('E15a config set-target fast-pi did not persist expected tier/default/effort', { setFast, persistedCfg });
    }
    execNode('E15b-dev-eval-config-set-target-strong', ctx.cliEntry, [
      'dev', 'eval', 'config', 'set-target', 'strong-pi',
      '--platform', 'generic', '--agent', 'pi:fixture-strong@high',
      '--tier', 'strong', '--config', managedCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 0 });
    execNode('E15c-dev-eval-config-set-judge', ctx.cliEntry, [
      'dev', 'eval', 'config', 'set-judge', 'safe-judge',
      '--agent', 'pi:fixture-judge', '--default', '--config', managedCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 0 });
    // E15d0-E15d3: config set-profile & unset target/judge profile reference protection (3d79d1059).
    const setProfile = JSON.parse(execNode('E15d0-dev-eval-config-set-profile', ctx.cliEntry, [
      'dev', 'eval', 'config', 'set-profile', 'fast-profile',
      '--target', 'fast-pi:safe-judge', '--default-judge', 'safe-judge',
      '--config', managedCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    const cfgWithProfile = JSON.parse(fs.readFileSync(managedCfg, 'utf8'));
    if (setProfile.configPath !== managedCfg
      || cfgWithProfile.profiles?.['fast-profile']?.defaultJudge !== 'safe-judge'
      || cfgWithProfile.profiles?.['fast-profile']?.targets?.[0]?.ref !== 'fast-pi'
      || cfgWithProfile.profiles?.['fast-profile']?.targets?.[0]?.judge !== 'safe-judge') {
      throw new AssertionFailure('E15d0 config set-profile did not persist target/judge bindings', { setProfile, cfgWithProfile });
    }
    const cfgBytesBeforeProfileUnsetReject = fs.readFileSync(managedCfg, 'utf8');
    const unsetProfileTarget = JSON.parse(execNode('E15d1-dev-eval-config-unset-profile-target-reject', ctx.cliEntry, [
      'dev', 'eval', 'config', 'unset', 'target', 'fast-pi', '--config', managedCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 2 }).res.stdout);
    const unsetProfileJudge = JSON.parse(execNode('E15d2-dev-eval-config-unset-profile-judge-reject', ctx.cliEntry, [
      'dev', 'eval', 'config', 'unset', 'judge', 'safe-judge', '--config', managedCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 2 }).res.stdout);
    if (unsetProfileTarget.code !== 'invalidConfig'
      || unsetProfileJudge.code !== 'invalidConfig'
      || fs.readFileSync(managedCfg, 'utf8') !== cfgBytesBeforeProfileUnsetReject) {
      throw new AssertionFailure('E15d1-E15d2 unset target/judge referenced by profile must exit 2 invalidConfig without mutating config', {
        unsetProfileTarget,
        unsetProfileJudge,
      });
    }
    execNode('E15d3-dev-eval-config-unset-profile', ctx.cliEntry, [
      'dev', 'eval', 'config', 'unset', 'profile', 'fast-profile', '--config', managedCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 0 });
    const cfgAfterProfileUnset = JSON.parse(fs.readFileSync(managedCfg, 'utf8'));
    if (cfgAfterProfileUnset.profiles && Object.hasOwn(cfgAfterProfileUnset.profiles, 'fast-profile')) {
      throw new AssertionFailure('E15d3 config unset profile did not remove fast-profile', cfgAfterProfileUnset);
    }
    const unsetReferencedJudge = JSON.parse(execNode('E15d-dev-eval-config-unset-referenced-judge-reject', ctx.cliEntry, [
      'dev', 'eval', 'config', 'unset', 'judge', 'safe-judge', '--config', managedCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 3 }).res.stdout);
    if (unsetReferencedJudge.code !== 'invalidConfig') {
      throw new AssertionFailure('E15d unset judge referenced by defaultJudge must exit 3 invalidConfig', unsetReferencedJudge);
    }
    execNode('E15e-dev-eval-config-unset-and-restore', ctx.cliEntry, [
      'dev', 'eval', 'config', 'unset', 'default-judge', '--config', managedCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 0 });
    execNode('E15f-dev-eval-config-unset-judge', ctx.cliEntry, [
      'dev', 'eval', 'config', 'unset', 'judge', 'safe-judge', '--config', managedCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 0 });
    execNode('E15g-dev-eval-config-set-default-judge', ctx.cliEntry, [
      'dev', 'eval', 'config', 'set-default-judge', 'pi:fixture-judge', '--config', managedCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 0 });

    const corruptCfg = path.join(sandbox.root, 'eval-corrupt-config.json');
    const corruptBytes = '{corrupted-eval-config-must-not-overwrite\n';
    fs.writeFileSync(corruptCfg, corruptBytes, 'utf8');
    const corruptReject = JSON.parse(execNode('E15h-dev-eval-config-corrupt-reject', ctx.cliEntry, [
      'dev', 'eval', 'config', 'set-target', 'blocked-target',
      '--platform', 'generic', '--agent', 'pi:fixture-bad',
      '--config', corruptCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 3 }).res.stdout);
    if (corruptReject.code !== 'invalidConfig' || fs.readFileSync(corruptCfg, 'utf8') !== corruptBytes) {
      throw new AssertionFailure('E15h corrupted config must exit 3 invalidConfig without overwriting original file', {
        corruptReject,
        after: fs.readFileSync(corruptCfg, 'utf8'),
      });
    }

    // E15i1-E15i2: Non-eval JSON guard (no foreign key enumeration / zero secret echo) and nested field path reporting without echoing input values (0de69a1e6).
    const foreignJsonCfg = path.join(sandbox.root, 'eval-foreign-non-config.json');
    const foreignSecretKey = 'foreignCanaryKey9981';
    const foreignSecretVal = 'sk-non-eval-canary-9981';
    writeJson(foreignJsonCfg, { [foreignSecretKey]: foreignSecretVal });
    const foreignCfgRes = execNode('E15i1-dev-eval-config-non-eval-json-guard', ctx.cliEntry, [
      'dev', 'eval', 'config', 'show', '--config', foreignJsonCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 3 });
    const foreignCfgJson = JSON.parse(foreignCfgRes.res.stdout);
    if (foreignCfgJson.code !== 'invalidConfig'
      || (foreignCfgRes.res.stdout + foreignCfgRes.res.stderr).includes(foreignSecretKey)
      || (foreignCfgRes.res.stdout + foreignCfgRes.res.stderr).includes(foreignSecretVal)) {
      throw new AssertionFailure('E15i1 non-eval JSON must fail with invalidConfig without echoing foreign keys or secrets', {
        foreignCfgJson,
        stderr: foreignCfgRes.res.stderr,
      });
    }

    const nestedBadCfg = path.join(sandbox.root, 'eval-nested-invalid-config.json');
    const nestedSecretVal = 'private-platform-canary-7721';
    writeJson(nestedBadCfg, {
      schemaVersion: 'aw.eval-config.v1',
      targets: {
        'demo-target': {
          materializationPlatform: nestedSecretVal,
          agent: { driver: 'pi', model: 'fixture-fast' },
        },
      },
    });
    const nestedBadRes = execNode('E15i2-dev-eval-config-nested-path-no-value-echo', ctx.cliEntry, [
      'dev', 'eval', 'config', 'show', '--config', nestedBadCfg, '--json',
    ], { env: emptyPathEnv, expectedExit: 3 });
    const nestedBadJson = JSON.parse(nestedBadRes.res.stdout);
    if (nestedBadJson.code !== 'invalidConfig'
      || !String(nestedBadJson.message ?? '').includes('targets.demo-target.materializationPlatform')
      || (nestedBadRes.res.stdout + nestedBadRes.res.stderr).includes(nestedSecretVal)) {
      throw new AssertionFailure('E15i2 invalid nested eval config must report nested field path without echoing input value', {
        nestedBadJson,
        stderr: nestedBadRes.res.stderr,
      });
    }

    // E16a-E16d: Deterministic --tier expansion, humanSummary single source of truth, targetTierMismatch & unknownTierTarget.
    const tierSuitePath = path.join(sandbox.root, 'tier-suite.json');
    writeJson(tierSuitePath, {
      schemaVersion: 'aw.eval-suite.v1',
      suite: { id: 'tier-suite', targetSkill: 'probe-skill', targetTier: 'fast' },
      cases: [{ id: 't1', prompt: 'Verify tier expansion', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }] }],
    });
    const tierPlanPath = path.join(sandbox.root, 'tier-plan.json');
    writeJson(tierPlanPath, {
      schemaVersion: 'aw.eval-plan.v1',
      suite: tierSuitePath,
      trials: 1,
      variants: [{ id: 'plain', subject: { kind: 'none' } }],
    });
    const tierPreviewJson = JSON.parse(execNode('E16a-dev-eval-tier-dry-run-json', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', tierPlanPath, '--tier', 'fast', '--config', managedCfg, '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    if (tierPreviewJson.targetResolutionSource !== 'cli-tier'
      || tierPreviewJson.resolvedTargetTier !== 'fast'
      || tierPreviewJson.targets?.length !== 1
      || tierPreviewJson.targets[0].id !== 'fast-pi'
      || typeof tierPreviewJson.humanSummary !== 'string'
      || !tierPreviewJson.humanSummary.includes('fast')
      || /canAutoAuthorizeForExplicitUserRequest|hasAnyExternalSideEffects|aw\.eval-dry-run\.v1/.test(tierPreviewJson.humanSummary)) {
      throw new AssertionFailure('E16a --tier fast dry-run JSON or humanSummary invalid', tierPreviewJson);
    }
    const tierPreviewText = execNode('E16b-dev-eval-tier-dry-run-text', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', tierPlanPath, '--tier', 'fast', '--config', managedCfg, '--dry-run',
    ], { env: emptyPathEnv, expectedExit: 0 });
    if (tierPreviewText.res.stdout.trim() !== tierPreviewJson.humanSummary.trim()) {
      throw new AssertionFailure('E16b non-JSON dry-run text diverged from JSON humanSummary', {
        text: tierPreviewText.res.stdout.trim(),
        humanSummary: tierPreviewJson.humanSummary.trim(),
      });
    }
    const tierMismatch = JSON.parse(execNode('E16c-dev-eval-tier-mismatch-warn', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', tierPlanPath, '--target', 'strong-pi', '--config', managedCfg, '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    const mismatchWarn = tierMismatch.warnings?.find((w) => w.code === 'targetTierMismatch');
    if (!mismatchWarn || mismatchWarn.severity !== 'warn' || !tierMismatch.humanSummary?.includes('fast')) {
      throw new AssertionFailure('E16c expected non-blocking targetTierMismatch warning in JSON and humanSummary', tierMismatch);
    }
    const unknownTier = JSON.parse(execNode('E16d-dev-eval-unknown-tier-reject', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', tierPlanPath, '--tier', 'frontier', '--config', managedCfg, '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 2 }).res.stdout);
    if (unknownTier.code !== 'unknownTierTarget') {
      throw new AssertionFailure('E16d unconfigured tier must exit 2 unknownTierTarget without fallback', unknownTier);
    }

    // E16e: Dry-run discloses sanitized effectiveEndpoint, emits non-blocking effortUnset when effort is omitted,
    // and respects --no-pricing-fetch.
    const unsetEffortPlanPath = path.join(sandbox.root, 'unset-effort-plan.json');
    writeJson(unsetEffortPlanPath, {
      schemaVersion: 'aw.eval-plan.v1',
      suite: tierSuitePath,
      trials: 1,
      variants: [{ id: 'plain', subject: { kind: 'none' } }],
      targets: [{ id: 'no-effort-pi', materializationPlatform: 'generic', agent: { driver: 'pi', model: 'fixture-fast' } }],
    });
    const unsetEffortPreview = JSON.parse(execNode('E16e-dev-eval-effort-unset-and-endpoint', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', unsetEffortPlanPath, '--no-config', '--no-pricing-fetch', '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    const effortUnsetWarn = unsetEffortPreview.warnings?.find((w) => w.code === 'effortUnset' && w.scope === 'target');
    if (!effortUnsetWarn || effortUnsetWarn.severity !== 'warn'
      || unsetEffortPreview.blockingReasons?.includes('effortUnset')
      || unsetEffortPreview.willFetchPricingCache !== false
      || typeof unsetEffortPreview.targets?.[0]?.effectiveEndpoint?.channel !== 'string') {
      throw new AssertionFailure('E16e expected non-blocking effortUnset warning, effectiveEndpoint disclosure & willFetchPricingCache=false', unsetEffortPreview);
    }

    // E16f-E16g: Diskless `--plan -` stdin dry-run preview (resolving relative suite via --plan-base-dir)
    // and non-dry-run rejection (exit 2 invalidArguments).
    const stdinPlanPayload = JSON.stringify({
      schemaVersion: 'aw.eval-plan.v1',
      suite: path.basename(tierSuitePath),
      trials: 1,
      variants: [{ id: 'plain', subject: { kind: 'none' } }],
      targets: [{ id: 'stdin-pi', materializationPlatform: 'generic', agent: { driver: 'pi', model: 'fixture-fast', effort: 'low' } }],
    });
    const stdinPlanDry = JSON.parse(execNode('E16f-dev-eval-stdin-plan-dry-run', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', '-', '--plan-base-dir', sandbox.root,
      '--no-config', '--no-pricing-fetch', '--dry-run', '--json',
    ], { env: emptyPathEnv, input: stdinPlanPayload, expectedExit: 0 }).res.stdout);
    if (stdinPlanDry.estimatedCalls?.subjectTrials !== 1
      || typeof stdinPlanDry.humanSummary !== 'string'
      || !stdinPlanDry.humanSummary.trim()) {
      throw new AssertionFailure('E16f diskless --plan - --dry-run did not produce expected preview', stdinPlanDry);
    }
    const stdinPlanNoDry = JSON.parse(execNode('E16g-dev-eval-stdin-plan-non-dry-run-reject', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', '-', '--no-config', '--json',
    ], { env: emptyPathEnv, input: stdinPlanPayload, expectedExit: 2 }).res.stdout);
    if (stdinPlanNoDry.code !== 'invalidArguments') {
      throw new AssertionFailure('E16g --plan - without --dry-run must exit 2 invalidArguments', stdinPlanNoDry);
    }

    // E16h1-E16h2: Sanitized labeled path errors on --plan-base-dir symlink & non-directory parent without echoing path canaries (fc104703f / c899e37fe).
    const baseDirTarget = path.join(sandbox.root, 'CANARY-BASE-REAL-DIR');
    const baseDirLink = path.join(sandbox.root, 'CANARY-BASE-SYMLINK');
    fs.mkdirSync(baseDirTarget, { recursive: true });
    fs.symlinkSync(baseDirTarget, baseDirLink, 'junction');
    const baseLinkRes = execNode('E16h1-dev-eval-plan-base-dir-symlink-redacted', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', '-', '--plan-base-dir', baseDirLink,
      '--no-config', '--no-pricing-fetch', '--dry-run', '--json',
    ], { env: emptyPathEnv, input: stdinPlanPayload, expectedExit: 2 });
    const baseLinkJson = JSON.parse(baseLinkRes.res.stdout);
    if (baseLinkJson.code !== 'invalidArguments'
      || !String(baseLinkJson.message ?? '').includes('--plan-base-dir')
      || !/symlink/i.test(String(baseLinkJson.message ?? ''))
      || (baseLinkRes.res.stdout + baseLinkRes.res.stderr).includes('CANARY-BASE')) {
      throw new AssertionFailure('E16h1 --plan-base-dir symlink must fail with sanitized static label and zero path canary leak', baseLinkJson);
    }

    const baseNotDirFile = path.join(sandbox.root, 'CANARY-FILE-NOT-DIR');
    fs.writeFileSync(baseNotDirFile, 'plain-file\n', 'utf8');
    const baseEnotdirRes = execNode('E16h2-dev-eval-plan-base-dir-enotdir-redacted', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', '-', '--plan-base-dir', path.join(baseNotDirFile, 'sub'),
      '--no-config', '--no-pricing-fetch', '--dry-run', '--json',
    ], { env: emptyPathEnv, input: stdinPlanPayload, expectedExit: 2 });
    const baseEnotdirJson = JSON.parse(baseEnotdirRes.res.stdout);
    if (baseEnotdirJson.code !== 'invalidArguments'
      || !String(baseEnotdirJson.message ?? '').includes('--plan-base-dir has a non-directory parent')
      || (baseEnotdirRes.res.stdout + baseEnotdirRes.res.stderr).includes('CANARY-FILE-NOT-DIR')) {
      throw new AssertionFailure('E16h2 --plan-base-dir non-directory parent must return sanitized ENOTDIR message without echoing canary', baseEnotdirJson);
    }

    // E16h3-E16h6: Raw path trailing-slash, dot-segment, parent-segment over symlink & file-root report redaction (2b6539ca5).
    for (const [id, rawBaseDir] of [
      ['E16h3-dev-eval-raw-path-trailing-slash-redacted', baseNotDirFile + path.sep],
      ['E16h4-dev-eval-raw-path-dot-segment-redacted', baseNotDirFile + path.sep + '.'],
    ]) {
      const rawSegRes = execNode(id, ctx.cliEntry, [
        'dev', 'eval', 'run', '--plan', '-', '--plan-base-dir', rawBaseDir,
        '--no-config', '--no-pricing-fetch', '--dry-run', '--json',
      ], { env: emptyPathEnv, input: stdinPlanPayload, expectedExit: 2 });
      const rawSegJson = JSON.parse(rawSegRes.res.stdout);
      if (rawSegJson.code !== 'invalidArguments'
        || !String(rawSegJson.message ?? '').includes('--plan-base-dir has a non-directory parent')
        || (rawSegRes.res.stdout + rawSegRes.res.stderr).includes('CANARY-FILE-NOT-DIR')) {
        throw new AssertionFailure(`${id} must reject raw path segment with static label and zero canary leak`, rawSegJson);
      }
    }
    const parentSegSuiteArg = baseDirLink + path.sep + '..' + path.sep + path.basename(tierSuitePath);
    const parentSegRes = execNode('E16h5-dev-eval-raw-path-parent-segment-symlink-redacted', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', tierPlanPath, '--suite', parentSegSuiteArg,
      '--target', 'pi:fixture-fast@low', '--no-config', '--no-pricing-fetch', '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 2 });
    const parentSegJson = JSON.parse(parentSegRes.res.stdout);
    if (parentSegJson.code !== 'invalidArguments'
      || !/symlink/i.test(String(parentSegJson.message ?? ''))
      || (parentSegRes.res.stdout + parentSegRes.res.stderr).includes('CANARY-BASE')) {
      throw new AssertionFailure('E16h5 symlink + parent segment (..) must be rejected before normalization with zero canary leak', parentSegJson);
    }
    const fileRootReportRes = execNode('E16h6-dev-eval-report-file-root-redacted', ctx.cliEntry, [
      'dev', 'eval', 'report', baseNotDirFile, '--json',
    ], { env: emptyPathEnv, expectedExit: 2 });
    const fileRootReportJson = JSON.parse(fileRootReportRes.res.stdout);
    if (fileRootReportJson.code !== 'invalidArguments'
      || (fileRootReportRes.res.stdout + fileRootReportRes.res.stderr).includes('CANARY-FILE-NOT-DIR')) {
      throw new AssertionFailure('E16h6 report on regular file root must exit 2 invalidArguments without echoing canary', fileRootReportJson);
    }

    // E16i1-E16i2: trajectory-summary rubric evidence validation (2b6539ca5) & per-target cross-judging dry-run (ba3934d51).
    const crossJudgeSuitePath = path.join(sandbox.root, 'cross-judge-suite.json');
    writeJson(crossJudgeSuitePath, {
      schemaVersion: 'aw.eval-suite.v1',
      suite: { id: 'cross-judge-suite' },
      cases: [{
        id: 'cj1',
        prompt: 'Verify trajectory-summary rubric and cross-target judging',
        checks: [{
          id: 'rubric-traj',
          kind: 'judge-rubric',
          required: true,
          criterion: 'Check accuracy and trajectory discipline',
          evidence: ['final-output', 'trajectory-summary'],
        }],
      }],
    });
    const crossJudgeValidated = JSON.parse(execNode('E16i1-dev-eval-trajectory-summary-rubric-validate', ctx.cliEntry, [
      'dev', 'eval', 'cases', 'validate', crossJudgeSuitePath, '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    if (crossJudgeValidated.cases?.length !== 1 || crossJudgeValidated.warnings?.length !== 0
      || !crossJudgeValidated.cases[0]?.checks?.[0]?.evidence?.includes('trajectory-summary')) {
      throw new AssertionFailure('E16i1 trajectory-summary rubric evidence failed cases validate', crossJudgeValidated);
    }
    const crossJudgePlanPath = path.join(sandbox.root, 'cross-judge-plan.json');
    writeJson(crossJudgePlanPath, {
      schemaVersion: 'aw.eval-plan.v1',
      suite: crossJudgeSuitePath,
      trials: 1,
      variants: [{ id: 'plain', subject: { kind: 'none' } }],
      targets: [
        {
          id: 'target-alpha',
          materializationPlatform: 'generic',
          agent: { driver: 'pi', model: 'model-alpha', effort: 'low' },
          judge: { driver: 'pi', model: 'model-beta', effort: 'low' },
        },
        {
          id: 'target-beta',
          materializationPlatform: 'generic',
          agent: { driver: 'pi', model: 'model-beta', effort: 'low' },
          judge: { driver: 'pi', model: 'model-alpha', effort: 'low' },
        },
      ],
    });
    const crossJudgeDry = JSON.parse(execNode('E16i2-dev-eval-per-target-cross-judge-dry-run', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', crossJudgePlanPath, '--no-config', '--no-pricing-fetch', '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    const diffJudgesWarn = crossJudgeDry.warnings?.find((w) => w.code === 'judgesDifferAcrossTargets' && w.severity === 'warn');
    if (!diffJudgesWarn
      || crossJudgeDry.judges?.length !== 2
      || !crossJudgeDry.judges.every((j) => j.source === 'target' && typeof j.targetId === 'string')) {
      throw new AssertionFailure('E16i2 per-target cross-judging dry-run missing target judge bindings or judgesDifferAcrossTargets warning', crossJudgeDry);
    }

    // E16j1-E16j2: Advisory judge zero-tool dry-run opt-in round-trip (3d79d1059).
    const advisoryProbeLog = path.join(sandbox.root, 'advisory-probe-calls.log');
    const advisoryProbeScript = path.join(sandbox.root, 'advisory-probe.mjs');
    fs.writeFileSync(advisoryProbeScript, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(advisoryProbeLog)}, 'invoked\\n');\n`, 'utf8');
    const advisoryPlanPath = path.join(sandbox.root, 'advisory-judge-plan.json');
    writeJson(advisoryPlanPath, {
      schemaVersion: 'aw.eval-plan.v1',
      suite: crossJudgeSuitePath,
      trials: 1,
      variants: [{ id: 'plain', subject: { kind: 'none' } }],
      targets: [{ id: 'target-pi', materializationPlatform: 'generic', agent: { driver: 'pi', model: 'fixture-fast', effort: 'low' } }],
      grader: {
        defaultJudge: {
          driver: 'acp',
          acpPreset: 'custom',
          acpCommand: [process.execPath, advisoryProbeScript],
          model: 'advisory-fixture',
        },
      },
    });
    const advisoryBlockedDry = JSON.parse(execNode('E16j1-dev-eval-advisory-judge-dry-run-blocked', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', advisoryPlanPath, '--no-config', '--no-pricing-fetch', '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    const advisoryJudgeBefore = advisoryBlockedDry.judges?.[0];
    if (advisoryJudgeBefore?.judgeSafety !== 'advisory'
      || advisoryJudgeBefore.blocked !== false
      || advisoryJudgeBefore.credentialExposureRisk !== true
      || advisoryJudgeBefore.requiresExplicitOptIn !== 'allowUnrestrictedJudge'
      || !advisoryBlockedDry.blockingReasons?.includes('judgeSafetyInsufficient')
      || !String(advisoryBlockedDry.humanSummary ?? '').includes('--allow-unrestricted-judge')
      || advisoryBlockedDry.canAutoAuthorizeForExplicitUserRequest !== false
      || fs.existsSync(advisoryProbeLog)) {
      throw new AssertionFailure('E16j1 advisory judge dry-run without opt-in must require explicit opt-in with zero tool calls', advisoryBlockedDry);
    }
    const advisoryOptInDry = JSON.parse(execNode('E16j2-dev-eval-advisory-judge-dry-run-opt-in', ctx.cliEntry, [
      'dev', 'eval', 'run', '--plan', advisoryPlanPath, '--allow-unrestricted-judge',
      '--no-config', '--no-pricing-fetch', '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    const advisoryJudgeAfter = advisoryOptInDry.judges?.[0];
    if (advisoryJudgeAfter?.judgeSafety !== 'advisory'
      || advisoryJudgeAfter.blocked !== false
      || advisoryJudgeAfter.credentialExposureRisk !== true
      || advisoryJudgeAfter.requiresExplicitOptIn !== undefined
      || !advisoryOptInDry.warnings?.some((w) => w.code === 'unrestrictedJudgeCredentialRisk' && w.scope === 'judge')
      || !advisoryOptInDry.blockingReasons?.includes('allowUnrestrictedJudge')
      || advisoryOptInDry.blockingReasons?.includes('judgeSafetyInsufficient')
      || advisoryOptInDry.canAutoAuthorizeForExplicitUserRequest !== false
      || fs.existsSync(advisoryProbeLog)) {
      throw new AssertionFailure('E16j2 advisory judge dry-run with --allow-unrestricted-judge must clear judgeSafetyInsufficient/requiresExplicitOptIn, keep credential risk & zero tool calls', advisoryOptInDry);
    }

    // E17a-E17d: 20-call safe offline regrade threshold, humanSummary parity, 21-call confirm gate & host-shared judge boundary.
    const createFrozenRunFixture = (dir, trialCount) => {
      fs.mkdirSync(dir, { recursive: true });
      const execDigest = 'sha256:' + 'a'.repeat(64);
      const gradeDigest = 'sha256:' + 'b'.repeat(64);
      const matDigest = 'sha256:' + 'c'.repeat(64);
      const caseDir = 'regrade-suite__r1__00000000';
      writeJson(path.join(dir, 'plan.snapshot.json'), {
        schemaVersion: 'aw.eval-plan.v1',
        suite: [path.join(dir, 'suite.json')],
        variants: [{ id: 'plain', subject: { kind: 'none' } }],
        targets: [{ id: 'fast-pi', materializationPlatform: 'generic', agent: { driver: 'pi', model: 'fixture-fast' } }],
        cells: [{ id: 'plain__fast-pi', variant: 'plain', target: 'fast-pi' }],
        trials: trialCount,
        concurrency: 1,
        timeoutMs: 300000,
        targetResolutionSource: 'plan-targets',
        grader: { defaultJudge: { driver: 'pi', model: 'fixture-judge' } },
      });
      writeJson(path.join(dir, 'suites.snapshot.json'), [{
        schemaVersion: 'aw.eval-suite.v1',
        suite: { id: 'regrade-suite', targetSkill: 'probe-skill' },
        cases: [{
          id: 'r1',
          caseKey: 'regrade-suite::r1',
          caseDir,
          prompt: 'Frozen trial prompt',
          checks: [{ id: 'rubric-1', kind: 'judge-rubric', required: true, criterion: 'Quality check', evidence: ['final-output'] }],
          gradingPolicy: { shortCircuitOnRequiredMechanicalFailure: false },
          timeoutMs: 300000,
          maxTurns: 1,
          workspace: { files: {}, setupCommands: [], pathPrepend: [] },
          expectedHashes: {},
          pathHashes: [],
          caseExecutionDigest: execDigest,
          gradingDigest: gradeDigest,
        }],
      }]);
      const trials = [];
      for (let attempt = 1; attempt <= trialCount; attempt += 1) {
        const trialPath = `trials/${caseDir}/plain__fast-pi/attempt-${attempt}`;
        trials.push({
          caseKey: 'regrade-suite::r1',
          cellId: 'plain__fast-pi',
          attempt,
          trialPath,
          subject: { path: 'subjects/plain/generic-project', materializationDigest: matDigest, skills: [], executable: false, claude: false },
        });
        writeJson(path.join(dir, trialPath, 'trial-meta.json'), {
          caseKey: 'regrade-suite::r1',
          caseExecutionDigest: execDigest,
          subjectMaterializationDigest: matDigest,
          cellId: 'plain__fast-pi',
          attempt,
          driverId: 'pi',
          driverVersion: '0.0.0-fixture',
          requestedModel: 'fixture-fast',
          observedModel: 'fixture-fast',
          isolation: 'strict',
          effectiveObservability: { toolTrace: 'complete', skillLoadObservability: 'complete' },
          streamComplete: true,
          truncatedByStopPolicy: false,
          stopPolicy: { kind: 'turn-complete' },
          stopReason: 'completed',
          timing: { startedAt: '2026-12-18T00:00:00.000Z', durationMs: 10 },
          executionUsage: {},
          status: 'completed',
          cleanupConfirmed: true,
          diagnostics: [],
        });
      }
      writeJson(path.join(dir, 'trials.json'), trials);
    };

    const frozen20Dir = path.join(sandbox.root, 'frozen-regrade-20');
    createFrozenRunFixture(frozen20Dir, 20);
    const regrade20 = JSON.parse(execNode('E17a-dev-eval-regrade-20-safe-auto', ctx.cliEntry, [
      'dev', 'eval', 'regrade', frozen20Dir, '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    if (regrade20.mode !== 'regrade'
      || regrade20.autoAuthorizeLimit !== 20
      || regrade20.completedFrozenTrials !== 20
      || regrade20.estimatedCalls?.maxJudgeCalls !== 20
      || regrade20.canAutoAuthorizeForExplicitUserRequest !== true
      || !regrade20.humanSummary?.includes('不重跑被测模型')
      || regrade20.humanSummary.includes('自动跳过评分')) {
      throw new AssertionFailure('E17a 20-call safe offline regrade dry-run did not meet auto-authorize / honest summary contract', regrade20);
    }
    const regrade20Text = execNode('E17b-dev-eval-regrade-20-text', ctx.cliEntry, [
      'dev', 'eval', 'regrade', frozen20Dir, '--dry-run',
    ], { env: emptyPathEnv, expectedExit: 0 });
    if (regrade20Text.res.stdout.trim() !== regrade20.humanSummary.trim()) {
      throw new AssertionFailure('E17b non-JSON regrade dry-run text diverged from JSON humanSummary', {
        text: regrade20Text.res.stdout.trim(),
        humanSummary: regrade20.humanSummary.trim(),
      });
    }

    const frozen21Dir = path.join(sandbox.root, 'frozen-regrade-21');
    createFrozenRunFixture(frozen21Dir, 21);
    const regrade21 = JSON.parse(execNode('E17c-dev-eval-regrade-21-confirm-gate', ctx.cliEntry, [
      'dev', 'eval', 'regrade', frozen21Dir, '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    if (regrade21.autoAuthorizeLimit !== 20
      || regrade21.completedFrozenTrials !== 21
      || regrade21.canAutoAuthorizeForExplicitUserRequest !== false
      || !regrade21.blockingReasons?.includes('invocationLimitExceeded')) {
      throw new AssertionFailure('E17c 21-call regrade must exceed 20-call auto-authorize limit', regrade21);
    }

    const sharedClaudeDir = path.join(sandbox.root, 'shared-claude-judge');
    fs.mkdirSync(sharedClaudeDir, { recursive: true });
    writeJson(path.join(sharedClaudeDir, 'settings.json'), { apiKeyHelper: '/bin/echo fixture-helper' });
    const sharedJudgeEnv = { ...emptyPathEnv, CLAUDE_CONFIG_DIR: sharedClaudeDir };
    delete sharedJudgeEnv.ANTHROPIC_API_KEY;
    delete sharedJudgeEnv.ANTHROPIC_AUTH_TOKEN;
    delete sharedJudgeEnv.CLAUDE_CODE_OAUTH_TOKEN;
    const regradeHostShared = JSON.parse(execNode('E17d-dev-eval-regrade-host-shared-judge', ctx.cliEntry, [
      'dev', 'eval', 'regrade', frozen20Dir, '--judge', 'claude:fixture-judge', '--dry-run', '--json',
    ], { env: sharedJudgeEnv, expectedExit: 0 }).res.stdout);
    const hostSharedJudgeWarn = regradeHostShared.warnings?.find((w) => w.code === 'hostSharedIsolation' && w.scope === 'judge');
    if (!hostSharedJudgeWarn
      || regradeHostShared.canAutoAuthorizeForExplicitUserRequest !== false
      || !regradeHostShared.blockingReasons?.includes('hostSharedIsolation')) {
      throw new AssertionFailure('E17d host-shared judge must revoke regrade auto-authorization and emit judge hostSharedIsolation warning', regradeHostShared);
    }

    // E17e: Partial frozen run blocks normal regrade dry-run (incompleteFrozenRun), while --allow-partial downgrades to warn.
    const frozenPartialDir = path.join(sandbox.root, 'frozen-regrade-partial');
    createFrozenRunFixture(frozenPartialDir, 2);
    fs.rmSync(path.join(frozenPartialDir, 'trials', 'regrade-suite__r1__00000000', 'plain__fast-pi', 'attempt-2'), { recursive: true, force: true });
    const regradePartialBlocked = JSON.parse(execNode('E17e1-dev-eval-regrade-partial-blocked', ctx.cliEntry, [
      'dev', 'eval', 'regrade', frozenPartialDir, '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    const regradePartialAllowed = JSON.parse(execNode('E17e2-dev-eval-regrade-allow-partial', ctx.cliEntry, [
      'dev', 'eval', 'regrade', frozenPartialDir, '--allow-partial', '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 0 }).res.stdout);
    if (!regradePartialBlocked.warnings?.some((w) => w.code === 'incompleteFrozenRun' && w.severity === 'blocking')
      || regradePartialBlocked.canAutoAuthorizeForExplicitUserRequest !== false
      || !regradePartialAllowed.warnings?.some((w) => w.code === 'missingFrozenTrial' && w.severity === 'warn')
      || regradePartialAllowed.warnings?.some((w) => w.severity === 'blocking')
      || !regradePartialAllowed.blockingReasons?.includes('allowPartial')) {
      throw new AssertionFailure('E17e partial frozen run regrade blocking / --allow-partial downgrade mismatch', {
        regradePartialBlocked,
        regradePartialAllowed,
      });
    }

    // E18a-E18b: aw-skill-eval-runner offline-export materialization & verify-eval-runtime-owner.mjs one-way gate.
    const runnerExportOut = path.join(evalOutputs, 'runner-offline-export');
    const runnerExport = execNode('E18a-runner-offline-export', ctx.cliEntry, [
      'dev', 'eval', 'materialize',
      '--workspace-root', ctx.repoRoot,
      '--platform', 'codex',
      '--scope', 'user',
      '--plugin', 'aw-skill-eval-runner',
      '--runtime-mode', 'offline-export',
      '--out', runnerExportOut,
      '--json',
    ], { cwd: sandbox.project, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.eval.materialize', parseAwEnvelope: true });
    const exportedRunnerSkill = runnerExport.json.data?.materializedSkills?.find((s) => s.skillName === 'aw-skill-eval');
    const exportedRunnerSkillMd = exportedRunnerSkill
      ? path.join(runnerExport.json.data.workspaceTemplateDir, exportedRunnerSkill.relativePath, 'SKILL.md')
      : null;
    if (runnerExport.json.data?.runtimeMode !== 'offline-export'
      || !exportedRunnerSkillMd
      || !fs.existsSync(exportedRunnerSkillMd)
      || fs.readFileSync(exportedRunnerSkillMd, 'utf8').includes('{{aw.command}}')) {
      throw new AssertionFailure('E18a aw-skill-eval-runner offline-export failed or leaked command placeholder', runnerExport.json.data);
    }

    const runtimeOwnerScript = path.join(ctx.repoRoot, 'scripts/verify-eval-runtime-owner.mjs');
    const runtimeOwnerRes = execNode('E18b-verify-eval-runtime-owner', runtimeOwnerScript, [], {
      cwd: ctx.repoRoot,
      expectedExit: 0,
    });
    const runtimeOwnerJson = JSON.parse(runtimeOwnerRes.res.stdout);
    const discoverStubs = runtimeOwnerJson.discoverCliStubs;
    if (runtimeOwnerJson.invariant !== 'awSkillEvalExecutionOwner'
      || runtimeOwnerJson.cliImportBoundary?.verified !== true
      || runtimeOwnerJson.cliImportBoundary?.allowedFile !== 'commands/eval-forward.ts'
      || !runtimeOwnerJson.capabilities?.includes('aw.skill-eval.v4')
      || !runtimeOwnerJson.capabilities?.includes('aw.skill-eval.v5')
      || !runtimeOwnerJson.capabilities?.includes('aw.skill-eval.v6')
      || !runtimeOwnerJson.capabilities?.includes('aw.skill-eval.v7')
      || !runtimeOwnerJson.capabilities?.includes('aw.skill-eval.v8')
      || !runtimeOwnerJson.capabilities?.includes('aw.skill-eval.v9')
      || !runtimeOwnerJson.capabilities?.includes('aw.skill-eval.v10')
      || !runtimeOwnerJson.capabilities?.includes('aw.skill-eval.v11')
      || discoverStubs?.verified !== true
      || !Array.isArray(discoverStubs?.stubs)
      || !discoverStubs.stubs.includes('aw')
      || !discoverStubs.stubs.includes('aw-skill-eval')
      || !Array.isArray(discoverStubs?.driverKeys)
      || discoverStubs.driverKeys.length === 0) {
      throw new AssertionFailure('E18b verify-eval-runtime-owner.mjs did not confirm one-way eval-forward boundary, v4/v5/v6/v7/v8/v9/v10/v11 capabilities, and discover-cli-bin stub parity', runtimeOwnerJson);
    }

    // E19: inspect login metadata without invoking a host CLI. Only a plan has target skills to match.
    const devEval = (id, args, expectedExit = 0, env = emptyPathEnv) => JSON.parse(execNode(id, ctx.cliEntry,
      ['dev', 'eval', ...args, '--json'], { env, expectedExit }).res.stdout);
    const inspectAcp = (id, preset, env, level, credentialState) => {
      const { drivers } = JSON.parse(execNode(id, evalBinEntry, [
        'drivers', 'inspect', 'acp/' + preset, '--json',
      ], { env, expectedExit: 0 }).res.stdout);
      const driver = drivers[0];
      if (drivers.length !== 1 || driver.acpPreset !== preset || driver.available !== false
        || driver.level !== level || driver.credentialState !== credentialState) {
        throw new AssertionFailure(id + ' unexpected ACP isolation', drivers);
      }
      return driver;
    };
    inspectAcp('E19a-opencode-no-key', 'opencode', emptyPathEnv, 'strict', 'unknown');
    inspectAcp('E19b-copilot-token', 'copilot', { ...emptyPathEnv, COPILOT_GITHUB_TOKEN: 'offline-fixture' }, 'strict', 'present');
    const copilotHome = path.join(sandbox.root, 'login-home');
    const loginEnv = { ...emptyPathEnv, HOME: copilotHome, USERPROFILE: copilotHome, COPILOT_HOME: path.join(copilotHome, '.copilot') };
    const conflict = path.join(loginEnv.COPILOT_HOME, 'skills', 'probe-skill');
    fs.mkdirSync(conflict, { recursive: true });
    fs.writeFileSync(path.join(conflict, 'SKILL.md'), '---\nname: probe-skill\n---\n');
    fs.writeFileSync(path.join(loginEnv.COPILOT_HOME, 'config.json'),
      '// Offline login metadata\n{"lastLoggedInUser":{"host":"https://github.com","login":"fixture"}}\n');
    const login = inspectAcp('E19c-copilot-login', 'copilot', loginEnv, 'host-shared', 'present');
    const copilotConfig = path.join(copilotHome, 'eval.json');
    writeJson(copilotConfig, {
      schemaVersion: 'aw.eval-config.v1',
      targets: { shared: { materializationPlatform: 'generic', agent: { driver: 'acp', acpPreset: 'copilot', model: 'demo' } } },
    });
    const conflictPreview = devEval('E19d-copilot-conflict', [
      'run', '--plan', tierPlanPath, '--config', copilotConfig, '--target', 'shared', '--dry-run',
    ], 0, loginEnv);
    if (!login.detectedUserSkills.includes('probe-skill')
      || !conflictPreview.targets[0]?.isolation.conflictingSkills.includes('probe-skill')
      || !conflictPreview.blockingReasons.includes('hostIsolationConflict')) {
      throw new AssertionFailure('E19 Copilot shared skill conflict missed', conflictPreview);
    }

    // E20: validate both interactions, then budget the simulator alone. E21 executes the same branches.
    const interactionSuite = path.join(sandbox.root, 'interaction.json');
    const interactionPlan = path.join(sandbox.root, 'interaction-plan.json');
    const probeSuite = { schemaVersion: 'aw.eval-suite.v1', suite: { id: 'interaction' } };
    const scripted = {
      mode: 'scripted', maxTurns: 3, replies: [
        { branches: [{ matchPattern: 'option', reply: 'first match' }, { matchPattern: 'Which', reply: 'wrong' }] },
        { branches: [{ matchPattern: 'never', reply: 'wrong' }], defaultReply: 'fallback' },
      ],
    };
    const scriptedCase = {
      id: 'probe', prompt: 'Ask once', interaction: scripted,
      checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
    };
    const interaction = {
      mode: 'simulated-user', maxTurns: 4, persona: 'Project owner',
      goal: 'Choose a release date', stopCondition: 'A date is confirmed',
    };
    const simulatedCase = {
      id: 'owner', prompt: 'Confirm the date without changing the checkout', interaction,
      workspace: { git: { commits: [{ message: 'Initial schedule', files: { 'date.txt': 'Monday' } }] } },
      checks: [{ id: 'preserved', kind: 'git-state', headUnchanged: true, preservePaths: ['date.txt'] }],
    };
    writeJson(interactionSuite, { ...probeSuite, cases: [scriptedCase, simulatedCase] });
    const validated = devEval('E20a-interactions', ['cases', 'validate', interactionSuite]);
    const branch = validated.cases.find(c => c.interaction?.mode === 'scripted');
    const owner = validated.cases.find(c => c.interaction?.mode === 'simulated-user');
    if (validated.cases.length !== 2 || validated.warnings.length
      || branch?.interaction.replies[0].branches?.length !== 2
      || branch.interaction.replies[1].defaultReply !== 'fallback'
      || owner?.interaction.maxTurns !== interaction.maxTurns
      || owner.workspace?.git?.commits[0].files['date.txt'] !== 'Monday'
      || owner.checks[0].kind !== 'git-state' || owner.checks[0].preservePaths?.[0] !== 'date.txt') {
      throw new AssertionFailure('E20a interaction or Git fixture mismatch', validated);
    }
    const probePlan = {
      schemaVersion: 'aw.eval-plan.v1', suite: interactionSuite, trials: 1,
      variants: [{ id: 'plain', subject: { kind: 'none' } }],
      targets: [{ id: 'offline', materializationPlatform: 'generic', agent: { driver: 'pi', model: 'fixture' } }],
      grader: { defaultJudge: { driver: 'pi', model: 'fixture-judge' } },
    };
    writeJson(interactionSuite, { ...probeSuite, cases: [simulatedCase] });
    writeJson(interactionPlan, probePlan);
    const simulatorArgs = ['run', '--plan', interactionPlan, '--user-simulator'];
    const rejectedOut = path.join(evalOutputs, 'unsafe-simulator');
    const rejected = devEval('E20b-unsafe-simulator', [...simulatorArgs, 'acp/opencode:opencode/big-pickle',
      '--allow-unrestricted-judge', '--out', rejectedOut], 1);
    if (rejected.code !== 'simulatorSafetyInsufficient' || fs.existsSync(rejectedOut)) {
      throw new AssertionFailure('E20b unsafe simulator must fail before creating output', rejected);
    }
    const safe = devEval('E20c-simulator-preview', [...simulatorArgs, 'codex:demo', '--dry-run']);
    if (safe.estimatedCalls?.maxSubjectTurns !== interaction.maxTurns
      || safe.estimatedCalls.maxUserSimulatorCalls !== interaction.maxTurns - 1
      || safe.sideEffects?.hasAnyExternalSideEffects !== false
      || safe.sideEffects.localGitFixtures?.length !== 1 || safe.sideEffects.localGitFixtures[0] !== owner.caseKey
      || safe.canAutoAuthorizeForExplicitUserRequest !== false) {
      throw new AssertionFailure('E20c simulator budget or confirmation mismatch', safe);
    }

    for (const [id, workspace] of [
      ['E20d-missing-git', {}],
      ['E20e-reserved-git-path', { git: { commits: [{ message: 'Invalid', files: { '.git/config': 'bad' } }] } }],
    ]) {
      writeJson(interactionSuite, { ...probeSuite, cases: [{ ...simulatedCase, workspace }] });
      const invalid = devEval(id, ['cases', 'validate', interactionSuite], 2);
      if (invalid.code !== 'invalidArguments') throw new AssertionFailure(id + ' must reject invalid Git fixtures', invalid);
    }

    // E20f1-E20f3: Scripted explicit compaction validation, dry-run capabilityChecks matrix & pre-trial compactionUnsupported blocking (2b6539ca5).
    const compactSuitePath = path.join(sandbox.root, 'compact-suite.json');
    const compactPlanPath = path.join(sandbox.root, 'compact-plan.json');
    writeJson(compactSuitePath, {
      schemaVersion: 'aw.eval-suite.v1',
      suite: { id: 'compact-suite' },
      cases: [{
        id: 'bad-compact',
        prompt: 'Trigger compact without follow-up',
        interaction: { mode: 'scripted', maxTurns: 3, replies: [{ action: 'compact' }] },
        checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
      }],
    });
    const badCompact = devEval('E20f1-compact-invalid-without-followup', ['cases', 'validate', compactSuitePath], 2);
    if (badCompact.code !== 'invalidArguments') {
      throw new AssertionFailure('E20f1 scripted compact without unconditional follow-up must exit 2 invalidArguments', badCompact);
    }
    writeJson(compactSuitePath, {
      schemaVersion: 'aw.eval-suite.v1',
      suite: { id: 'compact-suite' },
      cases: [{
        id: 'compact-case',
        prompt: 'Begin task before compaction',
        interaction: { mode: 'scripted', maxTurns: 3, replies: [{ action: 'compact' }, { reply: 'continue after compact' }] },
        checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
      }],
    });
    writeJson(compactPlanPath, {
      schemaVersion: 'aw.eval-plan.v1',
      suite: compactSuitePath,
      trials: 1,
      variants: [{ id: 'plain', subject: { kind: 'none' } }],
      targets: [
        { id: 'pi-native', materializationPlatform: 'generic', agent: { driver: 'pi', model: 'fixture', effort: 'low' } },
        { id: 'acp-agy', materializationPlatform: 'generic', agent: { driver: 'acp', acpPreset: 'agy', model: 'fixture' } },
      ],
    });
    const compactDry = devEval('E20f2-compaction-dry-run-matrix', [
      'run', '--plan', compactPlanPath, '--no-config', '--no-pricing-fetch', '--dry-run',
    ], 0);
    const compactionChecks = (compactDry.capabilityChecks ?? []).filter((c) => c.kind === 'compaction');
    const compactionWarn = compactDry.warnings?.find((w) => w.code === 'compactionUnsupported' && w.severity === 'blocking' && w.scope === 'target');
    if (compactionChecks.length !== 2
      || !compactionChecks.some((c) => c.cellId === 'plain__pi-native' && c.supported === true && c.applicability === 'verified-applicable')
      || !compactionChecks.some((c) => c.cellId === 'plain__acp-agy' && c.supported === false && c.applicability === 'verified-applicable')
      || compactDry.estimatedCalls?.maxCompactionCalls !== 2
      || !compactionWarn
      || !String(compactDry.humanSummary ?? '').includes('压缩')) {
      throw new AssertionFailure('E20f2 compaction dry-run capabilityChecks / blocking compactionUnsupported mismatch', compactDry);
    }
    const compactBlockedOut = path.join(evalOutputs, 'compaction-unsupported-out');
    const compactBlocked = devEval('E20f3-compaction-unsupported-pre-trial-block', [
      'run', '--plan', compactPlanPath, '--no-config', '--no-pricing-fetch', '--out', compactBlockedOut,
    ], 2);
    if (compactBlocked.code !== 'compactionUnsupported' || fs.existsSync(compactBlockedOut)) {
      throw new AssertionFailure('E20f3 run with unsupported compaction target must exit 2 compactionUnsupported before creating output', compactBlocked);
    }

    // E21: the same local Pi protocol shim plays the subject, a rubric grader, and a deliberately position-biased compare judge.
    const shimDir = path.join(sandbox.root, 'offline-bin');
    fs.mkdirSync(shimDir);
    const pi = path.join(shimDir, 'pi');
    const judgePromptLog = path.join(shimDir, 'judge-prompts.log');
    const gitEnvLog = path.join(shimDir, 'git-env.json');
    const piOutput = (text) => [
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } }),
      JSON.stringify({ type: 'agent_end' }),
    ].join('\n');
    const subjectOutput = JSON.stringify(piOutput('Which option?'));
    const compareJudgeOutput = JSON.stringify(piOutput(JSON.stringify({ winner: 'first', rationale: 'First candidate', keyDifferences: [] })));
    const rubricJudgeOutput = JSON.stringify(piOutput(JSON.stringify({ verdict: 'pass', score: 5, evidence: 'Offline rubric passed' })));
    const shimEnv = { ...emptyPathEnv, PATH: shimDir };
    if (process.platform === 'win32') {
      // Windows Job rejects .cmd and .bat launchers. Compile the fixed response with the inbox .NET compiler.
      const systemRoot = process.env.SystemRoot;
      const compiler = systemRoot && path.join(systemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
      if (!compiler || !fs.existsSync(compiler)) throw new BlockedError('Offline Pi probe requires .NET Framework csc.exe');
      shimEnv.SystemRoot = systemRoot;
      fs.writeFileSync(pi + '.cs', `using System;
using System.IO;
using System.Collections.Generic;
class Probe {
  static void Main(string[] args) {
    if (Array.IndexOf(args, "--version") >= 0) { Console.WriteLine("pi 1.0.0"); return; }
    string input = Console.In.ReadToEnd();
    bool isJudge = Array.IndexOf(args, "--no-tools") >= 0;
    if (!isJudge) {
      var pairs = new List<string>();
      string countStr = Environment.GetEnvironmentVariable("GIT_CONFIG_COUNT") ?? "0";
      int count = 0; int.TryParse(countStr, out count);
      for (int i = 0; i < count; i++) {
        string k = Environment.GetEnvironmentVariable("GIT_CONFIG_KEY_" + i) ?? "";
        string v = Environment.GetEnvironmentVariable("GIT_CONFIG_VALUE_" + i) ?? "";
        pairs.Add("\\"" + k + "=" + v + "\\"");
      }
      File.WriteAllText(Path.Combine(AppContext.BaseDirectory, "git-env.json"), "[" + string.Join(",", pairs) + "]");
    }
    if (isJudge) {
      File.AppendAllText(Path.Combine(AppContext.BaseDirectory, "judge-prompts.log"), input + "\\n---END---\\n");
      bool isCompare = input.Contains("keyDifferences") || input.Contains("winner");
      Console.WriteLine(isCompare ? ${compareJudgeOutput} : ${rubricJudgeOutput});
      return;
    }
    Console.WriteLine(${subjectOutput});
  }
}`);
      const build = runCmd(compiler, ['/nologo', '/out:pi.exe', 'pi.cs'], { cwd: shimDir, env: shimEnv });
      if (build.exitCode !== 0) throw new AssertionFailure('Cannot build offline Pi probe', build);
    } else {
      fs.symlinkSync(process.execPath, path.join(shimDir, 'node'));
      fs.symlinkSync('/bin/ps', path.join(shimDir, 'ps'));
      fs.writeFileSync(pi, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) {
  console.log('pi 1.0.0');
} else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    const isJudge = process.argv.includes('--no-tools');
    if (!isJudge) {
      const count = Number(process.env.GIT_CONFIG_COUNT || 0);
      const pairs = [];
      for (let i = 0; i < count; i += 1) {
        pairs.push(String(process.env['GIT_CONFIG_KEY_' + i] || '') + '=' + String(process.env['GIT_CONFIG_VALUE_' + i] || ''));
      }
      fs.writeFileSync(path.join(__dirname, 'git-env.json'), JSON.stringify(pairs), 'utf8');
    }
    if (isJudge) {
      fs.appendFileSync(path.join(__dirname, 'judge-prompts.log'), input + '\\n---END---\\n', 'utf8');
      const isCompare = input.includes('keyDifferences') || input.includes('winner');
      console.log(isCompare ? ${compareJudgeOutput} : ${rubricJudgeOutput});
      return;
    }
    console.log(${subjectOutput});
  });
}
`, { mode: 0o755 });
    }
    const single = path.join(evalOutputs, 'single');
    const cross = ['left', 'right'].map((parent) => path.join(evalOutputs, parent, 'same-run'));
    writeJson(interactionSuite, { ...probeSuite, cases: [scriptedCase] });
    writeJson(interactionPlan, {
      ...probePlan,
      variants: [
        { id: 'plain', label: '基线对照', subject: { kind: 'none' } },
        { id: 'other', label: '候选方案', subject: { kind: 'none' } },
      ],
    });
    devEval('E21a-scripted-run', ['run', '--plan', interactionPlan, '--no-pricing-fetch', '--out', single], 0, shimEnv);
    const readJson = (dir, file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const trialRefs = readJson(single, 'trials.json');
    if (trialRefs.length !== 2) throw new AssertionFailure('E21a expected two frozen cells', trialRefs);
    for (const ref of trialRefs) {
      const events = fs.readFileSync(path.join(single, ref.trialPath, 'trajectory.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      const replies = events.filter((e) => e.type === 'user_turn' && e.source === 'scripted');
      if (replies.length !== 2 || replies[0].branchIndex !== 0 || replies[0].text !== 'first match'
        || replies[1].branchIndex !== 'default' || replies[1].text !== 'fallback') {
        throw new AssertionFailure('E21a expected first matching branch then default reply', replies);
      }
      const trialMeta = readJson(single, path.join(ref.trialPath, 'trial-meta.json'));
      if (!Array.isArray(trialMeta.loadedSkills) || trialMeta.loadedSkills.length !== 0) {
        throw new AssertionFailure('E21a expected TrialMeta.loadedSkills array on fresh run', trialMeta);
      }
    }
    const singleReport = devEval('E21b-single-report-itt', ['report', single]);
    const summaryCells = Object.values(singleReport.cells ?? {});
    const primaryMetric = singleReport.summary?.primaryMetric;
    if (primaryMetric !== 'itt' || summaryCells.length !== 2
      || singleReport.cellLabels?.plain__offline !== '基线对照'
      || singleReport.cellLabels?.other__offline !== '候选方案'
      || !Array.isArray(singleReport.trials) || singleReport.trials.length !== 2
      || !singleReport.trials.every((t) => Array.isArray(t.meta?.loadedSkills) && t.meta.loadedSkills.length === 0)
      || !summaryCells.every((cell) => cell.plannedCount === 1 && cell.completionRate === 1
        && typeof cell.ittPassRate === 'number' && cell.usage?.subject && cell.usage?.grader)) {
      throw new AssertionFailure('E21b single run report missing ITT primary metric, cellLabels, loadedSkills, completionRate or usage buckets', singleReport);
    }

    // E21c: Verify Eval isolated child environment disables Git auto-maintenance & background detach (8031a1468).
    const recordedGitPairs = fs.existsSync(gitEnvLog) ? JSON.parse(fs.readFileSync(gitEnvLog, 'utf8')) : [];
    for (const requiredGitPair of ['gc.auto=0', 'gc.autoDetach=false', 'maintenance.auto=false', 'maintenance.autoDetach=false']) {
      if (!recordedGitPairs.includes(requiredGitPair)) {
        throw new AssertionFailure(`E21c isolated Eval environment missing Git anti-detach setting "${requiredGitPair}"`, { recordedGitPairs });
      }
    }
    steps.push({ id: 'E21c-git-auto-maintenance-disabled-env', status: 'pass', recordedGitPairs });

    // E21d1-E21d4: regrade --case exact filtering, subset scope, invalid key rejection & --resume selection lock (653316706).
    const subsetSuitePath = path.join(sandbox.root, 'subset-regrade-suite.json');
    const subsetPlanPath = path.join(sandbox.root, 'subset-regrade-plan.json');
    const frozenTwoCaseDir = path.join(evalOutputs, 'frozen-regrade-two-cases');
    writeJson(subsetSuitePath, {
      schemaVersion: 'aw.eval-suite.v1',
      suite: { id: 'subset-suite', targetSkill: 'probe-skill' },
      cases: ['c1', 'c2'].map((id) => ({
        id,
        prompt: `Prompt for ${id}`,
        checks: [{ id: 'rubric-1', kind: 'judge-rubric', required: true, criterion: 'Quality check', evidence: ['final-output'] }],
      })),
    });
    writeJson(subsetPlanPath, {
      schemaVersion: 'aw.eval-plan.v1',
      suite: subsetSuitePath,
      trials: 1,
      variants: [{ id: 'plain', subject: { kind: 'none' } }],
      targets: [{ id: 'fast-pi', materializationPlatform: 'generic', agent: { driver: 'pi', model: 'fixture-fast', effort: 'low' } }],
      grader: { defaultJudge: { driver: 'pi', model: 'fixture-judge', effort: 'low' } },
    });
    devEval('E21d0-seed-two-case-frozen-run', [
      'run', '--plan', subsetPlanPath, '--no-config', '--no-pricing-fetch', '--out', frozenTwoCaseDir,
    ], 0, shimEnv);

    const regradeSubsetDry = devEval('E21d1-regrade-case-subset-dry-run', [
      'regrade', frozenTwoCaseDir, '--case', 'subset-suite::c1', '--no-config', '--dry-run',
    ], 0);
    if (regradeSubsetDry.regradeJobCount !== 1
      || regradeSubsetDry.regradeScope?.kind !== 'subset'
      || JSON.stringify(regradeSubsetDry.regradeScope?.selectedCaseKeys) !== JSON.stringify(['subset-suite::c1'])
      || regradeSubsetDry.regradeScope?.selectedCaseCount !== 1
      || regradeSubsetDry.regradeScope?.coveredRunCaseCount !== 1
      || regradeSubsetDry.regradeScope?.totalRunCaseCount !== 2
      || regradeSubsetDry.regradeScope?.addedCaseCount !== 0) {
      throw new AssertionFailure('E21d1 regrade --case dry-run regradeScope/jobCount mismatch', regradeSubsetDry);
    }
    const regradeBadCaseShort = devEval('E21d2a-regrade-case-invalid-format-exit2', [
      'regrade', frozenTwoCaseDir, '--case', 'c1', '--no-config', '--dry-run',
    ], 2);
    const regradeBadCaseMissing = devEval('E21d2b-regrade-case-unmatched-exit2', [
      'regrade', frozenTwoCaseDir, '--case', 'subset-suite::missing', '--no-config', '--dry-run',
    ], 2);
    if (regradeBadCaseShort.code !== 'invalidArguments' || regradeBadCaseMissing.code !== 'invalidArguments') {
      throw new AssertionFailure('E21d2 invalid/unmatched regrade --case keys must exit 2 invalidArguments', {
        regradeBadCaseShort,
        regradeBadCaseMissing,
      });
    }
    const regradeSubsetExec = devEval('E21d3-regrade-case-subset-execute', [
      'regrade', frozenTwoCaseDir, '--case', 'subset-suite::c1', '--grade-id', 'g-sub', '--no-config',
    ], 0, shimEnv);
    const subsetGradeDisk = readJson(frozenTwoCaseDir, 'grades/g-sub/grade.json');
    if (regradeSubsetExec.scope?.kind !== 'subset'
      || JSON.stringify(regradeSubsetExec.scope?.selectedCaseKeys) !== JSON.stringify(['subset-suite::c1'])
      || subsetGradeDisk.scope?.kind !== 'subset'
      || subsetGradeDisk.scope?.coveredRunCaseCount !== 1
      || subsetGradeDisk.scope?.totalRunCaseCount !== 2
      || subsetGradeDisk.trials?.length !== 1
      || subsetGradeDisk.trials[0]?.caseKey !== 'subset-suite::c1') {
      throw new AssertionFailure('E21d3 real offline regrade --case subset grade.json mismatch', {
        regradeSubsetExec,
        subsetGradeDisk,
      });
    }
    const regradeResumeMismatch = devEval('E21d4a-regrade-case-resume-mismatch-exit2', [
      'regrade', frozenTwoCaseDir, '--resume', 'g-sub', '--case', 'subset-suite::c2', '--no-config', '--dry-run',
    ], 2, shimEnv);
    const regradeResumeMatch = devEval('E21d4b-regrade-case-resume-match-dry-run', [
      'regrade', frozenTwoCaseDir, '--resume', 'g-sub', '--case', 'subset-suite::c1', '--no-config', '--dry-run',
    ], 0, shimEnv);
    if (regradeResumeMismatch.code !== 'resumeConfigMismatch'
      || regradeResumeMatch.estimatedCalls?.maxJudgeCalls !== 0) {
      throw new AssertionFailure('E21d4 regrade --case --resume binding check failed', {
        regradeResumeMismatch,
        regradeResumeMatch,
      });
    }
    for (const dir of cross) {
      createFrozenRunFixture(dir, 1);
      const [ref] = readJson(dir, 'trials.json');
      fs.writeFileSync(path.join(dir, ref.trialPath, 'final-output.md'), 'Offline answer');
      fs.writeFileSync(path.join(dir, ref.trialPath, 'workspace-diff.patch'), '');
    }

    // E22: compare both ways, then verify the published files independently of the CLI receipt.
    const snapshot = (dirs) => JSON.stringify(dirs.map((dir) => fs.readdirSync(dir, { recursive: true }).sort().map((name) => {
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      return [name, stat.mtimeMs, stat.isFile() ? sha256File(file) : null];
    })));
    const beforeCross = snapshot(cross);
    const cmp = path.join(evalOutputs, 'comparison');
    const singleCmp = path.join(single, 'comparisons', 'c1');
    for (const [kind, roots, dir] of [['single', [single], singleCmp], ['cross', cross, cmp]]) {
      const args = ['compare', ...roots];
      const dry = devEval('E22-' + kind + '-preview', [...args, '--dry-run']);
      if (dry.mode !== 'compare' || dry.autoAuthorizeLimit !== 20 || dry.estimatedCalls?.maxJudgeCalls !== 2
        || !dry.humanSummary?.includes('双盲') || fs.existsSync(dir)) {
        throw new AssertionFailure('E22 invalid compare preview', dry);
      }
      const destination = kind === 'single' ? ['--compare-id', 'c1'] : ['--out', cmp];
      const receipt = devEval('E22-' + kind + '-compare', [...args, ...destination, '--no-reveal'], 0, shimEnv);
      const query = kind === 'single' ? ['report', single, '--compare', 'c1'] : ['report', cmp];
      const model = devEval('E22-' + kind + '-blind', [...query, '--no-reveal']);
      const revealed = devEval('E22-' + kind + '-report', query);
      if (revealed.comparisons[0]?.revealable !== true
        || (kind === 'single' ? revealed.gradeId !== 'v1' : revealed.blindOnly !== false)) {
        throw new AssertionFailure('E22 missing comparison source labels', kind);
      }
      const comparison = readJson(dir, 'comparison.json');
      const summary = readJson(dir, 'summary.json');
      const reveal = readJson(dir, 'reveal-map.json');
      const pair = comparison.pairs[0];
      const origins = reveal.pairs[pair?.pairId];
      const sides = [origins?.sideA, origins?.sideB];
      const anonymous = JSON.stringify([comparison, summary, receipt.comparison, receipt.summary]);
      if (receipt.outputDir !== dir || comparison.schemaVersion !== 'aw.eval-compare.v1'
        || comparison.pairs.length !== 1 || pair.winner !== 'tie' || pair.positionBiasDetected !== true
        || pair.abOrder?.rawWinner !== 'first' || pair.baOrder?.rawWinner !== 'first'
        || summary.totalPairs !== 1 || summary.validPairs !== 1 || summary.positionBiasCount !== 1
        || /"(cellId|variant|target|runDir|trialPath|label|runLabel|revealMap|sideAWins|sideBWins)":/.test(anonymous)) {
        throw new AssertionFailure('E22 anonymous double-order result mismatch', { comparison, summary });
      }
      if (reveal.schemaVersion !== 'aw.eval-compare-reveal.v1' || !sides.every((side) => side?.label && side.cellId)
        || sides[0].label === sides[1].label
        || (kind === 'cross' && (sides[0].cellId !== sides[1].cellId || sides[0].runLabel === sides[1].runLabel
          || !sides.every((side) => side.runLabel && side.label === side.runLabel + ' · plain / fast-pi')))) {
        throw new AssertionFailure('E22 missing or ambiguous reveal labels', reveal);
      }
      const blind = JSON.stringify(model);
      if (Object.keys(model).sort().join(',') !== 'blindOnly,compareTitle,comparisons,mode,summary'
        || model.blindOnly !== true || model.mode !== 'compare-only' || model.comparisons.length !== 1
        || model.comparisons[0].revealable !== false || model.comparisons[0].winner !== pair.winner
        || /runName|gradeId|compareGradeId|availableGrades|columns|grades|evidence|revealMap|cellId|label|runLabel|trialPath|variant|target/.test(blind)
        || sides.some((side) => [side.cellId, side.label, side.trialPath, ...(kind === 'cross' ? [side.runLabel] : [])].some((value) =>
          blind.includes(value) || anonymous.includes(value)))) {
        throw new AssertionFailure('E22 invalid blind JSON or source disclosure', kind);
      }
    }

    // E22c1-E22c5: Complete run-dir `compare --criteria` end-to-end (inline text, resume fingerprint binding, file input & directory reject) (2b6539ca5).
    const beforeSingleTrials = snapshot([path.join(single, 'trials')]);
    const critInlineText = 'Prefer factual precision CANARY_CRIT_TEXT';
    const singleCritTextCmp = path.join(single, 'comparisons', 'c-crit-text');
    fs.rmSync(judgePromptLog, { force: true });
    const critTextReceipt = devEval('E22c1-compare-criteria-text-e2e', [
      'compare', single, '--compare-id', 'c-crit-text', '--criteria', critInlineText, '--no-reveal',
    ], 0, shimEnv);
    const critTextLog = fs.existsSync(judgePromptLog) ? fs.readFileSync(judgePromptLog, 'utf8') : '';
    const critTextMatches = critTextLog.split(critInlineText).length - 1;
    if (critTextReceipt.outputDir !== singleCritTextCmp
      || !fs.existsSync(path.join(singleCritTextCmp, 'compare.snapshot.json'))
      || !fs.existsSync(path.join(singleCritTextCmp, 'comparison.json'))
      || !fs.existsSync(path.join(singleCritTextCmp, 'summary.json'))
      || !fs.existsSync(path.join(singleCritTextCmp, 'reveal-map.json'))
      || critTextMatches < 2
      || JSON.stringify(critTextReceipt).includes('基线对照')) {
      throw new AssertionFailure('E22c1 compare --criteria inline text did not forward criteria to both judge orders or leaked source labels', {
        critTextReceipt,
        critTextMatches,
      });
    }
    const critResumeMismatch = devEval('E22c2-compare-criteria-resume-mismatch', [
      'compare', single, '--resume', 'c-crit-text', '--criteria', 'Different criteria mismatch', '--dry-run',
    ], 2, shimEnv);
    if (critResumeMismatch.code !== 'resumeConfigMismatch') {
      throw new AssertionFailure('E22c2 compare --resume with changed --criteria must exit 2 resumeConfigMismatch', critResumeMismatch);
    }
    const critResumeMatch = devEval('E22c3-compare-criteria-resume-match', [
      'compare', single, '--resume', 'c-crit-text', '--criteria', critInlineText, '--dry-run',
    ], 0, shimEnv);
    if (critResumeMatch.estimatedCalls?.maxJudgeCalls !== 0) {
      throw new AssertionFailure('E22c3 compare --resume with matching --criteria expected 0 remaining judge calls', critResumeMatch);
    }
    const critFilePath = path.join(sandbox.root, 'compare-criteria.txt');
    const critFileContent = 'File-based rubric criterion CANARY_CRIT_FILE';
    fs.writeFileSync(critFilePath, critFileContent + '\n', 'utf8');
    const singleCritFileCmp = path.join(single, 'comparisons', 'c-crit-file');
    fs.rmSync(judgePromptLog, { force: true });
    const critFileReceipt = devEval('E22c4-compare-criteria-file-e2e', [
      'compare', single, '--compare-id', 'c-crit-file', '--criteria', critFilePath, '--no-reveal',
    ], 0, shimEnv);
    const critFileLog = fs.existsSync(judgePromptLog) ? fs.readFileSync(judgePromptLog, 'utf8') : '';
    const critFileMatches = critFileLog.split(critFileContent).length - 1;
    if (critFileReceipt.outputDir !== singleCritFileCmp
      || !fs.existsSync(path.join(singleCritFileCmp, 'comparison.json'))
      || critFileMatches < 2) {
      throw new AssertionFailure('E22c4 compare --criteria <file> did not read and forward file contents to judge prompts', {
        critFileReceipt,
        critFileMatches,
      });
    }
    const critDirPath = path.join(sandbox.root, 'CANARY-CRIT-DIR');
    fs.mkdirSync(critDirPath, { recursive: true });
    const critDirRes = execNode('E22c5-compare-criteria-dir-reject', ctx.cliEntry, [
      'dev', 'eval', 'compare', single, '--compare-id', 'c-crit-dir', '--criteria', critDirPath, '--dry-run', '--json',
    ], { env: emptyPathEnv, expectedExit: 2 });
    const critDirJson = JSON.parse(critDirRes.res.stdout);
    if (critDirJson.code !== 'invalidArguments'
      || (critDirRes.res.stdout + critDirRes.res.stderr).includes('CANARY-CRIT-DIR')) {
      throw new AssertionFailure('E22c5 compare --criteria directory must exit 2 invalidArguments without echoing path canary', critDirJson);
    }
    if (beforeSingleTrials !== snapshot([path.join(single, 'trials')])) {
      throw new AssertionFailure('E22c compare --criteria mutated frozen source trials');
    }

    const published = snapshot([singleCmp, cmp]);
    const defaultCrossCmp = devEval('E23-default-out-cache', ['compare', ...cross, '--no-reveal'], 0, shimEnv);
    if (!defaultCrossCmp.outputDir || !fs.existsSync(path.join(defaultCrossCmp.outputDir, '.aw-eval-cache-owner.json'))) {
      throw new AssertionFailure('E23-default-out-cache compare without --out did not write cache owner marker', defaultCrossCmp);
    }
    const cleanDry = devEval('E23-runs-clean-dry-run', ['runs', 'clean', '--older-than', '0s', '--dry-run'], 0, shimEnv);
    if (!Array.isArray(cleanDry.plannedDelete) || !cleanDry.plannedDelete.includes(defaultCrossCmp.outputDir)
      || !fs.existsSync(defaultCrossCmp.outputDir)) {
      throw new AssertionFailure('E23-runs-clean-dry-run did not plan to delete expired owned compare cache dir without mutating disk', cleanDry);
    }
    const cleanExec = devEval('E23b-runs-clean-execute', ['runs', 'clean', '--older-than', '0s'], 0, shimEnv);
    if (cleanExec.schemaVersion !== 'aw.eval-runs-clean.v1' || cleanExec.dryRun !== false
      || cleanExec.failedCount !== 0
      || !Array.isArray(cleanExec.deleted) || !cleanExec.deleted.includes(defaultCrossCmp.outputDir)
      || fs.existsSync(defaultCrossCmp.outputDir)) {
      throw new AssertionFailure('E23b-runs-clean-execute did not delete expired owned compare cache dir on disk', cleanExec);
    }
    for (const [id, args] of [
      ['duplicate-id', [single, '--compare-id', 'c1']],
      ['duplicate-out', [...cross, '--out', cmp]],
    ]) {
      const error = devEval('E23-' + id, ['compare', ...args], 2, shimEnv);
      if (error.code !== 'invalidArguments') throw new AssertionFailure('E23 ' + id, error);
    }
    if (published !== snapshot([singleCmp, cmp]) || beforeCross !== snapshot(cross)) {
      throw new AssertionFailure('E23 compare modified a source or overwrote published artifacts');
    }

    // E24-E26: offline pricing, blind report safety and read-only progress on published outputs.
    const pricing = devEval('E24-pricing-show', ['pricing', 'show', '--no-config']);
    if (pricing.exists !== false || pricing.overrideCount !== 0) {
      throw new AssertionFailure('E24 expected no pricing cache or overrides', pricing);
    }
    const blindConflict = devEval('E25-blind-breakdown', ['report', cmp, '--no-reveal', '--breakdown', 'suite'], 2);
    if (blindConflict.code !== 'invalidArguments') {
      throw new AssertionFailure('E25 blind report must reject breakdown', blindConflict);
    }
    const revealedBreakdown = devEval('E25b-revealed-breakdown', ['report', cmp, '--breakdown', 'suite']);
    if (!Array.isArray(revealedBreakdown.sources) || revealedBreakdown.sources.length !== 2
      || !Array.isArray(revealedBreakdown.breakdown) || revealedBreakdown.breakdown.length !== 1
      || revealedBreakdown.breakdown[0].dimension !== 'suite'
      || revealedBreakdown.breakdown[0].key !== 'regrade-suite'
      || revealedBreakdown.breakdown[0].totalPairs !== 1
      || revealedBreakdown.breakdown[0].validPairs !== 1
      || revealedBreakdown.breakdown[0].ties !== 1
      || revealedBreakdown.breakdown[0].netWinRate !== 0
      || revealedBreakdown.breakdown[0].signTestPValue !== null) {
      throw new AssertionFailure('E25b revealed report --breakdown suite mismatch', revealedBreakdown);
    }
    for (const [mode, dir, total] of [['run', single, trialRefs.length], ['compare', cmp, 1]]) {
      const before = snapshot([evalOutputs]);
      const status = devEval('E26-status-' + mode, ['status', dir]);
      if (status.mode !== mode || status.state !== 'completed' || status.total !== total
        || status.completed !== total || status.failed !== 0 || status.errored !== 0 || status.remaining !== 0
        || JSON.stringify(status.errorHistogram) !== '{}' || status.estimatedRemainingMs !== 0
        || ![status.elapsedMs, status.medianItemMs].every((ms) => Number.isFinite(ms) && ms >= 0)) {
        throw new AssertionFailure('E26 unexpected ' + mode + ' progress', status);
      }
      if (before !== snapshot([evalOutputs])) {
        throw new AssertionFailure('E26 status modified frozen outputs', mode);
      }
    }

    // E26b1-E26b3: Read-only reconcile against frozen runs (3d79d1059).
    const reconcileNoRun = devEval('E26b1-reconcile-missing-run-exit2', [
      'reconcile', '--plan', interactionPlan, '--no-config',
    ], 2);
    if (reconcileNoRun.code !== 'invalidArguments') {
      throw new AssertionFailure('E26b1 reconcile without --run must exit 2 invalidArguments', reconcileNoRun);
    }
    const beforeReconcileSingle = snapshot([single]);
    const reconcileCurrent = devEval('E26b2-reconcile-verified-current-readonly', [
      'reconcile', '--plan', interactionPlan, '--run', single, '--no-config',
    ], 0);
    if (reconcileCurrent.indexedAttempts !== 2
      || !Array.isArray(reconcileCurrent.rows) || reconcileCurrent.rows.length !== 2
      || !reconcileCurrent.rows.every((r) => r.status === 'VERIFIED_CURRENT' && r.matchedAttempts === 1 && r.regradableAttempts === 0 && r.requiredTrials === 1)
      || beforeReconcileSingle !== snapshot([single])) {
      throw new AssertionFailure('E26b2 reconcile VERIFIED_CURRENT mismatch or mutated frozen run', reconcileCurrent);
    }
    const gapPlanPath = path.join(sandbox.root, 'reconcile-gap-plan.json');
    const gapPlanObj = JSON.parse(fs.readFileSync(interactionPlan, 'utf8'));
    gapPlanObj.trials = 2;
    gapPlanObj.variants.push({ id: 'unrun', label: '未跑变体', subject: { kind: 'none' } });
    writeJson(gapPlanPath, gapPlanObj);
    const reconcileGap = devEval('E26b3-reconcile-stale-and-unrun-gap-readonly', [
      'reconcile', '--plan', gapPlanPath, '--run', single, '--no-config',
    ], 0);
    const staleRows = (reconcileGap.rows ?? []).filter((r) => r.status === 'STALE_NEED_RERUN');
    const unrunRows = (reconcileGap.rows ?? []).filter((r) => r.status === 'UNRUN_GAP');
    if (reconcileGap.indexedAttempts !== 2
      || staleRows.length !== 2
      || !staleRows.every((r) => r.matchedAttempts === 1 && r.requiredTrials === 2 && r.drifted?.includes('insufficientTrials'))
      || unrunRows.length !== 1
      || unrunRows[0]?.cellId !== 'unrun__offline'
      || unrunRows[0]?.matchedAttempts !== 0
      || beforeReconcileSingle !== snapshot([single])) {
      throw new AssertionFailure('E26b3 reconcile STALE_NEED_RERUN / UNRUN_GAP mismatch or mutated frozen run', reconcileGap);
    }

    // E27a-E27d: Strict --resume config lock on frozen run + explicit doctor --probe error/isolation boundaries.
    const resumeDryMatch = devEval('E27a-resume-dry-run-match', [
      'run', '--plan', interactionPlan, '--resume', single, '--no-config', '--no-pricing-fetch', '--dry-run',
    ], 0, shimEnv);
    if (resumeDryMatch.estimatedCalls?.subjectTrials !== 0) {
      throw new AssertionFailure('E27a completed run --resume --dry-run expected 0 remaining subjectTrials', resumeDryMatch);
    }
    const mutatedResumePlan = path.join(sandbox.root, 'mutated-resume-plan.json');
    const mutatedPlanObj = JSON.parse(fs.readFileSync(interactionPlan, 'utf8'));
    mutatedPlanObj.targets[0].agent.effort = 'high';
    writeJson(mutatedResumePlan, mutatedPlanObj);
    const resumeMismatch = devEval('E27b-resume-config-mismatch', [
      'run', '--plan', mutatedResumePlan, '--resume', single, '--no-config', '--dry-run',
    ], 2, shimEnv);
    if (resumeMismatch.code !== 'resumeConfigMismatch') {
      throw new AssertionFailure('E27b mutated --resume plan must exit 2 resumeConfigMismatch', resumeMismatch);
    }
    const probeUnknown = devEval('E27c-doctor-probe-unknown-preset', [
      'doctor', '--probe', 'nonexistent-preset', '--no-config',
    ], 2);
    if (probeUnknown.code !== 'unknownPreset') {
      throw new AssertionFailure('E27c doctor --probe unknown preset must exit 2 unknownPreset', probeUnknown);
    }
    const copilotHostSharedHome = path.join(sandbox.root, 'probe-copilot-host-shared');
    fs.mkdirSync(path.join(copilotHostSharedHome, '.copilot'), { recursive: true });
    writeJson(path.join(copilotHostSharedHome, '.copilot', 'config.json'), {
      loggedInUsers: [{ host: 'github.com', login: 'probe-tester' }],
    });
    const copilotProbeEnv = { ...emptyPathEnv, HOME: copilotHostSharedHome, USERPROFILE: copilotHostSharedHome };
    delete copilotProbeEnv.COPILOT_GITHUB_TOKEN;
    delete copilotProbeEnv.GH_TOKEN;
    delete copilotProbeEnv.GITHUB_TOKEN;
    const probeHostShared = devEval('E27d-doctor-probe-host-shared-reject', [
      'doctor', '--probe', 'acp/copilot:fake', '--no-config',
    ], 1, copilotProbeEnv);
    if (probeHostShared.ok !== false || probeHostShared.toolRoundTripOk !== false
      || !/isolated HOME/i.test(String(probeHostShared.diagnostic ?? ''))) {
      throw new AssertionFailure('E27d doctor --probe with host-shared Copilot login must fail with isolated HOME diagnostic', probeHostShared);
    }

    const report = {
      status: 'pass',
      stepCount: steps.length,
      steps,
    };
    writeJson(path.join(evidenceSubdir, 'eval-surface.json'), report);
    return report;
  } finally {
    cleanupResult = cleanupIsolatedSandbox(sandbox, ctx.runId, ctx.opts.keepSandbox);
    writeJson(path.join(evidenceSubdir, 'cleanup.json'), cleanupResult);
  }
}

async function runWebConsole(ctx) {
  const evidenceSubdir = path.join(ctx.evidenceDir, 'web-console');
  fs.mkdirSync(evidenceSubdir, { recursive: true });
  const sandbox = createIsolatedSandbox('aw-verify-ui-', ctx.runId, ctx.repoRoot);
  const steps = [];

  const execStep = (id, args, { cwd = sandbox.project, env = sandbox.env, input, expectedExit, expectedStatus, expectedCommand } = {}) => {
    const res = runCmd(process.execPath, [ctx.cliEntry, ...args], { cwd, env, input });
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
        `Step ${id} exited ${res.exitCode}, expected ${expectedExit}`,
        { record, stdout: res.stdout.slice(0, 1200), stderr: res.stderr.slice(0, 1200) },
      );
    }
    if (expectedStatus !== undefined && json?.status !== expectedStatus) {
      throw new AssertionFailure(
        `Step ${id} status="${json?.status}", expected "${expectedStatus}"`,
        { record, json },
      );
    }
    if (expectedCommand !== undefined && json?.command !== expectedCommand) {
      throw new AssertionFailure(
        `Step ${id} command="${json?.command}", expected "${expectedCommand}"`,
        { record, json },
      );
    }
    return { res, json, record };
  };

  const spawnUiNoOpen = (cwd, extraArgs = [], { cliEntry = ctx.cliEntry, env = sandbox.env } = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, 'ui', '--no-open', '--cwd', cwd, ...extraArgs], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let resolved = false;
    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        reject(new AssertionFailure('Timed out waiting for aw ui --no-open startup URL', { stdout, stderr }));
      }
    }, 30_000);
    const closed = new Promise((resolveClose) => {
      child.once('close', (code, signal) => resolveClose({ code, signal }));
    });
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      const firstLine = stdout.split(/\r?\n/u)[0]?.trim();
      if (!resolved && firstLine && /^http:\/\/127\.0\.0\.1:\d+\/#token=[\w-]+$/u.test(firstLine)) {
        resolved = true;
        clearTimeout(timer);
        resolve({ child, url: new URL(firstLine), closed, getLogs: () => ({ stdout, stderr }) });
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', (err) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.once('exit', (code, signal) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timer);
        reject(new AssertionFailure(`aw ui --no-open exited prematurely (${code}/${signal})`, { stdout, stderr }));
      }
    });
  });

  const runAbAsync = (session, args, { stdin, timeout = 45_000 } = {}) => new Promise((resolve, reject) => {
    const fullArgs = session ? ['--session', session, ...args] : args;
    const child = spawn('agent-browser', fullArgs, { stdio: ['pipe', 'pipe', 'pipe'], timeout });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new AssertionFailure(`U07 agent-browser ${args[0]} exited ${code}`, {
          args,
          stdout: stdout.slice(0, 1200),
          stderr: stderr.slice(0, 1200),
        }));
      } else {
        resolve(stdout);
      }
    });
    child.stdin.on('error', () => {});
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });

  let browserE2E = { status: 'skipped', reason: 'pass --browser to run real headless Chromium E2E' };
  let uiSession = null;
  let abSession = null;

  try {
    // Initialize isolated git project outside checkout
    const gitInit = runCmd('git', ['init', '-q'], { cwd: sandbox.project, env: sandbox.env });
    if (gitInit.exitCode !== 0) {
      throw new BlockedError(`git init failed in sandbox project: ${gitInit.stderr}`);
    }

    // U01: aw ui CLI entry boundaries (aw ui --json -> 2, non-TTY aw ui -> 3, invalid port -> 2)
    const uiJson = execStep('U01a-ui-json-exit2', ['ui', '--json'], {
      expectedExit: 2, expectedStatus: 'failed', expectedCommand: 'ui',
    });
    if (!uiJson.json.diagnostics.some((d) => d.code === 'invalidArguments')) {
      throw new AssertionFailure('U01a expected invalidArguments for aw ui --json', uiJson.json);
    }
    const uiNonTty = execStep('U01b-ui-nontty-exit3', ['ui'], { expectedExit: 3 });
    if (!uiNonTty.res.stderr.includes('--no-open')) {
      throw new AssertionFailure('U01b expected --no-open guidance on non-TTY aw ui', { stderr: uiNonTty.res.stderr });
    }
    execStep('U01c-ui-invalid-port-exit2', ['ui', '--no-open', '--port', '0'], { expectedExit: 2 });

    // U01d: Verify built CLI offline dev guides expose i18n, bilingual glossary, config patch, and dry-run
    const guideBasics = execStep('U01d1-dev-guide-plugin-basics', ['dev', 'guide', 'plugin-basics', '--json'], {
      expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.guide',
    });
    const guideConfig = execStep('U01d2-dev-guide-config', ['dev', 'guide', 'config', '--json'], {
      expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.guide',
    });
    const guideRelease = execStep('U01d3-dev-guide-catalog-release', ['dev', 'guide', 'catalog-release', '--json'], {
      expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.guide',
    });
    if (!String(guideBasics.json.data?.topic?.content).includes('aw.plugin-i18n.v1')
      || !String(guideBasics.json.data?.topic?.content).includes('Plugin source')
      || !String(guideConfig.json.data?.topic?.content).includes('aw.plugin-config-patch.v1')
      || !String(guideRelease.json.data?.topic?.content).includes('aw.cli-dry-run.v1')) {
      throw new AssertionFailure('U01d shipped dev guides missing i18n/glossary/config-patch/dry-run contracts');
    }

    // Seed isolated local Catalog with an i18n + presentation + sensitive config plugin
    const ws = path.join(sandbox.root, 'ui-ws');
    fs.mkdirSync(ws, { recursive: true });
    execStep('U02a-catalog-create', [
      'dev', 'catalog', 'create', '--workspace-root', ws,
      '--owner-name', 'AW Verify UI', '--display-name', 'AW Verify UI Catalog', '--json',
    ], { cwd: ws, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.create' });

    const pluginDir = path.join(ws, 'plugins', 'i18n-probe');
    fs.mkdirSync(path.join(pluginDir, '.agents-plugin', 'i18n'), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, 'skills', 'probe-skill', 'agents'), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'README.md'), '# I18n Probe\n', 'utf8');
    fs.writeFileSync(path.join(pluginDir, 'skills', 'probe-skill', 'README.md'), '# Probe Skill\n', 'utf8');
    fs.writeFileSync(
      path.join(pluginDir, 'skills', 'probe-skill', 'agents', 'openai.yaml'),
      'interface:\n  display_name: "Probe Skill"\n  short_description: "Verify web console and CLI protocol"\npolicy:\n  allow_implicit_invocation: true\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(pluginDir, 'skills', 'probe-skill', 'SKILL.md'),
      '---\nname: probe-skill\ndescription: Verify i18n, config patch, and dry-run\n---\n\nProbe body.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(pluginDir, 'scripts', 'config-suggestions.mjs'),
      `import { readFileSync } from 'node:fs';
const req = JSON.parse(readFileSync(0, 'utf8'));
const cfg = req.providerConfigValues ?? {};
const mode = typeof cfg.mode === 'string' && cfg.mode.length > 0 ? cfg.mode : 'default';
const executors = Array.isArray(cfg.executors) ? cfg.executors : [];
const items = [
  { value: 'tag-' + mode, title: 'Tag for ' + mode, source: 'dynamic' },
  ...executors
    .filter((e) => e && typeof e.key === 'string' && e.key.length > 0)
    .map((e) => ({ value: 'exec-' + e.key, title: 'Executor ' + (e.label || e.key), source: 'dynamic' })),
];
process.stdout.write(JSON.stringify({ schemaVersion: 2, status: 'ok', items }) + '\\n');
`,
      'utf8',
    );
    writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4,
      kind: 'host',
      name: 'i18n-probe',
      version: '0.1.0',
      description: 'Original English plugin description',
      platforms: ['generic', 'codex'],
      skills: './skills',
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
      interface: {
        displayName: 'I18n Probe',
        shortDescription: 'Original English short description',
        capabilities: ['Skills'],
      },
      i18n: {
        defaultLocale: 'en',
        locales: ['zh-CN'],
      },
      scripts: {
        config: {
          suggestions: {
            runner: 'node',
            path: './scripts/config-suggestions.mjs',
            timeoutMs: 10000,
          },
        },
      },
      config: {
        schemaVersion: 5,
        fields: {
          mode: {
            title: 'Execution Mode',
            type: 'string',
            required: false,
            default: 'fast',
            description: 'Mode description in English',
          },
          secretToken: {
            title: 'Secret Token',
            type: 'string',
            required: false,
            sensitive: true,
            description: 'Sensitive token description in English',
          },
          executors: {
            title: 'Executors',
            type: 'array',
            required: false,
            default: [{ key: 'beta', label: 'Beta' }],
            validation: { uniqueBy: 'key' },
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                key: { title: 'Key', type: 'string', required: true },
                label: { title: 'Label', type: 'string', required: true },
              },
            },
          },
        },
        presentation: {
          groups: [
            { id: 'general', title: 'General Settings', fields: ['mode', 'secretToken'] },
            { id: 'executors', title: 'Executors', fields: ['executors'] },
          ],
        },
      },
    });
    writeJson(path.join(pluginDir, '.agents-plugin', 'i18n', 'zh-CN.json'), {
      schemaVersion: 1,
      plugin: {
        displayName: '多语言探针',
        shortDescription: '中文简述',
        description: '中文插件说明',
      },
      config: {
        groups: {
          general: { title: '基础设置' },
          executors: { title: '执行器' },
        },
        fields: {
          mode: { title: '执行模式', description: '中文模式说明' },
          secretToken: { title: '密钥令牌' },
          executors: { title: '执行器列表' },
        },
      },
    });

    const consumerDir = path.join(ws, 'plugins', 'consumer-probe');
    fs.mkdirSync(path.join(consumerDir, '.agents-plugin', 'i18n'), { recursive: true });
    fs.mkdirSync(path.join(consumerDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(consumerDir, 'README.md'), '# Route Consumer\n', 'utf8');
    fs.writeFileSync(
      path.join(consumerDir, 'scripts', 'render.mjs'),
      `import { readFileSync } from 'node:fs';
const ctx = JSON.parse(readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
const vals = ctx.config?.values ?? {};
const preferredExecutor = vals.preferredExecutor ?? 'builtin';
const suggestedTag = vals.suggestedTag ?? 'tag-fast';
const allowed = new Set(ctx.allowedOutputKinds ?? []);
const components = allowed.has('skill') ? [{
  id: 'skill:route-skill',
  kind: 'skill',
  name: 'route-skill',
  content: {
    files: {
      'README.md': { text: '# Route Skill\\n' },
      'SKILL.md': {
        text: '---\\nname: route-skill\\ndescription: Rendered route skill\\n---\\n\\npreferredExecutor=' + preferredExecutor + '\\nsuggestedTag=' + suggestedTag + '\\n',
      },
    },
  },
}] : [];
process.stdout.write(JSON.stringify({ version: 3, components, omitted: [], unmet: [] }) + '\\n');
`,
      'utf8',
    );
    writeJson(path.join(consumerDir, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4,
      kind: 'host',
      name: 'consumer-probe',
      version: '0.1.0',
      description: 'Cross-plugin valueRef and suggestions consumer',
      platforms: ['generic'],
      dependencies: ['i18n-probe'],
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
      interface: {
        displayName: 'Route Consumer',
        shortDescription: 'Consumes executors from I18n Probe',
        capabilities: ['Skills'],
      },
      i18n: {
        defaultLocale: 'en',
        locales: ['zh-CN'],
      },
      artifacts: {
        configKeys: ['preferredExecutor', 'suggestedTag'],
      },
      scripts: {
        artifacts: {
          render: {
            runner: 'node',
            path: './scripts/render.mjs',
          },
        },
      },
      config: {
        schemaVersion: 5,
        fields: {
          preferredExecutor: {
            title: 'Preferred Executor',
            type: 'string',
            required: false,
            default: 'builtin',
            valueRef: {
              plugin: 'i18n-probe',
              field: 'executors',
              key: 'key',
              include: ['builtin'],
            },
          },
          suggestedTag: {
            title: 'Suggested Tag',
            type: 'string',
            required: false,
            default: 'tag-fast',
            suggestions: {
              plugin: 'i18n-probe',
              provider: 'mode-tags',
            },
          },
        },
      },
    });
    writeJson(path.join(consumerDir, '.agents-plugin', 'i18n', 'zh-CN.json'), {
      schemaVersion: 1,
      plugin: {
        displayName: '路由消费方',
        shortDescription: '跨插件引用执行器与动态建议',
        description: '跨插件引用执行器与动态建议',
      },
      config: {
        fields: {
          preferredExecutor: { title: '首选执行器' },
          suggestedTag: { title: '推荐标签' },
        },
      },
    });

    const longDescriptions = {
      en: 'Review changes across multiple repositories, identify dependencies between pending updates, and prepare a release checklist with verification steps and recovery instructions for each affected service.',
      'zh-CN': '汇总多个代码仓库中尚未发布的变更记录，梳理各项更新之间的依赖关系，并为每个受影响的服务生成包含验证步骤、风险提示和故障恢复说明的发布清单，方便团队成员在上线前逐项确认准备工作是否已经完成。',
    };
    const writeProbe = (name, manifest, displayName, description, zhName, zhDescription) => {
      const dir = path.join(ws, 'plugins', name);
      fs.mkdirSync(path.join(dir, '.agents-plugin', 'i18n'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'README.md'), `# ${displayName}\n`);
      writeJson(path.join(dir, '.agents-plugin', 'plugin.json'), {
        schemaVersion: 4,
        name,
        version: '0.1.0',
        description,
        interface: { displayName, shortDescription: description },
        marketplace: {
          category: 'workflow',
          strict: true,
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        },
        i18n: { defaultLocale: 'en', locales: ['zh-CN'] },
        ...manifest,
      });
      writeJson(path.join(dir, '.agents-plugin', 'i18n', 'zh-CN.json'), {
        schemaVersion: 1,
        plugin: { displayName: zhName, shortDescription: zhDescription, description: zhDescription },
      });
      return dir;
    };
    const longDir = writeProbe('long-desc-probe', {
      kind: 'host', platforms: ['generic'], skills: './skills',
    }, 'Release Checklist', longDescriptions.en, '发布清单', longDescriptions['zh-CN']);
    fs.cpSync(path.join(pluginDir, 'skills'), path.join(longDir, 'skills'), { recursive: true });

    const cmdDir = writeProbe('cmd-probe', {
      kind: 'command',
      config: {
        schemaVersion: 5,
        fields: {
          format: {
            title: 'Output Format',
            type: 'string',
            required: false,
            default: 'text',
          },
        },
      },
      command: {
        sourceDir: './commands',
        mode: 'static',
        runtimeConfig: {
          scope: 'common',
          keys: ['format'],
        },
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs' }] },
      },
    }, 'Command Probe', 'Run a local command', '命令探针', '运行本地命令');
    writeJson(path.join(cmdDir, '.agents-plugin', 'i18n', 'zh-CN.json'), {
      schemaVersion: 1,
      plugin: { displayName: '命令探针', shortDescription: '运行本地命令', description: '运行本地命令' },
      config: { fields: { format: { title: '输出格式' } } },
    });
    fs.mkdirSync(path.join(cmdDir, 'commands'));
    fs.writeFileSync(path.join(cmdDir, 'commands', 'run.mjs'), 'console.log("ok");\n');

    const grokPermDir = writeProbe('grok-perm-probe', {
      kind: 'host',
      platforms: ['generic', 'grok'],
      skills: './skills',
      requires: {
        aw: {
          capabilities: [
            'aw.managed-commands.v3',
            'aw.managed-commands-generic.v1',
            'aw.plugin-i18n.v1',
          ],
        },
      },
      command: {
        sourceDir: './commands',
        mode: 'static',
        routes: {
          subcommands: [{ name: 'ping', runner: 'node', entry: 'cli.mjs', args: ['ping'] }],
        },
      },
      extensions: {
        permissions: [
          {
            name: 'grok-perm-probe-read',
            allow: [{ argsPrefix: ['ping'] }],
          },
        ],
      },
    }, 'Grok Perm Probe', 'Verify project trust and permission details', 'Grok 权限探针', '验证项目授信与权限说明细节');
    fs.mkdirSync(path.join(grokPermDir, 'skills', 'grok-perm-skill'), { recursive: true });
    fs.writeFileSync(path.join(grokPermDir, 'skills', 'grok-perm-skill', 'README.md'), '# Grok Perm Skill\n', 'utf8');
    fs.writeFileSync(
      path.join(grokPermDir, 'skills', 'grok-perm-skill', 'SKILL.md'),
      '---\nname: grok-perm-skill\ndescription: Grok trust and permission probe skill\n---\n\nRun `{{aw.command}} ping`.\n',
      'utf8',
    );
    fs.mkdirSync(path.join(grokPermDir, 'commands'), { recursive: true });
    fs.writeFileSync(path.join(grokPermDir, 'commands', 'cli.mjs'), 'console.log("pong");\n', 'utf8');

    execStep('U02b-plugin-validate-i18n', [
      'dev', 'plugin', 'validate', pluginDir, '--workspace-root', ws, '--json',
    ], { cwd: ws, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.plugin.validate' });
    const builtCat = execStep('U02c-catalog-build', [
      'dev', 'catalog', 'build', '--workspace-root', ws, '--json',
    ], { cwd: ws, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.build' });
    const catalogOut = builtCat.json.data.outputRoot;

    // U03: --dry-run preflight on source add & plugin install (zero writes) + mutual exclusion with --yes
    const sourceDryRun = execStep('U03a-source-add-dry-run', [
      'source', 'add', 'ui-local', '--path', catalogOut, '--primary', '--dry-run', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });
    if (sourceDryRun.json.data?.dryRun !== true || sourceDryRun.json.data?.changed !== false) {
      throw new AssertionFailure('U03a source add --dry-run did not report dryRun: true, changed: false', sourceDryRun.json.data);
    }
    execStep('U03b-dry-run-yes-conflict', [
      'source', 'add', 'ui-local', '--path', catalogOut, '--dry-run', '--yes', '--json',
    ], { expectedExit: 2, expectedStatus: 'failed' });

    // Real source add + remove unactivated default official source + sync + enable generic
    execStep('U03c-source-add', [
      'source', 'add', 'ui-local', '--path', catalogOut, '--primary', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.add' });
    execStep('U03c2-source-remove-official', [
      'source', 'remove', 'official', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.remove' });
    execStep('U03d-source-sync', [
      'source', 'sync', 'ui-local', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });
    execStep('U03e-target-set-generic', [
      'target', 'set', 'generic', '--context', 'user', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.set' });

    const installDryRun = execStep('U03f-install-dry-run', [
      'plugin', 'install', 'ui-local/i18n-probe', '--scope', 'project', '--dry-run', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });
    const dryChanges = installDryRun.json.data?.changes;
    if (installDryRun.json.data?.dryRun !== true
      || !dryChanges
      || Object.values(dryChanges).some((v) => v !== 'none')
      || fs.existsSync(path.join(sandbox.project, '.agent-workflows', 'plugin-intents.json'))) {
      throw new AssertionFailure('U03f plugin install --dry-run must report dryRun: true, all changes none, and zero disk writes', installDryRun.json.data);
    }

    execStep('U03g-install-command', [
      'plugin', 'install', 'ui-local/cmd-probe', '--scope', 'user', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });

    // U04: --locale + direct configurable projection + config schema presentation projection
    const listZh = execStep('U04a-plugin-list-locale', [
      'plugin', 'list', '--locale', 'zh-CN', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.list' });
    const listZhItems = listZh.json.data?.items ?? [];
    const probeListItem = listZhItems.find((item) => item.pluginId === 'ui-local/i18n-probe');
    const cmdListItem = listZhItems.find((item) => item.pluginId === 'ui-local/cmd-probe');
    const longDescListItem = listZhItems.find((item) => item.pluginId === 'ui-local/long-desc-probe');
    if (!probeListItem
      || probeListItem.description !== '中文插件说明'
      || probeListItem.interface?.displayName !== '多语言探针'
      || probeListItem.i18n?.resolvedLocale !== 'zh-CN'
      || probeListItem.i18n?.fallbackUsed !== false
      || probeListItem.configurable !== true
      || cmdListItem?.configurable !== true
      || longDescListItem?.configurable !== false) {
      throw new AssertionFailure('U04a plugin list --locale zh-CN did not resolve localized metadata or direct configurable projection', {
        probeListItem,
        cmdListItem,
        longDescListItem,
      });
    }
    const listDefault = execStep('U04a2a-plugin-list-default-configurable', [
      'plugin', 'list', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.list' });
    const defaultItems = listDefault.json.data?.items ?? [];
    if (defaultItems.find((item) => item.pluginId === 'ui-local/i18n-probe')?.configurable !== true
      || defaultItems.find((item) => item.pluginId === 'ui-local/long-desc-probe')?.configurable !== false) {
      throw new AssertionFailure('U04a2a plugin list without --locale did not project configurable boolean', defaultItems);
    }
    const listRequested = execStep('U04a2b-plugin-list-requested-no-configurable', [
      'plugin', 'list', '--requested', '--scope', 'user', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.list' });
    const reqItems = listRequested.json.data?.items ?? [];
    if (!reqItems.some((item) => item.pluginId === 'ui-local/cmd-probe')
      || reqItems.some((item) => Object.hasOwn(item, 'configurable'))) {
      throw new AssertionFailure('U04a2b plugin list --requested must omit configurable', reqItems);
    }
    const schemaZh = execStep('U04b-config-schema-locale-presentation', [
      'plugin', 'config', 'schema', 'ui-local/i18n-probe', '--locale', 'zh-CN', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.schema' });
    const groups = schemaZh.json.data?.presentation?.groups;
    if (!Array.isArray(groups) || groups[0]?.title !== '基础设置'
      || schemaZh.json.data?.fields?.mode?.title !== '执行模式'
      || schemaZh.json.data?.i18n?.resolvedLocale !== 'zh-CN') {
      throw new AssertionFailure('U04b config schema --locale zh-CN missing localized presentation/fields', schemaZh.json.data);
    }
    execStep('U04c-invalid-locale-exit2', [
      'plugin', 'list', '--locale', 'BAD', '--json',
    ], { expectedExit: 2, expectedStatus: 'failed' });

    // U05a0: Zero-write implicit default profile before any config or profile write
    const profileListInitial = execStep('U05a0-profile-list-implicit-default', [
      'config', 'profile', 'list', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.list' });
    if (profileListInitial.json.data?.activeProfileId !== 'default'
      || !profileListInitial.json.data?.profiles?.some((p) => p.id === 'default' && p.active === true && p.isDefault === true && p.isImplicitDefault === true)
      || fs.existsSync(path.join(sandbox.env.AW_HOME, 'config-profiles'))) {
      throw new AssertionFailure('U05a0 expected zero-write implicit active default profile before any config/profile write', profileListInitial.json.data);
    }

    // U05: plugin config patch --value-stdin (atomic multi-key + sensitive zero plaintext echo)
    const secretVal = 'aw-verify-patch-secret-0x7711';
    const patchRes = execStep('U05a-config-patch-stdin', [
      'plugin', 'config', 'patch', 'ui-local/i18n-probe', '--context', 'user', '--value-stdin', '--json',
    ], {
      input: JSON.stringify({ set: { mode: 'thorough', secretToken: secretVal } }),
      expectedExit: 0,
      expectedStatus: 'success',
      expectedCommand: 'plugin.config.patch',
    });
    if (patchRes.res.stdout.includes(secretVal) || patchRes.res.stderr.includes(secretVal)) {
      throw new AssertionFailure('U05a config patch leaked sensitive value to stdout/stderr');
    }
    const configGet = execStep('U05b-config-get-redacted', [
      'plugin', 'config', 'get', 'ui-local/i18n-probe', '--context', 'user', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.get' });
    if (configGet.res.stdout.includes(secretVal)) {
      throw new AssertionFailure('U05b config get leaked sensitive plaintext');
    }
    execStep('U05c-config-patch-overlap-exit2', [
      'plugin', 'config', 'patch', 'ui-local/i18n-probe', '--context', 'user', '--value-stdin', '--json',
    ], {
      input: JSON.stringify({ set: { mode: 'fast' }, unset: ['mode'] }),
      expectedExit: 2,
      expectedStatus: 'failed',
    });

    // U05c2-U05c3: Atomic multi-layer config patch (aw.plugin-config-multilayer-patch.v1) + --platform conflict rejection
    const multiLayerPatch = execStep('U05c2-config-patch-multilayer', [
      'plugin', 'config', 'patch', 'ui-local/i18n-probe', '--context', 'user', '--value-stdin', '--json',
    ], {
      input: JSON.stringify({
        layers: {
          common: { set: { mode: 'thorough' } },
          platforms: { generic: { set: { mode: 'gen-override' } } },
        },
      }),
      expectedExit: 0,
      expectedStatus: 'success',
      expectedCommand: 'plugin.config.patch',
    });
    if (multiLayerPatch.res.stdout.includes(secretVal) || multiLayerPatch.res.stderr.includes(secretVal)) {
      throw new AssertionFailure('U05c2 multilayer config patch leaked sensitive value');
    }
    execStep('U05c3-config-patch-multilayer-platform-conflict-exit2', [
      'plugin', 'config', 'patch', 'ui-local/i18n-probe', '--context', 'user', '--platform', 'generic', '--value-stdin', '--json',
    ], {
      input: JSON.stringify({ layers: { common: { set: { mode: 'fast' } } } }),
      expectedExit: 2,
      expectedStatus: 'failed',
    });

    // Seed cross-plugin values & platform override, then install host plugins + apply command config so all 3 are healthy
    execStep('U05d-seed-provider-executors', [
      'plugin', 'config', 'set', 'ui-local/i18n-probe', 'executors',
      '--value-json', JSON.stringify([{ key: 'alpha', label: 'Alpha' }, { key: 'beta', label: 'Beta' }]),
      '--context', 'user', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.set' });
    execStep('U05e-seed-provider-generic-layer', [
      'plugin', 'config', 'get', 'ui-local/i18n-probe', '--platform', 'generic', '--context', 'user', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.get' });
    const genericLayerMode = steps.at(-1)?.status === 'success'
      ? JSON.parse(fs.readFileSync(path.join(evidenceSubdir, 'U05e-seed-provider-generic-layer.stdout.log'), 'utf8'))
        ?.data?.fields?.find?.((f) => f.key === 'mode')
      : null;
    if ((genericLayerMode?.effectiveValue ?? genericLayerMode?.value) !== 'gen-override') {
      throw new AssertionFailure('U05e multilayer patch did not persist generic platform layer mode=gen-override', genericLayerMode);
    }
    execStep('U05f-seed-consumer-config', [
      'plugin', 'config', 'patch', 'ui-local/consumer-probe', '--context', 'user', '--value-stdin', '--json',
    ], {
      input: JSON.stringify({ set: { preferredExecutor: 'alpha', suggestedTag: 'tag-thorough' } }),
      expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.patch',
    });
    execStep('U05g-seed-command-config-apply', [
      'plugin', 'config', 'set', 'ui-local/cmd-probe', 'format',
      '--value-json', JSON.stringify('json'), '--context', 'user', '--apply', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.set' });
    execStep('U05h-install-provider-consumer', [
      'plugin', 'install', 'ui-local/i18n-probe', 'ui-local/consumer-probe',
      '--scope', 'user', '--target', 'generic', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.install' });

    // U05i: Direct offline CLI coverage for stateful v2 `aw config profile` verbs
    // (list/save/copy/show/diff/edit/apply/update/delete + default/active protection).
    // Leaves live values & materialized default profile aligned for U06/U07/U07f.
    const profileListMaterialized = execStep('U05i0-profile-list-materialized-default', [
      'config', 'profile', 'list', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.list' });
    if (profileListMaterialized.json.data?.activeProfileId !== 'default'
      || !profileListMaterialized.json.data?.profiles?.some((p) => p.id === 'default' && p.active === true && p.isDefault === true && !p.isImplicitDefault && p.status === 'matched')
      || !fs.existsSync(path.join(sandbox.env.AW_HOME, 'config-profiles', '_state.json'))
      || !fs.existsSync(path.join(sandbox.env.AW_HOME, 'config-profiles', 'default.json'))) {
      throw new AssertionFailure('U05i0 expected config writes to auto-materialize active default profile on disk', profileListMaterialized.json.data);
    }
    const profileSave = execStep('U05i1-profile-save', [
      'config', 'profile', 'save', 'cli-smoke',
      '--name', 'CLI Smoke',
      '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.save' });
    const savedDoc = profileSave.json.data?.document;
    const savedCommonSet = savedDoc?.plugins?.['ui-local/i18n-probe']?.common?.set;
    if (profileSave.res.stdout.includes(secretVal) || profileSave.res.stderr.includes(secretVal)
      || savedDoc?.schemaVersion !== 2
      || savedCommonSet?.mode !== 'thorough'
      || Object.hasOwn(savedCommonSet ?? {}, 'secretToken')) {
      throw new AssertionFailure('U05i1 config profile save leaked sensitive field or missed mode=thorough', profileSave.json.data);
    }
    const profileCopy = execStep('U05i1b-profile-copy', [
      'config', 'profile', 'copy', 'cli-smoke', 'cli-smoke-copy',
      '--name', 'CLI Smoke Copy',
      '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.copy' });
    if (profileCopy.json.data?.document?.id !== 'cli-smoke-copy') {
      throw new AssertionFailure('U05i1b config profile copy failed to create cli-smoke-copy', profileCopy.json.data);
    }
    const profileList = execStep('U05i2-profile-list', [
      'config', 'profile', 'list', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.list' });
    if (profileList.json.data?.activeProfileId !== 'default'
      || !profileList.json.data?.profiles?.some((p) => p.id === 'cli-smoke' && p.status === 'matched' && p.active === false)) {
      throw new AssertionFailure('U05i2 config profile list did not report cli-smoke as matched non-active while default stays active', profileList.json.data);
    }
    const profileShow = execStep('U05i3-profile-show', [
      'config', 'profile', 'show', 'cli-smoke', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.show' });
    if (profileShow.res.stdout.includes(secretVal)
      || profileShow.json.data?.document?.plugins?.['ui-local/i18n-probe']?.common?.set?.mode !== 'thorough') {
      throw new AssertionFailure('U05i3 config profile show leaked secret or missed captured mode', profileShow.json.data);
    }
    const editedDocFast = structuredClone(savedDoc);
    editedDocFast.plugins['ui-local/i18n-probe'].common.set.mode = 'fast';
    const profileEditDry = execStep('U05i4-profile-edit-dry-run', [
      'config', 'profile', 'edit', 'cli-smoke', '--value-stdin', '--dry-run', '--json',
    ], {
      input: JSON.stringify(editedDocFast),
      expectedExit: 0,
      expectedStatus: 'success',
      expectedCommand: 'config.profile.edit',
    });
    if (profileEditDry.json.data?.dryRun !== true) {
      throw new AssertionFailure('U05i4 config profile edit --dry-run did not report dryRun: true', profileEditDry.json.data);
    }
    const profileShowAfterDryEdit = execStep('U05i4b-profile-show-unchanged-after-dry-edit', [
      'config', 'profile', 'show', 'cli-smoke', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.show' });
    if (profileShowAfterDryEdit.json.data?.document?.plugins?.['ui-local/i18n-probe']?.common?.set?.mode !== 'thorough') {
      throw new AssertionFailure('U05i4b config profile edit --dry-run mutated saved profile on disk', profileShowAfterDryEdit.json.data);
    }
    execStep('U05i5-profile-edit', [
      'config', 'profile', 'edit', 'cli-smoke', '--value-stdin', '--json',
    ], {
      input: JSON.stringify(editedDocFast),
      expectedExit: 0,
      expectedStatus: 'success',
      expectedCommand: 'config.profile.edit',
    });
    const profileApplyDry = execStep('U05i6-profile-apply-dry-run', [
      'config', 'profile', 'apply', 'cli-smoke', '--context', 'user', '--dry-run', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.apply' });
    if (profileApplyDry.json.data?.dryRun !== true) {
      throw new AssertionFailure('U05i6 config profile apply --dry-run did not report dryRun: true', profileApplyDry.json.data);
    }
    const liveBeforeApply = execStep('U05i6b-config-get-unchanged-after-dry-apply', [
      'plugin', 'config', 'get', 'ui-local/i18n-probe', '--context', 'user', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.get' });
    const modeFieldBefore = liveBeforeApply.json.data?.fields?.find?.((f) => f.key === 'mode') ?? liveBeforeApply.json.data?.fields?.mode;
    if ((modeFieldBefore?.effectiveValue ?? modeFieldBefore?.value) !== 'thorough') {
      throw new AssertionFailure('U05i6b config profile apply --dry-run mutated live config', liveBeforeApply.json.data);
    }
    execStep('U05i7a-profile-apply-real', [
      'config', 'profile', 'apply', 'cli-smoke', '--context', 'user', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.apply' });
    const liveAfterApply = execStep('U05i7b-config-get-after-profile-apply', [
      'plugin', 'config', 'get', 'ui-local/i18n-probe', '--context', 'user', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.get' });
    const modeFieldAfter = liveAfterApply.json.data?.fields?.find?.((f) => f.key === 'mode') ?? liveAfterApply.json.data?.fields?.mode;
    const secretFieldAfter = liveAfterApply.json.data?.fields?.find?.((f) => f.key === 'secretToken') ?? liveAfterApply.json.data?.fields?.secretToken;
    if ((modeFieldAfter?.effectiveValue ?? modeFieldAfter?.value) !== 'fast'
      || liveAfterApply.res.stdout.includes(secretVal)
      || (secretFieldAfter?.valueState ?? secretFieldAfter?.source) === 'unset') {
      throw new AssertionFailure('U05i7b config profile apply did not update mode=fast or disturbed sensitive secretToken', liveAfterApply.json.data);
    }
    const deleteDefaultProtected = execStep('U05i7c-delete-default-protected', [
      'config', 'profile', 'delete', 'default', '--yes', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'config.profile.delete' });
    if (!deleteDefaultProtected.json.diagnostics?.some((d) => d.code === 'profileDefaultProtected')) {
      throw new AssertionFailure('U05i7c deleting default profile must block with profileDefaultProtected', deleteDefaultProtected.json);
    }
    const deleteActiveProtected = execStep('U05i7d-delete-active-protected', [
      'config', 'profile', 'delete', 'cli-smoke', '--yes', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'config.profile.delete' });
    if (!deleteActiveProtected.json.diagnostics?.some((d) => d.code === 'profileActiveProtected')) {
      throw new AssertionFailure('U05i7d deleting active profile must block with profileActiveProtected', deleteActiveProtected.json);
    }
    execStep('U05i7e-profile-update-copy-from-smoke', [
      'config', 'profile', 'update', 'cli-smoke-copy', '--from', 'cli-smoke', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.update' });
    execStep('U05i7f-profile-apply-restore-default', [
      'config', 'profile', 'apply', 'default', '--context', 'user', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.apply' });
    const profileDeleteUnconfirmed = execStep('U05i8a-profile-delete-unconfirmed', [
      'config', 'profile', 'delete', 'cli-smoke', '--json',
    ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'config.profile.delete' });
    if (!profileDeleteUnconfirmed.json.diagnostics?.some((d) => d.code === 'confirmationRequired')) {
      throw new AssertionFailure('U05i8a config profile delete without --yes must block with confirmationRequired', profileDeleteUnconfirmed.json);
    }
    execStep('U05i8b-profile-delete-confirmed', [
      'config', 'profile', 'delete', 'cli-smoke', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.delete' });
    execStep('U05i8c-profile-delete-copy', [
      'config', 'profile', 'delete', 'cli-smoke-copy', '--yes', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.delete' });
    const profileListAfterDelete = execStep('U05i9-profile-list-default-only', [
      'config', 'profile', 'list', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.list' });
    if (profileListAfterDelete.json.data?.activeProfileId !== 'default'
      || profileListAfterDelete.json.data?.profiles?.length !== 1
      || profileListAfterDelete.json.data?.profiles?.[0]?.id !== 'default') {
      throw new AssertionFailure('U05i9 expected only active default profile after deleting temporary profiles', profileListAfterDelete.json.data);
    }

    // U05i10a-U05i10f: Fail-closed handling for v1/corrupt profile files and corrupt `_state.json`
    // (preserving exact disk bytes), plus `plugin config reset` recovery succeeding with `profileAutoSyncSkipped`.
    // Executed against a cloned isolated AW_HOME so sandbox.env.AW_HOME stays clean for U06/U07.
    const corruptAwHome = path.join(sandbox.root, 'aw-corrupt-profiles');
    fs.cpSync(sandbox.env.AW_HOME, corruptAwHome, { recursive: true });
    const corruptEnv = { ...sandbox.env, AW_HOME: corruptAwHome };
    const corruptProfilesDir = path.join(corruptAwHome, 'config-profiles');
    const v1ProfilePath = path.join(corruptProfilesDir, 'old-v1.json');
    const brokenProfilePath = path.join(corruptProfilesDir, 'broken.json');
    const v1ProfileBytes = JSON.stringify({ schemaVersion: 1, id: 'old-v1', name: 'Old V1', plugins: {} }) + '\n';
    const brokenProfileBytes = '{corrupt-profile-json\n';
    fs.writeFileSync(v1ProfilePath, v1ProfileBytes, 'utf8');
    fs.writeFileSync(brokenProfilePath, brokenProfileBytes, 'utf8');

    const v1CorruptList = execStep('U05i10a-v1-and-corrupt-profile-list', [
      'config', 'profile', 'list', '--json',
    ], { env: corruptEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.list' });
    const v1Summary = v1CorruptList.json.data?.profiles?.find((p) => p.id === 'old-v1');
    const brokenSummary = v1CorruptList.json.data?.profiles?.find((p) => p.id === 'broken');
    if (v1Summary?.status !== 'invalid' || v1Summary.invalidCode !== 'profileVersionUnsupported'
      || v1Summary.safeRegularFile !== true || v1Summary.canRebuildFromCurrent !== false
      || brokenSummary?.status !== 'invalid' || brokenSummary.invalidCode !== 'profileInvalid'
      || brokenSummary.safeRegularFile !== true || brokenSummary.canRebuildFromCurrent !== false
      || fs.readFileSync(v1ProfilePath, 'utf8') !== v1ProfileBytes
      || fs.readFileSync(brokenProfilePath, 'utf8') !== brokenProfileBytes) {
      throw new AssertionFailure('U05i10a v1/corrupt profiles were not flagged invalid/non-rebuildable or were modified on disk', {
        v1Summary,
        brokenSummary,
      });
    }

    const updateV1Refused = execStep('U05i10b-update-v1-refused-no-overwrite', [
      'config', 'profile', 'update', 'old-v1', '--from', 'current', '--yes', '--json',
    ], { env: corruptEnv, expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'config.profile.update' });
    if (!updateV1Refused.json.diagnostics?.some((d) => d.code === 'profileVersionUnsupported')
      || fs.readFileSync(v1ProfilePath, 'utf8') !== v1ProfileBytes) {
      throw new AssertionFailure('U05i10b updating v1 profile must block with profileVersionUnsupported without overwriting file', updateV1Refused.json);
    }

    // U05i10b2: Non-active damaged / v1 profiles can be explicitly deleted with --yes (005075b58)
    for (const [stepId, id, filePath] of [
      ['U05i10b2a-delete-non-active-damaged-broken', 'broken', brokenProfilePath],
      ['U05i10b2b-delete-non-active-v1', 'old-v1', v1ProfilePath],
    ]) {
      const delDamaged = execStep(stepId, [
        'config', 'profile', 'delete', id, '--yes', '--json',
      ], { env: corruptEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.delete' });
      if (delDamaged.json.data?.deleted !== true || fs.existsSync(filePath)) {
        throw new AssertionFailure(`${stepId} failed to delete non-active damaged profile ${id}`, delDamaged.json.data);
      }
    }

    // U05i10b3-U05i10b6: Safe regular damaged `default` profile rebuild from current (confirmation gated) + unsafe non-regular refusal (005075b58)
    const corruptDefaultPath = path.join(corruptProfilesDir, 'default.json');
    const corruptDefaultBytes = '{corrupt-default-json\n';
    fs.writeFileSync(corruptDefaultPath, corruptDefaultBytes, 'utf8');
    const showCorruptDefault = execStep('U05i10b3-show-corrupt-default-rebuildable', [
      'config', 'profile', 'show', 'default', '--json',
    ], { env: corruptEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.show' });
    if (showCorruptDefault.json.data?.status !== 'invalid'
      || showCorruptDefault.json.data?.invalidCode !== 'profileInvalid'
      || showCorruptDefault.json.data?.canEdit !== false
      || showCorruptDefault.json.data?.safeRegularFile !== true
      || showCorruptDefault.json.data?.canRebuildFromCurrent !== true) {
      throw new AssertionFailure('U05i10b3 damaged regular default.json must expose safeRegularFile=true and canRebuildFromCurrent=true', showCorruptDefault.json.data);
    }
    const rebuildDefaultDry = execStep('U05i10b4a-rebuild-default-dry-run', [
      'config', 'profile', 'update', 'default', '--from', 'current', '--dry-run', '--json',
    ], { env: corruptEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.update' });
    if (rebuildDefaultDry.json.data?.dryRun !== true
      || rebuildDefaultDry.json.data?.confirmation?.required !== true
      || !rebuildDefaultDry.json.data?.confirmation?.effects?.some((e) => e.code === 'replaceConfigProfile')
      || fs.readFileSync(corruptDefaultPath, 'utf8') !== corruptDefaultBytes) {
      throw new AssertionFailure('U05i10b4a rebuild default --dry-run failed confirmation preview or mutated disk file', rebuildDefaultDry.json.data);
    }
    const rebuildDefaultUnconfirmed = execStep('U05i10b4b-rebuild-default-unconfirmed-blocked', [
      'config', 'profile', 'update', 'default', '--from', 'current', '--json',
    ], { env: corruptEnv, expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'config.profile.update' });
    if (!rebuildDefaultUnconfirmed.json.diagnostics?.some((d) => d.code === 'confirmationRequired')
      || fs.readFileSync(corruptDefaultPath, 'utf8') !== corruptDefaultBytes) {
      throw new AssertionFailure('U05i10b4b rebuild default without --yes must block without overwriting file', rebuildDefaultUnconfirmed.json);
    }
    const rebuildDefaultOk = execStep('U05i10b5-rebuild-default-confirmed', [
      'config', 'profile', 'update', 'default', '--from', 'current', '--yes', '--json',
    ], { env: corruptEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.update' });
    const rebuiltDefaultDisk = JSON.parse(fs.readFileSync(corruptDefaultPath, 'utf8'));
    if (rebuildDefaultOk.res.stdout.includes(secretVal)
      || rebuiltDefaultDisk?.schemaVersion !== 2
      || rebuiltDefaultDisk?.id !== 'default'
      || rebuiltDefaultDisk?.plugins?.['ui-local/i18n-probe']?.common?.set?.mode !== 'thorough'
      || Object.hasOwn(rebuiltDefaultDisk?.plugins?.['ui-local/i18n-probe']?.common?.set ?? {}, 'secretToken')) {
      throw new AssertionFailure('U05i10b5 confirmed rebuild default did not restore clean v2 document or leaked secret', {
        data: rebuildDefaultOk.json.data,
        rebuiltDefaultDisk,
      });
    }
    const savedRebuiltDefaultBytes = fs.readFileSync(corruptDefaultPath, 'utf8');
    fs.rmSync(corruptDefaultPath, { force: true });
    fs.mkdirSync(corruptDefaultPath);
    const showUnsafeDefault = execStep('U05i10b6a-unsafe-default-dir-show', [
      'config', 'profile', 'show', 'default', '--json',
    ], { env: corruptEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.show' });
    if (showUnsafeDefault.json.data?.status !== 'invalid'
      || showUnsafeDefault.json.data?.safeRegularFile !== false
      || showUnsafeDefault.json.data?.canRebuildFromCurrent !== false) {
      throw new AssertionFailure('U05i10b6a non-regular directory default.json must set safeRegularFile=false and canRebuildFromCurrent=false', showUnsafeDefault.json.data);
    }
    execStep('U05i10b6b-unsafe-default-dir-rebuild-refused', [
      'config', 'profile', 'update', 'default', '--from', 'current', '--yes', '--json',
    ], { env: corruptEnv, expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'config.profile.update' });
    if (!fs.lstatSync(corruptDefaultPath).isDirectory()) {
      throw new AssertionFailure('U05i10b6b refused rebuild altered non-regular directory default.json');
    }
    fs.rmSync(corruptDefaultPath, { recursive: true, force: true });
    fs.writeFileSync(corruptDefaultPath, savedRebuiltDefaultBytes, 'utf8');

    const corruptStatePath = path.join(corruptProfilesDir, '_state.json');
    const corruptStateBytes = '{corrupt-state-json\n';
    fs.writeFileSync(corruptStatePath, corruptStateBytes, 'utf8');

    const corruptStateList = execStep('U05i10c-corrupt-state-list-fail-closed', [
      'config', 'profile', 'list', '--json',
    ], { env: corruptEnv, expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'config.profile.list' });
    if (!corruptStateList.json.diagnostics?.some((d) => d.code === 'profileStateInvalid')
      || fs.readFileSync(corruptStatePath, 'utf8') !== corruptStateBytes) {
      throw new AssertionFailure('U05i10c corrupt _state.json list must block with profileStateInvalid without overwriting state', corruptStateList.json);
    }

    const corruptStatePatch = execStep('U05i10d-corrupt-state-patch-fail-closed', [
      'plugin', 'config', 'patch', 'ui-local/i18n-probe', '--context', 'user', '--value-stdin', '--json',
    ], {
      env: corruptEnv,
      input: JSON.stringify({ set: { mode: 'fast' } }),
      expectedExit: 3,
      expectedStatus: 'blocked',
      expectedCommand: 'plugin.config.patch',
    });
    if (!corruptStatePatch.json.diagnostics?.some((d) => d.code === 'profileStateInvalid')
      || fs.readFileSync(corruptStatePath, 'utf8') !== corruptStateBytes) {
      throw new AssertionFailure('U05i10d corrupt _state.json patch must fail closed with profileStateInvalid without overwriting state', corruptStatePatch.json);
    }

    const resetUnderCorruptState = execStep('U05i10e-reset-succeeds-under-corrupt-state', [
      'plugin', 'config', 'reset', 'ui-local/i18n-probe', '--context', 'user', '--yes', '--json',
    ], { env: corruptEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.reset' });
    if (!resetUnderCorruptState.json.diagnostics?.some((d) => d.code === 'profileAutoSyncSkipped' && d.severity === 'warning')
      || fs.readFileSync(corruptStatePath, 'utf8') !== corruptStateBytes) {
      throw new AssertionFailure('U05i10e plugin config reset under corrupt _state.json must exit 0 with profileAutoSyncSkipped warning and preserve state bytes', resetUnderCorruptState.json);
    }

    const afterResetGet = execStep('U05i10f-verify-local-config-cleared-after-reset', [
      'plugin', 'config', 'get', 'ui-local/i18n-probe', '--context', 'user', '--json',
    ], { env: corruptEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.get' });
    const resetModeField = afterResetGet.json.data?.fields?.find?.((f) => f.key === 'mode');
    const resetSecretField = afterResetGet.json.data?.fields?.find?.((f) => f.key === 'secretToken');
    if (resetModeField?.valueState !== 'default' || resetModeField?.effectiveValue !== 'fast'
      || resetSecretField?.effectiveValue !== null) {
      throw new AssertionFailure('U05i10f local config was not cleared after reset under corrupt _state.json', afterResetGet.json.data);
    }

    // U05i11a-U05i11g: Stale-tolerant profile `apply` (no disk rewrite), 10th verb `aw config profile prune`
    // (--dry-run, confirmation gate, --yes redaction & disabled-layer preservation, no-op repeat), and CLI residual old-key unset + profile sync (005075b58).
    // Executed against a fresh cloned isolated AW_HOME so sandbox.env.AW_HOME stays clean for U06/U07.
    const stalePruneAwHome = path.join(sandbox.root, 'aw-stale-prune-profiles');
    fs.cpSync(sandbox.env.AW_HOME, stalePruneAwHome, { recursive: true });
    const stalePruneEnv = { ...sandbox.env, AW_HOME: stalePruneAwHome };
    const staleCanary = 'private-stale-canary-901';
    const storeLegacyCanary = 'private-store-legacy-772';
    execStep('U05i11a0-save-stale-profile-base', [
      'config', 'profile', 'save', 'stale-test', '--name', 'Stale Test', '--json',
    ], { env: stalePruneEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.save' });
    const staleProfilePath = path.join(stalePruneAwHome, 'config-profiles', 'stale-test.json');
    const staleDocObj = JSON.parse(fs.readFileSync(staleProfilePath, 'utf8'));
    staleDocObj.plugins['ui-local/i18n-probe'].common.set.mode = 'fast';
    staleDocObj.plugins['ui-local/i18n-probe'].common.set.legacyKey = staleCanary;
    staleDocObj.plugins['ui-local/i18n-probe'].platforms = {
      ...(staleDocObj.plugins['ui-local/i18n-probe'].platforms ?? {}),
      codex: { set: { mode: 'codex-kept' } },
    };
    const staleProfileBytes = JSON.stringify(staleDocObj, null, 2) + '\n';
    fs.writeFileSync(staleProfilePath, staleProfileBytes, 'utf8');

    const staleShow = execStep('U05i11a-stale-profile-show', [
      'config', 'profile', 'show', 'stale-test', '--json',
    ], { env: stalePruneEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.show' });
    if (staleShow.res.stdout.includes(staleCanary) || staleShow.res.stderr.includes(staleCanary)
      || staleShow.json.data?.status !== 'drifted'
      || staleShow.json.data?.obsoleteCount !== 1
      || staleShow.json.data?.inactiveLayerCount !== 1
      || staleShow.json.data?.blockingIssueCount !== 0
      || staleShow.json.data?.prunableIssueCount !== 1
      || !staleShow.json.data?.issues?.some((i) => i.kind === 'unknownField' && i.fieldKey === 'legacyKey')
      || !staleShow.json.data?.issues?.some((i) => i.kind === 'layerDisabled' && i.layer === 'codex')
      || staleShow.json.data?.document?.plugins?.['ui-local/i18n-probe']?.common?.set?.legacyKey !== '[redacted]') {
      throw new AssertionFailure('U05i11a stale profile show did not report obsolete/inactive counts or leaked stale canary', staleShow.json.data);
    }

    const staleApply = execStep('U05i11b-stale-tolerant-apply-no-rewrite', [
      'config', 'profile', 'apply', 'stale-test', '--context', 'user', '--yes', '--json',
    ], { env: stalePruneEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.apply' });
    const staleLiveAfterApply = execStep('U05i11b2-config-get-after-stale-apply', [
      'plugin', 'config', 'get', 'ui-local/i18n-probe', '--context', 'user', '--json',
    ], { env: stalePruneEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'plugin.config.get' });
    const staleAppliedMode = staleLiveAfterApply.json.data?.fields?.find?.((f) => f.key === 'mode');
    const staleAppliedSecret = staleLiveAfterApply.json.data?.fields?.find?.((f) => f.key === 'secretToken');
    if (staleApply.res.stdout.includes(staleCanary) || staleApply.res.stderr.includes(staleCanary)
      || fs.readFileSync(staleProfilePath, 'utf8') !== staleProfileBytes
      || staleAppliedMode?.effectiveValue !== 'fast'
      || staleAppliedSecret?.valueState === 'unset') {
      throw new AssertionFailure('U05i11b stale-tolerant apply modified saved profile file on disk, missed live mode=fast, or disturbed secretToken', {
        apply: staleApply.json.data,
        staleAppliedMode,
        staleAppliedSecret,
      });
    }

    const pruneDry = execStep('U05i11c-profile-prune-dry-run', [
      'config', 'profile', 'prune', 'stale-test', '--dry-run', '--json',
    ], { env: stalePruneEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.prune' });
    if (pruneDry.res.stdout.includes(staleCanary) || pruneDry.res.stderr.includes(staleCanary)
      || pruneDry.json.data?.dryRun !== true
      || pruneDry.json.data?.confirmation?.required !== true
      || !pruneDry.json.data?.confirmation?.effects?.some((e) => e.code === 'pruneConfigProfile')
      || !pruneDry.json.data?.removedIssues?.some((i) => i.kind === 'unknownField' && i.fieldKey === 'legacyKey')
      || !pruneDry.json.data?.preservedInactiveLayers?.some((l) => l.pluginId === 'ui-local/i18n-probe' && l.layer === 'codex')
      || (pruneDry.json.data?.remainingBlockingIssues?.length ?? -1) !== 0
      || fs.readFileSync(staleProfilePath, 'utf8') !== staleProfileBytes) {
      throw new AssertionFailure('U05i11c config profile prune --dry-run failed preview/redaction/inactive-layer invariants or wrote disk', pruneDry.json.data);
    }

    const pruneUnconfirmed = execStep('U05i11d-profile-prune-unconfirmed-blocked', [
      'config', 'profile', 'prune', 'stale-test', '--json',
    ], { env: stalePruneEnv, expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'config.profile.prune' });
    if (!pruneUnconfirmed.json.diagnostics?.some((d) => d.code === 'confirmationRequired')
      || fs.readFileSync(staleProfilePath, 'utf8') !== staleProfileBytes) {
      throw new AssertionFailure('U05i11d config profile prune without --yes must block with confirmationRequired and leave file untouched', pruneUnconfirmed.json);
    }

    const pruneConfirmed = execStep('U05i11e-profile-prune-confirmed', [
      'config', 'profile', 'prune', 'stale-test', '--yes', '--json',
    ], { env: stalePruneEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.prune' });
    const prunedDiskDoc = JSON.parse(fs.readFileSync(staleProfilePath, 'utf8'));
    const staleStorePath = path.join(stalePruneAwHome, 'plugin-config', 'ui-local', 'i18n-probe', 'config.json');
    const staleStoreAfterPrune = JSON.parse(fs.readFileSync(staleStorePath, 'utf8'));
    if (pruneConfirmed.res.stdout.includes(staleCanary) || pruneConfirmed.res.stderr.includes(staleCanary)
      || pruneConfirmed.res.stdout.includes(secretVal)
      || !pruneConfirmed.json.data?.removedIssues?.some((i) => i.kind === 'unknownField' && i.fieldKey === 'legacyKey')
      || !pruneConfirmed.json.data?.preservedInactiveLayers?.some((l) => l.pluginId === 'ui-local/i18n-probe' && l.layer === 'codex')
      || Object.hasOwn(prunedDiskDoc?.plugins?.['ui-local/i18n-probe']?.common?.set ?? {}, 'legacyKey')
      || prunedDiskDoc?.plugins?.['ui-local/i18n-probe']?.common?.set?.mode !== 'fast'
      || prunedDiskDoc?.plugins?.['ui-local/i18n-probe']?.platforms?.codex?.set?.mode !== 'codex-kept'
      || staleStoreAfterPrune?.common?.secretToken !== secretVal) {
      throw new AssertionFailure('U05i11e confirmed config profile prune failed disk cleanup, inactive-layer preservation, redaction, or secret retention', {
        data: pruneConfirmed.json.data,
        prunedDiskDoc,
      });
    }

    const pruneNoop = execStep('U05i11f-profile-prune-noop', [
      'config', 'profile', 'prune', 'stale-test', '--json',
    ], { env: stalePruneEnv, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'config.profile.prune' });
    if ((pruneNoop.json.data?.removedIssues?.length ?? -1) !== 0
      || pruneNoop.json.data?.confirmation?.required !== false) {
      throw new AssertionFailure('U05i11f second prune on clean profile must be a zero-confirmation no-op', pruneNoop.json.data);
    }

    // U05i11g: Residual old key in live Store + active profile: reject set, succeed unset + sync active profile with zero canary leak
    const storeBeforeUnset = JSON.parse(fs.readFileSync(staleStorePath, 'utf8'));
    storeBeforeUnset.common.legacyStoreKey = storeLegacyCanary;
    fs.writeFileSync(staleStorePath, JSON.stringify(storeBeforeUnset, null, 2) + '\n', 'utf8');
    prunedDiskDoc.plugins['ui-local/i18n-probe'].common.set.legacyStoreKey = storeLegacyCanary;
    fs.writeFileSync(staleProfilePath, JSON.stringify(prunedDiskDoc, null, 2) + '\n', 'utf8');
    execStep('U05i11g1-residual-key-set-rejected', [
      'plugin', 'config', 'patch', 'ui-local/i18n-probe', '--context', 'user', '--value-stdin', '--json',
    ], {
      env: stalePruneEnv,
      input: JSON.stringify({ layers: { common: { set: { legacyStoreKey: 'nope' } } } }),
      expectedExit: 2,
      expectedStatus: 'failed',
      expectedCommand: 'plugin.config.patch',
    });
    const unsetResidual = execStep('U05i11g2-residual-key-unset-and-profile-sync', [
      'plugin', 'config', 'patch', 'ui-local/i18n-probe', '--context', 'user', '--value-stdin', '--apply', '--yes', '--json',
    ], {
      env: stalePruneEnv,
      input: JSON.stringify({ layers: { common: { unset: ['legacyStoreKey'] } } }),
      expectedExit: 0,
      expectedStatus: 'success',
      expectedCommand: 'plugin.config.patch',
    });
    const storeAfterUnset = JSON.parse(fs.readFileSync(staleStorePath, 'utf8'));
    const profileAfterUnset = JSON.parse(fs.readFileSync(staleProfilePath, 'utf8'));
    if (unsetResidual.res.stdout.includes(storeLegacyCanary) || unsetResidual.res.stderr.includes(storeLegacyCanary)
      || Object.hasOwn(storeAfterUnset?.common ?? {}, 'legacyStoreKey')
      || storeAfterUnset?.common?.mode !== 'fast'
      || storeAfterUnset?.common?.secretToken !== secretVal
      || Object.hasOwn(profileAfterUnset?.plugins?.['ui-local/i18n-probe']?.common?.set ?? {}, 'legacyStoreKey')
      || profileAfterUnset?.plugins?.['ui-local/i18n-probe']?.common?.set?.mode !== 'fast') {
      throw new AssertionFailure('U05i11g2 unsetting residual key failed to clean Store + active profile or leaked canary', {
        data: unsetResidual.json.data,
        storeAfterUnset,
        profileAfterUnset,
      });
    }

    // U05j: Offline CLI coverage for `aw proxy show/set/unset` (aw.network-proxy.v1, 0600 file & credential redaction)
    const cliProxySecret = 'aw-verify-cli-proxy-secret-8821';
    const proxyShowInit = execStep('U05j1-proxy-show-initial', ['proxy', 'show', '--json'], {
      expectedExit: 0, expectedStatus: 'success', expectedCommand: 'proxy.show',
    });
    if (proxyShowInit.json.data?.global?.mode !== 'inherit'
      || Object.keys(proxyShowInit.json.data?.agents ?? {}).length !== 0) {
      throw new AssertionFailure('U05j1 initial proxy state must be global=inherit with empty agents', proxyShowInit.json.data);
    }
    const proxySetGlobal = execStep('U05j2-proxy-set-global-stdin', ['proxy', 'set', '--url-stdin', '--json'], {
      input: `http://alice:${cliProxySecret}@127.0.0.1:7890\n`,
      expectedExit: 0, expectedStatus: 'success', expectedCommand: 'proxy.set',
    });
    const proxyDiskPath = path.join(sandbox.env.AW_HOME, 'network-proxy.json');
    const proxyDiskStat = fs.lstatSync(proxyDiskPath);
    if (proxySetGlobal.res.stdout.includes(cliProxySecret) || proxySetGlobal.res.stderr.includes(cliProxySecret)
      || proxySetGlobal.json.data?.global?.mode !== 'custom'
      || proxySetGlobal.json.data?.global?.proxy?.url !== 'http://***@127.0.0.1:7890'
      || !proxyDiskStat.isFile() || proxyDiskStat.isSymbolicLink()
      || (process.platform !== 'win32' && (proxyDiskStat.mode & 0o777) !== 0o600)) {
      throw new AssertionFailure('U05j2 aw proxy set violated redaction or 0600 disk file invariant', proxySetGlobal.json.data);
    }
    const proxySetAgent = execStep('U05j3-proxy-set-agent-direct', [
      'proxy', 'set', '--agent', 'codex', '--mode', 'direct', '--json',
    ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'proxy.set' });
    if (proxySetAgent.json.data?.agents?.codex?.mode !== 'direct') {
      throw new AssertionFailure('U05j3 expected codex agent override mode=direct', proxySetAgent.json.data);
    }
    const proxyBadAgent = execStep('U05j4-proxy-reject-generic-agent', [
      'proxy', 'set', '--agent', 'generic', '--mode', 'direct', '--json',
    ], { expectedExit: 2, expectedStatus: 'failed', expectedCommand: 'proxy.set' });
    if (!proxyBadAgent.json.diagnostics?.some((d) => d.code === 'invalidOptionValue')) {
      throw new AssertionFailure('U05j4 aw proxy set --agent generic must fail with invalidOptionValue', proxyBadAgent.json);
    }
    const proxyUnsetAll = execStep('U05j5-proxy-unset-all', ['proxy', 'unset', '--all', '--json'], {
      expectedExit: 0, expectedStatus: 'success', expectedCommand: 'proxy.unset',
    });
    if (proxyUnsetAll.json.data?.global?.mode !== 'inherit'
      || Object.keys(proxyUnsetAll.json.data?.agents ?? {}).length !== 0) {
      throw new AssertionFailure('U05j5 aw proxy unset --all did not reset global and agent policies', proxyUnsetAll.json.data);
    }

    // U06: Start real aw ui --no-open loopback server, verify CSP/assets/auth/project paths/shutdown
    fs.writeFileSync(path.join(sandbox.project, 'ordinary-file.txt'), 'ordinary file\n', 'utf8');
    fs.mkdirSync(path.join(sandbox.project, 'visible-subdir'), { recursive: true });
    uiSession = await spawnUiNoOpen(sandbox.project);
    const token = uiSession.url.hash.slice('#token='.length);
    if (Buffer.from(token, 'base64url').length !== 32) {
      throw new AssertionFailure('U06a expected 32-byte base64url session token');
    }
    const authHeaders = { Authorization: `Bearer ${token}`, Origin: uiSession.url.origin };

    const rootPage = await fetch(uiSession.url.origin + '/');
    const rootHtml = await rootPage.text();
    const csp = rootPage.headers.get('content-security-policy') ?? '';
    if (rootPage.status !== 200
      || !csp.includes("default-src 'none'")
      || !csp.includes("script-src 'self'")
      || rootHtml.includes('have not been built yet')) {
      throw new AssertionFailure('U06b root / did not serve built web-ui HTML with strict CSP', {
        status: rootPage.status,
        csp,
        htmlSnippet: rootHtml.slice(0, 300),
      });
    }
    steps.push({ id: 'U06b-root-static-csp', status: 'pass', httpStatus: rootPage.status });

    const unauthRes = await fetch(uiSession.url.origin + '/api/bootstrap');
    const badOriginRes = await fetch(uiSession.url.origin + '/api/bootstrap', {
      headers: { ...authHeaders, Origin: 'null' },
    });
    const bootRes = await fetch(uiSession.url.origin + '/api/bootstrap', { headers: authHeaders });
    const bootJson = await bootRes.json();
    if (unauthRes.status !== 401
      || badOriginRes.status !== 403
      || bootRes.status !== 200
      || bootRes.headers.get('cache-control') !== 'no-store'
      || bootRes.headers.get('x-content-type-options') !== 'nosniff'
      || !bootJson?.cli?.version) {
      throw new AssertionFailure('U06c /api/bootstrap auth/header/payload contract failed', {
        unauth: unauthRes.status,
        badOrigin: badOriginRes.status,
        boot: bootRes.status,
        bootJson,
      });
    }
    steps.push({ id: 'U06c-api-auth-bootstrap', status: 'pass', cliVersion: bootJson.cli.version });

    const fsListRes = await fetch(
      `${uiSession.url.origin}/api/fs/list?path=${encodeURIComponent(sandbox.project)}`,
      { headers: authHeaders },
    );
    const fsListJson = await fsListRes.json();
    const resolveProjectPath = (name) => fetch(uiSession.url.origin + '/api/projects/resolve', {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: path.join(sandbox.project, name), addedVia: 'manual' }),
    });
    const fileRes = await resolveProjectPath('ordinary-file.txt');
    const projectRes = await resolveProjectPath('visible-subdir');
    if (fsListRes.status !== 404 || fsListJson.code !== 'notFound'
      || fileRes.status !== 400 || (await fileRes.json()).code !== 'notADirectory'
      || projectRes.status !== 200 || (await projectRes.json()).activeProjectRoot !== fs.realpathSync(sandbox.project)) {
      throw new AssertionFailure('U06d retired /api/fs/list or project path validation failed', {
        listing: fsListRes.status, fsListJson, file: fileRes.status, project: projectRes.status,
      });
    }
    steps.push({ id: 'U06d-fs-list-not-found-and-project-resolution', status: 'pass' });

    // U06d1: Loopback HTTP /api/plugins projects configurable directly from CLI plugin list (0965963af)
    const pluginsApiRes = await fetch(uiSession.url.origin + '/api/plugins?locale=zh-CN', { headers: authHeaders });
    const pluginsApiJson = await pluginsApiRes.json();
    const apiPluginItems = pluginsApiJson?.list?.result?.data?.items ?? [];
    if (pluginsApiRes.status !== 200
      || apiPluginItems.find((item) => item.pluginId === 'ui-local/i18n-probe')?.configurable !== true
      || apiPluginItems.find((item) => item.pluginId === 'ui-local/cmd-probe')?.configurable !== true
      || apiPluginItems.find((item) => item.pluginId === 'ui-local/long-desc-probe')?.configurable !== false) {
      throw new AssertionFailure('U06d1 GET /api/plugins did not project configurable flags', {
        status: pluginsApiRes.status,
        apiPluginItems,
      });
    }
    steps.push({ id: 'U06d1-api-plugins-configurable', status: 'pass' });

    // U06d2-U06d4: Loopback HTTP /api/proxy GET & PUT with credential redaction and reset to inherit
    const uiProxySecret = 'aw-verify-ui-proxy-secret-9912';
    const proxyGetRes = await fetch(uiSession.url.origin + '/api/proxy', { headers: authHeaders });
    const proxyGetJson = await proxyGetRes.json();
    if (proxyGetRes.status !== 200 || proxyGetJson?.result?.data?.global?.mode !== 'inherit') {
      throw new AssertionFailure('U06d2 GET /api/proxy did not return initial inherit state', proxyGetJson);
    }
    steps.push({ id: 'U06d2-api-proxy-get', status: 'pass' });

    const proxyPutRes = await fetch(uiSession.url.origin + '/api/proxy', {
      method: 'PUT',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'custom', proxy: { url: `http://bob:${uiProxySecret}@127.0.0.1:7891` } }),
    });
    const proxyPutText = await proxyPutRes.text();
    const proxyPutJson = JSON.parse(proxyPutText);
    if (proxyPutRes.status !== 200 || proxyPutText.includes(uiProxySecret)
      || proxyPutJson?.result?.data?.global?.proxy?.url !== 'http://***@127.0.0.1:7891') {
      throw new AssertionFailure('U06d3 PUT /api/proxy failed or leaked proxy credentials', { status: proxyPutRes.status, proxyPutJson });
    }
    steps.push({ id: 'U06d3-api-proxy-put-redacted', status: 'pass' });

    const proxyResetRes = await fetch(uiSession.url.origin + '/api/proxy', {
      method: 'PUT',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'inherit' }),
    });
    const proxyResetJson = await proxyResetRes.json();
    if (proxyResetRes.status !== 200 || proxyResetJson?.result?.data?.global?.mode !== 'inherit') {
      throw new AssertionFailure('U06d4 PUT /api/proxy inherit reset failed', proxyResetJson);
    }
    steps.push({ id: 'U06d4-api-proxy-reset-inherit', status: 'pass' });

    // U06d5-U06d8: Loopback HTTP host-config recovery & reveal-folder fail-closed routes (5faae1d5b)
    const uiHostCfgSecret = 'aw-verify-ui-host-cfg-secret-8421';
    const uiCodexDir = path.join(sandbox.project, '.codex');
    const uiCodexPath = path.join(uiCodexDir, 'config.toml');
    const uiCodexBytes = `\naw[plugins."${uiHostCfgSecret}"]\n`;
    const uiCodexStalePath = path.join(uiCodexDir, 'stale.toml');
    fs.mkdirSync(uiCodexDir, { recursive: true });
    fs.writeFileSync(uiCodexPath, uiCodexBytes, 'utf8');
    try {
      const revealUnauth = await fetch(uiSession.url.origin + '/api/targets/host-config/reveal-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'codex', scope: 'project', context: 'project', projectRoot: sandbox.project, expectedPath: uiCodexStalePath }),
      });
      const revealBadOrigin = await fetch(uiSession.url.origin + '/api/targets/host-config/reveal-folder', {
        method: 'POST',
        headers: { ...authHeaders, Origin: 'null', 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'codex', scope: 'project', context: 'project', projectRoot: sandbox.project, expectedPath: uiCodexStalePath }),
      });
      const revealGeneric = await fetch(uiSession.url.origin + '/api/targets/host-config/reveal-folder', {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'generic', scope: 'user' }),
      });
      const revealStale = await fetch(uiSession.url.origin + '/api/targets/host-config/reveal-folder', {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'codex', scope: 'project', context: 'project', projectRoot: sandbox.project, expectedPath: uiCodexStalePath }),
      });
      const revealStaleJson = await revealStale.json();
      if (revealUnauth.status !== 401
        || revealBadOrigin.status !== 403
        || revealGeneric.status !== 400
        || revealStale.status !== 409
        || revealStaleJson?.code !== 'hostConfigPathMismatch') {
        throw new AssertionFailure('U06d5 /api/targets/host-config/reveal-folder auth/validation/stale boundaries failed', {
          unauth: revealUnauth.status,
          badOrigin: revealBadOrigin.status,
          generic: revealGeneric.status,
          stale: revealStale.status,
          revealStaleJson,
        });
      }
      steps.push({ id: 'U06d5-api-host-config-reveal-boundaries', status: 'pass' });

      const recoverPreviewRes = await fetch(uiSession.url.origin + '/api/targets/host-config/recover/preview', {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'codex', scope: 'project', context: 'project', projectRoot: sandbox.project, expectedPath: uiCodexPath }),
      });
      const recoverPreviewText = await recoverPreviewRes.text();
      const recoverPreviewJson = JSON.parse(recoverPreviewText);
      const previewData = recoverPreviewJson?.result?.data ?? {};
      if (recoverPreviewRes.status !== 200
        || recoverPreviewJson?.exitCode !== 0
        || recoverPreviewJson?.result?.status !== 'success'
        || previewData.slotStatus !== 'corrupted'
        || previewData.parseError?.line !== 2
        || !previewData.confirmation?.effects?.some((e) => e.code === 'recoverHostConfig')
        || recoverPreviewText.includes(uiHostCfgSecret)
        || fs.readFileSync(uiCodexPath, 'utf8') !== uiCodexBytes) {
        throw new AssertionFailure('U06d6 POST /api/targets/host-config/recover/preview failed or leaked secret', {
          status: recoverPreviewRes.status,
          recoverPreviewJson,
        });
      }
      steps.push({ id: 'U06d6-api-host-config-recover-preview', status: 'pass' });

      const recoverStaleRes = await fetch(uiSession.url.origin + '/api/targets/host-config/recover', {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'codex', scope: 'project', context: 'project', projectRoot: sandbox.project, expectedPath: uiCodexStalePath, yes: true }),
      });
      const recoverStaleJson = await recoverStaleRes.json();
      if (recoverStaleRes.status !== 200
        || recoverStaleJson?.exitCode !== 3
        || recoverStaleJson?.result?.status !== 'blocked'
        || !recoverStaleJson?.result?.diagnostics?.some((d) => d.code === 'hostConfigPathMismatch')
        || fs.readFileSync(uiCodexPath, 'utf8') !== uiCodexBytes) {
        throw new AssertionFailure('U06d7 POST /api/targets/host-config/recover stale expectedPath must block without modifying file', {
          status: recoverStaleRes.status,
          recoverStaleJson,
        });
      }
      steps.push({ id: 'U06d7-api-host-config-recover-stale-blocked', status: 'pass' });

      const recoverExecRes = await fetch(uiSession.url.origin + '/api/targets/host-config/recover', {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'codex', scope: 'project', context: 'project', projectRoot: sandbox.project, expectedPath: uiCodexPath, yes: true }),
      });
      const recoverExecText = await recoverExecRes.text();
      const recoverExecJson = JSON.parse(recoverExecText);
      const execData = recoverExecJson?.result?.data ?? {};
      const uiQuarantineRoot = path.join(sandbox.env.AW_HOME, 'quarantine', 'host-config');
      const uiBackupPath = execData.backupPath;
      const uiBackupInQuarantine = typeof uiBackupPath === 'string'
        && path.resolve(uiBackupPath).startsWith(path.resolve(uiQuarantineRoot) + path.sep);
      const uiBackupModeOk = process.platform === 'win32'
        || (typeof uiBackupPath === 'string' && fs.existsSync(uiBackupPath) && (fs.statSync(uiBackupPath).mode & 0o777) === 0o600);
      if (recoverExecRes.status !== 200
        || recoverExecJson?.exitCode !== 0
        || recoverExecJson?.result?.status !== 'success'
        || execData.quarantineStatus !== 'succeeded'
        || !uiBackupInQuarantine
        || !fs.existsSync(uiBackupPath)
        || fs.readFileSync(uiBackupPath, 'utf8') !== uiCodexBytes
        || !uiBackupModeOk
        || fs.existsSync(uiCodexPath)
        || recoverExecText.includes(uiHostCfgSecret)) {
        throw new AssertionFailure('U06d8 POST /api/targets/host-config/recover failed quarantine/0600/redaction verification', {
          status: recoverExecRes.status,
          recoverExecJson,
          uiBackupModeOk,
        });
      }
      steps.push({ id: 'U06d8-api-host-config-recover-quarantine', status: 'pass' });
    } finally {
      fs.rmSync(uiCodexDir, { recursive: true, force: true });
    }

    // U06d9-U06d10: Loopback HTTP /api/profiles/:id/prune/preview & NDJSON /api/profiles/:id/prune (005075b58)
    const httpPruneCanary = 'private-http-stale-619';
    const httpPrunePath = path.join(sandbox.env.AW_HOME, 'config-profiles', 'http-prune-probe.json');
    const defaultProfileForHttp = JSON.parse(fs.readFileSync(path.join(sandbox.env.AW_HOME, 'config-profiles', 'default.json'), 'utf8'));
    const httpPruneDoc = structuredClone(defaultProfileForHttp);
    httpPruneDoc.id = 'http-prune-probe';
    httpPruneDoc.name = 'HTTP Prune Probe';
    httpPruneDoc.plugins['ui-local/i18n-probe'].common.set.legacyHttpKey = httpPruneCanary;
    fs.writeFileSync(httpPrunePath, JSON.stringify(httpPruneDoc, null, 2) + '\n', 'utf8');
    try {
      const httpPrunePreviewRes = await fetch(uiSession.url.origin + '/api/profiles/http-prune-probe/prune/preview', {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const httpPrunePreviewText = await httpPrunePreviewRes.text();
      const httpPrunePreviewJson = JSON.parse(httpPrunePreviewText);
      if (httpPrunePreviewRes.status !== 200
        || httpPrunePreviewJson?.exitCode !== 0
        || httpPrunePreviewJson?.result?.data?.dryRun !== true
        || httpPrunePreviewJson?.result?.data?.confirmation?.required !== true
        || !httpPrunePreviewJson?.result?.data?.removedIssues?.some((i) => i.kind === 'unknownField' && i.fieldKey === 'legacyHttpKey')
        || httpPrunePreviewText.includes(httpPruneCanary)) {
        throw new AssertionFailure('U06d9 POST /api/profiles/:id/prune/preview failed contract or leaked canary', {
          status: httpPrunePreviewRes.status,
          httpPrunePreviewJson,
        });
      }
      steps.push({ id: 'U06d9-api-profile-prune-preview', status: 'pass' });

      const httpPruneExecRes = await fetch(uiSession.url.origin + '/api/profiles/http-prune-probe/prune', {
        method: 'POST',
        headers: { ...authHeaders, Accept: 'application/x-ndjson', 'Content-Type': 'application/json' },
        body: JSON.stringify({ yes: true }),
      });
      const httpPruneExecText = await httpPruneExecRes.text();
      const httpPruneEvents = httpPruneExecText.trim().split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
      const httpPruneFinal = httpPruneEvents.find((ev) => ev.event === 'result')?.receipt;
      const httpPrunedDisk = JSON.parse(fs.readFileSync(httpPrunePath, 'utf8'));
      if (httpPruneExecRes.status !== 200
        || httpPruneExecText.includes(httpPruneCanary)
        || !httpPruneEvents.some((ev) => ev.event === 'progress')
        || httpPruneFinal?.exitCode !== 0
        || httpPruneFinal?.result?.command !== 'config.profile.prune'
        || httpPruneFinal?.result?.data?.configWrite !== 'notStarted'
        || Object.hasOwn(httpPrunedDisk?.plugins?.['ui-local/i18n-probe']?.common?.set ?? {}, 'legacyHttpKey')) {
        throw new AssertionFailure('U06d10 POST /api/profiles/:id/prune NDJSON failed or leaked canary', {
          status: httpPruneExecRes.status,
          httpPruneEvents,
        });
      }
      steps.push({ id: 'U06d10-api-profile-prune-ndjson', status: 'pass' });
    } finally {
      fs.rmSync(httpPrunePath, { force: true });
    }

    // U06f1-U06f8: Isolated-prefix offline CLI self-update & aw ui restart-required / 409 write-block closed loop (285c5e2c9)
    // Uses a local 127.0.0.1 mock dist-tags registry + isolated npm-global fixture prefix (zero public network).
    const selfUpdateRoot = path.join(sandbox.root, 'self-update-prefix');
    const selfUpdateAwHome = path.join(sandbox.root, 'aw-self-update-home');
    const selfUpdateNodeModules = path.join(selfUpdateRoot, 'lib', 'node_modules');
    const selfUpdatePkgDir = path.join(selfUpdateNodeModules, '@lesliechan721', 'aw');
    const selfUpdateBinDir = path.join(selfUpdateRoot, 'bin');
    const selfUpdateManifestPath = path.join(selfUpdatePkgDir, 'package.json');
    const selfUpdateEntry = path.join(selfUpdatePkgDir, 'dist', 'index.js');
    const selfUpdateInstallLog = path.join(selfUpdateRoot, 'install.log');
    const selfUpdateRootFile = path.join(selfUpdateRoot, 'root.txt');
    const cliPkgRoot = path.join(ctx.repoRoot, 'packages', 'cli');
    fs.mkdirSync(selfUpdatePkgDir, { recursive: true });
    fs.mkdirSync(selfUpdateBinDir, { recursive: true });
    fs.mkdirSync(selfUpdateAwHome, { recursive: true });
    const writeSelfUpdateVersion = (ver) => writeJson(selfUpdateManifestPath, {
      name: '@lesliechan721/aw',
      version: ver,
      type: 'module',
      bin: { aw: 'dist/index.js' },
    });
    writeSelfUpdateVersion('1.0.0');
    fs.cpSync(path.join(cliPkgRoot, 'dist'), path.join(selfUpdatePkgDir, 'dist'), {
      recursive: true,
      filter: (src) => !src.endsWith('.map') && path.basename(src) !== 'plugins-dist',
    });
    fs.symlinkSync(
      path.join(cliPkgRoot, 'node_modules'),
      path.join(selfUpdatePkgDir, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    fs.writeFileSync(selfUpdateRootFile, selfUpdateNodeModules, 'utf8');
    const fakeNpmSource = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = process.env;
if (args[0] === 'root' && args.includes('-g')) {
  process.stdout.write(fs.readFileSync(env.AW_VERIFY_ROOT_FILE, 'utf8') + '\\n');
} else {
  fs.appendFileSync(env.AW_VERIFY_INSTALL_LOG, JSON.stringify({ args, registry: env.npm_config_registry }) + '\\n');
  const spec = args.find((a) => a.startsWith('@lesliechan721/aw@'));
  if (!spec) process.exit(1);
  const pkg = JSON.parse(fs.readFileSync(env.AW_VERIFY_MANIFEST, 'utf8'));
  pkg.version = spec.split('@').at(-1);
  fs.writeFileSync(env.AW_VERIFY_MANIFEST, JSON.stringify(pkg));
}
`;
    if (process.platform === 'win32') {
      const npmDir = path.join(selfUpdateBinDir, 'node_modules', 'npm');
      const npmEntry = path.join(npmDir, 'bin', 'npm-cli.js');
      fs.mkdirSync(path.dirname(npmEntry), { recursive: true });
      writeJson(path.join(npmDir, 'package.json'), { name: 'npm', bin: { npm: 'bin/npm-cli.js' } });
      fs.writeFileSync(npmEntry, fakeNpmSource, 'utf8');
      const npmCmd = [
        ':: Created by npm, please don\'t edit manually.',
        '@ECHO OFF',
        '',
        'SETLOCAL',
        '',
        'SET "NODE_EXE=%~dp0\\node.exe"',
        'IF NOT EXIST "%NODE_EXE%" (',
        '  SET "NODE_EXE=node"',
        ')',
        '',
        'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
        'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
        'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
        '  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"',
        ')',
        'IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (',
        '  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"',
        ')',
        '',
        '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
        '',
      ].join('\r\n');
      fs.writeFileSync(path.join(selfUpdateBinDir, 'npm.cmd'), npmCmd, 'utf8');
    } else {
      const fakeNpmPath = path.join(selfUpdateBinDir, 'npm');
      fs.writeFileSync(fakeNpmPath, fakeNpmSource, { mode: 0o755 });
    }

    const mockRegistryRequests = [];
    const mockRegistryServer = http.createServer((req, res) => {
      mockRegistryRequests.push(req.url ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ latest: '1.2.0', beta: '2.0.0-beta.1' }));
    });
    mockRegistryServer.listen(0, '127.0.0.1');
    await once(mockRegistryServer, 'listening');
    const mockRegAddr = mockRegistryServer.address();
    let updateUiSession = null;
    try {
      if (!mockRegAddr || typeof mockRegAddr === 'string') {
        throw new AssertionFailure('U06f failed to bind local mock npm registry on 127.0.0.1');
      }
      const mockRegistryUrl = `http://127.0.0.1:${mockRegAddr.port}/mirror/`;
      const selfUpdateEnv = {
        ...Object.fromEntries(
          Object.entries(sandbox.env).filter(([k]) => !/^(?:path|ci|aw_no_update_check|.*proxy|npm_config_registry)$/iu.test(k)),
        ),
        AW_HOME: selfUpdateAwHome,
        PATH: [selfUpdateBinDir, path.dirname(process.execPath)].join(path.delimiter),
        npm_config_registry: mockRegistryUrl,
        NO_PROXY: '127.0.0.1',
        AW_VERIFY_ROOT_FILE: selfUpdateRootFile,
        AW_VERIFY_INSTALL_LOG: selfUpdateInstallLog,
        AW_VERIFY_MANIFEST: selfUpdateManifestPath,
      };
      const execSelfUpdate = async (id, args, { expectedExit, expectedStatus, expectedCommand } = {}) => {
        const startedAt = Date.now();
        const res = await new Promise((resolveCmd, rejectCmd) => {
          const child = spawn(process.execPath, [selfUpdateEntry, ...args], {
            cwd: sandbox.project,
            env: selfUpdateEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
          child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
          const timer = setTimeout(() => {
            try { child.kill('SIGTERM'); } catch { /* ignore */ }
            rejectCmd(new AssertionFailure(`Step ${id} timed out after 30000ms`, { stdout: stdout.slice(0, 800), stderr: stderr.slice(0, 800) }));
          }, 30_000);
          child.once('error', (err) => { clearTimeout(timer); rejectCmd(err); });
          child.once('close', (code, signal) => {
            clearTimeout(timer);
            resolveCmd({ exitCode: code ?? (signal ? 1 : 0), signal, stdout, stderr, durationMs: Date.now() - startedAt });
          });
        });
        fs.writeFileSync(path.join(evidenceSubdir, `${id}.stdout.log`), res.stdout, 'utf8');
        fs.writeFileSync(path.join(evidenceSubdir, `${id}.stderr.log`), res.stderr, 'utf8');
        const json = args.includes('--json') ? parseStrictJsonEnvelope(id, res) : null;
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
          throw new AssertionFailure(`Step ${id} exited ${res.exitCode}, expected ${expectedExit}`, {
            record,
            stdout: res.stdout.slice(0, 1000),
            stderr: res.stderr.slice(0, 1000),
          });
        }
        if (expectedStatus !== undefined && json?.status !== expectedStatus) {
          throw new AssertionFailure(`Step ${id} status="${json?.status}", expected "${expectedStatus}"`, { record, json });
        }
        if (expectedCommand !== undefined && json?.command !== expectedCommand) {
          throw new AssertionFailure(`Step ${id} command="${json?.command}", expected "${expectedCommand}"`, { record, json });
        }
        return { res, json, record };
      };

      const suCachedMiss = await execSelfUpdate('U06f1a-self-update-check-cached-miss', [
        'self', 'update', 'check', '--cached', '--json',
      ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'self.update.check' });
      if (suCachedMiss.json.data?.cacheMiss !== true || suCachedMiss.json.data?.updateAvailable !== false || mockRegistryRequests.length !== 0) {
        throw new AssertionFailure('U06f1a cached check before fetch must miss offline without hitting registry', {
          data: suCachedMiss.json.data,
          mockRegistryRequests,
        });
      }

      const suLiveCheck = await execSelfUpdate('U06f1b-self-update-check-live', [
        'self', 'update', 'check', '--json',
      ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'self.update.check' });
      if (suLiveCheck.json.data?.currentVersion !== '1.0.0'
        || suLiveCheck.json.data?.latestVersion !== '1.2.0'
        || suLiveCheck.json.data?.updateAvailable !== true
        || suLiveCheck.json.data?.installMethod?.kind !== 'npm-global'
        || suLiveCheck.json.data?.installMethod?.upgradable !== true
        || mockRegistryRequests.length !== 1
        || mockRegistryRequests[0] !== '/mirror/-/package/@lesliechan721%2Faw/dist-tags') {
        throw new AssertionFailure('U06f1b live self update check failed version/installMethod/registry assertions', {
          data: suLiveCheck.json.data,
          mockRegistryRequests,
        });
      }

      const suCachedHit = await execSelfUpdate('U06f1c-self-update-check-cached-hit', [
        'self', 'update', 'check', '--cached', '--json',
      ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'self.update.check' });
      if (suCachedHit.json.data?.fromCache !== true || mockRegistryRequests.length !== 1) {
        throw new AssertionFailure('U06f1c cached self update check must serve from cache without extra registry request', {
          data: suCachedHit.json.data,
          mockRegistryRequests,
        });
      }

      await execSelfUpdate('U06f2a-self-update-dry-run-yes-mutex-exit2', [
        'self', 'update', 'apply', '--dry-run', '--yes', '--json',
      ], { expectedExit: 2, expectedStatus: 'failed', expectedCommand: 'self.update.apply' });
      const suDryRun = await execSelfUpdate('U06f2b-self-update-apply-dry-run', [
        'self', 'update', 'apply', '--dry-run', '--json',
      ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'self.update.apply' });
      if (suDryRun.json.data?.dryRun !== true || suDryRun.json.data?.upgraded !== false
        || suDryRun.json.data?.confirmation?.required !== true
        || fs.existsSync(selfUpdateInstallLog)) {
        throw new AssertionFailure('U06f2b self update apply --dry-run failed preview contract or invoked installer', suDryRun.json.data);
      }

      const suBlocked = await execSelfUpdate('U06f3-self-update-apply-no-yes-blocked', [
        'self', 'update', 'apply', '--json',
      ], { expectedExit: 3, expectedStatus: 'blocked', expectedCommand: 'self.update.apply' });
      if (!suBlocked.json.diagnostics?.some((d) => d.code === 'confirmationRequired')
        || !(suBlocked.json.nextActions ?? []).some((a) => a.kind === 'command' && a.requiresConfirmation === true)
        || fs.existsSync(selfUpdateInstallLog)) {
        throw new AssertionFailure('U06f3 self update apply without --yes must block with confirmationRequired and zero install log', suBlocked.json);
      }

      const suApplied = await execSelfUpdate('U06f4-self-update-apply-yes-progress', [
        'self', 'update', 'apply', '--yes', '--progress-jsonl', '--json',
      ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'self.update.apply' });
      const suFrames = suApplied.res.stderr.trim().split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
      const suStages = [...new Set(suFrames.map((f) => f.stage))];
      const suInstallEntries = fs.existsSync(selfUpdateInstallLog)
        ? fs.readFileSync(selfUpdateInstallLog, 'utf8').trim().split(/\r?\n/u).filter(Boolean).map((l) => JSON.parse(l))
        : [];
      const suDiskPkgAfter = JSON.parse(fs.readFileSync(selfUpdateManifestPath, 'utf8'));
      if (suApplied.json.data?.previousVersion !== '1.0.0'
        || suApplied.json.data?.targetVersion !== '1.2.0'
        || suApplied.json.data?.installedVersion !== '1.2.0'
        || suApplied.json.data?.upgraded !== true
        || suApplied.json.data?.restartRequired !== true
        || JSON.stringify(suStages) !== JSON.stringify(['preflight', 'install', 'verify'])
        || !suFrames.every((f) => f.protocol === 'aw.progress.v1' && f.operationKind === 'cli-update' && f.operationId === suApplied.json.data?.operationId)
        || suInstallEntries.length !== 1
        || !suInstallEntries[0]?.args?.includes('@lesliechan721/aw@1.2.0')
        || suInstallEntries[0]?.registry !== mockRegistryUrl
        || suDiskPkgAfter.version !== '1.2.0') {
        throw new AssertionFailure('U06f4 isolated-prefix self update apply failed progress/install-log/version assertions', {
          data: suApplied.json.data,
          suStages,
          suInstallEntries,
          suDiskPkgAfter,
        });
      }

      // Reset prefix to 1.0.0 and verify real aw ui /api/cli-update -> /api/cli-update/execute (NDJSON) -> restart-required & 409 cliRestartRequired write blocking
      writeSelfUpdateVersion('1.0.0');
      fs.rmSync(selfUpdateInstallLog, { force: true });
      fs.rmSync(path.join(selfUpdateAwHome, 'cli-update-cache.json'), { force: true });
      updateUiSession = await spawnUiNoOpen(sandbox.project, [], { cliEntry: selfUpdateEntry, env: selfUpdateEnv });
      const suToken = updateUiSession.url.hash.slice('#token='.length);
      const suAuthHeaders = { Authorization: `Bearer ${suToken}`, Origin: updateUiSession.url.origin };

      const uiCliCheckRes = await fetch(updateUiSession.url.origin + '/api/cli-update', { headers: suAuthHeaders });
      const uiCliCheckJson = await uiCliCheckRes.json();
      if (uiCliCheckRes.status !== 200
        || uiCliCheckJson?.exitCode !== 0
        || uiCliCheckJson?.result?.data?.currentVersion !== '1.0.0'
        || uiCliCheckJson?.result?.data?.latestVersion !== '1.2.0'
        || uiCliCheckJson?.result?.data?.runningServerVersion !== '1.0.0'
        || uiCliCheckJson?.result?.data?.restartRequired !== false
        || uiCliCheckJson?.result?.data?.upgradeState?.kind !== 'none') {
        throw new AssertionFailure('U06f5 GET /api/cli-update failed initial check contract', {
          status: uiCliCheckRes.status,
          uiCliCheckJson,
        });
      }
      steps.push({ id: 'U06f5-api-cli-update-check', status: 'pass' });

      const uiCliExecRes = await fetch(updateUiSession.url.origin + '/api/cli-update/execute', {
        method: 'POST',
        headers: {
          ...suAuthHeaders,
          Accept: 'application/x-ndjson',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ channel: 'auto', trigger: 'manual' }),
      });
      const uiCliExecRaw = await uiCliExecRes.text();
      const uiCliEvents = uiCliExecRaw.trim().split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
      const uiCliFinal = uiCliEvents.find((ev) => ev.event === 'result')?.receipt;
      if (uiCliExecRes.status !== 200
        || !uiCliEvents.some((ev) => ev.event === 'progress' && ev.operationKind === 'cli-update')
        || uiCliFinal?.exitCode !== 0
        || uiCliFinal?.result?.data?.upgraded !== true
        || uiCliFinal?.result?.data?.installedVersion !== '1.2.0'
        || uiCliFinal?.result?.data?.restartRequired !== true
        || JSON.parse(fs.readFileSync(selfUpdateManifestPath, 'utf8')).version !== '1.2.0') {
        throw new AssertionFailure('U06f6 POST /api/cli-update/execute NDJSON stream failed upgrade assertions', {
          status: uiCliExecRes.status,
          uiCliEvents,
        });
      }
      steps.push({ id: 'U06f6-api-cli-update-execute-ndjson', status: 'pass' });

      const reqCountBeforePostCheck = mockRegistryRequests.length;
      const postBootRes = await fetch(updateUiSession.url.origin + '/api/bootstrap', { headers: suAuthHeaders });
      const postBootJson = await postBootRes.json();
      const postCheckRes = await fetch(updateUiSession.url.origin + '/api/cli-update', { headers: suAuthHeaders });
      const postCheckJson = await postCheckRes.json();
      const blockedProxyWriteRes = await fetch(updateUiSession.url.origin + '/api/proxy', {
        method: 'PUT',
        headers: { ...suAuthHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'inherit' }),
      });
      const blockedProxyWriteJson = await blockedProxyWriteRes.json();
      const blockedSecondExecRes = await fetch(updateUiSession.url.origin + '/api/cli-update/execute', {
        method: 'POST',
        headers: { ...suAuthHeaders, Accept: 'application/x-ndjson', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const blockedSecondExecJson = await blockedSecondExecRes.json();
      if (postBootRes.status !== 200
        || postBootJson?.cli?.upgradeState?.kind !== 'restart-required'
        || postBootJson?.cli?.upgradeState?.installedVersion !== '1.2.0'
        || postCheckRes.status !== 200
        || postCheckJson?.result?.data?.restartRequired !== true
        || postCheckJson?.result?.data?.upgradeState?.kind !== 'restart-required'
        || mockRegistryRequests.length !== reqCountBeforePostCheck
        || blockedProxyWriteRes.status !== 409
        || blockedProxyWriteJson?.code !== 'cliRestartRequired'
        || blockedSecondExecRes.status !== 409
        || blockedSecondExecJson?.code !== 'cliRestartRequired') {
        throw new AssertionFailure('U06f7 post-upgrade restart-required state or 409 cliRestartRequired write-blocking failed', {
          postBootJson: postBootJson?.cli,
          postCheckJson: postCheckJson?.result?.data,
          blockedProxyWriteStatus: blockedProxyWriteRes.status,
          blockedProxyWriteJson,
          blockedSecondExecStatus: blockedSecondExecRes.status,
          blockedSecondExecJson,
        });
      }
      steps.push({ id: 'U06f7-api-cli-update-restart-required-409-guard', status: 'pass' });

      // U06f7b-U06f8: SSE /api/session/events presence, real POST /api/cli-update/restart IPC handoff (aw.ui.handoff.v1),
      // optional Chromium #restarted= toast once (no replay on reload), and shutdown of restarted child (e9adae6b3).
      const sseController = new AbortController();
      const sseRes = await fetch(updateUiSession.url.origin + '/api/session/events', {
        headers: suAuthHeaders,
        signal: sseController.signal,
      });
      const sseContentType = sseRes.headers.get('content-type') ?? '';
      const sseReader = sseRes.body?.getReader();
      if (sseRes.status !== 200 || !sseContentType.includes('text/event-stream') || !sseReader) {
        throw new AssertionFailure('U06f7b GET /api/session/events failed SSE handshake', {
          status: sseRes.status,
          sseContentType,
        });
      }
      const firstSseChunk = await sseReader.read();
      const firstSseText = new TextDecoder().decode(firstSseChunk.value ?? new Uint8Array());
      if (!firstSseText.includes(': connected')) {
        throw new AssertionFailure('U06f7b SSE stream missing initial ": connected" comment', { firstSseText });
      }
      steps.push({ id: 'U06f7b-api-session-events-sse', status: 'pass' });

      const restartRes = await fetch(updateUiSession.url.origin + '/api/cli-update/restart', {
        method: 'POST',
        headers: { ...suAuthHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      });
      const restartJson = await restartRes.json();
      const restartedUrl = typeof restartJson?.url === 'string' ? new URL(restartJson.url) : null;
      const restartedToken = restartedUrl?.hash.startsWith('#token=') ? restartedUrl.hash.slice('#token='.length) : '';
      if (restartRes.status !== 200
        || restartJson?.version !== '1.2.0'
        || !restartedUrl
        || !restartedToken
        || restartedUrl.port === updateUiSession.url.port
        || restartedToken === suToken) {
        throw new AssertionFailure('U06f7c POST /api/cli-update/restart failed IPC handoff contract', {
          status: restartRes.status,
          restartJson,
          oldPort: updateUiSession.url.port,
        });
      }
      // Wait for old SSE stream to close after handoff and verify old port refuses bootstrap while new port serves v1.2.0
      await sseReader.read().catch(() => {});
      sseController.abort();
      let oldPortStillOpen = true;
      try {
        await fetch(updateUiSession.url.origin + '/api/bootstrap', { headers: suAuthHeaders });
      } catch {
        oldPortStillOpen = false;
      }
      const newAuthHeaders = { Authorization: `Bearer ${restartedToken}`, Origin: restartedUrl.origin };
      const newBootRes = await fetch(restartedUrl.origin + '/api/bootstrap', { headers: newAuthHeaders });
      const newBootJson = await newBootRes.json();
      if (oldPortStillOpen
        || newBootRes.status !== 200
        || newBootJson?.cli?.version !== '1.2.0'
        || newBootJson?.cli?.upgradeState?.kind !== 'none') {
        throw new AssertionFailure('U06f7c restarted aw ui server failed port-swap/version/idle-state verification', {
          oldPortStillOpen,
          newBootStatus: newBootRes.status,
          newCli: newBootJson?.cli,
        });
      }
      steps.push({ id: 'U06f7c-api-cli-update-restart-ipc-handoff', status: 'pass', oldPort: updateUiSession.url.port, newPort: restartedUrl.port });

      if (ctx.opts.browser) {
        const restartAbProbe = runCmd('agent-browser', ['--version'], { cwd: sandbox.project, env: process.env, timeoutMs: 10_000 });
        if (restartAbProbe.exitCode === 0) {
          const restartAbSession = `aw-verify-ui-restart-${ctx.runId}`;
          try {
            const redirectUrl = `${restartedUrl.origin}/#token=${restartedToken}&restarted=1.2.0`;
            await runAbAsync(restartAbSession, ['open', redirectUrl]);
            await runAbAsync(restartAbSession, ['wait', '--load', 'networkidle']);
            await runAbAsync(restartAbSession, ['wait', '--fn',
              `Array.from(document.querySelectorAll('[role="status"]')).some((el) => (el.textContent || '').includes('1.2.0'))`]);
            const toastBeforeReload = JSON.parse(JSON.parse(await runAbAsync(restartAbSession, ['eval', '--stdin'], {
              stdin: `JSON.stringify({
                hash: location.hash,
                statuses: Array.from(document.querySelectorAll('[role="status"]')).map((el) => (el.textContent || '').trim()),
              })`,
            })));
            if (toastBeforeReload.hash !== '' || !toastBeforeReload.statuses.some((s) => s.includes('1.2.0'))) {
              throw new AssertionFailure('U06f7d #restarted= toast missing or hash not stripped', toastBeforeReload);
            }
            await runAbAsync(restartAbSession, ['reload']);
            await runAbAsync(restartAbSession, ['wait', '--load', 'networkidle']);
            await new Promise((resolve) => setTimeout(resolve, 250));
            const toastAfterReload = JSON.parse(JSON.parse(await runAbAsync(restartAbSession, ['eval', '--stdin'], {
              stdin: `JSON.stringify({
                statuses: Array.from(document.querySelectorAll('[role="status"]')).map((el) => (el.textContent || '').trim()),
              })`,
            })));
            if (toastAfterReload.statuses.some((s) => s.includes('1.2.0'))) {
              throw new AssertionFailure('U06f7d #restarted= toast must not replay after reload', toastAfterReload);
            }
            steps.push({ id: 'U06f7d-restarted-toast-once-no-replay', status: 'pass' });
          } finally {
            await runAbAsync(restartAbSession, ['close'], { timeout: 10_000 }).catch(() => {});
          }
        }
      }

      const suShutRes = await fetch(restartedUrl.origin + '/api/session/shutdown', {
        method: 'POST',
        headers: newAuthHeaders,
      });
      const suShutJson = await suShutRes.json();
      const suClosed = await updateUiSession.closed;
      if (suShutRes.status !== 200 || suShutJson?.accepted !== true || suClosed.code !== 0) {
        throw new AssertionFailure('U06f8 restarted aw ui session shutdown failed', {
          status: suShutRes.status,
          suShutJson,
          suClosed,
        });
      }
      updateUiSession = null;
      steps.push({ id: 'U06f8-api-cli-update-restarted-session-shutdown', status: 'pass', exitCode: suClosed.code });
    } finally {
      if (updateUiSession) {
        try { updateUiSession.child.kill('SIGTERM'); } catch { /* ignore */ }
        await updateUiSession.closed.catch(() => {});
      }
      mockRegistryServer.close();
      mockRegistryServer.closeAllConnections?.();
    }

    // Optional Part B: Real headless Chromium E2E via agent-browser (matching web-feedback precedent)
    if (ctx.opts.browser) {
      const abProbe = runCmd('agent-browser', ['--version'], { cwd: sandbox.project, env: process.env, timeoutMs: 10_000 });
      if (abProbe.exitCode !== 0) {
        if (ctx.opts.requireBrowser) {
          throw new BlockedError('agent-browser is not installed or unavailable on PATH (--require-browser set).');
        }
        browserE2E = { status: 'verified-unreachable', reason: 'agent-browser not found on PATH' };
      } else {
        abSession = `aw-verify-ui-${ctx.runId}`;
        await runAbAsync(abSession, ['open', uiSession.url.href]);
        await runAbAsync(abSession, ['wait', '--load', 'networkidle']);
        await runAbAsync(abSession, ['set', 'viewport', '1440', '900']);
        const evalRes = await runAbAsync(abSession, ['eval', '--stdin'], {
          stdin: `JSON.stringify({
            hash: location.hash ? '[present]' : '',
            hasStoredToken: Boolean(sessionStorage.getItem('aw.ui.sessionToken')),
            lang: document.documentElement.lang,
            title: document.title,
            overflowX: document.documentElement.scrollWidth > window.innerWidth,
          })`,
        });
        const uiCheck = JSON.parse(JSON.parse(evalRes));
        if (uiCheck?.hash !== '' || uiCheck.hasStoredToken !== true || uiCheck.overflowX !== false) {
          throw new AssertionFailure('U07b headless Chromium check failed (hash/storage/overflow)', uiCheck);
        }
        // U07e: Live bilingual round-trip toggle (EN <-> zh-CN) with zero overflow, plugin-card locale parity & zero page errors
        const initialLang = uiCheck.lang === 'zh-CN' ? 'zh-CN' : 'en';
        const flippedLang = initialLang === 'zh-CN' ? 'en' : 'zh-CN';
        const clickToggleScript = `(() => {
          const btn = Array.from(document.querySelectorAll('aside button, nav button, button')).find((b) => {
            const txt = (b.textContent || '').trim();
            const aria = (b.getAttribute('aria-label') || '').trim();
            return txt === '中 · EN' || /^(切换为英文|Switch to Chinese)$/u.test(aria);
          });
          if (!btn) return JSON.stringify({ found: false });
          btn.click();
          return JSON.stringify({ found: true });
        })()`;
        // Runs inside Chromium against PluginsGridView (<section> category groups with <article> plugin cards).
        function inspectCards(description, commandName) {
          const main = document.querySelector('main');
          const mainBounds = main.getBoundingClientRect();
          const articles = Array.from(main.querySelectorAll('article'));
          const issues = [];
          const cards = [];
          let commandActions = [];
          let commandWarning = false;
          let truncated = false;
          if (main.scrollWidth > main.clientWidth + 1) {
            issues.push(`main overflow ${main.scrollWidth} > ${main.clientWidth}`);
          }
          for (const group of main.querySelectorAll('section')) {
            if (group.scrollWidth > group.clientWidth + 1) {
              issues.push(`group overflow ${group.scrollWidth} > ${group.clientWidth}`);
            }
          }
          for (const article of articles) {
            const card = article.getBoundingClientRect();
            if (!card.width || !card.height || !article.textContent.trim()) continue;
            cards.push(article.textContent.trim());
            const label = article.textContent.trim().slice(0, 24);
            if (card.left < mainBounds.left - 1 || card.right > mainBounds.right + 1) {
              issues.push(`${label} outside main`);
            }
            const controls = Array.from(article.querySelectorAll('button, a'));
            const headerBtns = Array.from(article.querySelectorAll('header button'));
            if (headerBtns.some((b) => b.innerText.trim() === commandName)) {
              commandActions = headerBtns.filter((b) => b.innerText.trim() !== commandName && b.getClientRects().length)
                .map((b) => b.innerText.trim());
              commandWarning = Boolean(article.querySelector('[data-state]'))
                || /attention|需(?:要)?关注|未安装|not installed/i.test(article.innerText);
            }
            for (const el of article.querySelectorAll('*:not(button, a)')) {
              if (!Array.from(el.childNodes).some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim())) continue;
              const rect = el.getBoundingClientRect();
              if (!rect.width || !rect.height) continue;
              if (el.textContent.trim() === description) {
                truncated = (el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1)
                  || (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1);
              }
              const text = el.textContent.trim().slice(0, 24);
              if (rect.right > card.right + 1) {
                issues.push(`${text} text overflow ${rect.right} > ${card.right}`);
              }
              for (const btn of controls) {
                if (btn.contains(el) || el.contains(btn)) continue;
                const other = btn.getBoundingClientRect();
                if (rect.top < other.bottom && other.top < rect.bottom
                  && rect.right > other.left + 1 && other.right > rect.left + 1) {
                  issues.push(`${text} overlaps ${btn.innerText} at x=${other.left}`);
                }
              }
            }
          }
          const footerDialogBtns = Array.from(document.querySelectorAll('aside footer button[aria-haspopup="dialog"]'));
          const versionBtn = footerDialogBtns.find((btn) => /^v\d+\.\d+\.\d+/u.test((btn.querySelector('span')?.textContent || '').trim()));
          const quitBtn = footerDialogBtns.find((btn) => /退出控制台|Quit console/u.test((btn.innerText || btn.textContent || '').trim()));
          let versionPill = null;
          let quitPill = null;
          if (!versionBtn) {
            issues.push('sidebar version button (aside footer button[aria-haspopup="dialog"] with vX.Y.Z) missing');
          } else {
            const btnStyle = getComputedStyle(versionBtn);
            const span = versionBtn.querySelector('span');
            const spanStyle = span ? getComputedStyle(span) : null;
            const rect = versionBtn.getBoundingClientRect();
            const strongCount = versionBtn.querySelectorAll('strong').length;
            versionPill = {
              text: (span?.textContent || '').trim(),
              title: versionBtn.getAttribute('title') || '',
              ariaLabel: versionBtn.getAttribute('aria-label') || '',
              flexWrap: btnStyle.flexWrap,
              spanWhiteSpace: spanStyle?.whiteSpace ?? null,
              strongCount,
              btnScrollWidth: versionBtn.scrollWidth,
              btnClientWidth: versionBtn.clientWidth,
              spanScrollWidth: span?.scrollWidth ?? 0,
              spanClientWidth: span?.clientWidth ?? 0,
              height: rect.height,
            };
            if (!/^v\d+\.\d+\.\d+/u.test(versionPill.text) || !versionPill.title || !versionPill.ariaLabel) {
              issues.push(`sidebar version pill missing version/title/aria-label: ${JSON.stringify(versionPill)}`);
            }
            if (strongCount !== 0) {
              issues.push(`sidebar version pill must not contain <strong> (found ${strongCount})`);
            }
            if (btnStyle.flexWrap !== 'nowrap' || spanStyle?.whiteSpace !== 'nowrap') {
              issues.push(`sidebar version pill wrapping style drift: flexWrap=${btnStyle.flexWrap}, whiteSpace=${spanStyle?.whiteSpace}`);
            }
            if (versionBtn.scrollWidth > versionBtn.clientWidth + 1 || (span && span.scrollWidth > span.clientWidth + 1) || rect.height > 44) {
              issues.push(`sidebar version pill overflowed or wrapped: ${JSON.stringify(versionPill)}`);
            }
          }
          if (!quitBtn) {
            issues.push('sidebar explicit quit button missing');
          } else {
            const qRect = quitBtn.getBoundingClientRect();
            const vRect = versionBtn ? versionBtn.getBoundingClientRect() : null;
            quitPill = {
              text: (quitBtn.innerText || quitBtn.textContent || '').trim(),
              width: qRect.width,
              height: qRect.height,
              top: qRect.top,
              belowVersionTier: vRect ? qRect.top >= vRect.bottom - 1 : true,
            };
            if (quitBtn.scrollWidth > quitBtn.clientWidth + 1 || qRect.height <= 0 || !quitPill.belowVersionTier) {
              issues.push(`sidebar two-tier footer quit button layout drift: ${JSON.stringify(quitPill)}`);
            }
          }
          return {
            lang: document.documentElement.lang,
            viewport: `${innerWidth}x${innerHeight}`,
            overflowX: document.documentElement.scrollWidth > innerWidth,
            cardCount: cards.length,
            cjkCardCount: cards.filter((text) => /[\u4e00-\u9fff]/.test(text)).length,
            cards, commandActions, commandWarning, truncated, versionPill, quitPill, issues,
          };
        }
        const checks = [];
        const checkCards = async (viewport, lang, { expectTruncated = true } = {}) => {
          const chinese = lang === 'zh-CN';
          const name = chinese ? '多语言探针' : 'I18n Probe';
          const command = chinese ? '命令探针' : 'Command Probe';
          const expectedAction = chinese ? '配置' : 'Configure';
          // Wait for localized cards and plugin list direct configurable projection on cmd-probe.
          await runAbAsync(abSession, ['wait', '--fn',
            `(() => {
              const arts = Array.from(document.querySelectorAll('main article'));
              return arts.length >= 3
                && arts.some((a) => a.innerText.includes(${JSON.stringify(name)}))
                && arts.some((a) => a.innerText.includes(${JSON.stringify(command)})
                  && Array.from(a.querySelectorAll('header button')).some((b) => b.innerText.trim() === ${JSON.stringify(expectedAction)}));
            })()`]);
          const args = [longDescriptions[lang], command].map((value) => JSON.stringify(value));
          const snap = JSON.parse(JSON.parse(await runAbAsync(abSession, ['eval', '--stdin'], {
            stdin: `JSON.stringify((${inspectCards})(${args.join(',')}))`,
          })));
          const phase = `U07e ${viewport} ${lang}`;
          if (snap.issues.length) {
            throw new AssertionFailure(`${phase} ${snap.issues.join('; ')}`, snap);
          }
          if (snap.viewport !== viewport || snap.lang !== lang || snap.overflowX !== false
            || snap.cardCount < 3 || (expectTruncated && !snap.truncated) || !snap.cards.some((c) => c.includes(name))
            || (!chinese && snap.cjkCardCount !== 0)) {
            throw new AssertionFailure(`${phase} failed viewport/overflow/localized cards/truncation check`, snap);
          }
          if (snap.commandWarning || snap.commandActions.length !== 1 || snap.commandActions[0] !== expectedAction) {
            throw new AssertionFailure(`${phase} cmd-probe expected healthy ${expectedAction} action`, snap);
          }
          checks.push(snap);
        };
        const toggle = async () => {
          const click = JSON.parse(JSON.parse(await runAbAsync(abSession, ['eval', '--stdin'], { stdin: clickToggleScript })));
          if (!click?.found) {
            throw new AssertionFailure('U07e bilingual toggle button ("中 · EN") not found in Chromium DOM', click);
          }
          await runAbAsync(abSession, ['wait', '--load', 'networkidle']);
        };
        await checkCards('1440x900', initialLang);
        await toggle();
        await checkCards('1440x900', flippedLang);
        await runAbAsync(abSession, ['set', 'viewport', '960', '760']);
        await checkCards('960x760', flippedLang);
        await runAbAsync(abSession, ['set', 'viewport', '900', '760']);
        await checkCards('900x760', flippedLang, { expectTruncated: false });
        await runAbAsync(abSession, ['set', 'viewport', '390', '844']);
        await checkCards('390x844', flippedLang, { expectTruncated: false });
        await runAbAsync(abSession, ['set', 'viewport', '960', '760']);
        await toggle();
        await checkCards('960x760', initialLang);
        await runAbAsync(abSession, ['set', 'viewport', '900', '760']);
        await checkCards('900x760', initialLang, { expectTruncated: false });
        await runAbAsync(abSession, ['set', 'viewport', '390', '844']);
        await checkCards('390x844', initialLang, { expectTruncated: false });

        // U07f: Real headless Chromium Workspace/Proxy/Config Profiles E2E
        await runAbAsync(abSession, ['set', 'viewport', '1440', '900']);
        const evalJson = async (code) => JSON.parse(JSON.parse(await runAbAsync(abSession, ['eval', '--stdin'], { stdin: code })));
        const waitFn = (expr, timeout = 30_000) => runAbAsync(abSession, ['wait', '--fn', expr], { timeout });
        const clickButton = async (labels, { rootSelector = 'body', exact = true } = {}) => {
          const res = await evalJson(`(() => {
            const root = document.querySelector(${JSON.stringify(rootSelector)}) || document.body;
            const labels = ${JSON.stringify(labels)};
            const exact = ${JSON.stringify(exact)};
            const btn = Array.from(root.querySelectorAll('button')).find((b) => {
              if (b.disabled) return false;
              const txt = (b.innerText || b.textContent || '').trim();
              const aria = (b.getAttribute('aria-label') || '').trim();
              return labels.some((l) => exact ? (txt === l || aria === l) : (txt.includes(l) || aria.includes(l)));
            });
            if (!btn) return JSON.stringify({ found: false, available: Array.from(root.querySelectorAll('button')).map((b) => (b.innerText || b.getAttribute('aria-label') || '').trim()).slice(0, 30) });
            btn.click();
            return JSON.stringify({ found: true, text: (btn.innerText || btn.textContent || '').trim() });
          })()`);
          if (!res?.found) {
            throw new AssertionFailure(`U07f button not found (${labels.join(' | ')}) in ${rootSelector}`, res);
          }
          return res;
        };
        const setControlValue = async (selector, value) => {
          const res = await evalJson(`(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return JSON.stringify({ found: false });
            const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            setter.call(el, ${JSON.stringify(value)});
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return JSON.stringify({ found: true, value: el.value });
          })()`);
          if (!res?.found) {
            throw new AssertionFailure(`U07f control not found: ${selector}`, res);
          }
          return res;
        };

        // U07e2: Verify new PluginWorkspacePage (Overview + Configure tab + Layer Rail + JSON editor) and Agents ProxyEditor
        await clickButton(['多语言探针', 'I18n Probe'], { rootSelector: 'main' });
        await waitFn(`Boolean(document.querySelector('main [role="tablist"]')) && /多语言探针|I18n Probe/u.test(document.querySelector('main h1')?.textContent || '')`);
        const wsOverviewCheck = await evalJson(`JSON.stringify({
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          tabCount: document.querySelectorAll('main [role="tab"]').length,
        })`);
        if (wsOverviewCheck.overflowX || wsOverviewCheck.tabCount !== 2) {
          throw new AssertionFailure('U07e2 PluginWorkspacePage overview failed tab/overflow check', wsOverviewCheck);
        }
        await clickButton(['配置', 'Configure'], { rootSelector: 'main [role="tablist"]' });
        await waitFn(`Boolean(document.querySelector('main nav[aria-label="生效范围"] button[aria-pressed], main nav[aria-label="Applies to"] button[aria-pressed]')) && Array.from(document.querySelectorAll('main button')).some((b) => (b.innerText || '').trim() === 'JSON')`);
        await clickButton(['JSON'], { rootSelector: 'main' });
        await waitFn(`Boolean(document.querySelector('main textarea[aria-label="编辑 JSON"], main textarea[aria-label="Edit JSON"]'))`);
        const jsonEditorCheck = await evalJson(`JSON.stringify({
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          hasMode: (document.querySelector('main textarea[aria-label="编辑 JSON"], main textarea[aria-label="Edit JSON"]')?.value || '').includes('thorough'),
          nativeSelectCount: document.querySelectorAll('select').length,
        })`);
        if (jsonEditorCheck.overflowX || !jsonEditorCheck.hasMode || jsonEditorCheck.nativeSelectCount !== 0) {
          throw new AssertionFailure('U07e2 ConfigJsonEditor failed overflow/content/zero-native-select check', jsonEditorCheck);
        }
        await clickButton(['表单', 'Form'], { rootSelector: 'main' });

        // U07e2b: On-demand ConfigSuggestions (5034da47a) + compact InlineSuggestions dropdown (285c5e2c9)
        // Enter consumer-probe ConfigWorkspace and confirm ZERO /suggestions requests before opening dropdown, then lazy-load on open!
        await clickButton(['插件', 'Plugins'], { rootSelector: 'nav, aside' });
        await waitFn(`Array.from(document.querySelectorAll('main article')).some((a) => /路由消费方|Route Consumer/u.test(a.innerText || ''))`);
        await evalJson(`(() => { performance.clearResourceTimings(); return JSON.stringify({ cleared: true }); })()`);
        await clickButton(['路由消费方', 'Route Consumer'], { rootSelector: 'main' });
        await waitFn(`Boolean(document.querySelector('main [role="tablist"]')) && /路由消费方|Route Consumer/u.test(document.querySelector('main h1')?.textContent || '')`);
        await clickButton(['配置', 'Configure'], { rootSelector: 'main [role="tablist"]' });
        await waitFn(`Boolean(document.querySelector('main input[aria-label="推荐标签"], main input[aria-label="Suggested Tag"]')) && Boolean(document.querySelector('main [role="combobox"][aria-label^="推荐标签"], main [role="combobox"][aria-label^="Suggested Tag"]'))`);
        await runAbAsync(abSession, ['wait', '--load', 'networkidle']);
        await new Promise((resolve) => setTimeout(resolve, 250));
        const lazySuggestPreCheck = await evalJson(`(() => {
          const suggestReqs = performance.getEntriesByType('resource')
            .map((e) => e.name)
            .filter((name) => /\\/api\\/plugins\\/[^/]+\\/[^/]+\\/config\\/suggestions(?:[/?]|$)/.test(name));
          const combo = document.querySelector('main [role="combobox"][aria-label^="推荐标签"], main [role="combobox"][aria-label^="Suggested Tag"]');
          const recommendBox = combo?.parentElement?.parentElement;
          const refreshBtn = recommendBox?.querySelector('button[aria-label="刷新推荐"], button[aria-label="Refresh suggestions"]');
          return JSON.stringify({
            suggestReqCount: suggestReqs.length,
            suggestReqs,
            hasCombo: Boolean(combo),
            hasRefreshBtn: Boolean(refreshBtn),
            openOptionCount: document.querySelectorAll('[role="option"]').length,
            openDialogCount: document.querySelectorAll('dialog[open]').length,
            nativeSelectCount: document.querySelectorAll('select').length,
          });
        })()`);
        if (lazySuggestPreCheck.suggestReqCount !== 0
          || !lazySuggestPreCheck.hasCombo
          || !lazySuggestPreCheck.hasRefreshBtn
          || lazySuggestPreCheck.openOptionCount !== 0
          || lazySuggestPreCheck.openDialogCount !== 0
          || lazySuggestPreCheck.nativeSelectCount !== 0) {
          throw new AssertionFailure('U07e2b ConfigWorkspace must issue 0 /suggestions requests on entry and render compact InlineSuggestions combobox + refresh button', lazySuggestPreCheck);
        }
        await evalJson(`(() => {
          const combo = document.querySelector('main [role="combobox"][aria-label^="推荐标签"], main [role="combobox"][aria-label^="Suggested Tag"]');
          combo?.click();
          return JSON.stringify({ clicked: Boolean(combo) });
        })()`);
        await waitFn(`Array.from(document.querySelectorAll('[role="option"]')).some((o) => (o.textContent || '').includes('Tag for thorough'))`);
        const lazySuggestPostCheck = await evalJson(`(() => {
          const suggestReqs = performance.getEntriesByType('resource')
            .map((e) => e.name)
            .filter((name) => /\\/api\\/plugins\\/[^/]+\\/[^/]+\\/config\\/suggestions(?:[/?]|$)/.test(name));
          const optionTexts = Array.from(document.querySelectorAll('[role="option"]')).map((o) => (o.textContent || '').trim());
          return JSON.stringify({ suggestReqCount: suggestReqs.length, optionTexts });
        })()`);
        if (lazySuggestPostCheck.suggestReqCount < 1
          || !lazySuggestPostCheck.optionTexts.some((t) => t.includes('Tag for thorough'))) {
          throw new AssertionFailure('U07e2b opening InlineSuggestions combobox did not trigger on-demand /suggestions fetch', lazySuggestPostCheck);
        }
        steps.push({ id: 'U07e2b-ondemand-suggestions-and-compact-dropdown', status: 'pass' });

        await clickButton(['Agent', 'Agents'], { rootSelector: 'nav, aside' });
        await waitFn(`Boolean(document.querySelector('section[aria-label="全局网络代理"], section[aria-label="Global network proxy"]'))`);
        for (const [w, h] of [[1440, 900], [960, 760]]) {
          await runAbAsync(abSession, ['set', 'viewport', String(w), String(h)]);
          const proxyUiCheck = await evalJson(`JSON.stringify({
            viewport: innerWidth + 'x' + innerHeight,
            overflowX: document.documentElement.scrollWidth > window.innerWidth,
            hasProxySection: Boolean(document.querySelector('section[aria-label="全局网络代理"], section[aria-label="Global network proxy"]')),
          })`);
          if (proxyUiCheck.overflowX || !proxyUiCheck.hasProxySection) {
            throw new AssertionFailure(`U07e2 Agents ProxyEditor check failed at ${w}x${h}`, proxyUiCheck);
          }
        }
        await runAbAsync(abSession, ['set', 'viewport', '1440', '900']);
        steps.push({ id: 'U07e2-workspace-json-and-proxy-ui', status: 'pass' });

        // 1. Navigate to first-class Config Profiles page via sidebar
        await clickButton(['配置方案', 'Config profiles'], { rootSelector: 'nav, aside' });
        await waitFn(`Boolean(document.querySelector('main h1')) && /配置方案|Config profiles/u.test(document.querySelector('main h1').textContent || '')`);
        const profilesEmptyCheck = await evalJson(`JSON.stringify({
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          heading: document.querySelector('main h1')?.textContent?.trim() || '',
        })`);
        if (profilesEmptyCheck.overflowX) {
          throw new AssertionFailure('U07f1 profiles empty view overflowed horizontally at 1440x900', profilesEmptyCheck);
        }

        // 2. Create 'Baseline' and 'Alt Mode' profiles via ProfileCreateModal (stateful v2)
        const captureProfileViaUi = async (displayName, expectedId) => {
          await clickButton(['新建方案', 'New profile'], { rootSelector: 'main' });
          await waitFn(`Boolean(document.querySelector('dialog[open] #capture-profile-name'))`);
          await setControlValue('dialog[open] #capture-profile-name', displayName);
          await waitFn(`document.querySelector('dialog[open] #capture-profile-id')?.value === ${JSON.stringify(expectedId)}`);
          await clickButton(['保存方案', 'Save profile'], { rootSelector: 'dialog[open]' });
          await waitFn(`!document.querySelector('dialog[open]') && (document.querySelector('main')?.innerText || '').includes(${JSON.stringify(displayName)})`);
        };
        await captureProfileViaUi('Baseline', 'baseline');
        await captureProfileViaUi('Alt Mode', 'alt-mode');

        // Verify disk storage invariants for created profile (0600, v2 schema, zero sensitive keys)
        const baselineFile = path.join(sandbox.env.AW_HOME, 'config-profiles', 'baseline.json');
        const baselineStat = fs.lstatSync(baselineFile);
        const baselineRaw = fs.readFileSync(baselineFile, 'utf8');
        if (!baselineStat.isFile() || baselineStat.isSymbolicLink()
          || (process.platform !== 'win32' && (baselineStat.mode & 0o777) !== 0o600)
          || !baselineRaw.includes('"schemaVersion": 2')
          || baselineRaw.includes('secretToken') || baselineRaw.includes(secretVal)) {
          throw new AssertionFailure('U07f2 captured baseline.json violated file mode, v2 schema, or sensitive-field isolation', {
            mode: (baselineStat.mode & 0o777).toString(8),
            hasSecret: baselineRaw.includes('secretToken') || baselineRaw.includes(secretVal),
          });
        }

        // Verify default profile is active & protected and non-active rows expose switch/edit/copy/update/delete actions
        const defaultRowCheck = await evalJson(`(() => {
          const item = Array.from(document.querySelectorAll('main ul > li')).find((li) => /默认方案|Default profile/u.test(li.innerText || ''));
          if (!item) return JSON.stringify({ found: false });
          const delBtn = Array.from(item.querySelectorAll('button')).find((b) => /^(删除|Delete)$/u.test((b.innerText || '').trim()));
          return JSON.stringify({
            found: true,
            isActive: /当前使用|In use/u.test(item.innerText || ''),
            deleteProtected: !delBtn || delBtn.disabled,
          });
        })()`);
        if (!defaultRowCheck.found || !defaultRowCheck.isActive || !defaultRowCheck.deleteProtected) {
          throw new AssertionFailure('U07f2 expected active default profile with delete protection', defaultRowCheck);
        }

        // 3. Offline multi-plugin snapshot editor: unsaved draft dynamic suggestions + cross-plugin valueRef joint validation
        const liveProviderStorePath = path.join(sandbox.env.AW_HOME, 'plugin-config', 'ui-local', 'i18n-probe', 'config.json');
        const liveConsumerStorePath = path.join(sandbox.env.AW_HOME, 'plugin-config', 'ui-local', 'consumer-probe', 'config.json');
        const liveProviderBefore = fs.readFileSync(liveProviderStorePath, 'utf8');
        const liveConsumerBefore = fs.readFileSync(liveConsumerStorePath, 'utf8');

        const openAltEditor = await evalJson(`(() => {
          const item = Array.from(document.querySelectorAll('main ul > li')).find((li) => (li.innerText || '').includes('Alt Mode'));
          const btn = item && Array.from(item.querySelectorAll('button')).find((b) => /编辑方案|Edit profile/u.test((b.innerText || '').trim()));
          if (!btn) return JSON.stringify({ found: false });
          btn.click();
          return JSON.stringify({ found: true });
        })()`);
        if (!openAltEditor.found) {
          throw new AssertionFailure('U07f3 could not open offline editor for Alt Mode', openAltEditor);
        }
        await waitFn(`Boolean(document.querySelector('main aside')) && /离线编辑模式|Offline editor/u.test(document.querySelector('main')?.innerText || '')`);

        // U07f3-rail: Verify ProfileEditorRail strong-hierarchy plugin cards (285c5e2c9):
        // >= 3 <section> plugin cards, fold buttons with aria-expanded, active layer aria-current="true", numeric counts, and fold/unfold toggle.
        const railCardsCheck = await evalJson(`(() => {
          const rail = document.querySelector('main aside[aria-label]');
          if (!rail) return JSON.stringify({ found: false });
          const sections = Array.from(rail.querySelectorAll('section'));
          const cards = sections.map((sec) => {
            const foldBtn = sec.querySelector('button[aria-expanded]');
            const layerBtns = Array.from(sec.querySelectorAll('button[aria-label*=" · "]')).filter((b) => !(b.getAttribute('aria-label') || '').includes(':'));
            const activeBtn = layerBtns.find((b) => b.getAttribute('aria-current') === 'true');
            return {
              plugin: foldBtn?.getAttribute('aria-label') || null,
              expanded: foldBtn?.getAttribute('aria-expanded') || null,
              layerCount: layerBtns.length,
              hasActive: Boolean(activeBtn),
              hasNumericCount: layerBtns.every((b) => /\\d+/.test((b.innerText || '').trim())),
            };
          });
          return JSON.stringify({ found: true, cardCount: cards.length, cards });
        })()`);
        if (!railCardsCheck.found
          || railCardsCheck.cardCount < 3
          || !railCardsCheck.cards.every((c) => c.plugin && c.expanded === 'true' && c.layerCount >= 1 && c.hasNumericCount)
          || railCardsCheck.cards.filter((c) => c.hasActive).length !== 1) {
          throw new AssertionFailure('U07f3 ProfileEditorRail strong-hierarchy plugin card contract failed', railCardsCheck);
        }
        // Fold and unfold the Command Probe card and confirm its layer rows disappear & reappear
        const foldToggleRes = await evalJson(`(() => {
          const foldBtn = Array.from(document.querySelectorAll('main aside section button[aria-expanded]'))
            .find((b) => /命令探针|Command Probe/u.test(b.getAttribute('aria-label') || ''));
          if (!foldBtn) return JSON.stringify({ found: false });
          foldBtn.click();
          return JSON.stringify({ found: true, label: foldBtn.getAttribute('aria-label') });
        })()`);
        if (!foldToggleRes.found) {
          throw new AssertionFailure('U07f3 Command Probe card fold button not found in ProfileEditorRail', foldToggleRes);
        }
        await waitFn(`(() => {
          const btn = Array.from(document.querySelectorAll('main aside section button[aria-expanded]'))
            .find((b) => /命令探针|Command Probe/u.test(b.getAttribute('aria-label') || ''));
          const sec = btn?.closest('section');
          return btn?.getAttribute('aria-expanded') === 'false'
            && sec?.querySelectorAll('button[aria-label*=" · "]').length === 0;
        })()`);
        await evalJson(`(() => {
          const btn = Array.from(document.querySelectorAll('main aside section button[aria-expanded]'))
            .find((b) => /命令探针|Command Probe/u.test(b.getAttribute('aria-label') || ''));
          btn?.click();
          return JSON.stringify({ clicked: Boolean(btn) });
        })()`);
        await waitFn(`(() => {
          const btn = Array.from(document.querySelectorAll('main aside section button[aria-expanded]'))
            .find((b) => /命令探针|Command Probe/u.test(b.getAttribute('aria-label') || ''));
          const sec = btn?.closest('section');
          return btn?.getAttribute('aria-expanded') === 'true'
            && (sec?.querySelectorAll('button[aria-label*=" · "]').length ?? 0) >= 1;
        })()`);
        steps.push({ id: 'U07f3-profile-rail-hierarchy-cards', status: 'pass', cardCount: railCardsCheck.cardCount });

        // Check offline editor zero horizontal overflow on both 1440x900 and 960x760
        for (const [w, h] of [[1440, 900], [960, 760]]) {
          await runAbAsync(abSession, ['set', 'viewport', String(w), String(h)]);
          const editorOverflow = await evalJson(`JSON.stringify({
            viewport: innerWidth + 'x' + innerHeight,
            overflowX: document.documentElement.scrollWidth > window.innerWidth,
          })`);
          if (editorOverflow.overflowX) {
            throw new AssertionFailure(`U07f3 offline editor overflowed horizontally at ${w}x${h}`, editorOverflow);
          }
        }
        await runAbAsync(abSession, ['set', 'viewport', '1440', '900']);

        const selectEditorLayer = async (pluginSubstrings, layerSubstrings) => {
          const res = await evalJson(`(() => {
            const pSubs = ${JSON.stringify(pluginSubstrings)};
            const lSubs = ${JSON.stringify(layerSubstrings)};
            const btn = Array.from(document.querySelectorAll('main aside button[aria-label]')).find((b) => {
              const aria = b.getAttribute('aria-label') || '';
              return pSubs.some((p) => aria.includes(p)) && lSubs.some((l) => aria.includes(l));
            });
            if (!btn) return JSON.stringify({ found: false, labels: Array.from(document.querySelectorAll('main aside button[aria-label]')).map((b) => b.getAttribute('aria-label')) });
            btn.click();
            return JSON.stringify({ found: true, aria: btn.getAttribute('aria-label') });
          })()`);
          if (!res?.found) {
            throw new AssertionFailure(`U07f3 editor rail layer not found`, res);
          }
          await waitFn(`!/正在加载当前插件离线视图|Loading offline view/u.test(document.querySelector('main')?.innerText || '')`);
        };

        // 3a. Edit i18n-probe common.mode -> 'draft-turbo' (unsaved!), then verify & pick InlineSuggestions on consumer-probe
        await selectEditorLayer(['多语言探针', 'I18n Probe'], ['通用设置', 'Shared settings']);
        await waitFn(`Boolean(document.querySelector('main input[aria-label="执行模式"], main input[aria-label="Execution Mode"]'))`);
        await setControlValue('main input[aria-label="执行模式"], main input[aria-label="Execution Mode"]', 'draft-turbo');

        await selectEditorLayer(['路由消费方', 'Route Consumer'], ['通用设置', 'Shared settings']);
        await waitFn(`Boolean(document.querySelector('main input[aria-label="推荐标签"], main input[aria-label="Suggested Tag"]'))`);
        await waitFn(`!document.querySelector('dialog[open]') && Boolean(document.querySelector('main [role="combobox"][aria-label^="推荐标签"], main [role="combobox"][aria-label^="Suggested Tag"]'))`);
        await evalJson(`(() => {
          const combo = document.querySelector('main [role="combobox"][aria-label^="推荐标签"], main [role="combobox"][aria-label^="Suggested Tag"]');
          combo?.click();
          return JSON.stringify({ clicked: Boolean(combo) });
        })()`);
        await waitFn(`Array.from(document.querySelectorAll('[role="option"]')).some((o) => (o.textContent || '').includes('Tag for draft-turbo'))`);
        await evalJson(`(() => {
          const opt = Array.from(document.querySelectorAll('[role="option"]')).find((o) => (o.textContent || '').includes('Tag for draft-turbo'));
          opt?.click();
          return JSON.stringify({ clicked: Boolean(opt) });
        })()`);
        await waitFn(`!document.querySelector('dialog[open]') && (document.querySelector('main input[aria-label="推荐标签"], main input[aria-label="Suggested Tag"]')?.value === 'tag-draft-turbo')`);

        // 3b. Set i18n-probe generic.mode to Clear this setting (unset -> real fallback to common 'draft-turbo')
        await selectEditorLayer(['多语言探针', 'I18n Probe'], ['通用技能与命令', 'Shared skills and commands']);
        await waitFn(`Boolean(document.querySelector('main [role="group"]'))`);
        await clickButton(['清除此项设置', 'Clear this setting'], { rootSelector: 'main [role="group"]' });

        // 3c. Clear i18n-probe common.executors -> triggers live cross-plugin valueRef joint validation failure!
        await selectEditorLayer(['多语言探针', 'I18n Probe'], ['通用设置', 'Shared settings']);
        await clickButton(['执行器', 'Executors'], { rootSelector: 'main [role="tablist"]', exact: false });
        await waitFn(`Boolean(document.querySelector('main [role="group"]'))`);
        await clickButton(['清除此项设置', 'Clear this setting'], { rootSelector: 'main [role="group"]' });
        await waitFn(`Boolean(document.querySelector('main [role="alert"]')) && /跨插件联合校验未通过|Cross-plugin validation failed/u.test(document.querySelector('main [role="alert"]')?.innerText || '')`);
        const saveDisabledOnConflict = await evalJson(`(() => {
          const btn = Array.from(document.querySelectorAll('main button')).find((b) => /保存方案修改|Save profile changes/u.test((b.innerText || '').trim()));
          return JSON.stringify({ found: Boolean(btn), disabled: Boolean(btn?.disabled) });
        })()`);
        if (!saveDisabledOnConflict.found || !saveDisabledOnConflict.disabled) {
          throw new AssertionFailure('U07f3c save button must be disabled while cross-plugin valueRef validation fails', saveDisabledOnConflict);
        }

        // Fix consumer-probe.common.preferredExecutor -> 'beta' via CustomSelect combobox and cmd-probe.common.format -> 'yaml'
        await selectEditorLayer(['路由消费方', 'Route Consumer'], ['通用设置', 'Shared settings']);
        await waitFn(`Boolean(document.querySelector('main [role="combobox"][aria-label="首选执行器"], main [role="combobox"][aria-label="Preferred Executor"]'))`);
        await evalJson(`(() => {
          const combo = document.querySelector('main [role="combobox"][aria-label="首选执行器"], main [role="combobox"][aria-label="Preferred Executor"]');
          combo?.click();
          return JSON.stringify({ clicked: Boolean(combo) });
        })()`);
        await waitFn(`Array.from(document.querySelectorAll('[role="option"]')).some((o) => (o.textContent || '').includes('beta'))`);
        await evalJson(`(() => {
          const opt = Array.from(document.querySelectorAll('[role="option"]')).find((o) => (o.textContent || '').includes('beta'));
          opt?.click();
          return JSON.stringify({ clicked: Boolean(opt) });
        })()`);
        try {
          await waitFn(`!document.querySelector('main [role="alert"]')`, 15_000);
        } catch (err) {
          const alertDiag = await evalJson(`JSON.stringify({
            comboText: document.querySelector('main [role="combobox"][aria-label="首选执行器"], main [role="combobox"][aria-label="Preferred Executor"]')?.textContent || null,
            alertText: document.querySelector('main [role="alert"]')?.innerText || null,
          })`);
          throw new AssertionFailure('U07f3c validation alert did not clear after setting preferredExecutor=beta', alertDiag);
        }

        await selectEditorLayer(['命令探针', 'Command Probe'], ['通用设置', 'Shared settings']);
        await waitFn(`Boolean(document.querySelector('main input[aria-label="输出格式"], main input[aria-label="Output Format"]'))`);
        await setControlValue('main input[aria-label="输出格式"], main input[aria-label="Output Format"]', 'yaml');

        await waitFn(`Array.from(document.querySelectorAll('main button')).some((b) => /保存方案修改|Save profile changes/u.test((b.innerText || '').trim()) && !b.disabled)`);
        await clickButton(['保存方案修改', 'Save profile changes'], { rootSelector: 'main' });
        await waitFn(`/已保存对|Saved changes to/u.test(document.querySelector('main')?.innerText || '') && Array.from(document.querySelectorAll('main button')).some((b) => /^(返回方案列表|Back to profiles)$/u.test((b.innerText || '').trim()) && !b.disabled)`);

        // Confirm live Store v6 files on disk are byte-for-byte untouched after offline profile save!
        if (fs.readFileSync(liveProviderStorePath, 'utf8') !== liveProviderBefore
          || fs.readFileSync(liveConsumerStorePath, 'utf8') !== liveConsumerBefore) {
          throw new AssertionFailure('U07f3 offline editor mutated live Config Store v6 on disk');
        }

        await clickButton(['返回方案列表', 'Back to profiles'], { rootSelector: 'main' });
        await waitFn(`Boolean(document.querySelector('main ul')) && (document.querySelector('main ul')?.innerText || '').includes('Alt Mode')`);

        // 4. Inline expanded live diff (real unset fallback + Update this profile) + bilingual toggle & dual-viewport check
        const expandAlt = await evalJson(`(() => {
          const item = Array.from(document.querySelectorAll('main ul > li')).find((li) => (li.innerText || '').includes('Alt Mode'));
          const trigger = item?.querySelector('button[aria-expanded]');
          if (!trigger) return JSON.stringify({ found: false });
          if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
          return JSON.stringify({ found: true });
        })()`);
        if (!expandAlt.found) throw new AssertionFailure('U07f4 could not expand Alt Mode row', expandAlt);
        await waitFn(`/清除此项设置 → 跟随通用设置（draft-turbo）|Clear this setting → uses shared settings \\(draft-turbo\\)/u.test(document.querySelector('main')?.innerText || '')`);

        const checkProfilesViewportAndGlossary = async (viewport, lang) => {
          await runAbAsync(abSession, ['set', 'viewport', String(viewport[0]), String(viewport[1])]);
          const expectedUnset = lang === 'zh-CN'
            ? '清除此项设置 → 跟随通用设置（draft-turbo）'
            : 'Clear this setting → uses shared settings (draft-turbo)';
          const expectedUpdate = lang === 'zh-CN' ? '更新此方案' : 'Update this profile';
          await waitFn(`document.documentElement.lang === ${JSON.stringify(lang)} && (document.querySelector('main')?.innerText || '').includes(${JSON.stringify(expectedUpdate)}) && (document.querySelector('main')?.innerText || '').includes(${JSON.stringify(expectedUnset)})`);
          const snap = await evalJson(`(() => {
            const text = document.querySelector('main')?.innerText || '';
            const forbidden = ['Config v5', 'Config Store v6', 'platformOnly', 'subagentCommands', '插件目录', '配置层', '沿用', '回退值', '只读预检'].filter((w) => text.includes(w));
            return JSON.stringify({
              lang: document.documentElement.lang,
              viewport: innerWidth + 'x' + innerHeight,
              overflowX: document.documentElement.scrollWidth > window.innerWidth,
              hasUnsetFallback: text.includes(${JSON.stringify(expectedUnset)}),
              hasUpdateBtn: text.includes(${JSON.stringify(expectedUpdate)}),
              forbidden,
              nativeSelectCount: document.querySelectorAll('select').length,
            });
          })()`);
          if (snap.overflowX || !snap.hasUnsetFallback || !snap.hasUpdateBtn || snap.forbidden.length > 0 || snap.nativeSelectCount !== 0) {
            throw new AssertionFailure(`U07f4 profiles page check failed (${viewport.join('x')} ${lang})`, snap);
          }
        };
        const currentLangAfterExplore = await evalJson(`JSON.stringify(document.documentElement.lang === 'zh-CN' ? 'zh-CN' : 'en')`);
        const otherLang = currentLangAfterExplore === 'zh-CN' ? 'en' : 'zh-CN';
        await checkProfilesViewportAndGlossary([1440, 900], currentLangAfterExplore);
        await toggle();
        await checkProfilesViewportAndGlossary([1440, 900], otherLang);
        await checkProfilesViewportAndGlossary([960, 760], otherLang);
        await toggle();
        await checkProfilesViewportAndGlossary([960, 760], currentLangAfterExplore);
        await runAbAsync(abSession, ['set', 'viewport', '1440', '900']);

        // 5. Switch Confirmation Modal (previewTargets + previewCommandPackages + NDJSON live progress)
        const clickSwitchAlt = await evalJson(`(() => {
          const item = Array.from(document.querySelectorAll('main ul > li')).find((li) => (li.innerText || '').includes('Alt Mode'));
          const btn = item && Array.from(item.querySelectorAll('button')).find((b) => /^(切换使用|Switch)$/u.test((b.innerText || '').trim()) && !b.disabled);
          if (!btn) return JSON.stringify({ found: false });
          btn.click();
          return JSON.stringify({ found: true });
        })()`);
        if (!clickSwitchAlt.found) throw new AssertionFailure('U07f5 Switch button for Alt Mode not found/enabled', clickSwitchAlt);
        await waitFn(`Boolean(document.querySelector('dialog[open]')) && Array.from(document.querySelectorAll('dialog[open] button')).some((b) => /确认切换并生效|Confirm switch & apply/u.test((b.innerText || '').trim()) && !b.disabled)`);
        const switchPreviewText = await evalJson(`JSON.stringify(document.querySelector('dialog[open]')?.innerText || '')`);
        if (!/通用技能与命令|Shared skills and commands/u.test(switchPreviewText) || !switchPreviewText.includes('ui-local/cmd-probe')) {
          throw new AssertionFailure('U07f5 switch modal preview missing previewTargets (generic) or previewCommandPackages (ui-local/cmd-probe)', { switchPreviewText });
        }
        // U07f5a: Verify 3-tier confirmation folding — routine effects disclosure starts collapsed (`aria-expanded="false"`) and toggles cleanly (005075b58)
        const routineToggleCheck = await evalJson(`(() => {
          const dlg = document.querySelector('dialog[open]');
          const btn = dlg && Array.from(dlg.querySelectorAll('button[aria-expanded]'))
            .find((b) => /常规变更影响|Routine changes/u.test((b.innerText || b.textContent || '').trim()));
          if (!btn) return JSON.stringify({ found: false });
          const before = btn.getAttribute('aria-expanded');
          btn.click();
          return JSON.stringify({ found: true, before });
        })()`);
        if (!routineToggleCheck.found || routineToggleCheck.before !== 'false') {
          throw new AssertionFailure('U07f5a switch modal must render collapsed Routine changes disclosure (aria-expanded="false")', routineToggleCheck);
        }
        await waitFn(`(() => {
          const dlg = document.querySelector('dialog[open]');
          const btn = dlg && Array.from(dlg.querySelectorAll('button[aria-expanded]'))
            .find((b) => /常规变更影响|Routine changes/u.test((b.innerText || b.textContent || '').trim()));
          return btn?.getAttribute('aria-expanded') === 'true';
        })()`);
        await evalJson(`(() => {
          const dlg = document.querySelector('dialog[open]');
          const btn = dlg && Array.from(dlg.querySelectorAll('button[aria-expanded]'))
            .find((b) => /常规变更影响|Routine changes/u.test((b.innerText || b.textContent || '').trim()));
          btn?.click();
          return JSON.stringify({ clicked: Boolean(btn) });
        })()`);
        await waitFn(`(() => {
          const dlg = document.querySelector('dialog[open]');
          const btn = dlg && Array.from(dlg.querySelectorAll('button[aria-expanded]'))
            .find((b) => /常规变更影响|Routine changes/u.test((b.innerText || b.textContent || '').trim()));
          return btn?.getAttribute('aria-expanded') === 'false';
        })()`);
        steps.push({ id: 'U07f5a-confirmation-routine-disclosure-folding', status: 'pass' });
        await clickButton(['确认切换并生效', 'Confirm switch & apply'], { rootSelector: 'dialog[open]' });
        await waitFn(`/已切换并全部生效|Switched and applied/u.test(document.querySelector('dialog[open]')?.innerText || '')`, 45_000);
        const switchDoneText = await evalJson(`JSON.stringify(document.querySelector('dialog[open]')?.innerText || '')`);
        if (!/已生效|Applied/u.test(switchDoneText)) {
          throw new AssertionFailure('U07f5 switch modal did not show Applied agent state after NDJSON completion', { switchDoneText });
        }
        await clickButton(['完成', 'Done'], { rootSelector: 'dialog[open]' });
        await waitFn(`!document.querySelector('dialog[open]')`);

        // Verify disk side effects: rendered generic skill reflects switched config & cmd-probe retains 2 revisions
        const renderedSkillPath = path.join(sandbox.env.HOME, '.agents', 'skills', 'route-skill', 'SKILL.md');
        const renderedSkillText = fs.existsSync(renderedSkillPath) ? fs.readFileSync(renderedSkillPath, 'utf8') : '';
        if (!renderedSkillText.includes('preferredExecutor=beta') || !renderedSkillText.includes('suggestedTag=tag-draft-turbo')) {
          throw new AssertionFailure('U07f5 rendered generic skill did not reflect switched profile values', { renderedSkillPath, renderedSkillText });
        }
        const cmdPkgList = execStep('U07f5b-command-list-revisions', ['command', 'list', '--json'], {
          expectedExit: 0, expectedStatus: 'success', expectedCommand: 'command.list',
        });
        const cmdPkgEntry = cmdPkgList.json.data?.packages?.find((p) => p.selector === 'ui-local/cmd-probe');
        const cmdRevisionsDir = cmdPkgEntry ? path.join(sandbox.env.AW_HOME, 'commands', 'packages', cmdPkgEntry.packageId, 'revisions') : null;
        const retainedRevisions = cmdRevisionsDir && fs.existsSync(cmdRevisionsDir)
          ? fs.readdirSync(cmdRevisionsDir).filter((d) => !d.startsWith('.'))
          : [];
        if (retainedRevisions.length !== 2) {
          throw new AssertionFailure('U07f5b expected shared command package to retain 2 revisions (current + 1 previous)', { cmdRevisionsDir, retainedRevisions });
        }

        // 6. Upgrade-blocked -> explicit Upgrade & sync -> auto re-preview -> Confirm switch loop
        const cmdManifestPath = path.join(cmdDir, '.agents-plugin', 'plugin.json');
        const cmdManifestJson = JSON.parse(fs.readFileSync(cmdManifestPath, 'utf8'));
        cmdManifestJson.version = '0.2.0';
        writeJson(cmdManifestPath, cmdManifestJson);
        execStep('U07f6a-catalog-rebuild-v020', [
          'dev', 'catalog', 'build', '--workspace-root', ws, '--force', '--yes', '--json',
        ], { cwd: ws, expectedExit: 0, expectedStatus: 'success', expectedCommand: 'dev.catalog.build' });
        execStep('U07f6b-source-sync-v020', [
          'source', 'sync', 'ui-local', '--yes', '--json',
        ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'source.sync' });

        const clickSwitchBaseline = await evalJson(`(() => {
          const item = Array.from(document.querySelectorAll('main ul > li')).find((li) => (li.innerText || '').includes('Baseline'));
          const btn = item && Array.from(item.querySelectorAll('button')).find((b) => /^(切换使用|Switch)$/u.test((b.innerText || '').trim()) && !b.disabled);
          if (!btn) return JSON.stringify({ found: false });
          btn.click();
          return JSON.stringify({ found: true });
        })()`);
        if (!clickSwitchBaseline.found) throw new AssertionFailure('U07f6 Switch button for Baseline not found/enabled', clickSwitchBaseline);
        await waitFn(`Boolean(document.querySelector('dialog[open]')) && Array.from(document.querySelectorAll('dialog[open] button')).some((b) => /升级并同步后再切换|Upgrade & sync, then continue/u.test((b.innerText || '').trim()) && !b.disabled)`, 30_000);
        await clickButton(['升级并同步后再切换', 'Upgrade & sync, then continue'], { rootSelector: 'dialog[open]' });
        await waitFn(`Array.from(document.querySelectorAll('dialog[open] button')).some((b) => /确认升级并继续|Confirm upgrade & continue/u.test((b.innerText || '').trim()) && !b.disabled)`, 30_000);
        await clickButton(['确认升级并继续', 'Confirm upgrade & continue'], { rootSelector: 'dialog[open]' });
        await waitFn(`/已完成升级同步，检查已通过|Upgrades completed and preview passed/u.test(document.querySelector('dialog[open]')?.innerText || '')`, 45_000);
        await clickButton(['确认切换并生效', 'Confirm switch & apply'], { rootSelector: 'dialog[open]' });
        await waitFn(`/已切换并全部生效|Switched and applied/u.test(document.querySelector('dialog[open]')?.innerText || '')`, 45_000);
        await clickButton(['完成', 'Done'], { rootSelector: 'dialog[open]' });
        await waitFn(`!document.querySelector('dialog[open]') && Boolean(document.querySelector('main ul')) && (document.querySelector('main ul')?.innerText || '').includes('Alt Mode')`);

        // 7. Update this profile & Delete non-active profile via UI
        const expandAltForUpdate = await evalJson(`(() => {
          const item = Array.from(document.querySelectorAll('main ul > li')).find((li) => (li.innerText || '').includes('Alt Mode'));
          const trigger = item?.querySelector('button[aria-expanded]');
          if (!trigger) return JSON.stringify({ found: false });
          if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
          return JSON.stringify({ found: true });
        })()`);
        if (!expandAltForUpdate.found) throw new AssertionFailure('U07f7 could not expand Alt Mode for update', expandAltForUpdate);
        await waitFn(`Array.from(document.querySelectorAll('main button')).some((b) => /^(更新此方案|Update this profile)$/u.test((b.innerText || '').trim()))`);
        await clickButton(['更新此方案', 'Update this profile'], { rootSelector: 'main' });
        await waitFn(`Boolean(document.querySelector('dialog[open]')) && Array.from(document.querySelectorAll('dialog[open] button')).some((b) => /^(确认更新|Update profile)$/u.test((b.innerText || '').trim()) && !b.disabled)`);
        await clickButton(['确认更新', 'Update profile'], { rootSelector: 'dialog[open]' });
        await waitFn(`!document.querySelector('dialog[open]')`);
        await waitFn(`(() => {
          const item = Array.from(document.querySelectorAll('main ul > li')).find((li) => (li.innerText || '').includes('Alt Mode'));
          return Boolean(item) && /已对齐|Matches settings/u.test(item.innerText || '');
        })()`);

        const clickDeleteAlt = await evalJson(`(() => {
          const item = Array.from(document.querySelectorAll('main ul > li')).find((li) => (li.innerText || '').includes('Alt Mode'));
          const btn = item && Array.from(item.querySelectorAll('button')).find((b) => /^(删除|Delete)$/u.test((b.innerText || '').trim()));
          if (!btn) return JSON.stringify({ found: false });
          btn.click();
          return JSON.stringify({ found: true });
        })()`);
        if (!clickDeleteAlt.found) throw new AssertionFailure('U07f7 Delete button for Alt Mode not found', clickDeleteAlt);
        await waitFn(`Boolean(document.querySelector('dialog[open]')) && Array.from(document.querySelectorAll('dialog[open] button')).some((b) => /^(确认删除|Delete profile)$/u.test((b.innerText || '').trim()) && !b.disabled)`);
        await clickButton(['确认删除', 'Delete profile'], { rootSelector: 'dialog[open]' });
        await waitFn(`!document.querySelector('dialog[open]') && !(document.querySelector('main ul')?.innerText || '').includes('Alt Mode')`);
        if (fs.existsSync(path.join(sandbox.env.AW_HOME, 'config-profiles', 'alt-mode.json'))) {
          throw new AssertionFailure('U07f7 deleted profile file alt-mode.json still exists on disk');
        }

        // 8. ProfilesView UI prune + non-active damaged profile delete + damaged default rebuild (005075b58)
        const uiDefaultPath = path.join(sandbox.env.AW_HOME, 'config-profiles', 'default.json');
        const uiBrokenPath = path.join(sandbox.env.AW_HOME, 'config-profiles', 'broken-ui.json');
        const uiProfileStaleCanary = 'private-profile-ui-407';
        const uiDefaultDocBefore = JSON.parse(fs.readFileSync(uiDefaultPath, 'utf8'));
        uiDefaultDocBefore.plugins['ui-local/i18n-probe'].common.set.legacyProfileUiKey = uiProfileStaleCanary;
        fs.writeFileSync(uiDefaultPath, JSON.stringify(uiDefaultDocBefore, null, 2) + '\n', 'utf8');
        fs.writeFileSync(uiBrokenPath, '{broken-ui-json\n', 'utf8');
        const reloadProfilesView = async () => {
          await clickButton(['Agent', 'Agents'], { rootSelector: 'nav, aside' });
          await waitFn(`Boolean(document.querySelector('section[aria-label="全局网络代理"], section[aria-label="Global network proxy"]'))`);
          await clickButton(['配置方案', 'Config profiles'], { rootSelector: 'nav, aside' });
          await waitFn(`Boolean(document.querySelector('main ul'))`);
        };
        await reloadProfilesView();
        await waitFn(`(() => {
          const items = Array.from(document.querySelectorAll('main ul > li'));
          const def = items.find((li) => /默认方案|Default profile/u.test(li.innerText || ''));
          const brk = items.find((li) => (li.innerText || '').includes('broken-ui'));
          return Boolean(def && /含过时配置|Obsolete settings/u.test(def.innerText || '') && /一键清理失效项|Clean up invalid settings/u.test(def.innerText || ''))
            && Boolean(brk && /文件损坏|Damaged file/u.test(brk.innerText || ''));
        })()`);
        const clickPruneDefault = await evalJson(`(() => {
          const def = Array.from(document.querySelectorAll('main ul > li')).find((li) => /默认方案|Default profile/u.test(li.innerText || ''));
          const btn = def && Array.from(def.querySelectorAll('button')).find((b) => /^(一键清理失效项|Clean up invalid settings)$/u.test((b.innerText || '').trim()));
          if (!btn) return JSON.stringify({ found: false });
          btn.click();
          return JSON.stringify({ found: true });
        })()`);
        if (!clickPruneDefault.found) throw new AssertionFailure('U07f8 prune button for default profile not found', clickPruneDefault);
        await waitFn(`Boolean(document.querySelector('dialog[open]')) && Array.from(document.querySelectorAll('dialog[open] button')).some((b) => /^(确认清理|Confirm cleanup)$/u.test((b.innerText || '').trim()) && !b.disabled)`, 30_000);
        const pruneModalText = await evalJson(`JSON.stringify(document.querySelector('dialog[open]')?.innerText || '')`);
        if (!pruneModalText.includes('legacyProfileUiKey') || pruneModalText.includes(uiProfileStaleCanary)) {
          throw new AssertionFailure('U07f8 prune modal missing legacyProfileUiKey or leaked canary value', { pruneModalText });
        }
        await clickButton(['确认清理', 'Confirm cleanup'], { rootSelector: 'dialog[open]' });
        await waitFn(`/已清理失效项|Invalid settings cleared/u.test(document.querySelector('dialog[open]')?.innerText || '')`, 30_000);
        await clickButton(['完成', 'Done'], { rootSelector: 'dialog[open]' });
        await waitFn(`!document.querySelector('dialog[open]')`);
        const uiDefaultAfterPrune = JSON.parse(fs.readFileSync(uiDefaultPath, 'utf8'));
        if (Object.hasOwn(uiDefaultAfterPrune?.plugins?.['ui-local/i18n-probe']?.common?.set ?? {}, 'legacyProfileUiKey')) {
          throw new AssertionFailure('U07f8 UI prune did not remove legacyProfileUiKey from default.json on disk', uiDefaultAfterPrune);
        }

        // Delete non-active damaged profile broken-ui via UI
        const clickDeleteBroken = await evalJson(`(() => {
          const brk = Array.from(document.querySelectorAll('main ul > li')).find((li) => (li.innerText || '').includes('broken-ui'));
          const btn = brk && Array.from(brk.querySelectorAll('button')).find((b) => /^(删除|Delete)$/u.test((b.innerText || '').trim()) && !b.disabled);
          if (!btn) return JSON.stringify({ found: false });
          btn.click();
          return JSON.stringify({ found: true });
        })()`);
        if (!clickDeleteBroken.found) throw new AssertionFailure('U07f8 Delete button for broken-ui not found/enabled', clickDeleteBroken);
        await waitFn(`Boolean(document.querySelector('dialog[open]')) && Array.from(document.querySelectorAll('dialog[open] button')).some((b) => /^(确认删除|Delete profile)$/u.test((b.innerText || '').trim()) && !b.disabled)`);
        await clickButton(['确认删除', 'Delete profile'], { rootSelector: 'dialog[open]' });
        await waitFn(`!document.querySelector('dialog[open]') && !(document.querySelector('main ul')?.innerText || '').includes('broken-ui')`);
        if (fs.existsSync(uiBrokenPath)) {
          throw new AssertionFailure('U07f8 UI delete did not remove broken-ui.json from disk');
        }

        // Corrupt non-active default.json and rebuild it from current settings via UI
        fs.writeFileSync(uiDefaultPath, '{corrupt-ui-default\n', 'utf8');
        await reloadProfilesView();
        await waitFn(`(() => {
          const def = Array.from(document.querySelectorAll('main ul > li')).find((li) => /默认方案|Default profile/u.test(li.innerText || ''));
          return Boolean(def && /文件损坏|Damaged file/u.test(def.innerText || '') && /用当前生效配置重建默认方案|Rebuild default profile from current settings/u.test(def.innerText || ''));
        })()`);
        const clickRebuildDefault = await evalJson(`(() => {
          const def = Array.from(document.querySelectorAll('main ul > li')).find((li) => /默认方案|Default profile/u.test(li.innerText || ''));
          const delBtn = def && Array.from(def.querySelectorAll('button')).find((b) => /^(删除|Delete)$/u.test((b.innerText || '').trim()));
          const rebuildBtn = def && Array.from(def.querySelectorAll('button')).find((b) => /^(用当前生效配置重建默认方案|Rebuild default profile from current settings)$/u.test((b.innerText || '').trim()) && !b.disabled);
          if (!rebuildBtn) return JSON.stringify({ found: false, deleteDisabled: Boolean(delBtn?.disabled) });
          rebuildBtn.click();
          return JSON.stringify({ found: true, deleteDisabled: Boolean(delBtn?.disabled) });
        })()`);
        if (!clickRebuildDefault.found || !clickRebuildDefault.deleteDisabled) {
          throw new AssertionFailure('U07f8 damaged default row must protect Delete and expose enabled Rebuild button', clickRebuildDefault);
        }
        await waitFn(`Boolean(document.querySelector('dialog[open]')) && Array.from(document.querySelectorAll('dialog[open] button')).some((b) => /^(确认重建|Confirm rebuild)$/u.test((b.innerText || '').trim()) && !b.disabled)`, 30_000);
        const rebuildModalText = await evalJson(`JSON.stringify(document.querySelector('dialog[open]')?.innerText || '')`);
        if (!/请先核对备份|Check your backup first/u.test(rebuildModalText)) {
          throw new AssertionFailure('U07f8 rebuild default modal missing backup warning', { rebuildModalText });
        }
        await clickButton(['确认重建', 'Confirm rebuild'], { rootSelector: 'dialog[open]' });
        await waitFn(`!document.querySelector('dialog[open]')`, 30_000);
        await waitFn(`(() => {
          const def = Array.from(document.querySelectorAll('main ul > li')).find((li) => /默认方案|Default profile/u.test(li.innerText || ''));
          return Boolean(def) && /已对齐|Matches settings/u.test(def.innerText || '');
        })()`, 30_000);
        const uiDefaultAfterRebuild = JSON.parse(fs.readFileSync(uiDefaultPath, 'utf8'));
        if (uiDefaultAfterRebuild?.schemaVersion !== 2
          || uiDefaultAfterRebuild?.id !== 'default'
          || JSON.stringify(uiDefaultAfterRebuild).includes(secretVal)
          || Object.hasOwn(uiDefaultAfterRebuild?.plugins?.['ui-local/i18n-probe']?.common?.set ?? {}, 'secretToken')) {
          throw new AssertionFailure('U07f8 UI rebuild default produced invalid v2 file or leaked secret', uiDefaultAfterRebuild);
        }
        steps.push({ id: 'U07f8-profiles-ui-prune-damaged-delete-and-default-rebuild', status: 'pass' });

        // U07e2c: ConfigWorkspace residual old-key UI cleanup + active profile sync (005075b58)
        const uiStaleStoreCanary = 'private-ui-stale-509';
        const uiBaselinePath = path.join(sandbox.env.AW_HOME, 'config-profiles', 'baseline.json');
        const storeForUiStale = JSON.parse(fs.readFileSync(liveProviderStorePath, 'utf8'));
        storeForUiStale.common.legacyUiKey = uiStaleStoreCanary;
        fs.writeFileSync(liveProviderStorePath, JSON.stringify(storeForUiStale, null, 2) + '\n', 'utf8');
        const baselineForUiStale = JSON.parse(fs.readFileSync(uiBaselinePath, 'utf8'));
        baselineForUiStale.plugins['ui-local/i18n-probe'].common.set.legacyUiKey = uiStaleStoreCanary;
        fs.writeFileSync(uiBaselinePath, JSON.stringify(baselineForUiStale, null, 2) + '\n', 'utf8');

        await clickButton(['插件', 'Plugins'], { rootSelector: 'nav, aside' });
        await waitFn(`Array.from(document.querySelectorAll('main article')).some((a) => /多语言探针|I18n Probe/u.test(a.innerText || ''))`);
        await clickButton(['多语言探针', 'I18n Probe'], { rootSelector: 'main' });
        await waitFn(`Boolean(document.querySelector('main [role="tablist"]')) && /多语言探针|I18n Probe/u.test(document.querySelector('main h1')?.textContent || '')`);
        await clickButton(['配置', 'Configure'], { rootSelector: 'main [role="tablist"]' });
        await waitFn(`/插件已移除的旧配置项|Settings removed by the plugin/u.test(document.querySelector('main')?.innerText || '') && (document.querySelector('main')?.innerText || '').includes('legacyUiKey')`);
        const staleWorkspaceText = await evalJson(`JSON.stringify(document.body.innerText || '')`);
        if (staleWorkspaceText.includes(uiStaleStoreCanary) || !/\[已脱敏\]|\[redacted\]/u.test(staleWorkspaceText)) {
          throw new AssertionFailure('U07e2c ConfigWorkspace stale section leaked canary or omitted redaction mask', { staleWorkspaceText: staleWorkspaceText.slice(0, 800) });
        }
        await clickButton(['清除此项', 'Clear this item'], { rootSelector: 'main' });
        await waitFn(`/撤销清除|Undo clear/u.test(document.querySelector('main')?.innerText || '')`);
        await clickButton(['保存并生效', 'Save & apply'], { rootSelector: 'main' });
        await waitFn(`Boolean(document.querySelector('dialog[open]')) && Array.from(document.querySelectorAll('dialog[open] button')).some((b) => /^(确认保存并生效|Confirm save & apply)$/u.test((b.innerText || '').trim()) && !b.disabled)`, 30_000);
        const staleConfirmText = await evalJson(`JSON.stringify(document.querySelector('dialog[open]')?.innerText || '')`);
        if (!staleConfirmText.includes('legacyUiKey') || staleConfirmText.includes(uiStaleStoreCanary)) {
          throw new AssertionFailure('U07e2c ConfigSaveDiffModal missing stale-key diff note or leaked canary', { staleConfirmText });
        }
        await clickButton(['确认保存并生效', 'Confirm save & apply'], { rootSelector: 'dialog[open]' });
        await waitFn(`/配置已保存|Saved/u.test(document.querySelector('dialog[open]')?.innerText || '')`, 30_000);
        await clickButton(['关闭', 'Close'], { rootSelector: 'dialog[open]' });
        await waitFn(`!document.querySelector('dialog[open]') && !/插件已移除的旧配置项|Settings removed by the plugin/u.test(document.querySelector('main')?.innerText || '')`, 30_000);
        const storeAfterUiStaleClear = JSON.parse(fs.readFileSync(liveProviderStorePath, 'utf8'));
        const baselineAfterUiStaleClear = JSON.parse(fs.readFileSync(uiBaselinePath, 'utf8'));
        if (Object.hasOwn(storeAfterUiStaleClear?.common ?? {}, 'legacyUiKey')
          || storeAfterUiStaleClear?.common?.secretToken !== secretVal
          || Object.hasOwn(baselineAfterUiStaleClear?.plugins?.['ui-local/i18n-probe']?.common?.set ?? {}, 'legacyUiKey')) {
          throw new AssertionFailure('U07e2c ConfigWorkspace stale key clear did not persist Store + active profile sync or disturbed secretToken', {
            storeAfterUiStaleClear,
            baselineAfterUiStaleClear,
          });
        }
        steps.push({ id: 'U07e2c-config-workspace-residual-key-cleanup', status: 'pass' });

        // U07h1: Project-context global corrupted host-config reset modal -> AI handoff context/target separation,
        // live credential + U+2028 line-separator redaction & copy zero file side-effects (b2404283b).
        const handoffSecretCanary = 'sk-handoff9876543210';
        const secretProjName = `proj-token=${handoffSecretCanary}-\u2028tail`;
        const secretProjDir = path.join(sandbox.root, secretProjName);
        fs.mkdirSync(secretProjDir, { recursive: true });
        const secretGitInit = runCmd('git', ['init', '-q'], { cwd: secretProjDir, env: sandbox.env });
        if (secretGitInit.exitCode !== 0) {
          throw new AssertionFailure('U07h1 git init failed for credential-redaction probe project', secretGitInit);
        }
        const globalCodexCfgPath = path.join(sandbox.env.CODEX_HOME, 'config.toml');
        const globalCodexCorruptRaw = 'model = "gpt-5"\n[broken-global-codex\n';
        fs.writeFileSync(globalCodexCfgPath, globalCodexCorruptRaw, 'utf8');
        const globalCodexShaBefore = sha256File(globalCodexCfgPath);
        const quarantineRoot = path.join(sandbox.env.AW_HOME, 'quarantine');
        const quarantineCountBefore = fs.existsSync(quarantineRoot) ? walkRelativeFiles(quarantineRoot).length : 0;
        execStep('U07h1a-enable-codex-for-global-corrupt-probe', [
          'target', 'set', 'generic', 'codex', '--context', 'user', '--force', '--json',
        ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.set' });
        const resolveSecretProjRes = await fetch(uiSession.url.origin + '/api/projects/resolve', {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: secretProjDir, addedVia: 'manual' }),
        });
        if (resolveSecretProjRes.status !== 200) {
          throw new AssertionFailure('U07h1 failed to register/select probe project via POST /api/projects/resolve', {
            status: resolveSecretProjRes.status,
            body: await resolveSecretProjRes.text(),
          });
        }
        await runAbAsync(abSession, ['reload']);
        await runAbAsync(abSession, ['wait', '--load', 'networkidle']);
        await new Promise((resolve) => setTimeout(resolve, 400));
        await evalJson(`(() => {
          const dlg = document.querySelector('dialog[open]');
          if (!dlg) return JSON.stringify({ dismissed: false });
          const later = Array.from(dlg.querySelectorAll('button'))
            .find((b) => /^(稍后处理|Later|关闭|Close)$/u.test((b.innerText || b.textContent || '').trim()));
          later?.click();
          return JSON.stringify({ dismissed: Boolean(later) });
        })()`);
        await waitFn(`Boolean(document.querySelector('main')) && Array.from(document.querySelectorAll('main button[aria-expanded]')).some((b) => /待处理异常|Issues to resolve/u.test((b.innerText || b.textContent || '').trim()))`, 30_000);
        const expandAttention = await evalJson(`(() => {
          const btn = Array.from(document.querySelectorAll('main button[aria-expanded]'))
            .find((b) => /待处理异常|Issues to resolve/u.test((b.innerText || b.textContent || '').trim()));
          if (!btn) return JSON.stringify({ found: false });
          if (btn.getAttribute('aria-expanded') !== 'true') btn.click();
          return JSON.stringify({ found: true });
        })()`);
        if (!expandAttention.found) throw new AssertionFailure('U07h1 GridAttentionBar toggle not found', expandAttention);
        await waitFn(`Array.from(document.querySelectorAll('main button[aria-haspopup="dialog"]')).some((b) => /Codex.*(恢复配置|备份并重置恢复|Recover settings|Back up & reset)/u.test((b.getAttribute('aria-label') || b.innerText || '').trim()))`, 30_000);
        const openGlobalRecover = await evalJson(`(() => {
          const btn = Array.from(document.querySelectorAll('main button[aria-haspopup="dialog"]'))
            .find((b) => /Codex.*(恢复配置|备份并重置恢复|Recover settings|Back up & reset)/u.test((b.getAttribute('aria-label') || b.innerText || '').trim()));
          if (!btn) return JSON.stringify({ found: false });
          btn.click();
          return JSON.stringify({ found: true });
        })()`);
        if (!openGlobalRecover.found) throw new AssertionFailure('U07h1 global Codex recovery trigger not found', openGlobalRecover);
        await waitFn(`Boolean(document.querySelector('dialog[open]')) && Array.from(document.querySelectorAll('dialog[open] button')).some((b) => /交给 Agent 处理|Ask an Agent/u.test((b.innerText || b.textContent || '').trim()))`, 30_000);
        await clickButton(['交给 Agent 处理', 'Ask an Agent'], { rootSelector: 'dialog[open]', exact: false });
        await waitFn(`Boolean(document.querySelector('dialog[open] pre[aria-label="脱敏求助提示词"], dialog[open] pre[aria-label="Sanitized troubleshooting prompt"]'))`);
        const expandPromptBtn = await evalJson(`(() => {
          const btn = Array.from(document.querySelectorAll('dialog[open] button'))
            .find((b) => /^(查看完整提示词|View full prompt)$/u.test((b.innerText || b.textContent || '').trim()));
          if (btn) btn.click();
          return JSON.stringify({ expanded: Boolean(btn) });
        })()`);
        if (expandPromptBtn.expanded) {
          await waitFn(`Array.from(document.querySelectorAll('dialog[open] button')).some((b) => /^(收起提示词|Hide full prompt)$/u.test((b.innerText || b.textContent || '').trim()))`);
        }
        const handoffPromptText = await evalJson(`JSON.stringify(document.querySelector('dialog[open] pre[aria-label="脱敏求助提示词"], dialog[open] pre[aria-label="Sanitized troubleshooting prompt"]')?.textContent || '')`);
        if (!/(?:- 上下文：当前项目（|- Context: Current project \()/u.test(handoffPromptText)
          || !/(?:Codex · 全局|Codex · Global)/u.test(handoffPromptText)
          || !handoffPromptText.includes('config.toml')
          || !handoffPromptText.includes('[redacted]')
          || handoffPromptText.includes(handoffSecretCanary)
          || /[\u2028\u2029]/u.test(handoffPromptText)) {
          throw new AssertionFailure('U07h1 live AI handoff prompt failed context/target separation or credential/U+2028 redaction', {
            handoffPromptText,
          });
        }
        await clickButton(['复制提示词', 'Copy prompt'], { rootSelector: 'dialog[open]' });
        await new Promise((resolve) => setTimeout(resolve, 200));
        const quarantineCountAfter = fs.existsSync(quarantineRoot) ? walkRelativeFiles(quarantineRoot).length : 0;
        if (sha256File(globalCodexCfgPath) !== globalCodexShaBefore || quarantineCountAfter !== quarantineCountBefore) {
          throw new AssertionFailure('U07h1 copying AI handoff prompt mutated global config or created quarantine files', {
            shaChanged: sha256File(globalCodexCfgPath) !== globalCodexShaBefore,
            quarantineCountBefore,
            quarantineCountAfter,
          });
        }
        await clickButton(['取消', 'Cancel', '关闭', 'Close'], { rootSelector: 'dialog[open]' });
        await waitFn(`!document.querySelector('dialog[open]')`);
        fs.rmSync(globalCodexCfgPath, { force: true });
        execStep('U07h1b-restore-generic-target', [
          'target', 'set', 'generic', '--context', 'user', '--json',
        ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.set' });
        steps.push({ id: 'U07h1-ai-handoff-context-separation-redaction-and-zero-side-effect', status: 'pass' });

        // U07h2: Real Grok project-scope install preview/execute -> L1 auto-trust + L2 Changes concrete trust path,
        // post-execution L1 omits preflight card while L2 Permissions tab retains applied changeHostPermissions (b2404283b).
        let trustAndPermissionDetailsE2E = { status: 'skipped' };
        const targetsProbeRes = await fetch(uiSession.url.origin + '/api/targets', { headers: authHeaders });
        const targetsProbeJson = await targetsProbeRes.json();
        const grokAvailable = (targetsProbeJson?.result?.data?.availability ?? [])
          .some((t) => t.id === 'grok' && t.availability === 'available');
        if (!grokAvailable) {
          trustAndPermissionDetailsE2E = { status: 'verified-unreachable', reason: 'grok CLI unavailable on PATH' };
          steps.push({ id: 'U07h2-details-drawer-trust-and-permissions', status: 'verified-unreachable' });
        } else {
          execStep('U07h2a-enable-project-grok-target', [
            'target', 'set', 'generic', 'grok', '--context', 'project', '--json',
          ], { expectedExit: 0, expectedStatus: 'success', expectedCommand: 'target.set' });
          const resolveMainProjRes = await fetch(uiSession.url.origin + '/api/projects/resolve', {
            method: 'POST',
            headers: { ...authHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: sandbox.project, addedVia: 'manual' }),
          });
          if (resolveMainProjRes.status !== 200) {
            throw new AssertionFailure('U07h2 failed to select sandbox.project via POST /api/projects/resolve', {
              status: resolveMainProjRes.status,
              body: await resolveMainProjRes.text(),
            });
          }
          await runAbAsync(abSession, ['reload']);
          await runAbAsync(abSession, ['wait', '--load', 'networkidle']);
          await waitFn(`Array.from(document.querySelectorAll('main article')).some((a) => /Grok 权限探针|Grok Perm Probe/u.test(a.innerText || ''))`, 30_000);
          await clickButton(['Grok 权限探针', 'Grok Perm Probe'], { rootSelector: 'main' });
          await waitFn(`/Grok 权限探针|Grok Perm Probe/u.test(document.querySelector('main h1')?.textContent || '')`);
          await clickButton(['安装', 'Install'], { rootSelector: 'main' });
          await waitFn(`Boolean(document.querySelector('dialog[open] input[name="location"][value="project"]'))`, 30_000);
          await evalJson(`(() => {
            const radio = document.querySelector('dialog[open] input[name="location"][value="project"]');
            if (!radio) return JSON.stringify({ found: false });
            radio.click();
            return JSON.stringify({ found: true, checked: radio.checked });
          })()`);
          await waitFn(`Boolean(document.querySelector('dialog[open]')) && /将自动完成|Will run automatically/u.test(document.querySelector('dialog[open]')?.innerText || '')`, 30_000);
          const preExecL1Text = await evalJson(`JSON.stringify(document.querySelector('dialog[open]')?.innerText || '')`);
          if (preExecL1Text.includes('permissions.grok-perm-probe-read')) {
            throw new AssertionFailure('U07h2 L1 preview leaked internal permissions field name', { preExecL1Text });
          }
          // Expand L2 details drawer -> Changes tab must display concrete trust target paths (projectRoot & trusted_folders.toml)
          const openPreviewDrawer = await evalJson(`(() => {
            const dlg = document.querySelector('dialog[open]');
            const btn = dlg && Array.from(dlg.querySelectorAll('button[aria-expanded="false"]'))
              .find((b) => /查看详情|View details/u.test((b.innerText || b.textContent || '').trim()));
            if (!btn) return JSON.stringify({ found: false });
            btn.click();
            return JSON.stringify({ found: true });
          })()`);
          if (!openPreviewDrawer.found) throw new AssertionFailure('U07h2 preview details drawer toggle not found', openPreviewDrawer);
          await waitFn(`Boolean(document.querySelector('dialog[open] [role="tabpanel"]'))`);
          const previewDrawerText = await evalJson(`JSON.stringify(document.querySelector('dialog[open] [role="tabpanel"]')?.innerText || '')`);
          if (!previewDrawerText.includes(sandbox.project) || !previewDrawerText.includes('trusted_folders.toml')) {
            throw new AssertionFailure('U07h2 preview Changes tab missing concrete projectRoot or trusted_folders.toml path', {
              previewDrawerText,
              expectedProject: sandbox.project,
            });
          }
          // Confirm install -> wait for completion -> L1 must NOT re-show preflight card, L2 Permissions tab must retain applied rules
          await clickButton(['确认安装', '确认执行', 'Confirm install', 'Confirm & run'], { rootSelector: 'dialog[open]' });
          await waitFn(`/已完成|Completed/u.test(document.querySelector('dialog[open]')?.innerText || '')`, 45_000);
          const postExecL1Text = await evalJson(`JSON.stringify(document.querySelector('dialog[open]')?.innerText || '')`);
          if (/将自动完成|Will run automatically/u.test(postExecL1Text)) {
            throw new AssertionFailure('U07h2 post-execution L1 must not repeat "将自动完成 / Will run automatically" preflight card', { postExecL1Text });
          }
          const openPostDrawer = await evalJson(`(() => {
            const dlg = document.querySelector('dialog[open]');
            const btn = dlg && Array.from(dlg.querySelectorAll('button[aria-expanded="false"]'))
              .find((b) => /查看详情|View details/u.test((b.innerText || b.textContent || '').trim()));
            if (!btn) return JSON.stringify({ found: false });
            btn.click();
            return JSON.stringify({ found: true });
          })()`);
          if (!openPostDrawer.found) throw new AssertionFailure('U07h2 post-execution details drawer toggle not found', openPostDrawer);
          await waitFn(`Boolean(document.querySelector('dialog[open] [role="tablist"]'))`);
          await clickButton(['权限说明', 'Permissions'], { rootSelector: 'dialog[open] [role="tablist"]', exact: false });
          await waitFn(`(document.querySelector('dialog[open] [role="tabpanel"]')?.innerText || '').includes('config.toml')`);
          const postPermTabText = await evalJson(`JSON.stringify(document.querySelector('dialog[open] [role="tabpanel"]')?.innerText || '')`);
          const grokTrustFile = path.join(sandbox.env.GROK_HOME, 'trusted_folders.toml');
          const grokPermFile = path.join(sandbox.project, '.grok', 'config.toml');
          if (!postPermTabText.includes('.grok')
            || !/allow/i.test(postPermTabText)
            || !fs.existsSync(grokTrustFile)
            || !fs.existsSync(grokPermFile)) {
            throw new AssertionFailure('U07h2 post-execution L2 Permissions tab missing retained rules or Grok disk files missing', {
              postPermTabText,
              grokTrustFileExists: fs.existsSync(grokTrustFile),
              grokPermFileExists: fs.existsSync(grokPermFile),
            });
          }
          await clickButton(['关闭', 'Close', '完成', 'Done'], { rootSelector: 'dialog[open]' });
          await waitFn(`!document.querySelector('dialog[open]')`);
          trustAndPermissionDetailsE2E = { status: 'pass', host: 'grok' };
          steps.push({ id: 'U07h2-details-drawer-trust-and-permissions', status: 'pass', host: 'grok' });
        }

        // Return to user context & dirty a ConfigWorkspace draft, then verify single-layer merged draft exit dialog (e9adae6b3)
        await fetch(uiSession.url.origin + '/api/ui-state', {
          method: 'PATCH',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ activeProjectRoot: null }),
        });
        await runAbAsync(abSession, ['reload']);
        await runAbAsync(abSession, ['wait', '--load', 'networkidle']);
        await waitFn(`Array.from(document.querySelectorAll('main article')).some((a) => /多语言探针|I18n Probe/u.test(a.innerText || ''))`, 30_000);
        await clickButton(['多语言探针', 'I18n Probe'], { rootSelector: 'main' });
        await waitFn(`Boolean(document.querySelector('main [role="tablist"]'))`);
        await clickButton(['配置', 'Configure'], { rootSelector: 'main [role="tablist"]' });
        await waitFn(`Boolean(document.querySelector('main input[aria-label="执行模式"], main input[aria-label="Execution Mode"]'))`);
        await setControlValue('main input[aria-label="执行模式"], main input[aria-label="Execution Mode"]', 'unsaved-quit-draft');
        // Click explicit sidebar Quit button -> MUST open single-layer dialog combining quit confirmation & [role="alert"] draft warning
        await clickButton(['退出控制台', 'Quit console'], { rootSelector: 'aside footer' });
        await waitFn(`document.querySelectorAll('dialog[open]').length === 1 && Boolean(document.querySelector('dialog[open] [role="alert"]'))`);
        const draftQuitCheck = await evalJson(`JSON.stringify({
          dialogCount: document.querySelectorAll('dialog[open]').length,
          dialogText: document.querySelector('dialog[open]')?.innerText || '',
          alertText: document.querySelector('dialog[open] [role="alert"]')?.innerText || '',
        })`);
        if (draftQuitCheck.dialogCount !== 1
          || !/退出本地控制台|Quit local console/u.test(draftQuitCheck.dialogText)
          || !/未保存的配置或方案修改将丢失|Unsaved configuration or profile changes will be lost/u.test(draftQuitCheck.alertText)) {
          throw new AssertionFailure('U07g single-layer draft exit confirmation modal failed assertions', draftQuitCheck);
        }
        // Cancel first -> server must remain alive
        await clickButton(['取消', 'Cancel'], { rootSelector: 'dialog[open]' });
        await waitFn(`!document.querySelector('dialog[open]')`);
        const aliveAfterCancel = await fetch(uiSession.url.origin + '/api/bootstrap', { headers: authHeaders });
        if (aliveAfterCancel.status !== 200) {
          throw new AssertionFailure('U07g cancelling draft quit unexpectedly stopped aw ui server', { status: aliveAfterCancel.status });
        }

        steps.push({ id: 'U07f-config-profiles-chromium-e2e', status: 'pass', retainedRevisions: retainedRevisions.length });
        const errParsed = JSON.parse(await runAbAsync(abSession, ['errors', '--json']));
        const pageErrors = Array.isArray(errParsed) ? errParsed : (errParsed?.data?.errors ?? errParsed?.errors);
        if (!Array.isArray(pageErrors) || pageErrors.length !== 0) {
          throw new AssertionFailure('U07c expected an empty Chromium page error list', errParsed);
        }

        // Now confirm quit through the single-layer draft exit dialog -> UI transitions to stopped screen & server exits 0!
        await clickButton(['退出控制台', 'Quit console'], { rootSelector: 'aside footer' });
        await waitFn(`document.querySelectorAll('dialog[open]').length === 1 && Boolean(document.querySelector('dialog[open] [role="alert"]'))`);
        await clickButton(['确认退出', 'Quit console', 'Confirm quit', 'Quit'], { rootSelector: 'dialog[open]' });
        await waitFn(`/AW 本地控制台已退出|AW local console stopped/u.test(document.body.innerText || '')`, 20_000);
        const uiQuitClosed = await uiSession.closed;
        if (uiQuitClosed.code !== 0) {
          throw new AssertionFailure('U07g confirming draft quit did not exit aw ui cleanly with code 0', uiQuitClosed);
        }
        uiSession = null;
        steps.push({ id: 'U07g-single-layer-draft-quit-dialog', status: 'pass', exitCode: uiQuitClosed.code });

        await runAbAsync(abSession, ['close'], { timeout: 10_000 });
        abSession = null;
        browserE2E = {
          status: 'pass',
          viewports: ['1440x900', '960x760', '900x760', '390x844'],
          checks,
          localeToggle: {
            initial: initialLang,
            toggled: checks[1].lang,
            restored: checks.at(-1).lang,
            enCjkCards: checks.find((check) => check.lang === 'en').cjkCardCount,
          },
          trustAndPermissionDetailsE2E,
          pageErrors: pageErrors.length,
          uiCheck,
        };
        steps.push({ id: 'U07-headless-chromium-e2e', status: 'pass' });
      }
    }

    // U06e: Graceful shutdown via POST /api/session/shutdown -> exit 0 (when not already exited by U07g UI quit)
    if (uiSession) {
      const shutRes = await fetch(uiSession.url.origin + '/api/session/shutdown', {
        method: 'POST',
        headers: authHeaders,
      });
      const shutJson = await shutRes.json();
      const closed = await uiSession.closed;
      if (shutRes.status !== 200 || shutJson?.accepted !== true || closed.code !== 0) {
        throw new AssertionFailure('U06e graceful /api/session/shutdown failed', {
          status: shutRes.status,
          shutJson,
          closed,
        });
      }
      uiSession = null;
      steps.push({ id: 'U06e-graceful-shutdown', status: 'pass', exitCode: closed.code });
    }

    const report = { status: 'pass', stepCount: steps.length, steps, browserE2E };
    writeJson(path.join(evidenceSubdir, 'web-console.json'), report);
    return report;
  } finally {
    if (abSession) {
      await runAbAsync(abSession, ['close'], { timeout: 10_000 }).catch(() => {});
    }
    if (uiSession) {
      try { uiSession.child.kill('SIGTERM'); } catch { /* ignore */ }
      await uiSession.closed.catch(() => {});
    }
    cleanupIsolatedSandbox(sandbox, ctx.runId, ctx.opts.keepSandbox);
  }
}

async function runDelivery(ctx) {
  const evidenceSubdir = path.join(ctx.evidenceDir, 'delivery');
  fs.mkdirSync(evidenceSubdir, { recursive: true });
  const results = [];
  let anyFailed = false;
  for (const gateName of ctx.opts.gates) {
    const gate = DELIVERY_GATES[gateName];
    const startedAt = Date.now();
    let res;
    let commandLabel;
    if (gate.kind === 'builtin') {
      commandLabel = `builtin:${gateName}`;
      try {
        const out = await runCrossPluginRuntimeGate(ctx, evidenceSubdir);
        res = { exitCode: out.exitCode, stdout: out.stdout, stderr: out.stderr, durationMs: Date.now() - startedAt };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res = {
          exitCode: err instanceof BlockedError ? EXIT_BLOCKED : EXIT_FAIL,
          stdout: '',
          stderr: `${msg}\n${err?.detail ? JSON.stringify(err.detail, null, 2) + '\n' : ''}`,
          durationMs: Date.now() - startedAt,
          errorObj: err,
        };
      }
    } else {
      commandLabel = `${gate.cmd} ${gate.args.join(' ')}`;
      res = runCmd(gate.cmd, gate.args, {
        cwd: ctx.repoRoot,
        env: process.env,
        timeoutMs: 15 * 60_000,
      });
    }
    const stdoutLog = path.join(evidenceSubdir, `${gateName}.stdout.log`);
    const stderrLog = path.join(evidenceSubdir, `${gateName}.stderr.log`);
    fs.writeFileSync(stdoutLog, res.stdout, 'utf8');
    fs.writeFileSync(stderrLog, res.stderr, 'utf8');
    const passed = res.exitCode === 0;
    if (!passed) anyFailed = true;
    results.push({
      gate: gateName,
      command: commandLabel,
      description: gate.description,
      status: passed ? 'pass' : 'fail',
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      logs: { stdout: stdoutLog, stderr: stderrLog },
    });
    if (!passed) {
      if (res.errorObj instanceof BlockedError) {
        writeJson(path.join(evidenceSubdir, 'delivery.json'), { status: 'blocked', gates: results });
        throw res.errorObj;
      }
      break;
    }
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
    const extra = key === 'subagentV8' && val?.partB
      ? ` (partA=${val.partA?.status ?? 'unknown'}, partB=${val.partB.status}${val.partB.nativeTarget ? `:${val.partB.nativeTarget}` : ''})`
      : '';
    lines.push(`- ${key}: ${val?.status ?? 'unknown'}${extra}`);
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
    } else if (opts.command === 'command-plugin') {
      summary.sections.doctor = await runDoctor(ctx);
      summary.sections.commandPlugin = await runCommandPlugin(ctx);
    } else if (opts.command === 'subagent-v8') {
      summary.sections.doctor = await runDoctor(ctx);
      summary.sections.subagentV8 = await runSubagentV8(ctx);
    } else if (opts.command === 'web-feedback') {
      summary.sections.doctor = await runDoctor(ctx);
      summary.sections.webFeedback = await runWebFeedback(ctx);
    } else if (opts.command === 'eval-surface') {
      summary.sections.doctor = await runDoctor(ctx);
      summary.sections.evalSurface = await runEvalSurface(ctx);
    } else if (opts.command === 'web-console') {
      summary.sections.doctor = await runDoctor(ctx);
      summary.sections.webConsole = await runWebConsole(ctx);
    } else if (opts.command === 'delivery') {
      summary.sections.doctor = await runDoctor(ctx);
      summary.sections.delivery = await runDelivery(ctx);
    } else if (opts.command === 'all') {
      summary.sections.doctor = await runDoctor(ctx);
      summary.sections.cliLifecycle = await runCliLifecycle(ctx);
      summary.sections.commandPlugin = await runCommandPlugin(ctx);
      summary.sections.subagentV8 = await runSubagentV8(ctx);
      summary.sections.webFeedback = await runWebFeedback(ctx);
      summary.sections.evalSurface = await runEvalSurface(ctx);
      summary.sections.webConsole = await runWebConsole(ctx);
      summary.sections.delivery = await runDelivery(ctx);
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
