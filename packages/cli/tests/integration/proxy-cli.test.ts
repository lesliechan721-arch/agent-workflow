import path from 'node:path';
import { Readable } from 'node:stream';
import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/index.js';
import { catalogGitProviderInternal } from '../../src/utils/git-catalog-provider.js';
import { execFileNativeCliRunner, NativeCliError, runNativeCli } from '../../src/utils/native-cli.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const password = 'fixture-password';
const endpoint = 'http://login:' + password + '@localhost:7890';
const masked = 'http://***@localhost:7890';

async function proxy(args: string[], input = '', expected = 0) {
  const { env, layout } = getCurrentSourceTestIsolation();
  const capture = createCapturedCliIo();
  const code = await runCli(['proxy', ...args, '--json'], {
    cwd: layout.fixtureCwd, env, io: capture.io, interactive: false, stdin: Readable.from([input]),
  });
  expect(capture.readStdout() + capture.readStderr()).not.toContain(password);
  expect(code).toBe(expected);
  const result = JSON.parse(capture.readStdout());
  expect(result).toMatchObject({ schemaVersion: 2, command: 'proxy.' + args[0], status: expected ? 'failed' : 'success' });
  if (expected) expect(result.diagnostics).toHaveLength(1);
  expect(capture.readStderr()).toBe(result.diagnostics.map(({ code, message }: { code: string; message: string }) =>
    `${code}: ${message}\n`).join(''));
  return result.data;
}

describe('proxy command', () => {
  it.each([
    ['https', 'localhost', 'https://***@localhost:8091'],
    ['1', '8900', 'http://***@[::1]:8900'],
    ['socks5h', 'proxy', 'socks5h://***@proxy.test:1080'],
  ])('preserves masked addresses while hiding standalone credentials for %s', (user, pass, address) => {
    const url = address.replace('***', user + ':' + pass);
    const error = new NativeCliError({
      invocation: { command: 'demo', args: [], env: { ALL_PROXY: url } },
      exitCode: 1, stdout: '', stderr: [url, address, user, pass].join(' '),
    });
    expect(error.stderr).toBe([address, address, '[redacted]', '[redacted]'].join(' '));
  });

  it('masks JSON-escaped and literal credentials in native diagnostics', () => {
    const pass = 'Pass123"xyz\\1';
    const url = 'https://user:' + encodeURIComponent(pass) + '@localhost';
    const error = new NativeCliError({
      invocation: { command: 'demo', args: [], env: { HTTPS_PROXY: url } },
      exitCode: 1, stdout: pass, stderr: JSON.stringify({ detail: pass }),
    });
    expect(error.stderr).toBe('{"detail":"[redacted]"}');
    expect(error.stdout).toBe('[redacted]');
  });

  it.each([['--url-stdin'], ['--url'], ['--https-proxy']])('rejects masked addresses through %s without changing the file', async flag => {
    const file = path.join(getCurrentSourceTestIsolation().layout.awHomeDir, 'network-proxy.json');
    const saved = await proxy(['set', '--url-stdin'], endpoint);
    const before = await fs.readFile(file);
    const shown = saved.global.proxy.url;
    if (flag === '--url-stdin') await proxy(['set', flag], shown, 2);
    else await proxy(['set', flag, shown], '', 2);
    expect(await fs.readFile(file)).toEqual(before);
  });

  it('round trips safe views, independent fields, agent overrides and selective resets', async () => {
    expect(await proxy(['show'])).toMatchObject({ global: { mode: 'inherit' }, agents: {} });
    expect(await proxy(['set', '--url-stdin'], endpoint + '\n')).toMatchObject({
      global: { mode: 'custom', proxy: { url: masked, hasCredentials: true } },
    });
    await proxy(['set', '--agent', 'pi', '--mode', 'direct']);
    await proxy(['set', '--agent', 'codex', '--mode', 'custom', '--url-stdin'], JSON.stringify({ httpsProxy: endpoint }));
    await proxy(['set', '--agent', 'claude', '--mode', 'inherit-global']);
    expect(await proxy(['show'])).toMatchObject({ global: { proxy: { url: masked } }, agents: {
      pi: { mode: 'direct' }, codex: { mode: 'custom', proxy: { httpsProxy: masked, hasCredentials: true } },
      claude: { mode: 'inherit-global' },
    } });
    expect((await proxy(['unset', '--agent', 'pi'])).agents).not.toHaveProperty('pi');
    expect(await proxy(['unset'])).toMatchObject({ global: { mode: 'inherit' }, agents: { codex: { mode: 'custom' } } });
    expect(await proxy(['set', '--http-proxy', endpoint, '--all-proxy', 'socks5://test', '--no-proxy', 'local'])).toMatchObject({
      global: { proxy: { httpProxy: masked, allProxy: 'socks5://test', noProxy: 'local' } },
    });
    expect((await proxy(['unset', '--all'])).agents).toEqual({});
  });

  it('keeps malformed inputs out of diagnostics and leaves strong state untouched', async () => {
    const { layout } = getCurrentSourceTestIsolation();
    for (const input of ['broken' + password, endpoint + '\r\nother', '{"url":"' + endpoint, '{"url":"http://a","url":"http://b"}']) {
      await proxy(['set', '--url-stdin'], input, 2);
    }
    for (const args of [['set', '--url', 'ftp://' + password], ['set', '--mode', 'direct'], ['set', '--agent', 'generic'],
      ['set', '--agent', 'pi', '--mode', 'direct', '--url', endpoint], ['unset', '--agent', 'pi', '--all']]) {
      await proxy(args, '', 2);
    }
    const file = path.join(layout.awHomeDir, 'network-proxy.json');
    expect(await fs.pathExists(file)).toBe(false);
    await fs.outputJson(file, { schemaVersion: 9, url: endpoint });
    await proxy(['unset', '--all'], '', 1);
    expect(await fs.readJson(file)).toEqual({ schemaVersion: 9, url: endpoint });
  });
});

