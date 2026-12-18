import { useState, type ReactElement } from 'react';

import { Icon } from '../../components/Icons.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type { ActiveWorkContextRef, ProjectHistoryEntry, UiLocale } from '../../types.ts';
import styles from './Sidebar.module.css';

export type NavSection = 'explore' | 'installed' | 'agents' | 'profiles' | 'sources';

interface SidebarProps {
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

  const isUserActive = !selectedUnavailableProject && activeContext === 'user';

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
        <button
          type="button"
          className={styles.navItem}
          aria-current={activeNav === 'explore' ? 'page' : undefined}
          onClick={() => onSelectNav('explore')}
        >
          <span className={styles.navItemLeft}>
            <Icon name="explore" size="sm" />
            <span>{m.navExplore}</span>
          </span>
        </button>

        <button
          type="button"
          className={styles.navItem}
          aria-current={activeNav === 'installed' ? 'page' : undefined}
          onClick={() => onSelectNav('installed')}
        >
          <span className={styles.navItemLeft}>
            <Icon name="installed" size="sm" />
            <span>{m.navInstalled}</span>
          </span>
          {hasInstalledAttention ? (
            <span className="status-dot status-dot-warn" aria-hidden="true" />
          ) : hasInstalledUpdates ? (
            <span className="status-dot status-dot-update" aria-hidden="true" />
          ) : null}
        </button>

        <button
          type="button"
          className={styles.navItem}
          aria-current={activeNav === 'agents' ? 'page' : undefined}
          onClick={() => onSelectNav('agents')}
        >
          <span className={styles.navItemLeft}>
            <Icon name="agents" size="sm" />
            <span>{m.navAgents}</span>
          </span>
        </button>

        <button
          type="button"
          className={styles.navItem}
          aria-current={activeNav === 'profiles' ? 'page' : undefined}
          onClick={() => onSelectNav('profiles')}
        >
          <span className={styles.navItemLeft}>
            <Icon name="profiles" size="sm" />
            <span>{m.navProfiles}</span>
          </span>
        </button>
      </nav>

      <div className={styles.sideLabel}>{m.sideProjects}</div>
      <div className={styles.projectList}>
        <div className={`${styles.spaceRow} ${isUserActive ? styles.spaceRowActive : ''}`}>
          <button
            type="button"
            className={styles.spaceBtn}
            aria-current={isUserActive ? 'true' : undefined}
            onClick={onSelectUserContext}
          >
            <Icon name="globe" size="sm" />
            <span className={styles.spaceName}>{m.allProjects}</span>
          </button>
        </div>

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
                title={project.projectRoot}
                aria-current={isActive ? 'true' : undefined}
                onClick={() => onSelectProject(project)}
              >
                <Icon name="folder" size="sm" />
                <span className={styles.spaceName}>{project.label}</span>
              </button>
              <span className={styles.spaceAux}>
                {unavailable ? (
                  <button
                    type="button"
                    className={`${styles.spaceIconBtn} ${styles.spaceIconBtnDanger}`}
                    aria-label={`${m.removeProjectRecord}: ${project.label}`}
                    title={m.removeProjectRecord}
                    onClick={() => onRemoveProjectRecord(project)}
                  >
                    <Icon name="close" size="xs" />
                  </button>
                ) : (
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
        <button
          type="button"
          className={styles.navItem}
          aria-current={activeNav === 'sources' ? 'page' : undefined}
          onClick={() => onSelectNav('sources')}
        >
          <span className={styles.navItemLeft}>
            <Icon name="sources" size="sm" />
            <span>{m.navSources}</span>
          </span>
        </button>
        <div className={styles.sideUtil}>
          <button
            type="button"
            className={styles.utilBtn}
            onClick={onToggleLocale}
            aria-label={m.langToggleAria}
          >
            {m.langToggleLabel}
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
