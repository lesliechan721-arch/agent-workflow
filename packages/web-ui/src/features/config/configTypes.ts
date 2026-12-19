import type {
  ConfigProfileLayer,
  Confirmation,
  Diagnostic,
  LifecycleNodeResult,
  LocaleResolutionMeta,
  PlatformTarget,
  RootTargetStatus,
} from '../../types.ts';

export type ConfigScalar = string | number | boolean;
export type ConfigScalarArray = Array<string | number | boolean>;
export type ConfigScalarObject = Record<string, ConfigScalar>;
export type ConfigObject = Record<string, unknown>;

export type ConfigStringFormat =
  | 'identifier'
  | 'slug'
  | 'semver'
  | 'url'
  | 'hostname'
  | 'email';

export interface ConfigPreset {
  id: string;
  title: string;
  description?: string;
  value: unknown;
  recommended?: boolean;
}

export interface ConfigChoices {
  allowCustom: boolean;
  presets: ConfigPreset[];
}

export interface ConfigStringValidation {
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: ConfigStringFormat;
}

export interface ConfigValidation {
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: ConfigStringFormat;
  integer?: boolean;
  minimum?: number;
  maximum?: number;
  multipleOf?: number;
  minProperties?: number;
  maxProperties?: number;
  key?: ConfigStringValidation;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  uniqueBy?: string;
}

export interface ConfigValueRef {
  plugin?: string;
  field: string;
  key: string;
  label?: string;
  include?: ConfigScalar[];
}

export interface ConfigSuggestionsDeclaration {
  plugin?: string;
  provider: string;
  hint?: string;
  dependsOn?: string[];
  targets?: string[];
  title?: string;
  description?: string;
}

export interface ConfigVariantBranch {
  properties: Record<string, ConfigSchemaField>;
}

export interface ConfigObjectVariants {
  discriminator: string;
  missing?: string;
  cases: Record<string, ConfigVariantBranch>;
  otherwise?: ConfigVariantBranch;
}

export interface ConfigSchemaField {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'set';
  title?: string;
  description?: string;
  default?: unknown;
  required?: boolean;
  sensitive?: boolean;
  platformOnly?: boolean;
  clearsOnChange?: string[];
  const?: ConfigScalar;
  valueRef?: ConfigValueRef;
  suggestions?: ConfigSuggestionsDeclaration;
  choices?: ConfigChoices;
  validation?: ConfigValidation;
  properties?: Record<string, ConfigSchemaField>;
  additionalProperties?: false | ConfigSchemaField;
  variants?: ConfigObjectVariants;
  items?: ConfigSchemaField;
}

export interface ConfigPresentationGroup {
  id: string;
  title: string;
  description?: string;
  fields: string[];
  advanced?: boolean;
}

export interface ConfigJoinSummaryPart {
  path: string;
  format?: 'raw' | 'choiceTitle' | 'count' | 'list';
}

export interface ConfigJoinSummary {
  kind: 'join';
  parts: ConfigJoinSummaryPart[];
  separator: string;
  missing: string;
  omitMissing?: boolean;
}

export interface ConfigFieldView {
  summary?: string;
  itemSummary?: string;
  propertyViews?: Record<string, { itemSummary?: string }>;
}

export interface ConfigPresentation {
  groups?: ConfigPresentationGroup[];
  summaries?: Record<string, ConfigJoinSummary>;
  fieldViews?: Record<string, ConfigFieldView>;
}

export interface ConfigSchemaData {
  configSchemaVersion?: number;
  plugin?: string;
  pluginName?: string;
  pluginId?: string;
  sourceId?: string;
  platform?: string;
  configurableLayers?: ConfigProfileLayer[];
  fields?: Record<string, ConfigSchemaField>;
  presentation?: ConfigPresentation;
  i18n?: LocaleResolutionMeta;
  schema?: {
    source?: string;
    platform?: string;
    identity?: string;
    pluginVersion?: string;
    manifestDigest?: string;
  };
}

export type ConfigSourceLayer = 'default' | 'common' | 'platform' | null;

export interface ConfigFieldIssue {
  type?: string;
  code?: string;
  key?: string;
  source?: string;
  path?: unknown;
  message?: string;
}

