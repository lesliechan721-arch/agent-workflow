import { useMemo, useState, type ReactElement } from 'react';

import { Icon, iconForPlugin } from '../../components/Icons.tsx';
import {
  formatOriginalLanguageNote,
  getMessages,
  shouldShowOriginalLanguageNote,
} from '../../i18n/messages.ts';
import type { Diagnostic, UiLocale } from '../../types.ts';
import type { PluginScene, PluginSummaryView } from '../../utils/pluginStatus.ts';
import styles from './PluginsGridView.module.css';

interface PluginsGridViewProps {
  mode: 'explore' | 'installed';
  locale: UiLocale;
  contextLabel: string;
  summaries: readonly PluginSummaryView[];
  loading: boolean;
  loadError?: string | null;
  hasNoTargets: boolean;
  statusUnreadable?: boolean;
  statusDiagnostics?: readonly Diagnostic[];
  onRefreshStatus?: () => void;
  onOpenDetail: (summary: PluginSummaryView) => void;
  onInstall: (summary: PluginSummaryView) => void;
  onUpdate: (summary: PluginSummaryView) => void;
  onRetry: (summary: PluginSummaryView) => void;
  onSyncAll: () => void;
  onGoExplore: () => void;
  onGoAgents: () => void;
}

const SCENES: readonly PluginScene[] = ['all', 'daily', 'multi', 'content', 'tools'];

