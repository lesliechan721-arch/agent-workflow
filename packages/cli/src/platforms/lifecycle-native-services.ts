import path from 'node:path';
import fs from 'fs-extra';

import { isCanonicalCodexMarketplaceRegistration } from '../utils/codex-shared-native.js';
import {
  applyCodexConfigTransaction,
  applyCodexConfigTransactionFile,
  isCodexMarketplaceConfigTransition,
  readCodexConfigFile,
} from '../utils/codex-config.js';
import { atomicReplaceSafeFile, assertSafeFileMutationPath } from '../utils/safe-fs.js';
import { assertHostConfigSize, atomicReplaceConfigFile, readHostConfigText } from '../utils/plugin-config.js';
import { runNativeCliChecked } from '../utils/native-cli.js';
import { installationInvocation, resolvePlatformConfigRoot, selectNativeProduct } from './discovery.js';
import { applyGrokPluginActivation } from './grok-permission-document.js';
import {
  canonicalizeHostTrustPath,
  grantHostProjectTrust,
  grokProjectRootMatches,
  inspectHostProjectTrust,
  type HostProjectTrustPlatform,
  type HostProjectTrustWrite,
} from './host-trust.js';
import { refreshPermissionSidecarHostDigest } from './permission-sidecar.js';
import { getDeploymentLayout } from './layout.js';
import { inspectClaudeMarketplaceSource, inspectCopilotMarketplaceSource } from './inspection-native.js';
import { inspectRetirementMarketplace } from './retirement-native.js';
import { canonicalizePathThroughExistingAncestor } from '../utils/state-paths.js';
import type { DeploymentBinding, MutationContext, NativeIdentity, PreparationEvidence, ReadContext } from './contracts.js';

export interface HostConfigWriteRecord {
  readonly platform: 'codex' | 'grok';
  readonly filePath: string;
  readonly previousRawText: string | null;
  readonly currentRawText: string;
  readonly previousSidecarRaw?: string | null;
  readonly currentSidecarRaw?: string | null;
}

