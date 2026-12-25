import { fireEvent, render, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';

import MarkdownPreview from '@/modules/code-editor/markdown/MarkdownPreview';
import { ThemeProvider } from '@/shared/context/ThemeContext';

it('toggles README code blocks without folding the following section', async () => {
  const content = [
    '<details>', '<summary>从源码启动（Git 仓库）</summary>', '',
    '```bash', 'npm run build', '```', '', 'Windows PowerShell：', '',
    '```powershell', 'npm run server', '```', '', '</details>', '', '## 核心能力',
  ].join('\n');
  const { container } = render(<ThemeProvider><MarkdownPreview content={content} /></ThemeProvider>);
  const details = container.querySelector('details')!;
  expect(details).not.toBeNull();
  expect(details.open).toBe(false);
  const summary = details.querySelector('summary')!;
  expect(summary.textContent).toBe('从源码启动（Git 仓库）');
  fireEvent.click(summary);
  await waitFor(() => expect(details.open).toBe(true));
  expect(details.querySelectorAll('button')).toHaveLength(2);
  expect(details.contains(container.querySelector('h2'))).toBe(false);
  fireEvent.click(summary);
  expect(details.open).toBe(false);
});

it('allows open but keeps code examples and unrelated HTML inert', () => {
  const content = [
    '<details open><summary>示例</summary>', '',
    '`<details>`', '', '<img src="bad" onerror="alert(1)">', '',
    '<script>alert(1)</script>', '', '</details>',
  ].join('\n');
  const { container } = render(<ThemeProvider><MarkdownPreview content={content} /></ThemeProvider>);
  expect(container.querySelectorAll('details')).toHaveLength(1);
  expect(container.querySelector('details')?.open).toBe(true);
  expect(container.querySelector('code')?.textContent).toBe('<details>');
  expect(container.querySelector('script, img')).toBeNull();
  expect(container.textContent).toContain('<script>');
});

it('leaves an unfinished disclosure visible while editing', () => {
  const { container } = render(<MarkdownPreview content={'<details>\n<summary>标题</summary>\n\n正文'} />);
  expect(container.querySelector('details')).toBeNull();
  expect(container.textContent).toContain('<details>');
  expect(container.textContent).toContain('正文');
});
