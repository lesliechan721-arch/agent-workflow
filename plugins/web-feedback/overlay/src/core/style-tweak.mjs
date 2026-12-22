import { buildSelectorHint, extractSafeText, isInsideFormOrPassword, isRegionFallbackElement } from './dom.mjs';

export const MAX_TEXT_OVERRIDE_LEN = 500;

export const ALLOWED_STYLE_PROPS = new Set([
  'fontSize', 'fontWeight', 'color', 'backgroundColor', 'textAlign',
  'padding', 'margin', 'gap', 'borderRadius', 'width', 'height', 'display',
]);

export const STYLE_PROP_CSS = {
  fontSize: 'font-size',
  fontWeight: 'font-weight',
  color: 'color',
  backgroundColor: 'background-color',
  textAlign: 'text-align',
  padding: 'padding',
  margin: 'margin',
  gap: 'gap',
  borderRadius: 'border-radius',
  width: 'width',
  height: 'height',
  display: 'display',
};

export const STYLE_PROP_LABELS = {
  fontSize: '字号',
  fontWeight: '字重',
  textAlign: '对齐',
  color: '文字色',
  backgroundColor: '背景色',
  padding: '内边距',
  margin: '外边距',
  gap: '间距',
  borderRadius: '圆角',
  width: '宽度',
  height: '高度',
  display: '临时隐藏',
};

const FONT_WEIGHT_VALUES = new Set(['100', '200', '300', '400', '500', '600', '700', '800', '900', 'normal', 'bold']);
const TEXT_ALIGN_VALUES = new Set(['left', 'center', 'right', 'justify', 'start', 'end']);
const STYLE_LENGTH_RE = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(px|rem|em|%)?$/i;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const UNSIGNED_NUM_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const UNSIGNED_PCT_RE = /^(\d+(?:\.\d+)?|\.\d+)%$/;
const HUE_RE = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(deg|rad|grad|turn)?$/i;
const NON_TEXT_EDIT_TAGS = new Set([
  'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'OPTGROUP', 'SCRIPT', 'STYLE', 'NOSCRIPT',
  'SVG', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'VIDEO', 'AUDIO', 'IMG', 'BR', 'HR',
]);

function formatCssNumber(num) {
  if (!Number.isFinite(num) || Object.is(num, -0) || num === 0) return '0';
  const str = String(num);
  if (!/[eE]/.test(str)) return str;
  const sign = num < 0 ? '-' : '';
  const absStr = str.startsWith('-') ? str.slice(1) : str;
  const [mantissa, expPart] = absStr.split(/[eE]/);
  const exp = Number(expPart);
  const [intPart, fracPart = ''] = mantissa.split('.');
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `${sign}0.${'0'.repeat(-decimalPos)}${digits}`.replace(/0+$/, '').replace(/\.$/, '') || '0';
  }
  if (decimalPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`.replace(/0+$/, '').replace(/\.$/, '') || '0';
}

function parseLengthToken(token, { allowNegative = false, allowAuto = false } = {}) {
  const lowered = token.toLowerCase();
  if (allowAuto && lowered === 'auto') return 'auto';
  const match = STYLE_LENGTH_RE.exec(lowered);
  if (!match) return null;
  const num = Number(match[1]);
  const unit = match[2] || '';
  if (!Number.isFinite(num)) return null;
  if (!allowNegative && num < 0) return null;
  if (num !== 0 && !unit) return null;
  if (num === 0) return '0';
  return `${formatCssNumber(num)}${unit}`;
}

function collapseShorthand(tokens) {
  const out = tokens.slice();
  if (out.length === 4 && out[3] === out[1]) out.pop();
  if (out.length === 3 && out[2] === out[0]) out.pop();
  if (out.length === 2 && out[1] === out[0]) out.pop();
  return out.join(' ');
}

function splitCssColorArgs(inner) {
  if (inner.includes(',')) {
    if (inner.includes('/')) return null;
    const parts = inner.split(',').map((s) => s.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    if (parts.some((p) => !p || /\s/.test(p))) return null;
    return { channels: parts.slice(0, 3), alpha: parts.length === 4 ? parts[3] : null };
  }
  const slashParts = inner.split('/');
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
      rgb.push(Math.round((pct / 100) * 255));
    } else {
      const n = Number(tok);
      if (!Number.isFinite(n) || n < 0 || n > 255) return null;
      rgb.push(Math.round(n));
    }
  }
  const alpha = parseAlphaToken(alphaTok);
  if (alpha === null) return null;
  const roundedAlpha = Math.round(alpha * 1000) / 1000;
  if (roundedAlpha === 0) return 'transparent';
  if (roundedAlpha === 1) {
    return `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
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
  const hueUnit = (hueMatch[2] || '').toLowerCase();
  const sNum = Number(sMatch[1]);
  const lNum = Number(lMatch[1]);
  if (!Number.isFinite(hueNum) || !Number.isFinite(sNum) || !Number.isFinite(lNum)) return null;
  if (sNum < 0 || sNum > 100 || lNum < 0 || lNum > 100) return null;

  const alpha = parseAlphaToken(alphaTok);
  if (alpha === null) return null;
  const roundedAlpha = Math.round(alpha * 1000) / 1000;
  if (roundedAlpha === 0) return 'transparent';
  const hueStr = `${formatCssNumber(hueNum)}${hueUnit}`;
  const sStr = `${formatCssNumber(sNum)}%`;
  const lStr = `${formatCssNumber(lNum)}%`;
  if (roundedAlpha === 1) {
    return `hsl(${hueStr}, ${sStr}, ${lStr})`;
  }
  return `hsla(${hueStr}, ${sStr}, ${lStr}, ${roundedAlpha})`;
}

