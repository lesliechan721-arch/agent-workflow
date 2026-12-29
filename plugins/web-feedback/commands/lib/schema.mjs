import { createHash } from 'node:crypto';

export const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES = 20;
const MAX_CHOICE_DIMENSIONS = 20;
const MAX_CHOICE_OPTIONS = 20;
const MAX_TEXT_OVERRIDE_LEN = 500;
const IMAGE_FORMATS = {
  'image/png': { ext: 'png', matches: (bytes) => bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) },
  'image/jpeg': { ext: 'jpg', matches: (bytes) => bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) },
  'image/gif': { ext: 'gif', matches: (bytes) => ['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6)) },
  'image/webp': {
    ext: 'webp',
    matches: (bytes) => bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP',
  },
};
const SOURCES = ['offline-html', 'compare-shell', 'agent-browser', 'chrome-extension'];
const SENSITIVE_HASH_KEY = /(?:^|[^a-z0-9_])(?:token|access_token|id_token|code|key|secret|auth|sig|session|jwt|password|apikey|api_key|bearer)\s*=/i;
const SERVED_LAUNCH_PATH = /^\/s\/[0-9a-f]{64}(?:\/(.*))?$/i;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const VERDICT_SEMANTICS = 'feedback-only';

export const ALLOWED_STYLE_PROPS = new Set([
  'fontSize', 'fontWeight', 'color', 'backgroundColor', 'textAlign',
  'padding', 'margin', 'gap', 'borderRadius', 'width', 'height', 'display',
]);

const FONT_WEIGHT_VALUES = new Set(['100', '200', '300', '400', '500', '600', '700', '800', '900', 'normal', 'bold']);
const TEXT_ALIGN_VALUES = new Set(['left', 'center', 'right', 'justify', 'start', 'end']);
const STYLE_LENGTH_RE = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(px|rem|em|%)?$/i;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const UNSIGNED_NUM_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const UNSIGNED_PCT_RE = /^(\d+(?:\.\d+)?|\.\d+)%$/;
const HUE_RE = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(deg|rad|grad|turn)?$/i;

export class FeedbackError extends Error {
  constructor(code, message, { status = 400, exitCode = 2, details } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.exitCode = exitCode;
    this.details = details;
  }
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export async function readJson(stream) {
  let length = 0;
  const chunks = [];
  // Keep HTTP request streams open long enough to send a 413 response.
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) {
      throw new FeedbackError('too_large', '请求体超过 32 MiB。', { status: 413 });
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)));
  } catch {
    throw new FeedbackError('invalidPayload', '请输入原始 JSON 对象。');
  }
}

function check(condition, field, code = 'invalidPayload') {
  if (!condition) throw new FeedbackError(code, '反馈字段无效：' + field);
}

function object(value, field, code = 'invalidPayload') {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), field, code);
  return value;
}

function array(value, field, code = 'invalidPayload') {
  check(Array.isArray(value), field, code);
  return value;
}

function string(value, field, { nullable = false, nonempty = false, max = Infinity, code = 'invalidPayload' } = {}) {
  if (nullable && value === null) return null;
  check(typeof value === 'string' && (!nonempty || value.trim() !== '')
    && (max === Infinity || [...value].length <= max), field, code);
  return value;
}

function number(value, field, min = -Infinity) {
  check(Number.isFinite(value) && value >= min, field);
  return value;
}

function xy(value, field) {
  const { x, y } = object(value, field);
  return { x: number(x, field + '.x'), y: number(y, field + '.y') };
}

function wh(value, field) {
  const { w, h } = object(value, field);
  return { w: number(w, field + '.w', 0), h: number(h, field + '.h', 0) };
}

function rect(value, field = 'target.rect') {
  return { ...xy(value, field), ...wh(value, field) };
}

