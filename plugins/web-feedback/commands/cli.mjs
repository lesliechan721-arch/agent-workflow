import { createReadStream } from 'node:fs';
import { parseArgs } from 'node:util';
import { exportExtension } from './lib/extension-export.mjs';
import { overlayInfo, packHtml } from './lib/pack.mjs';
import { extendReceiver, receiverStatus, startReceiver, stopReceiver } from './lib/receiver-daemon.mjs';
import { FeedbackError, readJson } from './lib/schema.mjs';
import { writeBatch } from './lib/store.mjs';

const out = { type: 'string' };
const routes = new Map([
  ['pack', {
    out,
    input: { type: 'string' },
    candidate: { type: 'string', multiple: true },
    'selection-mode': { type: 'string' },
    revision: { type: 'string' },
    title: { type: 'string' },
  }],
  ['overlay-path', {}],
  ['ingest', { out, stdin: { type: 'boolean' }, file: { type: 'string' } }],
  ['receiver start', { out, 'ttl-minutes': { type: 'string' } }],
  ['receiver status', { out }],
  ['receiver extend', { out, minutes: { type: 'string' } }],
  ['receiver stop', { out }],
  ['extension export', { out }],
]);

const argv = process.argv.slice(2);
let json = argv.includes('--json');
try {
  const [command, ...rest] = argv;
  const nested = command === 'receiver' || command === 'extension';
  const route = nested ? command + ' ' + rest[0] : command;
  const fields = routes.get(route);
  if (!fields) {
    throw new FeedbackError('invalidArguments', '请使用 pack、overlay-path、ingest、receiver start|status|extend|stop 或 extension export。');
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
  else console.log(result.pairCode ?? result.path ?? JSON.stringify(result, null, 2));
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
        revision: values.revision,
        title: values.title,
      });
    case 'overlay-path':
      return overlayInfo();
    case 'receiver start':
      return startReceiver(values.out, minutes(values['ttl-minutes'] ?? '60') * 60_000);
    case 'receiver status':
      return receiverStatus(values.out);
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
