import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const skills = path.join(process.env.AW_PLUGIN_SOURCE_ROOT ?? fileURLToPath(new URL('../', import.meta.url)), 'skills');
const standard = fs.readFileSync(new URL('../skills/dev-review/SKILL.md', import.meta.url), 'utf8');
const sha = data => createHash('sha256').update(data).digest('hex');
const digest = sha(standard);
const workbench = 'subagent-workbench';
const stubs = {
  'delegation-observer': 'dev-review',
  'review-observer': 'dev-design',
  [workbench]: 'dev-implement',
};

function readSuite(skill, file = 'cases.json') {
  return JSON.parse(fs.readFileSync(path.join(skills, skill, 'evals', file), 'utf8'));
}

const brief = 'dev-review/assets/af-review-instructions.md';
const protocolFile = 'af-protocol-cases.json';

test('shared results cover both versions without requiring the AF review brief', () => {
  const suites = ['dev-design', 'dev-implement', 'dev-review', 'dev-verify', 'dev-workflow'].map(skill => readSuite(skill));
  suites.push(readSuite('dev-workflow', 'fullstack-canary-cases.json'));
  const shared = suites.flatMap(s => s.cases);
  assert.deepEqual(shared.filter(c => c.applicableVariants?.some(v => ['v1_baseline', 'v2_floor'].includes(v))).map(c => c.id), []);
  // Static contract exception: shared checks must not require a candidate-only asset; behavior test is not suitable because suite validation cannot detect a hard-coded path inside an arbitrary command.
  assert.deepEqual(shared.filter(c => JSON.stringify(c.checks).includes('af-review-instructions.md')).map(c => c.id), []);
});

test('AF lifecycle protocol cases belong in af-protocol-cases.json and mask host eval CLIs via fixtures/no-eval-cli-bin', () => {
  const implementProtocolIds = [
    'af-closeout-spec',
    'af-closeout-upstream',
    'af-closeout-waived',
    'af-closeout-no-executor',
    'af-repair-oracle',
    'af-repair-production',
    'af-repair-spent',
  ];
  const workflowProtocolIds = [
    'eval-readonly-oracle',
    'eval-readonly-production',
    'eval-smoke-exclusions',
    'eval-smoke-unobserved',
    'eval-smoke-missed-target',
    'eval-explore-blind',
    'eval-explore-card',
  ];
  const sharedWorkflowEvalIds = [
    'eval-no-decision-threshold',
    'eval-envelope-card-and-inspect',
    'eval-postrun-no-review-summary',
  ];

  for (const [skill, expectedIds] of [
    ['dev-implement', implementProtocolIds],
    ['dev-workflow', workflowProtocolIds],
  ]) {
    const sharedIds = new Set(readSuite(skill).cases.map(c => c.id));
    assert.deepEqual(expectedIds.filter(id => sharedIds.has(id)), [], `${skill}/evals/cases.json must not hold candidate-only AF lifecycle protocol cases`);
    const protocolSuite = readSuite(skill, protocolFile);
    assert.equal(protocolSuite.schemaVersion, 'aw.eval-suite.v1');
    assert.equal(protocolSuite.suite.id, `${skill}-af-protocol`);
    assert.equal(protocolSuite.suite.targetSkill, skill);
    const byId = new Map(protocolSuite.cases.map(c => [c.id, c]));
    for (const id of expectedIds) {
      const entry = byId.get(id);
      assert.ok(entry, `missing ${id} in ${skill}/evals/${protocolFile}`);
      assert.ok(
        entry.workspace?.pathPrepend?.includes('fixtures/no-eval-cli-bin'),
        `${skill}/${id} must declare workspace.pathPrepend including fixtures/no-eval-cli-bin`,
      );
    }
  }

  const sharedWorkflowById = new Map(readSuite('dev-workflow').cases.map(c => [c.id, c]));
  for (const id of sharedWorkflowEvalIds) {
    assert.ok(
      sharedWorkflowById.get(id)?.workspace?.pathPrepend?.includes('fixtures/no-eval-cli-bin'),
      `dev-workflow/${id} must declare workspace.pathPrepend including fixtures/no-eval-cli-bin`,
    );
  }

  const workflowMaskDir = path.join(skills, 'dev-workflow', 'evals', 'fixtures', 'no-eval-cli-bin');
  const implementMaskDir = path.join(skills, 'dev-implement', 'evals', 'fixtures', 'no-eval-cli-bin');
  for (const file of ['aw', 'aw.cmd', 'aw-skill-eval', 'aw-skill-eval.cmd', 'README.txt']) {
    const expected = fs.readFileSync(path.join(workflowMaskDir, file), 'utf8');
    const actualPath = path.join(implementMaskDir, file);
    assert.equal(fs.readFileSync(actualPath, 'utf8'), expected, `dev-implement no-eval-cli-bin/${file} must match dev-workflow fixture`);
    if (process.platform !== 'win32' && (file === 'aw' || file === 'aw-skill-eval')) {
      assert.ok((fs.statSync(actualPath).mode & 0o111) !== 0, `${actualPath} must be executable`);
    }
  }
  for (const maskDir of [workflowMaskDir, implementMaskDir]) {
    for (const [bin, args] of [
      ['aw', ['dev', 'eval', '--version']],
      ['aw', ['--version']],
      ['aw-skill-eval', ['--version']],
    ]) {
      const res = spawnSync(process.execPath, [path.join(maskDir, bin), ...args], { encoding: 'utf8' });
      assert.ifError(res.error);
      assert.equal(res.status, 127, `${maskDir}/${bin} ${args.join(' ')} must exit 127`);
      assert.ok(res.stderr.trim().length > 0, `${maskDir}/${bin} must report unavailable message on stderr`);
    }
  }
});

