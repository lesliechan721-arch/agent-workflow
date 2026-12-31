import { computeAnchorAvoidance, createAnchorHighlighter, locateAnchorInDocument, releaseAnchorSpace } from '../core/anchor.mjs';
import {
  buildChoiceAnswersPayload,
  buildQuickChoiceSteps,
  computeQuickChoicesAvoidancePos,
  countQuickChoiceProgress,
  countAnsweredVisibleDimensions,
  hasAnyChoiceDraft,
  normalizeClientChoices,
  resolveQuickChoiceStepKey,
  serializeChoiceOption,
  shouldRenderQuickChoicesSurface,
  toggleDimensionChoice,
} from '../core/choices.mjs';
import { COMPARE_CHANNEL, MAX_BATCH_IMAGES, MAX_IMAGE_BYTES, MAX_PAYLOAD_BYTES, VERSION } from '../core/constants.mjs';
import { createShadowMount, isEventInEditable, isImeEvent } from '../core/dom.mjs';
import {
  annotationFingerprint,
  buildDraftStorageKey,
  clearDraftStorage,
  restoreDraftFromSession,
  saveDraftToSession,
} from '../core/draft-store.mjs';
import { buildOfflineMarkdown } from '../core/markdown.mjs';
import { describeTargetShort } from '../core/snapshot.mjs';
import {
  createStylePreviewManager,
  findSingleEditableTextNode,
  resolveReplayTargetElement,
  validateStyleValue,
} from '../core/style-tweak.mjs';
import {
  decodedBase64Bytes,
  formatBytes,
  formatCandidateDisplay,
  formatCandidateShort,
  formatRemaining,
  generateUuid,
  parsePairCode,
  sanitizePagePath,
  utf8ByteLength,
} from '../core/utils.mjs';
import { getUseConstructableStyles, h, svgIcon } from '../styles/overlay.css.mjs';
import { createComposerController } from '../ui/composer.mjs';
import { renderDock } from '../ui/dock.mjs';
import { createMoveCardController } from '../ui/move-card.mjs';
import { applyQuickChoicesPos, renderQuickChoices } from '../ui/quick-choices.mjs';
import { renderQuickList } from '../ui/quick-list.mjs';
import { renderModal, updateModalFooter } from '../ui/summary-modal.mjs';
import { createCaptureEngine } from './capture.mjs';
import {
  createAgentBrowserPullTransport,
  createDirectReceiverHttpTransport,
  createExtensionBridgeTransport,
  createOfflineExportTransport,
} from './transport.mjs';

