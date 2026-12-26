import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { readEvalStatus } from '../../src/index.js';
import { bin, invoke, suiteDoc, temp, write } from './run-helpers.js';

it('cases validate distinguishes broad command bans from scoped restrictions', async () => {
  const root = await temp();
  const prompts = ['不要运行命令', '不要执行任何命令。', 'Do not run commands.',
    '不要执行测试命令', '不要运行写入命令', '不要执行业务命令', 'Do not run build commands', 'Do not run commands that write files.', '不要运行命令来修改文件'];
  await write(root, 'cases.json', { ...suiteDoc, cases: prompts.map((prompt, i) => ({
    id: 'c' + i, prompt, checks: [{ kind: 'trigger-loaded', skill: 'demo', id: 'load' }],
  })) });
  const result = invoke(root, 'cases', 'validate', 'cases.json');
  expect(result.exit, result.output).toBe(0);
  expect(result.data.warnings).toMatchObject([0, 1, 2].map(i => ({
    code: 'broadCommandBanMayBlockReadOnlyShell', severity: 'warn', ref: 'demo::c' + i,
  })));
});

it('adds only active journal intervals including the legacy first segment', async () => {
  const root = await temp();
  await write(root, 'grade.snapshot.json', { total: 1 });
  const events = ['completed', 'settled', 'started', 'aborted', 'started', 'settled']
    .map((status, seq) => JSON.stringify({ status, seq, t: [10, 20, 100, 120, 1000, 1005][seq] }));
  await fs.writeFile(path.join(root, 'progress.jsonl'), events.join('\n'));
  expect((await readEvalStatus(root)).elapsedMs).toBe(35);
});

it('compares matching attempts by check id and prints warnings from both grades', async () => {
  const root = await temp();
  const identity = { caseKey: 'demo::one', cellId: 'c', attempt: 1, trialPath: 'trials/one' };
  for (const gradeId of ['old', 'new']) {
    const old = gradeId === 'old';
    const dir = path.join(root, 'grades', gradeId);
    await fs.mkdir(dir, { recursive: true });
    const stable = { ...identity, attempt: 2, trialPath: 'trials/two', status: 'passed', checks: [] };
    const row = { ...identity, status: old ? 'failed' : 'passed',
      checks: [{ id: 'same', status: 'pass' }, { id: 'judge', status: old ? 'fail' : 'pass' }] };
    await write(dir, 'grade.json', { gradeId, summary: {}, cells: {}, warnings: [{ message: gradeId + ' warning' }],
      trials: old ? [row, stable] : [stable, row] });
  }
  const args = ['report', '.', '--grade', 'new', '--compare-grade', 'old'];
  expect.soft(invoke(root, ...args).data.flips).toEqual([{ ...identity, fromStatus: 'failed', toStatus: 'passed', changedCheckIds: ['judge'] }]);
  const result = spawnSync(process.execPath, [bin, ...args], { cwd: root, encoding: 'utf8' });
  for (const id of ['old', 'new']) expect.soft(result.stdout).toContain(id + ' warning');
});
