import type { ApiClient, ProgressListener } from '../../api/apiClient.ts';
import type { CliReceipt, HostConfigRecoverRequest, LifecycleData, LifecycleRequest, TargetRecoverConfigData } from '../../types.ts';
import { extractRetryableTargetsFromReceipt } from '../../utils/pluginStatus.ts';

type ResultData = Omit<LifecycleData, 'dryRun' | 'changes'>;
type RecoveryData = Pick<TargetRecoverConfigData, 'parseError' | 'slotPath' | 'quarantineStatus'
  | 'backupPath' | 'retainedStagingPath' | 'apply'>;
export type Receipt = CliReceipt<ResultData & Partial<RecoveryData> & { receipts?: Receipt[] }>;

export function recoverySyncRequest(request: HostConfigRecoverRequest, apply: NonNullable<TargetRecoverConfigData['apply']>): LifecycleRequest | undefined {
  const data: LifecycleData & { request?: Pick<LifecycleRequest, 'plugins'> } = apply.data;
  const plugins = data.request?.plugins;
  // A project sync without selectors also visits unrelated User roots.
  if (request.scope === 'project' && !plugins?.length) return;
  return {
    action: 'sync', targets: [request.target],
    ...(request.scope === 'project' ? { context: 'project', projectRoot: request.projectRoot } : { context: 'user' }),
    ...(plugins?.length ? { plugins } : {}),
  };
}

export function canProceed({ result }: Receipt) {
  return result.status === 'success' ? result.data.proceedable !== false
    : result.status === 'partial' && result.data.proceedable === true;
}

// The CLI applies a target filter to every selector, so never combine unrelated target sets.
export function failedRequests(data: LifecycleData, request: LifecycleRequest) {
  const nodes = data.nodeResults ?? [];
  const remaining = (data.remainingTargets ?? []).filter(r =>
    !nodes.some(n => n.pluginId === r.pluginId && n.target === r.target && (n.execution !== 'not-run' || n.blockerCodes?.length))
    && !data.skippedBlockedTargets?.some(s => s.pluginId === r.pluginId && s.target === r.target));
  const ids = new Set([...nodes, ...remaining].map(n => n.pluginId));
  return Array.from(ids).flatMap(pluginId => {
    const targets = extractRetryableTargetsFromReceipt(nodes.filter(n => n.pluginId === pluginId),
      remaining.filter(n => n.pluginId === pluginId));
    return targets.length ? [{
      ...request, plugins: [pluginId], targets,
      ...(request.action === 'remove' ? { only: 'outputs' as const, deleteConfig: undefined, keepDependencies: undefined } : {}),
    }] : [];
  });
}

export function failureCount(requests: LifecycleRequest[]) {
  return requests.reduce((count, request) => count + (request.targets?.length ?? 0), 0);
}

export async function lifecycleBatch(api: ApiClient, requests: LifecycleRequest[], signal: AbortSignal,
  progress?: ProgressListener): Promise<Receipt> {
  const receipts: Receipt[] = [];
  for (const request of requests) {
    signal.throwIfAborted();
    const receipt = progress ? await api.executeLifecycle(request, signal, progress)
      : await api.previewLifecycle(request, signal);
    receipts.push(receipt);
    if (!progress && !canProceed(receipt)) return receipt;
  }
  const first = receipts[0];
  if (receipts.length === 1) return first;
  const results = receipts.map(r => r.result);
  const success = results.every(r => r.status === 'success');
  return {
    exitCode: Math.max(...receipts.map(r => r.exitCode)),
    result: {
      ...first.result, status: success ? 'success' : 'partial',
      diagnostics: results.flatMap(r => r.diagnostics),
      nextActions: results.flatMap(r => r.nextActions),
      data: {
        proceedable: !progress && receipts.every(canProceed),
        confirmation: {
          required: results.some(r => r.data.confirmation?.required), provided: !!progress,
          effects: results.flatMap(r => r.data.confirmation?.effects ?? []),
        },
        skippedBlockedTargets: results.flatMap(r => r.data.skippedBlockedTargets ?? []),
        nodeResults: results.flatMap(r => r.data.nodeResults ?? []),
        remainingTargets: results.flatMap(r => r.data.remainingTargets ?? []),
        rootResults: results.flatMap(r => r.data.rootResults ?? []),
        commandResults: results.flatMap(r => r.data.commandResults ?? []),
        receipts,
      },
    },
  };
}
