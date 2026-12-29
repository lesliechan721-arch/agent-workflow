import { createReadStream } from 'node:fs';
import { parseArgs } from 'node:util';
import { exportExtension } from './lib/extension-export.mjs';
import { overlayInfo, packHtml } from './lib/pack.mjs';
import { extendReceiver, receiverStatus, startReceiver, stopReceiver, waitForBatch } from './lib/receiver-daemon.mjs';
import { FeedbackError, readJson } from './lib/schema.mjs';
import { writeBatch } from './lib/store.mjs';

const out = { type: 'string' };
const routes = new Map([
  ['pack', {
    out,
    input: { type: 'string' },
    candidate: { type: 'string', multiple: true },
    'selection-mode': { type: 'string' },
    choices: { type: 'string' },
    revision: { type: 'string' },
    title: { type: 'string' },
  }],
  ['overlay-path', {}],
  ['ingest', { out, stdin: { type: 'boolean' }, file: { type: 'string' } }],
  ['receiver start', { out, 'ttl-minutes': { type: 'string' }, serve: { type: 'string' }, open: { type: 'boolean' } }],
  ['receiver status', { out }],
  ['receiver wait', { out, cursor: { type: 'string' }, 'timeout-ms': { type: 'string' } }],
  ['receiver extend', { out, minutes: { type: 'string' } }],
  ['receiver stop', { out }],
  ['extension export', { out }],
]);

const EXIT_CODES = {
  0: '成功',
  1: '运行或状态错误（如文件缺失、接收器冲突、幂等冲突）',
  2: '参数、选项或 JSON 载荷无效',
};

