import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Icon } from '../../components/Icons.tsx';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { TargetAvailabilityEntry, UiLocale } from '../../types.ts';
import {
  buildAiHandoffCompactPreview,
  buildAiHandoffPrompt,
  HANDOFF_AGENT_ORDER,
  selectDefaultHandoffAgent,
  type AiHandoffBlockerInput,
  type HandoffAgentId,
} from './aiHandoffPrompt.ts';
import styles from './AiHandoffCard.module.css';

export interface AiHandoffCardProps {
  locale: UiLocale;
  mode: 'unrecoverable' | 'host-config-in-place-repair';
  context: 'user' | 'project';
  projectRoot?: string | null;
  blockers: readonly AiHandoffBlockerInput[];
  enabledTargets?: readonly TargetAvailabilityEntry[];
  compact?: boolean;
  title?: string;
  showBlockerSummary?: boolean;
}

function agentButtonLabel(agent: HandoffAgentId, locale: UiLocale): string {
  if (agent === 'generic') return getMessages(locale).handoffGenericOption;
  return TARGET_DISPLAY_NAMES[agent][locale];
}

export function AiHandoffCard({
  locale,
  mode,
  context,
  projectRoot,
  blockers,
  enabledTargets,
  compact = false,
  title,
  showBlockerSummary = true,
}: AiHandoffCardProps): ReactElement {
  const m = getMessages(locale);
  const defaultAgent = useMemo(() => selectDefaultHandoffAgent(enabledTargets), [enabledTargets]);
  const [manualAgent, setManualAgent] = useState<HandoffAgentId | null>(null);
  const [showFull, setShowFull] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const attempt = useRef(0);
  const timer = useRef<number>(undefined);
  const fallbackRef = useRef<HTMLTextAreaElement>(null);

  const selectedAgent = manualAgent ?? defaultAgent;

  const promptInput = useMemo(() => ({
    locale,
    mode,
    agent: selectedAgent,
    context,
    projectRoot,
    blockers,
  }), [locale, mode, selectedAgent, context, projectRoot, blockers]);

  const fullPrompt = useMemo(() => buildAiHandoffPrompt(promptInput), [promptInput]);
  const compactPreview = useMemo(() => buildAiHandoffCompactPreview(promptInput), [promptInput]);
  const hasMoreLines = fullPrompt !== compactPreview;

  useEffect(() => {
    setCopyState('idle');
    return () => {
      attempt.current += 1;
      window.clearTimeout(timer.current);
    };
  }, [fullPrompt]);

  useEffect(() => {
    if (copyState === 'failed') {
      fallbackRef.current?.focus();
      fallbackRef.current?.select();
    }
  }, [copyState]);

  async function handleCopy() {
    const seq = ++attempt.current;
    window.clearTimeout(timer.current);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(fullPrompt);
      if (seq === attempt.current) {
        setCopyState('copied');
        timer.current = window.setTimeout(() => {
          if (seq === attempt.current) setCopyState('idle');
        }, 2200);
      }
    } catch {
      if (seq === attempt.current) {
        setCopyState('failed');
        setShowFull(true);
      }
    }
  }

  const listSeparator = locale === 'zh-CN' ? '、' : ', ';
  const heading = title ?? (mode === 'host-config-in-place-repair' ? m.handoffRepairTitle : m.handoffTitle);

  return (
    <section
      className={compact ? `${styles.card} ${styles.compact}` : styles.card}
      aria-label={heading}
    >
      <div className={styles.head}>
        <Icon name="chat" size="sm" />
        <span>{heading}</span>
      </div>

      {showBlockerSummary && blockers.length > 0 && (
        <div className={styles.summaryList}>
          {blockers.map((blocker, idx) => {
            const count = blocker.displayNames.length || blocker.pluginIds.length;
            const targetLabel = blocker.target ? TARGET_DISPLAY_NAMES[blocker.target][locale] : undefined;
            const scopeLabel = blocker.scope === 'user' ? m.scopeUser : blocker.scope === 'project' ? m.scopeProject : undefined;
            const contextSuffix = [targetLabel, scopeLabel].filter(Boolean).join(' · ');
            return (
              <div key={`${blocker.code}:${blocker.target ?? ''}:${blocker.scope ?? ''}:${idx}`} className={styles.summaryRow}>
                <span>
                  <strong>{blocker.title || blocker.code}</strong>
                  {contextSuffix && !blocker.title?.includes(targetLabel ?? '\0') ? ` · ${contextSuffix}` : ''}
                </span>
                {count > 0 && (
                  <span className={styles.summaryMeta}>
                    {count === 1
                      ? m.handoffAffectsOnePlugin
                      : m.handoffAffectsPlugins.replace('{n}', String(count))}
                  </span>
                )}
                {blocker.displayNames.length > 0 && (
                  <div className={styles.summaryPlugins}>
                    {blocker.displayNames.join(listSeparator)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div
        className={`segmented ${styles.switcher}`}
        role="group"
        aria-label={m.handoffSelectAgent}
      >
        {HANDOFF_AGENT_ORDER.map((agentId) => (
          <button
            key={agentId}
            type="button"
            className="seg-btn"
            aria-pressed={selectedAgent === agentId}
            onClick={() => setManualAgent(agentId)}
          >
            {agentButtonLabel(agentId, locale)}
          </button>
        ))}
      </div>

      {copyState === 'failed' ? (
        <div>
          <textarea
            ref={fallbackRef}
            readOnly
            className={styles.fallbackTextarea}
            aria-label={m.handoffPromptPreviewAria}
            value={fullPrompt}
            onFocus={(e) => e.currentTarget.select()}
          />
          <p className={styles.fallbackHint} role="status">{m.copyManually}</p>
        </div>
      ) : (
        <pre className={styles.preview} aria-label={m.handoffPromptPreviewAria}>
          {showFull ? fullPrompt : compactPreview}
        </pre>
      )}

      <div className={styles.actions}>
        {hasMoreLines && copyState !== 'failed' && (
          <button
            type="button"
            className={styles.toggleLink}
            aria-expanded={showFull}
            onClick={() => setShowFull((prev) => !prev)}
          >
            {showFull ? m.handoffHideFullPrompt : m.handoffShowFullPrompt}
          </button>
        )}
        <button
          type="button"
          className="btn btn-primary"
          aria-live="polite"
          onClick={() => void handleCopy()}
        >
          <Icon name={copyState === 'copied' ? 'check' : 'copy'} size="xs" />
          <span>{copyState === 'copied' ? m.copied : m.handoffCopyPrompt}</span>
        </button>
      </div>
    </section>
  );
}
