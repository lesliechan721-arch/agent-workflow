import type {
  EffectiveEndpointSummary,
  EvalDriverEvent,
  Usage,
  EvalJudgeIdentity,
  EvalSessionRuntimeCapabilities,
  ObservabilityLevel,
  EvalCaseV1,
  IsolationLevel,
  JudgeSafetyLevel,
} from '../types.js';

export type { Usage } from '../types.js';
export type TurnEnd = Extract<EvalDriverEvent, { type: 'turn_end' }>;
export type Event =
  | EvalDriverEvent
  | { type: 'user_turn'; text: string; turnIndex: number; source?: 'scripted'; branchIndex?: number | 'default' }
  | { type: 'user_turn'; text: string; turnIndex: number; source: 'simulated-user'; simulatorReason: string }
  | { type: 'user_simulator_stop'; turnIndex: number; simulatorReason: string };
export interface Observation {
  effectiveObservability: { toolTrace: ObservabilityLevel; skillLoadObservability: ObservabilityLevel };
  streamComplete: boolean;
  truncatedByStopPolicy: boolean;
}
export interface FileRead {
  path: string;
  confidence: 'exact' | 'shell-heuristic';
}
export interface TrialMeta extends Observation {
  caseKey: string;
  caseExecutionDigest: string;
  subjectMaterializationDigest: string;
  cellId: string;
  attempt: number;
  driverId: string;
  driverVersion: string | null;
  requestedModel: string | null;
  requestedEffort?: string | null;
  observedModel: string | null;
  observedEffort: string | null;
  endpointChannel?: EffectiveEndpointSummary['channel'];
  isolation: IsolationLevel;
  stopPolicy: EvalCaseV1['stopPolicy'];
  stopReason: TurnEnd['stopReason'];
  timing: { startedAt: string; durationMs: number };
  usageNormalized?: boolean;
  toolCallCount?: number;
  fileReads?: readonly FileRead[];
  loadedSkills?: readonly string[];
  executionUsage: Usage;
  userSimulator?: EvalJudgeIdentity;
  usage?: { userSimulator: Usage };
  status: 'completed' | 'error';
  cleanupConfirmed: boolean;
  diagnostics: string[];
}
export interface EvidenceTruncation {
  readonly truncatedTurns: readonly number[];
  readonly omittedEvents: number;
}

export interface Outcome {
  evidenceTruncated?: true;
  evidenceTruncation?: EvidenceTruncation;
  status: 'pass' | 'fail' | 'error' | 'unscored' | 'skipped-short-circuit';
  code?: string;
  diagnostic?: string;
  score?: number;
  evidence?: string;
  actualJudgeSafety?: JudgeSafetyLevel;
  unrestricted?: boolean;
  usage?: Usage;
}
export interface CheckResult extends Outcome {
  resolvedJudge?: EvalJudgeIdentity;
  resolvedJudgeBindingKey?: string;
  id: string;
  kind: EvalCaseV1['checks'][number]['kind'];
  required: boolean;
  checkDigest: string;
}
export interface GradedTrial {
  caseKey: string;
  cellId: string;
  attempt: number | null;
  gradingDigest: string;
  status: 'passed' | 'failed' | 'error' | 'unscored';
  code?: string;
  checks: CheckResult[];
  meta?: TrialMeta;
  trialPath?: string;
}
export function trialStatus(checks: Pick<CheckResult, 'status' | 'required'>[]): GradedTrial['status'] {
  const statuses = new Set(checks.filter((c) => c.required).map((c) => c.status));
  if (!statuses.size) return 'unscored';
  return statuses.has('error')
    ? 'error'
    : statuses.has('fail')
      ? 'failed'
      : statuses.has('unscored')
        ? 'unscored'
        : 'passed';
}
export function aggregate(
  initial: Pick<EvalSessionRuntimeCapabilities, 'toolTrace' | 'skillLoadObservability'>,
  ends: Pick<TurnEnd, 'observedToolTrace' | 'observedSkillLoadObservability' | 'streamComplete' | 'stopReason'>[],
): Observation {
  const worst = (levels: ObservabilityLevel[]) =>
    levels.includes('none') ? 'none' : levels.includes('partial') ? 'partial' : 'complete';
  const toolTrace = worst([initial.toolTrace, ...ends.map((e) => e.observedToolTrace)]);
  const skillLoadObservability = worst([
    initial.skillLoadObservability,
    ...ends.map((e) => e.observedSkillLoadObservability),
  ]);
  return {
    effectiveObservability: { toolTrace, skillLoadObservability },
    streamComplete: ends.length > 0 && ends.every((e) => e.streamComplete),
    truncatedByStopPolicy: ends.some((e) => e.stopReason === 'stop-policy'),
  };
}
