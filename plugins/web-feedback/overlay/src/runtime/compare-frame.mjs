import { createAnchorHighlighter, locateAnchorInDocument, releaseAnchorSpace } from '../core/anchor.mjs';
import { COMPARE_CHANNEL } from '../core/constants.mjs';
import { createShadowMount, isEventInEditable, isImeEvent } from '../core/dom.mjs';
import { installCompareNavGuard } from '../core/nav-guard.mjs';
import { describeTargetShort } from '../core/snapshot.mjs';
import { createStylePreviewManager } from '../core/style-tweak.mjs';
import { generateUuid, sanitizePagePath } from '../core/utils.mjs';
import { getUseConstructableStyles, h } from '../styles/overlay.css.mjs';
import { createComposerController } from '../ui/composer.mjs';
import { createMoveCardController } from '../ui/move-card.mjs';
import { createCaptureEngine } from './capture.mjs';

export function bootCompareFrame(config) {
  function isFrameActuallyVisible() {
    const frame = window.frameElement;
    const win = frame?.ownerDocument.defaultView;
    if (!win) return false;
    const style = win.getComputedStyle(frame);
    return style.visibility !== 'hidden' && style.pointerEvents !== 'none';
  }

  const { host, stage, topLayer } = createShadowMount({
    frameActive: false,
    isFrameActuallyVisible,
  });
  const candidateId = String(config.candidateId || '');
  const nonce = String(config.nonce || '');

  let currentTool = 'browse';
  let syncedAnnotations = [];
  let syncedBatchStats = { imageCount: 0, estimatedBytes: 0 };

  const bannerEl = h('div', { className: 'wf-mode-banner', hidden: true });
  const dragShieldEl = h('div', { className: 'wf-drag-shield', hidden: true });
  const toastEl = h('div', { className: 'wf-toast', hidden: true, role: 'status', 'aria-live': 'polite' });
  stage.append(bannerEl, dragShieldEl, toastEl);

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
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2400);
  }

  function onEditorOpen() {
    clearToast();
    topLayer.setActiveState({ surfaceActive: true });
    postToHost('wf:clear-toast');
    queueMicrotask(reportAggregateDirty);
  }

  function postToHost(type, extra) {
    try {
      window.parent.postMessage(Object.assign({
        channel: COMPARE_CHANNEL,
        nonce,
        type,
        candidateId,
      }, extra || {}), '*');
    } catch {
      // Ignore cross-frame post failure
    }
  }

  installCompareNavGuard({
    overlayHost: host,
    onBlocked: () => {
      showToast('已拦截跳出当前候选页的链接导航');
    },
  });

  function renderModeBanner() {
    bannerEl.textContent = '';
    const useConstructableStyles = getUseConstructableStyles();
    if (currentTool === 'browse') {
      bannerEl.hidden = true;
      if (!useConstructableStyles) bannerEl.style.display = 'none';
      return;
    }
    const tips = {
      element: '元素点选：点击任意元素（已拦截页面点击）',
      text: '划词批注：拖动选中正文文本',
      area: '框选区域：按住拖拽框选任意区域',
      'move-pick-source': '移动位置：按住源元素拖到目标，或依次点选源和落点',
      'move-pick-dest': '移动位置：请点选落点目标或空白区域',
    };
    bannerEl.hidden = false;
    if (!useConstructableStyles) bannerEl.style.display = 'inline-flex';
    bannerEl.appendChild(h('span', null, tips[currentTool] || ''));
    bannerEl.appendChild(h('button', {
      type: 'button',
      className: 'wf-mode-exit',
      onPointerdown: (e) => { e.preventDefault(); e.stopPropagation(); },
      onMousedown: (e) => { e.preventDefault(); e.stopPropagation(); },
      onClick: () => {
        setLocalTool('browse');
        postToHost('wf:tool-reset');
      },
    }, '退出 (Esc)'));
  }

  let capture;
  const stylePreviewMgr = createStylePreviewManager({
    overlayHost: host,
    onHiddenChange: () => {
      if (capture) capture.scheduleRenderPins();
    },
    onCompareOriginalChange: (enabled) => {
      postToHost('wf:compare-original-changed', { enabled: Boolean(enabled) });
    },
  });

  function reportAggregateDirty() {
    const dirty = Boolean(composerCtrl.isDirty() || moveCardCtrl.isDirty());
    const hasOpen = Boolean(composerCtrl.getComposer() || moveCardCtrl.getCard());
    topLayer.setActiveState({ surfaceActive: hasOpen });
    postToHost('wf:composer-dirty', { dirty, hasOpenComposer: hasOpen });
  }

  const moveCardCtrl = createMoveCardController({
    shadow: stage,
    dragShieldEl,
    onOpen: onEditorOpen,
    onDirtyChange: () => reportAggregateDirty(),
    onVisualChange: () => {
      if (capture) capture.scheduleRenderPins();
    },
    onSave: (data) => {
      if (data.editId) {
        capture.registerMoveElements(data.editId, data.sourceEl, data.destEl);
        postToHost('wf:annotation-update', {
          id: data.editId,
          comment: data.comment,
          attachments: data.attachments || [],
          target: data.target,
          pagePath: sanitizePagePath(window.location),
          viewport: { w: window.innerWidth, h: window.innerHeight },
          styleTweaks: null,
          textOverride: null,
        });
        capture.scheduleRenderPins();
      } else {
        const id = `ann-${generateUuid().slice(0, 8)}`;
        capture.registerMoveElements(id, data.sourceEl, data.destEl);
        const item = {
          id,
          createdAt: new Date().toISOString(),
          pagePath: sanitizePagePath(window.location),
          candidateId,
          viewport: { w: window.innerWidth, h: window.innerHeight },
          target: data.target,
          comment: data.comment,
          attachments: data.attachments || [],
        };
        postToHost('wf:annotation-create', { item });
      }
    },
    onDelete: (delId) => {
      postToHost('wf:annotation-delete', { id: delId });
    },
  });

  const composerCtrl = createComposerController({
    shadow: stage,
    dragShieldEl,
    stylePreviewMgr,
    onOpen: onEditorOpen,
    onShowHover: (el) => capture.showHoverForElement(el),
    onHideHover: () => capture.hideHoverBox(),
    onDirtyChange: () => reportAggregateDirty(),
    onStartMove: ({ sourceEl, sourceSnapshot, comment, attachments }) => {
      moveCardCtrl.close();
      capture.setPendingMoveSource({ el: sourceEl, snapshot: sourceSnapshot, comment, attachments });
      setLocalTool('move-pick-dest');
      postToHost('wf:set-tool-state', { tool: 'move-pick-dest' });
    },
    getExistingBatchImageStats: (excludeEditId) => {
      if (!excludeEditId) return syncedBatchStats;
      const found = syncedAnnotations.find((a) => a.id === excludeEditId);
      if (!found || !Array.isArray(found.attachments)) return syncedBatchStats;
      const subtractCount = found.attachments.filter((a) => !a.missing && a.dataBase64).length;
      const subtractBytes = found.attachments.reduce((acc, a) => acc + (a.dataBase64 ? a.dataBase64.length + 160 : 0), 0);
      return {
        imageCount: Math.max(0, syncedBatchStats.imageCount - subtractCount),
        estimatedBytes: Math.max(0, syncedBatchStats.estimatedBytes - subtractBytes),
      };
    },
    onToast: showToast,
    onSave: (data) => {
      if (data.editId) {
        if (data.targetEl) capture.registerLiveElement(data.editId, data.targetEl);
        stylePreviewMgr.commitSavedPreview({
          id: data.editId,
          el: data.targetEl,
          styleTweaks: data.styleTweaks || [],
          textOverride: data.textOverride || null,
          textNode: data.textNode,
          ghostRect: data.ghostRect,
          label: describeTargetShort(data.target),
        });
        postToHost('wf:annotation-update', {
          id: data.editId,
          comment: data.comment,
          attachments: data.attachments,
          target: data.target,
          pagePath: sanitizePagePath(window.location),
          viewport: { w: window.innerWidth, h: window.innerHeight },
          styleTweaks: data.styleTweaks || null,
          textOverride: data.textOverride || null,
        });
        capture.scheduleRenderPins();
      } else {
        const id = `ann-${generateUuid().slice(0, 8)}`;
        if (data.targetEl) capture.registerLiveElement(id, data.targetEl);
        stylePreviewMgr.commitSavedPreview({
          id,
          el: data.targetEl,
          styleTweaks: data.styleTweaks || [],
          textOverride: data.textOverride || null,
          textNode: data.textNode,
          ghostRect: data.ghostRect,
          label: describeTargetShort(data.target),
        });
        const item = {
          id,
          createdAt: new Date().toISOString(),
          pagePath: sanitizePagePath(window.location),
          candidateId,
          viewport: { w: window.innerWidth, h: window.innerHeight },
          target: data.target,
          comment: data.comment,
          attachments: data.attachments,
          ...(data.styleTweaks && data.styleTweaks.length > 0 ? { styleTweaks: data.styleTweaks } : {}),
          ...(data.textOverride ? { textOverride: data.textOverride } : {}),
        };
        postToHost('wf:annotation-create', { item });
      }
    },
    onDelete: (delId) => {
      stylePreviewMgr.removeSavedPreview(delId);
      postToHost('wf:annotation-delete', { id: delId });
    },
  });

  function setLocalTool(tool) {
    currentTool = tool || 'browse';
    capture.syncMaskVisibility();
    renderModeBanner();
  }

  function hasDirtyEditor() {
    return composerCtrl.isDirty() || moveCardCtrl.isDirty();
  }

  function focusActiveEditor() {
    if (moveCardCtrl.getCard()) moveCardCtrl.focusInput();
    else if (composerCtrl.getComposer()) composerCtrl.focusInput();
  }

  function openAnnotationForEdit(ann, anchorPoint, { autoFocus = true } = {}) {
    if (ann.target && ann.target.kind === 'move') {
      composerCtrl.close();
      const srcEl = capture.resolveAnchorElement(ann);
      const dstEl = capture.resolveMoveDestElement(ann);
      moveCardCtrl.open({
        editId: ann.id,
        candidateId,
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
    moveCardCtrl.close();
    const el = capture.resolveAnchorElement(ann);
    composerCtrl.open({
      editId: ann.id,
      candidateId,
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

  capture = createCaptureEngine({
    host,
    stage,
    topLayer,
    getTool: () => currentTool,
    setTool: (tool) => {
      setLocalTool(tool);
      if (tool === 'browse') postToHost('wf:tool-reset');
      else if (tool === 'move-pick-dest') postToHost('wf:set-tool-state', { tool: 'move-pick-dest' });
    },
    isBrowseCaptureEnabled: () => true,
    getAnnotationsForPins: () => syncedAnnotations.map((a) => ({ ann: a, index: a.index })),
    getHiddenPlaceholders: () => stylePreviewMgr.getHiddenPlaceholders(),
    getActiveMoveCard: () => moveCardCtrl.getCard(),
    onOpenNewComposer: (opts) => {
      if (hasDirtyEditor()) {
        showToast('当前方案有未保存批注，请先保存或取消');
        focusActiveEditor();
        return;
      }
      moveCardCtrl.close();
      // Unique element ownership: re-picking an element with existing tweaks edits that annotation directly.
      if (opts.targetEl) {
        const ownerId = stylePreviewMgr.getOwnerAnnotationId(opts.targetEl);
        if (ownerId) {
          const ownedAnn = syncedAnnotations.find((a) => a.id === ownerId);
          if (ownedAnn) {
            openAnnotationForEdit(ownedAnn, opts.anchorPoint, { autoFocus: opts.autoFocus !== false });
            return;
          }
        }
      }
      composerCtrl.open(Object.assign({ candidateId }, opts));
    },
    onCompleteMove: (moveOpts) => {
      if (hasDirtyEditor()) {
        showToast('当前方案有未保存批注，请先保存或取消');
        focusActiveEditor();
        return;
      }
      composerCtrl.close();
      moveCardCtrl.open(Object.assign({ candidateId }, moveOpts));
    },
    onEditAnnotation: (ann, anchorPoint) => {
      if (hasDirtyEditor()) {
        showToast('当前方案有未保存批注，请先保存或取消');
        focusActiveEditor();
        return;
      }
      openAnnotationForEdit(ann, anchorPoint);
    },
    onRestoreHiddenPlaceholder: (item) => {
      if (item.isDraft) {
        composerCtrl.restoreDraftDisplay();
      } else {
        postToHost('wf:annotation-restore-visible', { id: item.id });
      }
    },
    onToast: showToast,
  });

  const highlightAnchor = createAnchorHighlighter(stage, capture);
  let anchorRequestId = null;
  function cancelAnchor() {
    anchorRequestId = null;
    highlightAnchor(null);
  }
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent) return;
    const msg = e.data;
    if (!msg || typeof msg !== 'object' || msg.channel !== COMPARE_CHANNEL || msg.nonce !== nonce) return;
    if (msg.type === 'wf:set-frame-active') {
      topLayer.setActiveState({ frameActive: msg.active === true });
      if (!msg.active) cancelAnchor();
    } else if (msg.type === 'wf:release-anchor-space') {
      cancelAnchor();
      releaseAnchorSpace(document);
    } else if (msg.type === 'wf:locate-anchor') {
      const { requestId, anchor, deadline } = msg;
      if (typeof requestId !== 'string' || typeof anchor !== 'string' || !Number.isFinite(deadline)) return;
      anchorRequestId = requestId;
      const isStale = () => anchorRequestId !== requestId || Date.now() >= deadline || !isFrameActuallyVisible();
      locateAnchorInDocument(document, window, host, anchor, isStale, {
        avoidTopPx: msg.avoidTopPx,
        avoidBottomPx: msg.avoidBottomPx,
      }).then(({ found, visible, element, targetRect }) => {
        if (isStale()) return;
        highlightAnchor(element);
        postToHost('wf:locate-anchor-result', { requestId, anchor, found, visible, targetRect });
      });
    } else if (msg.type === 'wf:set-tool') {
      cancelAnchor();
      const nextTool = msg.tool || 'browse';
      if (nextTool !== 'browse') {
        if (composerCtrl.getComposer() && !composerCtrl.isDirty()) composerCtrl.close();
        if (moveCardCtrl.getCard() && !moveCardCtrl.isDirty()) moveCardCtrl.close();
      }
      setLocalTool(nextTool);
    } else if (msg.type === 'wf:sync-annotations') {
      syncedAnnotations = Array.isArray(msg.annotations) ? msg.annotations : [];
      if (msg.batchStats && typeof msg.batchStats === 'object') {
        syncedBatchStats = {
          imageCount: Number(msg.batchStats.imageCount) || 0,
          estimatedBytes: Number(msg.batchStats.estimatedBytes) || 0,
        };
      }
      stylePreviewMgr.syncSavedAnnotations(syncedAnnotations, (ann) => capture.resolveAnchorElement(ann));
      capture.renderPins();
    } else if (msg.type === 'wf:set-compare-original') {
      stylePreviewMgr.setCompareOriginal(Boolean(msg.enabled));
      capture.renderPins();
    } else if (msg.type === 'wf:locate-annotation') {
      const found = syncedAnnotations.find((a) => a.id === msg.id);
      if (!found) return;
      if (!composerCtrl.isDirty()) composerCtrl.close();
      if (!moveCardCtrl.isDirty()) moveCardCtrl.close();
      const el = capture.resolveAnchorElement(found);
      if (el) {
        try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
        capture.showHoverForElement(el);
        setTimeout(() => {
          if (!composerCtrl.getComposer() && !moveCardCtrl.getCard() && currentTool !== 'element') capture.hideHoverBox();
        }, 1400);
      } else if (found.target && found.target.kind === 'area' && found.target.scroll) {
        window.scrollTo({
          top: Math.max(0, found.target.scroll.y),
          left: Math.max(0, found.target.scroll.x),
          behavior: 'smooth',
        });
      } else if (found.target && found.target.rect) {
        capture.showHoverForRect(found.target.rect, describeTargetShort(found.target));
        setTimeout(() => {
          if (!composerCtrl.getComposer() && !moveCardCtrl.getCard() && currentTool !== 'element') capture.hideHoverBox();
        }, 1400);
      }
      capture.scheduleRenderPins();
    } else if (msg.type === 'wf:open-annotation') {
      if (hasDirtyEditor()) {
        showToast('当前方案有未保存批注，请先保存或取消');
        focusActiveEditor();
        return;
      }
      const found = syncedAnnotations.find((a) => a.id === msg.id);
      if (!found) return;
      const el = capture.resolveAnchorElement(found);
      if (el) {
        try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
        const r = el.getBoundingClientRect();
        openAnnotationForEdit(found, { x: r.left + r.width / 2, y: r.bottom + 8 });
      } else {
        if (found.target && found.target.kind === 'area' && found.target.scroll) {
          window.scrollTo({ top: Math.max(0, found.target.scroll.y), left: Math.max(0, found.target.scroll.x), behavior: 'smooth' });
        }
        openAnnotationForEdit(found, { x: window.innerWidth / 2, y: 180 });
      }
    } else if (msg.type === 'wf:trigger-alt-x') {
      capture.triggerBrowseAltX();
    } else if (msg.type === 'wf:close-editor-if-id') {
      if (composerCtrl.getComposer() && composerCtrl.getComposer().editId === msg.id) {
        if (msg.preserveDirtyHidden && composerCtrl.isDirty()) {
          stylePreviewMgr.removeSavedPreview(msg.id);
          composerCtrl.detachDeletedHiddenRecord();
          reportAggregateDirty();
        } else {
          composerCtrl.close();
        }
      }
      if (moveCardCtrl.getCard() && moveCardCtrl.getCard().editId === msg.id) {
        moveCardCtrl.close();
      }
    } else if (msg.type === 'wf:restore-editor-display-if-id') {
      if (composerCtrl.getComposer() && composerCtrl.getComposer().editId === msg.id) {
        composerCtrl.restoreDraftDisplay({ syncBaseline: Boolean(msg.syncBaseline) });
      }
    } else if (msg.type === 'wf:remap-annotation-id') {
      capture.remapAnnotationId(msg.fromId, msg.toId);
      stylePreviewMgr.remapSavedId(msg.fromId, msg.toId);
    } else if (msg.type === 'wf:focus-composer') {
      focusActiveEditor();
    } else if (msg.type === 'wf:close-clean-popovers') {
      cancelAnchor();
      if (composerCtrl.getComposer() && !composerCtrl.isDirty()) composerCtrl.close();
      if (moveCardCtrl.getCard() && !moveCardCtrl.isDirty()) moveCardCtrl.close();
      setLocalTool('browse');
    } else if (msg.type === 'wf:discard-composer' || msg.type === 'wf:close-popovers') {
      composerCtrl.close();
      moveCardCtrl.close();
      setLocalTool('browse');
    }
  });

  window.addEventListener('keydown', (e) => {
    if (isImeEvent(e)) return;
    if (e.key === 'Escape') {
      const insideOverlay = typeof e.composedPath === 'function' && e.composedPath().includes(host);
      if (!insideOverlay && isEventInEditable(e)) return;
      if (moveCardCtrl.getCard()) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
        moveCardCtrl.close();
        return;
      }
      if (composerCtrl.getComposer()) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
        composerCtrl.close();
        return;
      }
      if (currentTool !== 'browse') {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
        setLocalTool('browse');
        postToHost('wf:tool-reset');
        return;
      }
      postToHost('wf:shortcut', { key: 'Escape' });
    }
  }, true);

  postToHost('wf:frame-ready');
}
