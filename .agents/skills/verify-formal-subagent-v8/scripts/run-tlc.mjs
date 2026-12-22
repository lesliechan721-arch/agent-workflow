#!/usr/bin/env node
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(SKILL_DIR, '..', '..', '..');
const MODELS_DIR = path.join(SKILL_DIR, 'models');

const TLA_RELEASE_TAG = 'v1.7.4';
const TLA_JAR_NAME = `tla2tools-${TLA_RELEASE_TAG}.jar`;
const TLA_JAR_URL = `https://github.com/tlaplus/tlaplus/releases/download/${TLA_RELEASE_TAG}/tla2tools.jar`;
const TLA_JAR_SHA256 = '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88';

const COVERED_FILES = [
  'plugins/agent-subagent/commands/scripts/worker.mjs',
  'plugins/agent-subagent/commands/scripts/runtime/adapter-channel.mjs',
  'plugins/agent-subagent/commands/scripts/runtime/commands.mjs',
  'plugins/agent-subagent/commands/scripts/runtime/processes.mjs',
  'plugins/agent-subagent/commands/scripts/runtime/store.mjs',
  'plugins/agent-subagent/commands/scripts/runtime/protocol.mjs',
];

const PROFILES = {
  'comm-delivery-none': {
    tla: 'SubagentComm.tla',
    cfg: 'SubagentCommDeliveryNone.cfg',
    description: 'Delivery, outbox/gap accounting & awaitingParent (passiveDelivery=none)',
  },
  'comm-delivery-in-turn': {
    tla: 'SubagentComm.tla',
    cfg: 'SubagentCommDeliveryInTurn.cfg',
    description: 'Delivery, outbox/gap accounting, drain & awaitingParent (passiveDelivery=in-turn)',
  },
  'comm-delivery-turn-boundary': {
    tla: 'SubagentComm.tla',
    cfg: 'SubagentCommDeliveryTurnBoundary.cfg',
    description: 'Delivery, turn-boundary child confirmation, drain & awaitingParent (passiveDelivery=turn-boundary)',
  },
  'comm-wakeup': {
    tla: 'SubagentComm.tla',
    cfg: 'SubagentCommWakeup.cfg',
    description: 'NoStaleWakeupAfterDelivery & NoWakeupAfterTerminalFinal (passiveDelivery=in-turn)',
  },
  'lifecycle-core': {
    tla: 'SubagentLifecycle.tla',
    cfg: 'SubagentLifecycleCore.cfg',
    description: 'Resume exclusion, completed proof, post-answer fault preservation & recovery consistency',
  },
  'lifecycle-recovery': {
    tla: 'SubagentLifecycle.tla',
    cfg: 'SubagentLifecycleRecovery.cfg',
    description: 'NoStaleSupersededTurnRecovery across Turn 1 -> Turn 2 invalidation crash windows',
  },
  'lifecycle-observe': {
    tla: 'SubagentLifecycle.tla',
    cfg: 'SubagentLifecycleObserve.cfg',
    description: 'Two-step owner.json -> final.json observation refresh & POSIX stopRun expiry/scope cleanup',
  },
  'lifecycle-stop-win32': {
    tla: 'SubagentLifecycle.tla',
    cfg: 'SubagentLifecycleStopWin32.cfg',
    description: 'Two-step owner.json -> final.json observation refresh & Windows two-phase expired stopRun cleanup',
  },
};

const DEFAULT_ALL_PROFILES = [
  'comm-delivery-none',
  'comm-delivery-in-turn',
  'comm-delivery-turn-boundary',
  'comm-wakeup',
  'lifecycle-core',
  'lifecycle-recovery',
  'lifecycle-observe',
  'lifecycle-stop-win32',
];

function printHelp() {
  process.stdout.write(`Usage: node .agents/skills/verify-formal-subagent-v8/scripts/run-tlc.mjs [options]

Options:
  --profile <all|comm-delivery-none|comm-delivery-in-turn|comm-delivery-turn-boundary|comm-wakeup|lifecycle-core|lifecycle-recovery|lifecycle-observe|lifecycle-stop-win32>
                                   Profile to run (default: all)
  --format <text|json>             Output format (default: text)
  --tla <path>                     Override TLA+ spec path (requires single profile)
  --jar <path>                     Use a specific tla2tools.jar path
  --allow-custom-jar               Skip pinned SHA-256 verification for --jar
  --offline                        Fail with exit code 3 if pinned jar is missing
  --workers <auto|N>               TLC -workers value (default: auto)
  --evidence-dir <dir>             Directory for logs and summary.json
  --help, -h                       Show this help message

Exit codes:
  0  All selected profiles passed with no invariant violations
  1  One or more target invariants violated (counterexample recorded)
  2  Invalid CLI arguments
  3  Environment, tool, SHA-256, parse, or TLC runtime failure
`);
}

