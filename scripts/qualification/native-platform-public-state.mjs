import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { clients, fixedClientVersion, sha256 } from './native-platform-runtime.mjs';
import { readPublicOpenCodeState, capturePublicOpenCodeRemoval, readPublicOpenCodeDynamicContent } from './native-platform-opencode-public.mjs';

export const publicFixtureVersion = revision => `0.1.${Math.min(revision, 2) - 1}`;

// The qualifier owns this temporary Grok home. Only its named fixture
// directories receive a decision, in the format read by the pinned client.
export async function writeGrokFixtureFolderDecisions(env, entries) {
  assert.equal(clients.grok.version, '1.0.77');
  const now = Math.floor(Date.now() / 1000);
  const tables = entries.map(([folder, trusted]) =>
    `[folders.${JSON.stringify(folder)}]\ntrusted = ${trusted}\ndecided_at = ${now}\n`);
  await fs.writeFile(path.join(env.GROK_HOME, 'trusted_folders.toml'), tables.join('\n'));
}

export async function runGrokCommand(env, cwd, args) {
  const { runNativeCli } = await import('../../packages/cli/dist/src/utils/native-cli.js');
  const { bin, package: packageName } = clients.grok;
  let command = bin;
  if (process.platform === 'win32') {
    const { resolveWindowsNpmCommand } = await import('../../packages/cli/dist/src/utils/windows-npm-shim.js');
    const launcher = await resolveWindowsNpmCommand({ command: bin, binName: bin, packageName, cwd, env });
    command = launcher.command;
    args = [...launcher.argsPrefix, ...args];
  }
  const result = await runNativeCli({ command, args, cwd, env, timeoutMs: 60_000 });
  assert.equal(result.exitCode, 0, result.stderr);
  return result.stdout;
}

export function grokUserRegistration(rows, env, name, awPackage) {
  const matches = rows.filter(row => row.name === name);
  assert.equal(matches.length, 1);
  const [row] = matches;
  assert.equal(row.status, 'installed');
  assert.equal(path.relative(awPackage, row.source), '');
  assert.match(row.repo_key, /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u);
  assert.equal(path.relative(path.join(env.GROK_HOME, 'installed-plugins', row.repo_key), row.path), '');
  return { key: row.repo_key, path: row.path, source: row.source };
}

const directoryRegistration = ctx => ctx.platform === 'opencode' || ctx.platform === 'grok' && ctx.scope === 'project';

export function expectedOpenCodeObservation(result, ctx, pluginId) {
  const optionalOutcomes = {
    opencodeNativeObservationFailed: 'unknown',
    opencodeNativeActivationPending: 'unknown',
    opencodePluginLoadFailed: 'not-observed',
  };
  const outcomes = result.diagnostics.filter(item => Object.hasOwn(optionalOutcomes, item.code));
  if (!outcomes.length) return { activation: 'enabled', load: 'observed' };
  const outcome = single(outcomes, 'opencode-optional-observation-ambiguous');
  assert.equal(outcome.severity, 'warning');
  assert.deepEqual({ pluginId: outcome.subject?.pluginId, target: outcome.subject?.target, scope: outcome.subject?.scope },
    { pluginId, target: 'opencode', scope: ctx.scope });
  return { activation: 'unknown', load: optionalOutcomes[outcome.code] };
}

export function assertPublicTarget(result, ctx, pluginId, expected) {
  const item = single(result.data.inventory.filter(item => item.pluginId === pluginId), 'public-status-fixture-missing');
  assert.equal(item.sourceState, 'ready');
  assert.deepEqual(item.blockerCodes, expected.blockerCodes ?? []);
  const target = targetOf(result, ctx, pluginId, true);
  assert.equal(target.summary, expected.summary);
  assert.deepEqual(target.blockerCodes, expected.blockerCodes ?? []);
  const unit = single(target.own.deployments.filter(({ platformObservation }) =>
    platformObservation.after?.nativeIdentity?.packageId === ctx.pluginName), 'public-status-deployment-missing');
  const deployment = unit.platformObservation;
  const products = deployment.products.filter(item => item.product === 'cli');
  assert(products.length && products.every(item => item.version === fixedClientVersion(ctx.platform)),
    'Public status must identify the fixed CLI product.');
  assert.equal(deployment.after.registration, expected.registration ?? (directoryRegistration(ctx) ? 'not-applicable' : 'present'));
  if (expected.scopeActivation !== undefined) assert.equal(deployment.after.scopeActivation, expected.scopeActivation);
  assert.equal(deployment.after.package, expected.package ?? 'present');
  assert.equal(unit.package, deployment.after.package);
  if (unit.package === 'present') {
    assert.equal(deployment.after.ownership, expected.ownership ?? 'aw');
    if (expected.registration !== 'absent') assert.deepEqual(unit.installedComponents.find(item => item.id === `skill:${ctx.skillName}`),
      { id: `skill:${ctx.skillName}`, presence: 'present', reasonCodes: [] });
  }
  if (ctx.platform === 'claude' && expected.registration !== 'absent') {
    assert.equal(deployment.after.scopeRegistration, expected.scopeRegistration ?? 'present');
  }
  assert(!Object.hasOwn(deployment.after.configuration ?? {}, 'trust'), 'Public configuration must omit internal trust state.');
  assert(deployment.after.consumers.every(consumer => !Object.hasOwn(consumer, 'trust')),
    'Public consumers must omit internal trust state.');
  const consumer = deployment.after.consumers.find(item => item.productId === products[0].id);
  assert(consumer, 'Public status must retain observations for the selected CLI product.');
  if (expected.activation !== undefined) assert.equal(consumer.activation, expected.activation);
  if (expected.load !== undefined) assert.equal(consumer.load, expected.load);
  return { target, unit, deployment, consumer };
}

export function assertStatusCounts(data, unit, expected) {
  const counts = unit === 'target' ? data.targetCounts : data.rootCounts;
  assert.deepEqual(counts, { unit, ready: 0, updateAvailable: 0, notInstalled: 0, actionRequired: 0,
    damaged: 0, blocked: 0, unconfirmed: 0, notApplicable: 0, ...expected });
}

