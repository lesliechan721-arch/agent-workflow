import { copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const packageName = '@lesliechan721/aw-process-runtime';
const sourceRoot = fileURLToPath(new URL('../dist', import.meta.url));

async function checkAncestors(directory) {
  const parent = path.dirname(directory);
  if (parent !== directory) await checkAncestors(parent);
  if ((await lstat(directory)).isSymbolicLink()) throw new Error('processEmbedSymlinkUnsupported');
}

async function collectFiles(directory, files = []) {
  if ((await lstat(directory)).isSymbolicLink()) throw new Error('processEmbedSymlinkUnsupported');
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error('processEmbedSymlinkUnsupported');
    if (entry.isDirectory()) await collectFiles(filename, files);
    else if (entry.isFile() && /\.(?:js|mjs|d\.ts|d\.mts)$/.test(entry.name)) files.push(filename);
  }
  return files;
}

export async function embedProcessRuntime(distRoot) {
  const root = path.resolve(distRoot);
  const output = path.join(root, 'process-runtime');
  await checkAncestors(sourceRoot);
  await checkAncestors(root);
  const runtimeFiles = await collectFiles(sourceRoot);
  const consumerFiles = await collectFiles(root);
  await rm(output, { recursive: true, force: true });
  for (const source of runtimeFiles) {
    const destination = path.join(output, path.relative(sourceRoot, source));
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(source, destination);
  }
  for (const filename of consumerFiles) {
    if (filename.startsWith(output + path.sep)) continue;
    const original = await readFile(filename, 'utf8');
    let relative = path.relative(path.dirname(filename), path.join(output, 'index.js')).split(path.sep).join('/');
    if (!relative.startsWith('.')) relative = `./${relative}`;
    let rewritten = original;
    for (const specifier of ts.preProcessFile(original, true, true).importedFiles.reverse()) {
      if (specifier.fileName !== packageName) continue;
      // preProcessFile reports the decoded length. Scan the raw literal for its closing quote.
      const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, original);
      scanner.setTextPos(specifier.pos);
      scanner.scan();
      rewritten = rewritten.slice(0, specifier.pos + 1) + relative + rewritten.slice(scanner.getTextPos() - 1);
    }
    if (rewritten !== original) await writeFile(filename, rewritten);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const positional = process.argv.slice(2);
  let distRoot;
  if (positional.length === 2 && positional[0] === '--dist') distRoot = positional[1];
  else if (positional.length === 1 && !positional[0].startsWith('-')) distRoot = path.join(positional[0], 'dist');
  else throw new Error('Usage: embed.mjs <package-root> | --dist <dist-root>');
  await embedProcessRuntime(distRoot);
}