async function readObject(file: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('nativeConfigInvalid');
    return value as Record<string, unknown>;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
}
function fail(code: string): never { throw Object.assign(new Error(code), { code, mutation: 'none' }); }
async function canonicalHostConfigRoot(rawRoot: string): Promise<string> {
  const stat = await fs.lstat(rawRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (stat?.isSymbolicLink()) throw new Error(`Host config root cannot be a symbolic link: ${rawRoot}`);
  return canonicalizePathThroughExistingAncestor(rawRoot);
}

/** Fixed host operations for the existing lock-owning execution pipeline. */
export function createNativeLifecycleServices(ctx: ReadContext, evidence: PreparationEvidence,
  beforeCodexMarketplaceAdd?: () => Promise<void>, onMarketplaceWrite?: () => void,
  onHostProjectTrustWrite?: (write: HostProjectTrustWrite) => void,
  onHostConfigWrite?: (write: HostConfigWriteRecord) => void | Promise<void>):
  Pick<MutationContext['services'], 'registerMarketplace' | 'setActivation' | 'trustProject'> {
  const run = async (binding: DeploymentBinding, args: string[]): Promise<void> => {
    const product = selectNativeProduct(binding.consumers);
    if (!product) fail('clientInstallEntryUnavailable');
    const invocation = await installationInvocation(product, { ...ctx, cwd: binding.scope.kind === 'project' ? binding.scope.projectRoot : ctx.cwd }, args);
    try { await runNativeCliChecked({ ...invocation, timeoutMs: 60_000 }, ctx.runner); }
    finally { onMarketplaceWrite?.(); }
  };
  return {
    async trustProject(binding) {
      if (binding.scope.kind !== 'project'
        || !['pi-package', 'codex-marketplace', 'copilot-marketplace', 'grok-directory'].includes(binding.route)) {
        fail('nativeRouteUnsupported');
      }
      const platform = binding.platform as HostProjectTrustPlatform;
      const product = selectNativeProduct(binding.consumers);
      const entry = product?.entry;
      const rawHostConfigRoot = entry?.kind === 'cli' ? entry.configRoot : resolvePlatformConfigRoot(platform, ctx);
      const hostConfigRoot = await canonicalHostConfigRoot(rawHostConfigRoot);
      const result = await grantHostProjectTrust({
        platform,
        hostConfigRoot,
        projectRoot: binding.scope.projectRoot,
        osPlatform: ctx.platform,
      });
      if (result.changed) {
        const { trustFilePath, canonicalProjectRoot, previousRawText, currentRawText, decidedAtSeconds } = result;
        onHostProjectTrustWrite?.({
          platform, trustFilePath, canonicalProjectRoot, previousRawText, currentRawText,
          ...(decidedAtSeconds === undefined ? {} : { decidedAtSeconds }),
        });
      }
      if (binding.route === 'grok-directory') {
        if (!product) fail('clientInstallEntryUnavailable');
        const invocation = await installationInvocation(product, { ...ctx, cwd: binding.scope.projectRoot }, ['inspect', '--json']);
        let projectTrusted: unknown;
        let reportedProjectRoot: unknown;
        try {
          const output = await runNativeCliChecked({ ...invocation, signal: ctx.signal, timeoutMs: 60_000 }, ctx.runner);
          const parsed: unknown = JSON.parse(output.stdout);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            projectTrusted = (parsed as Record<string, unknown>).projectTrusted;
            reportedProjectRoot = (parsed as Record<string, unknown>).projectRoot;
          }
        } catch (error) {
          throw Object.assign(
            error instanceof Error ? error : new Error('grokProjectAuthorizationDenied'),
            { code: 'grokProjectAuthorizationDenied', mutation: result.changed ? 'confirmed' : 'none' },
          );
        }
        const rootsMatch = await grokProjectRootMatches(reportedProjectRoot, result.canonicalProjectRoot, { osPlatform: ctx.platform });
        if (projectTrusted !== true || !rootsMatch) {
          throw Object.assign(
            new Error('Grok did not confirm project authorization for the bound project root after updating trusted_folders.toml.'),
            { code: 'grokProjectAuthorizationDenied', mutation: result.changed ? 'confirmed' : 'none' },
          );
        }
        const persisted = await inspectHostProjectTrust({
          platform: 'grok',
          hostConfigRoot,
          projectRoot: binding.scope.projectRoot,
          grokInspectProjectTrusted: true,
          grokInspectProjectRoot: reportedProjectRoot,
          osPlatform: ctx.platform,
        });
        if (persisted.state !== 'trusted'
          || (result.changed && persisted.detail?.decidedAtSeconds !== result.decidedAtSeconds)) {
          throw Object.assign(
            new Error('Grok persisted project authorization no longer matches the committed decision.'),
            { code: 'grokProjectAuthorizationDenied', mutation: result.changed ? 'confirmed' : 'none' },
          );
        }
      }
      return { mutation: result.changed ? 'confirmed' : 'none', changed: result.changed };
    },
    async registerMarketplace(binding, identity) {
      const layout = await getDeploymentLayout(ctx, binding);
      if (identity.route !== binding.route || identity.sourceLocation !== layout.packageRoot
        || !layout.marketplaceRoot || !layout.marketplaceName) fail('nativeIdentityUnconfirmed');
      if (binding.route === 'codex-marketplace') {
        const product = binding.consumers.find((item) => item.entry?.kind === 'cli');
        if (!product || product.entry?.kind !== 'cli') fail('clientInstallEntryUnavailable');
        const configFile = path.join(await canonicalHostConfigRoot(product.entry.configRoot), 'config.toml');
        const registered = async (): Promise<boolean> => {
          const old = (await readCodexConfigFile(configFile)).snapshot.marketplaces[layout.marketplaceName!];
          if (!old) return false;
          if (!isCanonicalCodexMarketplaceRegistration(old, layout.marketplaceRoot!)) fail('marketplaceRegistrationForeign');
          return true;
        };
        if (await registered()) return { changed: false, mutation: 'none' };
        if (beforeCodexMarketplaceAdd) {
          await beforeCodexMarketplaceAdd();
          if (await registered()) return { changed: false, mutation: 'none' };
        }
        const previousRawText = await readHostConfigText(configFile);
        await run(binding, ['plugin', 'marketplace', 'add', layout.marketplaceRoot]);
        const currentRawText = await readHostConfigText(configFile);
        if (currentRawText !== null && currentRawText !== previousRawText
          && isCodexMarketplaceConfigTransition(previousRawText, currentRawText, layout.marketplaceName, layout.marketplaceRoot, ctx.platform)) {
          await onHostConfigWrite?.({ platform: 'codex', filePath: configFile, previousRawText, currentRawText });
        }
      } else if (binding.route === 'claude-marketplace' || binding.route === 'copilot-marketplace') {
        // The common preflight has frozen marketplace ownership. Recheck that
        // evidence before entering the host's own precise registration command.
        if (evidence.ownership.some((item) => item.state === 'foreign' || item.state === 'error')) fail('marketplaceRegistrationForeign');
        if (binding.route === 'claude-marketplace') {
          const state = await inspectClaudeMarketplaceSource(ctx, binding, layout.marketplaceName, layout.marketplaceRoot);
          if (state === 'foreign') fail('marketplaceRegistrationForeign');
          if (state === 'canonical') return { changed: false, mutation: 'none' };
        } else {
          const state = await inspectCopilotMarketplaceSource(ctx, binding, layout.marketplaceName, layout.marketplaceRoot);
          if (state === 'foreign') fail('marketplaceRegistrationForeign');
          if (state === 'unknown') fail('nativeIdentityUnconfirmed');
          if (state === 'canonical') return { changed: false, mutation: 'none' };
        }
        await run(binding, ['plugin', 'marketplace', 'add', layout.marketplaceRoot]);
      } else fail('nativeRouteUnsupported');
      return { changed: true, mutation: 'confirmed' };
    },
    async setActivation(binding: DeploymentBinding, identity: NativeIdentity, enabled: boolean) {
      if (identity.route !== binding.route || binding.route !== 'grok-directory' && !identity.registrationId) fail('nativeIdentityUnconfirmed');
      if (binding.route === 'grok-directory') {
        // Recheck the declared paths even when no package needs publication.
        const layout = await getDeploymentLayout(ctx, binding);
        if (layout.activationPath !== evidence.layout.activationPath || layout.packageRoot !== identity.sourceLocation
          || layout.nativeIdentity.packageId !== identity.packageId) fail('operationPlanStale');
        const allowedRoot = binding.scope.kind === 'project' ? path.dirname(layout.activationPath) : layout.activationPath;
        const configPath = path.join(layout.activationPath, 'config.toml');
        await assertSafeFileMutationPath({ allowedRoot, filePath: configPath, label: 'Grok activation' });
        const previousRawText = await readHostConfigText(configPath);
        const updated = applyGrokPluginActivation(previousRawText ?? '', identity.packageId, enabled);
        if (!updated.changed) return { changed: false, mutation: 'none' };
        assertHostConfigSize(Buffer.byteLength(updated.content));
        await atomicReplaceConfigFile({
          filePath: configPath, allowedRoot, content: updated.content,
          beforeRename: async () => { if (await readHostConfigText(configPath) !== previousRawText) fail('operationPlanStale'); },
        });
        try {
          const sidecarUpdate = await refreshPermissionSidecarHostDigest(ctx.env, 'grok', configPath, previousRawText, updated.content);
          await onHostConfigWrite?.({
            platform: 'grok', filePath: configPath, previousRawText, currentRawText: updated.content,
            previousSidecarRaw: sidecarUpdate.previousSidecarRaw, currentSidecarRaw: sidecarUpdate.currentSidecarRaw,
          });
        } catch (error) {
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), { mutation: 'confirmed' });
        }
        return { changed: true, mutation: 'confirmed' };
      }
      const product = binding.consumers.find((item) => item.entry?.kind === 'cli'
        || !enabled && binding.route === 'codex-marketplace' && item.entry?.kind === 'directory');
      if (!product?.entry || product.entry.kind === 'generic') fail('clientInstallEntryUnavailable');
      const id = identity.registrationId!;
      const retiring = !enabled && evidence.confirmedCatalogRetirement === true && !!evidence.nativeRetirement;
      if (retiring) {
        const layout = await getDeploymentLayout(ctx, binding);
        const before = evidence.nativeRetirement!.marketplaceProof;
        const proof = await inspectRetirementMarketplace(ctx, binding, layout);
        if (!before || !proof || proof.fingerprint !== before.fingerprint || identity.sourceLocation !== layout.packageRoot) fail('operationPlanStale');
        const full = evidence.ownership.some((slot) => 'path' in slot.component && slot.component.path === layout.packageRoot
          && ['present', 'partial'].includes(slot.state));
        const hostRoot = layout.physicalIdentity.namespaceRoot;
        const projectRoot = binding.scope.kind === 'project' ? binding.scope.projectRoot : undefined;
        const currentRoot = projectRoot ? path.join(projectRoot, binding.platform === 'codex' ? '.codex' : '.github/copilot') : hostRoot;
        if (currentRoot !== layout.activationPath) fail('operationPlanStale');
        const files = [{ file: path.join(currentRoot, binding.platform === 'codex' ? 'config.toml'
          : projectRoot ? 'settings.local.json' : 'settings.json'), allowedRoot: projectRoot ?? hostRoot }];
        if (projectRoot && full) files.push({ file: path.join(hostRoot, binding.platform === 'codex' ? 'config.toml' : 'settings.json'), allowedRoot: hostRoot });
        // Validate all destinations before the first mutation. In particular,
        // do not follow a Project config-directory link into another scope.
        for (const { file, allowedRoot } of files) {
          await assertSafeFileMutationPath({ filePath: file, allowedRoot, label: 'Native retirement activation' });
        }
        let changed = false;
        try {
          for (const { file, allowedRoot } of files) {
            if (binding.route === 'codex-marketplace') {
              const config = await readCodexConfigFile(file);
              if (!config.snapshot.plugins[id]) continue;
              const updated = applyCodexConfigTransaction(config.content, { removePluginEntries: [id] });
              await atomicReplaceSafeFile({ filePath: file, allowedRoot,
                content: updated, label: 'Codex retirement activation',
                beforeRename: async () => { if (await fs.readFile(file, 'utf8') !== config.content) fail('operationPlanStale'); } });
              await onHostConfigWrite?.({ platform: 'codex', filePath: file, previousRawText: config.rawText, currentRawText: updated });
              changed = true;
            } else if (binding.route === 'copilot-marketplace') {
              const settings = await readObject(file);
              const current = settings.enabledPlugins;
              if (current !== undefined && (!current || typeof current !== 'object' || Array.isArray(current))) fail('nativeConfigInvalid');
              const entries = { ...(current as Record<string, unknown> | undefined) };
              if (!Object.hasOwn(entries, id)) continue;
              if (typeof entries[id] !== 'boolean') fail('nativeConfigInvalid');
              delete entries[id];
              const content = `${JSON.stringify({ ...settings, enabledPlugins: entries }, null, 2)}\n`;
              const baseline = JSON.stringify(settings);
              await atomicReplaceSafeFile({ filePath: file, allowedRoot, content, label: 'Copilot retirement activation',
                beforeRename: async () => { if (JSON.stringify(await readObject(file)) !== baseline) fail('operationPlanStale'); } });
              changed = true;
            } else fail('nativeRouteUnsupported');
          }
        } catch (error) {
          // The first exact scope edit may have committed before another
          // fails. Do not erase that confirmed mutation from the receipt.
          throw changed ? Object.assign(error instanceof Error ? error : new Error(String(error)), { mutation: 'confirmed' }) : error;
        }
        return { changed, mutation: changed ? 'confirmed' : 'none' };
      }
      if (binding.route === 'codex-marketplace') {
        let changed = false;
        const userConfigPath = path.join(await canonicalHostConfigRoot(product.entry.configRoot), 'config.toml');
        if (binding.scope.kind === 'project') {
          if (enabled) {
            if (typeof evidence.userActivationEnabled !== 'boolean') fail('nativeActivationEvidenceUnknown');
            const canonicalProjectRoot = await canonicalizeHostTrustPath(binding.scope.projectRoot, { osPlatform: ctx.platform });
            // add enables user by default; re-read latest disk config with refusal guard before restoring frozen user intent.
            const userResult = await applyCodexConfigTransactionFile(userConfigPath, {
              upsertPluginActivations: { [id]: evidence.userActivationEnabled },
            }, { guardProjectRoot: canonicalProjectRoot, osPlatform: ctx.platform });
            if (userResult.wrote) {
              await onHostConfigWrite?.({ platform: 'codex', filePath: userConfigPath, previousRawText: userResult.baselineContent, currentRawText: userResult.content });
            }
            changed = userResult.wrote;
          }
          const projectConfigPath = path.join(binding.scope.projectRoot, '.codex', 'config.toml');
          const projectResult = await applyCodexConfigTransactionFile(projectConfigPath, enabled
            ? { upsertPluginActivations: { [id]: true } } : { removePluginActivations: [id] });
          if (projectResult.wrote) {
            await onHostConfigWrite?.({ platform: 'codex', filePath: projectConfigPath, previousRawText: projectResult.baselineContent, currentRawText: projectResult.content });
          }
          changed = projectResult.wrote || changed;
        } else {
          const userResult = await applyCodexConfigTransactionFile(userConfigPath, {
            upsertPluginActivations: { [id]: enabled },
          });
          if (userResult.wrote) {
            await onHostConfigWrite?.({ platform: 'codex', filePath: userConfigPath, previousRawText: userResult.baselineContent, currentRawText: userResult.content });
          }
          changed = userResult.wrote;
        }
        return { changed, mutation: changed ? 'confirmed' : 'none' };
      }
      if (binding.route !== 'copilot-marketplace') fail('nativeRouteUnsupported');
      let changed = false;
      const write = async (file: string, value: boolean): Promise<void> => {
        const settings = await readObject(file);
        const current = settings.enabledPlugins;
        if (current !== undefined && (!current || typeof current !== 'object' || Array.isArray(current))) fail('nativeConfigInvalid');
        const entries = (current ?? {}) as Record<string, unknown>;
        if (entries[id] === value) return;
        const content = `${JSON.stringify({ ...settings, enabledPlugins: { ...entries, [id]: value } }, null, 2)}\n`;
        const baseline = JSON.stringify(settings);
        await atomicReplaceSafeFile({ filePath: file, allowedRoot: path.dirname(file), content, label: 'Copilot plugin activation',
          beforeRename: async () => { if (JSON.stringify(await readObject(file)) !== baseline) fail('operationPlanStale'); } });
        changed = true;
      };
      if (binding.scope.kind === 'project') {
        if (typeof evidence.userActivationEnabled !== 'boolean') fail('nativeActivationEvidenceUnknown');
        await write(path.join(product.entry.configRoot, 'settings.json'), evidence.userActivationEnabled);
        await write(path.join(binding.scope.projectRoot, '.github', 'copilot', 'settings.local.json'), enabled);
      } else await write(path.join(product.entry.configRoot, 'settings.json'), enabled);
      return { changed, mutation: changed ? 'confirmed' : 'none' };
    },
  };
}
