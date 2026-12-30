import assert from 'node:assert/strict';
import test from 'node:test';
import { classify, countSource, isRegularGitFileMode } from './business-size.mjs';

test('business measure counts shipped code, but not tests, declarations, scripts or locale data', () => {
  for (const path of ['src/modules/chat/Chat.tsx','server/modules/bots/index.ts','electron/preload.cjs','shared/protocol/chat.js','public/asr-pcm-worklet.js','scripts/update/health.mjs']) {
    assert.ok(classify(path), path);
  }
  for (const path of ['server/x.test.ts','src/x.d.ts','src/x/tests/a.tsx','electron/scripts/icons.js','scripts/update/a.test.mjs','src/modules/i18n/locales/zh/chat.json','vendor/test.js']) {
    assert.equal(classify(path), null, path);
  }
});

test('blank lines, documentation, and inline comments do not count as business logic', () => {
  const plain = 'export const url = "https://localhost";';
  const withNotes = '\n/* ignored\n * entirely */\n/** declaration doc */\n'+plain+' // ignored\n\n';
  assert.equal(countSource('x.ts',plain).sloc,1);
  assert.deepEqual(countSource('x.ts',withNotes),countSource('x.ts',plain));
});

test('pretty printing and joining code change SLOC but not the independent token count', () => {
  const a = countSource('x.ts','function f() { return 1; }');
  const b = countSource('x.ts','function f() {\n  return 1;\n}');
  assert.deepEqual([a.sloc,b.sloc],[1,3]);
  assert.equal(a.tokens,b.tokens);
});

test('git ls-tree mode filter accepts regular files and skips symlinks or submodules', () => {
  assert.equal(isRegularGitFileMode('100644'), true);
  assert.equal(isRegularGitFileMode('100755'), true);
  assert.equal(isRegularGitFileMode('120000'), false);
  assert.equal(isRegularGitFileMode('160000'), false);
});
