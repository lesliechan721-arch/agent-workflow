import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  assertManagedCommandPlatform, assertPluginManifestStructure, deriveAwCapabilitiesFromManifest, getAwCapabilityRegistry,
  getCatalogBuildCapabilities, getCommandPackageId, getCommandPackageInjectedReaders, getManagedCommandArtifactTargets,
  getManagedCommandInvocationSelectors,
  normalizeCommandInvocationSelector, normalizeCommandLaunch, normalizeCommandRoutesArtifact, normalizeCommandSelector,
  normalizeInstalledCommandProducer,
  parseCommandInvocationSelector, parseManagedCommandPlaceholders, replaceManagedCommandPlaceholders, resolveInvocationPolicy,
  validateCommandEntryFiles, validateCommandEnvironment, validatePluginManifest, validateSourcePluginManifest,
  type ProducerIdentity,
} from '../../src/manifest.js';

const producer: ProducerIdentity = {
  sourceId: 'official', sourceIdentity: `sha256:${'a'.repeat(64)}`, pluginName: 'example-plugin',
};
const staticCommand = { sourceDir: './tools', mode: 'static', routes: {} };
const dynamicCommand = { sourceDir: './tools', mode: 'dynamic', refreshKeys: [] };
const scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
const launch = { runner: 'node', entry: 'bin/check.mjs' };
const adapterContract = { id: 'aw.subagent-adapter.v8', title: 'ACP', description: 'Adapter', defaultKey: 'acp-1' };
function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 4, name: 'example-plugin', version: '1.0.0', description: 'Test',
    marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
    ...overrides,
  };
}

