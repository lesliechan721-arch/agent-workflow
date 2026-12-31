import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { redactor } from '../../src/runner/environment.js';
import { connect, execute } from '../../src/drivers/process.js';
import { materialize } from '../../src/materialize/index.js';
import type { Plan } from '../../src/plan/index.js';

it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM', 'timeout'] as const)(
  'terminates an ACP process and its descendant on %s and freezes cleanup evidence',
  async (reason) => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eval-signals-')));
    const trace = path.join(cwd, 'trace');
    await fs.writeFile(
      path.join(cwd, 'suite.json'),
      JSON.stringify({
        schemaVersion: 'aw.eval-suite.v1',
        suite: { id: 'suite' },
        cases: [
          { id: 'case', prompt: 'go', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }] },
        ],
      }),
    );
    await fs.writeFile(
      path.join(cwd, 'plan.json'),
      JSON.stringify({
        schemaVersion: 'aw.eval-plan.v1',
        suite: 'suite.json',
        trials: 1,
        timeoutMs: reason === 'timeout' ? 2000 : 15000,
        variants: [{ id: 'base', subject: { kind: 'none' } }],
        targets: [
          {
            id: 'fake',
            materializationPlatform: 'generic',
            agent: {
              driver: 'acp',
              acpPreset: 'custom',
              acpCommand: [process.execPath, path.resolve('tests/fixtures/acp.mjs'), 'hang', trace],
            },
          },
        ],
      }),
    );
    const runner = spawn(
      process.execPath,
      [path.resolve('dist/bin.js'), 'run', '--plan', 'plan.json', '--no-config', '--json'],
      { cwd, env: { ...process.env, HOME: cwd, USERPROFILE: cwd, AW_SKILL_EVAL_CACHE_DIR: path.join(cwd, 'runs') } },
    );
    const exit = once(runner, 'close');
    let output = '';
    runner.stdout.on('data', (chunk) => {
      output += chunk;
    });
    runner.stderr.on('data', (chunk) => {
      output += chunk;
    });
    try {
      await expect
        .poll(async () => Number(await fs.readFile(trace + '.pid', 'utf8').catch(() => '')), {
          timeout: 8000,
        })
        .toBeGreaterThan(0);
      const pid = Number(await fs.readFile(trace + '.pid', 'utf8'));
      if (reason !== 'timeout') runner.kill(reason);
      const expectedExit = reason === 'SIGINT' ? 130 : reason === 'SIGTERM' ? 143 : 0;
      expect((await exit)[0], output).toBe(expectedExit);
      const parsed = JSON.parse(output);
      if (reason !== 'timeout') {
        expect(parsed.exitCode).toBe(expectedExit);
      }
      const { outputDir } = parsed;
      expect(path.dirname(outputDir)).toBe(path.join(cwd, 'runs'));
      const [ref] = JSON.parse(await fs.readFile(path.join(outputDir, 'trials.json'), 'utf8'));
      const meta = JSON.parse(
        await fs.readFile(path.join(outputDir, ref.trialPath, 'trial-meta.json'), 'utf8'),
      );
      expect(meta).toMatchObject({ status: 'error', cleanupConfirmed: true });
      expect(meta.diagnostics).toContain(reason === 'timeout' ? 'timeout' : 'interrupted');
      expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
    } finally {
      if (runner.exitCode === null && !runner.signalCode) runner.kill('SIGTERM');
      await exit;
      await fs.rm(cwd, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'emits error JSON with exitCode 130 when interrupted while reading a stdin draft plan',
  async () => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eval-stdin-cancel-')));
    const readyFile = path.join(cwd, 'stdin-ready');
    const readyHook = path.join(cwd, 'ready-hook.mjs');
    // Signal deterministically once bin.js attaches SIGINT and calls process.stdin.resume() in readDraft().
    await fs.writeFile(
      readyHook,
      [
        "import fs from 'node:fs';",
        'const resume = process.stdin.resume.bind(process.stdin);',
        'process.stdin.resume = function (...args) {',
        '  const result = resume(...args);',
        `  fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');`,
        '  return result;',
        '};',
      ].join('\n'),
    );
    const runner = spawn(
      process.execPath,
      ['--import', pathToFileURL(readyHook).href, path.resolve('dist/bin.js'), 'run', '--plan', '-', '--dry-run', '--no-config', '--json'],
      { cwd, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const exit = once(runner, 'close');
    let stdout = '';
    let stderr = '';
    runner.stdout.on('data', (chunk) => { stdout += chunk; });
    runner.stderr.on('data', (chunk) => { stderr += chunk; });
    try {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (runner.exitCode !== null || runner.signalCode !== null) break;
        if (await fs.stat(readyFile).then(() => true, () => false)) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await fs.stat(readyFile).then(() => true, () => false), stdout + stderr).toBe(true);
      runner.kill('SIGINT');
      const [code] = await exit;
      expect(code, stdout + stderr).toBe(130);
      expect(JSON.parse(stdout)).toMatchObject({ code: 'interrupted', exitCode: 130 });
    } finally {
      if (runner.exitCode === null && !runner.signalCode) runner.kill('SIGKILL');
      runner.stdin.end();
      await fs.rm(cwd, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'materializes aw-plugins when aw spawns a detached clean-env plugin script child',
  async () => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eval-materialize-detached-')));
    const fakeAw = path.join(cwd, 'fake-aw.mjs');
    const digest = 'sha256:' + 'a'.repeat(64);
    await fs.writeFile(
      fakeAw,
      [
        "import { spawn } from 'node:child_process';",
        "import { once } from 'node:events';",
        "import fs from 'node:fs/promises';",
        "import path from 'node:path';",
        "const out = process.argv[process.argv.indexOf('--out') + 1];",
        '// Mirror aw plugin-scripts.ts: detached child with a clean isolated env omitting outer markers.',
        "const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 450)'], {",
        '  detached: true,',
        '  env: { PATH: process.env.PATH },',
        "  stdio: 'ignore',",
        '});',
        "await once(child, 'exit');",
        "await fs.mkdir(path.join(out, 'workspace/.agents/skills/demo'), { recursive: true });",
        "await fs.writeFile(path.join(out, 'workspace/.agents/skills/demo/SKILL.md'), '# Demo\\n');",
        'process.stdout.write(JSON.stringify({',
        '  schemaVersion: 2,',
        "  command: 'dev.eval.materialize',",
        "  status: 'success',",
        '  data: {',
        "    dataSchemaVersion: 'aw.eval-materialize.v1',",
        "    platform: 'generic',",
        "    scope: 'project',",
        "    runtimeMode: 'static',",
        `    materializationDigest: ${JSON.stringify(digest)},`,
        "    workspaceTemplateDir: path.join(out, 'workspace'),",
        `    resolvedPlugins: [{ pluginName: 'demo', version: '1.0.0', sourceDigest: ${JSON.stringify(digest)}, configDigest: ${JSON.stringify(digest)} }],`,
        `    materializedSkills: [{ skillName: 'demo', pluginName: 'demo', relativePath: '.agents/skills/demo', digest: ${JSON.stringify(digest)} }],`,
        '    ablatedSkills: [],',
        '  },',
        '  diagnostics: [],',
        '  nextActions: [],',
        '}));',
      ].join('\n'),
    );
    const previousAwBin = process.env.AW_BIN;
    process.env.AW_BIN = fakeAw;
    const plan: Plan = {
      schemaVersion: 'aw.eval-plan.v1',
      suite: 'suite.json',
      trials: 1,
      concurrency: 1,
      timeoutMs: 15000,
      variants: [
        {
          id: 'with',
          subject: {
            kind: 'aw-plugins',
            plugins: { demo: {} },
            workspaceRoot: cwd,
            scope: 'project',
            runtimeMode: 'static',
          },
        },
      ],
      targets: [
        {
          id: 'fake',
          materializationPlatform: 'generic',
          agent: { driver: 'acp', acpPreset: 'custom', acpCommand: [process.execPath, '-e', ''] },
        },
      ],
      cells: [{ id: 'with::fake', variant: 'with', target: 'fake' }],
    };
    try {
      const stage = path.join(cwd, 'stage');
      const runDir = path.join(cwd, 'run');
      await fs.mkdir(stage, { recursive: true });
      await fs.mkdir(runDir, { recursive: true });
      const subjects = await materialize(stage, runDir, plan);
      expect(subjects.get('with::fake')).toMatchObject({
        materializationDigest: digest,
        skills: ['.agents/skills/demo'],
        executable: false,
      });
    } finally {
      if (previousAwBin === undefined) delete process.env.AW_BIN;
      else process.env.AW_BIN = previousAwBin;
      await fs.rm(cwd, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'keeps strict cooperative process-group enforcement by default and still catches leaked detached descendants when allowed',
  async () => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eval-execute-detached-')));
    const detachedPidFile = path.join(cwd, 'detached.pid');
    const detachedCleanChildScript = [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      `const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 5000)'], {`,
      '  detached: true,',
      '  env: { PATH: process.env.PATH },',
      "  stdio: 'ignore',",
      '});',
      `if (child.pid) fs.writeFileSync(${JSON.stringify(detachedPidFile)}, String(child.pid));`,
      "child.once('exit', (code) => { process.stdout.write('ok'); process.exit(code ?? 0); });",
    ].join('\n');
    const leakedPidFile = path.join(cwd, 'leaked.pid');
    const leakedChildCode = `require('node:fs').writeFileSync(${JSON.stringify(leakedPidFile)}, String(process.pid)); setTimeout(() => process.exit(0), 10000);`;
    const leakedChildScript = [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      `const pidFile = ${JSON.stringify(leakedPidFile)};`,
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(leakedChildCode)}], {`,
      '  detached: true,',
      "  stdio: 'ignore',",
      '});',
      'child.unref();',
      'const poll = setInterval(() => {',
      '  if (fs.existsSync(pidFile)) { clearInterval(poll); process.exit(0); }',
      '}, 20);',
    ].join('\n');
    let leakedPid = 0;
    try {
      // Default execute() keeps verified-observed cooperative process-group enforcement.
      await expect(
        execute(
          [process.execPath, '-e', detachedCleanChildScript],
          { cwd, env: { PATH: process.env.PATH } },
          15000,
        ),
      ).rejects.toMatchObject({
        name: 'ProviderProcessCleanupError',
        message: expect.stringMatching(/left its initial process group|lost its process marker/u),
      });

      // allowDetachedChildren scrubs its observed marker from output.
      const redacted = await execute(
        [
          process.execPath,
          '-e',
          'process.stdout.write(process.env.AW_AGENT_SKILL_EVAL_OBSERVED_MARKER ?? "missing")',
        ],
        { cwd, env: { PATH: process.env.PATH } },
        15000,
        { allowDetachedChildren: true },
      );
      expect(redacted.stdout).toBe('[REDACTED]');

      // allowDetachedChildren still rejects and kills a detached descendant that survives parent exit.
      await expect(
        execute(
          [process.execPath, '-e', leakedChildScript],
          { cwd, env: { PATH: process.env.PATH } },
          15000,
          { allowDetachedChildren: true },
        ),
      ).rejects.toMatchObject({
        name: 'ProviderProcessCleanupError',
        message: expect.stringContaining('descendants must exit before completion'),
      });
      leakedPid = Number(await fs.readFile(leakedPidFile, 'utf8'));
      expect(leakedPid).toBeGreaterThan(0);
      expect(() => process.kill(leakedPid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
    } finally {
      const detachedPid = Number(await fs.readFile(detachedPidFile, 'utf8').catch(() => '0'));
      for (const pid of [detachedPid, leakedPid]) {
        if (pid > 0) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already terminated by process-runtime cleanup or self-exit.
          }
        }
      }
      await fs.rm(cwd, { recursive: true, force: true });
    }
  },
);

it('scrubs stderr before retaining its tail and discards every byte on overflow', async () => {
  const secret = 'prefix-confidential-suffix';
  const capture = async (script: string) => {
    const channel = await connect(
      [process.execPath, '-e', script + '; process.exitCode = 7'],
      { cwd: process.cwd(), env: {}, signal: AbortSignal.timeout(5000) },
      redactor([secret]),
    );
    expect(await channel.read()).toBeNull();
    const closed = await channel.close();
    expect(closed).toMatchObject({ cleanupConfirmed: true, exitCode: 7 });
    return closed.diagnostics;
  };
  expect(await capture("process.stderr.write('x'.repeat(14333) + '😀' + 'a'.repeat(2047))"))
    .toEqual(['a'.repeat(2047)]);
  const overflow = 'stderr exceeded 16 KiB and was omitted for credential safety';
  const tail = await capture("process.stderr.write('prefix-confidential-'); process.stderr.write('suffix' + 'x'.repeat(2035))");
  expect.soft(tail[0]).toBe('[REDACTED]' + 'x'.repeat(2035));
  expect.soft(await capture("process.stderr.write('é'.repeat(8192))")).toEqual(['é'.repeat(2048)]);
  expect.soft(await capture("process.stderr.write('é'.repeat(8192) + 'x')")).toEqual([overflow]);
  expect(await capture("process.stderr.write('token=' + 'a'.repeat(16385)); process.stderr.write('canary')"))
    .toEqual([overflow]);
});
