import path from 'node:path';
import os from 'node:os';
import fs from 'fs-extra';
import { parse as parseJsonc } from 'jsonc-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { preparePlatformLifecycle, executePlatformLifecycle } from '../../src/platforms/lifecycle.js';
import type { DeploymentBinding, DeploymentObservation, LifecyclePrepareInput, MutationContext, MutationOutcome, PreparedDeployment } from '../../src/platforms/contracts.js';
import type { PlatformDriverState } from '../../src/platforms/lifecycle.js';
import { NativeCliError, type NativeCliInvocation } from '../../src/utils/native-cli.js';
import { createSkillOwnerMarkerContent, SKILL_OWNER_MARKER, writeOwnedTextFile } from '../../src/utils/ownership.js';
import { deploymentPackageComponent, inspectDeployment, inspectStaticSupplements } from '../../src/platforms/inspection.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import { getDeploymentLayout } from '../../src/platforms/layout.js';
import { createNativeLifecycleServices } from '../../src/platforms/lifecycle-native-services.js';
import { nativeInstallResources } from '../../src/commands/rebuild-platform-integration.js';
import { readCodexConfigFile, upsertCodexMarketplaceFile } from '../../src/utils/codex-config.js';
import type { OwnedComponent } from '../../src/utils/ownership.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const root = path.resolve('/tmp/aw-platform-lifecycle-fixture');
const confirmed: MutationOutcome = { changed: true, mutation: 'confirmed' };
function fixture(route: DeploymentBinding['route'] = 'antigravity-cli'): LifecyclePrepareInput {
  const platform = route === 'generic-skills' ? 'generic' : route === 'pi-package' ? 'pi'
    : route === 'codex-marketplace' ? 'codex' : route === 'claude-marketplace' ? 'claude' : route === 'copilot-marketplace' ? 'copilot'
      : route.startsWith('grok-') ? 'grok' : 'antigravity';
  const binding: DeploymentBinding = { id: 'binding', plugin: { sourceId: 'test', sourceIdentity: `sha256:${'a'.repeat(64)}`, pluginId: 'test/demo', version: '1.0.0' },
    platform, scope: { kind: 'user' }, route, physicalKey: 'physical', activationKey: 'activation', renderUnitIds: ['package'],
    consumers: [{ id: 'client', product: 'cli', version: '1.3.4', availability: 'available', reasonCodes: [], entry: { kind: 'cli', executable: '/fake/client', configRoot: root } }] };
  const observation: DeploymentObservation = { physicalKey: 'physical', package: 'absent', registration: 'absent', ownership: 'absent', ...(route.startsWith('grok-') ? { grokScopeAuthorization: 'granted' as const } : {}), consumers: [{
    productId: 'client', activationKey: 'activation', activation: 'disabled', load: 'not-observed' }], components: [], nativeIdentity: null,
    prerequisites: { agentConsumers: { observation: 'complete', candidates: [], reasonCodes: [] } }, diagnostics: [] };
  return { operation: 'ensure', binding, observation,
    projections: [{ renderUnitId: 'package', bundle: { stagingRoot: path.join(root, 'staging'), contentDigest: 'bundle' }, supplements: [], components: [{ id: 'skill', nativeName: 'demo', relativeOutputs: ['skills/demo/SKILL.md'] }], diagnostics: [] }],
    expected: { components: [{ id: 'skill', name: 'demo', kind: 'skill', content: { files: { 'SKILL.md': { text: 'body' } } } }], omitted: [], unmet: [], sources: { skill: 'static' } },
    evidence: { fingerprint: 'frozen', layout: { packageRoot: path.join(root, 'demo'), activationPath: path.join(root, 'settings.json'), supplementRoot: path.join(root, 'rules'), marketplaceName: null, marketplaceRoot: null },
      ownership: [{ state: 'absent', component: { kind: 'owned-directory', path: path.join(root, 'demo'), allowedRoot: root,
        identity: { owner: 'agent-workflows', plugin: 'demo', sourceId: 'test', pluginId: 'test/demo', artifactKey: 'demo', platform, scope: 'user' } } }],
      sharedReferences: 'none', nativeIdentity: { route, packageId: 'demo', sourceLocation: path.join(root, 'demo') }, contentMatches: false } };
}
function prepared(input: LifecyclePrepareInput): PreparedDeployment<PlatformDriverState> {
  const result = preparePlatformLifecycle(input);
  if (result.status !== 'ready') throw new Error(JSON.stringify(result.diagnostics));
  return result.prepared;
}
function hiddenPiProject(existing = false): LifecyclePrepareInput {
  const input = fixture('pi-package');
  const projectRoot = getCurrentSourceTestIsolation().layout.fixtureCwd;
  input.binding.scope = { kind: 'project', projectRoot };
  input.binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/pi', configRoot: path.join(projectRoot, 'agent') };
  input.evidence.ownership[0]!.component.identity.scope = 'project';
  input.evidence.ownership[0]!.state = existing ? 'present' : 'absent';
  input.evidence.contentMatches = existing;
  input.observation = { ...input.observation, package: existing ? 'present' : 'absent', ownership: existing ? 'aw' : 'absent',
    registration: 'unknown', hostProjectTrust: 'required', configuration: { scope: 'project', activation: 'absent', reasonCodes: [] },
    consumers: input.observation.consumers.map((consumer) => ({ ...consumer, activation: 'unknown' })),
    diagnostics: [{ code: 'piProjectRegistrationNotVisible', severity: 'warning', message: 'Project scope not visible.' }] };
  return input;
}
function grokRefreshFixture(): LifecyclePrepareInput {
  const input = fixture('grok-cli');
  input.binding.consumers[0]!.version = '1.0.77';
  input.evidence.nativeIdentity!.registrationId = 'local-123';
  input.observation = { ...input.observation, package: 'present', registration: 'present', ownership: 'aw',
    nativeIdentity: { ...input.evidence.nativeIdentity! }, components: [{ id: 'skill', presence: 'present', reasonCodes: [] }] };
  input.evidence.ownership[0]!.state = 'present';
  return input;
}
function currentNativeObservation(input: LifecyclePrepareInput): DeploymentObservation {
  return { ...input.observation, package: 'present', registration: 'present', ownership: 'aw', nativePackageContentDigest: 'bundle',
    nativeIdentity: input.evidence.nativeIdentity ?? input.observation.nativeIdentity,
    components: [{ id: 'skill', presence: 'present', reasonCodes: [] }],
    consumers: input.observation.consumers.map((consumer) => ({ ...consumer, activation: 'enabled' })) };
}
function supplementOnlyFixture(): LifecyclePrepareInput {
  const input = fixture('codex-marketplace');
  const agentsRoot = path.join(root, 'agents');
  input.binding.renderUnitIds = ['package', 'roles'];
  input.binding.consumers = [];
  input.observation.consumers = [];
  input.evidence.nativeIdentity = null;
  input.evidence.retainPackage = false;
  input.evidence.layout.supplementRoot = agentsRoot;
  input.evidence.renderUnits = [{ id: 'roles', physicalKey: 'roles-physical', renderScope: { kind: 'user' }, output: 'supplement', kinds: ['agent'], consumers: [] }];
  input.expected = { components: [{ id: 'role-a', name: 'a', kind: 'agent', content: { description: 'A', prompt: 'A body' } }],
    omitted: [], unmet: [], sources: { 'role-a': 'static', 'role-b': 'static' } };
  input.projections = [{ renderUnitId: 'roles', bundle: null, components: [{ id: 'role-a', nativeName: 'a', relativeOutputs: [] }], diagnostics: [],
    supplements: [{ id: 'role-a', kind: 'owned-file', componentIds: ['role-a'], destination: path.join(agentsRoot, 'a.toml'),
      stagingPath: path.join(root, 'a-staging'), contentDigest: 'a-body' }] }];
  for (const name of ['a', 'b'] as const) input.evidence.ownership.push({ state: name === 'a' ? 'absent' : 'present', physicalKey: 'roles-physical',
    component: { kind: 'owned-text-file', path: path.join(agentsRoot, `${name}.toml`), allowedRoot: agentsRoot,
      identity: { ...input.evidence.ownership[0]!.component.identity, artifactKey: `${name}.toml` } } });
  return input;
}
function context(after: DeploymentObservation): MutationContext {
  return { cwd: root, env: getCurrentSourceTestIsolation().env, runner: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })), inspect: vi.fn(async () => after),
    services: { verifyEvidence: vi.fn(async () => true), publishPackage: vi.fn(async () => confirmed), writeContribution: vi.fn(async () => confirmed),
      trustProject: vi.fn(async () => confirmed), removeOwned: vi.fn(async () => confirmed),
      setActivation: vi.fn(async () => confirmed), registerMarketplace: vi.fn(async () => confirmed) } };
}

