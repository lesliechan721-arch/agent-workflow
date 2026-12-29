import { normalizeAnchor } from './anchor.mjs';

export function getOptionCandidateIds(opt) {
  return opt.candidateIds ?? (opt.candidateId == null ? [] : [opt.candidateId]);
}

export function serializeChoiceOption(opt) {
  const ids = getOptionCandidateIds(opt);
  const option = { id: opt.id, label: opt.label, candidateId: ids.length === 1 ? ids[0] : null };
  if (ids.length > 1) option.candidateIds = ids.slice();
  if (opt.anchor != null) option.anchor = opt.anchor;
  return option;
}

export function normalizeClientChoices(rawChoices, candidates) {
  if (!Array.isArray(rawChoices) || rawChoices.length === 0) return null;
  const validCandIds = Array.isArray(candidates) && candidates.length >= 2
    ? new Set(candidates.map((c) => c.id))
    : null;
  const out = [];
  const seenDims = new Set();
  for (const dim of rawChoices) {
    if (!dim || typeof dim !== 'object') continue;
    const id = typeof dim.id === 'string' ? dim.id.trim() : '';
    const label = typeof dim.label === 'string' ? dim.label.trim() : '';
    if (!id || !label || seenDims.has(id)) continue;
    const mode = dim.mode === 'multi' ? 'multi' : 'single';
    const rawWhen = typeof dim.whenCandidate === 'string' && dim.whenCandidate.trim() ? dim.whenCandidate.trim() : null;
    const whenCandidate = rawWhen && validCandIds && validCandIds.has(rawWhen) ? rawWhen : null;
    if (rawWhen && !whenCandidate) continue;
    if (!Array.isArray(dim.options)) continue;
    const seenOpts = new Set();
    const options = [];
    for (const opt of dim.options) {
      if (!opt || typeof opt !== 'object') continue;
      const optId = typeof opt.id === 'string' ? opt.id.trim() : '';
      const optLabel = typeof opt.label === 'string' ? opt.label.trim() : '';
      if (!optId || !optLabel || seenOpts.has(optId)) continue;
      if (opt.candidateId != null && opt.candidateIds != null) continue;
      const ids = getOptionCandidateIds(opt);
      if (!Array.isArray(ids) || (opt.candidateIds != null && !ids.length) || ids.length > (validCandIds?.size ?? 0)) continue;
      const candidateIds = ids.map((cid) => typeof cid === 'string' ? cid.trim() : '');
      if (new Set(candidateIds).size !== ids.length || candidateIds.some((cid) => !cid || !validCandIds.has(cid))) continue;
      const anchor = normalizeAnchor(opt.anchor)?.anchor;
      if (opt.anchor != null && !anchor) continue;
      seenOpts.add(optId);
      options.push(serializeChoiceOption({ id: optId, label: optLabel, candidateIds, anchor }));
    }
    if (options.length < 2) continue;
    seenDims.add(id);
    out.push({ id, label, mode, whenCandidate, options });
  }
  return out.length > 0 ? out : null;
}

export function choicesSignature(choices) {
  if (!Array.isArray(choices) || choices.length === 0) return '';
  return choices
    .map((dim) => [
      encodeURIComponent(dim.id),
      dim.mode,
      encodeURIComponent(dim.whenCandidate || ''),
      dim.options.map((opt) => {
        const base = `${encodeURIComponent(opt.id)}:${encodeURIComponent(opt.candidateId || '')}`;
        if (!opt.candidateIds && !opt.anchor) return base;
        return base + ':' + encodeURIComponent(JSON.stringify([opt.candidateIds, opt.anchor]));
      }).join(','),
    ].join('|'))
    .join(';');
}

export function isDimensionVisible(dim, preference) {
  if (!dim || !dim.whenCandidate) return true;
  return Boolean(
    preference
    && preference.status === 'preferred'
    && Array.isArray(preference.candidateIds)
    && preference.candidateIds.includes(dim.whenCandidate),
  );
}

export function getVisibleDimensions(choices, preference) {
  if (!Array.isArray(choices) || choices.length === 0) return [];
  return choices.filter((dim) => isDimensionVisible(dim, preference));
}

function createDict() {
  return Object.create(null);
}

function copyDict(src) {
  const out = createDict();
  if (!src || typeof src !== 'object') return out;
  for (const key of Object.keys(src)) {
    if (Object.hasOwn(src, key)) {
      out[key] = src[key];
    }
  }
  return out;
}

