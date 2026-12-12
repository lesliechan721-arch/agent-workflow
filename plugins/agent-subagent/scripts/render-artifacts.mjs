import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  escapeTableText,
  formatCodeValue,
  formatSetCell,
  renderCandidateTable,
} from './lib/candidate-pool-render.mjs';
import {
  findRedlineExceptions,
  isWildcardPattern,
  resolveModelPolicy,
} from '../commands/scripts/introspection/model-policy.mjs';

export const SKILL_CONFIG_KEYS = {
  'spawn-subagent': [
    'routingMode',
    'budgetProfile',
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
  economy: '`economy` — 省费优先：`fast`→低、`standard`→低、`strong`→中、`frontier`→高（不自动开 `ultra`）',
  balanced: '`balanced` — 均衡：`fast`→低、`standard`→中、`strong`→高、`frontier`→高/顶（不自动开 `ultra`）',
  quality: '`quality` — 质量优先：`fast`→低（保持轻快）、`standard`→中/高、`strong`→高/次顶、`frontier`→顶（允许 `ultra`）',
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
    return (Array.isArray(model.tiers) && model.tiers.length > 0)
      || Array.isArray(model.efforts)
      || Boolean(model.defaultEffort)
      || model.default === true;
  });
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
        const policy = resolveModelPolicy(model.id, nativeConfig);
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
    const reason = rule.description?.trim() ? ` — ${escapeTableText(rule.description)}` : '';
    if (exceptions.length > 0) hasExceptions = true;
    const exceptionText = exceptions.length > 0
      ? `；例外：${exceptions.map((e) => `${formatCodeValue(e.id)}（\`${e.routingScope}\`）`).join('、')} 按具体度覆写`
      : '';
    const suffix = scope === 'disabled'
      ? `\`disabled\`${reason || '，禁止调用'}${exceptionText}`
      : `\`explicit-only\`${reason}，仅当轮点名或池内显式锁具体 ID 时放行${exceptionText}`;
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

