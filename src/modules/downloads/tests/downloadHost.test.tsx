import { useContext } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { DownloadHost, DownloadButton } from '@/modules/downloads';
import { DownloadContext } from '@/modules/downloads/context/DownloadContext';
import { initI18n, switchLanguage } from '@/modules/i18n';
import { resetUserPreferences } from '@/shared/userSettings';

await initI18n();
await switchLanguage('en');
// Cancel the debounced PATCH /api/user/preferences queued by languageChanged so it cannot steal fetch mocks in tests.
resetUserPreferences();

function Preview({ name = 'film.mp4', secondName }: { name?: string; secondName?: string }) {
  const start = useContext(DownloadContext)!;
  return (
    <>
      <button type="button" onClick={() => start({ kind: 'project', path: name, projectId: 'original' }, name)}>
        download-{name}
      </button>
      {secondName && (
        <button type="button" onClick={() => start({ kind: 'project', path: secondName, projectId: 'original' }, secondName)}>
          download-{secondName}
        </button>
      )}
    </>
  );
}

function app(preview = true, name = 'film.mp4', secondName?: string) {
  return (
    <DownloadHost>
      <DownloadButton />
      {preview && <Preview name={name} secondName={secondName} />}
    </DownloadHost>
  );
}

const linkResponse = () => Response.json({ url: '/api/media/download?ticket=fixture', expiresAt: Date.now() + 120000 });

function stubDesktopEnvironment() {
  vi.stubGlobal('navigator', {
    maxTouchPoints: 0,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
  });
  vi.spyOn(window, 'matchMedia').mockReturnValue({
    matches: false,
    media: '',
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  });
}

function stubMobileEnvironment(extra: Record<string, unknown> = {}) {
  vi.stubGlobal('navigator', {
    maxTouchPoints: 5,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
    share: vi.fn().mockResolvedValue(undefined),
    canShare: () => true,
    ...extra,
  });
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    matches: query === '(pointer: coarse)',
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

beforeEach(() => {
  stubDesktopEnvironment();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('uses native browser download directly on desktop without opening the in-app manager', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(linkResponse());
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

  render(app());
  fireEvent.click(screen.getByText('download-film.mp4'));

  await waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Downloads' })).toBeNull();
});

it('offers a Start download retry on the toast when the direct link request fails', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new Error('NetworkError'))
    .mockResolvedValueOnce(linkResponse());
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

  render(app());
  fireEvent.click(screen.getByText('download-film.mp4'));

  // The failure toast carries a fresh-gesture retry instead of a dead end.
  fireEvent.click(await screen.findByRole('button', { name: 'Start download' }));

  await waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1));
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('queues immediately on mobile, survives preview unmount, shows completion toast, and retains completed task after saving', async () => {
  const share = vi.fn()
    .mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'))
    .mockResolvedValueOnce(undefined);
  stubMobileEnvironment({ share, canShare: () => true });

  const fetchMock = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(linkResponse())
    .mockResolvedValueOnce(new Response('media-bytes', {
      headers: { 'content-type': 'video/mp4', 'content-length': '11' },
    }));

  const { rerender } = render(app());
  fireEvent.click(screen.getByText('download-film.mp4'));

  // Preview unmounts while transfer is in flight; no modal blocks the screen.
  rerender(app(false));
  expect(screen.queryByRole('dialog')).toBeNull();

  // Completion toast appears with Save button.
  const toastSave = await screen.findByRole('button', { name: 'Save' });
  expect(share).not.toHaveBeenCalled();

  // First save cancelled -> task stays unsaved ("Ready to save" + "Save") in the drawer.
  fireEvent.click(toastSave);
  await waitFor(() => expect(share).toHaveBeenCalledTimes(1));

  fireEvent.click(screen.getByRole('button', { name: 'Downloads' }));
  const drawer = screen.getByRole('dialog');
  expect(within(drawer).getByText('film.mp4')).toBeTruthy();
  expect(within(drawer).getByText(/Ready to save/)).toBeTruthy();

  // Second save succeeds -> task is marked Saved with "Save again" and still retained until cleared.
  fireEvent.click(within(drawer).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(share).toHaveBeenCalledTimes(2));
  expect(await within(drawer).findByText(/Saved/)).toBeTruthy();
  expect(within(drawer).getByRole('button', { name: 'Save again' })).toBeTruthy();
  expect(within(drawer).getByText('1 saved')).toBeTruthy();

  // Clear completed removes it.
  fireEvent.click(within(drawer).getByRole('button', { name: 'Clear completed' }));
  expect(within(drawer).queryByText('film.mp4')).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).file.projectId).toBe('original');
});

