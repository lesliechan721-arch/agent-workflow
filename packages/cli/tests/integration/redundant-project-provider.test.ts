import path from 'node:path';
import fs from 'fs-extra';
import { expect, it } from 'vitest';

import type { PluginMeta } from '../../src/types.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { executeRecovery, prepareRecovery } from '../../src/lifecycle/operation.js';
import { resolveIntentPath } from '../../src/intent/intent-store.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { git } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { createNativeDependencyCatalog } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function installAcrossScopes(asDependency = false) {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(layout.fixtureCwd);
  await git(cwd, ['init', '--quiet']);
  installNativeTestDiscovery({ platforms: ['opencode'], executable: process.execPath });
  const catalog = path.join(cwd, 'catalog');
  const names = asDependency ? ['provider', 'root', 'parent'] : ['provider', 'root'];
  for (const name of names) {
    await fs.outputFile(path.join(catalog, 'plugins', name, 'skills', name + '-skill', 'README.md'), name + ' skill.\n');
  }
  await fs.outputFile(path.join(catalog, 'plugins/root/render.mjs'), `
import fs from 'node:fs';
const { allowedOutputKinds, config } = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
const skill = '---\\nname: configured\\ndescription: Configured.\\n---\\n' + config.values.mode + '\\n';
console.log(JSON.stringify({
  version: 3, omitted: [], unmet: [],
  components: allowedOutputKinds.includes('skill') ? [{ id: 'configured', kind: 'skill', name: 'configured',
    content: { files: { 'SKILL.md': { text: skill } } } }] : [],
}));
`);
  await createNativeDependencyCatalog(catalog, [
    { name: 'provider', configureManifest(manifest) { manifest.platforms = ['opencode']; } },
    { name: 'root', dependencies: ['provider'], configureManifest(manifest) {
      manifest.platforms = ['opencode'];
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'original' } } };
      manifest.artifacts = { configKeys: ['mode'] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
    } },
    ...(asDependency ? [{ name: 'parent', dependencies: ['root'], configureManifest: (manifest: PluginMeta['manifest']) => {
      manifest.platforms = ['opencode'];
    } }] : []),
  ]);
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] } });
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env, impactConfirmed: true });
  await setTargets({ cwd, env, scope: 'user' }, ['opencode']);
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env });
  const root = asDependency ? 'parent' : 'root';
  for (const [plugin, scope] of [[root, 'project'], ['provider', 'user']] as const) {
    const installed = await run('install', `local/${plugin}`, '--scope', scope, '--context', scope, '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
  }

  const projectCopy = path.join(cwd, '.opencode/plugins/aw-local-provider');
  const renderedSkill = path.join(cwd, '.opencode/plugins/aw-local-root/skills/configured/SKILL.md');
  const userCopy = path.join(env.XDG_CONFIG_HOME!, 'opencode/plugins/aw-local-provider');
  const intentPath = await resolveIntentPath({ cwd, env, scope: 'project' });
  expect(await fs.pathExists(projectCopy)).toBe(true);
  expect(await fs.readFile(renderedSkill, 'utf8')).toContain('original');
  return { cwd, env, run, projectCopy, renderedSkill, intentPath, userCopy };
}

// Test Value Gate: an existing Project provider can be removed after the verified User replacement takes over.
it.each(['install', 'config apply', 'config set --apply', 'config apply on a dependency'] as const)('%s retires a redundant Project provider', async (operation) => {
  const { run, projectCopy, renderedSkill, intentPath, userCopy } = await installAcrossScopes(operation === 'config apply on a dependency');
  const before = await fs.readFile(intentPath);
  const setConfig = ['config', 'set', 'local/root', 'mode', '--context', 'project', '--value-json', '"updated"'];
  if (operation === 'config apply' || operation === 'config apply on a dependency') {
    const saved = await run(...setConfig);
    expect(saved.exitCode, saved.stdout).toBe(0);
  }
  const args = operation === 'install' ? ['install', 'local/root', '--scope', 'project', '--context', 'project']
    : operation === 'config set --apply' ? [...setConfig, '--apply'] : ['config', 'apply', 'local/root', '--context', 'project'];
  const result = await run(...args, '--yes');
  expect(result.exitCode, result.stdout).toBe(0);
  expect(await fs.pathExists(projectCopy)).toBe(false);
  expect(await fs.pathExists(userCopy)).toBe(true);
  expect(await fs.readFile(renderedSkill, 'utf8')).toContain(operation === 'install' ? 'original' : 'updated');
  expect(await fs.readFile(intentPath)).toEqual(before);
});

// Test Value Gate: identical declarations with different file bytes invalidate the reviewed retirement.
it('keeps the Project provider if the reviewed declarations file changes', async () => {
  const { cwd, env, projectCopy, intentPath } = await installAcrossScopes();
  const reviewed = await prepareRecovery('install', ['local/root'], {
    cwd, env, cliVersion: '1.0.0', scope: 'project', context: 'project',
  });
  try {
    await fs.appendFile(intentPath, '\n');
    expect(await executeRecovery(reviewed, { yes: true })).toMatchObject({
      ok: false, outputsMayHaveChanged: false,
      blockers: expect.arrayContaining([expect.objectContaining({ code: 'operationReviewStale' })]),
    });
    expect(await fs.pathExists(projectCopy)).toBe(true);
  } finally {
    await reviewed.context.dispose();
  }
});

it('refreshes a retained Project output after its requirement has been removed', async () => {
  const { run, projectCopy, renderedSkill, intentPath, userCopy } = await installAcrossScopes();
  const removed = await run('remove', 'local/root', '--only', 'requirements', '--scope', 'project', '--yes');
  expect(removed.exitCode, removed.stdout).toBe(0);
  const before = await fs.readFile(intentPath);
  const saved = await run('config', 'set', 'local/root', 'mode', '--context', 'project', '--value-json', '"updated"');
  expect(saved.exitCode, saved.stdout).toBe(0);
  const result = await run('config', 'apply', 'local/root', '--context', 'project', '--yes');
  expect(result.exitCode, result.stdout).toBe(0);
  expect(await fs.pathExists(projectCopy)).toBe(false);
  expect(await fs.pathExists(userCopy)).toBe(true);
  expect(await fs.readFile(renderedSkill, 'utf8')).toContain('updated');
  expect(await fs.readFile(intentPath)).toEqual(before);
});