export function normalizeColorValue(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'transparent') return 'transparent';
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

export function colorToPickerHex(raw) {
  const norm = normalizeColorValue(raw);
  if (!norm || norm === 'transparent') return '#ffffff';
  if (/^#[0-9a-f]{6}$/i.test(norm)) return norm;
  if (/^#[0-9a-f]{8}$/i.test(norm)) return norm.slice(0, 7);
  return '#ffffff';
}

export function validateStyleValue(property, rawValue) {
  if (typeof rawValue !== 'string' || !ALLOWED_STYLE_PROPS.has(property)) return null;
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.length > 120) return null;

  let normalized = null;
  switch (property) {
    case 'fontSize':
      normalized = parseLengthToken(trimmed, { allowNegative: false, allowAuto: false });
      break;
    case 'width':
    case 'height':
      normalized = parseLengthToken(trimmed, { allowNegative: false, allowAuto: true });
      break;
    case 'gap': {
      const parts = trimmed.split(/\s+/);
      if (parts.length < 1 || parts.length > 2) return null;
      const parsed = parts.map((p) => parseLengthToken(p, { allowNegative: false, allowAuto: false }));
      if (parsed.some((p) => p === null)) return null;
      normalized = collapseShorthand(parsed);
      break;
    }
    case 'borderRadius':
    case 'padding': {
      const parts = trimmed.split(/\s+/);
      if (parts.length < 1 || parts.length > 4) return null;
      const parsed = parts.map((p) => parseLengthToken(p, { allowNegative: false, allowAuto: false }));
      if (parsed.some((p) => p === null)) return null;
      normalized = collapseShorthand(parsed);
      break;
    }
    case 'margin': {
      const parts = trimmed.split(/\s+/);
      if (parts.length < 1 || parts.length > 4) return null;
      const parsed = parts.map((p) => parseLengthToken(p, { allowNegative: true, allowAuto: true }));
      if (parsed.some((p) => p === null)) return null;
      normalized = collapseShorthand(parsed);
      break;
    }
    case 'fontWeight': {
      const lower = trimmed.toLowerCase();
      normalized = FONT_WEIGHT_VALUES.has(lower) ? lower : null;
      break;
    }
    case 'textAlign': {
      const lower = trimmed.toLowerCase();
      normalized = TEXT_ALIGN_VALUES.has(lower) ? lower : null;
      break;
    }
    case 'color':
    case 'backgroundColor':
      normalized = normalizeColorValue(trimmed);
      break;
    case 'display':
      normalized = trimmed.toLowerCase() === 'none' ? 'none' : null;
      break;
    default:
      return null;
  }
  if (normalized === null || normalized.length > 120) return null;
  return normalized;
}

export function normalizeStyleCompare(property, rawValue) {
  if (typeof rawValue !== 'string') return '';
  if (property === 'display') return rawValue.trim().toLowerCase();
  const validated = validateStyleValue(property, rawValue);
  if (validated !== null) return validated;
  return rawValue.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function computeNetStyleTweaks(baseline, draftValues) {
  if (!baseline || !draftValues || typeof draftValues !== 'object') return [];
  const tweaks = [];
  for (const prop of ALLOWED_STYLE_PROPS) {
    if (!Object.prototype.hasOwnProperty.call(draftValues, prop)) continue;
    const raw = draftValues[prop];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const validated = validateStyleValue(prop, raw);
    if (validated === null) continue;
    const original = typeof baseline[prop] === 'string' ? baseline[prop] : '';
    if (normalizeStyleCompare(prop, raw) === normalizeStyleCompare(prop, original)) continue;
    tweaks.push({
      property: prop,
      original,
      value: validated,
    });
  }
  return tweaks;
}

export function computeNetTextOverride(originalText, draftText) {
  if (typeof originalText !== 'string' || typeof draftText !== 'string') return null;
  if ([...originalText].length > MAX_TEXT_OVERRIDE_LEN || [...draftText].length > MAX_TEXT_OVERRIDE_LEN) return null;
  if (draftText === originalText) return null;
  return { original: originalText, value: draftText };
}

export function findSingleEditableTextNode(el) {
  if (!el || el.nodeType !== 1) return null;
  const tag = (el.tagName || '').toUpperCase();
  if (NON_TEXT_EDIT_TAGS.has(tag)) return null;
  if (el.isContentEditable) return null;
  if (isRegionFallbackElement(el) || isInsideFormOrPassword(el)) return null;
  if (el.children && el.children.length > 0) return null;
  const nodes = el.childNodes ? Array.from(el.childNodes) : [];
  let textNode = null;
  for (const child of nodes) {
    if (child.nodeType === 3) {
      if (textNode !== null) return null; // >1 Text node -> disable to avoid ambiguous rewrite
      textNode = child;
    } else if (child.nodeType === 8) {
      // Ignore HTML comment nodes
    } else {
      return null;
    }
  }
  if (!textNode) return null;
  const val = typeof textNode.nodeValue === 'string' ? textNode.nodeValue : '';
  if ([...val].length > MAX_TEXT_OVERRIDE_LEN) return null;
  return textNode;
}

export function applyTextOverrideSafe(record, nextValue) {
  if (!record || !record.node) return { ok: false, reason: 'missing-node' };
  if (!record.node.isConnected) return { ok: false, reason: 'disconnected' };
  const current = record.node.nodeValue;
  if (current !== record.original && current !== record.appliedValue) {
    return { ok: false, reason: 'host-mutated' };
  }
  if (current !== nextValue) {
    record.node.nodeValue = nextValue;
  }
  record.appliedValue = nextValue;
  return { ok: true };
}

export function restoreTextOverrideSafe(record) {
  if (!record || !record.node) return { ok: false, restored: false, reason: 'missing-node' };
  if (!record.node.isConnected) return { ok: false, restored: false, reason: 'disconnected' };
  if (record.node.nodeValue !== record.appliedValue) {
    return { ok: false, restored: false, reason: 'host-mutated' };
  }
  record.node.nodeValue = record.original;
  return { ok: true, restored: true };
}

function roundPxString(raw) {
  if (typeof raw !== 'string') return '0';
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'auto' || trimmed === 'normal' || trimmed === 'none') return trimmed || '0';
  return trimmed
    .split(/\s+/)
    .map((tok) => {
      const m = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))px$/i.exec(tok);
      if (!m) return tok;
      const n = Math.round(Number(m[1]) * 100) / 100;
      return n === 0 ? '0' : `${n}px`;
    })
    .join(' ');
}

