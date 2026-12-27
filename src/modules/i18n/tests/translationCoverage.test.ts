import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import { i18n, initI18n, switchLanguage } from '@/modules/i18n';
import zhCNGit from '@/modules/i18n/locales/zh-CN/git.json';
import zhTWGit from '@/modules/i18n/locales/zh-TW/git.json';

// 本文件过去靠同 worker 里其他测试加载好的语言包"侥幸"通过；vitest 分桶变化
// 一动就翻车。这里自行加载三份语言包，保证断言不依赖执行顺序。
await initI18n();
await switchLanguage('zh-CN');
await switchLanguage('zh-TW');
await switchLanguage('en');

/**
 * Guards the class of bug behind the "Git panel is still English in Chinese"
 * report: `fallbackLng: 'en'` makes a missing key render English silently, so a
 * locale that simply never shipped a namespace looks like a translation-quality
 * problem instead of the missing-file problem it is.
 *
 * The Git namespace is the one these assertions cover because it is the
 * namespace the Chinese locales were missing entirely. Other namespaces still
 * have known gaps in other languages; asserting on them here would fail for
 * reasons unrelated to this file's purpose.
 */

const LOCALES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'locales',
);

const CHINESE_LOCALES = ['zh-CN', 'zh-TW'] as const;

/** Flattens a bundle into `a.b.c` -> leaf value, the form i18next resolves. */
const flatten = (
  value: unknown,
  prefix = '',
  into = new Map<string, string>(),
): Map<string, string> => {
  if (value === null || typeof value !== 'object') {
    into.set(prefix, String(value));
    return into;
  }

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    flatten(child, prefix ? `${prefix}.${key}` : key, into);
  }

  return into;
};

/** `{{ name }}` interpolations a translation must keep verbatim. */
const placeholdersOf = (text: string): string[] =>
  (text.match(/\{\{\s*[\w.]+\s*\}\}/g) ?? []).map(token => token.replace(/\s+/g, ''));

/** Rich-text tags a translation must keep balanced and identical in count. */
const refTagsOf = (text: string): number => (text.match(/<\/?ref>/g) ?? []).length;

const zhGitBundles = {
  'zh-CN': zhCNGit,
  'zh-TW': zhTWGit,
} as const;

describe('Chinese locales ship a complete Git namespace', () => {
  // Without this floor every assertion below would pass vacuously if the
  // resource bundles silently stopped importing (an empty bundle has no
  // missing keys and no blank values).
  test('the English git baseline actually loaded', () => {
    expect(flatten(i18n.getResourceBundle('en', 'git')).size).toBeGreaterThan(150);
  });

  test.each(CHINESE_LOCALES)('%s registers the git namespace', locale => {
    expect(i18n.hasResourceBundle(locale, 'git')).toBe(true);
  });

  test.each(CHINESE_LOCALES)('%s translates every English git key', locale => {
    const en = flatten(i18n.getResourceBundle('en', 'git'));
    const localized = flatten(zhGitBundles[locale]);

    const missing = [...en.keys()].filter(key => !localized.has(key));

    expect(missing, `missing ${locale} git keys: ${missing.join(', ')}`).toEqual([]);
  });

  test.each(CHINESE_LOCALES)('%s has no empty git translation', locale => {
    const blank = [...flatten(zhGitBundles[locale])]
      .filter(([, text]) => text.trim() === '')
      .map(([key]) => key);

    expect(blank, `blank ${locale} git keys: ${blank.join(', ')}`).toEqual([]);
  });

  test.each(CHINESE_LOCALES)('%s keeps the git placeholders intact', locale => {
    const en = flatten(i18n.getResourceBundle('en', 'git'));
    const localized = flatten(zhGitBundles[locale]);

    const drifted: string[] = [];

    for (const [key, english] of en) {
      const translation = localized.get(key);

      if (translation === undefined) {
        continue;
      }

      const expected = placeholdersOf(english).sort().join('|');
      const actual = placeholdersOf(translation).sort().join('|');

      if (expected !== actual || refTagsOf(english) !== refTagsOf(translation)) {
        drifted.push(key);
      }
    }

    expect(drifted, `placeholder drift in ${locale}: ${drifted.join(', ')}`).toEqual([]);
  });
});

