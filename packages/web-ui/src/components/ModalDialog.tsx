import { useEffect, useId, useRef, type ReactElement, type ReactNode } from 'react';

import { Icon } from './Icons.tsx';

interface ModalDialogProps {
  open: boolean;
  title: string;
  closeLabel: string;
  wide?: boolean;
  dismissible?: boolean;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}

export function ModalDialog({
  open,
  title,
  closeLabel,
  wide = false,
  dismissible = true,
  onClose,
  children,
  footer,
}: ModalDialogProps): ReactElement | null {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      }
    } else if (dialog.open) {
      if (typeof dialog.close === 'function') {
        dialog.close();
      } else {
        dialog.removeAttribute('open');
      }
      previousFocusRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handleCancel = (event: Event) => {
      event.preventDefault();
      if (dismissible) onClose();
    };
    dialog.addEventListener('cancel', handleCancel);
    return () => dialog.removeEventListener('cancel', handleCancel);
  }, [dismissible, onClose]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      className={wide ? 'aw-modal aw-modal-wide' : 'aw-modal'}
      aria-labelledby={titleId}
      onClick={(event) => {
        if (dismissible && event.target === dialogRef.current) onClose();
      }}
    >
      <div className="modal-body">
        <div className="modal-head">
          <h2 id={titleId} className="modal-title">{title}</h2>
          <button
            type="button"
            className="icon-btn"
            disabled={!dismissible}
            onClick={() => {
              if (dismissible) onClose();
            }}
            aria-label={closeLabel}
          >
            <Icon name="close" size="sm" />
          </button>
        </div>
        {children}
      </div>
      {footer ? <div className="modal-foot">{footer}</div> : null}
    </dialog>
  );
}
