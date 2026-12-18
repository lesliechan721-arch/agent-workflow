import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-plugin-skills.mjs', import.meta.url));

function run(...args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

test('help and argument errors work without a build', () => {
  const help = run('--', '--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: pnpm plugin:check-skills/);
  for (const args of [[], ['--plugin', '../outside'], ['--plugin', '..\\outside'], ['--unknown'],
    ['--plugin', 'one', '--all'], ['--plugin'], ['--all', '--platform', 'unknown'],
    ['--all', '--scope', 'other'], ['--plugin', 'one,']]) {
    const result = run(...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /Usage:/);
  }
});

function fixture(t, modes = {}, closure = 'export function validateRuntimeSkillClosure() {}') {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'aw-check-fixture-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = path.join(root, 'fake cli.mjs');
  const modulePath = path.join(root, 'src/utils/runtime-skill-closure.js');
  if (closure !== null) {
    mkdirSync(path.dirname(modulePath), { recursive: true });
    writeFileSync(modulePath, closure);
  }
  const log = path.join(root, 'calls.jsonl');
  writeFileSync(cli, `
    import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
    const value = flag => args[args.indexOf(flag) + 1];
    const mode = ${JSON.stringify(modes)}[value('--platform')];
    const names = args.flatMap((arg, i) => arg === '--skill' ? [args[i + 1]] : []);
    const skills = (names.length ? names : ['demo']).map(skill => {
      const finalPath = path.join(value('--out'), 'skills', skill);
      mkdirSync(finalPath, { recursive: true });
      const body = mode === 'broken' ? '\`references/missing.md\`' : 'Run the checks.';
      writeFileSync(path.join(finalPath, 'SKILL.md'), [
        '---', 'name: ' + skill, 'description: Validate a local fixture.', '---', body,
      ].join('\\n'));
      if (mode === 'oversized') writeFileSync(path.join(finalPath, 'SKILL.md'), 'x'.repeat(1024 * 1024));
      return { skill, finalPath, state: 'ready', digest: 'sha256:abc' };
    });
    const result = { status: 'success', data: { skills } };
    if (mode === 'empty') result.data.skills = [];
    if (mode === 'blocked') result.status = 'blocked';
    if (mode === 'exit') process.exitCode = 4;
    if (mode === 'missing') skills[0].finalPath += '-absent';
    if (mode === 'unready') {
      skills[0].state = 'blocked';
      skills[0].diagnostics = [{ message: 'fixture diagnostic' }];
    }
    console.log(mode === 'invalid' ? 'not JSON' : JSON.stringify(result));
  `);
  return {
    root, cli, modulePath,
    calls: () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
  };
}

test('matrix forwards prepare arguments, reports each skill and cleans every output', t => {
  const { cli, calls } = fixture(t);
  const result = run('--', '--cli', cli, '--plugin', 'decision-kit,dev-workflow', '--plugin', 'decision-kit',
    '--skill', 'demo', '--skill', 'second', '--scope', 'project', '--config', 'my config.json', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.trim(), 'expected JSON report');
  const report = JSON.parse(result.stdout);
  const requests = calls();
  assert.equal(requests.length, 6);
  assert.equal(report.results.length, 12);
  assert.deepEqual(report.errors, []);
  const outputs = new Set();
  for (const plugin of ['decision-kit', 'dev-workflow']) {
    for (const platform of ['antigravity', 'codex', 'generic']) {
      const args = requests.find(a => path.basename(a[3]) === plugin && a[a.indexOf('--platform') + 1] === platform);
      assert.deepEqual(args.slice(0, 3), ['dev', 'review', 'prepare']);
      assert.ok(args.includes('--json'));
      assert.equal(args[args.indexOf('--scope') + 1], 'project');
      assert.equal(args[args.indexOf('--config') + 1], 'my config.json');
      const out = args[args.indexOf('--out') + 1];
      outputs.add(out);
      assert.equal(existsSync(out), false);
      const rows = report.results.filter(row => row.plugin === plugin && row.platform === platform);
      assert.deepEqual(rows.map(row => row.skill), ['demo', 'second']);
      for (const row of rows) {
        assert.equal(row.state, 'ready');
        assert.equal(row.digest, 'sha256:abc');
        assert.equal(row.errors, 0);
      }
    }
  }
  assert.equal(outputs.size, 6);
});

test('a real missing reference fails with the skill, line and action and still cleans up', t => {
  const { cli, calls } = fixture(t, { codex: 'broken' });
  const result = run('--cli', cli, '--plugin', 'decision-kit', '--platform', 'codex');
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /decision-kit \/ codex \/ demo \/ SKILL.md:5 \[missing-reference\].*references\/missing.md.*修正引用/);
  const [args] = calls();
  assert.equal(existsSync(args[args.indexOf('--out') + 1]), false);
});

test('prepare failures retain diagnostics and allow later platforms to run', t => {
  const { cli } = fixture(t, { codex: 'blocked', generic: 'empty', claude: 'unready',
    pi: 'exit', copilot: 'missing', grok: 'invalid' });
  const result = run('--cli', cli, '--plugin', 'decision-kit', '--json',
    '--platform', 'codex,generic,claude,pi', '--platform', 'copilot,grok,antigravity');
  assert.equal(result.status, 1);
  assert.ok(result.stdout.trim(), result.stderr);
  const { results, errors } = JSON.parse(result.stdout);
  assert.deepEqual(errors.map(e => [e.platform, e.rule]), [
    ['codex', 'prepare-status'], ['generic', 'empty-skills'], ['claude', 'skill-state'],
    ['pi', 'prepare-exit'], ['copilot', 'final-path'], ['grok', 'prepare-json'],
  ]);
  assert.ok(errors.every(e => e.plugin === 'decision-kit' && e.skill && e.message && e.action));
  assert.equal(errors[2].skill, 'demo');
  assert.match(errors[2].message, /fixture diagnostic/);
  assert.equal(results.find(row => row.platform === 'codex')?.state, 'failed');
  assert.ok(results.some(row => row.platform === 'antigravity' && row.errors === 0));
});

test('missing CLI reports the build command before starting prepare', t => {
  const { root } = fixture(t);
  const result = run('--cli', path.join(root, 'absent.mjs'), '--all');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /pnpm build:ensure/);
});