/**
 * The reported symptom was literal English on screen, so the strongest
 * assertion is the one that asks i18next the same question the Git panel asks.
 * A key can exist and still resolve to English if it lands in the wrong nesting
 * level, which the flatten-based checks above cannot see.
 */
describe('the Git panel resolves Chinese text, not the English fallback', () => {
  // Labels taken verbatim from the reported screen: the tab strip, the commit
  // composer, the staged-file list and the status legend.
  const PANEL_KEYS = [
    'tabs.changes',
    'tabs.compare',
    'tabs.history',
    'tabs.branches',
    'tabs.worktrees',
    'composer.commit',
    'composer.placeholder',
    'changes.stageAll',
    'changes.noStagedFiles',
    'legend.title',
  ] as const;

  test.each(CHINESE_LOCALES)('%s renders those labels in Chinese', async locale => {
    const previous = i18n.language;
    await i18n.changeLanguage(locale);

    try {
      const english = i18n.getResourceBundle('en', 'git') as Record<string, unknown>;
      const read = (bundle: Record<string, unknown>, key: string): unknown =>
        key.split('.').reduce<unknown>(
          (node, part) => (node as Record<string, unknown> | undefined)?.[part],
          bundle,
        );

      const untranslated = PANEL_KEYS.filter(key => {
        const rendered = i18n.t(`git:${key}`);
        // Equal to the English source means the fallback fired.
        if (rendered === read(english, key)) {
          return true;
        }
        // A Chinese locale must actually contain CJK somewhere in the string.
        return !/[\u4e00-\u9fff]/.test(rendered);
      });

      expect(
        untranslated,
        `${locale} still falls back to English for: ${untranslated.join(', ')}`,
      ).toEqual([]);
    } finally {
      await i18n.changeLanguage(previous);
    }
  });
});

describe('locale bundles on disk match what i18n registers', () => {
  // The original bug was two-fold: the JSON file did not exist, and config.ts
  // never imported a git namespace for these locales. Checking the registered
  // namespace set against the directory contents catches the second half, which
  // a file-existence assertion alone would miss.
  test.each(CHINESE_LOCALES)('%s has a bundle for every namespace file', locale => {
    const onDisk = fs
      .readdirSync(path.join(LOCALES_DIR, locale))
      .filter(entry => entry.endsWith('.json'))
      .map(entry => entry.slice(0, -'.json'.length))
      .sort();

    // `options.ns` is typed as `string | readonly string[]` because i18next
    // accepts a single namespace as a bare string too.
    const declaredNs = i18n.options.ns;
    const namespaces = (Array.isArray(declaredNs) ? declaredNs : [declaredNs])
      .filter((namespace): namespace is string => typeof namespace === 'string')
      .filter(namespace => i18n.hasResourceBundle(locale, namespace))
      .sort();

    expect(namespaces).toEqual(onDisk);
  });

  test('the git bundle is committed for both Chinese locales', () => {
    for (const locale of CHINESE_LOCALES) {
      expect(
        fs.existsSync(path.join(LOCALES_DIR, locale, 'git.json')),
        `${locale}/git.json is missing`,
      ).toBe(true);
    }
  });
});