export function bootHostOverlay(config, rawAutoPair) {
  const { host, shadow, stage, topLayer } = createShadowMount();

  const isCompareHost = config.mode === 'compare-host';
  const candidates = isCompareHost && Array.isArray(config.candidates) && config.candidates.length >= 2
    ? config.candidates.map((c) => ({ id: String(c.id), label: String(c.label || c.id) }))
    : null;
  const isMulti = Boolean(candidates);
  const choices = normalizeClientChoices(config.choices, candidates);
  const hasQuickChoices = isMulti || Boolean(choices);
  const selectionMode = config.selectionMode === 'multi' ? 'multi' : 'single';
  const nonce = config.nonce ? String(config.nonce) : '';
  const source = config.source || 'agent-browser';
  const draftStorageKey = buildDraftStorageKey({
    mode: config.mode,
    source,
    revision: config.revision !== undefined ? config.revision : null,
    candidates,
    choices,
    pathname: (typeof window !== 'undefined' && window.location && window.location.pathname) ? window.location.pathname : '/',
  });

  let initialInlinePairing = null;
  if (
    rawAutoPair
    && source !== 'chrome-extension'
    && source !== 'agent-browser'
    && typeof rawAutoPair.endpoint === 'string'
    && typeof rawAutoPair.token === 'string'
  ) {
    const parsedAuto = parsePairCode(`${rawAutoPair.endpoint}#${rawAutoPair.token}`);
    if (parsedAuto.ok) {
      initialInlinePairing = Object.assign({ autoPaired: true }, parsedAuto);
    }
  }

  const state = {
    mode: config.mode,
    source,
    title: config.title !== undefined ? config.title : (document.title || null),
    revision: config.revision !== undefined ? config.revision : null,
    candidates,
    selectionMode,
    activeCandidateId: isMulti ? candidates[0].id : null,
    visible: true,
    tool: 'browse',
    listOpen: false,
    quickChoicesOpen: false,
    quickChoicesPos: null,
    quickChoicesStepKey: null,
    quickChoicesOverview: false,
    framesWithEditor: new Set(),
    summaryOpen: false,
    summaryCollapsedForCompare: false,
    compareOriginalMode: false,
    dirtyGuardOpen: false,
    showMdPreview: false,
    offlineExportOpen: false,
    pairPanelOpen: false,
    dockPos: null,
    idempotencyKey: generateUuid(),
    batchExportedOrLocked: false,
    annotations: [],
    prefStatus: 'unanswered',
    prefCandidateIds: [],
    choiceDraftsByDim: Object.create(null),
    summaryNote: '',
    lockedForPull: false,
    lockedPayload: null,
    submitting: false,
    deliveryBanner: null,
    inlinePairing: initialInlinePairing,
    pairInputValue: '',
    pairError: null,
    dirtyFrames: new Set(),
    hostComposerDirty: false,
    hostMoveCardDirty: false,
    receiver: {
      checked: false,
      paired: Boolean(initialInlinePairing),
      connected: Boolean(initialInlinePairing),
      expiresAt: initialInlinePairing && rawAutoPair && rawAutoPair.expiresAt ? String(rawAutoPair.expiresAt) : null,
      batchCount: null,
      outLabel: initialInlinePairing && rawAutoPair && rawAutoPair.outLabel ? String(rawAutoPair.outLabel) : null,
      error: null,
    },
  };

  function markDraftMutated() {
    const shouldRotateKey = state.lockedForPull || state.batchExportedOrLocked;
    state.lockedForPull = false;
    state.lockedPayload = null;
    state.deliveryBanner = null;
    if (shouldRotateKey) {
      state.idempotencyKey = generateUuid();
      state.batchExportedOrLocked = false;
    }
  }

  const bannerEl = h('div', { className: 'wf-mode-banner', hidden: true });
  const dragShieldEl = h('div', { className: 'wf-drag-shield', hidden: true });
  const dockRoot = h('div');
  const choicesRoot = h('div');
  const listRoot = h('div');
  const modalRoot = h('div');
  const dirtyGuardRoot = h('div');
  const toastEl = h('div', { className: 'wf-toast', hidden: true, role: 'status', 'aria-live': 'polite' });
  let activeDockDragCleanup = null;
  let activeQuickChoicesDragCleanup = null;

  let toastTimer = 0;
  function clearToast() {
    clearTimeout(toastTimer);
    toastTimer = 0;
    toastEl.hidden = true;
  }
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.toggle('is-below-banner', !bannerEl.hidden);
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2800);
  }

  function hasAnyStyleOrTextPreview() {
    if (stylePreviewMgr && stylePreviewMgr.hasAnyActivePreview()) return true;
    return state.annotations.some((a) => (Array.isArray(a.styleTweaks) && a.styleTweaks.length > 0) || Boolean(a.textOverride));
  }

  function buildPreferencePayload() {
    if (!isMulti) return null;
    if (state.prefStatus === 'preferred' && state.prefCandidateIds.length > 0) {
      return {
        status: 'preferred',
        mode: state.selectionMode,
        candidateIds: state.prefCandidateIds.slice(),
      };
    }
    if (state.prefStatus === 'deferred') return { status: 'deferred' };
    if (state.prefStatus === 'none_fit') return { status: 'none_fit' };
    return { status: 'unanswered' };
  }

  function hasMissingAttachments() {
    return state.annotations.some((a) => (a.attachments || []).some((att) => att.missing));
  }

  function totalAttachmentCount() {
    return state.annotations.reduce((sum, a) => sum + (a.attachments || []).filter((att) => !att.missing && att.dataBase64).length, 0);
  }

  function serializeAnnotationForPayload(ann) {
    const out = {
      id: ann.id,
      createdAt: ann.createdAt,
      pagePath: ann.pagePath,
      candidateId: isMulti ? (ann.candidateId || state.activeCandidateId) : null,
      viewport: {
        w: ann.viewport && Number.isFinite(ann.viewport.w) ? ann.viewport.w : window.innerWidth,
        h: ann.viewport && Number.isFinite(ann.viewport.h) ? ann.viewport.h : window.innerHeight,
      },
      target: ann.target,
      comment: ann.comment,
      attachments: (ann.attachments || [])
        .filter((att) => !att.missing && att.dataBase64)
        .map((att) => ({
          clientId: att.clientId,
          filename: att.filename,
          mime: att.mime,
          dataBase64: att.dataBase64,
        })),
    };
    if (Array.isArray(ann.styleTweaks) && ann.styleTweaks.length > 0) {
      out.styleTweaks = ann.styleTweaks.map((t) => ({
        property: t.property,
        original: t.original,
        value: t.value,
      }));
    }
    if (ann.textOverride) {
      out.textOverride = {
        original: ann.textOverride.original,
        value: ann.textOverride.value,
      };
    }
    return out;
  }

  function buildRawPayload() {
    const preference = isMulti ? buildPreferencePayload() : null;
    return {
      schemaVersion: 2,
      idempotencyKey: state.idempotencyKey,
      source: state.source,
      title: state.title,
      revision: state.revision,
      candidates: isMulti ? candidates.map((c) => ({ id: c.id, label: c.label })) : null,
      preference,
      choices: choices ? choices.map((dim) => ({
        id: dim.id,
        label: dim.label,
        mode: dim.mode,
        whenCandidate: dim.whenCandidate,
        options: dim.options.map(serializeChoiceOption),
      })) : null,
      choiceAnswers: buildChoiceAnswersPayload(choices, state.choiceDraftsByDim, preference),
      annotations: state.annotations.map(serializeAnnotationForPayload),
      summaryNote: state.summaryNote && state.summaryNote.trim() ? state.summaryNote.trim() : null,
      verdictSemantics: 'feedback-only',
    };
  }

  function getExistingBatchImageStats(excludeEditId) {
    let imageCount = 0;
    let estimatedBytes = 1024;
    for (const ann of state.annotations) {
      if (excludeEditId && ann.id === excludeEditId) continue;
      estimatedBytes += utf8ByteLength(ann.comment || '') + 400;
      for (const att of (ann.attachments || [])) {
        if (att.missing || !att.dataBase64) continue;
        imageCount += 1;
        estimatedBytes += att.dataBase64.length + 160;
      }
    }
    return { imageCount, estimatedBytes };
  }

  function validateBatchBeforeDelivery(payload) {
    if (hasMissingAttachments()) {
      return '部分批注包含刷新后丢失的图片占位，请先在对应条目中重新粘贴或移除缺失图片。';
    }
    let imgCount = 0;
    for (const ann of payload.annotations) {
      for (const att of ann.attachments) {
        imgCount += 1;
        const decodedBytes = decodedBase64Bytes(att.dataBase64);
        if (decodedBytes > MAX_IMAGE_BYTES) {
          return `图片「${att.filename}」超过单图 10 MiB 上限。`;
        }
      }
    }
    if (imgCount > MAX_BATCH_IMAGES) {
      return `单批图片数量 (${imgCount}) 超过 ${MAX_BATCH_IMAGES} 张上限。`;
    }
    const totalBytes = utf8ByteLength(JSON.stringify(payload));
    if (totalBytes > MAX_PAYLOAD_BYTES) {
      return `预估请求体 (${formatBytes(totalBytes)}) 超过 32 MiB 上限，请减少图片后重试。`;
    }
    return null;
  }

  function saveDraft() {
    saveDraftToSession(draftStorageKey, state);
  }

  const extTransport = createExtensionBridgeTransport();
  const directTransport = createDirectReceiverHttpTransport(() => state.inlinePairing);
  const pullTransport = createAgentBrowserPullTransport((payload) => {
    state.lockedForPull = true;
    state.lockedPayload = payload;
    state.batchExportedOrLocked = true;
    saveDraft();
  });
  const offlineTransport = createOfflineExportTransport();

  function getActiveTransport() {
    if (state.source === 'chrome-extension') return extTransport;
    if (state.source === 'agent-browser') return pullTransport;
    if (state.inlinePairing) return directTransport;
    return offlineTransport;
  }

  function getOfflineMarkdown() {
    const payload = state.lockedForPull && state.lockedPayload ? state.lockedPayload : buildRawPayload();
    return buildOfflineMarkdown(payload);
  }

  async function copyOfflineMarkdown() {
    const md = getOfflineMarkdown();
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(md);
      } else {
        const ta = h('textarea', { value: md, style: { position: 'fixed', opacity: '0', left: '-9999px' } });
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      state.deliveryBanner = { kind: 'ok', text: '已复制离线 Markdown（图片已按文件名占位，不含 base64）。' };
      showToast('已复制 Markdown');
    } catch {
      state.deliveryBanner = { kind: 'warn', text: '剪贴板权限受限，已在下方展开 Markdown 纯文本预览供手动复制。' };
    }
    state.showMdPreview = true;
    state.offlineExportOpen = false;
    renderAll();
  }

  function downloadJson() {
    const payload = state.lockedForPull && state.lockedPayload ? state.lockedPayload : buildRawPayload();
    const err = validateBatchBeforeDelivery(payload);
    if (err) {
      state.deliveryBanner = { kind: 'error', text: err };
      renderAll();
      return;
    }
    const json = JSON.stringify(payload, null, 2);
    state.batchExportedOrLocked = true;
    saveDraft();
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `web-feedback-${ts}.json`;
    const a = h('a', { href: url, download: filename });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    state.deliveryBanner = { kind: 'ok', text: `已下载 ${filename}，可通过 ingest --file 落盘保存图片与批次。` };
    renderAll();
    showToast('已触发 JSON 下载');
  }

  const frameSourceMap = typeof WeakMap === 'function' ? new WeakMap() : null;

  function getCandidateFrames() {
    return Array.from(document.querySelectorAll('iframe.wf-candidate-frame'));
  }

  function refreshFrameSourceMap() {
    if (!isCompareHost || !candidates || !frameSourceMap) return;
    const validIds = new Set(candidates.map((c) => c.id));
    for (const frame of getCandidateFrames()) {
      const cid = frame.getAttribute('data-candidate-id');
      if (cid && validIds.has(cid) && frame.contentWindow) {
        frameSourceMap.set(frame.contentWindow, cid);
      }
    }
  }

  function resolveSenderCandidateId(sourceWin) {
    if (!isCompareHost || !candidates || !sourceWin) return null;
    let cid = frameSourceMap ? frameSourceMap.get(sourceWin) : null;
    if (!cid) {
      refreshFrameSourceMap();
      cid = frameSourceMap ? frameSourceMap.get(sourceWin) : null;
    }
    if (!cid) {
      const matched = getCandidateFrames().find((f) => f.contentWindow === sourceWin);
      cid = matched ? matched.getAttribute('data-candidate-id') : null;
    }
    if (!cid || !candidates.some((c) => c.id === cid)) return null;
    return cid;
  }

  function resolveComparePagePath(rawPath) {
    const hostBasePath = sanitizePagePath({ pathname: window.location.pathname || '/', hash: '' });
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      return sanitizePagePath(window.location);
    }
    const trimmed = rawPath.trim();
    const srcdocMatch = /^(?:about:)?\/?srcdoc(?:#([\s\S]*))?$/i.exec(trimmed);
    if (srcdocMatch) {
      const frameHash = srcdocMatch[1] !== undefined ? `#${srcdocMatch[1]}` : '';
      return sanitizePagePath({ pathname: hostBasePath, hash: frameHash });
    }
    if (trimmed.startsWith('#')) {
      return sanitizePagePath({ pathname: hostBasePath, hash: trimmed });
    }
    return sanitizePagePath(trimmed);
  }

  function postToFrame(candId, type, extra) {
    const frame = getCandidateFrames().find((f) => f.getAttribute('data-candidate-id') === candId);
    if (!frame || !frame.contentWindow) return;
    try {
      frame.contentWindow.postMessage(Object.assign({
        channel: COMPARE_CHANNEL,
        nonce,
        type,
      }, extra || {}), '*');
    } catch {
      // Ignore
    }
  }

  function postToAllFrames(type, extra) {
    for (const frame of getCandidateFrames()) {
      if (!frame.contentWindow) continue;
      try {
        frame.contentWindow.postMessage(Object.assign({
          channel: COMPARE_CHANNEL,
          nonce,
          type,
        }, extra || {}), '*');
      } catch {
        // Ignore
      }
    }
  }

  function syncAnnotationsToFrames() {
    if (!isCompareHost || !candidates) return;
    for (const cand of candidates) {
      const mapped = [];
      state.annotations.forEach((ann, idx) => {
        if (ann.candidateId === cand.id) {
          mapped.push({
            id: ann.id,
            index: idx + 1,
            target: ann.target,
            comment: ann.comment,
            ...(Array.isArray(ann.styleTweaks) && ann.styleTweaks.length > 0 ? { styleTweaks: ann.styleTweaks } : {}),
            ...(ann.textOverride ? { textOverride: ann.textOverride } : {}),
            attachmentsCount: (ann.attachments || []).filter((a) => !a.missing).length,
            attachments: ann.attachments || [],
          });
        }
      });
      postToFrame(cand.id, 'wf:sync-annotations', {
        annotations: mapped,
        batchStats: getExistingBatchImageStats(null),
      });
    }
  }

  function applyCandidateFrameVisibility() {
    if (!isCompareHost) return;
    for (const frame of getCandidateFrames()) {
      const cid = frame.getAttribute('data-candidate-id');
      const active = cid === state.activeCandidateId;
      frame.style.visibility = active ? 'visible' : 'hidden';
      frame.style.pointerEvents = active ? 'auto' : 'none';
      frame.style.zIndex = active ? '1' : '0';
    }
  }

  function switchCandidate(candId, { restoreFocus = false } = {}) {
    if (!isMulti || !candidates.some((c) => c.id === candId) || state.activeCandidateId === candId) return;
    const prevCandId = state.activeCandidateId;
    cancelAnchor();
    // Cancel in-progress move-pick-dest so source element is never carried across candidates.
    if (state.tool === 'move-pick-dest') {
      state.tool = 'browse';
    }
    state.activeCandidateId = candId;
    applyCandidateFrameVisibility();
    postToFrame(prevCandId, 'wf:set-frame-active', { active: false });
    postToFrame(prevCandId, 'wf:set-tool', { tool: 'browse' });
    postToFrame(candId, 'wf:set-frame-active', { active: true });
    postToFrame(candId, 'wf:set-tool', { tool: state.tool === 'page' ? 'browse' : state.tool });
    syncAnnotationsToFrames();
    renderAll({ restoreSwitcherFocus: restoreFocus });
  }

  function cycleCandidate(delta, opts) {
    if (!isMulti || !candidates) return;
    const idx = candidates.findIndex((c) => c.id === state.activeCandidateId);
    const next = (idx + delta + candidates.length) % candidates.length;
    switchCandidate(candidates[next].id, opts);
  }

  let capture = null;
  const stylePreviewMgr = isCompareHost
    ? null
    : createStylePreviewManager({
        overlayHost: host,
        onHiddenChange: () => {
          if (capture) capture.scheduleRenderPins();
        },
        onCompareOriginalChange: (enabled) => {
          state.compareOriginalMode = Boolean(enabled);
          renderAll();
        },
      });

  function resolveStandalonePreviewElement(ann) {
    if (isCompareHost || !ann) return null;
    const currentPagePath = sanitizePagePath(window.location);
    if (ann.pagePath !== currentPagePath) return null;
    if (capture) {
      const live = capture.getRegisteredLiveElement(ann.id);
      if (live && live.isConnected) return live;
    }
    const el = resolveReplayTargetElement(ann, currentPagePath, document, host);
    if (el && capture) capture.registerLiveElement(ann.id, el);
    return el;
  }

  function syncStandalonePreviews() {
    if (!stylePreviewMgr) return;
    const currentPagePath = sanitizePagePath(window.location);
    const currentPageAnns = state.annotations.filter((ann) => ann.pagePath === currentPagePath);
    stylePreviewMgr.syncSavedAnnotations(currentPageAnns, resolveStandalonePreviewElement);
  }

  const moveCardCtrl = isCompareHost
    ? null
    : createMoveCardController({
        shadow: stage,
        dragShieldEl,
        onOpen: clearToast,
        onDirtyChange: (dirty) => {
          state.hostMoveCardDirty = Boolean(dirty);
          syncQuickVisibility();
          syncTopLayer();
        },
        onVisualChange: () => {
          if (capture) capture.scheduleRenderPins();
        },
        onSave: (data) => {
          markDraftMutated();
          const found = data.editId ? state.annotations.find((a) => a.id === data.editId) : null;
          if (found) {
            found.target = data.target;
            found.comment = data.comment;
            found.attachments = data.attachments || [];
            delete found.styleTweaks;
            delete found.textOverride;
            if (capture) capture.registerMoveElements(found.id, data.sourceEl, data.destEl);
            showToast('已更新移动意图');
          } else {
            const id = `ann-${generateUuid().slice(0, 8)}`;
            if (capture) capture.registerMoveElements(id, data.sourceEl, data.destEl);
            state.annotations.push({
              id,
              createdAt: new Date().toISOString(),
              pagePath: sanitizePagePath(window.location),
              candidateId: null,
              viewport: { w: window.innerWidth, h: window.innerHeight },
              target: data.target,
              comment: data.comment,
              attachments: data.attachments || [],
            });
            showToast('已保存移动意图');
          }
          saveDraft();
          renderAll();
        },
        onDelete: (delId) => {
          deleteAnnotation(delId);
        },
      });

  const composerCtrl = createComposerController({
    shadow: stage,
    dragShieldEl,
    stylePreviewMgr,
    onOpen: clearToast,
    onShowHover: (el) => { if (capture) capture.showHoverForElement(el); },
    onHideHover: () => { if (capture) capture.hideHoverBox(); },
    onDirtyChange: (dirty) => {
      state.hostComposerDirty = Boolean(dirty);
      syncQuickVisibility();
      syncTopLayer();
    },
    onStartMove: isCompareHost
      ? null
      : ({ sourceEl, sourceSnapshot, comment, attachments }) => {
          if (moveCardCtrl) moveCardCtrl.close();
          if (capture) capture.setPendingMoveSource({ el: sourceEl, snapshot: sourceSnapshot, comment, attachments });
          state.tool = 'move-pick-dest';
          if (capture) capture.syncMaskVisibility();
          renderAll();
        },
    getExistingBatchImageStats,
    onToast: showToast,
    onSave: (data) => {
      markDraftMutated();
      const found = data.editId ? state.annotations.find((a) => a.id === data.editId) : null;
      if (found) {
        found.target = data.target;
        found.comment = data.comment;
        found.attachments = data.attachments;
        if (data.styleTweaks && data.styleTweaks.length > 0) found.styleTweaks = data.styleTweaks;
        else delete found.styleTweaks;
        if (data.textOverride) found.textOverride = data.textOverride;
        else delete found.textOverride;
        if (data.targetEl && capture) capture.registerLiveElement(found.id, data.targetEl);
        if (stylePreviewMgr) {
          stylePreviewMgr.commitSavedPreview({
            id: found.id,
            el: data.targetEl,
            styleTweaks: data.styleTweaks || [],
            textOverride: data.textOverride || null,
            textNode: data.textNode,
            ghostRect: data.ghostRect,
            label: describeTargetShort(data.target),
          });
        }
        showToast('已更新批注');
      } else {
        const id = `ann-${generateUuid().slice(0, 8)}`;
        if (data.targetEl && capture) capture.registerLiveElement(id, data.targetEl);
        if (stylePreviewMgr) {
          stylePreviewMgr.commitSavedPreview({
            id,
            el: data.targetEl,
            styleTweaks: data.styleTweaks || [],
            textOverride: data.textOverride || null,
            textNode: data.textNode,
            ghostRect: data.ghostRect,
            label: describeTargetShort(data.target),
          });
        }
        const entry = {
          id,
          createdAt: new Date().toISOString(),
          pagePath: sanitizePagePath(window.location),
          candidateId: isMulti ? (data.candidateId || state.activeCandidateId) : null,
          viewport: { w: window.innerWidth, h: window.innerHeight },
          target: data.target,
          comment: data.comment,
          attachments: data.attachments,
        };
        if (data.styleTweaks && data.styleTweaks.length > 0) entry.styleTweaks = data.styleTweaks;
        if (data.textOverride) entry.textOverride = data.textOverride;
        state.annotations.push(entry);
        showToast(data.editId ? '原批注已提交，已作为新批注保存' : '已保存批注');
      }
      saveDraft();
      if (isCompareHost) syncAnnotationsToFrames();
      renderAll();
    },
    onDelete: (delId) => {
      deleteAnnotation(delId);
    },
  });

  function openStandaloneEdit(ann, anchorPoint, { autoFocus = true } = {}) {
    const samePage = ann && ann.pagePath === sanitizePagePath(window.location);
    if (ann.target && ann.target.kind === 'move' && moveCardCtrl) {
      composerCtrl.close();
      const srcEl = (samePage && capture) ? capture.resolveAnchorElement(ann) : null;
      const dstEl = (samePage && capture) ? capture.resolveMoveDestElement(ann) : null;
      moveCardCtrl.open({
        editId: ann.id,
        candidateId: ann.candidateId,
        sourceSnapshot: ann.target.source,
        sourceEl: srcEl,
        destSnapshot: ann.target.destination,
        destEl: dstEl,
        relation: ann.target.relation,
        comment: ann.comment || '',
        attachments: ann.attachments || [],
        anchorPoint,
        autoFocus,
      });
      return;
    }
    if (moveCardCtrl) moveCardCtrl.close();
    const el = samePage
      ? ((ann.target && ann.target.kind === 'element' && ann.target.precision === 'element')
          ? resolveStandalonePreviewElement(ann)
          : (capture ? capture.resolveAnchorElement(ann) : null))
      : null;
    composerCtrl.open({
      editId: ann.id,
      candidateId: ann.candidateId,
      target: ann.target,
      targetEl: el,
      elStack: el ? [el] : [],
      anchorPoint,
      autoFocus,
      comment: ann.comment,
      attachments: ann.attachments || [],
      styleTweaks: ann.styleTweaks || [],
      textOverride: ann.textOverride || null,
    });
  }

  function hasHostDirtyEditor() {
    return composerCtrl.isDirty() || Boolean(moveCardCtrl && moveCardCtrl.isDirty());
  }

  function focusHostEditor() {
    if (moveCardCtrl && moveCardCtrl.getCard()) moveCardCtrl.focusInput();
    else if (composerCtrl.getComposer()) composerCtrl.focusInput();
  }

  if (!isCompareHost) {
    capture = createCaptureEngine({
      host,
      stage,
      topLayer,
      getTool: () => state.tool,
      setTool: (t) => setTool(t),
      isBrowseCaptureEnabled: () => state.visible && !state.summaryOpen && !state.dirtyGuardOpen,
      getAnnotationsForPins: () => {
        const curPathname = sanitizePagePath({ pathname: window.location.pathname || '/', hash: '' });
        return state.annotations
          .map((ann, idx) => ({ ann, index: idx + 1 }))
          .filter(({ ann }) => (ann.pagePath || '/').split('#')[0] === curPathname);
      },
      getHiddenPlaceholders: () => (stylePreviewMgr ? stylePreviewMgr.getHiddenPlaceholders() : []),
      getActiveMoveCard: () => (moveCardCtrl ? moveCardCtrl.getCard() : null),
      onOpenNewComposer: (opts) => {
        if (hasHostDirtyEditor()) {
          showToast('当前有未保存批注，请先保存或取消');
          focusHostEditor();
          return;
        }
        state.listOpen = false;
        state.summaryOpen = false;
        state.summaryCollapsedForCompare = false;
        state.dirtyGuardOpen = false;
        if (moveCardCtrl) moveCardCtrl.close();
        if (opts.targetEl && stylePreviewMgr) {
          const ownerId = stylePreviewMgr.getOwnerAnnotationId(opts.targetEl);
          if (ownerId) {
            const ownedAnn = state.annotations.find((a) => a.id === ownerId);
            if (ownedAnn) {
              openStandaloneEdit(ownedAnn, opts.anchorPoint, { autoFocus: opts.autoFocus !== false });
              renderAll();
              return;
            }
          }
        }
        composerCtrl.open(opts);
        renderAll();
      },
      onCompleteMove: (moveOpts) => {
        if (hasHostDirtyEditor()) {
          showToast('当前有未保存批注，请先保存或取消');
          focusHostEditor();
          return;
        }
        state.listOpen = false;
        state.summaryOpen = false;
        state.summaryCollapsedForCompare = false;
        state.dirtyGuardOpen = false;
        composerCtrl.close();
        if (moveCardCtrl) moveCardCtrl.open(moveOpts);
        renderAll();
      },
      onEditAnnotation: (ann, anchorPoint) => {
        if (hasHostDirtyEditor()) {
          showToast('当前有未保存批注，请先保存或取消');
          focusHostEditor();
          return;
        }
        state.listOpen = false;
        state.summaryOpen = false;
        state.summaryCollapsedForCompare = false;
        state.dirtyGuardOpen = false;
        openStandaloneEdit(ann, anchorPoint);
        renderAll();
      },
      onRestoreHiddenPlaceholder: (item) => {
        if (item.isDraft) {
          composerCtrl.restoreDraftDisplay();
        } else {
          restoreHiddenAnnotation(item.id);
        }
      },
      onToast: showToast,
    });
  }

  stage.append(bannerEl, dragShieldEl, choicesRoot, dockRoot, listRoot, modalRoot, dirtyGuardRoot, toastEl);

  function syncTopLayer() {
    topLayer.setActiveState({
      visible: state.visible,
      surfaceActive: Boolean(composerCtrl.getComposer() || moveCardCtrl?.getCard()
        || state.listOpen || state.dirtyGuardOpen || (state.summaryOpen && !state.summaryCollapsedForCompare)),
    });
  }

  function setTool(nextTool, { toggle = false } = {}) {
    cancelAnchor();
    if (nextTool === 'page') {
      if (hasHostDirtyEditor()) {
        showToast('当前有未保存批注，请先保存或取消');
        focusHostEditor();
        return;
      }
      if (isCompareHost && state.activeCandidateId && state.dirtyFrames.has(state.activeCandidateId)) {
        showToast('当前方案有未保存批注，请先保存或取消');
        postToFrame(state.activeCandidateId, 'wf:focus-composer');
        return;
      }
      state.tool = 'browse';
      state.listOpen = false;
      state.summaryOpen = false;
      state.summaryCollapsedForCompare = false;
      state.dirtyGuardOpen = false;
      if (capture) capture.syncMaskVisibility();
      if (isCompareHost) postToAllFrames('wf:set-tool', { tool: 'browse' });
      if (moveCardCtrl) moveCardCtrl.close();
      composerCtrl.open({
        candidateId: isMulti ? state.activeCandidateId : null,
        target: { kind: 'page', precision: 'page' },
        targetEl: null,
        elStack: [],
        anchorPoint: { x: window.innerWidth / 2, y: Math.min(220, window.innerHeight * 0.3) },
      });
      renderAll();
      return;
    }

    const isToggleSameMove = toggle && nextTool === 'move-pick-source' && (state.tool === 'move-pick-source' || state.tool === 'move-pick-dest');
    const resolved = ((toggle && state.tool === nextTool && nextTool !== 'browse') || isToggleSameMove) ? 'browse' : nextTool;
    state.tool = resolved;
    if (resolved !== 'browse') {
      state.listOpen = false;
      state.summaryOpen = false;
      state.summaryCollapsedForCompare = false;
      state.dirtyGuardOpen = false;
      if (composerCtrl.getComposer() && !composerCtrl.isDirty()) composerCtrl.close();
      if (moveCardCtrl && moveCardCtrl.getCard() && !moveCardCtrl.isDirty()) moveCardCtrl.close();
    }
    if (capture) capture.syncMaskVisibility();
    if (isCompareHost) {
      postToAllFrames('wf:set-tool', { tool: 'browse' });
      if (resolved !== 'browse' && state.activeCandidateId) {
        postToFrame(state.activeCandidateId, 'wf:set-tool', { tool: resolved });
      }
    }
    renderAll();
  }

  function syncCompareOriginalMode(enabled) {
    state.compareOriginalMode = Boolean(enabled);
    if (stylePreviewMgr) stylePreviewMgr.setCompareOriginal(state.compareOriginalMode);
    if (isCompareHost) postToAllFrames('wf:set-compare-original', { enabled: state.compareOriginalMode });
  }

  function toggleCompareOriginal({ fromSummary = false } = {}) {
    const next = !state.compareOriginalMode;
    syncCompareOriginalMode(next);
    if (fromSummary && !state.summaryCollapsedForCompare && next) {
      state.summaryCollapsedForCompare = true;
    }
    renderAll();
  }

  function restoreHiddenAnnotation(id) {
    if (state.submitting) return;
    const found = state.annotations.find((a) => a.id === id);
    if (!found || !Array.isArray(found.styleTweaks)) return;
    const nextTweaks = found.styleTweaks.filter((t) => !(t.property === 'display' && t.value === 'none'));
    if (nextTweaks.length === found.styleTweaks.length) return;
    const ownerCandId = found.candidateId;
    markDraftMutated();
    if (nextTweaks.length > 0) {
      found.styleTweaks = nextTweaks;
    } else {
      delete found.styleTweaks;
    }
    const stillHasContent = Boolean(
      (found.comment && found.comment.trim())
      || (found.attachments && found.attachments.length > 0)
      || (found.styleTweaks && found.styleTweaks.length > 0)
      || found.textOverride,
    );
    if (!stillHasContent) {
      state.annotations = state.annotations.filter((a) => a.id !== id);
      if (stylePreviewMgr) stylePreviewMgr.removeSavedPreview(id);
      if (composerCtrl.getComposer() && composerCtrl.getComposer().editId === id) {
        if (composerCtrl.isDirty()) {
          composerCtrl.detachDeletedHiddenRecord();
        } else {
          composerCtrl.close();
        }
      }
      if (isCompareHost && ownerCandId) {
        postToFrame(ownerCandId, 'wf:close-editor-if-id', { id, preserveDirtyHidden: true });
      }
    } else {
      if (composerCtrl.getComposer() && composerCtrl.getComposer().editId === id) {
        composerCtrl.restoreDraftDisplay({ syncBaseline: true });
      }
      if (isCompareHost && ownerCandId) {
        postToFrame(ownerCandId, 'wf:restore-editor-display-if-id', { id, syncBaseline: true });
      }
    }
    syncStandalonePreviews();
    if (!hasAnyStyleOrTextPreview()) {
      syncCompareOriginalMode(false);
      state.summaryCollapsedForCompare = false;
    }
    saveDraft();
    if (isCompareHost) syncAnnotationsToFrames();
    renderAll();
    showToast('已恢复显示');
  }

  function deleteAnnotation(id) {
    if (state.submitting) return;
    const existing = state.annotations.find((a) => a.id === id);
    if (!existing) return;
    const ownerCandId = existing.candidateId;
    state.annotations = state.annotations.filter((a) => a.id !== id);
    if (composerCtrl.getComposer() && composerCtrl.getComposer().editId === id) {
      composerCtrl.close();
    }
    if (moveCardCtrl && moveCardCtrl.getCard() && moveCardCtrl.getCard().editId === id) {
      moveCardCtrl.close();
    }
    if (isCompareHost && ownerCandId) {
      postToFrame(ownerCandId, 'wf:close-editor-if-id', { id });
    }
    if (stylePreviewMgr) stylePreviewMgr.removeSavedPreview(id);
    if (!hasAnyStyleOrTextPreview()) {
      syncCompareOriginalMode(false);
      state.summaryCollapsedForCompare = false;
    }
    markDraftMutated();
    saveDraft();
    if (isCompareHost) syncAnnotationsToFrames();
    renderAll();
    showToast('已删除批注');
  }

  function clearAllAnnotations() {
    if (state.submitting) return;
    state.annotations = [];
    state.lockedForPull = false;
    state.lockedPayload = null;
    state.batchExportedOrLocked = false;
    state.deliveryBanner = null;
    state.idempotencyKey = generateUuid();
    composerCtrl.close();
    if (moveCardCtrl) moveCardCtrl.close();
    if (stylePreviewMgr) stylePreviewMgr.removeAllSavedPreviews();
    syncCompareOriginalMode(false);
    state.summaryCollapsedForCompare = false;
    state.dirtyFrames.clear();
    state.hostComposerDirty = false;
    state.hostMoveCardDirty = false;
    saveDraft();
    if (isCompareHost) {
      postToAllFrames('wf:discard-composer');
      syncAnnotationsToFrames();
    }
    renderAll();
    showToast('已清空全部批注');
  }

  function jumpOrEditAnnotation(ann, openEdit) {
    if (openEdit && state.submitting) return;
    if (openEdit) {
      if (hasHostDirtyEditor()) {
        showToast('当前有未保存批注，请先保存或取消');
        focusHostEditor();
        return;
      }
      if (isCompareHost && ann.target && ann.target.kind !== 'page') {
        const targetCand = ann.candidateId || state.activeCandidateId;
        if (targetCand && state.dirtyFrames.has(targetCand)) {
          state.listOpen = false;
          state.summaryOpen = false;
          state.summaryCollapsedForCompare = false;
          state.dirtyGuardOpen = false;
          if (targetCand !== state.activeCandidateId) switchCandidate(targetCand);
          else renderAll();
          showToast('当前方案有未保存批注，请先保存或取消');
          postToFrame(targetCand, 'wf:focus-composer');
          return;
        }
      }
    }
    state.listOpen = false;
    state.summaryOpen = false;
    state.summaryCollapsedForCompare = false;
    state.dirtyGuardOpen = false;
    if (isCompareHost) {
      if (ann.candidateId && ann.candidateId !== state.activeCandidateId) {
        switchCandidate(ann.candidateId);
      }
      if (ann.target && ann.target.kind === 'page') {
        if (openEdit) {
          composerCtrl.open({
            editId: ann.id,
            candidateId: ann.candidateId,
            target: ann.target,
            targetEl: null,
            elStack: [],
            anchorPoint: { x: window.innerWidth / 2, y: 180 },
            comment: ann.comment,
            attachments: ann.attachments || [],
          });
        }
      } else if (openEdit) {
        postToFrame(ann.candidateId || state.activeCandidateId, 'wf:open-annotation', { id: ann.id });
      } else {
        postToFrame(ann.candidateId || state.activeCandidateId, 'wf:locate-annotation', { id: ann.id });
      }
      renderAll();
      return;
    }

    const samePage = ann.pagePath === sanitizePagePath(window.location);
    const el = samePage
      ? ((ann.target && ann.target.kind === 'element' && ann.target.precision === 'element')
          ? resolveStandalonePreviewElement(ann)
          : (capture ? capture.resolveAnchorElement(ann) : null))
      : null;
    if (el) {
      try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
      if (capture) {
        capture.showHoverForElement(el);
        if (!openEdit) setTimeout(() => { if (!composerCtrl.getComposer() && !(moveCardCtrl && moveCardCtrl.getCard())) capture.hideHoverBox(); }, 1400);
      }
    } else if (samePage && ann.target && ann.target.kind === 'area' && ann.target.scroll) {
      window.scrollTo({ top: Math.max(0, ann.target.scroll.y), left: Math.max(0, ann.target.scroll.x), behavior: 'smooth' });
    }
    if (openEdit) {
      const anchorPt = el
        ? (() => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.bottom + 8 }; })()
        : { x: window.innerWidth / 2, y: 180 };
      openStandaloneEdit(ann, anchorPt);
    }
    renderAll();
  }

  function togglePreference(kind, candId) {
    if (!isMulti || state.submitting) return;
    markDraftMutated();
    if (kind === 'deferred' || kind === 'none_fit') {
      if (state.prefStatus === kind) {
        state.prefStatus = 'unanswered';
        state.prefCandidateIds = [];
      } else {
        state.prefStatus = kind;
        state.prefCandidateIds = [];
      }
    } else if (kind === 'preferred' && candId) {
      const cur = state.prefStatus === 'preferred' ? state.prefCandidateIds.slice() : [];
      if (state.selectionMode === 'single') {
        if (cur.includes(candId)) {
          state.prefStatus = 'unanswered';
          state.prefCandidateIds = [];
        } else {
          state.prefStatus = 'preferred';
          state.prefCandidateIds = [candId];
        }
      } else {
        const next = cur.includes(candId) ? cur.filter((x) => x !== candId) : [...cur, candId];
        if (next.length === 0) {
          state.prefStatus = 'unanswered';
          state.prefCandidateIds = [];
        } else {
          state.prefStatus = 'preferred';
          state.prefCandidateIds = next;
        }
      }
    }
    saveDraft();
    renderAll();
  }

  function toggleChoice(dimId, kind, optId) {
    if (!choices || state.submitting) return;
    const dim = choices.find((d) => d.id === dimId);
    if (!dim) return;
    markDraftMutated();
    state.choiceDraftsByDim = toggleDimensionChoice(state.choiceDraftsByDim, dim, kind, optId);
    saveDraft();
    renderAll();
  }

  const highlightAnchor = createAnchorHighlighter(stage, capture);
  let pendingAnchor = null;
  let healthRequestSeq = 0;

  function cancelAnchor() {
    clearTimeout(pendingAnchor?.timer);
    pendingAnchor = null;
    highlightAnchor(null);
  }

  function viewCandidateFromChoice(candId, anchor, { closeSummary = true } = {}) {
    const targetId = candId || state.activeCandidateId;
    const switched = targetId !== state.activeCandidateId;
    if (closeSummary) {
      state.summaryOpen = false;
      state.summaryCollapsedForCompare = false;
    }
    if (switched) switchCandidate(targetId);
    else renderAll();

    const candidate = candidates?.find((c) => c.id === targetId);
    if (!anchor) {
      showToast(`${switched ? '已切换至' : '当前已在'} ${formatCandidateDisplay(candidate, candidates)}`);
      return;
    }
    const short = formatCandidateShort(targetId, candidates);
    const requestId = generateUuid();
    const finish = (visible, rawTargetRect = null) => {
      if (pendingAnchor?.requestId !== requestId) return;
      clearTimeout(pendingAnchor.timer);
      pendingAnchor = null;
      if (state.summaryOpen || targetId !== state.activeCandidateId || !state.visible) return;
      if (visible) {
        const openCard = choicesRoot.firstElementChild;
        const targetRect = rawTargetRect && typeof rawTargetRect === 'object'
          && ['left', 'top', 'right', 'bottom', 'width', 'height'].every((k) => Number.isFinite(rawTargetRect[k]))
          ? rawTargetRect
          : null;
        if (openCard && targetRect) {
          const nextPos = computeQuickChoicesAvoidancePos(
            openCard.getBoundingClientRect(),
            targetRect,
            { width: window.innerWidth, height: window.innerHeight },
            { dockInset: window.innerWidth <= 640 ? 60 : 74 },
          );
          if (nextPos) {
            state.quickChoicesPos = nextPos;
            applyQuickChoicesPos(openCard, nextPos);
          }
        }
        const prefix = isMulti ? `${switched ? '已切换至' : '已在'} ${short} · ` : '';
        showToast(`${prefix}已定位到 ${anchor}`);
      } else {
        const msg = `未在当前视图找到锚点「${anchor}」，可能位于其他页签或弹窗内`;
        showToast(switched ? `已切换至 ${short}（${msg}）` : msg);
      }
    };
    const card = choicesRoot.firstElementChild;
    const { avoidTopPx, avoidBottomPx } = computeAnchorAvoidance(
      card ? card.getBoundingClientRect() : null,
      window.innerHeight,
    );
    const timeout = 2000;
    const deadline = Date.now() + timeout;
    pendingAnchor = { requestId, targetId, anchor, finish, timer: setTimeout(() => finish(false), timeout) };
    if (isMulti) {
      postToFrame(targetId, 'wf:locate-anchor', { requestId, anchor, deadline, avoidTopPx, avoidBottomPx });
    } else {
      const isStale = () => pendingAnchor?.requestId !== requestId || Date.now() >= deadline;
      locateAnchorInDocument(document, window, host, anchor, isStale, { avoidTopPx, avoidBottomPx }).then(({ visible, element, targetRect }) => {
        if (isStale()) return;
        highlightAnchor(element);
        finish(visible, targetRect);
      });
    }
  }

  function applyReceiverHealth(res) {
    const connected = Boolean(res.connected);
    if (!connected && state.deliveryBanner?.scope === 'receiver-connected') {
      state.deliveryBanner = null;
    }
    state.receiver = {
      checked: true,
      paired: state.source === 'chrome-extension' ? Boolean(res.paired) : Boolean(state.inlinePairing),
      connected,
      expiresAt: res.expiresAt || null,
      batchCount: typeof res.batchCount === 'number' ? res.batchCount : null,
      outLabel: res.outLabel || null,
      error: res.error || null,
    };
    if (state.summaryOpen && !state.summaryCollapsedForCompare) updateModalFooter(modalContext());
  }

  async function refreshReceiverHealth() {
    // An in-flight delivery already checks the current receiver. A background
    // probe must not supersede it when the summary is reopened.
    if (state.submitting) return;
    const seq = ++healthRequestSeq;
    const res = await getActiveTransport().checkHealth();
    if (seq !== healthRequestSeq) return;
    applyReceiverHealth(res);
  }

  function beginPairingChange() {
    const seq = ++healthRequestSeq;
    if (state.submitting) {
      state.submitting = false;
      renderAll();
    }
    return seq;
  }

  async function connectInlinePairCode() {
    const seq = beginPairingChange();
    const parsed = parsePairCode(state.pairInputValue);
    if (!parsed.ok) {
      state.pairError = parsed.error;
      updateModalFooter(modalContext());
      return;
    }
    // Keep the proposed credentials private to this check until it wins the race.
    const res = await createDirectReceiverHttpTransport(() => parsed).checkHealth();
    if (seq !== healthRequestSeq) return;
    state.inlinePairing = res.connected ? parsed : null;
    state.pairPanelOpen = !res.connected;
    state.pairError = res.connected ? null : res.error || '无法连接本地接收器，请检查配对码或接收器状态';
    if (res.connected) {
      state.pairInputValue = '';
      state.deliveryBanner = { kind: 'ok', text: '已连接本地接收器', scope: 'receiver-connected' };
    } else {
      state.deliveryBanner = null;
    }
    applyReceiverHealth(res);
  }

  function disconnectInlinePairCode() {
    beginPairingChange();
    state.inlinePairing = null;
    state.pairError = null;
    state.pairPanelOpen = false;
    state.deliveryBanner = null;
    applyReceiverHealth({ connected: false });
  }

  async function submitBatch() {
    if (state.submitting) return;
    const seq = ++healthRequestSeq;
    const transport = getActiveTransport();
    if (transport.kind === 'agent-browser-pull') {
      api.lockForPull();
      return;
    }
    const payload = buildRawPayload();
    const validationErr = validateBatchBeforeDelivery(payload);
    if (validationErr) {
      state.deliveryBanner = { kind: 'error', text: validationErr };
      renderModalView();
      return;
    }

    const submittedFingerprints = new Map();
    for (const ann of state.annotations) {
      submittedFingerprints.set(ann.id, annotationFingerprint(ann));
    }
    const submittedSummaryNote = state.summaryNote;
    const submittedPrefStatus = state.prefStatus;
    const submittedPrefIds = state.prefCandidateIds.slice();
    const submittedChoicesSig = JSON.stringify(state.choiceDraftsByDim);

    state.submitting = true;
    state.batchExportedOrLocked = true;
    state.deliveryBanner = null;
    renderAll();

    const res = await transport.submit(payload);
    if (seq !== healthRequestSeq) return;
    state.submitting = false;

    if (res.ok) {
      // Clear ONLY exact-matching submitted annotations & their style/text previews.
      state.annotations = state.annotations.filter((ann) => {
        const snap = submittedFingerprints.get(ann.id);
        if (!snap) return true;
        return annotationFingerprint(ann) !== snap;
      });
      if (state.summaryNote === submittedSummaryNote) {
        state.summaryNote = '';
      }
      if (
        state.prefStatus === submittedPrefStatus
        && state.prefCandidateIds.length === submittedPrefIds.length
        && state.prefCandidateIds.every((id, i) => id === submittedPrefIds[i])
      ) {
        state.prefStatus = 'unanswered';
        state.prefCandidateIds = [];
      }
      if (JSON.stringify(state.choiceDraftsByDim) === submittedChoicesSig) {
        state.choiceDraftsByDim = Object.create(null);
        state.quickChoicesStepKey = null;
        state.quickChoicesOverview = false;
      }
      state.lockedForPull = false;
      state.lockedPayload = null;
      state.batchExportedOrLocked = false;
      state.idempotencyKey = generateUuid();
      syncStandalonePreviews();
      if (!hasAnyStyleOrTextPreview()) {
        syncCompareOriginalMode(false);
      }
      if (
        state.annotations.length === 0
        && !state.summaryNote.trim()
        && state.prefStatus === 'unanswered'
        && !hasAnyChoiceDraft(state.choiceDraftsByDim)
      ) {
        clearDraftStorage(draftStorageKey);
      } else {
        saveDraft();
      }
      if (isCompareHost) syncAnnotationsToFrames();
      state.summaryOpen = false;
      state.summaryCollapsedForCompare = false;
      state.deliveryBanner = null;
      renderAll();
      refreshReceiverHealth();
      showToast(`已发送反馈 ${res.batchId}${res.deduplicated ? '（去重）' : ''}`);
    } else {
      if (res.code === 'conflict') {
        state.idempotencyKey = generateUuid();
        state.batchExportedOrLocked = false;
        saveDraft();
      }
      state.deliveryBanner = {
        kind: 'error',
        text: `${res.message}（全部批注与图片草稿均已保留，可重试、重新配对或改用复制 Markdown / 下载 JSON）`,
      };
      if (res.code === 'offline' || res.code === 'expired' || res.code === 'unauthorized') {
        state.receiver.connected = false;
        state.receiver.error = res.message;
      }
      renderAll();
    }
  }

  function hasAnyDirtyDraft() {
    return Boolean(
      state.hostComposerDirty
      || state.hostMoveCardDirty
      || composerCtrl.isDirty()
      || (moveCardCtrl && moveCardCtrl.isDirty())
      || state.dirtyFrames.size > 0,
    );
  }

  function getOrderedDirtyCandidateIds() {
    if (!candidates) return [];
    return candidates.map((c) => c.id).filter((id) => state.dirtyFrames.has(id));
  }

  function openSummaryModalNow() {
    cancelAnchor();
    clearToast();
    state.tool = 'browse';
    state.listOpen = false;
    state.dirtyGuardOpen = false;
    state.summaryCollapsedForCompare = false;
    if (composerCtrl.getComposer() && !composerCtrl.isDirty()) composerCtrl.close();
    if (moveCardCtrl && moveCardCtrl.getCard() && !moveCardCtrl.isDirty()) moveCardCtrl.close();
    if (capture) capture.syncMaskVisibility();
    if (isCompareHost) postToAllFrames('wf:close-clean-popovers');
    state.summaryOpen = true;
    renderAll();
    if (state.source === 'chrome-extension' || state.inlinePairing) {
      refreshReceiverHealth();
    }
  }

  function openSummaryModal() {
    if (hasAnyDirtyDraft()) {
      clearToast();
      state.listOpen = false;
      state.dirtyGuardOpen = true;
      renderAll();
      return;
    }
    openSummaryModalNow();
  }

  function returnToFirstDirtyDraft() {
    state.dirtyGuardOpen = false;
    if (state.hostComposerDirty || state.hostMoveCardDirty || hasHostDirtyEditor()) {
      renderAll();
      focusHostEditor();
      return;
    }
    const dirtyIds = getOrderedDirtyCandidateIds();
    const targetCand = (state.activeCandidateId && state.dirtyFrames.has(state.activeCandidateId))
      ? state.activeCandidateId
      : dirtyIds[0];
    if (targetCand) {
      if (targetCand !== state.activeCandidateId) {
        switchCandidate(targetCand);
      } else {
        renderAll();
      }
      postToFrame(targetCand, 'wf:focus-composer');
      return;
    }
    renderAll();
  }

  function discardAllDirtyAndOpenSummary() {
    composerCtrl.close();
    if (moveCardCtrl) moveCardCtrl.close();
    state.hostComposerDirty = false;
    state.hostMoveCardDirty = false;
    state.dirtyFrames.clear();
    if (isCompareHost) postToAllFrames('wf:discard-composer');
    openSummaryModalNow();
  }

  function renderDirtyGuard() {
    syncTopLayer();
    dirtyGuardRoot.textContent = '';
    if (!state.visible || !state.dirtyGuardOpen) return;

    const dirtyParts = [];
    if (state.hostComposerDirty || state.hostMoveCardDirty || hasHostDirtyEditor()) {
      dirtyParts.push(isMulti ? '整页编辑框' : '当前页面编辑框');
    }
    for (const cid of getOrderedDirtyCandidateIds()) {
      dirtyParts.push(formatCandidateShort(cid, candidates));
    }
    const whereText = dirtyParts.length > 0 ? dirtyParts.join('、') : '当前编辑框';

    const backdrop = h('div', {
      className: 'wf-modal-backdrop',
      role: 'alertdialog',
      'aria-modal': 'true',
      'aria-label': '未保存批注提醒',
      dataset: { wfDirtyGuard: '1' },
      onPointerdown: (e) => e.stopPropagation(),
      onMousedown: (e) => e.stopPropagation(),
      onClick: (e) => {
        e.stopPropagation();
        if (e.target === backdrop) {
          state.dirtyGuardOpen = false;
          renderAll();
        }
      },
    }, [
      h('div', { className: 'wf-card wf-dirty-modal' }, [
        h('div', { className: 'wf-row-between' }, [
          h('h3', { className: 'wf-dirty-title' }, '存在未保存的批注编辑'),
          h('button', {
            type: 'button',
            className: 'wf-icon-btn',
            'aria-label': '关闭提醒',
            onClick: () => {
              state.dirtyGuardOpen = false;
              renderAll();
            },
          }, svgIcon('close', 14)),
        ]),
        h('p', { className: 'wf-dirty-desc' },
          `${whereText} 还有未保存的内容。你可以先返回保存，或放弃这些未保存编辑后直接打开反馈汇总。`),
        h('div', { className: 'wf-dirty-actions' }, [
          h('button', {
            type: 'button',
            className: 'wf-btn',
            dataset: { wfDirtyDiscard: '1' },
            onClick: discardAllDirtyAndOpenSummary,
          }, '放弃全部未保存编辑并打开汇总'),
          h('button', {
            type: 'button',
            className: 'wf-btn wf-btn-accent',
            dataset: { wfDirtyReturn: '1' },
            onClick: returnToFirstDirtyDraft,
          }, '返回保存'),
        ]),
      ]),
    ]);
    dirtyGuardRoot.appendChild(backdrop);
  }

  function renderModeBanner() {
    bannerEl.textContent = '';
    const useConstructableStyles = getUseConstructableStyles();
    if (state.tool === 'browse' || !state.visible) {
      bannerEl.hidden = true;
      if (!useConstructableStyles) bannerEl.style.display = 'none';
      return;
    }
    const tips = {
      element: '单元素点选：点击页面任意元素（已拦截页面点击）',
      text: '划词批注：直接拖动选中正文',
      area: '框选区域：按住拖拽框选任意区域',
      'move-pick-source': '移动位置：按住源元素拖到目标，或依次点选源和落点',
      'move-pick-dest': '移动位置：请点选落点目标或空白区域',
    };
    bannerEl.hidden = false;
    if (!useConstructableStyles) bannerEl.style.display = 'inline-flex';
    bannerEl.appendChild(h('span', null, tips[state.tool] || ''));
    bannerEl.appendChild(h('button', {
      type: 'button',
      className: 'wf-mode-exit',
      onPointerdown: (e) => { e.preventDefault(); e.stopPropagation(); },
      onMousedown: (e) => { e.preventDefault(); e.stopPropagation(); },
      onClick: () => setTool('browse'),
    }, '退出 (Esc)'));
  }

  function quickChoicesVisible() {
    return shouldRenderQuickChoicesSurface({
      ...state, hasQuickChoices,
      composerOpen: Boolean(composerCtrl.getComposer()) || state.framesWithEditor.has(state.activeCandidateId),
      moveCardOpen: Boolean(moveCardCtrl?.getCard()),
    });
  }

  function syncQuickVisibility() {
    if (quickChoicesVisible() !== Boolean(choicesRoot.firstElementChild)) renderDockView();
  }

  function toggleQuickChoices() {
    if (quickChoicesVisible()) {
      cancelAnchor();
      state.quickChoicesOpen = false;
      renderDockView();
      dockRoot.querySelector('[data-wf-choices-toggle]')?.focus({ preventScroll: true });
      return;
    }
    if (hasHostDirtyEditor() || state.dirtyFrames.has(state.activeCandidateId)) {
      showToast('当前有未保存批注，请先保存或取消');
      return;
    }
    state.quickChoicesOpen = true;
    state.listOpen = false;
    state.summaryOpen = false;
    state.summaryCollapsedForCompare = false;
    composerCtrl.close();
    moveCardCtrl?.close();
    if (isCompareHost) postToFrame(state.activeCandidateId, 'wf:close-clean-popovers');
    setTool('browse');
    choicesRoot.querySelector('button')?.focus({ preventScroll: true });
  }

  function renderDockView({ restoreSwitcherFocus = false } = {}) {
    const steps = buildQuickChoiceSteps({
      isMulti, candidates, choices, preference: buildPreferencePayload(), choiceDraftsByDim: state.choiceDraftsByDim,
    });
    state.quickChoicesStepKey = resolveQuickChoiceStepKey(steps, state.quickChoicesStepKey);
    const expanded = quickChoicesVisible();
    toastEl.classList.toggle('is-top', expanded);
    if (!getUseConstructableStyles()) {
      toastEl.style.top = expanded ? '16px' : 'auto';
      toastEl.style.bottom = expanded ? 'auto' : '66px';
    }
    if (expanded) {
      renderQuickChoices({
        choicesRoot, dragShieldEl, state, steps, thin: !choices,
        getActiveCleanup: () => activeQuickChoicesDragCleanup,
        setActiveCleanup: (fn) => { activeQuickChoicesDragCleanup = fn; },
        onResetPos: () => { state.quickChoicesPos = null; renderDockView(); },
        onCollapse: toggleQuickChoices,
        onStep: (key) => {
          state.quickChoicesStepKey = key;
          state.quickChoicesOverview = false;
          renderDockView();
        },
        onOverview: () => { state.quickChoicesOverview = !state.quickChoicesOverview; renderDockView(); },
        onTogglePreference: togglePreference,
        onToggleChoice: toggleChoice,
        onView: (id, anchor) => viewCandidateFromChoice(id, anchor, { closeSummary: false }),
      });
    } else if (choicesRoot.firstElementChild) {
      if (activeQuickChoicesDragCleanup) activeQuickChoicesDragCleanup();
      choicesRoot.replaceChildren();
      releaseAnchorSpace(document);
      if (isCompareHost) postToAllFrames('wf:release-anchor-space');
    }
    renderDock({
      quickProgress: hasQuickChoices ? countQuickChoiceProgress(steps) : null,
      quickExpanded: expanded,
      onToggleQuickChoices: toggleQuickChoices,
      dockRoot,
      dragShieldEl,
      state,
      isMulti,
      candidates,
      getActiveCleanup: () => activeDockDragCleanup,
      setActiveCleanup: (fn) => { activeDockDragCleanup = fn; },
      onResetDockPos: () => {
        state.dockPos = null;
        renderDockView();
      },
      onSwitchCandidate: (cid) => switchCandidate(cid),
      onCycleCandidate: (delta, opts) => cycleCandidate(delta, opts),
      onSetTool: (tool) => setTool(tool, { toggle: true }),
      onToggleList: () => {
        state.listOpen = !state.listOpen;
        if (state.listOpen) {
          cancelAnchor();
          state.quickChoicesOpen = false;
          clearToast();
          state.summaryOpen = false;
          state.summaryCollapsedForCompare = false;
          state.dirtyGuardOpen = false;
        }
        renderAll();
      },
      onOpenSummary: openSummaryModal,
      restoreSwitcherFocus,
    });
  }

  function renderQuickListView() {
    syncTopLayer();
    renderQuickList({
      listRoot,
      state,
      isMulti,
      candidates,
      hasAnyStylePreview: hasAnyStyleOrTextPreview(),
      onToggleCompareOriginal: toggleCompareOriginal,
      onRestoreHidden: restoreHiddenAnnotation,
      onClearAll: clearAllAnnotations,
      onResetDockPos: () => {
        state.dockPos = null;
        renderDockView();
      },
      onClose: () => {
        state.listOpen = false;
        renderQuickListView();
        renderDockView();
      },
      onJumpOrEdit: jumpOrEditAnnotation,
      onDelete: deleteAnnotation,
    });
  }

  function renderModalView() {
    syncTopLayer();
    if (!state.summaryOpen || state.summaryCollapsedForCompare) state.offlineExportOpen = false;
    const body = '.wf-modal-columns, .wf-modal-body';
    const scrollTop = modalRoot.querySelector(body)?.scrollTop;
    renderModal(modalContext());
    const next = modalRoot.querySelector(body);
    if (next && scrollTop) next.scrollTop = scrollTop;
  }

  function modalContext() {
    const preference = isMulti ? buildPreferencePayload() : null;
    return {
      modalRoot,
      state,
      isMulti,
      candidates,
      choices,
      preference,
      hasAnyStylePreview: hasAnyStyleOrTextPreview(),
      totalAttachmentCount,
      hasMissingAttachments,
      getActiveTransport,
      buildOfflineMarkdown: getOfflineMarkdown,
      onClose: () => {
        state.summaryOpen = false;
        state.summaryCollapsedForCompare = false;
        renderAll();
      },
      onToggleCompareOriginal: toggleCompareOriginal,
      onBackToSummary: () => {
        state.summaryCollapsedForCompare = false;
        renderAll();
      },
      onRestoreHidden: restoreHiddenAnnotation,
      onTogglePreference: togglePreference,
      onToggleChoice: toggleChoice,
      onViewCandidateFromChoice: viewCandidateFromChoice,
      onSummaryNoteInput: (e) => {
        const wasLocked = state.lockedForPull;
        const selStart = e.target.selectionStart;
        const selEnd = e.target.selectionEnd;
        state.summaryNote = e.target.value;
        markDraftMutated();
        saveDraft();
        if (wasLocked) {
          renderAll();
          const nextTa = modalRoot.querySelector('[data-wf-summary-note="1"]');
          if (nextTa) {
            nextTa.focus();
            try { nextTa.setSelectionRange(selStart, selEnd); } catch { /* ignore */ }
          }
        }
      },
      onAddPageNote: () => setTool('page'),
      onClearAll: clearAllAnnotations,
      onJumpOrEdit: jumpOrEditAnnotation,
      onDelete: deleteAnnotation,
      onRefreshReceiverHealth: refreshReceiverHealth,
      onConnectInlinePairCode: connectInlinePairCode,
      onDisconnectInlinePairCode: disconnectInlinePairCode,
      onSubmitBatch: submitBatch,
      onUnlockForPull: () => {
        state.lockedForPull = false;
        state.lockedPayload = null;
        state.deliveryBanner = null;
        renderAll();
      },
      onCopyOfflineMarkdown: copyOfflineMarkdown,
      onDownloadJson: downloadJson,
      onToggleOfflineExport: () => {
        state.offlineExportOpen = !state.offlineExportOpen;
        updateModalFooter(modalContext());
      },
      onToggleMdPreview: () => {
        state.offlineExportOpen = false;
        state.showMdPreview = !state.showMdPreview;
        renderModalView();
      },
      onTogglePairPanel: () => {
        state.pairPanelOpen = !(state.pairPanelOpen || Boolean(state.pairError));
        if (!state.pairPanelOpen) state.pairError = null;
        renderModalView();
      },
    };
  }

  function renderAll(opts = {}) {
    renderModeBanner();
    renderDockView({ restoreSwitcherFocus: Boolean(opts.restoreSwitcherFocus) });
    renderQuickListView();
    renderModalView();
    renderDirtyGuard();
    if (capture) capture.renderPins();
  }

  setInterval(() => {
    if (!state.summaryOpen || !state.receiver.connected || !state.receiver.expiresAt) return;
    const clock = modalRoot.querySelector('[data-wf-ttl-clock]');
    if (clock) {
      clock.textContent = `剩余 ${formatRemaining(state.receiver.expiresAt)}`;
    }
  }, 1000);

  if (isCompareHost) {
    window.addEventListener('message', (e) => {
      const msg = e.data;
      if (!msg || typeof msg !== 'object' || msg.channel !== COMPARE_CHANNEL || msg.nonce !== nonce) return;
      const senderCandId = resolveSenderCandidateId(e.source);
      if (!senderCandId) return;

      if (msg.type === 'wf:locate-anchor-result') {
        if (pendingAnchor && msg.requestId === pendingAnchor.requestId && msg.anchor === pendingAnchor.anchor
          && senderCandId === pendingAnchor.targetId && msg.candidateId === senderCandId) {
          pendingAnchor.finish(msg.visible === true, msg.targetRect);
        }
      } else if (msg.type === 'wf:frame-ready') {
        state.dirtyFrames.delete(senderCandId);
        state.framesWithEditor.delete(senderCandId);
        syncQuickVisibility();
        applyCandidateFrameVisibility();
        postToFrame(senderCandId, 'wf:set-frame-active', { active: senderCandId === state.activeCandidateId });
        postToFrame(senderCandId, 'wf:set-tool', { tool: senderCandId === state.activeCandidateId && state.tool !== 'page' ? state.tool : 'browse' });
        postToFrame(senderCandId, 'wf:set-compare-original', { enabled: state.compareOriginalMode });
        syncAnnotationsToFrames();
      } else if (msg.type === 'wf:composer-dirty') {
        if (msg.dirty) state.dirtyFrames.add(senderCandId);
        else state.dirtyFrames.delete(senderCandId);
        if (msg.hasOpenComposer) state.framesWithEditor.add(senderCandId);
        else state.framesWithEditor.delete(senderCandId);
        syncQuickVisibility();
      } else if (msg.type === 'wf:set-tool-state') {
        if (senderCandId === state.activeCandidateId && typeof msg.tool === 'string') {
          state.tool = msg.tool;
          renderAll();
        }
      } else if (msg.type === 'wf:annotation-create' && msg.item && typeof msg.item === 'object') {
        const item = msg.item;
        if (!item.target || typeof item.target !== 'object' || !['element', 'text', 'area', 'page', 'move'].includes(item.target.kind)) {
          return;
        }
        const incomingAtts = Array.isArray(item.attachments) ? item.attachments : [];
        const stats = getExistingBatchImageStats(null);
        if (stats.imageCount + incomingAtts.length > MAX_BATCH_IMAGES) {
          showToast(`单批图片超过 ${MAX_BATCH_IMAGES} 张上限，未保存该批注`);
          return;
        }
        let nextId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `ann-${generateUuid().slice(0, 8)}`;
        if (state.annotations.some((a) => a.id === nextId)) {
          nextId = `ann-${generateUuid().slice(0, 8)}`;
        }
        markDraftMutated();
        const entry = {
          id: nextId,
          createdAt: typeof item.createdAt === 'string' && item.createdAt ? item.createdAt : new Date().toISOString(),
          pagePath: resolveComparePagePath(item.pagePath),
          candidateId: senderCandId,
          viewport: item.viewport || { w: window.innerWidth, h: window.innerHeight },
          target: item.target,
          comment: typeof item.comment === 'string' ? item.comment : '',
          attachments: incomingAtts,
        };
        if (item.target.kind === 'element') {
          if (Array.isArray(item.styleTweaks) && item.styleTweaks.length > 0) entry.styleTweaks = item.styleTweaks;
          if (item.textOverride) entry.textOverride = item.textOverride;
        }
        state.annotations.push(entry);
        state.dirtyFrames.delete(senderCandId);
        saveDraft();
        syncAnnotationsToFrames();
        renderAll();
        showToast(item.target.kind === 'move' ? '已保存移动意图' : '已保存批注');
      } else if (msg.type === 'wf:annotation-update') {
        const found = state.annotations.find((a) => a.id === msg.id && a.candidateId === senderCandId);
        if (found) {
          if (typeof msg.comment === 'string') found.comment = msg.comment;
          if (Array.isArray(msg.attachments)) found.attachments = msg.attachments;
          if (msg.target && typeof msg.target === 'object') found.target = msg.target;
          if (found.target.kind === 'element') {
            if (Array.isArray(msg.styleTweaks) && msg.styleTweaks.length > 0) found.styleTweaks = msg.styleTweaks;
            else if (msg.styleTweaks === null) delete found.styleTweaks;
            if (msg.textOverride) found.textOverride = msg.textOverride;
            else if (msg.textOverride === null) delete found.textOverride;
          } else {
            delete found.styleTweaks;
            delete found.textOverride;
          }
          state.dirtyFrames.delete(senderCandId);
          markDraftMutated();
          saveDraft();
          syncAnnotationsToFrames();
          renderAll();
          showToast('已更新批注');
        } else if (msg.target && typeof msg.target === 'object' && ['element', 'text', 'area', 'page', 'move'].includes(msg.target.kind)) {
          // Annotation was already submitted in-flight: preserve the user's edited feedback as a new annotation.
          const incomingAtts = Array.isArray(msg.attachments) ? msg.attachments : [];
          const stats = getExistingBatchImageStats(null);
          if (stats.imageCount + incomingAtts.length > MAX_BATCH_IMAGES) {
            state.dirtyFrames.delete(senderCandId);
            syncAnnotationsToFrames();
            showToast(`单批图片超过 ${MAX_BATCH_IMAGES} 张上限，未保存该批注`);
          } else {
            const nextId = `ann-${generateUuid().slice(0, 8)}`;
            markDraftMutated();
            const entry = {
              id: nextId,
              createdAt: new Date().toISOString(),
              pagePath: resolveComparePagePath(msg.pagePath),
              candidateId: senderCandId,
              viewport: msg.viewport || { w: window.innerWidth, h: window.innerHeight },
              target: msg.target,
              comment: typeof msg.comment === 'string' ? msg.comment : '',
              attachments: incomingAtts,
            };
            if (msg.target.kind === 'element') {
              if (Array.isArray(msg.styleTweaks) && msg.styleTweaks.length > 0) entry.styleTweaks = msg.styleTweaks;
              if (msg.textOverride) entry.textOverride = msg.textOverride;
            }
            state.annotations.push(entry);
            state.dirtyFrames.delete(senderCandId);
            saveDraft();
            postToFrame(senderCandId, 'wf:remap-annotation-id', { fromId: msg.id, toId: nextId });
            syncAnnotationsToFrames();
            renderAll();
            showToast('原批注已提交，已作为新批注保存');
          }
        } else {
          state.dirtyFrames.delete(senderCandId);
          syncAnnotationsToFrames();
        }
      } else if (msg.type === 'wf:compare-original-changed') {
        syncCompareOriginalMode(Boolean(msg.enabled));
        renderAll();
      } else if (msg.type === 'wf:annotation-restore-visible') {
        const owned = state.annotations.find((a) => a.id === msg.id && a.candidateId === senderCandId);
        if (owned) restoreHiddenAnnotation(owned.id);
      } else if (msg.type === 'wf:annotation-delete') {
        const owned = state.annotations.find((a) => a.id === msg.id && a.candidateId === senderCandId);
        if (owned) deleteAnnotation(owned.id);
      } else if (msg.type === 'wf:clear-toast') {
        if (senderCandId === state.activeCandidateId) clearToast();
      } else if (msg.type === 'wf:tool-reset') {
        if (senderCandId === state.activeCandidateId && state.tool !== 'browse') {
          state.tool = 'browse';
          renderAll();
        }
      } else if (msg.type === 'wf:shortcut') {
        if (senderCandId !== state.activeCandidateId) return;
        if (msg.key === 'Escape') {
          handleGlobalEscape();
        }
      }
    });
  }

  function handleGlobalEscape() {
    if (state.dirtyGuardOpen) {
      state.dirtyGuardOpen = false;
      renderAll();
      return true;
    }
    if (moveCardCtrl && moveCardCtrl.getCard()) {
      moveCardCtrl.close();
      renderAll();
      return true;
    }
    if (composerCtrl.getComposer()) {
      composerCtrl.close();
      renderAll();
      return true;
    }
    if (state.summaryOpen) {
      state.summaryOpen = false;
      state.summaryCollapsedForCompare = false;
      renderAll();
      return true;
    }
    if (state.listOpen) {
      state.listOpen = false;
      renderQuickListView();
      renderDockView();
      return true;
    }
    if (quickChoicesVisible()) {
      toggleQuickChoices();
      return true;
    }
    if (state.tool !== 'browse') {
      setTool('browse');
      return true;
    }
    return false;
  }

  window.addEventListener('keydown', (e) => {
    if (isImeEvent(e)) return;
    if (
      isCompareHost
      && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyX'
      && state.visible && state.tool === 'browse' && !state.summaryOpen && !state.dirtyGuardOpen
      && state.activeCandidateId
      && !isEventInEditable(e)
    ) {
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      postToFrame(state.activeCandidateId, 'wf:trigger-alt-x');
      return;
    }
    if (e.key === 'Escape') {
      const insideOverlay = typeof e.composedPath === 'function' && e.composedPath().includes(host);
      if (!insideOverlay && isEventInEditable(e)) return;
      if (handleGlobalEscape()) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      }
    }
  }, true);

  window.addEventListener('beforeunload', (e) => {
    const hasUnsaved = state.annotations.length > 0
      || Boolean(state.summaryNote && state.summaryNote.trim())
      || state.prefStatus !== 'unanswered'
      || hasAnyChoiceDraft(state.choiceDraftsByDim)
      || hasAnyDirtyDraft();
    if (hasUnsaved) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  function replayStandaloneRestoredPreviews() {
    if (isCompareHost || !stylePreviewMgr) return;
    const currentPagePath = sanitizePagePath(window.location);
    for (const ann of state.annotations) {
      const rawTweaks = Array.isArray(ann.styleTweaks) ? ann.styleTweaks : [];
      const validTweaks = rawTweaks.filter((t) => t && validateStyleValue(t.property, t.value) !== null);
      if (validTweaks.length !== rawTweaks.length) {
        if (validTweaks.length > 0) ann.styleTweaks = validTweaks;
        else delete ann.styleTweaks;
      }
      const hasStyle = validTweaks.length > 0;
      const hasText = Boolean(ann.textOverride);
      if (!hasStyle && !hasText) continue;
      // Strict single-page draft replay: only replay preview when pagePath matches AND unique target identity is verified.
      const el = resolveReplayTargetElement(ann, currentPagePath, document, host);
      if (!el) continue;
      if (capture) capture.registerLiveElement(ann.id, el);
      const textNode = hasText ? findSingleEditableTextNode(el) : null;
      const safeTextOverride = hasText && textNode && textNode.nodeValue === ann.textOverride.original
        ? ann.textOverride
        : null;
      stylePreviewMgr.commitSavedPreview({
        id: ann.id,
        el,
        styleTweaks: validTweaks,
        textOverride: safeTextOverride,
        textNode,
        label: describeTargetShort(ann.target),
      });
    }
  }

  const api = {
    version: VERSION,
    show() {
      state.visible = true;
      host.style.display = '';
      renderAll();
    },
    hide() {
      cancelAnchor();
      if (activeDockDragCleanup) activeDockDragCleanup();
      if (activeQuickChoicesDragCleanup) activeQuickChoicesDragCleanup();
      clearToast();
      state.visible = false;
      state.tool = 'browse';
      state.listOpen = false;
      state.summaryOpen = false;
      state.summaryCollapsedForCompare = false;
      state.dirtyGuardOpen = false;
      composerCtrl.close();
      if (moveCardCtrl) moveCardCtrl.close();
      if (capture) capture.syncMaskVisibility();
      if (isCompareHost) postToAllFrames('wf:close-clean-popovers');
      syncTopLayer();
      syncQuickVisibility();
      host.style.display = 'none';
    },
    toggle() {
      if (state.visible) api.hide();
      else api.show();
    },
    focus() {
      api.show();
      const target = shadow.querySelector('textarea, .wf-cta, .wf-tool-btn');
      if (target && typeof target.focus === 'function') target.focus();
    },
    exportRaw() {
      if (hasMissingAttachments()) {
        throw new Error('部分批注包含刷新后丢失的图片占位（missingAttachments），请先重新粘贴或移除缺失图片后再导出。');
      }
      state.batchExportedOrLocked = true;
      saveDraft();
      if (state.lockedForPull && state.lockedPayload) {
        return JSON.parse(JSON.stringify(state.lockedPayload));
      }
      return buildRawPayload();
    },
    lockForPull() {
      if (hasMissingAttachments()) {
        const message = '部分批注包含刷新后丢失的图片占位，请先在对应条目中重新粘贴或移除缺失图片后再锁定。';
        state.deliveryBanner = { kind: 'error', text: message };
        renderAll();
        return {
          ok: false,
          locked: false,
          code: 'missingAttachments',
          message,
        };
      }
      const payload = buildRawPayload();
      const validationErr = validateBatchBeforeDelivery(payload);
      if (validationErr) {
        state.deliveryBanner = { kind: 'error', text: validationErr };
        renderAll();
        return {
          ok: false,
          locked: false,
          code: 'validationError',
          message: validationErr,
        };
      }
      state.lockedForPull = true;
      state.lockedPayload = payload;
      state.batchExportedOrLocked = true;
      state.summaryOpen = false;
      state.summaryCollapsedForCompare = false;
      state.deliveryBanner = null;
      saveDraft();
      renderAll();
      const attCount = payload.annotations.reduce((s, a) => s + a.attachments.length, 0);
      showToast(`本轮已锁定（${payload.annotations.length} 条批注${attCount > 0 ? ` · ${attCount} 张图` : ''}），请回到对话告知 Agent 拉取`);
      return {
        ok: true,
        locked: true,
        idempotencyKey: payload.idempotencyKey,
        source: payload.source,
        annotationCount: payload.annotations.length,
        attachmentCount: attCount,
        lockedAt: new Date().toISOString(),
      };
    },
    getState() {
      const preference = isMulti ? buildPreferencePayload() : null;
      const choiceStats = countAnsweredVisibleDimensions(choices, state.choiceDraftsByDim, preference);
      return {
        version: VERSION,
        mode: state.mode,
        source: state.source,
        visible: state.visible,
        tool: state.tool,
        activeCandidateId: state.activeCandidateId,
        candidates: candidates ? candidates.map((c) => ({ id: c.id, label: c.label })) : null,
        selectionMode: state.selectionMode,
        preference,
        choiceCount: choices ? choices.length : 0,
        choiceAnswerCount: choiceStats.answered,
        annotationCount: state.annotations.length,
        attachmentCount: totalAttachmentCount(),
        summaryOpen: state.summaryOpen,
        summaryCollapsedForCompare: state.summaryCollapsedForCompare,
        compareOriginalMode: state.compareOriginalMode,
        dirtyGuardOpen: state.dirtyGuardOpen,
        hasDirtyDraft: hasAnyDirtyDraft(),
        listOpen: state.listOpen,
        quickChoicesOpen: state.quickChoicesOpen,
        quickChoicesPos: state.quickChoicesPos ? { ...state.quickChoicesPos } : null,
        quickChoicesStepKey: state.quickChoicesStepKey,
        quickChoicesOverview: state.quickChoicesOverview,
        composerOpen: Boolean(composerCtrl.getComposer()),
        moveCardOpen: Boolean(moveCardCtrl && moveCardCtrl.getCard()),
        lockedForPull: state.lockedForPull,
        idempotencyKey: state.idempotencyKey,
        transportKind: getActiveTransport().kind,
        receiverConnected: state.receiver.connected,
        hasMissingAttachments: hasMissingAttachments(),
        pagePath: sanitizePagePath(window.location),
      };
    },
  };

  try {
    Object.defineProperty(window, '__wf', {
      value: api,
      writable: false,
      configurable: true,
      enumerable: false,
    });
  } catch {
    window.__wf = api;
  }
  window.__wfBooting = false;

  let lastFallbackNarrow = !getUseConstructableStyles() && window.innerWidth <= 640;
  window.addEventListener('resize', () => {
    if (state.quickChoicesPos && choicesRoot.firstElementChild) {
      applyQuickChoicesPos(choicesRoot.firstElementChild, state.quickChoicesPos);
    }
    if (getUseConstructableStyles()) return;
    const narrow = window.innerWidth <= 640;
    if (narrow !== lastFallbackNarrow) {
      lastFallbackNarrow = narrow;
      renderAll();
    }
  });

  if (isCompareHost) refreshFrameSourceMap();
  const restored = restoreDraftFromSession(draftStorageKey, state, { candidates, choices });
  if (restored) {
    replayStandaloneRestoredPreviews();
    if (hasMissingAttachments()) {
      showToast('已恢复文字草稿；刷新前的图片附件未保留，请重新粘贴或移除');
    }
  }
  if (isCompareHost) applyCandidateFrameVisibility();
  renderAll();
  if (state.inlinePairing) {
    refreshReceiverHealth();
  }
}
