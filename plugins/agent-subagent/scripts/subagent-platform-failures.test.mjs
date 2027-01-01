import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { useWindowsNativeFixture, windowsNativeSpawn } from './fixtures/windows-native-host.mjs';
import { createWindowsOperation } from './fixtures/windows-powershell.mjs';
import * as qualification from './fixtures/windows-qualification.mjs';
import { safeError } from '../commands/scripts/runtime/contracts.mjs';
import { resolveProbeExecutable, runProbeProcess } from '../commands/scripts/introspection/process.mjs';

// Replace only the native host boundary before the runtime captures execFile.
// This file runs in its own Node test process; the native platform tests use the
// real host. The same runtime instance observes failure, recovery, and caching.
let executeNative;
useWindowsNativeFixture();
const originalExecFile = childProcess.execFile;
const originalSpawn = childProcess.spawn;
const hostPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
const hostIsWindows = process.platform === 'win32';
const originalToNamespacedPath = path.win32.toNamespacedPath;
const originalMkdtemp = fs.mkdtemp;
const windowsNamespacePrefix = '\\\\?\\';
const pluginRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const excludedNamespaceRoots = [...new Set([pluginRoot, realpathSync(pluginRoot)])];

function isInsideAnyRoot(candidate, roots) {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) return false;
  return roots.some((root) => candidate === root || candidate.startsWith(`${root}${path.sep}`));
}

let api;
try {
  childProcess.execFile = Object.assign(() => {}, { [promisify.custom]: (...args) => executeNative(...args) });
  childProcess.spawn = windowsNativeSpawn((...args) => executeNative(...args), originalSpawn);
  syncBuiltinESMExports();
  api = await import('../commands/scripts/runtime/platform.mjs');
} finally {
  childProcess.execFile = originalExecFile;
  childProcess.spawn = originalSpawn;
  syncBuiltinESMExports();
}

function windowsHostFixture(t, execute) {
  const systemRootKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'systemroot') ?? 'SystemRoot';
  const systemRoot = process.env[systemRootKey];
  t.after(() => {
    Object.defineProperty(process, 'platform', hostPlatformDescriptor);
    if (systemRoot === undefined) delete process.env[systemRootKey];
    else process.env[systemRootKey] = systemRoot;
    path.win32.toNamespacedPath = originalToNamespacedPath;
    fs.mkdtemp = originalMkdtemp;
  });
  Object.defineProperty(process, 'platform', { ...hostPlatformDescriptor, value: 'win32' });
  process.env[systemRootKey] = path.resolve(os.tmpdir(), 'aw-test-windows-system');
  if (!hostIsWindows) {
    const tempRoots = [...new Set([path.resolve(os.tmpdir()), realpathSync(os.tmpdir())])];
    const shouldNamespace = (candidate) => isInsideAnyRoot(candidate, tempRoots) && !isInsideAnyRoot(candidate, excludedNamespaceRoots);
    // Patch path.win32 rather than POSIX path: Node 22.0.0 fs/promises invokes
    // path.toNamespacedPath (path.posix) internally on Linux/macOS.
    path.win32.toNamespacedPath = (value) => {
      if (typeof value === 'string' && !value.startsWith(windowsNamespacePrefix) && shouldNamespace(value)) {
        return `${windowsNamespacePrefix}${value}`;
      }
      return originalToNamespacedPath.call(path.win32, value);
    };
    fs.mkdtemp = async (prefix, ...options) => {
      if (typeof prefix === 'string' && prefix.startsWith(windowsNamespacePrefix)) {
        const ordinaryPrefix = prefix.slice(windowsNamespacePrefix.length);
        if (shouldNamespace(ordinaryPrefix)) {
          const created = await originalMkdtemp.call(fs, ordinaryPrefix, ...options);
          return `${windowsNamespacePrefix}${created}`;
        }
      }
      return originalMkdtemp.call(fs, prefix, ...options);
    };
  }
  executeNative = execute;
  return api;
}

// Test Value Gate: a package-manager installation may link its declared bin directory.
test('Windows task launch resolves a linked pnpm package and verifies the canonical bin', async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-pnpm-shim-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, 'store', 'fixture-cli');
  const packageLink = path.join(root, 'node_modules', 'fixture-cli');
  const packageJson = path.join(packageRoot, 'package.json');
  const entrypoint = path.join(packageRoot, 'cli.js');
  const shim = path.join(root, 'fixture.cmd');
  const node = path.join(root, 'node.exe');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.mkdir(path.dirname(packageLink));
  await fs.symlink(packageRoot, packageLink, process.platform === 'win32' ? 'junction' : 'dir');
  await fs.writeFile(packageJson, JSON.stringify({ name: 'fixture-cli', bin: { fixture: 'cli.js' } }));
  await fs.writeFile(entrypoint, '');
  await fs.writeFile(node, '');
  await fs.writeFile(shim, [
    '@SETLOCAL', '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\fixture-cli\\cli.js" %*',
    ') ELSE (', '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
    '  node  "%~dp0\\node_modules\\fixture-cli\\cli.js" %*', ')', '',
  ].join('\r\n'));
  const api = windowsHostFixture(t, async () => ({ result: true }));
  const options = { cwd: root, env: {}, packageName: 'fixture-cli', binName: 'fixture' };
  const invocation = await api.resolveSafeCommand(shim, ['argument with spaces'], options);
  assert.equal(invocation.command, await fs.realpath(node));
  assert.deepEqual(invocation.args, [await fs.realpath(entrypoint), 'argument with spaces']);
  await fs.writeFile(packageJson, JSON.stringify({ name: 'fixture-cli', bin: { fixture: 'other.js' } }));
  await assert.rejects(api.resolveSafeCommand(shim, [], options), { code: 'executableShimUnsupported' });
});

// Test Value Gate: pnpm can put its declared bin behind a package junction.
// Probe with real files and Node, including the trailing separator in %~dp0.
test('a Windows pnpm probe runs only the declared bin behind a package link', async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-pnpm-probe-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, 'store', 'fixture-cli');
  const packageLink = path.join(root, 'node_modules', '@fixture', 'cli');
  const bin = path.join(root, 'node_modules', '.bin');
  const dependencies = path.join(bin, 'fixture-dependencies');
  const shim = path.join(bin, 'fixture.cmd');
  const metadata = path.join(packageRoot, 'package.json');
  const entrypoint = path.join(packageRoot, 'bin', 'cli.cjs');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.mkdir(path.dirname(entrypoint), { recursive: true });
  await fs.mkdir(path.dirname(packageLink), { recursive: true });
  await fs.mkdir(path.join(dependencies, 'probe-dependency'), { recursive: true });
  await fs.symlink(packageRoot, packageLink, linkType);
  await fs.writeFile(path.join(dependencies, 'probe-dependency', 'index.js'), 'module.exports = "found";');
  await fs.writeFile(metadata, JSON.stringify({ name: '@fixture/cli', bin: { fixture: 'bin/cli.cjs' } }));
  await fs.writeFile(entrypoint, 'console.log(JSON.stringify([require("probe-dependency"), ...process.argv.slice(2)]));');
  const nodePath = '%~dp0fixture-dependencies';
  const target = '..\\@fixture\\cli\\bin\\cli.cjs';
  const options = { cwd: root, platform: 'win32', packageName: '@fixture/cli', binName: 'fixture',
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:path|node_path)$/i.test(key))), PATH: bin } };
  const args = ['中文', '& echo injected > unwanted'];
  for (const dp0 of ['%~dp0\\', '%~dp0']) {
    await fs.writeFile(shim, [
      '@SETLOCAL', '@IF NOT DEFINED NODE_PATH (', `  @SET "NODE_PATH=${nodePath}"`, ') ELSE (',
      `  @SET "NODE_PATH=${nodePath};%NODE_PATH%"`, ')', `@IF EXIST "${dp0}node.exe" (`,
      `  "${dp0}node.exe"  "${dp0}${target}" %*`,
      ') ELSE (', '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
      `  node  "${dp0}${target}" %*`, ')', '',
    ].join('\r\n'));
    const invocation = await resolveProbeExecutable('fixture', args, options);
    assert.equal(invocation.command, process.execPath);
    const result = await runProbeProcess(invocation, options);
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(JSON.parse(result.stdout), ['found', ...args]);
    await assert.rejects(fs.stat(path.join(root, 'unwanted')), { code: 'ENOENT' });
  }
  await assert.rejects(resolveProbeExecutable('fixture', [], { ...options, packageName: 'different' }),
    { code: 'executableShimUnsupported' });
  await fs.writeFile(metadata, JSON.stringify({ name: '@fixture/cli', bin: { fixture: 'other.cjs' } }));
  await assert.rejects(resolveProbeExecutable('fixture', [], options), { code: 'executableShimUnsupported' });
  await fs.writeFile(metadata, JSON.stringify({ name: '@fixture/cli', bin: { fixture: 'bin/cli.cjs' } }));
  const redirected = path.join(root, 'redirected-bin');
  await fs.rename(path.dirname(entrypoint), redirected);
  await fs.symlink(redirected, path.dirname(entrypoint), linkType);
  await assert.rejects(resolveProbeExecutable('fixture', [], options), { code: 'executableShimUnsupported' });
});

const sourceIdentity = { sourceId: 'fixture', sourceIdentity: 'sha256:' + 'a'.repeat(64), pluginId: 'fixture/agent-subagent', pluginName: 'agent-subagent',
  pluginVersion: '1.0.0', platform: 'codex', sourceContentDigest: 'sha256:' + 'b'.repeat(64) };

async function ownedExecution(root, owner, id, overrides = {}) {
  const executionId = id.repeat(2);
  const entryDirectory = path.join(root, id);
  const containerDirectory = path.join(entryDirectory, 'executions');
  const directory = path.join(containerDirectory, executionId);
  await fs.mkdir(directory, { recursive: true });
  for (const part of ['events', 'outbox', 'gaps', 'adapter']) await fs.mkdir(path.join(directory, part));
  const meta = { schema: 8, id, key: 'd'.repeat(22), name: 'fixture', executionId, installedIdentity: sourceIdentity,
    workspace: root, executor: 'fixture', communication: true, createdAt: Date.now(),
    token: 'e'.repeat(48), owner, processes: [], terminalAt: Date.now(), ...overrides };
  const { key, name, installedIdentity, workspace, executor, createdAt } = meta;
  await fs.writeFile(path.join(entryDirectory, 'current.json'), JSON.stringify({ schema: 8, id, key, name, installedIdentity, owner, executionId, workspace, executor, createdAt, updatedAt: createdAt }));
  await fs.writeFile(path.join(directory, 'owner.json'), JSON.stringify(meta));
  return { directory, entryDirectory, containerDirectory, meta, handle: `aw8-${id}-${key}` };
}

// Test Value Gate: one transient identity failure must not poison later callers,
// and identity host failures must retain only safe redacted execution diagnostics.
// Concurrent callers share the attempt, while successful identity reads stay cached.
test('identity initialization recovers after a shared native failure', async (t) => {
  const secret = 'PRIVATE_HOST_INPUT';
  const diagnosticCases = [
    { error: { code: 'ENOENT' }, reason: 'launchFailed', systemCode: 'ENOENT' },
    { error: { code: 7, signal: null, killed: false }, reason: 'processExit', exitCode: 7 },
    { error: { code: null, signal: 'SIGTERM', killed: true }, reason: 'timeout', signal: 'SIGTERM', killed: true },
    { error: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }, reason: 'outputLimit', systemCode: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true },
    { error: { code: secret, signal: secret }, reason: 'executionFailed' },
  ];
  let selectedDiagnostic = null;
  const failure = new Error('private host diagnostic');
  let calls = 0; let rejectFirst;
  let output = '"本机\\用户","S-1-5-21-123-456-789-1001"\r\n';
  const api = await windowsHostFixture(t, async (command, args, options) => {
    assert.equal(command, path.join(process.env[Object.keys(process.env).find((key) => key.toLowerCase() === 'systemroot')], 'System32', 'whoami.exe'));
    assert.deepEqual(args, ['/user', '/fo', 'csv', '/nh']);
    assert.equal(options.shell, false);
    assert.equal(options.timeout, 15000);
    if (selectedDiagnostic) {
      throw Object.assign(new Error(secret), { cmd: secret, stdout: secret, stderr: secret, ...selectedDiagnostic.error });
    }
    calls++;
    if (calls === 1) return new Promise((resolve, reject) => { rejectFirst = reject; });
    return { stdout: output };
  });
  assert.equal(Object.hasOwn(api, 'windowsOperation'), false, 'Production platform.mjs must not ship the test-only PowerShell helper.');
  for (const scenario of diagnosticCases) {
    selectedDiagnostic = scenario;
    await assert.rejects(api.currentUserIdentity(), (error) => {
      assert.equal(error.code, 'platformOperationFailed');
      const identity = { operation: 'identity', reason: scenario.reason };
      assert.deepEqual(error.nativeFailure, { ...identity, exitCode: scenario.exitCode ?? null });
      assert.deepEqual(qualification.qualificationFailureDetails(error), {
        nativeFailure: { ...identity, ...(Number.isSafeInteger(scenario.exitCode) ? { exitCode: scenario.exitCode } : {}) },
      });
      const exposed = safeError(error);
      assert.equal(JSON.stringify(exposed).includes(secret), false);
      const details = JSON.parse(exposed.message.slice(exposed.message.indexOf('{')));
      assert.equal(details.operation, 'identity');
      assert.equal(details.phase, 'execute');
      assert.equal(details.reason, scenario.reason);
      assert.equal(details.timeoutMs, 15000);
      assert.ok(Number.isSafeInteger(details.elapsedMs) && details.elapsedMs >= 0);
      assert.equal(details.exitCode, scenario.exitCode ?? null);
      assert.equal(details.systemCode, scenario.systemCode ?? null);
      assert.equal(details.signal, scenario.signal ?? null);
      assert.equal(details.killed, scenario.killed ?? false);
      assert.ok(Buffer.byteLength(exposed.message) < 768);
      return true;
    });
  }
  selectedDiagnostic = null;
  const first = api.currentUserIdentity();
  const concurrent = api.currentUserIdentity();
  const rejected = Promise.all([
    assert.rejects(first, { code: 'platformOperationFailed' }),
    assert.rejects(concurrent, { code: 'platformOperationFailed' }),
  ]);
  rejectFirst(failure);
  await rejected;
  for (const invalid of ['', 'S-1-5-21-123-456-789-1001', '"account","not-a-sid"', `${output}${output}`]) {
    output = invalid;
    await assert.rejects(api.currentUserIdentity(), { code: 'userIdentityUnavailable' });
  }
  output = '"本机\\用户","S-1-5-21-123-456-789-1001"\r\n';
  const [owner, other] = await Promise.all([api.currentUserIdentity(), api.currentUserIdentity()]);
  assert.deepEqual(owner, { kind: 'windows', sid: 'S-1-5-21-123-456-789-1001' });
  owner.sid = 'changed';
  assert.equal((await api.currentUserIdentity()).sid, other.sid);
  assert.equal(calls, 6);
});

