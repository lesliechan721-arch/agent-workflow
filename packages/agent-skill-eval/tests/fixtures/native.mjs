#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const id = path.basename(process.argv[1]);
if (args.includes('--version')) {
  console.log('replay');
  process.exit(0);
}
const schema = args.includes('--output-schema')
  ? JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'))
  : args.includes('--json-schema') ? JSON.parse(args[args.indexOf('--json-schema') + 1]) : undefined;
let prompt = '';
const file = process.argv[1];
if (id === 'claude' && args.includes('--tools')) {
  process.stdin.on('data', chunk => appendFileSync(file + '.stdin', chunk));
}
if (id === 'claude' && args.includes('--input-format')) {
  const mode = existsSync(file + '.mode') ? readFileSync(file + '.mode', 'utf8') : '';
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    if (frame.type === 'control_request' && frame.request.subtype === 'initialize') {
      console.log(JSON.stringify({ type: 'control_response', response: {
        request_id: frame.request_id, subtype: 'success', response: { commands: mode === 'commands' ? ['skill'] : [] },
      } }));
    } else if (frame.type === 'user' && frame.message.role === 'user') {
      if (frame.message.content.trim()) prompt = frame.message.content;
      else {
        const tools = mode === 'missing' ? undefined : mode === 'extra' ? ['StructuredOutput', 'Read'] : ['StructuredOutput'];
        console.log(JSON.stringify({ type: 'system', subtype: 'init', tools, session_id: 'c', slash_commands: [] }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 0, result: 'Blank prompt' }));
      }
    } else process.exit(5);
  }
} else for await (const chunk of process.stdin) prompt += chunk;
writeFileSync(file + '.request', JSON.stringify({ args, prompt, schema }));
const send = (x) => console.log(JSON.stringify(x).replace('{"type"', '{\r"type"'));
const final =
  prompt === 'go'
    ? '中文\u2028one\u2029two'
    : prompt.includes('invalid')
      ? 'broken output'
      : '{"verdict":"pass","score":1,"evidence":"yes"}';
const command = 'cat /x/demo/SKILL.md /x/second/SKILL.md /x/demo/SKILL.md';
if (id === 'codex') {
  send({ type: 'thread.started', thread_id: 'tid' });
  if (prompt === 'overlap' || prompt === 'standalone') {
    const tool = (id, tool, args) => send({ type: 'item.completed', item: { id, type: 'tool_call', tool, arguments: args } });
    tool('placeholder', 'exec');
    if (prompt === 'overlap') {
      send({ type: 'item.completed', item: {
        id: 'cmd', type: 'command_execution', command: "cat 'a b.txt' file.md; sed -n '1,3p' file.md", exit_code: 0,
      } });
      tool('empty', 'exec', {});
      tool('shared', 'exec', {});
      send({ type: 'item.completed', item: { id: 'shared', type: 'command_execution', command: 'ls', exit_code: 0 } });
      tool('actual', 'exec', { command: 'pwd' });
      tool('read', 'Read', { file_path: 'file.md' });
      tool('other', 'read_file', { path: process.env.OPENAI_API_KEY + '/private' });
      tool('img', 'view_image', { path: 'sample.png' });
      tool('skill', 'skills.read', { name: 'demo' });
    }
  } else if (prompt === 'compound-tail') {
    for (const [id, file] of [['real', '.agents/skills/demo/SKILL.md'], ['other', 'sample/SKILL.md']]) {
      send({
        type: 'item.completed',
        item: {
          id, type: 'command_execution', command: 'cat ' + file + '; cat absent.txt',
          aggregated_output: readFileSync(file, 'utf8') + 'cat: absent.txt: No such file or directory\n',
          exit_code: 1,
        },
      });
    }
  } else if (prompt === 'compound-echo') {
    send({
      type: 'item.completed',
      item: {
        id: 'e1',
        type: 'command_execution',
        command: "cat /x/demo/SKILL.md && echo 'example; cat /x/second/SKILL.md'",
        exit_code: 0,
      },
    });
  } else if (prompt === 'abs-cat') {
    send({
      type: 'item.completed',
      item: {
        id: 'e2',
        type: 'command_execution',
        command: '/bin/cat /x/demo/SKILL.md /x/other/SKILL.md',
        exit_code: 0,
      },
    });
  } else if (prompt === 'unfinished-read') {
    send({
      type: 'item.started',
      item: { id: 'u1', type: 'command_execution', command: 'cat /x/demo/SKILL.md' },
    });
  } else if (prompt === 'multi-message') {
    send({ type: 'item.completed', item: { type: 'agent_message', text: 'PR preview: src/timeout.js 5000->15000' } });
    send({ type: 'item.completed', item: { id: 'm1', type: 'tool_call', tool: 'request_user_input_async', arguments: {} } });
    send({ type: 'item.completed', item: { type: 'agent_message', text: 'Waiting for confirmation.' } });
    send({ type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 10 } });
    process.exit(0);
  } else if (!args.includes('--output-schema')) {
    const item = { id: 'bad', type: 'command_execution', command: 'cat /x/missing/SKILL.md' };
    send({ type: 'item.started', item });
    send({ type: 'item.completed', item: { ...item, exit_code: 1 } });
    send({ type: 'item.completed', item: { id: 'a', type: 'command_execution', command, exit_code: 0 } });
  }
  send({ type: 'item.completed', item: { type: 'agent_message', text: final } });
  send({ type: 'turn.completed', usage: { input_tokens: 712, cached_input_tokens: 700, output_tokens: 4 } });
} else if (id === 'pi') {
  send({ type: 'session', id: 'p' });
  if (!args.includes('--no-tools')) {
    for (const [toolCallId, path] of [
      ['bad', '/x/missing/SKILL.md'],
      ['a', '/x/demo/SKILL.md /x/second/SKILL.md'],
    ]) {
      send({ type: 'tool_execution_start', toolCallId, toolName: 'read', args: { path } });
      send({ type: 'tool_execution_end', toolCallId, toolName: 'read', isError: toolCallId === 'bad' });
    }
  }
  send({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: final }], usage: { input: 12, output: 4 } },
  });
  send({ type: 'agent_end' });
} else {
  send({
    type: 'system',
    subtype: 'init',
    session_id: 'c',
    tools: prompt.includes('unexpected-tool') ? ['Read'] : ['StructuredOutput'],
  });
  if (!args.includes('--tools')) {
    send({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'bad', name: 'Read', input: { file_path: '/x/missing/SKILL.md' } },
          { type: 'tool_use', id: 'a', name: 'Skill', input: { skill: 'demo' } },
          { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'cat /x/second/SKILL.md' } },
        ],
      },
    });
    send({
      type: 'user',
      message: {
        content: ['a', 'bad', 'b'].map((tool_use_id) => ({
          type: 'tool_result',
          tool_use_id,
          is_error: tool_use_id === 'bad',
        })),
      },
    });
  }
  send({
    type: 'result',
    result: final,
    structured_output: final.startsWith('{') ? JSON.parse(final) : undefined,
    usage: { input_tokens: 12, output_tokens: 4 },
  });
}
