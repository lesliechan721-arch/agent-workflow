import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { repoRoot, sha256 } from './native-platform-runtime.mjs';
import { installReceiptCodes, nativePath, readInstalled, targetOf, nativePackage, checkSettled, runGrokCommand, grokUserRegistration } from './native-platform-public-state.mjs';
import { addOfficialCatalog, officialSource } from './native-platform-shipped-git.mjs';
import { resolveFrozenPublicAwPackage } from './native-platform-public-process.mjs';

const manifestFile = '.agents-plugin/plugin.json';
// Candidate plugins own no native roles (all deliver Skills and/or main-session instructions only).
const candidateRoleSkills = { 'agent-subagent': {},
  'agent-explore': {}, 'agent-advisor': {} };
function readOfficialPluginSkills(pluginName) {
  const skillsDir = path.join(repoRoot, 'plugins', pluginName, 'skills');
  const skills = fsSync.readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isDirectory()) return false;
      const skillMd = path.join(skillsDir, entry.name, 'SKILL.md');
      return fsSync.lstatSync(skillMd, { throwIfNoEntry: false })?.isFile() ?? false;
    })
    .map((entry) => entry.name)
    .sort();
  assert(skills.length > 0, `Expected non-empty skills for plugin ${pluginName} at ${skillsDir}`);
  return skills;
}

export const shippedDynamicPlugins = {
  'agent-subagent': { skills: readOfficialPluginSkills('agent-subagent'), instructions: [], roles: [] },
  'agent-explore': { skills: readOfficialPluginSkills('agent-explore'), instructions: ['explore-facts-trigger'], roles: [] },
  'agent-advisor': { skills: readOfficialPluginSkills('agent-advisor'), instructions: ['consult-advisor-trigger'], roles: [] },
  'agent-orchestrate': { skills: readOfficialPluginSkills('agent-orchestrate'), instructions: [], roles: [] },
  'dev-workflow': { skills: readOfficialPluginSkills('dev-workflow'), instructions: [], roles: [] },
};
// Immutable historical beta.76 source, bound to the digest below; not a current plugin set.
const frozenRoleSkills = { 'agent-subagent': { subagent: 'skills/spawn-subagent/assets/task-instructions.md' },
  'codex-enhance': { 'codex-explore': 'skills/codex-explore/assets/explore-instructions.md',
    'codex-advisor': 'skills/codex-advisor/assets/advisor-instructions.md' } };
export const rolePlatform = platform => !['generic', 'opencode'].includes(platform);

function authoredSkillMarker(skill, label) {
  // Platform projections can translate frontmatter and command bindings.
  // Read back an authored body line at the actual native publication path.
  const body = /^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]+)$/u.exec(skill)?.[1];
  const authored = body?.split(/\r?\n/u).find(line => line.trim() && !line.includes('{{') && !line.includes('<!--'));
  assert(authored, label + ' must have an authored body');
  return authored;
}

async function readGrokPersonalCopies(ctx, providers) {
  const workspace = await fs.realpath(path.join(ctx.env.AW_HOME, 'runtime', 'user'));
  const rows = JSON.parse(await runGrokCommand(ctx.env, workspace, ['plugin', 'list', '--json']));
  const installedRoot = await fs.realpath(path.join(ctx.env.GROK_HOME, 'installed-plugins'));
  const copies = [];
  for (const { id, source, skills, files } of providers) {
    const registration = grokUserRegistration(rows, ctx.env, id.split('/')[1], source);
    const directory = await fs.realpath(registration.path);
    assert.equal(path.relative(installedRoot, directory), registration.key);
    const actual = await Promise.all(skills.map(name => readInstalled(ctx, nativePath(ctx, { id }, 'skill', directory, name), name)));
    assert.deepEqual(actual.map(file => file.sha256), files.map(file => file.sha256));
    copies.push({ pluginId: id, key: registration.key, files: actual });
  }
  return copies;
}

