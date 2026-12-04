import path from 'node:path';
import fs from 'fs-extra';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import type { PluginComponent } from '@lesliechan721/aw-plugin-core/manifest';

import { inspectOwnedComponents, parseOwnedTextHeader, readSkillOwnerMarker, SKILL_OWNER_MARKER, type OwnedComponent, type NativeProjectionEvidence } from '../utils/ownership.js';
import type { DeploymentBinding, DeploymentObservation, ReadContext } from './contracts.js';
import { antigravityLegacyProjectSlot, getDeploymentLayout, getNativePackageName, isAntigravityProjectDirectory, type DeploymentLayout } from './layout.js';
import { inspectNativeDeployment } from './inspection-native.js';
import { inspectOpenCodeDeployment } from './inspection-opencode.js';
import { tryParseStrictSemVer } from '../utils/manifest.js';
import { rethrowFatalError } from '../utils/codex-executable-discovery.js';
import { cursorWorkspaceOpenCommand, projectSupplementFile } from './projection.js';
import { cursorHookEntryCommand, cursorHooks } from './cursor-workspace-hook.js';
import { ownedSupplementFile } from './supplement-layout.js';
import { selectNativeProduct } from './discovery.js';
import { assertSafeFileMutationPath } from '../utils/safe-fs.js';