export function redactPagePath(value) {
  string(value, 'pagePath', { nonempty: true });
  let pathname;
  let fragment;
  if (value.startsWith('/')) {
    // Leading slashes belong to the path, including a leading "//".
    const hashStart = value.indexOf('#');
    pathname = (hashStart === -1 ? value : value.slice(0, hashStart)).split('?')[0];
    fragment = hashStart === -1 ? '' : value.slice(hashStart);
  } else {
    try {
      const url = new URL(value, 'http://127.0.0.1');
      pathname = url.pathname;
      fragment = url.hash;
    } catch {
      throw new FeedbackError('invalidPayload', '反馈字段无效：pagePath');
    }
  }
  const servedMatch = SERVED_LAUNCH_PATH.exec(pathname || '/');
  const cleanPathname = servedMatch ? '/' + (servedMatch[1] ?? '') : (pathname || '/');
  const decodedHash = fragment.replace(/%([0-9a-f]{2})/gi, (_, byte) =>
    String.fromCharCode(Number.parseInt(byte, 16)));
  const hash = SENSITIVE_HASH_KEY.test(decodedHash) ? '' : fragment.split('?')[0];
  return cleanPathname + hash;
}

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
    return '#' + rgb.map((v) => v.toString(16).padStart(2, '0')).join('');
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

