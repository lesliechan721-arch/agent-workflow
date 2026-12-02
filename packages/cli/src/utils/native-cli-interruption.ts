import { AsyncLocalStorage } from 'node:async_hooks';
import { writeSync } from 'node:fs';

interface NativeCliInterruption {
  signal: AbortSignal;
  track(): (cleanupFailed: boolean) => Promise<never> | undefined;
  registerBeforeSignalExit(cleanup: () => void): () => void;
}

const scope = new AsyncLocalStorage<NativeCliInterruption>();

export function currentNativeCliInterruption(): NativeCliInterruption | undefined {
  return scope.getStore();
}

/** Register synchronous presentation cleanup with the existing signal owner, if present. */
export function registerBeforeSignalExit(cleanup: () => void): () => void {
  return scope.getStore()?.registerBeforeSignalExit(cleanup) ?? (() => {});
}

/** Give the executable's detached native groups time to clean up before default signal termination. */
export function withNativeCliInterruption<T>(run: () => T): T {
  if (process.platform === 'win32') return run();

  const controller = new AbortController();
  // An interrupted result must not drive another operation while its peers clean up.
  const waitForExit = new Promise<never>(() => {});
  let active = 0;
  let interruptedBy: 'SIGINT' | 'SIGTERM' | undefined;
  let cleanupFailed = false;
  const beforeSignalExit = new Set<() => void>();

  const interrupt = (signal: 'SIGINT' | 'SIGTERM'): void => {
    // Existing command and host handlers own their signals.
    if (interruptedBy || process.listenerCount(signal) !== 1) return;
    interruptedBy = signal;
    const pendingNativeGroups = active > 0;
    controller.abort();
    // A filesystem-only phase can be drawing progress too. In the absence of
    // a native group there is nothing to wait for before normal termination.
    if (!pendingNativeGroups) finishSignalExit();
  };
  const sigint = (): void => interrupt('SIGINT');
  const sigterm = (): void => interrupt('SIGTERM');

  function listenIfUnowned(): void {
    if (process.listenerCount('SIGINT') === 0) process.on('SIGINT', sigint);
    if (process.listenerCount('SIGTERM') === 0) process.on('SIGTERM', sigterm);
  }

  function stopListening(): void {
    process.off('SIGINT', sigint);
    process.off('SIGTERM', sigterm);
  }

  function finishSignalExit(): Promise<never> | undefined {
    if (!interruptedBy) return;
    stopListening();
    for (const cleanup of beforeSignalExit) {
      try { cleanup(); } catch { /* presentation cannot prevent signal termination */ }
    }
    beforeSignalExit.clear();
    if (cleanupFailed) {
      try {
        writeSync(process.stderr.fd, 'processCleanupUnconfirmed: Process cleanup could not be confirmed.\n');
      } finally {
        process.exit(1);
      }
    }

    // A Linux PID namespace's init ignores the signal's default disposition.
    if (process.pid !== 1 && process.listenerCount(interruptedBy) === 0) {
      try {
        process.kill(process.pid, interruptedBy);
        return waitForExit;
      } catch { /* Fall back to the shell's equivalent exit code. */ }
    }
    process.exit(interruptedBy === 'SIGINT' ? 130 : 143);
  }

  function stopWhenIdle(): void {
    if (active === 0 && beforeSignalExit.size === 0) stopListening();
  }

  return scope.run({
    signal: controller.signal,
    registerBeforeSignalExit(cleanup) {
      beforeSignalExit.add(cleanup);
      // Reuse the same owner and its listener-count gate; do not install a
      // second handler if a public command already owns the signal.
      listenIfUnowned();
      return () => {
        beforeSignalExit.delete(cleanup);
        stopWhenIdle();
      };
    },
    track() {
      if (active++ === 0) listenIfUnowned();
      return (failed) => {
        if (interruptedBy) cleanupFailed ||= failed;
        if (--active !== 0) return interruptedBy ? waitForExit : undefined;
        if (interruptedBy) return finishSignalExit();
        stopWhenIdle();
      };
    },
  }, run);
}
