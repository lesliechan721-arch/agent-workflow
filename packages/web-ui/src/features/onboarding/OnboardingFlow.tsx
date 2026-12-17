import { useEffect, useMemo, useState, type ReactElement } from 'react';

import { ApiClientError, type ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type {
  ConfirmationEffect,
  Diagnostic,
  PlatformTarget,
  PluginCatalogItem,
  TargetAvailabilityEntry,
  UiLocale,
} from '../../types.ts';
import { getPluginDisplayName, getPluginShortDescription } from '../../utils/pluginStatus.ts';
import styles from './OnboardingFlow.module.css';

interface OnboardingFlowProps {
  locale: UiLocale;
  targets: readonly TargetAvailabilityEntry[];
  targetsLoading: boolean;
  recommendedPlugins: readonly PluginCatalogItem[];
  apiClient: ApiClient;
  onToggleLocale: () => void;
  onBusyChange?: (busy: boolean) => void;
  onCompleted: () => Promise<void>;
}

const FORCE_REQUIRED_STATES = new Set(['missing', 'unsupported', 'unknown']);

export function OnboardingFlow({
  locale,
  targets,
  targetsLoading,
  recommendedPlugins,
  apiClient,
  onToggleLocale,
  onBusyChange,
  onCompleted,
}: OnboardingFlowProps): ReactElement {
  const m = getMessages(locale);
  const [step, setStep] = useState<1 | 2>(1);
  const [initialized, setInitialized] = useState(false);
  const [selectedTargets, setSelectedTargets] = useState<PlatformTarget[]>([]);
  const [selectedPlugins, setSelectedPlugins] = useState<string[]>([]);
  const [pendingForceTarget, setPendingForceTarget] = useState<TargetAvailabilityEntry | null>(null);
  const [pendingInstallConfirm, setPendingInstallConfirm] = useState<{
    plugins: string[];
    requiresYes: boolean;
    effects: ConfirmationEffect[];
    diagnostics: Diagnostic[];
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onBusyChange?.(saving);
  }, [saving, onBusyChange]);

  useEffect(() => {
    return () => {
      onBusyChange?.(false);
    };
  }, [onBusyChange]);

  if (!initialized && !targetsLoading && targets.length > 0) {
    setInitialized(true);
    setSelectedTargets(
      targets.filter((entry) => entry.availability === 'available').map((entry) => entry.id),
    );
  }

  const primaryTargets = useMemo(
    () => targets.filter((t) => t.availability === 'available' || t.availability === 'notApplicable'),
    [targets],
  );
  const undetectedTargets = useMemo(
    () => targets.filter((t) => FORCE_REQUIRED_STATES.has(t.availability)),
    [targets],
  );

  const starterPlugins = useMemo(
    () => recommendedPlugins.slice(0, 4),
    [recommendedPlugins],
  );

  function toggleTarget(entry: TargetAvailabilityEntry): void {
    const exists = selectedTargets.includes(entry.id);
    if (exists) {
      setSelectedTargets((prev) => prev.filter((id) => id !== entry.id));
      return;
    }
    if (FORCE_REQUIRED_STATES.has(entry.availability)) {
      setPendingForceTarget(entry);
      return;
    }
    // `available` and `generic` (`notApplicable`) need no dangerous confirmation
    setSelectedTargets((prev) => [...prev, entry.id]);
  }

  function confirmEnableUndetected(): void {
    if (!pendingForceTarget) return;
    setSelectedTargets((prev) =>
      prev.includes(pendingForceTarget.id) ? prev : [...prev, pendingForceTarget.id],
    );
    setPendingForceTarget(null);
  }

  function formatReceiptError(diagnostics: readonly Diagnostic[] | undefined, fallback: string): string {
    const msgs = (diagnostics ?? []).map((d) => d.message).filter(Boolean);
    return msgs.length > 0 ? msgs.join(' ') : fallback;
  }

  async function handleStep1Next(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      const needsForce = selectedTargets.some((id) => {
        const entry = targets.find((t) => t.id === id);
        return entry ? FORCE_REQUIRED_STATES.has(entry.availability) : false;
      });
      const receipt = await apiClient.setTargets({
        context: 'user',
        targets: selectedTargets,
        ...(needsForce ? { force: true } : {}),
      });
      if (receipt.result.status === 'failed' || receipt.result.status === 'blocked') {
        setError(formatReceiptError(receipt.result.diagnostics, m.errRequestFailed));
        return;
      }
      setStep(2);
    } catch (err) {
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setError(code === 'writeInProgress' ? m.errWriteInProgress : m.errRequestFailed);
    } finally {
      setSaving(false);
    }
  }

  async function executeOnboardingInstall(plugins: string[], needsYes: boolean): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      const exec = await apiClient.executeLifecycle({
        action: 'install',
        plugins,
        scope: 'user',
        context: 'user',
        ...(needsYes ? { yes: true } : {}),
      });
      if (exec.result.status !== 'success') {
        const fallback =
          exec.result.status === 'partial'
            ? m.outcomePartial
            : exec.result.status === 'blocked'
              ? m.outcomeBlocked
              : m.outcomeFailed;
        setError(formatReceiptError(exec.result.diagnostics, fallback));
        return;
      }
      await apiClient.patchUiState({ onboardingDismissed: true });
      await onCompleted();
    } catch (err) {
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setError(code === 'writeInProgress' ? m.errWriteInProgress : m.errRequestFailed);
    } finally {
      setSaving(false);
    }
  }

  async function handleFinish(installSelected: boolean): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      if (installSelected && selectedPlugins.length > 0) {
        const pluginsToInstall = [...selectedPlugins];
        const preview = await apiClient.previewLifecycle({
          action: 'install',
          plugins: pluginsToInstall,
          scope: 'user',
          context: 'user',
        });
        if (preview.result.status === 'blocked' || preview.result.status === 'failed') {
          setError(formatReceiptError(preview.result.diagnostics, m.confirmBlockedTitle));
          return;
        }
        setPendingInstallConfirm({
          plugins: pluginsToInstall,
          requiresYes: preview.result.data.confirmation?.required === true,
          effects: preview.result.data.confirmation?.effects ?? [],
          diagnostics: preview.result.diagnostics ?? [],
        });
        return;
      }
      await apiClient.patchUiState({ onboardingDismissed: true });
      await onCompleted();
    } catch (err) {
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setError(code === 'writeInProgress' ? m.errWriteInProgress : m.errRequestFailed);
    } finally {
      setSaving(false);
    }
  }

  function renderAvailabilityLabel(entry: TargetAvailabilityEntry): string {
    switch (entry.availability) {
      case 'available':
        return m.agentDetected;
      case 'missing':
        return m.agentNotDetected;
      case 'unsupported':
        return m.agentUnsupported;
      case 'unknown':
        return m.agentUnknown;
      case 'notApplicable':
      default:
        return '';
    }
  }

  function renderTargetRow(entry: TargetAvailabilityEntry): ReactElement {
    const checked = selectedTargets.includes(entry.id);
    const label = TARGET_DISPLAY_NAMES[entry.id]?.[locale] ?? entry.displayName ?? entry.id;
    const statusText = renderAvailabilityLabel(entry);

    return (
      <li key={entry.id} className={styles.row}>
        <button
          type="button"
          className={styles.pickBtn}
          aria-pressed={checked}
          onClick={() => toggleTarget(entry)}
        >
          <span className={styles.pickLeft}>
            <span className={styles.checkCircle} aria-hidden="true">
              <Icon name="check" size="xs" />
            </span>
            <span className={styles.rowText}>
              <span className={styles.rowTitle}>{label}</span>
              {entry.id === 'generic' ? (
                <span className={styles.rowSub}>{m.agentGenericDesc}</span>
              ) : null}
            </span>
          </span>
          {statusText ? <span className={styles.rowMeta}>{statusText}</span> : null}
        </button>
      </li>
    );
  }

  return (
    <main className={styles.wrap}>
      <div className={styles.inner}>
        <div className={styles.top}>
          <div className={styles.brand}>
            <span className={styles.brandMark}>
              <Icon name="brand" size="xs" />
            </span>
            <span>{m.appName}</span>
          </div>
          <div className={styles.topRight}>
            <span className={styles.stepLabel}>
              {step === 1 ? m.onboardStep1Label : m.onboardStep2Label}
            </span>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={onToggleLocale}
              aria-label={m.langToggleAria}
            >
              {m.langToggleLabel}
            </button>
          </div>
        </div>

        <div className={styles.progress} aria-hidden="true">
          <div className={step === 1 ? styles.progressHalf : styles.progressFull} />
        </div>

        {step === 1 ? (
          <>
            <h1 className={styles.title}>{m.onboardTitle1}</h1>
            <p className={styles.desc}>{m.onboardDesc1}</p>

            {targetsLoading ? (
              <p className="field-hint">{m.onboardDetecting}</p>
            ) : (
              <>
                {primaryTargets.filter((t) => t.availability === 'available').length === 0 ? (
                  <p className="field-hint">{m.onboardNoDetected}</p>
                ) : null}
                <ul className={styles.list}>
                  {primaryTargets.map(renderTargetRow)}
                </ul>

                {undetectedTargets.length > 0 ? (
                  <details className="quiet-disclosure">
                    <summary>
                      <Icon name="chevronRight" size="xs" className="chev" />
                      <span>{m.onboardOtherAgents}</span>
                    </summary>
                    <div className="disclosure-body">
                      <ul className={styles.list}>
                        {undetectedTargets.map(renderTargetRow)}
                      </ul>
                    </div>
                  </details>
                ) : null}
              </>
            )}

            {error ? <div className="inline-error" role="alert">{error}</div> : null}

            <div className={styles.foot}>
              <button
                type="button"
                className="btn btn-quiet"
                disabled={saving}
                onClick={() => void handleFinish(false)}
              >
                {m.onboardSkip}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving || targetsLoading}
                onClick={() => void handleStep1Next()}
              >
                {saving ? m.onboardSaving : m.onboardNext}
              </button>
            </div>
          </>
        ) : (
          <>
            <h1 className={styles.title}>{m.onboardTitle2}</h1>
            <p className={styles.desc}>{m.onboardDesc2}</p>

            {starterPlugins.length > 0 ? (
              <ul className={styles.list}>
                {starterPlugins.map((plugin) => {
                  const checked = selectedPlugins.includes(plugin.pluginId);
                  return (
                    <li key={plugin.pluginId} className={styles.row}>
                      <button
                        type="button"
                        className={styles.pickBtn}
                        aria-pressed={checked}
                        onClick={() =>
                          setSelectedPlugins((prev) =>
                            prev.includes(plugin.pluginId)
                              ? prev.filter((id) => id !== plugin.pluginId)
                              : [...prev, plugin.pluginId],
                          )
                        }
                      >
                        <span className={styles.pickLeft}>
                          <span className={styles.checkCircle} aria-hidden="true">
                            <Icon name="check" size="xs" />
                          </span>
                          <span className={styles.rowText}>
                            <span className={styles.rowTitle}>{getPluginDisplayName(plugin)}</span>
                            <span className={styles.rowSub}>{getPluginShortDescription(plugin)}</span>
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : null}

            {error ? <div className="inline-error" role="alert">{error}</div> : null}

            <div className={styles.foot}>
              <button
                type="button"
                className="btn btn-quiet"
                disabled={saving}
                onClick={() => setStep(1)}
              >
                {m.onboardBack}
              </button>
              <div className={styles.footActions}>
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={saving}
                  onClick={() => void handleFinish(false)}
                >
                  {m.onboardSkip}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={saving}
                  onClick={() => void handleFinish(selectedPlugins.length > 0)}
                >
                  {saving
                    ? m.onboardSaving
                    : selectedPlugins.length > 0
                      ? m.onboardInstallAndFinish
                      : m.onboardFinish}
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      <ModalDialog
        open={Boolean(pendingForceTarget)}
        title={m.agentForceConfirmTitle}
        closeLabel={m.close}
        onClose={() => setPendingForceTarget(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-soft"
              autoFocus
              onClick={() => setPendingForceTarget(null)}
            >
              {m.cancel}
            </button>
            <button type="button" className="btn btn-primary" onClick={confirmEnableUndetected}>
              {m.agentForceConfirmAction}
            </button>
          </>
        }
      >
        <p className="modal-copy">{m.agentForceConfirmDesc}</p>
        {pendingForceTarget ? (
          <div className="inline-warn">
            {TARGET_DISPLAY_NAMES[pendingForceTarget.id]?.[locale] ?? pendingForceTarget.id}
            {' · '}
            {renderAvailabilityLabel(pendingForceTarget)}
          </div>
        ) : null}
      </ModalDialog>
      <ModalDialog
        open={Boolean(pendingInstallConfirm)}
        wide
        title={m.onboardConfirmTitle}
        closeLabel={m.close}
        onClose={() => setPendingInstallConfirm(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={saving}
              onClick={() => setPendingInstallConfirm(null)}
            >
              {m.cancel}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving}
              onClick={() => {
                const pending = pendingInstallConfirm;
                setPendingInstallConfirm(null);
                if (!pending) return;
                void executeOnboardingInstall(pending.plugins, pending.requiresYes);
              }}
            >
              {m.confirmProceed}
            </button>
          </>
        }
      >
        <p className="modal-copy">{m.onboardConfirmDesc}</p>
        {pendingInstallConfirm?.plugins.length ? (
          <ul className={styles.list}>
            {pendingInstallConfirm.plugins.map((pluginId) => {
              const matched = recommendedPlugins.find((p) => p.pluginId === pluginId);
              return (
                <li key={pluginId} className={styles.row}>
                  <span className={styles.rowTitle}>
                    {matched ? `${getPluginDisplayName(matched)} (${pluginId})` : pluginId}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : null}
        {pendingInstallConfirm?.effects.length ? (
          <ul className={styles.list}>
            {pendingInstallConfirm.effects.map((eff, idx) => (
              <li key={`${eff.code}-${idx}`} className="inline-warn">
                {eff.message}
              </li>
            ))}
          </ul>
        ) : (
          <p className="field-hint">{m.confirmNoDestructiveEffects}</p>
        )}
        {pendingInstallConfirm?.diagnostics.length ? (
          <ul className={styles.list}>
            {pendingInstallConfirm.diagnostics.map((diag, idx) => (
              <li key={`${diag.code}-${idx}`} className="field-hint">
                {diag.message}
              </li>
            ))}
          </ul>
        ) : null}
      </ModalDialog>
    </main>
  );
}
