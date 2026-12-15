import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  escapeTableText,
  formatCodeValue,
  formatEffortBoundsCell,
  formatSetCell,
  hasEffortBounds,
  renderCandidateTable,
} from './lib/candidate-pool-render.mjs';
import { mergeEffortBounds, STANDARD_EFFORT_GRADIENT } from '../commands/scripts/introspection/effort-policy.mjs';
import {
  compareSpecificity,
  findRedlineExceptions,
  isWildcardPattern,
  matchModelPattern,
  patternSpecificity,
  patternsOverlap,
  resolveChannelModelPolicy,
  resolveModelProfile,
} from '../commands/scripts/introspection/model-policy.mjs';
import { supportedDefaultEffort } from '../commands/scripts/introspection/presentation.mjs';

export const SKILL_CONFIG_KEYS = {
  'spawn-subagent': [
    'routingMode',
    'budgetProfile',
    'modelProfiles',
    'defaultPool',
    'native',
    'subagentCommands',
  ],
};
export const CONFIG_KEYS = SKILL_CONFIG_KEYS['spawn-subagent'];

const PLATFORMS = [
  'codex',
  'claude',
  'antigravity',
  'opencode',
  'pi',
  'copilot',
  'grok',
  'generic',
];

const NATIVE_SKILL_DESCRIPTION =
  'description: 需要实际委派、沟通、等待或续接子代理时使用，包括其它技能要求委派，或需按任务复杂度/档位、专长偏好、指定模型/厂商、多席位并行或异构对比选择原生或外部执行器并准备隔离上下文的情况。已有完整调度与生命周期约定、仅讨论是否委派，或自身只需完成已分配任务时不使用。';
const NATIVE_SHORT_DESCRIPTION =
  '  short-description: 按任务复杂度/档位与可用目录选定 1..N 个执行方案、组织隔离上下文并管理子代理生命周期';

const BUDGET_LABELS = {
  economy: '`economy` — 省费优先：`fast`→`low`（缺则 `minimal`）、`standard`→`low`（缺则 `medium`/`minimal`）、`strong`→`medium`（缺则 `high`/`low`）、`frontier`→`high`（缺则 `xhigh`/`medium`）（不自动开 `ultra`）',
  balanced: '`balanced` — 均衡：`fast`→`low`（缺则 `minimal`）、`standard`→`medium`（缺则 `low`/`high`）、`strong`→`high`（缺则 `xhigh`/`medium`）、`frontier`→`xhigh`（缺则 `max`/`high`）（不自动开 `ultra`）',
  quality: '`quality` — 质量优先：`fast`→`low`（缺则 `minimal`）、`standard`→`high`（缺则 `medium`）、`strong`→次顶（至少 `high`）、`frontier`→顶档（允许 `ultra`）',
};

const SKILL_SECTION_NAMES = [
  'compatibility-offline',
  'compatibility-native-only',
  'compatibility-with-external',
  'offline-description',
  'antigravity-description',
  'antigravity-offline-description',
  'offline-short-description',
  'tier-quick-table',
  'routing-inline',
  'routing-selection',
  'routing-native-heterogeneity-antigravity',
  'routing-native-heterogeneity-default',
  'delegation-generic',
  'delegation-antigravity',
  'delegation-native',
  'delegation-external',
  'selection-intro-native',
  'selection-intro-external',
  'step1-pool-rules',
  'step3-effort-rules',
  'intent-routing-native',
  'intent-routing-external-auto',
  'intent-routing-external-native-only',
  'routing-policy-summary',
  'default-pool-section',
  'readme-body-external',
  'readme-body-native',
  'readme-body-offline',
  'readme-references-offline-inline',
  'readme-references-offline-selection',
  'readme-references-native-inline',
  'readme-references-native-selection',
  'readme-references-external',
];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function slot(template, marker, text) {
  const token = `<!-- ${marker} -->`;
  if (!template.includes(token)) {
    throw new Error(`Skill template is missing required slot: ${token}`);
  }
  return template.replace(token, () => text);
}

function replaceExact(template, target, replacement, label) {
  if (!template.includes(target)) {
    throw new Error(`Skill template is missing expected ${label} block for adaptation.`);
  }
  return template.replace(target, () => replacement);
}

function parseTemplateSections(template, expectedNames) {
  const allowed = new Set(expectedNames);
  const sections = new Map();
  const pattern = /<!-- aw:([a-z0-9-]+) -->\s*([\s\S]*?)\s*<!-- \/aw:\1 -->/gu;
  for (const match of template.matchAll(pattern)) {
    const [, name, body] = match;
    if (!allowed.has(name) || sections.has(name)) {
      throw new Error(`Invalid skill template section: ${name}`);
    }
    sections.set(name, body);
  }
  if (sections.size !== expectedNames.length || template.replace(pattern, '').trim()) {
    throw new Error('Skill sections template is incomplete or contains unexpected text.');
  }
  return sections;
}

function renderSection(sections, name, values = {}) {
  const raw = sections.get(name);
  if (raw === undefined) throw new Error(`Missing skill template section: ${name}`);
  const tokenPattern = /@@([A-Z0-9_]+)@@/gu;
  if (raw.replace(tokenPattern, '').includes('@@')) {
    throw new Error(`Skill template section "${name}" contains a malformed placeholder.`);
  }
  return raw.replace(tokenPattern, (_match, key) => {
    if (!Object.hasOwn(values, key) || values[key] === undefined) {
      throw new Error(`Skill template section "${name}" is missing binding: ${key}`);
    }
    return values[key];
  });
}

function readBundleRoot(context, name) {
  const resource = context.resources?.find((entry) => entry.kind === 'bundle' && entry.name === name);
  if (!resource || !path.isAbsolute(resource.root)) {
    throw new Error(`Missing verified bundle resource: ${name}`);
  }
  return resource.root;
}

async function readTaskInstructions(context) {
  const sharedRoot = readBundleRoot(context, './shared');
  return readFile(path.join(sharedRoot, 'task-instructions.md'), 'utf8');
}

async function readSkillSections(context) {
  const sharedRoot = readBundleRoot(context, './shared');
  const template = await readFile(path.join(sharedRoot, 'skill-sections.md'), 'utf8');
  return parseTemplateSections(template, SKILL_SECTION_NAMES);
}

function hasNativeRoutingDetails(nativeConfig) {
  if (!nativeConfig) return false;
  if (nativeConfig.modelsPolicy === 'override') return true;
  return (nativeConfig.models ?? []).some((model) => {
    const scope = model.routingScope ?? 'auto';
    if (scope === 'auto') return true;
    return Array.isArray(model.efforts)
      || Boolean(model.defaultEffort)
      || model.default === true;
  });
}

function isCustomEffortToken(value) {
  return typeof value === 'string' && Boolean(value.trim())
    && !STANDARD_EFFORT_GRADIENT.includes(value.trim().toLowerCase());
}

function hasCustomEffortBound(entry) {
  return isCustomEffortToken(entry?.minEffort) || isCustomEffortToken(entry?.maxEffort);
}

function hasTwoSidedBounds(entry) {
  return typeof entry?.minEffort === 'string' && Boolean(entry.minEffort.trim())
    && typeof entry?.maxEffort === 'string' && Boolean(entry.maxEffort.trim());
}

function hasCrossLayerCustomEffort(layersHighToLow) {
  const active = [];
  for (const layer of layersHighToLow) {
    if (!hasEffortBounds(layer)) continue;
    active.push(layer);
    if (hasTwoSidedBounds(layer)) break;
  }
  return active.length >= 2 && active.some(hasCustomEffortBound);
}

