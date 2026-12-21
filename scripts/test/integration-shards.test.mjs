import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { partitionByDuration } from '../../packages/cli/scripts/integration-sequencer.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

// Test Value Gate: slow files must not collect on one runner, and timing data
// must never become an allowlist that silently drops new or renamed tests.
test('duration placement balances heavy files and preserves every discovered specification', () => {
  const root = path.resolve('integration-fixture');
  const names = ['heavy.test.ts', 'medium.test.ts', 'small.test.ts', 'new.test.tsx'];
  const files = names.map((name) => ({ moduleId: path.join(root, name) }));
  const seconds = { 'heavy.test.ts': 100, 'medium.test.ts': 60, 'small.test.ts': 40, 'deleted.test.ts': 1 };
  const shards = partitionByDuration(files, 2, root, seconds);
  assert.equal(shards.flat().length, files.length);
  assert.deepEqual(new Set(shards.flat()), new Set(files));
  assert.notEqual(shards.findIndex((s) => s.includes(files[0])), shards.findIndex((s) => s.includes(files[1])));
  assert.deepEqual(partitionByDuration([...files].reverse(), 2, root, seconds), shards);
  const measured = partitionByDuration(files.slice(0, 3), 2, root, seconds);
  assert.deepEqual(measured.map((s) => s.reduce((total, spec) => total + seconds[path.basename(spec.moduleId)], 0)), [100, 100]);
  assert.equal(partitionByDuration(files, 7, root, {}).flat().length, files.length);
});

test('initial seconds reserve capacity for serial work without changing the input', () => {
  const root = path.resolve('integration-fixture');
  const files = ['a', 'b', 'c', 'd'].map((name) => ({ moduleId: path.join(root, name) }));
  const seconds = { a: 2, b: 2, c: 2, d: 2 };
  const balanced = partitionByDuration(files, 2, root, seconds);
  assert.deepEqual(balanced.map((shard) => shard.length), [2, 2]);
  assert.deepEqual(partitionByDuration(files, 2, root, seconds, [0, 0]), balanced);
  const loaded = partitionByDuration(files, 2, root, seconds, Object.freeze([4, 0]));
  assert.deepEqual(loaded, [[files[2]], [files[0], files[1], files[3]]]);
});

test('invalid initial seconds fail before assigning even an empty file set', () => {
  for (const invalid of [null, {}, [1], [0, 0, 0], [0, -1], [NaN, 0], [0, Infinity], ['1', 0], Array(2)]) {
    assert.throws(() => partitionByDuration([], 2, '.', {}, invalid), /initial.*seconds/iu);
  }
});

// Exercise the real CLI hook, including .tsx and a file absent from the profile.
// The public list output proves shard coverage without running product tests.
test('Vitest list applies all platform profiles with complete, disjoint shards', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-integration-shards-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'node_modules'), { recursive: true });
  await fs.symlink(await fs.realpath(path.join(repoRoot, 'packages/cli/node_modules/vitest')),
    path.join(root, 'node_modules/vitest'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  await fs.writeFile(path.join(root, 'vitest.config.mjs'), `import Sequencer from ${JSON.stringify(new URL('../../packages/cli/scripts/integration-sequencer.mjs', import.meta.url).href)};
  export default {
    test: { sequence: { sequencer: Sequencer }, projects: [{ test: { name: 'integration', include: ['tests/integration/**/*.test.{ts,tsx}'] } }] }
  };`);
  const names = [
    'catalog-git-publisher-journal.test.ts', 'write-commands-config-values.test.ts',
    'write-commands-dependency-scope-placement.test.ts', 'new.test.tsx',
    'joint-recovery-install.test.ts', 'portable-scope.test.ts',
    'recovery-native-dispatch-pi.test.ts', 'recovery-native-dispatch-grok-trust.test.ts',
  ];
  await fs.mkdir(path.join(root, 'tests/integration'), { recursive: true });
  for (const name of names) {
    await fs.writeFile(path.join(root, 'tests/integration', name), "import { test } from 'vitest'; test('is discovered', () => {});\n");
  }
  const profile = JSON.parse(await fs.readFile(path.join(repoRoot, 'packages/cli/scripts/integration-durations.json'), 'utf8'));
  const specs = names.map((name) => ({ moduleId: path.join(root, 'tests/integration', name) }));
  for (const [platform, count] of [['win32', 6], ['darwin', 2], ['linux', 2]]) {
    const initial = profile.shardInitialSeconds[platform][count];
    const expected = partitionByDuration(specs, count, root, profile.seconds[platform], initial);
    assert.notDeepEqual(expected, partitionByDuration(specs, count, root, profile.seconds[platform]));
    const all = [];
    for (let index = 1; index <= count; index++) {
      const result = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/test/run-vitest.mjs'),
        'list', '--project', 'integration', '--shard', `${index}/${count}`, '--json'], {
        cwd: root,
        env: { ...process.env, AW_TEST_WORKERS: '1', AW_TEST_SHARD_PLATFORM: platform },
        encoding: 'utf8', timeout: 30_000,
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.ok(result.stdout.trim(), `No list output for ${platform} ${index}/${count}: ${result.stderr}`);
      const listed = JSON.parse(result.stdout);
      const actual = listed.map((entry) => path.basename(entry.file)).sort();
      assert.deepEqual(actual, expected[index - 1].map((spec) => path.basename(spec.moduleId)).sort());
      all.push(...actual);
    }
    assert.equal(all.length, names.length, platform);
    assert.deepEqual([...all].sort(), [...names].sort(), platform);
  }
});