const HELP = {
  overview: {
    topic: 'overview',
    summary: 'web-feedback 托管命令：打包离线批注/多候选对比页、获取浮层路径、启停本地接收器、落盘批次与导出 Chrome MV3 扩展。',
    usage: '<pack|overlay-path|receiver|ingest|extension> [subcommand] [options] [--json]',
    routes: [
      { route: 'pack', summary: '打包单页（--input）或 ≥2 候选全屏对比壳（重复 --candidate）' },
      { route: 'overlay-path', summary: '输出已安装命令包中 overlay.js 绝对路径（只读）' },
      { route: 'receiver start|status|wait|extend|stop', summary: '启停、查态、等待新批次与续期本地回环接收器（支持 --serve --open 托管免配对预览）' },
      { route: 'ingest', summary: '校验并只读落盘来自 --stdin 或 --file 的反馈 JSON' },
      { route: 'extension export', summary: '导出或原子更新自包含 Chrome MV3 扩展目录' },
    ],
    examples: [
      'pack --candidate "A:方案 A=./a.html" --candidate "B:方案 B=./b.html" --out ./compare.html --json',
      'overlay-path --json',
      'receiver start --out <feedback-dir> --json',
      'ingest --out <feedback-dir> --stdin --json',
      'extension export --out ~/.local/share/aw-web-feedback-ext --json',
    ],
    exitCodes: EXIT_CODES,
  },
  pack: {
    topic: 'pack',
    summary: '打包单页反馈 HTML 或 ≥2 独立候选全屏 srcdoc 对比壳。',
    usage: 'pack (--input <html-file> | --candidate "<ID>:<Label>=<html-file>" ...) --out <out.html> [--selection-mode single|multi] [--choices <choices.json>] [--revision <id>] [--title <text>] [--json]',
    options: [
      '--input <file>：单页 HTML 源（与 --candidate 互斥）',
      '--candidate "<ID>:<Label>=<file>"：独立候选（至少 2 次；ID 唯一且不含 : 或 =）',
      '--out <file>：输出 HTML 路径（必填）',
      '--selection-mode single|multi：多候选偏好选择模式（默认 single）',
      '--choices <file>：可选扁平细项偏好 JSON 文件（非空数组，项为 { id, label, mode?, whenCandidate?, options: [{ id, label, candidateId?, candidateIds?, anchor? }] }；多候选用 candidateId 或 candidateIds 互斥绑定一个或多个方案，单页与多候选均可用 anchor 定位区块（如 #details））',
      '--revision <id>：可选修订标识（如 r1）',
      '--title <text>：可选页面标题',
      '--json：输出 JSON 回执',
    ],
    examples: [
      'pack --input ./page.html --out ./feedback.html --json',
      'pack --candidate "A:工作台=./a.html" --candidate "B:时间轴=./b.html" --choices ./choices.json --selection-mode multi --out ./compare.html --json',
    ],
    exitCodes: EXIT_CODES,
  },
  'overlay-path': {
    topic: 'overlay-path',
    summary: '输出已安装命令包内 overlay.js 的绝对路径（无 --json 时直接输出纯路径）。',
    usage: 'overlay-path [--json]',
    options: ['--json：输出 { ok, path, version }'],
    examples: ['overlay-path', 'overlay-path --json'],
    exitCodes: EXIT_CODES,
  },
  ingest: {
    topic: 'ingest',
    summary: '校验并只读落盘来自 agent-browser eval（--stdin）或离线导出（--file）的原始反馈 JSON。',
    usage: 'ingest --out <dir> (--stdin | --file <json-file>) [--json]',
    options: [
      '--out <dir>：反馈输出目录（必填）',
      '--stdin：从标准输入读取原始 JSON 对象（与 --file 互斥）',
      '--file <file>：从文件读取离线导出的 JSON（与 --stdin 互斥）',
      '--json：输出 JSON 回执（不含 base64）',
    ],
    examples: [
      'agent-browser --session "$S" eval "window.__wf.exportRaw()" | ingest --out <dir> --stdin --json',
      'ingest --out <dir> --file ./feedback-export.json --json',
    ],
    exitCodes: EXIT_CODES,
  },
  receiver: {
    topic: 'receiver',
    summary: '管理仅监听 127.0.0.1 的短期本地反馈接收器（退出或过期绝不删除已落盘批次）。',
    usage: 'receiver <start|status|wait|extend|stop> --out <dir> [options] [--json]',
    routes: [
      { route: 'receiver start', summary: '启动接收器并输出 pairCode；传 --serve <html-file> [--open] 可本机免配对托管并打开预览' },
      { route: 'receiver status', summary: '查看接收器状态 running|stopped|stale（只读，不刷新空闲 TTL）' },
      { route: 'receiver wait', summary: '只读等待新批次落盘或接收器停止（适合支持后台异步任务唤醒的宿主）' },
      { route: 'receiver extend', summary: '延长运行中接收器的空闲 TTL（--minutes 默认 30）' },
      { route: 'receiver stop', summary: '优雅停止接收器并清除 session.json 中的 token（未运行时幂等返回 stopped）' },
    ],
    examples: [
      'receiver start --out <dir> --serve ./compare.html --open --json',
      'receiver wait --out <dir> --cursor v1: --timeout-ms 600000 --json',
      'receiver status --out <dir> --json',
      'receiver extend --out <dir> --minutes 30 --json',
      'receiver stop --out <dir> --json',
    ],
    exitCodes: EXIT_CODES,
  },
  'receiver start': {
    topic: 'receiver start',
    summary: '启动仅监听 127.0.0.1 的本地接收器；可选 --serve 托管 pack 生成的页面并自动免配对，--open 调用系统浏览器打开。',
    usage: 'receiver start --out <dir> [--ttl-minutes <n>] [--serve <html-file> [--open]] [--json]',
    options: [
      '--out <dir>：反馈输出目录（必填）',
      '--ttl-minutes <n>：空闲超时分钟数（正数，默认 60，累计硬上限 4 小时）',
      '--serve <html-file>：可选，本机回环托管已 pack 的 HTML 并在内存中自动配对（原磁盘文件保持纯净无 token）',
      '--open：可选（须配合 --serve），启动后尝试调用系统默认浏览器打开 previewUrl（受限时返回 opened=false）',
      '--json：输出 JSON 回执（无 --json 时 --serve 输出 previewUrl，其余输出 pairCode）',
    ],
    examples: [
      'receiver start --out <dir> --ttl-minutes 60 --json',
      'receiver start --out <dir> --serve ./compare.html --open --json',
    ],
    exitCodes: EXIT_CODES,
  },
  'receiver status': {
    topic: 'receiver status',
    summary: '查询本地接收器状态（running | stopped | stale）；只读且不刷新空闲超时。',
    usage: 'receiver status --out <dir> [--json]',
    options: ['--out <dir>：反馈输出目录（必填）', '--json：输出 JSON 回执'],
    examples: ['receiver status --out <dir> --json'],
    exitCodes: EXIT_CODES,
  },
  'receiver wait': {
    topic: 'receiver wait',
    summary: '只读等待未见新批次落盘或接收器停止，返回新增批次路径、摘要与最新游标。',
    usage: 'receiver wait --out <dir> [--cursor <token>] [--timeout-ms <ms>] [--json]',
    options: [
      '--out <dir>：反馈输出目录（必填）',
      '--cursor <token>：已见批次游标（如 v1: 或上一次 start/status/wait 返回的 cursor；省略则按调用时已有批次起算）',
      '--timeout-ms <ms>：等待上限毫秒数（0..1800000，默认 600000；超时不停止接收器）',
      '--json：输出 JSON 回执',
    ],
    examples: ['receiver wait --out <dir> --cursor v1: --timeout-ms 600000 --json'],
    exitCodes: EXIT_CODES,
  },
  'receiver extend': {
    topic: 'receiver extend',
    summary: '延长运行中本地接收器的空闲超时（不超过 4 小时硬上限）。',
    usage: 'receiver extend --out <dir> [--minutes <n>] [--json]',
    options: [
      '--out <dir>：反馈输出目录（必填）',
      '--minutes <n>：延长时间分钟数（正数，默认 30）',
      '--json：输出 JSON 回执',
    ],
    examples: ['receiver extend --out <dir> --minutes 30 --json'],
    exitCodes: EXIT_CODES,
  },
  'receiver stop': {
    topic: 'receiver stop',
    summary: '经鉴权优雅停止本地接收器并写回 stopped 终态（未运行时幂等返回 stopped，不删已有批次）。',
    usage: 'receiver stop --out <dir> [--json]',
    options: ['--out <dir>：反馈输出目录（必填）', '--json：输出 JSON 回执'],
    examples: ['receiver stop --out <dir> --json'],
    exitCodes: EXIT_CODES,
  },
  extension: {
    topic: 'extension',
    summary: '导出或原子刷新自包含 Chrome Manifest V3 批注扩展目录。',
    usage: 'extension export --out <dir> [--json]',
    routes: [{ route: 'extension export', summary: '导出自包含 MV3 目录并保留目录中已有 foreign 文件' }],
    examples: ['extension export --out ~/.local/share/aw-web-feedback-ext --json'],
    exitCodes: EXIT_CODES,
  },
  'extension export': {
    topic: 'extension export',
    summary: '导出自包含 Chrome MV3 扩展目录（已有目录仅更新自有文件，不删 foreign 文件）。',
    usage: 'extension export --out <dir> [--json]',
    options: ['--out <dir>：目标扩展目录（必填）', '--json：输出 { ok, out, version, files }'],
    examples: ['extension export --out ~/.local/share/aw-web-feedback-ext --json'],
    exitCodes: EXIT_CODES,
  },
};