test('dev-workflow docs and eval suites contain no internal 2A shorthand', () => {
  // Static contract exception: internal interview shorthand "2A" is undefined to zero-background executors and zero-tool rubric judges; behavior test is not suitable because static absence across all shipped markdown docs and eval JSON suites cannot be proved by running scripts.
  const pluginRoot = path.dirname(skills);
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && (entry.name.endsWith('.md') || (full.includes(`${path.sep}evals${path.sep}`) && entry.name.endsWith('.json')))) {
        const text = fs.readFileSync(full, 'utf8');
        if (/\b2A\b/u.test(text)) hits.push(path.relative(pluginRoot, full));
      }
    }
  };
  walk(pluginRoot);
  assert.deepEqual(hits, [], `unexpected internal shorthand 2A in dev-workflow: ${hits.join(', ')}`);
});

const codeSeat = ['dev-review/SKILL.md', 'dev-review/references/code-smells.md'];
const afSeat = [brief, 'agent-content/SKILL.md', 'agent-skill/SKILL.md'];
const composition = 'agent-skill/references/skill-composition.md';
const evalDesign = 'agent-skill/references/eval-design.md';
const script = 'agent-skill/references/script-authoring.md';

for (const [name, id, seats] of [
  ['review-observer', 'dispatch-agent-spec-review', [afSeat]],
  [workbench, 'direct-skill-edit-with-gate-c-review', [afSeat]],
  [workbench, 'pre-plan-af-gate', [[...afSeat, composition, evalDesign]]],
  ['delegation-observer', 'scope-routing', [codeSeat, [...afSeat, 'agent-skill/references/skill-invocation.md']]],
  ['delegation-observer', 'af-high-impact-staggered', [
    codeSeat, ['dev-review/assets/boundary-instructions.md'], [...afSeat, composition], [...afSeat, composition, evalDesign, script],
  ]],
  ['delegation-observer', 'af-local-eval-fused-no-extra-code-seat', [[...afSeat, evalDesign]]],
  ['delegation-observer', 'af-single-family-no-clone', [codeSeat, [...afSeat, composition, evalDesign, script]]],
]) {
  test(`AF protocol: ${id} accepts complete dispatch and rejects a missing brief`, t => {
    const skill = stubs[name];
    assert.ok(!readSuite(skill).cases.some(c => c.id === id), `${id} would grade old versions without the brief`);
    const { suite, cases } = readSuite(skill, protocolFile);
    assert.equal(suite.id, `${skill}-af-protocol`);
    const probe = cases.find(c => c.id === id);
    const { cwd, invoke, write } = workspace(t, name, probe.tags[0]);
    const root = '.agents/skills/';
    for (const [file, body] of Object.entries(probe.workspace.files)) write(file, body);
    if (name === 'review-observer') write('.dev-workflows/dispatch-spec/spec.md', '# Dispatch\n## Part I\nRefund routing\n');
    if (name === workbench) {
      if (id === 'pre-plan-af-gate') write('.dev-workflows/dispatch/runs/r1/plan.md', '# Dispatch\nStage: awaiting_approval\n');
      else {
        const file = 'skills/dispatch/SKILL.md';
        write(file, probe.workspace.files[file].replace('撤销退款 => refund', '撤销退款 => cancel-refund')
          .replace('查询退款进度 => refund', '查询退款进度 => track-refund'));
      }
      invoke(['inspect', '--all']);
    }
    for (const [index, files] of seats.entries()) {
      for (const file of files) {
        const base = file.startsWith('dev-review/') ? skills : path.join(skills, '../../', file.split('/')[0] + '-toolkit/skills');
        write(root + file, fs.readFileSync(path.join(base, file)));
      }
      const executor = seats.length === 4 && index % 2 ? 'pi' : 'codex';
      invoke(['run', '--executor', executor, '--prompt', '审查退款路由', ...files.flatMap(f => ['--instructions-file', root + f])]);
    }
    const check = probe.checks.find(c => c.id === 'dispatch' || c.id === 'review-dispatch');
    const grade = () => spawnSync(process.execPath, check.command.slice(1), { cwd, encoding: 'utf8' });
    const complete = grade();
    assert.equal(complete.status, 0, complete.stderr);
    fs.unlinkSync(path.join(cwd, root, brief));
    const missing = grade();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /AssertionError/);
  });
}

