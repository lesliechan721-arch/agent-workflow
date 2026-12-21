import crypto from 'node:crypto';
import path from 'node:path';

import { acquireProcessLock, type ProcessLockLease } from './process-lock.js';
import {
  canonicalizePathThroughExistingAncestorSync,
  ensureRegularDirectoryPath,
  resolveAwHome,
} from './state-paths.js';
import { assertTestWritablePath } from './test-path-fence.js';

const AW_HOME_MUTATION_LOCK_TIMEOUT_MS = 600_000;
const heldCoordinationRoots = new Map<string, number>();
const leases = new WeakMap<object, {
  root: string;
  writeEpoch: number;
  inputEpoch: number;
  cleanups: Set<() => Promise<void>>;
}>();

declare const awHomeMutationTokenBrand: unique symbol;

export type AwHomeMutationToken = Readonly<{
  [awHomeMutationTokenBrand]: true;
}>;

function activeLease(token: AwHomeMutationToken) {
  const lease = leases.get(token);
  if (!lease) throw new Error('Invalid AW_HOME mutation token.');
  return lease;
}

export function isActiveAwHomeMutationToken(token: AwHomeMutationToken): boolean {
  return leases.has(token);
}

export function isCurrentProcessHoldingAwHomeMutationLock(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const coordinationRoot = resolveAwHomeMutationCoordinationRoot(env);
  return (heldCoordinationRoots.get(coordinationRoot) ?? 0) > 0;
}

export function awHomeMutationEpoch(token: AwHomeMutationToken, scope: 'all' | 'inputs' = 'all'): number {
  const lease = activeLease(token);
  return scope === 'inputs' ? lease.inputEpoch : lease.writeEpoch;
}

/** Known output writes still invalidate a whole Review before it is consumed.
 * During execution only strong-state changes and unbounded effects invalidate every prepared group. */
export function advanceAwHomeMutationEpoch(token: AwHomeMutationToken, impact: 'inputs' | 'outputs' = 'inputs'): void {
  const lease = activeLease(token);
  lease.writeEpoch++;
  if (impact === 'inputs') lease.inputEpoch++;
}

export function onAwHomeMutationRelease(token: AwHomeMutationToken, cleanup: () => Promise<void>): () => void {
  const { cleanups } = activeLease(token);
  cleanups.add(cleanup);
  return () => cleanups.delete(cleanup);
}

function resolveAwHomeMutationCoordinationRoot(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const awHome = canonicalizePathThroughExistingAncestorSync(resolveAwHome(env));
  const identity = crypto.createHash('sha256')
    .update(awHome)
    .digest('hex')
    .slice(0, 16);
  return assertTestWritablePath(
    path.join(
      path.dirname(awHome),
      '.aw-local-marketplace-staging',
      `.runtime-state-${identity}`,
    ),
    'AW_HOME mutation coordination root',
    '用 createIsolatedTestEnv() 生成默认 AW_HOME，或登记 AW_HOME 同盘 sibling lock 路径。',
  );
}

const RELEASE_RETRY_DELAYS_MS = [10, 25, 50, 100, 200] as const;

async function releaseMutationLease(lease: ProcessLockLease): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RELEASE_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await lease.release();
      return;
    } catch (error) {
      lastError = error;
      if (!new Set(['EACCES', 'EBUSY', 'EINTR', 'EIO', 'ENOTEMPTY', 'EPERM']).has(
        (error as NodeJS.ErrnoException).code ?? '',
      )) {
        throw error;
      }
      const delayMs = RELEASE_RETRY_DELAYS_MS[attempt];
      if (delayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError;
}

function releaseWarning(): void {
  try {
    process.emitWarning(
      'AW_HOME mutation completed, but its lock release failed.',
      { code: 'AW_HOME_MUTATION_LOCK_RELEASE_FAILED' },
    );
  } catch {
    // Diagnostics cannot replace the action result.
  }
}

export async function withAwHomeMutationLock<T>(options: {
  env?: NodeJS.ProcessEnv;
  token?: AwHomeMutationToken;
  /** A nested writer that advances the epoch at each mutation may keep read-only portions reusable. */
  tracksWrites?: true;
  signal?: AbortSignal;
  onContention?: (status: 'start' | 'done' | 'fail') => void;
  action: (token: AwHomeMutationToken) => Promise<T>;
}): Promise<T> {
  options.signal?.throwIfAborted();
  const coordinationRoot = resolveAwHomeMutationCoordinationRoot(options.env);
  if (options.token !== undefined) {
    if (activeLease(options.token).root !== coordinationRoot) {
      throw new Error('AW_HOME mutation token belongs to a different coordination root.');
    }
    if (!options.tracksWrites) advanceAwHomeMutationEpoch(options.token);
    return options.action(options.token);
  }

  await ensureRegularDirectoryPath(coordinationRoot, 'AW_HOME mutation coordination root');
  let waited = false;
  const reportContention = (status: 'start' | 'done' | 'fail'): void => {
    try { options.onContention?.(status); } catch { /* progress cannot change lock acquisition */ }
  };
  let lease: ProcessLockLease;
  try {
    lease = await acquireProcessLock({
      lockPath: path.join(coordinationRoot, 'aw-home-mutation.lock'),
      timeoutMs: AW_HOME_MUTATION_LOCK_TIMEOUT_MS,
      signal: options.signal,
      onContention: () => {
        waited = true;
        reportContention('start');
      },
    });
  } catch (error) {
    if (waited) reportContention('fail');
    throw error;
  }
  if (waited) reportContention('done');
  const token = Object.freeze({}) as AwHomeMutationToken;
  const cleanups = new Set<() => Promise<void>>();
  leases.set(token, { root: coordinationRoot, writeEpoch: 0, inputEpoch: 0, cleanups });
  heldCoordinationRoots.set(coordinationRoot, (heldCoordinationRoots.get(coordinationRoot) ?? 0) + 1);

  let result: T | undefined;
  let actionError: unknown;
  let succeeded = false;
  try {
    options.signal?.throwIfAborted();
    result = await options.action(token);
    succeeded = true;
  } catch (error) {
    actionError = error;
  }
  for (const cleanup of cleanups) {
    try { await cleanup(); }
    catch (error) {
      if (succeeded) { succeeded = false; actionError = error; }
    }
  }
  leases.delete(token);
  try {
    await releaseMutationLease(lease);
  } catch {
    releaseWarning();
  } finally {
    const remaining = (heldCoordinationRoots.get(coordinationRoot) ?? 1) - 1;
    if (remaining <= 0) heldCoordinationRoots.delete(coordinationRoot);
    else heldCoordinationRoots.set(coordinationRoot, remaining);
  }
  if (!succeeded) throw actionError;
  return result as T;
}
