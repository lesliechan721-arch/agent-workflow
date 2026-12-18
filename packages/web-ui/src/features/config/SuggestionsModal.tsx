import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';

import { contextRefToQuery, type ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import type {
  ActiveWorkContextRef,
  ConfigProfileDocumentDto,
  PlatformTarget,
  UiLocale,
} from '../../types.ts';
import { getConfigMessages } from './configMessages.ts';
import type {
  ConfigSuggestionItem,
  ConfigSuggestionsResponseData,
  ObjectSuggestionChildItem,
  ObjectSuggestionItem,
  ScalarSuggestionItem,
  SuggestionsModalTarget,
} from './configTypes.ts';
import styles from './ConfigWorkspace.module.css';

interface SuggestionsModalProps {
  target: SuggestionsModalTarget | null;
  sourceId: string;
  pluginName: string;
  activeContext: ActiveWorkContextRef;
  platform: PlatformTarget | undefined;
  locale: UiLocale;
  apiClient: ApiClient;
  profileDraftContext?: {
    profileId: string;
    pluginId: string;
    draft: ConfigProfileDocumentDto;
  };
  onClose: () => void;
}

function isScalarSuggestion(item: ConfigSuggestionItem): item is ScalarSuggestionItem {
  return 'value' in item;
}

export function SuggestionsModal({
  target,
  sourceId,
  pluginName,
  activeContext,
  platform,
  locale,
  apiClient,
  profileDraftContext,
  onClose,
}: SuggestionsModalProps): ReactElement | null {
  const m = getConfigMessages(locale);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<ConfigSuggestionsResponseData | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const profileDraftRef = useRef(profileDraftContext);
  profileDraftRef.current = profileDraftContext;

  const fetchSuggestions = useCallback(
    async (spec: SuggestionsModalTarget) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const mySeq = ++seqRef.current;

      setLoading(true);
      setErrorMsg(null);

      try {
        // Strictly omit locale from suggestions requests; logical deps & schema hint remain language-invariant.
        const draftCtx = profileDraftRef.current;
        const receipt = draftCtx
          ? await apiClient.postProfileSuggestions(
              draftCtx.profileId,
              {
                ...contextRefToQuery(activeContext),
                pluginId: draftCtx.pluginId,
                fieldPath: spec.fieldPath,
                ...(Object.keys(spec.deps).length > 0 ? { deps: spec.deps } : {}),
                ...(platform ? { platform } : {}),
                draft: draftCtx.draft,
              },
              controller.signal,
            )
          : await apiClient.postPluginConfigSuggestions(
              sourceId,
              pluginName,
              {
                ...contextRefToQuery(activeContext),
                fieldPath: spec.fieldPath,
                ...(Object.keys(spec.deps).length > 0 ? { deps: spec.deps } : {}),
                ...(platform ? { platform } : {}),
              },
              controller.signal,
            );
        if (controller.signal.aborted || mySeq !== seqRef.current) return;

        const payload = (receipt.result.data ?? {}) as ConfigSuggestionsResponseData;
        setData(payload);
        if (receipt.result.status === 'failed' || receipt.result.status === 'blocked') {
          const firstDiag = receipt.result.diagnostics[0]?.message;
          setErrorMsg(payload.message ?? firstDiag ?? m.suggestUnavailable);
        }
      } catch (err) {
        if (controller.signal.aborted || mySeq !== seqRef.current) return;
        setData(null);
        setErrorMsg(err instanceof Error && err.name === 'AbortError' ? null : m.suggestUnavailable);
      } finally {
        if (!controller.signal.aborted && mySeq === seqRef.current) {
          setLoading(false);
        }
      }
    },
    [activeContext, apiClient, m.suggestUnavailable, platform, pluginName, sourceId],
  );

  // Trigger fetch ONLY when logical target identity changes (NOT on locale change!)
  const depsKey = target ? JSON.stringify(target.deps) : '';
  const fieldPath = target?.fieldPath ?? '';

  useEffect(() => {
    if (!target) {
      abortRef.current?.abort();
      setData(null);
      setErrorMsg(null);
      setLoading(false);
      return;
    }
    void fetchSuggestions(target);
    return () => {
      abortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Boolean(target), fieldPath, depsKey, platform, sourceId, pluginName]);

  if (!target) return null;

  const items = data?.items ?? [];
  const status = data?.status;

  function handleSelectScalar(item: ScalarSuggestionItem): void {
    target?.onApplyScalar?.(item.value);
    onClose();
  }

  function handleSelectObject(
    item: ObjectSuggestionItem,
    child?: ObjectSuggestionChildItem,
  ): void {
    const mergedSet: Record<string, unknown> = {
      ...(item.set ?? {}),
      ...(child?.set ?? {}),
    };
    const mergedUnset = [
      ...(item.unset ?? []),
      ...(child?.unset ?? []),
    ].filter((key) => !Object.hasOwn(mergedSet, key));

    target?.onApplyObjectPatch?.({
      ...(Object.keys(mergedSet).length > 0 ? { set: mergedSet } : {}),
      ...(mergedUnset.length > 0 ? { unset: mergedUnset } : {}),
    });
    onClose();
  }

  return (
    <ModalDialog
      open={Boolean(target)}
      title={target.title}
      closeLabel={m.close}
      onClose={onClose}
      footer={
        <div className={styles.dialogFootRow}>
          <button
            type="button"
            className="btn btn-quiet"
            onClick={() => void fetchSuggestions(target)}
          >
            <Icon name="refresh" size="xs" />
            <span>{m.suggestRefresh}</span>
          </button>
          <button type="button" className="btn btn-soft" onClick={onClose}>
            {m.close}
          </button>
        </div>
      }
    >
      {target.description ? <p className="modal-copy">{target.description}</p> : null}

      {loading ? (
        <p className={styles.suggestStatus}>{m.suggestLoading}</p>
      ) : errorMsg ? (
        <p className={styles.fieldError}>{errorMsg}</p>
      ) : status === 'not-applicable' ? (
        <p className={styles.suggestStatus}>{data?.message ?? m.suggestNotApplicable}</p>
      ) : status === 'no-probe' ? (
        <p className={styles.suggestStatus}>{data?.message ?? m.suggestNoProbe}</p>
      ) : items.length === 0 ? (
        <p className={styles.suggestStatus}>{data?.message ?? m.suggestEmpty}</p>
      ) : (
        <div className={styles.pickList} role="list">
          {items.map((item, idx) => {
            if (isScalarSuggestion(item)) {
              const displayVal = Array.isArray(item.value)
                ? item.value.join(', ')
                : String(item.value);
              return (
                <button
                  key={`${item.title}-${idx}`}
                  type="button"
                  className={styles.pickItem}
                  onClick={() => handleSelectScalar(item)}
                >
                  <span className={styles.pickItemMain}>
                    <span className={styles.pickItemTitleLine}>
                      <span className={styles.pickItemTitle}>{item.title}</span>
                      {item.recommended ? (
                        <span className={styles.originOverridden}>{m.suggestRecommended}</span>
                      ) : null}
                    </span>
                    {item.description ? (
                      <span className={styles.pickItemDesc}>{item.description}</span>
                    ) : displayVal !== item.title ? (
                      <span className={styles.pickItemDesc}>{displayVal}</span>
                    ) : null}
                  </span>
                  <span className={styles.pickActionLabel}>{m.suggestApplyItem}</span>
                </button>
              );
            }

            const hasChildren = Boolean(item.children?.items?.length);
            if (hasChildren && item.children) {
              return (
                <div key={`${item.title}-${idx}`} className={styles.pickGroup} role="listitem">
                  <div className={styles.pickGroupHead}>
                    <div className={styles.pickItemTitleLine}>
                      <span className={styles.pickItemTitle}>{item.title}</span>
                      {item.recommended ? (
                        <span className={styles.originOverridden}>{m.suggestRecommended}</span>
                      ) : null}
                    </div>
                    {item.description ? (
                      <p className={styles.pickItemDesc}>{item.description}</p>
                    ) : null}
                  </div>
                  <div className={styles.pickChildren}>
                    {item.children.items.map((child, cIdx) => (
                      <button
                        key={`${child.title}-${cIdx}`}
                        type="button"
                        className={styles.pickChildBtn}
                        onClick={() => handleSelectObject(item, child)}
                      >
                        <span className={styles.pickItemMain}>
                          <span className={styles.pickItemTitleLine}>
                            <span className={styles.pickChildTitle}>{child.title}</span>
                            {child.recommended ? (
                              <span className={styles.originOverridden}>{m.suggestRecommended}</span>
                            ) : null}
                          </span>
                          {child.description ? (
                            <span className={styles.pickItemDesc}>{child.description}</span>
                          ) : null}
                        </span>
                        <span className={styles.pickActionLabel}>{m.suggestApplyItem}</span>
                      </button>
                    ))}
                  </div>
                </div>
              );
            }

            return (
              <button
                key={`${item.title}-${idx}`}
                type="button"
                className={styles.pickItem}
                onClick={() => handleSelectObject(item)}
              >
                <span className={styles.pickItemMain}>
                  <span className={styles.pickItemTitleLine}>
                    <span className={styles.pickItemTitle}>{item.title}</span>
                    {item.recommended ? (
                      <span className={styles.originOverridden}>{m.suggestRecommended}</span>
                    ) : null}
                  </span>
                  {item.description ? (
                    <span className={styles.pickItemDesc}>{item.description}</span>
                  ) : null}
                </span>
                <span className={styles.pickActionLabel}>{m.suggestApplyItem}</span>
              </button>
            );
          })}
        </div>
      )}
    </ModalDialog>
  );
}
