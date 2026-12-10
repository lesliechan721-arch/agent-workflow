import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';

import { runCli } from '../../src/index.js';
import { createPublisherFixture, git, plan, pushPreparedRef } from '../helpers/catalog-publisher-fixture.js';

const { createWorkspace } = createPublisherFixture();

async function ci(cwd: string, ...args: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(['dev', 'catalog', 'publish', 'ci', '--json', ...args], {
    cwd, interactive: false,
    io: { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } },
  });
  return { exitCode, result: JSON.parse(stdout), stderr };
}

describe('Catalog CI publisher', { timeout: 30_000 }, () => {
  it('requires explicit permission before accessing the remote or creating state', async () => {
    const { root } = await createWorkspace('1.2.3');
    await git(root, ['remote', 'remove', 'origin']);
    const blocked = await ci(root, '--remote', 'origin', '--branch', 'catalog/latest', '--expected-tag', 'release/catalog/v1.2.3');
    expect(blocked.exitCode, blocked.stderr).toBe(3);
    expect(blocked.result).toMatchObject({
      status: 'blocked', diagnostics: [expect.objectContaining({ code: 'confirmationRequired' })],
      data: { confirmation: { required: true, provided: false } },
      nextActions: [expect.objectContaining({ requiresConfirmation: true, argv: [
        'aw', 'dev', 'catalog', 'publish', 'ci', '--remote', 'origin', '--branch', 'catalog/latest',
        '--expected-tag', 'release/catalog/v1.2.3', '--json',
      ] })],
    });
    expect(await fs.pathExists(path.join(root, '.aw', 'publish'))).toBe(false);
  });

  it('previews a real commit and publishes an atomic branch and annotated tag', async () => {
    const { root, remote } = await createWorkspace('1.2.3');
    const index = path.join(root, '.git', 'index');
    const indexTimestamp = new Date('2000-01-01T00:00:00Z');
    await fs.utimes(index, indexTimestamp, indexTimestamp);
    const trackedFile = path.join(root, 'plugins', 'marketplace-source.json');
    const trackedStats = await fs.stat(trackedFile);
    // Force Git to refresh its cached stat data if optional index writes are enabled.
    await fs.utimes(trackedFile, trackedStats.atime, indexTimestamp);
    const indexBefore = await fs.readFile(index);
    const indexMtime = (await fs.stat(index, { bigint: true })).mtimeNs;
    const preview = await ci(root, '--dry-run', '--expected-tag', 'release/catalog/v1.2.3');
    expect(preview.exitCode, preview.stderr).toBe(0);
    expect(preview.result).toMatchObject({
      schemaVersion: 2, command: 'dev.catalog.publish.ci', status: 'success',
      data: {
        mode: 'dry-run', readyToPublish: true, journalState: 'absent', catalogVersion: '1.2.3', branch: 'catalog',
        tag: 'catalog-v1.2.3', snapshotDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
        planDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u), expectedCommit: expect.stringMatching(/^[0-9a-f]{40}$/u),
        confirmation: null,
      },
    });
    expect(preview.result.diagnostics).toEqual([]);
    expect(await fs.readFile(index)).toEqual(indexBefore);
    expect((await fs.stat(index, { bigint: true })).mtimeNs).toBe(indexMtime);
    expect(await fs.pathExists(path.join(root, '.aw', 'publish'))).toBe(false);
    expect(await git(remote, ['for-each-ref'])).toBe('');

    const published = await ci(root, '--yes', '--expected-tag', 'v1.2.3');
    expect(published.exitCode, published.stderr).toBe(0);
    expect(published.result.data).toMatchObject({
      mode: 'publish', tag: 'catalog-v1.2.3', planDigest: expect.stringMatching(/^sha256:/u),
      journalState: 'published', reconciliation: 'atomic', remoteWriteAttempted: true, remoteVerified: true,
    });
    expect(await git(remote, ['cat-file', '-t', 'refs/tags/catalog-v1.2.3'])).toBe('tag');
    expect(await git(remote, ['rev-parse', 'refs/tags/catalog-v1.2.3^{commit}'])).toBe(published.result.data.commit);
    expect(await git(remote, ['rev-parse', 'refs/heads/catalog'])).toBe(published.result.data.commit);

    const journal = path.join(root, '.aw', 'publish', '1.2.3', 'journal.json');
    const journalBefore = await fs.readFile(journal);
    const journalMtime = (await fs.stat(journal, { bigint: true })).mtimeNs;
    const publishedPreview = await ci(root, '--dry-run');
    expect(publishedPreview.exitCode, publishedPreview.stderr).toBe(0);
    expect(publishedPreview.result).toMatchObject({
      data: { readyToPublish: false, journalState: 'published', planDigest: published.result.data.planDigest },
      diagnostics: [expect.objectContaining({ code: 'catalogVersionAlreadyPublished', severity: 'warning' })],
    });
    expect(await fs.readFile(journal)).toEqual(journalBefore);
    expect((await fs.stat(journal, { bigint: true })).mtimeNs).toBe(journalMtime);
  });

  it('checks the release tag before writing a local plan or the remote', async () => {
    const { root, remote } = await createWorkspace('1.2.3');
    const invalid = await ci(root, '--dry-run', '--yes');
    expect(invalid.exitCode).toBe(2);
    for (const tag of [
      '1.2.3', '/v1.2.3', 'releases/v01.2.3', 'v1.2.3-01', 'releases//v1.2.3', 'releases./v1.2.3',
      'release.LoCk/v1.2.3', 'release..tags/v1.2.3', 'release*/v1.2.3', 'release/../v1.2.3',
    ]) {
      const malformed = await ci(root, '--expected-tag', tag);
      expect(malformed.exitCode, malformed.stderr).toBe(2);
      expect(malformed.result).toMatchObject({ status: 'failed', diagnostics: [{ code: 'invalidArguments' }] });
    }
    for (const mode of [[], ['--dry-run'], ['--yes']]) {
      const mismatch = await ci(root, ...mode, '--expected-tag', 'release/catalog/v1.2.4');
      expect(mismatch.exitCode, mismatch.stderr).toBe(3);
      expect(mismatch.result).toMatchObject({
        status: 'blocked', diagnostics: [expect.objectContaining({ code: 'catalogVersionTagMismatch' })],
      });
    }
    expect(await fs.pathExists(path.join(root, '.aw', 'publish'))).toBe(false);
    expect(await git(remote, ['for-each-ref'])).toBe('');
  });

  it('rejects an invalid branch before confirmation or remote validation', async () => {
    const { root } = await createWorkspace();
    for (const mode of [[], ['--dry-run'], ['--yes']]) {
      const invalid = await ci(root, ...mode, '--remote', 'missing', '--branch', 'catalog/bad..branch');
      expect(invalid.exitCode, invalid.stderr).toBe(2);
      expect(invalid.result).toMatchObject({ status: 'failed', diagnostics: [{ code: 'invalidArguments' }] });
    }
    expect(await fs.pathExists(path.join(root, '.aw', 'publish'))).toBe(false);
  });

  it('reuses a prepared journal when previewing a persisted plan', async () => {
    const { root } = await createWorkspace();
    const publication = await plan(root);
    const before = await fs.readFile(publication.journalPath);
    const preview = await ci(root, '--branch', publication.branch, '--dry-run');
    expect(preview.exitCode, preview.stderr).toBe(0);
    expect(preview.result).toMatchObject({
      data: { readyToPublish: true, journalState: 'prepared', planDigest: publication.planDigest }, diagnostics: [],
    });
    expect(await fs.readFile(publication.journalPath)).toEqual(before);
  });

  it('enforces the same local journal and Git ignore requirements in both modes', async () => {
    const { root, remote } = await createWorkspace();
    const journal = path.join(root, '.aw', 'publish', '1.0.0', 'journal.json');
    await fs.outputFile(journal, '{damaged');
    const damaged = await ci(root, '--dry-run');
    expect(damaged.exitCode, damaged.stderr).toBe(1);
    expect(damaged.result.diagnostics[0].message).toMatch(/journal.*damaged/u);
    expect((await ci(root, '--yes')).result.diagnostics).toEqual(damaged.result.diagnostics);
    expect(await fs.readFile(journal, 'utf8')).toBe('{damaged');
    await fs.remove(path.join(root, '.aw', 'publish'));

    await fs.writeFile(path.join(root, '.gitignore'), '');
    await git(root, ['add', '.gitignore']);
    await git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Track generated state']);
    const unignored = await ci(root, '--dry-run');
    expect(unignored.exitCode, unignored.stderr).toBe(1);
    expect(unignored.result.diagnostics[0].message).toMatch(/\.aw\/publish must be ignored by Git/u);
    expect((await ci(root, '--yes')).result.diagnostics).toEqual(unignored.result.diagnostics);
    expect(await fs.pathExists(path.join(root, '.aw', 'publish'))).toBe(false);
    expect(await git(remote, ['for-each-ref'])).toBe('');
  });

  it('rejects a version already on the remote branch when the CI journal is gone', async () => {
    const { root, remote } = await createWorkspace();
    const publication = await plan(root);
    await pushPreparedRef(publication, 'branch');
    await fs.remove(path.join(root, '.aw', 'publish'));
    const blocked = await ci(root, '--branch', publication.branch, '--dry-run');
    expect(blocked.exitCode, blocked.stderr).toBe(1);
    expect(blocked.result.diagnostics[0].message).toMatch(/branch already contains version 1\.0\.0/u);
    expect(await fs.pathExists(path.join(root, '.aw', 'publish'))).toBe(false);
    expect(await git(remote, ['for-each-ref', '--format=%(refname)'])).toBe('refs/heads/catalog/latest');
  });

  it('keeps the plan and leaves both refs untouched after a rejected atomic push', async () => {
    const { root, remote } = await createWorkspace();
    await git(remote, ['config', 'receive.advertiseAtomic', 'false']);
    const failed = await ci(root, '--yes');
    expect(failed.exitCode, failed.stderr).toBe(4);
    expect(failed.result).toMatchObject({
      status: 'partial', data: {
        mode: 'publish', catalogVersion: '1.0.0', branch: 'catalog', tag: 'catalog-v1.0.0', commit: null,
        planDigest: expect.stringMatching(/^sha256:/u), journalState: 'uncertain',
        remoteWriteAttempted: true, remoteVerified: false, expectedCommit: expect.stringMatching(/^[0-9a-f]{40}$/u),
      },
    });
    expect(await git(remote, ['for-each-ref'])).toBe('');
    const journal = path.join(root, '.aw', 'publish', '1.0.0', 'journal.json');
    const receipt = await fs.readFile(journal, 'utf8');
    const journalDirectory = path.dirname(journal);
    const index = path.join(journalDirectory, 'repository', '.git', 'index');
    const localPaths = [journalDirectory, index];
    const modificationTimes = () => Promise.all(localPaths.map(async (file) => (await fs.stat(file, { bigint: true })).mtimeNs));
    const originalTimes = await modificationTimes();
    const preview = await ci(root, '--dry-run');
    expect(preview.exitCode, preview.stderr).toBe(0);
    expect(preview.result).toMatchObject({
      data: {
        readyToPublish: true, journalState: 'uncertain',
        planDigest: failed.result.data.planDigest, expectedCommit: failed.result.data.expectedCommit,
      },
      diagnostics: [expect.objectContaining({ code: 'catalogPublicationJournalUncertain', severity: 'warning' })],
    });
    expect(await fs.readFile(journal, 'utf8')).toBe(receipt);
    expect(await modificationTimes()).toEqual(originalTimes);
    expect(await git(remote, ['for-each-ref'])).toBe('');

    await git(remote, ['config', 'receive.advertiseAtomic', 'true']);
    const recovered = await ci(root, '--yes');
    expect(recovered.exitCode, recovered.stderr).toBe(0);
    expect(recovered.result.data).toMatchObject({
      planDigest: failed.result.data.planDigest, commit: failed.result.data.expectedCommit,
      journalState: 'published', remoteWriteAttempted: true, remoteVerified: true,
    });
  });

});
