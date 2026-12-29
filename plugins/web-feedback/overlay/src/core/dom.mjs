import { CONTAINER_SELECTOR, DECORATIVE_TAGS, INTERACTIVE_SELECTOR, SHADOW_HOST_TAGS } from './constants.mjs';
import { createTopLayer } from './top-layer.mjs';
import { getUseConstructableStyles, h, OVERLAY_CSS, setUseConstructableStyles } from '../styles/overlay.css.mjs';

export const CLOSED_SHADOW_HOSTS = typeof WeakSet === 'function' ? new WeakSet() : null;

export function installClosedShadowTracker() {
  try {
    if (
      CLOSED_SHADOW_HOSTS
      && typeof Element !== 'undefined'
      && Element.prototype
      && typeof Element.prototype.attachShadow === 'function'
    ) {
      const origAttachShadow = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function attachShadow(init) {
        const root = origAttachShadow.call(this, init);
        if (init && init.mode === 'closed') {
          CLOSED_SHADOW_HOSTS.add(this);
        }
        return root;
      };
    }
  } catch {
    // Ignore when Element.prototype.attachShadow is non-writable
  }
}

export function isFormOrPasswordElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  if (el.hasAttribute && el.hasAttribute('contenteditable')) {
    const ce = String(el.getAttribute('contenteditable') || '').trim().toLowerCase();
    if (ce !== 'false') return true;
  }
  return false;
}

export function isInsideFormOrPassword(node) {
  let cur = node && node.nodeType === 1 ? node : (node ? node.parentElement : null);
  while (cur && cur.nodeType === 1) {
    if (isFormOrPasswordElement(cur)) return true;
    cur = cur.parentElement;
  }
  return false;
}

export function rangeIntersectsFormOrEditable(range) {
  if (!range) return false;
  if (
    isInsideFormOrPassword(range.startContainer)
    || isInsideFormOrPassword(range.endContainer)
    || isInsideFormOrPassword(range.commonAncestorContainer)
  ) {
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
          // Ignore cross-root comparison errors
        }
      }
      node = walker.nextNode();
    }
  } catch {
    // Ignore TreeWalker errors
  }
  return false;
}

