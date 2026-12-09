import path from 'node:path'

import fs from 'fs-extra'
import { expect, it } from 'vitest'

import { runCliEntry } from '../helpers/cli-entry.js'
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js'

it('blocks a concurrent development sync with a stale review and allows a retry', async () => {
  const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation()
  const run = (args: string[]) => runCliEntry([...args, '--json'], { cwd, env })
  const success = async (args: string[]) => {
    const result = await run(args)
    expect(result.exitCode, result.stdout || result.stderr).toBe(0)
    return result
  }

  await success(['dev', 'catalog', 'create'])
  await success(['dev', 'plugin', 'create', 'demo', '--description', 'Development sync fixture.', '--no-skills'])
  await success(['dev', 'source', 'activate'])
  await fs.writeFile(path.join(cwd, 'plugins', 'demo', 'README.md'), '# Updated plugin\n')
  await success(['dev', 'catalog', 'build', '--force', '--yes'])

  const sync = ['dev', 'source', 'sync', '--yes']
  const results = await Promise.all([run(sync), run(sync)])
  expect(results.map(({ exitCode }) => exitCode).sort()).toEqual([0, 3])
  expect(results.find(({ exitCode }) => exitCode === 3)?.parseJsonStdout()).toMatchObject({
    status: 'blocked', diagnostics: [{ code: 'catalogGenerationReviewStale' }],
  })
  expect((await success(sync)).parseJsonStdout()).toMatchObject({
    status: 'success', data: { active: { changed: false } },
  })
})
