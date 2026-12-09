import { spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';

const settings = JSON.parse(process.env.ACP_TEST_CASE ?? '{}');
const trace = (entry) => appendFileSync(process.env.ACP_TEST_TRACE, JSON.stringify(entry) + '\n');
trace({ kind: 'spawn', args: process.argv.slice(2) });
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const ok = (id, result) => send({ id, result });
const reject = (id, code, message, data) => send({ id, error: { code, message, data } });
const v2 = [2, '2-preview'].includes(settings.version);
const sessionId = 'acp-session-id';
const update = (payload, id = sessionId) => send({ method: 'session/update', params: { sessionId: id, update: payload } });
const state = (name, stopReason, id) => update({ sessionUpdate: 'state_update', state: name, stopReason }, id);
const chunk = (text, id) => update({ sessionUpdate: 'agent_message_chunk', messageId: v2 ? 'agent-message-' + turn : undefined, content: { type: 'text', text } }, id);
const option = (category, currentValue, options) => ({
  [v2 ? 'configId' : 'id']: 'config-' + category,
  name: category,
  type: 'select',
  category,
  currentValue,
  options,
});
const choices = (values) => values.map((value) => ({ value, name: 'Label ' + value }));
const modelChoices = settings.large ? Array.from({ length: 160 }, (_, index) => 'model-' + index)
  : settings.agyModels ? ['gemini-flash', 'gemini-4-neon'] : ['small', 'large'];
const models = {
  currentModelId: modelChoices.at(-1),
  availableModels: modelChoices.map((modelId) => ({ modelId, name: 'Label ' + modelId })),
};
const configOptions = [
  ...(settings.noModels ? [] : [option('model', models.currentModelId, settings.large
    ? [{ groupId: 'all', name: 'All models', options: choices(modelChoices) }]
    : choices(modelChoices))]),
  option('thought_level', 'high', choices(settings.agyModels ? ['low', 'medium', 'high', 'xhigh'] : ['low', 'high'])),
  option('mode', 'worker', choices(['worker', 'reviewer', ...(settings.autoMode ? ['auto'] : [])])),
];
const modes = { currentModeId: 'worker', availableModes: [
  { id: 'worker', name: 'Worker' }, ...(settings.autoMode ? [{ id: 'auto', name: 'Auto' }] : []),
] };
let server;
let promptId;
let permissionId;
let turn = 0;
let pendingTool = Promise.resolve();

function openMcpClient() {
  const child = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let nextId = 0;
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text; });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    const packet = JSON.parse(line);
    const entry = pending.get(packet.id);
    if (!entry) return;
    pending.delete(packet.id);
    if (packet.error) entry.reject(new Error(packet.error.message));
    else entry.resolve(packet.result);
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const close = () => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('close', () => resolve());
    child.stdin.end();
  });
  return {
    async init() {
      const init = await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fake-acp', version: '1.0.0' } });
      if (!init?.capabilities?.tools) throw new Error('Missing MCP tools capability: ' + stderr);
      const list = await call('tools/list', {});
      const names = list.tools.map((tool) => tool.name).sort();
      if (names.join(',') !== 'receive_parent,send_parent') throw new Error('Unexpected MCP tools: ' + names.join(','));
    },
    async tool(name, args = {}) {
      const result = await call('tools/call', { name, arguments: args });
      if (result.isError) throw new Error(result.content?.[0]?.text ?? 'MCP tool error');
      return result.content?.[0]?.text ?? '';
    },
    close,
  };
}

function extractReceivedMessage(output) {
  const match = output.match(/^receive_parent: received\nBEGIN_MESSAGE:([a-f0-9]{8})\n([\s\S]*)\nEND_MESSAGE:\1\n$/u);
  if (!match) throw new Error('Unexpected receive_parent payload: ' + output);
  return match[2];
}

function finish(reason = 'end_turn') {
  if (v2) state('idle', reason);
  else ok(promptId, { stopReason: reason });
}
function finishText() {
  chunk('first ');
  chunk('second');
  finish();
}

