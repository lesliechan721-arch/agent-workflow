import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'

import fs from 'fs-extra'
import { expect, it, vi } from 'vitest'

import { resolveCatalogGenerationStatePath } from '../../src/utils/catalog-generation-state.js'
import { setAtomicConfigBeforeRenameHookForTests } from '../../src/utils/plugin-config.js'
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
  const statePath = path.resolve(resolveCatalogGenerationStatePath(env))
  const callId = new AsyncLocalStorage<string>()
  const observedOldState = new Set<string>()
  let releaseCommit!: () => void
  const bothObservedOldState = new Promise<void>((resolve) => { releaseCommit = resolve })
  const originalReadJson = fs.readJson.bind(fs)
  const readJsonSpy = vi.spyOn(fs, 'readJson').mockImplementation((async (filePath: string, options?: unknown) => {
    const data = await (options === undefined
      ? originalReadJson(filePath)
      : originalReadJson(filePath, options as fs.JsonReadOptions))
    const id = callId.getStore()
    if (id && path.resolve(String(filePath)) === statePath) {
      observedOldState.add(id)
      if (observedOldState.size === 2) releaseCommit()
    }
    return data
  }) as typeof fs.readJson)
  setAtomicConfigBeforeRenameHookForTests(async (targetPath) => {
    if (path.resolve(targetPath) === statePath) await bothObservedOldState
  })

  let results: Awaited<ReturnType<typeof run>>[]
  try {
    results = await Promise.all([
      callId.run('first', () => run(sync)).finally(() => releaseCommit()),
      callId.run('second', () => run(sync)).finally(() => releaseCommit()),
    ])
  } finally {
    setAtomicConfigBeforeRenameHookForTests(undefined)
    readJsonSpy.mockRestore()
  }

  const diagnostics = JSON.stringify(results.map(({ exitCode, stdout, stderr }) => ({ exitCode, stdout, stderr })))
  expect(observedOldState.size, diagnostics).toBe(2)
  expect(results.map(({ exitCode }) => exitCode).sort(), diagnostics).toEqual([0, 3])
  expect(results.find(({ exitCode }) => exitCode === 3)?.parseJsonStdout()).toMatchObject({
    status: 'blocked', diagnostics: [{ code: 'catalogGenerationReviewStale' }],
  })
  expect((await success(sync)).parseJsonStdout()).toMatchObject({
    status: 'success', data: { active: { changed: false } },
  })
})
