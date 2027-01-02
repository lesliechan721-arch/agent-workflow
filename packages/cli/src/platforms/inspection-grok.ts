import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'fs-extra';
import { isPathInside } from '@lesliechan721/aw-plugin-core/fs-entries';
import type { DeploymentBinding, DeploymentObservation, GrokOrderEntry, ReadContext } from './contracts.js';
import { grokProjectPermissionsAuthorized } from './grok-permission-config.js';
import { inspectGrokConfiguration } from './grok-permission-document.js';
import { grokProjectRootMatches, inspectHostProjectTrust, recordHostProjectTrustEvidence } from './host-trust.js';
import { decodeHostConfig } from './host-config-slots.js';
import { hostConfigDiagnostic } from '../utils/inventory-recovery-diagnostic.js';
import { canonicalizePathThroughExistingAncestor } from '../utils/state-paths.js';
import { assertSafeFileMutationPath } from '../utils/safe-fs.js';
import type { DeploymentLayout } from './layout.js';
import { queryNativeDeployment } from './inspection-query.js';
import { grokUserWorkspace } from '../intent/scope-context.js';
import { resolvePlatformConfigRoot, selectNativeProduct } from './discovery.js';
import { rethrowFatalError } from '../utils/codex-executable-discovery.js';
import { tryParseStrictSemVer } from '@lesliechan721/aw-plugin-core/semver';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('grokObservationInvalid');
  return value;
}
function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > 4096) throw new Error('grokObservationInvalid');
  return value.map(object);
}
function hasPluginIdentity(row: Record<string, unknown>): row is Record<string, unknown> & { name: string; path: string; scope: string } {
  return typeof row.name === 'string' && typeof row.scope === 'string' && typeof row.path === 'string' && path.isAbsolute(row.path);
}
function within(root: string, file: unknown): boolean {
  return typeof file === 'string' && path.isAbsolute(file) && isPathInside(root, file);
}
function evidenceDigest(value: unknown): string {
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}
function isPackageHook(hook: unknown, name: string, root: string): boolean {
  return isRecord(hook) && hook.event === '(plugin)' && hook.hookType === 'file' && hook.matcher === null
    && typeof hook.target === 'string' && path.normalize(hook.target) === path.join(root, 'hooks', 'hooks.json')
    && isRecord(hook.source) && hook.source.type === 'plugin' && hook.source.plugin_name === name
    && typeof hook.source.path === 'string' && path.normalize(hook.source.path) === root;
}

