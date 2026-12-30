import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assertProductDependencies,
  captureCommand,
  CLI_RELEASE_PACKAGES,
  isDirectReleaseEntry,
  isTransientGitNetworkFailure,
  redactReleaseDiagnostic,
  RELEASE_GIT_READ_TIMEOUT_MS,
  retryTransientRead,
  runCommand,
  runReadOnlyReleaseGit,
  runReleaseGit,
} from './common.mjs';

test('streams sanitized diagnostics and keeps only a UTF-8-safe tail on command failure', async (t) => {
  let forwarded = '';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-command-stderr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ack = path.join(dir, 'ack');
  t.mock.method(process.stderr, 'write', (value) => {
    forwarded += value;
    if (value.includes('early diagnostic')) fs.writeFileSync(ack, '');
    return true;
  });
  const secrets = [
    'user:fake-password', 'fake-bearer', 'fake-basic', 'fake-token', 'fake-config',
    'npm_fakeNpmSecret', 'ghp_fakeGitHubSecret', 'github_pat_fakePatSecret',
  ];
  const lines = [
    'https://' + secrets[0] + '@registry.example/pkg',
    'Authorization: Bearer ' + secrets[1], 'authorization: basic ' + secrets[2],
    'Authorization: Token ' + secrets[3], '//registry.example/:_authToken=' + secrets[4],
    ...secrets.slice(5), 'npm error code E503',
  ].join('\n');
  const program = `
    const fs = require('node:fs');
    process.stderr.write('early diagnostic\\nAuthorization: Bear');
    // The parent can acknowledge the first line only while this process is alive.
    const deadline = Date.now() + 5000;
    const timer = setInterval(() => {
      if (!fs.existsSync(process.env.TEST_ACK)) {
        if (Date.now() >= deadline) process.exit(2);
        return;
      }
      clearInterval(timer);
      process.stderr.write('er split-secret\\n');
      process.stderr.write('x '.repeat(128 * 1024) + '\\n');
      process.stderr.write('https://' + 'x'.repeat(256 * 1024) + ':oversized-secret@registry.example/\\n');
      process.stderr.write(('世🙂界\\n').repeat(1800));
      process.stderr.write(process.env.TEST_LINES);
      process.exitCode = 1;
    }, 10);
  `;
  await assert.rejects(runCommand(process.execPath, ['-e', program], { env: { TEST_LINES: lines, TEST_ACK: ack } }), (error) => {
    assert.ok(forwarded.startsWith('early diagnostic\n'));
    for (const secret of [...secrets, 'split-secret', 'oversized-secret']) {
      assert.ok(!forwarded.includes(secret), 'stderr exposed a credential');
    }
    assert.ok(forwarded.includes('@registry.example/pkg'));
    assert.ok(forwarded.endsWith('npm error code E503'));
    const tailBytes = Buffer.byteLength(error.stderr);
    assert.ok(tailBytes <= 16 * 1024 && tailBytes >= 16 * 1024 - 3);
    assert.ok(error.stderr.includes('世🙂界'));
    assert.ok(!error.stderr.includes('\uFFFD'));
    assert.ok(forwarded.endsWith(error.stderr));
    return true;
  });
});

