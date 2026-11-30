import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const CONFIG_KEYS = [
  'arenaCandidates',
  'arenaJudgeCandidates',
  'reviewCandidates',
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
  'references/spec.md': 'shared/design/references/spec.md',
  'references/workspace.md': 'shared/design/references/workspace.md',
  'references/recovery.md': 'shared/design/references/recovery.md',
  'assets/shape-template.md': 'shared/design/assets/shape-template.md',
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

function optionalBlockSlot(template, marker, text) {
  const token = `<!-- ${marker} -->`;
  if (text) return slot(template, marker, text);
  const block = `\n\n${token}\n\n`;
  if (!template.includes(block)) {
    throw new Error(`Template is missing required block slot: ${token}`);
  }
  return template.replace(block, '\n\n');
}

function candidateCells(entry) {
  return [
    display(entry.executor ?? 'native'),
    entry.model !== undefined ? display(entry.model) : '—',
    entry.reasoningEffort !== undefined ? display(entry.reasoningEffort) : '—',
  ];
}

function readOptionalConfig(context) {
  const sources = isRecord(context?.config?.sources) ? context.config.sources : {};
  const values = isRecord(context?.config?.values) ? context.config.values : {};
  return Object.fromEntries(CONFIG_KEYS.map((key) => {
    const value = values[key];
    if (sources[key] === 'missing' || value === undefined) return [key, []];
    if (!Array.isArray(value)) {
      throw new Error(`Config field "${key}" must be an array.`);
    }
    if (value.some((entry) => !isRecord(entry))) {
      throw new Error(`Config field "${key}" must contain candidate objects.`);
    }
    return [key, value];
  }));
}

function renderPoolBlock(pool, { generic, poolIntro }) {
  const effectivePool = generic ? pool.filter((entry) => (entry.executor ?? 'native') === 'native') : pool;
  if (effectivePool.length === 0 || (generic && !effectivePool.some(
    (entry) => entry.model !== undefined || entry.reasoningEffort !== undefined,
  ))) return '';
  return [
    poolIntro,
    '',
    '| 候选 | executor | model | reasoningEffort |',
    '| --- | --- | --- | --- |',
    ...effectivePool.map((entry, index) => `| #${index + 1} | ${candidateCells(entry).join(' | ')} |`),
  ].join('\n');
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
    const coreDiscipline = (await readFile(path.join(sharedRoot, 'core-discipline.md'), 'utf8')).trimEnd();
    const designPlaybookRaw = await readFile(path.join(sharedRoot, 'design/playbooks/design.md'), 'utf8');
    const designPlaybookBody = stripLeadingHeading(designPlaybookRaw);
    const { arenaCandidates, arenaJudgeCandidates, reviewCandidates } = readOptionalConfig(context);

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
          slot(raw, 'core-discipline', coreDiscipline),
          'design-playbook',
          designPlaybookBody,
        );
        files['SKILL.md'] = { text: rendered };
        Object.assign(files, sharedDesignSupport, sharedPrinciples);
      } else if (skillName === 'dev-arena') {
        const raw = await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
        const arenaCompatibility = isGeneric
          ? '通用 Agent Skills 产物，依赖可用的 spawn-subagent；不依赖 AW 托管外部执行器配置。'
          : 'AW 支持的宿主，依赖可用的 spawn-subagent；跨平台候选池由本插件及 agent-subagent 配置共同决定。';
        const candidatesText = renderPoolBlock(arenaCandidates, {
          generic: isGeneric,
          poolIntro: '专属竞争候选池（交由 `spawn-subagent` 按当前策略择优 2–3 席）：',
        });
        const judgeText = renderPoolBlock(arenaJudgeCandidates, {
          generic: isGeneric,
          poolIntro: '专属裁判候选池（交由 `spawn-subagent` 按当前策略选 1 席并优先避开 Phase B 参赛家族）：',
        });
        files['SKILL.md'] = {
          text: optionalBlockSlot(
            optionalBlockSlot(slot(raw, 'compatibility', arenaCompatibility), 'arena-candidates', candidatesText),
            'arena-judge-candidates',
            judgeText,
          ),
        };
      } else if (skillName === 'dev-review') {
        const skillRaw = await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
        const reviewCompatibility = isGeneric
          ? '通用 Agent Skills 产物；独立视角审查与对抗实测破防依赖可用的 spawn-subagent，不依赖 AW 托管外部执行器配置。'
          : 'AW 支持的宿主；独立视角审查与对抗实测破防依赖可用的 spawn-subagent，审查候选池由本插件及 agent-subagent 配置共同决定。';
        const independentText = renderPoolBlock(reviewCandidates, {
          generic: isGeneric,
          poolIntro: '专属审查候选池（交由 `spawn-subagent` 按当前策略择优 1 席）：',
        });
        files['SKILL.md'] = {
          text: optionalBlockSlot(slot(skillRaw, 'compatibility', reviewCompatibility), 'review-independent-routing', independentText),
        };
        const refPath = 'references/adversarial-interrogate.md';
        const raw = await readFile(path.join(skillRoot, refPath), 'utf8');
        const adversarialText = renderPoolBlock(reviewCandidates, {
          generic: isGeneric,
          poolIntro: '专属审查候选池（交由 `spawn-subagent` 按当前策略择优 2 席）：',
        });
        files[refPath] = { text: optionalBlockSlot(raw, 'review-adversarial-routing', adversarialText) };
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
