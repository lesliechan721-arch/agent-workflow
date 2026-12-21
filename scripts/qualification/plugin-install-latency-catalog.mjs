import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sourceRevision = 'ea1e15136e3ec3984ee3fad46eb990925c2fe840';
const sourceTree = 'a95aec3f403b0a63a7709b0e6d23afe3fa4f0154';
export const cloudCatalog = {
  sourceRevision, sourceTree,
  activeDigest: 'sha256:59a641e95fe222c5a1ca19ae79ccd151aaee62254deff5794a23d149f7bdcadd',
  manifestDigest: 'sha256:b14af9d58486ac79c5b56118b74bf972c9c2acf344fde584b8ffadbd44ab82c0',
};

async function main() {
  const [buildRoot, destination, ...extra] = process.argv.slice(2);
  if (buildRoot === '--help') {
    process.stdout.write(`Usage: node scripts/qualification/plugin-install-latency-catalog.mjs <built ${sourceRevision} archive> <new Catalog directory>\n`);
    return;
  }
  if (!buildRoot || !destination || extra.length) throw new Error('Supply the frozen staging build and new Catalog directory. See --help.');
  const source = path.resolve(buildRoot, 'packages/cli/plugins-dist');
  const target = path.resolve(destination);
  const manifest = await fs.readFile(path.join(source, 'catalog-manifest.json'));
  const manifestDigest = `sha256:${createHash('sha256').update(manifest).digest('hex')}`;
  const { activeDigest } = cloudCatalog;
  if (manifestDigest !== cloudCatalog.manifestDigest) throw new Error(`Frozen Catalog manifest digest mismatch. Got ${manifestDigest}.`);
  const workspace = JSON.parse(await fs.readFile(path.resolve(buildRoot, '.aw-workspace.json'), 'utf8'));
  const { validateCatalogSnapshotComplete } = await import(pathToFileURL(path.resolve(buildRoot, 'packages/cli/dist/src/utils/catalog-snapshot.js')));
  await fs.mkdir(target, { mode: 0o700 });
  try {
    for (const name of await fs.readdir(source)) {
      await fs.cp(path.join(source, name), path.join(target, name), { recursive: true, errorOnExist: true, force: false });
    }
    const marker = { schemaVersion: 1, kind: 'catalog', workspaceIdentity: workspace.workspaceIdentity, sourceIdentity: manifestDigest };
    await fs.writeFile(path.join(target, '.aw-generated.json'), `${JSON.stringify(marker, null, 2)}\n`, { flag: 'wx' });
    const { snapshotDigest, manifestDigest: verifiedManifest } = await validateCatalogSnapshotComplete(target);
    if (snapshotDigest !== activeDigest || verifiedManifest !== manifestDigest) {
      throw new Error(`Frozen Catalog transport digest mismatch. Got ${snapshotDigest} and ${verifiedManifest}.`);
    }
  } catch (error) {
    await fs.rm(target, { recursive: true, force: true });
    throw error;
  }
  process.stdout.write(`${JSON.stringify({ sourceRevision, sourceTree, catalog: target, activeDigest, manifestDigest })}\n`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
