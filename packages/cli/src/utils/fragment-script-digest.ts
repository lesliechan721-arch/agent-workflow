import crypto from 'node:crypto';
import path from 'node:path';

import fs from 'fs-extra';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { canonicalizeIdentityValue, scanNodeImportContract, type FragmentProviderDeclaration, type FragmentScriptEntry } from '@lesliechan721/aw-plugin-core/manifest';

export function normalizeFragmentProvider(declaration: FragmentProviderDeclaration): Required<FragmentProviderDeclaration> {
  return { providerConfigKeys: [...(declaration.providerConfigKeys ?? [])].sort() };
}

function sha256(content: Buffer | string): string {
  return `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`;
}

async function collectBundleScriptFiles(rootDir: string): Promise<{
  files: Record<string, string>;
  filePaths: string[];
  digests: Map<string, string>;
}> {
  const files: Record<string, string> = {};
  const filePaths: string[] = [];
  const digests = new Map<string, string>();
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readDirectoryEntries(dir);
    for (const entry of entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const fullPath = path.join(dir, entry.name);
      const info = await fs.lstat(fullPath);
      if (info.isSymbolicLink()) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (info.isDirectory()) {
        await walk(fullPath, relative);
      } else if (info.isFile()) {
        filePaths.push(relative);
        if (/\.(?:[cm]?js|json)$/iu.test(entry.name)) {
          const content = await fs.readFile(fullPath);
          files[relative] = content.toString('utf8');
          digests.set(relative, sha256(content));
        }
      }
    }
  };
  await walk(rootDir, '');
  return { files, filePaths, digests };
}

export async function computeFragmentScriptClosureDigest({
  pluginRoot, entry, packageRoot,
}: {
  pluginRoot: string;
  entry: FragmentScriptEntry;
  packageRoot?: string;
}): Promise<string> {
  const { files, filePaths, digests } = await collectBundleScriptFiles(pluginRoot);
  const entryFile = entry.path.replace(/^\.\//u, '');
  const normalizedPackageRoot = packageRoot
    ? packageRoot.replace(/^\.(?:\/|$)/u, '').replace(/\/+$/u, '')
    : undefined;
  const packageJsonRelative = normalizedPackageRoot !== undefined
    ? (normalizedPackageRoot ? `${normalizedPackageRoot}/package.json` : 'package.json')
    : undefined;
  const pkgJson = packageJsonRelative && files[packageJsonRelative]
    ? JSON.parse(files[packageJsonRelative]) : undefined;
  const scan = scanNodeImportContract({
    files,
    filePaths,
    entryFiles: [entryFile],
    dependencies: Object.keys(pkgJson?.dependencies ?? {}),
    devDependencies: Object.keys(pkgJson?.devDependencies ?? {}),
  });
  if (scan.errors.length > 0) {
    throw new Error(`Invalid fragment script closure: ${scan.errors.join('; ')}`);
  }
  const closureDigests: Array<[string, string]> = [];
  for (const file of scan.files) {
    let digest = digests.get(file);
    if (!digest) {
      const content = await fs.readFile(path.join(pluginRoot, ...file.split('/')));
      digest = sha256(content);
    }
    closureDigests.push([file, digest]);
  }
  const packageIdentity: Array<[string, string]> = [];
  if (normalizedPackageRoot !== undefined) {
    const metaCandidates = [
      packageJsonRelative!,
      ...[
        'pnpm-lock.yaml',
        'package-lock.json',
        'npm-shrinkwrap.json',
      ].map((name) => (normalizedPackageRoot ? `${normalizedPackageRoot}/${name}` : name)),
    ];
    for (const specifier of [...scan.bareSpecifiers].sort()) {
      const depPkgRel = normalizedPackageRoot
        ? `${normalizedPackageRoot}/node_modules/${specifier}/package.json`
        : `node_modules/${specifier}/package.json`;
      metaCandidates.push(depPkgRel);
    }
    for (const rel of metaCandidates) {
      const fullPath = path.join(pluginRoot, ...rel.split('/'));
      if (await fs.pathExists(fullPath)) {
        packageIdentity.push([rel, digests.get(rel) ?? sha256(await fs.readFile(fullPath))]);
      }
    }
  }
  return sha256(canonicalizeIdentityValue({
    entry,
    files: closureDigests,
    ...(packageIdentity.length > 0 ? { packageIdentity } : {}),
  }));
}