class CliError extends Error {
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

function requireArgValue(argv, index, flag) {
  const next = argv[index + 1];
  if (next === undefined || next === '' || next.startsWith('--')) {
    throw new CliError(`Missing value for ${flag}.`, 2);
  }
  return next;
}

function parseArgs(argv) {
  const opts = {
    profile: 'all',
    format: 'text',
    tlaPath: null,
    jarPath: null,
    allowCustomJar: false,
    offline: false,
    workers: 'auto',
    evidenceDir: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--offline') {
      opts.offline = true;
    } else if (arg === '--allow-custom-jar') {
      opts.allowCustomJar = true;
    } else if (arg === '--profile') {
      opts.profile = requireArgValue(argv, i, '--profile');
      i += 1;
    } else if (arg === '--format') {
      opts.format = requireArgValue(argv, i, '--format');
      i += 1;
    } else if (arg === '--tla') {
      opts.tlaPath = path.resolve(requireArgValue(argv, i, '--tla'));
      i += 1;
    } else if (arg === '--jar') {
      opts.jarPath = path.resolve(requireArgValue(argv, i, '--jar'));
      i += 1;
    } else if (arg === '--workers') {
      opts.workers = requireArgValue(argv, i, '--workers');
      i += 1;
    } else if (arg === '--evidence-dir') {
      opts.evidenceDir = path.resolve(requireArgValue(argv, i, '--evidence-dir'));
      i += 1;
    } else {
      throw new CliError(`Unknown argument: ${arg}`, 2);
    }
  }
  if (!opts.help) {
    if (opts.profile !== 'all' && !Object.hasOwn(PROFILES, opts.profile)) {
      throw new CliError(
        `Invalid --profile "${opts.profile}". Expected all|${Object.keys(PROFILES).join('|')}.`,
        2,
      );
    }
    if (opts.format !== 'text' && opts.format !== 'json') {
      throw new CliError(`Invalid --format "${opts.format}". Expected text|json.`, 2);
    }
    if (!opts.workers || !/^(auto|[1-9][0-9]*)$/.test(opts.workers)) {
      throw new CliError(`Invalid --workers "${opts.workers}". Expected auto or positive integer.`, 2);
    }
    if (opts.tlaPath !== null) {
      if (opts.profile === 'all') {
        throw new CliError('--tla requires selecting a specific --profile (not "all").', 2);
      }
      if (!fs.existsSync(opts.tlaPath) || !fs.statSync(opts.tlaPath).isFile()) {
        throw new CliError(`TLA+ spec must be an existing file: ${opts.tlaPath}`, 2);
      }
    }
    if (opts.jarPath !== null && (!fs.existsSync(opts.jarPath) || !fs.statSync(opts.jarPath).isFile())) {
      throw new CliError(`Specified tla2tools.jar must be an existing file: ${opts.jarPath}`, 2);
    }
  }
  return opts;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function parseJavaMajor(versionOutput) {
  const match = /version "(\d+)(?:\.(\d+))?/u.exec(versionOutput);
  if (!match) return null;
  const first = Number(match[1]);
  const second = match[2] ? Number(match[2]) : 0;
  return first === 1 ? second : first;
}

function probeJava(javaBin) {
  try {
    const res = spawnSync(javaBin, ['-version'], { encoding: 'utf8', timeout: 5000 });
    const output = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim();
    if (res.status !== 0) return null;
    const major = parseJavaMajor(output);
    if (major === null || major < 11) return null;
    const firstLine = output.split(/\r?\n/u)[0] ?? output;
    return { bin: javaBin, major, versionLine: firstLine };
  } catch {
    return null;
  }
}

function findJava11Plus() {
  const candidates = [];
  if (process.env.JAVA_HOME) {
    candidates.push(path.join(process.env.JAVA_HOME, 'bin', 'java'));
  }
  candidates.push('java');
  if (process.platform === 'darwin') {
    for (const v of ['21', '17', '11+']) {
      try {
        const home = execFileSync('/usr/libexec/java_home', ['-v', v], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (home) candidates.push(path.join(home, 'bin', 'java'));
      } catch {
        // Ignore unavailable macOS JDK version.
      }
    }
    candidates.push('/opt/homebrew/opt/openjdk/bin/java');
    candidates.push('/usr/local/opt/openjdk/bin/java');
  }
  const seen = new Set();
  for (const bin of candidates) {
    if (seen.has(bin)) continue;
    seen.add(bin);
    const info = probeJava(bin);
    if (info) return info;
  }
  throw new CliError(
    'No Java >= 11 runtime found. Install OpenJDK 11+ (e.g. Temurin 21) or set JAVA_HOME.',
    3,
  );
}

function resolveTlaJar(opts) {
  const localCachePath = path.join(REPO_ROOT, '.tmp', 'verify-formal-subagent-v8', 'tools', TLA_JAR_NAME);
  const sharedRepoCachePath = path.join(REPO_ROOT, '.tmp', 'verify-formal-process-lock', 'tools', TLA_JAR_NAME);
  const homeCachePath = path.join(os.homedir(), '.cache', 'tlaplus', TLA_JAR_NAME);
  const explicit = opts.jarPath ?? (process.env.TLA2TOOLS_JAR ? path.resolve(process.env.TLA2TOOLS_JAR) : null);

  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new CliError(`Specified tla2tools.jar does not exist: ${explicit}`, 3);
    }
    const digest = sha256File(explicit);
    if (!opts.allowCustomJar && digest !== TLA_JAR_SHA256) {
      throw new CliError(
        `SHA-256 mismatch for ${explicit}: got ${digest}, expected ${TLA_JAR_SHA256} (${TLA_RELEASE_TAG}). Pass --allow-custom-jar to override.`,
        3,
      );
    }
    return { path: explicit, sha256: digest, source: 'explicit' };
  }

