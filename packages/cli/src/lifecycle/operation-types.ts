import type { CommandPluginAction } from './command-plugins.js';
import type { PreparedManagedCommandPackage } from '../utils/managed-command-materialization.js';
import type {
  CatalogGenerationActiveV1,
  CatalogGenerationCandidateEvidence,
  CatalogSourceImpact,
  PlatformName,
  PlatformSelection,
  Scope,
} from '../types.js';
import type { CliPrompt } from '../commands/runtime.js';
import type {
  PreApplyAuthorizationTarget,
  RebuildCommandResult,
  RebuildCommandRuntime,
} from '../commands/rebuild-command.js';
import { CatalogPreparationReadScope } from '../utils/catalog-operation-context.js';
import type { CatalogOperationContext } from '../utils/catalog-operation-context.js';
import type { PortablePreparation, PortableResidue, PortableTarget } from '../portable/recovery.js';
import type { DemandSnapshot } from '../recovery/demand.js';
import type { AgentId, DeploymentPreferences } from '../intent/deployment-preferences.js';
import type { ScopeContext } from '../intent/scope-context.js';
import type { RecoveryReceipt, RecoveryTarget } from '../recovery/receipt.js';
import type { NativeSharedReferenceView } from '../utils/native-demand.js';
import type { PreparedArtifactRenderResults } from '../utils/artifact-renderer.js';
import type { ManagedCommandWithdrawal } from '../commands/lifecycle-command-package.js';
import type { PluginIntent } from '../intent/intent-codec.js';
import type { NativeCliRunner } from '../utils/native-cli.js';
import type { DemandContribution, JointDemandSnapshot, JointDemandPlan, JointPlacement, ProjectSkillProvider } from '../recovery/joint-demand.js';

export type RecoveryCommand = 'sync' | 'install' | 'reinstall' | 'uninstall' | 'cleanup';
/** Borrowed during preparation. Returned plans must perform later checks independently. */
export interface RecoveryPreparationReads {
  catalogReadScope?: CatalogPreparationReadScope;
  portableGenerations?: Map<string, Promise<void>>;
  portableRenderResults?: PreparedArtifactRenderResults;
  nativeObservationBatch?: RebuildCommandRuntime['nativeObservationBatch'];
}

