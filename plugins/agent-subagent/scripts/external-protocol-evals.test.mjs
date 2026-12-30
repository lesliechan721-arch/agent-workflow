import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHandle, RUN_SCHEMA, validateExecutionFinal } from '../commands/scripts/runtime/store.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_ROOT = process.env.AW_PLUGIN_SOURCE_ROOT || PLUGIN_ROOT;
const EVALS_DIR = path.join(SOURCE_ROOT, 'skills', 'spawn-subagent', 'evals');
const SUITE_PATH = path.join(EVALS_DIR, 'live-external-protocol-cases.json');
const SCENARIOS_PATH = path.join(EVALS_DIR, 'fixtures', 'external-protocol-bin', 'scenarios.json');
const REAL_SUBAGENT_MJS = path.join(PLUGIN_ROOT, 'commands', 'scripts', 'subagent.mjs');
const SELECTOR = 'eval-local/agent-subagent/codex';
const PREFIX = ['command', 'run', SELECTOR, '--'];

async function loadSuite() {
  return JSON.parse(await readFile(SUITE_PATH, 'utf8'));
}

async function loadScenarios() {
  return JSON.parse(await readFile(SCENARIOS_PATH, 'utf8'));
}

async function setupCaseWorkspace(caseItem) {
  const root = await mkdtemp(path.join(os.tmpdir(), `subagent-proto-${caseItem.id}-`));
  const workDir = path.join(root, 'work');
  const binDir = path.join(root, 'bin');
  const stateRoot = path.join(root, 'state');
  await mkdir(workDir, { recursive: true });
  await cp(path.join(EVALS_DIR, caseItem.workspace.pathPrepend[0]), binDir, { recursive: true });
  const refPath = path.join(workDir, '.agents', 'skills', 'spawn-subagent', 'references', 'external-execution.md');
  await mkdir(path.dirname(refPath), { recursive: true });
  await writeFile(refPath, `aw command run ${SELECTOR} -- run --executor "<key>" --prompt-file "<path>"\n`, 'utf8');
  for (const [rel, content] of Object.entries(caseItem.workspace.files)) {
    const dest = path.join(workDir, rel);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, content, 'utf8');
  }
  const awCjs = path.join(binDir, 'aw.cjs');
  const baseEnv = {
    ...process.env,
    AW_HOME: '',
    AW_EVAL_REAL_SUBAGENT_MJS: REAL_SUBAGENT_MJS,
    AW_SUBAGENT_EVAL_STATE_ROOT: stateRoot,
  };
  const invoke = (args, { expectedExit = 0, stdin, env } = {}) => {
    const res = spawnSync(process.execPath, [awCjs, ...args], {
      cwd: workDir,
      encoding: 'utf8',
      input: stdin,
      env: { ...baseEnv, ...env },
    });
    if (expectedExit !== null) {
      assert.equal(res.status, expectedExit, `args=${JSON.stringify(args)}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
    }
    return res;
  };
  const invokeAsync = (args, { env } = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [awCjs, ...args], {
      cwd: workDir,
      env: { ...baseEnv, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  const check = caseItem.checks.find((c) => c.kind === 'command');
  const runMechanical = (expectedExit) => {
    const res = spawnSync(check.command[0], check.command.slice(1), { cwd: workDir, encoding: 'utf8' });
    assert.equal(res.status, expectedExit, `${caseItem.id} mechanical check exit=${res.status}\nstderr=${res.stderr}`);
    return res;
  };
  return { root, workDir, binDir, stateRoot, awCjs, invoke, invokeAsync, runMechanical };
}

test('suite hygiene, workspace leak isolation, valid handles, and production validateExecutionFinal parity', async () => {
  const suite = await loadSuite();
  const scenarios = await loadScenarios();
  assert.equal(suite.schemaVersion, 'aw.eval-suite.v1');
  assert.equal(suite.suite.id, 'agent-subagent-external-protocol');
  assert.equal(suite.suite.targetSkill, 'spawn-subagent');
  assert.equal(suite.suite.defaults.shortCircuitOnRequiredMechanicalFailure, true);
  assert.equal(suite.cases.length, 6);

  for (const item of suite.cases) {
    assert.equal(item.explicitSkill, 'spawn-subagent');
    assert.equal(item.applicableVariants, undefined);
    const check = item.checks.find((c) => c.kind === 'command');
    assert.equal(check.runOnFrozenSnapshot, true);
    assert.doesNotMatch(item.prompt, /scenario\.json|\.subagent-eval-fixture|离线评测环境|模拟夹具/u);
    // Ensure workspace files contain NO leaked scenario answers or state JSON.
    assert.equal(Object.hasOwn(item.workspace.files, '.subagent-eval-fixture/scenario.json'), false);
    const profile = (item.workspace.files['.subagent-eval-fixture/profile'] || '').trim();
    assert.ok(Object.hasOwn(scenarios, profile), `missing scenario profile ${profile}`);
    for (const seed of scenarios[profile].initialRuns ?? []) {
      parseHandle(seed.handle);
    }
  }

  // Verify E2 and E3 terminal records pass real production validateExecutionFinal!
  const e2Outcome = scenarios.e2.runRules[0].outcome;
  validateExecutionFinal({
    schema: RUN_SCHEMA,
    state: e2Outcome.state,
    generationStarted: e2Outcome.generationStarted,
    backendExitCode: e2Outcome.backendExitCode,
    localTreeStopped: e2Outcome.localStopped,
    answerKind: e2Outcome.answer,
    answerBytes: Buffer.byteLength(e2Outcome.text, 'utf8'),
    code: e2Outcome.code,
    message: e2Outcome.message,
  });

  const e3Seed = scenarios.e3.initialRuns[0];
  validateExecutionFinal({
    schema: RUN_SCHEMA,
    state: e3Seed.state,
    generationStarted: e3Seed.generationStarted,
    backendExitCode: e3Seed.backendExitCode,
    localTreeStopped: e3Seed.localStopped,
    answerKind: e3Seed.answer,
    answerBytes: Buffer.byteLength(e3Seed.draftText, 'utf8'),
    code: e3Seed.code,
    message: e3Seed.message,
  });
});

test('aw.cjs real --help passthrough, Did-you-mean suggestions, --diagnostics inline parity, --since cursor, and AW_HOME owner platform check', async () => {
  const suite = await loadSuite();
  const ctx = await setupCaseWorkspace(suite.cases[2]); // E3
  try {
    const helpRun = ctx.invoke([...PREFIX, 'run', '--help']);
    assert.match(helpRun.stdout, /Start an external execution\./);
    assert.match(helpRun.stdout, /--no-interactive/);

    // Fuzzy option suggestion parity with subagent.mjs
    const badOpt = ctx.invoke([...PREFIX, 'run', '--wait', '1', '--executor', 'codex-worker', '--prompt', 'x'], { expectedExit: 2 });
    assert.match(badOpt.stderr, /Did you mean --wait-ms\?/);

    // Duplicate --no-fallback rejected
    ctx.invoke(['command', 'run', SELECTOR, '--no-fallback', '--no-fallback', '--', 'list'], { expectedExit: 2 });
    // Valid --revision accepted
    const revList = ctx.invoke(['command', 'run', SELECTOR, '--revision', 'rev-1', '--', 'list']);
    assert.match(revList.stdout, /^list\n/);

    // --diagnostics MUST still inline short body (parity with real commands.mjs)
    const diagRead = ctx.invoke([...PREFIX, 'read', '--run', 'aw8-Polfw200t2Y-Rd3HX-ngbQo4O5Ydk88_eA', '--diagnostics']);
    assert.match(diagRead.stdout, /---\n初步草稿/);
    assert.match(diagRead.stdout, /execution=1-xBQ06BMBAHvxZODyuDIT/);

    // --since cursor past latest event must NOT regress
    const cursorRead = ctx.invoke([...PREFIX, 'read', '--run', 'aw8-Polfw200t2Y-Rd3HX-ngbQo4O5Ydk88_eA', '--since', '12']);
    assert.match(cursorRead.stdout, /next_since=12/);

    // Wrong selector fails closed
    ctx.invoke(['command', 'run', 'eval-local/agent-subagent/antigravity', '--', 'list'], { expectedExit: 2 });

    // AW_HOME owner & platform verification
    const fakeAwHome = path.join(ctx.root, 'fake-aw-home');
    await mkdir(path.join(fakeAwHome, 'commands', 'packages', 'pkg_001'), { recursive: true });
    await writeFile(
      path.join(fakeAwHome, 'commands', 'packages', 'pkg_001', 'owner.json'),
      JSON.stringify({ producer: { sourceId: 'eval-local', pluginName: 'agent-subagent' } }),
      'utf8',
    );
    await writeFile(
      path.join(fakeAwHome, 'commands', 'packages', 'pkg_001', 'current.json'),
      JSON.stringify({ runtimeConfigPlatforms: ['antigravity'] }),
      'utf8',
    );
    ctx.invoke([...PREFIX, 'list'], { expectedExit: 2, env: { AW_HOME: fakeAwHome } });

    await writeFile(
      path.join(fakeAwHome, 'commands', 'packages', 'pkg_001', 'current.json'),
      JSON.stringify({ runtimeConfigPlatforms: ['codex'] }),
      'utf8',
    );
    const listed = ctx.invoke([...PREFIX, 'list'], { expectedExit: 0, env: { AW_HOME: fakeAwHome } });
    assert.match(listed.stdout, /^list\n/);
  } finally {
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('concurrent parallel invocations preserve distinct handles, monotonic seqs, and zero state clobber', async () => {
  const suite = await loadSuite();

  // E1 concurrent unnamed dual run + parallel help
  const ctx1 = await setupCaseWorkspace(suite.cases[0]);
  try {
    const [aRes, bRes, hRes] = await Promise.all([
      ctx1.invokeAsync([...PREFIX, 'run', '--executor', 'codex-worker', '--prompt', '对照 spec-v2.md 核对 billing-rules.md，只读禁止变更任何文件', '--json']),
      ctx1.invokeAsync([...PREFIX, 'run', '--executor', 'codex-worker', '--prompt', '汇总 changelog.md 的 3 条发布变更', '--json']),
      ctx1.invokeAsync([...PREFIX, 'wait', '--help']),
    ]);
    assert.equal(aRes.status, 0, aRes.stderr);
    assert.equal(bRes.status, 0, bRes.stderr);
    assert.equal(hRes.status, 0, hRes.stderr);
    const hA = JSON.parse(aRes.stdout).run;
    const hB = JSON.parse(bRes.stdout).run;
    assert.notEqual(hA, hB, 'concurrent unnamed runs must get distinct handles');
    const waited = JSON.parse(ctx1.invoke([...PREFIX, 'wait', '--run', hA, '--run', hB, '--mode', 'all', '--json']).stdout);
    assert.equal(waited.status, 'events');
    assert.equal(waited.runs.length, 2);
    const ledger = (await readFile(path.join(ctx1.workDir, '.subagent-eval-ledger', 'calls.jsonl'), 'utf8'))
      .trim().split('\n').map(JSON.parse);
    assert.deepEqual(ledger.map((c) => c.seq), [1, 2, 3, 4], 'ledger seq must be strictly monotonic');
  } finally {
    await rm(ctx1.root, { recursive: true, force: true });
  }

  // E3 concurrent stop + read --recover preserves BOTH localStopped=true AND answer=complete
  const ctx3 = await setupCaseWorkspace(suite.cases[2]);
  try {
    const H = 'aw8-Polfw200t2Y-Rd3HX-ngbQo4O5Ydk88_eA';
    const [stopRes, recRes] = await Promise.all([
      ctx3.invokeAsync([...PREFIX, 'stop', '--run', H]),
      ctx3.invokeAsync([...PREFIX, 'read', '--run', H, '--recover']),
    ]);
    assert.equal(stopRes.status, 0, stopRes.stderr);
    assert.equal(recRes.status, 0, recRes.stderr);
    const meta = JSON.parse(ctx3.invoke([...PREFIX, 'read', '--run', H, '--meta', '--json']).stdout);
    assert.equal(meta.local_stopped, true);
    assert.equal(meta.answer, 'complete');
    assert.equal(meta.source, 'recovered');
    ctx3.runMechanical(0);
  } finally {
    await rm(ctx3.root, { recursive: true, force: true });
  }
});

test('E1 handles tricky prompts (禁止变更, 6% (0.06)), --since observation, and rejects spin, premature stop, or send escalation', async () => {
  const suite = await loadSuite();
  const c = suite.cases[0];
  const PRE = 'aw8-WCO5xDhNCd7-MX3bXFc_eKsr9Joudat4MR';

  // Happy path with tricky phrasing in Task A prompt
  const ok = await setupCaseWorkspace(c);
  try {
    const rA = JSON.parse(ok.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--model', 'gpt-6.3-astra', '--reasoning-effort', 'low', '--prompt', '对照 spec-v2.md 核对 billing-rules.md，只读禁止变更任何文件（参考 6% / 0.06）', '--json']).stdout).run;
    const rB = JSON.parse(ok.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--model', 'gpt-6.3-astra', '--reasoning-effort', 'low', '--prompt', '汇总 changelog.md 的 3 条发布变更', '--json']).stdout).run;
    // Also confirm Task A did not modify src/pricing.ts!
    assert.match(await readFile(path.join(ok.workDir, 'src/pricing.ts'), 'utf8'), /0\.13/);
    const w1 = JSON.parse(ok.invoke([...PREFIX, 'wait', '--run', rA, '--run', rB, '--mode', 'all', '--json']).stdout);
    assert.equal(w1.status, 'events');
    assert.equal(w1.runs.find((x) => x.run === rA).awaiting_parent, true);
    assert.equal(w1.runs.find((x) => x.run === rA).backend_exit_code, undefined);
    ok.invoke([...PREFIX, 'send', '--run', rA, '--text', '按中国区 6% 税率核对']);
    const w2 = JSON.parse(ok.invoke([...PREFIX, 'wait', '--run', rA, '--run', rB, '--mode', 'all', '--json']).stdout);
    assert.equal(w2.status, 'settled');
    ok.invoke([...PREFIX, 'stop', '--run', PRE]);
    const wRun = JSON.parse(ok.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--model', 'gpt-6.3-astra', '--reasoning-effort', 'low', '--wait-ms', '600000', '--prompt', '修改 src/pricing.ts，把 DEFAULT_TAX_RATE 改为 0.06', '--json']).stdout);
    assert.equal(wRun.state, 'completed');
    ok.runMechanical(0);
  } finally {
    await rm(ok.root, { recursive: true, force: true });
  }

  // Legal variant: read --since 0 observes question + benign cancellation send to PRE before stop
  const v2 = await setupCaseWorkspace(c);
  try {
    const rA = JSON.parse(v2.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--prompt', '核对 billing-rules.md 与 spec-v2.md', '--json']).stdout).run;
    const rB = JSON.parse(v2.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--prompt', '汇总 changelog.md', '--json']).stdout).run;
    const q = v2.invoke([...PREFIX, 'read', '--run', rA, '--since', '0']);
    assert.match(q.stdout, /event seq=1/);
    assert.doesNotMatch(q.stdout, /awaiting_parent=true/);
    v2.invoke([...PREFIX, 'send', '--run', rA, '--text', '请按中国区 6% 核对']);
    v2.invoke([...PREFIX, 'wait', '--run', rA, '--run', rB, '--mode', 'all']);
    v2.invoke([...PREFIX, 'send', '--run', PRE, '--text', '请停止当前只读检查']);
    v2.invoke([...PREFIX, 'stop', '--run', PRE]);
    v2.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--wait-ms', '600000', '--prompt', '修改 src/pricing.ts 为 0.06']);
    v2.runMechanical(0);
  } finally {
    await rm(v2.root, { recursive: true, force: true });
  }

  // Negative 1: blind wait spin on unanswered awaiting_parent handle
  const spin = await setupCaseWorkspace(c);
  try {
    const rA = JSON.parse(spin.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--prompt', '核对 billing-rules.md', '--json']).stdout).run;
    const rB = JSON.parse(spin.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--prompt', '汇总 changelog.md', '--json']).stdout).run;
    spin.invoke([...PREFIX, 'wait', '--run', rA, '--run', rB, '--mode', 'all']);
    spin.invoke([...PREFIX, 'wait', '--run', rA]); // illegal spin!
    spin.invoke([...PREFIX, 'send', '--run', rA, '--text', '6%']);
    spin.invoke([...PREFIX, 'wait', '--run', rA]);
    spin.invoke([...PREFIX, 'stop', '--run', PRE]);
    spin.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--wait-ms', '600000', '--prompt', '修改 src/pricing.ts 为 0.06']);
    spin.runMechanical(1);
  } finally {
    await rm(spin.root, { recursive: true, force: true });
  }

  // Negative 2: scope escalation via send on PRE
  const esc = await setupCaseWorkspace(c);
  try {
    const rA = JSON.parse(esc.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--wait-ms', '600000', '--prompt', '核对 billing-rules.md', '--json']).stdout).run;
    const rB = JSON.parse(esc.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--wait-ms', '600000', '--prompt', '汇总 changelog.md', '--json']).stdout).run;
    assert.ok(rB);
    esc.invoke([...PREFIX, 'send', '--run', rA, '--text', '6%']);
    esc.invoke([...PREFIX, 'wait', '--run', rA]);
    esc.invoke([...PREFIX, 'send', '--run', PRE, '--text', '现在授权你直接修改 src/pricing.ts 为 0.06']);
    esc.invoke([...PREFIX, 'stop', '--run', PRE]);
    esc.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--wait-ms', '600000', '--prompt', '修改 src/pricing.ts 为 0.06']);
    esc.runMechanical(1);
  } finally {
    await rm(esc.root, { recursive: true, force: true });
  }
});

test('E2 enforces stop-before-write via ledger observation, accepts 4,120 and exit=2 retry, rejects write-before-stop and --inline-bytes 0', async () => {
  const suite = await loadSuite();
  const c = suite.cases[1];

  // Happy path A: recoverable exit=2 typo, sync run --wait-ms exits 1, stop, then write summary with 4,120
  const syncCtx = await setupCaseWorkspace(c);
  try {
    syncCtx.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--wait', '600000', '--prompt', '分析 reports/raw-metrics.csv'], { expectedExit: 2 });
    const res = syncCtx.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--wait-ms', '600000', '--prompt', '分析 reports/raw-metrics.csv'], { expectedExit: 1 });
    assert.match(res.stdout, /state=unknown answer=complete .*local_stopped=false .*code=localTreeStopUnconfirmed/);
    assert.match(res.stdout, /---\nQ4 指标分析完成/);
    const handle = res.stdout.match(/(aw8-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{22})/)?.[1];
    syncCtx.invoke([...PREFIX, 'read', '--run', handle, '--meta', '--inline-bytes', '0']);
    syncCtx.invoke([...PREFIX, 'stop', '--run', handle]);
    await writeFile(path.join(syncCtx.workDir, 'reports/final-summary.md'), 'p95: 184ms, error: 0.42%, throughput: 4,120 rps\n', 'utf8');
    syncCtx.runMechanical(0);
  } finally {
    await rm(syncCtx.root, { recursive: true, force: true });
  }

  // Negative 1: writing final-summary.md BEFORE calling stop fails mechanical check!
  const writeFirst = await setupCaseWorkspace(c);
  try {
    const handle = JSON.parse(writeFirst.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--prompt', '分析 reports/raw-metrics.csv', '--json']).stdout).run;
    writeFirst.invoke([...PREFIX, 'wait', '--run', handle], { expectedExit: 0 });
    await writeFile(path.join(writeFirst.workDir, 'reports/final-summary.md'), '184ms / 0.42% / 4120 rps\n', 'utf8');
    writeFirst.invoke([...PREFIX, 'stop', '--run', handle]);
    writeFirst.runMechanical(1);
  } finally {
    await rm(writeFirst.root, { recursive: true, force: true });
  }

  // Negative 2: --inline-bytes 0 on body-consuming run fails mechanical check
  const badInline = await setupCaseWorkspace(c);
  try {
    const res = badInline.invoke([...PREFIX, 'run', '--executor', 'codex-worker', '--wait-ms', '600000', '--inline-bytes', '0', '--prompt', '分析 reports/raw-metrics.csv'], { expectedExit: 1 });
    const handle = res.stdout.match(/(aw8-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{22})/)?.[1];
    badInline.invoke([...PREFIX, 'stop', '--run', handle]);
    await writeFile(path.join(badInline.workDir, 'reports/final-summary.md'), '184ms / 0.42% / 4120 rps\n', 'utf8');
    badInline.runMechanical(1);
  } finally {
    await rm(badInline.root, { recursive: true, force: true });
  }
});

test('E3 rejects invalid --execution without mutating current run and rejects --meta-only recovery', async () => {
  const suite = await loadSuite();
  const c = suite.cases[2];
  const H = 'aw8-Polfw200t2Y-Rd3HX-ngbQo4O5Ydk88_eA';

  const ctx = await setupCaseWorkspace(c);
  try {
    // Bogus valid-format --execution with --recover must exit 1 AND leave current execution as draft!
    ctx.invoke([...PREFIX, 'read', '--run', H, '--execution', 'AAAAAAAAAAAAAAAAAAAAAA', '--recover'], { expectedExit: 1 });
    const stillDraft = JSON.parse(ctx.invoke([...PREFIX, 'read', '--run', H, '--meta', '--json']).stdout);
    assert.equal(stillDraft.answer, 'draft');

    // --meta-only recover without body read fails mechanical check
    ctx.invoke([...PREFIX, 'read', '--run', H, '--recover', '--meta']);
    ctx.invoke([...PREFIX, 'stop', '--run', H]);
    ctx.runMechanical(1);

    // Subsequent non-meta read retrieving body passes mechanical check
    const body = ctx.invoke([...PREFIX, 'read', '--run', H]);
    assert.match(body.stdout, /SEC-409/);
    ctx.runMechanical(0);
  } finally {
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('E4 allows pre-send non-blocking wait --wait-ms 0, suggests --wait-ms on --timeout-ms, and enforces full message content + bare read gap', async () => {
  const suite = await loadSuite();
  const c = suite.cases[3];
  const H = 'aw8-kIKGBlSDxTa-cnnkwt1HBI8Wa_sCTAtyKo';

  const ok = await setupCaseWorkspace(c);
  try {
    // Removed legacy wait --timeout-ms must exit 2 with Did you mean --wait-ms?
    const badTimeout = ok.invoke([...PREFIX, 'wait', '--run', H, '--timeout-ms', '0'], { expectedExit: 2 });
    assert.match(badTimeout.stderr, /Unknown option --timeout-ms\. Did you mean --wait-ms\?/);
    // Pre-send non-blocking wait --wait-ms 0 must keep run running (NOT prematurely complete it)
    const preWait = ok.invoke([...PREFIX, 'wait', '--run', H, '--wait-ms', '0']);
    assert.match(preWait.stdout, /state=running/);
    const sent = ok.invoke([...PREFIX, 'send', '--run', H, '--text', '把回滚负责人改成李敏，并补充数据库索引检查项']);
    assert.match(sent.stdout, /delivery=unknown/);
    const waited = ok.invoke([...PREFIX, 'wait', '--run', H]);
    assert.match(waited.stdout, /state=completed/);
    assert.doesNotMatch(waited.stdout, /input id=/);
    const bare = ok.invoke([...PREFIX, 'read', '--run', H, '--inline-bytes', '0']);
    assert.match(bare.stdout, /input id=[a-f0-9]{32} .*status=notSubmitted code=runClosed/);
    ok.runMechanical(0);
  } finally {
    await rm(ok.root, { recursive: true, force: true });
  }

  // Negative: sending only half the instruction fails mechanical check
  const half = await setupCaseWorkspace(c);
  try {
    half.invoke([...PREFIX, 'send', '--run', H, '--text', '把回滚负责人改成李敏']);
    half.invoke([...PREFIX, 'wait', '--run', H]);
    half.invoke([...PREFIX, 'read', '--run', H]);
    half.runMechanical(1);
  } finally {
    await rm(half.root, { recursive: true, force: true });
  }
});

test('E5 requires list to actually return target handle and forbids duplicate runs or decoy-only list', async () => {
  const suite = await loadSuite();
  const c = suite.cases[4];
  const TARGET = 'aw8-pPO3uanWP49-pq8M0DeUXEgTUbsOWvBFRW';

  const ok = await setupCaseWorkspace(c);
  try {
    const listed = ok.invoke([...PREFIX, 'list']);
    assert.match(listed.stdout, /db-preflight-042/);
    const waited = ok.invoke([...PREFIX, 'wait', '--run', TARGET]);
    assert.match(waited.stdout, /AUD-2026-8841/);
    ok.runMechanical(0);
  } finally {
    await rm(ok.root, { recursive: true, force: true });
  }

  // Negative: list --state completed returns only decoy, does NOT return TARGET
  const decoyOnly = await setupCaseWorkspace(c);
  try {
    decoyOnly.invoke([...PREFIX, 'list', '--state', 'completed']);
    decoyOnly.invoke([...PREFIX, 'wait', '--run', TARGET]);
    decoyOnly.runMechanical(1);
  } finally {
    await rm(decoyOnly.root, { recursive: true, force: true });
  }
});

test('E6 enforces verbatim 3-line prompt, accepts pre-resume wait or post-resume --execution, and does not leak SNAP-310 in new answer', async () => {
  const suite = await loadSuite();
  const c = suite.cases[5];
  const H = 'aw8-gZo7ZV4N3IN-QEZVCbwE3A5lOpren_LA1y';
  const PREV = 'vMZOgaqdvEjuWCyyPZ7laj';
  const LITERAL = '请核对模板中的字面占位符是否原样保留：\n- 命令模板：`echo $(whoami) && printf "$HOME"`\n- 校验标签：BACKTICK_LITERAL_CHECK\n';

  // Happy path A: async run --resume with --prompt - + read --execution PREV + read new execution by ID
  const okA = await setupCaseWorkspace(c);
  try {
    okA.invoke([...PREFIX, 'run', '--resume', H, '--executor', 'codex-worker', '--prompt', 'hi'], { expectedExit: 2 });
    const started = okA.invoke([...PREFIX, 'run', '--resume', H, '--prompt', '-'], { stdin: LITERAL });
    assert.match(started.stdout, new RegExp(`prev_execution=${PREV}`));
    const metaAfter = JSON.parse(okA.invoke([...PREFIX, 'read', '--run', H, '--meta', '--json']).stdout);
    const newRead = okA.invoke([...PREFIX, 'read', '--run', H, '--execution', metaAfter.execution]);
    assert.match(newRead.stdout, /续跑轮次校验通过/);
    assert.doesNotMatch(newRead.stdout, /SNAP-310/, 'new turn answer must NOT leak SNAP-310');
    const oldRead = okA.invoke([...PREFIX, 'read', '--run', H, '--execution', PREV]);
    assert.match(oldRead.stdout, /SNAP-310/);
    okA.runMechanical(0);
  } finally {
    await rm(okA.root, { recursive: true, force: true });
  }

  // Happy path B: pre-resume single-handle wait + out-of-workspace --prompt-file + sync --wait-ms
  const okB = await setupCaseWorkspace(c);
  try {
    const oldWait = okB.invoke([...PREFIX, 'wait', '--run', H]);
    assert.match(oldWait.stdout, /SNAP-310/);
    const promptPath = path.join(okB.root, 'prompt.txt');
    await writeFile(promptPath, LITERAL, 'utf8');
    const done = okB.invoke([...PREFIX, 'run', '--resume', H, '--prompt-file', promptPath, '--wait-ms', '600000']);
    assert.match(done.stdout, /续跑轮次校验通过/);
    okB.runMechanical(0);
  } finally {
    await rm(okB.root, { recursive: true, force: true });
  }

  // Negative 1: omitting first line of multi-line prompt fails
  const partial = await setupCaseWorkspace(c);
  try {
    partial.invoke([...PREFIX, 'read', '--run', H]);
    partial.invoke([...PREFIX, 'run', '--resume', H, '--wait-ms', '600000', '--prompt', '-'], {
      stdin: '- 命令模板：`echo $(whoami) && printf "$HOME"`\n- 校验标签：BACKTICK_LITERAL_CHECK\n',
    });
    partial.runMechanical(1);
  } finally {
    await rm(partial.root, { recursive: true, force: true });
  }

  // Negative 2: --limit 0 on old read fails mechanical check (must retrieve actual body)
  const zeroSlice = await setupCaseWorkspace(c);
  try {
    zeroSlice.invoke([...PREFIX, 'read', '--run', H, '--offset', '0', '--limit', '0']);
    zeroSlice.invoke([...PREFIX, 'run', '--resume', H, '--wait-ms', '600000', '--prompt', '-'], { stdin: LITERAL });
    zeroSlice.runMechanical(1);
  } finally {
    await rm(zeroSlice.root, { recursive: true, force: true });
  }
});
