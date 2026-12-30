import path from 'node:path';

import type { CatalogSourceResolution, PluginMeta } from '../types.js';
import type { DebugLogger } from '../output/model.js';

import { isPortablePlatformTarget, PORTABLE_PLATFORM_TARGETS, type ComponentUnmet } from '@lesliechan721/aw-plugin-core';
import { getPlatformFeatureRegistry, isSkillInvocationFeature, resolveBundlePlatformRoot, type FeatureRequirement } from '@lesliechan721/aw-plugin-core/manifest';

import { advanceAwHomeMutationEpoch, awHomeMutationEpoch, withAwHomeMutationLock, type AwHomeMutationToken } from '../utils/aw-home-mutation-lock.js';
import {
  catalogOperationBindingsMatch,
  CatalogPreparationReadScope,
  recheckCatalogClosureForCommit,
  selectCatalogOperationContext,
  type CatalogOperationContext,
} from '../utils/catalog-operation-context.js';
import { CatalogGenerationError } from '../utils/catalog-generation-error.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import { recoveryInterruptionCode } from '../recovery/interruption.js';
import type { RecoveryDiagnostic } from '../recovery/receipt.js';
import { PluginConfigDiagnosticError } from '../utils/plugin-config-diagnostics.js';
import { mapInstallReads, type InstallAdmission } from '../recovery/install-concurrency.js';
import type { ScopeContext } from '../intent/scope-context.js';
import { parsePortableSkillFrontmatter, validatePortableSkillName } from '../utils/dynamic-skill-tree.js';
import { isDeliveryCapabilityGap } from '../utils/component-gap.js';
import { skillInvocationWarning } from '../utils/skill-invocation-warning.js';
import { validateRuntimeSkillClosure } from '../utils/runtime-skill-closure.js';
import type { PreparedArtifactRenderResults } from '../utils/artifact-renderer.js';
import { materializePortableSkillsToDirectory } from './commands.js';
import {
  publishPortableGeneration, resolvePortableCatalogBindingInput, type PortableCatalogBindingInput, type PortableGenerationCheck, type ResolveLocalCommandRecord,
} from './materializer.js';
import { assertPortablePath, portableJsonDigest, readHistoricalPortableMaterialization } from './historical-materialization.js';
import { portableRecoveryLayout, type PortableAgent } from './recovery-layout.js';
import {
  observePortableSkill, publishPortableSkill, removePortableSkill, scanPortableSkills,
  type PortableObservationReads, type PortableDeploymentFootprint, type PortableOwnerIdentity, type PortableSkillObservation,
} from './writer.js';

