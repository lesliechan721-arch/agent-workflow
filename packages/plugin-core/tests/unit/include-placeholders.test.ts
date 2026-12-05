import os from 'node:os';
import path from 'node:path';

import fs from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';

import {
  SKILL_INCLUDE_MAX_BYTES,
  SKILL_STATIC_ASSEMBLY_CAPABILITY,
  assertPluginManifestStructure,
  createBundleSourceManifest,
  deriveAwCapabilitiesFromManifest,
  expandSkillRuntimeSourceDir,
  formatSkillIncludeContent,
  hasConfigDrivenRendering,
  loadDeclaredSkillIncludes,
  parseIncludePlaceholders,
  replaceIncludePlaceholders,
  resolvePluginRequirements,
  scanSkillIncludeReferences,
  validatePluginManifest,
  validateRuntimeExportSource,
  validateSourcePluginManifest,
} from '../../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

function baseManifest(name: string, overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 4,
    name,
    version: '1.0.0',
    description: `${name} plugin`,
    marketplace: {
      category: 'workflow',
      strict: true,
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    },
    ...overrides,
  };
}

describe('Build-time static Skill assembly (skillIncludes, sourceDir, non-reserved targets)', () => {
  it('parses valid include placeholders, trims trailing newlines, strips leading H1, and rejects malformed/frontmatter/nested/unresolved placeholders', () => {
    expect(parseIncludePlaceholders('A {{aw.include:core-rules}} B {{aw.include:play_book}}')).toEqual([
      { id: 'core-rules', start: 2, end: 27 },
      { id: 'play_book', start: 30, end: 54 },
    ]);

    expect(() => parseIncludePlaceholders('{{aw.include:}}')).toThrow(/includeReferenceInvalid/u);
    expect(() => parseIncludePlaceholders('{{aw.include:1bad}}')).toThrow(/includeReferenceInvalid/u);
    expect(() => parseIncludePlaceholders('{{aw.include:unclosed')).toThrow(/includeReferenceInvalid/u);

    expect(scanSkillIncludeReferences('SKILL.md', '---\nname: demo\ndescription: ok\n---\n\n{{aw.include:core}}\n')).toHaveLength(1);
    expect(() => scanSkillIncludeReferences(
      'SKILL.md',
      '---\nname: demo\ndescription: "{{aw.include:core}}"\n---\n\nbody\n',
    )).toThrow(/frontmatter cannot contain include placeholders/u);
    expect(() => scanSkillIncludeReferences(
      'SKILL.md',
      '---\nname: demo\ndescription: "\\x7b\\x7baw.include:core}}"\n---\n\nbody\n',
    )).toThrow(/frontmatter cannot contain include placeholders/u);

    expect(scanSkillIncludeReferences('evals/case.md', '{{aw.include:broken')).toEqual([]);
    expect(scanSkillIncludeReferences('reports/out.md', '{{aw.include:broken')).toEqual([]);

    // Table stitching trims trailing newline without inserting blank lines
    const designRows = '| A | B |\n| C | D |\n\n';
    const execRows = '| E | F |\n';
    const table = replaceIncludePlaceholders(
      '{{aw.include:design}}\n{{aw.include:exec}}\n',
      (id) => formatSkillIncludeContent(id === 'design' ? designRows : execRows, false),
    );
    expect(table).toBe('| A | B |\n| C | D |\n| E | F |\n');

    // stripLeadingHeading strips H1 + following blank lines (CRLF and BOM safe) while keeping H2 intact
    expect(formatSkillIncludeContent('\uFEFF# Title\r\n\r\n## Phase 1\r\nBody\r\n', true)).toBe('## Phase 1\r\nBody');
    expect(formatSkillIncludeContent('## Phase 1\nBody\n', true)).toBe('## Phase 1\nBody');

    // Nested include placeholders and unresolved residual placeholders fail closed
    expect(() => replaceIncludePlaceholders('{{aw.include:a}}', () => '{{aw.include:b}}'))
      .toThrow(/includeNestedPlaceholder/u);
    expect(() => replaceIncludePlaceholders('{{aw.include:a}}', () => 'ok') + '{{aw.include:x}}')
      .not.toThrow();
    expect(() => replaceIncludePlaceholders('{{{{aw.include:a}}', () => 'aw.include:x}}'))
      .toThrow(/includeUnresolvedPlaceholder/u);
  });

  it('derives aw.skill-static-assembly.v1, strips skillIncludes from bundle manifests, and leaves hasConfigDrivenRendering false', () => {
    const withInclude = validatePluginManifest('/tmp/inc', baseManifest('inc', {
      skills: './skills',
      buildConfig: {
        skillIncludes: {
          'core-rules': { source: './shared/core-rules.md' },
        },
      },
    }));
    expect(deriveAwCapabilitiesFromManifest(withInclude)).toContain(SKILL_STATIC_ASSEMBLY_CAPABILITY);
    expect(deriveAwCapabilitiesFromManifest(withInclude)).toContain('aw.plugin-build-config.v1');
    expect(hasConfigDrivenRendering(withInclude)).toBe(false);

    const bundle = createBundleSourceManifest({
      rootDir: '/tmp/inc',
      manifestPath: '/tmp/inc/.agents-plugin/plugin.json',
      manifest: withInclude,
    });
    expect(bundle.buildConfig).toBeUndefined();

    const withSourceDir = validatePluginManifest('/tmp/dir', baseManifest('dir', {
      skills: './skills',
      buildConfig: {
        skillRuntimeFiles: [
          { skill: 'demo', target: 'principles', sourceDir: './shared/principles/design' },
          { skill: 'demo', target: 'principles', sourceDir: './shared/principles/execution' },
        ],
      },
    }));
    expect(deriveAwCapabilitiesFromManifest(withSourceDir)).toContain(SKILL_STATIC_ASSEMBLY_CAPABILITY);

    const withNonLegacyTarget = validatePluginManifest('/tmp/play', baseManifest('play', {
      skills: './skills',
      buildConfig: {
        skillRuntimeFiles: [
          { skill: 'demo', target: 'playbooks/implement.md', source: './shared/implement.md' },
        ],
      },
    }));
    expect(deriveAwCapabilitiesFromManifest(withNonLegacyTarget)).toContain(SKILL_STATIC_ASSEMBLY_CAPABILITY);

    const legacyOnly = validatePluginManifest('/tmp/legacy', baseManifest('legacy', {
      skills: './skills',
      buildConfig: {
        skillRuntimeFiles: [
          { skill: 'demo', target: 'references/guide.md', source: './shared/guide.md' },
        ],
      },
    }));
    expect(deriveAwCapabilitiesFromManifest(legacyOnly)).not.toContain(SKILL_STATIC_ASSEMBLY_CAPABILITY);
  });

  it('enforces reserved targets, sourceIdentity exclusions, include limits, sourceDir constraints, and post-expansion command detection', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-static-assembly-core-'));
    tempDirs.push(root);

    // Reserved targets rejected
    for (const target of [
      'SKILL.md',
      'README.md',
      'LICENSE',
      'LICENSE.pstack.txt',
      'aw-plugin-requirements.json',
      'agents/openai.yaml',
      'evals/cases.json',
      'reports/summary.md',
      '.hidden/file.md',
      'references/.secret.md',
      'playbooks/',
    ]) {
      expect(() => validatePluginManifest(root, baseManifest('bad-target', {
        skills: './skills',
        buildConfig: {
          skillRuntimeFiles: [{ skill: 'demo', target, source: './shared/a.md' }],
        },
      }))).toThrow();
    }

    // sourceIdentity excluded paths rejected at manifest parse time
    for (const excluded of [
      './AGENTS.md',
      './CLAUDE.md',
      './evals/snippet.md',
      './reports/snippet.md',
      './.aw/snippet.md',
    ]) {
      expect(() => validatePluginManifest(root, baseManifest('bad-include', {
        skills: './skills',
        buildConfig: { skillIncludes: { bad: { source: excluded } } },
      }))).toThrow(/sourceIdentity/u);
      expect(() => validatePluginManifest(root, baseManifest('bad-source', {
        skills: './skills',
        buildConfig: { skillRuntimeFiles: [{ skill: 'demo', target: 'references/a.md', source: excluded }] },
      }))).toThrow(/sourceIdentity/u);
    }

    // Reject oversized, non-UTF8, and nested include files
    const incRoot = path.join(root, 'inc-checks');
    await fs.outputFile(path.join(incRoot, 'shared/huge.md'), 'x'.repeat(SKILL_INCLUDE_MAX_BYTES + 1));
    await fs.outputFile(path.join(incRoot, 'shared/bad-utf8.md'), Buffer.from([0xff, 0xfe, 0x00]));
    await fs.outputFile(path.join(incRoot, 'shared/nested.md'), 'Hello {{aw.include:other}}\n');
    await expect(loadDeclaredSkillIncludes(incRoot, {
      buildConfig: { skillIncludes: { huge: { source: './shared/huge.md' } } },
    })).rejects.toThrow(/byte limit/u);
    await expect(loadDeclaredSkillIncludes(incRoot, {
      buildConfig: { skillIncludes: { bad: { source: './shared/bad-utf8.md' } } },
    })).rejects.toThrow(/valid UTF-8/u);
    await expect(loadDeclaredSkillIncludes(incRoot, {
      buildConfig: { skillIncludes: { nested: { source: './shared/nested.md' } } },
    })).rejects.toThrow(/includeNestedPlaceholder/u);

    // sourceDir expansion: lexicographical, skips ordinary hidden files, rejects empty / symlink / excluded files
    const dirRoot = path.join(root, 'dir-checks');
    await fs.outputFile(path.join(dirRoot, 'shared/p/z.md'), '# Z\n');
    await fs.outputFile(path.join(dirRoot, 'shared/p/a.md'), '# A\n');
    await fs.outputFile(path.join(dirRoot, 'shared/p/sub/b.md'), '# B\n');
    await fs.outputFile(path.join(dirRoot, 'shared/p/.keep'), 'hidden\n');
    const expanded = await expandSkillRuntimeSourceDir(dirRoot, './shared/p', 'test.sourceDir');
    expect(expanded.map((entry) => entry.relativePath)).toEqual(['a.md', 'sub/b.md', 'z.md']);

    await fs.ensureDir(path.join(dirRoot, 'shared/empty'));
    await expect(expandSkillRuntimeSourceDir(dirRoot, './shared/empty', 'test.sourceDir'))
      .rejects.toThrow(/at least one regular non-hidden file/u);

    await fs.outputFile(path.join(dirRoot, 'shared/with-agents/AGENTS.md'), '# Agent\n');
    await expect(expandSkillRuntimeSourceDir(dirRoot, './shared/with-agents', 'test.sourceDir'))
      .rejects.toThrow(/sourceIdentity/u);

    await fs.outputFile(path.join(dirRoot, 'shared/real.md'), '# Real\n');
    await fs.ensureDir(path.join(dirRoot, 'shared/with-link'));
    await fs.symlink(
      path.join(dirRoot, 'shared/real.md'),
      path.join(dirRoot, 'shared/with-link/link.md'),
    );
    await expect(expandSkillRuntimeSourceDir(dirRoot, './shared/with-link', 'test.sourceDir'))
      .rejects.toThrow(/symbolic links/u);

    // Post-expansion CLI command detection via resolvePluginRequirements and sourceDir collision check
    const pluginRoot = path.join(root, 'cmd-plugin');
    await fs.outputFile(
      path.join(pluginRoot, 'skills/demo/SKILL.md'),
      '---\nname: demo\ndescription: demo\n---\n\n{{aw.include:cli-hint}}\n',
    );
    await fs.outputFile(path.join(pluginRoot, 'skills/demo/README.md'), '# Demo\n');
    await fs.outputFile(
      path.join(pluginRoot, 'shared/cli-hint.md'),
      '# Heading\n\n```bash\naw dev catalog publish --json\n```\n',
    );
    await fs.outputFile(path.join(pluginRoot, 'shared/a/dup.md'), 'A\n');
    await fs.outputFile(path.join(pluginRoot, 'shared/b/dup.md'), 'B\n');
    const validManifest = await validateSourcePluginManifest(pluginRoot, baseManifest('cmd-plugin', {
      skills: './skills',
      buildConfig: {
        skillIncludes: { 'cli-hint': { source: './shared/cli-hint.md', stripLeadingHeading: true } },
        skillRuntimeFiles: [{ skill: 'demo', target: 'principles', sourceDir: './shared/a' }],
      },
    }));
    const reqs = await resolvePluginRequirements({
      pluginRoot,
      manifest: validManifest,
      implementedCapabilities: [
        'aw.plugin-manifest.v4',
        'aw.plugin-skills.v1',
        'aw.plugin-build-config.v1',
        'aw.skill-static-assembly.v1',
        'aw.portable-skills.v1',
      ],
    });
    expect(reqs.detected).toContain('aw.catalog-publication.v2');
    expect(reqs.derived).toContain(SKILL_STATIC_ASSEMBLY_CAPABILITY);

    await expect(validateSourcePluginManifest(pluginRoot, baseManifest('cmd-plugin', {
      skills: './skills',
    }))).rejects.toThrow(/includeReferenceInvalid.*undeclared include "cli-hint"/u);

    await expect(validateSourcePluginManifest(pluginRoot, baseManifest('cmd-plugin', {
      skills: './skills',
      buildConfig: {
        skillIncludes: { 'cli-hint': { source: './shared/cli-hint.md', stripLeadingHeading: true } },
        skillRuntimeFiles: [
          { skill: 'demo', target: 'principles', sourceDir: './shared/a' },
          { skill: 'demo', target: 'principles', sourceDir: './shared/b' },
        ],
      },
    }))).rejects.toThrow(/target collision/u);

    // Public JSON schema enforces 3-way exclusivity on skillRuntimeFiles entries
    expect(() => assertPluginManifestStructure(baseManifest('dual-source', {
      skills: './skills',
      buildConfig: {
        skillRuntimeFiles: [
          { skill: 'demo', target: 'principles', source: './shared/a/dup.md', sourceDir: './shared/a' },
        ],
      },
    }))).toThrow(/Invalid plugin manifest structure/u);
    expect(() => assertPluginManifestStructure(baseManifest('empty-source', {
      skills: './skills',
      buildConfig: {
        skillRuntimeFiles: [
          { skill: 'demo', target: 'principles' },
        ],
      },
    }))).toThrow(/Invalid plugin manifest structure/u);

    // Target validation rejects Windows drive paths and AW-reserved component resource paths
    for (const badTarget of ['C:/manual/page.md', 'owner.json', 'scripts/aw-runtime-config.mjs']) {
      expect(() => validatePluginManifest(root, baseManifest('bad-target', {
        skills: './skills',
        buildConfig: {
          skillRuntimeFiles: [{ skill: 'demo', target: badTarget, source: './shared/a/dup.md' }],
        },
      }))).toThrow(/Invalid buildConfig\.skillRuntimeFiles\[0\]\.target/u);
    }

    // Expanded sourceDir targets also reject AW-reserved paths like scripts/aw-runtime-config.mjs
    await fs.outputFile(path.join(pluginRoot, 'shared/reserved-scripts/aw-runtime-config.mjs'), 'export {};\n');
    await expect(validateSourcePluginManifest(pluginRoot, baseManifest('cmd-plugin', {
      skills: './skills',
      buildConfig: {
        skillIncludes: { 'cli-hint': { source: './shared/cli-hint.md' } },
        skillRuntimeFiles: [{ skill: 'demo', target: 'scripts', sourceDir: './shared/reserved-scripts' }],
      },
    }))).rejects.toThrow(/reserved Skill entry/u);

    // Case-insensitive sourceIdentity exclusions on includes and runtimeExports
    await fs.outputFile(path.join(pluginRoot, 'AGENTS.md'), '# Agents\n');
    expect(() => validatePluginManifest(pluginRoot, baseManifest('case-agents', {
      skills: './skills',
      buildConfig: { skillIncludes: { bad: { source: './agents.md' } } },
    }))).toThrow(/sourceIdentity/u);
    await expect(validateRuntimeExportSource({
      pluginRoot,
      name: 'agents-export',
      source: './AGENTS.md',
    })).rejects.toThrow(/sourceIdentity/u);
    await expect(validateRuntimeExportSource({
      pluginRoot,
      name: 'aw-export',
      source: './.aw/hidden.json',
    })).rejects.toThrow(/sourceIdentity/u);

    // Missing sourceDir fails closed even when scripts.node.build is declared
    await fs.outputFile(path.join(pluginRoot, 'scripts/build.mjs'), 'export {};\n');
    await expect(validateSourcePluginManifest(pluginRoot, baseManifest('cmd-plugin', {
      skills: './skills',
      scripts: { node: { build: { runner: 'node', path: './scripts/build.mjs' } } },
      buildConfig: {
        skillIncludes: { 'cli-hint': { source: './shared/cli-hint.md' } },
        skillRuntimeFiles: [{ skill: 'demo', target: 'principles', sourceDir: './shared/missing-dir' }],
      },
    }))).rejects.toThrow(/missing directory/u);

    // Non-SKILL.md files expanded by skillIncludes are scanned for CLI command capabilities and {{aw.command}}
    const nonMainRoot = path.join(root, 'non-main-include');
    await fs.outputFile(
      path.join(nonMainRoot, 'skills/demo/SKILL.md'),
      '---\nname: demo\ndescription: demo\n---\n\nSee `references/guide.md`.\n',
    );
    await fs.outputFile(path.join(nonMainRoot, 'skills/demo/README.md'), '# Demo\n');
    await fs.outputFile(path.join(nonMainRoot, 'shared/guide.md'), '# Guide\n\n{{aw.include:cli-hint}}\n');
    await fs.outputFile(
      path.join(nonMainRoot, 'shared/cli-hint.md'),
      '```bash\naw dev catalog publish --json\n```\n',
    );
    const nonMainManifest = await validateSourcePluginManifest(nonMainRoot, baseManifest('non-main-include', {
      skills: './skills',
      buildConfig: {
        skillIncludes: { 'cli-hint': { source: './shared/cli-hint.md' } },
        skillRuntimeFiles: [{ skill: 'demo', target: 'references/guide.md', source: './shared/guide.md' }],
      },
    }));
    const nonMainReqs = await resolvePluginRequirements({
      pluginRoot: nonMainRoot,
      manifest: nonMainManifest,
      implementedCapabilities: [
        'aw.plugin-manifest.v4',
        'aw.plugin-skills.v1',
        'aw.plugin-build-config.v1',
        'aw.skill-static-assembly.v1',
        'aw.portable-skills.v1',
      ],
    });
    expect(nonMainReqs.detected).toContain('aw.catalog-publication.v2');
    expect(nonMainReqs.observations).toContainEqual(expect.objectContaining({
      path: 'skills/demo/references/guide.md',
      capability: 'aw.catalog-publication.v2',
    }));

    // Non-SKILL.md files containing {{aw.command}} fail when manifest.command is omitted
    await fs.outputFile(path.join(nonMainRoot, 'shared/cli-hint.md'), 'Run `{{aw.command}} status`.\n');
    await expect(resolvePluginRequirements({
      pluginRoot: nonMainRoot,
      manifest: nonMainManifest,
      implementedCapabilities: [
        'aw.plugin-manifest.v4',
        'aw.plugin-skills.v1',
        'aw.plugin-build-config.v1',
        'aw.skill-static-assembly.v1',
        'aw.portable-skills.v1',
      ],
    })).rejects.toThrow(/\{\{aw\.command\}\} requires a command declaration/u);
  });
});
