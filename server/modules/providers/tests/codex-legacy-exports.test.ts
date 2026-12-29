import assert from 'node:assert/strict';
import test from 'node:test';

import {
  cleanCodexShellOutput, extractCodexUserImages, parseCodexExecScript, parseCodexPatch,
  readCodexMemoryCitations, unifiedDiffToTexts,
} from '../list/codex/codex-sessions.provider.js';

// The npm package does not restrict deep imports. Keep the original module
// usable even though rollout history no longer uses these helpers internally.
test('Codex session helpers retain their deep-import behavior', () => {
  assert.deepEqual(extractCodexUserImages({ images: ['data:image/png;base64,AA=='] }),
    [{ data: 'data:image/png;base64,AA==' }]);
  assert.equal(extractCodexUserImages({ content: [{ type: 'localImage', path: 'unused.png' }] }), undefined);
  assert.deepEqual(parseCodexExecScript('await tools.write_stdin({ chars: "abc" })'),
    [{ kind: 'stdin', chars: 'abc' }]);
  assert.deepEqual(cleanCodexShellOutput('Exit code: 2\nOutput:\noops'), {
    output: 'oops', exitCode: 2, runningCellId: undefined, truncated: false,
  });

  const citation = '<oai-mem-citation><citation_entries>memo:2|note=[why]\nnotes:7</citation_entries></oai-mem-citation>';
  assert.deepEqual(readCodexMemoryCitations('reply \n' + citation), {
    text: 'reply', memoryCitations: [{ source: 'memo:2', note: 'why' }, { source: 'notes:7' }],
  });
  assert.deepEqual(readCodexMemoryCitations(citation + ' more'), { text: citation + ' more' });
  assert.deepEqual(readCodexMemoryCitations('plain'), { text: 'plain' });
  assert.deepEqual(unifiedDiffToTexts('@@ -1 +1 @@\n-old\n+new\n\\ No newline at end of file\n'),
    { oldText: 'old', newText: 'new' });
  assert.deepEqual(parseCodexPatch('*** Begin Patch\n*** Update File: f\n same\n-old\n+new\n*** End Patch'), [
    { filePath: 'f', changeType: 'update', oldText: 'same\nold', newText: 'same\nnew' },
  ]);
});
