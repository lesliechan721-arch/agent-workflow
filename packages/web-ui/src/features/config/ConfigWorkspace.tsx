import type { ReactElement } from 'react';

import type { ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type {
  ActiveWorkContextRef,
  TargetAvailabilityEntry,
  UiLocale,
} from '../../types.ts';
import styles from './ConfigWorkspace.module.css';

export interface ConfigWorkspaceProps {
  pluginId: string;
  sourceId: string;
  pluginName: string;
  pluginDisplayName: string;
  pluginKind: 'host' | 'command';
  activeContext: ActiveWorkContextRef;
  locale: UiLocale;
  apiClient: ApiClient;
  targets: readonly TargetAvailabilityEntry[];
  onBack: () => void;
  onSaved: () => void;
  onRefreshPlugins: () => Promise<void>;
}

/**
 * Dedicated main-canvas configuration workspace seam.
 * Task 05 replaces `src/features/config/**` directly without modifying `App.tsx`.
 */
export function ConfigWorkspace({
  pluginId,
  pluginDisplayName,
  locale,
  onBack,
}: ConfigWorkspaceProps): ReactElement {
  const m = getMessages(locale);

  return (
    <section className={styles.wrap} aria-label={m.configStubTitle}>
      <nav className={styles.breadcrumb} aria-label={m.configBreadcrumbTitle}>
        <button type="button" className={styles.backBtn} onClick={onBack}>
          <Icon name="arrowLeft" size="sm" />
          <span>{m.configBreadcrumbBack}</span>
        </button>
        <span className={styles.sep} aria-hidden="true">/</span>
        <span>{pluginDisplayName}</span>
        <span className={styles.sep} aria-hidden="true">/</span>
        <span className={styles.current}>{m.configBreadcrumbTitle}</span>
      </nav>

      <header className={styles.head}>
        <h1 className={styles.title}>{pluginDisplayName}</h1>
        <p className={styles.sub}>{pluginId}</p>
      </header>

      <div className={styles.body}>
        <p>{m.configStubDesc}</p>
      </div>
    </section>
  );
}
