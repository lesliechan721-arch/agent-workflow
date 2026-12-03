import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { grokBootstrapSource } from './native-platform-public-aw.mjs';

// The public receipt summarizes informational locations as warnings. The
// blocked native registration keeps their original severity.
async function bootstrapFixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-grok-bootstrap-boundary-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pluginName = 'aw-qualification';
  const pluginId = `qualification/${pluginName}`;
  const skillName = 'aw-qualification';
  const awHome = path.join(root, 'aw');
  const source = path.join(awHome, 'platforms', 'grok', 'b'.repeat(64), 'packages', 'qualification', pluginName);
  const publicSkillFile = path.join(root, 'authoring', 'SKILL.md');
  const sourceSkillFile = path.join(source, 'skills', skillName, 'SKILL.md');
  const skillText = `---\nname: ${skillName}\ndescription: AW public acceptance revision 1\n---\nFixture body revision 1.\n`;
  await fs.mkdir(path.join(source, '.grok-plugin'), { recursive: true });
  await fs.mkdir(path.dirname(sourceSkillFile), { recursive: true });
  await fs.mkdir(path.dirname(publicSkillFile));
  await fs.writeFile(path.join(source, '.grok-plugin/plugin.json'), JSON.stringify({ name: pluginName, version: '0.1.0' }) + '\n');
  await fs.writeFile(publicSkillFile, skillText);
  await fs.writeFile(sourceSkillFile, skillText);

  const configRoot = path.join(root, 'grok');
  const workspace = path.join(awHome, 'runtime', 'user');
  const ctx = { pluginName, skillName, publicSkillFile, publicConsumedSkill: Buffer.from(skillText),
    env: { AW_HOME: awHome, GROK_HOME: configRoot } };
  const bindingId = `sha256:${'a'.repeat(64)}`;
  const physicalKey = `sha256:${'c'.repeat(64)}`;
  const activationKey = `sha256:${'d'.repeat(64)}`;
  const executable = path.join(root, 'client', 'grok');
  const productId = JSON.stringify(['grok', 'cli', executable, configRoot]);
  const products = [{ id: productId, product: 'cli', version: '1.0.77', availability: 'available', reasonCodes: [],
    entry: { kind: 'cli', executable, configRoot } }];
  const componentId = `skill:${skillName}`;
  const effects = ['publish-package', 'register', 'activate'].map((kind) => {
    const destination = kind === 'activate' ? configRoot : source;
    return { id: `${bindingId}:${kind}:${destination}`, kind, physicalKey, activationKey,
      componentIds: [componentId], destination, destructive: false };
  });
  const subject = { pluginId, target: 'grok', scope: 'user' };
  const trustDiagnostic = { code: 'nativeTrustRequired', severity: 'error', message: 'Complete host trust and retry.', subject };
  const recovery = { code: 'grokNativeInstallRecovery', severity: 'warning', message: 'The AW source is kept for explicit host recovery.',
    subject: { ...subject, field: 'nativeSource' }, detail: { reasonCode: 'grokNativeInstallSource', path: source } };
  const locations = [
    { code: 'grokNativeInstallWorkspace', severity: 'info', subject: { ...subject, field: 'workspace' },
      detail: { reasonCode: 'grokNativeInstallWorkspace', path: workspace } },
    { code: 'grokNativeInstallConfigRoot', severity: 'info', subject: { ...subject, field: 'nativeConfigRoot' },
      detail: { reasonCode: 'grokNativeInstallConfigRoot', path: configRoot } },
  ];
  const blocked = { id: effects[1].id, status: 'blocked', mutation: 'none',
    diagnostics: [trustDiagnostic, recovery, ...locations] };
  const receipt = { bindingId, products, after: { physicalKey, package: 'present', registration: 'absent', ownership: 'aw',
    consumers: [{ productId, activationKey, activation: 'unknown', load: 'not-observed' }],
    components: [{ id: componentId, presence: 'unknown', reasonCodes: ['nativeTrustRequired'] }],
    nativeIdentity: { route: 'grok-cli', packageId: pluginName, sourceLocation: source } },
  effects: [{ id: effects[0].id, status: 'applied', mutation: 'confirmed', diagnostics: [] }, blocked,
    { id: effects[2].id, status: 'skipped', mutation: 'none', diagnostics: [
      { code: 'deploymentDependencyFailed', severity: 'error', message: 'A required deployment action failed.', subject }] }],
  unmet: [], reload: 'none', diagnostics: [] };
  const target = { pluginId, target: 'grok', scope: 'user', delivery: { kind: 'native', platform: 'grok' },
    execution: 'partial', observation: 'unknown', content: 'unknown', requiredBy: [pluginId],
    blockerCodes: ['nativeTrustRequired'], providerScope: 'user', deploymentPlans: [{ bindingId, physicalKey, products,
      expected: { components: [{ id: componentId, kind: 'skill', name: skillName }], omitted: [], unmet: [] },
      effects, sharedReferences: 'none' }], deploymentReceipts: [receipt] };
  const result = { schemaVersion: 2, command: 'plugin.install', status: 'partial', data: {
    schemaVersion: 3,
    request: { plugins: [pluginId], scope: 'user', context: 'project', targets: ['grok'], targetOrigin: 'argument', mode: 'apply' },
    confirmation: { required: false, provided: true, effects: [] },
    changes: { requirements: 'changed', preferences: 'none', config: 'none', sources: 'changed', outputs: 'unknown' },
    requirements: { state: 'valid', roots: [pluginId], digest: `sha256:${'e'.repeat(64)}` },
    nodeResults: [target], remainingTargets: [{ pluginId, target: 'grok', scope: 'user' }],
    coverage: { scopes: ['user', 'project'], currentProject: true, otherProjects: 'unobserved' },
  }, diagnostics: [trustDiagnostic, recovery, ...locations.map((item) => ({ ...structuredClone(item), severity: 'warning' }))], nextActions: [
    { kind: 'manual', message: `With configuration ${JSON.stringify(configRoot)} and workspace ${JSON.stringify(workspace)}, approve this source by running Grok with arguments ${JSON.stringify(['plugin', 'install', source, '--trust'])}.` },
    { kind: 'command', argv: ['aw', 'plugin', 'sync', pluginId, '--context', 'user', '--target', 'grok'], requiresConfirmation: true },
  ] };
  return { root, ctx, result, pluginId, source, sourceSkillFile, skillText, receipt, blocked, target };
}

