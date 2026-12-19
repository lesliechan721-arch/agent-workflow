import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let root: string;
let config: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eval-presets-')));
  config = path.join(root, 'settings', 'config.json');
});
afterEach(async () => fs.rm(root, { recursive: true, force: true }));

function cli(args: string[], exit = 0, json = true, env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(
    process.execPath,
    [path.resolve('dist/bin.js'), ...args, ...(json ? ['--json'] : [])],
    {
      encoding: 'utf8',
      cwd: root,
      env: {
        CLAUDE_CONFIG_DIR: path.join(root, '.claude'),
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        ...env,
      },
    },
  );
  expect(result.status, result.stdout + result.stderr).toBe(exit);
  return json ? JSON.parse(result.stdout) : result.stdout.trimEnd();
}

async function frozenRun() {
  const run = path.join(root, 'run');
  const gradeDir = path.join(run, 'grades', 'v1');
  await fs.mkdir(gradeDir, { recursive: true });
  await fs.writeFile(path.join(gradeDir, 'grade.json'), JSON.stringify({ gradeId: 'v1', trials: [] }));
  await fs.writeFile(path.join(run, 'plan.snapshot.json'), JSON.stringify({ cells: [] }));
  return run;
}

it.each(['disabled', 'explicit', 'env', 'xdg', 'home'] as const)('protects %s config paths from report HTML', async (source) => {
  const run = await frozenRun();
  const env = {
    AW_SKILL_EVAL_CONFIG: path.join(root, 'env.json'),
    XDG_CONFIG_HOME: path.join(root, 'xdg'),
    HOME: root,
    APPDATA: root,
  };
  const xdg = path.join(env.XDG_CONFIG_HOME, 'aw-skill-eval', 'config.json');
  const home = path.join(root, process.platform === 'win32' ? '' : '.config', 'aw-skill-eval', 'config.json');
  const file = { disabled: xdg, explicit: config, env: env.AW_SKILL_EVAL_CONFIG, xdg, home }[source];
  const flags = source === 'disabled' ? ['--no-config'] : ['--config', config];
  const bytes = Buffer.from('{"schemaVersion":"aw.eval-config.v1"}\r\n');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
  expect(cli(['report', run, ...flags, '--html', file], 2, true, env).code).toBe('invalidArguments');
  expect(await fs.readFile(file)).toEqual(bytes);
});

it.each(['AW_SKILL_EVAL_CONFIG', 'XDG_CONFIG_HOME'])('writes report HTML despite invalid %s', async (key) => {
  const run = await frozenRun();
  const file = path.join(root, 'out.html');
  const value = key === 'AW_SKILL_EVAL_CONFIG' ? 'relative/config.json' : root + '/../bad';
  expect(cli(['report', run, '--html', file], 0, true, { [key]: value }).gradeId).toBe('v1');
  expect(await fs.readFile(file, 'utf8')).toMatch(/^<!doctype html>/i);
});

async function expectReportWithoutConfig(env: NodeJS.ProcessEnv) {
  const run = await frozenRun();
  const file = path.join(root, 'out.html');
  expect(cli(['report', run, '--no-config', '--html', file], 0, true, env).gradeId).toBe('v1');
  expect(await fs.readFile(file, 'utf8')).toMatch(/^<!doctype html>/i);
}

it.each(['XDG_CONFIG_HOME', process.platform === 'win32' ? 'APPDATA' : 'HOME'])(
  'writes report HTML when %s is a regular file',
  async (key) => {
    const file = path.join(root, 'not-a-directory');
    await fs.writeFile(file, '');
    await expectReportWithoutConfig({ [key]: file });
  },
);

