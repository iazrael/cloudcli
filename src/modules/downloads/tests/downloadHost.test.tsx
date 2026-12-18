import { useContext } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { DownloadHost, DownloadButton, DownloadPluginSettings } from '@/modules/downloads';
import { DownloadContext } from '@/shared/context/DownloadContext';
import { initI18n, switchLanguage } from '@/modules/i18n';

await initI18n();
await switchLanguage('en');

function Preview() {
  const start = useContext(DownloadContext)!;
  return <button onClick={() => start({ kind: 'project', path: 'film.mp4', projectId: 'original' }, 'film.mp4')}>video</button>;
}

function app(preview = true) {
  return <DownloadHost><DownloadPluginSettings /><DownloadButton />{preview && <Preview />}</DownloadHost>;
}

const link = () => Response.json({ url: '/api/media/download?ticket=fixture', expiresAt: Date.now() + 120000 });

beforeEach(() => {
  localStorage.removeItem('cloudcli.downloadManager');
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('retains the original project task when the preview unmounts without reading any file bytes', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(link());
  const { rerender } = render(app());
  fireEvent.click(screen.getByText('video'));
  rerender(app(false));
  const a = await screen.findByRole('link');
  expect(a.getAttribute('href')).toBe('/api/media/download?ticket=fixture');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(screen.getByRole('button', { name: 'Downloads' }));
  expect(screen.getByText('film.mp4')).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).file.projectId).toBe('original');
});

it('lets the user retry a failed signature in place', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(link());
  render(app());
  fireEvent.click(screen.getByText('video'));
  fireEvent.click(await screen.findByText('Retry'));
  await screen.findByRole('link');
  expect(screen.getAllByText('film.mp4')).toHaveLength(1);
});

it('never falls back to a whole Blob if plugin storage is missing', async () => {
  vi.stubGlobal('navigator', { share: vi.fn() });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(link());
  render(app());
  fireEvent.click(screen.getByText('Install'));
  fireEvent.click(screen.getByText('video'));
  fireEvent.click(await screen.findByText('Prepare to share'));
  expect(screen.getByText(/sharing unavailable/)).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('link')).toBeTruthy();
});

it('preserves a prepared file when sharing is cancelled and removes it after sharing', async () => {
  const share = vi.fn().mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError')).mockResolvedValueOnce(undefined);
  vi.stubGlobal('navigator', { share, canShare: () => true });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(link()).mockResolvedValueOnce(link())
    .mockResolvedValueOnce(new Response('media', { headers: { 'content-type': 'video/mp4' } }));
  render(app());
  fireEvent.click(screen.getByText('video'));
  fireEvent.click(await screen.findByText('Prepare to share'));
  const button = await screen.findByText('Share');
  expect(share).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
  fireEvent.click(within(screen.getByRole('dialog')).getByText('Share'));
  await waitFor(() => expect(screen.queryByText('film.mp4')).toBeNull());
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it('serializes managed writes, keeps the head alive across sheet closure and cancels the queued item', async () => {
  let finish!: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      finish = () => {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.close();
      };
    },
  });
  const write = vi.fn();
  const root = {
    keys: () => [],
    removeEntry: vi.fn(),
    getFileHandle: vi.fn(async () => ({
      createWritable: async () => new WritableStream({ write }),
      getFile: async () => new File([new Uint8Array([1, 2, 3])], 'tmp'),
    })),
  };
  vi.stubGlobal('Worker', class {});
  vi.stubGlobal('navigator', {
    share: vi.fn(), canShare: () => true,
    storage: { getDirectory: async () => root },
    locks: { request: (_name: string, run: () => Promise<void>) => run() },
  });
  const bytes = new Response(body, { headers: { 'content-type': 'video/mp4', 'content-length': '3' } });
  const blob = vi.spyOn(bytes, 'blob');
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(link()).mockResolvedValueOnce(link())
    .mockResolvedValueOnce(bytes).mockResolvedValueOnce(link());
  render(app());
  fireEvent.click(screen.getByText('Install'));
  fireEvent.click(screen.getByText('video'));
  fireEvent.click(await screen.findByText('Prepare to share'));
  await waitFor(() => expect(root.getFileHandle).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(screen.getByText('video'));
  fireEvent.click(await screen.findByText('Prepare to share'));
  const queued = await screen.findByText('Queued');
  fireEvent.click(within(queued.closest('article')!).getByText('Cancel'));
  finish();
  await screen.findByText('Share');
  expect(write).toHaveBeenCalledTimes(1);
  expect(blob).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(4);
  fireEvent.click(screen.getByText('Remove'));
  await waitFor(() => expect(root.removeEntry).toHaveBeenCalledTimes(1));
});
