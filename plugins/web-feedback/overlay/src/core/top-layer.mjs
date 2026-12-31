export function resolveStageMode({ supportsPopover, constructableStyles, visible, frameActive, frameVisible, surfaceActive, pageModal }) {
  if (!supportsPopover || !constructableStyles) return 'legacy-fixed';
  return visible && frameActive && frameVisible && surfaceActive && pageModal ? 'modal' : 'popover';
}

export function applyStageMode(stage, mode, { visible, raise = false }) {
  if (mode === 'legacy-fixed') return;
  if (mode === 'modal') {
    if (stage.matches(':popover-open')) stage.hidePopover();
    stage.popover = null;
    if (raise && stage.open) stage.close();
    if (!stage.open) stage.showModal();
    return;
  }
  if (stage.open) stage.close();
  stage.popover = 'manual';
  if ((!visible || raise) && stage.matches(':popover-open')) stage.hidePopover();
  if (visible && !stage.matches(':popover-open')) stage.showPopover();
}

const CONTROLS = ['.wf-contrast-bar button', '.wf-dock button', '.wf-quick-choices button', '.wf-mode-banner button', '.wf-rescue-btn', '.wf-pin'];
const CONTROL_SELECTOR = CONTROLS.join(',');
const INERT_DRAG_HANDLES = ['[data-wf-quick-drag]'];
const INERT_SURFACES = ['.wf-quick-choices'];

const CLIPS_OVERFLOW = /^(auto|scroll|hidden|clip)$/;

function containsPoint(el, { clientX: x, clientY: y }, stage) {
  const r = el.getBoundingClientRect();
  if (x < r.left || x >= r.right || y < r.top || y >= r.bottom || getComputedStyle(el).visibility !== 'visible') return false;
  // A scrolled-out control still has a bounding rect, possibly over a different button.
  for (let parent = el.parentElement; parent && parent !== stage; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    const clipX = CLIPS_OVERFLOW.test(style.overflowX);
    const clipY = CLIPS_OVERFLOW.test(style.overflowY);
    if (!clipX && !clipY) continue;
    const bounds = parent.getBoundingClientRect();
    if (clipX && (x < bounds.left || x >= bounds.right)) return false;
    if (clipY && (y < bounds.top || y >= bounds.bottom)) return false;
  }
  return true;
}

function inertMatchAt(stage, selectors, event) {
  for (const selector of selectors) {
    for (const el of stage.querySelectorAll(selector)) {
      if (containsPoint(el, event, stage)) return el;
    }
  }
  return null;
}

export function inertControlAt(stage, event) {
  // Inert descendants cannot be returned by elementFromPoint. Check the uppermost groups first.
  return inertMatchAt(stage, CONTROLS, event);
}

