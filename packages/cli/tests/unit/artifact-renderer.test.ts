import os from 'node:os';
import path from 'node:path';
import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import fs from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COMPONENT_KINDS, createAwPluginRequirementsReceipt,
  type ExpectedComponentSet, type PlatformCapabilitiesV3, type PlatformComponentPlanV3,
  type PlatformRenderContextV3, type PluginComponent,
} from '@lesliechan721/aw-plugin-core/manifest';
import { getAuthoringPlatformCapabilities } from '../../src/review/platform-profile.js';
import type { PluginMeta } from '../../src/types.js';
import {
  ARTIFACT_RENDERER_MAX_STDOUT_BYTES, handoffReviewedArtifactRenderResults, preparePlatformComponents, runPreparedArtifactRenderer,
  type PreparedArtifactRenderResults, type ResolvedArtifactRenderConfig,
} from '../../src/utils/artifact-renderer.js';
import { calculateFileDigest, type PluginProcessRunner } from '../../src/utils/plugin-scripts.js';
import { projectPlatform } from '../../src/platforms/projection.js';
import type { ProjectionInput } from '../../src/platforms/contracts.js';
import { getDeploymentLayout, resolveDeployments } from '../../src/platforms/layout.js';

// Test Value Gate: exercise production preparation, authority boundaries and process cleanup.
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.remove(root); });
const empty: PlatformComponentPlanV3 = { version: 3, components: [], omitted: [], unmet: [] };
function capabilities(): PlatformCapabilitiesV3 {
  return getAuthoringPlatformCapabilities('codex', 'user');
}
function config(): ResolvedArtifactRenderConfig {
  return { mode: 'artifact-render', targetScope: 'user', schema: {
    count: { type: 'number' }, absent: { type: 'string' }, token: { type: 'string', sensitive: true },
    hidden: { type: 'string' },
  }, values: { count: 0, token: 'private-token-value', hidden: 'unrelated' },
  sources: { count: 'common', absent: 'missing', token: 'platform', hidden: 'common' }, issues: [], stores: {} };
}
async function plugin(script = 'console.log(JSON.stringify({version:3,components:[],omitted:[],unmet:[]}));'): Promise<PluginMeta> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-v3-renderer-'));
  roots.push(root);
  const manifest: PluginMeta['manifest'] = { schemaVersion: 4, name: 'dynamic-test', version: '1.0.0', description: 'Renderer test',
    marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
    artifacts: { configKeys: ['count', 'absent', 'token'] }, scripts: { artifacts: { render: { runner: 'node', path: './render.mjs' } } },
    config: { schemaVersion: 5, fields: config().schema! } };
  const manifestPath = path.join(root, '.agents-plugin/plugin.json');
  await fs.outputJson(manifestPath, manifest);
  await fs.outputFile(path.join(root, 'render.mjs'), script);
  return { rootDir: root, manifestPath, manifest, sourceId: 'test', pluginId: 'test/dynamic-test' };
}
function skill(name = 'task', files: Extract<PluginComponent, { kind: 'skill' }>['content']['files'] = {}): PluginComponent {
  return { id: name, kind: 'skill', name, content: { files: {
    'SKILL.md': { text: `---\nname: ${name}\ndescription: Run the task.\n---\nRun the task.\n` }, ...files,
  } } };
}
function renderer(makePlan: (context: PlatformRenderContextV3) => unknown, contexts: PlatformRenderContextV3[] = []): PluginProcessRunner {
  return { run: async (invocation) => {
    const context = await fs.readJson(invocation.env.AW_PLUGIN_CONTEXT!) as PlatformRenderContextV3;
    contexts.push(context);
    return { exitCode: 0, signal: null, stdout: JSON.stringify(makePlan(context)), stderr: '', timedOut: false };
  } };
}
function prepare(item: PluginMeta, overrides: Partial<Parameters<typeof preparePlatformComponents>[0]> = {}) {
  return preparePlatformComponents({ plugin: item, platform: 'codex', renderScope: 'user', kinds: [...COMPONENT_KINDS],
    capabilities: capabilities(), config: config(), cwd: item.rootDir, ...overrides });
}