// Test Value Gate: the Windows PowerShell test oracle must close stdin,
// skip JSON input decoding when empty, retry at most one cold-start timeout
// (never after warm-up, including concurrent warm-up), and redact failures.
test('Windows PowerShell test helper retries one cold-start timeout, skips empty input, and redacts failures', async (t) => {
  const secret = 'PRIVATE_HOST_INPUT';
  windowsHostFixture(t, async () => assert.fail('Unexpected direct host execution.'));
  const previousModulePaths = {
    PSModulePath: process.env.PSModulePath,
    winPSModulePath: process.env.winPSModulePath,
    AW_SUBAGENT_PLATFORM_INPUT: process.env.AW_SUBAGENT_PLATFORM_INPUT,
  };
  process.env.PSModulePath = 'foreign-ps7-modules';
  process.env.winPSModulePath = 'foreign-winps-modules';
  process.env.AW_SUBAGENT_PLATFORM_INPUT = 'stale-input';
  t.after(() => {
    for (const [key, value] of Object.entries(previousModulePaths)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  // 1. Cold-start timeout retries once, succeeds, closes stdin, then warm timeout fails without retry.
  let warmCalls = 0;
  let stdinClosed = 0;
  const recorded = [];
  const warmHelper = createWindowsOperation({
    execute: (_command, args, options) => {
      warmCalls++;
      recorded.push({ args, env: options.env, timeout: options.timeout });
      const promise = (async () => {
        if (warmCalls === 1) throw Object.assign(new Error(secret), { code: null, signal: 'SIGTERM', killed: true });
        if (warmCalls === 2) return { stdout: '"S-1-5-21-1"' };
        if (warmCalls === 3) return { stdout: 'true' };
        throw Object.assign(new Error(secret), { code: null, signal: 'SIGTERM', killed: true });
      })();
      promise.child = { stdin: { end: () => { stdinClosed++; } } };
      return promise;
    },
  });
  assert.equal(await warmHelper('Write-Output \'"S-1-5-21-1"\'', {}, 'identity'), 'S-1-5-21-1');
  assert.equal(warmCalls, 2);
  assert.equal(stdinClosed, 2);
  assert.deepEqual(recorded[0].args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
  assert.equal(Buffer.from(recorded[0].args.at(-1), 'base64').toString('utf16le').includes('ConvertFrom-Json'), false);
  assert.equal(recorded[0].env.AW_SUBAGENT_PLATFORM_INPUT, undefined);
  assert.equal(Object.keys(recorded[0].env).some((name) => /^(?:win)?psmodulepath$/i.test(name)), false);
  assert.ok(recorded[0].timeout > 15000 && recorded[0].timeout <= 30000);

  assert.equal(await warmHelper('$true | ConvertTo-Json -Compress', { target: 'C:\\demo' }, 'acl'), true);
  assert.equal(warmCalls, 3);
  assert.equal(Buffer.from(recorded[2].args.at(-1), 'base64').toString('utf16le').includes('ConvertFrom-Json'), true);
  assert.deepEqual(JSON.parse(Buffer.from(recorded[2].env.AW_SUBAGENT_PLATFORM_INPUT, 'base64').toString('utf8')), { target: 'C:\\demo' });

  await assert.rejects(warmHelper('hang'), (error) => {
    assert.equal(error.code, 'platformOperationFailed');
    const details = JSON.parse(safeError(error).message.slice(safeError(error).message.indexOf('{')));
    assert.equal(details.reason, 'timeout');
    return true;
  });
  assert.equal(warmCalls, 4, 'A warm PowerShell helper must not silently retry timeouts.');

  // 2. Concurrent cold calls: once peer B warms the helper, A's later timeout must not retry.
  let rejectA;
  let concurrentCalls = 0;
  const concurrentHelper = createWindowsOperation({
    execute: (_command, args) => {
      concurrentCalls++;
      const decoded = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      if (decoded.endsWith('\ncall-a')) {
        return new Promise((_resolve, reject) => { rejectA = reject; });
      }
      return Promise.resolve({ stdout: '"warm"' });
    },
  });
  const callA = concurrentHelper('call-a');
  const callB = concurrentHelper('call-b');
  assert.equal(await callB, 'warm');
  rejectA(Object.assign(new Error(secret), { code: null, signal: 'SIGTERM', killed: true }));
  await assert.rejects(callA, (error) => {
    assert.equal(error.code, 'platformOperationFailed');
    const details = JSON.parse(safeError(error).message.slice(safeError(error).message.indexOf('{')));
    assert.equal(details.reason, 'timeout');
    return true;
  });
  assert.equal(concurrentCalls, 2, 'A timeout observed after a concurrent caller warmed PowerShell must not retry.');

  // 3. Cold-start non-timeout errors never retry; repeated cold timeouts cap at 2 attempts; secrets stay redacted.
  const cases = [
    { error: { code: 'ENOENT' }, reason: 'launchFailed', phase: 'execute', systemCode: 'ENOENT', attempts: 1 },
    { error: { code: 7, signal: null, killed: false }, reason: 'processExit', phase: 'execute', exitCode: 7, attempts: 1 },
    { error: { code: null, signal: 'SIGTERM', killed: true }, reason: 'timeout', phase: 'execute', signal: 'SIGTERM', killed: true, attempts: 2 },
    { error: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }, reason: 'outputLimit', phase: 'execute', systemCode: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true, attempts: 1 },
    { error: { code: secret, signal: secret }, reason: 'executionFailed', phase: 'execute', attempts: 1 },
    { stdout: secret, reason: 'invalidJson', phase: 'parse', attempts: 1 },
  ];
  for (const scenario of cases) {
    let calls = 0; let budget;
    const helper = createWindowsOperation({
      execute: async (_command, _args, options) => {
        calls++;
        budget = options.timeout;
        if (scenario.error) throw Object.assign(new Error(secret), { cmd: secret, stdout: secret, stderr: secret, ...scenario.error });
        return { stdout: scenario.stdout };
      },
    });
    await assert.rejects(helper(secret, { privateInput: secret }), (error) => {
      assert.equal(error.code, 'platformOperationFailed');
      const exposed = safeError(error);
      assert.equal(JSON.stringify(exposed).includes(secret), false);
      const details = JSON.parse(exposed.message.slice(exposed.message.indexOf('{')));
      assert.equal(details.operation, 'windowsOperation');
      assert.equal(details.phase, scenario.phase);
      assert.equal(details.reason, scenario.reason);
      assert.equal(details.timeoutMs, budget);
      assert.ok(Number.isSafeInteger(details.elapsedMs) && details.elapsedMs >= 0);
      assert.equal(details.exitCode, scenario.exitCode ?? null);
      assert.equal(details.systemCode, scenario.systemCode ?? null);
      assert.equal(details.signal, scenario.signal ?? null);
      assert.equal(details.killed, scenario.killed ?? false);
      assert.ok(Buffer.byteLength(exposed.message) < 768);
      return true;
    });
    assert.equal(calls, scenario.attempts, `Unexpected attempt count for ${scenario.reason}.`);
  }
});

// Test Value Gate: bridge close can remove a resource after the JS path check
// but before the Windows helper opens it. Missing bindings mean closed; a
// native failure alone must not authorize tool access or resource deletion.
test('bridge close during native ACL verification returns closed', async (t) => {
  const { createChildBridge, invokeChildTool } = await import('../commands/scripts/runtime/adapter-channel.mjs');
  for (const phase of ['directory', 'binding', 'response']) {
    await t.test(phase, async (t) => {
      const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-bridge-native-close-'));
      let bridge; let armed = false; let raced = false;
      t.after(async () => { try { await bridge?.close('completed'); } finally { await fs.rm(root, { recursive: true, force: true }); } });
      const directory = path.join(root, 'bridge'); const bindingFile = path.join(directory, 'binding.json');
      const api = windowsHostFixture(t, async (_command, _args, _options, request) => {
        if (!request) return { stdout: '"fixture","S-1-5-21-123-456-789-1001"\r\n' };
        const target = request.input.resources?.[0]?.target;
        const matches = phase === 'directory' ? target === directory : phase === 'binding' ? target === bindingFile : target?.endsWith('.response.json');
        if (armed && request.operation === 'aclVerify' && matches) {
          armed = false; raced = true;
          await bridge.close('cancelled');
          await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
          // Go reports both a removed path and a refused ACL as exit 250.
          return { code: 250 };
        }
        return { result: true };
      });
      await api.protectPrivatePath(root);
      const tool = path.join(root, 'tool.mjs'); await fs.writeFile(tool, '');
      const executables = { command: tool, messageScript: tool, mcpScript: tool };
      bridge = await createChildBridge({ directory, deadlineAt: null, executables, emitParentMessage: async () => assert.fail('Receive cannot send a message.') });
      armed = true;
      assert.deepEqual(await invokeChildTool({ bindingFile, operation: 'receive', timeoutMs: 0 }), { outcome: 'closed' });
      assert.equal(raced, true);
      await assert.rejects(fs.lstat(directory), { code: 'ENOENT' });
    });
  }
});

// Test Value Gate: only a confirmed missing binding permits the native-close
// fallback. Preserve helper diagnostics and any resource that is still present.
test('native bridge failures preserve errors when binding removal is unconfirmed', async (t) => {
  const { invokeChildTool } = await import('../commands/scripts/runtime/adapter-channel.mjs');
  for (const scenario of ['present', 'invalidJson', 'EACCES', 'replacement']) {
    await t.test(scenario, async (t) => {
      const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-bridge-native-error-'));
      t.after(() => fs.rm(directory, { recursive: true, force: true }));
      const bindingFile = path.join(directory, 'binding.json'); const preserved = path.join(directory, 'preserved.txt');
      await fs.writeFile(bindingFile, JSON.stringify({ binding: 'a'.repeat(32), pid: process.pid }));
      await fs.writeFile(preserved, 'preserve');
      const lstat = fs.lstat.bind(fs); let failed = false;
      if (scenario === 'EACCES') t.mock.method(fs, 'lstat', async (target, ...args) => {
        if (failed && target === bindingFile) throw Object.assign(new Error('The binding cannot be inspected.'), { code: 'EACCES' });
        return lstat(target, ...args);
      });
      windowsHostFixture(t, async (_command, _args, _options, request) => {
        if (!request) return { stdout: '"fixture","S-1-5-21-123-456-789-1001"\r\n' };
        if (request.operation === 'aclVerify' && request.input.resources.some(({ target }) => target === bindingFile)) {
          if (scenario === 'replacement') { await fs.unlink(bindingFile); await fs.mkdir(bindingFile); }
          failed = true;
          return scenario === 'invalidJson' ? { stdout: 'invalid JSON' } : { code: 250 };
        }
        return { result: true };
      });
      await assert.rejects(invokeChildTool({ bindingFile, operation: 'receive', timeoutMs: 0 }), (error) => {
        assert.equal(error.code, 'platformOperationFailed');
        const diagnostic = JSON.parse(error.message.slice(error.message.indexOf('{')));
        assert.equal(diagnostic.operation, 'aclVerify');
        assert.equal(diagnostic.reason, scenario === 'invalidJson' ? 'invalidJson' : 'processExit');
        assert.equal(diagnostic.exitCode, scenario === 'invalidJson' ? null : 250);
        return true;
      });
      assert.equal(failed, true);
      assert.equal((await lstat(bindingFile)).isDirectory(), scenario === 'replacement');
      assert.equal(await fs.readFile(preserved, 'utf8'), 'preserve');
      assert.deepEqual((await fs.readdir(directory)).sort(), ['binding.json', 'preserved.txt']);
    });
  }
});

// Test Value Gate: entry and execution ownership must be checked on every
// read, including after previously valid native ACL evidence changes.
test('owned run reads verify entry and concrete execution without caching ownership', async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-owner-batch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let reject = false;
  const verifications = [];
  const api = windowsHostFixture(t, async (_command, _args, options, request) => {
    const input = request.input;
    if (!input.resources) return { stdout: JSON.stringify('S-1-5-21-123-456-789-1001') };
    verifications.push(input);
    if (reject) throw new Error('unsafe native resource');
    return { result: true };
  });
  const owner = await api.currentUserIdentity();
  const run = await ownedExecution(root, owner, 'a'.repeat(11));
  const { readOwner } = await import('../commands/scripts/runtime/store.mjs');
  assert.deepEqual((await readOwner({ root, owner }, run.meta.id)).meta, run.meta);
  const targets = new Set(verifications.flatMap(({ resources }) => resources.map(({ target }) => target)));
  for (const target of [root, run.entryDirectory, path.join(run.entryDirectory, 'current.json'), run.containerDirectory, run.directory, path.join(run.directory, 'owner.json')]) assert.ok(targets.has(target));
  for (const input of verifications) assert.equal(input.chain.length, new Set(input.chain).size);
  const initial = verifications.length;
  reject = true;
  await assert.rejects(readOwner({ root, owner }, run.meta.id), { code: 'runUnavailable' });
  assert.ok(verifications.length > initial, 'Later reads obtain fresh ACL evidence.');
});

// Test Value Gate: multi-run reads retain healthy neighbors after owner damage;
// scans are silent and delete only expired owned concrete executions.
test('multi-run reads isolate unsafe owners and scans silently preserve damaged neighbors', async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-multi-owner-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let unsafe;
  const verifications = [];
  const api = windowsHostFixture(t, async (_command, _args, options, request) => {
    const input = request.input;
    if (request.operation === 'processTable') return { result: [{ pid: process.pid, ppid: process.ppid, pgid: null, started: '1' }] };
    if (input.resources) verifications.push(input.resources);
    if (input.resources?.some(({ target }) => target === unsafe)) throw new Error('unsafe ACL');
    return { result: true };
  });
  const owner = await api.currentUserIdentity();
  const { openRuns, scanExpired } = await import('../commands/scripts/runtime/store.mjs');
  const runs = [];
  for (const id of ['a', 'b', 'c'].map((value) => value.repeat(11))) runs.push(await ownedExecution(root, owner, id));
  const handles = runs.map(({ handle }) => handle);
  const context = { root, owner, retentionHours: 1, sourceIdentity };
  let results = await openRuns(context, handles);
  assert.ok(handles.every((handle) => results.get(handle).run?.handle === handle));
  assert.ok(verifications.some((resources) => resources.filter(({ target }) => target.endsWith('/owner.json') || target.endsWith('\\owner.json')).length > 1), 'Foreground multi-run verification remains batched.');
  const initial = verifications.length;
  results = await openRuns(context, [...handles, handles[0].slice(0, -22) + 'f'.repeat(22), 'invalid']);
  assert.ok(handles.every((handle) => results.get(handle).run?.handle === handle));
  assert.equal([...results.values()].filter(({ error }) => error?.code === 'runUnavailable').length, 2);
  assert.ok(verifications.length > initial);
  unsafe = path.join(runs[1].directory, 'owner.json');
  results = await openRuns(context, handles);
  assert.equal(results.get(handles[1]).error.code, 'runUnavailable');
  assert.ok(results.get(handles[0]).run && results.get(handles[2]).run);
  assert.equal(await scanExpired(context), undefined);
  assert.ok(await fs.stat(unsafe));
  unsafe = undefined;
  await fs.unlink(path.join(runs[1].directory, 'owner.json'));
  results = await openRuns(context, handles);
  assert.equal(results.get(handles[1]).error.code, 'runUnavailable');
  assert.ok(results.get(handles[0]).run && results.get(handles[2]).run);
  Object.assign(runs[0].meta, { terminalAt: Date.now() - 3600001, worker: { pid: 2147483647, started: '2' }, localTreeStopped: true });
  await fs.writeFile(path.join(runs[0].directory, 'owner.json'), JSON.stringify(runs[0].meta));
  assert.equal(await scanExpired(context), undefined);
  assert.equal(await fs.stat(runs[0].directory).catch(() => null), null);
  assert.ok(await fs.stat(runs[0].entryDirectory));
  assert.ok(await fs.stat(runs[1].directory));
  assert.ok(await fs.stat(runs[2].directory));
});

// Test Value Gate: 128 candidate runs with long Unicode paths must fit each
// native transport input and leave a 129th run outside this bounded scan.
test('large owner scans bound native stdin batches and the number of runs', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-owner-input-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, '长路径'.repeat(20));
  await fs.mkdir(root);
  const payloads = [];
  const api = windowsHostFixture(t, async (_command, _args, options, request) => {
    assert.equal(request.schemaVersion, 1);
    assert.equal(options.env.AW_SUBAGENT_PLATFORM_INPUT, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(request.input)) <= 18 * 1024, 'ACL work keeps its bounded batch size.');
    const input = request.input;
    payloads.push(input);
    return { result: true };
  });
  const owner = await api.currentUserIdentity();
  const runs = [];
  for (let index = 0; index < 129; index++) runs.push(await ownedExecution(root, owner, index.toString(16).padStart(11, '0')));
  const { scanExpired } = await import('../commands/scripts/runtime/store.mjs');
  assert.equal(await scanExpired({ root, owner, retentionHours: 24, sourceIdentity }), undefined);
  const observed = new Set(payloads.flatMap(({ resources = [] }) => resources.filter(({ kind, target }) => kind === 'file' && path.basename(target) === 'owner.json').map(({ target }) => target)));
  assert.equal(observed.size, 128);
  assert.ok([...observed].every((target) => runs.some((run) => target === path.join(run.directory, 'owner.json'))));
  assert.equal((await fs.readdir(root)).length, 129);
});