// Install across scopes before any explicit Project request for either dependency.
// A green receipt alone cannot detect a second native package shadowing User.
export async function qualifyProjectDependencies(ctx, report) {
  const catalog = await addOfficialCatalog(ctx);
  const names = ['agent-content-toolkit', 'agent-skill-toolkit', 'aw-development-toolkit'];
  const ids = names.map(name => `${officialSource}/${name}`);
  const [content, skills, root] = ids;
  const manifest = JSON.parse(await fs.readFile(path.join(catalog, 'catalog-manifest.json'), 'utf8'));
  for (const entry of manifest.entries) ctx.dependencies.set(`${officialSource}/${entry.name}`,
    entry.dependencies.map(name => name.includes('/') ? name : `${officialSource}/${name}`));
  assert.deepEqual(ctx.dependencies.get(skills), [content]);
  assert.deepEqual([...ctx.dependencies.get(root)].sort(), [content, skills]);

  const install = (id, scope) => ctx.aw(['plugin', 'install', id, '--scope', scope, '--context', scope, '--target', ctx.platform, '--yes']);
  const user = { ...ctx, scope: 'user' };
  const personal = await install(skills, 'user');
  const providers = [];
  for (const [id, expected] of [
    [content, readOfficialPluginSkills('agent-content-toolkit')],
    [skills, readOfficialPluginSkills('agent-skill-toolkit')],
  ]) {
    const target = targetOf(personal, user, id);
    const directory = ctx.platform === 'antigravity' ? path.join(ctx.env.HOME, '.gemini/config/plugins', id.split('/')[1]) : nativePackage(target);
    const files = await Promise.all(expected.map(name => readInstalled(ctx, nativePath(user, { id }, 'skill', directory, name), name)));
    providers.push({ id, source: directory, skills: expected, files });
  }
  const personalFiles = providers.flatMap(provider => provider.files);
  const grokPersonal = ctx.platform === 'grok' ? await readGrokPersonalCopies(user, providers) : undefined;
  const project = await install(root, 'project');
  const rootTarget = targetOf(project, ctx, root);
  assert.equal(rootTarget.execution, 'applied');
  const projectRoot = project.data.rootResults.find(row => row.pluginId === root && row.target === ctx.platform && row.requirementScope === 'project');
  const providersById = new Map(projectRoot.dependencies.map(row => [row.pluginId, row]));
  const providerRows = [content, skills].map(id => {
    const row = providersById.get(id);
    assert.equal(row?.kind, 'bound', id + ': missing bound dependency');
    assert.equal(row.providerScope, 'user', id + ': redundant Project dependency');
    return row;
  });
  const expectedNames = readOfficialPluginSkills('aw-development-toolkit');
  if (ctx.platform === 'antigravity') assert.equal(nativePackage(rootTarget), path.join(ctx.project, '.agents/plugins/aw-development-toolkit'));
  const rootFiles = [];
  for (const name of expectedNames) rootFiles.push(await readInstalled(ctx,
    nativePath(ctx, { id: root }, 'skill', nativePackage(rootTarget), name), name));
  const namespace = { antigravity: '.agents', generic: '.agents', pi: '.pi', grok: '.grok',
    opencode: '.opencode', codex: '.codex', claude: '.claude', copilot: '.github' }[ctx.platform];
  const publicRoot = path.join(ctx.project, namespace);
  const files = await fs.readdir(publicRoot, { recursive: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const projectFiles = files.filter(file => path.basename(file) === 'SKILL.md').map(file => path.join(namespace, file)).sort();
  const shared = ['codex', 'claude', 'copilot'].includes(ctx.platform);
  const expectedProjectFiles = shared ? [] : rootFiles.map(file => path.relative(ctx.project, path.resolve(ctx.root, file.path))).sort();
  assert.deepEqual(projectFiles, expectedProjectFiles, 'The project should contain only the requested plugin’s skill files.');

  const status = await ctx.aw(['plugin', 'status', '--context', 'project']);
  checkSettled(status);
  assert.equal(targetOf(status, ctx, root).summary, 'ready');
  const sync = await ctx.aw(['plugin', 'sync', root, '--context', 'project', '--target', ctx.platform, '--yes']);
  assert.deepEqual(sync.data.remainingTargets, []);
  assert.equal(targetOf(sync, ctx, root).execution, 'no-op');
  assert(sync.data.nodeResults.every(row => row.execution === 'no-op'), 'A second sync must leave the installation in place.');
  for (const file of personalFiles) assert.equal(sha256(await fs.readFile(path.join(ctx.root, file.path))), file.sha256);
  report.inheritance = { userRoot: skills, projectRoot: root, personalFiles, projectFiles, rootFiles,
    providers: providerRows.map(({ pluginId, providerScope }) => ({ pluginId, providerScope })),
    inSync: status.data.inSync, sync: sync.data.nodeResults.map(({ pluginId, execution }) => ({ pluginId, execution })) };
  if (grokPersonal) {
    // A Project publication hides the matching User source. Retirement reveals it again.
    const explicit = await ctx.aw(['plugin', 'install', content, skills, '--scope', 'project', '--context', 'project', '--target', 'grok', '--yes']);
    const copies = [];
    for (const { id, skills: names, files } of providers) {
      const target = targetOf(explicit, ctx, id);
      assert.equal(target.execution, 'applied');
      const directory = nativePackage(target);
      assert.equal(path.dirname(directory), path.join(publicRoot, 'plugins'));
      const installed = await Promise.all(names.map(name => readInstalled(ctx, nativePath(ctx, { id }, 'skill', directory, name), name)));
      assert.deepEqual(installed.map(file => file.sha256), files.map(file => file.sha256));
      copies.push({ directory, files: installed });
    }
    assert.deepEqual(await readGrokPersonalCopies(user, providers), grokPersonal);
    await ctx.aw(['plugin', 'remove', content, skills, '--only', 'requirements', '--scope', 'project', '--context', 'project', '--yes']);
    for (const file of copies.flatMap(copy => copy.files)) assert.equal(sha256(await fs.readFile(path.join(ctx.root, file.path))), file.sha256);
    const pending = await ctx.aw(['plugin', 'status', root, '--context', 'project']);
    assert.deepEqual(pending.diagnostics.filter(item => item.code === 'projectSkillDuplicatePending').map(item => item.subject.pluginId).sort(), [content, skills].sort());
    const cleaned = await ctx.aw(['plugin', 'sync', '--context', 'project', '--target', 'grok', '--yes']);
    assert.deepEqual(cleaned.data.remainingTargets, []);
    for (const copy of copies) await assert.rejects(fs.stat(copy.directory), { code: 'ENOENT' });
    for (const file of [...personalFiles, ...rootFiles]) assert.equal(sha256(await fs.readFile(path.join(ctx.root, file.path))), file.sha256);
    assert.deepEqual(await readGrokPersonalCopies(user, providers), grokPersonal);
    checkSettled(await ctx.aw(['plugin', 'status', '--context', 'project']));
    report.inheritance.grokUserCopies = grokPersonal;
    report.inheritance.explicitProjectBatch = copies.flatMap(copy => copy.files);
    report.inheritance.retiredProjectDependencies = [content, skills];
  }
}

export async function qualifyCatalog(ctx, report, catalog, frozen) {
  const roleSkills = frozen ? frozenRoleSkills : candidateRoleSkills;
  const snapshot = await fs.readFile(path.join(catalog, 'catalog-manifest.json'));
  const metadata = JSON.parse(snapshot);
  const label = frozen ? 'frozen' : 'candidate';
  if (frozen) assert.equal(sha256(snapshot), '95b7be92ed40dc2068227c29459963bcb0170446e10646bc650d08a45c9e6b1f',
    'Frozen expectations refer to published catalog beta.76 at 2d866d18.');
  const local = path.join(ctx.root, label);
  await fs.cp(catalog, local, { recursive: true, filter: file => path.relative(catalog, file) !== '.git' });
  const marker = path.join(local, '.aw-generated.json');
  try {
    await fs.access(marker);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    assert(!frozen, 'A frozen release must carry its original catalog identity');
    const identity = 'sha256:' + sha256('native-component-qualification');
    await fs.writeFile(marker, JSON.stringify({ schemaVersion: 1, kind: 'catalog', workspaceIdentity: identity, sourceIdentity: identity }));
  }
  const catalogId = 'qualification-official';
  for (const entry of metadata.entries) ctx.dependencies.set(catalogId + '/' + entry.name,
    entry.dependencies.map(name => name.includes('/') ? name : catalogId + '/' + name));
  await ctx.aw(['source', 'add', catalogId, '--path', local, '--primary', '--no-auto-check', '--yes']);
  await ctx.aw(['source', 'sync', catalogId, '--yes']);
  const active = JSON.parse(await fs.readFile(path.join(ctx.env.AW_HOME, 'catalog-state.json'), 'utf8')).sources[catalogId].active;
  report.catalog = { kind: label, version: metadata.catalogVersion, manifestSha256: sha256(snapshot), active,
    config: frozen ? 'isolated historical defaults' : 'isolated zero-config defaults', plugins: Object.fromEntries(Object.keys(roleSkills).map(name => {
      const plugin = metadata.entries.find(entry => entry.name === name);
      return [name, { version: plugin.version, artifactDigest: plugin.artifactDigest }];
    })) };
  const roots = Object.keys(roleSkills);
  const ids = roots.map(plugin => catalogId + '/' + plugin);
  const request = ['plugin', 'install', ...ids, '--scope', ctx.scope, '--target', ctx.platform, '--yes'];
  let baseline = ctx.result;
  if (frozen) {
    // The candidate rejects the retired command manifest before recording demand.
    // Establish the historical state with a released CLI, then upgrade with the candidate.
    const rejected = await ctx.result(request);
    assert.equal(rejected.exitCode, 3);
    assert.equal(rejected.value.status, 'blocked');
    assert.deepEqual(rejected.value.data.requirements, { state: 'absent', roots: [] });
    assert.deepEqual(rejected.value.data.nodeResults, []);
    const diagnostics = rejected.value.diagnostics.map(item => item.code);
    assert(diagnostics.includes('sourceUnavailable'));
    const historical = resolveFrozenPublicAwPackage(process.env.AW_QUALIFICATION_FROZEN_CLI_ROOT);
    baseline = args => ctx.result(args, ctx.project, undefined, historical.entry, historical.root);
    report.catalog.baselineCli = historical.version;
    report.catalog.candidateInstall = { status: rejected.value.status, exitCode: rejected.exitCode, diagnostics };
  }
  const installation = await baseline(request);
  // This baseline explicitly executes a released CLI against the frozen catalog.
  const installNodes = frozen ? installation.value.data.targetResults : installation.value.data.nodeResults;
  const expectsFrozenFailure = frozen && ctx.platform !== 'codex';
  report.install = { exitCode: installation.exitCode, ...(installation.failure && !expectsFrozenFailure ? installation.failure.awReceipt : {
    status: installation.value.status, targets: installNodes?.map(target => ({ pluginId: target.pluginId,
      execution: target.execution, blockerCodes: target.blockerCodes, gaps: target.componentGaps,
      plans: (target.deploymentPlans ?? []).map(plan => ({
        expected: plan.expected, actual: target.deploymentReceipts?.find(r => r.bindingId === plan.bindingId)?.after.components })) })),
  }) };
  const observation = await baseline(['plugin', 'status', '--context', ctx.scope]);
  if (!expectsFrozenFailure) {
    assert.equal(installation.exitCode, 0, 'Shipped role plugin installation failed.');
    assert.equal(observation.exitCode, 0, 'Shipped role plugin status failed.');
    if (frozen) {
      assert.equal(observation.value.data.inSync, true);
      assert.equal(observation.value.data.allSatisfied, true);
      assert.equal(observation.value.data.counts.pending, 0);
    } else checkSettled(observation.value);
  } else {
    assert.equal(metadata.release.state, 'published');
    assert.equal(installation.exitCode, 4, 'The frozen scheduling Skill reports a genuine unmet dependency.');
    assert.equal(installation.value.status, 'partial');
    assert(installation.value.diagnostics.some(item => item.code === 'platformComponentsUnmet' && item.severity === 'error'));
    assert(installation.value.data.remainingTargets.length > 0);
  }
  report.readOnlyStatus = { exitCode: observation.exitCode, status: observation.value.status, ...(frozen ? { counts: observation.value.data.counts } : { targetCounts: observation.value.data.targetCounts, rootCounts: observation.value.data.rootCounts }),
    inSync: observation.value.data.inSync, allSatisfied: observation.value.data.allSatisfied };
  const status = observation.value;
  for (const [plugin, roles] of Object.entries(roleSkills)) {
    const entry = metadata.entries.find(entry => entry.name === plugin);
    const id = catalogId + '/' + plugin;
    const matchesScope = row => row.pluginId === id && row.target === ctx.platform && row.scope === ctx.scope;
    const target = frozen ? status.data.inventory.flatMap(item => item.targetResults).find(matchesScope) : targetOf(status, ctx, id);
    const installedTarget = frozen ? installNodes.find(matchesScope) : targetOf(installation.value, ctx, id);
    assert(target && installedTarget, id + ': missing status or lifecycle target');
    const gaps = installedTarget.componentGaps ?? [];
    if (frozen && ctx.platform !== 'codex' && (plugin === 'codex-enhance' || ctx.platform !== 'claude')) {
      const missingSkills = gaps.filter(gap => gap.providerPluginId === id && gap.kind === 'skill');
      const names = plugin === 'agent-subagent' ? ['spawn-subagent'] : Object.keys(roles).sort();
      assert.deepEqual(missingSkills.map(gap => gap.name).sort(), names);
      assert(missingSkills.every(gap => gap.reasonCode === 'dependency-unmet' && !gap.requiredFeatures.length));
    }
    const roleGaps = gaps.filter(gap => gap.providerPluginId === id && gap.kind === 'agent');
    const expectRoles = rolePlatform(ctx.platform) && (!frozen || ctx.platform === 'codex');
    const packageRoot = nativePackage(target);
    const installed = [];
    for (const [name, sourcePath] of Object.entries(roles)) {
      const gap = roleGaps.find(row => row.name === name);
      if (expectRoles) {
        assert(!gap, id + '/' + name + ' cannot be counted solely as a gap');
        const prompt = await fs.readFile(path.join(catalog, entry.source, sourcePath), 'utf8');
        const file = nativePath(ctx, { id }, 'agent', packageRoot, name);
        // A TOML string escapes newlines. The authored first line identifies the
        // role while the stored digest identifies the complete installed bytes.
        installed.push({ name, ...await readInstalled(ctx, file, prompt.trim().split(/\r?\n/u)[0]) });
      } else {
        assert(gap?.reasonCode && gap.requiredFeatures.length, id + '/' + name + ' must retain its skipped reason');
        const installedIds = frozen ? installedTarget.installedComponentIds ?? []
          : installedTarget.postAssessment?.deployments.flatMap(unit => unit.installedComponents
            .filter(component => component.presence === 'present').map(component => component.id)) ?? [];
        assert(!installedIds.includes(gap.id));
        if (ctx.platform === 'pi') {
          const dir = ctx.scope === 'project' ? path.join(ctx.project, '.pi') : ctx.env.PI_CODING_AGENT_DIR;
          const file = path.join(dir, 'aw-packages', 'aw-' + catalogId + '-' + plugin, 'agents', 'aw-' + catalogId + '-' + plugin + '-' + name + '.md');
          await assert.rejects(fs.stat(file), { code: 'ENOENT' });
        }
      }
    }
    let skills;
    if (!frozen) {
      const [name] = shippedDynamicPlugins[plugin].skills;
      assert(!gaps.some(gap => gap.providerPluginId === id && gap.kind === 'skill'));
      assert.equal(roleGaps.length, expectRoles ? 0 : Object.keys(roles).length);
      skills = [await readInstalled(ctx, nativePath(ctx, { id }, 'skill', packageRoot, name), name)];
      if (plugin !== 'agent-subagent') {
        const trigger = `${name}-trigger`;
        const instructionGaps = gaps.filter(gap => gap.providerPluginId === id && gap.kind === 'instruction');
        assert.deepEqual(instructionGaps, [], `${id}: native instruction cannot be unmet`);
        // Generic deliberately omits its trigger. Other platforms publish it through the native package or supplement.
        if (ctx.platform !== 'generic') {
          const manifestText = await fs.readFile(path.join(catalog, entry.source, manifestFile), 'utf8').catch(error => {
            if (error.code !== 'ENOENT') throw error;
            return null;
          });
          const inlineInstruction = manifestText
            ? JSON.parse(manifestText).extensions?.instructions?.find(item => item.name === trigger)?.content
            : undefined;
          const text = inlineInstruction ?? await fs.readFile(path.join(catalog, entry.source, 'shared/trigger-instruction.md'), 'utf8');
          skills.push(await readInstalled(ctx, nativePath(ctx, { id }, 'instruction', packageRoot, trigger), text.trim().split(/\r?\n/u)[0]));
        }
      }
    }
    report.catalog.plugins[plugin] = { version: entry.version, artifactDigest: entry.artifactDigest, installed, ...(skills ? { skills } : {}),
      gaps: gaps.filter(gap => gap.providerPluginId === id).map(({ id, kind, name, reasonCode }) => ({ id, kind, name, reasonCode })) };
  }
  if (frozen && ctx.platform === 'pi') {
    const catalogCandidate = path.join(repoRoot, 'packages/cli/plugins-dist');
    const retained = path.join(ctx.root, 'old-publication');
    const requirements = installation.value.data.requirements.roots;
    assert.deepEqual([...requirements].sort(), [...ids].sort());
    // Withdraw the retired root while its historical Catalog is still available. The candidate has no alias.
    const retiredId = ids.find(id => !id.endsWith('/agent-subagent'));
    const withdrawal = await baseline(['plugin', 'remove', retiredId, '--only', 'requirements', '--scope', ctx.scope, '--yes']);
    assert.equal(withdrawal.exitCode, 0);
    await fs.rename(local, retained);
    await fs.cp(catalogCandidate, local, { recursive: true });
    await fs.copyFile(path.join(retained, '.aw-generated.json'), marker);
    await ctx.aw(['source', 'sync', catalogId, '--yes']);
    const refresh = await ctx.aw(['plugin', 'sync', `${catalogId}/agent-subagent`, '--context', ctx.scope, '--target', 'pi', '--yes']);
    assert.deepEqual(refresh.data.remainingTargets, []);
    await ctx.aw(['plugin', 'install', `${catalogId}/agent-explore`, `${catalogId}/agent-advisor`, '--scope', ctx.scope, '--target', 'pi', '--yes']);
    const current = await ctx.aw(['plugin', 'status', '--context', ctx.scope]);
    checkSettled(current);
    const candidateManifest = JSON.parse(await fs.readFile(path.join(local, 'catalog-manifest.json'), 'utf8'));
    const currentActive = JSON.parse(await fs.readFile(path.join(ctx.env.AW_HOME, 'catalog-state.json'), 'utf8')).sources[catalogId].active;
    assert.notEqual(currentActive.snapshotDigest, active.snapshotDigest);
    report.upgrade = { command: refresh.command, status: refresh.status, active: currentActive, plugins: {} };
    for (const [plugin, roles] of Object.entries(candidateRoleSkills)) {
      const entry = candidateManifest.entries.find(entry => entry.name === plugin);
      if (plugin === 'agent-subagent') assert.notEqual(entry.artifactDigest, report.catalog.plugins[plugin].artifactDigest);
      const id = catalogId + '/' + plugin;
      const target = targetOf(current, ctx, id);
      const directory = nativePackage(target);
      const installed = [];
      for (const [name, sourcePath] of Object.entries(roles)) {
        const prompt = await fs.readFile(path.join(local, entry.source, sourcePath), 'utf8');
        installed.push({ name, ...await readInstalled(ctx, nativePath(ctx, { id }, 'agent', directory, name), prompt.trim().split(/\r?\n/u)[0]) });
      }
      if (plugin === 'agent-subagent') {
        await assert.rejects(fs.stat(path.join(directory, 'agents', `aw-${catalogId}-${plugin}-subagent.md`)), { code: 'ENOENT' });
      }
      const [skill] = shippedDynamicPlugins[plugin].skills;
      installed.push({ name: skill, ...await readInstalled(ctx, nativePath(ctx, { id }, 'skill', directory, skill), skill) });
      report.upgrade.plugins[plugin] = { version: entry.version, artifactDigest: entry.artifactDigest, installed };
    }
  }
  if (!frozen) {
    await qualifyRemainingPlugins(ctx, report, catalog, catalogId, metadata.entries.filter(entry => !Object.hasOwn(roleSkills, entry.name)));
    assert.equal(Object.keys(report.catalog.plugins).length, metadata.entries.length);
    checkSettled(await ctx.aw(['plugin', 'status', '--context', ctx.scope]));
  }
}

const execFileAsync = promisify(execFile);

export async function renderExpectedFragments({
  catalog,
  manifest,
  platform,
  scope = 'user',
  configValues = {},
  providerConfigValuesByPlugin = {},
  platformCapabilities = null,
}) {
  const fragments = manifest.fragments ?? {};
  const entries = Object.entries(fragments);
  const rendered = new Map();
  if (entries.length === 0) return rendered;
  let resolvedCapabilities = platformCapabilities;
  if (!resolvedCapabilities) {
    const { getAuthoringPlatformCapabilities } = await import('../../packages/cli/dist/src/review/platform-profile.js');
    resolvedCapabilities = getAuthoringPlatformCapabilities(platform, scope);
  }
  const catalogManifest = JSON.parse(await fs.readFile(path.join(catalog, 'catalog-manifest.json'), 'utf8'));
  const byProvider = new Map();
  for (const [id, binding] of entries) {
    const list = byProvider.get(binding.plugin) ?? [];
    list.push({ id, binding });
    byProvider.set(binding.plugin, list);
  }
  for (const [providerName, group] of byProvider) {
    const providerEntry = catalogManifest.entries.find((item) => item.name === providerName);
    assert(providerEntry, `Missing fragment provider "${providerName}" in catalog-manifest.json`);
    const providerRoot = path.join(catalog, providerEntry.source);
    const providerManifest = JSON.parse(await fs.readFile(path.join(providerRoot, manifestFile), 'utf8'));
    const scriptRel = providerManifest.scripts?.fragments?.render?.path;
    assert(scriptRel, `Fragment provider "${providerName}" is missing scripts.fragments.render.path`);
    const scriptPath = path.join(providerRoot, scriptRel.replace(/^\.\//u, ''));
    const request = {
      schemaVersion: 1,
      platform,
      scope,
      platformCapabilities: resolvedCapabilities,
      consumer: {
        pluginId: `qualification/${manifest.name}`,
        name: manifest.name,
        version: manifest.version ?? '0.0.0',
      },
      providerPlugin: {
        pluginId: `qualification/${providerManifest.name}`,
        name: providerManifest.name,
        version: providerManifest.version ?? '0.0.0',
      },
      providerConfig: { values: providerConfigValuesByPlugin[providerName] ?? {} },
      requests: group.map(({ id, binding }) => {
        const picked = {};
        for (const key of binding.configKeys ?? []) {
          if (Object.hasOwn(configValues, key)) picked[key] = configValues[key];
        }
        return {
          id,
          provider: binding.provider,
          configValues: picked,
          ...(binding.params !== undefined ? { params: binding.params } : {}),
        };
      }),
    };
    const child = execFileAsync(process.execPath, [scriptPath], {
      cwd: providerRoot,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
    child.child.stdin.end(JSON.stringify(request));
    const { stdout } = await child;
    const response = JSON.parse(stdout);
    assert.equal(response?.schemaVersion, 1, `Invalid fragment response from "${providerName}"`);
    for (const { id } of group) {
      const text = response?.fragments?.[id]?.text;
      assert(typeof text === 'string', `Fragment provider "${providerName}" omitted rendered text for "${id}"`);
      rendered.set(id, text);
    }
  }
  return rendered;
}

async function readShippedSkills(ctx, catalog, entry, id, receipt) {
  const pluginRoot = path.join(catalog, entry.source);
  const manifest = JSON.parse(await fs.readFile(path.join(pluginRoot, manifestFile), 'utf8'));
  const verified = [];
  if (manifest.skills) {
    const { resolveBundlePlatformRoot } = await import('../../packages/plugin-core/dist/bundle-platform-layout.js');
    const resolved = await resolveBundlePlatformRoot(pluginRoot, ctx.platform, manifest);
    const skillsPath = resolved.skillsRoot;
    const { projectSkillDocument } = await import('../../packages/cli/dist/src/platforms/projection.js');
    const hasFragments = Object.keys(manifest.fragments ?? {}).length > 0;
    const expectedFragments = hasFragments
      ? await renderExpectedFragments({
          catalog,
          manifest,
          platform: ctx.platform,
          scope: ctx.scope,
        })
      : null;
    for (const dir of await fs.readdir(skillsPath, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const sourceFile = path.join(skillsPath, dir.name, 'SKILL.md');
      let skill;
      try { skill = await fs.readFile(sourceFile, 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      // The staged platform tree already contains the build-time template expansion.
      // Only managed command binding and host frontmatter translation remain at install.
      if (skill.includes('{{aw.command}}')) {
        assert(manifest.command?.platforms?.includes(ctx.platform), 'Unexpected Skill command binding');
        const selector = manifest.command.runtimeConfig && manifest.command.runtimeConfig.scope !== 'common'
          ? id + '/' + ctx.platform
          : id;
        skill = skill.replaceAll('{{aw.command}}', 'aw command run ' + selector + ' --');
      }
      const header = /^---\r?\n[\s\S]*?\r?\n---\r?\n/u;
      const authoredHeader = header.exec(skill)?.[0];
      assert(authoredHeader && skill.slice(authoredHeader.length).trim(), id + '/' + dir.name + ' must have an authored body');
      assert(!skill.includes('{{aw.include'), id + '/' + dir.name + ' staged SKILL.md has unresolved include placeholder');
      const component = { id: 'skill:' + dir.name, name: dir.name, kind: 'skill', content: { files: { 'SKILL.md': { text: skill } } } };
      // Project only the header. The expected body is independent of the install renderer.
      const expectedHeader = projectSkillDocument(ctx.platform, component, dir.name, Buffer.from(authoredHeader));
      const stagedBody = skill.slice(authoredHeader.length);
      const file = nativePath(ctx, { id }, 'skill', nativePackage(receipt), dir.name);
      if (stagedBody.includes('{{aw.fragment:')) {
        assert(hasFragments, id + '/' + dir.name + ' contains fragment placeholder without manifest.fragments');
        const { replaceFragmentPlaceholders } = await import('../../packages/plugin-core/dist/fragment-placeholders.js');
        const expectedBody = replaceFragmentPlaceholders(stagedBody, (fragmentId) => {
          const text = expectedFragments.get(fragmentId);
          assert(typeof text === 'string', id + '/' + dir.name + ' missing expected fragment text for ' + fragmentId);
          return text;
        });
        assert(!expectedBody.includes('{{aw.fragment'), id + '/' + dir.name + ' expected SKILL.md has unresolved fragment placeholder');
        assert(!expectedBody.includes('{{aw.include'), id + '/' + dir.name + ' expected SKILL.md has unresolved include placeholder');
        const expected = Buffer.concat([expectedHeader, Buffer.from(expectedBody)]);
        verified.push({ name: dir.name, ...await readInstalled(ctx, file, expected) });
      } else {
        const expected = Buffer.concat([expectedHeader, Buffer.from(stagedBody)]);
        verified.push({ name: dir.name, ...await readInstalled(ctx, file, expected) });
      }
    }
    if (hasFragments) {
      const expectedFragmentPlugin = shippedDynamicPlugins[entry.name];
      assert(expectedFragmentPlugin?.skills?.length, `Add an independent output expectation for shipped fragment plugin ${entry.name}`);
      assert.deepEqual(verified.map((item) => item.name).sort(), [...expectedFragmentPlugin.skills].sort(), `${id}: fragment plugin skill inventory mismatch`);
    }
  } else if (manifest.scripts?.artifacts?.render) {
    const expectedRenderer = shippedDynamicPlugins[entry.name];
    assert(expectedRenderer?.skills?.length, `Add an independent output expectation for shipped renderer ${entry.name}`);
    assert.deepEqual(expectedRenderer.instructions, [], `${id}: unexpected dynamic instructions in non-role catalog loop`);
    assert.deepEqual((receipt.componentGaps ?? []).filter(gap => gap.providerPluginId === id), [], `${id}: unexpected component gaps`);
    for (const name of expectedRenderer.skills) {
      const sourceFile = path.join(catalog, entry.source, 'skills', name, 'SKILL.md');
      const skill = await fs.readFile(sourceFile, 'utf8');
      const authored = authoredSkillMarker(skill, id + '/' + name);
      const file = nativePath(ctx, { id }, 'skill', nativePackage(receipt), name);
      verified.push({ name, ...await readInstalled(ctx, file, authored) });
    }
  } else {
    throw new Error(`Unsupported catalog plugin layout without static skills or renderer: ${entry.name}`);
  }
  assert(verified.length > 0);
  return verified;
}

export async function qualifyRemainingPlugins(ctx, report, catalog, catalogId, entries) {
  const pluginId = entry => catalogId + '/' + entry.name;
  const batches = ctx.platform === 'grok' && ctx.scope === 'user' ? entries.map(entry => [entry]) : [entries];
  const failures = [];
  let batchFailed = false;
  for (const batch of batches) {
    if (!batch.length) continue;
    let outcome;
    let processError;
    try {
      // Catalog dependency IDs are registered before the baseline install,
      // including every root in this request, for receipt and trace binding.
      outcome = await ctx.result(['plugin', 'install', ...batch.map(pluginId), '--scope', ctx.scope, '--target', ctx.platform, '--yes']);
    } catch (error) { processError = ctx.publicAwFailureReason(error) ?? 'plugin.install process failed'; }
    if (!outcome || outcome.exitCode !== 0) batchFailed = true;
    for (const entry of batch) {
      const id = pluginId(entry);
      const row = report.catalog.plugins[entry.name] = { version: entry.version, artifactDigest: entry.artifactDigest };
      try {
        if (processError) throw new Error(processError);
        const { value } = outcome;
        const targets = (value.data?.nodeResults ?? []).filter(item => item.pluginId === id && item.target === ctx.platform && item.scope === ctx.scope);
        const codes = installReceiptCodes(value, targets.length === 1 ? targets[0] : undefined, id, ctx.platform, ctx.scope);
        const reason = [value.status, ...codes].join(', ');
        assert(targets.length === 1, id + ': missing or duplicate target (' + reason + ')');
        const [receipt] = targets;
        assert(['applied', 'no-op'].includes(receipt.execution) && receipt.blockerCodes?.length === 0
          && !(value.data.remainingTargets ?? []).some(item => item.pluginId === id && item.target === ctx.platform && item.scope === ctx.scope),
          id + ': install target incomplete (' + reason + ')');
        assert((receipt.componentGaps ?? []).length === 0, id + ': component gaps');
        row.skills = await readShippedSkills(ctx, catalog, entry, id, receipt);
      } catch (error) {
        failures.push(entry.name);
        row.error = error.message.replaceAll(ctx.root, '<isolated>').replaceAll(repoRoot, '<repo>');
      }
    }
  }
  assert.deepEqual(failures, [], 'Shipped plugin installation failed: ' + failures.join(', '));
  assert(!batchFailed, 'Shipped plugin batch failed after reporting its targets.');
}