it('queues and completes downloads on plain-HTTP contexts without crypto.randomUUID', async () => {
  // Non-secure contexts (plain-HTTP LAN access on iOS Safari) expose no crypto.randomUUID.
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const share = vi.fn().mockResolvedValue(undefined);
  stubMobileEnvironment({ share, canShare: () => true });
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(linkResponse())
    .mockResolvedValueOnce(new Response('media-bytes', {
      headers: { 'content-type': 'video/mp4', 'content-length': '11' },
    }));

  render(app());
  fireEvent.click(screen.getByText('download-film.mp4'));
  // The click is acknowledged with the queued toast instead of crashing.
  expect(screen.getByRole('status')).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
  await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
});

it('falls back to blob download when file sharing is unsupported for the file type', async () => {
  stubMobileEnvironment({ share: vi.fn(), canShare: () => false });
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(linkResponse())
    .mockResolvedValueOnce(new Response('zip-data', {
      headers: { 'content-type': 'application/zip', 'content-length': '8' },
    }));
  const createObjectURL = vi.fn().mockReturnValue('blob:fixture');
  const revokeObjectURL = vi.fn();
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = revokeObjectURL;
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

  try {
    render(app(true, 'bundle.zip'));
    fireEvent.click(screen.getByText('download-bundle.zip'));

    const saveButton = await screen.findByRole('button', { name: 'Save' });
    fireEvent.click(saveButton);

    await waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
  } finally {
    URL.createObjectURL = prevCreate;
    URL.revokeObjectURL = prevRevoke;
  }
});

it('serializes OPFS writes, keeps active download alive across drawer close, cancels queued task, and cleans up OPFS on remove', async () => {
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
  stubMobileEnvironment({
    storage: { getDirectory: async () => root },
    locks: { request: (_name: string, run: () => Promise<void>) => run() },
  });

  const bytes = new Response(body, { headers: { 'content-type': 'video/mp4', 'content-length': '3' } });
  const blobSpy = vi.spyOn(bytes, 'blob');
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(linkResponse())
    .mockResolvedValueOnce(bytes);

  render(app(true, 'film.mp4', 'clip2.mp4'));
  fireEvent.click(screen.getByText('download-film.mp4'));
  await waitFor(() => expect(root.getFileHandle).toHaveBeenCalledTimes(1));

  // Enqueue a second distinct task while the first is still streaming.
  fireEvent.click(screen.getByText('download-clip2.mp4'));
  fireEvent.click(screen.getByRole('button', { name: 'Downloads' }));
  const drawer = screen.getByRole('dialog');

  const queuedStatus = await within(drawer).findByText('Queued');
  const queuedRow = queuedStatus.closest('div.relative')!;
  fireEvent.click(within(queuedRow as HTMLElement).getByRole('button', { name: 'Cancel' }));

  // Close drawer while first task finishes.
  fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
  finish();

  await screen.findByRole('button', { name: 'Save' });
  expect(write).toHaveBeenCalledTimes(1);
  expect(blobSpy).not.toHaveBeenCalled();

  // Open drawer and clear completed -> triggers OPFS cleanup.
  fireEvent.click(screen.getByRole('button', { name: 'Downloads' }));
  fireEvent.click(screen.getByRole('button', { name: 'Clear completed' }));
  await waitFor(() => expect(root.removeEntry).toHaveBeenCalledTimes(1));
});

