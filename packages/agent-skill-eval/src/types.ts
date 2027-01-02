import type { PlatformTarget } from '@lesliechan721/aw-plugin-core';

export const CONFIGURED_ACP_PRESETS = ['agy', 'opencode', 'copilot'] as const;
export type ConfiguredAcpPresetId = (typeof CONFIGURED_ACP_PRESETS)[number];
export type AcpPresetId = ConfiguredAcpPresetId | 'custom';
export type EvalDriverId = 'codex' | 'pi' | 'claude' | 'acp';
export type IsolationLevel = 'strict' | 'project-only' | 'host-shared';
export type ObservabilityLevel = 'complete' | 'partial' | 'none';
export type JudgeSafetyLevel = 'zero-tool-enforced' | 'os-readonly-enforced' | 'advisory' | 'none';

export interface EffectiveEndpointSummary {
  readonly provider: string | null;
  readonly channel: 'api-key' | 'oauth' | 'local-proxy' | 'unknown';
  readonly baseUrlHost: string | null;
}

export interface EvalJudgeIdentity {
  readonly driver: EvalDriverId;
  readonly acpPreset?: AcpPresetId;
  readonly model?: string;
  readonly effort?: string;
  readonly customCommand?: boolean;
}

export interface EvalSessionRuntimeCapabilities {
  readonly actualIsolation: IsolationLevel;
  readonly actualJudgeSafety: JudgeSafetyLevel;
  readonly readonlyFsEnforced: 'enforced' | 'advisory' | 'none';
  readonly toolTrace: ObservabilityLevel;
  readonly skillLoadObservability: ObservabilityLevel;
  readonly discoveredSkills?: readonly string[];
  readonly exposedTools?: readonly string[];
  readonly model: string | null;
  readonly observedEffort?: string | null;
}

export interface EvalSessionRequest {
  readonly instructions?: string;
  readonly codexRules?: readonly { readonly name: string; readonly content: string }[];
  readonly outputSchema?: Record<string, unknown>;
  readonly scrub?: (text: string) => string;
  readonly expectedSkillContent?: (file: string) => string | undefined;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>; // 必须已清理/覆写含 GROK_HOME、Windows USERPROFILE 在内的全部宿主覆盖变量
  readonly model?: string;
  readonly effort?: string;
  readonly acpPreset?: AcpPresetId;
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
  | {
      type: 'tool_result';
      callId: string;
      name: string;
      output?: unknown;
      isError?: boolean;
      turnIndex: number;
    }
  | {
      type: 'skill_load';
      skillName: string;
      path?: string;
      source: 'native-event' | 'file-read';
      turnIndex: number;
    }
  | {
      type: 'usage';
      /** Read only from pre-normalization frozen usage. */
      inputTokens?: number;
      uncachedInputTokens?: number;
      estimatedCostUsd?: number | null;
      pricingChannel?: 'billed' | 'quota-equivalent' | 'unpriced';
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
  | {
      readonly type: 'compaction';
      readonly turnIndex: number;
      readonly trigger: 'explicit';
      readonly preTokens?: number;
      readonly postTokens?: number;
    }
  | { type: 'diagnostic'; code: string; message: string };

export type Usage = Omit<Extract<EvalDriverEvent, { type: 'usage' }>, 'type'>;

export interface EvalSession {
  readonly sessionId: string | null;
  readonly runtimeCapabilities: EvalSessionRuntimeCapabilities; // openSession() 返回时已核验，供发送不可信证据前准入判定
  sendTurn(
    input: string,
    options?: { outputSchema?: Record<string, unknown>; signal?: AbortSignal },
  ): AsyncIterable<EvalDriverEvent>;
  compact?(options?: { signal?: AbortSignal }): AsyncIterable<EvalDriverEvent>;
  interrupt(): Promise<void>;
  close(): Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    cleanupConfirmed: boolean;
    diagnostics: string[];
  }>;
}

export interface EvalDriverInspectOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly acpPreset?: EvalSessionRequest['acpPreset'];
  readonly acpCommand?: readonly string[];
  readonly model?: string;
  readonly effort?: string;
  readonly timeoutMs?: number;
  readonly models?: boolean;
  readonly signal?: AbortSignal;
}