// Test Value Gate: only the exact self-created, published User source may leave
// the boundary as a path that the public driver can pass to native --trust.
test('returns the exact retained AW source for the known first-install trust boundary', async (t) => {
  const fixture = await bootstrapFixture(t);
  assert.equal(await grokBootstrapSource(fixture.ctx, fixture.result, fixture.pluginId), fixture.source);
});

test('does not return a trust source for unsafe or unrelated partial results', async (t) => {
  const cases = [
    ['Project request must not authorize a User trust install', async (fixture) => {
      fixture.result.data.request.scope = 'project';
      fixture.target.scope = 'project';
    }],
    ['source outside this AW_HOME', async (fixture) => {
      fixture.ctx.env.AW_HOME = path.join(fixture.root, 'other-aw');
      await fs.mkdir(fixture.ctx.env.AW_HOME);
    }],
    ['the consent action references another source', async ({ result, source }) => {
      const action = result.nextActions[0];
      assert.ok(action.message.includes(JSON.stringify(source)));
      action.message = action.message.replace(JSON.stringify(source), JSON.stringify(`${source}-foreign`));
    }],
    ['the retry uses the wrong scope', async ({ result }) => { result.nextActions[1].argv[5] = 'project'; }],
    ['the retry uses the wrong target', async ({ result }) => { result.nextActions[1].argv[7] = 'codex'; }],
    ['the retry bypasses confirmation', async ({ result }) => { result.nextActions[1].requiresConfirmation = false; }],
    ['the retry precedes consent', async ({ result }) => { result.nextActions.reverse(); }],
    ['foreign package ownership', async (fixture) => { fixture.receipt.after.ownership = 'foreign'; }],
    ['old Skill body bytes', async (fixture) => {
      await fs.writeFile(fixture.sourceSkillFile, fixture.skillText.replace('Fixture body revision 1.', 'Fixture body revision 0.'));
    }],
    ['another public failure while the native receipt still reports only trust', async (fixture) => {
      const failure = { code: 'nativeCommandFailed', severity: 'error', message: 'The native command failed.',
        subject: { pluginId: fixture.pluginId, target: 'grok', scope: 'user' } };
      fixture.result.diagnostics.push(failure);
    }],
    ['workspace in the public hint belongs to another location', async (fixture) => {
      fixture.result.diagnostics.find((item) => item.code === 'grokNativeInstallWorkspace').detail.path = fixture.root;
    }],
    ['config directory in the blocked registration belongs to another user', async (fixture) => {
      fixture.blocked.diagnostics.find((item) => item.code === 'grokNativeInstallConfigRoot').detail.path = fixture.root;
    }],
    ['a location warning is attached to a different plugin', async (fixture) => {
      fixture.result.diagnostics.find((item) => item.code === 'grokNativeInstallConfigRoot').subject.pluginId = 'other/plugin';
    }],
    ['an additional registration failure is labelled as a location hint', async (fixture) => {
      fixture.blocked.diagnostics.find((item) => item.code === 'grokNativeInstallWorkspace').severity = 'error';
    }],
  ];
  for (const [name, change] of cases) await t.test(name, async (subtest) => {
    const fixture = await bootstrapFixture(subtest);
    await change(fixture);
    let approvedSource;
    await assert.rejects(async () => {
      approvedSource = await grokBootstrapSource(fixture.ctx, fixture.result, fixture.pluginId);
    }, { code: 'ERR_ASSERTION' });
    assert.equal(approvedSource, undefined, 'A rejected partial must not yield a source for native --trust.');
  });
});
