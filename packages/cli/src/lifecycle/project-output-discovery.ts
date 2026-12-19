import path from 'node:path';
import { isPathInside } from '@lesliechan721/aw-plugin-core/fs-entries';
import { NATIVE_PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core/manifest';
import type { AgentId } from '../intent/deployment-preferences.js';
import type { IntentObservation } from '../intent/intent-store.js';
import { scanPortableSkills } from '../portable/writer.js';
import type { CatalogOperationContext } from '../utils/catalog-operation-context.js';
import { inventoryCatalogSourceReferences, type CatalogSourceInventoryError } from '../utils/catalog-source-references.js';
import type { ManagedCommandPackageView } from '../utils/managed-command-store.js';
import { formatPluginId, parsePluginId } from '../utils/multi-source-catalog.js';
import { SKILL_OWNER_MARKER } from '../utils/ownership.js';

export interface ProjectOutputDiscoveryInput {
  readonly projectRoot: string;
  readonly targets: readonly AgentId[];
  readonly intent: IntentObservation;
  readonly env: NodeJS.ProcessEnv;
  readonly catalog?: CatalogOperationContext;
  readonly installedCommands: readonly ManagedCommandPackageView[];
}

export interface ProjectOutputDiscoveryResult {
  readonly hostPluginIds: string[];
  readonly inventoryErrors: readonly CatalogSourceInventoryError[];
}

function canonicalSourcePluginId(value: string): string | null {
  try {
    const parsed = parsePluginId(value);
    return parsed.sourceId ? formatPluginId(parsed) : null;
  } catch {
    return null;
  }
}

/** These are selectors only. Scoped cleanup must still prove ownership before writing. */
export async function discoverProjectOutputCleanupSelectors(
  { projectRoot, env, targets, intent, catalog, installedCommands }: ProjectOutputDiscoveryInput,
): Promise<ProjectOutputDiscoveryResult> {
  const selected = new Set<string>(targets);
  const ids = new Set<string>();
  const commands = new Set(installedCommands.filter(view => view.pluginKind === 'command').map(view => view.selector));
  const selectedNativePlatforms = NATIVE_PLATFORM_TARGETS.filter(platform => selected.has(platform));
  const inventory = await inventoryCatalogSourceReferences({
    cwd: projectRoot,
    env,
    scope: 'project',
    includeProjectAgentSkills: selected.has('generic'),
    platforms: selectedNativePlatforms,
    strictPermissionOwnership: true,
  });

  // The shared scanner classifies .agents as Codex and cannot decode portable v1 plugin IDs.
  const destinationRoot = path.join(projectRoot, '.agents', 'skills');
  const errors: CatalogSourceInventoryError[] = [];
  for (const error of inventory.errors) {
    const { relevance, recoveryPath } = error;
    if (!relevance.global && relevance.scope === 'user') continue;
    const portable = recoveryPath && isPathInside(destinationRoot, recoveryPath);
    const platform = portable ? 'generic' : !relevance.global && relevance.platform;
    if (platform && !selected.has(platform)) continue;
    errors.push(portable ? { ...error, relevance: { global: false, scope: 'project' } } : error);
  }
  for (const ref of inventory.references) {
    if (ref.scope !== 'project' || ref.kind === 'namespacedConfig' || ref.kind === 'namespacedLifecycle'
      || ref.disabledNativeActivation || ref.managedNativeRegistration || !ref.sourceId || !ref.pluginName
      || !ref.platform || !selected.has(ref.platform)) continue;
    const pluginId = canonicalSourcePluginId(`${ref.sourceId}/${ref.pluginName}`);
    if (pluginId) {
      ids.add(pluginId);
      continue;
    }
    const rawLocation = ref.consumerLocation ?? ref.location;
    const recoveryPath = path.resolve(rawLocation);
    if (!errors.some(error => error.recoveryPath && isPathInside(recoveryPath, error.recoveryPath))) {
      const nativePlatform = NATIVE_PLATFORM_TARGETS.find(platform => platform === ref.platform);
      errors.push({ code: 'stateInventoryFailed', kind: 'ownerIdentityInvalid', location: rawLocation, recoveryPath,
        message: 'Inspect the project output and its ownership marker.',
        relevance: { global: false, ...(nativePlatform ? { platform: nativePlatform } : {}), scope: 'project' } });
    }
  }
  if (selected.has('generic')) {
    const skills = await scanPortableSkills({ destinationRoot, platform: 'generic', scope: 'project', checkContent: () => false });
    for (const skill of skills.targets) {
      const identity = skill.owner ?? skill.recoverableIdentity;
      if (!identity) continue;
      const pluginId = canonicalSourcePluginId(identity.pluginId);
      if (pluginId) {
        ids.add(pluginId);
        continue;
      }
      const location = path.join(skill.physicalPath, SKILL_OWNER_MARKER);
      if (!errors.some(error => error.recoveryPath && isPathInside(skill.physicalPath, error.recoveryPath))) {
        errors.push({ code: 'stateInventoryFailed', kind: 'portableOwnerInvalid', location, recoveryPath: location,
          message: 'Inspect the project Skill directory and its ownership marker.', relevance: { global: false, scope: 'project' } });
      }
    }
    if (!skills.complete) {
      const paths = skills.targets.filter(skill => skill.blocker).map(skill => skill.physicalPath);
      for (const location of paths.length ? paths : [destinationRoot]) {
        if (errors.some(error => error.recoveryPath && isPathInside(location, error.recoveryPath))) continue;
        errors.push({ code: 'stateInventoryFailed', kind: 'portableObservationFailed', location, recoveryPath: location,
          message: 'Inspect the project Skill directory and its ownership marker.', relevance: { global: false, scope: 'project' } });
      }
    }
  }

  // Only traverse dependencies of declared roots in the same logical Catalog.
  // Disk-only residues need no Active generation or dependency resolution.
  const dependencies = new Map<string, string[]>();
  for (const { sourceId, resolution } of catalog?.catalog.sources ?? []) {
    if (!resolution) continue;
    const bound = intent.state === 'valid' && intent.value.sources[sourceId]?.logicalIdentity === resolution.logicalIdentity;
    for (const entry of resolution.manifest.entries) {
      const id = formatPluginId({ sourceId, pluginName: entry.name });
      if (entry.kind === 'command') commands.add(id);
      else if (bound && entry.dependencies?.length) {
        dependencies.set(id, entry.dependencies.map(pluginName => formatPluginId({ sourceId, pluginName })));
      }
    }
  }
  if (intent.state === 'valid') {
    const pending = new Set(intent.value.roots.map(root => root.pluginId));
    for (const id of pending) {
      if (commands.has(id)) continue;
      ids.add(id);
      for (const dependency of dependencies.get(id) ?? []) pending.add(dependency);
    }
  }
  const inventoryErrors = [...new Map(errors.map(error => [JSON.stringify(error), error])).values()];
  return { hostPluginIds: [...ids].filter(id => !commands.has(id)).sort(),
    inventoryErrors: inventoryErrors.sort((a, b) => a.location.localeCompare(b.location) || a.kind.localeCompare(b.kind)) };
}
