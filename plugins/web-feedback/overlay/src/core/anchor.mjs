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

function scrollToAnchor(doc, win, element, avoidBottomPx) {
  const options = { behavior: 'smooth', block: 'center', inline: 'nearest' };
  if (!Number.isFinite(avoidBottomPx) || avoidBottomPx <= 0) return element.scrollIntoView(options);
  const root = doc.scrollingElement;
  for (let parent = element.parentElement; parent && parent !== root; parent = parent.parentElement) {
    if (parent.scrollHeight > parent.clientHeight && /^(auto|scroll|overlay)$/.test(win.getComputedStyle(parent).overflowY)) {
      return element.scrollIntoView({ ...options, block: 'start' });
    }
  }
  const rect = element.getBoundingClientRect();
  const available = Math.max(1, win.innerHeight - avoidBottomPx);
  const top = Math.max(0, win.scrollY + rect.top - Math.max(0, (available - rect.height) / 2));
  if (root && top + win.innerHeight > root.scrollHeight) {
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
}

export async function locateAnchorInDocument(doc, win, overlayHost, anchor, isStale = () => false, { avoidBottomPx = 0 } = {}) {
  const target = normalizeAnchor(anchor);
  if (!target || isStale()) return { anchor, hashChanged: false, found: false, visible: false, element: null };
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
  if (!isStale() && result.element) scrollToAnchor(doc, win, result.element, avoidBottomPx);
  return { ...result, anchor: target.anchor, hashChanged };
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
