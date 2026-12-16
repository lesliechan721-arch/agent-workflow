import { useState, type FormEvent, type ReactElement } from 'react';

import { parseTokenInput } from '../../api/sessionToken.ts';
import { Icon } from '../../components/Icons.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type { UiLocale } from '../../types.ts';
import styles from './TokenGate.module.css';

interface TokenGateProps {
  mode: 'missing' | 'expired';
  locale: UiLocale;
  onToggleLocale: () => void;
  onSubmitToken: (token: string) => void;
}

export function TokenGate({
  mode,
  locale,
  onToggleLocale,
  onSubmitToken,
}: TokenGateProps): ReactElement {
  const m = getMessages(locale);
  const [raw, setRaw] = useState('');
  const [error, setError] = useState<string | null>(null);

  function handleSubmit(event: FormEvent): void {
    event.preventDefault();
    const parsed = parseTokenInput(raw);
    if (!parsed) {
      setError(m.tokenInvalid);
      return;
    }
    setError(null);
    onSubmitToken(parsed);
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
          <button
            type="button"
            className="btn btn-quiet"
            onClick={onToggleLocale}
            aria-label={m.langToggleAria}
          >
            {m.langToggleLabel}
          </button>
        </div>

        <h1 className={styles.title}>
          {mode === 'expired' ? m.tokenExpiredTitle : m.tokenMissingTitle}
        </h1>
        <p className={styles.desc}>
          {mode === 'expired' ? m.tokenExpiredDesc : m.tokenMissingDesc}
        </p>

        <form className={styles.form} onSubmit={handleSubmit}>
          <div className="field">
            <label htmlFor="aw-token-input" className="field-label">
              {m.tokenInputLabel}
            </label>
            <input
              id="aw-token-input"
              type="text"
              className="input"
              value={raw}
              onChange={(e) => {
                setRaw(e.target.value);
                if (error) setError(null);
              }}
              placeholder={m.tokenInputPlaceholder}
              autoComplete="off"
              spellCheck={false}
            />
            {error ? <div className="inline-error" role="alert">{error}</div> : null}
          </div>
          <div className={styles.actions}>
            <button type="submit" className="btn btn-primary">
              {m.tokenSubmit}
            </button>
          </div>
        </form>
      </div>
    </main>
  );
}
