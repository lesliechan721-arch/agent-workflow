import fs from 'fs-extra';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { observeNetworkProxy, parseNetworkProxy, redactProxyUrl, resolveProxyEnvironment, writeNetworkProxy,
  type NetworkProxyConfigV1 } from '../../src/utils/network-proxy.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const config: NetworkProxyConfigV1 = {
  schemaVersion: 1, kind: 'aw-network-proxy',
  global: { mode: 'custom', proxy: { url: 'http://global:7890', noProxy: 'localhost' } },
  agents: {
    codex: { mode: 'inherit-global' }, claude: { mode: 'direct' },
    pi: { mode: 'custom', proxy: { url: 'socks5h://pi:1080', httpsProxy: 'https://other' } },
  },
};

describe('network proxy policy', () => {
  it('replaces the complete proxy set, clearing mixed case aliases without touching the source', () => {
    const base = { HTTP_PROXY: 'old', http_proxy: 'old', All_Proxy: 'old', no_proxy: 'old', Https_proxy: 'old', KEEP: '1' };
    expect(resolveProxyEnvironment(base, null)).toEqual(base);
    expect(resolveProxyEnvironment(base, { ...config, global: { mode: 'inherit' } })).toEqual(base);
    expect(resolveProxyEnvironment(base, config, 'claude')).toEqual({ KEEP: '1' });
    const url = 'http://global:7890';
    for (const agent of [undefined, 'codex', 'opencode'] as const) {
      expect(resolveProxyEnvironment(base, config, agent)).toEqual({ KEEP: '1', HTTP_PROXY: url, http_proxy: url,
        HTTPS_PROXY: url, https_proxy: url, ALL_PROXY: url, all_proxy: url, NO_PROXY: 'localhost', no_proxy: 'localhost' });
    }
    expect(resolveProxyEnvironment(base, config, 'pi')).toEqual({ KEEP: '1', HTTP_PROXY: 'socks5h://pi:1080',
      http_proxy: 'socks5h://pi:1080', ALL_PROXY: 'socks5h://pi:1080', all_proxy: 'socks5h://pi:1080',
      HTTPS_PROXY: 'https://other', https_proxy: 'https://other' });
    expect(base.All_Proxy).toBe('old');
  });

  it.each(['http', 'https', 'socks4', 'socks4a', 'socks5', 'socks5h'])('masks %s credentials', (scheme) => {
    const url = scheme + '://name:synthetic%40value@[::1]:8900';
    expect(redactProxyUrl(url)).toBe(scheme + '://***@[::1]:8900');
    expect(parseNetworkProxy({ ...config, global: { mode: 'custom', proxy: { url } } }).global.mode).toBe('custom');
  });

  it('rejects malformed endpoints, ambiguous state and unsupported targets', () => {
    for (const proxy of [{}, { extra: 'http://host' }, { noProxy: 'host' }, { url: 'http://ok', noProxy: 'a\nb' },
      ...['ftp://host', 'https:/host', 'http://', 'http://host:65536', 'socks5://a b', 'socks5://bad%0ahost', 'http://x%00y@host', 'http://x\ny', 'http://x\ry',
        'http://x\0y', 'http://x@', 'https://x?token=private'].map((url) => ({ url }))]) {
      expect(() => parseNetworkProxy({ ...config, global: { mode: 'custom', proxy } })).toThrow();
    }
    for (const invalid of [{ kind: 'foreign' }, { global: { mode: 'direct' } }, { agents: { generic: { mode: 'direct' } } },
      { agents: { pi: { mode: 'direct', proxy: {} } } }, { extra: true }]) {
      expect(() => parseNetworkProxy({ ...config, ...invalid })).toThrow();
    }
  });

  it('requires a live matching lease, replaces the inode privately and preserves unknown versions', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const file = path.join(layout.awHomeDir, 'network-proxy.json');
    expect(await observeNetworkProxy(env)).toBeNull();
    const token = await withAwHomeMutationLock({ env, action: async (token) => {
      await writeNetworkProxy({ env, token, update: () => config });
      const first = await fs.stat(file);
      await writeNetworkProxy({ env, token, update: () => ({ ...config, agents: {} }) });
      expect(await observeNetworkProxy(env)).toEqual({ ...config, agents: {} });
      const second = await fs.stat(file);
      if (process.platform !== 'win32') {
        expect(second.ino).not.toEqual(first.ino);
        expect(second.mode & 0o777).toBe(0o600);
      }
      return token;
    } });
    await expect(writeNetworkProxy({ env, token, update: () => config })).rejects.toThrow();
    const newer = { ...config, schemaVersion: 2 };
    await fs.writeJson(file, newer);
    await expect(withAwHomeMutationLock({ env, action: (token) => writeNetworkProxy({ env, token, update: () => config }) })).rejects.toThrow();
    expect(await fs.readJson(file)).toEqual(newer);
  });

  it.skipIf(process.platform === 'win32')('refuses a symlink even on reset', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const other = path.join(layout.fixtureCwd, 'other.json');
    await fs.outputJson(other, config);
    await fs.ensureDir(layout.awHomeDir);
    const file = path.join(layout.awHomeDir, 'network-proxy.json');
    await fs.symlink(other, file);
    await expect(observeNetworkProxy(env)).rejects.toThrow();
    await expect(withAwHomeMutationLock({ env, action: (token) => writeNetworkProxy({ env, token, update: () => config }) })).rejects.toThrow();
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    expect(await fs.readJson(other)).toEqual(config);
  });
});
