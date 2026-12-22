import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const OVERLAY_ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = path.resolve(OVERLAY_ROOT, '..', 'commands', 'assets', 'overlay.js');

export async function bundleOverlay({ overlayRoot = OVERLAY_ROOT } = {}) {
  const result = await build({
    absWorkingDir: overlayRoot,
    entryPoints: ['src/index.mjs'],
    outfile: 'overlay.js',
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    write: false,
    metafile: true,
    legalComments: 'none',
    logLevel: 'silent',
  });
  for (const output of Object.values(result.metafile.outputs)) {
    if (output.imports.length > 0) {
      throw new Error(`Overlay bundle must have zero external imports: ${output.imports.map((item) => item.path).join(', ')}`);
    }
  }
  if (result.outputFiles.length !== 1) {
    throw new Error('Overlay bundle must emit exactly one output file.');
  }
  return result.outputFiles[0].text;
}

export async function writeOverlayBundle(targetPath = DEFAULT_OUT, options) {
  const code = await bundleOverlay(options);
  const resolved = path.resolve(targetPath);
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, code, 'utf8');
  return { out: resolved, bytes: Buffer.byteLength(code, 'utf8') };
}

function isMain(url) {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(url);
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    process.stdout.write('用法：node overlay/build.mjs [--write | --out <path>]\n');
    return;
  }
  if (argv.length === 0 || (argv.length === 1 && argv[0] === '--write')) {
    const result = await writeOverlayBundle(DEFAULT_OUT);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (argv.length === 2 && argv[0] === '--out' && argv[1] && !argv[1].startsWith('--')) {
    const result = await writeOverlayBundle(argv[1]);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  process.stderr.write('build-overlay: 参数无效，请使用 --write 或 --out <path>。\n');
  process.exitCode = 2;
}

if (isMain(import.meta.url)) {
  await main();
}
