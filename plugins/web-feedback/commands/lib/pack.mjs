import { randomBytes } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FeedbackError } from './schema.mjs';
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

/** Compile one trusted offline document or a full-viewport set of independent documents. */
export async function packHtml({
  input, candidates = [], selectionMode = 'single', revision = null, title = null, out, overlayPath = OVERLAY_PATH,
}) {
  if (!out || (input ? candidates.length !== 0 : candidates.length < 2) || !['single', 'multi'].includes(selectionMode)) {
    throw new FeedbackError('invalidArguments', '请使用一个 --input 或至少两个 --candidate，并提供 --out。');
  }
  const entries = candidates.map(parseCandidate);
  const ids = entries.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) {
    throw new FeedbackError('invalidArguments', '候选 ID 必须互不相同。');
  }
  const inputs = await Promise.all((input ? [input] : entries.map(({ path }) => path)).map(readInput));
  const { path } = await overlayInfo(overlayPath);
  const overlay = await readFile(path, 'utf8');
  let html;
  if (input) {
    html = decorateHtml(inputs[0], { mode: 'standalone', source: 'offline-html', title, revision }, overlay);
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
  return { mode: input ? 'standalone' : 'compare', out: output, candidates: ids, bytes: Buffer.byteLength(html) };
}
