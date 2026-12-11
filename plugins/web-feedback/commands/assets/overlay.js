(() => {
  'use strict';

  const VERSION = '0.1.0';
  const COMPARE_CHANNEL = 'wf-compare-v1';
  const LOOPBACK_PREFIX = 'http://127.0.0.1:';
  const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
  const MAX_BATCH_IMAGES = 20;
  const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
  const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  const SERVED_LAUNCH_PATH_RE = /^\/s\/[0-9a-f]{64}(?:\/(.*))?$/i;
  const SENSITIVE_HASH_RE = /(?:^|[^a-z0-9_])(?:token|access_token|id_token|code|key|secret|auth|sig|session|jwt|password|apikey|api_key|bearer)\s*=/i;
  const DECORATIVE_TAGS = new Set([
    'SVG', 'PATH', 'CIRCLE', 'RECT', 'LINE', 'POLYLINE', 'POLYGON', 'G', 'USE', 'DEFS', 'SYMBOL',
    'ELLIPSE', 'SPAN', 'I', 'B', 'EM', 'STRONG', 'SMALL', 'MARK'
  ]);
  const INTERACTIVE_SELECTOR = 'button,a,[role="button"],[role="link"],[role="tab"],[role="menuitem"],label,summary';
  const CONTAINER_SELECTOR = 'tr,li,article,section,dialog,[role="dialog"],[role="row"],[role="listitem"],[role="region"],aside,fieldset,form,main';
  const SHADOW_HOST_TAGS = new Set([
    'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DIV', 'FOOTER',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER',
    'MAIN', 'NAV', 'P', 'SECTION', 'SPAN'
  ]);

  let RAW_BOOT = null;
  if (typeof window !== 'undefined' && window.__WF_BOOTSTRAP__ && typeof window.__WF_BOOTSTRAP__ === 'object') {
    RAW_BOOT = Object.assign({}, window.__WF_BOOTSTRAP__);
    if (Array.isArray(window.__WF_BOOTSTRAP__.candidates)) {
      RAW_BOOT.candidates = window.__WF_BOOTSTRAP__.candidates.map(c => (c && typeof c === 'object' ? Object.assign({}, c) : c));
    }
    try {
      delete window.__WF_BOOTSTRAP__;
    } catch {
      try { window.__WF_BOOTSTRAP__.nonce = ''; } catch { /* ignore */ }
      try { window.__WF_BOOTSTRAP__ = undefined; } catch { /* ignore */ }
    }
  }

  let RAW_AUTO_PAIR = null;
  if (typeof window !== 'undefined' && window.__WF_AUTO_PAIR__ && typeof window.__WF_AUTO_PAIR__ === 'object') {
    RAW_AUTO_PAIR = Object.assign({}, window.__WF_AUTO_PAIR__);
    try {
      delete window.__WF_AUTO_PAIR__;
    } catch {
      try { window.__WF_AUTO_PAIR__.token = ''; } catch { /* ignore */ }
      try { window.__WF_AUTO_PAIR__ = undefined; } catch { /* ignore */ }
    }
    try {
      if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        document.querySelectorAll('script[data-wf-auto-pair="1"]').forEach(el => el.remove());
      }
    } catch { /* ignore */ }
  }

  const MODE = (RAW_BOOT && (RAW_BOOT.mode === 'compare-host' || RAW_BOOT.mode === 'compare-frame' || RAW_BOOT.mode === 'standalone'))
    ? RAW_BOOT.mode
    : 'standalone';

  // Standalone overlay runs only in the top-level document; ordinary <iframe>s exit silently.
  if (MODE === 'standalone') {
    let isSubframe = false;
    try {
      isSubframe = window.self !== window.top;
    } catch {
      isSubframe = true;
    }
    if (isSubframe) return;
  }

  // Synchronous idempotent guard before whenReady: prevent duplicate mounts before or after DOMContentLoaded.
  if (MODE === 'compare-frame') {
    if (window.__wfFrameMounted) return;
    window.__wfFrameMounted = true;
  } else {
    if (window.__wf && typeof window.__wf.show === 'function') {
      window.__wf.show();
      if (typeof window.__wf.focus === 'function') window.__wf.focus();
      return;
    }
    if (window.__wfBooting) return;
    window.__wfBooting = true;
  }

  // Lightweight non-intrusive tracker for closed Shadow DOM hosts (catches early --init-script paths).
  const CLOSED_SHADOW_HOSTS = typeof WeakSet === 'function' ? new WeakSet() : null;
  try {
    if (
      CLOSED_SHADOW_HOSTS &&
      typeof Element !== 'undefined' &&
      Element.prototype &&
      typeof Element.prototype.attachShadow === 'function'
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

  /* =========================================================================
     UTILITIES (UUID, Sanitization, Magic Bytes, Encoding, Formatting)
     ========================================================================= */

  function generateUuid() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
      if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const b = new Uint8Array(16);
        crypto.getRandomValues(b);
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        const hex = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      }
    } catch {
      // Fallback below
    }
    return `wf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function sanitizePagePath(locLike) {
    let pathname = '/';
    let hash = '';
    try {
      if (typeof locLike === 'string') {
        const u = new URL(locLike, window.location ? window.location.href : 'http://127.0.0.1/');
        pathname = u.pathname || '/';
        hash = u.hash || '';
      } else if (locLike && typeof locLike === 'object') {
        pathname = typeof locLike.pathname === 'string' && locLike.pathname ? locLike.pathname : '/';
        hash = typeof locLike.hash === 'string' ? locLike.hash : '';
      } else if (typeof window !== 'undefined' && window.location) {
        pathname = window.location.pathname || '/';
        hash = window.location.hash || '';
      }
    } catch {
      return '/';
    }

    const servedMatch = SERVED_LAUNCH_PATH_RE.exec(pathname);
    if (servedMatch) {
      pathname = servedMatch[1] ? `/${servedMatch[1]}` : '/';
    }

    if (!hash || hash === '#') return pathname;
    const decodedHash = hash.replace(/%([0-9a-f]{2})/gi, (_, byte) =>
      String.fromCharCode(Number.parseInt(byte, 16)));
    if (SENSITIVE_HASH_RE.test(decodedHash)) {
      return pathname;
    }
    const withoutHashQuery = hash.split('?')[0];
    if (!withoutHashQuery || withoutHashQuery === '#') return pathname;
    return `${pathname}${withoutHashQuery}`;
  }

  function parsePairCode(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed.startsWith(LOOPBACK_PREFIX)) {
      return { ok: false, error: '配对码须以 http://127.0.0.1:<端口>#<令牌> 开头' };
    }
    const hashIdx = trimmed.indexOf('#');
    if (hashIdx <= LOOPBACK_PREFIX.length) {
      return { ok: false, error: '配对码缺少 #令牌 片段' };
    }
    const endpoint = trimmed.slice(0, hashIdx);
    const token = trimmed.slice(hashIdx + 1);
    const portStr = endpoint.slice(LOOPBACK_PREFIX.length);
    if (!/^\d{1,5}$/.test(portStr)) {
      return { ok: false, error: '配对码端口无效' };
    }
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: '配对码端口超出有效范围 (1-65535)' };
    }
    if (!/^[0-9a-fA-F]{16,128}$/.test(token)) {
      return { ok: false, error: '配对令牌格式无效' };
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
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    ) {
      return 'image/png';
    }
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return 'image/jpeg';
    }
    // GIF: GIF87a / GIF89a
    if (
      bytes.length >= 6 &&
      bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
    ) {
      return 'image/gif';
    }
    // WebP: RIFF....WEBP
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
    return null;
  }

  function uint8ToBase64(bytes) {
    const chunkSize = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      parts.push(String.fromCharCode.apply(null, slice));
    }
    return btoa(parts.join(''));
  }

  function sanitizeFilename(name, mime) {
    const base = String(name || '').split(/[\\/]/).pop() || '';
    const cleaned = base.replace(/[\x00-\x1f<>:"|?*]/g, '').trim();
    if (cleaned) return cleaned.slice(0, 120);
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[mime] || 'png';
    return `clipboard-${Date.now()}.${ext}`;
  }

  function formatBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatRemaining(expiresAt) {
    if (!expiresAt) return '--:--';
    const diffSec = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
    if (!Number.isFinite(diffSec)) return '--:--';
    const h = Math.floor(diffSec / 3600);
    const m = Math.floor((diffSec % 3600) / 60);
    const s = diffSec % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function kindLabel(kind) {
    return { element: '元素点选', text: '划词批注', area: '框选区域', page: '整页意见' }[kind] || kind;
  }

  function utf8ByteLength(str) {
    try {
      return new TextEncoder().encode(str).byteLength;
    } catch {
      return str.length * 2;
    }
  }

  function decodedBase64Bytes(b64) {
    if (typeof b64 !== 'string' || b64.length === 0) return 0;
    const padding = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
    return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
  }

  function takeFirstCodePoints(str, max) {
    const chars = Array.from(String(str || ''));
    return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
  }

  function takeLastCodePoints(str, max) {
    const chars = Array.from(String(str || ''));
    return chars.length > max ? chars.slice(chars.length - max).join('') : chars.join('');
  }

  function escapeMarkdownText(value) {
    return String(value == null ? '' : value)
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/\x3c/g, '&lt;')
      .replace(/\x3e/g, '&gt;')
      .replace(/[\\^_~|*#`[\]()!.$+:=-]/g, '\\$&');
  }

  function escapeMarkdownCaption(value) {
    return escapeMarkdownText(value).replace(/\r\n?|\n/g, ' ');
  }

  function escapeMarkdownQuote(value) {
    return escapeMarkdownText(value).split(/\r\n?|\n/).map(line => `> ${line}`).join('\n');
  }

  function escapeMarkdownFilename(value) {
    return String(value == null ? '' : value)
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
      .replace(/\r\n?|\n/g, ' ')
      .replace(/&/g, '&amp;')
      .replace(/\x3c/g, '&lt;')
      .replace(/\x3e/g, '&gt;')
      .replace(/[\\^_~|*#`[\]()!$+:=]/g, '\\$&');
  }

  /* =========================================================================
     DOM & SVG HELPERS (Strict zero HTML-string sinks / Trusted Types safe)
     ========================================================================= */

  let useConstructableStyles = false;

  const FALLBACK_STYLES = {
    'wf-dock': {
      position: 'fixed', bottom: '18px', left: '50%', transform: 'translateX(-50%)',
      background: '#18181b', color: '#fafafa', border: '1px solid rgba(255,255,255,0.14)',
      borderRadius: '999px', padding: '4px 7px', display: 'flex', alignItems: 'center',
      gap: '4px', pointerEvents: 'auto', fontFamily: 'system-ui,sans-serif', fontSize: '12px',
      zIndex: '2147483645', maxWidth: 'calc(100vw - 16px)', overflowX: 'auto',
      boxShadow: '0 14px 36px rgba(0,0,0,0.24)', userSelect: 'none', boxSizing: 'border-box'
    },
    'wf-grip': {
      width: '24px', height: '32px', borderRadius: '99px', border: 'none', background: 'transparent',
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#a1a1aa',
      cursor: 'grab', flexShrink: '0', touchAction: 'none', padding: '0'
    },
    'wf-seg': {
      display: 'inline-flex', background: '#27272a', borderRadius: '99px', padding: '2px', gap: '2px', flexShrink: '0'
    },
    'wf-cand-btn': {
      height: '28px', padding: '0 10px', borderRadius: '99px', border: 'none', background: 'transparent',
      fontSize: '12px', fontWeight: '600', color: '#a1a1aa', whiteSpace: 'nowrap', cursor: 'pointer'
    },
    'wf-div': {
      width: '1px', height: '18px', background: 'rgba(255,255,255,0.14)', margin: '0 2px', flexShrink: '0'
    },
    'wf-tool-btn': {
      height: '32px', padding: '0 9px', borderRadius: '99px', border: 'none',
      background: 'transparent', color: '#d4d4d8', cursor: 'pointer', display: 'inline-flex',
      alignItems: 'center', gap: '5px', fontSize: '12px', whiteSpace: 'nowrap', flexShrink: '0'
    },
    'wf-cta': {
      height: '32px', padding: '0 13px', borderRadius: '99px', border: 'none',
      background: '#ffffff', color: '#18181b', cursor: 'pointer', display: 'inline-flex',
      alignItems: 'center', gap: '5px', fontSize: '12px', fontWeight: '600', whiteSpace: 'nowrap', flexShrink: '0'
    },
    'wf-card': {
      background: '#ffffff', color: '#18181b', border: '1px solid #d4d4d8',
      borderRadius: '12px', boxShadow: '0 18px 42px rgba(9,9,11,0.18)', pointerEvents: 'auto',
      fontFamily: 'system-ui,sans-serif', fontSize: '13px', boxSizing: 'border-box'
    },
    'wf-list-popover': {
      position: 'fixed', bottom: '68px', left: '50%', transform: 'translateX(-50%)',
      zIndex: '2147483645', width: '400px', maxWidth: 'calc(100vw - 20px)',
      maxHeight: 'min(62vh, 480px)', display: 'flex', flexDirection: 'column', overflow: 'hidden'
    },
    'wf-pop-head': {
      padding: '10px 14px', borderBottom: '1px solid #e4e4e7', display: 'flex',
      alignItems: 'center', justifyContent: 'space-between', gap: '8px', background: '#fafafa'
    },
    'wf-pop-title': {
      margin: '0', fontSize: '13px', fontWeight: '650', color: '#18181b'
    },
    'wf-pop-body': {
      padding: '12px 14px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px'
    },
    'wf-hover-box': {
      position: 'fixed', pointerEvents: 'none', zIndex: '2147483641',
      border: '2px solid #2563eb', background: 'rgba(37,99,235,0.08)', borderRadius: '4px',
      boxSizing: 'border-box'
    },
    'wf-hover-label': {
      position: 'absolute', left: '-2px', top: '-24px', background: '#2563eb', color: '#ffffff',
      fontSize: '11px', fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace',
      padding: '2px 6px', borderRadius: '4px 4px 4px 0', whiteSpace: 'nowrap', maxWidth: '280px',
      overflow: 'hidden', textOverflow: 'ellipsis'
    },
    'wf-area-rect': {
      position: 'fixed', border: '1.5px dashed #2563eb', background: 'rgba(37,99,235,0.11)',
      pointerEvents: 'none', zIndex: '2147483642', boxSizing: 'border-box'
    },
    'wf-area-dim': {
      position: 'absolute', right: '0', bottom: '-22px', background: '#18181b', color: '#ffffff',
      fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace', fontSize: '11px',
      padding: '1px 6px', borderRadius: '4px', whiteSpace: 'nowrap'
    },
    'wf-mode-banner': {
      position: 'fixed', top: '12px', left: '50%', transform: 'translateX(-50%)',
      zIndex: '2147483644', background: '#18181b', color: '#fafafa',
      border: '1px solid rgba(255,255,255,0.14)', borderRadius: '999px', padding: '5px 12px',
      fontSize: '12px', alignItems: 'center', gap: '8px', pointerEvents: 'auto', whiteSpace: 'nowrap'
    },
    'wf-mode-exit': {
      color: '#93c5fd', fontWeight: '600', fontSize: '11.5px', padding: '1px 7px',
      borderRadius: '999px', background: 'rgba(255,255,255,0.1)', border: 'none', cursor: 'pointer'
    },
    'wf-pins-layer': {
      position: 'fixed', inset: '0', pointerEvents: 'none', zIndex: '2147483638', overflow: 'hidden'
    },
    'wf-pin-area-box': {
      position: 'fixed', border: '1.5px dashed rgba(37,99,235,0.72)', background: 'rgba(37,99,235,0.06)',
      borderRadius: '4px', pointerEvents: 'none', boxSizing: 'border-box'
    },
    'wf-pin-wrap': {
      position: 'fixed', pointerEvents: 'auto', transform: 'translate(-50%, -50%)', zIndex: '2147483639'
    },
    'wf-pin': {
      width: '26px', height: '26px', borderRadius: '50%', background: '#18181b', color: '#ffffff',
      border: '2px solid #ffffff', boxShadow: '0 2px 8px rgba(9,9,11,0.28)', fontSize: '11.5px',
      fontWeight: '700', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer'
    },
    'wf-pin-tooltip': {
      position: 'absolute', left: '32px', top: '-4px', width: '236px', background: '#18181b',
      color: '#fafafa', border: '1px solid rgba(255,255,255,0.14)', borderRadius: '8px',
      padding: '8px 10px', boxShadow: '0 8px 24px rgba(9,9,11,0.22)', fontSize: '12px',
      lineHeight: '1.45', pointerEvents: 'none', opacity: '0', visibility: 'hidden', zIndex: '2147483640'
    },
    'wf-pin-tip-head': {
      fontSize: '11px', color: '#a1a1aa', marginBottom: '3px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
    },
    'wf-pin-tip-body': {
      color: '#fafafa', wordBreak: 'break-word'
    },
    'wf-pin-tip-foot': {
      fontSize: '10.5px', color: '#93c5fd', marginTop: '4px'
    },
    'wf-modal-backdrop': {
      position: 'fixed', inset: '0', background: 'rgba(9,9,11,0.44)', display: 'flex',
      alignItems: 'center', justifyContent: 'center', padding: '16px 12px',
      pointerEvents: 'auto', zIndex: '2147483646', boxSizing: 'border-box'
    },
    'wf-modal': {
      width: '680px', maxWidth: '100%', maxHeight: 'min(90vh, 840px)',
      display: 'flex', flexDirection: 'column', overflow: 'hidden'
    },
    'wf-modal-head': {
      padding: '12px 18px', borderBottom: '1px solid #e4e4e7', display: 'flex',
      alignItems: 'center', justifyContent: 'space-between', gap: '12px', background: '#fafafa', flexWrap: 'wrap'
    },
    'wf-modal-title': {
      margin: '0', fontSize: '15px', fontWeight: '650', color: '#18181b'
    },
    'wf-modal-sub': {
      fontSize: '11.5px', color: '#71717a', marginTop: '2px'
    },
    'wf-modal-body': {
      padding: '14px 18px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '14px', flex: '1', minHeight: '0'
    },
    'wf-modal-foot': {
      padding: '12px 18px', borderTop: '1px solid #e4e4e7', background: '#fafafa',
      display: 'flex', flexDirection: 'column', gap: '10px'
    },
    'wf-section-title': {
      margin: '0 0 8px', fontSize: '12px', fontWeight: '650', color: '#52525b'
    },
    'wf-capture-mask': {
      position: 'fixed', inset: '0', cursor: 'crosshair', pointerEvents: 'auto',
      zIndex: '2147483640', background: 'transparent'
    },
    'wf-drag-shield': {
      position: 'fixed', inset: '0', cursor: 'grabbing', pointerEvents: 'auto',
      zIndex: '2147483644', background: 'transparent', userSelect: 'none'
    },
    'wf-composer-popover': {
      position: 'fixed', width: '356px', maxWidth: 'calc(100vw - 20px)', padding: '12px',
      zIndex: '2147483646', pointerEvents: 'auto', boxSizing: 'border-box'
    },
    'wf-comp-head': {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '8px'
    },
    'wf-comp-target': {
      display: 'flex', alignItems: 'center', gap: '6px', minWidth: '0', flex: '1'
    },
    'wf-kind-pill': {
      fontSize: '11px', fontWeight: '600', padding: '2px 6px', borderRadius: '5px',
      background: '#eff6ff', color: '#2563eb', whiteSpace: 'nowrap', flexShrink: '0'
    },
    'wf-fallback-pill': {
      fontSize: '10.5px', fontWeight: '600', padding: '1px 6px', borderRadius: '5px',
      background: '#fffbeb', color: '#b45309', border: '1px solid #fde68a', whiteSpace: 'nowrap', flexShrink: '0'
    },
    'wf-parent-bar': {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px',
      background: '#f4f4f5', border: '1px solid #e4e4e7', borderRadius: '7px', padding: '4px 8px',
      marginBottom: '8px', fontSize: '11.5px', color: '#3f3f46'
    },
    'wf-parent-btns': {
      display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: '0'
    },
    'wf-quote-box': {
      background: '#fefce8', borderLeft: '3px solid #eab308', padding: '6px 9px',
      borderRadius: '0 6px 6px 0', fontSize: '12px', color: '#713f12', marginBottom: '8px', wordBreak: 'break-word'
    },
    'wf-textarea': {
      width: '100%', minHeight: '76px', padding: '8px 10px', border: '1px solid #d4d4d8',
      borderRadius: '8px', fontSize: '13px', color: '#18181b', background: '#ffffff', boxSizing: 'border-box'
    },
    'wf-input': {
      height: '32px', padding: '0 10px', border: '1px solid #d4d4d8', borderRadius: '7px',
      fontSize: '12px', color: '#18181b', background: '#ffffff', minWidth: '0', flex: '1', boxSizing: 'border-box'
    },
    'wf-mini-btn': {
      padding: '3px 8px', borderRadius: '5px', fontSize: '11px', fontWeight: '600',
      border: '1px solid #d4d4d8', background: '#ffffff', color: '#18181b',
      display: 'inline-flex', alignItems: 'center', gap: '4px', minHeight: '24px', cursor: 'pointer', whiteSpace: 'nowrap'
    },
    'wf-btn': {
      height: '30px', padding: '0 11px', borderRadius: '7px', fontSize: '12px', fontWeight: '600',
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '5px',
      border: '1px solid #d4d4d8', background: '#ffffff', color: '#18181b', cursor: 'pointer', whiteSpace: 'nowrap'
    },
    'wf-btn-primary': {
      background: '#18181b', borderColor: '#18181b', color: '#ffffff'
    },
    'wf-btn-accent': {
      background: '#2563eb', borderColor: '#2563eb', color: '#ffffff'
    },
    'wf-btn-danger': {
      color: '#dc2626', borderColor: '#fecaca', background: '#ffffff'
    },
    'wf-icon-btn': {
      width: '24px', height: '24px', borderRadius: '5px', border: 'none', background: 'transparent',
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#52525b', cursor: 'pointer'
    },
    'wf-note-item': {
      border: '1px solid #e4e4e7', borderRadius: '8px', padding: '9px 10px', background: '#ffffff',
      display: 'flex', flexDirection: 'column', gap: '6px'
    },
    'wf-note-top': {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px'
    },
    'wf-note-meta': {
      display: 'flex', alignItems: 'center', gap: '5px', minWidth: '0', flexWrap: 'wrap'
    },
    'wf-note-num': {
      width: '19px', height: '19px', borderRadius: '50%', background: '#18181b', color: '#ffffff',
      fontSize: '11px', fontWeight: '700', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: '0'
    },
    'wf-cand-tag': {
      fontSize: '10.5px', fontWeight: '650', padding: '1px 6px', borderRadius: '4px',
      background: '#f4f4f5', color: '#3f3f46', border: '1px solid #e4e4e7', whiteSpace: 'nowrap'
    },
    'wf-note-target-line': {
      fontSize: '11px', color: '#71717a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
    },
    'wf-note-body': {
      margin: '0', fontSize: '12.5px', color: '#18181b', lineHeight: '1.5', wordBreak: 'break-word', whiteSpace: 'pre-wrap'
    },
    'wf-note-actions': {
      display: 'flex', alignItems: 'center', gap: '4px', flexShrink: '0'
    },
    'wf-pref-chips': {
      display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap'
    },
    'wf-pref-chip': {
      padding: '4px 10px', borderRadius: '7px', fontSize: '12px', fontWeight: '550',
      border: '1px solid #d4d4d8', background: '#ffffff', color: '#3f3f46', minHeight: '28px',
      display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer'
    },
    'wf-status-row': {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
      padding: '8px 10px', borderRadius: '8px', fontSize: '12px', flexWrap: 'wrap',
      background: '#f4f4f5', border: '1px solid #e4e4e7'
    },
    'wf-pair-row': {
      display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap'
    },
    'wf-row-between': {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap'
    },
    'wf-row-gap': {
      display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap'
    },
    'wf-thumbs': {
      display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px'
    },
    'wf-thumb-item': {
      position: 'relative', border: '1px solid #e4e4e7', borderRadius: '6px', padding: '3px',
      background: '#fafafa', width: '96px', boxSizing: 'border-box'
    },
    'wf-thumb-img': {
      width: '100%', height: '52px', objectFit: 'cover', borderRadius: '4px', display: 'block', background: '#f4f4f5'
    },
    'wf-thumb-fallback': {
      width: '100%', height: '52px', borderRadius: '4px', background: '#eff6ff', border: '1px solid #bfdbfe',
      color: '#1e40af', fontSize: '10px', padding: '4px', display: 'flex', flexDirection: 'column',
      alignItems: 'center', justifyContent: 'center', gap: '2px', textAlign: 'center', boxSizing: 'border-box'
    },
    'wf-thumb-size': {
      fontSize: '9.5px', color: '#3b82f6'
    },
    'wf-thumb-missing': {
      width: '100%', height: '52px', borderRadius: '4px', background: '#fef3c7', color: '#92400e',
      fontSize: '10px', padding: '4px', display: 'flex', alignItems: 'center', justifyContent: 'center',
      textAlign: 'center', boxSizing: 'border-box'
    },
    'wf-thumb-name': {
      fontSize: '10px', color: '#52525b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: '3px'
    },
    'wf-thumb-del': {
      position: 'absolute', top: '-6px', right: '-6px', width: '18px', height: '18px', borderRadius: '50%',
      background: '#18181b', color: '#ffffff', fontSize: '11px', border: 'none', cursor: 'pointer',
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center'
    },
    'wf-banner': {
      padding: '8px 10px', borderRadius: '7px', fontSize: '12px', lineHeight: '1.45',
      background: '#f4f4f5', border: '1px solid #d4d4d8', color: '#18181b'
    },
    'wf-inline-error': {
      marginTop: '6px', padding: '6px 8px', borderRadius: '6px', background: '#fef2f2',
      border: '1px solid #fecaca', color: '#b91c1c', fontSize: '11.5px', lineHeight: '1.4'
    },
    'wf-md-preview': {
      background: '#18181b', color: '#e4e4e7', fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace',
      fontSize: '11px', lineHeight: '1.45', padding: '9px 10px', borderRadius: '8px',
      maxHeight: '150px', overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: '0'
    },
    'wf-empty': {
      padding: '10px 12px', textAlign: 'center', fontSize: '12px', color: '#71717a',
      border: '1px dashed #e4e4e7', borderRadius: '8px', background: '#ffffff'
    },
    'wf-subtle-note': {
      fontSize: '11.5px', color: '#71717a', lineHeight: '1.4'
    },
    'wf-toast': {
      position: 'fixed', top: '16px', left: '50%', transform: 'translateX(-50%)', zIndex: '2147483647',
      background: '#18181b', color: '#fafafa', border: '1px solid rgba(255,255,255,0.14)',
      padding: '7px 14px', borderRadius: '8px', fontSize: '12px', pointerEvents: 'none', textAlign: 'center'
    }
  };

  const FALLBACK_NARROW_STYLES = {
    'wf-dock': {
      bottom: '10px', padding: '4px 5px', gap: '2px',
      maxWidth: 'calc(100vw - 12px)', overflowX: 'auto'
    },
    'wf-grip': { display: 'none' },
    'wf-lbl': { display: 'none' },
    'wf-btn-label': { display: 'none' },
    'wf-cand-prefix': { display: 'none' },
    'wf-cta-extra': { display: 'none' },
    'wf-cand-btn': { padding: '0 7px', height: '26px', fontSize: '11px', maxWidth: '72px' },
    'wf-tool-btn': { padding: '0 6px', height: '30px', gap: '3px' },
    'wf-div': { margin: '0 1px' },
    'wf-cta': { padding: '0 10px', height: '30px', fontSize: '11.5px', gap: '4px' },
    'wf-list-popover': { bottom: '58px', width: 'calc(100vw - 16px)' },
    'wf-modal-head': { padding: '10px 12px' },
    'wf-modal-body': { padding: '10px 12px' },
    'wf-modal-foot': { padding: '10px 12px' }
  };

  function h(tag, props, children) {
    const el = document.createElement(tag);
    if (props) {
      if (!useConstructableStyles && props.className) {
        const isNarrow = typeof window !== 'undefined' && window.innerWidth <= 640;
        for (const cls of String(props.className).split(/\s+/)) {
          if (FALLBACK_STYLES[cls]) Object.assign(el.style, FALLBACK_STYLES[cls]);
          if (isNarrow && FALLBACK_NARROW_STYLES[cls]) Object.assign(el.style, FALLBACK_NARROW_STYLES[cls]);
        }
      }
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'className') el.className = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k.startsWith('on') && typeof v === 'function') {
          el.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (k === 'dataset' && typeof v === 'object') {
          for (const [dk, dv] of Object.entries(v)) el.dataset[dk] = String(dv);
        } else if (k === 'value' && 'value' in el) el.value = v;
        else if (k === 'checked' && 'checked' in el) el.checked = Boolean(v);
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
      }
    }
    if (children !== undefined && children !== null) {
      const list = Array.isArray(children) ? children : [children];
      for (const child of list) {
        if (child === undefined || child === null || child === false) continue;
        if (typeof child === 'string' || typeof child === 'number') {
          el.appendChild(document.createTextNode(String(child)));
        } else {
          el.appendChild(child);
        }
      }
    }
    return el;
  }

  const ICON_PATHS = {
    pointer: ['M5 3l12 7-5 1.5L10 17 5 3z'],
    target: ['M12 2v4M12 18v4M2 12h4M18 12h4', 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z'],
    text: ['M4 6h16M12 6v12M8 18h8'],
    area: ['M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4'],
    page: ['M6 3h9l4 4v14H6V3z', 'M14 3v5h5M9 12h6M9 16h4'],
    list: ['M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01'],
    check: ['M5 13l4 4L19 7'],
    send: ['M21 3L10 14', 'M21 3l-7 18-4-7-7-4 18-7z'],
    copy: ['M9 9h10v10H9z', 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1'],
    download: ['M12 3v12M7 10l5 5 5-5M4 19h16'],
    image: ['M4 5h16v14H4z', 'M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M4 16l4-4 3 3 4-4 5 5'],
    up: ['M12 19V5M6 11l6-6 6 6'],
    down: ['M12 5v14M6 13l6 6 6-6'],
    close: ['M6 6l12 12M18 6L6 18'],
    grip: ['M9 6h.01M9 12h.01M9 18h.01M15 6h.01M15 12h.01M15 18h.01'],
    edit: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z'],
    trash: ['M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13'],
    pin: ['M12 21s-6-5.3-6-10a6 6 0 1 1 12 0c0 4.7-6 10-6 10z', 'M12 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4z'],
    link: ['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'],
    refresh: ['M21 12a9 9 0 1 1-3-6.7L21 8', 'M21 3v5h-5'],
    lock: ['M7 11V7a5 5 0 0 1 10 0v4', 'M5 11h14v10H5z']
  };

  function svgIcon(name, size) {
    const sz = size || 14;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', String(sz));
    svg.setAttribute('height', String(sz));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const paths = ICON_PATHS[name] || ICON_PATHS.target;
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  /* =========================================================================
     SHADOW DOM STYLESHEET (Morph 1 Dark Capsule + Popover + Morph 3 Summary Card)
     ========================================================================= */

  const OVERLAY_CSS = `
    *, *::before, *::after { box-sizing: border-box; }
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      font-size: 13px;
      line-height: 1.5;
      color: #18181b;
      -webkit-font-smoothing: antialiased;
    }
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
      padding: 0 9px;
      border-radius: 99px;
      font-size: 12px;
      font-weight: 500;
      color: #d4d4d8;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
      flex-shrink: 0;
      transition: background 120ms ease, color 120ms ease;
    }
    .wf-tool-btn:hover { background: rgba(255, 255, 255, 0.1); color: #ffffff; }
    .wf-tool-btn[aria-pressed="true"] {
      background: #2563eb;
      color: #ffffff;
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
    .wf-modal-head {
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
    .wf-modal-foot {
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

    /* Toast */
    .wf-toast {
      position: fixed;
      top: 16px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 2147483647;
      background: #18181b;
      color: #fafafa;
      border: 1px solid rgba(255, 255, 255, 0.14);
      padding: 7px 14px;
      border-radius: 8px;
      font-size: 12px;
      box-shadow: 0 8px 24px rgba(9, 9, 11, 0.22);
      pointer-events: none;
      max-width: min(380px, calc(100vw - 24px));
      text-align: center;
    }
    .wf-toast.is-below-banner {
      top: 54px;
    }

    /* Narrow Screen Safety (390x844 zero horizontal overflow) */
    @media (max-width: 640px) {
      .wf-dock {
        bottom: 10px;
        padding: 4px 5px;
        gap: 2px;
        max-width: calc(100vw - 12px);
        overflow-x: auto;
      }
      .wf-tool-btn .wf-lbl, .wf-cta-extra, .wf-grip { display: none; }
      .wf-cand-btn { padding: 0 5px; height: 26px; font-size: 11px; max-width: 78px; white-space: nowrap; }
      .wf-tool-btn { padding: 0 6px; height: 30px; }
      .wf-div { margin: 0 1px; }
      .wf-cta { padding: 0 10px; height: 30px; font-size: 11.5px; }
      .wf-list-popover { bottom: 58px; width: calc(100vw - 16px); }
      .wf-modal-head, .wf-modal-body, .wf-modal-foot { padding: 10px 12px; }
    }
  `;

  /* =========================================================================
     ELEMENT SEMANTIC SNAPSHOT & PRIVACY HELPERS
     ========================================================================= */

  function isFormOrPasswordElement(el) {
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

  function isInsideFormOrPassword(node) {
    let cur = node && node.nodeType === 1 ? node : (node ? node.parentElement : null);
    while (cur && cur.nodeType === 1) {
      if (isFormOrPasswordElement(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function rangeIntersectsFormOrEditable(range) {
    if (!range) return false;
    if (
      isInsideFormOrPassword(range.startContainer) ||
      isInsideFormOrPassword(range.endContainer) ||
      isInsideFormOrPassword(range.commonAncestorContainer)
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

  function extractSafeTextFromRange(root, boundaryRange, overlayHost) {
    if (!root || !boundaryRange) return '';
    const parts = [];
    const isExcludedAncestor = node => {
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

  function extractSafeText(el, maxLen) {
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
    const walk = node => {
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

  function inferRole(el) {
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
      iframe: 'iframe', canvas: 'canvas'
    };
    return map[tag] || tag;
  }

  function findContainerLabel(el) {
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

  function findSourceRef(el) {
    let cur = el && el.nodeType === 1 ? el : null;
    while (cur && cur.nodeType === 1) {
      const ref = cur.getAttribute('data-source-ref');
      if (ref && ref.trim()) return ref.trim();
      cur = cur.parentElement;
    }
    return null;
  }

  function findStableId(el) {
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

  function cssEscapeIdent(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(str);
    return String(str).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function buildSelectorHint(el) {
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
        const sameTag = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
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

  function promoteDecorativeTarget(el) {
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

  function isRegionFallbackElement(el) {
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
    // Closed Shadow DOM host: exact match via early attachShadow tracker, plus post-injection heuristic
    // for custom elements and standard shadow-capable host tags with no open shadowRoot and empty light DOM.
    if (CLOSED_SHADOW_HOSTS && CLOSED_SHADOW_HOSTS.has(el)) {
      return true;
    }
    if ((tag.includes('-') || SHADOW_HOST_TAGS.has(tag)) && !el.shadowRoot && el.childNodes.length === 0) {
      return true;
    }
    return false;
  }

  function snapshotElement(el, point, depthAdjusted) {
    const r = el.getBoundingClientRect();
    const fallback = isRegionFallbackElement(el);
    return {
      kind: 'element',
      precision: fallback ? 'region-fallback' : 'element',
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
    if (!target) return '整页';
    if (target.kind === 'element') {
      const txt = target.text ? ` "${target.text.slice(0, 24)}${target.text.length > 24 ? '…' : ''}"` : '';
      return `${target.tag}${txt || (target.selectorHint ? ` · ${target.selectorHint}` : '')}`;
    }
    if (target.kind === 'text') {
      const q = target.quote || '';
      return `「${q.slice(0, 24)}${q.length > 24 ? '…' : ''}」`;
    }
    if (target.kind === 'area' && target.rect) {
      return `${target.rect.w}×${target.rect.h}px 区域`;
    }
    return '整页意见';
  }

  /* =========================================================================
     IME & EDITABLE GUARD
     ========================================================================= */

  let composingActive = false;

  function isImeEvent(e) {
    return Boolean(composingActive || (e && (e.isComposing || e.keyCode === 229 || e.which === 229)));
  }

  function isNodeEditable(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = node.tagName.toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (node.isContentEditable) return true;
    return false;
  }

  function isEventInEditable(e) {
    if (e && typeof e.composedPath === 'function') {
      const path = e.composedPath();
      for (const n of path) {
        if (isNodeEditable(n)) return true;
      }
    }
    if (e && e.target && isNodeEditable(e.target)) return true;
    const active = document.activeElement;
    if (active && isNodeEditable(active)) return true;
    if (active && active.shadowRoot && isNodeEditable(active.shadowRoot.activeElement)) return true;
    return false;
  }

  /* =========================================================================
     OVERLAY TRANSPORTS (4 Production Implementations)
     ========================================================================= */

  function mapHttpErrorCode(status, bodyCode) {
    if (status === 401 || status === 403) return 'unauthorized';
    if (bodyCode === 'idempotencyConflict') return 'conflict';
    if (status === 410) return 'expired';
    if (status === 413 || bodyCode === 'too_large' || bodyCode === 'payloadTooLarge') return 'too_large';
    if (status === 415 || status === 422 || bodyCode === 'invalid_image' || bodyCode === 'invalidImage') return 'invalid_image';
    return 'server_error';
  }

  function createExtensionBridgeTransport() {
    function sendExtMessage(msg) {
      return new Promise(resolve => {
        try {
          if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
            resolve({ ok: false, code: 'offline', message: '未检测到 Chrome 扩展运行环境' });
            return;
          }
          chrome.runtime.sendMessage(msg, resp => {
            if (chrome.runtime.lastError) {
              resolve({ ok: false, code: 'offline', message: '扩展后台连接失败，请刷新页面或重新点击扩展图标' });
              return;
            }
            resolve(resp || { ok: false, code: 'offline', message: '扩展后台未返回响应' });
          });
        } catch {
          resolve({ ok: false, code: 'offline', message: '调用扩展后台失败' });
        }
      });
    }

    return {
      kind: 'extension-bridge',
      async checkHealth() {
        const res = await sendExtMessage({ type: 'wf:health' });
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
          error: (res && (res.error || res.message)) || '本地接收器未连接'
        };
      },
      async submit(payload) {
        const res = await sendExtMessage({ type: 'wf:submit', payload });
        if (res && res.ok) {
          return { ok: true, batchId: res.batchId, deduplicated: Boolean(res.deduplicated) };
        }
        return {
          ok: false,
          code: (res && res.code) || 'offline',
          message: (res && res.message) || '发送到本地接收器失败，已保留全部草稿与图片'
        };
      }
    };
  }

  function createDirectReceiverHttpTransport(getPairing) {
    return {
      kind: 'direct-receiver-http',
      async checkHealth() {
        const pairing = getPairing();
        if (!pairing) {
          return { connected: false, error: '尚未粘贴配对码' };
        }
        try {
          const res = await fetch(`${pairing.endpoint}/health`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${pairing.token}` },
            cache: 'no-store'
          });
          let data = null;
          try { data = await res.json(); } catch { /* ignore */ }
          if (res.ok && data && data.ok) {
            return {
              connected: true,
              expiresAt: data.expiresAt,
              batchCount: data.batchCount,
              outLabel: data.outLabel
            };
          }
          if (res.status === 401 || res.status === 403) {
            return { connected: false, error: '配对令牌无效或已被拒绝，请重新粘贴配对码' };
          }
          return { connected: false, error: (data && data.message) || `接收器响应异常 (${res.status})` };
        } catch {
          return { connected: false, error: '无法连接本地接收器（可能已停止、过期或端口不可达）' };
        }
      },
      async submit(payload) {
        const pairing = getPairing();
        if (!pairing) {
          return { ok: false, code: 'offline', message: '尚未配对本地接收器，请粘贴配对码或改用离线导出' };
        }
        try {
          const res = await fetch(`${pairing.endpoint}/batches`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${pairing.token}`
            },
            body: JSON.stringify(payload)
          });
          let data = null;
          try { data = await res.json(); } catch { /* ignore */ }
          if ((res.status === 200 || res.status === 201) && data && data.ok) {
            return { ok: true, batchId: data.batchId, deduplicated: Boolean(data.deduplicated) };
          }
          const code = mapHttpErrorCode(res.status, data && data.code);
          const fallbackMsg = {
            unauthorized: '接收器鉴权失败（令牌无效或已过期），请重新配对',
            expired: '接收器会话已过期，请重启接收器并重新配对',
            conflict: '幂等键冲突（内容已变更），请重试或重新提交',
            too_large: '提交载荷超过 32 MiB 或单图超过 10 MiB 上限',
            invalid_image: '包含不被允许或损坏的图片附件',
            server_error: `本地接收器处理失败 (${res.status})`
          }[code] || '发送失败';
          return {
            ok: false,
            code,
            message: (data && data.message) || fallbackMsg
          };
        } catch {
          return {
            ok: false,
            code: 'offline',
            message: '无法连接本地接收器（已停止或网络不可达），草稿与图片已完整保留'
          };
        }
      }
    };
  }

  function createAgentBrowserPullTransport(onLock) {
    return {
      kind: 'agent-browser-pull',
      async checkHealth() {
        return { connected: true };
      },
      async submit(payload) {
        onLock(payload);
        return { ok: true, batchId: 'pending-pull', deduplicated: false };
      }
    };
  }

  function createOfflineExportTransport() {
    return {
      kind: 'offline-export',
      async checkHealth() {
        return { connected: false, error: '离线模式（未配对本地接收器）' };
      },
      async submit() {
        return { ok: false, code: 'offline', message: '当前处于离线模式，请粘贴配对码直连或使用复制 Markdown / 下载 JSON' };
      }
    };
  }

  /* =========================================================================
     MOUNT SHADOW DOM ROOT (Wait for documentElement if needed)
     ========================================================================= */

  function whenReady(fn) {
    if (document.documentElement) {
      fn();
    } else {
      document.addEventListener('DOMContentLoaded', fn, { once: true });
    }
  }

  function createShadowMount() {
    const host = document.createElement('div');
    host.id = 'wf-overlay-host';
    host.setAttribute('data-wf-overlay', '1');
    host.style.cssText = 'position:fixed;inset:0;width:0;height:0;overflow:visible;z-index:2147483647;pointer-events:none;';
    document.documentElement.appendChild(host);

    const shadow = host.attachShadow({ mode: 'open' });
    try {
      if (
        typeof CSSStyleSheet === 'function' &&
        CSSStyleSheet.prototype &&
        typeof CSSStyleSheet.prototype.replaceSync === 'function' &&
        'adoptedStyleSheets' in shadow
      ) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(OVERLAY_CSS);
        shadow.adoptedStyleSheets = [sheet];
        useConstructableStyles = true;
      }
    } catch {
      useConstructableStyles = false;
    }

    shadow.addEventListener('compositionstart', () => { composingActive = true; }, true);
    shadow.addEventListener('compositionend', () => { composingActive = false; }, true);
    document.addEventListener('compositionstart', () => { composingActive = true; }, true);
    document.addEventListener('compositionend', () => { composingActive = false; }, true);

    return { host, shadow };
  }

  /* =========================================================================
     CAPTURE ENGINE (Shared by standalone & compare-frame)
     ========================================================================= */

  function createCaptureEngine(ctx) {
    const {
      host,
      shadow,
      getTool,
      setTool,
      getAnnotationsForPins,
      onOpenNewComposer,
      onEditAnnotation,
      onToast
    } = ctx;

    const pinsLayer = h('div', { className: 'wf-pins-layer' });
    const hoverBox = h('div', { className: 'wf-hover-box', hidden: true }, [
      h('span', { className: 'wf-hover-label' })
    ]);
    const hoverLabel = hoverBox.firstChild;

    const captureMask = h('div', { className: 'wf-capture-mask', hidden: true });
    const areaRectEl = h('div', { className: 'wf-area-rect', hidden: true }, [
      h('span', { className: 'wf-area-dim' })
    ]);
    const areaDimEl = areaRectEl.firstChild;

    shadow.appendChild(pinsLayer);
    shadow.appendChild(hoverBox);
    shadow.appendChild(captureMask);
    shadow.appendChild(areaRectEl);

    const liveElements = new Map();
    let currentHoveredEl = null;
    let dragStart = null;
    let pinRaf = 0;
    let pendingMaskRelease = false;
    let releaseMaskTimer = 0;
    let releaseWindowCleanup = null;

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
        // Ignore if pointer capture is unavailable (e.g. synthetic events)
      }
      const onWinEnd = ev => {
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

    function probeElementAt(x, y) {
      const prevMask = captureMask.style.pointerEvents;
      const prevVis = host.style.visibility;
      captureMask.style.pointerEvents = 'none';
      host.style.visibility = 'hidden';
      let el = null;
      try {
        el = document.elementFromPoint(x, y);
        while (el && el.shadowRoot && el !== host) {
          const inner = el.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === el) break;
          el = inner;
        }
      } finally {
        host.style.visibility = prevVis;
        captureMask.style.pointerEvents = prevMask;
      }
      if (!el || el === host || host.contains(el)) return null;
      return el;
    }

    function showHoverForElement(el) {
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
      hoverLabel.textContent = `${tag}${snippet ? ` · ${snippet}` : ''}${fallback ? ' [区域降级]' : ''}`;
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

    function syncMaskVisibility() {
      const tool = getTool();
      if (tool === 'element') {
        if (pendingMaskRelease) finishPendingMaskRelease();
        captureMask.hidden = false;
        captureMask.classList.remove('is-area');
        areaRectEl.hidden = true;
      } else if (tool === 'area') {
        if (pendingMaskRelease) finishPendingMaskRelease();
        captureMask.hidden = false;
        captureMask.classList.add('is-area');
        hideHoverBox();
      } else {
        if (!pendingMaskRelease) {
          captureMask.hidden = true;
        }
        captureMask.classList.remove('is-area');
        areaRectEl.hidden = true;
        dragStart = null;
        if (tool !== 'element' && !pendingMaskRelease) hideHoverBox();
      }
    }

    // Element hover & click + Area drag on full-screen mask
    captureMask.addEventListener('pointermove', e => {
      const tool = getTool();
      if (tool === 'element') {
        const rawEl = probeElementAt(e.clientX, e.clientY);
        const promoted = promoteDecorativeTarget(rawEl);
        currentHoveredEl = promoted;
        if (promoted) showHoverForElement(promoted);
        else hideHoverBox();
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

    captureMask.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const tool = getTool();
      if (tool === 'element') {
        e.preventDefault();
        e.stopPropagation();
        const rawEl = probeElementAt(e.clientX, e.clientY);
        const targetEl = promoteDecorativeTarget(rawEl) || rawEl;
        if (!targetEl) return;
        const point = { x: e.clientX, y: e.clientY };
        const snapshot = snapshotElement(targetEl, point, 0);
        // Keep capture mask active until pointerup/mouseup/click finishes so zero events leak to page.
        armPendingMaskRelease(e.pointerId);
        setTool('browse');
        showHoverForElement(targetEl);
        onOpenNewComposer({
          target: snapshot,
          targetEl,
          elStack: [targetEl],
          point,
          anchorPoint: {
            x: Math.min(window.innerWidth - 20, Math.max(20, snapshot.rect.x + snapshot.rect.w / 2)),
            y: snapshot.rect.y + snapshot.rect.h + 8
          }
        });
      } else if (tool === 'area') {
        e.preventDefault();
        e.stopPropagation();
        dragStart = { x: e.clientX, y: e.clientY };
        areaRectEl.hidden = true;
      }
    });

    captureMask.addEventListener('pointerup', e => {
      if (pendingMaskRelease) {
        e.preventDefault();
        e.stopPropagation();
        schedulePendingMaskRelease();
        return;
      }
      const tool = getTool();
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
        scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) }
      };
      armPendingMaskRelease(e.pointerId);
      setTool('browse');
      schedulePendingMaskRelease();
      onOpenNewComposer({
        target,
        targetEl: null,
        elStack: [],
        anchorPoint: { x: x + w / 2, y: y + hVal + 8 }
      });
    });

    for (const evType of ['mousedown', 'mouseup', 'click']) {
      captureMask.addEventListener(evType, e => {
        if (!captureMask.hidden) {
          e.preventDefault();
          e.stopPropagation();
        }
      });
    }

    // Text selection capture (pointer passes through directly to page)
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
      // Extract up to 40 Unicode chars prefix and suffix using exact DOM Range boundaries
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
        // Ignore context extraction issues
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
          h: Math.round(r.height)
        }
      };

      setTool('browse');
      onOpenNewComposer({
        target,
        targetEl: commonEl,
        elStack: [],
        anchorPoint: {
          x: r.left + r.width / 2,
          y: r.bottom + 8
        }
      });
    }

    document.addEventListener('mouseup', handleTextSelectionCapture, false);

    function resolveAnchorElement(ann) {
      const live = liveElements.get(ann.id);
      if (live && live.isConnected) return live;
      if (ann.target && ann.target.kind === 'element' && ann.target.selectorHint) {
        try {
          const found = document.querySelector(ann.target.selectorHint);
          if (found && found !== host && !host.contains(found)) {
            liveElements.set(ann.id, found);
            return found;
          }
        } catch {
          // Ignore invalid selector fallback
        }
      }
      return null;
    }

    function renderPins() {
      pinsLayer.textContent = '';
      const list = getAnnotationsForPins();
      const vw = window.innerWidth;
      const vh = window.innerHeight;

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
                height: `${Math.round(t.rect.h)}px`
              }
            }));
            px = vx + t.rect.w;
            py = vy;
          }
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

        if (px === null || py === null) continue;
        if (px < -30 || px > vw + 30 || py < -30 || py > vh + 30) continue;

        const clampedX = Math.min(vw - 16, Math.max(16, px));
        const clampedY = Math.min(vh - 16, Math.max(16, py));
        const flipLeft = clampedX > vw - 270;
        const attCount = typeof ann.attachmentsCount === 'number'
          ? ann.attachmentsCount
          : (ann.attachments ? ann.attachments.length : 0);

        const tipNode = h('div', {
          className: `wf-pin-tooltip${flipLeft ? ' is-left' : ''}`,
          style: (!useConstructableStyles && flipLeft) ? { left: 'auto', right: '32px' } : {}
        }, [
          h('div', { className: 'wf-pin-tip-head' }, `#${index} · ${kindLabel(t.kind)} · ${describeTargetShort(t)}`),
          h('div', { className: 'wf-pin-tip-body' }, ann.comment || '（仅附截图）'),
          h('div', { className: 'wf-pin-tip-foot' }, `${attCount > 0 ? `含 ${attCount} 张图片 · ` : ''}点击编辑 / 删除`)
        ]);
        const wrap = h('div', {
          className: 'wf-pin-wrap',
          style: { left: `${Math.round(clampedX)}px`, top: `${Math.round(clampedY)}px` }
        }, [
          h('button', {
            type: 'button',
            className: 'wf-pin tabular',
            title: `批注 #${index}（点击编辑或删除）`,
            'aria-label': `批注 #${index}`,
            onClick: ev => {
              ev.stopPropagation();
              onEditAnnotation(ann, { x: clampedX, y: clampedY + 14 });
            }
          }, String(index)),
          tipNode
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
      registerLiveElement(id, el) {
        if (id && el && el.nodeType === 1) liveElements.set(id, el);
      },
      resolveAnchorElement
    };
  }

  /* =========================================================================
     ATTACHMENT PROCESSING & FRONTEND CAPACITY VALIDATION
     ========================================================================= */

  async function processImageFile(file) {
    if (!file) return { ok: false, error: '未选择文件' };
    if (file.size > MAX_IMAGE_BYTES) {
      return { ok: false, error: `图片「${file.name || '未命名'}」超过单图 10 MiB 上限` };
    }
    let buf;
    try {
      buf = await file.arrayBuffer();
    } catch {
      return { ok: false, error: '读取图片文件失败' };
    }
    const bytes = new Uint8Array(buf);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
      return { ok: false, error: '图片体积为空或超过 10 MiB 上限' };
    }
    const detectedMime = detectMagicMime(bytes);
    if (!detectedMime || !ALLOWED_MIMES.has(detectedMime)) {
      return { ok: false, error: '仅支持 PNG、JPEG、WebP 或 GIF 图片（文件头魔数校验未通过）' };
    }
    if (file.type && ALLOWED_MIMES.has(file.type) && file.type !== detectedMime) {
      return { ok: false, error: `图片声明类型 (${file.type}) 与文件头 (${detectedMime}) 不一致，已拒绝` };
    }
    if (file.type && !ALLOWED_MIMES.has(file.type)) {
      return { ok: false, error: `不支持的图片类型 (${file.type})，仅限 PNG/JPEG/WebP/GIF` };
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
    return h('div', {
      className: 'wf-thumb-fallback',
      style: heightPx && heightPx !== 52 ? { height: `${heightPx}px` } : {},
      title: `${att.filename}（页面策略限制预览，原图已保留用于提交）`
    }, [
      svgIcon('image', heightPx && heightPx < 48 ? 13 : 15),
      h('span', { className: 'wf-thumb-size tabular' }, formatBytes(byteLen))
    ]);
  }

  function createAttachmentThumbNode(att, heightPx) {
    const hPx = heightPx || 52;
    if (att.missing) {
      return h('div', {
        className: 'wf-thumb-missing',
        style: hPx !== 52 ? { height: `${hPx}px` } : {}
      }, hPx < 48 ? '需重贴或移除' : '刷新后缺失，请重贴或移除');
    }
    if (att.previewBlocked) {
      return createThumbFallbackNode(att, hPx);
    }
    const img = h('img', {
      className: 'wf-thumb-img',
      style: hPx !== 52 ? { height: `${hPx}px` } : {},
      alt: att.filename
    });
    img.addEventListener('error', () => {
      att.previewBlocked = true;
      const fallback = createThumbFallbackNode(att, hPx);
      if (img.parentNode) img.parentNode.replaceChild(fallback, img);
    }, { once: true });
    img.src = `data:${att.mime};base64,${att.dataBase64}`;
    return img;
  }

  /* =========================================================================
     COMPOSER POPOVER RENDERER (Shared by standalone, compare-host & compare-frame)
     ========================================================================= */

  function createComposerController(ctx) {
    const {
      shadow,
      onSave,
      onDelete,
      onClose,
      onShowHover,
      onHideHover,
      getExistingBatchImageStats,
      onToast
    } = ctx;

    const composerRoot = h('div');
    shadow.appendChild(composerRoot);
    let composer = null;
    let inlineError = null;

    function getComposer() {
      return composer;
    }

    function open(opts) {
      inlineError = null;
      composer = {
        editId: opts.editId || null,
        candidateId: opts.candidateId || null,
        target: opts.target,
        targetEl: opts.targetEl || null,
        elStack: opts.elStack ? opts.elStack.slice() : (opts.targetEl ? [opts.targetEl] : []),
        point: opts.point || (opts.target && opts.target.point) || null,
        anchorPoint: opts.anchorPoint || { x: window.innerWidth / 2, y: 200 },
        comment: opts.comment || '',
        attachments: (opts.attachments || []).map(a => ({ ...a }))
      };
      if (composer.targetEl && onShowHover) onShowHover(composer.targetEl);
      render();
      requestAnimationFrame(() => {
        const ta = composerRoot.querySelector('textarea');
        if (ta) ta.focus();
      });
    }

    function close() {
      if (!composer) return;
      composer = null;
      inlineError = null;
      composerRoot.textContent = '';
      if (onHideHover) onHideHover();
      if (onClose) onClose();
    }

    function stepParent() {
      if (!composer || !composer.targetEl) return;
      const parent = composer.targetEl.parentElement;
      if (!parent || parent === document.documentElement) {
        onToast('已到达页面最顶层元素');
        return;
      }
      composer.elStack.push(parent);
      composer.targetEl = parent;
      composer.target = snapshotElement(parent, composer.point, composer.elStack.length - 1);
      if (onShowHover) onShowHover(parent);
      render();
    }

    function stepChild() {
      if (!composer || composer.elStack.length <= 1) return;
      composer.elStack.pop();
      const child = composer.elStack[composer.elStack.length - 1];
      composer.targetEl = child;
      composer.target = snapshotElement(child, composer.point, composer.elStack.length - 1);
      if (onShowHover) onShowHover(child);
      render();
    }

    async function addFiles(fileList) {
      if (!composer || !fileList || fileList.length === 0) return;
      inlineError = null;
      const stats = getExistingBatchImageStats(composer.editId);
      let curCount = stats.imageCount + composer.attachments.filter(a => !a.missing).length;
      let curEstimatedBytes = stats.estimatedBytes + composer.attachments.reduce((acc, a) => acc + (a.dataBase64 ? a.dataBase64.length + 120 : 0), 0);

      for (const file of Array.from(fileList)) {
        if (curCount >= MAX_BATCH_IMAGES) {
          inlineError = `单批最多附加 ${MAX_BATCH_IMAGES} 张图片，已跳过超出部分`;
          break;
        }
        const res = await processImageFile(file);
        if (!res.ok) {
          inlineError = res.error;
          continue;
        }
        const nextBytes = curEstimatedBytes + res.attachment.dataBase64.length + 160;
        if (nextBytes > MAX_PAYLOAD_BYTES) {
          inlineError = '预估总请求体将超过 32 MiB 上限，请减少图片数量或压缩图片体积';
          break;
        }
        composer.attachments.push(res.attachment);
        curCount += 1;
        curEstimatedBytes = nextBytes;
      }
      render();
    }

    function submit() {
      if (!composer) return;
      const trimmed = composer.comment.trim();
      const validAtts = composer.attachments.filter(a => !a.missing && a.dataBase64);
      const missingAtts = composer.attachments.filter(a => a.missing);
      if (missingAtts.length > 0) {
        inlineError = '存在刷新后丢失的图片占位，请先移除或重新粘贴后再保存';
        render();
        return;
      }
      if (!trimmed && validAtts.length === 0) {
        inlineError = '请输入批注内容或附加至少一张图片';
        render();
        return;
      }
      const payload = {
        editId: composer.editId,
        candidateId: composer.candidateId,
        target: composer.target,
        targetEl: composer.targetEl,
        comment: trimmed || '（仅附截图说明）',
        attachments: validAtts.map(a => ({
          clientId: a.clientId,
          filename: a.filename,
          mime: a.mime,
          bytes: a.bytes,
          dataBase64: a.dataBase64
        }))
      };
      composer = null;
      inlineError = null;
      composerRoot.textContent = '';
      if (onHideHover) onHideHover();
      onSave(payload);
    }

    function render() {
      composerRoot.textContent = '';
      if (!composer) return;

      const fileInput = h('input', {
        type: 'file',
        accept: 'image/png,image/jpeg,image/webp,image/gif',
        multiple: true,
        hidden: true,
        onChange: e => {
          addFiles(e.target.files);
          e.target.value = '';
        }
      });

      const ta = h('textarea', {
        className: 'wf-textarea',
        placeholder: '写下问题或修改建议（⌘/Ctrl+Enter 保存，Enter 换行，支持 ⌘V 粘贴截图）...',
        value: composer.comment,
        onInput: e => {
          composer.comment = e.target.value;
          if (inlineError) {
            inlineError = null;
            const errNode = composerRoot.querySelector('.wf-inline-error');
            if (errNode) errNode.remove();
          }
        },
        onPaste: e => {
          const items = e.clipboardData && e.clipboardData.items ? Array.from(e.clipboardData.items) : [];
          const imgFiles = items.filter(it => it.kind === 'file' && it.type.startsWith('image/')).map(it => it.getAsFile()).filter(Boolean);
          if (imgFiles.length > 0) {
            e.preventDefault();
            addFiles(imgFiles);
          }
        },
        onKeydown: e => {
          if (isImeEvent(e)) return;
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            submit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }
      });

      const target = composer.target;
      const isFallback = target && target.precision === 'region-fallback';
      const showParentBar = target && target.kind === 'element' && composer.targetEl;

      const pop = h('section', {
        className: 'wf-card wf-composer-popover',
        role: 'dialog',
        'aria-label': composer.editId ? '编辑批注' : '新建批注'
      }, [
        h('div', { className: 'wf-comp-head' }, [
          h('div', { className: 'wf-comp-target' }, [
            h('span', { className: 'wf-kind-pill' }, kindLabel(target.kind)),
            isFallback ? h('span', { className: 'wf-fallback-pill', title: '跨源 iframe / 画布 / 封闭组件降级为区域坐标定位' }, '区域降级') : null,
            h('span', { className: 'wf-selector-text', title: describeTargetShort(target) }, describeTargetShort(target))
          ]),
          h('button', {
            type: 'button',
            className: 'wf-icon-btn',
            'aria-label': '关闭批注编辑器',
            onClick: close
          }, svgIcon('close', 14))
        ]),

        showParentBar ? h('div', { className: 'wf-parent-bar' }, [
          h('span', { className: 'mono', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            `<${target.tag}>${target.depthAdjusted > 0 ? ` (上移 ${target.depthAdjusted} 层)` : ''}`),
          h('div', { className: 'wf-parent-btns' }, [
            h('button', {
              type: 'button',
              className: 'wf-mini-btn',
              disabled: !composer.targetEl.parentElement || composer.targetEl.parentElement === document.documentElement,
              onClick: stepParent
            }, [svgIcon('up', 11), '选父级']),
            h('button', {
              type: 'button',
              className: 'wf-mini-btn',
              disabled: composer.elStack.length <= 1,
              onClick: stepChild
            }, [svgIcon('down', 11), '回子级'])
          ])
        ]) : null,

        target.kind === 'text' && target.quote
          ? h('div', { className: 'wf-quote-box' }, `「${target.quote}」`)
          : null,

        ta,
        fileInput,

        h('div', { className: 'wf-attach-row' }, [
          h('button', {
            type: 'button',
            className: 'wf-mini-btn',
            onClick: () => fileInput.click()
          }, [svgIcon('image', 12), '上传图片']),
          h('span', { className: 'wf-attach-hint' }, '⌘V 粘贴 · PNG/JPG/WebP/GIF ≤10MB')
        ]),

        inlineError ? h('div', { className: 'wf-inline-error', role: 'alert' }, inlineError) : null,

        composer.attachments.length > 0 ? h('div', { className: 'wf-thumbs' }, composer.attachments.map((att, idx) =>
          h('div', { className: `wf-thumb-item${att.missing ? ' is-missing' : ''}` }, [
            createAttachmentThumbNode(att, 52),
            h('div', { className: 'wf-thumb-name', title: att.filename }, att.filename),
            h('button', {
              type: 'button',
              className: 'wf-thumb-del',
              'aria-label': `移除 ${att.filename}`,
              onClick: () => {
                composer.attachments.splice(idx, 1);
                render();
              }
            }, '×')
          ])
        )) : null,

        h('div', { className: 'wf-comp-foot' }, [
          h('span', { style: { fontSize: '11px', color: '#71717a' } }, '⌘/Ctrl+Enter 保存 · Enter 换行'),
          h('div', { className: 'wf-row-gap' }, [
            composer.editId && onDelete ? h('button', {
              type: 'button',
              className: 'wf-btn wf-btn-danger',
              onClick: () => {
                const delId = composer.editId;
                const candId = composer.candidateId;
                close();
                onDelete(delId, candId);
              }
            }, '删除') : null,
            h('button', { type: 'button', className: 'wf-btn', onClick: close }, '取消'),
            h('button', {
              type: 'button',
              className: 'wf-btn wf-btn-accent',
              dataset: { wfSaveNote: '1' },
              onClick: submit
            }, composer.editId ? '更新批注' : '保存批注')
          ])
        ])
      ]);

      composerRoot.appendChild(pop);

      // Clamp popover cleanly inside viewport above bottom dock
      const rect = pop.getBoundingClientRect();
      const margin = 12;
      const pt = composer.anchorPoint || { x: window.innerWidth / 2, y: 200 };
      let left = pt.x - rect.width / 2;
      let top = pt.y + 8;
      if (left < margin) left = margin;
      if (left + rect.width > window.innerWidth - margin) {
        left = Math.max(margin, window.innerWidth - rect.width - margin);
      }
      const bottomSafe = 74;
      if (top + rect.height > window.innerHeight - bottomSafe) {
        top = Math.max(16, pt.y - rect.height - 18);
      }
      if (top < 16) top = 16;
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
    }

    return { open, close, getComposer, render };
  }

  /* =========================================================================
     MODE A: COMPARE-FRAME (Runs inside each candidate <iframe srcdoc>)
     ========================================================================= */

  function bootCompareFrame(config) {
    const { host, shadow } = createShadowMount();
    const candidateId = String(config.candidateId || '');
    const nonce = String(config.nonce || '');

    let currentTool = 'browse';
    let syncedAnnotations = [];
    let syncedBatchStats = { imageCount: 0, estimatedBytes: 0 };

    const bannerEl = h('div', { className: 'wf-mode-banner', hidden: true });
    const toastEl = h('div', { className: 'wf-toast', hidden: true, role: 'status', 'aria-live': 'polite' });
    shadow.appendChild(bannerEl);
    shadow.appendChild(toastEl);

    let toastTimer = 0;
    function showToast(msg) {
      toastEl.textContent = msg;
      toastEl.classList.toggle('is-below-banner', !bannerEl.hidden);
      toastEl.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2400);
    }

    function postToHost(type, extra) {
      try {
        window.parent.postMessage(Object.assign({
          channel: COMPARE_CHANNEL,
          nonce,
          type,
          candidateId
        }, extra || {}), '*');
      } catch {
        // Ignore cross-frame post failure
      }
    }

    function renderModeBanner() {
      bannerEl.textContent = '';
      if (currentTool === 'browse') {
        bannerEl.hidden = true;
        if (!useConstructableStyles) bannerEl.style.display = 'none';
        return;
      }
      const tips = {
        element: '元素点选：点击任意元素（已拦截页面点击）',
        text: '划词批注：拖动选中正文文本',
        area: '框选区域：按住拖拽框选任意区域'
      };
      bannerEl.hidden = false;
      if (!useConstructableStyles) bannerEl.style.display = 'inline-flex';
      bannerEl.appendChild(h('span', null, tips[currentTool] || ''));
      bannerEl.appendChild(h('button', {
        type: 'button',
        className: 'wf-mode-exit',
        onClick: () => {
          setLocalTool('browse');
          postToHost('wf:tool-reset');
        }
      }, '退出 (Esc)'));
    }

    let capture;
    const composerCtrl = createComposerController({
      shadow,
      onShowHover: el => capture.showHoverForElement(el),
      onHideHover: () => capture.hideHoverBox(),
      getExistingBatchImageStats: excludeEditId => {
        if (!excludeEditId) return syncedBatchStats;
        const found = syncedAnnotations.find(a => a.id === excludeEditId);
        if (!found || !Array.isArray(found.attachments)) return syncedBatchStats;
        const subtractCount = found.attachments.filter(a => !a.missing && a.dataBase64).length;
        const subtractBytes = found.attachments.reduce((acc, a) => acc + (a.dataBase64 ? a.dataBase64.length + 160 : 0), 0);
        return {
          imageCount: Math.max(0, syncedBatchStats.imageCount - subtractCount),
          estimatedBytes: Math.max(0, syncedBatchStats.estimatedBytes - subtractBytes)
        };
      },
      onToast: showToast,
      onSave: data => {
        if (data.editId) {
          if (data.targetEl) capture.registerLiveElement(data.editId, data.targetEl);
          postToHost('wf:annotation-update', {
            id: data.editId,
            comment: data.comment,
            attachments: data.attachments,
            target: data.target
          });
          capture.scheduleRenderPins();
        } else {
          const id = `ann-${generateUuid().slice(0, 8)}`;
          if (data.targetEl) capture.registerLiveElement(id, data.targetEl);
          const item = {
            id,
            createdAt: new Date().toISOString(),
            pagePath: sanitizePagePath(window.location),
            candidateId,
            viewport: { w: window.innerWidth, h: window.innerHeight },
            target: data.target,
            comment: data.comment,
            attachments: data.attachments
          };
          postToHost('wf:annotation-create', { item });
        }
      },
      onDelete: delId => {
        postToHost('wf:annotation-delete', { id: delId });
      }
    });

    function setLocalTool(tool) {
      currentTool = tool || 'browse';
      capture.syncMaskVisibility();
      renderModeBanner();
    }

    capture = createCaptureEngine({
      host,
      shadow,
      getTool: () => currentTool,
      setTool: tool => {
        setLocalTool(tool);
        if (tool === 'browse') postToHost('wf:tool-reset');
      },
      getAnnotationsForPins: () => syncedAnnotations.map(a => ({ ann: a, index: a.index })),
      onOpenNewComposer: opts => composerCtrl.open(Object.assign({ candidateId }, opts)),
      onEditAnnotation: (ann, anchorPoint) => {
        const el = capture.resolveAnchorElement(ann);
        composerCtrl.open({
          editId: ann.id,
          candidateId,
          target: ann.target,
          targetEl: el,
          elStack: el ? [el] : [],
          anchorPoint,
          comment: ann.comment,
          attachments: ann.attachments || []
        });
      },
      onToast: showToast
    });

    window.addEventListener('message', e => {
      if (e.source !== window.parent) return;
      const msg = e.data;
      if (!msg || typeof msg !== 'object' || msg.channel !== COMPARE_CHANNEL || msg.nonce !== nonce) return;
      if (msg.type === 'wf:set-tool') {
        setLocalTool(msg.tool || 'browse');
      } else if (msg.type === 'wf:sync-annotations') {
        syncedAnnotations = Array.isArray(msg.annotations) ? msg.annotations : [];
        if (msg.batchStats && typeof msg.batchStats === 'object') {
          syncedBatchStats = {
            imageCount: Number(msg.batchStats.imageCount) || 0,
            estimatedBytes: Number(msg.batchStats.estimatedBytes) || 0
          };
        }
        capture.renderPins();
      } else if (msg.type === 'wf:locate-annotation') {
        const found = syncedAnnotations.find(a => a.id === msg.id);
        if (!found) return;
        composerCtrl.close();
        const el = capture.resolveAnchorElement(found);
        if (el) {
          try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
          capture.showHoverForElement(el);
          setTimeout(() => {
            if (!composerCtrl.getComposer() && currentTool !== 'element') capture.hideHoverBox();
          }, 1400);
        } else if (found.target && found.target.kind === 'area' && found.target.scroll) {
          window.scrollTo({
            top: Math.max(0, found.target.scroll.y),
            left: Math.max(0, found.target.scroll.x),
            behavior: 'smooth'
          });
        } else if (found.target && found.target.rect) {
          capture.showHoverForRect(found.target.rect, describeTargetShort(found.target));
          setTimeout(() => {
            if (!composerCtrl.getComposer() && currentTool !== 'element') capture.hideHoverBox();
          }, 1400);
        }
        capture.scheduleRenderPins();
      } else if (msg.type === 'wf:open-annotation') {
        const found = syncedAnnotations.find(a => a.id === msg.id);
        if (!found) return;
        const el = capture.resolveAnchorElement(found);
        if (el) {
          try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
          const r = el.getBoundingClientRect();
          composerCtrl.open({
            editId: found.id,
            candidateId,
            target: found.target,
            targetEl: el,
            elStack: [el],
            anchorPoint: { x: r.left + r.width / 2, y: r.bottom + 8 },
            comment: found.comment,
            attachments: found.attachments || []
          });
        } else {
          if (found.target && found.target.kind === 'area' && found.target.scroll) {
            window.scrollTo({ top: Math.max(0, found.target.scroll.y), left: Math.max(0, found.target.scroll.x), behavior: 'smooth' });
          }
          composerCtrl.open({
            editId: found.id,
            candidateId,
            target: found.target,
            targetEl: null,
            elStack: [],
            anchorPoint: { x: window.innerWidth / 2, y: 180 },
            comment: found.comment,
            attachments: found.attachments || []
          });
        }
      } else if (msg.type === 'wf:close-popovers') {
        composerCtrl.close();
        setLocalTool('browse');
      }
    });

    window.addEventListener('keydown', e => {
      if (isImeEvent(e)) return;
      if (e.key === 'Escape') {
        const insideOverlay = typeof e.composedPath === 'function' && e.composedPath().includes(host);
        if (!insideOverlay && isEventInEditable(e)) return;
        if (composerCtrl.getComposer()) {
          e.preventDefault();
          composerCtrl.close();
          return;
        }
        if (currentTool !== 'browse') {
          e.preventDefault();
          setLocalTool('browse');
          postToHost('wf:tool-reset');
          return;
        }
        postToHost('wf:shortcut', { key: 'Escape' });
        return;
      }
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (isEventInEditable(e) || composerCtrl.getComposer()) return;
        postToHost('wf:shortcut', { key: e.key });
      }
    });

    postToHost('wf:frame-ready');
  }

  /* =========================================================================
     MODE B: STANDALONE & COMPARE-HOST (Full Capsule + Quick List + Summary Modal)
     ========================================================================= */

  function bootHostOverlay(config) {
    const { host, shadow } = createShadowMount();

    const isCompareHost = config.mode === 'compare-host';
    const candidates = isCompareHost && Array.isArray(config.candidates) && config.candidates.length >= 2
      ? config.candidates.map(c => ({ id: String(c.id), label: String(c.label || c.id) }))
      : null;
    const isMulti = Boolean(candidates);
    const selectionMode = config.selectionMode === 'multi' ? 'multi' : 'single';
    const nonce = config.nonce ? String(config.nonce) : '';
    const source = config.source || 'agent-browser';
    const candidateSig = candidates
      ? candidates.map(c => `${encodeURIComponent(c.id)}=${encodeURIComponent(c.label)}`).join('&')
      : '';
    const hostPathKey = sanitizePagePath({
      pathname: (typeof window !== 'undefined' && window.location && window.location.pathname)
        ? window.location.pathname
        : '/',
      hash: ''
    });
    const revisionValue = config.revision !== undefined ? config.revision : null;
    const revisionKey = encodeURIComponent(revisionValue === null ? '' : String(revisionValue));
    const draftStorageKey = isCompareHost
      ? `wf_draft_v1::${config.mode}::${source}::${hostPathKey}::${revisionKey}::${candidateSig}`
      : `wf_draft_v1::${config.mode}::${source}::${revisionKey}`;

    let initialInlinePairing = null;
    if (
      RAW_AUTO_PAIR &&
      source !== 'chrome-extension' &&
      source !== 'agent-browser' &&
      typeof RAW_AUTO_PAIR.endpoint === 'string' &&
      typeof RAW_AUTO_PAIR.token === 'string'
    ) {
      const parsedAuto = parsePairCode(`${RAW_AUTO_PAIR.endpoint}#${RAW_AUTO_PAIR.token}`);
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
      summaryOpen: false,
      showMdPreview: false,
      pairPanelOpen: false,
      dockPos: null,
      idempotencyKey: generateUuid(),
      batchExportedOrLocked: false,
      annotations: [],
      prefStatus: 'unanswered', // 'unanswered' | 'preferred' | 'deferred' | 'none_fit'
      prefCandidateIds: [],
      summaryNote: '',
      lockedForPull: false,
      lockedPayload: null,
      submitting: false,
      deliveryBanner: null, // { kind: 'ok' | 'warn' | 'error', text: string }
      inlinePairing: initialInlinePairing,  // { endpoint, port, token, pairCode, autoPaired? } for offline-html / compare-shell
      pairInputValue: '',
      pairError: null,
      receiver: {
        checked: false,
        paired: Boolean(initialInlinePairing),
        connected: Boolean(initialInlinePairing),
        expiresAt: initialInlinePairing && RAW_AUTO_PAIR && RAW_AUTO_PAIR.expiresAt ? String(RAW_AUTO_PAIR.expiresAt) : null,
        batchCount: null,
        outLabel: initialInlinePairing && RAW_AUTO_PAIR && RAW_AUTO_PAIR.outLabel ? String(RAW_AUTO_PAIR.outLabel) : null,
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

    function annotationFingerprint(ann) {
      return JSON.stringify({
        id: ann.id,
        createdAt: ann.createdAt,
        pagePath: ann.pagePath,
        candidateId: ann.candidateId || null,
        viewport: ann.viewport || null,
        target: ann.target,
        comment: ann.comment,
        attachments: (ann.attachments || []).map(att => ({
          clientId: att.clientId,
          filename: att.filename,
          mime: att.mime,
          missing: Boolean(att.missing),
          dataBase64: att.dataBase64 || null
        }))
      });
    }

    // UI mount roots inside Shadow DOM
    const bannerEl = h('div', { className: 'wf-mode-banner', hidden: true });
    const dragShieldEl = h('div', { className: 'wf-drag-shield', hidden: true });
    const dockRoot = h('div');
    const listRoot = h('div');
    const modalRoot = h('div');
    const toastEl = h('div', { className: 'wf-toast', hidden: true, role: 'status', 'aria-live': 'polite' });
    let activeDockDragCleanup = null;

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
      toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2600);
    }

    function findCandidate(id) {
      if (!candidates) return null;
      return candidates.find(c => c.id === id) || null;
    }

    function escapeRegExp(str) {
      return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function isShortCandidateId(id) {
      return /^[A-Za-z0-9]$/.test(String(id || ''));
    }

    function formatCandidateShort(candOrId) {
      const c = typeof candOrId === 'string' ? findCandidate(candOrId) : candOrId;
      const id = c ? c.id : String(candOrId || '');
      if (!id) return '';
      if (isShortCandidateId(id)) return `方案 ${id.toUpperCase()}`;
      return id;
    }

    function formatCandidateDisplay(candOrId) {
      const c = typeof candOrId === 'string' ? findCandidate(candOrId) : candOrId;
      if (!c) return formatCandidateShort(candOrId);
      const short = formatCandidateShort(c);
      const label = String(c.label || '').trim();
      if (!label || label === c.id || label === short) return short;
      const idEsc = escapeRegExp(c.id);
      if (isShortCandidateId(c.id)) {
        if (new RegExp(`^方案\\s*${idEsc}(?:$|\\s|[:：·\\-—]|[\\u4e00-\\u9fff])`, 'i').test(label)) {
          return label;
        }
        const stripped = new RegExp(`^${idEsc}\\s*[:：·—]\\s*(.+)$`, 'i').exec(label);
        if (stripped) {
          return `${short} · ${stripped[1]}`;
        }
      } else if (new RegExp(`^${idEsc}(?:$|\\s|[:：·\\-—])`, 'i').test(label)) {
        return label;
      }
      return `${short} · ${label}`;
    }

    function buildPreferencePayload() {
      if (!isMulti) return null;
      if (state.prefStatus === 'preferred' && state.prefCandidateIds.length > 0) {
        return {
          status: 'preferred',
          mode: state.selectionMode,
          candidateIds: state.prefCandidateIds.slice()
        };
      }
      if (state.prefStatus === 'deferred') return { status: 'deferred' };
      if (state.prefStatus === 'none_fit') return { status: 'none_fit' };
      return { status: 'unanswered' };
    }

    function prefSummaryText() {
      const p = buildPreferencePayload();
      if (!p || p.status === 'unanswered') return '未选';
      if (p.status === 'deferred') return '暂不选';
      if (p.status === 'none_fit') return '都不合适';
      return p.candidateIds.map(formatCandidateDisplay).join(' + ');
    }

    function hasMissingAttachments() {
      return state.annotations.some(a => (a.attachments || []).some(att => att.missing));
    }

    function totalAttachmentCount() {
      return state.annotations.reduce((sum, a) => sum + (a.attachments || []).filter(att => !att.missing && att.dataBase64).length, 0);
    }

    function serializeAnnotationForPayload(ann) {
      return {
        id: ann.id,
        createdAt: ann.createdAt,
        pagePath: ann.pagePath,
        candidateId: isMulti ? (ann.candidateId || state.activeCandidateId) : null,
        viewport: {
          w: ann.viewport && Number.isFinite(ann.viewport.w) ? ann.viewport.w : window.innerWidth,
          h: ann.viewport && Number.isFinite(ann.viewport.h) ? ann.viewport.h : window.innerHeight
        },
        target: ann.target,
        comment: ann.comment,
        attachments: (ann.attachments || [])
          .filter(att => !att.missing && att.dataBase64)
          .map(att => ({
            clientId: att.clientId,
            filename: att.filename,
            mime: att.mime,
            dataBase64: att.dataBase64
          }))
      };
    }

    function buildRawPayload() {
      return {
        schemaVersion: 1,
        idempotencyKey: state.idempotencyKey,
        source: state.source,
        title: state.title,
        revision: state.revision,
        candidates: isMulti ? candidates.map(c => ({ id: c.id, label: c.label })) : null,
        preference: isMulti ? buildPreferencePayload() : null,
        annotations: state.annotations.map(serializeAnnotationForPayload),
        summaryNote: state.summaryNote && state.summaryNote.trim() ? state.summaryNote.trim() : null,
        verdictSemantics: 'feedback-only'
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

    /* ----- SessionStorage Draft Persistence (Best-Effort) ----- */

    function saveDraftToSession() {
      try {
        if (typeof sessionStorage === 'undefined') return;
        if (state.annotations.length === 0 && !state.summaryNote.trim() && state.prefStatus === 'unanswered') {
          sessionStorage.removeItem(draftStorageKey);
          return;
        }
        const draft = {
          revision: state.revision,
          idempotencyKey: state.idempotencyKey,
          batchExportedOrLocked: Boolean(state.batchExportedOrLocked),
          prefStatus: state.prefStatus,
          prefCandidateIds: state.prefCandidateIds,
          summaryNote: state.summaryNote,
          annotations: state.annotations.map(a => ({
            id: a.id,
            createdAt: a.createdAt,
            pagePath: a.pagePath,
            candidateId: a.candidateId,
            viewport: a.viewport,
            target: a.target,
            comment: a.comment,
            // Never store base64 binary in sessionStorage; keep metadata to warn user on hard refresh
            attachments: (a.attachments || []).map(att => ({
              clientId: att.clientId,
              filename: att.filename,
              mime: att.mime,
              bytes: att.bytes || 0,
              missing: true
            }))
          }))
        };
        sessionStorage.setItem(draftStorageKey, JSON.stringify(draft));
      } catch {
        // Ignore SecurityError / QuotaExceededError on file:// or strict sandboxes
      }
    }

    function restoreDraftFromSession() {
      try {
        if (typeof sessionStorage === 'undefined') return;
        const raw = sessionStorage.getItem(draftStorageKey);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return;
        if ((parsed.revision ?? null) !== (state.revision ?? null)) return;
        const validCandIds = isMulti && candidates ? new Set(candidates.map(c => c.id)) : null;
        if (typeof parsed.idempotencyKey === 'string' && parsed.idempotencyKey) {
          state.idempotencyKey = parsed.idempotencyKey;
        }
        state.batchExportedOrLocked = Boolean(parsed.batchExportedOrLocked);
        if (typeof parsed.summaryNote === 'string') state.summaryNote = parsed.summaryNote;
        if (validCandIds) {
          const allowedStatuses = new Set(['unanswered', 'preferred', 'deferred', 'none_fit']);
          const nextStatus = allowedStatuses.has(parsed.prefStatus) ? parsed.prefStatus : 'unanswered';
          const filteredPrefIds = Array.isArray(parsed.prefCandidateIds)
            ? Array.from(new Set(parsed.prefCandidateIds.filter(id => typeof id === 'string' && validCandIds.has(id))))
            : [];
          if (nextStatus === 'preferred') {
            const normalizedIds = state.selectionMode === 'single' ? filteredPrefIds.slice(0, 1) : filteredPrefIds;
            if (normalizedIds.length > 0) {
              state.prefStatus = 'preferred';
              state.prefCandidateIds = normalizedIds;
            } else {
              state.prefStatus = 'unanswered';
              state.prefCandidateIds = [];
            }
          } else {
            state.prefStatus = nextStatus;
            state.prefCandidateIds = [];
          }
        } else {
          state.prefStatus = 'unanswered';
          state.prefCandidateIds = [];
        }
        if (Array.isArray(parsed.annotations)) {
          state.annotations = parsed.annotations
            .filter(a => {
              if (!a || typeof a !== 'object') return false;
              if (validCandIds) return typeof a.candidateId === 'string' && validCandIds.has(a.candidateId);
              return true;
            })
            .map(a => ({
              ...a,
              candidateId: validCandIds ? a.candidateId : null,
              attachments: Array.isArray(a.attachments)
                ? a.attachments.map(att => ({ ...att, missing: true }))
                : []
            }));
        }
        if (hasMissingAttachments()) {
          showToast('已恢复文字草稿；刷新前的图片附件未保留，请重新粘贴或移除');
        }
      } catch {
        // Ignore storage errors
      }
    }

    function clearDraftStorage() {
      try {
        if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(draftStorageKey);
      } catch {
        // Ignore
      }
    }

    /* ----- Active Transport Selection ----- */

    const extTransport = createExtensionBridgeTransport();
    const directTransport = createDirectReceiverHttpTransport(() => state.inlinePairing);
    const pullTransport = createAgentBrowserPullTransport(payload => {
      state.lockedForPull = true;
      state.lockedPayload = payload;
      state.batchExportedOrLocked = true;
      saveDraftToSession();
    });
    const offlineTransport = createOfflineExportTransport();

    function getActiveTransport() {
      if (state.source === 'chrome-extension') return extTransport;
      if (state.source === 'agent-browser') return pullTransport;
      if (state.inlinePairing) return directTransport;
      return offlineTransport;
    }

    /* ----- Offline Markdown & JSON Export ----- */

    function buildOfflineMarkdown() {
      const payload = state.lockedForPull && state.lockedPayload ? state.lockedPayload : buildRawPayload();
      const lines = [];
      lines.push(`# Web Feedback 反馈导出${payload.title ? `：${escapeMarkdownCaption(payload.title)}` : ''}`);
      lines.push('');
      lines.push('> 说明：本导出仅用于反馈收集（`feedback-only`），不代表接受或定稿。');
      lines.push('');
      lines.push(`- 来源：${escapeMarkdownCaption(payload.source)}`);
      if (payload.revision) lines.push(`- 版本：${escapeMarkdownCaption(payload.revision)}`);
      if (payload.candidates) {
        lines.push(`- 候选列表：${payload.candidates.map(c => escapeMarkdownCaption(formatCandidateDisplay(c))).join(' / ')}`);
        lines.push(`- 候选偏好：${escapeMarkdownCaption(prefSummaryText())}`);
      }
      lines.push(`- 批注总数：${payload.annotations.length}`);
      lines.push('');

      if (payload.summaryNote) {
        lines.push('## 总备注');
        lines.push('');
        lines.push(escapeMarkdownQuote(payload.summaryNote));
        lines.push('');
      }

      if (payload.annotations.length === 0) {
        lines.push('> 暂无批注条目。');
        return lines.join('\n');
      }

      payload.annotations.forEach((ann, idx) => {
        const candPrefix = ann.candidateId ? `\\[${escapeMarkdownCaption(formatCandidateShort(ann.candidateId))}\\] ` : '';
        lines.push(`## ${idx + 1}. ${candPrefix}${kindLabel(ann.target.kind)} — ${escapeMarkdownCaption(describeTargetShort(ann.target))}`);
        lines.push(`- 页面路径：${escapeMarkdownCaption(ann.pagePath)}`);
        if (ann.target.kind === 'element') {
          if (ann.target.precision === 'region-fallback') lines.push('- 定位精度：`region-fallback`（跨源内嵌框/画布/封闭组件降级）');
          if (ann.target.role) lines.push(`- 语义角色：${escapeMarkdownCaption(ann.target.role)}`);
          if (ann.target.text) lines.push(`- 目标文本：${escapeMarkdownCaption(ann.target.text)}`);
          if (ann.target.containerLabel) lines.push(`- 所在容器：${escapeMarkdownCaption(ann.target.containerLabel)}`);
          if (ann.target.sourceRef) lines.push(`- 源码引用：${escapeMarkdownCaption(ann.target.sourceRef)}`);
          if (ann.target.stableId) lines.push(`- 稳定标识：${escapeMarkdownCaption(ann.target.stableId)}`);
          if (ann.target.selectorHint) lines.push(`- 选择器线索：${escapeMarkdownCaption(ann.target.selectorHint)}`);
          lines.push(`- 坐标：x=${ann.target.rect.x}, y=${ann.target.rect.y}, ${ann.target.rect.w}×${ann.target.rect.h}px`);
        } else if (ann.target.kind === 'text') {
          lines.push('- 划词原文：');
          lines.push(escapeMarkdownQuote(ann.target.quote));
          if (ann.target.prefix || ann.target.suffix) {
            lines.push(`- 上下文：${escapeMarkdownCaption(ann.target.prefix || '')} \\[…选文…\\] ${escapeMarkdownCaption(ann.target.suffix || '')}`);
          }
          if (ann.target.sourceRef) lines.push(`- 源码引用：${escapeMarkdownCaption(ann.target.sourceRef)}`);
        } else if (ann.target.kind === 'area') {
          lines.push(`- 框选区域：x=${ann.target.rect.x}, y=${ann.target.rect.y}, ${ann.target.rect.w}×${ann.target.rect.h}px（滚动 ${ann.target.scroll.x}, ${ann.target.scroll.y}）`);
        }
        lines.push('- 反馈内容：');
        lines.push(escapeMarkdownQuote(ann.comment));
        if (ann.attachments && ann.attachments.length > 0) {
          for (const rawAtt of ann.attachments) {
            const att = { filename: escapeMarkdownFilename(rawAtt.filename) };
            lines.push(`- 附件：[image: ${att.filename} (未随纯文本复制，请通过导出 JSON 或本地接收器提交)]`);
          }
        }
        lines.push('');
      });

      return lines.join('\n');
    }

    async function copyOfflineMarkdown() {
      const md = buildOfflineMarkdown();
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
        state.showMdPreview = true;
        state.deliveryBanner = { kind: 'ok', text: '已复制离线 Markdown（图片已按文件名占位，不含 base64）。' };
        renderAll();
        showToast('已复制 Markdown');
      } catch {
        state.showMdPreview = true;
        state.deliveryBanner = { kind: 'warn', text: '剪贴板权限受限，已在下方展开 Markdown 纯文本预览供手动复制。' };
        renderAll();
      }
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
      saveDraftToSession();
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

    /* ----- Compare-Host Iframe Coordination ----- */

    const frameSourceMap = typeof WeakMap === 'function' ? new WeakMap() : null;

    function getCandidateFrames() {
      return Array.from(document.querySelectorAll('iframe.wf-candidate-frame'));
    }

    function refreshFrameSourceMap() {
      if (!isCompareHost || !candidates || !frameSourceMap) return;
      const validIds = new Set(candidates.map(c => c.id));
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
        const matched = getCandidateFrames().find(f => f.contentWindow === sourceWin);
        cid = matched ? matched.getAttribute('data-candidate-id') : null;
      }
      if (!cid || !candidates.some(c => c.id === cid)) return null;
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
      const frame = getCandidateFrames().find(f => f.getAttribute('data-candidate-id') === candId);
      if (!frame || !frame.contentWindow) return;
      try {
        frame.contentWindow.postMessage(Object.assign({
          channel: COMPARE_CHANNEL,
          nonce,
          type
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
            type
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
              attachmentsCount: (ann.attachments || []).filter(a => !a.missing).length,
              attachments: ann.attachments || []
            });
          }
        });
        postToFrame(cand.id, 'wf:sync-annotations', {
          annotations: mapped,
          batchStats: getExistingBatchImageStats(null)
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

    function switchCandidate(candId) {
      if (!isMulti || !candidates.some(c => c.id === candId) || state.activeCandidateId === candId) return;
      postToFrame(state.activeCandidateId, 'wf:close-popovers');
      state.activeCandidateId = candId;
      applyCandidateFrameVisibility();
      postToFrame(candId, 'wf:set-tool', { tool: state.tool === 'page' ? 'browse' : state.tool });
      syncAnnotationsToFrames();
      renderAll();
    }

    function cycleCandidate(delta) {
      if (!isMulti || !candidates) return;
      const idx = candidates.findIndex(c => c.id === state.activeCandidateId);
      const next = (idx + delta + candidates.length) % candidates.length;
      switchCandidate(candidates[next].id);
    }

    /* ----- Capture Engine (Only active directly in standalone mode) ----- */

    let capture = null;

    const composerCtrl = createComposerController({
      shadow,
      onShowHover: el => { if (capture) capture.showHoverForElement(el); },
      onHideHover: () => { if (capture) capture.hideHoverBox(); },
      getExistingBatchImageStats,
      onToast: showToast,
      onSave: data => {
        markDraftMutated();
        const found = data.editId ? state.annotations.find(a => a.id === data.editId) : null;
        if (found) {
          found.target = data.target;
          found.comment = data.comment;
          found.attachments = data.attachments;
          if (data.targetEl && capture) capture.registerLiveElement(found.id, data.targetEl);
          showToast('已更新批注');
        } else {
          const id = `ann-${generateUuid().slice(0, 8)}`;
          if (data.targetEl && capture) capture.registerLiveElement(id, data.targetEl);
          state.annotations.push({
            id,
            createdAt: new Date().toISOString(),
            pagePath: sanitizePagePath(window.location),
            candidateId: isMulti ? (data.candidateId || state.activeCandidateId) : null,
            viewport: { w: window.innerWidth, h: window.innerHeight },
            target: data.target,
            comment: data.comment,
            attachments: data.attachments
          });
          showToast(data.editId ? '原批注已提交，已作为新批注保存' : '已保存批注');
        }
        saveDraftToSession();
        if (isCompareHost) syncAnnotationsToFrames();
        renderAll();
      },
      onDelete: delId => {
        deleteAnnotation(delId);
      }
    });

    if (!isCompareHost) {
      capture = createCaptureEngine({
        host,
        shadow,
        getTool: () => state.tool,
        setTool: t => setTool(t),
        getAnnotationsForPins: () => state.annotations.map((ann, idx) => ({ ann, index: idx + 1 })),
        onOpenNewComposer: opts => {
          state.listOpen = false;
          state.summaryOpen = false;
          composerCtrl.open(opts);
          renderAll();
        },
        onEditAnnotation: (ann, anchorPoint) => {
          const el = capture ? capture.resolveAnchorElement(ann) : null;
          state.listOpen = false;
          state.summaryOpen = false;
          composerCtrl.open({
            editId: ann.id,
            candidateId: ann.candidateId,
            target: ann.target,
            targetEl: el,
            elStack: el ? [el] : [],
            anchorPoint,
            comment: ann.comment,
            attachments: ann.attachments || []
          });
          renderAll();
        },
        onToast: showToast
      });
    }

    shadow.appendChild(bannerEl);
    shadow.appendChild(dragShieldEl);
    shadow.appendChild(dockRoot);
    shadow.appendChild(listRoot);
    shadow.appendChild(modalRoot);
    shadow.appendChild(toastEl);

    /* ----- Actions ----- */

    function setTool(nextTool) {
      if (nextTool === 'page') {
        state.tool = 'browse';
        state.listOpen = false;
        state.summaryOpen = false;
        if (capture) capture.syncMaskVisibility();
        if (isCompareHost) postToAllFrames('wf:set-tool', { tool: 'browse' });
        composerCtrl.open({
          candidateId: isMulti ? state.activeCandidateId : null,
          target: { kind: 'page', precision: 'page' },
          targetEl: null,
          elStack: [],
          anchorPoint: { x: window.innerWidth / 2, y: Math.min(220, window.innerHeight * 0.3) }
        });
        renderAll();
        return;
      }

      const resolved = (state.tool === nextTool && nextTool !== 'browse') ? 'browse' : nextTool;
      state.tool = resolved;
      if (resolved !== 'browse') {
        state.listOpen = false;
        state.summaryOpen = false;
        composerCtrl.close();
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

    function deleteAnnotation(id) {
      if (state.submitting) return;
      const beforeLen = state.annotations.length;
      state.annotations = state.annotations.filter(a => a.id !== id);
      if (state.annotations.length === beforeLen) return;
      markDraftMutated();
      saveDraftToSession();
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
      saveDraftToSession();
      if (isCompareHost) {
        postToAllFrames('wf:close-popovers');
        syncAnnotationsToFrames();
      }
      renderAll();
      showToast('已清空全部批注');
    }

    function jumpOrEditAnnotation(ann, openEdit) {
      if (openEdit && state.submitting) return;
      state.listOpen = false;
      state.summaryOpen = false;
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
              attachments: ann.attachments || []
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

      const el = capture ? capture.resolveAnchorElement(ann) : null;
      if (el) {
        try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
        if (capture) {
          capture.showHoverForElement(el);
          if (!openEdit) setTimeout(() => { if (!composerCtrl.getComposer()) capture.hideHoverBox(); }, 1400);
        }
      } else if (ann.target && ann.target.kind === 'area' && ann.target.scroll) {
        window.scrollTo({ top: Math.max(0, ann.target.scroll.y), left: Math.max(0, ann.target.scroll.x), behavior: 'smooth' });
      }
      if (openEdit) {
        const anchorPt = el
          ? (() => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.bottom + 8 }; })()
          : { x: window.innerWidth / 2, y: 180 };
        composerCtrl.open({
          editId: ann.id,
          candidateId: ann.candidateId,
          target: ann.target,
          targetEl: el,
          elStack: el ? [el] : [],
          anchorPoint: anchorPt,
          comment: ann.comment,
          attachments: ann.attachments || []
        });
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
          const next = cur.includes(candId) ? cur.filter(x => x !== candId) : [...cur, candId];
          if (next.length === 0) {
            state.prefStatus = 'unanswered';
            state.prefCandidateIds = [];
          } else {
            state.prefStatus = 'preferred';
            state.prefCandidateIds = next;
          }
        }
      }
      saveDraftToSession();
      renderAll();
    }

    async function refreshReceiverHealth() {
      const transport = getActiveTransport();
      const res = await transport.checkHealth();
      state.receiver = {
        checked: true,
        paired: state.source === 'chrome-extension' ? Boolean(res.paired) : Boolean(state.inlinePairing),
        connected: Boolean(res.connected),
        expiresAt: res.expiresAt || null,
        batchCount: typeof res.batchCount === 'number' ? res.batchCount : null,
        outLabel: res.outLabel || null,
        error: res.error || null
      };
      renderModal();
    }

    async function connectInlinePairCode() {
      state.pairError = null;
      const parsed = parsePairCode(state.pairInputValue);
      if (!parsed.ok) {
        state.pairError = parsed.error;
        renderModal();
        return;
      }
      state.inlinePairing = parsed;
      const res = await directTransport.checkHealth();
      if (!res.connected) {
        state.inlinePairing = null;
        state.pairError = res.error || '无法连接本地接收器，请检查配对码或接收器状态';
        state.receiver = {
          checked: true, paired: false, connected: false, expiresAt: null, batchCount: null, outLabel: null, error: state.pairError
        };
        renderModal();
        return;
      }
      state.pairInputValue = '';
      state.pairPanelOpen = false;
      state.receiver = {
        checked: true,
        paired: true,
        connected: true,
        expiresAt: res.expiresAt || null,
        batchCount: typeof res.batchCount === 'number' ? res.batchCount : null,
        outLabel: res.outLabel || null,
        error: null
      };
      state.deliveryBanner = { kind: 'ok', text: '已连接本地接收器' };
      renderModal();
    }

    function disconnectInlinePairCode() {
      state.inlinePairing = null;
      state.pairError = null;
      state.pairPanelOpen = false;
      state.receiver = { checked: true, paired: false, connected: false, expiresAt: null, batchCount: null, outLabel: null, error: null };
      renderModal();
    }

    async function submitBatch() {
      if (state.submitting) return;
      const payload = buildRawPayload();
      const validationErr = validateBatchBeforeDelivery(payload);
      if (validationErr) {
        state.deliveryBanner = { kind: 'error', text: validationErr };
        renderModal();
        return;
      }
      const transport = getActiveTransport();

      // Freeze exact submission snapshot before sending so concurrent/subsequent edits are never wiped on res.ok.
      const submittedFingerprints = new Map();
      for (const ann of state.annotations) {
        submittedFingerprints.set(ann.id, annotationFingerprint(ann));
      }
      const submittedSummaryNote = state.summaryNote;
      const submittedPrefStatus = state.prefStatus;
      const submittedPrefIds = state.prefCandidateIds.slice();
      const submittedCount = payload.annotations.length;

      state.submitting = true;
      state.batchExportedOrLocked = true;
      state.deliveryBanner = null;
      renderAll();

      const res = await transport.submit(payload);
      state.submitting = false;

      if (res.ok) {
        if (transport.kind === 'agent-browser-pull') {
          state.deliveryBanner = {
            kind: 'ok',
            text: `本轮已锁定（共 ${submittedCount} 条批注，${totalAttachmentCount()} 张图片）。请回到对话告知 Agent 拉取保存。`
          };
          renderAll();
          showToast('本轮反馈已锁定待拉取');
          return;
        }
        // Real receiver delivery succeeded: clear ONLY exact-matching submitted content and rotate idempotencyKey.
        state.annotations = state.annotations.filter(ann => {
          const snap = submittedFingerprints.get(ann.id);
          if (!snap) return true;
          return annotationFingerprint(ann) !== snap;
        });
        if (state.summaryNote === submittedSummaryNote) {
          state.summaryNote = '';
        }
        if (
          state.prefStatus === submittedPrefStatus &&
          state.prefCandidateIds.length === submittedPrefIds.length &&
          state.prefCandidateIds.every((id, i) => id === submittedPrefIds[i])
        ) {
          state.prefStatus = 'unanswered';
          state.prefCandidateIds = [];
        }
        state.lockedForPull = false;
        state.lockedPayload = null;
        state.batchExportedOrLocked = false;
        state.idempotencyKey = generateUuid();
        if (state.annotations.length === 0 && !state.summaryNote.trim() && state.prefStatus === 'unanswered') {
          clearDraftStorage();
        } else {
          saveDraftToSession();
        }
        if (isCompareHost) syncAnnotationsToFrames();
        state.deliveryBanner = {
          kind: 'ok',
          text: `已发送反馈（${res.batchId}${res.deduplicated ? ' · 去重' : ''}），可继续记录下一批。`
        };
        renderAll();
        refreshReceiverHealth();
        showToast(`反馈已送达 ${res.batchId}`);
      } else {
        // Keep ALL drafts & attachments intact; keep idempotencyKey for safe retry (rotate on explicit conflict)
        if (res.code === 'conflict') {
          state.idempotencyKey = generateUuid();
          state.batchExportedOrLocked = false;
          saveDraftToSession();
        }
        state.deliveryBanner = {
          kind: 'error',
          text: `${res.message}（全部批注与图片草稿均已保留，可重试、重新配对或改用复制 Markdown / 下载 JSON）`
        };
        if (res.code === 'offline' || res.code === 'expired' || res.code === 'unauthorized') {
          state.receiver.connected = false;
          state.receiver.error = res.message;
        }
        renderAll();
      }
    }

    function openSummaryModal() {
      clearToast();
      state.tool = 'browse';
      state.listOpen = false;
      composerCtrl.close();
      if (capture) capture.syncMaskVisibility();
      if (isCompareHost) postToAllFrames('wf:close-popovers');
      state.summaryOpen = true;
      renderAll();
      if (state.source === 'chrome-extension' || state.inlinePairing) {
        refreshReceiverHealth();
      }
    }

    /* ----- Rendering: Mode Banner, Dock, Quick List, Summary Modal ----- */

    function renderModeBanner() {
      bannerEl.textContent = '';
      if (state.tool === 'browse' || !state.visible) {
        bannerEl.hidden = true;
        if (!useConstructableStyles) bannerEl.style.display = 'none';
        return;
      }
      const tips = {
        element: '单元素点选：点击页面任意元素（已拦截页面点击）',
        text: '划词批注：直接拖动选中正文',
        area: '框选区域：按住拖拽框选任意区域'
      };
      bannerEl.hidden = false;
      if (!useConstructableStyles) bannerEl.style.display = 'inline-flex';
      bannerEl.appendChild(h('span', null, tips[state.tool] || ''));
      bannerEl.appendChild(h('button', {
        type: 'button',
        className: 'wf-mode-exit',
        onClick: () => setTool('browse')
      }, '退出 (Esc)'));
    }

    function attachDockDrag(handle, dockEl) {
      handle.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        e.preventDefault();
        if (activeDockDragCleanup) activeDockDragCleanup();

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
          if (typeof handle.setPointerCapture === 'function' && Number.isFinite(pointerId)) {
            handle.setPointerCapture(pointerId);
          }
        } catch {
          // Fallback to dragShieldEl + window listeners when pointer capture is unavailable
        }

        const onMove = ev => {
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
          dockEl.classList.add('is-dragged');
          dockEl.style.transform = 'none';
          dockEl.style.left = `${Math.round(left)}px`;
          dockEl.style.top = `${Math.round(top)}px`;
          dockEl.style.bottom = 'auto';
        };
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          dragShieldEl.hidden = true;
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', cleanup);
          window.removeEventListener('pointercancel', cleanup);
          window.removeEventListener('blur', cleanup);
          try {
            if (typeof handle.releasePointerCapture === 'function' && Number.isFinite(pointerId)) {
              if (typeof handle.hasPointerCapture !== 'function' || handle.hasPointerCapture(pointerId)) {
                handle.releasePointerCapture(pointerId);
              }
            }
          } catch {
            // Ignore if capture was already released or handle was detached
          }
          if (activeDockDragCleanup === cleanup) {
            activeDockDragCleanup = null;
          }
        };
        activeDockDragCleanup = cleanup;
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', cleanup);
        window.addEventListener('pointercancel', cleanup);
        window.addEventListener('blur', cleanup);
      });
    }

    function renderDock() {
      if (activeDockDragCleanup) activeDockDragCleanup();
      dockRoot.textContent = '';
      if (!state.visible) return;

      const dock = h('div', {
        className: `wf-dock${state.dockPos ? ' is-dragged' : ''}`,
        role: 'toolbar',
        'aria-label': 'Web Feedback 底部浮动工具岛',
        dataset: { wfDock: '1' },
        style: state.dockPos
          ? { left: `${Math.round(state.dockPos.left)}px`, top: `${Math.round(state.dockPos.top)}px`, bottom: 'auto', transform: 'none' }
          : {}
      });

      const grip = h('button', {
        type: 'button',
        className: 'wf-grip',
        title: '拖动移位（双击居中复位）',
        'aria-label': '拖动底部工具岛位置，双击复位',
        onDblclick: () => {
          state.dockPos = null;
          renderDock();
        }
      }, svgIcon('grip', 14));
      attachDockDrag(grip, dock);
      dock.appendChild(grip);

      // Multi-candidate switcher (COMPLETELY ABSENT in single-page mode)
      if (isMulti && candidates) {
        dock.appendChild(h('div', {
          className: 'wf-seg',
          role: 'group',
          'aria-label': '候选方案切换',
          dataset: { wfCandSwitch: '1' }
        }, candidates.map(c => h('button', {
          type: 'button',
          className: 'wf-cand-btn',
          title: `${formatCandidateDisplay(c)}（可用 ←/→ 切换）`,
          'aria-pressed': String(state.activeCandidateId === c.id),
          onClick: () => switchCandidate(c.id)
        }, formatCandidateShort(c)))));
        dock.appendChild(h('span', { className: 'wf-div' }));
      }

      // 4 annotation tools + browse
      const tools = [
        { id: 'browse', label: '浏览', icon: 'pointer' },
        { id: 'element', label: '点选', icon: 'target' },
        { id: 'text', label: '划词', icon: 'text' },
        { id: 'area', label: '框选', icon: 'area' },
        { id: 'page', label: '整页', icon: 'page' }
      ];
      for (const t of tools) {
        dock.appendChild(h('button', {
          type: 'button',
          className: 'wf-tool-btn',
          dataset: { wfTool: t.id },
          'aria-pressed': String(state.tool === t.id),
          title: t.label,
          onClick: () => setTool(t.id)
        }, [svgIcon(t.icon, 14), h('span', { className: 'wf-lbl' }, t.label)]));
      }

      dock.appendChild(h('span', { className: 'wf-div' }));

      // Quick list button
      dock.appendChild(h('button', {
        type: 'button',
        className: 'wf-tool-btn',
        dataset: { wfListToggle: '1' },
        'aria-pressed': String(state.listOpen),
        title: `批注轻清单（共 ${state.annotations.length} 条）`,
        onClick: () => {
          state.listOpen = !state.listOpen;
          if (state.listOpen) {
            clearToast();
            state.summaryOpen = false;
          }
          renderAll();
        }
      }, [svgIcon('list', 14), h('span', { className: 'tabular' }, String(state.annotations.length))]));

      // Primary CTA: opens Morph 3 Centered Summary Modal
      dock.appendChild(h('button', {
        type: 'button',
        className: 'wf-cta',
        dataset: { wfSummaryBtn: '1' },
        onClick: openSummaryModal
      }, [
        svgIcon(state.source === 'agent-browser' ? 'check' : 'send', 13),
        h('span', null, [
          '完成',
          h('span', { className: 'wf-cta-extra' }, '/发送')
        ])
      ]));

      dockRoot.appendChild(dock);
    }

    function buildNotesListNode() {
      const wrap = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } });
      if (state.annotations.length === 0) {
        wrap.appendChild(h('div', { className: 'wf-empty' }, '暂无批注'));
        return wrap;
      }
      state.annotations.forEach((ann, idx) => {
        const isOther = isMulti && ann.candidateId && ann.candidateId !== state.activeCandidateId;
        const card = h('article', { className: `wf-note-item${isOther ? ' is-other-cand' : ''}` }, [
          h('div', { className: 'wf-note-top' }, [
            h('div', { className: 'wf-note-meta' }, [
              h('span', { className: 'wf-note-num tabular' }, String(idx + 1)),
              isMulti && ann.candidateId ? h('span', { className: 'wf-cand-tag' }, formatCandidateShort(ann.candidateId)) : null,
              h('span', { className: 'wf-kind-pill' }, kindLabel(ann.target.kind)),
              ann.target.precision === 'region-fallback' ? h('span', { className: 'wf-fallback-pill' }, '区域降级') : null
            ]),
            h('div', { className: 'wf-note-actions' }, [
              ann.target.kind !== 'page' ? h('button', {
                type: 'button',
                className: 'wf-icon-btn',
                title: '定位到目标',
                'aria-label': '定位到目标',
                onClick: () => jumpOrEditAnnotation(ann, false)
              }, svgIcon('pin', 13)) : null,
              h('button', {
                type: 'button',
                className: 'wf-icon-btn',
                title: '编辑批注',
                'aria-label': '编辑批注',
                disabled: state.submitting,
                onClick: () => jumpOrEditAnnotation(ann, true)
              }, svgIcon('edit', 13)),
              h('button', {
                type: 'button',
                className: 'wf-icon-btn is-danger',
                title: '删除批注',
                'aria-label': '删除批注',
                disabled: state.submitting,
                onClick: () => deleteAnnotation(ann.id)
              }, svgIcon('trash', 13))
            ])
          ]),
          h('div', { className: 'wf-note-target-line', title: `${ann.pagePath} · ${describeTargetShort(ann.target)}` },
            `${describeTargetShort(ann.target)} · ${ann.pagePath}`),
          ann.target.kind === 'text' && ann.target.quote
            ? h('div', { className: 'wf-quote-box', style: { marginBottom: '0' } }, `「${ann.target.quote}」`)
            : null,
          h('p', { className: 'wf-note-body' }, ann.comment),
          ann.attachments && ann.attachments.length > 0
            ? h('div', { className: 'wf-thumbs', style: { marginTop: '2px' } }, ann.attachments.map(att =>
                h('div', { className: `wf-thumb-item${att.missing ? ' is-missing' : ''}`, style: { width: '84px' } }, [
                  createAttachmentThumbNode(att, 42),
                  h('div', { className: 'wf-thumb-name', title: att.filename }, att.filename)
                ])
              ))
            : null
        ]);
        wrap.appendChild(card);
      });
      return wrap;
    }

    function renderQuickList() {
      listRoot.textContent = '';
      if (!state.visible || !state.listOpen) return;

      const pop = h('section', {
        className: 'wf-card wf-list-popover',
        role: 'dialog',
        'aria-label': '批注轻清单'
      }, [
        h('div', { className: 'wf-pop-head' }, [
          h('h3', { className: 'wf-pop-title' }, `批注（${state.annotations.length}）`),
          h('div', { className: 'wf-row-gap' }, [
            state.annotations.length > 0 ? h('button', {
              type: 'button', className: 'wf-mini-btn', disabled: state.submitting, onClick: clearAllAnnotations
            }, '清空') : null,
            state.dockPos ? h('button', {
              type: 'button', className: 'wf-mini-btn', onClick: () => { state.dockPos = null; renderDock(); }
            }, '胶囊居中') : null,
            h('button', {
              type: 'button', className: 'wf-icon-btn', 'aria-label': '关闭轻清单',
              onClick: () => { state.listOpen = false; renderQuickList(); renderDock(); }
            }, svgIcon('close', 14))
          ])
        ]),
        h('div', { className: 'wf-pop-body' }, buildNotesListNode())
      ]);
      listRoot.appendChild(pop);
    }

    function buildModalFooterNode() {
      const foot = h('div', { className: 'wf-modal-foot' });
      const attCount = totalAttachmentCount();
      const missing = hasMissingAttachments();
      const transport = getActiveTransport();
      const isDirectConnected = state.source !== 'chrome-extension' && state.source !== 'agent-browser' && Boolean(state.inlinePairing && state.receiver.connected);
      const isExtConnected = state.source === 'chrome-extension' && state.receiver.connected;
      const isConnected = isDirectConnected || isExtConnected;

      if (missing) {
        foot.appendChild(h('div', { className: 'wf-banner is-warn', role: 'alert' },
          '检测到刷新前遗留的图片占位，请编辑对应批注重新粘贴或移除缺失图片后再发送。'));
      }

      // 1. Compact Transport Status Row (only when connected, agent-browser, or error)
      if (state.source === 'chrome-extension') {
        if (state.receiver.connected) {
          foot.appendChild(h('div', { className: 'wf-status-row is-local' }, [
            h('span', { style: { fontWeight: '600' } },
              `已连接本地接收器${state.receiver.outLabel ? ` · ${state.receiver.outLabel}` : ''}`),
            h('span', { className: 'mono tabular', dataset: { wfTtlClock: '1' } },
              `剩余 ${formatRemaining(state.receiver.expiresAt)}`)
          ]));
        } else {
          foot.appendChild(h('div', { className: 'wf-status-row is-offline' }, [
            h('span', { style: { fontWeight: '600' } },
              state.receiver.error || '未连接本地接收器（请点击扩展图标粘贴配对码）'),
            h('button', {
              type: 'button', className: 'wf-mini-btn', onClick: refreshReceiverHealth
            }, [svgIcon('refresh', 11), '重新检查'])
          ]));
        }
      } else if (state.source === 'agent-browser') {
        foot.appendChild(h('div', { className: 'wf-status-row is-info' }, [
          h('span', { style: { fontWeight: '600' } },
            state.lockedForPull ? '已锁定 · 请回到对话告知 Agent 拉取' : '受控浏览器模式'),
          h('span', { className: 'tabular' }, attCount > 0 ? `${state.annotations.length} 条批注 · ${attCount} 张图` : `${state.annotations.length} 条批注`)
        ]));
      } else if (isDirectConnected) {
        const rightControls = [
          h('span', { className: 'mono tabular', dataset: { wfTtlClock: '1' } },
            `剩余 ${formatRemaining(state.receiver.expiresAt)}`)
        ];
        if (!state.inlinePairing.autoPaired) {
          rightControls.push(
            h('button', {
              type: 'button', className: 'wf-mini-btn', onClick: refreshReceiverHealth
            }, [svgIcon('refresh', 11), '刷新']),
            h('button', {
              type: 'button', className: 'wf-mini-btn', onClick: disconnectInlinePairCode
            }, '断开')
          );
        }
        foot.appendChild(h('div', { className: 'wf-status-row is-local' }, [
          h('span', { style: { fontWeight: '600' } }, '已连接本地接收器'),
          h('div', { className: 'wf-row-gap' }, rightControls)
        ]));
      } else {
        if (state.receiver.error) {
          foot.appendChild(h('div', { className: 'wf-status-row is-offline' }, [
            h('span', { style: { fontWeight: '600' } }, state.receiver.error)
          ]));
        }
        if (state.pairPanelOpen || state.pairError) {
          const pairInput = h('input', {
            type: 'text',
            className: 'wf-input mono',
            placeholder: '粘贴配对码（http://127.0.0.1:端口#令牌）...',
            autocomplete: 'off',
            spellcheck: false,
            value: state.pairInputValue,
            onInput: e => {
              state.pairInputValue = e.target.value;
              state.pairError = null;
            },
            onKeydown: e => {
              if (isImeEvent(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                connectInlinePairCode();
              }
            }
          });
          foot.appendChild(h('div', { className: 'wf-pair-row' }, [
            pairInput,
            h('button', {
              type: 'button',
              className: 'wf-btn wf-btn-primary',
              onClick: connectInlinePairCode
            }, [svgIcon('link', 12), '连接'])
          ]));
          if (state.pairError) {
            foot.appendChild(h('div', { className: 'wf-inline-error', role: 'alert' }, state.pairError));
          }
        }
      }

      // 2. Primary + Quiet Secondary Action Buttons
      const actionsRow = h('div', { className: 'wf-row-between' });
      const noteText = attCount > 0 && !isConnected && transport.kind === 'offline-export'
        ? '仅用于反馈收集，不代表接受或定稿 · 含图片建议下载 JSON'
        : '仅用于反馈收集，不代表接受或定稿';
      const leftMeta = h('span', { className: 'wf-subtle-note' }, noteText);

      const btnGroup = h('div', { className: 'wf-row-gap' });

      if (transport.kind === 'extension-bridge' || transport.kind === 'direct-receiver-http') {
        btnGroup.appendChild(h('button', {
          type: 'button',
          className: 'wf-btn wf-btn-accent',
          disabled: state.submitting || missing || !state.receiver.connected,
          dataset: { wfSubmitBtn: '1' },
          onClick: submitBatch
        }, [svgIcon('send', 13), state.submitting ? '发送中...' : '发送反馈']));
      } else if (transport.kind === 'agent-browser-pull') {
        btnGroup.appendChild(h('button', {
          type: 'button',
          className: 'wf-btn wf-btn-accent',
          disabled: missing,
          dataset: { wfLockPullBtn: '1' },
          onClick: () => {
            if (state.lockedForPull) {
              state.lockedForPull = false;
              state.lockedPayload = null;
              state.deliveryBanner = null;
              renderAll();
            } else {
              submitBatch();
            }
          }
        }, [svgIcon('lock', 13), state.lockedForPull ? '解锁编辑' : '锁定本轮']));
      }

      btnGroup.appendChild(h('button', {
        type: 'button',
        className: isConnected || transport.kind === 'agent-browser-pull' ? 'wf-btn' : 'wf-btn wf-btn-primary',
        dataset: { wfCopyMdBtn: '1' },
        onClick: copyOfflineMarkdown
      }, [svgIcon('copy', 13), '复制 Markdown']));

      btnGroup.appendChild(h('button', {
        type: 'button',
        className: 'wf-btn',
        dataset: { wfDownloadJsonBtn: '1' },
        disabled: missing,
        onClick: downloadJson
      }, [svgIcon('download', 13), '下载 JSON']));

      btnGroup.appendChild(h('button', {
        type: 'button',
        className: 'wf-btn',
        onClick: () => {
          state.showMdPreview = !state.showMdPreview;
          renderModal();
        }
      }, state.showMdPreview ? '收起预览' : '预览 Markdown'));

      if (state.source !== 'chrome-extension' && state.source !== 'agent-browser' && !isDirectConnected) {
        btnGroup.appendChild(h('button', {
          type: 'button',
          className: 'wf-btn',
          dataset: { wfPairToggle: '1' },
          'aria-expanded': String(Boolean(state.pairPanelOpen || state.pairError)),
          onClick: () => {
            state.pairPanelOpen = !(state.pairPanelOpen || Boolean(state.pairError));
            if (!state.pairPanelOpen) state.pairError = null;
            renderModal();
            if (state.pairPanelOpen) {
              const inp = modalRoot.querySelector('.wf-pair-row input');
              if (inp) inp.focus();
            }
          }
        }, [svgIcon('link', 12), '连接接收器']));
      }

      actionsRow.appendChild(leftMeta);
      actionsRow.appendChild(btnGroup);
      foot.appendChild(actionsRow);

      if (state.showMdPreview) {
        foot.appendChild(h('pre', { className: 'wf-md-preview' }, buildOfflineMarkdown()));
      }

      if (state.deliveryBanner) {
        foot.appendChild(h('div', {
          className: `wf-banner is-${state.deliveryBanner.kind}`,
          role: 'status'
        }, state.deliveryBanner.text));
      }

      return foot;
    }

    function renderModal() {
      modalRoot.textContent = '';
      if (!state.visible || !state.summaryOpen) return;

      const backdrop = h('div', {
        className: 'wf-modal-backdrop',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '反馈汇总',
        onClick: e => {
          if (e.target === backdrop) {
            state.summaryOpen = false;
            renderModal();
          }
        }
      });

      const bodySections = [];

      // Optional Preference section comes FIRST in multi-candidate mode (COMPLETELY ABSENT in single-page mode)
      if (isMulti && candidates) {
        bodySections.push(h('section', { dataset: { wfPrefSection: '1' } }, [
          h('h3', { className: 'wf-section-title' },
            state.selectionMode === 'multi' ? '候选偏好（可多选）' : '候选偏好'),
          h('div', { className: 'wf-pref-chips' }, [
            ...candidates.map(c => h('button', {
              type: 'button',
              className: 'wf-pref-chip',
              disabled: state.submitting,
              'aria-pressed': String(state.prefStatus === 'preferred' && state.prefCandidateIds.includes(c.id)),
              onClick: () => togglePreference('preferred', c.id)
            }, formatCandidateDisplay(c))),
            h('button', {
              type: 'button',
              className: 'wf-pref-chip is-neutral',
              disabled: state.submitting,
              'aria-pressed': String(state.prefStatus === 'deferred'),
              onClick: () => togglePreference('deferred')
            }, '暂不选'),
            h('button', {
              type: 'button',
              className: 'wf-pref-chip is-neutral',
              disabled: state.submitting,
              'aria-pressed': String(state.prefStatus === 'none_fit'),
              onClick: () => togglePreference('none_fit')
            }, '都不合适')
          ])
        ]));
      }

      bodySections.push(h('section', null, [
        h('h3', { className: 'wf-section-title' }, `批注（${state.annotations.length}）`),
        buildNotesListNode()
      ]));

      // Optional Summary Note
      bodySections.push(h('section', null, [
        h('h3', { className: 'wf-section-title' }, '总备注（可选）'),
        h('textarea', {
          className: 'wf-textarea',
          dataset: { wfSummaryNote: '1' },
          style: { minHeight: '60px' },
          placeholder: '补充整体建议（可选）...',
          disabled: state.submitting,
          value: state.summaryNote,
          onInput: e => {
            const wasLocked = state.lockedForPull;
            const selStart = e.target.selectionStart;
            const selEnd = e.target.selectionEnd;
            state.summaryNote = e.target.value;
            markDraftMutated();
            saveDraftToSession();
            if (wasLocked) {
              renderAll();
              const nextTa = modalRoot.querySelector('[data-wf-summary-note="1"]');
              if (nextTa) {
                nextTa.focus();
                try { nextTa.setSelectionRange(selStart, selEnd); } catch { /* ignore */ }
              }
            }
          }
        })
      ]));

      const modal = h('div', { className: 'wf-card wf-modal' }, [
        h('div', { className: 'wf-modal-head' }, [
          h('h2', { className: 'wf-modal-title' }, '反馈汇总'),
          h('div', { className: 'wf-row-gap' }, [
            h('button', {
              type: 'button',
              className: 'wf-mini-btn',
              disabled: state.submitting,
              onClick: () => setTool('page')
            }, '+ 补充整页意见'),
            state.annotations.length > 0 ? h('button', {
              type: 'button',
              className: 'wf-mini-btn',
              disabled: state.submitting,
              onClick: clearAllAnnotations
            }, '清空全部') : null,
            h('button', {
              type: 'button',
              className: 'wf-icon-btn',
              'aria-label': '关闭汇总卡',
              onClick: () => {
                state.summaryOpen = false;
                renderModal();
              }
            }, svgIcon('close', 15))
          ])
        ]),
        h('div', { className: 'wf-modal-body' }, bodySections),
        buildModalFooterNode()
      ]);

      backdrop.appendChild(modal);
      modalRoot.appendChild(backdrop);
    }

    function renderAll() {
      renderModeBanner();
      renderDock();
      renderQuickList();
      renderModal();
      if (capture) capture.renderPins();
    }

    /* ----- Live Countdown Ticker for Receiver TTL ----- */

    setInterval(() => {
      if (!state.summaryOpen || !state.receiver.connected || !state.receiver.expiresAt) return;
      const clock = modalRoot.querySelector('[data-wf-ttl-clock]');
      if (clock) {
        clock.textContent = `剩余 ${formatRemaining(state.receiver.expiresAt)}`;
      }
    }, 1000);

    /* ----- Compare-Host Message Listener ----- */

    if (isCompareHost) {
      window.addEventListener('message', e => {
        const msg = e.data;
        if (!msg || typeof msg !== 'object' || msg.channel !== COMPARE_CHANNEL || msg.nonce !== nonce) return;
        const senderCandId = resolveSenderCandidateId(e.source);
        if (!senderCandId) return;

        if (msg.type === 'wf:frame-ready') {
          applyCandidateFrameVisibility();
          postToFrame(senderCandId, 'wf:set-tool', { tool: senderCandId === state.activeCandidateId && state.tool !== 'page' ? state.tool : 'browse' });
          syncAnnotationsToFrames();
        } else if (msg.type === 'wf:annotation-create' && msg.item && typeof msg.item === 'object') {
          const item = msg.item;
          if (!item.target || typeof item.target !== 'object' || !['element', 'text', 'area', 'page'].includes(item.target.kind)) {
            return;
          }
          const incomingAtts = Array.isArray(item.attachments) ? item.attachments : [];
          const stats = getExistingBatchImageStats(null);
          if (stats.imageCount + incomingAtts.length > MAX_BATCH_IMAGES) {
            showToast(`单批图片超过 ${MAX_BATCH_IMAGES} 张上限，未保存该批注`);
            return;
          }
          let nextId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `ann-${generateUuid().slice(0, 8)}`;
          if (state.annotations.some(a => a.id === nextId)) {
            nextId = `ann-${generateUuid().slice(0, 8)}`;
          }
          markDraftMutated();
          state.annotations.push({
            id: nextId,
            createdAt: typeof item.createdAt === 'string' && item.createdAt ? item.createdAt : new Date().toISOString(),
            pagePath: resolveComparePagePath(item.pagePath),
            candidateId: senderCandId,
            viewport: item.viewport || { w: window.innerWidth, h: window.innerHeight },
            target: item.target,
            comment: typeof item.comment === 'string' ? item.comment : '',
            attachments: incomingAtts
          });
          saveDraftToSession();
          syncAnnotationsToFrames();
          renderAll();
          showToast('已保存批注');
        } else if (msg.type === 'wf:annotation-update') {
          const found = state.annotations.find(a => a.id === msg.id && a.candidateId === senderCandId);
          if (found) {
            if (typeof msg.comment === 'string') found.comment = msg.comment;
            if (Array.isArray(msg.attachments)) found.attachments = msg.attachments;
            if (msg.target && typeof msg.target === 'object') found.target = msg.target;
            markDraftMutated();
            saveDraftToSession();
            syncAnnotationsToFrames();
            renderAll();
            showToast('已更新批注');
          }
        } else if (msg.type === 'wf:annotation-delete') {
          const owned = state.annotations.find(a => a.id === msg.id && a.candidateId === senderCandId);
          if (owned) deleteAnnotation(owned.id);
        } else if (msg.type === 'wf:tool-reset') {
          if (senderCandId === state.activeCandidateId && state.tool !== 'browse') {
            state.tool = 'browse';
            renderAll();
          }
        } else if (msg.type === 'wf:shortcut') {
          if (senderCandId !== state.activeCandidateId) return;
          if (msg.key === 'ArrowLeft' && !state.summaryOpen && !composerCtrl.getComposer()) {
            cycleCandidate(-1);
          } else if (msg.key === 'ArrowRight' && !state.summaryOpen && !composerCtrl.getComposer()) {
            cycleCandidate(1);
          } else if (msg.key === 'Escape') {
            handleGlobalEscape();
          }
        }
      });
    }

    /* ----- Global Keyboard Shortcuts (Full-Path IME & Editable Guard) ----- */

    function handleGlobalEscape() {
      if (composerCtrl.getComposer()) {
        composerCtrl.close();
        renderAll();
        return true;
      }
      if (state.summaryOpen) {
        state.summaryOpen = false;
        renderModal();
        return true;
      }
      if (state.listOpen) {
        state.listOpen = false;
        renderQuickList();
        renderDock();
        return true;
      }
      if (state.tool !== 'browse') {
        setTool('browse');
        return true;
      }
      return false;
    }

    window.addEventListener('keydown', e => {
      if (isImeEvent(e)) return;
      if (e.key === 'Escape') {
        const insideOverlay = typeof e.composedPath === 'function' && e.composedPath().includes(host);
        if (!insideOverlay && isEventInEditable(e)) return;
        if (handleGlobalEscape()) {
          e.preventDefault();
        }
        return;
      }
      if (isMulti && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (isEventInEditable(e) || state.summaryOpen || composerCtrl.getComposer()) return;
        e.preventDefault();
        cycleCandidate(e.key === 'ArrowLeft' ? -1 : 1);
      }
    });

    /* ----- Unsaved Draft Warning on beforeunload ----- */

    window.addEventListener('beforeunload', e => {
      const hasUnsaved = state.annotations.length > 0 ||
        Boolean(state.summaryNote && state.summaryNote.trim()) ||
        Boolean(composerCtrl.getComposer() && composerCtrl.getComposer().comment.trim());
      if (hasUnsaved) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    /* ----- Public Runtime API: window.__wf ----- */

    const api = {
      version: VERSION,
      show() {
        state.visible = true;
        host.style.display = '';
        renderAll();
      },
      hide() {
        if (activeDockDragCleanup) activeDockDragCleanup();
        clearToast();
        state.visible = false;
        state.tool = 'browse';
        state.listOpen = false;
        state.summaryOpen = false;
        composerCtrl.close();
        if (capture) capture.syncMaskVisibility();
        if (isCompareHost) postToAllFrames('wf:close-popovers');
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
        saveDraftToSession();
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
            message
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
            message: validationErr
          };
        }
        state.lockedForPull = true;
        state.lockedPayload = payload;
        state.batchExportedOrLocked = true;
        saveDraftToSession();
        renderAll();
        return {
          ok: true,
          locked: true,
          idempotencyKey: payload.idempotencyKey,
          source: payload.source,
          annotationCount: payload.annotations.length,
          attachmentCount: payload.annotations.reduce((s, a) => s + a.attachments.length, 0),
          lockedAt: new Date().toISOString()
        };
      },
      getState() {
        return {
          version: VERSION,
          mode: state.mode,
          source: state.source,
          visible: state.visible,
          tool: state.tool,
          activeCandidateId: state.activeCandidateId,
          candidates: candidates ? candidates.map(c => ({ id: c.id, label: c.label })) : null,
          selectionMode: state.selectionMode,
          preference: isMulti ? buildPreferencePayload() : null,
          annotationCount: state.annotations.length,
          attachmentCount: totalAttachmentCount(),
          summaryOpen: state.summaryOpen,
          listOpen: state.listOpen,
          composerOpen: Boolean(composerCtrl.getComposer()),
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
      Object.defineProperty(window, '__wf', {
        value: api,
        writable: false,
        configurable: true,
        enumerable: false
      });
    } catch {
      window.__wf = api;
    }
    window.__wfBooting = false;

    let lastFallbackNarrow = !useConstructableStyles && window.innerWidth <= 640;
    window.addEventListener('resize', () => {
      if (useConstructableStyles) return;
      const narrow = window.innerWidth <= 640;
      if (narrow !== lastFallbackNarrow) {
        lastFallbackNarrow = narrow;
        renderAll();
      }
    });

    if (isCompareHost) refreshFrameSourceMap();
    restoreDraftFromSession();
    if (isCompareHost) applyCandidateFrameVisibility();
    renderAll();
    if (state.inlinePairing) {
      refreshReceiverHealth();
    }
  }

  /* =========================================================================
     ENTRYPOINT
     ========================================================================= */

  whenReady(() => {
    const config = RAW_BOOT ? Object.assign({}, RAW_BOOT) : {
      mode: 'standalone',
      source: 'agent-browser',
      title: document.title || null,
      revision: null
    };
    if (!config.mode) config.mode = MODE;
    if (config.mode === 'compare-frame') {
      bootCompareFrame(config);
    } else {
      bootHostOverlay(config);
    }
  });
})();