export function assertPublicStatus(result, ctx, pluginId, expected) {
  assert.equal(result.schemaVersion, 2);
  assert.equal(result.command, 'plugin.status');
  assert.equal(result.data.schemaVersion, 3);
  assert.equal(result.data.context, ctx.scope);
  assert.deepEqual(result.data.coverage.scopes, ctx.scope === 'user' ? ['user'] : ['user', 'project']);
  const { summary } = expected;
  const ready = summary === 'ready';
  const unknown = summary === 'unconfirmed';
  const blocked = summary === 'blocked';
  const bucket = { 'update-available': 'updateAvailable', 'not-installed': 'notInstalled', 'action-required': 'actionRequired' }[summary] ?? summary;
  assert.equal(result.status, unknown || blocked ? 'blocked' : 'success');
  assertStatusCounts(result.data, 'target', { [bucket]: 1 });
  assertStatusCounts(result.data, 'root', { [bucket]: 1 });
  assert.equal(result.data.allSatisfied, unknown ? null : ready);
  assert.equal(result.data.inSync, unknown ? null : ready);
  if (unknown) assert.equal(result.data.coverage.requestComplete, false);
  if (!ready && !unknown && !blocked) {
    const sync = ['aw', 'plugin', 'sync', pluginId, '--context', ctx.scope, '--target', ctx.platform];
    assert(result.nextActions.some(item => item.kind === 'command' && item.argv.length === sync.length
      && item.argv.every((arg, index) => arg === sync[index])), 'Public status must offer a sync for the affected target and scope.');
  }
  const { target, unit, deployment, consumer } = assertPublicTarget(result, ctx, pluginId, expected);
  if (ready) assert.equal(unit.observationStatus, 'observed');
  if (!blocked) assert.equal(target.satisfaction, ready ? 'satisfied' : unknown ? 'unknown' : 'pending');
  return { command: result.command, status: result.status, targetCounts: result.data.targetCounts, rootCounts: result.data.rootCounts,
    allSatisfied: result.data.allSatisfied, inSync: result.data.inSync, coverage: result.data.coverage, diagnostics: result.diagnostics, target,
    deployment: { package: deployment.after.package, registration: deployment.after.registration, activation: consumer.activation, load: consumer.load } };
}

async function jsonCommand(ctx, args, cwd) {
  return JSON.parse((await ctx.command(args, cwd)).stdout);
}

function array(value) {
  assert(Array.isArray(value), 'native-management-state-unverified');
  return value;
}

function single(items, reason = 'native-management-state-unverified') {
  assert.equal(items.length, 1, reason);
  return items[0];
}

function fixtureIdentity(ctx, item) {
  return item.name === ctx.pluginName || typeof item.pluginId === 'string'
    && item.pluginId.startsWith(`${ctx.pluginName}@`);
}

