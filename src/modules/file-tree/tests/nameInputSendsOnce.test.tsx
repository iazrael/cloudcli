import assert from 'node:assert/strict';

import type { FocusEvent } from 'react';

import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import FileTreeNode from '@/modules/file-tree/FileTreeNode';
import type { FileTreeNode as FileTreeNodeType, Project } from '@/shared/types';

const createFile = vi.fn();
const renameFile = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    createFile: (...args: unknown[]) => createFile(...args),
    renameFile: (...args: unknown[]) => renameFile(...args),
    readFileBlob: vi.fn(),
  },
}));

const { useFileTreeOperations } = await import('@/modules/file-tree/hooks/useFileTreeOperations');

const project: Project = { projectId: 'p1', displayName: 'proj', fullPath: '/proj', path: '/proj' };

const blurEvent = (disabled = false) => ({ currentTarget: { disabled } } as FocusEvent<HTMLInputElement>);
const refusedResponse = (error: string) => ({ ok: false, json: async () => ({ error }) }) as Response;
const okResponse = () => ({ ok: true, json: async () => ({}) }) as Response;

beforeEach(() => {
  vi.useFakeTimers();
  createFile.mockReset();
  renameFile.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

test('a refused create name is not re-sent on blur until changed', async () => {
  createFile.mockResolvedValueOnce(refusedResponse('File already exists'));
  createFile.mockResolvedValueOnce(okResponse());
  const { result } = renderHook(() =>
    useFileTreeOperations({ selectedProject: project, onRefresh: vi.fn(), showToast: vi.fn() }),
  );

  act(() => {
    result.current.handleStartCreate('', 'file');
    result.current.setNewItemName('README.md');
  });
  await act(async () => {
    await result.current.handleConfirmCreate();
  });
  act(() => {
    result.current.handleCreateInputBlur(blurEvent(true));
    result.current.handleCreateInputBlur(blurEvent(false));
    vi.advanceTimersByTime(200);
  });
  assert.equal(createFile.mock.calls.length, 1);

  act(() => {
    result.current.setNewItemName('CHANGELOG.md');
  });
  await act(async () => {
    result.current.handleCreateInputBlur(blurEvent(false));
    await vi.advanceTimersByTimeAsync(200);
  });
  assert.equal(createFile.mock.calls.length, 2);
  assert.equal(createFile.mock.calls[1][1].name, 'CHANGELOG.md');
});

test('switching from rename to create after blur commits only the rename and ignores disabled blur', async () => {
  renameFile.mockResolvedValueOnce(okResponse());
  const { result } = renderHook(() =>
    useFileTreeOperations({ selectedProject: project, onRefresh: vi.fn(), showToast: vi.fn() }),
  );

  act(() => {
    result.current.handleStartRename({ name: 'README.md', type: 'file', path: '/proj/README.md' });
  });
  act(() => {
    result.current.setRenameValue('GUIDE.md');
  });
  act(() => {
    result.current.handleRenameInputBlur(blurEvent(false));
    result.current.handleStartCreate('', 'file');
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100);
    result.current.handleCreateInputBlur(blurEvent(true));
    await vi.advanceTimersByTimeAsync(200);
  });

  assert.equal(renameFile.mock.calls.length, 1);
  assert.equal(renameFile.mock.calls[0][1].newName, 'GUIDE.md');
  assert.equal(createFile.mock.calls.length, 0);
});

test('switching directly from rename A to rename B cancels A blur timer without submitting A or cancelling B', async () => {
  const fileA: FileTreeNodeType = { name: 'a.ts', type: 'file', path: '/proj/a.ts' };
  const fileB: FileTreeNodeType = { name: 'b.ts', type: 'file', path: '/proj/b.ts' };
  const { result } = renderHook(() =>
    useFileTreeOperations({ selectedProject: project, onRefresh: vi.fn(), showToast: vi.fn() }),
  );

  // Edited rename A -> blur -> immediately start renaming B.
  act(() => {
    result.current.handleStartRename(fileA);
  });
  act(() => {
    result.current.setRenameValue('a-edited.ts');
  });
  act(() => {
    result.current.handleRenameInputBlur(blurEvent(false));
    result.current.handleStartRename(fileB);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });

  assert.equal(renameFile.mock.calls.length, 0);
  assert.equal(result.current.renamingItem?.path, fileB.path);
  assert.equal(result.current.renameValue, 'b.ts');

  // Unchanged rename B -> blur -> immediately switch back to renaming A:
  // B's blur timer must not call handleCancelRename() and close A's input.
  act(() => {
    result.current.handleRenameInputBlur(blurEvent(false));
    result.current.handleStartRename(fileA);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });

  assert.equal(renameFile.mock.calls.length, 0);
  assert.equal(result.current.renamingItem?.path, fileA.path);
});

test('invalid filename on Enter marks stage refused so immediate blur does not toast twice', async () => {
  const showToast = vi.fn();
  createFile.mockResolvedValueOnce(okResponse());
  const { result } = renderHook(() =>
    useFileTreeOperations({ selectedProject: project, onRefresh: vi.fn(), showToast }),
  );

  act(() => {
    result.current.handleStartCreate('', 'file');
    result.current.setNewItemName('bad/name.txt');
  });
  await act(async () => {
    await result.current.handleConfirmCreate();
  });
  assert.equal(showToast.mock.calls.length, 1);
  assert.equal(showToast.mock.calls[0][1], 'error');

  // Immediate blur after validation failure must not fire a second error toast.
  await act(async () => {
    result.current.handleCreateInputBlur(blurEvent(false));
    await vi.advanceTimersByTimeAsync(200);
  });
  assert.equal(showToast.mock.calls.length, 1);
  assert.equal(createFile.mock.calls.length, 0);

  // Editing the filename resets stage back to editing so blur submits the valid name.
  act(() => {
    result.current.setNewItemName('valid.txt');
  });
  await act(async () => {
    result.current.handleCreateInputBlur(blurEvent(false));
    await vi.advanceTimersByTimeAsync(200);
  });
  assert.equal(createFile.mock.calls.length, 1);
  assert.equal(createFile.mock.calls[0][1].name, 'valid.txt');
});

test('Enter during IME composition does not submit inline rename input', () => {
  const item: FileTreeNodeType = { name: 'notes.md', type: 'file', path: '/proj/notes.md' };
  const handleConfirmRename = vi.fn();
  const handleCancelRename = vi.fn();

  render(
    <FileTreeNode
      item={item}
      level={0}
      viewMode="simple"
      expandedDirs={new Set()}
      onItemClick={vi.fn()}
      renderFileIcon={() => <span />}
      formatFileSize={() => ''}
      formatRelativeTime={() => ''}
      renamingItem={item}
      renameValue="笔记.md"
      setRenameValue={vi.fn()}
      handleConfirmRename={handleConfirmRename}
      handleCancelRename={handleCancelRename}
    />,
  );

  const input = screen.getByDisplayValue('笔记.md');
  // Native IME composition Enter (isComposing=true) must not confirm or cancel.
  fireEvent(input, new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
  assert.equal(handleConfirmRename.mock.calls.length, 0);
  assert.equal(handleCancelRename.mock.calls.length, 0);

  // Non-composing Enter confirms normally.
  fireEvent.keyDown(input, { key: 'Enter' });
  assert.equal(handleConfirmRename.mock.calls.length, 1);
});
