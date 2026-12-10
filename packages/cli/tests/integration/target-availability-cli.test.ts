import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';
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
