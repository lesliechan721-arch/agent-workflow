import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseHandoffReadyMessage, resolveRestartTarget } from '../../src/ui/cli-restart.js';
import type { CliInstallMethod } from '../../src/ui/ui-contract.js';

const version = '2.0.0-beta.1';
const unavailable = { reasonCode: 'entryUnavailable' };

for (const pathApi of [path.posix, path.win32]) {
  const windows = pathApi === path.win32;
  const globalRoot = windows ? 'C:\\global' : '/global';
  const root = pathApi.join(globalRoot, 'modules');
  const link = pathApi.join(root, '@lesliechan721', 'aw');
  const pkg = pathApi.join(root, '.pnpm', 'aw');
  const entry = pathApi.join(pkg, 'dist', 'index.js');
  const outside = windows ? 'D:\\other' : '/other';
  const method: CliInstallMethod = {
    kind: 'pnpm-global', globalRoot, packageRoot: pathApi.join(root, 'old'),
    displayCommand: 'pnpm add -g @lesliechan721/aw', upgradable: true,
  };
  function probes(overrides: Record<string, unknown> = {}, links: Record<string, string> = {}, regular = true) {
    const targets: Record<string, string> = { [globalRoot]: root, [link]: pkg, ...links };
    return {
      pathApi, realpath: async (file: string) => targets[file] ?? file,
      lstat: async (file: string) => ({ isFile: () => file !== entry || regular }),
      readFile: async (file: string) => {
        if (file !== pathApi.join(pkg, 'package.json')) throw new Error('wrong package');
        return JSON.stringify({ name: '@lesliechan721/aw', version, bin: { aw: './dist/index.js' }, ...overrides });
      },
    };
  }

  describe(windows ? 'win32' : 'posix', () => {
    it('follows a replaced global package link and validates the canonical binary', async () => {
      expect(await resolveRestartTarget(method, version, probes())).toEqual({ entryPath: entry });
      const target = pathApi.join(pkg, '..bin', 'aw.js');
      expect(await resolveRestartTarget(method, version, probes({}, { [entry]: target }))).toEqual({ entryPath: target });
    });

    it('rejects escaped packages, manifests and binaries, including links and non-files', async () => {
      for (const invalid of [
        probes({}, { [link]: outside }), probes({}, { [entry]: outside }),
        probes({}, { [pathApi.join(pkg, 'package.json')]: outside }),
        probes({ bin: { aw: '../other.js' } }), probes({ bin: { aw: outside } }), probes({}, {}, false),
        ...(windows ? [probes({ bin: { aw: 'C:relative.js' } }), probes({}, { [entry]: '\\\\host\\share\\index.js' })] : []),
      ]) expect(await resolveRestartTarget(method, version, invalid)).toEqual(unavailable);
    });

    it('requires a verified installer, exact package, strict version and named bin', async () => {
      for (const invalid of [{ name: 'other' }, { version: '2.0.0' }, { bin: {} }, { bin: { aw: '' } }, { bin: 'aw.js' }]) {
        expect(await resolveRestartTarget(method, version, probes(invalid))).toEqual(unavailable);
      }
      expect(await resolveRestartTarget(method, 'bad', probes({ version: 'bad' }))).toEqual(unavailable);
      expect(await resolveRestartTarget({ kind: 'dev-workspace', upgradable: false, reason: 'workspaceCheckout',
        displayCommand: null, packageRoot: pkg }, version, probes())).toEqual(unavailable);
    });
  });
}

it('accepts only an exact loopback ready message and distinguishes a different version', () => {
  const ready = { protocol: 'aw.ui.handoff.v1', event: 'ready', url: 'http://127.0.0.1:1234/#token=a_B-0', port: 1234, version };
  expect(parseHandoffReadyMessage(ready, version)).toEqual(ready);
  expect(parseHandoffReadyMessage(ready, '1.0.0')).toEqual({ reasonCode: 'versionMismatch' });
  for (const change of [
    { protocol: 'aw.ui.handoff.v2' }, { event: 'activate' }, { port: 1235 }, { port: '1234' }, { version: null },
    { url: 'http://localhost:1234/#token=x' }, { url: 'http://127.0.0.1:1234/' }, { url: ready.url + '&next=x' },
    ...[0, 65536, 1.5].map(port => ({ port, url: 'http://127.0.0.1:' + port + '/#token=x' })),
  ]) expect(parseHandoffReadyMessage({ ...ready, ...change }, version)).toEqual({ reasonCode: 'startFailed' });
});