// Test Value Gate: wait must revalidate after sleeping. A newly unsafe target
// must fail independently while the healthy target's answer stays available.
test('multi-target wait rechecks permissions after a polling delay', async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-wait-owner-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runs = [];
  let batches = 0;
  const api = windowsHostFixture(t, async (_command, _args, options, request) => {
    if (request.operation === 'processTable') return { result: [{ pid: process.pid, ppid: process.ppid, pgid: null, started: '1' }] };
    const input = request.input;
    if (input.resources?.filter(({ target }) => path.basename(target) === 'current.json').length === 2) {
      batches++;
      if (batches === 2) {
        await fs.writeFile(path.join(runs[0].directory, 'answer.md'), 'Healthy target answer.');
        await fs.writeFile(path.join(runs[0].directory, 'final.json'), JSON.stringify({ schema: 8, state: 'completed',
          generationStarted: true, backendExitCode: 0, answerKind: 'complete', answerBytes: 22, localTreeStopped: true }));
      }
    }
    if (batches >= 2 && input.resources?.some(({ target }) => target === path.join(runs[1].directory, 'owner.json'))) throw new Error('changed ACL');
    return { result: true };
  });
  const owner = await api.currentUserIdentity();
  for (const id of ['a'.repeat(11), 'b'.repeat(11)]) {
    const run = await ownedExecution(root, owner, id, { terminalAt: null, worker: { pid: process.pid, started: '1' } });
    await fs.writeFile(path.join(run.directory, 'snapshot.json'), JSON.stringify({ state: 'running', sequence: 2, ready: true, initialization: null, initializationSequence: 0 }));
    runs.push(run);
  }
  const { waitRuns } = await import('../commands/scripts/runtime/commands.mjs');
  const result = await waitRuns({ root, owner }, { operation: 'wait', json: true, runs: runs.map(({ handle }) => handle), waitMs: 5000 });
  assert.equal(result.exitCode, 1);
  const outcomes = JSON.parse(result.text).runs;
  assert.equal(await fs.readFile(outcomes[0].path, 'utf8'), 'Healthy target answer.');
  assert.equal(outcomes[0].text, undefined);
  assert.equal(outcomes[1].code, 'runUnavailable');
  assert.equal(batches, 2);
  assert.ok(await fs.stat(path.join(runs[1].directory, 'owner.json')));
});

// A failed process query must neither end a long wait early nor disappear
// behind a healthy peer when the third failure or the deadline is reached.
test('wait bounds consecutive observation failures per handle', async (t) => {
  const { waitRuns } = await import('../commands/scripts/runtime/commands.mjs');
  for (const { name, failures, rounds, mode = 'any', expires, recover } of [
    { name: 'both recover twice', failures: [1, 2, 4, 5], rounds: 6, expires: 6, recover: true },
    { name: 'healthy peer cannot reset failures', failures: [1, 2, 3], rounds: 3 },
    { name: 'all still stops on persistent failure', failures: [1, 2, 3], rounds: 3, mode: 'all' },
    { name: 'deadline during peer observation', failures: [1], rounds: 1, expires: 1 },
  ]) await t.test(name, async (t) => {
    const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-wait-observe-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workers = [424241, 424242].map((pid) => ({ pid, ppid: process.pid, pgid: null, started: '10' }));
    let round = 0;
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const api = windowsHostFixture(t, async (_command, _args, _options, request) => {
      if (!request) return { stdout: '"fixture","S-1-5-21-123-456-789-1001"\r\n' };
      if (request.operation !== 'processTable') return { result: true };
      const peer = request.input.requiredPids.includes(workers[1].pid);
      if (!peer) round++;
      if (peer && round >= (expires ?? 4)) t.mock.timers.setTime(start + 5000);
      if ((!peer || recover) && failures.includes(round)) return { code: 1 };
      return { result: [{ pid: process.pid, ppid: process.ppid, pgid: null, started: '1' },
        ...workers.filter(({ pid }) => request.input.requiredPids.includes(pid))] };
    });
    const owner = await api.currentUserIdentity();
    const runs = [];
    for (const [index, worker] of workers.entries()) {
      const run = await ownedExecution(root, owner, String(index).repeat(11), { terminalAt: null, worker });
      await fs.writeFile(path.join(run.directory, 'snapshot.json'), JSON.stringify({
        state: 'running', sequence: 2, ready: true, initialization: null, initializationSequence: 0,
      }));
      runs.push(run.handle);
    }
    const response = await waitRuns({ root, owner }, { operation: 'wait', json: true, runs, mode, waitMs: 5000 });
    const result = JSON.parse(response.text);
    assert.equal(round, rounds, response.text);
    assert.deepEqual(result.runs.map(({ run }) => run), runs);
    assert.equal(response.exitCode, recover ? 0 : 1);
    assert.equal(result.status, recover ? 'timeout' : 'error');
    assert.equal(result.runs[0].code, recover ? undefined : 'runObservationFailed');
    assert.equal(result.runs[1].state, 'running');
  });
});

// Test Value Gate: creation must protect each resource before exposing a valid
// entry, and keep initial JSON publication atomic across the new directory levels.
test('run creation protects prepared resources before entry publication', async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-create-batch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const operations = [];
  const api = windowsHostFixture(t, async (_command, _args, options, request) => {
    const input = request.input;
    if (Object.keys(input).length === 0) return { stdout: JSON.stringify('S-1-5-21-123-456-789-1001') };
    operations.push(input);
    return { result: true };
  });
  const owner = await api.currentUserIdentity();
  const { createRun, readOwner, publishRun } = await import('../commands/scripts/runtime/store.mjs');
  const context = { root, owner, sourceIdentity };
  const run = await createRun(context, 'fixture', root, sourceIdentity, { executor: 'fixture', communication: true });
  await assert.rejects(readOwner(context, run.meta.id), { code: 'runUnavailable' });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(run.directory, 'snapshot.json'), 'utf8')), run.snapshot);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(run.directory, 'owner.json'), 'utf8')), run.meta);
  assert.equal((await fs.readdir(run.directory)).some((name) => name.endsWith('.tmp')), false);
  assert.ok(operations.some((input) => input.resources?.length === 4 && input.resources.every(({ kind }) => kind === 'directory')));
  assert.ok(operations.some((input) => input.resources?.length === 2 && input.resources.every(({ target, kind }) => target.endsWith('.tmp') && kind === 'file')));
  await publishRun(context, run);
  assert.deepEqual((await readOwner(context, run.meta.id)).meta, run.meta);
  const protectedTargets = new Set(operations.flatMap(({ resources = [] }) => resources.map(({ target }) => target)));
  for (const target of [run.entryDirectory, run.containerDirectory, run.directory]) assert.ok(protectedTargets.has(target));
});

// Test Value Gate: failed ACL protection must publish none of the staged files.
// Later rename failure preserves each completed atomic publication and foreign nodes.
test('batched JSON publication preserves old state on protection failure and cleans its temporary files', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-json-batch-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let reject = true;
  windowsHostFixture(t, async () => {
    if (reject) throw new Error('private ACL failure');
    return { result: true };
  });
  const { atomicJsonFiles } = await import('../commands/scripts/runtime/files.mjs');
  const first = path.join(directory, 'first.json');
  const second = path.join(directory, 'second.json');
  await fs.writeFile(first, '{"old":1}\n');
  await fs.writeFile(second, '{"old":2}\n');
  const entries = [{ target: first, value: { new: 1 } }, { target: second, value: { new: 2 } }];
  await assert.rejects(atomicJsonFiles(entries), { code: 'platformOperationFailed' });
  assert.deepEqual(JSON.parse(await fs.readFile(first, 'utf8')), { old: 1 });
  assert.deepEqual(JSON.parse(await fs.readFile(second, 'utf8')), { old: 2 });
  assert.deepEqual((await fs.readdir(directory)).sort(), ['first.json', 'second.json']);
  reject = false;
  await fs.unlink(second);
  await fs.mkdir(second);
  await fs.writeFile(path.join(second, 'foreign'), 'preserve');
  await assert.rejects(atomicJsonFiles(entries));
  assert.deepEqual(JSON.parse(await fs.readFile(first, 'utf8')), { new: 1 });
  assert.equal(await fs.readFile(path.join(second, 'foreign'), 'utf8'), 'preserve');
  assert.deepEqual((await fs.readdir(directory)).sort(), ['first.json', 'second.json']);
});

