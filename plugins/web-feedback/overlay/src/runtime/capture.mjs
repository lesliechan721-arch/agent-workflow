import {
  extractSafeText,
  extractSafeTextFromRange,
  findContainerLabel,
  findSourceRef,
  isEventInEditable,
  isImeEvent,
  isInsideFormOrPassword,
  isRegionFallbackElement,
  promoteDecorativeTarget,
  rangeIntersectsFormOrEditable,
} from '../core/dom.mjs';
import { computeMoveCurveGeometry, isInvalidMovePair } from '../core/move-intent.mjs';
import { describeTargetShort, snapshotElement } from '../core/snapshot.mjs';
import { kindLabel, takeFirstCodePoints, takeLastCodePoints } from '../core/utils.mjs';
import { getUseConstructableStyles, h, svgIcon } from '../styles/overlay.css.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  }
  return el;
}

function rectFromSnapshot(snap, liveEl) {
  if (liveEl && liveEl.isConnected && typeof liveEl.getBoundingClientRect === 'function') {
    const r = liveEl.getBoundingClientRect();
    if (r.width > 0 || r.height > 0) {
      return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
    }
  }
  if (snap && snap.rect && (snap.rect.w > 0 || snap.rect.h > 0)) {
    const sx = (snap.scroll && Number.isFinite(snap.scroll.x)) ? snap.scroll.x - window.scrollX : 0;
    const sy = (snap.scroll && Number.isFinite(snap.scroll.y)) ? snap.scroll.y - window.scrollY : 0;
    const left = snap.rect.x + sx;
    const top = snap.rect.y + sy;
    return { left, top, width: snap.rect.w, height: snap.rect.h, right: left + snap.rect.w, bottom: top + snap.rect.h };
  }
  return null;
}

function makeEmptyAreaTarget(point) {
  const w = 36;
  const hVal = 24;
  return {
    kind: 'area',
    precision: 'area',
    rect: {
      x: Math.round(point.x - w / 2),
      y: Math.round(point.y - hVal / 2),
      w,
      h: hVal,
    },
    scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
  };
}

