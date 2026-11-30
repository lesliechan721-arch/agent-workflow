import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const SKILL_CONFIG_KEYS = {
  'spawn-subagent': [
    'routingMode',
    'budgetProfile',
    'defaultCandidates',
    'routingRules',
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
  'routing-generic-inline',
  'routing-generic-selection',
  'routing-native-inline',
  'routing-native-heterogeneity-antigravity',
  'routing-native-heterogeneity-default',
  'routing-native-probe-hint-cli',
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
  'delegation-native-probe',
  'delegation-native-no-probe',
  'delegation-external',
  'selection-intro-native',
  'selection-intro-external',
  'native-multi-model-hint-swarm',
  'native-multi-model-hint-generic',
  'intent-routing-native',
  'introspection-step-native-only',
  'intent-routing-external-auto',
  'intent-routing-external-native-only',
  'native-probe-inline-cli',
  'native-probe-inline-cli-single',
  'native-probe-inline-swarm',
  'native-probe-inline-none',
  'routing-policy-summary-auto',
  'routing-policy-summary-native-only',
  'routing-policy-summary-native',
  'routing-rules-section',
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
  const externalKeys = new Set(commands.map((command) => command.key));
  const hasExternal = commands.length > 0;
  const autoExternal = hasExternal && routingMode === 'auto';
  const permitsCandidate = (entry) => (entry.executor ?? 'native') === 'native'
    || (autoExternal && externalKeys.has(entry.executor));
  const defaultCandidates = (values.defaultCandidates ?? []).filter(permitsCandidate);
  const routingRules = (values.routingRules ?? []).filter(permitsCandidate);
  const effectiveDefaultCandidates = autoExternal || defaultCandidates.some(hasModelOrEffort) ? defaultCandidates : [];
  const hasCustomPolicy = effectiveDefaultCandidates.length > 0 || routingRules.length > 0;
  const hasNativeCliProbe = context.platform === 'codex' || context.platform === 'claude';
  return {
    isGeneric, routingMode, budgetProfile, commands, hasExternal, hasNativeCliProbe, hasCustomPolicy,
    defaultCandidates: effectiveDefaultCandidates, routingRules,
    includeSelectionFile: hasExternal || hasCustomPolicy,
  };
}

function hasModelOrEffort(entry) {
  return entry.model !== undefined || entry.reasoningEffort !== undefined;
}

function formatCandidateInline(entry, { platform, generic = false, hasNativeCliProbe = false }) {
  const executor = entry.executor ?? 'native';
  const parts = [display(executor)];
  if (entry.model !== undefined) parts.push(`/${entry.reasoningEffort === undefined ? 'model=' : ''}${display(entry.model)}`);
  if (entry.reasoningEffort !== undefined) parts.push(`/${entry.model === undefined ? 'reasoningEffort=' : ''}${display(entry.reasoningEffort)}`);
  if (entry.model === undefined && entry.reasoningEffort === undefined) {
    if (generic || (executor === 'native' && !hasNativeCliProbe && platform !== 'antigravity')) {
      parts.push('（宿主默认）');
    } else if (executor === 'native' && platform === 'antigravity') {
      parts.push('（自省选型）');
    } else {
      parts.push('（自省/默认）');
    }
  }
  return parts.join('');
}

function formatModelAndEffort(entry, { platform, generic = false, hasNativeCliProbe = false }) {
  const executor = entry.executor ?? 'native';
  if (entry.model !== undefined && entry.reasoningEffort !== undefined) {
    return `${display(entry.model)} / ${display(entry.reasoningEffort)}`;
  }
  if (entry.model !== undefined) {
    return executor === 'native' && platform === 'antigravity'
      ? display(entry.model)
      : `${display(entry.model)}（强度默认）`;
  }
  if (entry.reasoningEffort !== undefined) {
    return generic || (executor === 'native' && !hasNativeCliProbe && platform !== 'antigravity')
      ? `宿主默认 / ${display(entry.reasoningEffort)}`
      : `自省模型 / ${display(entry.reasoningEffort)}`;
  }
  if (generic || (executor === 'native' && !hasNativeCliProbe && platform !== 'antigravity')) {
    return '宿主默认';
  }
  return executor === 'native' ? '自省/宿主默认' : '自省/后端默认';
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
  if (isGeneric) return '明确要求 AW 托管外部执行器或不可用硬约束时，停止并报告缺口。';
  return renderSection(sections, platform === 'antigravity' ? 'routing-native-stop-antigravity' : 'routing-native-stop-default');
}

function renderExecutorRouting(sections, { platform, isGeneric, hasExternal, commands, routingMode, budgetProfile,
  hasCustomPolicy, hasNativeCliProbe, includeSelectionFile }) {
  const summary = isGeneric
    ? '当前可用执行器：`native`（通用宿主原生，不含 AW 托管外部执行器）。'
    : hasExternal
      ? routingMode === 'native-only'
        ? `当前策略：\`routingMode=native-only\`（默认仅用 \`native\`，忽略各插件配置中的外部项；仅任务允许外发且用户当轮明确点名时，才允许使用已注册外部执行器：${commands.map((c) => `${display(c.key)}（${display(c.adapter)}）`).join('、')}），\`budgetProfile=${budgetProfile}\`。`
        : `当前可用执行器：\`native\`（当前宿主）；外部：${commands.map((c) => `${display(c.key)}（${display(c.adapter)}${c.routingScope === 'explicit-only' ? '，`explicit-only`' : ''}）`).join('、')}。当前策略：\`routingMode=auto\`，\`budgetProfile=${budgetProfile}\`。`
      : '当前可用执行器：`native`（当前宿主，未启用外部执行器）。';

  if (isGeneric) {
    return includeSelectionFile
      ? renderSection(sections, 'routing-generic-selection', { SUMMARY: summary })
      : renderSection(sections, 'routing-generic-inline', { SUMMARY: summary, BUDGET_LABEL: BUDGET_LABELS[budgetProfile] });
  }
  if (hasExternal) {
    const lockedFastPathKey = routingMode === 'native-only' ? 'locked-fast-path-native-only' : 'locked-fast-path-auto';
    const fastPathKey = `native-fast-path-${routingMode}-${hasCustomPolicy ? 'custom' : 'clean'}`;
    return renderSection(sections, 'routing-external-full', {
      SUMMARY: summary,
      LOCKED_FAST_PATH: renderSection(sections, lockedFastPathKey),
      NATIVE_FAST_PATH: renderSection(sections, fastPathKey),
    });
  }
  const stop = nativeStopClause(sections, { platform, isGeneric });
  if (includeSelectionFile) {
    return renderSection(sections, 'routing-native-selection', { SUMMARY: summary, NATIVE_STOP_CLAUSE: stop });
  }
  const heteroHint = renderSection(sections, platform === 'antigravity'
    ? 'routing-native-heterogeneity-antigravity' : 'routing-native-heterogeneity-default');
  const probeHint = hasNativeCliProbe ? `${renderSection(sections, 'routing-native-probe-hint-cli')}\n` : '';
  return renderSection(sections, 'routing-native-inline', {
    SUMMARY: summary,
    BUDGET_LABEL: BUDGET_LABELS[budgetProfile],
    NATIVE_HETEROGENEITY_HINT: heteroHint,
    NATIVE_PROBE_LINE: probeHint,
    NATIVE_STOP_CLAUSE: stop,
  });
}

function renderDelegationBranches(sections, { platform, isGeneric, hasNativeCliProbe, hasExternal }) {
  const native = renderSection(sections, isGeneric ? 'delegation-generic'
    : platform === 'antigravity' ? 'delegation-antigravity'
      : hasNativeCliProbe ? 'delegation-native-probe' : 'delegation-native-no-probe');
  return hasExternal ? `${native}\n\n${renderSection(sections, 'delegation-external')}` : native;
}

function renderIntentRouting(sections, { platform, isGeneric, routingMode, hasExternal, hasNativeCliProbe }) {
  const multiHint = renderSection(sections, platform === 'antigravity'
    ? 'native-multi-model-hint-swarm' : 'native-multi-model-hint-generic');
  if (hasExternal) {
    const nativeProbeInline = renderSection(sections, hasNativeCliProbe
      ? (routingMode === 'auto' ? 'native-probe-inline-cli' : 'native-probe-inline-cli-single')
      : platform === 'antigravity' ? 'native-probe-inline-swarm' : 'native-probe-inline-none');
    return renderSection(sections, `intent-routing-external-${routingMode}`, {
      NATIVE_PROBE_INLINE: nativeProbeInline,
      NATIVE_MULTI_MODEL_HINT: multiHint,
    });
  }

  const nativeIntroStep = hasNativeCliProbe
    ? `\n${renderSection(sections, 'introspection-step-native-only')}\n`
    : '';
  return renderSection(sections, 'intent-routing-native', {
    NATIVE_INTROSPECTION_STEP: nativeIntroStep,
    CAPABILITY_STEP_NUM: hasNativeCliProbe ? '3' : '2',
    NATIVE_MULTI_MODEL_HINT: multiHint,
    NATIVE_STOP_CLAUSE: nativeStopClause(sections, { platform, isGeneric }),
  });
}

function renderRoutingPolicy(sections, { platform, isGeneric, hasNativeCliProbe, hasExternal, routingMode, budgetProfile,
  defaultCandidates, routingRules }) {
  const options = { platform, generic: isGeneric, hasNativeCliProbe };
  const budget = BUDGET_LABELS[budgetProfile];
  const candidates = defaultCandidates.map((entry) => formatCandidateInline(entry, options)).join('，');
  let policy;
  if (hasExternal && routingMode === 'auto') {
    policy = renderSection(sections, 'routing-policy-summary-auto', {
      BUDGET_PROFILE: budget,
      DEFAULT_CANDIDATES: candidates ? `限定第 4 级默认范围：${candidates}`
        : '留空（自动纳入 `native` 与全部 `routingScope=auto` 外部执行器）',
    });
  } else if (hasExternal) {
    policy = renderSection(sections, 'routing-policy-summary-native-only', {
      BUDGET_PROFILE: budget,
      NATIVE_DEFAULT_LINE: candidates ? `\n- **有效原生默认候选**：${candidates}` : '',
    });
  } else {
    policy = renderSection(sections, 'routing-policy-summary-native', {
      BUDGET_PROFILE: budget,
      DEFAULT_CANDIDATES: candidates ? `限定基座默认范围：${candidates}` : '留空（仅使用 `native` 原生执行器）',
    });
  }
  if (routingRules.length === 0) return policy;
  const rows = routingRules.map((entry) => `| ${escapeTableText(entry.applicability)} | ${display(entry.executor ?? 'native')} | ${formatModelAndEffort(entry, options)} | ${entry.note ? escapeTableText(entry.note) : '—'} |`).join('\n');
  const note = (hasExternal && routingMode === 'auto') || hasNativeCliProbe || platform === 'antigravity'
    ? '省略模型/强度时按能力自省或沿用默认：' : '省略模型/强度时沿用宿主默认：';
  return `${policy}\n\n${renderSection(sections, 'routing-rules-section', { RULES_NOTE: note, ROWS: rows })}`;
}

function renderAvailableExecutors({ isGeneric, hasExternal, routingMode, commands }) {
  if (hasExternal && routingMode === 'auto') {
    return [
      '### 可用执行器',
      '',
      '| key | adapter | routingScope | modelsPolicy | 说明 |',
      '| --- | --- | --- | --- | --- |',
      '| `native` | 宿主原生 | `auto` | 宿主默认/实时目录 | 当前宿主原生子代理执行器 |',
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
