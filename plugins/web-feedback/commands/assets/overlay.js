(() => {
  // src/core/constants.mjs
  var VERSION = "0.1.0";
  var COMPARE_CHANNEL = "wf-compare-v1";
  var LOOPBACK_PREFIX = "http://127.0.0.1:";
  var MAX_IMAGE_BYTES = 10 * 1024 * 1024;
  var MAX_BATCH_IMAGES = 20;
  var MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
  var ALLOWED_MIMES = /* @__PURE__ */ new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
  var SERVED_LAUNCH_PATH_RE = /^\/s\/[0-9a-f]{64}(?:\/(.*))?$/i;
  var SENSITIVE_HASH_RE = /(?:^|[^a-z0-9_])(?:token|access_token|id_token|code|key|secret|auth|sig|session|jwt|password|apikey|api_key|bearer)\s*=/i;
  var DECORATIVE_TAGS = /* @__PURE__ */ new Set([
    "SVG",
    "PATH",
    "CIRCLE",
    "RECT",
    "LINE",
    "POLYLINE",
    "POLYGON",
    "G",
    "USE",
    "DEFS",
    "SYMBOL",
    "ELLIPSE",
    "SPAN",
    "I",
    "B",
    "EM",
    "STRONG",
    "SMALL",
    "MARK"
  ]);
  var INTERACTIVE_SELECTOR = 'button,a,[role="button"],[role="link"],[role="tab"],[role="menuitem"],label,summary';
  var CONTAINER_SELECTOR = 'tr,li,article,section,dialog,[role="dialog"],[role="row"],[role="listitem"],[role="region"],aside,fieldset,form,main';
  var SHADOW_HOST_TAGS = /* @__PURE__ */ new Set([
    "ARTICLE",
    "ASIDE",
    "BLOCKQUOTE",
    "DIV",
    "FOOTER",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "HEADER",
    "MAIN",
    "NAV",
    "P",
    "SECTION",
    "SPAN"
  ]);

  // src/core/top-layer.mjs
  function resolveStageMode({ supportsPopover, constructableStyles, visible, frameActive, frameVisible, surfaceActive, pageModal }) {
    if (!supportsPopover || !constructableStyles) return "legacy-fixed";
    return visible && frameActive && frameVisible && surfaceActive && pageModal ? "modal" : "popover";
  }
  function applyStageMode(stage, mode, { visible, raise = false }) {
    if (mode === "legacy-fixed") return;
    if (mode === "modal") {
      if (stage.matches(":popover-open")) stage.hidePopover();
      stage.popover = null;
      if (raise && stage.open) stage.close();
      if (!stage.open) stage.showModal();
      return;
    }
    if (stage.open) stage.close();
    stage.popover = "manual";
    if ((!visible || raise) && stage.matches(":popover-open")) stage.hidePopover();
    if (visible && !stage.matches(":popover-open")) stage.showPopover();
  }
  var CONTROLS = [".wf-contrast-bar button", ".wf-dock button", ".wf-quick-choices button", ".wf-mode-banner button", ".wf-rescue-btn", ".wf-pin"];
  var CONTROL_SELECTOR = CONTROLS.join(",");
  var INERT_DRAG_HANDLES = ["[data-wf-quick-drag]"];
  var INERT_SURFACES = [".wf-quick-choices"];
  var CLIPS_OVERFLOW = /^(auto|scroll|hidden|clip)$/;
  function containsPoint(el, { clientX: x, clientY: y }, stage) {
    const r = el.getBoundingClientRect();
    if (x < r.left || x >= r.right || y < r.top || y >= r.bottom || getComputedStyle(el).visibility !== "visible") return false;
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
  function inertControlAt(stage, event) {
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
      cancelGuard.target.removeEventListener("cancel", guardCancel, true);
      cancelGuard = null;
    };
    const armCancelGuard = (target) => {
      clearCancelGuard();
      if (!(target instanceof HTMLDialogElement)) return;
      target.addEventListener("cancel", guardCancel, true);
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
    window.addEventListener("pointerdown", (event) => {
      clearSuppressions();
      if (event.button !== 0 || !event.isPrimary || layer.getMode() !== "popover") return;
      const popup = dismissTarget();
      const inert = layer.isCaptureInert();
      const target = popup instanceof HTMLDialogElement ? popup.firstElementChild || popup : popup;
      if (!inert && !target) return;
      const path = event.composedPath();
      const hit = !inert && path.includes(stage) ? path[0] : null;
      const panel = hit?.closest(".wf-card, .wf-modal-backdrop");
      const control = inert ? inertControlAt(stage, event) : hit?.closest(panel ? "button, input, label" : CONTROL_SELECTOR);
      const inertDrag = inert && !control ? inertMatchAt(stage, INERT_DRAG_HANDLES, event) : null;
      const inertCard = inert && !control && !inertDrag ? inertMatchAt(stage, INERT_SURFACES, event) : null;
      const mask = stage.querySelector(".wf-capture-mask:not([hidden])");
      if (!panel && !control && !inertDrag && !inertCard && !(mask && (inert || path.includes(mask)))) return;
      release();
      const handle = panel && !control && hit.closest(".wf-comp-head, [data-wf-quick-drag]");
      const kind = panel ? "panel" : control ? "control" : inertDrag || inertCard ? "inert-panel" : "pick";
      gesture = {
        pointerId: event.pointerId,
        target,
        kind,
        control: hit === panel ? panel : control,
        inertDrag: Boolean(inertDrag),
        stopPanelUp: Boolean(panel?.matches(".wf-quick-choices") || handle)
      };
      armCancelGuard(target);
      const capture = () => {
        try {
          target?.setPointerCapture(event.pointerId);
        } catch {
        }
      };
      if (inertDrag) {
        inertDrag.dispatchEvent(new PointerEvent("pointerdown", {
          bubbles: false,
          cancelable: true,
          button: event.button,
          pointerId: event.pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
          isPrimary: event.isPrimary
        }));
      }
      if (handle) handle.addEventListener("pointerdown", capture, { once: true });
      else capture();
      if (kind === "control" || kind === "inert-panel") stop(event);
    }, options);
    window.addEventListener("touchstart", (event) => {
      if (layer.getMode() !== "popover" || !layer.isCaptureInert() || event.touches.length !== 1) return;
      const touch = event.touches[0];
      const pt = { clientX: touch.clientX, clientY: touch.clientY };
      if (inertControlAt(stage, pt)) return;
      if (inertMatchAt(stage, INERT_DRAG_HANDLES, pt)) event.preventDefault();
    }, { capture: true, passive: false, signal });
    window.addEventListener("touchmove", (event) => {
      if (gesture?.inertDrag) event.preventDefault();
    }, { capture: true, passive: false, signal });
    function guardCancel(event) {
      if (event.isTrusted) stop(event);
    }
    window.addEventListener("pointerup", (event) => {
      if (gesture?.pointerId !== event.pointerId) return;
      const { control, kind, stopPanelUp } = gesture;
      suppressClick = event.pointerId;
      if (kind !== "pick") {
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
        if (kind === "panel") event.stopPropagation();
        else stop(event);
        if (control.isConnected && containsPoint(control, event, stage)) control.click();
      } else if (kind === "inert-panel" || stopPanelUp) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, options);
    window.addEventListener("click", (event) => {
      if (suppressClick !== null && event.pointerId === suppressClick && event.isTrusted) {
        suppressClick = null;
        stop(event);
      }
    }, options);
    window.addEventListener("dblclick", (event) => {
      if (suppressDblclick && event.isTrusted) {
        suppressDblclick = false;
        clearTimeout(suppressDblclickTimer);
        suppressDblclickTimer = 0;
        stop(event);
      }
    }, options);
    window.addEventListener("pointercancel", (event) => {
      if (gesture?.pointerId !== event.pointerId) return;
      release({ deferCancel: true });
    }, options);
    window.addEventListener("blur", () => {
      clearSuppressions();
      release();
    }, { signal });
    signal.addEventListener("abort", () => {
      clearSuppressions();
      release();
    });
    return (event) => gesture?.pointerId === event.pointerId && gesture.kind === "pick" || event.type === "pointerup" && suppressClick === event.pointerId;
  }
  function snapshotFocus(stage) {
    const input = stage.getRootNode().activeElement;
    if (!input?.matches("textarea, input")) return null;
    const { selectionStart, selectionEnd, selectionDirection } = input;
    return () => {
      if (!input.isConnected) return;
      input.focus({ preventScroll: true });
      if (selectionStart !== null) input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    };
  }
  function createTopLayer(stage, { constructableStyles, frameActive, isFrameActuallyVisible }) {
    const state = { visible: true, frameActive, surfaceActive: false };
    const supportsPopover = typeof stage.showPopover === "function" && typeof stage.hidePopover === "function" && typeof stage.showModal === "function";
    const controller = new AbortController();
    const { signal } = controller;
    let mode;
    let pageModal = null;
    const hasOpenPageModalDialog = () => Boolean(pageModal?.matches("dialog:modal"));
    function sync(raise = false, focus = null) {
      const frameVisible = isFrameActuallyVisible();
      const next = resolveStageMode({
        ...state,
        supportsPopover,
        constructableStyles,
        frameVisible,
        pageModal: supportsPopover && constructableStyles && state.surfaceActive && hasOpenPageModalDialog()
      });
      const restore = focus || (raise || mode !== next) && snapshotFocus(stage);
      mode = next;
      applyStageMode(stage, mode, { visible: state.visible, raise });
      if (restore && state.visible && state.frameActive && frameVisible) restore();
    }
    const layer = {
      element: stage,
      getMode: () => mode,
      hasOpenPageModalDialog,
      isBridgedPick: () => false,
      isCaptureInert: () => mode === "popover" && hasOpenPageModalDialog(),
      setActiveState(next) {
        if (Object.keys(next).every((key) => state[key] === next[key])) return;
        Object.assign(state, next);
        sync();
      },
      ensureOnTop: () => sync(true),
      probeThrough(fn) {
        const { visibility, pointerEvents } = stage.style;
        try {
          stage.style.visibility = "hidden";
          stage.style.pointerEvents = "none";
          return fn();
        } finally {
          stage.style.visibility = visibility;
          stage.style.pointerEvents = pointerEvents;
        }
      },
      destroy() {
        controller.abort();
        layer.setActiveState({ visible: false });
      }
    };
    if (!supportsPopover || !constructableStyles) {
      sync();
      return layer;
    }
    stage.addEventListener("cancel", (event) => event.preventDefault(), { signal });
    const openOrder = /* @__PURE__ */ new WeakMap();
    const pending = /* @__PURE__ */ new WeakMap();
    let sequence = 0;
    function raiseAfterOpen(el) {
      if (!pending.has(el) || !el.matches(":popover-open, dialog:modal")) return;
      if (el.matches("dialog:modal")) pageModal = el;
      const restore = pending.get(el);
      pending.delete(el);
      sync(true, restore);
    }
    function beforeToggle(event) {
      const el = event.target;
      if (!(el instanceof Element) || !el.matches("dialog, [popover]")) return;
      if (event.newState !== "open") {
        pending.delete(el);
        return;
      }
      openOrder.set(el, ++sequence);
      pending.set(el, snapshotFocus(stage));
      queueMicrotask(() => raiseAfterOpen(el));
    }
    function onToggle(event) {
      if (event.newState === "open") raiseAfterOpen(event.target);
    }
    const changes = new MutationObserver((records) => {
      let changed = pageModal && !pageModal.isConnected;
      let raise = false;
      for (const record of records) {
        if (record.target instanceof HTMLDialogElement && record.attributeName === "open") changed = true;
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          for (const root of shadowRoots(node)) {
            watch(root);
            raise || (raise = Boolean(root.querySelector("dialog:modal, :popover-open")));
          }
        }
      }
      if (changed || raise) {
        scanLayers();
        sync(raise);
      }
    });
    signal.addEventListener("abort", () => changes.disconnect());
    const watched = /* @__PURE__ */ new WeakSet();
    const overlay = stage.getRootNode();
    function watch(root) {
      if (watched.has(root)) return false;
      watched.add(root);
      root.addEventListener("beforetoggle", beforeToggle, { capture: true, signal });
      root.addEventListener("toggle", onToggle, { capture: true, signal });
      changes.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });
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
    function scanLayers(raiseOnNew = false) {
      pageModal = null;
      let latest = null;
      let raise = false;
      for (const root of [document, ...shadowRoots(document)]) {
        const added = watch(root);
        pageModal || (pageModal = root.querySelector("dialog:modal"));
        if (added && root !== document && root.querySelector("dialog:modal, :popover-open")) raise = true;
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

  // src/styles/overlay.css.mjs
  var useConstructableStyles = false;
  function getUseConstructableStyles() {
    return useConstructableStyles;
  }
  function setUseConstructableStyles(value) {
    useConstructableStyles = Boolean(value);
  }
  var quickStyles = {
    "wf-quick-choices": {
      position: "fixed",
      bottom: "74px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "2147483644",
      width: "552px",
      maxWidth: "calc(100vw - 24px)",
      maxHeight: "min(50vh, calc(100vh - 100px))",
      borderRadius: "16px",
      display: "flex",
      flexDirection: "column",
      overflow: "auto",
      fontSize: "13px",
      lineHeight: "1.4",
      overflowWrap: "anywhere",
      overscrollBehavior: "contain"
    },
    "wf-qc-open": { background: "#2563eb", color: "#fff" },
    "wf-qc-symbol": { display: "inline-flex" },
    "wf-qc-row": { display: "flex", gap: "4px", alignItems: "center", flexWrap: "wrap", flexShrink: "0" },
    "wf-qc-head": { padding: "6px 10px", borderBottom: "1px solid #e4e4e7", fontSize: "12px", flexWrap: "nowrap", touchAction: "pan-x" },
    "wf-qc-grip": {
      width: "22px",
      height: "26px",
      borderRadius: "6px",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      color: "#a1a1aa",
      cursor: "grab",
      flexShrink: "0",
      touchAction: "none",
      userSelect: "none"
    },
    "wf-qc-button": {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      gap: "4px",
      boxSizing: "border-box",
      font: "inherit",
      color: "#3f3f46",
      minHeight: "28px",
      padding: "4px 7px",
      border: "none",
      background: "transparent",
      borderRadius: "6px",
      cursor: "pointer",
      maxWidth: "100%",
      overflowWrap: "anywhere"
    },
    "wf-qc-tabs": { display: "flex", gap: "2px", minWidth: "0", flex: "0 1 auto", overflowX: "auto", scrollbarWidth: "thin", touchAction: "pan-x" },
    "wf-qc-spacer": { flex: "1 0 0px", minWidth: "0", alignSelf: "stretch", touchAction: "none" },
    "wf-qc-tab": { flexShrink: "0", maxWidth: "120px", whiteSpace: "nowrap" },
    "wf-qc-truncate": { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    "wf-qc-dot": { width: "7px", height: "7px", border: "1px solid #71717a", borderRadius: "50%", flexShrink: "0" },
    "wf-qc-collapse": { marginLeft: "auto" },
    "wf-qc-icon": { padding: "4px", width: "26px", flexShrink: "0" },
    "wf-qc-body": { padding: "8px 14px", overflowY: "auto", minHeight: "48px" },
    "wf-qc-title": { marginBottom: "4px", gap: "8px" },
    "wf-qc-item": { minHeight: "32px" },
    "wf-qc-option": { flex: "1 1 160px", textAlign: "left", justifyContent: "flex-start", gap: "7px" },
    "wf-qc-mark": {
      width: "14px",
      height: "14px",
      borderRadius: "50%",
      border: "1px solid #a1a1aa",
      flexShrink: "0",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      boxSizing: "border-box"
    },
    "wf-qc-square": { borderRadius: "3px" },
    "wf-qc-view": {
      background: "#eff6ff",
      color: "#1d4ed8",
      border: "1px solid #bfdbfe",
      borderRadius: "99px",
      padding: "2px 8px",
      fontSize: "11px",
      fontWeight: "600",
      minHeight: "24px"
    },
    "wf-qc-foot": { padding: "6px 10px", borderTop: "1px solid #e4e4e7", fontSize: "12px" },
    "wf-qc-prev": { marginLeft: "auto" },
    "wf-qc-primary": { background: "#2563eb", color: "#fff", padding: "5px 10px" },
    "wf-qc-selected": { background: "#eff6ff", color: "#1d4ed8", fontWeight: "600" },
    "wf-qc-line": { width: "100%", gap: "12px", textAlign: "left", padding: "8px", borderBottom: "1px solid #f4f4f5" },
    "wf-qc-summary": { flex: "1", color: "#52525b", textAlign: "right" },
    "wf-qc-thin": { padding: "7px 10px", fontSize: "12px", gap: "3px" },
    "wf-qc-compact": { flex: "0 1 auto", padding: "4px", gap: "4px" }
  };
  var quickCss = Object.entries(quickStyles).map(([name, style]) => {
    const declarations = Object.entries(style).map(([prop, value]) => prop.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase()) + ":" + value);
    return "." + name + "{" + declarations.join(";") + "}";
  }).join("\n");
  var FALLBACK_STYLES = {
    ...quickStyles,
    "wf-stage": {
      position: "fixed",
      inset: "0",
      display: "block",
      width: "100%",
      height: "100%",
      maxWidth: "none",
      maxHeight: "none",
      margin: "0",
      padding: "0",
      border: "0",
      outline: "none",
      background: "transparent",
      color: "inherit",
      overflow: "visible",
      pointerEvents: "none"
    },
    "wf-dock": {
      position: "fixed",
      bottom: "18px",
      left: "50%",
      transform: "translateX(-50%)",
      background: "#18181b",
      color: "#fafafa",
      border: "1px solid rgba(255,255,255,0.14)",
      borderRadius: "999px",
      padding: "4px 7px",
      display: "flex",
      alignItems: "center",
      gap: "4px",
      pointerEvents: "auto",
      fontFamily: "system-ui,sans-serif",
      fontSize: "12px",
      zIndex: "2147483645",
      maxWidth: "calc(100vw - 16px)",
      overflowX: "auto",
      boxShadow: "0 14px 36px rgba(0,0,0,0.24)",
      userSelect: "none",
      boxSizing: "border-box"
    },
    "wf-grip": {
      width: "24px",
      height: "32px",
      borderRadius: "99px",
      border: "none",
      background: "transparent",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      color: "#a1a1aa",
      cursor: "grab",
      flexShrink: "0",
      touchAction: "none",
      padding: "0"
    },
    "wf-seg": {
      display: "inline-flex",
      background: "#27272a",
      borderRadius: "99px",
      padding: "2px",
      gap: "2px",
      flexShrink: "0"
    },
    "wf-cand-btn": {
      height: "28px",
      padding: "0 10px",
      borderRadius: "99px",
      border: "none",
      background: "transparent",
      fontSize: "12px",
      fontWeight: "600",
      color: "#a1a1aa",
      whiteSpace: "nowrap",
      cursor: "pointer"
    },
    "wf-div": {
      width: "1px",
      height: "18px",
      background: "rgba(255,255,255,0.14)",
      margin: "0 2px",
      flexShrink: "0"
    },
    "wf-tool-btn": {
      height: "32px",
      padding: "0 9px",
      borderRadius: "99px",
      border: "none",
      background: "transparent",
      color: "#d4d4d8",
      cursor: "pointer",
      display: "inline-flex",
      alignItems: "center",
      gap: "5px",
      fontSize: "12px",
      whiteSpace: "nowrap",
      flexShrink: "0"
    },
    "wf-cta": {
      height: "32px",
      padding: "0 13px",
      borderRadius: "99px",
      border: "none",
      background: "#ffffff",
      color: "#18181b",
      cursor: "pointer",
      display: "inline-flex",
      alignItems: "center",
      gap: "5px",
      fontSize: "12px",
      fontWeight: "600",
      whiteSpace: "nowrap",
      flexShrink: "0"
    },
    "wf-card": {
      background: "#ffffff",
      color: "#18181b",
      border: "1px solid #d4d4d8",
      borderRadius: "12px",
      boxShadow: "0 18px 42px rgba(9,9,11,0.18)",
      pointerEvents: "auto",
      fontFamily: "system-ui,sans-serif",
      fontSize: "13px",
      boxSizing: "border-box"
    },
    "wf-list-popover": {
      position: "fixed",
      bottom: "68px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "2147483645",
      width: "400px",
      maxWidth: "calc(100vw - 20px)",
      maxHeight: "min(62vh, 480px)",
      display: "flex",
      flexDirection: "column",
      overflow: "hidden"
    },
    "wf-pop-head": {
      padding: "10px 14px",
      borderBottom: "1px solid #e4e4e7",
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "8px",
      background: "#fafafa"
    },
    "wf-pop-title": {
      margin: "0",
      fontSize: "13px",
      fontWeight: "650",
      color: "#18181b"
    },
    "wf-pop-body": {
      padding: "12px 14px",
      overflowY: "auto",
      display: "flex",
      flexDirection: "column",
      gap: "8px"
    },
    "wf-hover-box": {
      position: "fixed",
      pointerEvents: "none",
      zIndex: "2147483641",
      border: "2px solid #2563eb",
      background: "rgba(37,99,235,0.08)",
      borderRadius: "4px",
      boxSizing: "border-box"
    },
    "wf-hover-label": {
      position: "absolute",
      left: "-2px",
      top: "-24px",
      background: "#2563eb",
      color: "#ffffff",
      fontSize: "11px",
      fontFamily: "ui-monospace,SFMono-Regular,Menlo,monospace",
      padding: "2px 6px",
      borderRadius: "4px 4px 4px 0",
      whiteSpace: "nowrap",
      maxWidth: "280px",
      overflow: "hidden",
      textOverflow: "ellipsis"
    },
    "wf-area-rect": {
      position: "fixed",
      border: "1.5px dashed #2563eb",
      background: "rgba(37,99,235,0.11)",
      pointerEvents: "none",
      zIndex: "2147483642",
      boxSizing: "border-box"
    },
    "wf-area-dim": {
      position: "absolute",
      right: "0",
      bottom: "-22px",
      background: "#18181b",
      color: "#ffffff",
      fontFamily: "ui-monospace,SFMono-Regular,Menlo,monospace",
      fontSize: "11px",
      padding: "1px 6px",
      borderRadius: "4px",
      whiteSpace: "nowrap"
    },
    "wf-mode-banner": {
      position: "fixed",
      top: "12px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "2147483644",
      background: "#18181b",
      color: "#fafafa",
      border: "1px solid rgba(255,255,255,0.14)",
      borderRadius: "999px",
      padding: "5px 12px",
      fontSize: "12px",
      alignItems: "center",
      gap: "8px",
      pointerEvents: "auto",
      whiteSpace: "nowrap"
    },
    "wf-mode-exit": {
      color: "#93c5fd",
      fontWeight: "600",
      fontSize: "11.5px",
      padding: "1px 7px",
      borderRadius: "999px",
      background: "rgba(255,255,255,0.1)",
      border: "none",
      cursor: "pointer"
    },
    "wf-pins-layer": {
      position: "fixed",
      inset: "0",
      pointerEvents: "none",
      zIndex: "2147483638",
      overflow: "hidden"
    },
    "wf-pin-area-box": {
      position: "fixed",
      border: "1.5px dashed rgba(37,99,235,0.72)",
      background: "rgba(37,99,235,0.06)",
      borderRadius: "4px",
      pointerEvents: "none",
      boxSizing: "border-box"
    },
    "wf-pin-wrap": {
      position: "fixed",
      pointerEvents: "auto",
      transform: "translate(-50%, -50%)",
      zIndex: "2147483639"
    },
    "wf-pin": {
      width: "26px",
      height: "26px",
      borderRadius: "50%",
      background: "#18181b",
      color: "#ffffff",
      border: "2px solid #ffffff",
      boxShadow: "0 2px 8px rgba(9,9,11,0.28)",
      fontSize: "11.5px",
      fontWeight: "700",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      cursor: "pointer"
    },
    "wf-pin-tooltip": {
      position: "absolute",
      left: "32px",
      top: "-4px",
      width: "236px",
      background: "#18181b",
      color: "#fafafa",
      border: "1px solid rgba(255,255,255,0.14)",
      borderRadius: "8px",
      padding: "8px 10px",
      boxShadow: "0 8px 24px rgba(9,9,11,0.22)",
      fontSize: "12px",
      lineHeight: "1.45",
      pointerEvents: "none",
      opacity: "0",
      visibility: "hidden",
      zIndex: "2147483640"
    },
    "wf-pin-tip-head": {
      fontSize: "11px",
      color: "#a1a1aa",
      marginBottom: "3px",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap"
    },
    "wf-pin-tip-body": {
      color: "#fafafa",
      wordBreak: "break-word"
    },
    "wf-pin-tip-foot": {
      fontSize: "10.5px",
      color: "#93c5fd",
      marginTop: "4px"
    },
    "wf-modal-backdrop": {
      position: "fixed",
      inset: "0",
      background: "rgba(9,9,11,0.44)",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: "16px 12px",
      pointerEvents: "auto",
      zIndex: "2147483646",
      boxSizing: "border-box"
    },
    "wf-modal": {
      width: "680px",
      maxWidth: "100%",
      maxHeight: "min(90vh, 840px)",
      display: "flex",
      flexDirection: "column",
      overflow: "hidden"
    },
    "is-dual-col": { width: "min(940px, calc(100vw - 24px))" },
    "wf-modal-columns": {
      display: "grid",
      gridTemplateColumns: "repeat(auto-fit, minmax(min(420px, 100%), 1fr))",
      overflowY: "auto",
      minHeight: "0",
      flex: "1",
      overflowWrap: "anywhere"
    },
    "wf-modal-col": { minWidth: "0", padding: "12px", display: "flex", flexDirection: "column", gap: "12px" },
    "wf-dim-card": { padding: "10px", border: "1px solid #e4e4e7", borderRadius: "8px", marginBottom: "10px" },
    "wf-dim-title": { margin: "0 0 6px" },
    "wf-dim-opt-row": { display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" },
    "wf-dim-opt-btn": {
      flex: "1",
      minWidth: "0",
      minHeight: "29px",
      textAlign: "left",
      fontSize: "12px",
      padding: "4px 7px",
      overflowWrap: "anywhere",
      background: "#fafafa",
      border: "1px solid #e4e4e7",
      borderRadius: "6px",
      cursor: "pointer"
    },
    "wf-dim-opt-actions": { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: "4px", maxWidth: "64%" },
    "wf-dim-view-btn": {
      maxWidth: "100%",
      overflowWrap: "anywhere",
      border: "1px solid #bfdbfe",
      background: "#eff6ff",
      color: "#1d4ed8",
      padding: "4px 7px",
      borderRadius: "16px",
      fontSize: "11px",
      cursor: "pointer"
    },
    "is-current": { background: "#dbeafe", borderColor: "#93c5fd", color: "#1e40af" },
    "wf-export-toggle": { color: "#52525b", background: "transparent" },
    "wf-export-panel": {
      display: "flex",
      flexWrap: "wrap",
      justifyContent: "space-between",
      alignItems: "center",
      gap: "8px",
      padding: "8px 10px",
      background: "#fff",
      border: "1px solid #e4e4e7",
      borderRadius: "8px"
    },
    "wf-modal-head": {
      flexShrink: "0",
      padding: "12px 18px",
      borderBottom: "1px solid #e4e4e7",
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "12px",
      background: "#fafafa",
      flexWrap: "wrap"
    },
    "wf-modal-title": {
      margin: "0",
      fontSize: "15px",
      fontWeight: "650",
      color: "#18181b"
    },
    "wf-modal-sub": {
      fontSize: "11.5px",
      color: "#71717a",
      marginTop: "2px"
    },
    "wf-modal-body": {
      padding: "14px 18px",
      overflowY: "auto",
      display: "flex",
      flexDirection: "column",
      gap: "14px",
      flex: "1",
      minHeight: "0"
    },
    "wf-modal-foot": {
      flexShrink: "0",
      maxHeight: "52vh",
      overflowY: "auto",
      overflowWrap: "anywhere",
      padding: "12px 18px",
      borderTop: "1px solid #e4e4e7",
      background: "#fafafa",
      display: "flex",
      flexDirection: "column",
      gap: "10px"
    },
    "wf-section-title": {
      margin: "0 0 8px",
      fontSize: "12px",
      fontWeight: "650",
      color: "#52525b"
    },
    "wf-capture-mask": {
      position: "fixed",
      inset: "0",
      cursor: "crosshair",
      pointerEvents: "auto",
      zIndex: "2147483640",
      background: "transparent"
    },
    "wf-drag-shield": {
      position: "fixed",
      inset: "0",
      cursor: "grabbing",
      pointerEvents: "auto",
      zIndex: "2147483644",
      background: "transparent",
      userSelect: "none"
    },
    "wf-composer-popover": {
      position: "fixed",
      width: "356px",
      maxWidth: "calc(100vw - 20px)",
      padding: "12px",
      zIndex: "2147483646",
      pointerEvents: "auto",
      boxSizing: "border-box"
    },
    "wf-comp-head": {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "8px",
      marginBottom: "8px"
    },
    "wf-comp-target": {
      display: "flex",
      alignItems: "center",
      gap: "6px",
      minWidth: "0",
      flex: "1"
    },
    "wf-kind-pill": {
      fontSize: "11px",
      fontWeight: "600",
      padding: "2px 6px",
      borderRadius: "5px",
      background: "#eff6ff",
      color: "#2563eb",
      whiteSpace: "nowrap",
      flexShrink: "0"
    },
    "wf-fallback-pill": {
      fontSize: "10.5px",
      fontWeight: "600",
      padding: "1px 6px",
      borderRadius: "5px",
      background: "#fffbeb",
      color: "#b45309",
      border: "1px solid #fde68a",
      whiteSpace: "nowrap",
      flexShrink: "0"
    },
    "wf-parent-bar": {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "6px",
      background: "#f4f4f5",
      border: "1px solid #e4e4e7",
      borderRadius: "7px",
      padding: "4px 8px",
      marginBottom: "8px",
      fontSize: "11.5px",
      color: "#3f3f46"
    },
    "wf-parent-btns": {
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
      flexShrink: "0"
    },
    "wf-quote-box": {
      background: "#fefce8",
      borderLeft: "3px solid #eab308",
      padding: "6px 9px",
      borderRadius: "0 6px 6px 0",
      fontSize: "12px",
      color: "#713f12",
      marginBottom: "8px",
      wordBreak: "break-word"
    },
    "wf-textarea": {
      width: "100%",
      minHeight: "76px",
      padding: "8px 10px",
      border: "1px solid #d4d4d8",
      borderRadius: "8px",
      fontSize: "13px",
      color: "#18181b",
      background: "#ffffff",
      boxSizing: "border-box"
    },
    "wf-input": {
      height: "32px",
      padding: "0 10px",
      border: "1px solid #d4d4d8",
      borderRadius: "7px",
      fontSize: "12px",
      color: "#18181b",
      background: "#ffffff",
      minWidth: "0",
      flex: "1",
      boxSizing: "border-box"
    },
    "wf-mini-btn": {
      padding: "3px 8px",
      borderRadius: "5px",
      fontSize: "11px",
      fontWeight: "600",
      border: "1px solid #d4d4d8",
      background: "#ffffff",
      color: "#18181b",
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
      minHeight: "24px",
      cursor: "pointer",
      whiteSpace: "nowrap"
    },
    "wf-btn": {
      height: "30px",
      padding: "0 11px",
      borderRadius: "7px",
      fontSize: "12px",
      fontWeight: "600",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      gap: "5px",
      border: "1px solid #d4d4d8",
      background: "#ffffff",
      color: "#18181b",
      cursor: "pointer",
      whiteSpace: "nowrap"
    },
    "wf-btn-primary": {
      background: "#18181b",
      borderColor: "#18181b",
      color: "#ffffff"
    },
    "wf-btn-accent": {
      background: "#2563eb",
      borderColor: "#2563eb",
      color: "#ffffff"
    },
    "wf-btn-danger": {
      color: "#dc2626",
      borderColor: "#fecaca",
      background: "#ffffff"
    },
    "wf-icon-btn": {
      width: "24px",
      height: "24px",
      borderRadius: "5px",
      border: "none",
      background: "transparent",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      color: "#52525b",
      cursor: "pointer"
    },
    "wf-note-item": {
      border: "1px solid #e4e4e7",
      borderRadius: "8px",
      padding: "9px 10px",
      background: "#ffffff",
      display: "flex",
      flexDirection: "column",
      gap: "6px"
    },
    "wf-note-top": {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "6px"
    },
    "wf-note-meta": {
      display: "flex",
      alignItems: "center",
      gap: "5px",
      minWidth: "0",
      flexWrap: "wrap"
    },
    "wf-note-num": {
      width: "19px",
      height: "19px",
      borderRadius: "50%",
      background: "#18181b",
      color: "#ffffff",
      fontSize: "11px",
      fontWeight: "700",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      flexShrink: "0"
    },
    "wf-cand-tag": {
      fontSize: "10.5px",
      fontWeight: "650",
      padding: "1px 6px",
      borderRadius: "4px",
      background: "#f4f4f5",
      color: "#3f3f46",
      border: "1px solid #e4e4e7",
      whiteSpace: "nowrap"
    },
    "wf-note-target-line": {
      fontSize: "11px",
      color: "#71717a",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap"
    },
    "wf-note-body": {
      margin: "0",
      fontSize: "12.5px",
      color: "#18181b",
      lineHeight: "1.5",
      wordBreak: "break-word",
      whiteSpace: "pre-wrap"
    },
    "wf-note-actions": {
      display: "flex",
      alignItems: "center",
      gap: "4px",
      flexShrink: "0"
    },
    "wf-pref-chips": {
      display: "flex",
      alignItems: "center",
      gap: "6px",
      flexWrap: "wrap"
    },
    "wf-pref-chip": {
      padding: "4px 10px",
      borderRadius: "7px",
      fontSize: "12px",
      fontWeight: "550",
      border: "1px solid #d4d4d8",
      background: "#ffffff",
      color: "#3f3f46",
      minHeight: "28px",
      display: "inline-flex",
      alignItems: "center",
      gap: "5px",
      cursor: "pointer"
    },
    "wf-status-row": {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "8px",
      padding: "8px 10px",
      borderRadius: "8px",
      fontSize: "12px",
      flexWrap: "wrap",
      background: "#f4f4f5",
      border: "1px solid #e4e4e7"
    },
    "wf-pair-row": {
      display: "flex",
      alignItems: "center",
      gap: "6px",
      flexWrap: "wrap"
    },
    "wf-row-between": {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "8px",
      flexWrap: "wrap"
    },
    "wf-row-gap": {
      display: "flex",
      alignItems: "center",
      gap: "6px",
      flexWrap: "wrap"
    },
    "wf-thumbs": {
      display: "flex",
      gap: "8px",
      flexWrap: "wrap",
      marginTop: "8px"
    },
    "wf-thumb-item": {
      position: "relative",
      border: "1px solid #e4e4e7",
      borderRadius: "6px",
      padding: "3px",
      background: "#fafafa",
      width: "96px",
      boxSizing: "border-box"
    },
    "wf-thumb-img": {
      width: "100%",
      height: "52px",
      objectFit: "cover",
      borderRadius: "4px",
      display: "block",
      background: "#f4f4f5"
    },
    "wf-thumb-fallback": {
      width: "100%",
      height: "52px",
      borderRadius: "4px",
      background: "#eff6ff",
      border: "1px solid #bfdbfe",
      color: "#1e40af",
      fontSize: "10px",
      padding: "4px",
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      gap: "2px",
      textAlign: "center",
      boxSizing: "border-box"
    },
    "wf-thumb-size": {
      fontSize: "9.5px",
      color: "#3b82f6"
    },
    "wf-thumb-missing": {
      width: "100%",
      height: "52px",
      borderRadius: "4px",
      background: "#fef3c7",
      color: "#92400e",
      fontSize: "10px",
      padding: "4px",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      textAlign: "center",
      boxSizing: "border-box"
    },
    "wf-thumb-name": {
      fontSize: "10px",
      color: "#52525b",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      marginTop: "3px"
    },
    "wf-thumb-del": {
      position: "absolute",
      top: "-6px",
      right: "-6px",
      width: "18px",
      height: "18px",
      borderRadius: "50%",
      background: "#18181b",
      color: "#ffffff",
      fontSize: "11px",
      border: "none",
      cursor: "pointer",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center"
    },
    "wf-banner": {
      padding: "8px 10px",
      borderRadius: "7px",
      fontSize: "12px",
      lineHeight: "1.45",
      background: "#f4f4f5",
      border: "1px solid #d4d4d8",
      color: "#18181b"
    },
    "wf-inline-error": {
      marginTop: "6px",
      padding: "6px 8px",
      borderRadius: "6px",
      background: "#fef2f2",
      border: "1px solid #fecaca",
      color: "#b91c1c",
      fontSize: "11.5px",
      lineHeight: "1.4"
    },
    "wf-md-preview": {
      background: "#18181b",
      color: "#e4e4e7",
      fontFamily: "ui-monospace,SFMono-Regular,Menlo,monospace",
      fontSize: "11px",
      lineHeight: "1.45",
      padding: "9px 10px",
      borderRadius: "8px",
      maxHeight: "150px",
      overflow: "auto",
      whiteSpace: "pre-wrap",
      wordBreak: "break-word",
      margin: "0"
    },
    "wf-empty": {
      padding: "10px 12px",
      textAlign: "center",
      fontSize: "12px",
      color: "#71717a",
      border: "1px dashed #e4e4e7",
      borderRadius: "8px",
      background: "#ffffff"
    },
    "wf-subtle-note": {
      fontSize: "11.5px",
      color: "#71717a",
      lineHeight: "1.4"
    },
    "wf-toast": {
      position: "fixed",
      bottom: "66px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "2147483647",
      background: "#18181b",
      color: "#fafafa",
      border: "1px solid rgba(255,255,255,0.14)",
      padding: "7px 14px",
      borderRadius: "999px",
      fontSize: "12px",
      pointerEvents: "none",
      textAlign: "center"
    },
    "wf-move-card": {
      position: "fixed",
      width: "348px",
      maxWidth: "calc(100vw - 20px)",
      padding: "12px",
      zIndex: "2147483646",
      pointerEvents: "auto",
      boxSizing: "border-box"
    },
    "wf-contrast-bar": {
      position: "fixed",
      bottom: "68px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "2147483646",
      background: "#18181b",
      color: "#fafafa",
      borderRadius: "999px",
      padding: "6px 10px",
      display: "flex",
      alignItems: "center",
      gap: "8px",
      pointerEvents: "auto"
    },
    "wf-rescue-btn": {
      position: "fixed",
      zIndex: "2147483639",
      pointerEvents: "auto",
      transform: "translate(-50%, -50%)",
      background: "#eff6ff",
      color: "#1d4ed8",
      border: "1.5px dashed #2563eb",
      borderRadius: "999px",
      padding: "3px 9px",
      fontSize: "11px",
      fontWeight: "600",
      cursor: "pointer",
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
      whiteSpace: "nowrap"
    }
  };
  var FALLBACK_NARROW_STYLES = {
    "wf-dock": {
      bottom: "10px",
      padding: "3px 4px",
      gap: "1px",
      maxWidth: "calc(100vw - 8px)",
      overflowX: "auto"
    },
    "wf-grip": { display: "none" },
    "wf-qc-symbol": { display: "none" },
    "wf-qc-toggle-word": { display: "none" },
    "wf-qc-toggle": { fontSize: "11px", gap: "0" },
    "wf-seg": { minWidth: "0", flexShrink: "1", overflowX: "auto" },
    "wf-quick-choices": { bottom: "60px" },
    "wf-lbl": { display: "none" },
    "wf-btn-label": { display: "none" },
    "wf-cand-prefix": { display: "none" },
    "wf-cta-extra": { display: "none" },
    "wf-cand-btn": { padding: "0 5px", height: "26px", fontSize: "11px", maxWidth: "72px" },
    "wf-tool-btn": { padding: "0 4px", height: "28px", gap: "3px", minWidth: "25px" },
    "wf-div": { margin: "0 1px" },
    "wf-cta": { padding: "0 8px", height: "28px", fontSize: "11px", gap: "3px" },
    "wf-list-popover": { bottom: "58px", width: "calc(100vw - 16px)" },
    "wf-modal-head": { padding: "10px 12px" },
    "wf-modal-body": { padding: "10px 12px" },
    "wf-modal-foot": { padding: "10px 12px" }
  };
  function h(tag, props, children) {
    const el = document.createElement(tag);
    if (props) {
      if (!useConstructableStyles && props.className) {
        const isNarrow = typeof window !== "undefined" && window.innerWidth <= 640;
        for (const cls of String(props.className).split(/\s+/)) {
          if (FALLBACK_STYLES[cls]) Object.assign(el.style, FALLBACK_STYLES[cls]);
          if (isNarrow && FALLBACK_NARROW_STYLES[cls]) Object.assign(el.style, FALLBACK_NARROW_STYLES[cls]);
        }
      }
      for (const [k, v] of Object.entries(props)) {
        if (v === void 0 || v === null || v === false) continue;
        if (k === "className") el.className = v;
        else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
        else if (k.startsWith("on") && typeof v === "function") {
          el.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (k === "dataset" && typeof v === "object") {
          for (const [dk, dv] of Object.entries(v)) el.dataset[dk] = String(dv);
        } else if (k === "value" && "value" in el) el.value = v;
        else if (k === "checked" && "checked" in el) el.checked = Boolean(v);
        else if (v === true) el.setAttribute(k, "");
        else el.setAttribute(k, String(v));
      }
    }
    if (children !== void 0 && children !== null) {
      const list = Array.isArray(children) ? children : [children];
      for (const child of list) {
        if (child === void 0 || child === null || child === false) continue;
        if (typeof child === "string" || typeof child === "number") {
          el.appendChild(document.createTextNode(String(child)));
        } else {
          el.appendChild(child);
        }
      }
    }
    return el;
  }
  var ICON_PATHS = {
    pointer: ["M5 3l12 7-5 1.5L10 17 5 3z"],
    target: ["M12 2v4M12 18v4M2 12h4M18 12h4", "M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z"],
    text: ["M4 6h16M12 6v12M8 18h8"],
    area: ["M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4"],
    page: ["M6 3h9l4 4v14H6V3z", "M14 3v5h5M9 12h6M9 16h4"],
    list: ["M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"],
    check: ["M5 13l4 4L19 7"],
    send: ["M21 3L10 14", "M21 3l-7 18-4-7-7-4 18-7z"],
    copy: ["M9 9h10v10H9z", "M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"],
    download: ["M12 3v12M7 10l5 5 5-5M4 19h16"],
    image: ["M4 5h16v14H4z", "M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z", "M4 16l4-4 3 3 4-4 5 5"],
    up: ["M12 19V5M6 11l6-6 6 6"],
    down: ["M12 5v14M6 13l6 6 6-6"],
    close: ["M6 6l12 12M18 6L6 18"],
    grip: ["M9 6h.01M9 12h.01M9 18h.01M15 6h.01M15 12h.01M15 18h.01"],
    edit: ["M12 20h9", "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"],
    trash: ["M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"],
    pin: ["M12 21s-6-5.3-6-10a6 6 0 1 1 12 0c0 4.7-6 10-6 10z", "M12 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4z"],
    link: ["M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71", "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"],
    refresh: ["M21 12a9 9 0 1 1-3-6.7L21 8", "M21 3v5h-5"],
    lock: ["M7 11V7a5 5 0 0 1 10 0v4", "M5 11h14v10H5z"],
    move: ["M5 9l-3 3 3 3", "M9 5l3-3 3 3", "M15 19l-3 3-3-3", "M19 9l3 3-3 3", "M2 12h20", "M12 2v20"],
    sliders: ["M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3", "M1 14h6M9 8h6M17 16h6"],
    undo: ["M9 14L4 9l5-5", "M4 9h10.5a5.5 5.5 0 0 1 0 11H11"],
    eye: ["M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z", "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"],
    arrowRight: ["M5 12h14", "M13 6l6 6-6 6"],
    chevronLeft: ["M15 5l-7 7 7 7"],
    chevronDown: ["M5 9l7 7 7-7"],
    chevron: ["M9 18l6-6-6-6"]
  };
  function svgIcon(name, size) {
    const sz = size || 14;
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", String(sz));
    svg.setAttribute("height", String(sz));
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const paths = ICON_PATHS[name] || ICON_PATHS.target;
    for (const d of paths) {
      const p = document.createElementNS(ns, "path");
      p.setAttribute("d", d);
      svg.appendChild(p);
    }
    return svg;
  }
  var OVERLAY_CSS = `
  *, *::before, *::after { box-sizing: border-box; }
  :host {
    all: initial;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    font-size: 13px;
    line-height: 1.5;
    color: #18181b;
    -webkit-font-smoothing: antialiased;
  }
  .wf-stage {
    position: fixed; inset: 0; display: block; width: 100%; height: 100%;
    max-width: none; max-height: none; margin: 0; padding: 0; border: 0; outline: none;
    background: transparent; color: inherit; overflow: visible; pointer-events: none;
  }
  .wf-stage::backdrop { background: transparent; pointer-events: none; }
  button, input, textarea {
    font-family: inherit;
    font-size: inherit;
  }
  button {
    cursor: pointer;
    border: none;
    background: none;
    color: inherit;
    padding: 0;
  }
  button:focus-visible, input:focus-visible, textarea:focus-visible {
    outline: 2px solid #2563eb;
    outline-offset: 2px;
  }
  [hidden] { display: none !important; }
  .tabular { font-variant-numeric: tabular-nums; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }

  /* Capture overlays */
  .wf-capture-mask {
    position: fixed;
    inset: 0;
    z-index: 2147483640;
    cursor: crosshair;
    background: transparent;
    pointer-events: auto;
  }
  .wf-capture-mask.is-area {
    background: rgba(24, 24, 27, 0.03);
  }
  .wf-hover-box {
    position: fixed;
    pointer-events: none;
    z-index: 2147483641;
    border: 2px solid #2563eb;
    background: rgba(37, 99, 235, 0.08);
    border-radius: 4px;
    transition: all 40ms linear;
  }
  .wf-hover-label {
    position: absolute;
    left: -2px;
    top: -24px;
    background: #2563eb;
    color: #ffffff;
    font-size: 11px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    padding: 2px 6px;
    border-radius: 4px 4px 4px 0;
    white-space: nowrap;
    max-width: 280px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .wf-area-rect {
    position: fixed;
    border: 1.5px dashed #2563eb;
    background: rgba(37, 99, 235, 0.11);
    pointer-events: none;
    z-index: 2147483642;
  }
  .wf-area-dim {
    position: absolute;
    right: 0;
    bottom: -22px;
    background: #18181b;
    color: #ffffff;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    padding: 1px 6px;
    border-radius: 4px;
    white-space: nowrap;
  }

  /* Mode banner */
  .wf-mode-banner {
    position: fixed;
    top: 12px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 2147483644;
    background: #18181b;
    color: #fafafa;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 999px;
    padding: 5px 12px;
    font-size: 12px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    box-shadow: 0 8px 24px rgba(9, 9, 11, 0.16);
    max-width: calc(100vw - 24px);
    white-space: nowrap;
    pointer-events: auto;
  }
  .wf-mode-exit {
    color: #93c5fd;
    font-weight: 600;
    font-size: 11.5px;
    padding: 1px 7px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.1);
  }
  .wf-mode-exit:hover { background: rgba(255, 255, 255, 0.18); }

  /* Pins layer */
  .wf-pins-layer {
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 2147483638;
    overflow: hidden;
  }
  .wf-pin-area-box {
    position: fixed;
    border: 1.5px dashed rgba(37, 99, 235, 0.72);
    background: rgba(37, 99, 235, 0.06);
    border-radius: 4px;
    pointer-events: none;
  }
  .wf-pin-wrap {
    position: fixed;
    pointer-events: auto;
    transform: translate(-50%, -50%);
    z-index: 2147483639;
  }
  .wf-pin {
    width: 26px;
    height: 26px;
    border-radius: 50%;
    background: #18181b;
    color: #ffffff;
    border: 2px solid #ffffff;
    box-shadow: 0 2px 8px rgba(9, 9, 11, 0.28);
    font-size: 11.5px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: transform 120ms ease, background 120ms ease;
  }
  .wf-pin:hover, .wf-pin.is-active {
    background: #2563eb;
    transform: scale(1.1);
  }
  .wf-pin-tooltip {
    position: absolute;
    left: 32px;
    top: -4px;
    width: 236px;
    background: #18181b;
    color: #fafafa;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 8px;
    padding: 8px 10px;
    box-shadow: 0 8px 24px rgba(9, 9, 11, 0.22);
    font-size: 12px;
    line-height: 1.45;
    pointer-events: none;
    opacity: 0;
    visibility: hidden;
    transition: opacity 120ms ease;
    z-index: 2147483640;
  }
  .wf-pin-wrap:hover .wf-pin-tooltip,
  .wf-pin-wrap:focus-within .wf-pin-tooltip {
    opacity: 1;
    visibility: visible;
  }
  .wf-pin-tooltip.is-left {
    left: auto;
    right: 32px;
  }
  .wf-pin-tip-head {
    font-size: 11px;
    color: #a1a1aa;
    margin-bottom: 3px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wf-pin-tip-body {
    color: #fafafa;
    word-break: break-word;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .wf-pin-tip-foot {
    font-size: 10.5px;
    color: #93c5fd;
    margin-top: 4px;
  }

  /* Bottom Single-Pill Floating Island (Morph 1) */
  .wf-dock {
    position: fixed;
    bottom: 18px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 2147483645;
    background: #18181b;
    color: #fafafa;
    border: 1px solid rgba(255, 255, 255, 0.13);
    border-radius: 999px;
    padding: 4px 7px;
    box-shadow: 0 18px 42px rgba(9, 9, 11, 0.22), 0 2px 8px rgba(9, 9, 11, 0.1);
    display: flex;
    align-items: center;
    gap: 4px;
    max-width: calc(100vw - 16px);
    pointer-events: auto;
    user-select: none;
  }
  .wf-dock.is-dragged {
    transform: none;
  }
  .wf-drag-shield {
    position: fixed;
    inset: 0;
    z-index: 2147483644;
    cursor: grabbing;
    background: transparent;
    pointer-events: auto;
    user-select: none;
  }
  .wf-grip {
    width: 24px;
    height: 32px;
    border-radius: 99px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #a1a1aa;
    cursor: grab;
    flex-shrink: 0;
    touch-action: none;
  }
  .wf-grip:active { cursor: grabbing; color: #ffffff; }
  .wf-seg {
    display: inline-flex;
    background: #27272a;
    border-radius: 99px;
    padding: 2px;
    gap: 2px;
    flex-shrink: 0;
  }
  .wf-cand-btn {
    height: 28px;
    padding: 0 10px;
    border-radius: 99px;
    font-size: 12px;
    font-weight: 600;
    color: #a1a1aa;
    white-space: nowrap;
    max-width: 112px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .wf-cand-btn:hover { color: #ffffff; }
  .wf-cand-btn[aria-pressed="true"] {
    background: #ffffff;
    color: #18181b;
  }
  .wf-div {
    width: 1px;
    height: 18px;
    background: rgba(255, 255, 255, 0.14);
    margin: 0 2px;
    flex-shrink: 0;
  }
  .wf-tool-btn {
    height: 32px;
    min-width: 32px;
    padding: 0 8px;
    border-radius: 99px;
    font-size: 12px;
    font-weight: 500;
    color: #d4d4d8;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    white-space: nowrap;
    flex-shrink: 0;
    transition: background 120ms ease, color 120ms ease;
  }
  .wf-tool-btn.is-icon-only {
    width: 32px;
    padding: 0;
  }
  .wf-tool-btn:hover { background: rgba(255, 255, 255, 0.12); color: #ffffff; }
  .wf-tool-btn[aria-pressed="true"] {
    background: #2563eb;
    color: #ffffff;
  }
  .wf-dock-tip {
    position: fixed;
    z-index: 2147483647;
    background: #18181b;
    color: #fafafa;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 7px;
    padding: 5px 9px;
    font-size: 11.5px;
    line-height: 1.35;
    box-shadow: 0 8px 20px rgba(9, 9, 11, 0.24);
    pointer-events: none;
    white-space: nowrap;
    max-width: calc(100vw - 16px);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .wf-cta {
    height: 32px;
    padding: 0 13px;
    border-radius: 99px;
    background: #ffffff;
    color: #18181b;
    font-size: 12px;
    font-weight: 650;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .wf-cta:hover { background: #e4e4e7; }

  /* Shared Card */
  .wf-card {
    background: #ffffff;
    color: #18181b;
    border: 1px solid #d4d4d8;
    border-radius: 12px;
    box-shadow: 0 18px 42px rgba(9, 9, 11, 0.18), 0 2px 8px rgba(9, 9, 11, 0.08);
    pointer-events: auto;
  }

  ${quickCss}
  .wf-quick-choices.is-dragged { transform: none; }
  .wf-qc-head.is-draggable, .wf-qc-thin.is-draggable { cursor: grab; user-select: none; }
  .wf-qc-head.is-draggable:active, .wf-qc-thin.is-draggable:active, .wf-qc-grip:active { cursor: grabbing; }
  .wf-qc-thin.is-draggable { touch-action: none; }
  .wf-qc-grip:hover { background: #f4f4f5; color: #52525b; }
  .wf-dock .wf-qc-open { background: #2563eb; color: white; }
  .wf-dock .wf-seg { min-width: 0; flex-shrink: 1; overflow-x: auto; scrollbar-width: none; }
  .wf-seg .wf-cand-btn { flex-shrink: 0; }
  .wf-qc-button:focus-visible { outline-offset: -2px; }
  .wf-qc-button:hover:not(:disabled) { background: #f4f4f5; }
  .wf-qc-view:hover:not(:disabled), .wf-qc-selected:hover:not(:disabled) { background: #dbeafe; }
  .wf-qc-primary:hover:not(:disabled) { background: #1d4ed8; }
  .wf-qc-button:disabled { opacity: .5; cursor: default; }
  .wf-qc-tab.wf-qc-selected { box-shadow: inset 0 -2px #2563eb; border-radius: 5px 5px 0 0; }
  .wf-qc-tab svg { color: #2563eb; flex-shrink: 0; }
  .wf-qc-title small { background: #eff6ff; color: #1d4ed8; padding: 1px 6px; border-radius: 4px; }
  .wf-qc-selected .wf-qc-mark { background: #2563eb; border-color: #2563eb; color: white; }
  .wf-qc-line strong { max-width: 45%; }
  .wf-quick-choices.is-thin { width: max-content; min-width: min(552px, calc(100vw - 24px)); }
  .wf-qc-compact .wf-qc-label { max-width: 106px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  /* Quick List Popover above bottom capsule */
  .wf-list-popover {
    position: fixed;
    bottom: 68px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 2147483645;
    width: 400px;
    max-width: calc(100vw - 20px);
    max-height: min(62vh, 480px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .wf-pop-head {
    padding: 10px 14px;
    border-bottom: 1px solid #e4e4e7;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    background: #fafafa;
  }
  .wf-pop-title { margin: 0; font-size: 13px; font-weight: 650; color: #18181b; }
  .wf-pop-body {
    padding: 12px 14px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  /* In-Place Composer Popover */
  .wf-composer-popover {
    position: fixed;
    z-index: 2147483646;
    width: 356px;
    max-width: calc(100vw - 20px);
    padding: 12px;
  }
  .wf-comp-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
  }
  .wf-comp-head.is-draggable {
    cursor: grab;
    touch-action: none;
    user-select: none;
  }
  .wf-comp-head.is-draggable:active {
    cursor: grabbing;
  }
  .wf-comp-grip {
    color: #a1a1aa;
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
  }
  .wf-dirty-modal {
    width: min(440px, calc(100vw - 24px));
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .wf-dirty-title {
    margin: 0;
    font-size: 14px;
    font-weight: 650;
    color: #18181b;
  }
  .wf-dirty-desc {
    margin: 0;
    font-size: 12.5px;
    line-height: 1.55;
    color: #52525b;
  }
  .wf-dirty-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 2px;
  }
  .wf-comp-target {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1;
  }
  .wf-kind-pill {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 6px;
    border-radius: 5px;
    background: #eff6ff;
    color: #2563eb;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .wf-fallback-pill {
    font-size: 10.5px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 5px;
    background: #fffbeb;
    color: #b45309;
    border: 1px solid #fde68a;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .wf-selector-text {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    color: #52525b;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wf-parent-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    background: #f4f4f5;
    border: 1px solid #e4e4e7;
    border-radius: 7px;
    padding: 4px 8px;
    margin-bottom: 8px;
    font-size: 11.5px;
    color: #3f3f46;
  }
  .wf-parent-btns {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }
  .wf-mini-btn {
    padding: 3px 8px;
    border-radius: 5px;
    font-size: 11px;
    font-weight: 600;
    border: 1px solid #d4d4d8;
    background: #ffffff;
    color: #18181b;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-height: 24px;
    white-space: nowrap;
  }
  .wf-mini-btn:hover:not(:disabled) { background: #f4f4f5; }
  .wf-mini-btn:disabled { opacity: 0.42; cursor: not-allowed; }

  .wf-quote-box {
    background: #fefce8;
    border-left: 3px solid #eab308;
    padding: 6px 9px;
    border-radius: 0 6px 6px 0;
    font-size: 12px;
    color: #713f12;
    margin-bottom: 8px;
    word-break: break-word;
    max-height: 80px;
    overflow-y: auto;
  }
  .wf-textarea {
    width: 100%;
    min-height: 76px;
    padding: 8px 10px;
    border: 1px solid #d4d4d8;
    border-radius: 8px;
    font-size: 13px;
    color: #18181b;
    background: #ffffff;
    resize: vertical;
  }
  .wf-textarea:disabled {
    opacity: 0.6;
    background: #f4f4f5;
    cursor: not-allowed;
  }
  .wf-input {
    height: 32px;
    padding: 0 10px;
    border: 1px solid #d4d4d8;
    border-radius: 7px;
    font-size: 12px;
    color: #18181b;
    background: #ffffff;
    min-width: 0;
    flex: 1;
  }
  .wf-attach-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
    margin-top: 8px;
  }
  .wf-attach-hint {
    font-size: 11px;
    color: #71717a;
  }
  .wf-inline-error {
    margin-top: 6px;
    padding: 6px 8px;
    border-radius: 6px;
    background: #fef2f2;
    border: 1px solid #fecaca;
    color: #b91c1c;
    font-size: 11.5px;
    line-height: 1.4;
  }
  .wf-thumbs {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 8px;
  }
  .wf-thumb-item {
    position: relative;
    border: 1px solid #e4e4e7;
    border-radius: 6px;
    padding: 3px;
    background: #fafafa;
    width: 96px;
  }
  .wf-thumb-item.is-missing {
    border-color: #fcd34d;
    background: #fffbeb;
  }
  .wf-thumb-img {
    width: 100%;
    height: 52px;
    object-fit: cover;
    border-radius: 4px;
    display: block;
    background: #f4f4f5;
  }
  .wf-thumb-fallback {
    width: 100%;
    height: 52px;
    border-radius: 4px;
    background: #eff6ff;
    border: 1px solid #bfdbfe;
    color: #1e40af;
    font-size: 10px;
    padding: 4px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    text-align: center;
    line-height: 1.2;
  }
  .wf-thumb-size {
    font-size: 9.5px;
    color: #3b82f6;
  }
  .wf-thumb-missing {
    width: 100%;
    height: 52px;
    border-radius: 4px;
    background: #fef3c7;
    color: #92400e;
    font-size: 10px;
    padding: 4px;
    display: flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    line-height: 1.25;
  }
  .wf-thumb-name {
    font-size: 10px;
    color: #52525b;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    margin-top: 3px;
  }
  .wf-thumb-del {
    position: absolute;
    top: -6px;
    right: -6px;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    background: #18181b;
    color: #ffffff;
    font-size: 11px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .wf-comp-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 10px;
    padding-top: 8px;
    border-top: 1px solid #f4f4f5;
    flex-wrap: wrap;
  }

  /* Buttons */
  .wf-btn {
    height: 30px;
    padding: 0 11px;
    border-radius: 7px;
    font-size: 12px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    white-space: nowrap;
    border: 1px solid #d4d4d8;
    background: #ffffff;
    color: #18181b;
  }
  .wf-btn:hover:not(:disabled) { background: #f4f4f5; }
  .wf-btn:disabled { opacity: 0.48; cursor: not-allowed; }
  .wf-btn-primary {
    background: #18181b;
    border-color: #18181b;
    color: #ffffff;
  }
  .wf-btn-primary:hover:not(:disabled) { background: #27272a; }
  .wf-btn-accent {
    background: #2563eb;
    border-color: #2563eb;
    color: #ffffff;
  }
  .wf-btn-accent:hover:not(:disabled) { background: #1d4ed8; }
  .wf-btn-danger {
    color: #dc2626;
    border-color: #fecaca;
    background: #ffffff;
  }
  .wf-btn-danger:hover:not(:disabled) { background: #fef2f2; }

  /* Notes list */
  .wf-note-item {
    border: 1px solid #e4e4e7;
    border-radius: 8px;
    padding: 9px 10px;
    background: #ffffff;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .wf-note-item.is-other-cand { background: #fafafa; }
  .wf-note-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .wf-note-meta {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .wf-note-num {
    width: 19px;
    height: 19px;
    border-radius: 50%;
    background: #18181b;
    color: #ffffff;
    font-size: 11px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .wf-cand-tag {
    font-size: 10.5px;
    font-weight: 650;
    padding: 1px 6px;
    border-radius: 4px;
    background: #f4f4f5;
    color: #3f3f46;
    border: 1px solid #e4e4e7;
    white-space: nowrap;
  }
  .wf-note-target-line {
    font-size: 11px;
    color: #71717a;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wf-note-body {
    margin: 0;
    font-size: 12.5px;
    color: #18181b;
    line-height: 1.5;
    word-break: break-word;
    white-space: pre-wrap;
  }
  .wf-note-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }
  .wf-icon-btn {
    width: 24px;
    height: 24px;
    border-radius: 5px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #52525b;
  }
  .wf-icon-btn:hover:not(:disabled) { background: #f4f4f5; color: #18181b; }
  .wf-icon-btn.is-danger:hover:not(:disabled) { background: #fef2f2; color: #dc2626; }
  .wf-icon-btn:disabled { opacity: 0.42; cursor: not-allowed; }

  /* Centered Summary Modal (Morph 3) */
  .wf-modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 2147483646;
    background: rgba(9, 9, 11, 0.46);
    backdrop-filter: blur(2px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 18px 12px;
    pointer-events: auto;
  }
  .wf-modal {
    width: 680px;
    max-width: 100%;
    max-height: min(90vh, 840px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .wf-modal.is-dual-col {
    width: min(940px, calc(100vw - 24px));
  }
  .wf-modal-columns {
    display: grid;
    grid-template-columns: 1.09fr 1fr;
    overflow-wrap: anywhere;
    overflow-y: auto;
    overscroll-behavior: contain;
    flex: 1;
    min-height: 0;
  }
  .wf-modal-col {
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
  }
  .wf-modal-col + .wf-modal-col {
    border-left: 1px solid #e4e4e7;
  }
  .wf-choices-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
  }
  .wf-choices-head .wf-section-title {
    margin: 0;
  }
  .wf-choices-count {
    font-size: 11px;
    font-weight: 600;
    color: #2563eb;
    background: #eff6ff;
    border-radius: 999px;
    padding: 2px 8px;
    white-space: nowrap;
  }
  .wf-dim-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .wf-dim-card {
    border: 1px solid #e4e4e7;
    border-radius: 9px;
    padding: 10px 12px 8px;
    background: #ffffff;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .wf-dim-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-bottom: 4px;
    flex-wrap: wrap;
  }
  .wf-dim-title {
    margin: 0;
    font-size: 12.5px;
    font-weight: 650;
    color: #18181b;
  }
  .wf-dim-badges {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .wf-dim-badge {
    font-size: 10.5px;
    font-weight: 600;
    color: #52525b;
    background: #f4f4f5;
    border-radius: 4px;
    padding: 1px 6px;
    white-space: nowrap;
  }
  .wf-dim-opt-row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .wf-dim-opt-btn {
    overflow-wrap: anywhere;
    flex: 1;
    min-width: 0;
    min-height: 29px;
    padding: 4px 7px;
    border-radius: 6px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    text-align: left;
    font-size: 12px;
    color: #27272a;
    transition: background 120ms ease, color 120ms ease;
  }
  .wf-dim-opt-btn:hover:not(:disabled) {
    background: #f4f4f5;
  }
  .wf-dim-opt-btn::before {
    content: "";
    display: inline-block;
    width: 13px;
    height: 13px;
    border-radius: 50%;
    border: 1.5px solid #a1a1aa;
    flex-shrink: 0;
  }
  .wf-dim-opt-btn.is-multi::before {
    border-radius: 3px;
  }
  .wf-dim-opt-btn[aria-pressed="true"] {
    color: #1d4ed8;
    background: #eff6ff;
    font-weight: 600;
  }
  .wf-dim-opt-btn[aria-pressed="true"]::before {
    border: 4px solid #2563eb;
  }
  .wf-dim-opt-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .wf-dim-opt-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    max-width: 64%;
    gap: 4px;
  }
  .wf-dim-view-btn {
    font-size: 11px;
    font-weight: 600;
    max-width: 100%;
    overflow-wrap: anywhere;
    color: #1d4ed8;
    background: #eff6ff;
    border: 1px solid #bfdbfe;
    padding: 4px 7px;
    border-radius: 16px;
  }
  .wf-dim-view-btn.is-current {
    background: #dbeafe;
    color: #1e40af;
    border-color: #93c5fd;
  }
  .wf-dim-view-btn:hover { border-color: #2563eb; }
  .wf-dim-neutral {
    display: flex;
    align-items: center;
    gap: 10px;
    padding-top: 5px;
    margin-top: 3px;
    border-top: 1px solid #f4f4f5;
    flex-wrap: wrap;
  }
  .wf-dim-neutral .wf-dim-opt-btn {
    flex: 0 1 auto;
    font-size: 11.5px;
    color: #71717a;
    min-height: 25px;
    padding: 2px 7px;
  }
  .wf-dim-neutral .wf-dim-opt-btn[aria-pressed="true"] {
    color: #18181b;
    background: #f4f4f5;
  }
  .wf-dim-neutral .wf-dim-opt-btn[aria-pressed="true"]::before {
    border-color: #18181b;
  }
  @media (max-width: 860px) {
    .wf-modal.is-dual-col {
      width: min(620px, calc(100vw - 20px));
    }
    .wf-modal-columns {
      display: block;
    }
    .wf-modal-col + .wf-modal-col {
      border-left: none;
      border-top: 1px solid #e4e4e7;
    }
  }
  .wf-modal-head {
    flex-shrink: 0;
    padding: 12px 18px;
    border-bottom: 1px solid #e4e4e7;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    background: #fafafa;
    flex-wrap: wrap;
  }
  .wf-modal-title { margin: 0; font-size: 15px; font-weight: 650; color: #18181b; }
  .wf-modal-sub { font-size: 11.5px; color: #71717a; margin-top: 2px; }
  .wf-modal-body {
    padding: 14px 18px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
    flex: 1;
    min-height: 0;
  }
  .wf-section-title {
    margin: 0 0 8px;
    font-size: 12px;
    font-weight: 650;
    color: #52525b;
    letter-spacing: 0.01em;
  }
  .wf-export-toggle {
    background: transparent;
    color: #52525b;
  }
  .wf-export-panel {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 8px 10px;
    background: #fff;
    border: 1px solid #e4e4e7;
    border-radius: 8px;
  }
  .wf-modal-foot {
    flex-shrink: 0;
    max-height: 52vh;
    overflow-y: auto;
    overflow-wrap: anywhere;
    padding: 12px 18px;
    border-top: 1px solid #e4e4e7;
    background: #fafafa;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  /* Preferences */
  .wf-pref-chips {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .wf-pref-chip {
    padding: 4px 10px;
    border-radius: 7px;
    font-size: 12px;
    font-weight: 550;
    border: 1px solid #d4d4d8;
    background: #ffffff;
    color: #3f3f46;
    min-height: 28px;
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .wf-pref-chip:hover:not(:disabled) { border-color: #a1a1aa; color: #18181b; }
  .wf-pref-chip:disabled { opacity: 0.48; cursor: not-allowed; }
  .wf-pref-chip[aria-pressed="true"] {
    background: #2563eb;
    border-color: #2563eb;
    color: #ffffff;
  }
  .wf-pref-chip.is-neutral[aria-pressed="true"] {
    background: #18181b;
    border-color: #18181b;
    color: #ffffff;
  }

  /* Status & Delivery */
  .wf-status-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    border-radius: 8px;
    font-size: 12px;
    flex-wrap: wrap;
  }
  .wf-status-row.is-local {
    background: #ecfdf5;
    border: 1px solid #a7f3d0;
    color: #065f46;
  }
  .wf-status-row.is-offline {
    background: #fffbeb;
    border: 1px solid #fde68a;
    color: #92400e;
  }
  .wf-status-row.is-info {
    background: #eff6ff;
    border: 1px solid #bfdbfe;
    color: #1e3a8a;
  }
  .wf-pair-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .wf-md-preview {
    background: #18181b;
    color: #e4e4e7;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    line-height: 1.45;
    padding: 9px 10px;
    border-radius: 8px;
    max-height: 150px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
    margin: 0;
  }
  .wf-banner {
    padding: 8px 10px;
    border-radius: 7px;
    font-size: 12px;
    line-height: 1.45;
  }
  .wf-banner.is-ok {
    background: #ecfdf5;
    border: 1px solid #a7f3d0;
    color: #065f46;
  }
  .wf-banner.is-warn {
    background: #fffbeb;
    border: 1px solid #fde68a;
    color: #92400e;
  }
  .wf-banner.is-error {
    background: #fef2f2;
    border: 1px solid #fecaca;
    color: #b91c1c;
  }

  .wf-empty {
    padding: 10px 12px;
    text-align: center;
    font-size: 12px;
    color: #71717a;
    border: 1px dashed #e4e4e7;
    border-radius: 8px;
    background: #ffffff;
  }
  .wf-subtle-note {
    font-size: 11.5px;
    color: #71717a;
    line-height: 1.4;
  }
  .wf-row-between {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .wf-row-gap {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  /* Style / Text Tweaks Panel inside Composer */
  .wf-composer-popover.is-tweaks-open {
    width: 392px;
  }
  .wf-tweak-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-bottom: 8px;
    flex-wrap: wrap;
  }
  .wf-tweak-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 8px;
    border-radius: 6px;
    font-size: 11.5px;
    font-weight: 600;
    border: 1px solid #d4d4d8;
    background: #fafafa;
    color: #18181b;
  }
  .wf-tweak-toggle:hover:not(:disabled) {
    background: #f4f4f5;
    border-color: #a1a1aa;
  }
  .wf-tweak-toggle:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .wf-tweak-toggle[aria-expanded="true"] {
    background: #eff6ff;
    border-color: #93c5fd;
    color: #1d4ed8;
  }
  .wf-tweak-disabled-hint {
    font-size: 11px;
    color: #b45309;
    background: #fffbeb;
    border: 1px solid #fde68a;
    border-radius: 6px;
    padding: 4px 8px;
    margin-bottom: 8px;
    line-height: 1.4;
  }
  .wf-tweak-panel {
    border: 1px solid #e4e4e7;
    border-radius: 8px;
    background: #fafafa;
    padding: 8px 10px;
    margin-bottom: 8px;
    max-height: 248px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .wf-tweak-group-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 11px;
    font-weight: 650;
    color: #3f3f46;
  }
  .wf-tweak-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }
  .wf-tweak-grid.is-2col {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .wf-tweak-field {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .wf-tweak-field-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    font-size: 10.5px;
    color: #52525b;
  }
  .wf-tweak-field.is-changed .wf-tweak-field-head {
    color: #1d4ed8;
    font-weight: 600;
  }
  .wf-tweak-input,
  .wf-tweak-select {
    width: 100%;
    height: 26px;
    padding: 0 6px;
    border: 1px solid #d4d4d8;
    border-radius: 5px;
    font-size: 11.5px;
    color: #18181b;
    background: #ffffff;
    min-width: 0;
  }
  .wf-tweak-field.is-changed .wf-tweak-input,
  .wf-tweak-field.is-changed .wf-tweak-select {
    border-color: #2563eb;
    background: #eff6ff;
  }
  .wf-tweak-input[aria-invalid="true"] {
    border-color: #dc2626;
    background: #fef2f2;
  }
  .wf-tweak-input:disabled,
  .wf-tweak-select:disabled {
    opacity: 0.55;
    cursor: not-allowed;
    background: #f4f4f5;
  }
  .wf-tweak-color-wrap {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }
  .wf-tweak-color-picker {
    width: 24px;
    height: 24px;
    padding: 1px;
    border: 1px solid #d4d4d8;
    border-radius: 5px;
    background: #ffffff;
    flex-shrink: 0;
    cursor: pointer;
  }
  .wf-tweak-undo {
    width: 18px;
    height: 18px;
    border-radius: 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #2563eb;
    background: #eff6ff;
    flex-shrink: 0;
  }
  .wf-tweak-undo:hover { background: #dbeafe; }
  .wf-tweak-switch-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px;
    border-radius: 6px;
    border: 1px solid #e4e4e7;
    background: #ffffff;
    font-size: 11.5px;
    color: #18181b;
  }
  .wf-tweak-switch-row.is-changed {
    border-color: #2563eb;
    background: #eff6ff;
  }
  .wf-tweak-switch-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    cursor: pointer;
    font-weight: 550;
  }

  /* Move Intent Card & SVG Guide Layer */
  .wf-move-svg {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    pointer-events: none;
    z-index: 2147483637;
    overflow: visible;
  }
  .wf-move-card {
    position: fixed;
    width: 348px;
    max-width: calc(100vw - 20px);
    padding: 12px;
    z-index: 2147483646;
    pointer-events: auto;
  }
  .wf-move-rels {
    display: flex;
    gap: 4px;
    background: #f4f4f5;
    padding: 3px;
    border-radius: 8px;
    margin-bottom: 8px;
  }
  .wf-move-rel-btn {
    flex: 1;
    height: 28px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 600;
    color: #52525b;
    background: transparent;
    transition: background 120ms ease, color 120ms ease;
  }
  .wf-move-rel-btn:hover { color: #18181b; }
  .wf-move-rel-btn[aria-pressed="true"] {
    background: #2563eb;
    color: #ffffff;
  }
  .wf-move-route {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 8px;
    min-width: 0;
  }
  .wf-move-chip {
    flex: 1;
    min-width: 0;
    padding: 4px 7px;
    border-radius: 6px;
    background: #f4f4f5;
    border: 1px solid #e4e4e7;
    font-size: 11px;
    color: #27272a;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wf-move-arrow {
    color: #2563eb;
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
  }

  /* Hidden element in-place rescue placeholder */
  .wf-rescue-box {
    position: fixed;
    border: 1.5px dashed #2563eb;
    background: rgba(37, 99, 235, 0.07);
    border-radius: 6px;
    pointer-events: none;
    z-index: 2147483638;
  }
  .wf-rescue-btn {
    position: fixed;
    z-index: 2147483639;
    pointer-events: auto;
    transform: translate(-50%, -50%);
    background: #eff6ff;
    color: #1d4ed8;
    border: 1.5px dashed #2563eb;
    border-radius: 999px;
    padding: 3px 9px;
    font-size: 11px;
    font-weight: 650;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    box-shadow: 0 2px 8px rgba(37, 99, 235, 0.16);
  }
  .wf-rescue-btn:hover {
    background: #dbeafe;
  }

  /* Note card diff chips (styleTweaks / textOverride / move) */
  .wf-diff-list {
    display: flex;
    flex-direction: column;
    gap: 3px;
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 6px;
    padding: 5px 7px;
    font-size: 11px;
    color: #334155;
  }
  .wf-diff-row {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    line-height: 1.35;
  }
  .wf-diff-prop {
    font-weight: 600;
    color: #475569;
  }
  .wf-diff-orig {
    color: #64748b;
    text-decoration: line-through;
  }
  .wf-diff-val {
    color: #1d4ed8;
    font-weight: 600;
  }
  .wf-color-swatch {
    width: 10px;
    height: 10px;
    border-radius: 2px;
    border: 1px solid rgba(0, 0, 0, 0.2);
    display: inline-block;
    vertical-align: -1px;
    margin-right: 3px;
  }

  /* Compare Original floating bottom bar (collapsed summary modal) */
  .wf-contrast-bar {
    position: fixed;
    bottom: 68px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 2147483646;
    background: #18181b;
    color: #fafafa;
    border: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 999px;
    padding: 6px 10px 6px 14px;
    box-shadow: 0 14px 36px rgba(9, 9, 11, 0.28);
    display: inline-flex;
    align-items: center;
    gap: 8px;
    pointer-events: auto;
    max-width: calc(100vw - 20px);
    white-space: nowrap;
  }
  .wf-contrast-label {
    font-size: 12px;
    font-weight: 600;
    color: #e4e4e7;
  }
  .wf-contrast-btn {
    height: 26px;
    padding: 0 10px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 600;
    background: rgba(255, 255, 255, 0.14);
    color: #ffffff;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .wf-contrast-btn:hover { background: rgba(255, 255, 255, 0.24); }
  .wf-contrast-btn.is-primary {
    background: #2563eb;
    color: #ffffff;
  }
  .wf-contrast-btn.is-primary:hover { background: #1d4ed8; }
  .wf-mini-btn[aria-pressed="true"] {
    background: #18181b;
    border-color: #18181b;
    color: #ffffff;
  }

  /* Toast (Bottom Pill above dock) */
  .wf-toast {
    position: fixed;
    bottom: 66px;
    top: auto;
    left: 50%;
    transform: translateX(-50%);
    z-index: 2147483647;
    background: #18181b;
    color: #fafafa;
    border: 1px solid rgba(255, 255, 255, 0.14);
    padding: 7px 14px;
    border-radius: 999px;
    font-size: 12px;
    box-shadow: 0 8px 24px rgba(9, 9, 11, 0.22);
    pointer-events: none;
    max-width: min(420px, calc(100vw - 24px));
    text-align: center;
  }
  .wf-toast.is-below-banner {
    bottom: 66px;
  }

  /* Narrow Screen Safety (390x844 zero horizontal overflow) */
  @media (max-width: 640px) {
    .wf-dock {
      bottom: 10px;
      padding: 3px 4px;
      gap: 1px;
      max-width: calc(100vw - 8px);
      overflow-x: auto;
    }
    .wf-qc-symbol, .wf-qc-toggle-word { display: none; }
    .wf-quick-choices { bottom: 60px; }
    .wf-qc-head { padding: 5px 6px; gap: 2px; }
    .wf-qc-tab { max-width: 100%; }
    .wf-tool-btn .wf-lbl, .wf-cta-extra, .wf-grip { display: none; }
    .wf-cand-btn { padding: 0 5px; height: 26px; font-size: 11px; max-width: 72px; white-space: nowrap; }
    .wf-tool-btn { min-width: 25px; padding: 0 4px; height: 28px; gap: 3px; font-size: 11px; }
    .wf-tool-btn.is-icon-only { width: 25px; padding: 0; }
    .wf-div { margin: 0 1px; }
    .wf-cta { padding: 0 8px; height: 28px; font-size: 11px; gap: 3px; }
    .wf-list-popover { bottom: 58px; width: calc(100vw - 16px); }
    .wf-toast, .wf-toast.is-below-banner { bottom: 54px; }
    .wf-modal-head, .wf-modal-body, .wf-modal-foot { padding: 10px 12px; }
  }
  .wf-toast.is-top { top: 16px; bottom: auto; overflow-wrap: anywhere; }
`;

  // src/core/dom.mjs
  var CLOSED_SHADOW_HOSTS = typeof WeakSet === "function" ? /* @__PURE__ */ new WeakSet() : null;
  function installClosedShadowTracker() {
    try {
      if (CLOSED_SHADOW_HOSTS && typeof Element !== "undefined" && Element.prototype && typeof Element.prototype.attachShadow === "function") {
        const origAttachShadow = Element.prototype.attachShadow;
        Element.prototype.attachShadow = function attachShadow(init) {
          const root = origAttachShadow.call(this, init);
          if (init && init.mode === "closed") {
            CLOSED_SHADOW_HOSTS.add(this);
          }
          return root;
        };
      }
    } catch {
    }
  }
  function isFormOrPasswordElement(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (el.isContentEditable) return true;
    if (el.hasAttribute && el.hasAttribute("contenteditable")) {
      const ce = String(el.getAttribute("contenteditable") || "").trim().toLowerCase();
      if (ce !== "false") return true;
    }
    return false;
  }
  function isInsideFormOrPassword(node) {
    let cur = node && node.nodeType === 1 ? node : node ? node.parentElement : null;
    while (cur && cur.nodeType === 1) {
      if (isFormOrPasswordElement(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  function rangeIntersectsFormOrEditable(range) {
    if (!range) return false;
    if (isInsideFormOrPassword(range.startContainer) || isInsideFormOrPassword(range.endContainer) || isInsideFormOrPassword(range.commonAncestorContainer)) {
      return true;
    }
    const root = range.commonAncestorContainer;
    if (!root) return false;
    if (root.nodeType === 1 && isFormOrPasswordElement(root)) return true;
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walker.nextNode();
      while (node) {
        if (isFormOrPasswordElement(node)) {
          try {
            if (range.intersectsNode(node)) return true;
          } catch {
          }
        }
        node = walker.nextNode();
      }
    } catch {
    }
    return false;
  }
  function extractSafeTextFromRange(root, boundaryRange, overlayHost) {
    if (!root || !boundaryRange) return "";
    const parts = [];
    const isExcludedAncestor = (node) => {
      let cur = node && node.nodeType === 1 ? node : node ? node.parentElement : null;
      while (cur && cur.nodeType === 1) {
        if (overlayHost && (cur === overlayHost || overlayHost.contains(cur))) return true;
        const t = cur.tagName.toUpperCase();
        if (t === "SCRIPT" || t === "STYLE" || t === "NOSCRIPT" || isFormOrPasswordElement(cur)) return true;
        if (cur === root) break;
        cur = cur.parentElement;
      }
      return false;
    };
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let tn = walker.nextNode();
      while (tn) {
        if (!isExcludedAncestor(tn)) {
          let intersects = false;
          try {
            intersects = boundaryRange.intersectsNode(tn);
          } catch {
            intersects = false;
          }
          if (intersects) {
            const val = String(tn.nodeValue || "");
            const start = tn === boundaryRange.startContainer ? boundaryRange.startOffset : 0;
            const end = tn === boundaryRange.endContainer ? boundaryRange.endOffset : val.length;
            if (end > start) {
              parts.push(val.slice(start, end));
            }
          }
        }
        tn = walker.nextNode();
      }
    } catch {
      return "";
    }
    return parts.join("");
  }
  function extractSafeText(el, maxLen) {
    const limit = maxLen || 120;
    if (!el || el.nodeType !== 1) return "";
    const tag = el.tagName.toUpperCase();
    if (tag === "INPUT") {
      const type = String(el.getAttribute("type") || "text").toLowerCase();
      const label = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "").trim();
      if (type === "password") return (label || "\u5BC6\u7801\u8F93\u5165\u6846").slice(0, limit);
      return label.slice(0, limit);
    }
    if (tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable) {
      return (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "").trim().slice(0, limit);
    }
    const chunks = [];
    let len = 0;
    const walk = (node) => {
      if (!node || len >= limit) return;
      if (node.nodeType === 3) {
        const s = String(node.nodeValue || "").replace(/\s+/g, " ");
        if (s.trim()) {
          chunks.push(s);
          len += s.length;
        }
        return;
      }
      if (node.nodeType !== 1) return;
      const t = node.tagName.toUpperCase();
      if (t === "SCRIPT" || t === "STYLE" || t === "NOSCRIPT" || t === "INPUT" || t === "TEXTAREA" || t === "SELECT") return;
      if (node.isContentEditable) return;
      for (const child of node.childNodes) {
        walk(child);
        if (len >= limit) break;
      }
    };
    walk(el);
    const joined = chunks.join("").replace(/\s+/g, " ").trim();
    if (joined) return joined.slice(0, limit);
    const attrText = (el.getAttribute("aria-label") || el.getAttribute("alt") || el.getAttribute("title") || "").trim();
    return attrText.slice(0, limit);
  }
  function inferRole(el) {
    if (!el || el.nodeType !== 1) return "region";
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.trim().toLowerCase();
    const tag = el.tagName.toLowerCase();
    const map = {
      a: "link",
      button: "button",
      input: "textbox",
      textarea: "textbox",
      select: "combobox",
      img: "img",
      nav: "navigation",
      main: "main",
      aside: "complementary",
      header: "banner",
      footer: "contentinfo",
      dialog: "dialog",
      table: "table",
      tr: "row",
      td: "cell",
      th: "columnheader",
      ul: "list",
      ol: "list",
      li: "listitem",
      h1: "heading",
      h2: "heading",
      h3: "heading",
      h4: "heading",
      h5: "heading",
      h6: "heading",
      form: "form",
      section: "region",
      article: "article",
      iframe: "iframe",
      canvas: "canvas"
    };
    return map[tag] || tag;
  }
  function findContainerLabel(el) {
    let cur = el && el.nodeType === 1 ? el.parentElement : null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur.matches && cur.matches(CONTAINER_SELECTOR)) {
        const aria = cur.getAttribute("aria-label");
        if (aria && aria.trim()) return aria.trim().slice(0, 80);
        const heading = cur.querySelector("h1,h2,h3,h4,h5,h6,legend,caption,[data-section-title]");
        if (heading) {
          const ht = extractSafeText(heading, 80);
          if (ht) return ht;
        }
        const fallback = extractSafeText(cur, 64);
        if (fallback) return fallback;
      }
      cur = cur.parentElement;
    }
    return null;
  }
  function findSourceRef(el) {
    let cur = el && el.nodeType === 1 ? el : null;
    while (cur && cur.nodeType === 1) {
      const ref = cur.getAttribute("data-source-ref");
      if (ref && ref.trim()) return ref.trim();
      cur = cur.parentElement;
    }
    return null;
  }
  function findStableId(el) {
    let cur = el && el.nodeType === 1 ? el : null;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 5) {
      const testId = cur.getAttribute("data-testid") || cur.getAttribute("data-test-id") || cur.getAttribute("data-anchor");
      if (testId && testId.trim()) return testId.trim();
      if (cur.id && cur.id.trim() && cur.id !== "wf-overlay-host" && !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(cur.id)) {
        return cur.id.trim();
      }
      cur = cur.parentElement;
      depth++;
    }
    return null;
  }
  function cssEscapeIdent(str) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(str);
    return String(str).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }
  function buildSelectorHint(el) {
    if (!el || el.nodeType !== 1) return "body";
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && depth < 4) {
      const tag = cur.tagName.toLowerCase();
      const testId = cur.getAttribute("data-testid") || cur.getAttribute("data-anchor");
      if (testId) {
        const attr = cur.hasAttribute("data-testid") ? "data-testid" : "data-anchor";
        parts.unshift(`[${attr}="${testId.replace(/"/g, '\\"')}"]`);
        break;
      }
      if (cur.id && cur.id !== "wf-overlay-host") {
        parts.unshift(`#${cssEscapeIdent(cur.id)}`);
        break;
      }
      let seg = tag;
      const parent = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sameTag.length > 1) {
          seg += `:nth-of-type(${sameTag.indexOf(cur) + 1})`;
        }
      }
      parts.unshift(seg);
      cur = parent;
      depth++;
    }
    return parts.join(" > ") || el.tagName.toLowerCase();
  }
  function promoteDecorativeTarget(el) {
    if (!el || el.nodeType !== 1) return el;
    const tag = el.tagName.toUpperCase();
    if (DECORATIVE_TAGS.has(tag)) {
      const interactive = el.closest ? el.closest(INTERACTIVE_SELECTOR) : null;
      if (interactive && interactive !== document.body && interactive !== document.documentElement) {
        return interactive;
      }
      if (tag !== "SPAN" && el.parentElement && el.parentElement !== document.body) {
        const svgAncestor = el.closest ? el.closest("svg") : null;
        if (svgAncestor && svgAncestor.parentElement && svgAncestor.parentElement !== document.body) {
          return svgAncestor.parentElement;
        }
      }
    }
    return el;
  }
  function isRegionFallbackElement(el) {
    if (!el || el.nodeType !== 1) return true;
    const tag = el.tagName.toUpperCase();
    if (tag === "CANVAS" || tag === "OBJECT" || tag === "EMBED") return true;
    if (tag === "IFRAME") {
      try {
        const doc = el.contentDocument;
        if (!doc) return true;
        void doc.location.href;
      } catch {
        return true;
      }
      return true;
    }
    if (CLOSED_SHADOW_HOSTS && CLOSED_SHADOW_HOSTS.has(el)) {
      return true;
    }
    if ((tag.includes("-") || SHADOW_HOST_TAGS.has(tag)) && !el.shadowRoot && el.childNodes.length === 0) {
      return true;
    }
    return false;
  }
  var composingActive = false;
  function setComposingActive(active) {
    composingActive = Boolean(active);
  }
  function isImeEvent(e) {
    return Boolean(composingActive || e && (e.isComposing || e.keyCode === 229 || e.which === 229));
  }
  function isNodeEditable(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = node.tagName.toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (node.isContentEditable) return true;
    return false;
  }
  function isEventInEditable(e) {
    if (e && typeof e.composedPath === "function") {
      const path = e.composedPath();
      for (const n of path) {
        if (isNodeEditable(n)) return true;
      }
    }
    if (e && e.target && isNodeEditable(e.target)) return true;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (active && isNodeEditable(active)) return true;
    if (active && active.shadowRoot && isNodeEditable(active.shadowRoot.activeElement)) return true;
    return false;
  }
  function whenReady(fn) {
    if (document.documentElement) {
      fn();
    } else {
      document.addEventListener("DOMContentLoaded", fn, { once: true });
    }
  }
  function createShadowMount({ frameActive = true, isFrameActuallyVisible = () => true } = {}) {
    const host = document.createElement("div");
    host.id = "wf-overlay-host";
    host.setAttribute("data-wf-overlay", "1");
    host.style.cssText = "position:fixed;inset:0;width:0;height:0;overflow:visible;z-index:2147483647;pointer-events:none;";
    document.documentElement.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });
    try {
      if (typeof CSSStyleSheet === "function" && CSSStyleSheet.prototype && typeof CSSStyleSheet.prototype.replaceSync === "function" && "adoptedStyleSheets" in shadow) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(OVERLAY_CSS);
        shadow.adoptedStyleSheets = [sheet];
        setUseConstructableStyles(true);
      }
    } catch {
      setUseConstructableStyles(false);
    }
    shadow.addEventListener("compositionstart", () => {
      setComposingActive(true);
    }, true);
    shadow.addEventListener("compositionend", () => {
      setComposingActive(false);
    }, true);
    document.addEventListener("compositionstart", () => {
      setComposingActive(true);
    }, true);
    document.addEventListener("compositionend", () => {
      setComposingActive(false);
    }, true);
    const stage = h("dialog", { className: "wf-stage" });
    shadow.appendChild(stage);
    const topLayer = createTopLayer(stage, {
      constructableStyles: getUseConstructableStyles(),
      frameActive,
      isFrameActuallyVisible
    });
    return { host, shadow, stage, topLayer };
  }

  // src/core/anchor.mjs
  function normalizeAnchor(value) {
    if (typeof value !== "string") return null;
    const anchor = value.trim();
    const key = anchor.replace(/^#/, "");
    if (!key || [...key].length > 120 || /\p{Cc}/u.test(key)) return null;
    return { anchor, key, escapedKey: key.replace(/["\\]/g, "\\$&") };
  }
  function findAnchor(doc, win, overlayHost, { key, escapedKey }) {
    let found = false;
    for (const matches of [
      () => doc.querySelectorAll(`[data-anchor="${escapedKey}"]`),
      () => [doc.getElementById(key)],
      () => doc.querySelectorAll(`a[name="${escapedKey}"]`)
    ]) {
      for (const el of matches()) {
        if (!el || overlayHost?.contains(el)) continue;
        found = true;
        const rect = el.getBoundingClientRect();
        if ((rect.width || rect.height) && win.getComputedStyle(el).visibility === "visible" && (!el.checkVisibility || el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) {
          return { found, visible: true, element: el };
        }
      }
    }
    return { found, visible: false, element: null };
  }
  var scrollTails = /* @__PURE__ */ new WeakMap();
  function releaseAnchorSpace(doc) {
    scrollTails.get(doc)?.remove();
    scrollTails.delete(doc);
  }
  function computeAnchorAvoidance(cardRect, viewportHeight, margin = 12) {
    if (!cardRect || !Number.isFinite(viewportHeight) || viewportHeight <= 0) {
      return { avoidTopPx: 0, avoidBottomPx: 0 };
    }
    const spaceAbove = Math.max(0, cardRect.top - margin);
    const spaceBelow = Math.max(0, viewportHeight - cardRect.bottom - margin);
    if (spaceBelow > spaceAbove) {
      return { avoidTopPx: Math.max(0, Math.ceil(cardRect.bottom + margin)), avoidBottomPx: 0 };
    }
    return { avoidTopPx: 0, avoidBottomPx: Math.max(0, Math.ceil(viewportHeight - cardRect.top + margin)) };
  }
  function findPinnedPosition(element, root, win) {
    for (let node = element; node && node !== root && node.nodeType === 1; node = node.parentElement) {
      const pos = win.getComputedStyle?.(node)?.position;
      if (pos === "fixed" || pos === "sticky") return { kind: pos, node };
    }
    return null;
  }
  function viewportRectOf(rect, top = rect.top) {
    const left = Number.isFinite(rect.left) ? rect.left : 0;
    return {
      left,
      top,
      right: left + rect.width,
      bottom: top + rect.height,
      width: rect.width,
      height: rect.height
    };
  }
  function scrollToAnchor(doc, win, element, { avoidTopPx = 0, avoidBottomPx = 0 } = {}) {
    const options = { behavior: "smooth", block: "center", inline: "nearest" };
    const topAvoid = Number.isFinite(avoidTopPx) && avoidTopPx > 0 ? avoidTopPx : 0;
    const bottomAvoid = Number.isFinite(avoidBottomPx) && avoidBottomPx > 0 ? avoidBottomPx : 0;
    if (bottomAvoid <= 0) releaseAnchorSpace(doc);
    if (topAvoid <= 0 && bottomAvoid <= 0) {
      element.scrollIntoView(options);
      return null;
    }
    const root = doc.scrollingElement;
    const rect = element.getBoundingClientRect();
    const pinned = findPinnedPosition(element, root, win);
    const inViewport = rect.top >= 0 && rect.top + rect.height <= win.innerHeight;
    const fixed = pinned?.kind === "fixed" ? pinned.node : null;
    if (fixed === element) return viewportRectOf(rect);
    for (let parent = element.parentElement; parent && parent !== root; parent = parent.parentElement) {
      if (parent.scrollHeight > parent.clientHeight && /^(auto|scroll|overlay)$/.test(win.getComputedStyle(parent).overflowY)) {
        const parentRect = parent.getBoundingClientRect?.();
        if (pinned && inViewport && parentRect && rect.top >= parentRect.top && rect.top + rect.height <= parentRect.bottom) {
          if (parent === fixed) break;
          continue;
        }
        const alignEnd = topAvoid > 0 && bottomAvoid <= 0;
        element.scrollIntoView({ ...options, block: alignEnd ? "end" : "start" });
        if (!parentRect) return null;
        const maxParentScroll = Math.max(0, parent.scrollHeight - parent.clientHeight);
        const curParentScroll = Number.isFinite(parent.scrollTop) ? parent.scrollTop : 0;
        const elTopInParent = curParentScroll + (rect.top - parentRect.top);
        const desiredParentScroll = alignEnd ? Math.max(0, Math.min(maxParentScroll, elTopInParent + rect.height - parent.clientHeight)) : Math.max(0, Math.min(maxParentScroll, elTopInParent));
        let finalTop2 = rect.top - (desiredParentScroll - curParentScroll);
        if (pinned?.kind === "sticky" && !inViewport && root) {
          const pageTop = win.scrollY + finalTop2;
          const desired = alignEnd ? pageTop + rect.height - win.innerHeight : pageTop;
          finalTop2 = pageTop - Math.max(0, Math.min(root.scrollHeight - win.innerHeight, desired));
        }
        return viewportRectOf(rect, finalTop2);
      }
      if (parent === fixed) break;
    }
    if (fixed || pinned && inViewport) return viewportRectOf(rect);
    const safeTop = topAvoid;
    const safeBottom = Math.max(safeTop + 1, win.innerHeight - bottomAvoid);
    const available = Math.max(1, safeBottom - safeTop);
    const desiredViewportTop = safeTop + Math.max(0, (available - rect.height) / 2);
    const top = Math.max(0, win.scrollY + rect.top - desiredViewportTop);
    if (bottomAvoid > 0 && root && top + win.innerHeight > root.scrollHeight) {
      const tail = scrollTails.get(doc) ?? doc.createElement("div");
      tail.setAttribute("aria-hidden", "true");
      Object.assign(tail.style, {
        position: "absolute",
        left: "0",
        top: Math.ceil(top + win.innerHeight - 1) + "px",
        width: "1px",
        height: "1px",
        visibility: "hidden",
        pointerEvents: "none"
      });
      if (!tail.isConnected) doc.documentElement.appendChild(tail);
      scrollTails.set(doc, tail);
    }
    win.scrollTo({ top, behavior: options.behavior });
    const effectiveScrollHeight = bottomAvoid > 0 && root ? Math.max(root.scrollHeight, Math.ceil(top + win.innerHeight)) : root ? root.scrollHeight : top + win.innerHeight;
    const maxScrollY = Math.max(0, effectiveScrollHeight - win.innerHeight);
    const finalScrollY = Math.max(0, Math.min(maxScrollY, top));
    let finalTop = win.scrollY + rect.top - finalScrollY;
    if (pinned?.kind === "sticky") {
      const style = win.getComputedStyle?.(pinned.node);
      const stickyTop = style ? Number.parseFloat(style.top) : NaN;
      const stickyBottom = style ? Number.parseFloat(style.bottom) : NaN;
      const nodeRect = pinned.node === element ? rect : pinned.node.getBoundingClientRect?.();
      const relOffsetTop = nodeRect ? rect.top - nodeRect.top : 0;
      if (Number.isFinite(stickyTop)) finalTop = Math.max(stickyTop + relOffsetTop, finalTop);
      if (Number.isFinite(stickyBottom) && nodeRect) {
        finalTop = Math.min(win.innerHeight - stickyBottom - nodeRect.height + relOffsetTop, finalTop);
      }
    }
    return viewportRectOf(rect, finalTop);
  }
  async function locateAnchorInDocument(doc, win, overlayHost, anchor, isStale = () => false, { avoidTopPx = 0, avoidBottomPx = 0 } = {}) {
    const target = normalizeAnchor(anchor);
    if (!target || isStale()) return { anchor, hashChanged: false, found: false, visible: false, element: null, targetRect: null };
    let result = findAnchor(doc, win, overlayHost, target);
    let hashChanged = false;
    if (!result.visible && target.anchor.startsWith("#") && !isStale()) {
      try {
        const before = win.location.hash;
        win.location.hash = target.anchor;
        hashChanged = before !== win.location.hash;
        await new Promise((resolve) => win.setTimeout(() => win.requestAnimationFrame(resolve), 0));
        if (!isStale()) result = findAnchor(doc, win, overlayHost, target);
      } catch {
      }
    }
    const targetRect = !isStale() && result.element ? scrollToAnchor(doc, win, result.element, { avoidTopPx, avoidBottomPx }) : null;
    return { ...result, anchor: target.anchor, hashChanged, targetRect };
  }
  function createAnchorHighlighter(stage, capture) {
    let stop2;
    return (element) => {
      stop2?.();
      if (!element) return;
      const draw = () => capture.showHoverForElement(element);
      draw();
      const box = stage.querySelector(".wf-hover-box");
      const pulse = box.animate?.([{ opacity: 1 }, { opacity: 0.4 }, { opacity: 1 }], { duration: 800, iterations: 2 });
      const timer = setTimeout(() => stop2(), 1600);
      stop2 = () => {
        clearTimeout(timer);
        window.removeEventListener("scroll", draw, true);
        window.removeEventListener("pointerdown", stop2, true);
        pulse?.cancel();
        capture.hideHoverBox();
        stop2 = null;
      };
      window.addEventListener("scroll", draw, true);
      window.addEventListener("pointerdown", stop2, true);
    };
  }

  // src/core/nav-guard.mjs
  function stripHash(urlObj) {
    return `${urlObj.origin}${urlObj.pathname}${urlObj.search}`;
  }
  function parseUrlSafe(value, base) {
    try {
      return base ? new URL(value, base) : new URL(value);
    } catch {
      return null;
    }
  }
  function classifyLinkNavigation({
    rawHref,
    resolvedHref = null,
    currentHref = "about:srcdoc",
    parentHref = null,
    target = "",
    baseTarget = "",
    hasDownload = false
  }) {
    if (hasDownload) return { action: "allow" };
    if (typeof rawHref !== "string") return { action: "allow" };
    const trimmed = rawHref.trim();
    const effectiveTarget = String(target || baseTarget || "").trim().toLowerCase();
    if (/^(?:javascript|mailto|tel|sms):/i.test(trimmed)) {
      return { action: "allow" };
    }
    if (trimmed.startsWith("#")) {
      return { action: "hash-scroll", hash: trimmed };
    }
    if (trimmed === "" || trimmed.startsWith("?")) {
      return { action: "block-reentrant", reason: "empty-or-query-href" };
    }
    if (/^about:srcdoc(?:#([\s\S]*))?$/i.test(trimmed)) {
      const hashIdx = trimmed.indexOf("#");
      if (hashIdx !== -1) {
        return { action: "hash-scroll", hash: trimmed.slice(hashIdx) };
      }
      return { action: "block-reentrant", reason: "self-srcdoc" };
    }
    if (effectiveTarget === "_parent" || effectiveTarget === "_top") {
      return { action: "block-reentrant", reason: `escape-target:${effectiveTarget}` };
    }
    if (/^(?:blob|data):/i.test(trimmed)) {
      return { action: "allow" };
    }
    const parentUrl = parentHref ? parseUrlSafe(parentHref) : null;
    const effectiveBase = parentUrl && parentUrl.protocol !== "about:" ? parentUrl.href : currentHref && !/^about:/i.test(currentHref) ? currentHref : null;
    const resolved = (resolvedHref ? parseUrlSafe(resolvedHref) : null) || (effectiveBase ? parseUrlSafe(trimmed, effectiveBase) : null);
    if (resolved) {
      if (resolved.protocol === "about:" && resolved.pathname === "srcdoc") {
        if (resolved.hash) return { action: "hash-scroll", hash: resolved.hash };
        return { action: "block-reentrant", reason: "resolved-srcdoc" };
      }
      if (parentUrl && resolved.protocol === parentUrl.protocol && stripHash(resolved) === stripHash(parentUrl)) {
        if (resolved.hash) return { action: "hash-scroll", hash: resolved.hash };
        return { action: "block-reentrant", reason: "parent-compare-url" };
      }
      if (parentUrl && resolved.protocol === parentUrl.protocol && resolved.origin === parentUrl.origin && resolved.pathname === parentUrl.pathname && (resolved.search !== parentUrl.search || !resolved.hash)) {
        return { action: "block-reentrant", reason: "parent-compare-page" };
      }
    }
    return { action: "allow" };
  }
  function scrollToFragment(doc, win, hash) {
    const raw = String(hash || "");
    const idRaw = raw.startsWith("#") ? raw.slice(1) : raw;
    let id = idRaw;
    try {
      id = decodeURIComponent(idRaw);
    } catch {
      id = idRaw;
    }
    let targetEl = null;
    if (id) {
      targetEl = doc.getElementById(id);
      if (!targetEl) {
        try {
          targetEl = doc.querySelector(`a[name="${cssEscapeIdent(id)}"]`);
        } catch {
          targetEl = null;
        }
      }
    }
    if (targetEl && typeof targetEl.scrollIntoView === "function") {
      try {
        targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
      } catch {
        targetEl.scrollIntoView();
      }
    } else if (!id || id.toLowerCase() === "top") {
      try {
        win.scrollTo({ top: 0, behavior: "smooth" });
      } catch {
        win.scrollTo(0, 0);
      }
    }
    if (raw) {
      try {
        if (win.location && win.location.hash !== raw) {
          if (win.history && typeof win.history.replaceState === "function") {
            win.history.replaceState(win.history.state, "", raw);
          } else {
            win.location.hash = raw;
          }
        }
      } catch {
        try {
          if (win.location && win.location.hash !== raw) win.location.hash = raw;
        } catch {
        }
      }
    }
    return Boolean(targetEl || !id || id.toLowerCase() === "top");
  }
  function installCompareNavGuard({ overlayHost, onBlocked }) {
    function findAnchor2(e) {
      if (typeof e.composedPath === "function") {
        for (const node of e.composedPath()) {
          if (!node || node.nodeType !== 1) continue;
          if (overlayHost && (node === overlayHost || overlayHost.contains(node))) return null;
          const tag = node.tagName ? node.tagName.toLowerCase() : "";
          if ((tag === "a" || tag === "area") && node.hasAttribute && node.hasAttribute("href")) {
            return node;
          }
        }
      }
      const target = e.target && e.target.nodeType === 1 ? e.target : e.target ? e.target.parentElement : null;
      if (!target || overlayHost && overlayHost.contains(target)) return null;
      return target.closest ? target.closest("a[href], area[href]") : null;
    }
    function onClick(e) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const anchor = findAnchor2(e);
      if (!anchor) return;
      const baseEl = document.querySelector("base[target]");
      const baseTarget = baseEl ? baseEl.getAttribute("target") || "" : "";
      let parentHref = null;
      try {
        parentHref = window.parent && window.parent !== window ? window.parent.location.href : null;
      } catch {
        parentHref = null;
      }
      const decision = classifyLinkNavigation({
        rawHref: anchor.getAttribute("href"),
        resolvedHref: typeof anchor.href === "string" ? anchor.href : null,
        currentHref: window.location ? window.location.href : "about:srcdoc",
        parentHref,
        target: anchor.getAttribute("target") || "",
        baseTarget,
        hasDownload: anchor.hasAttribute("download")
      });
      if (decision.action === "hash-scroll") {
        e.preventDefault();
        scrollToFragment(document, window, decision.hash);
      } else if (decision.action === "block-reentrant") {
        e.preventDefault();
        if (onBlocked) onBlocked(decision.reason);
      }
    }
    document.addEventListener("click", onClick, false);
    return () => document.removeEventListener("click", onClick, false);
  }

  // src/core/move-intent.mjs
  var MOVE_RELATION_LABELS = {
    before: "\u653E\u5230\u524D\u9762",
    after: "\u653E\u5230\u540E\u9762",
    inside: "\u79FB\u5165\u5185\u90E8",
    "to-area": "\u79FB\u5230\u6B64\u533A\u57DF"
  };
  function isShadowIncludingDescendant(ancestor, node) {
    if (!ancestor || !node) return false;
    if (typeof ancestor.contains === "function" && ancestor.contains(node)) return true;
    let cur = node;
    const seen = /* @__PURE__ */ new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (cur === ancestor) return true;
      if (cur.parentNode) {
        cur = cur.parentNode;
      } else if (cur.host) {
        cur = cur.host;
      } else if (typeof cur.getRootNode === "function") {
        const root = cur.getRootNode();
        cur = root && root !== cur && root.host ? root.host : null;
      } else {
        cur = null;
      }
    }
    return false;
  }
  function isInvalidMovePair(sourceEl, destEl) {
    if (!sourceEl) {
      return { invalid: true, reason: "\u6E90\u5143\u7D20\u4E0D\u53EF\u7528\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9" };
    }
    if (!destEl) {
      return { invalid: false, reason: null };
    }
    if (sourceEl === destEl) {
      return { invalid: true, reason: "\u4E0D\u80FD\u5C06\u5143\u7D20\u79FB\u52A8\u5230\u81EA\u8EAB\uFF0C\u8BF7\u9009\u62E9\u5176\u4ED6\u843D\u70B9" };
    }
    if (isShadowIncludingDescendant(sourceEl, destEl)) {
      return { invalid: true, reason: "\u4E0D\u80FD\u5C06\u5143\u7D20\u79FB\u5165\u81EA\u8EAB\u7684\u5B50\u8282\u70B9\u5185\uFF0C\u8BF7\u9009\u62E9\u5916\u90E8\u843D\u70B9" };
    }
    return { invalid: false, reason: null };
  }
  function computeMoveDelta(sourceRect, destRect) {
    const sx = sourceRect && Number.isFinite(sourceRect.x) ? sourceRect.x + (Number(sourceRect.w) || 0) / 2 : 0;
    const sy = sourceRect && Number.isFinite(sourceRect.y) ? sourceRect.y + (Number(sourceRect.h) || 0) / 2 : 0;
    const dxCenter = destRect && Number.isFinite(destRect.x) ? destRect.x + (Number(destRect.w) || 0) / 2 : sx;
    const dyCenter = destRect && Number.isFinite(destRect.y) ? destRect.y + (Number(destRect.h) || 0) / 2 : sy;
    return {
      dx: Math.round(dxCenter - sx),
      dy: Math.round(dyCenter - sy)
    };
  }
  function buildMoveTarget({ sourceSnapshot, destSnapshot, relation }) {
    const delta = computeMoveDelta(sourceSnapshot && sourceSnapshot.rect, destSnapshot && destSnapshot.rect);
    if (destSnapshot && destSnapshot.kind === "area") {
      return {
        kind: "move",
        precision: "element-to-area",
        source: sourceSnapshot,
        destination: destSnapshot,
        relation: "to-area",
        delta
      };
    }
    const rel = ["before", "after", "inside"].includes(relation) ? relation : "before";
    return {
      kind: "move",
      precision: "element-to-element",
      source: sourceSnapshot,
      destination: destSnapshot,
      relation: rel,
      delta
    };
  }
  function shortNodeLabel(snap) {
    if (!snap) return "\u76EE\u6807";
    if (snap.kind === "area" && snap.rect) return `${snap.rect.w}\xD7${snap.rect.h}px \u533A\u57DF`;
    const text = snap.text ? ` "${snap.text.slice(0, 18)}${snap.text.length > 18 ? "\u2026" : ""}"` : "";
    return `${snap.tag || "element"}${text || (snap.selectorHint ? ` \xB7 ${snap.selectorHint}` : "")}`;
  }
  function describeMoveShort(target) {
    if (!target || target.kind !== "move") return "\u79FB\u52A8\u4F4D\u7F6E";
    const relLabel = MOVE_RELATION_LABELS[target.relation] || target.relation;
    return `${shortNodeLabel(target.source)} \u2192 ${shortNodeLabel(target.destination)}\uFF08${relLabel}\uFF09`;
  }
  function computeMoveCurveGeometry(a, b, relation) {
    if (!a || !b) return null;
    const aRight = a.right !== void 0 ? a.right : a.left + a.width;
    const aBottom = a.bottom !== void 0 ? a.bottom : a.top + a.height;
    const bRight = b.right !== void 0 ? b.right : b.left + b.width;
    const bBottom = b.bottom !== void 0 ? b.bottom : b.top + b.height;
    const horizontal = Math.abs(a.top - b.top) < Math.max(24, Math.min(a.height, b.height)) && Math.abs(a.left - b.left) > 15;
    let startX = a.left + a.width / 2;
    let startY = a.top - 3;
    let endX = b.left + b.width / 2;
    let endY = b.top - 4;
    let guideLineD = "";
    if (relation === "before" || relation === "after") {
      const isAfter = relation === "after";
      if (horizontal) {
        endX = isAfter ? bRight + 4 : b.left - 4;
        endY = b.top + b.height / 2;
        guideLineD = `M${Math.round(endX)} ${Math.round(b.top - 2)}V${Math.round(bBottom + 2)}`;
      } else {
        endY = isAfter ? bBottom + 4 : b.top - 4;
        guideLineD = `M${Math.round(b.left - 2)} ${Math.round(endY)}H${Math.round(bRight + 2)}`;
      }
    }
    let pathD;
    if (horizontal) {
      const arc = Math.max(8, Math.min(startY, endY) - Math.min(62, 30 + Math.abs(startX - endX) * 0.1));
      pathD = `M${Math.round(startX)} ${Math.round(startY)} C${Math.round(startX)} ${Math.round(arc)} ${Math.round(endX)} ${Math.round(arc)} ${Math.round(endX)} ${Math.round(endY)}`;
    } else {
      const flip = a.top < b.top;
      startY = flip ? aBottom + 3 : a.top - 3;
      if (relation === "inside" || relation === "to-area") {
        endY = flip ? b.top - 4 : bBottom + 4;
      }
      const bend = (endY - startY) / 2;
      pathD = `M${Math.round(startX)} ${Math.round(startY)} C${Math.round(startX + 36)} ${Math.round(startY + bend)} ${Math.round(endX + 36)} ${Math.round(endY - bend)} ${Math.round(endX)} ${Math.round(endY)}`;
    }
    return {
      horizontal,
      startX: Math.round(startX),
      startY: Math.round(startY),
      endX: Math.round(endX),
      endY: Math.round(endY),
      guideLineD,
      pathD
    };
  }

  // src/core/snapshot.mjs
  function snapshotElement(el, point, depthAdjusted) {
    const r = el.getBoundingClientRect();
    const fallback = isRegionFallbackElement(el);
    return {
      kind: "element",
      precision: fallback ? "region-fallback" : "element",
      tag: el.tagName.toLowerCase(),
      role: inferRole(el),
      text: extractSafeText(el, 120),
      containerLabel: findContainerLabel(el),
      sourceRef: findSourceRef(el),
      stableId: findStableId(el),
      selectorHint: buildSelectorHint(el),
      rect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height)
      },
      point: {
        x: Math.round(point ? point.x : r.left + r.width / 2),
        y: Math.round(point ? point.y : r.top + r.height / 2)
      },
      depthAdjusted: depthAdjusted || 0
    };
  }
  function describeTargetShort(target) {
    if (!target) return "\u6574\u9875";
    if (target.kind === "move") {
      return describeMoveShort(target);
    }
    if (target.kind === "element") {
      const txt = target.text ? ` "${target.text.slice(0, 24)}${target.text.length > 24 ? "\u2026" : ""}"` : "";
      return `${target.tag}${txt || (target.selectorHint ? ` \xB7 ${target.selectorHint}` : "")}`;
    }
    if (target.kind === "text") {
      const q = target.quote || "";
      return `\u300C${q.slice(0, 24)}${q.length > 24 ? "\u2026" : ""}\u300D`;
    }
    if (target.kind === "area" && target.rect) {
      return `${target.rect.w}\xD7${target.rect.h}px \u533A\u57DF`;
    }
    return "\u6574\u9875\u610F\u89C1";
  }

  // src/core/style-tweak.mjs
  var MAX_TEXT_OVERRIDE_LEN = 500;
  var ALLOWED_STYLE_PROPS = /* @__PURE__ */ new Set([
    "fontSize",
    "fontWeight",
    "color",
    "backgroundColor",
    "textAlign",
    "padding",
    "margin",
    "gap",
    "borderRadius",
    "width",
    "height",
    "display"
  ]);
  var STYLE_PROP_CSS = {
    fontSize: "font-size",
    fontWeight: "font-weight",
    color: "color",
    backgroundColor: "background-color",
    textAlign: "text-align",
    padding: "padding",
    margin: "margin",
    gap: "gap",
    borderRadius: "border-radius",
    width: "width",
    height: "height",
    display: "display"
  };
  var STYLE_PROP_LABELS = {
    fontSize: "\u5B57\u53F7",
    fontWeight: "\u5B57\u91CD",
    textAlign: "\u5BF9\u9F50",
    color: "\u6587\u5B57\u8272",
    backgroundColor: "\u80CC\u666F\u8272",
    padding: "\u5185\u8FB9\u8DDD",
    margin: "\u5916\u8FB9\u8DDD",
    gap: "\u95F4\u8DDD",
    borderRadius: "\u5706\u89D2",
    width: "\u5BBD\u5EA6",
    height: "\u9AD8\u5EA6",
    display: "\u4E34\u65F6\u9690\u85CF"
  };
  var FONT_WEIGHT_VALUES = /* @__PURE__ */ new Set(["100", "200", "300", "400", "500", "600", "700", "800", "900", "normal", "bold"]);
  var TEXT_ALIGN_VALUES = /* @__PURE__ */ new Set(["left", "center", "right", "justify", "start", "end"]);
  var STYLE_LENGTH_RE = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(px|rem|em|%)?$/i;
  var HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
  var UNSIGNED_NUM_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
  var UNSIGNED_PCT_RE = /^(\d+(?:\.\d+)?|\.\d+)%$/;
  var HUE_RE = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(deg|rad|grad|turn)?$/i;
  var NON_TEXT_EDIT_TAGS = /* @__PURE__ */ new Set([
    "INPUT",
    "TEXTAREA",
    "SELECT",
    "OPTION",
    "OPTGROUP",
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "SVG",
    "CANVAS",
    "IFRAME",
    "OBJECT",
    "EMBED",
    "VIDEO",
    "AUDIO",
    "IMG",
    "BR",
    "HR"
  ]);
  function formatCssNumber(num) {
    if (!Number.isFinite(num) || Object.is(num, -0) || num === 0) return "0";
    const str = String(num);
    if (!/[eE]/.test(str)) return str;
    const sign = num < 0 ? "-" : "";
    const absStr = str.startsWith("-") ? str.slice(1) : str;
    const [mantissa, expPart] = absStr.split(/[eE]/);
    const exp = Number(expPart);
    const [intPart, fracPart = ""] = mantissa.split(".");
    const digits = intPart + fracPart;
    const decimalPos = intPart.length + exp;
    if (decimalPos <= 0) {
      return `${sign}0.${"0".repeat(-decimalPos)}${digits}`.replace(/0+$/, "").replace(/\.$/, "") || "0";
    }
    if (decimalPos >= digits.length) {
      return `${sign}${digits}${"0".repeat(decimalPos - digits.length)}`;
    }
    return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`.replace(/0+$/, "").replace(/\.$/, "") || "0";
  }
  function parseLengthToken(token, { allowNegative = false, allowAuto = false } = {}) {
    const lowered = token.toLowerCase();
    if (allowAuto && lowered === "auto") return "auto";
    const match = STYLE_LENGTH_RE.exec(lowered);
    if (!match) return null;
    const num = Number(match[1]);
    const unit = match[2] || "";
    if (!Number.isFinite(num)) return null;
    if (!allowNegative && num < 0) return null;
    if (num !== 0 && !unit) return null;
    if (num === 0) return "0";
    return `${formatCssNumber(num)}${unit}`;
  }
  function collapseShorthand(tokens) {
    const out = tokens.slice();
    if (out.length === 4 && out[3] === out[1]) out.pop();
    if (out.length === 3 && out[2] === out[0]) out.pop();
    if (out.length === 2 && out[1] === out[0]) out.pop();
    return out.join(" ");
  }
  function splitCssColorArgs(inner) {
    if (inner.includes(",")) {
      if (inner.includes("/")) return null;
      const parts = inner.split(",").map((s) => s.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      if (parts.some((p) => !p || /\s/.test(p))) return null;
      return { channels: parts.slice(0, 3), alpha: parts.length === 4 ? parts[3] : null };
    }
    const slashParts = inner.split("/");
    if (slashParts.length > 2) return null;
    const channels = slashParts[0].trim().split(/\s+/).filter(Boolean);
    if (channels.length !== 3) return null;
    let alpha = null;
    if (slashParts.length === 2) {
      alpha = slashParts[1].trim();
      if (!alpha || /\s/.test(alpha)) return null;
    }
    return { channels, alpha };
  }
  function parseAlphaToken(token) {
    if (token === null) return 1;
    const pctMatch = UNSIGNED_PCT_RE.exec(token);
    if (pctMatch) {
      const pct = Number(pctMatch[1]);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
      return pct / 100;
    }
    if (!UNSIGNED_NUM_RE.test(token)) return null;
    const val = Number(token);
    if (!Number.isFinite(val) || val < 0 || val > 1) return null;
    return val;
  }
  function parseRgbColor(trimmed) {
    const fnMatch = /^rgba?\(\s*([\s\S]+?)\s*\)$/i.exec(trimmed);
    if (!fnMatch) return null;
    const split = splitCssColorArgs(fnMatch[1]);
    if (!split) return null;
    const { channels, alpha: alphaTok } = split;
    const allPct = channels.every((c) => UNSIGNED_PCT_RE.test(c));
    const allNum = !allPct && channels.every((c) => UNSIGNED_NUM_RE.test(c));
    if (!allPct && !allNum) return null;
    const rgb = [];
    for (const tok of channels) {
      if (allPct) {
        const pct = Number(tok.slice(0, -1));
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
        rgb.push(Math.round(pct / 100 * 255));
      } else {
        const n = Number(tok);
        if (!Number.isFinite(n) || n < 0 || n > 255) return null;
        rgb.push(Math.round(n));
      }
    }
    const alpha = parseAlphaToken(alphaTok);
    if (alpha === null) return null;
    const roundedAlpha = Math.round(alpha * 1e3) / 1e3;
    if (roundedAlpha === 0) return "transparent";
    if (roundedAlpha === 1) {
      return `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    }
    return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${roundedAlpha})`;
  }
  function parseHslColor(trimmed) {
    const fnMatch = /^hsla?\(\s*([\s\S]+?)\s*\)$/i.exec(trimmed);
    if (!fnMatch) return null;
    const split = splitCssColorArgs(fnMatch[1]);
    if (!split) return null;
    const { channels, alpha: alphaTok } = split;
    const hueMatch = HUE_RE.exec(channels[0]);
    const sMatch = UNSIGNED_PCT_RE.exec(channels[1]);
    const lMatch = UNSIGNED_PCT_RE.exec(channels[2]);
    if (!hueMatch || !sMatch || !lMatch) return null;
    const hueNum = Number(hueMatch[1]);
    const hueUnit = (hueMatch[2] || "").toLowerCase();
    const sNum = Number(sMatch[1]);
    const lNum = Number(lMatch[1]);
    if (!Number.isFinite(hueNum) || !Number.isFinite(sNum) || !Number.isFinite(lNum)) return null;
    if (sNum < 0 || sNum > 100 || lNum < 0 || lNum > 100) return null;
    const alpha = parseAlphaToken(alphaTok);
    if (alpha === null) return null;
    const roundedAlpha = Math.round(alpha * 1e3) / 1e3;
    if (roundedAlpha === 0) return "transparent";
    const hueStr = `${formatCssNumber(hueNum)}${hueUnit}`;
    const sStr = `${formatCssNumber(sNum)}%`;
    const lStr = `${formatCssNumber(lNum)}%`;
    if (roundedAlpha === 1) {
      return `hsl(${hueStr}, ${sStr}, ${lStr})`;
    }
    return `hsla(${hueStr}, ${sStr}, ${lStr}, ${roundedAlpha})`;
  }
  function normalizeColorValue(raw) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "transparent") return "transparent";
    if (HEX_COLOR_RE.test(trimmed)) {
      if (trimmed.length === 4) {
        return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
      }
      return trimmed;
    }
    if (/^rgba?\(/i.test(trimmed)) {
      return parseRgbColor(trimmed);
    }
    if (/^hsla?\(/i.test(trimmed)) {
      return parseHslColor(trimmed);
    }
    return null;
  }
  function colorToPickerHex(raw) {
    const norm = normalizeColorValue(raw);
    if (!norm || norm === "transparent") return "#ffffff";
    if (/^#[0-9a-f]{6}$/i.test(norm)) return norm;
    if (/^#[0-9a-f]{8}$/i.test(norm)) return norm.slice(0, 7);
    return "#ffffff";
  }
  function validateStyleValue(property, rawValue) {
    if (typeof rawValue !== "string" || !ALLOWED_STYLE_PROPS.has(property)) return null;
    const trimmed = rawValue.trim();
    if (!trimmed || trimmed.length > 120) return null;
    let normalized = null;
    switch (property) {
      case "fontSize":
        normalized = parseLengthToken(trimmed, { allowNegative: false, allowAuto: false });
        break;
      case "width":
      case "height":
        normalized = parseLengthToken(trimmed, { allowNegative: false, allowAuto: true });
        break;
      case "gap": {
        const parts = trimmed.split(/\s+/);
        if (parts.length < 1 || parts.length > 2) return null;
        const parsed = parts.map((p) => parseLengthToken(p, { allowNegative: false, allowAuto: false }));
        if (parsed.some((p) => p === null)) return null;
        normalized = collapseShorthand(parsed);
        break;
      }
      case "borderRadius":
      case "padding": {
        const parts = trimmed.split(/\s+/);
        if (parts.length < 1 || parts.length > 4) return null;
        const parsed = parts.map((p) => parseLengthToken(p, { allowNegative: false, allowAuto: false }));
        if (parsed.some((p) => p === null)) return null;
        normalized = collapseShorthand(parsed);
        break;
      }
      case "margin": {
        const parts = trimmed.split(/\s+/);
        if (parts.length < 1 || parts.length > 4) return null;
        const parsed = parts.map((p) => parseLengthToken(p, { allowNegative: true, allowAuto: true }));
        if (parsed.some((p) => p === null)) return null;
        normalized = collapseShorthand(parsed);
        break;
      }
      case "fontWeight": {
        const lower = trimmed.toLowerCase();
        normalized = FONT_WEIGHT_VALUES.has(lower) ? lower : null;
        break;
      }
      case "textAlign": {
        const lower = trimmed.toLowerCase();
        normalized = TEXT_ALIGN_VALUES.has(lower) ? lower : null;
        break;
      }
      case "color":
      case "backgroundColor":
        normalized = normalizeColorValue(trimmed);
        break;
      case "display":
        normalized = trimmed.toLowerCase() === "none" ? "none" : null;
        break;
      default:
        return null;
    }
    if (normalized === null || normalized.length > 120) return null;
    return normalized;
  }
  function normalizeStyleCompare(property, rawValue) {
    if (typeof rawValue !== "string") return "";
    if (property === "display") return rawValue.trim().toLowerCase();
    const validated = validateStyleValue(property, rawValue);
    if (validated !== null) return validated;
    return rawValue.trim().toLowerCase().replace(/\s+/g, " ");
  }
  function computeNetStyleTweaks(baseline, draftValues) {
    if (!baseline || !draftValues || typeof draftValues !== "object") return [];
    const tweaks = [];
    for (const prop of ALLOWED_STYLE_PROPS) {
      if (!Object.prototype.hasOwnProperty.call(draftValues, prop)) continue;
      const raw = draftValues[prop];
      if (typeof raw !== "string" || !raw.trim()) continue;
      const validated = validateStyleValue(prop, raw);
      if (validated === null) continue;
      const original = typeof baseline[prop] === "string" ? baseline[prop] : "";
      if (normalizeStyleCompare(prop, raw) === normalizeStyleCompare(prop, original)) continue;
      tweaks.push({
        property: prop,
        original,
        value: validated
      });
    }
    return tweaks;
  }
  function computeNetTextOverride(originalText, draftText) {
    if (typeof originalText !== "string" || typeof draftText !== "string") return null;
    if ([...originalText].length > MAX_TEXT_OVERRIDE_LEN || [...draftText].length > MAX_TEXT_OVERRIDE_LEN) return null;
    if (draftText === originalText) return null;
    return { original: originalText, value: draftText };
  }
  function findSingleEditableTextNode(el) {
    if (!el || el.nodeType !== 1) return null;
    const tag = (el.tagName || "").toUpperCase();
    if (NON_TEXT_EDIT_TAGS.has(tag)) return null;
    if (el.isContentEditable) return null;
    if (isRegionFallbackElement(el) || isInsideFormOrPassword(el)) return null;
    if (el.children && el.children.length > 0) return null;
    const nodes = el.childNodes ? Array.from(el.childNodes) : [];
    let textNode = null;
    for (const child of nodes) {
      if (child.nodeType === 3) {
        if (textNode !== null) return null;
        textNode = child;
      } else if (child.nodeType === 8) {
      } else {
        return null;
      }
    }
    if (!textNode) return null;
    const val = typeof textNode.nodeValue === "string" ? textNode.nodeValue : "";
    if ([...val].length > MAX_TEXT_OVERRIDE_LEN) return null;
    return textNode;
  }
  function applyTextOverrideSafe(record, nextValue) {
    if (!record || !record.node) return { ok: false, reason: "missing-node" };
    if (!record.node.isConnected) return { ok: false, reason: "disconnected" };
    const current = record.node.nodeValue;
    if (current !== record.original && current !== record.appliedValue) {
      return { ok: false, reason: "host-mutated" };
    }
    if (current !== nextValue) {
      record.node.nodeValue = nextValue;
    }
    record.appliedValue = nextValue;
    return { ok: true };
  }
  function restoreTextOverrideSafe(record) {
    if (!record || !record.node) return { ok: false, restored: false, reason: "missing-node" };
    if (!record.node.isConnected) return { ok: false, restored: false, reason: "disconnected" };
    if (record.node.nodeValue !== record.appliedValue) {
      return { ok: false, restored: false, reason: "host-mutated" };
    }
    record.node.nodeValue = record.original;
    return { ok: true, restored: true };
  }
  function roundPxString(raw) {
    if (typeof raw !== "string") return "0";
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "auto" || trimmed === "normal" || trimmed === "none") return trimmed || "0";
    return trimmed.split(/\s+/).map((tok) => {
      const m = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))px$/i.exec(tok);
      if (!m) return tok;
      const n = Math.round(Number(m[1]) * 100) / 100;
      return n === 0 ? "0" : `${n}px`;
    }).join(" ");
  }
  function collapsePxQuad(top, right, bottom, left) {
    const toks = [top, right, bottom, left].map((v) => {
      const r = roundPxString(v);
      return r === "0px" ? "0" : r;
    });
    return collapseShorthand(toks);
  }
  function readElementStyleBaseline(el) {
    if (!el || el.nodeType !== 1 || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
      return null;
    }
    const cs = window.getComputedStyle(el);
    const displayRaw = (cs.display || "block").trim().toLowerCase();
    const isFlexOrGrid = displayRaw.includes("flex") || displayRaw.includes("grid");
    const rawGap = (cs.gap || "normal").trim().toLowerCase();
    const gapVal = rawGap === "normal" ? "0" : roundPxString(rawGap);
    const paddingVal = collapsePxQuad(cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft);
    const marginVal = collapsePxQuad(cs.marginTop, cs.marginRight, cs.marginBottom, cs.marginLeft);
    const radiusVal = collapsePxQuad(
      cs.borderTopLeftRadius,
      cs.borderTopRightRadius,
      cs.borderBottomRightRadius,
      cs.borderBottomLeftRadius
    );
    const textAlignRaw = (cs.textAlign || "start").trim().toLowerCase();
    const textAlign = TEXT_ALIGN_VALUES.has(textAlignRaw) ? textAlignRaw : "start";
    const fontWeightRaw = (cs.fontWeight || "400").trim().toLowerCase();
    const fontWeight = FONT_WEIGHT_VALUES.has(fontWeightRaw) ? fontWeightRaw : "400";
    const textNode = findSingleEditableTextNode(el);
    return {
      styles: {
        fontSize: roundPxString(cs.fontSize || "14px"),
        fontWeight,
        textAlign,
        color: normalizeColorValue(cs.color || "#000000") || "#000000",
        backgroundColor: normalizeColorValue(cs.backgroundColor || "transparent") || "transparent",
        padding: paddingVal,
        margin: marginVal,
        gap: gapVal,
        borderRadius: radiusVal,
        width: roundPxString(cs.width || "auto"),
        height: roundPxString(cs.height || "auto"),
        display: displayRaw
      },
      gapDisabled: !isFlexOrGrid,
      textEditable: Boolean(textNode),
      textNode,
      originalText: textNode ? textNode.nodeValue : null
    };
  }
  function captureGhostRect(el) {
    if (!el || el.nodeType !== 1 || typeof el.getBoundingClientRect !== "function") return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) return null;
    let isFixed = false;
    try {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const pos = window.getComputedStyle(cur).position;
        if (pos === "fixed" || pos === "sticky") {
          isFixed = true;
          break;
        }
        cur = cur.parentElement;
      }
    } catch {
    }
    return {
      x: r.left + window.scrollX,
      y: r.top + window.scrollY,
      w: Math.max(24, Math.round(r.width)),
      h: Math.max(20, Math.round(r.height)),
      viewportTop: r.top,
      viewportLeft: r.left,
      isFixed
    };
  }
  function escapeAttrValue(str) {
    return String(str).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }
  function resolveReplayTargetElement(ann, currentPagePath, doc = typeof document !== "undefined" ? document : null, overlayHost = null) {
    if (!ann || !doc || typeof doc.querySelectorAll !== "function") return null;
    if (ann.pagePath !== currentPagePath) return null;
    const target = ann.target;
    if (!target || target.kind !== "element" || target.precision !== "element") return null;
    const isOwnedCandidate = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (overlayHost && (el === overlayHost || overlayHost.contains(el))) return false;
      if (target.tag && el.tagName.toLowerCase() !== target.tag.toLowerCase()) return false;
      return true;
    };
    let cachedHintMatches = null;
    const getHintMatches = () => {
      if (cachedHintMatches !== null) return cachedHintMatches;
      if (!target.selectorHint) {
        cachedHintMatches = [];
        return cachedHintMatches;
      }
      try {
        cachedHintMatches = Array.from(doc.querySelectorAll(target.selectorHint)).filter(isOwnedCandidate);
      } catch {
        cachedHintMatches = [];
      }
      return cachedHintMatches;
    };
    const hintHasCombinator = typeof target.selectorHint === "string" && target.selectorHint.includes(">");
    const matchesTargetText = (el) => {
      if (!target.text) return true;
      const liveText = extractSafeText(el, 120);
      if (liveText === target.text) return true;
      if (ann.textOverride && typeof ann.textOverride.value === "string") {
        const appliedText = ann.textOverride.value.replace(/\s+/g, " ").trim().slice(0, 120);
        if (liveText === appliedText) return true;
      }
      return false;
    };
    const isConsistentWithHint = (el, { isDirectTerminatingAttr = false } = {}) => {
      if (!target.selectorHint) return true;
      if (isDirectTerminatingAttr && hintHasCombinator) return false;
      if (typeof el.matches === "function") {
        try {
          if (!el.matches(target.selectorHint)) return false;
        } catch {
        }
      }
      const hintMatches = getHintMatches();
      if (hintMatches.length > 0) {
        return hintMatches.includes(el);
      }
      if (hintHasCombinator && typeof el.getAttribute === "function" && "parentElement" in el) {
        return buildSelectorHint(el) === target.selectorHint;
      }
      return true;
    };
    if (target.stableId) {
      const escaped = escapeAttrValue(target.stableId);
      const selectors = [
        { sel: `[data-testid="${escaped}"]`, terminating: true },
        { sel: `[data-test-id="${escaped}"]`, terminating: false },
        { sel: `[data-anchor="${escaped}"]`, terminating: true },
        { sel: `[data-wf-id="${escaped}"]`, terminating: false },
        { sel: `[id="${escaped}"]`, terminating: true }
      ];
      for (const { sel, terminating } of selectors) {
        try {
          const matches = Array.from(doc.querySelectorAll(sel)).filter((el) => isOwnedCandidate(el) && isConsistentWithHint(el, { isDirectTerminatingAttr: terminating }));
          if (matches.length === 1) return matches[0];
        } catch {
        }
      }
    }
    if (target.sourceRef) {
      try {
        const sel = `[data-source-ref="${escapeAttrValue(target.sourceRef)}"]`;
        const matches = Array.from(doc.querySelectorAll(sel)).filter((el) => isOwnedCandidate(el) && isConsistentWithHint(el, { isDirectTerminatingAttr: false }) && matchesTargetText(el));
        if (matches.length === 1) return matches[0];
      } catch {
      }
    }
    if (target.selectorHint) {
      const matches = getHintMatches();
      if (matches.length === 1) {
        const el = matches[0];
        if (!matchesTargetText(el)) return null;
        return el;
      }
    }
    return null;
  }
  function buildPreviewCssForEntries(entries) {
    const rules = [];
    for (const entry of entries) {
      if (!entry || !entry.token || !Array.isArray(entry.tweaks) || entry.tweaks.length === 0) continue;
      const decls = [];
      for (const tweak of entry.tweaks) {
        const cssProp = STYLE_PROP_CSS[tweak.property];
        if (!cssProp) continue;
        const validated = validateStyleValue(tweak.property, tweak.value);
        if (validated === null) continue;
        decls.push(`${cssProp}: ${validated} !important;`);
      }
      if (decls.length > 0) {
        rules.push(`[data-wf-tweak-id="${entry.token}"] { ${decls.join(" ")} }`);
      }
    }
    return rules.join("\n");
  }
  function createStylePreviewManager({ overlayHost, onHiddenChange, onCompareOriginalChange } = {}) {
    const rootChannels = /* @__PURE__ */ new Map();
    const savedEntries = /* @__PURE__ */ new Map();
    let draftEntry = null;
    const elToToken = /* @__PURE__ */ new WeakMap();
    let tokenSeq = 0;
    let compareOriginal = false;
    function ensureRootChannel(root) {
      if (!root) return { supported: false, mode: "blocked", sheet: null, styleEl: null };
      if (rootChannels.has(root)) return rootChannels.get(root);
      try {
        if (typeof CSSStyleSheet === "function" && "adoptedStyleSheets" in root) {
          const sheet = new CSSStyleSheet();
          if (typeof sheet.replaceSync === "function") {
            sheet.replaceSync("");
            root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
            const ch = { supported: true, mode: "adopted", sheet, styleEl: null };
            rootChannels.set(root, ch);
            return ch;
          }
        }
      } catch {
      }
      try {
        const ownerDoc = root.nodeType === 9 ? root : root.ownerDocument || document;
        const styleEl = ownerDoc.createElement("style");
        styleEl.setAttribute("data-wf-preview-style", "1");
        styleEl.textContent = "/* wf-preview */";
        const parent = root.nodeType === 9 ? root.head || root.documentElement : root;
        if (parent) {
          parent.appendChild(styleEl);
          if (styleEl.sheet) {
            styleEl.textContent = "";
            const ch = { supported: true, mode: "style-tag", sheet: null, styleEl };
            rootChannels.set(root, ch);
            return ch;
          }
          styleEl.remove();
        }
      } catch {
      }
      const blocked = { supported: false, mode: "blocked", sheet: null, styleEl: null };
      rootChannels.set(root, blocked);
      return blocked;
    }
    function assignToken(el) {
      let tok = elToToken.get(el);
      if (!tok) {
        tokenSeq += 1;
        tok = `wft-${tokenSeq}`;
        elToToken.set(el, tok);
      }
      if (el.getAttribute("data-wf-tweak-id") !== tok) {
        el.setAttribute("data-wf-tweak-id", tok);
      }
      return tok;
    }
    function maybeCleanupTokenAttr(el) {
      if (!el || el.nodeType !== 1) return;
      if (draftEntry && draftEntry.el === el) return;
      for (const entry of savedEntries.values()) {
        if (entry.el === el) return;
      }
      try {
        el.removeAttribute("data-wf-tweak-id");
      } catch {
      }
    }
    function getActiveEntries() {
      const active = [];
      for (const entry of savedEntries.values()) {
        if (draftEntry && draftEntry.editId && draftEntry.editId === entry.id) continue;
        if (draftEntry && draftEntry.el && entry.el === draftEntry.el) continue;
        active.push(entry);
      }
      if (draftEntry) active.push(draftEntry);
      return active;
    }
    function repaintStylesheets() {
      const byRoot = /* @__PURE__ */ new Map();
      for (const root of rootChannels.keys()) {
        byRoot.set(root, []);
      }
      if (!compareOriginal) {
        for (const entry of getActiveEntries()) {
          if (!entry.el || !entry.el.isConnected) continue;
          if (!entry.tweaks || entry.tweaks.length === 0) continue;
          const root = entry.el.getRootNode();
          const ch = ensureRootChannel(root);
          if (!ch.supported) continue;
          assignToken(entry.el);
          if (!byRoot.has(root)) byRoot.set(root, []);
          byRoot.get(root).push(entry);
        }
      }
      for (const [root, entries] of byRoot.entries()) {
        const ch = rootChannels.get(root);
        if (!ch || !ch.supported) continue;
        const cssText = compareOriginal ? "" : buildPreviewCssForEntries(entries);
        try {
          if (ch.mode === "adopted" && ch.sheet) {
            ch.sheet.replaceSync(cssText);
          } else if (ch.mode === "style-tag" && ch.styleEl) {
            ch.styleEl.textContent = cssText;
          }
        } catch {
        }
      }
    }
    function syncTextOverrides() {
      const active = getActiveEntries();
      if (draftEntry) {
        for (const entry of savedEntries.values()) {
          if ((draftEntry.editId === entry.id || entry.el === draftEntry.el) && entry.textRecord) {
            if (!draftEntry.textRecord || draftEntry.textRecord.node !== entry.textRecord.node) {
              restoreTextOverrideSafe(entry.textRecord);
            }
          }
        }
      }
      for (const entry of active) {
        if (!entry.textRecord) continue;
        if (compareOriginal) {
          restoreTextOverrideSafe(entry.textRecord);
        } else {
          applyTextOverrideSafe(entry.textRecord, entry.textRecord.targetValue);
        }
      }
    }
    function repaintAll() {
      repaintStylesheets();
      syncTextOverrides();
      if (onHiddenChange) onHiddenChange();
    }
    function canPreviewStylesForElement(el) {
      if (!el || el.nodeType !== 1) return { ok: false, reason: "\u5F53\u524D\u76EE\u6807\u4E0D\u652F\u6301\u6837\u5F0F\u5FAE\u8C03" };
      if (overlayHost && (el === overlayHost || overlayHost.contains(el))) {
        return { ok: false, reason: "\u4E0D\u53EF\u5BF9\u6D6E\u5C42\u81EA\u8EAB\u5143\u7D20\u8C03\u6837\u5F0F" };
      }
      if (isRegionFallbackElement(el)) {
        return { ok: false, reason: "\u8DE8\u6E90\u6846\u67B6\u3001\u753B\u5E03\u6216\u5C01\u95ED\u7EC4\u4EF6\u4E0D\u652F\u6301\u76F4\u63A5\u8C03\u6837\u5F0F/\u6539\u5B57" };
      }
      const ch = ensureRootChannel(el.getRootNode());
      if (!ch.supported) {
        return { ok: false, reason: "\u9875\u9762\u5B89\u5168\u7B56\u7565\u9650\u5236\u6837\u5F0F\u9884\u89C8\u6CE8\u5165\uFF0C\u5DF2\u81EA\u52A8\u7981\u7528\u6837\u5F0F\u5FAE\u8C03" };
      }
      return { ok: true, mode: ch.mode };
    }
    function getOwnerAnnotationId(el) {
      if (!el) return null;
      for (const entry of savedEntries.values()) {
        if (entry.el === el && (entry.tweaks && entry.tweaks.length > 0 || entry.textRecord)) {
          return entry.id;
        }
      }
      return null;
    }
    function makeTextRecord(textNode, textOverride, existingRecord) {
      if (!textOverride) return null;
      const node = textNode || existingRecord && existingRecord.node || null;
      if (!node) return null;
      return {
        node,
        original: textOverride.original,
        appliedValue: existingRecord ? existingRecord.appliedValue : textOverride.original,
        targetValue: textOverride.value
      };
    }
    function setDraftPreview({ editId = null, el, styleTweaks = [], textOverride = null, textNode = null, ghostRect = null, label = "" }) {
      const prevDraft = draftEntry;
      if (prevDraft && prevDraft.el !== el) {
        if (prevDraft.textRecord) restoreTextOverrideSafe(prevDraft.textRecord);
        const oldEl = prevDraft.el;
        draftEntry = null;
        maybeCleanupTokenAttr(oldEl);
      }
      if (!el || (styleTweaks || []).length === 0 && !textOverride) {
        if (prevDraft && prevDraft.textRecord) {
          restoreTextOverrideSafe(prevDraft.textRecord);
        }
        const oldEl = prevDraft ? prevDraft.el : null;
        draftEntry = null;
        if (oldEl) maybeCleanupTokenAttr(oldEl);
        if (editId && el) {
          const saved = savedEntries.get(editId);
          if (saved && saved.textRecord) restoreTextOverrideSafe(saved.textRecord);
          draftEntry = {
            id: editId,
            editId,
            el,
            token: assignToken(el),
            tweaks: [],
            textRecord: null,
            ghostRect: null,
            label
          };
        }
        repaintAll();
        return;
      }
      const existingTextRec = prevDraft && prevDraft.el === el && prevDraft.textRecord || editId && savedEntries.get(editId) && savedEntries.get(editId).textRecord || null;
      const nextTextRec = makeTextRecord(textNode, textOverride, existingTextRec);
      if (!nextTextRec && existingTextRec) {
        restoreTextOverrideSafe(existingTextRec);
      }
      const isHidden = (styleTweaks || []).some((t) => t.property === "display" && t.value === "none");
      const resolvedGhost = isHidden ? ghostRect || prevDraft && prevDraft.el === el && prevDraft.ghostRect || editId && savedEntries.get(editId) && savedEntries.get(editId).ghostRect || captureGhostRect(el) : null;
      draftEntry = {
        id: editId || "__draft__",
        editId,
        el,
        token: assignToken(el),
        tweaks: (styleTweaks || []).slice(),
        textRecord: nextTextRec,
        ghostRect: resolvedGhost,
        label
      };
      const wasCompareOriginal = compareOriginal;
      compareOriginal = false;
      if (wasCompareOriginal && onCompareOriginalChange) {
        onCompareOriginalChange(false);
      }
      repaintAll();
    }
    function clearDraftPreview() {
      if (!draftEntry) return;
      const oldDraft = draftEntry;
      draftEntry = null;
      if (oldDraft.textRecord) {
        restoreTextOverrideSafe(oldDraft.textRecord);
      }
      maybeCleanupTokenAttr(oldDraft.el);
      repaintAll();
    }
    function commitSavedPreview({ id, el, styleTweaks = [], textOverride = null, textNode = null, ghostRect = null, label = "" }) {
      const prevSaved = savedEntries.get(id);
      const prevDraft = draftEntry && (draftEntry.editId === id || draftEntry.el === el) ? draftEntry : null;
      if (prevDraft) draftEntry = null;
      if (!el || (styleTweaks || []).length === 0 && !textOverride) {
        if (prevDraft && prevDraft.textRecord) restoreTextOverrideSafe(prevDraft.textRecord);
        if (prevSaved && prevSaved.textRecord) restoreTextOverrideSafe(prevSaved.textRecord);
        savedEntries.delete(id);
        if (prevSaved) maybeCleanupTokenAttr(prevSaved.el);
        if (el) maybeCleanupTokenAttr(el);
        repaintAll();
        return;
      }
      const existingTextRec = prevDraft && prevDraft.textRecord || prevSaved && prevSaved.textRecord || null;
      const nextTextRec = makeTextRecord(textNode, textOverride, existingTextRec);
      if (!nextTextRec && existingTextRec) {
        restoreTextOverrideSafe(existingTextRec);
      }
      const isHidden = (styleTweaks || []).some((t) => t.property === "display" && t.value === "none");
      const resolvedGhost = isHidden ? ghostRect || prevDraft && prevDraft.ghostRect || prevSaved && prevSaved.ghostRect || captureGhostRect(el) : null;
      savedEntries.set(id, {
        id,
        el,
        token: assignToken(el),
        tweaks: (styleTweaks || []).slice(),
        textRecord: nextTextRec,
        ghostRect: resolvedGhost,
        label
      });
      repaintAll();
    }
    function removeSavedPreview(id) {
      const prev = savedEntries.get(id);
      if (!prev) return;
      savedEntries.delete(id);
      if (prev.textRecord) {
        restoreTextOverrideSafe(prev.textRecord);
      }
      maybeCleanupTokenAttr(prev.el);
      repaintAll();
    }
    function removeAllSavedPreviews() {
      const ids = Array.from(savedEntries.keys());
      for (const id of ids) {
        const prev = savedEntries.get(id);
        savedEntries.delete(id);
        if (prev && prev.textRecord) restoreTextOverrideSafe(prev.textRecord);
        if (prev) maybeCleanupTokenAttr(prev.el);
      }
      if (draftEntry) {
        if (draftEntry.textRecord) restoreTextOverrideSafe(draftEntry.textRecord);
        const oldEl = draftEntry.el;
        draftEntry = null;
        maybeCleanupTokenAttr(oldEl);
      }
      repaintAll();
    }
    function syncSavedAnnotations(annotations, resolveElFn) {
      const activeIds = /* @__PURE__ */ new Set();
      for (const ann of annotations || []) {
        const hasStyle = Array.isArray(ann.styleTweaks) && ann.styleTweaks.length > 0;
        const hasText = Boolean(ann.textOverride);
        if (!hasStyle && !hasText) continue;
        activeIds.add(ann.id);
        const existing = savedEntries.get(ann.id);
        const el = existing && existing.el && existing.el.isConnected ? existing.el : resolveElFn ? resolveElFn(ann) : null;
        if (!el) continue;
        const textNode = hasText ? existing && existing.textRecord && existing.textRecord.node || findSingleEditableTextNode(el) : null;
        const nextTextRec = makeTextRecord(textNode, ann.textOverride, existing && existing.textRecord);
        if (!nextTextRec && existing && existing.textRecord) {
          restoreTextOverrideSafe(existing.textRecord);
        }
        const isHidden = hasStyle && ann.styleTweaks.some((t) => t.property === "display" && t.value === "none");
        const resolvedGhost = isHidden ? existing && existing.ghostRect || captureGhostRect(el) : null;
        savedEntries.set(ann.id, {
          id: ann.id,
          el,
          token: assignToken(el),
          tweaks: hasStyle ? ann.styleTweaks.slice() : [],
          textRecord: nextTextRec,
          ghostRect: resolvedGhost,
          label: ann.target && ann.target.text || ann.target && ann.target.tag || ""
        });
      }
      for (const id of Array.from(savedEntries.keys())) {
        if (!activeIds.has(id)) {
          const prev = savedEntries.get(id);
          savedEntries.delete(id);
          if (prev && prev.textRecord) restoreTextOverrideSafe(prev.textRecord);
          if (prev) maybeCleanupTokenAttr(prev.el);
        }
      }
      repaintAll();
    }
    function setCompareOriginal(enabled) {
      const next = Boolean(enabled);
      if (next === compareOriginal) return;
      compareOriginal = next;
      repaintAll();
    }
    function isCompareOriginal() {
      return compareOriginal;
    }
    function hasAnyActivePreview() {
      if (draftEntry && (draftEntry.tweaks && draftEntry.tweaks.length > 0 || draftEntry.textRecord)) return true;
      for (const entry of savedEntries.values()) {
        if (entry.tweaks && entry.tweaks.length > 0 || entry.textRecord) return true;
      }
      return false;
    }
    function getHiddenPlaceholders() {
      if (compareOriginal) return [];
      const list = [];
      for (const entry of getActiveEntries()) {
        const isHidden = Array.isArray(entry.tweaks) && entry.tweaks.some((t) => t.property === "display" && t.value === "none");
        if (!isHidden || !entry.ghostRect) continue;
        if (!entry.el || !entry.el.isConnected) continue;
        const g = entry.ghostRect;
        const x = g.isFixed ? g.viewportLeft : g.x - window.scrollX;
        const y = g.isFixed ? g.viewportTop : g.y - window.scrollY;
        list.push({
          id: entry.id,
          isDraft: entry === draftEntry,
          label: entry.label || entry.el.tagName.toLowerCase(),
          rect: { x, y, w: g.w, h: g.h }
        });
      }
      return list;
    }
    function getSavedEntry(id) {
      return savedEntries.get(id) || null;
    }
    function remapSavedId(fromId, toId) {
      if (!fromId || !toId || fromId === toId) return;
      const prev = savedEntries.get(fromId);
      if (!prev) return;
      savedEntries.delete(fromId);
      savedEntries.set(toId, { ...prev, id: toId });
    }
    return {
      canPreviewStylesForElement,
      getOwnerAnnotationId,
      setDraftPreview,
      clearDraftPreview,
      commitSavedPreview,
      removeSavedPreview,
      removeAllSavedPreviews,
      syncSavedAnnotations,
      setCompareOriginal,
      isCompareOriginal,
      hasAnyActivePreview,
      getHiddenPlaceholders,
      getSavedEntry,
      remapSavedId
    };
  }

  // src/core/utils.mjs
  function generateUuid() {
    try {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
      }
      if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
        const b = new Uint8Array(16);
        crypto.getRandomValues(b);
        b[6] = b[6] & 15 | 64;
        b[8] = b[8] & 63 | 128;
        const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      }
    } catch {
    }
    return `wf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
  function sanitizePagePath(locLike) {
    let pathname = "/";
    let hash = "";
    try {
      if (typeof locLike === "string") {
        const base = typeof window !== "undefined" && window.location ? window.location.href : "http://127.0.0.1/";
        const u = new URL(locLike, base);
        pathname = u.pathname || "/";
        hash = u.hash || "";
      } else if (locLike && typeof locLike === "object") {
        pathname = typeof locLike.pathname === "string" && locLike.pathname ? locLike.pathname : "/";
        hash = typeof locLike.hash === "string" ? locLike.hash : "";
      } else if (typeof window !== "undefined" && window.location) {
        pathname = window.location.pathname || "/";
        hash = window.location.hash || "";
      }
    } catch {
      return "/";
    }
    const servedMatch = SERVED_LAUNCH_PATH_RE.exec(pathname);
    if (servedMatch) {
      pathname = servedMatch[1] ? `/${servedMatch[1]}` : "/";
    }
    if (!hash || hash === "#") return pathname;
    const decodedHash = hash.replace(/%([0-9a-f]{2})/gi, (_, byte) => String.fromCharCode(Number.parseInt(byte, 16)));
    if (SENSITIVE_HASH_RE.test(decodedHash)) {
      return pathname;
    }
    const withoutHashQuery = hash.split("?")[0];
    if (!withoutHashQuery || withoutHashQuery === "#") return pathname;
    return `${pathname}${withoutHashQuery}`;
  }
  function parsePairCode(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed.startsWith(LOOPBACK_PREFIX)) {
      return { ok: false, error: "\u914D\u5BF9\u7801\u987B\u4EE5 http://127.0.0.1:<\u7AEF\u53E3>#<\u4EE4\u724C> \u5F00\u5934" };
    }
    const hashIdx = trimmed.indexOf("#");
    if (hashIdx <= LOOPBACK_PREFIX.length) {
      return { ok: false, error: "\u914D\u5BF9\u7801\u7F3A\u5C11 #\u4EE4\u724C \u7247\u6BB5" };
    }
    const endpoint = trimmed.slice(0, hashIdx);
    const token = trimmed.slice(hashIdx + 1);
    const portStr = endpoint.slice(LOOPBACK_PREFIX.length);
    if (!/^\d{1,5}$/.test(portStr)) {
      return { ok: false, error: "\u914D\u5BF9\u7801\u7AEF\u53E3\u65E0\u6548" };
    }
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: "\u914D\u5BF9\u7801\u7AEF\u53E3\u8D85\u51FA\u6709\u6548\u8303\u56F4 (1-65535)" };
    }
    if (!/^[0-9a-fA-F]{16,128}$/.test(token)) {
      return { ok: false, error: "\u914D\u5BF9\u4EE4\u724C\u683C\u5F0F\u65E0\u6548" };
    }
    return {
      ok: true,
      endpoint: `${LOOPBACK_PREFIX}${port}`,
      port,
      token,
      pairCode: `${LOOPBACK_PREFIX}${port}#${token}`
    };
  }
  function detectMagicMime(bytes) {
    if (!bytes || bytes.length < 3) return null;
    if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71 && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) {
      return "image/png";
    }
    if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
      return "image/jpeg";
    }
    if (bytes.length >= 6 && bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 56 && (bytes[4] === 55 || bytes[4] === 57) && bytes[5] === 97) {
      return "image/gif";
    }
    if (bytes.length >= 12 && bytes[0] === 82 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 70 && bytes[8] === 87 && bytes[9] === 69 && bytes[10] === 66 && bytes[11] === 80) {
      return "image/webp";
    }
    return null;
  }
  function uint8ToBase64(bytes) {
    const chunkSize = 32768;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      parts.push(String.fromCharCode.apply(null, slice));
    }
    return btoa(parts.join(""));
  }
  function sanitizeFilename(name, mime) {
    const base = String(name || "").split(/[\\/]/).pop() || "";
    const cleaned = base.replace(/[\x00-\x1f<>:"|?*]/g, "").trim();
    if (cleaned) return cleaned.slice(0, 120);
    const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }[mime] || "png";
    return `clipboard-${Date.now()}.${ext}`;
  }
  function formatBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return "0 B";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }
  function formatRemaining(expiresAt) {
    if (!expiresAt) return "--:--";
    const diffSec = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1e3));
    if (!Number.isFinite(diffSec)) return "--:--";
    const h2 = Math.floor(diffSec / 3600);
    const m = Math.floor(diffSec % 3600 / 60);
    const s = diffSec % 60;
    if (h2 > 0) return `${h2}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  function kindLabel(kind) {
    return { element: "\u5143\u7D20\u70B9\u9009", text: "\u5212\u8BCD\u6279\u6CE8", area: "\u6846\u9009\u533A\u57DF", page: "\u6574\u9875\u610F\u89C1", move: "\u79FB\u52A8\u4F4D\u7F6E" }[kind] || kind;
  }
  function utf8ByteLength(str) {
    try {
      return new TextEncoder().encode(str).byteLength;
    } catch {
      return str.length * 2;
    }
  }
  function decodedBase64Bytes(b64) {
    if (typeof b64 !== "string" || b64.length === 0) return 0;
    const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor(b64.length * 3 / 4) - padding);
  }
  function takeFirstCodePoints(str, max) {
    const chars = Array.from(String(str || ""));
    return chars.length > max ? chars.slice(0, max).join("") : chars.join("");
  }
  function takeLastCodePoints(str, max) {
    const chars = Array.from(String(str || ""));
    return chars.length > max ? chars.slice(chars.length - max).join("") : chars.join("");
  }
  function escapeMarkdownText(value) {
    return String(value == null ? "" : value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/&/g, "&amp;").replace(/\x3c/g, "&lt;").replace(/\x3e/g, "&gt;").replace(/[\\^_~|*#`[\]()!.$+:=-]/g, "\\$&");
  }
  function escapeMarkdownCaption(value) {
    return escapeMarkdownText(value).replace(/\r\n?|\n/g, " ");
  }
  function escapeMarkdownQuote(value) {
    return escapeMarkdownText(value).split(/\r\n?|\n/).map((line) => `> ${line}`).join("\n");
  }
  function escapeMarkdownFilename(value) {
    return String(value == null ? "" : value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/\r\n?|\n/g, " ").replace(/&/g, "&amp;").replace(/\x3c/g, "&lt;").replace(/\x3e/g, "&gt;").replace(/[\\^_~|*#`[\]()!$+:=]/g, "\\$&");
  }
  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  function isShortCandidateId(id) {
    return /^[A-Za-z0-9]$/.test(String(id || ""));
  }
  function formatCandidateShort(candOrId, candidates) {
    const c = typeof candOrId === "string" ? Array.isArray(candidates) ? candidates.find((item) => item.id === candOrId) || null : null : candOrId;
    const id = c ? c.id : String(candOrId || "");
    if (!id) return "";
    if (isShortCandidateId(id)) return `\u65B9\u6848 ${id.toUpperCase()}`;
    return id;
  }
  function formatCandidateDisplay(candOrId, candidates) {
    const c = typeof candOrId === "string" ? Array.isArray(candidates) ? candidates.find((item) => item.id === candOrId) || null : null : candOrId;
    if (!c) return formatCandidateShort(candOrId, candidates);
    const short = formatCandidateShort(c, candidates);
    const label = String(c.label || "").trim();
    if (!label || label === c.id || label === short) return short;
    const idEsc = escapeRegExp(c.id);
    if (isShortCandidateId(c.id)) {
      if (new RegExp(`^\u65B9\u6848\\s*${idEsc}(?:$|\\s|[:\uFF1A\xB7\\-\u2014]|[\\u4e00-\\u9fff])`, "i").test(label)) {
        return label;
      }
      const stripped = new RegExp(`^${idEsc}\\s*[:\uFF1A\xB7\u2014]\\s*(.+)$`, "i").exec(label);
      if (stripped) {
        return `${short} \xB7 ${stripped[1]}`;
      }
    } else if (new RegExp(`^${idEsc}(?:$|\\s|[:\uFF1A\xB7\\-\u2014])`, "i").test(label)) {
      return label;
    }
    return `${short} \xB7 ${label}`;
  }

  // src/ui/composer.mjs
  async function processImageFile(file) {
    if (!file) return { ok: false, error: "\u672A\u9009\u62E9\u6587\u4EF6" };
    if (file.size > MAX_IMAGE_BYTES) {
      return { ok: false, error: `\u56FE\u7247\u300C${file.name || "\u672A\u547D\u540D"}\u300D\u8D85\u8FC7\u5355\u56FE 10 MiB \u4E0A\u9650` };
    }
    let buf;
    try {
      buf = await file.arrayBuffer();
    } catch {
      return { ok: false, error: "\u8BFB\u53D6\u56FE\u7247\u6587\u4EF6\u5931\u8D25" };
    }
    const bytes = new Uint8Array(buf);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
      return { ok: false, error: "\u56FE\u7247\u4F53\u79EF\u4E3A\u7A7A\u6216\u8D85\u8FC7 10 MiB \u4E0A\u9650" };
    }
    const detectedMime = detectMagicMime(bytes);
    if (!detectedMime || !ALLOWED_MIMES.has(detectedMime)) {
      return { ok: false, error: "\u4EC5\u652F\u6301 PNG\u3001JPEG\u3001WebP \u6216 GIF \u56FE\u7247\uFF08\u6587\u4EF6\u5934\u9B54\u6570\u6821\u9A8C\u672A\u901A\u8FC7\uFF09" };
    }
    if (file.type && ALLOWED_MIMES.has(file.type) && file.type !== detectedMime) {
      return { ok: false, error: `\u56FE\u7247\u58F0\u660E\u7C7B\u578B (${file.type}) \u4E0E\u6587\u4EF6\u5934 (${detectedMime}) \u4E0D\u4E00\u81F4\uFF0C\u5DF2\u62D2\u7EDD` };
    }
    if (file.type && !ALLOWED_MIMES.has(file.type)) {
      return { ok: false, error: `\u4E0D\u652F\u6301\u7684\u56FE\u7247\u7C7B\u578B (${file.type})\uFF0C\u4EC5\u9650 PNG/JPEG/WebP/GIF` };
    }
    return {
      ok: true,
      attachment: {
        clientId: generateUuid(),
        filename: sanitizeFilename(file.name, detectedMime),
        mime: detectedMime,
        bytes: bytes.byteLength,
        dataBase64: uint8ToBase64(bytes)
      }
    };
  }
  function createThumbFallbackNode(att, heightPx) {
    const byteLen = att.bytes || decodedBase64Bytes(att.dataBase64);
    return h("div", {
      className: "wf-thumb-fallback",
      style: heightPx && heightPx !== 52 ? { height: `${heightPx}px` } : {},
      title: `${att.filename}\uFF08\u9875\u9762\u7B56\u7565\u9650\u5236\u9884\u89C8\uFF0C\u539F\u56FE\u5DF2\u4FDD\u7559\u7528\u4E8E\u63D0\u4EA4\uFF09`
    }, [
      svgIcon("image", heightPx && heightPx < 48 ? 13 : 15),
      h("span", { className: "wf-thumb-size tabular" }, formatBytes(byteLen))
    ]);
  }
  function createAttachmentThumbNode(att, heightPx) {
    const hPx = heightPx || 52;
    if (att.missing) {
      return h("div", {
        className: "wf-thumb-missing",
        style: hPx !== 52 ? { height: `${hPx}px` } : {}
      }, hPx < 48 ? "\u9700\u91CD\u8D34\u6216\u79FB\u9664" : "\u5237\u65B0\u540E\u7F3A\u5931\uFF0C\u8BF7\u91CD\u8D34\u6216\u79FB\u9664");
    }
    if (att.previewBlocked) {
      return createThumbFallbackNode(att, hPx);
    }
    const img = h("img", {
      className: "wf-thumb-img",
      style: hPx !== 52 ? { height: `${hPx}px` } : {},
      alt: att.filename
    });
    img.addEventListener("error", () => {
      att.previewBlocked = true;
      const fallback = createThumbFallbackNode(att, hPx);
      if (img.parentNode) img.parentNode.replaceChild(fallback, img);
    }, { once: true });
    img.src = `data:${att.mime};base64,${att.dataBase64}`;
    return img;
  }
  function findPopupRect(targetEl) {
    if (!targetEl || targetEl.nodeType !== 1 || typeof targetEl.closest !== "function") return null;
    let popup = null;
    try {
      popup = targetEl.closest('[popover]:popover-open, dialog[open], [role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"]');
    } catch {
      popup = targetEl.closest('dialog[open], [role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"]');
    }
    if (!popup) return null;
    const r = popup.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? r : null;
  }
  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }
  function computeAvoidancePosition(popRect, targetRect, popupRect, anchorPoint) {
    const w = popRect.width;
    const hVal = popRect.height;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const bottomLimit = Math.max(margin + hVal, vh - 74);
    const primary = popupRect || targetRect;
    if (!primary) {
      const pt = anchorPoint || { x: vw / 2, y: Math.min(220, vh * 0.3) };
      const left = clamp(pt.x - w / 2, margin, Math.max(margin, vw - w - margin));
      const top = clamp(pt.y + 8, margin, Math.max(margin, bottomLimit - hVal));
      return { left: Math.round(left), top: Math.round(top) };
    }
    const slots = [
      [primary.left - w - 16, primary.top],
      [primary.right + 16, primary.top],
      [primary.left, primary.bottom + 14],
      [primary.left, primary.top - hVal - 14],
      [margin, margin],
      [vw - w - margin, bottomLimit - hVal]
    ];
    if (!popupRect) {
      slots.unshift(slots.splice(2, 1)[0]);
    }
    const overlapArea = (x, y, q) => {
      if (!q) return 0;
      const ox = Math.max(0, Math.min(x + w, q.right + 8) - Math.max(x, q.left - 8));
      const oy = Math.max(0, Math.min(y + hVal, q.bottom + 8) - Math.max(y, q.top - 8));
      return ox * oy;
    };
    let best = null;
    for (const [rawX, rawY] of slots) {
      const x = clamp(rawX, margin, Math.max(margin, vw - w - margin));
      const y = clamp(rawY, margin, Math.max(margin, bottomLimit - hVal));
      const score = 2 * overlapArea(x, y, primary) + overlapArea(x, y, targetRect);
      if (!best || score < best.score) {
        best = { left: Math.round(x), top: Math.round(y), score };
      }
    }
    return { left: best.left, top: best.top };
  }
  function attachmentIdsSig(list) {
    return (list || []).map((a) => `${a.clientId}:${a.missing ? 1 : 0}`).join("|");
  }
  function tweaksSig(tweaks, textOverride) {
    return JSON.stringify({
      s: (tweaks || []).map((t) => [t.property, t.value]),
      t: textOverride ? textOverride.value : null
    });
  }
  var FONT_WEIGHT_OPTIONS = [
    ["300", "300 \u7EC6"],
    ["400", "400 \u5E38\u89C4"],
    ["500", "500 \u4E2D\u7B49"],
    ["600", "600 \u534A\u7C97"],
    ["700", "700 \u52A0\u7C97"],
    ["800", "800 \u7279\u7C97"]
  ];
  var TEXT_ALIGN_OPTIONS = [
    ["left", "\u5DE6\u5BF9\u9F50"],
    ["center", "\u5C45\u4E2D"],
    ["right", "\u53F3\u5BF9\u9F50"],
    ["justify", "\u4E24\u7AEF\u5BF9\u9F50"],
    ["start", "\u8D77\u59CB"],
    ["end", "\u672B\u5C3E"]
  ];
  function createComposerController(ctx) {
    const {
      shadow,
      dragShieldEl,
      stylePreviewMgr,
      onSave,
      onDelete,
      onOpen,
      onClose,
      onDirtyChange,
      onShowHover,
      onHideHover,
      onStartMove,
      getExistingBatchImageStats,
      onToast
    } = ctx;
    const composerRoot = h("div");
    shadow.appendChild(composerRoot);
    let composer = null;
    let inlineError = null;
    let lastReportedDirty = false;
    let activeDragCleanup = null;
    let focusRaf = 0;
    function cancelPendingFocus() {
      if (focusRaf) {
        cancelAnimationFrame(focusRaf);
        focusRaf = 0;
      }
    }
    function getComposer() {
      return composer;
    }
    function initTweakContext(target, targetEl, initialTweaks, initialTextOverride, editId = null) {
      if (!target || target.kind !== "element") {
        return {
          supported: false,
          disabledReason: null,
          baseline: null,
          draftStyles: {},
          draftText: null,
          invalidProps: {},
          ghostRect: null
        };
      }
      if (target.precision === "region-fallback") {
        return {
          supported: false,
          disabledReason: "\u8DE8\u6E90\u6846\u67B6\u3001\u753B\u5E03\u6216\u5C01\u95ED\u7EC4\u4EF6\u4E0D\u652F\u6301\u76F4\u63A5\u8C03\u6837\u5F0F/\u6539\u5B57\uFF0C\u53EF\u7528\u6846\u9009\u6279\u6CE8\u3002",
          baseline: null,
          draftStyles: {},
          draftText: null,
          invalidProps: {},
          ghostRect: null
        };
      }
      if (!targetEl || !targetEl.isConnected) {
        return {
          supported: false,
          disabledReason: "\u5F53\u524D\u672A\u5173\u8054\u5B9E\u65F6 DOM \u5143\u7D20\uFF0C\u65E0\u6CD5\u5B9E\u65F6\u9884\u89C8\u6837\u5F0F/\u6539\u5B57\u3002",
          baseline: null,
          draftStyles: {},
          draftText: null,
          invalidProps: {},
          ghostRect: null
        };
      }
      const capability = stylePreviewMgr ? stylePreviewMgr.canPreviewStylesForElement(targetEl) : { ok: false, reason: "\u6837\u5F0F\u9884\u89C8\u4E0D\u53EF\u7528" };
      if (!capability.ok) {
        return {
          supported: false,
          disabledReason: capability.reason,
          baseline: null,
          draftStyles: {},
          draftText: null,
          invalidProps: {},
          ghostRect: null
        };
      }
      const base = readElementStyleBaseline(targetEl);
      if (!base) {
        return {
          supported: false,
          disabledReason: "\u65E0\u6CD5\u8BFB\u53D6\u5F53\u524D\u5143\u7D20\u8BA1\u7B97\u6837\u5F0F\u3002",
          baseline: null,
          draftStyles: {},
          draftText: null,
          invalidProps: {},
          ghostRect: null
        };
      }
      const baselineStyles = { ...base.styles };
      const draftStyles = {};
      for (const tw of initialTweaks || []) {
        if (tw && tw.property) {
          baselineStyles[tw.property] = tw.original;
          draftStyles[tw.property] = tw.value;
        }
      }
      let originalText = base.originalText;
      let draftText = base.originalText;
      let textEditable = base.textEditable;
      let textNode = base.textNode;
      if (initialTextOverride && base.textNode) {
        originalText = initialTextOverride.original;
        draftText = initialTextOverride.value;
        textEditable = true;
      }
      const existingSaved = editId && stylePreviewMgr ? stylePreviewMgr.getSavedEntry(editId) : null;
      const baseDisplay = String(baselineStyles.display || "").trim().toLowerCase();
      const gapDisabled = !(baseDisplay.includes("flex") || baseDisplay.includes("grid"));
      return {
        supported: true,
        disabledReason: null,
        baseline: {
          styles: baselineStyles,
          gapDisabled,
          textEditable,
          textNode,
          originalText
        },
        draftStyles,
        draftText,
        invalidProps: {},
        ghostRect: captureGhostRect(targetEl) || existingSaved && existingSaved.ghostRect || null
      };
    }
    function getNetTweaks() {
      if (!composer) {
        return { styleTweaks: [], textOverride: null };
      }
      if (!composer.tweak || !composer.tweak.supported || !composer.tweak.baseline) {
        return {
          styleTweaks: (composer.initialStyleTweaks || []).map((t) => ({ ...t })),
          textOverride: composer.initialTextOverride ? { ...composer.initialTextOverride } : null
        };
      }
      const styleTweaks = computeNetStyleTweaks(composer.tweak.baseline.styles, composer.tweak.draftStyles);
      const textOverride = composer.tweak.baseline.textEditable ? computeNetTextOverride(composer.tweak.baseline.originalText, composer.tweak.draftText) : composer.initialTextOverride ? { ...composer.initialTextOverride } : null;
      return { styleTweaks, textOverride };
    }
    function hasInvalidTweakFields() {
      return Boolean(composer && composer.tweak && Object.keys(composer.tweak.invalidProps || {}).length > 0);
    }
    function syncLivePreview() {
      if (!composer || !stylePreviewMgr || !composer.tweak || !composer.tweak.supported) return;
      const { styleTweaks, textOverride } = getNetTweaks();
      const isHiding = styleTweaks.some((t) => t.property === "display" && t.value === "none");
      if (isHiding && !composer.tweak.ghostRect && composer.targetEl) {
        composer.tweak.ghostRect = captureGhostRect(composer.targetEl);
      }
      stylePreviewMgr.setDraftPreview({
        editId: composer.editId,
        el: composer.targetEl,
        styleTweaks,
        textOverride,
        textNode: composer.tweak.baseline.textNode,
        ghostRect: composer.tweak.ghostRect,
        label: describeTargetShort(composer.target)
      });
    }
    function isDirty() {
      if (!composer) return false;
      const { styleTweaks, textOverride } = getNetTweaks();
      const curTweakSig = tweaksSig(styleTweaks, textOverride);
      if (composer.editId) {
        if (composer.comment !== composer.initialComment) return true;
        if (attachmentIdsSig(composer.attachments) !== composer.initialAttSig) return true;
        if (composer.target && composer.initialDepthAdjusted !== (composer.target.depthAdjusted || 0)) return true;
        if (curTweakSig !== composer.initialTweakSig) return true;
        return false;
      }
      return Boolean(
        composer.comment.trim() || composer.attachments.length > 0 || styleTweaks.length > 0 || textOverride !== null || hasInvalidTweakFields()
      );
    }
    function notifyDirty() {
      const dirty = isDirty();
      if (dirty !== lastReportedDirty) {
        lastReportedDirty = dirty;
        if (onDirtyChange) onDirtyChange(dirty, Boolean(composer));
      } else if (!composer && onDirtyChange) {
        onDirtyChange(false, false);
      }
    }
    function cleanupDrag() {
      if (activeDragCleanup) {
        activeDragCleanup();
        activeDragCleanup = null;
      }
    }
    function open(opts) {
      if (onOpen) onOpen();
      cancelPendingFocus();
      cleanupDrag();
      if (stylePreviewMgr) stylePreviewMgr.clearDraftPreview();
      inlineError = null;
      const initialComment = opts.comment || "";
      const initialAttachments = (opts.attachments || []).map((a) => ({ ...a }));
      const initialStyleTweaks = Array.isArray(opts.styleTweaks) ? opts.styleTweaks.map((t) => ({ ...t })) : [];
      const initialTextOverride = opts.textOverride ? { ...opts.textOverride } : null;
      const tweakCtx = initTweakContext(opts.target, opts.targetEl || null, initialStyleTweaks, initialTextOverride, opts.editId || null);
      composer = {
        editId: opts.editId || null,
        candidateId: opts.candidateId || null,
        target: opts.target,
        targetEl: opts.targetEl || null,
        elStack: opts.elStack ? opts.elStack.slice() : opts.targetEl ? [opts.targetEl] : [],
        point: opts.point || opts.target && opts.target.point || null,
        anchorPoint: opts.anchorPoint || { x: window.innerWidth / 2, y: 200 },
        pos: null,
        comment: initialComment,
        attachments: initialAttachments,
        initialComment,
        initialAttSig: attachmentIdsSig(initialAttachments),
        initialDepthAdjusted: opts.target && opts.target.depthAdjusted || 0,
        initialStyleTweaks,
        initialTextOverride,
        initialTweakSig: tweaksSig(initialStyleTweaks, initialTextOverride),
        tweaksExpanded: false,
        // Spec §4 #14: 「调样式 / 改字」 defaults collapsed!
        tweak: tweakCtx
      };
      if (composer.targetEl && onShowHover) onShowHover(composer.targetEl);
      render();
      notifyDirty();
      if (opts.autoFocus !== false) {
        const openedComposer = composer;
        focusRaf = requestAnimationFrame(() => {
          focusRaf = 0;
          if (composer !== openedComposer) return;
          const ta = composerRoot.querySelector("textarea");
          if (ta) ta.focus({ preventScroll: true });
        });
      }
    }
    function focusInput() {
      const ta = composerRoot.querySelector("textarea");
      if (ta) ta.focus({ preventScroll: true });
    }
    function close() {
      cancelPendingFocus();
      cleanupDrag();
      if (!composer) return;
      if (stylePreviewMgr) stylePreviewMgr.clearDraftPreview();
      composer = null;
      inlineError = null;
      composerRoot.textContent = "";
      if (onHideHover) onHideHover();
      lastReportedDirty = false;
      if (onDirtyChange) onDirtyChange(false, false);
      if (onClose) onClose();
    }
    function restoreDraftDisplay({ syncBaseline = false } = {}) {
      if (!composer) return false;
      if (composer.tweak && composer.tweak.supported) {
        delete composer.tweak.draftStyles.display;
        delete composer.tweak.invalidProps.display;
      }
      if (syncBaseline) {
        composer.initialStyleTweaks = (composer.initialStyleTweaks || []).filter((t) => !(t.property === "display" && t.value === "none"));
        composer.initialTweakSig = tweaksSig(composer.initialStyleTweaks, composer.initialTextOverride);
      }
      syncLivePreview();
      render();
      notifyDirty();
      if (!syncBaseline && onToast) onToast("\u5DF2\u6062\u590D\u663E\u793A");
      return true;
    }
    function detachDeletedHiddenRecord() {
      if (!composer) return false;
      if (composer.tweak && composer.tweak.supported) {
        delete composer.tweak.draftStyles.display;
        delete composer.tweak.invalidProps.display;
      }
      composer.editId = null;
      composer.initialComment = "";
      composer.initialAttSig = "";
      composer.initialDepthAdjusted = composer.target && composer.target.depthAdjusted || 0;
      composer.initialStyleTweaks = [];
      composer.initialTextOverride = null;
      composer.initialTweakSig = tweaksSig([], null);
      syncLivePreview();
      render();
      notifyDirty();
      return true;
    }
    function switchTargetElement(nextEl, pushToStack) {
      if (!composer || !nextEl) return;
      if (stylePreviewMgr) {
        const ownerId = stylePreviewMgr.getOwnerAnnotationId(nextEl);
        if (ownerId && ownerId !== composer.editId) {
          onToast("\u8BE5\u5143\u7D20\u5DF2\u6709\u6837\u5F0F/\u6539\u5B57\u5FAE\u8C03\uFF0C\u8BF7\u4ECE\u6279\u6CE8\u6E05\u5355\u7F16\u8F91\u5BF9\u5E94\u6761\u76EE");
          return;
        }
        stylePreviewMgr.clearDraftPreview();
      }
      if (pushToStack) composer.elStack.push(nextEl);
      composer.targetEl = nextEl;
      composer.target = snapshotElement(nextEl, composer.point, composer.elStack.length - 1);
      composer.tweak = initTweakContext(composer.target, nextEl, [], null);
      if (onShowHover) onShowHover(nextEl);
      render();
      notifyDirty();
    }
    function stepParent() {
      if (!composer || !composer.targetEl) return;
      const { styleTweaks, textOverride } = getNetTweaks();
      if (styleTweaks.length > 0 || textOverride !== null) {
        onToast("\u8BF7\u5148\u8FD8\u539F\u5F53\u524D\u6837\u5F0F/\u6539\u5B57\u5FAE\u8C03\u518D\u5207\u6362\u76EE\u6807\u5C42\u7EA7");
        return;
      }
      const parent = composer.targetEl.parentElement;
      if (!parent || parent === document.documentElement) {
        onToast("\u5DF2\u5230\u8FBE\u9875\u9762\u6700\u9876\u5C42\u5143\u7D20");
        return;
      }
      switchTargetElement(parent, true);
    }
    function stepChild() {
      if (!composer || composer.elStack.length <= 1) return;
      const { styleTweaks, textOverride } = getNetTweaks();
      if (styleTweaks.length > 0 || textOverride !== null) {
        onToast("\u8BF7\u5148\u8FD8\u539F\u5F53\u524D\u6837\u5F0F/\u6539\u5B57\u5FAE\u8C03\u518D\u5207\u6362\u76EE\u6807\u5C42\u7EA7");
        return;
      }
      composer.elStack.pop();
      const child = composer.elStack[composer.elStack.length - 1];
      switchTargetElement(child, false);
    }
    function handleStartMoveClick() {
      if (!composer || !onStartMove || !composer.targetEl || !composer.target || composer.target.precision !== "element") return;
      const { styleTweaks, textOverride } = getNetTweaks();
      const hadTweaks = styleTweaks.length > 0 || textOverride !== null;
      const sourceEl = composer.targetEl;
      const sourceSnapshot = composer.target;
      const existingComment = composer.comment;
      const existingAttachments = composer.attachments.map((a) => ({ ...a }));
      if (stylePreviewMgr) stylePreviewMgr.clearDraftPreview();
      cancelPendingFocus();
      cleanupDrag();
      composer = null;
      inlineError = null;
      composerRoot.textContent = "";
      if (onHideHover) onHideHover();
      lastReportedDirty = false;
      if (onDirtyChange) onDirtyChange(false, false);
      if (hadTweaks && onToast) {
        onToast("\u6837\u5F0F/\u6539\u5B57\u5FAE\u8C03\u4E0E\u79FB\u52A8\u610F\u56FE\u4E92\u65A5\uFF0C\u5DF2\u5148\u64A4\u56DE\u672A\u4FDD\u5B58\u6837\u5F0F\u9884\u89C8\uFF0C\u8BF7\u9009\u62E9\u79FB\u52A8\u843D\u70B9");
      }
      onStartMove({ sourceEl, sourceSnapshot, comment: existingComment, attachments: existingAttachments });
    }
    async function addFiles(fileList) {
      if (!composer || !fileList || fileList.length === 0) return;
      inlineError = null;
      const stats = getExistingBatchImageStats(composer.editId);
      let curCount = stats.imageCount + composer.attachments.filter((a) => !a.missing).length;
      let curEstimatedBytes = stats.estimatedBytes + composer.attachments.reduce((acc, a) => acc + (a.dataBase64 ? a.dataBase64.length + 120 : 0), 0);
      for (const file of Array.from(fileList)) {
        if (curCount >= MAX_BATCH_IMAGES) {
          inlineError = `\u5355\u6279\u6700\u591A\u9644\u52A0 ${MAX_BATCH_IMAGES} \u5F20\u56FE\u7247\uFF0C\u5DF2\u8DF3\u8FC7\u8D85\u51FA\u90E8\u5206`;
          break;
        }
        const res = await processImageFile(file);
        if (!res.ok) {
          inlineError = res.error;
          continue;
        }
        const nextBytes = curEstimatedBytes + res.attachment.dataBase64.length + 160;
        if (nextBytes > MAX_PAYLOAD_BYTES) {
          inlineError = "\u9884\u4F30\u603B\u8BF7\u6C42\u4F53\u5C06\u8D85\u8FC7 32 MiB \u4E0A\u9650\uFF0C\u8BF7\u51CF\u5C11\u56FE\u7247\u6570\u91CF\u6216\u538B\u7F29\u56FE\u7247\u4F53\u79EF";
          break;
        }
        composer.attachments.push(res.attachment);
        curCount += 1;
        curEstimatedBytes = nextBytes;
      }
      render();
      notifyDirty();
    }
    function submit() {
      if (!composer) return;
      const trimmed = composer.comment.trim();
      const validAtts = composer.attachments.filter((a) => !a.missing && a.dataBase64);
      const missingAtts = composer.attachments.filter((a) => a.missing);
      if (missingAtts.length > 0) {
        inlineError = "\u5B58\u5728\u5237\u65B0\u540E\u4E22\u5931\u7684\u56FE\u7247\u5360\u4F4D\uFF0C\u8BF7\u5148\u79FB\u9664\u6216\u91CD\u65B0\u7C98\u8D34\u540E\u518D\u4FDD\u5B58";
        render();
        return;
      }
      if (hasInvalidTweakFields()) {
        inlineError = "\u5B58\u5728\u683C\u5F0F\u65E0\u6548\u7684\u6837\u5F0F\u8F93\u5165\uFF0C\u8BF7\u4FEE\u6B63\u6807\u7EA2\u9879\u6216\u70B9\u51FB\u5355\u9879\u8FD8\u539F";
        render();
        return;
      }
      const { styleTweaks, textOverride } = getNetTweaks();
      const hasChanges = styleTweaks.length > 0 || textOverride !== null;
      if (!trimmed && validAtts.length === 0 && !hasChanges) {
        inlineError = "\u8BF7\u8F93\u5165\u6279\u6CE8\u5185\u5BB9\u3001\u9644\u52A0\u56FE\u7247\uFF0C\u6216\u8C03\u6574\u81F3\u5C11\u4E00\u9879\u6837\u5F0F/\u6539\u5B57";
        render();
        return;
      }
      const payload = {
        editId: composer.editId,
        candidateId: composer.candidateId,
        target: composer.target,
        targetEl: composer.targetEl,
        comment: trimmed || (hasChanges ? "" : "\uFF08\u4EC5\u9644\u622A\u56FE\u8BF4\u660E\uFF09"),
        attachments: validAtts.map((a) => ({
          clientId: a.clientId,
          filename: a.filename,
          mime: a.mime,
          bytes: a.bytes,
          dataBase64: a.dataBase64
        })),
        ...styleTweaks.length > 0 ? { styleTweaks } : {},
        ...textOverride ? { textOverride } : {},
        textNode: composer.tweak && composer.tweak.baseline ? composer.tweak.baseline.textNode : null,
        ghostRect: composer.tweak ? composer.tweak.ghostRect : null
      };
      cancelPendingFocus();
      cleanupDrag();
      composer = null;
      inlineError = null;
      composerRoot.textContent = "";
      if (onHideHover) onHideHover();
      lastReportedDirty = false;
      if (onDirtyChange) onDirtyChange(false, false);
      onSave(payload);
    }
    function updateStyleField(prop, rawValue, { rerender = false } = {}) {
      if (!composer || !composer.tweak || !composer.tweak.supported) return;
      const baseVal = composer.tweak.baseline.styles[prop];
      const trimmed = String(rawValue || "").trim();
      if (!trimmed) {
        delete composer.tweak.draftStyles[prop];
        delete composer.tweak.invalidProps[prop];
      } else if (prop === "display") {
        if (trimmed === "none") {
          if (!composer.tweak.ghostRect && composer.targetEl) {
            composer.tweak.ghostRect = captureGhostRect(composer.targetEl);
          }
          composer.tweak.draftStyles.display = "none";
        } else {
          delete composer.tweak.draftStyles.display;
        }
        delete composer.tweak.invalidProps.display;
      } else {
        const valid = validateStyleValue(prop, trimmed);
        if (valid === null) {
          composer.tweak.draftStyles[prop] = rawValue;
          composer.tweak.invalidProps[prop] = `${STYLE_PROP_LABELS[prop]}\u683C\u5F0F\u65E0\u6548`;
          notifyDirty();
          if (rerender) render();
          return;
        }
        delete composer.tweak.invalidProps[prop];
        if (normalizeStyleCompare(prop, trimmed) === normalizeStyleCompare(prop, baseVal)) {
          delete composer.tweak.draftStyles[prop];
        } else {
          composer.tweak.draftStyles[prop] = trimmed;
        }
      }
      syncLivePreview();
      notifyDirty();
      if (rerender) render();
    }
    function updateTextField(nextVal) {
      if (!composer || !composer.tweak || !composer.tweak.supported || !composer.tweak.baseline.textEditable) return;
      if ([...nextVal].length > MAX_TEXT_OVERRIDE_LEN) {
        composer.tweak.invalidProps.text = `\u6587\u6848\u6700\u591A ${MAX_TEXT_OVERRIDE_LEN} \u5B57`;
        composer.tweak.draftText = nextVal;
        notifyDirty();
        return;
      }
      delete composer.tweak.invalidProps.text;
      composer.tweak.draftText = nextVal;
      syncLivePreview();
      notifyDirty();
    }
    function resetSingleTweak(prop) {
      if (!composer || !composer.tweak || !composer.tweak.supported) return;
      if (prop === "text") {
        composer.tweak.draftText = composer.tweak.baseline.originalText;
        delete composer.tweak.invalidProps.text;
      } else {
        delete composer.tweak.draftStyles[prop];
        delete composer.tweak.invalidProps[prop];
      }
      syncLivePreview();
      render();
      notifyDirty();
    }
    function resetAllTweaks() {
      if (!composer || !composer.tweak || !composer.tweak.supported) return;
      composer.tweak.draftStyles = {};
      composer.tweak.draftText = composer.tweak.baseline.originalText;
      composer.tweak.invalidProps = {};
      syncLivePreview();
      render();
      notifyDirty();
    }
    function buildTweakPanel() {
      if (!composer || !composer.tweaksExpanded || !composer.tweak || !composer.tweak.supported) return null;
      const base = composer.tweak.baseline;
      const { styleTweaks, textOverride } = getNetTweaks();
      const editableTweakCount = styleTweaks.length + (base.textEditable && textOverride ? 1 : 0);
      const hasAnyInvalid = hasInvalidTweakFields();
      const makeTextField = (prop, { placeholder = "", disabled = false, title = "" } = {}) => {
        const hasDraft = Object.prototype.hasOwnProperty.call(composer.tweak.draftStyles, prop);
        const val = hasDraft ? composer.tweak.draftStyles[prop] : base.styles[prop] || "";
        const isInvalid = Boolean(composer.tweak.invalidProps[prop]);
        const isChanged = !isInvalid && styleTweaks.some((t) => t.property === prop);
        const undoBtn = h("button", {
          type: "button",
          className: "wf-tweak-undo",
          hidden: !isChanged && !isInvalid,
          dataset: { wfTweakUndo: prop },
          title: `\u8FD8\u539F${STYLE_PROP_LABELS[prop]}`,
          "aria-label": `\u8FD8\u539F${STYLE_PROP_LABELS[prop]}`,
          onClick: () => resetSingleTweak(prop)
        }, svgIcon("undo", 11));
        const fieldWrap = h("div", { className: `wf-tweak-field${isChanged ? " is-changed" : ""}` });
        const inp = h("input", {
          type: "text",
          className: "wf-tweak-input mono",
          dataset: { wfTweakInput: prop },
          "aria-label": STYLE_PROP_LABELS[prop],
          "aria-invalid": String(isInvalid),
          placeholder,
          title,
          disabled,
          value: val,
          onInput: (e) => {
            updateStyleField(prop, e.target.value, { rerender: false });
            const nextInvalid = Boolean(composer && composer.tweak.invalidProps[prop]);
            const nextChanged = !nextInvalid && getNetTweaks().styleTweaks.some((t) => t.property === prop);
            inp.setAttribute("aria-invalid", String(nextInvalid));
            fieldWrap.classList.toggle("is-changed", nextChanged);
            undoBtn.hidden = !nextChanged && !nextInvalid;
            refreshTweakBadge();
          }
        });
        fieldWrap.appendChild(h("div", { className: "wf-tweak-field-head" }, [
          h("span", null, STYLE_PROP_LABELS[prop]),
          undoBtn
        ]));
        fieldWrap.appendChild(inp);
        return fieldWrap;
      };
      const makeSelectField = (prop, options) => {
        const hasDraft = Object.prototype.hasOwnProperty.call(composer.tweak.draftStyles, prop);
        const baseVal = base.styles[prop] || options[0][0];
        const curVal = hasDraft ? composer.tweak.draftStyles[prop] : baseVal;
        const isChanged = styleTweaks.some((t) => t.property === prop);
        const allOpts = options.slice();
        if (!allOpts.some(([v]) => v === baseVal)) {
          allOpts.unshift([baseVal, `\u539F\u59CB (${baseVal})`]);
        }
        const undoBtn = h("button", {
          type: "button",
          className: "wf-tweak-undo",
          hidden: !isChanged,
          dataset: { wfTweakUndo: prop },
          title: `\u8FD8\u539F${STYLE_PROP_LABELS[prop]}`,
          "aria-label": `\u8FD8\u539F${STYLE_PROP_LABELS[prop]}`,
          onClick: () => resetSingleTweak(prop)
        }, svgIcon("undo", 11));
        const fieldWrap = h("div", { className: `wf-tweak-field${isChanged ? " is-changed" : ""}` });
        const sel = h("select", {
          className: "wf-tweak-select",
          dataset: { wfTweakInput: prop },
          "aria-label": STYLE_PROP_LABELS[prop],
          onChange: (e) => {
            updateStyleField(prop, e.target.value, { rerender: false });
            const nextChanged = getNetTweaks().styleTweaks.some((t) => t.property === prop);
            fieldWrap.classList.toggle("is-changed", nextChanged);
            undoBtn.hidden = !nextChanged;
            refreshTweakBadge();
          }
        }, allOpts.map(([v, label]) => {
          const opt = h("option", { value: v }, label);
          if (v === curVal) opt.selected = true;
          return opt;
        }));
        fieldWrap.appendChild(h("div", { className: "wf-tweak-field-head" }, [
          h("span", null, STYLE_PROP_LABELS[prop]),
          undoBtn
        ]));
        fieldWrap.appendChild(sel);
        return fieldWrap;
      };
      const makeColorField = (prop) => {
        const hasDraft = Object.prototype.hasOwnProperty.call(composer.tweak.draftStyles, prop);
        const val = hasDraft ? composer.tweak.draftStyles[prop] : base.styles[prop] || "transparent";
        const isInvalid = Boolean(composer.tweak.invalidProps[prop]);
        const isChanged = !isInvalid && styleTweaks.some((t) => t.property === prop);
        const undoBtn = h("button", {
          type: "button",
          className: "wf-tweak-undo",
          hidden: !isChanged && !isInvalid,
          dataset: { wfTweakUndo: prop },
          title: `\u8FD8\u539F${STYLE_PROP_LABELS[prop]}`,
          "aria-label": `\u8FD8\u539F${STYLE_PROP_LABELS[prop]}`,
          onClick: () => resetSingleTweak(prop)
        }, svgIcon("undo", 11));
        const fieldWrap = h("div", { className: `wf-tweak-field${isChanged ? " is-changed" : ""}` });
        const picker = h("input", {
          type: "color",
          className: "wf-tweak-color-picker",
          "aria-label": `\u9009\u53D6${STYLE_PROP_LABELS[prop]}`,
          value: colorToPickerHex(val)
        });
        const txt = h("input", {
          type: "text",
          className: "wf-tweak-input mono",
          dataset: { wfTweakInput: prop },
          "aria-label": STYLE_PROP_LABELS[prop],
          "aria-invalid": String(isInvalid),
          value: val
        });
        const syncColorState = (raw) => {
          updateStyleField(prop, raw, { rerender: false });
          const nextInvalid = Boolean(composer && composer.tweak.invalidProps[prop]);
          const nextChanged = !nextInvalid && getNetTweaks().styleTweaks.some((t) => t.property === prop);
          txt.setAttribute("aria-invalid", String(nextInvalid));
          fieldWrap.classList.toggle("is-changed", nextChanged);
          undoBtn.hidden = !nextChanged && !nextInvalid;
          if (!nextInvalid) picker.value = colorToPickerHex(raw);
          refreshTweakBadge();
        };
        picker.addEventListener("input", (e) => {
          txt.value = e.target.value;
          syncColorState(e.target.value);
        });
        txt.addEventListener("input", (e) => {
          syncColorState(e.target.value);
        });
        fieldWrap.appendChild(h("div", { className: "wf-tweak-field-head" }, [
          h("span", null, STYLE_PROP_LABELS[prop]),
          undoBtn
        ]));
        fieldWrap.appendChild(h("div", { className: "wf-tweak-color-wrap" }, [picker, txt]));
        return fieldWrap;
      };
      const isHiddenChecked = composer.tweak.draftStyles.display === "none";
      const hiddenRow = h("div", { className: `wf-tweak-switch-row${isHiddenChecked ? " is-changed" : ""}` }, [
        h("label", { className: "wf-tweak-switch-label" }, [
          h("input", {
            type: "checkbox",
            role: "switch",
            dataset: { wfTweakInput: "display" },
            checked: isHiddenChecked,
            onChange: (e) => {
              updateStyleField("display", e.target.checked ? "none" : "", { rerender: true });
            }
          }),
          "\u4E34\u65F6\u9690\u85CF\u6B64\u5143\u7D20\uFF08\u539F\u4F4D\u4FDD\u7559\u865A\u7EBF\u6062\u590D\u5360\u4F4D\uFF09"
        ]),
        isHiddenChecked ? h("button", {
          type: "button",
          className: "wf-tweak-undo",
          dataset: { wfTweakUndo: "display" },
          title: "\u6062\u590D\u663E\u793A",
          "aria-label": "\u6062\u590D\u663E\u793A",
          onClick: () => resetSingleTweak("display")
        }, svgIcon("undo", 11)) : null
      ]);
      const textChanged = Boolean(base.textEditable && textOverride);
      const textInvalid = Boolean(composer.tweak.invalidProps.text);
      const textUndoBtn = h("button", {
        type: "button",
        className: "wf-tweak-undo",
        hidden: !base.textEditable || !textChanged && !textInvalid,
        dataset: { wfTweakUndo: "text" },
        title: "\u8FD8\u539F\u539F\u6587\u672C",
        "aria-label": "\u8FD8\u539F\u539F\u6587\u672C",
        onClick: () => resetSingleTweak("text")
      }, svgIcon("undo", 11));
      const textFieldWrap = h("div", { className: `wf-tweak-field${textChanged ? " is-changed" : ""}` });
      const textInp = h("input", {
        type: "text",
        className: "wf-tweak-input",
        dataset: { wfTweakInput: "text" },
        "aria-label": "\u6539\u5B57\u9884\u89C8",
        "aria-invalid": String(textInvalid),
        disabled: !base.textEditable,
        placeholder: base.textEditable ? "\u4FEE\u6539\u6587\u6848\u5B9E\u65F6\u9884\u89C8..." : "\u542B\u5B50\u5143\u7D20\u6216\u975E\u5355\u6587\u672C\u8282\u70B9\uFF0C\u4E0D\u53EF\u76F4\u63A5\u6539\u5B57",
        value: base.textEditable ? composer.tweak.draftText || "" : "",
        onInput: (e) => {
          updateTextField(e.target.value);
          const nextInvalid = Boolean(composer && composer.tweak.invalidProps.text);
          const nextChanged = !nextInvalid && Boolean(getNetTweaks().textOverride);
          textInp.setAttribute("aria-invalid", String(nextInvalid));
          textFieldWrap.classList.toggle("is-changed", nextChanged);
          textUndoBtn.hidden = !nextChanged && !nextInvalid;
          refreshTweakBadge();
        }
      });
      textFieldWrap.appendChild(h("div", { className: "wf-tweak-field-head" }, [
        h("span", null, "\u6539\u5B57\u9884\u89C8\uFF08\u5355\u6587\u672C\u53F6\u5B50\uFF09"),
        textUndoBtn
      ]));
      textFieldWrap.appendChild(textInp);
      return h("section", { className: "wf-tweak-panel", dataset: { wfTweakPanel: "1" } }, [
        h("div", { className: "wf-tweak-group-head" }, [
          h("span", null, "\u5916\u89C2\u4E0E\u6392\u7248"),
          h("button", {
            type: "button",
            className: "wf-mini-btn",
            dataset: { wfTweakResetAll: "1" },
            disabled: editableTweakCount === 0 && !hasAnyInvalid,
            onClick: resetAllTweaks
          }, [svgIcon("undo", 11), "\u8FD8\u539F\u5168\u90E8"])
        ]),
        h("div", { className: "wf-tweak-grid" }, [
          makeTextField("fontSize", { placeholder: "14px" }),
          makeSelectField("fontWeight", FONT_WEIGHT_OPTIONS),
          makeSelectField("textAlign", TEXT_ALIGN_OPTIONS)
        ]),
        h("div", { className: "wf-tweak-grid is-2col" }, [
          makeColorField("color"),
          makeColorField("backgroundColor")
        ]),
        h("div", { className: "wf-tweak-group-head" }, [
          h("span", null, "\u95F4\u8DDD\u4E0E\u5C3A\u5BF8"),
          h("span", { style: { fontWeight: "400", color: "#71717a" } }, "\u652F\u6301 px / rem / em / %")
        ]),
        h("div", { className: "wf-tweak-grid" }, [
          makeTextField("padding", { placeholder: "8px 12px" }),
          makeTextField("margin", { placeholder: "0" }),
          makeTextField("gap", {
            placeholder: base.gapDisabled ? "\u4EC5 flex/grid" : "8px",
            disabled: base.gapDisabled,
            title: base.gapDisabled ? "\u4EC5\u5F39\u6027\u6216\u7F51\u683C\u5E03\u5C40\u5BB9\u5668\u53EF\u8C03 gap" : ""
          }),
          makeTextField("borderRadius", { placeholder: "8px" }),
          makeTextField("width", { placeholder: "auto" }),
          makeTextField("height", { placeholder: "auto" })
        ]),
        h("div", { className: "wf-tweak-group-head" }, h("span", null, "\u9690\u85CF\u4E0E\u6539\u5B57")),
        hiddenRow,
        textFieldWrap
      ]);
    }
    function refreshTweakBadge() {
      if (!composer) return;
      const { styleTweaks, textOverride } = getNetTweaks();
      const count = styleTweaks.length + (textOverride ? 1 : 0);
      const editableCount = styleTweaks.length + (composer.tweak && composer.tweak.baseline && composer.tweak.baseline.textEditable && textOverride ? 1 : 0);
      const toggleBtn = composerRoot.querySelector('[data-wf-tweak-toggle="1"]');
      if (toggleBtn) {
        const badge = toggleBtn.querySelector('[data-wf-tweak-badge="1"]');
        if (badge) badge.textContent = count > 0 ? ` \xB7 ${count}` : "";
      }
      const resetAllBtn = composerRoot.querySelector('[data-wf-tweak-reset-all="1"]');
      if (resetAllBtn) {
        resetAllBtn.disabled = editableCount === 0 && !hasInvalidTweakFields();
      }
      const ta = composerRoot.querySelector("textarea");
      if (ta) {
        ta.placeholder = count > 0 ? "\u5DF2\u8C03\u6574\u6837\u5F0F/\u6539\u5B57\uFF0C\u5907\u6CE8\u53EF\u9009\uFF08\u53EF\u76F4\u63A5\u4FDD\u5B58\uFF09..." : "\u5199\u4E0B\u95EE\u9898\u6216\u4FEE\u6539\u5EFA\u8BAE\uFF08\u2318/Ctrl+Enter \u4FDD\u5B58\uFF0CEnter \u6362\u884C\uFF0C\u652F\u6301 \u2318V \u7C98\u8D34\u622A\u56FE\uFF09...";
      }
    }
    function attachHeaderDrag(headEl, popEl) {
      headEl.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        if (e.target && typeof e.target.closest === "function" && e.target.closest("button")) return;
        e.preventDefault();
        e.stopPropagation();
        cleanupDrag();
        const rect = popEl.getBoundingClientRect();
        const startX = e.clientX;
        const startY = e.clientY;
        const origLeft = rect.left;
        const origTop = rect.top;
        const pointerId = e.pointerId;
        let cleaned = false;
        if (dragShieldEl) dragShieldEl.hidden = false;
        try {
          if (typeof headEl.setPointerCapture === "function" && Number.isFinite(pointerId)) {
            headEl.setPointerCapture(pointerId);
          }
        } catch {
        }
        const onMove = (ev) => {
          if (Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) return;
          const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
          const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
          const left = clamp(origLeft + (ev.clientX - startX), 8, maxLeft);
          const top = clamp(origTop + (ev.clientY - startY), 8, maxTop);
          if (composer) composer.pos = { left: Math.round(left), top: Math.round(top) };
          popEl.style.left = `${Math.round(left)}px`;
          popEl.style.top = `${Math.round(top)}px`;
        };
        const onEnd = (ev) => {
          if (ev && ev.type !== "blur" && Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) {
            return;
          }
          cleanup();
        };
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          if (dragShieldEl) dragShieldEl.hidden = true;
          window.removeEventListener("pointermove", onMove, true);
          window.removeEventListener("pointerup", onEnd, true);
          window.removeEventListener("pointercancel", onEnd, true);
          window.removeEventListener("blur", onEnd);
          try {
            if (typeof headEl.releasePointerCapture === "function" && Number.isFinite(pointerId)) {
              if (typeof headEl.hasPointerCapture !== "function" || headEl.hasPointerCapture(pointerId)) {
                headEl.releasePointerCapture(pointerId);
              }
            }
          } catch {
          }
          if (activeDragCleanup === cleanup) activeDragCleanup = null;
        };
        activeDragCleanup = cleanup;
        window.addEventListener("pointermove", onMove, true);
        window.addEventListener("pointerup", onEnd, true);
        window.addEventListener("pointercancel", onEnd, true);
        window.addEventListener("blur", onEnd);
      });
    }
    function render() {
      cleanupDrag();
      composerRoot.textContent = "";
      if (!composer) return;
      const { styleTweaks, textOverride } = getNetTweaks();
      const tweakCount = styleTweaks.length + (textOverride ? 1 : 0);
      const fileInput = h("input", {
        type: "file",
        accept: "image/png,image/jpeg,image/webp,image/gif",
        multiple: true,
        hidden: true,
        onChange: (e) => {
          addFiles(e.target.files);
          e.target.value = "";
        }
      });
      const ta = h("textarea", {
        className: "wf-textarea",
        placeholder: tweakCount > 0 ? "\u5DF2\u8C03\u6574\u6837\u5F0F/\u6539\u5B57\uFF0C\u5907\u6CE8\u53EF\u9009\uFF08\u53EF\u76F4\u63A5\u4FDD\u5B58\uFF09..." : "\u5199\u4E0B\u95EE\u9898\u6216\u4FEE\u6539\u5EFA\u8BAE\uFF08\u2318/Ctrl+Enter \u4FDD\u5B58\uFF0CEnter \u6362\u884C\uFF0C\u652F\u6301 \u2318V \u7C98\u8D34\u622A\u56FE\uFF09...",
        value: composer.comment,
        onInput: (e) => {
          composer.comment = e.target.value;
          notifyDirty();
          if (inlineError) {
            inlineError = null;
            const errNode = composerRoot.querySelector(".wf-inline-error");
            if (errNode) errNode.remove();
          }
        },
        onPaste: (e) => {
          const items = e.clipboardData && e.clipboardData.items ? Array.from(e.clipboardData.items) : [];
          const imgFiles = items.filter((it) => it.kind === "file" && it.type.startsWith("image/")).map((it) => it.getAsFile()).filter(Boolean);
          if (imgFiles.length > 0) {
            e.preventDefault();
            addFiles(imgFiles);
          }
        },
        onKeydown: (e) => {
          if (isImeEvent(e)) return;
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }
      });
      const target = composer.target;
      const isElement = target && target.kind === "element";
      const isFallback = target && target.precision === "region-fallback";
      const showParentBar = isElement && composer.targetEl;
      const canStartMove = Boolean(onStartMove && isElement && !isFallback && composer.targetEl && composer.targetEl.isConnected);
      const headEl = h("div", {
        className: "wf-comp-head is-draggable",
        dataset: { wfComposerDrag: "1" },
        title: "\u62D6\u52A8\u79FB\u4F4D"
      }, [
        h("div", { className: "wf-comp-target" }, [
          h("span", { className: "wf-comp-grip", "aria-hidden": "true" }, svgIcon("grip", 13)),
          h("span", { className: "wf-kind-pill" }, kindLabel(target.kind)),
          isFallback ? h("span", { className: "wf-fallback-pill", title: "\u8DE8\u6E90 iframe / \u753B\u5E03 / \u5C01\u95ED\u7EC4\u4EF6\u964D\u7EA7\u4E3A\u533A\u57DF\u5750\u6807\u5B9A\u4F4D" }, "\u533A\u57DF\u964D\u7EA7") : null,
          h("span", { className: "wf-selector-text", title: describeTargetShort(target) }, describeTargetShort(target))
        ]),
        h("button", {
          type: "button",
          className: "wf-icon-btn",
          "aria-label": "\u5173\u95ED\u6279\u6CE8\u7F16\u8F91\u5668",
          onClick: close
        }, svgIcon("close", 14))
      ]);
      const tweakBar = isElement ? h("div", { className: "wf-tweak-bar" }, [
        h("button", {
          type: "button",
          className: "wf-tweak-toggle",
          dataset: { wfTweakToggle: "1" },
          "aria-expanded": String(Boolean(composer.tweaksExpanded && composer.tweak.supported)),
          disabled: !composer.tweak.supported,
          onClick: () => {
            if (!composer.tweak.supported) return;
            composer.tweaksExpanded = !composer.tweaksExpanded;
            render();
          }
        }, [
          svgIcon("sliders", 12),
          "\u8C03\u6837\u5F0F / \u6539\u5B57",
          h("span", { dataset: { wfTweakBadge: "1" } }, tweakCount > 0 ? ` \xB7 ${tweakCount}` : "")
        ]),
        canStartMove ? h("button", {
          type: "button",
          className: "wf-mini-btn",
          dataset: { wfStartMove: "1" },
          title: "\u5C06\u8BE5\u5143\u7D20\u79FB\u5230\u522B\u5904\uFF08\u96F6\u6539\u5199 DOM \u6811\uFF0C\u4EC5\u8BB0\u5F55\u79FB\u52A8\u610F\u56FE\uFF09",
          onClick: handleStartMoveClick
        }, [svgIcon("move", 11), "\u79FB\u5230\u522B\u5904"]) : null
      ]) : null;
      const pop = h("section", {
        className: `wf-card wf-composer-popover${composer.tweaksExpanded && composer.tweak.supported ? " is-tweaks-open" : ""}`,
        role: "dialog",
        "aria-label": composer.editId ? "\u7F16\u8F91\u6279\u6CE8" : "\u65B0\u5EFA\u6279\u6CE8",
        onPointerdown: (e) => e.stopPropagation(),
        onMousedown: (e) => e.stopPropagation(),
        onClick: (e) => e.stopPropagation()
      }, [
        headEl,
        showParentBar ? h("div", { className: "wf-parent-bar" }, [
          h(
            "span",
            { className: "mono", style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
            `<${target.tag}>${target.depthAdjusted > 0 ? ` (\u4E0A\u79FB ${target.depthAdjusted} \u5C42)` : ""}`
          ),
          h("div", { className: "wf-parent-btns" }, [
            h("button", {
              type: "button",
              className: "wf-mini-btn",
              disabled: !composer.targetEl.parentElement || composer.targetEl.parentElement === document.documentElement,
              onClick: stepParent
            }, [svgIcon("up", 11), "\u9009\u7236\u7EA7"]),
            h("button", {
              type: "button",
              className: "wf-mini-btn",
              disabled: composer.elStack.length <= 1,
              onClick: stepChild
            }, [svgIcon("down", 11), "\u56DE\u5B50\u7EA7"])
          ])
        ]) : null,
        tweakBar,
        isElement && !composer.tweak.supported && composer.tweak.disabledReason ? h("div", { className: "wf-tweak-disabled-hint", dataset: { wfTweakDisabledHint: "1" } }, composer.tweak.disabledReason) : null,
        buildTweakPanel(),
        target.kind === "text" && target.quote ? h("div", { className: "wf-quote-box" }, `\u300C${target.quote}\u300D`) : null,
        ta,
        fileInput,
        h("div", { className: "wf-attach-row" }, [
          h("button", {
            type: "button",
            className: "wf-mini-btn",
            onClick: () => fileInput.click()
          }, [svgIcon("image", 12), "\u4E0A\u4F20\u56FE\u7247"]),
          h("span", { className: "wf-attach-hint" }, "\u2318V \u7C98\u8D34 \xB7 PNG/JPG/WebP/GIF \u226410MB")
        ]),
        inlineError ? h("div", { className: "wf-inline-error", role: "alert" }, inlineError) : null,
        composer.attachments.length > 0 ? h("div", { className: "wf-thumbs" }, composer.attachments.map(
          (att, idx) => h("div", { className: `wf-thumb-item${att.missing ? " is-missing" : ""}` }, [
            createAttachmentThumbNode(att, 52),
            h("div", { className: "wf-thumb-name", title: att.filename }, att.filename),
            h("button", {
              type: "button",
              className: "wf-thumb-del",
              "aria-label": `\u79FB\u9664 ${att.filename}`,
              onClick: () => {
                composer.attachments.splice(idx, 1);
                render();
                notifyDirty();
              }
            }, "\xD7")
          ])
        )) : null,
        h("div", { className: "wf-comp-foot" }, [
          h("span", { style: { fontSize: "11px", color: "#71717a" } }, "\u2318/Ctrl+Enter \u4FDD\u5B58 \xB7 Enter \u6362\u884C"),
          h("div", { className: "wf-row-gap" }, [
            composer.editId && onDelete ? h("button", {
              type: "button",
              className: "wf-btn wf-btn-danger",
              onClick: () => {
                const delId = composer.editId;
                const candId = composer.candidateId;
                close();
                onDelete(delId, candId);
              }
            }, "\u5220\u9664") : null,
            h("button", { type: "button", className: "wf-btn", onClick: close }, "\u53D6\u6D88"),
            h("button", {
              type: "button",
              className: "wf-btn wf-btn-accent",
              dataset: { wfSaveNote: "1" },
              onClick: submit
            }, composer.editId ? "\u66F4\u65B0\u6279\u6CE8" : "\u4FDD\u5B58\u6279\u6CE8")
          ])
        ])
      ]);
      attachHeaderDrag(headEl, pop);
      composerRoot.appendChild(pop);
      const rect = pop.getBoundingClientRect();
      if (composer.pos) {
        const left = clamp(composer.pos.left, 8, Math.max(8, window.innerWidth - rect.width - 8));
        const top = clamp(composer.pos.top, 8, Math.max(8, window.innerHeight - rect.height - 8));
        pop.style.left = `${Math.round(left)}px`;
        pop.style.top = `${Math.round(top)}px`;
      } else {
        let targetRect = null;
        if (composer.targetEl && composer.targetEl.isConnected) {
          const r = composer.targetEl.getBoundingClientRect();
          if (r.width > 0 || r.height > 0) targetRect = r;
        }
        if (!targetRect && composer.tweak && composer.tweak.ghostRect) {
          const g = composer.tweak.ghostRect;
          const left = g.isFixed ? g.viewportLeft : g.x - window.scrollX;
          const top = g.isFixed ? g.viewportTop : g.y - window.scrollY;
          targetRect = { left, top, right: left + g.w, bottom: top + g.h, width: g.w, height: g.h };
        } else if (!targetRect && target && target.rect && (target.rect.w > 0 || target.rect.h > 0)) {
          targetRect = {
            left: target.rect.x,
            top: target.rect.y,
            right: target.rect.x + target.rect.w,
            bottom: target.rect.y + target.rect.h,
            width: target.rect.w,
            height: target.rect.h
          };
        }
        const popupRect = findPopupRect(composer.targetEl);
        const pos = computeAvoidancePosition(rect, targetRect, popupRect, composer.anchorPoint);
        pop.style.left = `${pos.left}px`;
        pop.style.top = `${pos.top}px`;
      }
    }
    return { open, close, getComposer, isDirty, focusInput, render, restoreDraftDisplay, detachDeletedHiddenRecord };
  }

  // src/ui/move-card.mjs
  function attachmentIdsSig2(list) {
    return (list || []).map((a) => `${a.clientId}:${a.missing ? 1 : 0}`).join("|");
  }
  function clamp2(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }
  function computeCardPosition(cardRect, destRect, sourceRect, anchorPoint) {
    const w = cardRect.width;
    const hVal = cardRect.height;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const bottomLimit = Math.max(margin + hVal, vh - 74);
    const primary = destRect || sourceRect;
    if (!primary) {
      const pt = anchorPoint || { x: vw / 2, y: Math.min(220, vh * 0.3) };
      return {
        left: Math.round(clamp2(pt.x - w / 2, margin, Math.max(margin, vw - w - margin))),
        top: Math.round(clamp2(pt.y + 8, margin, Math.max(margin, bottomLimit - hVal)))
      };
    }
    const slots = [
      [primary.left, primary.bottom + 14],
      [primary.left - w - 16, primary.top],
      [primary.right + 16, primary.top],
      [primary.left, primary.top - hVal - 14],
      [margin, margin],
      [vw - w - margin, bottomLimit - hVal]
    ];
    const overlapArea = (x, y, q) => {
      if (!q) return 0;
      const ox = Math.max(0, Math.min(x + w, q.right + 8) - Math.max(x, q.left - 8));
      const oy = Math.max(0, Math.min(y + hVal, q.bottom + 8) - Math.max(y, q.top - 8));
      return ox * oy;
    };
    let best = null;
    for (const [rawX, rawY] of slots) {
      const x = clamp2(rawX, margin, Math.max(margin, vw - w - margin));
      const y = clamp2(rawY, margin, Math.max(margin, bottomLimit - hVal));
      const score = 2 * overlapArea(x, y, primary) + overlapArea(x, y, sourceRect);
      if (!best || score < best.score) {
        best = { left: Math.round(x), top: Math.round(y), score };
      }
    }
    return { left: best.left, top: best.top };
  }
  function snapshotToRect(snap, liveEl) {
    if (liveEl && liveEl.isConnected && typeof liveEl.getBoundingClientRect === "function") {
      const r = liveEl.getBoundingClientRect();
      if (r.width > 0 || r.height > 0) return r;
    }
    if (snap && snap.rect && (snap.rect.w > 0 || snap.rect.h > 0)) {
      const sx = snap.scroll && Number.isFinite(snap.scroll.x) ? snap.scroll.x - window.scrollX : 0;
      const sy = snap.scroll && Number.isFinite(snap.scroll.y) ? snap.scroll.y - window.scrollY : 0;
      const left = snap.rect.x + sx;
      const top = snap.rect.y + sy;
      return {
        left,
        top,
        right: left + snap.rect.w,
        bottom: top + snap.rect.h,
        width: snap.rect.w,
        height: snap.rect.h
      };
    }
    return null;
  }
  function createMoveCardController(ctx) {
    const {
      shadow,
      dragShieldEl,
      onSave,
      onDelete,
      onOpen,
      onClose,
      onDirtyChange,
      onVisualChange
    } = ctx;
    const root = h("div");
    shadow.appendChild(root);
    let card = null;
    let inlineError = null;
    let lastReportedDirty = false;
    let activeDragCleanup = null;
    let focusRaf = 0;
    function cancelPendingFocus() {
      if (focusRaf) {
        cancelAnimationFrame(focusRaf);
        focusRaf = 0;
      }
    }
    function cleanupDrag() {
      if (activeDragCleanup) {
        activeDragCleanup();
        activeDragCleanup = null;
      }
    }
    function getCard() {
      return card;
    }
    function isDirty() {
      if (!card) return false;
      if (card.editId) {
        return card.comment !== card.initialComment || card.relation !== card.initialRelation || attachmentIdsSig2(card.attachments) !== card.initialAttSig;
      }
      return true;
    }
    function notifyDirty() {
      const dirty = isDirty();
      if (dirty !== lastReportedDirty) {
        lastReportedDirty = dirty;
        if (onDirtyChange) onDirtyChange(dirty, Boolean(card));
      } else if (!card && onDirtyChange) {
        onDirtyChange(false, false);
      }
    }
    function open(opts) {
      if (onOpen) onOpen();
      cancelPendingFocus();
      cleanupDrag();
      inlineError = null;
      const isArea = opts.destSnapshot && opts.destSnapshot.kind === "area";
      const initialRelation = isArea ? "to-area" : ["before", "after", "inside"].includes(opts.relation) ? opts.relation : "before";
      const initialComment = typeof opts.comment === "string" ? opts.comment : "";
      const initialAttachments = Array.isArray(opts.attachments) ? opts.attachments.map((a) => ({ ...a })) : [];
      card = {
        editId: opts.editId || null,
        candidateId: opts.candidateId || null,
        sourceSnapshot: opts.sourceSnapshot,
        sourceEl: opts.sourceEl || null,
        destSnapshot: opts.destSnapshot,
        destEl: opts.destEl || null,
        isArea,
        relation: initialRelation,
        comment: initialComment,
        attachments: initialAttachments,
        initialRelation,
        initialComment,
        initialAttSig: attachmentIdsSig2(initialAttachments),
        anchorPoint: opts.anchorPoint || null,
        pos: null
      };
      render();
      notifyDirty();
      if (onVisualChange) onVisualChange();
      if (opts.autoFocus !== false) {
        const openedCard = card;
        focusRaf = requestAnimationFrame(() => {
          focusRaf = 0;
          if (card !== openedCard) return;
          const inp = root.querySelector('[data-wf-move-comment="1"]');
          if (inp) inp.focus({ preventScroll: true });
        });
      }
    }
    function focusInput() {
      const inp = root.querySelector('[data-wf-move-comment="1"]');
      if (inp) inp.focus({ preventScroll: true });
    }
    function close() {
      cancelPendingFocus();
      cleanupDrag();
      if (!card) return;
      card = null;
      inlineError = null;
      root.textContent = "";
      lastReportedDirty = false;
      if (onDirtyChange) onDirtyChange(false, false);
      if (onVisualChange) onVisualChange();
      if (onClose) onClose();
    }
    function submit() {
      if (!card) return;
      const missingAtts = (card.attachments || []).filter((a) => a.missing);
      if (missingAtts.length > 0) {
        inlineError = "\u5B58\u5728\u5237\u65B0\u540E\u4E22\u5931\u7684\u56FE\u7247\u5360\u4F4D\uFF0C\u8BF7\u5148\u79FB\u9664\u540E\u518D\u4FDD\u5B58";
        render();
        return;
      }
      const validAtts = (card.attachments || []).filter((a) => !a.missing && a.dataBase64).map((a) => ({
        clientId: a.clientId,
        filename: a.filename,
        mime: a.mime,
        bytes: a.bytes,
        dataBase64: a.dataBase64
      }));
      const target = buildMoveTarget({
        sourceSnapshot: card.sourceSnapshot,
        destSnapshot: card.destSnapshot,
        relation: card.relation
      });
      const payload = {
        editId: card.editId,
        candidateId: card.candidateId,
        target,
        sourceEl: card.sourceEl,
        destEl: card.destEl,
        comment: card.comment.trim(),
        attachments: validAtts
      };
      cancelPendingFocus();
      cleanupDrag();
      card = null;
      inlineError = null;
      root.textContent = "";
      lastReportedDirty = false;
      if (onDirtyChange) onDirtyChange(false, false);
      if (onVisualChange) onVisualChange();
      onSave(payload);
    }
    function attachHeaderDrag(headEl, popEl) {
      headEl.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        if (e.target && typeof e.target.closest === "function" && e.target.closest("button")) return;
        e.preventDefault();
        e.stopPropagation();
        cleanupDrag();
        const rect = popEl.getBoundingClientRect();
        const startX = e.clientX;
        const startY = e.clientY;
        const origLeft = rect.left;
        const origTop = rect.top;
        const pointerId = e.pointerId;
        let cleaned = false;
        if (dragShieldEl) dragShieldEl.hidden = false;
        try {
          if (typeof headEl.setPointerCapture === "function" && Number.isFinite(pointerId)) {
            headEl.setPointerCapture(pointerId);
          }
        } catch {
        }
        const onMove = (ev) => {
          if (Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) return;
          const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
          const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
          const left = clamp2(origLeft + (ev.clientX - startX), 8, maxLeft);
          const top = clamp2(origTop + (ev.clientY - startY), 8, maxTop);
          if (card) card.pos = { left: Math.round(left), top: Math.round(top) };
          popEl.style.left = `${Math.round(left)}px`;
          popEl.style.top = `${Math.round(top)}px`;
        };
        const onEnd = (ev) => {
          if (ev && ev.type !== "blur" && Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) {
            return;
          }
          cleanup();
        };
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          if (dragShieldEl) dragShieldEl.hidden = true;
          window.removeEventListener("pointermove", onMove, true);
          window.removeEventListener("pointerup", onEnd, true);
          window.removeEventListener("pointercancel", onEnd, true);
          window.removeEventListener("blur", onEnd);
          try {
            if (typeof headEl.releasePointerCapture === "function" && Number.isFinite(pointerId)) {
              if (typeof headEl.hasPointerCapture !== "function" || headEl.hasPointerCapture(pointerId)) {
                headEl.releasePointerCapture(pointerId);
              }
            }
          } catch {
          }
          if (activeDragCleanup === cleanup) activeDragCleanup = null;
        };
        activeDragCleanup = cleanup;
        window.addEventListener("pointermove", onMove, true);
        window.addEventListener("pointerup", onEnd, true);
        window.addEventListener("pointercancel", onEnd, true);
        window.addEventListener("blur", onEnd);
      });
    }
    function render() {
      cleanupDrag();
      root.textContent = "";
      if (!card) return;
      const headEl = h("div", {
        className: "wf-comp-head is-draggable",
        dataset: { wfMoveCardDrag: "1" },
        title: "\u62D6\u52A8\u79FB\u4F4D"
      }, [
        h("div", { className: "wf-comp-target" }, [
          h("span", { className: "wf-comp-grip", "aria-hidden": "true" }, svgIcon("grip", 13)),
          h("span", { className: "wf-kind-pill" }, "\u79FB\u52A8\u4F4D\u7F6E"),
          h("span", { className: "wf-selector-text" }, "\u96F6\u6539\u5199\u9875\u9762\u7ED3\u6784\uFF0C\u4EC5\u8BB0\u5F55\u79FB\u52A8\u610F\u56FE")
        ]),
        h("button", {
          type: "button",
          className: "wf-icon-btn",
          "aria-label": "\u5173\u95ED\u79FB\u52A8\u786E\u8BA4\u5361",
          onClick: close
        }, svgIcon("close", 14))
      ]);
      const relOptions = card.isArea ? ["to-area"] : ["before", "after", "inside"];
      const relSeg = h("div", {
        className: "wf-move-rels",
        role: "group",
        "aria-label": "\u76EE\u6807\u4F4D\u7F6E\u5173\u7CFB"
      }, relOptions.map((rel) => h("button", {
        type: "button",
        className: "wf-move-rel-btn",
        dataset: { wfMoveRel: rel },
        "aria-pressed": String(card.relation === rel),
        onClick: () => {
          card.relation = rel;
          render();
          notifyDirty();
          if (onVisualChange) onVisualChange();
        }
      }, MOVE_RELATION_LABELS[rel])));
      const routeRow = h("div", { className: "wf-move-route" }, [
        h("span", { className: "wf-move-chip", title: describeTargetShort(card.sourceSnapshot) }, describeTargetShort(card.sourceSnapshot)),
        h("span", { className: "wf-move-arrow", "aria-hidden": "true" }, svgIcon("arrowRight", 13)),
        h("span", { className: "wf-move-chip", title: describeTargetShort(card.destSnapshot) }, describeTargetShort(card.destSnapshot))
      ]);
      const commentInput = h("input", {
        type: "text",
        className: "wf-input",
        dataset: { wfMoveComment: "1" },
        placeholder: "\u8865\u5145\u79FB\u52A8\u539F\u56E0\uFF08\u53EF\u9009\uFF0C\u53EF\u7559\u7A7A\u76F4\u63A5\u4FDD\u5B58\uFF09...",
        value: card.comment,
        onInput: (e) => {
          card.comment = e.target.value;
          notifyDirty();
        },
        onKeydown: (e) => {
          if (isImeEvent(e)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }
      });
      const pop = h("section", {
        className: "wf-card wf-move-card",
        role: "dialog",
        "aria-label": card.editId ? "\u7F16\u8F91\u79FB\u52A8\u610F\u56FE" : "\u786E\u8BA4\u79FB\u52A8\u610F\u56FE",
        dataset: { wfMoveCard: "1" },
        onPointerdown: (e) => e.stopPropagation(),
        onMousedown: (e) => e.stopPropagation(),
        onClick: (e) => e.stopPropagation()
      }, [
        headEl,
        relSeg,
        routeRow,
        h("div", { style: { display: "flex", marginBottom: "8px" } }, commentInput),
        inlineError ? h("div", { className: "wf-inline-error", role: "alert" }, inlineError) : null,
        card.attachments && card.attachments.length > 0 ? h("div", { className: "wf-thumbs", style: { marginBottom: "8px" } }, card.attachments.map(
          (att, idx) => h("div", { className: `wf-thumb-item${att.missing ? " is-missing" : ""}` }, [
            createAttachmentThumbNode(att, 42),
            h("div", { className: "wf-thumb-name", title: att.filename }, att.filename),
            h("button", {
              type: "button",
              className: "wf-thumb-del",
              "aria-label": `\u79FB\u9664 ${att.filename}`,
              onClick: () => {
                card.attachments.splice(idx, 1);
                inlineError = null;
                render();
                notifyDirty();
              }
            }, "\xD7")
          ])
        )) : null,
        h("div", { className: "wf-comp-foot" }, [
          h("span", { style: { fontSize: "11px", color: "#71717a" } }, "Enter \u4FDD\u5B58 \xB7 Esc \u53D6\u6D88"),
          h("div", { className: "wf-row-gap" }, [
            card.editId && onDelete ? h("button", {
              type: "button",
              className: "wf-btn wf-btn-danger",
              onClick: () => {
                const delId = card.editId;
                const candId = card.candidateId;
                close();
                onDelete(delId, candId);
              }
            }, "\u5220\u9664") : null,
            h("button", { type: "button", className: "wf-btn", onClick: close }, "\u53D6\u6D88"),
            h("button", {
              type: "button",
              className: "wf-btn wf-btn-accent",
              dataset: { wfSaveMove: "1" },
              onClick: submit
            }, card.editId ? "\u66F4\u65B0\u79FB\u52A8" : "\u4FDD\u5B58\u79FB\u52A8")
          ])
        ])
      ]);
      attachHeaderDrag(headEl, pop);
      root.appendChild(pop);
      const rect = pop.getBoundingClientRect();
      if (card.pos) {
        const left = clamp2(card.pos.left, 8, Math.max(8, window.innerWidth - rect.width - 8));
        const top = clamp2(card.pos.top, 8, Math.max(8, window.innerHeight - rect.height - 8));
        pop.style.left = `${Math.round(left)}px`;
        pop.style.top = `${Math.round(top)}px`;
      } else {
        const dstRect = snapshotToRect(card.destSnapshot, card.destEl);
        const srcRect = snapshotToRect(card.sourceSnapshot, card.sourceEl);
        const pos = computeCardPosition(rect, dstRect, srcRect, card.anchorPoint);
        pop.style.left = `${pos.left}px`;
        pop.style.top = `${pos.top}px`;
      }
    }
    return { open, close, getCard, isDirty, focusInput, render };
  }

  // src/runtime/capture.mjs
  var SVG_NS = "http://www.w3.org/2000/svg";
  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== void 0 && v !== null) el.setAttribute(k, String(v));
    }
    return el;
  }
  function rectFromSnapshot(snap, liveEl) {
    if (liveEl && liveEl.isConnected && typeof liveEl.getBoundingClientRect === "function") {
      const r = liveEl.getBoundingClientRect();
      if (r.width > 0 || r.height > 0) {
        return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
      }
    }
    if (snap && snap.rect && (snap.rect.w > 0 || snap.rect.h > 0)) {
      const sx = snap.scroll && Number.isFinite(snap.scroll.x) ? snap.scroll.x - window.scrollX : 0;
      const sy = snap.scroll && Number.isFinite(snap.scroll.y) ? snap.scroll.y - window.scrollY : 0;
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
      kind: "area",
      precision: "area",
      rect: {
        x: Math.round(point.x - w / 2),
        y: Math.round(point.y - hVal / 2),
        w,
        h: hVal
      },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) }
    };
  }
  function createCaptureEngine(ctx) {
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
      onToast
    } = ctx;
    const moveSvg = svgEl("svg", { class: "wf-move-svg", "aria-hidden": "true" });
    const svgDefs = svgEl("defs");
    const marker = svgEl("marker", {
      id: "wf-move-arrow",
      viewBox: "0 0 10 10",
      refX: "7",
      refY: "5",
      markerWidth: "6",
      markerHeight: "6",
      orient: "auto-start-reverse"
    });
    marker.appendChild(svgEl("path", { d: "M 0 1 L 10 5 L 0 9 z", fill: "#2563eb" }));
    svgDefs.appendChild(marker);
    const svgLayerGroup = svgEl("g");
    moveSvg.appendChild(svgDefs);
    moveSvg.appendChild(svgLayerGroup);
    const pinsLayer = h("div", { className: "wf-pins-layer" });
    const hoverBox = h("div", { className: "wf-hover-box", hidden: true }, [
      h("span", { className: "wf-hover-label" })
    ]);
    const hoverLabel = hoverBox.firstChild;
    const captureMask = h("div", { className: "wf-capture-mask", hidden: true });
    const areaRectEl = h("div", { className: "wf-area-rect", hidden: true }, [
      h("span", { className: "wf-area-dim" })
    ]);
    const areaDimEl = areaRectEl.firstChild;
    stage.append(moveSvg, pinsLayer, hoverBox, captureMask, areaRectEl);
    const liveElements = /* @__PURE__ */ new Map();
    const moveElements = /* @__PURE__ */ new Map();
    let currentHoveredEl = null;
    let lastPointer = null;
    let dragStart = null;
    let pendingMoveSource = null;
    let moveDragging = false;
    let moveHoverDest = null;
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
      captureMask.classList.remove("is-area");
      try {
        if (typeof captureMask.setPointerCapture === "function" && Number.isFinite(pointerId)) {
          captureMask.setPointerCapture(pointerId);
        }
      } catch {
      }
      const onWinEnd = (ev) => {
        if (ev && Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) return;
        schedulePendingMaskRelease();
      };
      const onWinMouseUp = () => schedulePendingMaskRelease();
      const onWinBlur = () => finishPendingMaskRelease();
      window.addEventListener("pointerup", onWinEnd, true);
      window.addEventListener("pointercancel", onWinEnd, true);
      window.addEventListener("mouseup", onWinMouseUp, true);
      window.addEventListener("blur", onWinBlur);
      releaseWindowCleanup = () => {
        window.removeEventListener("pointerup", onWinEnd, true);
        window.removeEventListener("pointercancel", onWinEnd, true);
        window.removeEventListener("mouseup", onWinMouseUp, true);
        window.removeEventListener("blur", onWinBlur);
        try {
          if (typeof captureMask.releasePointerCapture === "function" && Number.isFinite(pointerId)) {
            if (typeof captureMask.hasPointerCapture !== "function" || captureMask.hasPointerCapture(pointerId)) {
              captureMask.releasePointerCapture(pointerId);
            }
          }
        } catch {
        }
      };
    }
    function armAltClickSwallow(pointerId) {
      if (altClickSwallowCleanup) altClickSwallowCleanup();
      let timer = 0;
      const stopAll = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof ev.stopImmediatePropagation === "function") ev.stopImmediatePropagation();
      };
      const cleanup = () => {
        clearTimeout(timer);
        window.removeEventListener("mousedown", stopAll, true);
        window.removeEventListener("pointerup", onEnd, true);
        window.removeEventListener("pointercancel", onEnd, true);
        window.removeEventListener("mouseup", onMouseUp, true);
        window.removeEventListener("click", onClick, true);
        window.removeEventListener("blur", cleanup);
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
      window.addEventListener("mousedown", stopAll, true);
      window.addEventListener("pointerup", onEnd, true);
      window.addEventListener("pointercancel", onEnd, true);
      window.addEventListener("mouseup", onMouseUp, true);
      window.addEventListener("click", onClick, true);
      window.addEventListener("blur", cleanup);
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
      const tag = (el.tagName || "").toUpperCase();
      if (tag === "HTML" || tag === "BODY") return true;
      return false;
    }
    function showHoverForElement(el, prefixText = "") {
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
      hoverLabel.textContent = `${prefixText}${tag}${snippet ? ` \xB7 ${snippet}` : ""}${fallback ? " [\u533A\u57DF\u964D\u7EA7]" : ""}`;
      hoverLabel.style.top = r.top < 28 ? `${Math.round(r.height) + 2}px` : "-24px";
    }
    function showHoverForRect(r, labelText) {
      if (!r || r.w <= 0 && r.h <= 0) {
        hideHoverBox();
        return;
      }
      hoverBox.hidden = false;
      hoverBox.style.left = `${Math.round(r.x)}px`;
      hoverBox.style.top = `${Math.round(r.y)}px`;
      hoverBox.style.width = `${Math.round(r.w)}px`;
      hoverBox.style.height = `${Math.round(r.h)}px`;
      hoverLabel.textContent = labelText || "";
      hoverLabel.style.top = r.y < 28 ? `${Math.round(r.h) + 2}px` : "-24px";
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
    function setPendingMoveSource({ el, snapshot, comment = "", attachments = [] }) {
      pendingMoveSource = {
        el,
        snapshot,
        comment,
        attachments: Array.isArray(attachments) ? attachments.map((a) => ({ ...a })) : [],
        dragOrigin: null
      };
      moveDragging = false;
      moveHoverDest = null;
      scheduleRenderPins();
    }
    function syncMaskVisibility() {
      const tool = getTool();
      if (tool === "element" || tool === "move-pick-source" || tool === "move-pick-dest") {
        if (pendingMaskRelease) finishPendingMaskRelease();
        captureMask.hidden = false;
        captureMask.classList.remove("is-area");
        areaRectEl.hidden = true;
        if (tool !== "move-pick-dest" && tool !== "move-pick-source") {
          clearPendingMove();
        } else if (tool === "move-pick-source") {
          pendingMoveSource = null;
          moveDragging = false;
          moveHoverDest = null;
        }
        scheduleRenderPins();
      } else if (tool === "area") {
        if (pendingMaskRelease) finishPendingMaskRelease();
        captureMask.hidden = false;
        captureMask.classList.add("is-area");
        clearPendingMove();
        hideHoverBox();
      } else {
        if (!pendingMaskRelease) {
          captureMask.hidden = true;
        }
        captureMask.classList.remove("is-area");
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
        setTool("browse");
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
          y: snapshot.rect.y + snapshot.rect.h + 8
        }
      });
      return true;
    }
    function finalizeMoveDestination(point, pointerId) {
      if (!pendingMoveSource) return false;
      const rawEl = probeElementAt(point.x, point.y);
      const promoted = rawEl ? promoteDecorativeTarget(rawEl) || rawEl : null;
      let destEl = null;
      let destSnapshot = null;
      if (!promoted || isEmptyBackgroundElement(promoted) || isRegionFallbackElement(promoted)) {
        if (promoted && pendingMoveSource.el) {
          const check = isInvalidMovePair(pendingMoveSource.el, promoted);
          if (check.invalid) {
            onToast(check.reason);
            if (getTool() !== "move-pick-dest") setTool("move-pick-dest");
            return false;
          }
        }
        destEl = null;
        destSnapshot = makeEmptyAreaTarget(point);
      } else {
        const check = isInvalidMovePair(pendingMoveSource.el, promoted);
        if (check.invalid) {
          onToast(check.reason);
          if (getTool() !== "move-pick-dest") setTool("move-pick-dest");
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
      setTool("browse");
      schedulePendingMaskRelease();
      if (onCompleteMove) {
        onCompleteMove({
          sourceEl: src.el,
          sourceSnapshot: src.snapshot,
          destEl,
          destSnapshot,
          comment: src.comment || "",
          attachments: src.attachments || [],
          anchorPoint: { x: point.x, y: point.y + 12 }
        });
      }
      scheduleRenderPins();
      return true;
    }
    function triggerBrowseAltX() {
      if (getTool() !== "browse" || !isBrowseCaptureEnabled()) return false;
      if (isImeEvent(null) || isEventInEditable(null)) return false;
      if (!lastPointer) {
        onToast("\u8BF7\u5148\u5C06\u9F20\u6807\u505C\u5728\u76EE\u6807\u5143\u7D20\u4E0A\u518D\u6309 Alt+X");
        return false;
      }
      return captureElementAtPoint({ x: lastPointer.x, y: lastPointer.y }, { autoFocus: false, viaMask: false });
    }
    window.addEventListener("pointermove", (e) => {
      lastPointer = { x: e.clientX, y: e.clientY };
    }, { capture: true, passive: true });
    window.addEventListener("mousemove", (e) => {
      lastPointer = { x: e.clientX, y: e.clientY };
    }, { capture: true, passive: true });
    window.addEventListener("keydown", (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.code !== "KeyX") return;
      if (getTool() !== "browse" || !isBrowseCaptureEnabled()) return;
      if (isImeEvent(e) || isEventInEditable(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
      triggerBrowseAltX();
    }, true);
    window.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (getTool() !== "browse" || !isBrowseCaptureEnabled()) return;
      if (isImeEvent(e) || isEventInEditable(e)) return;
      if (e.target && (e.target === host || host.contains(e.target))) return;
      if (typeof e.composedPath === "function" && e.composedPath().includes(host)) return;
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
      lastPointer = { x: e.clientX, y: e.clientY };
      armAltClickSwallow(e.pointerId);
      captureElementAtPoint({ x: e.clientX, y: e.clientY }, { autoFocus: false, viaMask: false });
    }, true);
    function onMaskPointer(type, handle) {
      captureMask.addEventListener(type, handle);
      window.addEventListener(type, (event) => {
        if (captureMask.hidden || event.composedPath().includes(stage)) return;
        if (!topLayer.isCaptureInert() && !topLayer.isBridgedPick(event)) return;
        event.stopPropagation();
        handle(event);
      }, true);
    }
    onMaskPointer("pointermove", (e) => {
      const tool = getTool();
      lastPointer = { x: e.clientX, y: e.clientY };
      if (tool === "element") {
        const rawEl = probeElementAt(e.clientX, e.clientY);
        const promoted = promoteDecorativeTarget(rawEl);
        currentHoveredEl = promoted;
        if (promoted) showHoverForElement(promoted);
        else hideHoverBox();
      } else if (tool === "move-pick-source") {
        if (pendingMoveSource && pendingMoveSource.dragOrigin) {
          const dist = Math.hypot(e.clientX - pendingMoveSource.dragOrigin.x, e.clientY - pendingMoveSource.dragOrigin.y);
          if (dist >= 8) moveDragging = true;
        }
        const rawEl = probeElementAt(e.clientX, e.clientY);
        const promoted = promoteDecorativeTarget(rawEl) || rawEl;
        if (moveDragging && pendingMoveSource) {
          if (promoted && !isEmptyBackgroundElement(promoted) && !isInvalidMovePair(pendingMoveSource.el, promoted).invalid) {
            moveHoverDest = { el: promoted, snapshot: snapshotElement(promoted, lastPointer, 0), point: lastPointer };
            showHoverForElement(promoted, "\u843D\u70B9\uFF1A");
          } else {
            moveHoverDest = { el: null, snapshot: null, point: lastPointer };
            hideHoverBox();
          }
          scheduleRenderPins();
        } else if (promoted && !isEmptyBackgroundElement(promoted)) {
          showHoverForElement(promoted, "\u79FB\u52A8\u6E90\uFF1A");
        } else {
          hideHoverBox();
        }
      } else if (tool === "move-pick-dest" && pendingMoveSource) {
        const rawEl = probeElementAt(e.clientX, e.clientY);
        const promoted = promoteDecorativeTarget(rawEl) || rawEl;
        if (promoted && !isEmptyBackgroundElement(promoted) && !isInvalidMovePair(pendingMoveSource.el, promoted).invalid) {
          moveHoverDest = { el: promoted, snapshot: snapshotElement(promoted, lastPointer, 0), point: lastPointer };
          showHoverForElement(promoted, "\u843D\u70B9\uFF1A");
        } else {
          moveHoverDest = { el: null, snapshot: null, point: lastPointer };
          hideHoverBox();
        }
        scheduleRenderPins();
      } else if (tool === "area" && dragStart) {
        const x = Math.min(dragStart.x, e.clientX);
        const y = Math.min(dragStart.y, e.clientY);
        const w = Math.abs(e.clientX - dragStart.x);
        const hVal = Math.abs(e.clientY - dragStart.y);
        areaRectEl.hidden = false;
        areaRectEl.style.left = `${Math.round(x)}px`;
        areaRectEl.style.top = `${Math.round(y)}px`;
        areaRectEl.style.width = `${Math.round(w)}px`;
        areaRectEl.style.height = `${Math.round(hVal)}px`;
        areaDimEl.textContent = `${Math.round(w)} \xD7 ${Math.round(hVal)} px`;
      }
    });
    onMaskPointer("pointerdown", (e) => {
      if (e.button !== 0) return;
      const tool = getTool();
      if (tool === "element") {
        e.preventDefault();
        e.stopPropagation();
        captureElementAtPoint({ x: e.clientX, y: e.clientY }, {
          autoFocus: true,
          viaMask: true,
          pointerId: topLayer.isBridgedPick(e) ? void 0 : e.pointerId
        });
      } else if (tool === "move-pick-source") {
        e.preventDefault();
        e.stopPropagation();
        const rawEl = probeElementAt(e.clientX, e.clientY);
        const sourceEl = promoteDecorativeTarget(rawEl) || rawEl;
        if (!sourceEl || isEmptyBackgroundElement(sourceEl)) {
          onToast("\u8BF7\u70B9\u51FB\u6216\u6309\u4F4F\u4E00\u4E2A\u5177\u4F53\u7684\u9875\u9762\u5143\u7D20\u4F5C\u4E3A\u79FB\u52A8\u6E90");
          return;
        }
        if (isRegionFallbackElement(sourceEl)) {
          onToast("\u8DE8\u6E90\u6846\u67B6\u3001\u753B\u5E03\u6216\u5C01\u95ED\u7EC4\u4EF6\u4E0D\u652F\u6301\u5143\u7D20\u79FB\u52A8\u6807\u6CE8\uFF0C\u53EF\u7528\u6846\u9009\u6279\u6CE8");
          return;
        }
        const pt = { x: e.clientX, y: e.clientY };
        pendingMoveSource = {
          el: sourceEl,
          snapshot: snapshotElement(sourceEl, pt, 0),
          comment: "",
          dragOrigin: pt
        };
        moveDragging = false;
        moveHoverDest = { el: null, snapshot: null, point: pt };
        scheduleRenderPins();
      } else if (tool === "move-pick-dest") {
        e.preventDefault();
        e.stopPropagation();
        finalizeMoveDestination({ x: e.clientX, y: e.clientY }, topLayer.isBridgedPick(e) ? void 0 : e.pointerId);
      } else if (tool === "area") {
        e.preventDefault();
        e.stopPropagation();
        dragStart = { x: e.clientX, y: e.clientY };
        areaRectEl.hidden = true;
      }
    });
    onMaskPointer("pointerup", (e) => {
      if (pendingMaskRelease) {
        e.preventDefault();
        e.stopPropagation();
        schedulePendingMaskRelease();
        return;
      }
      const tool = getTool();
      if (tool === "move-pick-source" && pendingMoveSource) {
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
          setTool("move-pick-dest");
          scheduleRenderPins();
        }
        return;
      }
      if (tool !== "area" || !dragStart) return;
      e.preventDefault();
      e.stopPropagation();
      const x = Math.min(dragStart.x, e.clientX);
      const y = Math.min(dragStart.y, e.clientY);
      const w = Math.abs(e.clientX - dragStart.x);
      const hVal = Math.abs(e.clientY - dragStart.y);
      dragStart = null;
      areaRectEl.hidden = true;
      if (w < 8 || hVal < 8) {
        onToast("\u6846\u9009\u533A\u57DF\u8FC7\u5C0F\uFF0C\u8BF7\u6309\u4F4F\u5E76\u62D6\u52A8\u81F3\u5C11 8\xD78 px");
        return;
      }
      const target = {
        kind: "area",
        precision: "area",
        rect: { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(hVal) },
        scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) }
      };
      armPendingMaskRelease(e.pointerId);
      setTool("browse");
      schedulePendingMaskRelease();
      onOpenNewComposer({
        target,
        targetEl: null,
        elStack: [],
        autoFocus: true,
        anchorPoint: { x: x + w / 2, y: y + hVal + 8 }
      });
    });
    for (const evType of ["mousedown", "mouseup", "click"]) {
      captureMask.addEventListener(evType, (e) => {
        if (!captureMask.hidden) {
          e.preventDefault();
          e.stopPropagation();
        }
      });
    }
    function handleTextSelectionCapture(e) {
      if (getTool() !== "text") return;
      if (e && e.target && (e.target === host || host.contains(e.target))) return;
      if (e && typeof e.composedPath === "function" && e.composedPath().includes(host)) return;
      if (isEventInEditable(e)) {
        onToast("\u51FA\u4E8E\u9690\u79C1\u4FDD\u62A4\uFF0C\u5212\u8BCD\u6279\u6CE8\u4E0D\u91C7\u96C6\u8868\u5355\u6216\u5BC6\u7801\u8F93\u5165\u6846\u5185\u5BB9");
        return;
      }
      const sel = window.getSelection ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      if (isInsideFormOrPassword(sel.anchorNode) || isInsideFormOrPassword(sel.focusNode)) {
        onToast("\u51FA\u4E8E\u9690\u79C1\u4FDD\u62A4\uFF0C\u5212\u8BCD\u6279\u6CE8\u4E0D\u91C7\u96C6\u8868\u5355\u6216\u5BC6\u7801\u8F93\u5165\u6846\u5185\u5BB9");
        return;
      }
      for (let i = 0; i < sel.rangeCount; i++) {
        const checkRange = sel.getRangeAt(i);
        if (rangeIntersectsFormOrEditable(checkRange)) {
          onToast("\u51FA\u4E8E\u9690\u79C1\u4FDD\u62A4\uFF0C\u5212\u8BCD\u6279\u6CE8\u4E0D\u91C7\u96C6\u8868\u5355\u6216\u5BC6\u7801\u8F93\u5165\u6846\u5185\u5BB9");
          return;
        }
      }
      const rawSel = sel.toString();
      const quote = rawSel.trim();
      if (!quote) return;
      const range = sel.getRangeAt(0);
      const commonEl = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
      if (!commonEl || host.contains(commonEl) || isInsideFormOrPassword(commonEl)) return;
      const r = range.getBoundingClientRect();
      let prefix = "";
      let suffix = "";
      try {
        const block = commonEl.closest ? commonEl.closest("p,li,td,th,article,section,div,blockquote") || commonEl : commonEl;
        const preRange = document.createRange();
        preRange.selectNodeContents(block);
        preRange.setEnd(range.startContainer, range.startOffset);
        const postRange = document.createRange();
        postRange.selectNodeContents(block);
        postRange.setStart(range.endContainer, range.endOffset);
        const leadWs = (rawSel.match(/^\s*/) || [""])[0];
        const trailWs = (rawSel.match(/\s*$/) || [""])[0];
        const preRaw = (extractSafeTextFromRange(block, preRange, host) + leadWs).replace(/\s+/g, " ").replace(/^\s+/, "");
        const postRaw = (trailWs + extractSafeTextFromRange(block, postRange, host)).replace(/\s+/g, " ").replace(/\s+$/, "");
        prefix = takeLastCodePoints(preRaw, 40);
        suffix = takeFirstCodePoints(postRaw, 40);
      } catch {
      }
      const target = {
        kind: "text",
        precision: "text",
        quote,
        prefix,
        suffix,
        containerLabel: findContainerLabel(commonEl),
        sourceRef: findSourceRef(commonEl),
        rect: {
          x: Math.round(r.left),
          y: Math.round(r.top),
          w: Math.round(r.width),
          h: Math.round(r.height)
        }
      };
      setTool("browse");
      onOpenNewComposer({
        target,
        targetEl: commonEl,
        elStack: [],
        autoFocus: true,
        anchorPoint: {
          x: r.left + r.width / 2,
          y: r.bottom + 8
        }
      });
    }
    document.addEventListener("mouseup", handleTextSelectionCapture, false);
    function resolveElementByHint(snap, live) {
      if (live && live.isConnected) return live;
      if (snap && snap.kind === "element" && snap.selectorHint) {
        try {
          const found = document.querySelector(snap.selectorHint);
          if (found && found !== host && !host.contains(found)) return found;
        } catch {
        }
      }
      return null;
    }
    function resolveAnchorElement(ann) {
      if (ann.target && ann.target.kind === "move") {
        const pair = moveElements.get(ann.id);
        const el = resolveElementByHint(ann.target.source, pair && pair.sourceEl);
        if (el) {
          moveElements.set(ann.id, { sourceEl: el, destEl: pair ? pair.destEl : null });
        }
        return el;
      }
      const live = liveElements.get(ann.id);
      if (live && live.isConnected) return live;
      if (ann.target && ann.target.kind === "element" && ann.target.selectorHint) {
        try {
          const found = document.querySelector(ann.target.selectorHint);
          if (found && found !== host && !host.contains(found)) {
            return found;
          }
        } catch {
        }
      }
      return null;
    }
    function resolveMoveDestElement(ann) {
      if (!ann || !ann.target || ann.target.kind !== "move" || ann.target.destination.kind !== "element") return null;
      const pair = moveElements.get(ann.id);
      const el = resolveElementByHint(ann.target.destination, pair && pair.destEl);
      if (el) {
        moveElements.set(ann.id, { sourceEl: pair ? pair.sourceEl : null, destEl: el });
      }
      return el;
    }
    function appendSvgMoveArt(srcRect, dstRect, relation, { live = false } = {}) {
      if (!srcRect || !dstRect) return;
      const color = "#2563eb";
      svgLayerGroup.appendChild(svgEl("rect", {
        x: Math.round(srcRect.left - 2),
        y: Math.round(srcRect.top - 2),
        width: Math.round(srcRect.width + 4),
        height: Math.round(srcRect.height + 4),
        rx: 6,
        fill: color,
        "fill-opacity": "0.05",
        stroke: color,
        "stroke-width": "1.6",
        "stroke-dasharray": "5 3"
      }));
      svgLayerGroup.appendChild(svgEl("rect", {
        x: Math.round(dstRect.left - 2),
        y: Math.round(dstRect.top - 2),
        width: Math.round(dstRect.width + 4),
        height: Math.round(dstRect.height + 4),
        rx: 6,
        fill: color,
        "fill-opacity": live ? "0.10" : "0.04",
        stroke: color,
        "stroke-width": "1.6"
      }));
      const geom = computeMoveCurveGeometry(srcRect, dstRect, relation);
      if (!geom) return;
      if (geom.guideLineD) {
        svgLayerGroup.appendChild(svgEl("path", {
          d: geom.guideLineD,
          stroke: color,
          "stroke-width": "3",
          "stroke-linecap": "round",
          fill: "none"
        }));
      }
      svgLayerGroup.appendChild(svgEl("path", {
        d: geom.pathD,
        stroke: "#ffffff",
        "stroke-width": "4",
        fill: "none"
      }));
      svgLayerGroup.appendChild(svgEl("path", {
        d: geom.pathD,
        stroke: color,
        "stroke-width": "2",
        "stroke-dasharray": "5 4",
        fill: "none",
        "marker-end": "url(#wf-move-arrow)",
        "data-wf-move-path": "1"
      }));
    }
    function renderSvgMoveGuides(list) {
      svgLayerGroup.textContent = "";
      if (pendingMoveSource && pendingMoveSource.el && pendingMoveSource.el.isConnected) {
        const srcRect = rectFromSnapshot(pendingMoveSource.snapshot, pendingMoveSource.el);
        if (srcRect) {
          if (moveHoverDest && moveHoverDest.el && moveHoverDest.el.isConnected) {
            const dstRect = rectFromSnapshot(moveHoverDest.snapshot, moveHoverDest.el);
            appendSvgMoveArt(srcRect, dstRect, "before", { live: true });
          } else if (lastPointer) {
            svgLayerGroup.appendChild(svgEl("rect", {
              x: Math.round(srcRect.left - 2),
              y: Math.round(srcRect.top - 2),
              width: Math.round(srcRect.width + 4),
              height: Math.round(srcRect.height + 4),
              rx: 6,
              fill: "#2563eb",
              "fill-opacity": "0.06",
              stroke: "#2563eb",
              "stroke-width": "1.8",
              "stroke-dasharray": "5 3"
            }));
            svgLayerGroup.appendChild(svgEl("path", {
              d: `M${Math.round(srcRect.left + srcRect.width / 2)} ${Math.round(srcRect.top + srcRect.height / 2)} L${Math.round(lastPointer.x)} ${Math.round(lastPointer.y)}`,
              stroke: "#2563eb",
              "stroke-width": "2",
              "stroke-dasharray": "5 4",
              fill: "none",
              "marker-end": "url(#wf-move-arrow)"
            }));
          }
        }
      }
      const activeCard = getActiveMoveCard();
      if (activeCard) {
        const srcRect = rectFromSnapshot(activeCard.sourceSnapshot, activeCard.sourceEl);
        const dstRect = rectFromSnapshot(activeCard.destSnapshot, activeCard.destEl);
        appendSvgMoveArt(srcRect, dstRect, activeCard.relation, { live: true });
      }
      for (const entry of list) {
        const ann = entry.ann;
        if (!ann.target || ann.target.kind !== "move") continue;
        if (activeCard && activeCard.editId === ann.id) continue;
        const srcEl = resolveAnchorElement(ann);
        const dstEl = resolveMoveDestElement(ann);
        const srcRect = rectFromSnapshot(ann.target.source, srcEl);
        const dstRect = rectFromSnapshot(ann.target.destination, dstEl);
        appendSvgMoveArt(srcRect, dstRect, ann.target.relation, { live: false });
      }
    }
    function renderPins() {
      pinsLayer.textContent = "";
      const list = getAnnotationsForPins();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const useConstructableStyles2 = getUseConstructableStyles();
      renderSvgMoveGuides(list);
      const hiddenItems = getHiddenPlaceholders();
      const hiddenRectById = /* @__PURE__ */ new Map();
      for (const item of hiddenItems) {
        const r = item.rect;
        if (!r) continue;
        if (!item.isDraft && item.id) hiddenRectById.set(item.id, r);
        if (r.x + r.w < -40 || r.x > vw + 40 || r.y + r.h < -40 || r.y > vh + 40) continue;
        pinsLayer.appendChild(h("div", {
          className: "wf-rescue-box",
          style: {
            left: `${Math.round(r.x)}px`,
            top: `${Math.round(r.y)}px`,
            width: `${Math.round(r.w)}px`,
            height: `${Math.round(r.h)}px`
          }
        }));
        const cx = Math.min(vw - 56, Math.max(56, r.x + r.w / 2));
        const cy = Math.min(vh - 20, Math.max(20, r.y + Math.min(r.h / 2, 24)));
        pinsLayer.appendChild(h("button", {
          type: "button",
          className: "wf-rescue-btn",
          dataset: { wfRestoreHidden: item.isDraft ? "draft" : item.id },
          title: `\u6062\u590D\u663E\u793A \xB7 ${item.label}`,
          style: { left: `${Math.round(cx)}px`, top: `${Math.round(cy)}px` },
          onPointerdown: (ev) => ev.stopPropagation(),
          onMousedown: (ev) => ev.stopPropagation(),
          onClick: (ev) => {
            ev.stopPropagation();
            if (onRestoreHiddenPlaceholder) onRestoreHiddenPlaceholder(item);
          }
        }, [svgIcon("undo", 11), "\u6062\u590D\u663E\u793A"]));
      }
      for (const entry of list) {
        const { ann, index } = entry;
        const t = ann.target;
        if (!t || t.kind === "page") continue;
        let px = null;
        let py = null;
        if (t.kind === "area" && t.rect) {
          const scrollX = t.scroll && Number.isFinite(t.scroll.x) ? t.scroll.x : 0;
          const scrollY = t.scroll && Number.isFinite(t.scroll.y) ? t.scroll.y : 0;
          const vx = t.rect.x + scrollX - window.scrollX;
          const vy = t.rect.y + scrollY - window.scrollY;
          if (vx + t.rect.w >= -40 && vx <= vw + 40 && vy + t.rect.h >= -40 && vy <= vh + 40) {
            pinsLayer.appendChild(h("div", {
              className: "wf-pin-area-box",
              style: {
                left: `${Math.round(vx)}px`,
                top: `${Math.round(vy)}px`,
                width: `${Math.round(t.rect.w)}px`,
                height: `${Math.round(t.rect.h)}px`
              }
            }));
            px = vx + t.rect.w;
            py = vy;
          }
        } else if (t.kind === "move") {
          const srcEl = resolveAnchorElement(ann);
          const srcRect = rectFromSnapshot(t.source, srcEl);
          if (srcRect) {
            px = srcRect.right - 8;
            py = srcRect.top + 8;
          }
        } else {
          const hiddenRect = hiddenRectById.get(ann.id);
          if (hiddenRect) {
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
        const attCount = typeof ann.attachmentsCount === "number" ? ann.attachmentsCount : ann.attachments ? ann.attachments.length : 0;
        const tipBodyText = ann.comment || (t.kind === "move" ? describeTargetShort(t) : ann.styleTweaks || ann.textOverride ? "\uFF08\u6837\u5F0F/\u6539\u5B57\u5FAE\u8C03\uFF09" : "\uFF08\u4EC5\u9644\u622A\u56FE\uFF09");
        const tipNode = h("div", {
          className: `wf-pin-tooltip${flipLeft ? " is-left" : ""}`,
          style: !useConstructableStyles2 && flipLeft ? { left: "auto", right: "32px" } : {}
        }, [
          h("div", { className: "wf-pin-tip-head" }, `#${index} \xB7 ${kindLabel(t.kind)} \xB7 ${describeTargetShort(t)}`),
          h("div", { className: "wf-pin-tip-body" }, tipBodyText),
          h("div", { className: "wf-pin-tip-foot" }, `${attCount > 0 ? `\u542B ${attCount} \u5F20\u56FE\u7247 \xB7 ` : ""}\u70B9\u51FB\u7F16\u8F91 / \u5220\u9664`)
        ]);
        const wrap = h("div", {
          className: "wf-pin-wrap",
          style: { left: `${Math.round(clampedX)}px`, top: `${Math.round(clampedY)}px` }
        }, [
          h("button", {
            type: "button",
            className: "wf-pin tabular",
            title: `\u6279\u6CE8 #${index}\uFF08\u70B9\u51FB\u7F16\u8F91\u6216\u5220\u9664\uFF09`,
            "aria-label": `\u6279\u6CE8 #${index}`,
            onPointerdown: (ev) => ev.stopPropagation(),
            onMousedown: (ev) => ev.stopPropagation(),
            onClick: (ev) => {
              ev.stopPropagation();
              onEditAnnotation(ann, { x: clampedX, y: clampedY + 14 });
            }
          }, String(index)),
          tipNode
        ]);
        if (!useConstructableStyles2) {
          wrap.addEventListener("mouseenter", () => {
            tipNode.style.opacity = "1";
            tipNode.style.visibility = "visible";
          });
          wrap.addEventListener("mouseleave", () => {
            tipNode.style.opacity = "0";
            tipNode.style.visibility = "hidden";
          });
          wrap.addEventListener("focusin", () => {
            tipNode.style.opacity = "1";
            tipNode.style.visibility = "visible";
          });
          wrap.addEventListener("focusout", () => {
            tipNode.style.opacity = "0";
            tipNode.style.visibility = "hidden";
          });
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
    window.addEventListener("scroll", scheduleRenderPins, true);
    window.addEventListener("resize", scheduleRenderPins);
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
        return el && el.isConnected ? el : null;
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
      resolveMoveDestElement
    };
  }

  // src/runtime/compare-frame.mjs
  function bootCompareFrame(config) {
    function isFrameActuallyVisible() {
      const frame = window.frameElement;
      const win = frame?.ownerDocument.defaultView;
      if (!win) return false;
      const style = win.getComputedStyle(frame);
      return style.visibility !== "hidden" && style.pointerEvents !== "none";
    }
    const { host, stage, topLayer } = createShadowMount({
      frameActive: false,
      isFrameActuallyVisible
    });
    const candidateId = String(config.candidateId || "");
    const nonce = String(config.nonce || "");
    let currentTool = "browse";
    let syncedAnnotations = [];
    let syncedBatchStats = { imageCount: 0, estimatedBytes: 0 };
    const bannerEl = h("div", { className: "wf-mode-banner", hidden: true });
    const dragShieldEl = h("div", { className: "wf-drag-shield", hidden: true });
    const toastEl = h("div", { className: "wf-toast", hidden: true, role: "status", "aria-live": "polite" });
    stage.append(bannerEl, dragShieldEl, toastEl);
    let toastTimer = 0;
    function clearToast() {
      clearTimeout(toastTimer);
      toastTimer = 0;
      toastEl.hidden = true;
    }
    function showToast(msg) {
      toastEl.textContent = msg;
      toastEl.classList.toggle("is-below-banner", !bannerEl.hidden);
      toastEl.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toastEl.hidden = true;
      }, 2400);
    }
    function onEditorOpen() {
      clearToast();
      topLayer.setActiveState({ surfaceActive: true });
      postToHost("wf:clear-toast");
      queueMicrotask(reportAggregateDirty);
    }
    function postToHost(type, extra) {
      try {
        window.parent.postMessage(Object.assign({
          channel: COMPARE_CHANNEL,
          nonce,
          type,
          candidateId
        }, extra || {}), "*");
      } catch {
      }
    }
    installCompareNavGuard({
      overlayHost: host,
      onBlocked: () => {
        showToast("\u5DF2\u62E6\u622A\u8DF3\u51FA\u5F53\u524D\u5019\u9009\u9875\u7684\u94FE\u63A5\u5BFC\u822A");
      }
    });
    function renderModeBanner() {
      bannerEl.textContent = "";
      const useConstructableStyles2 = getUseConstructableStyles();
      if (currentTool === "browse") {
        bannerEl.hidden = true;
        if (!useConstructableStyles2) bannerEl.style.display = "none";
        return;
      }
      const tips = {
        element: "\u5143\u7D20\u70B9\u9009\uFF1A\u70B9\u51FB\u4EFB\u610F\u5143\u7D20\uFF08\u5DF2\u62E6\u622A\u9875\u9762\u70B9\u51FB\uFF09",
        text: "\u5212\u8BCD\u6279\u6CE8\uFF1A\u62D6\u52A8\u9009\u4E2D\u6B63\u6587\u6587\u672C",
        area: "\u6846\u9009\u533A\u57DF\uFF1A\u6309\u4F4F\u62D6\u62FD\u6846\u9009\u4EFB\u610F\u533A\u57DF",
        "move-pick-source": "\u79FB\u52A8\u4F4D\u7F6E\uFF1A\u6309\u4F4F\u6E90\u5143\u7D20\u62D6\u5230\u76EE\u6807\uFF0C\u6216\u4F9D\u6B21\u70B9\u9009\u6E90\u548C\u843D\u70B9",
        "move-pick-dest": "\u79FB\u52A8\u4F4D\u7F6E\uFF1A\u8BF7\u70B9\u9009\u843D\u70B9\u76EE\u6807\u6216\u7A7A\u767D\u533A\u57DF"
      };
      bannerEl.hidden = false;
      if (!useConstructableStyles2) bannerEl.style.display = "inline-flex";
      bannerEl.appendChild(h("span", null, tips[currentTool] || ""));
      bannerEl.appendChild(h("button", {
        type: "button",
        className: "wf-mode-exit",
        onPointerdown: (e) => {
          e.preventDefault();
          e.stopPropagation();
        },
        onMousedown: (e) => {
          e.preventDefault();
          e.stopPropagation();
        },
        onClick: () => {
          setLocalTool("browse");
          postToHost("wf:tool-reset");
        }
      }, "\u9000\u51FA (Esc)"));
    }
    let capture;
    const stylePreviewMgr = createStylePreviewManager({
      overlayHost: host,
      onHiddenChange: () => {
        if (capture) capture.scheduleRenderPins();
      },
      onCompareOriginalChange: (enabled) => {
        postToHost("wf:compare-original-changed", { enabled: Boolean(enabled) });
      }
    });
    function reportAggregateDirty() {
      const dirty = Boolean(composerCtrl.isDirty() || moveCardCtrl.isDirty());
      const hasOpen = Boolean(composerCtrl.getComposer() || moveCardCtrl.getCard());
      topLayer.setActiveState({ surfaceActive: hasOpen });
      postToHost("wf:composer-dirty", { dirty, hasOpenComposer: hasOpen });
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
          postToHost("wf:annotation-update", {
            id: data.editId,
            comment: data.comment,
            attachments: data.attachments || [],
            target: data.target,
            pagePath: sanitizePagePath(window.location),
            viewport: { w: window.innerWidth, h: window.innerHeight },
            styleTweaks: null,
            textOverride: null
          });
          capture.scheduleRenderPins();
        } else {
          const id = `ann-${generateUuid().slice(0, 8)}`;
          capture.registerMoveElements(id, data.sourceEl, data.destEl);
          const item = {
            id,
            createdAt: (/* @__PURE__ */ new Date()).toISOString(),
            pagePath: sanitizePagePath(window.location),
            candidateId,
            viewport: { w: window.innerWidth, h: window.innerHeight },
            target: data.target,
            comment: data.comment,
            attachments: data.attachments || []
          };
          postToHost("wf:annotation-create", { item });
        }
      },
      onDelete: (delId) => {
        postToHost("wf:annotation-delete", { id: delId });
      }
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
        setLocalTool("move-pick-dest");
        postToHost("wf:set-tool-state", { tool: "move-pick-dest" });
      },
      getExistingBatchImageStats: (excludeEditId) => {
        if (!excludeEditId) return syncedBatchStats;
        const found = syncedAnnotations.find((a) => a.id === excludeEditId);
        if (!found || !Array.isArray(found.attachments)) return syncedBatchStats;
        const subtractCount = found.attachments.filter((a) => !a.missing && a.dataBase64).length;
        const subtractBytes = found.attachments.reduce((acc, a) => acc + (a.dataBase64 ? a.dataBase64.length + 160 : 0), 0);
        return {
          imageCount: Math.max(0, syncedBatchStats.imageCount - subtractCount),
          estimatedBytes: Math.max(0, syncedBatchStats.estimatedBytes - subtractBytes)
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
            label: describeTargetShort(data.target)
          });
          postToHost("wf:annotation-update", {
            id: data.editId,
            comment: data.comment,
            attachments: data.attachments,
            target: data.target,
            pagePath: sanitizePagePath(window.location),
            viewport: { w: window.innerWidth, h: window.innerHeight },
            styleTweaks: data.styleTweaks || null,
            textOverride: data.textOverride || null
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
            label: describeTargetShort(data.target)
          });
          const item = {
            id,
            createdAt: (/* @__PURE__ */ new Date()).toISOString(),
            pagePath: sanitizePagePath(window.location),
            candidateId,
            viewport: { w: window.innerWidth, h: window.innerHeight },
            target: data.target,
            comment: data.comment,
            attachments: data.attachments,
            ...data.styleTweaks && data.styleTweaks.length > 0 ? { styleTweaks: data.styleTweaks } : {},
            ...data.textOverride ? { textOverride: data.textOverride } : {}
          };
          postToHost("wf:annotation-create", { item });
        }
      },
      onDelete: (delId) => {
        stylePreviewMgr.removeSavedPreview(delId);
        postToHost("wf:annotation-delete", { id: delId });
      }
    });
    function setLocalTool(tool) {
      currentTool = tool || "browse";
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
      if (ann.target && ann.target.kind === "move") {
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
          comment: ann.comment || "",
          attachments: ann.attachments || [],
          anchorPoint,
          autoFocus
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
        textOverride: ann.textOverride || null
      });
    }
    capture = createCaptureEngine({
      host,
      stage,
      topLayer,
      getTool: () => currentTool,
      setTool: (tool) => {
        setLocalTool(tool);
        if (tool === "browse") postToHost("wf:tool-reset");
        else if (tool === "move-pick-dest") postToHost("wf:set-tool-state", { tool: "move-pick-dest" });
      },
      isBrowseCaptureEnabled: () => true,
      getAnnotationsForPins: () => syncedAnnotations.map((a) => ({ ann: a, index: a.index })),
      getHiddenPlaceholders: () => stylePreviewMgr.getHiddenPlaceholders(),
      getActiveMoveCard: () => moveCardCtrl.getCard(),
      onOpenNewComposer: (opts) => {
        if (hasDirtyEditor()) {
          showToast("\u5F53\u524D\u65B9\u6848\u6709\u672A\u4FDD\u5B58\u6279\u6CE8\uFF0C\u8BF7\u5148\u4FDD\u5B58\u6216\u53D6\u6D88");
          focusActiveEditor();
          return;
        }
        moveCardCtrl.close();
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
          showToast("\u5F53\u524D\u65B9\u6848\u6709\u672A\u4FDD\u5B58\u6279\u6CE8\uFF0C\u8BF7\u5148\u4FDD\u5B58\u6216\u53D6\u6D88");
          focusActiveEditor();
          return;
        }
        composerCtrl.close();
        moveCardCtrl.open(Object.assign({ candidateId }, moveOpts));
      },
      onEditAnnotation: (ann, anchorPoint) => {
        if (hasDirtyEditor()) {
          showToast("\u5F53\u524D\u65B9\u6848\u6709\u672A\u4FDD\u5B58\u6279\u6CE8\uFF0C\u8BF7\u5148\u4FDD\u5B58\u6216\u53D6\u6D88");
          focusActiveEditor();
          return;
        }
        openAnnotationForEdit(ann, anchorPoint);
      },
      onRestoreHiddenPlaceholder: (item) => {
        if (item.isDraft) {
          composerCtrl.restoreDraftDisplay();
        } else {
          postToHost("wf:annotation-restore-visible", { id: item.id });
        }
      },
      onToast: showToast
    });
    const highlightAnchor = createAnchorHighlighter(stage, capture);
    let anchorRequestId = null;
    function cancelAnchor() {
      anchorRequestId = null;
      highlightAnchor(null);
    }
    window.addEventListener("message", (e) => {
      if (e.source !== window.parent) return;
      const msg = e.data;
      if (!msg || typeof msg !== "object" || msg.channel !== COMPARE_CHANNEL || msg.nonce !== nonce) return;
      if (msg.type === "wf:set-frame-active") {
        topLayer.setActiveState({ frameActive: msg.active === true });
        if (!msg.active) cancelAnchor();
      } else if (msg.type === "wf:release-anchor-space") {
        cancelAnchor();
        releaseAnchorSpace(document);
      } else if (msg.type === "wf:locate-anchor") {
        const { requestId, anchor, deadline } = msg;
        if (typeof requestId !== "string" || typeof anchor !== "string" || !Number.isFinite(deadline)) return;
        anchorRequestId = requestId;
        const isStale = () => anchorRequestId !== requestId || Date.now() >= deadline || !isFrameActuallyVisible();
        locateAnchorInDocument(document, window, host, anchor, isStale, {
          avoidTopPx: msg.avoidTopPx,
          avoidBottomPx: msg.avoidBottomPx
        }).then(({ found, visible, element, targetRect }) => {
          if (isStale()) return;
          highlightAnchor(element);
          postToHost("wf:locate-anchor-result", { requestId, anchor, found, visible, targetRect });
        });
      } else if (msg.type === "wf:set-tool") {
        cancelAnchor();
        const nextTool = msg.tool || "browse";
        if (nextTool !== "browse") {
          if (composerCtrl.getComposer() && !composerCtrl.isDirty()) composerCtrl.close();
          if (moveCardCtrl.getCard() && !moveCardCtrl.isDirty()) moveCardCtrl.close();
        }
        setLocalTool(nextTool);
      } else if (msg.type === "wf:sync-annotations") {
        syncedAnnotations = Array.isArray(msg.annotations) ? msg.annotations : [];
        if (msg.batchStats && typeof msg.batchStats === "object") {
          syncedBatchStats = {
            imageCount: Number(msg.batchStats.imageCount) || 0,
            estimatedBytes: Number(msg.batchStats.estimatedBytes) || 0
          };
        }
        stylePreviewMgr.syncSavedAnnotations(syncedAnnotations, (ann) => capture.resolveAnchorElement(ann));
        capture.renderPins();
      } else if (msg.type === "wf:set-compare-original") {
        stylePreviewMgr.setCompareOriginal(Boolean(msg.enabled));
        capture.renderPins();
      } else if (msg.type === "wf:locate-annotation") {
        const found = syncedAnnotations.find((a) => a.id === msg.id);
        if (!found) return;
        if (!composerCtrl.isDirty()) composerCtrl.close();
        if (!moveCardCtrl.isDirty()) moveCardCtrl.close();
        const el = capture.resolveAnchorElement(found);
        if (el) {
          try {
            el.scrollIntoView({ behavior: "smooth", block: "center" });
          } catch {
          }
          capture.showHoverForElement(el);
          setTimeout(() => {
            if (!composerCtrl.getComposer() && !moveCardCtrl.getCard() && currentTool !== "element") capture.hideHoverBox();
          }, 1400);
        } else if (found.target && found.target.kind === "area" && found.target.scroll) {
          window.scrollTo({
            top: Math.max(0, found.target.scroll.y),
            left: Math.max(0, found.target.scroll.x),
            behavior: "smooth"
          });
        } else if (found.target && found.target.rect) {
          capture.showHoverForRect(found.target.rect, describeTargetShort(found.target));
          setTimeout(() => {
            if (!composerCtrl.getComposer() && !moveCardCtrl.getCard() && currentTool !== "element") capture.hideHoverBox();
          }, 1400);
        }
        capture.scheduleRenderPins();
      } else if (msg.type === "wf:open-annotation") {
        if (hasDirtyEditor()) {
          showToast("\u5F53\u524D\u65B9\u6848\u6709\u672A\u4FDD\u5B58\u6279\u6CE8\uFF0C\u8BF7\u5148\u4FDD\u5B58\u6216\u53D6\u6D88");
          focusActiveEditor();
          return;
        }
        const found = syncedAnnotations.find((a) => a.id === msg.id);
        if (!found) return;
        const el = capture.resolveAnchorElement(found);
        if (el) {
          try {
            el.scrollIntoView({ behavior: "smooth", block: "center" });
          } catch {
          }
          const r = el.getBoundingClientRect();
          openAnnotationForEdit(found, { x: r.left + r.width / 2, y: r.bottom + 8 });
        } else {
          if (found.target && found.target.kind === "area" && found.target.scroll) {
            window.scrollTo({ top: Math.max(0, found.target.scroll.y), left: Math.max(0, found.target.scroll.x), behavior: "smooth" });
          }
          openAnnotationForEdit(found, { x: window.innerWidth / 2, y: 180 });
        }
      } else if (msg.type === "wf:trigger-alt-x") {
        capture.triggerBrowseAltX();
      } else if (msg.type === "wf:close-editor-if-id") {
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
      } else if (msg.type === "wf:restore-editor-display-if-id") {
        if (composerCtrl.getComposer() && composerCtrl.getComposer().editId === msg.id) {
          composerCtrl.restoreDraftDisplay({ syncBaseline: Boolean(msg.syncBaseline) });
        }
      } else if (msg.type === "wf:remap-annotation-id") {
        capture.remapAnnotationId(msg.fromId, msg.toId);
        stylePreviewMgr.remapSavedId(msg.fromId, msg.toId);
      } else if (msg.type === "wf:focus-composer") {
        focusActiveEditor();
      } else if (msg.type === "wf:close-clean-popovers") {
        cancelAnchor();
        if (composerCtrl.getComposer() && !composerCtrl.isDirty()) composerCtrl.close();
        if (moveCardCtrl.getCard() && !moveCardCtrl.isDirty()) moveCardCtrl.close();
        setLocalTool("browse");
      } else if (msg.type === "wf:discard-composer" || msg.type === "wf:close-popovers") {
        composerCtrl.close();
        moveCardCtrl.close();
        setLocalTool("browse");
      }
    });
    window.addEventListener("keydown", (e) => {
      if (isImeEvent(e)) return;
      if (e.key === "Escape") {
        const insideOverlay = typeof e.composedPath === "function" && e.composedPath().includes(host);
        if (!insideOverlay && isEventInEditable(e)) return;
        if (moveCardCtrl.getCard()) {
          e.preventDefault();
          e.stopPropagation();
          if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
          moveCardCtrl.close();
          return;
        }
        if (composerCtrl.getComposer()) {
          e.preventDefault();
          e.stopPropagation();
          if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
          composerCtrl.close();
          return;
        }
        if (currentTool !== "browse") {
          e.preventDefault();
          e.stopPropagation();
          if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
          setLocalTool("browse");
          postToHost("wf:tool-reset");
          return;
        }
        postToHost("wf:shortcut", { key: "Escape" });
      }
    }, true);
    postToHost("wf:frame-ready");
  }

  // src/core/choices.mjs
  function getOptionCandidateIds(opt) {
    return opt.candidateIds ?? (opt.candidateId == null ? [] : [opt.candidateId]);
  }
  function serializeChoiceOption(opt) {
    const ids = getOptionCandidateIds(opt);
    const option = { id: opt.id, label: opt.label, candidateId: ids.length === 1 ? ids[0] : null };
    if (ids.length > 1) option.candidateIds = ids.slice();
    if (opt.anchor != null) option.anchor = opt.anchor;
    return option;
  }
  function normalizeClientChoices(rawChoices, candidates) {
    if (!Array.isArray(rawChoices) || rawChoices.length === 0) return null;
    const validCandIds = Array.isArray(candidates) && candidates.length >= 2 ? new Set(candidates.map((c) => c.id)) : null;
    const out = [];
    const seenDims = /* @__PURE__ */ new Set();
    for (const dim of rawChoices) {
      if (!dim || typeof dim !== "object") continue;
      const id = typeof dim.id === "string" ? dim.id.trim() : "";
      const label = typeof dim.label === "string" ? dim.label.trim() : "";
      if (!id || !label || seenDims.has(id)) continue;
      const mode = dim.mode === "multi" ? "multi" : "single";
      const rawWhen = typeof dim.whenCandidate === "string" && dim.whenCandidate.trim() ? dim.whenCandidate.trim() : null;
      const whenCandidate = rawWhen && validCandIds && validCandIds.has(rawWhen) ? rawWhen : null;
      if (rawWhen && !whenCandidate) continue;
      if (!Array.isArray(dim.options)) continue;
      const seenOpts = /* @__PURE__ */ new Set();
      const options = [];
      for (const opt of dim.options) {
        if (!opt || typeof opt !== "object") continue;
        const optId = typeof opt.id === "string" ? opt.id.trim() : "";
        const optLabel = typeof opt.label === "string" ? opt.label.trim() : "";
        if (!optId || !optLabel || seenOpts.has(optId)) continue;
        if (opt.candidateId != null && opt.candidateIds != null) continue;
        const ids = getOptionCandidateIds(opt);
        if (!Array.isArray(ids) || opt.candidateIds != null && !ids.length || ids.length > (validCandIds?.size ?? 0)) continue;
        const candidateIds = ids.map((cid) => typeof cid === "string" ? cid.trim() : "");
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
  function choicesSignature(choices) {
    if (!Array.isArray(choices) || choices.length === 0) return "";
    return choices.map((dim) => [
      encodeURIComponent(dim.id),
      dim.mode,
      encodeURIComponent(dim.whenCandidate || ""),
      dim.options.map((opt) => {
        const base = `${encodeURIComponent(opt.id)}:${encodeURIComponent(opt.candidateId || "")}`;
        if (!opt.candidateIds && !opt.anchor) return base;
        return base + ":" + encodeURIComponent(JSON.stringify([opt.candidateIds, opt.anchor]));
      }).join(",")
    ].join("|")).join(";");
  }
  function isDimensionVisible(dim, preference) {
    if (!dim || !dim.whenCandidate) return true;
    return Boolean(
      preference && preference.status === "preferred" && Array.isArray(preference.candidateIds) && preference.candidateIds.includes(dim.whenCandidate)
    );
  }
  function getVisibleDimensions(choices, preference) {
    if (!Array.isArray(choices) || choices.length === 0) return [];
    return choices.filter((dim) => isDimensionVisible(dim, preference));
  }
  function createDict() {
    return /* @__PURE__ */ Object.create(null);
  }
  function copyDict(src) {
    const out = createDict();
    if (!src || typeof src !== "object") return out;
    for (const key of Object.keys(src)) {
      if (Object.hasOwn(src, key)) {
        out[key] = src[key];
      }
    }
    return out;
  }
  function getDictEntry(dict, key) {
    return dict && typeof dict === "object" && Object.hasOwn(dict, key) ? dict[key] : void 0;
  }
  function toggleDimensionChoice(draftsByDim, dim, kind, optionId) {
    const next = copyDict(draftsByDim);
    const cur = getDictEntry(next, dim.id) || { status: "unanswered", optionIds: [] };
    if (kind === "deferred" || kind === "none_fit") {
      if (cur.status === kind) {
        delete next[dim.id];
      } else {
        next[dim.id] = { status: kind, optionIds: [] };
      }
      return next;
    }
    if (kind === "preferred" && optionId && dim.options.some((o) => o.id === optionId)) {
      const prevIds = cur.status === "preferred" && Array.isArray(cur.optionIds) ? cur.optionIds.slice() : [];
      if (dim.mode === "single") {
        if (prevIds.includes(optionId)) {
          delete next[dim.id];
        } else {
          next[dim.id] = { status: "preferred", optionIds: [optionId] };
        }
      } else {
        const updated = prevIds.includes(optionId) ? prevIds.filter((x) => x !== optionId) : [...prevIds, optionId];
        if (updated.length === 0) delete next[dim.id];
        else next[dim.id] = { status: "preferred", optionIds: updated };
      }
    }
    return next;
  }
  function sanitizeChoiceDrafts(rawDrafts, choices) {
    const clean = createDict();
    if (!rawDrafts || typeof rawDrafts !== "object" || !Array.isArray(choices)) return clean;
    const dimById = new Map(choices.map((dim) => [dim.id, dim]));
    for (const dimId of Object.keys(rawDrafts)) {
      if (!Object.hasOwn(rawDrafts, dimId)) continue;
      const entry = rawDrafts[dimId];
      const dim = dimById.get(dimId);
      if (!dim || !entry || typeof entry !== "object") continue;
      if (entry.status === "deferred" || entry.status === "none_fit") {
        clean[dimId] = { status: entry.status, optionIds: [] };
      } else if (entry.status === "preferred" && Array.isArray(entry.optionIds)) {
        const validOpts = new Set(dim.options.map((o) => o.id));
        const deduped = Array.from(new Set(entry.optionIds.filter((id) => typeof id === "string" && validOpts.has(id))));
        const bounded = dim.mode === "single" ? deduped.slice(0, 1) : deduped;
        if (bounded.length > 0) {
          clean[dimId] = { status: "preferred", optionIds: bounded };
        }
      }
    }
    return clean;
  }
  function buildChoiceAnswersPayload(choices, draftsByDim, preference) {
    if (!Array.isArray(choices) || choices.length === 0) return null;
    const visible = getVisibleDimensions(choices, preference);
    return visible.map((dim) => {
      const draft = getDictEntry(draftsByDim, dim.id);
      if (!draft || !draft.status || draft.status === "unanswered") {
        return { dimensionId: dim.id, status: "unanswered" };
      }
      if (draft.status === "deferred" || draft.status === "none_fit") {
        return { dimensionId: dim.id, status: draft.status };
      }
      if (draft.status === "preferred" && Array.isArray(draft.optionIds) && draft.optionIds.length > 0) {
        const validOpts = new Set(dim.options.map((o) => o.id));
        const validSelected = Array.from(new Set(draft.optionIds.filter((id) => validOpts.has(id))));
        const normalized = dim.mode === "single" ? validSelected.slice(0, 1) : validSelected;
        if (normalized.length > 0) {
          return { dimensionId: dim.id, status: "preferred", mode: dim.mode, optionIds: normalized };
        }
      }
      return { dimensionId: dim.id, status: "unanswered" };
    });
  }
  function countAnsweredVisibleDimensions(choices, draftsByDim, preference) {
    const answers = buildChoiceAnswersPayload(choices, draftsByDim, preference);
    if (!answers) return { answered: 0, total: 0 };
    const answered = answers.filter((a) => a.status !== "unanswered").length;
    return { answered, total: answers.length };
  }
  function hasAnyChoiceDraft(draftsByDim) {
    if (!draftsByDim || typeof draftsByDim !== "object") return false;
    return Object.keys(draftsByDim).some((key) => {
      if (!Object.hasOwn(draftsByDim, key)) return false;
      const entry = draftsByDim[key];
      return Boolean(entry && entry.status && entry.status !== "unanswered");
    });
  }
  var PREFERENCE_STEP_KEY = "__pref__";
  function describeAnswer(status, labels) {
    if (status === "deferred") return "\u6682\u4E0D\u9009";
    if (status === "none_fit") return "\u90FD\u4E0D\u5408\u9002";
    return labels.join("\u3001") || "\u672A\u9009";
  }
  function buildQuickChoiceSteps({ isMulti, candidates, choices, preference, choiceDraftsByDim }) {
    const steps = [];
    if (isMulti) {
      const labels = preference.candidateIds?.map((id) => formatCandidateDisplay(id, candidates)) ?? [];
      steps.push({
        key: PREFERENCE_STEP_KEY,
        kind: "preference",
        shortLabel: "\u504F\u597D",
        title: "\u5019\u9009\u504F\u597D",
        answered: preference.status !== "unanswered",
        summary: describeAnswer(preference.status, labels)
      });
    }
    for (const [i, dim] of getVisibleDimensions(choices, preference).entries()) {
      const draft = getDictEntry(choiceDraftsByDim, dim.id);
      const labels = dim.options.filter((opt) => draft?.optionIds?.includes(opt.id)).map((opt) => opt.label);
      const key = isMulti && dim.id.startsWith(PREFERENCE_STEP_KEY) ? PREFERENCE_STEP_KEY + dim.id : dim.id;
      steps.push({
        key,
        kind: "dimension",
        index: i + 1,
        dim,
        answered: Boolean(draft && draft.status !== "unanswered"),
        summary: describeAnswer(draft?.status, labels)
      });
    }
    return steps;
  }
  function resolveQuickChoiceStepKey(steps, currentKey) {
    return steps.some((step) => step.key === currentKey) ? currentKey : steps[0]?.key ?? null;
  }
  function countQuickChoiceProgress(steps) {
    return { answered: steps.filter((step) => step.answered).length, total: steps.length };
  }
  function shouldRenderQuickChoicesSurface({
    visible,
    hasQuickChoices,
    quickChoicesOpen,
    listOpen,
    summaryOpen,
    dirtyGuardOpen,
    tool,
    composerOpen,
    moveCardOpen
  }) {
    return visible && hasQuickChoices && quickChoicesOpen && !listOpen && !summaryOpen && !dirtyGuardOpen && tool === "browse" && !composerOpen && !moveCardOpen;
  }
  function clampQuickChoicesPos(pos, rect, viewport, margin = 8) {
    const maxLeft = Math.max(margin, viewport.width - rect.width - margin);
    const maxTop = Math.max(margin, viewport.height - rect.height - margin);
    return {
      left: Math.round(Math.max(margin, Math.min(maxLeft, pos.left))),
      top: Math.round(Math.max(margin, Math.min(maxTop, pos.top)))
    };
  }
  function rectsOverlap(a, b, pad = 4) {
    return a.left < b.right + pad && a.right > b.left - pad && a.top < b.bottom + pad && a.bottom > b.top - pad;
  }
  function computeQuickChoicesAvoidancePos(cardRect, targetRect, viewport, { margin = 8, gap = 12, dockInset = 74 } = {}) {
    if (!cardRect || !targetRect || !viewport) return null;
    if (!rectsOverlap(cardRect, targetRect, 4)) return null;
    const w = cardRect.width;
    const h2 = cardRect.height;
    const maxLeft = Math.max(margin, viewport.width - w - margin);
    const maxTop = Math.max(margin, viewport.height - h2 - margin);
    const bottomRestingTop = Math.max(margin, Math.min(maxTop, viewport.height - h2 - dockInset));
    const candidates = [
      { left: cardRect.left, top: Math.max(targetRect.bottom + gap, bottomRestingTop) },
      { left: cardRect.left, top: targetRect.bottom + gap },
      { left: cardRect.left, top: targetRect.top - h2 - gap },
      { left: targetRect.right + gap, top: cardRect.top },
      { left: targetRect.left - w - gap, top: cardRect.top },
      { left: margin, top: bottomRestingTop },
      { left: maxLeft, top: bottomRestingTop },
      { left: margin, top: margin },
      { left: maxLeft, top: margin }
    ];
    const overlapArea = (pos) => {
      const ox = Math.max(0, Math.min(pos.left + w, targetRect.right + gap) - Math.max(pos.left, targetRect.left - gap));
      const oy = Math.max(0, Math.min(pos.top + h2, targetRect.bottom + gap) - Math.max(pos.top, targetRect.top - gap));
      return ox * oy;
    };
    let best = null;
    for (const raw of candidates) {
      const pos = clampQuickChoicesPos(raw, { width: w, height: h2 }, viewport, margin);
      const score = overlapArea(pos);
      if (score === 0) return pos;
      if (!best || score < best.score) best = { pos, score };
    }
    return best ? best.pos : null;
  }

  // src/core/draft-store.mjs
  function buildDraftStorageKey({ mode, source, revision, candidates, choices, pathname }) {
    const isCompareHost = mode === "compare-host";
    const candidateSig = Array.isArray(candidates) ? candidates.map((c) => `${encodeURIComponent(c.id)}=${encodeURIComponent(c.label)}`).join("&") : "";
    const hostPathKey = sanitizePagePath({
      pathname: pathname || "/",
      hash: ""
    });
    const revisionValue = revision !== void 0 ? revision : null;
    const revisionKey = encodeURIComponent(revisionValue === null ? "" : String(revisionValue));
    const choiceSig = choicesSignature(choices);
    const choiceSuffix = choiceSig ? `::choices=${choiceSig}` : "";
    return isCompareHost ? `wf_draft_v1::${mode}::${source}::${hostPathKey}::${revisionKey}::${candidateSig}${choiceSuffix}` : `wf_draft_v1::${mode}::${source}::${revisionKey}${choiceSuffix}`;
  }
  function annotationFingerprint(ann) {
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
        dataBase64: att.dataBase64 || null
      }))
    });
  }
  function saveDraftToSession(storageKey, state, storage = typeof sessionStorage !== "undefined" ? sessionStorage : null) {
    try {
      if (!storage) return;
      if (state.annotations.length === 0 && !state.summaryNote.trim() && state.prefStatus === "unanswered" && !hasAnyChoiceDraft(state.choiceDraftsByDim)) {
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
          ...Array.isArray(a.styleTweaks) && a.styleTweaks.length > 0 ? { styleTweaks: a.styleTweaks } : {},
          ...a.textOverride ? { textOverride: a.textOverride } : {},
          attachments: (a.attachments || []).map((att) => ({
            clientId: att.clientId,
            filename: att.filename,
            mime: att.mime,
            bytes: att.bytes || 0,
            missing: true
          }))
        }))
      };
      storage.setItem(storageKey, JSON.stringify(draft));
    } catch {
    }
  }
  function restoreDraftFromSession(storageKey, state, { candidates, choices, storage = typeof sessionStorage !== "undefined" ? sessionStorage : null } = {}) {
    try {
      if (!storage) return false;
      const raw = storage.getItem(storageKey);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return false;
      if ((parsed.revision ?? null) !== (state.revision ?? null)) return false;
      const validCandIds = Array.isArray(candidates) && candidates.length >= 2 ? new Set(candidates.map((c) => c.id)) : null;
      if (typeof parsed.idempotencyKey === "string" && parsed.idempotencyKey) {
        state.idempotencyKey = parsed.idempotencyKey;
      }
      state.batchExportedOrLocked = Boolean(parsed.batchExportedOrLocked);
      if (typeof parsed.summaryNote === "string") state.summaryNote = parsed.summaryNote;
      if (validCandIds) {
        const allowedStatuses = /* @__PURE__ */ new Set(["unanswered", "preferred", "deferred", "none_fit"]);
        const nextStatus = allowedStatuses.has(parsed.prefStatus) ? parsed.prefStatus : "unanswered";
        const filteredPrefIds = Array.isArray(parsed.prefCandidateIds) ? Array.from(new Set(parsed.prefCandidateIds.filter((id) => typeof id === "string" && validCandIds.has(id)))) : [];
        if (nextStatus === "preferred") {
          const normalizedIds = state.selectionMode === "single" ? filteredPrefIds.slice(0, 1) : filteredPrefIds;
          if (normalizedIds.length > 0) {
            state.prefStatus = "preferred";
            state.prefCandidateIds = normalizedIds;
          } else {
            state.prefStatus = "unanswered";
            state.prefCandidateIds = [];
          }
        } else {
          state.prefStatus = nextStatus;
          state.prefCandidateIds = [];
        }
      } else {
        state.prefStatus = "unanswered";
        state.prefCandidateIds = [];
      }
      state.choiceDraftsByDim = sanitizeChoiceDrafts(parsed.choiceDraftsByDim, choices);
      if (Array.isArray(parsed.annotations)) {
        state.annotations = parsed.annotations.filter((a) => {
          if (!a || typeof a !== "object") return false;
          if (validCandIds) return typeof a.candidateId === "string" && validCandIds.has(a.candidateId);
          return true;
        }).map((a) => ({
          ...a,
          candidateId: validCandIds ? a.candidateId : null,
          attachments: Array.isArray(a.attachments) ? a.attachments.map((att) => ({ ...att, missing: true })) : []
        }));
      }
      return true;
    } catch {
      return false;
    }
  }
  function clearDraftStorage(storageKey, storage = typeof sessionStorage !== "undefined" ? sessionStorage : null) {
    try {
      if (storage) storage.removeItem(storageKey);
    } catch {
    }
  }

  // src/core/markdown.mjs
  var MOVE_RELATION_LABELS2 = {
    before: "\u653E\u5230\u524D\u9762",
    after: "\u653E\u5230\u540E\u9762",
    inside: "\u79FB\u5165\u5185\u90E8",
    "to-area": "\u79FB\u5230\u6B64\u533A\u57DF"
  };
  function formatPreferenceSummary(preference, candidates) {
    if (!preference || preference.status === "unanswered") return "\u672A\u9009";
    if (preference.status === "deferred") return "\u6682\u4E0D\u9009";
    if (preference.status === "none_fit") return "\u90FD\u4E0D\u5408\u9002";
    return (preference.candidateIds || []).map((id) => formatCandidateDisplay(id, candidates)).join(" + ");
  }
  function formatMoveTargetSummary(target) {
    if (!target) return "";
    if (target.kind === "area" && target.rect) {
      const r = target.rect;
      const scrollPart = target.scroll ? `, scroll=(${target.scroll.x}, ${target.scroll.y})` : "";
      return `\u533A\u57DF (x=${r.x}, y=${r.y}, ${r.w}\xD7${r.h}px${scrollPart})`;
    }
    const text = target.text ? ` "${target.text}"` : "";
    const details = [];
    if (target.selectorHint) details.push(target.selectorHint);
    if (target.stableId) details.push(`stableId=${target.stableId}`);
    if (target.sourceRef) details.push(`sourceRef=${target.sourceRef}`);
    if (target.rect) details.push(`x=${target.rect.x}, y=${target.rect.y}, ${target.rect.w}\xD7${target.rect.h}px`);
    return `${target.tag || "element"}${text}${details.length > 0 ? ` (${details.join("; ")})` : ""}`;
  }
  function formatOptionLabel(opt) {
    const missing = getOptionCandidateIds(opt).slice();
    let prefix = opt.label;
    while (missing.length) {
      const index = missing.findIndex((id) => {
        const match = new RegExp("^(?:\u65B9\u6848\\s*)?" + escapeRegExp(id) + "(?=$|[^a-zA-Z0-9_])", "i").exec(prefix);
        if (!match) return false;
        prefix = prefix.slice(match[0].length);
        return true;
      });
      if (index < 0) break;
      missing.splice(index, 1);
      const separator = /^\s*[/、,，]\s*/.exec(prefix);
      if (!separator) break;
      prefix = prefix.slice(separator[0].length);
    }
    return missing.length ? opt.label + "\uFF08" + missing.map((id) => formatCandidateShort(id)).join(" / ") + "\uFF09" : opt.label;
  }
  function formatChoiceAnswerSummary(dim, answer) {
    if (!answer || answer.status === "unanswered") return "\u672A\u9009";
    if (answer.status === "deferred") return "\u6682\u4E0D\u9009";
    if (answer.status === "none_fit") return "\u90FD\u4E0D\u5408\u9002";
    if (answer.status === "preferred") {
      const optMap = new Map((dim?.options || []).map((opt) => [opt.id, opt]));
      return (answer.optionIds || []).map((id) => optMap.has(id) ? formatOptionLabel(optMap.get(id)) : id).join(" + ");
    }
    return "\u672A\u9009";
  }
  function buildOfflineMarkdown(payload) {
    const candidates = payload.candidates || null;
    const lines = [];
    lines.push(`# Web Feedback \u53CD\u9988\u5BFC\u51FA${payload.title ? `\uFF1A${escapeMarkdownCaption(payload.title)}` : ""}`);
    lines.push("");
    lines.push("> \u8BF4\u660E\uFF1A\u672C\u5BFC\u51FA\u4EC5\u7528\u4E8E\u53CD\u9988\u6536\u96C6\uFF08`feedback-only`\uFF09\uFF0C\u4E0D\u4EE3\u8868\u63A5\u53D7\u6216\u5B9A\u7A3F\u3002");
    lines.push("");
    lines.push(`- \u6765\u6E90\uFF1A${escapeMarkdownCaption(payload.source)}`);
    if (payload.revision) lines.push(`- \u7248\u672C\uFF1A${escapeMarkdownCaption(payload.revision)}`);
    if (candidates) {
      lines.push(`- \u5019\u9009\u5217\u8868\uFF1A${candidates.map((c) => escapeMarkdownCaption(formatCandidateDisplay(c, candidates))).join(" / ")}`);
      lines.push(`- \u5019\u9009\u504F\u597D\uFF1A${escapeMarkdownCaption(formatPreferenceSummary(payload.preference, candidates))}`);
    }
    lines.push(`- \u6279\u6CE8\u603B\u6570\uFF1A${payload.annotations.length}`);
    lines.push("");
    if (Array.isArray(payload.choices) && payload.choices.length > 0 && Array.isArray(payload.choiceAnswers)) {
      const dimMap = new Map(payload.choices.map((dim) => [dim.id, dim]));
      const visibleAnswers = payload.choiceAnswers.filter((ans) => {
        const dim = dimMap.get(ans.dimensionId);
        return dim && isDimensionVisible(dim, payload.preference);
      });
      if (visibleAnswers.length > 0) {
        lines.push("## \u7EC6\u9879\u504F\u597D");
        lines.push("");
        for (const ans of visibleAnswers) {
          const dim = dimMap.get(ans.dimensionId);
          lines.push(`- ${escapeMarkdownCaption(dim.label)}\uFF1A${escapeMarkdownCaption(formatChoiceAnswerSummary(dim, ans))}`);
        }
        lines.push("");
      }
    }
    if (payload.summaryNote) {
      lines.push("## \u603B\u5907\u6CE8");
      lines.push("");
      lines.push(escapeMarkdownQuote(payload.summaryNote));
      lines.push("");
    }
    if (payload.annotations.length === 0) {
      lines.push("> \u6682\u65E0\u6279\u6CE8\u6761\u76EE\u3002");
      return lines.join("\n");
    }
    payload.annotations.forEach((ann, idx) => {
      const candPrefix = ann.candidateId ? `\\[${escapeMarkdownCaption(formatCandidateShort(ann.candidateId, candidates))}\\] ` : "";
      lines.push(`## ${idx + 1}. ${candPrefix}${kindLabel(ann.target.kind)} \u2014 ${escapeMarkdownCaption(describeTargetShort(ann.target))}`);
      lines.push(`- \u9875\u9762\u8DEF\u5F84\uFF1A${escapeMarkdownCaption(ann.pagePath)}`);
      if (ann.target.kind === "element") {
        if (ann.target.precision === "region-fallback") lines.push("- \u5B9A\u4F4D\u7CBE\u5EA6\uFF1A`region-fallback`\uFF08\u8DE8\u6E90\u5185\u5D4C\u6846/\u753B\u5E03/\u5C01\u95ED\u7EC4\u4EF6\u964D\u7EA7\uFF09");
        if (ann.target.role) lines.push(`- \u8BED\u4E49\u89D2\u8272\uFF1A${escapeMarkdownCaption(ann.target.role)}`);
        if (ann.target.text) lines.push(`- \u76EE\u6807\u6587\u672C\uFF1A${escapeMarkdownCaption(ann.target.text)}`);
        if (ann.target.containerLabel) lines.push(`- \u6240\u5728\u5BB9\u5668\uFF1A${escapeMarkdownCaption(ann.target.containerLabel)}`);
        if (ann.target.sourceRef) lines.push(`- \u6E90\u7801\u5F15\u7528\uFF1A${escapeMarkdownCaption(ann.target.sourceRef)}`);
        if (ann.target.stableId) lines.push(`- \u7A33\u5B9A\u6807\u8BC6\uFF1A${escapeMarkdownCaption(ann.target.stableId)}`);
        if (ann.target.selectorHint) lines.push(`- \u9009\u62E9\u5668\u7EBF\u7D22\uFF1A${escapeMarkdownCaption(ann.target.selectorHint)}`);
        lines.push(`- \u5750\u6807\uFF1Ax=${ann.target.rect.x}, y=${ann.target.rect.y}, ${ann.target.rect.w}\xD7${ann.target.rect.h}px`);
      } else if (ann.target.kind === "text") {
        lines.push("- \u5212\u8BCD\u539F\u6587\uFF1A");
        lines.push(escapeMarkdownQuote(ann.target.quote));
        if (ann.target.prefix || ann.target.suffix) {
          lines.push(`- \u4E0A\u4E0B\u6587\uFF1A${escapeMarkdownCaption(ann.target.prefix || "")} \\[\u2026\u9009\u6587\u2026\\] ${escapeMarkdownCaption(ann.target.suffix || "")}`);
        }
        if (ann.target.sourceRef) lines.push(`- \u6E90\u7801\u5F15\u7528\uFF1A${escapeMarkdownCaption(ann.target.sourceRef)}`);
      } else if (ann.target.kind === "area") {
        lines.push(`- \u6846\u9009\u533A\u57DF\uFF1Ax=${ann.target.rect.x}, y=${ann.target.rect.y}, ${ann.target.rect.w}\xD7${ann.target.rect.h}px\uFF08\u6EDA\u52A8 ${ann.target.scroll.x}, ${ann.target.scroll.y}\uFF09`);
      } else if (ann.target.kind === "move") {
        lines.push(`- \u79FB\u52A8\u5173\u7CFB\uFF1A${escapeMarkdownCaption(MOVE_RELATION_LABELS2[ann.target.relation] || ann.target.relation)}`);
        lines.push(`- \u6E90\u5143\u7D20\uFF1A${escapeMarkdownCaption(formatMoveTargetSummary(ann.target.source))}`);
        lines.push(`- \u843D\u70B9\u76EE\u6807\uFF1A${escapeMarkdownCaption(formatMoveTargetSummary(ann.target.destination))}`);
        lines.push(`- \u53C2\u8003\u4F4D\u79FB\uFF1A${escapeMarkdownCaption(`dx=${ann.target.delta.dx}, dy=${ann.target.delta.dy}`)}`);
      }
      if (Array.isArray(ann.styleTweaks) && ann.styleTweaks.length > 0) {
        for (const tweak of ann.styleTweaks) {
          lines.push(`- \u6837\u5F0F\u5FAE\u8C03\uFF1A${escapeMarkdownCaption(`${tweak.property}: ${tweak.original} -> ${tweak.value}`)}`);
        }
      }
      if (ann.textOverride) {
        lines.push(`- \u6587\u6848\u6539\u5B57\uFF1A${escapeMarkdownCaption(`${ann.textOverride.original} -> ${ann.textOverride.value}`)}`);
      }
      if (ann.comment) {
        lines.push("- \u53CD\u9988\u5185\u5BB9\uFF1A");
        lines.push(escapeMarkdownQuote(ann.comment));
      }
      if (ann.attachments && ann.attachments.length > 0) {
        for (const rawAtt of ann.attachments) {
          const filename = escapeMarkdownFilename(rawAtt.filename);
          lines.push(`- \u9644\u4EF6\uFF1A[image: ${filename} (\u672A\u968F\u7EAF\u6587\u672C\u590D\u5236\uFF0C\u8BF7\u901A\u8FC7\u5BFC\u51FA JSON \u6216\u672C\u5730\u63A5\u6536\u5668\u63D0\u4EA4)]`);
        }
      }
      lines.push("");
    });
    return lines.join("\n");
  }

  // src/ui/dock.mjs
  function attachDockDrag({ handle, dockEl, dragShieldEl, state, getActiveCleanup, setActiveCleanup }) {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const prevCleanup = getActiveCleanup();
      if (prevCleanup) prevCleanup();
      const rect = dockEl.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const origLeft = rect.left;
      const origTop = rect.top;
      const pointerId = e.pointerId;
      let moved = false;
      let cleaned = false;
      dragShieldEl.hidden = false;
      try {
        if (typeof handle.setPointerCapture === "function" && Number.isFinite(pointerId)) {
          handle.setPointerCapture(pointerId);
        }
      } catch {
      }
      const onMove = (ev) => {
        if (Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) return;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        moved = true;
        const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
        const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
        const left = Math.min(maxLeft, Math.max(8, origLeft + dx));
        const top = Math.min(maxTop, Math.max(8, origTop + dy));
        state.dockPos = { left, top };
        dockEl.classList.add("is-dragged");
        dockEl.style.transform = "none";
        dockEl.style.left = `${Math.round(left)}px`;
        dockEl.style.top = `${Math.round(top)}px`;
        dockEl.style.bottom = "auto";
      };
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        dragShieldEl.hidden = true;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", cleanup);
        window.removeEventListener("pointercancel", cleanup);
        window.removeEventListener("blur", cleanup);
        try {
          if (typeof handle.releasePointerCapture === "function" && Number.isFinite(pointerId)) {
            if (typeof handle.hasPointerCapture !== "function" || handle.hasPointerCapture(pointerId)) {
              handle.releasePointerCapture(pointerId);
            }
          }
        } catch {
        }
        if (getActiveCleanup() === cleanup) {
          setActiveCleanup(null);
        }
      };
      setActiveCleanup(cleanup);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", cleanup);
      window.addEventListener("pointercancel", cleanup);
      window.addEventListener("blur", cleanup);
    });
  }
  function preventFocusSteal(e) {
    e.preventDefault();
    e.stopPropagation();
  }
  function renderDock({
    dockRoot,
    dragShieldEl,
    state,
    isMulti,
    candidates,
    getActiveCleanup,
    setActiveCleanup,
    onResetDockPos,
    onSwitchCandidate,
    onCycleCandidate,
    onSetTool,
    quickProgress,
    quickExpanded,
    onToggleQuickChoices,
    onToggleList,
    onOpenSummary,
    restoreSwitcherFocus = false
  }) {
    const prevCleanup = getActiveCleanup();
    if (prevCleanup) prevCleanup();
    dockRoot.textContent = "";
    if (!state.visible) return;
    const tipEl = h("div", { className: "wf-dock-tip", hidden: true, role: "tooltip" });
    function showTip(btn, text) {
      if (!text) return;
      tipEl.textContent = text;
      tipEl.hidden = false;
      const br = btn.getBoundingClientRect();
      const tr = tipEl.getBoundingClientRect();
      const left = Math.max(8, Math.min(window.innerWidth - tr.width - 8, br.left + (br.width - tr.width) / 2));
      const above = br.top - tr.height - 8;
      const top = above >= 8 ? above : Math.min(window.innerHeight - tr.height - 8, br.bottom + 8);
      tipEl.style.left = `${Math.round(left)}px`;
      tipEl.style.top = `${Math.round(top)}px`;
    }
    function hideTip() {
      tipEl.hidden = true;
    }
    const dock = h("div", {
      className: `wf-dock${state.dockPos ? " is-dragged" : ""}`,
      role: "toolbar",
      "aria-label": "Web Feedback \u5E95\u90E8\u6D6E\u52A8\u5DE5\u5177\u5C9B",
      dataset: { wfDock: "1" },
      style: state.dockPos ? { left: `${Math.round(state.dockPos.left)}px`, top: `${Math.round(state.dockPos.top)}px`, bottom: "auto", transform: "none" } : {},
      onPointerdown: (e) => e.stopPropagation(),
      onMousedown: (e) => e.stopPropagation(),
      onClick: (e) => e.stopPropagation()
    });
    const grip = h("button", {
      type: "button",
      className: "wf-grip",
      title: "\u62D6\u52A8\u79FB\u4F4D\uFF08\u53CC\u51FB\u5C45\u4E2D\u590D\u4F4D\uFF09",
      "aria-label": "\u62D6\u52A8\u5E95\u90E8\u5DE5\u5177\u5C9B\u4F4D\u7F6E\uFF0C\u53CC\u51FB\u590D\u4F4D",
      onMousedown: preventFocusSteal,
      onDblclick: onResetDockPos
    }, svgIcon("grip", 14));
    attachDockDrag({ handle: grip, dockEl: dock, dragShieldEl, state, getActiveCleanup, setActiveCleanup });
    dock.appendChild(grip);
    if (isMulti && candidates) {
      const switcher = h("div", {
        className: "wf-seg",
        role: "group",
        "aria-label": "\u5019\u9009\u65B9\u6848\u5207\u6362",
        dataset: { wfCandSwitch: "1" },
        onKeydown: (e) => {
          if (isImeEvent(e) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            e.stopPropagation();
            onCycleCandidate(e.key === "ArrowLeft" ? -1 : 1, { restoreFocus: true });
          }
        }
      }, candidates.map((c) => {
        const tipText = `${formatCandidateDisplay(c, candidates)}\uFF08\u805A\u7126\u5207\u6362\u5668\u540E\u53EF\u7528 \u2190/\u2192 \u5207\u6362\uFF09`;
        const btn = h("button", {
          type: "button",
          className: "wf-cand-btn",
          title: tipText,
          "aria-pressed": String(state.activeCandidateId === c.id),
          dataset: { wfCandId: c.id },
          onPointerdown: (e) => e.stopPropagation(),
          onMousedown: (e) => e.stopPropagation(),
          onClick: () => onSwitchCandidate(c.id),
          onMouseenter: () => showTip(btn, tipText),
          onMouseleave: hideTip,
          onBlur: hideTip
        }, formatCandidateShort(c, candidates));
        return btn;
      }));
      dock.appendChild(switcher);
      dock.appendChild(h("span", { className: "wf-div" }));
    }
    const tools = [
      { id: "browse", label: "\u6D4F\u89C8", tip: "\u6D4F\u89C8\u9875\u9762\uFF08\u60AC\u505C\u6309 Alt+X \u6216 Alt+\u70B9\u51FB \u76F4\u63A5\u6293\u5143\u7D20\uFF09", icon: "pointer" },
      { id: "element", label: "\u70B9\u9009", tip: "\u70B9\u9009\u5143\u7D20\uFF08\u6D4F\u89C8\u6001\u4E5F\u53EF\u60AC\u505C\u6309 Alt+X \u6216 Alt+\u70B9\u51FB\uFF09", icon: "target" },
      { id: "text", label: "\u5212\u8BCD", tip: "\u5212\u8BCD\u6279\u6CE8\uFF08\u62D6\u52A8\u9009\u4E2D\u6B63\u6587\u6587\u672C\uFF09", icon: "text" },
      { id: "area", label: "\u6846\u9009", tip: "\u6846\u9009\u533A\u57DF\uFF08\u6309\u4F4F\u62D6\u62FD\u6846\u9009\u4EFB\u610F\u533A\u57DF\uFF09", icon: "area" },
      { id: "move-pick-source", label: "\u79FB\u52A8", tip: "\u79FB\u52A8\u5143\u7D20\uFF08\u6309\u4F4F\u62D6\u7EBF\u5230\u76EE\u6807\u6216\u4F9D\u6B21\u70B9\u9009\u6E90\u4E0E\u843D\u70B9\uFF0C\u96F6\u6539\u5199\u9875\u9762\u7ED3\u6784\uFF09", icon: "move", dataTool: "move" },
      { id: "page", label: "\u6574\u9875", tip: "\u6574\u9875\u610F\u89C1\uFF08\u8BB0\u5F55\u9488\u5BF9\u5F53\u524D\u9875\u9762\u7684\u6574\u4F53\u53CD\u9988\uFF09", icon: "page" }
    ];
    for (const t of tools) {
      const isPressed = t.id === "move-pick-source" ? state.tool === "move-pick-source" || state.tool === "move-pick-dest" : state.tool === t.id;
      const btn = h("button", {
        type: "button",
        className: "wf-tool-btn is-icon-only",
        dataset: { wfTool: t.dataTool || t.id },
        "aria-pressed": String(isPressed),
        "aria-label": t.label,
        title: t.tip,
        onPointerdown: preventFocusSteal,
        onMousedown: preventFocusSteal,
        onClick: () => {
          hideTip();
          onSetTool(t.id);
        },
        onMouseenter: () => showTip(btn, t.tip),
        onMouseleave: hideTip,
        onFocus: () => showTip(btn, t.tip),
        onBlur: hideTip
      }, [svgIcon(t.icon, 15)]);
      dock.appendChild(btn);
    }
    dock.appendChild(h("span", { className: "wf-div" }));
    if (quickProgress) {
      const progress = `${quickProgress.answered}/${quickProgress.total}`;
      dock.appendChild(h("button", {
        type: "button",
        className: "wf-tool-btn wf-qc-toggle" + (quickExpanded ? " wf-qc-open" : ""),
        dataset: { wfChoicesToggle: "1" },
        "aria-expanded": String(quickExpanded),
        "aria-label": "\u9009\u62E9 " + progress,
        title: quickExpanded ? "\u6536\u8D77\u9009\u62E9" : "\u5C55\u5F00\u9009\u62E9",
        onPointerdown: preventFocusSteal,
        onMousedown: preventFocusSteal,
        onClick: onToggleQuickChoices
      }, [
        h("span", { className: "wf-qc-symbol" }, svgIcon("sliders", 13)),
        h("span", { className: "tabular" }, [h("span", { className: "wf-qc-toggle-word" }, "\u9009\u62E9 "), progress])
      ]));
    }
    const listTip = `\u6279\u6CE8\u8F7B\u6E05\u5355\uFF08\u5171 ${state.annotations.length} \u6761\uFF09`;
    const listBtn = h("button", {
      type: "button",
      className: "wf-tool-btn",
      dataset: { wfListToggle: "1" },
      "aria-pressed": String(state.listOpen),
      "aria-label": listTip,
      title: listTip,
      onPointerdown: preventFocusSteal,
      onMousedown: preventFocusSteal,
      onClick: () => {
        hideTip();
        onToggleList();
      },
      onMouseenter: () => showTip(listBtn, listTip),
      onMouseleave: hideTip,
      onBlur: hideTip
    }, [svgIcon("list", 14), h("span", { className: "tabular" }, String(state.annotations.length))]);
    dock.appendChild(listBtn);
    const ctaBtn = h("button", {
      type: "button",
      className: "wf-cta",
      dataset: { wfSummaryBtn: "1" },
      onPointerdown: preventFocusSteal,
      onMousedown: preventFocusSteal,
      onClick: () => {
        hideTip();
        onOpenSummary();
      }
    }, [
      svgIcon(state.source === "agent-browser" ? "check" : "send", 13),
      h("span", null, [
        "\u5B8C\u6210",
        h("span", { className: "wf-cta-extra" }, "/\u53D1\u9001")
      ])
    ]);
    dock.appendChild(ctaBtn);
    dockRoot.appendChild(dock);
    dockRoot.appendChild(tipEl);
    if (restoreSwitcherFocus) {
      const activeBtn = dock.querySelector('[data-wf-cand-switch="1"] .wf-cand-btn[aria-pressed="true"]');
      if (activeBtn && typeof activeBtn.focus === "function") {
        activeBtn.focus({ preventScroll: true });
      }
    }
  }

  // src/ui/quick-choices.mjs
  function button(className, dataset, onClick, content, { pressed, title, disabled } = {}) {
    return h("button", {
      type: "button",
      className: "wf-qc-button " + className + (pressed ? " wf-qc-selected" : ""),
      dataset,
      onClick,
      disabled,
      title,
      "aria-label": title,
      "aria-pressed": pressed == null ? null : String(pressed)
    }, content);
  }
  function titleOf(step) {
    return step.kind === "preference" ? step.title : step.dim.label;
  }
  function applyQuickChoicesPos(cardEl, pos) {
    if (!cardEl || !pos) return;
    const rect = cardEl.getBoundingClientRect();
    const clamped = clampQuickChoicesPos(pos, rect, { width: window.innerWidth, height: window.innerHeight });
    cardEl.classList.add("is-dragged");
    cardEl.style.left = `${clamped.left}px`;
    cardEl.style.top = `${clamped.top}px`;
    cardEl.style.right = "auto";
    cardEl.style.bottom = "auto";
    cardEl.style.transform = "none";
  }
  var lastTapByState = /* @__PURE__ */ new WeakMap();
  function attachQuickChoicesDrag({ handle, cardEl, dragShieldEl, state, getActiveCleanup, setActiveCleanup, onResetPos }) {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (e.target && typeof e.target.closest === "function" && e.target.closest("button")) return;
      e.preventDefault();
      e.stopPropagation();
      const prevCleanup = getActiveCleanup?.();
      if (prevCleanup) prevCleanup();
      const rect = cardEl.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const origLeft = rect.left;
      const origTop = rect.top;
      const pointerId = e.pointerId;
      let moved = false;
      let cleaned = false;
      if (dragShieldEl) dragShieldEl.hidden = false;
      try {
        if (typeof handle.setPointerCapture === "function" && Number.isFinite(pointerId)) {
          handle.setPointerCapture(pointerId);
        }
      } catch {
      }
      const onMove = (ev) => {
        if (Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) return;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        moved = true;
        lastTapByState.delete(state);
        const next = clampQuickChoicesPos(
          { left: origLeft + dx, top: origTop + dy },
          rect,
          { width: window.innerWidth, height: window.innerHeight }
        );
        state.quickChoicesPos = next;
        cardEl.classList.add("is-dragged");
        cardEl.style.left = `${next.left}px`;
        cardEl.style.top = `${next.top}px`;
        cardEl.style.right = "auto";
        cardEl.style.bottom = "auto";
        cardEl.style.transform = "none";
      };
      const finish = (ev) => {
        if (ev && ev.type !== "blur" && Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) {
          return;
        }
        const isTapUp = Boolean(ev && ev.type === "pointerup" && !moved);
        cleanup();
        if (!isTapUp) {
          lastTapByState.delete(state);
          return;
        }
        const now = Date.now();
        const prev = lastTapByState.get(state);
        if (prev && now - prev.time <= 450 && Math.hypot(startX - prev.x, startY - prev.y) <= 8) {
          lastTapByState.delete(state);
          if (state.quickChoicesPos && onResetPos) onResetPos();
        } else {
          lastTapByState.set(state, { time: now, x: startX, y: startY });
        }
      };
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (dragShieldEl) dragShieldEl.hidden = true;
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", finish, true);
        window.removeEventListener("pointercancel", finish, true);
        window.removeEventListener("blur", finish);
        try {
          if (typeof handle.releasePointerCapture === "function" && Number.isFinite(pointerId)) {
            if (typeof handle.hasPointerCapture !== "function" || handle.hasPointerCapture(pointerId)) {
              handle.releasePointerCapture(pointerId);
            }
          }
        } catch {
        }
        if (getActiveCleanup?.() === cleanup) {
          setActiveCleanup?.(null);
        }
      };
      setActiveCleanup?.(cleanup);
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", finish, true);
      window.addEventListener("pointercancel", finish, true);
      window.addEventListener("blur", finish);
    });
  }
  function renderQuickChoices({
    choicesRoot,
    dragShieldEl,
    state,
    steps,
    thin,
    getActiveCleanup,
    setActiveCleanup,
    onResetPos,
    onCollapse,
    onOverview,
    onStep,
    onTogglePreference,
    onToggleChoice,
    onView
  }) {
    const prevCleanup = getActiveCleanup?.();
    if (prevCleanup) prevCleanup();
    const index = steps.findIndex((item) => item.key === state.quickChoicesStepKey);
    const step = steps[index];
    const pref = step.kind === "preference";
    const { candidates, submitting, quickChoicesOverview: overview } = state;
    const draft = pref ? { status: state.prefStatus, optionIds: state.prefCandidateIds } : state.choiceDraftsByDim[step.dim.id];
    const toggle = pref ? onTogglePreference : (kind, id) => onToggleChoice(step.dim.id, kind, id);
    const multi = (pref ? state.selectionMode : step.dim.mode) === "multi";
    const options = pref ? candidates : step.dim.options;
    const choice = (item) => {
      const pressed = draft?.status === "preferred" && draft.optionIds.includes(item.id);
      const label = pref ? formatCandidateDisplay(item, candidates) : item.label;
      return button(
        thin ? "wf-qc-option wf-qc-compact" : "wf-qc-option",
        pref ? { wfQuickPref: item.id } : { wfQuickOption: item.id },
        () => toggle("preferred", item.id),
        [
          h("span", { className: "wf-qc-mark" + (multi ? " wf-qc-square" : "") }, pressed && svgIcon("check", 12)),
          h("span", { className: "wf-qc-label" }, thin ? formatCandidateShort(item, candidates) : label)
        ],
        { pressed, disabled: submitting, title: label }
      );
    };
    const neutral = [["deferred", "\u6682\u4E0D\u9009"], ["none_fit", "\u90FD\u4E0D\u5408\u9002"]].map(([kind, label]) => button(
      "wf-qc-neutral",
      { wfQuickNeutral: kind },
      () => toggle(kind),
      label,
      { pressed: draft?.status === kind, disabled: submitting }
    ));
    const grip = h("span", {
      className: "wf-qc-grip",
      dataset: { wfQuickGrip: "1" },
      title: "\u62D6\u52A8\u79FB\u4F4D\uFF08\u53CC\u51FB\u590D\u4F4D\uFF09",
      "aria-hidden": "true"
    }, svgIcon("grip", 13));
    const collapse = button(
      "wf-qc-icon" + (thin ? " wf-qc-collapse" : ""),
      { wfQuickCollapse: "1" },
      onCollapse,
      svgIcon("chevronDown", 16),
      { title: "\u6536\u8D77\u9009\u62E9" }
    );
    const resetOnDblclick = (e) => {
      if (e.target && typeof e.target.closest === "function" && e.target.closest("button")) return;
      lastTapByState.delete(state);
      if (state.quickChoicesPos && onResetPos) onResetPos();
    };
    const card = h("section", {
      className: "wf-card wf-quick-choices" + (state.quickChoicesPos ? " is-dragged" : "") + (thin ? " is-thin" : ""),
      dataset: { wfQuickChoices: "1" },
      "aria-label": "\u5FEB\u6377\u9009\u62E9",
      onPointerdown: (e) => {
        if (e.target && typeof e.target.closest === "function" && e.target.closest("button")) {
          lastTapByState.delete(state);
        }
        e.stopPropagation();
      },
      onMousedown: (e) => e.stopPropagation(),
      onClick: (e) => e.stopPropagation()
    });
    let dragHandle;
    if (thin) {
      dragHandle = h("div", {
        className: "wf-qc-row wf-qc-thin is-draggable",
        dataset: { wfQuickDrag: "1" },
        onDblclick: resetOnDblclick
      }, [
        grip,
        h("strong", { title: "\u62D6\u52A8\u79FB\u4F4D\uFF08\u53CC\u51FB\u590D\u4F4D\uFF09" }, "\u5019\u9009\u504F\u597D"),
        ...options.map(choice),
        ...neutral,
        collapse
      ]);
      card.append(dragHandle);
    } else {
      const tabs = h("div", { className: "wf-qc-tabs" }, steps.map((item) => button("wf-qc-tab", { wfQuickStep: item.key }, () => onStep(item.key), [
        item.answered ? svgIcon("check", 14) : h("span", { className: "wf-qc-dot" }),
        h("span", { className: "wf-qc-truncate" }, item.shortLabel ?? item.index + " " + titleOf(item))
      ], { title: titleOf(item) + (item.answered ? " \xB7 \u5DF2\u9009" : " \xB7 \u672A\u9009"), pressed: item === step && !overview })));
      const spacer = h("span", {
        className: "wf-qc-spacer",
        dataset: { wfQuickSpacer: "1" },
        title: "\u62D6\u52A8\u79FB\u4F4D\uFF08\u53CC\u51FB\u590D\u4F4D\uFF09",
        "aria-hidden": "true"
      });
      dragHandle = h("div", {
        className: "wf-qc-row wf-qc-head is-draggable",
        dataset: { wfQuickDrag: "1" },
        onDblclick: resetOnDblclick
      }, [
        grip,
        tabs,
        spacer,
        button("", { wfQuickOverview: "1" }, onOverview, [svgIcon("list", 14), overview ? "\u8FD4\u56DE\u9010\u9898" : "\u5168\u90E8\u7EF4\u5EA6"]),
        collapse
      ]);
      card.append(dragHandle);
      if (overview) {
        card.append(h("div", { className: "wf-qc-body" }, steps.map((item) => button("wf-qc-line", { wfQuickJump: item.key }, () => onStep(item.key), [
          h("strong", null, titleOf(item)),
          h("span", { className: "wf-qc-summary" }, item.summary),
          svgIcon("chevron", 14)
        ]))));
      } else {
        const rows = options.map((item) => {
          const ids = pref ? [item.id] : getOptionCandidateIds(item);
          const targets = !ids.length && item.anchor ? [step.dim.whenCandidate] : ids;
          const views = targets.map((id) => {
            const short = formatCandidateShort(id, candidates);
            const label = !id ? "\u5B9A\u4F4D\u67E5\u770B \u2197" : item.anchor ? short + " \xB7 \u5B9A\u4F4D \u2197" : short + " \u2197";
            return button(
              "wf-qc-view",
              { wfQuickView: id ?? "", wfQuickViewOpt: item.id },
              () => onView(id, item.anchor),
              label,
              { title: label + " \xB7 " + item.label, disabled: submitting }
            );
          });
          return h("div", { className: "wf-qc-row wf-qc-item" }, [choice(item), ...views]);
        });
        const only = step.dim?.whenCandidate;
        card.append(
          h("div", { className: "wf-qc-body", role: "group", "aria-label": titleOf(step) }, [
            h("div", { className: "wf-qc-row wf-qc-title" }, [
              h("strong", null, titleOf(step)),
              only && h("small", null, "\u4EC5" + formatCandidateShort(only, candidates)),
              multi && h("small", null, "\u53EF\u591A\u9009")
            ]),
            ...rows
          ]),
          h("div", { className: "wf-qc-row wf-qc-foot" }, [
            ...neutral,
            button(
              "wf-qc-prev",
              { wfQuickPrev: "1" },
              () => onStep(steps[index - 1].key),
              [svgIcon("chevronLeft", 13), "\u4E0A\u4E00\u9879"],
              { disabled: index === 0 }
            ),
            steps[index + 1] ? button("wf-qc-primary", { wfQuickNext: "1" }, () => onStep(steps[index + 1].key), ["\u4E0B\u4E00\u9879", svgIcon("chevron", 13)]) : button("wf-qc-primary", { wfQuickAll: "1" }, onOverview, "\u5168\u90E8\u7EF4\u5EA6")
          ])
        );
      }
    }
    attachQuickChoicesDrag({
      handle: dragHandle,
      cardEl: card,
      dragShieldEl,
      state,
      getActiveCleanup,
      setActiveCleanup,
      onResetPos
    });
    const focused = choicesRoot.getRootNode().activeElement;
    const hadFocus = choicesRoot.contains(focused);
    const scrollTop = choicesRoot.querySelector(".wf-qc-body")?.scrollTop;
    const sameStep = choicesRoot.querySelector('[data-wf-quick-step][aria-pressed="true"]')?.dataset.wfQuickStep === step.key;
    choicesRoot.replaceChildren(card);
    if (state.quickChoicesPos) applyQuickChoicesPos(card, state.quickChoicesPos);
    if (sameStep && scrollTop && !overview) card.querySelector(".wf-qc-body").scrollTop = scrollTop;
    const active = card.querySelector('[data-wf-quick-step][aria-pressed="true"]');
    active?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (hadFocus) {
      const next = [...card.querySelectorAll("button")].find((el) => !el.disabled && JSON.stringify(el.dataset) === JSON.stringify(focused.dataset));
      (next ?? active ?? card.querySelector("button"))?.focus({ preventScroll: true });
    }
  }

  // src/ui/quick-list.mjs
  function buildTweakDiffNode(ann, onRestoreHidden) {
    const rows = [];
    const isHidden = Array.isArray(ann.styleTweaks) && ann.styleTweaks.some((t) => t.property === "display" && t.value === "none");
    if (ann.target && ann.target.kind === "move") {
      const rel = MOVE_RELATION_LABELS[ann.target.relation] || ann.target.relation;
      rows.push(h("div", { className: "wf-diff-row" }, [
        h("span", { className: "wf-diff-prop" }, "\u79FB\u52A8\u610F\u56FE"),
        h("span", null, describeTargetShort(ann.target.source)),
        h("span", null, "\u2192"),
        h("span", { className: "wf-diff-val" }, `${describeTargetShort(ann.target.destination)}\uFF08${rel}\uFF09`)
      ]));
    }
    if (Array.isArray(ann.styleTweaks)) {
      for (const tw of ann.styleTweaks) {
        const label = STYLE_PROP_LABELS[tw.property] || tw.property;
        const isColor = tw.property === "color" || tw.property === "backgroundColor";
        rows.push(h("div", { className: "wf-diff-row" }, [
          h("span", { className: "wf-diff-prop" }, label),
          h("span", { className: "wf-diff-orig" }, [
            isColor && tw.original !== "transparent" ? h("i", { className: "wf-color-swatch", style: { background: tw.original } }) : null,
            tw.property === "display" ? "\u663E\u793A" : tw.original
          ]),
          h("span", null, "\u2192"),
          h("span", { className: "wf-diff-val" }, [
            isColor && tw.value !== "transparent" ? h("i", { className: "wf-color-swatch", style: { background: tw.value } }) : null,
            tw.property === "display" && tw.value === "none" ? "\u9690\u85CF" : tw.value
          ])
        ]));
      }
    }
    if (ann.textOverride) {
      rows.push(h("div", { className: "wf-diff-row" }, [
        h("span", { className: "wf-diff-prop" }, "\u6587\u6848\u6539\u5B57"),
        h("span", { className: "wf-diff-orig" }, `\u300C${ann.textOverride.original}\u300D`),
        h("span", null, "\u2192"),
        h("span", { className: "wf-diff-val" }, `\u300C${ann.textOverride.value}\u300D`)
      ]));
    }
    if (rows.length === 0) return null;
    const box = h("div", { className: "wf-diff-list" }, rows);
    if (isHidden && onRestoreHidden) {
      box.appendChild(h("div", { style: { marginTop: "3px" } }, h("button", {
        type: "button",
        className: "wf-mini-btn",
        dataset: { wfRestoreAnn: ann.id },
        onClick: () => onRestoreHidden(ann.id)
      }, [svgIcon("undo", 11), "\u6062\u590D\u663E\u793A"])));
    }
    return box;
  }
  function buildNotesListNode({ state, isMulti, candidates, onJumpOrEdit, onDelete, onRestoreHidden }) {
    const wrap = h("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } });
    if (state.annotations.length === 0) {
      wrap.appendChild(h("div", { className: "wf-empty" }, "\u6682\u65E0\u6279\u6CE8"));
      return wrap;
    }
    state.annotations.forEach((ann, idx) => {
      const isOther = isMulti && ann.candidateId && ann.candidateId !== state.activeCandidateId;
      const hasTweaks = Array.isArray(ann.styleTweaks) && ann.styleTweaks.length > 0 || Boolean(ann.textOverride);
      const pillLabel = ann.target.kind === "move" ? "\u79FB\u52A8\u4F4D\u7F6E" : hasTweaks ? "\u6837\u5F0F/\u6539\u5B57" : kindLabel(ann.target.kind);
      const card = h("article", { className: `wf-note-item${isOther ? " is-other-cand" : ""}` }, [
        h("div", { className: "wf-note-top" }, [
          h("div", { className: "wf-note-meta" }, [
            h("span", { className: "wf-note-num tabular" }, String(idx + 1)),
            isMulti && ann.candidateId ? h("span", { className: "wf-cand-tag" }, formatCandidateShort(ann.candidateId, candidates)) : null,
            h("span", { className: "wf-kind-pill" }, pillLabel),
            ann.target.precision === "region-fallback" ? h("span", { className: "wf-fallback-pill" }, "\u533A\u57DF\u964D\u7EA7") : null
          ]),
          h("div", { className: "wf-note-actions" }, [
            ann.target.kind !== "page" ? h("button", {
              type: "button",
              className: "wf-icon-btn",
              title: "\u5B9A\u4F4D\u5230\u76EE\u6807",
              "aria-label": "\u5B9A\u4F4D\u5230\u76EE\u6807",
              onClick: () => onJumpOrEdit(ann, false)
            }, svgIcon("pin", 13)) : null,
            h("button", {
              type: "button",
              className: "wf-icon-btn",
              title: "\u7F16\u8F91\u6279\u6CE8",
              "aria-label": "\u7F16\u8F91\u6279\u6CE8",
              disabled: state.submitting,
              onClick: () => onJumpOrEdit(ann, true)
            }, svgIcon("edit", 13)),
            h("button", {
              type: "button",
              className: "wf-icon-btn is-danger",
              title: "\u5220\u9664\u6279\u6CE8",
              "aria-label": "\u5220\u9664\u6279\u6CE8",
              disabled: state.submitting,
              onClick: () => onDelete(ann.id)
            }, svgIcon("trash", 13))
          ])
        ]),
        h(
          "div",
          { className: "wf-note-target-line", title: `${ann.pagePath} \xB7 ${describeTargetShort(ann.target)}` },
          `${describeTargetShort(ann.target)} \xB7 ${ann.pagePath}`
        ),
        ann.target.kind === "text" && ann.target.quote ? h("div", { className: "wf-quote-box", style: { marginBottom: "0" } }, `\u300C${ann.target.quote}\u300D`) : null,
        buildTweakDiffNode(ann, onRestoreHidden),
        ann.comment ? h("p", { className: "wf-note-body" }, ann.comment) : null,
        ann.attachments && ann.attachments.length > 0 ? h("div", { className: "wf-thumbs", style: { marginTop: "2px" } }, ann.attachments.map(
          (att) => h("div", { className: `wf-thumb-item${att.missing ? " is-missing" : ""}`, style: { width: "84px" } }, [
            createAttachmentThumbNode(att, 42),
            h("div", { className: "wf-thumb-name", title: att.filename }, att.filename)
          ])
        )) : null
      ]);
      wrap.appendChild(card);
    });
    return wrap;
  }
  function renderQuickList({
    listRoot,
    state,
    isMulti,
    candidates,
    hasAnyStylePreview,
    onToggleCompareOriginal,
    onRestoreHidden,
    onClearAll,
    onResetDockPos,
    onClose,
    onJumpOrEdit,
    onDelete
  }) {
    listRoot.textContent = "";
    if (!state.visible || !state.listOpen) return;
    const pop = h("section", {
      className: "wf-card wf-list-popover",
      role: "dialog",
      "aria-label": "\u6279\u6CE8\u8F7B\u6E05\u5355"
    }, [
      h("div", { className: "wf-pop-head" }, [
        h("h3", { className: "wf-pop-title" }, `\u6279\u6CE8\uFF08${state.annotations.length}\uFF09`),
        h("div", { className: "wf-row-gap" }, [
          (hasAnyStylePreview || state.compareOriginalMode) && onToggleCompareOriginal ? h("button", {
            type: "button",
            className: "wf-mini-btn",
            dataset: { wfCompareOrig: "1" },
            "aria-pressed": String(Boolean(state.compareOriginalMode)),
            onClick: () => onToggleCompareOriginal({ fromSummary: false })
          }, [svgIcon("eye", 11), state.compareOriginalMode ? "\u6062\u590D\u9884\u89C8" : "\u5BF9\u6BD4\u539F\u8C8C"]) : null,
          state.annotations.length > 0 ? h("button", {
            type: "button",
            className: "wf-mini-btn",
            disabled: state.submitting,
            onClick: onClearAll
          }, "\u6E05\u7A7A") : null,
          state.dockPos ? h("button", {
            type: "button",
            className: "wf-mini-btn",
            onClick: onResetDockPos
          }, "\u80F6\u56CA\u5C45\u4E2D") : null,
          h("button", {
            type: "button",
            className: "wf-icon-btn",
            "aria-label": "\u5173\u95ED\u8F7B\u6E05\u5355",
            onClick: onClose
          }, svgIcon("close", 14))
        ])
      ]),
      h("div", { className: "wf-pop-body" }, buildNotesListNode({
        state,
        isMulti,
        candidates,
        onJumpOrEdit,
        onDelete,
        onRestoreHidden
      }))
    ]);
    listRoot.appendChild(pop);
  }

  // src/ui/summary-modal.mjs
  function buildModalFooterNode({
    modalRoot,
    state,
    totalAttachmentCount,
    hasMissingAttachments,
    getActiveTransport,
    buildOfflineMarkdown: buildOfflineMarkdown2,
    onRefreshReceiverHealth,
    onConnectInlinePairCode,
    onDisconnectInlinePairCode,
    onSubmitBatch,
    onUnlockForPull,
    onCopyOfflineMarkdown,
    onDownloadJson,
    onToggleMdPreview,
    onToggleOfflineExport,
    onTogglePairPanel
  }) {
    const foot = h("div", { className: "wf-modal-foot" });
    const attCount = totalAttachmentCount();
    const missing = hasMissingAttachments();
    const transport = getActiveTransport();
    const isDirectConnected = state.source !== "chrome-extension" && state.source !== "agent-browser" && Boolean(state.inlinePairing && state.receiver.connected);
    const isExtConnected = state.source === "chrome-extension" && state.receiver.connected;
    const isConnected = isDirectConnected || isExtConnected;
    if (missing) {
      foot.appendChild(h(
        "div",
        { className: "wf-banner is-warn", role: "alert" },
        "\u68C0\u6D4B\u5230\u5237\u65B0\u524D\u9057\u7559\u7684\u56FE\u7247\u5360\u4F4D\uFF0C\u8BF7\u7F16\u8F91\u5BF9\u5E94\u6279\u6CE8\u91CD\u65B0\u7C98\u8D34\u6216\u79FB\u9664\u7F3A\u5931\u56FE\u7247\u540E\u518D\u53D1\u9001\u3002"
      ));
    }
    if (state.source === "chrome-extension") {
      if (state.receiver.connected) {
        foot.appendChild(h("div", { className: "wf-status-row is-local" }, [
          h(
            "span",
            { style: { fontWeight: "600" } },
            `\u5DF2\u8FDE\u63A5\u672C\u5730\u63A5\u6536\u5668${state.receiver.outLabel ? ` \xB7 ${state.receiver.outLabel}` : ""}`
          ),
          h(
            "span",
            { className: "mono tabular", dataset: { wfTtlClock: "1" } },
            `\u5269\u4F59 ${formatRemaining(state.receiver.expiresAt)}`
          )
        ]));
      } else {
        foot.appendChild(h("div", { className: "wf-status-row is-offline" }, [
          h(
            "span",
            { style: { fontWeight: "600" } },
            state.receiver.error || "\u672A\u8FDE\u63A5\u672C\u5730\u63A5\u6536\u5668\uFF08\u8BF7\u70B9\u51FB\u6269\u5C55\u56FE\u6807\u7C98\u8D34\u914D\u5BF9\u7801\uFF09"
          ),
          h("button", {
            type: "button",
            className: "wf-mini-btn",
            onClick: onRefreshReceiverHealth
          }, [svgIcon("refresh", 11), "\u91CD\u65B0\u68C0\u67E5"])
        ]));
      }
    } else if (state.source === "agent-browser") {
      foot.appendChild(h("div", { className: "wf-status-row is-info" }, [
        h(
          "span",
          { style: { fontWeight: "600" } },
          state.lockedForPull ? "\u5DF2\u9501\u5B9A \xB7 \u8BF7\u56DE\u5230\u5BF9\u8BDD\u544A\u77E5 Agent \u62C9\u53D6" : "\u53D7\u63A7\u6D4F\u89C8\u5668\u6A21\u5F0F"
        ),
        h("span", { className: "tabular" }, attCount > 0 ? `${state.annotations.length} \u6761\u6279\u6CE8 \xB7 ${attCount} \u5F20\u56FE` : `${state.annotations.length} \u6761\u6279\u6CE8`)
      ]));
    } else if (isDirectConnected) {
      const rightControls = [
        h(
          "span",
          { className: "mono tabular", dataset: { wfTtlClock: "1" } },
          `\u5269\u4F59 ${formatRemaining(state.receiver.expiresAt)}`
        )
      ];
      if (!state.inlinePairing.autoPaired) {
        rightControls.push(
          h("button", {
            type: "button",
            className: "wf-mini-btn",
            onClick: onRefreshReceiverHealth
          }, [svgIcon("refresh", 11), "\u5237\u65B0"]),
          h("button", {
            type: "button",
            className: "wf-mini-btn",
            onClick: onDisconnectInlinePairCode
          }, "\u65AD\u5F00")
        );
      }
      foot.appendChild(h("div", { className: "wf-status-row is-local" }, [
        h("span", { style: { fontWeight: "600" } }, "\u5DF2\u8FDE\u63A5\u672C\u5730\u63A5\u6536\u5668"),
        h("div", { className: "wf-row-gap" }, rightControls)
      ]));
    } else {
      if (state.receiver.error && !state.pairError) {
        foot.appendChild(h("div", { className: "wf-status-row is-offline" }, [
          h("span", { style: { fontWeight: "600" } }, state.receiver.error)
        ]));
      }
      if (state.pairPanelOpen || state.pairError) {
        const pairInput = h("input", {
          type: "text",
          className: "wf-input mono",
          placeholder: "\u7C98\u8D34\u914D\u5BF9\u7801\uFF08http://127.0.0.1:\u7AEF\u53E3#\u4EE4\u724C\uFF09...",
          autocomplete: "off",
          spellcheck: false,
          value: state.pairInputValue,
          onInput: (e) => {
            state.pairInputValue = e.target.value;
            state.pairError = null;
          },
          onKeydown: (e) => {
            if (isImeEvent(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              onConnectInlinePairCode();
            }
          }
        });
        foot.appendChild(h("div", { className: "wf-pair-row" }, [
          pairInput,
          h("button", {
            type: "button",
            className: "wf-btn wf-btn-primary",
            onClick: onConnectInlinePairCode
          }, [svgIcon("link", 12), "\u8FDE\u63A5"])
        ]));
        if (state.pairError) {
          foot.appendChild(h("div", { className: "wf-inline-error", role: "alert" }, state.pairError));
        }
      }
    }
    const actionsRow = h("div", { className: "wf-row-between" });
    const noteText = attCount > 0 && !isConnected && transport.kind === "offline-export" ? "\u4EC5\u7528\u4E8E\u53CD\u9988\u6536\u96C6\uFF0C\u4E0D\u4EE3\u8868\u63A5\u53D7\u6216\u5B9A\u7A3F \xB7 \u542B\u56FE\u7247\u5EFA\u8BAE\u4E0B\u8F7D JSON" : "\u4EC5\u7528\u4E8E\u53CD\u9988\u6536\u96C6\uFF0C\u4E0D\u4EE3\u8868\u63A5\u53D7\u6216\u5B9A\u7A3F";
    const leftMeta = h("span", { className: "wf-subtle-note" }, noteText);
    const btnGroup = h("div", { className: "wf-row-gap" });
    if (transport.kind === "extension-bridge" || transport.kind === "direct-receiver-http") {
      btnGroup.appendChild(h("button", {
        type: "button",
        className: "wf-btn wf-btn-accent",
        disabled: state.submitting || missing || !state.receiver.connected,
        dataset: { wfSubmitBtn: "1" },
        onClick: onSubmitBatch
      }, [svgIcon("send", 13), state.submitting ? "\u53D1\u9001\u4E2D..." : "\u53D1\u9001\u53CD\u9988"]));
    } else if (transport.kind === "agent-browser-pull") {
      btnGroup.appendChild(h("button", {
        type: "button",
        className: "wf-btn wf-btn-accent",
        disabled: missing,
        dataset: { wfLockPullBtn: "1" },
        onClick: () => {
          if (state.lockedForPull) onUnlockForPull();
          else onSubmitBatch();
        }
      }, [svgIcon("lock", 13), state.lockedForPull ? "\u89E3\u9501\u7F16\u8F91" : "\u9501\u5B9A\u672C\u8F6E"]));
    }
    btnGroup.appendChild(h("button", {
      type: "button",
      className: isConnected || transport.kind === "agent-browser-pull" ? "wf-btn" : "wf-btn wf-btn-primary",
      dataset: { wfCopyMdBtn: "1" },
      onClick: onCopyOfflineMarkdown
    }, [svgIcon("copy", 13), "\u590D\u5236 Markdown"]));
    const collapseExport = (isConnected || transport.kind === "agent-browser-pull") && state.deliveryBanner?.kind !== "error";
    const download = h("button", {
      type: "button",
      className: "wf-btn",
      dataset: { wfDownloadJsonBtn: "1" },
      disabled: missing,
      onClick: onDownloadJson
    }, [svgIcon("download", 13), "\u4E0B\u8F7D JSON"]);
    if (!collapseExport) btnGroup.appendChild(download);
    btnGroup.appendChild(h("button", {
      type: "button",
      className: "wf-btn",
      onClick: onToggleMdPreview
    }, state.showMdPreview ? "\u6536\u8D77\u9884\u89C8" : "\u9884\u89C8 Markdown"));
    if (state.source !== "chrome-extension" && state.source !== "agent-browser" && !isDirectConnected) {
      btnGroup.appendChild(h("button", {
        type: "button",
        className: "wf-btn",
        dataset: { wfPairToggle: "1" },
        "aria-expanded": String(Boolean(state.pairPanelOpen || state.pairError)),
        onClick: () => {
          onTogglePairPanel();
          if (state.pairPanelOpen) {
            const inp = modalRoot.querySelector(".wf-pair-row input");
            if (inp) inp.focus();
          }
        }
      }, [svgIcon("link", 12), "\u8FDE\u63A5\u63A5\u6536\u5668"]));
    }
    if (collapseExport) {
      btnGroup.appendChild(h("button", {
        type: "button",
        className: "wf-mini-btn wf-export-toggle",
        "aria-expanded": String(state.offlineExportOpen),
        onClick: onToggleOfflineExport
      }, state.offlineExportOpen ? "\u79BB\u7EBF\u5BFC\u51FA \u25B4" : "\u79BB\u7EBF\u5BFC\u51FA \u25BE"));
    }
    actionsRow.appendChild(leftMeta);
    actionsRow.appendChild(btnGroup);
    foot.appendChild(actionsRow);
    if (collapseExport && state.offlineExportOpen) {
      foot.appendChild(h("div", { className: "wf-export-panel" }, [
        h("span", { className: "wf-subtle-note" }, "\u53CD\u9988\u4E0E\u56FE\u7247\u5C06\u4FDD\u5B58\u4E3A JSON \u6587\u4EF6\uFF0C\u5B58\u5165\u6D4F\u89C8\u5668\u4E0B\u8F7D\u76EE\u5F55\u3002"),
        download
      ]));
    }
    if (state.showMdPreview) {
      foot.appendChild(h("pre", { className: "wf-md-preview" }, buildOfflineMarkdown2()));
    }
    if (state.deliveryBanner) {
      foot.appendChild(h("div", {
        className: `wf-banner is-${state.deliveryBanner.kind}`,
        role: "status"
      }, state.deliveryBanner.text));
    }
    return foot;
  }
  function onPressEnd(callback) {
    const events = new AbortController();
    const release = () => {
      events.abort();
      callback();
    };
    for (const type of ["pointerup", "pointercancel", "blur"]) {
      window.addEventListener(type, release, { capture: type !== "blur", signal: events.signal });
    }
  }
  function updateModalFooter(ctx) {
    const foot = ctx.modalRoot.querySelector(".wf-modal-foot");
    if (!foot) return;
    if (foot.querySelector("button:active")) {
      onPressEnd(() => setTimeout(() => {
        if (foot.isConnected) foot.replaceWith(buildModalFooterNode(ctx));
      }, 0));
      return;
    }
    const next = buildModalFooterNode(ctx);
    if (ctx.modalRoot.querySelector(".wf-modal-columns button:active, .wf-modal-body button:active")) {
      next.style.boxSizing = "border-box";
      next.style.height = `${foot.getBoundingClientRect().height}px`;
      onPressEnd(() => {
        next.style.height = "";
      });
    }
    foot.replaceWith(next);
  }
  function buildPreferenceSection({ state, isMulti, candidates, onTogglePreference }) {
    if (!isMulti || !candidates) return null;
    return h("section", { dataset: { wfPrefSection: "1" } }, [
      h(
        "h3",
        { className: "wf-section-title" },
        state.selectionMode === "multi" ? "\u5019\u9009\u504F\u597D\uFF08\u53EF\u591A\u9009\uFF09" : "\u5019\u9009\u504F\u597D"
      ),
      h("div", { className: "wf-pref-chips" }, [
        ...candidates.map((c) => h("button", {
          type: "button",
          className: "wf-pref-chip",
          disabled: state.submitting,
          dataset: { wfPrefCand: c.id },
          "aria-pressed": String(state.prefStatus === "preferred" && state.prefCandidateIds.includes(c.id)),
          onClick: () => onTogglePreference("preferred", c.id)
        }, formatCandidateDisplay(c, candidates))),
        h("button", {
          type: "button",
          className: "wf-pref-chip is-neutral",
          disabled: state.submitting,
          "aria-pressed": String(state.prefStatus === "deferred"),
          onClick: () => onTogglePreference("deferred")
        }, "\u6682\u4E0D\u9009"),
        h("button", {
          type: "button",
          className: "wf-pref-chip is-neutral",
          disabled: state.submitting,
          "aria-pressed": String(state.prefStatus === "none_fit"),
          onClick: () => onTogglePreference("none_fit")
        }, "\u90FD\u4E0D\u5408\u9002")
      ])
    ]);
  }
  function buildOptionActions(opt, dim, state, candidates, onView) {
    const ids = getOptionCandidateIds(opt);
    if (!ids.length && !opt.anchor) return null;
    const targets = ids.length ? ids : [dim.whenCandidate];
    return h("div", { className: "wf-dim-opt-actions" }, targets.map((id) => {
      const current = id && id === state.activeCandidateId;
      const short = formatCandidateShort(id, candidates);
      let label = id ? `${short} \u2197` : "\u5B9A\u4F4D\u67E5\u770B \u2197";
      if (current) label = opt.anchor ? `${short} \xB7 \u5B9A\u4F4D \u2197` : `\u5F53\u524D \xB7 ${short}`;
      return h("button", {
        type: "button",
        className: `wf-dim-view-btn${current ? " is-current" : ""}`,
        disabled: state.submitting,
        dataset: id ? { wfViewCand: id } : {},
        "aria-label": `${label} \xB7 ${opt.label}`,
        onClick: () => onView(id, opt.anchor)
      }, label);
    }));
  }
  function buildChoicesSection({
    state,
    candidates,
    choices,
    preference,
    onToggleChoice,
    onViewCandidateFromChoice
  }) {
    if (!Array.isArray(choices) || choices.length === 0) return null;
    const visibleDims = getVisibleDimensions(choices, preference);
    const { answered, total } = countAnsweredVisibleDimensions(choices, state.choiceDraftsByDim, preference);
    return h("section", { dataset: { wfChoicesSection: "1" } }, [
      h("div", { className: "wf-choices-head" }, [
        h("h3", { className: "wf-section-title" }, "\u7EC6\u9879\u504F\u597D\uFF08\u53EF\u9009\uFF09"),
        h("span", { className: "wf-choices-count tabular", dataset: { wfChoicesCount: "1" } }, `\u5DF2\u9009 ${answered} / ${total}`)
      ]),
      visibleDims.length === 0 ? h("div", { className: "wf-empty" }, "\u8BF7\u5148\u9009\u62E9\u4E0A\u65B9\u5019\u9009\u504F\u597D\u4EE5\u5C55\u5F00\u5173\u8054\u7EC6\u9879") : h("div", { className: "wf-dim-list" }, visibleDims.map((dim) => {
        const draft = state.choiceDraftsByDim && Object.hasOwn(state.choiceDraftsByDim, dim.id) && state.choiceDraftsByDim[dim.id] || { status: "unanswered", optionIds: [] };
        const isMultiDim = dim.mode === "multi";
        const badges = [];
        if (dim.whenCandidate) {
          badges.push(h("span", { className: "wf-dim-badge" }, `\u4EC5${formatCandidateShort(dim.whenCandidate, candidates)}`));
        }
        if (isMultiDim) {
          badges.push(h("span", { className: "wf-dim-badge" }, "\u53EF\u591A\u9009"));
        }
        return h("div", {
          className: "wf-dim-card",
          role: "group",
          "aria-label": dim.label,
          dataset: { wfChoiceDim: dim.id }
        }, [
          h("div", { className: "wf-dim-head" }, [
            h("h4", { className: "wf-dim-title" }, dim.label),
            badges.length > 0 ? h("div", { className: "wf-dim-badges" }, badges) : null
          ]),
          ...dim.options.map((opt) => {
            const pressed = draft.status === "preferred" && Array.isArray(draft.optionIds) && draft.optionIds.includes(opt.id);
            return h("div", { className: "wf-dim-opt-row" }, [
              h("button", {
                type: "button",
                className: `wf-dim-opt-btn${isMultiDim ? " is-multi" : ""}`,
                disabled: state.submitting,
                dataset: { wfChoiceOpt: `${dim.id}:${opt.id}` },
                "aria-pressed": String(pressed),
                onClick: () => onToggleChoice(dim.id, "preferred", opt.id)
              }, opt.label),
              buildOptionActions(opt, dim, state, candidates, onViewCandidateFromChoice)
            ]);
          }),
          h("div", { className: "wf-dim-neutral" }, [
            h("button", {
              type: "button",
              className: "wf-dim-opt-btn",
              disabled: state.submitting,
              dataset: { wfChoiceNeutral: `${dim.id}:deferred` },
              "aria-pressed": String(draft.status === "deferred"),
              onClick: () => onToggleChoice(dim.id, "deferred")
            }, "\u6682\u4E0D\u9009"),
            h("button", {
              type: "button",
              className: "wf-dim-opt-btn",
              disabled: state.submitting,
              dataset: { wfChoiceNeutral: `${dim.id}:none_fit` },
              "aria-pressed": String(draft.status === "none_fit"),
              onClick: () => onToggleChoice(dim.id, "none_fit")
            }, "\u90FD\u4E0D\u5408\u9002")
          ])
        ]);
      }))
    ]);
  }
  function renderModal(ctx) {
    const {
      modalRoot,
      state,
      isMulti,
      candidates,
      choices,
      preference,
      hasAnyStylePreview,
      onClose,
      onToggleCompareOriginal,
      onBackToSummary,
      onRestoreHidden,
      onTogglePreference,
      onToggleChoice,
      onViewCandidateFromChoice,
      onSummaryNoteInput,
      onAddPageNote,
      onClearAll,
      onJumpOrEdit,
      onDelete
    } = ctx;
    modalRoot.textContent = "";
    if (!state.visible || !state.summaryOpen) return;
    if (state.summaryCollapsedForCompare) {
      const bar = h("div", {
        className: "wf-contrast-bar",
        role: "region",
        "aria-label": "\u5BF9\u6BD4\u539F\u8C8C\u72B6\u6001\u6761",
        dataset: { wfContrastBar: "1" },
        onPointerdown: (e) => e.stopPropagation(),
        onMousedown: (e) => e.stopPropagation(),
        onClick: (e) => e.stopPropagation()
      }, [
        h(
          "span",
          { className: "wf-contrast-label" },
          state.compareOriginalMode ? "\u6B63\u5728\u67E5\u770B\uFF1A\u9875\u9762\u539F\u8C8C" : "\u6B63\u5728\u67E5\u770B\uFF1A\u5FAE\u8C03\u9884\u89C8"
        ),
        h("button", {
          type: "button",
          className: "wf-contrast-btn",
          dataset: { wfCompareOrig: "1" },
          "aria-pressed": String(Boolean(state.compareOriginalMode)),
          onClick: () => onToggleCompareOriginal({ fromSummary: true })
        }, [svgIcon("eye", 12), state.compareOriginalMode ? "\u5207\u6362\u5FAE\u8C03\u9884\u89C8" : "\u5207\u6362\u9875\u9762\u539F\u8C8C"]),
        h("button", {
          type: "button",
          className: "wf-contrast-btn is-primary",
          dataset: { wfBackToSummary: "1" },
          onClick: onBackToSummary
        }, "\u8FD4\u56DE\u6C47\u603B")
      ]);
      modalRoot.appendChild(bar);
      return;
    }
    const hasChoices = Array.isArray(choices) && choices.length > 0;
    const backdrop = h("div", {
      className: "wf-modal-backdrop",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": "\u53CD\u9988\u6C47\u603B",
      onPointerdown: (e) => e.stopPropagation(),
      onMousedown: (e) => e.stopPropagation(),
      onClick: (e) => {
        e.stopPropagation();
        if (e.target === backdrop) onClose();
      }
    });
    const prefSection = buildPreferenceSection({ state, isMulti, candidates, onTogglePreference });
    const choicesSection = buildChoicesSection({
      state,
      candidates,
      choices,
      preference,
      onToggleChoice,
      onViewCandidateFromChoice
    });
    const notesSection = h("section", null, [
      h("h3", { className: "wf-section-title" }, `\u6279\u6CE8\uFF08${state.annotations.length}\uFF09`),
      buildNotesListNode({ state, isMulti, candidates, onJumpOrEdit, onDelete, onRestoreHidden })
    ]);
    const summaryNoteSection = h("section", null, [
      h("h3", { className: "wf-section-title" }, "\u603B\u5907\u6CE8\uFF08\u53EF\u9009\uFF09"),
      h("textarea", {
        className: "wf-textarea",
        dataset: { wfSummaryNote: "1" },
        style: { minHeight: "60px" },
        placeholder: "\u8865\u5145\u6574\u4F53\u5EFA\u8BAE\uFF08\u53EF\u9009\uFF09...",
        disabled: state.submitting,
        value: state.summaryNote,
        onInput: onSummaryNoteInput
      })
    ]);
    const bodyNode = hasChoices ? h("div", { className: "wf-modal-columns", dataset: { wfModalColumns: "1" } }, [
      h("div", { className: "wf-modal-col" }, [prefSection, choicesSection]),
      h("div", { className: "wf-modal-col" }, [notesSection, summaryNoteSection])
    ]) : h("div", { className: "wf-modal-body" }, [prefSection, notesSection, summaryNoteSection]);
    const modal = h("div", { className: `wf-card wf-modal${hasChoices ? " is-dual-col" : ""}` }, [
      h("div", { className: "wf-modal-head" }, [
        h("h2", { className: "wf-modal-title" }, "\u53CD\u9988\u6C47\u603B"),
        h("div", { className: "wf-row-gap" }, [
          (hasAnyStylePreview || state.compareOriginalMode) && onToggleCompareOriginal ? h("button", {
            type: "button",
            className: "wf-mini-btn",
            dataset: { wfCompareOrig: "1" },
            "aria-pressed": String(Boolean(state.compareOriginalMode)),
            onClick: () => onToggleCompareOriginal({ fromSummary: true })
          }, [svgIcon("eye", 11), state.compareOriginalMode ? "\u6062\u590D\u9884\u89C8" : "\u5BF9\u6BD4\u539F\u8C8C"]) : null,
          h("button", {
            type: "button",
            className: "wf-mini-btn",
            disabled: state.submitting,
            onClick: onAddPageNote
          }, "+ \u8865\u5145\u6574\u9875\u610F\u89C1"),
          state.annotations.length > 0 ? h("button", {
            type: "button",
            className: "wf-mini-btn",
            disabled: state.submitting,
            onClick: onClearAll
          }, "\u6E05\u7A7A\u5168\u90E8") : null,
          h("button", {
            type: "button",
            className: "wf-icon-btn",
            "aria-label": "\u5173\u95ED\u6C47\u603B\u5361",
            onClick: onClose
          }, svgIcon("close", 15))
        ])
      ]),
      bodyNode,
      buildModalFooterNode(ctx)
    ]);
    backdrop.appendChild(modal);
    modalRoot.appendChild(backdrop);
  }

  // src/runtime/transport.mjs
  function mapHttpErrorCode(status, bodyCode) {
    if (status === 401 || status === 403) return "unauthorized";
    if (bodyCode === "idempotencyConflict") return "conflict";
    if (status === 410) return "expired";
    if (status === 413 || bodyCode === "too_large" || bodyCode === "payloadTooLarge") return "too_large";
    if (status === 415 || status === 422 || bodyCode === "invalid_image" || bodyCode === "invalidImage") return "invalid_image";
    return "server_error";
  }
  function createExtensionBridgeTransport() {
    function sendExtMessage(msg) {
      return new Promise((resolve) => {
        try {
          if (typeof chrome === "undefined" || !chrome.runtime || typeof chrome.runtime.sendMessage !== "function") {
            resolve({ ok: false, code: "offline", message: "\u672A\u68C0\u6D4B\u5230 Chrome \u6269\u5C55\u8FD0\u884C\u73AF\u5883" });
            return;
          }
          chrome.runtime.sendMessage(msg, (resp) => {
            if (chrome.runtime.lastError) {
              resolve({ ok: false, code: "offline", message: "\u6269\u5C55\u540E\u53F0\u8FDE\u63A5\u5931\u8D25\uFF0C\u8BF7\u5237\u65B0\u9875\u9762\u6216\u91CD\u65B0\u70B9\u51FB\u6269\u5C55\u56FE\u6807" });
              return;
            }
            resolve(resp || { ok: false, code: "offline", message: "\u6269\u5C55\u540E\u53F0\u672A\u8FD4\u56DE\u54CD\u5E94" });
          });
        } catch {
          resolve({ ok: false, code: "offline", message: "\u8C03\u7528\u6269\u5C55\u540E\u53F0\u5931\u8D25" });
        }
      });
    }
    return {
      kind: "extension-bridge",
      async checkHealth() {
        const res = await sendExtMessage({ type: "wf:health" });
        if (res && res.connected) {
          return {
            connected: true,
            paired: Boolean(res.paired),
            expiresAt: res.expiresAt,
            batchCount: res.batchCount,
            outLabel: res.outLabel
          };
        }
        return {
          connected: false,
          paired: Boolean(res && res.paired),
          error: res && (res.error || res.message) || "\u672C\u5730\u63A5\u6536\u5668\u672A\u8FDE\u63A5"
        };
      },
      async submit(payload) {
        const res = await sendExtMessage({ type: "wf:submit", payload });
        if (res && res.ok) {
          return { ok: true, batchId: res.batchId, deduplicated: Boolean(res.deduplicated) };
        }
        return {
          ok: false,
          code: res && res.code || "offline",
          message: res && res.message || "\u53D1\u9001\u5230\u672C\u5730\u63A5\u6536\u5668\u5931\u8D25\uFF0C\u5DF2\u4FDD\u7559\u5168\u90E8\u8349\u7A3F\u4E0E\u56FE\u7247"
        };
      }
    };
  }
  function createDirectReceiverHttpTransport(getPairing) {
    return {
      kind: "direct-receiver-http",
      async checkHealth() {
        const pairing = getPairing();
        if (!pairing) {
          return { connected: false, error: "\u5C1A\u672A\u7C98\u8D34\u914D\u5BF9\u7801" };
        }
        try {
          const res = await fetch(`${pairing.endpoint}/health`, {
            method: "GET",
            headers: { Authorization: `Bearer ${pairing.token}` },
            cache: "no-store"
          });
          let data = null;
          try {
            data = await res.json();
          } catch {
          }
          if (res.ok && data && data.ok) {
            return {
              connected: true,
              expiresAt: data.expiresAt,
              batchCount: data.batchCount,
              outLabel: data.outLabel
            };
          }
          if (res.status === 401 || res.status === 403) {
            return { connected: false, error: "\u914D\u5BF9\u4EE4\u724C\u65E0\u6548\u6216\u5DF2\u88AB\u62D2\u7EDD\uFF0C\u8BF7\u91CD\u65B0\u7C98\u8D34\u914D\u5BF9\u7801" };
          }
          return { connected: false, error: data && data.message || `\u63A5\u6536\u5668\u54CD\u5E94\u5F02\u5E38 (${res.status})` };
        } catch {
          return { connected: false, error: "\u65E0\u6CD5\u8FDE\u63A5\u672C\u5730\u63A5\u6536\u5668\uFF08\u53EF\u80FD\u5DF2\u505C\u6B62\u3001\u8FC7\u671F\u6216\u7AEF\u53E3\u4E0D\u53EF\u8FBE\uFF09" };
        }
      },
      async submit(payload) {
        const pairing = getPairing();
        if (!pairing) {
          return { ok: false, code: "offline", message: "\u5C1A\u672A\u914D\u5BF9\u672C\u5730\u63A5\u6536\u5668\uFF0C\u8BF7\u7C98\u8D34\u914D\u5BF9\u7801\u6216\u6539\u7528\u79BB\u7EBF\u5BFC\u51FA" };
        }
        try {
          const res = await fetch(`${pairing.endpoint}/batches`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${pairing.token}`
            },
            body: JSON.stringify(payload)
          });
          let data = null;
          try {
            data = await res.json();
          } catch {
          }
          if ((res.status === 200 || res.status === 201) && data && data.ok) {
            return { ok: true, batchId: data.batchId, deduplicated: Boolean(data.deduplicated) };
          }
          const code = mapHttpErrorCode(res.status, data && data.code);
          const fallbackMsg = {
            unauthorized: "\u63A5\u6536\u5668\u9274\u6743\u5931\u8D25\uFF08\u4EE4\u724C\u65E0\u6548\u6216\u5DF2\u8FC7\u671F\uFF09\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9",
            expired: "\u63A5\u6536\u5668\u4F1A\u8BDD\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u542F\u63A5\u6536\u5668\u5E76\u91CD\u65B0\u914D\u5BF9",
            conflict: "\u5E42\u7B49\u952E\u51B2\u7A81\uFF08\u5185\u5BB9\u5DF2\u53D8\u66F4\uFF09\uFF0C\u8BF7\u91CD\u8BD5\u6216\u91CD\u65B0\u63D0\u4EA4",
            too_large: "\u63D0\u4EA4\u8F7D\u8377\u8D85\u8FC7 32 MiB \u6216\u5355\u56FE\u8D85\u8FC7 10 MiB \u4E0A\u9650",
            invalid_image: "\u5305\u542B\u4E0D\u88AB\u5141\u8BB8\u6216\u635F\u574F\u7684\u56FE\u7247\u9644\u4EF6",
            server_error: `\u672C\u5730\u63A5\u6536\u5668\u5904\u7406\u5931\u8D25 (${res.status})`
          }[code] || "\u53D1\u9001\u5931\u8D25";
          return {
            ok: false,
            code,
            message: data && data.message || fallbackMsg
          };
        } catch {
          return {
            ok: false,
            code: "offline",
            message: "\u65E0\u6CD5\u8FDE\u63A5\u672C\u5730\u63A5\u6536\u5668\uFF08\u5DF2\u505C\u6B62\u6216\u7F51\u7EDC\u4E0D\u53EF\u8FBE\uFF09\uFF0C\u8349\u7A3F\u4E0E\u56FE\u7247\u5DF2\u5B8C\u6574\u4FDD\u7559"
          };
        }
      }
    };
  }
  function createAgentBrowserPullTransport(onLock) {
    return {
      kind: "agent-browser-pull",
      async checkHealth() {
        return { connected: true };
      },
      async submit(payload) {
        onLock(payload);
        return { ok: true, batchId: "pending-pull", deduplicated: false };
      }
    };
  }
  function createOfflineExportTransport() {
    return {
      kind: "offline-export",
      async checkHealth() {
        return { connected: false, error: "\u79BB\u7EBF\u6A21\u5F0F\uFF08\u672A\u914D\u5BF9\u672C\u5730\u63A5\u6536\u5668\uFF09" };
      },
      async submit() {
        return { ok: false, code: "offline", message: "\u5F53\u524D\u5904\u4E8E\u79BB\u7EBF\u6A21\u5F0F\uFF0C\u8BF7\u7C98\u8D34\u914D\u5BF9\u7801\u76F4\u8FDE\u6216\u4F7F\u7528\u590D\u5236 Markdown / \u4E0B\u8F7D JSON" };
      }
    };
  }

  // src/runtime/host-overlay.mjs
  function bootHostOverlay(config, rawAutoPair) {
    const { host, shadow, stage, topLayer } = createShadowMount();
    const isCompareHost = config.mode === "compare-host";
    const candidates = isCompareHost && Array.isArray(config.candidates) && config.candidates.length >= 2 ? config.candidates.map((c) => ({ id: String(c.id), label: String(c.label || c.id) })) : null;
    const isMulti = Boolean(candidates);
    const choices = normalizeClientChoices(config.choices, candidates);
    const hasQuickChoices = isMulti || Boolean(choices);
    const selectionMode = config.selectionMode === "multi" ? "multi" : "single";
    const nonce = config.nonce ? String(config.nonce) : "";
    const source = config.source || "agent-browser";
    const draftStorageKey = buildDraftStorageKey({
      mode: config.mode,
      source,
      revision: config.revision !== void 0 ? config.revision : null,
      candidates,
      choices,
      pathname: typeof window !== "undefined" && window.location && window.location.pathname ? window.location.pathname : "/"
    });
    let initialInlinePairing = null;
    if (rawAutoPair && source !== "chrome-extension" && source !== "agent-browser" && typeof rawAutoPair.endpoint === "string" && typeof rawAutoPair.token === "string") {
      const parsedAuto = parsePairCode(`${rawAutoPair.endpoint}#${rawAutoPair.token}`);
      if (parsedAuto.ok) {
        initialInlinePairing = Object.assign({ autoPaired: true }, parsedAuto);
      }
    }
    const state = {
      mode: config.mode,
      source,
      title: config.title !== void 0 ? config.title : document.title || null,
      revision: config.revision !== void 0 ? config.revision : null,
      candidates,
      selectionMode,
      activeCandidateId: isMulti ? candidates[0].id : null,
      visible: true,
      tool: "browse",
      listOpen: false,
      quickChoicesOpen: false,
      quickChoicesPos: null,
      quickChoicesStepKey: null,
      quickChoicesOverview: false,
      framesWithEditor: /* @__PURE__ */ new Set(),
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
      prefStatus: "unanswered",
      prefCandidateIds: [],
      choiceDraftsByDim: /* @__PURE__ */ Object.create(null),
      summaryNote: "",
      lockedForPull: false,
      lockedPayload: null,
      submitting: false,
      deliveryBanner: null,
      inlinePairing: initialInlinePairing,
      pairInputValue: "",
      pairError: null,
      dirtyFrames: /* @__PURE__ */ new Set(),
      hostComposerDirty: false,
      hostMoveCardDirty: false,
      receiver: {
        checked: false,
        paired: Boolean(initialInlinePairing),
        connected: Boolean(initialInlinePairing),
        expiresAt: initialInlinePairing && rawAutoPair && rawAutoPair.expiresAt ? String(rawAutoPair.expiresAt) : null,
        batchCount: null,
        outLabel: initialInlinePairing && rawAutoPair && rawAutoPair.outLabel ? String(rawAutoPair.outLabel) : null,
        error: null
      }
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
    const bannerEl = h("div", { className: "wf-mode-banner", hidden: true });
    const dragShieldEl = h("div", { className: "wf-drag-shield", hidden: true });
    const dockRoot = h("div");
    const choicesRoot = h("div");
    const listRoot = h("div");
    const modalRoot = h("div");
    const dirtyGuardRoot = h("div");
    const toastEl = h("div", { className: "wf-toast", hidden: true, role: "status", "aria-live": "polite" });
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
      toastEl.classList.toggle("is-below-banner", !bannerEl.hidden);
      toastEl.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toastEl.hidden = true;
      }, 2800);
    }
    function hasAnyStyleOrTextPreview() {
      if (stylePreviewMgr && stylePreviewMgr.hasAnyActivePreview()) return true;
      return state.annotations.some((a) => Array.isArray(a.styleTweaks) && a.styleTweaks.length > 0 || Boolean(a.textOverride));
    }
    function buildPreferencePayload() {
      if (!isMulti) return null;
      if (state.prefStatus === "preferred" && state.prefCandidateIds.length > 0) {
        return {
          status: "preferred",
          mode: state.selectionMode,
          candidateIds: state.prefCandidateIds.slice()
        };
      }
      if (state.prefStatus === "deferred") return { status: "deferred" };
      if (state.prefStatus === "none_fit") return { status: "none_fit" };
      return { status: "unanswered" };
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
        candidateId: isMulti ? ann.candidateId || state.activeCandidateId : null,
        viewport: {
          w: ann.viewport && Number.isFinite(ann.viewport.w) ? ann.viewport.w : window.innerWidth,
          h: ann.viewport && Number.isFinite(ann.viewport.h) ? ann.viewport.h : window.innerHeight
        },
        target: ann.target,
        comment: ann.comment,
        attachments: (ann.attachments || []).filter((att) => !att.missing && att.dataBase64).map((att) => ({
          clientId: att.clientId,
          filename: att.filename,
          mime: att.mime,
          dataBase64: att.dataBase64
        }))
      };
      if (Array.isArray(ann.styleTweaks) && ann.styleTweaks.length > 0) {
        out.styleTweaks = ann.styleTweaks.map((t) => ({
          property: t.property,
          original: t.original,
          value: t.value
        }));
      }
      if (ann.textOverride) {
        out.textOverride = {
          original: ann.textOverride.original,
          value: ann.textOverride.value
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
          options: dim.options.map(serializeChoiceOption)
        })) : null,
        choiceAnswers: buildChoiceAnswersPayload(choices, state.choiceDraftsByDim, preference),
        annotations: state.annotations.map(serializeAnnotationForPayload),
        summaryNote: state.summaryNote && state.summaryNote.trim() ? state.summaryNote.trim() : null,
        verdictSemantics: "feedback-only"
      };
    }
    function getExistingBatchImageStats(excludeEditId) {
      let imageCount = 0;
      let estimatedBytes = 1024;
      for (const ann of state.annotations) {
        if (excludeEditId && ann.id === excludeEditId) continue;
        estimatedBytes += utf8ByteLength(ann.comment || "") + 400;
        for (const att of ann.attachments || []) {
          if (att.missing || !att.dataBase64) continue;
          imageCount += 1;
          estimatedBytes += att.dataBase64.length + 160;
        }
      }
      return { imageCount, estimatedBytes };
    }
    function validateBatchBeforeDelivery(payload) {
      if (hasMissingAttachments()) {
        return "\u90E8\u5206\u6279\u6CE8\u5305\u542B\u5237\u65B0\u540E\u4E22\u5931\u7684\u56FE\u7247\u5360\u4F4D\uFF0C\u8BF7\u5148\u5728\u5BF9\u5E94\u6761\u76EE\u4E2D\u91CD\u65B0\u7C98\u8D34\u6216\u79FB\u9664\u7F3A\u5931\u56FE\u7247\u3002";
      }
      let imgCount = 0;
      for (const ann of payload.annotations) {
        for (const att of ann.attachments) {
          imgCount += 1;
          const decodedBytes = decodedBase64Bytes(att.dataBase64);
          if (decodedBytes > MAX_IMAGE_BYTES) {
            return `\u56FE\u7247\u300C${att.filename}\u300D\u8D85\u8FC7\u5355\u56FE 10 MiB \u4E0A\u9650\u3002`;
          }
        }
      }
      if (imgCount > MAX_BATCH_IMAGES) {
        return `\u5355\u6279\u56FE\u7247\u6570\u91CF (${imgCount}) \u8D85\u8FC7 ${MAX_BATCH_IMAGES} \u5F20\u4E0A\u9650\u3002`;
      }
      const totalBytes = utf8ByteLength(JSON.stringify(payload));
      if (totalBytes > MAX_PAYLOAD_BYTES) {
        return `\u9884\u4F30\u8BF7\u6C42\u4F53 (${formatBytes(totalBytes)}) \u8D85\u8FC7 32 MiB \u4E0A\u9650\uFF0C\u8BF7\u51CF\u5C11\u56FE\u7247\u540E\u91CD\u8BD5\u3002`;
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
      if (state.source === "chrome-extension") return extTransport;
      if (state.source === "agent-browser") return pullTransport;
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
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          await navigator.clipboard.writeText(md);
        } else {
          const ta = h("textarea", { value: md, style: { position: "fixed", opacity: "0", left: "-9999px" } });
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          ta.remove();
        }
        state.deliveryBanner = { kind: "ok", text: "\u5DF2\u590D\u5236\u79BB\u7EBF Markdown\uFF08\u56FE\u7247\u5DF2\u6309\u6587\u4EF6\u540D\u5360\u4F4D\uFF0C\u4E0D\u542B base64\uFF09\u3002" };
        showToast("\u5DF2\u590D\u5236 Markdown");
      } catch {
        state.deliveryBanner = { kind: "warn", text: "\u526A\u8D34\u677F\u6743\u9650\u53D7\u9650\uFF0C\u5DF2\u5728\u4E0B\u65B9\u5C55\u5F00 Markdown \u7EAF\u6587\u672C\u9884\u89C8\u4F9B\u624B\u52A8\u590D\u5236\u3002" };
      }
      state.showMdPreview = true;
      state.offlineExportOpen = false;
      renderAll();
    }
    function downloadJson() {
      const payload = state.lockedForPull && state.lockedPayload ? state.lockedPayload : buildRawPayload();
      const err = validateBatchBeforeDelivery(payload);
      if (err) {
        state.deliveryBanner = { kind: "error", text: err };
        renderAll();
        return;
      }
      const json = JSON.stringify(payload, null, 2);
      state.batchExportedOrLocked = true;
      saveDraft();
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const ts = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const filename = `web-feedback-${ts}.json`;
      const a = h("a", { href: url, download: filename });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      state.deliveryBanner = { kind: "ok", text: `\u5DF2\u4E0B\u8F7D ${filename}\uFF0C\u53EF\u901A\u8FC7 ingest --file \u843D\u76D8\u4FDD\u5B58\u56FE\u7247\u4E0E\u6279\u6B21\u3002` };
      renderAll();
      showToast("\u5DF2\u89E6\u53D1 JSON \u4E0B\u8F7D");
    }
    const frameSourceMap = typeof WeakMap === "function" ? /* @__PURE__ */ new WeakMap() : null;
    function getCandidateFrames() {
      return Array.from(document.querySelectorAll("iframe.wf-candidate-frame"));
    }
    function refreshFrameSourceMap() {
      if (!isCompareHost || !candidates || !frameSourceMap) return;
      const validIds = new Set(candidates.map((c) => c.id));
      for (const frame of getCandidateFrames()) {
        const cid = frame.getAttribute("data-candidate-id");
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
        cid = matched ? matched.getAttribute("data-candidate-id") : null;
      }
      if (!cid || !candidates.some((c) => c.id === cid)) return null;
      return cid;
    }
    function resolveComparePagePath(rawPath) {
      const hostBasePath = sanitizePagePath({ pathname: window.location.pathname || "/", hash: "" });
      if (typeof rawPath !== "string" || !rawPath.trim()) {
        return sanitizePagePath(window.location);
      }
      const trimmed = rawPath.trim();
      const srcdocMatch = /^(?:about:)?\/?srcdoc(?:#([\s\S]*))?$/i.exec(trimmed);
      if (srcdocMatch) {
        const frameHash = srcdocMatch[1] !== void 0 ? `#${srcdocMatch[1]}` : "";
        return sanitizePagePath({ pathname: hostBasePath, hash: frameHash });
      }
      if (trimmed.startsWith("#")) {
        return sanitizePagePath({ pathname: hostBasePath, hash: trimmed });
      }
      return sanitizePagePath(trimmed);
    }
    function postToFrame(candId, type, extra) {
      const frame = getCandidateFrames().find((f) => f.getAttribute("data-candidate-id") === candId);
      if (!frame || !frame.contentWindow) return;
      try {
        frame.contentWindow.postMessage(Object.assign({
          channel: COMPARE_CHANNEL,
          nonce,
          type
        }, extra || {}), "*");
      } catch {
      }
    }
    function postToAllFrames(type, extra) {
      for (const frame of getCandidateFrames()) {
        if (!frame.contentWindow) continue;
        try {
          frame.contentWindow.postMessage(Object.assign({
            channel: COMPARE_CHANNEL,
            nonce,
            type
          }, extra || {}), "*");
        } catch {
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
              ...Array.isArray(ann.styleTweaks) && ann.styleTweaks.length > 0 ? { styleTweaks: ann.styleTweaks } : {},
              ...ann.textOverride ? { textOverride: ann.textOverride } : {},
              attachmentsCount: (ann.attachments || []).filter((a) => !a.missing).length,
              attachments: ann.attachments || []
            });
          }
        });
        postToFrame(cand.id, "wf:sync-annotations", {
          annotations: mapped,
          batchStats: getExistingBatchImageStats(null)
        });
      }
    }
    function applyCandidateFrameVisibility() {
      if (!isCompareHost) return;
      for (const frame of getCandidateFrames()) {
        const cid = frame.getAttribute("data-candidate-id");
        const active = cid === state.activeCandidateId;
        frame.style.visibility = active ? "visible" : "hidden";
        frame.style.pointerEvents = active ? "auto" : "none";
        frame.style.zIndex = active ? "1" : "0";
      }
    }
    function switchCandidate(candId, { restoreFocus = false } = {}) {
      if (!isMulti || !candidates.some((c) => c.id === candId) || state.activeCandidateId === candId) return;
      const prevCandId = state.activeCandidateId;
      cancelAnchor();
      if (state.tool === "move-pick-dest") {
        state.tool = "browse";
      }
      state.activeCandidateId = candId;
      applyCandidateFrameVisibility();
      postToFrame(prevCandId, "wf:set-frame-active", { active: false });
      postToFrame(prevCandId, "wf:set-tool", { tool: "browse" });
      postToFrame(candId, "wf:set-frame-active", { active: true });
      postToFrame(candId, "wf:set-tool", { tool: state.tool === "page" ? "browse" : state.tool });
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
    const stylePreviewMgr = isCompareHost ? null : createStylePreviewManager({
      overlayHost: host,
      onHiddenChange: () => {
        if (capture) capture.scheduleRenderPins();
      },
      onCompareOriginalChange: (enabled) => {
        state.compareOriginalMode = Boolean(enabled);
        renderAll();
      }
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
    const moveCardCtrl = isCompareHost ? null : createMoveCardController({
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
          showToast("\u5DF2\u66F4\u65B0\u79FB\u52A8\u610F\u56FE");
        } else {
          const id = `ann-${generateUuid().slice(0, 8)}`;
          if (capture) capture.registerMoveElements(id, data.sourceEl, data.destEl);
          state.annotations.push({
            id,
            createdAt: (/* @__PURE__ */ new Date()).toISOString(),
            pagePath: sanitizePagePath(window.location),
            candidateId: null,
            viewport: { w: window.innerWidth, h: window.innerHeight },
            target: data.target,
            comment: data.comment,
            attachments: data.attachments || []
          });
          showToast("\u5DF2\u4FDD\u5B58\u79FB\u52A8\u610F\u56FE");
        }
        saveDraft();
        renderAll();
      },
      onDelete: (delId) => {
        deleteAnnotation(delId);
      }
    });
    const composerCtrl = createComposerController({
      shadow: stage,
      dragShieldEl,
      stylePreviewMgr,
      onOpen: clearToast,
      onShowHover: (el) => {
        if (capture) capture.showHoverForElement(el);
      },
      onHideHover: () => {
        if (capture) capture.hideHoverBox();
      },
      onDirtyChange: (dirty) => {
        state.hostComposerDirty = Boolean(dirty);
        syncQuickVisibility();
        syncTopLayer();
      },
      onStartMove: isCompareHost ? null : ({ sourceEl, sourceSnapshot, comment, attachments }) => {
        if (moveCardCtrl) moveCardCtrl.close();
        if (capture) capture.setPendingMoveSource({ el: sourceEl, snapshot: sourceSnapshot, comment, attachments });
        state.tool = "move-pick-dest";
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
              label: describeTargetShort(data.target)
            });
          }
          showToast("\u5DF2\u66F4\u65B0\u6279\u6CE8");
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
              label: describeTargetShort(data.target)
            });
          }
          const entry = {
            id,
            createdAt: (/* @__PURE__ */ new Date()).toISOString(),
            pagePath: sanitizePagePath(window.location),
            candidateId: isMulti ? data.candidateId || state.activeCandidateId : null,
            viewport: { w: window.innerWidth, h: window.innerHeight },
            target: data.target,
            comment: data.comment,
            attachments: data.attachments
          };
          if (data.styleTweaks && data.styleTweaks.length > 0) entry.styleTweaks = data.styleTweaks;
          if (data.textOverride) entry.textOverride = data.textOverride;
          state.annotations.push(entry);
          showToast(data.editId ? "\u539F\u6279\u6CE8\u5DF2\u63D0\u4EA4\uFF0C\u5DF2\u4F5C\u4E3A\u65B0\u6279\u6CE8\u4FDD\u5B58" : "\u5DF2\u4FDD\u5B58\u6279\u6CE8");
        }
        saveDraft();
        if (isCompareHost) syncAnnotationsToFrames();
        renderAll();
      },
      onDelete: (delId) => {
        deleteAnnotation(delId);
      }
    });
    function openStandaloneEdit(ann, anchorPoint, { autoFocus = true } = {}) {
      const samePage = ann && ann.pagePath === sanitizePagePath(window.location);
      if (ann.target && ann.target.kind === "move" && moveCardCtrl) {
        composerCtrl.close();
        const srcEl = samePage && capture ? capture.resolveAnchorElement(ann) : null;
        const dstEl = samePage && capture ? capture.resolveMoveDestElement(ann) : null;
        moveCardCtrl.open({
          editId: ann.id,
          candidateId: ann.candidateId,
          sourceSnapshot: ann.target.source,
          sourceEl: srcEl,
          destSnapshot: ann.target.destination,
          destEl: dstEl,
          relation: ann.target.relation,
          comment: ann.comment || "",
          attachments: ann.attachments || [],
          anchorPoint,
          autoFocus
        });
        return;
      }
      if (moveCardCtrl) moveCardCtrl.close();
      const el = samePage ? ann.target && ann.target.kind === "element" && ann.target.precision === "element" ? resolveStandalonePreviewElement(ann) : capture ? capture.resolveAnchorElement(ann) : null : null;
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
        textOverride: ann.textOverride || null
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
          const curPathname = sanitizePagePath({ pathname: window.location.pathname || "/", hash: "" });
          return state.annotations.map((ann, idx) => ({ ann, index: idx + 1 })).filter(({ ann }) => (ann.pagePath || "/").split("#")[0] === curPathname);
        },
        getHiddenPlaceholders: () => stylePreviewMgr ? stylePreviewMgr.getHiddenPlaceholders() : [],
        getActiveMoveCard: () => moveCardCtrl ? moveCardCtrl.getCard() : null,
        onOpenNewComposer: (opts) => {
          if (hasHostDirtyEditor()) {
            showToast("\u5F53\u524D\u6709\u672A\u4FDD\u5B58\u6279\u6CE8\uFF0C\u8BF7\u5148\u4FDD\u5B58\u6216\u53D6\u6D88");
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
            showToast("\u5F53\u524D\u6709\u672A\u4FDD\u5B58\u6279\u6CE8\uFF0C\u8BF7\u5148\u4FDD\u5B58\u6216\u53D6\u6D88");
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
            showToast("\u5F53\u524D\u6709\u672A\u4FDD\u5B58\u6279\u6CE8\uFF0C\u8BF7\u5148\u4FDD\u5B58\u6216\u53D6\u6D88");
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
        onToast: showToast
      });
    }
    stage.append(bannerEl, dragShieldEl, choicesRoot, dockRoot, listRoot, modalRoot, dirtyGuardRoot, toastEl);
    function syncTopLayer() {
      topLayer.setActiveState({
        visible: state.visible,
        surfaceActive: Boolean(composerCtrl.getComposer() || moveCardCtrl?.getCard() || state.listOpen || state.dirtyGuardOpen || state.summaryOpen && !state.summaryCollapsedForCompare)
      });
    }
    function setTool(nextTool, { toggle = false } = {}) {
      cancelAnchor();
      if (nextTool === "page") {
        if (hasHostDirtyEditor()) {
          showToast("\u5F53\u524D\u6709\u672A\u4FDD\u5B58\u6279\u6CE8\uFF0C\u8BF7\u5148\u4FDD\u5B58\u6216\u53D6\u6D88");
          focusHostEditor();
          return;
        }
        if (isCompareHost && state.activeCandidateId && state.dirtyFrames.has(state.activeCandidateId)) {
          showToast("\u5F53\u524D\u65B9\u6848\u6709\u672A\u4FDD\u5B58\u6279\u6CE8\uFF0C\u8BF7\u5148\u4FDD\u5B58\u6216\u53D6\u6D88");
          postToFrame(state.activeCandidateId, "wf:focus-composer");
          return;
        }
        state.tool = "browse";
        state.listOpen = false;
        state.summaryOpen = false;
        state.summaryCollapsedForCompare = false;
        state.dirtyGuardOpen = false;
        if (capture) capture.syncMaskVisibility();
        if (isCompareHost) postToAllFrames("wf:set-tool", { tool: "browse" });
        if (moveCardCtrl) moveCardCtrl.close();
        composerCtrl.open({
          candidateId: isMulti ? state.activeCandidateId : null,
          target: { kind: "page", precision: "page" },
          targetEl: null,
          elStack: [],
          anchorPoint: { x: window.innerWidth / 2, y: Math.min(220, window.innerHeight * 0.3) }
        });
        renderAll();
        return;
      }
      const isToggleSameMove = toggle && nextTool === "move-pick-source" && (state.tool === "move-pick-source" || state.tool === "move-pick-dest");
      const resolved = toggle && state.tool === nextTool && nextTool !== "browse" || isToggleSameMove ? "browse" : nextTool;
      state.tool = resolved;
      if (resolved !== "browse") {
        state.listOpen = false;
        state.summaryOpen = false;
        state.summaryCollapsedForCompare = false;
        state.dirtyGuardOpen = false;
        if (composerCtrl.getComposer() && !composerCtrl.isDirty()) composerCtrl.close();
        if (moveCardCtrl && moveCardCtrl.getCard() && !moveCardCtrl.isDirty()) moveCardCtrl.close();
      }
      if (capture) capture.syncMaskVisibility();
      if (isCompareHost) {
        postToAllFrames("wf:set-tool", { tool: "browse" });
        if (resolved !== "browse" && state.activeCandidateId) {
          postToFrame(state.activeCandidateId, "wf:set-tool", { tool: resolved });
        }
      }
      renderAll();
    }
    function syncCompareOriginalMode(enabled) {
      state.compareOriginalMode = Boolean(enabled);
      if (stylePreviewMgr) stylePreviewMgr.setCompareOriginal(state.compareOriginalMode);
      if (isCompareHost) postToAllFrames("wf:set-compare-original", { enabled: state.compareOriginalMode });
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
      const nextTweaks = found.styleTweaks.filter((t) => !(t.property === "display" && t.value === "none"));
      if (nextTweaks.length === found.styleTweaks.length) return;
      const ownerCandId = found.candidateId;
      markDraftMutated();
      if (nextTweaks.length > 0) {
        found.styleTweaks = nextTweaks;
      } else {
        delete found.styleTweaks;
      }
      const stillHasContent = Boolean(
        found.comment && found.comment.trim() || found.attachments && found.attachments.length > 0 || found.styleTweaks && found.styleTweaks.length > 0 || found.textOverride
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
          postToFrame(ownerCandId, "wf:close-editor-if-id", { id, preserveDirtyHidden: true });
        }
      } else {
        if (composerCtrl.getComposer() && composerCtrl.getComposer().editId === id) {
          composerCtrl.restoreDraftDisplay({ syncBaseline: true });
        }
        if (isCompareHost && ownerCandId) {
          postToFrame(ownerCandId, "wf:restore-editor-display-if-id", { id, syncBaseline: true });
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
      showToast("\u5DF2\u6062\u590D\u663E\u793A");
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
        postToFrame(ownerCandId, "wf:close-editor-if-id", { id });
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
      showToast("\u5DF2\u5220\u9664\u6279\u6CE8");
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
        postToAllFrames("wf:discard-composer");
        syncAnnotationsToFrames();
      }
      renderAll();
      showToast("\u5DF2\u6E05\u7A7A\u5168\u90E8\u6279\u6CE8");
    }
    function jumpOrEditAnnotation(ann, openEdit) {
      if (openEdit && state.submitting) return;
      if (openEdit) {
        if (hasHostDirtyEditor()) {
          showToast("\u5F53\u524D\u6709\u672A\u4FDD\u5B58\u6279\u6CE8\uFF0C\u8BF7\u5148\u4FDD\u5B58\u6216\u53D6\u6D88");
          focusHostEditor();
          return;
        }
        if (isCompareHost && ann.target && ann.target.kind !== "page") {
          const targetCand = ann.candidateId || state.activeCandidateId;
          if (targetCand && state.dirtyFrames.has(targetCand)) {
            state.listOpen = false;
            state.summaryOpen = false;
            state.summaryCollapsedForCompare = false;
            state.dirtyGuardOpen = false;
            if (targetCand !== state.activeCandidateId) switchCandidate(targetCand);
            else renderAll();
            showToast("\u5F53\u524D\u65B9\u6848\u6709\u672A\u4FDD\u5B58\u6279\u6CE8\uFF0C\u8BF7\u5148\u4FDD\u5B58\u6216\u53D6\u6D88");
            postToFrame(targetCand, "wf:focus-composer");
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
        if (ann.target && ann.target.kind === "page") {
          if (openEdit) {
            composerCtrl.open({
              editId: ann.id,
              candidateId: ann.candidateId,
              target: ann.target,
              targetEl: null,
              elStack: [],
              anchorPoint: { x: window.innerWidth / 2, y: 180 },
              comment: ann.comment,
              attachments: ann.attachments || []
            });
          }
        } else if (openEdit) {
          postToFrame(ann.candidateId || state.activeCandidateId, "wf:open-annotation", { id: ann.id });
        } else {
          postToFrame(ann.candidateId || state.activeCandidateId, "wf:locate-annotation", { id: ann.id });
        }
        renderAll();
        return;
      }
      const samePage = ann.pagePath === sanitizePagePath(window.location);
      const el = samePage ? ann.target && ann.target.kind === "element" && ann.target.precision === "element" ? resolveStandalonePreviewElement(ann) : capture ? capture.resolveAnchorElement(ann) : null : null;
      if (el) {
        try {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
        } catch {
        }
        if (capture) {
          capture.showHoverForElement(el);
          if (!openEdit) setTimeout(() => {
            if (!composerCtrl.getComposer() && !(moveCardCtrl && moveCardCtrl.getCard())) capture.hideHoverBox();
          }, 1400);
        }
      } else if (samePage && ann.target && ann.target.kind === "area" && ann.target.scroll) {
        window.scrollTo({ top: Math.max(0, ann.target.scroll.y), left: Math.max(0, ann.target.scroll.x), behavior: "smooth" });
      }
      if (openEdit) {
        const anchorPt = el ? (() => {
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.bottom + 8 };
        })() : { x: window.innerWidth / 2, y: 180 };
        openStandaloneEdit(ann, anchorPt);
      }
      renderAll();
    }
    function togglePreference(kind, candId) {
      if (!isMulti || state.submitting) return;
      markDraftMutated();
      if (kind === "deferred" || kind === "none_fit") {
        if (state.prefStatus === kind) {
          state.prefStatus = "unanswered";
          state.prefCandidateIds = [];
        } else {
          state.prefStatus = kind;
          state.prefCandidateIds = [];
        }
      } else if (kind === "preferred" && candId) {
        const cur = state.prefStatus === "preferred" ? state.prefCandidateIds.slice() : [];
        if (state.selectionMode === "single") {
          if (cur.includes(candId)) {
            state.prefStatus = "unanswered";
            state.prefCandidateIds = [];
          } else {
            state.prefStatus = "preferred";
            state.prefCandidateIds = [candId];
          }
        } else {
          const next = cur.includes(candId) ? cur.filter((x) => x !== candId) : [...cur, candId];
          if (next.length === 0) {
            state.prefStatus = "unanswered";
            state.prefCandidateIds = [];
          } else {
            state.prefStatus = "preferred";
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
        showToast(`${switched ? "\u5DF2\u5207\u6362\u81F3" : "\u5F53\u524D\u5DF2\u5728"} ${formatCandidateDisplay(candidate, candidates)}`);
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
          const targetRect = rawTargetRect && typeof rawTargetRect === "object" && ["left", "top", "right", "bottom", "width", "height"].every((k) => Number.isFinite(rawTargetRect[k])) ? rawTargetRect : null;
          if (openCard && targetRect) {
            const nextPos = computeQuickChoicesAvoidancePos(
              openCard.getBoundingClientRect(),
              targetRect,
              { width: window.innerWidth, height: window.innerHeight },
              { dockInset: window.innerWidth <= 640 ? 60 : 74 }
            );
            if (nextPos) {
              state.quickChoicesPos = nextPos;
              applyQuickChoicesPos(openCard, nextPos);
            }
          }
          const prefix = isMulti ? `${switched ? "\u5DF2\u5207\u6362\u81F3" : "\u5DF2\u5728"} ${short} \xB7 ` : "";
          showToast(`${prefix}\u5DF2\u5B9A\u4F4D\u5230 ${anchor}`);
        } else {
          const msg = `\u672A\u5728\u5F53\u524D\u89C6\u56FE\u627E\u5230\u951A\u70B9\u300C${anchor}\u300D\uFF0C\u53EF\u80FD\u4F4D\u4E8E\u5176\u4ED6\u9875\u7B7E\u6216\u5F39\u7A97\u5185`;
          showToast(switched ? `\u5DF2\u5207\u6362\u81F3 ${short}\uFF08${msg}\uFF09` : msg);
        }
      };
      const card = choicesRoot.firstElementChild;
      const { avoidTopPx, avoidBottomPx } = computeAnchorAvoidance(
        card ? card.getBoundingClientRect() : null,
        window.innerHeight
      );
      const timeout = 2e3;
      const deadline = Date.now() + timeout;
      pendingAnchor = { requestId, targetId, anchor, finish, timer: setTimeout(() => finish(false), timeout) };
      if (isMulti) {
        postToFrame(targetId, "wf:locate-anchor", { requestId, anchor, deadline, avoidTopPx, avoidBottomPx });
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
      if (!connected && state.deliveryBanner?.scope === "receiver-connected") {
        state.deliveryBanner = null;
      }
      state.receiver = {
        checked: true,
        paired: state.source === "chrome-extension" ? Boolean(res.paired) : Boolean(state.inlinePairing),
        connected,
        expiresAt: res.expiresAt || null,
        batchCount: typeof res.batchCount === "number" ? res.batchCount : null,
        outLabel: res.outLabel || null,
        error: res.error || null
      };
      if (state.summaryOpen && !state.summaryCollapsedForCompare) updateModalFooter(modalContext());
    }
    async function refreshReceiverHealth() {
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
      const res = await createDirectReceiverHttpTransport(() => parsed).checkHealth();
      if (seq !== healthRequestSeq) return;
      state.inlinePairing = res.connected ? parsed : null;
      state.pairPanelOpen = !res.connected;
      state.pairError = res.connected ? null : res.error || "\u65E0\u6CD5\u8FDE\u63A5\u672C\u5730\u63A5\u6536\u5668\uFF0C\u8BF7\u68C0\u67E5\u914D\u5BF9\u7801\u6216\u63A5\u6536\u5668\u72B6\u6001";
      if (res.connected) {
        state.pairInputValue = "";
        state.deliveryBanner = { kind: "ok", text: "\u5DF2\u8FDE\u63A5\u672C\u5730\u63A5\u6536\u5668", scope: "receiver-connected" };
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
      if (transport.kind === "agent-browser-pull") {
        api.lockForPull();
        return;
      }
      const payload = buildRawPayload();
      const validationErr = validateBatchBeforeDelivery(payload);
      if (validationErr) {
        state.deliveryBanner = { kind: "error", text: validationErr };
        renderModalView();
        return;
      }
      const submittedFingerprints = /* @__PURE__ */ new Map();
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
        state.annotations = state.annotations.filter((ann) => {
          const snap = submittedFingerprints.get(ann.id);
          if (!snap) return true;
          return annotationFingerprint(ann) !== snap;
        });
        if (state.summaryNote === submittedSummaryNote) {
          state.summaryNote = "";
        }
        if (state.prefStatus === submittedPrefStatus && state.prefCandidateIds.length === submittedPrefIds.length && state.prefCandidateIds.every((id, i) => id === submittedPrefIds[i])) {
          state.prefStatus = "unanswered";
          state.prefCandidateIds = [];
        }
        if (JSON.stringify(state.choiceDraftsByDim) === submittedChoicesSig) {
          state.choiceDraftsByDim = /* @__PURE__ */ Object.create(null);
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
        if (state.annotations.length === 0 && !state.summaryNote.trim() && state.prefStatus === "unanswered" && !hasAnyChoiceDraft(state.choiceDraftsByDim)) {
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
        showToast(`\u5DF2\u53D1\u9001\u53CD\u9988 ${res.batchId}${res.deduplicated ? "\uFF08\u53BB\u91CD\uFF09" : ""}`);
      } else {
        if (res.code === "conflict") {
          state.idempotencyKey = generateUuid();
          state.batchExportedOrLocked = false;
          saveDraft();
        }
        state.deliveryBanner = {
          kind: "error",
          text: `${res.message}\uFF08\u5168\u90E8\u6279\u6CE8\u4E0E\u56FE\u7247\u8349\u7A3F\u5747\u5DF2\u4FDD\u7559\uFF0C\u53EF\u91CD\u8BD5\u3001\u91CD\u65B0\u914D\u5BF9\u6216\u6539\u7528\u590D\u5236 Markdown / \u4E0B\u8F7D JSON\uFF09`
        };
        if (res.code === "offline" || res.code === "expired" || res.code === "unauthorized") {
          state.receiver.connected = false;
          state.receiver.error = res.message;
        }
        renderAll();
      }
    }
    function hasAnyDirtyDraft() {
      return Boolean(
        state.hostComposerDirty || state.hostMoveCardDirty || composerCtrl.isDirty() || moveCardCtrl && moveCardCtrl.isDirty() || state.dirtyFrames.size > 0
      );
    }
    function getOrderedDirtyCandidateIds() {
      if (!candidates) return [];
      return candidates.map((c) => c.id).filter((id) => state.dirtyFrames.has(id));
    }
    function openSummaryModalNow() {
      cancelAnchor();
      clearToast();
      state.tool = "browse";
      state.listOpen = false;
      state.dirtyGuardOpen = false;
      state.summaryCollapsedForCompare = false;
      if (composerCtrl.getComposer() && !composerCtrl.isDirty()) composerCtrl.close();
      if (moveCardCtrl && moveCardCtrl.getCard() && !moveCardCtrl.isDirty()) moveCardCtrl.close();
      if (capture) capture.syncMaskVisibility();
      if (isCompareHost) postToAllFrames("wf:close-clean-popovers");
      state.summaryOpen = true;
      renderAll();
      if (state.source === "chrome-extension" || state.inlinePairing) {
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
      const targetCand = state.activeCandidateId && state.dirtyFrames.has(state.activeCandidateId) ? state.activeCandidateId : dirtyIds[0];
      if (targetCand) {
        if (targetCand !== state.activeCandidateId) {
          switchCandidate(targetCand);
        } else {
          renderAll();
        }
        postToFrame(targetCand, "wf:focus-composer");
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
      if (isCompareHost) postToAllFrames("wf:discard-composer");
      openSummaryModalNow();
    }
    function renderDirtyGuard() {
      syncTopLayer();
      dirtyGuardRoot.textContent = "";
      if (!state.visible || !state.dirtyGuardOpen) return;
      const dirtyParts = [];
      if (state.hostComposerDirty || state.hostMoveCardDirty || hasHostDirtyEditor()) {
        dirtyParts.push(isMulti ? "\u6574\u9875\u7F16\u8F91\u6846" : "\u5F53\u524D\u9875\u9762\u7F16\u8F91\u6846");
      }
      for (const cid of getOrderedDirtyCandidateIds()) {
        dirtyParts.push(formatCandidateShort(cid, candidates));
      }
      const whereText = dirtyParts.length > 0 ? dirtyParts.join("\u3001") : "\u5F53\u524D\u7F16\u8F91\u6846";
      const backdrop = h("div", {
        className: "wf-modal-backdrop",
        role: "alertdialog",
        "aria-modal": "true",
        "aria-label": "\u672A\u4FDD\u5B58\u6279\u6CE8\u63D0\u9192",
        dataset: { wfDirtyGuard: "1" },
        onPointerdown: (e) => e.stopPropagation(),
        onMousedown: (e) => e.stopPropagation(),
        onClick: (e) => {
          e.stopPropagation();
          if (e.target === backdrop) {
            state.dirtyGuardOpen = false;
            renderAll();
          }
        }
      }, [
        h("div", { className: "wf-card wf-dirty-modal" }, [
          h("div", { className: "wf-row-between" }, [
            h("h3", { className: "wf-dirty-title" }, "\u5B58\u5728\u672A\u4FDD\u5B58\u7684\u6279\u6CE8\u7F16\u8F91"),
            h("button", {
              type: "button",
              className: "wf-icon-btn",
              "aria-label": "\u5173\u95ED\u63D0\u9192",
              onClick: () => {
                state.dirtyGuardOpen = false;
                renderAll();
              }
            }, svgIcon("close", 14))
          ]),
          h(
            "p",
            { className: "wf-dirty-desc" },
            `${whereText} \u8FD8\u6709\u672A\u4FDD\u5B58\u7684\u5185\u5BB9\u3002\u4F60\u53EF\u4EE5\u5148\u8FD4\u56DE\u4FDD\u5B58\uFF0C\u6216\u653E\u5F03\u8FD9\u4E9B\u672A\u4FDD\u5B58\u7F16\u8F91\u540E\u76F4\u63A5\u6253\u5F00\u53CD\u9988\u6C47\u603B\u3002`
          ),
          h("div", { className: "wf-dirty-actions" }, [
            h("button", {
              type: "button",
              className: "wf-btn",
              dataset: { wfDirtyDiscard: "1" },
              onClick: discardAllDirtyAndOpenSummary
            }, "\u653E\u5F03\u5168\u90E8\u672A\u4FDD\u5B58\u7F16\u8F91\u5E76\u6253\u5F00\u6C47\u603B"),
            h("button", {
              type: "button",
              className: "wf-btn wf-btn-accent",
              dataset: { wfDirtyReturn: "1" },
              onClick: returnToFirstDirtyDraft
            }, "\u8FD4\u56DE\u4FDD\u5B58")
          ])
        ])
      ]);
      dirtyGuardRoot.appendChild(backdrop);
    }
    function renderModeBanner() {
      bannerEl.textContent = "";
      const useConstructableStyles2 = getUseConstructableStyles();
      if (state.tool === "browse" || !state.visible) {
        bannerEl.hidden = true;
        if (!useConstructableStyles2) bannerEl.style.display = "none";
        return;
      }
      const tips = {
        element: "\u5355\u5143\u7D20\u70B9\u9009\uFF1A\u70B9\u51FB\u9875\u9762\u4EFB\u610F\u5143\u7D20\uFF08\u5DF2\u62E6\u622A\u9875\u9762\u70B9\u51FB\uFF09",
        text: "\u5212\u8BCD\u6279\u6CE8\uFF1A\u76F4\u63A5\u62D6\u52A8\u9009\u4E2D\u6B63\u6587",
        area: "\u6846\u9009\u533A\u57DF\uFF1A\u6309\u4F4F\u62D6\u62FD\u6846\u9009\u4EFB\u610F\u533A\u57DF",
        "move-pick-source": "\u79FB\u52A8\u4F4D\u7F6E\uFF1A\u6309\u4F4F\u6E90\u5143\u7D20\u62D6\u5230\u76EE\u6807\uFF0C\u6216\u4F9D\u6B21\u70B9\u9009\u6E90\u548C\u843D\u70B9",
        "move-pick-dest": "\u79FB\u52A8\u4F4D\u7F6E\uFF1A\u8BF7\u70B9\u9009\u843D\u70B9\u76EE\u6807\u6216\u7A7A\u767D\u533A\u57DF"
      };
      bannerEl.hidden = false;
      if (!useConstructableStyles2) bannerEl.style.display = "inline-flex";
      bannerEl.appendChild(h("span", null, tips[state.tool] || ""));
      bannerEl.appendChild(h("button", {
        type: "button",
        className: "wf-mode-exit",
        onPointerdown: (e) => {
          e.preventDefault();
          e.stopPropagation();
        },
        onMousedown: (e) => {
          e.preventDefault();
          e.stopPropagation();
        },
        onClick: () => setTool("browse")
      }, "\u9000\u51FA (Esc)"));
    }
    function quickChoicesVisible() {
      return shouldRenderQuickChoicesSurface({
        ...state,
        hasQuickChoices,
        composerOpen: Boolean(composerCtrl.getComposer()) || state.framesWithEditor.has(state.activeCandidateId),
        moveCardOpen: Boolean(moveCardCtrl?.getCard())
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
        dockRoot.querySelector("[data-wf-choices-toggle]")?.focus({ preventScroll: true });
        return;
      }
      if (hasHostDirtyEditor() || state.dirtyFrames.has(state.activeCandidateId)) {
        showToast("\u5F53\u524D\u6709\u672A\u4FDD\u5B58\u6279\u6CE8\uFF0C\u8BF7\u5148\u4FDD\u5B58\u6216\u53D6\u6D88");
        return;
      }
      state.quickChoicesOpen = true;
      state.listOpen = false;
      state.summaryOpen = false;
      state.summaryCollapsedForCompare = false;
      composerCtrl.close();
      moveCardCtrl?.close();
      if (isCompareHost) postToFrame(state.activeCandidateId, "wf:close-clean-popovers");
      setTool("browse");
      choicesRoot.querySelector("button")?.focus({ preventScroll: true });
    }
    function renderDockView({ restoreSwitcherFocus = false } = {}) {
      const steps = buildQuickChoiceSteps({
        isMulti,
        candidates,
        choices,
        preference: buildPreferencePayload(),
        choiceDraftsByDim: state.choiceDraftsByDim
      });
      state.quickChoicesStepKey = resolveQuickChoiceStepKey(steps, state.quickChoicesStepKey);
      const expanded = quickChoicesVisible();
      toastEl.classList.toggle("is-top", expanded);
      if (!getUseConstructableStyles()) {
        toastEl.style.top = expanded ? "16px" : "auto";
        toastEl.style.bottom = expanded ? "auto" : "66px";
      }
      if (expanded) {
        renderQuickChoices({
          choicesRoot,
          dragShieldEl,
          state,
          steps,
          thin: !choices,
          getActiveCleanup: () => activeQuickChoicesDragCleanup,
          setActiveCleanup: (fn) => {
            activeQuickChoicesDragCleanup = fn;
          },
          onResetPos: () => {
            state.quickChoicesPos = null;
            renderDockView();
          },
          onCollapse: toggleQuickChoices,
          onStep: (key) => {
            state.quickChoicesStepKey = key;
            state.quickChoicesOverview = false;
            renderDockView();
          },
          onOverview: () => {
            state.quickChoicesOverview = !state.quickChoicesOverview;
            renderDockView();
          },
          onTogglePreference: togglePreference,
          onToggleChoice: toggleChoice,
          onView: (id, anchor) => viewCandidateFromChoice(id, anchor, { closeSummary: false })
        });
      } else if (choicesRoot.firstElementChild) {
        if (activeQuickChoicesDragCleanup) activeQuickChoicesDragCleanup();
        choicesRoot.replaceChildren();
        releaseAnchorSpace(document);
        if (isCompareHost) postToAllFrames("wf:release-anchor-space");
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
        setActiveCleanup: (fn) => {
          activeDockDragCleanup = fn;
        },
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
        restoreSwitcherFocus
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
        onDelete: deleteAnnotation
      });
    }
    function renderModalView() {
      syncTopLayer();
      if (!state.summaryOpen || state.summaryCollapsedForCompare) state.offlineExportOpen = false;
      const body = ".wf-modal-columns, .wf-modal-body";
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
              try {
                nextTa.setSelectionRange(selStart, selEnd);
              } catch {
              }
            }
          }
        },
        onAddPageNote: () => setTool("page"),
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
        }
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
      const clock = modalRoot.querySelector("[data-wf-ttl-clock]");
      if (clock) {
        clock.textContent = `\u5269\u4F59 ${formatRemaining(state.receiver.expiresAt)}`;
      }
    }, 1e3);
    if (isCompareHost) {
      window.addEventListener("message", (e) => {
        const msg = e.data;
        if (!msg || typeof msg !== "object" || msg.channel !== COMPARE_CHANNEL || msg.nonce !== nonce) return;
        const senderCandId = resolveSenderCandidateId(e.source);
        if (!senderCandId) return;
        if (msg.type === "wf:locate-anchor-result") {
          if (pendingAnchor && msg.requestId === pendingAnchor.requestId && msg.anchor === pendingAnchor.anchor && senderCandId === pendingAnchor.targetId && msg.candidateId === senderCandId) {
            pendingAnchor.finish(msg.visible === true, msg.targetRect);
          }
        } else if (msg.type === "wf:frame-ready") {
          state.dirtyFrames.delete(senderCandId);
          state.framesWithEditor.delete(senderCandId);
          syncQuickVisibility();
          applyCandidateFrameVisibility();
          postToFrame(senderCandId, "wf:set-frame-active", { active: senderCandId === state.activeCandidateId });
          postToFrame(senderCandId, "wf:set-tool", { tool: senderCandId === state.activeCandidateId && state.tool !== "page" ? state.tool : "browse" });
          postToFrame(senderCandId, "wf:set-compare-original", { enabled: state.compareOriginalMode });
          syncAnnotationsToFrames();
        } else if (msg.type === "wf:composer-dirty") {
          if (msg.dirty) state.dirtyFrames.add(senderCandId);
          else state.dirtyFrames.delete(senderCandId);
          if (msg.hasOpenComposer) state.framesWithEditor.add(senderCandId);
          else state.framesWithEditor.delete(senderCandId);
          syncQuickVisibility();
        } else if (msg.type === "wf:set-tool-state") {
          if (senderCandId === state.activeCandidateId && typeof msg.tool === "string") {
            state.tool = msg.tool;
            renderAll();
          }
        } else if (msg.type === "wf:annotation-create" && msg.item && typeof msg.item === "object") {
          const item = msg.item;
          if (!item.target || typeof item.target !== "object" || !["element", "text", "area", "page", "move"].includes(item.target.kind)) {
            return;
          }
          const incomingAtts = Array.isArray(item.attachments) ? item.attachments : [];
          const stats = getExistingBatchImageStats(null);
          if (stats.imageCount + incomingAtts.length > MAX_BATCH_IMAGES) {
            showToast(`\u5355\u6279\u56FE\u7247\u8D85\u8FC7 ${MAX_BATCH_IMAGES} \u5F20\u4E0A\u9650\uFF0C\u672A\u4FDD\u5B58\u8BE5\u6279\u6CE8`);
            return;
          }
          let nextId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `ann-${generateUuid().slice(0, 8)}`;
          if (state.annotations.some((a) => a.id === nextId)) {
            nextId = `ann-${generateUuid().slice(0, 8)}`;
          }
          markDraftMutated();
          const entry = {
            id: nextId,
            createdAt: typeof item.createdAt === "string" && item.createdAt ? item.createdAt : (/* @__PURE__ */ new Date()).toISOString(),
            pagePath: resolveComparePagePath(item.pagePath),
            candidateId: senderCandId,
            viewport: item.viewport || { w: window.innerWidth, h: window.innerHeight },
            target: item.target,
            comment: typeof item.comment === "string" ? item.comment : "",
            attachments: incomingAtts
          };
          if (item.target.kind === "element") {
            if (Array.isArray(item.styleTweaks) && item.styleTweaks.length > 0) entry.styleTweaks = item.styleTweaks;
            if (item.textOverride) entry.textOverride = item.textOverride;
          }
          state.annotations.push(entry);
          state.dirtyFrames.delete(senderCandId);
          saveDraft();
          syncAnnotationsToFrames();
          renderAll();
          showToast(item.target.kind === "move" ? "\u5DF2\u4FDD\u5B58\u79FB\u52A8\u610F\u56FE" : "\u5DF2\u4FDD\u5B58\u6279\u6CE8");
        } else if (msg.type === "wf:annotation-update") {
          const found = state.annotations.find((a) => a.id === msg.id && a.candidateId === senderCandId);
          if (found) {
            if (typeof msg.comment === "string") found.comment = msg.comment;
            if (Array.isArray(msg.attachments)) found.attachments = msg.attachments;
            if (msg.target && typeof msg.target === "object") found.target = msg.target;
            if (found.target.kind === "element") {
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
            showToast("\u5DF2\u66F4\u65B0\u6279\u6CE8");
          } else if (msg.target && typeof msg.target === "object" && ["element", "text", "area", "page", "move"].includes(msg.target.kind)) {
            const incomingAtts = Array.isArray(msg.attachments) ? msg.attachments : [];
            const stats = getExistingBatchImageStats(null);
            if (stats.imageCount + incomingAtts.length > MAX_BATCH_IMAGES) {
              state.dirtyFrames.delete(senderCandId);
              syncAnnotationsToFrames();
              showToast(`\u5355\u6279\u56FE\u7247\u8D85\u8FC7 ${MAX_BATCH_IMAGES} \u5F20\u4E0A\u9650\uFF0C\u672A\u4FDD\u5B58\u8BE5\u6279\u6CE8`);
            } else {
              const nextId = `ann-${generateUuid().slice(0, 8)}`;
              markDraftMutated();
              const entry = {
                id: nextId,
                createdAt: (/* @__PURE__ */ new Date()).toISOString(),
                pagePath: resolveComparePagePath(msg.pagePath),
                candidateId: senderCandId,
                viewport: msg.viewport || { w: window.innerWidth, h: window.innerHeight },
                target: msg.target,
                comment: typeof msg.comment === "string" ? msg.comment : "",
                attachments: incomingAtts
              };
              if (msg.target.kind === "element") {
                if (Array.isArray(msg.styleTweaks) && msg.styleTweaks.length > 0) entry.styleTweaks = msg.styleTweaks;
                if (msg.textOverride) entry.textOverride = msg.textOverride;
              }
              state.annotations.push(entry);
              state.dirtyFrames.delete(senderCandId);
              saveDraft();
              postToFrame(senderCandId, "wf:remap-annotation-id", { fromId: msg.id, toId: nextId });
              syncAnnotationsToFrames();
              renderAll();
              showToast("\u539F\u6279\u6CE8\u5DF2\u63D0\u4EA4\uFF0C\u5DF2\u4F5C\u4E3A\u65B0\u6279\u6CE8\u4FDD\u5B58");
            }
          } else {
            state.dirtyFrames.delete(senderCandId);
            syncAnnotationsToFrames();
          }
        } else if (msg.type === "wf:compare-original-changed") {
          syncCompareOriginalMode(Boolean(msg.enabled));
          renderAll();
        } else if (msg.type === "wf:annotation-restore-visible") {
          const owned = state.annotations.find((a) => a.id === msg.id && a.candidateId === senderCandId);
          if (owned) restoreHiddenAnnotation(owned.id);
        } else if (msg.type === "wf:annotation-delete") {
          const owned = state.annotations.find((a) => a.id === msg.id && a.candidateId === senderCandId);
          if (owned) deleteAnnotation(owned.id);
        } else if (msg.type === "wf:clear-toast") {
          if (senderCandId === state.activeCandidateId) clearToast();
        } else if (msg.type === "wf:tool-reset") {
          if (senderCandId === state.activeCandidateId && state.tool !== "browse") {
            state.tool = "browse";
            renderAll();
          }
        } else if (msg.type === "wf:shortcut") {
          if (senderCandId !== state.activeCandidateId) return;
          if (msg.key === "Escape") {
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
      if (state.tool !== "browse") {
        setTool("browse");
        return true;
      }
      return false;
    }
    window.addEventListener("keydown", (e) => {
      if (isImeEvent(e)) return;
      if (isCompareHost && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyX" && state.visible && state.tool === "browse" && !state.summaryOpen && !state.dirtyGuardOpen && state.activeCandidateId && !isEventInEditable(e)) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
        postToFrame(state.activeCandidateId, "wf:trigger-alt-x");
        return;
      }
      if (e.key === "Escape") {
        const insideOverlay = typeof e.composedPath === "function" && e.composedPath().includes(host);
        if (!insideOverlay && isEventInEditable(e)) return;
        if (handleGlobalEscape()) {
          e.preventDefault();
          e.stopPropagation();
          if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
        }
      }
    }, true);
    window.addEventListener("beforeunload", (e) => {
      const hasUnsaved = state.annotations.length > 0 || Boolean(state.summaryNote && state.summaryNote.trim()) || state.prefStatus !== "unanswered" || hasAnyChoiceDraft(state.choiceDraftsByDim) || hasAnyDirtyDraft();
      if (hasUnsaved) {
        e.preventDefault();
        e.returnValue = "";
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
        const el = resolveReplayTargetElement(ann, currentPagePath, document, host);
        if (!el) continue;
        if (capture) capture.registerLiveElement(ann.id, el);
        const textNode = hasText ? findSingleEditableTextNode(el) : null;
        const safeTextOverride = hasText && textNode && textNode.nodeValue === ann.textOverride.original ? ann.textOverride : null;
        stylePreviewMgr.commitSavedPreview({
          id: ann.id,
          el,
          styleTweaks: validTweaks,
          textOverride: safeTextOverride,
          textNode,
          label: describeTargetShort(ann.target)
        });
      }
    }
    const api = {
      version: VERSION,
      show() {
        state.visible = true;
        host.style.display = "";
        renderAll();
      },
      hide() {
        cancelAnchor();
        if (activeDockDragCleanup) activeDockDragCleanup();
        if (activeQuickChoicesDragCleanup) activeQuickChoicesDragCleanup();
        clearToast();
        state.visible = false;
        state.tool = "browse";
        state.listOpen = false;
        state.summaryOpen = false;
        state.summaryCollapsedForCompare = false;
        state.dirtyGuardOpen = false;
        composerCtrl.close();
        if (moveCardCtrl) moveCardCtrl.close();
        if (capture) capture.syncMaskVisibility();
        if (isCompareHost) postToAllFrames("wf:close-clean-popovers");
        syncTopLayer();
        syncQuickVisibility();
        host.style.display = "none";
      },
      toggle() {
        if (state.visible) api.hide();
        else api.show();
      },
      focus() {
        api.show();
        const target = shadow.querySelector("textarea, .wf-cta, .wf-tool-btn");
        if (target && typeof target.focus === "function") target.focus();
      },
      exportRaw() {
        if (hasMissingAttachments()) {
          throw new Error("\u90E8\u5206\u6279\u6CE8\u5305\u542B\u5237\u65B0\u540E\u4E22\u5931\u7684\u56FE\u7247\u5360\u4F4D\uFF08missingAttachments\uFF09\uFF0C\u8BF7\u5148\u91CD\u65B0\u7C98\u8D34\u6216\u79FB\u9664\u7F3A\u5931\u56FE\u7247\u540E\u518D\u5BFC\u51FA\u3002");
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
          const message = "\u90E8\u5206\u6279\u6CE8\u5305\u542B\u5237\u65B0\u540E\u4E22\u5931\u7684\u56FE\u7247\u5360\u4F4D\uFF0C\u8BF7\u5148\u5728\u5BF9\u5E94\u6761\u76EE\u4E2D\u91CD\u65B0\u7C98\u8D34\u6216\u79FB\u9664\u7F3A\u5931\u56FE\u7247\u540E\u518D\u9501\u5B9A\u3002";
          state.deliveryBanner = { kind: "error", text: message };
          renderAll();
          return {
            ok: false,
            locked: false,
            code: "missingAttachments",
            message
          };
        }
        const payload = buildRawPayload();
        const validationErr = validateBatchBeforeDelivery(payload);
        if (validationErr) {
          state.deliveryBanner = { kind: "error", text: validationErr };
          renderAll();
          return {
            ok: false,
            locked: false,
            code: "validationError",
            message: validationErr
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
        showToast(`\u672C\u8F6E\u5DF2\u9501\u5B9A\uFF08${payload.annotations.length} \u6761\u6279\u6CE8${attCount > 0 ? ` \xB7 ${attCount} \u5F20\u56FE` : ""}\uFF09\uFF0C\u8BF7\u56DE\u5230\u5BF9\u8BDD\u544A\u77E5 Agent \u62C9\u53D6`);
        return {
          ok: true,
          locked: true,
          idempotencyKey: payload.idempotencyKey,
          source: payload.source,
          annotationCount: payload.annotations.length,
          attachmentCount: attCount,
          lockedAt: (/* @__PURE__ */ new Date()).toISOString()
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
          pagePath: sanitizePagePath(window.location)
        };
      }
    };
    try {
      Object.defineProperty(window, "__wf", {
        value: api,
        writable: false,
        configurable: true,
        enumerable: false
      });
    } catch {
      window.__wf = api;
    }
    window.__wfBooting = false;
    let lastFallbackNarrow = !getUseConstructableStyles() && window.innerWidth <= 640;
    window.addEventListener("resize", () => {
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
        showToast("\u5DF2\u6062\u590D\u6587\u5B57\u8349\u7A3F\uFF1B\u5237\u65B0\u524D\u7684\u56FE\u7247\u9644\u4EF6\u672A\u4FDD\u7559\uFF0C\u8BF7\u91CD\u65B0\u7C98\u8D34\u6216\u79FB\u9664");
      }
    }
    if (isCompareHost) applyCandidateFrameVisibility();
    renderAll();
    if (state.inlinePairing) {
      refreshReceiverHealth();
    }
  }

  // src/index.mjs
  function boot() {
    let rawBoot = null;
    if (typeof window !== "undefined" && window.__WF_BOOTSTRAP__ && typeof window.__WF_BOOTSTRAP__ === "object") {
      rawBoot = Object.assign({}, window.__WF_BOOTSTRAP__);
      if (Array.isArray(window.__WF_BOOTSTRAP__.candidates)) {
        rawBoot.candidates = window.__WF_BOOTSTRAP__.candidates.map((c) => c && typeof c === "object" ? Object.assign({}, c) : c);
      }
      if (Array.isArray(window.__WF_BOOTSTRAP__.choices)) {
        rawBoot.choices = window.__WF_BOOTSTRAP__.choices.map((dim) => dim && typeof dim === "object" ? Object.assign({}, dim, {
          options: Array.isArray(dim.options) ? dim.options.map((opt) => {
            if (!opt || typeof opt !== "object") return opt;
            const copy = { ...opt };
            if (Array.isArray(opt.candidateIds)) copy.candidateIds = opt.candidateIds.slice();
            return copy;
          }) : dim.options
        }) : dim);
      }
      try {
        delete window.__WF_BOOTSTRAP__;
      } catch {
        try {
          window.__WF_BOOTSTRAP__.nonce = "";
        } catch {
        }
        try {
          window.__WF_BOOTSTRAP__ = void 0;
        } catch {
        }
      }
    }
    let rawAutoPair = null;
    if (typeof window !== "undefined" && window.__WF_AUTO_PAIR__ && typeof window.__WF_AUTO_PAIR__ === "object") {
      rawAutoPair = Object.assign({}, window.__WF_AUTO_PAIR__);
      try {
        delete window.__WF_AUTO_PAIR__;
      } catch {
        try {
          window.__WF_AUTO_PAIR__.token = "";
        } catch {
        }
        try {
          window.__WF_AUTO_PAIR__ = void 0;
        } catch {
        }
      }
      try {
        if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
          document.querySelectorAll('script[data-wf-auto-pair="1"]').forEach((el) => el.remove());
        }
      } catch {
      }
    }
    const mode = rawBoot && (rawBoot.mode === "compare-host" || rawBoot.mode === "compare-frame" || rawBoot.mode === "standalone") ? rawBoot.mode : "standalone";
    if (mode === "standalone") {
      let isSubframe = false;
      try {
        isSubframe = window.self !== window.top;
      } catch {
        isSubframe = true;
      }
      if (isSubframe) return;
    }
    if (mode === "compare-frame") {
      if (window.__wfFrameMounted) return;
      window.__wfFrameMounted = true;
    } else {
      if (window.__wf && typeof window.__wf.show === "function") {
        window.__wf.show();
        if (typeof window.__wf.focus === "function") window.__wf.focus();
        return;
      }
      if (window.__wfBooting) return;
      window.__wfBooting = true;
    }
    installClosedShadowTracker();
    whenReady(() => {
      const config = rawBoot ? Object.assign({}, rawBoot) : {
        mode: "standalone",
        source: "agent-browser",
        title: document.title || null,
        revision: null
      };
      if (!config.mode) config.mode = mode;
      if (config.mode === "compare-frame") {
        bootCompareFrame(config);
      } else {
        bootHostOverlay(config, rawAutoPair);
      }
    });
  }
  boot();
})();
