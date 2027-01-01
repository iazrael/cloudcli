import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { describe, it } from 'vitest';

import MarkdownPreview from '@/modules/code-editor/markdown/MarkdownPreview';
import { ThemeProvider } from '@/shared/context/ThemeContext';

describe('MarkdownPreview math delimiters', () => {
  it('renders \\(…\\) inline and \\[…\\] display math', () => {
    const { container } = render(
      <MarkdownPreview content={['Euler: \\(e^{i\\pi} + 1 = 0\\).', '', '\\[', 'E = mc^2', '\\]'].join('\n')} />,
    );
    assert.equal(container.querySelectorAll('.katex').length, 2);
    assert.equal(container.querySelectorAll('.katex-display').length, 1);
  });

  it('leaves $$ math holding \\(…\\) intact and ignores delimiters in code', () => {
    const source = [
      String.raw`Inline $$\text{\(x\)}$$ after.`,
      '',
      'Write `\\(x\\)` for inline math:',
      '',
      '```tex',
      String.raw`\[ x^2 \]`,
      '```',
    ].join('\n');
    const { container } = render(
      <ThemeProvider>
        <MarkdownPreview content={source} />
      </ThemeProvider>,
    );
    assert.equal(container.querySelectorAll('.katex-error').length, 0);
    assert.equal(container.querySelectorAll('.katex').length, 1);
    assert.match(container.textContent ?? '', /\\\(x\\\)/);
    assert.match(container.textContent ?? '', /\\\[ x\^2 \\\]/);
  });
});