test('redacts adjacent auth credentials and bounded token prefixes without corrupting error diagnostics', async (t) => {
  const secret = 'SUPER_SECRET_JWT_PAYLOAD_98765';
  assert.equal(
    redactReleaseDiagnostic('ERR_PNPM_FETCH_404 NPM_CONFIG_DRY_RUN pnpm_fetch my_npm_token'),
    'ERR_PNPM_FETCH_404 NPM_CONFIG_DRY_RUN pnpm_fetch my_npm_token',
  );
  for (const token of ['npm_secret123', 'ghp_secret123', 'gho_secret123', 'ghu_secret123', 'ghs_secret123', 'ghr_secret123', 'github_pat_secret123']) {
    assert.equal(redactReleaseDiagnostic(`token=${token}`), 'token=<redacted>');
  }
  for (const text of [
    `Authorization failed using Bearer token ${secret}`,
    `HTTP 401: invalid token Bearer ${secret}`,
    `Authorization: Bearer token ${secret}`,
    `Authorization: Token ${secret}`,
    `Basic token ${secret}`,
  ]) {
    assert.ok(!redactReleaseDiagnostic(text).includes(secret), text);
  }
  for (const prose of [
    'npm error Unable to authenticate, your authentication token seems to be invalid.',
    'npm error OIDC token fetch failed',
    'npm error Failed to refresh OIDC token ETIMEDOUT',
    'Invalid token E401 (fetch failed)',
  ]) {
    assert.equal(redactReleaseDiagnostic(prose), prose);
  }

  for (const line of [
    `Authorization failed using Bearer token ${secret}`,
    `HTTP 401: invalid token Bearer ${secret}`,
  ]) {
    await assert.rejects(
      captureCommand(process.execPath, ['-e', `process.stderr.write(${JSON.stringify(`${line}\n`)}); process.exit(1);`]),
      (error) => {
        assert.ok(!error.message.includes(secret), line);
        return true;
      },
    );
  }
  await assert.rejects(
    runCommand(process.execPath, ['-e', 'process.exit(1)', 'Bearer', 'token', secret]),
    (error) => {
      assert.ok(!error.message.includes(secret));
      return true;
    },
  );

  t.mock.method(process.stderr, 'write', () => true);
  for (const [script, expected, forbidden] of [
    [`process.stderr.write('x'.repeat(17000) + ' TLOG_CREATE_ENTRY_ERROR\\n'); process.exit(1);`, '<redacted> TLOG_CREATE_ENTRY_ERROR\n', null],
    [`process.stderr.write('x'.repeat(17000) + ' E403 fetch failed\\n'); process.exit(1);`, '<redacted> E403 fetch failed\n', null],
    [`process.stderr.write('x'.repeat(17000) + ':_authToken= ${secret}\\n'); process.exit(1);`, '<redacted> <redacted>\n', secret],
    [`process.stderr.write('Invalid token E401 (fetch failed)\\n'); process.exit(1);`, 'Invalid token E401 (fetch failed)\n', null],
    [`process.stderr.write('OIDC token fetch failed\\n'); process.exit(1);`, 'OIDC token fetch failed\n', null],
    [`process.stderr.write('Authorization: Bearer\\rnpm error code E503\\n'); process.exit(1);`, 'Authorization: Bearer\rnpm error code E503\n', null],
    [`process.stderr.write('Authorization: Bearer token ${secret}\\n'); process.exit(1);`, 'Authorization: Bearer <redacted> <redacted>\n', secret],
  ]) {
    await assert.rejects(runCommand(process.execPath, ['-e', script]), (error) => {
      assert.equal(error.stderr, expected);
      if (forbidden) assert.ok(!error.stderr.includes(forbidden));
      return true;
    });
  }
});

