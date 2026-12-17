import { spawn } from 'node:child_process';
import os from 'node:os';

export function runPassthrough(invocation: {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const child = spawn(invocation.executable, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdio: 'inherit',
      shell: false,
    });
    const signals: NodeJS.Signals[] = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const handlers = new Map<NodeJS.Signals, () => void>();
    let received: NodeJS.Signals | undefined;
    const clean = (): void => { for (const [signal, handler] of handlers) process.off(signal, handler); };
    for (const signal of signals) {
      const handler = (): void => {
        received = signal;
        try { child.kill(signal); } catch { /* Forwarding is best effort. */ }
      };
      handlers.set(signal, handler);
      process.on(signal, handler);
    }
    child.once('error', (error) => {
      clean();
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clean();
      if (process.platform === 'win32' && received) {
        resolve(received === 'SIGINT' ? 130 : 143);
        return;
      }
      if (signal && process.platform !== 'win32') {
        const number = os.constants.signals[signal] ?? 0;
        try { process.kill(process.pid, signal); } catch { /* The numeric fallback is required when self-signalling is unavailable. */ }
        resolve(128 + number);
        return;
      }
      resolve(code ?? 1);
    });
  });
}