async function isolatedFile(ctx, filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw new Error('dynamic-consumer-path-unverified');
  try {
    const root = await fs.realpath(ctx.root);
    let actual = await fs.realpath(filename);
    if ((await fs.stat(actual)).isDirectory()) actual = await fs.realpath(path.join(actual, 'SKILL.md'));
    const relative = path.relative(root, actual);
    assert(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
    assert((await fs.stat(actual)).isFile());
    return { path: actual, content: await fs.readFile(actual) };
  } catch (error) {
    throw new Error('dynamic-consumer-path-unverified', { cause: error });
  }
}

async function rpcSkills(ctx, cwd) {
  const result = await ctx.rpc(cwd);
  if (ctx.platform === 'codex') {
    const row = single(array(result.data).filter(item => typeof item.cwd === 'string'
      && path.resolve(item.cwd) === path.resolve(cwd)));
    assert.deepEqual(row.errors, [], 'native-management-state-unverified');
    return array(row.skills).filter(item => item.name === `${ctx.pluginName}:${ctx.skillName}`);
  }
  assert.equal(result.state.messageCount, 0);
  assert.equal(result.state.pendingMessageCount, 0);
  assert.equal(result.state.isStreaming, false);
  assert.equal(result.state.isCompacting, false);
  return array(result.commands.commands).filter(item => item.name === `skill:${ctx.skillName}`);
}

export async function readPublicNativeState(ctx, cwd, revision, { active, absent = false, version = publicFixtureVersion(revision) }) {
  assert.equal(typeof active, 'boolean');
  if (ctx.platform === 'opencode') return readPublicOpenCodeState(ctx, cwd, revision, { active, absent, version });
  let matches;
  if (ctx.platform === 'pi') {
    const skills = await rpcSkills(ctx, cwd);
    const inventory = await readPiPublicInventory(ctx, cwd);
    if (absent || !active) {
      assert.equal(skills.length, 0, 'native-management-state-unverified');
      assert(!ctx.piPublicPackage || !inventory.entries.some(row => path.relative(row.path, ctx.piPublicPackage) === ''),
        'The selected Pi package must be absent from native list in this scope.');
      return { level: 'native-management-state', active: false, present: false, scopes: inventory.scopes };
    }
    const skill = single(skills);
    assert.equal(skill.source, 'skill');
    assert.equal(skill.sourceInfo.scope, ctx.scope);
    assert.equal(skill.sourceInfo.origin, 'package');
    assert.equal(typeof skill.sourceInfo.baseDir, 'string', 'native-management-state-unverified');
    const manifest = await isolatedFile(ctx, path.join(skill.sourceInfo.baseDir, 'package.json'));
    const metadata = JSON.parse(manifest.content.toString('utf8'));
    assert.equal(metadata.version, version, 'native-management-version-mismatch');
    const packageRoot = path.dirname(manifest.path);
    const row = single(inventory.entries.filter(row => path.relative(row.path, packageRoot) === ''), 'pi-native-registration-unverified');
    assert.equal(row.scope, ctx.scope);
    const scopeRoot = ctx.scope === 'project' ? path.join(ctx.project, '.pi') : ctx.env.PI_CODING_AGENT_DIR;
    const sourcePath = row.source.startsWith('~/') ? path.join(ctx.env.HOME, row.source.slice(2)) : path.resolve(scopeRoot, row.source);
    assert.equal(path.relative(sourcePath, packageRoot), '', 'Pi native list must report the exact source.');
    ctx.piPublicPackage = packageRoot;
    return { level: 'native-management-state', active: true, present: true, scope: row.scope,
      version: metadata.version, packagePath: packageRoot, listActivation: 'unreported' };
  } else if (ctx.platform === 'grok') {
    const result = await jsonCommand(ctx, ['inspect', '--json'], cwd);
    assert.equal(path.resolve(result.cwd), path.resolve(cwd), 'native-management-state-unverified');
    matches = array(result.plugins).filter(item => item.name === ctx.pluginName);
    const registered = array(await jsonCommand(ctx, ['plugin', 'list', '--json'], cwd)).filter(item => item.name === ctx.pluginName);
    assert.equal(registered.length, !absent && active && ctx.scope === 'user' ? 1 : 0, 'Grok User list must match the expected registration.');
    if (!absent && matches.length) {
      const plugin = single(matches);
      assert.equal(plugin.scope, ctx.scope);
      assert.equal(typeof plugin.path, 'string', 'native-management-state-unverified');
      const manifest = await isolatedFile(ctx, path.join(plugin.path, '.grok-plugin', 'plugin.json'));
      const metadata = JSON.parse(manifest.content.toString('utf8'));
      assert.equal(metadata.name, ctx.pluginName);
      if (ctx.scope === 'user') {
        assert.equal(registered[0].status, 'installed');
        assert.equal(registered[0].version, metadata.version);
        assert.equal(path.relative(registered[0].source, ctx.grokPublicSource), '');
        assert.equal(path.relative(registered[0].path, plugin.path), '');
        ctx.grokInstalledPackage = path.dirname(path.dirname(manifest.path));
      } else {
        assert.equal(result.projectTrusted, true);
        const installed = path.dirname(path.dirname(manifest.path));
        assert.equal(path.relative(path.join(ctx.project, '.grok', 'plugins'), path.dirname(installed)), '');
      }
      matches = [{ ...plugin, version: metadata.version }];
    }
  } else {
    const result = await jsonCommand(ctx, ['plugin', 'list', '--json'], cwd);
    if (ctx.platform === 'codex') {
      const rows = array(result.installed).filter(item => fixtureIdentity(ctx, item));
      assert(rows.every(item => typeof item.installed === 'boolean'), 'native-management-state-unverified');
      matches = rows.filter(item => item.installed);
    } else if (ctx.platform === 'claude') {
      matches = array(result).filter(item => typeof item.id === 'string' && item.id.startsWith(`${ctx.pluginName}@`));
      if (active) {
        const entry = single(matches);
        assert.equal(entry.scope, ctx.scope === 'user' ? 'user' : 'local');
        if (ctx.scope === 'project') assert.equal(path.relative(entry.projectPath, ctx.project), '');
      }
    } else if (['copilot', 'antigravity'].includes(ctx.platform)) {
      matches = array(result).filter(item => item.name === ctx.pluginName);
    } else throw new Error('native-management-state-unverified');
  }
  if (absent || !active && matches.length === 0) {
    assert.equal(matches.length, 0, 'native-management-state-unverified');
    return { level: 'native-management-state', active: false, present: false };
  }
  const item = single(matches);
  assert.equal(typeof item.enabled, 'boolean', 'native-management-state-unverified');
  assert.equal(item.enabled, active, 'native-management-scope-mismatch');
  assert.equal(item.version, version, 'native-management-version-mismatch');
  return { level: 'native-management-state', active, present: true, version: item.version,
    ...(item.scope ? { scope: item.scope } : {}) };
}

export async function readPiPublicInventory(ctx, cwd) {
  const lines = (await ctx.command(['list'], cwd)).stdout.replace(/\u001b\[[0-9;]*m/gu, '').trimEnd().split(/\r?\n/u);
  if (lines.length === 1 && lines[0] === 'No packages installed.') return { scopes: [], entries: [] };
  const scopes = [];
  const entries = [];
  let scope;
  for (const line of lines.filter(Boolean)) {
    if (line === 'User packages:' || line === 'Project packages:') {
      scope = line.startsWith('User') ? 'user' : 'project';
      assert(!scopes.includes(scope));
      scopes.push(scope);
    } else if (line.startsWith('    ')) {
      const entry = entries.at(-1);
      assert(entry?.scope === scope && !entry.path && path.isAbsolute(line.slice(4)), 'pi-native-registration-unverified');
      entry.path = path.normalize(line.slice(4));
    } else {
      assert(scope && /^  \S/u.test(line), 'pi-native-registration-unverified');
      entries.push({ scope, source: line.slice(2).replace(/ \(filtered\)$/u, '') });
    }
  }
  assert(scopes.length && entries.length && entries.every(entry => entry.path), 'pi-native-registration-unverified');
  return { scopes, entries };
}

function retainedSharedRegistration(ctx, result, pluginId) {
  const routes = { codex: 'codex-marketplace', claude: 'claude-marketplace',
    copilot: 'copilot-marketplace' };
  if (!routes[ctx.platform] || result?.command !== 'plugin.remove' || result.status !== 'success') return false;
  const request = result.data?.request;
  if (request?.scope !== ctx.scope || request.plugins?.length !== 1 || request.plugins[0] !== pluginId
    || request.targets?.length !== 1 || request.targets[0] !== ctx.platform) return false;
  const targets = result.data?.nodeResults;
  if (!Array.isArray(targets) || targets.length !== 1) return false;
  const target = targets[0];
  const empty = (items) => Array.isArray(items) && items.length === 0;
  if (target?.pluginId !== pluginId || target.target !== ctx.platform || target.scope !== ctx.scope
    || target.delivery?.kind !== 'native' || target.delivery.platform !== ctx.platform
    || target.execution !== 'applied' || !empty(target.blockerCodes)
    || target.deploymentPlans?.length !== 1 || target.deploymentReceipts?.length !== 1) return false;
  const plan = target.deploymentPlans[0];
  const receipt = target.deploymentReceipts[0];
  if (!['present', 'unknown'].includes(plan?.sharedReferences) || typeof plan.bindingId !== 'string'
    || !plan.bindingId || receipt?.bindingId !== plan.bindingId
    || typeof plan.physicalKey !== 'string' || !plan.physicalKey
    || receipt.after?.physicalKey !== plan.physicalKey
    || plan.effects?.length !== 1 || receipt.effects?.length !== 1
    || plan.products?.length !== 1 || receipt.products?.length !== 1 || !empty(receipt.unmet)) return false;
  const effect = plan.effects[0];
  const applied = receipt.effects[0];
  const product = plan.products[0];
  if (effect?.kind !== 'deactivate' || typeof effect.id !== 'string' || !effect.id
    || effect.physicalKey !== plan.physicalKey || typeof effect.activationKey !== 'string' || !effect.activationKey
    || applied?.id !== effect.id || applied.status !== 'applied' || applied.mutation !== 'confirmed'
    || product?.product !== 'cli' || product.version !== clients[ctx.platform].version
    || typeof product.id !== 'string' || !product.id || receipt.products[0]?.id !== product.id) return false;
  const after = receipt.after;
  if (after.package !== 'present' || after.registration !== 'present' || after.ownership !== 'aw'
    || after.nativeIdentity?.route !== routes[ctx.platform] || after.nativeIdentity.packageId !== ctx.pluginName
    || !Array.isArray(after.consumers) || after.consumers.length !== 1) return false;
  const consumer = after.consumers[0];
  if (consumer?.productId !== product.id || consumer.activationKey !== effect.activationKey
    || consumer.activation !== 'disabled') return false;
  const warning = plan.sharedReferences === 'unknown' ? 'sharedReferenceUnknown' : 'sharedPackageRetained';
  return Array.isArray(receipt.diagnostics) && receipt.diagnostics.some((item) => item.code === warning
    && item.severity === 'warning' && item.subject?.pluginId === pluginId
    && item.subject.target === ctx.platform && item.subject.scope === ctx.scope);
}

export async function readPublicRemovedNativeScope(ctx, revision, result, pluginId) {
  if (ctx.platform === 'opencode') capturePublicOpenCodeRemoval(ctx, result, pluginId);
  // A successful shared-retention receipt permits a disabled registration. The
  // new client processes still have to prove effective off in both directories.
  const retainedRegistration = retainedSharedRegistration(ctx, result, pluginId);
  const options = { active: false, absent: !retainedRegistration };
  return { retainedRegistration,
    target: await readPublicNativeState(ctx, ctx.project, revision, options),
    neutral: await readPublicNativeState(ctx, ctx.neutral, revision, options) };
}

export async function readDynamicConsumerContent(ctx, cwd, revision) {
  if (ctx.platform === 'opencode') return readPublicOpenCodeDynamicContent(ctx, cwd, revision, publicFixtureVersion(revision));
  let filename;
  if (['codex', 'pi'].includes(ctx.platform)) {
    const skill = single(await rpcSkills(ctx, cwd), 'dynamic-consumer-path-unverified');
    if (ctx.platform === 'codex') {
      assert.equal(skill.enabled, true, 'dynamic-consumer-path-unverified');
      filename = skill.path;
    } else filename = skill.sourceInfo?.path;
  } else if (ctx.platform === 'antigravity') {
    const plugins = await jsonCommand(ctx, ['plugin', 'list', '--json'], cwd);
    const plugin = single(array(plugins).filter(item => item.name === ctx.pluginName), 'dynamic-consumer-path-unverified');
    assert.equal(plugin.enabled, true, 'dynamic-consumer-path-unverified');
    assert.equal(plugin.version, publicFixtureVersion(revision), 'native-management-version-mismatch');
    if (typeof plugin.path === 'string') filename = path.join(plugin.path, 'skills', ctx.skillName, 'SKILL.md');
  } else if (ctx.platform === 'claude') {
    const plugins = await jsonCommand(ctx, ['plugin', 'list', '--json'], cwd);
    const plugin = single(array(plugins).filter(item => typeof item.id === 'string'
      && item.id.startsWith(`${ctx.pluginName}@`)), 'dynamic-consumer-path-unverified');
    assert.equal(plugin.enabled, true, 'dynamic-consumer-path-unverified');
    const root = plugin.readFromFolder ?? plugin.installPath;
    if (typeof root === 'string') filename = path.join(root, 'skills', ctx.skillName, 'SKILL.md');
  } else if (ctx.platform === 'copilot') {
    const skills = await jsonCommand(ctx, ['skill', 'list', '--json'], cwd);
    const skill = single(array(skills).filter(item => item.name === ctx.skillName
      || item.name === `${ctx.pluginName}/${ctx.skillName}`), 'dynamic-consumer-path-unverified');
    assert.equal(skill.enabled, true, 'dynamic-consumer-path-unverified');
    filename = skill.path;
  } else if (ctx.platform === 'grok') {
    const result = await jsonCommand(ctx, ['inspect', '--json'], cwd);
    const skills = array(result.skills).filter(item => item.name === ctx.skillName
      && item.source?.plugin_name === ctx.pluginName);
    if (skills.length) {
      const skill = single(skills, 'dynamic-consumer-path-unverified');
      assert.equal(skill.source.type, 'plugin', 'dynamic-consumer-path-unverified');
      filename = skill.source.path;
    } else {
      // Fixed Grok project inspect can expose the installed plugin while its
      // Skill inventory is empty. Its enabled installed directory is sufficient
      // to identify this fixture's actual copy; loading remains an observation.
      const plugin = single(array(result.plugins).filter(item => item.name === ctx.pluginName), 'dynamic-consumer-path-unverified');
      assert.equal(plugin.enabled, true, 'dynamic-consumer-path-unverified');
      assert.equal(plugin.scope, ctx.scope, 'dynamic-consumer-path-unverified');
      if (typeof plugin.path === 'string') filename = path.join(plugin.path, 'skills', ctx.skillName, 'SKILL.md');
    }
  }
  const actual = await isolatedFile(ctx, filename);
  assert.deepEqual(actual.content, ctx.publicConsumedSkill ?? await fs.readFile(ctx.publicSkillFile), 'dynamic-consumer-content-mismatch');
  return { level: 'dynamic-consumer-content', revision, path: actual.path,
    sha256: sha256(actual.content), bytes: actual.content.length };
}

// Public v2 diagnostics and target.blockerCodes are open strings. Publish only fixed codes
// from lifecycle producers: backends can also forward error prefixes and system errors.
const receiptCodes = new Set([
  // Public lifecycle request, intent, selection and Catalog preparation.
  'commandFailed', 'lifecycleFailed', 'operationInterrupted', 'operationCancelled', 'operationPlanStale',
  'operationReviewStale', 'operationReviewRequired', 'reviewStale', 'confirmationRequired', 'awHomeMutationLocked',
  'awHomeMutationLockTimeout', 'deploymentPreferencesInvalid', 'deploymentPreferencesUnavailable',
  'deploymentPreferencesWriteFailed', 'pluginIntentStateInvalid', 'pluginIntentStateUnavailable',
  'pluginIntentRootMissing', 'projectRootUnavailable', 'projectSelectionInvalid', 'projectConfigIgnored', 'scopeEnvironmentAmbiguous',
  'scopeEnvironmentConflict', 'userNeutralCwdUnavailable', 'userNeutralCwdUnsafe', 'localTargetsRequired',
  'noTargetsEnabled', 'targetsNotConfigured', 'invalidExactTargets', 'installTargetSelectionUnsupported',
  'sourceUnavailable', 'sourceMissing', 'sourceActiveUnavailable', 'sourceIdentityMismatch', 'sourceIdentityConflict',
  'sourceRefreshFailed', 'sourceRefreshConfirmationRequired', 'catalogReadFailed', 'catalogSnapshotInvalid',
  'catalogSourcesConfigInvalid', 'catalogSourceUnavailable', 'catalogSourceResolutionFailed', 'catalogSourceConflict',
  'catalogGenerationStateInvalid', 'catalogGenerationMetadataInvalid', 'catalogGenerationUnavailable',
  'catalogGenerationSourceMissing', 'catalogGenerationIdentityMismatch', 'catalogGenerationReviewStale',
  'catalogGenerationActiveComparisonUnavailable', 'catalogGenerationFailed', 'catalogGenerationRefreshFailed', 'catalogGenerationPublishFailed',
  'catalogImpactConfirmationRequired', 'catalogReplaceDamagedRequired', 'catalogLogicalIdentityChanged',
  'catalogVersionConflict', 'catalogRollbackDetected', 'pluginUnavailable', 'pluginManifestUnavailable', 'syncPluginNotDesired',
  'pluginSelectorAmbiguous', 'awCapabilityUnsupported', 'stateInventoryFailed', 'statusUnavailable', 'targetSelectionInvalid',
  'targetUnavailable', 'clientDiscoveryIncomplete', 'clientEntryUnresolved', 'clientIdentityUnconfirmed',
  'clientInstallInterfaceUnsupported', 'clientNotFound', 'clientProbeFailed', 'clientVersionUnknown', 'clientVersionUnsupported',
  // Joint and scoped recovery, dependency placement and preApply.
  'jointDemandUnknown', 'dependencyExcluded', 'dependencyContractInvalid', 'dependencyGraphInvalid',
  'dependencyNotReady', 'dependencyInstallFailed', 'dependencyApplyFailed', 'dependencyStillRequired',
  'dependencyTargetUnsupported', 'dependencyRootScopeUnsupported', 'dependencyScopeOverrideUnsupported', 'dependencyScopeOverrideTooNarrow',
  'dependencyScopeTooNarrow', 'dependencyScopeConflict', 'targetPlacementConflict', 'userProviderNotSatisfied',
  'userSkillProviderNotReady', 'projectSkillProviderConflict', 'providerSwitchVerificationFailed',
  'providerSwitchPreApplyFailed', 'providerSwitchCleanupFailed', 'artifactCollision', 'crossScopeSkillCollision',
  'requiredConfigMissing', 'configInvalid', 'invalidConfig', 'configUnavailable', 'configSchemaUnavailable',
  'configApplyRequiresExistingOutput', 'configReadFailed', 'deliveryUnsupported', 'deliverySwitchCleanupRequired',
  'deliverySwitchObservationFailed', 'deliverySwitchPortableCleanupRequired',
  'deliverySwitchPortableObservationFailed', 'preApplyAuthorizationRequired', 'preApplyAuthorizationUnavailable',
  'preApplyTargetUnavailable', 'preApplyFailed', 'preApplyExecutableMissing', 'preApplyInputFailed',
  'preApplyStartFailed', 'preApplyTimedOut', 'preApplyExited', 'processCleanupUnconfirmed',
  'pluginProcessCleanupFailed',
  // Retirement and its confirmed native preparation/cleanup.
  'removedPluginActiveUnavailable', 'removedPluginOwnershipConflict', 'removedPluginNativeOwnershipUnavailable',
  'nativeRetireFailed', 'nativeRetirePartial', 'sharedNativePreserved', 'nativeManagedRegistration',
  // Managed command producers, including their consumers and native tool authorization.
  'commandPackageProviderNotSatisfied', 'commandPackagePreparationFailed', 'commandPackageApplyFailed',
  'commandPackageDeclarationMissing', 'commandPackageUnavailable', 'commandBindingInvalid',
  'commandDefinitionInvalid', 'commandIdentityConflict', 'commandOwnerMismatch', 'commandResourceInvalid',
  'commandReferenceInvalid', 'commandNotFound', 'commandRuntimeConfigInvalid', 'configApplyVersionMismatch',
  'managedCommandRecoveryFailed', 'nativeToolAuthorizationRequired', 'nativeToolSyncRequired',
  // Portable preparation, ownership, publication and readback.
  'portablePreparationFailed', 'portableEnvironmentUnsupported', 'portableUnsupported',
  'portableInvalidAgentSelection', 'portableRuntimeImportMissing', 'portableRendererFailed', 'portableNoSkills',
  'portableSkillNameConflict', 'portableSkillInvalid', 'portableSensitiveOutput', 'portableOutputConflict',
  'portableOwnerInvalid', 'portableOwnerDamaged', 'portableObservationFailed', 'portableComponentsUnmet',
  'portableUpdateAuthorizationRequired', 'portableWriteFailed', 'portableVerificationFailed',
  'previousDeploymentRetained',
  // Native preparation and execution, including deployment effects and postchecks.
  'nativePreparationBlocked', 'nativePreparationFailed', 'nativeRecoveryFailed', 'targetPreparationFailed',
  'legacyStateUnsupported', 'sourceChanged', 'externalOwnershipPresent', 'componentSensitiveConfigExposed',
  'nativeRouteUnsupported', 'platformPreparationFailed', 'platformExecutionFailed', 'writeFailed', 'clientInstallEntryUnavailable',
  'nativeTrustRequired', 'nativeIdentityUnconfirmed', 'nativeIdentityMismatch', 'nativeCliExecutableMissing',
  'nativeCliFailed', 'nativeCliTimedOut', 'deploymentDependencyFailed', 'deploymentEvidenceMismatch',
  'deploymentOwnerIdentityMismatch', 'deploymentOwnershipConflict', 'deploymentOwnershipUnconfirmed',
  'deploymentPostcheckFailed', 'deploymentDestinationMismatch', 'deploymentPackageOwnerInvalid',
  'deploymentRenderUnitUnbound', 'deploymentSourceIdentityMissing', 'deploymentEvidenceInvalid',
  'deploymentExecutionVerificationUnsupported', 'deploymentCleanupIncomplete', 'platformUnavailable',
  'platformPreparationPartial', 'platformComponentsUnmet', 'platformProjectionEmpty', 'platformProjectionFailed',
  'platformProjectionEvidenceFailed', 'platformMutationFailed', 'platformMutationUnknown', 'platformInputDrift',
  'platformContentDrift', 'platformExpectationUnconfirmed', 'platformPackageMissing',
  'platformContributionUnsupported', 'packageRetentionEvidenceInvalid', 'packageUpdateBlockedByUnmet',
  'shared-projection-conflict', 'sharedPackageRetentionUnconfirmed', 'sharedOwnershipUnsupported',
  'exclusiveOwnerEvidenceInvalid', 'supplementOwnershipUnconfirmed', 'supplementOwnershipConflict',
  'supplementPhysicalIdentityUnconfirmed', 'nativeObservationFailed', 'nativeObservationUnavailable',
  'nativeObservationUnconfirmed', 'nativeObservationUnknown', 'nativeMarketplaceUnconfirmed', 'nativeObservationInvalid', 'nativeStateUnreadable',
  'nativeConfigurationUnreadable', 'targetInspectionFailed', 'componentInspectionFailed', 'componentResourceMissing', 'componentContentDrift', 'nativeActivationBlocked',
  'nativeActivationDisabled', 'nativeActivationUnconfirmed', 'nativeActivationEvidenceUnknown',
  'nativeRegistrationMissing', 'nativeRegistrationUnconfirmed', 'nativePackageMissing', 'nativePackageContentDrift',
  'nativePackageContentUnconfirmed', 'nativeMutationPostcheckFailed', 'nativeInstallContentPostcheckFailed',
  'nativeUnregisterPostcheckFailed', 'nativeRetirementPostcheckFailed', 'dynamicExpectationUnconfirmed', 'componentOutputMissing',
  'componentOutputUnconfirmed', 'antigravityLegacyPackageUnconfirmed', 'antigravityProjectPackageConflict',
  'codexSharedNativeForeign', 'codexSharedNativeCorrupt', 'codexExtensionScopeConflict', 'codexSurfaceOwnerCollision', 'codexSurfaceNativeIdentityMissing',
  'codexReconcileEvidenceInvalid', 'codexScopePathAlias', 'codexNativeKindUnsupported', 'codexSystemCliUnsupported',
  'codexCliNotFound', 'codexNativeObservationFailed', 'codexProjectActivationUnconfirmed',
  'codexActivationPostcheckFailed', 'codexNativeInstallIncomplete', 'codexNativeObservationUnavailable',
  'cursorWorkspaceOpenMissing', 'cursorWorkspaceOpenUnconfirmed', 'grokProjectAuthorizationDenied',
  'opencodeNativeObservationRequired', 'opencodePluginLoadFailed', 'permissionRelatedProjectUpdateIncomplete',
  'permissionOwnershipWriteFailed', 'permissionConfigurationConflict',
  // Platform projection and marketplace validation errors propagated through native preparation.
  'cursorWorkspaceHookInvalid', 'marketplaceGenerationNotPrepared', 'marketplaceRootInvalid',
  'platformMarketplaceNameConflict', 'platformMarketplaceNameInvalid', 'platformMarketplaceProjectionInvalid',
  'platformMarketplaceRouteUnsupported', 'platformMarketplaceSourceInvalid',
  'platformProjectionAgentFieldsUnsupported', 'platformProjectionAgentRegistrationUnsupported',
  'platformProjectionAgentRequiresSupplement', 'platformProjectionCapabilityUnsupported',
  'platformProjectionCommandResourceConflict', 'platformProjectionCommandResourceUnverified',
  'platformProjectionConditionalAgentInstructionUnsupported', 'platformProjectionGenericKindUnsupported',
  'platformProjectionHookEventUnsupported', 'platformProjectionHookFeedbackUnsupported',
  'platformProjectionHookMatcherUnsupported', 'platformProjectionIdentityConflict',
  'platformProjectionInputMismatch', 'platformProjectionInstructionAudienceUnsupported',
  'platformProjectionInstructionCoverageUnsupported', 'platformProjectionInstructionPathsUnsupported',
  'platformProjectionInstructionScopeUnsupported', 'platformProjectionInstructionTooLarge',
  'platformProjectionInvocationPolicyUnsupported', 'platformProjectionMcpTransportUnsupported',
  'platformProjectionNameConflict', 'platformProjectionNameInvalid', 'platformProjectionPathConflict',
  'platformProjectionPathInvalid', 'platformProjectionPromptModeUnsupported', 'platformProjectionRenderUnitInvalid',
  'platformProjectionResourceMismatch', 'platformProjectionResourceMissing',
  'platformProjectionShellArgumentUnsupported', 'platformProjectionSkillMetadataConflict',
  'platformProjectionSkillMetadataUnsupported', 'platformProjectionSkillPolicyConflict',
  'platformProjectionSkillPolicyInvalid', 'platformProjectionStagingInvalid',
  'platformProjectionSupplementKindUnsupported', 'platformProjectionSupplementUnsupported',
  'sharedConfigurationInvalid', 'agentReferenceInvalid', 'platformPluginIdentityInvalid',
  'platformEmptyStateStaticSourceInvalid', 'platformEmptyStateConfigInvalid',
  // Fixed delivery notices and reason codes (not arbitrary runtime text).
  'piAgentConsumerUnavailable', 'piConfigurationUnconfirmed', 'piProjectTrustRequired',
  'piAgentConsumerMissing', 'piAgentConsumerDisabled', 'piAgentPackageSourceUnsupported', 'piAgentPackageAccessDenied',
  'skillInvocationPolicyNotGuaranteed', 'invocationControlUnsupported', 'invocationControlDegraded', 'noBoundExecutor',
]);
const deploymentStaleReasons = new Set(['deploymentInputsChanged', 'clientDiscoveryChanged', 'deploymentObservationChanged',
  'deploymentReferencesChanged', 'deploymentPathsChanged', 'marketplaceChanged', 'deploymentEvidenceReadFailed']);
// A few existing reasons distinguish stale checks and cleanup failures without publishing free-form messages.
const receiptReasons = new Set(['operationPlanStale: client discovery changed after the ordinary observation.',
  'operationPlanStale: deployment evidence changed after the ordinary observation.',
  'operationPlanStale: deployment evidence changed before source registration.',
  'operationPlanStale: deployment evidence changed during source registration.',
  'operationPlanStale: deployment evidence changed.',
  'The deployment evidence changed. Prepare and confirm a new operation.',
  'Process cleanup could not be confirmed.',
  'Process cleanup could not be confirmed. Check the client before retrying.',
  'Process cleanup could not be confirmed. Check status before retrying.',
  'The preApply process cleanup could not be confirmed.']);

// Match the subject before filtering codes: an exact but redacted diagnostic
// must not become a less-specific failure of a different plugin.
function* matchingReceiptDiagnostics(value, pluginIds, platform, scope, errorsOnly = false) {
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item?.code !== 'string' || !item.code || (errorsOnly && ['warning', 'info'].includes(item.severity))) continue;
    let subject;
    if (item.subject !== undefined) {
      if (!item.subject || typeof item.subject !== 'object' || Array.isArray(item.subject)) continue;
      const { pluginId, sourceId, target, scope: subjectScope } = item.subject;
      const requested = pluginId === undefined ? pluginIds : pluginIds?.filter(id => id === pluginId);
      if (pluginId !== undefined && !requested?.length
        || sourceId !== undefined && !requested?.some(id => id.split('/')[0] === sourceId)
        || target !== undefined && target !== platform
        || subjectScope !== undefined && (!['user', 'project'].includes(subjectScope) || scope && subjectScope !== scope)) continue;
      subject = Object.fromEntries(Object.entries({ pluginId, sourceId, target, scope: subjectScope }).filter(([, v]) => v !== undefined));
      if (!Object.keys(subject).length) continue;
    }
    yield { item, subject };
  }
}

