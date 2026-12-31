import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(path.join(root, '.agents-plugin/plugin.json'), 'utf8'));
const isBuiltBundle = Boolean(process.env.AW_PLUGIN_SOURCE_ROOT);
const sourceRoot = process.env.AW_PLUGIN_SOURCE_ROOT ?? root;
const sourceManifest = isBuiltBundle
  ? JSON.parse(await readFile(path.join(sourceRoot, '.agents-plugin/plugin.json'), 'utf8'))
  : manifest;

const platforms = ['codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic'];
const manualSkills = [
  'dev-workflow', 'dev-research', 'dev-design', 'dev-implement',
  'dev-retro', 'dev-guard-author', 'dev-handoff', 'dev-pr', 'dev-verify-author', 'dev-formal-verify-author',
];
const skillNames = [
  ...manualSkills,
  'dev-debug', 'dev-architect', 'dev-tdd', 'dev-review', 'dev-verify', 'dev-benchmark',
];
const skillLicenses = {
  'dev-workflow': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-research': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-design': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-implement': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-retro': ['LICENSE.matt-skills.txt', 'LICENSE.pstack.txt'],
  'dev-guard-author': ['LICENSE.pstack.txt'],
  'dev-handoff': ['LICENSE.matt-skills.txt'],
  'dev-pr': [],
  'dev-verify-author': ['LICENSE.pstack.txt'],
  'dev-formal-verify-author': ['LICENSE.pstack.txt'],
  'dev-debug': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-architect': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-tdd': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-review': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-verify': ['LICENSE.pstack.txt'],
  'dev-benchmark': ['LICENSE.pstack.txt'],
};

