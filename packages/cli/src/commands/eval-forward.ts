import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveCliPackageRoot } from '../utils/paths.js';
import { runPassthrough } from '../utils/passthrough.js';

export async function forwardEval(args: string[], options: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<number> {
  try {
    const bin = fileURLToPath(import.meta.resolve('@lesliechan721/agent-skill-eval/bin'));
    const env = { ...(options.env ?? process.env) };
    if (process.platform === 'win32') {
      for (const name of Object.keys(env)) if (name.toUpperCase() === 'AW_BIN') delete env[name];
    }
    env.AW_BIN = realpathSync(path.join(resolveCliPackageRoot(), 'dist', 'index.js'));
    return await runPassthrough({
      executable: process.execPath, args: [bin, ...args], cwd: options.cwd ?? process.cwd(), env,
    });
  } catch {
    process.stderr.write('aw: Could not start the matching Eval engine. Reinstall aw.\n');
    return 1;
  }
}
