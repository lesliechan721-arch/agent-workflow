import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertProductDependencies,
  captureCommand,
  CLI_RELEASE_PACKAGES,
  redactReleaseDiagnostic,
  runCommand,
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