export interface EvalDriver {
  readonly id: EvalDriverId;
  inspect(options: EvalDriverInspectOptions): Promise<EvalDriverInspection>;
  inspectHostIsolation(options: {
    env: NodeJS.ProcessEnv;
    targetSkills: readonly string[];
    acpCommand?: readonly string[];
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

export interface EvalDriverModelInfo {
  readonly id: string;
  readonly displayName?: string;
  readonly description?: string;
  // Missing means unknown. An empty list means effort selection is unsupported.
  readonly efforts?: readonly string[];
  readonly defaultEffort?: string;
  readonly isDefault?: boolean;
  readonly source: 'dynamic' | 'builtin';
  readonly effectiveEndpoint?: EffectiveEndpointSummary;
}

export interface EvalDriverInspection {
  readonly explicitCompaction: 'native' | 'unsupported';
  readonly explicitSkillInjection: 'native-prefix' | 'unsupported';
  readonly instructionsInjection: 'native' | 'unsupported';
  readonly requestedModel?: string;
  readonly effectiveEndpoint?: EffectiveEndpointSummary;
  readonly driver: EvalDriverId;
  readonly acpPreset?: AcpPresetId;
  readonly available: boolean;
  readonly version: string | null;
  readonly credentialState: 'present' | 'missing' | 'unknown';
  readonly judgeSafety: Exclude<JudgeSafetyLevel, 'none'>;
  readonly readonlyFsEnforced: 'enforced' | 'none';
  readonly modelsSource?: 'dynamic' | 'builtin' | 'unavailable';
  readonly models?: readonly EvalDriverModelInfo[];
  readonly modelsDiagnostic?: string;
}

export interface EvalAgentRef {
  driver: EvalDriverId;
  acpPreset?: EvalSessionRequest['acpPreset'];
  acpCommand?: string[];
  model?: string;
  effort?: string;
  extraArgs?: string[];
}

export type EvalStopPolicy =
  { kind: 'turn-complete' } | { kind: 'after-first-skill-load'; maxSeconds?: number };

export interface WorkspaceGitCommitSpec {
  readonly message: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly delete?: readonly string[];
}

export interface WorkspaceGitSpec {
  readonly defaultBranch?: string;
  readonly commits: readonly WorkspaceGitCommitSpec[];
  readonly staged?: Readonly<Record<string, string>>;
  readonly unstaged?: Readonly<Record<string, string>>;
  readonly setupCommands?: readonly string[];
}

export interface GitStateCheck {
  readonly id: string;
  readonly kind: 'git-state';
  readonly required?: boolean;
  readonly headUnchanged?: boolean;
  readonly branch?: string;
  readonly clean?: boolean;
  readonly preservePaths?: readonly string[];
  readonly maxWorktrees?: number;
}

export interface GitPreservedPathState {
  readonly exists: boolean;
  readonly worktreeSha: string | null;
  readonly indexSha: string | null;
  readonly indexMode: string | null;
  readonly conflictStages?: Readonly<Partial<Record<'1' | '2' | '3', { readonly mode: string; readonly hash: string }>>>;
  readonly porcelainCode: string | null;
}

export interface GitStateSnapshot {
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly worktreeCount: number;
  readonly statusPorcelain: readonly string[];
  readonly preserved: Readonly<Record<string, GitPreservedPathState>>;
}

export type DeterministicCheck =
  | GitStateCheck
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

export type ScriptedReplyStep =
  | { readonly action: 'compact' }
  | string
  | { readonly matchPattern?: string; readonly reply: string }
  | {
      readonly branches: ReadonlyArray<{ readonly matchPattern: string; readonly reply: string }>;
      readonly defaultReply?: string;
    };

export type InteractionSpec =
  | { readonly mode: 'single-turn' }
  | { readonly mode: 'scripted'; readonly replies: readonly ScriptedReplyStep[]; readonly maxTurns?: number }
  | {
      readonly mode: 'simulated-user';
      readonly persona: string;
      readonly goal: string;
      readonly stopCondition: string;
      readonly maxTurns?: number; // resolved via case ?? suite.defaults ?? 6, valid 2..20
    };

export type EvalCheckV1 = DeterministicCheck | JudgeRubricCheck;

export interface EvalCaseV1 {
  id: string;
  title?: string;
  split?: 'train' | 'validation' | 'regression' | 'capability' | 'sanity';
  tags?: string[];
  applicableVariants?: string[];
  prompt: string;
  explicitSkill?: string;
  timeoutMs?: number;
  workspace?: {
    git?: WorkspaceGitSpec;
    files?: Record<string, string>;
    fixtureDir?: string;
    setupCommands?: string[];
    pathPrepend?: string[];
  };
  interaction?: InteractionSpec;
  stopPolicy?: EvalStopPolicy;
  checks: EvalCheckV1[];
  gradingPolicy?: { shortCircuitOnRequiredMechanicalFailure?: boolean };
  auditNotes?: { rationale?: string; minimalCounterexample?: string; errorCost?: 'high' | 'medium' | 'low' };
}

export const EVAL_TIERS = ['fast', 'standard', 'strong', 'frontier'] as const;
export type EvalTier = (typeof EVAL_TIERS)[number];
export type TargetResolutionSource = 'cli-profile' | 'cli-target' | 'cli-tier' | 'plan-profile' | 'plan-targets' | 'plan-tier' | 'suite-tier';

export interface EvalSuiteV1 {
  schemaVersion: 'aw.eval-suite.v1';
  suite: {
    id: string;
    title?: string;
    targetSkill?: string;
    targetTier?: EvalTier;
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

export type EvalTarget = {
  id: string;
  label?: string;
  materializationPlatform: PlatformTarget;
  agent: EvalAgentRef;
  judge?: EvalAgentRef;
  isolation?: 'default' | 'strict';
};

export interface EvalJudgingOptions {
  resume?: string;
  retryErrors?: boolean;
  concurrency?: number;
  judge?: EvalAgentRef;
  allowPartial?: boolean;
  strictIsolation?: boolean;
  allowUnrestrictedJudge?: boolean;
  signal?: AbortSignal;
}

export interface EvalRunPlanV1 {
  schemaVersion: 'aw.eval-plan.v1';
  metrics?: { primary?: 'itt' | 'valid'; baselineVariant?: string };
  failFastConsecutiveErrors?: number;
  suite: string | string[];
  filter?: { caseKeys?: readonly string[]; splits?: readonly string[]; tags?: readonly string[] };
  variants: Array<{ id: string; label?: string; subject: SubjectVariantSpec }>;
  profile?: string;
  targetTier?: EvalTier;
  targets?: Array<(
    | Omit<EvalTarget, 'judge'>
    | { ref: string; id?: string; label?: string; isolation?: 'default' | 'strict' }
  ) & { judge?: EvalAgentRef | string }>;
  cells?: Array<{ id: string; label?: string; variant: string; target: string }>;
  trials: number;
  concurrency?: number;
  timeoutMs?: number;
  userSimulator?: string | EvalAgentRef;
  grader?: { defaultJudge?: EvalAgentRef | string; allowUnrestrictedJudge?: boolean };
}
export type CaseDiscrimination =
  | 'no_baseline'
  | 'inconclusive_error_or_unscored'
  | 'ceiling_both_passed'
  | 'floor_both_failed'
  | 'tie_partial_failure'
  | 'net_gain'
  | 'regression';

export interface CaseSummaryMetrics {
  plannedCount: number;
  completedCount: number;
  completionRate: number | null;
  ittPassRate: number | null;
  validPassRate: number | null;
  baselineIttDelta?: number | null;
  dropGeTwoThirds?: boolean;
  discrimination?: CaseDiscrimination;
  targetSkillLoadRate?: number | null;
  unloadedPassCount?: number | null;
  skillLoadNullReason?: 'not_applicable' | 'observability_gap' | 'unknown';
  highImpactRegression?: boolean;
  persistentHighImpactFailure?: boolean;
  persistsInBaseline?: boolean;
  highImpactFailureKind?: 'behavioral_fail' | 'error_or_unscored' | 'mixed';
  medianDurationDeltaPct?: number | null;
  medianToolCalls?: number | null;
  medianToolCallsDeltaPct?: number | null;
}

export type CompareBreakdownDimension = 'suite' | 'tag' | 'explicitSkill';
export interface CompareBreakdownRow {
  dimension: CompareBreakdownDimension;
  key: string;
  totalPairs: number;
  validPairs: number;
  winsA: number;
  winsB: number;
  ties: number;
  errorPairs: number;
  netWinRate: number | null;
  signTestPValue: number | null;
}

export interface EvalConfiguredAgentRef {
  readonly driver: EvalDriverId;
  readonly acpPreset?: ConfiguredAcpPresetId; // 严禁 'custom' / acpCommand / extraArgs
  readonly model: string; // 非空，不以 '-' 开头，值禁敏感凭据特征
  readonly effort?: string; // /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
}

export interface EvalModelPricingRate {
  readonly inputPerMillionUsd: number;
  readonly cacheReadPerMillionUsd?: number;
  readonly outputPerMillionUsd: number;
  readonly thinkingPerMillionUsd?: number;
}
export interface EvalConfigProfileTargetV1 {
  readonly ref: string;
  readonly judge?: string;
}

export interface EvalConfigProfileV1 {
  readonly label?: string;
  readonly targets: readonly EvalConfigProfileTargetV1[];
  readonly defaultJudge?: string;
  readonly userSimulator?: string;
}

export interface EvalUserConfigV1 {
  readonly profiles?: Readonly<Record<string, EvalConfigProfileV1>>;
  readonly pricingOverrides?: Readonly<Record<string, EvalModelPricingRate>>;
  readonly schemaVersion: 'aw.eval-config.v1';
  readonly defaultJudge?: string | EvalConfiguredAgentRef;
  readonly judges?: Readonly<Record<string, EvalConfiguredAgentRef & { readonly label?: string }>>;
  readonly targets?: Readonly<
    Record<
      string,
      {
        readonly label?: string;
        readonly materializationPlatform: PlatformTarget;
        readonly agent: EvalConfiguredAgentRef;
        readonly tiers?: readonly EvalTier[];
        readonly default?: boolean;
      }
    >
  >;
}
export interface RegradeScope {
  readonly kind: 'subset' | 'full' | 'updated';
  readonly selectedCaseKeys: readonly string[];
  readonly selectedCaseCount: number;
  readonly coveredRunCaseCount: number;
  readonly addedCaseCount: number;
  readonly totalRunCaseCount: number;
}

export interface GradeComparisonScope {
  readonly sharedTrials: number;
  readonly onlyInBaseTrials: number;
  readonly onlyInCurrentTrials: number;
  readonly scopeMismatch: boolean;
}

export interface GradeComparisonFlip {
  readonly caseKey: string;
  readonly caseTitle?: string;
  readonly cellId: string;
  readonly cellLabel?: string;
  readonly attempt: number;
  readonly trialPath?: string;
  readonly fromStatus: string;
  readonly toStatus: string;
  readonly changedCheckIds: readonly string[];
}

export interface EvalWarning {
  readonly code:
    | 'compactionUnsupported'
  | 'explicitSkillUnsupported'
    | 'instructionsUnsupported'
    | 'unsafeOutputDirectory'
    | 'unconfiguredRoleSelection'
    | 'extraArgsDisclosed'
    | 'compareMultiTurnFinalOnly'
    | 'judgeMatchesSubsetOfTargets'
    | 'judgesDifferAcrossTargets'
    | 'ablatedRequiredTriggerPositive'
    | 'broadCommandBanMayBlockReadOnlyShell'
    | 'effortUnset'
    | 'pricingFetchFailed'
    | 'targetJudgeOverridesCleared'
    | 'targetTierMismatch'
    | 'stopPolicyMayCauseUnscored'
    | 'applicableVariantsEmptyMatch'
    | 'missingJudgeForRubric'
    | 'hostSharedIsolation'
    | 'unrestrictedJudgeCredentialRisk'
    | 'readonlyAgentEnforcementRequired'
    | 'caseExecutionModified'
    | 'missingFrozenTrial'
    | 'incompleteFrozenRun'
    | 'missingUserSimulator'
    | 'simulatorSafetyInsufficient'
    | 'hostIsolationConflict'
    | 'invalidArguments'
    | 'compareUnmatchedCases'
    | 'gradeScopeMismatch'
    | 'compareSimulatorMismatch'
    | 'compareTrajectoryLeakRisk'
    | 'emptyMatrix'
    | 'multiTurnCostUnboundedByTurnCount';
  readonly severity: 'warn' | 'blocking';
  readonly scope: 'suite' | 'plan' | 'target' | 'judge' | 'userSimulator' | 'compare';
  readonly ref?: string;
  readonly caseKey?: string;
  readonly message: string;
}

export type ConfigRoleOrigin = 'preset' | 'inline-plan' | 'suite-check' | 'cli-override' | 'frozen-snapshot';
export type InjectionApplicability = 'verified-applicable' | 'excluded' | 'pending-materialization';

export interface EvalDryRunReportV1 {
  readonly configLoaded: { readonly exists: boolean; readonly source: 'flag' | 'env' | 'default' | 'disabled' };
  readonly capabilityChecks?: ReadonlyArray<{
    readonly cellId: string;
    readonly caseKey?: string;
    readonly kind: 'explicitSkill' | 'instructions' | 'compaction';
    readonly applicability: InjectionApplicability;
    readonly supported: boolean;
  }>;
  readonly estimate?: EvalDryRunEstimate;
  readonly willFetchPricingCache?: boolean;
  readonly schemaVersion: 'aw.eval-dry-run.v1';
  readonly mode: 'run' | 'regrade' | 'compare';
  readonly userSimulator?: {
    readonly configOrigin: ConfigRoleOrigin;
    readonly agent?: EvalAgentRef;
    readonly effectiveEndpoint?: EffectiveEndpointSummary;
    readonly judgeSafety: JudgeSafetyLevel | 'missing';
    readonly isolation?: IsolationLevel;
    readonly blocked: boolean;
  };
  readonly humanSummary: string;
  readonly suites: ReadonlyArray<{
    readonly id: string;
    readonly title?: string;
    readonly targetSkill?: string;
    readonly targetTier?: EvalTier;
    readonly path: string;
  }>;
  readonly variants: ReadonlyArray<{ readonly id: string; readonly label?: string }>;
  readonly outputDir?: string;
  readonly defaultOutputRoot?: string;
  readonly autoAuthorizeLimit: number;
  readonly completedFrozenTrials?: number;
  readonly regradeScope?: RegradeScope;
  readonly regradeJobCount?: number;
  readonly runDir?: string;
  readonly targetResolutionSource?: TargetResolutionSource;
  readonly resolvedTargetTier?: EvalTier;
  readonly resolvedSuites: readonly string[];
  readonly selectedCaseCount: number;
  readonly explicitSkills?: ReadonlyArray<{ caseKey: string; skill: string }>;
  readonly applicableCellCount: number;
  readonly trials: number;
  readonly estimatedCalls: {
    readonly subjectTrials: number;
    readonly maxSubjectTurns: number;
    readonly maxCompactionCalls?: number;
    readonly maxJudgeCalls: number;
    readonly maxUserSimulatorCalls?: number;
    readonly maxEngineInvocations: number; // maxSubjectTurns + maxCompactionCalls + maxJudgeCalls + maxUserSimulatorCalls（不含单轮内工具循环底层请求）
    readonly hasMultiTurn: boolean;
    readonly hasShortCircuitableRubrics: boolean;
  };
  readonly sideEffects: {
    readonly targetExtraArgs?: ReadonlyArray<{ targetId: string; args: readonly string[] }>;
    readonly localGitFixtures?: readonly string[];
    readonly setupCommands: ReadonlyArray<{ caseKey: string; commands: readonly string[] }>;
    readonly pathPrepend: ReadonlyArray<{ caseKey: string; dirs: readonly string[] }>;
    readonly commandChecks: ReadonlyArray<{
      caseKey: string;
      checkId: string;
      command: readonly string[];
      runOnFrozenSnapshot: boolean;
    }>;
    readonly acpCommands: ReadonlyArray<{
      role: 'target' | 'judge';
      ref: string;
      command: readonly string[];
    }>;
    readonly awMaterializeVariants: readonly string[];
    readonly hasAnyExternalSideEffects: boolean;
  };
  readonly targets: ReadonlyArray<{
    readonly configOrigin: ConfigRoleOrigin;
    readonly id: string;
    readonly materializationPlatform: PlatformTarget;
    readonly agent: EvalAgentRef;
    readonly effectiveEndpoint?: EffectiveEndpointSummary;
    readonly isolation: {
      readonly level: IsolationLevel;
      readonly strictRequested: boolean;
      readonly detectedUserSkills: readonly string[];
      readonly conflictingSkills: readonly string[];
      readonly blocked: boolean;
    };
  }>;
  readonly judges: ReadonlyArray<{
    readonly configOrigin: ConfigRoleOrigin;
    readonly source: 'cli' | 'check' | 'target' | 'plan' | 'config' | 'missing';
    readonly targetId?: string;
    readonly ref?: string;
    readonly agent?: EvalAgentRef;
    readonly effectiveEndpoint?: EffectiveEndpointSummary;
    readonly judgeSafety: JudgeSafetyLevel | 'missing';
    readonly readonlyFsEnforced: 'enforced' | 'none';
    readonly requiresReadonlyAgent: boolean;
    readonly blocked: boolean;
    readonly credentialExposureRisk: boolean;
    readonly requiresExplicitOptIn?: 'allowUnrestrictedJudge';
  }>;
  readonly warnings: readonly EvalWarning[];
  readonly canAutoAuthorizeForExplicitUserRequest: boolean;
  readonly blockingReasons: readonly string[];
}

export interface BlindPairOrderResult {
  readonly order: 'AB' | 'BA';
  readonly rawWinner: 'first' | 'second' | 'tie';
  readonly mappedWinner: 'A' | 'B' | 'tie';
  readonly rationale: string;
  readonly keyDifferences: readonly string[];
}

export interface AnonymousComparisonPair {
  readonly usage?: Usage;
  readonly pairId: string;
  readonly caseKey: string;
  readonly caseTitle?: string;
  readonly attempt: number;
  readonly status: 'completed' | 'error';
  readonly winner: 'A' | 'B' | 'tie' | 'error';
  readonly positionBiasDetected: boolean;
  readonly summary: string;
  readonly keyDifferences: readonly string[];
  readonly sideA: { readonly snippet: string; readonly diffSummary?: string };
  readonly sideB: { readonly snippet: string; readonly diffSummary?: string };
  readonly abOrder?: BlindPairOrderResult;
  readonly baOrder?: BlindPairOrderResult;
  readonly diagnostics?: readonly string[];
}

export interface AnonymousComparisonSummary {
  readonly totalPairs: number;
  readonly validPairs: number;
  readonly decisivePairs: number;
  readonly ties: number;
  readonly positionBiasCount: number;
  readonly errorPairs: number;
  readonly skippedPairs: number;
  readonly skippedCases: ReadonlyArray<{ readonly caseKey: string; readonly reason: string }>;
  readonly unmatchedCases: ReadonlyArray<{ readonly caseKey: string; readonly presentIn: 'A' | 'B' }>;
  readonly warnings: readonly EvalWarning[]; // 严格匿名非识别告警（如 compareUnmatchedCases / compareSimulatorMismatch / compareTrajectoryLeakRisk）
  readonly resolvedJudge: EvalJudgeIdentity;
  readonly usage: Usage;
}

export interface BlindComparisonReport {
  readonly mode: 'compare-only';
  readonly blindOnly: true;
  readonly compareTitle: string; // 中性匿名标题，绝不含源 runName/目录名
  readonly summary: AnonymousComparisonSummary;
  readonly comparisons: readonly ComparisonItem[]; // 每项 revealable: false 且无 cellId/label
}

export interface RevealedSide {
  readonly runLabel: string; // 跨运行同名目录时自动上溯差异父目录保证唯一
  readonly cellId: string;
  readonly label: string; // 单运行为列标签；跨运行为 "<runLabel> · <cellLabel>"
  readonly variant: string;
  readonly target: string;
  readonly trialPath: string;
}

export interface ComparisonItem {
  readonly id: string;
  readonly caseKey: string;
  readonly caseTitle?: string;
  readonly winner: 'A' | 'B' | 'tie' | 'error';
  readonly winnerText: string;
  readonly positionBiasDetected: boolean;
  readonly summary: string;
  readonly revealable: boolean;
  readonly sideA: { readonly cellId?: string; readonly label?: string; readonly snippet: string };
  readonly sideB: { readonly cellId?: string; readonly label?: string; readonly snippet: string };
}

export type UsageCacheRole = 'subject' | 'grader' | 'userSimulator' | 'compareJudge';
export interface UsageSample {
  readonly durationMs: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
  readonly thinkingTokens: number;
  readonly costUsd?: number; // 仅实报现金通道记录，与 OAuth 隔离
}
export interface UsageBucket {
  readonly role: UsageCacheRole;
  readonly driver: EvalDriverId;
  readonly acpPreset?: ConfiguredAcpPresetId;
  readonly model: string;
  readonly effort: string; // 未指定记 'default'
  readonly channel: EffectiveEndpointSummary['channel'];
  readonly updatedAt: string;
  readonly samples: readonly UsageSample[]; // 有界滑窗 <= 32
}
export interface EvalUsageCacheV1 {
  readonly schemaVersion: 'aw.eval-usage-cache.v1';
  readonly buckets: readonly UsageBucket[]; // 有界 <= 256，LRU 淘汰
}

export interface DryRunEstimateRange { readonly min: number; readonly max: number }
export interface EvalDryRunEstimate {
  readonly basis: 'history' | 'partial-history' | 'insufficient-history';
  readonly minBucketSamples: number;
  readonly durationMsRange: DryRunEstimateRange | null; // 计入 concurrency 并发折算
  readonly estimatedApiCostUsdRange: DryRunEstimateRange | null;
  readonly billedCostUsdRange: DryRunEstimateRange | null; // 现金实报与 API 等价分列
  readonly pricedInvocationRatio: number; // 0..1
  readonly unpricedModels: readonly string[];
}

export type ReconcileCellStatus =
  | 'VERIFIED_CURRENT'
  | 'NEEDS_REGRADE_ONLY'
  | 'STALE_NEED_RERUN'
  | 'UNRUN_GAP';

export interface ReconcileSourceJudgeBinding {
  readonly kind: 'bound' | 'shortCircuitedOnly' | 'unknown';
  readonly bindingKey?: string;
  readonly identity?: EvalJudgeIdentity;
}

export interface ReconcileResultCounts {
  readonly passed: number;
  readonly failed: number;
  readonly unscoredCount: number;
  readonly errorCount: number;
}

export interface ReconcileGradeSource {
  readonly runDir: string;
  readonly gradeId: string;
  readonly scopeKind?: RegradeScope['kind'];
  readonly attempts: number;
  readonly judges: readonly ReconcileSourceJudgeBinding[];
  readonly result: ReconcileResultCounts;
}

export interface ReconcileRow {
  readonly caseKey: string;
  readonly cellId: string;
  readonly errorCost?: 'high' | 'medium' | 'low';
  readonly status: ReconcileCellStatus;
  readonly matchedAttempts: number;
  readonly regradableAttempts: number;
  readonly requiredTrials: number;
  readonly drifted?: readonly ('subject' | 'caseExecution' | 'grading' | 'targetConfig' | 'liveCheck' | 'incompleteRun' | 'insufficientTrials')[];
  readonly gradeSources?: readonly ReconcileGradeSource[];
  readonly heterogeneousJudges?: boolean;
  readonly latestResult?: ReconcileResultCounts;
}

export interface ReconcileReport {
  readonly indexedAttempts: number;
  readonly rows: readonly ReconcileRow[];
}