export interface ConfigFieldEntry {
  key: string;
  title?: string;
  kind?: string;
  reserved?: boolean;
  writable?: boolean;
  canSet?: boolean;
  canUnset?: boolean;
  valueState: 'configured' | 'default' | 'unset' | 'invalid' | 'missing' | string;
  effectiveValue: unknown;
  sourceLayer: ConfigSourceLayer;
  storedValue?: unknown;
  storedSourceLayer?: 'common' | 'platform';
  invalidOverride?: {
    sourceLayer?: 'default' | 'common' | 'platform';
    issues?: ConfigFieldIssue[];
  };
  fallback?: {
    state?: 'valid' | 'invalid' | 'missing';
    effectiveValue?: unknown;
    sourceLayer?: 'default' | 'common' | 'platform';
    issues?: ConfigFieldIssue[];
  };
  value?: unknown;
  source?: string;
  matchedPreset?: string | null;
  valid?: boolean;
  issues?: ConfigFieldIssue[];
}

export interface ConfigGetData {
  plugin?: string;
  pluginName?: string;
  pluginId?: string;
  platform?: string;
  configurableLayers?: ConfigProfileLayer[];
  fields?: ConfigFieldEntry[];
}

export interface SuggestionBase {
  title: string;
  description?: string;
  recommended?: boolean;
  source?: string;
}

export interface ScalarSuggestionItem extends SuggestionBase {
  value: ConfigScalar | ConfigScalarArray;
}

export interface ObjectSuggestionChildItem extends SuggestionBase {
  set?: Record<string, unknown>;
  unset?: string[];
  recommendedHints?: string[];
}

export interface ObjectSuggestionItem extends ObjectSuggestionChildItem {
  children?: {
    title?: string;
    items: ObjectSuggestionChildItem[];
  };
}

export type ConfigSuggestionItem = ScalarSuggestionItem | ObjectSuggestionItem;

export interface ConfigSuggestionsResponseData {
  pluginId?: string;
  fieldPath?: Array<string | number>;
  layer?: string;
  provider?: string;
  providerPluginId?: string;
  kind?: 'scalar' | 'set' | 'object';
  status?: 'ok' | 'not-applicable' | 'no-probe' | 'unavailable';
  items?: ConfigSuggestionItem[];
  message?: string;
  diagnostics?: Array<{ code: string; message: string }>;
}

export interface ConfigApplyData {
  state?: 'succeeded' | 'applied' | 'partial' | 'failed' | 'skipped' | 'unavailable';
  reason?: string;
  nodeResults?: LifecycleNodeResult[];
  rootResults?: RootTargetStatus[];
  commandResults?: Array<{
    packageId?: string;
    selector?: string;
    action?: string;
    state?: string;
    blockerCodes?: string[];
  }>;
}

export interface ConfigMutationData {
  configWrite?: 'succeeded' | 'failed' | 'skipped';
  apply?: ConfigApplyData;
  confirmation?: Confirmation | null;
  affectedFields?: Array<{
    key: string;
    title?: string;
    action: 'set' | 'unset' | 'reset';
    stale?: boolean;
  }>;
  updatedKeys?: string[];
  removedKeys?: string[];
  resetDisposition?: string;
  otherProjectsMayRequireSync?: boolean;
}

export type SensitiveDraftState =
  | { mode: 'keep' }
  | { mode: 'set'; value: string }
  | { mode: 'clear' };

export type ConfigLayerSelection = 'all' | PlatformTarget;

export interface DerivedConfigSection {
  id: string;
  title: string;
  description?: string;
  advanced?: boolean;
  fieldKeys: string[];
  kind: 'scalars' | 'collection' | 'group';
  primaryFieldKey?: string;
}

export interface ValidationErrors {
  /** Keyed by dot path, e.g. "subagentCommands.0.key" or "routingMode" */
  byPath: Record<string, string>;
}

export interface PerAgentApplyEntry {
  target: PlatformTarget;
  status: 'applied' | 'unconfirmed' | 'failed' | 'partial' | 'blocked' | 'skipped';
  retryable: boolean;
  blockerCodes: readonly string[];
}

export interface ConfigReceiptBanner {
  kind: 'saved-only' | 'saved-applied' | 'saved-skipped' | 'saved-partial' | 'reset-done' | 'error';
  savedOk: boolean;
  applyState?: string;
  applyReason?: string;
  agents: PerAgentApplyEntry[];
  retryableTargets: PlatformTarget[];
  diagnostics: Diagnostic[];
  otherProjectsMayRequireSync?: boolean;
  message?: string;
}

export interface SuggestionsModalTarget {
  fieldPath: string;
  title: string;
  description?: string;
  kind: 'scalar' | 'set' | 'object';
  deps: Record<string, unknown>;
  /** Logical hint from schema metadata (never localized) */
  hint?: string;
  onApplyScalar?: (value: ConfigScalar | ConfigScalarArray) => void;
  onApplyObjectPatch?: (patch: { set?: Record<string, unknown>; unset?: string[] }) => void;
}
