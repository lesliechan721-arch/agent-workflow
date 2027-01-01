import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// The macOS test harness may expose /var, an alias of /private/var. The tool
// deliberately rejects symlink target chains, so validate the real bundle root.
const root = realpathSync(process.env.AW_PLUGIN_ROOT);
const sourceRoot = process.env.AW_PLUGIN_SOURCE_ROOT
  ? realpathSync(process.env.AW_PLUGIN_SOURCE_ROOT)
  : undefined;
const windows = process.platform === 'win32';
const modelCallableSkills = [
  'agent-skill',
];
const manualSkills = [
  'reflect-agent-skill',
];
const skills = [
  ...modelCallableSkills,
  ...manualSkills,
];
const crossPluginImports = [
  {
    skill: 'agent-skill',
    relative: 'references/ablation-protocol.md',
    canonical: sourceRoot ? path.resolve(sourceRoot, '../agent-content-toolkit/shared/references/ablation-protocol.md') : undefined,
    label: 'agent-content-toolkit ablation-protocol.md',
  },
  {
    skill: 'reflect-agent-skill',
    relative: 'references/feedback-backlog.md',
    canonical: sourceRoot ? path.resolve(sourceRoot, '../dev-workflow/shared/references/feedback-backlog.md') : undefined,
    label: 'dev-workflow feedback-backlog.md',
  },
  {
    skill: 'reflect-agent-skill',
    relative: 'scripts/backlog.mjs',
    canonical: sourceRoot ? path.resolve(sourceRoot, '../dev-workflow/shared/scripts/backlog.mjs') : undefined,
    label: 'dev-workflow backlog.mjs',
  },
];

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u;
const DENSE_PARAGRAPH_SEPARATOR_RE = /\r?\n(?:[ \t]*\r?\n|(?=[ \t]*(?:[-*+] |\d+[.)] |[|>#])))/gu;
const DENSE_PARAGRAPH_MARKER_RE = /若|如果|当|仅|除非|否则|且|或|禁止|严禁|必须|须|不得|；|——/gu;
const DENSE_PARAGRAPH_MAX_BYTES = 650;
const DENSE_PARAGRAPH_MIN_MARKERS = 10;
const DENSE_PARAGRAPH_GUARD_LOCATION = 'plugins/agent-skill-toolkit/scripts/contract.test.mjs';

function countNewlines(text) {
  return (text.match(/\r?\n/gu) ?? []).length;
}

function crossPluginMarkdownExclusions(imports = crossPluginImports) {
  const excluded = new Set();
  for (const item of imports) {
    if (!item.relative.endsWith('.md')) continue;
    excluded.add(`${item.skill}/${item.relative}`);
  }
  return excluded;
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

function isExcludedSkillMarkdown(relPath, excludedSkillRelPaths) {
  if (excludedSkillRelPaths.has(relPath)) return true;
  const match = /^(?:[^/]+\/)?skills\/(.+)$/u.exec(relPath);
  return match ? excludedSkillRelPaths.has(match[1]) : false;
}

function evaluateDenseParagraphGuard(
  files,
  { excludedSkillRelPaths = crossPluginMarkdownExclusions(), guardLocation = DENSE_PARAGRAPH_GUARD_LOCATION } = {},
) {
  const violations = [];
  const excludedFiles = [];
  for (const relPath of Object.keys(files).sort()) {
    if (!relPath.endsWith('.md')) continue;
    if (isExcludedSkillMarkdown(relPath, excludedSkillRelPaths)) {
      excludedFiles.push(relPath);
      continue;
    }
    for (const hit of findDenseParagraphs(files[relPath])) {
      violations.push({ file: relPath, ...hit });
    }
  }
  const lines = [];
  if (violations.length > 0) {
    lines.push(`[dense-paragraph-guard] 检测到高密度法条长句（零容忍，单段 UTF-8 > ${DENSE_PARAGRAPH_MAX_BYTES} 字节且条件标记 ≥ ${DENSE_PARAGRAPH_MIN_MARKERS}）：`);
    for (const hit of violations) {
      lines.push(`  - ${hit.file}:${hit.line}  ${hit.bytes} 字节  ${hit.markers} 标记  ${hit.preview}…`);
    }
    lines.push('替代做法：按触发条件拆分为短子项或表格、删减同义括号补丁，或将机械规则下沉为确定性脚本/静态检查（严禁继续堆叠高密度单段）。');
    lines.push(`守卫位置：${guardLocation}（本插件自有 Markdown 实行零容忍，无豁免基线）。`);
  }
  return {
    ok: violations.length === 0,
    violations,
    excludedFiles,
    message: lines.join('\n'),
  };
}

function collectMarkdownTree(directory, relPrefix, result) {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const fullPath = path.join(directory, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectMarkdownTree(fullPath, relPath, result);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      result[relPath] = readFileSync(fullPath, 'utf8');
    }
  }
}

function collectBundleMarkdownFiles(bundleRoot) {
  const files = {};
  const readmePath = path.join(bundleRoot, 'README.md');
  assert.equal(statSync(readmePath).isFile(), true, 'built bundle must contain README.md');
  files['README.md'] = readFileSync(readmePath, 'utf8');
  const seenRoots = new Set();
  for (const platform of ['codex', 'claude', 'generic']) {
    const override = path.join(bundleRoot, platform, 'skills');
    const skillsRoot = existsSync(override) ? override : path.join(bundleRoot, 'skills');
    const realSkillsRoot = realpathSync(skillsRoot);
    if (seenRoots.has(realSkillsRoot)) continue;
    seenRoots.add(realSkillsRoot);
    const relPrefix = path.relative(bundleRoot, skillsRoot).split(path.sep).join('/');
    collectMarkdownTree(skillsRoot, relPrefix, files);
  }
  return files;
}

test('dense paragraph guard strips YAML frontmatter, preserves 1-based line offsets, flags dense body paragraphs, and excludes cross-plugin markdown', () => {
  const denseBody = '若任务触发边界条件，或当存在冲突且未确认时，必须先核对输入；如果发现异常或缺失，禁止静默忽略，严禁跳过校验，否则不得继续执行——仅在人工确认后才可推进；若仍无法满足要求，必须中止并说明原因，禁止猜测或绕过规则，且不得覆盖既有数据，除非显式授权——否则须保留现场并立即汇报全部上下文、冲突详情与约束条件以便后续人工复核，严禁继续写入或修改任何受保护目录与共享状态文件，若跨模块状态不一致或当外部依赖未就绪时必须立即暂停并输出完整诊断信息。';
  assert.ok(Buffer.byteLength(denseBody) > DENSE_PARAGRAPH_MAX_BYTES, 'fixture body must exceed 650 UTF-8 bytes');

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
  assert.ok(findings[0].bytes > DENSE_PARAGRAPH_MAX_BYTES);
  assert.ok(findings[0].markers >= DENSE_PARAGRAPH_MIN_MARKERS);

  const excluded = crossPluginMarkdownExclusions(crossPluginImports);
  assert.equal(excluded.has('agent-skill/references/ablation-protocol.md'), true);
  assert.equal(excluded.has('reflect-agent-skill/references/feedback-backlog.md'), true);
  assert.equal(excluded.has('reflect-agent-skill/scripts/backlog.mjs'), false);

  const guardResult = evaluateDenseParagraphGuard(
    {
      'README.md': '# Clean\n\n短句说明。\n',
      'skills/reflect-agent-skill/SKILL.md': docWithFrontmatter,
      'skills/reflect-agent-skill/references/feedback-backlog.md': docWithFrontmatter,
      'generic/skills/agent-skill/references/ablation-protocol.md': docWithFrontmatter,
    },
    { excludedSkillRelPaths: excluded },
  );
  assert.equal(guardResult.ok, false, 'dense owned markdown must fail guard');
  assert.equal(guardResult.violations.length, 1, 'cross-plugin imported markdown must be excluded');
  assert.equal(guardResult.violations[0].file, 'skills/reflect-agent-skill/SKILL.md');
  assert.equal(guardResult.violations[0].line, 8);
  assert.deepEqual(guardResult.excludedFiles.sort(), [
    'generic/skills/agent-skill/references/ablation-protocol.md',
    'skills/reflect-agent-skill/references/feedback-backlog.md',
  ]);
  assert.match(guardResult.message, /skills\/reflect-agent-skill\/SKILL\.md:8/u);
  assert.match(guardResult.message, /字节/u);
  assert.match(guardResult.message, /标记/u);
  assert.match(guardResult.message, /拆分|下沉/u);

  // 4-dash line must not terminate YAML frontmatter and swallow body paragraphs.
  const docWithFourDash = ['---', '', denseBody, '----', ''].join('\n');
  const fourDashHits = findDenseParagraphs(docWithFourDash);
  assert.equal(fourDashHits.length, 1, '---- must not be treated as YAML frontmatter closing delimiter');
  assert.equal(fourDashHits[0].line, 3);

  // Trailing LF / CRLF on the final 650-byte paragraph must not trigger a false positive.
  const markerSeed = '若或且仅除非否则禁止严禁必须须不得；——';
  const exact650 = markerSeed + 'a'.repeat(DENSE_PARAGRAPH_MAX_BYTES - Buffer.byteLength(markerSeed));
  assert.equal(Buffer.byteLength(exact650), DENSE_PARAGRAPH_MAX_BYTES);
  assert.deepEqual(findDenseParagraphs(`${exact650}\n`), [], '650B final paragraph + LF must not false-positive');
  assert.deepEqual(findDenseParagraphs(`${exact650}\r\n`), [], '650B final paragraph + CRLF must not false-positive');
  assert.equal(findDenseParagraphs(`${exact650}b\n`).length, 1, '651B final paragraph + LF must still fail');
});

function runtimeSkillsRoot(platform) {
  const override = path.join(root, platform, 'skills');
  return existsSync(override) ? override : path.join(root, 'skills');
}

function runtimeSkill(platform, name) {
  return path.join(runtimeSkillsRoot(platform), name);
}

test('publishes one model-callable Skill and one manual Skill with valid public metadata', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, '.agents-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'agent-skill-toolkit');
  assert.deepEqual(manifest.dependencies, ['agent-content-toolkit']);
  assert.ok(!manifest.dependencies.includes('dev-workflow'));
  assert.ok(!(manifest.requires?.aw?.capabilities ?? []).includes('aw.review-publication.v1'));
  for (const platform of ['codex', 'claude', 'generic']) {
    assert.deepEqual(readdirSync(runtimeSkillsRoot(platform)).sort(), [...skills].sort(), platform);
    for (const skill of modelCallableSkills) {
      const frontmatter = readFileSync(path.join(runtimeSkill(platform, skill), 'SKILL.md'), 'utf8')
        .split(/^---\s*$/mu)[1].split(/\r?\n/u).map(line => line.trim());
      assert.equal(frontmatter.includes('disable-model-invocation: true'), false, `${platform}/${skill}`);
      assert.equal(frontmatter.includes('user-invocable: false'), false, `${platform}/${skill}`);
    }
    for (const skill of manualSkills) {
      const frontmatter = readFileSync(path.join(runtimeSkill(platform, skill), 'SKILL.md'), 'utf8')
        .split(/^---\s*$/mu)[1].split(/\r?\n/u).map(line => line.trim());
      assert.equal(frontmatter.includes('user-invocable: true'), true, `${platform}/${skill}`);
      assert.equal(frontmatter.includes('disable-model-invocation: true'), true, `${platform}/${skill}`);
    }
  }

  for (const skill of skills) {
    const skillRoot = runtimeSkill('codex', skill);
    const manual = manualSkills.includes(skill);
    const policyLines = readFileSync(path.join(skillRoot, 'agents', 'openai.yaml'), 'utf8')
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('allow_implicit_invocation:'));
    assert.deepEqual(policyLines, [`allow_implicit_invocation: ${manual ? 'false' : 'true'}`], skill);

    assert.equal(
      existsSync(path.join(runtimeSkill('generic', skill), 'agents')),
      false,
      `generic/${skill} must exclude agents/`,
    );

    const frontmatterProfile = manual ? 'claude-current' : 'portable-agent-skills';
    const args = [
      'dev', 'skill', 'validate', windows ? '"%AW_TEST_SKILL_ROOT%"' : skillRoot,
      '--frontmatter-profile', frontmatterProfile,
      '--codex-metadata', 'required',
      '--json',
    ];
    // Windows npm/CI launchers need cmd; only fixed tokens enter its command text.
    const result = windows
      ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/v:off', '/s', '/c', `aw ${args.join(' ')}`], {
        encoding: 'utf8', windowsVerbatimArguments: true,
        env: { ...process.env, AW_TEST_SKILL_ROOT: skillRoot },
      })
      : spawnSync('aw', args, { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(JSON.parse(result.stdout).status, 'success');
  }
});

test('materializes co-located references, cross-plugin imports and independent tools across platforms', () => {
  const targets = [
    ['agent-skill', 'references/design-and-validation.md'],
    ['agent-skill', 'references/skill-invocation.md'],
    ['agent-skill', 'references/skill-composition.md'],
    ['agent-skill', 'references/skill-format.md'],
    ['agent-skill', 'references/trigger-development.md'],
    ['agent-skill', 'references/script-authoring.md'],
    ['agent-skill', 'references/eval-design.md'],
    ['agent-skill', 'references/ablation-acceptance.md'],
    ['agent-skill', 'references/ablation-protocol.md'],
    ['agent-skill', 'scripts/init-skill.mjs'],
    ['agent-skill', 'scripts/check-skill.mjs'],
    ['agent-skill', 'assets/tooling-NOTICE.txt'],
    ['reflect-agent-skill', 'README.md'],
    ['reflect-agent-skill', 'LICENSE.pstack.txt'],
    ['reflect-agent-skill', 'references/feedback-backlog.md'],
    ['reflect-agent-skill', 'scripts/backlog.mjs'],
  ];
  if (sourceRoot) {
    for (const item of crossPluginImports) {
      assert.equal(
        existsSync(path.join(sourceRoot, 'skills', item.skill, item.relative)),
        false,
        `source tree must not retain duplicate ${item.skill}/${item.relative}`,
      );
      assert.equal(existsSync(item.canonical), true, `missing canonical ${item.label}`);
    }
  }
  const expectedBytes = crossPluginImports.map((item) => ({
    ...item,
    bytes: item.canonical ? readFileSync(item.canonical) : undefined,
  }));
  for (const platform of ['codex', 'claude', 'generic']) {
    for (const [skill, relative] of targets) {
      const file = path.join(runtimeSkill(platform, skill), relative);
      assert.equal(statSync(file).isFile(), true, `${platform}/${skill}/${relative}`);
      if (relative.startsWith('scripts/')) {
        const result = spawnSync(process.execPath, [file, '--help'], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr || result.stdout);
      }
    }
    for (const item of expectedBytes) {
      if (!item.bytes) continue;
      const builtFile = readFileSync(path.join(runtimeSkill(platform, item.skill), item.relative));
      assert.deepEqual(builtFile, item.bytes, `${platform} ${item.skill}/${item.relative} diverged from ${item.label}`);
    }
    // Static contract exception: shipped Skill markdown must link materialized cross-plugin references and scripts; behavior test is not suitable because static link presence in model-consumed Skill docs is not exercised by executing the helper scripts.
    const agentSkillBody = readFileSync(path.join(runtimeSkill(platform, 'agent-skill'), 'SKILL.md'), 'utf8');
    assert.ok(agentSkillBody.includes('`references/ablation-protocol.md`'), `${platform} agent-skill/SKILL.md must link ablation-protocol.md 1-hop`);
    assert.ok(agentSkillBody.includes('`references/ablation-acceptance.md`'), `${platform} agent-skill/SKILL.md must link ablation-acceptance.md 1-hop`);
    const ablationAcceptance = readFileSync(path.join(runtimeSkill(platform, 'agent-skill'), 'references/ablation-acceptance.md'), 'utf8');
    assert.ok(ablationAcceptance.includes('`references/ablation-protocol.md`'), `${platform} ablation-acceptance must reference ablation-protocol.md`);
    const reflectSkill = readFileSync(path.join(runtimeSkill(platform, 'reflect-agent-skill'), 'SKILL.md'), 'utf8');
    assert.ok(reflectSkill.includes('scripts/backlog.mjs'), `${platform} reflect-agent-skill must reference scripts/backlog.mjs`);

    for (const retired of ['author-agent-skill', 'review-agent-skill', 'simplify-agent-skill']) {
      assert.equal(existsSync(runtimeSkill(platform, retired)), false, `${platform}/${retired}`);
    }
    const checker = path.join(runtimeSkill(platform, 'agent-skill'), 'scripts/check-skill.mjs');
    for (const skill of skills) {
      const result = spawnSync(process.execPath, [checker, runtimeSkill(platform, skill), '--format', 'json'], {
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const receipt = JSON.parse(result.stdout);
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      assert.equal(receipt.complete, true, JSON.stringify(receipt));
    }
  }
});

test('checks the shared ablation protocol separately from owned markdown', () => {
  // Static contract exception: dense conditions in this shared decision procedure affect both consumers; behavior test is not suitable because offline plugin tests cannot measure model comprehension.
  const protocol = crossPluginImports.find(item => item.relative === 'references/ablation-protocol.md');
  const file = protocol.canonical ?? path.join(runtimeSkill('generic', protocol.skill), protocol.relative);
  assert.deepEqual(findDenseParagraphs(readFileSync(file, 'utf8')), [], protocol.label);
});

test('enforces zero-tolerance dense paragraph guard across owned built markdown files', () => {
  // Static contract exception: overly dense conditional markdown paragraphs (> 650 UTF-8 bytes and >= 10 conditional markers) degrade agent instruction compliance across shipped Skills and plugin README; behavior test is not suitable because offline deterministic tests cannot measure LLM reading comprehension degradation across all assembled markdown files.
  const bundleFiles = collectBundleMarkdownFiles(root);
  const excludedSkillRelPaths = crossPluginMarkdownExclusions(crossPluginImports);
  const guard = evaluateDenseParagraphGuard(bundleFiles, { excludedSkillRelPaths });
  assert.ok(guard.excludedFiles.length >= excludedSkillRelPaths.size, 'cross-plugin imported markdown files must be recognized and excluded');
  assert.equal(guard.ok, true, guard.message);
});
