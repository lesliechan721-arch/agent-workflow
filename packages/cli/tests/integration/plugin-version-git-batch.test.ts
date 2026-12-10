import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import fs from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';

import {
  openGitObjectBatchSession,
  readGitBlobsBatch,
  readGitObjectsBatch,
} from '../../authoring/scripts/lib/plugin-version-check.mjs';

const tempDirs: string[] = [];
const firstObjectId = '1'.repeat(40);
const secondObjectId = '2'.repeat(40);
const sha256CommitId = 'a'.repeat(64);
const resolvedSha1TreeId = '3'.repeat(40);
const resolvedSha256TreeId = 'b'.repeat(64);

function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
}

async function createFakeGit(mode: string): Promise<{
  command: string;
  argsPrefix: string[];
  env: NodeJS.ProcessEnv;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-git-batch-test-'));
  tempDirs.push(root);
  const launcher = path.join(root, 'git.mjs');
  await fs.writeFile(launcher, [
    '#!/usr/bin/env node',
    "const chunks = [];",
    "for await (const chunk of process.stdin) chunks.push(chunk);",
    "const ids = Buffer.concat(chunks).toString('ascii').trim().split('\\n').filter(Boolean);",
    "const mode = process.env.AW_FAKE_GIT_BATCH_MODE;",
    "const write = (value) => process.stdout.write(value);",
    "if (mode !== 'silent') for (const [index, id] of ids.entries()) {",
    "  if (mode === 'missing') { write(`${id} missing\\n`); continue; }",
    "  if (mode === 'nonblob') { write(`${id} tree 0\\n\\n`); continue; }",
    "  if (mode === 'malformed') { write('malformed header\\n'); continue; }",
    "  if (mode === 'invalid-size') { write(`${id} blob nope\\n`); continue; }",
    "  if (mode === 'oversized') { write(`${id} blob 52428801\\n`); continue; }",
    "  if (mode === 'truncated') { write(`${id} blob 5\\nabc`); process.exit(0); }",
    "  if (mode === 'invalid-separator') { write(`${id} blob 3\\nabc!`); continue; }",
    "  if (mode === 'tree-success') {",
    `    const resolvedId = id.startsWith(${JSON.stringify(sha256CommitId)}) ? ${JSON.stringify(resolvedSha256TreeId)} : ${JSON.stringify(resolvedSha1TreeId)};`,
    "    const content = Buffer.from([0x31, 0x30, 0x30, 0x36, 0x34, 0x34, 0x20, 0x61, 0x00, 0x01, 0x02]);",
    "    write(`${resolvedId} tree ${content.length}\\n`);",
    "    write(content);",
    "    write('\\n');",
    "    continue;",
    "  }",
    "  if (mode === 'tree-wrong-type') { write(`${'3'.repeat(40)} blob 0\\n\\n`); continue; }",
    "  if (mode === 'tree-length-mismatch') { write(`${'b'.repeat(64)} tree 0\\n\\n`); continue; }",
    "  const content = index === 0 ? Buffer.from([0x61, 0x0a, 0x00, 0x62]) : Buffer.alloc(256 * 1024 + 17, 0x63);",
    "  write(`${id} blob ${content.length}\\n`);",
    "  for (let offset = 0; offset < content.length; offset += 997) write(content.subarray(offset, offset + 997));",
    "  write('\\n');",
    "}",
    "if (mode === 'nonzero') { process.stderr.write('synthetic cat-file failure\\n'); process.exit(7); }",
    "if (mode === 'stderr') process.stderr.write('synthetic stderr\\n');",
    "if (mode === 'signal') process.kill(process.pid, 'SIGTERM');",
    "if (mode === 'silent' || mode === 'complete-no-exit') {",
    "  process.on('SIGTERM', () => {});",
    "  setTimeout(() => process.exit(98), 10000);",
    "  setInterval(() => {}, 1000);",
    "}",
  ].join('\n'), 'utf8');
  return {
    command: process.execPath,
    argsPrefix: [launcher],
    env: { ...process.env, AW_FAKE_GIT_BATCH_MODE: mode },
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

describe('Git cat-file batch authoring source reader', () => {
  it('deduplicates object IDs and preserves binary and multi-chunk blob bytes', async () => {
    const result = await readGitBlobsBatch(repoRoot(), [
      firstObjectId,
      firstObjectId,
      secondObjectId,
    ], await createFakeGit('success'));

    expect([...result.keys()]).toEqual([firstObjectId, secondObjectId]);
    expect(result.get(firstObjectId)).toEqual(Buffer.from([0x61, 0x0a, 0x00, 0x62]));
    expect(result.get(secondObjectId)).toEqual(Buffer.alloc(256 * 1024 + 17, 0x63));
  });

  it.each([
    ['missing', 'is missing'],
    ['nonblob', 'is not a blob'],
    ['malformed', 'malformed header'],
    ['invalid-size', 'invalid size'],
    ['oversized', 'exceeds the size limit'],
    ['truncated', 'ended during a blob'],
    ['invalid-separator', 'invalid separator'],
    ['nonzero', 'synthetic cat-file failure'],
    ['stderr', 'synthetic stderr'],
    ['signal', process.platform === 'win32' ? 'with exit code 1' : 'signal SIGTERM'],
  ])('fails closed without hanging for %s output', async (mode, message) => {
    const startedAt = Date.now();
    await expect(readGitBlobsBatch(repoRoot(), [firstObjectId], {
      ...await createFakeGit(mode),
    })).rejects.toThrow(message);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it.each(['silent', 'complete-no-exit'])(
    'bounds a %s cat-file child from spawn through exit',
    async (mode) => {
      const startedAt = Date.now();
      await expect(readGitBlobsBatch(repoRoot(), [firstObjectId], {
        ...await createFakeGit(mode),
        operationTimeoutMs: 50,
      })).rejects.toMatchObject({
        code: 'gitFailed',
        message: 'Git cat-file batch timed out.',
      });
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    },
  );

  it('reads commit tree specs in batch for both SHA-1 and SHA-256 object IDs', async () => {
    const sha1Spec = `${firstObjectId}^{tree}`;
    const sha256Spec = `${sha256CommitId}^{tree}`;
    const result = await readGitObjectsBatch(repoRoot(), [
      sha1Spec,
      sha1Spec,
      sha256Spec,
    ], {
      ...await createFakeGit('tree-success'),
      expectedType: 'tree',
    });

    expect([...result.keys()]).toEqual([sha1Spec, sha256Spec]);
    expect(result.get(sha1Spec)).toEqual({
      objectId: resolvedSha1TreeId,
      type: 'tree',
      content: Buffer.from([0x31, 0x30, 0x30, 0x36, 0x34, 0x34, 0x20, 0x61, 0x00, 0x01, 0x02]),
    });
    expect(result.get(sha256Spec)).toEqual({
      objectId: resolvedSha256TreeId,
      type: 'tree',
      content: Buffer.from([0x31, 0x30, 0x30, 0x36, 0x34, 0x34, 0x20, 0x61, 0x00, 0x01, 0x02]),
    });
  });

  it('rejects invalid tree specs, wrong object types, and mismatched tree OID lengths', async () => {
    await expect(readGitObjectsBatch(repoRoot(), [`${firstObjectId}^{commit}`], {
      expectedType: 'tree',
    })).rejects.toThrow('invalid tree object spec');

    await expect(readGitObjectsBatch(repoRoot(), [`${firstObjectId}^{tree}`], {
      ...await createFakeGit('tree-wrong-type'),
      expectedType: 'tree',
    })).rejects.toThrow('is not a tree');

    await expect(readGitObjectsBatch(repoRoot(), [`${firstObjectId}^{tree}`], {
      ...await createFakeGit('tree-length-mismatch'),
      expectedType: 'tree',
    })).rejects.toThrow('malformed header');

    await expect(readGitObjectsBatch(repoRoot(), [`${firstObjectId}^{tree}`], {
      ...await createFakeGit('missing'),
      expectedType: 'tree',
    })).rejects.toThrow('is missing');
  });

  it('supports lazy commit-by-commit tree and blob reads over one interactive session with clean early close', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-git-batch-session-'));
    tempDirs.push(root);
    const launcher = path.join(root, 'interactive-git.mjs');
    const seenPath = path.join(root, 'seen.log');
    await fs.writeFile(launcher, [
      '#!/usr/bin/env node',
      "import fs from 'node:fs';",
      "import readline from 'node:readline';",
      "const rl = readline.createInterface({ input: process.stdin });",
      "for await (const line of rl) {",
      "  const spec = line.trim();",
      "  if (!spec) continue;",
      "  fs.appendFileSync(process.env.AW_SEEN_LOG, `${spec}\\n`);",
      "  if (spec.endsWith('^{tree}')) {",
      `    const content = Buffer.from([0x31, 0x30, 0x30, 0x36, 0x34, 0x34, 0x20, 0x61, 0x00, 0x01, 0x02]);`,
      `    process.stdout.write(\`${resolvedSha1TreeId} tree \${content.length}\\n\`);`,
      "    process.stdout.write(content);",
      "    process.stdout.write('\\n');",
      "  } else {",
      "    const content = Buffer.from('blob-body');",
      "    process.stdout.write(`${spec} blob ${content.length}\\n`);",
      "    process.stdout.write(content);",
      "    process.stdout.write('\\n');",
      "  }",
      "}",
    ].join('\n'), 'utf8');

    const session = openGitObjectBatchSession(repoRoot(), {
      command: process.execPath,
      argsPrefix: [launcher],
      env: { ...process.env, AW_SEEN_LOG: seenPath },
    });
    const treeSpec = `${firstObjectId}^{tree}`;
    const trees = await session.readObjects([treeSpec], 'tree');
    expect(trees.get(treeSpec)?.objectId).toBe(resolvedSha1TreeId);
    const blobs = await session.readObjects([secondObjectId], 'blob');
    expect(blobs.get(secondObjectId)?.content.toString('utf8')).toBe('blob-body');
    await session.close();

    expect((await fs.readFile(seenPath, 'utf8')).trim().split('\n')).toEqual([
      treeSpec,
      secondObjectId,
    ]);
  });
});
