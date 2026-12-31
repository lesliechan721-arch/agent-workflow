import { resolveAcpPreset } from '../validate.js';
import path from 'node:path';
import fs from 'node:fs/promises';
import { ProviderProcessCleanupError } from '@lesliechan721/aw-process-runtime';
import { createOrdinaryTempDir, EvalError, noLinks, publish, save, withCleanup } from '../common.js';
import { getDriverCapabilities } from '../drivers/capabilities.js';
import { getDriver } from '../drivers/index.js';
import { extractFileReads } from '../drivers/events.js';
import { prepareAuth } from '../drivers/auth.js';
import { judgeIdentity } from '../grader/index.js';
import { checkResult, commandCheck } from '../grader/mechanical.js';
import { aggregate, type Event, type CheckResult, type TrialMeta, type TurnEnd } from '../grader/results.js';
import type { UsageRecorder } from '../metrics/usage-cache.js';
import { sumUsage } from '../metrics/index.js';
import type { Subject } from '../materialize/index.js';
import { isCompact, type ResolvedCase } from '../suite/index.js';
import type { EvalAgentRef, EvalTarget, EvalSession, IsolationLevel, ScriptedReplyStep } from '../types.js';
import { files, freezeDiff, instantiate } from './files.js';
import { environmentRedactor, redactor, sandbox, scrub } from './environment.js';
import { gitCheckEnvironment, gitSnapshot, type GitEvidence } from './git-fixture.js';
import { createSimulator } from './simulator.js';

export function checkIsolation(level: IsolationLevel, strict: boolean, conflicts: string[]) {
  if (level === 'host-shared' && (strict || conflicts.length)) {
    throw new EvalError(
      'hostIsolationConflict',
      'Use independent authentication or remove conflicting user skills.',
    );
  }
}

type UserTurn = Extract<Event, { type: 'user_turn' }>;

function scriptedTurn(step: ScriptedReplyStep | undefined, answer: string, turnIndex: number): UserTurn | undefined {
  if (step === undefined || isCompact(step)) return;
  const next = { type: 'user_turn', source: 'scripted', turnIndex } as const;
  if (typeof step === 'string') return { ...next, text: step };
  if ('branches' in step) {
    const index = step.branches.findIndex((branch) => new RegExp(branch.matchPattern).test(answer));
    const text = index < 0 ? step.defaultReply : step.branches[index].reply;
    if (text !== undefined) return { ...next, text, branchIndex: index < 0 ? 'default' : index };
  } else if (!step.matchPattern || new RegExp(step.matchPattern).test(answer)) {
    return { ...next, text: step.reply };
  }
}

async function compact(session: EvalSession, signal: AbortSignal, turnIndex: number, events: Event[]) {
  if (!session.compact) throw new EvalError('compactionFailed', 'Choose a driver supporting explicit compaction.');
  let completed = false;
  try {
    for await (const event of session.compact({ signal })) {
      if (event.type === 'usage') events.push(event);
      else if (event.type === 'compaction' && event.turnIndex === turnIndex && event.trigger === 'explicit' && !completed) {
        events.push(event);
        completed = true;
      } else throw new EvalError('compactionFailed');
    }
    if (!completed || signal.aborted) throw new EvalError('compactionFailed');
  } catch (error) {
    if (error instanceof ProviderProcessCleanupError || error instanceof EvalError &&
      ['compactionFailed', 'processCleanupUnconfirmed'].includes(error.code)) throw error;
    throw new EvalError('compactionFailed', 'Check the driver and trial timeout.');
  }
}

type Simulator = Awaited<ReturnType<typeof createSimulator>>;

function firstPrompt({ prompt, explicitSkill }: ResolvedCase, subject: Subject, agent: EvalAgentRef) {
  const { explicitSkillPrefix } = getDriverCapabilities(agent);
  if (!explicitSkill || !explicitSkillPrefix || !subject.skills.some(dir => path.basename(dir) === explicitSkill)) return prompt;
  const prefix = explicitSkillPrefix + explicitSkill;
  return prompt.startsWith(prefix) && (prompt === prefix || /\s/.test(prompt[prefix.length])) ? prompt : prefix + ' ' + prompt;
}

