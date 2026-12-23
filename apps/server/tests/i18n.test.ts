import { describe, expect, it } from 'vitest';
import {
  MESSAGES,
  SUPPORTED_LOCALES,
  getCurrentLocale,
  localizeHostName,
  localizeServerText,
  localizeWindowName,
  normalizeLocale,
  resolveLocale,
  setCurrentLocale,
  tGlobal,
  translate,
  type MessageKey,
} from '../../web/src/i18n.js';

function extractPlaceholders(template: string): string[] {
  const matches = template.match(/\{[a-zA-Z0-9_]+\}/g) ?? [];
  return Array.from(new Set(matches)).sort();
}

describe('Web UI bilingual i18n dictionary & resolution', () => {
  it('maintains 100% key parity across zh-CN and en dictionaries', () => {
    expect(SUPPORTED_LOCALES).toEqual(['zh-CN', 'en']);
    const zhKeys = Object.keys(MESSAGES['zh-CN']).sort();
    const enKeys = Object.keys(MESSAGES.en).sort();
    expect(enKeys).toEqual(zhKeys);
    expect(zhKeys.length).toBeGreaterThan(200);
  });

  it('maintains identical placeholder sets and non-empty values for every key', () => {
    const keys = Object.keys(MESSAGES['zh-CN']) as MessageKey[];
    for (const key of keys) {
      const zhVal = MESSAGES['zh-CN'][key];
      const enVal = MESSAGES.en[key];
      expect(zhVal.trim().length, `zh-CN value empty for ${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `en value empty for ${key}`).toBeGreaterThan(0);
      expect(
        extractPlaceholders(enVal),
        `placeholder mismatch for ${key}: zh="${zhVal}" vs en="${enVal}"`,
      ).toEqual(extractPlaceholders(zhVal));
    }
  });

  it('contains zero stray CJK characters in English strings outside the language toggle', () => {
    const allowedKeys = new Set<MessageKey>([
      'topbar.langToggleLabel',
      'topbar.langToggleTitle',
    ]);
    const cjkRegex = /\p{Script=Han}/u;
    const keys = Object.keys(MESSAGES.en) as MessageKey[];
    for (const key of keys) {
      if (allowedKeys.has(key)) continue;
      expect(
        cjkRegex.test(MESSAGES.en[key]),
        `stray CJK found in EN key "${key}": ${MESSAGES.en[key]}`,
      ).toBe(false);
    }
  });

  it('follows Token Usage single-button language toggle labels', () => {
    expect(MESSAGES['zh-CN']['topbar.langToggleLabel']).toBe('EN');
    expect(MESSAGES.en['topbar.langToggleLabel']).toBe('中文');
  });

  it('resolves locale with strict priority: ?lang= > localStorage > navigator.language', () => {
    expect(normalizeLocale('zh')).toBe('zh-CN');
    expect(normalizeLocale('zh_CN')).toBe('zh-CN');
    expect(normalizeLocale('zh-Hans')).toBe('zh-CN');
    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('fr')).toBeNull();

    // URL wins over storage and navigator
    expect(
      resolveLocale({ search: '?lang=en', stored: 'zh-CN', navigatorLang: 'zh-CN' }),
    ).toBe('en');
    expect(
      resolveLocale({ search: '?lang=zh-CN', stored: 'en', navigatorLang: 'en-US' }),
    ).toBe('zh-CN');

    // Storage wins over navigator when URL has no valid lang
    expect(
      resolveLocale({ search: '?foo=bar', stored: 'zh-CN', navigatorLang: 'en-US' }),
    ).toBe('zh-CN');
    expect(
      resolveLocale({ search: '?lang=invalid', stored: 'en', navigatorLang: 'zh-CN' }),
    ).toBe('en');

    // Navigator fallback: zh* -> zh-CN, everything else -> en
    expect(resolveLocale({ search: '', stored: null, navigatorLang: 'zh-TW' })).toBe('zh-CN');
    expect(resolveLocale({ search: '', stored: null, navigatorLang: 'en-GB' })).toBe('en');
    expect(resolveLocale({ search: '', stored: null, navigatorLang: 'ja-JP' })).toBe('en');
    expect(resolveLocale({})).toBe('en');
  });

  it('interpolates parameters cleanly via translate() and tGlobal()', () => {
    const prev = getCurrentLocale();
    try {
      expect(translate('en', 'time.minutesAgo', { n: 5 })).toBe('5m ago');
      expect(translate('zh-CN', 'time.minutesAgo', { n: 5 })).toBe('5分钟前');

      setCurrentLocale('en');
      expect(tGlobal('common.allHostsCount', { count: 3 })).toBe('All Hosts (3)');

      setCurrentLocale('zh-CN');
      expect(tGlobal('common.allHostsCount', { count: 3 })).toBe('全部主机 (3)');
    } finally {
      setCurrentLocale(prev);
    }
  });

  it('localizes built-in host/window names and server progress templates cleanly', () => {
    expect(localizeHostName('本机', true, 'en')).toBe('Local');
    expect(localizeHostName('Local', true, 'zh-CN')).toBe('本机');
    expect(localizeHostName('gpu-node-01', false, 'en')).toBe('gpu-node-01');
    expect(localizeWindowName('飞书对话', 'en')).toBe('Feishu Chats');
    expect(localizeWindowName('飞书对话', 'zh-CN')).toBe('飞书对话');

    expect(localizeServerText('正在思考并处理中...', 'en')).toBe('Thinking and working...');
    expect(localizeServerText('Swarm 协作中 · 3/4 成员', 'en')).toBe(
      'Swarm active · 3/4 workers',
    );
    expect(localizeServerText('Goal 巡检 · 2/5 步 · 每 30 分钟', 'en')).toBe(
      'Goal watch · 2/5 steps · Every 30m',
    );
    expect(localizeServerText('正在修改 src/app.ts', 'en')).toBe('Editing src/app.ts');
    expect(localizeServerText('正在修改 src/app.ts', 'zh-CN')).toBe('正在修改 src/app.ts');
  });
});