function* receiptFacts(value, pluginIds, platform, scope, errorsOnly = false) {
  for (const { item, subject } of matchingReceiptDiagnostics(value, pluginIds, platform, scope, errorsOnly)) {
    if (!receiptCodes.has(item.code)) continue;
    const reasonCode = item.detail?.reasonCode;
    const safeReason = receiptCodes.has(reasonCode) || item.code === 'operationPlanStale' && deploymentStaleReasons.has(reasonCode);
    yield { code: item.code, ...(['error', 'warning', 'info'].includes(item.severity) ? { severity: item.severity } : {}),
      ...(subject ? { subject } : {}), ...(safeReason ? { reasonCode } : {}), ...(receiptReasons.has(item.message) ? { reason: item.message } : {}) };
  }
}

export function receiptDiagnostics(value, pluginIds, platform, scope) {
  const diagnostics = [];
  for (const fact of receiptFacts(value, pluginIds, platform, scope)) {
    diagnostics.push(fact);
    if (diagnostics.length === 8) break;
  }
  return diagnostics.length ? { diagnostics } : {};
}

function deploymentDiagnostics(target) {
  const rows = value => Array.isArray(value) ? value : [];
  return rows(target?.deploymentReceipts).flatMap(receipt => [
    ...rows(receipt?.diagnostics), ...rows(receipt?.effects).flatMap(effect => rows(effect?.diagnostics)),
  ]);
}