async function converse(
  session: EvalSession, c: ResolvedCase, prompt: string, events: Event[], signal: AbortSignal, simulator?: Simulator,
  onTurn?: (durationMs: number, usage: TrialMeta['executionUsage']) => void,
) {
  let input: UserTurn = { type: 'user_turn', text: prompt, turnIndex: 1 };
  const interaction = c.interaction!;
  let stepIndex = 0;
  for (let turnCount = 1; turnCount <= c.maxTurns; turnCount++) {
    events.push(input);
    let end: TurnEnd | undefined;
    const policy = c.stopPolicy!;
    const timer =
      policy.kind === 'after-first-skill-load' && policy.maxSeconds
        ? AbortSignal.timeout(policy.maxSeconds * 1000)
        : undefined;
    const turnSignal = timer ? AbortSignal.any([timer, signal]) : signal;
    const firstEvent = events.length;
    const started = performance.now();
    try {
      for await (const e of session.sendTurn(input.text, { signal: turnSignal })) {
        if (e.type === 'turn_end') {
          end = e;
          break;
        }
        events.push(e);
        if (e.type === 'skill_load' && policy.kind === 'after-first-skill-load') {
          await session.interrupt();
          end = {
            type: 'turn_end',
            turnIndex: turnCount,
            finalText: events
              .flatMap((evt) => (evt.type === 'text_delta' && evt.turnIndex === turnCount ? [evt.text] : []))
              .join(''),
            observedToolTrace: session.runtimeCapabilities.toolTrace,
            observedSkillLoadObservability: session.runtimeCapabilities.skillLoadObservability,
            streamComplete: false,
            stopReason: 'stop-policy',
          };
          break;
        }
      }
    } catch (error) {
      if (!timer?.aborted) throw error;
      end = {
        type: 'turn_end',
        turnIndex: turnCount,
        finalText: '',
        observedToolTrace: 'partial',
        observedSkillLoadObservability: 'partial',
        streamComplete: false,
        stopReason: 'stop-policy',
      };
    }
    signal.throwIfAborted();
    if (!end) throw new EvalError('incompleteTurn');
    if (timer?.aborted) end = { ...end, stopReason: 'stop-policy', streamComplete: false };
    if (onTurn && end.streamComplete && end.stopReason === 'completed')
      onTurn(performance.now() - started, sumUsage(events.slice(firstEvent).flatMap(e => e.type === 'usage' ? [e] : [])));
    events.push(end);
    if (end.stopReason === 'failed' || end.stopReason === 'cancelled') throw new EvalError('turnFailed');
    if (end.stopReason !== 'completed' || interaction.mode === 'single-turn') break;
    if (interaction.mode === 'scripted') {
      let step = interaction.replies[stepIndex++];
      if (step !== undefined && isCompact(step)) {
        await compact(session, signal, turnCount, events);
        step = interaction.replies[stepIndex++];
      }
      const next = scriptedTurn(step, end.finalText, turnCount + 1);
      if (!next) break;
      input = next;
    }
    if (turnCount === c.maxTurns) {
      end.stopReason = 'max-turns';
      break;
    }
    if (interaction.mode === 'simulated-user') {
      const result = await simulator!.next(interaction, events);
      if (result.status === 'error') return result;
      const { output } = result;
      const simulatorReason = output.reason;
      if (output.action === 'stop') {
        events.push({ type: 'user_simulator_stop', turnIndex: turnCount, simulatorReason });
        break;
      }
      input = { type: 'user_turn', turnIndex: turnCount + 1, source: 'simulated-user', text: output.reply, simulatorReason };
    }
  }
}