function normalizeColorValue(raw) {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'transparent') return 'transparent';
  if (HEX_COLOR_RE.test(trimmed)) {
    if (trimmed.length === 4) {
      return '#' + trimmed[1] + trimmed[1] + trimmed[2] + trimmed[2] + trimmed[3] + trimmed[3];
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

function failChoice(field, reason, code) {
  throw new FeedbackError(code, `反馈字段无效：${field}（${reason}）`);
}

function checkChoice(condition, field, reason, code) {
  if (!condition) failChoice(field, reason, code);
}

function choiceString(value, field, max, code) {
  checkChoice(
    typeof value === 'string' && value.trim() !== '' && [...value].length <= max,
    field,
    `须为 1..${max} 字符的非空字符串`,
    code,
  );
  return value.trim();
}

function getOptionCandidateIds(opt) {
  return opt.candidateIds ?? (opt.candidateId == null ? [] : [opt.candidateId]);
}

/** Validate flat ChoiceDimension[] declarations shared by pack --choices and schemaVersion 2. */
export function normalizeChoices(rawChoices, { candidateIds = null, errorCode = 'invalidPayload' } = {}) {
  checkChoice(
    Array.isArray(rawChoices) && rawChoices.length >= 1 && rawChoices.length <= MAX_CHOICE_DIMENSIONS,
    'choices',
    `顶层须为包含 1..${MAX_CHOICE_DIMENSIONS} 组维度的非空数组`,
    errorCode,
  );
  const candidateHint = candidateIds ? [...candidateIds].join(', ') : '';
  const dimIds = new Set();
  return rawChoices.map((entry, dimIndex) => {
    const dimField = `choices[${dimIndex}]`;
    checkChoice(entry !== null && typeof entry === 'object' && !Array.isArray(entry), dimField, '每组维度须为对象', errorCode);
    const id = choiceString(entry.id, `${dimField}.id`, 120, errorCode);
    checkChoice(!dimIds.has(id), `${dimField}.id`, `维度 ID "${id}" 重复，批次内必须唯一`, errorCode);
    dimIds.add(id);
    const label = choiceString(entry.label, `${dimField}.label`, 200, errorCode);
    const mode = entry.mode === undefined ? 'single' : entry.mode;
    checkChoice(mode === 'single' || mode === 'multi', `${dimField}.mode`, '须为 "single" 或 "multi"（省略默认 "single"）', errorCode);

    let whenCandidate = null;
    if (entry.whenCandidate !== undefined && entry.whenCandidate !== null) {
      checkChoice(candidateIds !== null, `${dimField}.whenCandidate`, '单页模式不支持 whenCandidate，请省略或设为 null', errorCode);
      checkChoice(typeof entry.whenCandidate === 'string' && entry.whenCandidate.trim() !== '', `${dimField}.whenCandidate`, '须为非空候选 ID 字符串或 null', errorCode);
      const wc = entry.whenCandidate.trim();
      checkChoice(candidateIds.has(wc), `${dimField}.whenCandidate`, `引用了未声明的候选 ID "${wc}"，可选值：${candidateHint}`, errorCode);
      whenCandidate = wc;
    }

    const rawOptions = entry.options;
    checkChoice(
      Array.isArray(rawOptions) && rawOptions.length >= 2 && rawOptions.length <= MAX_CHOICE_OPTIONS,
      `${dimField}.options`,
      `须为包含 2..${MAX_CHOICE_OPTIONS} 项选项的数组`,
      errorCode,
    );
    const optIds = new Set();
    const options = rawOptions.map((optEntry, optIndex) => {
      const optField = `${dimField}.options[${optIndex}]`;
      checkChoice(optEntry !== null && typeof optEntry === 'object' && !Array.isArray(optEntry), optField, '每个选项须为对象', errorCode);
      const optId = choiceString(optEntry.id, `${optField}.id`, 120, errorCode);
      checkChoice(!optIds.has(optId), `${optField}.id`, `选项 ID "${optId}" 在维度 "${id}" 内重复`, errorCode);
      optIds.add(optId);
      const optLabel = choiceString(optEntry.label, `${optField}.label`, 200, errorCode);
      checkChoice(optEntry.candidateId == null || optEntry.candidateIds == null, optField, 'candidateId 与 candidateIds 只能指定一个', errorCode);
      const option = { id: optId, label: optLabel, candidateId: null };
      if (optEntry.candidateId != null || optEntry.candidateIds != null) {
        const field = optEntry.candidateIds != null ? 'candidateIds' : 'candidateId';
        const path = `${optField}.${field}`;
        checkChoice(candidateIds !== null, path, `单页模式不支持 ${field}，请省略或设为 null`, errorCode);
        const rawIds = getOptionCandidateIds(optEntry);
        checkChoice(Array.isArray(rawIds) && rawIds.length >= 1 && rawIds.length <= candidateIds.size,
          path, `须为包含 1..${candidateIds.size} 个候选 ID 的数组`, errorCode);
        const ids = rawIds.map((raw) => {
          checkChoice(typeof raw === 'string' && raw.trim(), path, '须为非空候选 ID 字符串', errorCode);
          const cid = raw.trim();
          checkChoice(candidateIds.has(cid), path, `引用了未声明的候选 ID "${cid}"，可选值：${candidateHint}`, errorCode);
          return cid;
        });
        checkChoice(new Set(ids).size === ids.length, path, '候选 ID 不能重复', errorCode);
        if (ids.length === 1) option.candidateId = ids[0];
        else option.candidateIds = ids;
      }
      if (optEntry.anchor != null) {
        const anchor = typeof optEntry.anchor === 'string' ? optEntry.anchor.trim() : '';
        const key = anchor.replace(/^#/, '');
        checkChoice(key.length >= 1 && [...key].length <= 120 && !/\p{Cc}/u.test(key), `${optField}.anchor`,
          '请提供锚点字符串，去掉可选的前导 # 后须为 1..120 个字符且不能含控制字符', errorCode);
        option.anchor = anchor;
      }
      return option;
    });

    return { id, label, mode, whenCandidate, options };
  });
}

function isDimensionVisibleForPreference(dim, preference) {
  if (!dim.whenCandidate) return true;
  return Boolean(
    preference
    && preference.status === 'preferred'
    && Array.isArray(preference.candidateIds)
    && preference.candidateIds.includes(dim.whenCandidate),
  );
}

function normalizeChoiceAnswers(rawAnswers, choices, preference) {
  if (choices === null) {
    check(rawAnswers === null, 'choiceAnswers');
    return null;
  }
  if (rawAnswers === null) return null;
  const list = array(rawAnswers, 'choiceAnswers');
  const dimById = new Map(choices.map((dim) => [dim.id, dim]));
  const seenDims = new Set();

  return list.map((entry, idx) => {
    const ans = object(entry, `choiceAnswers[${idx}]`);
    const dimensionId = string(ans.dimensionId, `choiceAnswers[${idx}].dimensionId`, { nonempty: true });
    const dim = dimById.get(dimensionId);
    check(Boolean(dim) && !seenDims.has(dimensionId), `choiceAnswers[${idx}].dimensionId`);
    check(isDimensionVisibleForPreference(dim, preference), `choiceAnswers[${idx}].dimensionId`);
    seenDims.add(dimensionId);

    const { status } = ans;
    if (status === 'unanswered' || status === 'deferred' || status === 'none_fit') {
      return { dimensionId, status };
    }
    check(status === 'preferred', `choiceAnswers[${idx}].status`);
    check(ans.mode === dim.mode, `choiceAnswers[${idx}].mode`);
    const optionIds = array(ans.optionIds, `choiceAnswers[${idx}].optionIds`);
    const validOptIds = new Set(dim.options.map((o) => o.id));
    check(
      optionIds.length > 0
      && (dim.mode !== 'single' || optionIds.length === 1)
      && new Set(optionIds).size === optionIds.length
      && optionIds.every((optId) => typeof optId === 'string' && validOptIds.has(optId)),
      `choiceAnswers[${idx}].optionIds`,
    );
    return { dimensionId, status: 'preferred', mode: dim.mode, optionIds: [...optionIds] };
  });
}

function normalizeElementTarget(value, fieldPrefix = 'target') {
  const target = object(value, fieldPrefix);
  check(target.kind === 'element', `${fieldPrefix}.kind`);
  check(['element', 'region-fallback'].includes(target.precision), `${fieldPrefix}.precision`);
  check(Number.isSafeInteger(target.depthAdjusted) && target.depthAdjusted >= 0, `${fieldPrefix}.depthAdjusted`);
  return {
    kind: 'element',
    precision: target.precision,
    tag: string(target.tag, `${fieldPrefix}.tag`),
    role: string(target.role, `${fieldPrefix}.role`),
    text: string(target.text, `${fieldPrefix}.text`, { max: 120 }),
    containerLabel: string(target.containerLabel, `${fieldPrefix}.containerLabel`, { nullable: true }),
    sourceRef: string(target.sourceRef, `${fieldPrefix}.sourceRef`, { nullable: true }),
    stableId: string(target.stableId, `${fieldPrefix}.stableId`, { nullable: true }),
    selectorHint: string(target.selectorHint, `${fieldPrefix}.selectorHint`),
    rect: rect(target.rect, `${fieldPrefix}.rect`),
    point: xy(target.point, `${fieldPrefix}.point`),
    depthAdjusted: target.depthAdjusted,
  };
}

function normalizeAreaTarget(value, fieldPrefix = 'target') {
  const target = object(value, fieldPrefix);
  check(target.kind === 'area', `${fieldPrefix}.kind`);
  check(target.precision === 'area', `${fieldPrefix}.precision`);
  return {
    kind: 'area',
    precision: 'area',
    rect: rect(target.rect, `${fieldPrefix}.rect`),
    scroll: xy(target.scroll, `${fieldPrefix}.scroll`),
  };
}

function normalizeDelta(value, field) {
  const delta = object(value, field);
  return {
    dx: number(delta.dx, `${field}.dx`),
    dy: number(delta.dy, `${field}.dy`),
  };
}

function normalizeTarget(value, { allowMove = false } = {}) {
  const { kind, precision } = object(value, 'target');
  switch (kind) {
    case 'page':
      check(precision === 'page', 'target.precision');
      return { kind, precision };
    case 'area':
      return normalizeAreaTarget(value, 'target');
    case 'text':
      check(precision === 'text', 'target.precision');
      return {
        kind, precision,
        quote: string(value.quote, 'target.quote', { nonempty: true }),
        prefix: string(value.prefix, 'target.prefix', { max: 40 }),
        suffix: string(value.suffix, 'target.suffix', { max: 40 }),
        containerLabel: string(value.containerLabel, 'target.containerLabel', { nullable: true }),
        sourceRef: string(value.sourceRef, 'target.sourceRef', { nullable: true }),
        rect: rect(value.rect),
      };
    case 'element':
      return normalizeElementTarget(value, 'target');
    case 'move':
      check(allowMove, 'target.kind');
      if (precision === 'element-to-element') {
        check(['before', 'after', 'inside'].includes(value.relation), 'target.relation');
        return {
          kind: 'move',
          precision: 'element-to-element',
          source: normalizeElementTarget(value.source, 'target.source'),
          destination: normalizeElementTarget(value.destination, 'target.destination'),
          relation: value.relation,
          delta: normalizeDelta(value.delta, 'target.delta'),
        };
      }
      if (precision === 'element-to-area') {
        check(value.relation === 'to-area', 'target.relation');
        return {
          kind: 'move',
          precision: 'element-to-area',
          source: normalizeElementTarget(value.source, 'target.source'),
          destination: normalizeAreaTarget(value.destination, 'target.destination'),
          relation: 'to-area',
          delta: normalizeDelta(value.delta, 'target.delta'),
        };
      }
      throw new FeedbackError('invalidPayload', '反馈字段无效：target.precision');
    default:
      throw new FeedbackError('invalidPayload', '反馈字段无效：target.kind');
  }
}

function normalizeStyleTweaks(rawTweaks, target) {
  if (rawTweaks === undefined) return undefined;
  check(target.kind === 'element' && target.precision === 'element', 'annotation.styleTweaks');
  const list = array(rawTweaks, 'annotation.styleTweaks');
  check(list.length >= 1 && list.length <= ALLOWED_STYLE_PROPS.size, 'annotation.styleTweaks');
  const seen = new Set();
  return list.map((entry, idx) => {
    const item = object(entry, `annotation.styleTweaks[${idx}]`);
    const property = string(item.property, `annotation.styleTweaks[${idx}].property`, { nonempty: true });
    check(ALLOWED_STYLE_PROPS.has(property) && !seen.has(property), `annotation.styleTweaks[${idx}].property`);
    seen.add(property);
    const original = string(item.original, `annotation.styleTweaks[${idx}].original`, { max: 120 });
    const value = string(item.value, `annotation.styleTweaks[${idx}].value`, { nonempty: true, max: 120 });
    const validated = validateStyleValue(property, value);
    check(validated !== null, `annotation.styleTweaks[${idx}].value`);
    check(normalizeStyleCompare(property, value) !== normalizeStyleCompare(property, original), `annotation.styleTweaks[${idx}].value`);
    return { property, original, value: validated };
  });
}

function normalizeTextOverride(rawOverride, target) {
  if (rawOverride === undefined || rawOverride === null) return undefined;
  check(target.kind === 'element' && target.precision === 'element', 'annotation.textOverride');
  const item = object(rawOverride, 'annotation.textOverride');
  const original = string(item.original, 'annotation.textOverride.original', { max: MAX_TEXT_OVERRIDE_LEN });
  const value = string(item.value, 'annotation.textOverride.value', { max: MAX_TEXT_OVERRIDE_LEN });
  check(value !== original, 'annotation.textOverride.value');
  return { original, value };
}

function normalizeAttachment(value) {
  const { clientId, filename, mime, dataBase64 } = object(value, 'attachment');
  string(clientId, 'attachment.clientId', { nonempty: true });
  const name = string(filename, 'attachment.filename').split(/[/\\]/).pop()
    .replace(/[\x00-\x1f\x7f]/g, '').trim();
  const format = typeof mime === 'string' && Object.hasOwn(IMAGE_FORMATS, mime) ? IMAGE_FORMATS[mime] : undefined;
  if (!format || typeof dataBase64 !== 'string' || dataBase64.length % 4 !== 0) {
    throw new FeedbackError('invalid_image', '附件类型或 Base64 编码无效。');
  }
  const padding = dataBase64.endsWith('==') ? 2 : Number(dataBase64.endsWith('='));
  if (dataBase64.length / 4 * 3 - padding > MAX_IMAGE_BYTES) {
    throw new FeedbackError('too_large', '单张图片超过 10 MiB。', { status: 413 });
  }
  // Buffer accepts malformed base64, so round-trip the representation.
  const data = Buffer.from(dataBase64, 'base64');
  if (data.toString('base64') !== dataBase64 || !format.matches(data)) {
    throw new FeedbackError('invalid_image', '图片文件头与声明的类型不符，或 Base64 编码无效。');
  }
  return {
    clientId,
    filename: name && name !== '.' && name !== '..' ? name : 'image.' + format.ext,
    mime,
    bytes: data.length,
    sha256: sha256(data),
    ext: format.ext,
    data,
  };
}

function uniqueIds(items, field) {
  const ids = new Set(items.map(({ id }) => id));
  check(ids.size === items.length, field);
  return ids;
}

function normalizePreference(value, candidateIds) {
  const { status } = object(value, 'preference');
  if (['unanswered', 'deferred', 'none_fit'].includes(status)) return { status };
  check(status === 'preferred', 'preference.status');
  const { mode } = value;
  const selected = array(value.candidateIds, 'preference.candidateIds');
  check(['single', 'multi'].includes(mode), 'preference.mode');
  check(selected.length > 0 && (mode !== 'single' || selected.length === 1)
    && new Set(selected).size === selected.length
    && selected.every((id) => candidateIds.has(id)), 'preference.candidateIds');
  return { status, mode, candidateIds: [...selected] };
}

/** Project a RawBatchPayload onto known fields and decode each attachment once. */
export function normalizeBatch(value) {
  const raw = object(value, 'payload');
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2) {
    throw new FeedbackError(
      'unsupportedSchemaVersion',
      '不支持的反馈协议版本：' + String(raw.schemaVersion) + '（仅支持 schemaVersion 1 或 2）。',
      { status: 400, exitCode: 2 },
    );
  }
  const version = raw.schemaVersion;
  check(raw.verdictSemantics === VERDICT_SEMANTICS, 'verdictSemantics');
  check(typeof raw.idempotencyKey === 'string' && UUID.test(raw.idempotencyKey), 'idempotencyKey');
  check(SOURCES.includes(raw.source), 'source');
  let candidates = null;
  let candidateIds = null;
  let preference = null;
  if (raw.source === 'compare-shell') {
    candidates = array(raw.candidates, 'candidates').map((candidate) => {
      const { id, label } = object(candidate, 'candidate');
      return {
        id: string(id, 'candidate.id', { nonempty: true }),
        label: string(label, 'candidate.label', { nonempty: true }),
      };
    });
    check(candidates.length >= 2, 'candidates');
    candidateIds = uniqueIds(candidates, 'candidates.id');
    preference = raw.preference === null ? null : normalizePreference(raw.preference, candidateIds);
  } else {
    check(raw.candidates === null, 'candidates');
    check(raw.preference === null, 'preference');
  }

  let choices = null;
  let choiceAnswers = null;
  if (version === 2) {
    choices = raw.choices === null ? null : normalizeChoices(raw.choices, { candidateIds, errorCode: 'invalidPayload' });
    choiceAnswers = normalizeChoiceAnswers(raw.choiceAnswers, choices, preference);
  }

  let attachmentCount = 0;
  const annotations = array(raw.annotations, 'annotations').map((entry) => {
    const item = object(entry, 'annotation');
    const attachments = array(item.attachments, 'attachments');
    attachmentCount += attachments.length;
    if (attachmentCount > MAX_IMAGES) {
      throw new FeedbackError('too_large', '单批最多接收 20 张图片。', { status: 413 });
    }
    check(typeof item.createdAt === 'string'
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(item.createdAt)
      && Number.isFinite(Date.parse(item.createdAt)), 'annotation.createdAt');
    check(candidateIds ? candidateIds.has(item.candidateId) : item.candidateId === null, 'annotation.candidateId');
    const target = normalizeTarget(item.target, { allowMove: version === 2 });
    const baseAnnotation = {
      id: string(item.id, 'annotation.id', { nonempty: true }),
      createdAt: item.createdAt,
      pagePath: redactPagePath(item.pagePath),
      candidateId: item.candidateId,
      viewport: wh(item.viewport, 'viewport'),
      target,
      comment: string(item.comment, 'annotation.comment'),
      attachments: attachments.map(normalizeAttachment),
    };
    if (version === 2) {
      const styleTweaks = normalizeStyleTweaks(item.styleTweaks, target);
      const textOverride = normalizeTextOverride(item.textOverride, target);
      if (styleTweaks) baseAnnotation.styleTweaks = styleTweaks;
      if (textOverride) baseAnnotation.textOverride = textOverride;
    }
    return baseAnnotation;
  });
  uniqueIds(annotations, 'annotations.id');

  // Preserve exact v1 canonical object key set and key order so historical v1 payloadHash values stay byte-identical.
  const batch = version === 1
    ? {
        schemaVersion: 1,
        idempotencyKey: raw.idempotencyKey.toLowerCase(),
        source: raw.source,
        title: string(raw.title, 'title', { nullable: true }),
        revision: string(raw.revision, 'revision', { nullable: true }),
        candidates,
        preference,
        annotations,
        summaryNote: string(raw.summaryNote, 'summaryNote', { nullable: true }),
        verdictSemantics: VERDICT_SEMANTICS,
      }
    : {
        schemaVersion: 2,
        idempotencyKey: raw.idempotencyKey.toLowerCase(),
        source: raw.source,
        title: string(raw.title, 'title', { nullable: true }),
        revision: string(raw.revision, 'revision', { nullable: true }),
        candidates,
        preference,
        choices,
        choiceAnswers,
        annotations,
        summaryNote: string(raw.summaryNote, 'summaryNote', { nullable: true }),
        verdictSemantics: VERDICT_SEMANTICS,
      };

  const payloadHash = sha256(JSON.stringify({
    ...batch,
    annotations: annotations.map((item) => ({
      ...item,
      attachments: item.attachments.map(({ data, ...metadata }) => metadata),
    })),
  }));
  return { batch, payloadHash, attachmentCount };
}

function markdownText(value) {
  return String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\^_~|*#\x60[\]()!.$+:=-]/g, '\\$&');
}

function quoteText(value) {
  return markdownText(value).split(/\r\n?|\n/).map((line) => '> ' + line).join('\n');
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isShortCandidateId(id) {
  return /^[A-Za-z0-9]$/.test(String(id || ''));
}

export function formatCandidateShort(id) {
  const raw = String(id || '');
  if (!raw) return '';
  return isShortCandidateId(raw) ? '方案 ' + raw.toUpperCase() : raw;
}

export function formatCandidateDisplay(id, label) {
  const short = formatCandidateShort(id);
  const text = String(label ?? '').trim();
  if (!text || text === id || text === short) return short;
  const idEsc = escapeRegExp(id);
  if (isShortCandidateId(id)) {
    if (new RegExp('^方案\\s*' + idEsc + '(?:$|\\s|[:：·\\-—]|[\\u4e00-\\u9fff])', 'i').test(text)) {
      return text;
    }
    const stripped = new RegExp('^' + idEsc + '\\s*[:：·—]\\s*(.+)$', 'i').exec(text);
    if (stripped) return short + ' · ' + stripped[1];
  } else if (new RegExp('^' + idEsc + '(?:$|\\s|[:：·\\-—])', 'i').test(text)) {
    return text;
  }
  return short + ' · ' + text;
}

const MOVE_RELATION_LABELS = {
  before: '放到前面',
  after: '放到后面',
  inside: '移入内部',
  'to-area': '移到此区域',
};

function formatElementSummary(target) {
  if (!target) return '';
  if (target.kind === 'area' && target.rect) {
    const r = target.rect;
    const scrollPart = target.scroll ? `, scroll=(${target.scroll.x}, ${target.scroll.y})` : '';
    return `区域 (x=${r.x}, y=${r.y}, ${r.w}×${r.h}px${scrollPart})`;
  }
  const text = target.text ? ` "${target.text}"` : '';
  const details = [];
  if (target.selectorHint) details.push(target.selectorHint);
  if (target.stableId) details.push(`stableId=${target.stableId}`);
  if (target.sourceRef) details.push(`sourceRef=${target.sourceRef}`);
  if (target.rect) details.push(`x=${target.rect.x}, y=${target.rect.y}, ${target.rect.w}×${target.rect.h}px`);
  return `${target.tag || 'element'}${text}${details.length > 0 ? ` (${details.join('; ')})` : ''}`;
}

function formatOptionLabel(opt) {
  const missing = getOptionCandidateIds(opt).slice();
  let prefix = opt.label;
  while (missing.length) {
    const index = missing.findIndex((id) => {
      const match = new RegExp('^(?:方案\\s*)?' + escapeRegExp(id) + '(?=$|[^a-zA-Z0-9_])', 'i').exec(prefix);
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
  return missing.length ? opt.label + '（' + missing.map((id) => formatCandidateShort(id)).join(' / ') + '）' : opt.label;
}

export function renderMarkdown(batch) {
  const caption = (value) => markdownText(value).replace(/\r\n?|\n/g, ' ');
  const candidateLabels = new Map((batch.candidates ?? []).map(({ id, label }) => [id, label]));
  const lines = [
    '# ' + caption(batch.title || '网页反馈'),
    '',
    '仅用于反馈收集（feedback-only），不代表批准或接受。',
    '',
    '- 批次 ' + batch.batchId,
    '- 提交时间 ' + batch.submittedAt,
    '- 来源 ' + batch.source,
  ];
  if (batch.revision !== null) lines.push('- 修订 ' + caption(batch.revision));
  if (batch.candidates) {
    for (const { id, label } of batch.candidates) {
      lines.push('- 候选 ' + caption(formatCandidateDisplay(id, label)));
    }
  }
  if (batch.preference) {
    const prefText = batch.preference.status === 'preferred'
      ? (batch.preference.candidateIds ?? [])
          .map((id) => formatCandidateDisplay(id, candidateLabels.get(id)))
          .join(' + ')
      : batch.preference.status === 'deferred'
        ? '暂不选'
        : batch.preference.status === 'none_fit'
          ? '都不合适'
          : '未选';
    lines.push('- 偏好 ' + caption(prefText));
  }
  if (Array.isArray(batch.choices) && batch.choices.length > 0 && Array.isArray(batch.choiceAnswers)) {
    const dimMap = new Map(batch.choices.map((dim) => [dim.id, dim]));
    const visibleAnswers = batch.choiceAnswers.filter((ans) => {
      const dim = dimMap.get(ans.dimensionId);
      return dim && isDimensionVisibleForPreference(dim, batch.preference);
    });
    if (visibleAnswers.length > 0) {
      lines.push('', '## 细项偏好', '');
      for (const ans of visibleAnswers) {
        const dim = dimMap.get(ans.dimensionId);
        const optMap = new Map(dim.options.map((opt) => [opt.id, opt]));
        let answerText = '未选';
        if (ans.status === 'preferred') {
          answerText = (ans.optionIds ?? []).map((optId) => optMap.has(optId) ? formatOptionLabel(optMap.get(optId)) : optId).join(' + ');
        } else if (ans.status === 'deferred') {
          answerText = '暂不选';
        } else if (ans.status === 'none_fit') {
          answerText = '都不合适';
        }
        lines.push('- ' + caption(dim.label) + '：' + caption(answerText));
      }
    }
  }
  if (batch.summaryNote !== null) {
    lines.push('', '## 总备注', '', quoteText(batch.summaryNote));
  }
  for (const [index, item] of batch.annotations.entries()) {
    lines.push('', '## 批注 ' + (index + 1), '', '- 页面 ' + caption(item.pagePath));
    if (item.candidateId !== null) {
      lines.push('- 候选 ' + caption(formatCandidateDisplay(item.candidateId, candidateLabels.get(item.candidateId))));
    }
    lines.push('- 定位 ' + item.target.precision);
    if (item.comment) {
      lines.push('', quoteText(item.comment));
    }
    if (item.target.kind === 'move') {
      lines.push('- 移动关系 ' + caption(MOVE_RELATION_LABELS[item.target.relation] ?? item.target.relation));
      lines.push('- 源元素 ' + caption(formatElementSummary(item.target.source)));
      lines.push('- 落点目标 ' + caption(formatElementSummary(item.target.destination)));
      lines.push('- 参考位移 ' + caption(`dx=${item.target.delta.dx}, dy=${item.target.delta.dy}`));
    } else {
      const context = Object.entries(item.target).filter(([key]) => !['kind', 'precision'].includes(key));
      for (const [key, value] of context) {
        if (value !== null && value !== '') {
          lines.push('- ' + key + ' ' + caption(typeof value === 'object' ? JSON.stringify(value) : value));
        }
      }
    }
    if (Array.isArray(item.styleTweaks) && item.styleTweaks.length > 0) {
      for (const tweak of item.styleTweaks) {
        lines.push('- 样式微调 ' + caption(`${tweak.property}: ${tweak.original} -> ${tweak.value}`));
      }
    }
    if (item.textOverride) {
      lines.push('- 文案改字 ' + caption(`${item.textOverride.original} -> ${item.textOverride.value}`));
    }
    for (const picture of item.attachments) {
      lines.push('- [' + caption(picture.filename) + '](../' + picture.relPath + ')');
    }
  }
  return lines.join('\n') + '\n';
}