// Test Value Gate: Vitest 3.2.4 `list` exits 0 with empty stdout when sequencer
// throws during collection; run-vitest.mjs must fail closed on invalid platform or project.
test('Vitest list fails non-zero when the duration sequencer rejects an invalid platform or project', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-integration-shards-invalid-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'node_modules'), { recursive: true });
  await fs.symlink(await fs.realpath(path.join(repoRoot, 'packages/cli/node_modules/vitest')),
    path.join(root, 'node_modules/vitest'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  await fs.writeFile(path.join(root, 'vitest.config.mjs'), `import Sequencer from ${JSON.stringify(new URL('../../packages/cli/scripts/integration-sequencer.mjs', import.meta.url).href)};
  export default {
    test: {
      sequence: { sequencer: Sequencer },
      projects: [
        { test: { name: 'integration', include: ['tests/integration/**/*.test.ts'] } },
        { test: { name: 'unit', include: ['tests/unit/**/*.test.ts'] } },
      ],
    },
  };`);
  await fs.mkdir(path.join(root, 'tests/integration'), { recursive: true });
  await fs.mkdir(path.join(root, 'tests/unit'), { recursive: true });
  await fs.writeFile(path.join(root, 'tests/integration/sample.test.ts'), "import { test } from 'vitest'; test('int', () => {});\n");
  await fs.writeFile(path.join(root, 'tests/unit/sample.test.ts'), "import { test } from 'vitest'; test('unit', () => {});\n");

  const invalidPlatform = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/test/run-vitest.mjs'),
    'list', '--project', 'integration', '--shard', '1/1', '--json'], {
    cwd: root,
    env: { ...process.env, AW_TEST_WORKERS: '1', AW_TEST_SHARD_PLATFORM: 'invalid' },
    encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(invalidPlatform.error, undefined);
  assert.notEqual(invalidPlatform.status, 0, invalidPlatform.stdout + invalidPlatform.stderr);
  assert.match(invalidPlatform.stderr, /No integration timing profile for invalid/u);

  const wrongProject = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/test/run-vitest.mjs'),
    'list', '--project', 'unit', '--shard', '1/1', '--json'], {
    cwd: root,
    env: { ...process.env, AW_TEST_WORKERS: '1', AW_TEST_SHARD_PLATFORM: 'linux' },
    encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(wrongProject.error, undefined);
  assert.notEqual(wrongProject.status, 0, wrongProject.stdout + wrongProject.stderr);
  assert.match(wrongProject.stderr, /requires --project integration/u);

  for (const args of [
    ['--config', 'vitest.config.mjs', 'list', '--project', 'integration', '--shard', '1/1', '--json'],
    ['--no-color', 'list', '--project', 'integration', '--shard', '1/1', '--json'],
    ['--project=integration', 'list', '--shard', '1/1', '--json'],
    ['list', '--project', 'integration', '--shard', '1/1', '--json', '--', '--help'],
  ]) {
    const res = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/test/run-vitest.mjs'), ...args], {
      cwd: root,
      env: { ...process.env, AW_TEST_WORKERS: '1', AW_TEST_SHARD_PLATFORM: 'invalid' },
      encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(res.error, undefined);
    assert.notEqual(res.status, 0, `${args.join(' ')} unexpectedly exited 0: ${res.stdout}${res.stderr}`);
  }

  // Vitest 3.2.4 treats --json=true as a file path ("./true"), not stdout JSON.
  const jsonFileTrue = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/test/run-vitest.mjs'),
    'list', '--project', 'integration', '--shard', '1/1', '--json=true'], {
    cwd: root,
    env: { ...process.env, AW_TEST_WORKERS: '1', AW_TEST_SHARD_PLATFORM: 'linux' },
    encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(jsonFileTrue.error, undefined);
  assert.equal(jsonFileTrue.status, 0, jsonFileTrue.stdout + jsonFileTrue.stderr);
  const written = JSON.parse(await fs.readFile(path.join(root, 'true'), 'utf8'));
  assert.ok(Array.isArray(written) && written.length > 0);
});