describe('complete platform component preparation', () => {
  it('regenerates complete collections from zero and allows changing categories, names and counts', async () => {
    const item = await plugin();
    const contexts: PlatformRenderContextV3[] = [];
    const runner = renderer((context) => context.allowedOutputKinds.includes('skill') ? empty : {
      ...empty, components: Array.from({ length: Number(context.config.values.count) }, (_, index) => ({
        id: `role-${index}`, name: `review-${index}`, kind: index ? 'mcp' : 'agent',
        content: index ? { type: 'stdio', command: 'node', args: ['--version'] } : { description: 'Review', prompt: 'Review the change.' },
      })),
    }, contexts);
    const first = await prepare(item, { runner });
    expect(first.empty).toBe('intentional');
    const next = config(); next.values.count = 2;
    const second = await prepare(item, { runner, config: next, changedConfigKeys: [] });
    expect(second.expected.components.map((entry) => [entry.id, entry.kind])).toEqual([['role-0', 'agent'], ['role-1', 'mcp']]);
    expect(second.expected.sources).toEqual({ 'role-0': 'dynamic', 'role-1': 'dynamic' });
    expect(second.evidence.renderInputDigest).not.toBe(first.evidence.renderInputDigest);
    expect(contexts.map((context) => context.allowedOutputKinds)).toEqual([
      ['skill'], ['mcp', 'agent', 'hook', 'instruction'], ['skill'], ['mcp', 'agent', 'hook', 'instruction'],
    ]);
  });

  it('clips every config and history field by batch authority and keeps missing facts', async () => {
    const item = await plugin();
    const contexts: PlatformRenderContextV3[] = [];
    await prepare(item, { runner: renderer(() => empty, contexts), changedConfigKeys: ['count', 'token', 'hidden'], previousComponents: [
      { id: 'task', kind: 'skill', name: 'task', content: 'not forwarded' },
      { id: 'role', kind: 'agent', name: 'role', path: '/host/private' },
    ] as PlatformRenderContextV3['previousComponents'] });
    const [skills, other] = contexts;
    expect(Object.keys(skills!.config.schema.fields)).toEqual(['count', 'absent']);
    expect(skills!.config.values).toEqual({ count: 0 });
    expect(skills!.config.sources).toEqual({ count: 'common', absent: 'missing' });
    expect(skills!.changedConfigKeys).toEqual(['count']);
    expect(skills!.previousComponents).toEqual([{ id: 'task', kind: 'skill', name: 'task' }]);
    expect(other!.config.values).toEqual({ count: 0, token: 'private-token-value' });
    expect(other!.previousComponents).toEqual([{ id: 'role', kind: 'agent', name: 'role' }]);
    const invalid = config();
    invalid.issues = [{ type: 'invalid-config', key: 'hidden', message: 'private-token-value' },
      { type: 'invalid-config', key: 'token', message: 'private-token-value' }];
    await prepare(item, { kinds: ['skill'], config: invalid, runner: renderer(() => empty) });
  });

  // Test Value Gate: the script observes deterministic capability facts and no discovery metadata.
  it('passes a stable v3 capability view to both renderer batches', async () => {
    const item = await plugin();
    const contexts: PlatformRenderContextV3[] = [];
    const unsorted = { ...capabilities(), profileId: 'private-baseline', consumers: [{ executable: '/host/wrapper' }] };
    unsorted.kinds.skill.delivery.push('managed-host-resource', 'native-package');
    unsorted.kinds.agent.reasonCodes = ['version-unsupported', 'client-missing', 'version-unsupported'];
    unsorted.features['mcp.transport']!.values!.push('stdio');
    await prepare(item, { capabilities: unsorted, runner: renderer(() => empty, contexts) });
    expect(contexts).toHaveLength(2);
    const view = contexts[0]!.platformCapabilities;
    expect(contexts.every((context) => context.schemaVersion === 3 && JSON.stringify(context.platformCapabilities) === JSON.stringify(view))).toBe(true);
    expect(contexts.map(({ agentNaming }) => agentNaming)).toEqual(Array(2).fill({ mode: 'aw-prefix', filePrefix: 'aw-test-dynamic-test-', invocationPrefix: 'aw-test-dynamic-test-' }));
    expect(Object.keys(view).sort()).toEqual(['agentNamingMode', 'basis', 'features', 'kinds', 'platform', 'schemaVersion', 'scope']);
    expect(view.kinds.skill.delivery).toEqual(['managed-host-resource', 'native-package']);
    expect(view.kinds.agent.reasonCodes).toEqual(['client-missing', 'version-unsupported']);
    expect(view.features['mcp.transport']!.values).toEqual(['http', 'stdio']);
  });

  it('does not call empty batches or scopes intentionally excluded by the author', async () => {
    const item = await plugin();
    let calls = 0;
    const runner = renderer(() => { calls += 1; return empty; });
    await prepare(item, { kinds: [], runner });
    item.manifest.artifacts!.scopes = ['project'];
    expect((await prepare(item, { runner })).empty).toBe('intentional');
    expect(calls).toBe(0);
    item.manifest.artifacts!.scopes = ['user'];
    await prepare(item, { kinds: ['agent'], runner });
    expect(calls).toBe(1);
  });

  it('merges static coverage and dynamic gaps without losing missing values or component associations', async () => {
    const item = await plugin();
    item.manifest.extensions = { instructions: [{ name: 'rules', title: 'Rules', content: 'Check the result.', coverage: ['main', 'plugin-agents'] }] };
    const facts = capabilities();
    facts.features['instruction.coverage'] = { status: 'supported', reasonCodes: [], values: ['main'] };
    facts.features['hook.common.before_tool'] = { status: 'supported', reasonCodes: [], values: ['notify'] };
    const result = await prepare(item, { capabilities: facts, runner: renderer((context) => context.allowedOutputKinds.includes('skill') ? empty : {
      ...empty, unmet: [{ id: 'blocking-hook', kind: 'hook', requiredFeatures: [{ feature: 'hook.common.before_tool', values: ['block'] }], reasonCode: 'interface-unsupported' }],
    }) });
    expect(result.expected.components).toMatchObject([{ id: 'instruction:rules', content: { coverage: ['main'] } }]);
    expect(result.expected.unmet).toEqual(expect.arrayContaining([
      expect.objectContaining({ componentId: 'instruction:rules', requiredFeatures: [{ feature: 'instruction.coverage', values: ['plugin-agents'] }] }),
      expect.objectContaining({ id: 'blocking-hook', requiredFeatures: [{ feature: 'hook.common.before_tool', values: ['block'] }] }),
    ]));
    expect(result.empty).toBeNull();
  });

  it.each(['codex', 'copilot', 'grok'] as const)('checks split Instruction audiences against actual %s delivery', async (platform) => {
    const item = await plugin();
    const options = { platform, capabilities: getAuthoringPlatformCapabilities(platform, 'user') };
    const body: PluginComponent = { id: 'guide', kind: 'instruction', name: 'guide',
      content: { title: 'Guide', content: 'Review carefully.', coverage: ['main'] } };
    const gap = { id: 'gap', kind: 'instruction' as const, componentId: body.id, reasonCode: 'interface-unsupported',
      requiredFeatures: [{ feature: 'instruction.coverage', values: ['plugin-agents'] }] };
    const role: PluginComponent = { id: 'reviewer', name: 'reviewer', kind: 'agent', content: { description: 'Review', prompt: 'Read.' } };
    const run = (components: PluginComponent[], unmet: PlatformComponentPlanV3['unmet'], overrides: Partial<Parameters<typeof preparePlatformComponents>[0]> = {}) =>
      prepare(item, { ...options, kinds: ['instruction', 'agent'], ...overrides, runner: renderer(() => ({ ...empty, components, unmet })) });
    expect((await run([body], [gap])).expected).toMatchObject({ components: [body], unmet: [gap] });
    const { componentId: _, ...unlinked } = gap;
    expect((await run([], [unlinked])).expected.unmet).toEqual([unlinked]);
    await expect(run([body], [gap, { ...gap, id: 'duplicate-gap' }])).rejects.toThrow(/coverage/u);
    await expect(run([body], [{ ...gap, requiredFeatures: [{ feature: 'instruction.coverage', values: ['main'] }] }])).rejects.toThrow(/coverage/u);
    if (platform === 'codex') {
      await expect(run([], [{ ...unlinked, requiredFeatures: [...gap.requiredFeatures,
        { feature: 'instruction.coverage', values: ['other-agents'] }] }])).rejects.toThrow(/coverage/u);
      await expect(run([body], [gap, { ...gap, id: 'other-gap', requiredFeatures: [{ feature: 'instruction.coverage', values: ['other-agents'] }] }]))
        .rejects.toThrow(/coverage/u);
      await expect(run([{ ...body, content: { ...body.content, coverage: ['plugin-agents'] } }],
        [{ ...gap, requiredFeatures: [{ feature: 'instruction.coverage', values: ['main'] }] }])).rejects.toThrow(/coverage/u);
      return;
    }
    await expect(run([body, role], [gap])).rejects.toThrow(/coverage/u);
    const restrictedRole = { ...role, requires: [{ feature: 'instruction.paths' }] };
    expect((await run([body, restrictedRole], [gap])).expected.components).toEqual([body]);
    if (platform === 'grok') {
      await expect(run([body], [gap], { kinds: ['instruction'], hasInstructionAgentRecipients: true })).rejects.toThrow(/coverage/u);
    }
    item.manifest.extensions = { agents: [{ name: 'reader', description: 'Read', prompt: 'Read.' }] };
    await expect(run([body], [gap])).rejects.toThrow(/coverage/u);
  });

  it('rejects dynamic identity and name conflicts with static declarations', async () => {
    const item = await plugin();
    item.manifest.extensions = { agents: [{ name: 'review', description: 'Review', prompt: 'Check the change.' }] };
    for (const id of ['agent:review', 'new-id']) {
      await expect(prepare(item, { runner: renderer((context) => context.allowedOutputKinds.includes('skill') ? empty : {
        ...empty, components: [{ id, kind: 'agent', name: 'review', content: { description: 'Review', prompt: 'Check.' } }],
      }) })).rejects.toThrow(/component(Identity|Name)Conflict/u);
    }
    await expect(prepare(item, { runner: renderer((context) => context.allowedOutputKinds.includes('skill') ? empty : {
      ...empty, omitted: [{ id: 'agent:review', kind: 'agent', reason: 'config-disabled' }],
    }) })).rejects.toThrow('componentIdentityConflict');
  });

  it('preserves declared restricted roles separately from a renderer gap and rejects invalid output', async () => {
    const item = await plugin();
    const facts = capabilities();
    facts.features['agent.tools'] = { status: 'unsupported', reasonCodes: ['interface-unsupported'] };
    const unmet = await prepare(item, { capabilities: facts, runner: renderer((context) => context.allowedOutputKinds.includes('skill') ? empty : {
      ...empty, unmet: [{ id: 'restricted', kind: 'agent', requiredFeatures: [{ feature: 'agent.tools', values: ['none'] }], reasonCode: 'interface-unsupported' }],
    }) });
    expect(unmet.empty).toBe('unmet');
    expect(unmet.expected.unmet[0]!.requiredFeatures).toEqual([{ feature: 'agent.tools', values: ['none'] }]);
    expect(unmet.expected.declaredComponentIds ?? []).toEqual([]);
    const restricted = { id: 'restricted', kind: 'agent', name: 'restricted', content: { description: 'Read', prompt: 'Check.', tools: [] } };
    const supplied = await prepare(item, { kinds: ['agent'], capabilities: facts, runner: renderer(() => ({ ...empty, components: [restricted] })) });
    expect(supplied.expected).toMatchObject({ components: [], declaredComponentIds: ['restricted'], unmet: [{ id: 'restricted',
      requiredFeatures: [{ feature: 'agent.tools', values: ['none'] }] }] });
    for (const plan of [
      { ...empty, unexpected: true },
      { ...empty, components: [skill()] },
      { ...empty, unmet: [{ id: 'bad', kind: 'agent', requiredFeatures: [], reasonCode: 'interface-unsupported' }] },
    ]) {
      await expect(prepare(item, { kinds: ['agent'], capabilities: facts, runner: renderer(() => plan) })).rejects.toThrow();
    }
  });

  it('checks required files even for a Hook skipped by the target mapper', async () => {
    const item = await plugin();
    item.manifest.artifacts!.sourceDirs = ['./scripts'];
    await fs.ensureDir(path.join(item.rootDir, 'scripts'));
    const facts = capabilities();
    facts.features['hook.matcher']!.values = facts.features['hook.matcher']!.values!.filter((event) => event !== 'common.session_start');
    facts.features['hook.common.session_start'] = { status: 'unsupported', reasonCodes: ['interface-unsupported'], values: [] };
    const hook = { id: 'notice', name: 'notice', kind: 'hook',
      content: { dialect: 'common', event: 'session_start', feedback: 'notify', command: 'node ./scripts/notice.mjs' } };
    const render = () => prepare(item, { kinds: ['hook'], capabilities: facts, runner: renderer(() => ({ ...empty, components: [hook] })) });
    await expect(render()).rejects.toThrow();
    await fs.writeFile(path.join(item.rootDir, 'scripts/notice.mjs'), 'console.log("{}");');
    const result = await render();
    expect(result.expected).toMatchObject({ components: [], declaredComponentIds: ['notice'], unmet: [{ id: 'notice' }] });
    expect(result.resources.bundleFiles).toEqual([]);
  });

  it('redacts short sensitive values from schema diagnostics', async () => {
    const item = await plugin();
    const selected = config(); selected.values.token = 'xyz';
    const failure = prepare(item, { kinds: ['agent'], config: selected, runner: renderer(() => ({ ...empty,
      components: [{ id: 'invalid/xyz', kind: 'agent', name: 'role', content: { description: 'Check', prompt: 'Check.' } }],
    })) });
    await expect(failure).rejects.toThrow();
    await failure.catch((error: Error) => expect(error.message).not.toContain('xyz'));
  });

  it('freezes text, binary bundle files and exact runtime imports, and verifies local import closure', async () => {
    const item = await plugin();
    item.manifest.artifacts!.sourceDirs = ['./resources'];
    await fs.outputFile(path.join(item.rootDir, 'resources/data.bin'), Buffer.from([0, 255, 3]));
    await fs.outputFile(path.join(item.rootDir, '.agents-plugin/runtime-imports/helper.mjs'), 'export const ok = true;\n');
    item.manifest.artifacts!.runtimeImports = [{ name: 'helper', plugin: 'provider', export: 'helper', resolved: {
      path: './.agents-plugin/runtime-imports/helper.mjs', digest: await calculateFileDigest(path.join(item.rootDir, '.agents-plugin/runtime-imports/helper.mjs')),
      providerPluginId: 'test/provider', providerVersion: '1.0.0', source: './helper.mjs', requiredCapabilities: [], capabilitySetDigest: `sha256:${'0'.repeat(64)}`,
    } }];
    const result = await prepare(item, { kinds: ['skill'], runner: renderer(() => ({ ...empty, components: [skill('task', {
      'assets/data.bin': { source: { kind: 'bundle', path: 'resources/data.bin' } },
      'scripts/helper.mjs': { source: { kind: 'runtime-import', name: 'helper', path: 'helper.mjs' } },
      'scripts/main.mjs': { text: "import './helper.mjs';\n" },
    })] })) });
    expect(result.resources.files.find((file) => file.path === 'assets/data.bin')!.bytes).toEqual(Buffer.from([0, 255, 3]));
    expect(result.resources.bundleFiles).toEqual([]);
    await fs.writeFile(path.join(item.rootDir, 'resources/data.bin'), 'changed');
    expect(result.resources.files.find((file) => file.path === 'assets/data.bin')!.bytes).toEqual(Buffer.from([0, 255, 3]));
    await expect(prepare(item, { kinds: ['skill'], runner: renderer(() => ({ ...empty, components: [skill('task', {
      'scripts/main.mjs': { text: "import './missing.mjs';\n" },
    })] })) })).rejects.toThrow('componentResourceClosureInvalid');
  });

  it('freezes only command resource imports and rejects changes to declared inputs', async () => {
    const item = await plugin();
    item.manifest.artifacts!.sourceDirs = ['./resources'];
    await fs.outputFile(path.join(item.rootDir, 'resources/hook.mjs'), "import './helper.mjs';\n");
    await fs.outputFile(path.join(item.rootDir, 'resources/helper.mjs'), 'export const ready = true;\n');
    await fs.outputFile(path.join(item.rootDir, 'resources/template.md'), 'Source template.\n');
    const result = await prepare(item, { kinds: ['hook'], runner: renderer(() => ({ ...empty, components: [{
      id: 'notice', name: 'notice', kind: 'hook', content: { dialect: 'common', event: 'before_tool', feedback: 'notify',
        command: 'node "${PLUGIN_ROOT}/resources/hook.mjs"' },
    }] })) });
    expect(result.resources.bundleFiles.map((file) => file.path)).toEqual(['resources/helper.mjs', 'resources/hook.mjs']);
    const runner: PluginProcessRunner = { run: async () => {
      await fs.writeFile(path.join(item.rootDir, 'resources/helper.mjs'), 'changed');
      return { exitCode: 0, signal: null, stdout: JSON.stringify(empty), stderr: '', timedOut: false };
    } };
    await expect(prepare(item, { kinds: ['hook'], runner })).rejects.toThrow('componentResourceChanged');
  });

  // Test Value Gate: real preparation freezes local scripts; native projection must not depend on the host cwd.
  it.each(['cursor', 'antigravity', 'opencode', 'pi', 'copilot', 'grok'] as const)(
    'freezes and locates %s Hook/MCP scripts and imports from another cwd', async (platform) => {
      const item = await plugin();
      const trace = path.join(item.rootDir, 'hook-trace.txt');
      item.manifest.artifacts!.sourceDirs = ['./scripts'];
      item.manifest.extensions = { hooks: [{ id: 'guard', event: 'before_tool', feedback: 'notify',
        command: `"${process.execPath}" ./scripts/guard.mjs` }] };
      await fs.outputFile(path.join(item.rootDir, 'scripts/helper.mjs'), 'export const value = "verified-package";\n');
      await fs.outputFile(path.join(item.rootDir, 'scripts/server.mjs'), 'import {value} from "./helper.mjs"; console.log(value);\n');
      await fs.outputFile(path.join(item.rootDir, 'scripts/guard.mjs'), `import fs from 'node:fs'; import {value} from './helper.mjs'; fs.appendFileSync(${JSON.stringify(trace)},value+'\\n');\n`);
      const facts = getAuthoringPlatformCapabilities(platform, 'user');
      const mapped = platform !== 'cursor';
      const argument = platform === 'pi' ? 'scripts/server.mjs' : './scripts/server.mjs';
      const prepared = await prepare(item, { platform, kinds: ['hook', 'mcp'], capabilities: facts,
        runner: renderer(() => ({ ...empty, components: [{ id: 'server', name: 'server', kind: 'mcp',
          content: { type: 'stdio', command: process.execPath, args: [argument] } }] })) });
      expect(prepared.resources.bundleFiles.map((file) => file.path)).toEqual(mapped
        ? ['scripts/guard.mjs', 'scripts/helper.mjs', 'scripts/server.mjs'] : ['scripts/helper.mjs', 'scripts/server.mjs']);
      if (!mapped) expect(prepared.expected.unmet).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'hook' })]));
      await fs.remove(path.join(item.rootDir, 'scripts'));
      const env = { HOME: path.join(item.rootDir, 'home with spaces'), AW_HOME: path.join(item.rootDir, 'aw'),
        CODEX_HOME: path.join(item.rootDir, 'codex'), CLAUDE_CONFIG_DIR: path.join(item.rootDir, 'claude') };
      const ctx = { cwd: item.rootDir, env, stagingRoot: path.join(item.rootDir, 'projection') };
      const resolution = await resolveDeployments(ctx, { plugin: { sourceId: 'test', sourceIdentity: `sha256:${'a'.repeat(64)}`,
        pluginId: item.pluginId!, version: item.manifest.version }, scope: { kind: 'user' }, operation: 'ensure', recoveryCandidates: [],
        discovery: { platform, availability: 'available', diagnostics: [], installations: [{ id: 'controlled', product: 'cli',
          availability: 'available', version: '1.0.0', reasonCodes: [], entry: { kind: 'cli', executable: platform, configRoot: path.join(item.rootDir, 'host with spaces') } }] } });
      const binding = resolution.bindings[0]!;
      const unit = resolution.renderUnits.find((entry) => entry.output === 'package')!;
      const input: ProjectionInput = { binding, renderUnit: unit, components: prepared.expected.components,
        capabilities: facts, resources: prepared.resources, policy: { platform, permissions: [] } };
      const projected = await projectPlatform(ctx, input);
      const packageRoot = (await getDeploymentLayout(ctx, binding)).packageRoot;
      await fs.copy(projected.bundle!.stagingRoot, packageRoot);
      const unrelated = path.join(item.rootDir, 'unrelated cwd');
      await fs.ensureDir(unrelated);
      let command: string;
      let args: string[];
      let hook: (() => Promise<unknown>) | undefined;
      if (platform === 'pi' || platform === 'opencode') {
        let server: { command: string | string[]; args?: string[] } | undefined;
        if (platform === 'opencode') {
          const stub = path.join(packageRoot, 'node_modules/@opencode/plugin');
          await fs.outputJson(path.join(stub, 'package.json'), { name: '@opencode/plugin', type: 'module', exports: './index.mjs' });
          await fs.outputFile(path.join(stub, 'index.mjs'), 'export const Plugin = { define: value => value };\n');
        }
        const extension = await import(/* @vite-ignore */ pathToFileURL(path.join(packageRoot, 'index.mjs')).href);
        if (platform === 'pi') extension.default({ registerMcpServer: (_name: string, value: typeof server) => { server = value; },
          on: (_event: string, handler: () => Promise<unknown>) => { hook = handler; } });
        else await extension.default.setup({ mcp: { transform: async (update: (editor: unknown) => void) => {
          update({ get: () => undefined, set: (_name: string, value: typeof server) => { server = value; } }); return { dispose() {} };
        } }, tool: { hook: async (_event: string, handler: () => Promise<unknown>) => { hook = handler; return { dispose() {} }; } } });
        command = Array.isArray(server!.command) ? server!.command[0]! : server!.command;
        args = Array.isArray(server!.command) ? server!.command.slice(1) : server!.args!;
      } else {
        const configPath = platform === 'antigravity' ? 'mcp_config.json'
          : platform === 'cursor' || platform === 'copilot' ? 'mcp.json' : '.mcp.json';
        const server = (await fs.readJson(path.join(packageRoot, configPath))).mcpServers.server;
        command = server.command; args = server.args;
        if (platform === 'antigravity') {
          const value = (await fs.readJson(path.join(packageRoot, 'hooks.json'))).guard.PreToolUse[0].hooks[0].command;
          hook = () => promisify(exec)(value, { cwd: unrelated });
        }
      }
      expect(path.isAbsolute(args[0]!)).toBe(true);
      expect((await promisify(execFile)(command, args, { cwd: unrelated })).stdout.trim()).toBe('verified-package');
      expect((await promisify(execFile)(command, args, { cwd: item.rootDir })).stdout.trim()).toBe('verified-package');
      if (platform === 'antigravity' || platform === 'opencode' || platform === 'pi') {
        expect(hook).toBeDefined();
        await hook!();
        expect(await fs.readFile(trace, 'utf8')).toBe('verified-package\n');
      }
    },
  );

  it('rejects undeclared command files, escaping imports and unverified resource expansion', async () => {
    const item = await plugin();
    item.manifest.artifacts!.sourceDirs = ['./scripts'];
    await fs.outputFile(path.join(item.rootDir, 'scripts/server.mjs'), 'export {};\n');
    await fs.outputFile(path.join(item.rootDir, 'outside.mjs'), 'export {};\n');
    for (const argument of ['./outside.mjs', './scripts/../outside.mjs', '${UNKNOWN_PLUGIN_ROOT}/scripts/server.mjs', '${CODEX_PLUGIN_ROOT}/scripts/server.mjs']) {
      await expect(prepare(item, { kinds: ['mcp'], runner: renderer(() => ({ ...empty, components: [{ id: 'server', name: 'server', kind: 'mcp',
        content: { type: 'stdio', command: process.execPath, args: [argument] } }] })) })).rejects.toThrow(/componentResource/u);
    }
    await fs.outputFile(path.join(item.rootDir, 'scripts/server.mjs'), 'import "../outside.mjs";\n');
    await expect(prepare(item, { kinds: ['mcp'], runner: renderer(() => ({ ...empty, components: [{ id: 'server', name: 'server', kind: 'mcp',
      content: { type: 'stdio', command: process.execPath, args: ['./scripts/server.mjs'] } }] })) })).rejects.toThrow('Command import escapes declared inputs');
  });

  it('rejects one native handler repeated across real static normalization and dynamic rendering', async () => {
    const item = await plugin();
    item.manifest.extensions = { hooks: [{ id: 'static', event: 'before_tool', feedback: 'notify', command: 'echo guard' }] };
    const facts = capabilities();
    facts.features['hook.native.PreToolUse'] = { status: 'supported', reasonCodes: [], values: ['notify'] };
    facts.features['hook.matcher'] = { status: 'supported', reasonCodes: [], values: ['native.PreToolUse'] };
    await expect(prepare(item, { kinds: ['hook'], capabilities: facts, runner: renderer(() => ({ ...empty, components: [{
      id: 'dynamic', name: 'dynamic', kind: 'hook', content: { dialect: 'native', event: 'PreToolUse', feedback: 'notify', matcher: '*', command: 'echo guard' },
    }] })) })).rejects.toThrow(/duplicate codex hook handler/iu);
  });

  // Test Value Gate: final native handlers must retain the same effective ranges that passed complete-set validation.
  it.each([
    ['codex', 'single'], ['claude', 'single'],
    ['codex', 'dynamic'], ['claude', 'dynamic'],
    ['codex', 'mixed'], ['claude', 'mixed'],
  ] as const)('preserves %s SessionStart matcher semantics through %s preparation and final projection', async (platform, source) => {
    const item = await plugin();
    const command = 'echo aw-session';
    const common: PluginComponent = { id: 'public-start', name: 'public-start', kind: 'hook',
      content: { dialect: 'common', event: 'session_start', feedback: 'notify', command } };
    const native: PluginComponent = { id: 'native-start', name: 'native-start', kind: 'hook',
      content: { dialect: 'native', event: 'SessionStart', feedback: 'notify', matcher: '*', command } };
    const facts = getAuthoringPlatformCapabilities(platform, 'user');
    if (source === 'mixed') item.manifest.extensions = { hooks: [{ id: 'public-start', event: 'session_start',
      feedback: 'notify', matcher: 'resume|startup|clear', command }] };
    const dynamic = source === 'mixed' ? [native] : source === 'single' ? [common] : [common, native];
    const prepared = await prepare(item, { platform, kinds: ['hook'], capabilities: facts,
      runner: renderer(() => ({ ...empty, components: dynamic })) });
    expect(prepared.expected.unmet).toEqual([]);
    expect(prepared.expected.components).toHaveLength(source === 'single' ? 1 : 2);
    if (source === 'mixed') expect(prepared.expected.sources['hook:public-start']).toBe('static');
    const input: ProjectionInput = {
      binding: { id: 'binding', platform, plugin: { sourceId: 'test', sourceIdentity: `sha256:${'a'.repeat(64)}`,
        pluginId: item.pluginId!, version: item.manifest.version }, scope: { kind: 'user' },
        route: platform === 'codex' ? 'codex-marketplace' : 'claude-marketplace', consumers: [],
        physicalKey: 'fixture-placement', activationKey: 'fixture-activation', renderUnitIds: ['unit'] },
      renderUnit: { id: 'unit', physicalKey: 'fixture-placement', renderScope: { kind: 'user' }, output: 'package', kinds: ['hook'], consumers: [] },
      capabilities: facts, components: prepared.expected.components, resources: prepared.resources, policy: { platform, permissions: [] },
    };
    const result = await projectPlatform({ cwd: item.rootDir, stagingRoot: path.join(item.rootDir, 'stage'),
      env: { HOME: path.join(item.rootDir, 'home'), AW_HOME: path.join(item.rootDir, 'aw'), CODEX_HOME: path.join(item.rootDir, 'codex') } }, input);
    const hooks = (await fs.readJson(path.join(result.bundle!.stagingRoot, 'hooks/hooks.json'))).hooks.SessionStart as Array<{
      matcher: string; hooks: Array<{ type: string; command: string }>;
    }>;
    const expected = source === 'single' ? ['startup|resume|clear'] : ['startup|resume|clear', '*'];
    expect(hooks.map((hook) => hook.matcher).sort()).toEqual(expected.sort());
    expect(hooks.every((hook) => hook.hooks.length === 1 && hook.hooks[0]!.command === command)).toBe(true);
    const commonHandler = hooks.find((hook) => hook.matcher !== '*')!;
    expect(commonHandler.matcher.split('|')).not.toContain('compact');
    expect(commonHandler.matcher.split('|')).not.toContain('fork');
  });

  it.each([
    ['codex', 'dynamic'], ['claude', 'dynamic'], ['codex', 'mixed'], ['claude', 'mixed'],
  ] as const)('rejects equivalent %s SessionStart handlers from a %s complete set before projection', async (platform, source) => {
    const item = await plugin();
    const command = 'echo aw-session';
    const common: PluginComponent = { id: 'public-start', name: 'public-start', kind: 'hook',
      content: { dialect: 'common', event: 'session_start', feedback: 'notify', command } };
    const native: PluginComponent = { id: 'native-start', name: 'native-start', kind: 'hook',
      content: { dialect: 'native', event: 'SessionStart', feedback: 'notify', matcher: 'startup|resume|clear', command } };
    const facts = getAuthoringPlatformCapabilities(platform, 'user');
    if (source === 'mixed') item.manifest.extensions = { hooks: [{ id: 'public-start', event: 'session_start', feedback: 'notify', command }] };
    await expect(prepare(item, { platform, kinds: ['hook'], capabilities: facts,
      runner: renderer(() => ({ ...empty, components: source === 'mixed' ? [native] : [common, native] })) }))
      .rejects.toThrow(`duplicate ${platform} hook handler for SessionStart`);
  });

  it('freezes an exact declared runtime import as a command resource and rejects undeclared metadata', async () => {
    const item = await plugin();
    const relative = '.agents-plugin/runtime-imports/helper.mjs';
    const location = path.join(item.rootDir, relative);
    await fs.outputFile(location, 'console.log("verified-runtime-import");\n');
    item.manifest.artifacts!.runtimeImports = [{ name: 'helper.mjs', plugin: 'provider', export: 'helper', resolved: {
      path: `./${relative}`, digest: await calculateFileDigest(location), providerPluginId: 'test/provider',
      providerVersion: '1.0.0', source: './helper.mjs', requiredCapabilities: [], capabilitySetDigest: `sha256:${'0'.repeat(64)}`,
    } }];
    const run = (argument: string) => renderer(() => ({ ...empty, components: [{ id: 'server', name: 'server', kind: 'mcp',
      content: { type: 'stdio', command: process.execPath, args: [argument] } }] }));
    const prepared = await prepare(item, { kinds: ['mcp'], runner: run(`./${relative}`) });
    expect(prepared.resources.bundleFiles.map((file) => file.path)).toEqual([relative]);
    const ctx = { cwd: item.rootDir, stagingRoot: path.join(item.rootDir, 'stage'), env: {
      HOME: path.join(item.rootDir, 'home'), AW_HOME: path.join(item.rootDir, 'aw'), CODEX_HOME: path.join(item.rootDir, 'codex'),
    } };
    const resolution = await resolveDeployments(ctx, { plugin: { sourceId: 'test', sourceIdentity: `sha256:${'a'.repeat(64)}`,
      pluginId: item.pluginId!, version: '1.0.0' }, scope: { kind: 'user' }, operation: 'ensure', recoveryCandidates: [],
      discovery: { platform: 'codex', availability: 'available', diagnostics: [], installations: [{ id: 'controlled', product: 'cli',
        version: '1.0.0', availability: 'available', reasonCodes: [], entry: { kind: 'cli', executable: 'codex', configRoot: ctx.env.CODEX_HOME } }] } });
    const binding = resolution.bindings[0]!;
    await fs.remove(location);
    const projected = await projectPlatform(ctx, { binding, renderUnit: resolution.renderUnits[0]!, capabilities: capabilities(),
      components: prepared.expected.components, resources: prepared.resources, policy: { platform: 'codex', permissions: [] } });
    const packageRoot = (await getDeploymentLayout(ctx, binding)).packageRoot;
    await fs.copy(projected.bundle!.stagingRoot, packageRoot);
    const server = (await fs.readJson(path.join(packageRoot, '.mcp.json'))).mcpServers.server;
    expect((await promisify(execFile)(server.command, server.args, { cwd: item.rootDir })).stdout.trim()).toBe('verified-runtime-import');
    await fs.outputFile(location, 'console.log("verified-runtime-import");\n');
    await fs.outputFile(path.join(item.rootDir, '.agents-plugin/runtime-imports/unlisted.mjs'), 'export {};\n');
    await expect(prepare(item, { kinds: ['mcp'], runner: run('./.agents-plugin/runtime-imports/unlisted.mjs') })).rejects.toThrow('outside declared inputs');
    item.manifest.artifacts!.runtimeImports![0]!.resolved = { ...item.manifest.artifacts!.runtimeImports![0]!.resolved!,
      path: './.agents-plugin/plugin.json', digest: await calculateFileDigest(item.manifestPath) };
    await expect(prepare(item, { kinds: ['mcp'], runner: run('./.agents-plugin/plugin.json') })).rejects.toThrow('componentResourceReserved');
  });

  it('rejects undeclared, traversing and linked sources and renderer reserved paths', async () => {
    const item = await plugin();
    item.manifest.artifacts!.sourceDirs = ['./resources'];
    await fs.outputFile(path.join(item.rootDir, 'resources/SKILL.md'), '---\nname: task\ndescription: Task\n---\nTask\n');
    await fs.outputFile(path.join(item.rootDir, 'outside.md'), 'outside');
    for (const source of [
      { kind: 'bundle', path: 'outside.md' }, { kind: 'bundle', path: 'resources/../outside.md' },
      { kind: 'runtime-import', name: 'unknown', path: 'file.mjs' },
    ]) {
      await expect(prepare(item, { kinds: ['skill'], runner: renderer(() => ({ ...empty, components: [skill('task', { 'SKILL.md': { source } })] })) })).rejects.toThrow();
    }
    await expect(prepare(item, { kinds: ['skill'], runner: renderer(() => ({ ...empty, components: [skill('task', {
      'scripts/aw-runtime-config.mjs': { text: 'export const fake = true;' },
    })] })) })).rejects.toThrow(/reserved/iu);
    if (process.platform !== 'win32') {
      await fs.symlink(path.join(item.rootDir, 'outside.md'), path.join(item.rootDir, 'resources/linked.md'));
      await expect(prepare(item, { kinds: ['skill'], runner: renderer(() => empty) })).rejects.toThrow(/links/iu);
    }
  });

  it.runIf(process.platform !== 'win32')('preserves executable and plain UTF-8 modes from static normalization through projection', async () => {
    const item = await plugin();
    delete item.manifest.artifacts;
    delete item.manifest.scripts;
    item.manifest.skills = './skills';
    const root = path.join(item.rootDir, 'skills/task');
    await fs.outputFile(path.join(root, 'SKILL.md'), '---\nname: task\ndescription: Run the task.\n---\nUse the scripts.\n');
    const content = '#!/bin/sh\nprintf "done\\n"\n';
    for (const [file, mode] of [['executable.sh', 0o755], ['plain.sh', 0o644]] as const) {
      const location = path.join(root, 'scripts', file);
      await fs.outputFile(location, content);
      await fs.chmod(location, mode);
    }
    const facts = capabilities();
    const prepared = await prepare(item, { kinds: ['skill'], capabilities: facts });
    await fs.remove(path.join(root, 'scripts'));
    const input: ProjectionInput = {
      binding: { id: 'binding', platform: 'codex', plugin: { sourceId: 'test', sourceIdentity: `sha256:${'a'.repeat(64)}`,
        pluginId: 'test/dynamic-test', version: item.manifest.version }, scope: { kind: 'user' }, route: 'codex-marketplace',
        consumers: [], physicalKey: 'fixture-placement', activationKey: 'fixture-activation', renderUnitIds: ['unit'] },
      renderUnit: { id: 'unit', physicalKey: 'fixture-placement', renderScope: { kind: 'user' }, output: 'package', kinds: ['skill'], consumers: [] },
      capabilities: facts, components: prepared.expected.components, policy: { platform: 'codex', permissions: [] }, resources: prepared.resources,
    };
    const projected = await projectPlatform({ cwd: item.rootDir, stagingRoot: path.join(item.rootDir, 'stage'),
      env: { AW_HOME: path.join(item.rootDir, 'aw'), CODEX_HOME: path.join(item.rootDir, 'codex') } }, input);
    for (const [file, mode] of [['executable.sh', 0o755], ['plain.sh', 0o644]] as const) {
      const location = path.join(projected.bundle!.stagingRoot, 'skills/task/scripts', file);
      expect(await fs.readFile(location, 'utf8')).toBe(content);
      expect((await fs.stat(location)).mode & 0o777).toBe(mode);
    }
  });

  it('excludes only a verified static requirements receipt from sensitive text scanning', async () => {
    const item = await plugin();
    item.manifest.name = 'private-token-value';
    item.manifest.skills = './skills';
    delete item.manifest.artifacts;
    delete item.manifest.scripts;
    await fs.writeJson(item.manifestPath, item.manifest);
    const root = path.join(item.rootDir, 'skills/task');
    await fs.outputFile(path.join(root, 'SKILL.md'), '---\nname: task\ndescription: Run the task.\n---\nSafe task.\n');
    const receipt = createAwPluginRequirementsReceipt({ name: item.manifest.name, version: item.manifest.version }, []);
    const receiptPath = path.join(root, 'aw-plugin-requirements.json');
    await fs.outputJson(receiptPath, receipt);
    const result = await prepare(item, { kinds: ['skill'] });
    expect(result.resources.files.find((file) => file.path === 'aw-plugin-requirements.json')?.bytes.toString('utf8')).toContain(item.manifest.name);
    await fs.outputJson(receiptPath, { ...receipt, plugin: { ...receipt.plugin, version: '2.0.0' } });
    await expect(prepare(item, { kinds: ['skill'] })).rejects.toThrow('does not match');
    await fs.outputJson(receiptPath, receipt);
    await fs.outputFile(path.join(root, 'body.md'), 'private-token-value');
    await expect(prepare(item, { kinds: ['skill'] })).rejects.toThrow('componentSensitiveConfigExposed');
  });

  it('creates runtime snapshots from the actual component and actual render scope', async () => {
    const item = await plugin();
    item.manifest.requires = { aw: { capabilities: ['aw.installed-runtime-config.v2'] } };
    const component = { ...skill(), runtimeConfig: { keys: ['count'] } };
    const result = await prepare(item, { kinds: ['skill'], runner: renderer(() => ({ ...empty, components: [component] })) });
    expect(result.runtimeConfigSnapshots.task).toMatchObject({ allowedKeys: ['count'], effectiveValues: { count: 0 },
      installedIdentity: { platform: 'codex', scope: 'user', configScope: 'user', artifactId: 'task', skillKey: 'task' } });
  });
});

