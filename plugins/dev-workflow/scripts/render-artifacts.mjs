import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const CONFIG_KEYS = [
  'arenaPool',
  'arenaJudgePool',
  'reviewPool',
];

const ROUTING_SECTIONS = ['arena-candidates', 'arena-judge', 'review-independent', 'review-adversarial'];
const SECTION_NAMES = [
  'arena-compatibility-native', 'arena-compatibility-generic',
  'review-compatibility-native', 'review-compatibility-generic',
  ...ROUTING_SECTIONS.flatMap((prefix) =>
    ['none', 'prefer', 'strict-direct', 'strict-guided'].map((mode) => `${prefix}-${mode}`)),
];

const ALL_SKILLS = [
  'dev-workflow',
  'dev-design',
  'dev-investigate',
  'dev-debug',
  'dev-architect',
  'dev-arena',
  'dev-tdd',
  'dev-review',
  'dev-correct',
  'dev-verify',
  'dev-benchmark',
  'dev-verify-author',
];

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

const DESIGN_SHARED_SUPPORT_FILES = {
  'references/workspace.md': 'shared/design/references/workspace.md',
  'references/recovery.md': 'shared/design/references/recovery.md',
  'assets/spec-template.md': 'shared/design/assets/spec-template.md',
};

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
    throw new Error(`Template is missing required slot: ${token}`);
  }
  return template.replace(token, () => text);
}

