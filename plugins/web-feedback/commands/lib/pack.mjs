import { randomBytes } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FeedbackError, normalizeChoices } from './schema.mjs';
import { writeAtomic } from './store.mjs';

export const OVERLAY_PATH = fileURLToPath(new URL('../assets/overlay.js', import.meta.url));
export const PLUGIN_VERSION = '0.1.0';

const OFFLINE_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' data: blob: file:",
  "style-src 'unsafe-inline' data: blob: file:",
  'img-src data: blob: file:',
  'font-src data: blob: file:',
  'media-src data: blob: file:',
  "frame-src 'self' data: blob: file:",
  'worker-src data: blob: file:',
  'connect-src http://127.0.0.1:*',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');
const OFFLINE_META = '<meta http-equiv="Content-Security-Policy" content="' + OFFLINE_POLICY + '">';
const FRAME_STYLE = 'position: fixed; inset: 0; width: 100vw; height: 100vh; border: 0; ';
const HTML_PROLOG = /^(\uFEFF?(?:\s|<!--[\s\S]*?-->)*(?:<!doctype[^>]*>)?)(?<head>(?:\s|<!--[\s\S]*?-->)*(?:<html\b(?:[^"'<>]|"[^"]*"|'[^']*')*>)(?:\s|<!--[\s\S]*?-->)*)?/i;
const OPEN_HEAD = /^<head\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/i;
const TAG_NAME = /<(\/?)([a-z][^\t\n\f\r />]*)/iy;
const TAG_END = /(?:[^"'>]|"[^"]*"|'[^']*')*>/y;
const TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'iframe', 'xmp', 'noembed', 'noframes', 'noscript']);

function textClosingTag(html, start, tag) {
  const fence = tag === 'script'
    ? /<!--|-->|<\/?script(?=[\t\n\f\r />])/gi
    : new RegExp('</' + tag + '(?=[\\t\\n\\f\\r />])', 'gi');
  fence.lastIndex = start;
  let scriptState = 'data';
  for (let match; (match = fence.exec(html));) {
    if (tag !== 'script') return match;
    const token = match[0].toLowerCase();
    // Script data also has escaped and double-escaped states for legacy HTML comments.
    if (token === '<!--' && scriptState === 'data') scriptState = 'escaped';
    if (token === '-->') scriptState = 'data';
    if (token === '<script' && scriptState === 'escaped') scriptState = 'double-escaped';
    if (token !== '</script') continue;
    if (scriptState !== 'double-escaped') return match;
    scriptState = 'escaped';
  }
  return null;
}

function assertScriptCanBeAppended(html) {
  function invalid(context) {
    throw new FeedbackError('invalidHtmlInput', 'HTML 末尾仍在 ' + context + ' 内，无法插入反馈脚本。', { exitCode: 1 });
  }

  const commentEnd = /--!?>/g;
  const foreignRoots = [];
  let templates = 0;
  for (let index = html.indexOf('<'); index !== -1; index = html.indexOf('<', index)) {
    if (html.startsWith('<!--', index)) {
      index += 4;
      if (html[index] === '>' || html.startsWith('->', index)) {
        index += html[index] === '>' ? 1 : 2;
        continue;
      }
      commentEnd.lastIndex = index;
      if (!commentEnd.test(html)) invalid('HTML 注释');
      index = commentEnd.lastIndex;
      continue;
    }
    if (foreignRoots.length && html.startsWith('<![CDATA[', index)) {
      index = html.indexOf(']]>', index + 9);
      if (index === -1) invalid('CDATA');
      index += 3;
      continue;
    }
    if (html.startsWith('<!', index) || html.startsWith('<?', index)) {
      index = html.indexOf('>', index + 2);
      if (index === -1) invalid('HTML 声明');
      index++;
      continue;
    }

    TAG_NAME.lastIndex = index++;
    const match = TAG_NAME.exec(html);
    if (!match) continue;
    const [, closing, name] = match;
    const tag = name.toLowerCase();
    TAG_END.lastIndex = TAG_NAME.lastIndex;
    if (!TAG_END.test(html)) invalid('<' + tag + '> 标签');
    index = TAG_END.lastIndex;
    if (closing) {
      if (tag === foreignRoots.at(-1)) foreignRoots.pop();
      if (tag === 'template' && templates > 0) templates--;
      continue;
    }
    if (html[index - 2] === '/' && (foreignRoots.length || tag === 'svg' || tag === 'math')) continue;
    if (tag === 'svg' || tag === 'math') foreignRoots.push(tag);
    if (tag === 'template') templates++;
    if (tag === 'plaintext') invalid('<plaintext>');
    if (!TEXT_TAGS.has(tag)) continue;
    const end = textClosingTag(html, index, tag);
    if (!end) invalid('<' + tag + '>');
    TAG_END.lastIndex = end.index + end[0].length;
    if (!TAG_END.test(html)) invalid('</' + tag + '> 标签');
    index = TAG_END.lastIndex;
  }
  if (templates) invalid('<template>');
}

function escapeHtml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function escapeInlineScript(script) {
  return script.replaceAll('</', '<\\/').replaceAll('<!--', '<\\!--');
}

function inlineOverlay(bootstrap, overlay) {
  return '<script>window.__WF_BOOTSTRAP__ = ' + escapeInlineScript(JSON.stringify(bootstrap))
    + ';\n' + escapeInlineScript(overlay) + '\n</script>';
}

function decorateHtml(html, bootstrap, overlay) {
  assertScriptCanBeAppended(html);
  const prefix = HTML_PROLOG.exec(html)[0];
  const head = OPEN_HEAD.exec(html.slice(prefix.length))?.[0] ?? '';
  const insertAt = prefix.length + head.length;
  return html.slice(0, insertAt) + OFFLINE_META + html.slice(insertAt) + '\n' + inlineOverlay(bootstrap, overlay);
}

function parseCandidate(argument) {
  const match = /^([^:=]+):([^=]+)=([\s\S]+)$/.exec(argument);
  if (!match || !match[1].trim() || !match[2].trim() || !match[3].trim()) {
    throw new FeedbackError('invalidArguments', '候选格式为 ID:标题=文件路径。');
  }
  return { id: match[1].trim(), label: match[2].trim(), path: match[3] };
}

async function readInput(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new FeedbackError('inputNotFound', '找不到输入文件：' + path, { exitCode: 1 });
  }
}

export async function overlayInfo(path = OVERLAY_PATH) {
  const asset = await stat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!asset?.isFile()) {
    throw new FeedbackError('overlayNotFound', '未找到插件的 overlay.js 资产。', { exitCode: 1 });
  }
  return { path: resolve(path), version: PLUGIN_VERSION };
}

async function readChoicesFile(filePath, candidateIds) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new FeedbackError('invalidArguments', '请为 --choices 提供有效的文件路径。', { exitCode: 2 });
  }
  const rawText = await readInput(filePath);
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new FeedbackError('invalidChoices', '细项偏好文件不是有效的 JSON：' + filePath, { exitCode: 2 });
  }
  return normalizeChoices(parsed, { candidateIds, errorCode: 'invalidChoices' });
}

