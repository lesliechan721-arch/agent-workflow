import { openBrowser } from '../ui/browser-open.js';
import { handoffProtocol, type UiHandoffChildToParent } from '../ui/cli-restart.js';
import { directory } from '../ui/fs-browse.js';
import { record } from '../ui/request.js';
import { startUiServer } from '../ui/server.js';
import { attachTerminalKeys } from '../ui/terminal-keys.js';
import type { CliExecutionContext } from './runtime.js';

interface HandoffChannel {
  readonly connected: boolean;
  send(message: UiHandoffChildToParent, callback: (error: Error | null) => void): void;
  on(event: 'message', listener: (raw: unknown) => void): void;
  once(event: 'disconnect', listener: () => void): void;
  off(event: 'message' | 'disconnect', listener: (raw: unknown) => void): void;
  disconnect(): void;
}

export async function runUi(
  options: { port?: string; cwd?: string; open?: boolean },
  context: CliExecutionContext,
  version: string,
  dependencies: { openBrowser?: typeof openBrowser; disconnectGraceMs?: number; handoff?: HandoffChannel } = {},
): Promise<number> {
  const { io } = context;
  const autoOpen = options.open !== false;
  const interactive = autoOpen && context.isTty && !context.isCi;
  const handoff = context.env.AW_UI_HANDOFF === '1'
    ? dependencies.handoff ?? (typeof process.send === 'function' ? process : undefined)
    : undefined;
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
  if (!handoff && autoOpen && !interactive) {
    io.stderr('aw ui: use --no-open outside an interactive terminal or in CI.\n');
    return 3;
  }
  try {
    let terminalKeys: ReturnType<typeof attachTerminalKeys> | undefined;
    function detach(): void {
      terminalKeys?.detach();
      terminalKeys = undefined;
    }
    const session = await startUiServer({
      cwd, port, version, env: context.env, autoExitOnDisconnect: autoOpen,
      disconnectGraceMs: dependencies.disconnectGraceMs,
      onIdleShutdown: () => io.stdout('AW web console stopped (no active browser tabs).\n'),
      onBeforeRestart: detach, onRestartFailed: attach,
    });
    const launch = dependencies.openBrowser ?? openBrowser;
    const printAddress = () => io.stdout(session.url + '\nKeep this private URL safe. It is valid only for this session. Press Ctrl-C to stop.\n');
    function attach(): void {
      if (!interactive) return;
      terminalKeys = attachTerminalKeys(context.stdin, {
        async onOpenBrowser() {
          session.resetIdleTimer();
          if (!await launch(session.url, context.env) && terminalKeys) printAddress();
        },
        onInterrupt: () => session.stop('SIGINT'),
      });
    }
    const disconnected = () => session.stop();
    function releaseChannel(): void {
      handoff?.off('message', activate);
      handoff?.off('disconnect', disconnected);
      if (handoff?.connected) handoff.disconnect();
    }
    function activate(raw: unknown): void {
      if (!record(raw) || raw.protocol !== handoffProtocol || raw.event !== 'activate') return;
      releaseChannel();
      if (interactive) {
        attach();
        io.stdout(`AW web console restarted (v${version}). Press o to open in browser, Ctrl-C to stop.\n`);
      }
    }
    try {
      if (handoff) {
        handoff.once('disconnect', disconnected);
        handoff.on('message', activate);
        if (!handoff.connected) session.stop();
        else handoff.send!({ protocol: handoffProtocol, event: 'ready', url: session.url, port: session.port, version },
          error => { if (error) session.stop(); });
      } else {
        attach();
        if (autoOpen && await launch(session.url, context.env)) {
          io.stdout('AW web console started. Press o to open in browser, Ctrl-C to stop.\n');
        } else printAddress();
      }
      return await session.closed;
    } finally {
      releaseChannel();
      detach();
      session.stop();
    }
  } catch (error) {
    io.stderr((error as NodeJS.ErrnoException).code === 'EADDRINUSE'
      ? 'aw ui: port already in use. Choose another --port.\n'
      : 'aw ui: unable to start the local web console.\n');
    return 1;
  }
}
