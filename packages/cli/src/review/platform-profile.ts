import { freezeValidatedPlatformCapabilities, type PlatformCapabilitiesV3, type PlatformTarget, type Scope } from '@lesliechan721/aw-plugin-core/manifest';

import { getQualifiedPlatformProfile, capabilitiesFromProfile, toPlatformCapabilitiesView } from '../platforms/capabilities.js';

const portableProfiles = new Map<string, PlatformCapabilitiesV3>();

/** An explicit author profile describes an interface; it is never local discovery evidence. */
export function getAuthoringPlatformCapabilities(platform: PlatformTarget, scope: Scope,
  options: { portable?: boolean; managedCommands?: boolean } = {}): PlatformCapabilitiesV3 {
  const managedCommands = options.managedCommands === true;
  const key = `${platform}:${scope}:${managedCommands ? 'managed' : 'offline'}`;
  const cached = options.portable && portableProfiles.get(key);
  if (cached) return cached;
  const capabilities = capabilitiesFromProfile(getQualifiedPlatformProfile(platform), scope, 'profile');
  // Codex's sidecar and OpenCode's namespaced metadata survive strict Agent Skills export.
  if (options.portable && platform !== 'codex' && platform !== 'opencode') {
    for (const id of ['skill.invocation.manual', 'skill.invocation.model', 'skill.visibility']) {
      capabilities.features[id] = { status: 'unsupported', reasonCodes: ['interface-unsupported'], values: [] };
    }
  }
  if (options.portable && !managedCommands) {
    capabilities.features['skill.managed-commands'] = {
      status: 'unsupported', reasonCodes: ['interface-unsupported'], values: [],
    };
  }
  const view = toPlatformCapabilitiesView(capabilities);
  if (!options.portable) return view;
  const frozen = freezeValidatedPlatformCapabilities(view);
  portableProfiles.set(key, frozen);
  return frozen;
}