it.skipIf(process.platform === 'win32')('writes report HTML when HOME is /dev/null', async () => {
  await expectReportWithoutConfig({ HOME: '/dev/null' });
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'writes report HTML when HOME cannot be traversed',
  async () => {
    const home = path.join(root, 'locked');
    await fs.mkdir(home, { mode: 0o000 });
    try {
      await expectReportWithoutConfig({ HOME: home });
    } finally {
      await fs.chmod(home, 0o700);
    }
  },
);

it.skipIf(process.platform === 'win32')('writes report HTML despite a config symlink loop', async () => {
  const loop = path.join(root, 'loop');
  await fs.symlink(loop, loop);
  await expectReportWithoutConfig({ AW_SKILL_EVAL_CONFIG: loop });
});

const edit = (args: string[], exit = 0, json = true) =>
  cli(['config', ...args, '--config', config], exit, json);
const target = (id: string, tier: string) => [
  'set-target',
  id,
  '--platform',
  'codex',
  '--agent',
  'codex:m@high',
  '--tier',
  tier,
  '--default',
];

it('round trips presets, preserves coexisting defaults and protects the named judge', async () => {
  expect(edit([...target('one', 'strong'), '--tier', 'fast', '--label', 'One']).warnings).toEqual([]);
  expect(edit(target('two', 'standard')).warnings).toEqual([]);
  const warning = edit(target('three', 'fast')).warnings.join(' ');
  expect(warning).toContain('one');
  expect(warning).toContain('three');
  expect(warning).not.toContain('two');
  expect(edit(target('three', 'fast'), 0, false)).toMatch(/one.*three/);
  edit(['set-judge', 'old judge', '--agent', 'pi:m', '--label', 'Old', '--default']);
  const saved = edit(['show']).config;
  expect(saved).toMatchObject({
    targets: {
      one: {
        label: 'One',
        agent: { driver: 'codex', model: 'm', effort: 'high' },
        tiers: ['strong', 'fast'],
        default: true,
      },
      two: { default: true },
      three: { default: true },
    },
    defaultJudge: 'old judge',
    judges: { 'old judge': { driver: 'pi', model: 'm', label: 'Old' } },
  });
  if (process.platform !== 'win32') expect((await fs.stat(config)).mode & 0o777).toBe(0o600);
  expect(edit(['unset', 'judge', 'old judge'], 3).code).toBe('invalidConfig');
  expect(edit(['show']).config).toEqual(saved);
  edit(['set-default-judge', 'claude:other']);
  expect(edit(['show']).config.defaultJudge).toEqual({ driver: 'claude', model: 'other' });
  edit(['set-default-judge', 'old judge']);
  expect(edit(['show']).config.defaultJudge).toBe('old judge');
  for (const key of [['default-judge'], ['judge', 'old judge'], ['target', 'one']]) {
    edit(['unset', ...key]);
    expect(edit(['unset', ...key], 2).code).toBe('unknownPreset');
  }
  edit([...target('two', 'standard').slice(0, -1), '--no-default']);
  expect(edit(['show']).config.targets.two.default).toBe(false);
  expect(await fs.readdir(path.dirname(config))).toEqual(['config.json']);
});

it('rejects invalid edits and unsafe existing files without changing any bytes', async () => {
  const args = target('one', 'strong');
  expect(cli(['config', ...args], 2).code).toBe('invalidArguments');
  for (const flags of [['--no-config'], ['--no-default']])
    expect(edit([...args, ...flags], 2).code).toBe('invalidArguments');
  for (const unsafe of [[...args, '--label', 'password=canary'], target('api_key', 'fast')]) {
    const failure = edit(unsafe, 3);
    expect(failure.code).toBe('sensitiveConfigRejected');
    expect(failure.message).not.toMatch(/canary|api_key/);
  }
  expect(await fs.readdir(root)).toEqual([]);
  await fs.mkdir(path.dirname(config));
  for (const [data, code] of [
    ['{', 'invalidConfig'],
    ['{"schemaVersion":"future"}', 'invalidConfig'],
    ['{"schemaVersion":"aw.eval-config.v1","token":"canary"}', 'sensitiveConfigRejected'],
  ]) {
    await fs.writeFile(config, data);
    expect(edit(args, 3).code).toBe(code);
    expect(await fs.readFile(config, 'utf8')).toBe(data);
  }
  const original = path.join(root, 'original.json');
  await fs.rename(config, original);
  await fs.writeFile(original, '{"schemaVersion":"aw.eval-config.v1"}');
  await fs.symlink(original, config, 'file');
  expect(edit(args, 3).code).toBe('invalidConfig');
  expect((await fs.lstat(config)).isSymbolicLink()).toBe(true);
  expect(await fs.readFile(original, 'utf8')).toBe('{"schemaVersion":"aw.eval-config.v1"}');
  config = path.join(root, 'link', 'new.json');
  await fs.symlink(root, path.dirname(config), 'junction');
  expect(edit(args, 3).code).toBe('invalidConfig');
  await expect(fs.stat(config)).rejects.toMatchObject({ code: 'ENOENT' });
  config = root;
  expect(edit(args, 3).code).toBe('invalidConfig');
});

it('checks real judge isolation before authorizing up to twenty offline calls', async () => {
  const { parsePlan, loadSuites } = await import('@lesliechan721/agent-skill-eval');
  const suite = path.join(root, 's.json');
  const write = (file: string, data: unknown) => fs.writeFile(path.join(root, file), JSON.stringify(data));
  const plan = parsePlan({
    schemaVersion: 'aw.eval-plan.v1',
    suite,
    trials: 1,
    variants: [{ id: 'base', subject: { kind: 'none' } }],
    targets: [{ id: 't', materializationPlatform: 'generic', agent: { driver: 'pi' } }],
    grader: { defaultJudge: { driver: 'codex', model: 'm' } },
  });
  await write('plan.snapshot.json', plan);
  const update = async (n: number, shortCircuit: boolean) => {
    const checks = Array.from({ length: n }, (_, i) => ({
      id: 'j' + i,
      kind: 'judge-rubric',
      criterion: 'ok',
      evidence: ['final-output'],
    }));
    await write('s.json', {
      schemaVersion: 'aw.eval-suite.v1',
      suite: { id: 's', defaults: { shortCircuitOnRequiredMechanicalFailure: shortCircuit } },
      cases: [
        { id: 'c', prompt: 'go', checks: [{ id: 'clean', kind: 'tool-trace', maxCalls: 0 }, ...checks] },
      ],
    });
  };
  await update(20, true);
  const suites = await loadSuites([suite]);
  await write('suites.snapshot.json', suites);
  const { caseKey, caseExecutionDigest } = suites[0].cases[0];
  const ref = {
    caseKey,
    cellId: plan.cells[0].id,
    attempt: 1,
    trialPath: 'trial',
    subject: { materializationDigest: 'd' },
  };
  await write('trials.json', [ref]);
  await fs.mkdir(path.join(root, 'trial'));
  await write('trial/trial-meta.json', {
    ...ref,
    caseExecutionDigest,
    subjectMaterializationDigest: 'd',
    status: 'completed',
  });
  const argv = ['regrade', root, '--dry-run'];
  const safe = cli(argv);
  expect(safe).toMatchObject({
    autoAuthorizeLimit: 20,
    completedFrozenTrials: 1,
    runDir: root,
    estimatedCalls: { maxJudgeCalls: 20, hasShortCircuitableRubrics: true },
    canAutoAuthorizeForExplicitUserRequest: true,
    blockingReasons: [],
  });
  expect(safe.humanSummary).toBe(cli(argv, 0, false));
  expect(safe.humanSummary).toMatch(/不重跑被测模型/);
  expect(safe.humanSummary).toMatch(/最多重新评分 20 次/);
  expect(safe.humanSummary).toContain('自动跳过');
  expect(safe.humanSummary).not.toMatch(/跳过\s*\d+|aw\.eval|\[\]|maxJudgeCalls/);
  await update(21, false);
  const over = cli([...argv, '--suite', suite]);
  expect(over).toMatchObject({
    estimatedCalls: { maxJudgeCalls: 21, hasShortCircuitableRubrics: false },
    canAutoAuthorizeForExplicitUserRequest: false,
    blockingReasons: ['invocationLimitExceeded'],
  });
  expect(over.humanSummary).not.toContain('自动跳过');
  expect(over.humanSummary).toMatch(/最多重新评分 21 次/);
  for (const option of ['--allow-partial', '--allow-unrestricted-judge'])
    expect(cli([...argv, option]).canAutoAuthorizeForExplicitUserRequest).toBe(false);
  await fs.mkdir(path.join(root, '.claude'));
  await write('.claude/settings.json', { apiKeyHelper: 'echo disabled' });
  const shared = [...argv, '--judge', 'claude:m'];
  const unsafe = cli(shared);
  expect(unsafe.canAutoAuthorizeForExplicitUserRequest).toBe(false);
  expect(unsafe.blockingReasons).toContain('hostSharedIsolation');
  expect(unsafe.warnings).toContainEqual(
    expect.objectContaining({ code: 'hostSharedIsolation', scope: 'judge', severity: 'warn' }),
  );
  expect(unsafe.judges[0].blocked).toBe(false);
  expect(unsafe.humanSummary).toMatch(/共享/);
  expect(unsafe.humanSummary).not.toContain('hostSharedIsolation');
  expect(cli([...shared, '--strict-isolation']).humanSummary).toContain('阻断');
  expect(cli([...shared, '--strict-isolation']).judges[0].blocked).toBe(true);
  await write('plan.snapshot.json', { ...plan, targets: [{ ...plan.targets[0], isolation: 'strict' }] });
  expect(cli(shared).warnings[0]).toMatchObject({ code: 'hostSharedIsolation', severity: 'blocking' });
  await expect(fs.stat(path.join(root, 'grades'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('prints exactly the run decision card and discloses the effective tier, costs and risks', async () => {
  edit(target('quick', 'fast'));
  const suite = {
    schemaVersion: 'aw.eval-suite.v1',
    suite: { id: 's', title: 'Demo', targetSkill: 'demo', targetTier: 'strong' },
    cases: [{ id: 'c', prompt: 'go', checks: [{ id: 'clean', kind: 'tool-trace', maxCalls: 0 }] }],
  };
  await fs.writeFile(path.join(root, 'suite.json'), JSON.stringify(suite));
  const plan = {
    schemaVersion: 'aw.eval-plan.v1',
    suite: 'suite.json',
    variants: [{ id: 'v', label: 'Base', subject: { kind: 'none' } }],
  };
  const write = (trials: number) =>
    fs.writeFile(path.join(root, 'plan.json'), JSON.stringify({ ...plan, trials }));
  await write(10);
  const argv = ['run', '--plan', 'plan.json', '--tier', 'fast', '--config', config, '--dry-run'];
  const report = cli(argv);
  expect(report).toMatchObject({
    targetResolutionSource: 'cli-tier',
    resolvedTargetTier: 'fast',
    autoAuthorizeLimit: 10,
    canAutoAuthorizeForExplicitUserRequest: true,
    warnings: [{ code: 'targetTierMismatch' }],
    suites: [{ ...suite.suite, path: path.join(root, 'suite.json') }],
    variants: [{ id: 'v', label: 'Base' }],
  });
  expect(report).not.toHaveProperty('outputDir');
  expect(report).not.toHaveProperty('completedFrozenTrials');
  expect(report.humanSummary).toBe(cli(argv, 0, false));
  expect(report.humanSummary.split('\n').length).toBeGreaterThanOrEqual(3);
  expect(report.humanSummary.split('\n').length).toBeLessThanOrEqual(4);
  expect(report.humanSummary).not.toMatch(
    /aw\.eval|\[\]|targetTier|blockingReasons|estimatedCalls|sideEffects|输出到/,
  );
  expect(report.humanSummary).toMatch(/fast.*quick/);
  expect(report.humanSummary).toContain('strong');
  expect(report.humanSummary).toContain('10 次被测');
  await write(11);
  const out = path.join(root, 'results');
  const over = cli([...argv, '--out', out]);
  expect(over).toMatchObject({ outputDir: out, blockingReasons: ['invocationLimitExceeded'] });
  expect(over.humanSummary).toContain(out);
  expect(over.humanSummary).toContain('需要确认');
  await expect(fs.stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
  for (const flags of [
    ['--target', 'quick'],
    ['--tier', 'strong'],
  ])
    expect(cli([...argv, ...flags], 2).code).toBe('invalidArguments');
});

it('distinguishes bad edit arguments from corruption and gives secrets priority', async () => {
  edit(target('ok', 'fast'));
  const saved = await fs.readFile(config);
  for (const args of [
    ['set-target', 't', '--agent', 'pi:m', '--platform', 'unknown'],
    target('t', 'unknown'),
    [...target('t', 'fast'), '--tier', 'fast'],
    target('bad/name', 'fast'),
    [...target('t', 'fast'), '--label', ''],
    ['set-judge', 'bad:name', '--agent', 'pi:m'],
    ['set-default-judge', 'acp/custom:m'],
  ]) {
    expect(edit(args, 2)).toMatchObject({ code: 'invalidArguments', message: expect.stringMatching(/Invalid .+/) });
  }
  expect(edit([...target('bad/name', 'fast'), '--label', 'password=canary'], 3).code)
    .toBe('sensitiveConfigRejected');
  expect(await fs.readFile(config)).toEqual(saved);
});

it('rejects case collisions both on edit and when loading an existing preset file', async () => {
  edit(target('fast', 'fast'));
  edit(target('fast', 'standard'));
  const saved = edit(['show']).config;
  expect(saved.targets.fast.tiers).toEqual(['standard']);
  expect(edit(target('Fast', 'fast'), 2).code).toBe('invalidArguments');
  expect(edit(['show']).config).toEqual(saved);
  saved.targets.Fast = saved.targets.fast;
  await fs.writeFile(config, JSON.stringify(saved));
  expect(edit(['show'], 3).code).toBe('invalidConfig');
});

it('preserves malformed UTF-8 even when replacement would produce a valid label', async () => {
  await fs.mkdir(path.dirname(config));
  const bytes = Buffer.from('{"schemaVersion":"aw.eval-config.v1","judges":{"old":{"driver":"pi","model":"m","label":"\xff"}}}', 'latin1');
  await fs.writeFile(config, bytes);
  expect(edit(target('new', 'fast'), 3).code).toBe('invalidConfig');
  expect(await fs.readFile(config)).toEqual(bytes);
});

it('supports -h help, classifies unknown options as invalidArguments, and lists valid platforms on error', () => {
  const help = cli(['config', '-h'], 0, true);
  expect(Array.isArray(help.commands)).toBe(true);
  const command = (prefix: string) =>
    help.commands.find((line: string) => line === prefix || line.startsWith(prefix + ' '));
  expect(command('version')).toContain('--json');
  expect(command('cases validate')).toEqual(expect.stringMatching(/--suite.*--json/));
  expect(command('drivers inspect')).toEqual(
    expect.stringMatching(/--agent.*--acp-command.*--models.*--config.*--no-config.*--json/),
  );
  expect(command('doctor')).toEqual(
    expect.stringMatching(/--agent.*--acp-command.*--models.*--config.*--no-config.*--json/),
  );
  expect(command('config show')).toEqual(expect.stringMatching(/--config.*--no-config.*--json/));
  expect(command('run')).toEqual(expect.stringMatching(/--user-simulator.*--allow-partial.*--allow-unrestricted-judge/));
  expect(command('regrade')).toEqual(expect.stringMatching(/--allow-partial.*--allow-unrestricted-judge/));
  expect(command('compare')).toEqual(expect.stringMatching(/--no-reveal.*--dry-run.*--json/));
  expect(command('report')).toEqual(expect.stringMatching(/--compare ID.*--no-reveal.*--json/));
  expect(cli(['config', '--unknown-flag'], 2, true)).toMatchObject({
    code: 'invalidArguments',
    message: expect.stringContaining('--unknown-flag'),
  });
  expect(edit(['set-target', 't', '--agent', 'acp/agy:m', '--platform', 'agy'], 2)).toMatchObject({
    code: 'invalidArguments',
    message: expect.stringMatching(/antigravity.*generic/u),
  });
});
