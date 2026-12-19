import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type {
  ConfigProfileDocumentDto,
  ConfigProfileFieldDiffDto,
  ConfigProfileIssueDto,
  ConfigProfileLayer,
  ConfigProfileLayerPatchDto,
  ConfigProfilePluginEntryDto,
  ConfigProfileUnsetEffectiveProjectionDto,
  ConfirmationEffect,
  Diagnostic,
  DiagnosticSubject,
  PlatformTarget,
  SourceStatusEntry,
  UiLocale,
} from '../../types.ts';
import { cloneValue, deepEqual } from '../config/configEngine.ts';
import { formatProfileMessage, getProfileMessages } from './profileMessages.ts';

export type OfflineFieldMode = 'set' | 'unset' | 'excluded';

export interface RedactedFieldCoordinate {
  pluginId: string;
  layer: ConfigProfileLayer;
  fieldKey: string;
}

export function makeRedactedFieldKey(
  pluginId: string,
  layer: ConfigProfileLayer,
  fieldKey: string,
): string {
  return `${pluginId}\0${layer}\0${fieldKey}`;
}

export function makeScopedKvKey(
  pluginId: string,
  layer: ConfigProfileLayer,
  kvScopePath: string,
): string {
  return `${pluginId}\0${layer}\0${kvScopePath}`;
}

export function parseScopedKvKey(
  scopedKey: string,
): { pluginId: string; layer: ConfigProfileLayer; kvScopePath: string } | null {
  const first = scopedKey.indexOf('\0');
  if (first === -1) return null;
  const second = scopedKey.indexOf('\0', first + 1);
  if (second === -1) return null;
  return {
    pluginId: scopedKey.slice(0, first),
    layer: scopedKey.slice(first + 1, second) as ConfigProfileLayer,
    kvScopePath: scopedKey.slice(second + 1),
  };
}

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function isValidProfileId(id: string): boolean {
  if (!PROFILE_ID_RE.test(id)) return false;
  if (id === '.' || id === '..') return false;
  if (WIN_RESERVED_RE.test(id)) return false;
  return true;
}

export function suggestProfileIdFromName(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 48);
  if (ascii && isValidProfileId(ascii)) return ascii;
  return `profile-${Date.now().toString(36).slice(-5)}`;
}

export function formatLayerLabel(layer: ConfigProfileLayer, locale: UiLocale): string {
  if (layer === 'common') return getProfileMessages(locale).layerCommon;
  return TARGET_DISPLAY_NAMES[layer]?.[locale] ?? layer;
}

