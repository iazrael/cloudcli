import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test } from 'vitest';

import { StreamingMarkdown } from '@/modules/chat/transcript/StreamingMarkdown';

const USAGE = 'Current week (all models): 85% used\nCurrent week (Fable): 0% used';

test('local command output keeps line breaks while ordinary replies stay standard Markdown', () => {
  const withBreaks = render(<StreamingMarkdown breaks>{USAGE}</StreamingMarkdown>);
  assert.equal(withBreaks.container.querySelectorAll('br').length, 1);
  withBreaks.unmount();

  const plain = render(<StreamingMarkdown>{USAGE}</StreamingMarkdown>);
  assert.equal(plain.container.querySelectorAll('br').length, 0);
});