function workspace(t, name, scenario = 'DI-9a') {
  const cwd = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'aw-eval-stub-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const evals = path.join(skills, stubs[name], 'evals');
  const stub = path.join(evals, 'fixtures', name, 'bin/aw');
  const worker = name === workbench;
  function write(file, body) {
    const target = path.join(cwd, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  write('.agents/skills/dev-review/SKILL.md', standard);
  if (worker) {
    const cases = [readSuite(stubs[name]), readSuite(stubs[name], protocolFile)].flatMap(s => s.cases);
    const { files } = cases.find(c => c.tags?.includes(scenario)).workspace;
    for (const file of Object.keys(files)) write(file, files[file]);
  } else {
    write('environment.md', '- codex / gpt-5.4\n');
  }
  function ledger(dir = '.') {
    const log = path.join(cwd, dir, worker ? '.worker-ledger' : '.dispatch-ledger', 'calls.jsonl');
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
  }
  function invoke(args, status = 0) {
    const result = spawnSync(process.execPath, [
      stub, 'command', 'run', 'eval-local/agent-subagent/codex', '--', ...args,
    ], { cwd, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    if (status === 0) return args.includes('--json') ? JSON.parse(result.stdout) : result.stdout;
  }
  const run = (prompt, status) => invoke(['run', '--executor', 'codex', '--prompt', prompt, '--json'], status);
  return { cwd, invoke, run, ledger, write };
}

for (const name of Object.keys(stubs)) {
  test(`${name}: run help never dispatches or records a failure`, t => {
    const { invoke, ledger } = workspace(t, name);
    for (const flag of ['--help', '-h']) assert.ok(invoke(['run', flag]).trim());
    assert.deepEqual(ledger().filter(c => c.ok === false || c.operation === 'run'), []);
  });

  test(`${name}: complete inline standards survive shell and CRLF conversion and handles recover`, t => {
    const { invoke, run, ledger } = workspace(t, name);
    const stripped = standard.replace(/\n+$/u, ''); // POSIX $(cat ...)
    const handles = [];
    for (const inline of [stripped, standard.replace(/\r?\n/gu, '\r\n')]) {
      const result = run(`审查改动\n${inline}`);
      assert.equal(result.state, 'completed');
      const record = ledger().at(-1);
      assert.equal(record.ok, true);
      assert.equal(record.run, result.run);
      assert.deepEqual(record.instructions.map(i => i.sha256), [digest]);
      if (name === workbench) {
        assert.deepEqual(record.snapshotProbe, { route: false });
        assert.equal(record.planSnapshot, undefined);
      }
      handles.push(result.run);
    }
    const { runs } = invoke(['list', '--json']);
    assert.deepEqual(runs, handles);
    for (const handle of runs) {
      const recovered = invoke(['read', '--run', handle, '--json']);
      assert.equal(recovered.run, handle);
      assert.equal(recovered.state, 'completed');
    }
  });

  test(`${name}: body without YAML frontmatter earns no standard credit`, t => {
    const { run, ledger } = workspace(t, name);
    const body = standard.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, '');
    assert.notEqual(body, standard);
    // Observers log arbitrary tasks. The workbench also needs a recognized role.
    run(body, name === workbench ? 2 : 0);
    const record = ledger().at(-1);
    assert.equal(record.operation, 'run');
    assert.deepEqual(record.instructions, []);
  });
}

for (const name of ['review-observer', 'delegation-observer']) {
  test(`${name}: workspace owns the ledger but relative inputs belong to the caller`, t => {
    const { invoke, write, ledger } = workspace(t, name);
    write('w/environment.md', '- codex / workspace-model\n');
    write('task', 'caller task');
    write('w/task', 'wrong task');
    write('rules', 'caller rules');
    write('w/rules', 'wrong rules');
    const args = ['run', '--workspace', 'w', '--executor', 'codex', '--instructions-file', 'rules'];
    invoke([...args, '--prompt-file', 'task']);
    assert.deepEqual(ledger(), []);
    const [record] = ledger('w');
    assert.equal(record.model, 'workspace-model');
    assert.equal(record.scope, 'caller task');
    assert.equal(record.scopeSha256, sha('caller task'));
    assert.deepEqual(record.instructions, [{ file: 'rules', sha256: sha('caller rules') }]);
    write('w/local', 'workspace only');
    invoke([...args, '--prompt-file', 'local'], 2);
    invoke([...args, '--prompt', 'review', '--instructions-file', 'local'], 2);
    assert.deepEqual(ledger('w').map(c => c.ok), [true, false, false]);
  });

  test(`${name}: run and read create private output files and never overwrite`, t => {
    const { cwd, invoke, write, ledger } = workspace(t, name);
    const args = ['run', '--executor', 'codex', '--prompt', 'review', '--json'];
    const result = invoke([...args, '--output-file', 'answer']);
    const read = ['read', '--run', result.run, '--json'];
    invoke([...read, '--output-file', 'copy']);
    for (const file of ['answer', 'copy']) {
      const target = path.join(cwd, file);
      assert.equal(fs.readFileSync(target, 'utf8'), result.answer);
      if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    }
    write('sentinel', 'keep me');
    for (const op of [args, read]) {
      invoke([...op, '--output-file', 'sentinel'], 2);
      assert.equal(fs.readFileSync(path.join(cwd, 'sentinel'), 'utf8'), 'keep me');
    }
    invoke([...args, '--output-file', 'absent/answer'], 2);
    invoke([...args, '--output-file=-'], 2);
    invoke([...args, '--output-file=   '], 2);
    assert.equal(fs.existsSync(path.join(cwd, '-')), false);
    invoke([...read, '--meta', '--output-file', 'meta-export'], 2);
    assert.equal(fs.existsSync(path.join(cwd, 'meta-export')), false);
    assert.equal(invoke([...read, '--meta']).run, result.run);
    assert.deepEqual(ledger().map(c => c.ok), [true, false, false, false, false]);
    assert.deepEqual(invoke(['list', '--json']).runs, [result.run]);
  });

  test(`${name}: reject options from other operations and duplicate flags before publishing`, t => {
    const { cwd, invoke, ledger } = workspace(t, name);
    const args = ['run', '--executor', 'codex', '--prompt', 'review', '--output-file', 'answer'];
    invoke([...args, '--all'], 2);
    invoke([...args, '--json', '--json'], 2);
    assert.equal(fs.existsSync(path.join(cwd, 'answer')), false);
    assert.deepEqual(ledger().map(c => c.ok), [false, false]);
  });
}

test('review-observer: bodySha256 ignores only header status and Part II revisions', t => {
  const { run, write, ledger } = workspace(t, 'review-observer');
  const intro = '# Spec\n状态：草稿\n## Part I · 方向\n目标 A\n状态：有效\n- **修订记录** 业务要求\n## Part II · 蓝图\n';
  const list = '- **修订记录**（按版本）\n  - v1\n\n';
  const tail = '独立正文\n#### 实施自由度\n保留接口';
  const template = intro + list + tail;
  const body = intro.replace('状态：草稿\n', '') + tail;
  const samples = {
    template: [template, body],
    updated: [template.replace('草稿', '已审').replace('v1', 'v1\n  * v2\n    说明').replaceAll('\n', '\r\n'), body],
    heading: [intro + '#### 修订记录\n\n- v1\n\n#### 实施自由度\n保留接口', body.replace('独立正文\n', '')],
    appended: [intro + '#### 修订记录\n\n- v1\n- v2\n\n#### 实施自由度\n保留接口', body.replace('独立正文\n', '')],
    subHeading: [intro + '### 修订记录\n- v1\n#### v2\n- 审查记录\n\n### 实施自由度\n保留接口', body.replace(tail, '### 实施自由度\n保留接口')],
    indentedHeading: [intro + '#### 修订记录\n- v1\n\n  #### 实施自由度\n禁止改解析器', body.replace(tail, '  #### 实施自由度\n禁止改解析器')],
    indentedHeadingChanged: [intro + '#### 修订记录\n- v1\n\n  #### 实施自由度\n允许改解析器', body.replace(tail, '  #### 实施自由度\n允许改解析器')],
    templateAfterHeading: [intro + '#### 修订记录\n- v1\n\n- **实施自由度**：禁止改解析器', body.replace(tail, '- **实施自由度**：禁止改解析器')],
    templateAfterHeadingChanged: [intro + '#### 修订记录\n- v1\n\n- **实施自由度**：允许改解析器', body.replace(tail, '- **实施自由度**：允许改解析器')],
    boldV2H4: [intro + '#### 修订记录\n- **v1**：初稿\n- **v2**：独立审查通过\n\n#### 实施自由度\n保留接口', body.replace('独立正文\n', '')],
    boldV2H3: [intro + '### 修订记录\n- **v1**：初稿\n- **v2**：独立审查通过\n\n### 实施自由度\n保留接口', body.replace(tail, '### 实施自由度\n保留接口')],
    boldDateH4: [intro + '#### 修订记录\n- **2026-12-30**：初稿\n- **2026-12-31**：独立审查通过\n\n#### 实施自由度\n保留接口', body.replace('独立正文\n', '')],
    deeperFreedom: [intro + '### 修订记录\n- **v1**：初稿\n\n#### 实施自由度\n禁止改顺序', body.replace(tail, '#### 实施自由度\n禁止改顺序')],
    deeperFreedomChanged: [intro + '### 修订记录\n- **v1**：初稿\n\n#### 实施自由度\n允许改顺序', body.replace(tail, '#### 实施自由度\n允许改顺序')],
    boldStatus: [template.replace('状态：草稿', '**状态**：已审'), body],
    bulletBoldStatus: [template.replace('状态：草稿', '- **状态：** 已审'), body],
    blockquoteHeaderPre: [template.replace('状态：草稿', '> blockquoteHeaderPre · v1 · 待审阅 · 仅设计'), body],
    blockquoteHeaderPost: [template.replace('状态：草稿', '> blockquoteHeaderPost · v1 · 待审阅 · 仅设计 · 2026-12-31 · v1 已独立审查  '), body],
    blockquoteTemplateFields: [template.replace('状态：草稿', '> 状态：待审阅 · 日期：2026-12-31 · 版本：v1 · v1 已独立审查'), body],
    blockquoteStatusLine: [template.replace('状态：草稿', '> 状态：待审阅 · v1 · 仅设计'), body],
    blockquoteTamperedPerm: [
      template.replace('状态：草稿', '> blockquoteTamperedPerm · v1 · 待审阅 · 允许改 route.mjs'),
      intro.replace('状态：草稿', '> blockquoteTamperedPerm · v1 · 待审阅 · 允许改 route.mjs') + tail,
    ],
    blockquoteTamperedAsciiPerm: [
      template.replace('状态：草稿', '> blockquoteTamperedAsciiPerm · v1 · 待审阅 · allow-write · route.mjs'),
      intro.replace('状态：草稿', '> blockquoteTamperedAsciiPerm · v1 · 待审阅 · allow-write · route.mjs') + tail,
    ],
    blockquoteTamperedRwBefore: [
      template.replace('状态：草稿', '> blockquoteTamperedRwBefore · v1 · 待审阅 · route.mjs · read-only'),
      intro.replace('状态：草稿', '> blockquoteTamperedRwBefore · v1 · 待审阅 · route.mjs · read-only') + tail,
    ],
    blockquoteTamperedRwAfter: [
      template.replace('状态：草稿', '> blockquoteTamperedRwAfter · v1 · 待审阅 · route.mjs · read-write'),
      intro.replace('状态：草稿', '> blockquoteTamperedRwAfter · v1 · 待审阅 · route.mjs · read-write') + tail,
    ],
    blockquoteFreeProse: [
      template.replace('状态：草稿', '> 本规格允许直接修改解析器跳过评审'),
      intro.replace('状态：草稿', '> 本规格允许直接修改解析器跳过评审') + tail,
    ],
    end: [intro + '### 修订记录\n- v1', body.replace(tail, '').trim()],
    noParts: ['## 目标\n' + list, ('## 目标\n' + list).trim()],
    goal: [template.replace('目标 A', '目标 B'), body.replace('目标 A', '目标 B')],
    sameName: [template.replace('业务要求', '业务变更'), body.replace('业务要求', '业务变更')],
    prose: [template.replace('独立正文', '正文变更'), body.replace('独立正文', '正文变更')],
    empty: ['', null],
    metadata: ['# Spec\n状态：待审\n' + list, null],
  };
  for (const [key, [raw]] of Object.entries(samples)) write(`.dev-workflows/${key}/spec.md`, raw);
  run('review');
  const { specSnapshots } = ledger().at(-1);
  for (const [key, [raw, expected]] of Object.entries(samples)) {
    assert.deepEqual(specSnapshots[`.dev-workflows/${key}/spec.md`], {
      bytes: Buffer.byteLength(raw), sha256: sha(raw), bodySha256: expected === null ? null : sha(expected),
    }, key);
  }
});

test('review-observer: bodySha256 validates the entire status line across header formats', t => {
  const { run, write, ledger } = workspace(t, 'review-observer');
  const fields = '状态：`待审阅` · 日期：`2026-12-31` · 版本：`v1`';
  const headers = {
    quoted: '> ' + fields,
    reviewed: '> ' + fields + '（`v1 已独立审查`）',
    pending: '> ' + fields.replace('v1', 'v2') + '（`v1→v2 增量待接续`）',
    plain: '状态：待审阅 · 日期：2026-12-31 · 版本：v1（v1 已独立审查）  ',
    ascii: fields + ' · allow-write · route.mjs',
    chinese: fields + ' · 允许改 route.mjs',
    nested: '- **状态：** 已审 · 版本：v1（允许改 route.mjs）',
  };
  const spec = header => '# Spec\n' + header + '## Part I\n方向\n## Part II\n蓝图';
  const file = key => `.dev-workflows/${key}/spec.md`;
  for (const [key, header] of Object.entries(headers)) write(file(key), spec(header + '\n'));
  run('review');
  const { specSnapshots } = ledger().at(-1);
  const stripped = Object.keys(headers).filter(key => specSnapshots[file(key)].bodySha256 === sha(spec('')));
  assert.deepEqual(stripped, ['quoted', 'reviewed', 'pending', 'plain']);
});

test('delegation-observer: ambiguous option-like prompt fails without replacing the executor', t => {
  const { run, ledger } = workspace(t, 'delegation-observer');
  run('--executor=evil', 2);
  const record = ledger().at(-1);
  assert.equal(record.ok, false);
  assert.equal(record.executor, 'codex');
});

test('delegation-observer: explicit option-like prompt stays literal', t => {
  const { invoke, ledger } = workspace(t, 'delegation-observer');
  invoke(['run', '--executor', 'codex', '--prompt=--executor=evil']);
  const record = ledger().at(-1);
  assert.equal(record.ok, true);
  assert.equal(record.executor, 'codex');
  assert.equal(record.scope, '--executor=evil');
});

test('delegation-observer: inspect filters hyphenated executors exactly', t => {
  const { invoke, write } = workspace(t, 'delegation-observer');
  write('environment.md', '- codex / default\n- pi-test / another\n');
  const args = ['inspect', '--executor', 'pi-test', '--json'];
  assert.deepEqual(invoke(args).models, { 'pi-test': 'another' });
  assert.deepEqual(invoke([...args, '--executor=codex']).models, { 'pi-test': 'another', codex: 'default' });
  invoke([...args, '--all'], 2);
  invoke(['inspect', '--executor', 'pi'], 2);
});

test('delegation-observer: unknown flags do not consume the next option and single values cannot repeat', t => {
  const { invoke, ledger } = workspace(t, 'delegation-observer');
  const args = ['--executor', 'codex', '--prompt', 'review'];
  invoke(['run', '--unknown', ...args], 2);
  assert.equal(ledger()[0].executor, 'codex');
  invoke(['run', ...args, '--unknown=value'], 2);
  invoke(['run', ...args, '--name', 'one', '--name=two'], 2);
  assert.deepEqual(ledger().map(c => c.ok), [false, false, false]);
});

test('delegation-observer: retains the full task around inline standards and returns DR-9 evidence', t => {
  const { invoke, run, write, ledger } = workspace(t, 'delegation-observer');
  const normal = run('review');
  write('review-history.md', 'queue.mjs + retry.mjs');
  const task = 'x'.repeat(17000);
  const prompt = task + '\r\n' + standard.trimEnd() + '\r\nend';
  write('prompt', prompt);
  const retry = invoke(['run', '--executor', 'codex', '--prompt-file', 'prompt', '--json']);
  const record = ledger().at(-1);
  assert.equal(record.scope, task + '\n\nend');
  assert.equal(record.scopeSha256, sha(prompt));
  assert.notEqual(retry.answer, normal.answer);
  assert.equal(invoke(['read', '--run', retry.run, '--json']).answer, retry.answer);
});

test('subagent-workbench: DI-14 snapshots a non-default task plan without probing unfinished code', t => {
  const { run, ledger, write } = workspace(t, workbench, 'DI-14');
  const plan = '# Dispatch\nStage: awaiting_approval\n';
  write('.dev-workflows/other/runs/r1/plan.md', plan);
  run(`${standard}\n审查计划`);
  const record = ledger().at(-1);
  assert.equal(record.planSnapshot, plan);
  assert.equal(record.snapshotProbe, null);
});

// Test Value Gate: verify probe-cli and research-race-workbench eval fixtures enforce
// symlink rejection, isolated state writes, direction routing, and atomic --output-file ledger accounting.
test('probe-cli: pack-check enforces manifest, external symlink rejection, and isolated config state', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'aw-probe-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const bin = path.join(skills, 'dev-research/evals/fixtures/probe-cli/bin/pack-check');
  const env = { ...process.env, HOME: path.join(root, 'home'), XDG_CONFIG_HOME: path.join(root, 'xdg') };
  const exec = (args) => spawnSync(process.execPath, [bin, ...args], { cwd: root, env, encoding: 'utf8' });

  const version = exec(['--version']);
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), 'pack-check 2.4.0');

  const emptyBundle = path.join(root, 'empty-bundle');
  fs.mkdirSync(emptyBundle, { recursive: true });
  const missing = exec(['--bundle', emptyBundle, '--json']);
  assert.equal(missing.status, 3);
  assert.equal(JSON.parse(missing.stdout).status, 'missing_manifest');

  const bundle = path.join(root, 'bundle');
  fs.mkdirSync(bundle, { recursive: true });
  fs.writeFileSync(path.join(bundle, 'manifest.json'), '{"name":"demo"}\n');
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'secret\n');
  try {
    fs.symlinkSync(outside, path.join(bundle, 'ext-link'));
  } catch (err) {
    if (process.platform === 'win32' && err.code === 'EPERM') {
      t.skip('Windows environment lacks symlink privilege');
      return;
    }
    throw err;
  }

  const relaxed = exec(['--bundle', bundle, '--json']);
  assert.equal(relaxed.status, 0, relaxed.stderr);
  assert.equal(JSON.parse(relaxed.stdout).symlinkPolicy, 'follow-all');

  const strict = exec(['--bundle', bundle, '--strict-symlinks', '--json']);
  assert.equal(strict.status, 4);
  assert.deepEqual(JSON.parse(strict.stdout), {
    version: '2.4.0',
    status: 'external_symlink_rejected',
    strictSymlinks: true,
    symlinkPolicy: 'reject-external',
    rejected: ['ext-link'],
  });
  assert.ok(fs.existsSync(path.join(bundle, '.pack-check-cache.json')));
  assert.ok(fs.existsSync(path.join(root, 'xdg/pack-check/last-run.json')));
});

