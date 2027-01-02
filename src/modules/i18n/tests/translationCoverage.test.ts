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
await switchLanguage('ja');
await switchLanguage('ko');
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

// One contract for each supported section: keys, non-blank values, interpolation and rich-text tags.
const assertLocaleContract = (
  source: unknown,
  translated: unknown,
  scope: string,
  { minimum = 0, compareRefTags = true } = {},
) => {
  expect(source, `English source for ${scope}`).not.toBeNull();
  expect(source, `English source for ${scope}`).toBeTypeOf('object');
  expect(translated, `localized source for ${scope}`).not.toBeNull();
  expect(translated, `localized source for ${scope}`).toBeTypeOf('object');
  const en = flatten(source);
  const localized = flatten(translated);
  expect(en.size, `English source for ${scope} must be non-empty`).toBeGreaterThan(minimum);

  expect([...en.keys()].filter(key => !localized.has(key)), `missing keys in ${scope}`).toEqual([]);
  expect([...localized.entries()].filter(([, text]) => text.trim() === '').map(([key]) => key),
    `blank keys in ${scope}`).toEqual([]);
  const drifted = [...en.entries()].filter(([key, text]) => {
    const translation = localized.get(key);
    return translation !== undefined && (
      placeholdersOf(text).sort().join('|') !== placeholdersOf(translation).sort().join('|')
      || (compareRefTags && refTagsOf(text) !== refTagsOf(translation))
    );
  }).map(([key]) => key);
  expect(drifted, `placeholder drift in ${scope}`).toEqual([]);
};

describe('Chinese locales ship a complete Git namespace', () => {
  test.each(CHINESE_LOCALES)('%s registers and translates every Git key', locale => {
    expect(i18n.hasResourceBundle(locale, 'git')).toBe(true);
    assertLocaleContract(i18n.getResourceBundle('en', 'git'), zhGitBundles[locale], `${locale} git`, { minimum: 150 });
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

describe('Chinese locales ship complete Bot, onboarding, voice, and Git settings sections', () => {
  const REQUIRED_SECTIONS = [
    { namespace: 'settings', section: 'botMemory', compareRefTags: false },
    { namespace: 'settings', section: 'botConsolidation', compareRefTags: false },
    { namespace: 'auth', section: 'onboarding', compareRefTags: true },
    { namespace: 'chat', section: 'voice', compareRefTags: true },
    { namespace: 'settings', section: 'voiceSettings', compareRefTags: true },
    { namespace: 'settings', section: 'git', compareRefTags: true },
    { namespace: 'sidebar', section: 'recent', compareRefTags: true },
  ] as const;

  test.each(CHINESE_LOCALES)('%s translates the required sections', locale => {
    for (const { namespace, section, compareRefTags } of REQUIRED_SECTIONS) {
      const enBundle = i18n.getResourceBundle('en', namespace) as Record<string, unknown>;
      const localizedBundle = i18n.getResourceBundle(locale, namespace) as Record<string, unknown>;
      assertLocaleContract(enBundle[section], localizedBundle[section], `${locale} ${namespace}.${section}`, { compareRefTags });
    }
  });

  test('onboarding Git identity help is available in the supported locales', () => {
    for (const locale of ['en', ...CHINESE_LOCALES] as const) {
      const auth = i18n.getResourceBundle(locale, 'auth') as {
        onboarding?: { gitNameHint?: string; gitEmailHint?: string };
      };
      expect(auth.onboarding?.gitNameHint, locale).toBeTruthy();
      expect(auth.onboarding?.gitEmailHint, locale).toBeTruthy();
    }
  });
});

describe('CJK locales ship shell connect/copy overlay and voice permission guidance keys', () => {
  const CJK_LOCALES = ['zh-CN', 'zh-TW', 'ja', 'ko'] as const;

  test.each(CJK_LOCALES)('%s translates shell.copyOverlay, shell openTerminal actions, and voice denied guidance', locale => {
    const enChat = i18n.getResourceBundle('en', 'chat') as {
      shell: {
        actions: Record<string, string>;
        copyOverlay: Record<string, string>;
      };
      voice: {
        errors: Record<string, string>;
      };
    };
    const localizedChat = i18n.getResourceBundle(locale, 'chat') as {
      shell?: {
        actions?: Record<string, string>;
        copyOverlay?: Record<string, string>;
      };
      voice?: {
        errors?: Record<string, string>;
      };
    };

    assertLocaleContract(
      enChat.shell.copyOverlay,
      localizedChat.shell?.copyOverlay,
      `${locale} chat.shell.copyOverlay`,
    );

    for (const actionKey of ['openTerminal', 'openTerminalTitle'] as const) {
      const value = localizedChat.shell?.actions?.[actionKey];
      expect(value?.trim(), `${locale} chat.shell.actions.${actionKey}`).toBeTruthy();
    }

    for (const errorKey of ['denied', 'denied_ios_pwa'] as const) {
      const value = localizedChat.voice?.errors?.[errorKey];
      expect(value?.trim(), `${locale} chat.voice.errors.${errorKey}`).toBeTruthy();
    }
  });
});
