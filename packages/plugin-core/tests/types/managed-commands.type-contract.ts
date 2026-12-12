import type {
  InstalledCommandProducer,
  PlatformTarget,
} from '../../src/manifest.js';
import {
  getManagedCommandInvocationSelectors,
  parseCommandInvocationSelector,
} from '../../src/manifest.js';
import type { FeatureRequirement } from '../../src/generated/plugin-manifest-v4.js';

export const validManagedCommandsRequirement: FeatureRequirement = {
  feature: 'skill.managed-commands',
  values: ['aw.managed-commands.v3'],
};

export const invalidManagedCommandsRequirement: FeatureRequirement = {
  feature: 'skill.managed-commands',
  // @ts-expect-error skill.managed-commands only accepts aw.managed-commands.v3.
  values: ['aw.managed-commands.v2'],
};

export const genericProducer: InstalledCommandProducer = {
  schemaVersion: 3,
  pluginKind: 'host',
  producer: {
    sourceId: 'official',
    sourceIdentity: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    pluginName: 'agent-subagent',
  },
  pluginVersion: '1.0.0',
  sourceContentDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
  routes: { subcommands: [] },
  runtimeConfigScope: 'platform',
  runtimeConfigPlatforms: ['codex', 'generic'],
  runtimeConfigKeys: ['subagentCommands'],
  runtimeConfigCommonDigests: {
    codex: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    generic: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
  },
};

export const parsedSelectorPlatform: PlatformTarget | undefined =
  parseCommandInvocationSelector('official/agent-subagent/generic').platform;

export const invocationSelectors: string[] =
  getManagedCommandInvocationSelectors('official/agent-subagent', true, ['codex', 'generic']);