describe('Chinese locales ship complete Bot memory & consolidation settings sections', () => {
  const BOT_SETTINGS_SECTIONS = ['botMemory', 'botConsolidation'] as const;

  test.each(CHINESE_LOCALES)('%s translates every English botMemory and botConsolidation key', locale => {
    const enSettings = i18n.getResourceBundle('en', 'settings') as Record<string, unknown>;
    const localizedSettings = i18n.getResourceBundle(locale, 'settings') as Record<string, unknown>;

    for (const section of BOT_SETTINGS_SECTIONS) {
      const enKeys = flatten(enSettings[section]);
      const localizedKeys = flatten(localizedSettings[section]);
      expect(enKeys.size, `en settings.${section} must be non-empty`).toBeGreaterThan(0);

      const missing = [...enKeys.keys()].filter(key => !localizedKeys.has(key));
      expect(missing, `missing ${locale} settings.${section} keys: ${missing.join(', ')}`).toEqual([]);

      const blank = [...localizedKeys.entries()]
        .filter(([, text]) => text.trim() === '')
        .map(([key]) => key);
      expect(blank, `blank ${locale} settings.${section} keys: ${blank.join(', ')}`).toEqual([]);

      const drifted: string[] = [];
      for (const [key, english] of enKeys) {
        const translation = localizedKeys.get(key);
        if (translation === undefined) {
          continue;
        }
        if (placeholdersOf(english).sort().join('|') !== placeholdersOf(translation).sort().join('|')) {
          drifted.push(key);
        }
      }
      expect(drifted, `placeholder drift in ${locale} settings.${section}: ${drifted.join(', ')}`).toEqual([]);
    }
  });
});

describe('Chinese locales ship complete onboarding, voice, and Git settings sections', () => {
  const REQUIRED_SECTIONS = [
    { namespace: 'auth', section: 'onboarding' },
    { namespace: 'chat', section: 'voice' },
    { namespace: 'settings', section: 'voiceSettings' },
    { namespace: 'settings', section: 'git' },
  ] as const;

  test.each(CHINESE_LOCALES)('%s translates every English onboarding, voice, and git settings key', locale => {
    for (const { namespace, section } of REQUIRED_SECTIONS) {
      const enBundle = i18n.getResourceBundle('en', namespace) as Record<string, unknown>;
      const localizedBundle = i18n.getResourceBundle(locale, namespace) as Record<string, unknown>;

      const enKeys = flatten(enBundle[section]);
      const localizedKeys = flatten(localizedBundle[section]);
      expect(enKeys.size, `en ${namespace}.${section} must be non-empty`).toBeGreaterThan(0);

      const missing = [...enKeys.keys()].filter(key => !localizedKeys.has(key));
      expect(missing, `missing ${locale} ${namespace}.${section} keys: ${missing.join(', ')}`).toEqual([]);

      const blank = [...localizedKeys.entries()]
        .filter(([, text]) => text.trim() === '')
        .map(([key]) => key);
      expect(blank, `blank ${locale} ${namespace}.${section} keys: ${blank.join(', ')}`).toEqual([]);

      const drifted: string[] = [];
      for (const [key, english] of enKeys) {
        const translation = localizedKeys.get(key);
        if (translation === undefined) {
          continue;
        }
        if (
          placeholdersOf(english).sort().join('|') !== placeholdersOf(translation).sort().join('|')
          || refTagsOf(english) !== refTagsOf(translation)
        ) {
          drifted.push(key);
        }
      }
      expect(drifted, `placeholder drift in ${locale} ${namespace}.${section}: ${drifted.join(', ')}`).toEqual([]);
    }
  });

  test.each(['en', ...CHINESE_LOCALES] as const)('%s onboarding git hints describe app-only storage rather than global git config', locale => {
    const authBundle = i18n.getResourceBundle(locale, 'auth') as {
      onboarding?: { gitNameHint?: string; gitEmailHint?: string };
    };
    expect(authBundle.onboarding?.gitNameHint).toBeTruthy();
    expect(authBundle.onboarding?.gitEmailHint).toBeTruthy();
    expect(authBundle.onboarding?.gitNameHint).not.toContain('git config --global');
    expect(authBundle.onboarding?.gitEmailHint).not.toContain('git config --global');
  });
});