export function createCaptureEngine(ctx) {
  const {
    host,
    stage,
    topLayer,
    getTool,
    setTool,
    isBrowseCaptureEnabled = () => true,
    getAnnotationsForPins,
    getHiddenPlaceholders = () => [],
    getActiveMoveCard = () => null,
    onOpenNewComposer,
    onCompleteMove,
    onEditAnnotation,
    onRestoreHiddenPlaceholder,
    onToast,
  } = ctx;

  const moveSvg = svgEl('svg', { class: 'wf-move-svg', 'aria-hidden': 'true' });
  const svgDefs = svgEl('defs');
  const marker = svgEl('marker', {
    id: 'wf-move-arrow',
    viewBox: '0 0 10 10',
    refX: '7',
    refY: '5',
    markerWidth: '6',
    markerHeight: '6',
    orient: 'auto-start-reverse',
  });
  marker.appendChild(svgEl('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: '#2563eb' }));
  svgDefs.appendChild(marker);
  const svgLayerGroup = svgEl('g');
  moveSvg.appendChild(svgDefs);
  moveSvg.appendChild(svgLayerGroup);

  const pinsLayer = h('div', { className: 'wf-pins-layer' });
  const hoverBox = h('div', { className: 'wf-hover-box', hidden: true }, [
    h('span', { className: 'wf-hover-label' }),
  ]);
  const hoverLabel = hoverBox.firstChild;

  const captureMask = h('div', { className: 'wf-capture-mask', hidden: true });
  const areaRectEl = h('div', { className: 'wf-area-rect', hidden: true }, [
    h('span', { className: 'wf-area-dim' }),
  ]);
  const areaDimEl = areaRectEl.firstChild;

  stage.append(moveSvg, pinsLayer, hoverBox, captureMask, areaRectEl);

  const liveElements = new Map();
  const moveElements = new Map(); // annId -> { sourceEl, destEl }
  let currentHoveredEl = null;
  let lastPointer = null;
  let dragStart = null;
  let pendingMoveSource = null; // { el, snapshot, comment, dragOrigin }
  let moveDragging = false;
  let moveHoverDest = null; // { el, snapshot, point }
  let pinRaf = 0;
  let pendingMaskRelease = false;
  let releaseMaskTimer = 0;
  let releaseWindowCleanup = null;
  let altClickSwallowCleanup = null;

  function finishPendingMaskRelease() {
    clearTimeout(releaseMaskTimer);
    releaseMaskTimer = 0;
    if (releaseWindowCleanup) {
      const fn = releaseWindowCleanup;
      releaseWindowCleanup = null;
      fn();
    }
    if (pendingMaskRelease) {
      pendingMaskRelease = false;
      syncMaskVisibility();
    }
  }

  function schedulePendingMaskRelease() {
    clearTimeout(releaseMaskTimer);
    releaseMaskTimer = setTimeout(() => {
      finishPendingMaskRelease();
    }, 0);
  }

  function armPendingMaskRelease(pointerId) {
    finishPendingMaskRelease();
    pendingMaskRelease = true;
    captureMask.hidden = false;
    captureMask.classList.remove('is-area');
    try {
      if (typeof captureMask.setPointerCapture === 'function' && Number.isFinite(pointerId)) {
        captureMask.setPointerCapture(pointerId);
      }
    } catch {
      // Ignore
    }
    const onWinEnd = (ev) => {
      if (ev && Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) return;
      schedulePendingMaskRelease();
    };
    const onWinMouseUp = () => schedulePendingMaskRelease();
    const onWinBlur = () => finishPendingMaskRelease();
    window.addEventListener('pointerup', onWinEnd, true);
    window.addEventListener('pointercancel', onWinEnd, true);
    window.addEventListener('mouseup', onWinMouseUp, true);
    window.addEventListener('blur', onWinBlur);
    releaseWindowCleanup = () => {
      window.removeEventListener('pointerup', onWinEnd, true);
      window.removeEventListener('pointercancel', onWinEnd, true);
      window.removeEventListener('mouseup', onWinMouseUp, true);
      window.removeEventListener('blur', onWinBlur);
      try {
        if (typeof captureMask.releasePointerCapture === 'function' && Number.isFinite(pointerId)) {
          if (typeof captureMask.hasPointerCapture !== 'function' || captureMask.hasPointerCapture(pointerId)) {
            captureMask.releasePointerCapture(pointerId);
          }
        }
      } catch {
        // Ignore
      }
    };
  }

  function armAltClickSwallow(pointerId) {
    if (altClickSwallowCleanup) altClickSwallowCleanup();
    let timer = 0;
    const stopAll = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
    };
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('mousedown', stopAll, true);
      window.removeEventListener('pointerup', onEnd, true);
      window.removeEventListener('pointercancel', onEnd, true);
      window.removeEventListener('mouseup', onMouseUp, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('blur', cleanup);
      if (altClickSwallowCleanup === cleanup) altClickSwallowCleanup = null;
    };
    const scheduleCleanup = (delayMs) => {
      clearTimeout(timer);
      timer = setTimeout(cleanup, delayMs);
    };
    const onEnd = (ev) => {
      if (Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) return;
      stopAll(ev);
      scheduleCleanup(120);
    };
    const onMouseUp = (ev) => {
      stopAll(ev);
      scheduleCleanup(120);
    };
    const onClick = (ev) => {
      stopAll(ev);
      cleanup();
    };
    window.addEventListener('mousedown', stopAll, true);
    window.addEventListener('pointerup', onEnd, true);
    window.addEventListener('pointercancel', onEnd, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('blur', cleanup);
    timer = setTimeout(cleanup, 600);
    altClickSwallowCleanup = cleanup;
  }

  function drillIntoOpenShadow(el, x, y) {
    let cur = el;
    while (cur && cur.shadowRoot && cur !== host) {
      const inner = cur.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === cur) break;
      cur = inner;
    }
    return cur;
  }

  function probeElementAt(x, y) {
    if (captureMask.hidden) {
      const direct = document.elementFromPoint(x, y);
      if (direct && direct !== host && !host.contains(direct)) {
        return drillIntoOpenShadow(direct, x, y);
      }
    }
    const el = topLayer.probeThrough(() => drillIntoOpenShadow(document.elementFromPoint(x, y), x, y));
    if (!el || el === host || host.contains(el)) return null;
    return el;
  }

  function isEmptyBackgroundElement(el) {
    if (!el) return true;
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'HTML' || tag === 'BODY') return true;
    return false;
  }

  function showHoverForElement(el, prefixText = '') {
    if (!el || !el.getBoundingClientRect) {
      hideHoverBox();
      return;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) {
      hideHoverBox();
      return;
    }
    hoverBox.hidden = false;
    hoverBox.style.left = `${Math.round(r.left)}px`;
    hoverBox.style.top = `${Math.round(r.top)}px`;
    hoverBox.style.width = `${Math.round(r.width)}px`;
    hoverBox.style.height = `${Math.round(r.height)}px`;
    const fallback = isRegionFallbackElement(el);
    const tag = el.tagName.toLowerCase();
    const snippet = extractSafeText(el, 24);
    hoverLabel.textContent = `${prefixText}${tag}${snippet ? ` · ${snippet}` : ''}${fallback ? ' [区域降级]' : ''}`;
    hoverLabel.style.top = r.top < 28 ? `${Math.round(r.height) + 2}px` : '-24px';
  }

  function showHoverForRect(r, labelText) {
    if (!r || (r.w <= 0 && r.h <= 0)) {
      hideHoverBox();
      return;
    }
    hoverBox.hidden = false;
    hoverBox.style.left = `${Math.round(r.x)}px`;
    hoverBox.style.top = `${Math.round(r.y)}px`;
    hoverBox.style.width = `${Math.round(r.w)}px`;
    hoverBox.style.height = `${Math.round(r.h)}px`;
    hoverLabel.textContent = labelText || '';
    hoverLabel.style.top = r.y < 28 ? `${Math.round(r.h) + 2}px` : '-24px';
  }

  function hideHoverBox() {
    hoverBox.hidden = true;
    currentHoveredEl = null;
    if (pendingMaskRelease) finishPendingMaskRelease();
  }

  function clearPendingMove() {
    pendingMoveSource = null;
    moveDragging = false;
    moveHoverDest = null;
    scheduleRenderPins();
  }

  function setPendingMoveSource({ el, snapshot, comment = '', attachments = [] }) {
    pendingMoveSource = {
      el,
      snapshot,
      comment,
      attachments: Array.isArray(attachments) ? attachments.map((a) => ({ ...a })) : [],
      dragOrigin: null,
    };
    moveDragging = false;
    moveHoverDest = null;
    scheduleRenderPins();
  }

  function syncMaskVisibility() {
    const tool = getTool();
    if (tool === 'element' || tool === 'move-pick-source' || tool === 'move-pick-dest') {
      if (pendingMaskRelease) finishPendingMaskRelease();
      captureMask.hidden = false;
      captureMask.classList.remove('is-area');
      areaRectEl.hidden = true;
      if (tool !== 'move-pick-dest' && tool !== 'move-pick-source') {
        clearPendingMove();
      } else if (tool === 'move-pick-source') {
        pendingMoveSource = null;
        moveDragging = false;
        moveHoverDest = null;
      }
      scheduleRenderPins();
    } else if (tool === 'area') {
      if (pendingMaskRelease) finishPendingMaskRelease();
      captureMask.hidden = false;
      captureMask.classList.add('is-area');
      clearPendingMove();
      hideHoverBox();
    } else {
      if (!pendingMaskRelease) {
        captureMask.hidden = true;
      }
      captureMask.classList.remove('is-area');
      areaRectEl.hidden = true;
      dragStart = null;
      clearPendingMove();
      if (!pendingMaskRelease) hideHoverBox();
    }
  }

  function captureElementAtPoint(point, { autoFocus = true, viaMask = false, pointerId } = {}) {
    const rawEl = probeElementAt(point.x, point.y);
    const targetEl = promoteDecorativeTarget(rawEl) || rawEl;
    if (!targetEl) return false;
    const snapshot = snapshotElement(targetEl, point, 0);
    if (viaMask) {
      armPendingMaskRelease(pointerId);
      setTool('browse');
    }
    showHoverForElement(targetEl);
    onOpenNewComposer({
      target: snapshot,
      targetEl,
      elStack: [targetEl],
      point,
      autoFocus,
      anchorPoint: {
        x: Math.min(window.innerWidth - 20, Math.max(20, snapshot.rect.x + snapshot.rect.w / 2)),
        y: snapshot.rect.y + snapshot.rect.h + 8,
      },
    });
    return true;
  }

  function finalizeMoveDestination(point, pointerId) {
    if (!pendingMoveSource) return false;
    const rawEl = probeElementAt(point.x, point.y);
    const promoted = rawEl ? (promoteDecorativeTarget(rawEl) || rawEl) : null;

    let destEl = null;
    let destSnapshot = null;

    if (!promoted || isEmptyBackgroundElement(promoted) || isRegionFallbackElement(promoted)) {
      // Downgrade empty/non-locatable target to AreaTarget -> "移到此区域"
      // Still block if pointer is directly inside sourceEl's own box & shadow-including DOM subtree.
      if (promoted && pendingMoveSource.el) {
        const check = isInvalidMovePair(pendingMoveSource.el, promoted);
        if (check.invalid) {
          onToast(check.reason);
          if (getTool() !== 'move-pick-dest') setTool('move-pick-dest');
          return false;
        }
      }
      destEl = null;
      destSnapshot = makeEmptyAreaTarget(point);
    } else {
      const check = isInvalidMovePair(pendingMoveSource.el, promoted);
      if (check.invalid) {
        onToast(check.reason);
        if (getTool() !== 'move-pick-dest') setTool('move-pick-dest');
        return false;
      }
      destEl = promoted;
      destSnapshot = snapshotElement(promoted, point, 0);
    }

    const src = pendingMoveSource;
    pendingMoveSource = null;
    moveDragging = false;
    moveHoverDest = null;
    armPendingMaskRelease(pointerId);
    setTool('browse');
    schedulePendingMaskRelease();
    if (onCompleteMove) {
      onCompleteMove({
        sourceEl: src.el,
        sourceSnapshot: src.snapshot,
        destEl,
        destSnapshot,
        comment: src.comment || '',
        attachments: src.attachments || [],
        anchorPoint: { x: point.x, y: point.y + 12 },
      });
    }
    scheduleRenderPins();
    return true;
  }

  function triggerBrowseAltX() {
    if (getTool() !== 'browse' || !isBrowseCaptureEnabled()) return false;
    if (isImeEvent(null) || isEventInEditable(null)) return false;
    if (!lastPointer) {
      onToast('请先将鼠标停在目标元素上再按 Alt+X');
      return false;
    }
    return captureElementAtPoint({ x: lastPointer.x, y: lastPointer.y }, { autoFocus: false, viaMask: false });
  }

  // Passive pointer tracker for browse-mode Alt+X zero-click hover capture.
  window.addEventListener('pointermove', (e) => {
    lastPointer = { x: e.clientX, y: e.clientY };
  }, { capture: true, passive: true });
  window.addEventListener('mousemove', (e) => {
    lastPointer = { x: e.clientX, y: e.clientY };
  }, { capture: true, passive: true });

  // Browse-mode Alt+X (e.code === 'KeyX'): zero-click hover capture without stealing focus or dismissing popovers.
  window.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.code !== 'KeyX') return;
    if (getTool() !== 'browse' || !isBrowseCaptureEnabled()) return;
    if (isImeEvent(e) || isEventInEditable(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    triggerBrowseAltX();
  }, true);

  // Browse-mode Alt+Click: intercept full pointer/mouse/click gesture in window capture phase without stealing focus.
  window.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (getTool() !== 'browse' || !isBrowseCaptureEnabled()) return;
    if (isImeEvent(e) || isEventInEditable(e)) return;
    if (e.target && (e.target === host || host.contains(e.target))) return;
    if (typeof e.composedPath === 'function' && e.composedPath().includes(host)) return;

    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    lastPointer = { x: e.clientX, y: e.clientY };
    armAltClickSwallow(e.pointerId);
    captureElementAtPoint({ x: e.clientX, y: e.clientY }, { autoFocus: false, viaMask: false });
  }, true);

  function onMaskPointer(type, handle) {
    captureMask.addEventListener(type, handle);
    // Native page modals make the mask inert. Light-dismiss protection can also
    // retarget move/up to a page popup, bypassing the mask's own listeners.
    window.addEventListener(type, (event) => {
      if (captureMask.hidden || event.composedPath().includes(stage)) return;
      if (!topLayer.isCaptureInert() && !topLayer.isBridgedPick(event)) return;
      event.stopPropagation();
      handle(event);
    }, true);
  }

  onMaskPointer('pointermove', (e) => {
    const tool = getTool();
    lastPointer = { x: e.clientX, y: e.clientY };
    if (tool === 'element') {
      const rawEl = probeElementAt(e.clientX, e.clientY);
      const promoted = promoteDecorativeTarget(rawEl);
      currentHoveredEl = promoted;
      if (promoted) showHoverForElement(promoted);
      else hideHoverBox();
    } else if (tool === 'move-pick-source') {
      if (pendingMoveSource && pendingMoveSource.dragOrigin) {
        const dist = Math.hypot(e.clientX - pendingMoveSource.dragOrigin.x, e.clientY - pendingMoveSource.dragOrigin.y);
        if (dist >= 8) moveDragging = true;
      }
      const rawEl = probeElementAt(e.clientX, e.clientY);
      const promoted = promoteDecorativeTarget(rawEl) || rawEl;
      if (moveDragging && pendingMoveSource) {
        if (promoted && !isEmptyBackgroundElement(promoted) && !isInvalidMovePair(pendingMoveSource.el, promoted).invalid) {
          moveHoverDest = { el: promoted, snapshot: snapshotElement(promoted, lastPointer, 0), point: lastPointer };
          showHoverForElement(promoted, '落点：');
        } else {
          moveHoverDest = { el: null, snapshot: null, point: lastPointer };
          hideHoverBox();
        }
        scheduleRenderPins();
      } else if (promoted && !isEmptyBackgroundElement(promoted)) {
        showHoverForElement(promoted, '移动源：');
      } else {
        hideHoverBox();
      }
    } else if (tool === 'move-pick-dest' && pendingMoveSource) {
      const rawEl = probeElementAt(e.clientX, e.clientY);
      const promoted = promoteDecorativeTarget(rawEl) || rawEl;
      if (promoted && !isEmptyBackgroundElement(promoted) && !isInvalidMovePair(pendingMoveSource.el, promoted).invalid) {
        moveHoverDest = { el: promoted, snapshot: snapshotElement(promoted, lastPointer, 0), point: lastPointer };
        showHoverForElement(promoted, '落点：');
      } else {
        moveHoverDest = { el: null, snapshot: null, point: lastPointer };
        hideHoverBox();
      }
      scheduleRenderPins();
    } else if (tool === 'area' && dragStart) {
      const x = Math.min(dragStart.x, e.clientX);
      const y = Math.min(dragStart.y, e.clientY);
      const w = Math.abs(e.clientX - dragStart.x);
      const hVal = Math.abs(e.clientY - dragStart.y);
      areaRectEl.hidden = false;
      areaRectEl.style.left = `${Math.round(x)}px`;
      areaRectEl.style.top = `${Math.round(y)}px`;
      areaRectEl.style.width = `${Math.round(w)}px`;
      areaRectEl.style.height = `${Math.round(hVal)}px`;
      areaDimEl.textContent = `${Math.round(w)} × ${Math.round(hVal)} px`;
    }
  });

  onMaskPointer('pointerdown', (e) => {
    if (e.button !== 0) return;
    const tool = getTool();
    if (tool === 'element') {
      e.preventDefault();
      e.stopPropagation();
      captureElementAtPoint({ x: e.clientX, y: e.clientY }, {
        autoFocus: true,
        viaMask: true,
        pointerId: topLayer.isBridgedPick(e) ? undefined : e.pointerId,
      });
    } else if (tool === 'move-pick-source') {
      e.preventDefault();
      e.stopPropagation();
      const rawEl = probeElementAt(e.clientX, e.clientY);
      const sourceEl = promoteDecorativeTarget(rawEl) || rawEl;
      if (!sourceEl || isEmptyBackgroundElement(sourceEl)) {
        onToast('请点击或按住一个具体的页面元素作为移动源');
        return;
      }
      if (isRegionFallbackElement(sourceEl)) {
        onToast('跨源框架、画布或封闭组件不支持元素移动标注，可用框选批注');
        return;
      }
      const pt = { x: e.clientX, y: e.clientY };
      pendingMoveSource = {
        el: sourceEl,
        snapshot: snapshotElement(sourceEl, pt, 0),
        comment: '',
        dragOrigin: pt,
      };
      moveDragging = false;
      moveHoverDest = { el: null, snapshot: null, point: pt };
      scheduleRenderPins();
    } else if (tool === 'move-pick-dest') {
      e.preventDefault();
      e.stopPropagation();
      finalizeMoveDestination({ x: e.clientX, y: e.clientY }, topLayer.isBridgedPick(e) ? undefined : e.pointerId);
    } else if (tool === 'area') {
      e.preventDefault();
      e.stopPropagation();
      dragStart = { x: e.clientX, y: e.clientY };
      areaRectEl.hidden = true;
    }
  });

  onMaskPointer('pointerup', (e) => {
    if (pendingMaskRelease) {
      e.preventDefault();
      e.stopPropagation();
      schedulePendingMaskRelease();
      return;
    }
    const tool = getTool();
    if (tool === 'move-pick-source' && pendingMoveSource) {
      e.preventDefault();
      e.stopPropagation();
      const pt = { x: e.clientX, y: e.clientY };
      const origin = pendingMoveSource.dragOrigin;
      const dist = origin ? Math.hypot(pt.x - origin.x, pt.y - origin.y) : 0;
      pendingMoveSource.dragOrigin = null;
      if (moveDragging || dist >= 8) {
        moveDragging = false;
        finalizeMoveDestination(pt, e.pointerId);
      } else {
        // Two-click mode: transition to move-pick-dest preserving pendingMoveSource!
        setTool('move-pick-dest');
        scheduleRenderPins();
      }
      return;
    }
    if (tool !== 'area' || !dragStart) return;
    e.preventDefault();
    e.stopPropagation();
    const x = Math.min(dragStart.x, e.clientX);
    const y = Math.min(dragStart.y, e.clientY);
    const w = Math.abs(e.clientX - dragStart.x);
    const hVal = Math.abs(e.clientY - dragStart.y);
    dragStart = null;
    areaRectEl.hidden = true;
    if (w < 8 || hVal < 8) {
      onToast('框选区域过小，请按住并拖动至少 8×8 px');
      return;
    }
    const target = {
      kind: 'area',
      precision: 'area',
      rect: { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(hVal) },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
    };
    armPendingMaskRelease(e.pointerId);
    setTool('browse');
    schedulePendingMaskRelease();
    onOpenNewComposer({
      target,
      targetEl: null,
      elStack: [],
      autoFocus: true,
      anchorPoint: { x: x + w / 2, y: y + hVal + 8 },
    });
  });

  for (const evType of ['mousedown', 'mouseup', 'click']) {
    captureMask.addEventListener(evType, (e) => {
      if (!captureMask.hidden) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
  }

  function handleTextSelectionCapture(e) {
    if (getTool() !== 'text') return;
    if (e && e.target && (e.target === host || host.contains(e.target))) return;
    if (e && typeof e.composedPath === 'function' && e.composedPath().includes(host)) return;
    if (isEventInEditable(e)) {
      onToast('出于隐私保护，划词批注不采集表单或密码输入框内容');
      return;
    }
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    if (isInsideFormOrPassword(sel.anchorNode) || isInsideFormOrPassword(sel.focusNode)) {
      onToast('出于隐私保护，划词批注不采集表单或密码输入框内容');
      return;
    }
    for (let i = 0; i < sel.rangeCount; i++) {
      const checkRange = sel.getRangeAt(i);
      if (rangeIntersectsFormOrEditable(checkRange)) {
        onToast('出于隐私保护，划词批注不采集表单或密码输入框内容');
        return;
      }
    }
    const rawSel = sel.toString();
    const quote = rawSel.trim();
    if (!quote) return;

    const range = sel.getRangeAt(0);
    const commonEl = range.commonAncestorContainer.nodeType === 1
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
    if (!commonEl || host.contains(commonEl) || isInsideFormOrPassword(commonEl)) return;

    const r = range.getBoundingClientRect();
    let prefix = '';
    let suffix = '';
    try {
      const block = commonEl.closest ? (commonEl.closest('p,li,td,th,article,section,div,blockquote') || commonEl) : commonEl;
      const preRange = document.createRange();
      preRange.selectNodeContents(block);
      preRange.setEnd(range.startContainer, range.startOffset);
      const postRange = document.createRange();
      postRange.selectNodeContents(block);
      postRange.setStart(range.endContainer, range.endOffset);
      const leadWs = (rawSel.match(/^\s*/) || [''])[0];
      const trailWs = (rawSel.match(/\s*$/) || [''])[0];
      const preRaw = (extractSafeTextFromRange(block, preRange, host) + leadWs)
        .replace(/\s+/g, ' ')
        .replace(/^\s+/, '');
      const postRaw = (trailWs + extractSafeTextFromRange(block, postRange, host))
        .replace(/\s+/g, ' ')
        .replace(/\s+$/, '');
      prefix = takeLastCodePoints(preRaw, 40);
      suffix = takeFirstCodePoints(postRaw, 40);
    } catch {
      // Ignore
    }

    const target = {
      kind: 'text',
      precision: 'text',
      quote,
      prefix,
      suffix,
      containerLabel: findContainerLabel(commonEl),
      sourceRef: findSourceRef(commonEl),
      rect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
      },
    };

    setTool('browse');
    onOpenNewComposer({
      target,
      targetEl: commonEl,
      elStack: [],
      autoFocus: true,
      anchorPoint: {
        x: r.left + r.width / 2,
        y: r.bottom + 8,
      },
    });
  }

  document.addEventListener('mouseup', handleTextSelectionCapture, false);

  function resolveElementByHint(snap, live) {
    if (live && live.isConnected) return live;
    if (snap && snap.kind === 'element' && snap.selectorHint) {
      try {
        const found = document.querySelector(snap.selectorHint);
        if (found && found !== host && !host.contains(found)) return found;
      } catch {
        // Ignore
      }
    }
    return null;
  }

  function resolveAnchorElement(ann) {
    if (ann.target && ann.target.kind === 'move') {
      const pair = moveElements.get(ann.id);
      const el = resolveElementByHint(ann.target.source, pair && pair.sourceEl);
      if (el) {
        moveElements.set(ann.id, { sourceEl: el, destEl: pair ? pair.destEl : null });
      }
      return el;
    }
    const live = liveElements.get(ann.id);
    if (live && live.isConnected) return live;
    if (ann.target && ann.target.kind === 'element' && ann.target.selectorHint) {
      try {
        const found = document.querySelector(ann.target.selectorHint);
        if (found && found !== host && !host.contains(found)) {
          return found;
        }
      } catch {
        // Ignore
      }
    }
    return null;
  }

  function resolveMoveDestElement(ann) {
    if (!ann || !ann.target || ann.target.kind !== 'move' || ann.target.destination.kind !== 'element') return null;
    const pair = moveElements.get(ann.id);
    const el = resolveElementByHint(ann.target.destination, pair && pair.destEl);
    if (el) {
      moveElements.set(ann.id, { sourceEl: pair ? pair.sourceEl : null, destEl: el });
    }
    return el;
  }

  function appendSvgMoveArt(srcRect, dstRect, relation, { live = false } = {}) {
    if (!srcRect || !dstRect) return;
    const color = '#2563eb';
    // Dashed source outline
    svgLayerGroup.appendChild(svgEl('rect', {
      x: Math.round(srcRect.left - 2),
      y: Math.round(srcRect.top - 2),
      width: Math.round(srcRect.width + 4),
      height: Math.round(srcRect.height + 4),
      rx: 6,
      fill: color,
      'fill-opacity': '0.05',
      stroke: color,
      'stroke-width': '1.6',
      'stroke-dasharray': '5 3',
    }));
    // Destination outline
    svgLayerGroup.appendChild(svgEl('rect', {
      x: Math.round(dstRect.left - 2),
      y: Math.round(dstRect.top - 2),
      width: Math.round(dstRect.width + 4),
      height: Math.round(dstRect.height + 4),
      rx: 6,
      fill: color,
      'fill-opacity': live ? '0.10' : '0.04',
      stroke: color,
      'stroke-width': '1.6',
    }));
    const geom = computeMoveCurveGeometry(srcRect, dstRect, relation);
    if (!geom) return;
    if (geom.guideLineD) {
      svgLayerGroup.appendChild(svgEl('path', {
        d: geom.guideLineD,
        stroke: color,
        'stroke-width': '3',
        'stroke-linecap': 'round',
        fill: 'none',
      }));
    }
    svgLayerGroup.appendChild(svgEl('path', {
      d: geom.pathD,
      stroke: '#ffffff',
      'stroke-width': '4',
      fill: 'none',
    }));
    svgLayerGroup.appendChild(svgEl('path', {
      d: geom.pathD,
      stroke: color,
      'stroke-width': '2',
      'stroke-dasharray': '5 4',
      fill: 'none',
      'marker-end': 'url(#wf-move-arrow)',
      'data-wf-move-path': '1',
    }));
  }

  function renderSvgMoveGuides(list) {
    svgLayerGroup.textContent = '';

    // 1. Live pending move drag/pick arrow
    if (pendingMoveSource && pendingMoveSource.el && pendingMoveSource.el.isConnected) {
      const srcRect = rectFromSnapshot(pendingMoveSource.snapshot, pendingMoveSource.el);
      if (srcRect) {
        if (moveHoverDest && moveHoverDest.el && moveHoverDest.el.isConnected) {
          const dstRect = rectFromSnapshot(moveHoverDest.snapshot, moveHoverDest.el);
          appendSvgMoveArt(srcRect, dstRect, 'before', { live: true });
        } else if (lastPointer) {
          svgLayerGroup.appendChild(svgEl('rect', {
            x: Math.round(srcRect.left - 2),
            y: Math.round(srcRect.top - 2),
            width: Math.round(srcRect.width + 4),
            height: Math.round(srcRect.height + 4),
            rx: 6,
            fill: '#2563eb',
            'fill-opacity': '0.06',
            stroke: '#2563eb',
            'stroke-width': '1.8',
            'stroke-dasharray': '5 3',
          }));
          svgLayerGroup.appendChild(svgEl('path', {
            d: `M${Math.round(srcRect.left + srcRect.width / 2)} ${Math.round(srcRect.top + srcRect.height / 2)} L${Math.round(lastPointer.x)} ${Math.round(lastPointer.y)}`,
            stroke: '#2563eb',
            'stroke-width': '2',
            'stroke-dasharray': '5 4',
            fill: 'none',
            'marker-end': 'url(#wf-move-arrow)',
          }));
        }
      }
    }

    // 2. Active move card preview arrow
    const activeCard = getActiveMoveCard();
    if (activeCard) {
      const srcRect = rectFromSnapshot(activeCard.sourceSnapshot, activeCard.sourceEl);
      const dstRect = rectFromSnapshot(activeCard.destSnapshot, activeCard.destEl);
      appendSvgMoveArt(srcRect, dstRect, activeCard.relation, { live: true });
    }

    // 3. Saved move annotations arrows
    for (const entry of list) {
      const ann = entry.ann;
      if (!ann.target || ann.target.kind !== 'move') continue;
      if (activeCard && activeCard.editId === ann.id) continue;
      const srcEl = resolveAnchorElement(ann);
      const dstEl = resolveMoveDestElement(ann);
      const srcRect = rectFromSnapshot(ann.target.source, srcEl);
      const dstRect = rectFromSnapshot(ann.target.destination, dstEl);
      appendSvgMoveArt(srcRect, dstRect, ann.target.relation, { live: false });
    }
  }

  function renderPins() {
    pinsLayer.textContent = '';
    const list = getAnnotationsForPins();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const useConstructableStyles = getUseConstructableStyles();

    renderSvgMoveGuides(list);

    // Render in-place dashed rescue placeholders for hidden (display: none) elements.
    const hiddenItems = getHiddenPlaceholders();
    const hiddenRectById = new Map();
    for (const item of hiddenItems) {
      const r = item.rect;
      if (!r) continue;
      if (!item.isDraft && item.id) hiddenRectById.set(item.id, r);
      if (r.x + r.w < -40 || r.x > vw + 40 || r.y + r.h < -40 || r.y > vh + 40) continue;
      pinsLayer.appendChild(h('div', {
        className: 'wf-rescue-box',
        style: {
          left: `${Math.round(r.x)}px`,
          top: `${Math.round(r.y)}px`,
          width: `${Math.round(r.w)}px`,
          height: `${Math.round(r.h)}px`,
        },
      }));
      const cx = Math.min(vw - 56, Math.max(56, r.x + r.w / 2));
      const cy = Math.min(vh - 20, Math.max(20, r.y + Math.min(r.h / 2, 24)));
      pinsLayer.appendChild(h('button', {
        type: 'button',
        className: 'wf-rescue-btn',
        dataset: { wfRestoreHidden: item.isDraft ? 'draft' : item.id },
        title: `恢复显示 · ${item.label}`,
        style: { left: `${Math.round(cx)}px`, top: `${Math.round(cy)}px` },
        onPointerdown: (ev) => ev.stopPropagation(),
        onMousedown: (ev) => ev.stopPropagation(),
        onClick: (ev) => {
          ev.stopPropagation();
          if (onRestoreHiddenPlaceholder) onRestoreHiddenPlaceholder(item);
        },
      }, [svgIcon('undo', 11), '恢复显示']));
    }

    for (const entry of list) {
      const { ann, index } = entry;
      const t = ann.target;
      if (!t || t.kind === 'page') continue;

      let px = null;
      let py = null;

      if (t.kind === 'area' && t.rect) {
        const scrollX = (t.scroll && Number.isFinite(t.scroll.x)) ? t.scroll.x : 0;
        const scrollY = (t.scroll && Number.isFinite(t.scroll.y)) ? t.scroll.y : 0;
        const vx = t.rect.x + scrollX - window.scrollX;
        const vy = t.rect.y + scrollY - window.scrollY;
        if (vx + t.rect.w >= -40 && vx <= vw + 40 && vy + t.rect.h >= -40 && vy <= vh + 40) {
          pinsLayer.appendChild(h('div', {
            className: 'wf-pin-area-box',
            style: {
              left: `${Math.round(vx)}px`,
              top: `${Math.round(vy)}px`,
              width: `${Math.round(t.rect.w)}px`,
              height: `${Math.round(t.rect.h)}px`,
            },
          }));
          px = vx + t.rect.w;
          py = vy;
        }
      } else if (t.kind === 'move') {
        const srcEl = resolveAnchorElement(ann);
        const srcRect = rectFromSnapshot(t.source, srcEl);
        if (srcRect) {
          px = srcRect.right - 8;
          py = srcRect.top + 8;
        }
      } else {
        const hiddenRect = hiddenRectById.get(ann.id);
        if (hiddenRect) {
          // Anchor pin to top-right corner of the rescue placeholder box so it never covers the centered 恢复显示 button.
          px = hiddenRect.x + hiddenRect.w;
          py = hiddenRect.y;
        } else {
          const el = resolveAnchorElement(ann);
          if (el) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 || r.height > 0) {
              px = r.right - 8;
              py = r.top + 8;
            }
          }
          if (px === null || py === null) {
            if (t.point && Number.isFinite(t.point.x) && Number.isFinite(t.point.y)) {
              px = t.point.x;
              py = t.point.y;
            } else if (t.rect && Number.isFinite(t.rect.x) && Number.isFinite(t.rect.y)) {
              px = t.rect.x + Math.max(0, t.rect.w - 8);
              py = t.rect.y + 8;
            }
          }
        }
      }

      if (px === null || py === null) continue;
      if (px < -30 || px > vw + 30 || py < -30 || py > vh + 30) continue;

      const clampedX = Math.min(vw - 16, Math.max(16, px));
      const clampedY = Math.min(vh - 16, Math.max(16, py));
      const flipLeft = clampedX > vw - 270;
      const attCount = typeof ann.attachmentsCount === 'number'
        ? ann.attachmentsCount
        : (ann.attachments ? ann.attachments.length : 0);

      const tipBodyText = ann.comment
        || (t.kind === 'move' ? describeTargetShort(t) : ((ann.styleTweaks || ann.textOverride) ? '（样式/改字微调）' : '（仅附截图）'));

      const tipNode = h('div', {
        className: `wf-pin-tooltip${flipLeft ? ' is-left' : ''}`,
        style: (!useConstructableStyles && flipLeft) ? { left: 'auto', right: '32px' } : {},
      }, [
        h('div', { className: 'wf-pin-tip-head' }, `#${index} · ${kindLabel(t.kind)} · ${describeTargetShort(t)}`),
        h('div', { className: 'wf-pin-tip-body' }, tipBodyText),
        h('div', { className: 'wf-pin-tip-foot' }, `${attCount > 0 ? `含 ${attCount} 张图片 · ` : ''}点击编辑 / 删除`),
      ]);
      const wrap = h('div', {
        className: 'wf-pin-wrap',
        style: { left: `${Math.round(clampedX)}px`, top: `${Math.round(clampedY)}px` },
      }, [
        h('button', {
          type: 'button',
          className: 'wf-pin tabular',
          title: `批注 #${index}（点击编辑或删除）`,
          'aria-label': `批注 #${index}`,
          onPointerdown: (ev) => ev.stopPropagation(),
          onMousedown: (ev) => ev.stopPropagation(),
          onClick: (ev) => {
            ev.stopPropagation();
            onEditAnnotation(ann, { x: clampedX, y: clampedY + 14 });
          },
        }, String(index)),
        tipNode,
      ]);
      if (!useConstructableStyles) {
        wrap.addEventListener('mouseenter', () => { tipNode.style.opacity = '1'; tipNode.style.visibility = 'visible'; });
        wrap.addEventListener('mouseleave', () => { tipNode.style.opacity = '0'; tipNode.style.visibility = 'hidden'; });
        wrap.addEventListener('focusin', () => { tipNode.style.opacity = '1'; tipNode.style.visibility = 'visible'; });
        wrap.addEventListener('focusout', () => { tipNode.style.opacity = '0'; tipNode.style.visibility = 'hidden'; });
      }
      pinsLayer.appendChild(wrap);
    }
  }

  function scheduleRenderPins() {
    if (pinRaf) return;
    pinRaf = requestAnimationFrame(() => {
      pinRaf = 0;
      renderPins();
    });
  }

  window.addEventListener('scroll', scheduleRenderPins, true);
  window.addEventListener('resize', scheduleRenderPins);

  return {
    syncMaskVisibility,
    showHoverForElement,
    showHoverForRect,
    hideHoverBox,
    renderPins,
    scheduleRenderPins,
    probeElementAt,
    triggerBrowseAltX,
    setPendingMoveSource,
    clearPendingMove,
    getRegisteredLiveElement(id) {
      const el = liveElements.get(id);
      return (el && el.isConnected) ? el : null;
    },
    remapAnnotationId(fromId, toId) {
      if (!fromId || !toId || fromId === toId) return;
      const live = liveElements.get(fromId);
      if (live) {
        liveElements.delete(fromId);
        liveElements.set(toId, live);
      }
      const pair = moveElements.get(fromId);
      if (pair) {
        moveElements.delete(fromId);
        moveElements.set(toId, pair);
      }
    },
    registerLiveElement(id, el) {
      if (id && el && el.nodeType === 1) liveElements.set(id, el);
    },
    registerMoveElements(id, sourceEl, destEl) {
      if (id) moveElements.set(id, { sourceEl: sourceEl || null, destEl: destEl || null });
    },
    resolveAnchorElement,
    resolveMoveDestElement,
  };
}
