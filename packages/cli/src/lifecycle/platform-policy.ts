import type { AgentId } from '../intent/deployment-preferences.js';
import type { NormalizedPluginManifest } from '../types.js';
import type { InstallRoute } from '../platforms/contracts.js';

export interface PlatformPlacementPolicy {
  readonly target: AgentId;
  readonly packageLayout: 'shared-user-package' | 'scoped-package';
  readonly projectInheritance: 'shared-package' | 'generic-shared-skills' | 'declared-or-present-static-skills';
  readonly activationLayout: 'scoped-activation' | 'scoped-package' | 'none';
  readonly hasScopedSupplements: 'codex-agent' | 'grok-rules' | 'none';
  readonly hasNativeInstallCopy: boolean;
  readonly nativeInstallCopyRoute?: InstallRoute;
  readonly usesSharedMarketplace: boolean;
  readonly permissionHost: 'opencode' | 'grok' | 'antigravity-cli-global' | 'codex-rules' | 'claude-settings' | 'none';
  readonly projectCopyShadowsUser: boolean;
}

const shared = {
  packageLayout: 'shared-user-package',
  projectInheritance: 'shared-package',
  activationLayout: 'scoped-activation',
  hasScopedSupplements: 'none',
  hasNativeInstallCopy: false,
  usesSharedMarketplace: true,
  permissionHost: 'none',
  projectCopyShadowsUser: false,
} as const;

const scoped = {
  packageLayout: 'scoped-package',
  projectInheritance: 'declared-or-present-static-skills',
  activationLayout: 'scoped-package',
  hasScopedSupplements: 'none',
  hasNativeInstallCopy: false,
  usesSharedMarketplace: false,
  permissionHost: 'none',
  projectCopyShadowsUser: false,
} as const;

export const PLATFORM_PLACEMENT_POLICIES: Readonly<Record<AgentId, PlatformPlacementPolicy>> = {
  codex: { ...shared, target: 'codex', hasScopedSupplements: 'codex-agent', permissionHost: 'codex-rules' },
  claude: { ...shared, target: 'claude', permissionHost: 'claude-settings' },
  copilot: { ...shared, target: 'copilot' },
  generic: { ...scoped, target: 'generic', projectInheritance: 'generic-shared-skills', activationLayout: 'none' },
  antigravity: { ...scoped, target: 'antigravity', hasNativeInstallCopy: true,
    nativeInstallCopyRoute: 'antigravity-cli', permissionHost: 'antigravity-cli-global' },
  cursor: { ...scoped, target: 'cursor' },
  opencode: { ...scoped, target: 'opencode', permissionHost: 'opencode' },
  pi: { ...scoped, target: 'pi' },
  grok: { ...scoped, target: 'grok', hasScopedSupplements: 'grok-rules', hasNativeInstallCopy: true,
    nativeInstallCopyRoute: 'grok-cli', permissionHost: 'grok', projectCopyShadowsUser: true },
};

export function platformPlacementPolicy(target: AgentId): PlatformPlacementPolicy {
  return PLATFORM_PLACEMENT_POLICIES[target];
}

/** A dependency bound to User still needs a separate unit for a Project-only Codex renderer. */
export function hasProjectSupplementRenderer(target: AgentId, manifest?: NormalizedPluginManifest): boolean {
  const scopes = manifest?.artifacts?.scopes;
  return platformPlacementPolicy(target).hasScopedSupplements === 'codex-agent'
    && scopes?.includes('project') === true && !scopes.includes('user');
}
