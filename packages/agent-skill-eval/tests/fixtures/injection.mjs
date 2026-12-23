#!/usr/bin/env node
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const driver = path.basename(process.argv[1]);
if (process.argv.includes('--version')) {
  console.log('offline');
  process.exit(0);
}
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const send = value => console.log(JSON.stringify(value));
const location = path.resolve('.agents/skills/demo/SKILL.md');
const file = raw === 'outside' ? path.resolve('../demo/SKILL.md') : location;
const body = raw === 'wrong' ? 'wrong' : 'Real <body>';
const expand = ['$demo expand', '/skill:demo expand', 'outside', 'wrong'].includes(raw);
if (driver === 'codex') {
  send({ type: 'thread.started', thread_id: 'thread' });
  const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '07');
  mkdirSync(dir, { recursive: true });
  const record = (payload, type = 'response_item', id = 'thread') =>
    appendFileSync(path.join(dir, 'rollout-day-' + id + '.jsonl'), JSON.stringify({ type, payload }) + '\n');
  const message = text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const block = '<skill>\n<name>demo</name>\n<path>' + file + '</path>\n---\nname: demo\n---\n' + body + '\n\n</skill>';
  record(message(raw));
  record(message(block), 'response_item', 'other');
  if (expand) record(message(block));
  if (raw === 'tools') {
    for (const [id, name] of [['one', 'assets/a b.png'], ['two', 'missing.png']]) {
      const item = { id, type: 'tool_call', tool: 'view_image' };
      const call_id = 'call-' + id;
      record({ type: 'function_call', name: 'view_image', arguments: JSON.stringify({ path: path.resolve(name) }), call_id });
      if (id === 'one') {
        send({ type: 'item.started', item });
        record({ type: 'item_completed', item: { id: call_id, type: 'ImageView', path: pathToFileURL(name).href } }, 'event_msg');
      } else record({ type: 'function_call_output', call_id, output: 'unable to locate image' });
      send({ type: 'item.completed', item });
    }
    send({ type: 'item.completed', item: { id: 'read', type: 'tool_call', tool: 'skills.read', arguments: { name: 'other' } } });
    const item = { id: 'child', type: 'collab_tool_call', tool: 'spawn_agent', prompt: 'do work',
      receiver_thread_ids: ['worker'], arguments: { role: 'helper' } };
    record({ type: 'function_call', name: 'spawn_agent', call_id: 'function', arguments: '{"role":"helper"}' });
    send({ type: 'item.started', item });
    send({ type: 'item.completed', item: { ...item, agents_states: { worker: { status: 'completed' } } } });
  }
  if (raw === 'unconfirmed') send({ type: 'item.completed', item: { id: 'three', type: 'tool_call', tool: 'view_image' } });
  send({ type: 'item.completed', item: { type: 'agent_message', text: raw } });
  send({ type: 'turn.completed' });
} else if (driver === 'pi') {
  const text = expand ? '<skill name="demo" location="' + file + '">\nReferences are relative to ' +
    path.dirname(file) + '.\n\n' + body + '\n</skill>\n\nexpand' : raw;
  send({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: raw }] } });
  send({ type: 'agent_end' });
} else {
  send({ type: 'system', subtype: 'init', session_id: 'claude' });
  send({ type: 'result', result: raw });
}