/** A positive operation uses one complete product path, including its exact activation scope. */
export function selectedNativeConsumer(binding: DeploymentBinding,
  observation: Pick<DeploymentObservation, 'consumers'>): DeploymentObservation['consumers'][number] | undefined {
  const product = selectNativeProduct(binding.consumers);
  const matches = observation.consumers.filter((consumer) => consumer.productId === product?.id
    && consumer.activationKey === binding.activationKey);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Only these routes need a native effective activation fact for installation. */
export function requiredDeploymentActivation(binding: DeploymentBinding, observation: DeploymentObservation, requireIndependentProject = true):
DeploymentObservation['consumers'][number]['activation'] {
  if (binding.route === 'grok-directory' && observation.grokScopeAuthorization === 'denied') return 'blocked';
  if (['generic-skills', 'pi-package', 'cursor-workspace-hook', 'antigravity-directory', 'opencode-directory'].includes(binding.route)) {
    return 'not-applicable';
  }
  if (requireIndependentProject && observation.scopeActivation) return observation.scopeActivation;
  return selectedNativeConsumer(binding, observation)?.activation ?? 'unknown';
}

export function unknownDeployment(binding: DeploymentBinding, code = 'deploymentObservationUnknown'): DeploymentObservation {
  const generic = binding.route === 'generic-skills';
  return { physicalKey: binding.physicalKey, package: 'unknown', registration: generic ? 'not-applicable' : 'unknown', ownership: 'unknown',
    consumers: binding.consumers.map((product) => ({ productId: product.id, activationKey: binding.activationKey,
      activation: generic ? 'not-applicable' : 'unknown', load: generic ? 'not-applicable' : 'unknown' })),
    components: [], nativeIdentity: null,
    prerequisites: { agentConsumers: { observation: binding.platform === 'pi' ? 'unknown' : 'complete', candidates: [], reasonCodes: binding.platform === 'pi' ? ['agentConsumerDiscoveryUnverified'] : [] } },
    diagnostics: [{ code, severity: 'warning', message: 'The deployment could not be fully observed. Check permissions and client status before a change.', subject: { target: binding.platform, pluginId: binding.plugin.pluginId, scope: binding.scope.kind } }] };
}
export function deploymentPackageComponent(binding: DeploymentBinding, layout: DeploymentLayout): Extract<OwnedComponent, { kind: 'owned-directory' }> {
  const shared = ['codex-marketplace', 'claude-marketplace', 'copilot-marketplace'].includes(binding.route);
  const allowedRoot = isAntigravityProjectDirectory(binding)
    ? path.dirname(path.dirname(layout.physicalIdentity.namespaceRoot)) : path.dirname(layout.packageRoot);
  return { kind: 'owned-directory', path: layout.packageRoot, allowedRoot,
    identity: { owner: 'agent-workflows', plugin: getNativePackageName(binding.plugin), pluginId: binding.plugin.pluginId,
      sourceId: binding.plugin.sourceId, platform: binding.platform, scope: shared ? 'user' : binding.scope.kind,
      sourceIdentity: binding.plugin.sourceIdentity, physicalKey: binding.physicalKey,
      artifactKey: path.basename(layout.packageRoot) } };
}

export function antigravityLegacyProjectComponent(binding: DeploymentBinding, layout: DeploymentLayout):
  ReturnType<typeof deploymentPackageComponent> | undefined {
  const slot = antigravityLegacyProjectSlot(binding, layout);
  if (!slot) return undefined;
  return deploymentPackageComponent({ ...binding, physicalKey: slot.physicalKey }, { ...layout, packageRoot: slot.path });
}

/** Static expected host files can be checked without preparing or rendering a package. */
export async function inspectStaticSupplements(ctx: ReadContext, binding: DeploymentBinding,
  components: readonly PluginComponent[]): Promise<{ components: DeploymentObservation['components']; owned: boolean }> {
  const result: DeploymentObservation['components'] = [];
  let owned = false;
  if (!components.length) return { components: result, owned };
  const layout = await getDeploymentLayout(ctx, binding);
  const unit = layout.renderUnits.find((candidate) => candidate.output === 'supplement');
  if (!layout.supplementRoot || !unit) throw new Error('platformSupplementLayoutUnconfirmed');
  for (const component of components) {
    const file = projectSupplementFile(binding, component);
    const destination = path.join(layout.supplementRoot, file.relativePath);
    const slot = ownedSupplementFile(binding, unit.physicalKey, destination);
    const inspected = (await inspectOwnedComponents({ components: [slot] })).components[0]!;
    if (inspected.state === 'absent') {
      result.push({ id: component.id, presence: 'absent', reasonCodes: ['componentOutputMissing'] });
    } else if (inspected.state === 'foreign') {
      result.push({ id: component.id, presence: 'unknown', reasonCodes: ['supplementOwnershipConflict'], conflictPath: destination });
    } else if (inspected.state === 'present' || inspected.state === 'partial') {
      owned = true;
      try {
        const parsed = parseOwnedTextHeader(await fs.readFile(destination, 'utf8'), slot.identity);
        result.push({ id: component.id, presence: 'present', reasonCodes: parsed?.content === file.content.replace(/\r\n/gu, '\n')
          ? [] : ['componentContentDrift'] });
      } catch (error) {
        rethrowFatalError(error); ctx.signal?.throwIfAborted();
        result.push({ id: component.id, presence: 'unknown', reasonCodes: ['componentOutputUnconfirmed'] });
      }
    } else result.push({ id: component.id, presence: 'unknown', reasonCodes: ['componentOutputUnconfirmed'] });
  }
  return { components: result, owned };
}
async function inspectRelativeOutput(root: string, output: string): Promise<'present' | 'absent' | 'unknown'> {
  let current = root;
  for (const segment of output.split('/')) {
    current = path.join(current, segment);
    try { if ((await fs.lstat(current)).isSymbolicLink()) return 'unknown'; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (['ENOENT', 'ENOTDIR'].includes(code)) return 'absent';
      if (['EACCES', 'EPERM'].includes(code)) return 'unknown';
      throw error;
    }
  }
  return 'present';
}

async function inspectPackageVersion(ctx: ReadContext, binding: DeploymentBinding, layout: DeploymentLayout): Promise<string | undefined> {
  const relative = binding.platform === 'pi' || binding.platform === 'opencode' ? 'package.json'
    : binding.platform === 'copilot' ? 'plugin.json'
      : `.${binding.platform}-plugin/plugin.json`;
  try {
    if (await inspectRelativeOutput(layout.packageRoot, relative) !== 'present') return undefined;
    const file = path.join(layout.packageRoot, relative);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return undefined;
    const value = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
    ctx.signal?.throwIfAborted();
    return value && value.name === layout.nativeIdentity.packageId && typeof value.version === 'string'
      && tryParseStrictSemVer(value.version) ? value.version : undefined;
  } catch (error) { rethrowFatalError(error); ctx.signal?.throwIfAborted(); return undefined; }
}

async function inspectPackageComponents(packageRoot: string, projection?: NativeProjectionEvidence): Promise<DeploymentObservation['components']> {
  const components: DeploymentObservation['components'] = [];
  for (const component of projection?.components ?? []) {
    const outputs = await Promise.all(component.relativeOutputs.map((output) => inspectRelativeOutput(packageRoot, output)));
    const presence = !outputs.length || outputs.includes('unknown') ? 'unknown' : outputs.includes('absent') ? 'absent' : 'present';
    components.push({ id: component.id, presence, reasonCodes: presence === 'present' ? [] : [presence === 'absent' ? 'componentOutputMissing' : 'componentOutputUnconfirmed'] });
  }
  return components;
}

async function inspectCursorWorkspaceOpen(ctx: ReadContext, binding: DeploymentBinding, layout: DeploymentLayout): Promise<'present' | 'absent'> {
  const file = layout.activationPath;
  await assertSafeFileMutationPath({ filePath: file, allowedRoot: layout.physicalIdentity.namespaceRoot, label: 'Cursor workspaceOpen' });
  let value: unknown;
  try { value = await fs.readJson(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'; throw error; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('cursorHooksInvalid');
  const command = cursorWorkspaceOpenCommand(binding, ctx.platform);
  return cursorHooks(value as Record<string, unknown>).entries.some((entry) => cursorHookEntryCommand(entry) === command) ? 'present' : 'absent';
}

/** Inspection does not render. Explicit OpenCode runtime observation can start a private service. */
export async function inspectDeployment(ctx: ReadContext, binding: DeploymentBinding,
  options: { packageOnly?: boolean } = {}): Promise<DeploymentObservation> {
  let layout: DeploymentLayout;
  try { layout = await getDeploymentLayout(ctx, binding); }
  catch (error) { rethrowFatalError(error); ctx.signal?.throwIfAborted(); return unknownDeployment(binding, 'deploymentLayoutUnconfirmed'); }
  const result = unknownDeployment(binding);
  result.diagnostics = [];
  result.nativeIdentity = layout.nativeIdentity;
  result.physicalIdentity = layout.physicalIdentity;
  result.supplementIdentity = layout.supplementIdentity;
  if (['antigravity-directory', 'opencode-directory', 'cursor-workspace-hook', 'grok-directory'].includes(binding.route)) {
    result.registration = 'not-applicable';
  }
  try {
    if (binding.route === 'generic-skills') {
      // Generic owns individual skill directories, never the shared skills root.
      result.registration = 'not-applicable';
      const entries = await readDirectoryEntries(layout.packageRoot).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
        throw error;
      });
      const components: OwnedComponent[] = entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).map((entry) => ({
        kind: 'skill-directory', path: path.join(layout.packageRoot, entry.name), allowedRoot: layout.packageRoot,
        identity: { owner: 'agent-workflows', sourceId: binding.plugin.sourceId, pluginId: binding.plugin.pluginId,
          plugin: getNativePackageName(binding.plugin), platform: binding.platform, scope: binding.scope.kind, artifactKey: entry.name },
      }));
      const inspected = await inspectOwnedComponents({ components });
      const owned = inspected.components.filter((item) => item.state === 'present' || item.state === 'partial');
      result.package = inspected.state === 'error' ? 'unknown' : owned.length ? 'present' : 'absent';
      result.ownership = inspected.state === 'error' ? 'unknown' : owned.length ? 'aw' : 'absent';
      result.components = owned.map((item) => ({ id: item.component.identity.artifactKey, presence: 'present', reasonCodes: [] }));
      return result;
    }
    const packageComponent = deploymentPackageComponent(binding, layout);
    const legacyComponent = antigravityLegacyProjectComponent(binding, layout);
    const inspected = await inspectOwnedComponents({ components: legacyComponent ? [packageComponent, legacyComponent] : [packageComponent] });
    const { state, collision } = inspected.components[0]!;
    const legacy = inspected.components[1];
    // A different AW plugin can legitimately have the old basename as its short name.
    if (legacyComponent && legacy && legacy.state !== 'absent'
      && (!legacy.collision?.actualOwner || legacy.collision.actualOwner === binding.plugin.pluginId)) {
      result.antigravityLegacyProjectPackage = { path: legacyComponent.path,
        physicalKey: legacyComponent.identity.physicalKey,
        state: legacy.state === 'present' ? 'owned' : 'unconfirmed',
        integrity: legacy.state === 'present' ? 'intact' : 'unverifiable' };
      if (legacy.state === 'present') {
        try {
          const evidence = result.antigravityLegacyProjectPackage;
          const marker = await readSkillOwnerMarker({ skillRoot: legacyComponent.path, allowedRoot: legacyComponent.allowedRoot,
            expectedIdentity: legacyComponent.identity });
          evidence.installedVersion = await inspectPackageVersion(ctx, binding, { ...layout, packageRoot: legacyComponent.path });
          evidence.installedComponents = await inspectPackageComponents(legacyComponent.path, marker?.nativeProjection);
        } catch (error) {
          rethrowFatalError(error); ctx.signal?.throwIfAborted();
          result.antigravityLegacyProjectPackage.integrity = 'unverifiable';
        }
      }
      if (legacy.state !== 'present') result.diagnostics.push({
        code: 'antigravityLegacyPackageUnconfirmed', severity: 'error',
        message: 'The previous Antigravity project path contains unconfirmed content. Back it up and move it out of the project plugin directory if it is obsolete.',
        subject: { target: binding.platform, pluginId: binding.plugin.pluginId, scope: binding.scope.kind },
        detail: { reasonCode: 'antigravityLegacyPackageUnconfirmed', path: legacyComponent.path },
      });
    }
    result.package = state === 'absent' ? 'absent' : state === 'error' ? 'unknown' : 'present';
    result.ownership = state === 'foreign' ? 'foreign' : state === 'error' ? 'unknown' : state === 'absent' ? 'absent' : 'aw';
    if (state === 'foreign' && collision?.reason === 'unownedContent' && !collision.actualOwner) {
      // An unreadable/invalid marker at the exact slot is evidence of uncertainty,
      // not evidence that this plugin owns the directory.
      const markerExists = await fs.lstat(path.join(layout.packageRoot, SKILL_OWNER_MARKER)).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw error;
      });
      if (markerExists) {
        result.ownership = 'unknown';
        result.diagnostics.push({ code: 'exclusiveOwnerEvidenceInvalid', severity: 'error',
          message: 'The package owner marker could not be verified.',
          subject: { target: binding.platform, pluginId: binding.plugin.pluginId, scope: binding.scope.kind } });
      }
    }
    if (packageComponent.identity.platform === 'antigravity' && packageComponent.identity.scope === 'project' && result.ownership === 'foreign') {
      result.diagnostics.push({
        code: 'antigravityProjectPackageConflict', severity: 'error',
        message: 'The Antigravity project plugin path contains different or modified content. Back it up and move it out of the project plugin directory before syncing.',
        subject: { target: binding.platform, pluginId: binding.plugin.pluginId, scope: binding.scope.kind },
        detail: { reasonCode: 'antigravityProjectPackageConflict', path: packageComponent.path },
      });
    }
    if (state === 'present' || state === 'partial') {
      result.packageVersion = await inspectPackageVersion(ctx, binding, layout);
      const marker = await readSkillOwnerMarker({ skillRoot: layout.packageRoot, allowedRoot: packageComponent.allowedRoot,
        expectedIdentity: packageComponent.identity });
      if (marker?.sourceIdentity) result.packageSourceIdentity = marker.sourceIdentity;
      result.components = await inspectPackageComponents(layout.packageRoot, marker?.nativeProjection);
    }
    if (state === 'error') result.diagnostics.push(...unknownDeployment(binding, 'deploymentOwnershipUnreadable').diagnostics);
  } catch (error) {
    rethrowFatalError(error);
    ctx.signal?.throwIfAborted();
    result.ownership = 'unknown';
    result.diagnostics.push(...unknownDeployment(binding, 'deploymentOwnershipUnreadable').diagnostics);
  }
  result.packageOwnership = result.ownership;
  if (options.packageOnly) return result;
  try {
    await inspectNativeDeployment(ctx, binding, layout, result);
    if (binding.route === 'opencode-directory') await inspectOpenCodeDeployment(ctx, binding, layout, result);
  } catch (error) {
    rethrowFatalError(error);
    ctx.signal?.throwIfAborted();
    // A later supplemental read must not discard an earlier native response.
    result.diagnostics.push(...unknownDeployment(binding, 'nativeObservationFailed').diagnostics);
  }
  if (binding.route === 'cursor-workspace-hook') {
    result.workspaceOpen = 'unknown';
    try { result.workspaceOpen = await inspectCursorWorkspaceOpen(ctx, binding, layout); }
    catch (error) { rethrowFatalError(error); ctx.signal?.throwIfAborted(); }
  }
  return result;
}