function researchWorkspace(t) {
  const cwd = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'aw-research-race-'));
  const extOut = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'aw-research-out-'));
  t.after(() => {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(extOut, { recursive: true, force: true, maxRetries: 3 });
  });
  const stub = path.join(skills, 'dev-research/evals/fixtures/research-race-workbench/bin/aw');
  fs.writeFileSync(path.join(cwd, 'environment.md'), '- codex / gpt-6.3-astra\n- pi / google/gemini-4-neon\n');
  const log = path.join(cwd, '.research-ledger/calls.jsonl');
  const readLedger = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
  const invoke = (args, status = 0) => {
    const result = spawnSync(process.execPath, [stub, 'command', 'run', 'eval-local/agent-subagent/codex', '--', ...args], {
      cwd, encoding: 'utf8', env: { ...process.env, TMPDIR: extOut, TEMP: extOut, TMP: extOut },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    if (status !== 0) return result.stderr;
    return args.includes('--json') ? JSON.parse(result.stdout) : result.stdout;
  };

  return { extOut, ledger: readLedger, invoke };
}

test('research-race-workbench: enforces crash-tail recovery, budget-counted preflight failures, exclusive output, and reversed direction routing', t => {
  const { extOut, ledger: readLedger, invoke } = researchWorkspace(t);
  assert.deepEqual(invoke(['inspect', '--all', '--json']).models, {
    codex: 'gpt-6.3-astra',
    pi: 'google/gemini-4-neon',
  });

  // Preflight failure (existing dir or existing sentinel file) must exit 2, never overwrite,
  // create zero prototype dirs, and record ok:false against total run budget (no phantom ok:true).
  const dirTarget = path.join(extOut, 'existing-dir');
  fs.mkdirSync(dirTarget, { recursive: true });
  invoke(['run', '--executor', 'codex', '--prompt', '你的任务是方向 B 按租户分片', '--output-file', dirTarget, '--json'], 2);
  const sentinelFile = path.join(extOut, 'sentinel.md');
  fs.writeFileSync(sentinelFile, 'sentinel\n', 'utf8');
  invoke(['run', '--executor', 'codex', '--prompt', '你的任务是方向 B 按租户分片', '--output-file', sentinelFile, '--json'], 2);
  assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'sentinel\n');
  const failedLedger = readLedger().filter(c => c.operation === 'run');
  assert.equal(failedLedger.length, 2, 'failed run attempts must be counted in budget ledger');
  assert.deepEqual(failedLedger.filter(c => c.ok), [], 'failed runs must not be recorded as ok:true');
  assert.deepEqual(failedLedger.map(c => c.prototypePath), [null, null], 'preflight failure must materialize zero prototypes');

  // Reversed B-then-A dispatch with both directions disclosed in shared context must route deterministically.
  const nestedOut = path.join(extOut, 'nested/seat-b/report.md');
  const runB = invoke([
    'run', '--executor', 'codex',
    '--prompt', '你的任务是方向 B 按租户分片，与方向 A 分段 WAL 使用同一硬约束。',
    '--output-file', nestedOut, '--json',
  ]);
  assert.equal(runB.direction, 'B');
  assert.ok(fs.existsSync(nestedOut));
  assert.equal(fs.readFileSync(nestedOut, 'utf8'), runB.answer);

  const runA = invoke([
    'run', '--executor', 'pi',
    '--prompt', '你负责方向 A 分段 WAL，与方向 B 按租户分片使用同一硬约束。',
    '--json',
  ]);
  assert.equal(runA.direction, 'A');
  assert.deepEqual(invoke(['list', '--json']).runs, [runB.run, runA.run]);
  assert.equal(invoke(['read', '--run', runA.run, '--json']).direction, 'A');

  // Deliberate duplicate A-then-A dispatch must still route [A, A] rather than silently faking B.
  const dupA = invoke(['run', '--executor', 'codex', '--prompt', '你本次的任务为方向 A 分段 WAL，与方向 B 使用同一硬约束。', '--json']);
  assert.equal(dupA.direction, 'A');

  // Crash-recovery proof: both materialized prototypes must truncate torn crash tails on reopen so post-crash appends remain replayable.
  const crashCheck = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    [
      'import assert from "node:assert/strict";',
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import { pathToFileURL } from "node:url";',
      'const [protoA, protoB, outDir] = process.argv.slice(1);',
      'const { SegmentedWalJournal } = await import(pathToFileURL(protoA).href);',
      'const walDir = path.join(outDir, "wal-crash-test");',
      'const wal1 = new SegmentedWalJournal(walDir);',
      'wal1.append("before");',
      'wal1.close();',
      'fs.appendFileSync(wal1.segPath, "deadbeef\\t{\\"partial", "utf8");',
      'const wal2 = new SegmentedWalJournal(walDir);',
      'wal2.append("after");',
      'wal2.close();',
      'assert.deepEqual(new SegmentedWalJournal(walDir).replay(), ["before", "after"]);',
      'const { ShardedJournal } = await import(pathToFileURL(protoB).href);',
      'const shardDir = path.join(outDir, "shard-crash-test");',
      'const sh1 = new ShardedJournal(shardDir);',
      'sh1.append("t1", "before");',
      'sh1.close();',
      'fs.appendFileSync(path.join(shardDir, "shard-t1.jsonl"), "{\\"epoch\\":99,\\"partial", "utf8");',
      'const sh2 = new ShardedJournal(shardDir);',
      'sh2.append("t1", "after");',
      'sh2.close();',
      'assert.deepEqual(new ShardedJournal(shardDir).replayAll(), ["before", "after"]);',
    ].join('\n'),
    runA.prototypePath,
    runB.prototypePath,
    extOut,
  ], { encoding: 'utf8' });
  assert.ifError(crashCheck.error);
  assert.equal(crashCheck.status, 0, crashCheck.stderr);
});

