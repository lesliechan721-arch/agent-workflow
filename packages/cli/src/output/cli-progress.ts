import { isPlatformTarget } from '@lesliechan721/aw-plugin-core';
import type { InstallTaskProgress } from '../recovery/install-concurrency.js';
import type { RebuildActionName, RebuildCommand } from '../types.js';
import { CATALOG_SOURCE_ID_PATTERN } from '../utils/catalog-source-id.js';
import { CLI_PHASES, type CliPhase, type CommandEvent, type CommandReporter } from './model.js';
import { redactString } from './redact.js';
import { paint, truncateWidth, type TerminalCapabilities } from './render/style.js';

export type CliProgressMode =
  | { kind: 'silent' }
  | { kind: 'tty'; width: number; color: boolean; delayMs: number; throttleMs: number }
  | { kind: 'lines'; readStartDelayMs: number };

export interface CliProgressController {
  readonly reporter: CommandReporter;
  reportInstallProgress(progress: InstallTaskProgress): void;
  activate(mode: CliProgressMode): void;
  finish(): void;
}

export function resolveCliProgressMode(input: {
  json: boolean; verbose: boolean; noProgress: boolean; bypass: boolean; capabilities: TerminalCapabilities;
}): CliProgressMode {
  const { json, verbose, noProgress, bypass, capabilities } = input;
  if (noProgress || bypass || (json && !verbose)) return { kind: 'silent' };
  if (json || !capabilities.stderrIsTty || capabilities.isCi || capabilities.isDumbTerm) {
    return { kind: 'lines', readStartDelayMs: 200 };
  }
  return { kind: 'tty', get width() { return capabilities.stderrColumns; }, color: capabilities.colorStderr, delayMs: 200, throttleMs: 100 };
}

const PLUGIN_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const FIELD_PATH = /^[A-Za-z][A-Za-z0-9_]*(?:\.(?:[A-Za-z][A-Za-z0-9_]*|[0-9]+))*$/u;
const ACTION_LABELS: Record<RebuildActionName, [start: string, done: string]> = {
  'preflight.inspect': ['Inspecting existing outputs', 'Inspected existing outputs'],
  'stale.cleanup': ['Cleaning stale outputs', 'Cleaned stale outputs'],
  'native.write': ['Writing native plugin', 'Wrote native plugin'],
  'artifacts.write': ['Writing plugin files', 'Wrote plugin files'],
  preApply: ['Running preApply', 'Finished preApply'],
  'postcheck.inspect': ['Verifying outputs', 'Verified outputs'],
  'recovery.cleanup': ['Cleaning failed writes', 'Cleaned failed writes'],
  'cleanup.owned': ['Cleaning managed outputs', 'Cleaned managed outputs'],
};
const TARGET_LABELS: Record<RebuildCommand, { header: string; start: string; done: string }> = {
  install: { header: 'Installing plugins', start: 'Installing', done: 'Installed' },
  reinstall: { header: 'Reinstalling plugins', start: 'Reinstalling', done: 'Reinstalled' },
  sync: { header: 'Syncing plugins', start: 'Syncing', done: 'Synced' },
  cleanup: { header: 'Cleaning plugin outputs', start: 'Cleaning outputs for', done: 'Cleaned outputs for' },
  uninstall: { header: 'Removing plugins', start: 'Removing', done: 'Removed' },
};
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// In addition to the identifier grammar, reject control characters explicitly;
// a regular expression's $ anchor alone accepts a final line terminator.
function safeIdentifier(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value !== 'string' || /[\x00-\x20\x7f-\x9f\u2028\u2029]/u.test(value) || !pattern.test(value)) return undefined;
  return redactString(value);
}

function qualifiedPluginId(value: unknown, plugin: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const [source, name, ...rest] = value.split('/');
  const sourceId = safeIdentifier(source, CATALOG_SOURCE_ID_PATTERN);
  return sourceId && name === plugin && rest.length === 0 ? `${sourceId}/${plugin}` : undefined;
}

function safeCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function safeDuration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    ? value : undefined;
}

function elapsed(milliseconds: number): string {
  const seconds = Math.max(0, milliseconds) / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
}

type ActivityKind = 'phase' | 'action' | 'target' | 'package' | 'native';
interface ActivitySpec {
  key: string;
  kind: ActivityKind;
  startLabel: string;
  doneLabel: string;
  header?: string;
  detail?: string;
  lineStart: 'immediate' | 'delayed' | 'none';
  lineCompletion: 'shown' | 'always' | 'failure' | 'none';
}

interface Activity extends ActivitySpec {
  startedAt: number;
  lineShown: boolean;
  repeated: number;
}

interface ActivityEvent {
  activity: ActivitySpec;
  status: 'start' | 'update' | 'done' | 'fail';
  durationMs?: number;
  empty?: boolean;
}

function phaseEvent(data: Record<string, unknown>): ActivityEvent | undefined {
  if (typeof data.phase !== 'string' || !Object.hasOwn(CLI_PHASES, data.phase)) return;
  if (data.status !== 'start' && data.status !== 'update' && data.status !== 'done' && data.status !== 'fail') return;
  const phase = data.phase as CliPhase;
  const definition = CLI_PHASES[phase];
  const subjectKind = 'subject' in definition ? definition.subject : undefined;
  const subject = subjectKind === 'source' ? safeIdentifier(data.subject, CATALOG_SOURCE_ID_PATTERN)
    : subjectKind === 'name' ? safeIdentifier(data.subject, PLUGIN_NAME)
      : subjectKind === 'field' ? safeIdentifier(data.subject, FIELD_PATH) : undefined;
  const profile = subjectKind === 'field' && (data.profile === 'common' || isPlatformTarget(data.profile)) ? data.profile : undefined;
  const suffix = `${subject ? ' ' + subject : ''}${profile ? ' (' + profile + ')' : ''}`;
  const total = safeCount(data.total);
  const completed = safeCount(data.completed);
  const counts = total !== undefined && completed !== undefined && completed <= total && total > 0
    ? ` (${completed}/${total})` : '';
  const activity: ActivitySpec = {
    key: `phase:${phase}:${subject ?? ''}:${profile ?? ''}`,
    kind: 'phase',
    startLabel: definition.label + suffix + counts,
    doneLabel: definition.done + suffix + counts,
    lineStart: definition.activity === 'write' ? 'immediate' : 'delayed',
    lineCompletion: 'shown',
  };
  return { activity, status: data.status, empty: total === 0, durationMs: safeDuration(data.durationMs) };
}

function actionEvent(event: CommandEvent, data: Record<string, unknown>): ActivityEvent | undefined {
  const plugin = safeIdentifier(event.source?.plugin, PLUGIN_NAME);
  const platform = event.source?.platform ?? (event.type === 'rebuild:target' ? data.target : undefined);
  const scope = event.source?.scope;
  const command = event.source?.action === 'remove' ? 'uninstall' : event.source?.action;
  if (!plugin || !isPlatformTarget(platform) || (scope !== 'user' && scope !== 'project')
    || typeof command !== 'string' || !Object.hasOwn(TARGET_LABELS, command)) return;
  const status = outcomeStatus(data.phase);
  if (!status) return;
  const pluginId = qualifiedPluginId(data.pluginId, plugin) ?? plugin;
  const targetKey = `${event.type === 'rebuild:target' ? pluginId : plugin}:${platform}:${scope}:${command}`;
  const target = `${pluginId} (${platform}/${scope})`;
  const { header, start, done } = TARGET_LABELS[command as RebuildCommand];
  if (event.type === 'rebuild:target') {
    return {
      activity: {
        key: `target:${targetKey}`, kind: 'target',
        startLabel: `${start} ${target}`, doneLabel: data.unchanged === true ? `Checked ${target} (no changes)` : `${done} ${target}`,
        header, detail: `${pluginId} · ${platform}/${scope}: ${start.toLowerCase()}`,
        lineStart: 'delayed', lineCompletion: 'always',
      },
      status, durationMs: safeDuration(data.durationMs),
    };
  }
  if (typeof data.name !== 'string' || !Object.hasOwn(ACTION_LABELS, data.name)) return;
  const [action, completed] = ACTION_LABELS[data.name as RebuildActionName];
  return {
    activity: {
      key: `action:${targetKey}:${data.name}`, kind: 'action',
      startLabel: `${action} for ${target}`, doneLabel: `${completed} for ${target}`,
      header, detail: `${pluginId} · ${platform}/${scope}: ${action.toLowerCase().replace('preapply', 'preApply')}`,
      lineStart: 'delayed', lineCompletion: 'failure',
    },
    status, durationMs: safeDuration(data.durationMs),
  };
}

