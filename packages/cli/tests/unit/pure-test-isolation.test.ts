import { describe, expect, it } from 'vitest';

import {
  assertTestPathAccess,
  assertTestReadablePath,
  assertTestWritablePath,
  setTestPathFenceHookForTests,
} from '../../src/utils/test-path-fence.js';

describe('pure test isolation setup', () => {
  it('runs with the pure sentinel HOME rather than full filesystem isolation', () => {
    expect(process.env.HOME).toContain('aw-pure-test-home-');
    expect(process.env.HOME).not.toContain('aw-test-isolation-');
  });

  it('rejects assertTestPathAccess reads immediately with TestPathFenceError', () => {
    let caught: unknown;
    try {
      assertTestReadablePath('/virtual/pure-read.json', 'pure-unit-read', 'keep pure tests off disk');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const fenceError = caught as Error;
    expect(fenceError.name).toBe('TestPathFenceError');
    expect(fenceError.message).toContain('read');
    expect(fenceError.message).toContain('/virtual/pure-read.json');
    expect(fenceError.message).toContain('pure-unit-read');
    expect(fenceError.message).toContain('filesystem-isolated');
    expect(fenceError.message).toContain('keep pure tests off disk');
  });

  it('rejects assertTestPathAccess writes immediately with TestPathFenceError', () => {
    let caught: unknown;
    try {
      assertTestWritablePath('/virtual/pure-write.json', 'pure-unit-write');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const fenceError = caught as Error;
    expect(fenceError.name).toBe('TestPathFenceError');
    expect(fenceError.message).toContain('write');
    expect(fenceError.message).toContain('/virtual/pure-write.json');
    expect(fenceError.message).toContain('pure-unit-write');
    expect(fenceError.message).toContain('filesystem-isolated');
  });

  it('restores the rejecting path fence on the next test even if cleared during a test', () => {
    setTestPathFenceHookForTests(null);
    expect(() => assertTestPathAccess({
      access: 'read',
      path: '/virtual/cleared-temporarily.json',
      source: 'hook-reset-probe',
    })).not.toThrow();
  });

  it('has the rejecting path fence active again after the previous test cleared it', () => {
    expect(() => assertTestPathAccess({
      access: 'write',
      path: '/virtual/restored-after-clear.json',
      source: 'hook-restored-probe',
    })).toThrowError(expect.objectContaining({
      name: 'TestPathFenceError',
    }));
  });
});
