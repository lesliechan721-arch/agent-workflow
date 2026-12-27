import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';
import { runCliEntry } from '../helpers/cli-entry.js';
import { createCodexNativeTestRuntime, createNativeDependencyCatalog } from '../helpers/write-command-fixture.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import * as operation from '../../src/lifecycle/operation.js';
import { writeIntentFixture } from '../helpers/plugin-intent-fixture.js';
import { useEmptyGitRepositoryFixture } from '../helpers/git-repository-fixture.js';
import { runCli } from '../../src/index.js';
import { observePreferences } from '../../src/intent/deployment-preferences.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

// Test Value Gate: the real CLI must preserve one JSON stdout object, exit-code semantics, and atomic target selection.
describe('target CLI availability protocol', () => {
  // Real signals must reap AW's probes without interrupting another group or replacing a host handler.
  it.skipIf(process.platform === 'win32').each([
    { signal: 'SIGINT', owner: 'default' },
    { signal: 'SIGTERM', owner: 'default' },
    { signal: 'SIGTERM', owner: 'host' },
  ] as const)(
    'handles $signal during parallel native probes ($owner handler)', async ({ signal, owner }) => {
      const { env, layout } = getCurrentSourceTestIsolation();
      const bin = path.join(layout.fixtureCwd, 'bin');
      const stop = path.join(layout.fixtureCwd, 'stop');
      const handled = path.join(layout.fixtureCwd, 'host-signal');
      await fs.ensureDir(bin);
      await fs.symlink(process.execPath, path.join(bin, 'node'));
      await fs.symlink(await fs.pathExists('/bin/ps') ? '/bin/ps' : '/usr/bin/ps', path.join(bin, 'ps'));
      const probes = [{ name: 'codex', version: 'codex-cli 0.155.0' }, { name: 'claude', version: '2.1.292 (Claude Code)' }];
      const markers = probes.map(({ name }) => path.join(layout.fixtureCwd, `${name}.pid`));
      for (const [index, { name, version }] of probes.entries()) {
        await fs.writeFile(path.join(bin, name), `#!/usr/bin/env node
const { existsSync, writeFileSync } = require('node:fs');
setTimeout(() => process.exit(98), 9000);
const check = setInterval(() => {
  if (!existsSync(${JSON.stringify(stop)})) return;
  clearInterval(check);
  process.stdout.write(${JSON.stringify(`${version}\n`)}, () => process.exit(0));
}, 20);
writeFileSync(${JSON.stringify(markers[index])}, String(process.pid));
`, { mode: 0o755 });
      }

      const preload = path.join(layout.fixtureCwd, 'native-fixture.mjs');
      const isolationViolation = path.join(layout.fixtureCwd, 'isolation-violation.log');
      const nativeRunner = new URL('../../dist/src/utils/native-cli.js', import.meta.url).href;
      const testPathFence = new URL('../../dist/src/utils/test-path-fence.js', import.meta.url).href;
      const platformDiscovery = new URL('../../dist/src/platforms/discovery.js', import.meta.url).href;
      const codexDiscovery = new URL('../../dist/src/utils/codex-executable-discovery.js', import.meta.url).href;
      const allowed = await Promise.all(probes.map(({ name }) => fs.realpath(path.join(bin, name))));
      await fs.writeFile(preload, `
import { appendFileSync, existsSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileNativeCliRunner, setNativeCliRunnerOverrideForTests } from ${JSON.stringify(nativeRunner)};
import { setTestPathFenceHookForTests } from ${JSON.stringify(testPathFence)};
import { setPlatformDiscoveryOverridesForTests } from ${JSON.stringify(platformDiscovery)};
import { setCodexDiscoveryOverridesForTests } from ${JSON.stringify(codexDiscovery)};
const canonicalPath = (candidate) => {
  let ancestor = path.resolve(candidate);
  const missing = [];
  while (!existsSync(ancestor) && path.dirname(ancestor) !== ancestor) {
    missing.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
  return path.join(realpathSync.native(ancestor), ...missing);
};
const allowedRoot = canonicalPath(${JSON.stringify(layout.rootDir)});
setTestPathFenceHookForTests((check) => {
  const relative = path.relative(allowedRoot, canonicalPath(check.path));
  if (path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') {
    const message = \`Unsafe \${check.access} from \${check.source}: \${check.path}\`;
    appendFileSync(${JSON.stringify(isolationViolation)}, \`fence: \${message}\\n\`);
    const error = new Error(message);
    error.name = 'TestPathFenceError';
    throw error;
  }
});
setPlatformDiscoveryOverridesForTests({
  macApplicationsDirectories: [],
  windowsApplicationsDirectories: [],
  linuxDesktopDirectories: [],
});
setCodexDiscoveryOverridesForTests({
  macApplicationsDirectories: [],
  queryRunner: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }),
});
setNativeCliRunnerOverrideForTests(async (request) => {
  if (!${JSON.stringify(allowed)}.includes(request.command)) {
    appendFileSync(${JSON.stringify(isolationViolation)}, \`runner: \${JSON.stringify({ command: request.command, args: request.args })}\\n\`);
    throw new Error('Outside the native CLI fixture.');
  }
  return execFileNativeCliRunner(request);
});
${owner === 'host' ? `process.once(${JSON.stringify(signal)}, () => writeFileSync(${JSON.stringify(handled)}, 'handled'));` : ''}
`);
      const entry = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
      const child = spawn(process.execPath, ['--import', preload, entry, 'target', 'list', '--json'], {
        cwd: layout.fixtureCwd, env: { ...env, PATH: bin }, detached: true,
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let stdout = '';
      child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      const completion = once(child, 'close');
      const witness = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 9000);'], {
        cwd: layout.fixtureCwd, env: { ...env, PATH: bin }, detached: true, stdio: 'ignore',
      });
      const witnessExit = once(witness, 'exit');
      let nativePids: number[] = [];
      const expectNativeProbesGone = (): void => {
        for (const pid of nativePids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
      };
      try {
        nativePids = await vi.waitFor(async () => {
          const pids = await Promise.all(markers.map((marker) => fs.readFile(marker, 'utf8').then(Number)));
          expect(pids.every((pid) => Number.isSafeInteger(pid) && pid > 0)).toBe(true);
          return pids;
        }, { timeout: 5000 });
        expect(child.pid).toBeGreaterThan(0);
        if (signal === 'SIGINT') process.kill(-child.pid!, signal);
        else expect(child.kill(signal)).toBe(true);
        if (owner === 'host') {
          await vi.waitFor(async () => expect(await fs.readFile(handled, 'utf8')).toBe('handled'));
          for (const pid of nativePids) expect(() => process.kill(pid, 0)).not.toThrow();
          await fs.ensureFile(stop);
          expect(await completion).toEqual([0, null]);
          const availability = (JSON.parse(stdout) as {
            data: { availability: Array<{ id: string; availability: string; installations: unknown[]; diagnostics: unknown[] }> };
          }).data.availability;
          expect(availability).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: 'codex', availability: 'available', diagnostics: [] }),
            expect.objectContaining({ id: 'claude', availability: 'available', diagnostics: [] }),
            expect.objectContaining({ id: 'opencode', installations: [], diagnostics: [] }),
            expect.objectContaining(process.platform === 'darwin'
              ? { id: 'antigravity', installations: [], diagnostics: [] }
              : { id: 'antigravity', installations: [] }),
          ]));
        } else {
          expect(await completion).toEqual([null, signal]);
        }
        expect(await fs.pathExists(isolationViolation) ? await fs.readFile(isolationViolation, 'utf8') : null).toBeNull();
        expectNativeProbesGone();
        expect(witness.pid).toBeGreaterThan(0);
        expect(() => process.kill(witness.pid!, 0)).not.toThrow();
      } finally {
        if (witness.exitCode === null && witness.signalCode === null) witness.kill('SIGKILL');
        await fs.ensureFile(stop);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await Promise.all([completion, witnessExit]);
        await vi.waitFor(expectNativeProbesGone);
      }
    },
  );

  // A TTY can draw progress during a filesystem-only phase with no
  // detached native child; the existing owner must still clear the line.
  it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM'] as const)(
    'clears registered progress on %s without a native child', async (signal) => {
      const { env, layout } = getCurrentSourceTestIsolation();
      const entry = new URL('../../dist/src/utils/native-cli-interruption.js', import.meta.url).href;
      const script = [
        'import { registerBeforeSignalExit, withNativeCliInterruption } from ' + JSON.stringify(entry) + ';',
        "withNativeCliInterruption(() => {",
        "  registerBeforeSignalExit(() => process.stderr.write('cleared'));",
        "  process.stdout.write('ready');",
        "  setTimeout(() => process.exit(98), 5000);",
        "});",
      ].join(' ');
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        cwd: layout.fixtureCwd, env, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '', stdout = '';
      child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      const exited = once(child, 'close');
      try {
        await vi.waitFor(() => expect(stdout).toBe('ready'));
        child.kill(signal);
        expect(await exited).toEqual([null, signal]);
        expect(stderr).toBe('cleared');
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      }
    },
  );

  it('lists all targets and requires force only for unavailable additions', async () => {
    const isolated = getCurrentSourceTestIsolation();
    const cwd = isolated.layout.fixtureCwd;
    const bin = path.join(cwd, 'bin'); await fs.ensureDir(bin);
    const executable = path.join(bin, 'codex'); await fs.writeFile(executable, 'controlled external probe'); await fs.chmod(executable, 0o755);
    const env = { ...isolated.env, PATH: bin };
    const execute = async (argv: string[]) => {
      let stdout = '', stderr = '';
      const exitCode = await runCli(argv, { cwd, env, interactive: false,
        nativeCliRunner: async () => ({ exitCode: 0, stdout: 'codex-cli 0.155.0', stderr: '' }),
        io: { stdout: (chunk) => { stdout += chunk; }, stderr: (chunk) => { stderr += chunk; } } });
      return { exitCode, result: JSON.parse(stdout), stderr };
    };
    const listed = await execute(['target', 'list', '--json']);
    expect(listed.exitCode).toBe(0);
    expect(listed.result.data.availability.map((target: { id: string }) => target.id).sort()).toEqual([
      'antigravity', 'claude', 'codex', 'copilot', 'generic', 'grok', 'opencode', 'pi',
    ]);
    expect(listed.result.data.availability.find((item: { id: string }) => item.id === 'codex')).toMatchObject({ availability: 'available', selected: false });
    const blocked = await execute(['target', 'set', 'codex', 'copilot', '--json']);
    expect(blocked.exitCode).toBe(3); expect(blocked.result.status).toBe('blocked');
    expect((await observePreferences({ cwd, env, scope: 'user' })).state).toBe('absent');
    const applyBlocked = await execute(['target', 'set', 'pi', '--apply', '--yes', '-j']);
    expect(applyBlocked).toMatchObject({ exitCode: 3, result: { status: 'blocked', nextActions: [{
      kind: 'command', argv: ['aw', 'target', 'set', 'pi', '--force', '--apply'], requiresConfirmation: false,
    }] } });
    expect((await observePreferences({ cwd, env, scope: 'user' })).state).toBe('absent');
    const saved = await execute(['target', 'set', 'codex', 'copilot', '--force', '--json']);
    expect(saved.exitCode).toBe(0); expect(saved.result.data.policy.targets).toEqual(['codex', 'copilot']);
    expect(saved.result.data.availability.find((item: { id: string }) => item.id === 'copilot').availability).toBe('missing');
    expect((await execute(['target', 'set', 'codex', 'copilot', '--json'])).exitCode).toBe(0);
    expect((await execute(['target', 'set', 'not-a-target', '--force', '--json'])).exitCode).toBe(2);
    expect((await execute(['target', 'set', '--none', '--json'])).result.data.policy.targets).toEqual([]);
  });
});

