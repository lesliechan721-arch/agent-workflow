import type { PlatformTarget } from '@lesliechan721/aw-plugin-core';

export type EvalDriverId = 'codex' | 'pi' | 'claude' | 'acp';
export type IsolationLevel = 'strict' | 'project-only' | 'host-shared';
export type ObservabilityLevel = 'complete' | 'partial' | 'none';
export type JudgeSafetyLevel =
  'zero-tool-enforced' | 'os-readonly-enforced' | 'acp-deny-all-verified' | 'advisory' | 'none';

export interface EvalSessionRuntimeCapabilities {
  readonly actualIsolation: IsolationLevel;
  readonly actualJudgeSafety: JudgeSafetyLevel;
  readonly readonlyFsEnforced: 'enforced' | 'advisory' | 'none';
  readonly toolTrace: ObservabilityLevel;
  readonly skillLoadObservability: ObservabilityLevel;
  readonly discoveredSkills?: readonly string[];
  readonly exposedTools?: readonly string[];
  readonly model: string | null;
}

export interface EvalSessionRequest {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>; // 必须已清理/覆写含 GROK_HOME、Windows USERPROFILE 在内的全部宿主覆盖变量
  readonly model?: string;
  readonly effort?: string;
  readonly acpPreset?: 'agy' | 'opencode' | 'copilot' | 'grok' | 'gemini' | 'kimi' | 'qwen' | 'kiro' | 'custom';
  readonly acpCommand?: readonly string[];
  readonly permissionMode: 'default' | 'auto';
  readonly sandbox?: 'read-only' | 'workspace-write';
  readonly toolPolicy?: 'default' | 'zero-tool' | 'acp-deny-all';
  readonly isolation?: {
    readonly strictRequested?: boolean;
    readonly skillDirs?: readonly string[];
    readonly disableSkills?: boolean;
    readonly trialHomeDir: string;
    readonly trialAwHomeDir?: string;
    readonly ephemeralAuthDir?: string; // 严禁位于 <runDir> 内
  };
  readonly extraArgs?: readonly string[];
  readonly signal?: AbortSignal;
}

export type EvalDriverEvent =
  | { type: 'text_delta'; text: string; turnIndex: number }
  | { type: 'thinking_delta'; text: string; turnIndex: number }
  | { type: 'tool_call'; callId: string; name: string; input: unknown; turnIndex: number }
  | { type: 'tool_result'; callId: string; name: string; output?: unknown; isError?: boolean; turnIndex: number }
  | {
      type: 'skill_load';
      skillName: string;
      path?: string;
      source: 'native-event' | 'file-read';
      turnIndex: number;
    }
  | {
      type: 'usage';
      inputTokens?: number;
      outputTokens?: number;
      thinkingTokens?: number;
      cacheReadTokens?: number;
      costUsd?: number;
    }
  | {
      type: 'turn_end';
      turnIndex: number;
      finalText: string;
      structuredOutput?: unknown;
      observedToolTrace: ObservabilityLevel;
      observedSkillLoadObservability: ObservabilityLevel;
      streamComplete: boolean;
      stopReason: 'completed' | 'failed' | 'cancelled' | 'max-turns' | 'stop-policy';
    }
  | { type: 'diagnostic'; code: string; message: string };

export interface EvalSession {
  readonly sessionId: string | null;
  readonly runtimeCapabilities: EvalSessionRuntimeCapabilities; // openSession() 返回时已核验，供发送不可信证据前准入判定
  sendTurn(
    input: string,
    options?: { outputSchema?: Record<string, unknown>; signal?: AbortSignal },
  ): AsyncIterable<EvalDriverEvent>;
  interrupt(): Promise<void>;
  close(): Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    cleanupConfirmed: boolean;
    diagnostics: string[];
  }>;
}

export interface EvalDriver {
  readonly id: EvalDriverId;
  inspect(options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    acpPreset?: EvalSessionRequest['acpPreset'];
    acpCommand?: readonly string[];
    timeoutMs?: number;
  }): Promise<EvalDriverInspection>;
  inspectHostIsolation(options: {
    env: NodeJS.ProcessEnv;
    targetSkills: readonly string[];
    acpPreset?: EvalSessionRequest['acpPreset'];
  }): Promise<{
    level: IsolationLevel;
    detectedUserSkills: string[];
    conflictingSkills: string[];
    notes?: string[];
  }>;
  openSession(request: EvalSessionRequest): Promise<EvalSession>;
}

export type EvalMaterializeRuntimeMode = 'static' | 'executable-aw-home' | 'offline-export';

export interface EvalMaterializeBaseData {
  readonly dataSchemaVersion: 'aw.eval-materialize.v1';
  readonly platform: PlatformTarget;
  readonly scope: 'project' | 'user';
  readonly materializationDigest: string; // sha256:...
  readonly workspaceTemplateDir: string; // 只读工作区模板根（含项目 Skill/原生投影）
  readonly resolvedPlugins: ReadonlyArray<{
    readonly pluginName: string;
    readonly version: string;
    readonly sourceDigest: string;
    readonly configDigest: string;
  }>;
  readonly materializedSkills: ReadonlyArray<{
    readonly skillName: string;
    readonly pluginName: string;
    readonly relativePath: string;
    readonly digest: string;
  }>;
  // 仅在全部请求消融项均经后置扫描证实从全部投影移除时返回成功；任一项残留必须非零失败（ablationVerificationFailed）
  readonly ablatedSkills: ReadonlyArray<{
    readonly skillName: string;
    readonly verifiedAbsentFromAllProjections: true;
  }>;
}

