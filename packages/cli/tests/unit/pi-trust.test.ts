import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import {
  canonicalizeHostTrustPath, findNearestPiTrustEntry, grantHostProjectTrust, inspectHostProjectTrust, parsePiTrustStore,
} from '../../src/platforms/host-trust.js';

function fixture() {
  const projectRoot = getCurrentSourceTestIsolation().layout.fixtureCwd;
  const hostConfigRoot = path.join(projectRoot, 'agent');
  return { platform: 'pi' as const, hostConfigRoot, projectRoot, trustFilePath: path.join(hostConfigRoot, 'trust.json'), piUserSettings: {} };
}

describe('Pi project trust', () => {
  it('accepts a BOM and retains all supported decisions, including unusual keys', () => {
    const raw = '{"__proto__":null,"/a":true,"/b":false}';
    expect(parsePiTrustStore(`\uFEFF${raw}`)).toEqual(JSON.parse(raw));
  });

  it.each(['{', 'null', '[]', 'true', '{"a":0}', '{"a":"true"}', '{"a":{}}'])('rejects invalid store %s', (raw) => {
    expect(() => parsePiTrustStore(raw)).toThrow();
  });

  it.each([
    ['linux', '/alias', '/real', path.posix],
    ['win32', 'C:\\Alias', 'D:\\Real', path.win32],
  ] as const)('resolves the nearest existing ancestor and missing suffix on %s', async (osPlatform, alias, real, api) => {
    const realpath = async (file: string) => {
      if (file === alias) return real;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    };
    expect(await canonicalizeHostTrustPath(api.join(alias, 'a', 'b'), { osPlatform, realpath })).toBe(api.join(real, 'a', 'b'));
    expect(await canonicalizeHostTrustPath(alias, { osPlatform, realpath })).toBe(real);
  });

  it('does not infer trust through an inaccessible project', async () => {
    const realpath = async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
    await expect(canonicalizeHostTrustPath('/private/a', { osPlatform: 'linux', realpath })).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('matches whole path segments, skips null and folds case only on Windows', () => {
    const store = { '/': true, '/root': false, '/root/sub': null };
    expect(findNearestPiTrustEntry(store, '/root/sub/project', 'linux')).toEqual({ path: '/root', decision: false });
    expect(findNearestPiTrustEntry(store, '/Root/sub', 'linux')).toEqual({ path: '/', decision: true });
    expect(findNearestPiTrustEntry({ '/root': true }, '/rooted', 'linux')).toBeNull();
    expect(findNearestPiTrustEntry({ 'C:\\Work': false, 'C:\\Work\\Sub': null }, 'c:\\work\\sub', 'win32'))
      .toEqual({ path: 'C:\\Work', decision: false });
    expect(findNearestPiTrustEntry({ 'C:\\Work': true, 'C:\\WORK': false }, 'C:\\Work', 'win32')?.decision).toBe(false);
  });

  it.each([
    [undefined, 'required', 'ask'], ['ask', 'required', 'ask'], ['never', 'denied', 'never'],
    ['always', 'trusted', 'always'], ['sometimes', 'unknown', 'unknown'], [null, 'unknown', 'unknown'],
  ])('uses defaultProjectTrust=%j only in the absence of a decision', async (value, state, defaultProjectTrust) => {
    const input = fixture();
    const observed = await inspectHostProjectTrust({ ...input, piUserSettings: { defaultProjectTrust: value } });
    expect(observed).toEqual({ platform: 'pi', state, detail: { defaultProjectTrust, savedDecision: null }, trustFilePath: input.trustFilePath,
      rawTrustFileText: null, canonicalProjectRoot: await fs.realpath(input.projectRoot) });
    expect(await fs.pathExists(input.hostConfigRoot)).toBe(false);
  });

  it.each(['invalid', 'oversized', 'directory', 'symlink'])('never replaces an unsafe %s store', async (kind) => {
    const input = fixture();
    const { hostConfigRoot, projectRoot, trustFilePath } = input;
    await fs.ensureDir(hostConfigRoot);
    if (kind === 'directory') await fs.ensureDir(trustFilePath);
    else if (kind === 'symlink') {
      const outside = path.join(projectRoot, 'outside.json');
      await fs.outputFile(outside, '{}');
      await fs.symlink(outside, trustFilePath, 'file');
    } else await fs.outputFile(trustFilePath, kind === 'oversized' ? '{}'.padEnd(1024 * 1024 + 1) : '{"a":1}');
    const before = await fs.lstat(trustFilePath);
    await expect(inspectHostProjectTrust(input)).resolves.toMatchObject({ state: 'unknown' });
    await expect(grantHostProjectTrust(input)).rejects.toThrow();
    expect((await fs.lstat(trustFilePath)).ino).toBe(before.ino);
  });

  it.each([true, false])('respects a saved denial (exact=%s) even with an always default', async (exact) => {
    const input = fixture();
    const canonical = await fs.realpath(input.projectRoot);
    const raw = JSON.stringify({ [path.dirname(canonical)]: false, [canonical]: exact ? false : null });
    await fs.outputFile(input.trustFilePath, raw);
    expect(await inspectHostProjectTrust({ ...input, piUserSettings: { defaultProjectTrust: 'always' } }))
      .toMatchObject({ state: 'denied', detail: { savedDecision: false }, rawTrustFileText: raw });
    await expect(grantHostProjectTrust(input)).rejects.toMatchObject({ code: 'piProjectTrustDenied', mutation: 'none' });
    expect(await fs.readFile(input.trustFilePath, 'utf8')).toBe(raw);
  });

  it.each([
    ['before grant', 'never'], ['before rename', 'never'],
    ['before grant', 'malformed'], ['before rename', 'malformed'],
    ['before grant', 'array'], ['before grant', 'unsupported'], ['before grant', 'oversized'],
    ['before grant', 'directory'], ['before grant', 'symlink'],
  ])('rejects user settings changed %s to %s without replacing trust', async (phase, policy) => {
    const input = fixture();
    const settings = path.join(input.hostConfigRoot, 'settings.json');
    const raw = '{"other":true}';
    await fs.outputFile(input.trustFilePath, raw);
    const change = async () => {
      if (policy === 'directory') await fs.ensureDir(settings);
      else if (policy === 'symlink') await fs.symlink(input.trustFilePath, settings, 'file');
      else await fs.writeFile(settings, policy === 'malformed' ? '{' : policy === 'array' ? '[]'
        : policy === 'oversized' ? '{}'.padEnd(1024 * 1024 + 1) : JSON.stringify({ defaultProjectTrust: policy }));
    };
    if (phase === 'before grant') await change();
    const beforeRename = phase === 'before rename' ? change : () => { throw new Error('unexpected replacement'); };
    await expect(grantHostProjectTrust({ ...input, expectedRawText: raw, beforeRename })).rejects.toMatchObject({
      code: policy === 'never' ? 'piProjectTrustDenied' : 'operationPlanStale', mutation: 'none',
    });
    expect(await fs.readFile(input.trustFilePath, 'utf8')).toBe(raw);
    expect((await fs.readdir(input.hostConfigRoot)).sort()).toEqual(['settings.json', 'trust.json']);
  });

  it('atomically grants the canonical project, preserving other decisions and skipping a second write', async () => {
    const input = fixture();
    const { trustFilePath, projectRoot } = input;
    const canonicalProjectRoot = await fs.realpath(projectRoot);
    const raw = '\uFEFF{"z":false,"!":null}';
    await fs.outputFile(trustFilePath, raw);
    const sorted = { '!': null, [canonicalProjectRoot]: true, z: false };
    const expected = `${JSON.stringify(sorted, null, 2)}\n`;
    const result = await grantHostProjectTrust({ ...input, expectedRawText: raw, beforeRename: async (target, temporary) => {
      expect(await fs.readFile(target, 'utf8')).toBe(raw);
      expect(await fs.readFile(temporary, 'utf8')).toBe(expected);
    } });
    expect(result).toEqual({ platform: 'pi', changed: true, canonicalProjectRoot, trustFilePath, previousRawText: raw, currentRawText: expected });
    expect(await fs.readFile(trustFilePath, 'utf8')).toBe(expected);
    expect(await inspectHostProjectTrust({ ...input, piUserSettings: { defaultProjectTrust: 'never' } }))
      .toMatchObject({ state: 'trusted', detail: { savedDecision: true } });
    await fs.outputJson(path.join(input.hostConfigRoot, 'settings.json'), { defaultProjectTrust: 'never' });
    expect(await grantHostProjectTrust({ ...input, beforeRename: () => { throw new Error('unexpected rewrite'); } }))
      .toEqual({ platform: 'pi', changed: false, canonicalProjectRoot, trustFilePath, previousRawText: expected, currentRawText: expected });
  });

  it('rejects a stale snapshot and a denial arriving during atomic replacement without leaving temporary files', async () => {
    const input = fixture();
    const stale = { code: 'operationPlanStale', mutation: 'none' };
    await expect(grantHostProjectTrust({ ...input, expectedRawText: '{}' })).rejects.toMatchObject(stale);
    expect(await fs.pathExists(input.hostConfigRoot)).toBe(false);
    const denial = JSON.stringify({ [await fs.realpath(input.projectRoot)]: false });
    await expect(grantHostProjectTrust({ ...input, expectedRawText: null,
      beforeRename: async () => fs.writeFile(input.trustFilePath, denial) }))
      .rejects.toMatchObject({ code: 'piProjectTrustDenied', mutation: 'none' });
    expect(await fs.readFile(input.trustFilePath, 'utf8')).toBe(denial);
    expect(await fs.readdir(input.hostConfigRoot)).toEqual(['trust.json']);
  });
});