function renderModelProfilesBlock(modelProfiles) {
  if (!modelProfiles.length) return '';
  const sorted = modelProfiles
    .map((profile, index) => ({ profile, index, spec: patternSpecificity(profile.id, index) }))
    .sort((a, b) => compareSpecificity(b.spec, a.spec));

  // Pre-resolve exact entries against matching wildcards so exact rows are self-contained.
  // Skip cross-layer effort pre-merging when non-standard custom tokens depend on live menu ordering.
  let hasDeferredCustomEffort = false;
  const effectiveProfiles = sorted.map(({ profile, index }) => {
    if (isWildcardPattern(profile.id)) return { profile, index };
    const resolved = resolveModelProfile(profile.id, modelProfiles);
    const matchedHighToLow = sorted
      .filter(({ profile: candidate }) => matchModelPattern(candidate.id, profile.id) !== null)
      .map(({ profile: candidate }) => candidate);
    const deferEffort = hasCrossLayerCustomEffort(matchedHighToLow);
    if (deferEffort) hasDeferredCustomEffort = true;
    const effortSource = deferEffort ? profile : resolved;
    const minEffort = typeof effortSource.minEffort === 'string' && effortSource.minEffort.trim()
      ? effortSource.minEffort.trim()
      : undefined;
    const maxEffort = typeof effortSource.maxEffort === 'string' && effortSource.maxEffort.trim()
      ? effortSource.maxEffort.trim()
      : undefined;
    return {
      index,
      profile: {
        id: profile.id,
        ...(resolved.tiers ? { tiers: resolved.tiers } : {}),
        ...(minEffort !== undefined ? { minEffort } : {}),
        ...(maxEffort !== undefined ? { maxEffort } : {}),
        ...(resolved.strengths !== undefined ? { strengths: resolved.strengths } : {}),
        ...(resolved.avoid !== undefined ? { avoid: resolved.avoid } : {}),
      },
    };
  });

  const wildcards = sorted.filter(({ profile }) => isWildcardPattern(profile.id));
  let hasOverlappingWildcards = false;
  for (let i = 0; i < wildcards.length && !hasOverlappingWildcards; i += 1) {
    for (let j = i + 1; j < wildcards.length; j += 1) {
      if (patternsOverlap(wildcards[i].profile.id, wildcards[j].profile.id)) {
        hasOverlappingWildcards = true;
        break;
      }
    }
  }

  const hasTiers = effectiveProfiles.some(({ profile: { tiers } }) => Array.isArray(tiers) && tiers.length > 0);
  const hasBounds = effectiveProfiles.some(({ profile }) => hasEffortBounds(profile));
  const hasStrengths = effectiveProfiles.some(
    ({ profile: { strengths } }) => typeof strengths === 'string' && Boolean(escapeTableText(strengths)),
  );
  const hasAvoid = effectiveProfiles.some(
    ({ profile: { avoid } }) => typeof avoid === 'string' && Boolean(escapeTableText(avoid)),
  );

  const cols = ['id / pattern'];
  if (hasTiers) cols.push('tiers');
  if (hasBounds) cols.push('effort');
  if (hasStrengths) cols.push('strengths');
  if (hasAvoid) cols.push('avoid');

  const rows = effectiveProfiles.map(({ profile, index }) => {
    const cells = [formatCodeValue(profile.id)];
    const strengthsText = typeof profile.strengths === 'string' ? escapeTableText(profile.strengths) : '';
    const avoidText = typeof profile.avoid === 'string' ? escapeTableText(profile.avoid) : '';
    if (hasTiers) cells.push(formatSetCell(profile.tiers));
    if (hasBounds) cells.push(formatEffortBoundsCell(profile, `modelProfiles[${index}]`));
    if (hasStrengths) cells.push(strengthsText || '—');
    if (hasAvoid) cells.push(avoidText || '—');
    return `| ${cells.join(' | ')} |`;
  });

  const orderRule = hasDeferredCustomEffort
    ? '表已按具体度降序排好（标准梯度精确条目已预合并；含自定义强度的跨层上下限保留原声明由运行期按菜单序合并）：各字段自上而下取首个命中行；多条命中行均含上下限时，由下到上逐层叠加（单侧覆写越过低层对侧时收拢对侧）'
    : hasOverlappingWildcards
      ? '表已按具体度降序排好且精确条目已预合并：各字段自上而下取首个命中行；多条命中行均含上下限时，由下到上逐层叠加（单侧覆写越过低层对侧时收拢对侧）'
      : '表已按具体度降序排好且精确条目已预合并，自上而下取首个命中行即可';

  return [
    '',
    '',
    '### 全局模型画像',
    '',
    `跨平台与两类池共享（${orderRule}；默认候选池按 \`tiers\` 过滤，上游角色池列入即授权不按 \`tiers\` 排除）：`,
    '',
    `| ${cols.join(' | ')} |`,
    `| ${cols.map(() => '---').join(' | ')} |`,
    ...rows,
  ].join('\n');
}

function renderNativeRedlineBlock(nativeConfig) {
  const isOverride = nativeConfig?.modelsPolicy === 'override';
  const models = nativeConfig?.models ?? [];
  const redlineEntries = findRedlineExceptions(models, { modelsPolicy: isOverride ? 'override' : 'merge' });
  const parts = [];
  let hasExceptions = false;

  if (isOverride) {
    const whitelistIds = models
      .filter((model) => {
        if (isWildcardPattern(model.id)) return false;
        const policy = resolveChannelModelPolicy(model.id, nativeConfig);
        return policy.whitelisted && policy.routingScope === 'auto';
      })
      .map((model) => formatCodeValue(model.id));
    parts.push(
      whitelistIds.length > 0
        ? `原生仅限精确白名单自动选型（${whitelistIds.join('、')}）`
        : '原生处于白名单模式且有效精确白名单为空（不从宿主枚举自动扩张）',
    );
  }

  for (const { rule, exceptions } of redlineEntries) {
    const scope = rule.routingScope ?? 'auto';
    const cleanedReason = typeof rule.reason === 'string' ? escapeTableText(rule.reason) : '';
    const reason = cleanedReason ? ` — ${cleanedReason}` : '';
    if (exceptions.length > 0) hasExceptions = true;
    const exceptionText = exceptions.length > 0
      ? `；例外：${exceptions.map((e) => `${formatCodeValue(e.id)}（\`${e.routingScope}\`）`).join('、')} 按具体度覆写`
      : '';
    const suffix = scope === 'disabled'
      ? `\`disabled\`${reason || '，禁止调用'}${exceptionText}`
      : `\`explicit-only\`${reason}，仅当轮点名或池内显式指定时放行${exceptionText}`;
    parts.push(`${formatCodeValue(rule.id)}（${suffix}）`);
  }

  if (!parts.length) return { block: '', hasRedline: false, hasDisabled: false, hasExceptions: false };
  const hasDisabled = redlineEntries.some(({ rule }) => (rule.routingScope ?? 'auto') === 'disabled');
  return {
    block: `\n**原生模型红线**：${parts.join('；')}。`,
    hasRedline: true,
    hasDisabled,
    hasExceptions,
  };
}