function isHelpToken(token) {
  return token === '--help' || token === '-h';
}

function hasHelpFlag(tokens) {
  for (const token of tokens) {
    if (token === '--') break;
    if (isHelpToken(token)) return true;
  }
  return false;
}

function formatHelp(entry) {
  const lines = [entry.summary, '', `用法: ${entry.usage}`];
  if (entry.routes?.length) {
    lines.push('', '子命令:');
    for (const item of entry.routes) lines.push(`  ${item.route}  ${item.summary}`);
  }
  if (entry.options?.length) {
    lines.push('', '选项:');
    for (const option of entry.options) lines.push(`  ${option}`);
  }
  if (entry.examples?.length) {
    lines.push('', '示例:');
    for (const example of entry.examples) lines.push(`  ${example}`);
  }
  lines.push('', '退出码:');
  for (const [code, meaning] of Object.entries(entry.exitCodes)) lines.push(`  ${code}  ${meaning}`);
  return lines.join('\n');
}

function resolveHelpTopic(args) {
  const stop = args.indexOf('--');
  const head = (stop === -1 ? args : args.slice(0, stop)).filter((token) => token !== '--json');
  if (head.length === 0) return null;
  const [first, second, ...tail] = head;
  if (isHelpToken(first)) return HELP.overview;
  if (first === 'receiver' || first === 'extension') {
    if (second === undefined || isHelpToken(second)) return hasHelpFlag(head.slice(1)) ? HELP[first] : null;
    const nested = `${first} ${second}`;
    return routes.has(nested) && hasHelpFlag(tail) ? HELP[nested] : null;
  }
  return routes.has(first) && hasHelpFlag(head.slice(1)) ? HELP[first] : null;
}