async function receive(message) {
  const { id, method, params } = message;
  trace({ kind: 'rpc', ...message });
  if (method === 'initialize') {
    if (settings.hangInitialize) return;
    if (settings.requireV1 && params.protocolVersion !== 1) return reject(id, -32602, 'Unsupported version');
    if (v2) {
      const capabilities = { session: {
        ...(settings.noStdio ? {} : { mcp: { stdio: {} } }),
        ...(settings.canDelete ? { delete: {} } : {}),
        ...(settings.steer ? { steer: {} } : {}),
      } };
      if (settings.version === '2-preview') return ok(id, { protocolVersion: settings.version, agentCapabilities: capabilities });
      return ok(id, { protocolVersion: 2, info: { name: 'fake', version: '1.0.0' }, capabilities });
    }
    return ok(id, {
      protocolVersion: 1, agentCapabilities: {
        loadSession: !settings.noResume,
        sessionCapabilities: { close: {}, ...(settings.canDelete ? { delete: {} } : {}) },
      },
    });
  }
  if (['session/new', 'session/load', 'session/resume'].includes(method)) {
    if (method !== 'session/new' && settings.badResume) return reject(id, -32002, 'Session missing');
    if (settings.rejectWorkspace && params.mcpServers.length) {
      return reject(id, -32602, settings.rejectWorkspace.message ?? 'Invalid cwd /workspace/mcp', settings.rejectWorkspace.data);
    }
    if (settings.rejectMcp && params.mcpServers.length) return reject(id, -32602, 'MCP stdio server unsupported');
    [server] = params.mcpServers;
    if (v2) {
      state('idle', 'cancelled');
      if (settings.resumeActive) {
        state('running');
        setTimeout(() => {
          chunk('work from the previous run');
          trace({ kind: 'previousTurnEnded' });
          state('idle', 'end_turn');
        }, 60);
      }
    } else if (method === 'session/load') {
      chunk('history that must not leak');
      update({
        sessionUpdate: 'tool_call', toolCallId: 'permission-tool',
        _meta: { mcp: { serverName: server?.name, toolName: 'send_parent' } },
      });
    }
    return ok(id, {
      ...(method === 'session/new' ? { sessionId } : {}),
      ...(settings.legacy ? { models, modes } : { configOptions }),
    });
  }
  if (method === 'session/set_config_option') {
    if (settings.rejectConfig === params.configId) return reject(id, -32602, 'Cannot set option');
    const item = configOptions.find((candidate) => (candidate.configId ?? candidate.id) === params.configId);
    if (item && !settings.ignoreConfig) item.currentValue = params.value;
    return ok(id, { configOptions });
  }
  if (method === 'session/set_mode') {
    if (params.modeId === 'auto' && !settings.ignoreMode) {
      update({ sessionUpdate: 'current_mode_update', currentModeId: settings.wrongMode ? 'worker' : 'auto' });
    }
    return ok(id, {});
  }
  if (['session/set_model', 'session/close', 'session/delete'].includes(method)) {
    if (method === 'session/delete' && settings.rejectDelete) return reject(id, -32601, 'delete unsupported');
    return ok(id, {});
  }
  if (method === 'session/prompt') {
    promptId = id;
    turn++;
    if (v2) {
      if (turn === 1 || !settings.steer) state('idle', 'cancelled'); // A repeated snapshot after submission.
      if (!settings.lateAck) ok(id, { messageId: 'user-' + turn });
      if (settings.exitAfterAck) {
        process.exitCode = settings.exitAfterAck;
        input.close();
        process.stdin.destroy();
        return;
      }
      if (settings.earlyIdle) await new Promise((resolve) => setTimeout(resolve, 30));
      state('running');
      chunk('foreign output', 'foreign-session');
    }
    if (settings.stuckChild) {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: ['ignore', 'inherit', 'ignore'] });
      trace({ kind: 'descendant', pid: child.pid });
      child.unref();
    }
    if (settings.rejectSecondTurnAfterModeUpdate && turn === 2) {
      update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
      reject(id, -32602, 'Prompt rejected');
      return;
    }
    if (settings.emptySecondTurn && turn === 2) {
      finish();
      return;
    }
    if (settings.stop) return;
    if (settings.permission) {
      const expected = server?.name;
      const origin = { serverName: settings.permission === 'foreignServer' ? 'other_server' : expected, toolName: 'send_parent' };
      const call = {
        toolCallId: 'permission-tool', title: `mcp__${expected}__send_parent`,
        ...(settings.namedTool
          ? { name: `mcp_${expected}_${settings.namedTool.tool ?? 'send_parent'}`, kind: settings.namedTool.kind ?? 'other',
            ...(settings.namedTool.source ? { source: settings.namedTool.source } : {}) }
          : settings.permission === 'title' ? {} : { _meta: { mcp: origin } }),
      };
      if (!v2 && !['history', 'requestOnly'].includes(settings.permission)) {
        update({ sessionUpdate: 'tool_call', ...call });
        if (settings.namedTool?.update) {
          update({ sessionUpdate: 'tool_call_update', ...call, ...settings.namedTool.update });
        }
      }
      const requestCall = { ...call, ...settings.namedTool?.request };
      permissionId = 'permission-' + turn;
      send({
        id: permissionId, method: 'session/request_permission',
        params: {
          sessionId: settings.permission === 'foreignSession' ? 'foreign-session' : sessionId,
          ...(v2 ? { subject: { type: 'tool_call', toolCall: requestCall } } : { toolCall: requestCall }),
          options: [
            { kind: 'allow_always', optionId: 'persist' },
            ...(settings.permission === 'always' ? [] : [{ kind: 'allow_once', optionId: 'once' }]),
            { kind: 'reject_once', optionId: 'reject' },
          ],
        },
      });
      return;
    }
    if (settings.bridge && turn === 1) {
      const mcp = openMcpClient();
      const work = (async () => {
        try {
          await mcp.init();
          if (settings.bridge === 'receive') {
            const pending = mcp.tool('receive_parent', {});
            await mcp.tool('send_parent', { text: 'blocked on the parent' });
            const received = extractReceivedMessage(await pending);
            chunk(received);
            return finish();
          }
          await mcp.tool('send_parent', { text: 'blocked on the parent' });
          if (settings.bridge === 'passive') {
            const flag = path.join(path.dirname(process.env.ACP_TEST_TRACE), 'finish-turn-1.flag');
            while (!existsSync(flag)) await delay(5);
            chunk('initial work\n');
            finish();
          }
        } finally {
          await mcp.close();
        }
      })();
      pendingTool = work;
      await work;
      return;
    }
    if (turn > 1) {
      await pendingTool;
      if (settings.secondTurnEvidence === 'update') {
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hidden reasoning' } });
      } else if (settings.secondTurnEvidence === 'permission') {
        send({
          id: 'second-turn-permission', method: 'session/request_permission',
          params: { sessionId, options: [{ kind: 'allow_once', optionId: 'once' }] },
        });
      }
      if (['bridge', 'receive'].includes(settings.secondTurnEvidence)) {
        const mcp = openMcpClient();
        try {
          await mcp.init();
          if (settings.secondTurnEvidence === 'bridge') await mcp.tool('send_parent', { text: 'Question from turn two' });
          chunk(extractReceivedMessage(await mcp.tool('receive_parent', {})));
        } finally {
          await mcp.close();
        }
        return finish();
      }
      if (settings.secondTurnEvidence) {
        const flag = path.join(path.dirname(process.env.ACP_TEST_TRACE), 'finish-turn-2.flag');
        while (!existsSync(flag)) await delay(5);
      }
      chunk(params.prompt[0].text);
      return finish();
    }
    if (settings.streaming) {
      chunk('draft ');
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hidden reasoning' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'stream-tool', content: { type: 'text', text: 'hidden tool output' } });
      chunk('text');
      const release = path.join(path.dirname(process.env.ACP_TEST_TRACE), 'release-draft.flag');
      while (!existsSync(release)) await delay(10);
      update({ sessionUpdate: 'agent_message', messageId: v2 ? 'agent-message-' + turn : undefined, content: { type: 'text', text: 'final message' } });
      finish();
    } else finishText();
    if (v2 && settings.lateAck) ok(id, { messageId: 'user-' + turn });
    return;
  }
  if (method === 'session/cancel') {
    if (settings.stop === 'ignore') return;
    return finish(settings.stop === 'unconfirmed' ? 'end_turn' : 'cancelled');
  }
  if (method === '_finish') return finishText();
  if (id === permissionId && !method) {
    if (message.result?.outcome?.optionId === 'once' || message.result?.outcome?.optionId === 'persist') finishText();
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  Promise.resolve(receive(JSON.parse(line))).catch((error) => {
    trace({ kind: 'fixtureError', code: error.code, message: error.message });
    process.exitCode = 91;
    input.close();
    process.stdin.destroy();
  });
});
input.on('close', () => {
  trace({ kind: 'stdinClosed' });
  process.exitCode = settings.exitCode ?? process.exitCode ?? 0;
  if (settings.exitDelayMs) setTimeout(() => {}, settings.exitDelayMs);
});
