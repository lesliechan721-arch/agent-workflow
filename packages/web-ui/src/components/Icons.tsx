import type { ReactElement } from 'react';

export type IconName =
  | 'more'
  | 'branch'
  | 'review'
  | 'chat'
  | 'brand'
  | 'plugins'
  | 'screen'
  | 'agents'
  | 'profiles'
  | 'sources'
  | 'globe'
  | 'folder'
  | 'folderUp'
  | 'plus'
  | 'close'
  | 'quit'
  | 'search'
  | 'check'
  | 'refresh'
  | 'copy'
  | 'pin'
  | 'chevronRight'
  | 'chevronDown'
  | 'arrowLeft'
  | 'settings'
  | 'warning'
  | 'trash'
  | 'shield'
  | 'lock'
  | 'edit'
  | 'spinner'
  | 'pluginDefault'
  | 'pluginWorkflow'
  | 'pluginSubagent'
  | 'pluginGit'
  | 'pluginDesign'
  | 'pluginCommand';

interface IconProps {
  name: IconName;
  size?: 'xs' | 'sm' | 'md' | 'plugin';
  className?: string;
}

const SIZE_MAP = {
  xs: 13,
  sm: 15,
  md: 18,
  plugin: 20,
} as const;

export function Icon({ name, size = 'md', className }: IconProps): ReactElement {
  const px = SIZE_MAP[size];
  const cls = className ? `aw-icon ${className}` : 'aw-icon';
  return (
    <svg
      className={cls}
      width={px}
      height={px}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {renderPaths(name)}
    </svg>
  );
}

