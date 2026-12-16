import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { expect, it } from 'vitest';
import { loadSuites } from '../../src/index.js';

it('binds external bytes to the correct domain and rejects linked fixture inputs', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'suite-')));
  const source = path.join(root, 'suite.json');
  const read = async () => (await loadSuites([source]))[0].cases[0];
  try {
    const doc = {
      schemaVersion: 'aw.eval-suite.v1',
      suite: { id: 'a b', defaults: { maxTurns: 4 } },
      cases: [
        {
          id: 'trial',
          prompt: 'go',
          workspace: { fixtureDir: 'data', pathPrepend: ['bin'] },
          checks: [{ id: 'f', kind: 'file-exact', path: 'file', expectedFile: 'gold' }],
        },
      ],
    };
    await fs.writeFile(source, JSON.stringify(doc));
    for (const dir of ['data', 'bin']) await fs.mkdir(path.join(root, dir));
    await fs.writeFile(path.join(root, 'gold'), 'good');
    let prev = await read();
    expect(prev.caseDir).toMatch(/^a_b__trial__[0-9a-f]{8}$/);
    for (const target of ['data/x', 'bin/x', 'data/x', 'bin/x', 'defaults', 'gold']) {
      if (target === 'defaults') {
        doc.suite.defaults.maxTurns++;
        await fs.writeFile(source, JSON.stringify(doc));
      } else await fs.appendFile(path.join(root, target), 'a');
      const next = await read();
      expect(next.caseExecutionDigest === prev.caseExecutionDigest).toBe(target === 'gold');
      expect(next.gradingDigest === prev.gradingDigest).toBe(target !== 'gold');
      prev = next;
    }
    await fs.symlink(path.join(root, 'data'), path.join(root, 'bin/link'), 'junction');
    await expect(read()).rejects.toThrow();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

import { buildHtmlReportModel } from '../../src/index.js';
it('retains relative paths and clips each large UTF-8 evidence stream to 64 KiB', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'report-')));
  try {
    await fs.mkdir(path.join(root, 'trials/t'), { recursive: true });
    await fs.mkdir(path.join(root, 'grades/v1'), { recursive: true });
    await fs.writeFile(path.join(root, 'plan.snapshot.json'), '{"cells":[]}');
    await fs.writeFile(
      path.join(root, 'grades/v1/grade.json'),
      '{"gradeId":"v1","trials":[{"trialPath":"trials/t"}]}',
    );
    for (const file of ['trajectory.jsonl', 'workspace-diff.patch', 'final-output.md'])
      await fs.writeFile(path.join(root, 'trials/t', file), '轨'.repeat(30000));
    const model = await buildHtmlReportModel(root);
    const evidence = model.evidence['trials/t'];
    for (const item of [evidence.trajectory, evidence.diff]) {
      expect(item.path).toMatch(/^trials\/t\//);
      expect(item.truncated).toBe(true);
      expect(Buffer.byteLength(item.text)).toBeLessThanOrEqual(65536);
      expect(item.text).not.toContain('\ufffd');
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
