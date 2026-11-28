import { DEFAULT_AGENT_VERSION_PROBE_TIMEOUT_MS } from '../constants.js';
import { NATIVE_CLI_TIMEOUT_ENV, NativeCliError } from '../utils/native-cli.js';
import { readEnvironmentValue } from '../utils/state-paths.js';
import type { InstallRoute, PlatformId } from './contracts.js';

export type NativePlatform = Exclude<PlatformId, 'generic'>;
export type NativeDeploymentRoute = InstallRoute;

export type ReadOnlyProbeKind =
  | { readonly kind: 'first-version'; readonly platform: NativePlatform; readonly isFirstCandidate: boolean }
  | { readonly kind: 'json-inventory'; readonly route: NativeDeploymentRoute; readonly args: readonly string[] };

export interface ReadOnlyProbeBudget {
  readonly initialTimeoutMs: number;
  /** undefined means non-retryable; numeric value is the single retry timeout after a cleaned-up timeout. */
  readonly retryTimeoutMs?: number;
}

const WINDOWS_HEAVY_VERSION_PLATFORMS: ReadonlySet<NativePlatform> = new Set([
  'copilot',
  'grok',
  'antigravity',
]);

const READ_ONLY_VERSION_TIMEOUT_MS = DEFAULT_AGENT_VERSION_PROBE_TIMEOUT_MS;
const WINDOWS_HEAVY_VERSION_TIMEOUT_MS = DEFAULT_AGENT_VERSION_PROBE_TIMEOUT_MS * 2;
const READ_ONLY_INVENTORY_TIMEOUT_MS = DEFAULT_AGENT_VERSION_PROBE_TIMEOUT_MS;

export function isReadOnlyInventoryQuery(
  route: NativeDeploymentRoute,
  args: readonly string[],
): boolean {
  if (route === 'opencode-directory' || route === 'pi-package') return false;
  if (route === 'codex-marketplace') {
    return args.length >= 2 && args[0] === 'plugin' && args[1] === 'list';
  }
  if (route === 'claude-marketplace' || route === 'copilot-marketplace') {
    return args[0] === 'plugin' && args.at(-1) === '--json'
      && (args.length === 3 && args[1] === 'list'
        || args.length === 4 && args[1] === 'marketplace' && args[2] === 'list');
  }
  if (route === 'grok-cli') {
    return (args.length === 3 && args[0] === 'plugin' && args[1] === 'list' && args[2] === '--json')
      || (args.length === 2 && args[0] === 'inspect' && args[1] === '--json');
  }
  if (route === 'antigravity-cli') {
    return args.length === 3 && args[0] === 'plugin' && args[1] === 'list' && args[2] === '--json';
  }
  return false;
}

/**
 * Single source of truth for read-only probe timeout budgets and bounded single retry:
 * 1. When AW_NATIVE_CLI_TIMEOUT_MS is explicitly set, preserve fixed 5s/10s probe timeouts
 *    and disable implicit retry (retryTimeoutMs = undefined).
 * 2. Without AW_NATIVE_CLI_TIMEOUT_MS:
 *    - first-version (isFirstCandidate === true):
 *      * Windows copilot/grok/antigravity: 10s initial, 10s retry
 *      * All other supported clients and POSIX hosts: 5s initial, 5s retry
 *      * Non-first PATH candidates: no retry
 *    - Exact read-only JSON inventory queries (isReadOnlyInventoryQuery === true):
 *      * All platforms/architectures/scopes: 5s initial, 5s retry
 *    - All other commands (writes, opencode api GET --standalone, pi list): no retry.
 */
export function resolveReadOnlyProbeBudget(
  probe: ReadOnlyProbeKind,
  host: NodeJS.Platform,
  _arch: string,
  env: NodeJS.ProcessEnv,
): ReadOnlyProbeBudget {
  const timeoutOverrideSet = readEnvironmentValue(env, NATIVE_CLI_TIMEOUT_ENV, host) !== undefined;
  if (probe.kind === 'first-version') {
    const initialTimeoutMs = host === 'win32' && WINDOWS_HEAVY_VERSION_PLATFORMS.has(probe.platform)
      ? WINDOWS_HEAVY_VERSION_TIMEOUT_MS
      : READ_ONLY_VERSION_TIMEOUT_MS;
    if (timeoutOverrideSet || !probe.isFirstCandidate) {
      return { initialTimeoutMs };
    }
    return { initialTimeoutMs, retryTimeoutMs: initialTimeoutMs };
  }
  const initialTimeoutMs = READ_ONLY_INVENTORY_TIMEOUT_MS;
  if (timeoutOverrideSet || !isReadOnlyInventoryQuery(probe.route, probe.args)) {
    return { initialTimeoutMs };
  }
  return { initialTimeoutMs, retryTimeoutMs: initialTimeoutMs };
}

export function canRetryReadOnlyProbeTimeout(
  error: unknown,
  budget: ReadOnlyProbeBudget,
  signal?: AbortSignal,
): error is NativeCliError {
  return error instanceof NativeCliError
    && error.reason === 'timeout'
    && error.name !== 'AbortError'
    && !error.cleanupError
    && !signal?.aborted
    && budget.retryTimeoutMs !== undefined;
}
