import { useId, useLayoutEffect, useRef, type ReactElement, type ReactNode } from 'react';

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
  const openRef = useRef(open);
  openRef.current = open;
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;
  const titleId = useId();

  useLayoutEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    return () => {
      if (dialog?.open) {
        if (typeof dialog.close === 'function') {
          dialog.close();
        } else {
          dialog.removeAttribute('open');
        }
      }
      previousFocusRef.current?.focus();
      previousFocusRef.current = null;
    };
  }, [open]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    dialog.setAttribute('closedby', dismissible ? 'closerequest' : 'none');

    if (open && !dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
    }
  }, [open, dismissible]);

  useLayoutEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    let disposed = false;

    const handleCancel = (event: Event) => {
      event.preventDefault();
      if (dismissibleRef.current) onClose();
    };

    const handleClose = () => {
      if (disposed || !openRef.current || dialog.open) return;
      if (!dismissibleRef.current) {
        if (dialog.isConnected && !dialog.open) {
          if (typeof dialog.showModal === 'function') {
            dialog.showModal();
          } else {
            dialog.setAttribute('open', '');
          }
        }
        return;
      }
      onClose();
    };

    dialog.addEventListener('cancel', handleCancel);
    dialog.addEventListener('close', handleClose);
    return () => {
      disposed = true;
      dialog.removeEventListener('cancel', handleCancel);
      dialog.removeEventListener('close', handleClose);
    };
  }, [open, onClose]);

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