  for (const candidate of [localCachePath, sharedRepoCachePath, homeCachePath]) {
    if (fs.existsSync(candidate)) {
      const digest = sha256File(candidate);
      if (digest === TLA_JAR_SHA256) {
        return { path: candidate, sha256: digest, source: 'cache' };
      }
      throw new CliError(
        `Cached ${candidate} failed SHA-256 verification: got ${digest}, expected ${TLA_JAR_SHA256}. Delete the corrupted file and retry.`,
        3,
      );
    }
  }

  if (opts.offline) {
    throw new CliError(
      `Pinned ${TLA_JAR_NAME} not found locally and --offline was set. Expected at ${localCachePath}.`,
      3,
    );
  }

  fs.mkdirSync(path.dirname(localCachePath), { recursive: true });
  const tempPath = `${localCachePath}.download-${process.pid}-${crypto.randomUUID()}`;
  const curl = spawnSync('curl', ['-fsSL', '-o', tempPath, TLA_JAR_URL], {
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (curl.status !== 0 || !fs.existsSync(tempPath)) {
    fs.rmSync(tempPath, { force: true });
    throw new CliError(
      `Failed to download pinned ${TLA_JAR_NAME} from ${TLA_JAR_URL}: ${(curl.stderr ?? '').trim()}`,
      3,
    );
  }
  const digest = sha256File(tempPath);
  if (digest !== TLA_JAR_SHA256) {
    fs.rmSync(tempPath, { force: true });
    throw new CliError(
      `Downloaded ${TLA_JAR_NAME} failed SHA-256 verification: got ${digest}, expected ${TLA_JAR_SHA256}.`,
      3,
    );
  }
  fs.renameSync(tempPath, localCachePath);
  return { path: localCachePath, sha256: digest, source: 'downloaded' };
}

function readGitMetadata() {
  let head = null;
  let coveredDirty = [];
  try {
    head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const status = execFileSync('git', ['status', '--porcelain', '--', ...COVERED_FILES], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (status) {
      coveredDirty = status.split(/\r?\n/u).map((line) => line.trim());
    }
  } catch {
    // Non-git environment fallback.
  }
  return { head, coveredDirty };
}

function parseTlcOutput(output, exitCode) {
  const versionMatch = /^TLC2 Version [^\r\n]+/mu.exec(output);
  const invariantMatch = /^Error: Invariant ([A-Za-z0-9_]+) is violated(?:\.| by the initial state:)/mu.exec(output);
  const passedMatch = /Model checking completed\. No error has been found\./u.test(output);
  const statsMatch = /(\d+) states generated, (\d+) distinct states found, (\d+) states left on queue\./u.exec(output);
  const initZeroMatch = /Finished computing initial states:\s*0 distinct states generated/u.test(output);
  const depthMatch = /The depth of the complete state graph search is (\d+)\./u.exec(output);
  const finishedMatch = /Finished in ([^\r\n]+?) at /u.exec(output);

  const traceActions = [];
  const stateRegex = /^State (\d+): <([A-Za-z0-9_ ]+?)(?: line \d+[^\r\n]*)?>/gmu;
  let m;
  while ((m = stateRegex.exec(output)) !== null) {
    traceActions.push({ state: Number(m[1]), action: m[2].trim() });
  }

  const statesGenerated = statsMatch ? Number(statsMatch[1]) : (initZeroMatch ? 0 : null);
  const distinctStates = statsMatch ? Number(statsMatch[2]) : (initZeroMatch ? 0 : null);
  const statesLeftOnQueue = statsMatch ? Number(statsMatch[3]) : null;

  let status = 'error';
  if (invariantMatch) {
    status = 'violated';
  } else if (passedMatch && exitCode === 0 && distinctStates !== null && distinctStates > 0) {
    status = 'passed';
  }

  return {
    status,
    tlcVersion: versionMatch ? versionMatch[0].trim() : null,
    violatedInvariant: invariantMatch ? invariantMatch[1] : null,
    statesGenerated,
    distinctStates,
    statesLeftOnQueue,
    searchDepth: depthMatch ? Number(depthMatch[1]) : null,
    durationText: finishedMatch ? finishedMatch[1].trim() : null,
    traceLength: traceActions.length,
    traceActions,
  };
}

function readTopLevelModuleName(tlaPath) {
  const text = fs.readFileSync(tlaPath, 'utf8');
  const match = /^-{4,}\s+MODULE\s+([A-Za-z0-9_]+)\s+-{4,}/mu.exec(text);
  return match ? match[1] : null;
}

function runProfile(profileName, javaInfo, jarInfo, opts, evidenceDir) {
  const spec = PROFILES[profileName];
  const tlaPath = opts.tlaPath ?? path.join(MODELS_DIR, spec.tla);
  const cfgPath = path.join(MODELS_DIR, spec.cfg);
  const logPath = path.join(evidenceDir, `${profileName}.log`);
  const tlaDir = path.dirname(tlaPath);
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), `aw-tlc-subagent-${profileName}-`));
  const metaDir = path.join(scratchRoot, 'states');
  const needsIsolatedWorkDir = tlaDir !== MODELS_DIR;
  const workDir = needsIsolatedWorkDir ? path.join(scratchRoot, 'work') : MODELS_DIR;

