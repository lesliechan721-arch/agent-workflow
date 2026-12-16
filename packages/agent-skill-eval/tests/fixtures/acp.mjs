#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, mkdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';

if (process.argv.includes('--version')) {
  console.log('fake-1');
  process.exit(0);
}
const [mode, trace] = process.argv.slice(2);
const send = (data) => {
  if (mode === 'acp') process.stdout.write('  \r\n');
  console.log(JSON.stringify({ jsonrpc: '2.0', ...data }));
};
let turn = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (trace) appendFileSync(trace, line + '\n');
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === 'session/new') send({ id, result: { sessionId: 's', models: { currentModelId: 'fake' } } });
  if (method === 'session/set_model') send({ id, result: {} });
  if (method !== 'session/prompt') continue;
  const update = (sessionUpdate, fields) =>
    send({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate, ...fields } } });
  turn++;
  if (mode === 'hang') {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    writeFileSync(trace + '.pid', String(child.pid));
    continue;
  }
  if (mode === 'directories') {
    mkdirSync('new/empty', { recursive: true });
    rmdirSync('old');
  }
  if (mode === 'trial') {
    const env = process.env;
    if (turn === 1) {
      mkdirSync(path.join(env.HOME, '.aw-subagent'));
      writeFileSync(path.join(env.AW_HOME, 'unique'), 'ok', { flag: 'wx' });
      if (
        Object.values(env).includes('HOST_CANARY') ||
        env.GIT_TERMINAL_PROMPT !== '0' ||
        env.AW_NATIVE_TOOL_CONTEXT
      )
        process.exit(2);
      if (trace)
        appendFileSync(
          trace + '.roots',
          JSON.stringify([env.HOME, env.AW_HOME, env.CODEX_HOME, process.cwd()]) + '\n',
        );
    }
    writeFileSync(
      'answer.json',
      JSON.stringify({
        reply: params.prompt[0].text,
        hasSkill: existsSync('.agents/skills/spawn-subagent/SKILL.md'),
      }),
    );
  }
  const call = { toolCallId: 'r', name: 'read_file', args: { Path: '/x/demo/SKILL.md' } };
  if (mode === 'unfinished-read') {
    update('tool_call', { ...call, status: 'in_progress' });
  } else if (mode === 'acp' && turn === 1) {
    update('tool_call', {
      ...call,
      status: 'in_progress',
      args: { Path: '/x/demo/SKILL.md /x/second/SKILL.md' },
    });
    update('tool_call', { ...call, toolCallId: 'bad', args: { Path: '/x/missing/SKILL.md' } });
    update('tool_call_update', { toolCallId: 'bad', status: 'failed' });
    update('tool_call_update', { toolCallId: 'r', status: 'completed' });
  } else if (mode !== 'judge') {
    if (turn === 1) update('tool_call', call);
    update('tool_call_update', { ...call, status: 'completed', rawOutput: 'done' });
  }
  update('usage_update', { usage: { inputTokens: 9 } });
  update('agent_message_chunk', {
    content: {
      type: 'text',
      text:
        mode === 'acp'
          ? '中文\u2028one\u2029two'
          : mode === 'judge'
            ? '{"verdict":"pass","score":1,"evidence":"ok"}'
            : 'next? Bearer secret-long-abcdef',
    },
  });
  send({
    id,
    result: {
      stopReason: 'end_turn',
      usage: { inputTokens: 12, outputTokens: 4, cachedReadTokens: 3, thoughtTokens: 1 },
    },
  });
}
