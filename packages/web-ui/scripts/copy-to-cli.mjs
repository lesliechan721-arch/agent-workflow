import { cp, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceRoot = fileURLToPath(new URL('../dist/', import.meta.url));

export async function copyWebUiToCli(distRoot) {
  const indexPath = path.join(sourceRoot, 'index.html');
  const info = await stat(indexPath).catch(() => null);
  if (!info?.isFile()) {
    throw new Error(`Missing built web-ui assets at ${indexPath}. Run @lesliechan721/aw-web-ui build first.`);
  }
  const output = path.join(path.resolve(distRoot), 'web');
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await cp(sourceRoot, output, { recursive: true });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const positional = process.argv.slice(2);
  let distRoot;
  if (positional.length === 2 && positional[0] === '--dist') distRoot = positional[1];
  else if (positional.length === 1 && !positional[0].startsWith('-')) distRoot = path.join(positional[0], 'dist');
  else throw new Error('Usage: copy-to-cli.mjs <package-root> | --dist <dist-root>');
  await copyWebUiToCli(distRoot);
}