// Test Value Gate: a temporary Windows sharing failure must not terminate a run
// or expose a missing/partial old file while the replacement is retried.
test('atomic JSON replacement recovers from transient Windows sharing failures', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-json-retry-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  windowsHostFixture(t, async (_command, _args, options, request) => {
    const input = request.input;
    return { result: true };
  });
  const { atomicJson } = await import('../commands/scripts/runtime/files.mjs');
  const target = path.join(directory, 'owner.json');
  const rename = fs.rename;
  t.after(() => { fs.rename = rename; });
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    await fs.writeFile(target, '{"old":true}\n');
    let conflicts = 0;
    fs.rename = async (source, destination) => {
      assert.equal(destination, target);
      assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), { old: true });
      assert.deepEqual(JSON.parse(await fs.readFile(source, 'utf8')), { replacement: code });
      if (++conflicts <= 2) throw Object.assign(new Error('File is occupied.'), { code, syscall: 'rename', path: source, dest: destination });
      return rename(source, destination);
    };
    await atomicJson(target, { replacement: code });
    assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), { replacement: code });
    assert.deepEqual(await fs.readdir(directory), ['owner.json']);
  }
});

// Test Value Gate: retry exhaustion must preserve old state, clean staging, and
// return the original error; unrelated failures are not retried.
test('atomic JSON replacement bounds Windows retries and preserves permanent failures', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-json-failure-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  windowsHostFixture(t, async (_command, _args, options, request) => {
    const input = request.input;
    return { result: true };
  });
  const { atomicJson } = await import('../commands/scripts/runtime/files.mjs');
  const target = path.join(directory, 'owner.json');
  const rename = fs.rename;
  t.after(() => { fs.rename = rename; });
  for (const code of ['EPERM', 'ENOSPC', 'EXDEV']) {
    await fs.writeFile(target, '{"old":true}\n');
    const error = Object.assign(new Error('Cannot publish.'), { code });
    let attempts = 0;
    fs.rename = async () => { attempts++; throw error; };
    await assert.rejects(atomicJson(target, { replacement: true }), (actual) => actual === error);
    assert.ok(code === 'EPERM' ? attempts > 1 && attempts <= 10 : attempts === 1);
    assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), { old: true });
    assert.deepEqual(await fs.readdir(directory), ['owner.json']);
  }
});

// Test Value Gate: transient Windows sharing denials when removing delivered
// outbox records or temp files must retry boundedly and treat ENOENT as already
// removed, while permanent/non-Windows failures fail without blind retries.
test('unlinkFile recovers from transient Windows sharing failures and ignores ENOENT', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-unlink-retry-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  windowsHostFixture(t, async () => ({ result: true }));
  const { unlinkFile } = await import('../commands/scripts/runtime/files.mjs');
  const unlink = fs.unlink;
  t.after(() => { fs.unlink = unlink; });
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const target = path.join(directory, `record-${code}.json`);
    await fs.writeFile(target, '{"ok":true}\n');
    let conflicts = 0;
    fs.unlink = async (filePath) => {
      assert.equal(filePath, target);
      if (++conflicts <= 2) throw Object.assign(new Error('File is occupied.'), { code, syscall: 'unlink', path: filePath });
      return unlink(filePath);
    };
    await unlinkFile(target);
    assert.equal(conflicts, 3);
    await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
  }
  fs.unlink = unlink;
  await unlinkFile(path.join(directory, 'already-missing.json'));
});

test('unlinkFile bounds Windows retries and does not retry permanent or POSIX errors', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-unlink-failure-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { unlinkFile } = await import('../commands/scripts/runtime/files.mjs');
  const unlink = fs.unlink;
  t.after(() => { fs.unlink = unlink; });
  if (!hostIsWindows) {
    const posixTarget = path.join(directory, 'posix.json');
    const posixError = Object.assign(new Error('Denied.'), { code: 'EPERM', syscall: 'unlink', path: posixTarget });
    let posixAttempts = 0;
    fs.unlink = async () => { posixAttempts++; throw posixError; };
    await assert.rejects(unlinkFile(posixTarget), (actual) => actual === posixError);
    assert.equal(posixAttempts, 1);
  }
  windowsHostFixture(t, async () => ({ result: true }));
  for (const code of ['EPERM', 'EISDIR', 'EINVAL']) {
    const target = path.join(directory, `fail-${code}.json`);
    const error = Object.assign(new Error('Cannot unlink.'), { code, syscall: 'unlink', path: target });
    let attempts = 0;
    fs.unlink = async () => { attempts++; throw error; };
    await assert.rejects(unlinkFile(target), (actual) => actual === error);
    assert.equal(attempts, code === 'EPERM' ? 6 : 1);
  }
});

// Test Value Gate: file diagnostics identify an operation and runtime resource
// without publishing host paths, arbitrary filenames, messages, or stacks.
test('file failure diagnostics expose only allowlisted operations and resource categories', async () => {
  const { fileFailureDiagnostic } = await import('../commands/scripts/runtime/files.mjs');
  const directory = path.resolve(os.tmpdir(), 'PRIVATE_RUN');
  const error = Object.assign(new Error('PRIVATE_MESSAGE'), {
    code: 'EPERM', syscall: 'rename', path: path.join(directory, 'owner.json.0123456789abcdef.tmp'),
    dest: path.join(directory, 'owner.json'), stack: 'PRIVATE_STACK',
  });
  assert.deepEqual(JSON.parse(fileFailureDiagnostic(error, directory)), {
    operation: 'workerFile', syscall: 'rename', source: 'owner.json.tmp', destination: 'owner.json',
  });
  for (const target of [path.join(directory, 'PRIVATE_FILE'), path.join(directory, 'adapter', 'PRIVATE_FILE'), path.join(directory + '-other', 'owner.json')]) {
    const diagnostic = fileFailureDiagnostic({ ...error, path: target, dest: target }, directory);
    assert.equal(diagnostic.includes('PRIVATE'), false);
    assert.ok(Buffer.byteLength(diagnostic) < 768);
  }
  assert.equal(fileFailureDiagnostic({ ...error, syscall: 'PRIVATE_CALL' }, directory), undefined);
});

// Test Value Gate: scratch cleanup must stop on a native tree-check failure,
// recheck the next attempt, and use one native tree walk for nested resources.
test('scratch cleanup batches native tree checks and retains files when verification fails', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-tree-batch-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const scratch = path.join(directory, 'adapter');
  const nested = path.join(scratch, 'nested');
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(scratch, 'first'), 'one');
  await fs.writeFile(path.join(nested, 'second'), 'two');
  let rejectTree = true;
  const operations = [];
  const api = windowsHostFixture(t, async (_command, _args, options, request) => {
    const input = request.input;
    operations.push(input);
    if (rejectTree && !input.resources) throw new Error('unsafe descendant');
    return { result: true };
  });
  const { removeScratch } = await import('../commands/scripts/runtime/store.mjs');
  const run = { directory, meta: { localTreeStopped: true, owner: await api.currentUserIdentity() } };
  await assert.rejects(removeScratch(run), { code: 'platformOperationFailed' });
  assert.equal(await fs.readFile(path.join(nested, 'second'), 'utf8'), 'two');
  assert.equal(operations.length, 2);
  rejectTree = false;
  assert.equal(await removeScratch(run), true);
  assert.equal(operations.length, 4);
  assert.equal(operations[1].chain.at(-1), scratch);
  assert.deepEqual(operations.slice(2), operations.slice(0, 2));
  assert.equal(await fs.lstat(scratch).catch(() => null), null);
  t.diagnostic('Windows native hosts per nested scratch removal: owner/ACL verification 1; descendant checks 3 -> 1');
});

// Test Value Gate: required native operations accept only the tool prepared by
// AW. Missing or mismatched context cannot launch a helper or select a fallback.
test('native operations reject absent or invalid AW context and keep the selected tool fixed', async () => {
  const entry = new URL('../commands/scripts/runtime/windows-native.mjs', import.meta.url).href;
  const execute = promisify(originalExecFile);
  const tool = { state: 'ready', protocol: 'aw.windows-job.v1', executable: path.resolve('fixture-native/aw-windows-job.exe') };
  const context = (value) => JSON.stringify({ schemaVersion: 1, tools: { 'windows-job': value } });
  const script = `import { windowsNativeOperation } from ${JSON.stringify(entry)};
try { await windowsNativeOperation('pathCheck', { target: process.cwd(), kind: 'directory' }); process.exitCode = 1; }
catch (error) { process.stdout.write(error.code); }`;
  for (const raw of [undefined, '{', '{}', JSON.stringify({ schemaVersion: 1, tools: {} }), context({ ...tool, protocol: 'other.v1' }), context({ state: 'unavailable', protocol: tool.protocol, code: 'nativePackageUnavailable' })]) {
    const environment = { ...process.env };
    if (raw === undefined) delete environment.AW_NATIVE_TOOL_CONTEXT;
    else environment.AW_NATIVE_TOOL_CONTEXT = raw;
    const result = await execute(process.execPath, ['--input-type=module', '--eval', script], { env: environment });
    assert.equal(result.stdout, 'platformUnavailable');
  }
  const selected = await execute(process.execPath, ['--input-type=module', '--eval', `
import { windowsJobExecutable } from ${JSON.stringify(entry)};
const first = await windowsJobExecutable();
process.env.AW_NATIVE_TOOL_CONTEXT = '{}';
process.stdout.write(JSON.stringify([first, await windowsJobExecutable()]));`], { env: { ...process.env, AW_NATIVE_TOOL_CONTEXT: context(tool) } });
  assert.deepEqual(JSON.parse(selected.stdout), [tool.executable, tool.executable]);
});

// Test Value Gate: only the fixed versioned input/output contract can authorize
// a filesystem, process or Job result. Failed exits never supply valid evidence.
test('native protocol bounds input and output and rejects invalid success evidence', async (t) => {
  const { windowsNativeOperation } = await import('../commands/scripts/runtime/windows-native.mjs');
  let response = { result: true };
  let calls = 0;
  const target = path.resolve(os.tmpdir());
  windowsHostFixture(t, async (command, args, options, request) => {
    calls++;
    assert.equal(path.basename(command), 'aw-windows-job.exe');
    assert.deepEqual(args, ['--operation']);
    assert.equal(options.shell, false);
    assert.equal(options.env.AW_SUBAGENT_PLATFORM_INPUT, undefined);
    assert.equal(request.schemaVersion, 1);
    return response;
  });
  assert.equal(await windowsNativeOperation('pathCheck', { target, kind: 'directory' }), true);
  for (const input of [() => windowsNativeOperation('script', {}), () => windowsNativeOperation('pathCheck', { target, kind: 'directory', script: 'PRIVATE' }), () => windowsNativeOperation('rootPublish', { source: `${path.parse(target).root}${'a'.repeat(256 * 1024)}`, destination: target })]) await assert.rejects(input, { code: 'platformOperationFailed' });
  assert.equal(calls, 1, 'Invalid or oversized input must not launch a helper.');
  for (const [scenario, reason] of [
    [{ stdout: '{"schemaVersion":2,"result":true}' }, 'invalidResult'],
    [{ stdout: '{"schemaVersion":1,"result":true,"extra":1}' }, 'invalidResult'],
    [{ result: false }, 'invalidResult'],
    [{ stdout: '{"schemaVersion":1,"result":true}\n{}' }, 'invalidJson'],
    [{ stdout: Buffer.from([0xff]) }, 'invalidJson'],
    [{ stdout: 'x'.repeat(8 * 1024 * 1024 + 1) }, 'outputLimit'],
    [{ result: true, code: 7 }, 'processExit'],
    [{ error: new Error('PRIVATE_NATIVE_ERROR') }, 'launchFailed'],
  ]) {
    response = scenario;
    await assert.rejects(windowsNativeOperation('pathCheck', { target, kind: 'directory' }), (error) => {
      assert.equal(error.code, 'platformOperationFailed');
      assert.match(error.message, new RegExp(`"reason":"${reason}"`));
      assert.equal(error.message.includes('PRIVATE'), false);
      return true;
    });
  }
  for (const result of [[{ pid: process.pid, ppid: process.ppid, pgid: null, started: 12 }], [{ pid: process.pid, ppid: process.ppid, pgid: 1, started: '10' }], []]) {
    response = { result };
    await assert.rejects(windowsNativeOperation('processTable', { requiredPids: [process.pid] }), { code: 'platformOperationFailed' });
  }
});