function renderPaths(name: IconName): ReactElement {
  switch (name) {
    case 'more':
      return <path d="M4 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0 M11 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0 M18 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0" />;
    case 'branch':
      return <path d="M12 21v-6L5 8V3 M2 6l3-3 3 3 M12 15l7-7V3 M16 6l3-3 3 3" />;
    case 'review':
      return <path d="M6 4H4v17h16V4h-3 M8 2h8v5H8z M8 13l3 3 5-5" />;
    case 'chat':
      return <path d="M3 4h18v13H9l-6 4z M7 9h10 M7 13h6" />;
    case 'brand':
      return <path d="M4 6l6 6-6 6 M12 18h8" />;
    case 'plugins':
      return <path d="M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z" />;
    case 'screen':
      return <path d="M5 4h14a2 2 0 0 1 2 2v10H3V6a2 2 0 0 1 2-2Z M12 16v4 M8 20h8" />;
    case 'agents':
      return <path d="M12 3v4 M10 3h4 M6 7h12q2 0 2 2v9q0 2-2 2H6q-2 0-2-2V9q0-2 2-2z M9 12v3 M15 12v3 M2 12v3 M22 12v3" />;
    case 'profiles':
      return <path d="M2 7l10-5 10 5-10 5z M2 12l10 5 10-5 M2 17l10 5 10-5" />;
    case 'shield':
      return (
        <>
          <path d="M12 3 5 6v6c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6l-7-3Z" />
          <path d="m9.5 12 1.8 1.8 3.7-3.8" />
        </>
      );
    case 'lock':
      return (
        <>
          <rect x="5" y="11" width="14" height="9" rx="2" />
          <path d="M8 11V8a4 4 0 0 1 8 0v3" />
        </>
      );
    case 'edit':
      return (
        <>
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" />
        </>
      );
    case 'spinner':
      return (
        <>
          <path d="M12 3a9 9 0 1 0 9 9" />
        </>
      );
    case 'sources':
      return (
        <>
          <ellipse cx="12" cy="6" rx="7.5" ry="3" />
          <path d="M4.5 6v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3V6" />
          <path d="M4.5 12v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-6" />
        </>
      );
    case 'globe':
      return (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M3.6 9h16.8" />
          <path d="M3.6 15h16.8" />
          <path d="M12 3a14 14 0 0 0 0 18" />
          <path d="M12 3a14 14 0 0 1 0 18" />
        </>
      );
    case 'folder':
      return <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />;
    case 'folderUp':
      return (
        <>
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
          <path d="M12 15v-4" />
          <path d="m9.5 13 2.5-2.5 2.5 2.5" />
        </>
      );
    case 'plus':
      return (
        <>
          <path d="M12 5v14" />
          <path d="M5 12h14" />
        </>
      );
    case 'close':
      return (
        <>
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </>
      );
    case 'quit':
      return (
        <>
          <path d="M12 3v8" />
          <path d="M18.36 6.64a9 9 0 1 1-12.73 0" />
        </>
      );
    case 'search':
      return (
        <>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </>
      );
    case 'check':
      return <path d="m5 12 5 5L20 7" />;
    case 'refresh':
      return (
        <>
          <path d="M3 12a9 9 0 0 1 15.3-6.3L21 8" />
          <path d="M21 3v5h-5" />
          <path d="M21 12a9 9 0 0 1-15.3 6.3L3 16" />
          <path d="M8 16H3v5" />
        </>
      );
    case 'copy':
      return (
        <>
          <rect x="9" y="9" width="11" height="11" rx="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </>
      );
    case 'pin':
      return (
        <>
          <path d="M12 17v5" />
          <path d="M9 4h6l1 6 2 2H6l2-2 1-6Z" />
        </>
      );
    case 'chevronRight':
      return <path d="m9 6 6 6-6 6" />;
    case 'chevronDown':
      return <path d="m6 9 6 6 6-6" />;
    case 'arrowLeft':
      return (
        <>
          <path d="M19 12H5" />
          <path d="m12 19-7-7 7-7" />
        </>
      );
    case 'settings':
      return (
        <>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
        </>
      );
    case 'warning':
      return (
        <>
          <path d="M12 9v4" />
          <path d="M12 17h.01" />
          <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
        </>
      );
    case 'trash':
      return (
        <>
          <path d="M3 6h18" />
          <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
        </>
      );
    case 'pluginWorkflow':
      return (
        <>
          <circle cx="6" cy="6" r="2.2" />
          <circle cx="18" cy="12" r="2.2" />
          <circle cx="6" cy="18" r="2.2" />
          <path d="M8.2 6H12a3 3 0 0 1 3 3v.8" />
          <path d="M8.2 18H12a3 3 0 0 0 3-3v-.8" />
        </>
      );
    case 'pluginSubagent':
      return (
        <>
          <path d="M4 12h6" />
          <path d="M16 7h4v4" />
          <path d="m10 12 10-5" />
          <path d="M16 17h4v-4" />
          <path d="m10 12 10 5" />
        </>
      );
    case 'pluginGit':
      return (
        <>
          <circle cx="6" cy="6" r="2.2" />
          <circle cx="18" cy="8" r="2.2" />
          <circle cx="6" cy="18" r="2.2" />
          <path d="M6 8.2v7.6" />
          <path d="M18 10.2a6 6 0 0 1-6 6H8.2" />
        </>
      );
    case 'pluginDesign':
      return (
        <>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
          <path d="M3.5 9.5h17" />
          <path d="M9.5 9.5v10" />
        </>
      );
    case 'pluginCommand':
      return (
        <>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
          <path d="m8 10 2.5 2L8 14" />
          <path d="M13 14h3" />
        </>
      );
    case 'pluginDefault':
    default:
      return (
        <>
          <path d="M4 7h10" />
          <path d="M4 12h8" />
          <path d="M4 17h6" />
          <path d="m14 14 2.5 2.5L21 12" />
        </>
      );
  }
}

export function iconForPlugin(name: string, kind?: 'host' | 'command'): IconName {
  const icons: Record<string, IconName> = {
    'dev-workflow': 'pluginWorkflow', 'git-toolkit': 'pluginGit', 'decision-kit': 'branch',
    'agent-subagent': 'pluginSubagent', 'agent-orchestrate': 'agents', 'agent-advisor': 'chat', 'agent-explore': 'search',
    'frontend-design': 'pluginDesign', 'human-content': 'edit', 'agent-skill-toolkit': 'edit',
    'agent-content-toolkit': 'edit', 'aw-skill-eval-runner': 'review', 'web-feedback': 'chat', 'browser-use': 'globe',
  };
  return Object.hasOwn(icons, name) ? icons[name] : kind === 'command' ? 'pluginCommand' : 'pluginDefault';
}
