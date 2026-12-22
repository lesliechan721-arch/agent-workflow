import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeOverlayBundle } from '../overlay/build.mjs';

function isMain(url) {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(url);
}

export async function main() {
  const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const manifestPath = path.join(pluginRoot, '.agents-plugin', 'plugin.json');
  const manifestStat = await lstat(manifestPath);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
    throw new Error('plugin.json 必须是普通文件。');
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.name !== 'web-feedback' || manifest.scripts?.node?.packageRoot !== './overlay') {
    throw new Error('web-feedback staging 布局与构建声明不一致。');
  }
  const outPath = path.join(pluginRoot, 'commands', 'assets', 'overlay.js');
  const existing = await lstat(outPath).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
    throw new Error('commands/assets/overlay.js 必须是普通文件。');
  }
  await writeOverlayBundle(outPath, { overlayRoot: path.join(pluginRoot, 'overlay') });
}

if (isMain(import.meta.url)) {
  await main();
}
