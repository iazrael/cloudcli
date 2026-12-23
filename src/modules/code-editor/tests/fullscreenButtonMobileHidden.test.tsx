import { render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type * as sharedApi from '@/shared/api';
import type * as sharedUtils from '@/shared/utils';
import type { SignedMediaRequest } from '@/shared/types';
import CodeEditorBinaryFile from '@/modules/code-editor/CodeEditorBinaryFile';
import CodeEditorHeader from '@/modules/code-editor/CodeEditorHeader';
import CodeEditorMediaPreview from '@/modules/code-editor/CodeEditorMediaPreview';

/**
 * Regression guard: below md the editor/preview modal is always full-bleed, so
 * the fullscreen toggle has no visible effect on phones. The button must carry
 * `hidden md:flex` — hidden under 768px, a real toggle on desktop — the same
 * treatment UnifiedImageViewer already applies. jsdom applies no CSS, so these
 * tests pin the classes rather than the computed display.
 */

const { requestSignedUrls, saveOrShareBlob } = vi.hoisted(() => ({ requestSignedUrls: vi.fn(), saveOrShareBlob: vi.fn() }));

vi.mock('@/shared/api', async (original) => ({ ...await original<typeof sharedApi>(), requestSignedUrls }));
vi.mock('@/shared/utils', async (original) => ({ ...await original<typeof sharedUtils>(), saveOrShareBlob }));

beforeEach(() => {
  localStorage.setItem('auth-token', crypto.randomUUID());
  requestSignedUrls.mockReset().mockImplementation(async (files: SignedMediaRequest[]) => ({
    ok: true,
    json: async () => ({ files: files.map(({ id }) => ({ id, url: '/api/media/signed?ticket=fs', expiresAt: Date.now() + 600_000 })) }),
  }));
});

const headerLabels = {
  showingChanges: 'Showing changes',
  readOnly: 'Read-only',
  copyPath: 'Copy path',
  pathCopied: 'Path copied',
  editMarkdown: 'Edit',
  previewMarkdown: 'Preview',
  previewHtml: 'Preview HTML',
  settings: 'Settings',
  download: 'Download',
  save: 'Save',
  saving: 'Saving',
  saved: 'Saved',
  fullscreen: 'Fullscreen',
  exitFullscreen: 'Exit fullscreen',
  close: 'Close',
  unsavedChanges: 'Unsaved changes',
};

const headerProps = {
  file: { name: 'a.json', path: '/repo/a.json', projectId: 'p1' },
  isFullscreen: false,
  isMarkdownFile: false,
  isHtmlPreviewFile: false,
  markdownPreview: false,
  saving: false,
  saveSuccess: false,
  hasUnsavedChanges: false,
  onToggleMarkdownPreview: () => {},
  onOpenHtmlPreview: () => {},
  onOpenSettings: () => {},
  onDownload: () => {},
  onSave: () => {},
  onToggleFullscreen: () => {},
  onClose: () => {},
  labels: headerLabels,
};

const mediaLabels = {
  loading: 'loading', error: 'error', openInNewTab: 'open', fullscreen: 'full', exitFullscreen: 'exit',
  close: 'close', copyPath: '复制路径', pathCopied: '路径已复制', download: '下载', downloadFailed: '下载失败', downloading: '正在下载…',
};

/** The responsive-hide classes must sit on the fullscreen toggle itself. */
const assertMobileHidden = (element: HTMLElement) => {
  expect(element.className).toContain('hidden');
  expect(element.className).toContain('md:flex');
};

it('the modal editor header hides the fullscreen toggle below md and keeps it on desktop', () => {
  const { rerender } = render(<CodeEditorHeader {...headerProps} isSidebar={false} />);
  assertMobileHidden(screen.getByTitle('Fullscreen'));
  // Guard against blanket hiding: sibling controls stay visible at every width.
  expect(screen.getByTitle('Close').className).not.toContain('hidden');

  // The sidebar never offered the toggle; that must not change.
  rerender(<CodeEditorHeader {...headerProps} isSidebar />);
  expect(screen.queryByTitle('Fullscreen')).toBeNull();
});

it('the modal media preview hides the fullscreen toggle below md', () => {
  render(
    <CodeEditorMediaPreview
      file={{ name: 'bgm.wav', path: '/repo/bgm.wav', projectId: 'p1' }}
      kind="video"
      projectId="p1"
      isSidebar={false}
      isFullscreen={false}
      onClose={() => {}}
      onToggleFullscreen={() => {}}
      labels={mediaLabels}
    />,
  );
  assertMobileHidden(screen.getByTitle('full'));
  expect(screen.getByTitle('close').className).not.toContain('hidden');
});

it('the modal binary placeholder hides the fullscreen toggle below md', () => {
  render(
    <CodeEditorBinaryFile
      file={{ name: 'blob.bin', path: '/repo/blob.bin', projectId: 'p1' }}
      isSidebar={false}
      isFullscreen={false}
      onClose={() => {}}
      onToggleFullscreen={() => {}}
      title="Binary File"
      message="cannot display"
      downloadLabel="Download"
      downloadFailedLabel="Download failed"
    />,
  );
  assertMobileHidden(screen.getByTitle('Fullscreen'));
  expect(screen.getByTitle('Close').className).not.toContain('hidden');
});
