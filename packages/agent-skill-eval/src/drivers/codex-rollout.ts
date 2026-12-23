import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPathInside, safePath, walk } from '../common.js';
import type { EvalDriverEvent, EvalSessionRequest } from '../types.js';
import { nativeSkill } from './events.js';

type Call = Extract<EvalDriverEvent, { type: 'tool_call' }>;
type Evidence = { name: string; input?: Record<string, unknown>; isError?: boolean };

function workspacePath(cwd: string, value: unknown) {
  if (typeof value !== 'string' || !value) return;
  let file: string;
  try {
    file = value.startsWith('file:') ? fileURLToPath(value) : path.resolve(cwd, value);
  } catch {
    return;
  }
  if (isPathInside(cwd, file, { allowEqual: false })) return path.relative(cwd, file).split(path.sep).join('/');
}

async function positions(root: string) {
  const sizes = new Map<string, number>();
  await walk(root, async (name, directory) => {
    if (directory || !/^rollout-.*\.jsonl$/.test(path.basename(name))) return;
    const file = path.join(root, name);
    sizes.set(file, (await fs.stat(file)).size);
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  return sizes;
}

// Stdout item IDs and Responses call IDs are distinct. Match calls of the same
// tool in order only when the two streams agree on the number of calls.
function enrich(events: EvalDriverEvent[], evidence: Map<string, Evidence>) {
  const calls = events.filter((e): e is Call => e.type === 'tool_call');
  const byId = new Map<string, Evidence>();
  for (const name of new Set(calls.map(c => c.name))) {
    const items = calls.filter(c => c.name === name);
    const recorded = [...evidence.values()].filter(c => c.name === name);
    if (items.length !== recorded.length) continue;
    for (const [i, item] of items.entries()) {
      const record = recorded[i];
      if (record.input) item.input = record.input;
      byId.set(item.callId, record);
    }
  }
  for (const event of events) {
    if (event.type !== 'tool_result' || event.name !== 'view_image') continue;
    const record = byId.get(event.callId);
    if (record?.input?.path) event.output = { path: record.input.path };
    // item.completed alone is also emitted when an image could not be opened.
    if (!event.isError && record?.isError !== undefined) event.isError = record.isError;
  }
}

export async function openRollout(home: string, request: EvalSessionRequest) {
  const root = await safePath(home, 'sessions');
  let offsets = await positions(root);
  return async (
    sessionId: string | null, turnIndex: number, input: string, events: EvalDriverEvent[], builtins: Set<string>,
  ) => {
    const current = await positions(root);
    const files = [...current].filter(([file, size]) => size > (offsets.get(file) ?? 0) &&
      (!sessionId || file.endsWith('-' + sessionId + '.jsonl')));
    const loads: EvalDriverEvent[] = [];
    const evidence = new Map<string, Evidence>();
    const start = files.length === 1 ? offsets.get(files[0][0]) ?? 0 : 0;
    offsets = current;
    if (files.length !== 1) return loads;
    const [file, size] = files[0];
    const handle = await fs.open(file, 'r');
    try {
      for await (const line of handle.readLines({ start, end: size - 1, autoClose: false })) {
        if (!line.trim()) continue;
        const { type, payload } = JSON.parse(line);
        if (type === 'event_msg' && payload?.type === 'item_completed' && payload.item?.type === 'ImageView') {
          const { id, path: url } = payload.item;
          const file = workspacePath(request.cwd, url);
          if (file) evidence.set(id, { name: 'view_image', input: { path: file }, isError: false });
        }
        if (type !== 'response_item' || !payload) continue;
        if (payload.type === 'message' && payload.role === 'user' && Array.isArray(payload.content)) {
          const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
          for (const [i, block] of payload.content.entries()) {
            if (block?.type !== 'input_text' || (kinds && kinds[i] !== 'skills.selected_skill_instructions')) continue;
            const load = nativeSkill('codex', block.text, input, request, turnIndex);
            if (load) loads.push(load);
          }
        }
        if (payload.type === 'function_call' && builtins.has(payload.name)) {
          let args = payload.arguments;
          if (typeof args === 'string') {
            try {
              args = JSON.parse(args);
            } catch {
              args = undefined;
            }
          }
          if (!args || typeof args !== 'object' || Array.isArray(args)) args = undefined;
          const file = workspacePath(request.cwd, args?.path);
          evidence.set(payload.call_id, { name: payload.name, input: file ? { ...args, path: file } : args });
        }
        if (payload.type === 'function_call_output') {
          const call = evidence.get(payload.call_id);
          if (call?.name === 'view_image' && call.isError === undefined)
            call.isError = !Array.isArray(payload.output) ||
              !payload.output.some((x: { type?: string }) => x?.type === 'input_image');
        }
      }
    } finally {
      await handle.close();
    }
    enrich(events, evidence);
    return loads;
  };
}