// Test Value Gate: the finite protocol deadline must reject an unresponsive
// helper and terminate it, so an operation cannot wait indefinitely.
test('native protocol terminates an operation at its deadline', async (t) => {
  const { windowsNativeOperation } = await import('../commands/scripts/runtime/windows-native.mjs');
  let launched;
  const started = new Promise((resolve) => { launched = resolve; });
  windowsHostFixture(t, async () => { launched(); return new Promise(() => {}); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const operation = windowsNativeOperation('processTable', { requiredPids: [process.pid] });
  await started;
  const rejected = assert.rejects(operation, (error) => error.code === 'platformOperationFailed' && error.message.includes('"reason":"timeout"'));
  t.mock.timers.tick(30000);
  await rejected;
});

// Test Value Gate: failure to read an owned PID cannot prove it exited. The
// worker observation and expiry paths must retain state and never signal it.
test('required process identities remain mandatory through observation and expiry caches', async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-required-process-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const requiredPid = 424242;
  const requests = [];
  let inaccessible = false;
  const api = windowsHostFixture(t, async (_command, _args, _options, request) => {
    if (request.operation === 'processTable') {
      requests.push(request.input.requiredPids);
      if (inaccessible && request.input.requiredPids.includes(requiredPid)) throw new Error('Access denied.');
      return { result: [{ pid: process.pid, ppid: process.ppid, pgid: null, started: '10' }] };
    }
    assert.notEqual(request.operation, 'processStop');
    return { result: true };
  });
  const owner = await api.currentUserIdentity();
  const { workerAlive, removeExpired } = await import('../commands/scripts/runtime/store.mjs');
  const { observeTree, stopOwnedTree } = await import('../commands/scripts/runtime/processes.mjs');
  const context = { root, owner, retentionHours: 1, sourceIdentity };
  assert.equal(await workerAlive(context, { worker: { pid: process.pid, started: '10' } }), true);
  inaccessible = true;
  const run = await ownedExecution(root, owner, 'a'.repeat(11), { worker: { pid: requiredPid, started: '10' }, localTreeStopped: true, terminalAt: Date.now() - 3600001 });
  await assert.rejects(workerAlive(context, run.meta), { code: 'runObservationFailed' });
  await assert.rejects(removeExpired(context, run), { code: 'runObservationFailed' });
  const known = [{ ...run.meta.worker, ownership: run.meta.token, owner }];
  await assert.rejects(observeTree(requiredPid, known, run.meta.token), { code: 'platformOperationFailed' });
  await assert.rejects(stopOwnedTree(requiredPid, known, run.meta.token), { code: 'platformOperationFailed' });
  assert.ok(requests.slice(1).every((pids) => pids.includes(process.pid) && pids.includes(requiredPid)));
  assert.ok(await fs.stat(path.join(run.directory, 'owner.json')));
});

test('Windows qualification checks all worker and child identities in one process table, including reused PIDs', async () => {
  const worker = { pid: 200, ppid: 100, pgid: null, started: '638396640001000000' };
  const child = { pid: 300, ppid: 200, pgid: null, started: '638396640001000010' };
  const reused = { ...worker, ppid: 0, started: '638396640009999990' };
  const records = [
    { localTreeStopped: true, worker, processes: [child] },
    { localTreeStopped: true, worker: { ...child, started: '638396640002000000' }, processes: [] },
  ];
  const requests = [];
  const observe = (...rows) => async (pids) => {
    requests.push(pids);
    return [{ pid: 100, ppid: 1, pgid: null, started: '638396640000000000' }, ...rows];
  };
  assert.equal(await qualification.confirmOwnedTreesStopped(records, observe()), true);
  assert.deepEqual(requests, [[200, 300]]);
  assert.equal(await qualification.confirmOwnedTreesStopped(records, observe(reused)), true);
  assert.equal(await qualification.confirmOwnedTreesStopped(records, observe({ ...worker, ppid: 0 })), false);
  assert.equal(await qualification.confirmOwnedTreesStopped(records, observe(reused, child)), false);
  assert.equal(await qualification.confirmOwnedTreesStopped(records, observe(records[1].worker)), false);
});

test('Windows qualification cannot confirm cleanup from incomplete owner records', async () => {
  const worker = { pid: 200, started: '10' };
  const record = { localTreeStopped: true, worker, processes: [] };
  const unobservable = () => assert.fail('Incomplete records must block cleanup before observation.');
  assert.equal(await qualification.confirmOwnedTreesStopped([], unobservable), true);
  assert.equal(await qualification.confirmOwnedTreesStopped(null, unobservable), false);
  for (const invalid of [
    null, { ...record, localTreeStopped: 1 }, { ...record, worker: undefined }, { ...record, processes: null },
    { ...record, worker: { ...worker, pid: 0 } }, { ...record, worker: { ...worker, started: '' } },
    { ...record, worker: { ...worker, started: ' ' } }, { ...record, worker: { ...worker, started: 'invalid' } },
    { ...record, worker: { ...worker, started: '123456789012345678901' } },
    { ...record, processes: [null] }, { ...record, processes: [{ ...worker, pid: 0x100000000 }] },
    { ...record, processes: [{ ...worker, pid: 2.5 }] }, { ...record, processes: [{ ...worker, started: 10 }] },
  ]) {
    assert.equal(await qualification.confirmOwnedTreesStopped([record, invalid], unobservable), false);
  }
});

test('Windows qualification preserves safe failure evidence and rejects raw diagnostics', async () => {
  const details = { exitCode: 1, state: 'failed', runtimeCode: 'workerLost', textMatches: false };
  const nativeFailure = { operation: 'processTable', reason: 'processExit', exitCode: 250, detail: 'accessDenied' };
  const path = 'C:\\Users\\private\\owner.json';
  const sid = 'S-1-5-21-123-456-789-1001';
  const error = Object.assign(new Error(path), {
    details: { ...details, message: path, sid, bytes: path, pass: true, nativeFailure: { message: path } },
    nativeFailure: { ...nativeFailure, message: path, sid, token: 'private' },
  });
  await assert.rejects(qualification.confirmOwnedTreesStopped(
    [{ localTreeStopped: true, worker: { pid: 200, started: '10' }, processes: [] }],
    async () => { throw error; },
  ), (failure) => {
    assert.deepEqual(qualification.qualificationFailureDetails(failure), { ...details, nativeFailure });
    return true;
  });
  assert.deepEqual(qualification.qualificationFailureDetails({
    details: { state: path, fileCode: sid, runtimeCode: path, exported: path },
    nativeFailure: { operation: path, reason: 'bad token', detail: sid, exitCode: Number.MAX_SAFE_INTEGER + 1 },
  }), {});
  assert.deepEqual(qualification.qualificationFailureDetails({
    details: [path], nativeFailure: { operation: 'processTable', reason: 'X', detail: 'x'.repeat(33), exitCode: null },
  }), { nativeFailure: { operation: 'processTable' } });
});

// Test Value Gate: Windows native operation failures must forward allowlisted
// stderr failure categories into runObservationFailed without leaking raw text.
test('native operation failure categories propagate through worker observation without leaking raw stderr', async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-native-detail-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let nativeResponse = { stdout: '', stderr: 'aw-windows-job: native operation failed code=accessDenied\r\n', code: 250 };
  const api = windowsHostFixture(t, async (_command, _args, _options, request) => {
    if (!request) return { stdout: '"fixture","S-1-5-21-123-456-789-1001"\r\n' };
    if (request.operation === 'processTable') return nativeResponse;
    return { result: true };
  });
  const owner = await api.currentUserIdentity();
  const { windowsNativeOperation } = await import('../commands/scripts/runtime/windows-native.mjs');
  const { workerAlive } = await import('../commands/scripts/runtime/store.mjs');
  const context = { root, owner, retentionHours: 1, sourceIdentity };
  const meta = { worker: { pid: 424242, started: '10' } };

  await assert.rejects(windowsNativeOperation('processTable', { requiredPids: [process.pid, 424242] }), (error) => {
    assert.equal(error.code, 'platformOperationFailed');
    assert.deepEqual(error.nativeFailure, {
      operation: 'processTable', reason: 'processExit', exitCode: 250, detail: 'accessDenied',
    });
    assert.match(error.message, /"detail":"accessDenied"/);
    return true;
  });

  await assert.rejects(workerAlive(context, meta), (error) => {
    assert.equal(error.code, 'runObservationFailed');
    assert.match(error.message, /"operation":"processTable"/);
    assert.match(error.message, /"reason":"processExit"/);
    assert.match(error.message, /"exitCode":250/);
    assert.match(error.message, /"detail":"accessDenied"/);
    return true;
  });

  for (const unsafeStderr of [
    'aw-windows-job: native operation failed code=privateLeakedToken\n',
    'aw-windows-job: native operation failed code=PRIVATE_CUSTOM\n',
    'PRIVATE_PATH C:\\Users\\secret\\file.txt\n',
    'aw-windows-job: native operation failed code=accessDenied extra=PRIVATE\n',
    // Truncation at the 512-byte cap must discard the partial trailing line so
    // an extra suffix or forged token cannot be clipped into an allowlisted detail.
    `${'x'.repeat(454)}\naw-windows-job: native operation failed code=accessDenied extra=PRIVATE\n`,
    `${'x'.repeat(454)}\naw-windows-job: native operation failed code=accessDeniedForged\n`,
  ]) {
    nativeResponse = { stdout: '', stderr: unsafeStderr, code: 250 };
    await assert.rejects(workerAlive(context, meta), (error) => {
      assert.equal(error.code, 'runObservationFailed');
      assert.equal(error.message.includes('PRIVATE'), false);
      assert.equal(error.message.includes('privateLeakedToken'), false);
      assert.equal(error.message.includes('"detail"'), false);
      assert.match(error.message, /"exitCode":250/);
      return true;
    });
  }

  // A valid complete CRLF line followed by >512 bytes of trailing stderr still parses cleanly.
  nativeResponse = {
    stdout: '',
    stderr: `aw-windows-job: native operation failed code=accessDenied\r\n${'x'.repeat(600)}`,
    code: 250,
  };
  await assert.rejects(workerAlive(context, meta), (error) => {
    assert.equal(error.code, 'runObservationFailed');
    assert.match(error.message, /"detail":"accessDenied"/);
    return true;
  });

  // A valid complete line after an unlisted line still parses cleanly.
  nativeResponse = {
    stdout: '',
    stderr: 'aw-windows-job: native operation failed code=privateLeakedToken\naw-windows-job: native operation failed code=snapshotMissingRequired\r\n',
    code: 250,
  };
  await assert.rejects(workerAlive(context, meta), (error) => {
    assert.equal(error.code, 'runObservationFailed');
    assert.equal(error.message.includes('privateLeakedToken'), false);
    assert.match(error.message, /"detail":"snapshotMissingRequired"/);
    return true;
  });
});

// Test Value Gate: Windows async startup publishes the native worker identity
// without polling for adapter readiness.
test('Windows async run records the worker without waiting for readiness', async (t) => {
  const homeRoot = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-start-process-'));
  t.after(() => fs.rm(homeRoot, { recursive: true, force: true }));
  const fixtureExecutable = path.join(homeRoot, 'node.exe');
  await fs.writeFile(fixtureExecutable, '');
  const executable = await fs.realpath(fixtureExecutable);
  const actualExecutable = process.execPath;
  process.execPath = executable;
  t.after(() => { process.execPath = actualExecutable; });
  const worker = Object.assign(new EventEmitter(), { pid: 424242, exitCode: null, signalCode: null, unref() {} });
  const identity = { pid: worker.pid, ppid: process.pid, pgid: null, started: '10' };
  const tableRequests = [];
  windowsHostFixture(t, async (_command, _args, _options, request) => {
    if (!request) return { stdout: '"fixture","S-1-5-21-123-456-789-1001"\r\n' };
    const { operation, input } = request;
    if (operation === 'processTable') {
      tableRequests.push(input.requiredPids);
      return { result: [{ pid: process.pid, ppid: process.ppid, pgid: null, started: '9' },
        ...(worker.exitCode === null ? [identity] : [])] };
    }
    if (operation === 'processIdentity') return { result: identity };
    if (operation === 'rootPublish') await fs.rename(input.source, input.destination);
    return { result: true };
  });
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    if (command !== executable) return originalSpawn(command, args, options);
    queueMicrotask(() => worker.emit('spawn'));
    return worker;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const { runTask } = await import('../commands/scripts/runtime/commands.mjs');
  const { storeContext, openRun } = await import('../commands/scripts/runtime/store.mjs');
  const context = await storeContext({ homeRoot, sourceIdentity });
  const response = await runTask(context, { operation: 'run', name: 'fixture', waitMs: 0, json: true }, {
    environment: {}, request: { workspace: homeRoot, communication: false, execution: { executor: 'fixture' } },
    selected: { resourceRoot: homeRoot, installedIdentity: sourceIdentity, executor: { adapter: 'plugin' } },
  });

  assert.equal(response.exitCode, 0);
  const accepted = JSON.parse(response.text);
  assert.equal(accepted.state, 'starting');
  assert.equal((await openRun(context, accepted.run)).meta.worker.pid, identity.pid);
  assert.deepEqual(tableRequests, [[process.pid]], 'Only preflight needs the full process observer.');
});

