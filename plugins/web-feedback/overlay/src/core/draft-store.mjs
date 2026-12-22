import { choicesSignature, hasAnyChoiceDraft, sanitizeChoiceDrafts } from './choices.mjs';
import { sanitizePagePath } from './utils.mjs';

export function buildDraftStorageKey({ mode, source, revision, candidates, choices, pathname }) {
  const isCompareHost = mode === 'compare-host';
  const candidateSig = Array.isArray(candidates)
    ? candidates.map((c) => `${encodeURIComponent(c.id)}=${encodeURIComponent(c.label)}`).join('&')
    : '';
  const hostPathKey = sanitizePagePath({
    pathname: pathname || '/',
    hash: '',
  });
  const revisionValue = revision !== undefined ? revision : null;
  const revisionKey = encodeURIComponent(revisionValue === null ? '' : String(revisionValue));
  const choiceSig = choicesSignature(choices);
  const choiceSuffix = choiceSig ? `::choices=${choiceSig}` : '';
  return isCompareHost
    ? `wf_draft_v1::${mode}::${source}::${hostPathKey}::${revisionKey}::${candidateSig}${choiceSuffix}`
    : `wf_draft_v1::${mode}::${source}::${revisionKey}${choiceSuffix}`;
}

export function annotationFingerprint(ann) {
  return JSON.stringify({
    id: ann.id,
    createdAt: ann.createdAt,
    pagePath: ann.pagePath,
    candidateId: ann.candidateId || null,
    viewport: ann.viewport || null,
    target: ann.target,
    comment: ann.comment,
    styleTweaks: ann.styleTweaks || null,
    textOverride: ann.textOverride || null,
    attachments: (ann.attachments || []).map((att) => ({
      clientId: att.clientId,
      filename: att.filename,
      mime: att.mime,
      missing: Boolean(att.missing),
      dataBase64: att.dataBase64 || null,
    })),
  });
}

export function saveDraftToSession(storageKey, state, storage = (typeof sessionStorage !== 'undefined' ? sessionStorage : null)) {
  try {
    if (!storage) return;
    if (
      state.annotations.length === 0
      && !state.summaryNote.trim()
      && state.prefStatus === 'unanswered'
      && !hasAnyChoiceDraft(state.choiceDraftsByDim)
    ) {
      storage.removeItem(storageKey);
      return;
    }
    const draft = {
      revision: state.revision,
      idempotencyKey: state.idempotencyKey,
      batchExportedOrLocked: Boolean(state.batchExportedOrLocked),
      prefStatus: state.prefStatus,
      prefCandidateIds: state.prefCandidateIds,
      choiceDraftsByDim: state.choiceDraftsByDim || {},
      summaryNote: state.summaryNote,
      annotations: state.annotations.map((a) => ({
        id: a.id,
        createdAt: a.createdAt,
        pagePath: a.pagePath,
        candidateId: a.candidateId,
        viewport: a.viewport,
        target: a.target,
        comment: a.comment,
        ...(Array.isArray(a.styleTweaks) && a.styleTweaks.length > 0 ? { styleTweaks: a.styleTweaks } : {}),
        ...(a.textOverride ? { textOverride: a.textOverride } : {}),
        attachments: (a.attachments || []).map((att) => ({
          clientId: att.clientId,
          filename: att.filename,
          mime: att.mime,
          bytes: att.bytes || 0,
          missing: true,
        })),
      })),
    };
    storage.setItem(storageKey, JSON.stringify(draft));
  } catch {
    // Ignore SecurityError / QuotaExceededError on file:// or strict sandboxes
  }
}

export function restoreDraftFromSession(
  storageKey,
  state,
  { candidates, choices, storage = (typeof sessionStorage !== 'undefined' ? sessionStorage : null) } = {},
) {
  try {
    if (!storage) return false;
    const raw = storage.getItem(storageKey);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return false;
    if ((parsed.revision ?? null) !== (state.revision ?? null)) return false;
    const validCandIds = Array.isArray(candidates) && candidates.length >= 2
      ? new Set(candidates.map((c) => c.id))
      : null;
    if (typeof parsed.idempotencyKey === 'string' && parsed.idempotencyKey) {
      state.idempotencyKey = parsed.idempotencyKey;
    }
    state.batchExportedOrLocked = Boolean(parsed.batchExportedOrLocked);
    if (typeof parsed.summaryNote === 'string') state.summaryNote = parsed.summaryNote;
    if (validCandIds) {
      const allowedStatuses = new Set(['unanswered', 'preferred', 'deferred', 'none_fit']);
      const nextStatus = allowedStatuses.has(parsed.prefStatus) ? parsed.prefStatus : 'unanswered';
      const filteredPrefIds = Array.isArray(parsed.prefCandidateIds)
        ? Array.from(new Set(parsed.prefCandidateIds.filter((id) => typeof id === 'string' && validCandIds.has(id))))
        : [];
      if (nextStatus === 'preferred') {
        const normalizedIds = state.selectionMode === 'single' ? filteredPrefIds.slice(0, 1) : filteredPrefIds;
        if (normalizedIds.length > 0) {
          state.prefStatus = 'preferred';
          state.prefCandidateIds = normalizedIds;
        } else {
          state.prefStatus = 'unanswered';
          state.prefCandidateIds = [];
        }
      } else {
        state.prefStatus = nextStatus;
        state.prefCandidateIds = [];
      }
    } else {
      state.prefStatus = 'unanswered';
      state.prefCandidateIds = [];
    }
    state.choiceDraftsByDim = sanitizeChoiceDrafts(parsed.choiceDraftsByDim, choices);
    if (Array.isArray(parsed.annotations)) {
      state.annotations = parsed.annotations
        .filter((a) => {
          if (!a || typeof a !== 'object') return false;
          if (validCandIds) return typeof a.candidateId === 'string' && validCandIds.has(a.candidateId);
          return true;
        })
        .map((a) => ({
          ...a,
          candidateId: validCandIds ? a.candidateId : null,
          attachments: Array.isArray(a.attachments)
            ? a.attachments.map((att) => ({ ...att, missing: true }))
            : [],
        }));
    }
    return true;
  } catch {
    return false;
  }
}

export function clearDraftStorage(storageKey, storage = (typeof sessionStorage !== 'undefined' ? sessionStorage : null)) {
  try {
    if (storage) storage.removeItem(storageKey);
  } catch {
    // Ignore
  }
}
