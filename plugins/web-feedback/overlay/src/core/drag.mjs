export function attachDrag({
  handle, element, dragShieldEl, getActiveCleanup, setActiveCleanup,
  ignoreSelector, thresholdPx = 0, onMove, onEnd,
}) {
  // Listen on the handle itself: the inert-panel bridge sends a non-bubbling down.
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || (ignoreSelector && e.target?.closest?.(ignoreSelector))) return;
    e.preventDefault();
    e.stopPropagation();
    const previous = getActiveCleanup?.();
    if (previous) previous();

    const rect = element.getBoundingClientRect();
    const { clientX: startX, clientY: startY, pointerId } = e;
    const matches = (ev) => !Number.isFinite(pointerId) || !Number.isFinite(ev.pointerId) || ev.pointerId === pointerId;
    let moved = false;
    let cleaned = false;

    if (dragShieldEl) dragShieldEl.hidden = false;
    try {
      if (Number.isFinite(pointerId)) handle.setPointerCapture?.(pointerId);
    } catch {
      // The shield and window listeners also work without pointer capture.
    }

    function move(ev) {
      if (!matches(ev)) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && thresholdPx > 0 && Math.hypot(dx, dy) < thresholdPx) return;
      moved = true;
      onMove({ left: rect.left + dx, top: rect.top + dy }, rect);
    }

    function finish(ev) {
      if (ev.type !== 'blur' && !matches(ev)) return;
      cleanup();
      onEnd?.({ isTap: ev.type === 'pointerup' && !moved, startX, startY });
    }

    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      if (dragShieldEl) dragShieldEl.hidden = true;
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', finish, true);
      window.removeEventListener('blur', finish);
      try {
        if (Number.isFinite(pointerId) && (typeof handle.hasPointerCapture !== 'function' || handle.hasPointerCapture(pointerId))) {
          handle.releasePointerCapture?.(pointerId);
        }
      } catch {
        // Capture may already be lost or the handle detached.
      }
      if (getActiveCleanup?.() === cleanup) setActiveCleanup?.(null);
    }

    setActiveCleanup?.(cleanup);
    // The top-layer bridge can stop propagation before events reach the page.
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
    window.addEventListener('blur', finish);
  });
}

export function clampDragPos(pos, rect) {
  const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
  const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
  return {
    left: Math.max(8, Math.min(maxLeft, pos.left)),
    top: Math.max(8, Math.min(maxTop, pos.top)),
  };
}

export function applyCardPos(element, pos, rect) {
  const clamped = clampDragPos(pos, rect);
  const left = Math.round(clamped.left);
  const top = Math.round(clamped.top);
  element.style.left = `${left}px`;
  element.style.top = `${top}px`;
  return { left, top };
}

export function attachCardDrag({ getCard, ...options }) {
  attachDrag({
    ...options,
    ignoreSelector: 'button',
    onMove(pos, rect) {
      const next = applyCardPos(options.element, pos, rect);
      const card = getCard();
      if (card) card.pos = next;
    },
  });
}
