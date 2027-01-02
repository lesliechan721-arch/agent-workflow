import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { fileURLToPath } from 'node:url';

import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  applyCodexConfigTransactionFile,
  applyConditionalCodexConfigTransactionFile,
  composeManagedDeveloperInstructionsBlock,
  isCodexMarketplaceConfigTransition,
  isCodexPluginConfigTransition,
  parseRenderedCodexMcpFileContent,
  getAwManagedSentinelPrefix,
  parseCodexConfig,
  removeCodexAgentRegistration,
  removeCodexMcpServer,
  removeManagedDeveloperInstructions,
  resolveCodexMcpServerStatusSignal,
  upsertCodexAgentRegistration,
  upsertCodexMcpServer,
  upsertCodexMarketplace,
  upsertCodexPluginEnabled,
  upsertManagedDeveloperInstructions,
} from '../../src/utils/codex-config.js';

function fixturePath(...segments: string[]): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'fixtures',
    'codex-config',
    ...segments,
  );
}

describe('codex-config', () => {
  it('parses marketplace/plugin state and detects manifest-file sources', async () => {
    const input = await fs.readFile(fixturePath('user-input.toml'), 'utf8');

    const snapshot = parseCodexConfig(input);

    expect(snapshot.marketplaces.aw).toMatchObject({
      source: '/tmp/aw/.agents/plugins/marketplace.json',
      sourcePointsToManifest: true,
    });
    expect(snapshot.plugins['other-plugin@aw']).toMatchObject({
      enabled: true,
    });
    expect(snapshot.projects['/workspace/repo']).toMatchObject({
      trustLevel: 'trusted',
    });
    expect(snapshot.developerInstructions.defined).toBe(true);
    expect(snapshot.developerInstructions.managedBlocks['other-plugin']?.value).toContain(
      'existing managed block',
    );
  });

  it('round-trips marketplace, plugin enabled, and developer_instructions updates', async () => {
    const input = await fs.readFile(fixturePath('user-input.toml'), 'utf8');
    const expected = await fs.readFile(fixturePath('user-updated.toml'), 'utf8');

    const updatedMarketplace = upsertCodexMarketplace(input, 'aw', {
      source: '/Users/test/.aw',
      sourceType: 'local',
      lastUpdated: '2026-04-25T12:00:00.000Z',
    });
    const updatedPlugin = upsertCodexPluginEnabled(updatedMarketplace, 'git-commit@aw', {
      enabled: true,
    });
    const updatedInstructions = upsertManagedDeveloperInstructions(updatedPlugin, {
      pluginName: 'git-commit',
      value: ['## 提交规范', '- 使用 Conventional Commits', '- scope 要准确'].join('\n'),
    });

    expect(updatedInstructions).toBe(expected);
    expect(
      upsertManagedDeveloperInstructions(
        upsertCodexPluginEnabled(
          upsertCodexMarketplace(updatedInstructions, 'aw', {
            source: '/Users/test/.aw',
            sourceType: 'local',
            lastUpdated: '2026-04-25T12:00:00.000Z',
          }),
          'git-commit@aw',
          { enabled: true },
        ),
        {
          pluginName: 'git-commit',
          value: ['## 提交规范', '- 使用 Conventional Commits', '- scope 要准确'].join('\n'),
        },
      ),
    ).toBe(expected);
  });

  it('removes the developer_instructions field after deleting the last managed block', async () => {
    const input = await fs.readFile(
      fixturePath('remove-last-managed.input.toml'),
      'utf8',
    );
    const expected = await fs.readFile(
      fixturePath('remove-last-managed.expected.toml'),
      'utf8',
    );

    const next = removeManagedDeveloperInstructions(input, 'git-commit');

    expect(next).toBe(expected);
    expect(parseCodexConfig(next).developerInstructions.defined).toBe(false);
  });

  it('rejects instruction bodies that contain aw-managed sentinel lines', () => {
    expect(() =>
      upsertManagedDeveloperInstructions('', {
        pluginName: 'git-commit',
        value: `${getAwManagedSentinelPrefix()} bad`,
      }),
    ).toThrow('[[aw-managed:');
  });

  it('composes multiple managed instruction fragments in a stable artifact-id order', () => {
    const left = composeManagedDeveloperInstructionsBlock('fixture-research', [
      {
        artifactId: 'role-guidance',
        value: 'Use the built-in explorer role.',
      },
      {
        artifactId: 'lightweight-instruction',
        value: 'Spawn read-only explorers for code search.',
      },
    ]);
    const right = composeManagedDeveloperInstructionsBlock('fixture-research', [
      {
        artifactId: 'lightweight-instruction',
        value: 'Spawn read-only explorers for code search.',
      },
      {
        artifactId: 'role-guidance',
        value: 'Use the built-in explorer role.',
      },
    ]);

    expect(left).toEqual(right);
    expect(left.value).toBe(
      [
        'Spawn read-only explorers for code search.',
        'Use the built-in explorer role.',
      ].join('\n\n'),
    );
  });

  it('upserts and removes [agents.<roleKey>] registrations without disturbing other TOML', () => {
    const input = [
      'title = "workspace"',
      '',
      '[plugins."other@aw"]',
      'enabled = true',
      '',
    ].join('\n');

    const next = upsertCodexAgentRegistration(input, 'fixture-researcher', {
      configFile: 'agents/aw-fixture-research-fixture-researcher.toml',
      description: 'Codex explorer role',
    });

    expect(next).toContain('[agents.fixture-researcher]');
    expect(next).toContain('config_file = "agents/aw-fixture-research-fixture-researcher.toml"');
    expect(next).toContain('description = "Codex explorer role"');
    expect(next).toContain('[plugins."other@aw"]');
    expect(parseCodexConfig(next).agents['fixture-researcher']).toEqual({
      key: 'fixture-researcher',
      configFile: 'agents/aw-fixture-research-fixture-researcher.toml',
      description: 'Codex explorer role',
    });

    const removed = removeCodexAgentRegistration(next, 'fixture-researcher');
    expect(removed).not.toContain('[agents.fixture-researcher]');
    expect(removed).toContain('[plugins."other@aw"]');
    expect(parseCodexConfig(removed).agents).toEqual({});
  });

  it('writes quoted-key MCP servers and preserves sibling content', () => {
    const input = [
      '# user comment',
      'title = "workspace"',
      '',
      '[mcp_servers.search]',
      'command = "search"',
      '',
      '[plugins."other@aw"]',
      'enabled = true',
      '',
    ].join('\n');

    const next = upsertCodexMcpServer(input, 'acme.tools v1', {
      command: 'node',
      args: ['./servers/acme-tools.js', '--stdio'],
      env: {
        ACME_MODE: 'fixture',
      },
      startup_timeout_sec: 10,
      tools: {
        'deploy.check': {
          approval_mode: 'manual',
        },
      },
    });

    expect(next).toContain('[mcp_servers."acme.tools v1"]');
    expect(next).toContain('[mcp_servers."acme.tools v1".env]');
    expect(next).toContain('[mcp_servers."acme.tools v1".tools."deploy.check"]');
    expect(next).toContain('[mcp_servers.search]');
    expect(next).toContain('# user comment');
    expect(parseCodexConfig(next).mcpServers['acme.tools v1']?.value).toEqual({
      command: 'node',
      args: ['./servers/acme-tools.js', '--stdio'],
      env: {
        ACME_MODE: 'fixture',
      },
      startup_timeout_sec: 10,
      tools: {
        'deploy.check': {
          approval_mode: 'manual',
        },
      },
    });
  });

  it('replaces an MCP server subtree and removes stale descendant tables', () => {
    const input = [
      '[mcp_servers."acme.tools v1"]',
      'command = "old"',
      '',
      '[mcp_servers."acme.tools v1".env]',
      'OLD = "1"',
      '',
      '[mcp_servers."acme.tools v1".tools.old]',
      'approval_mode = "manual"',
      '',
    ].join('\n');

    const next = upsertCodexMcpServer(input, 'acme.tools v1', {
      command: 'new',
      disabled: false,
    });

    expect(next).toContain('command = "new"');
    expect(next).toContain('disabled = false');
    expect(next).not.toContain('[mcp_servers."acme.tools v1".env]');
    expect(next).not.toContain('[mcp_servers."acme.tools v1".tools.old]');
    expect(parseCodexConfig(next).mcpServers['acme.tools v1']?.value).toEqual({
      command: 'new',
      disabled: false,
    });
  });

  it('removes an MCP server subtree without touching siblings', () => {
    const input = [
      '[mcp_servers."acme.tools v1"]',
      'command = "node"',
      '',
      '[mcp_servers."acme.tools v1".env]',
      'A = "1"',
      '',
      '[mcp_servers.sibling]',
      'command = "keep"',
      '',
    ].join('\n');

    const next = removeCodexMcpServer(input, 'acme.tools v1');

    expect(next).not.toContain('acme.tools v1');
    expect(next).toContain('[mcp_servers.sibling]');
    expect(parseCodexConfig(next).mcpServers).toEqual({
      sibling: {
        key: 'sibling',
        value: {
          command: 'keep',
        },
      },
    });
  });

  it('rejects rendered MCP values that include null or non-object servers', () => {
    expect(() =>
      parseRenderedCodexMcpFileContent({
        mcpServers: {
          broken: {
            env: {
              TOKEN: null,
            },
          },
        },
      }, 'fixture.mcp'),
    ).toThrow('null cannot be represented in TOML');

    expect(() =>
      parseRenderedCodexMcpFileContent({
        mcpServers: {
          broken: 'nope',
        },
      }, 'fixture.mcp'),
    ).toThrow('expected a server config object');
  });

  it('compares MCP status signals with quoted-key identity semantics', () => {
    const actual = parseCodexConfig(
      upsertCodexMcpServer('', 'acme.tools v1', {
        command: 'node',
        disabled: false,
      }),
    ).mcpServers['acme.tools v1'];

    expect(
      resolveCodexMcpServerStatusSignal({
        key: 'acme.tools v1',
        tracked: true,
        actual,
        expected: {
          command: 'node',
          disabled: false,
        },
      }),
    ).toMatchObject({
      state: 'visible',
      tracked: true,
    });

    expect(
      resolveCodexMcpServerStatusSignal({
        key: 'acme.tools v1',
        tracked: true,
        actual: undefined,
      }),
    ).toMatchObject({
      state: 'missing',
    });

    expect(
      resolveCodexMcpServerStatusSignal({
        key: 'acme.tools v1',
        tracked: true,
        actual,
        expected: {
          command: 'node',
          disabled: true,
        },
      }),
    ).toMatchObject({
      state: 'drifted',
    });

    expect(
      resolveCodexMcpServerStatusSignal({
        key: 'acme.tools v1',
        tracked: false,
        actual,
      }),
    ).toMatchObject({
      state: 'orphan',
      tracked: false,
    });
  });

  it('applies instruction and agent registration changes through one config transaction baseline', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-codex-config-transaction-'));
    const configPath = path.join(root, 'config.toml');
    const baselineContent = [
      '[plugins."other@aw"]',
      'enabled = true',
      '',
    ].join('\n');
    await fs.writeFile(configPath, baselineContent, 'utf8');

    const result = await applyCodexConfigTransactionFile(configPath, {
      upsertManagedInstructionBlock: {
        pluginName: 'fixture-research',
        value: 'Use the built-in explorer role.',
      },
      upsertAgentRegistrations: {
        'fixture-researcher': {
          configFile: 'agents/aw-fixture-research-fixture-researcher.toml',
          description: 'Codex explorer role',
        },
      },
    });

    expect(result.baselineContent).toBe(baselineContent);
    expect(result.wrote).toBe(true);
    expect(result.snapshot.developerInstructions.managedBlocks['fixture-research']).toEqual({
      pluginName: 'fixture-research',
      value: 'Use the built-in explorer role.\n',
    });
    expect(result.snapshot.agents['fixture-researcher']).toEqual({
      key: 'fixture-researcher',
      configFile: 'agents/aw-fixture-research-fixture-researcher.toml',
      description: 'Codex explorer role',
    });
    await expect(fs.readFile(configPath, 'utf8')).resolves.toBe(result.content);
  });

  it.each(['user', 'project'])('round-trips %s plugin activation and preserves unknown TOML', async (scope) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), `aw-codex-${scope}-activation-`));
    const configPath = scope === 'user'
      ? path.join(root, 'codex-home', 'config.toml')
      : path.join(root, 'repo', '.codex', 'config.toml');
    const baseline = [
      'model = "gpt-5"',
      '',
      '[plugins."demo@aw-team"]',
      'enabled = false',
      'channel = "preview"',
      '',
      '[plugins."other@aw"]',
      'enabled = true',
      '',
    ].join('\n');
    await fs.outputFile(configPath, baseline, 'utf8');

    const upserted = await applyCodexConfigTransactionFile(configPath, {
      upsertPluginActivations: { 'demo@aw-team': true },
    });
    expect(upserted.snapshot.plugins['demo@aw-team']?.enabled).toBe(true);
    expect(upserted.content).toContain('channel = "preview"');
    expect(upserted.content).toContain('[plugins."other@aw"]');

    const removed = await applyCodexConfigTransactionFile(configPath, {
      removePluginActivations: ['demo@aw-team'],
    });
    expect(removed.snapshot.plugins['demo@aw-team']).toEqual({
      name: 'demo@aw-team',
      enabled: undefined,
    });
    expect(removed.content).toContain('[plugins."demo@aw-team"]');
    expect(removed.content).toContain('channel = "preview"');
    expect(removed.content).toContain('model = "gpt-5"');
    expect(removed.content).toContain('[plugins."other@aw"]');
    await expect(fs.readFile(configPath, 'utf8')).resolves.toBe(removed.content);
    await fs.remove(root);
  });
});

