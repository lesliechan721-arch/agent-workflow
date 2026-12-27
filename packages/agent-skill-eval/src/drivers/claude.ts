import { ensure, EvalError } from '../common.js';
import { isRecord } from '../validate.js';
import type { Channel } from './process.js';

async function frame(pipe: Channel, signal?: AbortSignal) {
  for (;;) {
    const line = await pipe.read();
    if (line === null && signal?.aborted) throw new EvalError('driverClosed', 'Claude initialization aborted.');
    ensure(line !== null, 'Claude initialization EOF');
    if (!line.trim()) continue;
    const message: unknown = JSON.parse(line);
    ensure(isRecord(message), 'Claude initialization frame');
    if (message.type === 'result' && message.is_error === true) {
      // This is a terminal provider failure before admission. End stdin without
      // any evidence and let the CLI flush stderr and its own exit status.
      pipe.write('', true);
      while (await pipe.read() !== null) { /* drain */ }
      throw new EvalError('driverClosed', typeof message.result === 'string' ? message.result : 'Claude startup failed.');
    }
    return message;
  }
}

export async function initializeClaude(pipe: Channel, signal?: AbortSignal) {
  const request_id = 'initialize';
  pipe.write(JSON.stringify({ type: 'control_request', request_id, request: { subtype: 'initialize' } }));
  for (;;) {
    const message = await frame(pipe, signal);
    if (message.type === 'system' && message.subtype !== 'init') continue;
    const reply = message.response;
    ensure(message.type === 'control_response' && isRecord(reply) && reply.request_id === request_id &&
      reply.subtype === 'success' && isRecord(reply.response), 'Claude initialization');
    return reply.response;
  }
}

export function claudeUser(content: string): string {
  return JSON.stringify({ type: 'user', session_id: '', message: { role: 'user', content }, parent_tool_use_id: null });
}

const empty = (value: unknown) => Array.isArray(value) && value.length === 0;

export function verifiedClaudeTools(init: Record<string, unknown>): string[] {
  if (!Array.isArray(init.tools) || init.tools.some(tool => tool !== 'StructuredOutput') ||
      !empty(init.slash_commands ?? []) || !empty(init.commands ?? []))
    throw new EvalError('judgeSafetyInsufficient', 'Unexpected Claude tools or commands. Choose an enforced judge.');
  return init.tools;
}

export async function admitClaude(pipe: Channel, signal?: AbortSignal) {
  try {
    const info = await initializeClaude(pipe, signal);
    if (!empty(info.commands) || !empty(info.slash_commands ?? []))
      throw new EvalError('judgeSafetyInsufficient', 'Unexpected Claude tools or commands. Choose an enforced judge.');
    if (info.tools !== undefined) verifiedClaudeTools(info);
    // Claude Code 2.1.347 lists commands on initialize, but emits system/init only
    // on user input. Whitespace is a local no-op. Drain its zero-turn result so
    // it can never count as a response to the actual candidate.
    pipe.write(claudeUser(' '));
    let tools: string[] | undefined;
    for (;;) {
      const message = await frame(pipe, signal);
      if (message.type === 'result') {
        ensure(tools && message.subtype === 'success' && message.num_turns === 0 && !message.is_error,
          'Claude zero-turn initialization');
        return tools;
      }
      ensure(message.type === 'system', 'Claude startup event');
      if (message.subtype === 'init') tools = verifiedClaudeTools(message);
    }
  } catch (error) {
    if (error instanceof EvalError && (error.code === 'driverClosed' || error.code === 'judgeSafetyInsufficient'))
      throw error;
    if (signal?.aborted) throw new EvalError('driverClosed', 'Claude initialization aborted.');
    throw new EvalError('judgeSafetyInsufficient', 'Cannot verify Claude zero-tool mode. Check CLI support or choose another enforced judge.');
  }
}