describe('native platform lifecycle', () => {
  // Test Value Gate: other product observations remain visible but cannot turn
  // an already complete selected path into an unnecessary native activation.
  it.each(['unknown', 'observed'] as const)('keeps a complete Grok path unchanged with another CLI load=%s', async (load) => {
    const input = grokRefreshFixture();
    input.evidence.contentMatches = true;
    input.observation.nativePackageContentDigest = 'bundle';
    input.observation.consumers[0]!.activation = 'enabled';
    input.binding.consumers.push({ ...input.binding.consumers[0]!, id: 'other-cli' });
    input.observation.consumers.push({ ...input.observation.consumers[0]!, productId: 'other-cli', activation: 'unknown', load });
    const plan = prepared(input);
    expect(plan.plan.effects).toEqual([]);
    const ctx = context(input.observation);
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(ctx.runner).not.toHaveBeenCalled();
    expect(receipt.unmet).toEqual([]);
    expect(receipt.diagnostics.some((diagnostic) => diagnostic.code === 'nativeTrustRequired')).toBe(false);
    expect(receipt.after.consumers[1]).toMatchObject({ productId: 'other-cli', activation: 'unknown', load });
  });

  // Test Value Gate: refresh authority belongs to the exact frozen CLI path;
  // another CLI's unknown state is neither permission nor a shared conflict.
  it.each([true, false])('refreshes Grok through the frozen CLI path regardless of folder trust (selected trusted=%s)', async (trusted) => {
    const input = grokRefreshFixture();
    input.observation.grokScopeAuthorization = trusted ? 'granted' : 'denied';
    input.binding.consumers.push({ ...input.binding.consumers[0]!, id: 'other-cli' });
    input.observation.consumers.push({ ...input.observation.consumers[0]!, productId: 'other-cli', activation: 'unknown' });
    const after = currentNativeObservation(input);
    after.consumers[1]!.activation = 'unknown';
    const ctx = context(after);
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(receipt.effects.every((effect) => effect.status === 'applied')).toBe(true);
    expect(receipt.unmet).toEqual([]);
    expect(vi.mocked(ctx.runner!).mock.calls.map(([call]) => call.args)).toContainEqual(['plugin', 'install', path.join(root, 'demo'), '--trust']);
  });

  // Test Value Gate: an unqualified App entry cannot replace the selected CLI
  // management path; execution keeps the exact entry frozen during preparation.
  it('uses the frozen CLI path when a shared App entry comes first', async () => {
    const input = fixture('codex-marketplace');
    input.binding.consumers[0]!.version = '0.169.0';
    input.binding.consumers.unshift({ ...input.binding.consumers[0]!, id: 'app', product: 'app',
      entry: { kind: 'cli', executable: '/fake/app', configRoot: root } });
    const plan = prepared(input);
    input.binding.consumers[1]!.entry = { kind: 'cli', executable: '/changed-after-review', configRoot: root };
    const ctx = context(currentNativeObservation(input));
    await executePlatformLifecycle(ctx, plan);
    expect(ctx.runner).toHaveBeenCalled();
    expect(vi.mocked(ctx.runner!).mock.calls.every(([invocation]) => invocation.command === '/fake/client')).toBe(true);
  });

  it('installs frozen bytes and uses the native local source without an invented scope flag', async () => {
    const input = fixture();
    const plan = prepared(input);
    input.projections[0]!.bundle!.stagingRoot = '/changed-after-review';
    const ctx = context(currentNativeObservation(input));
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(ctx.services.publishPackage).toHaveBeenCalledWith(plan.plan.binding, { stagingRoot: path.join(root, 'staging'), contentDigest: 'bundle' }, path.join(root, 'demo'), plan.driverState.packageComponent);
    expect(vi.mocked(ctx.runner!).mock.calls.map(([call]) => call.args)).toEqual([
      ['plugin', 'install', path.join(root, 'demo')], ['plugin', 'enable', 'demo'],
    ]);
    expect(receipt.effects.every((effect) => effect.status === 'applied')).toBe(true);
  });

  // Test Value Gate: ordinary ensure must repair an old actual copy even when
  // the AW source already matches. Fixed Antigravity install refreshes in place.
  it('refreshes a stale Antigravity copy without uninstalling the package', async () => {
    const input = fixture();
    input.observation = { ...currentNativeObservation(input), nativePackageContentDigest: 'previous-bundle' };
    input.evidence.ownership[0]!.state = 'present';
    input.evidence.contentMatches = true;
    const plan = prepared(input);
    expect(plan.plan.effects.map((effect) => effect.kind)).toEqual(['refresh', 'activate']);
    const ctx = context(currentNativeObservation(input));
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(vi.mocked(ctx.runner!).mock.calls.map(([call]) => call.args)).toEqual([
      ['plugin', 'install', path.join(root, 'demo')], ['plugin', 'enable', 'demo'],
    ]);
    expect(receipt.effects.every((effect) => effect.status === 'applied')).toBe(true);
    expect(ctx.services.publishPackage).not.toHaveBeenCalled();
  });

  it.each(['foreign', 'shared', 'unknown'] as const)('keeps %s Antigravity copies outside replacement', async (ownership) => {
    const input = fixture();
    input.observation = { ...currentNativeObservation(input), ownership };
    input.evidence.contentMatches = true;
    expect(preparePlatformLifecycle(input).status).toBe('blocked');
  });

  // Test Value Gate: changes after publication cannot authorize a native refresh
  // or final uninstall against a foreign copy, even if initial evidence passed.
  it.each(['ensure', 'remove'] as const)('rechecks Antigravity native ownership before %s', async (operation) => {
    const input = fixture();
    input.operation = operation;
    input.observation = { ...currentNativeObservation(input), nativePackageContentDigest: 'previous-bundle' };
    input.evidence.contentMatches = true;
    input.evidence.ownership[0]!.state = 'present';
    const ctx = context({ ...currentNativeObservation(input), ownership: 'foreign' });
    await executePlatformLifecycle(ctx, prepared(input));
    expect(vi.mocked(ctx.runner!).mock.calls.filter(([call]) => ['install', 'uninstall'].includes(call.args[1]!))).toEqual([]);
    expect(ctx.services.removeOwned).not.toHaveBeenCalled();
  });

  it.each(['old-copy', 'unconfirmed'] as const)('does not activate Antigravity after a successful native command with %s bytes', async (state) => {
    const input = fixture();
    const after = { ...currentNativeObservation(input), nativePackageContentDigest: state === 'old-copy' ? 'previous-bundle' : undefined };
    const ctx = context(after);
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(vi.mocked(ctx.runner!).mock.calls.map(([call]) => call.args)).toEqual([['plugin', 'install', path.join(root, 'demo')]]);
    expect(receipt.effects.find((effect) => effect.id.includes(':register:'))?.status).toBe('unknown');
    expect(receipt.effects.find((effect) => effect.id.includes(':activate:'))?.status).toBe('skipped');
    expect(ctx.services.removeOwned).not.toHaveBeenCalled();
  });

  it.each([
    ['codex-marketplace', [['plugin', 'add', 'demo@marketplace']]],
    ['claude-marketplace', [['plugin', 'install', 'demo@marketplace', '--scope', 'user'], ['plugin', 'enable', 'demo@marketplace', '--scope', 'user']]],
    ['pi-package', [['install', path.join(root, 'demo')]]],
    ['copilot-marketplace', [['plugin', 'install', 'demo@marketplace']]],
  ] as const)('uses the fixed native lifecycle contract for %s', async (route, argv) => {
    const input = fixture(route);
    if (route.endsWith('-marketplace')) input.evidence.nativeIdentity!.registrationId = 'demo@marketplace';
    const ctx = context(input.observation);
    await executePlatformLifecycle(ctx, prepared(input));
    expect(vi.mocked(ctx.runner!).mock.calls.map(([call]) => call.args)).toEqual(argv);
  });

  // Test Value Gate: the real Claude installer enables the selected scope and
  // rejects a repeated enable with exit 1. Reconcile its fresh owned state.
  it.each(['user', 'project'] as const)('accepts Claude installation already enabled at %s scope', async (scope) => {
    const input = fixture('claude-marketplace');
    input.binding.scope = scope === 'user' ? { kind: 'user' } : { kind: 'project', projectRoot: root };
    input.evidence.nativeIdentity!.registrationId = 'demo@marketplace';
    const ctx = context({ ...input.observation, package: 'present', registration: 'present', ownership: 'aw',
      nativeIdentity: input.evidence.nativeIdentity,
      consumers: input.observation.consumers.map((consumer) => ({ ...consumer, activation: 'enabled' })) });
    vi.mocked(ctx.runner!).mockImplementation(async (call) => ({ exitCode: call.args[1] === 'enable' ? 1 : 0,
      stdout: '', stderr: 'already enabled' }));
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(vi.mocked(ctx.runner!).mock.calls.map(([call]) => call.args)).toEqual([
      ['plugin', 'install', 'demo@marketplace', '--scope', scope === 'user' ? 'user' : 'local'],
    ]);
    expect(receipt.effects.map((effect) => effect.status)).toEqual(['applied', 'applied', 'unchanged']);
  });

  it('does not turn an unmet empty set or a foreign package into a deletion', () => {
    const input = fixture();
    input.expected.components = [];
    input.expected.unmet = [{ id: 'missing', componentId: 'skill', kind: 'skill', requiredFeatures: [{ feature: 'instruction.coverage', values: ['plugin-agents'] }], reasonCode: 'unsupported' }];
    expect(preparePlatformLifecycle(input).status).toBe('blocked');
    input.expected.components = fixture().expected.components;
    input.observation.ownership = 'foreign';
    expect(preparePlatformLifecycle(input).status).toBe('blocked');
  });

  it.each(['static', 'legacy-renderer', 'complete-renderer'] as const)('withdraws an unsafe role only with its full declaration (%s)', async (source) => {
    const input = supplementOnlyFixture();
    input.expected.unmet = [{ id: 'role-b', name: 'b', kind: 'agent', reasonCode: 'interface-unsupported',
      requiredFeatures: [{ feature: 'agent.tools', values: ['allowlist'] }] }];
    input.expected.sources['role-b'] = source === 'static' ? 'static' : 'dynamic';
    if (source === 'complete-renderer') input.expected.declaredComponentIds = ['role-a', 'role-b'];
    const plan = prepared(input);
    const ctx = context(input.observation);
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(plan.plan.effects[0]).toMatchObject({ kind: 'write-supplement', componentIds: ['role-a'], destination: path.join(root, 'agents/a.toml') });
    expect(ctx.services.writeContribution).toHaveBeenCalledTimes(1);
    expect(ctx.services.removeOwned).toHaveBeenCalledTimes(source === 'legacy-renderer' ? 0 : 1);
    expect(receipt.diagnostics.filter(({ code }) => code === 'previousDeploymentRetained')).toEqual(source === 'legacy-renderer'
      ? [expect.objectContaining({ severity: 'error', detail: { reasonCode: 'previousDeploymentRetained', path: path.join(root, 'agents/b.toml') } })] : []);
    expect(ctx.services.publishPackage).not.toHaveBeenCalled();
    expect(ctx.services.registerMarketplace).not.toHaveBeenCalled();
    expect(ctx.runner).not.toHaveBeenCalled();
    expect(receipt.unmet).toEqual([{ ...input.expected.unmet[0], productIds: [] }]);
  });

  it('keeps supplement-only output when a required dependency is missing', () => {
    const input = supplementOnlyFixture();
    input.expected.components = [];
    input.expected.unmet = [{ id: 'role-b', name: 'b', kind: 'agent', requiredFeatures: [], reasonCode: 'dependency-unmet' }];
    input.projections = [];
    expect(preparePlatformLifecycle(input)).toMatchObject({ status: 'blocked', diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'platformComponentsUnmet' }),
      expect.objectContaining({ code: 'previousDeploymentRetained' })]) });
  });

  it('cleans an intentionally closed supplement-only set without creating or removing a native package', async () => {
    const input = supplementOnlyFixture();
    input.expected.components = [];
    input.expected.omitted = [{ id: 'role-a', kind: 'agent', reason: 'config-disabled' }, { id: 'role-b', kind: 'agent', reason: 'config-disabled' }];
    input.projections = [];
    const plan = prepared(input);
    const ctx = context(input.observation);
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(plan.plan.effects).toMatchObject([{ kind: 'remove-owned', destination: path.join(root, 'agents/b.toml'), physicalKey: 'roles-physical' }]);
    expect(ctx.services.removeOwned).toHaveBeenCalledTimes(1);
    expect(ctx.services.removeOwned).toHaveBeenCalledWith(input.binding, input.evidence.ownership[2]!.component);
    expect(ctx.services.writeContribution).not.toHaveBeenCalled();
    expect(ctx.services.publishPackage).not.toHaveBeenCalled();
    expect(ctx.runner).not.toHaveBeenCalled();
    expect(receipt.unmet).toEqual([]);
    expect(receipt.effects).toMatchObject([{ status: 'applied', mutation: 'confirmed' }]);
  });

  it('requires frozen global User intent before preparing Copilot project activation', () => {
    const input = fixture('copilot-marketplace');
    input.binding.scope = { kind: 'project', projectRoot: path.join(root, 'project') };
    const result = preparePlatformLifecycle(input);
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.diagnostics[0]?.code).toBe('nativeActivationEvidenceUnknown');
    input.evidence.userActivationEnabled = false;
    expect(preparePlatformLifecycle(input).status).toBe('ready');
  });

  // Test Value Gate: Grok's update exits zero with an old copy. The reviewed
  // replacement must preserve persistent data and confirm this attempt's bytes.
  it('replaces an exclusive Grok registration while preserving native plugin data', async () => {
    const input = grokRefreshFixture();
    const plan = prepared(input);
    expect(plan.plan.effects).toMatchObject([{ kind: 'publish-package' }, { kind: 'refresh', destructive: true }, { kind: 'activate' }]);
    const ctx = context(currentNativeObservation(input));
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(vi.mocked(ctx.runner!).mock.calls.map(([call]) => call.args)).toEqual([
      ['plugin', 'uninstall', 'demo', '--confirm', '--keep-data'], ['plugin', 'install', path.join(root, 'demo'), '--trust'], ['plugin', 'enable', 'demo'],
    ]);
    expect(receipt.effects.every((effect) => effect.status === 'applied')).toBe(true);
    expect(receipt.unmet).toEqual([]);
  });

  // Confirmed Grok global registration installs directly with --trust.
  it('installs a new Grok user plugin directly with --trust after confirmation', async () => {
    const input = fixture('grok-cli');
    input.binding.consumers[0]!.version = '1.0.77';
    const after = currentNativeObservation(input);
    const ctx = context(after);
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(ctx.services.publishPackage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ctx.runner!).mock.calls.map(([call]) => call.args)).toContainEqual(['plugin', 'install', path.join(root, 'demo'), '--trust']);
    expect(receipt.effects.every((effect) => effect.status === 'applied')).toBe(true);
    expect(receipt.after.grokScopeAuthorization).toBe('granted');
  });

  it('retries a stale Grok copy when the AW source already has the current bytes', async () => {
    const input = grokRefreshFixture();
    input.evidence.contentMatches = true;
    input.observation.components[0] = { id: 'skill', presence: 'unknown', reasonCodes: ['nativePackageContentDrift'] };
    const plan = prepared(input);
    expect(plan.plan.effects.map((effect) => effect.kind)).toEqual(['refresh', 'activate']);
    const ctx = context(currentNativeObservation(input));
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(ctx.services.publishPackage).not.toHaveBeenCalled();
    expect(ctx.services.removeOwned).not.toHaveBeenCalled();
    expect(receipt.effects.every((effect) => effect.status === 'applied')).toBe(true);
  });

  it.each(['foreign', 'shared', 'shared-reference', 'other-registration'] as const)('protects Grok %s content from native replacement', (boundary) => {
    const input = grokRefreshFixture();
    if (boundary === 'foreign' || boundary === 'shared') input.observation.ownership = boundary;
    if (boundary === 'shared-reference') input.evidence.sharedReferences = 'present';
    if (boundary === 'other-registration') input.observation.nativeIdentity!.registrationId = 'other-local-source';
    expect(preparePlatformLifecycle(input).status).toBe('blocked');
  });

  it('rechecks the exact Grok registration before native uninstall', async () => {
    const input = grokRefreshFixture();
    const ctx = context({ ...currentNativeObservation(input), ownership: 'foreign' });
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(ctx.runner).not.toHaveBeenCalled();
    expect(receipt.effects[0]).toMatchObject({ status: 'applied', mutation: 'confirmed' });
    expect(receipt.effects[1]).toMatchObject({ status: 'blocked', mutation: 'none' });
    expect(receipt.effects[1]!.diagnostics).not.toContainEqual(expect.objectContaining({ code: 'grokNativeInstallRecovery' }));
    expect(receipt.effects[2]?.status).toBe('skipped');
    expect(ctx.services.removeOwned).not.toHaveBeenCalled();
  });

  it('keeps the new Grok source and explicit host recovery when install fails after uninstall', async () => {
    const input = grokRefreshFixture();
    const absent: DeploymentObservation = { ...input.observation, registration: 'absent',
      nativeIdentity: { ...input.evidence.nativeIdentity!, registrationId: undefined },
      consumers: input.observation.consumers.map((consumer) => ({ ...consumer, activation: 'disabled' })) };
    const ctx = context(absent);
    vi.mocked(ctx.inspect!).mockResolvedValueOnce(input.observation);
    vi.mocked(ctx.runner!).mockImplementation(async (call) => ({ exitCode: call.args[1] === 'install' ? 1 : 0, stdout: '', stderr: '' }));
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(receipt.effects).toMatchObject([{ status: 'applied', mutation: 'confirmed' }, { status: 'unknown', mutation: 'possible' }, { status: 'skipped' }]);
    expect(receipt.after.registration).toBe('absent');
    expect(receipt.unmet).toContainEqual(expect.objectContaining({ componentId: 'skill', reasonCode: 'platformMutationUnknown' }));
    expect(receipt.effects[1]!.diagnostics).toContainEqual(expect.objectContaining({ code: 'grokNativeInstallRecovery',
      detail: { reasonCode: 'grokNativeInstallSource', path: path.join(root, 'demo') } }));
    expect(ctx.services.removeOwned).not.toHaveBeenCalled();
    input.evidence.contentMatches = true;
    input.observation = absent;
    const retry = context(currentNativeObservation(input));
    const retried = await executePlatformLifecycle(retry, prepared(input));
    expect(vi.mocked(retry.runner!).mock.calls.map(([call]) => call.args)).toContainEqual(['plugin', 'install', path.join(root, 'demo'), '--trust']);
    expect(retried.effects[0]).toMatchObject({ status: 'applied', mutation: 'confirmed' });
  });

  it.each(['old-copy', 'unconfirmed'] as const)('does not activate or confirm a Grok %s after zero exit', async (state) => {
    const input = grokRefreshFixture();
    const after = currentNativeObservation(input);
    after.nativePackageContentDigest = state === 'old-copy' ? 'old-bytes' : undefined;
    after.components[0] = { id: 'skill', presence: 'unknown', reasonCodes: [state === 'old-copy' ? 'nativePackageContentDrift' : 'nativePackageContentUnconfirmed'] };
    const ctx = context(after);
    vi.mocked(ctx.inspect!).mockResolvedValueOnce(input.observation);
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(vi.mocked(ctx.runner!).mock.calls.map(([call]) => call.args[1])).toEqual(['uninstall', 'install']);
    expect(receipt.effects[1]).toMatchObject({ status: 'unknown', mutation: 'possible' });
    expect(receipt.effects[2]?.status).toBe('skipped');
    expect(receipt.unmet.length).toBeGreaterThan(0);
    expect(ctx.services.removeOwned).not.toHaveBeenCalled();
  });

  it('grants Pi trust in the selected agent root before publishing and registering a new project package', async () => {
    const input = hiddenPiProject();
    const projectRoot = getCurrentSourceTestIsolation().layout.fixtureCwd;
    const file = path.join(projectRoot, 'agent', 'trust.json');
    const plan = prepared(input);
    expect(plan.plan.effects.map(({ kind }) => kind)).toEqual(['trust-project', 'publish-package', 'register']);
    expect(plan.plan.effects[0]).toMatchObject({ destination: file, destructive: false });
    expect(nativeInstallResources([plan.plan])).toContainEqual({ kind: 'path', value: file });
    expect(await fs.pathExists(file)).toBe(false);
    const ctx = context({ ...currentNativeObservation(input), hostProjectTrust: 'trusted' });
    const onWrite = vi.fn();
    ctx.services.trustProject = createNativeLifecycleServices(ctx, input.evidence, undefined, undefined, onWrite).trustProject;
    ctx.onMutation = vi.fn();
    vi.mocked(ctx.services.publishPackage).mockImplementation(async () => {
      expect(await fs.readJson(file)).toEqual({ [await fs.realpath(projectRoot)]: true });
      expect(ctx.onMutation).toHaveBeenCalledWith('inspect');
      expect(ctx.runner).not.toHaveBeenCalled();
      return confirmed;
    });
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(receipt.effects.map(({ status }) => status)).toEqual(['applied', 'applied', 'applied']);
    expect(ctx.runner).toHaveBeenCalledWith(expect.objectContaining({ args: ['install', '--local', input.evidence.layout.packageRoot] }));
    expect(await ctx.services.trustProject(input.binding)).toEqual({ changed: false, mutation: 'none' });
    expect(onWrite.mock.calls).toEqual([[{
      platform: 'pi', canonicalProjectRoot: await fs.realpath(projectRoot),
      trustFilePath: file, previousRawText: null, currentRawText: await fs.readFile(file, 'utf8'),
    }]]);
  });

  it('blocks Pi publication and registration on a failed package list query', () => {
    const input = hiddenPiProject();
    input.observation.diagnostics[0]!.code = 'piNativeObservationUnconfirmed';
    expect(preparePlatformLifecycle(input)).toMatchObject({ status: 'blocked', diagnostics: [{ code: 'nativeObservationUnknown' }] });
  });

  it('skips publication and Pi installation if the trust decision becomes denied', async () => {
    const input = hiddenPiProject();
    const plan = prepared(input);
    const ctx = context({ ...input.observation, hostProjectTrust: 'denied' });
    const project = getCurrentSourceTestIsolation().layout.fixtureCwd;
    await fs.outputJson(path.join(project, 'agent', 'trust.json'), { [await fs.realpath(project)]: false });
    ctx.services.trustProject = createNativeLifecycleServices(ctx, input.evidence).trustProject;
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(receipt.effects).toMatchObject([
      { status: 'blocked', mutation: 'none', diagnostics: [{ code: 'piProjectTrustDenied' }] },
      { status: 'skipped', mutation: 'none' }, { status: 'skipped', mutation: 'none' },
    ]);
    expect(ctx.services.publishPackage).not.toHaveBeenCalled();
    expect(ctx.runner).not.toHaveBeenCalled();
  });

  it.each(['denied', 'unknown'] as const)('blocks Pi project trust %s before any write', async (trust) => {
    const input = hiddenPiProject();
    input.observation.hostProjectTrust = trust;
    expect(preparePlatformLifecycle(input)).toMatchObject({ status: 'blocked',
      diagnostics: [{ code: trust === 'denied' ? 'piProjectTrustDenied' : 'nativeObservationUnknown' }] });
    expect(await fs.pathExists(path.join(getCurrentSourceTestIsolation().layout.fixtureCwd, 'agent'))).toBe(false);
  });

  it.each(['ensure', 'reinstall'] as const)('recovers an AW-owned hidden Pi project package during %s', async (operation) => {
    const input = hiddenPiProject(true);
    input.operation = operation;
    if (operation === 'reinstall') {
      input.evidence.ownership[0]!.state = 'partial';
      input.observation.configuration!.activation = 'enabled';
    }
    const plan = prepared(input);
    expect(plan.plan.effects.map(({ kind }) => kind)).toEqual(operation === 'ensure'
      ? ['trust-project', 'register'] : ['trust-project', 'publish-package', 'register']);
    const ctx = context({ ...currentNativeObservation(input), hostProjectTrust: 'trusted' });
    ctx.services.trustProject = async () => confirmed;
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(receipt.effects.at(-1)).toMatchObject({ status: 'applied', mutation: 'confirmed' });
    expect(ctx.runner).toHaveBeenCalledTimes(1);
    expect(ctx.services.publishPackage).toHaveBeenCalledTimes(operation === 'ensure' ? 0 : 1);
  });

  it('requires a visible Pi registration after granting trust and installing', async () => {
    const input = hiddenPiProject(true);
    const ctx = context({ ...input.observation, hostProjectTrust: 'trusted' });
    ctx.services.trustProject = async () => confirmed;
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(receipt.effects.at(-1)).toMatchObject({ status: 'unknown', diagnostics: [{ code: 'nativeMutationPostcheckFailed' }] });
  });

  it('refuses to re-register a trusted configured package or infer absence from a failed Pi query', () => {
    const input = hiddenPiProject(true);
    input.observation.hostProjectTrust = 'trusted';
    expect(prepared(input).plan.effects.map(({ kind }) => kind)).toEqual(['register']);
    input.observation.configuration!.activation = 'enabled';
    expect(preparePlatformLifecycle(input)).toMatchObject({ status: 'blocked', diagnostics: [{ code: 'nativeObservationUnknown' }] });
    input.observation.configuration!.activation = 'absent';
    input.observation.diagnostics[0]!.code = 'piNativeObservationUnconfirmed';
    expect(preparePlatformLifecycle(input)).toMatchObject({ status: 'blocked', diagnostics: [{ code: 'nativeObservationUnknown' }] });
    input.operation = 'remove';
    expect(preparePlatformLifecycle(input)).toMatchObject({ status: 'blocked', diagnostics: [{ code: 'nativeObservationUnknown' }] });
  });

  it.each(['remove', 'cleanup'] as const)('allows %s of an unregistered Pi package but protects configured sources', async (operation) => {
    const input = hiddenPiProject(true);
    input.operation = operation;
    const ctx = context({ ...input.observation, package: 'absent', ownership: 'absent' });
    const plan = prepared(input);
    expect(plan.plan.effects.map(({ kind }) => kind)).toEqual(['remove-owned']);
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(receipt.effects).toMatchObject([{ status: 'applied', mutation: 'confirmed' }]);
    expect(ctx.services.removeOwned).toHaveBeenCalledTimes(1);
    expect(ctx.runner).not.toHaveBeenCalled();
    input.observation.configuration!.activation = 'enabled';
    expect(preparePlatformLifecycle(input)).toMatchObject({ status: 'blocked', diagnostics: [{ code: 'nativeObservationUnknown' }] });
    input.observation.hostProjectTrust = 'denied';
    expect(preparePlatformLifecycle(input)).toMatchObject({ status: 'blocked', diagnostics: [{ code: 'piProjectTrustDenied' }] });
  });

  it('classifies Pi project trust stderr as a definite native refusal', async () => {
    const input = hiddenPiProject();
    input.observation.hostProjectTrust = 'trusted';
    const ctx = context(input.observation);
    vi.mocked(ctx.runner!).mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'Error: Project is not trusted. Use /trust.' });
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(receipt.effects.at(-1)).toMatchObject({ status: 'blocked', mutation: 'none', diagnostics: [{ code: 'nativeTrustRequired' }] });
  });

  it('accepts an exact Pi Skill registration while activation remains unobserved', async () => {
    const input = fixture('pi-package');
    const ctx = context({ ...input.observation, package: 'present', registration: 'present', ownership: 'aw',
      consumers: input.observation.consumers.map((consumer) => ({ ...consumer, activation: 'unknown' })) });
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(receipt.effects.every((effect) => effect.status === 'applied')).toBe(true);
    expect(receipt.after).toMatchObject({ package: 'present', registration: 'present', consumers: [{ activation: 'unknown' }] });
    expect(receipt.unmet).toEqual([]);
  });

  it('leaves shared packages registered when removing only the requested activation', () => {
    const input = fixture();
    input.operation = 'remove';
    input.observation = { ...input.observation, package: 'present', registration: 'present', ownership: 'shared', consumers: input.observation.consumers.map((item) => ({ ...item, activation: 'enabled' })) };
    input.evidence.sharedReferences = 'present';
    input.evidence.ownership[0]!.state = 'present';
    const plan = prepared(input);
    expect(plan.plan.effects.map((effect) => effect.kind)).toEqual(['deactivate']);
  });

  it('cleans exclusive supplements when a missing client blocks native removal', async () => {
    const input = fixture();
    input.operation = 'cleanup';
    input.binding.consumers = [];
    input.observation = { ...input.observation, package: 'present', registration: 'present', ownership: 'aw' };
    input.evidence.ownership[0]!.state = 'present';
    input.evidence.ownership.push({ state: 'present', component: { kind: 'owned-text-file', path: path.join(root, 'rules/demo.md'), allowedRoot: path.join(root, 'rules'),
      identity: { ...input.evidence.ownership[0]!.component.identity, artifactKey: 'demo.md' } } });
    const ctx = context(input.observation);
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(ctx.runner).not.toHaveBeenCalled();
    expect(ctx.services.removeOwned).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ctx.services.removeOwned).mock.calls[0]![1]).toMatchObject({ path: path.join(root, 'rules/demo.md') });
    expect(receipt.effects.some((effect) => effect.status === 'blocked')).toBe(true);
    expect(receipt.effects.some((effect) => effect.status === 'applied')).toBe(true);
    expect(receipt.effects.at(-1)?.status).toBe('skipped');
  });

  it('retains the recovery source when native uninstall exits zero but absent is not confirmed', async () => {
    const input = fixture();
    input.operation = 'remove';
    input.observation.package = 'present'; input.observation.registration = 'present'; input.observation.ownership = 'aw';
    input.observation.nativePackageContentDigest = 'bundle';
    input.observation.nativeIdentity = input.evidence.nativeIdentity!;
    input.evidence.ownership[0]!.state = 'present';
    const ctx = context(input.observation);
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(ctx.runner).toHaveBeenCalledTimes(1);
    expect(ctx.services.removeOwned).not.toHaveBeenCalled();
    expect(receipt.effects.find((effect) => effect.id.includes(':unregister:'))).toMatchObject({ status: 'unknown', mutation: 'possible' });
    expect(receipt.effects.at(-1)?.status).toBe('skipped');
  });

  // Pi hides an empty Project list. Only the exact successful native remove
  // acknowledgment can confirm this operation; status itself stays unknown.
  it.each(['confirmed', 'present', 'query-failed', 'malformed', 'wrong-source', 'write-warning', 'nonzero', 'timeout', 'cleanup-failed', 'other-version'] as const)(
    'handles Pi Project removal acknowledgment: %s', async (boundary) => {
      const input = fixture('pi-package');
      input.operation = 'remove';
      input.binding.scope = { kind: 'project', projectRoot: root };
      input.binding.consumers[0]!.version = boundary === 'other-version' ? '1.6.0' : '1.5.0';
      input.evidence.ownership[0]!.state = 'present';
      input.evidence.ownership[0]!.component.identity.scope = 'project';
      input.observation = { ...input.observation, package: 'present', ownership: 'aw', registration: 'present',
        nativeIdentity: input.evidence.nativeIdentity!, consumers: input.observation.consumers.map((consumer) => ({ ...consumer, activation: 'unknown' })) };
      const after: DeploymentObservation = { ...input.observation, registration: boundary === 'present' ? 'present' : 'unknown',
        diagnostics: [{ code: boundary === 'query-failed' ? 'piNativeObservationUnconfirmed' : 'piProjectRegistrationNotVisible', severity: 'warning', message: 'Project scope not visible.' }] };
      const ctx = context(after);
      vi.mocked(ctx.runner!).mockImplementation(async (invocation) => {
        const stdout = `Removing ${input.evidence.nativeIdentity!.sourceLocation}...\nRemoved ${boundary === 'wrong-source' ? '/other-source' : input.evidence.nativeIdentity!.sourceLocation}\n`;
        if (boundary === 'timeout' || boundary === 'cleanup-failed') throw new NativeCliError({ invocation,
          exitCode: boundary === 'timeout' ? 124 : 0, stdout, stderr: '',
          ...(boundary === 'timeout' ? { reason: 'timeout' as const } : { cleanupError: new Error('cleanup unconfirmed') }) });
        return { exitCode: boundary === 'nonzero' ? 1 : 0, stdout: boundary === 'malformed' ? 'Done\n' : stdout,
          stderr: boundary === 'write-warning' ? 'Warning (project settings): write failed\n' : '' };
      });
      const receipt = await executePlatformLifecycle(ctx, prepared(input));
      const unregister = receipt.effects.find((effect) => effect.id.includes(':unregister:'))!;
      expect(ctx.runner).toHaveBeenCalledTimes(1);
      expect(receipt.after.registration).toBe(after.registration);
      if (boundary === 'confirmed' || boundary === 'other-version') {
        expect(unregister).toMatchObject({ status: 'applied', mutation: 'confirmed' });
        expect(ctx.services.removeOwned).toHaveBeenCalledTimes(1);
      } else {
        expect(unregister.status).toBe('unknown');
        expect(ctx.services.removeOwned).not.toHaveBeenCalled();
      }
    });

  it('preserves successful registration when activation fails', async () => {
    const input = fixture();
    const ctx = context({ ...currentNativeObservation(input), consumers: input.observation.consumers });
    vi.mocked(ctx.runner!).mockImplementation(async (call) => ({ exitCode: call.args.includes('enable') ? 1 : 0, stdout: '', stderr: '' }));
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(receipt.effects.find((effect) => effect.id.includes(':register:'))).toMatchObject({ status: 'applied', mutation: 'confirmed' });
    expect(receipt.effects.find((effect) => effect.id.includes(':activate:'))).toMatchObject({ status: 'unknown', mutation: 'possible' });
    expect(receipt.after.registration).toBe('present');
    expect(ctx.services.removeOwned).not.toHaveBeenCalled();
    expect(receipt.unmet[0]).toMatchObject({ componentId: 'skill', requiredFeatures: [] });
  });

  it('retains unknown changes after a timeout and skips dependent activation', async () => {
    const input = fixture();
    const ctx = context({ ...input.observation, registration: 'unknown' });
    vi.mocked(ctx.runner!).mockImplementation(async (invocation) => { throw new NativeCliError({ invocation, exitCode: 124, stdout: '', stderr: '', reason: 'timeout' }); });
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(receipt.effects.find((effect) => effect.id.includes(':register:'))).toMatchObject({ status: 'unknown', mutation: 'possible' });
    expect(receipt.effects.find((effect) => effect.id.includes(':activate:'))?.status).toBe('skipped');
    expect(ctx.runner).toHaveBeenCalledTimes(1);
  });

  it.each([false, 'deploymentPathsChanged', 'read error', 'cleanup error'] as const)('stops stale plans before writing and reports the verified reason (%s)', async (failure) => {
    const input = fixture();
    const ctx = context(input.observation);
    const verify = vi.mocked(ctx.services.verifyEvidence);
    if (failure === 'read error') verify.mockRejectedValue(new Error('private file details'));
    else if (failure === 'cleanup error') verify.mockRejectedValue(Object.assign(new Error('private cleanup details'), {
      operationDiagnostic: { code: 'processCleanupUnconfirmed', safeMessage: 'Process cleanup could not be confirmed.' },
    }));
    else verify.mockResolvedValue(failure);
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(ctx.services.publishPackage).not.toHaveBeenCalled();
    expect(ctx.runner).not.toHaveBeenCalled();
    const [diagnostic] = receipt.diagnostics;
    expect(diagnostic?.code).toBe(failure === 'cleanup error' ? 'processCleanupUnconfirmed' : 'operationPlanStale');
    const reasonCode = failure === 'read error' ? 'deploymentEvidenceReadFailed' : failure === 'deploymentPathsChanged' ? failure : undefined;
    expect(diagnostic?.detail).toEqual(reasonCode ? { reasonCode } : undefined);
    expect(receipt.effects.length).toBeGreaterThan(0);
    expect(receipt.effects.every((effect) => effect.status === 'blocked' && effect.mutation === 'none' && effect.diagnostics[0] === diagnostic)).toBe(true);
    expect(receipt.after.registration).toBe(failure === 'cleanup error' ? 'unknown' : input.observation.registration);
    expect(JSON.stringify(receipt)).not.toMatch(/private (file|cleanup) details/u);
  });

  it('ensures a matching package and activation without writing again', async () => {
    const input = fixture();
    input.observation = currentNativeObservation(input);
    input.evidence.contentMatches = true;
    const plan = prepared(input);
    const ctx = context(input.observation);
    expect(plan.plan.effects).toEqual([]);
    expect((await executePlatformLifecycle(ctx, plan)).after.registration).toBe('present');
    expect(ctx.runner).not.toHaveBeenCalled();
  });

  it('keeps host supplements in their own frozen physical render unit', () => {
    const input = fixture();
    input.binding.renderUnitIds.push('rules');
    input.evidence.renderUnits = [
      { id: 'package', physicalKey: 'physical', renderScope: { kind: 'user' }, output: 'package', kinds: ['skill'], consumers: input.binding.consumers },
      { id: 'rules', physicalKey: 'rules-physical', renderScope: { kind: 'user' }, output: 'supplement', kinds: ['instruction'], consumers: input.binding.consumers },
    ];
    const destination = path.join(root, 'rules/demo.md');
    input.projections.push({ renderUnitId: 'rules', bundle: null, components: [], diagnostics: [], supplements: [
      { id: 'rules-body', kind: 'owned-file', componentIds: ['instruction'], destination, stagingPath: path.join(root, 'rules-staging'), contentDigest: 'rules-content' },
    ] });
    input.evidence.ownership.push({ state: 'absent', physicalKey: 'rules-physical', component: {
      kind: 'owned-text-file', path: destination, allowedRoot: path.dirname(destination), identity: { ...input.evidence.ownership[0]!.component.identity, artifactKey: 'demo.md' },
    } });
    expect(prepared(input).plan.effects.find((effect) => effect.kind === 'write-supplement')?.physicalKey).toBe('rules-physical');
    input.evidence.renderUnits = [];
    expect(preparePlatformLifecycle(input).status).toBe('blocked');
  });

  it('keeps existing output when package publication fails', async () => {
    const input = fixture();
    const old = { kind: 'owned-text-file' as const, path: path.join(root, 'rules/old.md'), allowedRoot: path.join(root, 'rules'), identity: {
      ...input.evidence.ownership[0]!.component.identity, artifactKey: 'old.md',
    } };
    input.evidence.ownership.push({ component: old, state: 'present' });
    const ctx = context(input.observation);
    vi.mocked(ctx.services.publishPackage).mockRejectedValue(Object.assign(new Error('write failed'), { mutation: 'none' }));
    const receipt = await executePlatformLifecycle(ctx, prepared(input));
    expect(ctx.services.removeOwned).not.toHaveBeenCalled();
    expect(ctx.runner).not.toHaveBeenCalled();
    expect(receipt.effects.find((effect) => effect.id.includes(':remove-owned:'))?.status).toBe('skipped');
  });

  it('matches and retracts the exact shared permission contribution', async () => {
    const input = fixture('claude-marketplace');
    const destination = path.join(root, 'settings.json');
    const mergeKey = 'permissions:test:demo';
    const component: OwnedComponent = { kind: 'shared-config', label: 'host contribution',
      identity: { ...input.evidence.ownership[0]!.component.identity, artifactKey: 'permissions-test-demo' },
      locator: { kind: 'claude-permissions', settingsPath: destination, ownerKey: mergeKey } };
    const contribution = { id: 'host-entry', kind: 'config-entry' as const, componentIds: ['skill'], destination, mergeKey,
      contentDigest: 'host-entry-content', stagingPath: path.join(root, 'host-entry-staging') };
    input.projections[0]!.supplements = [contribution];
    input.evidence.ownership.push({ component, state: 'absent', physicalKey: 'host-entry-physical' });
    const ctx = context({ ...input.observation, package: 'present', registration: 'present', consumers: input.observation.consumers.map((consumer) => ({ ...consumer, activation: 'enabled' })) });
    await executePlatformLifecycle(ctx, prepared(input));
    expect(ctx.services.writeContribution).toHaveBeenCalledWith(input.binding, contribution, component);
    input.evidence.ownership[1]!.component = { kind: 'owned-text-file', path: destination, allowedRoot: root, identity: component.identity };
    expect(preparePlatformLifecycle(input).status).toBe('blocked');
    input.evidence.ownership[1]!.component = { ...component, locator: { kind: 'claude-permissions',
      settingsPath: path.join(root, 'another-settings.json'), ownerKey: mergeKey } };
    expect(preparePlatformLifecycle(input).status).toBe('blocked');
    input.evidence.ownership[1]!.component = component;
    input.projections[0]!.supplements = [];
    input.evidence.ownership[1]!.state = 'present';
    input.evidence.contentMatches = true;
    input.observation = { ...input.observation, package: 'present', registration: 'present', ownership: 'aw',
      consumers: input.observation.consumers.map((consumer) => ({ ...consumer, activation: 'enabled' })) };
    const retraction = prepared(input);
    const cleanup = context(input.observation);
    await executePlatformLifecycle(cleanup, retraction);
    expect(cleanup.services.writeContribution).not.toHaveBeenCalled();
    expect(cleanup.services.removeOwned).toHaveBeenCalledTimes(1);
    expect(cleanup.services.removeOwned).toHaveBeenCalledWith(input.binding, component);
    expect(retraction.plan.effects).toMatchObject([{ kind: 'remove-owned', destination, physicalKey: 'host-entry-physical' }]);
  });

  it.each([
    { existing: false, operation: 'ensure' },
    { existing: true, operation: 'ensure' },
    { existing: true, operation: 'reinstall' },
  ] as const)('keeps a previous package with unmet components but publishes fresh supported output ($existing, $operation)', async ({ existing, operation }) => {
    const input = fixture();
    input.operation = operation;
    input.expected.unmet = [{ id: 'hook-gap', componentId: 'blocked-hook', kind: 'hook', reasonCode: 'unsupportedFeedback',
      requiredFeatures: [{ feature: 'hook.common.before_tool', values: ['block'] }] }];
    input.evidence.retainPackage = existing;
    if (existing) {
      input.evidence.ownership[0]!.state = operation === 'reinstall' ? 'partial' : 'present';
      input.observation = { ...input.observation, package: 'present', registration: 'present', ownership: 'aw' };
    }
    const plan = prepared(input);
    const ctx = context(currentNativeObservation(input));
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(plan.plan.projections[0]?.bundle).toEqual(input.projections[0]?.bundle);
    expect(ctx.services.publishPackage).toHaveBeenCalledTimes(existing ? 0 : 1);
    expect(ctx.runner).toHaveBeenCalledTimes(existing ? 0 : 2);
    expect(ctx.services.removeOwned).not.toHaveBeenCalled();
    expect(receipt.unmet.find((gap) => gap.id === 'hook-gap')?.requiredFeatures).toEqual([{ feature: 'hook.common.before_tool', values: ['block'] }]);
    expect(receipt.unmet.filter((gap) => gap.reasonCode === 'packageUpdateBlockedByUnmet')).toEqual(existing ? [expect.objectContaining({ componentId: 'skill', kind: 'skill', requiredFeatures: [] })] : []);
    expect(plan.plan.expected.unmet.filter((gap) => gap.reasonCode === 'packageUpdateBlockedByUnmet')).toHaveLength(existing ? 1 : 0);
    expect(input.expected.unmet).toHaveLength(1);
    if (existing) expect(plan.plan.effects).toEqual([]);
  });

  it.each([false, true])('updates only independent Codex Agent files while retaining previous output (Agent has unmet: %s)', async (agentUnmet) => {
    const input = fixture('codex-marketplace');
    input.evidence.retainPackage = true;
    input.evidence.ownership[0]!.state = 'present';
    input.observation = { ...input.observation, ownership: 'aw', package: 'present', registration: 'unknown' };
    input.binding.consumers[0]!.availability = 'missing';
    input.evidence.nativeIdentity = null;
    input.binding.renderUnitIds.push('roles');
    input.evidence.layout.supplementRoot = path.join(root, 'agents');
    input.evidence.renderUnits = [{ id: 'roles', physicalKey: 'roles-physical', renderScope: { kind: 'user' }, output: 'supplement', kinds: ['agent'], consumers: input.binding.consumers }];
    input.expected.components.push({ id: 'new-role', name: 'new-role', kind: 'agent', content: { description: 'Role', prompt: 'Role body' } });
    input.expected.sources['new-role'] = 'static';
    input.expected.unmet = [{ id: 'hook-gap', componentId: 'unsupported-hook', kind: 'hook', requiredFeatures: [], reasonCode: 'unsupported' }];
    if (agentUnmet) input.expected.unmet.push({ id: 'role-gap', componentId: 'new-role', kind: 'agent', requiredFeatures: [], reasonCode: 'unsupported' });
    const rolePath = path.join(root, 'agents/new-role.toml');
    const role = { id: 'role-file', componentIds: ['new-role'], kind: 'owned-file' as const, destination: rolePath, contentDigest: 'role-content', stagingPath: path.join(root, 'role-staging') };
    input.projections.push({ renderUnitId: 'roles', bundle: null, components: [{ id: 'new-role', nativeName: 'new-role', relativeOutputs: [] }], supplements: [role], diagnostics: [] });
    const roleOwner = { ...input.evidence.ownership[0]!.component.identity, artifactKey: 'new-role.toml' };
    input.evidence.ownership.push({ state: 'absent', physicalKey: 'roles-physical', component: { kind: 'owned-text-file', path: rolePath, allowedRoot: path.dirname(rolePath), identity: roleOwner } });
    input.evidence.ownership.push({ state: 'present', physicalKey: 'roles-physical', component: { kind: 'owned-text-file', path: path.join(root, 'agents/old-role.toml'), allowedRoot: path.dirname(rolePath), identity: { ...roleOwner, artifactKey: 'old-role.toml' } } });
    const plan = prepared(input);
    const ctx = context(input.observation);
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(ctx.services.publishPackage).not.toHaveBeenCalled();
    expect(ctx.runner).not.toHaveBeenCalled();
    expect(ctx.services.removeOwned).not.toHaveBeenCalled();
    expect(ctx.services.writeContribution).toHaveBeenCalledTimes(agentUnmet ? 0 : 1);
    expect(plan.plan.effects).toMatchObject(agentUnmet ? [] : [{ kind: 'write-supplement', componentIds: ['new-role'], physicalKey: 'roles-physical' }]);
    expect(receipt.unmet.filter((gap) => gap.reasonCode === 'packageUpdateBlockedByUnmet').map((gap) => gap.componentId)).toEqual(agentUnmet ? ['skill', 'new-role'] : ['skill']);
  });

  it('retains Grok Agent packages and their related rules together', async () => {
    const input = fixture('grok-cli');
    input.evidence.retainPackage = true;
    input.evidence.ownership[0]!.state = 'present';
    input.observation = { ...input.observation, ownership: 'aw', package: 'present', registration: 'present' };
    input.expected.components = [{ id: 'agent', name: 'agent', kind: 'agent', content: { description: 'Agent', prompt: 'Agent body' } },
      { id: 'instruction', name: 'instruction', kind: 'instruction', content: { title: 'Rules', content: 'New rules', coverage: ['main', 'plugin-agents'] } }];
    input.expected.unmet = [{ id: 'hook-gap', componentId: 'unsupported-hook', kind: 'hook', requiredFeatures: [], reasonCode: 'unsupported' }];
    input.projections[0]!.components = [{ id: 'agent', nativeName: 'agent', relativeOutputs: ['agents/agent.md'] }];
    const destination = path.join(root, 'rules/demo.md');
    input.projections[0]!.supplements.push({ id: 'rules', componentIds: ['instruction'], kind: 'owned-file', destination, contentDigest: 'new-rules', stagingPath: path.join(root, 'rules-staging') });
    input.evidence.ownership.push({ state: 'present', component: { kind: 'owned-text-file', path: destination, allowedRoot: path.dirname(destination),
      identity: { ...input.evidence.ownership[0]!.component.identity, artifactKey: 'demo.md' } } });
    const plan = prepared(input);
    const ctx = context(input.observation);
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(plan.plan.effects).toEqual([]);
    expect(ctx.services.publishPackage).not.toHaveBeenCalled();
    expect(ctx.services.writeContribution).not.toHaveBeenCalled();
    expect(ctx.services.removeOwned).not.toHaveBeenCalled();
    expect(ctx.runner).not.toHaveBeenCalled();
    expect(receipt.unmet.filter((gap) => gap.reasonCode === 'packageUpdateBlockedByUnmet').map((gap) => gap.componentId)).toEqual(['agent', 'instruction']);
  });

  it.each([false, true])('publishes Agent-only supplements without creating an empty native package (previous package: %s)', async (previousPackage) => {
    const input = fixture('codex-marketplace');
    const rolePath = path.join(root, 'agents/demo.toml');
    input.binding.renderUnitIds = ['package', 'roles'];
    input.expected.components = [{ kind: 'agent', id: 'role', name: 'demo', content: { description: 'Role', prompt: 'Role body' } }];
    input.expected.sources = { role: 'static' };
    input.projections = [{ renderUnitId: 'roles', bundle: null, components: [{ id: 'role', nativeName: 'demo', relativeOutputs: [] }], diagnostics: [],
      supplements: [{ id: 'role-file', componentIds: ['role'], kind: 'owned-file', destination: rolePath, stagingPath: path.join(root, 'role-staging'), contentDigest: 'role-body' }] }];
    input.evidence.renderUnits = [{ id: 'roles', physicalKey: 'roles-physical', renderScope: { kind: 'user' }, output: 'supplement', kinds: ['agent'], consumers: input.binding.consumers }];
    input.evidence.ownership.push({ state: 'absent', physicalKey: 'roles-physical', component: { kind: 'owned-text-file', path: rolePath, allowedRoot: path.dirname(rolePath),
      identity: { ...input.evidence.ownership[0]!.component.identity, artifactKey: 'demo.toml' } } });
    if (previousPackage) {
      input.observation.package = 'present'; input.observation.registration = 'present'; input.observation.ownership = 'aw';
      input.observation.consumers[0]!.activation = 'enabled'; input.evidence.ownership[0]!.state = 'present';
      input.evidence.nativeIdentity!.registrationId = 'demo@marketplace';
    } else {
      input.binding.consumers = []; input.observation.consumers = []; input.evidence.nativeIdentity = null;
    }
    const plan = prepared(input);
    const ctx = context(previousPackage ? { ...input.observation, registration: 'absent', nativeIdentity: input.evidence.nativeIdentity } : input.observation);
    const receipt = await executePlatformLifecycle(ctx, plan);
    expect(ctx.services.publishPackage).not.toHaveBeenCalled();
    expect(ctx.services.registerMarketplace).not.toHaveBeenCalled();
    expect(ctx.services.writeContribution).toHaveBeenCalledTimes(1);
    expect(receipt.effects.some((effect) => effect.id.includes(':register:') || effect.id.includes(':publish-package:'))).toBe(false);
    expect(ctx.services.removeOwned).toHaveBeenCalledTimes(previousPackage ? 1 : 0);
    expect(ctx.runner).toHaveBeenCalledTimes(previousPackage ? 1 : 0);
  });
});

