import path from 'node:path';
import { fileURLToPath } from 'node:url';

import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { runCli } from '../../src/index.js';
import { createPublisherFixture, execFileAsync, git, quietIo } from '../helpers/catalog-publisher-fixture.js';

const { temporaryRoot } = createPublisherFixture();

async function workspace(root: string) {
  await fs.ensureDir(root);
  expect(await runCli(['dev', 'catalog', 'create', '--workspace-root', root], {
    cwd: root, io: quietIo(),
  })).toBe(0);
}

async function initCi(cwd: string, ...args: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(['dev', 'catalog', 'init-ci', '--provider', 'github', '--json', ...args], {
    cwd, interactive: false,
    io: { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } },
  });
  return { exitCode, result: JSON.parse(stdout), stderr };
}

describe('Catalog GitHub workflow scaffold', () => {
  it('creates a two-job workflow from a Unicode Git subdirectory Workspace', async () => {
    const repo = await temporaryRoot('aw-init-ci-');
    await git(repo, ['init', '--initial-branch=main', '--quiet']);
    const workingDirectory = 'packages/目录-1';
    const root = path.join(repo, workingDirectory);
    await workspace(root);

    const created = await initCi(root, '--branch', 'catalog/latest', '--tag-pattern', 'releases/v*');
    expect(created.exitCode, created.stderr).toBe(0);
    expect(created.result).toMatchObject({
      schemaVersion: 2, command: 'dev.catalog.init-ci', status: 'success',
      data: {
        provider: 'github', workflowPath: path.join(repo, '.github', 'workflows', 'catalog.yml'),
        workspaceWorkingDirectory: workingDirectory, branch: 'catalog/latest',
        tagPattern: 'releases/v*', action: 'created', confirmation: null,
      },
    });

    const workflow = parse(await fs.readFile(created.result.data.workflowPath, 'utf8'));
    expect(workflow).toMatchObject({
      on: {
        pull_request: expect.anything(), push: { tags: ['releases/v*'] },
        workflow_dispatch: { inputs: { dry_run: { type: 'boolean' } } },
      },
      env: { AW_CLI_VERSION: expect.stringMatching(/^\d+\.\d+\.\d+/u) },
      jobs: {
        validate: { permissions: { contents: 'read' } },
        publish: {
          permissions: { contents: 'write' },
          concurrency: { group: 'aw-catalog-publish', 'cancel-in-progress': false },
        },
      },
    });
    for (const job of [workflow.jobs.validate, workflow.jobs.publish]) {
      expect(job.defaults.run['working-directory']).toBe(workingDirectory);
      expect(job.steps).toContainEqual(expect.objectContaining({ with: { 'node-version': '22' } }));
      const shell = job.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
      expect(shell).toContain('aw dev catalog status --json');
      expect(shell).toContain('plugins/*');
      expect(shell).toContain('.agents-plugin/plugin.json');
      for (const operation of ['validate', 'test', 'build']) expect(shell).toContain(`aw dev plugin ${operation}`);
    }
    const validateShell = workflow.jobs.validate.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
    expect(validateShell).toContain('aw dev catalog build --force --yes');
    expect(validateShell).toContain('aw dev catalog validate .aw/catalog');
    expect(validateShell).not.toContain('publish ci');
    expect(workflow.jobs.publish.steps).toContainEqual(expect.objectContaining({
      env: expect.objectContaining({
        RELEASE_TAG: '${{ github.ref_name }}', GH_TOKEN: '${{ github.token }}',
      }),
      run: expect.stringContaining('--expected-tag "$RELEASE_TAG"'),
    }));
    expect(workflow.jobs.publish.steps).toContainEqual(expect.objectContaining({
      if: 'always()', run: expect.stringContaining('rm -f'),
    }));
    const publishShell = workflow.jobs.publish.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
    expect(publishShell).toContain('chmod 700');
    expect(publishShell).toContain('GIT_ASKPASS');
    expect(publishShell).not.toContain('${{');
    expect(publishShell).not.toContain('scripts/release/');
  });

  it('keeps the original workflow until force and confirmation are both present', async () => {
    const root = await fs.realpath(await temporaryRoot('aw-init-ci-root-'));
    await git(root, ['init', '--quiet']);
    await workspace(root);
    const created = await initCi(root);
    expect(created.exitCode, created.stderr).toBe(0);
    expect(created.result.data).toMatchObject({
      workflowPath: path.join(root, '.github', 'workflows', 'catalog.yml'), workspaceWorkingDirectory: null,
      branch: 'catalog', tagPattern: 'release/catalog/v*', action: 'created',
    });
    const destination = created.result.data.workflowPath;
    await fs.writeFile(destination, '# Existing workflow\n');
    const needsForce = await initCi(root, '--yes');
    expect(needsForce.exitCode, needsForce.stderr).toBe(3);
    expect(needsForce.result).toMatchObject({
      data: { action: 'blocked', confirmation: null }, nextActions: [],
      diagnostics: [expect.objectContaining({ code: 'ciWorkflowAlreadyExists', message: expect.stringContaining('--force --yes') })],
    });
    const needsYes = await initCi(root, '--force');
    expect(needsYes.exitCode, needsYes.stderr).toBe(3);
    expect(needsYes.result).toMatchObject({
      data: { action: 'blocked', confirmation: { required: true, provided: false } },
      diagnostics: [expect.objectContaining({ code: 'confirmationRequired' })],
      nextActions: [expect.objectContaining({ requiresConfirmation: true,
        argv: ['aw', 'dev', 'catalog', 'init-ci', '--provider', 'github', '--force', '--json'] })],
    });
    expect(await fs.readFile(destination, 'utf8')).toBe('# Existing workflow\n');
    const replaced = await initCi(root, '--force', '--yes', '--tag-pattern', 'v*');
    expect(replaced.exitCode, replaced.stderr).toBe(0);
    expect(replaced.result.data).toMatchObject({
      action: 'overwritten', confirmation: { required: true, provided: true },
    });
    expect(parse(await fs.readFile(destination, 'utf8')).on.push.tags).toEqual(['v*']);
  });

  it.skipIf(process.platform === 'win32')('executes the generated validation step from the Unicode working directory', async () => {
    const repo = await temporaryRoot('aw-init-ci-unicode-');
    await git(repo, ['init', '--quiet']);
    const root = path.join(repo, '目录');
    await workspace(root);
    const created = await initCi(root);
    expect(created.exitCode, created.stderr).toBe(0);
    const workflow = parse(await fs.readFile(created.result.data.workflowPath, 'utf8'));
    const job = workflow.jobs.validate;
    const step = job.steps.find(({ name }: { name?: string }) => name === 'Validate and build the Catalog Workspace');
    const cli = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
    await execFileAsync(job.defaults.run.shell, [
      '-ec', `aw() { "$AW_TEST_NODE" "$AW_TEST_CLI" "$@"; }\n${step.run}`,
    ], {
      cwd: path.join(repo, job.defaults.run['working-directory']),
      env: { ...process.env, AW_TEST_NODE: process.execPath, AW_TEST_CLI: cli },
      timeout: 10000,
    });
    expect(await fs.pathExists(path.join(root, '.aw', 'catalog', 'catalog-manifest.json'))).toBe(true);
  });

  it('scaffolds outside Git and warns how to start tracking the workflow', async () => {
    const root = await fs.realpath(await temporaryRoot('aw-init-ci-non-git-'));
    await workspace(root);
    const created = await initCi(root);
    expect(created.exitCode, created.stderr).toBe(0);
    expect(created.result).toMatchObject({
      status: 'success',
      data: { workflowPath: path.join(root, '.github', 'workflows', 'catalog.yml'), workspaceWorkingDirectory: null },
      diagnostics: [expect.objectContaining({
        code: 'gitWorkspaceMissing', severity: 'warning', message: expect.stringContaining('git init'),
      })],
    });
    expect(await fs.pathExists(created.result.data.workflowPath)).toBe(true);
  });

  it.each(['parent symlink', 'target symlink', 'target directory'] as const)('refuses an unsafe %s after confirmation', async (unsafe) => {
    const root = await fs.realpath(await temporaryRoot('aw-init-ci-unsafe-'));
    const outside = await fs.realpath(await temporaryRoot('aw-init-ci-outside-'));
    await git(root, ['init', '--quiet']);
    await workspace(root);
    const parent = path.join(root, '.github', 'workflows');
    const destination = path.join(parent, 'catalog.yml');
    await fs.outputFile(path.join(outside, 'catalog.yml'), 'foreign');
    if (unsafe === 'parent symlink') {
      await fs.ensureDir(path.dirname(parent));
      await fs.symlink(outside, parent, 'junction');
    } else {
      await fs.ensureDir(parent);
      if (unsafe === 'target symlink') await fs.symlink(path.join(outside, 'catalog.yml'), destination);
      else await fs.ensureDir(destination);
    }
    const blocked = await initCi(root, '--force', '--yes');
    expect(blocked.exitCode, blocked.stderr).toBe(3);
    expect(blocked.result.diagnostics).toEqual([expect.objectContaining({ code: 'ciWorkflowPathUnsafe' })]);
    expect(await fs.readFile(path.join(outside, 'catalog.yml'), 'utf8')).toBe('foreign');
    const stats = await fs.lstat(unsafe === 'parent symlink' ? parent : destination);
    expect(unsafe === 'target directory' ? stats.isDirectory() : stats.isSymbolicLink()).toBe(true);
  });

  it('rejects invalid providers, tag patterns and shell-sensitive paths before writing', async () => {
    const repo = await fs.realpath(await temporaryRoot('aw-init-ci-input-'));
    await git(repo, ['init', '--quiet']);
    await workspace(repo);
    for (const args of [
      ['--provider', 'gitlab'],
      ...['/v*', 'release/**/v*', 'release?/v*', 'release[x]/v*', 'release../v*',
        'release space/v*', 'release"/v*', 'release/v**', 'release./v*', 'release.LoCk/v*',
        'release//v*'].map((pattern) => ['--tag-pattern', pattern]),
    ]) {
      const failed = await initCi(repo, ...args);
      expect(failed.exitCode, failed.stderr).toBe(2);
      expect(failed.result.status).toBe('failed');
    }
    for (const name of ['with space', '-leading', 'shell$(command)', 'workflow#comment']) {
      const root = path.join(repo, name);
      await workspace(root);
      const failed = await initCi(root);
      expect(failed.exitCode, failed.stderr).toBe(2);
      expect(failed.result).toMatchObject({ status: 'failed', diagnostics: [{ code: 'invalidArguments' }] });
    }
    expect(await fs.pathExists(path.join(repo, '.github'))).toBe(false);
  });

});
