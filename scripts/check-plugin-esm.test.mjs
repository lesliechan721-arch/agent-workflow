import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-plugin-esm.mjs', import.meta.url));
const repoRoot = path.resolve(path.dirname(script), '..');

function checkFixture(t, files, ...args) {
  const root = mkdtempSync(path.join(tmpdir(), 'aw-plugin-esm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const result = spawnSync(process.execPath, [script, '--root', root, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  return { ...result, root };
}

test('checks static ESM through cyclic barrels and supports default, named, namespace and destructured exports', (t) => {
  const result = checkFixture(t, {
    'catalog/demo/consumer.mjs': [
      "import { writeFileSync } from 'node:fs';",
      "import value, { fn, NamedClass, alias, localAlias, rest, nested, mutable, message, ns, b } from './barrel.mjs';",
      "export { b as renamed } from './barrel.mjs';",
      "writeFileSync(new URL('./executed', import.meta.url), 'do not execute');",
    ].join('\n'),
    'catalog/demo/barrel.mjs': [
      "export * from './second.mjs';",
      "export * from './values.mjs';",
      "export { default } from './values.mjs';",
      "export * as ns from './values.mjs';",
    ].join('\n'),
    'catalog/demo/second.mjs': "export * from './barrel.mjs'; export const b = 2;",
    'catalog/demo/values.mjs': [
      'export default 1;',
      'export function fn() {}',
      'export class NamedClass {}',
      'export const { a: [nested], ...rest } = { a: [1] };',
      'export let mutable = 1;',
      'export var message = "hello";',
      'export { mutable as alias };',
      'const local = 2; export { local as localAlias };',
    ].join('\n'),
    'catalog/demo/node_modules/ignored.mjs': 'export const = ;',
    'catalog/demo/.git/ignored.mjs': 'export const = ;',
  }, '--plugins-dir', 'catalog');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(result.root, 'catalog/demo/executed')), false);
});

test('allows names from an opaque export star reached through a barrel', (t) => {
  const result = checkFixture(t, {
    'plugins/demo/entry.mjs': "import { join } from './barrel.mjs';",
    'plugins/demo/barrel.mjs': "export * from './path.mjs';",
    'plugins/demo/path.mjs': "export * from 'node:path';",
  });
  assert.equal(result.status, 0, result.stderr);
});

