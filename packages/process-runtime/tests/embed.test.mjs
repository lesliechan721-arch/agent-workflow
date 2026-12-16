import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { embedProcessRuntime } from '../scripts/embed.mjs';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-process-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dist = path.join(root, 'dist');
  await fs.mkdir(path.join(dist, 'nested'), { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  return dist;
}

test('loads a standalone consumer, rewrites only module specifiers and replaces stale output', async (t) => {
  const dist = await fixture(t);
  const entry = path.join(dist, 'nested', 'consumer.js');
  const declaration = path.join(dist, 'consumer.d.ts');
  await fs.writeFile(entry, `
    export { quoteWindowsCommandLineArgument as quote } from '@lesliechan721/aw-process-runtime';
    export const label = '@lesliechan721/aw-process-runtime';
    export const load = () => import("@lesliechan721/aw-process-runtime");
  `);
  await fs.writeFile(declaration, 'export type Job = import("@lesliechan721/aw-process-runtime").WindowsJobInvocation;');
  const stale = path.join(dist, 'process-runtime', 'obsolete.js');
  await fs.mkdir(path.dirname(stale));
  await fs.writeFile(stale, 'obsolete');
  await embedProcessRuntime(dist);
  await assert.rejects(fs.stat(stale), { code: 'ENOENT' });
  const consumer = await import(pathToFileURL(entry).href);
  assert.equal(consumer.quote('two words'), '"two words"');
  assert.equal(consumer.label, '@lesliechan721/aw-process-runtime');
  assert.equal(typeof (await consumer.load()).runProviderProcess, 'function');
  const [specifier] = ts.preProcessFile(await fs.readFile(declaration, 'utf8')).importedFiles;
  const resolved = ts.resolveModuleName(specifier.fileName, declaration, { moduleResolution: ts.ModuleResolutionKind.NodeNext }, ts.sys).resolvedModule;
  assert.equal(resolved?.resolvedFileName, path.join(dist, 'process-runtime', 'index.d.ts'));
});

test('rejects symlinks before replacing any existing embedded files', async (t) => {
  const dist = await fixture(t);
  const foreign = path.join(path.dirname(dist), 'foreign');
  await fs.mkdir(foreign);
  const link = path.join(dist, 'process-runtime');
  await fs.symlink(foreign, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(embedProcessRuntime(dist), /processEmbedSymlinkUnsupported/);
  assert.equal(await fs.realpath(link), foreign);
  assert.deepEqual(await fs.readdir(foreign), []);
});

test('loads an escaped module specifier with no literal package name', async (t) => {
  const dist = await fixture(t);
  const entry = path.join(dist, 'escaped.js');
  await fs.writeFile(entry, String.raw`export * from '@lesliechan721/aw-process-\x72untime';`);
  await embedProcessRuntime(dist);
  assert.equal(typeof (await import(pathToFileURL(entry).href)).runProviderProcess, 'function');
});

test('rejects a linked ancestor before replacing stale output', async (t) => {
  const dist = await fixture(t);
  const alias = path.join(path.dirname(dist), 'alias');
  await fs.symlink(dist, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const root = path.join(alias, 'nested');
  await assert.rejects(embedProcessRuntime(root), /processEmbedSymlinkUnsupported/);
  assert.deepEqual(await fs.readdir(root), []);
});

// Test Value Gate: Vitest source tests load @lesliechan721/aw-process-runtime directly
// from packages/process-runtime instead of an embedded dist copy, so both Windows Job
// helper packages must be resolvable from this package's own dependency context.
test('resolves workspace Windows Job helper packages from process-runtime source context', async () => {
  const packagesRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  for (const arch of ['x64', 'arm64']) {
    const resolved = fileURLToPath(
      import.meta.resolve(`@lesliechan721/aw-windows-job-win32-${arch}/aw-windows-job.exe`),
    );
    const packageRoot = path.dirname(path.dirname(resolved));
    assert.equal(
      await fs.realpath(packageRoot),
      await fs.realpath(path.join(packagesRoot, `aw-windows-job-win32-${arch}`)),
    );
    assert.equal(path.relative(packageRoot, resolved), path.join('dist', 'aw-windows-job.exe'));
  }
});

test('preserves the cause for missing Windows helper packages and non-file exports', async (t) => {
  const dist = await fixture(t);
  await embedProcessRuntime(dist);
  const { resolveWindowsJobHelperPath } = await import(pathToFileURL(path.join(dist, 'process-runtime/index.js')).href);
  const resolve = (arch) => resolveWindowsJobHelperPath({ platform: 'win32', arch });
  const modules = path.join(dist, 'node_modules/@lesliechan721');
  const helper = path.join(modules, 'aw-windows-job-win32-x64');
  await assert.rejects(resolve('arm64'), (error) => {
    assert.equal(error.code, 'nativePackageUnavailable');
    assert.equal(error.cause.code, 'ERR_MODULE_NOT_FOUND');
    return true;
  });

  await fs.mkdir(path.join(helper, 'aw-windows-job.exe'), { recursive: true });
  await fs.writeFile(path.join(helper, 'package.json'), '{"exports":{"./aw-windows-job.exe":"./aw-windows-job.exe"}}');
  await assert.rejects(resolve('x64'), (error) => {
    assert.equal(error.code, 'nativePackageUnavailable');
    assert.match(error.cause.message, /not a file/u);
    return true;
  });
});