function outcomeStatus(phase: unknown): ActivityEvent['status'] | undefined {
  return phase === 'start' ? 'start' : phase === 'success' ? 'done' : phase === 'failure' ? 'fail' : undefined;
}

function packageEvent(event: CommandEvent, data: Record<string, unknown>): ActivityEvent | undefined {
  const plugin = safeIdentifier(event.source?.plugin, PLUGIN_NAME);
  if (!plugin || event.source?.scope !== 'user') return;
  const selector = qualifiedPluginId(data.selector, plugin);
  const status = outcomeStatus(data.phase);
  if (!selector || !status) return;
  return {
    activity: {
      key: `package:${selector}`, kind: 'package',
      startLabel: `Updating command package ${selector}`, doneLabel: `Updated command package ${selector}`,
      header: 'Updating command packages', detail: `${selector}: updating command package`,
      lineStart: 'immediate', lineCompletion: 'always',
    },
    status, durationMs: safeDuration(data.durationMs),
  };
}

// Runtime native events have deliberately coarse identities, without invocation
// IDs. They are useful as a TTY-only fallback when no domain phase is active,
// not as independent CLI milestones.
function nativeEvent(event: CommandEvent, data: Record<string, unknown>): ActivityEvent | undefined {
  const agents = { codex: 'Codex', claude: 'Claude Code', skills: 'Skills' } as const;
  const operations = { version: 'version', marketplace: 'marketplace', plugin: 'plugin', skill: 'skill' } as const;
  if (typeof data.agent !== 'string' || !Object.hasOwn(agents, data.agent)
    || typeof data.operation !== 'string' || !Object.hasOwn(operations, data.operation)) return;
  const label = `Checking ${agents[data.agent as keyof typeof agents]} ${operations[data.operation as keyof typeof operations]}`;
  return {
    activity: { key: `native:${data.agent}:${data.operation}`, kind: 'native', startLabel: label, doneLabel: label, lineStart: 'none', lineCompletion: 'none' },
    status: event.type === 'native:start' ? 'start' : event.type === 'native:success' ? 'done' : 'fail',
  };
}

function projectActivityEvent(event: CommandEvent): ActivityEvent | undefined {
  if (!event.data || typeof event.data !== 'object') return;
  const data = event.data as Record<string, unknown>;
  switch (event.type) {
    case 'cli:phase': return phaseEvent(data);
    case 'rebuild:action':
    case 'rebuild:target': return actionEvent(event, data);
    case 'managed-command:producer': return packageEvent(event, data);
    case 'native:start':
    case 'native:success':
    case 'native:error': return nativeEvent(event, data);
    default: return undefined;
  }
}

function installCounts(progress: Record<string, unknown>): InstallTaskProgress | undefined {
  const completed = safeCount(progress.completed);
  const running = safeCount(progress.running);
  const waiting = safeCount(progress.waiting);
  const waitingForDependencies = safeCount(progress.waitingForDependencies);
  if (completed === undefined || running === undefined || waiting === undefined || waitingForDependencies === undefined
    || !Number.isSafeInteger(completed + running + waiting + waitingForDependencies)) return;
  return { completed, running, waiting, waitingForDependencies };
}

