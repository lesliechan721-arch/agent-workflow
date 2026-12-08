import { AdapterError } from './acp-presets.mjs';
import { identifier, object, text, LIMITS } from '../runtime/contracts.mjs';
import { initialize, isMcpRejection, mcpTool, permissionDecision } from './acp-protocol.mjs';
import { connect, deferred, RpcError, within } from './acp-transport.mjs';

const DRAFT_INTERVAL_MS = 2000;
const UNSAFE_PRIVATE_TOOL_KINDS = new Set(['execute', 'edit', 'delete', 'move']);
const sameMcpOrigin = (left, right) => Boolean(left && right && left.serverName === right.serverName && left.toolName === right.toolName);
const hasOrigin = (call) => call.source != null || call._meta?.mcp != null;
const agyToolName = (serverName, toolName) => `mcp_${serverName}_${toolName}`;

class Output {
  #messages = new Map();
  #bytes = 0;

  add(id, content, replace, maxBytes) {
    const blocks = Array.isArray(content) ? content : [content];
    const value = blocks.map((block) => block?.type === 'text' && text(block.text) ? block.text : '').join('');
    if (!value) return;
    const previous = this.#messages.get(id) ?? { chunks: [], bytes: 0 };
    const bytes = Buffer.byteLength(value);
    const total = this.#bytes + bytes - (replace ? previous.bytes : 0);
    if (total > maxBytes) throw new AdapterError('backendOutputTooLarge', 'The ACP response exceeds the output limit.');
    if (replace) {
      previous.chunks = [];
      previous.bytes = 0;
    }
    previous.chunks.push(value);
    previous.bytes += bytes;
    this.#messages.set(id, previous);
    this.#bytes = total;
    return true;
  }

  get text() {
    return [...this.#messages.values()].map(({ chunks }) => chunks.join('')).join('');
  }
}

export class AcpSession {
  rpc;
  dialect;
  sessionId;
  mcpMounted = false;
  #options;
  #permissionMode;
  #onDenied;
  #onDraft;
  #onAnswer;
  #serverName;
  #allowedTools = ['send_parent', 'receive_parent'];
  #toolCalls = new Map();
  #legacyModeUpdate;
  #setupInFlight = false;
  #foreground;
  #foregroundChanged = deferred();
  #current;
  #generation = false;
  #confirmedStop = false;
  #cancelSent = false;
  #output = new Output();
  #draftTimer;
  #lastDraft;

  constructor(launch, { permissionMode, onDenied, onDraft, onAnswer } = {}) {
    this.#options = launch;
    this.#permissionMode = permissionMode;
    this.#onDenied = onDenied;
    this.#onDraft = onDraft;
    this.#onAnswer = onAnswer;
    this.rpc = connect(launch, (method, params) => {
      if (method === 'session/update') this.#update(params);
    }, (method, params) => {
      if (method === 'session/request_permission') return this.#permission(params);
      return { error: { code: -32601, message: 'Method not found' } };
    });
  }