it('refuses in-memory fallback for large files when OPFS is unavailable and offers browser direct download', async () => {
  stubMobileEnvironment();
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(linkResponse())
    .mockResolvedValueOnce(new Response('ignored', {
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(250 * 1024 * 1024),
      },
    }));
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

  render(app());
  fireEvent.click(screen.getByText('download-film.mp4'));

  const viewBtn = await screen.findByRole('button', { name: 'View' });
  fireEvent.click(viewBtn);

  const drawer = screen.getByRole('dialog');
  expect(await within(drawer).findByText(/File too large/)).toBeTruthy();

  fireEvent.click(within(drawer).getByRole('button', { name: 'Download via browser' }));
  await waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1));
});

it('hints at double storage use on rows still downloading a large file', async () => {
  // The stream stays open after the first chunk so the row keeps its
  // downloading state with a 250 MB total while the hint is asserted.
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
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
  stubMobileEnvironment({
    storage: { getDirectory: async () => root },
    locks: { request: (_name: string, run: () => Promise<void>) => run() },
  });
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(linkResponse())
    .mockResolvedValueOnce(new Response(body, { headers: { 'content-type': 'video/mp4', 'content-length': String(250 * 1024 * 1024) } }));

  render(app());
  fireEvent.click(screen.getByText('download-film.mp4'));
  fireEvent.click(screen.getByRole('button', { name: 'Downloads' }));

  const drawer = screen.getByRole('dialog');
  expect(await within(drawer).findByText('Large files may temporarily use double storage.')).toBeTruthy();
  expect(within(drawer).getByRole('button', { name: 'Download via browser' })).toBeTruthy();
});

it('allows retrying a failed download in place without creating duplicates', async () => {
  stubMobileEnvironment();
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(linkResponse())
    .mockResolvedValueOnce(new Response('ok', { headers: { 'content-type': 'video/mp4', 'content-length': '2' } }));

  render(app());
  fireEvent.click(screen.getByText('download-film.mp4'));

  fireEvent.click(await screen.findByRole('button', { name: 'View' }));
  const drawer = screen.getByRole('dialog');
  fireEvent.click(await within(drawer).findByRole('button', { name: 'Retry' }));

  await within(drawer).findByRole('button', { name: 'Save' });
  expect(within(drawer).getAllByText('film.mp4')).toHaveLength(1);
});

it('deduplicates repeated clicks on the same file and renders toast and drawer above fullscreen media overlays', async () => {
  let finish!: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      finish = () => {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
        controller.close();
      };
    },
  });
  stubMobileEnvironment();
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(linkResponse())
    .mockResolvedValueOnce(new Response(body, { headers: { 'content-type': 'image/png', 'content-length': '4' } }));

  render(app(true, 'photo.png'));

  // Clicking the same file repeatedly while active must not create duplicate tasks.
  fireEvent.click(screen.getByText('download-photo.png'));
  fireEvent.click(screen.getByText('download-photo.png'));
  fireEvent.click(screen.getByText('download-photo.png'));

  const toast = screen.getByRole('status');
  expect(toast.className).toContain('z-[10020]');
  expect(within(toast).getByText('Already in downloads')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Downloads' }));
  const drawer = screen.getByRole('dialog');
  expect(drawer.className).toContain('z-[10010]');
  expect(within(drawer).getAllByText('photo.png')).toHaveLength(1);

  // Finish transfer, close drawer, and click download again -> surfaces ready toast instead of re-queueing.
  fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
  finish();
  await screen.findByText('Download complete');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));

  fireEvent.click(screen.getByText('download-photo.png'));
  expect(await screen.findByText('Download complete')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
});

