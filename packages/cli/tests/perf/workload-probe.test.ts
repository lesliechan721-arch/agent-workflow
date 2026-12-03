import fs from 'node:fs';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import fsExtra from 'fs-extra';
import { expect, it } from 'vitest';

import { withSandboxFsProbe } from './workload-probe.js';

it('counts filesystem operations for sandbox paths only and keeps native realpath callable', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'aw-workload-probe-'));
  try {
    const sandbox = path.join(root, 'sandbox');
    const sibling = path.join(root, 'sandbox-neighbor');
    const data = path.join(sandbox, 'data.json');
    const outside = path.join(sibling, 'data.json');
    await mkdir(sandbox);
    await mkdir(sibling);
    await writeFile(data, '{"present":true}');
    await writeFile(outside, '{}');
    const canonicalSandbox = fs.realpathSync.native(sandbox);
    const canonicalData = path.join(canonicalSandbox, 'data.json');

    const { result, fs: work, byPath } = await withSandboxFsProbe(sandbox, async () => {
      const stat = await lstat(pathToFileURL(canonicalData));
      const parsed = await fsExtra.readJson(data);
      fs.readFileSync(Buffer.from(data));
      // A normalized path out of the sandbox can still share its string prefix.
      await fsExtra.readJson(`${sandbox}${path.sep}..${path.sep}sandbox-neighbor${path.sep}data.json`);
      const entries = await fsExtra.readdir(sandbox);
      const resolved = await promisify(fs.realpath.native)(sandbox);
      return { stat, parsed, entries, resolved };
    }, { includePaths: true });

    expect(result.stat.isFile()).toBe(true);
    expect(result.parsed).toEqual({ present: true });
    expect(result.entries).toEqual(['data.json']);
    expect(result.resolved).toBe(canonicalSandbox);
    expect(work).toEqual({ total: 5, lstat: 1, readFile: 2, readdir: 1, realpath: 1 });
    expect(byPath?.get(data)).toEqual({ total: 3, lstat: 1, readFile: 2, readdir: 0, realpath: 0 });
    expect(byPath?.has(outside)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('restores Node and fs-extra methods when a measured operation fails', async () => {
  const sandbox = await mkdtemp(path.join(tmpdir(), 'aw-workload-probe-'));
  try {
    const originalMethods = [lstat, fs.realpath, fs.realpath.native, fsExtra.readFile];
    const failure = new Error('measured operation failed');
    await expect(withSandboxFsProbe(sandbox, async () => {
      await lstat(sandbox);
      throw failure;
    })).rejects.toBe(failure);
    expect([lstat, fs.realpath, fs.realpath.native, fsExtra.readFile]).toEqual(originalMethods);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
