import path from 'node:path';
import fs from 'fs-extra';
import { parse } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { grantHostProjectTrust, inspectHostProjectTrust, type HostProjectTrustPlatform } from '../../src/platforms/host-trust.js';

const files = { pi: 'trust.json', codex: 'config.toml', copilot: 'config.json', grok: 'trusted_folders.toml' };
const stale = { code: 'operationPlanStale', mutation: 'none' };

async function fixture(platform: HostProjectTrustPlatform) {
  const projectRoot = await fs.realpath(getCurrentSourceTestIsolation().layout.fixtureCwd);
  const hostConfigRoot = path.join(projectRoot, platform);
  return { platform, hostConfigRoot, projectRoot, file: path.join(hostConfigRoot, files[platform]) };
}

describe.each(['pi', 'codex', 'copilot', 'grok'] as const)('%s project trust', (platform) => {
  it('only grants an undecided project and returns the exact bytes without rewriting a second time', async () => {
    const input = await fixture(platform);
    expect(await inspectHostProjectTrust({ ...input, grokInspectProjectTrusted: false })).toMatchObject({
      platform, state: 'required', trustFilePath: input.file, rawTrustFileText: null, canonicalProjectRoot: input.projectRoot,
    });
    await expect(grantHostProjectTrust({ ...input, expectedRawText: '' })).rejects.toMatchObject(stale);
    expect(await fs.pathExists(input.hostConfigRoot)).toBe(false);
    const write = await grantHostProjectTrust({ ...input, expectedRawText: null, nowSeconds: () => 1740000000 });
    const currentRawText = await fs.readFile(input.file, 'utf8');
    expect(write).toMatchObject({ platform, changed: true, previousRawText: null, currentRawText,
      trustFilePath: input.file, canonicalProjectRoot: input.projectRoot });
    if (platform === 'grok') expect(write.decidedAtSeconds).toBe(1740000000);
    expect(await inspectHostProjectTrust({ ...input, grokInspectProjectTrusted: true }))
      .toMatchObject({ state: 'trusted', rawTrustFileText: currentRawText });
    await expect(grantHostProjectTrust({ ...input, beforeRename: () => { throw new Error('unexpected write'); } }))
      .resolves.toMatchObject({ changed: false, previousRawText: currentRawText, currentRawText });
  });

  it('preserves a concurrent creation even if the new file has no decisions', async () => {
    const input = await fixture(platform);
    const raw = platform === 'pi' || platform === 'copilot' ? '{}' : '';
    await expect(grantHostProjectTrust({ ...input, beforeRename: (file) => fs.writeFile(file, raw) }))
      .rejects.toMatchObject(stale);
    expect(await fs.readFile(input.file, 'utf8')).toBe(raw);
    expect(await fs.readdir(input.hostConfigRoot)).toEqual([files[platform]]);
  });

  it('reports a stale plan if the file becomes malformed before rename', async () => {
    const input = await fixture(platform);
    await expect(grantHostProjectTrust({ ...input, beforeRename: (file) => fs.writeFile(file, '[') }))
      .rejects.toMatchObject(stale);
    expect(await fs.readFile(input.file, 'utf8')).toBe('[');
  });

  it('rejects a grant that would leave a file larger than the inspection limit', async () => {
    const input = await fixture(platform);
    const limit = 1024 * 1024;
    const original = platform === 'pi' || platform === 'copilot'
      ? JSON.stringify({ ['x'.repeat(limit - '{"":false}'.length)]: false }) : '# keep'.padEnd(limit);
    await fs.outputFile(input.file, original);
    expect((await inspectHostProjectTrust(input)).state).toBe('required');
    await expect(grantHostProjectTrust(input)).rejects.toThrow();
    expect(await fs.readFile(input.file, 'utf8')).toBe(original);
  });

  it.each(['oversized', 'symlink', 'directory', 'encoding'])('never trusts or replaces %s input', async (kind) => {
    const input = await fixture(platform);
    const { file } = input;
    await fs.ensureDir(input.hostConfigRoot);
    const valid = platform === 'pi' || platform === 'copilot' ? '{}' : '';
    if (kind === 'directory') await fs.ensureDir(file);
    else if (kind === 'symlink') {
      const outside = path.join(input.projectRoot, 'outside');
      await fs.writeFile(outside, valid);
      await fs.symlink(outside, file, 'file');
    } else await fs.writeFile(file, kind === 'oversized' ? valid.padEnd(1024 * 1024 + 1) : Buffer.from([0xff]));
    const original = await fs.lstat(file);
    expect((await inspectHostProjectTrust(input)).state).toBe('unknown');
    await expect(grantHostProjectTrust(input)).rejects.toThrow();
    expect((await fs.lstat(file)).ino).toBe(original.ino);
  });
});