it('reports safe TOML coordinates and refuses to rewrite invalid UTF-8', async () => {
  expect(() => parseCodexConfig('\naw[plugins."private-value"]')).toThrow(expect.objectContaining({
    line: 2, column: 3, reasonCode: 'hostConfigSyntaxInvalid', message: expect.not.stringContaining('private-value'),
  }));
  const file = path.join(process.cwd(), 'config.toml');
  const bytes = Buffer.from([35, 255]);
  await fs.writeFile(file, bytes);
  await expect(applyCodexConfigTransactionFile(file, {})).rejects.toMatchObject({ reasonCode: 'hostConfigEncodingInvalid' });
  expect(await fs.readFile(file)).toEqual(bytes);
});

describe('Codex project trust transactions', () => {
  const config = () => path.join(getCurrentSourceTestIsolation().layout.fixtureCwd, 'config.toml');
  const trust = { upsertProjectTrust: { '/proj': 'trusted' } } as const;
  it('inserts a decision without changing existing project comments or sections', async () => {
    const file = config();
    const source = '[projects."/proj"]\r\nname = "mine" # preserve\r\n[other]\r\nkey = 1\r\n';
    await fs.writeFile(file, source);
    const result = await applyCodexConfigTransactionFile(file, trust);
    expect(result.snapshot.projects['/proj']?.trustLevel).toBe('trusted');
    expect(await fs.readFile(file, 'utf8')).toBe(source.replace('[other]', 'trust_level = "trusted"\r\n[other]'));
    expect((await applyCodexConfigTransactionFile(file, trust)).wrote).toBe(false);
  });

  it.each(['"untrusted"', '"maybe"', 'false', '1'])('never overwrites trust_level = %s', async (value) => {
    const raw = `[projects."/proj"]\ntrust_level = ${value}`;
    await fs.writeFile(config(), raw);
    await expect(applyCodexConfigTransactionFile(config(), trust)).rejects.toMatchObject({
      code: value === '"untrusted"' ? 'codexProjectTrustDenied' : 'hostConfigInvalid', mutation: 'none',
    });
    expect(await fs.readFile(config(), 'utf8')).toBe(raw);
  });

  it.each(['direct', 'conditional'])('guards %s activation against concurrent refusal and byte-only drift', async (kind) => {
    const file = config();
    const baseline = '[projects."/proj"]\ntrust_level = "trusted"\n';
    const transaction = { upsertPluginActivations: { 'foo@aw': true } };
    for (const external of [baseline.replace('"trusted"', '"untrusted"'), '\uFEFF' + baseline]) {
      await fs.writeFile(file, baseline);
      const options = { beforeRename: () => fs.writeFile(file, external) };
      await expect(kind === 'direct' ? applyCodexConfigTransactionFile(file, transaction, options)
        : applyConditionalCodexConfigTransactionFile(file, () => transaction, options))
        .rejects.toMatchObject({ code: 'operationPlanStale', mutation: 'none' });
      expect(await fs.readFile(file, 'utf8')).toBe(external);
    }
  });

  it('refuses activation when the latest post-command baseline already denies the project', async () => {
    const file = config();
    await applyCodexConfigTransactionFile(file, trust);
    const external = '[projects."/proj"]\ntrust_level = "untrusted"\n';
    await fs.writeFile(file, external);
    await expect(applyConditionalCodexConfigTransactionFile(file, () => ({ upsertPluginActivations: { 'foo@aw': true } }),
      { guardProjectRoot: '/proj' })).rejects.toMatchObject({ code: 'codexProjectTrustDenied', mutation: 'none' });
    expect(await fs.readFile(file, 'utf8')).toBe(external);
  });

  it('allows read-only readCodexConfigFile through a symlinked parent while rejecting a symlinked config file', async () => {
    const { readCodexConfigFile } = await import('../../src/utils/codex-config.js');
    const base = getCurrentSourceTestIsolation().layout.fixtureCwd;
    const realDir = path.join(base, 'codex-real-parent');
    const linkDir = path.join(base, 'codex-link-parent');
    await fs.ensureDir(realDir);
    await fs.symlink(realDir, linkDir);
    await expect(readCodexConfigFile(path.join(linkDir, 'config.toml'))).resolves.toMatchObject({ content: '' });
    const targetFile = path.join(base, 'outside-codex.toml');
    await fs.writeFile(targetFile, 'model = "gpt-5"\n', 'utf8');
    await fs.symlink(targetFile, path.join(realDir, 'config.toml'));
    await expect(readCodexConfigFile(path.join(linkDir, 'config.toml'))).rejects.toThrow('symbolic link');
  });

  it('validates Codex native plugin and marketplace TOML transitions while rejecting in-flight external edits', () => {
    const base = '# user header\nmodel = "o3"\n\n[projects."/proj"]\ntrust_level = "trusted"\n';
    const withMarketplace = `${base}\n[marketplaces.aw-local]\nsource = "/tmp/aw/mkt"\nsource_type = "local"\nlast_updated = "2026-04-25T12:00:00.000Z"\n`;
    const withPlugin = `${withMarketplace}\n[plugins."alpha@aw-local"]\nenabled = true\n`;
    const withoutPlugin = withMarketplace;

    expect(isCodexMarketplaceConfigTransition(base, withMarketplace, 'aw-local', '/tmp/aw/mkt', 'darwin')).toBe(true);
    expect(isCodexMarketplaceConfigTransition(null, '[marketplaces.aw-local]\nsource = "/tmp/aw/mkt"\nsource_type = "local"\n', 'aw-local', '/tmp/aw/mkt', 'darwin')).toBe(true);
    expect(isCodexMarketplaceConfigTransition(base, `${withMarketplace}\n# external edit\n`, 'aw-local', '/tmp/aw/mkt', 'darwin')).toBe(false);
    expect(isCodexMarketplaceConfigTransition(base, `${withMarketplace}\n[other]\nk = 1\n`, 'aw-local', '/tmp/aw/mkt', 'darwin')).toBe(false);
    expect(isCodexMarketplaceConfigTransition(base, `${withMarketplace}extra = "x"\n`, 'aw-local', '/tmp/aw/mkt', 'darwin')).toBe(false);
    expect(isCodexMarketplaceConfigTransition(base, withMarketplace.replace('/tmp/aw/mkt', '/tmp/foreign'), 'aw-local', '/tmp/aw/mkt', 'darwin')).toBe(false);

    expect(isCodexPluginConfigTransition(withMarketplace, withPlugin, 'add', 'alpha@aw-local')).toBe(true);
    expect(isCodexPluginConfigTransition(withPlugin, withoutPlugin, 'remove', 'alpha@aw-local')).toBe(true);
    expect(isCodexPluginConfigTransition(withMarketplace, `${withPlugin}\n# external edit\n`, 'add', 'alpha@aw-local')).toBe(false);
    expect(isCodexPluginConfigTransition(withMarketplace, `${withPlugin}\n[external]\nflag = true\n`, 'add', 'alpha@aw-local')).toBe(false);
    expect(isCodexPluginConfigTransition(withMarketplace, `${withPlugin}\n[plugins."beta@aw-local"]\nenabled = true\n`, 'add', 'alpha@aw-local')).toBe(false);
    expect(isCodexPluginConfigTransition(withMarketplace, `${withPlugin}extra = 1\n`, 'add', 'alpha@aw-local')).toBe(false);
    expect(isCodexPluginConfigTransition(withMarketplace, withPlugin.replace('"trusted"', '"untrusted"'), 'add', 'alpha@aw-local')).toBe(false);
  });
});