export function targetReceiptBlockers(target) {
  const codes = Array.isArray(target.blockerCodes) ? target.blockerCodes : [];
  return { blockerCodes: codes.filter(code => receiptCodes.has(code)).slice(0, 16),
    ...receiptDiagnostics(deploymentDiagnostics(target), [target.pluginId], target.target, target.scope) };
}

export function installReceiptCodes(value, target, pluginId, platform, scope) {
  const targetCodes = Array.isArray(target?.blockerCodes) ? target.blockerCodes : [];
  const tier = () => ({ present: false, codes: new Set() });
  const add = (entry, code) => {
    entry.present = true;
    if (receiptCodes.has(code)) entry.codes.add(code);
  };
  const exact = tier();
  const plugin = tier();
  const scoped = tier();
  const batch = tier();
  for (const code of targetCodes) add(exact, code);
  for (const { item } of matchingReceiptDiagnostics(deploymentDiagnostics(target), [pluginId], platform, scope, true)) {
    add(exact, item.code);
  }
  // receiptResult emits both target diagnostics and recoverySummaryErrors. The summary
  // can name a provider on its consumer's error or repeat a target's error without a subject.
  const localized = new Set((value.data?.nodeResults ?? []).flatMap(row => Array.isArray(row?.blockerCodes) ? row.blockerCodes : []));
  for (const { item, subject } of matchingReceiptDiagnostics(value.diagnostics, [pluginId], platform, scope, true)) {
    if (subject?.pluginId === pluginId && subject.target === platform && subject.scope === scope) add(exact, item.code);
    else if (subject?.pluginId) add(plugin, item.code);
    else if (subject) add(scoped, item.code);
    else if (!localized.has(item.code)) add(batch, item.code);
  }
  for (const entry of [exact, plugin, scoped, batch]) {
    if (!entry.present) continue;
    // Explanatory text, not a claimed CLI diagnostic code. Keep the fact that
    // this target is blocked without leaking the unknown string or borrowing
    // a less-specific reason.
    return entry.codes.size ? [...entry.codes].slice(0, 16) : ['unrecognized blocker (redacted)'];
  }
  return [];
}

