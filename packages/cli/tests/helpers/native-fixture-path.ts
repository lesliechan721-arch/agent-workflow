import path from 'node:path';
import fs from 'fs-extra';

import { readEnvironmentValue } from '../../src/utils/state-paths.js';

type Client = 'claude' | 'codex';
// Track controlled fixture bin roots by normalized directory path so cloning env
// (e.g. `{ ...isolation.env, PATH: claude.binRoot }`) still preserves the sibling client.
const controlledDirectories = new Map<string, Client>();

function normalizeDirectoryKey(directory: string, windows: boolean): string {
  let resolved = path.resolve(directory);
  try { resolved = fs.realpathSync.native(resolved); } catch { /* Directory may not exist. */ }
  return windows ? resolved.toLowerCase() : resolved;
}

export async function installNativeFixturePath(env: NodeJS.ProcessEnv, client: Client, binRoot: string): Promise<void> {
  const windows = process.platform === 'win32';
  const inherited = readEnvironmentValue(env, 'PATH') ?? '';
  const otherClient: Client = client === 'claude' ? 'codex' : 'claude';
  const binRootKey = normalizeDirectoryKey(binRoot, windows);
  const seen = new Set<string>([binRootKey]);
  const directories: Array<{ directory: string; key: string }> = [];
  for (const raw of inherited.split(path.delimiter)) {
    const entry = raw.replace(/^"|"$/gu, '');
    if (!path.isAbsolute(entry)) continue;
    const key = normalizeDirectoryKey(entry, windows);
    if (seen.has(key)) continue;
    seen.add(key);
    directories.push({ directory: entry, key });
  }
  // Cover the union of Claude's fixed suffixes and Codex's supported PATHEXT entries.
  const extensions = windows ? ['', '.exe', '.com', '.cmd', '.bat'] : [''];
  const clients = ['claude', 'codex'].flatMap((name) => extensions.map((ext) => name + ext));
  const excluded = new Set(directories
    .filter(({ directory, key }) => controlledDirectories.get(key) !== otherClient
      && clients.some((name) => fs.existsSync(path.join(directory, name))))
    .map(({ directory }) => directory));
  const retained = [binRoot, ...directories.map(({ directory }) => directory).filter((directory) => !excluded.has(directory))];

  // Resolve before filtering so a later PATH entry cannot silently replace a removed tool.
  const node = windows ? 'node.exe' : 'node';
  const activeNodeDirKey = normalizeDirectoryKey(path.dirname(process.execPath), windows);
  const activeNodeExcluded = directories.some(({ directory, key }) => excluded.has(directory) && key === activeNodeDirKey);
  const tools = windows ? ['git.exe', 'sh.exe', 'tar.exe', 'cmd.exe', 'powershell.exe'] : ['git', 'sh', 'tar', 'ps'];
  const isFile = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.isFile();
  for (const tool of excluded.size ? [node, ...tools] : [node]) {
    const target = path.join(binRoot, tool);
    if (isFile(target)) continue;
    const first = directories.find(({ directory }) => isFile(path.join(directory, tool)))?.directory;
    let source = process.execPath;
    if (tool === node) {
      if (!activeNodeExcluded && first && !excluded.has(first)) continue;
    } else {
      if (!first || !excluded.has(first)) continue;
      source = path.join(first, tool);
    }
    try { await fs.symlink(source, target, 'file'); }
    catch (error) {
      if (!windows || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      await fs.copyFile(source, target);
    }
  }
  // Both controlled Windows launchers are npm .cmd shims.
  if (windows) {
    const pathExt = readEnvironmentValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD';
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATHEXT') delete env[key];
    env.PATHEXT = pathExt.split(';').some((ext) => ext.trim().toUpperCase() === '.CMD') ? pathExt : `${pathExt};.CMD`;
  }
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
  env.PATH = retained.join(path.delimiter);
  controlledDirectories.set(binRootKey, client);
}
