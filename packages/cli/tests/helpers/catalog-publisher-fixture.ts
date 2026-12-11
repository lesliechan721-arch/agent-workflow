import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import fs from 'fs-extra';
import { afterEach, beforeEach } from 'vitest';

import {
  applyCatalogPublicationPlan,
  prepareCatalogPublicationPlan,
  type CatalogPublishPlanReceipt,
} from '../../src/commands/catalog-publish.js';
import { runCli } from '../../src/index.js';
import { createIsolatedTestEnv } from './test-isolation.js';
import { TestCommandDiagnostics } from './test-command-diagnostics.js';

export const execFileAsync = promisify(execFile);

const publisherTempBase = os.tmpdir();
const publisherPackageRoot = fileURLToPath(new URL('../..', import.meta.url));

export function quietIo() {
  return { stdout: () => undefined, stderr: () => undefined };
}

export async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd })).stdout.trim();
}

export async function plan(
  root: string,
  branch = 'catalog/latest',
): Promise<CatalogPublishPlanReceipt> {
  return prepareCatalogPublicationPlan({
    workspaceRoot: root,
    remote: 'origin',
    branch,
    env: process.env,
  });
}

export async function apply(root: string, publication: CatalogPublishPlanReceipt) {
  return applyCatalogPublicationPlan({
    workspaceRoot: root,
    remote: 'origin',
    branch: publication.branch,
    expectedPlanDigest: publication.planDigest,
    env: process.env,
  });
}

export async function pushPreparedRef(
  publication: CatalogPublishPlanReceipt,
  ref: 'branch' | 'tag' | 'both',
): Promise<void> {
  const repository = publication.repositoryPath!;
  const branch = `${publication.expectedCommit}:refs/heads/${publication.branch}`;
  const tag = `refs/tags/${publication.tag}:refs/tags/${publication.tag}`;
  const refs = ref === 'both' ? [branch, tag] : [ref === 'branch' ? branch : tag];
  await git(repository, ['push', '--quiet', '--atomic', publication.pushUrl, ...refs]);
}

export function createPublisherFixture() {
  const roots: string[] = [];

  let diagnostics: TestCommandDiagnostics | undefined;
  let currentSignal: AbortSignal | undefined;

  beforeEach(({ signal }) => {
    diagnostics = undefined;
    currentSignal = signal;
  });

  afterEach(async () => {
    try {
      await diagnostics?.finish();
    } catch (error) {
      // Leave unconfirmed state on disk, and do not let the next case delete it.
      roots.splice(0);
      throw error;
    }
    const cleanup = () => Promise.all(roots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    ));
    if (diagnostics) {
      // Windows can briefly hold directory handles after confirmed process-tree termination.
      await diagnostics.stage('cleanup', cleanup);
    } else {
      // Windows can also briefly hold Git/file handles after in-process fixture work completes.
      await cleanup();
    }
  });

  async function isolatedPublisherCase(testName: string): Promise<void> {
    diagnostics ??= new TestCommandDiagnostics('publisher', testName, currentSignal);
    await diagnostics.run(async () => {
      const childRoot = await fs.mkdtemp(path.join(publisherTempBase, 'awp-'));
      roots.push(childRoot);
      // Git environment overrides can redirect config, templates, and repository paths.
      const baseEnv = Object.fromEntries(Object.entries(process.env)
        .filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
      const childIsolation = await createIsolatedTestEnv({ rootDir: childRoot, baseEnv });
      // Each case keeps its own process and fixtures. The managed command confirms tree cleanup
      // before afterEach removes the directory, including when the Vitest signal is cancelled.
      await diagnostics!.command(process.execPath, [
        path.resolve(publisherPackageRoot, 'tests/helpers/catalog-publisher-case.mjs'),
        testName,
        childRoot,
      ], {
        cwd: childIsolation.layout.fixtureCwd,
        env: {
          ...childIsolation.env,
          GIT_CONFIG_GLOBAL: path.join(childIsolation.layout.homeDir, '.gitconfig'),
          GIT_CONFIG_NOSYSTEM: '1',
        },
        onStderr: (text) => process.stderr.write(text),
      });
    });
  }

  async function temporaryRoot(prefix: string): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    roots.push(root);
    return root;
  }

  async function createWorkspace(
    version = '1.0.0',
    existingRemote?: string,
  ): Promise<{ root: string; remote: string }> {
    const root = await temporaryRoot('aw-catalog-journal-workspace-');
    const remote = existingRemote ?? await temporaryRoot('aw-catalog-journal-remote-');
    if (existingRemote === undefined) {
      await execFileAsync('git', ['init', '--bare', '--quiet', remote]);
    }
    await execFileAsync('git', ['init', '--quiet'], { cwd: root });
    await runCli([
      'dev', 'catalog', 'create', '--workspace-root', root, '--catalog-version', version,
      '--owner-url', 'https://catalog.example.com/journal-test',
    ], { cwd: root, io: quietIo() });
    await runCli([
      'dev', 'plugin', 'create', 'journal-test', '--description', 'Journal test.', '--no-skills',
      '--workspace-root', root,
    ], { cwd: root, io: quietIo() });
    await execFileAsync('git', ['add', '.'], { cwd: root });
    await execFileAsync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '--quiet', '-m', 'initial',
    ], { cwd: root });
    await execFileAsync('git', ['remote', 'add', 'origin', remote], { cwd: root });
    return { root, remote };
  }

  return { createWorkspace, temporaryRoot, isolatedPublisherCase };
}