function collapsePxQuad(top, right, bottom, left) {
  const toks = [top, right, bottom, left].map((v) => {
    const r = roundPxString(v);
    return r === '0px' ? '0' : r;
  });
  return collapseShorthand(toks);
}

export function readElementStyleBaseline(el) {
  if (!el || el.nodeType !== 1 || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return null;
  }
  const cs = window.getComputedStyle(el);
  const displayRaw = (cs.display || 'block').trim().toLowerCase();
  const isFlexOrGrid = displayRaw.includes('flex') || displayRaw.includes('grid');
  const rawGap = (cs.gap || 'normal').trim().toLowerCase();
  const gapVal = rawGap === 'normal' ? '0' : roundPxString(rawGap);
  const paddingVal = collapsePxQuad(cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft);
  const marginVal = collapsePxQuad(cs.marginTop, cs.marginRight, cs.marginBottom, cs.marginLeft);
  const radiusVal = collapsePxQuad(
    cs.borderTopLeftRadius,
    cs.borderTopRightRadius,
    cs.borderBottomRightRadius,
    cs.borderBottomLeftRadius,
  );
  const textAlignRaw = (cs.textAlign || 'start').trim().toLowerCase();
  const textAlign = TEXT_ALIGN_VALUES.has(textAlignRaw) ? textAlignRaw : 'start';
  const fontWeightRaw = (cs.fontWeight || '400').trim().toLowerCase();
  const fontWeight = FONT_WEIGHT_VALUES.has(fontWeightRaw) ? fontWeightRaw : '400';

  const textNode = findSingleEditableTextNode(el);

  return {
    styles: {
      fontSize: roundPxString(cs.fontSize || '14px'),
      fontWeight,
      textAlign,
      color: normalizeColorValue(cs.color || '#000000') || '#000000',
      backgroundColor: normalizeColorValue(cs.backgroundColor || 'transparent') || 'transparent',
      padding: paddingVal,
      margin: marginVal,
      gap: gapVal,
      borderRadius: radiusVal,
      width: roundPxString(cs.width || 'auto'),
      height: roundPxString(cs.height || 'auto'),
      display: displayRaw,
    },
    gapDisabled: !isFlexOrGrid,
    textEditable: Boolean(textNode),
    textNode,
    originalText: textNode ? textNode.nodeValue : null,
  };
}

