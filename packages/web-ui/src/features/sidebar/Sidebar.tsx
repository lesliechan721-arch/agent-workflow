import { useState, type ReactElement } from 'react';

import { Icon } from '../../components/Icons.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type { ActiveWorkContextRef, ProjectHistoryEntry, UiLocale } from '../../types.ts';
import type { CliUpdate } from '../cli-update/useCliUpdate.js';
import styles from './Sidebar.module.css';

export type NavSection = 'plugins' | 'agents' | 'profiles' | 'sources';

interface SidebarProps {
  cliVersion: string;
  cliUpdate: Pick<CliUpdate, 'indicator' | 'restart' | 'show'>;
  locale: UiLocale;
  activeNav: NavSection;
  activeContext: ActiveWorkContextRef;
  selectedUnavailableProject: ProjectHistoryEntry | null;
  projects: readonly ProjectHistoryEntry[];
  hasInstalledUpdates: boolean;
  hasInstalledAttention: boolean;
  onSelectNav: (nav: NavSection) => void;
  onSelectUserContext: () => void;
  onSelectProject: (project: ProjectHistoryEntry) => void;
  onTogglePinProject: (project: ProjectHistoryEntry) => void;
  onRemoveProjectRecord: (project: ProjectHistoryEntry) => void;
  onOpenAddProject: () => void;
  onToggleLocale: () => void;
  onRequestQuit: () => void;
}

const DEFAULT_VISIBLE_PROJECTS = 6;

export function Sidebar({
  cliVersion,
  cliUpdate,
  locale,
  activeNav,
  activeContext,
  selectedUnavailableProject,
  projects,
  hasInstalledUpdates,
  hasInstalledAttention,
  onSelectNav,
  onSelectUserContext,
  onSelectProject,
  onTogglePinProject,
  onRemoveProjectRecord,
  onOpenAddProject,
  onToggleLocale,
  onRequestQuit,
}: SidebarProps): ReactElement {
  const m = getMessages(locale);
  const [expanded, setExpanded] = useState(false);

  const ordered = [
    ...projects.filter((p) => p.pinned),
    ...projects.filter((p) => !p.pinned),
  ];
  const hasOverflow = ordered.length > DEFAULT_VISIBLE_PROJECTS;
  const visibleProjects = expanded ? ordered : ordered.slice(0, DEFAULT_VISIBLE_PROJECTS);

  const destinations = [
    ['plugins', m.navPlugins], ['profiles', m.navProfiles],
    ['agents', m.navAgents], ['sources', m.navSources],
  ] as const;

  return (
    <aside className={styles.sidebar} aria-label={m.navPrimaryAria}>
      <div className={styles.brandWrap}>
        <div className={styles.brand}>
          <span className={styles.brandMark}>
            <Icon name="brand" size="xs" />
          </span>
          <span>{m.appName}</span>
        </div>
      </div>

      <nav className={styles.navList} aria-label={m.navPrimaryAria}>
        {destinations.map(([id, title]) => (
          <button key={id} type="button" className={styles.navItem}
            aria-current={activeNav === id ? 'page' : undefined} onClick={() => onSelectNav(id)}>
            <span className={styles.navItemLeft}><Icon name={id} size="md" />{title}</span>
            {id === 'plugins' && (hasInstalledAttention || hasInstalledUpdates) && (
              <span className={`status-dot ${hasInstalledAttention ? 'status-dot-warn' : 'status-dot-update'}`} aria-hidden="true" />
            )}
          </button>
        ))}
      </nav>

      <div className={styles.sideLabel}>{m.sideProjects}</div>
      <div className={styles.projectList}>
        {visibleProjects.map((project) => {
          const unavailable = project.availability !== 'ready';
          const isActive = selectedUnavailableProject
            ? selectedUnavailableProject.projectRoot === project.projectRoot
            : activeContext !== 'user' && activeContext.projectRoot === project.projectRoot;
          return (
            <div
              key={project.projectRoot}
              className={`${styles.spaceRow} ${isActive ? styles.spaceRowActive : ''} ${unavailable ? styles.spaceRowUnavailable : ''}`}
            >
              <button
                type="button"
                className={styles.spaceBtn}
                title={unavailable
                  ? `${project.availability === 'missing' ? m.projectMissingTag : m.projectNotRepoTag} · ${project.projectRoot}`
                  : project.projectRoot}
                aria-pressed={isActive}
                onClick={() => isActive ? onSelectUserContext() : onSelectProject(project)}
              >
                <Icon name="folder" size="sm" />
                <span className={styles.spaceName}>{project.label}</span>
                {isActive && <Icon name="check" size="xs" />}
              </button>
              <span className={styles.spaceAux}>
                <button
                  type="button"
                  className={`${styles.spaceIconBtn} ${styles.spaceIconBtnDanger}`}
                  aria-label={`${m.removeProjectRecord}: ${project.label}`}
                  title={m.removeProjectRecord}
                  onClick={() => onRemoveProjectRecord(project)}
                >
                  <Icon name="close" size="xs" />
                </button>
                {!unavailable && (
                  <button
                    type="button"
                    className={`${styles.spaceIconBtn} ${project.pinned ? styles.spaceIconBtnPinned : ''}`}
                    aria-label={`${project.pinned ? m.unpinProject : m.pinProject}: ${project.label}`}
                    title={project.pinned ? m.unpinProject : m.pinProject}
                    aria-pressed={project.pinned}
                    onClick={() => onTogglePinProject(project)}
                  >
                    <Icon name="pin" size="xs" />
                  </button>
                )}
              </span>
            </div>
          );
        })}

        {activeContext !== 'user' && (
          <button type="button" className={styles.addSpace} onClick={onSelectUserContext}>
            <Icon name="close" size="sm" />{m.clearProject}
          </button>
        )}
        {hasOverflow ? (
          <button
            type="button"
            className={styles.addSpace}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <Icon name="chevronDown" size="xs" />
            <span>{expanded ? m.fewerProjects : m.moreProjects}</span>
          </button>
        ) : null}

        <button type="button" className={styles.addSpace} onClick={onOpenAddProject}>
          <Icon name="plus" size="sm" />
          <span>{m.addProject}</span>
        </button>
      </div>

      <div className={styles.sideFooter}>
        <button type="button" className={`${styles.utilBtn} ${styles.version}`} onClick={cliUpdate.show}
          aria-haspopup="dialog" title={m.cliTitle}
          aria-label={`${m.cliTitle} · v${cliVersion}${cliUpdate.indicator ? ' · ' + cliUpdate.indicator : ''}`}>
          <Icon name="terminal" size="sm" />
          <span>v{cliVersion}</span>
          {cliUpdate.indicator && <strong className={cliUpdate.restart ? styles.warning : undefined}>
            <i className={`status-dot ${cliUpdate.restart ? 'status-dot-warn' : 'status-dot-update'}`} />
            {cliUpdate.indicator}
          </strong>}
        </button>
        <div className={styles.sideUtil}>
          <button
            type="button"
            className={styles.utilBtn}
            onClick={onToggleLocale}
            aria-label={m.langToggleAria}
          >
            <Icon name="globe" size="sm" />{m.langToggleLabel}
          </button>
          <button
            type="button"
            className={styles.utilBtn}
            onClick={onRequestQuit}
            aria-label={m.quit}
          >
            <Icon name="quit" size="sm" />
            <span>{m.quit}</span>
          </button>
        </div>
      </div>
    </aside>
  );
}