export type { PortableAgent } from './recovery-layout.js';
export interface PortableRecoveryOptions {
  resolveCommandRecord?: ResolveLocalCommandRecord;
  onScriptExecuted?: () => void;
  scope: 'user' | 'project';
  context: ScopeContext;
  selector: string;
  cliVersion: string;
  agents: PortableAgent[];
  excludedPluginIds?: string[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  catalogOperationContext?: CatalogOperationContext;
  catalogContextMode?: 'pinned' | 'current';
  dryRun?: boolean;
  scriptTimeoutMs?: number;
  cleanup?: PortableCleanupOptions;
}
export interface PortableTarget {
  componentId?: string;
  deployment?: PortableDeploymentFootprint;
  sourceContentDigest?: string;
  sourceIdentity?: string;
  skill: string;
  agent: PortableAgent;
  physicalPath: string;
  providerPluginId: string;
  expectedDigest: string;
  configDigest?: string;
  installedDigest?: string;
  oldGenerationDigest?: string;
  sourcePath?: string;
  ownership: 'aw' | 'external' | 'unknown';
  observation: 'absent' | 'satisfied' | 'drifted' | 'conflict' | 'unknown';
  contentState?: 'current' | 'stale' | 'damaged' | 'unknown';
  inputDrift?: boolean;
  staticInputConfirmed?: boolean;
  associatedAgents: string[];
  disposition?: 'write' | 'remove' | 'retain';
  blocker?: string;
  ownerIdentity?: PortableOwnerIdentity;
  observationEvidence?: PortableSkillObservation;
  invocationWarning?: RecoveryDiagnostic;
}
export function normalizePortableSkillName(name: string): string {
  validatePortableSkillName(name);
  return name;
}
export interface PortableComponentGap extends ComponentUnmet {
  providerPluginId: string;
  agent: PortableAgent;
  renderScope: 'user' | 'project';
}
export interface PortablePreparation {
  options: PortableRecoveryOptions;
  root: string;
  generation: string;
  generations?: Partial<Record<PortableAgent, string>>;
  logicalIdentity: string;
  targets: PortableTarget[];
  blockers: string[];
  globalBlockers: string[];
  unmet: PortableComponentGap[];
  intentionalEmpty: boolean;
  evidenceDigest: string;
  bindingDigest?: string;
  mode?: 'deploy' | 'cleanup';
  cleanupOptions?: PortableCleanupOptions;
  diagnostics?: PortablePreparationDiagnostic[];
  policyNotices?: RecoveryDiagnostic[];
}
interface PortablePreparationDiagnostic {
  code: string;
  agent: PortableAgent;
  stage: 'catalog-binding' | 'generation-path' | 'materialize' | 'materialization-read' | 'skill-validation' | 'output-observation';
  systemCode?: string;
  configDiagnostic?: RecoveryDiagnostic;
}

const SAFE_FILESYSTEM_CODES = new Set([
  'EACCES', 'EBUSY', 'EEXIST', 'EIO', 'EISDIR', 'ELOOP', 'EMFILE', 'ENAMETOOLONG',
  'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'ENOTEMPTY', 'EPERM', 'EROFS', 'EXDEV', 'EINVAL',
]);

/** Supplement the existing blocker with fixed stages and known errno names only. */
export function portablePreparationDiagnostic(prepared: PortablePreparation,
  diagnostic: RecoveryDiagnostic, agent: PortableAgent): RecoveryDiagnostic {
  const detail = prepared.diagnostics?.find((entry) => entry.code === diagnostic.code && entry.agent === agent);
  if (!detail) return diagnostic;
  if (detail.configDiagnostic) return detail.configDiagnostic;
  return { ...diagnostic, message: `${diagnostic.message}准备阶段：${detail.stage}${detail.systemCode ? `；文件系统错误：${detail.systemCode}` : ''}。` };
}
export interface PortableExecutionTarget extends PortableTarget {
  execution: 'not-run' | 'no-op' | 'applied' | 'failed';
  blockers: string[];
}
/** A rejected Review still identifies the requested Skill, but no longer proves its installed state. */
export function unobservedPortableTarget(target: PortableTarget, code: string): PortableExecutionTarget {
  return {
    skill: target.skill, agent: target.agent, physicalPath: target.physicalPath,
    providerPluginId: target.providerPluginId, expectedDigest: target.expectedDigest,
    disposition: target.disposition, associatedAgents: target.associatedAgents,
    execution: 'not-run', observation: 'unknown', ownership: 'unknown', contentState: 'unknown', blockers: [code],
  };
}
export interface PortableExecution {
  reviewProblem?: RecoveryDiagnostic;
  targets: PortableExecutionTarget[];
  blockers: string[];
  globalBlockers: string[];
  unmet: PortableComponentGap[];
  execution: 'not-run' | 'no-op' | 'applied' | 'partial' | 'failed';
  outputsMayHaveChanged: boolean;
}
export class PortableInterruptedError extends Error {
  constructor(readonly result: PortableExecution, cause: unknown) {
    super('Portable recovery was interrupted.', { cause });
  }
}

export interface CompletedPortableFootprint {
  disposition: 'write' | 'remove';
  configDigest?: string;
  evidenceDigest: string;
  physicalPath: string;
  expectedDigest: string;
  providerPluginId: string;
  logicalIdentity: string;
}

export interface CheckedPortableProgress {
  completed: CompletedPortableFootprint[];
  failed: Array<{ logicalIdentity: string; outcome: PortableExecutionTarget }>;
}

function selectedAgents(agents: readonly PortableAgent[]): PortableAgent[] {
  if (agents.some((agent) => !isPortablePlatformTarget(agent)) || new Set(agents).size !== agents.length) {
    throw new Error('portableInvalidAgentSelection');
  }
  return [...agents];
}

function fromObservation(observed: PortableSkillObservation, agent: PortableAgent,
  providerPluginId: string, expectedDigest: string): PortableTarget {
  return { skill: observed.skill, agent, physicalPath: observed.physicalPath, providerPluginId, expectedDigest,
    ownership: observed.ownership, observation: observed.observation, contentState: observed.contentState,
    associatedAgents: [agent], ...(observed.installedDigest ? { installedDigest: observed.installedDigest } : {}),
    ...(observed.blocker ? { blocker: observed.blocker } : {}),
    ...(observed.recoverableIdentity ? { ownerIdentity: observed.recoverableIdentity } : {}),
    observationEvidence: observed };
}

/** The surviving markers describe the generation actually written for this provider.
 * A newer prepared generation may introduce or drop names independently. */
export async function inspectInstalledPortableFootprint(targets: readonly PortableTarget[],
  retained: readonly PortableExtraObservation[], reads?: PortableObservationReads): Promise<{
  skills: readonly PortableTarget[]; expected?: ReadonlySet<string>;
}> {
  const skills = new Map(targets.map((target) => [target.skill, target]));
  for (const { evidence, agent, pluginId } of retained) {
    if (!skills.has(evidence.skill)) skills.set(evidence.skill, fromObservation(evidence, agent, pluginId, ''));
  }
  const owned = [...skills.values()].flatMap((target) => target.observationEvidence?.owner ? [target.observationEvidence.owner] : []);
  const first = owned[0];
  const footprint = first?.deployment;
  if (!first || !footprint || !owned.every(({ deployment }) => JSON.stringify(deployment?.skills) === JSON.stringify(footprint.skills))) {
    return { skills: [...skills.values()] };
  }
  const root = path.dirname(skills.get(first.skill)!.physicalPath);
  for (const { name, id } of footprint.skills) {
    if (skills.has(name)) continue;
    const identity = { pluginId: first.pluginId, logicalIdentity: first.logicalIdentity, scope: first.scope, platform: first.platform, skill: name };
    const observed = await observePortableSkill({ reads, destinationRoot: root, skill: name, identity });
    skills.set(name, { ...fromObservation(observed, first.platform, first.pluginId, ''), componentId: id });
  }
  return { skills: [...skills.values()], expected: new Set(footprint.skills.map(({ name }) => name)) };
}

/** A directly declared User provider cannot bind to its Project fallback. If no
 * owned copy was inventoried, only its exact physical slots can shadow it. */
export async function inspectStaticPortableCopy(plugin: PluginMeta, context: ScopeContext, reads: PortableObservationReads,
  source: CatalogSourceResolution | undefined, catalogReadScope?: CatalogPreparationReadScope): Promise<PortableTarget[] | undefined> {
  if (!source || !plugin.pluginId || source.logicalIdentity !== plugin.catalogLogicalIdentity
    || source.sourceIdentity !== plugin.sourceIdentity || source.sourceId !== plugin.sourceId) return;
  await CatalogPreparationReadScope.validateEntries(catalogReadScope, source, [plugin.manifest.name]);
  const layout = portableRecoveryLayout(context);
  const { skillsRoot } = await resolveBundlePlatformRoot(plugin.rootDir, 'generic', plugin.manifest);
  if (!skillsRoot || !await assertPortablePath(plugin.rootDir, skillsRoot, reads.stat)
    || !(await reads.stat(skillsRoot)).isDirectory()) return;
  const names = await reads.entries(skillsRoot);
  if (!names.length) return;
  const targets: PortableTarget[] = [];
  for (const skill of names) {
    validatePortableSkillName(skill);
    const identity = { pluginId: plugin.pluginId, logicalIdentity: source.logicalIdentity,
      platform: 'generic' as const, scope: context.scope, skill };
    const observed = await observePortableSkill({ reads, destinationRoot: layout.targetRoot('generic'), skill, identity });
    if (observed.observation !== 'absent' && observed.ownership !== 'external') return;
    targets.push(fromObservation(observed, 'generic', identity.pluginId, ''));
  }
  return targets;
}

function finalizePreparation(base: PortablePreparation): PortablePreparation {
  const blockers = [...new Set([...base.globalBlockers, ...base.targets.flatMap((target) => target.blocker ? [target.blocker] : [])])];
  return { ...base, blockers, evidenceDigest: portableJsonDigest({ mode: base.mode, binding: base.bindingDigest,
    agents: base.options.agents, excludedPluginIds: [...(base.options.excludedPluginIds ?? [])].sort(),
    targets: base.targets, globalBlockers: base.globalBlockers, unmet: base.unmet, intentionalEmpty: base.intentionalEmpty,
    ...(base.cleanupOptions ? { force: Boolean(base.cleanupOptions.force), retainedTargets: base.cleanupOptions.retainedTargets } : {}) }) };
}

function hasPortableInputDrift(owner: PortableSkillObservation['owner'],
  configDigest: string | undefined, staticInput: string | undefined): boolean {
  if (!owner) return false;
  const recordedStatic = owner.deployment?.staticInputDigest;
  return (configDigest !== undefined && owner.configDigest !== configDigest)
    || (staticInput !== undefined && recordedStatic !== undefined && recordedStatic !== staticInput);
}

/** Compare the recorded inputs while preserving the result of the installed tree check. */
async function observeUnpreparedOwnedTargets(options: {
  destinationRoot: string;
  reads?: PortableObservationReads;
  agent: PortableAgent;
  scope: 'user' | 'project';
  logicalIdentity: string;
  providerConfigs: ReadonlyArray<readonly [string, string]>;
  staticProviderInputs: PortableCatalogBindingInput['staticProviderInputs'];
  excludedPluginIds?: readonly string[];
  signal?: AbortSignal;
}): Promise<Pick<PortablePreparation, 'targets' | 'unmet'>> {
  const providers = new Map(options.providerConfigs);
  const installed = await scanPortableSkills({ destinationRoot: options.destinationRoot, platform: options.agent,
    scope: options.scope, signal: options.signal, reads: options.reads,
    checkContent: (identity) => providers.has(identity.pluginId) && identity.logicalIdentity === options.logicalIdentity
      && !options.excludedPluginIds?.includes(identity.pluginId) });
  const byProvider = new Map<string, PortableSkillObservation[]>();
  for (const observed of installed.targets) {
    const owner = observed.owner ?? observed.recoverableIdentity;
    if (!owner || owner.logicalIdentity !== options.logicalIdentity || !providers.has(owner.pluginId)
      || options.excludedPluginIds?.includes(owner.pluginId)) continue;
    const group = byProvider.get(owner.pluginId) ?? [];
    group.push(observed);
    byProvider.set(owner.pluginId, group);
  }
  const targets: PortableTarget[] = [];
  const unmet: PortableComponentGap[] = [];
  for (const [providerPluginId, group] of byProvider) {
    const configDigest = providers.get(providerPluginId)!;
    const input = options.staticProviderInputs?.[providerPluginId];
    // A surviving marker alone cannot prove that its sibling Skills still exist.
    const names = new Set(group.map(({ skill }) => skill));
    const verifiedStatic = input !== undefined && group.every(({ observation, owner }) =>
      observation === 'satisfied' && owner?.configDigest === configDigest
      && owner.deployment?.staticInputDigest === input.digest
      && owner.deployment.skills.length === names.size && owner.deployment.skills.every(({ name }) => names.has(name)));
    // Gaps recomputed from the active declarations are known even when the installed copy needs preparation.
    if (input) {
      unmet.push(...input.unmet.map((gap) => ({ ...gap, providerPluginId, agent: options.agent, renderScope: options.scope })));
    }
    for (const observed of group) {
      const inputDrift = hasPortableInputDrift(observed.owner, configDigest, input?.digest);
      const current: PortableSkillObservation = observed.observation !== 'satisfied' || verifiedStatic ? observed
        : inputDrift ? { ...observed, observation: 'drifted', contentState: 'stale' }
          : { ...observed, observation: 'unknown', contentState: 'unknown' };
      targets.push({ ...fromObservation(current, options.agent, providerPluginId, ''), configDigest, inputDrift,
        staticInputConfirmed: verifiedStatic, disposition: 'write', ownerIdentity: observed.owner ?? observed.recoverableIdentity });
    }
  }
  return { targets, unmet };
}

async function collectPreparation(rawOptions: PortableRecoveryOptions, allowMaterialize: boolean,
  catalogReadScope?: CatalogPreparationReadScope, generations?: Map<string, Promise<void>>,
  preparedResults?: PreparedArtifactRenderResults, reads?: PortableObservationReads): Promise<PortablePreparation> {
  rawOptions.signal?.throwIfAborted();
  const options = { ...rawOptions, agents: selectedAgents(rawOptions.agents), env: rawOptions.context.env };
  const layout = portableRecoveryLayout(options.context);
  if (options.scope !== layout.scope) throw new Error('portableEnvironmentUnsupported');
  const base: PortablePreparation = { options, root: options.selector, generation: '', generations: {}, logicalIdentity: '',
    targets: [], blockers: [], globalBlockers: [], unmet: [], intentionalEmpty: false, evidenceDigest: '', mode: 'deploy' };
  if (new Set(options.agents.map((agent) => layout.targetRoot(agent))).size !== options.agents.length) {
    return finalizePreparation({ ...base, globalBlockers: ['portableOutputConflict'] });
  }
  const bindings: Array<[PortableAgent, string]> = [];
  let confirmedInputs = 0;
  let expectedSkills = 0;
  for (const agent of options.agents) {
    options.signal?.throwIfAborted();
    let stage: PortablePreparationDiagnostic['stage'] = 'catalog-binding';
    try {
      const { providerConfigs = [], policyNotices = [], staticProviderInputs, sourceContentDigests, localCommandRecords, ...bindingInput } = await resolvePortableCatalogBindingInput({
        ...options, platform: agent, cwd: layout.cwd, catalogReadScope });
      const applicableNotices = policyNotices.filter((notice) => !notice.subject?.pluginId || !options.excludedPluginIds?.includes(notice.subject.pluginId));
      if (applicableNotices.length) (base.policyNotices ??= []).push(...applicableNotices);
      const generation = path.join(layout.generationRoot, portableJsonDigest(options.selector).slice(7),
        // Previous generations requested only Skills and cannot account for the other component kinds.
        portableJsonDigest({ platform: agent, bindingInput, componentDelivery: 'all-kinds',
          // Skill bytes depend on whether a verified package can accept the invocation.
          ...(Object.keys(localCommandRecords).length ? { commandReachability: Object.entries(localCommandRecords).map(([id, record]) =>
            [id, Boolean(record && (record.routes.fallback || record.routes.subcommands.length))]) } : {}),
        }).slice(7));
      base.generations![agent] = generation;
      if (!base.generation) base.generation = generation;
      stage = 'generation-path';
      let checked: PortableGenerationCheck | undefined;
      if (!await assertPortablePath(path.parse(generation).root, generation, reads?.stat)) {
        if (!allowMaterialize) {
          base.logicalIdentity = bindingInput.source.logicalIdentity;
          bindings.push([agent, portableJsonDigest(bindingInput)]);
          stage = 'output-observation';
          const observed = await observeUnpreparedOwnedTargets({ reads, destinationRoot: layout.targetRoot(agent),
            agent, scope: options.scope, logicalIdentity: base.logicalIdentity, providerConfigs, staticProviderInputs,
            excludedPluginIds: options.excludedPluginIds, signal: options.signal });
          base.targets.push(...observed.targets);
          base.unmet.push(...observed.unmet);
          base.globalBlockers.push('needs-preparation');
          continue;
        }
        stage = 'materialize';
        checked = await publishPortableGeneration(generations ?? new Map(), generation, (proof) =>
          materializePortableSkillsToDirectory({ ...options, ...proof, platform: agent, cwd: layout.cwd,
            out: generation, allowEmpty: true, allowUnmet: true, preparedResults, localCommandRecords,
            catalogContextMode: options.catalogContextMode, dryRun: options.dryRun }, catalogReadScope));
      }
      stage = 'materialization-read';
      const materialized = await readHistoricalPortableMaterialization({ generationRoot: layout.generationRoot,
        scope: options.scope, rootDir: generation, pluginId: options.selector,
        logicalIdentity: bindingInput.source.logicalIdentity, platform: agent });
      if (JSON.stringify(materialized.binding.source) !== JSON.stringify(bindingInput.source)
        || materialized.binding.profile.inputDigest !== bindingInput.profile.inputDigest) {
        base.globalBlockers.push('operationReviewStale'); continue;
      }
      base.logicalIdentity = bindingInput.source.logicalIdentity;
      bindings.push([agent, materialized.binding.finalDigest]);
      const candidates = materialized.marker.selectedSkills.filter((candidate) =>
        !options.excludedPluginIds?.includes(candidate.providerPluginId));
      const incompleteProviders = new Set<string>();
      const skillIds = new Map<string, string>();
      const gaps = materialized.binding.preparation.flatMap((unit): PortableComponentGap[] => {
        const providerPluginId = `${materialized.binding.source.kind === 'catalog-snapshot' ? materialized.binding.source.sourceId : ''}/${unit.plugin}`;
        if (options.excludedPluginIds?.includes(providerPluginId)) return [];
        if (unit.unmet.some((gap) => !isDeliveryCapabilityGap(gap) || !unit.declaredGapIds?.includes(gap.id))) {
          incompleteProviders.add(providerPluginId);
        }
        for (const component of unit.components.filter((entry) => entry.kind === 'skill')) {
          skillIds.set(`${providerPluginId}/${component.name}`, component.id);
        }
        return unit.unmet.map((gap) => ({ ...gap, providerPluginId, agent, renderScope: unit.renderScope }));
      });
      base.unmet.push(...gaps);
      expectedSkills += candidates.length;
      confirmedInputs += 1;
      if (gaps.some((gap) => !isDeliveryCapabilityGap(gap)) && !candidates.length) base.globalBlockers.push('portableComponentsUnmet');
      stage = 'skill-validation';
      if (new Set(candidates.map((candidate) => normalizePortableSkillName(candidate.name))).size !== candidates.length) {
        base.globalBlockers.push('portableOutputConflict'); continue;
      }
      const invocationWarnings = new Map<string, RecoveryDiagnostic>();
      for (const candidate of candidates) {
        const source = path.join(generation, 'skills', candidate.name);
        const tree = materialized.validateSkillDirectory(candidate.name);
        const { metadata } = parsePortableSkillFrontmatter(tree.files['SKILL.md']!.toString('utf8'));
        if (metadata && typeof metadata === 'object') {
          const requested = Object.entries(metadata).flatMap(([feature, value]): FeatureRequirement[] => {
            if (!isSkillInvocationFeature(feature) || typeof value !== 'string') return [];
            const values = value ? value.split(',') : [];
            if (values.some((entry) => !getPlatformFeatureRegistry()[feature]?.values?.includes(entry))) return [];
            return [{ feature, ...(values.length ? { values } : {}) }];
          });
          const warning = skillInvocationWarning(candidate.name, requested,
            { pluginId: candidate.providerPluginId, target: agent, scope: options.scope });
          if (warning) invocationWarnings.set(candidate.name, warning);
        }
        const logicalSkillDigest = materialized.logicalSkillDigest(candidate.name);
        const closureKey = materialized.skillClosureKey(candidate.name);
        if (await checked?.(tree, logicalSkillDigest)) {
          catalogReadScope?.markVerifiedPortableGenerationClosure(generation, closureKey);
        } else if (!catalogReadScope?.hasVerifiedPortableGenerationClosure(generation, closureKey)) {
          await validateRuntimeSkillClosure(source);
          catalogReadScope?.markVerifiedPortableGenerationClosure(generation, closureKey);
        }
      }
      stage = 'output-observation';
      const footprints = new Map<string, PortableDeploymentFootprint>();
      for (const { providerPluginId, name } of candidates) {
        const footprint = footprints.get(providerPluginId) ?? { skills: [] };
        footprint.skills.push({ name, id: skillIds.get(`${providerPluginId}/${name}`) ?? `skill:${name}` });
        // A read-only snapshot check can skip Skill frontmatter and cannot reconstruct omitted Skills.
        if (!gaps.some((gap) => gap.providerPluginId === providerPluginId && (gap.kind === 'skill' || !isDeliveryCapabilityGap(gap)))) {
          footprint.staticInputDigest = staticProviderInputs?.[providerPluginId]?.digest;
        }
        footprints.set(providerPluginId, footprint);
      }
      for (const candidate of candidates) {
        options.signal?.throwIfAborted();
        const identity: PortableOwnerIdentity = { pluginId: candidate.providerPluginId,
          logicalIdentity: base.logicalIdentity, platform: agent, scope: options.scope, skill: candidate.name };
        const configDigest = candidate.configDigest ?? materialized.binding.profile.inputDigest;
        const expectedDigest = materialized.logicalSkillDigest(candidate.name);
        const sourceContentDigest = sourceContentDigests?.[candidate.providerPluginId];
        const observed = await observePortableSkill({ reads, destinationRoot: layout.targetRoot(agent),
          skill: candidate.name, identity, expectedDigest, configDigest, sourceContentDigest, deployment: footprints.get(candidate.providerPluginId) });
        base.targets.push({ ...fromObservation(observed, agent, candidate.providerPluginId, expectedDigest),
          ...(invocationWarnings.has(candidate.name) ? { invocationWarning: invocationWarnings.get(candidate.name) } : {}),
          sourceContentDigest, deployment: footprints.get(candidate.providerPluginId),
          componentId: skillIds.get(`${candidate.providerPluginId}/${candidate.name}`),
          sourceIdentity: materialized.binding.source.kind === 'catalog-snapshot' ? materialized.binding.source.catalogSourceIdentity : undefined,
          configDigest, inputDrift: observed.contentState === 'stale' || Boolean(observed.owner && observed.owner.configDigest !== configDigest),
          sourcePath: path.join(generation, 'skills', candidate.name), ownerIdentity: identity, disposition: 'write',
          // A complete matching identity is sufficient to repair damaged weak metadata.
          ...(observed.blocker === 'portableOwnerDamaged' ? { blocker: undefined } : {}) });
      }
      const providers = new Set([materialized.marker.plugin.id, ...materialized.marker.dependencies]
        .filter((pluginId) => !options.excludedPluginIds?.includes(pluginId)));
      const installed = await scanPortableSkills({ reads, destinationRoot: layout.targetRoot(agent), platform: agent,
        scope: options.scope, signal: options.signal, checkContent: (owner) => owner.logicalIdentity === base.logicalIdentity
          && providers.has(owner.pluginId) && !candidates.some((candidate) => candidate.name === owner.skill
            && candidate.providerPluginId === owner.pluginId) });
      if (gaps.length && !installed.complete) base.globalBlockers.push('portableObservationFailed');
      const currentConfigs = new Map(providerConfigs);
      for (const observed of installed.targets) {
        const owner = observed.owner ?? observed.recoverableIdentity;
        if (!owner || !providers.has(owner.pluginId) || owner.logicalIdentity !== base.logicalIdentity
          || candidates.some((candidate) => candidate.name === owner.skill && candidate.providerPluginId === owner.pluginId)) continue;
        const configDigest = currentConfigs.get(owner.pluginId);
        const inputDrift = hasPortableInputDrift(observed.owner, configDigest, staticProviderInputs?.[owner.pluginId]?.digest);
        const unverifiedPreviousContents = gaps.some((gap) => gap.providerPluginId === owner.pluginId)
          && (!observed.owner || observed.installedDigest !== observed.owner.filesDigest);
        if (incompleteProviders.has(owner.pluginId) || unverifiedPreviousContents) {
          base.targets.push({ ...fromObservation(observed, agent, owner.pluginId, observed.owner?.filesDigest ?? ''),
            ownerIdentity: owner, inputDrift, disposition: 'retain', blocker: 'previousDeploymentRetained' });
          continue;
        }
        base.targets.push({ ...fromObservation(observed, agent, owner.pluginId, observed.owner?.filesDigest ?? ''),
          inputDrift, disposition: 'remove', observation: observed.observation === 'satisfied' ? 'drifted' : observed.observation,
          contentState: observed.contentState === 'current' ? 'stale' : observed.contentState });
      }
      // A foreign or damaged marker may be omitted by the owned-output scan.
      // A named, skipped Skill still identifies an exact destination to inspect.
      for (const gap of gaps) {
        if (gap.kind !== 'skill' || !gap.name || base.targets.some((target) => target.agent === agent && target.skill === gap.name)) continue;
        // A legacy renderer's display name need not be a legal Skill directory.
        try { validatePortableSkillName(gap.name); } catch { continue; }
        const identity: PortableOwnerIdentity = { pluginId: gap.providerPluginId, logicalIdentity: base.logicalIdentity,
          platform: agent, scope: options.scope, skill: gap.name };
        const observed = await observePortableSkill({ reads, destinationRoot: layout.targetRoot(agent), skill: gap.name, identity });
        if (observed.observation === 'absent') continue;
        base.targets.push({ ...fromObservation(observed, agent, gap.providerPluginId, ''), ownerIdentity: identity,
          disposition: 'retain', blocker: observed.blocker ?? 'previousDeploymentRetained' });
      }
    } catch (error) {
      if (recoveryInterruptionCode(error, options.signal)) throw error;
      if (error instanceof PluginConfigDiagnosticError) {
        for (const configDiagnostic of error.diagnostics) {
          base.globalBlockers.push(configDiagnostic.code);
          (base.diagnostics ??= []).push({ code: configDiagnostic.code, agent, stage, configDiagnostic });
        }
        continue;
      }
      const code = error instanceof Error && /^(?:portable|operationReview|commandReferenceInvalid)/u.test(error.message)
        ? error.message.split(':')[0]! : 'portablePreparationFailed';
      base.globalBlockers.push(code);
      const systemCode = error && typeof error === 'object' && 'code' in error
        && typeof error.code === 'string' && SAFE_FILESYSTEM_CODES.has(error.code) ? error.code : undefined;
      (base.diagnostics ??= []).push({ code, agent, stage, ...(systemCode ? { systemCode } : {}) });
    }
  }
  base.globalBlockers = [...new Set(base.globalBlockers)];
  base.bindingDigest = portableJsonDigest(bindings);
  base.intentionalEmpty = confirmedInputs === options.agents.length && confirmedInputs > 0
    && expectedSkills === 0 && base.unmet.length === 0 && base.globalBlockers.length === 0;
  return finalizePreparation(base);
}

export async function preparePortableRecovery(options: PortableRecoveryOptions,
  catalogReadScope?: CatalogPreparationReadScope, generations?: Map<string, Promise<void>>,
  preparedResults?: PreparedArtifactRenderResults): Promise<PortablePreparation> {
  return collectPreparation(options, true, catalogReadScope, generations, preparedResults);
}
export async function inspectPortableRecovery(options: PortableRecoveryOptions,
  catalogReadScope?: CatalogPreparationReadScope, reads?: PortableObservationReads): Promise<PortablePreparation> {
  return options.cleanup ? preparePortableCleanup(options.cleanup) : collectPreparation(options, false, catalogReadScope, undefined, undefined, reads);
}

export interface PortableCleanupOptions {
  scope: 'user' | 'project';
  context: ScopeContext;
  selector: string;
  agents?: PortableAgent[];
  force?: boolean;
  env?: NodeJS.ProcessEnv;
  retainedTargets?: readonly Pick<PortableTarget, 'skill' | 'agent' | 'physicalPath'>[];
  signal?: AbortSignal;
}

/** Cleanup only reads bounded output markers. Current Catalog, schema and renderer are irrelevant. */
export async function preparePortableCleanup(options: PortableCleanupOptions): Promise<PortablePreparation> {
  options.signal?.throwIfAborted();
  const agents = selectedAgents(options.agents ?? [...PORTABLE_PLATFORM_TARGETS]);
  const base: PortablePreparation = { options: { ...options, cliVersion: '', agents, env: options.context.env, cleanup: options },
    root: options.selector, generation: '', logicalIdentity: '', targets: [], blockers: [], globalBlockers: [],
    unmet: [], intentionalEmpty: false, evidenceDigest: '', mode: 'cleanup', cleanupOptions: { ...options, agents } };
  try {
    const layout = portableRecoveryLayout(options.context);
    if (layout.scope !== options.scope) throw new Error('portableEnvironmentUnsupported');
    for (const agent of agents) {
      const scanned = await scanPortableSkills({ destinationRoot: layout.targetRoot(agent), platform: agent,
        scope: options.scope, signal: options.signal });
      if (!scanned.complete) base.globalBlockers.push('portableObservationFailed');
      for (const observed of scanned.targets) {
        const owner = observed.owner ?? observed.recoverableIdentity;
        if (!owner || owner.pluginId !== options.selector || options.retainedTargets?.some((retained) =>
          retained.skill === observed.skill && retained.agent === agent && retained.physicalPath === observed.physicalPath)) continue;
        const target = fromObservation(observed, agent, owner.pluginId, observed.owner?.filesDigest ?? '');
        base.targets.push({ ...target, disposition: 'remove',
          ...(options.force && target.blocker === 'portableOwnerDamaged' ? { blocker: undefined } : {}) });
      }
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    base.globalBlockers.push('portableObservationFailed');
  }
  base.globalBlockers = [...new Set(base.globalBlockers)];
  return finalizePreparation(base);
}

function matchesCompleted(footprint: CompletedPortableFootprint, logicalIdentity: string, target: PortableTarget): boolean {
  return footprint.disposition === target.disposition && footprint.logicalIdentity === logicalIdentity && footprint.physicalPath === target.physicalPath
    && footprint.providerPluginId === target.providerPluginId && footprint.expectedDigest === target.expectedDigest
    && footprint.configDigest === target.configDigest;
}

export async function portableReviewMatches(prepared: PortablePreparation, current: PortablePreparation,
  completed: readonly CompletedPortableFootprint[] = []): Promise<boolean> {
  if (prepared.evidenceDigest === current.evidenceDigest) return true;
  const acceptedPaths = new Set(current.targets.filter((target) => target.disposition === 'write'
    && target.observation === 'satisfied' && target.ownership === 'aw' && completed.some((footprint) =>
      matchesCompleted(footprint, current.logicalIdentity, target) && footprint.evidenceDigest === target.observationEvidence?.evidenceDigest
      && prepared.targets.some((expected) => matchesCompleted(footprint, prepared.logicalIdentity, expected))))
    .map((target) => target.physicalPath));
  const retired = prepared.targets.filter((target) => target.disposition === 'remove'
    && !current.targets.some((live) => live.physicalPath === target.physicalPath));
  for (const target of retired) {
    const footprint = completed.find((entry) => matchesCompleted(entry, prepared.logicalIdentity, target));
    if (!footprint) continue;
    // A scan omits foreign entries. The exact retired path must still be absent.
    const observed = await observePortableSkill({ destinationRoot: path.dirname(target.physicalPath),
      skill: target.skill, identity: target.ownerIdentity });
    if (observed.observation === 'absent' && observed.evidenceDigest === footprint.evidenceDigest) {
      acceptedPaths.add(target.physicalPath);
    }
  }
  if (!acceptedPaths.size) return false;
  const unchanged = (value: PortablePreparation) => portableJsonDigest({
    binding: value.bindingDigest, targets: value.targets.filter((target) => !acceptedPaths.has(target.physicalPath)),
    blockers: value.globalBlockers, unmet: value.unmet, intentionalEmpty: value.intentionalEmpty,
    excludedPluginIds: value.options.excludedPluginIds,
  });
  return unchanged(prepared) === unchanged(current);
}

export async function executePortableRecovery(options: {
  debugLogger?: DebugLogger;
  prepared: PortablePreparation;
  token: AwHomeMutationToken;
  authorizeUpdate?: boolean;
  targets?: Array<{ skill: string; agent: PortableAgent }>;
  action?: 'sync' | 'reinstall' | 'uninstall' | 'cleanup';
  force?: boolean;
  progress?: CheckedPortableProgress;
  admission?: InstallAdmission;
  checkPrewrite?: () => Promise<RecoveryDiagnostic | undefined>;
  onOutputWriteEpoch?: (beforeInputEpoch: number, afterInputEpoch: number) => void;
  onStart?: () => void;
  signal?: AbortSignal;
}): Promise<PortableExecution> {
  const { prepared, admission } = options;
  const selected = prepared.targets.filter((target) => !options.targets || options.targets.some((pair) =>
    pair.skill === target.skill && pair.agent === target.agent));
  const progress = options.progress ?? { completed: [], failed: [] };
  const cleanup = options.action === 'cleanup' || options.action === 'uninstall';
  const signal = options.signal ?? prepared.options.signal;
  let outputsMayHaveChanged = false;
  const finish = (targets: PortableExecutionTarget[], globalBlockers: string[]): PortableExecution => {
    const blockers = [...new Set([...globalBlockers, ...targets.flatMap((target) => target.blockers),
      ...(prepared.unmet.some((gap) => !isDeliveryCapabilityGap(gap)) ? ['portableComponentsUnmet'] : [])])];
    const succeeded = targets.filter((target) => target.execution === 'applied' || target.execution === 'no-op').length;
    const ok = blockers.length === 0 && succeeded === targets.length;
    return { targets, blockers, globalBlockers, unmet: prepared.unmet, outputsMayHaveChanged,
      execution: ok ? targets.some((target) => target.execution === 'applied') ? 'applied' : 'no-op'
        : succeeded > 0 ? 'partial' : outputsMayHaveChanged ? 'failed' : 'not-run' };
  };
  const stale = (target: PortableTarget): PortableExecutionTarget =>
    unobservedPortableTarget(target, 'operationReviewStale');
  if (cleanup !== (prepared.mode === 'cleanup') || !prepared.evidenceDigest
    || options.force && !prepared.cleanupOptions?.force || options.targets?.some((pair) =>
      !selected.some((target) => target.agent === pair.agent && target.skill === pair.skill))) {
    return finish(selected.map(stale), ['operationReviewStale']);
  }
  return withAwHomeMutationLock({ env: prepared.options.context.env, token: options.token, tracksWrites: true, signal, action: async () => {
    const layout = portableRecoveryLayout(prepared.options.context);
    const read = async (): Promise<RecoveryDiagnostic | undefined> => {
      if (options.checkPrewrite) return options.checkPrewrite();
      let current: PortablePreparation;
      if (cleanup) {
        current = await preparePortableCleanup(prepared.cleanupOptions!);
      } else if (prepared.options.catalogOperationContext && parsePluginId(prepared.options.selector).sourceId) {
        const parsed = parsePluginId(prepared.options.selector);
        let rechecked: Awaited<ReturnType<typeof recheckCatalogClosureForCommit>>;
        try {
          const original = selectCatalogOperationContext(prepared.options.catalogOperationContext, [parsed.sourceId!]);
          rechecked = await recheckCatalogClosureForCommit({
            debugLogger: options.debugLogger,
            env: prepared.options.context.env,
            signal,
            sourceId: parsed.sourceId!,
            original,
            closurePluginNames: [parsed.pluginName],
          });
          if (!rechecked.current || !catalogOperationBindingsMatch(original, rechecked.current)) {
            return { code: 'operationReviewStale', message: 'Portable review inputs changed.' };
          }
        } catch (error) {
          if (recoveryInterruptionCode(error, signal)) {
            if (error === undefined) signal?.throwIfAborted();
            throw error;
          }
          const reasonCode = error instanceof CatalogGenerationError ? error.code : 'catalogReadFailed';
          const sourceId = (error instanceof CatalogGenerationError ? error.sourceId : undefined) ?? parsed.sourceId;
          return {
            code: 'operationReviewStale',
            message: 'Portable review inputs changed.',
            ...(sourceId ? { subject: { sourceId } } : {}),
            detail: { reasonCode },
          };
        }
        current = await collectPreparation({ ...prepared.options, signal, catalogOperationContext: rechecked.current }, false, rechecked.readScope);
      } else {
        current = await collectPreparation({ ...prepared.options, signal, catalogOperationContext: undefined }, false,
          new CatalogPreparationReadScope({ env: prepared.options.context.env, signal }));
      }
      if (!await portableReviewMatches(prepared, current, progress.completed)) {
        return { code: 'operationReviewStale', message: 'Portable review inputs changed.' };
      }
    };
    // Bind Catalog, configuration and the complete set of owned outputs for this prewrite window.
    // The check only grants permission to attempt the reviewed work. It supplies no live writer observations.
    let reviewProblem: RecoveryDiagnostic | undefined;
    let preflight: Promise<{ epoch: number; problem: RecoveryDiagnostic | undefined }> | undefined;
    let checkedEpoch: number | undefined;
    const check = () => {
      const epoch = admission?.exclusiveGeneration ?? 0;
      if (!preflight || checkedEpoch !== epoch) {
        checkedEpoch = epoch;
        const capture = async () => ({ epoch: admission?.exclusiveGeneration ?? 0, problem: await read() });
        const readRoots = prepared.options.agents.map((agent) => layout.targetRoot(agent));
        preflight = admission ? admission.run([...new Set(readRoots)].map((value) =>
          ({ kind: 'path', value, access: 'read' })), capture, signal) : capture();
      }
      return preflight;
    };
    const initial = await check();
    if (initial.problem) return { ...finish(selected.map(stale), [initial.problem.code]), reviewProblem: initial.problem };
    const startedWrites = new Set<PortableTarget>();
    const verified = new Map<PortableTarget, PortableExecutionTarget>();
    const execute = async (target: PortableTarget): Promise<PortableExecutionTarget> => {
      options.onStart?.();
      const failed = progress.failed.find(({ logicalIdentity, outcome }) => logicalIdentity === prepared.logicalIdentity
        && outcome.physicalPath === target.physicalPath && outcome.expectedDigest === target.expectedDigest
        && outcome.configDigest === target.configDigest && outcome.providerPluginId === target.providerPluginId);
      if (failed) return { ...failed.outcome, agent: target.agent };
      const blockers = target.blocker ? [target.blocker] : [];
      if (!cleanup && target.disposition === 'retain') blockers.push('previousDeploymentRetained');
      if (!cleanup && (target.observation === 'drifted' || target.disposition === 'remove') && !options.authorizeUpdate) {
        blockers.push('portableUpdateAuthorizationRequired');
      }
      if (blockers.length || !target.observationEvidence || !target.ownerIdentity) {
        return { ...target, execution: 'not-run', blockers: blockers.length ? [...new Set(blockers)] : ['portableObservationFailed'] };
      }
      const removal = cleanup || target.disposition === 'remove';
      const observe = () => observePortableSkill({ destinationRoot: layout.targetRoot(target.agent), skill: target.skill,
        identity: target.ownerIdentity, ...(!removal ? { expectedDigest: target.expectedDigest, configDigest: target.configDigest, sourceContentDigest: target.sourceContentDigest, deployment: target.deployment } : {}) });
      const record = (after: PortableSkillObservation, execution: PortableExecutionTarget['execution'], blockers: string[]) => {
        const outcome = { ...target, ...fromObservation(after, target.agent, target.providerPluginId, target.expectedDigest),
          execution, blockers };
        if (execution === 'failed') progress.failed.push({ logicalIdentity: prepared.logicalIdentity, outcome });
        else if (removal ? after.observation === 'absent' : after.observation === 'satisfied' && after.ownership === 'aw') {
          progress.completed.push({ physicalPath: target.physicalPath, expectedDigest: target.expectedDigest,
            configDigest: target.configDigest, providerPluginId: target.providerPluginId, logicalIdentity: prepared.logicalIdentity,
            evidenceDigest: after.evidenceDigest, disposition: removal ? 'remove' : 'write' });
        }
        return outcome;
      };
      try {
        const completed = progress.completed.find((footprint) => matchesCompleted(footprint, prepared.logicalIdentity, target));
        if (completed || !removal && target.observation === 'satisfied' && options.action !== 'reinstall') {
          const after = await observe();
          if (after.evidenceDigest !== (completed?.evidenceDigest ?? target.observationEvidence.evidenceDigest)
            || after.observation !== (removal ? 'absent' : 'satisfied')) return stale(target);
          return record(after, 'no-op', []);
        }
        outputsMayHaveChanged = true;
        const beforeInputEpoch = awHomeMutationEpoch(options.token, 'inputs');
        advanceAwHomeMutationEpoch(options.token);
        options.onOutputWriteEpoch?.(beforeInputEpoch, awHomeMutationEpoch(options.token, 'inputs'));
        startedWrites.add(target);
        if (removal) {
          await removePortableSkill({ destinationRoot: layout.targetRoot(target.agent), identity: target.ownerIdentity,
            observed: target.observationEvidence, force: prepared.cleanupOptions?.force });
        } else {
          await publishPortableSkill({ sourceDir: target.sourcePath!, destinationRoot: layout.targetRoot(target.agent),
            identity: target.ownerIdentity, expectedDigest: target.expectedDigest, configDigest: target.configDigest!,
            observed: target.observationEvidence, deployment: target.deployment, sourceContentDigest: target.sourceContentDigest, componentId: target.componentId, sourceIdentity: target.sourceIdentity });
        }
        const after = await observe();
        const satisfied = removal ? after.observation === 'absent' : after.observation === 'satisfied' && after.ownership === 'aw';
        return record(after, satisfied ? 'applied' : 'failed', satisfied ? [] : [after.blocker ?? 'portableVerificationFailed']);
      } catch (error) {
        signal?.throwIfAborted();
        const code = error instanceof Error && /^(?:portable|operationReview|commandReferenceInvalid)/u.test(error.message)
          ? error.message : 'portableWriteFailed';
        return record(await observe(), 'failed', [code]);
      }
    };
    const apply = async (target: PortableTarget) => {
      const outcome = await execute(target);
      verified.set(target, outcome);
      return outcome;
    };
    let results: PortableExecutionTarget[];
    try {
      results = await mapInstallReads(selected, async (target) => {
        if (!admission) return apply(target);
        for (;;) {
          const prewrite = await check();
          if (prewrite.problem) { reviewProblem = prewrite.problem; return stale(target); }
          const result = await admission.run([{ kind: 'path', value: target.physicalPath }], () =>
            prewrite.epoch === admission.exclusiveGeneration ? apply(target) : Promise.resolve(undefined), signal);
          if (result) return result;
        }
      }, { signal, limit: admission && !cleanup ? Math.max(1, selected.length) : 1 });
    } catch (error) {
      const code = recoveryInterruptionCode(error, signal);
      if (!code) throw error;
      const partial = selected.map((target): PortableExecutionTarget => verified.get(target) ?? ({
        ...target, execution: startedWrites.has(target) ? 'failed' : 'not-run', observation: 'unknown', blockers: [code],
      }));
      throw new PortableInterruptedError(finish(partial, [code]), error);
    }
    const globalBlockers = [...prepared.globalBlockers];
    if (results.some((target) => target.execution === 'not-run' && target.blockers.includes('operationReviewStale'))) {
      globalBlockers.push('operationReviewStale');
    }
    return { ...finish(results, globalBlockers), ...(reviewProblem ? { reviewProblem } : {}) };
  } });
}

export interface PortableResidue {
  state: 'present' | 'absent' | 'unknown';
  targets: Array<{ skill: string; agent: PortableAgent; physicalPath: string }>;
  blockers: string[];
  unknownAgents?: PortableAgent[];
}
export interface PortableExtraObservation {
  pluginId: string;
  skill: string;
  agent: PortableAgent;
  physicalPath: string;
  observation: 'verified' | 'unknown';
  content: 'satisfied' | 'drifted' | 'unknown';
  logicalIdentity: string;
  evidence: PortableSkillObservation;
}
export interface PortableExtraInspection {
  targets: PortableExtraObservation[];
  complete: boolean;
}
export async function inspectPortableExtraInstalled(options: {
  scope: 'user' | 'project';
  context: ScopeContext;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  plugins?: ReadonlySet<string>;
  reads?: PortableObservationReads;
}): Promise<PortableExtraInspection> {
  options.signal?.throwIfAborted();
  const targets: PortableExtraObservation[] = [];
  let complete = true;
  try {
    const layout = portableRecoveryLayout(options.context);
    if (layout.scope !== options.scope) return { targets, complete: false };
    for (const agent of PORTABLE_PLATFORM_TARGETS) {
      const scanned = await scanPortableSkills({ reads: options.reads, destinationRoot: layout.targetRoot(agent), platform: agent,
        scope: options.scope, signal: options.signal, ...(options.plugins ? { checkContent: (identity: PortableOwnerIdentity) =>
          options.plugins!.has(identity.pluginId) || options.plugins!.has(identity.pluginId.split('/')[1]!) } : {}) });
      complete &&= scanned.complete;
      for (const target of scanned.targets) {
        const owner = target.owner ?? target.recoverableIdentity;
        if (!owner) continue;
        const shallow = target.ownership === 'aw' && target.observation === 'unknown'
          && target.installedDigest === undefined && target.blocker === undefined;
        targets.push({ pluginId: owner.pluginId, skill: target.skill, agent, physicalPath: target.physicalPath,
          logicalIdentity: owner.logicalIdentity, evidence: target,
          observation: target.observation === 'satisfied' ? 'verified' : 'unknown',
          content: shallow ? 'unknown' : target.observation === 'satisfied' ? 'satisfied' : 'drifted' });
      }
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    complete = false;
  }
  return { targets, complete };
}
export async function inspectPortableResidue(options: PortableCleanupOptions & {
  retainedTargets?: readonly Pick<PortableTarget, 'skill' | 'agent' | 'physicalPath' | 'installedDigest'>[];
}): Promise<PortableResidue> {
  const prepared = await preparePortableCleanup(options);
  const targets = prepared.targets.map(({ skill, agent, physicalPath }) => ({ skill, agent, physicalPath }));
  const unknownAgents = [...new Set(prepared.targets.filter((target) => target.blocker).map((target) => target.agent))];
  if (prepared.globalBlockers.length) unknownAgents.push(...(options.agents ?? PORTABLE_PLATFORM_TARGETS));
  const blockers = prepared.blockers.length ? ['portableObservationFailed'] : [];
  return { state: targets.length ? 'present' : blockers.length ? 'unknown' : 'absent', targets, blockers,
    ...(unknownAgents.length ? { unknownAgents: [...new Set(unknownAgents)] } : {}) };
}
