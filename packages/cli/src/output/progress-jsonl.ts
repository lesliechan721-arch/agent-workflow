import { randomUUID } from 'node:crypto';
import { PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core/cli-metadata';
import type { preparePublicConfigConfirmation } from '../commands/public-config-confirmation.js';
import type { RebuildCommandRuntime } from '../commands/rebuild-command.js';
import type { CommandStatus, OperationProgressFrame } from '../ui/ui-contract.js';
import type { RecoveryPlan } from '../lifecycle/operation-types.js';
import type { Scope } from '../types.js';
import type { CommandEvent } from './model.js';
import type { ProgressKind } from './public-command-ids.js';

export type { OperationProgressFrame } from '../ui/ui-contract.js';
type Update = Omit<OperationProgressFrame, 'protocol' | 'operationId' | 'operationKind' | 'event'>;
type Step = Pick<Update, 'stage' | 'target' | 'detailKey'> & { pluginId: string; scope?: Scope };
export type OperationProgress = ReturnType<typeof createOperationProgress>;

export function isProgressReasonCode(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,95}$/u.test(value);
}

const terminal = (status: Update['status']) => status === 'failed' || status === 'done' || status === 'skipped' || status === 'blocked';

/** Only structured identifiers and counters cross this boundary. Never forward messages or command input. */
export function createOperationProgress(operationKind: ProgressKind, observe?: (frame: OperationProgressFrame) => void,
  cleanup = false) {
  const operationId = randomUUID();
  const stage = cleanup ? 'cleanup' : 'deliver';
  // The wire identifies a row by plugin and platform. Wait for both physical
  // scopes when the same row includes a User and a Project deployment.
  const rows = new Map<string, { step: Omit<Step, 'scope'>; scopes: Map<Scope | undefined, Update>; status?: Update['status'] }>();
  const key = (step: Update | Step) => JSON.stringify([step.stage, step.pluginId, step.target]);
  let current = 0;
  function send(update: Update) {
    if (update.reasonCode !== undefined && !isProgressReasonCode(update.reasonCode)) {
      update = { ...update, reasonCode: 'targetApplyFailed' };
    }
    try { observe?.({ protocol: 'aw.progress.v1', event: 'progress', operationId, operationKind, ...update }); }
    catch { /* A disconnected observer cannot cancel a write. */ }
  }
  // Refresh failures precede the locked plan. Publish one pending list with a stable total.
  const sourceSkips: Step[] = [];
  function begin(steps: Step[]) {
    for (const { scope, ...step } of [...steps, ...sourceSkips]) {
      const id = key(step);
      const row = rows.get(id) ?? { step, scopes: new Map() };
      if (!row.scopes.has(scope)) row.scopes.set(scope, { ...step, status: 'pending' });
      rows.set(id, row);
    }
    for (const row of rows.values()) {
      if (row.status) continue;
      row.status = 'pending';
      send({ ...row.step, status: 'pending', current, total: rows.size });
    }
    for (const { scope, ...step } of sourceSkips.splice(0)) {
      emit({ ...step, status: 'skipped', reasonCode: 'sourceRefreshFailed' }, scope);
    }
  }
  function emit(update: Update, scope?: Scope) {
    const row = update.pluginId && rows.get(key(update));
    if (!row) return send(update);
    const position = row.scopes.has(scope) ? scope : undefined;
    if (row.scopes.has(position)) row.scopes.set(position, update);
    const states = [...row.scopes.values()];
    const finished = states.every(item => terminal(item.status));
    const next = finished ? states.find(item => item.status === 'failed') ?? states.find(item => item.status !== 'done') ?? update
      : states.find(item => item.status === 'running') ?? states.find(item => item.status === 'verifying');
    if (!next || row.status === next.status || row.status === 'failed') return;
    if (finished && !terminal(row.status!)) current++;
    row.status = next.status;
    send({ ...row.step, ...next, current, total: rows.size });
  }
  function beginConfigWrite(pluginId: string, review?: Awaited<ReturnType<typeof preparePublicConfigConfirmation>>) {
    const write = { stage: 'config-write' as const, pluginId };
    if (review?.lockedPreparation) beginPlan(review.lockedPreparation.plan, [write]);
    else begin([write, ...review?.lockedCommands?.entries.map<Step>(({ plugin }) => ({
      stage: 'deliver', pluginId: plugin.pluginId ?? plugin.manifest.name, detailKey: 'command-package',
    })) ?? []]);
    emit({ ...write, status: 'running' });
  }
  function beginPlan(plan: RecoveryPlan, writes: Step[] = []) {
    const targets = plan.receipt.targetResults.filter(item => item.satisfaction !== 'excluded' && item.satisfaction !== 'unsupported');
    begin([
      ...writes,
      ...targets.map<Step>(({ pluginId, agent, scope }) => ({ stage, pluginId, target: agent, scope })),
      ...plan.actionGraph?.nodes.flatMap(node => node.kind === 'command-package' && node.action !== 'retain'
        ? [{ stage: 'deliver' as const, pluginId: node.pluginId, detailKey: 'command-package' }] : []) ?? [],
    ]);
    for (const { pluginId, agent, scope, blockers } of targets) {
      if (blockers.length) emit({ stage, pluginId, target: agent, status: 'skipped', reasonCode: blockers[0]!.code }, scope);
    }
  }
  function finishConfigWrite() {
    for (const row of rows.values()) {
      if (row.step.stage === 'config-write' && row.status === 'running') emit({ ...row.step, status: 'done' });
    }
  }
  function onInstallPlan(plan: RecoveryPlan) {
    finishConfigWrite();
    beginPlan(plan);
  }
  const onInstallTargetState: NonNullable<RebuildCommandRuntime['onInstallTargetState']> = ({ pluginId, platform, scope }, state, reasonCode) => {
    emit({ stage, target: platform, pluginId, status: state === 'completed' || state === 'unchanged' ? 'done' : state,
      ...(reasonCode ? { reasonCode } : {}) }, scope);
  };
  function event({ type, data, source }: CommandEvent) {
    if (!data) return;
    if (type === 'managed-command:producer' && 'selector' in data && typeof data.selector === 'string' && 'phase' in data) {
      const step = { stage: 'deliver' as const, pluginId: data.selector, detailKey: 'command-package' };
      if (data.phase === 'start') finishConfigWrite();
      if (data.phase === 'pending') begin([step]);
      else emit({ ...step, status: data.phase === 'start' ? 'running' : data.phase === 'success' ? 'done'
        : data.phase === 'skipped' ? 'skipped' : 'failed',
        ...(isProgressReasonCode(data.reasonCode) ? { reasonCode: data.reasonCode } : {}) });
    } else if (type === 'rebuild:target' && 'target' in data && 'pluginId' in data && 'phase' in data) {
      const target = PLATFORM_TARGETS.find(value => value === data.target);
      if (!target || typeof data.pluginId !== 'string') return;
      if (data.phase === 'skipped' && data.reasonCode === 'sourceRefreshFailed') {
        sourceSkips.push({ stage, target, pluginId: data.pluginId, scope: source?.scope });
        return;
      }
      emit({ stage, target, pluginId: data.pluginId,
        status: data.phase === 'start' ? 'running' : data.phase === 'success' ? 'done'
          : data.phase === 'verifying' || data.phase === 'skipped' ? data.phase : 'failed',
        ...(typeof data.reasonCode === 'string' ? { reasonCode: data.reasonCode } : {}) }, source?.scope);
    } else if (type === 'cli:phase' && 'phase' in data && 'status' in data) {
      const sourcePhase = ['prepare-source', 'activate-source', 'sync-source'].includes(String(data.phase));
      if (!sourcePhase && data.phase !== 'probe-targets' && data.phase !== 'prepare-recovery' && data.phase !== 'wait-lock') return;
      emit({ stage: sourcePhase ? 'source-sync' : 'preflight', detailKey: String(data.phase),
        status: data.status === 'done' ? 'done' : data.status === 'fail' ? 'failed' : 'running',
        current: typeof data.completed === 'number' ? data.completed : undefined,
        total: typeof data.total === 'number' ? data.total : undefined });
    }
  }
  function settlePending(reasonCode: string) {
    for (const row of rows.values()) for (const [scope, update] of row.scopes) {
      if (!terminal(update.status)) emit({ ...row.step, status: update.status === 'pending' ? 'skipped' : 'failed', reasonCode }, scope);
    }
  }
  function finish(status: CommandStatus) {
    if (sourceSkips.length) begin([]); // No executable selector remained.
    settlePending('operationIncomplete');
    emit({ stage: 'verify', status: status === 'success' ? 'done' : status === 'blocked' ? 'blocked' : 'failed',
      ...(status === 'partial' ? { detailKey: 'partial' } : {}) });
  }
  emit({ stage: 'preflight', status: 'running' });
  return { operationId, emit, begin, beginConfigWrite, settlePending, onInstallPlan, onInstallTargetState, event, finish };
}

export function streamOperationProgress(kind: ProgressKind, write: (line: string) => void, cleanup: boolean) {
  return createOperationProgress(kind, frame => write(JSON.stringify(frame) + '\n'), cleanup);
}
