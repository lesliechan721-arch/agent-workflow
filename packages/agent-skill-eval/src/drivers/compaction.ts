import { randomUUID } from 'node:crypto';
import { EvalError } from '../common.js';
import type { EvalDriverEvent, Usage } from '../types.js';
import { isRecord, nonNegativeNumber } from '../validate.js';
import { usage } from './events.js';
import type { Channel } from './process.js';

type Completion = { preTokens?: number; postTokens?: number; tokens?: Usage };

function failed(): never {
  // Protocol frames can contain credentials and the entire compacted context.
  throw new EvalError('compactionFailed', 'Could not verify compaction. Check session size and driver support.');
}

async function read(pipe: Channel): Promise<Record<string, unknown>> {
  for (;;) {
    const line = await pipe.read();
    if (line === null) failed();
    if (!line.trim()) continue;
    const frame: unknown = JSON.parse(line);
    if (!isRecord(frame)) failed();
    return frame;
  }
}

async function codex(pipe: Channel, threadId: string): Promise<Completion> {
  async function request(id: number, method: string, params: object) {
    pipe.write(JSON.stringify({ id, method, params }));
    for (;;) {
      const frame = await read(pipe);
      if (frame.id === undefined) continue;
      if (frame.id !== id || frame.error || !isRecord(frame.result)) failed();
      return frame.result;
    }
  }
  await request(1, 'initialize', { clientInfo: { name: 'aw-skill-eval', version: '1' } });
  pipe.write(JSON.stringify({ method: 'initialized' }));
  const { thread } = await request(2, 'thread/resume', { threadId });
  if (!isRecord(thread) || thread.id !== threadId) failed();
  pipe.write(JSON.stringify({ id: 3, method: 'thread/compact/start', params: { threadId } }));

  // Notifications can race the response. Require all three on this fresh connection.
  let accepted = false;
  let itemTurn: string | undefined;
  let completedTurn: string | undefined;
  const tokens = new Map<string, Usage>();
  while (!accepted || !itemTurn || !completedTurn) {
    const { id, error, result, method, params } = await read(pipe);
    if (id !== undefined) {
      if (id !== 3 || error || !isRecord(result)) failed();
      accepted = true;
      continue;
    }
    if (!isRecord(params) || params.threadId !== threadId) continue;
    const { item, turn, turnId, tokenUsage } = params;
    if (method === 'item/completed' && isRecord(item) && item.type === 'contextCompaction') {
      if (typeof turnId !== 'string' || !turnId || itemTurn) failed();
      itemTurn = turnId;
    } else if (method === 'turn/completed') {
      if (!isRecord(turn) || turn.status !== 'completed' || typeof turn.id !== 'string' || !turn.id || completedTurn) failed();
      completedTurn = turn.id;
    } else if (method === 'thread/tokenUsage/updated' && typeof turnId === 'string' &&
      isRecord(tokenUsage) && isRecord(tokenUsage.last)) {
      const last = tokenUsage.last;
      tokens.set(turnId, usage({
        input_tokens: last.inputTokens, cached_input_tokens: last.cachedInputTokens,
        output_tokens: last.outputTokens, reasoning_output_tokens: last.reasoningOutputTokens,
      }, 'codex'));
    }
  }
  if (itemTurn !== completedTurn) failed();
  return { tokens: tokens.get(itemTurn) };
}

async function claude(pipe: Channel, sessionId: string): Promise<Completion> {
  pipe.write('/compact', true);
  let boundary: Completion | undefined;
  for (;;) {
    const frame = await read(pipe);
    if (frame.type === 'system' && frame.subtype === 'compact_boundary') {
      if (frame.session_id !== sessionId) failed();
      const meta = frame.compact_metadata;
      boundary = {};
      if (isRecord(meta)) {
        if (nonNegativeNumber(meta.pre_tokens)) boundary.preTokens = meta.pre_tokens;
        if (nonNegativeNumber(meta.post_tokens)) boundary.postTokens = meta.post_tokens;
      }
    }
    if (frame.type === 'result') {
      if (!boundary || frame.session_id !== sessionId || frame.subtype !== 'success' || frame.is_error) failed();
      return { ...boundary, tokens: usage({
        ...(isRecord(frame.usage) ? frame.usage : {}), total_cost_usd: frame.total_cost_usd,
      }, 'claude') };
    }
  }
}

async function pi(pipe: Channel): Promise<Completion> {
  const id = randomUUID();
  pipe.write(JSON.stringify({ id, type: 'compact' }));
  let ended = false;
  let accepted = false;
  let tokens: Usage | undefined;
  while (!ended || !accepted) {
    const frame = await read(pipe);
    if (frame.type === 'compaction_end') {
      if (frame.reason !== 'manual' || frame.aborted || frame.errorMessage) failed();
      ended = true;
      if (isRecord(frame.usage)) tokens = usage(frame.usage, 'pi');
    } else if (frame.type === 'response') {
      if (frame.command !== 'compact' || frame.id !== id || frame.success !== true) failed();
      accepted = true;
    }
  }
  return { tokens };
}

export async function compactSession(
  driver: 'codex' | 'claude' | 'pi', pipe: Channel, sessionId: string, turnIndex: number,
): Promise<EvalDriverEvent[]> {
  const { tokens, ...metadata } = await (driver === 'codex' ? codex(pipe, sessionId)
    : driver === 'claude' ? claude(pipe, sessionId) : pi(pipe));
  const events: EvalDriverEvent[] = [];
  if (tokens && Object.keys(tokens).length) events.push({ type: 'usage', ...tokens });
  events.push({ type: 'compaction', turnIndex, trigger: 'explicit', ...metadata });
  return events;
}