// Physical outputs of the public single-component and shipped Catalog qualifications.
export function nativePath(ctx, spec, kind, packageRoot, name) {
  const { platform, scope, project, env } = ctx;
  const resource = 'aw-' + spec.id.replace('/', '-');
  if (platform === 'generic') return path.join(scope === 'project' ? project : env.HOME, '.agents/skills', name, 'SKILL.md');
  if (kind === 'agent' && platform === 'codex') return path.join(scope === 'project' ? path.join(project, '.codex') : env.CODEX_HOME,
    'agents', resource + '-' + name + '.toml');
  if (kind === 'instruction' && platform === 'grok') return path.join(scope === 'project' ? path.join(project, '.grok') : env.GROK_HOME,
    'rules', resource + '-' + name + '.md');
  assert(packageRoot, 'Missing native package path for ' + spec.id + '/' + kind);
  let file;
  if (kind === 'skill') file = 'skills/' + name + '/SKILL.md';
  else if (kind === 'agent') {
    const projectedName = platform === 'claude' ? name : resource + '-' + name;
    file = platform === 'copilot' ? 'com.github.copilot/agents/' + projectedName + '.agent.md'
      : 'agents/' + projectedName + '.md';
  }
  else if (['opencode', 'pi'].includes(platform)) file = 'index.mjs';
  else if (kind === 'hook') file = platform === 'antigravity' ? 'hooks.json' : platform === 'copilot' ? 'com.github.copilot/hooks/hooks.json' : 'hooks/hooks.json';
  else if (kind === 'mcp') file = platform === 'antigravity' ? 'mcp_config.json' : ['copilot', 'cursor'].includes(platform) ? 'mcp.json' : '.mcp.json';
  else if (['claude', 'codex'].includes(platform)) file = 'scripts/aw-instructions.mjs';
  else if (platform === 'antigravity') file = 'rules/AGENTS.md';
  else if (platform === 'copilot') file = 'com.github.copilot/rules/' + name + '.md';
  else if (platform === 'cursor') file = 'rules/' + name + '.mdc';
  assert(file, 'No independent path for ' + platform + '/' + kind);
  return path.join(packageRoot, file);
}