test('flushes unterminated stderr synchronously on timeout without late writes and drains explicit stderr pipes', async (t) => {
  let written = '';
  t.mock.method(process.stderr, 'write', (chunk) => {
    written += String(chunk);
    return true;
  });

  await assert.rejects(
    runCommand(process.execPath, ['-e', "process.stderr.write('npm error code E503'); setTimeout(() => {}, 5000);"], { timeoutMs: 200 }),
    (error) => {
      assert.equal(error.code, 'ABORT_ERR');
      assert.equal(error.stderr, 'npm error code E503');
      assert.equal(written, 'npm error code E503');
      return true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(written, 'npm error code E503');

  written = '';
  const secret = 'UNTERMINATED_TIMEOUT_SECRET_42';
  await assert.rejects(
    runCommand(process.execPath, ['-e', `process.stderr.write('Authorization: Bearer ${secret}'); setTimeout(() => {}, 5000);`], { timeoutMs: 200 }),
    (error) => {
      assert.equal(error.code, 'ABORT_ERR');
      assert.equal(error.stderr, 'Authorization: Bearer <redacted>');
      assert.ok(!written.includes(secret));
      return true;
    },
  );

  // Explicit stdio pipe with >64 KiB output must be drained rather than deadlocking.
  await runCommand(process.execPath, ['-e', "process.stderr.write('a'.repeat(256 * 1024));"], {
    stdio: ['ignore', 'inherit', 'pipe'],
    timeoutMs: 3000,
  });
  await assert.rejects(
    runCommand(process.execPath, ['-e', "process.stderr.write('npm error code E503'); process.exit(1);"], {
      stdio: ['ignore', 'inherit', 'pipe'],
    }),
    (error) => {
      assert.equal(error.stderr, 'npm error code E503');
      return true;
    },
  );
});

test('allows private @lesliechan721/aw-web-ui only as a workspace build-only devDependency while preserving the 5 public release packages', () => {
  assert.equal(CLI_RELEASE_PACKAGES.length, 5);
  assert.equal(CLI_RELEASE_PACKAGES.some((pkg) => pkg.name === '@lesliechan721/aw-web-ui'), false);

  const cliManifest = {
    name: '@lesliechan721/aw',
    version: '0.1.0',
    dependencies: {
      '@lesliechan721/agent-skill-eval': 'workspace:0.1.0',
      '@lesliechan721/aw-plugin-core': 'workspace:0.1.0',
    },
    optionalDependencies: {
      '@lesliechan721/aw-windows-job-win32-x64': 'workspace:0.1.0',
      '@lesliechan721/aw-windows-job-win32-arm64': 'workspace:0.1.0',
    },
    devDependencies: {
      '@lesliechan721/aw-native-runtime': 'workspace:*',
      '@lesliechan721/aw-process-runtime': 'workspace:*',
      '@lesliechan721/aw-web-ui': 'workspace:*',
    },
  };

  assert.doesNotThrow(() => assertProductDependencies(cliManifest, 'workspace:0.1.0'));
  assert.throws(
    () => assertProductDependencies({
      ...cliManifest,
      dependencies: { '@lesliechan721/aw-plugin-core': '0.1.0', '@lesliechan721/agent-skill-eval': '0.1.0' },
      optionalDependencies: {
        '@lesliechan721/aw-windows-job-win32-x64': '0.1.0',
        '@lesliechan721/aw-windows-job-win32-arm64': '0.1.0',
      },
    }, '0.1.0'),
    /must not depend on @lesliechan721\/aw-native-runtime|must not depend on @lesliechan721\/aw-web-ui/u,
  );
  assert.throws(
    () => assertProductDependencies({
      ...cliManifest,
      devDependencies: { '@lesliechan721/aw-unknown-private': 'workspace:*' },
    }, 'workspace:0.1.0'),
    /must not depend on @lesliechan721\/aw-unknown-private in devDependencies/u,
  );
});

test('timed-out Git reaps a TERM-resistant upload-pack holding its pipes before Node exits', {
  skip: process.platform === 'win32',
}, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-upload-pack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const helper = path.join(dir, 'upload-pack');
  fs.writeFileSync(helper, `trap '' TERM
echo $$ > "$AW_UPLOAD_PACK.pid"
exec sleep 5
`);
  // Measure process exit, since rejecting the promise alone can leave stderr open.
  const program = `
    import assert from 'node:assert/strict';
    import { runReleaseGit } from ${JSON.stringify(new URL('./common.mjs', import.meta.url).href)};
    await assert.rejects(
      runReleaseGit(['ls-remote', '--upload-pack=sh "$AW_UPLOAD_PACK"', '.'], { timeoutMs: 250 }),
      (error) => error.name === 'AbortError' && error.code === 'ABORT_ERR' && error.cause?.name === 'TimeoutError',
    );
  `;
  const start = performance.now();
  execFileSync(process.execPath, ['--input-type=module', '-e', program], {
    env: { ...process.env, AW_UPLOAD_PACK: helper }, timeout: 8_000,
  });
  const elapsed = performance.now() - start;
  const pid = Number(fs.readFileSync(`${helper}.pid`, 'utf8'));
  assert.ok(elapsed < 1_500, `Git timeout kept Node alive for ${Math.round(elapsed)}ms`);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('caller cancellation stops read-only Git without retrying', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled by caller');
  controller.abort(reason);
  await assert.rejects(runReadOnlyReleaseGit(['ls-remote', '.'], {
    signal: controller.signal,
    sleep: async () => assert.fail('caller cancellation must not back off'),
  }), { name: 'AbortError', code: 'ABORT_ERR', cause: reason });
});

test('runReleaseGit forwards timeoutMs and rejects non-read-only commands in runReadOnlyReleaseGit', async () => {
  const seen = [];
  const root = await fs.promises.realpath(process.cwd());
  await runReleaseGit(['status', '--short'], {
    cwd: root,
    timeoutMs: 12_345,
    captureCommand: async (_command, args, callOptions) => {
      seen.push({ args, timeoutMs: callOptions.timeoutMs });
      return { stdout: args[0] === 'rev-parse' ? `${root}\n` : '', stderr: '' };
    },
  });
  assert.deepEqual(seen.map((entry) => entry.timeoutMs), [12_345, 12_345]);

  for (const forbidden of [['push', 'origin', 'HEAD'], ['tag', '-a', 'v1'], ['commit', '-m', 'x'], []]) {
    await assert.rejects(
      runReadOnlyReleaseGit(forbidden, { runGit: async () => assert.fail('write command must not execute') }),
      /only accepts ls-remote or fetch/u,
    );
  }
});

test('invalid timeout and deadline options reject before commands or remote reads start', async () => {
  for (const invalid of [0, -1, NaN, Infinity, null]) {
    for (const field of ['timeoutMs', 'deadlineAt']) {
      const options = { [field]: invalid };
      const expected = new RegExp(field, 'u');
      for (const execute of [captureCommand, runCommand]) {
        await assert.rejects(execute(process.execPath, ['-e', ''], options), expected);
      }
      const unexpected = () => assert.fail('read must not start');
      await assert.rejects(retryTransientRead(unexpected, options), expected);
      await assert.rejects(runReadOnlyReleaseGit(['fetch'], { ...options, runGit: unexpected }), expected);
    }
    await assert.rejects(runReadOnlyReleaseGit(['ls-remote'], {
      gitReadTimeoutMs: invalid, runGit: () => assert.fail('git must not start'),
    }), /timeoutMs/iu);
  }
});

test('insufficient time for backoff preserves the original error without sleeping or logging', async () => {
  const failure = new Error('SSL connection timeout');
  for (const remaining of [99, 100]) {
    let now = 1000;
    const events = [];
    await assert.rejects(retryTransientRead(async () => { throw failure; }, {
      now: () => now, deadlineAt: now + remaining, delaysMs: [100], isRetryable: () => true,
      sleep: async (ms) => { events.push(ms); now += ms; },
      onRetry: () => events.push('retry'),
    }), (error) => error === failure);
    assert.deepEqual(events, []);
  }
});

test('explicit Git HTTP 4xx refusals override generic RPC failures except for 429', () => {
  for (let status = 400; status < 500; status += 1) {
    for (const reason of [`HTTP ${status}`, `HTTP status ${status}`, `The requested URL returned error: ${status}`]) {
      assert.equal(isTransientGitNetworkFailure(new Error(`RPC failed; ${reason}`)), status === 429, reason);
    }
  }
});

test('runReadOnlyReleaseGit retries only transient network failures within timeout and deadline', async () => {
  for (const transient of [
    new Error("fatal: unable to access 'https://github.com/o/r/': SSL connection timeout"),
    new Error('fatal: unable to access: Could not resolve host: github.com'),
    new Error('fatal: unable to access: The requested URL returned error: 503'),
    new Error('fatal: unable to access: The requested URL returned error: 429'),
    new Error("fatal: Couldn't connect to server"),
    new Error('Failed to connect to example.invalid port 443'),
    new Error('transfer closed with 466 bytes remaining to read'),
    new Error('error: RPC failed; curl 56 Recv failure: Connection reset by peer'),
    Object.assign(new Error('aborted'), { code: 'ABORT_ERR', name: 'AbortError' }),
  ]) {
    assert.equal(isTransientGitNetworkFailure(transient), true, transient.message);
  }
  for (const permanent of [
    new Error('fatal: Authentication failed for https://github.com/o/r/'),
    new Error('fatal: Authentication failed after connection timed out'),
    new Error('fatal: unable to access: The requested URL returned error: 403'),
    new Error('fatal: unable to access: The requested URL returned error: 403 (SSL connection timeout)'),
    new Error('fatal: repository not found'),
    new Error('Completion query unavailable'),
  ]) {
    assert.equal(isTransientGitNetworkFailure(permanent), false, permanent.message);
  }

  let calls = 0;
  const delays = [];
  const timeouts = [];
  const logs = [];
  const recovered = await runReadOnlyReleaseGit(['ls-remote', 'origin', 'refs/tags/cli-v1.0.0'], {
    gitRetryDelaysMs: [100, 250],
    sleep: async (ms) => { delays.push(ms); },
    log: (line) => { logs.push(line); },
    runGit: async (_args, callOptions) => {
      calls += 1;
      timeouts.push(callOptions.timeoutMs);
      if (calls < 3) {
        throw new Error("fatal: unable to access 'https://x-access-token:ghp_secret123@github.com/o/r/': SSL connection timeout");
      }
      return { stdout: 'abc\trefs/tags/cli-v1.0.0\n', stderr: '' };
    },
  });
  assert.equal(recovered.stdout, 'abc\trefs/tags/cli-v1.0.0\n');
  assert.equal(calls, 3);
  assert.deepEqual(delays, [100, 250]);
  assert.deepEqual(timeouts, [RELEASE_GIT_READ_TIMEOUT_MS, RELEASE_GIT_READ_TIMEOUT_MS, RELEASE_GIT_READ_TIMEOUT_MS]);
  assert.equal(logs.length, 2);
  assert.ok(logs.every((line) => !line.includes('ghp_secret123')));

  // Non-transient error stops immediately on first attempt.
  let permanentCalls = 0;
  await assert.rejects(
    runReadOnlyReleaseGit(['ls-remote', 'origin', 'refs/tags/cli-v1.0.0'], {
      gitRetryDelaysMs: [100, 250],
      sleep: async () => assert.fail('must not retry permanent errors'),
      log() {},
      runGit: async () => {
        permanentCalls += 1;
        throw new Error('fatal: Authentication failed');
      },
    }),
    /Authentication failed/u,
  );
  assert.equal(permanentCalls, 1);

  // Deadline caps per-attempt timeout and stops retrying once exhausted.
  let now = 1000;
  let deadlineCalls = 0;
  const deadlineTimeouts = [];
  await assert.rejects(
    runReadOnlyReleaseGit(['fetch', '--no-tags', 'origin', 'refs/tags/v1:refs/tags/v1'], {
      now: () => now,
      deadlineAt: 1050,
      gitReadTimeoutMs: 45_000,
      gitRetryDelaysMs: [30, 30],
      sleep: async (ms) => { now += ms; },
      log() {},
      runGit: async (_args, callOptions) => {
        deadlineCalls += 1;
        deadlineTimeouts.push(callOptions.timeoutMs);
        now += 15;
        throw new Error('fatal: unable to access: SSL connection timeout');
      },
    }),
    /SSL connection timeout/u,
  );
  assert.equal(deadlineCalls, 2);
  assert.deepEqual(deadlineTimeouts, [50, 5]);
});

test('release CLI scripts execute instead of exiting silently when invoked through symlinks and stay inert when imported', (t) => {
  const releaseDir = path.dirname(fileURLToPath(import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-release-entry-symlink-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const linkedReleaseDir = path.join(dir, 'linked-release');
  fs.symlinkSync(releaseDir, linkedReleaseDir, process.platform === 'win32' ? 'junction' : 'dir');

  const cases = [
    ['actions-release.mjs', ['--invalid-entry-probe'], /Expected beta, source, inspect, prepare, unpack, or publish\./u],
    ['candidate-smoke.mjs', ['--invalid-entry-probe'], /Invalid candidate smoke argument/u],
    ['install-local-tarball.mjs', ['1', '2', '3', '4', '5', '6'], /Too many arguments/u],
    ['pack-cli.mjs', ['--invalid-entry-probe'], /Unknown argument/u],
    ['release.mjs', ['--invalid-entry-probe'], /Release channel must be/u],
  ];

  for (const [scriptName, args, expectedError] of cases) {
    const linkedPath = path.join(linkedReleaseDir, scriptName);
    const result = spawnSync(process.execPath, [linkedPath, ...args], { encoding: 'utf8' });
    assert.equal(result.error, undefined, `${scriptName}: spawn failed`);
    assert.equal(result.status, 1, `${scriptName}: expected exit 1 through symlinked dir, got ${result.status} (stderr=${JSON.stringify(result.stderr)})`);
    assert.match(result.stderr, expectedError, `${scriptName}: expected CLI validation error through symlinked dir`);
  }

  if (process.platform !== 'win32') {
    const renamedLink = path.join(dir, 'renamed-actions-entry.mjs');
    fs.symlinkSync(path.join(releaseDir, 'actions-release.mjs'), renamedLink);
    const direct = spawnSync(process.execPath, [renamedLink, '--invalid-entry-probe'], { encoding: 'utf8' });
    assert.equal(direct.error, undefined);
    assert.equal(direct.status, 1, `expected exit 1 through renamed file symlink, got ${direct.status}`);
    assert.match(direct.stderr, /Expected beta, source, inspect, prepare, unpack, or publish\./u);
  }

  const importer = path.join(dir, 'importer.mjs');
  fs.writeFileSync(importer, [
    ...cases.map(([scriptName]) => `import ${JSON.stringify(pathToFileURL(path.join(linkedReleaseDir, scriptName)).href)};`),
    `console.log('IMPORTED_OK');`,
  ].join('\n'));
  const imported = spawnSync(process.execPath, [importer, '--invalid-entry-probe'], { encoding: 'utf8' });
  assert.equal(imported.error, undefined);
  assert.equal(imported.status, 0, `expected inert import exit 0, got ${imported.status} (stderr=${JSON.stringify(imported.stderr)})`);
  assert.equal(imported.stdout.trim(), 'IMPORTED_OK');
  assert.equal(imported.stderr, '');

  for (const [label, target] of [
    ['real path', path.join(releaseDir, 'actions-release.mjs')],
    ['symlinked dir path', path.join(linkedReleaseDir, 'actions-release.mjs')],
    ['file URL', pathToFileURL(path.join(linkedReleaseDir, 'actions-release.mjs')).href],
    ...(process.platform !== 'win32' ? [['renamed file symlink', path.join(dir, 'renamed-actions-entry.mjs')]] : []),
  ]) {
    const evalImported = spawnSync(
      process.execPath,
      [
        '-e', `import(process.argv[1].startsWith('file:')
          ? process.argv[1]
          : require('node:url').pathToFileURL(process.argv[1]).href
        ).then(() => console.log("EVAL_IMPORT_OK"))`, target, '--invalid-entry-probe',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(evalImported.error, undefined, `eval import (${label}): spawn failed`);
    assert.equal(evalImported.status, 0, `eval import (${label}): expected exit 0, got ${evalImported.status} (stderr=${JSON.stringify(evalImported.stderr)})`);
    assert.equal(evalImported.stdout.trim(), 'EVAL_IMPORT_OK', `eval import (${label}): expected clean stdout`);
    assert.equal(evalImported.stderr, '', `eval import (${label}): expected empty stderr`);
  }
});

test('isDirectReleaseEntry honors import.meta.main, blocks eval fallback, normalizes POSIX/Win32 symlinks, and rejects mismatched targets', () => {
  let realpathCalls = 0;
  const countingRealpath = (target) => {
    realpathCalls += 1;
    return target;
  };
  assert.equal(isDirectReleaseEntry({ url: 'file:///repo/scripts/release/actions-release.mjs', main: true }, { argv1: '/unrelated.mjs', realpathSync: countingRealpath }), true);
  assert.equal(isDirectReleaseEntry({ url: 'file:///repo/scripts/release/actions-release.mjs', main: false }, { argv1: '/repo/scripts/release/actions-release.mjs', realpathSync: countingRealpath }), false);
  assert.equal(isDirectReleaseEntry({ url: 'file:///repo/scripts/release/actions-release.mjs' }, { argv1: '/repo/scripts/release/actions-release.mjs', execArgv: ['-e', 'import(process.argv[1])'], pathApi: path.posix, realpathSync: countingRealpath }), false);
  assert.equal(isDirectReleaseEntry({ url: 'file:///repo/scripts/release/actions-release.mjs' }, { argv1: '/repo/scripts/release/actions-release.mjs', execArgv: ['--eval=import(process.argv[1])'], pathApi: path.posix, realpathSync: countingRealpath }), false);
  assert.equal(isDirectReleaseEntry({ url: 'file:///repo/scripts/release/actions-release.mjs' }, { argv1: '/repo/scripts/release/actions-release.mjs', execArgv: ['-r', './preload.cjs', '-pe', 'import(process.argv[1])'], pathApi: path.posix, realpathSync: countingRealpath }), false);
  assert.equal(isDirectReleaseEntry({ url: 'file:///repo/scripts/release/actions-release.mjs' }, { argv1: '/repo/scripts/release/actions-release.mjs', execArgv: ['--print', 'import(process.argv[1])'], pathApi: path.posix, realpathSync: countingRealpath }), false);
  assert.equal(isDirectReleaseEntry('file:///repo/scripts/release/actions-release.mjs', { argv1: undefined, execArgv: [], pathApi: path.posix, realpathSync: countingRealpath }), false);
  assert.equal(isDirectReleaseEntry('file:///repo/scripts/release/actions-release.mjs', { argv1: '', execArgv: [], pathApi: path.posix, realpathSync: countingRealpath }), false);
  assert.equal(isDirectReleaseEntry('file:///repo/scripts/release/actions-release.mjs', { argv1: null, execArgv: [], pathApi: path.posix, realpathSync: countingRealpath }), false);
  assert.equal(realpathCalls, 0);

  // Value-taking execArgv flag with value '-e' must not falsely classify direct execution as eval
  assert.equal(
    isDirectReleaseEntry(
      { url: 'file:///repo/scripts/release/actions-release.mjs' },
      { argv1: '/repo/scripts/release/actions-release.mjs', execArgv: ['-r', '-e'], pathApi: path.posix, realpathSync: (target) => target },
    ),
    true,
  );

  // POSIX symlinked root (e.g. macOS /var -> /private/var)
  const posixRealpath = (target) => (target.startsWith('/var/') ? `/private${target}` : target);
  assert.equal(
    isDirectReleaseEntry(
      'file:///private/var/repo/scripts/release/actions-release.mjs',
      { argv1: '/var/repo/scripts/release/actions-release.mjs', execArgv: [], pathApi: path.posix, realpathSync: posixRealpath },
    ),
    true,
  );
  assert.equal(
    isDirectReleaseEntry(
      'file:///private/var/repo/scripts/release/actions-release.mjs',
      { argv1: '/var/repo/scripts/release/release.mjs', execArgv: [], pathApi: path.posix, realpathSync: posixRealpath },
    ),
    false,
  );

  // Windows junction, canonical drive casing, cross-drive, UNC, and ..foo sibling directory via realpathSync.native
  const winNativeMap = new Map([
    ['C:\\repo\\scripts\\release\\actions-release.mjs', 'C:\\repo\\scripts\\release\\actions-release.mjs'],
    ['C:\\junction\\actions-release.mjs', 'C:\\repo\\scripts\\release\\actions-release.mjs'],
    ['c:\\repo\\scripts\\release\\actions-release.mjs', 'C:\\repo\\scripts\\release\\actions-release.mjs'],
    ['D:\\repo\\scripts\\release\\actions-release.mjs', 'D:\\repo\\scripts\\release\\actions-release.mjs'],
    ['C:\\repo\\..foo\\actions-release.mjs', 'C:\\repo\\..foo\\actions-release.mjs'],
    ['\\\\server\\share\\scripts\\release\\actions-release.mjs', '\\\\server\\share\\scripts\\release\\actions-release.mjs'],
    ['C:\\junction\\other.mjs', 'C:\\repo\\scripts\\release\\other.mjs'],
  ]);
  const winRealpath = Object.assign(
    () => { throw new Error('expected native realpath'); },
    { native: (target) => {
      if (!winNativeMap.has(target)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return winNativeMap.get(target);
    } },
  );
  assert.equal(
    isDirectReleaseEntry(
      'file:///C:/repo/scripts/release/actions-release.mjs',
      { argv1: 'C:\\junction\\actions-release.mjs', execArgv: [], pathApi: path.win32, realpathSync: winRealpath },
    ),
    true,
  );
  assert.equal(
    isDirectReleaseEntry(
      'file:///C:/repo/scripts/release/actions-release.mjs',
      { argv1: 'c:\\repo\\scripts\\release\\actions-release.mjs', execArgv: [], pathApi: path.win32, realpathSync: winRealpath },
    ),
    true,
  );
  assert.equal(
    isDirectReleaseEntry(
      'file:///C:/repo/scripts/release/actions-release.mjs',
      { argv1: 'D:\\repo\\scripts\\release\\actions-release.mjs', execArgv: [], pathApi: path.win32, realpathSync: winRealpath },
    ),
    false,
  );
  assert.equal(
    isDirectReleaseEntry(
      'file:///C:/repo/..foo/actions-release.mjs',
      { argv1: 'C:\\repo\\..foo\\actions-release.mjs', execArgv: [], pathApi: path.win32, realpathSync: winRealpath },
    ),
    true,
  );
  assert.equal(
    isDirectReleaseEntry(
      'file://server/share/scripts/release/actions-release.mjs',
      { argv1: '\\\\server\\share\\scripts\\release\\actions-release.mjs', execArgv: [], pathApi: path.win32, realpathSync: winRealpath },
    ),
    true,
  );
  assert.equal(
    isDirectReleaseEntry(
      'file:///C:/repo/scripts/release/actions-release.mjs',
      { argv1: 'C:\\junction\\other.mjs', execArgv: [], pathApi: path.win32, realpathSync: winRealpath },
    ),
    false,
  );

  // Native realpath failure falls back to JS realpathSync; broken symlink falls back to lexical path and returns false
  const fallbackRealpath = Object.assign(
    (target) => {
      if (target === '/tmp/broken-link.mjs') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return target.replace(/^\/link\//u, '/real/');
    },
    { native: () => { throw Object.assign(new Error('ENOTSUP'), { code: 'ENOTSUP' }); } },
  );
  assert.equal(
    isDirectReleaseEntry(
      'file:///real/scripts/release/release.mjs',
      { argv1: '/link/scripts/release/release.mjs', execArgv: [], pathApi: path.posix, realpathSync: fallbackRealpath },
    ),
    true,
  );
  assert.equal(
    isDirectReleaseEntry(
      'file:///real/scripts/release/release.mjs',
      { argv1: '/tmp/broken-link.mjs', execArgv: [], pathApi: path.posix, realpathSync: fallbackRealpath },
    ),
    false,
  );

  // When realpath throws for both paths, identical lexical paths still match while distinct paths do not
  const failingRealpath = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  assert.equal(
    isDirectReleaseEntry(
      'file:///repo/scripts/release/pack-cli.mjs',
      { argv1: '/repo/scripts/release/../release/pack-cli.mjs', execArgv: [], pathApi: path.posix, realpathSync: failingRealpath },
    ),
    true,
  );
  assert.equal(
    isDirectReleaseEntry(
      'file:///repo/scripts/release/pack-cli.mjs',
      { argv1: '/repo/scripts/release/other.mjs', execArgv: [], pathApi: path.posix, realpathSync: failingRealpath },
    ),
    false,
  );
});