describe('platform inspection and native activation', () => {
  const temporary: string[] = [];
  afterEach(async () => { await Promise.all(temporary.splice(0).map((directory) => fs.remove(directory))); });
  async function environment(): Promise<{ cwd: string; env: NodeJS.ProcessEnv }> {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-platform-inspection-'));
    temporary.push(cwd);
    return { cwd, env: { HOME: cwd, USERPROFILE: cwd, AW_HOME: path.join(cwd, 'aw'), CODEX_HOME: path.join(cwd, 'codex') } };
  }

  it('observes required static supplements as present, drifted, missing or foreign without modifying them', async () => {
    const ctx = await environment();
    const { binding } = fixture('codex-marketplace');
    binding.scope = { kind: 'project', projectRoot: ctx.cwd };
    const entry = binding.consumers[0]!.entry!;
    if (entry.kind !== 'cli') throw new Error('Expected fixture CLI.');
    entry.configRoot = ctx.env.CODEX_HOME!;
    const layout = await getDeploymentLayout(ctx, binding);
    const destination = path.join(layout.supplementRoot!, 'aw-test-demo-reviewer.toml');
    const component = { id: 'agent:reviewer', kind: 'agent' as const, name: 'reviewer', content: { description: 'Review.', prompt: 'Review.' } };
    const identity = { ...deploymentPackageComponent(binding, layout).identity, scope: 'project' as const,
      physicalKey: layout.renderUnits.find((unit) => unit.output === 'supplement')!.physicalKey, artifactKey: path.basename(destination) };
    await writeOwnedTextFile({ path: destination, allowedRoot: layout.supplementRoot!, identity,
      content: 'name = "aw-test-demo-reviewer"\ndescription = "Review."\ndeveloper_instructions = "Review."\n' });
    expect(await inspectStaticSupplements(ctx, binding, [component])).toMatchObject({ owned: true,
      components: [{ id: component.id, presence: 'present', reasonCodes: [] }] });
    await fs.appendFile(destination, '# changed\n');
    expect((await inspectStaticSupplements(ctx, binding, [component])).components).toEqual([
      { id: component.id, presence: 'present', reasonCodes: ['componentContentDrift'] },
    ]);
    await fs.remove(destination);
    expect((await inspectStaticSupplements(ctx, binding, [component])).components).toEqual([
      { id: component.id, presence: 'absent', reasonCodes: ['componentOutputMissing'] },
    ]);
    await fs.outputFile(destination, 'foreign bytes\n');
    expect(await inspectStaticSupplements(ctx, binding, [component])).toMatchObject({ owned: false,
      components: [{ id: component.id, presence: 'unknown', reasonCodes: ['supplementOwnershipConflict'] }] });
    expect(await fs.readFile(destination, 'utf8')).toBe('foreign bytes\n');
  });

  it('projects only safe Pi consumer identities instead of package source URLs', async () => {
    const ctx = await environment();
    const binding = fixture().binding;
    binding.platform = 'pi'; binding.route = 'pi-package';
    binding.consumers[0]!.entry = { kind: 'cli', executable: path.join(ctx.cwd, 'missing-pi'), configRoot: path.join(ctx.cwd, '.pi/agent') };
    const layout = await getDeploymentLayout(ctx, binding);
    binding.physicalKey = layout.renderUnits[0]!.physicalKey;
    await fs.outputJson(layout.activationPath, { packages: ['git:https://secret-token@example.invalid/pi-subagents'] });
    const observation = await inspectDeployment({ ...ctx, runner: async () => ({ exitCode: 0, stdout: 'No packages installed.\n', stderr: '' }) }, binding);
    expect(observation.prerequisites.agentConsumers.observation).toBe('unknown');
    expect(observation.prerequisites.agentConsumers.candidates).toEqual([]);
    expect(JSON.stringify(observation)).not.toContain('secret-token');
  });

  it('distinguishes owned directory materialization from host activation and loading', async () => {
    const ctx = await environment();
    const binding = fixture().binding;
    binding.route = 'antigravity-directory';
    binding.consumers[0]!.entry = { kind: 'directory', configRoot: resolvePlatformConfigRoot('antigravity', ctx) };
    const layout = await getDeploymentLayout(ctx, binding);
    binding.physicalKey = layout.renderUnits[0]!.physicalKey;
    await fs.ensureDir(layout.packageRoot);
    await fs.writeFile(path.join(layout.packageRoot, SKILL_OWNER_MARKER), createSkillOwnerMarkerContent(deploymentPackageComponent(binding, layout).identity, {
      physicalIdentity: layout.physicalIdentity,
      components: [{ id: 'skill', nativeName: 'demo', relativeOutputs: ['skills/demo/SKILL.md'] }], inputDigest: `sha256:${'a'.repeat(64)}`, contentDigest: `sha256:${'b'.repeat(64)}`,
    }));
    await fs.outputFile(path.join(layout.packageRoot, 'skills/demo/SKILL.md'), 'body');
    const observation = await inspectDeployment(ctx, binding);
    expect(observation).toMatchObject({ package: 'present', ownership: 'aw', registration: 'not-applicable' });
    expect(observation.consumers[0]).toMatchObject({ activation: 'unknown', load: 'unknown' });
    expect(observation.components).toEqual([{ id: 'skill', presence: 'present', reasonCodes: [] }]);
    await fs.remove(path.join(layout.packageRoot, 'skills/demo/SKILL.md'));
    expect((await inspectDeployment(ctx, binding)).components[0]?.presence).toBe('absent');
    await fs.writeJson(path.join(layout.packageRoot, SKILL_OWNER_MARKER), { broken: true });
    expect((await inspectDeployment(ctx, binding)).ownership).not.toBe('aw');
  });

  it('keeps native registration unknown when a read-only probe fails', async () => {
    const ctx = await environment();
    const binding = fixture().binding;
    binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/agy', configRoot: resolvePlatformConfigRoot('antigravity', ctx) };
    binding.physicalKey = (await getDeploymentLayout(ctx, binding)).renderUnits[0]!.physicalKey;
    const runner = vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'arbitrary unsafe log' }));
    const observation = await inspectDeployment({ ...ctx, runner }, binding);
    expect(observation.registration).toBe('unknown');
    expect(observation.package).toBe('absent');
    expect(JSON.stringify(observation)).not.toContain('arbitrary unsafe log');
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('restores disabled user activation while enabling only the reviewed Codex project', async () => {
    const ctx = await environment();
    const input = fixture();
    input.binding.platform = 'codex';
    input.binding.route = 'codex-marketplace';
    input.binding.scope = { kind: 'project', projectRoot: path.join(ctx.cwd, 'project') };
    input.binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/codex', configRoot: path.join(ctx.cwd, 'codex') };
    input.evidence.userActivationEnabled = false;
    const identity = { route: 'codex-marketplace' as const, packageId: 'demo', registrationId: 'demo@aw-test', sourceLocation: path.join(ctx.cwd, 'source') };
    const services = createNativeLifecycleServices(ctx, input.evidence);
    expect(await services.setActivation(input.binding, identity, true)).toMatchObject({ mutation: 'confirmed' });
    const user = await readCodexConfigFile(path.join(ctx.cwd, 'codex/config.toml'));
    const project = await readCodexConfigFile(path.join(ctx.cwd, 'project/.codex/config.toml'));
    expect(user.snapshot.plugins['demo@aw-test']?.enabled).toBe(false);
    expect(project.snapshot.plugins['demo@aw-test']?.enabled).toBe(true);
  });

  it('does not authorize offline activation changes through a foreign marketplace mapping', async () => {
    const ctx = await environment();
    const input = fixture('codex-marketplace');
    input.binding.consumers[0]!.entry = { kind: 'directory', configRoot: ctx.env.CODEX_HOME! };
    input.binding.consumers[0]!.availability = 'missing';
    const layout = await getDeploymentLayout(ctx, input.binding);
    input.binding.physicalKey = layout.renderUnits[0]!.physicalKey;
    const component = deploymentPackageComponent(input.binding, layout);
    await fs.outputFile(path.join(layout.packageRoot, SKILL_OWNER_MARKER), createSkillOwnerMarkerContent(component.identity));
    await upsertCodexMarketplaceFile(path.join(ctx.env.CODEX_HOME!, 'config.toml'), layout.marketplaceName!, { source: path.join(ctx.cwd, 'foreign'), sourceType: 'local' });
    const observed = await inspectDeployment(ctx, input.binding);
    expect(observed).toMatchObject({ package: 'present', ownership: 'foreign', registration: 'unknown' });
    const candidate = preparePlatformLifecycle({ ...input, operation: 'cleanup', observation: observed, projections: [],
      evidence: { ...input.evidence, layout, nativeIdentity: layout.nativeIdentity, sharedReferences: 'unknown',
        ownership: [{ component, state: 'present' }] } });
    if (candidate.status !== 'ready') throw new Error('Expected a non-destructive frozen cleanup candidate.');
    expect(candidate.prepared.plan.effects).toEqual([]);
  });

  it('keeps Codex native registration separate from marketplace configuration and mutation ownership', async () => {
    const ctx = await environment();
    const { binding } = fixture('codex-marketplace');
    binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/codex', configRoot: ctx.env.CODEX_HOME! };
    const layout = await getDeploymentLayout(ctx, binding);
    binding.physicalKey = layout.renderUnits[0]!.physicalKey;
    const owner = deploymentPackageComponent(binding, layout);
    await fs.outputFile(path.join(layout.packageRoot, SKILL_OWNER_MARKER), createSkillOwnerMarkerContent(owner.identity));
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: JSON.stringify({
      installed: [{ pluginId: layout.nativeIdentity.registrationId, installed: true, enabled: true }], available: [],
    }), stderr: '' }));
    expect(await inspectDeployment({ ...ctx, runner }, binding)).toMatchObject({ package: 'present', registration: 'present', ownership: 'aw',
      configuration: { marketplace: 'absent' } });
    const configPath = path.join(ctx.env.CODEX_HOME!, 'config.toml');
    await expect(fs.pathExists(configPath)).resolves.toBe(false);
    await upsertCodexMarketplaceFile(configPath, layout.marketplaceName!, { source: layout.marketplaceRoot!, sourceType: 'local' });
    expect(await inspectDeployment({ ...ctx, runner }, binding)).toMatchObject({ package: 'present', registration: 'present', ownership: 'aw' });
    // Real Windows Codex persists its canonical directory with a namespace.
    // Exercise parser -> inspect -> register without another registration write.
    await upsertCodexMarketplaceFile(configPath, layout.marketplaceName!, { source: path.toNamespacedPath(layout.marketplaceRoot!), sourceType: 'local' });
    expect(await inspectDeployment({ ...ctx, runner }, binding)).toMatchObject({ package: 'present', registration: 'present', ownership: 'aw' });
    const services = createNativeLifecycleServices({ ...ctx, runner }, fixture('codex-marketplace').evidence);
    const previousCalls = runner.mock.calls.length;
    await expect(services.registerMarketplace(binding, layout.nativeIdentity)).resolves.toMatchObject({ changed: false, mutation: 'none' });
    expect(runner).toHaveBeenCalledTimes(previousCalls);
    const offline = { ...binding, consumers: [{ ...binding.consumers[0]!, availability: 'missing' as const,
      entry: { kind: 'directory' as const, configRoot: ctx.env.CODEX_HOME! } }] };
    expect(await inspectDeployment(ctx, offline)).toMatchObject({ package: 'present', registration: 'unknown', ownership: 'aw' });
    const foreign = path.join(ctx.cwd, 'foreign');
    await upsertCodexMarketplaceFile(configPath, layout.marketplaceName!, { source: foreign, sourceType: 'local' });
    expect(await inspectDeployment({ ...ctx, runner }, binding)).toMatchObject({ ownership: 'foreign' });
    expect((await readCodexConfigFile(configPath)).snapshot.marketplaces[layout.marketplaceName!]?.source).toBe(foreign);
  });

  // Test Value Gate: the real local-source display prefix must not turn an
  // already registered AW marketplace into foreign content during update.
  it.each(['', 'Local: '])('retains the canonical Copilot marketplace with source prefix %j', async (prefix) => {
    const ctx = await environment();
    const input = fixture('copilot-marketplace');
    input.binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/copilot', configRoot: path.join(ctx.cwd, '.copilot') };
    const layout = await getDeploymentLayout(ctx, input.binding);
    const runner = vi.fn(async (_call: NativeCliInvocation) => ({ exitCode: 0,
      stdout: JSON.stringify([{ name: layout.marketplaceName, source: `${prefix}${layout.marketplaceRoot}` }]), stderr: '' }));
    const services = createNativeLifecycleServices({ ...ctx, runner }, input.evidence);
    await expect(services.registerMarketplace(input.binding, layout.nativeIdentity)).resolves.toMatchObject({ changed: false, mutation: 'none' });
    expect(runner.mock.calls.map(([call]) => call.args)).toEqual([['plugin', 'marketplace', 'list', '--json']]);
  });

  it.each([{ source: 'directory', path: '/foreign' }, 'Local: /foreign', 'Local: relative'])('does not repoint a foreign Copilot marketplace: %j', async (source) => {
    const ctx = await environment();
    const input = fixture('copilot-marketplace');
    input.binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/copilot', configRoot: path.join(ctx.cwd, '.copilot') };
    const layout = await getDeploymentLayout(ctx, input.binding);
    const runner = vi.fn(async (_call: NativeCliInvocation) => ({ exitCode: 0, stdout: JSON.stringify([{ name: layout.marketplaceName, source }]), stderr: '' }));
    const services = createNativeLifecycleServices({ ...ctx, runner }, input.evidence);
    await expect(services.registerMarketplace(input.binding, layout.nativeIdentity)).rejects.toMatchObject({ code: 'marketplaceRegistrationForeign', mutation: 'none' });
    expect(runner.mock.calls.map(([call]) => call.args)).toEqual([['plugin', 'marketplace', 'list', '--json']]);
  });

  // Test Value Gate: a live catalog row cannot stand in for registration, or
  // authorize mutation when its origin or activation is unconfirmed.
  it.each([
    { kind: 'disabled installed package', scope: 'user', owned: true, location: 'canonical', marketplace: true, enabled: false,
      registration: 'present', ownership: 'aw', activation: 'disabled' },
    { kind: 'disabled User enrollment with missing package', scope: 'project', userEntry: false, location: 'canonical', marketplace: true, enabled: false,
      registration: 'present', ownership: 'absent', activation: 'disabled' },
    { kind: 'disabled Project enrollment with missing package', scope: 'project', projectEntry: false, location: 'canonical', marketplace: true, enabled: false,
      registration: 'present', ownership: 'absent', activation: 'disabled' },
    { kind: 'shared Project enrollment with missing package', scope: 'project', repoEntry: true, location: 'canonical', marketplace: true, enabled: false,
      registration: 'present', ownership: 'absent', activation: 'disabled' },
    { kind: 'unreadable User enrollment in Project', scope: 'project', userEntry: 'invalid', location: 'canonical', marketplace: true, enabled: false,
      registration: 'unknown', ownership: 'unknown', activation: 'unknown' },
    { kind: 'foreign live row', scope: 'user', location: 'foreign', marketplace: true, enabled: false,
      registration: 'present', ownership: 'foreign', activation: 'disabled' },
    { kind: 'live row with no location', scope: 'user', location: 'missing', marketplace: true, enabled: false,
      registration: 'present', ownership: 'unknown', activation: 'disabled' },
    { kind: 'live row with no marketplace', scope: 'user', location: 'canonical', marketplace: false, enabled: false,
      registration: 'present', ownership: 'unknown', activation: 'disabled' },
    { kind: 'live row with unreported activation', scope: 'user', location: 'canonical', marketplace: true, enabled: undefined,
      registration: 'present', ownership: 'absent', activation: 'unknown' },
  ] as const)('preserves distinct Copilot evidence for $kind', async (scenario) => {
    const ctx = await environment();
    const { binding } = fixture('copilot-marketplace');
    const configRoot = path.join(ctx.cwd, '.copilot');
    binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/copilot', configRoot };
    if (scenario.scope === 'project') binding.scope = { kind: 'project', projectRoot: ctx.cwd };
    const layout = await getDeploymentLayout(ctx, binding);
    binding.physicalKey = layout.renderUnits[0]!.physicalKey;
    if ('owned' in scenario) {
      const owner = deploymentPackageComponent(binding, layout);
      await fs.outputFile(path.join(layout.packageRoot, SKILL_OWNER_MARKER), createSkillOwnerMarkerContent(owner.identity));
    }
    if ('userEntry' in scenario) await fs.outputJson(path.join(configRoot, 'settings.json'), {
      enabledPlugins: { [layout.nativeIdentity.registrationId!]: scenario.userEntry },
    });
    if ('projectEntry' in scenario) await fs.outputJson(path.join(layout.activationPath, 'settings.local.json'), {
      enabledPlugins: { [layout.nativeIdentity.registrationId!]: scenario.projectEntry },
    });
    if ('repoEntry' in scenario) await fs.outputJson(path.join(layout.activationPath, 'settings.json'), {
      enabledPlugins: { [layout.nativeIdentity.registrationId!]: scenario.repoEntry },
    });
    const installedFrom = scenario.location === 'canonical' ? layout.marketplaceRoot
      : scenario.location === 'foreign' ? path.join(ctx.cwd, 'foreign-marketplace') : undefined;
    const runner = async (call: NativeCliInvocation) => ({ exitCode: 0, stderr: '', stdout: JSON.stringify(call.args[1] === 'marketplace'
      ? scenario.marketplace ? [{ name: layout.marketplaceName, source: `Local: ${layout.marketplaceRoot}` }] : []
      : [{ name: layout.nativeIdentity.packageId, marketplace: layout.marketplaceName, source: 'live', installedFrom, enabled: scenario.enabled }]) });
    const after = await inspectDeployment({ ...ctx, runner }, binding);
    expect(after).toMatchObject({ ownership: scenario.ownership, registration: scenario.registration,
      consumers: [{ activation: scenario.activation }] });
  });

  // Test Value Gate: slow Copilot inventories must overlap without an early
  // return on failure or loss of the source and row safety checks.
  it.each([
    { issue: 'foreign source', marketplace: 'foreign', plugin: 'valid', delayed: 'marketplace', ownership: 'foreign', registration: 'present' },
    { issue: 'unknown source', marketplace: 'unknown', plugin: 'valid', delayed: 'marketplace', ownership: 'unknown', registration: 'present' },
    { issue: 'invalid plugin row', marketplace: 'canonical', plugin: 'invalid', delayed: 'marketplace', ownership: 'aw', registration: 'unknown' },
    { issue: 'failed plugin read', marketplace: 'foreign', plugin: 'failed', delayed: 'marketplace', ownership: 'foreign', registration: 'unknown' },
    { issue: 'failed marketplace read', marketplace: 'failed', plugin: 'valid', delayed: 'plugin', ownership: 'unknown', registration: 'present' },
  ] as const)('finishes both Copilot inventories and preserves $issue', async (testCase) => {
    const ctx = await environment();
    const { binding } = fixture('copilot-marketplace');
    binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/copilot', configRoot: path.join(ctx.cwd, '.copilot') };
    const layout = await getDeploymentLayout(ctx, binding);
    binding.physicalKey = layout.renderUnits[0]!.physicalKey;
    const owner = deploymentPackageComponent(binding, layout);
    await fs.outputFile(path.join(layout.packageRoot, SKILL_OWNER_MARKER), createSkillOwnerMarkerContent(owner.identity));
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const started = new Set<string>();
    const runner = vi.fn(async (call: NativeCliInvocation) => {
      const read = call.args[1] === 'marketplace' ? 'marketplace' : 'plugin';
      started.add(read);
      if (read === testCase.delayed) await readGate;
      if (testCase[read] === 'failed') return { exitCode: 1, stdout: '', stderr: 'inventory unavailable' };
      const source = testCase.marketplace === 'foreign' ? '/foreign'
        : testCase.marketplace === 'unknown' ? {} : layout.marketplaceRoot;
      const rows = read === 'marketplace' ? [{ name: layout.marketplaceName, source }]
        : testCase.plugin === 'invalid' ? [null]
          : [{ name: layout.nativeIdentity.packageId, marketplace: layout.marketplaceName, source: layout.marketplaceRoot }];
      return { exitCode: 0, stdout: JSON.stringify(rows), stderr: '' };
    });
    let settled = false;
    const pending = inspectDeployment({ ...ctx, runner }, binding).then((observation) => {
      settled = true;
      return observation;
    });
    try {
      await vi.waitFor(() => { expect(started).toEqual(new Set(['marketplace', 'plugin'])); });
      expect(settled).toBe(false);
    } finally {
      releaseRead();
      await pending;
    }
    expect(await pending).toMatchObject({ ownership: testCase.ownership, registration: testCase.registration });
  });

  it('observes user Codex activation from a neutral directory instead of the calling project overlay', async () => {
    const ctx = await environment();
    const project = path.join(ctx.cwd, 'project');
    await fs.ensureDir(project);
    const input = fixture('codex-marketplace');
    input.binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/codex', configRoot: path.join(ctx.cwd, 'codex') };
    const layout = await getDeploymentLayout(ctx, input.binding);
    input.binding.physicalKey = layout.renderUnits[0]!.physicalKey;
    await upsertCodexMarketplaceFile(path.join(ctx.env.CODEX_HOME!, 'config.toml'), layout.marketplaceName!,
      { source: layout.marketplaceRoot!, sourceType: 'local' });
    const runner = vi.fn(async (call: NativeCliInvocation) => ({ exitCode: 0, stdout: JSON.stringify({ installed: [{ pluginId: layout.nativeIdentity.registrationId,
      installed: true, enabled: call.cwd !== project, version: '1.0.0', source: { path: layout.packageRoot } }], available: [] }), stderr: '' }));
    const observation = await inspectDeployment({ ...ctx, cwd: project, runner }, input.binding);
    expect(observation.registration).toBe('present');
    expect(observation.consumers[0]?.activation).toBe('enabled');
    expect(runner.mock.calls).toHaveLength(1);
    expect(runner.mock.calls[0]![0].cwd).not.toBe(project);
  });

  // Wave 2 RED: Grok global auto-trust (--trust) and neutral cwd fallback when AW_HOME has .agents.
  it('registers grok-cli with --trust and falls back to a neutral cwd when AW_HOME has .agents', async () => {
    const ctx = await environment();
    await fs.ensureDir(path.join(ctx.env.AW_HOME!, '.agents'));
    const input = fixture('grok-cli');
    input.binding.consumers[0]!.version = '1.0.77';
    input.binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/grok', configRoot: path.join(ctx.cwd, '.grok') };
    const layout = await getDeploymentLayout(ctx, input.binding);
    input.binding.physicalKey = layout.renderUnits[0]!.physicalKey;
    input.observation.physicalKey = input.binding.physicalKey;
    input.evidence.layout = layout;
    input.evidence.nativeIdentity = layout.nativeIdentity;
    input.evidence.ownership = [{ state: 'absent', component: deploymentPackageComponent(input.binding, layout) }];
    input.observation.grokScopeAuthorization = 'unknown';
    const plan = prepared(input);
    expect(plan.plan.effects.map((effect) => effect.kind)).toContain('register');
    const calls: NativeCliInvocation[] = [];
    const after = currentNativeObservation(input);
    const runner = vi.fn(async (call: NativeCliInvocation) => {
      calls.push(call);
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const services = { ...createNativeLifecycleServices({ ...ctx, runner }, input.evidence),
      verifyEvidence: vi.fn(async () => true), publishPackage: vi.fn(async () => confirmed) };
    const receipt = await executePlatformLifecycle({ ...ctx, runner, inspect: vi.fn(async () => after), services }, plan);
    expect(receipt.diagnostics.filter((entry) => entry.severity === 'error')).toEqual([]);
    const installCall = calls.find((call) => call.args[0] === 'plugin' && call.args[1] === 'install');
    expect(installCall?.args).toEqual(['plugin', 'install', layout.packageRoot, '--trust']);
    expect(installCall?.cwd).not.toBe(path.join(ctx.env.AW_HOME!, 'runtime', 'user'));
  });

  // Wave 2 RED: Grok project trust-project -> publish-package -> activate, lossless [plugins] activation, and live inspect refusal.
  it('plans and executes grok-directory trust-project, lossless [plugins] activation, conflict detection, and live inspect refusal', async () => {
    const ctx = await environment();
    const projectRoot = path.join(ctx.cwd, 'grok-project');
    await fs.ensureDir(projectRoot);
    const grokHome = path.join(ctx.cwd, '.grok');
    const input = fixture('grok-directory');
    input.binding.scope = { kind: 'project', projectRoot };
    input.binding.consumers[0]!.version = '1.0.77';
    input.binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/grok', configRoot: grokHome };
    const layout = await getDeploymentLayout(ctx, input.binding);
    input.binding.physicalKey = layout.renderUnits[0]!.physicalKey;
    input.evidence.layout = layout;
    input.evidence.nativeIdentity = layout.nativeIdentity;
    input.evidence.ownership = [{ state: 'absent', component: deploymentPackageComponent(input.binding, layout) }];
    input.observation = {
      ...input.observation,
      physicalKey: input.binding.physicalKey,
      grokScopeAuthorization: 'denied',
      ...({ hostProjectTrust: 'required' } as object),
    };
    const plan = prepared(input);
    expect(plan.plan.effects.map((effect) => effect.kind)).toEqual(['trust-project', 'publish-package', 'activate']);

    // Live grok inspect refusing after trusted_folders.toml write must block publish-package and activate.
    const refusingRunner = vi.fn(async (call: NativeCliInvocation) => {
      if (call.args[0] === 'inspect') {
        return { exitCode: 0, stdout: JSON.stringify({ projectRoot, projectTrusted: false, plugins: { installed: [] } }), stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const refusingServices = { ...createNativeLifecycleServices({ ...ctx, runner: refusingRunner }, input.evidence),
      verifyEvidence: vi.fn(async () => true), publishPackage: vi.fn(async () => confirmed) };
    const refusingReceipt = await executePlatformLifecycle({
      ...ctx, runner: refusingRunner, inspect: vi.fn(async () => input.observation), services: refusingServices,
    }, plan);
    expect(refusingReceipt.effects[0]).toMatchObject({ status: 'failed', mutation: 'confirmed' });
    expect(refusingReceipt.effects[0]?.diagnostics.map((d) => d.code)).toContain('grokProjectAuthorizationDenied');
    expect(refusingReceipt.effects[1]?.status).toBe('skipped');
    expect(refusingReceipt.effects[2]?.status).toBe('skipped');

    // Lossless [plugins] activation, conflict detection, and deactivation preserving comments & foreign entries.
    const projectConfig = path.join(projectRoot, '.grok', 'config.toml');
    await fs.outputFile(projectConfig, '# keep comment\n[plugins]\nenabled = ["foreign-plugin"]\n');
    const services = createNativeLifecycleServices(ctx, input.evidence);
    const activateOutcome = await services.setActivation(input.binding, layout.nativeIdentity, true);
    expect(activateOutcome).toMatchObject({ changed: true, mutation: 'confirmed' });
    const afterActivate = await fs.readFile(projectConfig, 'utf8');
    expect(afterActivate).toContain('# keep comment');
    expect(afterActivate).toContain('foreign-plugin');
    expect(afterActivate).toContain(layout.nativeIdentity.packageId);

    const deactivateOutcome = await services.setActivation(input.binding, layout.nativeIdentity, false);
    expect(deactivateOutcome).toMatchObject({ changed: true, mutation: 'confirmed' });
    const afterDeactivate = await fs.readFile(projectConfig, 'utf8');
    expect(afterDeactivate).toContain('# keep comment');
    expect(afterDeactivate).toContain('foreign-plugin');
    expect(afterDeactivate).not.toContain(layout.nativeIdentity.packageId);

    await fs.outputFile(projectConfig, `[plugins]\nenabled = [${JSON.stringify(layout.nativeIdentity.packageId)}]\ndisabled = [${JSON.stringify(layout.nativeIdentity.packageId)}]\n`);
    await expect(services.setActivation(input.binding, layout.nativeIdentity, true))
      .rejects.toMatchObject({ code: 'configurationActivationConflict', mutation: 'none' });
  });

  // Wave 2 RED (B1 anti-example): Codex plans trust-project and refuses to overwrite external untrusted flip before User activation restore.
  it('plans Codex trust-project and aborts setActivation with codexProjectTrustDenied if project becomes untrusted externally', async () => {
    const ctx = await environment();
    const projectRoot = path.join(ctx.cwd, 'codex-project');
    await fs.ensureDir(projectRoot);
    const codexHome = path.join(ctx.cwd, 'codex');
    const input = fixture('codex-marketplace');
    input.binding.scope = { kind: 'project', projectRoot };
    input.binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/codex', configRoot: codexHome };
    input.evidence.userActivationEnabled = false;
    input.observation = {
      ...input.observation,
      ...({ hostProjectTrust: 'required' } as object),
    };
    const plan = prepared(input);
    expect(plan.plan.effects[0]?.kind).toBe('trust-project');

    const canonicalProjectRoot = await fs.realpath(projectRoot);
    const userConfigPath = path.join(codexHome, 'config.toml');
    const refusedContent = `[projects.${JSON.stringify(canonicalProjectRoot)}]\ntrust_level = "untrusted"\n`;
    await fs.outputFile(userConfigPath, refusedContent);
    const identity = { route: 'codex-marketplace' as const, packageId: 'demo', registrationId: 'demo@aw-test', sourceLocation: path.join(ctx.cwd, 'source') };
    const services = createNativeLifecycleServices(ctx, input.evidence);
    await expect(services.setActivation(input.binding, identity, true))
      .rejects.toMatchObject({ code: 'codexProjectTrustDenied', mutation: 'none' });
    expect(await fs.readFile(userConfigPath, 'utf8')).toBe(refusedContent);
  });

  // Wave 2 RED: Copilot plans trust-project, preserves JSONC comments, and blocks on unknown trust state.
  it('plans Copilot trust-project preserving JSONC comments and blocks when trust state is unknown', async () => {
    const ctx = await environment();
    const projectRoot = path.join(ctx.cwd, 'copilot-project');
    await fs.ensureDir(projectRoot);
    const copilotHome = path.join(ctx.cwd, '.copilot');
    const configPath = path.join(copilotHome, 'config.json');
    await fs.outputFile(configPath, '{\n  // keep user comment\n  "trusted_folders": []\n}\n');
    const input = fixture('copilot-marketplace');
    input.binding.scope = { kind: 'project', projectRoot };
    input.binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/copilot', configRoot: copilotHome };
    input.evidence.userActivationEnabled = false;
    input.observation = {
      ...input.observation,
      ...({ hostProjectTrust: 'required' } as object),
    };
    const plan = prepared(input);
    expect(plan.plan.effects[0]?.kind).toBe('trust-project');
    const services = createNativeLifecycleServices(ctx, input.evidence);
    const outcome = await services.trustProject(input.binding);
    expect(outcome).toMatchObject({ changed: true, mutation: 'confirmed' });
    const raw = await fs.readFile(configPath, 'utf8');
    expect(raw).toContain('// keep user comment');
    expect(parseJsonc(raw)).toMatchObject({ trusted_folders: [await fs.realpath(projectRoot)] });

    const blocked = preparePlatformLifecycle({
      ...input,
      observation: { ...input.observation, ...({ hostProjectTrust: 'unknown' } as object) },
    });
    expect(blocked.status).toBe('blocked');
  });

  // A-B01: Grok project trust or activation failure must block owned-file instruction contributions as well as config-entry permissions.
  it.each(['trust-failed', 'activate-failed', 'instruction-only-trust-succeeded'] as const)(
    'gates Grok project owned-file instruction rules on trust and activation (%s)', async (scenario) => {
      const ctx = await environment();
      const projectRoot = path.join(ctx.cwd, `grok-rule-${scenario}`);
      await fs.ensureDir(projectRoot);
      const grokHome = path.join(ctx.cwd, `grok-home-${scenario}`);
      const rulePath = path.join(projectRoot, '.grok', 'rules', 'aw-test-demo-guide.md');
      const stagingPath = path.join(ctx.cwd, `staging-${scenario}.md`);
      await fs.outputFile(stagingPath, '# Guide\n');

      const input = fixture('grok-directory');
      input.binding.scope = { kind: 'project', projectRoot };
      input.binding.consumers[0]!.entry = { kind: 'cli', executable: '/fake/grok', configRoot: grokHome };
      const layout = await getDeploymentLayout(ctx, input.binding);
      input.binding.physicalKey = layout.renderUnits[0]!.physicalKey;
      input.binding.renderUnitIds = layout.renderUnits.map((unit) => unit.id);
      input.evidence.layout = layout;
      input.evidence.renderUnits = layout.renderUnits;
      input.evidence.nativeIdentity = layout.nativeIdentity;

      const ruleUnit = layout.renderUnits.find((unit) => unit.output === 'supplement') ?? layout.renderUnits[0]!;
      const ruleContribution = {
        id: 'instruction:guide',
        componentIds: ['instruction:guide'],
        kind: 'owned-file' as const,
        destination: rulePath,
        contentDigest: 'sha256:' + '3'.repeat(64),
        stagingPath,
      };
      const ruleComponent = {
        kind: 'owned-text-file' as const,
        path: rulePath,
        allowedRoot: path.dirname(rulePath),
        identity: {
          owner: 'agent-workflows' as const,
          sourceId: input.binding.plugin.sourceId,
          pluginId: input.binding.plugin.pluginId,
          plugin: 'demo',
          sourceIdentity: input.binding.plugin.sourceIdentity,
          physicalKey: ruleUnit.physicalKey,
          platform: 'grok' as const,
          scope: 'project' as const,
          artifactKey: path.basename(rulePath),
        },
      };

      const instructionOnly = scenario === 'instruction-only-trust-succeeded';
      input.projections = instructionOnly
        ? [{ renderUnitId: ruleUnit.id, bundle: null, components: [], supplements: [ruleContribution], diagnostics: [] }]
        : [
          { ...input.projections[0]!, renderUnitId: layout.renderUnits[0]!.id },
          { renderUnitId: ruleUnit.id, bundle: null, components: [], supplements: [ruleContribution], diagnostics: [] },
        ];
      input.expected = {
        components: [
          ...(instructionOnly ? [] : input.expected.components),
          { id: 'instruction:guide', kind: 'instruction', name: 'guide' },
        ],
        omitted: [],
        unmet: [],
        sources: {},
      };
      input.evidence.ownership = [
        ...(instructionOnly ? [] : [{ state: 'absent' as const, component: deploymentPackageComponent(input.binding, layout) }]),
        { state: 'absent' as const, component: ruleComponent, physicalKey: ruleUnit.physicalKey },
      ];
      input.observation = {
        ...input.observation,
        physicalKey: input.binding.physicalKey,
        grokScopeAuthorization: 'denied',
        ...({ hostProjectTrust: 'required' } as object),
      };

      const plan = prepared(input);
      const writeContribution = vi.fn(async () => confirmed);
      const services = {
        verifyEvidence: vi.fn(async () => true),
        trustProject: vi.fn(async () => {
          if (scenario === 'trust-failed') {
            throw Object.assign(new Error('denied'), { code: 'grokProjectAuthorizationDenied', mutation: 'confirmed' });
          }
          return confirmed;
        }),
        publishPackage: vi.fn(async () => confirmed),
        writeContribution,
        removeOwned: vi.fn(async () => confirmed),
        setActivation: vi.fn(async () => {
          if (scenario === 'activate-failed') {
            throw Object.assign(new Error('conflict'), { code: 'configurationActivationConflict', mutation: 'none' });
          }
          return confirmed;
        }),
        registerMarketplace: vi.fn(async () => confirmed),
      };
      const receipt = await executePlatformLifecycle({
        ...ctx,
        inspect: vi.fn(async () => ({ ...input.observation, hostProjectTrust: 'trusted', grokScopeAuthorization: 'granted' })),
        services,
      }, plan);

      const writeEffect = plan.plan.effects.find((effect) => effect.kind === 'write-supplement');
      expect(writeEffect).toBeDefined();
      const writeResult = receipt.effects.find((effect) => effect.id === writeEffect!.id);
      if (instructionOnly) {
        expect(writeContribution).toHaveBeenCalledTimes(1);
        expect(writeResult).toMatchObject({ status: 'applied', mutation: 'confirmed' });
      } else {
        expect(writeContribution).not.toHaveBeenCalled();
        expect(writeResult).toMatchObject({ status: 'skipped', mutation: 'none' });
        expect(writeResult?.diagnostics.map((d) => d.code)).toContain('deploymentDependencyFailed');
      }
    });
});
