import { useEffect, useState, type ReactElement } from 'react';

import { ApiClientError, type ApiClient } from '../../api/apiClient.ts';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { PlatformTarget, TargetAvailabilityEntry, UiLocale } from '../../types.ts';
import styles from './AgentsView.module.css';

interface AgentsViewProps {
  locale: UiLocale;
  targets: readonly TargetAvailabilityEntry[];
  loading: boolean;
  apiClient: ApiClient;
  onBusyChange?: (busy: boolean) => void;
  onTargetsUpdated: () => Promise<void>;
  onRequestSync: () => void;
}

const FORCE_REQUIRED_STATES = new Set(['missing', 'unsupported', 'unknown']);

export function AgentsView({
  locale,
  targets,
  loading,
  apiClient,
  onBusyChange,
  onTargetsUpdated,
  onRequestSync,
}: AgentsViewProps): ReactElement {
  const m = getMessages(locale);
  const [draft, setDraft] = useState<PlatformTarget[]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedPromptSync, setSavedPromptSync] = useState(false);
  const [pendingForceTarget, setPendingForceTarget] = useState<TargetAvailabilityEntry | null>(null);

  useEffect(() => {
    const initial = targets.filter((t) => t.selected).map((t) => t.id);
    setDraft(initial);
    setDirty(false);
  }, [targets]);

  function availabilityText(entry: TargetAvailabilityEntry): string {
    if (entry.id === 'generic') return m.agentGenericDesc;
    switch (entry.availability) {
      case 'available':
        return m.agentDetected;
      case 'missing':
        return m.agentNotDetected;
      case 'unsupported':
        return m.agentUnsupported;
      case 'unknown':
        return m.agentUnknown;
      default:
        return '';
    }
  }

  function handleToggle(entry: TargetAvailabilityEntry): void {
    setSavedPromptSync(false);
    setError(null);
    const isCurrentlyOn = draft.includes(entry.id);
    if (isCurrentlyOn) {
      // Unchecking NEVER pops a dangerous confirmation
      setDraft((prev) => prev.filter((id) => id !== entry.id));
      setDirty(true);
      return;
    }
    const wasOriginallySelected = entry.selected;
    // Newly selecting missing/unsupported/unknown requires secondary confirm
    // Selecting `generic` (`notApplicable`) or `available` requires NO dangerous confirm
    if (!wasOriginallySelected && FORCE_REQUIRED_STATES.has(entry.availability)) {
      setPendingForceTarget(entry);
      return;
    }
    setDraft((prev) => [...prev, entry.id]);
    setDirty(true);
  }

  function confirmForceTarget(): void {
    if (!pendingForceTarget) return;
    setDraft((prev) =>
      prev.includes(pendingForceTarget.id) ? prev : [...prev, pendingForceTarget.id],
    );
    setDirty(true);
    setPendingForceTarget(null);
  }

  async function handleSave(): Promise<void> {
    onBusyChange?.(true);
    setSaving(true);
    setError(null);
    try {
      const needsForce = draft.some((id) => {
        const entry = targets.find((t) => t.id === id);
        return entry ? FORCE_REQUIRED_STATES.has(entry.availability) : false;
      });
      const receipt = await apiClient.setTargets({
        context: 'user',
        targets: draft,
        ...(needsForce ? { force: true } : {}),
      });
      if (receipt.result.status === 'blocked' || receipt.result.status === 'failed') {
        setError(receipt.result.diagnostics[0]?.message ?? m.errRequestFailed);
      } else {
        setDirty(false);
        setSavedPromptSync(true);
        await onTargetsUpdated();
      }
    } catch (err) {
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setError(
        code === 'writeInProgress'
          ? m.errWriteInProgress
          : code === 'sessionShuttingDown'
            ? m.errShuttingDown
            : m.errRequestFailed,
      );
    } finally {
      onBusyChange?.(false);
      setSaving(false);
    }
  }

  return (
    <section className={styles.inner}>
      <header className={styles.head}>
        <h1 className={styles.title}>{m.agentsTitle}</h1>
      </header>
      <p className={styles.desc}>{m.agentsDesc}</p>

      {savedPromptSync ? (
        <div className="notice-line">
          <span className="notice-line-text">{m.agentsSyncPrompt}</span>
          <button
            type="button"
            className="notice-action"
            onClick={() => {
              setSavedPromptSync(false);
              onRequestSync();
            }}
          >
            {m.syncAll}
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="notice-line notice-line-danger" role="alert">
          <span className="notice-line-text">{error}</span>
        </div>
      ) : null}

      {loading && targets.length === 0 ? (
        <p className="field-hint">{m.onboardDetecting}</p>
      ) : (
        <ul className={styles.list}>
          {targets.map((entry) => {
            const checked = draft.includes(entry.id);
            const name = TARGET_DISPLAY_NAMES[entry.id]?.[locale] ?? entry.displayName ?? entry.id;
            return (
              <li key={entry.id} className={styles.row}>
                <div className={styles.rowText}>
                  <div className={styles.rowTitle}>{name}</div>
                  <div className={styles.rowMeta}>{availabilityText(entry)}</div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={checked}
                  aria-label={name}
                  className="switch-btn"
                  disabled={saving}
                  onClick={() => handleToggle(entry)}
                >
                  <span className="switch-track">
                    <span className="switch-thumb" />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {dirty ? (
        <div className={styles.actions}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? m.onboardSaving : m.agentsSave}
          </button>
          <button
            type="button"
            className="btn btn-quiet"
            disabled={saving}
            onClick={() => {
              setDraft(targets.filter((t) => t.selected).map((t) => t.id));
              setDirty(false);
              setError(null);
            }}
          >
            {m.cancel}
          </button>
        </div>
      ) : null}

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
            <button
              type="button"
              className="btn btn-primary"
              onClick={confirmForceTarget}
            >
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
            {availabilityText(pendingForceTarget)}
          </div>
        ) : null}
      </ModalDialog>
    </section>
  );
}
