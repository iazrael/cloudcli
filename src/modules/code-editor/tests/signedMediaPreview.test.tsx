import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { DownloadContext } from '@/modules/downloads';
import type * as sharedApi from '@/shared/api';
import type * as sharedUtils from '@/shared/utils';
import type { SignedMediaRequest } from '@/shared/types';
import CodeEditorMediaPreview from '@/modules/code-editor/CodeEditorMediaPreview';

const { requestSignedUrls, saveOrShareBlob } = vi.hoisted(() => ({ requestSignedUrls: vi.fn(), saveOrShareBlob: vi.fn() }));

vi.mock('@/shared/api', async (original) => ({ ...await original<typeof sharedApi>(), requestSignedUrls }));
vi.mock('@/shared/utils', async (original) => ({ ...await original<typeof sharedUtils>(), saveOrShareBlob }));
beforeEach(() => {
  localStorage.setItem('auth-token', crypto.randomUUID());
  requestSignedUrls.mockReset().mockImplementation(async (files: SignedMediaRequest[]) => ({ ok: true, json: async () => ({ files: files.map(({ id }) => ({ id, url: '/api/media/signed?ticket=editor', expiresAt: Date.now() + 600_000 })) }) }));
});
afterEach(() => { vi.clearAllMocks(); });

// labels 自视频流式改造起含必填的复制文案；音视频路径行与复制反馈用例共用。
const labels = { loading: 'loading', error: 'error', openInNewTab: 'open', fullscreen: 'full', exitFullscreen: 'exit', close: 'close', copyPath: '复制路径', pathCopied: '路径已复制', download: '下载', downloadFailed: '下载失败', downloading: '正在下载…' };

it('the image editor loads a signed URL instead of fetching image bytes as a Blob', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch');
  render(<CodeEditorMediaPreview file={{ name: 'shot.png', path: '/repo/shot.png', projectId: 'editor-p' }}
    kind="image" projectId="editor-p" isSidebar isFullscreen={false} onClose={() => {}} onToggleFullscreen={() => {}}
    labels={labels} />);
  expect((await screen.findByRole('img')).getAttribute('src')).toBe('/api/media/signed?ticket=editor');
  expect(requestSignedUrls).toHaveBeenCalledWith([expect.objectContaining({ kind: 'project', projectId: 'editor-p', path: '/repo/shot.png' })]);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('the audio preview loads a signed URL instead of fetching the file as a Blob', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch');
  const { container } = render(<CodeEditorMediaPreview file={{ name: 'bgm.wav', path: '/repo/bgm.wav', projectId: 'editor-p' }}
    kind="audio" projectId="editor-p" isSidebar isFullscreen={false} onClose={() => {}} onToggleFullscreen={() => {}}
    labels={labels} />);
  // 音频下方是完整路径行（含复制按钮），不再是单独的文件名。
  await screen.findByText('/repo/bgm.wav');
  // <audio> 无隐式 ARIA 角色，按元素查。
  expect(container.querySelector('audio')?.getAttribute('src')).toBe('/api/media/signed?ticket=editor');
  expect(requestSignedUrls).toHaveBeenCalledWith([expect.objectContaining({ kind: 'project', projectId: 'editor-p', path: '/repo/bgm.wav' })]);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('the video preview loads a signed URL instead of fetching the file as a Blob and copies its path', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const fetchMock = vi.spyOn(globalThis, 'fetch');
  const { container } = render(<CodeEditorMediaPreview file={{ name: 'film.mp4', path: '/repo/film.mp4', projectId: 'editor-p' }}
    kind="video" projectId="editor-p" isSidebar isFullscreen={false} onClose={() => {}} onToggleFullscreen={() => {}}
    labels={labels} />);
  await screen.findByText('/repo/film.mp4');
  // <video> 无隐式 ARIA 角色，按元素查；播放器直接挂签名 URL，不再整文件 fetch。
  expect(container.querySelector('video')?.getAttribute('src')).toBe('/api/media/signed?ticket=editor');
  expect(requestSignedUrls).toHaveBeenCalledWith([expect.objectContaining({ kind: 'project', projectId: 'editor-p', path: '/repo/film.mp4' })]);
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '复制路径' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('/repo/film.mp4'));
  expect(screen.getByRole('button', { name: '路径已复制' })).toBeTruthy();
});