test('--keep-temp exposes retained outputs with default scope and platform selection', t => {
  const { cli, calls } = fixture(t);
  const result = run('--cli', cli, '--plugin', 'decision-kit', '--keep-temp');
  assert.equal(result.status, 0, result.stderr);
  const requests = calls();
  const out = requests[0][requests[0].indexOf('--out') + 1];
  const temp = path.dirname(out);
  assert.equal(path.dirname(temp), realpathSync(tmpdir()));
  assert.match(path.basename(temp), /^aw-skills-/);
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.ok(result.stdout.includes(temp), result.stdout);
  assert.deepEqual(requests.map(args => args[args.indexOf('--platform') + 1]), ['antigravity', 'codex', 'generic']);
  assert.ok(requests.every(args => args[args.indexOf('--scope') + 1] === 'user'));
  assert.ok(existsSync(path.join(out, 'skills/demo/SKILL.md')));
});

test('--all selects static and dynamic host plugins only', async t => {
  const { parseArgs, runCheckPluginSkills } = await import('./check-plugin-skills.mjs');
  const { root, cli, calls } = fixture(t);
  for (const [name, manifest] of Object.entries({
    command: { kind: 'command' }, empty: { kind: 'host' },
    dynamic: { artifacts: { configKeys: [] } }, example: { skills: './skills' },
  })) {
    const dir = path.join(root, name, '.agents-plugin');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest));
  }
  const report = await runCheckPluginSkills(parseArgs(['--all', '--cli', cli, '--platform', 'codex']), root);
  assert.deepEqual(report.results.map(row => row.plugin), ['dynamic', 'example']);
  assert.deepEqual(calls().map(args => args[3]), [path.join(root, 'dynamic'), path.join(root, 'example')]);

  const brokenManifest = path.join(root, 'broken', '.agents-plugin', 'plugin.json');
  mkdirSync(path.dirname(brokenManifest), { recursive: true });
  writeFileSync(brokenManifest, '{invalid json');
  await assert.rejects(
    () => runCheckPluginSkills(parseArgs(['--all', '--cli', cli, '--platform', 'codex']), root),
    (error) => error instanceof SyntaxError && error.path === brokenManifest,
  );
});

test('an incomplete scan identifies the oversized file even without an error diagnostic', t => {
  const { cli } = fixture(t, { codex: 'oversized' });
  const result = run('--cli', cli, '--plugin', 'decision-kit', '--platform', 'codex');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SKILL.md:1 \[incomplete-scan\].*file-size-limit/);
});

test('missing or unusable closure modules fail before prepare', t => {
  for (const closure of [null, 'export const unrelated = true;', 'throw new Error("load failed");']) {
    const { cli, root, modulePath } = fixture(t, {}, closure);
    const result = run('--cli', cli, '--plugin', 'decision-kit', '--platform', 'codex', '--json');
    assert.equal(result.status, 1, result.stdout);
    const { errors, results } = JSON.parse(result.stdout);
    assert.deepEqual(results, []);
    assert.equal(errors[0].path, modulePath);
    assert.equal(errors[0].rule, closure === null ? 'missing-closure-module' : 'invalid-closure-module');
    assert.match(errors[0].action, /pnpm build:ensure/);
    assert.equal(existsSync(path.join(root, 'calls.jsonl')), false);
  }
});