describe('target recover-config', () => {
  const createRepository = useEmptyGitRepositoryFixture();
  const command = ['target', 'recover-config'];
  const args = [...command, 'codex', '--scope', 'project'];
  const invalid = '\naw[plugins."private-value"]';
  it('rebuilds an installed Codex activation, then refuses to reset the repaired file', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = await fs.realpath(isolation.layout.fixtureCwd);
    const { env } = isolation;
    await createRepository(cwd);
    const source = path.join(cwd, 'catalog');
    await createNativeDependencyCatalog(source, [{ name: 'demo' }]);
    const config = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
      sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const { nativeCliRunner, installed } = await createCodexNativeTestRuntime(isolation);
    const run = (...argv: string[]) => runCliEntry(argv, { cwd, env, nativeCliRunner });
    await setTargets({ cwd, env, scope: 'user' }, ['codex']);
    const initial = await run('plugin', 'install', 'team/demo', '--scope', 'project', '--yes', '--json');
    expect(initial.exitCode, initial.stdout).toBe(0);
    const file = path.join(cwd, '.codex/config.toml');
    await fs.writeFile(file, invalid);
    const preview = await run(...args, '--apply', '--dry-run');
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toContain(file + ':2:3');
    expect(preview.stdout).not.toContain('private-value');
    const result = await run(...args, '--expected-path', file, '--apply', '--yes', '--progress-jsonl');
    expect(result.exitCode, result.stdout).toBe(0);
    const receipt = JSON.parse(result.stdout);
    expect(receipt.data.apply).toMatchObject({ command: 'plugin.sync', status: 'success',
      data: { nodeResults: [{ pluginId: 'team/demo', scope: 'project', target: 'codex' }] } });
    expect(await fs.readFile(receipt.data.backupPath, 'utf8')).toBe(invalid);
    const repaired = await fs.readFile(file, 'utf8');
    expect(repaired).toContain([...installed][0]!);
    const retry = await run(...args, '--yes', '--json');
    expect(retry.exitCode).toBe(3);
    expect(JSON.parse(retry.stdout).diagnostics[0].code).toBe('hostConfigNotCorrupted');
    expect(await fs.readFile(file, 'utf8')).toBe(repaired);
  });

  async function setup() {
    const { env, layout } = getCurrentSourceTestIsolation();
    const cwd = await fs.realpath(layout.fixtureCwd);
    await createRepository(cwd);
    const file = path.join(cwd, '.codex/config.toml');
    await fs.outputFile(file, invalid);
    return { cwd, env, file };
  }

  it('validates scope, platform, context, timeout and confirmation flags before touching the file', async () => {
    const { cwd, env, file } = await setup();
    for (const input of [['codex'], ['generic', '--scope', 'user'], ['unknown', '--scope', 'user'],
      ['codex', '--scope', 'other'], ['antigravity', '--scope', 'project'],
      ...[['--context', 'user'], ['--context', 'unknown'], ['--dry-run'], ['--script-timeout', 'invalid']]
        .map(flags => ['codex', '--scope', 'project', ...flags])]) {
      const response = await runCliEntry([...command, ...input, '--yes', '--json'], { cwd, env });
      expect(response.exitCode, input.join(' ')).toBe(2);
    }
    expect(await fs.readFile(file, 'utf8')).toBe(invalid);
    await fs.ensureDir(env.AW_HOME!);
    const noProject = await runCliEntry([...args, '--yes', '--json'], { cwd: env.AW_HOME!, env });
    expect(noProject.exitCode).toBe(3);
    expect(JSON.parse(noProject.stdout).diagnostics[0].code).toBe('projectRootUnavailable');
  });

  it.each(['relative', 'absolute'])('targets the diagnosed %s Pi User file in status and sync advice', async kind => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const cwd = await fs.realpath(layout.fixtureCwd);
    await createRepository(cwd);
    const root = path.join(cwd, 'my agent');
    const file = path.join(root, 'settings.json');
    const neutral = path.join(env.AW_HOME!, 'runtime/user/my agent/settings.json');
    const source = path.join(cwd, 'catalog');
    await createNativeDependencyCatalog(source, [{ name: 'guide', configureManifest(manifest) { manifest.platforms = ['pi']; } }]);
    const config = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
      sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const bin = path.join(cwd, 'bin');
    await fs.outputFile(path.join(bin, process.platform === 'win32' ? 'pi.exe' : 'pi'), 'fixture', { mode: 0o755 });
    const context = { cwd, env: { ...env, PATH: bin, PI_CODING_AGENT_DIR: kind === 'relative' ? 'my agent' : root },
      nativeCliRunner: async ({ args }: { args: readonly string[] }) => ({ exitCode: 0, stderr: '',
        stdout: args.includes('--version') ? 'Pi coding agent 1.5.0' : 'No packages installed.\n' }) };
    await writeIntentFixture({ ...context, scope: 'project' }, { roots: [{ pluginId: 'team/guide' }], targets: ['pi'] });
    await fs.outputFile(file, '{"observed":');
    const argv = ['aw', ...command, 'pi', '--scope', 'user', '--apply',
      ...(kind === 'relative' ? ['--context', 'project', '--expected-path', file] : [])];
    for (const action of [['status'], ['sync', '--dry-run']]) {
      const result = await runCliEntry(['plugin', ...action, '--context', 'project', '--json'], context);
      const receipt = JSON.parse(result.stdout);
      expect(result.stdout).not.toContain('"recoveryContext"');
      expect(receipt.diagnostics).toContainEqual(expect.objectContaining({ code: 'hostConfigInvalid',
        detail: expect.objectContaining({ path: file }) }));
      expect.soft(receipt.nextActions, action[0]).toContainEqual(expect.objectContaining({ kind: 'command', argv, requiresConfirmation: true }));
    }
    await fs.outputFile(neutral, '{"other":');
    const moved = await runCliEntry([...argv.slice(1), '--yes', '--json'], context);
    expect(moved.exitCode, moved.stdout).toBe(0);
    expect(moved.stdout).not.toContain('"recoveryContext"');
    expect(await fs.readFile(JSON.parse(moved.stdout).data.backupPath, 'utf8')).toBe('{"observed":');
    expect(await fs.pathExists(file)).toBe(false);
    expect(await fs.readFile(neutral, 'utf8')).toBe('{"other":');
  });

  it('anchors relative Pi homes and keeps the path assertion on a confirmation retry', async () => {
    const { cwd, env } = await setup();
    const file = path.join(cwd, 'my-agent/settings.json');
    await fs.outputFile(file, '{');
    const input = [...command, 'pi', '--scope', 'user', '--expected-path', file, '--apply'];
    const context = { cwd, env: { ...env, PI_CODING_AGENT_DIR: 'my-agent' } };
    const mismatch = await runCliEntry([...input, '--yes', '--json'], context);
    expect(mismatch.exitCode).toBe(3);
    expect(JSON.parse(mismatch.stdout).diagnostics[0].code).toBe('hostConfigPathMismatch');
    const review = await runCliEntry([...input, '--context', 'project', '--json'], context);
    expect(review.exitCode).toBe(3);
    expect(JSON.parse(review.stdout)).toMatchObject({ command: 'target.recover-config',
      diagnostics: [{ code: 'confirmationRequired' }], data: { slotPath: file, confirmation: { required: true } },
      nextActions: [{ kind: 'command', requiresConfirmation: true, argv: expect.arrayContaining([...input, '--context', 'project']) }] });
    expect(await fs.readFile(file, 'utf8')).toBe('{');
  });

  it('emits one result, safe progress and a no-op apply when only User has declarations', async () => {
    const { cwd, env } = await setup();
    await writeIntentFixture({ cwd, env, scope: 'user' }, { roots: [{ pluginId: 'other/unrelated' }], targets: ['codex'] });
    const result = await runCliEntry([...args, '--yes', '--apply', '--json', '--progress-jsonl'], { cwd, env });
    expect(result.exitCode, result.stdout).toBe(0);
    const receipt = JSON.parse(result.stdout);
    expect(receipt).toMatchObject({ schemaVersion: 2, status: 'success', data: { quarantineStatus: 'succeeded',
      apply: { command: 'plugin.sync', status: 'success', data: { schemaVersion: 3, request: { plugins: [] } } } } });
    const frames = result.stderr.trim().split('\n').map(line => JSON.parse(line));
    expect([...new Set(frames.map(frame => frame.stage))]).toEqual(['preflight', 'config-write', 'deliver', 'verify']);
    expect(frames).toContainEqual(expect.objectContaining({ stage: 'config-write', detailKey: 'host-config-quarantine', status: 'done' }));
    for (const frame of frames) expect(frame).toMatchObject({ protocol: 'aw.progress.v1', event: 'progress',
      operationId: receipt.data.operationId, operationKind: 'target' });
    expect(result.stdout + result.stderr).not.toContain('private-value');
    const retry = await runCliEntry([...args, '--yes', '--apply', '--json'], { cwd, env });
    expect(retry.exitCode).toBe(0);
    expect(JSON.parse(retry.stdout).data).toMatchObject({ quarantineStatus: 'absent', backupPath: null });
  });

  it.skipIf(process.platform === 'win32').each([['SIGINT', 130], ['SIGTERM', 143]] as const)(
    'preserves backup and signal exit on %s during apply', async (signal, code) => {
      const { cwd, env, file } = await setup();
      const result = await runCliEntry([...args, '--yes', '--apply', '--json', '--progress-jsonl'], { cwd, env,
        io: { stderr(line) {
          const frame = JSON.parse(line);
          if (frame.stage === 'deliver' && frame.status === 'running') process.emit(signal);
        } },
      });
      expect(result.exitCode).toBe(code);
      const receipt = JSON.parse(result.stdout);
      expect(receipt).toMatchObject({ status: 'partial', data: { quarantineStatus: 'succeeded' },
        diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'operationInterrupted' })]) });
      expect(await fs.readFile(receipt.data.backupPath, 'utf8')).toBe(invalid);
      expect(await fs.pathExists(file)).toBe(false);
    });

  it('reports a blocked sync as partial only if the original file was moved', async () => {
    const { cwd, env } = await setup();
    await fs.outputFile(path.join(cwd, '.agent-workflows/plugin-intents.json'), '{');
    for (const moved of [true, false]) {
      const result = await runCliEntry([...args, '--yes', '--apply', '--json'], { cwd, env });
      expect(result.exitCode).toBe(moved ? 4 : 3);
      const receipt = JSON.parse(result.stdout);
      expect(receipt).toMatchObject({ status: moved ? 'partial' : 'blocked',
        data: { quarantineStatus: moved ? 'succeeded' : 'absent', apply: { command: 'plugin.sync', status: 'blocked' } } });
      if (moved) expect(await fs.readFile(receipt.data.backupPath, 'utf8')).toBe(invalid);
    }
  });

  it.each([['syncFailed', 4], ['processCleanupUnconfirmed', 1]] as const)(
    'retains the committed backup on %s, while an absent file has no partial effect', async (code, exitCode) => {
      const { cwd, env, file } = await setup();
      await writeIntentFixture({ cwd, env, scope: 'project' }, { roots: [{ pluginId: 'local/demo' }], targets: ['codex'] });
      const failing = vi.spyOn(operation, 'prepareRecovery').mockRejectedValue(Object.assign(new Error('private-value'), { code }));
      try {
        for (const moved of [true, false]) {
          const result = await runCliEntry([...args, '--yes', '--apply', '--json'], { cwd, env });
          expect(result.exitCode).toBe(moved ? exitCode : 1);
          const receipt = JSON.parse(result.stdout);
          expect(receipt).toMatchObject({ status: moved ? 'partial' : 'failed', data: {
            quarantineStatus: moved ? 'succeeded' : 'absent', apply: { status: 'failed' } } });
          if (moved) expect(await fs.readFile(receipt.data.backupPath, 'utf8')).toBe(invalid);
          expect(await fs.pathExists(file)).toBe(false);
          expect(result.stdout + result.stderr).not.toContain('private-value');
        }
      } finally { failing.mockRestore(); }
    });
});
