import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { UnifiedImageViewer } from '@/shared/ui/UnifiedImageViewer';
import { initI18n, switchLanguage } from '@/modules/i18n';
import type * as sharedUtils from '@/shared/utils';
import { saveOrShareBlob } from '@/shared/utils';

vi.mock('@/shared/utils', async (original) => ({
  ...await original<typeof sharedUtils>(),
  saveOrShareBlob: vi.fn().mockResolvedValue(undefined),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

test.each([
  ['blob:http://localhost/original', '截图.png', undefined, '截图.png'],
  ['data:image/png;base64,aGVsbG8=', '附件.png', undefined, '附件.png'],
  ['blob:http://localhost/workspace', '示意图', '/workspace/图纸.svg', '图纸.svg'],
  ['https://images.example.test/photo.jpg', '', undefined, 'photo.jpg'],
  ['https://images.example.test/photo.jpg?size=full', 'https://images.example.test/photo.jpg?size=full', undefined, 'photo.jpg'],
  ['https://images.example.test/100%.png', 'photo.png', undefined, 'photo.png'],
  ['blob:http://localhost/description', '示意图', undefined, '示意图.png'],
])('downloads original bytes from %s without closing the viewer', async (src, title, filePath, filename) => {
  const blob = new Blob(['original bytes'], { type: 'image/png' });
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, blob: async () => blob });
  vi.stubGlobal('fetch', fetchMock);
  const onClose = vi.fn();
  render(<UnifiedImageViewer src={src} title={title} alt="" filePath={filePath} onClose={onClose} />);

  fireEvent.click(screen.getByRole('button', { name: '放大' }));
  fireEvent.click(screen.getByRole('button', { name: '下载图片' }));

  await waitFor(() => expect(saveOrShareBlob).toHaveBeenCalledWith(blob, filename));
  expect(fetchMock).toHaveBeenCalledWith(src, { referrerPolicy: 'no-referrer' });
  expect(onClose).not.toHaveBeenCalled();
});

test.each([
  [() => Promise.resolve({ ok: false, status: 403 }), 'HTTP failure'],
  [() => Promise.reject(new TypeError('Failed to fetch')), 'network or CORS failure'],
])('shows a visible error and allows retry after %s (%s)', async (request) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const fetchMock = vi.fn().mockImplementationOnce(request)
    .mockResolvedValue({ ok: true, blob: async () => new Blob(['retry'], { type: 'image/png' }) });
  vi.stubGlobal('fetch', fetchMock);
  render(<UnifiedImageViewer src="blob:http://localhost/image" title="image.png" onClose={vi.fn()} />);

  fireEvent.click(screen.getByRole('button', { name: '下载图片' }));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '图片下载失败，请重试；外链图片可能不允许下载。');
  expect(saveOrShareBlob).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '下载图片' }));
  await waitFor(() => expect(saveOrShareBlob).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('alert')).toBeNull();
});

test('clears a previous download error when switching to a new image source', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')));
  const { rerender } = render(<UnifiedImageViewer src="blob:http://localhost/first" title="first.png" onClose={vi.fn()} />);

  fireEvent.click(screen.getByRole('button', { name: '下载图片' }));
  expect(await screen.findByRole('alert')).toBeTruthy();

  rerender(<UnifiedImageViewer src="blob:http://localhost/second" title="second.png" onClose={vi.fn()} />);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('starts transparent to match the theme and toggles solid backing between dark and light', () => {
  document.documentElement.classList.remove('dark');
  render(<UnifiedImageViewer src="blob:http://localhost/diagram" title="流程图.png" onClose={vi.fn()} />);
  const backdrop = screen.getByRole('region', { name: '流程图.png' }).firstElementChild as HTMLElement;

  // Without defaultBackdrop the image stays transparent against the theme canvas.
  expect(backdrop.style.backgroundColor).toBe('');

  fireEvent.click(screen.getByRole('button', { name: '切换图片背景颜色' }));
  expect(backdrop).toHaveProperty('style.backgroundColor', 'rgb(0, 0, 0)');

  fireEvent.click(screen.getByRole('button', { name: '切换图片背景颜色' }));
  expect(backdrop).toHaveProperty('style.backgroundColor', 'rgb(255, 255, 255)');
});

test('first backdrop toggle flips to white when dark mode is active', () => {
  document.documentElement.classList.add('dark');
  try {
    render(<UnifiedImageViewer src="blob:http://localhost/diagram" title="暗色图.png" onClose={vi.fn()} />);
    const backdrop = screen.getByRole('region', { name: '暗色图.png' }).firstElementChild as HTMLElement;
    expect(backdrop.style.backgroundColor).toBe('');

    fireEvent.click(screen.getByRole('button', { name: '切换图片背景颜色' }));
    expect(backdrop).toHaveProperty('style.backgroundColor', 'rgb(255, 255, 255)');
  } finally {
    document.documentElement.classList.remove('dark');
  }
});

test('seeds the backing from defaultBackdrop and keeps it togglable', () => {
  // Diagram entries pass a theme-matched initial backing; other callers stay dark.
  render(
    <UnifiedImageViewer src="blob:http://localhost/diagram" title="流程图.svg" defaultBackdrop="light" onClose={vi.fn()} />,
  );
  const backdrop = screen.getByRole('region', { name: '流程图.svg' }).firstElementChild as HTMLElement;
  expect(backdrop).toHaveProperty('style.backgroundColor', 'rgb(255, 255, 255)');

  fireEvent.click(screen.getByRole('button', { name: '切换图片背景颜色' }));
  expect(backdrop).toHaveProperty('style.backgroundColor', 'rgb(0, 0, 0)');
});

test('disables duplicate downloads while the save hand-off is pending', async () => {
  let finishSave!: () => void;
  vi.mocked(saveOrShareBlob).mockImplementationOnce(() => new Promise<void>((resolve) => { finishSave = resolve; }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, blob: async () => new Blob(['image']) }));
  render(<UnifiedImageViewer src="blob:http://localhost/image" title="image.png" onClose={vi.fn()} />);

  fireEvent.click(screen.getByRole('button', { name: '下载图片' }));
  await waitFor(() => expect(saveOrShareBlob).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('button', { name: '正在下载图片' })).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('button', { name: '正在下载图片' }));
  expect(saveOrShareBlob).toHaveBeenCalledTimes(1);
  finishSave();
  await waitFor(() => expect(screen.getByRole('button', { name: '下载图片' })).toHaveProperty('disabled', false));
});

