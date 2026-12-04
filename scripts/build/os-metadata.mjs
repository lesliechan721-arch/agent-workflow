import fs from 'node:fs/promises';
import path from 'node:path';

import osMetadataRules from '../../packages/plugin-core/schemas/os-metadata-files.json' with { type: 'json' };

const OS_METADATA_EXACT_NAMES = new Set(osMetadataRules.exactNames);
const OS_METADATA_CASE_INSENSITIVE_NAMES = new Set(osMetadataRules.caseInsensitiveNames);
const OS_METADATA_PREFIXES = osMetadataRules.prefixes;

function asciiLowerCase(value) {
  return value.replace(/[A-Z]/gu, (char) => char.toLowerCase());
}

export function isOsMetadataFileName(name) {
  if (OS_METADATA_EXACT_NAMES.has(name)) return true;
  for (const prefix of OS_METADATA_PREFIXES) {
    if (name.length > prefix.length && name.startsWith(prefix)) return true;
  }
  return OS_METADATA_CASE_INSENSITIVE_NAMES.has(asciiLowerCase(name));
}

export function isIgnoredOsMetadataStat(name, stat) {
  return !stat.isSymbolicLink() && stat.isFile() && isOsMetadataFileName(name);
}

export async function copyFilterExcludingOsMetadata(sourcePath) {
  const name = path.basename(sourcePath);
  if (!isOsMetadataFileName(name)) return true;
  const stats = await fs.lstat(sourcePath).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!stats) return true;
  return !isIgnoredOsMetadataStat(name, stats);
}