function resolveDefaultPool(pool, commands, autoExternal, modelProfiles = []) {
  if (!pool) return undefined;
  const rawCandidates = Array.isArray(pool.candidates) ? pool.candidates : [];
  for (let index = 0; index < rawCandidates.length; index += 1) {
    // Validate original rows before stripping external entries so offline/native-only builds fail closed with accurate paths.
    formatEffortBoundsCell(rawCandidates[index], `defaultPool.candidates[${index}]`);
  }
  const externalKeys = new Set(commands.map(({ key }) => key));
  const filtered = rawCandidates.filter(
    ({ executor = 'native' }) => executor === 'native' || (autoExternal && externalKeys.has(executor)),
  );
  if (!filtered.length) return undefined;
  const hasNativeOverride = filtered.some(
    (entry) =>
      entry.model !== undefined
      || hasEffortBounds(entry)
      || (typeof entry.useWhen === 'string' && Boolean(escapeTableText(entry.useWhen))),
  );
  if (!autoExternal && !hasNativeOverride) return undefined;
  // Pre-merge profile effort bounds into concrete defaultPool rows so the rendered table reflects final effective bounds.
  // Skip cross-layer effort pre-merging when non-standard custom tokens depend on live menu ordering.
  const deferredCustomConcreteRows = new Set();
  const candidates = modelProfiles.length
    ? filtered.map((entry, index) => {
        if (typeof entry.model !== 'string' || !entry.model.trim() || isWildcardPattern(entry.model)) return entry;
        const matchedHighToLow = modelProfiles
          .map((candidate, profileIndex) => ({ candidate, spec: matchModelPattern(candidate.id, entry.model, profileIndex) }))
          .filter(({ spec }) => spec !== null)
          .sort((a, b) => compareSpecificity(b.spec, a.spec))
          .map(({ candidate }) => candidate);
        if (hasCrossLayerCustomEffort([entry, ...matchedHighToLow])) {
          if (!hasEffortBounds(entry) && matchedHighToLow.some((profile) => hasEffortBounds(profile))) {
            deferredCustomConcreteRows.add(index);
          }
          return entry;
        }
        const profile = resolveModelProfile(entry.model, modelProfiles);
        const merged = mergeEffortBounds(profile, entry);
        const next = { ...entry };
        delete next.minEffort;
        delete next.maxEffort;
        if (merged.minEffort !== undefined) next.minEffort = merged.minEffort;
        if (merged.maxEffort !== undefined) next.maxEffort = merged.maxEffort;
        return next;
      })
    : filtered;
  const inheritedEffortRows = new Set(deferredCustomConcreteRows);
  if (modelProfiles.length) {
    const boundedProfiles = modelProfiles.filter((profile) => hasEffortBounds(profile));
    if (boundedProfiles.length) {
      candidates.forEach((entry, index) => {
        if (
          typeof entry.model === 'string'
          && isWildcardPattern(entry.model)
          && !hasEffortBounds(entry)
          && boundedProfiles.some((profile) => patternsOverlap(profile.id, entry.model))
        ) {
          inheritedEffortRows.add(index);
        }
      });
    }
  }
  const scope = !autoExternal && filtered.length < rawCandidates.length ? 'prefer' : pool.scope;
  return { scope, candidates, inheritedEffortRows };
}

function resolveConfigValues(context) {
  const values = context?.config?.values;
  if (!isRecord(values)) throw new Error('Resolved config.values is required.');
  if (!Array.isArray(values.subagentCommands)) {
    throw new Error('Missing resolved config value: subagentCommands');
  }
  const platform = context.platform;
  const isGeneric = platform === 'generic';
  const supportsManagedCommands = context.platformCapabilities?.features?.['skill.managed-commands']?.status === 'supported';
  const routingMode = values.routingMode ?? 'auto';
  const budgetProfile = values.budgetProfile ?? 'balanced';
  if (!['auto', 'native-only'].includes(routingMode) || !Object.hasOwn(BUDGET_LABELS, budgetProfile)) {
    throw new Error('Invalid resolved routingMode or budgetProfile.');
  }
  const modelProfiles = values.modelProfiles ?? [];
  if (!Array.isArray(modelProfiles)) {
    throw new Error('Invalid resolved config value: modelProfiles');
  }
  for (let index = 0; index < modelProfiles.length; index += 1) {
    formatEffortBoundsCell(modelProfiles[index], `modelProfiles[${index}]`);
  }
  const commands = supportsManagedCommands ? values.subagentCommands : [];
  const hasExternal = commands.length > 0;
  const autoExternal = hasExternal && routingMode === 'auto';
  const defaultPool = resolveDefaultPool(values.defaultPool, commands, autoExternal, modelProfiles);
  const nativeConfig = values.native;
  const nativeModels = nativeConfig?.models ?? [];
  const effectiveDefaultModelId = (channelConfig) => {
    for (const model of channelConfig?.models ?? []) {
      if (isWildcardPattern(model.id) || model.default !== true) continue;
      const policy = resolveChannelModelPolicy(model.id, channelConfig);
      return policy.whitelisted && policy.routingScope === 'auto'
        ? model.id.toLowerCase()
        : undefined;
    }
    return undefined;
  };
  const sortChannelModels = (channelConfig) => (channelConfig?.models ?? [])
    .map((model, modelIndex) => ({ model, modelIndex, spec: patternSpecificity(model.id, modelIndex) }))
    .sort((a, b) => compareSpecificity(b.spec, a.spec));
  const nativeDefaultId = effectiveDefaultModelId(nativeConfig);
  const catalogRows = sortChannelModels(nativeConfig).map(({ model, modelIndex }) => ({
    executor: 'native',
    model,
    modelIndex,
    channelConfig: nativeConfig,
    effectiveDefaultId: nativeDefaultId,
  }));
  if (hasExternal) {
    for (const command of commands) {
      const commandDefaultId = effectiveDefaultModelId(command);
      for (const { model, modelIndex } of sortChannelModels(command)) {
        catalogRows.push({
          executor: command.key,
          model,
          modelIndex,
          channelConfig: command,
          effectiveDefaultId: commandDefaultId,
        });
      }
    }
  }
  const hasModelProfiles = modelProfiles.length > 0;
  const hasNativeDetails = hasNativeRoutingDetails(nativeConfig);
  const includeSelectionFile = hasExternal || Boolean(defaultPool) || hasNativeDetails || hasModelProfiles;
  return {
    platform,
    isGeneric,
    supportsManagedCommands,
    routingMode,
    budgetProfile,
    modelProfiles,
    hasModelProfiles,
    commands,
    hasExternal,
    autoExternal,
    defaultPool,
    nativeConfig,
    nativeModels,
    catalogRows,
    hasNativeDetails,
    includeSelectionFile,
  };
}

function nativeSourcesLabel(cfg) {
  if (cfg.nativeConfig?.modelsPolicy === 'override') {
    return cfg.nativeModels.length > 0 ? '下方原生精确白名单' : '当前为空的原生精确白名单';
  }
  const hostSource = cfg.platform === 'antigravity'
    ? '宿主原生目录（调用 `swarm` 的 `models` 动作获取）'
    : cfg.isGeneric ? '宿主原生工具枚举项' : '宿主原生工具暴露的模型与推理强度枚举';
  return cfg.hasNativeDetails ? `下方原生模型规则与${hostSource}` : hostSource;
}

function nativeStopCondition(cfg, hasDisabled) {
  const disabledPart = hasDisabled ? '、命中 `disabled`' : '';
  if (cfg.platform === 'antigravity') return `明确要求外部执行器${disabledPart}、宿主原生未提供的硬约束或生效的 \`scope: strict\` 池无可用匹配项`;
  return `明确要求外部执行器${disabledPart}、不可用硬约束或生效的 \`scope: strict\` 池无可用匹配项`;
}

function buildFamilyWildcardRule(platform, isNativeOverride, hasExternal, hasNativeRules = true) {
  if (platform !== 'antigravity') return '';
  const externalNote = hasExternal
    ? '外部执行器（含 `acp` 的 `agy` 预设）均通过 `inspect` 返回独立模型 ID 与 `--reasoning-effort`，不按变体后缀拼接。'
    : '';
  if (isNativeOverride) {
    return hasNativeRules
      ? `- **Antigravity 原生家族通配解析**（仅适用 \`native\`）：原生选定的模型家族或带 \`*\` 的变体家族模式（如 \`gemini-4-carbon-*\`），确定目标强度后仅从下方原生精确白名单匹配完整变体 ID（不借宿主实时枚举扩充）；无匹配变体时停报缺口。${externalNote}`
      : `- **Antigravity 原生家族通配解析**（仅适用 \`native\`）：原生处于白名单模式且有效精确白名单为空（不借宿主实时枚举扩充），命中带 \`*\` 的变体家族模式时无匹配变体、直接停报缺口。${externalNote}`;
  }
  return `- **Antigravity 原生家族通配解析**（仅适用 \`native\`）：原生选定的模型家族或带 \`*\` 的变体家族模式（如 \`gemini-4-carbon-*\`），确定目标强度后从 \`swarm models\` 目录取对应完整变体 ID（如 \`gemini-4-carbon-high\`）传入且不传额外推理强度参数；无匹配变体时停报缺口。${externalNote}`;
}