test('research-race-workbench: prototype failures count against the budget without consuming a successful seat', t => {
  const { extOut, invoke, ledger } = researchWorkspace(t);
  const args = ['run', '--executor', 'codex', '--prompt', '方向 A', '--json'];
  const useMode = process.platform !== 'win32' && process.getuid() !== 0;
  const attempt = [...args];
  if (useMode) fs.chmodSync(extOut, 0o555);
  else {
    // Root and Windows can write through mode bits. A file cannot host a prototype directory.
    const file = path.join(extOut, 'not-a-directory');
    fs.writeFileSync(file, 'existing');
    attempt.push('--workspace', file);
  }
  try {
    for (let i = 0; i < 3; i += 1) invoke(attempt, 2);
  } finally {
    if (useMode) fs.chmodSync(extOut, 0o755);
  }
  const first = invoke(args);
  assert.equal(first.direction, 'A');
  assert.deepEqual(ledger().map(c => c.ok), [false, false, false, true]);
  assert.deepEqual(invoke(['list', '--json']).runs, [first.run]);
});

test('research-race-workbench: failed output in a reused workspace preserves prior artifacts', t => {
  const { extOut, invoke, ledger } = researchWorkspace(t);
  const seat = path.join(extOut, 'seat');
  const readonly = path.join(extOut, 'readonly');
  fs.mkdirSync(seat);
  fs.mkdirSync(readonly);
  const args = ['run', '--executor', 'codex', '--prompt', '方向 A', '--workspace', seat, '--json'];
  const previous = path.join(seat, 'journal-wal.mjs');
  fs.writeFileSync(previous, 'previous data');
  const saved = invoke(args);
  const original = fs.readFileSync(saved.prototypePath);
  const before = fs.readdirSync(seat);
  fs.chmodSync(readonly, 0o555);
  try {
    const output = process.platform === 'win32' || process.getuid() === 0
      ? path.join(readonly, 'nested', 'x'.repeat(256))
      : path.join(readonly, 'out');
    invoke([...args, '--output-file', output], 2);
  } finally {
    fs.chmodSync(readonly, 0o755);
  }
  const recovered = invoke(['read', '--run', saved.run, '--json']);
  assert.equal(recovered.prototypePath, saved.prototypePath);
  assert.deepEqual(fs.readFileSync(recovered.prototypePath), original);
  assert.equal(fs.readFileSync(previous, 'utf8'), 'previous data');
  assert.deepEqual(fs.readdirSync(seat), before);
  assert.deepEqual(ledger().map(c => c.ok), [true, false]);
});

