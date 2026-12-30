import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { expect, it } from 'vitest';

import { createTtyRuntimeStreams, runCliEntry } from '../helpers/cli-entry.js';

it('requires explicit headless startup and rejects invalid arguments before listening', async () => {
  const blocked = await runCliEntry(['ui']);
  expect(blocked.exitCode).toBe(3);
  expect(blocked.stderr).toContain('--no-open');
  expect((await runCliEntry(['ui'], { ...createTtyRuntimeStreams(), env: { CI: 'true' } })).exitCode).toBe(3);
  for (const args of [['--json'], ['--port', '0'], ['--port', '65536'], ['--port', '1abc'], ['--cwd', 'missing']]) {
    const result = await runCliEntry(['ui', ...args]);
    expect(result.exitCode).toBe(2);
    if (args[0] === '--port') expect(result.stderr).toContain('omit --port');
  }
});

it.skipIf(process.platform === 'win32')('opens a private session without printing the token on success', async () => {
  const launcher = process.platform === 'darwin' ? 'open' : 'xdg-open';
  await writeFile(launcher, `#!/usr/bin/env node
    const url = new URL(process.argv[2]);
    const auth = 'Bearer ' + url.hash.slice(7);
    fetch(url.origin + '/api/session/shutdown', { method: 'POST', headers: { Authorization: auth } })
      .then(async r => { if (!r.ok || !(await r.json()).accepted) process.exitCode = 1; });
  `, { mode: 0o755 });
  const output = await runCliEntry(['ui'], {
    ...createTtyRuntimeStreams(), env: { PATH: [process.cwd(), path.dirname(process.execPath)].join(path.delimiter) },
  });
  expect(output.exitCode).toBe(0);
  expect(output.stdout).toContain('started');
  expect(output.stdout + output.stderr).not.toMatch(/#token=|[\w-]{43}/u);
});