test.each([
  ['data:image/svg+xml;utf8,<svg/>', '流程图.svg', undefined, false],
  ['data:image/png;base64,aGVsbG8=', '内联.png', undefined, false],
  ['blob:http://localhost/diagram', 'diagram.svg', '/repo/diagram.svg', false],
  ['/api/media/signed?ticket=abc', 'vector', '/repo/vector.SVG', false],
  ['https://example.test/archive.svgz', 'archive', undefined, false],
  ['https://example.test/photo.png', 'photo.png', undefined, true],
  ['blob:http://localhost/photo', 'photo.png', undefined, true],
])('controls open-in-new-tab safely for %s', (src, title, filePath, expected) => {
  render(<UnifiedImageViewer src={src} title={title} filePath={filePath} onClose={vi.fn()} />);
  const link = screen.queryByRole('link', { name: '在新标签页中打开' });
  expect(Boolean(link)).toBe(expected);
});

test('supports inline rendering without a modal dialog and closes on backdrop click in modal mode', () => {
  const onClose = vi.fn();
  const { rerender } = render(<UnifiedImageViewer src="https://example.test/a.png" title="a.png" inline onClose={onClose} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: '全屏' })).toBeNull();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(onClose).not.toHaveBeenCalled();

  rerender(<UnifiedImageViewer src="https://example.test/a.png" title="a.png" onClose={onClose} />);
  const dialog = screen.getByRole('dialog');
  expect(screen.getByRole('button', { name: '全屏' })).toBeTruthy();
  fireEvent.click(dialog);
  expect(onClose).toHaveBeenCalledTimes(1);
});

test('localizes the backdrop toggle aria-label and title when i18n is initialized in English, zh-CN, and zh-TW', async () => {
  document.documentElement.classList.remove('dark');
  await initI18n();
  await switchLanguage('en');
  const { rerender } = render(<UnifiedImageViewer src="blob:http://localhost/en" title="en.png" onClose={vi.fn()} />);
  let button = screen.getByRole('button', { name: 'Toggle image backdrop color' });
  expect(button.getAttribute('title')).toBe('Toggle image backdrop color');

  fireEvent.click(button);
  expect(button.getAttribute('title')).toBe('Switch to light backdrop');
  fireEvent.click(button);
  expect(button.getAttribute('title')).toBe('Switch to dark backdrop');

  await switchLanguage('zh-TW');
  rerender(<UnifiedImageViewer src="blob:http://localhost/tw" title="tw.png" onClose={vi.fn()} />);
  button = screen.getByRole('button', { name: '切換圖片背景顏色' });
  expect(button.getAttribute('title')).toBe('切換為黑色背景');

  await switchLanguage('zh-CN');
  rerender(<UnifiedImageViewer src="blob:http://localhost/cn" title="cn.png" onClose={vi.fn()} />);
  button = screen.getByRole('button', { name: '切换图片背景颜色' });
  expect(button.getAttribute('title')).toBe('切换为黑色背景');
});

test('closes on Escape only when no higher Escape layer sits inside or after the dialog', () => {
  const onClose = vi.fn();
  const behind = document.createElement('div');
  behind.setAttribute('aria-modal', 'true');
  document.body.appendChild(behind);

  try {
    render(<UnifiedImageViewer src="https://example.test/layer.png" title="layer.png" onClose={onClose} />);
    const dialog = screen.getByRole('dialog');

    const nestedMenu = document.createElement('div');
    nestedMenu.setAttribute('role', 'menu');
    dialog.appendChild(nestedMenu);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    nestedMenu.remove();

    const higherModal = document.createElement('div');
    higherModal.setAttribute('aria-modal', 'true');
    document.body.appendChild(higherModal);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    higherModal.remove();

    // Only an earlier modal remains behind this viewer, so Escape dismisses the viewer.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    behind.remove();
  }
});