export interface RecoveryOptions {
  commandOutputsOnly?: boolean;
  /** Candidate target policy, committed only after the joint locked recheck. */
  preferences?: DeploymentPreferences;
  /** Read-only candidate context used before first-source activation. */
  catalogOperationContext?: import('../utils/catalog-operation-context.js').CatalogOperationContext;
  /** Compare the selected install sources before preparing deployment previews. */
  checkInstallCatalog?: (catalog: CatalogOperationContext | undefined, roots: readonly string[]) => void;
  signal?: AbortSignal;
  scope?: Scope;
  context?: Scope;
  existingOnly?: boolean;
  /** Standalone config apply can compare saved inputs with verified Native outputs. */
  comparePublishedConfigOutputs?: boolean;
  /** Internal precise updates may select members of the complete desired closure. */
  allowDependencySelectors?: boolean;
  keepDependencies?: boolean;
  /** Same-scope declarations selected for separate retired-plugin plans in this remove. */
  retiringCatalogRoots?: readonly string[];
  retireUnselectedTargets?: boolean;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  cliVersion: string;
  targets?: readonly string[];
  all?: boolean;
  yes?: boolean;
  force?: boolean;
  refresh?: boolean;
  scriptTimeoutMs?: number;
  interactive?: boolean;
  prompt?: CliPrompt;
  exactTargets?: readonly { pluginId: string; agent: AgentId; scope?: Scope }[];
  boundGraph?: import('./bound-graph.js').BoundProviderGraph;
  rebuildTargets?: readonly Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope'>[];
  demandOverride?: DemandSnapshot;
  /** User generic placements required only by a selected Project root in this sync. */
  inheritedPortableProviderIds?: readonly string[];
  /** Reviewed shared User outputs checked at each Portable consumer's publication. */
  portableProviderChecks?: ReadonlyMap<string, readonly PortablePreparation[]>;
  /** Reviewed scoped activation work for an existing shared Native provider. */
  nativeActivationOnlyTargets?: Array<{ pluginId: string; platform: PlatformName; scope: Scope }>;
  /** Preview-only exits which are independently checked by owned cleanup plans. */
  nativePlannedRetirements?: Array<{ pluginId: string; platform: PlatformName; scope: Scope }>;
  sharedReferenceView?: NativeSharedReferenceView;
  /** Exact active native target authorized by a parent ordinary remove, not outputs-only cleanup. */
  ordinaryNativeRemoval?: RebuildCommandRuntime['ordinaryNativeRemoval'];
}
export interface NativeTarget {
  pluginId: string;
  platform: PlatformName;
}
export interface NativeGroup {
  pluginIds: string[];
  platform: PlatformSelection;
  targets?: NativeTarget[];
  command: RecoveryCommand;
  preview: RebuildCommandResult;
}
export interface Footprint {
  path: string;
  pluginIds: string[];
  agent: AgentId;
  identity: string;
  sharedNative?: boolean;
  sharedMarketplaceSource?: string;
  nativeGroup?: number;
}
export interface RecoverySourceRefresh {
  sourceId: string;
  candidate: CatalogGenerationCandidateEvidence;
  previousActive: CatalogGenerationActiveV1 | null;
  configDigest: string;
  impact: CatalogSourceImpact;
  impactDigest: string;
}
export interface RecoveryPlan {
  command: RecoveryCommand;
  options: RecoveryOptions & { scope: Scope };
  joint?: JointRecoveryState;
  actionGraph?: import('./action-planner.js').ActionGraph;
  receipt: RecoveryReceipt;
  dependencyCleanupTargets?: Array<Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope'>>;
  plannedImpact: { declaration: boolean; preferences: boolean; config: boolean; outputs: boolean };
  changes: string[];
  warnings: string[];
  demand: DemandSnapshot;
  context: ScopeContext;
  originalIntent: string;
  preferencesEvidence: string;
  declaration?: string[];
  preferences?: DeploymentPreferences;
  nativeGroups: NativeGroup[];
  standaloneCommands?: { entries: CommandPluginAction[]; candidates: Map<string, Promise<PreparedManagedCommandPackage>> };
  portableCommandWithdrawals?: ManagedCommandWithdrawal[];
  portableGroups: PortablePreparation[];
  portableProtectionGroups: PortablePreparation[];
  preApplyAuthorization?: PreApplyAuthorizationTarget[];
  runtime: RebuildCommandRuntime;
  portableResidues: Array<{ kind: 'cleanup' | 'delivery-switch'; pluginId: string;
    agents: AgentId[]; observation: PortableResidue; retainedTargets?: PortableTarget[] }>;
  sourceRefreshes: RecoverySourceRefresh[];
  sourceRefreshFailures: Array<{ sourceId: string; code: string }>;
  blockExecution: boolean;
}
export interface JointRecoveryState {
  snapshot: JointDemandSnapshot;
  demand: JointDemandPlan;
  unplacedRoots: JointDemandPlan['roots'];
  selectedContributions: ReadonlyMap<JointPlacement, DemandContribution[]>;
  children: RecoveryPlan[];
  originalOptions: RecoveryOptions;
  providerChecks: Array<Pick<ProjectSkillProvider, 'pluginId' | 'target' | 'sourceIdentity'> & {
    projectCopy?: ProjectSkillProvider['projectCopy'];
  }>;
  providerRetirements: Set<string>;
  originalNativeRunner?: NativeCliRunner;
  targetOrder?: Map<string, number>;
  selectors: string[];
  declaration?: { scope: Scope; value: PluginIntent };
  existingOutputTargets?: readonly Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope'>[];
  evidence: string;
}
export type { CheckedPortableProgress } from '../portable/recovery.js';