export function PluginsGridView({
  mode,
  locale,
  contextLabel,
  summaries,
  loading,
  loadError = null,
  hasNoTargets,
  statusUnreadable = false,
  statusDiagnostics = [],
  onRefreshStatus,
  onOpenDetail,
  onInstall,
  onUpdate,
  onRetry,
  onSyncAll,
  onGoExplore,
  onGoAgents,
}: PluginsGridViewProps): ReactElement {
  const m = getMessages(locale);
  const [scene, setScene] = useState<PluginScene>('all');
  const [query, setQuery] = useState('');

  const sceneLabels: Record<PluginScene, string> = {
    all: m.sceneAll,
    daily: m.sceneDaily,
    multi: m.sceneMulti,
    content: m.sceneContent,
    tools: m.sceneTools,
  };

  const baseItems = useMemo(
    () => (mode === 'installed' ? summaries.filter((s) => s.installedInActiveScope) : summaries),
    [mode, summaries],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return baseItems.filter((entry) => {
      if (scene !== 'all' && entry.scene !== scene) return false;
      if (!q) return true;
      const hay = `${entry.displayName} ${entry.shortDescription} ${entry.item.name} ${entry.item.pluginId}`.toLowerCase();
      return hay.includes(q);
    });
  }, [baseItems, scene, query]);

  const updateCount = baseItems.filter((s) => s.visualState === 'update-available').length;
  const attentionCount = baseItems.filter((s) => s.visualState === 'attention').length;

  function renderActionButton(entry: PluginSummaryView): ReactElement {
    if (entry.visualState === 'unknown') {
      return (
        <button
          type="button"
          className="btn btn-amber-soft btn-pill"
          onClick={() => onOpenDetail(entry)}
        >
          {m.stateStatusUnknown}
        </button>
      );
    }
    if (!entry.installedInActiveScope || entry.visualState === 'not-installed') {
      return (
        <button
          type="button"
          className="btn btn-accent-soft btn-pill"
          onClick={() => onInstall(entry)}
        >
          {m.actionInstall}
        </button>
      );
    }
    if (entry.visualState === 'update-available') {
      return (
        <button
          type="button"
          className="btn btn-accent-soft btn-pill"
          onClick={() => onUpdate(entry)}
        >
          {m.actionUpdate}
        </button>
      );
    }
    if (entry.visualState === 'attention') {
      return (
        <button
          type="button"
          className="btn btn-amber-soft btn-pill"
          onClick={() => (entry.retryableTargets.length > 0 ? onRetry(entry) : onOpenDetail(entry))}
        >
          {entry.retryableTargets.length > 0 ? m.actionRetry : m.actionDetails}
        </button>
      );
    }
    return (
      <button
        type="button"
        className="btn btn-soft btn-pill"
        onClick={() => onOpenDetail(entry)}
      >
        {mode === 'installed' ? m.actionDetails : m.stateInstalled}
      </button>
    );
  }

  return (
    <section className={styles.inner}>
      <header className={styles.head}>
        <div className={styles.titleGroup}>
          <h1 className={styles.title}>
            {mode === 'explore' ? m.exploreTitle : m.installedTitle}
          </h1>
          <span className={styles.contextLabel}>{contextLabel}</span>
        </div>
        {mode === 'installed' && (updateCount > 0 || attentionCount > 0) ? (
          <button type="button" className="btn btn-soft" onClick={onSyncAll}>
            <Icon name="refresh" size="xs" />
            <span>{m.syncAll}</span>
          </button>
        ) : null}
      </header>

      {loadError && baseItems.length > 0 ? (
        <div className="notice-line notice-line-warn" role="alert">
          <span className="notice-line-main">
            <span className="status-dot status-dot-warn" aria-hidden="true" />
            <span className="notice-line-text">
              {loadError === 'writeInProgress' ? m.errWriteInProgress : m.errRequestFailed}
            </span>
          </span>
          {onRefreshStatus ? (
            <button type="button" className="notice-action" onClick={onRefreshStatus}>
              {m.refresh}
            </button>
          ) : null}
        </div>
      ) : null}

      {statusUnreadable ? (
        <div className="notice-line notice-line-warn" role="alert">
          <span className="notice-line-main">
            <span className="status-dot status-dot-warn" aria-hidden="true" />
            <span className="notice-line-text">
              {m.noticeStatusUnknown}
              {statusDiagnostics[0]?.code ? ` (${statusDiagnostics[0].code})` : ''}
            </span>
          </span>
          {onRefreshStatus ? (
            <button type="button" className="notice-action" onClick={onRefreshStatus}>
              {m.refresh}
            </button>
          ) : null}
        </div>
      ) : null}

      {hasNoTargets ? (
        <div className="notice-line notice-line-warn">
          <span className="notice-line-main">
            <span className="status-dot status-dot-warn" aria-hidden="true" />
            <span className="notice-line-text">{m.noticeNoTargets}</span>
          </span>
          <button type="button" className="notice-action" onClick={onGoAgents}>
            {m.goAgents}
          </button>
        </div>
      ) : null}

      {attentionCount > 0 ? (
        <div className="notice-line notice-line-warn">
          <span className="notice-line-main">
            <span className="status-dot status-dot-warn" aria-hidden="true" />
            <span className="notice-line-text">{m.noticeAttention}</span>
          </span>
          <button type="button" className="notice-action" onClick={onSyncAll}>
            {m.syncAll}
          </button>
        </div>
      ) : updateCount > 0 ? (
        <div className="notice-line">
          <span className="notice-line-main">
            <span className="status-dot status-dot-update" aria-hidden="true" />
            <span className="notice-line-text">{m.noticeUpdates}</span>
          </span>
          <button type="button" className="notice-action" onClick={onSyncAll}>
            {m.syncAll}
          </button>
        </div>
      ) : null}

      <div className={styles.controls}>
        <div className="segmented" role="group" aria-label={m.sceneAll}>
          {SCENES.map((key) => (
            <button
              key={key}
              type="button"
              className="seg-btn"
              aria-pressed={scene === key}
              onClick={() => setScene(key)}
            >
              {sceneLabels[key]}
            </button>
          ))}
        </div>

        <label className={styles.searchWrap}>
          <span className="sr-only">{m.searchAria}</span>
          <Icon name="search" size="xs" className={styles.searchIcon} />
          <input
            type="search"
            className={styles.searchInput}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={m.searchPlaceholder}
            aria-label={m.searchAria}
          />
        </label>
      </div>

      {loading && baseItems.length === 0 ? (
        <div className="empty-state">
          <p className="empty-desc">{m.loadingConsole}</p>
        </div>
      ) : loadError && baseItems.length === 0 ? (
        <div className="empty-state" role="alert">
          <p className="empty-title">{m.emptyStatusUnknownTitle}</p>
          <p className="empty-desc">
            {loadError === 'writeInProgress' ? m.errWriteInProgress : m.errRequestFailed}
          </p>
          {onRefreshStatus ? (
            <button type="button" className="btn btn-soft" onClick={onRefreshStatus}>
              {m.refresh}
            </button>
          ) : null}
        </div>
      ) : baseItems.length === 0 && mode === 'installed' ? (
        statusUnreadable ? (
          <div className="empty-state" role="alert">
            <p className="empty-title">{m.emptyStatusUnknownTitle}</p>
            <p className="empty-desc">
              {m.emptyStatusUnknownDesc}
              {statusDiagnostics[0]?.message ? ` ${statusDiagnostics[0].message}` : ''}
            </p>
            {onRefreshStatus ? (
              <button type="button" className="btn btn-soft" onClick={onRefreshStatus}>
                {m.refresh}
              </button>
            ) : null}
          </div>
        ) : (
          <div className="empty-state">
            <p className="empty-title">{m.emptyInstalledTitle}</p>
            <p className="empty-desc">{m.emptyInstalledDesc}</p>
            <button type="button" className="btn btn-primary" onClick={onGoExplore}>
              {m.browseExplore}
            </button>
          </div>
        )
      ) : filtered.length === 0 ? (
        <div className="empty-state">
          <p className="empty-title">{m.emptySearchTitle}</p>
          <p className="empty-desc">{m.emptySearchDesc}</p>
          <button
            type="button"
            className="btn btn-soft"
            onClick={() => {
              setScene('all');
              setQuery('');
            }}
          >
            {m.clearFilter}
          </button>
        </div>
      ) : (
        <ul className={styles.grid}>
          {filtered.map((entry) => {
            const showFallback = shouldShowOriginalLanguageNote(locale, entry.item.i18n);
            return (
              <li key={entry.item.pluginId} className={styles.item}>
                <button
                  type="button"
                  className={styles.itemMainBtn}
                  onClick={() => onOpenDetail(entry)}
                >
                  <span className={styles.iconTile}>
                    <Icon name={iconForPlugin(entry.item.name, entry.kind)} size="plugin" />
                  </span>
                  <span className={styles.itemText}>
                    <span className={styles.itemTitleLine}>
                      <span className={styles.itemTitle}>{entry.displayName}</span>
                      {entry.visualState === 'update-available' ? (
                        <span
                          className="status-dot status-dot-update"
                          title={m.stateUpdateAvailable}
                        />
                      ) : entry.visualState === 'attention' || entry.visualState === 'unknown' ? (
                        <span
                          className="status-dot status-dot-warn"
                          title={entry.visualState === 'unknown' ? m.stateStatusUnknown : m.stateNeedsAttention}
                        />
                      ) : null}
                      {showFallback ? (
                        <span className={styles.fallbackNote}>
                          {formatOriginalLanguageNote(locale, entry.item.i18n?.defaultLocale)}
                        </span>
                      ) : null}
                    </span>
                    <span className={styles.itemDesc}>{entry.shortDescription}</span>
                  </span>
                </button>
                {renderActionButton(entry)}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
