import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import * as evaluator from '@lesliechan721/agent-skill-eval';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

interface SuiteEntry {
  abs: string;
  rel: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isKnownLegacyEvalFile(rel: string, record: Record<string, unknown>): boolean {
  if ('suite' in record) return false;
  if (/^plugins\/agent-subagent\/skills\/spawn-subagent\/evals\/[^/]+\.json$/u.test(rel)) {
    return (isRecord(record.regression) && Array.isArray(record.cases)) ||
      (isRecord(record.profiles) && Array.isArray(record.groups));
  }
  return /^plugins\/git-toolkit\/skills\/git-(?:commit|reconcile)\/evals\/offline-cases\.json$/u.test(rel) &&
    typeof record.skill === 'string' && isRecord(record.policy) && Array.isArray(record.cases);
}

async function lstatOrNull(targetPath: string) {
  try {
    return await fs.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function assertNotSymlinkDir(targetPath: string, rel: string): Promise<boolean> {
  const st = await lstatOrNull(targetPath);
  if (!st) return false;
  if (st.isSymbolicLink()) {
    throw new Error(`Symbolic link is not allowed in eval suite discovery path: ${rel}. Replace it with a real directory.`);
  }
  return st.isDirectory();
}

async function discoverV1Suites(repoRoot: string): Promise<SuiteEntry[]> {
  const pluginsDir = path.join(repoRoot, 'plugins');
  const plugins = (await fs.readdir(pluginsDir)).sort();
  const v1Suites: SuiteEntry[] = [];

  for (const plugin of plugins) {
    const pluginDir = path.join(pluginsDir, plugin);
    if (!(await assertNotSymlinkDir(pluginDir, `plugins/${plugin}`))) continue;

    const manifestDir = path.join(pluginDir, '.agents-plugin');
    const hasManifestDir = await assertNotSymlinkDir(manifestDir, `plugins/${plugin}/.agents-plugin`);
    const skillsDir = path.join(pluginDir, 'skills');
    const hasSkills = await assertNotSymlinkDir(skillsDir, `plugins/${plugin}/skills`);
    const manifestStat = hasManifestDir && await lstatOrNull(path.join(manifestDir, 'plugin.json'));
    if (!manifestStat) {
      if (hasSkills) throw new Error(`Missing plugins/${plugin}/.agents-plugin/plugin.json. Restore the plugin manifest.`);
      continue;
    }
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      throw new Error(`Invalid plugin manifest node at plugins/${plugin}/.agents-plugin/plugin.json.`);
    }

    if (!hasSkills) continue;

    for (const skill of (await fs.readdir(skillsDir)).sort()) {
      const skillDir = path.join(skillsDir, skill);
      if (!(await assertNotSymlinkDir(skillDir, `plugins/${plugin}/skills/${skill}`))) continue;

      const evalsDir = path.join(skillDir, 'evals');
      if (!(await assertNotSymlinkDir(evalsDir, `plugins/${plugin}/skills/${skill}/evals`))) continue;

      for (const entry of (await fs.readdir(evalsDir)).sort()) {
        if (!entry.endsWith('.json')) continue;
        const abs = path.join(evalsDir, entry);
        const rel = `plugins/${plugin}/skills/${skill}/evals/${entry}`;
        const st = await fs.lstat(abs);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(
            `Eval suite entry ${rel} must be a regular file (symlinks and directories are rejected).`,
          );
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(await fs.readFile(abs, 'utf8'));
        } catch (error) {
          throw new Error(
            `Malformed JSON in ${rel}: ${error instanceof Error ? error.message : String(error)}. ` +
              'Fix the JSON syntax and re-run `pnpm --filter @lesliechan721/agent-skill-eval test:dist`.',
          );
        }

        if (!isRecord(parsed)) {
          throw new Error(
            `Expected a JSON object in ${rel}. Eval suites must declare "schemaVersion": "aw.eval-suite.v1".`,
          );
        }

        if (parsed.schemaVersion === 'aw.eval-suite.v1') {
          v1Suites.push({ abs, rel });
          continue;
        }
        if (parsed.schemaVersion !== undefined) {
          throw new Error(
            `Unsupported schemaVersion ${JSON.stringify(parsed.schemaVersion)} in ${rel}. ` +
              `Set "schemaVersion": "aw.eval-suite.v1" and verify with \`aw dev eval cases validate ${rel}\`.`,
          );
        }
        if (isKnownLegacyEvalFile(rel, parsed)) continue;

        throw new Error(
          `Missing "schemaVersion": "aw.eval-suite.v1" in ${rel}. ` +
            'Declare "schemaVersion": "aw.eval-suite.v1" for AW eval suites or move non-suite JSON out of evals/*.json.',
        );
      }
    }
  }

  return v1Suites;
}

async function validateRepoEvalSuites(repoRoot: string) {
  const v1Suites = await discoverV1Suites(repoRoot);
  if (v1Suites.length === 0) {
    throw new Error('No aw.eval-suite.v1 files discovered under plugins/*/skills/*/evals/*.json.');
  }

  for (const { abs, rel } of v1Suites) {
    let loaded: Awaited<ReturnType<typeof evaluator.loadSuites>>;
    try {
      loaded = await evaluator.loadSuites([abs]);
    } catch (error) {
      throw new Error(
        `Invalid aw.eval-suite.v1 file ${rel}: ${error instanceof Error ? error.message : String(error)}. ` +
          `Inspect with \`aw dev eval cases validate ${rel}\`.`,
      );
    }
    const warnings = evaluator.collectSuiteWarnings(loaded);
    if (warnings.length > 0) {
      throw new Error(
        `Suite warnings in ${rel}: ${JSON.stringify(warnings)}. ` +
          `Resolve all warnings and re-run \`aw dev eval cases validate ${rel}\`.`,
      );
    }
  }

  let allSuites: Awaited<ReturnType<typeof evaluator.loadSuites>>;
  try {
    allSuites = await evaluator.loadSuites(v1Suites.map((entry) => entry.abs));
  } catch (error) {
    throw new Error(
      `Cross-suite validation failed across ${v1Suites.length} aw.eval-suite.v1 files: ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        'Ensure every suite.id and case-insensitive caseDir is unique across the repository.',
    );
  }

  return { files: v1Suites.map((entry) => entry.rel), suites: allSuites };
}

it('validates all repository aw.eval-suite.v1 suites with zero warnings and unique suite identities', async () => {
  const { files, suites } = await validateRepoEvalSuites(REPO_ROOT);
  expect(files.length).toBeGreaterThan(0);
  expect(suites).toHaveLength(files.length);
  for (const suite of suites) {
    expect(suite.cases.length).toBeGreaterThan(0);
  }
});

it('rejects bad schemaVersion, missing schemaVersion, malformed JSON, duplicate suite IDs, symlinks, and ignores nested fixture JSON', async () => {
  const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'repo-suites-')));
  try {
    const validSuite = (suiteId: string) =>
      JSON.stringify({
        schemaVersion: 'aw.eval-suite.v1',
        suite: { id: suiteId },
        cases: [
          {
            id: 'basic',
            prompt: 'Inspect the repository.',
            checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
          },
        ],
      });

    async function writePluginFile(plugin: string, relInPlugin: string, content: string) {
      const manifest = path.join(tmpRoot, 'plugins', plugin, '.agents-plugin', 'plugin.json');
      await fs.mkdir(path.dirname(manifest), { recursive: true });
      await fs.writeFile(manifest, JSON.stringify({ name: plugin }));
      const target = path.join(tmpRoot, 'plugins', plugin, relInPlugin);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content);
      return target;
    }

    // Valid suite + nested intentionally broken fixture under evals/fixtures/ must pass (no false red).
    await writePluginFile('alpha', 'skills/s1/evals/cases.json', validSuite('alpha-core'));
    await writePluginFile(
      'alpha',
      'skills/s1/evals/fixtures/bad-plugin/skills/x/evals/broken.json',
      '{ not valid json',
    );
    const ok = await validateRepoEvalSuites(tmpRoot);
    expect(ok.files).toEqual(['plugins/alpha/skills/s1/evals/cases.json']);

    // Misspelled schemaVersion must fail with relative path.
    const badVer = await writePluginFile(
      'alpha',
      'skills/s1/evals/bad-version.json',
      JSON.stringify({ schemaVersion: 'aw.eval-suite.v2', suite: { id: 'bad' }, cases: [] }),
    );
    await expect(validateRepoEvalSuites(tmpRoot)).rejects.toThrow(
      /Unsupported schemaVersion "aw\.eval-suite\.v2" in plugins\/alpha\/skills\/s1\/evals\/bad-version\.json/u,
    );
    await fs.rm(badVer);

    // Missing schemaVersion in non-legacy plugin must fail (no silent skip).
    const missingVer = await writePluginFile(
      'alpha',
      'skills/s1/evals/missing-version.json',
      JSON.stringify({ suite: { id: 'missing' }, cases: [] }),
    );
    await expect(validateRepoEvalSuites(tmpRoot)).rejects.toThrow(
      /Missing "schemaVersion": "aw\.eval-suite\.v1" in plugins\/alpha\/skills\/s1\/evals\/missing-version\.json/u,
    );
    await fs.rm(missingVer);

    // Malformed JSON must fail with relative path.
    const brokenJson = await writePluginFile('alpha', 'skills/s1/evals/broken.json', '{oops');
    await expect(validateRepoEvalSuites(tmpRoot)).rejects.toThrow(
      /Malformed JSON in plugins\/alpha\/skills\/s1\/evals\/broken\.json/u,
    );
    await fs.rm(brokenJson);

    // Cross-suite duplicate suite.id must fail.
    const dupSuite = await writePluginFile('beta', 'skills/s2/evals/cases.json', validSuite('alpha-core'));
    await expect(validateRepoEvalSuites(tmpRoot)).rejects.toThrow(
      /Cross-suite validation failed across 2 aw\.eval-suite\.v1 files/u,
    );
    await fs.rm(dupSuite);

    // Symlink inside evals/*.json must be rejected.
    const outside = path.join(tmpRoot, 'outside.json');
    await fs.writeFile(outside, validSuite('outside-suite'));
    const linkPath = path.join(tmpRoot, 'plugins', 'alpha', 'skills', 's1', 'evals', 'linked.json');
    let symlinkCreated = false;
    try {
      await fs.symlink(outside, linkPath, 'file');
      symlinkCreated = true;
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        throw error;
      }
    }
    if (symlinkCreated) {
      await expect(validateRepoEvalSuites(tmpRoot)).rejects.toThrow(
        /plugins\/alpha\/skills\/s1\/evals\/linked\.json must be a regular file/u,
      );
      await fs.rm(linkPath);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

it.each([
  ['agent-subagent/skills/spawn-subagent', { regression: null, cases: [] }],
  ['agent-subagent/skills/spawn-subagent', { profiles: [], groups: false }],
  ['agent-subagent/skills/spawn-subagent', { regression: {}, cases: [], suite: {} }],
  ['git-toolkit/skills/git-commit', { skill: 1, policy: {}, cases: [] }],
  ['git-toolkit/skills/git-reconcile', { skill: 'git-reconcile', policy: [], cases: [] }],
  ['git-toolkit/skills/git-commit', { skill: 'git-commit', policy: {}, cases: false }],
] as const)('rejects malformed legacy exemptions for %s (%j)', async (skill, value) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-suites-'));
  try {
    const manifest = path.join(root, 'plugins', skill.split('/')[0], '.agents-plugin');
    const dir = path.join(root, 'plugins', skill, 'evals');
    await fs.mkdir(manifest, { recursive: true });
    await fs.writeFile(path.join(manifest, 'plugin.json'), '{}');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'offline-cases.json'), JSON.stringify(value));
    await expect(discoverV1Suites(root)).rejects.toThrow(/Missing "schemaVersion".*offline-cases\.json/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(['missing', 'linked'])('rejects a %s manifest for a plugin with skills', async kind => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'manifest-suites-')));
  try {
    const plugin = path.join(root, 'plugins', 'alpha');
    const dir = path.join(plugin, 'skills', 'demo', 'evals');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'suite.json'), JSON.stringify({ schemaVersion: 'aw.eval-suite.v1' }));
    if (kind === 'linked') {
      const outside = path.join(root, 'outside');
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, 'plugin.json'), '{}');
      await fs.symlink(outside, path.join(plugin, '.agents-plugin'), 'junction');
    }
    await expect(discoverV1Suites(root)).rejects.toThrow(
      kind === 'linked' ? /Symbolic link.*alpha\/.agents-plugin/ : /Missing.*alpha\/.agents-plugin\/plugin.json/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
