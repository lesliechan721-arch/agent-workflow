import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertGrokUserSourceLocation } from './native-platform-public-aw.mjs';

async function userDirectoryFixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-grok-directory-user-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pluginName = 'aw-qualification';
  const pluginId = `qualification/${pluginName}`;
  const skillName = 'aw-qualification';
  const resourceKey = `aw-qualification-${pluginName}`;
  const awHome = path.join(root, 'aw');
  const configRoot = path.join(root, 'grok');
  const configPath = path.join(configRoot, 'config.toml');
  const pluginsRoot = path.join(configRoot, 'plugins');
  const source = path.join(pluginsRoot, resourceKey);
  const sourceSkillFile = path.join(source, 'skills', skillName, 'SKILL.md');
  const skillText = `---\nname: ${skillName}\ndescription: AW public acceptance revision 1\n---\nFixture body revision 1.\n`;
  await fs.mkdir(path.join(source, '.grok-plugin'), { recursive: true });
  await fs.mkdir(path.dirname(sourceSkillFile), { recursive: true });
  await fs.mkdir(awHome, { recursive: true });
  await fs.writeFile(path.join(source, '.grok-plugin/plugin.json'), JSON.stringify({ name: pluginName, version: '0.1.0' }) + '\n');
  await fs.writeFile(sourceSkillFile, skillText);

  const ctx = { pluginName, skillName, scope: 'user', platform: 'grok', env: { AW_HOME: awHome, GROK_HOME: configRoot } };
  const bindingId = `sha256:${'a'.repeat(64)}`;
  const physicalKey = `sha256:${'c'.repeat(64)}`;
  const activationKey = `sha256:${'d'.repeat(64)}`;
  const componentId = `skill:${skillName}`;
  const effects = [
    { id: `${bindingId}:publish-package:${source}`, kind: 'publish-package', physicalKey, activationKey,
      componentIds: [componentId], destination: source, destructive: false },
    { id: `${bindingId}:activate:${configPath}`, kind: 'activate', physicalKey, activationKey,
      componentIds: [componentId], destination: configPath, destructive: false },
  ];
  const plan = { bindingId, physicalKey, effects, sharedReferences: 'none',
    expected: { components: [{ id: componentId, kind: 'skill', name: skillName }], omitted: [], unmet: [] } };
  const receipt = {
    bindingId,
    after: {
      physicalKey, package: 'present', registration: 'not-applicable', ownership: 'aw',
      nativeIdentity: { route: 'grok-directory', packageId: pluginName, sourceLocation: source },
    },
    effects: effects.map((effect) => ({ id: effect.id, status: 'applied', mutation: 'confirmed', diagnostics: [] })),
    unmet: [], reload: 'none', diagnostics: [],
  };
  return { root, ctx, plan, receipt, pluginId, pluginName, resourceKey, configRoot, pluginsRoot, source, awHome };
}

// Test Value Gate: Grok User delivery must prove the package lives directly in
// <GROK_HOME>/plugins/<resourceKey> under route grok-directory without symlinks.
test('accepts the exact AW-owned grok-directory user package location', async (t) => {
  const fixture = await userDirectoryFixture(t);
  const resolved = await assertGrokUserSourceLocation(fixture.ctx, fixture.plan, fixture.receipt);
  assert.equal(resolved.source, fixture.source);
  assert.equal(resolved.actualSource, fixture.source);
  assert.equal(resolved.publish.kind, 'publish-package');
  assert.equal(resolved.activate.kind, 'activate');
});

test('rejects unsafe, legacy or mismatched Grok user package locations', async (t) => {
  const cases = [
    ['legacy route name is rejected', async ({ receipt }) => {
      receipt.after.nativeIdentity.route = 'grok-cli';
    }],
    ['native registration present is rejected', async ({ receipt }) => {
      receipt.after.registration = 'present';
    }],
    ['foreign ownership is rejected', async ({ receipt }) => {
      receipt.after.ownership = 'foreign';
    }],
    ['register effect is rejected', async ({ plan }) => {
      plan.effects.push({ id: `${plan.bindingId}:register:x`, kind: 'register', destination: plan.effects[0].destination });
    }],
    ['installed-plugins location is rejected', async (fixture) => {
      const legacy = path.join(fixture.configRoot, 'installed-plugins', fixture.resourceKey);
      await fs.mkdir(legacy, { recursive: true });
      fixture.plan.effects[0].destination = legacy;
      fixture.receipt.after.nativeIdentity.sourceLocation = legacy;
    }],
    ['AW_HOME managed source location is rejected', async (fixture) => {
      const managed = path.join(fixture.awHome, 'platforms', 'grok', 'b'.repeat(64), 'packages', 'qualification', fixture.pluginName);
      await fs.mkdir(managed, { recursive: true });
      fixture.plan.effects[0].destination = managed;
      fixture.receipt.after.nativeIdentity.sourceLocation = managed;
    }],
    ['mismatched nativeIdentity.sourceLocation is rejected', async (fixture) => {
      fixture.receipt.after.nativeIdentity.sourceLocation = path.join(fixture.pluginsRoot, 'other-plugin');
    }],
    ['symlink package directory is rejected', async (fixture) => {
      const realTarget = path.join(fixture.root, 'real-plugin');
      await fs.rename(fixture.source, realTarget);
      await fs.symlink(realTarget, fixture.source);
    }],
    ['activate must target a file, not GROK_HOME itself', async (fixture) => {
      fixture.plan.effects[1].destination = fixture.configRoot;
    }],
    ['activate destination outside GROK_HOME is rejected', async (fixture) => {
      fixture.plan.effects[1].destination = path.join(fixture.root, 'other-grok', 'config.toml');
    }],
  ];
  for (const [name, change] of cases) await t.test(name, async (subtest) => {
    const fixture = await userDirectoryFixture(subtest);
    await change(fixture);
    await assert.rejects(
      () => assertGrokUserSourceLocation(fixture.ctx, fixture.plan, fixture.receipt),
      { code: 'ERR_ASSERTION' },
    );
  });
});
