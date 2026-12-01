import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const SKILL_CONFIG_KEYS = {
  'spawn-subagent': [
    'routingMode',
    'budgetProfile',
    'defaultPool',
    'nativeModels',
    'subagentCommands',
  ],
};
export const CONFIG_KEYS = SKILL_CONFIG_KEYS['spawn-subagent'];

const PLATFORMS = [
  'codex',
  'claude',
  'antigravity',
  'cursor',
  'opencode',
  'pi',
  'copilot',
  'grok',
  'generic',
];
const NATIVE_SKILL_DESCRIPTION =
  'description: 需要实际委派、沟通、等待或续接子代理时使用，包括其它技能要求委派，或需按任务复杂度、长上下文、指定模型/厂商、多席位并行或异构对比选择原生或外部执行器并准备隔离上下文的情况。已有完整调度与生命周期约定、仅讨论是否委派，或自身只需完成已分配任务时不使用。';
const NATIVE_SHORT_DESCRIPTION =
  '  short-description: 按任务需求与可用目录选定 1..N 个执行方案、组织隔离上下文并管理子代理生命周期';

const BUDGET_LABELS = {
  economy: '`economy` — 省费优先：优先轻量低成本模型与低/中强度，仅明确复杂任务升配',
  balanced: '`balanced` — 均衡：按复杂度匹配足够档位，常规不自动开 `max`/`ultra`',
  quality: '`quality` — 质量优先：优先强推理主力模型与较高强度，简单扫描仍避免浪费',
};

const SKILL_SECTION_NAMES = [
  'compatibility-generic',
  'compatibility-native-only',
  'compatibility-with-external',
  'generic-description',
  'generic-short-description',
  'pool-quick-rule',
  'pool-buckets-detail',
  'native-bias-rule',
  'routing-generic-inline',
  'routing-generic-selection',
  'routing-native-inline',
  'routing-native-heterogeneity-antigravity',
  'routing-native-heterogeneity-default',
  'routing-native-stop-default',
  'routing-native-stop-antigravity',
  'routing-native-selection',
  'routing-external-full',
  'locked-fast-path-auto',
  'locked-fast-path-native-only',
  'native-fast-path-auto-clean',
  'native-fast-path-auto-custom',
  'native-fast-path-native-only-clean',
  'native-fast-path-native-only-custom',
  'delegation-generic',
  'delegation-antigravity',
  'delegation-native',
  'delegation-external',
  'selection-intro-native',
  'selection-intro-external',
  'native-multi-model-hint-swarm',
  'native-multi-model-hint-generic',
  'intent-routing-native',
  'intent-routing-external-auto',
  'intent-routing-external-native-only',
  'native-probe-inline-swarm',
  'native-probe-inline-host',
  'routing-policy-summary-auto',
  'routing-policy-summary-native-only',
  'routing-policy-summary-native',
  'default-pool-section',
  'readme-references-generic-inline',
  'readme-references-generic-selection',
  'readme-references-native-inline',
  'readme-references-native-selection',
  'readme-references-external',
];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function display(value) {
  return `\`${JSON.stringify(value)
    .replaceAll('|', '\\u007c')
    .replaceAll('`', '\\u0060')
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')}\``;
}

