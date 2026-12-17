import type { ReactElement } from 'react';

import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import type { UiLocale } from '../../types.ts';
import {
  createEmptyObjectFromSchema,
  isRecord,
  reorderList,
} from './configEngine.ts';
import { ConfigIcon } from './ConfigIcons.tsx';
import { getConfigMessages } from './configMessages.ts';
import type { ConfigObject, ConfigSchemaField } from './configTypes.ts';
import { kvRow, type KvScopePath, type RowIdentityRegistry } from './rowIdentity.ts';
import styles from './ConfigWorkspace.module.css';

interface NestedArrayDialogProps {
  open: boolean;
  title: string;
  subtitle?: string;
  arrayPath: string;
  arraySchema: ConfigSchemaField;
  items: ConfigObject[];
  kvScopePath: KvScopePath;
  rowIdentity: RowIdentityRegistry;
  locale: UiLocale;
  arrayError?: string;
  onChange: (nextItems: ConfigObject[]) => void;
  renderItem: (props: {
    objectPath: string;
    kvScopePath: KvScopePath;
    value: ConfigObject;
    onChange: (next: ConfigObject) => void;
  }) => ReactElement;
  onClose: () => void;
}

export function NestedArrayDialog({
  open,
  title,
  subtitle,
  arrayPath,
  arraySchema,
  items,
  kvScopePath,
  rowIdentity,
  locale,
  arrayError,
  onChange,
  renderItem,
  onClose,
}: NestedArrayDialogProps): ReactElement | null {
  const m = getConfigMessages(locale);
  const itemSchema = arraySchema.items;
  if (!open || !itemSchema) return null;

  const maxItems = arraySchema.validation?.maxItems;
  const canAdd = maxItems === undefined || items.length < maxItems;

  function handleAdd(): void {
    if (!itemSchema) return;
    const nextItem = createEmptyObjectFromSchema(itemSchema);
    onChange([...items, nextItem]);
  }

  function handleRemove(index: number): void {
    onChange(items.filter((_, idx) => idx !== index));
  }

  function handleMove(index: number, delta: -1 | 1): void {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= items.length) return;
    onChange(reorderList(items, index, delta));
  }

  return (
    <ModalDialog
      open={open}
      title={title}
      closeLabel={m.close}
      wide
      onClose={onClose}
      footer={
        <div className={styles.dialogFootRow}>
          <button
            type="button"
            className="btn btn-soft"
            disabled={!canAdd}
            onClick={handleAdd}
          >
            <Icon name="plus" size="xs" />
            <span>{m.nestedDialogAdd}</span>
          </button>
          <button type="button" className="btn btn-primary" onClick={onClose}>
            {m.nestedDialogDone}
          </button>
        </div>
      }
    >
      {subtitle ? <p className={styles.dialogSub}>{subtitle}</p> : null}
      {arrayError ? <p className={styles.fieldError}>{arrayError}</p> : null}

      {items.length === 0 ? (
        <div className={styles.dialogEmpty}>
          <p className={styles.emptyTitle}>{m.nestedEmptySummary}</p>
          <p className={styles.emptyDesc}>{m.emptyListDesc}</p>
        </div>
      ) : (
        <div className={styles.ruleList}>
          {items.map((item, idx) => {
            const obj = isRecord(item) ? item : {};
            const rowId = rowIdentity.getRowId(obj);
            const labelId = typeof obj.id === 'string' && obj.id ? obj.id : `#${idx + 1}`;
            return (
              <div key={rowId} className={styles.ruleEntry}>
                <div className={styles.ruleEntryHead}>
                  <span className={styles.ruleEntryTitle}>{labelId}</span>
                  <div className={styles.itemControls}>
                    <button
                      type="button"
                      className={styles.smallIconBtn}
                      disabled={idx === 0}
                      aria-label={`${m.moveUp} ${labelId}`}
                      onClick={() => handleMove(idx, -1)}
                    >
                      <ConfigIcon name="arrowUp" size={14} />
                    </button>
                    <button
                      type="button"
                      className={styles.smallIconBtn}
                      disabled={idx === items.length - 1}
                      aria-label={`${m.moveDown} ${labelId}`}
                      onClick={() => handleMove(idx, 1)}
                    >
                      <ConfigIcon name="arrowDown" size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger-quiet"
                      aria-label={`${m.deleteItem} ${labelId}`}
                      onClick={() => handleRemove(idx)}
                    >
                      <Icon name="trash" size="xs" />
                      <span>{m.deleteItem}</span>
                    </button>
                  </div>
                </div>

                {renderItem({
                  objectPath: `${arrayPath}.${idx}`,
                  kvScopePath: kvRow(kvScopePath, rowId),
                  value: obj,
                  onChange: (nextObj) => {
                    const next = rowIdentity.preserveRowId(obj, nextObj);
                    onChange(items.map((entry, i) => (i === idx ? next : entry)));
                  },
                })}
              </div>
            );
          })}
        </div>
      )}
    </ModalDialog>
  );
}