test('source closure failure is reported once while all platforms still run', t => {
  const { cli, calls } = fixture(t, {}, `
    export async function validateRuntimeSkillClosure() { throw new Error('Missing references/missing.md'); }
  `);
  const result = run('--cli', cli, '--plugin', 'decision-kit', '--skill', 'decision-grill', '--json');
  assert.equal(result.status, 1, result.stdout);
  const { errors, results } = JSON.parse(result.stdout);
  assert.equal(errors.length, 1);
  const context = { plugin: 'decision-kit', platform: 'source', skill: 'decision-grill' };
  assert.deepEqual(results.filter(row => row.platform === 'source'), [{ ...context, state: 'failed', errors: 1 }]);
  assert.deepEqual(errors[0], {
    ...context, path: fileURLToPath(new URL('../../plugins/decision-kit/skills/decision-grill/SKILL.md', import.meta.url)),
    rule: 'source-skill-closure', message: 'Missing references/missing.md',
    action: 'Fix the Skill-local reference or declare generated runtime files in .agents-plugin/plugin.json, then re-run pnpm plugin:check-skills.',
  });
  assert.equal(calls().length, 3);
});

function sourceFixture(t, closure, buildConfig) {
  const { root, cli } = fixture(t, {}, closure);
  const plugin = path.join(root, 'example');
  const manifest = path.join(plugin, '.agents-plugin/plugin.json');
  mkdirSync(path.dirname(manifest), { recursive: true });
  writeFileSync(manifest, JSON.stringify({ skills: './skills', buildConfig }));
  const skill = path.join(plugin, 'skills/demo');
  mkdirSync(skill, { recursive: true });
  writeFileSync(path.join(skill, 'SKILL.md'), 'See [design](references/eval-design.md).');
  return { plugin, manifest, skill, async check() {
    const { parseArgs, runCheckPluginSkills } = await import('./check-plugin-skills.mjs');
    return runCheckPluginSkills(parseArgs(['--plugin', 'example', '--cli', cli, '--platform', 'codex']), root);
  } };
}

test('source validator receives both kinds of runtime targets grouped by skill', async t => {
  const { plugin, check } = sourceFixture(t, `
    import { appendFileSync } from 'node:fs';
    import path from 'node:path';
    export function validateRuntimeSkillClosure(dir, { declaredGeneratedFiles }) {
      appendFileSync(path.join(dir, '../../targets'), JSON.stringify([path.basename(dir),
        declaredGeneratedFiles instanceof Set ? [...declaredGeneratedFiles].sort() : null]) + '\\n');
    }
  `, {
    skillRuntimeFiles: [{ skill: 'demo', target: 'scripts/run.mjs' }, { skill: 'alpha', target: 'scripts/alpha.mjs' }],
    generatedSkillRuntimeFiles: [{ skill: 'demo', target: 'references/generated.md' }],
  });
  mkdirSync(path.join(plugin, 'skills/alpha'));
  assert.deepEqual((await check()).errors, []);
  assert.deepEqual(readFileSync(path.join(plugin, 'targets'), 'utf8').trim().split('\n').map(line => JSON.parse(line)), [
    ['alpha', ['scripts/alpha.mjs']], ['demo', ['references/generated.md', 'scripts/run.mjs']],
  ]);
});

const builtClosure = new URL('../../packages/cli/dist/src/utils/runtime-skill-closure.js', import.meta.url);
test('real source closure distinguishes inline eval documentation from runtime links', {
  skip: !existsSync(builtClosure),
}, async t => {
  const { skill, check } = sourceFixture(t, `export { validateRuntimeSkillClosure } from '${builtClosure.href}';`);
  mkdirSync(path.join(skill, 'evals'));
  writeFileSync(path.join(skill, 'evals/README.md'), 'Run `scripts/count.mjs`.');
  mkdirSync(path.join(skill, 'references'));
  const design = path.join(skill, 'references/eval-design.md');
  writeFileSync(design, 'See `evals/README.md`.');
  assert.deepEqual((await check()).errors, []);
  writeFileSync(design, '[evals](evals/README.md)');
  const { errors } = await check();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].rule, 'source-skill-closure');
  assert.match(errors[0].message, /evals\/README\.md/);
});

test('source checks reject escaping paths and linked roots or skill directories', async t => {
  const { plugin, manifest, skill, check } = sourceFixture(t);
  symlinkSync(skill, path.join(plugin, 'skills/link'), 'junction');
  symlinkSync(path.dirname(skill), path.join(plugin, 'linked'), 'junction');
  for (const skills of ['./skills', '../outside', './linked', './linked/demo']) {
    writeFileSync(manifest, JSON.stringify({ skills }));
    const { errors } = await check();
    assert.equal(errors.length, 1, skills);
    assert.equal(errors[0].platform, 'source');
    assert.equal(errors[0].rule, 'source-skill-path');
  }
});
