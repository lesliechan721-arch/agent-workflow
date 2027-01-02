import { cliDiagnostic, HUMANIZE_COPY_TABLES, humanizeDiagnostic, humanizeEffect } from '../src/i18n/humanizeEffects.ts';
import architecture from '../../../docs/maintainers/architecture/web-ui.md?raw';
import { describe, expect, it } from 'vitest';

import {
  getMessages,
  detectBrowserLocale,
  formatOriginalLanguageNote,
  shouldShowOriginalLanguageNote,
} from '../src/i18n/messages.ts';

// Narrow glob strictly targeting message modules so src/index.ts (bootApp) is never imported.
const DISCOVERED_MESSAGE_MODULES = import.meta.glob<Record<string, unknown>>(
  '../src/**/*[mM]essages.ts',
  { eager: true },
);

const REQUIRED_DICTIONARY_EXPORTS = [
  'MESSAGES',
  'CONFIG_MESSAGES',
  'PROFILE_MESSAGES',
  'TARGET_DISPLAY_NAMES',
] as const;

const LOCALES = ['zh-CN', 'en'] as const;
type DictLocale = (typeof LOCALES)[number];

const FORBIDDEN_SHARED_JARGON: readonly RegExp[] = [
  /\bConfig v5\b/i,
  /\bConfig Store v6\b/i,
  /\bplatformOnly\b/,
  /\bsubagentCommands\b/,
  /\bcommon\b/,
  /\bActive\b/,
  /配置层|重置本层|沿用|已覆盖/,
  /仅清理此 Agent 输出|受管输出|取消安装声明/,
  /纳管|回退值|凭据|只读预检|重新预检/,
  /\b(?:configuration layers?|managed outputs?|credentials?|fallback values?|preflight)\b/i,
  /插件目录/,
  /目录源/,
  /所有项目|all projects/i,
  /\bscope\b/i,
];

// Node 22+ compatible Unicode emoji detector that avoids false positives on digits, '#', '*', and '✓'.
const EMOJI_RE = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3)/u;

const PLACEHOLDER_RE = /\{(\w+)\}/g;