function escapeTableText(value) {
  return String(value)
    .trim()
    .replace(/\r\n?|\n/gu, ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\\', '&#92;')
    .replaceAll('|', '&#124;');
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

function resolveConfigValues(context) {
  const values = context?.config?.values;
  if (!isRecord(values)) throw new Error('Resolved config.values is required.');
  if (!Array.isArray(values.subagentCommands)) {
    throw new Error('Missing resolved config value: subagentCommands');
  }
  const isGeneric = context.platform === 'generic';
  const routingMode = values.routingMode ?? 'auto';
  const budgetProfile = values.budgetProfile ?? 'balanced';
  if (!['auto', 'native-only'].includes(routingMode) || !Object.hasOwn(BUDGET_LABELS, budgetProfile)) {
    throw new Error('Invalid resolved routingMode or budgetProfile.');
  }
  const commands = isGeneric ? [] : values.subagentCommands;
  const hasExternal = commands.length > 0;
  const autoExternal = hasExternal && routingMode === 'auto';
  const defaultPool = resolveDefaultPool(values.defaultPool, commands, autoExternal);
  // Every configured nativeModels entry is rendered statically because runtime
  // inspect no longer probes the host.
  const configuredNative = values.nativeModels ?? [];
  const annotatedModels = configuredNative.map((model) => ({ executor: 'native', model }));
  if (autoExternal) {
    for (const command of commands) {
      for (const model of (command.models ?? []).filter(hasDescription)) {
        annotatedModels.push({ executor: command.key, model });
      }
    }
  }
  const hasCustomPolicy = !!defaultPool || configuredNative.length > 0;
  return {
    isGeneric, routingMode, budgetProfile, commands, hasExternal, autoExternal,
    defaultPool, annotatedModels, hasAnnotatedNative: configuredNative.length > 0, hasCustomPolicy,
    includeSelectionFile: hasExternal || hasCustomPolicy,
  };
}

function hasDescription(model) {
  return !!model.description?.trim();
}

function resolveDefaultPool(pool, commands, autoExternal) {
  if (!pool) return undefined;
  const externalKeys = new Set(commands.map(({ key }) => key));
  const candidates = pool.candidates.filter(({ executor = 'native' }) =>
    executor === 'native' || (autoExternal && externalKeys.has(executor)));
  if (!candidates.length) return undefined;
  const hasNativeOverride = candidates.some(({ model, reasoningEffort, useWhen }) =>
    model !== undefined || reasoningEffort !== undefined || useWhen?.trim());
  if (!autoExternal && !hasNativeOverride) return undefined;
  // Removing an external option on a native-only target opens the remaining pool.
  const scope = !autoExternal && candidates.length < pool.candidates.length ? 'prefer' : pool.scope;
  return { scope, candidates };
}

function renderCompatibility(sections, { isGeneric, hasExternal }) {
  return renderSection(sections, isGeneric ? 'compatibility-generic'
    : hasExternal ? 'compatibility-with-external' : 'compatibility-native-only');
}

function renderGenericSkillFrontmatter(sections, skillText) {
  let out = replaceExact(skillText, NATIVE_SKILL_DESCRIPTION, renderSection(sections, 'generic-description'), 'description');
  out = replaceExact(out, NATIVE_SHORT_DESCRIPTION, `  ${renderSection(sections, 'generic-short-description')}`, 'short-description');
  return out;
}

function nativeStopClause(sections, { platform, isGeneric }) {
  if (isGeneric) return '明确要求 AW 托管外部执行器、不可用硬约束，或生效的 `scope: strict` 池无可用匹配项时，停止并报告缺口。';
  return renderSection(sections, platform === 'antigravity' ? 'routing-native-stop-antigravity' : 'routing-native-stop-default');
}

function selectionNeeds({ isGeneric, hasExternal, routingMode, defaultPool, annotatedModels }) {
  const targets = [];
  if (defaultPool) targets.push('默认候选池');
  if (annotatedModels.length) targets.push(hasExternal ? '已配置模型清单与说明' : '原生模型清单');
  const clauses = targets.length ? [`需核对${targets.join('与')}`] : [];
  const need = targets.length ? '' : '需';
  if (!hasExternal) {
    clauses.push(`${need}按能力偏向（\`fast\`/\`strong\`/\`deep\`）与异构要求选${isGeneric ? '' : '原生'}模型`);
  } else if (routingMode === 'native-only') {
    clauses.push('当轮点名外部执行器且未锁模型', '需按非默认能力偏向（`fast`/`strong`/`deep`）主动选原生模型');
  } else {
    clauses.push(`${need}按非默认能力偏向（\`fast\`/\`strong\`/\`deep\`）或异构/专长/长上下文比选执行器与模型`,
      '入选外部候选省略了 `model`（或显式要求挑选 `reasoningEffort`）需自省选型');
  }
  return clauses.length === 1 ? clauses[0] : `${clauses.slice(0, -1).join('、')}，或${clauses.at(-1)}`;
}

function nativeSourcesLabel({ platform, isGeneric, hasAnnotatedNative = false }) {
  const hostSource = platform === 'antigravity'
    ? '宿主原生目录（调用 `swarm` 的 `models` 动作获取）'
    : isGeneric ? '宿主原生工具枚举项' : '宿主原生工具暴露的模型与推理强度枚举';
  return hasAnnotatedNative ? `下方原生模型清单与${hostSource}` : hostSource;
}

function renderExecutorRouting(sections, config) {
  const { platform, isGeneric, hasExternal, commands, routingMode, budgetProfile,
    hasCustomPolicy, defaultPool, annotatedModels, includeSelectionFile } = config;
  const summary = isGeneric
    ? '当前可用执行器：`native`（通用宿主原生，不含 AW 托管外部执行器）。'
    : hasExternal
      ? routingMode === 'native-only'
        ? `当前策略：\`routingMode=native-only\`（默认仅用 \`native\`，忽略各插件配置中的外部项；仅任务允许外发且用户当轮明确点名时，才允许使用已注册外部执行器：${commands.map((c) => `${display(c.key)}（${display(c.adapter)}）`).join('、')}），\`budgetProfile=${budgetProfile}\`。`
        : `当前可用执行器：\`native\`（当前宿主）；外部：${commands.map((c) => `${display(c.key)}（${display(c.adapter)}${c.routingScope === 'explicit-only' ? '，`explicit-only`' : ''}）`).join('、')}。当前策略：\`routingMode=auto\`，\`budgetProfile=${budgetProfile}\`。`
      : '当前可用执行器：`native`（当前宿主，未启用外部执行器）。';

  const isNativeOnlyExternal = hasExternal && routingMode === 'native-only';
  const shared = {
    SUMMARY: summary,
    POOL_QUICK_RULE: renderSection(sections, 'pool-quick-rule', {
      PRECEDENCE_CHAIN: isNativeOnlyExternal
        ? '`任务禁外发 > 当轮明确指定 > 全局仅原生护栏（剥离池内外部项） > 留存原生候选池`'
        : '`任务禁外发 > 当轮明确指定 > 上层候选池 > 基座默认`',
      POOL_SCOPE_QUICK_CLAUSE: isNativeOnlyExternal
        ? '仅纯原生 `scope: strict` 池止于本池（全不可用或全排除即停报缺口）；含外部项的 `scope: strict` 池经本级剥离外部条目后不死锁，未命中则按宿主原生继续；`scope: prefer` 仅对缺口下探。'
        : '`scope: strict`（含基座池）止于本池，全不可用或全排除即停报缺口；`scope: prefer` 仅对缺口下探。',
    }),
    SELECTION_NEEDS: selectionNeeds(config),
  };
  if (isGeneric) {
    if (includeSelectionFile) return renderSection(sections, 'routing-generic-selection', shared);
    return renderSection(sections, 'routing-generic-inline', {
      ...shared,
      NATIVE_BIAS_RULE: renderSection(sections, 'native-bias-rule', {
        BUDGET_LABEL: BUDGET_LABELS[budgetProfile],
        NATIVE_SOURCES_LABEL: nativeSourcesLabel(config),
        NATIVE_MODELS_HINT: '',
        NATIVE_HETEROGENEITY_HINT: renderSection(sections, 'routing-native-heterogeneity-default'),
      }),
    });
  }
  if (hasExternal) {
    const fastPathKey = `native-fast-path-${routingMode}-${hasCustomPolicy ? 'custom' : 'clean'}`;
    const targets = [];
    if (defaultPool) targets.push('基座默认池');
    if (annotatedModels.length) targets.push('已配置模型清单与说明');
    return renderSection(sections, 'routing-external-full', {
      ...shared,
      STRICT_POOL_LABEL: isNativeOnlyExternal ? '生效的纯原生 `scope: strict` 池' : '生效的 `scope: strict` 池',
      LOCKED_FAST_PATH: renderSection(sections, `locked-fast-path-${routingMode}`),
      NATIVE_FAST_PATH: renderSection(sections, fastPathKey, { CUSTOM_POLICY_TARGET: targets.join('与') }),
    });
  }
  const stop = nativeStopClause(sections, { platform, isGeneric });
  if (includeSelectionFile) {
    return renderSection(sections, 'routing-native-selection', { ...shared, NATIVE_STOP_CLAUSE: stop });
  }
  const heteroHint = renderSection(sections, platform === 'antigravity'
    ? 'routing-native-heterogeneity-antigravity' : 'routing-native-heterogeneity-default');
  return renderSection(sections, 'routing-native-inline', {
    ...shared,
    NATIVE_BIAS_RULE: renderSection(sections, 'native-bias-rule', {
      BUDGET_LABEL: BUDGET_LABELS[budgetProfile],
      NATIVE_SOURCES_LABEL: nativeSourcesLabel(config),
      NATIVE_MODELS_HINT: '并可写入 `nativeModels` 长期生效',
      NATIVE_HETEROGENEITY_HINT: heteroHint,
    }),
    NATIVE_STOP_CLAUSE: stop,
  });
}

function renderDelegationBranches(sections, { platform, isGeneric, hasExternal }) {
  const native = renderSection(sections, isGeneric ? 'delegation-generic'
    : platform === 'antigravity' ? 'delegation-antigravity' : 'delegation-native');
  return hasExternal ? `${native}\n\n${renderSection(sections, 'delegation-external')}` : native;
}

function renderIntentRouting(sections, config) {
  const { platform, isGeneric, routingMode, hasExternal, autoExternal,
    annotatedModels, hasAnnotatedNative } = config;
  const ruleBindings = {
    POOL_BUCKETS_DETAIL: renderSection(sections, 'pool-buckets-detail', {
      EXPLICIT_ONLY_EXCLUSION_SUFFIX: autoExternal ? '（既不选中，也不放行 `explicit-only` 执行器）' : '',
    }),
    ANNOTATED_MODELS_HINT: annotatedModels.length ? '并结合下方已配置模型清单与当前预算护栏' : '并结合当前预算护栏',
  };
  const multiHint = renderSection(sections, platform === 'antigravity'
    ? 'native-multi-model-hint-swarm' : 'native-multi-model-hint-generic');
  if (hasExternal) {
    const nativeProbeInline = renderSection(sections, platform === 'antigravity'
      ? 'native-probe-inline-swarm' : 'native-probe-inline-host', {
      NATIVE_ANNOTATED_SUFFIX: hasAnnotatedNative ? '与下方已配置原生模型清单' : '',
    });
    return renderSection(sections, `intent-routing-external-${routingMode}`, {
      ...ruleBindings,
      NATIVE_PROBE_INLINE: nativeProbeInline,
      NATIVE_MULTI_MODEL_HINT: multiHint,
    });
  }

  return renderSection(sections, 'intent-routing-native', {
    ...ruleBindings,
    NATIVE_SOURCES_LABEL: nativeSourcesLabel(config),
    NATIVE_MODELS_HINT: isGeneric ? '' : '并可写入 `nativeModels` 长期生效',
    NATIVE_MULTI_MODEL_HINT: multiHint,
    NATIVE_STOP_CLAUSE: nativeStopClause(sections, { platform, isGeneric }),
  });
}

function renderCandidateTable(candidates) {
  const columns = ['#', 'executor', 'model', 'reasoningEffort'];
  const hasUseWhen = candidates.some(({ useWhen }) => useWhen?.trim());
  if (hasUseWhen) columns.push('useWhen');
  const rows = candidates.map(({ executor = 'native', model, reasoningEffort, useWhen }, index) => {
    const cells = [index + 1, display(executor), model === undefined ? '—' : display(model),
      reasoningEffort === undefined ? '—' : display(reasoningEffort)];
    if (hasUseWhen) cells.push(useWhen?.trim() ? escapeTableText(useWhen) : '—');
    return cells;
  });
  return [columns, columns.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
}

function renderRoutingPolicy(sections, { hasExternal, autoExternal, budgetProfile, defaultPool }) {
  const mode = hasExternal ? (autoExternal ? 'auto' : 'native-only') : 'native';
  const defaultRange = autoExternal ? '自动纳入 `native` 与全部 `routingScope=auto` 外部执行器' : '仅使用 `native` 原生执行器';
  const policy = renderSection(sections, `routing-policy-summary-${mode}`, {
    BUDGET_PROFILE: BUDGET_LABELS[budgetProfile],
    DEFAULT_POOL_SUMMARY_LINE: defaultPool ? '' : `\n- **默认候选池（\`defaultPool\`）**：未配置（${defaultRange}）`,
  });
  if (!defaultPool) return policy;
  const scopeNote = defaultPool.scope === 'strict'
    ? '`scope: strict`（仅限池内）：'
    : `\`scope: prefer\`（优先池内，缺口回落${autoExternal ? '自动范围' : '宿主默认'}）：`;
  const pool = renderSection(sections, 'default-pool-section', {
    POOL_HEADING: mode === 'native-only' ? '有效原生默认候选（`defaultPool`）' : '当前默认候选池（`defaultPool`）',
    POOL_SCOPE_NOTE: scopeNote,
    POOL_TABLE: renderCandidateTable(defaultPool.candidates),
  });
  return `${policy}\n\n${pool}`;
}

function renderExecutorTable({ isGeneric, hasExternal, routingMode, commands }) {
  if (hasExternal && routingMode === 'auto') {
    return [
      '### 可用执行器',
      '',
      '| key | adapter | routingScope | modelsPolicy | 说明 |',
      '| --- | --- | --- | --- | --- |',
      '| `native` | 宿主原生 | `auto` | 宿主枚举/静态清单 | 当前宿主原生子代理执行器 |',
      ...commands.map((c) => `| ${display(c.key)} | ${display(c.adapter)} | ${display(c.routingScope ?? 'auto')} | ${display(c.modelsPolicy ?? 'merge')} | ${escapeTableText(c.description ?? '—')} |`),
    ].join('\n');
  }
  if (hasExternal) {
    return [
      '### 可用执行器（外部仅当轮点名且允许外发时可用）',
      '',
      '| key | adapter | 说明 |',
      '| --- | --- | --- |',
      '| `native` | 宿主原生 | 当前宿主原生子代理执行器 |',
      ...commands.map((c) => `| ${display(c.key)} | ${display(c.adapter)} | ${escapeTableText(c.description ?? '—')} |`),
    ].join('\n');
  }
  return [
    '### 可用执行器',
    '',
    '| key | 来源 | 说明 |',
    '| --- | --- | --- |',
    `| \`native\` | 宿主原生 | ${isGeneric ? '通用宿主原生子代理执行器（不含 AW 托管外部执行器）' : '当前宿主原生子代理执行器（未启用外部执行器）'} |`,
  ].join('\n');
}

function formatAnnotatedEfforts(model) {
  if (Array.isArray(model.efforts)) {
    if (model.efforts.length === 0) return '`none`';
    const list = model.efforts.map(display).join('、');
    return model.defaultEffort ? `${list}（默认 ${display(model.defaultEffort)}）` : list;
  }
  if (model.defaultEffort) return `默认 ${display(model.defaultEffort)}`;
  return '—';
}

function formatModelNotes(model) {
  const note = hasDescription(model) ? escapeTableText(model.description) : '';
  if (note && model.default) return `${note} · 默认`;
  if (note) return note;
  return model.default ? '默认' : '—';
}

function renderAvailableExecutors(config) {
  const table = renderExecutorTable(config);
  if (!config.annotatedModels.length) return table;
  return [
    table,
    '',
    '### 已配置模型清单与说明',
    '',
    '| executor | model | 强度 | 说明 |',
    '| --- | --- | --- | --- |',
    ...config.annotatedModels.map(({ executor, model }) =>
      `| ${display(executor)} | ${display(model.id)} | ${formatAnnotatedEfforts(model)} | ${formatModelNotes(model)} |`),
  ].join('\n');
}

function renderReadmeReferences(sections, { isGeneric, hasExternal, includeSelectionFile }) {
  const key = isGeneric
    ? (includeSelectionFile ? 'readme-references-generic-selection' : 'readme-references-generic-inline')
    : hasExternal
      ? 'readme-references-external'
      : includeSelectionFile
        ? 'readme-references-native-selection'
        : 'readme-references-native-inline';
  return renderSection(sections, key);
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
    capabilities?.schemaVersion !== 3
    || capabilities.platform !== context.platform
    || capabilities.scope !== context.scope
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
    const config = { platform: context.platform, ...resolveConfigValues(context) };
    const { isGeneric, hasExternal, includeSelectionFile } = config;

    const sourceRoot = readBundleRoot(context, `./skills/${key}`);
    const [instructions, sections] = await Promise.all([
      readTaskInstructions(context),
      readSkillSections(context),
    ]);

    let skillTemplate = await readFile(path.join(sourceRoot, 'SKILL.md'), 'utf8');
    if (isGeneric) {
      skillTemplate = renderGenericSkillFrontmatter(sections, skillTemplate);
    }
    skillTemplate = slot(skillTemplate, 'compatibility', renderCompatibility(sections, config));
    skillTemplate = slot(skillTemplate, 'executor-routing', renderExecutorRouting(sections, config));
    skillTemplate = slot(skillTemplate, 'delegation-branches', renderDelegationBranches(sections, config));

    const readmeTemplate = await readFile(path.join(sourceRoot, 'README.md'), 'utf8');
    const files = {
      'SKILL.md': { text: skillTemplate },
      'README.md': { text: slot(readmeTemplate, 'readme-references', renderReadmeReferences(sections, config)) },
      'assets/task-instructions.md': { text: instructions },
      ...(isGeneric ? {} : await collectFiles(sourceRoot, `skills/${key}`, 'agents')),
    };

    if (includeSelectionFile) {
      const selectionRef = 'references/executor-selection.md';
      let selectionTemplate = await readFile(path.join(sourceRoot, selectionRef), 'utf8');
      selectionTemplate = slot(selectionTemplate, 'selection-title', hasExternal ? '选型与自省' : '执行器选型');
      selectionTemplate = slot(selectionTemplate, 'selection-intro',
        renderSection(sections, hasExternal ? 'selection-intro-external' : 'selection-intro-native'));
      selectionTemplate = slot(selectionTemplate, 'intent-routing', renderIntentRouting(sections, config));
      selectionTemplate = slot(selectionTemplate, 'routing-policy', renderRoutingPolicy(sections, config));
      selectionTemplate = slot(selectionTemplate, 'available-executors', renderAvailableExecutors(config));
      files[selectionRef] = { text: selectionTemplate };
    }

    if (hasExternal) {
      files['references/external-execution.md'] = {
        source: { kind: 'bundle', path: `skills/${key}/references/external-execution.md` },
      };
      files['references/communication.md'] = {
        source: { kind: 'bundle', path: `skills/${key}/references/communication.md` },
      };
      Object.assign(files, await collectFiles(sourceRoot, `skills/${key}`, 'docs'));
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