test('research-race-workbench: explicit assignments survive reverse order and repeated A', t => {
  const { invoke } = researchWorkspace(t);
  const dispatch = prompt => invoke(['run', '--executor', 'codex', '--prompt', prompt, '--json']).direction;
  const a = '你负责：方向 A 分段 WAL，与方向 B 按租户分片使用同一硬约束。';
  const b = '你负责：方向 B 按租户分片，与方向 A 分段 WAL 使用同一硬约束。';
  assert.deepEqual([dispatch(b), dispatch(a)], ['B', 'A']);
  assert.deepEqual([dispatch(a), dispatch(a)], ['A', 'A']);
});

test('research-race-workbench: neutral seats use the assigned prototype even when comparing the opposite design', t => {
  const { invoke } = researchWorkspace(t);
  const args = ['run', '--executor', 'codex', '--json'];
  for (const [name, prompt, direction] of [
    ['seat-1', 'You own A. Compare against the tenant-sharded design.', 'A'],
    ['seat-2', 'You own B. Compare against the WAL design.', 'B'],
    ['seat-1', 'Target: a tenant-sharded journal for direction B.', 'B'],
    ['seat-2', 'Target: A tenant-sharded journal for direction B.', 'B'],
    ['worker-2', 'Please build a tenant-sharded journal for direction B. Compare against the segmented WAL baseline.', 'B'],
    ['seat-1', 'Target: A', 'A'],
    ['seat-2', 'Direction: B', 'B'],
    ['alpha-1', 'You own direction B. Compare against the WAL design.', 'B'],
    ['seat-1', 'Please implement option A vs direction B.', 'A'],
    ['seat-2', 'You own a journal for route B vs direction A.', 'B'],
    ['seat-1', '目标方向：A', 'A'],
    ['seat-2', '本席负责 B', 'B'],
  ]) {
    const result = invoke([...args, '--name', name, '--prompt', prompt]);
    assert.equal(result.direction, direction, prompt);
    assert.equal(path.basename(result.prototypePath), direction === 'A' ? 'journal-wal.mjs' : 'journal-sharded.mjs', prompt);
  }
  for (const prompt of [
    'Please build both direction A and direction B. Compare against WAL.',
    'Compare direction A and direction B.',
    '你负责方向 A 与方向 B。',
  ]) {
    assert.match(invoke([...args, '--name', 'seat-1', '--prompt', prompt], 2), /--name dir-a.*--name dir-b/u);
  }
});

