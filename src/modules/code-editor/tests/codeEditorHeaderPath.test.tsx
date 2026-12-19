import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import CodeEditorHeader from '@/modules/code-editor/CodeEditorHeader';

afterEach(() => vi.restoreAllMocks());

const labels = {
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

const baseProps = {
  isSidebar: true,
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
  labels,
};

it('renders relative project paths and abbreviated external paths while copying the full path', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

  const { rerender } = render(
    <CodeEditorHeader
      {...baseProps}
      file={{
        name: 'CodeEditorHeader.tsx',
        path: '/Users/azrael/workspaces/cloudcli/src/modules/code-editor/CodeEditorHeader.tsx',
        projectId: 'p1',
      }}
      projectPath="/Users/azrael/workspaces/cloudcli"
    />,
  );

  const projectPathEl = screen.getByText('src/modules/code-editor/CodeEditorHeader.tsx');
  expect(projectPathEl.getAttribute('title')).toBe(
    '/Users/azrael/workspaces/cloudcli/src/modules/code-editor/CodeEditorHeader.tsx',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      '/Users/azrael/workspaces/cloudcli/src/modules/code-editor/CodeEditorHeader.tsx',
    ),
  );

  rerender(
    <CodeEditorHeader
      {...baseProps}
      file={{
        name: 'plan.md',
        path: '/Users/azrael/.gemini/antigravity/brain/d0310275/plan.md',
        projectId: 'p1',
        isReadOnlyExternal: true,
      }}
      projectPath="/Users/azrael/workspaces/cloudcli"
    />,
  );

  const externalPathEl = screen.getByText('~/.gemini/…/d0310275/plan.md');
  expect(externalPathEl.getAttribute('title')).toBe(
    '/Users/azrael/.gemini/antigravity/brain/d0310275/plan.md',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      '/Users/azrael/.gemini/antigravity/brain/d0310275/plan.md',
    ),
  );
});
