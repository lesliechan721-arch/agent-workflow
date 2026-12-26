#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync, existsSync, mkdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';

if (process.argv.includes('--version')) {
  console.log('fake-1');
  process.exit(0);
}
const bin = process.argv[1];
const name = path.basename(bin);
const [mode, trace] = name === 'agy' ? [existsSync(bin + '.mode') ? readFileSync(bin + '.mode', 'utf8') : 'acp']
  : process.argv[2] === '--acp' ? ['copilot'] : process.argv.slice(2);
if (['agy', 'opencode', 'copilot', 'custom.mjs'].includes(name)) {
  const home = process.env.HOME;
  const read = file => existsSync(file) ? readFileSync(file, 'utf8') : null;
  const gemini = path.join(home, '.gemini');
  writeFileSync(bin + '.request', JSON.stringify({
    args: process.argv.slice(2), home, pid: process.pid,
    ...(name === 'agy' && {
      settings: read(path.join(gemini, 'antigravity-cli/settings.json')),
      agent: read(path.join(gemini, 'config/agents/aw-eval-judge.md')),
      tokenIntact: read(path.join(gemini, 'antigravity-cli/antigravity-oauth-token')) === 'fixture-oauth-token',
    }),
  }));
}
const send = (data) => {
  if (mode === 'acp') process.stdout.write('  \r\n');
  console.log(JSON.stringify({ jsonrpc: '2.0', ...data }));
};
const update = (sessionUpdate, fields, sessionId = 's') =>
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } } });
let turn = 0;
let probePrompt;
for await (const line of createInterface({ input: process.stdin })) {
  let { id, method, params, result } = JSON.parse(line);
  if (mode === 'probe' || mode === 'deny') {
    const permission = kind => send({
      id: kind, method: 'session/request_permission',
      params: { sessionId: 's', toolCall: { toolCallId: kind, kind },
        options: [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' }] },
    });
    if (method === 'session/prompt') {
      probePrompt = id;
      permission('edit');
      continue;
    }
    if (id === 'edit') {
      if (result.outcome.outcome !== 'cancelled') process.exit(7);
      permission('read');
      continue;
    }
    if (id === 'read') {
      if (mode === 'deny') {
        appendFileSync(trace, line + '\n');
        send({ id: probePrompt, result: { stopReason: 'end_turn' } });
        continue;
      }
      if (result.outcome.outcome !== 'selected' || result.outcome.optionId !== 'once') process.exit(8);
      id = probePrompt;
      method = 'session/prompt';
    }
  }
  if (trace) appendFileSync(trace, line + '\n');
  if (mode === 'long-failure' && method === 'session/prompt') {
    const message = 'rejected\n   by provider ' + 'x'.repeat(320) + ' token=' + 'literal-sensitive'.repeat(50) + ' ' + 'y'.repeat(300);
    send({ id, error: { code: -32000, message } });
    continue;
  }
  if (mode === 'fail-' + method || mode === 'early-exit') {
    console.error('provider refused token=stderr-canary');
    if (mode === 'early-exit') process.exit(5);
    send({ id, error: { code: -32000, message: 'RPC denied password=rpc-canary' } });
    continue;
  }
  if (mode === 'compare-foreign' && method === 'session/set_model') {
    update('tool_call', { toolCallId: 'foreign', kind: 'read' }, 'other');
  }
  if (mode === 'tool-' + method) {
    if (method === 'session/set_model') update('tool_call_update', {}, null);
    else update('tool_call', { toolCallId: 'early', kind: 'read' });
  }
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === 'session/new') {
    const configOptions = [{ category: 'thought_level', id: 'effort', currentValue: 'low' }];
    if (mode === 'switch') configOptions.length = 0;
    if (mode === 'switch' || mode.includes('config_option'))
      configOptions.push({ category: 'model', id: 'llm', currentValue: 'fake' });
    send({ id, result: { sessionId: 's', models: { currentModelId: 'fake' }, configOptions } });
  }
  if (method === 'session/set_model')
    send({ id, result: mode === 'confirm-model' ? { modelId: 'reported' } : {} });
  if (method === 'session/set_config_option' && mode === 'switch') {
    if (params.configId === 'llm') send({ id, result: { configOptions: [
      { id: 'new-effort', category: 'thought_level', currentValue: 'low' },
    ] } });
    else if (params.configId === 'new-effort' && params.value === 'high') send({ id, result: {} });
    else process.exit(9);
    continue;
  }
  if (method === 'session/set_config_option')
    send({ id, result: mode === 'confirm-config_option'
      ? { configOptions: [
          { id: 'llm', category: 'model', currentValue: 'reported' },
          { id: 'effort', category: 'thought_level', currentValue: params.configId === 'effort' ? params.value : 'low' },
        ] } : {} });
  if (method !== 'session/prompt') continue;
  turn++;
  if (mode === 'acp' && params.prompt[0].text !== 'go' && params.prompt[0].text !== 'again') {
    const text = params.prompt[0].text;
    if (text.startsWith('/demo ') && existsSync('.agents/skills/demo/SKILL.md'))
      update('tool_call', { toolCallId: 's', status: 'completed', rawInput: { skill: 'demo' } });
    update('agent_message_chunk', { content: { type: 'text', text } });
    send({ id, result: { stopReason: 'end_turn' } });
    continue;
  }
  if (mode.startsWith('probe')) {
    const marker = readFileSync('probe.txt', 'utf8');
    update('tool_call', { toolCallId: 'read', kind: 'read', args: { path: 'probe.txt' } });
    const failed = mode === 'probe-error' || mode === 'probe-write';
    update('tool_call_update', { toolCallId: 'read', status: failed ? 'failed' : 'completed' });
    if (mode === 'probe-write') {
      writeFileSync('scratch.txt', 'ok');
      update('tool_call', { toolCallId: 'write', name: 'file_change', status: 'completed' });
    }
    if (mode === 'probe-create') writeFileSync('scratch.txt', 'ok');
    if (mode === 'probe-modify') writeFileSync('probe.txt', 'altered');
    if (mode === 'probe-delete') unlinkSync('probe.txt');
    update('agent_message_chunk', { content: { type: 'text', text: mode === 'probe-extra' ? 'reply ' + marker : marker } });
    send({ id, result: { stopReason: 'end_turn' } });
    continue;
  }
  if (mode === 'recover' && params.prompt[0].text === 'fail' && !existsSync(trace + '.fixed')) {
    send({ id, error: { code: -32000, message: 'HTTP 401 token=rpc-canary' } });
    continue;
  }
  if (mode === 'hang') {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    writeFileSync(trace + '.pid', String(child.pid));
    continue;
  }
  if (mode === 'git') {
    const actions = {
      commit: ['-c', 'user.name=Trial', '-c', 'user.email=trial@example.invalid', 'commit', '-m', 'change'],
      restore: ['restore', 'dirty file'],
      reset: ['reset', 'HEAD', 'staged'],
      chmod: ['add', '--chmod=+x', 'staged'],
      branch: ['switch', '-c', 'other'],
      worktree: ['worktree', 'add', '--detach', '../other'],
      status: ['status'],
    };
    const git = (...args) => execFileSync('git', ['-c', 'core.longpaths=true', '-c', 'core.hooksPath=/dev/null', ...args]);
    const action = params.prompt[0].text;
    // Match a filemode-insensitive filesystem so only indexMode changes, even on POSIX.
    if (action === 'chmod') git('config', 'core.filemode', 'false');
    git(...actions[action]);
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
  if (mode.endsWith('-blank')) {
    update('tool_call', { toolCallId: 'r', kind: 'read', title: 'Read', rawInput: { name: '' }, status: 'completed' });
  } else if (mode.endsWith('-noid')) {
    update('tool_call', { kind: 'read', title: 'Read', status: 'completed' });
  } else if (mode === 'variants') {
    for (const [toolCallId, fields] of Object.entries([
      { rawInput: { skill: 'org:unnamed' }, title: 'Load skill' },
      { name: 'skill', rawInput: { id: 'by-id' } },
      { name: 'skill', rawInput: { name: 'by-name' } },
      { name: 'read', rawInput: { filePath: '/x/by-path/SKILL.md' } },
      { name: '', rawInput: { name: '', filePath: '/x/by-kind/SKILL.md' }, kind: 'read' },
    ])) update('tool_call', { toolCallId, ...fields, status: 'completed' });
    update('usage_update', { cost: JSON.parse(params.prompt[0].text) });
  } else if (mode === 'compound') {
    for (const [toolCallId, { command, output }] of Object.entries(JSON.parse(params.prompt[0].text))) {
      update('tool_call', { toolCallId, name: 'bash', args: { command } });
      update('tool_call_update', {
        toolCallId, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: output } }],
      });
    }
  } else if (mode === 'unfinished-read') {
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
  } else if (mode !== 'judge' && mode !== 'compare' && mode !== 'compare-foreign' && !mode.startsWith('tool-')) {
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
          : mode.startsWith('judge')
            ? '{"verdict":"pass","score":1,"evidence":"ok"}'
            : mode.startsWith('compare')
              ? '{"winner":"tie","rationale":"equal","keyDifferences":[]}'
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
