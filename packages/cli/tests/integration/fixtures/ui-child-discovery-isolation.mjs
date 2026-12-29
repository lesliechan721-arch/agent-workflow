import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cliEntry = fileURLToPath(new URL('../../../dist/index.js', import.meta.url));

function canonicalEntry(target) {
  try {
    const resolved = fs.realpathSync.native(target);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch {
    const resolved = path.resolve(target);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
}

function isCliEntryProcess(candidate) {
  return typeof candidate === 'string' && candidate.length > 0
    && canonicalEntry(candidate) === canonicalEntry(cliEntry);
}

// Keep spawned UI CLI children isolated from host OS App queries (such as
// Windows PowerShell Get-AppxPackage or macOS /Applications probes) without
// affecting nested plugin scripts spawned by those children.
if (isCliEntryProcess(process.argv[1])) {
  const [{ setPlatformDiscoveryOverridesForTests }, { setCodexDiscoveryOverridesForTests }] = await Promise.all([
    import('../../../dist/src/platforms/discovery.js'),
    import('../../../dist/src/utils/codex-executable-discovery.js'),
  ]);
  setCodexDiscoveryOverridesForTests({
    macApplicationsDirectories: [],
    queryRunner: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }),
    forceQueryRunner: true,
  });
  setPlatformDiscoveryOverridesForTests({
    macApplicationsDirectories: [],
    windowsApplicationsDirectories: [],
    linuxDesktopDirectories: [],
  });
}