it('renews an expired ticket before opening an image in a new tab', async () => {
  const replace = vi.fn();
  const popup = { opener: {}, document: { title: '' }, location: { replace }, close: vi.fn() };
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  render(<CodeEditorMediaPreview file={{ name: 'other.png', path: '/repo/other.png', projectId: 'editor-p' }}
    kind="image" projectId="editor-p" isSidebar isFullscreen={false} onClose={() => {}} onToggleFullscreen={() => {}}
    labels={labels} />);
  await screen.findByRole('img');
  const realNow = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(realNow + 700_000);
  requestSignedUrls.mockImplementation(async (files: SignedMediaRequest[]) => ({ ok: true, json: async () => ({ files: files.map(({ id }) => ({ id, url: '/api/media/signed?ticket=renewed', expiresAt: Date.now() + 600_000 })) }) }));
  fireEvent.click(screen.getByRole('link', { name: 'open' }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/api/media/signed?ticket=renewed'));
  expect(popup.opener).toBeNull();
});

it('shows dimensions and copies the file path in the editor preview', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  render(<CodeEditorMediaPreview file={{ name: 'metadata.png', path: '/repo/metadata.png' }}
    kind="image" projectId="editor-p" isSidebar={false} isFullscreen onClose={() => {}} onToggleFullscreen={() => {}}
    labels={labels} />);
  const image = await screen.findByRole('img');
  Object.defineProperties(image, { naturalWidth: { value: 640 }, naturalHeight: { value: 480 } });
  fireEvent.load(image);
  expect(screen.getByText('640 × 480 px')).toBeTruthy();
  expect(screen.getByText('/repo/metadata.png')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '复制路径' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('/repo/metadata.png'));
});

it('downloads the video through saveOrShareBlob with its file name', async () => {
  // mockResolvedValueOnce 用完即失效，不泄漏给其他用例的 fetch 断言。
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({ ok: true, blob: async () => new Blob(['film'], { type: 'video/mp4' }) } as Response);
  render(<CodeEditorMediaPreview file={{ name: 'film.mp4', path: '/repo/film.mp4', projectId: 'editor-p' }}
    kind="video" projectId="editor-p" isSidebar isFullscreen={false} onClose={() => {}} onToggleFullscreen={() => {}}
    labels={labels} />);
  await screen.findByText('/repo/film.mp4');
  // 下载先续签票据再 fetch 整文件，字节交给 saveOrShareBlob（触屏分享面板 / 桌面下载链接）。
  fireEvent.click(screen.getByRole('button', { name: '下载' }));
  await waitFor(() => expect(saveOrShareBlob).toHaveBeenCalledWith(expect.any(Blob), 'film.mp4'));
  expect(fetchMock).toHaveBeenCalledWith('/api/media/signed?ticket=editor', expect.objectContaining({ referrerPolicy: 'no-referrer' }));
});

it('shows the failure notice when the audio download request fails', async () => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network down'));
  render(<CodeEditorMediaPreview file={{ name: 'bgm.wav', path: '/repo/bgm.wav', projectId: 'editor-p' }}
    kind="audio" projectId="editor-p" isSidebar isFullscreen={false} onClose={() => {}} onToggleFullscreen={() => {}}
    labels={labels} />);
  await screen.findByText('/repo/bgm.wav');
  fireEvent.click(screen.getByRole('button', { name: '下载' }));
  expect((await screen.findByRole('alert')).textContent).toContain('下载失败');
});