async function collectFiles(directory, relative = '', result = {}) {
  for (const entry of (await readdir(path.join(directory, relative), { withFileTypes: true }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
    const child = relative ? path.posix.join(relative, entry.name) : entry.name;
    if (entry.isDirectory()) {
      await collectFiles(directory, child, result);
    } else if (entry.isFile()) {
      result[child] = await readFile(path.join(directory, child), 'utf8');
    }
  }
  return result;
}

function fieldValue(text, name) {
  // The isolated plugin test bundle has no YAML dependency. Read only metadata scalars.
  const lines = text.replace(/\r?\n$/u, '').split(/\r?\n/u);
  const index = lines.findIndex((line) => line.trimStart().startsWith(`${name}:`));
  if (index < 0) return undefined;
  const indent = lines[index].search(/\S/u);
  const header = lines[index].slice(indent + name.length + 1).trim();
  const block = /^([>|])([+-]?)(?:\s+#.*)?$/u.exec(header);
  let value = block ? '' : header;
  let breaks = value ? 1 : 0;
  let indented = false;
  let padding;
  for (const line of lines.slice(index + 1)) {
    if (!line.trim()) {
      breaks++;
      continue;
    }
    const depth = line.search(/\S/u);
    if (depth <= indent) break;
    padding ??= depth;
    const part = block ? line.slice(padding) : line.trim();
    // Fold only between ordinary lines. Literal blocks and indented examples retain breaks.
    const fold = block?.[1] !== '|' && value && !indented && !part.startsWith(' ');
    value += fold && breaks === 1 ? ' ' : '\n'.repeat(fold ? breaks - 1 : breaks);
    value += part;
    indented = part.startsWith(' ');
    breaks = 1;
  }
  if (block) {
    if (block[2] === '+') return value + '\n'.repeat(breaks);
    return value && block[2] !== '-' ? value + '\n' : value;
  }
  const scalar = value.trim();
  if (scalar.startsWith('"')) return JSON.parse(scalar);
  return scalar.replace(/^'(.*)'$/u, '$1');
}

function yamlSection(text, name) {
  return text.match(new RegExp(`^${name}:\\s*\\r?\\n((?:[ \\t]+[^\\r\\n]*\\r?\\n?)+)`, 'mu'))?.[1] ?? '';
}

test('counts decoded multiline descriptions in UTF-8 without including the next field', () => {
  const folded = fieldValue('description: >-\n  检查\n  UI\ncompatibility: local', 'description');
  assert.equal(Buffer.byteLength(folded), Buffer.byteLength('检查 UI'));
  assert.equal(folded, '检查 UI');
  assert.equal(fieldValue('description: |\r\n  检查\r\n  UI\r\nname: other', 'description'), '检查\nUI\n');
  assert.equal(fieldValue('description: 检查\n  UI\nname: other', 'description'), '检查 UI');
  assert.equal(fieldValue('description: >+\n  one\n  two\n    code\n\nname: other', 'description'), 'one two\n  code\n\n');
});

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u;
const DENSE_PARAGRAPH_SEPARATOR_RE = /\r?\n(?:[ \t]*\r?\n|(?=[ \t]*(?:[-*+] |\d+[.)] |[|>#])))/gu;
const DENSE_PARAGRAPH_MARKER_RE = /若|如果|当|仅|除非|否则|且|或|禁止|严禁|必须|须|不得|；|——/gu;
const DENSE_PARAGRAPH_MAX_BYTES = 650;
const DENSE_PARAGRAPH_MIN_MARKERS = 10;
const TOP_LEVEL_DOC_FILES = Object.freeze(['README.md', 'docs/agent-guide.md']);
const DENSE_PARAGRAPH_BASELINE_FILE = 'plugins/dev-workflow/scripts/bundle-contract.test.mjs';
const DENSE_PARAGRAPH_BASELINE = Object.freeze({
  'dev-debug/README.md': 1,
  'dev-formal-verify-author/SKILL.md': 2,
});

function findBaselineLineMap(sourceText) {
  const lines = sourceText.split(/\r?\n/u);
  const startIdx = lines.findIndex((entry) => entry.includes('const DENSE_PARAGRAPH_BASELINE = Object.freeze({'));
  const entryLines = new Map();
  if (startIdx < 0) return { declarationLine: undefined, entryLines };
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (/^\s*\}\);/u.test(lines[i])) break;
    const match = /^\s*['"]([^'"]+)['"]\s*:/u.exec(lines[i]);
    if (match) entryLines.set(match[1], i + 1);
  }
  return { declarationLine: startIdx + 1, entryLines };
}

const DENSE_PARAGRAPH_BASELINE_LINES = findBaselineLineMap(await readFile(fileURLToPath(import.meta.url), 'utf8'));
const DENSE_PARAGRAPH_BASELINE_LOCATION = DENSE_PARAGRAPH_BASELINE_LINES.declarationLine
  ? `${DENSE_PARAGRAPH_BASELINE_FILE}:${DENSE_PARAGRAPH_BASELINE_LINES.declarationLine} (DENSE_PARAGRAPH_BASELINE)`
  : `${DENSE_PARAGRAPH_BASELINE_FILE} (DENSE_PARAGRAPH_BASELINE)`;

function countNewlines(text) {
  return (text.match(/\r?\n/gu) ?? []).length;
}

function findDenseParagraphs(content) {
  const fmMatch = FRONTMATTER_RE.exec(content);
  const frontmatter = fmMatch ? fmMatch[0] : '';
  const body = fmMatch ? content.slice(frontmatter.length) : content;
  let line = countNewlines(frontmatter) + 1;
  let cursor = 0;
  const findings = [];
  const inspectChunk = (rawChunk) => {
    const leadingBlank = rawChunk.match(/^(?:[ \t]*\r?\n)+/u)?.[0] ?? '';
    const startLine = line + countNewlines(leadingBlank);
    const paragraph = (leadingBlank ? rawChunk.slice(leadingBlank.length) : rawChunk).replace(/(?:\r?\n)+$/u, '');
    const bytes = Buffer.byteLength(paragraph);
    if (bytes <= DENSE_PARAGRAPH_MAX_BYTES) return;
    const markers = paragraph.match(DENSE_PARAGRAPH_MARKER_RE)?.length ?? 0;
    if (markers < DENSE_PARAGRAPH_MIN_MARKERS) return;
    const preview = [...paragraph.trim().replace(/\s+/gu, ' ')].slice(0, 36).join('');
    findings.push({ line: startLine, bytes, markers, preview });
  };
  for (const match of body.matchAll(DENSE_PARAGRAPH_SEPARATOR_RE)) {
    const rawChunk = body.slice(cursor, match.index);
    inspectChunk(rawChunk);
    line += countNewlines(rawChunk) + countNewlines(match[0]);
    cursor = match.index + match[0].length;
  }
  inspectChunk(body.slice(cursor));
  return findings;
}

function evaluateDenseParagraphRatchet(
  outputs,
  baseline = DENSE_PARAGRAPH_BASELINE,
  {
    topLevelDocs = {},
    baselineLocation = DENSE_PARAGRAPH_BASELINE_LOCATION,
    baselineFile = DENSE_PARAGRAPH_BASELINE_FILE,
    baselineLines = DENSE_PARAGRAPH_BASELINE_LINES,
  } = {},
) {
  const actualCounts = new Map();
  const findings = [];
  for (const relPath of Object.keys(topLevelDocs).sort()) {
    if (!relPath.endsWith('.md')) continue;
    const hits = findDenseParagraphs(topLevelDocs[relPath]);
    if (hits.length > 0) {
      actualCounts.set(relPath, hits);
      for (const hit of hits) findings.push({ file: relPath, ...hit });
    }
  }
  for (const skillName of Object.keys(outputs).sort()) {
    const files = outputs[skillName];
    for (const file of Object.keys(files).sort()) {
      if (!file.endsWith('.md')) continue;
      const key = `${skillName}/${file}`;
      const hits = findDenseParagraphs(files[file]);
      if (hits.length > 0) {
        actualCounts.set(key, hits);
        for (const hit of hits) findings.push({ file: key, ...hit });
      }
    }
  }
  const allKeys = [...new Set([...actualCounts.keys(), ...Object.keys(baseline)])].sort();
  const violations = [];
  const staleEntries = [];
  for (const key of allKeys) {
    const hits = actualCounts.get(key) ?? [];
    const actual = hits.length;
    const expected = Object.hasOwn(baseline, key) ? baseline[key] : 0;
    if (actual > expected) {
      violations.push({ file: key, actual, expected, findings: hits });
    } else if (actual < expected) {
      staleEntries.push({ file: key, actual, expected });
    }
  }
  const lines = [];
  if (violations.length > 0) {
    lines.push(`[dense-paragraph-ratchet] 新增或超出基线的高密度法条长句（静态组装 Markdown + 顶层文档 ${TOP_LEVEL_DOC_FILES.join(' / ')}，未含安装期动态 {{aw.fragment:*}} 展开；单段 UTF-8 > ${DENSE_PARAGRAPH_MAX_BYTES} 字节且条件标记 ≥ ${DENSE_PARAGRAPH_MIN_MARKERS}）：`);
    for (const item of violations) {
      for (const hit of item.findings) {
        lines.push(`  - ${item.file}:${hit.line}  ${hit.bytes} 字节  ${hit.markers} 标记  (actual=${item.actual}, baseline=${item.expected})  ${hit.preview}…`);
      }
    }
    lines.push('替代做法：按触发条件拆分为短子项或表格、删减同义括号补丁，或将机械规则下沉为确定性脚本/静态检查（严禁继续堆叠高密度单段）。');
    lines.push(`基线位置：${baselineLocation}（存量基线只减不增，顶层文档零容忍，禁止上调基线掩盖新增违规）。`);
  }
  if (staleEntries.length > 0) {
    lines.push('[dense-paragraph-ratchet] 检测到陈旧基线（历史存量已减少，须同步缩减基线以保持单调收敛）：');
    for (const item of staleEntries) {
      const entryLine = baselineLines.entryLines.get(item.file) ?? baselineLines.declarationLine;
      const entryRef = entryLine ? `${baselineFile}:${entryLine}` : baselineFile;
      lines.push(`  - ${entryRef}  ${item.file}  actual=${item.actual}, baseline=${item.expected}`);
    }
    lines.push(`修复指引：请同步更新 ${baselineLocation}，将上述条目的基线计数下调至 actual（归零时直接删除该键）。`);
  }
  return {
    ok: violations.length === 0 && staleEntries.length === 0,
    violations,
    staleEntries,
    findings,
    message: lines.join('\n'),
  };
}

test('dense paragraph ratchet strips YAML frontmatter, preserves 1-based line offsets, and flags new violations and stale baselines', () => {
  const denseBody = '若任务触发边界条件，或当存在冲突且未确认时，必须先核对输入；如果发现异常或缺失，禁止静默忽略，严禁跳过校验，否则不得继续执行——仅在人工确认后才可推进；若仍无法满足要求，必须中止并说明原因，禁止猜测或绕过规则，且不得覆盖既有数据，除非显式授权——否则须保留现场并立即汇报全部上下文、冲突详情与约束条件以便后续人工复核，严禁继续写入或修改任何受保护目录与共享状态文件，若跨模块状态不一致或当外部依赖未就绪时必须立即暂停并输出完整诊断信息。';
  assert.ok(Buffer.byteLength(denseBody) > 650, 'fixture body must exceed 650 UTF-8 bytes');

  // 1. Dense YAML frontmatter must be ignored, while body dense paragraph reports exact 1-based line offset.
  const docWithFrontmatter = [
    '---',
    'name: sample-skill',
    `description: ${denseBody}`,
    '---',
    '',
    '# Sample',
    '',
    denseBody,
  ].join('\n');
  const findings = findDenseParagraphs(docWithFrontmatter);
  assert.equal(findings.length, 1, 'frontmatter must be stripped before dense paragraph scanning');
  assert.equal(findings[0].line, 8, 'body paragraph start line must include stripped frontmatter lines');
  assert.ok(findings[0].bytes > 650);
  assert.ok(findings[0].markers >= 10);

  // 2. New dense paragraph violation fails with file:line, bytes, markers, and fix guidance.
  const newViolationResult = evaluateDenseParagraphRatchet(
    { 'sample-skill': { 'SKILL.md': docWithFrontmatter } },
    {},
  );
  assert.equal(newViolationResult.ok, false, 'new dense paragraph must fail ratchet');
  assert.equal(newViolationResult.violations.length, 1);
  assert.match(newViolationResult.message, /sample-skill\/SKILL\.md:8/u);
  assert.match(newViolationResult.message, /\d+ 字节/u);
  assert.match(newViolationResult.message, /\d+ 标记/u);
  assert.match(newViolationResult.message, /拆分|下沉/u);

  // 2b. Top-level README.md and docs/agent-guide.md are zero-tolerance and report exact file:line, bytes, markers, and guidance.
  const topLevelViolationResult = evaluateDenseParagraphRatchet(
    {},
    {},
    {
      topLevelDocs: {
        'README.md': `# Readme\n\n${denseBody}\n`,
        'docs/agent-guide.md': `# Guide\n\nintro\n\n${denseBody}\n`,
      },
    },
  );
  assert.equal(topLevelViolationResult.ok, false, 'dense paragraphs in top-level README.md / docs/agent-guide.md must fail ratchet');
  assert.equal(topLevelViolationResult.violations.length, 2);
  assert.match(topLevelViolationResult.message, /README\.md:3\s+\d+ 字节\s+\d+ 标记\s+\(actual=1, baseline=0\)/u);
  assert.match(topLevelViolationResult.message, /docs\/agent-guide\.md:5\s+\d+ 字节\s+\d+ 标记\s+\(actual=1, baseline=0\)/u);
  assert.match(topLevelViolationResult.message, /拆分|下沉/u);

  const topLevelCleanResult = evaluateDenseParagraphRatchet(
    {},
    {},
    {
      topLevelDocs: {
        'README.md': '# Readme\n\n短句说明。\n',
        'docs/agent-guide.md': '# Guide\n\n短句指南。\n',
      },
    },
  );
  assert.equal(topLevelCleanResult.ok, true, 'clean top-level docs must pass ratchet');

  // 3. Stale baseline (actual < baseline) fails and names exact baseline entry file:line (not declarationLine).
  for (const key of Object.keys(DENSE_PARAGRAPH_BASELINE)) {
    assert.ok(
      Number.isInteger(DENSE_PARAGRAPH_BASELINE_LINES.entryLines.get(key)),
      `baseline line map must resolve exact line for ${key}`,
    );
  }
  const staleResult = evaluateDenseParagraphRatchet(
    { 'dev-debug': { 'README.md': '# Clean\n\n短句说明。\n' } },
    { 'dev-debug/README.md': 1 },
    {
      baselineLines: {
        declarationLine: 113,
        entryLines: new Map([['dev-debug/README.md', 420]]),
      },
    },
  );
  assert.equal(staleResult.ok, false, 'stale baseline must fail ratchet');
  assert.equal(staleResult.staleEntries.length, 1);
  assert.match(
    staleResult.message,
    /plugins\/dev-workflow\/scripts\/bundle-contract\.test\.mjs:420  dev-debug\/README\.md  actual=0, baseline=1/u,
  );
  assert.match(staleResult.message, /DENSE_PARAGRAPH_BASELINE/u);
  assert.match(staleResult.message, /下调至 actual/u);

  // 4. A 4-dash line (`----`) must NOT terminate YAML frontmatter and swallow body paragraphs.
  const docWithFourDash = ['---', '', denseBody, '----', ''].join('\n');
  const fourDashHits = findDenseParagraphs(docWithFourDash);
  assert.equal(fourDashHits.length, 1, '---- must not be treated as YAML frontmatter closing delimiter');
  assert.equal(fourDashHits[0].line, 3);

  // 5. Trailing LF / CRLF on the final 650-byte paragraph must not trigger a false positive.
  const markerSeed = '若或且仅除非否则禁止严禁必须须不得；——';
  const exact650 = markerSeed + 'a'.repeat(DENSE_PARAGRAPH_MAX_BYTES - Buffer.byteLength(markerSeed));
  assert.equal(Buffer.byteLength(exact650), DENSE_PARAGRAPH_MAX_BYTES);
  assert.deepEqual(findDenseParagraphs(`${exact650}\n`), [], '650B final paragraph + LF must not false-positive');
  assert.deepEqual(findDenseParagraphs(`${exact650}\r\n`), [], '650B final paragraph + CRLF must not false-positive');
  assert.equal(findDenseParagraphs(`${exact650}b\n`).length, 1, '651B final paragraph + LF must still fail');
});

function assertMetadata(skillName, files, isGeneric) {
  const frontmatter = files['SKILL.md']?.match(/^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/u)?.[1];
  assert.ok(frontmatter, skillName);
  assert.equal(fieldValue(frontmatter, 'name'), skillName);
  assert.ok(fieldValue(frontmatter, 'description'), skillName);
  assert.ok(fieldValue(frontmatter, 'compatibility'), skillName);
  assert.ok(fieldValue(yamlSection(frontmatter, 'metadata'), 'short-description'), skillName);
  const manual = manualSkills.includes(skillName);
  if (manual) {
    assert.equal(fieldValue(frontmatter, 'user-invocable'), 'true', skillName);
    assert.equal(fieldValue(frontmatter, 'disable-model-invocation'), 'true', skillName);
  } else {
    assert.notEqual(fieldValue(frontmatter, 'user-invocable'), 'false', skillName);
    assert.notEqual(fieldValue(frontmatter, 'disable-model-invocation'), 'true', skillName);
  }
  if (isGeneric) {
    assert.ok(!Object.keys(files).some((file) => file.startsWith('agents/')), skillName);
  } else {
    const metadata = files['agents/openai.yaml'];
    assert.ok(metadata, skillName);
    assert.equal(fieldValue(yamlSection(metadata, 'policy'), 'allow_implicit_invocation'), manual ? 'false' : 'true', skillName);
    const ui = yamlSection(metadata, 'interface');
    assert.match(fieldValue(ui, 'default_prompt') ?? '', new RegExp(`\\$${skillName}(?![a-z0-9-])`, 'u'), skillName);
    const description = fieldValue(ui, 'short_description');
    assert.ok(description?.trim() && [...description].length <= 64, skillName);
  }
}

function assertNoHardcodedModel(file, body) {
  // Static contract exception: hardcoded model names steer portable instructions and setup guides toward unavailable candidates; behavior test is not suitable because models consume this Markdown directly and explicit user pools may legitimately render the same names.
  assert.doesNotMatch(body, /\b(?:carbon|astra|neon|opus)\b/iu, file + ' contains a hardcoded model');
}

function assertSkillClosure(skillName, files) {
  assert.ok(Object.hasOwn(files, 'README.md'), skillName);
  const expectedLicenses = skillLicenses[skillName];
  assert.ok(Array.isArray(expectedLicenses), `missing license expectation for ${skillName}`);
  for (const licenseFile of expectedLicenses) {
    assert.ok(Object.hasOwn(files, licenseFile), `${skillName} missing ${licenseFile}`);
  }
  const actualLicenses = Object.keys(files).filter((file) => /^LICENSE\.[^/]+\.txt$/u.test(file)).sort();
  assert.deepEqual(actualLicenses, [...expectedLicenses].sort(), `${skillName} unexpected license set`);
  assert.ok(!Object.keys(files).some((file) => /^(?:evals|reports)\//u.test(file)), `${skillName} leaked author-only files`);
  for (const [name, body] of Object.entries(files)) {
    if (!name.endsWith('.md')) continue;
    assertNoHardcodedModel(`${skillName}/${name}`, body);
    const bytes = Buffer.byteLength(body);
    assert.ok(bytes <= 40_000, `${skillName}/${name} is ${bytes} UTF-8 bytes (limit 40000)`);
    if (!name.includes('/')) assert.ok(['SKILL.md', 'README.md'].includes(name), `${skillName}/${name}`);
    // Static contract exception: leaked template placeholders, retired config/CLI keys, host-specific product names, or removed Skill/path identifiers in built Skill bundles break portable hosts and direct models to nonexistent commands or files; behavior test is not suitable because static absence across all assembled markdown outputs cannot be exercised by runtime execution.
    assert.doesNotMatch(
      body,
      /<!--|@@[A-Z0-9_]+@@|\{\{aw\.include|\{\{aw\.agent:|--instructions-file|worker-instructions|workerProfile|arenaRunners|arenaCrossJudge|reviewAdversaries|diversityPolicy|(?:arena(?:Judge)?|review)Candidates/u,
      `${skillName}/${name}`,
    );
    assert.doesNotMatch(body, /\b(?:Antigravity|Codex|Claude)\b|inspect --executor native/u, `${skillName}/${name}`);
    if (name !== 'README.md') {
      // Static contract exception: shipped Skill instructions and subagent briefs are forwarded verbatim to external executors where attack phrasing ("尝试打穿"/"实测破防"/"破坏面") triggered cyberPolicy false-positive refusals; behavior test is not suitable because third-party provider content filters cannot be deterministically reproduced offline.
      assert.doesNotMatch(body, /尝试打穿|实测破防|破坏面/u, `${skillName}/${name}`);
      // Static contract exception: raw internal pool/routing config identifiers must not leak into shipped Skill markdown outside AW fragment bindings; behavior test is not suitable because static absence in assembled markdown is not exercised by runtime code.
      assert.doesNotMatch(
        body,
        /routing(?:Mode|Rules|Scope)|default(?:Pool|Candidates)|(?:arena(?:Judge)?|adversarialReview|review|verify)Pool|explicit-only/u,
        `${skillName}/${name}`,
      );
    }
    assert.doesNotMatch(body, /\n{3,}/u, `${skillName}/${name}`);
    // Static contract exception: retired Skill names, contract headings and paths in shipped markdown misroute models to deleted entries; behavior test is not suitable because static absence across all assembled markdown files cannot be proved by running scripts.
    assert.doesNotMatch(
      body,
      /\b(?:verify-project|measure-performance|author-project-verification|dev-correct|dev-worker|dev-build|dev-arena|dev-breakdown|dev-spec|dev-review-code|dev-review-spec|dev-review-loop|dev-simplify-code|dev-investigate|decision-shape|project-context|source-fidelity|decisions-template|shape-template|orchestrate-arena)\b|playbooks\/feature\.md|builds\/<round>\/work\.md|spec-preview\.html|Locked Contract|锁定契约/u,
      `${skillName}/${name}`,
    );
    for (const [, reference] of body.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)) {
      if (/^[a-z][a-z0-9+.-]*:/iu.test(reference) || reference.startsWith('#')) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), reference.split('#', 1)[0]));
      assert.ok(Object.hasOwn(files, target), `${skillName}/${name} -> ${reference}`);
    }
    for (const [, reference] of body.matchAll(/`((?:references|assets|principles|playbooks|scripts)\/[\w./-]+\.(?:md|mjs))`/gu)) {
      assert.ok(Object.hasOwn(files, reference), `${skillName}/${name} -> ${reference}`);
    }
  }
}

// Test Value Gate: public manifest profile, static assembly capabilities, and fragment bindings are consumed by AW and downstream plugins.
test('declares the pure-static 16-Skill dev-workflow manifest with verifyPool, reviewPool, adversarialReviewPool and static assembly', () => {
  assert.deepEqual(manifest.platforms, platforms);
  assert.deepEqual(manifest.dependencies, ['decision-kit', 'web-feedback', 'human-content', 'agent-subagent', 'agent-content-toolkit', 'agent-skill-toolkit']);
  assert.equal(manifest.interface.capabilities[0], 'Skills');
  assert.equal(manifest.interface.capabilities.length, 1);
  assert.equal(manifest.skills, './skills');
  assert.equal(manifest.artifacts, undefined);
  assert.equal(manifest.scripts?.artifacts, undefined);
  assert.equal(manifest.schemaVersion, 4);
  assert.equal(manifest.config.schemaVersion, 5);
  assert.deepEqual(Object.keys(manifest.config.fields).sort(), ['adversarialReviewPool', 'reviewPool', 'verifyPool']);
  assert.equal(sourceManifest.config.definitions, undefined);
  assert.deepEqual(Object.keys(sourceManifest.config.platforms ?? {}), []);

  for (const capability of [
    'aw.plugin-config-platform-only.v3',
    'aw.plugin-config-summary.v3',
    'aw.plugin-config-nested-object-variants.v1',
    'aw.plugin-config-nested-object-suggestions.v1',
    'aw.plugin-config-cross-plugin-ref.v1',
    'aw.artifact-fragments.v1',
    'aw.plugin-build-config.v1',
    'aw.skill-static-assembly.v1',
  ]) {
    assert.ok(manifest.requires.aw.capabilities.includes(capability), capability);
  }

  assert.deepEqual(sourceManifest.config.presentation.summaries, {
    poolSummary: { $ref: 'agent-subagent#/config/presentation/summaries/poolSummary' },
    candidateSummary: { $ref: 'agent-subagent#/config/presentation/summaries/candidateSummary' },
  });
  for (const [fieldName, expectedHint] of [
    ['verifyPool', 'standard'],
    ['reviewPool', 'strong'],
    ['adversarialReviewPool', 'frontier'],
  ]) {
    const field = sourceManifest.config.fields[fieldName];
    assert.equal(field.properties.scope.$ref, 'agent-subagent#/config/definitions/poolScope');
    assert.equal(field.properties.candidates.items.$ref, 'agent-subagent#/config/definitions/candidateEntry');
    assert.equal(field.properties.candidates.items.suggestions.hint, expectedHint);
    assert.deepEqual(field.properties.candidates.validation, { minItems: 1, maxItems: 16 });
    assert.equal(field.properties.candidates.required, true);
  }

  assert.deepEqual(Object.keys(manifest.fragments).sort(), ['review-adversarial', 'review-independent', 'verify-independent']);
  for (const [slotName, expectedConfigKeys, expectedPoolKey, expectedFallbackPoolKey, targetTier] of [
    ['verify-independent', ['verifyPool'], 'verifyPool', undefined, 'standard'],
    ['review-independent', ['reviewPool'], 'reviewPool', undefined, 'strong'],
    ['review-adversarial', ['adversarialReviewPool', 'reviewPool'], 'adversarialReviewPool', 'reviewPool', 'frontier'],
  ]) {
    assert.equal(manifest.fragments[slotName].plugin, 'agent-subagent');
    assert.equal(manifest.fragments[slotName].provider, 'candidate-pool');
    assert.deepEqual(manifest.fragments[slotName].configKeys, expectedConfigKeys);
    assert.equal(manifest.fragments[slotName].params.poolKey, expectedPoolKey);
    assert.equal(manifest.fragments[slotName].params.fallbackPoolKey, expectedFallbackPoolKey);
    assert.equal(manifest.fragments[slotName].params.targetTier, targetTier);
  }
  for (const unused of [
    'aw.plugin-config-set.v1',
    'aw.plugin-config-set-suggestions.v1',
    'aw.plugin-config-platform-only.v4',
    'aw.plugin-config-summary.v4',
  ]) {
    assert.ok(!manifest.requires.aw.capabilities.includes(unused), unused);
  }
  if (isBuiltBundle) {
    for (const field of Object.values(manifest.config.fields)) {
      const candidate = field.properties.candidates.items;
      assert.deepEqual(candidate.suggestions.targets, ['model', 'minEffort', 'maxEffort']);
      for (const bound of ['minEffort', 'maxEffort']) {
        const nativeBound = candidate.variants.cases.native.properties[bound];
        assert.equal(nativeBound.platformOnly, true);
        assert.equal(nativeBound.suggestions.provider, 'executor-effort');
        assert.equal(nativeBound.suggestions.plugin, 'agent-subagent');
        assert.deepEqual(nativeBound.suggestions.dependsOn, ['executor', 'model']);
      }
    }
  }
  assert.equal(manifest.fragments['verify-independent'].params.noneEnding, '。');
  assert.equal(manifest.fragments['review-independent'].params.noneEnding, '。');
  assert.equal(manifest.fragments['review-adversarial'].params.indent, 3);
  assert.equal(manifest.fragments['review-adversarial'].params.noneEnding, '。');
  // Wave 1: retire the source-edit ban only after its file-diff-scope Eval catches a bad sample and passes.
  // Static contract exception: fragment instructions reach verify workers directly; behavior test is not suitable because model compliance cannot be exercised offline.
  assert.match(manifest.fragments['verify-independent'].params.roleSuffix, /严禁修改产品源码/u);
  assert.doesNotMatch(manifest.fragments['review-independent'].params.effortGuidance, /\b(?:high|xhigh)\b/iu);
  assert.doesNotMatch(manifest.fragments['review-adversarial'].params.effortGuidance, /\b(?:high|xhigh)\b/iu);

  assert.deepEqual(sourceManifest.buildConfig.runtimeExports, [
    {
      name: 'feedback-backlog-protocol',
      source: './shared/references/feedback-backlog.md',
      requires: { aw: { capabilities: [] } },
    },
    {
      name: 'feedback-backlog-cli',
      source: './shared/scripts/backlog.mjs',
      requires: { aw: { capabilities: [] } },
    },
  ]);
  assert.deepEqual(Object.keys(sourceManifest.buildConfig.skillIncludes).sort(), [
    'core-rules', 'decision-gate', 'design-playbook', 'gate-a-policy', 'implement-playbook', 'implementer-delegation', 'precheck-triage', 'principles-design', 'principles-execution', 'research-playbook', 'retro-playbook', 'review-evidence-severity',
  ]);
  assert.deepEqual(sourceManifest.buildConfig.skillIncludes['decision-gate'], {
    source: './shared/decision-gate.md',
  });
  assert.deepEqual(sourceManifest.buildConfig.skillIncludes['precheck-triage'], {
    source: './shared/precheck-triage.md',
  });
  if (isBuiltBundle) {
    assert.equal(manifest.buildConfig?.skillIncludes, undefined);
    assert.equal(manifest.buildConfig?.skillRuntimeFiles, undefined);
  }
});

const coreRules = (await readFile(path.join(sourceRoot, 'shared/core-rules.md'), 'utf8')).trimEnd();
const principlesDesign = (await readFile(path.join(sourceRoot, 'shared/principles-design.md'), 'utf8')).trimEnd();
const principlesExecution = (await readFile(path.join(sourceRoot, 'shared/principles-execution.md'), 'utf8')).trimEnd();
const allPrinciplesSection = `${principlesDesign}\n${principlesExecution}`;
const designPrincipleFiles = (await readdir(path.join(sourceRoot, 'shared/principles/design')))
  .map((name) => `principles/${name}`).sort();
const executionPrincipleFiles = (await readdir(path.join(sourceRoot, 'shared/principles/execution')))
  .map((name) => `principles/${name}`).sort();
const allPrincipleFiles = [...designPrincipleFiles, ...executionPrincipleFiles].sort();
const sharedResearch = await readFile(path.join(sourceRoot, 'shared/research/playbooks/research.md'), 'utf8');
const sharedDesign = await readFile(path.join(sourceRoot, 'shared/design/playbooks/design.md'), 'utf8');
const sharedImplement = await readFile(path.join(sourceRoot, 'shared/implement/playbooks/implement.md'), 'utf8');
const sharedImplementerDelegation = (await readFile(path.join(sourceRoot, 'shared/implement/implementer-delegation.md'), 'utf8')).trimEnd();
const sharedRetro = await readFile(path.join(sourceRoot, 'shared/retro/playbooks/retro.md'), 'utf8');
const sharedBacklog = await readFile(path.join(sourceRoot, 'shared/references/feedback-backlog.md'), 'utf8');
const sharedStaticGuardContract = await readFile(path.join(sourceRoot, 'shared/references/static-guard-contract.md'), 'utf8');
const sharedRuntimeInvariants = await readFile(path.join(sourceRoot, 'shared/references/runtime-invariants.md'), 'utf8');
const sourceTestingLadder = await readFile(path.join(sourceRoot, 'skills/dev-tdd/references/testing-ladder.md'), 'utf8');

function reportContextSize(outputs, topLevelDocs = {}) {
  const core = ['dev-workflow', 'dev-design', 'dev-implement', 'dev-retro', 'dev-review', 'dev-verify'];
  // A design-to-delivery run follows the workflow playbooks, without loading the standalone entries again.
  const route = [
    'dev-workflow/SKILL.md',
    'dev-workflow/references/workspace.md',
    'dev-workflow/playbooks/design.md',
    'dev-workflow/assets/spec-template.md',
    'dev-workflow/playbooks/implement.md',
    'dev-workflow/assets/implementer-instructions.md',
    'dev-verify/SKILL.md',
    'dev-review/SKILL.md',
  ];
  const report = ['dev-workflow 体量看板（UTF-8 字节，静态组装产物，未含动态 {{aw.fragment:*}} 展开）', '1. 自动触发常驻 description'];
  let residentBytes = 0;
  for (const name of skillNames) {
    if (manualSkills.includes(name)) continue;
    const description = fieldValue(outputs[name]['SKILL.md'], 'description');
    const bytes = Buffer.byteLength(description);
    report.push(`  ${name}  ${bytes}`);
    residentBytes += bytes;
  }
  report.push(`  合计  ${residentBytes}`, '2. 核心入口（独立加载）');
  for (const name of core) {
    report.push(`  ${name}/SKILL.md  ${Buffer.byteLength(outputs[name]['SKILL.md'])}`);
  }
  report.push('3. 主干 8 文件串联下界（设计到交付，外派实现 + 独立验审路线）');
  let routeBytes = 0;
  for (const file of route) {
    const [name, ...parts] = file.split('/');
    const bytes = Buffer.byteLength(outputs[name][parts.join('/')]);
    report.push(`  ${file}  ${bytes}`);
    routeBytes += bytes;
  }
  const ratchet = evaluateDenseParagraphRatchet(outputs, DENSE_PARAGRAPH_BASELINE, { topLevelDocs });
  const baselineTotal = Object.values(DENSE_PARAGRAPH_BASELINE).reduce((sum, count) => sum + count, 0);
  const topLevelSummary = Object.keys(topLevelDocs)
    .sort()
    .map((relPath) => `${relPath} (${Buffer.byteLength(topLevelDocs[relPath])} B)`)
    .join(', ');
  report.push(
    `  合计  ${routeBytes}`,
    `4. 高密度长句棘轮（静态组装 skills/**/*.md + 顶层文档 ${TOP_LEVEL_DOC_FILES.join(' / ')}，未含安装期动态 {{aw.fragment:*}} 展开；正文段落 > ${DENSE_PARAGRAPH_MAX_BYTES} 字节且条件标记 ≥ ${DENSE_PARAGRAPH_MIN_MARKERS}，已剥离 YAML frontmatter）`,
  );
  if (topLevelSummary) {
    report.push(`  顶层文档扫描：${topLevelSummary}`);
  }
  for (const hit of ratchet.findings) {
    report.push(`  ${hit.file}:${hit.line}  ${hit.bytes} 字节  ${hit.markers} 标记  ${hit.preview}…`);
  }
  report.push(`  共 ${ratchet.findings.length} 段（冻结基线 ${baselineTotal} 段，顶层文档零容忍，状态：${ratchet.ok ? 'PASS' : 'FAIL'}）`);
  console.log(report.join('\n'));
}

if (isBuiltBundle) {
  // Resolve the provider from the source checkout, outside the isolated test bundle.
  const requireFromSource = createRequire(path.join(sourceRoot, 'package.json'));
  const { renderCandidatePoolFragment } = requireFromSource('../agent-subagent/scripts/lib/candidate-pool-render.mjs');

  for (const scope of ['strict', 'prefer']) {
    test(`dev-review renders isolated ${scope} review and prefer adversarial pools`, async t => {
      const repo = path.resolve(sourceRoot, '../..');
      const cwd = await mkdtemp(path.join(await realpath(os.tmpdir()), 'aw-review-pools-'));
      t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
      const reviewPool = { scope, candidates: [{ executor: 'codex', model: 'gpt-5.4' }] };
      const adversarialReviewPool = { scope: 'prefer', candidates: [{ executor: 'claude', model: 'opus' }] };
      await writeFile(path.join(cwd, 'cfg.json'), JSON.stringify({
        'agent-subagent': {
          subagentCommands: [{ key: 'codex', adapter: 'codex' }, { key: 'claude', adapter: 'claude-code' }],
        },
        'dev-workflow': { reviewPool, adversarialReviewPool },
      }));
      const result = spawnSync(process.execPath, [
        path.join(repo, 'packages/cli/dist/index.js'), 'dev', 'review', 'prepare', sourceRoot,
        '--workspace-root', repo, '--platform', 'codex', '--scope', 'user', '--skill', 'dev-review',
        '--config', 'cfg.json', '--out', path.join(cwd, 'out'), '--json',
      ], { cwd, encoding: 'utf8' });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const [skill] = JSON.parse(result.stdout).data.skills;
      for (const [file, pool] of [
        ['SKILL.md', reviewPool],
        ['references/adversarial-interrogate.md', adversarialReviewPool],
      ]) {
        const body = await readFile(path.join(skill.finalPath, file), 'utf8');
        const candidates = [...body.matchAll(/^\s*\|\s*\d+\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|/gmu)]
          .map(([, executor, model]) => ({ executor, model }));
        assert.deepEqual(candidates, pool.candidates, file);
        assert.deepEqual(body.match(/`scope: [a-z]+`/gu), [`\`scope: ${pool.scope}\``], file);
        // Static contract exception: a contradictory fallback instruction can bypass a strict pool; behavior test is not suitable because the model itself enforces this boundary from the rendered fragment.
        assert.deepEqual(body.match(/仅限池内|缺口回落基座/gu), [pool.scope === 'strict' ? '仅限池内' : '缺口回落基座'], file);
      }
    });
  }

  const sharedGateAPolicy = (await readFile(path.join(sourceRoot, 'shared/implement/gate-a-policy.md'), 'utf8')).trimEnd();
  const topLevelDocs = Object.fromEntries(
    await Promise.all(
      TOP_LEVEL_DOC_FILES.map(async (relPath) => [relPath, await readFile(path.join(root, relPath), 'utf8')]),
    ),
  );
  test('top-level docs exclude hardcoded model names', () => {
    for (const [file, body] of Object.entries(topLevelDocs)) assertNoHardcodedModel(file, body);
  });
  for (const [label, skillsRoot, isGeneric] of [
    ['canonical', path.join(root, 'skills'), false],
    ['generic', path.join(root, 'generic/skills'), true],
  ]) {
    const entries = (await readdir(skillsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const outputs = {};
    for (const name of entries) outputs[name] = await collectFiles(path.join(skillsRoot, name));
    const workflow = outputs['dev-workflow'];
    const research = outputs['dev-research'];
    const design = outputs['dev-design'];
    const implement = outputs['dev-implement'];
    const retro = outputs['dev-retro'];

    if (!isGeneric) {
      test('reports description, assembled entry and workflow bytes with dense paragraph ratchet status', () => {
        reportContextSize(outputs, topLevelDocs);
      });
    }

    test(`${label}: enforces self-shrinking dense paragraph ratchet across static assembled Skill markdown and top-level docs (excluding install-time dynamic {{aw.fragment:*}} expansion)`, () => {
      // Static contract exception: overly dense conditional markdown paragraphs (> 650 UTF-8 bytes and >= 10 conditional markers) in static assembled Skill markdown and top-level plugin docs (README.md, docs/agent-guide.md; excluding install-time dynamic {{aw.fragment:*}} expansion) degrade agent instruction compliance across shipped Skills and agent guides; behavior test is not suitable because offline deterministic tests cannot measure LLM reading comprehension degradation across all assembled markdown files.
      const ratchet = evaluateDenseParagraphRatchet(outputs, DENSE_PARAGRAPH_BASELINE, { topLevelDocs });
      assert.equal(ratchet.ok, true, `[${label}]\n${ratchet.message}`);
    });

    for (const [slot, skill, file] of [
      ['verify-independent', 'dev-verify', 'SKILL.md'],
      ['review-independent', 'dev-review', 'SKILL.md'],
      ['review-adversarial', 'dev-review', 'references/adversarial-interrogate.md'],
    ]) {
      test(`${label}: checks dense paragraphs after expanding ${slot}`, () => {
        const template = outputs[skill][file];
        const placeholder = `{{aw.fragment:${slot}}}`;
        // Static contract exception: missing slots silently omit install-time instructions; behavior test is not suitable because the renderer receives only declared slots.
        assert.ok(template.includes(placeholder), `${skill}/${file} must contain ${placeholder}`);
        for (const scope of [undefined, 'prefer', 'strict']) {
          const pool = scope && { scope, candidates: [{ executor: 'native', model: 'gpt-5.4', useWhen: 'UI' }] };
          const fragment = renderCandidatePoolFragment({ pool, params: manifest.fragments[slot].params });
          const expanded = template.replaceAll(placeholder, () => fragment);
          // Static contract exception: dense conditions in installed instructions can obscure delegation limits; behavior test is not suitable because offline tests cannot measure model comprehension.
          assert.deepEqual(findDenseParagraphs(expanded), [], `${skill}/${file} ${slot} (${scope ?? 'empty'})`);
        }
      });
    }

    test(`${label}: built static bundle assembles all sixteen closed Skills with exact includes and projections`, async () => {
      assert.deepEqual(entries, [...skillNames].sort());
      for (const skillName of entries) {
        const files = outputs[skillName];
        assertMetadata(skillName, files, isGeneric);
        assertSkillClosure(skillName, files);
      }

      assert.equal(designPrincipleFiles.length, 11);
      assert.equal(executionPrincipleFiles.length, 5);
      assert.equal(allPrincipleFiles.length, 16);
      assert.ok(!Object.hasOwn(workflow, 'principles/subtract-before-adding.md'));

      const sharedDecisionGate = (await readFile(path.join(sourceRoot, 'shared/decision-gate.md'), 'utf8')).trimEnd();
      const sharedPrecheckTriage = (await readFile(path.join(sourceRoot, 'shared/precheck-triage.md'), 'utf8')).trimEnd();
      const precheckTriageTargets = [
        'dev-design/SKILL.md',
        'dev-implement/SKILL.md',
        'dev-workflow/SKILL.md',
      ];
      // Static contract exception: precheck-triage must be inlined exactly once into the 3 design/implement/workflow entrypoints from its single shared source and never duplicated inside playbooks/design.md or playbooks/implement.md; behavior test is not suitable because static include membership and deduplication across assembled Skills cannot be exercised by running scripts.
      const precheckTriageOccurrences = entries.flatMap((skillName) =>
        Object.entries(outputs[skillName]).flatMap(([fileName, body]) => {
          const count = body.split(sharedPrecheckTriage).length - 1;
          return Array.from({ length: count }, () => `${skillName}/${fileName}`);
        }),
      );
      assert.deepEqual(
        precheckTriageOccurrences,
        precheckTriageTargets,
        `${label}: precheck-triage must be inlined exactly once into dev-design, dev-implement, and dev-workflow SKILL.md without duplicating in playbooks`,
      );
      const decisionGateTargets = [
        'dev-design/SKILL.md',
        'dev-implement/SKILL.md',
        'dev-research/SKILL.md',
        'dev-retro/SKILL.md',
        'dev-workflow/SKILL.md',
      ];
      // Static contract exception: human decision-gate guidance must be statically inlined once into each of the 5 interactive top-level SKILL.md entrypoints and never leaked into auxiliary files (such as assets/implementer-instructions.md) or any file of the other 11 Skills (especially dev-review and dev-verify whose SKILL.md bodies are forwarded verbatim to isolated read-only subagents); behavior test is not suitable because static include membership and exclusion across all assembled files of all 16 Skills cannot be exercised by running scripts.
      const decisionGateOccurrences = entries.flatMap((skillName) =>
        Object.entries(outputs[skillName]).flatMap(([fileName, body]) => {
          const count = body.split(sharedDecisionGate).length - 1;
          return Array.from({ length: count }, () => `${skillName}/${fileName}`);
        }),
      );
      assert.deepEqual(
        decisionGateOccurrences,
        decisionGateTargets,
        `${label}: decision-gate must be inlined exactly once into the 5 interactive SKILL.md entrypoints with zero leakage into auxiliary files or the other 11 Skills`,
      );

      for (const name of ['dev-workflow', 'dev-implement', 'dev-retro']) {
        const body = outputs[name]['SKILL.md'];
        assert.equal(body.split(sharedGateAPolicy).length, 2, `${name} must inline shared gate-a-policy exactly once`);
        if (name !== 'dev-retro') {
          assert.ok(body.indexOf(sharedGateAPolicy) < body.indexOf(sharedImplementerDelegation), `${name} must place Gate A before delegation`);
        }
      }

      const researchBody = sharedResearch.replace(/^#[^\r\n]*\r?\n+/u, '').trimEnd();
      const researchBodyPos = research['SKILL.md'].indexOf(researchBody);
      const researchDecisionGatePos = research['SKILL.md'].indexOf(sharedDecisionGate);
      assert.ok(researchBodyPos >= 0, 'dev-research must inline shared research playbook');
      assert.ok(researchDecisionGatePos > researchBodyPos, 'dev-research must inline decision-gate after research playbook');
      assert.ok(research['SKILL.md'].trimEnd().endsWith(sharedDecisionGate), 'dev-research must keep decision-gate as the trailing H2 section');
      assert.ok(!Object.hasOwn(research, 'playbooks/research.md'), 'dev-research must not ship duplicate playbooks/research.md');
      assert.deepEqual(Object.keys(research).filter((name) => name.startsWith('principles/')), [], 'dev-research must not ship principles/');
      assert.deepEqual(Object.keys(research).filter((name) => name.startsWith('references/')), [], 'dev-research must not ship references/');
      assert.equal(workflow['playbooks/research.md'], sharedResearch);
      assert.equal(design['playbooks/research.md'], sharedResearch, 'dev-design playbooks/research.md mismatch');
      assert.equal(implement['playbooks/research.md'], sharedResearch, 'dev-implement playbooks/research.md mismatch');
      assert.doesNotMatch(
        sharedResearch,
        /`\.?\/?(?:playbooks\/research\.md|(?:references|principles)\/[\w./-]+\.md)(?:#[^`]+)?`|\(\.?\/?(?:playbooks\/research\.md|(?:references|principles)\/[\w./-]+\.md)(?:#[^)]+)?\)/u,
        'shared research.md must not self-reference playbooks/research.md, references/*.md, or principles/*.md (breaks dev-research closure)',
      );

      const workflowCorePos = workflow['SKILL.md'].indexOf(coreRules);
      const workflowDecisionGatePos = workflow['SKILL.md'].indexOf(sharedDecisionGate);
      const workflowPrinciplesHeadingPos = workflow['SKILL.md'].indexOf('## 跨阶段工程判据');
      const workflowPrinciplesPos = workflow['SKILL.md'].indexOf(allPrinciplesSection);
      assert.ok(workflowCorePos >= 0 && workflowPrinciplesHeadingPos > workflowCorePos && workflowPrinciplesPos > workflowPrinciplesHeadingPos, 'dev-workflow must inline shared core-rules before 16 principles');
      assert.ok(workflowDecisionGatePos > workflowCorePos + coreRules.length && workflowDecisionGatePos < workflowPrinciplesHeadingPos, 'dev-workflow must inline decision-gate after core-rules and before the principles H2 heading');
      assert.ok(workflow['SKILL.md'].slice(workflowCorePos + coreRules.length, workflowDecisionGatePos).trim().length > 0, 'dev-workflow must keep core-rules trailing rules before decision-gate');
      assert.ok(workflow['SKILL.md'].includes(sharedImplementerDelegation), 'dev-workflow must inline shared implementer-delegation');

      const implementBody = sharedImplement.replace(/^#[^\r\n]*\r?\n+/u, '').trimEnd();
      const implementCorePos = implement['SKILL.md'].indexOf(coreRules);
      const implementDecisionGatePos = implement['SKILL.md'].indexOf(sharedDecisionGate);
      const implementPrinciplesHeadingPos = implement['SKILL.md'].indexOf('## 跨阶段工程判据');
      const implementPrinciplesPos = implement['SKILL.md'].indexOf(allPrinciplesSection);
      const implementDelegationPos = implement['SKILL.md'].indexOf(sharedImplementerDelegation);
      const implementBodyPos = implement['SKILL.md'].indexOf(implementBody);
      assert.ok(implementCorePos >= 0 && implementPrinciplesHeadingPos > implementCorePos && implementPrinciplesPos > implementPrinciplesHeadingPos, 'dev-implement must inline shared core-rules before 16 principles');
      assert.ok(implementDecisionGatePos > implementCorePos + coreRules.length && implementDecisionGatePos < implementPrinciplesHeadingPos, 'dev-implement must inline decision-gate after core-rules and before the principles H2 heading');
      assert.ok(implement['SKILL.md'].slice(implementCorePos + coreRules.length, implementDecisionGatePos).trim().length > 0, 'dev-implement must keep core-rules trailing rules before decision-gate');
      assert.ok(implementDelegationPos > implementPrinciplesPos && implementBodyPos > implementDelegationPos, 'dev-implement must inline implementer-delegation between 16 principles and implement playbook');
      assert.ok(!Object.hasOwn(implement, 'playbooks/implement.md'));
      assert.equal(workflow['playbooks/implement.md'], sharedImplement);

      const retroBody = sharedRetro.replace(/^#[^\r\n]*\r?\n+/u, '').trimEnd();
      const retroDisciplinePos = retro['SKILL.md'].indexOf('## 核心纪律');
      const retroGateAPos = retro['SKILL.md'].indexOf(sharedGateAPolicy);
      const retroDecisionGatePos = retro['SKILL.md'].indexOf(sharedDecisionGate);
      const retroBodyPos = retro['SKILL.md'].indexOf(retroBody);
      assert.ok(retroDisciplinePos >= 0, 'dev-retro must contain tailored core discipline');
      assert.ok(retroGateAPos > retroDisciplinePos && retroDecisionGatePos > retroGateAPos + sharedGateAPolicy.length, 'dev-retro must inline decision-gate after gate-a-policy');
      assert.ok(retroBodyPos > retroDecisionGatePos, 'dev-retro must inline retro playbook after decision-gate');
      assert.ok(!retro['SKILL.md'].includes(allPrinciplesSection), 'dev-retro must not inline allPrinciplesSection');
      assert.ok(!retro['SKILL.md'].includes(principlesDesign), 'dev-retro must not inline principles-design');
      assert.ok(!retro['SKILL.md'].includes(principlesExecution), 'dev-retro must not inline principles-execution');
      assert.ok(!retro['SKILL.md'].includes('## 跨阶段工程判据'), 'dev-retro must not retain principles section heading');
      // Static contract exception: backlog and retro playbooks must link the materialized backlog CLI script and companion audit-agent-content Skill; behavior test is not suitable because static cross-reference presence in model-consumed markdown is not exercised by running the script alone.
      assert.ok(
        workflow['playbooks/backlog.md'].includes('scripts/backlog.mjs'),
        'backlog playbook must route reads and writes through scripts/backlog.mjs',
      );
      assert.ok(
        retro['SKILL.md'].includes('`audit-agent-content`') && workflow['playbooks/retro.md'].includes('`audit-agent-content`'),
        'retro §2.4 must point full-repo root-instruction audits to audit-agent-content',
      );
      assert.ok(!Object.hasOwn(retro, 'playbooks/retro.md'), 'dev-retro must not ship duplicate playbooks/retro.md');
      assert.ok(!Object.hasOwn(retro, 'playbooks/implement.md'), 'dev-retro must not project playbooks/implement.md');
      assert.ok(!Object.hasOwn(retro, 'assets/implementer-instructions.md'), 'dev-retro must not project implementer-instructions.md');
      assert.equal(workflow['playbooks/retro.md'], sharedRetro);

      const designBody = sharedDesign.replace(/^#[^\r\n]*\r?\n+/u, '').trimEnd();
      const designDisciplinePos = design['SKILL.md'].indexOf('## 核心纪律');
      const designDecisionGatePos = design['SKILL.md'].indexOf(sharedDecisionGate);
      const designPrinciplesHeadingPos = design['SKILL.md'].indexOf('## 设计期工程判据');
      const designPos = design['SKILL.md'].indexOf(designBody);
      const principlesPos = design['SKILL.md'].indexOf(principlesDesign);
      assert.ok(designDisciplinePos >= 0 && designPrinciplesHeadingPos > designDisciplinePos && principlesPos > designPrinciplesHeadingPos, 'dev-design must inline design-phase principles after core discipline');
      assert.ok(designDecisionGatePos > designDisciplinePos && designDecisionGatePos < designPrinciplesHeadingPos, 'dev-design must inline decision-gate between core discipline and the design principles H2 heading');
      assert.ok(designPos > principlesPos, 'dev-design must place design-phase principles before design stages');
      assert.ok(!Object.hasOwn(design, 'playbooks/design.md'));
      assert.equal(workflow['playbooks/design.md'], sharedDesign);

      assert.deepEqual(Object.keys(workflow).filter((name) => name.startsWith('principles/')).sort(), allPrincipleFiles);
      assert.deepEqual(Object.keys(implement).filter((name) => name.startsWith('principles/')).sort(), allPrincipleFiles);
      assert.deepEqual(Object.keys(retro).filter((name) => name.startsWith('principles/')), [], 'dev-retro must not project principles/');
      assert.deepEqual(Object.keys(design).filter((name) => name.startsWith('principles/')).sort(), designPrincipleFiles);
      for (const file of executionPrincipleFiles) {
        assert.ok(!Object.hasOwn(design, file), `dev-design must exclude execution-only ${file}`);
      }

      assert.deepEqual(
        Object.keys(workflow).filter((name) => name.startsWith('playbooks/')).sort(),
        [
          'playbooks/backlog.md',
          'playbooks/bug-fix.md',
          'playbooks/compose.md',
          'playbooks/design.md',
          'playbooks/eval.md',
          'playbooks/hillclimb.md',
          'playbooks/implement.md',
          'playbooks/perf.md',
          'playbooks/refactor.md',
          'playbooks/research.md',
          'playbooks/retro.md',
        ],
      );
      assert.deepEqual(
        Object.keys(design).filter((name) => name.startsWith('playbooks/')).sort(),
        ['playbooks/research.md'],
        'dev-design must project only playbooks/research.md under playbooks/',
      );
      assert.deepEqual(
        Object.keys(implement).filter((name) => name.startsWith('playbooks/')).sort(),
        ['playbooks/eval.md', 'playbooks/research.md'],
        'dev-implement must project only playbooks/eval.md and playbooks/research.md under playbooks/',
      );
      // Static contract exception: dev-workflow, dev-design, and dev-implement must link their materialized playbooks/research.md; behavior test is not suitable because static cross-reference presence in model-consumed markdown is not exercised by runtime scripts.
      assert.ok(workflow['SKILL.md'].includes('`playbooks/research.md`'), 'dev-workflow/SKILL.md must link playbooks/research.md');
      assert.ok(workflow['playbooks/design.md'].includes('`playbooks/research.md`'), 'dev-workflow/playbooks/design.md must link playbooks/research.md');
      assert.ok(design['SKILL.md'].includes('`playbooks/research.md`'), 'dev-design/SKILL.md must link playbooks/research.md');
      assert.ok(workflow['playbooks/implement.md'].includes('`playbooks/research.md`'), 'dev-workflow/playbooks/implement.md must link playbooks/research.md');
      assert.ok(implement['SKILL.md'].includes('`playbooks/research.md`'), 'dev-implement/SKILL.md must link playbooks/research.md');
      const sharedEval = await readFile(path.join(sourceRoot, 'shared/eval/playbooks/eval.md'), 'utf8');
      assert.equal(workflow['playbooks/eval.md'], sharedEval, 'dev-workflow playbooks/eval.md mismatch');
      assert.equal(implement['playbooks/eval.md'], sharedEval, 'dev-implement playbooks/eval.md mismatch');

      for (const file of [
        'playbooks/eval.md',
        'references/workspace.md',
        'references/recovery.md',
        'references/parallel-worktree.md',
        'assets/plan-template.md',
        'assets/task-template.md',
        'assets/resume-template.md',
        'assets/implementer-instructions.md',
      ]) {
        assert.ok(Object.hasOwn(workflow, file), `dev-workflow missing ${file}`);
        assert.ok(Object.hasOwn(implement, file), `dev-implement missing ${file}`);
        assert.equal(workflow[file], implement[file], `dev-workflow and dev-implement diverged on ${file}`);
      }
      // Static contract exception: dev-workflow and dev-implement must link materialized playbooks/eval.md and register eval-summary.md in workspace.md; behavior test is not suitable because static cross-reference presence in model-consumed markdown is not exercised by runtime scripts.
      assert.ok(workflow['SKILL.md'].includes('`playbooks/eval.md`'), 'dev-workflow/SKILL.md must route to playbooks/eval.md');
      assert.ok(workflow['playbooks/implement.md'].includes('`playbooks/eval.md`'), 'dev-workflow/playbooks/implement.md must link playbooks/eval.md');
      assert.ok(implement['SKILL.md'].includes('`playbooks/eval.md`'), 'dev-implement/SKILL.md must link playbooks/eval.md');
      assert.ok(workflow['references/workspace.md'].includes('<task>/eval-summary.md'), 'workspace.md must register <task>/eval-summary.md');
      assert.ok(Object.hasOwn(workflow, 'scripts/decision-log.mjs'), 'dev-workflow must ship scripts/decision-log.mjs for hillclimb and compose');
      assert.ok(!Object.hasOwn(implement, 'scripts/decision-log.mjs'), 'dev-implement must not ship scripts/decision-log.mjs');
      assert.ok(!Object.hasOwn(workflow, 'assets/implementation-task-template.md'), 'dev-workflow must retire legacy implementation-task-template.md');
      assert.ok(!Object.hasOwn(implement, 'assets/implementation-task-template.md'), 'dev-implement must retire legacy implementation-task-template.md');
      // Static contract exception: implementer-instructions.md is forwarded verbatim to isolated external/native subagents where relative principles/*.md paths 404, <task>/tmp/ pollutes non-gitignored repos or clean worktrees, and bare dev-tdd skip references lack local skip criteria; behavior test is not suitable because static absence of these cross-sandbox hazards must be checked directly on the shipped file.
      assert.doesNotMatch(workflow['assets/implementer-instructions.md'], /principles\/[\w-]+\.md|<task>\/tmp\/|`dev-tdd`\s*跳过/u);

      assert.ok(!Object.hasOwn(outputs['dev-formal-verify-author'], 'references/formal-check.md'));
      assert.ok(!Object.hasOwn(outputs['dev-verify'], 'references/formal-check.md'));
      assert.ok(!Object.hasOwn(outputs['dev-verify'], 'references/design-fidelity.md'));
      assert.ok(Object.hasOwn(outputs['dev-verify'], 'references/visual-baseline.md'));
      assert.ok(outputs['dev-verify']['SKILL.md'].includes('`references/visual-baseline.md`'), 'dev-verify/SKILL.md must link 1-hop references/visual-baseline.md');
      assert.ok(!Object.hasOwn(outputs['dev-verify'], 'references/ad-hoc-verification.md'));
      assert.ok(!Object.hasOwn(outputs['dev-verify-author'], 'references/formal-check.md'));

      assert.ok(Object.hasOwn(outputs['dev-review'], 'references/code-smells.md'));
      // Static contract exception: boundary instructions are forwarded verbatim; behavior test is not suitable because unresolved fragments are a packaging defect.
      assert.ok(Object.hasOwn(outputs['dev-review'], 'assets/boundary-instructions.md'));
      assert.ok(outputs['dev-review']['SKILL.md'].includes('assets/boundary-instructions.md'));
      assert.ok(outputs['dev-review']['references/adversarial-interrogate.md'].includes('`assets/boundary-instructions.md`'));
      assert.ok(!outputs['dev-review']['assets/boundary-instructions.md'].includes('{{aw.fragment:'));
      assert.ok(!Object.hasOwn(outputs['dev-retro'], 'references/systemic-hardening.md'));

      const feedbackBacklogConsumers = [
        'dev-formal-verify-author',
        'dev-guard-author',
        'dev-implement',
        'dev-retro',
        'dev-review',
        'dev-verify',
        'dev-verify-author',
        'dev-workflow',
      ];
      assert.deepEqual(
        entries.filter((name) => Object.hasOwn(outputs[name], 'references/feedback-backlog.md')),
        feedbackBacklogConsumers,
      );
      // Static contract exception: the shared backlog reference must point consumers to the materialized scripts/backlog.mjs entry; behavior test is not suitable because static reference presence in the shipped markdown is not verified by executing backlog.mjs.
      assert.ok(sharedBacklog.includes('`scripts/backlog.mjs`'));
      assert.deepEqual(
        entries.filter((name) => Object.hasOwn(outputs[name], 'scripts/backlog.mjs')),
        feedbackBacklogConsumers,
      );
      const backlogScript = await readFile(path.join(sourceRoot, 'shared/scripts/backlog.mjs'));
      for (const consumer of feedbackBacklogConsumers) {
        assert.deepEqual(await readFile(path.join(skillsRoot, consumer, 'scripts/backlog.mjs')), backlogScript);
        assert.equal(outputs[consumer]['references/feedback-backlog.md'], sharedBacklog, `${consumer} backlog protocol mismatch`);
      }

      const staticGuardConsumers = ['dev-guard-author', 'dev-retro', 'dev-workflow'];
      assert.deepEqual(
        entries.filter((name) => Object.hasOwn(outputs[name], 'references/static-guard-contract.md')),
        staticGuardConsumers,
      );
      for (const consumer of staticGuardConsumers) {
        assert.equal(
          outputs[consumer]['references/static-guard-contract.md'],
          sharedStaticGuardContract,
          `${consumer} static-guard-contract mismatch`,
        );
      }
      assert.ok(Object.hasOwn(outputs['dev-guard-author'], 'references/maintain-guards.md'));
      assert.ok(Object.hasOwn(outputs['dev-guard-author'], 'references/stack-patterns.md'));
      // Static contract exception: retro entrypoints must link the materialized static-guard-contract reference; behavior test is not suitable because static link presence in model-consumed markdown is not exercised by runtime code.
      assert.ok(retro['SKILL.md'].includes('`references/static-guard-contract.md`'));
      assert.ok(workflow['playbooks/retro.md'].includes('`references/static-guard-contract.md`'));

      const runtimeInvariantsConsumers = ['dev-architect', 'dev-debug'];
      assert.deepEqual(
        entries.filter((name) => Object.hasOwn(outputs[name], 'references/runtime-invariants.md')),
        runtimeInvariantsConsumers,
      );
      for (const consumer of runtimeInvariantsConsumers) {
        assert.equal(
          outputs[consumer]['references/runtime-invariants.md'],
          sharedRuntimeInvariants,
          `${consumer} runtime-invariants mismatch`,
        );
        // Static contract exception: consumer Skills must link their materialized runtime-invariants reference; behavior test is not suitable because static link presence in model-consumed SKILL.md is not exercised by runtime code.
        assert.ok(
          outputs[consumer]['SKILL.md'].includes('`references/runtime-invariants.md`'),
          `${consumer} SKILL.md must reference references/runtime-invariants.md`,
        );
        await assert.rejects(
          () => readFile(path.join(sourceRoot, 'skills', consumer, 'references/runtime-invariants.md'), 'utf8'),
          { code: 'ENOENT' },
          `${consumer} source tree must not duplicate shared runtime-invariants.md`,
        );
      }

      assert.deepEqual(
        entries.filter((name) => Object.hasOwn(outputs[name], 'references/testing-ladder.md')),
        ['dev-tdd'],
      );
      assert.equal(
        outputs['dev-tdd']['references/testing-ladder.md'],
        sourceTestingLadder,
        'dev-tdd testing-ladder mismatch',
      );
      // Static contract exception: dev-tdd must link its materialized testing-ladder reference; behavior test is not suitable because static link presence in model-consumed SKILL.md is not exercised by runtime code.
      assert.ok(
        outputs['dev-tdd']['SKILL.md'].includes('`references/testing-ladder.md`'),
        'dev-tdd SKILL.md must reference references/testing-ladder.md',
      );
    });

    test(`${label}: ships one common grading rubric in both review entry and standalone AF brief`, async () => {
      const review = outputs['dev-review'];
      const brief = 'assets/af-review-instructions.md';
      // Static contract exception: isolated AF reviewers receive only the assembled brief and need the same evidence and severity rules as the coordinator; behavior test is not suitable because offline execution cannot simulate how a model grades findings.
      assert.ok(review[brief], `dev-review missing ${brief}`);
      assert.ok(review['SKILL.md'].includes(brief), `dev-review must link ${brief}`);
      assert.ok(!review[brief].includes('{{aw.fragment:'));
      const rubric = (await readFile(path.join(sourceRoot, 'shared/review/evidence-and-severity.md'), 'utf8')).trimEnd();
      assert.ok(rubric);
      for (const file of ['SKILL.md', brief]) {
        assert.equal(review[file].split(rubric).length, 2, `dev-review/${file} must inline the common rubric exactly once`);
      }
    });

    test(`${label}: preserves plan-template structure and retro cross-playbook link closure`, () => {
      const planTemplate = workflow['assets/plan-template.md'];
      assert.ok(/^## Throughput Check/mu.test(planTemplate), 'plan-template.md must contain the conditional Throughput Check');
      // Static contract exception: missing Required Reads, task columns or distinct sources in Contract & Invariants lose recovery anchors and conflate engineering assumptions with user decisions; behavior test is not suitable because offline tests cannot simulate agent recovery after context compaction.
      assert.match(
        planTemplate,
        /^- \*\*Required Reads\*\*:/mu,
        `[${label}] dev-workflow/assets/plan-template.md must keep a persisted top-level '- **Required Reads**:' metadata line outside template comments`,
      );
      const tasksSection = planTemplate.match(/^## Tasks\r?\n[\s\S]*?(?=^## |(?![\s\S]))/mu)?.[0] ?? '';
      assert.ok(tasksSection, `[${label}] dev-workflow/assets/plan-template.md must contain ## Tasks section`);
      assert.match(
        tasksSection,
        /^\|\s*ID\s*\|\s*Title\s*\|\s*Contract, Scope & Verify\s*\|\s*Blocked by\s*\|\s*Status\s*\|\s*Evidence \/ Commit\s*\|/mu,
        `[${label}] dev-workflow/assets/plan-template.md ## Tasks table header must keep the fixed 6-column schema (ID | Title | Contract, Scope & Verify | Blocked by | Status | Evidence / Commit)`,
      );
      const contract = planTemplate.match(/^## Contract & Invariants[\s\S]*?(?=^## |(?![\s\S]))/mu)?.[0];
      assert.ok(contract, `[${label}] plan-template.md missing Contract & Invariants`);
      assert.match(contract, /^### 用户已确认/mu);
      assert.match(contract, /^### 工程基线/mu);

      const retroImplementLinkTargets = [
        ['plugins/dev-workflow/shared/retro/playbooks/retro.md', sharedRetro],
        ['dev-retro/SKILL.md', retro['SKILL.md']],
        ['dev-workflow/playbooks/retro.md', workflow['playbooks/retro.md']],
      ].filter(([, content]) => /(?:`\.?\/?playbooks\/implement\.md(?:#[^`]+)?`|\(\.?\/?playbooks\/implement\.md(?:#[^)]+)?\))/u.test(content)).map(([targetLabel]) => targetLabel);
      assert.deepEqual(
        retroImplementLinkTargets,
        [],
        `[${label}] [retro-no-unprojected-implement-link] Forbidden local reference to playbooks/implement.md found in: ${retroImplementLinkTargets.join(', ')}. dev-retro intentionally does not project playbooks/implement.md (causes check-skill broken link). Fix: use entry-agnostic routing phrasing in plugins/dev-workflow/shared/retro/playbooks/retro.md instead of referencing playbooks/implement.md.`,
      );

      const evalUnprojectedLinkTargets = [
        ['dev-workflow/playbooks/eval.md', workflow['playbooks/eval.md'] ?? ''],
        ['dev-implement/playbooks/eval.md', implement['playbooks/eval.md'] ?? ''],
      ].filter(([, content]) => /(?:`\.?\/?(?:playbooks\/(?:hillclimb|implement)\.md|scripts\/decision-log\.mjs)(?:#[^`]+)?`|\(\.?\/?(?:playbooks\/(?:hillclimb|implement)\.md|scripts\/decision-log\.mjs)(?:#[^)]+)?\))/u.test(content)).map(([targetLabel]) => targetLabel);
      assert.deepEqual(
        evalUnprojectedLinkTargets,
        [],
        `[${label}] [eval-no-unprojected-links] Forbidden local reference to unprojected dev-implement path found in: ${evalUnprojectedLinkTargets.join(', ')}. Fix: keep shared/eval/playbooks/eval.md entry-agnostic without referencing playbooks/hillclimb.md, playbooks/implement.md, or scripts/decision-log.mjs.`,
      );
    });

    // Wave 1: keep these guards until git-state and file-diff-scope Evals reject bad samples and pass.
    test(`${label}: protects shared workspaces, slice branches and worktree ownership`, () => {
      const verify = outputs['dev-verify'];
      const handoff = outputs['dev-handoff'];
      // Static contract exception: worktree process-root anchoring, sandbox fallback, dual-layer commit polarity, Phase 4 closeout/verify boundaries, and carrier-neutral pre-removal guards are safety invariants read directly by agents from materialized Skill artifacts where missing guards cause silent data loss or unintended commits/deletions; behavior test is not suitable because LLM adherence to prompt instructions cannot be deterministically verified offline without model evals.
      for (const [name, content] of [
        ['dev-workflow/references/workspace.md', workflow['references/workspace.md']],
        ['dev-implement/references/workspace.md', implement['references/workspace.md']],
        ['dev-design/references/workspace.md', design['references/workspace.md']],
      ]) {
        assert.match(content, /--show-superproject-working-tree/u, `${name} must specify Git superproject probe matching backlog.mjs non-submodule guard`);
        assert.match(content, /git worktree list --porcelain/u, `${name} must specify Git porcelain worktree probe for main worktree root`);
        assert.match(content, /Git 追踪[^\n]*不触发同名合并提醒/u, `${name} must keep Git-tracked task directories exempt from untracked merge prompts`);
        assert.match(content, /磁盘已存在/u, `${name} must detect existing untracked <wt> task directories by disk presence rather than requiring a magic header`);
        assert.match(content, /过程根：权威副本位于 <wt>/u, `${name} must retain sandbox-fallback authority header metadata`);
        assert.match(content, /回迁主工作树/u, `${name} must require migrating sandbox-fallback copy back to main worktree before removal`);
      }
      assert.doesNotMatch(
        design['references/workspace.md'],
        /plan\.md|hillclimb/u,
        'dev-design/references/workspace.md must not leak unreachable plan.md or hillclimb details',
      );
      assert.match(
        workflow['references/workspace.md'],
        /references\/feedback-backlog\.md/u,
        'workspace.md must point repo-level backlog.md to references/feedback-backlog.md',
      );
      assert.match(
        workflow['references/workspace.md'],
        /backlog\.md[^\n]*另建副本/u,
        'workspace.md must forbid duplicating repo-level backlog.md inside linked worktree or task dirs',
      );

      // Static contract exception: removing a sandbox worktree can destroy the only process copy; behavior test is not suitable because models read the closeout reminder directly.
      for (const [name, content] of [
        ['dev-workflow/playbooks/design.md', workflow['playbooks/design.md']],
        ['dev-design/SKILL.md', design['SKILL.md']],
        ['dev-workflow/playbooks/implement.md', workflow['playbooks/implement.md']],
        ['dev-implement/SKILL.md', implement['SKILL.md']],
      ]) {
        assert.match(content, /<wt>[^\n]*回迁主工作树/u, `${name} must remind users to migrate the sandbox copy before removing the worktree`);
      }

      for (const [name, content] of [
        ['dev-workflow/playbooks/implement.md', workflow['playbooks/implement.md']],
        ['dev-implement/SKILL.md', implement['SKILL.md']],
      ]) {
        assert.match(content, /禁在在途席位退出前改写共享工作区/u, `${name} Phase 4.2 must enforce parallel convergence barrier before editing shared workspace`);
        // Static contract exception: missing dirty-workspace protections risk silent loss of uncommitted user changes; behavior test is not suitable because LLM adherence to prompt prohibitions cannot be deterministically verified offline.
        assert.match(content, /禁静默[^\n]*暂存\/覆盖无关改动/u, `${name} Phase 1.2 must forbid silently stashing or overwriting unrelated dirty-workspace changes`);
        assert.match(content, /references\/workspace\.md/u, `${name} must reference single-authority references/workspace.md`);
      }
      assert.match(
        verify['SKILL.md'],
        /沙箱禁写[^\n]*系统临时目录[^\n]*代存/u,
        'dev-verify/SKILL.md must mirror workspace.md cross-worktree sandbox write fallback',
      );
      assert.match(workflow['SKILL.md'], /references\/workspace\.md/u, 'dev-workflow/SKILL.md must reference references/workspace.md');
      assert.match(design['SKILL.md'], /references\/workspace\.md/u, 'dev-design/SKILL.md must reference single-authority references/workspace.md');
      assert.match(research['SKILL.md'], /git worktree list --porcelain/u, 'dev-research/SKILL.md must specify bare-repo porcelain probe for optional archiving');
      assert.match(research['SKILL.md'], /沙箱禁写/u, 'dev-research/SKILL.md must document sandbox write fallback for optional archiving');
      assert.match(handoff['SKILL.md'], /过程根：权威副本位于 <wt>/u, 'dev-handoff/SKILL.md must note main-worktree default and <wt> sandbox-degraded copies');

      for (const [name, content] of [
        ['dev-workflow/SKILL.md', workflow['SKILL.md']],
        ['dev-implement/SKILL.md', implement['SKILL.md']],
      ]) {
        assert.match(content, /共享当前集成工作区[^\n]*严禁自动 git commit/u, `${name} must enforce no-auto-commit polarity on shared integration workspace`);
        assert.match(content, /独占临时切片 worktree[^\n]*提交至当前临时切片分支/u, `${name} must scope temporary-branch commit polarity to exclusive slice worktrees`);
      }

      for (const [name, content] of [
        ['dev-workflow/playbooks/implement.md', workflow['playbooks/implement.md']],
        ['dev-implement/SKILL.md', implement['SKILL.md']],
        ['dev-workflow/references/recovery.md', workflow['references/recovery.md']],
      ]) {
        assert.match(content, /严禁误删用户或宿主自建的任务 worktree/u, `${name} must forbid deleting user- or host-created task worktrees`);
      }

      const parallelWorktree = workflow['references/parallel-worktree.md'];
      assert.match(parallelWorktree, /git worktree remove[^\n]*--force[^\n]*被忽略/u, 'parallel-worktree.md must warn that git worktree remove silently deletes ignored files');
      assert.match(parallelWorktree, /已合入集成主线/u, 'parallel-worktree.md must require branch merge/abandon check before removal');
    });

    test(`${label}: isolates review and verification workers and their temporary probes`, () => {
      const verifySkill = outputs['dev-verify']['SKILL.md'];
      const reviewSkill = outputs['dev-review']['SKILL.md'];
      // Static contract exception: review probes can overwrite a dirty checkout; behavior test is not suitable because worker isolation needs model execution.
      assert.match(verifySkill, /运行期临时输出与端口[^\n]*系统临时目录[^\n]*禁写/u, 'dev-verify delegation brief must isolate runtime temp outputs and ports from product workspace during parallel runs');
      const lines = reviewSkill.split(/\r?\n/u);
      const reviewBrief = lines.filter(line => line.startsWith('>')).join('\n');
      const reviewBody = lines.filter(line => !line.startsWith('>')).join('\n');
      assert.match(reviewBrief, /系统临时目录[\s\S]*严禁写入产品工作区/u, 'dev-review delegation brief must isolate temporary probe scripts from dirty parallel workspaces');
      assert.match(reviewBody, /系统临时目录/u, 'dev-review probe instructions must keep temporary probe execution isolated in system temp dir');
      // Static contract exception: both entrypoints must isolate read-only and verify/review subagents from implementation instructions and source edits; behavior test is not suitable because LLM routing from delegation prose cannot be deterministically verified offline.
      for (const [name, files] of [['dev-workflow', workflow], ['dev-implement', implement]]) {
        assert.match(
          files['SKILL.md'],
          /只读与验审子代理[^\n]*(?:禁|不)附带[^\n]*`assets\/implementer-instructions\.md`[^\n]*禁改产品源码/u,
          `${name}/SKILL.md delegation section must include the read-only/verify-review subagent isolation prohibition`,
        );
      }
    });

    test(`${label}: keeps author Skills free of principles and protects caches and uncommitted changes`, () => {
      // Static contract exception: the three specialized author Skills intentionally exclude shared principles/* projections and rely on explicit preamble cache/git and dirty-workspace safety guardrails in shipped markdown where missing prohibitions, post-jump placement, or bare commit wording induce silent auto-commits or destructive git restore; behavior test is not suitable because LLM adherence to prompt safety prohibitions cannot be deterministically verified offline without model evals.
      for (const authorSkill of ['dev-guard-author', 'dev-verify-author', 'dev-formal-verify-author']) {
        const authorFiles = outputs[authorSkill];
        const authorPreamble = authorFiles['SKILL.md'].match(/^[\s\S]*?(?=^## )/mu)?.[0] ?? '';
        assert.ok(authorPreamble, `${authorSkill}/SKILL.md must have a preamble before the first H2`);
        assert.deepEqual(
          Object.keys(authorFiles).filter((name) => name.startsWith('principles/')),
          [],
          `${authorSkill} must not project principles/`,
        );
        assert.match(authorPreamble, /严禁原地修改已安装插件缓存/u, `${authorSkill}/SKILL.md preamble must forbid editing installed plugin caches`);
        for (const gitCmd of ['git add', 'git commit', 'git push']) {
          assert.match(
            authorPreamble,
            new RegExp(`绝不自动[^\\n]*\`${gitCmd}\``, 'u'),
            `${authorSkill}/SKILL.md preamble must forbid automatic ${gitCmd}`,
          );
        }
      }
      const guardAuthor = outputs['dev-guard-author'];
      const verifyAuthor = outputs['dev-verify-author'];
      const formalAuthor = outputs['dev-formal-verify-author'];
      for (const gitCmd of ['git checkout', 'git restore', 'git reset']) {
        assert.match(
          verifyAuthor['SKILL.md'],
          new RegExp(`禁[^\\n]*\`${gitCmd}\`[^\\n]*覆盖用户未提交改动`, 'u'),
          `dev-verify-author/SKILL.md must forbid destructive ${gitCmd} on negative test cleanup`,
        );
        assert.match(
          guardAuthor['references/static-guard-contract.md'],
          new RegExp(`严禁使用[^\\n]*\`${gitCmd}\`[^\\n]*覆盖用户既有未提交改动`, 'u'),
          `dev-guard-author static-guard-contract.md must forbid destructive ${gitCmd} on bad-sample cleanup`,
        );
      }
      for (const gitCmd of ['git checkout', 'git restore']) {
        assert.match(
          formalAuthor['SKILL.md'],
          new RegExp(`严禁使用[^\\n]*\`${gitCmd}\`[^\\n]*覆盖用户已有未提交改动`, 'u'),
          `dev-formal-verify-author/SKILL.md must forbid destructive ${gitCmd} on negative test cleanup`,
        );
      }
      assert.doesNotMatch(formalAuthor['references/maintain-formal.md'], /验证资产更新应单独提交/u, 'maintain-formal.md must not retain bare auto-commit-inducing phrasing');
      assert.match(formalAuthor['references/maintain-formal.md'], /提示用户[^\n]*分开提交[^\n]*严禁自动[^\n]*`git commit`/u, 'maintain-formal.md must prompt the user to commit separately and forbid automatic git commit');
    });
  }
}
