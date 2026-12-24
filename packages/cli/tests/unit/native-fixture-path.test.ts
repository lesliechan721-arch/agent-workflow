import { execFileSync } from 'node:child_process';
import path from 'node:path';
import fs from 'fs-extra';
import { expect, it } from 'vitest';

import { discoverPlatform } from '../../src/platforms/discovery.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { createCodexNativeTestRuntime } from '../helpers/codex-native-fixture.js';
import { createCodexNativeTestRuntime as createWriteRuntime } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

function setFixturePath(env: NodeJS.ProcessEnv, ...directories: string[]): void {
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
  env[process.platform === 'win32' ? 'Path' : 'PATH'] = directories.join(path.delimiter);
}

// Discovery enumerates every PATH entry, including clients installed beside Node.
it.each([
  { label: 'Claude', platform: 'claude', install: createClaudeNativeTestRuntime },
  { label: 'Codex', platform: 'codex', install: createCodexNativeTestRuntime },
  { label: 'write commands', platform: 'codex', install: createWriteRuntime },
] as const)('isolates $label discovery without losing Node', async ({ platform, install }) => {
  const { layout, env: baseEnv } = getCurrentSourceTestIsolation();
  const cwd = layout.fixtureCwd;
  const first = path.join(cwd, 'tools');
  const second = path.join(cwd, 'host tools');
  const windows = process.platform === 'win32';
  await fs.ensureDir(first);
  for (const name of ['claude', 'codex']) {
    await fs.outputFile(path.join(second, windows ? `${name}.EXE` : name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
  if (windows) await fs.copyFile(process.execPath, path.join(second, 'node.exe'));
  else await fs.symlink(process.execPath, path.join(second, 'node'));
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  setFixturePath(env, first, second);
  if (windows) env.PATHEXT = '.eXe;.BaT';
  const { nativeCliRunner } = await install({ layout, env });
  const ctx = { cwd, env, runner: nativeCliRunner, macApplicationsDirectories: [], windowsApplicationsDirectories: [] };
  const result = await discoverPlatform(platform, ctx);
  const bin = env.PATH!.split(path.delimiter)[0]!;
  const launcher = windows && platform === 'codex'
    ? path.join(bin, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    : path.join(bin, windows ? 'claude.cmd' : platform);
  expect(result.installations).toMatchObject([
    { availability: 'available', entry: { kind: 'cli', executable: await fs.realpath(launcher) } },
  ]);
  expect((await discoverPlatform(platform === 'claude' ? 'codex' : 'claude', ctx)).installations).toEqual([]);
  expect(execFileSync('node', ['--version'], { cwd, env, encoding: 'utf8' }).trim()).toBe(process.version);
});

it('keeps both controlled clients and Git when a second fixture is installed', async () => {
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout: { fixtureCwd: cwd } } = isolation;
  const bin = path.join(cwd, 'mixed');
  const fallback = path.join(cwd, 'fallback');
  const windows = process.platform === 'win32';
  await fs.outputFile(path.join(bin, windows ? 'codex.exe' : 'codex'), 'host', { mode: 0o755 });
  if (windows) await fs.copyFile(process.execPath, path.join(bin, 'git.exe'));
  else await fs.outputFile(path.join(bin, 'git'), '#!/bin/sh\necho fixture-git\n', { mode: 0o755 });
  await fs.outputFile(path.join(fallback, windows ? 'git.exe' : 'git'), '#!/bin/sh\necho wrong-git\n', { mode: 0o755 });
  setFixturePath(env, bin, fallback);
  const claude = await createClaudeNativeTestRuntime(isolation);
  const codex = await createCodexNativeTestRuntime(isolation);
  const ctx = { cwd, env, macApplicationsDirectories: [] };
  for (const [platform, runner] of [['claude', claude.nativeCliRunner], ['codex', codex.nativeCliRunner]] as const) {
    const result = await discoverPlatform(platform, { ...ctx, runner });
    expect(result.installations).toMatchObject([{ availability: 'available' }]);
  }
  expect(execFileSync('git', ['--version'], { cwd, env, encoding: 'utf8' }).trim())
    .toBe(windows ? process.version : 'fixture-git');
});

it('keeps the first controlled client when the second fixture runs on a cloned env', async () => {
  const isolation = getCurrentSourceTestIsolation();
  const { layout: { fixtureCwd: cwd } } = isolation;
  const windows = process.platform === 'win32';
  const hostDir = path.join(cwd, 'host-clients');
  await fs.outputFile(path.join(hostDir, windows ? 'claude.exe' : 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await fs.outputFile(path.join(hostDir, windows ? 'codex.exe' : 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const claude = await createClaudeNativeTestRuntime(isolation);
  const env: NodeJS.ProcessEnv = { ...isolation.env };
  setFixturePath(env, claude.binRoot, hostDir);
  const codex = await createCodexNativeTestRuntime({ env, layout: isolation.layout });
  const ctx = { cwd, env, macApplicationsDirectories: [], windowsApplicationsDirectories: [] };

  const claudeResult = await discoverPlatform('claude', { ...ctx, runner: claude.nativeCliRunner });
  const codexResult = await discoverPlatform('codex', { ...ctx, runner: codex.nativeCliRunner });
  expect(claudeResult.installations).toMatchObject([{ availability: 'available' }]);
  expect(codexResult.installations).toMatchObject([{ availability: 'available' }]);
  expect(env.PATH!.split(path.delimiter)).not.toContain(hostDir);
  expect(execFileSync('node', ['--version'], { cwd, env, encoding: 'utf8' }).trim()).toBe(process.version);
});

it.each(['a lower-priority Node', 'a directory named node'])('keeps the active Node despite %s', async (scenario) => {
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout: { fixtureCwd: cwd } } = isolation;
  const windows = process.platform === 'win32';
  const node = windows ? 'node.exe' : 'node';
  const mixed = path.join(cwd, 'mixed');
  const fallback = path.join(cwd, 'fallback');
  if (scenario === 'a lower-priority Node') {
    await fs.outputFile(path.join(mixed, windows ? 'codex.exe' : 'codex'), 'host', { mode: 0o755 });
    if (windows) await fs.copyFile(process.execPath, path.join(mixed, node));
    else await fs.symlink(process.execPath, path.join(mixed, node));
    await fs.outputFile(path.join(fallback, node), '#!/bin/sh\necho v18.0.0-wrong-node\n', { mode: 0o755 });
    setFixturePath(env, mixed, fallback);
  } else {
    await fs.ensureDir(path.join(fallback, node));
    setFixturePath(env, fallback);
  }
  await createClaudeNativeTestRuntime(isolation);
  expect(execFileSync('node', ['--version'], { cwd, env, encoding: 'utf8' }).trim()).toBe(process.version);
});