function stop(event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

function installPointerBridge(stage, layer, signal, dismissTarget) {
  const options = { capture: true, signal };
  let gesture = null;
  let suppressClick = null;
  let suppressDblclick = false;
  let suppressDblclickTimer = 0;
  let cancelGuard = null;
  const clearCancelGuard = () => {
    if (!cancelGuard) return;
    clearTimeout(cancelGuard.timer);
    cancelGuard.target.removeEventListener('cancel', guardCancel, true);
    cancelGuard = null;
  };
  const armCancelGuard = (target) => {
    clearCancelGuard();
    if (!(target instanceof HTMLDialogElement)) return;
    target.addEventListener('cancel', guardCancel, true);
    cancelGuard = { target, timer: 0 };
  };
  const deferClearCancelGuard = () => {
    if (!cancelGuard) return;
    const active = cancelGuard;
    clearTimeout(active.timer);
    active.timer = setTimeout(() => {
      if (cancelGuard === active) clearCancelGuard();
    }, 0);
  };
  const clearSuppressions = () => {
    suppressClick = null;
    suppressDblclick = false;
    clearTimeout(suppressDblclickTimer);
    suppressDblclickTimer = 0;
  };
  const release = ({ deferCancel = false } = {}) => {
    if (!gesture) {
      if (!deferCancel) clearCancelGuard();
      return;
    }
    const { target, pointerId } = gesture;
    gesture = null;
    if (deferCancel) deferClearCancelGuard();
    else clearCancelGuard();
    if (target?.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
  };
  window.addEventListener('pointerdown', (event) => {
    clearSuppressions();
    if (event.button !== 0 || !event.isPrimary || layer.getMode() !== 'popover') return;
    const popup = dismissTarget();
    const inert = layer.isCaptureInert();
    // Outside its box the dialog itself counts as its backdrop even under
    // pointer capture. Capture on a descendant to get an unambiguous inside hit.
    const target = popup instanceof HTMLDialogElement ? popup.firstElementChild || popup : popup;
    if (!inert && !target) return;
    const path = event.composedPath();
    const hit = !inert && path.includes(stage) ? path[0] : null;
    const panel = hit?.closest('.wf-card, .wf-modal-backdrop');
    const control = inert ? inertControlAt(stage, event)
      : hit?.closest(panel ? 'button, input, label' : CONTROL_SELECTOR);
    const inertDrag = inert && !control ? inertMatchAt(stage, INERT_DRAG_HANDLES, event) : null;
    const inertCard = inert && !control && !inertDrag ? inertMatchAt(stage, INERT_SURFACES, event) : null;
    const mask = stage.querySelector('.wf-capture-mask:not([hidden])');
    if (!panel && !control && !inertDrag && !inertCard && !(mask && (inert || path.includes(mask)))) return;
    release();
    const handle = panel && !control && hit.closest('.wf-comp-head, [data-wf-quick-drag]');
    const kind = panel ? 'panel' : control ? 'control' : (inertDrag || inertCard) ? 'inert-panel' : 'pick';
    gesture = {
      pointerId: event.pointerId,
      target,
      kind,
      control: hit === panel ? panel : control,
      inertDrag: Boolean(inertDrag),
      stopPanelUp: Boolean(panel?.matches('.wf-quick-choices') || handle),
    };
    armCancelGuard(target);
    // Native light dismiss runs even after preventDefault. Keep the release inside
    // the page popup, while swallowing its events before they reach the page.
    const capture = () => {
      try {
        target?.setPointerCapture(event.pointerId);
      } catch {
        // The pointer may already have gone away.
      }
    };
    if (inertDrag) {
      inertDrag.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: false,
        cancelable: true,
        button: event.button,
        pointerId: event.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
        isPrimary: event.isPrimary,
      }));
    }
    // Panels need native pointerdown for caret placement and dragging. Take
    // capture after the drag handle, which listens for move/up on window.
    if (handle) handle.addEventListener('pointerdown', capture, { once: true });
    else capture();
    if (kind === 'control' || kind === 'inert-panel') stop(event);
  }, options);
  // Under an open <dialog:modal>, the stage is inert so touch-action:none on
  // the drag handle is ignored by hit-testing. Prevent scroll takeover directly.
  window.addEventListener('touchstart', (event) => {
    if (layer.getMode() !== 'popover' || !layer.isCaptureInert() || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const pt = { clientX: touch.clientX, clientY: touch.clientY };
    if (inertControlAt(stage, pt)) return;
    if (inertMatchAt(stage, INERT_DRAG_HANDLES, pt)) event.preventDefault();
  }, { capture: true, passive: false, signal });
  window.addEventListener('touchmove', (event) => {
    if (gesture?.inertDrag) event.preventDefault();
  }, { capture: true, passive: false, signal });
  // A text-only dialog has no descendant for capture. Its cancel event cannot
  // cross a shadow boundary, so guard the dialog itself for this gesture.
  function guardCancel(event) {
    if (event.isTrusted) stop(event);
  }
  window.addEventListener('pointerup', (event) => {
    if (gesture?.pointerId !== event.pointerId) return;
    const { control, kind, stopPanelUp } = gesture;
    suppressClick = event.pointerId;
    if (kind !== 'pick') {
      suppressDblclick = true;
      clearTimeout(suppressDblclickTimer);
      suppressDblclickTimer = setTimeout(() => {
        suppressDblclick = false;
        suppressClick = null;
        suppressDblclickTimer = 0;
      }, 0);
    }
    release({ deferCancel: true });
    if (control) {
      if (kind === 'panel') event.stopPropagation();
      else stop(event);
      if (control.isConnected && containsPoint(control, event, stage)) control.click();
    } else if (kind === 'inert-panel' || stopPanelUp) {
      // Keep window-level capture listeners (card header drag cleanup) running
      // while preventing pointerup from leaking into the prototype dialog/popover.
      event.preventDefault();
      event.stopPropagation();
    }
  }, options);
  window.addEventListener('click', (event) => {
    if (suppressClick !== null && event.pointerId === suppressClick && event.isTrusted) {
      suppressClick = null;
      stop(event);
    }
  }, options);
  window.addEventListener('dblclick', (event) => {
    if (suppressDblclick && event.isTrusted) {
      suppressDblclick = false;
      clearTimeout(suppressDblclickTimer);
      suppressDblclickTimer = 0;
      stop(event);
    }
  }, options);
  window.addEventListener('pointercancel', (event) => {
    if (gesture?.pointerId !== event.pointerId) return;
    release({ deferCancel: true });
  }, options);
  window.addEventListener('blur', () => { clearSuppressions(); release(); }, { signal });
  signal.addEventListener('abort', () => { clearSuppressions(); release(); });
  return (event) => (gesture?.pointerId === event.pointerId && gesture.kind === 'pick')
    || (event.type === 'pointerup' && suppressClick === event.pointerId);
}

function snapshotFocus(stage) {
  const input = stage.getRootNode().activeElement;
  if (!input?.matches('textarea, input')) return null;
  const { selectionStart, selectionEnd, selectionDirection } = input;
  return () => {
    if (!input.isConnected) return;
    input.focus({ preventScroll: true });
    if (selectionStart !== null) input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
  };
}