it('marks the download as in progress while the video bytes are fetching', async () => {
  // fetch 永不 resolve，停在下载中状态：按钮换成"正在下载…"并禁用。
  vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(new Promise(() => {}));
  render(<CodeEditorMediaPreview file={{ name: 'film.mp4', path: '/repo/film.mp4', projectId: 'editor-p' }}
    kind="video" projectId="editor-p" isSidebar isFullscreen={false} onClose={() => {}} onToggleFullscreen={() => {}}
    labels={labels} />);
  await screen.findByText('/repo/film.mp4');
  fireEvent.click(screen.getByRole('button', { name: '下载' }));
  const busy = await screen.findByRole('button', { name: '正在下载…' });
  expect((busy as HTMLButtonElement).disabled).toBe(true);
});

it('hands the project source to the workspace host without fetching a Blob', async () => {
  const start = vi.fn();
  const fetchMock = vi.spyOn(globalThis, 'fetch');
  render(<DownloadContext.Provider value={start}>
    <CodeEditorMediaPreview file={{ name: 'film.mp4', path: '/repo/film.mp4', projectId: 'editor-p' }}
      kind="video" projectId="editor-p" isSidebar isFullscreen={false} onClose={() => {}} onToggleFullscreen={() => {}}
      labels={labels} />
  </DownloadContext.Provider>);
  fireEvent.click(await screen.findByRole('button', { name: '下载' }));
  expect(start).toHaveBeenCalledWith({ kind: 'project', projectId: 'editor-p', path: '/repo/film.mp4' }, 'film.mp4');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('closes non-sidebar media modals on backdrop click and top-layer Escape', async () => {
  const onClose = vi.fn();
  render(<CodeEditorMediaPreview file={{ name: 'film.mp4', path: '/repo/film.mp4', projectId: 'editor-p' }}
    kind="video" projectId="editor-p" isSidebar={false} isFullscreen={false} onClose={onClose} onToggleFullscreen={() => {}}
    labels={labels} />);

  const dialog = await screen.findByRole('dialog', { name: 'film.mp4' });
  expect(dialog.getAttribute('aria-modal')).toBe('true');

  const higherModal = document.createElement('div');
  higherModal.setAttribute('aria-modal', 'true');
  document.body.appendChild(higherModal);
  try {
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    higherModal.remove();
  }

  fireEvent.click(dialog);
  expect(onClose).toHaveBeenCalledTimes(1);

  fireEvent.keyDown(window, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledTimes(2);
});

it('displays relative project paths and abbreviated external paths in media headers while copying the full path', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const { rerender } = render(
    <CodeEditorMediaPreview
      file={{ name: 'film.mp4', path: '/Users/azrael/workspaces/cloudcli/assets/demo/film.mp4', projectId: 'editor-p' }}
      kind="video"
      projectId="editor-p"
      projectPath="/Users/azrael/workspaces/cloudcli"
      isSidebar
      isFullscreen={false}
      onClose={() => {}}
      onToggleFullscreen={() => {}}
      labels={labels}
    />,
  );
  const relativeEl = await screen.findByText('assets/demo/film.mp4');
  expect(relativeEl.getAttribute('title')).toBe('/Users/azrael/workspaces/cloudcli/assets/demo/film.mp4');
  fireEvent.click(screen.getByRole('button', { name: '复制路径' }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith('/Users/azrael/workspaces/cloudcli/assets/demo/film.mp4'),
  );

  rerender(
    <CodeEditorMediaPreview
      file={{
        name: 'clip.mp4',
        path: '/Users/azrael/.gemini/antigravity/brain/d0310275/clip.mp4',
        projectId: 'editor-p',
        isReadOnlyExternal: true,
      }}
      kind="video"
      projectId="editor-p"
      projectPath="/Users/azrael/workspaces/cloudcli"
      isSidebar
      isFullscreen={false}
      onClose={() => {}}
      onToggleFullscreen={() => {}}
      labels={labels}
    />,
  );
  const externalEl = await screen.findByText('~/.gemini/…/d0310275/clip.mp4');
  expect(externalEl.getAttribute('title')).toBe('/Users/azrael/.gemini/antigravity/brain/d0310275/clip.mp4');
  fireEvent.click(screen.getByRole('button', { name: '复制路径' }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith('/Users/azrael/.gemini/antigravity/brain/d0310275/clip.mp4'),
  );
});
