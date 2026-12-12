import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import fs from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canonicalJson,
  computeEvalProviderDigest,
  type SelectedCasesDocument,
} from '@lesliechan721/agent-skill-eval';
import { initializeCatalogWorkspace, normalizePluginConfigDefinition } from '@lesliechan721/aw-plugin-core';

import {
  createAwSourceBindingWorkspaceValidationContext,
  readAwSourceBinding,
  resolveEvalProfileBindingInput,
  resolveEvalSourceBindingInput,
  resolvePortableProfileBindingInput,
  validateAwSourceBindingForWorkspace,
  writeAwSourceBinding,
  type AwSourceBindingWorkspaceValidationContext,
} from '../../src/review/source-binding.js';
import { getAuthoringPlatformCapabilities } from '../../src/review/platform-profile.js';
import { getQualifiedPlatformProfile } from '../../src/platforms/capabilities.js';
import { artifactValueDigest } from '../../src/utils/artifact-plan.js';
import type { ComponentPreparationBinding } from '../../src/review/skill-materialization.js';
import type { PluginMeta } from '../../src/types.js';

const roots: string[] = [];
const digest = `sha256:${'a'.repeat(64)}`;

async function tempRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-source-binding-'));
  roots.push(root);
  return root;
}

const unusedContext = {
  workspace: {},
  source: { kind: 'workspace', workspaceIdentity: 'unused', sourceIdentity: digest },
} as AwSourceBindingWorkspaceValidationContext;

function preparation() {
  const capabilities = getAuthoringPlatformCapabilities('generic', 'project');
  return [{
plugin: 'fixture', platform: 'generic' as const, renderScope: 'project' as const, profileId: getQualifiedPlatformProfile('generic').id,
    capabilitiesDigest: artifactValueDigest(capabilities), expectedDigest: digest, resourceDigest: digest, renderInputDigest: digest, outputs: [],
    components: [{ id: 'skill:fixture', kind: 'skill' as const, name: 'fixture', source: 'static' as const }], omitted: [], unmet: []
}];
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.remove(root)));
});

