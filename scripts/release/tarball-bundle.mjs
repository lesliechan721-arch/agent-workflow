import { assertProductDependencies, captureCommand, computePackageTarballTreeDigest, WINDOWS_JOB_PACKAGE_NAMES } from './common.mjs';

const cliPackageName = '@lesliechan721/aw';
const evalPackageName = '@lesliechan721/agent-skill-eval';
const corePackageName = '@lesliechan721/aw-plugin-core';

async function readTarballPackageJson(tarballPath, options = {}) {
  await (options.validateTarball ?? computePackageTarballTreeDigest)(tarballPath);
  let stdout;
  try {
    ({ stdout } = await (options.captureCommand ?? captureCommand)(
      'tar',
      ['-xOf', tarballPath, 'package/package.json'],
    ));
  } catch (error) {
    throw new Error(`Package tarball ${tarballPath} is missing package/package.json.`, {
      cause: error,
    });
  }

  let packageJson;
  try {
    packageJson = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`Package tarball ${tarballPath} has an invalid package/package.json.`, {
      cause: error,
    });
  }
  if (!packageJson || typeof packageJson !== 'object' || Array.isArray(packageJson)) {
    throw new Error(`Package tarball ${tarballPath} has an invalid package/package.json.`);
  }
  return packageJson;
}

export async function validateLocalTarballBundle(bundle, options = {}) {
  const readPackageJson = options.readPackageJson ?? readTarballPackageJson;
  const [
    cliPackageJson,
    evalPackageJson,
    corePackageJson,
    ...nativePackages
  ] = await Promise.all([
    readPackageJson(bundle.cliTarballPath, options),
    readPackageJson(bundle.evalTarballPath, options),
    readPackageJson(bundle.coreTarballPath, options),
    ...(bundle.windowsJobTarballPaths ?? []).map((tarball) => readPackageJson(tarball, options)),
  ]);

  if (cliPackageJson.name !== cliPackageName) {
    throw new Error(`CLI tarball must contain package ${cliPackageName}.`);
  }
  if (evalPackageJson.name !== evalPackageName) {
    throw new Error(`Eval tarball must contain package ${evalPackageName}.`);
  }
  if (corePackageJson.name !== corePackageName) {
    throw new Error(`Plugin core tarball must contain package ${corePackageName}.`);
  }

  if (
    typeof cliPackageJson.version !== 'string'
    || cliPackageJson.version === ''
    || cliPackageJson.version !== evalPackageJson.version
    || cliPackageJson.version !== corePackageJson.version
  ) {
    throw new Error('All five CLI release tarballs must have the same package version.');
  }
  for (const manifest of [cliPackageJson, evalPackageJson, corePackageJson]) {
    assertProductDependencies(manifest, cliPackageJson.version);
  }

  if (nativePackages.length !== 2) throw new Error('Local CLI installation requires both Windows platform tarballs.');
  for (const [index, name] of WINDOWS_JOB_PACKAGE_NAMES.entries()) {
    const metadata = nativePackages[index];
    if (metadata.name !== name || metadata.version !== cliPackageJson.version
      || JSON.stringify(metadata.os) !== '["win32"]'
      || JSON.stringify(metadata.cpu) !== JSON.stringify([['x64', 'arm64'][index]])) {
      throw new Error(`Windows platform tarball must contain ${name} at the same package version with the correct OS and CPU.`);
    }
    assertProductDependencies(metadata, cliPackageJson.version);
  }
  return cliPackageJson.version;
}
