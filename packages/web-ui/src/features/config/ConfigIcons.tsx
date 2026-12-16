import type { ReactElement } from 'react';

export type ConfigIconName =
  | 'arrowUp'
  | 'arrowDown'
  | 'sparkles'
  | 'lock'
  | 'rotateCcw'
  | 'eye'
  | 'eyeOff';

interface ConfigIconProps {
  name: ConfigIconName;
  size?: 13 | 14 | 15 | 16;
  className?: string;
}

export function ConfigIcon({ name, size = 14, className }: ConfigIconProps): ReactElement {
  const cls = className ? `aw-icon ${className}` : 'aw-icon';
  return (
    <svg
      className={cls}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {renderIconPath(name)}
    </svg>
  );
}

function renderIconPath(name: ConfigIconName): ReactElement {
  switch (name) {
    case 'arrowUp':
      return (
        <>
          <path d="M12 19V5" />
          <path d="m6 11 6-6 6 6" />
        </>
      );
    case 'arrowDown':
      return (
        <>
          <path d="M12 5v14" />
          <path d="m18 13-6 6-6-6" />
        </>
      );
    case 'sparkles':
      return (
        <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z" />
      );
    case 'lock':
      return (
        <>
          <rect x="4" y="11" width="16" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </>
      );
    case 'rotateCcw':
      return (
        <>
          <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
          <path d="M3 3v5h5" />
        </>
      );
    case 'eye':
      return (
        <>
          <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
          <circle cx="12" cy="12" r="3" />
        </>
      );
    case 'eyeOff':
      return (
        <>
          <path d="M17.94 17.94A10.1 10.1 0 0 1 12 19c-6.5 0-10-7-10-7a18.5 18.5 0 0 1 5.06-5.94" />
          <path d="M9.9 4.24A9.1 9.1 0 0 1 12 4c6.5 0 10 7 10 7a18.5 18.5 0 0 1-2.16 3.19" />
          <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
          <path d="m2 2 20 20" />
        </>
      );
  }
}
