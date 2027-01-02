import path from 'node:path';
import fs from 'fs-extra';
import { expect, it } from 'vitest';

import { setTargets } from '../../src/intent/deployment-preferences.js';
import type { LifecycleData } from '../../src/commands/public-lifecycle-result.js';
import type { ProviderAssessment, RootTargetStatus } from '../../src/lifecycle/status-evaluator.js';
import type { CommandResult } from '../../src/output/public-result.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import { artifactValueDigest } from '../../src/utils/artifact-plan.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

// Test Value Gate: native delivery, status and no-op sync agree with the actual
// recipient files, including dynamically prepared agents and scope exclusions.
it.each([
  { target: 'copilot', scope: 'user', includesMain: false, hasRole: true, dynamicRules: false },
  { target: 'copilot', scope: 'user', includesMain: true, hasRole: false, dynamicRules: false },
  { target: 'grok', scope: 'project', includesMain: true, hasRole: true, dynamicRules: false },
  { target: 'grok', scope: 'project', includesMain: true, hasRole: false, dynamicRules: false },
  { target: 'grok', scope: 'user', includesMain: true, hasRole: false, dynamicRules: true },
  { target: 'grok', scope: 'project', includesMain: true, hasRole: false, dynamicRules: true },
  { target: 'grok', scope: 'project', includesMain: true, hasRole: true, dynamicRules: true },
] as const)('projects $target $scope instructions with main=$includesMain, role=$hasRole, and dynamic rules=$dynamicRules', async ({ target, scope, includesMain, hasRole, dynamicRules }) => {
  installNativeTestDiscovery({ platforms: [target], executable: process.execPath });
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = layout.fixtureCwd;
  const source = path.join(cwd, 'catalog');
  const host = resolvePlatformConfigRoot(target, { cwd, env });
  const trace = path.join(cwd, 'renderer-calls');
  const instruction = 'Keep the input unchanged.';
  const prompt = 'Review the input for correctness.';
  const runsRenderer = hasRole || dynamicRules;
  const mixed = dynamicRules && hasRole;
  const ruleNames = dynamicRules ? scope === 'project' ? ['preserve', 'read-only'] : ['preserve'] : [];
  const components = [
    ...ruleNames.map((name) => ({ id: `renderer-${name}`, name, kind: 'instruction',
      content: { title: 'Preserve input', content: instruction, coverage: ['main'] } })),
    ...(hasRole && !dynamicRules ? [{ id: 'renderer-reviewer', name: 'reviewer', kind: 'agent', content: { description: 'Review input.', prompt } }] : []),
  ];
  const unrelated = target === 'copilot'
    ? path.join(cwd, '.github', 'agents', 'reviewer.agent.md') : path.join(host, 'agents', 'reviewer.md');
  await fs.ensureDir(path.join(cwd, '.git'));
  await fs.outputFile(unrelated, 'A role from another scope.\n');
  await fs.outputFile(path.join(source, 'plugins/demo/render.mjs'), `
    import fs from 'node:fs';
    const { allowedOutputKinds } = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
    const components = ${JSON.stringify(components)};
    fs.appendFileSync(${JSON.stringify(trace)}, 'render\\n');
    console.log(JSON.stringify({ version: 3, components: components.filter(({ kind }) => allowedOutputKinds.includes(kind)), omitted: [], unmet: [] }));
  `);
  await createCatalogSnapshotFixture(source, 'demo', [], 'Instruction audience fixture.', (manifest) => {
    manifest.platforms = [target];
    if (mixed) manifest.extensions = { agents: [{ name: 'reviewer', description: 'Review input.', prompt }] };
    if (!dynamicRules) manifest.extensions = { instructions: [{ name: 'preserve', title: 'Preserve input', content: instruction,
      coverage: includesMain ? ['main', 'plugin-agents'] : ['plugin-agents'] }] };
    manifest.artifacts = { configKeys: [], scopes: [runsRenderer ? scope : scope === 'user' ? 'project' : 'user'] };
    manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
  });
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'local', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
  await setTargets({ cwd, env, scope: 'user' }, [target]);

  let marketplaceRoot: string | undefined;
  let marketplaceName: string | undefined;
  let registered = false;
  let nativeWrites = 0;
  let grokInventory: 'empty' | 'unreadable' | 'foreign' = 'empty';
  const grokPackage = path.join(cwd, '.grok/plugins/aw-local-demo');
  const foreignSource = path.join(cwd, 'foreign-plugin-source');
  const foreignRoot = path.join(host, 'installed-plugins/foreign-root');
  const nativeCliRunner = async ({ args }: NativeCliInvocation) => {
    let stdout = '';
    if (target === 'grok') {
      if (args.join(' ') === 'plugin list --json') {
        stdout = grokInventory === 'unreadable' ? '{broken' : JSON.stringify(grokInventory === 'foreign' ? [{
          name: 'demo', status: 'installed', repo_key: 'foreign-root', version: '1.0.0', path: foreignRoot, source: foreignSource,
        }] : []);
      } else if (args[0] === 'inspect') {
        const reportedPath = process.platform === 'win32' ? grokPackage.replace('\\plugins\\', '/plugins\\') : grokPackage;
        const activeRoot = grokInventory === 'foreign' ? foreignRoot : await fs.pathExists(grokPackage) ? reportedPath : undefined;
        stdout = JSON.stringify({ grokVersion: '1.0.77', projectRoot: scope === 'project' ? cwd : null, projectTrusted: true, skills: [], agents: [], mcpServers: [],
          plugins: activeRoot ? [{ name: 'demo', scope, path: activeRoot, enabled: true }] : [] });
      } else throw new Error(`Unexpected Grok request ${args.join(' ')}`);
    } else if (args.join(' ') === 'plugin marketplace list --json') {
      stdout = JSON.stringify(marketplaceRoot ? [{ name: marketplaceName, source: marketplaceRoot }] : []);
    } else if (args.join(' ') === 'plugin list --json') {
      const settings = await fs.readJson(path.join(host, 'settings.json')).catch(() => ({}));
      stdout = JSON.stringify(registered ? [{ name: 'demo', marketplace: marketplaceName, source: marketplaceRoot,
        enabled: settings.enabledPlugins?.[`demo@${marketplaceName}`] === true }] : []);
    } else if (args.slice(0, 3).join(' ') === 'plugin marketplace add') {
      marketplaceRoot = args[3]!;
      marketplaceName = (await fs.readJson(path.join(marketplaceRoot, '.github', 'plugin', 'marketplace.json'))).name;
      nativeWrites++;
    } else if (args.slice(0, 2).join(' ') === 'plugin install') {
      expect(args[2]).toBe(`demo@${marketplaceName}`);
      registered = true;
      nativeWrites++;
    } else throw new Error(`Unexpected Copilot request ${args.join(' ')}`);
    return { exitCode: 0, stdout, stderr: '' };
  };
  const invoke = (...args: string[]) => runCliEntry(['plugin', ...args, '--context', scope, '--json'],
    { cwd, env, nativeCliRunner, interactive: false });
  const aw = async (...args: string[]) => {
    const result = await invoke(...args);
    const value = result.parseJsonStdout<CommandResult>();
    expect(result.exitCode, JSON.stringify(value)).toBe(0);
    return value;
  };
  const componentIds = [...components.map(({ id }) => id), ...(mixed ? ['agent:reviewer'] : !dynamicRules ? ['instruction:preserve'] : [])];
  const expectComponents = (assessment: ProviderAssessment) => {
    const installedIds = assessment.deployments.flatMap(({ installedComponents }) => installedComponents.map(({ id }) => id));
    expect([...new Set(installedIds)].sort()).toEqual([...componentIds].sort());
  };
  const componentGaps = runsRenderer ? [] : [expect.objectContaining({ componentId: 'instruction:preserve', kind: 'instruction',
    requiredFeatures: [{ feature: 'instruction.coverage', values: ['plugin-agents'] }] })];
  const expectedRoot = { target, requirementScope: scope, summary: 'ready', satisfaction: 'satisfied',
    own: { alignment: { componentGaps } } };
  const expectedNode = { target, scope, postAssessment: { alignment: { outputHealth: 'intact', componentGaps } } };
  const checkNode = (data: LifecycleData) => {
    expect(data).toMatchObject({ remainingTargets: [], nodeResults: [expectedNode] });
    expectComponents(data.nodeResults[0]!.postAssessment!);
  };
  const checkStatus = (data: { inventory: Array<{ targetResults: RootTargetStatus[] }> }) => {
    expect(data).toMatchObject({ inSync: true, allSatisfied: true, inventory: [{ targetResults: [expectedRoot] }] });
    expectComponents(data.inventory[0]!.targetResults[0]!.own!);
  };
  const install = await aw('install', 'local/demo', '--scope', scope, '--yes');
  expect(install.status).toBe('success');
  checkNode(install.data as LifecycleData);
  const packageRoot = target === 'copilot' ? path.join(marketplaceRoot!, 'plugins', 'demo') : grokPackage;
  const roleFile = target === 'copilot' ? path.join(packageRoot, 'com.github.copilot', 'agents', 'aw-local-demo-reviewer.agent.md')
    : path.join(packageRoot, 'agents', 'aw-local-demo-reviewer.md');
  const grokRules = scope === 'user' ? path.join(host, 'rules') : path.join(cwd, '.grok/rules');
  const mainFile = target === 'copilot' ? path.join(packageRoot, 'com.github.copilot/rules/preserve.md')
    : path.join(grokRules, 'aw-local-demo-preserve.md');
  if (hasRole) {
    const body = await fs.readFile(roleFile, 'utf8');
    expect(body).toContain('name: "aw-local-demo-reviewer"');
    expect(body).toContain(dynamicRules ? `${prompt}\n` : `${prompt}\n\n${instruction}\n`);
  } else expect(await fs.pathExists(roleFile)).toBe(false);
  if (includesMain) expect(await fs.readFile(mainFile, 'utf8')).toContain(instruction);
  else expect(await fs.pathExists(mainFile)).toBe(false);
  if (dynamicRules && !hasRole) expect(await fs.pathExists(packageRoot)).toBe(false);

  const rendered = runsRenderer ? await fs.readFile(trace, 'utf8') : null;
  const writes = nativeWrites;
  const projectedFiles = [...(hasRole ? [roleFile] : []), ...(includesMain ? [mainFile] : []),
    ...ruleNames.slice(1).map((name) => path.join(grokRules, `aw-local-demo-${name}.md`))];
  const readFiles = () => Promise.all(projectedFiles.map(async (file) => ({ contents: await fs.readFile(file, 'utf8'), mtime: (await fs.stat(file)).mtimeMs })));
  const projected = await readFiles();
  const supplementDir = path.join(env.AW_HOME!, 'platforms', target, 'supplements');
  const records = dynamicRules && !hasRole ? await fs.readdir(supplementDir) : [];
  const supplementTimes = () => Promise.all(records.map(async (name) => (await fs.stat(path.join(supplementDir, name))).mtimeMs));
  const previousEvidenceTimes = await supplementTimes();
  const status = await aw('status');
  expect(status.data.targetCounts).toMatchObject({ unit: 'target', ready: 1, unconfirmed: 0 });
  checkStatus(status.data as Parameters<typeof checkStatus>[0]);
  if (runsRenderer) {
    expect(await fs.readFile(trace, 'utf8')).toBe(rendered);
  } else expect(await fs.pathExists(trace)).toBe(false);

  const sync = await aw('sync', 'local/demo', '--yes');
  expect(sync.status).toBe('success');
  expect(sync.data).toMatchObject({ changes: { outputs: 'none' } });
  checkNode(sync.data as LifecycleData);
  expect(nativeWrites).toBe(writes);
  expect(await readFiles()).toEqual(projected);
  expect(await supplementTimes()).toEqual(previousEvidenceTimes);
  expect(await fs.readFile(unrelated, 'utf8')).toBe('A role from another scope.\n');

  let supplementRecord: string | undefined;
  if (dynamicRules && !hasRole) {
    const records = path.join(env.AW_HOME!, 'platforms', target, 'empty-state');
    const [recordName] = await fs.readdir(records);
    const record = path.join(records, recordName!);
    const evidence = await fs.readFile(record);
    await fs.remove(record);
    const unconfirmed = await invoke('status');
    expect(unconfirmed.exitCode).toBe(3);
    expect(unconfirmed.parseJsonStdout<CommandResult>().data).toMatchObject({ targetCounts: { unit: 'target', unconfirmed: 1 },
      inSync: null, allSatisfied: null, inventory: [{ targetResults: [{ summary: 'unconfirmed' }] }] });
    if (scope === 'user') {
      const recovered = await aw('sync', 'local/demo', '--yes');
      expect(recovered.data).toMatchObject({ remainingTargets: [], changes: { outputs: 'none' } });
      expect(await fs.readFile(record)).toEqual(evidence);
      expect((await aw('status')).data).toMatchObject({ inSync: true, allSatisfied: true });
      expect(nativeWrites).toBe(writes);
      grokInventory = 'unreadable';
      const unreadable = (await invoke('status')).parseJsonStdout<CommandResult>();
      expect(unreadable.data).toMatchObject({ inSync: null, allSatisfied: null, inventory: [{ targetResults: [{
        own: { deployments: [{ registration: 'unknown' }], alignment: { issues: expect.arrayContaining([
          expect.objectContaining({ code: 'nativeObservationFailed' }),
        ]) } },
      }] }] });
      grokInventory = 'foreign';
      const foreignFile = path.join(foreignRoot, 'foreign.txt');
      await fs.outputFile(foreignFile, 'Foreign installation.\n');
      const foreign = (await invoke('status')).parseJsonStdout<CommandResult>();
      expect(foreign.data).toMatchObject({ inSync: false, allSatisfied: false, inventory: [{ targetResults: [{
        summary: 'blocked', blockerCodes: ['deploymentOwnershipConflict'],
        own: { deployments: [{ package: 'absent', ownership: 'absent', registration: 'present',
          platformObservation: { after: { ownership: 'foreign' } } }], alignment: { outputHealth: 'conflict' } },
      }] }] });
      expect(await fs.readFile(foreignFile, 'utf8')).toBe('Foreign installation.\n');
      expect(await readFiles()).toEqual(projected);
      grokInventory = 'empty';
    } else {
      await fs.writeFile(record, evidence);
      supplementRecord = path.join(env.AW_HOME!, 'platforms', target, 'supplements', recordName!);
      const complete = await fs.readJson(supplementRecord);
      const { bindingId, inputDigest, outputs: legacyOutputs } = complete;
      await fs.writeJson(supplementRecord, { schemaVersion: 1, bindingId, inputDigest, outputs: legacyOutputs });
      checkStatus((await aw('status')).data as Parameters<typeof checkStatus>[0]);
      for (const outputs of [[], complete.outputs.filter(({ id }: { id: string }) => id === 'renderer-read-only')]) {
        await fs.writeJson(supplementRecord, { ...complete, outputs });
        const damaged = await invoke('status');
        expect(damaged.exitCode).toBe(3);
        expect(damaged.parseJsonStdout<CommandResult>().data).toMatchObject({ inSync: null, allSatisfied: null,
          inventory: [{ targetResults: [{ summary: 'unconfirmed' }] }] });
      }
      const repaired = await aw('sync', 'local/demo', '--yes');
      expect(repaired.data).toMatchObject({ changes: { outputs: 'none' } });
      checkNode(repaired.data as LifecycleData);
      checkStatus((await aw('status')).data as Parameters<typeof checkStatus>[0]);
      const oldProof = JSON.parse(evidence.toString('utf8'));
      delete oldProof.deliveryDigest;
      delete oldProof.installedComponentIds;
      await fs.writeJson(record, { ...oldProof, deliveryDigest: artifactValueDigest(oldProof) });
      const oldStatus = (await invoke('status')).parseJsonStdout<CommandResult>();
      expect(oldStatus.data).toMatchObject({ inSync: null, allSatisfied: null, inventory: [{ targetResults: [{ summary: 'unconfirmed' }] }] });
      const refreshed = await aw('sync', 'local/demo', '--yes');
      expect(refreshed.data).toMatchObject({ changes: { outputs: 'none' } });
      checkNode(refreshed.data as LifecycleData);
      expect((await aw('status')).data).toMatchObject({ inSync: true, allSatisfied: true });
      expect(await readFiles()).toEqual(projected);
    }
  }
  if (mixed) {
    const records = path.join(env.AW_HOME!, 'platforms', target, 'supplements');
    const [recordName] = await fs.readdir(records);
    supplementRecord = path.join(records, recordName!);
    const complete = await fs.readJson(supplementRecord);
    await fs.writeJson(supplementRecord, { ...complete, outputs: complete.outputs.filter(({ id }: { id: string }) => id !== 'renderer-preserve') });
    await fs.remove(mainFile);
    const beforeStatus = await fs.readFile(trace, 'utf8');
    const damaged = await invoke('status');
    expect(damaged.exitCode, damaged.stdout).toBe(3);
    expect(damaged.parseJsonStdout<CommandResult>().data).toMatchObject({ targetCounts: { unit: 'target', unconfirmed: 1 },
      inSync: null, allSatisfied: null, inventory: [{ targetResults: [{ summary: 'unconfirmed',
        own: { alignment: { inputMatch: 'unverifiable' }, deployments: [{ package: 'present', integrity: 'intact',
          installedComponents: [expect.objectContaining({ id: 'agent:reviewer', presence: 'present' })],
          supplements: [{ kind: 'instruction', integrity: 'unverifiable' }],
        }] },
      }] }] });
    expect(await fs.readFile(trace, 'utf8')).toBe(beforeStatus);
    const repaired = await aw('sync', 'local/demo', '--yes');
    expect(repaired.data).toMatchObject({ changes: { outputs: 'changed' } });
    checkNode(repaired.data as LifecycleData);
    expect(await fs.readFile(mainFile, 'utf8')).toContain(instruction);
    checkStatus((await aw('status')).data as Parameters<typeof checkStatus>[0]);
  }
  if (runsRenderer) {
    const lostFile = dynamicRules ? mainFile : roleFile;
    await fs.remove(lostFile);
    const afterLoss = await aw('status');
    expect(afterLoss.data, JSON.stringify(afterLoss)).toMatchObject({
      targetCounts: { unit: 'target', ...(hasRole ? { damaged: 1 } : { notInstalled: 1 }) },
      inSync: false, allSatisfied: false, inventory: [{ targetResults: [{ summary: hasRole ? 'damaged' : 'not-installed',
        own: { alignment: { outputHealth: hasRole ? 'damaged' : 'missing', componentGaps: [] } },
      }] }] });
    if (dynamicRules) {
      await fs.outputFile(lostFile, 'Foreign rule.\n');
      const foreign = await invoke('status');
      expect(foreign.parseJsonStdout<CommandResult>().data).toMatchObject({ targetCounts: { unit: 'target', blocked: 1 },
        inSync: false, allSatisfied: false, inventory: [{ targetResults: [{ summary: 'blocked',
          own: { alignment: { outputHealth: 'conflict' } },
        }] }] });
      if (supplementRecord) {
        const complete = await fs.readJson(supplementRecord);
        await fs.writeJson(supplementRecord, { ...complete, outputs: [] });
        const unconfirmedForeign = await invoke('status');
        expect(unconfirmedForeign.parseJsonStdout<CommandResult>().data).toMatchObject({ inSync: null, allSatisfied: null });
        const failedRepair = (await invoke('sync', 'local/demo', '--yes')).parseJsonStdout<CommandResult>();
        expect(failedRepair.status).not.toBe('success');
        expect(failedRepair.data).toMatchObject({ remainingTargets: [{ pluginId: 'local/demo', target, scope }] });
        expect(await fs.readFile(lostFile, 'utf8')).toBe('Foreign rule.\n');
      }
    }
  }
});