export interface ExecutableAwHomeTemplate {
  readonly awHomeTemplateDir: string; // 每 Trial 复制为独立可写 AW_HOME，严禁预写 AW_NATIVE_TOOL_CONTEXT
  readonly sourceId: string;
  readonly commandSelectors: readonly string[]; // 至少 1 项，如 ["eval-local/agent-subagent/generic"]
  readonly requiresAwOnPath: boolean;
}

export type EvalMaterializeDataV1 =
  | (EvalMaterializeBaseData & {
      readonly runtimeMode: 'static' | 'offline-export';
      readonly executableAwHomeTemplate?: undefined;
    })
  | (EvalMaterializeBaseData & {
      readonly runtimeMode: 'executable-aw-home';
      readonly executableAwHomeTemplate: ExecutableAwHomeTemplate;
    });

export interface EvalDriverInspection {
  driver: EvalDriverId;
  available: boolean;
  version: string | null;
}

export interface EvalAgentRef {
  driver: EvalDriverId;
  acpPreset?: EvalSessionRequest['acpPreset'];
  acpCommand?: string[];
  model?: string;
  effort?: string;
  extraArgs?: string[];
}

export type EvalStopPolicy = { kind: 'turn-complete' } | { kind: 'after-first-skill-load'; maxSeconds?: number };

export type DeterministicCheck =
  | {
      id: string;
      required?: boolean;
      kind: 'file-exact';
      path: string;
      expectedContent?: string;
      expectedFile?: string;
    }
  | { id: string; required?: boolean; kind: 'file-diff-scope'; unchanged?: boolean; allowedPaths?: string[] }
  | {
      id: string;
      required?: boolean;
      kind: 'file-match';
      path: string;
      exists?: boolean;
      contains?: string[];
      notContains?: string[];
      regex?: string[];
    }
  | {
      id: string;
      required?: boolean;
      kind: 'json-assert';
      path: string;
      assertions: Array<{ pointer: string; equals?: unknown; exists?: boolean }>;
    }
  | {
      id: string;
      required?: boolean;
      kind: 'command';
      command: string[];
      expectedExitCode?: number;
      stdoutContains?: string[];
      runOnFrozenSnapshot?: boolean;
    }
  | {
      id: string;
      required?: boolean;
      kind: 'trigger-loaded';
      skill?: string;
      expectedLoaded?: boolean;
      expectedLoadedSkills?: string[];
    }
  | {
      id: string;
      required?: boolean;
      kind: 'tool-trace';
      mustCall?: string[];
      forbidCall?: string[];
      maxCalls?: number;
    };

export interface JudgeRubricCheck {
  id: string;
  required?: boolean;
  kind: 'judge-rubric';
  mode?: 'zero-tool' | 'readonly-agent'; // 默认 'zero-tool'
  criterion: string;
  allowedVariance?: string;
  scale?: 'binary' | 'score-5';
  passThreshold?: number;
  evidence: ReadonlyArray<
    'final-output' | 'workspace-diff' | 'trajectory-summary' | 'mechanical-results' | { artifact: string }
  >;
  judge?: EvalAgentRef;
}

export interface EvalCaseV1 {
  id: string;
  title?: string;
  split?: 'train' | 'validation' | 'regression' | 'capability' | 'sanity';
  tags?: string[];
  applicableVariants?: string[];
  prompt: string;
  workspace?: {
    files?: Record<string, string>;
    fixtureDir?: string;
    setupCommands?: string[];
    pathPrepend?: string[];
  };
  interaction?:
    | { mode: 'single-turn' }
    | {
        mode: 'scripted';
        replies: ReadonlyArray<string | { matchPattern?: string; reply: string }>;
        maxTurns?: number;
      };
  stopPolicy?: EvalStopPolicy;
  checks: Array<DeterministicCheck | JudgeRubricCheck>;
  gradingPolicy?: { shortCircuitOnRequiredMechanicalFailure?: boolean };
  auditNotes?: { rationale?: string; minimalCounterexample?: string; errorCost?: 'high' | 'medium' | 'low' };
}

export interface EvalSuiteV1 {
  schemaVersion: 'aw.eval-suite.v1';
  suite: {
    id: string;
    title?: string;
    targetSkill?: string;
    defaults?: { timeoutMs?: number; maxTurns?: number; shortCircuitOnRequiredMechanicalFailure?: boolean };
  };
  cases: EvalCaseV1[];
}

export type SubjectVariantSpec =
  | { kind: 'none' }
  | { kind: 'skill-dirs'; dirs: string[]; targetSkill?: string }
  | {
      kind: 'aw-plugins';
      plugins: Record<string, Record<string, unknown>>;
      scope?: 'project' | 'user';
      targetSkill?: string;
      ablateSkills?: string[];
      runtimeMode?: EvalMaterializeRuntimeMode;
      workspaceRoot?: string;
    };

export interface EvalRunPlanV1 {
  schemaVersion: 'aw.eval-plan.v1';
  suite: string | string[];
  filter?: { caseKeys?: string[]; splits?: string[]; tags?: string[] };
  variants: Array<{ id: string; label?: string; subject: SubjectVariantSpec }>;
  targets: Array<{
    id: string;
    label?: string;
    materializationPlatform: PlatformTarget;
    agent: EvalAgentRef;
    isolation?: 'default' | 'strict';
  }>;
  cells?: Array<{ id: string; label?: string; variant: string; target: string }>;
  trials: number;
  concurrency?: number;
  timeoutMs?: number;
  grader?: { defaultJudge?: EvalAgentRef; allowUnrestrictedJudge?: boolean };
}
