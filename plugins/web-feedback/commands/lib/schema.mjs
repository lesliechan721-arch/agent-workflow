import { createHash } from 'node:crypto';

export const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES = 20;
const IMAGE_FORMATS = {
  'image/png': { ext: 'png', matches: (bytes) => bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) },
  'image/jpeg': { ext: 'jpg', matches: (bytes) => bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) },
  'image/gif': { ext: 'gif', matches: (bytes) => ['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6)) },
  'image/webp': { ext: 'webp', matches: (bytes) =>
    bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' },
};
const SOURCES = ['offline-html', 'compare-shell', 'agent-browser', 'chrome-extension'];
const SENSITIVE_HASH_KEY = /(?:^|[^a-z0-9_])(?:token|access_token|id_token|code|key|secret|auth|sig|session|jwt|password|apikey|api_key|bearer)\s*=/i;
const SERVED_LAUNCH_PATH = /^\/s\/[0-9a-f]{64}(?:\/(.*))?$/i;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const VERDICT_SEMANTICS = 'feedback-only';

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

function check(condition, field) {
  if (!condition) throw new FeedbackError('invalidPayload', '反馈字段无效：' + field);
}

function object(value, field) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), field);
  return value;
}

function array(value, field) {
  check(Array.isArray(value), field);
  return value;
}

function string(value, field, { nullable = false, nonempty = false, max = Infinity } = {}) {
  if (nullable && value === null) return null;
  check(typeof value === 'string' && (!nonempty || value.trim() !== '')
    && (max === Infinity || [...value].length <= max), field);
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

function rect(value) {
  return { ...xy(value, 'target.rect'), ...wh(value, 'target.rect') };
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
  // Examine the hash before stripping its query so that tokens in an encoded
  // fragment or OAuth callback also suppress the fragment.
  const servedMatch = SERVED_LAUNCH_PATH.exec(pathname || '/');
  const cleanPathname = servedMatch ? '/' + (servedMatch[1] ?? '') : (pathname || '/');
  const decodedHash = fragment.replace(/%([0-9a-f]{2})/gi, (_, byte) =>
    String.fromCharCode(Number.parseInt(byte, 16)));
  const hash = SENSITIVE_HASH_KEY.test(decodedHash) ? '' : fragment.split('?')[0];
  return cleanPathname + hash;
}

function normalizeTarget(value) {
  const { kind, precision } = object(value, 'target');
  switch (kind) {
    case 'page':
      check(precision === 'page', 'target.precision');
      return { kind, precision };
    case 'area':
      check(precision === 'area', 'target.precision');
      return { kind, precision, rect: rect(value.rect), scroll: xy(value.scroll, 'target.scroll') };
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
      check(['element', 'region-fallback'].includes(precision), 'target.precision');
      check(Number.isSafeInteger(value.depthAdjusted) && value.depthAdjusted >= 0, 'target.depthAdjusted');
      return {
        kind, precision,
        tag: string(value.tag, 'target.tag'),
        role: string(value.role, 'target.role'),
        text: string(value.text, 'target.text', { max: 120 }),
        containerLabel: string(value.containerLabel, 'target.containerLabel', { nullable: true }),
        sourceRef: string(value.sourceRef, 'target.sourceRef', { nullable: true }),
        stableId: string(value.stableId, 'target.stableId', { nullable: true }),
        selectorHint: string(value.selectorHint, 'target.selectorHint'),
        rect: rect(value.rect),
        point: xy(value.point, 'target.point'),
        depthAdjusted: value.depthAdjusted,
      };
    default:
      throw new FeedbackError('invalidPayload', '反馈字段无效：target.kind');
  }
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
  check(raw.schemaVersion === 1, 'schemaVersion');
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

  let attachmentCount = 0;
  const annotations = array(raw.annotations, 'annotations').map((value) => {
    const item = object(value, 'annotation');
    const attachments = array(item.attachments, 'attachments');
    attachmentCount += attachments.length;
    if (attachmentCount > MAX_IMAGES) {
      throw new FeedbackError('too_large', '单批最多接收 20 张图片。', { status: 413 });
    }
    check(typeof item.createdAt === 'string'
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(item.createdAt)
      && Number.isFinite(Date.parse(item.createdAt)), 'annotation.createdAt');
    check(candidateIds ? candidateIds.has(item.candidateId) : item.candidateId === null, 'annotation.candidateId');
    return {
      id: string(item.id, 'annotation.id', { nonempty: true }),
      createdAt: item.createdAt,
      pagePath: redactPagePath(item.pagePath),
      candidateId: item.candidateId,
      viewport: wh(item.viewport, 'viewport'),
      target: normalizeTarget(item.target),
      comment: string(item.comment, 'annotation.comment'),
      attachments: attachments.map(normalizeAttachment),
    };
  });
  uniqueIds(annotations, 'annotations.id');

  const batch = {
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
  };
  // Projection fixes object key order. Image content is represented by its digest.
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
  if (batch.summaryNote !== null) {
    lines.push('', '## 总备注', '', quoteText(batch.summaryNote));
  }
  for (const [index, item] of batch.annotations.entries()) {
    lines.push('', '## 批注 ' + (index + 1), '', '- 页面 ' + caption(item.pagePath));
    if (item.candidateId !== null) {
      lines.push('- 候选 ' + caption(formatCandidateDisplay(item.candidateId, candidateLabels.get(item.candidateId))));
    }
    lines.push('- 定位 ' + item.target.precision, '', quoteText(item.comment));
    const context = Object.entries(item.target).filter(([key]) => !['kind', 'precision'].includes(key));
    for (const [key, value] of context) {
      if (value !== null && value !== '') {
        lines.push('- ' + key + ' ' + caption(typeof value === 'object' ? JSON.stringify(value) : value));
      }
    }
    for (const picture of item.attachments) {
      lines.push('- [' + caption(picture.filename) + '](../' + picture.relPath + ')');
    }
  }
  return lines.join('\n') + '\n';
}
