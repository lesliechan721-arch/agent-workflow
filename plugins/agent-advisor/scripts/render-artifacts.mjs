import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const CONFIG_KEYS = ['advisorPool'];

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

const SKILL_ID = 'consult-advisor-skill';
const SKILL_NAME = 'consult-advisor';
const INSTRUCTION_ID = 'consult-advisor-trigger-instruction';
const INSTRUCTION_NAME = 'consult-advisor-trigger';

const SKILL_SECTION_NAMES = [
  'compatibility-generic',
  'compatibility-native',
  'routing-none',
  'routing-prefer',
  'routing-strict-direct',
  'routing-strict-guided',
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

function slot(template, marker, text) {
  const token = `<!-- ${marker} -->`;
  if (!template.includes(token)) {
    throw new Error(`Skill template is missing required slot: ${token}`);
  }
  return template.replace(token, () => text);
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

function readCandidatePool(context) {
  const values = isRecord(context?.config?.values) ? context.config.values : {};
  const pool = values.advisorPool;
  if (!isRecord(pool) || !Array.isArray(pool.candidates) || pool.candidates.length === 0) return undefined;
  if (context.platform !== 'generic') return pool;

  const candidates = pool.candidates.filter(({ executor = 'native' }) => executor === 'native');
  if (!candidates.some(({ model, reasoningEffort, useWhen }) =>
    model !== undefined || reasoningEffort !== undefined || useWhen?.trim())) return undefined;

  // A portable target cannot use the removed external options; allow filling the resulting gaps.
  const scope = pool.scope === 'strict' && candidates.length < pool.candidates.length ? 'prefer' : pool.scope;
  return { scope, candidates };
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

function renderCandidateTable(candidates, hasUseWhen) {
  const columns = ['#', 'executor', 'model', 'reasoningEffort'];
  if (hasUseWhen) columns.push('useWhen');
  const rows = candidates.map(({ executor = 'native', model, reasoningEffort, useWhen }, index) => {
    const cells = [index + 1, display(executor), model === undefined ? '—' : display(model),
      reasoningEffort === undefined ? '—' : display(reasoningEffort)];
    if (hasUseWhen) cells.push(useWhen?.trim() ? escapeTableText(useWhen) : '—');
    return cells;
  });
  return [columns, columns.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
}

function renderCandidatePool(sections, pool) {
  if (!pool) return renderSection(sections, 'routing-none');
  const { scope, candidates } = pool;
  const unconditionedCount = candidates.filter(({ useWhen }) => !useWhen?.trim()).length;
  const hasUseWhen = unconditionedCount < candidates.length;
  const bindings = {
    USE_WHEN_CLAUSE: hasUseWhen ? '、按 `useWhen` 匹配' : '',
    TABLE: renderCandidateTable(candidates, hasUseWhen),
  };
  if (scope === 'prefer') return renderSection(sections, 'routing-prefer', bindings);

  const allModelsLocked = candidates.every(({ model }) => model?.trim());
  if (allModelsLocked && unconditionedCount <= 1) {
    return renderSection(sections, 'routing-strict-direct', bindings);
  }
  const guidanceScope = allModelsLocked
    ? '池内同级择优'
    : unconditionedCount <= 1 ? '池内未锁模型条目' : '池内未锁模型或同级择优';
  return renderSection(sections, 'routing-strict-guided', { ...bindings, GUIDANCE_SCOPE: guidanceScope });
}

async function collectFiles(rootDir, bundlePrefix, relative) {
  const current = path.join(rootDir, relative);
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
    const relPath = `${relative}/${entry.name}`;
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
  const isGeneric = context.platform === 'generic';
  const pool = readCandidatePool(context);

  if (context.allowedOutputKinds.includes('skill')) {
    const skillRoot = readBundleRoot(context, `./skills/${SKILL_NAME}`);
    const sharedRoot = readBundleRoot(context, './shared');
    const [skillSource, sectionSource] = await Promise.all([
      readFile(path.join(skillRoot, 'SKILL.md'), 'utf8'),
      readFile(path.join(sharedRoot, 'skill-sections.md'), 'utf8'),
    ]);
    const sections = parseTemplateSections(sectionSource, SKILL_SECTION_NAMES);
    let template = slot(skillSource, 'compatibility', renderSection(sections, isGeneric ? 'compatibility-generic' : 'compatibility-native'));
    template = slot(template, 'advisor-routing', renderCandidatePool(sections, pool));

    const files = {
      'SKILL.md': { text: template },
      'README.md': { source: { kind: 'bundle', path: `skills/${SKILL_NAME}/README.md` } },
      ...(isGeneric ? {} : await collectFiles(skillRoot, `skills/${SKILL_NAME}`, 'agents')),
    };

    plan.components.push({
      id: SKILL_ID,
      kind: 'skill',
      name: SKILL_NAME,
      content: { files },
    });
  }

  if (context.allowedOutputKinds.includes('instruction')) {
    if (isGeneric) {
      plan.omitted.push({ id: INSTRUCTION_ID, kind: 'instruction', reason: 'not-offered' });
    } else {
      const sharedRoot = readBundleRoot(context, './shared');
      const instructionText = (await readFile(path.join(sharedRoot, 'trigger-instruction.md'), 'utf8')).trim();
      plan.components.push({
        id: INSTRUCTION_ID,
        kind: 'instruction',
        name: INSTRUCTION_NAME,
        content: {
          title: 'Agent Advisor 主动触发指引',
          content: instructionText,
          coverage: ['main'],
        },
      });
    }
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
