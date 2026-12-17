import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { useShowHiddenPreference } from '@/modules/file-tree/hooks/useShowHiddenPreference';
import type { Project } from '@/shared/types';

const STORAGE_KEY = 'cloudcli-file-tree-show-hidden';

const projectA = { projectId: 'p1', displayName: 'a', fullPath: '/a', path: '/a' } as Project;
const projectB = { projectId: 'p2', displayName: 'b', fullPath: '/b', path: '/b' } as Project;

describe('useShowHiddenPreference', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('starts disabled for a project that was never toggled', () => {
    const { result } = renderHook(() => useShowHiddenPreference(projectA));

    expect(result.current.showHidden).toBe(false);
  });

  it('keeps the choice per project isolated', () => {
    const { result, rerender } = renderHook(({ project }) => useShowHiddenPreference(project), {
      initialProps: { project: projectA },
    });

    act(() => result.current.setShowHidden(true));
    expect(result.current.showHidden).toBe(true);

    rerender({ project: projectB });
    expect(result.current.showHidden).toBe(false);

    rerender({ project: projectA });
    expect(result.current.showHidden).toBe(true);
  });

  it('persists to localStorage and restores across remounts', () => {
    const first = renderHook(() => useShowHiddenPreference(projectB));
    act(() => first.result.current.setShowHidden(true));
    first.unmount();

    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual(['p2']);

    const second = renderHook(() => useShowHiddenPreference(projectB));
    expect(second.result.current.showHidden).toBe(true);
  });

  it('stores disabling as removal so untouched projects stay default', () => {
    const { result } = renderHook(() => useShowHiddenPreference(projectA));

    act(() => result.current.setShowHidden(true));
    act(() => result.current.setShowHidden(false));

    expect(result.current.showHidden).toBe(false);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual([]);
  });

  it('reads hostile storage as the empty set', () => {
    localStorage.setItem(STORAGE_KEY, 'not json');

    const { result } = renderHook(() => useShowHiddenPreference(projectA));

    expect(result.current.showHidden).toBe(false);
  });

  it('ignores non-string entries in the stored array', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([42, null, { id: 'p1' }, 'p1']));

    const { result } = renderHook(() => useShowHiddenPreference(projectA));

    expect(result.current.showHidden).toBe(true);
  });

  it('does nothing without a selected project', () => {
    const { result } = renderHook(() => useShowHiddenPreference(null));

    expect(result.current.showHidden).toBe(false);

    act(() => result.current.setShowHidden(true));
    expect(result.current.showHidden).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});