/** Compile one trusted offline document or a full-viewport set of independent documents. */
export async function packHtml({
  input, candidates = [], selectionMode = 'single', revision = null, title = null, choices = null, out, overlayPath = OVERLAY_PATH,
}) {
  if (!out || (input ? candidates.length !== 0 : candidates.length < 2) || !['single', 'multi'].includes(selectionMode)) {
    throw new FeedbackError('invalidArguments', '请使用一个 --input 或至少两个 --candidate，并提供 --out。');
  }
  const entries = candidates.map(parseCandidate);
  const ids = entries.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) {
    throw new FeedbackError('invalidArguments', '候选 ID 必须互不相同。');
  }
  const candidateIdSet = input ? null : new Set(ids);
  const normalizedChoices = choices !== null && choices !== undefined
    ? await readChoicesFile(choices, candidateIdSet)
    : null;
  const inputs = await Promise.all((input ? [input] : entries.map(({ path }) => path)).map(readInput));
  const { path } = await overlayInfo(overlayPath);
  const overlay = await readFile(path, 'utf8');
  let html;
  if (input) {
    const bootstrap = {
      mode: 'standalone',
      source: 'offline-html',
      title,
      revision,
      ...(normalizedChoices ? { choices: normalizedChoices } : {}),
    };
    html = decorateHtml(inputs[0], bootstrap, overlay);
  } else {
    const nonce = randomBytes(16).toString('hex');
    const frames = entries.map(({ id, label }, index) => {
      const style = FRAME_STYLE + (index === 0
        ? 'visibility: visible; pointer-events: auto; z-index: 1'
        : 'visibility: hidden; pointer-events: none; z-index: 0');
      const document = decorateHtml(inputs[index], {
        mode: 'compare-frame', source: 'compare-shell', candidateId: id, candidateLabel: label, nonce,
      }, overlay);
      return '<iframe class="wf-candidate-frame" data-candidate-id="' + escapeHtml(id)
        + '" style="' + style + '" srcdoc="' + escapeHtml(document) + '"></iframe>';
    });
    const bootstrap = {
      mode: 'compare-host', source: 'compare-shell', title, revision, selectionMode,
      candidates: entries.map(({ id, label }) => ({ id, label })), nonce,
      ...(normalizedChoices ? { choices: normalizedChoices } : {}),
    };
    html = '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8">'
      + OFFLINE_META + '<meta name="viewport" content="width=device-width, initial-scale=1">'
      + '<title>' + escapeHtml(title ?? '网页反馈') + '</title>'
      + '<style>html,body,#wf-compare-stage{margin:0;width:100%;height:100%;overflow:hidden}</style>'
      + '</head><body><div id="wf-compare-stage">' + frames.join('\n') + '</div>\n'
      + inlineOverlay(bootstrap, overlay) + '</body></html>\n';
  }
  const output = resolve(out);
  await mkdir(dirname(output), { recursive: true });
  await writeAtomic(output, html, 0o644);
  return {
    mode: input ? 'standalone' : 'compare',
    out: output,
    candidates: ids,
    ...(normalizedChoices ? { choiceCount: normalizedChoices.length } : {}),
    bytes: Buffer.byteLength(html),
  };
}
