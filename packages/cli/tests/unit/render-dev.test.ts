import { describe, expect, it } from 'vitest';
import { projectReceipt } from '../../src/output/receipt-projection.js';
import { renderPublicResult } from '../../src/output/render/views/index.js';

// Production behavior: the author sees domain facts without opening the JSON receipt.
describe('developer command views', () => {
  it('presents the catalog dashboard including every plugin and its dependencies', () => {
    const result = projectReceipt('dev.catalog.status', {
      ok: true,
      workspace: { root: '/workspace/catalog', valid: true, identity: 'workspace-digest' },
      catalog: { displayName: 'Example Catalog', version: '1.0.0-beta.1', channel: 'beta', valid: true },
      git: { checked: true, sourceHead: 'dddbd8d12345', clean: true },
      snapshot: { state: 'absent', path: '/workspace/catalog/dist/catalog', valid: false },
      plugins: [
        { name: 'author-tools', version: '0.2.0', sourceValid: true, dependencies: ['subagents'] },
        { name: 'subagents', version: '0.1.0', sourceValid: true, dependencies: [] },
      ],
      dependencyGraph: { valid: true, order: ['subagents', 'author-tools'] },
      issues: [],
    });
    expect(renderPublicResult(result)).toBe([
      '✓ SUCCESS  dev catalog status', '',
      'Catalog    Example Catalog · 1.0.0-beta.1 (beta)',
      'Workspace  /workspace/catalog (valid)',
      'Git        dddbd8d · clean',
      'Snapshot   absent', '',
      'Plugins (2)',
      'PLUGIN        VERSION  VALID  DEPENDENCIES',
      'author-tools  0.2.0    ✓      subagents',
      'subagents     0.1.0    ✓      -', '',
    ].join('\n'));
    expect(renderPublicResult(result, true)).toContain('workspace-digest');
  });

  it('preserves the full publication identity and journal evidence on an uncertain apply', () => {
    const planDigest = `sha256:${'a'.repeat(64)}`;
    const result = projectReceipt('dev.catalog.publish.apply', {
      ok: false, state: 'uncertain', journalState: 'prepared', remoteWriteAttempted: true, remoteVerified: false,
      planDigest, remote: 'release', branch: 'catalog/beta', tag: 'catalog-v1.0.0-beta.1',
      repositoryPath: '/internal/private-repo', journalPath: '/internal/private-journal',
      errors: [{ code: 'publicationUncertain', message: 'Could not verify remote refs.' }],
    }, { exitCode: 1 });
    const output = renderPublicResult(result, { tty: true, width: 60 });
    expect(output).toContain(planDigest);
    expect(output).toMatch(/Remote\s+release/u);
    expect(output).toMatch(/Branch\s+catalog\/beta/u);
    expect(output).toMatch(/Tag\s+catalog-v1\.0\.0-beta\.1/u);
    expect(output).toMatch(/Journal state\s+prepared/u);
    expect(output).toMatch(/Remote verified\s+no/u);
    expect(output).toMatch(/Errors[\s\S]*Next[\s\S]*reconcile/u);
    expect(renderPublicResult(result, true)).not.toContain('/internal/private-');
  });

  it('reports development version status and reserves changed paths and digests for verbose', () => {
    const result = projectReceipt('dev.plugin.status', {
      ok: true, policy: 'development', base: { requested: 'HEAD', commit: 'a1b2c3d4' }, checkedPlugins: 1,
      checks: [{ plugin: 'demo', ok: true, status: 'changed', baseVersion: '1.0.0', currentVersion: '1.0.0',
        productionChanged: true, baseDigest: 'old-digest', currentDigest: 'new-digest', changedPaths: ['skills/demo/SKILL.md'] }],
    });
    const output = renderPublicResult(result);
    expect(output).toMatch(/demo\s+1\.0\.0\s+1\.0\.0\s+changed/u);
    expect(output).not.toContain('skills/demo/SKILL.md');
    expect(output).not.toContain('old-digest');
    const verbose = renderPublicResult(result, true);
    expect(verbose).toContain('skills/demo/SKILL.md');
    expect(verbose).toContain('old-digest');
    expect(verbose).toContain('new-digest');
  });

  it('distinguishes ready and missing review finals without mistaking inspection success for quality', () => {
    const result = projectReceipt('dev.review.inspect', {
      ok: true, target: { kind: 'plugin', path: '/workspace/plugins/demo' },
      skills: [
        { skill: 'one', sourcePath: '/workspace/plugins/demo/skills/one', finalPath: '/workspace/out/one', state: 'ready',
          evidencePath: '/workspace/out/aw-source-binding.json', digest: 'final-digest', profile: { platform: 'codex', scope: 'project', inputDigest: 'input-digest' } },
        { skill: 'two', sourcePath: '/workspace/plugins/demo/skills/two', finalPath: null, state: 'missing', profile: { platform: 'codex', scope: 'project', inputDigest: null } },
      ],
    });
    const output = renderPublicResult(result);
    expect(output).toMatch(/one\s+codex\s+project\s+✓ ready/u);
    expect(output).toMatch(/two\s+codex\s+project\s+! missing/u);
    expect(output).not.toContain('final-digest');
    const verbose = renderPublicResult(result, true);
    expect(verbose).toContain('/workspace/plugins/demo/skills/one');
    expect(verbose).toContain('/workspace/out/one');
    expect(verbose).toContain('/workspace/out/aw-source-binding.json');
    expect(verbose).toContain('final-digest');
  });

  it('retains a recoverable Review output residue location without dumping arbitrary issue paths', () => {
    const result = projectReceipt('dev.review.prepare', {
      ok: false, target: { kind: 'plugin', path: '/workspace/plugins/demo' }, skills: [],
      issues: [
        { code: 'cleanupResidue', path: '/workspace/.aw-review-out-ABC123', message: 'Review output staging could not be removed.' },
        { code: 'materializationFailed', path: '/private/execution-context', message: 'Materialization failed.' },
      ],
    }, { exitCode: 1 });
    expect(renderPublicResult(result)).toContain('/workspace/.aw-review-out-ABC123');
    expect(renderPublicResult(result, true)).not.toContain('/private/execution-context');
  });

  it('identifies unavailable requirements blocking a Skill export', () => {
    const result = projectReceipt('dev.skill.export', {
      ok: false, plugin: { id: 'source/demo' }, scope: 'user', platform: 'generic', out: '/workspace/output',
      selectedSkills: [], errors: [{ code: 'awCapabilityUnsupported', message: 'The requested capability is unavailable.',
        missingCapabilities: ['aw.future.v2'], availableCapabilities: ['aw.plugin-skills.v1'] }],
    }, { exitCode: 1 });
    const output = renderPublicResult(result);
    expect(output).toContain('aw.future.v2');
    expect(output).not.toContain('aw.plugin-skills.v1');
    expect(renderPublicResult(result, true)).toContain('aw.plugin-skills.v1');
  });

});
