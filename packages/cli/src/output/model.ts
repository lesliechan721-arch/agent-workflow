import type { InstallTaskProgress } from '../recovery/install-concurrency.js';
import type {
  CommandAction,
  PlatformName,
  RebuildActionEvent as SharedRebuildActionEvent,
  RebuildActionEventData as SharedRebuildActionEventData,
  Scope,
} from '../types.js';

export type OutputLevel = 'success' | 'info' | 'notice' | 'warning' | 'debug';
export type OutputTarget = 'stdout' | 'stderr' | 'debugLog';
export type NativeEventPhase = 'start' | 'success' | 'error';

export interface NativeMarketplaceEventData {
  platform: PlatformName;
  scope: Scope;
  plugin: string;
  marketplaceName: string;
  marketplacePath: string;
  operation: 'add' | 'list' | 'remove' | 'verify';
  phase: NativeEventPhase;
  errorCategory?: string;
  suggestion?: string;
}

export interface NativeRpcEventData {
  platform: PlatformName;
  scope: Scope;
  plugin: string;
  pluginId: string;
  method:
    | 'plugin/install'
    | 'plugin/uninstall'
    | 'codex plugin add'
    | 'codex plugin remove';
  phase: NativeEventPhase;
  durationMs: number;
  nativeWriteSucceeded?: boolean;
  errorCategory?: string;
  suggestion?: string;
}

export interface NativePostCheckEventData {
  platform: PlatformName;
  scope: Scope;
  plugin: string;
  pluginId: string;
  operation: 'install' | 'uninstall';
  phase: NativeEventPhase;
  pluginEnabled: boolean | null;
  configEntryPresent: boolean | null;
  pluginInstalled: boolean | null;
  activeCachePath: string | null;
  errorCategory?: string;
  suggestion?: string;
}

export type RebuildActionEventData = SharedRebuildActionEventData;
export type RebuildActionEvent = SharedRebuildActionEvent;

// The key, rather than an arbitrary event label, is the public progress
// formatter's authority. Subjects are checked separately at the presentation
// boundary. Read activity is delayed in line mode to keep fast queries quiet.
export const CLI_PHASES = {
  'prepare-source': { label: 'Preparing source', done: 'Prepared source', activity: 'write', subject: 'source' },
  'activate-source': { label: 'Activating source', done: 'Activated source', activity: 'write', subject: 'source' },
  'prepare-recovery': { label: 'Preparing recovery', done: 'Prepared recovery', activity: 'read' },
  'inspect-cache': { label: 'Inspecting cache entries', done: 'Inspected cache entries', activity: 'read' },
  'prune-cache': { label: 'Pruning cache entries', done: 'Pruned cache entries', activity: 'write' },
  'probe-targets': { label: 'Probing local targets', done: 'Probed local targets', activity: 'read' },
  'load-suggestions': { label: 'Loading suggestions for', done: 'Loaded suggestions for', activity: 'read', subject: 'field' },
  'inspect-plugins': { label: 'Inspecting installed plugins', done: 'Inspected installed plugins', activity: 'read' },
  'observe-opencode': { label: 'Observing OpenCode native load', done: 'Observed OpenCode native load', activity: 'read' },
  'check-remote-source': { label: 'Checking remote source', done: 'Checked remote source', activity: 'read', subject: 'source' },
  'sync-source': { label: 'Syncing source', done: 'Synced source', activity: 'write', subject: 'source' },
  'wait-lock': { label: 'Waiting for AW_HOME lock', done: 'Acquired AW_HOME lock', activity: 'write' },
  'build-plugin': { label: 'Building plugin', done: 'Built plugin', activity: 'write', subject: 'name' },
  'test-plugin': { label: 'Running plugin tests', done: 'Finished plugin tests', activity: 'read', subject: 'name' },
  'build-catalog': { label: 'Building catalog', done: 'Built catalog', activity: 'write' },
  'publish-plan': { label: 'Checking remote refs', done: 'Checked remote refs', activity: 'read' },
  'publish-apply': { label: 'Pushing catalog release', done: 'Published catalog release', activity: 'write' },
  'prepare-review': { label: 'Preparing review staging', done: 'Prepared review staging', activity: 'write' },
  'prepare-eval': { label: 'Preparing eval workspace', done: 'Prepared eval workspace', activity: 'write' },
} as const;
export type CliPhase = keyof typeof CLI_PHASES;

export interface CliPhaseEventData {
  phase: CliPhase;
  label: string;
  status: 'start' | 'update' | 'done' | 'fail';
  completed?: number;
  total?: number;
  subject?: string;
  layer?: string;
  durationMs?: number;
}

export type CommandEventType =
  | 'native:marketplace'
  | 'native:rpc'
  | 'native:post-check'
  | string;

export type CommandEventData =
  | Record<string, unknown>
  | RebuildActionEventData
  | CliPhaseEventData
  | InstallTaskProgress
  | NativeMarketplaceEventData
  | NativeRpcEventData
  | NativePostCheckEventData;

export interface CommandOutputSource {
  platform?: PlatformName;
  plugin?: string;
  scope?: Scope;
  action?: CommandAction | string;
}

export interface CommandEvent {
  type: CommandEventType;
  commandName?: string;
  message?: string;
  data?: CommandEventData;
  source?: CommandOutputSource;
  level?: OutputLevel;
  target?: OutputTarget;
}

export interface CommandNotice {
  level: OutputLevel;
  message: string;
  identity?: string;
  target?: OutputTarget;
  source?: CommandOutputSource;
}

export interface CommandReporter {
  event: (event: CommandEvent) => void | Promise<void>;
  notice: (notice: CommandNotice) => void | Promise<void>;
}

export interface DebugLogger {
  readonly logFile?: string;
  log: (event: CommandEvent) => void | Promise<void>;
  flush?: () => void | Promise<void>;
}

type PhaseDetails = Omit<CliPhaseEventData, 'phase' | 'label' | 'status'>;

export function reportPackageProgress(reporter: CommandReporter | undefined, selector: string,
  phase: 'pending' | 'start' | 'success' | 'failure' | 'skipped', reasonCode?: string): void {
  try {
    void Promise.resolve(reporter?.event({ type: 'managed-command:producer',
      source: { plugin: selector.split('/').at(-1), scope: 'user' },
      data: { selector, phase, ...(reasonCode ? { reasonCode } : {}) } })).catch(() => undefined);
  } catch { /* An observer cannot fail a publication. */ }
}

export function reportCliPhase(reporter: CommandReporter, phase: CliPhase, status: CliPhaseEventData['status'], details: PhaseDetails = {}): void {
  // Observability must not change the operation or its error classification.
  try {
    void Promise.resolve(reporter.event({ type: 'cli:phase', data: { ...details, phase, label: CLI_PHASES[phase].label, status } })).catch(() => undefined);
  } catch { /* progress observers cannot fail the command */ }
}

export async function withCliPhase<T>(
  reporter: CommandReporter, phase: CliPhase, operation: () => Promise<T>,
  options: PhaseDetails & { failed?: (result: T) => boolean } = {},
): Promise<T> {
  const { failed, ...details } = options;
  const start = performance.now();
  reportCliPhase(reporter, phase, 'start', details);
  try {
    const result = await operation();
    reportCliPhase(reporter, phase, failed?.(result) ? 'fail' : 'done', { ...details, durationMs: performance.now() - start });
    return result;
  } catch (error) {
    reportCliPhase(reporter, phase, 'fail', { ...details, durationMs: performance.now() - start });
    throw error;
  }
}