test('rejects conflicting namespace exports from separate barrels despite an opaque star', (t) => {
  const result = checkFixture(t, {
    'plugins/demo/entry.mjs': "import { ns } from './barrel.mjs';",
    'plugins/demo/barrel.mjs': "export * from './first.mjs'; export * from './second.mjs'; export * from 'node:path';",
    'plugins/demo/first.mjs': "export * as ns from 'node:fs';",
    'plugins/demo/second.mjs': "export * as ns from 'node:fs';",
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /plugins\/demo\/entry\.mjs:1: No unambiguous export "ns" in plugins\/demo\/barrel\.mjs/);
});

test('reports an ordinary missing relative module', (t) => {
  const result = checkFixture(t, {
    'plugins/demo/entry.mjs': "\nimport './missing.mjs';",
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /plugins\/demo\/entry\.mjs:2: Missing relative module plugins\/demo\/missing\.mjs/);
});

test('missing named imports and re-exports report the source line and sorted alternatives', (t) => {
  const result = checkFixture(t, {
    'plugins/demo/consumer.mjs': [
      '// First line',
      "import { finalChunks as chunks } from './barrel.mjs';",
      "export { absent } from './barrel.mjs';",
      "import defaultValue from './barrel.mjs';",
    ].join('\n'),
    'plugins/demo/barrel.mjs': "export * from './values.mjs'; export const a = 1;",
    'plugins/demo/values.mjs': 'export default 2; export const z = 3;',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /plugins\/demo\/consumer\.mjs:2:.*finalChunks.*plugins\/demo\/barrel\.mjs.*Available exports: a, z/);
  assert.match(result.stderr, /plugins\/demo\/consumer\.mjs:3:.*absent.*plugins\/demo\/barrel\.mjs.*Available exports: a, z/);
  assert.match(result.stderr, /plugins\/demo\/consumer\.mjs:4:.*default.*plugins\/demo\/barrel\.mjs.*Available exports: a, z/);
});

test('blocks syntax errors without executing plugin files', (t) => {
  const result = checkFixture(t, {
    'plugins/demo/entry.mjs': "throw new Error('do not execute');\nexport const = ;",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /plugins\/demo\/entry\.mjs:2: SyntaxError:/);
  assert.doesNotMatch(result.stderr, /do not execute/);
});

for (const [description, content, message] of [
  ['undefined local export', 'const local = 1;\nexport { missingLocal };', /Export 'missingLocal' is not defined/],
  ['TypeScript annotation', 'export const x: number = 1;', /SyntaxError/],
  ['TypeScript import', "import type { a } from './b.mjs';", /SyntaxError/],
  ['TypeScript export', 'export type Model = number;', /SyntaxError/],
  ['duplicate export', 'export const x = 1;\nexport { x };', /Duplicate export of 'x'/],
  ['duplicate exported declaration', 'export const x = 1;\nexport const x = 2;', /Identifier 'x' has already been declared/],
]) {
  test(`rejects ${description} in .mjs`, (t) => {
    const result = checkFixture(t, {
      'plugins/demo/entry.mjs': content,
      'plugins/demo/b.mjs': 'export const a = 1;',
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /plugins\/demo\/entry\.mjs:[12]:/);
    assert.match(result.stderr, message);
  });
}

test('reports a missing named export in a relative .js target under type module', (t) => {
  const result = checkFixture(t, {
    'plugins/demo/package.json': '{"type":"module"}',
    'plugins/demo/nested/entry.mjs': "// First line\nimport { missing } from './target.js';",
    'plugins/demo/nested/target.js': "export * from './values.js'; export const z = 1;",
    'plugins/demo/nested/values.js': 'export const alpha = 1;',
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /plugins\/demo\/nested\/entry\.mjs:2: No unambiguous export "missing" in plugins\/demo\/nested\/target\.js\. Available exports: alpha, z/);
});

test('syntax-checks reachable ESM .js targets', (t) => {
  const result = checkFixture(t, {
    'package.json': '\uFEFF{"type":"module"}',
    'plugins/demo/entry.mjs': "import './target.js';",
    'plugins/demo/target.js': 'export { missingLocal };',
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /plugins\/demo\/target\.js:1: SyntaxError: Export 'missingLocal' is not defined/);
});

test('skips CommonJS .js and .cjs targets', (t) => {
  const result = checkFixture(t, {
    'plugins/plain/entry.mjs': "import { named } from './target.js';",
    'plugins/plain/target.js': 'module.exports = { named: 1 };',
    'plugins/typed/package.json': '{"type":"module"}',
    'plugins/typed/entry.mjs': [
      "import { named } from './nested/target.js';",
      "import { named as other } from './target.cjs';",
    ].join('\n'),
    'plugins/typed/nested/package.json': '{}',
    'plugins/typed/nested/target.js': 'module.exports = { named: 1 };',
    'plugins/typed/target.cjs': 'module.exports = { named: 1 };',
  });
  assert.equal(result.status, 0, result.stderr);
});

test('only exempts missing readers at manifest-declared AW injection locations', (t) => {
  const files = {
    'plugins/demo/.agents-plugin/plugin.json': '\uFEFF' + JSON.stringify({
      nativeTools: { reader: './commands/runtime/native-tool-reader.mjs' },
      command: { sourceDir: './commands', runtimeConfig: { keys: ['example'] } },
      artifacts: { sourceDirs: ['./skills/example'] },
    }),
    'plugins/demo/commands/entry.mjs': [
      "import { resolveNativeTool } from './runtime/native-tool-reader.mjs';",
      "import { readCommandRuntimeConfig } from './.aw/command-runtime-config.mjs';",
    ].join('\n'),
    'plugins/demo/skills/example/scripts/entry.mjs': "import { readRuntimeConfig } from './aw-runtime-config.mjs';",
  };
  const valid = checkFixture(t, files);
  assert.equal(valid.status, 0, valid.stderr);

  const invalid = checkFixture(t, {
    ...files,
    'plugins/demo/scripts/entry.mjs': "import { readCommandRuntimeConfig } from './.aw/command-runtime-config.mjs';",
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /plugins\/demo\/scripts\/entry\.mjs:1:.*missing.*scripts\/\.aw\/command-runtime-config\.mjs/i);
});

test('rejects blank, missing, or non-directory --root and --plugins-dir with exit 2 and supports --help', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'aw-plugin-esm-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const regularFile = path.join(root, 'file.txt');
  writeFileSync(regularFile, 'not a dir\n');

  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: node scripts\/check-plugin-esm\.mjs/u);

  for (const args of [
    ['--root', ''],
    ['--root', '   '],
    ['--root', path.join(root, 'missing-dir')],
    ['--root', regularFile],
    ['--root', root, '--plugins-dir', ''],
    ['--root', root, '--plugins-dir', '   '],
    ['--root', root, '--plugins-dir', 'missing-plugins'],
    ['--root', root, '--plugins-dir', 'file.txt'],
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 2, `args=${JSON.stringify(args)} stdout=${result.stdout} stderr=${result.stderr}`);
    assert.match(result.stderr, /Invalid --(?:root|plugins-dir)/u);
  }
});

test('passes on the real repository plugins directory', () => {
  const result = spawnSync(process.execPath, [script, '--root', repoRoot], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /^Checked [1-9]\d* plugin \.mjs files\.$/m);
});