// Test Value Gate: a committed result can precede the worker's exit. Stop may
// only return success after exit, and must retain a retry path at its deadline.
test('stop waits for worker exit after a final result', async (t) => {
  const { stopRun } = await import('../commands/scripts/runtime/commands.mjs');
  for (const exits of [true, false]) {
    await t.test(exits ? 'exits within the window' : 'remains alive at the deadline', async (t) => {
      const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-stop-process-'));
      t.after(() => fs.rm(root, { recursive: true, force: true }));
      const worker = { pid: 424242, ppid: process.pid, pgid: null, started: '10' };
      const final = { schema: 8, state: 'cancelled', generationStarted: true, backendExitCode: 0,
        localTreeStopped: true, answerKind: 'missing', answerBytes: 0, code: 'fixtureStopped', remoteStopConfirmed: true };
      let workerAlive = true;
      const api = windowsHostFixture(t, async (_command, _args, _options, request) => {
        if (!request) return { stdout: '"fixture","S-1-5-21-123-456-789-1001"\r\n' };
        const { operation } = request;
        if (operation === 'processTable') return { result: [
          { pid: process.pid, ppid: process.ppid, pgid: null, started: '9' }, ...(workerAlive ? [worker] : []),
        ] };
        assert.notEqual(operation, 'processStop');
        return { result: true };
      });
      const owner = await api.currentUserIdentity();
      const run = await ownedExecution(root, owner, 'a'.repeat(11), { worker, localTreeStopped: true });
      await Promise.all([
        fs.writeFile(path.join(run.directory, 'final.json'), JSON.stringify(final)),
        fs.writeFile(path.join(run.directory, 'snapshot.json'), JSON.stringify({ state: 'closing', sequence: 3, ready: false, initialization: null, initializationSequence: 0 })),
      ]);
      const realTimeout = globalThis.setTimeout;
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
        if (ms > 100) return realTimeout(callback, ms, ...args);
        return realTimeout(() => {
          now += exits ? 100 : 30000;
          if (exits) workerAlive = false;
          callback(...args);
        }, 0);
      });
      const context = { root, owner };
      const request = { operation: 'stop', json: true, runs: [run.handle] };
      let response = await stopRun(context, request);

      if (!exits) {
        assert.equal(response.exitCode, 1);
        assert.equal(JSON.parse(response.text).local_stopped, false);
        assert.equal(JSON.parse(response.text).remote_stop_confirmed, true);
        assert.equal(JSON.parse(response.text).code, 'localStopUnconfirmed');
        assert.ok((await fs.stat(path.join(run.directory, 'adapter'))).isDirectory());
        assert.deepEqual(JSON.parse(await fs.readFile(path.join(run.directory, 'final.json'), 'utf8')), final);
        workerAlive = false;
        response = await stopRun(context, request);
      }
      assert.equal(workerAlive, false);
      assert.equal(response.exitCode, 0);
      assert.equal(JSON.parse(response.text).local_stopped, true);
      assert.equal(JSON.parse(response.text).remote_stop_confirmed, true);
    });
  }
});

// Test Value Gate: exclusive exports keep an occupied path and remove only
// their own incomplete file when the write itself fails.
test('exclusive export keeps the old file and removes an incomplete new file', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-export-files-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  windowsHostFixture(t, async () => ({ result: true }));
  const { writeExclusiveText } = await import('../commands/scripts/runtime/files.mjs');
  const existing = path.join(directory, 'existing.md');
  const failed = path.join(directory, 'failed.md');
  await fs.writeFile(existing, 'Keep this.');
  await assert.rejects(writeExclusiveText(existing, 'Replacement.'), { code: 'outputFileExists' });
  assert.equal(await fs.readFile(existing, 'utf8'), 'Keep this.');
  const open = fs.open;
  const failure = t.mock.method(fs, 'open', async (target, ...args) => {
    const file = await open(target, ...args);
    if (target === failed) {
      const write = file.writeFile.bind(file);
      file.writeFile = async () => {
        await write('Partial');
        throw Object.assign(new Error('Injected write failure'), { code: 'EIO' });
      };
    }
    return file;
  });
  try { await assert.rejects(writeExclusiveText(failed, 'Complete.'), { code: 'EIO' }); }
  finally { failure.mock.restore(); }
  await assert.rejects(fs.stat(failed), { code: 'ENOENT' });
  await writeExclusiveText(failed, 'Complete.');
  assert.equal(await fs.readFile(failed, 'utf8'), 'Complete.');
});

// Test Value Gate: Windows aclVerify exit 250 on answer.md/draft.md means
// missing only when lstat confirms ENOENT; present, replaced, invalidJson,
// and EACCES failures must preserve platformOperationFailed.
test('Windows answer verification distinguishes vanished turn files from native ACL failures', async (t) => {
  const { readExecutionAnswer } = await import('../commands/scripts/runtime/store.mjs');
  for (const scenario of ['vanished', 'dirRemoved', 'present', 'invalidJson', 'invalidJsonVanished', 'exit1Vanished', 'EACCES', 'replacement']) {
    await t.test(scenario, async (t) => {
      const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-answer-acl-'));
      t.after(() => fs.rm(root, { recursive: true, force: true }));
      const origLstat = fs.lstat.bind(fs);
      let failed = false;
      let answerPath;
      let runDirectory;
      if (scenario === 'EACCES' || scenario === 'dirRemoved') {
        t.mock.method(fs, 'lstat', async (target, ...args) => {
          if (failed && target === answerPath) {
            if (scenario === 'EACCES') throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
            await fs.rm(runDirectory, { recursive: true, force: true });
          }
          return origLstat(target, ...args);
        });
      }
      const api = windowsHostFixture(t, async (_command, _args, _options, request) => {
        if (!request) return { stdout: '"fixture","S-1-5-21-123-456-789-1001"\r\n' };
        if (request.operation === 'aclVerify' && request.input.resources.some(({ target }) => target === answerPath)) {
          if (['vanished', 'invalidJsonVanished', 'exit1Vanished'].includes(scenario)) await fs.unlink(answerPath);
          else if (scenario === 'replacement') { await fs.unlink(answerPath); await fs.mkdir(answerPath); }
          failed = true;
          if (['invalidJson', 'invalidJsonVanished'].includes(scenario)) return { stdout: 'invalid JSON' };
          return { code: scenario === 'exit1Vanished' ? 1 : 250 };
        }
        return { result: true };
      });
      const owner = await api.currentUserIdentity();
      const run = await ownedExecution(root, owner, 'a'.repeat(11));
      runDirectory = run.directory;
      answerPath = path.join(run.directory, 'answer.md');
      await fs.writeFile(answerPath, 'turn one');
      if (scenario === 'vanished') {
        assert.deepEqual(await readExecutionAnswer(run, { allowVanished: true }), { kind: 'missing', bytes: 0 });
      } else {
        await assert.rejects(readExecutionAnswer(run, { allowVanished: true }), (error) => {
          assert.equal(error.code, 'platformOperationFailed');
          const diagnostic = JSON.parse(error.message.slice(error.message.indexOf('{')));
          assert.equal(diagnostic.operation, 'aclVerify');
          assert.equal(diagnostic.reason, ['invalidJson', 'invalidJsonVanished'].includes(scenario) ? 'invalidJson' : 'processExit');
          return true;
        });
      }
      assert.equal(failed, true);
    });
  }
});