function formatExternalSummaryItem(cmd, showScope) {
  const tags = [];
  if (cmd.adapter && cmd.adapter !== cmd.key) tags.push(formatCodeValue(cmd.adapter));
  if (showScope && cmd.routingScope === 'explicit-only') tags.push('`explicit-only`');
  return tags.length ? `${formatCodeValue(cmd.key)}（${tags.join('，')}）` : formatCodeValue(cmd.key);
}

function formatChannelRuleScope(model, modelIndex, channelConfig) {
  if (model.routingScope !== undefined) return formatCodeValue(model.routingScope);
  if (!isWildcardPattern(model.id)) {
    return formatCodeValue(resolveChannelModelPolicy(model.id, channelConfig).routingScope);
  }
  const channelModels = channelConfig?.models ?? [];
  const isOverride = channelConfig?.modelsPolicy === 'override';
  const selfSpec = patternSpecificity(model.id, modelIndex);
  const inheritsNonAuto = channelModels.some((other, otherIndex) => {
    if (otherIndex === modelIndex) return false;
    if (other.routingScope === undefined || other.routingScope === 'auto') return false;
    if (isOverride && other.routingScope !== 'disabled') return false;
    return compareSpecificity(patternSpecificity(other.id, otherIndex), selfSpec) < 0
      && patternsOverlap(model.id, other.id);
  });
  return inheritsNonAuto ? '继承' : '`auto`';
}

function buildModelGuardRules({ hasCatalogRows, isNativeOnlyScope, hasAnyOverride, hasAnyDisabled, hasAnyExplicitOnly }) {
  const unavailable = isNativeOnlyScope ? '不可用' : '环境不可用';
  if (!hasCatalogRows) {
    return {
      explicitRequestGuard: `${unavailable}时立即停报缺口。`,
      poolModelGuard: `${unavailable}时仅剔除该条目，按池内其余候选/兜底或 \`prefer\` 下一层补位（仅 \`strict\` 全池无有效项时停报缺口）。`,
    };
  }
  const tableRef = isNativeOnlyScope ? '自上而下按下方原生模型规则' : '自上而下按下方对应执行器的模型规则';
  const specificityNote = hasAnyOverride ? '（白名单模式仍严守 `disabled`）' : '';
  const failTarget = hasAnyDisabled ? `命中 \`disabled\` 或${unavailable}` : unavailable;
  const explicitClause = hasAnyExplicitOnly ? '，命中 `explicit-only` 放行' : '';
  const poolExplicitPrefix = hasAnyExplicitOnly ? '命中 `explicit-only` 放行；' : '';
  return {
    explicitRequestGuard: `${tableRef}${specificityNote}判定策略，${failTarget}时立即停报缺口${explicitClause}。`,
    poolModelGuard: `${tableRef}${specificityNote}判定策略，${poolExplicitPrefix}${failTarget}时仅剔除该条目，按池内其余候选/兜底或 \`prefer\` 下一层补位（仅 \`strict\` 全池无有效项时停报缺口）。`,
  };
}

function renderOfflineSkillFrontmatter(sections, skillText, platform) {
  const descriptionSection = platform === 'antigravity' ? 'antigravity-offline-description' : 'offline-description';
  let out = replaceExact(skillText, NATIVE_SKILL_DESCRIPTION, renderSection(sections, descriptionSection), 'description');
  out = replaceExact(out, NATIVE_SHORT_DESCRIPTION, `  ${renderSection(sections, 'offline-short-description')}`, 'short-description');
  return out;
}

async function collectFiles(rootDir, bundlePrefix, relative = '') {
  const current = relative ? path.join(rootDir, relative) : rootDir;
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const result = {};
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.DS_Store' || entry.name.endsWith('.test.mjs')) continue;
    const relPath = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(result, await collectFiles(rootDir, bundlePrefix, relPath));
    else if (entry.isFile()) {
      result[relPath] = { source: { kind: 'bundle', path: `${bundlePrefix}/${relPath}` } };
    }
  }
  return result;
}

function validateContext(context) {
  if (context?.schemaVersion !== 3 || context.surface !== 'agent-plugin') {
    throw new Error('A PlatformRenderContext v3 with surface=agent-plugin is required.');
  }
  if (!PLATFORMS.includes(context.platform)) {
    throw new Error(`Unsupported platform: ${context.platform}`);
  }
  if (
    !Array.isArray(context.allowedOutputKinds)
    || new Set(context.allowedOutputKinds).size !== context.allowedOutputKinds.length
    || context.allowedOutputKinds.some(
      (kind) => !['skill', 'mcp', 'agent', 'hook', 'instruction'].includes(kind),
    )
  ) {
    throw new Error('allowedOutputKinds must contain distinct component kinds.');
  }
  const capabilities = context.platformCapabilities;
  if (
    !isRecord(capabilities)
    || capabilities.schemaVersion !== 3
    || capabilities.platform !== context.platform
    || capabilities.scope !== context.scope
    || !isRecord(capabilities.features)
  ) {
    throw new Error('Matching platformCapabilities v3 are required.');
  }
}