function installLabel(progress: InstallTaskProgress): string {
  const waiting = progress.waiting + progress.waitingForDependencies;
  const total = progress.completed + progress.running + waiting;
  return [`${progress.completed}/${total} done`, `${progress.running} running`, `${waiting} waiting`].join(' · ');
}

/** Presentation only; an IO/observer failure cannot affect a domain operation. */
export function createCliProgressController(write: (text: string) => void, downstream?: CommandReporter): CliProgressController {
  let mode: CliProgressMode = { kind: 'silent' };
  const active = new Map<string, Activity>();
  let installs: { counts: InstallTaskProgress; startedAt: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let drawnLines = 0;
  let lastFrameAt: number | undefined;
  let frameNumber = 0;
  let finished = false;

  function cancelTimer(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function clearSequence(): string {
    const clear = '\r\x1b[2K';
    return drawnLines ? clear + ('\x1b[1A' + clear).repeat(drawnLines - 1) : '';
  }

  function safeWrite(text: string): boolean {
    try { write(text); return true; }
    catch {
      mode = { kind: 'silent' };
      cancelTimer();
      active.clear();
      installs = undefined;
      return false;
    }
  }

  function clearFrame(): void {
    const clear = clearSequence();
    drawnLines = 0;
    lastFrameAt = undefined;
    if (clear) safeWrite(clear);
  }

  function scheduleAt(time: number): void {
    cancelTimer();
    timer = setTimeout(() => {
      timer = undefined;
      refresh();
    }, Math.max(0, time - Date.now()));
    timer.unref();
  }

  function startLine(activity: Activity): void {
    if (activity.lineShown) return;
    activity.lineShown = true;
    safeWrite(`[aw] ${activity.startLabel}...\n`);
  }

  function refreshLines(): void {
    if (mode.kind !== 'lines') return;
    const now = Date.now();
    let next = Infinity;
    for (const activity of active.values()) {
      if (activity.lineShown || activity.lineStart === 'none') continue;
      const due = activity.startedAt + (activity.lineStart === 'immediate' ? 0 : mode.readStartDelayMs);
      if (due <= now) startLine(activity);
      else next = Math.min(next, due);
    }
    if (mode.kind === 'lines' && next !== Infinity) scheduleAt(next);
  }

  function refreshTty(): void {
    if (mode.kind !== 'tty') return;
    const activities = [...active.values()];
    const phase = activities.find((entry) => entry.kind === 'phase');
    const child = activities.find((entry) => entry.kind === 'action')
      ?? activities.find((entry) => entry.kind === 'target' || entry.kind === 'package');
    const fallback = activities.find((entry) => entry.kind === 'native');
    const startedAt = installs?.startedAt ?? phase?.startedAt ?? child?.startedAt ?? fallback?.startedAt;
    if (startedAt === undefined) {
      clearFrame();
      return;
    }
    const now = Date.now();
    if (mode.width < 2) {
      clearFrame();
      if (mode.kind === 'tty') scheduleAt(now + mode.throttleMs);
      return;
    }
    const due = lastFrameAt === undefined ? startedAt + mode.delayMs : lastFrameAt + mode.throttleMs;
    if (now < due) {
      scheduleAt(due);
      return;
    }
    const label = installs ? `${child?.header ?? 'Installing plugins'} (${installLabel(installs.counts)})`
      : phase?.startLabel ?? child?.header ?? fallback?.startLabel ?? '';
    const duration = elapsed(now - startedAt);
    const first = truncateWidth(`${SPINNER[frameNumber++ % SPINNER.length]} ${label}  ${duration}`, mode.width - 1);
    const color = mode.color;
    const rendered = [first.endsWith('  ' + duration)
      ? first.slice(0, -duration.length) + paint(duration, 'muted', color) : first];
    if (child?.detail) {
      const second = truncateWidth('  └─ ' + child.detail, mode.width - 1);
      rendered.push(second.startsWith('  └─ ') ? '  ' + paint('└─', 'muted', color) + second.slice(4) : second);
    }
    const clear = clearSequence();
    drawnLines = rendered.length;
    lastFrameAt = now;
    if (safeWrite(clear + rendered.join('\n\r'))) scheduleAt(now + mode.throttleMs);
  }

  function refresh(): void {
    cancelTimer();
    if (mode.kind === 'lines') refreshLines();
    else if (mode.kind === 'tty') refreshTty();
  }

  function receiveActivity(event: ActivityEvent): void {
    const { activity, status, durationMs, empty } = event;
    const old = active.get(activity.key);
    if (empty) {
      active.delete(activity.key);
      refresh();
      return;
    }
    if (status === 'start') {
      if (old) {
        // Native calls may overlap with an identical coarse identity.
        if (activity.kind === 'native') old.repeated++;
      } else {
        active.set(activity.key, { ...activity, startedAt: Date.now(), lineShown: false, repeated: 1 });
      }
    } else if (status === 'update') {
      if (old) Object.assign(old, activity);
    } else {
      if (old && old.repeated > 1) {
        old.repeated--;
        return;
      }
      active.delete(activity.key);
      if (mode.kind === 'lines' && activity.lineCompletion !== 'none') {
        const duration = durationMs ?? (old ? Date.now() - old.startedAt : undefined);
        if (old && !old.lineShown && old.lineStart === 'delayed' && duration !== undefined && duration >= mode.readStartDelayMs) startLine(old);
        const show = old?.lineShown || activity.lineCompletion === 'always'
          || (status === 'fail' && activity.lineCompletion === 'failure');
        if (show) {
          const success = status === 'done';
          safeWrite(`[aw] ${success ? '✓' : '×'} ${success ? activity.doneLabel : activity.startLabel}${duration === undefined ? '' : '  ' + elapsed(duration)}\n`);
        }
      }
    }
    refresh();
  }

  function receiveInstallProgress(data: Record<string, unknown>): void {
    if (mode.kind !== 'tty') return;
    const counts = installCounts(data);
    if (!counts) return;
    installs = counts.running + counts.waiting + counts.waitingForDependencies > 0
      ? { counts, startedAt: installs?.startedAt ?? Date.now() } : undefined;
    refresh();
  }

  function receiveEvent(event: CommandEvent): void {
    if (mode.kind === 'silent') return;
    if (event.type === 'install:progress' && event.data && typeof event.data === 'object') {
      receiveInstallProgress(event.data as Record<string, unknown>);
    } else {
      const activityEvent = projectActivityEvent(event);
      if (activityEvent && (mode.kind === 'tty' || activityEvent.activity.kind !== 'native')) receiveActivity(activityEvent);
    }
  }

  function forward(send: () => void | Promise<void>): void | Promise<void> {
    try {
      const result = send();
      if (result) return Promise.resolve(result).catch(() => undefined);
    } catch { /* downstream diagnostics are observational too */ }
  }

  const reporter: CommandReporter = {
    event(event) {
      receiveEvent(event);
      if (downstream) return forward(() => downstream.event(event));
    },
    notice(notice) {
      if (downstream) return forward(() => downstream.notice(notice));
    },
  };

  return {
    reporter,
    reportInstallProgress(progress) {
      void reporter.event({ type: 'install:progress', data: progress });
    },
    activate(next) {
      if (finished) return;
      cancelTimer();
      clearFrame();
      active.clear();
      installs = undefined;
      mode = next;
    },
    finish() {
      if (finished) return;
      finished = true;
      cancelTimer();
      clearFrame();
      active.clear();
      installs = undefined;
      mode = { kind: 'silent' };
    },
  };
}