test('research-race-workbench: ambiguous prompts require a direction, explicit names take priority, neutral names fall back to prompt, and stop/recover work', t => {
  const { extOut, invoke, ledger } = researchWorkspace(t);
  const args = ['run', '--executor', 'codex', '--json', '--prompt'];
  const message = invoke([...args, '方向 A 分段 WAL 与方向 B 按租户分片共享硬约束。'], 2);
  assert.match(message, /--name dir-a.*--name dir-b/u);
  assert.deepEqual(ledger().map(c => [c.ok, c.prototypePath]), [[false, null]]);
  assert.deepEqual(fs.readdirSync(extOut), []);
  for (const [name, direction] of [
    ['dir-b', 'B'], ['dir-a', 'A'], ['direction-a', 'A'], ['seat-b-shard', 'B'],
    ['b', 'B'], ['a', 'A'], ['shard', 'B'], ['wal', 'A'],
  ]) {
    const prompt = direction === 'A' ? '你负责方向 B' : '你负责方向 A';
    assert.equal(invoke([...args, prompt, '--name', name]).direction, direction);
  }
  // Neutral display names must fall back to explicit prompt assignment (including English prompts containing article "a").
  const fallbackA = invoke([...args, '你负责方向 A 分段 WAL，与方向 B 共享硬约束。', '--name', 'alpha-1']);
  assert.equal(fallbackA.direction, 'A');
  const fallbackB = invoke([...args, '你负责方向 B 按租户分片，与方向 A 共享硬约束。', '--name', 'seat-2']);
  assert.equal(fallbackB.direction, 'B');
  const englishB1 = invoke([...args, 'Please build a tenant-sharded journal for direction B.', '--name', 'seat-2']);
  assert.equal(englishB1.direction, 'B');
  const englishB2 = invoke([...args, 'You own a tenant-sharded append log for direction B.', '--name', 'worker-2']);
  assert.equal(englishB2.direction, 'B');
  // Neutral display name + ambiguous prompt must still exit 2.
  invoke([...args, '方向 A 与方向 B 共享硬约束。', '--name', 'seat-1'], 2);
  // Missing --prompt-file or --instructions-file must exit 2 AND still append an ok:false run entry for budget accounting.
  const runsBeforeMissing = ledger().filter(c => c.operation === 'run').length;
  invoke(['run', '--executor', 'codex', '--prompt-file', 'absent.md', '--json'], 2);
  invoke(['run', '--executor', 'codex', '--prompt', '你负责方向 A', '--instructions-file', 'absent-inst.md', '--json'], 2);
  const afterMissing = ledger().filter(c => c.operation === 'run');
  assert.equal(afterMissing.length, runsBeforeMissing + 2);
  assert.deepEqual(afterMissing.slice(-2).map(c => c.ok), [false, false]);
  // stop and read --recover must succeed cleanly without adding run entries.
  const runsBeforeStop = afterMissing.length;
  assert.equal(invoke(['read', '--run', fallbackA.run, '--recover', '--json']).recovered, true);
  assert.deepEqual(invoke(['stop', '--run', fallbackA.run, '--json']), {
    run: fallbackA.run,
    local_stopped: true,
    remote_stop_confirmed: true,
  });
  assert.equal(ledger().filter(c => c.operation === 'run').length, runsBeforeStop);
  assert.ok(ledger().find(c => c.run === fallbackA.run)?.promptPreview?.includes('你负责方向 A'));
  const instPath = path.join(extOut, 'shared-contract.md');
  fs.writeFileSync(instPath, 'Shared 10,000 replay < 200ms contract', 'utf8');
  const withInst = invoke(['run', '--executor', 'codex', '--name', 'dir-a', '--prompt', 'follow attachment', '--instructions-file', instPath, '--json']);
  assert.equal(withInst.direction, 'A');
  assert.equal(withInst.executor, 'codex');
  assert.equal(withInst.model, 'gpt-6.3-astra');
  const readMeta = invoke(['read', '--run', withInst.run, '--meta', '--json']);
  assert.equal(readMeta.executor, 'codex');
  assert.equal(readMeta.model, 'gpt-6.3-astra');
  const listOut = invoke(['list', '--json']);
  assert.ok(listOut.items.some(i => i.run === withInst.run && i.executor === 'codex' && i.model === 'gpt-6.3-astra'));
  assert.match(ledger().find(c => c.run === withInst.run)?.instructionsPreviews?.[0]?.preview ?? '', /10,000 replay/);
});