  try {
    let effectiveCfg = cfgPath;
    let effectiveTla = tlaPath;
    if (needsIsolatedWorkDir) {
      fs.mkdirSync(workDir, { recursive: true });
      for (const entry of fs.readdirSync(tlaDir)) {
        if (!entry.endsWith('.tla')) continue;
        const srcEntry = path.join(tlaDir, entry);
        if (fs.statSync(srcEntry).isFile()) {
          fs.copyFileSync(srcEntry, path.join(workDir, entry));
        }
      }
      const moduleName = readTopLevelModuleName(tlaPath);
      const entryFileName = moduleName ? `${moduleName}.tla` : path.basename(tlaPath);
      fs.copyFileSync(tlaPath, path.join(workDir, entryFileName));
      fs.copyFileSync(cfgPath, path.join(workDir, path.basename(cfgPath)));
      effectiveCfg = path.basename(cfgPath);
      effectiveTla = entryFileName;
    }

    const args = [
      '-XX:+UseParallelGC',
      '-cp',
      jarInfo.path,
      'tlc2.TLC',
      '-workers',
      opts.workers,
      '-deadlock',
      '-metadir',
      metaDir,
      '-config',
      effectiveCfg,
      effectiveTla,
    ];
    const startedAt = Date.now();
    const proc = spawnSync(javaInfo.bin, args, {
      cwd: workDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const elapsedMs = Date.now() - startedAt;
    const combinedOutput = `${proc.stdout ?? ''}${proc.stderr ? `\n--- STDERR ---\n${proc.stderr}` : ''}`;
    fs.writeFileSync(logPath, combinedOutput, 'utf8');

    const parsed = parseTlcOutput(combinedOutput, proc.status);
    return {
      profile: profileName,
      description: spec.description,
      tlaFile: path.relative(REPO_ROOT, tlaPath),
      tlaSha256: sha256File(tlaPath),
      configFile: path.relative(REPO_ROOT, cfgPath),
      configSha256: sha256File(cfgPath),
      exitCode: proc.status,
      elapsedMs,
      logPath,
      command: [javaInfo.bin, ...args],
      ...parsed,
    };
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
}

function renderTextSummary(summary) {
  const lines = [];
  lines.push('Formal Verification: Agent Subagent Adapter v8 Protocol');
  lines.push(`HEAD: ${summary.git.head ?? 'unknown'} | Covered files dirty: ${summary.git.coveredDirty.length}`);
  lines.push(`JVM:  ${summary.java.versionLine} (${summary.java.bin})`);
  lines.push(`Tool: tla2tools ${TLA_RELEASE_TAG} (sha256=${summary.jar.sha256.slice(0, 16)}..., source=${summary.jar.source})`);
  lines.push(`Evidence: ${summary.evidenceDir}`);
  lines.push('');
  for (const r of summary.results) {
    const badge = r.status === 'passed' ? 'PASS' : r.status === 'violated' ? 'VIOLATED' : 'ERROR';
    const inv = r.violatedInvariant ? ` invariant=${r.violatedInvariant}` : '';
    const stats = r.distinctStates !== null
      ? ` distinct=${r.distinctStates} generated=${r.statesGenerated} depth=${r.searchDepth}`
      : '';
    lines.push(`[${badge}] ${r.profile} (${r.description})${inv}${stats} time=${r.elapsedMs}ms`);
    if (r.status === 'violated' && r.traceActions.length > 0) {
      const compact = r.traceActions.map((s) => `${s.state}:${s.action}`).join(' -> ');
      lines.push(`       trace (${r.traceLength} states): ${compact}`);
    }
    lines.push(`       log: ${r.logPath}`);
  }
  lines.push('');
  lines.push(`Overall: ${summary.overallStatus.toUpperCase()} (exit ${summary.exitCode})`);
  return `${lines.join('\n')}\n`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const javaInfo = findJava11Plus();
  const jarInfo = resolveTlaJar(opts);
  const git = readGitMetadata();

  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const evidenceDir = opts.evidenceDir
    ?? path.join(REPO_ROOT, '.tmp', 'verify-formal-subagent-v8', 'runs', runId);
  fs.mkdirSync(evidenceDir, { recursive: true });

  const profileList = opts.profile === 'all' ? DEFAULT_ALL_PROFILES : [opts.profile];
  const results = profileList.map((name) => runProfile(name, javaInfo, jarInfo, opts, evidenceDir));

  let overallStatus = 'passed';
  let exitCode = 0;
  if (results.some((r) => r.status === 'error')) {
    overallStatus = 'error';
    exitCode = 3;
  } else if (results.some((r) => r.status === 'violated')) {
    overallStatus = 'violated';
    exitCode = 1;
  }

  const summary = {
    schemaVersion: 1,
    runId,
    timestamp: new Date().toISOString(),
    overallStatus,
    exitCode,
    coveredFiles: COVERED_FILES,
    git,
    java: javaInfo,
    jar: {
      releaseTag: TLA_RELEASE_TAG,
      path: jarInfo.path,
      sha256: jarInfo.sha256,
      source: jarInfo.source,
    },
    evidenceDir,
    results,
  };

  const summaryPath = path.join(evidenceDir, 'summary.json');
  fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

  if (opts.format === 'json') {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(renderTextSummary(summary));
  }
  process.exit(exitCode);
}

try {
  main();
} catch (error) {
  const exitCode = error instanceof CliError ? error.exitCode : 3;
  process.stderr.write(`verify-formal-subagent-v8 error: ${error?.message ?? String(error)}\n`);
  process.exit(exitCode);
}
