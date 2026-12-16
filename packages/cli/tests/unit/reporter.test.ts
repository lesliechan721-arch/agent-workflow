import { expect, it } from 'vitest';

import { createIoReporter } from '../../src/output/reporter.js';

it('keeps warning content intact with English source, scope and verbose event labels', () => {
  const lines: string[] = [];
  const reporter = createIoReporter({
    stdout: () => { throw new Error('unexpected stdout'); },
    stderr: line => lines.push(line),
  }, { commandName: 'plugin.install', verbose: true, debug: false, runId: 'test' });
  for (const scope of ['project', 'project', 'user'] as const) {
    reporter.notice({
      level: 'warning', source: { platform: 'codex', plugin: 'demo', scope },
      message: 'Missing plugin / marketplace cache at repo-managed/插件.',
    });
  }
  reporter.event({ type: 'native:rpc', message: 'Checking project scope' });
  expect(lines).toEqual([
    'Warning: Codex / demo / project: Missing plugin / marketplace cache at repo-managed/插件.\n',
    'Warning: Codex / demo / user: Missing plugin / marketplace cache at repo-managed/插件.\n',
    'Debug: native:rpc: Checking project scope\n',
  ]);
});