export function formatDiffValue(value: unknown, locale: UiLocale): string {
  const pm = getProfileMessages(locale);
  if (value === undefined || value === null) return pm.valueNotSet;
  if (value === '[redacted]') return pm.valueRedacted;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const allScalar = value.every(
      (item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean',
    );
    if (allScalar) return value.map(String).join(', ');
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function formatConfigIssueMessage(
  issue: Pick<ConfigProfileIssueDto, 'type' | 'code'>,
  locale: UiLocale,
): string {
  const pm = getProfileMessages(locale);
  if (issue.type === 'missing-required' || issue.code === 'required') {
    return pm.issueRequired;
  }
  switch (issue.code) {
    case 'valueRef':
    case 'valueRefMissing':
      return pm.issueValueRef;
    case 'valueRefSource':
      return pm.issueValueRefSource;
    case 'valueRefReserved':
      return pm.issueValueRefReserved;
    case 'type':
      return pm.issueType;
    case 'const':
      return pm.issueConst;
    case 'choice':
    case 'choices':
      return pm.issueChoice;
    case 'format':
    case 'pattern':
    case 'minLength':
    case 'maxLength':
      return pm.issueFormat;
    case 'minimum':
    case 'maximum':
    case 'integer':
    case 'multipleOf':
      return pm.issueRange;
    case 'minItems':
    case 'maxItems':
    case 'uniqueItems':
    case 'uniqueBy':
    case 'minProperties':
    case 'maxProperties':
    case 'additionalProperty':
    case 'variant':
    case 'dangerousKey':
    case 'unknownField':
    case 'platformOnlyProperty':
    case 'maxBytes':
      return pm.issueConstraint;
    default:
      return pm.issueGeneric;
  }
}

export function formatUnsetProjection(
  projection: ConfigProfileUnsetEffectiveProjectionDto | undefined,
  locale: UiLocale,
): {
  text: string;
  isInvalid: boolean;
  isUnverifiable: boolean;
  issueMessages: string[];
  rawIssueMessages: string[];
} {
  const pm = getProfileMessages(locale);
  if (!projection) {
    return {
      text: pm.unsetUnverifiable,
      isInvalid: false,
      isUnverifiable: true,
      issueMessages: [],
      rawIssueMessages: [],
    };
  }
  if (projection.validity === 'missing' || projection.sourceLayer === 'missing') {
    return {
      text: pm.unsetToMissing,
      isInvalid: false,
      isUnverifiable: false,
      issueMessages: [],
      rawIssueMessages: [],
    };
  }
  if (projection.validity === 'invalid') {
    const text =
      projection.sourceLayer === 'common'
        ? pm.unsetInvalidCommon
        : projection.sourceLayer === 'default'
          ? pm.unsetInvalidDefault
          : pm.unsetInvalidGeneric;
    const issues = projection.issues ?? [];
    const issueMessages = Array.from(
      new Set(issues.map((issue) => formatConfigIssueMessage(issue, locale))),
    );
    const rawIssueMessages = issues
      .map((i) => i.message)
      .filter((msg): msg is string => Boolean(msg && msg.trim().length > 0));
    return { text, isInvalid: true, isUnverifiable: false, issueMessages, rawIssueMessages };
  }
  const valStr = formatDiffValue(projection.value, locale);
  if (projection.sourceLayer === 'common') {
    return {
      text: `${pm.unsetToCommonPrefix}${valStr}${pm.unsetToCommonSuffix}`,
      isInvalid: false,
      isUnverifiable: false,
      issueMessages: [],
      rawIssueMessages: [],
    };
  }
  return {
    text: `${pm.unsetToDefaultPrefix}${valStr}${pm.unsetToDefaultSuffix}`,
    isInvalid: false,
    isUnverifiable: false,
    issueMessages: [],
    rawIssueMessages: [],
  };
}

export interface DiffGroup {
  key: string;
  pluginId: string;
  layer: ConfigProfileLayer;
  items: ConfigProfileFieldDiffDto[];
}

export function groupDiffsByPluginLayer(diffs: readonly ConfigProfileFieldDiffDto[]): DiffGroup[] {
  const map = new Map<string, DiffGroup>();
  for (const d of diffs) {
    const key = `${d.pluginId}::${d.layer}`;
    let group = map.get(key);
    if (!group) {
      group = { key, pluginId: d.pluginId, layer: d.layer, items: [] };
      map.set(key, group);
    }
    group.items.push(d);
  }
  return Array.from(map.values());
}

export function makeLayerKey(pluginId: string, layer: ConfigProfileLayer): string {
  return `${pluginId}::${layer}`;
}

export function parseLayerKey(key: string): { pluginId: string; layer: ConfigProfileLayer } {
  const idx = key.lastIndexOf('::');
  if (idx === -1) return { pluginId: key, layer: 'common' };
  return {
    pluginId: key.slice(0, idx),
    layer: key.slice(idx + 2) as ConfigProfileLayer,
  };
}

export function splitPluginId(pluginId: string): { sourceId: string; pluginName: string } {
  const idx = pluginId.indexOf('/');
  if (idx === -1) return { sourceId: '', pluginName: pluginId };
  return {
    sourceId: pluginId.slice(0, idx),
    pluginName: pluginId.slice(idx + 1),
  };
}

export function getLayerPatch(
  doc: ConfigProfileDocumentDto,
  pluginId: string,
  layer: ConfigProfileLayer,
): ConfigProfileLayerPatchDto | undefined {
  if (!Object.hasOwn(doc.plugins, pluginId)) return undefined;
  const entry = doc.plugins[pluginId];
  if (!entry) return undefined;
  if (layer === 'common') return entry.common;
  if (!entry.platforms || !Object.hasOwn(entry.platforms, layer)) return undefined;
  return entry.platforms[layer];
}

export function getFieldModeInPatch(
  patch: ConfigProfileLayerPatchDto | undefined,
  fieldKey: string,
): OfflineFieldMode {
  if (!patch) return 'excluded';
  if (patch.set && Object.hasOwn(patch.set, fieldKey)) return 'set';
  if (patch.unset?.includes(fieldKey)) return 'unset';
  return 'excluded';
}

export function extractIncludedLayerKeys(doc: ConfigProfileDocumentDto): string[] {
  const keys: string[] = [];
  for (const [pluginId, entry] of Object.entries(doc.plugins)) {
    if (entry.common) {
      keys.push(makeLayerKey(pluginId, 'common'));
    }
    if (entry.platforms) {
      for (const platform of Object.keys(entry.platforms) as PlatformTarget[]) {
        if (entry.platforms[platform]) {
          keys.push(makeLayerKey(pluginId, platform));
        }
      }
    }
  }
  return keys;
}

export function countPatchFields(patch: ConfigProfileLayerPatchDto | undefined): number {
  if (!patch) return 0;
  const setCount = patch.set ? Object.keys(patch.set).length : 0;
  const unsetCount = patch.unset ? patch.unset.length : 0;
  return setCount + unsetCount;
}

export function countDocumentManagedFields(doc: ConfigProfileDocumentDto): number {
  let total = 0;
  for (const entry of Object.values(doc.plugins)) {
    total += countPatchFields(entry.common);
    if (entry.platforms) {
      for (const patch of Object.values(entry.platforms)) {
        total += countPatchFields(patch);
      }
    }
  }
  return total;
}

export function findUnserializableSetFields(
  doc: ConfigProfileDocumentDto,
): RedactedFieldCoordinate[] {
  const invalid: RedactedFieldCoordinate[] = [];
  for (const [pluginId, entry] of Object.entries(doc.plugins)) {
    const checkPatch = (layer: ConfigProfileLayer, patch?: ConfigProfileLayerPatchDto): void => {
      if (!patch?.set) return;
      for (const [fieldKey, val] of Object.entries(patch.set)) {
        if (val === undefined) {
          invalid.push({ pluginId, layer, fieldKey });
        }
      }
    };
    checkPatch('common', entry.common);
    if (entry.platforms) {
      for (const [platform, patch] of Object.entries(entry.platforms)) {
        checkPatch(platform as PlatformTarget, patch);
      }
    }
  }
  return invalid;
}

export function resolvePluginSourceIdentity(
  pluginId: string,
  sources: readonly SourceStatusEntry[],
  existingDoc?: ConfigProfileDocumentDto,
): string {
  const existing =
    existingDoc && Object.hasOwn(existingDoc.plugins, pluginId)
      ? existingDoc.plugins[pluginId]?.binding?.sourceIdentity
      : undefined;
  if (existing) return existing;
  const { sourceId } = splitPluginId(pluginId);
  const matched = sources.find((s) => s.sourceId === sourceId);
  return matched?.configuredSourceIdentity ?? `source:${sourceId || 'unknown'}`;
}

export function updateDraftField(
  doc: ConfigProfileDocumentDto,
  pluginId: string,
  layer: ConfigProfileLayer,
  fieldKey: string,
  mode: OfflineFieldMode,
  value: unknown,
  sourceIdentity: string,
): ConfigProfileDocumentDto {
  const prevEntry = Object.hasOwn(doc.plugins, pluginId) ? doc.plugins[pluginId] : undefined;
  if (!prevEntry && mode === 'excluded') return doc;

  const entry: ConfigProfilePluginEntryDto = prevEntry
    ? {
        binding: prevEntry.binding,
        ...(prevEntry.common ? { common: prevEntry.common } : {}),
        ...(prevEntry.platforms ? { platforms: { ...prevEntry.platforms } } : {}),
      }
    : { binding: { kind: 'source', sourceIdentity } };

  const prevPatch: ConfigProfileLayerPatchDto | undefined =
    layer === 'common' ? entry.common : entry.platforms?.[layer];

  const nextSet: Record<string, unknown> = { ...(prevPatch?.set ?? {}) };
  let nextUnset: string[] = [...(prevPatch?.unset ?? [])];

  if (mode === 'set') {
    // Structural sharing: preserve object references (e.g. object-array row WeakMap identities)
    nextSet[fieldKey] = value;
    nextUnset = nextUnset.filter((k) => k !== fieldKey);
  } else if (mode === 'unset') {
    delete nextSet[fieldKey];
    if (!nextUnset.includes(fieldKey)) nextUnset.push(fieldKey);
  } else {
    delete nextSet[fieldKey];
    nextUnset = nextUnset.filter((k) => k !== fieldKey);
  }

  const cleanedPatch: ConfigProfileLayerPatchDto = {};
  if (Object.keys(nextSet).length > 0) cleanedPatch.set = nextSet;
  if (nextUnset.length > 0) cleanedPatch.unset = nextUnset;

  const nextPlugins: Record<string, ConfigProfilePluginEntryDto> = { ...doc.plugins };

  if (!cleanedPatch.set && !cleanedPatch.unset) {
    if (layer === 'common') {
      delete entry.common;
    } else if (entry.platforms) {
      delete entry.platforms[layer];
      if (Object.keys(entry.platforms).length === 0) delete entry.platforms;
    }
    if (!entry.common && (!entry.platforms || Object.keys(entry.platforms).length === 0)) {
      delete nextPlugins[pluginId];
    } else {
      nextPlugins[pluginId] = entry;
    }
  } else {
    if (layer === 'common') {
      entry.common = cleanedPatch;
    } else {
      entry.platforms = entry.platforms ?? {};
      entry.platforms[layer] = cleanedPatch;
    }
    nextPlugins[pluginId] = entry;
  }

  return {
    ...doc,
    plugins: nextPlugins,
  };
}

export function removeLayerFromDraft(
  doc: ConfigProfileDocumentDto,
  pluginId: string,
  layer: ConfigProfileLayer,
): ConfigProfileDocumentDto {
  const prevEntry = Object.hasOwn(doc.plugins, pluginId) ? doc.plugins[pluginId] : undefined;
  if (!prevEntry) return doc;

  const entry: ConfigProfilePluginEntryDto = {
    binding: prevEntry.binding,
    ...(prevEntry.common ? { common: prevEntry.common } : {}),
    ...(prevEntry.platforms ? { platforms: { ...prevEntry.platforms } } : {}),
  };

  if (layer === 'common') {
    delete entry.common;
  } else if (entry.platforms) {
    delete entry.platforms[layer];
    if (Object.keys(entry.platforms).length === 0) delete entry.platforms;
  }

  const nextPlugins: Record<string, ConfigProfilePluginEntryDto> = { ...doc.plugins };
  if (!entry.common && (!entry.platforms || Object.keys(entry.platforms).length === 0)) {
    delete nextPlugins[pluginId];
  } else {
    nextPlugins[pluginId] = entry;
  }

  return {
    ...doc,
    plugins: nextPlugins,
  };
}

export function normalizeProfileDocument(doc: ConfigProfileDocumentDto): ConfigProfileDocumentDto {
  const plugins: Record<string, ConfigProfilePluginEntryDto> = {};
  for (const [pluginId, entry] of Object.entries(doc.plugins)) {
    const cleanPatch = (p?: ConfigProfileLayerPatchDto): ConfigProfileLayerPatchDto | undefined => {
      if (!p) return undefined;
      const out: ConfigProfileLayerPatchDto = {};
      if (p.set && Object.keys(p.set).length > 0) out.set = cloneValue(p.set);
      if (p.unset && p.unset.length > 0) out.unset = [...new Set(p.unset)].sort();
      return out.set || out.unset ? out : undefined;
    };
    const common = cleanPatch(entry.common);
    let platforms: Partial<Record<PlatformTarget, ConfigProfileLayerPatchDto>> | undefined;
    if (entry.platforms) {
      for (const [plat, p] of Object.entries(entry.platforms)) {
        const cleaned = cleanPatch(p);
        if (cleaned) {
          platforms = platforms ?? {};
          platforms[plat as PlatformTarget] = cleaned;
        }
      }
    }
    if (common || platforms) {
      plugins[pluginId] = {
        binding: { kind: 'source', sourceIdentity: entry.binding.sourceIdentity },
        ...(common ? { common } : {}),
        ...(platforms ? { platforms } : {}),
      };
    }
  }
  return {
    schemaVersion: 1,
    id: doc.id,
    name: doc.name.trim(),
    ...(doc.description?.trim() ? { description: doc.description.trim() } : {}),
    plugins,
  };
}

export function countDraftChanges(
  baseline: ConfigProfileDocumentDto,
  draft: ConfigProfileDocumentDto,
): number {
  const normA = normalizeProfileDocument(baseline);
  const normB = normalizeProfileDocument(draft);
  let changes = 0;
  if (normA.name !== normB.name) changes += 1;
  if ((normA.description ?? '') !== (normB.description ?? '')) changes += 1;

  const allPlugins = new Set([...Object.keys(normA.plugins), ...Object.keys(normB.plugins)]);
  for (const pid of allPlugins) {
    const aEntry = Object.hasOwn(normA.plugins, pid) ? normA.plugins[pid] : undefined;
    const bEntry = Object.hasOwn(normB.plugins, pid) ? normB.plugins[pid] : undefined;
    const layers = new Set<ConfigProfileLayer>();
    if (aEntry?.common || bEntry?.common) layers.add('common');
    for (const p of Object.keys(aEntry?.platforms ?? {})) layers.add(p as PlatformTarget);
    for (const p of Object.keys(bEntry?.platforms ?? {})) layers.add(p as PlatformTarget);

    for (const layer of layers) {
      const aPatch = layer === 'common' ? aEntry?.common : aEntry?.platforms?.[layer];
      const bPatch = layer === 'common' ? bEntry?.common : bEntry?.platforms?.[layer];
      const keys = new Set<string>([
        ...Object.keys(aPatch?.set ?? {}),
        ...(aPatch?.unset ?? []),
        ...Object.keys(bPatch?.set ?? {}),
        ...(bPatch?.unset ?? []),
      ]);
      for (const k of keys) {
        const aMode = getFieldModeInPatch(aPatch, k);
        const bMode = getFieldModeInPatch(bPatch, k);
        if (aMode !== bMode) {
          changes += 1;
        } else if (aMode === 'set' && !deepEqual(aPatch?.set?.[k], bPatch?.set?.[k])) {
          changes += 1;
        }
      }
    }
  }
  return changes;
}

function formatSubjectPrefix(
  subject: DiagnosticSubject | undefined,
  locale: UiLocale,
  pluginDisplayNames?: ReadonlyMap<string, string>,
): string {
  if (!subject) return '';
  const parts: string[] = [];
  if (subject.pluginId) {
    parts.push(pluginDisplayNames?.get(subject.pluginId) ?? subject.pluginId);
  } else if (subject.sourceId) {
    parts.push(subject.sourceId);
  }
  if (subject.target) {
    parts.push(formatLayerLabel(subject.target as ConfigProfileLayer, locale));
  }
  if (subject.field) {
    parts.push(subject.field);
  }
  return parts.join(' · ');
}

export function formatProfileCodeMessage(
  code: string | undefined,
  locale: UiLocale,
): string {
  const pm = getProfileMessages(locale);
  const gm = getMessages(locale);
  switch (code) {
    case 'profileAlreadyExists':
      return pm.diagProfileAlreadyExists;
    case 'profilePluginUnavailable':
      return pm.diagProfilePluginUnavailable;
    case 'profileIdCollision':
      return pm.diagProfileIdCollision;
    case 'profileSensitiveFieldDenied':
      return pm.diagProfileSensitiveFieldDenied;
    case 'profileSourceMissing':
      return pm.diagProfileSourceMissing;
    case 'profileSourceIdentityMismatch':
      return pm.diagProfileSourceIdentityMismatch;
    case 'profileSchemaInvalid':
      return pm.diagProfileSchemaInvalid;
    case 'profileVersionUnsupported':
      return pm.diagProfileVersionUnsupported;
    case 'profileInvalid':
      return pm.diagProfileInvalid;
    case 'profileNotFound':
      return pm.diagProfileNotFound;
    case 'profileDrifted':
      return pm.diagProfileDrifted;
    case 'configReferenceInUse':
      return pm.diagConfigReferenceInUse;
    case 'valueRefMissing':
      return pm.diagValueRefMissing;
    case 'configApplyVersionMismatch':
      return pm.diagConfigApplyVersionMismatch;
    case 'sourceContentMismatch':
      return pm.diagSourceContentMismatch;
    case 'nativeToolSyncRequired':
      return pm.diagNativeToolSyncRequired;
    case 'targetsNotConfigured':
      return pm.diagTargetsNotConfigured;
    case 'platformMutationFailed':
    case 'targetWriteFailed':
      return pm.diagPlatformMutationFailed;
    case 'configWriteFailed':
      return pm.diagConfigWriteFailed;
    case 'commandRuntimeConfigInvalid':
      return pm.diagCommandRuntimeConfigInvalid;
    case 'syncPluginNotDesired':
      return pm.diagSyncPluginNotDesired;
    case 'confirmationRequired':
      return pm.diagConfirmationRequired;
    case 'writeInProgress':
      return gm.errWriteInProgress;
    default:
      return pm.diagFallback;
  }
}

export function formatProfileDiagnosticMessage(
  diagnostic: Diagnostic,
  locale: UiLocale,
  pluginDisplayNames?: ReadonlyMap<string, string>,
): string {
  const base = formatProfileCodeMessage(diagnostic.code, locale);
  const prefix = formatSubjectPrefix(diagnostic.subject, locale, pluginDisplayNames);
  if (!prefix) return base;
  return locale === 'zh-CN' ? `${prefix}：${base}` : `${prefix}: ${base}`;
}

export function formatConfirmationEffectMessage(
  effect: ConfirmationEffect,
  locale: UiLocale,
  pluginDisplayNames?: ReadonlyMap<string, string>,
): string {
  const pm = getProfileMessages(locale);
  const targetLabel =
    formatSubjectPrefix(effect.subject, locale, pluginDisplayNames)
    || (effect.subject?.target ? formatLayerLabel(effect.subject.target as ConfigProfileLayer, locale) : '');
  const versionSuffix =
    effect.versionChange?.from && effect.versionChange?.to
      ? ` (${effect.versionChange.from} → ${effect.versionChange.to})`
      : '';
  const targetText = `${targetLabel}${versionSuffix}`.trim();

  let template: string;
  switch (effect.code) {
    case 'upgradePlugin':
      template = pm.effectUpgradePlugin;
      break;
    case 'upgradeCommandPackage':
      template = pm.effectUpgradeCommandPackage;
      break;
    case 'replaceSharedOutput':
      template = pm.effectReplaceSharedOutput;
      break;
    case 'reviewCommandPackage':
      template = pm.effectReviewCommandPackage;
      break;
    case 'updateCommandRuntimeConfig':
    case 'commandRuntimeConfig':
      template = pm.effectUpdateCommandRuntimeConfig;
      break;
    case 'writeConfig':
    case 'writePluginConfig':
      template = pm.effectWriteConfig;
      break;
    case 'refreshTarget':
      template = pm.effectRefreshTarget;
      break;
    default:
      template = pm.effectGeneric;
      break;
  }
  return formatProfileMessage(template, { target: targetText }).trim();
}
