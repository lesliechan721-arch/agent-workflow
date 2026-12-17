import { resolveAcpPreset } from '../validate.js';
import { ensure, EvalError } from '../common.js';
import type { EvalDriverEvent, EvalSession, EvalSessionRequest } from '../types.js';
import { connect } from './process.js';
import { pendingSkills, usage } from './events.js';

// A session has exactly one outstanding client request. Server requests
// (permissions in particular) may interleave with its notifications.
export async function acpSession(
  request: EvalSessionRequest,
  onOpened?: (data: unknown) => void,
): Promise<EvalSession> {
  const custom = resolveAcpPreset(request) === 'custom';
  ensure(!custom || request.acpCommand?.length, 'custom ACP command');
  const channel = await connect(
    [...(custom ? request.acpCommand! : ['agy', 'acp']), ...(request.extraArgs ?? [])],
    request,
  );
  let serial = 0;
  let turnIndex = 0;
  const send = (message: object) => channel.write(JSON.stringify({ jsonrpc: '2.0', ...message }));
  async function* exchange(method: string, params: object) {
    const id = ++serial;
    send({ id, method, params });
    for (;;) {
      const line = await channel.read();
      if (line === null) throw new EvalError('acpClosed');
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      ensure(msg?.jsonrpc === '2.0', 'ACP envelope');
      if (msg.method && msg.id !== undefined) {
        if (msg.method === 'session/request_permission') {
          const option =
            request.permissionMode === 'auto' && request.toolPolicy !== 'acp-deny-all'
              ? msg.params.options?.find((o: { kind: string }) => o.kind === 'allow_once')
              : undefined;
          send({
            id: msg.id,
            result: {
              outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' },
            },
          });
        } else send({ id: msg.id, error: { code: -32601, message: 'Unsupported method' } });
      } else if (msg.method === 'session/update') {
        yield { update: msg.params.update, session: msg.params.sessionId };
      } else if (msg.id === id) {
        if (msg.error || !msg.result) throw new EvalError('acpRequestFailed', method);
        yield { result: msg.result };
        return;
      }
    }
  }
  async function rpc(method: string, params: object) {
    for await (const msg of exchange(method, params)) if (msg.result) return msg.result;
  }
  try {
    const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    ensure(init.protocolVersion === 1, 'ACP version');
    const opened = await rpc('session/new', { cwd: request.cwd, mcpServers: [] });
    const sessionId = opened.sessionId;
    ensure(typeof sessionId === 'string' && sessionId, 'ACP sessionId');
    onOpened?.(opened);
    let model = opened.models?.currentModelId ?? null;
    for (const [category, value] of [
      ['model', request.model],
      ['thought_level', request.effort],
    ]) {
      const option = opened.configOptions?.find((o: { category: string }) => o.category === category);
      if (category === 'model') model = option?.currentValue ?? model;
      if (!value || option?.currentValue === value || (category === 'model' && model === value)) continue;
      if (option) await rpc('session/set_config_option', { sessionId, configId: option.id, value });
      else if (category === 'model') await rpc('session/set_model', { sessionId, modelId: value });
      else throw new EvalError('unsupportedEffort');
      if (category === 'model') model = value;
    }
    const interrupt = async () => {
      try {
        send({ method: 'session/cancel', params: { sessionId } });
      } finally {
        await channel.close();
      }
    };
    return {
      sessionId,
      runtimeCapabilities: {
        actualIsolation: custom ? 'host-shared' : 'strict',
        actualJudgeSafety: 'advisory',
        readonlyFsEnforced: 'none',
        toolTrace: 'complete',
        skillLoadObservability: 'complete',
        model,
      },
      async *sendTurn(input, options): AsyncGenerator<EvalDriverEvent> {
        const abort = () => {
          void channel.close();
        };
        options?.signal?.throwIfAborted();
        options?.signal?.addEventListener('abort', abort, { once: true });
        try {
          turnIndex++;
          let finalText = '';
          let complete = true;
          let tokens = {};
          const calls = new Map<string, string>();
          const skills = pendingSkills(turnIndex);
          for await (const { update: u, session, result } of exchange('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: input }],
          })) {
            if (result) {
              yield { type: 'usage', ...tokens, ...usage(result.usage) };
              const stopReason =
                result.stopReason === 'end_turn'
                  ? 'completed'
                  : result.stopReason === 'cancelled'
                    ? 'cancelled'
                    : result.stopReason === 'max_turn_requests'
                      ? 'max-turns'
                      : 'failed';
              const skillsComplete = complete && !skills.hasPending();
              yield {
                type: 'turn_end',
                turnIndex,
                finalText,
                stopReason,
                streamComplete: skillsComplete && stopReason === 'completed',
                observedToolTrace: complete ? 'complete' : 'partial',
                observedSkillLoadObservability: skillsComplete ? 'complete' : 'partial',
              };
              return;
            }
            if (session && session !== sessionId) continue;
            if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') {
              const text = u.content?.text ?? '';
              const thinking = u.sessionUpdate === 'agent_thought_chunk';
              if (!thinking) finalText += text;
              yield { type: thinking ? 'thinking_delta' : 'text_delta', text, turnIndex };
            } else if (u.sessionUpdate === 'usage_update') {
              tokens = { ...tokens, ...usage(u.usage ?? u) };
            } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
              const callId = u.toolCallId;
              const name =
                u.name ??
                u.rawInput?.name ??
                calls.get(callId) ??
                (u.kind === 'read' ? 'read_file' : (u.title ?? u.kind));
              const args = u.args ?? u.rawInput?.args ?? u.rawInput ?? { path: u.locations?.[0]?.path };
              if (!name || !callId) {
                complete = false;
                continue;
              }
              if (!calls.has(callId)) {
                if (u.sessionUpdate === 'tool_call_update') complete = false;
                calls.set(callId, name);
                yield { type: 'tool_call', callId, name, input: args, turnIndex };
              }
              skills.observe(callId, name, args);
              for (const location of u.locations ?? []) skills.observe(callId, name, location);
              if (['completed', 'failed'].includes(u.status)) {
                yield {
                  type: 'tool_result',
                  callId,
                  name,
                  turnIndex,
                  isError: u.status === 'failed',
                  output: u.rawOutput ?? u.content,
                };
                yield* skills.finish(callId, u.status !== 'completed');
              }
            }
          }
        } finally {
          options?.signal?.removeEventListener('abort', abort);
        }
      },
      interrupt,
      close: channel.close,
    };
  } catch (error) {
    const closed = await channel.close();
    if (!closed.cleanupConfirmed)
      throw new EvalError('processCleanupUnconfirmed', closed.diagnostics.join(' '));
    throw error;
  }
}
