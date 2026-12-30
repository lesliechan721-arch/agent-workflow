import { humanizeDiagnostic, humanizeEffect, isAdditionalRisk } from '../src/i18n/humanizeEffects.ts';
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
    for (const code of ['changeHostPermissions', 'replaceSharedOutput', 'changeCommandRoutes', 'changeNativeTools', 'configPurge', 'removeOwnedOutput', 'deletePluginConfig', 'changeRelatedProjectPermissions', 'writePluginConfig', 'refreshTarget', 'updateCli']) {
      const item = { code, impact: 'shared' as const, message: 'RAW' };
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
      'cliRestartRequired', 'cliUpgradeInProgress', 'cliUpdateRegistryUnavailable', 'cliUpdateRegistryTimeout',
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

  it('flags Pi project trust as an additional risk and explains what Pi can load', () => {
    const effect = {
      code: 'trustHostProject',
      impact: 'selected-scope',
      subject: { target: 'pi', scope: 'project' },
      message: 'Trust project /private/demo in Pi (/private/trust.json).',
    } as const;
    expect(isAdditionalRisk(effect)).toBe(true);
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