  get text() { return this.#output.text; }

  flushDraft() {
    clearTimeout(this.#draftTimer);
    this.#draftTimer = undefined;
    const text = this.#output.text;
    if (text && text !== this.#lastDraft) {
      this.#lastDraft = text;
      this.#onDraft?.(text);
    }
  }
  get generationStarted() { return this.#generation; }
  get remoteStopConfirmed() { return this.#confirmedStop; }
  get activeTurn() { return Boolean(this.#current); }
  get canSteer() { return this.dialect?.steer && this.dialect.version === 2; }

  async initialize() {
    this.dialect = await initialize(this.rpc);
    return this.dialect;
  }

  async open({ sessionId, mcpServer, allowedTools } = {}) {
    const method = sessionId ? this.dialect.resumeMethod : 'session/new';
    if (!method) throw new AdapterError('resumeUnsupported', 'This ACP agent cannot restore the requested session.');
    const server = mcpServer && this.dialect.stdio
      ? { ...mcpServer, env: [], ...(this.dialect.version === 2 ? { type: 'stdio' } : {}) } : null;
    this.#serverName = server?.name;
    this.#allowedTools = Array.isArray(allowedTools) ? [...allowedTools] : ['send_parent', 'receive_parent'];
    const attempt = (mcpServers) => {
      this.#setupInFlight = true;
      this.sessionId = sessionId;
      this.#foreground = undefined;
      return this.rpc.request(method, {
        cwd: this.#options.cwd, mcpServers, ...(sessionId ? { sessionId } : {}),
        ...(this.#options.preset === 'agy' && mcpServers.length ? {
          _meta: { antigravity: { eagerMcpServers: [server.name] } },
        } : {}),
      }, (response) => {
        // The v1 session/load response can be null. It still binds the requested ID.
        const returned = response?.sessionId;
        const bound = sessionId ?? returned;
        if (identifier(bound) && (returned == null || bound === returned)) {
          this.sessionId = bound;
          this.mcpMounted = mcpServers.length > 0;
          this.#setupInFlight = false;
        }
      });
    };
    let response;
    try {
      try { response = await attempt(server ? [server] : []); }
      catch (error) {
        // Only a specific MCP setup rejection permits retrying the same operation.
        // A missing session or a general setup error cannot trigger another session.
        if (!server || !isMcpRejection(error)) throw error;
        this.#serverName = undefined;
        response = await attempt([]);
      }
    } catch (error) {
      if (error instanceof RpcError) throw new AdapterError(sessionId ? 'resumeFailed' : 'backendInitializationFailed',
        sessionId ? 'The ACP agent could not restore the requested session.' : 'The ACP agent could not open a session.');
      throw error;
    } finally {
      if (this.#setupInFlight) this.sessionId = undefined;
    }
    if (!this.sessionId) throw new AdapterError(sessionId ? 'resumeFailed' : 'backendInitializationFailed', 'The ACP agent returned an invalid session identity.');
    return response;
  }

  async waitForIdle() {
    while (['running', 'requires_action'].includes(this.#foreground)) {
      await this.#whileConnected(this.#foregroundChanged.promise);
    }
  }

  async setLegacyAutoMode() {
    const update = this.#legacyModeUpdate = deferred();
    try {
      const reply = await this.rpc.request('session/set_mode', { sessionId: this.sessionId, modeId: 'auto' });
      const mode = reply?.currentModeId ?? await within(this.#whileConnected(update.promise), 1000, () => undefined);
      return mode === 'auto';
    } finally {
      this.#legacyModeUpdate = undefined;
    }
  }

  #privateOrigin(call, recorded) {
    const kind = call.kind ?? recorded?.kind;
    if (UNSAFE_PRIVATE_TOOL_KINDS.has(kind) ||
        recorded?.kind !== undefined && call.kind != null && call.kind !== recorded.kind) return null;
    const agy = this.#options.preset === 'agy' && kind === 'other';
    let origin = hasOrigin(call) ? mcpTool(call) : recorded?.origin;
    if (!hasOrigin(call) && !origin && agy) {
      const toolName = this.#allowedTools.find((name) => call.name === agyToolName(this.#serverName, name));
      if (toolName) origin = { serverName: this.#serverName, toolName };
    }
    if (!this.mcpMounted || !origin || origin.serverName !== this.#serverName || !this.#allowedTools.includes(origin.toolName) ||
        recorded && !sameMcpOrigin(origin, recorded.origin)) return null;
    if (call.name != null && call.name !== origin.toolName &&
        !(agy && call.name === agyToolName(origin.serverName, origin.toolName))) return null;
    return { origin, kind };
  }

  #update(params) {
    const { update, sessionId } = params ?? {};
    if (!object(update) || sessionId !== this.sessionId || !identifier(sessionId)) return;
    const turn = this.#current;
    const inActiveTurn = !this.#setupInFlight && turn && !turn.ended;
    if (this.dialect.version === 1 && update.sessionUpdate === 'current_mode_update' && identifier(update.currentModeId)) {
      this.#legacyModeUpdate?.resolve(update.currentModeId);
      return;
    }
    if (this.dialect?.version === 2 && update.sessionUpdate === 'state_update') {
      this.#foreground = update.state;
      this.#foregroundChanged.resolve();
      this.#foregroundChanged = deferred();
      if (!turn || turn.ended || this.#setupInFlight) return;
      if (update.state === 'running' || update.state === 'requires_action') turn.foreground = true;
      if (turn.foreground && update.state === 'idle') {
        turn.ended = true;
        if (this.#cancelSent && update.stopReason === 'cancelled') this.#confirmedStop = true;
        turn.terminal.resolve(update.stopReason ?? 'end_turn');
      }
      return;
    }
    if (!inActiveTurn) return;
    if (this.dialect.version === 1 && ['tool_call', 'tool_call_update'].includes(update.sessionUpdate) && identifier(update.toolCallId)) {
      this.#acknowledgeTurn(turn);
      // ACP v1 permissions refer to a live call. Updates can invalidate its
      // identity but cannot promote an unknown or rejected call.
      const id = update.toolCallId;
      const recorded = this.#toolCalls.get(id);
      const eligible = update.sessionUpdate === 'tool_call' ? !this.#toolCalls.has(id) : Boolean(recorded);
      this.#toolCalls.set(id, eligible ? this.#privateOrigin(update, recorded) : null);
      return;
    }
    if (this.dialect.version === 1 && update.sessionUpdate === 'agent_thought_chunk') {
      this.#acknowledgeTurn(turn);
      return;
    }
    if (['agent_message_chunk', 'agent_message'].includes(update.sessionUpdate)) {
      if (this.dialect.version === 2 && !turn.foreground && !turn.acknowledged) return;
      if (this.dialect.version === 1) this.#acknowledgeTurn(turn);
      this.#generation = true;
      try {
        const boundary = update.sessionUpdate === 'agent_message';
        if (this.#output.add(update.messageId ?? turn, update.content, boundary, turn.maxBytes)) {
          if (boundary) this.flushDraft();
          else this.#draftTimer ??= setTimeout(() => this.flushDraft(), DRAFT_INTERVAL_MS);
        }
      } catch (error) {
        turn.terminal.reject(error);
      }
    }
  }

  #permission(params) {
    const { sessionId, options, subject, toolCall } = params ?? {};
    const inActiveSession = Boolean(this.#current && !this.#current.ended && !this.#setupInFlight && identifier(sessionId) && sessionId === this.sessionId);
    if (!inActiveSession) {
      const rejected = permissionDecision(options, 'default', false);
      this.#onDenied?.();
      return { result: { outcome: rejected.outcome } };
    }
    let isPrivate = false;
    if (this.dialect?.version === 2) {
      const subjectCall = subject?.type === 'tool_call' && subject.toolCall;
      if (identifier(subjectCall?.toolCallId)) isPrivate = Boolean(this.#privateOrigin(subjectCall));
    } else {
      this.#acknowledgeTurn(this.#current);
      if (object(toolCall) && identifier(toolCall.toolCallId)) {
        const recorded = this.#toolCalls.get(toolCall.toolCallId);
        if (recorded) isPrivate = Boolean(this.#privateOrigin(toolCall, recorded));
      }
    }
    const decision = permissionDecision(options, this.#permissionMode, isPrivate);
    if (!decision.allowed) this.#onDenied?.();
    return { result: { outcome: decision.outcome } };
  }

  #whileConnected(promise) {
    return Promise.race([promise, this.rpc.broken.then((error) => { throw error; })]);
  }

  #acknowledgeTurn(turn) {
    if (turn.acknowledged) return;
    turn.acknowledged = true;
    this.#generation = true;
    turn.onAccepted?.();
  }

  #sendPrompt(prompt, onSteerAccepted) {
    const turn = this.#current;
    const isPrimary = onSteerAccepted === undefined;
    const params = { sessionId: this.sessionId, prompt: [{ type: 'text', text: prompt }] };
    const request = this.rpc.request('session/prompt', params, (result) => {
      if (this.dialect.version === 2 && !identifier(result?.messageId)) {
        if (isPrimary) turn.terminal.reject(new AdapterError('backendOutputInvalid', 'The ACP prompt response has no message ID.'));
        return;
      }
      if (isPrimary) this.#acknowledgeTurn(turn);
      else {
        this.#generation = true;
        onSteerAccepted();
      }
      if (isPrimary && this.dialect.version === 1) {
        turn.ended = true;
        if (this.#cancelSent && result?.stopReason === 'cancelled') this.#confirmedStop = true;
        turn.terminal.resolve(result?.stopReason);
      }
    });
    return request.catch((error) => {
      if (isPrimary && error instanceof RpcError && this.dialect.version === 2 && !turn.acknowledged &&
          !turn.foreground && this.#generation === null) this.#generation = turn.before;
      throw error;
    });
  }

  prompt(prompt, onAccepted) {
    if (this.activeTurn) throw new AdapterError('backendInputUnavailable', 'A session turn is already active.');
    this.#output = new Output();
    this.#lastDraft = undefined;
    const turn = {
      terminal: deferred(), before: this.#generation, foreground: false, acknowledged: false, ended: false,
      maxBytes: LIMITS.outputBytes, onAccepted,
    };
    this.#current = turn;
    this.#toolCalls.clear();
    this.#generation ||= null;
    const request = this.#sendPrompt(prompt);
    return Promise.all([request, this.#whileConnected(turn.terminal.promise)]).then(([, reason]) => {
      if (reason === 'cancelled') return reason;
      if (reason !== 'end_turn') throw new AdapterError('backendFailed', 'The ACP agent ended the turn without completing it.');
      this.flushDraft();
      const answer = this.#output.text;
      if (answer.trim()) this.#onAnswer?.(answer);
      return reason;
    }).finally(() => {
      this.flushDraft();
      this.#current = undefined;
    });
  }

  async steer(prompt) {
    let accepted = false;
    try {
      await this.#sendPrompt(prompt, () => { accepted = true; });
      return accepted ? { status: 'submitted' } : { status: 'unknown', code: 'backendInputUncertain' };
    } catch (error) {
      return error instanceof RpcError
        ? { status: 'notSubmitted', code: 'backendInputUnavailable' }
        : { status: 'unknown', code: 'backendInputUncertain' };
    }
  }

  cancel() {
    if (!this.sessionId || this.#cancelSent || !this.#current || this.#current.ended) return;
    this.#cancelSent = true;
    try { this.rpc.notify('session/cancel', { sessionId: this.sessionId }); } catch { /* No confirmation on a closed connection. */ }
  }

  shutdown({ probe = false, methodTimeout = 500, exitGraceMs = probe ? 1500 : 3000 } = {}) {
    return this.rpc.shutdown(async () => {
      if (!this.sessionId || this.#setupInFlight) return;
      const method = probe && this.dialect?.canDelete ? 'session/delete' : this.dialect?.canClose ? 'session/close' : null;
      if (!method) return;
      try {
        await within(this.rpc.request(method, { sessionId: this.sessionId }), methodTimeout, () => {
          throw new AdapterError('backendCleanupTimeout', 'ACP session cleanup timed out.');
        });
      } catch (error) {
        if (method === 'session/delete' && this.dialect?.canClose && error instanceof RpcError) {
          await within(this.rpc.request('session/close', { sessionId: this.sessionId }), methodTimeout, () => {}).catch(() => {});
        }
      }
    }, { exitGraceMs });
  }
}
