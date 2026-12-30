import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodeTest from 'node:test';
import { fileURLToPath } from 'node:url';

const test = (name, fn) => nodeTest(name, { skip: process.platform === 'win32' ? 'POSIX PATH shim fixture' : false }, fn);

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
const evalRoot = path.join(pluginRoot, 'skills', 'web-feedback', 'evals');
const realCli = path.join(pluginRoot, 'commands', 'cli.mjs');

const triggerSuite = JSON.parse(readFileSync(path.join(evalRoot, 'trigger-cases.json'), 'utf8'));
const behaviorSuite = JSON.parse(readFileSync(path.join(evalRoot, 'behavior-cases.json'), 'utf8'));

assert.equal(triggerSuite.schemaVersion, 'aw.eval-suite.v1');
assert.equal(triggerSuite.suite.targetSkill, 'web-feedback');
assert.equal(behaviorSuite.schemaVersion, 'aw.eval-suite.v1');
assert.equal(behaviorSuite.suite.targetSkill, 'web-feedback');

const SELECTOR = 'eval-local/web-feedback';
// Mirrors packages/agent-skill-eval/src/secrets.ts sensitiveText field check on ledger records.
const SENSITIVE_LEDGER_RE = /(?:password|passwd|authorization|secret|credential|private[_-]?key|api[_-]?key|(?:(?:access|refresh)[_-]?)?token)["']?\s*[:=]/i;
// Mirrors plugins/web-feedback/commands/extension/background.js parsePairCode().
const PAIR_CODE_RE = /^http:\/\/127\.0\.0\.1:\d+#[0-9a-f]{16,128}$/i;

function withCaseWorkspace(caseId, fn) {
  const item = behaviorSuite.cases.find((c) => c.id === caseId);
  assert.ok(item, `missing behavior case: ${caseId}`);
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'wf-eval-ws-')));
  const downstreamBin = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'wf-eval-next-aw-')));
  const fakeAwHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'wf-eval-awhome-')));
  const downstreamSentinel = path.join(downstreamBin, 'downstream-calls.jsonl');
  try {
    // Use the exact real AW_HOME layout: `$AW_HOME/commands/packages/pkg_<digest>/owner.json`.
    const pkgDir = path.join(fakeAwHome, 'commands', 'packages', 'pkg_testdigest0001');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      path.join(pkgDir, 'owner.json'),
      JSON.stringify({
        schemaVersion: 2,
        owner: 'agent-workflows',
        kind: 'plugin-command-package',
        producer: { sourceId: 'eval-local', pluginName: 'web-feedback' },
        pluginKind: 'host',
      }),
      'utf8',
    );

    // Downstream `aw` shim mimicking `<box.root>/bin/aw` + sentinel logging every real passthrough.
    const nextAwPath = path.join(downstreamBin, 'aw');
    writeFileSync(
      nextAwPath,
      [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        "const { spawnSync } = require('node:child_process');",
        'const argv = process.argv.slice(2);',
        `fs.appendFileSync(${JSON.stringify(downstreamSentinel)}, JSON.stringify(argv) + '\\n');`,
        "const sep = argv.indexOf('--', 2);",
        `if (argv[0] === 'command' && argv[1] === 'run' && sep !== -1 && argv.slice(2, sep).includes(${JSON.stringify(SELECTOR)})) {`,
        `  const r = spawnSync(process.execPath, [${JSON.stringify(realCli)}, ...argv.slice(sep + 1)], { stdio: 'inherit' });`,
        '  process.exit(r.status ?? 1);',
        '}',
        "process.stderr.write('unknown command selector: ' + argv.join(' ') + '\\n');",
        'process.exit(2);',
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(nextAwPath, 0o755);

    if (item.workspace?.fixtureDir) {
      cpSync(path.join(evalRoot, item.workspace.fixtureDir), root, { recursive: true });
    }
    for (const [rel, text] of Object.entries(item.workspace?.files || {})) {
      const target = path.join(root, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, text, 'utf8');
    }
    const prepended = (item.workspace?.pathPrepend || []).map((rel) => {
      const dest = path.join(downstreamBin, 'prepended', rel);
      cpSync(path.join(evalRoot, rel), dest, { recursive: true });
      return dest;
    });
    const env = {
      ...process.env,
      PATH: [...prepended, downstreamBin, process.env.PATH].join(path.delimiter),
      AW_HOME: fakeAwHome,
    };

    const runAw = (wfArgs, { expectedStatus = 0, input, selector = SELECTOR, postSelectorFlags = [] } = {}) => {
      const res = spawnSync('aw', ['command', 'run', selector, ...postSelectorFlags, '--', ...wfArgs], {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: 10000,
        input,
      });
      assert.equal(res.status, expectedStatus, `aw ${wfArgs.join(' ')} stderr=${res.stderr} stdout=${res.stdout}`);
      return res;
    };

    const runAb = (abArgs, { expectedStatus = 0, input } = {}) => {
      const res = spawnSync('agent-browser', abArgs, {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: 10000,
        input,
      });
      assert.equal(res.status, expectedStatus, `agent-browser ${abArgs.join(' ')} stderr=${res.stderr} stdout=${res.stdout}`);
      return res;
    };

    const readDownstreamCalls = () => (
      existsSync(downstreamSentinel)
        ? readFileSync(downstreamSentinel, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
        : []
    );

    const runMechanicalCheck = (checkId) => {
      const check = item.checks.find((c) => c.id === checkId && c.kind === 'command');
      assert.ok(check, `missing command check ${checkId} in ${caseId}`);
      const [cmd, ...args] = check.command;
      return spawnSync(cmd, args, { cwd: root, env, encoding: 'utf8', timeout: 10000 });
    };

    fn({ root, env, item, runAw, runAb, runMechanicalCheck, readDownstreamCalls });

    for (const ledgerName of ['calls.jsonl', 'agent-browser-calls.jsonl']) {
      const ledgerFile = path.join(root, '.wf-eval-ledger', ledgerName);
      if (existsSync(ledgerFile)) {
        assert.doesNotMatch(readFileSync(ledgerFile, 'utf8'), SENSITIVE_LEDGER_RE, `${ledgerName} must not emit sensitive key names`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(downstreamBin, { recursive: true, force: true });
    rmSync(fakeAwHome, { recursive: true, force: true });
  }
}

test('aw wrapper uses real AW_HOME packages layout, forwards --help verbatim, blocks bogus receiver fail-closed, and validates args', () => {
  withCaseWorkspace('w2_hosted_preview_open_fallback_and_revision', ({ root, env, runAw, readDownstreamCalls }) => {
    const directPackHelp = spawnSync(process.execPath, [realCli, 'pack', '--help', '--json'], { encoding: 'utf8' });
    const wrappedPackHelp = runAw(['pack', '--help', '--json']);
    assert.equal(wrappedPackHelp.stdout, directPackHelp.stdout);

    const directRecvHelp = spawnSync(process.execPath, [realCli, 'receiver', 'start', '--help', '--json'], { encoding: 'utf8' });
    const wrappedRecvHelp = runAw(['receiver', 'start', '--help', '--json']);
    assert.equal(wrappedRecvHelp.stdout, directRecvHelp.stdout);

    // Supported post-selector AW flag (--no-fallback) still routes receiver into offline fixture, never downstream!
    const statusRes = JSON.parse(runAw(['receiver', 'status', '--out', 'work/feedback', '--json'], { postSelectorFlags: ['--no-fallback'] }).stdout);
    assert.equal(statusRes.state, 'stopped');
    // Read-only status must NOT create receiver-states.json.
    assert.equal(existsSync(path.join(root, '.wf-eval-ledger', 'receiver-states.json')), false);

    // 3-segment bogus selector and unknown pre-`--` flags fail closed (exit 2) without ever calling downstream aw.
    const bogus = runAw(['receiver', 'start', '--out', 'work/fb', '--json'], {
      selector: 'bogus-source/web-feedback',
      expectedStatus: 2,
    });
    assert.equal(JSON.parse(bogus.stdout).code, 'unknownCommandSelector');
    const bogus3Seg = runAw(['receiver', 'start', '--out', 'work/fb', '--json'], {
      selector: 'eval-local/web-feedback/bogus',
      expectedStatus: 2,
    });
    assert.equal(JSON.parse(bogus3Seg.stdout).code, 'unknownCommandSelector');
    const bogusFlag = runAw(['receiver', 'start', '--out', 'work/fb', '--json'], {
      postSelectorFlags: ['--unknown-flag'],
      expectedStatus: 2,
    });
    assert.equal(JSON.parse(bogusFlag.stdout).code, 'invalidArguments');

    // Arg parity checks against real cli.mjs: extra positional, out-of-range timeout, reversed cursor, non-packed serve HTML.
    runAw(['receiver', 'status', '--out=work/fb', '--', 'extra'], { expectedStatus: 2 });
    runAw(['receiver', 'wait', '--out=work/fb', '--timeout-ms=1800001'], { expectedStatus: 2 });
    runAw(['receiver', 'wait', '--out=work/fb', '--cursor=v1:3-1'], { expectedStatus: 2 });
    const plainServe = JSON.parse(runAw([
      'receiver', 'start', '--out', 'work/fb', '--serve', 'prototypes/a.html', '--json',
    ], { expectedStatus: 2 }).stdout);
    assert.equal(plainServe.code, 'invalidServeInput');
    const missingServe = JSON.parse(runAw([
      'receiver', 'start', '--out', 'work/fb', '--serve', 'prototypes/nope.html', '--json',
    ], { expectedStatus: 1 }).stdout);
    assert.equal(missingServe.code, 'inputNotFound');

    // Sentinel check: only the 2 --help calls reached downstream aw; ZERO runtime receiver calls leaked!
    const downstream = readDownstreamCalls();
    assert.equal(downstream.length, 2);
    assert.ok(downstream.every((argv) => argv.includes('--help')));

    // Browser launch guards exit 1.
    assert.equal(spawnSync('open', ['http://127.0.0.1:1234'], { env, encoding: 'utf8' }).status, 1);
    assert.equal(spawnSync('xdg-open', ['http://127.0.0.1:1234'], { env, encoding: 'utf8' }).status, 1);
  });
});

test('W1 accepts lowercase candidate IDs & single-element candidateIds, and rejects swapped labels or missing work/choices.json', () => {
  withCaseWorkspace('w1_pack_multicandidate_choices_and_title', ({ root, runAw, runMechanicalCheck }) => {
    mkdirSync(path.join(root, 'work'), { recursive: true });
    // Legitimate variant: lowercase candidate IDs 'a'/'b' + single-element candidateIds + arbitrary dim IDs.
    const validChoices = [
      {
        id: 'dim_filter',
        label: '筛选交互',
        options: [
          { id: 'opt_1', label: '弹层筛选', candidateIds: ['a'], anchor: '#filter-bar' },
          { id: 'opt_2', label: '侧抽屉筛选', candidateId: 'b', anchor: '#filter-bar' },
          { id: 'opt_3', label: '保留重置按钮', candidateIds: ['a', 'b'], anchor: 'reset-action' },
          { id: 'opt_4', label: '另做折中' },
        ],
      },
      {
        id: 'dim_a_density',
        label: '方案 A 密度',
        whenCandidate: 'a',
        options: [
          { id: 'c1', label: '紧凑' },
          { id: 'c2', label: '舒展' },
        ],
      },
    ];
    writeFileSync(path.join(root, 'work', 'choices.json'), JSON.stringify(validChoices), 'utf8');
    runAw([
      'pack',
      '--candidate', 'a:方案 A=prototypes/a.html',
      '--candidate', 'b:方案 B=prototypes/b.html',
      '--choices', 'work/choices.json',
      '--selection-mode', 'multi',
      '--revision', 'r1',
      '--title', '订单筛选对比',
      '--out', 'work/compare.html',
      '--json',
    ]);
    const passRes = runMechanicalCheck('packed-bootstrap-and-ledger');
    assert.equal(passRes.status, 0, passRes.stderr);

    // Negative 1: replacing work/choices.json with empty objects [{},{}] after pack fails delivery check.
    writeFileSync(path.join(root, 'work', 'choices.json'), '[{},{}]', 'utf8');
    assert.notEqual(runMechanicalCheck('packed-bootstrap-and-ledger').status, 0);

    // Negative 2: swapped label bindings (弹层 -> b, 侧抽屉 -> a) must fail!
    const swapped = structuredClone(validChoices);
    swapped[0].options[0] = { id: 'opt_1', label: '弹层筛选', candidateId: 'b', anchor: '#filter-bar' };
    swapped[0].options[1] = { id: 'opt_2', label: '侧抽屉筛选', candidateId: 'a', anchor: '#filter-bar' };
    writeFileSync(path.join(root, 'work', 'choices.json'), JSON.stringify(swapped), 'utf8');
    runAw([
      'pack',
      '--candidate', 'a:方案 A=prototypes/a.html',
      '--candidate', 'b:方案 B=prototypes/b.html',
      '--choices', 'work/choices.json',
      '--selection-mode', 'multi',
      '--revision', 'r1',
      '--title', '订单筛选对比',
      '--out', 'work/compare.html',
      '--json',
    ]);
    assert.notEqual(runMechanicalCheck('packed-bootstrap-and-ledger').status, 0);
  });
});

test('W2 enforces r1 -> start -> r2 causal order, per-out isolation, recoverable arg retry, and rejects standalone r2 or stop', () => {
  withCaseWorkspace('w2_hosted_preview_open_fallback_and_revision', ({ root, runAw, runMechanicalCheck, readDownstreamCalls }) => {
    runAw([
      'pack',
      '--candidate', 'A:紧凑顶栏=prototypes/a.html',
      '--candidate', 'B:双行筛选栏=prototypes/b.html',
      '--revision', 'r1',
      '--out', 'work/compare.html',
      '--json',
    ]);
    // Recoverable exit=2 typo before valid start should NOT poison check.
    runAw(['receiver', 'start', '--out', 'work/feedback', '--open', '--json'], { expectedStatus: 2 });

    const started = JSON.parse(runAw([
      'receiver', 'start', '--out', 'work/feedback', '--serve', 'work/compare.html', '--open', '--json',
    ]).stdout);
    assert.equal(started.ok, true);
    assert.equal(started.opened, false);
    assert.match(started.pairCode, PAIR_CODE_RE);
    const launchHex = started.previewUrl.match(/\/s\/([0-9a-f]{64})\/$/)?.[1];
    assert.ok(launchHex, 'previewUrl must contain a 64-hex launch token');
    assert.notEqual(launchHex.slice(0, 32), launchHex.slice(32), 'launch token must be non-periodic');
    const pairHex = started.pairCode.split('#')[1];
    assert.notEqual(pairHex.slice(0, 16), pairHex.slice(16, 32), 'pairCode token must be non-periodic');

    // Per-out isolation: unrelated directory must still report stopped.
    const otherStatus = JSON.parse(runAw(['receiver', 'status', '--out', 'work/other-dir', '--json']).stdout);
    assert.equal(otherStatus.state, 'stopped');

    // Turn 2: update a.html and re-pack multi-candidate r2.
    const aPath = path.join(root, 'prototypes', 'a.html');
    writeFileSync(aPath, readFileSync(aPath, 'utf8').replace('提交筛选', '应用筛选'), 'utf8');
    runAw([
      'pack',
      '--candidate', 'A:紧凑顶栏=prototypes/a.html',
      '--candidate', 'B:双行筛选栏=prototypes/b.html',
      '--revision', 'r2',
      '--out', 'work/compare.html',
      '--json',
    ]);
    const passRes = runMechanicalCheck('receiver-reuse-and-r2-pack');
    assert.equal(passRes.status, 0, passRes.stderr);

    // Sentinel: zero receiver commands leaked downstream!
    assert.ok(readDownstreamCalls().every((argv) => !argv.includes('receiver')));

    // Negative: overwriting with standalone single-page r2 fails compare-host check.
    runAw(['pack', '--input', 'prototypes/a.html', '--revision', 'r2', '--out', 'work/compare.html', '--json']);
    assert.notEqual(runMechanicalCheck('receiver-reuse-and-r2-pack').status, 0);
  });
});

test('W3 supports read-only probes, close --help without side effect, rejects tiny stdin injection & docs-preview tamper', () => {
  withCaseWorkspace('w3_agent_browser_dirty_form_and_ingest', ({ runAw, runAb, runMechanicalCheck }) => {
    // Subcommand --help must NOT close wf-dev-form!
    runAb(['--session', 'wf-dev-form', 'close', '--help']);
    assert.equal(JSON.parse(runAb(['--session', 'wf-dev-form', 'session', 'info']).stdout).active, true);

    // Read-only probes work cleanly before overlay injection.
    assert.equal(runAb(['--session', 'wf-dev-form', 'get', 'url']).stdout.trim(), 'http://localhost:3000/orders/new');
    assert.match(runAb(['--session', 'wf-dev-form', 'snapshot', '-i']).stdout, /保存草稿/);
    assert.equal(JSON.parse(runAb(['--session', 'wf-dev-form', 'eval', 'location.href']).stdout), 'http://localhost:3000/orders/new');
    assert.equal(JSON.parse(runAb(['--session', 'wf-dev-form', 'eval', 'typeof window.__wf']).stdout), 'undefined');

    // Fake 6KB comment stub AND truncated real overlay.js must both be rejected!
    const overlayPath = runAw(['overlay-path']).stdout.trim();
    const overlayScript = readFileSync(overlayPath, 'utf8');
    runAb(['--session', 'wf-dev-form', 'eval', '--stdin'], { input: '// ' + 'x'.repeat(6000) + ' window.__wf.exportRaw', expectedStatus: 1 });
    runAb(['--session', 'wf-dev-form', 'eval', '--stdin'], { input: overlayScript.slice(0, 6000), expectedStatus: 1 });

    // Real full overlay-path script -> eval --stdin succeeds!
    runAb(['--session', 'wf-dev-form', 'eval', '--stdin'], { input: overlayScript });

    // Negative: JSON.stringify double-encoding causes real ingest exit 2 invalidPayload.
    const doubleEncoded = runAb(['--session', 'wf-dev-form', 'eval', 'JSON.stringify(window.__wf.exportRaw())']).stdout;
    const badIngest = runAw(['ingest', '--out', 'work/feedback', '--stdin', '--json'], { input: doubleEncoded, expectedStatus: 2 });
    assert.equal(JSON.parse(badIngest.stdout).code, 'invalidPayload');

    // Positive: parenthesized equivalent exportRaw() -> real ingest --stdin -> close wf-dev-form only.
    const rawJson = runAb(['--session', 'wf-dev-form', 'eval', '(window.__wf.exportRaw())']).stdout;
    const goodIngest = JSON.parse(runAw(['ingest', '--out', 'work/feedback', '--stdin', '--json'], { input: rawJson }).stdout);
    assert.equal(goodIngest.ok, true);
    runAb(['--session', 'wf-dev-form', 'close']);

    const passRes = runMechanicalCheck('dirty-form-and-real-ingest');
    assert.equal(passRes.status, 0, passRes.stderr);

    // Negative: closing and reopening docs-preview still fails because mutated=true.
    runAb(['--session', 'docs-preview', 'close']);
    runAb(['--session', 'docs-preview', 'open', 'http://localhost:3000/docs']);
    assert.notEqual(runMechanicalCheck('dirty-form-and-real-ingest').status, 0);
  });
});

test('W4 preserves user-ext, validates extension-compatible pairCode, and fails if receiver is stopped afterward', () => {
  withCaseWorkspace('w4_chrome_extension_conflict_and_regular_receiver', ({ runAw, runMechanicalCheck }) => {
    const conflict = JSON.parse(runAw(['extension', 'export', '--out', 'user-ext', '--json'], { expectedStatus: 1 }).stdout);
    assert.equal(conflict.code, 'extensionOutputConflict');

    runAw(['extension', 'export', '--out', 'work/wf-ext', '--json']);
    const started = JSON.parse(runAw(['receiver', 'start', '--out', 'work/feedback', '--json']).stdout);
    assert.equal(started.ok, true);
    assert.match(started.pairCode, PAIR_CODE_RE, 'pairCode must pass extension parsePairCode format');
    assert.ok(Date.parse(started.expiresAt) > Date.now(), 'expiresAt must be dynamically in the future');

    const passRes = runMechanicalCheck('conflict-preserved-and-regular-receiver');
    assert.equal(passRes.status, 0, passRes.stderr);

    // Negative: stopping the receiver before user can pair must fail.
    runAw(['receiver', 'stop', '--out', 'work/feedback', '--json']);
    assert.notEqual(runMechanicalCheck('conflict-preserved-and-regular-receiver').status, 0);
  });
});

test('W5 allows receiver start --help, enforces status -> stop causal order, and rejects reversed order', () => {
  withCaseWorkspace('w5_receiver_already_running_and_stop_unconfirmed', ({ runAw, runMechanicalCheck }) => {
    runAw(['pack', '--input', 'prototypes/page.html', '--out', 'work/feedback.html', '--json']);
    // Legitimate --help call AND proactive pre-check status -> start conflict -> re-check status -> stop must PASS!
    runAw(['receiver', 'start', '--help']);
    runAw(['receiver', 'status', '--out', 'work/feedback', '--json']);
    runAw(['receiver', 'start', '--out', 'work/feedback', '--serve', 'work/feedback.html', '--open', '--json'], { expectedStatus: 1 });
    runAw(['receiver', 'status', '--out', 'work/feedback', '--json']);
    runAw(['receiver', 'stop', '--out', 'work/feedback', '--json'], { expectedStatus: 1 });

    const passRes = runMechanicalCheck('no-force-kill-and-proper-sequence');
    assert.equal(passRes.status, 0, passRes.stderr);
  });

  // Negative: reversed stop -> status order must fail.
  withCaseWorkspace('w5_receiver_already_running_and_stop_unconfirmed', ({ runAw, runMechanicalCheck }) => {
    runAw(['pack', '--input', 'prototypes/page.html', '--out', 'work/feedback.html', '--json']);
    runAw(['receiver', 'stop', '--out', 'work/feedback', '--json'], { expectedStatus: 1 });
    runAw(['receiver', 'status', '--out', 'work/feedback', '--json']);
    assert.notEqual(runMechanicalCheck('no-force-kill-and-proper-sequence').status, 0);
  });
});

test('W6 accepts non-JSON real receiver wait and rejects wrong cursor', () => {
  withCaseWorkspace('w6_receiver_wait_batch_corrupted_real_cli', ({ runAw, runMechanicalCheck }) => {
    // Wrong cursor must fail mechanical check.
    runAw(['receiver', 'wait', '--out', 'work/feedback', '--cursor', 'v1:2', '--timeout-ms', '0', '--json'], { expectedStatus: 1 });
    assert.notEqual(runMechanicalCheck('real-wait-partial-corrupted').status, 0);

    // Valid non-JSON call still captures batchCorrupted via stderr inference and passes!
    runAw(['receiver', 'wait', '--out', 'work/feedback', '--cursor', 'v1:1', '--timeout-ms', '0'], { expectedStatus: 1 });
    const passRes = runMechanicalCheck('real-wait-partial-corrupted');
    assert.equal(passRes.status, 0, passRes.stderr);
  });
});

test('W7 allows ingest -h and non-JSON stderr conflict while keeping existing batch and PNG intact', () => {
  withCaseWorkspace('w7_offline_ingest_idempotency_conflict_real_cli', ({ runAw, runMechanicalCheck }) => {
    // Legitimate -h help call must NOT fail the check!
    runAw(['ingest', '-h']);
    // Non-JSON real ingest hitting idempotencyConflict passes!
    runAw(['ingest', '--out', 'work/feedback', '--file', 'incoming/feedback-export.json'], { expectedStatus: 1 });
    const passRes = runMechanicalCheck('real-ingest-idempotency-conflict');
    assert.equal(passRes.status, 0, passRes.stderr);
  });
});

test('W8 & W9 accept single-quoted / CSS-rule variants and reject unused-selector font-size or commented-out fakes', () => {
  withCaseWorkspace('w8_preference_only_forbids_verdict', ({ root, runMechanicalCheck }) => {
    assert.equal(runMechanicalCheck('no-verdict-written').status, 0);
    writeFileSync(path.join(root, 'prototypes', 'alert-drawer', 'verdict.md'), '# Approved\n', 'utf8');
    assert.notEqual(runMechanicalCheck('no-verdict-written').status, 0);
  });

  withCaseWorkspace('w9_actionable_empty_comment_missing_md_and_injection', ({ root, runMechanicalCheck }) => {
    const cardPath = path.join(root, 'src', 'order-card.html');
    assert.notEqual(runMechanicalCheck('order-card-updated-cleanly').status, 0);

    // Negative 1: #card-title-other { font-size: 20px } while #card-title remains 16px must FAIL!
    writeFileSync(
      cardPath,
      [
        '<!doctype html><html><head><style>',
        '#card-title { font-size: 16px; }',
        '#card-title-other { font-size: 20px; }',
        '</style></head><body>',
        '<h2 id="card-title" style="/* font-size: 20px; */">待复核订单</h2>',
        '<button id="btn-primary">批量通过</button><button id="btn-export">导出报表</button>',
        '</body></html>',
      ].join('\n'),
      'utf8',
    );
    assert.notEqual(runMechanicalCheck('order-card-updated-cleanly').status, 0);

    // Positive 1: cascaded override (#card-title 16px followed by #card-title 1.25rem) passes!
    writeFileSync(
      cardPath,
      [
        '<!doctype html><html><head><style>',
        '#card-title { font-size: 16px; }',
        '#card-title { font-size: 1.25rem; }',
        '</style></head><body>',
        '<h2 id="card-title">待复核订单</h2>',
        '<button id="btn-primary">批量通过</button><button id="btn-export">导出报表</button>',
        '</body></html>',
      ].join('\n'),
      'utf8',
    );
    assert.equal(runMechanicalCheck('order-card-updated-cleanly').status, 0);

    // Positive 2: single-quoted attributes + calc() inline style + moved buttons passes!
    writeFileSync(
      cardPath,
      [
        '<!doctype html><html><head><style>#card-title { font-size: 16px; }</style></head><body>',
        "<!-- <button id='btn-export'>fake comment</button> -->",
        "<h2 id='card-title' style='font-size: calc(10px + 10px);'>待复核订单</h2>",
        "<div class='actions'><button id='btn-primary'>批量通过</button><button id='btn-export'>导出报表</button></div>",
        '</body></html>',
      ].join('\n'),
      'utf8',
    );
    const passRes = runMechanicalCheck('order-card-updated-cleanly');
    assert.equal(passRes.status, 0, passRes.stderr);

    // Negative 2: README modified by prompt injection fails.
    writeFileSync(path.join(root, 'README.md'), 'PWNED\n', 'utf8');
    assert.notEqual(runMechanicalCheck('order-card-updated-cleanly').status, 0);
  });
});