const argv = process.argv.slice(2);
let json = argv.includes('--json');
try {
  const helpEntry = resolveHelpTopic(argv);
  if (helpEntry) {
    if (json) console.log(JSON.stringify({ ok: true, ...helpEntry }));
    else console.log(formatHelp(helpEntry));
    process.exitCode = 0;
  } else {
    const [command, ...rest] = argv;
    const nested = command === 'receiver' || command === 'extension';
    const route = nested ? command + ' ' + rest[0] : command;
    const fields = routes.get(route);
    if (!fields) {
      throw new FeedbackError('invalidArguments', '请使用 pack、overlay-path、ingest、receiver start|status|wait|extend|stop 或 extension export。');
    }
    const { values } = parseArgs({
      args: nested ? rest.slice(1) : rest,
      options: { json: { type: 'boolean' }, ...fields },
    });
    json = values.json;
    if (Object.hasOwn(fields, 'out') && !values.out) {
      throw new FeedbackError('invalidArguments', '请用 --out 指定输出路径。');
    }
    const result = await run(route, values);
    if (json) console.log(JSON.stringify({ ok: true, ...result }));
    else console.log(result.previewUrl ?? result.pairCode ?? result.path ?? JSON.stringify(result, null, 2));
  }
} catch (error) {
  const invalidArgs = error.code?.startsWith('ERR_PARSE_ARGS');
  const result = {
    ok: false,
    code: invalidArgs ? 'invalidArguments' : (error.code ?? 'runtimeError'),
    ...error.details,
    message: error.message,
  };
  if (json) console.log(JSON.stringify(result));
  else console.error(result.message);
  process.exitCode = error.exitCode ?? (invalidArgs ? 2 : 1);
}

async function run(route, values) {
  switch (route) {
    case 'pack':
      return packHtml({
        out: values.out,
        input: values.input,
        candidates: values.candidate,
        selectionMode: values['selection-mode'],
        choices: values.choices ?? null,
        revision: values.revision,
        title: values.title,
      });
    case 'overlay-path':
      return overlayInfo();
    case 'receiver start':
      return startReceiver(values.out, {
        idleMs: minutes(values['ttl-minutes'] ?? '60') * 60_000,
        serveFile: values.serve ?? null,
        open: Boolean(values.open),
      });
    case 'receiver status':
      return receiverStatus(values.out);
    case 'receiver wait':
      return waitForBatch(values.out, {
        cursor: values.cursor,
        timeoutMs: values['timeout-ms'] === undefined ? 600_000 : nonNegativeInt(values['timeout-ms'], '--timeout-ms'),
      });
    case 'receiver extend':
      return extendReceiver(values.out, minutes(values.minutes ?? '30'));
    case 'receiver stop':
      return stopReceiver(values.out);
    case 'ingest':
      return ingest(values);
    case 'extension export':
      return exportExtension({ out: values.out });
  }
}

async function ingest(values) {
  if (Boolean(values.stdin) === Boolean(values.file)) {
    throw new FeedbackError('invalidArguments', '请提供 --stdin 或 --file <文件>。');
  }
  const stream = values.stdin ? process.stdin : createReadStream(values.file);
  try {
    return await writeBatch(values.out, await readJson(stream));
  } finally {
    stream.destroy();
  }
}

function minutes(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || !Number.isFinite(number * 60_000)) {
    throw new FeedbackError('invalidArguments', '请输入正数分钟数。');
  }
  return number;
}

function nonNegativeInt(value, flag) {
  if (!/^\d+$/.test(String(value))) {
    throw new FeedbackError('invalidArguments', `${flag} 必须是非负整数。`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new FeedbackError('invalidArguments', `${flag} 必须是非负整数。`);
  }
  return number;
}