describe.skipIf(process.platform === 'win32')('network child processes', () => {
  async function fixture() {
    const { env, layout } = getCurrentSourceTestIsolation();
    await fs.outputJson(path.join(layout.awHomeDir, 'network-proxy.json'), {
      schemaVersion: 1, kind: 'aw-network-proxy', global: { mode: 'custom', proxy: { url: endpoint } },
      agents: { pi: { mode: 'direct' }, codex: { mode: 'custom', proxy: { url: 'socks5://agent' } } },
    });
    return { env: { ...env, HTTPS_PROXY: 'http://old' }, cwd: layout.fixtureCwd };
  }

  it('applies the selected agent policy to executable processes and masks errors', async () => {
    const options = { ...await fixture(), command: process.execPath, args: ['-e', 'console.log(process.env.HTTPS_PROXY ?? "direct")'] };
    expect((await runNativeCli({ ...options, agentKind: 'pi' }, execFileNativeCliRunner)).stdout.trim()).toBe('direct');
    expect((await runNativeCli({ ...options, agentKind: 'codex' }, execFileNativeCliRunner)).stdout.trim()).toBe('socks5://agent');
    const error = await runNativeCli({ ...options, agentKind: 'claude',
      args: ['-e', 'console.error(process.env.HTTPS_PROXY, new URL(process.env.HTTPS_PROXY).password); process.exitCode=1'] }, execFileNativeCliRunner)
      .then(() => { throw new Error('expected failure'); }, (error: unknown) => error);
    expect(String(error)).toContain(masked);
    expect(String(error) + JSON.stringify(error)).not.toContain(password);
  });

  it('passes the global policy to Git remote probes and protects nested failures', async () => {
    const { env, cwd } = await fixture();
    await fs.writeFile(path.join(cwd, 'git'), `#!/usr/bin/env node
if (process.argv.includes('--get-url')) console.log(process.argv.at(-1));
else { console.error(process.env.HTTPS_PROXY); process.exitCode = 1; }
`, { mode: 0o755 });
    const error = await catalogGitProviderInternal.probeRef({ id: 'remote', type: 'git', primary: true,
      url: 'https://example.invalid/repo.git', refPolicy: { type: 'explicit', ref: 'refs/heads/main' } },
      { cliVersion: '1.0.0', env: { ...env, PATH: cwd + path.delimiter + env.PATH } })
      .then(() => { throw new Error('expected failure'); }, (error: unknown) => error);
    let chain = '';
    for (let item = error; item instanceof Error; item = item.cause) chain += item.message;
    expect(chain).toContain(masked);
    expect(chain).not.toContain(password);
  });
});
