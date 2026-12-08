import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

function fixture(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'aw-plugin-install-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'scripts/dev/install-plugin-deps.mjs');
  mkdirSync(path.dirname(script), { recursive: true });
  copyFileSync(new URL('./install-plugin-deps.mjs', import.meta.url), script);
  const runner = path.join(root, 'fake-pnpm.mjs');
  writeFileSync(runner, 'console.log(JSON.stringify([process.cwd(), ...process.argv.slice(2)]));\n');
  return {
    root,
    plugin(name, packageRoot, lockfile = true) {
      const directory = path.join(root, 'plugins', name);
      const manifestDir = path.join(directory, '.agents-plugin');
      mkdirSync(manifestDir, { recursive: true });
      writeFileSync(path.join(manifestDir, 'plugin.json'), JSON.stringify({
        scripts: { node: { packageRoot } },
      }));
      const packageDir = path.resolve(directory, packageRoot);
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(path.join(packageDir, 'package.json'), '{}');
      if (lockfile) writeFileSync(path.join(packageDir, 'pnpm-lock.yaml'), '');
      return packageDir;
    },
    install(...args) {
      return spawnSync(process.execPath, [script, ...args], {
        encoding: 'utf8',
        env: { ...process.env, npm_execpath: runner, npm_config_user_agent: 'pnpm/10' },
      });
    },
  };
}

test('installs declared package roots with frozen locks and forwards offline flags', (t) => {
  const f = fixture(t);
  const tooling = f.plugin('first', './tooling');
  const scripts = f.plugin('second', './scripts');
  f.plugin('node_modules/ignored', './scripts', false);
  f.plugin('.git/ignored', './scripts', false);
  writeFileSync(path.join(f.root, 'plugins/first/package.json'), '{}');

  const result = f.install('--', '--offline');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n').map((line) => JSON.parse(line)), [
    [tooling, 'install', '--ignore-workspace', '--frozen-lockfile', '--offline'],
    [scripts, 'install', '--ignore-workspace', '--frozen-lockfile', '--offline'],
  ]);
});

test('a missing lockfile blocks every install before the runner starts', (t) => {
  const f = fixture(t);
  f.plugin('first', './scripts');
  const unlocked = f.plugin('second', './tooling', false);

  const result = f.install('--offline');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /pnpm-lock\.yaml/);
  assert.ok(result.stderr.includes(unlocked));
  assert.equal(result.stdout, '');
});

test('dry run prints the plan without starting pnpm and unknown arguments fail', (t) => {
  const f = fixture(t);
  const scripts = f.plugin('example', './scripts');
  const plan = f.install('--dry-run', '--prefer-offline');
  assert.equal(plan.status, 0, plan.stderr);
  assert.ok(plan.stdout.includes(scripts));
  assert.match(plan.stdout, /pnpm install --ignore-workspace --frozen-lockfile --prefer-offline/);
  assert.notEqual(f.install('--dir', '..').status, 0);
});

test('package roots cannot escape their plugin by path or symlink', (t) => {
  const f = fixture(t);
  const outside = f.plugin('example', '../../outside');
  const escaped = f.install('--offline');
  assert.notEqual(escaped.status, 0);
  assert.match(escaped.stderr, /escapes.*plugin/);
  assert.equal(escaped.stdout, '');

  const directory = path.join(f.root, 'plugins/example');
  writeFileSync(path.join(directory, '.agents-plugin/plugin.json'), JSON.stringify({
    scripts: { node: { packageRoot: './linked' } },
  }));
  symlinkSync(outside, path.join(directory, 'linked'), 'junction');
  const linked = f.install('--offline');
  assert.notEqual(linked.status, 0);
  assert.match(linked.stderr, /escapes.*plugin/);
  assert.equal(linked.stdout, '');
});