/** Inspect reports activation separately from effective component loading. */
export async function inspectGrokDeployment(ctx: ReadContext, binding: DeploymentBinding, layout: DeploymentLayout,
  result: DeploymentObservation): Promise<void> {
  const env = ctx.env ?? process.env;
  const workspace = binding.scope.kind === 'user'
    ? await (ctx.nativeQuerySession ? ctx.nativeQuerySession.grokUserWorkspace(env) : grokUserWorkspace(env))
    : undefined;
  const name = layout.nativeIdentity.packageId;
  result.registration = 'not-applicable';
  const entry = binding.consumers.find((consumer) => consumer.entry?.kind === 'cli')?.entry;
  const hostRoot = entry?.kind === 'cli' ? entry.configRoot : resolvePlatformConfigRoot('grok', ctx);
  const canonicalHostRoot = await canonicalizePathThroughExistingAncestor(hostRoot);
  const projectRoot = binding.scope.kind === 'project' ? binding.scope.projectRoot : undefined;
  const configPaths = [path.join(hostRoot, 'config.toml'), ...(projectRoot ? [path.join(projectRoot, '.grok', 'config.toml')] : [])];
  const scopedConfig = configPaths.at(-1)!;
  const canonicalUserConfig = path.join(canonicalHostRoot, 'config.toml');
  const permissionPath = (file: string) => file === configPaths[0] ? canonicalUserConfig : file;
  const evidence: unknown[] = [binding.scope];
  const configuration: NonNullable<DeploymentObservation['configuration']> = { scope: binding.scope.kind, activation: 'unknown', reasonCodes: [] };
  result.configuration = configuration;
  const permissionConfigs: Array<{ path: string; digest: string | null }> = [];
  const nativeRuleCounts = new Map<string, number>();
  async function readConfig(file: string): Promise<void> {
    const allowStaticUntrustedRead = Boolean(projectRoot && file === scopedConfig
      && ctx.allowGrokUntrustedProjectConfigRead === true && result.hostProjectTrust === 'required');
    try {
      const stat = await fs.lstat(file);
      if (projectRoot && file === scopedConfig) {
        if (!allowStaticUntrustedRead && (result.grokScopeAuthorization !== 'granted'
          || !await grokProjectPermissionsAuthorized(ctx, hostRoot, projectRoot))) {
          throw new Error('grokProjectAuthorizationUnconfirmed');
        }
        await assertSafeFileMutationPath({ allowedRoot: projectRoot, filePath: file, label: 'Grok configuration' });
      }
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('grokConfigLimit');
      const text = decodeHostConfig(await fs.readFile(file));
      const { enabled, disabled, ruleCount } = inspectGrokConfiguration(text);
      evidence.push([file, text]);
      permissionConfigs.push({ path: permissionPath(file), digest: crypto.createHash('sha256').update(text).digest('hex') });
      nativeRuleCounts.set(file, ruleCount);
      if (file === scopedConfig) {
        const on = enabled.includes(name);
        const off = disabled.includes(name);
        configuration.activation = on && off ? 'unknown' : off ? 'disabled' : on ? 'enabled' : 'absent';
        if (on && off) configuration.reasonCodes.push('configurationActivationConflict');
      }
    } catch (error) {
      rethrowFatalError(error); ctx.signal?.throwIfAborted();
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        if (file === scopedConfig) configuration.activation = 'absent';
        evidence.push([file, null]);
        permissionConfigs.push({ path: permissionPath(file), digest: null });
      } else {
        evidence.push([file, 'configurationUnreadable']);
        if (!permissionConfigs.some((config) => config.path === permissionPath(file))) permissionConfigs.push({ path: permissionPath(file), digest: 'unreadable' });
        const scope = file === configPaths[0] ? 'user' : 'project';
        const issue = await hostConfigDiagnostic(ctx, 'grok', scope, file,
          allowStaticUntrustedRead ? 'granted' : result.grokScopeAuthorization);
        const untrusted = scope === 'project' && !allowStaticUntrustedRead && result.hostProjectTrust !== 'trusted';
        const code = untrusted ? 'grokConfigurationUnconfirmed' : 'nativeConfigurationUnreadable';
        configuration.reasonCodes.push(issue?.code ?? code);
        result.diagnostics.push(issue ?? { code, severity: untrusted ? 'warning' : 'error',
          message: untrusted ? 'Check project authorization in Grok before retrying.'
            : 'Check the Grok config.toml file type, size and permissions. Repair it manually before retrying.',
          subject: { target: 'grok', scope } });
      }
    }
  }
  // A broken user config can prevent inspect itself from starting. Project
  // data stays behind the joint persisted and live trust check below.
  await readConfig(configPaths[0]!);
  const inspect = object(JSON.parse(await queryNativeDeployment(ctx, binding, ['inspect', '--json'], workspace)));
  const product = selectNativeProduct(binding.consumers);
  if (typeof inspect.grokVersion !== 'string' || !tryParseStrictSemVer(inspect.grokVersion)
    || !product || product.version !== null && product.version !== inspect.grokVersion) throw new Error('grokObservationVersionUnverified');
  const plugins = rows(inspect.plugins);
  if (!plugins.every(hasPluginIdentity)) throw new Error('grokPluginIdentityInvalid');
  const nativeRoot = layout.packageRoot;
  const effectiveKinds = ['skills', 'agents', 'mcpServers'];
  const effective = effectiveKinds.flatMap((kind) => rows(inspect[kind]).map((row) => ({ kind, row, source: object(row.source) })));
  const own = plugins.filter((plugin) => plugin.name === name
    && path.normalize(plugin.path) === path.normalize(nativeRoot) && plugin.scope === binding.scope.kind);
  const hasLoadedResources = own.length === 1 && effective.some(({ source }) => source.plugin_name === name && within(nativeRoot, source.path));
  if (binding.scope.kind === 'project') {
    const trust = await inspectHostProjectTrust({
      platform: 'grok',
      hostConfigRoot: canonicalHostRoot,
      projectRoot: binding.scope.projectRoot,
      grokInspectProjectTrusted: inspect.projectTrusted,
      grokInspectProjectRoot: inspect.projectRoot,
      osPlatform: ctx.platform,
    });
    const projectRootMatches = await grokProjectRootMatches(inspect.projectRoot, trust.canonicalProjectRoot, { osPlatform: ctx.platform });
    result.grokScopeAuthorization = projectRootMatches
      ? inspect.projectTrusted === true ? 'granted' : inspect.projectTrusted === false ? 'denied' : 'unknown'
      : 'unknown';
    result.hostProjectTrust = trust.state;
    recordHostProjectTrustEvidence(result, trust);
    await readConfig(scopedConfig);
  }
  for (const consumer of result.consumers) {
    if (consumer.productId !== product.id) continue;
    consumer.activation = own.length === 1 && typeof own[0]!.enabled === 'boolean' ? own[0]!.enabled ? 'enabled' : 'disabled' : 'unknown';
    consumer.load = hasLoadedResources ? 'observed' : 'not-observed';
  }
  // Query cwd and detected projectRoot describe the temporary observation
  // context. Stable policy, resources and sources still invalidate a plan.
  const nativeEvidence = Object.fromEntries(['grokVersion', 'projectTrusted', 'projectInstructions', 'permissions', 'loginPolicy',
    'hooks', 'skills', 'agents', 'plugins', 'marketplaces', 'mcpServers', 'lspServers', 'configSources', 'experiments', 'externalCompat']
    .map((key) => [key, inspect[key]]));
  evidence.push(nativeEvidence);
  // Native inspect reports the sources of Bash rules and a count across sources.
  // An AW write may add a scoped TOML layer or change its count. Keep all other
  // sources and every other native policy field bound to the original Review.
  const nativePermissions = isRecord(inspect.permissions) ? { ...inspect.permissions } : inspect.permissions;
  if (isRecord(nativePermissions) && Array.isArray(nativePermissions.sources)) {
    let localRules = 0;
    nativePermissions.sources = nativePermissions.sources.filter((source: unknown) => {
      const file = configPaths.find((candidate) => source === candidate + ' (config)' || source === permissionPath(candidate) + ' (config)');
      if (!file) return true;
      localRules += nativeRuleCounts.get(file) ?? 0;
      return false;
    });
    if (typeof nativePermissions.loaded === 'number') nativePermissions.loaded -= localRules;
  }
  const nativeConfigSources = isRecord(inspect.configSources) ? { ...inspect.configSources } : inspect.configSources;
  if (isRecord(nativeConfigSources) && Array.isArray(nativeConfigSources.layers)) {
    nativeConfigSources.layers = nativeConfigSources.layers.filter((layer: unknown) => !isRecord(layer) || !(Object.keys(layer).length === 2
      && configPaths.some((file, index) => (layer.path === file || layer.path === permissionPath(file)) && layer.role === (index === 0 ? 'user' : 'project'))));
  }
  const resourceOrderEntries = new Map<Record<string, unknown>, GrokOrderEntry>();
  const hooks: unknown[] | undefined = Array.isArray(inspect.hooks) ? inspect.hooks : undefined;
  const hookPackages = new Map<unknown, GrokOrderEntry>();
  const userPackages: string[] = [];
  const sourceDigests: string[] = [];
  let sourcesComplete = true;
  const sources: NonNullable<DeploymentObservation['prerequisites']['nativeSources']>['sources'] = [];
  for (const plugin of plugins) {
    const native = within(path.join(canonicalHostRoot, 'installed-plugins'), plugin.path) || within(path.join(canonicalHostRoot, 'plugins'), plugin.path)
      || !!projectRoot && within(path.join(projectRoot, '.grok', 'plugins'), plugin.path);
    let origin: 'native' | 'compatibility' | 'unknown' = native ? 'native' : 'unknown';
    let version = typeof plugin.version === 'string' ? plugin.version : null;
    const evidenceStart = evidence.length;
    // Public manifests provide version evidence for compatibility discoveries;
    // this read never grants AW ownership or cleanup authority.
    for (const descriptor of native ? ['.grok-plugin'] : ['.grok-plugin', '.claude-plugin']) {
      if (version !== null && origin !== 'unknown') break;
      const manifest = path.join(plugin.path, descriptor, 'plugin.json');
      try {
        const stat = await fs.stat(manifest); if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('grokManifestLimit');
        const text = await fs.readFile(manifest, 'utf8'); evidence.push([manifest, text]);
        const parsed = object(JSON.parse(text));
        if (parsed.name === plugin.name) {
          origin = descriptor === '.grok-plugin' ? 'native' : 'compatibility';
          if (typeof parsed.version === 'string') version = parsed.version;
          break;
        }
      } catch (error) {
        rethrowFatalError(error); ctx.signal?.throwIfAborted();
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          evidence.push([manifest, 'manifestUnreadable']); sourcesComplete = false;
        }
      }
    }
    const resources = effective.filter(({ source }) => source.plugin_name === plugin.name && within(plugin.path, source.path));
    sources.push({ name: plugin.name, version, path: plugin.path, scope: plugin.scope, origin,
      enabled: typeof plugin.enabled === 'boolean' ? plugin.enabled : null,
      effectiveComponents: resources.map(({ kind, row }) => `${kind}:${String(row.name)}`).sort() });
    const packageRoot = path.normalize(plugin.path);
    const userNativeDir = plugin.scope === 'user' && origin === 'native' && within(path.join(canonicalHostRoot, 'plugins'), packageRoot);
    if (projectRoot && userNativeDir && plugin.name === name) userPackages.push(packageRoot);
    const packageHooks = plugin.scope === binding.scope.kind || userNativeDir || origin === 'compatibility'
      ? hooks?.filter((hook) => isPackageHook(hook, plugin.name, packageRoot)) ?? [] : [];
    if (packageHooks.length === 1) hookPackages.set(packageHooks[0], { sourceRoot: packageRoot, key: packageRoot });
    // Only uniquely named rows with explicit plugin provenance can move with
    // this package. Keep ambiguous or unbound rows frozen in full.
    const uniqueResources = new Map<string, Record<string, unknown> | null>();
    for (const { kind, row, source } of resources) {
      if (source.type !== 'plugin' || typeof row.name !== 'string' || !row.name) continue;
      const key = evidenceDigest([packageRoot, kind, row.name]);
      uniqueResources.set(key, uniqueResources.has(key) ? null : row);
    }
    for (const [key, row] of uniqueResources) {
      if (row) resourceOrderEntries.set(row, { sourceRoot: packageRoot, key });
    }
    sourceDigests.push(evidenceDigest([
      plugin,
      resources.map(({ kind, row }) => [kind, row]),
      packageHooks,
      ...evidence.slice(evidenceStart),
    ]));
  }
  // Rule rows have no plugin source. Keep every row in order so execution can
  // compare the complete inventory after accounting for its own exact writes.
  const globalRules = path.join(canonicalHostRoot, 'rules');
  const instructions = Array.isArray(inspect.projectInstructions) ? inspect.projectInstructions.map((row: unknown) => ({
    rulePath: isRecord(row) && row.fileType === 'rules' && typeof row.path === 'string' && path.isAbsolute(row.path)
      && (row.scope === 'global' && path.dirname(path.normalize(row.path)) === globalRules
        || projectRoot && row.scope === 'project' && path.dirname(path.normalize(row.path)) === layout.supplementRoot)
      ? path.normalize(row.path) : null,
    digest: evidenceDigest(row),
  })) : undefined;
  // Keep unbound runtime resources, policy and configuration bound to the scope.
  const scopeEvidence = {
    ...(userPackages.length === 1 ? { userPackagePath: userPackages[0] } : {}),
    projectTrusted: inspect.projectTrusted,
    scopeDigest: evidenceDigest([binding.scope, {
      ...nativeEvidence, projectTrusted: undefined, permissions: nativePermissions, configSources: nativeConfigSources, plugins: undefined,
      hooks: hooks ? [] : nativeEvidence.hooks,
      projectInstructions: instructions ? [] : nativeEvidence.projectInstructions,
      ...Object.fromEntries(effectiveKinds.map((kind) => [kind,
        effective.filter((entry) => entry.kind === kind && !resourceOrderEntries.has(entry.row)).map(({ row }) => row)])),
    }]),
    permissionConfigs,
    permissionInventoryDigest: evidenceDigest([isRecord(inspect.permissions) ? [inspect.permissions.sources, inspect.permissions.loaded] : null,
      isRecord(inspect.configSources) ? inspect.configSources.layers : null]),
    sourceDigests, instructions: instructions ?? [],
    // A bound hook's full row is in its source digest. Keep hook order across packages, too.
    hookOrder: hooks?.map((hook) => hookPackages.get(hook) ?? { sourceRoot: null, key: evidenceDigest(hook) }) ?? [],
    // Per-package digests retain row contents. A surviving identity also
    // binds its position relative to other packages and unbound runtime rows.
    resourceOrder: effectiveKinds.map((kind) => effective.filter((entry) => entry.kind === kind)
      .map(({ row }) => resourceOrderEntries.get(row) ?? { sourceRoot: null, key: evidenceDigest(row) })),
  };
  const overlaps = [...new Set(sources.filter((source) => sources.some((other) => other !== source && other.name === source.name)).map((source) => source.name))].sort();
  result.prerequisites.nativeSources = { observation: sourcesComplete ? 'complete' : 'unknown', sources, overlaps,
    configurationEvidence: evidenceDigest(evidence), grokScopeEvidence: scopeEvidence };
  if (overlaps.length) result.diagnostics.push({ code: 'nativeCompatibilityOverlap', severity: 'warning',
    message: 'Grok discovered overlapping plugin sources. Effective component sources are reported; compatibility files remain outside AW cleanup authority.', subject: { target: 'grok' } });
  if (sources.some((source) => source.origin === 'compatibility' && source.name === name)) result.diagnostics.push({
    code: 'nativeCompatibilitySourcePresent', severity: 'warning', message: 'A compatibility source with this plugin name is present. Its components are separate from the AW native package.', subject: { target: 'grok' } });
}