// Test Value Gate: Windows staging directories must pass namespaced \\?\ prefixes
// to mkdtemp for long paths while handing ordinary unprefixed paths to native
// ACL/publication operations, Job launch configs, and staging cleanup.
test('Windows staging directories use namespaced mkdtemp prefixes without leaking them downstream', async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-win-namespaced-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await t.test('root publication fresh and collision paths keep ordinary staging paths', async (t) => {
    for (const mode of ['fresh', 'competingPrivateDirectory', 'competingInheritedDirectory', 'competingFile']) {
      await t.test(mode, async (t) => {
        const isolated = path.join(root, mode);
        await fs.mkdir(isolated);
        const nativeOps = [];
        const protectedPaths = new Set();
        windowsHostFixture(t, async (_command, _args, _options, request) => {
          if (!request) return { stdout: '"fixture","S-1-5-21-123-456-789-1001"\r\n' };
          const { operation, input } = request;
          nativeOps.push({ operation, input });
          if (operation === 'aclProtect') {
            for (const item of input.resources) protectedPaths.add(item.target);
            return { result: true };
          }
          if (operation === 'aclVerify') {
            for (const item of input.resources) {
              const stat = await fs.lstat(item.target).catch(() => null);
              const matchesKind = item.kind === 'directory' ? stat?.isDirectory() : stat?.isFile();
              if (!matchesKind || !protectedPaths.has(item.target)) return { code: 1 };
            }
            return { result: true };
          }
          if (operation === 'rootPublish') {
            const exists = await fs.lstat(input.destination).then(() => true, (error) => error.code !== 'ENOENT');
            if (exists) return { code: 1 };
            await fs.rename(input.source, input.destination);
            if (protectedPaths.delete(input.source)) protectedPaths.add(input.destination);
            return { result: true };
          }
          return { result: true };
        });
        const { createRun, storeContext } = await import('../commands/scripts/runtime/store.mjs');
        const context = await storeContext({ homeRoot: isolated, sourceIdentity });
        const expectedPrefix = path.win32.toNamespacedPath(`${context.root}-`);
        assert.equal(expectedPrefix.startsWith(windowsNamespacePrefix), true);
        const mkdtemp = fs.mkdtemp;
        const rmdir = fs.rmdir;
        const seenPrefixes = [];
        const removedDirs = [];
        let expectedStaging;
        fs.mkdtemp = async (prefix, ...options) => {
          seenPrefixes.push(prefix);
          const created = await mkdtemp(prefix, ...options);
          if (prefix === expectedPrefix) {
            assert.equal(created.startsWith(windowsNamespacePrefix), true);
            expectedStaging = path.join(path.dirname(context.root), path.basename(created));
            if (mode === 'competingPrivateDirectory') {
              await fs.mkdir(context.root);
              protectedPaths.add(context.root);
            } else if (mode === 'competingInheritedDirectory') {
              await fs.mkdir(context.root);
            } else if (mode === 'competingFile') {
              await fs.writeFile(context.root, 'Foreign content.');
            }
          }
          return created;
        };
        fs.rmdir = async (directory, ...options) => {
          removedDirs.push(directory);
          return rmdir(directory, ...options);
        };
        try {
          if (mode === 'competingFile') {
            await assert.rejects(createRun(context, mode, isolated, sourceIdentity, { executor: 'fixture' }), { code: 'pathInvalid' });
          } else if (mode === 'competingInheritedDirectory') {
            await assert.rejects(createRun(context, mode, isolated, sourceIdentity, { executor: 'fixture' }), { code: 'platformOperationFailed' });
          } else {
            const run = await createRun(context, mode, isolated, sourceIdentity, { executor: 'fixture' });
            assert.equal(run.meta.name, mode);
          }
        } finally {
          fs.mkdtemp = mkdtemp;
          fs.rmdir = rmdir;
        }
        assert.deepEqual(seenPrefixes, [expectedPrefix]);
        assert.ok(expectedStaging && !expectedStaging.startsWith(windowsNamespacePrefix));
        const publishOp = nativeOps.find(({ operation }) => operation === 'rootPublish');
        assert.ok(publishOp);
        assert.equal(publishOp.input.source, expectedStaging);
        assert.equal(publishOp.input.destination, context.root);
        assert.equal(
          nativeOps.some(({ operation, input }) => operation === 'aclProtect' && input.resources.some(({ target }) => target === expectedStaging)),
          true,
        );
        assert.deepEqual(removedDirs, [expectedStaging]);
        assert.deepEqual(await fs.readdir(isolated), [path.basename(context.root)]);
        if (mode === 'competingFile') assert.equal(await fs.readFile(context.root, 'utf8'), 'Foreign content.');
      });
    }
  });

  await t.test('Windows Job launch uses namespaced mkdtemp, ordinary config paths, and ordinary failure cleanup', async (t) => {
    const jobRoot = path.join(root, 'job-launch');
    await fs.mkdir(jobRoot);
    const executableFile = path.join(jobRoot, 'node.exe');
    await fs.writeFile(executableFile, '');
    const executable = await fs.realpath(executableFile);
    const expectedPrefix = path.join(jobRoot, 'job-');
    let rejectConfigProtect = false;
    const protectedTargets = [];
    const spawnCalls = [];
    const helperExecutable = JSON.parse(process.env.AW_NATIVE_TOOL_CONTEXT).tools['windows-job'].executable;

    const hostApi = windowsHostFixture(t, async (_command, _args, _options, request) => {
      if (!request) return { stdout: '"fixture","S-1-5-21-123-456-789-1001"\r\n' };
      const { operation, input } = request;
      if (operation === 'aclProtect') {
        for (const item of input.resources) {
          protectedTargets.push(item.target);
          if (rejectConfigProtect && item.kind === 'file' && path.basename(item.target) === 'launch.json') return { code: 1 };
        }
      }
      if (operation === 'processIdentity') return { result: { pid: input.pid, ppid: process.pid, pgid: null, started: '10' } };
      return { result: true };
    });

    const namespacedJobPrefix = path.win32.toNamespacedPath(expectedPrefix);
    assert.equal(namespacedJobPrefix.startsWith(windowsNamespacePrefix), true);
    const seenPrefixes = [];
    const mkdtemp = fs.mkdtemp;
    const child = Object.assign(new EventEmitter(), { pid: 434343, exitCode: null, signalCode: null, kill() { return true; } });
    t.mock.method(childProcess, 'spawn', (command, args, options) => {
      if (command !== helperExecutable) return originalSpawn(command, args, options);
      spawnCalls.push({ command, args });
      const configPath = args[1];
      queueMicrotask(async () => {
        const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
        await fs.writeFile(config.status, JSON.stringify({ ready: true, pid: child.pid }));
        child.emit('spawn');
      });
      return child;
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

    fs.mkdtemp = async (prefix, ...options) => {
      seenPrefixes.push(prefix);
      const created = await mkdtemp(prefix, ...options);
      if (prefix === namespacedJobPrefix) assert.equal(created.startsWith(windowsNamespacePrefix), true);
      return created;
    };
    try {
      const token = 'a'.repeat(48);
      const launched = await hostApi.safeSpawn(executable, ['--version'], {
        cwd: jobRoot,
        resourceDirectory: jobRoot,
        env: { ...process.env, AW_SUBAGENT_PROCESS_TOKEN: token },
      });
      await launched.identityReady;
      assert.equal(spawnCalls.length, 1);
      assert.equal(spawnCalls[0].args[0], '--plugin-config');
      const configPath = spawnCalls[0].args[1];
      assert.equal(configPath.startsWith(windowsNamespacePrefix), false);
      const launchDir = path.dirname(configPath);
      assert.equal(path.dirname(launchDir), jobRoot);
      assert.equal(path.basename(configPath), 'launch.json');
      const launchConfig = JSON.parse(await fs.readFile(configPath, 'utf8'));
      assert.equal(launchConfig.status, path.join(launchDir, 'ready.json'));
      assert.equal(launchConfig.status.startsWith(windowsNamespacePrefix), false);
      assert.ok(protectedTargets.includes(launchDir));
      assert.ok(protectedTargets.includes(configPath));
      await fs.rm(launchDir, { recursive: true, force: true });

      rejectConfigProtect = true;
      await assert.rejects(
        hostApi.safeSpawn(executable, ['--version'], {
          cwd: jobRoot,
          resourceDirectory: jobRoot,
          env: { ...process.env, AW_SUBAGENT_PROCESS_TOKEN: token },
        }),
        { code: 'platformOperationFailed' },
      );
      assert.deepEqual(seenPrefixes, [namespacedJobPrefix, namespacedJobPrefix]);
      assert.deepEqual(await fs.readdir(jobRoot), ['node.exe']);
    } finally {
      fs.mkdtemp = mkdtemp;
    }
  });
});

// Test Value Gate: on Windows a detached worker intentionally runs outside a
// Windows Job while its attached adapter owns the windows-job scope. Expired
// stopRun must stop the detached worker first, refresh owner.json, and then
// stop/confirm any windows-job child tree without dropping its scope or
// weakening stopOwnedTree's fail-closed scope requirement.
test('Windows expired stopRun separates detached worker termination from windows-job tree cleanup', async (t) => {
  const homeRoot = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-win-expired-stop-'));
  t.after(() => fs.rm(homeRoot, { recursive: true, force: true }));
  const sid = 'S-1-5-21-123-456-789-1001';
  const hour = 3600000;
  const workerPid = 44441;
  const workerStarted = '133700000000000000';
  const adapterPid = 44442;
  const adapterStarted = '133700000000000100';

  let workerLive = false;
  let adapterLive = false;
  let workerReusedStarted = null;
  let adapterReusedStarted = null;
  let workerIdentityFailure = null;
  let workerStopResult = null;
  let adapterStopResult = null;
  let adapterTableFailure = null;
  let racingChild = null;
  let onWorkerStop = null;
  const ops = [];

  const hostApi = windowsHostFixture(t, async (_command, _args, _options, request) => {
    if (!request) return { stdout: `"fixture","${sid}"\r\n` };
    const { operation, input } = request;
    ops.push({ operation, input });
    if (operation === 'rootPublish') {
      await fs.rename(input.source, input.destination);
      return { result: true };
    }
    if (operation === 'processTable') {
      if (adapterTableFailure && !workerLive && input.requiredPids.includes(adapterPid)) return adapterTableFailure;
      const rows = [{ pid: process.pid, ppid: process.ppid, pgid: null, started: '10' }];
      if (workerLive) rows.push({ pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted });
      else if (workerReusedStarted) rows.push({ pid: workerPid, ppid: 0, pgid: null, started: workerReusedStarted });
      if (adapterLive) rows.push({ pid: adapterPid, ppid: workerPid, pgid: null, started: adapterStarted });
      else if (adapterReusedStarted) rows.push({ pid: adapterPid, ppid: 0, pgid: null, started: adapterReusedStarted });
      if (racingChild) rows.push(racingChild);
      return { result: rows };
    }
    if (operation === 'processIdentity') {
      if (input.pid === workerPid) {
        if (workerIdentityFailure) return workerIdentityFailure();
        if (workerLive) return { result: { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted } };
      }
      if (input.pid === adapterPid && adapterLive) return { result: { pid: adapterPid, ppid: workerPid, pgid: null, started: adapterStarted } };
      if (input.pid === racingChild?.pid) {
        racingChild = { ...racingChild, ppid: 0, started: '133700000000999999' };
        return { code: 250, stderr: 'aw-windows-job: native operation failed code=accessDenied\n' };
      }
      return { result: null };
    }
    if (operation === 'processStop') {
      if (input.pid === workerPid && input.started === workerStarted && input.sid === sid) {
        if (workerStopResult) return workerStopResult();
        if (onWorkerStop) await onWorkerStop();
        workerLive = false;
        return { result: true };
      }
      if (input.pid === adapterPid && input.started === adapterStarted && input.sid === sid) {
        if (adapterStopResult) return adapterStopResult();
        adapterLive = false;
        return { result: true };
      }
      return { result: false };
    }
    if (operation === 'jobStop') {
      adapterLive = false;
      return { result: [] };
    }
    return { result: true };
  });

  const owner = await hostApi.currentUserIdentity();
  const store = await import('../commands/scripts/runtime/store.mjs');
  const files = await import('../commands/scripts/runtime/files.mjs');
  const { stopOwnedWindowsProcess } = await import('../commands/scripts/runtime/processes.mjs');
  const { stopRun } = await import('../commands/scripts/runtime/commands.mjs');
  const context = await store.storeContext({ homeRoot, retentionHours: 24, sourceIdentity });
  const resetHostState = () => {
    ops.length = 0;
    workerLive = false;
    adapterLive = false;
    workerReusedStarted = null;
    adapterReusedStarted = null;
    workerIdentityFailure = null;
    workerStopResult = null;
    adapterStopResult = null;
    adapterTableFailure = null;
    racingChild = null;
    onWorkerStop = null;
  };

  // 1. Live detached worker (no scope), processes=[], concurrent expired finalization.
  {
    ops.length = 0;
    workerLive = true;
    adapterLive = false;
    onWorkerStop = null;
    const run = await store.createRun(context, 'win-expired-live-worker', homeRoot, sourceIdentity, { executor: 'fixture' });
    await store.publishRun(context, run);
    run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, ownership: run.meta.token, owner };
    await files.atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    const origLstat = fs.lstat.bind(fs);
    let injected = false;
    const lstatMock = t.mock.method(fs, 'lstat', async (target, ...args) => {
      if (target === path.join(run.directory, 'snapshot.json') && !injected) {
        injected = true;
        await files.atomicJson(path.join(run.directory, 'owner.json'), {
          ...run.meta, terminalAt: Date.now() - 48 * hour, localTreeStopped: false,
        });
        await files.atomicJson(path.join(run.directory, 'final.json'), {
          schema: store.RUN_SCHEMA, state: 'unknown', code: 'localTreeStopUnconfirmed',
          answerKind: 'missing', answerBytes: 0, generationStarted: true, backendExitCode: 0,
          localTreeStopped: false, remoteStopConfirmed: false,
        });
      }
      return origLstat(target, ...args);
    });
    try {
      const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
      assert.equal(stopped.exitCode, 0, stopped.text);
      const body = JSON.parse(stopped.text);
      assert.equal(body.local_stopped, true, stopped.text);
      assert.equal(body.remote_stop_confirmed, false, stopped.text);
      assert.equal(workerLive, false);
      assert.equal(ops.some((entry) => entry.operation === 'processStop' && entry.input.pid === workerPid), true);
      const savedOwner = await files.readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
      assert.equal(savedOwner.localTreeStopped, true);
      assert.deepEqual(savedOwner.processes, []);
      assert.equal(await fs.lstat(path.join(run.directory, 'adapter')).then(() => true, () => false), false);
    } finally {
      lstatMock.mock.restore();
    }
  }

  // 2. Live detached worker writes a windows-job adapter into owner.json right before termination:
  // stopRun must stop the worker first, refresh owner.json, call jobStop, and preserve the job scope.
  {
    ops.length = 0;
    workerLive = true;
    adapterLive = true;
    const run = await store.createRun(context, 'win-expired-live-with-job', homeRoot, sourceIdentity, { executor: 'fixture' });
    await store.publishRun(context, run);
    const jobScope = { kind: 'windows-job', name: `Local\\aw-subagent-${'b'.repeat(32)}`, sid };
    const adapterRecord = { pid: adapterPid, ppid: workerPid, pgid: null, started: adapterStarted, ownership: run.meta.token, owner, scope: jobScope };
    run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, ownership: run.meta.token, owner };
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = false;
    await files.atomicJson(path.join(run.directory, 'owner.json'), run.meta);
    onWorkerStop = async () => {
      await files.atomicJson(path.join(run.directory, 'owner.json'), { ...run.meta, processes: [adapterRecord] });
      await files.atomicJson(path.join(run.directory, 'final.json'), {
        schema: store.RUN_SCHEMA, state: 'unknown', code: 'localTreeStopUnconfirmed',
        answerKind: 'missing', answerBytes: 0, generationStarted: true, backendExitCode: 0,
        localTreeStopped: false, remoteStopConfirmed: true,
      });
    };

    const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    onWorkerStop = null;
    assert.equal(stopped.exitCode, 0, stopped.text);
    const body = JSON.parse(stopped.text);
    assert.equal(body.local_stopped, true, stopped.text);
    assert.equal(body.remote_stop_confirmed, true, stopped.text);
    const workerStopIndex = ops.findIndex((entry) => entry.operation === 'processStop' && entry.input.pid === workerPid);
    const jobStopIndex = ops.findIndex((entry) => entry.operation === 'jobStop' && entry.input.name === jobScope.name);
    assert.ok(workerStopIndex >= 0, 'expected worker processStop');
    assert.ok(jobStopIndex > workerStopIndex, 'expected jobStop after worker termination and owner refresh');
    const savedOwner = await files.readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
    assert.equal(savedOwner.localTreeStopped, true);
    assert.deepEqual(savedOwner.processes, [adapterRecord]);
  }

  // 3. Dead worker with expired terminalAt and a windows-job adapter: must call jobStop and retain scope.
  {
    ops.length = 0;
    workerLive = false;
    adapterLive = false;
    onWorkerStop = null;
    const run = await store.createRun(context, 'win-expired-dead-with-job', homeRoot, sourceIdentity, { executor: 'fixture' });
    await store.publishRun(context, run);
    const jobScope = { kind: 'windows-job', name: `Local\\aw-subagent-${'c'.repeat(32)}`, sid };
    const adapterRecord = { pid: adapterPid, ppid: workerPid, pgid: null, started: adapterStarted, ownership: run.meta.token, owner, scope: jobScope };
    run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, ownership: run.meta.token, owner };
    run.meta.processes = [adapterRecord];
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = false;
    await files.atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(stopped.exitCode, 0, stopped.text);
    assert.equal(JSON.parse(stopped.text).local_stopped, true, stopped.text);
    assert.equal(ops.some((entry) => entry.operation === 'jobStop' && entry.input.name === jobScope.name), true);
    const savedOwner = await files.readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
    assert.equal(savedOwner.localTreeStopped, true);
    assert.deepEqual(savedOwner.processes, [adapterRecord]);
  }

  // 4. Fail-closed honesty: unowned live worker must NOT confirm stop or overwrite owner.json,
  // even when processes[0] has a windows-job scope.
  {
    ops.length = 0;
    workerLive = true;
    adapterLive = false;
    onWorkerStop = null;
    const run = await store.createRun(context, 'win-expired-unowned-worker', homeRoot, sourceIdentity, { executor: 'fixture' });
    await store.publishRun(context, run);
    const jobScope = { kind: 'windows-job', name: `Local\\aw-subagent-${'d'.repeat(32)}`, sid };
    const adapterRecord = { pid: adapterPid, ppid: workerPid, pgid: null, started: adapterStarted, ownership: run.meta.token, owner, scope: jobScope };
    // Missing ownership token prevents ownsProcess from signaling or falsely confirming exit.
    run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, owner };
    run.meta.processes = [adapterRecord];
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = false;
    await files.atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(stopped.exitCode, 1, stopped.text);
    const body = JSON.parse(stopped.text);
    assert.equal(body.local_stopped, false, stopped.text);
    assert.equal(body.code, 'localStopUnconfirmed', stopped.text);
    assert.equal(ops.some((entry) => entry.operation === 'processStop'), false);
    assert.equal(ops.some((entry) => entry.operation === 'jobStop'), false);
    const savedOwner = await files.readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
    assert.equal(savedOwner.localTreeStopped, false);
    assert.deepEqual(savedOwner.processes, [adapterRecord]);
  }

  // 5. Fail-closed honesty: dead worker with expired terminalAt and a scopeless processes[0]
  // must still return localStopUnconfirmed (stopOwnedTree Boolean(scope) invariant preserved).
  {
    ops.length = 0;
    workerLive = false;
    adapterLive = false;
    onWorkerStop = null;
    const run = await store.createRun(context, 'win-expired-scopeless-child', homeRoot, sourceIdentity, { executor: 'fixture' });
    await store.publishRun(context, run);
    const scopelessAdapter = { pid: adapterPid, ppid: workerPid, pgid: null, started: adapterStarted, ownership: run.meta.token, owner };
    run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, ownership: run.meta.token, owner };
    run.meta.processes = [scopelessAdapter];
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = false;
    await files.atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(stopped.exitCode, 1, stopped.text);
    const body = JSON.parse(stopped.text);
    assert.equal(body.local_stopped, false, stopped.text);
    assert.equal(body.code, 'localStopUnconfirmed', stopped.text);
  }

  // 6. Unrecorded live descendant (e.g. adapter identityReady failed so processes=[]):
  // killing only the worker must NOT confirm local_stopped=true or remove scratch,
  // and persisting the observed unrecorded descendant keeps retries fail-closed.
  {
    resetHostState();
    workerLive = true;
    adapterLive = true;
    // Leave adapter alive even after processStop(adapter) to test both live survivor and retry honesty.
    adapterStopResult = () => ({ result: false });
    const run = await store.createRun(context, 'win-expired-unrecorded-child', homeRoot, sourceIdentity, { executor: 'fixture' });
    await store.publishRun(context, run);
    run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, ownership: run.meta.token, owner };
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = false;
    await files.atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    const first = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(first.exitCode, 1, first.text);
    const firstBody = JSON.parse(first.text);
    assert.equal(firstBody.local_stopped, false, first.text);
    assert.equal(firstBody.code, 'localStopUnconfirmed', first.text);
    assert.equal(workerLive, false);
    assert.equal(await fs.lstat(path.join(run.directory, 'adapter')).then(() => true, () => false), true);
    const savedAfterFirst = await files.readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
    assert.equal(savedAfterFirst.localTreeStopped, false);
    assert.equal(savedAfterFirst.processes.some((row) => row.pid === adapterPid && row.started === adapterStarted), true);

    // Retry after worker is dead must remain fail-closed rather than treating processes as empty.
    const retry = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(retry.exitCode, 1, retry.text);
    assert.equal(JSON.parse(retry.text).code, 'localStopUnconfirmed', retry.text);
    assert.equal(await fs.lstat(path.join(run.directory, 'adapter')).then(() => true, () => false), true);
  }

  // 7a. Phase 1 PID reuse race: worker exits and its PID is reused by a protected process
  // between workerAlive and processIdentity (exit 250 accessDenied). Rechecking processTable
  // proves the original worker exited, so stopRun must still reach jobStop and confirm stop.
  {
    resetHostState();
    workerLive = true;
    adapterLive = true;
    workerIdentityFailure = () => {
      workerLive = false;
      workerReusedStarted = '133700000000999999';
      return { code: 250, stderr: 'aw-windows-job: native operation failed code=accessDenied\n' };
    };
    const run = await store.createRun(context, 'win-expired-p1-pid-reuse', homeRoot, sourceIdentity, { executor: 'fixture' });
    await store.publishRun(context, run);
    const jobScope = { kind: 'windows-job', name: `Local\\aw-subagent-${'e'.repeat(32)}`, sid };
    const adapterRecord = { pid: adapterPid, ppid: workerPid, pgid: null, started: adapterStarted, ownership: run.meta.token, owner, scope: jobScope };
    run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, ownership: run.meta.token, owner };
    run.meta.processes = [adapterRecord];
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = false;
    await files.atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(stopped.exitCode, 0, stopped.text);
    assert.equal(JSON.parse(stopped.text).local_stopped, true, stopped.text);
    assert.equal(ops.some((entry) => entry.operation === 'jobStop' && entry.input.name === jobScope.name), true);
    const savedOwner = await files.readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
    assert.equal(savedOwner.localTreeStopped, true);
    assert.deepEqual(savedOwner.processes, [adapterRecord]);
  }

  // 7b. Phase 2 job-helper concurrent exit/PID reuse: after jobStop empties the job,
  // processStop(adapterPid) hits exit 250 while processTable proves adapterPid exited/reused.
  {
    resetHostState();
    workerLive = false;
    adapterLive = true;
    let jobStopped = false;
    const origJobAdapterStop = () => {
      adapterLive = false;
      adapterReusedStarted = '133700000000888888';
      return { code: 250, stderr: 'aw-windows-job: native operation failed code=accessDenied\n' };
    };
    adapterStopResult = origJobAdapterStop;
    const run = await store.createRun(context, 'win-expired-p2-helper-exit', homeRoot, sourceIdentity, { executor: 'fixture' });
    await store.publishRun(context, run);
    const jobScope = { kind: 'windows-job', name: `Local\\aw-subagent-${'f'.repeat(32)}`, sid };
    const adapterRecord = { pid: adapterPid, ppid: workerPid, pgid: null, started: adapterStarted, ownership: run.meta.token, owner, scope: jobScope };
    run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, ownership: run.meta.token, owner };
    run.meta.processes = [adapterRecord];
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = false;
    await files.atomicJson(path.join(run.directory, 'owner.json'), run.meta);
    // Keep adapterLive=true across jobStop so stopOwnedTree attempts stopWindowsProcess(root)
    // and hits the concurrent helper-exit exit-250 path.
    const prevExecute = executeNative;
    executeNative = async (command, args, options, request) => {
      if (request?.operation === 'jobStop') { jobStopped = true; ops.push({ operation: 'jobStop', input: request.input }); return { result: [] }; }
      return prevExecute(command, args, options, request);
    };
    try {
      const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
      assert.equal(jobStopped, true);
      assert.equal(stopped.exitCode, 0, stopped.text);
      assert.equal(JSON.parse(stopped.text).local_stopped, true, stopped.text);
      const savedOwner = await files.readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
      assert.equal(savedOwner.localTreeStopped, true);
      assert.deepEqual(savedOwner.processes, [adapterRecord]);
    } finally {
      executeNative = prevExecute;
    }
  }

  // 7c. Native processStop failure on a STILL-ALIVE worker must propagate platformOperationFailed
  // and never call jobStop or overwrite owner.json.
  {
    resetHostState();
    workerLive = true;
    adapterLive = true;
    workerStopResult = () => ({ code: 250, stderr: 'aw-windows-job: native operation failed code=accessDenied\n' });
    const run = await store.createRun(context, 'win-expired-p1-still-alive-err', homeRoot, sourceIdentity, { executor: 'fixture' });
    await store.publishRun(context, run);
    const jobScope = { kind: 'windows-job', name: `Local\\aw-subagent-${'1'.repeat(32)}`, sid };
    const adapterRecord = { pid: adapterPid, ppid: workerPid, pgid: null, started: adapterStarted, ownership: run.meta.token, owner, scope: jobScope };
    run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, ownership: run.meta.token, owner };
    run.meta.processes = [adapterRecord];
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = false;
    await files.atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    await assert.rejects(
      stopRun(context, { operation: 'stop', runs: [run.handle], json: true }),
      { code: 'platformOperationFailed' },
    );
    assert.equal(ops.some((entry) => entry.operation === 'jobStop'), false);
    const savedOwner = await files.readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
    assert.equal(savedOwner.localTreeStopped, false);
    assert.deepEqual(savedOwner.processes, [adapterRecord]);
  }

  // 8. processStop returning false while original worker remains alive stays fail-closed,
  // and stopOwnedWindowsProcess rejects out-of-range uint32 PIDs without native errors.
  {
    resetHostState();
    workerLive = true;
    adapterLive = false;
    workerStopResult = () => ({ result: false });
    const run = await store.createRun(context, 'win-expired-stop-false-still-alive', homeRoot, sourceIdentity, { executor: 'fixture' });
    await store.publishRun(context, run);
    const jobScope = { kind: 'windows-job', name: `Local\\aw-subagent-${'2'.repeat(32)}`, sid };
    const adapterRecord = { pid: adapterPid, ppid: workerPid, pgid: null, started: adapterStarted, ownership: run.meta.token, owner, scope: jobScope };
    run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, ownership: run.meta.token, owner };
    run.meta.processes = [adapterRecord];
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = false;
    await files.atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(stopped.exitCode, 1, stopped.text);
    assert.equal(JSON.parse(stopped.text).code, 'localStopUnconfirmed', stopped.text);
    assert.equal(ops.some((entry) => entry.operation === 'jobStop'), false);
    const savedOwner = await files.readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
    assert.equal(savedOwner.localTreeStopped, false);
    assert.deepEqual(savedOwner.processes, [adapterRecord]);

    assert.equal(
      await stopOwnedWindowsProcess({ pid: 0x100000000, started: '1', ownership: run.meta.token, owner }, run.meta.token),
      false,
    );
  }

  // 9. A failed cleanup must leave evidence for retries even if the worker
  // claimed its tree had stopped before publishing any descendant identities.
  const unrecordedRun = async (name) => {
    resetHostState();
    workerLive = true;
    adapterLive = true;
    const run = await store.createRun(context, name, homeRoot, sourceIdentity, { executor: 'fixture' });
    await store.publishRun(context, run);
    run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, ownership: run.meta.token, owner };
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = true;
    const ownerPath = path.join(run.directory, 'owner.json');
    await files.atomicJson(ownerPath, run.meta);
    const stop = () => stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    const checkScratch = async () => assert.ok((await fs.lstat(path.join(run.directory, 'adapter'))).isDirectory());
    const checkUnconfirmed = async () => {
      const result = await stop();
      assert.equal(result.exitCode, 1, result.text);
      const body = JSON.parse(result.text);
      assert.equal(body.local_stopped, false, result.text);
      assert.equal(body.code, 'localStopUnconfirmed', result.text);
      await checkScratch();
    };
    return { ownerPath, stop, checkScratch, checkUnconfirmed };
  };

  for (const operation of ['processStop', 'processTable']) {
    await t.test(`unrecorded descendant survives ${operation} failure in owner.json`, async () => {
      const { ownerPath, stop, checkScratch, checkUnconfirmed } = await unrecordedRun(`win-expired-${operation}`);
      const failure = { code: 250, stderr: 'aw-windows-job: native operation failed code=accessDenied\n' };
      if (operation === 'processStop') adapterStopResult = () => failure;
      else adapterTableFailure = failure;
      await assert.rejects(stop(), { code: 'platformOperationFailed' });
      assert.equal(workerLive, false);
      assert.equal(adapterLive, true);
      await checkScratch();
      const saved = await files.readJson(ownerPath, 1024 * 1024);
      assert.deepEqual(saved.processes.map(({ pid, started }) => [pid, started]), [[adapterPid, adapterStarted]]);
      assert.equal(saved.localTreeStopped, false);

      adapterTableFailure = null;
      if (operation === 'processStop') adapterStopResult = () => ({ result: false });
      await checkUnconfirmed();
      assert.equal(adapterLive, operation === 'processStop');
    });
  }

  await t.test('PID reuse during child identity lookup still allows stopping the unrecorded adapter', async () => {
    const { checkUnconfirmed } = await unrecordedRun('win-expired-child-pid-reuse');
    const child = { pid: 44443, ppid: adapterPid, pgid: null, started: '133700000000000200' };
    racingChild = child;
    await checkUnconfirmed();
    assert.equal(workerLive, false);
    assert.notEqual(racingChild.started, child.started);
    assert.equal(ops.some((entry) => entry.operation === 'processStop' && entry.input.pid === child.pid), false);
    assert.equal(adapterLive, false);
    await checkUnconfirmed();
  });

  // 10. Dead Windows worker with processes=[] and processLaunchStarted=true (e.g. crash between
  // safeSpawn and owner.json registration, or child.identityReady resolved null):
  // (a) when worker PID was not reused, stopRun discovers, persists, and kills unrecorded descendants
  //     while staying fail-closed (no windows-job scope);
  // (b) when worker PID was reused so descendant scan is skipped, processLaunchStarted=true still
  //     prevents false local_stopped=true and preserves scratch.
  await t.test('dead Windows worker with empty processes stops visible unrecorded child and stays fail-closed on PID reuse', async () => {
    // 10a. Unrecorded descendant visible after dead worker (!pidReused).
    {
      resetHostState();
      workerLive = false;
      adapterLive = true;
      const run = await store.createRun(context, 'win-dead-unrecorded-child', homeRoot, sourceIdentity, { executor: 'fixture' });
      await store.publishRun(context, run);
      run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, ownership: run.meta.token, owner };
      run.meta.processes = [];
      run.meta.processLaunchStarted = true;
      run.meta.localTreeStopped = false;
      await files.atomicJson(path.join(run.directory, 'owner.json'), run.meta);

      const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
      assert.equal(stopped.exitCode, 1, stopped.text);
      const body = JSON.parse(stopped.text);
      assert.equal(body.local_stopped, false, stopped.text);
      assert.equal(body.code, 'localStopUnconfirmed', stopped.text);
      assert.equal(adapterLive, false, 'expected visible unrecorded descendant to be stopped');
      assert.ok((await fs.lstat(path.join(run.directory, 'adapter'))).isDirectory(), 'scratch must stay intact');
      const saved = await files.readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
      assert.equal(saved.localTreeStopped, false);
      assert.deepEqual(saved.processes.map(({ pid, started }) => [pid, started]), [[adapterPid, adapterStarted]]);
    }

    // 10b. Worker PID reused so descendant scan is skipped: processLaunchStarted=true still fails closed.
    {
      resetHostState();
      workerLive = false;
      workerReusedStarted = '133700000000999999';
      adapterLive = true;
      const run = await store.createRun(context, 'win-dead-reused-launch-started', homeRoot, sourceIdentity, { executor: 'fixture' });
      await store.publishRun(context, run);
      run.meta.worker = { pid: workerPid, ppid: process.pid, pgid: null, started: workerStarted, ownership: run.meta.token, owner };
      run.meta.processes = [];
      run.meta.processLaunchStarted = true;
      run.meta.localTreeStopped = false;
      await files.atomicJson(path.join(run.directory, 'owner.json'), run.meta);

      const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
      assert.equal(stopped.exitCode, 1, stopped.text);
      const body = JSON.parse(stopped.text);
      assert.equal(body.local_stopped, false, stopped.text);
      assert.equal(body.code, 'localStopUnconfirmed', stopped.text);
      assert.ok((await fs.lstat(path.join(run.directory, 'adapter'))).isDirectory(), 'scratch must stay intact');
      const saved = await files.readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
      assert.equal(saved.localTreeStopped, false);
      assert.deepEqual(saved.processes, []);
    }
  });
});
