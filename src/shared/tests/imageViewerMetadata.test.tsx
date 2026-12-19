import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { UnifiedImageViewer } from '@/shared/ui/UnifiedImageViewer';
import { ImageViewerSurface } from '@/shared/ui/ImageViewerSurface';

afterEach(() => vi.restoreAllMocks());

test('shows decoded pixel dimensions independently of zoom and clears them for a new source or error', () => {
  const onLoad = vi.fn();
  const { rerender } = render(<UnifiedImageViewer src="/first.png" filePath="/repo/first.png" onClose={vi.fn()} onImageLoad={onLoad} />);
  const image = screen.getByRole('img');
  Object.defineProperties(image, { naturalWidth: { configurable: true, value: 1920 }, naturalHeight: { configurable: true, value: 1080 } });
  fireEvent.load(image);
  expect(screen.getByText('1920 × 1080 px')).toBeTruthy();
  expect(onLoad).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: '放大' }));
  expect(screen.getByText('1920 × 1080 px')).toBeTruthy();
  rerender(<UnifiedImageViewer src="/second.png" filePath="/repo/second.png" onClose={vi.fn()} />);
  expect(screen.queryByText('1920 × 1080 px')).toBeNull();
  fireEvent.load(screen.getByRole('img'));
  fireEvent.error(screen.getByRole('img'));
  expect(screen.queryByText('1920 × 1080 px')).toBeNull();
});

test('copies the original path instead of the signed URL and reports a failed copy', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const { rerender } = render(<UnifiedImageViewer src="/api/media/signed?ticket=secret" filePath="/repo/中文 image.png" onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '复制路径' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('/repo/中文 image.png'));
  expect((await screen.findByRole('status')).textContent).toBe('路径已复制。');
  writeText.mockRejectedValue(new Error('blocked'));
  Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn().mockReturnValue(false) });
  fireEvent.click(screen.getByRole('button', { name: '复制路径' }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('复制失败'));
  // Copy failure exposes the full path in the status banner so truncated header paths stay selectable.
  expect(screen.getByRole('status').textContent).toContain('/repo/中文 image.png');
  rerender(<UnifiedImageViewer src="/other.png" filePath="/other.png" onClose={vi.fn()} />);
  expect(screen.queryByRole('status')).toBeNull();
});

test('uses a public source URL but never presents a signed URL or embedded bytes as a file path', () => {
  const { rerender } = render(<UnifiedImageViewer src="https://example.test/image.png" onClose={vi.fn()} />);
  const pathElement = screen.getByText('example.test/image.png');
  expect(pathElement.getAttribute('title')).toBe('https://example.test/image.png');
  for (const src of ['data:image/png;base64,abc', 'blob:http://localhost/temporary', '/api/media/signed?ticket=secret']) {
    rerender(<UnifiedImageViewer src={src} onClose={vi.fn()} />);
    expect(screen.getByText('无文件路径')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '复制路径' })).toBeNull();
  }
});

test('displays project-relative and abbreviated external paths while keeping full title and copy value', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const { rerender } = render(
    <UnifiedImageViewer
      src="/api/media/signed?ticket=secret"
      filePath="/Users/azrael/workspaces/cloudcli/docs/screenshots/ui.png"
      projectPath="/Users/azrael/workspaces/cloudcli"
      onClose={vi.fn()}
    />,
  );
  const projectPathEl = screen.getByText('docs/screenshots/ui.png');
  expect(projectPathEl.getAttribute('title')).toBe('/Users/azrael/workspaces/cloudcli/docs/screenshots/ui.png');
  fireEvent.click(screen.getByRole('button', { name: '复制路径' }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith('/Users/azrael/workspaces/cloudcli/docs/screenshots/ui.png'),
  );

  rerender(
    <UnifiedImageViewer
      src="/api/media/signed?ticket=ext"
      filePath="/Users/azrael/.gemini/antigravity/brain/d0310275/shot.png"
      projectPath="/Users/azrael/workspaces/cloudcli"
      onClose={vi.fn()}
    />,
  );
  const externalPathEl = screen.getByText('~/.gemini/…/d0310275/shot.png');
  expect(externalPathEl.getAttribute('title')).toBe('/Users/azrael/.gemini/antigravity/brain/d0310275/shot.png');
  fireEvent.click(screen.getByRole('button', { name: '复制路径' }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith('/Users/azrael/.gemini/antigravity/brain/d0310275/shot.png'),
  );
});

test('hideFooterPath drops the path row but keeps decoded dimensions for header-path hosts', () => {
  const { rerender } = render(<ImageViewerSurface src="/repo/a.png" alt="a" filePath="/repo/a.png" hideFooterPath />);
  expect(screen.queryByText('/repo/a.png')).toBeNull();
  expect(screen.queryByRole('button', { name: '复制路径' })).toBeNull();
  const image = screen.getByRole('img');
  Object.defineProperties(image, { naturalWidth: { configurable: true, value: 32 }, naturalHeight: { configurable: true, value: 16 } });
  fireEvent.load(image);
  expect(screen.getByText('32 × 16 px')).toBeTruthy();
  // 无尺寸可显示时 footer 整体隐藏，不留空条。
  rerender(<ImageViewerSurface src="/repo/b.png" alt="b" filePath="/repo/b.png" hideFooterPath />);
  expect(screen.queryByText('32 × 16 px')).toBeNull();
  expect(screen.queryByText('无文件路径')).toBeNull();
});
