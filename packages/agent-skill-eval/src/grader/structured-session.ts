import { isRecord } from '../validate.js';
import { clipDiagnostic, copyTree, ensure, EvalError, withCleanup } from '../common.js';
import { prepareAuth } from '../drivers/auth.js';
import { getDriver } from '../drivers/index.js';
import { outputSchema, type SchemaName } from '../schemas.js';
import { sampleSession, type UsageRecorder } from '../metrics/usage-cache.js';
import { sumUsage } from '../metrics/index.js';
import { sandbox, redactor, scrub } from '../runner/environment.js';
import type { BlindPairOrderResult, EvalAgentRef, EvalSession, JudgeSafetyLevel, Usage } from '../types.js';

export const credentialRisk =
  'Tools without permission controls may read temporary credentials copied into the sandbox.';

export function judgeAdmission(safety: JudgeSafetyLevel, fs: string, readonly: boolean, allow = false) {
  const safe = safety === 'zero-tool-enforced' || safety === 'os-readonly-enforced';
  const readonlyBlocked = readonly && fs !== 'enforced';
  const unrestricted = safety === 'advisory' && !readonly && allow;
  return { readonlyBlocked, unrestricted, blocked: readonlyBlocked || (!safe && !unrestricted) };
}

// An opt-in is actionable in a preview only. Execution still checks the actual session.
export function previewJudgeAdmission(
  caps: { judgeSafety: JudgeSafetyLevel; readonlyFsEnforced: string }, agent: EvalAgentRef,
  readonly: boolean, strictConflict: boolean, allow = false,
) {
  const admission = judgeAdmission(caps.judgeSafety, caps.readonlyFsEnforced, readonly, allow);
  const extra = !!agent.extraArgs?.length;
  const unsafe = admission.blocked || extra;
  const risk = caps.judgeSafety === 'advisory' && !readonly && !strictConflict && !extra;
  const optIn = risk && !allow;
  return {
    unsafe, readonlyBlocked: admission.readonlyBlocked,
    info: {
      blocked: strictConflict || (unsafe && !optIn), credentialExposureRisk: risk,
      ...(optIn && { requiresExplicitOptIn: 'allowUnrestrictedJudge' as const }),
    },
  };
}

interface Outputs {
  judge: { verdict: 'pass' | 'fail'; score: number; evidence: string };
  compare: {
    winner: BlindPairOrderResult['rawWinner'];
    rationale: string;
    keyDifferences: string[];
  };
  'simulated-user': { action: 'reply'; reply: string; reason: string } | { action: 'stop'; reason: string; reply?: string };
}

const parsers: { [K in SchemaName]: (data: Record<string, unknown>) => Outputs[K] } = {
  judge(data) {
    const { verdict, score, evidence } = data;
    ensure(Object.keys(data).length === 3 && (verdict === 'pass' || verdict === 'fail'), 'verdict');
    ensure(typeof score === 'number' && score >= 0 && score <= 5, 'score');
    ensure(typeof evidence === 'string', 'evidence');
    return { verdict, score, evidence };
  },
  compare(data) {
    const { winner, rationale, keyDifferences } = data;
    ensure(Object.keys(data).length === 3 && (winner === 'first' || winner === 'second' || winner === 'tie'), 'winner');
    ensure(typeof rationale === 'string', 'rationale');
    ensure(Array.isArray(keyDifferences) && keyDifferences.every((item) => typeof item === 'string'), 'key differences');
    return { winner, rationale, keyDifferences };
  },
  'simulated-user'(data) {
    const { action, reason, reply } = data;
    ensure(Object.keys(data).every((key) => ['action', 'reason', 'reply'].includes(key)), 'simulator fields');
    ensure(typeof reason === 'string', 'reason');
    if (action === 'stop') {
      ensure(reply == null || typeof reply === 'string', 'stop reply');
      return reply == null ? { action, reason } : { action, reason, reply };
    }
    ensure(action === 'reply' && typeof reply === 'string' && reply.trim(), 'non-empty simulator reply');
    return { action, reason, reply };
  },
};

export function parseStructuredOutput<K extends SchemaName>(schema: K, value: unknown): Outputs[K] {
  ensure(isRecord(value), 'structured output');
  return parsers[schema](value);
}

function parseText(raw: string): unknown {
  const block = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(raw.trim());
  return JSON.parse(block ? block[1] : raw);
}

type Request<K extends SchemaName> = {
  schema: K;
  agent: EvalAgentRef;
  root: string;
  timeoutMs: number;
  record?: UsageRecorder;
  signal?: AbortSignal;
  // Read evidence only after the driver has confirmed the required protections.
  prompt: () => string | Promise<string>;
} & (
  | { schema: 'simulated-user'; requiredSafety: 'enforced' }
  | { schema: 'judge'; requiredSafety: 'enforced' | 'allow-advisory'; readonlyWork?: string }
  | { schema: 'compare'; requiredSafety: 'enforced' | 'allow-advisory' }
);

type Result<K extends SchemaName> = {
  usage: Usage;
  actualJudgeSafety?: JudgeSafetyLevel;
  unrestricted?: boolean;
  diagnostic?: string;
} & (
  | { status: 'completed'; output: Outputs[K] }
  | { status: 'error'; code: string; diagnostic: string }
);

function isTimeoutReason(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && 'name' in reason && reason.name === 'TimeoutError';
}