function getDictEntry(dict, key) {
  return dict && typeof dict === 'object' && Object.hasOwn(dict, key) ? dict[key] : undefined;
}

export function toggleDimensionChoice(draftsByDim, dim, kind, optionId) {
  const next = copyDict(draftsByDim);
  const cur = getDictEntry(next, dim.id) || { status: 'unanswered', optionIds: [] };

  if (kind === 'deferred' || kind === 'none_fit') {
    if (cur.status === kind) {
      delete next[dim.id];
    } else {
      next[dim.id] = { status: kind, optionIds: [] };
    }
    return next;
  }

  if (kind === 'preferred' && optionId && dim.options.some((o) => o.id === optionId)) {
    const prevIds = cur.status === 'preferred' && Array.isArray(cur.optionIds) ? cur.optionIds.slice() : [];
    if (dim.mode === 'single') {
      if (prevIds.includes(optionId)) {
        delete next[dim.id];
      } else {
        next[dim.id] = { status: 'preferred', optionIds: [optionId] };
      }
    } else {
      const updated = prevIds.includes(optionId)
        ? prevIds.filter((x) => x !== optionId)
        : [...prevIds, optionId];
      if (updated.length === 0) delete next[dim.id];
      else next[dim.id] = { status: 'preferred', optionIds: updated };
    }
  }
  return next;
}

export function sanitizeChoiceDrafts(rawDrafts, choices) {
  const clean = createDict();
  if (!rawDrafts || typeof rawDrafts !== 'object' || !Array.isArray(choices)) return clean;
  const dimById = new Map(choices.map((dim) => [dim.id, dim]));
  for (const dimId of Object.keys(rawDrafts)) {
    if (!Object.hasOwn(rawDrafts, dimId)) continue;
    const entry = rawDrafts[dimId];
    const dim = dimById.get(dimId);
    if (!dim || !entry || typeof entry !== 'object') continue;
    if (entry.status === 'deferred' || entry.status === 'none_fit') {
      clean[dimId] = { status: entry.status, optionIds: [] };
    } else if (entry.status === 'preferred' && Array.isArray(entry.optionIds)) {
      const validOpts = new Set(dim.options.map((o) => o.id));
      const deduped = Array.from(new Set(entry.optionIds.filter((id) => typeof id === 'string' && validOpts.has(id))));
      const bounded = dim.mode === 'single' ? deduped.slice(0, 1) : deduped;
      if (bounded.length > 0) {
        clean[dimId] = { status: 'preferred', optionIds: bounded };
      }
    }
  }
  return clean;
}

export function buildChoiceAnswersPayload(choices, draftsByDim, preference) {
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const visible = getVisibleDimensions(choices, preference);
  return visible.map((dim) => {
    const draft = getDictEntry(draftsByDim, dim.id);
    if (!draft || !draft.status || draft.status === 'unanswered') {
      return { dimensionId: dim.id, status: 'unanswered' };
    }
    if (draft.status === 'deferred' || draft.status === 'none_fit') {
      return { dimensionId: dim.id, status: draft.status };
    }
    if (draft.status === 'preferred' && Array.isArray(draft.optionIds) && draft.optionIds.length > 0) {
      const validOpts = new Set(dim.options.map((o) => o.id));
      const validSelected = Array.from(new Set(draft.optionIds.filter((id) => validOpts.has(id))));
      const normalized = dim.mode === 'single' ? validSelected.slice(0, 1) : validSelected;
      if (normalized.length > 0) {
        return { dimensionId: dim.id, status: 'preferred', mode: dim.mode, optionIds: normalized };
      }
    }
    return { dimensionId: dim.id, status: 'unanswered' };
  });
}

export function countAnsweredVisibleDimensions(choices, draftsByDim, preference) {
  const answers = buildChoiceAnswersPayload(choices, draftsByDim, preference);
  if (!answers) return { answered: 0, total: 0 };
  const answered = answers.filter((a) => a.status !== 'unanswered').length;
  return { answered, total: answers.length };
}

export function hasAnyChoiceDraft(draftsByDim) {
  if (!draftsByDim || typeof draftsByDim !== 'object') return false;
  return Object.keys(draftsByDim).some((key) => {
    if (!Object.hasOwn(draftsByDim, key)) return false;
    const entry = draftsByDim[key];
    return Boolean(entry && entry.status && entry.status !== 'unanswered');
  });
}