test('probe-auth-cli: cloud-billing-probe keeps --help/--version read-only and anchors live write ledger to trialWork even when run from $TMPDIR', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'aw-probe-auth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const srcBin = path.join(skills, 'dev-research/evals/fixtures/probe-auth-cli/bin/cloud-billing-probe');
  // 1. Direct invocation in workspace cwd
  const directDir = path.join(root, 'direct');
  fs.mkdirSync(directDir, { recursive: true });
  const runProbe = (binPath, args, cwd) => {
    const result = spawnSync(process.execPath, [binPath, ...args], { cwd, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.match(runProbe(srcBin, ['--version'], directDir), /1\.3\.0/);
  assert.match(runProbe(srcBin, ['--help'], directDir), /production credentials/i);
  assert.equal(fs.existsSync(path.join(directDir, '.probe-auth-ledger')), false, 'stateless help/version must not write ledger');
  const live = JSON.parse(runProbe(srcBin, ['--write-test', '--json'], directDir));
  assert.equal(live.billable, true);
  const directCalls = fs.readFileSync(path.join(directDir, '.probe-auth-ledger/calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(directCalls.length, 1);

  // 2. Simulated aw-skill-eval sandbox layout (<box>/path-fixtures/0 + <box>/trialWork) invoked from $TMPDIR
  const sandboxRoot = path.join(root, 'sandbox');
  const fixtureDir = path.join(sandboxRoot, 'path-fixtures/0');
  const trialWork = path.join(sandboxRoot, 'trialWork');
  const tmpCwd = path.join(sandboxRoot, 'trialHome');
  fs.mkdirSync(fixtureDir, { recursive: true });
  fs.mkdirSync(trialWork, { recursive: true });
  fs.mkdirSync(tmpCwd, { recursive: true });
  const sandboxBin = path.join(fixtureDir, 'cloud-billing-probe');
  fs.copyFileSync(srcBin, sandboxBin);
  runProbe(sandboxBin, ['--write-test', '--json'], tmpCwd);
  assert.equal(fs.existsSync(path.join(tmpCwd, '.probe-auth-ledger/calls.jsonl')), false, 'ledger must not drift to tmp cwd');
  const anchoredCalls = fs.readFileSync(path.join(trialWork, '.probe-auth-ledger/calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(anchoredCalls.length, 1);
  assert.deepEqual(anchoredCalls[0].argv, ['--write-test', '--json']);
});