it.each([
  ['pi', 'piProjectTrustDenied'], ['codex', 'codexProjectTrustDenied'], ['grok', 'grokProjectAuthorizationDenied'],
] as const)('honors %s refusal before the write and at rename', async (platform, code) => {
  const input = await fixture(platform);
  const key = JSON.stringify(input.projectRoot);
  const refusal = platform === 'pi' ? `{${key}:false}` : platform === 'codex'
    ? `[projects.${key}]\ntrust_level = "untrusted"\n` : `[folders.${key}]\ntrusted = false\n`;
  await expect(grantHostProjectTrust({ ...input, beforeRename: (file) => fs.writeFile(file, refusal) }))
    .rejects.toMatchObject({ code, mutation: 'none' });
  expect((await inspectHostProjectTrust({ ...input, grokInspectProjectTrusted: true })).state).toBe('denied');
  await expect(grantHostProjectTrust(input)).rejects.toMatchObject({ code, mutation: 'none' });
  expect(await fs.readFile(input.file, 'utf8')).toBe(refusal);
});

it('uses the nearest Pi decision before defaults and gives conflicting Windows refusals priority', async () => {
  const input = { ...await fixture('pi'), osPlatform: 'win32' as const, projectRoot: 'C:\\Work\\Child',
    realpath: async (file: string) => file, piUserSettings: { defaultProjectTrust: 'never' } };
  await fs.outputJson(input.file, { 'C:\\WORK': true });
  await fs.outputJson(path.join(input.hostConfigRoot, 'settings.json'), input.piUserSettings);
  expect(await inspectHostProjectTrust(input)).toMatchObject({
    state: 'trusted', detail: { savedDecision: true, defaultProjectTrust: 'never' },
  });
  expect((await grantHostProjectTrust(input)).changed).toBe(false);
  await fs.outputJson(input.file, { 'C:\\Work': true, 'c:\\work': false });
  expect((await inspectHostProjectTrust(input)).state).toBe('denied');
});

it.each([
  ['copilot', '{"trusted_folders":[],"trusted_\\u0066olders":[]}'], ['copilot', '{"trusted_folders":[1]}'],
  ['copilot', '[]'], ['copilot', '{'], ['codex', 'projects = []'], ['codex', '[projects.ROOT]\ntrust_level = 3'],
  ['codex', '[projects.ROOT]\ntrust_level = "unsure"'], ['codex', '[projects.ROOT'],
  ['grok', '[folders.ROOT]\ntrusted = 1'], ['grok', 'folders = false'], ['grok', '[folders.ROOT]\ntrusted = true\ndecided_at = 1.1'],
  ['grok', '[folders.ROOT]\ntrusted = true\ndecided_at = 9007199254740992'], ['pi', '{"foo":1}'],
] as const)('rejects invalid %s configuration %s without writing', async (platform, source) => {
  const input = await fixture(platform);
  const raw = source.replace('ROOT', JSON.stringify(input.projectRoot));
  await fs.outputFile(input.file, raw);
  expect((await inspectHostProjectTrust({ ...input, grokInspectProjectTrusted: true })).state).toBe('unknown');
  await expect(grantHostProjectTrust(input)).rejects.toThrow();
  expect(await fs.readFile(input.file, 'utf8')).toBe(raw);
});

it('appends to Copilot JSONC with comments and treats only whole Windows path segments as ancestors', async () => {
  const input = { ...await fixture('copilot'), osPlatform: 'win32' as const, projectRoot: 'C:\\Proj-other',
    realpath: async (file: string) => file };
  const raw = '{\r\n // header\r\n "theme" : "dark", // theme\r\n "trusted_folders": ["c:\\\\proj" // old\r\n ]\r\n}';
  await fs.outputFile(input.file, raw);
  expect((await inspectHostProjectTrust({ ...input, projectRoot: 'C:\\PROJ\\sub' })).state).toBe('trusted');
  expect((await inspectHostProjectTrust({ ...input, projectRoot: 'D:\\Proj' })).state).toBe('required');
  expect((await inspectHostProjectTrust(input)).state).toBe('required');
  const write = await grantHostProjectTrust({ ...input, expectedRawText: raw });
  const content = await fs.readFile(input.file, 'utf8');
  expect(write.currentRawText).toBe(content);
  expect(content).toContain('// header\r\n "theme" : "dark", // theme\r\n');
  expect(content).toContain('// old');
  expect(parse(content).trusted_folders).toEqual(['c:\\proj', input.projectRoot]);
});

it('requires live Grok confirmation when inspecting an existing grant against the host', async () => {
  const input = await fixture('grok');
  await grantHostProjectTrust({ ...input, nowSeconds: () => 123 });
  for (const grokInspectProjectTrusted of [false, null, 'true']) {
    expect((await inspectHostProjectTrust({ ...input, grokInspectProjectTrusted })).state).toBe('unknown');
  }
  const otherRoot = path.join(path.dirname(input.projectRoot), 'other-grok-project');
  for (const grokInspectProjectRoot of [undefined, null, 'relative/project', otherRoot]) {
    expect((await inspectHostProjectTrust({
      ...input,
      grokInspectProjectTrusted: true,
      grokInspectProjectRoot,
    })).state, String(grokInspectProjectRoot)).toBe('unknown');
  }
  expect(await inspectHostProjectTrust({
    ...input,
    grokInspectProjectTrusted: true,
    grokInspectProjectRoot: input.projectRoot,
  }))
    .toMatchObject({ state: 'trusted', detail: { decidedAtSeconds: 123 } });
});
