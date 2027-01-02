import { describe, expect, it } from 'vitest';

import {
  canRetryReadOnlyProbeTimeout,
  isReadOnlyInventoryQuery,
  resolveReadOnlyProbeBudget,
} from '../../src/platforms/read-only-retry-policy.js';
import { NativeCliError } from '../../src/utils/native-cli.js';

describe('read-only-retry-policy', () => {
  it('allocates 10s initial + 10s retry for Windows heavy version probes and 5s + 5s elsewhere', () => {
    for (const platform of ['copilot', 'grok', 'antigravity'] as const) {
      expect(resolveReadOnlyProbeBudget(
        { kind: 'first-version', platform, isFirstCandidate: true },
        'win32',
        'x64',
        {},
      )).toEqual({ initialTimeoutMs: 10_000, retryTimeoutMs: 10_000 });
      expect(resolveReadOnlyProbeBudget(
        { kind: 'first-version', platform, isFirstCandidate: false },
        'win32',
        'x64',
        {},
      )).toEqual({ initialTimeoutMs: 10_000 });
    }
    expect(resolveReadOnlyProbeBudget(
      { kind: 'first-version', platform: 'codex', isFirstCandidate: true },
      'darwin',
      'x64',
      {},
    )).toEqual({ initialTimeoutMs: 5_000, retryTimeoutMs: 5_000 });
  });

  it('disables implicit retry when AW_NATIVE_CLI_TIMEOUT_MS is set (case-insensitively on Windows)', () => {
    expect(resolveReadOnlyProbeBudget(
      { kind: 'first-version', platform: 'copilot', isFirstCandidate: true },
      'win32',
      'x64',
      { Aw_Native_Cli_Timeout_Ms: '1200' },
    )).toEqual({ initialTimeoutMs: 10_000 });
    expect(resolveReadOnlyProbeBudget(
      { kind: 'json-inventory', route: 'claude-marketplace', args: ['plugin', 'list', '--json'] },
      'linux',
      'x64',
      { AW_NATIVE_CLI_TIMEOUT_MS: '1000' },
    )).toEqual({ initialTimeoutMs: 5_000 });
  });

  it('strictly whitelists read-only JSON inventories and excludes opencode standalone, pi list, and writes', () => {
    expect(isReadOnlyInventoryQuery('claude-marketplace', ['plugin', 'list', '--json'])).toBe(true);
    expect(isReadOnlyInventoryQuery('copilot-marketplace', ['plugin', 'marketplace', 'list', '--json'])).toBe(true);
    expect(isReadOnlyInventoryQuery('grok-directory', ['inspect', '--json'])).toBe(true);
    expect(isReadOnlyInventoryQuery('grok-directory', ['plugin', 'list', '--json'])).toBe(false);
    expect(isReadOnlyInventoryQuery('antigravity-cli', ['plugin', 'list', '--json'])).toBe(true);
    expect(isReadOnlyInventoryQuery('codex-marketplace', ['plugin', 'list'])).toBe(true);

    expect(isReadOnlyInventoryQuery('opencode-directory', ['api', 'GET', '--standalone'])).toBe(false);
    expect(isReadOnlyInventoryQuery('pi-package', ['list'])).toBe(false);
    expect(isReadOnlyInventoryQuery('claude-marketplace', ['plugin', 'install', 'demo'])).toBe(false);
  });

  it('enforces all runtime retry hard gates', () => {
    const budget = { initialTimeoutMs: 5_000, retryTimeoutMs: 5_000 };
    const invocation = { command: 'claude', args: ['plugin', 'list', '--json'] };
    const cleanTimeout = new NativeCliError({ invocation, exitCode: 124, stdout: '', stderr: '', reason: 'timeout' });
    const dirtyTimeout = new NativeCliError({
      invocation, exitCode: 124, stdout: '', stderr: '', reason: 'timeout',
      cleanupError: new Error('cleanup unconfirmed'),
    });
    const controller = new AbortController();
    expect(canRetryReadOnlyProbeTimeout(cleanTimeout, budget, controller.signal)).toBe(true);
    expect(canRetryReadOnlyProbeTimeout(dirtyTimeout, budget, controller.signal)).toBe(false);
    expect(canRetryReadOnlyProbeTimeout(cleanTimeout, { initialTimeoutMs: 5_000 }, controller.signal)).toBe(false);
    controller.abort();
    expect(canRetryReadOnlyProbeTimeout(cleanTimeout, budget, controller.signal)).toBe(false);
  });
});