describe('shared plugin command author contract', () => {
  it('normalizes a standalone command with a common runtime snapshot and public route contracts', () => {
    const input = manifest({
      kind: 'command',
      config: { schemaVersion: 5, fields: { mode: { type: 'string' } } },
      command: {
        ...staticCommand,
        runtimeConfig: { keys: ['mode'] },
        routes: { subcommands: [{ name: 'acp', ...launch, contracts: [adapterContract] }] },
      },
    });
    const normalized = validatePluginManifest('/plugin', input);
    expect(normalized.kind).toBe('command');
    expect(normalized.command).toMatchObject({
      platforms: [],
      runtimeConfig: { scope: 'common', keys: ['mode'] },
      routes: { subcommands: [{ name: 'acp', contracts: [adapterContract] }] },
    });
    expect(deriveAwCapabilitiesFromManifest(normalized)).toEqual([
      'aw.command-plugin.v1', 'aw.managed-commands.v3', 'aw.plugin-config.v2',
      'aw.plugin-config.v3', 'aw.plugin-config.v4', 'aw.plugin-config.v5', 'aw.plugin-manifest.v4',
    ]);
    expect(getCommandPackageInjectedReaders(normalized)).toEqual({
      sourceDir: 'tools', paths: ['.aw/command-runtime-config.mjs'],
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['command', { command: undefined }],
    ['/platforms', { platforms: [] }],
    ['/command/platforms', { command: { ...staticCommand, platforms: ['claude'] } }],
    ['/skills', { skills: './skills' }],
    ['/mcpServers', { mcpServers: './.mcp.json' }],
    ['/extensions', { extensions: {} }],
    ['/artifacts', { artifacts: { configKeys: [] } }],
    ['/fragmentProviders', { fragmentProviders: {} }],
    ['/fragments', { fragments: {} }],
    ['/config/platforms', { config: { schemaVersion: 5, fields: {}, platforms: {} } }],
    ['config.fields.mode.platformOnly', { config: {
      schemaVersion: 5, fields: { mode: { type: 'string', platformOnly: true } },
    } }],
    ['config.fields.settings.properties.mode.platformOnly', { config: {
      schemaVersion: 5, fields: { settings: { type: 'object', properties: { mode: { type: 'string', platformOnly: true } } } },
    } }],
    ['/config/platformOnly', { config: { schemaVersion: 5, fields: {}, platformOnly: true } }],
    ['/command/runtimeConfig/scope', { command: { ...staticCommand, runtimeConfig: { scope: 'platform', keys: ['mode'] } } }],
    ['/buildConfig/skillRuntimeFiles', { buildConfig: { skillRuntimeFiles: [] } }],
    ['/buildConfig/generatedSkillRuntimeFiles', { buildConfig: { generatedSkillRuntimeFiles: [] } }],
    ['/buildConfig/skillIncludes', { buildConfig: { skillIncludes: { a: { source: './a.md' } } } }],
    ['/scripts/fragments', { scripts: { fragments: {} } }],
    ['scripts.artifacts.render', { scripts }],
    ['nativeTools.consumers[0].kind', { nativeTools: {
      definitions: [{ key: 'job', protocol: 'aw.windows-job.v1' }],
      consumers: [{ kind: 'plugin-test', key: 'node', tools: [{ key: 'job', platforms: ['win32'], policy: 'required' }] }],
    } }],
  ])('reports the exact invalid field %s on standalone commands', (field, overrides) => {
    expect(() => validatePluginManifest('/plugin', manifest({
      kind: 'command', command: staticCommand, ...overrides,
    }))).toThrow(field);
  });

  it.each([
    ['default without snapshots', {}, false],
    ['explicit without snapshots', { platforms: ['generic', 'codex'] }, false],
    ['default with common snapshots', { runtimeConfig: { scope: 'common', keys: ['mode'] } }, false],
    ['explicit with common snapshots', { platforms: ['generic', 'codex'], runtimeConfig: { scope: 'common', keys: ['mode'] } }, false],
    ['default with platform snapshots', { runtimeConfig: { keys: ['mode'] } }, true],
    ['explicit with platform snapshots', { platforms: ['generic', 'codex'], runtimeConfig: { scope: 'platform', keys: ['mode'] } }, true],
  ] as const)('supports generic for host commands: %s', (_label, overrides, platformScoped) => {
    const input = manifest({
      kind: 'host', platforms: ['generic', 'codex'],
      config: { schemaVersion: 5, fields: { mode: { type: 'string' } } },
      command: { ...staticCommand, ...overrides },
    });
    const normalized = validatePluginManifest('/plugin', input);
    expect(normalized.command?.platforms).toEqual(['generic', 'codex']);
    expect(deriveAwCapabilitiesFromManifest(input as never)).toEqual(expect.arrayContaining([
      'aw.managed-commands-generic.v1', 'aw.managed-commands.v3',
    ]));
    expect(deriveAwCapabilitiesFromManifest(normalized)).toEqual(expect.arrayContaining([
      'aw.managed-commands-generic.v1', 'aw.managed-commands.v3',
    ]));
    expect(getAwCapabilityRegistry()).toContain('aw.managed-commands-generic.v1');
    expect(getCatalogBuildCapabilities([normalized])).toContain('aw.managed-commands-generic.v1');
    expect(() => assertManagedCommandPlatform(normalized, 'generic', 'Skill')).not.toThrow();
    for (const platform of ['generic', 'codex'] as const) {
      expect(resolveInvocationPolicy(normalized, platform, 'official/example-plugin').invocationSelector)
        .toBe(platformScoped ? `official/example-plugin/${platform}` : 'official/example-plugin');
    }
  });

  it('uses two selector segments for a host command with common snapshots and three for platform snapshots including generic', () => {
    const config = { schemaVersion: 5, fields: {
      mode: { type: 'string' },
      perPlatform: { type: 'string', platformOnly: true },
      secret: { type: 'string', sensitive: true },
    }, platforms: {
      claude: { fields: { mode: { type: 'string', sensitive: true } } },
    } };
    const normalized = validatePluginManifest('/plugin', manifest({
      config, command: { ...staticCommand, runtimeConfig: { scope: 'common', keys: ['mode'] } },
    }));
    expect(normalized.kind).toBe('host');
    expect(resolveInvocationPolicy(normalized, 'claude', 'official/example-plugin').invocationSelector)
      .toBe('official/example-plugin');
    expect(() => validatePluginManifest('/plugin', manifest({
      config, command: { ...staticCommand, runtimeConfig: { scope: 'common', keys: ['perPlatform'] } },
    }))).toThrow(/runtimeConfig.keys.*perPlatform/u);
    expect(() => validatePluginManifest('/plugin', manifest({
      config, command: { ...staticCommand, runtimeConfig: { scope: 'common', keys: ['secret'] } },
    }))).toThrow(/runtimeConfig.keys.*sensitive.*secret/u);
    const platform = validatePluginManifest('/plugin', manifest({
      config, command: { ...staticCommand, runtimeConfig: { keys: ['perPlatform'] } },
    }));
    expect(platform.command?.runtimeConfig?.scope).toBe('platform');
    expect(platform.command?.platforms).toContain('generic');
    expect(deriveAwCapabilitiesFromManifest(platform)).toContain('aw.managed-commands-generic.v1');
    const explicitGeneric = validatePluginManifest('/plugin', manifest({
      kind: 'host', platforms: ['claude', 'generic'], config,
      command: { ...staticCommand, platforms: ['claude', 'generic'], runtimeConfig: { scope: 'platform', keys: ['perPlatform'] } },
    }));
    expect(explicitGeneric.command?.platforms).toEqual(['claude', 'generic']);
    expect(resolveInvocationPolicy(explicitGeneric, 'generic', 'official/example-plugin').invocationSelector)
      .toBe('official/example-plugin/generic');
    const claudeOnly = validatePluginManifest('/plugin', manifest({
      kind: 'host', platforms: ['claude'], config,
      command: { ...staticCommand, runtimeConfig: { scope: 'platform', keys: ['perPlatform'] } },
    }));
    expect(deriveAwCapabilitiesFromManifest(claudeOnly)).not.toContain('aw.managed-commands-generic.v1');
    expect(() => validatePluginManifest('/plugin', manifest({
      kind: 'host', platforms: ['claude'], config,
      command: { ...staticCommand, platforms: ['claude', 'generic'], runtimeConfig: { scope: 'platform', keys: ['perPlatform'] } },
    }))).toThrow(/command.platforms/u);
    expect(resolveInvocationPolicy(platform, 'claude', 'official/example-plugin').invocationSelector)
      .toBe('official/example-plugin/claude');
    expect(resolveInvocationPolicy(platform, 'generic', 'official/example-plugin').invocationSelector)
      .toBe('official/example-plugin/generic');
  });

  it('keeps declared contracts on dynamically rendered fallback routes', () => {
    const response = {
      id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: [],
      routes: { fallback: { ...launch, contracts: [adapterContract] } },
    };
    expect(normalizeCommandRoutesArtifact(response).routes.fallback?.contracts).toEqual([adapterContract]);
    const allowedScripts = {
      ...scripts,
      config: { suggestions: { runner: 'node', path: './suggest.mjs' } },
      node: { build: { runner: 'node', path: './build.mjs' } },
      tests: { node: ['./test.mjs'] }, helpers: { config: './config.mjs' },
    };
    const normalized = validatePluginManifest('/plugin', manifest({
      kind: 'command', command: dynamicCommand, scripts: allowedScripts, buildConfig: { cacheable: true },
      nativeTools: {
        definitions: [{ key: 'job', protocol: 'aw.windows-job.v1' }],
        consumers: [{ kind: 'plugin-command', tools: [{ key: 'job', platforms: ['win32'], policy: 'required' }] }],
      },
    }));
    expect(normalized.scripts).toMatchObject(allowedScripts);
    expect(getCommandPackageInjectedReaders(normalized)?.paths).toEqual(['.aw/native-tool-reader.mjs']);
    expect(getManagedCommandArtifactTargets(normalized)).toEqual([{
      id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes',
      surface: { kind: 'aw', name: 'managed-commands' }, scopes: ['user'], refreshKeys: [],
    }]);
  });

  it.each([
    [Array.from({ length: 9 }, (_, i) => ({ id: `aw.adapter.v${i + 1}` })), /contracts/u],
    [[adapterContract, { id: adapterContract.id, title: 'Other' }], /duplicate.*contract/u],
    [[{ id: 'aw.adapter.v0' }], /contracts.*id/u],
    [[{ ...adapterContract, defaultKey: '_acp' }], /contracts.*defaultKey/u],
    [[{ ...adapterContract, title: '　' }], /contracts.*title/u],
    [[{ ...adapterContract, description: 'text\ntext' }], /contracts.*description/u],
    [[{ ...adapterContract, title: '𠀀'.repeat(129) }], /contracts.*title/u],
    [[{ ...adapterContract, description: '𠀀'.repeat(257) }], /contracts.*description/u],
  ] as const)('rejects invalid contracts on static and dynamic routes %#', (contracts, error) => {
    const routes = { fallback: { ...launch, contracts } };
    expect(() => validatePluginManifest('/plugin', manifest({ command: { ...staticCommand, routes } }))).toThrow(error);
    expect(() => normalizeCommandRoutesArtifact({
      id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: [], routes,
    })).toThrow(error);
  });
  it('normalizes static routes with case-sensitive names and preserves launch values', () => {
    const routes = { subcommands: [
      { name: 'check', ...launch, args: ['', ' 中\n文 '], env: { TOKEN: '' }, envFrom: { OTHER: 'HOST_TOKEN' } },
      { name: 'Check', ...launch },
    ], fallback: { ...launch, cwd: 'resource' } };
    const normalized = validatePluginManifest('/plugin', manifest({
      command: { ...staticCommand, routes }, platforms: ['generic', 'codex', 'claude'],
    }));
    expect(normalized.command).toEqual({ ...staticCommand, platforms: ['generic', 'codex', 'claude'], routes: {
      subcommands: [
        { ...routes.subcommands[0], cwd: 'caller' },
        { name: 'Check', ...launch, args: [], env: {}, envFrom: {}, cwd: 'caller' },
      ],
      fallback: { ...launch, args: [], env: {}, envFrom: {}, cwd: 'resource' },
    } });
    expect(getManagedCommandArtifactTargets(normalized)).toEqual([]);
    expect(deriveAwCapabilitiesFromManifest(normalized)).toContain('aw.managed-commands.v3');
    expect(() => validatePluginManifest('/plugin', manifest({
      command: { ...staticCommand, routes: { subcommands: [routes.subcommands[0], routes.subcommands[0]] } },
    }))).toThrow(/duplicate command name/u);
  });

  it.each([
    { ...staticCommand, refreshKeys: [] },
    { ...dynamicCommand, routes: {} },
    { ...dynamicCommand, refreshKeys: undefined },
    { ...staticCommand, routes: undefined },
    { ...staticCommand, scope: 'project' },
    { ...staticCommand, render: true },
    { ...staticCommand, platforms: [] },
    { ...staticCommand, sourceDir: './codex/tools' },
    { ...staticCommand, sourceDir: './.aw/tools' },
    { ...staticCommand, runtimeConfig: { keys: [] } },
    { ...staticCommand, runtimeConfig: { keys: ['setting', 'setting'] } },
    { ...staticCommand, routes: { subcommands: [{ name: 'path/name', ...launch }] } },
  ])('rejects invalid command declaration %#', (command) => {
    expect(() => validatePluginManifest('/plugin', manifest({ command, scripts }))).toThrow();
  });

  it('requires plugin-supported targets and rejects all legacy declaration structure', () => {
    expect(validatePluginManifest('/plugin', manifest({ platforms: ['generic'], command: staticCommand })).command?.platforms)
      .toEqual(['generic']);
    expect(validatePluginManifest('/plugin', manifest({
      platforms: ['generic'],
      config: { schemaVersion: 5, fields: { mode: { type: 'string' } } },
      command: { ...staticCommand, runtimeConfig: { scope: 'platform', keys: ['mode'] } },
    })).command?.platforms).toEqual(['generic']);
    expect(() => validatePluginManifest('/plugin', manifest({
      platforms: ['generic'], command: { ...staticCommand, runtimeConfig: { scope: 'platform', keys: ['mode'] } },
    }))).toThrow(/runtimeConfig.keys.*config definition/u);
    expect(() => validatePluginManifest('/plugin', manifest({
      platforms: ['claude'], command: { ...staticCommand, platforms: ['codex'] },
    }))).toThrow(/command.platforms/u);
    expect(() => assertPluginManifestStructure(manifest({ managedCommands: { packages: [], sets: [] } }))).toThrow();
    expect(getAwCapabilityRegistry()).not.toContain('aw.managed-commands.v1');
    expect(getAwCapabilityRegistry()).not.toContain('aw.native-tools.v2');
  });

  it('creates one shared user renderer request and validates complete replacement output', () => {
    const normalized = validatePluginManifest('/plugin', manifest({ command: dynamicCommand, scripts }));
    expect(getManagedCommandArtifactTargets(normalized)).toEqual([{
      id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes',
      surface: { kind: 'aw', name: 'managed-commands' }, scopes: ['user'], refreshKeys: [],
    }]);
    expect(() => validatePluginManifest('/plugin', manifest({ command: dynamicCommand }))).toThrow(/scripts.artifacts.render/u);
    const response = { id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: [], routes: {} };
    expect(normalizeCommandRoutesArtifact(response).routes).toEqual({ subcommands: [] });
    for (const invalid of [
      { id: 'extra' }, { target: 'aw.command-package' }, { kind: 'commandSet' }, { state: 'present' },
      { platform: 'codex' }, { routes: { fallback: { ...launch, entry: '../escape.mjs' } } },
      { routes: { fallback: { ...launch, entry: '.aw/native-tool-reader.mjs' } } },
    ]) expect(() => normalizeCommandRoutesArtifact({ ...response, ...invalid })).toThrow();
  });

  it('allows dynamic refresh keys from public common fields only', () => {
    const input = manifest({
      platforms: ['codex', 'claude'], scripts,
      config: { schemaVersion: 5, fields: { mode: { type: 'string' }, secret: { type: 'string', sensitive: true }, perPlatform: { type: 'string', platformOnly: true } }, platforms: {
        codex: { fields: { mode: { type: 'string', sensitive: true }, codexOnly: { type: 'boolean' } } },
      } },
    });
    expect(() => validatePluginManifest('/plugin', {
      ...input, command: { ...dynamicCommand, refreshKeys: ['mode'] },
    })).not.toThrow();
    for (const [key, error] of [['secret', /sensitive/u], ['codexOnly', /unknown config key/u], ['perPlatform', /platformOnly/u]] as const) {
      expect(() => validatePluginManifest('/plugin', {
        ...input, command: { ...dynamicCommand, refreshKeys: [key] },
      })).toThrow(error);
    }
  });

  it('checks runtime snapshot keys in every effective platform profile including generic', () => {
    const input = manifest({
      platforms: ['codex', 'claude', 'generic'],
      config: { schemaVersion: 5, fields: { mode: { type: 'string' } }, platforms: {
        codex: { fields: { mode: { type: 'string', sensitive: true } } },
        claude: { fields: { claudeOnly: { type: 'boolean' } } },
        generic: { fields: { genericOnly: { type: 'boolean' }, genericSecret: { type: 'string', sensitive: true } } },
      } },
    });
    expect(() => validatePluginManifest('/plugin', {
      ...input, command: { ...staticCommand, runtimeConfig: { keys: ['mode'] } },
    })).toThrow(/runtimeConfig.keys for codex.*sensitive/u);
    expect(() => validatePluginManifest('/plugin', {
      ...input, command: { ...staticCommand, runtimeConfig: { keys: ['claudeOnly'] } },
    })).toThrow(/runtimeConfig.keys for codex.*unknown/u);
    expect(() => validatePluginManifest('/plugin', {
      ...input, command: { ...staticCommand, platforms: ['claude', 'generic'], runtimeConfig: { keys: ['claudeOnly'] } },
    })).toThrow(/runtimeConfig.keys for generic.*unknown/u);
    expect(() => validatePluginManifest('/plugin', {
      ...input, command: { ...staticCommand, platforms: ['generic'], runtimeConfig: { keys: ['genericSecret'] } },
    })).toThrow(/runtimeConfig.keys for generic.*sensitive/u);
    expect(() => validatePluginManifest('/plugin', {
      ...input, command: { ...staticCommand, platforms: ['claude'], runtimeConfig: { keys: ['mode', 'claudeOnly'] } },
    })).not.toThrow();
    expect(() => validatePluginManifest('/plugin', {
      ...input, command: { ...staticCommand, platforms: ['generic'], runtimeConfig: { keys: ['mode', 'genericOnly'] } },
    })).not.toThrow();
  });

  it('requires a command on each effective platform using managed permissions or Claude sandbox exclusions', () => {
    const permission = { argsPrefix: ['wait', '--platform', 'claude'] };
    const extensions = {
      permissions: [{ name: 'tools', allow: ['git status'], agentOverrides: {
        claude: { allow: [{ argsPrefix: [] }], sandbox: { excludedCommands: [permission] } },
      } }],
    };
    const platformManifest = { extensions, platforms: ['codex', 'claude', 'generic'] };
    const normalized = validatePluginManifest('/plugin', manifest({
      ...platformManifest, command: { ...staticCommand, platforms: ['claude'] },
    }));
    expect(normalized.extensions?.permissions?.[0]?.agentOverrides?.claude).toEqual(extensions.permissions[0]?.agentOverrides.claude);
    expect(deriveAwCapabilitiesFromManifest(normalized)).toEqual(expect.arrayContaining([
      'aw.managed-commands.v3', 'aw.claude.sandbox-exclusions.v1',
    ]));
    expect(() => validatePluginManifest('/plugin', manifest(platformManifest))).toThrow(/requires a command declaration/u);
    expect(() => validatePluginManifest('/plugin', manifest({
      ...platformManifest, command: { ...staticCommand, platforms: ['codex'] },
    }))).toThrow(/claude.*outside command.platforms/u);
    for (const action of [{}, { argsPrefix: ['wait *'] }, { command: { set: 'tools', key: 'wait' }, argsPrefix: [] }]) {
      expect(() => assertPluginManifestStructure(manifest({
        extensions: { permissions: [{ name: 'tools', allow: [action] }] },
      }))).toThrow();
    }
    for (const agent of [{ claude: { sandbox: { excludedCommands: [{}] } } },
      { claude: { sandbox: { excludedCommands: ['aw command run official/tools'] } } },
      { codex: { sandbox: { excludedCommands: [permission] } } }]) {
      expect(() => assertPluginManifestStructure(manifest({
        extensions: { permissions: [{ name: 'tools', agentOverrides: agent }] },
      }))).toThrow();
    }
  });

  it('skips inherited managed permissions on generic only when the plugin declares a command', () => {
    const permissions = [{ name: 'tools', allow: [{ argsPrefix: ['wait'] }] },
      { name: 'mixed', ask: ['git status', { argsPrefix: ['wait'] }], deny: [{ argsPrefix: ['stop'] }] },
      { name: 'disabled', allow: ['git diff'], agentOverrides: { generic: null } },
      { name: 'override', deny: [{ argsPrefix: ['stop'] }], agentOverrides: { generic: { deny: ['git reset'] } } }];
    const input = { platforms: ['generic', 'codex'], extensions: { permissions } };
    const command = { ...staticCommand };
    const normalized = validatePluginManifest('/plugin', manifest({ ...input, command }));
    expect(resolveInvocationPolicy(normalized, 'generic', 'official/example-plugin')).toEqual({ platform: 'generic', invocationSelector: 'official/example-plugin', permissions: [
      { name: 'mixed', ask: ['git status'] }, { name: 'override', deny: ['git reset'] },
    ] });
    expect(resolveInvocationPolicy(normalized, 'codex', 'official/example-plugin').permissions).toMatchObject([
      { name: 'tools', allow: [{ argsPrefix: ['wait'] }] }, { name: 'mixed', ask: ['git status', { argsPrefix: ['wait'] }] },
      { name: 'disabled', allow: ['git diff'] }, { name: 'override', deny: [{ argsPrefix: ['stop'] }] },
    ]);
    expect(() => validatePluginManifest('/plugin', manifest({ ...input, platforms: ['generic'] })))
      .toThrow(/generic.*requires a command declaration/u);
    expect(() => validatePluginManifest('/plugin', manifest({ ...input, command, extensions: { permissions: [
      { ...permissions[0], agentOverrides: { generic: { allow: [{ argsPrefix: ['wait'] }] } } },
    ] } }))).toThrow(/extensions.permissions.*generic/u);
    expect(() => validatePluginManifest('/plugin', manifest({ ...input, command, extensions: { permissions: [
      { name: 'sandbox', agentOverrides: { generic: { sandbox: { excludedCommands: [{ argsPrefix: ['wait'] }] } } } },
    ] } }))).toThrow(/sandbox/u);
    expect(() => validatePluginManifest('/plugin', manifest({
      ...input, command: { ...command, platforms: ['generic', 'codex'] }, platforms: ['generic', 'codex', 'claude'],
    })))
      .toThrow(/claude.*outside command.platforms/u);
    const platformScoped = validatePluginManifest('/plugin', manifest({
      ...input,
      config: { schemaVersion: 5, fields: { mode: { type: 'string' } } },
      command: { ...command, runtimeConfig: { scope: 'platform', keys: ['mode'] } },
    }));
    expect(resolveInvocationPolicy(platformScoped, 'generic', 'official/example-plugin')).toEqual({
      platform: 'generic', invocationSelector: 'official/example-plugin/generic', permissions: [
        { name: 'mixed', ask: ['git status'] }, { name: 'override', deny: ['git reset'] },
      ],
    });
    expect(() => validatePluginManifest('/plugin', manifest({
      ...input,
      config: { schemaVersion: 5, fields: { mode: { type: 'string' } } },
      command: { ...command, runtimeConfig: { scope: 'platform', keys: ['mode'] } },
      extensions: { permissions: [{ ...permissions[0], agentOverrides: { generic: { allow: [{ argsPrefix: ['wait'] }] } } }] },
    }))).toThrow(/extensions.permissions.*generic/u);
  });

  it('expands exact Skill placeholders using package and invocation selectors', () => {
    const input = 'Run `{{aw.command}}`\n{{aw.command}} wait';
    expect(parseManagedCommandPlaceholders(input).map(({ start, end }) => input.slice(start, end)))
      .toEqual(['{{aw.command}}', '{{aw.command}}']);
    expect(replaceManagedCommandPlaceholders(input, 'official/example-plugin')).toBe(
      'Run `aw command run official/example-plugin --`\naw command run official/example-plugin -- wait',
    );
    expect(replaceManagedCommandPlaceholders(input, 'official/example-plugin/claude')).toBe(
      'Run `aw command run official/example-plugin/claude --`\naw command run official/example-plugin/claude -- wait',
    );
    expect(replaceManagedCommandPlaceholders(input, 'official/example-plugin/generic')).toBe(
      'Run `aw command run official/example-plugin/generic --`\naw command run official/example-plugin/generic -- wait',
    );
    for (const malformed of ['{{aw.command:tools/check}}', '{{aw.command.tools.check.default}}', '{{aw.command}']) {
      expect(() => parseManagedCommandPlaceholders(malformed)).toThrow(/commandReferenceInvalid/u);
    }
    const normalized = validatePluginManifest('/plugin', manifest({ command: { ...staticCommand, platforms: ['codex'] } }));
    expect(() => assertManagedCommandPlatform(normalized, 'codex', 'Skill')).not.toThrow();
    expect(() => assertManagedCommandPlatform(normalized, 'claude', 'Skill')).toThrow(/outside command.platforms/u);
    expect(() => assertManagedCommandPlatform({}, 'codex', 'Skill')).toThrow(/requires a command declaration/u);
  });

  it('parses optional platform context including generic for invocation selectors', () => {
    const packageSelector = 'official/example-plugin';
    expect(parseCommandInvocationSelector(packageSelector)).toEqual({ packageSelector });
    expect(parseCommandInvocationSelector(`${packageSelector}/opencode`)).toEqual({ packageSelector, platform: 'opencode' });
    expect(parseCommandInvocationSelector(`${packageSelector}/generic`)).toEqual({ packageSelector, platform: 'generic' });
    expect(normalizeCommandInvocationSelector(`${packageSelector}/opencode`)).toBe(`${packageSelector}/opencode`);
    expect(normalizeCommandInvocationSelector(`${packageSelector}/generic`)).toBe(`${packageSelector}/generic`);
    expect(getManagedCommandInvocationSelectors(packageSelector, true, ['opencode', 'generic'])).toEqual([
      `${packageSelector}/opencode`, `${packageSelector}/generic`,
    ]);
    expect(getManagedCommandInvocationSelectors(packageSelector, false, ['generic'])).toEqual([packageSelector]);
    expect(getManagedCommandInvocationSelectors(packageSelector, null, ['generic'])).toEqual([]);
    expect(() => normalizeCommandSelector(`${packageSelector}/opencode`)).toThrow();
    expect(() => normalizeCommandSelector(`${packageSelector}/generic`)).toThrow();
    for (const invalid of [`${packageSelector}/unknown`, `${packageSelector}/`,
      `${packageSelector}/codex/other`, '/example-plugin/codex', 'official//codex']) {
      expect(() => parseCommandInvocationSelector(invalid)).toThrow();
    }
  });

  it('reserves injected .aw content and requires the chosen entry to be an ordinary source file', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-core-command-'));
    try {
      const entryPath = path.join(root, 'tools', 'bin', 'check.mjs');
      await fs.mkdir(path.dirname(entryPath), { recursive: true });
      await fs.writeFile(entryPath, '');
      const input = manifest({ command: { ...staticCommand, routes: { fallback: launch } } });
      await expect(validateSourcePluginManifest(root, input)).resolves.toHaveProperty('command');
      await fs.mkdir(path.join(root, 'tools', 'bin', '.AW'));
      await expect(validateSourcePluginManifest(root, input)).rejects.toThrow(/protected.*\.AW/u);
      await fs.rmdir(path.join(root, 'tools', 'bin', '.AW'));
      await fs.unlink(entryPath);
      await expect(validateCommandEntryFiles(path.join(root, 'tools'), [normalizeCommandLaunch(launch)])).rejects.toThrow(/regular file/u);
      await fs.symlink('missing.mjs', entryPath);
      await expect(validateCommandEntryFiles(path.join(root, 'tools'), [normalizeCommandLaunch(launch)])).rejects.toThrow(/without links/u);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
});

describe('command launches and installed records', () => {
  it.each([
    { entry: '../escape.mjs' },
    { entry: './entry.mjs' },
    { entry: 'a//entry.mjs' },
    { entry: 'C:/entry.mjs' },
    { args: ['\ud800'] },
    { args: ['\0'] },
    { args: Array(129).fill('') },
    { env: { aw_home: '/other' } },
    { envFrom: { TOKEN: 'Aw_Command_host' } },
    { owner: 'foreign' },
    { args: null },
  ])('rejects unsafe launch inputs %#', (input) => {
    expect(() => normalizeCommandLaunch({ ...launch, ...input })).toThrow();
  });

  it('checks Windows environment collisions independently of host OS', () => {
    expect(() => validateCommandEnvironment({ Token: 'literal' }, { TOKEN: 'SOURCE' }, 'win32')).toThrow(/duplicate/u);
    expect(() => validateCommandEnvironment({ Token: 'literal' }, { TOKEN: 'SOURCE' }, 'linux')).not.toThrow();
  });

  it('derives one stable v2 package ID from verified source and plugin fields', () => {
    expect(normalizeCommandSelector('official/example-plugin')).toEqual({ sourceId: 'official', pluginName: 'example-plugin' });
    for (const invalid of ['example-plugin', 'official/example/plugin', 'Official/example-plugin', 'official/Example']) {
      expect(() => normalizeCommandSelector(invalid)).toThrow();
    }
    // Independently computed from sorted-key v2 JSON and Python hashlib.
    expect(getCommandPackageId(producer)).toBe('pkg_1d983762f47f5e7fe5f0bda59ac1ce2cc1764a50a095511bbd019a4ff6b9ea63');
    expect(getCommandPackageId({ pluginName: producer.pluginName, sourceIdentity: producer.sourceIdentity, sourceId: producer.sourceId }))
      .toBe(getCommandPackageId(producer));
    for (const changed of [{ sourceId: 'other' }, { sourceIdentity: `sha256:${'b'.repeat(64)}` }, { pluginName: 'example-other' }]) {
      expect(getCommandPackageId({ ...producer, ...changed })).not.toBe(getCommandPackageId(producer));
    }
    expect(() => getCommandPackageId({ ...producer, kind: 'package' } as ProducerIdentity)).toThrow(/unknown field/u);
  });

  it('requires normalized installed launch records and the snapshot allowlist when snapshots exist', () => {
    const record = {
      schemaVersion: 3, pluginKind: 'host', producer, pluginVersion: '1.0.0', sourceContentDigest: `sha256:${'b'.repeat(64)}`,
      routes: { subcommands: [], fallback: normalizeCommandLaunch(launch) }, runtimeConfigPlatforms: ['claude', 'generic'],
      runtimeConfigScope: 'platform', runtimeConfigKeys: ['mode'],
      runtimeConfigCommonDigests: { claude: `sha256:${'c'.repeat(64)}`, generic: `sha256:${'d'.repeat(64)}` },
    };
    expect(normalizeInstalledCommandProducer(record)).toEqual(record);
    expect(() => normalizeInstalledCommandProducer({ ...record, runtimeConfigPlatforms: ['claude'] }))
      .toThrow(/runtimeConfigCommonDigests.*generic/u);
    expect(() => normalizeInstalledCommandProducer({ ...record, schemaVersion: 2 })).toThrow(/expected 3/u);
    expect(() => normalizeInstalledCommandProducer({ ...record, runtimeConfigKeys: undefined })).toThrow(/runtimeConfigKeys/u);
    expect(() => normalizeInstalledCommandProducer({ ...record, runtimeConfigCommonDigest: record.sourceContentDigest }))
      .toThrow(/runtimeConfigCommonDigest/u);
    expect(() => normalizeInstalledCommandProducer({ ...record, routes: { subcommands: [], fallback: launch } })).toThrow(/defaults/u);
  });

  it('round-trips a standalone producer v3 with a common digest and rejects inconsistent snapshot metadata', () => {
    const digest = `sha256:${'b'.repeat(64)}`;
    const record = {
      schemaVersion: 3, pluginKind: 'command', producer, pluginVersion: '1.0.0', sourceContentDigest: digest,
      routes: { subcommands: [], fallback: { ...normalizeCommandLaunch(launch), contracts: [adapterContract] } },
      runtimeConfigScope: 'common', runtimeConfigPlatforms: [], runtimeConfigKeys: ['mode'],
      runtimeConfigCommonDigest: digest,
    };
    expect(normalizeInstalledCommandProducer(record)).toEqual(record);
    for (const invalid of [
      { schemaVersion: 2 }, { pluginKind: undefined }, { runtimeConfigPlatforms: ['claude'] },
      { runtimeConfigPlatforms: ['generic'] },
      { runtimeConfigCommonDigest: undefined }, { runtimeConfigCommonDigests: {} },
      { runtimeConfigKeys: undefined }, { runtimeConfigScope: undefined },
      { runtimeConfigScope: 'platform', runtimeConfigPlatforms: ['claude'], runtimeConfigCommonDigest: undefined },
    ]) expect(() => normalizeInstalledCommandProducer({ ...record, ...invalid })).toThrow();
  });
});