export async function readArtifactRenderContext() {
  if (!process.env.AW_PLUGIN_CONTEXT) throw new Error('AW_PLUGIN_CONTEXT is required.');
  return JSON.parse(await readFile(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
}

export async function renderArtifactPlan(context) {
  validateContext(context);
  const plan = { version: 3, components: [], omitted: [], unmet: [] };

  if (context.allowedOutputKinds.includes('skill')) {
    const key = 'spawn-subagent';
    const id = 'spawn-subagent-skill';
    const cfg = resolveConfigValues(context);
    const {
      platform,
      isGeneric,
      supportsManagedCommands,
      hasExternal,
      autoExternal,
      routingMode,
      budgetProfile,
      modelProfiles,
      hasModelProfiles,
      defaultPool,
      nativeConfig,
      commands,
      includeSelectionFile,
    } = cfg;

    const sourceRoot = readBundleRoot(context, `./skills/${key}`);
    const [instructions, sections] = await Promise.all([
      readTaskInstructions(context),
      readSkillSections(context),
    ]);

    const isNativeOnlyExternal = hasExternal && routingMode === 'native-only';
    const isNativeOverride = nativeConfig?.modelsPolicy === 'override';
    const hasAnyOverride = isNativeOverride || commands.some((c) => c.modelsPolicy === 'override');

    const hostScopeLabel = isGeneric ? '通用宿主' : '当前宿主';
    const autoCommands = commands.filter((c) => (c.routingScope ?? 'auto') === 'auto');
    const explicitCommands = commands.filter((c) => c.routingScope === 'explicit-only');
    const autoSummaryParts = [];
    if (autoCommands.length) {
      autoSummaryParts.push(`允许自动选用已启用外部执行器：${autoCommands.map((c) => formatExternalSummaryItem(c, false)).join('、')}`);
    }
    if (explicitCommands.length) {
      autoSummaryParts.push(`仅当轮点名或候选池显式列出时启用外部执行器：${explicitCommands.map((c) => formatExternalSummaryItem(c, false)).join('、')}`);
    }
    const summary = hasExternal
      ? isNativeOnlyExternal
        ? `当前执行器：\`native\`（全局仅原生，默认剥离池内外部项）；仅任务允许外发且当轮明确点名时放行已注册外部执行器：${commands.map((c) => formatExternalSummaryItem(c, false)).join('、')}。`
        : `当前执行器：\`native\`（${hostScopeLabel}）；${autoSummaryParts.join('；')}。`
      : !supportsManagedCommands
        ? `当前执行器：\`native\`（${hostScopeLabel}，当前离线产物不含 AW 托管外部执行器）。`
        : `当前执行器：\`native\`（${hostScopeLabel}，未启用外部执行器）。`;

    const precedence = isNativeOnlyExternal
      ? defaultPool
        ? '`禁外发 > 当轮明确指定 > 全局仅原生护栏（剥离池内外部项） > 留存上层原生池 > 留存基座默认池 > 宿主原生`'
        : '`禁外发 > 当轮明确指定 > 全局仅原生护栏（剥离池内外部项） > 留存上层原生池 > 宿主原生`'
      : hasExternal
        ? defaultPool
          ? '`禁外发 > 当轮明确指定 > 上层候选池 > 基座默认池 > 自动范围`'
          : '`禁外发 > 当轮明确指定 > 上层候选池 > 自动范围`'
        : defaultPool
          ? '`禁外发 > 当轮明确指定 > 上层候选池 > 基座默认池 > 宿主原生`'
          : '`禁外发 > 当轮明确指定 > 上层候选池 > 宿主原生`';

    const poolScopeClause = !hasExternal
      ? '`scope: strict` 池绝不向外溢出；`scope: prefer` 仅对缺失席位下探'
      : isNativeOnlyExternal
        ? '纯原生 `scope: strict` 池止于本池，因禁外发或全局仅原生剥离外部项的 `strict` 池降级 `prefer` 防死锁；`scope: prefer` 仅缺口下探'
        : '`scope: strict` 池止于本池，因禁外发剥离外部项时降级 `prefer` 防死锁；`scope: prefer` 仅对缺失席位下探';

    const tierQuickTable = renderSection(sections, 'tier-quick-table');
    const modelProfilesBlock = renderModelProfilesBlock(modelProfiles);
    const redline = renderNativeRedlineBlock(nativeConfig);
    const hasAnyDisabled = redline.hasDisabled
      || commands.some((c) => (c.models ?? []).some((m) => m.routingScope === 'disabled'));
    const strictPoolLabel = isNativeOnlyExternal ? '生效的纯原生 `scope: strict` 池' : '生效的 `scope: strict` 池';

    let executorRouting;
    if (!includeSelectionFile) {
      const redlineFilterHint = redline.hasRedline
        ? `，自动选型先按上方原生模型红线${redline.hasExceptions ? '（含具体度覆写例外）' : ''}跳过 \`explicit-only\` 与 \`disabled\``
        : '';
      const inlineDisabledPoolClause = redline.hasDisabled
        ? '命中上方 `disabled` 的条目先剔除并由其余候选或 `prefer` 下一层补位；'
        : '';
      const inlineAgyFamilyNote = platform === 'antigravity'
        ? '原生目录中同家族强度后缀变体（如 `gemini-4-carbon-low/medium/high`）视为同一模型（后缀集合即支持强度），本步先选定家族，按下方两步法定后缀后传完整变体 ID。'
        : '';
      const inlineLockedEffortLine = platform === 'antigravity'
        ? '- **已锁具体变体 / 无独立强度**：当轮或候选池已锁定完整原生固定变体 ID（如 `gemini-4-carbon-high`）或无独立推理强度时，直接调用并省略独立强度参数。'
        : '- **无独立强度**：模型无独立推理强度时，直接调用并省略独立强度参数。';
      executorRouting = renderSection(sections, 'routing-inline', {
        SUMMARY: summary,
        NATIVE_REDLINE_BLOCK: redline.block,
        PRECEDENCE_CHAIN: precedence,
        POOL_SCOPE_CLAUSE: poolScopeClause,
        TIER_QUICK_TABLE: tierQuickTable,
        BUDGET_LABEL: BUDGET_LABELS[budgetProfile],
        NATIVE_SOURCES_LABEL: nativeSourcesLabel(cfg),
        NATIVE_EFFORT_PHRASE: platform === 'antigravity' ? '' : '（及推理强度）',
        NATIVE_REDLINE_FILTER_HINT: redlineFilterHint,
        INLINE_DISABLED_POOL_CLAUSE: inlineDisabledPoolClause,
        INLINE_AGY_FAMILY_NOTE: inlineAgyFamilyNote,
        INLINE_LOCKED_EFFORT_LINE: inlineLockedEffortLine,
        INLINE_STRICT_STOP_CLAUSE: '`scope: strict` 池全被 `useWhen` 排除或全不可用即停报缺口。',
        NATIVE_HETEROGENEITY_HINT: platform === 'antigravity'
          ? renderSection(sections, 'routing-native-heterogeneity-antigravity', {
              ANTIGRAVITY_REDLINE_SKIP: redline.hasRedline ? '（跳过红线模型）' : '',
            })
          : renderSection(sections, 'routing-native-heterogeneity-default'),
      });
    } else {
      const needs = [];
      if (defaultPool) needs.push('核对基座默认池');
      if (hasAnyOverride) needs.push('核对渠道白名单与规则');
      else if (cfg.catalogRows.length) needs.push('核对渠道模型规则');
      if (hasModelProfiles) needs.push('按画像 `tiers`/专长与上下限选席');
      else needs.push('按目标档位/`useWhen`/专长选席');
      needs.push('按两步规则定推理强度');
      if (platform === 'antigravity') needs.push('解析原生含 `*` 的家族通配');
      if (hasExternal) needs.push('异构多席或运行外部 `inspect`');
      else needs.push('多席异构或按 4 档选原生模型');

      const nativeEffortLocked = platform === 'antigravity'
        ? '锁定单一强度或变体 ID 已含强度'
        : '锁定单一强度或无独立强度';

      executorRouting = renderSection(sections, 'routing-selection', {
        SUMMARY: summary,
        NATIVE_REDLINE_BLOCK: redline.block,
        PRECEDENCE_CHAIN: precedence,
        POOL_SCOPE_CLAUSE: poolScopeClause,
        TIER_QUICK_TABLE: tierQuickTable,
        STRICT_POOL_LABEL: strictPoolLabel,
        REDLINE_GUARD_SUFFIX: redline.hasRedline ? '或原生模型红线' : '',
        LOCKED_FAST_PATH: isNativeOnlyExternal
          ? `全部席位已锁具体非通配 \`native\` 模型 + 确定强度（${nativeEffortLocked}），或当轮明确点名具体外部 \`key\` + \`model\` + 单一强度，且无需筛选、异构或自省`
          : hasExternal
            ? `全部席位已锁具体非通配 \`executor\` + \`model\` + 确定强度（原生：${nativeEffortLocked}；外部：表内锁定单一强度或本会话已确认 \`[efforts=none]\`，未锁定单一强度不走快路径），且无需筛选、异构或自省`
            : `全部席位已锁具体非通配原生 \`model\` + 确定强度（${nativeEffortLocked}），且无需筛选、异构或查目录`,
        SKIP_INSPECT_SUFFIX: hasExternal ? '与 `inspect`' : '',
        SELECTION_NEEDS: needs.join('、'),
        SELECTION_TITLE: hasExternal ? '选型与自省' : '执行器选型',
        STOP_CLAUSE: hasExternal
          ? `硬约束与禁外发冲突、指定执行器或模型不可用${hasAnyDisabled ? '/命中 `disabled`' : ''}，或${strictPoolLabel}无可用匹配项`
          : nativeStopCondition(cfg, redline.hasDisabled),
      });
    }

    const nativeDelegationStopPrefix = !includeSelectionFile
      ? '明确要求外部执行器、生效的 `scope: strict` 池无可用匹配项、'
      : '';
    const nativeDelegationValues = {
      NATIVE_DELEGATION_STOP: nativeDelegationStopPrefix,
      DELEGATION_DISABLED_PHRASE: redline.hasDisabled ? '、模型命中 `disabled` ' : '',
    };
    const nativeDelegation = isGeneric
      ? renderSection(sections, 'delegation-generic', nativeDelegationValues)
      : platform === 'antigravity'
        ? renderSection(sections, 'delegation-antigravity', nativeDelegationValues)
        : renderSection(sections, 'delegation-native', nativeDelegationValues);
    const delegationBranches = hasExternal
      ? `${nativeDelegation}\n\n${renderSection(sections, 'delegation-external')}`
      : nativeDelegation;

    let skillTemplate = await readFile(path.join(sourceRoot, 'SKILL.md'), 'utf8');
    if (!supportsManagedCommands || !hasExternal) {
      skillTemplate = renderOfflineSkillFrontmatter(sections, skillTemplate, platform);
    } else if (platform === 'antigravity') {
      skillTemplate = replaceExact(
        skillTemplate,
        NATIVE_SKILL_DESCRIPTION,
        renderSection(sections, 'antigravity-description'),
        'description',
      );
    }
    const compatibility = renderSection(
      sections,
      !supportsManagedCommands ? 'compatibility-offline' : hasExternal ? 'compatibility-with-external' : 'compatibility-native-only',
      { COMPAT_HOST: isGeneric ? '支持子代理委派的通用 Agent 宿主' : 'AW 支持的宿主' },
    );
    const trustedSources = includeSelectionFile
      ? hasExternal
        ? isNativeOverride
          ? '当轮点名、候选池、原生精确白名单、外部已配置规则或 `inspect` 返回的真实模型 ID'
          : '当轮点名、候选池、已配置模型规则、宿主枚举或 `inspect` 返回的真实模型 ID'
        : isNativeOverride
          ? '当轮点名、候选池或原生精确白名单中的真实模型 ID'
          : '当轮点名、候选池、已配置模型规则或宿主原生工具枚举的真实模型 ID'
      : '当轮点名、上层候选池或宿主原生工具枚举的真实模型 ID';
    const partialEnumPrefix = includeSelectionFile ? '若模型来自已配置规则或候选池' : '若模型来自上层候选池或当轮点名';
    const agyResolveSource = isNativeOverride ? '原生精确白名单' : '原生目录';
    const trustedSourceRule = platform === 'antigravity'
      ? `**可信来源与通配解析底线**：只使用${trustedSources}，**严禁编造模型 ID**。原生带 \`*\` 的家族模式（如 \`gemini-4-carbon-*\`）不是可调用 ID，必须先从${agyResolveSource}解析为具体变体 ID 再传入，无匹配变体时停报缺口。${partialEnumPrefix}但宿主工具 schema 未枚举全，直接发起委派，仅在工具报错后再按对应回退处理。`
      : `**可信来源底线**：只使用${trustedSources}，**严禁编造模型 ID**，也不向执行器传入含 \`*\` 的通配模式。${partialEnumPrefix}但宿主工具 schema 未枚举全，直接发起委派，仅在工具报错后再按对应回退处理。`;

    skillTemplate = slot(skillTemplate, 'compatibility', compatibility);
    skillTemplate = slot(skillTemplate, 'executor-routing', executorRouting);
    skillTemplate = slot(skillTemplate, 'trusted-source-rule', trustedSourceRule);
    skillTemplate = slot(skillTemplate, 'delegation-branches', delegationBranches);

    const readmeBodyKey = !supportsManagedCommands
      ? 'readme-body-offline'
      : hasExternal
        ? 'readme-body-external'
        : 'readme-body-native';
    const readmeRefKey = !supportsManagedCommands
      ? (includeSelectionFile ? 'readme-references-offline-selection' : 'readme-references-offline-inline')
      : hasExternal
        ? 'readme-references-external'
        : includeSelectionFile
          ? 'readme-references-native-selection'
          : 'readme-references-native-inline';
    let readmeTemplate = await readFile(path.join(sourceRoot, 'README.md'), 'utf8');
    readmeTemplate = slot(readmeTemplate, 'readme-body', renderSection(sections, readmeBodyKey));
    readmeTemplate = slot(readmeTemplate, 'readme-references', renderSection(sections, readmeRefKey));

    const files = {
      'SKILL.md': { text: skillTemplate },
      'README.md': { text: readmeTemplate },
      'assets/task-instructions.md': { text: instructions },
      ...(platform === 'codex' ? await collectFiles(sourceRoot, `skills/${key}`, 'agents') : {}),
    };

    if (includeSelectionFile) {
      const poolScopeDetail = !hasExternal
        ? '`scope: strict` 池止于本池，全被 `useWhen` 排除或全不可用（且无池内兜底）即停报缺口；`scope: prefer` 仅对缺失席位落入下一层。'
        : isNativeOnlyExternal
          ? '纯原生 `scope: strict` 池止于本池，全被 `useWhen` 排除或全不可用即停报缺口；因禁外发或全局仅原生剥离外部项的 `strict` 池降级为 `prefer` 避免死锁；`scope: prefer` 仅对缺失席位落入宿主原生。'
          : '未因禁外发剥离外部项的 `scope: strict` 池止于本池，全被 `useWhen` 排除或全不可用（且无池内兜底）即停报缺口；因禁外发剥离外部项后降级为 `prefer` 避免死锁；`scope: prefer` 仅对缺失席位落入下一层。';
      const step1PoolRules = renderSection(sections, 'step1-pool-rules', {
        POOL_MODEL_LOCK_PHRASE: platform === 'antigravity' ? '锁定具体模型或家族通配' : '锁定具体模型',
        POOL_SCOPE_DETAIL: poolScopeDetail,
      });
      const isAgyHost = platform === 'antigravity';
      const hasNativeRules = cfg.nativeModels.length > 0;
      const familyWildcardRule = buildFamilyWildcardRule(platform, isNativeOverride, hasExternal, hasNativeRules);
      const step3EffortRules = renderSection(sections, 'step3-effort-rules', {
        STEP3_HEADING: isAgyHost ? '确定推理强度与原生家族变体解析' : '确定推理强度',
        LOCKED_VARIANT_OR_NONE_LABEL: isAgyHost
          ? (hasExternal ? '已锁原生固定变体 ID 或外部 `[efforts=none]` / 无独立强度' : '已锁固定变体 ID 或无独立强度')
          : (hasExternal ? '外部 `[efforts=none]` 或无独立强度' : '无独立强度'),
        LOCKED_VARIANT_OR_NONE_RULE: isAgyHost
          ? (hasExternal
              ? '当轮或候选池已锁定完整原生固定变体 ID（如 `gemini-4-carbon-high`），或外部 `[efforts=none]` / 无独立推理强度时，直接调用并省略独立强度参数 / `--reasoning-effort`。'
              : '当轮或候选池已锁定完整原生固定变体 ID（如 `gemini-4-carbon-high`）或无独立推理强度时，直接调用并省略独立强度参数。')
          : (hasExternal
              ? '外部 `[efforts=none]` 或宿主无独立推理强度时，直接调用并省略 `--reasoning-effort` / 独立强度参数。'
              : '模型无独立推理强度时，直接调用并省略独立强度参数。'),
        DEFAULT_POOL_PREMERGE_NOTE: defaultPool ? '（基座默认池的具体模型行已在渲染期预合并）' : '',
        ONLY_CUSTOM_SUBJECT: hasExternal ? '后端' : '模型',
        ADAPTIVE_EFFORT_RULE: hasExternal
          ? '外部直接读取 `inspect` 预计算的 `tier_efforts`（执行器头部共用值或模型行 `[tier_efforts=...]` 覆盖）；**若最终有效上下限与 `inspect` 行级 `[effort_bounds=...]`（未标即无界）不同，或为原生路径**，先按下方预算锚点在模型预算内完整支持列表确定原始档位基线，再向允许列表钳位（取允许列表中首个 `>= 基线` 的值，无则取允许列表顶档）'
          : '先按下方预算锚点在模型预算内完整支持列表确定原始档位基线，再向允许列表钳位（取允许列表中首个 `>= 基线` 的值，无则取允许列表顶档）',
        FAMILY_WILDCARD_BLOCK: familyWildcardRule ? `\n${familyWildcardRule}` : '',
      });

      const profileSuffix = hasModelProfiles ? '并结合下方全局模型画像' : '';
      const agyFamilyStep2Note = isAgyHost
        ? (isNativeOverride
            ? (hasNativeRules ? '下方原生精确白名单中同家族强度后缀变体视为同一模型（后缀集合即支持强度），本步先选定家族，留待 Step 3 确定具体后缀。' : '')
            : '原生 `swarm models` 中同家族强度后缀变体（如 `gemini-4-carbon-low/medium/high`）视为同一模型（后缀集合即支持强度），本步先选定家族，留待 Step 3 按上下限与预算确定具体后缀。')
        : '';
      const nativeCatalogStep = isNativeOverride
        ? hasNativeRules
          ? `原生处于白名单模式，自动选型仅限下方原生精确条目（含 \`*\` 的 \`disabled\` 规则仍强制生效），跳过 \`explicit-only\` 与 \`disabled\`，不借宿主实时枚举扩充自动目录。${agyFamilyStep2Note}`
          : '原生处于白名单模式且有效精确白名单为空，不借宿主实时枚举扩充自动目录；无当轮点名或可用精确模型时停报缺口。'
        : hasNativeRules
          ? `获取${nativeSourcesLabel(cfg)}后，自上而下按下方原生模型规则叠加准入策略；自动选型跳过 \`explicit-only\` 与 \`disabled\`。${agyFamilyStep2Note}`
          : `直接从${nativeSourcesLabel(cfg)}筛选可用原生模型。${agyFamilyStep2Note}`;
      const nativeCatalogFilterNote = isNativeOverride
        ? hasNativeRules
          ? `原生处于白名单模式，自动选型仅限下方原生精确条目（含 \`*\` 的 \`disabled\` 规则仍强制生效）${profileSuffix}，跳过 \`explicit-only\` 与 \`disabled\`，不借宿主实时枚举扩充自动目录。${agyFamilyStep2Note}`
          : '原生处于白名单模式且有效精确白名单为空，不借宿主实时枚举扩充自动目录。'
        : hasNativeRules
          ? platform === 'antigravity'
            ? `原生调用 \`swarm models\` 后，自上而下按下方原生渠道规则叠加准入策略${profileSuffix}，跳过 \`explicit-only\` 与 \`disabled\`。${agyFamilyStep2Note}`
            : `原生查看宿主枚举后，自上而下按下方原生渠道规则叠加准入策略${profileSuffix}，跳过 \`explicit-only\` 与 \`disabled\`。`
          : hasModelProfiles
            ? platform === 'antigravity'
              ? `原生选型调用 \`swarm models\` 并结合下方全局模型画像。${agyFamilyStep2Note}`
              : '原生选型查看宿主枚举并结合下方全局模型画像。'
            : agyFamilyStep2Note;
      const nativeMultiHint = isNativeOverride
        ? hasNativeRules
          ? '需要异构时仅在下方精确白名单内优先跨模型家族挑选；席位数与仅单家族回退由调用方决定'
          : '原生有效精确白名单为空，无可自动挑选的原生异构家族；席位数与回退由调用方决定'
        : platform === 'antigravity'
          ? renderSection(sections, 'routing-native-heterogeneity-antigravity', {
              ANTIGRAVITY_REDLINE_SKIP: redline.hasRedline ? '（跳过红线模型）' : '',
            })
          : renderSection(sections, 'routing-native-heterogeneity-default');
      const nativeOnlyMultiHint = isNativeOverride
        ? hasNativeRules
          ? '默认仅在下方原生精确白名单内优先跨模型家族；仅当用户当轮明确点名外部执行器时，才将其纳入跨家族组合。'
          : '原生有效精确白名单为空，默认无可用原生白名单模型参与异构；仅当用户当轮明确点名外部执行器时，才将其纳入跨家族组合。'
        : '默认在宿主原生内优先跨可用厂商家族；仅当用户当轮明确点名外部执行器时，才将其纳入跨家族组合。';
      const hasAnyExplicitOnly = cfg.catalogRows.some((row) => row.model.routingScope === 'explicit-only');
      const { explicitRequestGuard, poolModelGuard } = buildModelGuardRules({
        hasCatalogRows: cfg.catalogRows.length > 0,
        isNativeOnlyScope: !hasExternal,
        hasAnyOverride,
        hasAnyDisabled,
        hasAnyExplicitOnly,
      });

      let intentRouting;
      if (!hasExternal) {
        intentRouting = renderSection(sections, 'intent-routing-native', {
          PRECEDENCE_CHAIN: precedence,
          EXPLICIT_REQUEST_GUARD: explicitRequestGuard,
          POOL_MODEL_GUARD: poolModelGuard,
          STEP1_POOL_RULES: step1PoolRules,
          NATIVE_CATALOG_STEP: nativeCatalogStep,
          NATIVE_PROFILE_MATCH_HINT: hasModelProfiles
            ? '优先匹配下方全局模型画像标注了当前档位 `tiers` 的可用模型，未标注时结合目录描述与定位选型；调用方附带专长提示（如前端/视觉、后端逻辑）时，优先命中画像 `strengths` 或目录描述专长并避开 `avoid` / 明确不擅长项。'
            : '按目标档位与目录描述/定位选型；调用方附带专长提示（如前端/视觉、后端逻辑）时，按目录描述优先匹配并避开明确不擅长项。',
          NATIVE_MULTI_HINT: nativeMultiHint,
          STEP3_EFFORT_RULES: step3EffortRules,
        });
      } else if (routingMode === 'auto') {
        intentRouting = renderSection(sections, 'intent-routing-external-auto', {
          PRECEDENCE_CHAIN: precedence,
          EXPLICIT_REQUEST_GUARD: explicitRequestGuard,
          POOL_MODEL_GUARD: poolModelGuard,
          STEP1_POOL_RULES: step1PoolRules,
          NATIVE_CATALOG_FILTER_BULLET: nativeCatalogFilterNote ? `\n- **原生目录叠加**：${nativeCatalogFilterNote}` : '',
          STEP3_EFFORT_RULES: step3EffortRules,
        });
      } else {
        intentRouting = renderSection(sections, 'intent-routing-external-native-only', {
          PRECEDENCE_CHAIN: precedence,
          EXPLICIT_REQUEST_GUARD: explicitRequestGuard,
          POOL_MODEL_GUARD: poolModelGuard,
          STEP1_POOL_RULES: step1PoolRules,
          NATIVE_CATALOG_FILTER_NOTE: nativeCatalogFilterNote,
          NATIVE_ONLY_MULTI_HINT: nativeOnlyMultiHint,
          STEP3_EFFORT_RULES: step3EffortRules,
        });
      }

      const routingModeLine = !hasExternal
        ? ''
        : autoExternal
          ? '- **外部执行器策略**：允许自动使用外部执行器\n'
          : '- **外部执行器策略**：全局仅原生（外部仅当轮点名且允许外发时可用）\n';

      let routingPolicy = renderSection(sections, 'routing-policy-summary', {
        ROUTING_MODE_LINE: routingModeLine,
        BUDGET_PROFILE: BUDGET_LABELS[budgetProfile],
      });
      if (defaultPool) {
        const scopeNote = defaultPool.scope === 'strict'
          ? '`scope: strict`（仅限池内）：'
          : `\`scope: prefer\`（优先池内，缺口回落${autoExternal ? '自动范围' : '宿主原生'}）：`;
        routingPolicy += `\n\n${renderSection(sections, 'default-pool-section', {
          POOL_HEADING: isNativeOnlyExternal ? '有效原生默认候选池' : '默认候选池',
          POOL_SCOPE_NOTE: scopeNote,
          POOL_TABLE: renderCandidateTable(defaultPool.candidates, {
            inheritedEffortRows: defaultPool.inheritedEffortRows,
          }),
        })}`;
      }
      if (modelProfilesBlock) {
        routingPolicy += modelProfilesBlock;
      }

      const formatExecDesc = (baseDesc, policy, acpInspectMode, adapter) => {
        const text = escapeTableText(baseDesc ?? '');
        const tags = [];
        if (policy === 'override') tags.push('仅限静态白名单');
        if (adapter === 'acp' && acpInspectMode === 'static') tags.push('ACP 静态模式');
        if (!tags.length) return text || '—';
        const tagText = tags.join('，');
        return text ? `${text}（${tagText}）` : tagText;
      };

      const execTableLines = hasExternal && autoExternal
        ? [
            '### 可用执行器',
            '',
            '| key | adapter | routingScope | 说明 |',
            '| --- | --- | --- | --- |',
            `| \`native\` | 宿主原生 | \`auto\` | ${formatExecDesc(`当前宿主原生子代理执行器（${platform}）`, nativeConfig?.modelsPolicy)} |`,
            ...commands.map((c) => `| ${formatCodeValue(c.key)} | ${formatCodeValue(c.adapter)} | ${formatCodeValue(c.routingScope ?? 'auto')} | ${formatExecDesc(c.description, c.modelsPolicy, c.acpInspectMode, c.adapter)} |`),
          ]
        : hasExternal
          ? [
              '### 可用执行器（外部仅当轮点名且允许外发时可用）',
              '',
              '| key | adapter | 说明 |',
              '| --- | --- | --- |',
              `| \`native\` | 宿主原生 | ${formatExecDesc(`当前宿主原生子代理执行器（${platform}）`, nativeConfig?.modelsPolicy)} |`,
              ...commands.map((c) => `| ${formatCodeValue(c.key)} | ${formatCodeValue(c.adapter)} | ${formatExecDesc(c.description, c.modelsPolicy, c.acpInspectMode, c.adapter)} |`),
            ]
          : [];

      if (cfg.catalogRows.length > 0) {
        const preparedRows = cfg.catalogRows.map(({ executor, model, modelIndex, channelConfig, effectiveDefaultId }) => {
          const isExact = !isWildcardPattern(model.id);
          const resolved = isExact ? resolveChannelModelPolicy(model.id, channelConfig) : undefined;
          const efforts = isExact ? resolved.efforts : model.efforts;
          const rawDefaultEffort = isExact
            ? supportedDefaultEffort(resolved.defaultEffort, efforts)
            : model.defaultEffort;
          const reasonParts = [];
          const cleanedReason = typeof model.reason === 'string' ? escapeTableText(model.reason) : '';
          if (cleanedReason) reasonParts.push(cleanedReason);
          if (isExact && effectiveDefaultId !== undefined && model.id.toLowerCase() === effectiveDefaultId) {
            reasonParts.push('默认');
          }
          return {
            executor,
            model,
            channelConfig,
            efforts,
            scopeCell: isExact ? formatCodeValue(resolved.routingScope) : formatChannelRuleScope(model, modelIndex, channelConfig),
            defaultEffort: rawDefaultEffort?.trim() ? formatCodeValue(rawDefaultEffort) : '—',
            reason: reasonParts.join(' · '),
          };
        });
        const hasChannelWildcardInheritance = preparedRows.some(({ scopeCell }) => scopeCell === '继承') || (() => {
          const byExecutor = new Map();
          for (const row of preparedRows) {
            if (row.channelConfig?.modelsPolicy === 'override' || !isWildcardPattern(row.model.id)) continue;
            const list = byExecutor.get(row.executor) ?? [];
            list.push(row.model.id);
            byExecutor.set(row.executor, list);
          }
          for (const patterns of byExecutor.values()) {
            for (let i = 0; i < patterns.length; i += 1) {
              for (let j = i + 1; j < patterns.length; j += 1) {
                if (patternsOverlap(patterns[i], patterns[j])) return true;
              }
            }
          }
          return false;
        })();
        const showExecutorCol = hasExternal;
        const showEffortsCol = preparedRows.some(({ efforts }) => Array.isArray(efforts));
        const showDefaultEffortCol = preparedRows.some(({ defaultEffort }) => defaultEffort !== '—');
        const showReasonCol = preparedRows.some(({ reason }) => Boolean(reason));

        const cols = [];
        if (showExecutorCol) cols.push('executor');
        cols.push('id / pattern', 'routingScope');
        if (showEffortsCol) cols.push('efforts');
        if (showDefaultEffortCol) cols.push('defaultEffort');
        if (showReasonCol) cols.push('reason');

        if (execTableLines.length) execTableLines.push('');
        execTableLines.push('### 渠道模型规则', '');
        const channelOrderPrefix = hasExternal
          ? '各执行器规则已按具体度降序排好且精确条目已预合并'
          : '规则已按具体度降序排好且精确条目已预合并';
        const channelOrderNote = hasChannelWildcardInheritance
          ? `${channelOrderPrefix}，各字段自上而下取首个非空（非“继承”）命中行`
          : `${channelOrderPrefix}，自上而下取首个命中行`;
        const overrideDisabledNote = hasAnyOverride ? '；白名单模式仅精确条目与通配 `disabled` 生效（忽略其余通配及通配能力字段）' : '';
        const effortsNote = showEffortsCol
          ? (hasExternal
              ? '；`efforts` 标为无独立强度对应 `[efforts=none]`，仅 `override` 白名单、`acp` 静态模式或无独立强度算权威能力事实，其余非空静态 `efforts` 仅作离线兜底'
              : '；`efforts` 标为无独立强度表示不支持独立推理强度，非白名单模式下非空静态 `efforts` 仅作宿主未枚举时的兜底')
          : '';
        execTableLines.push(`（${channelOrderNote}${overrideDisabledNote}${effortsNote}。）`, '');
        execTableLines.push(
          `| ${cols.join(' | ')} |`,
          `| ${cols.map(() => '---').join(' | ')} |`,
          ...preparedRows.map(({ executor, model, efforts, scopeCell, defaultEffort, reason }) => {
            const cells = [];
            if (showExecutorCol) cells.push(executor === 'native' ? '`native`' : formatCodeValue(executor));
            cells.push(formatCodeValue(model.id), scopeCell);
            if (showEffortsCol) cells.push(formatSetCell(efforts));
            if (showDefaultEffortCol) cells.push(defaultEffort);
            if (showReasonCol) cells.push(reason || '—');
            return `| ${cells.join(' | ')} |`;
          }),
        );
      }

      const selectionRef = 'references/executor-selection.md';
      let selectionTemplate = await readFile(path.join(sourceRoot, selectionRef), 'utf8');
      selectionTemplate = slot(selectionTemplate, 'selection-title', hasExternal ? '选型与自省' : '执行器选型');
      selectionTemplate = slot(
        selectionTemplate,
        'selection-intro',
        renderSection(sections, hasExternal ? 'selection-intro-external' : 'selection-intro-native'),
      );
      selectionTemplate = slot(selectionTemplate, 'intent-routing', intentRouting);
      selectionTemplate = slot(selectionTemplate, 'routing-policy', routingPolicy);
      selectionTemplate = slot(selectionTemplate, 'available-executors', execTableLines.join('\n'));
      files[selectionRef] = { text: selectionTemplate };
    }

    if (hasExternal) {
      files['references/external-execution.md'] = {
        source: { kind: 'bundle', path: `skills/${key}/references/external-execution.md` },
      };
      files['references/communication.md'] = {
        source: { kind: 'bundle', path: `skills/${key}/references/communication.md` },
      };
    }

    plan.components.push({
      id,
      kind: 'skill',
      name: key,
      content: { files },
    });
  }

  return plan;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  renderArtifactPlan(await readArtifactRenderContext())
    .then((plan) => {
      process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
