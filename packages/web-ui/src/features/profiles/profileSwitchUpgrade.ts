import { ApiClientError, type ApiClient, type ProgressListener } from '../../api/apiClient.ts';
import { getMessages } from '../../i18n/messages.ts';
import type {
  ConfigProfilePreviewCommandPackageDto,
  ConfigProfileUpgradeBlockerDto,
  ContextQuery,
  Diagnostic,
  UiLocale,
} from '../../types.ts';
import { formatProfileDiagnosticMessage } from './profileHelpers.ts';
import { getProfileMessages } from './profileMessages.ts';
import { resolveUpgradeTargets, type UpgradePreviewPlan } from './profileSwitchModel.ts';

interface UpgradeContext {
  apiClient: ApiClient;
  contextQuery: ContextQuery;
  locale: UiLocale;
  pluginDisplayNames: ReadonlyMap<string, string>;
  // Stop between requests if the caller has left the session.
  isCurrent?: () => boolean;
  previousDiagnostics?: Diagnostic[];
}

type UpgradeFailure = { ok: false; diagnostics: Diagnostic[]; errorMsg: string };

function receiptFailure(
  { locale, pluginDisplayNames }: UpgradeContext,
  diagnostics: Diagnostic[] = [],
  partial = false,
): UpgradeFailure {
  const pm = getProfileMessages(locale);
  const errorMsg = partial ? pm.switchUpgradePartialError
    : diagnostics[0] ? formatProfileDiagnosticMessage(diagnostics[0], locale, pluginDisplayNames)
      : pm.switchUpgradeError;
  return { ok: false, diagnostics, errorMsg };
}

function requestFailure({ locale, previousDiagnostics }: UpgradeContext, error?: unknown): UpgradeFailure {
  // No new receipt: keep the last diagnostics available in technical details.
  const errorMsg = error instanceof ApiClientError && error.code === 'writeInProgress'
    ? getMessages(locale).errWriteInProgress
    : getProfileMessages(locale).switchUpgradeError;
  return { ok: false, diagnostics: previousDiagnostics ?? [], errorMsg };
}

export async function previewProfileUpgrade(input: UpgradeContext & {
  blockers: readonly ConfigProfileUpgradeBlockerDto[];
  previewCommandPackages: readonly ConfigProfilePreviewCommandPackageDto[];
}): Promise<{ ok: true; plan: UpgradePreviewPlan } | UpgradeFailure> {
  const { blockers, previewCommandPackages, apiClient, contextQuery } = input;
  const { pluginIds, standaloneCommands } = resolveUpgradeTargets(blockers, previewCommandPackages);
  const effects: UpgradePreviewPlan['effects'] = [];
  try {
    if (pluginIds.length) {
      const { result } = await apiClient.previewLifecycle({ action: 'sync', plugins: pluginIds, ...contextQuery });
      if (result.status !== 'success') return receiptFailure(input, result.diagnostics);
      effects.push(...(result.data?.confirmation?.effects ?? []));
    }
    for (const cmd of standaloneCommands) {
      if (input.isCurrent?.() === false) return requestFailure(input);
      const { result } = await apiClient.previewCommandPackageSync(cmd.sourceId, cmd.packageName, contextQuery);
      if (result.status !== 'success') return receiptFailure(input, result.diagnostics);
      effects.push(...(result.data?.confirmation?.effects ?? []));
    }
    return { ok: true, plan: { pluginIds, standaloneCommands, effects } };
  } catch (error) {
    return requestFailure(input, error);
  }
}

export async function executeProfileUpgrade(input: UpgradeContext & {
  plan: UpgradePreviewPlan;
  onProgress: ProgressListener;
}): Promise<{ ok: true } | { ok: false; kind: 'disconnected' } | (UpgradeFailure & { kind: 'failed' })> {
  const { plan, apiClient, contextQuery, onProgress } = input;
  try {
    if (plan.pluginIds.length) {
      const { result } = await apiClient.executeLifecycle({
        action: 'sync', plugins: plan.pluginIds, yes: true, ...contextQuery,
      }, undefined, onProgress);
      if (result.status !== 'success') {
        return { kind: 'failed', ...receiptFailure(input, result.diagnostics, result.status === 'partial') };
      }
    }
    for (const cmd of plan.standaloneCommands) {
      if (input.isCurrent?.() === false) return { kind: 'failed', ...requestFailure(input) };
      const { result } = await apiClient.syncCommandPackage(cmd.sourceId, cmd.packageName, {
        ...contextQuery, yes: true,
      }, undefined, onProgress);
      if (result.status !== 'success') {
        return { kind: 'failed', ...receiptFailure(input, result.diagnostics, result.status === 'partial') };
      }
    }
    return { ok: true };
  } catch (error) {
    if (error instanceof ApiClientError && error.code === 'streamDisconnected') {
      return { ok: false, kind: 'disconnected' };
    }
    return { kind: 'failed', ...requestFailure(input, error) };
  }
}