export interface TrialRef {
  caseKey: string;
  cellId: string;
  attempt: number;
  trialPath: string;
  subject: Subject;
}
export async function runTrial(
  root: string,
  c: ResolvedCase,
  ref: TrialRef,
  target: EvalTarget,
  level: IsolationLevel,
  version: string | null,
  userSimulator?: EvalAgentRef,
  outer?: AbortSignal,
  endpointChannel?: TrialMeta['endpointChannel'],
  retry = false,
  record?: UsageRecorder,
) {
  const start = Date.now();
  const signal = AbortSignal.any([AbortSignal.timeout(c.timeoutMs), ...(outer ? [outer] : [])]);
  const box = await sandbox(root);
  const { agent } = target;
  const commandEnv = box.env;
  const secrets: string[] = [];
  const redact = redactor(secrets);
  const diagnostics: string[] = [];
  const events: Event[] = [];
  const live: CheckResult[] = [];
  let status: TrialMeta['status'] = 'error';
  let cleanupConfirmed = true;
  let session: EvalSession | undefined;
  let before: Awaited<ReturnType<typeof files>> = new Map();
  let after: typeof before | undefined;
  const scan = { skipTopLevelGit: !!c.workspace?.git };
  let gitBefore: GitEvidence['before'] | undefined;
  let gitState: GitEvidence | undefined;
  async function snapshot(tree: typeof before) {
    try {
      return await gitSnapshot(box, c.checks, tree, signal);
    } catch (error) {
      if (error instanceof ProviderProcessCleanupError) throw error;
      throw new EvalError('gitSnapshotFailed', String(error));
    }
  }
  function recordFailure(error: unknown, code?: string) {
    status = 'error';
    if (error instanceof ProviderProcessCleanupError ||
        (error instanceof EvalError && error.code === 'processCleanupUnconfirmed')) {
      cleanupConfirmed = false;
      diagnostics.unshift('processCleanupUnconfirmed');
    } else if (error instanceof EvalError && ['compactionFailed', 'compactionNotExecuted'].includes(error.code))
      diagnostics.unshift(error.code);
    else if (error instanceof EvalError && ['gitFixtureInitFailed', 'gitSnapshotFailed'].includes(error.code))
      diagnostics.push(error.code);
    else if (code) diagnostics.push(code);
    diagnostics.push(signal.aborted ? (outer?.aborted ? 'interrupted' : 'timeout') : String(error));
  }
  const simulatorAgent = c.interaction?.mode === 'simulated-user' ? userSimulator : undefined;
  let simulator: Simulator | undefined;
  return withCleanup(box.dispose, async () => {
    try {
      if (simulatorAgent)
        simulator = await createSimulator(simulatorAgent, box, redact, { root, signal, timeoutMs: c.timeoutMs, record });
      await instantiate(root, box, c, ref.subject, signal);
      box.env = { ...commandEnv };
      before = await files(box.cwd, scan);
      if (c.workspace?.git) gitBefore = await snapshot(before);
      const skillFiles = new Set(ref.subject.skills.map((dir) => dir + '/SKILL.md'));
      if (ref.subject.claude) {
        for (const file of [...skillFiles]) skillFiles.add(file.replace(/^\.agents\//, '.claude/'));
      }
      const prepared = await prepareAuth(agent, box, secrets);
      if (level !== 'host-shared') level = prepared;
      checkIsolation(level, target.isolation === 'strict', []);
      const { driver, ...options } = agent;
      session = await getDriver(driver).openSession({
        ...options,
        cwd: box.cwd,
        scrub: redact,
        // Resolve only against the pre-turn disk snapshot. Tool paths never trigger host reads.
        expectedSkillContent(file) {
          if (file.split(/[\\/]/).includes('..')) return;
          const key = path.relative(box.cwd, path.resolve(box.cwd, file)).split(path.sep).join('/');
          return skillFiles.has(key) ? before.get(key)?.bytes?.toString('utf8') : undefined;
        },
        env: box.env,
        signal,
        permissionMode: 'auto',
        instructions: ref.subject.instructions,
        codexRules: ref.subject.codexRules,
        isolation: {
          ...box.isolation,
          strictRequested: target.isolation === 'strict',
          skillDirs: ref.subject.skills.map((name) => path.join(box.cwd, name)),
          disableSkills: ref.subject.skills.length === 0,
        },
      });
      if (session.runtimeCapabilities.actualIsolation === 'host-shared') level = 'host-shared';
      checkIsolation(level, target.isolation === 'strict', []);
      const failure = await converse(session, c, firstPrompt(c, ref.subject, agent), events, signal, simulator,
        record && ((durationMs, usage) => record({ role: 'subject', agent, channel: endpointChannel ?? 'unknown', durationMs, usage })));
      if (failure) {
        diagnostics.push(failure.code, failure.diagnostic);
        if (failure.code === 'processCleanupUnconfirmed') cleanupConfirmed = false;
      } else status = 'completed';
    } catch (error) {
      if (error instanceof EvalError && error.code === 'hostIsolationConflict') throw error;
      recordFailure(error);
    } finally {
      if (session) {
        const closed = await session.close();
        cleanupConfirmed &&= closed.cleanupConfirmed;
        diagnostics.push(...closed.diagnostics);
      }
    }
    // Every declared operation needs a subsequent real turn, even on conditional early exit or EOF.
    if (session && c.interaction?.mode === 'scripted' && cleanupConfirmed && diagnostics[0] !== 'compactionFailed') {
      const required = c.interaction.replies.filter(isCompact).length;
      if (required) {
        const answers = new Set(events.flatMap(e => e.type === 'turn_end' &&
          (e.stopReason === 'completed' || e.stopReason === 'max-turns') ? [e.turnIndex] : []));
        const completed = events.filter(e => e.type === 'compaction' && answers.has(e.turnIndex + 1));
        if (completed.length !== required)
          recordFailure(new EvalError('compactionNotExecuted', 'Check the scripted conditions and post-compaction turn.'));
      }
    }
    // Live checks need the writable trial directories but no agent credentials.
    await fs.rm(box.auth, { recursive: true, force: true });
    if (agent.driver === 'acp' && resolveAcpPreset(agent) === 'agy') {
      const token = path.join(box.home, '.gemini/antigravity-cli/antigravity-oauth-token');
      await noLinks(token);
      await fs.rm(token, { force: true });
    }
    if (!cleanupConfirmed) status = 'error';
    const liveCommands = c.checks.filter(
      (x): x is Extract<typeof x, { kind: 'command' }> => x.kind === 'command' && !x.runOnFrozenSnapshot,
    );
    let liveCommandEnv = commandEnv;
    try {
      if (!c.workspace?.git || gitBefore)
        after = await files(box.cwd, scan);
      if (gitBefore && after && !signal.aborted) {
        gitState = { before: gitBefore, after: await snapshot(after) };
        if (status === 'completed' && liveCommands.length)
          liveCommandEnv = await gitCheckEnvironment(box, commandEnv, signal);
      }
    } catch (error) {
      recordFailure(error, 'unsafeWorkspace');
    }
    if (status === 'completed')
      for (const x of liveCommands) {
        const result = await commandCheck(x, { cwd: box.cwd, env: liveCommandEnv, signal }, c.timeoutMs);
        live.push(checkResult(x, result));
        if (result.code === 'processCleanupUnconfirmed') {
          status = 'error';
          cleanupConfirmed = false;
          diagnostics.push(result.code);
        }
      }
    if (!cleanupConfirmed && diagnostics[0] !== 'processCleanupUnconfirmed')
      diagnostics.unshift('processCleanupUnconfirmed');
    if (status === 'error') for (const event of events)
      if (event.type === 'diagnostic') diagnostics.push(event.code, event.message);
    // The first diagnostic is the primary error code consumed by the grader.
    if (level === 'host-shared') diagnostics.push('host-shared: host state can affect this result');
    const ends = events.filter((e): e is TurnEnd => e.type === 'turn_end');
    const finalText = ends.at(-1)?.finalText ?? '';
    const meta: TrialMeta = {
      caseKey: c.caseKey,
      caseExecutionDigest: c.caseExecutionDigest,
      cellId: ref.cellId,
      attempt: ref.attempt,
      subjectMaterializationDigest: ref.subject.materializationDigest,
      driverId: agent.driver,
      driverVersion: version,
      requestedModel: agent.model ?? null,
      requestedEffort: agent.effort ?? null,
      observedModel: session?.runtimeCapabilities.model ?? null,
      observedEffort: session?.runtimeCapabilities.observedEffort ?? null,
      endpointChannel,
      isolation: level,
      stopPolicy: c.stopPolicy,
      stopReason: status === 'error' ? 'failed' : ends.at(-1)!.stopReason,
      ...aggregate(session?.runtimeCapabilities ?? { toolTrace: 'none', skillLoadObservability: 'none' }, ends),
      timing: { startedAt: new Date(start).toISOString(), durationMs: Date.now() - start },
      usageNormalized: true,
      toolCallCount: events.filter(e => e.type === 'tool_call').length,
      fileReads: extractFileReads(events),
      loadedSkills: [...new Set(events.flatMap(e => e.type === 'skill_load' ? [e.skillName] : []))],
      executionUsage: sumUsage(events.flatMap((e) => (e.type === 'usage' ? [e] : []))),
      ...(simulatorAgent ? {
        userSimulator: judgeIdentity(simulatorAgent, environmentRedactor()),
        usage: { userSimulator: sumUsage(simulator?.usage ?? []) },
      } : {}),
      status,
      cleanupConfirmed,
      diagnostics,
    };
    const trial = path.join(root, ref.trialPath);
    const fill = async (stage: string) => {
      await freezeDiff(stage, before, after ?? before, redact);
      if (gitState) await save(path.join(stage, 'git-state.json'), scrub(gitState, redact));
      await save(path.join(stage, 'trial-meta.json'), {
        ...scrub(meta, redact),
        caseKey: meta.caseKey,
        cellId: meta.cellId,
        caseExecutionDigest: meta.caseExecutionDigest,
        subjectMaterializationDigest: meta.subjectMaterializationDigest,
      });
      await save(path.join(stage, 'live-checks.json'), live);
      await fs.writeFile(
        path.join(stage, 'trajectory.jsonl'),
        events.map((e) => JSON.stringify(scrub(e, redact)) + '\n').join(''),
      );
      await fs.writeFile(path.join(stage, 'final-output.md'), redact(finalText));
    };
    if (!retry) await publish(trial, fill);
    else if (status === 'completed' || !cleanupConfirmed) {
      const replacement = await createOrdinaryTempDir(path.dirname(trial), '.retry-');
      const backup = trial + '.previous';
      const dispose = () => fs.rm(replacement, { recursive: true, force: true });
      await withCleanup(dispose, async () => {
        const prepared = path.join(replacement, 'trial');
        await publish(prepared, fill, cleanupConfirmed ? outer : undefined);
        await noLinks(backup);
        await fs.rename(trial, backup);
        try {
          await fs.rename(prepared, trial);
        } catch (error) {
          await fs.rename(backup, trial);
          throw error;
        }
        await fs.rm(backup, { recursive: true, force: true });
      }, () => !cleanupConfirmed);
    }
    return meta;
  }, meta => !meta.cleanupConfirmed);
}