export async function readInstalled(ctx, file, expected) {
  const real = await fs.realpath(file);
  const relative = path.relative(ctx.root, real);
  assert(relative && !path.isAbsolute(relative) && !relative.startsWith('..'), 'Expected an isolated installation path');
  const bytes = await fs.readFile(real);
  const digest = sha256(bytes);
  if (Buffer.isBuffer(expected)) assert.equal(digest, sha256(expected), 'Installed Skill digest mismatch in ' + relative);
  else assert(bytes.toString('utf8').includes(expected), 'Missing authored content in ' + relative);
  return { path: relative.split(path.sep).join('/'), sha256: digest };
}

export function targetOf(result, ctx, id, allowBlockers = false) {
  assert.equal(result.data.schemaVersion, 3);
  const status = result.command === 'plugin.status';
  const targets = status ? result.data.inventory.flatMap(item => item.targetResults) : result.data.nodeResults;
  const rows = targets.filter(item => item.pluginId === id && (status ? item.requirementScope : item.scope) === ctx.scope
    && item.target === ctx.platform);
  assert.equal(rows.length, 1, id + ': missing or duplicate target');
  if (!allowBlockers) assert.deepEqual(rows[0].blockerCodes, []);
  return rows[0];
}

export function assessmentOf(target) {
  return 'own' in target ? target.own : target.postAssessment;
}

export function deploymentEvidence(target) {
  if ('own' in target) return target.own?.deployments.map(unit => unit.platformObservation) ?? [];
  return target.deploymentObservations ?? target.deploymentReceipts ?? [];
}

export function nativePackage(target, id = target.pluginId) {
  const after = deploymentEvidence(target).map(record => record.after)
    .find(state => state?.package === 'present' && state.ownership === 'aw' && state.nativeIdentity?.packageId === id.split('/')[1]);
  return after?.nativeIdentity?.sourceLocation;
}

export function checkSettled(result) {
  assert.equal(result.data.schemaVersion, 3);
  assert.equal(result.data.inSync, true);
  assert.equal(result.data.allSatisfied, true);
  for (const [unit, counts] of [['target', result.data.targetCounts], ['root', result.data.rootCounts]]) {
    assertStatusCounts(result.data, unit, { ready: counts.ready, notApplicable: counts.notApplicable });
  }
}