it('shows thumbnail for completed images and opens local viewer for images and videos', async () => {
  const share = vi.fn().mockResolvedValue(undefined);
  stubMobileEnvironment({ share, canShare: () => true });
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(linkResponse())
    .mockResolvedValueOnce(new Response('img-bytes', { headers: { 'content-type': 'image/jpeg', 'content-length': '9' } }))
    .mockResolvedValueOnce(linkResponse())
    .mockResolvedValueOnce(new Response('vid-bytes', { headers: { 'content-type': 'video/mp4', 'content-length': '9' } }));

  const createObjectURL = vi.fn()
    .mockReturnValueOnce('blob:thumb-1')
    .mockReturnValueOnce('blob:img-preview')
    .mockReturnValueOnce('blob:thumb-2')
    .mockReturnValueOnce('blob:vid-preview')
    .mockReturnValue('blob:extra');
  const revokeObjectURL = vi.fn();
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = revokeObjectURL;

  try {
    render(app(true, 'cover.jpg', 'clip.mp4'));
    fireEvent.click(screen.getByText('download-cover.jpg'));
    await screen.findByText('Download complete');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    fireEvent.click(screen.getByText('download-clip.mp4'));
    await screen.findByText('Download complete');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    // Open drawer: image row renders thumbnail.
    fireEvent.click(screen.getByRole('button', { name: 'Downloads' }));
    const drawer = screen.getByRole('dialog', { name: 'Downloads' });
    const thumb = drawer.querySelector('img');
    expect(thumb?.getAttribute('src')).toBe('blob:thumb-1');

    // Click image row -> opens UnifiedImageViewer and hides drawer temporarily.
    fireEvent.click(within(drawer).getByText('cover.jpg'));
    expect(screen.queryByRole('dialog', { name: 'Downloads' })).toBeNull();
    const imgViewer = await screen.findByRole('dialog');
    expect(within(imgViewer).getByText('cover.jpg')).toBeTruthy();

    // Close image viewer -> drawer restores and preview URL is revoked.
    fireEvent.click(within(imgViewer).getByRole('button', { name: '关闭图片预览' }));
    const restoredDrawer = await screen.findByRole('dialog', { name: 'Downloads' });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:img-preview');

    // Click video row -> opens local video preview with Save button.
    fireEvent.click(within(restoredDrawer).getByText('clip.mp4'));
    const videoDialog = await screen.findByRole('dialog', { name: 'clip.mp4' });
    expect(videoDialog.querySelector('video')?.getAttribute('src')).toBe('blob:vid-preview');

    fireEvent.click(within(videoDialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));

    fireEvent.click(within(videoDialog).getByRole('button', { name: 'Close' }));
    await screen.findByRole('dialog', { name: 'Downloads' });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:vid-preview');
  } finally {
    URL.createObjectURL = prevCreate;
    URL.revokeObjectURL = prevRevoke;
  }
});

it('renders overflow menu in a fixed body portal opening upward when near the bottom edge', async () => {
  stubMobileEnvironment();
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(linkResponse())
    .mockResolvedValueOnce(new Response('img', { headers: { 'content-type': 'image/jpeg', 'content-length': '3' } }));

  render(app(true, 'recheck07.jpg'));
  fireEvent.click(screen.getByText('download-recheck07.jpg'));
  await screen.findByText('Download complete');

  fireEvent.click(screen.getByRole('button', { name: 'Downloads' }));
  const drawer = screen.getByRole('dialog', { name: 'Downloads' });
  const moreBtn = within(drawer).getByRole('button', { name: 'More actions' });
  vi.spyOn(moreBtn, 'getBoundingClientRect').mockReturnValue({
    top: window.innerHeight - 50,
    bottom: window.innerHeight - 20,
    left: window.innerWidth - 44,
    right: window.innerWidth - 16,
    width: 28,
    height: 30,
    x: window.innerWidth - 44,
    y: window.innerHeight - 50,
    toJSON: () => {},
  });

  fireEvent.click(moreBtn);
  const menu = screen.getByRole('menu');
  expect(menu.className).toContain('fixed');
  expect(menu.className).toContain('z-[10015]');
  expect(menu.style.bottom).toBe('56px');
  expect(menu.style.top).toBe('');

  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Remove' }));
  expect(within(drawer).queryByText('recheck07.jpg')).toBeNull();
});