function resolveDefaultPool(pool, commands, autoExternal) {
  if (!pool) return undefined;
  const externalKeys = new Set(commands.map(({ key }) => key));
  const candidates = pool.candidates.filter(
    ({ executor = 'native' }) => executor === 'native' || (autoExternal && externalKeys.has(executor)),
  );
  if (!candidates.length) return undefined;
  const hasNativeOverride = candidates.some(
    ({ model, tiers, efforts, useWhen }) =>
      model !== undefined
      || (Array.isArray(tiers) && tiers.length > 0)
      || (Array.isArray(efforts) && efforts.length > 0)
      || Boolean(useWhen?.trim()),
  );
  if (!autoExternal && !hasNativeOverride) return undefined;
  const scope = !autoExternal && candidates.length < pool.candidates.length ? 'prefer' : pool.scope;
  return { scope, candidates };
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
  const commands = supportsManagedCommands ? values.subagentCommands : [];
  const hasExternal = commands.length > 0;
  const autoExternal = hasExternal && routingMode === 'auto';
  const defaultPool = resolveDefaultPool(values.defaultPool, commands, autoExternal);
  const nativeConfig = values.native;
  const nativeModels = nativeConfig?.models ?? [];
  const catalogRows = nativeModels.map((model) => ({ executor: 'native', model }));
  if (hasExternal) {
    for (const command of commands) {
      for (const model of command.models ?? []) {
        catalogRows.push({ executor: command.key, model });
      }
    }
  }
  const hasNativeDetails = hasNativeRoutingDetails(nativeConfig);
  const includeSelectionFile = hasExternal || Boolean(defaultPool) || hasNativeDetails;
  return {
    platform,
    isGeneric,
    supportsManagedCommands,
    routingMode,
    budgetProfile,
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
    return '下方原生精确白名单';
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

function buildFamilyWildcardRule(platform, isNativeOverride, hasExternal) {
  if (platform !== 'antigravity') return '';
  const externalNote = hasExternal
    ? '外部执行器（含 `acp` 的 `agy` 预设）均通过 `inspect` 返回独立模型 ID 与 `--reasoning-effort`，不按变体后缀拼接。'
    : '';
  if (isNativeOverride) {
    return `- **Antigravity 原生家族通配解析**（仅适用 \`native\`）：命中带 \`*\` 的变体家族模式（如 \`gemini-4-carbon-*\`）时，确定目标强度后，仅从下方原生精确白名单匹配完整变体 ID（不借宿主实时枚举扩充）；无匹配变体时停报缺口。${externalNote}`;
  }
  return `- **Antigravity 原生家族通配解析**（仅适用 \`native\`）：命中带 \`*\` 的变体家族模式（如 \`gemini-4-carbon-*\`）时，确定目标强度后，从 \`swarm models\` 目录取完整变体 ID（如 \`gemini-4-carbon-high\`）传入且不传额外推理强度参数；无匹配变体时停报缺口。${externalNote}`;
}

function formatExternalSummaryItem(cmd, showScope) {
  const tags = [];
  if (cmd.adapter && cmd.adapter !== cmd.key) tags.push(formatCodeValue(cmd.adapter));
  if (showScope && cmd.routingScope === 'explicit-only') tags.push('`explicit-only`');
  return tags.length ? `${formatCodeValue(cmd.key)}（${tags.join('，')}）` : formatCodeValue(cmd.key);
}

function buildModelGuardRule({ hasCatalogRows, isNativeOnlyScope, hasAnyOverride, hasAnyDisabled, hasAnyExplicitOnly }) {
  if (!hasCatalogRows) {
    return isNativeOnlyScope ? '不可用时停报缺口。' : '环境不可用时停报缺口。';
  }
  const tableRef = isNativeOnlyScope ? '按下方原生模型规则' : '按下方对应执行器的模型规则';
  const specificityNote = hasAnyOverride ? '（具体度覆盖；白名单模式仍严守 `disabled`）' : '（具体度覆盖）';
  const failClause = hasAnyDisabled
    ? (isNativeOnlyScope ? '命中 `disabled` 或不可用时停报缺口' : '命中 `disabled` 或环境不可用时停报缺口')
    : (isNativeOnlyScope ? '不可用时停报缺口' : '环境不可用时停报缺口');
  const explicitClause = hasAnyExplicitOnly ? '，命中 `explicit-only` 放行' : '';
  return `${tableRef}${specificityNote}判定策略，${failClause}${explicitClause}。`;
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
    const summary = hasExternal
      ? isNativeOnlyExternal
        ? `当前执行器：\`native\`（全局仅原生，默认剥离池内外部项）；仅任务允许外发且当轮明确点名时放行已注册外部执行器：${commands.map((c) => formatExternalSummaryItem(c, false)).join('、')}。`
        : `当前执行器：\`native\`（${hostScopeLabel}）；允许自动选用已启用外部执行器：${commands.map((c) => formatExternalSummaryItem(c, true)).join('、')}。`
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

    const poolScopeClause = !supportsManagedCommands
      ? '`scope: strict` 池绝不向外溢出；`scope: prefer` 仅对缺失席位下探'
      : isNativeOnlyExternal
        ? '纯原生 `scope: strict` 池止于本池，因禁外发或全局仅原生剥离外部项的 `strict` 池降级 `prefer` 防死锁；`scope: prefer` 仅缺口下探'
        : '`scope: strict` 池止于本池，因禁外发剥离外部项时降级 `prefer` 防死锁；`scope: prefer` 仅对缺失席位下探';

    const tierQuickTable = renderSection(sections, 'tier-quick-table');
    const redline = renderNativeRedlineBlock(nativeConfig);
    const hasAnyDisabled = redline.hasDisabled
      || commands.some((c) => (c.models ?? []).some((m) => m.routingScope === 'disabled'));
    const strictPoolLabel = isNativeOnlyExternal ? '生效的纯原生 `scope: strict` 池' : '生效的 `scope: strict` 池';

    let executorRouting;
    if (!includeSelectionFile) {
      const redlineFilterHint = redline.hasRedline
        ? `，自动选型先按上方原生模型红线${redline.hasExceptions ? '（含具体度覆写例外）' : ''}跳过 \`explicit-only\` 与 \`disabled\``
        : '';
      const inlineLockedEffortLine = platform === 'antigravity'
        ? '- **锁死 1 项 / 固定变体 / 无独立强度**：仅 1 项直接采用（用于解析原生家族变体 ID 或直接调用）；原生变体 ID 已含固定强度后缀（如 `gemini-4-carbon-high`）或无独立推理强度时省略独立强度参数。'
        : '- **锁死 1 项 / 无独立强度**：仅 1 项直接采用；无独立推理强度的模型省略独立强度参数。';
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
        INLINE_LOCKED_EFFORT_LINE: inlineLockedEffortLine,
        INLINE_STRICT_STOP_CLAUSE: !supportsManagedCommands
          ? '`scope: strict` 池全排空或全不可用即停报缺口。'
          : '未因禁外发剥离外部项的 `scope: strict` 池全排空或全不可用即停报缺口。',
        NATIVE_HETEROGENEITY_HINT: renderSection(
          sections,
          platform === 'antigravity' ? 'routing-native-heterogeneity-antigravity' : 'routing-native-heterogeneity-default',
        ),
      });
    } else {
      const needs = [];
      if (defaultPool) needs.push('核对基座默认池');
      if (hasAnyOverride) needs.push('核对模型白名单与规则');
      else if (cfg.catalogRows.length) needs.push('核对模型规则与画像');
      needs.push('按 `tiers`/`useWhen`/专长选席', '自适应多选或省略 `efforts`');
      if (platform === 'antigravity') needs.push('解析原生含 `*` 的家族通配');
      if (hasExternal) needs.push('异构多席或运行外部 `inspect`');
      else needs.push('多席异构或按 4 档选原生模型');

      const nativeEffortLocked = platform === 'antigravity'
        ? '单一 `efforts` 或变体 ID 已含强度'
        : '单一 `efforts` 或无独立强度';

      executorRouting = renderSection(sections, 'routing-selection', {
        SUMMARY: summary,
        NATIVE_REDLINE_BLOCK: redline.block,
        PRECEDENCE_CHAIN: precedence,
        POOL_SCOPE_CLAUSE: poolScopeClause,
        TIER_QUICK_TABLE: tierQuickTable,
        STRICT_POOL_LABEL: strictPoolLabel,
        REDLINE_GUARD_SUFFIX: redline.hasRedline ? '或原生模型红线' : '',
        LOCKED_FAST_PATH: isNativeOnlyExternal
          ? `全部席位已锁具体非通配 \`native\` 模型 + 确定强度（${nativeEffortLocked}），或当轮明确点名具体外部 \`key\` + \`model\` + 显式单一强度，且无需筛选、异构或自省`
          : hasExternal
            ? `全部席位已锁具体非通配 \`executor\` + \`model\` + 确定强度（原生：${nativeEffortLocked}；外部：显式单一 \`efforts\` 或本会话已确认无独立强度，省略 \`efforts\` 不走快路径），且无需筛选、异构或自省`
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
    if (!supportsManagedCommands) {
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
        ? '当轮点名、候选池、已配置模型规则、宿主枚举或 `inspect` 返回的真实模型 ID'
        : isNativeOverride
          ? '当轮点名、候选池或原生精确白名单中的真实模型 ID'
          : '当轮点名、候选池、已配置模型规则或宿主原生工具枚举的真实模型 ID'
      : '当轮点名、上层候选池或宿主原生工具枚举的真实模型 ID';
    const partialEnumPrefix = includeSelectionFile ? '若模型来自已配置规则或候选池' : '若模型来自上层候选池或当轮点名';
    const trustedSourceRule = platform === 'antigravity'
      ? `**可信来源与通配解析底线**：只使用${trustedSources}，**严禁编造模型 ID**。原生带 \`*\` 的家族模式（如 \`gemini-4-carbon-*\`）不是可调用 ID，必须先从原生目录解析为具体变体 ID 再传入，无匹配变体时停报缺口。${partialEnumPrefix}但宿主工具 schema 未枚举全，直接发起委派，仅在工具报错后再按对应回退处理。`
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
      ...(isGeneric ? {} : await collectFiles(sourceRoot, `skills/${key}`, 'agents')),
    };

    if (includeSelectionFile) {
      const poolScopeDetail = !supportsManagedCommands
        ? '`scope: strict` 池止于本池，全过滤或全不可用（且无池内兜底）即停报缺口；`scope: prefer` 仅对缺失席位落入下一层。'
        : isNativeOnlyExternal
          ? '纯原生 `scope: strict` 池止于本池，全过滤或全不可用即停报缺口；因禁外发或全局仅原生剥离外部项的 `strict` 池降级为 `prefer` 避免死锁；`scope: prefer` 仅对缺失席位落入宿主原生。'
          : '未因禁外发剥离外部项的 `scope: strict` 池止于本池，全过滤或全不可用（且无池内兜底）即停报缺口；因禁外发剥离外部项后降级为 `prefer` 避免死锁；`scope: prefer` 仅对缺失席位落入下一层。';
      const step1PoolRules = renderSection(sections, 'step1-pool-rules', { POOL_SCOPE_DETAIL: poolScopeDetail });
      const isAgyHost = platform === 'antigravity';
      const familyWildcardRule = buildFamilyWildcardRule(platform, isNativeOverride, hasExternal);
      const step3EffortRules = renderSection(sections, 'step3-effort-rules', {
        STEP3_HEADING: isAgyHost ? '按 `efforts` 形态定强度与原生家族变体解析' : '按 `efforts` 形态定强度',
        SINGLE_OR_NONE_EFFORT_LABEL: isAgyHost
          ? (hasExternal ? '**锁死 1 项**、原生固定变体 ID 或外部 `[efforts=none]`' : '**锁死 1 项**、固定变体 ID 或无独立强度模型')
          : (hasExternal ? '**锁死 1 项**或 `[efforts=none]` / 无独立强度' : '**锁死 1 项**或无独立强度模型'),
        SINGLE_OR_NONE_EFFORT_RULE: isAgyHost
          ? (hasExternal
              ? '仅 1 项直接采用（0 判断）；原生变体 ID 已含固定强度后缀（如 `gemini-4-carbon-high`）或外部 `[efforts=none]` 直接调用并省略独立强度参数 / `--reasoning-effort`。'
              : '仅 1 项直接采用（0 判断）；模型 ID 已含固定强度后缀（如 `gemini-4-carbon-high`）或无独立推理强度直接调用并省略独立强度参数。')
          : (hasExternal
              ? '仅 1 项直接采用（0 判断）；外部 `[efforts=none]` 或宿主无独立推理强度时直接调用并省略 `--reasoning-effort` / 独立强度参数。'
              : '仅 1 项直接采用（0 判断）；无独立推理强度时直接调用并省略独立强度参数。'),
        ADAPTIVE_EFFORT_RULE: hasExternal
          ? '外部直接读取 `inspect` 预计算的 `tier_efforts`（执行器头部共用值或模型行 `[tier_efforts=...]` 覆盖）；原生按下方预算锚点在宿主支持强度中选定'
          : '按下方预算锚点在宿主支持强度中选定',
        FAMILY_WILDCARD_BLOCK: familyWildcardRule ? `\n\n${familyWildcardRule}` : '',
      });

      const hasNativeRules = cfg.nativeModels.length > 0;
      const nativeCatalogStep = isNativeOverride
        ? '原生处于白名单模式，自动选型仅限下方原生精确条目（含 `*` 的 `disabled` 规则仍强制生效），跳过 `explicit-only` 与 `disabled`，不借宿主实时枚举扩充自动目录。'
        : hasNativeRules
          ? `获取${nativeSourcesLabel(cfg)}后，按具体度（\`精确 ID > 更具体通配 > 宽通配 > 靠前优先\`）叠加下方原生模型规则；自动选型跳过 \`explicit-only\` 与 \`disabled\`。`
          : `直接从${nativeSourcesLabel(cfg)}筛选可用原生模型。`;
      const nativeCatalogFilterNote = isNativeOverride
        ? '原生处于白名单模式，自动选型仅限下方原生精确条目（含 `*` 的 `disabled` 规则仍强制生效），跳过 `explicit-only` 与 `disabled`，不借宿主实时枚举扩充自动目录。'
        : hasNativeRules
          ? platform === 'antigravity'
            ? '原生调用 `swarm models` 后，先按下方原生模型规则叠加策略与画像，跳过 `explicit-only` 与 `disabled`。'
            : '原生查看宿主枚举后，先按下方原生模型规则叠加策略与画像，跳过 `explicit-only` 与 `disabled`。'
          : '';
      const nativeMultiHint = isNativeOverride
        ? '需要异构时仅在下方精确白名单内优先跨模型家族挑选；席位数与仅单家族回退由调用方决定'
        : renderSection(
            sections,
            platform === 'antigravity' ? 'routing-native-heterogeneity-antigravity' : 'routing-native-heterogeneity-default',
          );
      const nativeOnlyMultiHint = isNativeOverride
        ? '默认仅在下方原生精确白名单内优先跨模型家族；仅当用户当轮明确点名外部执行器时，才将其纳入跨家族组合。'
        : '默认在宿主原生内优先跨可用厂商家族；仅当用户当轮明确点名外部执行器时，才将其纳入跨家族组合。';
      const hasAnyExplicitOnly = cfg.catalogRows.some((row) => row.routingScope === 'explicit-only');
      const modelGuardRule = buildModelGuardRule({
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
          MODEL_GUARD_RULE: modelGuardRule,
          STEP1_POOL_RULES: step1PoolRules,
          NATIVE_CATALOG_STEP: nativeCatalogStep,
          NATIVE_MULTI_HINT: nativeMultiHint,
          STEP3_EFFORT_RULES: step3EffortRules,
        });
      } else if (routingMode === 'auto') {
        intentRouting = renderSection(sections, 'intent-routing-external-auto', {
          PRECEDENCE_CHAIN: precedence,
          MODEL_GUARD_RULE: modelGuardRule,
          STEP1_POOL_RULES: step1PoolRules,
          NATIVE_CATALOG_FILTER_NOTE: nativeCatalogFilterNote,
          STEP3_EFFORT_RULES: step3EffortRules,
        });
      } else {
        intentRouting = renderSection(sections, 'intent-routing-external-native-only', {
          PRECEDENCE_CHAIN: precedence,
          MODEL_GUARD_RULE: modelGuardRule,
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
          POOL_TABLE: renderCandidateTable(defaultPool.candidates),
        })}`;
      }

      const formatExecDesc = (baseDesc, policy) => {
        const text = escapeTableText(baseDesc ?? '');
        if (policy === 'override') return text ? `${text}（仅限静态白名单）` : '仅限静态白名单';
        return text || '—';
      };

      const execTableLines = hasExternal && autoExternal
        ? [
            '### 可用执行器',
            '',
            '| key | adapter | routingScope | 说明 |',
            '| --- | --- | --- | --- |',
            `| \`native\` | 宿主原生 | \`auto\` | ${formatExecDesc(`当前宿主原生子代理执行器（${platform}）`, nativeConfig?.modelsPolicy)} |`,
            ...commands.map((c) => `| ${formatCodeValue(c.key)} | ${formatCodeValue(c.adapter)} | ${formatCodeValue(c.routingScope ?? 'auto')} | ${formatExecDesc(c.description, c.modelsPolicy)} |`),
          ]
        : hasExternal
          ? [
              '### 可用执行器（外部仅当轮点名且允许外发时可用）',
              '',
              '| key | adapter | 说明 |',
              '| --- | --- | --- |',
              `| \`native\` | 宿主原生 | ${formatExecDesc(`当前宿主原生子代理执行器（${platform}）`, nativeConfig?.modelsPolicy)} |`,
              ...commands.map((c) => `| ${formatCodeValue(c.key)} | ${formatCodeValue(c.adapter)} | ${formatExecDesc(c.description, c.modelsPolicy)} |`),
            ]
          : [];

      if (cfg.catalogRows.length > 0) {
        const preparedRows = cfg.catalogRows.map(({ executor, model }) => {
          const noteParts = [];
          if (model.description?.trim()) noteParts.push(escapeTableText(model.description));
          if (model.defaultEffort?.trim()) noteParts.push(`默认强度: ${formatCodeValue(model.defaultEffort)}`);
          if (model.default) noteParts.push('默认');
          return { executor, model, scope: model.routingScope ?? 'auto', note: noteParts.join(' · ') };
        });
        const showExecutorCol = hasExternal;
        const showTiersCol = preparedRows.some(({ model }) => Array.isArray(model.tiers) && model.tiers.length > 0);
        const showEffortsCol = preparedRows.some(({ model }) => Array.isArray(model.efforts));
        const showNoteCol = preparedRows.some(({ note }) => Boolean(note));

        const cols = [];
        if (showExecutorCol) cols.push('executor');
        cols.push('id / pattern', 'routingScope');
        if (showTiersCol) cols.push('tiers');
        if (showEffortsCol) cols.push('efforts');
        if (showNoteCol) cols.push('说明');

        if (execTableLines.length) execTableLines.push('');
        execTableLines.push(
          '### 模型规则与画像',
          '',
          `| ${cols.join(' | ')} |`,
          `| ${cols.map(() => '---').join(' | ')} |`,
          ...preparedRows.map(({ executor, model, scope, note }) => {
            const cells = [];
            if (showExecutorCol) cells.push(executor === 'native' ? '`native`' : formatCodeValue(executor));
            cells.push(formatCodeValue(model.id), `\`${scope}\``);
            if (showTiersCol) cells.push(formatSetCell(model.tiers));
            if (showEffortsCol) cells.push(formatSetCell(model.efforts));
            if (showNoteCol) cells.push(note || '—');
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