describe('shared renderer process boundary', () => {
  it('uses isolated homes, exposes the v2 surface and removes the private context after completion', async () => {
    const item = await plugin(`import fs from 'node:fs';
const context = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
console.log(JSON.stringify({surface: process.env.AW_PLUGIN_SURFACE, home: process.env.HOME, awHome: process.env.AW_HOME, contextPath: process.env.AW_PLUGIN_CONTEXT, schemaVersion: context.schemaVersion}));`);
    const result = await runPreparedArtifactRenderer({ plugin: item, context: { schemaVersion: 3, surface: 'agent-plugin', platform: 'codex', scope: 'user' },
      sensitiveValues: [], cwd: item.rootDir, commandEnv: { PATH: process.env.PATH, HOME: '/host-home', AW_HOME: '/host-aw-home' } });
    const output = result.value as { surface: string; home: string; awHome: string; contextPath: string; schemaVersion: number };
    expect(output).toMatchObject({ surface: 'agent-plugin', schemaVersion: 3 });
    expect(output.home).not.toBe('/host-home'); expect(output.awHome).not.toBe('/host-aw-home');
    expect(await fs.pathExists(output.contextPath)).toBe(false);
  });

  it('shares child results only within equal effective requests and retries failed renders', async () => {
    const item = await plugin(`import fs from 'node:fs';
fs.appendFileSync('calls', 'call\\n');
if (fs.existsSync('fail')) process.exit(9);
console.log(JSON.stringify({ path: process.env.PATH, event: process.env.AW_PLUGIN_EVENT }));
`);
    const preparedResults = new Map();
    const context = { surface: 'agent-plugin', scope: 'user' };
    const options = { plugin: item, context, cwd: item.rootDir, sensitiveValues: [], preparedResults };
    const calls = async () => (await fs.readFile(path.join(item.rootDir, 'calls'), 'utf8')).trim().split('\n').length;
    const flag = path.join(item.rootDir, 'fail');
    await fs.writeFile(flag, '');
    const failed = await Promise.allSettled([runPreparedArtifactRenderer(options), runPreparedArtifactRenderer(options)]);
    expect(failed.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(await calls()).toBe(1);
    await fs.remove(flag);
    await runPreparedArtifactRenderer(options);
    await runPreparedArtifactRenderer(options);
    expect(await calls()).toBe(2);

    const changedPath = item.rootDir + path.delimiter + (process.env.PATH ?? '');
    const different = await runPreparedArtifactRenderer({ ...options, commandEnv: { ...process.env, PATH: changedPath } });
    expect(different.value).toEqual({ path: changedPath, event: 'materialize' });
    expect(await calls()).toBe(3);
    const refresh = await runPreparedArtifactRenderer({ ...options, event: 'refresh' });
    expect(refresh.value).toMatchObject({ event: 'refresh' });
    expect(await calls()).toBe(4);

    // A separate cancellation lifetime is not allowed to rely on another child's result.
    const controller = new AbortController();
    await runPreparedArtifactRenderer({ ...options, signal: controller.signal });
    expect(await calls()).toBe(5);
    controller.abort(new DOMException('cancelled', 'AbortError'));
    await expect(runPreparedArtifactRenderer({ ...options, signal: controller.signal })).rejects.toBe(controller.signal.reason);
    expect(await calls()).toBe(5);
  });

  it('hands off only a completed Review result, not its child or cancellation lifetime', async () => {
    const item = await plugin();
    const preparedResults: PreparedArtifactRenderResults = new Map();
    const review = new AbortController();
    const execution = new AbortController();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const runner: PluginProcessRunner = {
      run: async () => {
        const call = ++calls;
        if (call === 2) { started.resolve(); await release.promise; }
        return { exitCode: 0, signal: null, stdout: JSON.stringify({ call }), stderr: '', timedOut: false };
      },
    };
    const base = { plugin: item, context: { surface: 'agent-plugin', scope: 'user' },
      cwd: item.rootDir, sensitiveValues: [], runner };
    const different = { ...base, context: { ...base.context, otherInput: true } };
    await runPreparedArtifactRenderer({ ...base, preparedResults, signal: review.signal });
    const pending = runPreparedArtifactRenderer({ ...different, preparedResults, signal: review.signal })
      .catch((error: unknown) => error);
    try {
      await started.promise;
      const locked = handoffReviewedArtifactRenderResults(preparedResults, execution.signal);
      expect(locked.size).toBe(1);
      review.abort(new DOMException('Review finished', 'AbortError'));
      expect((await runPreparedArtifactRenderer({ ...base, preparedResults: locked, signal: execution.signal })).value)
        .toEqual({ call: 1 });
      // The old unresolved child belongs to the preview. This is a new request.
      expect((await runPreparedArtifactRenderer({ ...different, preparedResults: locked, signal: execution.signal })).value)
        .toEqual({ call: 3 });
      expect(calls).toBe(3);
      execution.abort(new DOMException('Execution cancelled', 'AbortError'));
      await expect(runPreparedArtifactRenderer({ ...base, preparedResults: locked, signal: execution.signal }))
        .rejects.toBe(execution.signal.reason);
    } finally {
      release.resolve();
      await pending;
    }
    expect(await pending).toBe(review.signal.reason);
  });

  it('caches distinct signal entries on the same key without permanent cache bypass', async () => {
    const item = await plugin();
    const preparedResults: PreparedArtifactRenderResults = new Map();
    const context = { surface: 'agent-plugin', scope: 'user' };
    let invocations = 0;
    const s2Started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const gate34 = Promise.withResolvers<void>();
    const s1 = new AbortController().signal;
    const s2 = new AbortController().signal;
    const runner: PluginProcessRunner = {
      run: async (_invocation, runOptions) => {
        invocations += 1;
        if (runOptions.signal === s2) {
          s2Started.resolve();
          await gate.promise;
        }
        return { exitCode: 0, signal: null, stdout: JSON.stringify({ tag: invocations }), stderr: '', timedOut: false };
      },
    };
    const base = { plugin: item, context, cwd: item.rootDir, sensitiveValues: [], runner, preparedResults };

    let pendingS2: ReturnType<typeof runPreparedArtifactRenderer> | undefined;
    let concurrentS2: ReturnType<typeof runPreparedArtifactRenderer> | undefined;
    let concurrentGroup: Promise<unknown> | undefined;
    try {
      // Sequential S1 then S2 must retain independent cache entries instead of bypassing S2 forever.
      const firstS1 = await runPreparedArtifactRenderer({ ...base, signal: s1 });
      expect(invocations).toBe(1);
      pendingS2 = runPreparedArtifactRenderer({ ...base, signal: s2 });
      concurrentS2 = runPreparedArtifactRenderer({ ...base, signal: s2 });
      await s2Started.promise;
      expect(invocations).toBe(2);
      expect(preparedResults.size).toBe(1);
      expect([...preparedResults.values()][0]).toHaveLength(2);
      gate.resolve();
      const [resS2a, resS2b] = await Promise.all([pendingS2, concurrentS2]);
      expect(resS2a.value).toEqual(resS2b.value);
      expect((await runPreparedArtifactRenderer({ ...base, signal: s2 })).value).toEqual(resS2a.value);
      expect((await runPreparedArtifactRenderer({ ...base, signal: s1 })).value).toEqual(firstS1.value);
      expect(invocations).toBe(2);

      // Concurrent S3 and S4 on the same key must each produce one shared entry.
      const concurrentResults: PreparedArtifactRenderResults = new Map();
      const s3 = new AbortController().signal;
      const s4 = new AbortController().signal;
      let concurrentCalls = 0;
      const concurrentRunner: PluginProcessRunner = {
        run: async () => {
          const id = ++concurrentCalls;
          await gate34.promise;
          return { exitCode: 0, signal: null, stdout: JSON.stringify({ id }), stderr: '', timedOut: false };
        },
      };
      const cBase = { ...base, runner: concurrentRunner, preparedResults: concurrentResults };
      const p3a = runPreparedArtifactRenderer({ ...cBase, signal: s3 });
      const p4a = runPreparedArtifactRenderer({ ...cBase, signal: s4 });
      const p3b = runPreparedArtifactRenderer({ ...cBase, signal: s3 });
      const p4b = runPreparedArtifactRenderer({ ...cBase, signal: s4 });
      concurrentGroup = Promise.allSettled([p3a, p4a, p3b, p4b]);
      gate34.resolve();
      const [r3a, r4a, r3b, r4b] = await Promise.all([p3a, p4a, p3b, p4b]);
      expect(concurrentCalls).toBe(2);
      expect(r3a.value).toEqual(r3b.value);
      expect(r4a.value).toEqual(r4b.value);
      expect([...concurrentResults.values()][0]).toHaveLength(2);
    } finally {
      gate.resolve();
      gate34.resolve();
      await Promise.allSettled([pendingS2, concurrentS2, concurrentGroup].filter(Boolean));
    }
  });

  it('removes only the failing pending signal entry on error and deletes the key only when empty', async () => {
    const item = await plugin();
    const preparedResults: PreparedArtifactRenderResults = new Map();
    const context = { surface: 'agent-plugin', scope: 'user' };
    const s1 = new AbortController().signal;
    const s2 = new AbortController().signal;
    const s2Started = Promise.withResolvers<void>();
    const releaseS2 = Promise.withResolvers<void>();
    let s1Attempts = 0;
    let s2Attempts = 0;
    let shouldFailS2 = false;
    const runner: PluginProcessRunner = {
      run: async (_invocation, runOptions) => {
        if (runOptions.signal === s1) {
          s1Attempts += 1;
          if (s1Attempts === 1) {
            return { exitCode: 9, signal: null, stdout: '', stderr: 's1 failed', timedOut: false };
          }
          return { exitCode: 0, signal: null, stdout: JSON.stringify({ ok: 's1-retried' }), stderr: '', timedOut: false };
        }
        s2Attempts += 1;
        s2Started.resolve();
        await releaseS2.promise;
        if (shouldFailS2) {
          return { exitCode: 8, signal: null, stdout: '', stderr: 's2 failed', timedOut: false };
        }
        return { exitCode: 0, signal: null, stdout: JSON.stringify({ ok: 's2-completed' }), stderr: '', timedOut: false };
      },
    };
    const base = { plugin: item, context, cwd: item.rootDir, sensitiveValues: [], runner, preparedResults };

    const p1 = runPreparedArtifactRenderer({ ...base, signal: s1 });
    const p2 = runPreparedArtifactRenderer({ ...base, signal: s2 });
    await s2Started.promise;
    await expect(p1).rejects.toThrow('exit code 9');
    expect(preparedResults.size).toBe(1);
    const [remainingKey] = [...preparedResults.keys()];
    expect(preparedResults.get(remainingKey!)).toHaveLength(1);
    expect(preparedResults.get(remainingKey!)![0]!.signal).toBe(s2);

    // A concurrent S2 caller must still attach to the surviving S2 pending entry.
    const p2Joined = runPreparedArtifactRenderer({ ...base, signal: s2 });
    expect(s2Attempts).toBe(1);
    releaseS2.resolve();
    const [r2a, r2b] = await Promise.all([p2, p2Joined]);
    expect(r2a.value).toEqual({ ok: 's2-completed' });
    expect(r2b.value).toEqual({ ok: 's2-completed' });
    expect(s2Attempts).toBe(1);

    // Retrying S1 runs fresh because only S1's failed entry was removed.
    expect((await runPreparedArtifactRenderer({ ...base, signal: s1 })).value).toEqual({ ok: 's1-retried' });
    expect(s1Attempts).toBe(2);

    // When the last remaining entry for a key fails, the key itself is deleted.
    const cleanMap: PreparedArtifactRenderResults = new Map();
    shouldFailS2 = true;
    await expect(runPreparedArtifactRenderer({ ...base, preparedResults: cleanMap, signal: s2 })).rejects.toThrow('exit code 8');
    expect(cleanMap.size).toBe(0);
  });

  it.each([
    { exitCode: 2, signal: null, stdout: '{}', stderr: 'private-token-value', timedOut: false },
    { exitCode: null, signal: null, stdout: '{}', stderr: '', timedOut: true },
    { exitCode: 0, signal: null, stdout: 'not JSON private-token-value', stderr: '', timedOut: false },
    { exitCode: 0, signal: null, stdout: JSON.stringify({ leaked: 'private-token-value' }), stderr: '', timedOut: false },
    { exitCode: 0, signal: null, stdout: '{}', stderr: '', timedOut: false, stdoutTruncated: true },
  ])('rejects process or output failures without returning an empty collection', async (failure) => {
    const item = await plugin();
    let contextPath = '';
    const running = runPreparedArtifactRenderer({ plugin: item, context: { surface: 'agent-plugin', scope: 'user' }, cwd: item.rootDir,
      sensitiveValues: ['private-token-value'], runner: { run: async (invocation, options) => {
        contextPath = invocation.env.AW_PLUGIN_CONTEXT!;
        expect(options.maxStdoutBytes).toBe(ARTIFACT_RENDERER_MAX_STDOUT_BYTES);
        return failure;
      } } });
    await expect(running).rejects.toThrow();
    await running.catch((error: Error) => expect(error.message).not.toContain('private-token-value'));
    expect(await fs.pathExists(contextPath)).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('terminates inherited-pipe descendants before an abort completes', async () => {
    const item = await plugin(`import {spawn} from 'node:child_process'; import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setTimeout(()=>process.exit(124),30000);setInterval(()=>{},1000)'], {stdio:['ignore','inherit','inherit'],detached:true});
fs.writeFileSync('child.pid', String(child.pid)); setTimeout(()=>process.exit(124),30000);setInterval(()=>{},1000);`);
    const controller = new AbortController();
    const reason = new DOMException('cancelled', 'AbortError');
    const options = { plugin: item, context: { surface: 'agent-plugin', scope: 'user' }, cwd: item.rootDir,
      sensitiveValues: [], signal: controller.signal, preparedResults: new Map() };
    const running = Promise.allSettled([runPreparedArtifactRenderer(options), runPreparedArtifactRenderer(options)]);
    const pidFile = path.join(item.rootDir, 'child.pid');
    for (let attempt = 0; attempt < 150 && !await fs.pathExists(pidFile); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await fs.pathExists(pidFile)).toBe(true);
    const pid = Number(await fs.readFile(pidFile, 'utf8'));
    controller.abort(reason);
    try {
      await expect(running).resolves.toEqual([{ status: 'rejected', reason }, { status: 'rejected', reason }]);
      let runningChild = true;
      try { process.kill(pid, 0); } catch { runningChild = false; }
      expect(runningChild).toBe(false);
    } finally { try { process.kill(pid, 'SIGKILL'); } catch { /* already reaped */ } }
  });
});
