import { randomUUID } from 'node:crypto';
import { PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core/cli-metadata';
import type { RebuildCommandRuntime } from '../commands/rebuild-command.js';
import type { CommandStatus, PlatformTarget } from '../ui/ui-contract.js';
import type { CommandEvent } from './model.js';
import type { ProgressKind } from './public-command-ids.js';

export interface OperationProgressFrame {
  protocol: 'aw.progress.v1';
  event: 'progress';
  operationId: string;
  operationKind: ProgressKind;
  stage: 'preflight' | 'source-sync' | 'config-write' | 'deliver' | 'cleanup' | 'verify';
  pluginId?: string;
  target?: PlatformTarget;
  status: 'pending' | 'running' | 'done' | 'failed' | 'blocked';
  current?: number;
  total?: number;
  detailKey?: string;
}

type Update = Omit<OperationProgressFrame, 'protocol' | 'operationId' | 'operationKind' | 'event'>;
export type OperationProgress = ReturnType<typeof createOperationProgress>;

/** Only structured identifiers and counters cross this boundary. Never forward messages or command input. */
export function createOperationProgress(operationKind: ProgressKind, observe?: (frame: OperationProgressFrame) => void,
  cleanup = false) {
  const operationId = randomUUID();
  const stage = cleanup ? 'cleanup' : 'deliver';
  const emit = (update: Update) => {
    try { observe?.({ protocol: 'aw.progress.v1', event: 'progress', operationId, operationKind, ...update }); }
    catch { /* A disconnected observer cannot cancel a write. */ }
  };
  const onInstallTargetState: NonNullable<RebuildCommandRuntime['onInstallTargetState']> = ({ pluginId, platform }, state) => {
    emit({ stage, target: platform, pluginId, status: state === 'running' ? 'running' : 'done' });
  };
  function event({ type, data }: CommandEvent) {
    if (!data) return;
    if (type === 'package:publish' && 'pluginId' in data && typeof data.pluginId === 'string') {
      emit({ stage: 'deliver', pluginId: data.pluginId, status: 'running' });
    } else if (type === 'rebuild:target' && 'target' in data && 'pluginId' in data && 'phase' in data) {
      const target = PLATFORM_TARGETS.find(value => value === data.target);
      if (!target || typeof data.pluginId !== 'string') return;
      emit({ stage, target, pluginId: data.pluginId,
        status: data.phase === 'start' ? 'running' : data.phase === 'success' ? 'done' : 'failed' });
    } else if (type === 'install:progress' && 'waitingForDependencies' in data && typeof data.completed === 'number'
      && typeof data.running === 'number' && typeof data.waiting === 'number' && typeof data.waitingForDependencies === 'number') {
      emit({ stage, status: 'running', current: data.completed,
        total: data.completed + data.running + data.waiting + data.waitingForDependencies });
    } else if (type === 'cli:phase' && 'phase' in data && 'status' in data) {
      const source = ['prepare-source', 'activate-source', 'sync-source'].includes(String(data.phase));
      if (!source && data.phase !== 'probe-targets' && data.phase !== 'prepare-recovery' && data.phase !== 'wait-lock') return;
      emit({ stage: source ? 'source-sync' : 'preflight', detailKey: String(data.phase),
        status: data.status === 'done' ? 'done' : data.status === 'fail' ? 'failed' : 'running',
        current: typeof data.completed === 'number' ? data.completed : undefined,
        total: typeof data.total === 'number' ? data.total : undefined });
    }
  }
  function finish(status: CommandStatus) {
    emit({ stage: 'verify', status: status === 'success' ? 'done' : status === 'blocked' ? 'blocked' : 'failed',
      ...(status === 'partial' ? { detailKey: 'partial' } : {}) });
  }
  emit({ stage: 'preflight', status: 'running' });
  return { operationId, emit, onInstallTargetState, event, finish };
}

export function streamOperationProgress(kind: ProgressKind, write: (line: string) => void, cleanup: boolean) {
  return createOperationProgress(kind, frame => write(JSON.stringify(frame) + '\n'), cleanup);
}