export function captureGhostRect(el) {
  if (!el || el.nodeType !== 1 || typeof el.getBoundingClientRect !== 'function') return null;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 && r.height <= 0) return null;
  let isFixed = false;
  try {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const pos = window.getComputedStyle(cur).position;
      if (pos === 'fixed' || pos === 'sticky') {
        isFixed = true;
        break;
      }
      cur = cur.parentElement;
    }
  } catch {
    // Ignore
  }
  return {
    x: r.left + window.scrollX,
    y: r.top + window.scrollY,
    w: Math.max(24, Math.round(r.width)),
    h: Math.max(20, Math.round(r.height)),
    viewportTop: r.top,
    viewportLeft: r.left,
    isFixed,
  };
}

function escapeAttrValue(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function resolveReplayTargetElement(ann, currentPagePath, doc = (typeof document !== 'undefined' ? document : null), overlayHost = null) {
  if (!ann || !doc || typeof doc.querySelectorAll !== 'function') return null;
  if (ann.pagePath !== currentPagePath) return null;
  const target = ann.target;
  if (!target || target.kind !== 'element' || target.precision !== 'element') return null;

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

  const hintHasCombinator = typeof target.selectorHint === 'string' && target.selectorHint.includes('>');

  const matchesTargetText = (el) => {
    if (!target.text) return true;
    const liveText = extractSafeText(el, 120);
    if (liveText === target.text) return true;
    if (ann.textOverride && typeof ann.textOverride.value === 'string') {
      const appliedText = ann.textOverride.value.replace(/\s+/g, ' ').trim().slice(0, 120);
      if (liveText === appliedText) return true;
    }
    return false;
  };

  const isConsistentWithHint = (el, { isDirectTerminatingAttr = false } = {}) => {
    if (!target.selectorHint) return true;
    // buildSelectorHint terminates immediately on data-testid / data-anchor / id;
    // a combinator in selectorHint proves those attrs came from an ancestor, never the target itself.
    if (isDirectTerminatingAttr && hintHasCombinator) return false;
    if (typeof el.matches === 'function') {
      try {
        if (!el.matches(target.selectorHint)) return false;
      } catch {
        // Ignore invalid selector in el.matches
      }
    }
    const hintMatches = getHintMatches();
    if (hintMatches.length > 0) {
      return hintMatches.includes(el);
    }
    if (hintHasCombinator && typeof el.getAttribute === 'function' && 'parentElement' in el) {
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
      { sel: `[id="${escaped}"]`, terminating: true },
    ];
    for (const { sel, terminating } of selectors) {
      try {
        const matches = Array.from(doc.querySelectorAll(sel))
          .filter((el) => isOwnedCandidate(el) && isConsistentWithHint(el, { isDirectTerminatingAttr: terminating }));
        if (matches.length === 1) return matches[0];
      } catch {
        // Ignore invalid selector
      }
    }
  }

  if (target.sourceRef) {
    try {
      const sel = `[data-source-ref="${escapeAttrValue(target.sourceRef)}"]`;
      const matches = Array.from(doc.querySelectorAll(sel))
        .filter((el) => isOwnedCandidate(el) && isConsistentWithHint(el, { isDirectTerminatingAttr: false }) && matchesTargetText(el));
      if (matches.length === 1) return matches[0];
    } catch {
      // Ignore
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

export function buildPreviewCssForEntries(entries) {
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
      rules.push(`[data-wf-tweak-id="${entry.token}"] { ${decls.join(' ')} }`);
    }
  }
  return rules.join('\n');
}

export function createStylePreviewManager({ overlayHost, onHiddenChange, onCompareOriginalChange } = {}) {
  const rootChannels = new Map(); // Root (Document|ShadowRoot) -> { supported, mode, sheet, styleEl }
  const savedEntries = new Map(); // annId -> entry
  let draftEntry = null;
  const elToToken = new WeakMap();
  let tokenSeq = 0;
  let compareOriginal = false;

  function ensureRootChannel(root) {
    if (!root) return { supported: false, mode: 'blocked', sheet: null, styleEl: null };
    if (rootChannels.has(root)) return rootChannels.get(root);

    // 1. Prefer constructable CSSStyleSheet (works under strict style-src 'none', Trusted Types, and open ShadowRoot).
    try {
      if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in root) {
        const sheet = new CSSStyleSheet();
        if (typeof sheet.replaceSync === 'function') {
          sheet.replaceSync('');
          root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
          const ch = { supported: true, mode: 'adopted', sheet, styleEl: null };
          rootChannels.set(root, ch);
          return ch;
        }
      }
    } catch {
      // Fall through to <style> fallback
    }

    // 2. Fallback to <style> element and verify styleEl.sheet !== null (CSP style-src 'none' sets sheet = null).
    try {
      const ownerDoc = root.nodeType === 9 ? root : (root.ownerDocument || document);
      const styleEl = ownerDoc.createElement('style');
      styleEl.setAttribute('data-wf-preview-style', '1');
      styleEl.textContent = '/* wf-preview */';
      const parent = root.nodeType === 9 ? (root.head || root.documentElement) : root;
      if (parent) {
        parent.appendChild(styleEl);
        if (styleEl.sheet) {
          styleEl.textContent = '';
          const ch = { supported: true, mode: 'style-tag', sheet: null, styleEl };
          rootChannels.set(root, ch);
          return ch;
        }
        styleEl.remove();
      }
    } catch {
      // Blocked by strict CSP or Trusted Types
    }

    const blocked = { supported: false, mode: 'blocked', sheet: null, styleEl: null };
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
    if (el.getAttribute('data-wf-tweak-id') !== tok) {
      el.setAttribute('data-wf-tweak-id', tok);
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
      el.removeAttribute('data-wf-tweak-id');
    } catch {
      // Ignore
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
    const byRoot = new Map();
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
      const cssText = compareOriginal ? '' : buildPreviewCssForEntries(entries);
      try {
        if (ch.mode === 'adopted' && ch.sheet) {
          ch.sheet.replaceSync(cssText);
        } else if (ch.mode === 'style-tag' && ch.styleEl) {
          ch.styleEl.textContent = cssText;
        }
      } catch {
        // Ignore
      }
    }
  }

  function syncTextOverrides() {
    const active = getActiveEntries();
    // First restore any superseded saved entry if draft is overriding it and draft has no text override.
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
    if (!el || el.nodeType !== 1) return { ok: false, reason: '当前目标不支持样式微调' };
    if (overlayHost && (el === overlayHost || overlayHost.contains(el))) {
      return { ok: false, reason: '不可对浮层自身元素调样式' };
    }
    if (isRegionFallbackElement(el)) {
      return { ok: false, reason: '跨源框架、画布或封闭组件不支持直接调样式/改字' };
    }
    const ch = ensureRootChannel(el.getRootNode());
    if (!ch.supported) {
      return { ok: false, reason: '页面安全策略限制样式预览注入，已自动禁用样式微调' };
    }
    return { ok: true, mode: ch.mode };
  }

  function getOwnerAnnotationId(el) {
    if (!el) return null;
    for (const entry of savedEntries.values()) {
      if (entry.el === el && ((entry.tweaks && entry.tweaks.length > 0) || entry.textRecord)) {
        return entry.id;
      }
    }
    return null;
  }

  function makeTextRecord(textNode, textOverride, existingRecord) {
    if (!textOverride) return null;
    const node = textNode || (existingRecord && existingRecord.node) || null;
    if (!node) return null;
    return {
      node,
      original: textOverride.original,
      appliedValue: existingRecord ? existingRecord.appliedValue : textOverride.original,
      targetValue: textOverride.value,
    };
  }

  function setDraftPreview({ editId = null, el, styleTweaks = [], textOverride = null, textNode = null, ghostRect = null, label = '' }) {
    const prevDraft = draftEntry;
    if (prevDraft && prevDraft.el !== el) {
      if (prevDraft.textRecord) restoreTextOverrideSafe(prevDraft.textRecord);
      const oldEl = prevDraft.el;
      draftEntry = null;
      maybeCleanupTokenAttr(oldEl);
    }
    if (!el || ((styleTweaks || []).length === 0 && !textOverride)) {
      if (prevDraft && prevDraft.textRecord) {
        restoreTextOverrideSafe(prevDraft.textRecord);
      }
      const oldEl = prevDraft ? prevDraft.el : null;
      draftEntry = null;
      if (oldEl) maybeCleanupTokenAttr(oldEl);
      // If editing a saved annotation and draft reverted all changes, temporarily suppress saved entry preview too.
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
          label,
        };
      }
      repaintAll();
      return;
    }

    const existingTextRec = (prevDraft && prevDraft.el === el && prevDraft.textRecord)
      || (editId && savedEntries.get(editId) && savedEntries.get(editId).textRecord)
      || null;
    const nextTextRec = makeTextRecord(textNode, textOverride, existingTextRec);
    if (!nextTextRec && existingTextRec) {
      restoreTextOverrideSafe(existingTextRec);
    }

    const isHidden = (styleTweaks || []).some((t) => t.property === 'display' && t.value === 'none');
    const resolvedGhost = isHidden
      ? (ghostRect || (prevDraft && prevDraft.el === el && prevDraft.ghostRect) || (editId && savedEntries.get(editId) && savedEntries.get(editId).ghostRect) || captureGhostRect(el))
      : null;

    draftEntry = {
      id: editId || '__draft__',
      editId,
      el,
      token: assignToken(el),
      tweaks: (styleTweaks || []).slice(),
      textRecord: nextTextRec,
      ghostRect: resolvedGhost,
      label,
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

  function commitSavedPreview({ id, el, styleTweaks = [], textOverride = null, textNode = null, ghostRect = null, label = '' }) {
    const prevSaved = savedEntries.get(id);
    const prevDraft = draftEntry && (draftEntry.editId === id || draftEntry.el === el) ? draftEntry : null;
    if (prevDraft) draftEntry = null;

    if (!el || ((styleTweaks || []).length === 0 && !textOverride)) {
      if (prevDraft && prevDraft.textRecord) restoreTextOverrideSafe(prevDraft.textRecord);
      if (prevSaved && prevSaved.textRecord) restoreTextOverrideSafe(prevSaved.textRecord);
      savedEntries.delete(id);
      if (prevSaved) maybeCleanupTokenAttr(prevSaved.el);
      if (el) maybeCleanupTokenAttr(el);
      repaintAll();
      return;
    }

    const existingTextRec = (prevDraft && prevDraft.textRecord) || (prevSaved && prevSaved.textRecord) || null;
    const nextTextRec = makeTextRecord(textNode, textOverride, existingTextRec);
    if (!nextTextRec && existingTextRec) {
      restoreTextOverrideSafe(existingTextRec);
    }

    const isHidden = (styleTweaks || []).some((t) => t.property === 'display' && t.value === 'none');
    const resolvedGhost = isHidden
      ? (ghostRect || (prevDraft && prevDraft.ghostRect) || (prevSaved && prevSaved.ghostRect) || captureGhostRect(el))
      : null;

    savedEntries.set(id, {
      id,
      el,
      token: assignToken(el),
      tweaks: (styleTweaks || []).slice(),
      textRecord: nextTextRec,
      ghostRect: resolvedGhost,
      label,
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
    const activeIds = new Set();
    for (const ann of (annotations || [])) {
      const hasStyle = Array.isArray(ann.styleTweaks) && ann.styleTweaks.length > 0;
      const hasText = Boolean(ann.textOverride);
      if (!hasStyle && !hasText) continue;
      activeIds.add(ann.id);
      const existing = savedEntries.get(ann.id);
      const el = (existing && existing.el && existing.el.isConnected)
        ? existing.el
        : (resolveElFn ? resolveElFn(ann) : null);
      if (!el) continue;
      const textNode = hasText
        ? ((existing && existing.textRecord && existing.textRecord.node) || findSingleEditableTextNode(el))
        : null;
      const nextTextRec = makeTextRecord(textNode, ann.textOverride, existing && existing.textRecord);
      if (!nextTextRec && existing && existing.textRecord) {
        restoreTextOverrideSafe(existing.textRecord);
      }
      const isHidden = hasStyle && ann.styleTweaks.some((t) => t.property === 'display' && t.value === 'none');
      const resolvedGhost = isHidden
        ? ((existing && existing.ghostRect) || captureGhostRect(el))
        : null;
      savedEntries.set(ann.id, {
        id: ann.id,
        el,
        token: assignToken(el),
        tweaks: hasStyle ? ann.styleTweaks.slice() : [],
        textRecord: nextTextRec,
        ghostRect: resolvedGhost,
        label: (ann.target && ann.target.text) || (ann.target && ann.target.tag) || '',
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
    if (draftEntry && ((draftEntry.tweaks && draftEntry.tweaks.length > 0) || draftEntry.textRecord)) return true;
    for (const entry of savedEntries.values()) {
      if ((entry.tweaks && entry.tweaks.length > 0) || entry.textRecord) return true;
    }
    return false;
  }

  function getHiddenPlaceholders() {
    if (compareOriginal) return [];
    const list = [];
    for (const entry of getActiveEntries()) {
      const isHidden = Array.isArray(entry.tweaks) && entry.tweaks.some((t) => t.property === 'display' && t.value === 'none');
      if (!isHidden || !entry.ghostRect) continue;
      if (!entry.el || !entry.el.isConnected) continue;
      const g = entry.ghostRect;
      const x = g.isFixed ? g.viewportLeft : (g.x - window.scrollX);
      const y = g.isFixed ? g.viewportTop : (g.y - window.scrollY);
      list.push({
        id: entry.id,
        isDraft: entry === draftEntry,
        label: entry.label || entry.el.tagName.toLowerCase(),
        rect: { x, y, w: g.w, h: g.h },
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
    remapSavedId,
  };
}
