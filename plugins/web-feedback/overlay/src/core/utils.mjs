import { LOOPBACK_PREFIX, SENSITIVE_HASH_RE, SERVED_LAUNCH_PATH_RE } from './constants.mjs';

export function generateUuid() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const b = new Uint8Array(16);
      crypto.getRandomValues(b);
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch {
    // Fallback below
  }
  return `wf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function sanitizePagePath(locLike) {
  let pathname = '/';
  let hash = '';
  try {
    if (typeof locLike === 'string') {
      const base = typeof window !== 'undefined' && window.location ? window.location.href : 'http://127.0.0.1/';
      const u = new URL(locLike, base);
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

export function parsePairCode(raw) {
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
    pairCode: `${LOOPBACK_PREFIX}${port}#${token}`,
  };
}

export function detectMagicMime(bytes) {
  if (!bytes || bytes.length < 3) return null;
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export function uint8ToBase64(bytes) {
  const chunkSize = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    parts.push(String.fromCharCode.apply(null, slice));
  }
  return btoa(parts.join(''));
}

export function sanitizeFilename(name, mime) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const cleaned = base.replace(/[\x00-\x1f<>:"|?*]/g, '').trim();
  if (cleaned) return cleaned.slice(0, 120);
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[mime] || 'png';
  return `clipboard-${Date.now()}.${ext}`;
}

export function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatRemaining(expiresAt) {
  if (!expiresAt) return '--:--';
  const diffSec = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
  if (!Number.isFinite(diffSec)) return '--:--';
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function kindLabel(kind) {
  return { element: '元素点选', text: '划词批注', area: '框选区域', page: '整页意见', move: '移动位置' }[kind] || kind;
}

export function utf8ByteLength(str) {
  try {
    return new TextEncoder().encode(str).byteLength;
  } catch {
    return str.length * 2;
  }
}

export function decodedBase64Bytes(b64) {
  if (typeof b64 !== 'string' || b64.length === 0) return 0;
  const padding = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

export function takeFirstCodePoints(str, max) {
  const chars = Array.from(String(str || ''));
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
}

export function takeLastCodePoints(str, max) {
  const chars = Array.from(String(str || ''));
  return chars.length > max ? chars.slice(chars.length - max).join('') : chars.join('');
}

export function escapeMarkdownText(value) {
  return String(value == null ? '' : value)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/\x3c/g, '&lt;')
    .replace(/\x3e/g, '&gt;')
    .replace(/[\\^_~|*#`[\]()!.$+:=-]/g, '\\$&');
}

export function escapeMarkdownCaption(value) {
  return escapeMarkdownText(value).replace(/\r\n?|\n/g, ' ');
}

export function escapeMarkdownQuote(value) {
  return escapeMarkdownText(value).split(/\r\n?|\n/).map((line) => `> ${line}`).join('\n');
}

export function escapeMarkdownFilename(value) {
  return String(value == null ? '' : value)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\r\n?|\n/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/\x3c/g, '&lt;')
    .replace(/\x3e/g, '&gt;')
    .replace(/[\\^_~|*#`[\]()!$+:=]/g, '\\$&');
}

export function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isShortCandidateId(id) {
  return /^[A-Za-z0-9]$/.test(String(id || ''));
}

export function formatCandidateShort(candOrId, candidates) {
  const c = typeof candOrId === 'string'
    ? (Array.isArray(candidates) ? candidates.find((item) => item.id === candOrId) || null : null)
    : candOrId;
  const id = c ? c.id : String(candOrId || '');
  if (!id) return '';
  if (isShortCandidateId(id)) return `方案 ${id.toUpperCase()}`;
  return id;
}

export function formatCandidateDisplay(candOrId, candidates) {
  const c = typeof candOrId === 'string'
    ? (Array.isArray(candidates) ? candidates.find((item) => item.id === candOrId) || null : null)
    : candOrId;
  if (!c) return formatCandidateShort(candOrId, candidates);
  const short = formatCandidateShort(c, candidates);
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
