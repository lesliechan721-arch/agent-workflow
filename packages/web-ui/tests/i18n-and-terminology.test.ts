import { describe, expect, it } from 'vitest';

import { PROFILE_MESSAGES } from '../src/features/profiles/profileMessages.ts';
import {
  detectBrowserLocale,
  formatOriginalLanguageNote,
  MESSAGES,
  shouldShowOriginalLanguageNote,
  TARGET_DISPLAY_NAMES,
} from '../src/i18n/messages.ts';

const FORBIDDEN_INTERNAL_JARGON = [
  /\bConfig v5\b/i,
  /\bConfig Store v6\b/i,
  /\bplatformOnly\b/,
  /\bsubagentCommands\b/,
  /\bcommon\b/,
  /\bActive\b/,
  /插件目录/,
];

// Detect common UI emoji blocks (zero Emoji in UI copy)
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

describe('bilingual dictionary and terminology discipline', () => {
  it('maintains exact key parity between zh-CN and en with non-empty values', () => {
    const zhKeys = Object.keys(MESSAGES['zh-CN']).sort();
    const enKeys = Object.keys(MESSAGES.en).sort();
    expect(enKeys).toEqual(zhKeys);

    for (const key of zhKeys) {
      const zhVal = MESSAGES['zh-CN'][key as keyof typeof MESSAGES['zh-CN']];
      const enVal = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(zhVal.trim().length, `zh-CN.${key} empty`).toBeGreaterThan(0);
      expect(enVal.trim().length, `en.${key} empty`).toBeGreaterThan(0);
    }
  });

  it('contains zero forbidden internal source jargon and zero emoji characters', () => {
    for (const locale of ['zh-CN', 'en'] as const) {
      for (const [key, value] of Object.entries(MESSAGES[locale])) {
        expect(EMOJI_RE.test(value), `emoji found in ${locale}.${key}`).toBe(false);
        for (const pattern of FORBIDDEN_INTERNAL_JARGON) {
          expect(pattern.test(value), `forbidden jargon ${pattern} in ${locale}.${key}: ${value}`).toBe(false);
        }
      }
    }
    for (const [id, names] of Object.entries(TARGET_DISPLAY_NAMES)) {
      expect(EMOJI_RE.test(names['zh-CN']), `emoji in target zh-CN ${id}`).toBe(false);
      expect(EMOJI_RE.test(names.en), `emoji in target en ${id}`).toBe(false);
    }
    for (const locale of ['zh-CN', 'en'] as const) {
      for (const [key, value] of Object.entries(PROFILE_MESSAGES[locale])) {
        expect(EMOJI_RE.test(value), `emoji found in PROFILE_MESSAGES.${locale}.${key}`).toBe(false);
        for (const pattern of FORBIDDEN_INTERNAL_JARGON) {
          expect(pattern.test(value), `forbidden jargon ${pattern} in PROFILE_MESSAGES.${locale}.${key}: ${value}`).toBe(false);
        }
      }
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
