import type { ReactElement } from 'react';
import { getMessages } from '../i18n/messages.ts';
import type { RecommendedCliCommand, UiLocale } from '../types.ts';
import { Icon } from './Icons.tsx';
import styles from './RecommendedCommands.module.css';

export function RecommendedCommands({ commands, locale, onCopyText }: {
  commands: readonly RecommendedCliCommand[];
  locale: UiLocale;
  onCopyText: (command: string) => void;
}): ReactElement {
  const m = getMessages(locale);
  const messages: Record<string, string> = m;
  return (
    <>
      {commands.map(({ id, command, params, titleKey, descriptionKey }) => (
        <section className={styles.command} key={id}>
          <div className={styles.heading}>
            <strong>{messages[titleKey] ?? m.cliCommandsTitle}{params?.sourceId && ` · ${params.sourceId}`}</strong>
            <button type="button" onClick={() => onCopyText(command)}>
              <Icon name="copy" size="xs" />{m.copyCommand}
            </button>
          </div>
          <p className="field-hint">{messages[descriptionKey]}</p>
          <code>{command}</code>
        </section>
      ))}
    </>
  );
}
