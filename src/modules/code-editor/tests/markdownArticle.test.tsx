import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';

import MarkdownPreview from '@/modules/code-editor/markdown/MarkdownPreview';

it('renders article metadata, preserves YAML and loads standalone video only on demand', () => {
  const url = 'https://example.org/sample.mp4?tag=29';
  const content = [
    '---', 'title: "文章"', 'source_author: 作者', 'source_url: https://example.org/',
    'published_at: 2026-12-25T04:00:01Z', 'tags: [古文, AI]', 'compiled_to:', '  - wiki/test.md',
    '---', '', '**正文**', '', `[文中视频](${url})`,
  ].join('\r\n');
  const { container } = render(<MarkdownPreview content={content} />);
  expect(screen.getByRole('heading', { name: '文章' })).toBeDefined();
  expect(screen.getByRole('link', { name: '作者' }).getAttribute('href')).toBe('https://example.org/');
  expect(screen.getByText('古文')).toBeDefined();
  expect(container.querySelector('details')?.textContent).toContain('wiki/test.md');
  expect(container.querySelector('strong')?.textContent).toBe('正文');
  expect(screen.getByRole('link', { name: '文中视频' }).getAttribute('href')).toBe(url);
  expect(container.querySelector('video')).toBeNull();
  fireEvent.click(screen.getByRole('button'));
  expect(container.querySelector('video')?.getAttribute('src')).toBe(url);
});

it.each(['---\ntitle: [broken\n---', '---\ntitle: incomplete', '---\n普通文字\n---'])(
  'keeps ordinary markdown and invalid headers visible for %s', (header) => {
    const { container } = render(<MarkdownPreview content={header + '\n\n正文 [视频](https://example.org/a.mp4)'} />);
    expect(container.querySelector('details, button, video')).toBeNull();
    expect(container.textContent).toContain(header.split('\n')[1]);
  },
);
