import { useId, useState, type ReactElement } from 'react';
import { ApiClientError, type ApiClient } from '../../api/apiClient.ts';
import { FolderPickerField, folderError } from '../../components/FolderPickerField.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type { UiLocale, UiStateSnapshot } from '../../types.ts';

interface AddProjectModalProps {
  open: boolean;
  initialDir: string;
  locale: UiLocale;
  apiClient: ApiClient;
  onClose: () => void;
  onProjectAdded: (snapshot: UiStateSnapshot) => void;
}

export function AddProjectModal({ open, ...props }: AddProjectModalProps): ReactElement | null {
  return open ? <ProjectForm {...props} /> : null;
}

function ProjectForm({
  initialDir, locale, apiClient, onClose, onProjectAdded,
}: Omit<AddProjectModalProps, 'open'>): ReactElement {
  const m = getMessages(locale);
  const formId = useId();
  const [selection, setSelection] = useState<{ path: string; via: 'browse' | 'manual' }>({ path: '', via: 'manual' });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(path: string, via: 'browse' | 'manual'): Promise<void> {
    if (submitting || !path.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      onProjectAdded(await apiClient.resolveProject(via === 'manual' ? path.trim() : path, via));
      onClose();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.code : 'requestFailed');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalDialog open title={m.addProjectTitle} closeLabel={m.close} dismissible={!submitting} onClose={onClose}
      footer={<>
        <button type="button" className="btn btn-quiet" disabled={submitting} onClick={onClose}>{m.cancel}</button>
        <button type="submit" form={formId} className="btn btn-primary"
          disabled={submitting || !selection.path.trim()}>{m.addProjectConfirm}</button>
      </>}>
      <p className="modal-copy">{m.addProjectDesc}</p>
      <form id={formId} onSubmit={(e) => {
        e.preventDefault();
        void submit(selection.path, selection.via);
      }}>
        <FolderPickerField apiClient={apiClient} initialDir={initialDir} locale={locale}
          value={selection.path} disabled={submitting} onChange={(path, via) => {
            setSelection({ path, via });
            setError(null);
          }} onUseCurrent={(path) => void submit(path, 'browse')} />
        {error && <p className="inline-error" role="alert">{folderError(error, locale)}</p>}
      </form>
    </ModalDialog>
  );
}
