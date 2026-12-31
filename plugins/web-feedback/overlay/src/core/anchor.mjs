export function normalizeAnchor(value) {
  if (typeof value !== 'string') return null;
  const anchor = value.trim();
  const key = anchor.replace(/^#/, '');
  if (!key || [...key].length > 120 || /\p{Cc}/u.test(key)) return null;
  return { anchor, key, escapedKey: key.replace(/["\\]/g, '\\$&') };
}

function findAnchor(doc, win, overlayHost, { key, escapedKey }) {
  let found = false;
  for (const matches of [
    () => doc.querySelectorAll(`[data-anchor="${escapedKey}"]`),
    () => [doc.getElementById(key)],
    () => doc.querySelectorAll(`a[name="${escapedKey}"]`),
  ]) {
    for (const el of matches()) {
      if (!el || overlayHost?.contains(el)) continue;
      found = true;
      const rect = el.getBoundingClientRect();
      if ((rect.width || rect.height) && win.getComputedStyle(el).visibility === 'visible'
        && (!el.checkVisibility || el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) {
        return { found, visible: true, element: el };
      }
    }
  }
  return { found, visible: false, element: null };
}

// The last section may have no scroll room below it. Extend scrollable overflow
// only while the card is open, without changing the page's layout or padding.
const scrollTails = new WeakMap();

export function releaseAnchorSpace(doc) {
  scrollTails.get(doc)?.remove();
  scrollTails.delete(doc);
}

export function computeAnchorAvoidance(cardRect, viewportHeight, margin = 12) {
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
    if (pos === 'fixed' || pos === 'sticky') return { kind: pos, node };
  }
  return null;
}

function viewportRectOf(rect, top = rect.top) {
  const left = Number.isFinite(rect.left) ? rect.left : 0;
  return {
    left, top,
    right: left + rect.width, bottom: top + rect.height,
    width: rect.width, height: rect.height,
  };
}

function scrollToAnchor(doc, win, element, { avoidTopPx = 0, avoidBottomPx = 0 } = {}) {
  const options = { behavior: 'smooth', block: 'center', inline: 'nearest' };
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
  // A fixed ancestor stops page scrolling, but can itself clip a scrollable child.
  const fixed = pinned?.kind === 'fixed' ? pinned.node : null;
  if (fixed === element) return viewportRectOf(rect);
  for (let parent = element.parentElement; parent && parent !== root; parent = parent.parentElement) {
    if (parent.scrollHeight > parent.clientHeight && /^(auto|scroll|overlay)$/.test(win.getComputedStyle(parent).overflowY)) {
      const parentRect = parent.getBoundingClientRect?.();
      if (pinned && inViewport && parentRect && rect.top >= parentRect.top && rect.top + rect.height <= parentRect.bottom) {
        if (parent === fixed) break;
        continue;
      }
      const alignEnd = topAvoid > 0 && bottomAvoid <= 0;
      element.scrollIntoView({ ...options, block: alignEnd ? 'end' : 'start' });
      if (!parentRect) return null;
      const maxParentScroll = Math.max(0, parent.scrollHeight - parent.clientHeight);
      const curParentScroll = Number.isFinite(parent.scrollTop) ? parent.scrollTop : 0;
      const elTopInParent = curParentScroll + (rect.top - parentRect.top);
      const desiredParentScroll = alignEnd
        ? Math.max(0, Math.min(maxParentScroll, elTopInParent + rect.height - parent.clientHeight))
        : Math.max(0, Math.min(maxParentScroll, elTopInParent));
      let finalTop = rect.top - (desiredParentScroll - curParentScroll);
      // Native alignment also scrolls the document when the sticky title's scroller is offscreen.
      if (pinned?.kind === 'sticky' && !inViewport && root) {
        const pageTop = win.scrollY + finalTop;
        const desired = alignEnd ? pageTop + rect.height - win.innerHeight : pageTop;
        finalTop = pageTop - Math.max(0, Math.min(root.scrollHeight - win.innerHeight, desired));
      }
      return viewportRectOf(rect, finalTop);
    }
    if (parent === fixed) break;
  }
  if (fixed || (pinned && inViewport)) return viewportRectOf(rect);
  const safeTop = topAvoid;
  const safeBottom = Math.max(safeTop + 1, win.innerHeight - bottomAvoid);
  const available = Math.max(1, safeBottom - safeTop);
  const desiredViewportTop = safeTop + Math.max(0, (available - rect.height) / 2);
  const top = Math.max(0, win.scrollY + rect.top - desiredViewportTop);
  if (bottomAvoid > 0 && root && top + win.innerHeight > root.scrollHeight) {
    const tail = scrollTails.get(doc) ?? doc.createElement('div');
    tail.setAttribute('aria-hidden', 'true');
    Object.assign(tail.style, {
      position: 'absolute', left: '0', top: Math.ceil(top + win.innerHeight - 1) + 'px',
      width: '1px', height: '1px', visibility: 'hidden', pointerEvents: 'none',
    });
    if (!tail.isConnected) doc.documentElement.appendChild(tail);
    scrollTails.set(doc, tail);
  }
  win.scrollTo({ top, behavior: options.behavior });
  const effectiveScrollHeight = bottomAvoid > 0 && root
    ? Math.max(root.scrollHeight, Math.ceil(top + win.innerHeight))
    : (root ? root.scrollHeight : top + win.innerHeight);
  const maxScrollY = Math.max(0, effectiveScrollHeight - win.innerHeight);
  const finalScrollY = Math.max(0, Math.min(maxScrollY, top));
  let finalTop = (win.scrollY + rect.top) - finalScrollY;
  if (pinned?.kind === 'sticky') {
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

export async function locateAnchorInDocument(doc, win, overlayHost, anchor, isStale = () => false, { avoidTopPx = 0, avoidBottomPx = 0 } = {}) {
  const target = normalizeAnchor(anchor);
  if (!target || isStale()) return { anchor, hashChanged: false, found: false, visible: false, element: null, targetRect: null };
  let result = findAnchor(doc, win, overlayHost, target);
  let hashChanged = false;
  if (!result.visible && target.anchor.startsWith('#') && !isStale()) {
    try {
      const before = win.location.hash;
      win.location.hash = target.anchor;
      hashChanged = before !== win.location.hash;
      await new Promise((resolve) => win.setTimeout(() => win.requestAnimationFrame(resolve), 0));
      if (!isStale()) result = findAnchor(doc, win, overlayHost, target);
    } catch { /* A sandboxed document may disallow navigation. Keep the failed lookup. */ }
  }
  const targetRect = !isStale() && result.element
    ? scrollToAnchor(doc, win, result.element, { avoidTopPx, avoidBottomPx })
    : null;
  return { ...result, anchor: target.anchor, hashChanged, targetRect };
}

// Keep the capture outline aligned during smooth scrolling, then yield it to the next interaction.
export function createAnchorHighlighter(stage, capture) {
  let stop;
  return (element) => {
    stop?.();
    if (!element) return;
    const draw = () => capture.showHoverForElement(element);
    draw();
    const box = stage.querySelector('.wf-hover-box');
    const pulse = box.animate?.([{ opacity: 1 }, { opacity: 0.4 }, { opacity: 1 }], { duration: 800, iterations: 2 });
    const timer = setTimeout(() => stop(), 1600);
    stop = () => {
      clearTimeout(timer);
      window.removeEventListener('scroll', draw, true);
      window.removeEventListener('pointerdown', stop, true);
      pulse?.cancel();
      capture.hideHoverBox();
      stop = null;
    };
    window.addEventListener('scroll', draw, true);
    window.addEventListener('pointerdown', stop, true);
  };
}
