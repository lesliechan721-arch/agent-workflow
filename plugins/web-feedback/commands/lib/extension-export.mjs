import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, toNamespacedPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { overlayInfo, PLUGIN_VERSION } from './pack.mjs';
import { FeedbackError } from './schema.mjs';
import { removeFile } from './store.mjs';

const DEFAULT_SOURCE = fileURLToPath(new URL('../extension', import.meta.url));
const MARKER = '.wf-extension-meta.json';
const FILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function conflict(path) {
  return new FeedbackError('extensionOutputConflict', '扩展导出目标包含其他文件：' + path, { exitCode: 1 });
}

async function inspect(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function ownedNames(out) {
  const path = join(out, MARKER);
  const stat = await inspect(path);
  if (!stat) return null;
  if (!stat.isFile()) throw conflict(path);
  let marker;
  try {
    marker = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw conflict(path);
  }
  if (marker?.schemaVersion !== 1 || marker.owner !== 'web-feedback' || !Array.isArray(marker.files)
    || !marker.files.every((file) => typeof file === 'string' && FILE_NAME.test(file))) throw conflict(path);
  return new Set(marker.files);
}

async function refreshDirectory(stage, out, files) {
  if (!(await inspect(out))?.isDirectory()) throw conflict(out);
  const owned = await ownedNames(out);
  const replace = new Set();
  for (const name of files) {
    const target = join(out, name);
    const current = await inspect(target);
    if (!current) continue;
    if (!current.isFile() || !owned?.has(name)) throw conflict(target);
    replace.add(name);
  }
  const added = [];
  try {
    for (const name of [...files, MARKER]) {
      const from = join(stage, name);
      const to = join(out, name);
      if (replace.has(name) || (name === MARKER && owned)) {
        await rename(from, to);
      } else {
        try {
          // Never replace a file created after the preflight check.
          await link(from, to);
          added.push(to);
        } catch (error) {
          if (error.code === 'EEXIST') throw conflict(to);
          throw error;
        }
      }
    }
  } catch (error) {
    for (const path of added.reverse()) await removeFile(path);
    throw error;
  }
}

/** Publish a staged bundle; refresh an existing directory one owned file at a time. */
export async function exportExtension({ out, sourceDir = DEFAULT_SOURCE, overlayPath } = {}) {
  if (!out) throw new FeedbackError('invalidArguments', '请用 --out 指定扩展目录。');
  const output = resolve(out);
  const overlay = await overlayInfo(overlayPath);
  const entries = await readdir(sourceDir, { withFileTypes: true }).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    throw new FeedbackError('extensionAssetsNotFound', '未找到插件的 Chrome 扩展资产。', { exitCode: 1 });
  });
  const names = entries.filter(({ name }) => FILE_NAME.test(name));
  if (!names.some(({ name }) => name === 'manifest.json')
    || names.some((entry) => !entry.isFile() || entry.name === 'overlay.js')) {
    throw new FeedbackError('extensionAssetsInvalid', 'Chrome 扩展目录的资产无效。', { exitCode: 1 });
  }
  const manifest = JSON.parse(await readFile(join(sourceDir, 'manifest.json'), 'utf8'));
  if (manifest?.manifest_version !== 3) {
    throw new FeedbackError('extensionAssetsInvalid', 'Chrome 扩展须使用 Manifest V3。', { exitCode: 1 });
  }
  const files = [...names.map(({ name }) => name), 'overlay.js'].sort();
  await mkdir(dirname(output), { recursive: true });
  const created = await mkdtemp(toNamespacedPath(join(dirname(output), '.wf-extension-')));
  const stage = join(dirname(output), basename(created));
  try {
    for (const { name } of names) await copyFile(join(sourceDir, name), join(stage, name));
    await copyFile(overlay.path, join(stage, 'overlay.js'));
    await writeFile(join(stage, MARKER), JSON.stringify({
      schemaVersion: 1, owner: 'web-feedback', version: PLUGIN_VERSION, files,
    }, null, 2) + '\n', { flag: 'wx' });
    if (await inspect(output)) {
      await refreshDirectory(stage, output, files);
    } else {
      try {
        await rename(stage, output);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
        await refreshDirectory(stage, output, files);
      }
    }
    return { out: output, version: PLUGIN_VERSION, files };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