export function createTopLayer(stage, { constructableStyles, frameActive, isFrameActuallyVisible }) {
  const state = { visible: true, frameActive, surfaceActive: false };
  const supportsPopover = typeof stage.showPopover === 'function' && typeof stage.hidePopover === 'function'
    && typeof stage.showModal === 'function';
  const controller = new AbortController();
  const { signal } = controller;
  let mode;
  let pageModal = null;
  const hasOpenPageModalDialog = () => Boolean(pageModal?.matches('dialog:modal'));

  function sync(raise = false, focus = null) {
    const frameVisible = isFrameActuallyVisible();
    const next = resolveStageMode({
      ...state, supportsPopover, constructableStyles, frameVisible,
      pageModal: supportsPopover && constructableStyles && state.surfaceActive && hasOpenPageModalDialog(),
    });
    const restore = focus || ((raise || mode !== next) && snapshotFocus(stage));
    mode = next;
    applyStageMode(stage, mode, { visible: state.visible, raise });
    if (restore && state.visible && state.frameActive && frameVisible) restore();
  }

  const layer = {
    element: stage,
    getMode: () => mode,
    hasOpenPageModalDialog,
    isBridgedPick: () => false,
    isCaptureInert: () => mode === 'popover' && hasOpenPageModalDialog(),
    setActiveState(next) {
      if (Object.keys(next).every((key) => state[key] === next[key])) return;
      Object.assign(state, next);
      sync();
    },
    ensureOnTop: () => sync(true),
    probeThrough(fn) {
      const { visibility, pointerEvents } = stage.style;
      try {
        stage.style.visibility = 'hidden';
        stage.style.pointerEvents = 'none';
        return fn();
      } finally {
        stage.style.visibility = visibility;
        stage.style.pointerEvents = pointerEvents;
      }
    },
    destroy() {
      controller.abort();
      layer.setActiveState({ visible: false });
    },
  };
  if (!supportsPopover || !constructableStyles) {
    sync();
    return layer;
  }
  stage.addEventListener('cancel', (event) => event.preventDefault(), { signal });

  // beforetoggle precedes dialog autofocus. Remember the editor there, then
  // reconcile once the browser has actually added the new top-layer entry.
  const openOrder = new WeakMap();
  const pending = new WeakMap();
  let sequence = 0;
  function raiseAfterOpen(el) {
    if (!pending.has(el) || !el.matches(':popover-open, dialog:modal')) return;
    if (el.matches('dialog:modal')) pageModal = el;
    const restore = pending.get(el);
    pending.delete(el);
    sync(true, restore);
  }
  function beforeToggle(event) {
    const el = event.target;
    if (!(el instanceof Element) || !el.matches('dialog, [popover]')) return;
    if (event.newState !== 'open') {
      pending.delete(el);
      return;
    }
    openOrder.set(el, ++sequence);
    pending.set(el, snapshotFocus(stage));
    queueMicrotask(() => raiseAfterOpen(el));
  }
  // A native popovertarget's default action may not finish until after the microtask.
  function onToggle(event) {
    if (event.newState === 'open') raiseAfterOpen(event.target);
  }

  // A page may remove an open dialog without ever calling close().
  const changes = new MutationObserver((records) => {
    let changed = pageModal && !pageModal.isConnected;
    let raise = false;
    for (const record of records) {
      if (record.target instanceof HTMLDialogElement && record.attributeName === 'open') changed = true;
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        for (const root of shadowRoots(node)) {
          watch(root);
          raise ||= Boolean(root.querySelector('dialog:modal, :popover-open'));
        }
      }
    }
    if (changed || raise) {
      scanLayers();
      sync(raise);
    }
  });
  signal.addEventListener('abort', () => changes.disconnect());

  const watched = new WeakSet();
  const overlay = stage.getRootNode();
  function watch(root) {
    if (watched.has(root)) return false;
    watched.add(root);
    root.addEventListener('beforetoggle', beforeToggle, { capture: true, signal });
    root.addEventListener('toggle', onToggle, { capture: true, signal });
    changes.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] });
    return true;
  }
  function* shadowRoots(node) {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
    for (let el = node; el; el = walker.nextNode()) {
      if (!el.shadowRoot || el.shadowRoot === overlay) continue;
      yield el.shadowRoot;
      yield* shadowRoots(el.shadowRoot);
    }
  }

  const dismissible = '[popover="auto" i]:popover-open, [popover=""]:popover-open, dialog:modal[closedby="any" i]';
  // attachShadow on an existing host is invisible to MutationObserver. Refresh
  // on pointerdown too, keeping the inert check O(1) on every pointermove.
  function scanLayers(raiseOnNew = false) {
    pageModal = null;
    let latest = null;
    let raise = false;
    for (const root of [document, ...shadowRoots(document)]) {
      const added = watch(root);
      pageModal ||= root.querySelector('dialog:modal');
      if (added && root !== document && root.querySelector('dialog:modal, :popover-open')) raise = true;
      for (const el of root.querySelectorAll(dismissible)) {
        if (!latest || (openOrder.get(el) || 0) >= (openOrder.get(latest) || 0)) latest = el;
      }
    }
    if (raiseOnNew && raise) sync(true);
    return latest;
  }
  scanLayers();
  sync();
  layer.isBridgedPick = installPointerBridge(stage, layer, signal, () => scanLayers(true));
  return layer;
}
