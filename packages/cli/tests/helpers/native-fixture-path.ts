import path from 'node:path';
import fs from 'fs-extra';

import { readEnvironmentValue } from '../../src/utils/state-paths.js';

type Client = 'claude' | 'codex';
// Some tests compose both fixtures in the same environment.
const installed = new WeakMap<NodeJS.ProcessEnv, Partial<Record<Client, string>>>();

export async function installNativeFixturePath(env: NodeJS.ProcessEnv, client: Client, binRoot: string): Promise<void> {
  const windows = process.platform === 'win32';
  const inherited = readEnvironmentValue(env, 'PATH') ?? '';
  const other = installed.get(env)?.[client === 'claude' ? 'codex' : 'claude'];
  const directories = [...new Set(inherited.split(path.delimiter).map((entry) => entry.replace(/^"|"$/gu, ''))
    .filter((entry) => path.isAbsolute(entry) && entry !== binRoot))];
  // Cover the union of Claude's fixed suffixes and Codex's supported PATHEXT entries.
  const extensions = windows ? ['', '.exe', '.com', '.cmd', '.bat'] : [''];
  const clients = ['claude', 'codex'].flatMap((name) => extensions.map((ext) => name + ext));
  const excluded = new Set(directories.filter((directory) =>
    directory !== other && clients.some((name) => fs.existsSync(path.join(directory, name)))));
  const retained = [binRoot, ...directories.filter((directory) => !excluded.has(directory))];

  // Resolve before filtering so a later PATH entry cannot silently replace a removed tool.
  const node = windows ? 'node.exe' : 'node';
  const activeNodeExcluded = [...excluded].some((directory) => path.relative(directory, path.dirname(process.execPath)) === '');
  const tools = windows ? ['git.exe', 'sh.exe', 'tar.exe', 'cmd.exe', 'powershell.exe'] : ['git', 'sh', 'tar', 'ps'];
  const isFile = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.isFile();
  for (const tool of excluded.size ? [node, ...tools] : [node]) {
    const target = path.join(binRoot, tool);
    if (isFile(target)) continue;
    const first = directories.find((directory) => isFile(path.join(directory, tool)));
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
  installed.set(env, { ...installed.get(env), [client]: binRoot });
}