function stripLeadingHeading(markdown) {
  return markdown.replace(/^# [^\r\n]+\r?\n+/u, '').trimEnd();
}

function extractPrinciplePaths(markdown, label) {
  const paths = [...markdown.matchAll(/`(principles\/[\w-]+\.md)`/gu)].map((match) => match[1]);
  if (paths.length === 0 || new Set(paths).size !== paths.length) {
    throw new Error(`${label} must contain distinct principle file pointers.`);
  }
  return paths;
}

function parseSections(template) {
  const sections = new Map();
  const pattern = /<!-- aw:([a-z0-9-]+) -->\s*([\s\S]*?)\s*<!-- \/aw:\1 -->/gu;
  for (const [, name, body] of template.matchAll(pattern)) {
    if (!SECTION_NAMES.includes(name) || sections.has(name)) {
      throw new Error(`Invalid skill template section: ${name}`);
    }
    sections.set(name, body);
  }
  if (sections.size !== SECTION_NAMES.length || template.replace(pattern, '').trim()) {
    throw new Error('Skill sections template is incomplete or contains unexpected text.');
  }
  return sections;
}

function renderSection(sections, name, bindings = {}) {
  const template = sections.get(name);
  const tokens = /@@([A-Z0-9_]+)@@/gu;
  if (template.replace(tokens, '').includes('@@')) {
    throw new Error(`Malformed placeholder in section ${name}`);
  }
  return template.replace(tokens, (_, key) => {
    if (!Object.hasOwn(bindings, key)) throw new Error(`Missing ${key} in section ${name}`);
    return bindings[key];
  });
}

function escapeTableText(value) {
  return value.trim()
    .replace(/\r\n?|\n/gu, ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\\', '&#92;')
    .replaceAll('|', '&#124;');
}

function candidateTable(candidates, hasUseWhen) {
  const columns = ['#', 'executor', 'model', 'reasoningEffort'];
  if (hasUseWhen) columns.push('useWhen');
  const rows = candidates.map(({ executor = 'native', model, reasoningEffort, useWhen }, index) => {
    const cells = [
      index + 1, display(executor), model === undefined ? '—' : display(model),
      reasoningEffort === undefined ? '—' : display(reasoningEffort),
    ];
    if (hasUseWhen) cells.push(useWhen?.trim() ? escapeTableText(useWhen) : '—');
    return cells;
  });
  return [columns, columns.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
}

function readEffectivePool(context, key) {
  const pool = context.config?.values?.[key];
  if (context.config?.sources?.[key] === 'missing' || pool === undefined) return undefined;
  if (!isRecord(pool) || !['strict', 'prefer'].includes(pool.scope)
    || !Array.isArray(pool.candidates) || !pool.candidates.length || !pool.candidates.every(isRecord)) {
    throw new Error(`Config field "${key}" must declare a scope and a non-empty list of candidate objects.`);
  }
  if (context.platform !== 'generic') return pool;
  const candidates = pool.candidates.filter(({ executor = 'native' }) => executor === 'native');
  if (!candidates.some(({ model, reasoningEffort, useWhen }) => model !== undefined || reasoningEffort !== undefined || useWhen?.trim())) {
    return undefined;
  }
  return { scope: candidates.length < pool.candidates.length ? 'prefer' : pool.scope, candidates };
}

function strictGuidance(candidates, generalCount) {
  if (candidates.every(({ model }) => model?.trim())) {
    return generalCount > 1 ? '池内同级择优' : '';
  }
  return generalCount > 1 ? '池内未锁模型或同级择优' : '池内未锁模型条目';
}

function renderPoolSection(sections, prefix, pool) {
  if (!pool) return renderSection(sections, `${prefix}-none`);
  const { scope, candidates } = pool;
  const generalCount = candidates.filter(({ useWhen }) => !useWhen?.trim()).length;
  const hasUseWhen = generalCount < candidates.length;
  const table = candidateTable(candidates, hasUseWhen);
  const indented = prefix === 'review-adversarial';
  const bindings = {
    USE_WHEN_CLAUSE: hasUseWhen ? '、按 `useWhen` 匹配' : '',
    TABLE: table,
  };
  if (indented) bindings.INDENTED_TABLE = table.replace(/^/gmu, '   ');
  let mode = scope;
  if (scope === 'strict') {
    bindings.GUIDANCE_SCOPE = strictGuidance(candidates, generalCount);
    mode = bindings.GUIDANCE_SCOPE ? 'strict-guided' : 'strict-direct';
  }
  const body = renderSection(sections, `${prefix}-${mode}`, bindings);
  // A Markdown table within step 2 needs a blank line before step 3.
  return indented ? `${body}\n` : body;
}

function readBundleResourceRoot(context, resourceName) {
  const resource = context.resources?.find(
    (entry) => entry.kind === 'bundle' && entry.name === resourceName,
  );
  if (!resource || !path.isAbsolute(resource.root)) {
    throw new Error(`Missing verified bundle resource: ${resourceName}`);
  }
  return resource.root;
}

async function collectBundleFiles(rootDir, bundlePrefix, relative = '', { skipAgents = false } = {}) {
  const currentDir = relative ? path.join(rootDir, relative) : rootDir;
  const entries = await readdir(currentDir, { withFileTypes: true });
  const files = {};
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.DS_Store' || entry.name.endsWith('.test.mjs')) continue;
    if (!relative && (entry.name === 'evals' || entry.name === 'reports')) continue;
    if (skipAgents && !relative && entry.isDirectory() && entry.name === 'agents') continue;
    const relPath = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(files, await collectBundleFiles(rootDir, bundlePrefix, relPath, { skipAgents }));
    } else if (entry.isFile()) {
      files[relPath] = { source: { kind: 'bundle', path: `${bundlePrefix}/${relPath}` } };
    }
  }
  return files;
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
  const caps = context.platformCapabilities;
  if (caps?.schemaVersion !== 3 || caps.platform !== context.platform || caps.scope !== context.scope) {
    throw new Error('Matching platformCapabilities v3 are required.');
  }
}

export async function readArtifactRenderContext() {
  if (!process.env.AW_PLUGIN_CONTEXT) {
    throw new Error('AW_PLUGIN_CONTEXT is required.');
  }
  return JSON.parse(await readFile(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
}

export async function renderArtifactPlan(context) {
  validateContext(context);
  const plan = { version: 3, components: [], omitted: [], unmet: [] };
  const isGeneric = context.platform === 'generic';
  const sharedRoot = readBundleResourceRoot(context, './shared');

  if (context.allowedOutputKinds.includes('skill')) {
    const coreRules = (await readFile(path.join(sharedRoot, 'core-rules.md'), 'utf8')).trimEnd();
    const principlesDesign = (await readFile(path.join(sharedRoot, 'principles-design.md'), 'utf8')).trimEnd();
    const principlesExecution = (await readFile(path.join(sharedRoot, 'principles-execution.md'), 'utf8')).trimEnd();
    const coreDiscipline = `${coreRules}\n\n## 跨阶段工程判据（0 跳速查 + 按需单文件展开）\n\n${principlesDesign}\n${principlesExecution}`;
    const designPrinciplesSection = `## 设计期工程判据（0 跳速查 + 按需单文件展开）\n\n${principlesDesign}`;
    const designPlaybookRaw = await readFile(path.join(sharedRoot, 'design/playbooks/design.md'), 'utf8');
    const designPlaybookBody = stripLeadingHeading(designPlaybookRaw);
    const sections = parseSections(await readFile(path.join(sharedRoot, 'skill-sections.md'), 'utf8'));
    const pools = Object.fromEntries(CONFIG_KEYS.map((key) => [key, readEffectivePool(context, key)]));
    const compatibility = isGeneric ? 'generic' : 'native';

    const sharedDesignSupport = Object.fromEntries(
      Object.entries(DESIGN_SHARED_SUPPORT_FILES).map(([target, bundlePath]) => [
        target,
        { source: { kind: 'bundle', path: bundlePath } },
      ]),
    );
    const sharedPrinciples = Object.fromEntries(
      Object.entries(
        await collectBundleFiles(path.join(sharedRoot, 'principles'), 'shared/principles'),
      ).map(([relPath, entry]) => [`principles/${relPath}`, entry]),
    );
    if (Object.keys(sharedPrinciples).length === 0) {
      throw new Error('Expected principle files under shared/principles.');
    }
    const designPrinciplePaths = extractPrinciplePaths(principlesDesign, 'shared/principles-design.md');
    const executionPrinciplePaths = extractPrinciplePaths(principlesExecution, 'shared/principles-execution.md');
    const combinedPrinciplePaths = [...designPrinciplePaths, ...executionPrinciplePaths];
    if (
      new Set(combinedPrinciplePaths).size !== combinedPrinciplePaths.length
      || combinedPrinciplePaths.length !== Object.keys(sharedPrinciples).length
      || combinedPrinciplePaths.some((relPath) => !Object.hasOwn(sharedPrinciples, relPath))
    ) {
      throw new Error('Design and execution principle tables must partition shared/principles exactly.');
    }
    const sharedDesignPrinciples = Object.fromEntries(
      designPrinciplePaths.map((relPath) => [relPath, sharedPrinciples[relPath]]),
    );

    for (const skillName of ALL_SKILLS) {
      const skillRoot = readBundleResourceRoot(context, `./skills/${skillName}`);
      const files = await collectBundleFiles(skillRoot, `skills/${skillName}`, '', { skipAgents: isGeneric });

      if (skillName === 'dev-workflow') {
        const raw = await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
        files['SKILL.md'] = { text: slot(raw, 'core-discipline', coreDiscipline) };
        files['playbooks/design.md'] = {
          source: { kind: 'bundle', path: 'shared/design/playbooks/design.md' },
        };
        Object.assign(files, sharedDesignSupport, sharedPrinciples);
      } else if (skillName === 'dev-design') {
        const raw = await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
        const rendered = slot(
          slot(raw, 'design-playbook', designPlaybookBody),
          'design-principles',
          designPrinciplesSection,
        );
        files['SKILL.md'] = { text: rendered };
        Object.assign(files, sharedDesignSupport, sharedDesignPrinciples);
      } else if (skillName === 'dev-arena') {
        const raw = await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
        let text = slot(raw, 'compatibility', renderSection(sections, `arena-compatibility-${compatibility}`));
        text = slot(text, 'arena-candidates', renderPoolSection(sections, 'arena-candidates', pools.arenaPool));
        text = slot(text, 'arena-judge-candidates', renderPoolSection(sections, 'arena-judge', pools.arenaJudgePool));
        files['SKILL.md'] = { text };
      } else if (skillName === 'dev-review') {
        const skillRaw = await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
        const withCompatibility = slot(skillRaw, 'compatibility', renderSection(sections, `review-compatibility-${compatibility}`));
        files['SKILL.md'] = {
          text: slot(withCompatibility, 'review-independent-routing', renderPoolSection(sections, 'review-independent', pools.reviewPool)),
        };
        const refPath = 'references/adversarial-interrogate.md';
        const raw = await readFile(path.join(skillRoot, refPath), 'utf8');
        files[refPath] = { text: slot(raw, 'review-adversarial-routing', renderPoolSection(sections, 'review-adversarial', pools.reviewPool)) };
      } else if (skillName === 'dev-verify' || skillName === 'dev-verify-author') {
        files['references/formal-check.md'] = {
          source: { kind: 'bundle', path: 'shared/formal-check.md' },
        };
      }

      plan.components.push({
        id: `skill-${skillName}`,
        kind: 'skill',
        name: skillName,
        content: { files },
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