export function extractSafeTextFromRange(root, boundaryRange, overlayHost) {
  if (!root || !boundaryRange) return '';
  const parts = [];
  const isExcludedAncestor = (node) => {
    let cur = node && node.nodeType === 1 ? node : (node ? node.parentElement : null);
    while (cur && cur.nodeType === 1) {
      if (overlayHost && (cur === overlayHost || overlayHost.contains(cur))) return true;
      const t = cur.tagName.toUpperCase();
      if (t === 'SCRIPT' || t === 'STYLE' || t === 'NOSCRIPT' || isFormOrPasswordElement(cur)) return true;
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
          const val = String(tn.nodeValue || '');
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
    return '';
  }
  return parts.join('');
}

export function extractSafeText(el, maxLen) {
  const limit = maxLen || 120;
  if (!el || el.nodeType !== 1) return '';
  const tag = el.tagName.toUpperCase();
  if (tag === 'INPUT') {
    const type = String(el.getAttribute('type') || 'text').toLowerCase();
    const label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').trim();
    if (type === 'password') return (label || '密码输入框').slice(0, limit);
    return label.slice(0, limit);
  }
  if (tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) {
    return (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').trim().slice(0, limit);
  }

  const chunks = [];
  let len = 0;
  const walk = (node) => {
    if (!node || len >= limit) return;
    if (node.nodeType === 3) {
      const s = String(node.nodeValue || '').replace(/\s+/g, ' ');
      if (s.trim()) {
        chunks.push(s);
        len += s.length;
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const t = node.tagName.toUpperCase();
    if (t === 'SCRIPT' || t === 'STYLE' || t === 'NOSCRIPT' || t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') return;
    if (node.isContentEditable) return;
    for (const child of node.childNodes) {
      walk(child);
      if (len >= limit) break;
    }
  };
  walk(el);
  const joined = chunks.join('').replace(/\s+/g, ' ').trim();
  if (joined) return joined.slice(0, limit);
  const attrText = (el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') || '').trim();
  return attrText.slice(0, limit);
}

export function inferRole(el) {
  if (!el || el.nodeType !== 1) return 'region';
  const explicit = el.getAttribute('role');
  if (explicit) return explicit.trim().toLowerCase();
  const tag = el.tagName.toLowerCase();
  const map = {
    a: 'link', button: 'button', input: 'textbox', textarea: 'textbox', select: 'combobox',
    img: 'img', nav: 'navigation', main: 'main', aside: 'complementary', header: 'banner',
    footer: 'contentinfo', dialog: 'dialog', table: 'table', tr: 'row', td: 'cell', th: 'columnheader',
    ul: 'list', ol: 'list', li: 'listitem', h1: 'heading', h2: 'heading', h3: 'heading',
    h4: 'heading', h5: 'heading', h6: 'heading', form: 'form', section: 'region', article: 'article',
    iframe: 'iframe', canvas: 'canvas',
  };
  return map[tag] || tag;
}

export function findContainerLabel(el) {
  let cur = el && el.nodeType === 1 ? el.parentElement : null;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (cur.matches && cur.matches(CONTAINER_SELECTOR)) {
      const aria = cur.getAttribute('aria-label');
      if (aria && aria.trim()) return aria.trim().slice(0, 80);
      const heading = cur.querySelector('h1,h2,h3,h4,h5,h6,legend,caption,[data-section-title]');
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

export function findSourceRef(el) {
  let cur = el && el.nodeType === 1 ? el : null;
  while (cur && cur.nodeType === 1) {
    const ref = cur.getAttribute('data-source-ref');
    if (ref && ref.trim()) return ref.trim();
    cur = cur.parentElement;
  }
  return null;
}

export function findStableId(el) {
  let cur = el && el.nodeType === 1 ? el : null;
  let depth = 0;
  while (cur && cur.nodeType === 1 && depth < 5) {
    const testId = cur.getAttribute('data-testid') || cur.getAttribute('data-test-id') || cur.getAttribute('data-anchor');
    if (testId && testId.trim()) return testId.trim();
    if (cur.id && cur.id.trim() && cur.id !== 'wf-overlay-host' && !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(cur.id)) {
      return cur.id.trim();
    }
    cur = cur.parentElement;
    depth++;
  }
  return null;
}

export function cssEscapeIdent(str) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(str);
  return String(str).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

export function buildSelectorHint(el) {
  if (!el || el.nodeType !== 1) return 'body';
  const parts = [];
  let cur = el;
  let depth = 0;
  while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && depth < 4) {
    const tag = cur.tagName.toLowerCase();
    const testId = cur.getAttribute('data-testid') || cur.getAttribute('data-anchor');
    if (testId) {
      const attr = cur.hasAttribute('data-testid') ? 'data-testid' : 'data-anchor';
      parts.unshift(`[${attr}="${testId.replace(/"/g, '\\"')}"]`);
      break;
    }
    if (cur.id && cur.id !== 'wf-overlay-host') {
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
  return parts.join(' > ') || el.tagName.toLowerCase();
}

export function promoteDecorativeTarget(el) {
  if (!el || el.nodeType !== 1) return el;
  const tag = el.tagName.toUpperCase();
  if (DECORATIVE_TAGS.has(tag)) {
    const interactive = el.closest ? el.closest(INTERACTIVE_SELECTOR) : null;
    if (interactive && interactive !== document.body && interactive !== document.documentElement) {
      return interactive;
    }
    if (tag !== 'SPAN' && el.parentElement && el.parentElement !== document.body) {
      const svgAncestor = el.closest ? el.closest('svg') : null;
      if (svgAncestor && svgAncestor.parentElement && svgAncestor.parentElement !== document.body) {
        return svgAncestor.parentElement;
      }
    }
  }
  return el;
}

export function isRegionFallbackElement(el) {
  if (!el || el.nodeType !== 1) return true;
  const tag = el.tagName.toUpperCase();
  if (tag === 'CANVAS' || tag === 'OBJECT' || tag === 'EMBED') return true;
  if (tag === 'IFRAME') {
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
  if ((tag.includes('-') || SHADOW_HOST_TAGS.has(tag)) && !el.shadowRoot && el.childNodes.length === 0) {
    return true;
  }
  return false;
}

let composingActive = false;

export function setComposingActive(active) {
  composingActive = Boolean(active);
}

export function isImeEvent(e) {
  return Boolean(composingActive || (e && (e.isComposing || e.keyCode === 229 || e.which === 229)));
}

export function isNodeEditable(node) {
  if (!node || node.nodeType !== 1) return false;
  const tag = node.tagName.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (node.isContentEditable) return true;
  return false;
}

export function isEventInEditable(e) {
  if (e && typeof e.composedPath === 'function') {
    const path = e.composedPath();
    for (const n of path) {
      if (isNodeEditable(n)) return true;
    }
  }
  if (e && e.target && isNodeEditable(e.target)) return true;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (active && isNodeEditable(active)) return true;
  if (active && active.shadowRoot && isNodeEditable(active.shadowRoot.activeElement)) return true;
  return false;
}

export function whenReady(fn) {
  if (document.documentElement) {
    fn();
  } else {
    document.addEventListener('DOMContentLoaded', fn, { once: true });
  }
}

export function createShadowMount({ frameActive = true, isFrameActuallyVisible = () => true } = {}) {
  const host = document.createElement('div');
  host.id = 'wf-overlay-host';
  host.setAttribute('data-wf-overlay', '1');
  host.style.cssText = 'position:fixed;inset:0;width:0;height:0;overflow:visible;z-index:2147483647;pointer-events:none;';
  document.documentElement.appendChild(host);

  const shadow = host.attachShadow({ mode: 'open' });
  try {
    if (
      typeof CSSStyleSheet === 'function'
      && CSSStyleSheet.prototype
      && typeof CSSStyleSheet.prototype.replaceSync === 'function'
      && 'adoptedStyleSheets' in shadow
    ) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(OVERLAY_CSS);
      shadow.adoptedStyleSheets = [sheet];
      setUseConstructableStyles(true);
    }
  } catch {
    setUseConstructableStyles(false);
  }

  shadow.addEventListener('compositionstart', () => { setComposingActive(true); }, true);
  shadow.addEventListener('compositionend', () => { setComposingActive(false); }, true);
  document.addEventListener('compositionstart', () => { setComposingActive(true); }, true);
  document.addEventListener('compositionend', () => { setComposingActive(false); }, true);

  const stage = h('dialog', { className: 'wf-stage' });
  shadow.appendChild(stage);
  const topLayer = createTopLayer(stage, {
    constructableStyles: getUseConstructableStyles(), frameActive, isFrameActuallyVisible,
  });
  return { host, shadow, stage, topLayer };
}