export interface BilingualAuditResult {
  discoveredExports: string[];
  violations: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractPlaceholderSet(value: string): string[] {
  const names = new Set<string>();
  for (const match of value.matchAll(PLACEHOLDER_RE)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names].sort();
}

function stripPlaceholders(value: string): string {
  return value.replace(PLACEHOLDER_RE, ' ');
}

function auditStringEntry(
  label: string,
  _locale: DictLocale,
  value: unknown,
  violations: string[],
): value is string {
  if (typeof value !== 'string') {
    violations.push(`${label}: expected string value`);
    return false;
  }
  if (value.trim().length === 0) {
    violations.push(`${label}: value must be non-empty`);
    return true;
  }
  if (EMOJI_RE.test(value)) {
    violations.push(`${label}: emoji character found in "${value}"`);
  }
  // Strip {placeholder} tokens before scanning forbidden jargon so params like {scope} are not misflagged.
  const sanitized = stripPlaceholders(value);
  for (const pattern of FORBIDDEN_SHARED_JARGON) {
    if (pattern.test(sanitized)) {
      violations.push(`${label}: forbidden jargon ${pattern} in "${value}"`);
    }
  }
  return true;
}

function auditLocalePair(
  label: string,
  zhValue: unknown,
  enValue: unknown,
  violations: string[],
): void {
  const zhIsStr = auditStringEntry(`${label}.zh-CN`, 'zh-CN', zhValue, violations);
  const enIsStr = auditStringEntry(`${label}.en`, 'en', enValue, violations);
  if (zhIsStr && enIsStr) {
    const zhPh = extractPlaceholderSet(zhValue);
    const enPh = extractPlaceholderSet(enValue);
    if (zhPh.length !== enPh.length || zhPh.some((name, idx) => name !== enPh[idx])) {
      violations.push(
        `${label}: placeholder set mismatch (zh-CN: [${zhPh.join(', ')}], en: [${enPh.join(', ')}])`,
      );
    }
  }
}

function auditDictionaryExport(label: string, raw: unknown, violations: string[]): void {
  if (!isPlainObject(raw)) {
    violations.push(`${label}: expected plain object bilingual dictionary`);
    return;
  }
  const topKeys = Object.keys(raw);
  if (topKeys.length === 0) {
    violations.push(`${label}: dictionary export must not be empty`);
    return;
  }

  // Shape 1: locale-first dictionary { 'zh-CN': Record<string, string>, en: Record<string, string> }
  if (topKeys.some((k) => k === 'zh-CN' || k === 'en')) {
    const extraKeys = topKeys.filter((k) => k !== 'zh-CN' && k !== 'en');
    if (extraKeys.length > 0) {
      violations.push(`${label}: unexpected top-level locale keys: ${extraKeys.join(', ')}`);
    }
    const missingLocales = LOCALES.filter((loc) => !Object.hasOwn(raw, loc));
    if (missingLocales.length > 0) {
      violations.push(`${label}: missing locale(s): ${missingLocales.join(', ')}`);
      return;
    }

    const zhMap = raw['zh-CN'];
    const enMap = raw.en;
    if (!isPlainObject(zhMap) || Object.keys(zhMap).length === 0) {
      violations.push(`${label}.zh-CN: expected non-empty plain object`);
      return;
    }
    if (!isPlainObject(enMap) || Object.keys(enMap).length === 0) {
      violations.push(`${label}.en: expected non-empty plain object`);
      return;
    }

    const zhKeys = Object.keys(zhMap).sort();
    const enKeys = Object.keys(enMap).sort();
    const zhOnly = zhKeys.filter((k) => !Object.hasOwn(enMap, k));
    const enOnly = enKeys.filter((k) => !Object.hasOwn(zhMap, k));
    if (zhOnly.length > 0) {
      violations.push(`${label}: keys missing in en: ${zhOnly.join(', ')}`);
    }
    if (enOnly.length > 0) {
      violations.push(`${label}: keys missing in zh-CN: ${enOnly.join(', ')}`);
    }

    const allKeys = [...new Set([...zhKeys, ...enKeys])].sort();
    for (const key of allKeys) {
      const hasZh = Object.hasOwn(zhMap, key);
      const hasEn = Object.hasOwn(enMap, key);
      if (hasZh && hasEn) {
        auditLocalePair(`${label}.${key}`, zhMap[key], enMap[key], violations);
      } else if (hasZh) {
        auditStringEntry(`${label}.${key}.zh-CN`, 'zh-CN', zhMap[key], violations);
      } else if (hasEn) {
        auditStringEntry(`${label}.${key}.en`, 'en', enMap[key], violations);
      }
    }
    return;
  }

  // Shape 2: entry-first nested locale map Record<string, { 'zh-CN': string, en: string }>
  for (const [entryKey, entryValue] of Object.entries(raw)) {
    const entryLabel = `${label}.${entryKey}`;
    if (!isPlainObject(entryValue)) {
      violations.push(`${entryLabel}: expected { 'zh-CN': string, en: string } bilingual entry`);
      continue;
    }
    const entryKeys = Object.keys(entryValue);
    const extraKeys = entryKeys.filter((k) => k !== 'zh-CN' && k !== 'en');
    if (extraKeys.length > 0) {
      violations.push(`${entryLabel}: unexpected locale keys: ${extraKeys.join(', ')}`);
    }
    const missingLocales = LOCALES.filter((loc) => !Object.hasOwn(entryValue, loc));
    if (missingLocales.length > 0) {
      violations.push(`${entryLabel}: missing locale(s): ${missingLocales.join(', ')}`);
      continue;
    }
    auditLocalePair(entryLabel, entryValue['zh-CN'], entryValue.en, violations);
  }
}

export function auditBilingualModules(
  modules: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  requiredExports: readonly string[] = [],
): BilingualAuditResult {
  const discoveredExports: string[] = [];
  const violations: string[] = [];

  const moduleEntries = Object.entries(modules).sort(([a], [b]) => a.localeCompare(b));
  if (moduleEntries.length === 0) {
    violations.push('No message modules discovered');
  }

  for (const [modulePath, mod] of moduleEntries) {
    const nonFunctionExports = Object.entries(mod).filter(([, value]) => typeof value !== 'function');
    if (nonFunctionExports.length === 0) {
      violations.push(`${modulePath}: contains no bilingual dictionary exports`);
      continue;
    }
    for (const [exportName, exportValue] of nonFunctionExports) {
      discoveredExports.push(exportName);
      auditDictionaryExport(`${modulePath}#${exportName}`, exportValue, violations);
    }
  }

  for (const req of requiredExports) {
    if (!discoveredExports.includes(req)) {
      violations.push(`Missing required bilingual dictionary export: ${req}`);
    }
  }

  return { discoveredExports, violations };
}

const REQUIRED_COPY_FIELDS = ['title', 'description'] as const;

interface HumanizeCopyTablesInput {
  readonly effects: Readonly<Record<string, unknown>>;
  readonly diagnostics: Readonly<Record<string, unknown>>;
  readonly cliDiagnostics: Readonly<Record<string, unknown>>;
  readonly invocationPolicyReasons: Readonly<Record<string, unknown>>;
  readonly piConsumerReasons: Readonly<Record<string, unknown>>;
  readonly hostPermissionImpactReasons: Readonly<Record<string, unknown>>;
}

function auditCopyTable(
  tableName: string,
  table: Readonly<Record<string, unknown>>,
  violations: string[],
): number {
  const keys = Object.keys(table).sort();
  if (keys.length === 0) {
    violations.push(`${tableName}: copy table must not be empty`);
    return 0;
  }
  for (const key of keys) {
    const entryLabel = `${tableName}.${key}`;
    const entry = table[key];
    const beforeCount = violations.length;
    auditDictionaryExport(entryLabel, entry, violations);
    if (isPlainObject(entry)) {
      for (const locale of LOCALES) {
        const localeMap = entry[locale];
        if (!isPlainObject(localeMap)) continue;
        const missingFields = REQUIRED_COPY_FIELDS.filter((field) => !Object.hasOwn(localeMap, field));
        if (missingFields.length > 0) {
          violations.push(`${entryLabel}.${locale}: missing required field(s): ${missingFields.join(', ')}`);
        }
        const extraFields = Object.keys(localeMap).filter(
          (field) => !REQUIRED_COPY_FIELDS.includes(field as (typeof REQUIRED_COPY_FIELDS)[number]),
        );
        if (extraFields.length > 0) {
          violations.push(`${entryLabel}.${locale}: unexpected copy field(s): ${extraFields.join(', ')}`);
        }
      }
    } else if (violations.length === beforeCount) {
      violations.push(`${entryLabel}: expected bilingual copy entry`);
    }
  }
  return keys.length;
}

export function auditHumanizeCopyTables(tables: HumanizeCopyTablesInput): {
  entryCount: number;
  violations: string[];
} {
  const violations: string[] = [];
  let entryCount = 0;

  entryCount += auditCopyTable('effects', tables.effects, violations);
  entryCount += auditCopyTable('diagnostics', tables.diagnostics, violations);
  entryCount += auditCopyTable('piConsumerReasons', tables.piConsumerReasons, violations);
  entryCount += auditCopyTable('hostPermissionImpactReasons', tables.hostPermissionImpactReasons, violations);

  auditDictionaryExport('invocationPolicyReasons', tables.invocationPolicyReasons, violations);
  entryCount += Object.keys(tables.invocationPolicyReasons).length;

  const cliKeys = Object.keys(tables.cliDiagnostics).sort();
  if (cliKeys.length === 0) {
    violations.push('cliDiagnostics: subset must not be empty');
  }
  for (const key of cliKeys) {
    if (!Object.hasOwn(tables.diagnostics, key)) {
      violations.push(`cliDiagnostics.${key}: missing from diagnostics table`);
    }
  }

  return { entryCount, violations };
}

describe('bilingual dictionary and terminology discipline', () => {
  it('distinguishes dependency updates and names the disclosure sections in both languages', () => {
    const violations: string[] = [];
    const zh = getMessages('zh-CN');
    const en = getMessages('en');
    for (const key of ['dependencyUpdate', 'gridAttention', 'executionDetails', 'affectedTargets'] as const) {
      auditLocalePair(key, zh[key], en[key], violations);
    }
    expect(violations).toEqual([]);
    expect(zh.dependencyUpdate).toBe('仅依赖待更新');
    expect(en.dependencyUpdate).toBe('Dependency update available');
    expect(en.dependencyUpdate).not.toBe(en.pendingUpdate);
  });

  it('keeps the architecture glossary aligned with both locales', () => {
    for (const pattern of FORBIDDEN_SHARED_JARGON) expect(architecture).not.toMatch(pattern);
    expect(architecture).toContain('| 全局 | Global |');
    expect(architecture).toContain('| 当前项目 | Current project |');
  });

  it('explains risky effects and common errors in both languages without echoing raw messages', () => {
    const violations: string[] = [];
    for (const code of ['changeHostPermissions', 'replaceSharedOutput', 'changeCommandRoutes', 'changeNativeTools', 'configPurge', 'removeOwnedOutput', 'deletePluginConfig', 'changeRelatedProjectPermissions', 'writePluginConfig', 'refreshTarget', 'updateCli', 'pruneConfigProfile']) {
      const item = { code, impact: 'selected-scope' as const, message: 'RAW' };
      const [zh, en] = LOCALES.map(locale => humanizeEffect(item, locale));
      expect(zh.title).not.toBe('还有其他变更');
      expect(en.title).not.toBe('Additional changes');
      expect(JSON.stringify([zh, en])).not.toContain('RAW');
      auditLocalePair(code, zh.title, en.title, violations);
      auditLocalePair(code, zh.description, en.description, violations);
    }
    for (const code of ['confirmationRequired', 'configStoreInvalid', 'sourceActiveUnavailable', 'platformMutationFailed', 'targetWriteFailed', 'configSchemaUnavailable',
      'portableOutputConflict', 'dependencyApplyFailed', 'dependencyInstallFailed', 'userProviderNotSatisfied',
      'targetApplyFailed', 'sourceRefreshFailed', 'commandPackageApplyFailed', 'operationIncomplete',
      'profileDefaultProtected', 'profileActiveProtected', 'profileAutoSyncSkipped', 'profileVersionUnsupported', 'profileLegacyUnsupported',
      'cliRestartRequired', 'cliRestartInProgress', 'cliUpgradeInProgress', 'cliUpdateRegistryUnavailable', 'cliUpdateRegistryTimeout',
      'cliUpdateRegistryInvalid', 'cliUpdateConfigInvalid', 'devWorkspaceNotUpgradable', 'cliUpdateEphemeral',
      'cliUpdateUnknownInstaller', 'cliUpdatePackageManagerMissing', 'cliUpdateNotWritable', 'cliUpdatePrefixMismatch',
      'cliUpdateTargetChanged', 'cliUpdateInstallFailed', 'cliUpdateUnverified', 'autoUpdateDisabled']) {
      const [zh, en] = LOCALES.map(locale => humanizeDiagnostic({ code }, locale));
      expect(zh.title).not.toBe('需要核对操作详情');
      expect(en.title).not.toBe('Review operation details');
      auditLocalePair(code, zh.title, en.title, violations);
      auditLocalePair(code, zh.description, en.description, violations);
    }
    expect(violations).toEqual([]);
  });

  it('explains Pi project trust and what Pi can load', () => {
    const effect = {
      code: 'trustHostProject',
      impact: 'selected-scope',
      subject: { target: 'pi', scope: 'project' },
      message: 'Trust project /private/demo in Pi (/private/trust.json).',
    } as const;
    const [zh, en] = LOCALES.map(locale => humanizeEffect(effect, locale));
    expect(zh).toEqual({
      title: '信任当前项目',
      context: 'Pi · 当前项目',
      description: expect.stringMatching(/trust\.json.*当前项目文件夹.*加载.*设置、插件包、技能、MCP 服务器和扩展.*核对/),
    });
    expect(en).toEqual({
      title: 'Trust current project',
      context: 'Pi · Current project',
      description: expect.stringMatching(/current project folder as trusted in Pi’s trust\.json.*load.*settings, packages, skills, MCP servers, and extensions.*Review/),
    });
    expect(JSON.stringify([zh, en])).not.toContain('/private/');
    const violations: string[] = [];
    auditLocalePair(effect.code, zh.title, en.title, violations);
    auditLocalePair(effect.code, zh.description, en.description, violations);
    expect(violations).toEqual([]);
  });

  it.each([
    ['piProjectTrustDenied', 'Pi 已拒绝信任当前项目', 'Pi project trust denied', /拒绝.*默认信任.*\/trust.*重试/, /not to trust.*\/trust.*retry/],
    ['piProjectTrustRequired', '需要确认项目信任', 'Project trust required', /尚未信任.*同步.*确认信任.*\/trust/, /not trusted.*Sync.*confirm trust.*\/trust/],
  ] as const)('explains how to resolve %s in both languages', (code, zhTitle, enTitle, zhAction, enAction) => {
    const [zh, en] = LOCALES.map(locale => humanizeDiagnostic({ code }, locale));
    expect(zh).toEqual({ title: zhTitle, description: expect.stringMatching(zhAction) });
    expect(en).toEqual({ title: enTitle, description: expect.stringMatching(enAction) });
    const violations: string[] = [];
    auditLocalePair(code, zh.title, en.title, violations);
    auditLocalePair(code, zh.description, en.description, violations);
    expect(violations).toEqual([]);
  });

  it('distinguishes the retained Grok wrapper allow rule from separate inner command review', () => {
    const violations: string[] = [];
    const reasonCode = 'grok-wrapper-target-not-covered';
    const [zh, en] = LOCALES.map(locale => humanizeDiagnostic({
      code: 'invocationPolicyNotApplied', detail: { reasonCode, skippedPermissionActions: ['allow'] },
    }, locale));
    expect(zh.description).toMatch(/保留.*外层命令.*放行.*附加参数.*内部命令.*单独审核/);
    expect(en.description).toMatch(/keeps.*allow rule.*outer command.*reviews.*inner command.*additional arguments.*separately/i);
    expect(zh.description).not.toContain('跳过');
    expect(en.description).not.toMatch(/skipped/i);
    auditLocalePair(reasonCode, zh.title, en.title, violations);
    auditLocalePair(reasonCode, zh.description, en.description, violations);
    expect(violations).toEqual([]);
  });

  it.each([
    ['opencode-manual-restriction-preserved', /OpenCode.*手工限制.*匹配.*优先/, /manual OpenCode restrictions.*precedence.*match/i],
    ['opencode-additional-rules-unverified', /未能读取.*附加.*OpenCode.*规则.*可能影响.*审批/, /additional OpenCode.*rules.*could not be read.*may affect.*approval/i],
    ['antigravity-rule-precedence', /Antigravity.*更严格.*优先/, /stricter Antigravity.*precedence/i],
    ['antigravity-user-rule-precedence', /用户.*Antigravity.*优先/, /your Antigravity.*precedence/i],
  ] as const)('explains host permission impact for %s', (reasonCode, zhImpact, enImpact) => {
    const violations: string[] = [];
    const path = reasonCode.startsWith('opencode') ? '/project/opencode.json' : '/home/user/.gemini/antigravity-cli/settings.json';
    const [zh, en] = LOCALES.map(locale => humanizeDiagnostic({
      code: 'hostPermissionAdditionalImpact', detail: { reasonCode, path, permissionResource: 'git *', permissionAction: 'allow' },
    }, locale));
    expect(zh.description).toContain(path);
    expect(en.description).toContain(path);
    expect(zh.description).toMatch(zhImpact);
    expect(en.description).toMatch(enImpact);
    if (reasonCode === 'opencode-additional-rules-unverified') {
      expect(zh.description).not.toMatch(/配置文件|此文件/);
      expect(en.description).not.toMatch(/file/i);
    }
    auditLocalePair(reasonCode, zh.title, en.title, violations);
    auditLocalePair(reasonCode, zh.description, en.description, violations);
    expect(violations).toEqual([]);
  });

  it('explains invocationPolicyNotApplied reasons and advisory/degraded status diagnostics without falling back to unknown', () => {
    const violations: string[] = [];
    const unknownZh = humanizeDiagnostic({ code: 'unknown' }, 'zh-CN').title;
    const unknownEn = humanizeDiagnostic({ code: 'unknown' }, 'en').title;

    const reasons = [
      'delivery-unavailable',
      'command-route-unreachable',
      'grok-project-trust-required',
      'permission-rule-conflict',
      'antigravity-strict-mode',
      'antigravity-cli-global-only',
      'permission-config-path-unconfirmed',
      'antigravity-config-path-unconfirmed',
    ] as const;
    const zhDescriptions = new Set<string>();
    const enDescriptions = new Set<string>();
    for (const reasonCode of reasons) {
      const detail = reasonCode === 'permission-rule-conflict'
        ? { reasonCode, path: '/project/opencode.json' }
        : { reasonCode };
      const [zh, en] = LOCALES.map(locale => humanizeDiagnostic({ code: 'invocationPolicyNotApplied', detail }, locale));
      expect(zh.title).not.toBe(unknownZh);
      expect(en.title).not.toBe(unknownEn);
      zhDescriptions.add(zh.description);
      enDescriptions.add(en.description);
      auditLocalePair(`invocationPolicyNotApplied.${reasonCode}`, zh.title, en.title, violations);
      auditLocalePair(`invocationPolicyNotApplied.${reasonCode}`, zh.description, en.description, violations);
      if (reasonCode === 'delivery-unavailable') {
        expect(zh.description).toMatch(/无需修复插件安装/);
        expect(en.description).toMatch(/no plugin repair is needed/i);
        expect(zh.description).not.toMatch(/插件已正常交付/);
        expect(en.description).not.toMatch(/plugin is delivered/i);
      }
      if (reasonCode === 'command-route-unreachable') {
        expect(zh.description).toMatch(/命令入口|路由/);
        expect(en.description).toMatch(/command route/i);
        expect(zh.description).not.toMatch(/无需修复|已正常交付/);
        expect(en.description).not.toMatch(/no .*repair|delivered/i);
      }
      if (reasonCode === 'permission-rule-conflict') {
        expect(zh.description).toContain('/project/opencode.json');
        expect(en.description).toContain('/project/opencode.json');
      }
    }
    expect(zhDescriptions.size).toBe(reasons.length);
    expect(enDescriptions.size).toBe(reasons.length);

    // Default invocationPolicyNotApplied must stay neutral (not claim overall delivery success or no repair needed).
    const [policyDefaultZh, policyDefaultEn] = LOCALES.map(locale => humanizeDiagnostic({ code: 'invocationPolicyNotApplied' }, locale));
    expect(policyDefaultZh.description).not.toMatch(/已正常交付|无需修复/);
    expect(policyDefaultEn.description).not.toMatch(/plugin is delivered|no .*repair/i);

    // Pi agent consumer notice must distinguish missing extension vs disabled vs access denied vs unsupported vs trust vs config unreadable.
    const piReasons = [
      'piAgentConsumerMissing',
      'piAgentConsumerDisabled',
      'piAgentPackageAccessDenied',
      'piAgentPackageSourceUnsupported',
      'piProjectTrustRequired',
      'piConfigurationUnconfirmed',
    ] as const;
    const piZh = new Set<string>();
    const piEn = new Set<string>();
    for (const reasonCode of piReasons) {
      const [zh, en] = LOCALES.map(locale => humanizeDiagnostic({ code: 'piAgentConsumerUnavailable', detail: { reasonCode } }, locale));
      piZh.add(zh.title + '|' + zh.description);
      piEn.add(en.title + '|' + en.description);
      auditLocalePair(`piAgentConsumerUnavailable.${reasonCode}`, zh.title, en.title, violations);
      auditLocalePair(`piAgentConsumerUnavailable.${reasonCode}`, zh.description, en.description, violations);
      if (reasonCode === 'piConfigurationUnconfirmed') {
        expect(zh.title).not.toContain('缺少角色执行扩展');
        expect(zh.description).toMatch(/无法读取|未确认/);
        expect(en.description).toMatch(/could not be read|unknown/i);
      }
      if (reasonCode === 'piAgentPackageAccessDenied') {
        expect(zh.title).not.toContain('缺少角色执行扩展');
        expect(zh.description).toMatch(/访问/);
        expect(en.description).toMatch(/access/i);
      }
    }
    expect(piZh.size).toBe(piReasons.length);
    expect(piEn.size).toBe(piReasons.length);

    // Grok additional permission impact must distinguish unreadable config vs preserved manual restriction vs rule matching impact.
    const [grokUnverifiedZh, grokUnverifiedEn] = LOCALES.map(locale => humanizeDiagnostic({
      code: 'hostPermissionAdditionalImpact',
      detail: { reasonCode: 'grok-additional-rules-unverified', path: '/project/.grok/settings.json' },
    }, locale));
    expect(grokUnverifiedZh.description).toContain('/project/.grok/settings.json');
    expect(grokUnverifiedZh.description).toMatch(/未能读取|无法读取/);
    expect(grokUnverifiedZh.description).not.toMatch(/匹配相近命令/);
    expect(grokUnverifiedEn.description).toContain('/project/.grok/settings.json');
    expect(grokUnverifiedEn.description).toMatch(/could not be read/i);
    auditLocalePair('hostPermissionAdditionalImpact.grok-additional-rules-unverified', grokUnverifiedZh.title, grokUnverifiedEn.title, violations);
    auditLocalePair('hostPermissionAdditionalImpact.grok-additional-rules-unverified', grokUnverifiedZh.description, grokUnverifiedEn.description, violations);

    const [grokManualZh, grokManualEn] = LOCALES.map(locale => humanizeDiagnostic({
      code: 'hostPermissionAdditionalImpact',
      detail: { reasonCode: 'grok-manual-restriction-preserved' },
    }, locale));
    expect(grokManualZh.description).not.toBe(humanizeDiagnostic({ code: 'hostPermissionAdditionalImpact' }, 'zh-CN').description);
    expect(grokManualEn.description).not.toBe(humanizeDiagnostic({ code: 'hostPermissionAdditionalImpact' }, 'en').description);
    auditLocalePair('hostPermissionAdditionalImpact.grok-manual-restriction-preserved', grokManualZh.title, grokManualEn.title, violations);
    auditLocalePair('hostPermissionAdditionalImpact.grok-manual-restriction-preserved', grokManualZh.description, grokManualEn.description, violations);

    for (const code of [
      'invocationPolicyNotApplied',
      'skillInvocationPolicyNotGuaranteed',
      'hostPermissionAdditionalImpact',
      'piAgentConsumerUnavailable',
      'opencodeNativeObservationRequired',
      'configInventoryUnavailable',
      'permissionOwnershipDegraded',
      'permissionConfigurationConflict',
      'permissionOwnershipWriteFailed',
      'deploymentOwnershipConflict',
      'supplementOwnershipConflict',
      'grokProjectAuthorizationDenied',
      'nativeActivationBlocked',
      'componentOutputUnconfirmed',
      'dynamicExpectationUnconfirmed',
      'platformExpectationUnconfirmed',
      'nativePackageContentUnconfirmed',
      'nativeRegistrationUnconfirmed',
      'nativeActivationUnconfirmed',
      'codexProjectActivationUnconfirmed',
      'platformPreparationPartial',
      'fragmentProviderUnavailable',
    ]) {
      const [zh, en] = LOCALES.map(locale => humanizeDiagnostic({ code }, locale));
      expect(zh.title, code).not.toBe(unknownZh);
      expect(en.title, code).not.toBe(unknownEn);
      auditLocalePair(code, zh.title, en.title, violations);
      auditLocalePair(code, zh.description, en.description, violations);
    }
    expect(violations).toEqual([]);
  });

  it('names both installation locations consistently', () => {
    expect(LOCALES.map((l) => [getMessages(l).scopeUser, getMessages(l).scopeProject])).toEqual([
      ['全局', '当前项目'], ['Global', 'Current project'],
    ]);
  });

  it('auto-discovers all message modules via narrow glob, covers all 4 required exports, and has zero violations', () => {
    const result = auditBilingualModules(DISCOVERED_MESSAGE_MODULES, REQUIRED_DICTIONARY_EXPORTS);
    expect(result.discoveredExports.length).toBeGreaterThanOrEqual(REQUIRED_DICTIONARY_EXPORTS.length);
    for (const name of REQUIRED_DICTIONARY_EXPORTS) {
      expect(result.discoveredExports).toContain(name);
    }
    expect(result.violations).toEqual([]);
  });

  it('exhaustively audits every copy entry in humanizeEffects without manual allowlist drift', () => {
    const result = auditHumanizeCopyTables(HUMANIZE_COPY_TABLES);
    expect(result.entryCount).toBeGreaterThanOrEqual(120);
    expect(result.violations).toEqual([]);
  });

  it('dispatches all humanizeEffects tables, special impacts, reason overrides, aliases, and cliDiagnostic without silent fallbacks', () => {
    for (const locale of LOCALES) {
      const unknownEffect = HUMANIZE_COPY_TABLES.effects.unknown[locale];
      const unknownDiagnostic = HUMANIZE_COPY_TABLES.diagnostics.unknown[locale];

      for (const [code, entry] of Object.entries(HUMANIZE_COPY_TABLES.effects)) {
        if (code === 'unknown') continue;
        const result = humanizeEffect({ code, impact: 'selected-scope', message: 'RAW_SECRET_PAYLOAD' }, locale);
        expect({ title: result.title, description: result.description }, `effect:${code}:${locale}`).toEqual(entry[locale]);
        expect(result.title, `effect:${code}:${locale}`).not.toBe(unknownEffect.title);
        expect(JSON.stringify(result)).not.toContain('RAW_SECRET_PAYLOAD');
      }

      // Special impact overrides and fallback
      expect(humanizeEffect({ code: 'recoverHostConfig', impact: 'selected-scope', message: 'RAW' }, locale))
        .toMatchObject(HUMANIZE_COPY_TABLES.effects.recoverHostConfig[locale]);
      expect(humanizeEffect({ code: 'recoverHostConfig', impact: 'user-wide', message: 'RAW' }, locale))
        .toMatchObject(HUMANIZE_COPY_TABLES.effects.recoverGlobalHostConfig[locale]);
      expect(humanizeEffect({ code: 'removeOwnedOutput', impact: 'selected-scope', message: 'RAW' }, locale))
        .toMatchObject(HUMANIZE_COPY_TABLES.effects.removeOwnedOutput[locale]);
      expect(humanizeEffect({ code: 'removeOwnedOutput', impact: 'shared', message: 'RAW' }, locale))
        .toMatchObject(HUMANIZE_COPY_TABLES.effects.removeSharedOutput[locale]);
      expect(humanizeEffect({ code: 'nonexistentEffectCode', impact: 'selected-scope', message: 'RAW' }, locale))
        .toMatchObject(unknownEffect);

      // Effect aliases
      for (const [alias, target] of [
        ['updateCommandRuntimeConfig', 'changeCommandRuntimeConfig'],
        ['commandRuntimeConfig', 'changeCommandRuntimeConfig'],
        ['writeConfig', 'writePluginConfig'],
      ] as const) {
        expect(humanizeEffect({ code: alias, impact: 'selected-scope', message: 'RAW' }, locale))
          .toMatchObject(HUMANIZE_COPY_TABLES.effects[target][locale]);
      }

      // Diagnostics table and fallback
      for (const [code, entry] of Object.entries(HUMANIZE_COPY_TABLES.diagnostics)) {
        if (code === 'unknown') continue;
        const result = humanizeDiagnostic({ code }, locale);
        expect(result, `diagnostic:${code}:${locale}`).toEqual(entry[locale]);
        expect(result.title, `diagnostic:${code}:${locale}`).not.toBe(unknownDiagnostic.title);
      }
      expect(humanizeDiagnostic({ code: 'nonexistentDiagnosticCode' }, locale)).toEqual(unknownDiagnostic);

      // Diagnostic aliases
      for (const [alias, target] of [
        ['dependencyInstallFailed', 'dependencyApplyFailed'],
        ['targetApplyFailed', 'targetFailed'],
        ['sourceUnavailable', 'catalogSourceUnavailable'],
        ['stale', 'confirmationRequired'],
        ['componentOutputUnconfirmed', 'deliveryStateUnconfirmed'],
      ] as const) {
        expect(humanizeDiagnostic({ code: alias }, locale))
          .toEqual(HUMANIZE_COPY_TABLES.diagnostics[target][locale]);
      }

      // Reason overrides + unknown reason fallback
      const parentPolicy = HUMANIZE_COPY_TABLES.diagnostics.invocationPolicyNotApplied[locale];
      for (const [reasonCode, entry] of Object.entries(HUMANIZE_COPY_TABLES.invocationPolicyReasons)) {
        const result = humanizeDiagnostic({ code: 'invocationPolicyNotApplied', detail: { reasonCode } }, locale);
        expect(result, `policyReason:${reasonCode}:${locale}`).toEqual({ title: parentPolicy.title, description: entry[locale] });
      }
      expect(humanizeDiagnostic({ code: 'invocationPolicyNotApplied', detail: { reasonCode: 'unknown-reason' } }, locale))
        .toEqual(parentPolicy);

      const parentPi = HUMANIZE_COPY_TABLES.diagnostics.piAgentConsumerUnavailable[locale];
      for (const [reasonCode, entry] of Object.entries(HUMANIZE_COPY_TABLES.piConsumerReasons)) {
        expect(humanizeDiagnostic({ code: 'piAgentConsumerUnavailable', detail: { reasonCode } }, locale))
          .toEqual(entry[locale]);
      }
      expect(humanizeDiagnostic({ code: 'piAgentConsumerUnavailable', detail: { reasonCode: 'unknown-reason' } }, locale))
        .toEqual(parentPi);

      const parentPerm = HUMANIZE_COPY_TABLES.diagnostics.hostPermissionAdditionalImpact[locale];
      for (const [reasonCode, entry] of Object.entries(HUMANIZE_COPY_TABLES.hostPermissionImpactReasons)) {
        expect(humanizeDiagnostic({ code: 'hostPermissionAdditionalImpact', detail: { reasonCode } }, locale))
          .toEqual(entry[locale]);
      }
      expect(humanizeDiagnostic({ code: 'hostPermissionAdditionalImpact', detail: { reasonCode: 'unknown-reason' } }, locale))
        .toEqual(parentPerm);

      // cliDiagnostic subset dispatch with unique sentinel fallback
      const SENTINEL = '__CLI_DIAGNOSTIC_FALLBACK_SENTINEL__';
      for (const code of [...Object.keys(HUMANIZE_COPY_TABLES.cliDiagnostics), 'writeInProgress', 'sessionShuttingDown']) {
        const expected = HUMANIZE_COPY_TABLES.diagnostics[code as keyof typeof HUMANIZE_COPY_TABLES.diagnostics][locale].description;
        const actual = cliDiagnostic(code, locale, SENTINEL);
        expect(actual, `cliDiagnostic:${code}:${locale}`).toBe(expected);
        expect(actual, `cliDiagnostic:${code}:${locale}`).not.toBe(SENTINEL);
      }
      expect(cliDiagnostic('configInvalid', locale, SENTINEL)).toBe(SENTINEL);
      expect(cliDiagnostic('nonexistentCliCode', locale, SENTINEL)).toBe(SENTINEL);
    }
  });

  it('rejects malformed, missing-field, jargon, emoji, placeholder-mismatched, or unmapped humanize copy tables', () => {
    const validEntry = {
      'zh-CN': { title: '有效标题', description: '共 {n} 项 ✓ #1' },
      en: { title: 'Valid title', description: 'Total {n} item(s) ✓ #1' },
    };
    const validTables: HumanizeCopyTablesInput = {
      effects: { ok: validEntry },
      diagnostics: { okDiag: validEntry },
      cliDiagnostics: { okDiag: validEntry },
      invocationPolicyReasons: { okReason: { 'zh-CN': '已跳过', en: 'Skipped' } },
      piConsumerReasons: { okPi: validEntry },
      hostPermissionImpactReasons: { okPerm: validEntry },
    };
    expect(auditHumanizeCopyTables(validTables).violations).toEqual([]);

    const badTables: HumanizeCopyTablesInput = {
      effects: {
        blankDesc: {
          'zh-CN': { title: '标题', description: '说明' },
          en: { title: 'Title', description: '   ' },
        },
        missingBothDesc: {
          'zh-CN': { title: '只有标题' },
          en: { title: 'Title only' },
        },
        jargonAndEmoji: {
          'zh-CN': { title: '检查目录源 🚀', description: '当前 scope 无效' },
          en: { title: 'Check Active', description: 'Invalid scope' },
        },
        placeholderMismatch: {
          'zh-CN': { title: '标题', description: '共 {n} 项' },
          en: { title: 'Title', description: 'Total {count} items' },
        },
      },
      diagnostics: {},
      cliDiagnostics: { missingFromDiag: validEntry },
      invocationPolicyReasons: {
        badPolicy: { 'zh-CN': '跳过 ✅', en: '' },
      },
      piConsumerReasons: {
        missingLocale: { 'zh-CN': { title: '缺少英文', description: '说明' } },
      },
      hostPermissionImpactReasons: {},
    };
    const result = auditHumanizeCopyTables(badTables);
    expect(result.violations).toEqual(expect.arrayContaining([
      expect.stringContaining('effects.blankDesc.description.en: value must be non-empty'),
      expect.stringContaining('effects.missingBothDesc.zh-CN: missing required field(s): description'),
      expect.stringContaining('effects.missingBothDesc.en: missing required field(s): description'),
      expect.stringContaining('effects.jargonAndEmoji.title.zh-CN: emoji character found'),
      expect.stringContaining('effects.jargonAndEmoji.title.zh-CN: forbidden jargon'),
      expect.stringContaining('effects.jargonAndEmoji.title.en: forbidden jargon'),
      expect.stringContaining('effects.placeholderMismatch.description: placeholder set mismatch'),
      expect.stringContaining('diagnostics: copy table must not be empty'),
      expect.stringContaining('cliDiagnostics.missingFromDiag: missing from diagnostics table'),
      expect.stringContaining('invocationPolicyReasons.badPolicy.zh-CN: emoji character found'),
      expect.stringContaining('invocationPolicyReasons.badPolicy.en: value must be non-empty'),
      expect.stringContaining('piConsumerReasons.missingLocale: missing locale(s): en'),
      expect.stringContaining('hostPermissionImpactReasons: copy table must not be empty'),
    ]));
  });

  it('rejects malformed modules, missing locales, blank target names, placeholder renames, forbidden jargon, scope in either language, and emoji while allowing placeholders and safe symbols', () => {
    // 1. Missing locale in locale-first dictionary (must NOT be silently skipped)
    const missingLocale = auditBilingualModules({
      '../src/fake/brokenMessages.ts': {
        BROKEN: { 'zh-CN': { title: '标题' } },
      },
    });
    expect(missingLocale.violations).toEqual(
      expect.arrayContaining([expect.stringContaining('missing locale(s): en')]),
    );

    // 2. Missing locale in nested target-style dictionary
    const missingNestedLocale = auditBilingualModules({
      '../src/fake/targetMessages.ts': {
        TARGET_DISPLAY_NAMES: {
          codex: { 'zh-CN': 'Codex' },
        },
      },
    });
    expect(missingNestedLocale.violations).toEqual(
      expect.arrayContaining([expect.stringContaining('missing locale(s): en')]),
    );

    // 3. Blank target display name
    const blankTarget = auditBilingualModules({
      '../src/fake/targetMessages.ts': {
        TARGET_DISPLAY_NAMES: {
          codex: { 'zh-CN': '   ', en: 'Codex' },
        },
      },
    });
    expect(blankTarget.violations).toEqual(
      expect.arrayContaining([expect.stringContaining('value must be non-empty')]),
    );

    // 4. One-sided {placeholder} rename
    const renamedPlaceholder = auditBilingualModules({
      '../src/fake/phMessages.ts': {
        PH: {
          'zh-CN': { count: '共 {n} 项' },
          en: { count: 'Total {count} items' },
        },
      },
    });
    expect(renamedPlaceholder.violations).toEqual(
      expect.arrayContaining([expect.stringContaining('placeholder set mismatch')]),
    );

    // 5. Reordered/repeated placeholders with identical name set + {scope} placeholder stripped before jargon check
    const validPlaceholders = auditBilingualModules({
      '../src/fake/phOkMessages.ts': {
        PH_OK: {
          'zh-CN': {
            reordered: '{b} 的 {a}（重复 {a}）',
            withScopeParam: '作用于 {scope} 范围',
          },
          en: {
            reordered: '{a} for {b}',
            withScopeParam: 'Applies to {scope} settings',
          },
        },
      },
    });
    expect(validPlaceholders.violations).toEqual([]);

    // 6. Malformed new message module (no dictionary export or broken non-dictionary object)
    const emptyModule = auditBilingualModules({
      '../src/fake/emptyMessages.ts': {
        getHelper: () => 'hello',
      },
    });
    expect(emptyModule.violations).toEqual(
      expect.arrayContaining([expect.stringContaining('contains no bilingual dictionary exports')]),
    );

    const malformedExport = auditBilingualModules({
      '../src/fake/malformedMessages.ts': {
        NOT_A_DICT: { foo: 'bar' },
      },
    });
    expect(malformedExport.violations).toEqual(
      expect.arrayContaining([expect.stringContaining('expected { \'zh-CN\': string, en: string }')]),
    );

    // 7. Forbidden zh-CN "scope", "目录源", and case-sensitive "Active"
    const zhScopeBad = auditBilingualModules({
      '../src/fake/scopeMessages.ts': {
        SCOPE_BAD: {
          'zh-CN': { note: '当前 scope 无效' },
          en: { note: 'Current scope is invalid' },
        },
      },
    });
    expect(zhScopeBad.violations).toHaveLength(2);
    expect(zhScopeBad.violations[0]).toContain('zh-CN');
    expect(zhScopeBad.violations[0]).toContain('scope');

    const dirSourceBad = auditBilingualModules({
      '../src/fake/jargonMessages.ts': {
        JARGON_BAD: {
          'zh-CN': { note: '请检查目录源设置' },
          en: { note: 'Check plugin source settings' },
        },
      },
    });
    expect(dirSourceBad.violations).toEqual(
      expect.arrayContaining([expect.stringContaining('目录源')]),
    );

    const activeCaseBad = auditBilingualModules({
      '../src/fake/activeMessages.ts': {
        ACTIVE_BAD: {
          'zh-CN': { note: '检查状态' },
          en: { note: 'Check Active snapshot' },
        },
      },
    });
    expect(activeCaseBad.violations).toEqual(
      expect.arrayContaining([expect.stringContaining('Active')]),
    );

    // 8. Legal English + lowercase "active" + digits / "#" / "✓" must pass
    const validCopy = auditBilingualModules({
      '../src/fake/okMessages.ts': {
        OK_COPY: {
          'zh-CN': {
            scopeOk: '变更将应用到所选范围。',
            symbolsOk: '第 1 步，共 2 步 #token= ✓',
          },
          en: {
            scopeOk: 'Changes will apply to the selected location while active writes finish.',
            symbolsOk: 'Step 1 of 2 #token= ✓',
          },
        },
      },
    });
    expect(validCopy.violations).toEqual([]);

    // 9. Emoji interception (pictographic, keycap, regional indicator)
    for (const sample of ['完成 🚀', '已就绪 ✅', '步骤 1️⃣', '区域 🇺🇸']) {
      const emojiBad = auditBilingualModules({
        '../src/fake/emojiMessages.ts': {
          EMOJI_BAD: {
            'zh-CN': { label: sample },
            en: { label: 'Clean text' },
          },
        },
      });
      expect(
        emojiBad.violations,
        `expected emoji rejection for ${sample}`,
      ).toEqual(expect.arrayContaining([expect.stringContaining('emoji character found')]));
    }
  });

  it('detects browser locale and formats original-language fallback notes accurately', () => {
    expect(detectBrowserLocale(['zh-TW', 'en-US'])).toBe('zh-CN');
    expect(detectBrowserLocale(['en-GB', 'fr'])).toBe('en');
    expect(formatOriginalLanguageNote('en', 'zh-CN')).toBe('· Chinese original');
    expect(formatOriginalLanguageNote('zh-CN', 'en')).toBe('· 英文原文');
    expect(shouldShowOriginalLanguageNote('en', { fallbackUsed: true, defaultLocale: 'zh-CN' })).toBe(true);
    expect(shouldShowOriginalLanguageNote('zh-CN', { fallbackUsed: true, defaultLocale: 'en' })).toBe(true);
    expect(shouldShowOriginalLanguageNote('zh-CN', { fallbackUsed: true, defaultLocale: 'zh-CN' })).toBe(false);
    expect(shouldShowOriginalLanguageNote('en', { fallbackUsed: true, defaultLocale: null })).toBe(false);
  });
});

it('distinguishes Agent settings errors and the machine-wide reset risk in both languages', () => {
  for (const locale of LOCALES) {
    const zh = locale === 'zh-CN';
    expect(getMessages(locale).openContainingFolder).toBe(zh ? '打开所在文件夹' : 'Open containing folder');
    const violations: string[] = [];
    for (const code of ['hostConfigInvalid', 'hostConfigNotCorrupted', 'hostConfigPathMismatch',
      'hostConfigQuarantineFailed', 'hostConfigRecoveryFailed', 'hostConfigSyncFailed', 'stateInventoryFailed',
      'nativeStateUnreadable', 'nativeConfigurationUnreadable', 'nativeObservationFailed',
      'grokConfigurationUnconfirmed', 'piConfigurationUnconfirmed']) {
      const text = humanizeDiagnostic({ code }, locale);
      expect(text.title).not.toBe(humanizeDiagnostic({ code: 'unknown' }, locale).title);
      auditStringEntry(code, locale, text.title + ' ' + text.description, violations);
    }
    const reasons = ['hostConfigSyntaxInvalid', 'hostConfigSchemaInvalid', 'hostConfigDuplicateKey', 'hostConfigEncodingInvalid'];
    const labels = reasons.map(reasonCode =>
      humanizeDiagnostic({ code: 'hostConfigInvalid', detail: { reasonCode } }, locale).description);
    expect(new Set(labels).size).toBe(4);
    expect(labels[3]).toContain('UTF-8');
    for (const impact of ['user-wide', 'selected-scope'] as const) {
      const effect = humanizeEffect({ code: 'recoverHostConfig', message: '', impact }, locale);
      const label = effect.title + ' ' + effect.description;
      auditStringEntry(impact, locale, label, violations);
      expect(label).toContain('$AW_HOME');
      expect(label).toMatch(impact === 'user-wide' ? (zh ? /整台机器/ : /entire machine/i)
        : (zh ? /当前项目/ : /current project/i));
    }
    expect(violations).toEqual([]);
  }
});

it('never leaks subject.field in humanized effects, explains cross-host trustHostProject, and covers all 12 new codes', () => {
  const violations: string[] = [];
  for (const locale of LOCALES) {
    // Zero internal subject.field leak
    const perm = humanizeEffect({
      code: 'hostPermissionAdditionalImpact',
      impact: 'selected-scope',
      message: 'RAW permission detail',
      subject: {
        pluginId: 'official/web-feedback',
        target: 'grok',
        scope: 'project',
        field: 'permissions.web-feedback-read',
      },
    }, locale, new Map([['official/web-feedback', locale === 'zh-CN' ? '网页批注' : 'Web Feedback']]));
    expect(perm.context).not.toContain('permissions.web-feedback-read');
    expect(perm.context).not.toContain('permissions.');
    expect(perm.context).toContain(locale === 'zh-CN' ? '网页批注' : 'Web Feedback');

    // Cross-host trustHostProject (Codex, Copilot, Grok, plus Pi preserved)
    const codex = humanizeEffect({
      code: 'trustHostProject', impact: 'selected-scope', message: 'RAW',
      subject: { target: 'codex', scope: 'project' },
    }, locale);
    const copilot = humanizeEffect({
      code: 'trustHostProject', impact: 'selected-scope', message: 'RAW',
      subject: { target: 'copilot', scope: 'project' },
    }, locale);
    const grok = humanizeEffect({
      code: 'trustHostProject', impact: 'selected-scope', message: 'RAW',
      subject: { target: 'grok', scope: 'project' },
    }, locale);
    const pi = humanizeEffect({
      code: 'trustHostProject', impact: 'selected-scope', message: 'RAW',
      subject: { target: 'pi', scope: 'project' },
    }, locale);
    expect(codex.description).toMatch(/Codex/);
    expect(codex.description).not.toMatch(/Pi|trust\.json/);
    expect(copilot.description).toMatch(/Copilot/);
    expect(copilot.description).not.toMatch(/Pi|trust\.json/);
    expect(grok.description).toMatch(/Grok/);
    expect(grok.description).not.toMatch(/Pi|trust\.json/);
    expect(pi.description).toMatch(/trust\.json/);
    for (const entry of [codex, copilot, grok, pi]) {
      auditStringEntry(`trustHostProject.${entry.context}`, locale, entry.title + ' ' + entry.description, violations);
    }

    // Removed global plugin trust / Grok native install recovery symbols must fall back cleanly
    expect(Object.hasOwn(HUMANIZE_COPY_TABLES.effects, 'trustHostPlugin')).toBe(false);
    expect(humanizeEffect({
      code: 'trustHostPlugin', impact: 'selected-scope', message: 'RAW',
      subject: { pluginId: 'official/dev-workflow', target: 'grok', scope: 'user' },
    }, locale).title).toBe(HUMANIZE_COPY_TABLES.effects.unknown[locale].title);
    expect(Object.hasOwn(getMessages(locale), 'autoTrustPluginSummary')).toBe(false);
    expect(Object.hasOwn(HUMANIZE_COPY_TABLES.diagnostics, 'grokNativeInstallRecovery')).toBe(false);
    expect(humanizeDiagnostic({ code: 'grokNativeInstallRecovery' }, locale).title)
      .toBe(HUMANIZE_COPY_TABLES.diagnostics.unknown[locale].title);

    // 10 remaining diagnostics
    const unknownTitle = HUMANIZE_COPY_TABLES.diagnostics.unknown[locale].title;
    for (const code of [
      'codexProjectTrustDenied',
      'nativeTrustRequired',
      'nativeRegistrationMissing',
      'deploymentPostcheckFailed',
      'platformComponentsUnmet',
      'nativeIdentityUnconfirmed',
      'nativeObservationUnknown',
      'clientInstallEntryUnavailable',
      'exclusiveOwnerEvidenceInvalid',
      'operationPlanStale',
    ] as const) {
      const text = humanizeDiagnostic({ code }, locale);
      expect(text.title, `${code}:${locale}`).not.toBe(unknownTitle);
      auditStringEntry(code, locale, text.title + ' ' + text.description, violations);
    }
  }
  expect(violations).toEqual([]);
});

it('maps all spec §5.4 diagnostic entries and semantic aliases in both languages without fallback or jargon', () => {
  const violations: string[] = [];
  const independentCodes = [
    'grokConfigurationUnconfirmed',
    'grokProjectAuthorizationUnconfirmed',
    'configurationActivationConflict',
    'nativeActivationDisabled',
    'nativeCompatibilitySourcePresent',
    'nativeCompatibilityOverlap',
    'sourceMissing',
    'deploymentDependencyFailed',
    'dependencyStillRequired',
    'operationInterrupted',
    'processCleanupUnconfirmed',
    'permissionRelatedProjectUpdateIncomplete',
    'commandPluginUserScopeOnly',
    'nativeToolAuthorizationRequired',
  ] as const;

  const aliasTargets: ReadonlyArray<readonly [string, string]> = [
    ['operationCancelled', 'operationInterrupted'],
    ['nativeMutationPostcheckFailed', 'deploymentPostcheckFailed'],
    ['nativeInstallContentPostcheckFailed', 'deploymentPostcheckFailed'],
    ['nativeUnregisterPostcheckFailed', 'deploymentPostcheckFailed'],
    ['nativeRetirementPostcheckFailed', 'deploymentPostcheckFailed'],
    ['providerSwitchVerificationFailed', 'deploymentPostcheckFailed'],
    ['providerPostcheckFailed', 'deploymentPostcheckFailed'],
    ['nativeRecoveryFailed', 'targetFailed'],
    ['platformExecutionFailed', 'targetFailed'],
    ['platformProjectionFailed', 'targetFailed'],
    ['platformProjectionEvidenceFailed', 'targetFailed'],
    ['codexNativeRemoveFailed', 'targetFailed'],
    ['nativeRetireFailed', 'targetFailed'],
    ['nativeRetirePartial', 'operationIncomplete'],
    ['dependencyNotReady', 'dependencyApplyFailed'],
    ['userSkillProviderNotReady', 'dependencyApplyFailed'],
    ['commandPackageProviderNotSatisfied', 'commandPackageApplyFailed'],
    ['managedCommandRecoveryFailed', 'commandPackageApplyFailed'],
    ['marketplaceRegistrationForeign', 'deploymentOwnershipConflict'],
    ['deploymentOwnershipUnconfirmed', 'deploymentOwnershipConflict'],
    ['deploymentOwnerIdentityMismatch', 'deploymentOwnershipConflict'],
    ['sharedOwnershipConflict', 'deploymentOwnershipConflict'],
    ['foreignOutput', 'deploymentOwnershipConflict'],
    ['projectSkillProviderConflict', 'deploymentOwnershipConflict'],
    ['antigravityProjectPackageConflict', 'deploymentOwnershipConflict'],
    ['crossScopeSkillCollision', 'portableOutputConflict'],
    ['artifactCollision', 'portableOutputConflict'],
    ['supplementOwnershipUnconfirmed', 'supplementOwnershipConflict'],
    ['supplementPhysicalIdentityUnconfirmed', 'supplementOwnershipConflict'],
    ['nativeIdentityMismatch', 'nativeIdentityUnconfirmed'],
    ['nativeManagedRegistration', 'nativeIdentityUnconfirmed'],
    ['deploymentEvidenceMismatch', 'nativeIdentityUnconfirmed'],
    ['packageRetentionEvidenceInvalid', 'nativeIdentityUnconfirmed'],
    ['nativeEntryUnavailable', 'clientInstallEntryUnavailable'],
    ['nativeObservationUnavailable', 'nativeObservationUnknown'],
    ['nativeMarketplaceUnconfirmed', 'nativeObservationUnknown'],
    ['piNativeObservationUnconfirmed', 'nativeObservationUnknown'],
    ['providerUnobserved', 'nativeObservationUnknown'],
    ['nativeActivationEvidenceUnknown', 'deliveryStateUnconfirmed'],
    ['antigravityLegacyPackageUnconfirmed', 'deliveryStateUnconfirmed'],
    ['piProjectRegistrationNotVisible', 'deliveryStateUnconfirmed'],
    ['deploymentLayoutUnconfirmed', 'deliveryStateUnconfirmed'],
    ['permissionConfigurationPathUnconfirmed', 'permissionOwnershipDegraded'],
    ['portableComponentsUnmet', 'platformComponentsUnmet'],
    ['portableObservationFailed', 'stateInventoryFailed'],
    ['pluginIntentStateUnavailable', 'pluginIntentStateInvalid'],
    ['pluginIntentRootMissing', 'pluginIntentStateInvalid'],
    ['sourceConfigInvalid', 'catalogSourceUnavailable'],
    ['catalogReadFailed', 'catalogSourceUnavailable'],
    ['catalogSnapshotInvalid', 'catalogSourceUnavailable'],
    ['sourceRefreshConfirmationRequired', 'confirmationRequired'],
    ['pluginUnavailable', 'invalidRequest'],
    ['pluginSelectorAmbiguous', 'invalidRequest'],
    ['targetSelectionInvalid', 'invalidRequest'],
    ['selectedTargetUnavailable', 'invalidRequest'],
    ['invalidExactTargets', 'invalidRequest'],
    ['syncSelectorConflict', 'invalidRequest'],
    ['syncPluginNotDesired', 'invalidRequest'],
    ['nativeRouteUnsupported', 'invalidRequest'],
  ];

  for (const locale of LOCALES) {
    const unknownTitle = HUMANIZE_COPY_TABLES.diagnostics.unknown[locale].title;
    for (const code of independentCodes) {
      const text = humanizeDiagnostic({ code }, locale);
      expect(text.title, `${code}:${locale}`).not.toBe(unknownTitle);
      auditStringEntry(`${code}.title`, locale, text.title, violations);
      auditStringEntry(`${code}.description`, locale, text.description, violations);
    }

    // Specific contract checks (non-hardcoded scope, distinct sourceMissing & deploymentDependencyFailed, recovery guidance)
    const grokCfg = humanizeDiagnostic({ code: 'grokConfigurationUnconfirmed' }, locale);
    expect(grokCfg.description).not.toMatch(/项目授权|project permissions/i);

    const grokAuthUnknown = humanizeDiagnostic({ code: 'grokProjectAuthorizationUnconfirmed' }, locale);
    const grokAuthDenied = humanizeDiagnostic({ code: 'grokProjectAuthorizationDenied' }, locale);
    expect(grokAuthUnknown.title).not.toBe(grokAuthDenied.title);
    expect(grokAuthUnknown.description).toMatch(locale === 'zh-CN' ? /信任.*刷新/ : /trust.*refresh/i);

    const sourceMissing = humanizeDiagnostic({ code: 'sourceMissing' }, locale);
    const sourceUnavailable = humanizeDiagnostic({ code: 'catalogSourceUnavailable' }, locale);
    expect(sourceMissing.title).not.toBe(sourceUnavailable.title);
    expect(sourceMissing.description).not.toMatch(/检查网络|check the connection/i);
    expect(sourceMissing.description).toMatch(locale === 'zh-CN' ? /添加|恢复/ : /add|restore/i);

    const depStep = humanizeDiagnostic({ code: 'deploymentDependencyFailed' }, locale);
    const depPlugin = humanizeDiagnostic({ code: 'dependencyApplyFailed' }, locale);
    expect(depStep.title).not.toBe(depPlugin.title);
    expect(depStep.description).toMatch(locale === 'zh-CN' ? /同一插件|前置交付步骤/ : /earlier delivery step/i);

    expect(humanizeDiagnostic({ code: 'configurationActivationConflict' }, locale).description)
      .toMatch(locale === 'zh-CN' ? /启用.*停用.*冲突/ : /enabled.*disabled/i);
    expect(humanizeDiagnostic({ code: 'nativeActivationDisabled' }, locale).description)
      .toMatch(locale === 'zh-CN' ? /重新同步/ : /sync again/i);
    expect(humanizeDiagnostic({ code: 'dependencyStillRequired' }, locale).description)
      .toMatch(locale === 'zh-CN' ? /依赖方/ : /depend on/i);
    expect(humanizeDiagnostic({ code: 'operationInterrupted' }, locale).description)
      .toMatch(locale === 'zh-CN' ? /刷新.*重试/ : /refresh.*retry/i);
    expect(humanizeDiagnostic({ code: 'processCleanupUnconfirmed' }, locale).description)
      .toMatch(locale === 'zh-CN' ? /残留进程|后台/ : /background process/i);
    expect(humanizeDiagnostic({ code: 'permissionRelatedProjectUpdateIncomplete' }, locale).description)
      .toMatch(locale === 'zh-CN' ? /关联项目.*重新同步/ : /related projects.*sync again/i);
    expect(humanizeDiagnostic({ code: 'commandPluginUserScopeOnly' }, locale).description)
      .toMatch(locale === 'zh-CN' ? /全局/ : /globally/i);
    expect(humanizeDiagnostic({ code: 'nativeToolAuthorizationRequired' }, locale).description)
      .toMatch(locale === 'zh-CN' ? /外部工具授权/ : /external tool/i);

    for (const [alias, target] of aliasTargets) {
      const actual = humanizeDiagnostic({ code: alias }, locale);
      const expected = humanizeDiagnostic({ code: target }, locale);
      expect(actual, `${alias}->${target}:${locale}`).toEqual(expected);
      expect(actual.title, `${alias}:${locale}`).not.toBe(unknownTitle);
    }
  }

  for (const code of independentCodes) {
    const zh = humanizeDiagnostic({ code }, 'zh-CN');
    const en = humanizeDiagnostic({ code }, 'en');
    auditLocalePair(`${code}.title`, zh.title, en.title, violations);
    auditLocalePair(`${code}.description`, zh.description, en.description, violations);
  }
  expect(violations).toEqual([]);
});