describe('AW source binding', () => {
  it('accepts explicit config for same-source Eval dependencies and binds their defaults', () => {
    const marketplace = {
      category: 'test', strict: true,
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }
    };
    const consumer = {
      rootDir: '/consumer', manifestPath: '/consumer/.agents-plugin/plugin.json', manifest: {
        name: 'consumer', platforms: ['codex'], marketplace, dependencies: ['provider'], config: normalizePluginConfigDefinition({
          schemaVersion: 5, fields: {
            selected: {
              type: 'string', default: 'native',
              valueRef: { plugin: 'provider', field: 'registry', key: 'key', include: ['native'] }
            }
          },
        }, 'config', { plugin: 'consumer', dependencies: ['provider'] }),
      }
    } as PluginMeta;
    const provider = {
      rootDir: '/provider', manifestPath: '/provider/.agents-plugin/plugin.json', manifest: {
        name: 'provider', platforms: ['codex'], marketplace, config: normalizePluginConfigDefinition({
          schemaVersion: 5, fields: {
            registry: {
              type: 'array', default: [], validation: { uniqueBy: 'key' }, items: {
                type: 'object', properties: { key: { type: 'string', required: true } }, additionalProperties: false,
              }
            },
          }
        }), artifacts: { configKeys: ['registry'] },
      }
    } as PluginMeta;
    const profile = { id: 'cross-reference', platform: 'codex' as const, scope: 'project' as const, plugins: [{ name: 'consumer', config: {} }] };
    const defaults = resolveEvalProfileBindingInput(profile, [consumer, provider]);
    expect(() => resolveEvalProfileBindingInput(profile, [consumer, provider], { consumer: { selected: 'remote' } }))
      .toThrow(/provider\/registry/u);
    const config = { consumer: { selected: 'remote' }, provider: { registry: [{ key: 'remote' }] } };
    const resolved = resolveEvalProfileBindingInput(profile, [consumer, provider], config);
    expect(resolved.profile).toMatchObject({ config });
    expect(resolved.materializationProfile.plugins).toContainEqual({
      name: 'provider', configByScope: { user: config.provider, project: config.provider },
    });
    expect(() => resolveEvalProfileBindingInput(profile, [consumer, provider], { foreign: { key: 'remote' } }))
      .toThrow(/dependency closure/u);
    const changed = structuredClone(provider);
    changed.manifest.config!.fields.registry!.default = [{ key: 'new-default' }];
    expect(resolveEvalProfileBindingInput(profile, [consumer, changed]).profile.inputDigest)
      .not.toBe(defaults.profile.inputDigest);
  });

  it('binds each fixed physical render scope without replacing shared user config with project config', () => {
    const plugin = {
      rootDir: '/fixture', manifestPath: '/fixture/.agents-plugin/plugin.json',
      manifest: {
        name: 'fixture', platforms: ['codex'],
        marketplace: {
          category: 'test', strict: true,
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }
        },
        config: {
          fields: {
            common: { type: 'string', required: true }, selected: { type: 'string', required: true },
            settings: { type: 'object', properties: { first: { type: 'string' }, second: { type: 'string' } }, additionalProperties: false },
          }
        },
      },
    } as PluginMeta;
    const profile = {
      id: 'selected', platform: 'codex' as const, scope: 'project' as const,
      plugins: [{ name: 'fixture', config: { common: 'base', selected: 'base', settings: { first: 'base', second: 'base' } } }],
      configByScope: {
        project: [{ name: 'fixture', config: { selected: 'project', settings: { first: 'project' } } }],
        user: [{ name: 'fixture', config: { selected: 'user' } }],
      },
    };
    const first = resolveEvalProfileBindingInput(profile, [plugin]);
    expect(first.materializationProfile).toEqual({
      id: 'selected', platform: 'codex', scope: 'project',
      plugins: [{
        name: 'fixture', configByScope: {
          user: {
            common: 'base', selected: 'user', settings: { first: 'base', second: 'base' },
          }, project: { common: 'base', selected: 'project', settings: { first: 'project' } }
        }
      }],
    });
    const shadowed = structuredClone(profile);
    shadowed.configByScope.user[0]!.config.selected = 'changed-user';
    expect(resolveEvalProfileBindingInput(shadowed, [plugin]).profile.inputDigest).not.toBe(first.profile.inputDigest);
    const changed = resolveEvalProfileBindingInput(profile, [plugin], { fixture: { selected: 'explicit' } });
    expect(changed.profile.inputDigest).not.toBe(first.profile.inputDigest);
    expect(changed.materializationProfile.plugins[0]!.configByScope.user!.selected).toBe('explicit');
  });

  it('reports a missing legacy receipt as incomplete', async () => {
    const root = await tempRoot();
    await expect(validateAwSourceBindingForWorkspace({
      bindingPath: path.join(root, 'aw-source-binding.json'),
      context: unusedContext,
      expectedSubject: { plugin: 'fixture' },
    })).resolves.toEqual({
      state: 'incomplete',
      binding: null,
      outputs: [],
      issues: [{ code: 'sourceBindingMissing', message: 'AW source binding receipt is missing.' }],
    });
  });

  it('rejects artifact paths outside the materialization root', async () => {
    const root = await tempRoot();
    await expect(writeAwSourceBinding({
      rootDir: root,
      preparation: preparation(),
      source: { kind: 'workspace', workspaceIdentity: 'fixture', sourceIdentity: digest },
      subject: { plugin: 'fixture' },
      profile: {
        kind: 'portable', id: 'generic-project', platform: 'generic', scope: 'project', inputDigest: digest,
      },
      artifacts: [{ kind: 'portable-skill', plugin: 'fixture', skill: 'fixture', path: '../outside' }],
    })).rejects.toThrow('safe relative POSIX path');
    await expect(fs.pathExists(path.join(root, 'aw-source-binding.json'))).resolves.toBe(false);
  });

  it('rejects a v1 receipt and tells the user to materialize it again', async () => {
    const root = await tempRoot();
    await fs.outputFile(
      path.join(root, 'skills', 'fixture', 'SKILL.md'),
      '---\nname: fixture\ndescription: fixture\n---\nBody.\n',
    );
    const written = await writeAwSourceBinding({
      rootDir: root,
      preparation: preparation(),
      source: { kind: 'workspace', workspaceIdentity: 'fixture', sourceIdentity: digest },
      subject: { plugin: 'fixture' },
      profile: {
        kind: 'portable', id: 'generic-project', platform: 'generic', scope: 'project', inputDigest: digest,
      },
      artifacts: [{ kind: 'portable-skill', plugin: 'fixture', skill: 'fixture', path: 'skills/fixture' }],
    });
    const receipt = await fs.readJson(written.bindingPath);
    expect(receipt.schemaVersion).toBe(2);
    receipt.schemaVersion = 1;
    const unsigned = { ...receipt };
    delete unsigned.finalDigest;
    receipt.finalDigest = `sha256:${crypto.createHash('sha256').update(canonicalJson(unsigned)).digest('hex')}`;
    await fs.writeJson(written.bindingPath, receipt);

    await expect(readAwSourceBinding(written.bindingPath)).rejects.toThrow(
      'schema version 1 is unsupported. Run "aw dev eval prepare" or "aw dev skill export" again.',
    );
    await expect(validateAwSourceBindingForWorkspace({
      bindingPath: written.bindingPath,
      context: unusedContext,
      expectedSubject: { plugin: 'fixture' },
    })).resolves.toMatchObject({
      state: 'invalid',
      binding: null,
      issues: [{
        code: 'sourceBindingInvalid',
        message: 'AW source binding schema version 1 is unsupported. '
          + 'Run "aw dev eval prepare" or "aw dev skill export" again.',
      }],
    });
  });

  // The renderer can omit a role whose stable component ID is not its logical name.
  it('round-trips named and unnamed omissions without accepting invalid name types', async () => {
    const root = await tempRoot();
    await fs.outputFile(path.join(root, 'skills/fixture/SKILL.md'), '---\nname: fixture\ndescription: Fixture.\n---\nBody.\n');
    const omitted: ComponentPreparationBinding['omitted'] = [
      { id: 'opaque-role', kind: 'agent', name: 'reviewer', reason: 'config-disabled' },
      { id: 'agent:optional', kind: 'agent', reason: 'not-offered' },
    ];
    const options = {
      rootDir: root,
      preparation: [{ ...preparation()[0]!, omitted }],
      source: { kind: 'workspace' as const, workspaceIdentity: 'fixture', sourceIdentity: digest },
      subject: { plugin: 'fixture' },
      profile: { kind: 'portable' as const, id: 'generic-project', platform: 'generic' as const, scope: 'project' as const, inputDigest: digest },
      artifacts: [{ kind: 'portable-skill' as const, plugin: 'fixture', skill: 'fixture', path: 'skills/fixture' }],
    };
    for (const name of [17, '', null]) {
      const invalid = { ...options, preparation: [{ ...options.preparation[0]!, omitted: [{ ...omitted[0]!, name }] }] };
      await expect(writeAwSourceBinding(invalid as unknown as typeof options)).rejects.toThrow('Source binding omission is invalid.');
    }
    const written = await writeAwSourceBinding(options);
    expect((await readAwSourceBinding(written.bindingPath)).preparation[0]!.omitted).toEqual(omitted);
  });

  it('does not accept editable approval fields in a receipt', async () => {
    const root = await tempRoot();
    await fs.outputFile(
      path.join(root, 'skills', 'fixture', 'SKILL.md'),
      '---\nname: fixture\ndescription: fixture\n---\nBody.\n',
    );
    const written = await writeAwSourceBinding({
      rootDir: root,
      preparation: preparation(),
      source: { kind: 'workspace', workspaceIdentity: 'fixture', sourceIdentity: digest },
      subject: { plugin: 'fixture' },
      profile: {
        kind: 'portable', id: 'generic-project', platform: 'generic', scope: 'project', inputDigest: digest,
      },
      artifacts: [{ kind: 'portable-skill', plugin: 'fixture', skill: 'fixture', path: 'skills/fixture' }],
    });
    const receipt = await fs.readJson(written.bindingPath);
    receipt.approved = true;
    await fs.writeJson(written.bindingPath, receipt);
    await expect(validateAwSourceBindingForWorkspace({
      bindingPath: written.bindingPath,
      context: unusedContext,
      expectedSubject: { plugin: 'fixture' },
    })).resolves.toMatchObject({
      state: 'invalid',
      binding: null,
      issues: [{ code: 'sourceBindingInvalid' }],
    });
  });

  it('binds pathPrepend fixture bytes without storing fixture details', async () => {
    const root = await tempRoot();
    const evalRoot = path.join(root, 'plugins', 'fixture', 'skills', 'fixture', 'evals');
    const manifestPath = path.join(evalRoot, 'manifest.json');
    const fixturePath = path.join(evalRoot, 'fixtures', 'bin', 'fixture-tool');
    const cases: SelectedCasesDocument = {
      version: 1,
      suite: {
        kind: 'conversation',
        unitUnderTest: 'fixture',
        runtime: { pathPrepend: ['fixtures/bin'] },
      },
      cases: [{
        id: 'selected',
        split: 'validation',
        tags: [],
        prompt: 'Run the fixture.',
        assertions: ['Uses the fixture.'],
        input: { pathPrepend: ['fixtures/bin'] },
      }],
    };
    await Promise.all([
      fs.outputJson(manifestPath, { version: 1 }),
      fs.outputJson(path.join(evalRoot, 'cases.json'), cases),
      fs.outputFile(fixturePath, '#!/bin/sh\necho first\n'),
    ]);
    await fs.chmod(fixturePath, 0o755);
    const options = {
      workspaceRoot: root,
      evalRoot,
      manifestPath,
      suite: { id: 'suite', kind: 'conversation' as const, cases: 'cases.json' },
      defaults: {},
      cases,
      corpusPaths: ['cases.json'],
      selection: { caseIds: ['selected'] },
      providerDigest: computeEvalProviderDigest('codex-conversation'),
    };
    const first = await resolveEvalSourceBindingInput(options);
    await fs.writeFile(fixturePath, '#!/bin/sh\necho second\n');
    const second = await resolveEvalSourceBindingInput(options);
    expect(second.input.fixturesDigest).not.toBe(first.input.fixturesDigest);
    expect(second.input.selectedCasesDigest).toBe(first.input.selectedCasesDigest);
    expect(Object.keys(first.input)).not.toContain('fixtures');
  });

  it('distinguishes local generic managedCommands from offline portable bindings during validation', async () => {
    const workspaceRoot = await tempRoot();
    const localOut = await tempRoot();
    const offlineOut = await tempRoot();
    const mismatchedOut = await tempRoot();
    await initializeCatalogWorkspace({ workspaceRoot });
    const pluginRoot = path.join(workspaceRoot, 'plugins', 'plain');
    await fs.outputJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4, name: 'plain', version: '1.0.0', description: 'Plain generic fixture.',
      marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      platforms: ['generic', 'codex'], skills: './skills',
    });
    await fs.outputFile(path.join(pluginRoot, 'README.md'), '# plain\n');
    await fs.outputFile(path.join(pluginRoot, 'skills', 'hello', 'SKILL.md'), '---\nname: hello\ndescription: Hello.\n---\nBody.\n');
    await fs.outputFile(path.join(pluginRoot, 'skills', 'hello', 'README.md'), '# hello\n');

    const context = await createAwSourceBindingWorkspaceValidationContext(workspaceRoot);
    const localProfile = await resolvePortableProfileBindingInput({
      plugins: context.workspace.plugins, pluginName: 'plain', platform: 'generic', scope: 'user', cwd: workspaceRoot, managedCommands: true,
    });
    const offlineProfile = await resolvePortableProfileBindingInput({
      plugins: context.workspace.plugins, pluginName: 'plain', platform: 'generic', scope: 'user', cwd: workspaceRoot,
    });
    expect(localProfile).toMatchObject({ kind: 'portable', managedCommands: true });
    expect(offlineProfile).not.toHaveProperty('managedCommands');
    expect(localProfile.inputDigest).not.toBe(offlineProfile.inputDigest);

    const makePrep = (managedCommands: boolean) => [{
      plugin: 'plain', platform: 'generic' as const, renderScope: 'user' as const,
      profileId: getQualifiedPlatformProfile('generic').id,
      capabilitiesDigest: artifactValueDigest(getAuthoringPlatformCapabilities('generic', 'user', { portable: true, managedCommands })),
      expectedDigest: digest, resourceDigest: digest, renderInputDigest: digest, outputs: [],
      components: [{ id: 'skill:hello', kind: 'skill' as const, name: 'hello', source: 'static' as const }], omitted: [], unmet: [],
    }];

    for (const [rootDir, profile, managed] of [
      [localOut, localProfile, true],
      [offlineOut, offlineProfile, false],
      [mismatchedOut, offlineProfile, true],
    ] as const) {
      await fs.copy(path.join(pluginRoot, 'skills', 'hello'), path.join(rootDir, 'skills', 'hello'));
      await writeAwSourceBinding({
        rootDir, source: context.source, subject: { plugin: 'plain' }, profile,
        preparation: makePrep(managed),
        artifacts: [{ kind: 'portable-skill', plugin: 'plain', skill: 'hello', path: 'skills/hello' }],
      });
    }

    await expect(validateAwSourceBindingForWorkspace({
      bindingPath: path.join(localOut, 'aw-source-binding.json'), context, expectedSubject: { plugin: 'plain' }, cwd: workspaceRoot,
    })).resolves.toMatchObject({ state: 'verified', issues: [] });
    await expect(validateAwSourceBindingForWorkspace({
      bindingPath: path.join(offlineOut, 'aw-source-binding.json'), context, expectedSubject: { plugin: 'plain' }, cwd: workspaceRoot,
    })).resolves.toMatchObject({ state: 'verified', issues: [] });
    await expect(validateAwSourceBindingForWorkspace({
      bindingPath: path.join(mismatchedOut, 'aw-source-binding.json'), context, expectedSubject: { plugin: 'plain' }, cwd: workspaceRoot,
    })).resolves.toMatchObject({
      state: 'drifted',
      issues: [expect.objectContaining({ code: 'sourceBindingProfileDrift' })],
    });

    await expect(writeAwSourceBinding({
      rootDir: offlineOut, source: context.source, subject: { plugin: 'plain' },
      profile: { ...offlineProfile, managedCommands: false } as unknown as typeof localProfile,
      preparation: makePrep(false),
      artifacts: [{ kind: 'portable-skill', plugin: 'plain', skill: 'hello', path: 'skills/hello' }],
    })).rejects.toThrow(/profile/u);
  });
});
