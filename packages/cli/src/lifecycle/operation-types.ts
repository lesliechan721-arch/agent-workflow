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
import type { GenericCommandPublication, ManagedCommandWithdrawal } from '../commands/lifecycle-command-package.js';
import type { PluginIntent } from '../intent/intent-codec.js';
import type { NativeCliRunner } from '../utils/native-cli.js';
import type { DemandContribution, JointDemandSnapshot, JointDemandPlan, JointPlacement, ProjectSkillProvider } from '../recovery/joint-demand.js';

export type RecoveryCommand = 'sync' | 'install' | 'reinstall' | 'uninstall' | 'cleanup';
// One platform and scope per queue. Only its coordinator advances these in order.
export interface NativePreparationPhases {
  render: Array<() => Promise<void>>;
  seal: Array<() => Promise<void>>;
  cancel: Array<() => Promise<unknown>>;
}

/** Borrowed during preparation. Returned plans must perform later checks independently. */
export interface RecoveryPreparationReads {
  phases?: NativePreparationPhases;
  catalogReadScope?: CatalogPreparationReadScope;
  portableGenerations?: Map<string, Promise<void>>;
  portableRenderResults?: PreparedArtifactRenderResults;
  nativeObservationBatch?: RebuildCommandRuntime['nativeObservationBatch'];
}

export interface RecoveryOptions {
  commandOutputsOnly?: boolean;
  /** Candidate target policy, committed only after the joint locked recheck. */
  preferences?: DeploymentPreferences;
  /** Authorizes replacing a reviewed invalid regular preferences file with the empty candidate. */
  resetInvalidPreferences?: boolean;
  /** Even a new locked preparation follows a source activation in this invocation. */
  sourceActivatedInCurrentCommand?: true;
  /** Read-only candidate context used before first-source activation. */
  catalogOperationContext?: import('../utils/catalog-operation-context.js').CatalogOperationContext;
  /** Preview-only reuse mode (`pinned` only for controlled unactivated candidates prior to activation). */
  catalogContextMode?: 'pinned' | 'current';
  /** Read-only dry-run preview: keep portable generations ephemeral under $AW_HOME/tmp and avoid persistent cwd dirs. */
  dryRun?: boolean;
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
  /** Unlocked source refresh failures carried into locked recheck without re-probing remote sources under lock. */
  recordedSourceRefreshFailures?: readonly { sourceId: string; code: string }[];
  scriptTimeoutMs?: number;
  interactive?: boolean;
  prompt?: CliPrompt;
  exactTargets?: readonly { pluginId: string; agent: AgentId; scope?: Scope }[];
  filterExactTargets?: boolean;
  boundGraph?: import('./bound-graph.js').BoundProviderGraph;
  rebuildTargets?: readonly Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope'>[];
  demandOverride?: DemandSnapshot;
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
export type StaticHealthyNoopPermissionEvidence =
  | {
      readonly kind: 'host-permissions';
      readonly claims: readonly import('../platforms/permission-sidecar.js').PermissionClaim[];
      readonly settingsPath: string;
      readonly policyKey: string;
      readonly contentDigest: string;
    }
  | {
      readonly kind: 'claude-permissions';
      readonly settingsPath: string;
      readonly ownerKey: string;
      readonly desired: import('../generators/permissions.js').ClaudePermissions;
    }
  | {
      readonly kind: 'claude-permissions-absent';
      readonly settingsPath: string;
      readonly ownerKey: string;
    }
  | {
      readonly kind: 'codex-rules';
      readonly rulesDir: string;
      readonly policyKey: string;
      readonly files: ReadonlyArray<{ readonly path: string; readonly contentDigest: string }>;
    };
export interface StaticHealthyNoopTarget {
  readonly pluginId: string;
  readonly platform: PlatformName;
  readonly scope: Scope;
  readonly bindings: readonly import('../platforms/contracts.js').DeploymentBinding[];
  readonly clientProducts: readonly {
    readonly id: string;
    readonly product: import('../platforms/discovery.js').ProductInstallation['product'];
    readonly version: string | null;
    readonly availability: import('../platforms/discovery.js').Availability;
    readonly entry: import('../platforms/discovery.js').HostEntry | null;
  }[];
  readonly footprintPaths: readonly {
    readonly path: string;
    readonly shared?: boolean;
  }[];
  readonly expectedDeployments: Readonly<Record<string, {
    readonly packageVersion?: string;
    readonly packageContentDigest?: string;
    readonly packageInputDigest?: string;
    readonly nativePackageContentDigest?: string;
    readonly permissions?: StaticHealthyNoopPermissionEvidence;
    readonly supplement?: {
      readonly inputDigest: string;
      readonly outputDigest: string;
      readonly fileNames: readonly string[];
      readonly supplementRoot?: string;
      readonly physicalKey?: string;
    };
    readonly cleanSupplementDir?: {
      readonly supplementRoot: string;
      readonly physicalKey: string;
    };
  }>>;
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
  staticHealthyNoopTargets?: StaticHealthyNoopTarget[];
  standaloneCommands?: { entries: CommandPluginAction[]; candidates: Map<string, Promise<PreparedManagedCommandPackage>> };
  genericCommandPublications?: GenericCommandPublication['action'][];
  portableCommandWithdrawals?: ManagedCommandWithdrawal[];
  portableGroups: PortablePreparation[];
  portableProtectionGroups: PortablePreparation[];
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
  sourceActivatedInCurrentCommand?: true;
  targetOrder?: Map<string, number>;
  selectors: string[];
  declaration?: { scope: Scope; value: PluginIntent };
  existingOutputTargets?: readonly Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope'>[];
  evidence: string;
}
export type { CheckedPortableProgress } from '../portable/recovery.js';