export async function structuredSession<K extends SchemaName>(req: Request<K>): Promise<Result<K>> {
  const timeoutSignal = AbortSignal.timeout(req.timeoutMs);
  const signal = AbortSignal.any([timeoutSignal, ...(req.signal ? [req.signal] : [])]);
  // The simulator shares the trial deadline, which starts before its own session.
  const timedOut = () => (timeoutSignal.aborted && !req.signal?.aborted) || isTimeoutReason(req.signal?.reason);
  const box = await sandbox(req.root);
  const secrets: string[] = [];
  const redact = redactor(secrets);
  const diagnostics: string[] = [];
  const tokens: Usage[] = [];
  let session: EvalSession | undefined;
  let unrestricted = false;
  let durationMs: number | undefined;
  let output: Outputs[K] | undefined;
  const simulator = req.schema === 'simulated-user';
  const role = simulator ? 'simulator' : req.schema;
  let code = role + 'Failed';
  try {
    const { driver, ...options } = req.agent;
    const schema = outputSchema(req.schema);
    await prepareAuth(req.agent, box, secrets);
    session = await getDriver(driver).openSession({
      ...options,
      cwd: box.cwd,
      scrub: redact,
      env: box.env,
      signal,
      isolation: { ...box.isolation, disableSkills: true },
      permissionMode: 'default',
      sandbox: 'read-only',
      toolPolicy: driver === 'acp' && !simulator ? 'acp-deny-all' : 'zero-tool',
      outputSchema: schema,
    });
    const { actualJudgeSafety, readonlyFsEnforced } = session.runtimeCapabilities;
    const work = req.schema === 'judge' && 'readonlyWork' in req ? req.readonlyWork : undefined;
    const admission = judgeAdmission(
      actualJudgeSafety, readonlyFsEnforced, work !== undefined, !simulator && req.requiredSafety === 'allow-advisory',
    );
    if (admission.blocked)
      throw new EvalError(
        role + 'SafetyInsufficient',
        'Choose an enforced agent such as codex:MODEL. Readonly mode requires filesystem enforcement.',
      );
    unrestricted = admission.unrestricted;
    signal.throwIfAborted();
    if (work !== undefined) await copyTree(work, box.cwd, 'judge');
    const prompt = [
      'Return only a bare JSON object matching the following schema. No Markdown code fences or extra text.',
      JSON.stringify(schema),
      await req.prompt(),
    ].join('\n');
    let raw = '';
    let structured: unknown;
    let completed = false;
    const rejectToolCalls = actualJudgeSafety === 'zero-tool-enforced' ||
      (work === undefined && actualJudgeSafety === 'advisory');
    const started = performance.now();
    for await (const event of session.sendTurn(prompt, { outputSchema: schema, signal })) {
      if (event.type === 'tool_call' && rejectToolCalls)
        throw new EvalError(role + 'SafetyInsufficient', 'A zero-tool session called a tool. Choose another enforced agent.');
      if (event.type === 'usage') tokens.push(event);
      if (event.type === 'diagnostic') diagnostics.push(event.message || event.code);
      if (event.type === 'turn_end') {
        if (rejectToolCalls && event.observedToolTrace !== 'complete')
          throw new EvalError(role + 'SafetyInsufficient', 'Incomplete zero-tool session trace. Choose another enforced agent.');
        raw = event.finalText;
        structured = event.structuredOutput;
        completed = event.stopReason === 'completed';
        if (completed && event.streamComplete) durationMs = performance.now() - started;
      }
    }
    signal.throwIfAborted();
    if (!completed) throw new Error(role + ' turn did not complete.');
    try {
      output = parseStructuredOutput<K>(req.schema, structured === undefined ? parseText(raw) : structured);
    } catch {
      throw new EvalError(role + 'InvalidStructuredOutput', structured === undefined ? raw : JSON.stringify(structured));
    }
  } catch (error) {
    const expired = timedOut();
    if (error instanceof EvalError && !['driverClosed', 'acpClosed', 'acpRequestFailed'].includes(error.code)) {
      code = error.code === 'judgeSafetyInsufficient' ? role + 'SafetyInsufficient' : error.code;
    } else if (expired) {
      code = role + 'TimedOut';
      const message = `${role} timed out after ${req.timeoutMs}ms.`;
      if (!diagnostics.includes(message)) diagnostics.unshift(message);
    }
    if (!expired || error !== signal.reason) {
      const detail = error instanceof Error ? error.message : String(error);
      if (!diagnostics.includes(detail)) diagnostics.push(detail);
    }
  } finally {
    await withCleanup(box.dispose, async () => {
      if (session) {
        const closed = await session.close();
        for (const message of closed.diagnostics)
          if (!diagnostics.some((d) => d.includes(message))) diagnostics.push(message);
        if (!closed.cleanupConfirmed) {
          output = undefined;
          code = 'processCleanupUnconfirmed';
        }
      }
    }, () => code === 'processCleanupUnconfirmed');
  }
  const meta = {
    usage: sumUsage(tokens),
    actualJudgeSafety: session?.runtimeCapabilities.actualJudgeSafety,
    ...(unrestricted ? { unrestricted: true, diagnostic: credentialRisk } : {}),
  };
  if (output !== undefined) {
    if (req.record && durationMs !== undefined && !signal.aborted)
      await sampleSession(req.record, simulator ? 'userSimulator' : req.schema === 'compare' ? 'compareJudge' : 'grader',
        req.agent, durationMs, meta.usage);
    return { ...meta, status: 'completed', output: scrub(output, redact) };
  }
  if (unrestricted) diagnostics.unshift(credentialRisk);
  const detail = redact(diagnostics.join('\n')).replace(/\s+/g, ' ').trim();
  const diagnostic = clipDiagnostic(detail, code.endsWith('InvalidStructuredOutput') ? 1024 : 512);
  return { ...meta, status: 'error', code, diagnostic: diagnostic || code };
}
