import { openBrowser } from '../ui/browser-open.js';
import { directory } from '../ui/fs-browse.js';
import { startUiServer } from '../ui/server.js';
import type { CliExecutionContext } from './runtime.js';

export async function runUi(
  options: { port?: string; cwd?: string; open?: boolean },
  context: CliExecutionContext,
  version: string,
): Promise<number> {
  const { io } = context;
  const port = Number(options.port ?? 0);
  if (options.port !== undefined && (!/^\d+$/u.test(options.port) || port < 1024 || port > 65535)) {
    io.stderr('aw ui: --port must be an integer between 1024 and 65535 (omit --port for a random free port).\n');
    return 2;
  }
  const cwd = await directory(options.cwd ?? context.cwd, context.cwd).catch(() => null);
  if (!cwd) {
    io.stderr('aw ui: --cwd must refer to an existing directory.\n');
    return 2;
  }
  if (options.open !== false && (!context.isTty || context.isCi)) {
    io.stderr('aw ui: use --no-open outside an interactive terminal or in CI.\n');
    return 3;
  }
  try {
    const session = await startUiServer({ cwd, port, version, env: context.env });
    if (options.open !== false && await openBrowser(session.url, context.env)) {
      io.stdout('AW web console started. Press Ctrl-C to stop.\n');
    } else {
      io.stdout(session.url + '\nKeep this private URL safe. It is valid only for this session. Press Ctrl-C to stop.\n');
    }
    return session.closed;
  } catch (error) {
    io.stderr((error as NodeJS.ErrnoException).code === 'EADDRINUSE'
      ? 'aw ui: port already in use. Choose another --port.\n'
      : 'aw ui: unable to start the local web console.\n');
    return 1;
  }
}
