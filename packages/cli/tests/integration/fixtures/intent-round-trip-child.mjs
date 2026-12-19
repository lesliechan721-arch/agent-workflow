import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runCli } from '../../../dist/src/index.js';
import {
  discoverPlatform,
  setPlatformDiscoveryOverridesForTests,
} from '../../../dist/src/platforms/discovery.js';
import { setCodexDiscoveryOverridesForTests } from '../../../dist/src/utils/codex-executable-discovery.js';
import { defaultPluginProcessRunner } from '../../../dist/src/utils/plugin-scripts.js';
import { setTestPathFenceHookForTests } from '../../../dist/src/utils/test-path-fence.js';

const startedAt = performance.now();
let sequence = 0;
const active = new Map();

function emitTiming(event) {
  process.stderr.write(`AW_TEST_TIMING ${JSON.stringify({
    pid: process.pid,
    elapsedMs: Math.round(performance.now() - startedAt),
    ...event,
  })}\n`);
}

async function measure(stage, name, operation) {
  const id = ++sequence;
  const start = performance.now();
  active.set(id, { stage, name, startedAt: start });
  emitTiming({ stage, name, sequence: id, event: 'start' });
  let outcome = 'succeeded';
  try {
    return await operation(id);
  } catch (error) {
    outcome = 'failed';
    throw error;
  } finally {
    active.delete(id);
    emitTiming({
      stage,
      name,
      sequence: id,
      event: 'finish',
      outcome,
      durationMs: Math.round(performance.now() - start),
    });
  }
}

function canonicalPath(candidate) {
  let ancestor = path.resolve(candidate);
  const missing = [];
  while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) {
    missing.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
  return path.normalize(path.join(fs.realpathSync.native(ancestor), ...missing));
}

function isInside(root, candidate) {
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (candidate.startsWith(prefix)) return true;
  if (process.platform !== 'win32') return false;
  const relative = path.relative(root, candidate);
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  );
}

function parseRootList(serialized, name) {
  if (!serialized) return [];
  const parsed = JSON.parse(serialized);
  assert.ok(
    Array.isArray(parsed) && parsed.every((value) => typeof value === 'string' && path.isAbsolute(value)),
    `${name} must be an array of absolute paths.`,
  );
  return parsed.map(canonicalPath);
}

const originalRunRenderer = defaultPluginProcessRunner.run.bind(defaultPluginProcessRunner);
defaultPluginProcessRunner.run = (invocation, options) => measure(
  'renderer',
  path.basename(invocation.args[0] ?? invocation.command),
  () => originalRunRenderer(invocation, options),
);

try {
  const argv = await measure('fixture', 'child setup', async () => {
    const serializedArgv = process.env.AW_INTENT_CHILD_ARGV;
    const cwd = process.env.AW_INTENT_CHILD_CWD;
    if (!serializedArgv || !cwd) throw new Error('Missing child CLI input.');
    const parsedArgv = JSON.parse(serializedArgv);
    if (!Array.isArray(parsedArgv) || !parsedArgv.every((value) => typeof value === 'string')) {
      throw new Error('Child CLI argv must be a string array.');
    }

    const writableRoots = parseRootList(process.env.AW_INTENT_CHILD_WRITABLE_ROOTS, 'AW_INTENT_CHILD_WRITABLE_ROOTS');
    const readonlyRoots = parseRootList(process.env.AW_INTENT_CHILD_READONLY_ROOTS, 'AW_INTENT_CHILD_READONLY_ROOTS');
    assert.ok(writableRoots.length > 0, 'Child CLI requires registered writable roots for path fence.');

    const inAny = (roots, candidate) => {
      const normalized = canonicalPath(candidate);
      return roots.some((root) => isInside(root, normalized));
    };

    assert.ok(inAny(writableRoots, cwd), `Unisolated child cwd: ${cwd}`);
    assert.ok(inAny(writableRoots, os.tmpdir()), `Unisolated child tmpdir: ${os.tmpdir()}`);
    for (const key of ['HOME', 'USERPROFILE', 'AW_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'TMPDIR']) {
      const value = process.env[key];
      assert.ok(value && inAny(writableRoots, value), `Unisolated ${key}: ${String(value)}`);
    }

    setTestPathFenceHookForTests((check) => {
      const normalized = canonicalPath(check.path);
      if (writableRoots.some((root) => isInside(root, normalized))) return;
      if (check.access === 'read' && readonlyRoots.some((root) => isInside(root, normalized))) return;
      const error = new Error(`Unsafe test ${check.access} path (${check.source}): ${normalized}`);
      error.name = 'TestPathFenceError';
      throw error;
    });

    globalThis.fetch = async (input) => {
      throw new Error(`Network access is disabled in the CLI child: ${String(input)}`);
    };

    // This isolated child is a test process. Parent spies do not cross this boundary.
    let appQueryCalls = 0;
    setCodexDiscoveryOverridesForTests({
      macApplicationsDirectories: [],
      queryRunner: async () => {
        appQueryCalls += 1;
        return { exitCode: 0, stdout: '[]', stderr: '' };
      },
      forceQueryRunner: true,
    });
    setPlatformDiscoveryOverridesForTests({
      macApplicationsDirectories: [],
      windowsApplicationsDirectories: [],
      linuxDesktopDirectories: [],
    });

    // Test Value Gate: the public adapter must keep OS App inventory isolated
    // even when the CLI supplies an explicit runner. This probe starts no process.
    let externalQueryCalls = 0;
    const externalQuery = async () => {
      externalQueryCalls += 1;
      return { exitCode: 0, stdout: '[]', stderr: '' };
    };
    await discoverPlatform('codex', {
      platform: 'win32',
      cwd,
      env: { ...process.env, PATH: '', SystemRoot: cwd },
      runner: externalQuery,
    });
    assert.equal(externalQueryCalls, 0, 'Expected isolated App discovery not to call external runner.');
    assert.ok(appQueryCalls > 0, 'Expected isolated App discovery queryRunner to be called.');

    process.chdir(cwd);
    return parsedArgv;
  });

  const exitCode = await measure('command', 'isolated CLI', () => runCli(argv));
  const expectedExitCode = Number(process.env.AW_INTENT_CHILD_EXIT_CODE ?? '0');
  assert.equal(exitCode, expectedExitCode, `Expected child CLI exit code ${expectedExitCode}, received ${exitCode}.`);
} finally {
  defaultPluginProcessRunner.run = originalRunRenderer;
  for (const [id, pending] of active) {
    emitTiming({
      stage: pending.stage,
      name: pending.name,
      sequence: id,
      event: 'unfinished',
      durationMs: Math.round(performance.now() - pending.startedAt),
    });
  }
}
