export const CONFIG_PLUGIN_ID = 'team-tools/review-gate';

function field(key, title, type, extra = {}) {
  const base = {
    key,
    title,
    type,
    definition: { type },
    displayValue: '未设置',
    required: false,
    sensitive: false,
    writable: true,
    canSet: true,
    canUnset: false,
    dirty: false,
    inherited: true,
    configured: false,
    sourceLabel: '插件默认',
    effectiveDisplayValue: '未设置',
    effectiveSourceLabel: '插件默认',
    allowCustom: true,
    advanced: false,
  };
  return { ...base, ...extra };
}

export function createConfigPage(pluginId, options = {}) {
  const profile = options?.platform ?? 'common';
  const context = options?.context ?? 'user';
  const inherited = profile !== 'common';
  return {
    pluginId,
    profile,
    context,
    layer: { profile, context },
    configurableLayers: ['common', 'codex'],
    storedCount: 0,
    presets: [],
    groups: [{
      id: 'basic',
      title: '基本设置',
      advanced: false,
      fields: [
        field('profile', '审查 Profile', 'object', {
          definition: {
            type: 'object',
            properties: {
              model: { type: 'string', title: '模型', required: true, validation: { minLength: 1 } },
              reasoningEffort: {
                type: 'string',
                title: '推理强度',
                required: true,
                choices: {
                  allowCustom: false,
                  presets: [
                    { id: 'low', title: 'low', value: 'low' },
                    { id: 'medium', title: 'medium', value: 'medium' },
                    { id: 'high', title: 'high', value: 'high', recommended: true },
                    { id: 'xhigh', title: 'xhigh', value: 'xhigh' },
                    { id: 'max', title: 'max', value: 'max' },
                    { id: 'ultra', title: 'ultra', value: 'ultra' },
                  ],
                },
              },
            },
            additionalProperties: false,
            validation: { minProperties: 2, maxProperties: 2 },
            default: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
          },
          required: true,
          inherited,
          sourceLabel: inherited ? '未设置' : '插件默认',
          displayValue: inherited ? '未设置' : '模型=gpt-5.6-sol · 推理强度=high',
          effectiveDisplayValue: '模型=gpt-5.6-sol · 推理强度=high',
          effectiveSourceLabel: '插件默认',
          effectiveValue: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
          draftValue: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
        }),
        field('enabled', '启用审查', 'boolean', {
          definition: { type: 'boolean' },
          inherited,
          sourceLabel: inherited ? '未设置' : '插件默认',
          displayValue: inherited ? '未设置' : '关闭',
          effectiveDisplayValue: '关闭',
          effectiveSourceLabel: '插件默认',
          effectiveValue: false,
          draftValue: false,
        }),
      ],
    }],
  };
}

export function configEvidence(intent) {
  return {
    catalog: { configDigest: 'sha256:config', compositeDigest: 'sha256:composite' },
    source: {
      sourceId: 'team-tools', sourceIdentity: 'identity:team-tools',
      snapshotDigest: 'sha256:snapshot', contentDigest: 'sha256:content',
    },
    configBatch: {
      groups: intent.groups.map((group) => ({
        scope: 'user',
        ...(group.platform ? { platform: group.platform } : {}),
        targetFingerprint: `sha256:config-${group.platform ?? 'common'}`,
        config: {
          scope: 'user',
          ...(group.platform ? { platform: group.platform } : {}),
          context: intent.context ?? 'user',
          storeDigest: `sha256:store-${group.platform ?? 'common'}`,
          impactState: 'known',
          affectedTargets: [{ platform: group.platform ?? 'codex', scope: 'user' }],
        },
      })),
    },
  };
}

export function configRetryEvidence(intent) {
  return {
    catalog: { configDigest: 'sha256:config', compositeDigest: 'sha256:composite' },
    source: {
      sourceId: 'team-tools', sourceIdentity: 'identity:team-tools',
      snapshotDigest: 'sha256:snapshot', contentDigest: 'sha256:content',
    },
    config: {
      scope: 'user',
      ...(intent.platform ? { platform: intent.platform } : {}),
      context: intent.context ?? 'user',
      storeDigest: `sha256:store-${intent.platform ?? 'common'}`,
      impactState: 'known',
      affectedTargets: [{ platform: intent.platform ?? 'codex', scope: 'user' }],
    },
  };
}

export function partialConfigSaveExecution(intent) {
  return {
    status: 'partial',
    groups: intent.groups.map((group) => !group.platform
      ? {
          scope: 'user',
          status: 'succeeded',
          configSaved: true,
          applyRequested: false,
          applyStatus: 'notRequested',
        }
      : {
          scope: 'user',
          platform: group.platform,
          status: 'failed',
          configSaved: false,
          applyRequested: false,
          applyStatus: 'notRequested',
          errorCode: 'configWriteFailed',
        }),
  };
}

export function succeededConfigSaveExecution(intent) {
  return {
    status: 'succeeded',
    groups: intent.groups.map((group) => ({
      scope: 'user',
      ...(group.platform ? { platform: group.platform } : {}),
      status: 'succeeded',
      configSaved: true,
      applyRequested: false,
      applyStatus: 'notRequested',
    })),
  };
}

export function partialConfigApplyExecution(intent) {
  return {
    configWrite: 'succeeded',
    overallState: 'partial',
    apply: {
      state: 'partial',
      targetResults: [{
        target: {
          pluginId: intent.pluginId,
          pluginName: intent.pluginId.split('/').at(-1),
          sourceId: intent.pluginId.split('/')[0],
          platform: intent.platform ?? 'codex',
          scope: 'user',
        },
        action: 'sync',
        state: 'failed',
        requiredBy: [],
        error: { code: 'runtimeApplyFailed', message: 'synthetic apply failure' },
      }],
    },
  };
}

export function successfulSingleConfigRetry() {
  return {
    configWrite: 'succeeded',
    overallState: 'succeeded',
    apply: { state: 'succeeded', targetResults: [] },
  };
}
