import { cssEscapeIdent } from './dom.mjs';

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

/**
 * Classify a link click inside a compare-frame <iframe srcdoc> document.
 * Prevents navigating the iframe to the parent compare page (nested reload) or escaping via _parent/_top.
 */
export function classifyLinkNavigation({
  rawHref,
  resolvedHref = null,
  currentHref = 'about:srcdoc',
  parentHref = null,
  target = '',
  baseTarget = '',
  hasDownload = false,
}) {
  if (hasDownload) return { action: 'allow' };
  if (typeof rawHref !== 'string') return { action: 'allow' };

  const trimmed = rawHref.trim();
  const effectiveTarget = String(target || baseTarget || '').trim().toLowerCase();

  if (/^(?:javascript|mailto|tel|sms):/i.test(trimmed)) {
    return { action: 'allow' };
  }

  // Direct fragment link: #section or #
  if (trimmed.startsWith('#')) {
    return { action: 'hash-scroll', hash: trimmed };
  }

  // Empty href="" or query-only "?..." inside srcdoc resolves to parent compare URL -> block re-entrant reload.
  if (trimmed === '' || trimmed.startsWith('?')) {
    return { action: 'block-reentrant', reason: 'empty-or-query-href' };
  }

  // Explicit about:srcdoc navigation
  if (/^about:srcdoc(?:#([\s\S]*))?$/i.test(trimmed)) {
    const hashIdx = trimmed.indexOf('#');
    if (hashIdx !== -1) {
      return { action: 'hash-scroll', hash: trimmed.slice(hashIdx) };
    }
    return { action: 'block-reentrant', reason: 'self-srcdoc' };
  }

  // Escaping iframe via target="_parent" or target="_top" (including inherited <base target> and data:/blob: URLs)
  if (effectiveTarget === '_parent' || effectiveTarget === '_top') {
    return { action: 'block-reentrant', reason: `escape-target:${effectiveTarget}` };
  }

  if (/^(?:blob|data):/i.test(trimmed)) {
    return { action: 'allow' };
  }

  // Check if resolved URL points back to parent compare page (e.g. relative link resolved against parent URL)
  const parentUrl = parentHref ? parseUrlSafe(parentHref) : null;
  const effectiveBase = (parentUrl && parentUrl.protocol !== 'about:')
    ? parentUrl.href
    : (currentHref && !/^about:/i.test(currentHref) ? currentHref : null);
  const resolved = (resolvedHref ? parseUrlSafe(resolvedHref) : null)
    || (effectiveBase ? parseUrlSafe(trimmed, effectiveBase) : null);

  if (resolved) {
    if (resolved.protocol === 'about:' && resolved.pathname === 'srcdoc') {
      if (resolved.hash) return { action: 'hash-scroll', hash: resolved.hash };
      return { action: 'block-reentrant', reason: 'resolved-srcdoc' };
    }
    if (parentUrl && resolved.protocol === parentUrl.protocol && stripHash(resolved) === stripHash(parentUrl)) {
      if (resolved.hash) return { action: 'hash-scroll', hash: resolved.hash };
      return { action: 'block-reentrant', reason: 'parent-compare-url' };
    }
    // Same-document pathname on file:// or http:// compare page (e.g., query change or bare compare page link)
    if (
      parentUrl
      && resolved.protocol === parentUrl.protocol
      && resolved.origin === parentUrl.origin
      && resolved.pathname === parentUrl.pathname
      && (resolved.search !== parentUrl.search || !resolved.hash)
    ) {
      return { action: 'block-reentrant', reason: 'parent-compare-page' };
    }
  }

  return { action: 'allow' };
}

export function scrollToFragment(doc, win, hash) {
  const raw = String(hash || '');
  const idRaw = raw.startsWith('#') ? raw.slice(1) : raw;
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

  if (targetEl && typeof targetEl.scrollIntoView === 'function') {
    try {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch {
      targetEl.scrollIntoView();
    }
  } else if (!id || id.toLowerCase() === 'top') {
    try {
      win.scrollTo({ top: 0, behavior: 'smooth' });
    } catch {
      win.scrollTo(0, 0);
    }
  }

  if (raw) {
    try {
      if (win.location && win.location.hash !== raw) {
        if (win.history && typeof win.history.replaceState === 'function') {
          win.history.replaceState(win.history.state, '', raw);
        } else {
          win.location.hash = raw;
        }
      }
    } catch {
      try {
        if (win.location && win.location.hash !== raw) win.location.hash = raw;
      } catch {
        // Ignore
      }
    }
  }

  return Boolean(targetEl || !id || id.toLowerCase() === 'top');
}

export function installCompareNavGuard({ overlayHost, onBlocked }) {
  function findAnchor(e) {
    if (typeof e.composedPath === 'function') {
      for (const node of e.composedPath()) {
        if (!node || node.nodeType !== 1) continue;
        if (overlayHost && (node === overlayHost || overlayHost.contains(node))) return null;
        const tag = node.tagName ? node.tagName.toLowerCase() : '';
        if ((tag === 'a' || tag === 'area') && node.hasAttribute && node.hasAttribute('href')) {
          return node;
        }
      }
    }
    const target = e.target && e.target.nodeType === 1 ? e.target : (e.target ? e.target.parentElement : null);
    if (!target || (overlayHost && overlayHost.contains(target))) return null;
    return target.closest ? target.closest('a[href], area[href]') : null;
  }

  function onClick(e) {
    // Respect prototype's own preventDefault() and modified/non-primary clicks.
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const anchor = findAnchor(e);
    if (!anchor) return;

    const baseEl = document.querySelector('base[target]');
    const baseTarget = baseEl ? (baseEl.getAttribute('target') || '') : '';
    let parentHref = null;
    try {
      parentHref = window.parent && window.parent !== window ? window.parent.location.href : null;
    } catch {
      parentHref = null;
    }

    const decision = classifyLinkNavigation({
      rawHref: anchor.getAttribute('href'),
      resolvedHref: typeof anchor.href === 'string' ? anchor.href : null,
      currentHref: window.location ? window.location.href : 'about:srcdoc',
      parentHref,
      target: anchor.getAttribute('target') || '',
      baseTarget,
      hasDownload: anchor.hasAttribute('download'),
    });

    if (decision.action === 'hash-scroll') {
      e.preventDefault();
      scrollToFragment(document, window, decision.hash);
    } else if (decision.action === 'block-reentrant') {
      e.preventDefault();
      if (onBlocked) onBlocked(decision.reason);
    }
  }

  document.addEventListener('click', onClick, false);
  return () => document.removeEventListener('click', onClick, false);
}
