import assert from 'node:assert/strict';

import type { FocusEvent } from 'react';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project } from '@/shared/types';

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
